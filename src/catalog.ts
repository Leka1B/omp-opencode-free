/**
 * Live free-model discovery for the OpenCode inference catalog.
 *
 * OMP owns the 24-hour cache and offline fallback; this module only turns the
 * authenticated catalog response into provider model rows.
 */

import type { Effort } from "@oh-my-pi/pi-ai";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { getOpenCodeCredential } from "./auth.ts";
import { createOpenCodeHeaders, getOpenCodeUserAgent } from "./identity.ts";

const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CATALOG_TIMEOUT_MS = 10_000;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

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

function advertisedEfforts(reasoning: Record<string, unknown> | null): Effort[] {
	const advertised = Array.isArray(reasoning?.effort) ? reasoning.effort : [];
	return EFFORT_ORDER.filter((effort) => advertised.includes(effort)) as Effort[];
}

function toModel(row: Record<string, unknown>): ProviderModelConfig | null {
	const id = typeof row.id === "string" ? row.id.trim() : "";
	if (!id || row.status === "deprecated") return null;

	const cost = asRecord(row.cost);
	const text = asRecord(cost?.text);
	const inputCost = asRecord(text?.input);
	const outputCost = asRecord(text?.output);
	if (!zeroPrice(inputCost) || !zeroPrice(outputCost)) return null;

	const capabilities = asRecord(row.capabilities);
	const tools = asRecord(capabilities?.tools);
	if (tools?.supported !== true) return null;

	const modalities = asRecord(row.modalities);
	const outputs = Array.isArray(modalities?.output) ? modalities.output : [];
	if (!outputs.includes("text")) return null;

	const limit = asRecord(row.limit);
	const contextWindow = finitePositive(limit?.context);
	const maxTokens = finitePositive(limit?.output);
	if (contextWindow === null || maxTokens === null) return null;

	const api = asRecord(asRecord(row.api)?.["chat-completions"]);
	// Live catalogs spell the chat endpoint `base_url`; accept `url` too.
	const endpoint = api && (typeof api.url === "string" ? api.url : api.base_url);
	if (typeof endpoint !== "string" || endpoint.length === 0) return null;

	const inputs = Array.isArray(modalities?.input) ? modalities.input : [];
	const hasImage = inputs.some(
		(value) => value === "image" || (typeof value === "string" && value.startsWith("image/")),
	);
	const reasoning = asRecord(capabilities?.reasoning);
	const efforts = advertisedEfforts(reasoning);

	return {
		id,
		name: typeof row.name === "string" && row.name.length > 0 ? row.name : id,
		reasoning: reasoning?.supported === true,
		...(efforts.length > 0 ? { thinking: { mode: "effort" as const, efforts } } : {}),
		input: hasImage ? ["text", "image"] : ["text"],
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
	const models: ProviderModelConfig[] = [];
	for (const row of data) {
		const record = asRecord(row);
		if (!record) continue;
		const model = toModel(record);
		if (model) models.push(model);
	}
	return models;
}

export async function fetchOpenCodeModels(): Promise<ProviderModelConfig[]> {
	const [credential, userAgent] = await Promise.all([getOpenCodeCredential(), getOpenCodeUserAgent()]);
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
