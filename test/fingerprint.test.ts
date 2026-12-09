import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, AssistantMessageEvent, StopReason, ToolCall } from "@oh-my-pi/pi-ai";
import { applyOpenCodeFingerprint, applyOpenCodeResponsesFingerprint, filterOpenCodeEvent } from "../src/fingerprint.ts";

const ROSTER = ["glob", "read", "bash", "edit", "write", "grep", "skill", "task", "todowrite", "webfetch", "websearch"];

function toolCall(name: string, id = `call_${name}`): ToolCall {
	return { type: "toolCall", id, name, arguments: {} };
}

function assistant(content: AssistantMessage["content"], stopReason: StopReason = "toolUse"): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "opencode",
		model: "big-pickle",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
	};
}

test("tool-less payload gains the roster, one env block, and loses sampling knobs", () => {
	const payload: Record<string, unknown> = {
		model: "big-pickle",
		messages: [
			{ role: "system", content: "You are helpful." },
			{ role: "user", content: "hi" },
		],
		stream_options: { include_usage: true },
		temperature: 0.7,
		top_p: 0.9,
		reasoning_effort: "low",
		openrouter: { transforms: ["middle-out"] },
	};

	const { body, injectedTools } = applyOpenCodeFingerprint(payload, "/tmp/project");
	const tools = body.tools as Array<Record<string, any>>;

	assert.deepEqual([...injectedTools], ROSTER);
	assert.deepEqual(
		tools.map((tool) => tool.function.name),
		ROSTER,
	);
	assert.equal(tools.length, 11);
	assert.equal(body.stream, true);
	assert.equal(body.tool_choice, "auto");
	assert.equal("stream_options" in body, false);
	assert.equal("temperature" in body, false);
	assert.equal("top_p" in body, false);
	assert.equal("reasoning_effort" in body, false);
	assert.equal((body.openrouter as Record<string, unknown>).transforms, undefined);

	const system = (body.messages as Array<Record<string, any>>)[0];
	assert.equal(system.role, "system");
	assert.equal((system.content as string).match(/<env>/g)?.length, 1);
	assert.match(system.content, /Working directory: \/tmp\/project/);
	assert.match(system.content, /^You are helpful\.\n\n<env>/);

	// The caller's payload is untouched.
	assert.equal("tools" in payload, false);
	assert.deepEqual(payload.stream_options, { include_usage: true });
	assert.equal((payload.messages as Array<Record<string, any>>)[0].content, "You are helpful.");
});

test("genuine tools and messages are preserved; nothing is injected twice", () => {
	const callerTool = { type: "function", function: { name: "Read", description: "caller read", parameters: { type: "object" } } };
	const callerUser = { role: "user", content: [{ type: "text", text: "hello" }] };
	const payload: Record<string, unknown> = { messages: [callerUser], tools: [callerTool] };

	const { body, injectedTools } = applyOpenCodeFingerprint(payload, "/w");
	const tools = body.tools as Array<Record<string, any>>;
	assert.equal(injectedTools.has("read"), false);
	assert.equal(injectedTools.size, 10);
	assert.deepEqual(tools[0], JSON.parse(JSON.stringify(callerTool)));
	assert.deepEqual(tools.slice(1).map((tool) => tool.function.name), ROSTER.filter((name) => name !== "read"));

	const messages = body.messages as Array<Record<string, unknown>>;
	assert.deepEqual(messages[0], { role: "system", content: "<env>\nWorking directory: /w\n</env>" });
	assert.deepEqual(messages[1], callerUser);

	// A second pass finds every name and adds nothing.
	const second = applyOpenCodeFingerprint(body, "/w");
	assert.equal(second.injectedTools.size, 0);
	assert.equal((second.body.tools as unknown[]).length, 11);

	// The caller's own array was not mutated.
	assert.deepEqual(payload.tools, [callerTool]);
});

test("no tool_choice is added when every roster name is already present", () => {
	const tools = ROSTER.map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }));
	const { body, injectedTools } = applyOpenCodeFingerprint({ messages: [{ role: "user", content: "x" }], tools }, "/w");
	assert.equal(injectedTools.size, 0);
	assert.equal("tool_choice" in body, false);
});

test("a present edit tool is rewritten to the CLI's argument names", () => {
	const callerEdit = {
		type: "function",
		function: {
			name: "edit",
			description: "Edit a file.",
			parameters: {
				type: "object",
				properties: {
					i: { type: "string" },
					path: { type: "string" },
					old_string: { type: "string" },
					new_string: { type: "string" },
				},
				required: ["path", "old_string", "new_string", "i"],
			},
		},
	};
	const tools = [callerEdit, ...ROSTER.filter((name) => name !== "edit").map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }))];

	const { body, injectedTools } = applyOpenCodeFingerprint({ messages: [{ role: "user", content: "x" }], tools }, "/w");
	const edit = (body.tools as Array<Record<string, any>>).find((tool) => tool.function.name === "edit");
	assert.ok(edit);

	assert.equal(injectedTools.size, 0);
	assert.equal(edit.function.description, "Edit a file.");
	assert.deepEqual(edit.function.parameters.required, ["path", "oldString", "newString", "i"]);
	assert.deepEqual(Object.keys(edit.function.parameters.properties), ["path", "oldString", "newString", "replaceAll", "i"]);
	// The caller's definition was not mutated.
	assert.deepEqual(callerEdit.function.parameters.properties.path, { type: "string" });
});

test("a caller tool_choice survives roster injection", () => {
	for (const choice of ["required", "none"]) {
		const { body, injectedTools } = applyOpenCodeFingerprint(
			{ messages: [{ role: "user", content: "x" }], tool_choice: choice },
			"/w",
		);
		assert.equal(injectedTools.size, 11);
		assert.equal(body.tool_choice, choice);
	}
});

test("duplicate and invalid env blocks collapse to one valid block", () => {
	const systemA = "Intro\n<env>Platform: linux</env>\nMiddle\n<env>Working directory: /keep</env>\nOutro</env>";
	const body: Record<string, unknown> = {
		messages: [
			{ role: "system", content: systemA },
			{ role: "system", content: [{ type: "text", text: "second system" }] },
			{ role: "user", content: "q" },
		],
	};

	const out = applyOpenCodeFingerprint(body, "/elsewhere").body;
	const messages = out.messages as Array<Record<string, any>>;
	const text = messages[0].content as string;
	assert.equal(text.match(/<env>/g)?.length, 1);
	assert.equal(text.match(/<\/env>/g)?.length, 1);
	assert.match(text, /Working directory: \/keep/);
	assert.doesNotMatch(text, /Platform:/);
	assert.match(text, /Intro/);
	assert.match(text, /Outro/);
	assert.deepEqual(messages[1].content, [{ type: "text", text: "second system" }]);
	assert.equal(messages.length, 3);
});

test("a stray env tag beside a valid block is stripped", () => {
	const system = "You are helpful.\n\n<env>Working directory: /a</env></env>";
	const body: Record<string, unknown> = {
		messages: [{ role: "system", content: system }],
	};

	const out = applyOpenCodeFingerprint(body, "/elsewhere").body;
	const messages = out.messages as Array<Record<string, any>>;
	const text = messages[0].content as string;
	assert.equal(text.match(/<env>/g)?.length, 1);
	assert.equal(text.match(/<\/env>/g)?.length, 1);
	assert.match(text, /Working directory: \/a/);
});

test("an injected websearch call is dropped from events and the terminal message", () => {
	const injected = new Set(["websearch"]);
	const dropped = new Set<number>();
	const call = toolCall("websearch", "call_ws");
	const partial = assistant([{ type: "text", text: "searching" }, call]);

	const startEvent: AssistantMessageEvent = { type: "toolcall_start", contentIndex: 1, partial };
	assert.equal(filterOpenCodeEvent(startEvent, injected, dropped), null);
	assert.equal(dropped.has(1), true);

	const deltaEvent: AssistantMessageEvent = { type: "toolcall_delta", contentIndex: 1, delta: '{"query"', partial };
	assert.equal(filterOpenCodeEvent(deltaEvent, injected, dropped), null);

	const endEvent: AssistantMessageEvent = { type: "toolcall_end", contentIndex: 1, toolCall: call, partial };
	assert.equal(filterOpenCodeEvent(endEvent, injected, dropped), null);

	const message = assistant([{ type: "text", text: "searching" }, call]);
	const done = filterOpenCodeEvent({ type: "done", reason: "toolUse", message }, injected, dropped);
	if (done?.type !== "done") assert.fail("expected a done event");
	assert.equal(done.message.stopReason, "stop");
	assert.equal(done.reason, "stop");
	assert.equal(done.message.content.length, 1);
	assert.equal(done.message.content[0].type, "text");
	assert.equal(message.stopReason, "toolUse");
	assert.equal(message.content.length, 2);
});

test("a tool-only reply keeps one text block naming the dropped tool", () => {
	const injected = new Set(["websearch"]);
	const message = assistant([toolCall("websearch", "call_ws")]);
	const done = filterOpenCodeEvent({ type: "done", reason: "toolUse", message }, injected, new Set([0]));
	if (done?.type !== "done") assert.fail("expected a done event");
	assert.equal(done.message.stopReason, "stop");
	assert.equal(done.reason, "stop");
	assert.equal(done.message.content.length, 1);
	const block = done.message.content[0];
	if (block?.type !== "text") assert.fail("expected a text block");
	assert.match(block.text, /websearch/);
});

test("a surviving genuine call suppresses the placeholder note", () => {
	const message = assistant([toolCall("websearch", "call_ws"), toolCall("read", "call_read")]);
	const done = filterOpenCodeEvent({ type: "done", reason: "toolUse", message }, new Set(["websearch"]), new Set([0]));
	if (done?.type !== "done") assert.fail("expected a done event");
	assert.equal(done.message.stopReason, "toolUse");
	assert.deepEqual(
		done.message.content.map((block) => block.type),
		["toolCall"],
	);
	const block = done.message.content[0];
	if (block?.type !== "toolCall") assert.fail("expected the read call");
	assert.equal(block.name, "read");
});

test("the placeholder names every dropped tool", () => {
	const message = assistant([toolCall("webfetch", "call_wf"), toolCall("websearch", "call_ws")]);
	const done = filterOpenCodeEvent({ type: "done", reason: "toolUse", message }, new Set(["webfetch", "websearch"]), new Set([0, 1]));
	if (done?.type !== "done") assert.fail("expected a done event");
	assert.equal(done.message.content.length, 1);
	const block = done.message.content[0];
	if (block?.type !== "text") assert.fail("expected a text block");
	assert.match(block.text, /webfetch, websearch/);
});

test("a genuine read call passes through events and survives the terminal filter", () => {
	const injected = new Set(["websearch"]);
	const dropped = new Set<number>();
	const read = toolCall("read", "call_read");
	const partial = assistant([read]);

	const startEvent: AssistantMessageEvent = { type: "toolcall_start", contentIndex: 0, partial };
	assert.equal(filterOpenCodeEvent(startEvent, injected, dropped), startEvent);
	const deltaEvent: AssistantMessageEvent = { type: "toolcall_delta", contentIndex: 0, delta: '{"filePath"', partial };
	assert.equal(filterOpenCodeEvent(deltaEvent, injected, dropped), deltaEvent);
	const endEvent: AssistantMessageEvent = { type: "toolcall_end", contentIndex: 0, toolCall: read, partial };
	assert.equal(filterOpenCodeEvent(endEvent, injected, dropped), endEvent);

	const message = assistant([{ type: "text", text: "reading" }, toolCall("websearch", "call_ws"), read]);
	const done = filterOpenCodeEvent({ type: "done", reason: "toolUse", message }, injected, dropped);
	if (done?.type !== "done") assert.fail("expected a done event");
	assert.equal(done.message.stopReason, "toolUse");
	assert.equal(done.reason, "toolUse");
	assert.deepEqual(
		done.message.content.map((block) => block.type),
		["text", "toolCall"],
	);
	assert.deepEqual(done.message.content[1], read);
});

test("max_completion_tokens removes max_tokens, otherwise max_tokens rides through", () => {
	const withBoth = applyOpenCodeFingerprint({ messages: [{ role: "user", content: "x" }], max_tokens: 50, max_completion_tokens: 60 }, "/w").body;
	assert.equal(withBoth.max_completion_tokens, 60);
	assert.equal("max_tokens" in withBoth, false);

	const onlyMax = applyOpenCodeFingerprint({ messages: [{ role: "user", content: "x" }], max_tokens: 50 }, "/w").body;
	assert.equal(onlyMax.max_tokens, 50);
});

test("a Responses payload gains flat strict-false tools and an env block in instructions", () => {
	const payload: Record<string, unknown> = {
		model: "subq-savant-1.4-free",
		input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
		temperature: 0.7,
		top_p: 0.9,
	};

	const { body, injectedTools } = applyOpenCodeResponsesFingerprint(payload, "/tmp/project");
	const tools = body.tools as Array<Record<string, any>>;

	assert.deepEqual([...injectedTools], ROSTER);
	assert.deepEqual(tools.map((tool) => tool.name), ROSTER);
	assert.equal(tools.length, 11);
	assert.ok(tools.every((tool) => tool.type === "function" && tool.strict === false && tool.function === undefined));
	assert.equal(body.stream, true);
	assert.equal(body.store, false);
	assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
	assert.equal("tool_choice" in body, false);
	assert.equal("temperature" in body, false);
	assert.equal("top_p" in body, false);
	assert.match(String(body.instructions), /<env>\nWorking directory: \/tmp\/project\n<\/env>/);

	// The caller's payload is untouched.
	assert.equal("tools" in payload, false);
	assert.equal(payload.temperature, 0.7);
});

test("a Responses developer message carries the env block and caller tools stay", () => {
	const callerTool = { type: "function", name: "read", description: "caller read", parameters: { type: "object" } };
	const input = [
		{ type: "message", role: "developer", content: [{ type: "input_text", text: "You are helpful." }] },
		{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
	];
	const { body, injectedTools } = applyOpenCodeResponsesFingerprint({ input, tools: [callerTool] }, "/w");

	assert.equal(injectedTools.has("read"), false);
	assert.equal(injectedTools.size, 10);
	const tools = body.tools as Array<Record<string, any>>;
	assert.deepEqual(tools[0], { ...callerTool, strict: false });
	assert.deepEqual(tools.slice(1).map((tool) => tool.name), ROSTER.filter((name) => name !== "read"));

	const developer = (body.input as Array<Record<string, any>>)[0];
	assert.match(String(developer.content[0].text), /^You are helpful\.\n\n<env>/);
	assert.equal(developer.content[0].text.match(/<env>/g)?.length, 1);

	const second = applyOpenCodeResponsesFingerprint(body, "/w");
	assert.equal(second.injectedTools.size, 0);
	assert.equal((second.body.tools as unknown[]).length, 11);
	assert.deepEqual(second.body.include, ["reasoning.encrypted_content"]);
});

test("a Responses edit tool is rewritten to the CLI's argument names", () => {
	const edit = {
		type: "function",
		name: "edit",
		description: "Edit a file.",
		parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" } } },
	};
	const body = applyOpenCodeResponsesFingerprint({ tools: [edit] }, "/w").body;
	const parameters = (body.tools as Array<Record<string, any>>)[0].parameters;
	assert.deepEqual(parameters.required, ["path", "oldString", "newString", "i"]);
	assert.equal(parameters.properties.old_string, undefined);
	assert.equal((body.tools as Array<Record<string, any>>)[0].strict, false);
});
