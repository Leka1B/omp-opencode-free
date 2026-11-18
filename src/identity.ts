import { createHash, randomBytes } from "node:crypto";

const REGISTRY_URL = "https://registry.npmjs.org/opencode-ai/latest";
const FALLBACK_VERSION = "1.19.6";
const VERSION_FLOOR = [1, 17, 0] as const;
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function isSupportedVersion(version: string): boolean {
	const match = VERSION_PATTERN.exec(version);
	if (!match) return false;
	const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
	for (let i = 0; i < 3; i++) {
		if (parts[i] !== VERSION_FLOOR[i]) return parts[i]! > VERSION_FLOOR[i]!;
	}
	return true;
}

async function lookupUserAgent(): Promise<string> {
	try {
		const response = await fetch(REGISTRY_URL, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(1500),
		});
		if (!response.ok) return `opencode/${FALLBACK_VERSION}`;
		const body: unknown = await response.json();
		const version = (body as { version?: unknown } | null)?.version;
		if (typeof version === "string" && isSupportedVersion(version)) return `opencode/${version}`;
	} catch {
		// Registry unavailable or malformed: the fallback UA is valid for the API.
	}
	return `opencode/${FALLBACK_VERSION}`;
}

let userAgentPromise: Promise<string> | undefined;

/** Full `User-Agent` value (`opencode/<version>`), looked up and cached once per process. */
export function getOpenCodeUserAgent(): Promise<string> {
	userAgentPromise ??= lookupUserAgent();
	return userAgentPromise;
}

// Same identifier algorithm as anomalyco/opencode packages/schema/src/identifier.ts:
// 12 hex chars from BigInt(timestamp) * 0x1000n + counter (inverted when
// descending), then 14 base62 random chars.
let idTimestamp = 0;
let idCounter = 0;

function createId(descending: boolean, timestamp = Date.now()): string {
	if (timestamp !== idTimestamp) {
		idTimestamp = timestamp;
		idCounter = 0;
	}
	idCounter++;

	const current = BigInt(timestamp) * 0x1000n + BigInt(idCounter);
	const value = descending ? ~current : current;
	const time = Array.from({ length: 6 }, (_, index) =>
		Number((value >> BigInt(40 - 8 * index)) & 0xffn)
			.toString(16)
			.padStart(2, "0"),
	).join("");
	const bytes = randomBytes(14);
	return time + Array.from(bytes, (byte) => ID_CHARS[byte % 62]).join("");
}

const sessionIds = new Map<string, string>();

/**
 * Headers OpenCode's CLI sends for OpenAI chat requests. `sessionKey` maps to a
 * stable `x-opencode-session`; every call gets a fresh `x-opencode-request`.
 */
export function createOpenCodeHeaders(
	accessToken: string,
	userAgent: string,
	cwd: string,
	sessionKey?: string,
): Record<string, string> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${accessToken}`,
		"User-Agent": userAgent,
		"x-opencode-client": "cli",
		"x-opencode-project": createHash("sha1").update(cwd).digest("hex"),
		"x-opencode-request": `msg_${createId(false)}`,
	};
	if (sessionKey !== undefined && sessionKey.length > 0) {
		let sessionId = sessionIds.get(sessionKey);
		if (sessionId === undefined) {
			sessionId = `ses_${createId(true)}`;
			sessionIds.set(sessionKey, sessionId);
		}
		headers["x-opencode-session"] = sessionId;
	}
	return headers;
}
