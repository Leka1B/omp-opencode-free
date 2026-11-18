import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { getOpenCodeCredential, OpenCodeAuthError } from "../src/auth.ts";

interface Row {
	id: string;
	value: string;
	active?: number | null;
	created?: number;
}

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-auth-"));
	sandboxes.push(dir);
	return dir;
}

function createDatabase(rows: Row[]): string {
	const file = path.join(sandbox(), "opencode.db");
	const db = new DatabaseSync(file);
	db.exec(
		"CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)",
	);
	const insert = db.prepare(
		"INSERT INTO credential (id, integration_id, value, active, time_created) VALUES (?, 'opencode', ?, ?, ?)",
	);
	rows.forEach((row, index) => {
		insert.run(row.id, row.value, row.active === undefined ? 1 : row.active, row.created ?? index + 1);
	});
	db.close();
	process.env.OPENCODE_DB = file;
	return file;
}

function credential(overrides: Record<string, unknown>): string {
	return JSON.stringify({
		type: "oauth",
		access: "access-old",
		refresh: "refresh-old",
		expires: Date.now() - 60_000,
		...overrides,
	});
}

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): string[] {
	const calls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		calls.push(url);
		return handler(url, init);
	}) as typeof fetch;
	return calls;
}

function readValue(file: string, id: string): Record<string, unknown> {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const row = db.prepare("SELECT value FROM credential WHERE id = ?").get(id) as { value: string };
		return JSON.parse(row.value) as Record<string, unknown>;
	} finally {
		db.close();
	}
}

test("picks the active newest row and returns its key without a refresh", async () => {
	createDatabase([
		{ id: "inactive", value: credential({ type: "key", key: "inactive-key" }), active: 0, created: 99 },
		{ id: "older", value: credential({ type: "key", key: "older-key" }), created: 1 },
		{ id: "newer", value: credential({ type: "key", key: "newer-key" }), created: 2 },
	]);
	const calls = stubFetch(() => {
		throw new Error("no request expected");
	});
	const result = await getOpenCodeCredential();
	assert.deepEqual(result, { id: "newer", accessToken: "newer-key" });
	assert.equal(calls.length, 0);
});

test("uses a fresh OAuth access token and refreshes only inside the five-minute window", async () => {
	createDatabase([{ id: "fresh", value: credential({ expires: Date.now() + 6 * 60_000 }) }]);
	const freshCalls = stubFetch(() => {
		throw new Error("no request expected");
	});
	assert.deepEqual(await getOpenCodeCredential(), { id: "fresh", accessToken: "access-old" });
	assert.equal(freshCalls.length, 0);

	createDatabase([{ id: "expiring", value: credential({ expires: Date.now() + 4 * 60_000 }) }]);
	const refreshCalls = stubFetch(
		() =>
			new Response(
				JSON.stringify({ access_token: "access-new", refresh_token: "refresh-new", expires_in: 900 }),
				{ status: 200 },
			),
	);
	assert.deepEqual(await getOpenCodeCredential(), { id: "expiring", accessToken: "access-new" });
	assert.equal(refreshCalls.length, 1);
});

test("missing, unreadable, and malformed credentials are login errors", async () => {
	const noFile = path.join(sandbox(), "does-not-exist.db");
	process.env.OPENCODE_DB = noFile;
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.ok(error instanceof OpenCodeAuthError);
		assert.match(error.message, /opencode auth login opencode/);
		return true;
	});
	assert.equal(fs.existsSync(noFile), false);

	const noTable = path.join(sandbox(), "empty.db");
	new DatabaseSync(noTable).close();
	process.env.OPENCODE_DB = noTable;
	await assert.rejects(getOpenCodeCredential(), /opencode auth login opencode/);

	createDatabase([]);
	await assert.rejects(getOpenCodeCredential(), /opencode auth login opencode/);

	createDatabase([{ id: "broken", value: "{not json" }]);
	await assert.rejects(getOpenCodeCredential(), /opencode auth login opencode/);

	createDatabase([{ id: "public", value: credential({ type: "key", key: "public" }) }]);
	await assert.rejects(getOpenCodeCredential(), /opencode auth login opencode/);

	createDatabase([{ id: "no-refresh", value: credential({ refresh: undefined, expires: 0 }) }]);
	await assert.rejects(getOpenCodeCredential(), /opencode auth login opencode/);
});

test("refreshes with the exact OpenCode device-token request and persists rotation", async () => {
	const file = createDatabase([
		{
			id: "rotating",
			value: credential({ metadata: { server: "https://console.example.test/", account: "keep-me" } }),
		},
	]);
	let request: { url: string; init: RequestInit | undefined } | undefined;
	stubFetch((url, init) => {
		request = { url, init };
		return new Response(
			JSON.stringify({ access_token: "access-new", refresh_token: "refresh-new", expires_in: 900 }),
			{ status: 200 },
		);
	});

	const before = Date.now();
	const result = await getOpenCodeCredential();
	assert.deepEqual(result, { id: "rotating", accessToken: "access-new" });
	assert.equal(request?.url, "https://console.example.test/auth/device/token");
	assert.equal(request?.init?.method, "POST");
	assert.equal(new Headers(request?.init?.headers).get("content-type"), "application/json");
	assert.deepEqual(JSON.parse(String(request?.init?.body)), {
		grant_type: "refresh_token",
		refresh_token: "refresh-old",
		client_id: "opencode-cli",
	});

	const stored = readValue(file, "rotating");
	assert.equal(stored.access, "access-new");
	assert.equal(stored.refresh, "refresh-new");
	assert.equal(stored.type, "oauth");
	assert.equal(stored.metadata && (stored.metadata as Record<string, unknown>).account, "keep-me");
	assert.ok(Number(stored.expires) >= before + 900_000);
});

test("concurrent expiring calls share one refresh", async () => {
	createDatabase([{ id: "single-flight", value: credential({}) }]);
	const gate = Promise.withResolvers<void>();
	let calls = 0;
	stubFetch(async () => {
		calls++;
		await gate.promise;
		return new Response(
			JSON.stringify({ access_token: "access-shared", refresh_token: "refresh-shared", expires_in: 900 }),
			{ status: 200 },
		);
	});

	const first = getOpenCodeCredential();
	const second = getOpenCodeCredential();
	gate.resolve();
	const [a, b] = await Promise.all([first, second]);
	assert.equal(calls, 1);
	assert.equal(a.accessToken, "access-shared");
	assert.deepEqual(b, a);
});

test("a compare-and-swap loss reloads and returns the concurrent fresh credential", async () => {
	const file = createDatabase([{ id: "contended", value: credential({}) }]);
	const concurrent = credential({ access: "access-concurrent", refresh: "refresh-concurrent", expires: Date.now() + 3_600_000 });
	stubFetch(() => {
		const db = new DatabaseSync(file);
		try {
			db.prepare("UPDATE credential SET value = ? WHERE id = 'contended'").run(concurrent);
		} finally {
			db.close();
		}
		return new Response(
			JSON.stringify({ access_token: "access-loser", refresh_token: "refresh-loser", expires_in: 900 }),
			{ status: 200 },
		);
	});

	assert.deepEqual(await getOpenCodeCredential(), {
		id: "contended",
		accessToken: "access-concurrent",
	});
	assert.equal(readValue(file, "contended").access, "access-concurrent");
});

test("a lost refresh race returns the winner's credential instead of a dead login", async () => {
	const file = createDatabase([{ id: "raced", value: credential({}) }]);
	const winner = credential({
		access: "access-winner",
		refresh: "refresh-winner",
		expires: Date.now() + 3_600_000,
	});
	stubFetch(() => {
		const db = new DatabaseSync(file);
		try {
			db.prepare("UPDATE credential SET value = ? WHERE id = 'raced'").run(winner);
		} finally {
			db.close();
		}
		return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
	});

	assert.deepEqual(await getOpenCodeCredential(), { id: "raced", accessToken: "access-winner" });
});

test("invalid_grant with an unchanged row is a login error", async () => {
	createDatabase([{ id: "revoked", value: credential({ refresh: "secret-refresh-token" }) }]);
	stubFetch(() => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.ok(error instanceof OpenCodeAuthError);
		assert.match(error.message, /opencode auth login opencode/);
		assert.doesNotMatch(error.message, /secret-refresh-token/);
		return true;
	});
});

test("a deactivated credential is a login error but a NULL active row still loads", async () => {
	createDatabase([{ id: "logged-out", value: credential({ type: "key", key: "stale-key" }), active: 0 }]);
	const calls = stubFetch(() => {
		throw new Error("no request expected");
	});
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.ok(error instanceof OpenCodeAuthError);
		assert.match(error.message, /opencode auth login opencode/);
		return true;
	});
	assert.equal(calls.length, 0);

	createDatabase([{ id: "null-active", value: credential({ type: "key", key: "null-key" }), active: null }]);
	assert.deepEqual(await getOpenCodeCredential(), { id: "null-active", accessToken: "null-key" });

	createDatabase([
		{ id: "logged-out-newer", value: credential({ type: "key", key: "stale-key" }), active: 0, created: 2 },
		{ id: "null-active-older", value: credential({ type: "key", key: "null-key" }), active: null, created: 1 },
	]);
	assert.deepEqual(await getOpenCodeCredential(), { id: "null-active-older", accessToken: "null-key" });
});

test("auth failures name login; transport and server failures say retry without leaking secrets", async () => {
	createDatabase([{ id: "revoked", value: credential({ refresh: "secret-refresh-token" }) }]);
	stubFetch(() => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.match(error.message, /opencode auth login opencode/);
		assert.doesNotMatch(error.message, /secret-refresh-token/);
		return true;
	});

	createDatabase([{ id: "down", value: credential({ refresh: "secret-refresh-token" }) }]);
	stubFetch(() => new Response("nope", { status: 503 }));
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.match(error.message, /Retry/);
		assert.doesNotMatch(error.message, /opencode auth login opencode/);
		assert.doesNotMatch(error.message, /secret-refresh-token/);
		return true;
	});

	createDatabase([{ id: "offline", value: credential({ refresh: "secret-refresh-token" }) }]);
	stubFetch(() => {
		throw new TypeError("network down");
	});
	await assert.rejects(getOpenCodeCredential(), (error: Error) => {
		assert.match(error.message, /Retry/);
		assert.doesNotMatch(error.message, /opencode auth login opencode/);
		return true;
	});
});

test("relative OPENCODE_DB resolves under the OpenCode data directory", async () => {
	sandbox();
	process.env.OPENCODE_DB = "custom/cred.db";
	const target = path.join(process.env.XDG_DATA_HOME!, "opencode", "custom", "cred.db");
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const db = new DatabaseSync(target);
	db.exec(
		"CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)",
	);
	db.prepare(
		"INSERT INTO credential (id, integration_id, value, active, time_created) VALUES ('relative', 'opencode', ?, 1, 1)",
	).run(credential({ type: "key", key: "relative-key" }));
	db.close();
	assert.deepEqual(await getOpenCodeCredential(), { id: "relative", accessToken: "relative-key" });
});
