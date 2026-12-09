import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { fetchOpenCodeModels, parseOpenCodeModels } from "../src/catalog.ts";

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

function useKeyCredential(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-"));
	sandboxes.push(dir);
	const file = path.join(dir, "opencode.db");
	const db = new DatabaseSync(file);
	db.exec(
		"CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)",
	);
	db.prepare(
		"INSERT INTO credential (id, integration_id, value, active, time_created) VALUES ('key', 'opencode', ?, 1, 1)",
	).run(JSON.stringify({ type: "key", key: "test-access-token" }));
	db.close();
	process.env.OPENCODE_DB = file;
	return file;
}

function catalogRow(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		name: id,
		status: "active",
		cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		capabilities: { tools: { supported: true }, reasoning: { supported: false } },
		modalities: { input: ["text"], output: ["text"] },
		limit: { context: 200_000, output: 32_000 },
		api: { "chat-completions": { base_url: "https://opencode.ai/inference/v1" } },
		...overrides,
	};
}

function judgeRow(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return catalogRow(id, {
		type: "decision",
		capabilities: {
			tools: { supported: false },
			reasoning: { supported: false },
			structured_output: true,
		},
		modalities: { input: ["text", "image/png", "image/jpeg"], output: ["decision"] },
		limit: { context: 64_000 },
		api: {
			systemone: {
				base_url: "https://opencode.ai/inference/systemone/v1",
				sdk: { aisdk: "@ai-sdk/typesafe-ai", opencodeai: "@opencode/ai/providers/opencode/decisions" },
			},
		},
		...overrides,
	});
}

function stubCatalog(body: unknown): { urls: string[]; headers: Map<string, Headers> } {
	const urls: string[] = [];
	const headers = new Map<string, Headers>();
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		urls.push(url);
		if (url === "https://registry.npmjs.org/opencode-ai/latest") {
			return new Response(JSON.stringify({ version: "1.19.6" }), { status: 200 });
		}
		headers.set(url, new Headers(init?.headers));
		return new Response(JSON.stringify(body), { status: 200 });
	}) as typeof fetch;
	return { urls, headers };
}

test("maps free tool-bearing chat models and skips every other catalog row", () => {
	const models = parseOpenCodeModels({
		data: [
			catalogRow("vision-free", {
				name: "Vision Free",
				capabilities: {
					tools: { supported: true },
					reasoning: { supported: true, effort: ["high", "none", "minimal", "high"] },
				},
				modalities: { input: ["text", "image/png"], output: ["text"] },
			}),
			catalogRow("url-model", { api: { "chat-completions": { url: "https://example.test/v1" } } }),
			catalogRow("paid", { cost: { text: { input: { price: 1 }, output: { price: 0 } } } }),
			catalogRow("no-tools", { capabilities: { tools: { supported: false } } }),
			catalogRow("deprecated", { status: "deprecated" }),
			catalogRow("image-output", { modalities: { input: ["text"], output: ["image"] } }),
			catalogRow("no-limits", { limit: {} }),
			catalogRow("responses-only", { api: { responses: { url: "https://example.test/v1" } } }),
			catalogRow("messages-only", {
				api: { messages: { base_url: "https://example.test/messages/v1/" } },
			}),
			catalogRow("live-only", { api: { live: { url: "https://example.test/live" } } }),
			null,
			"garbage",
		],
	});

	assert.deepEqual(
		models.map((model) => model.id),
		["vision-free", "url-model", "responses-only", "messages-only"],
	);
	const vision = models[0]!;
	assert.equal(vision.name, "Vision Free");
	assert.equal(vision.api, "opencode-console-chat");
	assert.equal(vision.reasoning, true);
	assert.deepEqual(vision.input, ["text", "image"]);
	assert.deepEqual(vision.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(vision.contextWindow, 200_000);
	assert.equal(vision.maxTokens, 32_000);
	assert.equal(models[1]!.name, "url-model");
	const urlModel = models[1]!;
	assert.equal("baseUrl" in vision ? vision.baseUrl : undefined, "https://opencode.ai/inference/v1");
	assert.equal("baseUrl" in urlModel ? urlModel.baseUrl : undefined, "https://example.test/v1");
	const responsesOnly = models[2]!;
	assert.equal(responsesOnly.api, "opencode-console-responses");
	assert.equal(
		"baseUrl" in responsesOnly ? responsesOnly.baseUrl : undefined,
		"https://example.test/v1",
	);
	const messagesOnly = models[3]!;
	assert.equal(messagesOnly.api, "opencode-console-messages");
	assert.equal(
		"baseUrl" in messagesOnly ? messagesOnly.baseUrl : undefined,
		"https://example.test/messages/v1",
	);
});

test("maps free System One decision models as native judges", () => {
	const models = parseOpenCodeModels({
		data: [
			judgeRow("jev-1.13-free", { name: "Jev 1.13 Free" }),
			judgeRow("paid-judge", {
				cost: { text: { input: { price: 1 }, output: { price: 0 } } },
			}),
			judgeRow("deprecated-judge", { status: "deprecated" }),
			judgeRow("chat-endpoint-judge", {
				api: { systemone: { base_url: "https://opencode.ai/inference/v1" } },
			}),
		],
	});

	assert.deepEqual(
		models.map((model) => model.id),
		["jev-1.13-free"],
	);
	const judge = models[0]!;
	assert.equal(judge.name, "Jev 1.13 Free");
	assert.equal(judge.api, "typesafe");
	assert.equal("baseUrl" in judge ? judge.baseUrl : undefined, "https://opencode.ai/inference");
	assert.deepEqual(judge.input, ["text", "image"]);
	assert.deepEqual(judge.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(judge.contextWindow, 64_000);
	assert.equal(judge.maxTokens, 64_000);
});

test("gives every catalog row its own base URL", () => {
	const models = parseOpenCodeModels({
		data: [
			catalogRow("slashed-chat", {
				api: { "chat-completions": { base_url: "https://opencode.ai/inference/v1/" } },
			}),
			judgeRow("slashed-judge", {
				api: { systemone: { base_url: "https://opencode.ai/inference/systemone/v1/" } },
			}),
		],
	});
	assert.deepEqual(
		models.map((model) => ("baseUrl" in model ? model.baseUrl : undefined)),
		["https://opencode.ai/inference/v1", "https://opencode.ai/inference"],
	);
});

test("prefers a non-empty url but falls back to the other endpoint field", () => {
	const models = parseOpenCodeModels({
		data: [
			catalogRow("empty-url-chat", {
				api: { "chat-completions": { url: "", base_url: "https://example.test/fallback/v1" } },
			}),
			catalogRow("both-chat", {
				api: {
					"chat-completions": {
						url: "https://example.test/url-wins/v1",
						base_url: "https://example.test/loses/v1",
					},
				},
			}),
			judgeRow("empty-base-url-judge", {
				api: { systemone: { base_url: "", url: "https://opencode.ai/inference/systemone/v1" } },
			}),
		],
	});
	assert.deepEqual(
		models.map((model) => [model.id, "baseUrl" in model ? model.baseUrl : undefined]),
		[
			["empty-url-chat", "https://example.test/fallback/v1"],
			["both-chat", "https://example.test/url-wins/v1"],
			["empty-base-url-judge", "https://opencode.ai/inference"],
		],
	);
});

test("rejects a response without a data array", () => {
	for (const body of [null, {}, { data: {} }, { data: "nope" }]) {
		assert.throws(() => parseOpenCodeModels(body), /data array/);
	}
});

test("fetches with OpenCode identity headers and returns the authenticated catalog", async () => {
	useKeyCredential();
	const stub = stubCatalog({
		data: [catalogRow("hy4-flash-free", { name: "Hy4 Flash Free" })],
	});
	const models = await fetchOpenCodeModels();
	assert.deepEqual(
		models.map((model) => model.id),
		["hy4-flash-free"],
	);

	const url = "https://opencode.ai/inference/v1/models";
	assert.ok(stub.urls.includes("https://registry.npmjs.org/opencode-ai/latest"));
	const headers = stub.headers.get(url)!;
	assert.equal(headers.get("authorization"), "Bearer test-access-token");
	assert.equal(headers.get("x-opencode-client"), "cli");
	assert.equal(
		headers.get("x-opencode-project"),
		createHash("sha1").update(process.cwd()).digest("hex"),
	);
	assert.match(headers.get("user-agent") ?? "", /^opencode\/1\.19\.6$/);
	assert.equal(headers.get("accept"), "application/json");
	assert.equal(headers.get("x-opencode-session"), null);
	assert.equal(headers.get("x-opencode-session-id"), null);
});

test("surfaces catalog HTTP and JSON failures without leaking the access token", async () => {
	useKeyCredential();
	const catalogUrl = "https://opencode.ai/inference/v1/models";
	globalThis.fetch = (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch;
	await assert.rejects(fetchOpenCodeModels(), (error: Error) => {
		assert.match(error.message, /HTTP 403/);
		assert.doesNotMatch(error.message, /test-access-token/);
		return true;
	});

	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("registry.npmjs.org")) return new Response(JSON.stringify({ version: "1.19.6" }));
		return new Response("not json", { status: 200 });
	}) as typeof fetch;
	await assert.rejects(fetchOpenCodeModels(), /not valid JSON/);

	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("registry.npmjs.org")) return new Response(JSON.stringify({ version: "1.19.6" }));
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	}) as typeof fetch;
	assert.deepEqual(await fetchOpenCodeModels(), []);
});

test("uses a supplied token instead of the credential database", async () => {
	process.env.OPENCODE_DB = path.join(os.tmpdir(), "omp-catalog-absent", "opencode.db");
	const stub = stubCatalog({ data: [catalogRow("direct")] });
	const models = await fetchOpenCodeModels("direct-token");
	assert.deepEqual(
		models.map((model) => model.id),
		["direct"],
	);
	assert.equal(
		stub.headers.get("https://opencode.ai/inference/v1/models")!.get("authorization"),
		"Bearer direct-token",
	);
});
