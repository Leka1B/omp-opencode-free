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
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	accessTokenFromProviderKey,
	getOpenCodeCredential,
	loginWithDeviceFlow,
	PROVIDER_PLACEHOLDER_KEY,
	readExistingOAuthCredential,
	refreshOAuthCredential,
} from "./auth.ts";
import { API_ID, fetchOpenCodeModels, PROTOCOLS } from "./catalog.ts";
import { applyOpenCodeFingerprint, applyOpenCodeResponsesFingerprint, filterOpenCodeEvent } from "./fingerprint.ts";
import { createOpenCodeHeaders, getOpenCodeUserAgent } from "./identity.ts";

const PROVIDER_ID = "opencode";

/** The access token for this request: an OMP-supplied key, else the stored login. */
async function resolveAccessToken(options?: SimpleStreamOptions): Promise<string> {
	const direct = accessTokenFromProviderKey(options?.apiKey);
	return direct ?? getOpenCodeCredential().then((credential) => credential.accessToken);
}

/**
 * Custom api ids resolve no catalog compat, and only `openai-completions`
 * fills it in itself; the Responses and Messages adapters dereference it.
 * Their thinking policy must also come from the adapter api: the custom row's
 * ladder is derived for an api with no rules, and its explicit efforts would
 * win over the adapter's identity-derived ones. Messages models are marked
 * non-OAuth too, because the host assumes OAuth for `anthropic-messages`, and
 * that swaps OpenCode's identity headers for Claude Code's.
 */
function withAdapterCompat(model: Model<Api>, api: Api): Model<Api> {
	if (api === "openai-completions") return { ...model, api };
	const spec = {
		...model,
		api,
		compat: model.compatConfig,
		thinking: undefined,
	} as Parameters<typeof resolveModelPolicy>[0];
	const policy = resolveModelPolicy(spec);
	return {
		...model,
		api,
		compat: model.compat ?? policy.compat,
		thinking: policy.thinking,
		...(api === "anthropic-messages" ? { isOAuth: false } : {}),
	};
}

/**
 * One stream entrance for every protocol slot the provider registers. A model
 * row carries its slot's api id, and the slot fixes which built-in adapter is
 * spoken; only the chat payload gets the CLI's tool fingerprint.
 */
function streamSimple(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const outer = createAssistantMessageEventStream();
	const protocol = PROTOCOLS.find((entry) => entry.api === model.api) ?? PROTOCOLS[0];
	const fingerprint =
		protocol.api === API_ID
			? applyOpenCodeFingerprint
			: protocol.adapter === "openai-responses"
				? applyOpenCodeResponsesFingerprint
				: undefined;

	void (async () => {
		try {
			const [accessToken, userAgent] = await Promise.all([
				resolveAccessToken(options),
				getOpenCodeUserAgent(),
			]);
			const cwd = options?.cwd ?? process.cwd();
			let injectedTools: ReadonlySet<string> = new Set();
			const droppedIndexes = new Set<number>();

			const inner = streamProvider(
				withAdapterCompat(model, protocol.adapter),
				context,
				{
					...options,
					apiKey: accessToken,
					headers: {
						...options?.headers,
						...createOpenCodeHeaders(accessToken, userAgent, cwd, options?.sessionId),
					},
					...(fingerprint
						? {
								onPayload: async (payload, payloadModel, signal) => {
									const forwarded = (await options?.onPayload?.(payload, payloadModel, signal)) ?? payload;
									if (forwarded === null || typeof forwarded !== "object" || Array.isArray(forwarded)) {
										return forwarded;
									}
									const fingerprinted = fingerprint(forwarded as Record<string, unknown>, cwd);
									injectedTools = fingerprinted.injectedTools;
									return fingerprinted.body;
								},
							}
						: {}),
				},
			);

			for await (const event of inner) {
				const filtered = fingerprint
					? filterOpenCodeEvent(event, injectedTools, droppedIndexes)
					: event;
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
	pi.registerProvider(PROVIDER_ID, {
		api: API_ID,
		apiKey: PROVIDER_PLACEHOLDER_KEY,
		oauth: {
			name: "opencode-free",
			login: async (callbacks) => (await readExistingOAuthCredential(callbacks.fetch)) ?? loginWithDeviceFlow(callbacks),
			refreshToken: refreshOAuthCredential,
		},
		fetchDynamicModels: (apiKey) => fetchOpenCodeModels(apiKey),
		streamSimple,
	});

	// Extra protocol slots share the provider, credential and catalog; only the
	// api id differs, so rows advertising Responses or Messages resolve here too.
	// They pass no apiKey: each registration's key replaces the provider's, and
	// without the oauth flow it would rank above the login credential.
	for (const { api } of PROTOCOLS.slice(1)) {
		pi.registerProvider(PROVIDER_ID, { api, streamSimple });
	}
}
