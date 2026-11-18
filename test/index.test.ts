import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import type { AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import opencodeConsole from "../src/index.ts";

const originalDb = process.env.OPENCODE_DB;
const originalFetch = globalThis.fetch;
const sandboxes: string[] = [];

afterEach(() => {
	if (originalDb === undefined) delete process.env.OPENCODE_DB;
	else process.env.OPENCODE_DB = originalDb;
	globalThis.fetch = originalFetch;
	while (sandboxes.length > 0) {
		fs.rmSync(sandboxes.pop()!, { recursive: true, force: true });
	}
});

function sandbox(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-index-"));
	sandboxes.push(dir);
	return dir;
}

function createDatabase(key: string): void {
	const file = path.join(sandbox(), "opencode.db");
	const db = new DatabaseSync(file);
	db.exec(
		"CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)",
	);
	db.prepare(
		"INSERT INTO credential (id, integration_id, value, active, time_created) VALUES ('active', 'opencode', ?, 1, 1)",
	).run(JSON.stringify({ type: "key", key }));
	db.close();
	process.env.OPENCODE_DB = file;
}

/** Registry lookup for identity.ts only; provider requests use the `fetch` option. */
function stubRegistryFetch(): string[] {
	const calls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		return new Response(JSON.stringify({ version: "1.19.6" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	return calls;
}

// `buildModel` normally materializes `compat`; streamSimple resolves it when absent.
const model = {
	id: "test-free-model",
	name: "Test Free Model",
	api: "openai-completions",
	provider: "opencode",
	baseUrl: "https://opencode.ai/inference/v1",
	identity: { class: "unknown" },
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8192,
} as Model<"openai-completions">;

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

function sseResponse(chunks: unknown[]): Response {
	const frames = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
	return new Response(`${frames}data: [DONE]\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): unknown {
	return {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 1,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function registeredConfig(): ProviderConfig {
	let captured: ProviderConfig | undefined;
	const pi = {
		registerProvider(name: string, config: ProviderConfig) {
			assert.equal(name, "opencode");
			captured = config;
		},
	} as unknown as ExtensionAPI;
	opencodeConsole(pi);
	assert.ok(captured);
	return captured;
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

test("bridges a chat request with OpenCode identity, caller headers, and chained payload rewrites", async () => {
	createDatabase("test-key-not-real");
	const registryCalls = stubRegistryFetch();
	const config = registeredConfig();

	let request: { url: string; init?: RequestInit } | undefined;
	const stream = config.streamSimple!(model, context, {
		headers: { "x-test-caller": "caller-value" },
		sessionId: "bridge-test-session",
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return sseResponse([
				chunk({
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_websearch",
							type: "function",
							function: { name: "websearch", arguments: '{"query":' },
						},
					],
				}),
				chunk({
					tool_calls: [{ index: 0, function: { arguments: '"omp"}' } }],
				}),
				chunk({}, "tool_calls"),
			]);
		},
		onPayload: (payload) => ({ ...(payload as Record<string, unknown>), caller_marker: "kept", temperature: 0.7 }),
	});

	const events = await collect(stream);
	assert.ok(request);
	assert.equal(request.url, "https://opencode.ai/inference/v1/chat/completions");

	const headers = new Headers(request.init?.headers);
	assert.match(headers.get("authorization") ?? "", /^Bearer /);
	assert.equal(headers.get("x-opencode-client"), "cli");
	assert.match(headers.get("user-agent") ?? "", /^opencode\//);
	assert.match(headers.get("x-opencode-project") ?? "", /^[0-9a-f]{40}$/);
	assert.match(headers.get("x-opencode-request") ?? "", /^msg_/);
	assert.match(headers.get("x-opencode-session") ?? "", /^ses_/);
	assert.equal(headers.get("x-test-caller"), "caller-value");

	const body = JSON.parse(String(request.init?.body)) as Record<string, unknown>;
	assert.equal(body.caller_marker, "kept");
	assert.equal(body.stream, true);
	assert.equal(body.tool_choice, "auto");
	assert.equal(body.temperature, undefined);
	const tools = body.tools as Array<{ function: { name: string } }>;
	assert.equal(tools.length, 11);
	const system = (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === "system");
	assert.ok(system);
	assert.equal(system.content.match(/<env>/g)?.length, 1);
	assert.match(system.content, /Working directory:/);

	const types = events.map((event) => event.type);
	assert.equal(types.filter((type) => type.startsWith("toolcall_")).length, 0);
	const done = events.at(-1);
	assert.equal(done?.type, "done");
	if (done?.type !== "done") return;
	assert.equal(done.reason, "stop");
	assert.equal(done.message.stopReason, "stop");
	const text = done.message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("");
	assert.match(text, /dropped unavailable tool call: websearch/);
	assert.equal(
		done.message.content.some((block) => block.type === "toolCall"),
		false,
	);
	assert.ok(registryCalls.every((url) => url.startsWith("https://registry.npmjs.org/")));
});

test("a non-2xx reply surfaces as a terminal error event", async () => {
	createDatabase("test-key-not-real");
	stubRegistryFetch();
	const config = registeredConfig();
	const stream = config.streamSimple!(model, context, {
		maxHttpAttempts: 1,
		fetch: async () => new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 }),
	});

	const events = await collect(stream);
	const error = events.at(-1);
	assert.equal(error?.type, "error");
	if (error?.type !== "error") return;
	assert.equal(error.error.stopReason, "error");
	assert.match(error.error.errorMessage ?? "", /400/);
});

test("a transport failure surfaces as a terminal error event", async () => {
	createDatabase("test-key-not-real");
	stubRegistryFetch();
	const config = registeredConfig();
	const stream = config.streamSimple!(model, context, {
		maxHttpAttempts: 1,
		fetch: async () => {
			throw new TypeError("network down");
		},
	});

	const events = await collect(stream);
	const error = events.at(-1);
	assert.equal(error?.type, "error");
	if (error?.type !== "error") return;
	assert.equal(error.error.stopReason, "error");
	assert.ok((error.error.errorMessage ?? "").length > 0);
});

test("a missing credential fails the stream with an Error", async () => {
	stubRegistryFetch();
	process.env.OPENCODE_DB = path.join(sandbox(), "missing.db");
	const config = registeredConfig();
	const stream = config.streamSimple!(model, context, {});
	await assert.rejects(collect(stream), /opencode auth login opencode/);
});
