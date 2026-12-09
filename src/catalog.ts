/**
 * Live free-model discovery for the OpenCode inference catalog.
 *
 * OMP owns the 24-hour cache and offline fallback; this module only turns the
 * authenticated catalog response into provider model rows.
 */

import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { accessTokenFromProviderKey, getOpenCodeCredential } from "./auth.ts";
import { createOpenCodeHeaders, getOpenCodeUserAgent } from "./identity.ts";

const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CATALOG_TIMEOUT_MS = 10_000;
const SYSTEMONE_PATH = "/systemone/v1";

/**
 * Every row carries its own `baseUrl` because the provider registers none; OMP
 * reads it on dynamic models, though `ProviderModelConfig` omits the field.
 */
type DiscoveredModel = ProviderModelConfig & { baseUrl?: string };

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function finitePositive(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function zeroPrice(value: unknown): boolean {
	const record = asRecord(value);
	return record?.price === 0;
}

function imageInput(modalities: Record<string, unknown> | null): ("text" | "image")[] {
	const inputs = Array.isArray(modalities?.input) ? modalities.input : [];
	const hasImage = inputs.some(
		(value) => value === "image" || (typeof value === "string" && value.startsWith("image/")),
	);
	return hasImage ? ["text", "image"] : ["text"];
}

/**
 * One entry per catalog protocol the free gate serves: the key under `api`, the
 * provider API id registered as that protocol's slot, and the built-in OMP
 * adapter the slot delegates to. Slot ids must stay distinct from every OMP
 * built-in api: the custom-API registry is global by string, so registering a
 * stream under a built-in name would shadow that adapter for every provider.
 */
export const PROTOCOLS = [
	{ catalog: "chat-completions", api: "opencode-console-chat", adapter: "openai-completions" },
	{ catalog: "responses", api: "opencode-console-responses", adapter: "openai-responses" },
	{ catalog: "messages", api: "opencode-console-messages", adapter: "anthropic-messages" },
] as const;

export const API_ID = PROTOCOLS[0].api;
const SYSTEMONE_API = "typesafe";

/**
 * The endpoint a catalog row advertises, as `{ api, baseUrl }`. Free rows on
 * the chat, Responses and Messages protocols all reach the same free gate;
 * rows advertising only other protocols (live, images, ...) are skipped.
 */
function chatRoute(row: Record<string, unknown>): { api: string; baseUrl: string } | null {
	const apis = asRecord(row.api);
	for (const { catalog, api } of PROTOCOLS) {
		const entry = asRecord(apis?.[catalog]);
		// Live catalogs spell the endpoint `base_url`; accept `url` too.
		const endpoint =
			entry && (typeof entry.url === "string" && entry.url.length > 0 ? entry.url : entry.base_url);
		if (typeof endpoint !== "string" || endpoint.length === 0) continue;
		const baseUrl = endpoint.replace(/\/+$/, "");
		if (baseUrl.length > 0) return { api, baseUrl };
	}
	return null;
}

/**
 * A free System One model (OpenCode's `jev-*`) as a judge row. OMP appends
 * `/v1/systemone` to a native judge's base URL, while the catalog advertises the
 * full `<root>/systemone/v1` endpoint, so the row's base URL is the catalog root.
 */
function toJudgeModel(row: Record<string, unknown>, id: string): DiscoveredModel | null {
	const systemone = asRecord(asRecord(row.api)?.systemone);
	const endpoint =
		systemone &&
		(typeof systemone.base_url === "string" && systemone.base_url.length > 0
			? systemone.base_url
			: systemone.url);
	if (typeof endpoint !== "string" || endpoint.length === 0) return null;
	const route = endpoint.replace(/\/+$/, "");
	if (!route.endsWith(SYSTEMONE_PATH)) return null;

	const limit = asRecord(row.limit);
	const contextWindow = finitePositive(limit?.context);
	if (contextWindow === null) return null;

	return {
		id,
		name: typeof row.name === "string" && row.name.length > 0 ? row.name : id,
		api: SYSTEMONE_API,
		baseUrl: route.slice(0, -SYSTEMONE_PATH.length),
		input: imageInput(asRecord(row.modalities)),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: finitePositive(limit?.output) ?? contextWindow,
	};
}

function toModel(row: Record<string, unknown>): DiscoveredModel | null {
	const id = typeof row.id === "string" ? row.id.trim() : "";
	if (!id || row.status === "deprecated") return null;

	const cost = asRecord(row.cost);
	const text = asRecord(cost?.text);
	const inputCost = asRecord(text?.input);
	const outputCost = asRecord(text?.output);
	if (!zeroPrice(inputCost) || !zeroPrice(outputCost)) return null;

	const modalities = asRecord(row.modalities);
	const outputs = Array.isArray(modalities?.output) ? modalities.output : [];
	if (outputs.includes("decision")) return toJudgeModel(row, id);

	const capabilities = asRecord(row.capabilities);
	const tools = asRecord(capabilities?.tools);
	if (tools?.supported !== true) return null;

	if (!outputs.includes("text")) return null;

	const limit = asRecord(row.limit);
	const contextWindow = finitePositive(limit?.context);
	const maxTokens = finitePositive(limit?.output);
	if (contextWindow === null || maxTokens === null) return null;

	const route = chatRoute(row);
	if (route === null) return null;

	const reasoning = asRecord(capabilities?.reasoning);

	return {
		id,
		name: typeof row.name === "string" && row.name.length > 0 ? row.name : id,
		api: route.api,
		baseUrl: route.baseUrl,
		reasoning: reasoning?.supported === true,
		input: imageInput(modalities),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
}

export function parseOpenCodeModels(body: unknown): ProviderModelConfig[] {
	const data = asRecord(body)?.data;
	if (!Array.isArray(data)) {
		throw new Error("The OpenCode model catalog response has no data array.");
	}
	const models: DiscoveredModel[] = [];
	for (const row of data) {
		const record = asRecord(row);
		if (!record) continue;
		const model = toModel(record);
		if (model) models.push(model);
	}
	return models;
}

export async function fetchOpenCodeModels(apiKey?: string): Promise<ProviderModelConfig[]> {
	const token = accessTokenFromProviderKey(apiKey);
	const [credential, userAgent] = await Promise.all([
		token ? { accessToken: token } : getOpenCodeCredential(),
		getOpenCodeUserAgent(),
	]);
	const response = await fetch(MODELS_URL, {
		headers: {
			Accept: "application/json",
			...createOpenCodeHeaders(credential.accessToken, userAgent, process.cwd()),
		},
		signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`OpenCode model catalog request failed: HTTP ${response.status}.`);
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new Error("The OpenCode model catalog response is not valid JSON.");
	}
	return parseOpenCodeModels(body);
}
