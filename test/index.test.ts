import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai";
import type { AuthCredentialStore } from "@oh-my-pi/pi-ai/auth/store";
import type { AuthCredential, StoredAuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import type { ExtensionAPI, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import opencodeConsole from "../src/index.ts";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";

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

function createDatabase(value: Record<string, unknown>): void {
	const file = path.join(sandbox(), "opencode.db");
	const db = new DatabaseSync(file);
	db.exec(
		"CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)",
	);
	db.prepare(
		"INSERT INTO credential (id, integration_id, value, active, time_created) VALUES ('active', 'opencode', ?, 1, 1)",
	).run(JSON.stringify(value));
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

let registrations: ProviderConfig[] = [];

/** The chat slot's config; `registrations` keeps every protocol slot. */
function registeredConfig(): ProviderConfig {
	registrations = [];
	const pi = {
		registerProvider(name: string, config: ProviderConfig) {
			assert.equal(name, "opencode");
			registrations.push(config);
		},
	} as unknown as ExtensionAPI;
	opencodeConsole(pi);
	const [primary] = registrations;
	assert.ok(primary);
	return primary;
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

/** Credential rows for the host key cascade; no database is opened. */
class MemoryCredentialStore implements AuthCredentialStore {
	constructor(private rows: StoredAuthCredential[]) {}

	close(): void {}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		return this.rows.filter((row) => provider === undefined || row.provider === provider);
	}

	updateAuthCredential(id: number, credential: AuthCredential): void {
		const row = this.rows.find((entry) => entry.id === id);
		if (row) row.credential = credential;
	}

	async deleteAuthCredential(id: number): Promise<boolean> {
		const before = this.rows.length;
		this.rows = this.rows.filter((row) => row.id !== id);
		return this.rows.length !== before;
	}

	tryDisableAuthCredentialIfMatches(): boolean {
		return false;
	}

	async replaceAuthCredentials(provider: string, credentials: AuthCredential[]): Promise<StoredAuthCredential[]> {
		this.rows = this.rows.filter((row) => row.provider !== provider);
		this.rows.push(
			...credentials.map((credential, index) => ({
				id: index + 1,
				provider,
				credential,
				disabledCause: null,
			})),
		);
		return this.listAuthCredentials(provider);
	}

	async upsertAuthCredential(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]> {
		this.rows.push({ id: this.rows.length + 1, provider, credential, disabledCause: null });
		return this.listAuthCredentials(provider);
	}

	async deleteAuthCredentials(provider: string): Promise<void> {
		this.rows = this.rows.filter((row) => row.provider !== provider);
	}

	getCache(): string | null {
		return null;
	}

	setCache(): void {}

	cleanExpiredCache(): void {}
}

test("bridges a chat request with OpenCode identity, caller headers, and chained payload rewrites", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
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
	createDatabase({ type: "key", key: "test-key-not-real" });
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
	createDatabase({ type: "key", key: "test-key-not-real" });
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

test("login reuses an existing OpenCode OAuth row and never opens the device flow", async () => {
	createDatabase({
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: Date.now() - 60_000,
		metadata: { email: "user@example.test", accountID: "acct", orgName: "Team" },
	});
	let tokenRequests = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		assert.equal(url, "https://opencode.ai/console/auth/device/token");
		tokenRequests++;
		return new Response(JSON.stringify({ access_token: "new", refresh_token: "rot", expires_in: 900 }), {
			status: 200,
		});
	}) as typeof fetch;

	const onAuth = () => {
		throw new Error("device flow must not start");
	};
	const config = registeredConfig();
	assert.equal(config.oauth!.name, "opencode-free");
	const credentials = await config.oauth!.login({ onAuth, onPrompt: async () => "" });
	assert.equal(tokenRequests, 1);
	assert.ok(credentials && typeof credentials === "object");
	assert.equal(credentials.access, "new");
	assert.equal(credentials.refresh, "rot");
	assert.equal(credentials.email, "user@example.test");
	assert.equal(credentials.accountId, "acct");
	assert.equal(credentials.orgName, "Team");
	assert.ok(credentials.expires > Date.now());
});


test("a responses-slot row streams through the Responses adapter at its own URL with resolved compat", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
	stubRegistryFetch();
	registeredConfig();
	const responsesModel = {
		...model,
		api: "opencode-console-responses",
		baseUrl: "https://opencode.ai/inference/openai/v1",
	} as Model<Api>;
	let request: { url: string; init?: RequestInit } | undefined;
	const stream = registrations[1]!.streamSimple!(responsesModel, context, {
		maxHttpAttempts: 1,
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 });
		},
	});

	await collect(stream);
	assert.ok(request);
	// The Responses wire path: a chat payload would have gone to /chat/completions.
	assert.equal(request.url, "https://opencode.ai/inference/openai/v1/responses");
	const body = JSON.parse(String(request.init?.body)) as Record<string, unknown>;
	// `input` is Responses-only; its presence proves compat let the adapter build its own body.
	assert.ok(Array.isArray(body.input));
	assert.equal(body.messages, undefined);
	// The free gate wants the CLI's flat, non-strict roster and an env block.
	const tools = body.tools as Array<{ type: string; name: string; strict?: boolean }>;
	assert.equal(tools.length, 11);
	assert.ok(tools.every((tool) => tool.type === "function" && tool.strict === false));
	assert.match(String(body.instructions), /<env>\nWorking directory: .+\n<\/env>/);
	assert.equal(body.stream, true);
});

test("a messages-slot row keeps OpenCode identity on the Messages adapter", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
	stubRegistryFetch();
	registeredConfig();
	const messagesModel = {
		...model,
		id: "claude-sonnet-4-6",
		api: "opencode-console-messages",
		baseUrl: "https://opencode.ai/inference/anthropic",
		reasoning: true,
	} as Model<Api>;
	let request: { url: string; init?: RequestInit } | undefined;
	const stream = registrations[2]!.streamSimple!(messagesModel, context, {
		reasoning: "high" as Effort,
		maxHttpAttempts: 1,
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 });
		},
	});

	await collect(stream);
	assert.ok(request);
	// Non-OAuth Messages requests append only /v1/messages; OAuth adds ?beta=true.
	assert.equal(request.url, "https://opencode.ai/inference/anthropic/v1/messages");
	const headers = new Headers(request.init?.headers);
	assert.match(headers.get("authorization") ?? "", /^Bearer /);
	assert.match(headers.get("user-agent") ?? "", /^opencode\//);
	assert.equal(headers.get("x-app"), "cli");
	assert.equal(headers.get("x-anthropic-billing-header"), null);
	const body = JSON.parse(String(request.init?.body)) as Record<string, unknown>;
	assert.equal(body.system, undefined);
	assert.doesNotMatch(JSON.stringify(body), /You are Claude Code/);
	// Adaptive thinking is the Messages policy for this Claude row; the
	// custom api's ladder would have selected budget thinking instead.
	assert.deepEqual(body.thinking, { type: "adaptive" });
	assert.deepEqual(body.output_config, { effort: "high" });
});

test("a non-Claude messages row gets budget thinking from the Messages policy", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
	stubRegistryFetch();
	registeredConfig();
	const messagesModel = {
		...model,
		id: "free-unknown",
		api: "opencode-console-messages",
		baseUrl: "https://opencode.ai/inference/anthropic",
		reasoning: true,
	} as Model<Api>;
	let request: { url: string; init?: RequestInit } | undefined;
	const stream = registrations[2]!.streamSimple!(messagesModel, context, {
		reasoning: "high" as Effort,
		maxHttpAttempts: 1,
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 });
		},
	});

	await collect(stream);
	assert.ok(request);
	const body = JSON.parse(String(request.init?.body)) as Record<string, unknown>;
	assert.equal((body.thinking as { type?: string } | undefined)?.type, "enabled");
	assert.equal(body.output_config, undefined);
});

test("a responses-slot row takes the Responses thinking ladder", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
	stubRegistryFetch();
	registeredConfig();
	const responsesModel = {
		...model,
		id: "free-unknown",
		api: "opencode-console-responses",
		baseUrl: "https://opencode.ai/inference/openai/v1",
		reasoning: true,
	} as Model<Api>;
	let request: { url: string; init?: RequestInit } | undefined;
	const stream = registrations[1]!.streamSimple!(responsesModel, context, {
		reasoning: "xhigh" as Effort,
		maxHttpAttempts: 1,
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return new Response(JSON.stringify({ error: { message: "invalid request" } }), { status: 400 });
		},
	});

	await collect(stream);
	assert.ok(request);
	const body = JSON.parse(String(request.init?.body)) as Record<string, unknown>;
	// xhigh is only in the resolved Responses ladder, not the custom api's.
	assert.equal((body.reasoning as { effort?: string } | undefined)?.effort, "xhigh");
});

test("registers no provider-wide base URL, so each live row keeps its own", async () => {
	createDatabase({ type: "key", key: "test-key-not-real" });
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith("https://registry.npmjs.org/")) {
			return new Response(JSON.stringify({ version: "1.19.6" }), { status: 200 });
		}
		return new Response(
			JSON.stringify({
				data: [
					{
						id: "chat-free",
						name: "Chat Free",
						status: "active",
						cost: { text: { input: { price: 0 }, output: { price: 0 } } },
						capabilities: { tools: { supported: true }, reasoning: { supported: false } },
						modalities: { input: ["text"], output: ["text"] },
						limit: { context: 200_000, output: 32_000 },
						api: { "chat-completions": { base_url: "https://opencode.ai/inference/v1" } },
					},
					{
						id: "judge-free",
						name: "Judge Free",
						status: "active",
						cost: { text: { input: { price: 0 }, output: { price: 0 } } },
						capabilities: { tools: { supported: false }, reasoning: { supported: false } },
						modalities: { input: ["text"], output: ["decision"] },
						limit: { context: 64_000 },
						api: { systemone: { base_url: "https://opencode.ai/inference/systemone/v1" } },
					},
				],
			}),
			{ status: 200 },
		);
	}) as typeof fetch;

	const config = registeredConfig();
	assert.equal(config.baseUrl, undefined);
	assert.deepEqual(
		registrations.map((entry) => entry.api),
		["opencode-console-chat", "opencode-console-responses", "opencode-console-messages"],
	);
	assert.equal(registrations[1]!.streamSimple, config.streamSimple);
	// An apiKey on an extra slot would outrank the login credential provider-wide.
	assert.deepEqual(
		registrations.slice(1).map((entry) => entry.apiKey),
		[undefined, undefined],
	);
	const fetchModels = config.fetchDynamicModels;
	assert.ok(fetchModels);
	const models = await fetchModels("test-key-not-real");
	assert.deepEqual(
		models.map((model) => [model.id, "baseUrl" in model ? model.baseUrl : undefined]),
		[
			["chat-free", "https://opencode.ai/inference/v1"],
			["judge-free", "https://opencode.ai/inference"],
		],
	);
});

test("extra protocol slots leave the stored login as the provider key", async () => {
	registeredConfig();
	// The extension's own auth.ts must not be consulted: the host resolves the key.
	process.env.OPENCODE_DB = path.join(sandbox(), "missing.db");
	const authStorage = new AuthStorage(
		new MemoryCredentialStore([
			{
				id: 1,
				provider: "opencode",
				disabledCause: null,
				credential: {
					type: "oauth",
					access: "oauth-access-token",
					refresh: "refresh-token",
					expires: Date.now() + 3_600_000,
				},
			},
		]),
	);
	try {
		await authStorage.credentials.reload();
		// Mirrors ModelRegistry: a keyed slot carrying oauth installs a fallback key,
		// a keyed slot without oauth outranks the login, an unkeyed slot adds nothing.
		for (const entry of registrations) {
			if (entry.apiKey) authStorage.keys.setConfig("opencode", entry.apiKey, { fallback: Boolean(entry.oauth) });
		}
		assert.equal(await authStorage.keys.get("opencode"), "oauth-access-token");
		// The shadowing this guards against: one keyed slot without oauth wins.
		authStorage.keys.setConfig("opencode", "external-opencode-console");
		assert.equal(await authStorage.keys.get("opencode"), "external-opencode-console");
	} finally {
		authStorage.close();
	}
});

test("a supplied OAuth token streams without touching the credential database", async () => {
	stubRegistryFetch();
	process.env.OPENCODE_DB = path.join(sandbox(), "missing.db");
	const config = registeredConfig();
	let request: { url: string; init?: RequestInit } | undefined;
	const stream = config.streamSimple!(model, context, {
		apiKey: "direct-token",
		fetch: async (input, init) => {
			request = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init };
			return sseResponse([chunk({ content: "hi" }, "stop")]);
		},
	});

	const events = await collect(stream);
	assert.equal(events.at(-1)?.type, "done");
	assert.ok(request);
	const headers = new Headers(request.init?.headers);
	assert.equal(headers.get("authorization"), "Bearer direct-token");
	assert.equal(JSON.parse(String(request.init?.body)).stream, true);
});
