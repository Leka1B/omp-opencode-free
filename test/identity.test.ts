import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type * as Identity from "../src/identity.ts";

type IdentityModule = typeof Identity;

// Each registry case needs its own module instance so the cached UA lookup
// starts empty; the query string gives Node a distinct module URL.
let caseId = 0;
function loadIdentity(): Promise<IdentityModule> {
	caseId += 1;
	return import(`../src/identity.ts?case=${caseId}`) as Promise<IdentityModule>;
}

function stubFetch(handler: (url: string) => Response | Promise<Response>): { calls: string[]; restore: () => void } {
	const original = globalThis.fetch;
	const calls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		calls.push(String(input));
		return handler(String(input));
	}) as unknown as typeof fetch;
	return { calls, restore: () => { globalThis.fetch = original; } };
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("uses the latest registry version when it is at or above the floor", async () => {
	const stub = stubFetch(() => jsonResponse({ version: "1.20.1" }));
	try {
		const identity = await loadIdentity();
		assert.equal(await identity.getOpenCodeUserAgent(), "opencode/1.20.1");
		assert.equal(stub.calls[0], "https://registry.npmjs.org/opencode-ai/latest");
	} finally {
		stub.restore();
	}
});

test("accepts exactly the 1.17.0 floor", async () => {
	const stub = stubFetch(() => jsonResponse({ version: "1.17.0" }));
	try {
		const identity = await loadIdentity();
		assert.equal(await identity.getOpenCodeUserAgent(), "opencode/1.17.0");
	} finally {
		stub.restore();
	}
});

test("falls back below the floor, on malformed versions, and on network failure", async () => {
	const below = stubFetch(() => jsonResponse({ version: "1.16.9" }));
	try {
		assert.equal(await (await loadIdentity()).getOpenCodeUserAgent(), "opencode/1.19.6");
	} finally {
		below.restore();
	}

	const malformed = stubFetch(() => jsonResponse({ version: "1.20" }));
	try {
		assert.equal(await (await loadIdentity()).getOpenCodeUserAgent(), "opencode/1.19.6");
	} finally {
		malformed.restore();
	}

	const failing = stubFetch(() => Promise.reject(new Error("offline")));
	try {
		assert.equal(await (await loadIdentity()).getOpenCodeUserAgent(), "opencode/1.19.6");
	} finally {
		failing.restore();
	}
});

test("shares one registry lookup between concurrent callers", async () => {
	const stub = stubFetch(() => jsonResponse({ version: "1.21.0" }));
	try {
		const identity = await loadIdentity();
		const [a, b] = await Promise.all([identity.getOpenCodeUserAgent(), identity.getOpenCodeUserAgent()]);
		assert.equal(a, "opencode/1.21.0");
		assert.equal(b, a);
		assert.equal(stub.calls.length, 1);
	} finally {
		stub.restore();
	}
});

test("createOpenCodeHeaders returns exactly the OpenCode header set", async () => {
	const { createOpenCodeHeaders } = await loadIdentity();
	const cwd = "C:\\work\\project";
	const headers = createOpenCodeHeaders("token-123", "opencode/1.19.6", cwd);
	assert.deepEqual(headers, {
		Authorization: "Bearer token-123",
		"User-Agent": "opencode/1.19.6",
		"x-opencode-client": "cli",
		"x-opencode-project": createHash("sha1").update(cwd).digest("hex"),
		"x-opencode-request": headers["x-opencode-request"],
	});
	assert.match(headers["x-opencode-request"]!, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	assert.match(headers["x-opencode-project"]!, /^[0-9a-f]{40}$/);
	assert.equal(headers["x-opencode-project"]!, headers["x-opencode-project"]!.toLowerCase());
});

test("each call gets a fresh request id", async () => {
	const { createOpenCodeHeaders } = await loadIdentity();
	const first = createOpenCodeHeaders("t", "opencode/1.19.6", "/tmp/x")["x-opencode-request"];
	const second = createOpenCodeHeaders("t", "opencode/1.19.6", "/tmp/x")["x-opencode-request"];
	assert.notEqual(first, second);
});

test("session header is stable per key, distinct across keys, and omitted without one", async () => {
	const { createOpenCodeHeaders } = await loadIdentity();
	const session = (key?: string) =>
		createOpenCodeHeaders("t", "opencode/1.19.6", "/tmp/x", key)["x-opencode-session"];

	const alpha = session("session-alpha");
	assert.match(alpha!, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	assert.equal(session("session-alpha"), alpha);
	assert.equal(session("session-beta") !== alpha, true);
	assert.equal(session(""), undefined);
	assert.equal("x-opencode-session-id" in createOpenCodeHeaders("t", "opencode/1.19.6", "/tmp/x", "k"), false);
});

test("project header is the deterministic lowercase sha1 of the cwd", async () => {
	const { createOpenCodeHeaders } = await loadIdentity();
	const cwd = "/home/user/repo";
	const expected = createHash("sha1").update(cwd).digest("hex");
	assert.equal(createOpenCodeHeaders("t", "opencode/1.19.6", cwd)["x-opencode-project"], expected);
	assert.notEqual(createOpenCodeHeaders("t", "opencode/1.19.6", `${cwd}/sub`)["x-opencode-project"], expected);
});
