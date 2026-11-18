/**
 * Active OpenCode Console credential loading and rotation.
 *
 * Reads the same SQLite credential row OpenCode itself uses and refreshes an
 * expired OAuth token against the Console device-token endpoint. Only the
 * access token leaves this module; refresh token and account metadata never do.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface OpenCodeCredential {
	id: string;
	accessToken: string;
}

export class OpenCodeAuthError extends Error {}

const LOGIN_HINT = "Run `opencode auth login opencode` to log in.";
const RETRY_HINT = "Retry the request.";
/** Refresh this far ahead of the wire expiry so an in-flight turn cannot use a stale token. */
const REFRESH_AHEAD_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const DEFAULT_SERVER = "https://opencode.ai/console";
const CREDENTIAL_QUERY =
	"SELECT id, value, active FROM credential WHERE integration_id = 'opencode' ORDER BY COALESCE(active, 1) DESC, time_created DESC, id DESC LIMIT 1";

interface StoredValue {
	type?: unknown;
	key?: unknown;
	access?: unknown;
	refresh?: unknown;
	expires?: unknown;
	metadata?: unknown;
	[key: string]: unknown;
}

interface StoredRow {
	id: string;
	value: string;
}

function databaseFile(): string {
	const configured = process.env.OPENCODE_DB;
	if (configured) {
		return path.isAbsolute(configured)
			? configured
			: path.join(dataDirectory(), configured);
	}
	return path.join(dataDirectory(), "opencode.db");
}

function dataDirectory(): string {
	const xdg = process.env.XDG_DATA_HOME;
	const base = xdg ? xdg : path.join(os.homedir(), ".local", "share");
	return path.join(base, "opencode");
}

function loginError(detail: string): OpenCodeAuthError {
	return new OpenCodeAuthError(`${detail} ${LOGIN_HINT}`);
}

function retryError(detail: string): OpenCodeAuthError {
	return new OpenCodeAuthError(`${detail} ${RETRY_HINT}`);
}

function asObject(value: unknown): StoredValue | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as StoredValue)
		: null;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** Read the newest active row, mapping missing/unreadable storage to a login error. */
function readActiveRow(): StoredRow {
	const file = databaseFile();
	if (!fs.existsSync(file)) {
		throw loginError(`OpenCode credential database not found at ${file}.`);
	}
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
		const row = db.prepare(CREDENTIAL_QUERY).get() as
			| { id?: unknown; value?: unknown; active?: unknown }
			| undefined;
		if (!row || row.active === 0) {
			throw loginError("No active OpenCode Console credential.");
		}
		if (typeof row.id !== "string" || typeof row.value !== "string") {
			throw loginError("The stored OpenCode Console credential is malformed.");
		}
		return { id: row.id, value: row.value };
	} catch (error) {
		if (error instanceof OpenCodeAuthError) throw error;
		throw loginError("The OpenCode credential store could not be read.");
	} finally {
		db?.close();
	}
}

function parseStored(row: StoredRow): StoredValue {
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.value);
	} catch {
		throw loginError("The stored OpenCode Console credential is malformed.");
	}
	const value = asObject(parsed);
	if (!value) {
		throw loginError("The stored OpenCode Console credential is malformed.");
	}
	return value;
}

function keyCredential(row: StoredRow, value: StoredValue): OpenCodeCredential | null {
	if (value.type !== "key") return null;
	const key = nonEmptyString(value.key);
	if (!key || key === "public") {
		throw loginError("The stored OpenCode Console API key is unusable.");
	}
	return { id: row.id, accessToken: key };
}

function freshOAuthCredential(row: StoredRow, value: StoredValue): OpenCodeCredential | null {
	if (value.type !== "oauth") {
		throw loginError("The stored OpenCode Console credential has an unknown type.");
	}
	const access = nonEmptyString(value.access);
	const expires = typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : 0;
	if (access && access !== "public" && expires > Date.now() + REFRESH_AHEAD_MS) {
		return { id: row.id, accessToken: access };
	}
	return null;
}

function usableCredential(row: StoredRow): OpenCodeCredential | null {
	const value = parseStored(row);
	return keyCredential(row, value) ?? freshOAuthCredential(row, value);
}

/** Re-read the active row; null when storage is unreadable or the credential is unusable. */
function reloadUsableCredential(): OpenCodeCredential | null {
	try {
		return usableCredential(readActiveRow());
	} catch (error) {
		if (error instanceof OpenCodeAuthError) return null;
		throw error;
	}
}

const refreshFlights = new Map<string, Promise<OpenCodeCredential>>();

export async function getOpenCodeCredential(): Promise<OpenCodeCredential> {
	const row = readActiveRow();
	const value = parseStored(row);
	const key = keyCredential(row, value);
	if (key) return key;
	const fresh = freshOAuthCredential(row, value);
	if (fresh) return fresh;

	const existing = refreshFlights.get(row.id);
	if (existing) return existing;
	const flight = refresh(row, value).finally(() => {
		if (refreshFlights.get(row.id) === flight) refreshFlights.delete(row.id);
	});
	refreshFlights.set(row.id, flight);
	return flight;
}

interface RefreshTokenResponse {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	error?: unknown;
}

function refreshServer(value: StoredValue): string {
	const metadata = asObject(value.metadata);
	const server = nonEmptyString(metadata?.server) ?? DEFAULT_SERVER;
	return `${server.replace(/\/+$/, "")}/auth/device/token`;
}

async function refresh(row: StoredRow, value: StoredValue): Promise<OpenCodeCredential> {
	const refreshToken = nonEmptyString(value.refresh);
	if (!refreshToken) {
		throw loginError("The OpenCode Console session has no refresh token.");
	}

	let response: Response;
	try {
		response = await fetch(refreshServer(value), {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: "opencode-cli",
			}),
			signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
		});
	} catch {
		throw retryError("Could not reach the OpenCode Console token service.");
	}

	if (response.status === 400 || response.status === 401) {
		const usable = reloadUsableCredential();
		if (usable) return usable;
		throw loginError("The OpenCode Console login is no longer valid.");
	}
	if (!response.ok) {
		throw retryError(`The OpenCode Console token service responded with HTTP ${response.status}.`);
	}

	let payload: RefreshTokenResponse;
	try {
		payload = (await response.json()) as RefreshTokenResponse;
	} catch {
		throw retryError("The OpenCode Console token service returned an unreadable response.");
	}
	if (payload.error === "invalid_grant") {
		const usable = reloadUsableCredential();
		if (usable) return usable;
		throw loginError("The OpenCode Console login is no longer valid.");
	}
	const access = nonEmptyString(payload.access_token);
	const nextRefresh = nonEmptyString(payload.refresh_token);
	const expiresIn = payload.expires_in;
	if (!access || !nextRefresh || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
		throw retryError("The OpenCode Console token service returned an unusable token.");
	}

	const nextValue: StoredValue = {
		...value,
		access,
		refresh: nextRefresh,
		expires: Date.now() + expiresIn * 1000,
	};
	const stored = persist(row, nextValue);
	return stored ?? reloadAfterConflict();
}

/** Compare-and-swap against the exact JSON this refresh started from. */
function persist(row: StoredRow, value: StoredValue): OpenCodeCredential | null {
	const file = databaseFile();
	if (!fs.existsSync(file)) {
		throw retryError("The OpenCode credential store disappeared during refresh.");
	}
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file, { timeout: 5000 });
		const result = db
			.prepare("UPDATE credential SET value = ? WHERE id = ? AND value = ?")
			.run(JSON.stringify(value), row.id, row.value);
		return Number(result.changes) > 0 ? { id: row.id, accessToken: value.access as string } : null;
	} catch {
		throw retryError("The rotated OpenCode Console credential could not be saved.");
	} finally {
		db?.close();
	}
}

/** A concurrent login/refresh won the CAS: use its row when it is usable. */
function reloadAfterConflict(): OpenCodeCredential {
	const usable = reloadUsableCredential();
	if (usable) return usable;
	throw retryError("The OpenCode Console credential changed during refresh.");
}
