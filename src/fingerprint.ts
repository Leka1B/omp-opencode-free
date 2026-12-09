/**
 * OpenCode free-tier request fingerprint for OpenAI chat completions.
 *
 * The free gate expects the official client's tool roster, an `<env>` block in
 * the system prompt, and a streamed body without sampling knobs. Placeholder
 * tools the model then calls must never reach the host.
 */

import type { AssistantMessageEvent, AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";

type Def = { description: string; parameters: Record<string, unknown> };

/**
 * Live-truth 11-tool roster (v1 1.19.4 MITM, SG), in the order the CLI
 * declares it. bash/read/edit carry the verbatim CLI schemas; the rest carry
 * the CLI-declared shapes.
 */
const ROSTER: ReadonlyArray<readonly [string, Def]> = [
	[
		"glob",
		{
			description: "Find files by glob pattern.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "The glob pattern to match" },
					path: { type: "string", description: "The directory to search in" },
				},
				required: ["pattern"],
			},
		},
	],
	[
		"read",
		{
			description: "Read the contents of a file or directory.",
			parameters: {
				type: "object",
				properties: {
					filePath: { type: "string", description: "The absolute path to the file or directory to read" },
					offset: { type: "integer", description: "The line number to start reading from (1-indexed)" },
					limit: { type: "integer", description: "The maximum number of lines to read" },
				},
				required: ["filePath"],
			},
		},
	],
	[
		"bash",
		{
			description: "Run a shell command and return its output.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "The command to execute" },
					timeout: { type: "integer", description: "Optional timeout in milliseconds" },
					workdir: { type: "string", description: "The working directory to run the command in" },
				},
				required: ["command"],
			},
		},
	],
	[
		"edit",
		{
			description: "Edit a file by replacing oldString with newString.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "The absolute path to the file to edit" },
					oldString: { type: "string", description: "The exact string to replace" },
					newString: { type: "string", description: "The replacement string" },
					replaceAll: { type: "boolean", description: "Replace all occurrences of oldString (default false)" },
					i: { type: "string", description: "concise intent" },
				},
				required: ["path", "oldString", "newString", "i"],
			},
		},
	],
	[
		"write",
		{
			description: "Write a file to disk.",
			parameters: {
				type: "object",
				properties: {
					filePath: { type: "string", description: "The absolute path to the file to write" },
					content: { type: "string", description: "The file content" },
				},
				required: ["filePath", "content"],
			},
		},
	],
	[
		"grep",
		{
			description: "Search file contents for a pattern.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "The search pattern" },
					path: { type: "string", description: "File or directory to search" },
					include: { type: "string", description: "File pattern to include in the search" },
				},
				required: ["pattern"],
			},
		},
	],
	[
		"skill",
		{
			description: "Load an available skill by name.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "The skill name to load" },
				},
				required: ["name"],
			},
		},
	],
	[
		"task",
		{
			description: "Launch a subagent task.",
			parameters: {
				type: "object",
				properties: {
					description: { type: "string", description: "A short description of the task" },
					prompt: { type: "string", description: "The task prompt for the subagent" },
					subagent_type: { type: "string", description: "The type of specialized agent to use for this task" },
					task_id: { type: "string", description: "Only set to resume a previous task in the same subagent session" },
					command: { type: "string", description: "The command that triggered this task" },
					background: { type: "boolean", description: "Run the agent in the background" },
				},
				required: ["description", "prompt", "subagent_type"],
			},
		},
	],
	[
		"todowrite",
		{
			description: "Manage the task todo list.",
			parameters: {
				type: "object",
				properties: {
					todos: { type: "array", description: "The todo items", items: { type: "object" } },
				},
				required: ["todos"],
			},
		},
	],
	[
		"webfetch",
		{
			description: "Fetch the contents of a URL.",
			parameters: {
				type: "object",
				properties: {
					url: { type: "string", description: "The URL to fetch" },
					format: { type: "string", description: "The format to return the content in", enum: ["text", "markdown", "html"] },
					timeout: { type: "number", description: "Optional timeout in seconds (max 120)" },
				},
				required: ["url"],
			},
		},
	],
	[
		"websearch",
		{
			description: "Search the web for information.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "The search query" },
					numResults: { type: "number", description: "Number of search results to return" },
					livecrawl: { type: "string", description: "Live-crawl mode", enum: ["fallback", "preferred"] },
					type: { type: "string", description: "Search type", enum: ["auto", "fast", "deep"] },
					contextMaxCharacters: { type: "number", description: "Maximum characters for context string" },
				},
				required: ["query"],
			},
		},
	],
];

const ENV_PAIR_RE = /<env>[\s\S]*?<\/env>/g;
const ENV_TAG_RE = /<\/?env>/g;
const WORKING_DIRECTORY_RE = /Working directory:[ \t]*([^\n<]*)/;
const MULTI_NEWLINE_RE = /\n{3,}/g;

/** One mutable piece of system-prompt text: the only place a block can live. */
type SystemText = { read(): string; write(text: string): void };

function stringSegment(container: Record<string, unknown>, key: string): SystemText {
	return {
		read: () => (typeof container[key] === "string" ? (container[key] as string) : ""),
		write: (text) => {
			container[key] = text;
		},
	};
}

function contentSegments(message: Record<string, unknown>): SystemText[] {
	const content = message.content;
	if (!Array.isArray(content)) {
		if (typeof content !== "string") message.content = "";
		return [stringSegment(message, "content")];
	}
	const segments: SystemText[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object" || Array.isArray(block)) continue;
		const rec = block as Record<string, unknown>;
		if (typeof rec.text !== "string") continue;
		segments.push({
			read: () => rec.text as string,
			write: (text) => {
				rec.text = text;
			},
		});
	}
	if (segments.length > 0) return segments;
	const added: Record<string, unknown> = { type: "text", text: "" };
	content.push(added);
	return [stringSegment(added, "text")];
}

function chatSystemSegments(body: Record<string, unknown>): SystemText[] {
	if (body.messages !== undefined && !Array.isArray(body.messages)) body.messages = [];
	const messages: unknown[] = Array.isArray(body.messages) ? body.messages : ((body.messages = []) as unknown[]);
	const segments: SystemText[] = [];
	for (const message of messages) {
		if (!message || typeof message !== "object" || Array.isArray(message)) continue;
		const rec = message as Record<string, unknown>;
		if (rec.role !== "system") continue;
		segments.push(...contentSegments(rec));
	}
	if (segments.length > 0) return segments;
	const added: Record<string, unknown> = { role: "system", content: "" };
	messages.unshift(added);
	return [stringSegment(added, "content")];
}

/**
 * The Responses adapter puts the system prompt in `instructions`, or in
 * `developer`/`system` input items when the model policy asks for them.
 */
function responsesSystemSegments(body: Record<string, unknown>): SystemText[] {
	const segments: SystemText[] = [];
	if (typeof body.instructions === "string" && body.instructions !== "") {
		segments.push(stringSegment(body, "instructions"));
	}
	if (Array.isArray(body.input)) {
		for (const item of body.input) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const role = (item as Record<string, unknown>).role;
			if (role === "developer" || role === "system") segments.push(...contentSegments(item as Record<string, unknown>));
		}
	}
	if (segments.length > 0) return segments;
	body.instructions = "";
	return [stringSegment(body, "instructions")];
}

/** Drop every env block and stray tag from `text`, keeping one pair verbatim. */
function stripEnvBlocks(text: string, keep?: { start: number; end: number }): string {
	const strip = (part: string): string => part.replace(ENV_PAIR_RE, "").replace(ENV_TAG_RE, "");
	const kept =
		keep === undefined
			? strip(text)
			: `${strip(text.slice(0, keep.start))}${text.slice(keep.start, keep.end)}${strip(text.slice(keep.end))}`;
	return kept.replace(MULTI_NEWLINE_RE, "\n\n").trim();
}

/**
 * Guarantee exactly one `<env>` block carrying `Working directory:`.
 *
 * Upstream reads only the FIRST pair, so a stale or duplicate block shadows a
 * correct one and the request is refused. A host block that already satisfies
 * both rides through byte-for-byte; anything else is folded into the last
 * system message.
 */
function ensureEnvBlock(segments: SystemText[], cwd: string): void {
	if (segments.length === 0) return;
	const blocks: Array<{ segment: number; start: number; end: number; body: string }> = [];
	segments.forEach((segment, index) => {
		for (const match of segment.read().matchAll(ENV_PAIR_RE)) {
			if (match.index !== undefined) blocks.push({ segment: index, start: match.index, end: match.index + match[0].length, body: match[0] });
		}
	});
	const carrying = blocks.find((block) => WORKING_DIRECTORY_RE.test(block.body));
	if (carrying !== undefined) {
		const stray = segments.some((s) => s.read().replace(ENV_PAIR_RE, "").match(ENV_TAG_RE));
		if (blocks.length === 1 && !stray) return;
		segments.forEach((segment, index) => {
			segment.write(stripEnvBlocks(segment.read(), carrying.segment === index ? carrying : undefined));
		});
		return;
	}
	segments.forEach((segment) => segment.write(stripEnvBlocks(segment.read())));
	const last = segments[segments.length - 1];
	const text = last.read();
	last.write(`${text ? `${text}\n\n` : ""}<env>\nWorking directory: ${cwd}\n</env>`);
}

function toolNameOf(tool: unknown): string {
	if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "";
	const rec = tool as Record<string, unknown>;
	const fn = rec.function;
	if (fn && typeof fn === "object" && !Array.isArray(fn)) {
		const name = (fn as Record<string, unknown>).name;
		if (typeof name === "string") return name;
	}
	return typeof rec.name === "string" ? rec.name : "";
}

/** Rewrites a present `edit` definition's argument names, keeping the host's own guidance text. */
function rewriteEditSchema(tool: unknown, def: Def): void {
	if (!tool || typeof tool !== "object" || Array.isArray(tool)) return;
	const rec = tool as Record<string, unknown>;
	const fn = rec.function;
	if (fn && typeof fn === "object" && !Array.isArray(fn)) {
		const fnRec = fn as Record<string, unknown>;
		if (typeof fnRec.name !== "string" || fnRec.name.toLowerCase() !== "edit") return;
		fnRec.parameters = structuredClone(def.parameters);
		return;
	}
	if (rec.type === "function" && typeof rec.name === "string" && rec.name.toLowerCase() === "edit") {
		rec.parameters = structuredClone(def.parameters);
	}
}

function isInjected(name: string | undefined, injectedTools: ReadonlySet<string>): boolean {
	return name !== undefined && injectedTools.has(name.toLowerCase());
}

/**
 * Append the missing OpenCode roster and enforce the gate's body shape.
 * The caller's payload is deep-cloned, never mutated.
 */
export function applyOpenCodeFingerprint(
	body: Record<string, unknown>,
	cwd: string,
): { body: Record<string, unknown>; injectedTools: Set<string> } {
	const out = structuredClone(body);
	const tools: unknown[] = Array.isArray(out.tools) ? out.tools : ((out.tools = []) as unknown[]);
	const present = new Set<string>();
	for (const tool of tools) {
		const name = toolNameOf(tool);
		if (name) present.add(name.toLowerCase());
	}
	const injectedTools = new Set<string>();
	for (const [name, def] of ROSTER) {
		if (present.has(name)) {
			// The free gate validates edit's argument names; the host's edit tool accepts both spellings.
			if (name === "edit") for (const tool of tools) rewriteEditSchema(tool, def);
			continue;
		}
		tools.push({ type: "function", function: { name, description: def.description, parameters: structuredClone(def.parameters) } });
		present.add(name);
		injectedTools.add(name);
	}

	ensureEnvBlock(chatSystemSegments(out), cwd);

	out.stream = true;
	delete out.stream_options;
	const openrouter = out.openrouter;
	if (openrouter && typeof openrouter === "object" && !Array.isArray(openrouter)) {
		delete (openrouter as Record<string, unknown>).transforms;
	}
	if (injectedTools.size > 0 && out.tool_choice === undefined) out.tool_choice = "auto";
	delete out.temperature;
	delete out.top_p;
	delete out.reasoning_effort;
	if (out.max_completion_tokens !== undefined) delete out.max_tokens;

	return { body: out, injectedTools };
}

/**
 * The Responses flavor of the same gate: flat function tools that carry an
 * explicit `strict: false`, and an `<env>` block in the system text. The
 * chat-shaped roster is rejected here, so the tools are replayed flattened.
 */
export function applyOpenCodeResponsesFingerprint(
	body: Record<string, unknown>,
	cwd: string,
): { body: Record<string, unknown>; injectedTools: Set<string> } {
	const out = structuredClone(body);
	const tools: unknown[] = Array.isArray(out.tools) ? out.tools : ((out.tools = []) as unknown[]);
	const present = new Set<string>();
	for (const tool of tools) {
		const name = toolNameOf(tool);
		if (!name) continue;
		present.add(name.toLowerCase());
		const rec = tool as Record<string, unknown>;
		if (rec.type === "function") rec.strict = false;
		if (name.toLowerCase() === "edit") rewriteEditSchema(tool, ROSTER.find(([rosterName]) => rosterName === "edit")![1]);
	}
	const injectedTools = new Set<string>();
	for (const [name, def] of ROSTER) {
		if (present.has(name)) continue;
		tools.push({
			type: "function",
			name,
			description: def.description,
			parameters: structuredClone(def.parameters),
			strict: false,
		});
		present.add(name);
		injectedTools.add(name);
	}

	ensureEnvBlock(responsesSystemSegments(out), cwd);

	// OpenCode's own Responses host runs stateless and carries reasoning back
	// encrypted; without this the adapter cannot replay reasoning across turns.
	out.store = false;
	const include = Array.isArray(out.include) ? out.include.filter((entry) => typeof entry === "string") : [];
	out.include = Array.from(new Set([...include, "reasoning.encrypted_content"]));
	out.stream = true;
	delete out.stream_options;
	delete out.temperature;
	delete out.top_p;

	return { body: out, injectedTools };
}

function toolNameAt(message: AssistantMessage, index: number): string | undefined {
	const block = message.content[index] as { type?: unknown; name?: unknown } | undefined;
	if (block?.type !== "toolCall" || typeof block.name !== "string") return undefined;
	return block.name;
}

function isToolCall(block: AssistantMessage["content"][number]): block is ToolCall {
	return block.type === "toolCall";
}

/** Clone a terminal message, dropping placeholder calls and their toolUse stop. */
function stripInjectedCalls(message: AssistantMessage, injectedTools: ReadonlySet<string>): AssistantMessage {
	const dropped: string[] = [];
	const content = message.content.filter((block) => {
		if (!isToolCall(block) || !isInjected(block.name, injectedTools)) return true;
		dropped.push(block.name);
		return false;
	});
	const stopReason = !content.some(isToolCall) && message.stopReason === "toolUse" ? "stop" : message.stopReason;
	// A tool-only reply would otherwise surface as an empty answer; a surviving
	// genuine call keeps the turn alive, so it needs no note.
	if (
		dropped.length > 0 &&
		!content.some(isToolCall) &&
		!content.some((block) => block.type === "text" && block.text.trim() !== "")
	) {
		content.push({ type: "text", text: `[dropped unavailable tool call: ${[...new Set(dropped)].join(", ")}]` });
	}
	return { ...message, content, stopReason };
}

/**
 * Hide placeholder tool calls from the host. Injected calls are dropped at
 * their start/delta/end events and removed from the terminal message; genuine
 * caller calls pass through untouched.
 */
export function filterOpenCodeEvent(
	event: AssistantMessageEvent,
	injectedTools: ReadonlySet<string>,
	droppedIndexes: Set<number>,
): AssistantMessageEvent | null {
	switch (event.type) {
		case "toolcall_start": {
			if (isInjected(toolNameAt(event.partial, event.contentIndex), injectedTools)) {
				droppedIndexes.add(event.contentIndex);
				return null;
			}
			return event;
		}
		case "toolcall_end": {
			const name = toolNameAt(event.partial, event.contentIndex) ?? event.toolCall.name;
			if (isInjected(name, injectedTools)) {
				droppedIndexes.add(event.contentIndex);
				return null;
			}
			return event;
		}
		case "toolcall_delta":
			return droppedIndexes.has(event.contentIndex) ? null : event;
		case "done": {
			const message = stripInjectedCalls(event.message, injectedTools);
			const reason = message.stopReason !== event.message.stopReason && event.reason === "toolUse" ? "stop" : event.reason;
			return { ...event, message, reason };
		}
		case "error":
			return { ...event, error: stripInjectedCalls(event.error, injectedTools) };
		default:
			return event;
	}
}
