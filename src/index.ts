/**
 * omp-opencode-free — use OpenCode's free models through your own Console login.
 *
 * Registers an `opencode` provider whose credential, headers and payloads
 * mimic the OpenCode CLI closely enough for the free inference endpoint, and
 * whose live catalog comes from the authenticated `/inference/v1/models` list.
 */

import {
	createAssistantMessageEventStream,
	streamSimple as streamProvider,
	type Api,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import {
	accessTokenFromProviderKey,
	getOpenCodeCredential,
	loginWithDeviceFlow,
	PROVIDER_PLACEHOLDER_KEY,
	readExistingOAuthCredential,
	refreshOAuthCredential,
} from "./auth.ts";
import { fetchOpenCodeModels } from "./catalog.ts";
import { applyOpenCodeFingerprint, filterOpenCodeEvent } from "./fingerprint.ts";
import { createOpenCodeHeaders, getOpenCodeUserAgent } from "./identity.ts";

const API_ID = "opencode-console-chat";
const PROVIDER_ID = "opencode";
const BASE_URL = "https://opencode.ai/inference/v1";

function streamSimple(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const outer = createAssistantMessageEventStream();

	void (async () => {
		try {
			const direct = accessTokenFromProviderKey(options?.apiKey);
			const [accessToken, userAgent] = await Promise.all([
				direct ?? getOpenCodeCredential().then((credential) => credential.accessToken),
				getOpenCodeUserAgent(),
			]);
			const cwd = options?.cwd ?? process.cwd();
			let injectedTools: ReadonlySet<string> = new Set();
			const droppedIndexes = new Set<number>();

			const inner = streamProvider(
				{ ...model, api: "openai-completions" } as Model<"openai-completions">,
				context,
				{
					...options,
					apiKey: accessToken,
					headers: {
						...options?.headers,
						...createOpenCodeHeaders(accessToken, userAgent, cwd, options?.sessionId),
					},
					onPayload: async (payload, payloadModel, signal) => {
						const forwarded = (await options?.onPayload?.(payload, payloadModel, signal)) ?? payload;
						if (forwarded === null || typeof forwarded !== "object" || Array.isArray(forwarded)) {
							return forwarded;
						}
						const fingerprinted = applyOpenCodeFingerprint(
							forwarded as Record<string, unknown>,
							cwd,
						);
						injectedTools = fingerprinted.injectedTools;
						return fingerprinted.body;
					},
				},
			);

			for await (const event of inner) {
				const filtered = filterOpenCodeEvent(event, injectedTools, droppedIndexes);
				if (filtered) outer.push(filtered);
			}
			if (!outer.done) outer.end();
		} catch (error) {
			outer.fail(error instanceof Error ? error : new Error(String(error)));
		}
	})();

	return outer;
}

export default function opencodeConsole(pi: ExtensionAPI): void {
	const config: ProviderConfig = {
		baseUrl: BASE_URL,
		api: API_ID,
		apiKey: PROVIDER_PLACEHOLDER_KEY,
		oauth: {
			name: "opencode-free",
			login: async (callbacks) => (await readExistingOAuthCredential(callbacks.fetch)) ?? loginWithDeviceFlow(callbacks),
			refreshToken: refreshOAuthCredential,
		},
		fetchDynamicModels: (apiKey) => fetchOpenCodeModels(apiKey),
		streamSimple,
	};
	pi.registerProvider(PROVIDER_ID, config);
}
