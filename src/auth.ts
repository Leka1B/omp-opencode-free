/**
 * Active OpenCode Console credential loading and rotation.
 *
 * Reads the same SQLite credential row OpenCode itself uses and refreshes an
 * expired OAuth token against the Console device-token endpoint. Streams see
 * only the access token; login and OMP refresh hand whole grants to OMP's
 * credential store, and reusing an expired OpenCode row rotates it once
 * through the shared CAS path.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import { getOpenCodeUserAgent } from "./identity.ts";

export interface OpenCodeCredential {
	id: string;
	accessToken: string;
}

export class OpenCodeAuthError extends Error {}

class OpenCodeLoginExpiredError extends OpenCodeAuthError {
	constructor() {
		super(`The OpenCode Console login is no longer valid. ${LOGIN_HINT}`);
	}
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Key OMP keeps in the provider config; it is not a real bearer token. */
export const PROVIDER_PLACEHOLDER_KEY = "external-opencode-console";

const LOGIN_HINT = "Run /login (or `opencode auth login opencode`) to log in.";
const RETRY_HINT = "Retry the request.";
/** Refresh this far ahead of the wire expiry so an in-flight turn cannot use a stale token. */
const REFRESH_AHEAD_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const DEFAULT_SERVER = "https://opencode.ai/console";
const DEVICE_CODE_TIMEOUT_MS = 30_000;
const DEVICE_TOKEN_TIMEOUT_MS = 30_000;
const DEVICE_INTERVAL_FALLBACK_MS = 5_000;
const DEVICE_SLOW_DOWN_MS = 5_000;
const DEVICE_TOKEN_URL = `${DEFAULT_SERVER}/auth/device/token`;
const UNREADABLE_RESPONSE = "The OpenCode Console sign-in service returned an unreadable response.";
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

/** Single-flight refresh keyed by row id, so login and streams share one exchange. */
function sharedRefresh(row: StoredRow, value: StoredValue, fetchImpl: FetchFn = fetch): Promise<OpenCodeCredential> {
	const existing = refreshFlights.get(row.id);
	if (existing) return existing;
	const flight = refresh(row, value, fetchImpl).finally(() => {
		if (refreshFlights.get(row.id) === flight) refreshFlights.delete(row.id);
	});
	refreshFlights.set(row.id, flight);
	return flight;
}

export async function getOpenCodeCredential(): Promise<OpenCodeCredential> {
	const row = readActiveRow();
	const value = parseStored(row);
	const key = keyCredential(row, value);
	if (key) return key;
	const fresh = freshOAuthCredential(row, value);
	if (fresh) return fresh;

	return sharedRefresh(row, value);
}

interface RefreshTokenResponse {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	error?: unknown;
}

interface TokenGrant {
	access: string;
	refresh: string;
	expires: number;
}

function refreshServer(value: StoredValue): string {
	const metadata = asObject(value.metadata);
	const server = nonEmptyString(metadata?.server) ?? DEFAULT_SERVER;
	return `${server.replace(/\/+$/, "")}/auth/device/token`;
}

function positiveNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Pure token exchange: no database access, no persistence. */
async function exchangeRefreshToken(
	refreshToken: string,
	tokenUrl = DEVICE_TOKEN_URL,
	fetchImpl: FetchFn = fetch,
): Promise<TokenGrant> {
	let response: Response;
	try {
		response = await fetchImpl(tokenUrl, {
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
		throw new OpenCodeLoginExpiredError();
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
		throw new OpenCodeLoginExpiredError();
	}
	const access = nonEmptyString(payload.access_token);
	const refresh = nonEmptyString(payload.refresh_token);
	const expiresIn = positiveNumber(payload.expires_in);
	if (!access || !refresh || expiresIn === null) {
		throw retryError("The OpenCode Console token service returned an unusable token.");
	}

	return { access, refresh, expires: Date.now() + expiresIn * 1000 };
}

async function refresh(row: StoredRow, value: StoredValue, fetchImpl: FetchFn = fetch): Promise<OpenCodeCredential> {
	const refreshToken = nonEmptyString(value.refresh);
	if (!refreshToken) {
		throw loginError("The OpenCode Console session has no refresh token.");
	}

	let grant: TokenGrant;
	try {
		grant = await exchangeRefreshToken(refreshToken, refreshServer(value), fetchImpl);
	} catch (error) {
		if (!(error instanceof OpenCodeLoginExpiredError)) throw error;
		const usable = reloadUsableCredential();
		if (usable) return usable;
		throw error;
	}

	const nextValue: StoredValue = {
		...value,
		access: grant.access,
		refresh: grant.refresh,
		expires: grant.expires,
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

/** Non-empty display metadata OpenCode stamps on the stored row, reshaped for OMP. */
function oauthMetadata(value: StoredValue): Partial<OAuthCredentials> {
	const metadata = asObject(value.metadata);
	const email = nonEmptyString(metadata?.email);
	const accountId = nonEmptyString(metadata?.accountID);
	const orgId = nonEmptyString(metadata?.orgID);
	const orgName = nonEmptyString(metadata?.orgName);
	return {
		...(email ? { email } : {}),
		...(accountId ? { accountId } : {}),
		...(orgId ? { orgId } : {}),
		...(orgName ? { orgName } : {}),
	};
}

/** Whole grant from a stored row, or null when it cannot authenticate. */
function storedGrant(value: StoredValue): OAuthCredentials | null {
	const access = nonEmptyString(value.access);
	const refresh = nonEmptyString(value.refresh);
	if (!access || access === "public" || !refresh) return null;
	const expires = typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : 0;
	const metadata = asObject(value.metadata);
	const server = (nonEmptyString(metadata?.server) ?? DEFAULT_SERVER).replace(/\/+$/, "");
	return {
		access,
		refresh,
		expires,
		...oauthMetadata(value),
		...(server === DEFAULT_SERVER ? {} : { enterpriseUrl: server }),
	};
}

/**
 * OpenCode DB credential to reuse when `/login` opens, or null to start the
 * device flow. Never reads OMP's credential store.
 */
export async function readExistingOAuthCredential(
	fetchImpl: FetchFn = fetch,
): Promise<OAuthCredentials | string | null> {
	let row: StoredRow;
	let value: StoredValue;
	try {
		row = readActiveRow();
		value = parseStored(row);
	} catch (error) {
		if (error instanceof OpenCodeAuthError) return null;
		throw error;
	}

	if (value.type === "key") {
		const key = nonEmptyString(value.key);
		return key && key !== "public" ? key : null;
	}
	if (value.type !== "oauth") return null;

	const expires = typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : 0;
	const refresh = nonEmptyString(value.refresh);
	if (!refresh) {
		// Without a refresh token only a still-fresh access token is reusable.
		const access = nonEmptyString(value.access);
		return access && access !== "public" && expires > Date.now() + REFRESH_AHEAD_MS ? access : null;
	}
	const grant = storedGrant(value);
	if (grant && grant.expires > Date.now() + REFRESH_AHEAD_MS) return grant;

	// Same single-flight, custom-server, CAS-persisting path streams use, so the
	// rotated token is saved once and OMP receives the persisted grant.
	try {
		await sharedRefresh(row, value, fetchImpl);
	} catch (error) {
		if (error instanceof OpenCodeAuthError) return null;
		throw error;
	}
	let rotated: StoredValue;
	try {
		rotated = parseStored(readActiveRow());
	} catch (error) {
		if (error instanceof OpenCodeAuthError) return null;
		throw error;
	}
	return storedGrant(rotated);
}

function unreadableResponse(): OpenCodeAuthError {
	return retryError(UNREADABLE_RESPONSE);
}

function cancelledError(): Error {
	return new Error("OpenCode Console login cancelled.");
}

/** Sleep that rejects as soon as the login is cancelled. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(cancelledError());
			return;
		}
		let timer: NodeJS.Timeout | undefined;
		const onAbort = () => {
			clearTimeout(timer);
			reject(cancelledError());
		};
		timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** POST JSON to the Console sign-in service, mapping transport failures and cancellation. */
async function postDeviceRequest(
	url: string,
	body: Record<string, unknown>,
	userAgent: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	fetchImpl: FetchFn,
): Promise<{ status: number; payload: StoredValue | null }> {
	let response: Response;
	try {
		response = await fetchImpl(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": userAgent },
			body: JSON.stringify(body),
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
		});
	} catch {
		if (signal?.aborted) throw cancelledError();
		throw retryError("Could not reach the OpenCode Console sign-in service.");
	}
	let payload: StoredValue | null;
	try {
		payload = asObject(await response.json());
	} catch {
		payload = null;
	}
	return { status: response.status, payload };
}

/** Console device-code login; stores nothing itself, OMP persists the returned grant. */
export async function loginWithDeviceFlow(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const userAgent = await getOpenCodeUserAgent();
	const fetchImpl = callbacks.fetch ?? fetch;
	let server = DEFAULT_SERVER;
	try {
		const metadata = asObject(parseStored(readActiveRow()).metadata);
		const configured = nonEmptyString(metadata?.server);
		if (configured) server = configured.replace(/\/+$/, "");
	} catch (error) {
		if (!(error instanceof OpenCodeAuthError)) throw error;
	}
	const code = await postDeviceRequest(
		`${server}/auth/device/code`,
		{ client_id: "opencode-cli", supports_org_scope: true },
		userAgent,
		callbacks.signal,
		DEVICE_CODE_TIMEOUT_MS,
		fetchImpl,
	);
	const deviceCode = nonEmptyString(code.payload?.device_code);
	const userCode = nonEmptyString(code.payload?.user_code);
	const verificationUri = nonEmptyString(code.payload?.verification_uri_complete);
	const expiresIn = positiveNumber(code.payload?.expires_in);
	if (code.status < 200 || code.status >= 300 || !deviceCode || !userCode || !verificationUri || expiresIn === null) {
		throw unreadableResponse();
	}

	let url: URL;
	try {
		url = new URL(verificationUri, `${server}/`);
	} catch {
		throw unreadableResponse();
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw unreadableResponse();
	callbacks.onAuth({ url: url.href, instructions: `Enter code: ${userCode}` });

	const deadline = Date.now() + expiresIn * 1000;
	const intervalSeconds = positiveNumber(code.payload?.interval);
	let pollMs = intervalSeconds === null ? DEVICE_INTERVAL_FALLBACK_MS : intervalSeconds * 1000;
	while (Date.now() < deadline) {
		await delay(pollMs, callbacks.signal);
		const token = await postDeviceRequest(
			`${server}/auth/device/token`,
			{
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				device_code: deviceCode,
				client_id: "opencode-cli",
			},
			userAgent,
			callbacks.signal,
			DEVICE_TOKEN_TIMEOUT_MS,
			fetchImpl,
		);
		const access = nonEmptyString(token.payload?.access_token);
		const refresh = nonEmptyString(token.payload?.refresh_token);
		const tokenExpiresIn = positiveNumber(token.payload?.expires_in);
		if (access && refresh && tokenExpiresIn !== null) {
			return {
				access,
				refresh,
				expires: Date.now() + tokenExpiresIn * 1000,
				...(server === DEFAULT_SERVER ? {} : { enterpriseUrl: server }),
			};
		}
		const error = nonEmptyString(token.payload?.error);
		if (error === "authorization_pending") continue;
		if (error === "slow_down") {
			pollMs += DEVICE_SLOW_DOWN_MS;
			continue;
		}
		if (error) throw loginError(`OpenCode Console sign-in failed: ${error}.`);
		throw unreadableResponse();
	}
	throw loginError("The OpenCode Console device authorization expired.");
}

/** OMP `oauth.refreshToken` seam: exchange the stored refresh token without touching the DB. */
export async function refreshOAuthCredential(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const server = credentials.enterpriseUrl?.replace(/\/+$/, "");
	const tokenUrl = server ? `${server}/auth/device/token` : DEVICE_TOKEN_URL;
	const grant = await exchangeRefreshToken(credentials.refresh, tokenUrl);
	return { ...credentials, access: grant.access, refresh: grant.refresh, expires: grant.expires };
}

/** Real bearer from an OMP-supplied key; the provider placeholder counts as absent. */
export function accessTokenFromProviderKey(apiKey: unknown): string | undefined {
	return typeof apiKey === "string" && apiKey.length > 0 && apiKey !== PROVIDER_PLACEHOLDER_KEY ? apiKey : undefined;
}
