import { afterEach, describe, expect, it } from "bun:test";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@gajae-code/ai/providers/openai-completions";
import type { AssistantMessage, Model, ToolCall } from "@gajae-code/ai/types";

const originalFetch = global.fetch;
afterEach(() => {
	global.fetch = originalFetch;
});

interface Delta {
	content?: string;
	tool_calls?: Array<{
		index: number;
		id?: string;
		type?: "function";
		function: { name?: string; arguments?: string };
	}>;
}

const model: Model<"openai-completions"> = {
	id: "deepseek-v3",
	name: "DeepSeek",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};

const wrapperStart = "<｜DSML｜tool_calls>";
const wrapperEnd = "</｜DSML｜tool_calls>";
const invocationStart = '<｜DSML｜invoke name="read"><｜DSML｜parameter name="path" string="true">';
const invocationEnd = "</｜DSML｜parameter></｜DSML｜invoke>";

function structured(argumentsText: string, start = true): NonNullable<Delta["tool_calls"]> {
	return [
		{
			index: 0,
			...(start ? { id: "call_structured", type: "function" as const } : {}),
			function: { ...(start ? { name: "read" } : {}), arguments: argumentsText },
		},
	];
}

const offeredTools = ["read", "write"].map(name => ({
	name,
	description: `${name} tool`,
	parameters: { type: "object" as const, properties: {} },
}));

async function response(
	deltas: Delta[],
	options: Omit<OpenAICompletionsOptions, "apiKey"> = {},
	offered: typeof offeredTools = offeredTools,
	provider = model.provider,
	observeToolEnd?: (name: string, index: number) => void,
): Promise<AssistantMessage> {
	const events = [...deltas, {}].map((delta, index) => ({
		id: "chatcmpl-dsml",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
	}));
	const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	global.fetch = Object.assign(
		async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
		{ preconnect: originalFetch.preconnect },
	);
	const stream = streamOpenAICompletions(
		{ ...model, provider },
		{ messages: [{ role: "user", content: "Read src/index.ts", timestamp: 0 }], tools: offered },
		{ apiKey: "test", ...options },
	);
	if (observeToolEnd) {
		for await (const event of stream) {
			if (event.type === "toolcall_end") observeToolEnd(event.toolCall.name, event.contentIndex);
		}
	}
	const result = await stream.result();
	if (provider === model.provider) expect(result.stopReason).not.toBe("error");
	return result;
}

function tools(result: AssistantMessage): ToolCall[] {
	return result.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function text(result: AssistantMessage): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("");
}

describe("DeepSeek DSML provider streaming", () => {
	it("drops recovered calls naming a tool the request did not offer", async () => {
		const deltas = [{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` }];
		expect(tools(await response(deltas))).toHaveLength(1);
		expect(tools(await response(deltas, {}, []))).toHaveLength(0);
		expect(
			tools(
				await response(
					deltas,
					{},
					offeredTools.filter(tool => tool.name === "write"),
				),
			),
		).toHaveLength(0);
	});

	it("recovers exactly one invocation split across three content-only deltas", async () => {
		const result = await response([
			{ content: `Before${wrapperStart}${invocationStart}src/` },
			{ content: "index.ts" },
			{ content: `${invocationEnd}${wrapperEnd}After` },
		]);
		expect(tools(result)).toHaveLength(1);
		expect(tools(result)[0].name).toBe("read");
		expect(tools(result)[0].arguments).toEqual({ path: "src/index.ts" });
		expect(tools(result)[0].incompleteArguments).toBeFalsy();
		expect(text(result)).toBe("BeforeAfter");
	});

	it("keeps structured calls authoritative while a suppressed invocation spans content-only deltas", async () => {
		const result = await response([
			{ content: `Before${wrapperStart}${invocationStart}src/`, tool_calls: structured('{"path":"src/') },
			{ content: "index.ts" },
			{ content: invocationEnd },
			{ tool_calls: structured('index.ts"}', false) },
			{ content: `${wrapperEnd}After` },
		]);
		expect(tools(result)).toHaveLength(1);
		expect(tools(result)[0].id).toBe("call_structured");
		expect(tools(result)[0].arguments).toEqual({ path: "src/index.ts" });
		expect(text(result)).toBe("BeforeAfter");
	});

	it("reconciles a completed recovered invocation with matching structured calls in later deltas", async () => {
		const result = await response([
			{ content: `${wrapperStart}${invocationStart}src/` },
			{ content: `index.ts${invocationEnd}${wrapperEnd}` },
			{ tool_calls: structured('{"path":') },
			{ tool_calls: structured('"src/index.ts"}', false) },
		]);
		expect(tools(result)).toHaveLength(1);
		expect(tools(result)[0].id).toBe("call_structured");
		expect(tools(result)[0].arguments).toEqual({ path: "src/index.ts" });
		expect(text(result)).toBe("");
	});

	it("preserves a quoted wrapperless opener without a matching parameter close", async () => {
		const result = await response(
			[
				{ content: "The marker is `<｜DS" },
				{ content: 'ML｜ invoke name="intent" string="true">`. Keep this sentence.' },
			],
			{},
			offeredTools,
			"venice",
		);
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe('The marker is `<｜DSML｜ invoke name="intent" string="true">`. Keep this sentence.');
	});

	it("preserves a complete quoted wrapperless example", async () => {
		const example =
			'For example: `<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter>`. Keep this sentence.';
		const result = await response([{ content: example }], {}, offeredTools, "venice");
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe(example);
	});

	it.each(["command", "path"])("preserves a quoted multi-parameter example followed by %s", async name => {
		const example = `For example: \`<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="${name}" string="true">x</｜DSML｜ parameter>\`. Keep this sentence.`;
		const result = await response(
			[{ content: example.slice(0, 40) }, { content: example.slice(40) }],
			{},
			offeredTools,
			"venice",
		);
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe(example);
	});

	// A code span may cross a line break within a paragraph (CommonMark).
	it("preserves a multi-parameter example inside an inline code span that crosses a line break", async () => {
		const example =
			'For example: `\n<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="path" string="true">x</｜DSML｜ parameter>\n`. Keep this sentence.';
		const result = await response(
			[{ content: example.slice(0, 20) }, { content: example.slice(20) }],
			{},
			offeredTools,
			"venice",
		);
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe(example);
	});

	it("treats a marker after a blank line as unquoted even when a backtick was left open", async () => {
		const result = await response(
			[
				{ content: "An unmatched ` backtick.\n\n" },
				{
					content:
						'<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter>',
				},
			],
			{},
			offeredTools,
			"venice",
		);
		expect(result.stopReason).toBe("error");
		expect(text(result)).not.toContain("DSML");
	});

	it("lets a split opening fence interrupt prose with an unmatched backtick", async () => {
		const prefix = "An unmatched ` backtick.\n  ``";
		const rest =
			'`xml\n<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="path" string="true">x</｜DSML｜ parameter>\n```\nDone.';
		const result = await response([{ content: prefix }, { content: rest }], {}, offeredTools, "venice");
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe(prefix + rest);
	});

	const multiParameterPayload =
		'<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="path" string="true">x</｜DSML｜ parameter>';

	/** Streams `body` split into two chunks at every index. */
	async function everyTwoChunkSplit(body: string): Promise<AssistantMessage[]> {
		const results: AssistantMessage[] = [];
		for (let at = 1; at < body.length; at++) {
			results.push(
				await response([{ content: body.slice(0, at) }, { content: body.slice(at) }], {}, offeredTools, "venice"),
			);
		}
		return results;
	}

	// An unmatched backtick mid-line, and one ending its line (the only span that crosses a line break).
	const unmatchedOpeners = [
		["mid-line", "An unmatched ` backtick.\n"],
		["ending its line", "An unmatched backtick: `\n"],
		// A backslash makes the backtick literal (CommonMark 6.1), so it opens no span at all.
		["escaped at the end of its line", "A literal backtick: \\`\n"],
	] as const;

	for (const [opener, lead] of unmatchedOpeners) {
		for (const [label, body] of [
			["a blockquote", `${lead}> \`\`\`xml\n> ${multiParameterPayload}\n> \`\`\`\nDone.`],
			["a list item", `${lead}- \`\`\`xml\n  ${multiParameterPayload}\n  \`\`\`\nDone.`],
		] as const) {
			it(`preserves a fenced example in ${label} after a backtick ${opener} at every split`, async () => {
				for (const result of await everyTwoChunkSplit(body)) {
					expect(result.stopReason).toBe("stop");
					expect(text(result)).toBe(body);
				}
			});
		}

		for (const [label, between] of [
			["a heading", "# Tools\n"],
			["an ordered-list item start", "1. "],
			["an ordered-list item with a parenthesis", "1) "],
			["a blank line", "\n"],
			["the line break", ""],
		] as const) {
			if (opener === "ending its line" && label === "the line break") continue;
			it(`reports a leak after ${label} following a backtick ${opener} at every split`, async () => {
				for (const result of await everyTwoChunkSplit(lead + between + multiParameterPayload)) {
					expect(result.stopReason).toBe("error");
					expect(text(result)).not.toContain("DSML");
				}
			});
		}
	}

	// An escaped backslash leaves the backtick after it unescaped, so it still opens a span across the line break.
	it("preserves an example in a span opened after an escaped backslash at every split", async () => {
		const example = `A literal backslash \\\\\`\n${multiParameterPayload}\n\`. Keep this sentence.`;
		for (const result of await everyTwoChunkSplit(example)) {
			expect(result.stopReason).toBe("stop");
			expect(text(result)).toBe(example);
		}
	});

	// Inside a span a backslash is literal (CommonMark 6.1), so it cannot hold the span open past its closer.
	it("reports a leak after a code span that ends in a backslash at every split", async () => {
		for (const result of await everyTwoChunkSplit(`Path: \`C:\\\` then ${multiParameterPayload}`)) {
			expect(result.stopReason).toBe("error");
			expect(text(result)).not.toContain("DSML");
		}
	});

	// The healer does not see Markdown quoting inside a wrapper, so a quote must not exempt a marker there.
	for (const [label, quote] of [
		["a code span that crosses a line break", "`\n"],
		["a code span on the same line", "`"],
	] as const) {
		it(`never recovers an intent payload inside an open wrapper behind ${label} at every split`, async () => {
			for (const result of await everyTwoChunkSplit(`${wrapperStart}${quote}${multiParameterPayload}`)) {
				expect(result.stopReason).toBe("error");
				expect(tools(result)).toEqual([]);
			}
		});
	}

	it("still preserves a quoted example after the wrapper closes at every split", async () => {
		const quoted = `For example: \`\n${multiParameterPayload}\n\`. Keep this sentence.`;
		for (const result of await everyTwoChunkSplit(`${wrapperStart}${wrapperEnd}${quoted}`)) {
			expect(result.stopReason).toBe("stop");
			expect(text(result)).toBe(quoted);
		}
	});

	it("preserves a blockquoted DSML _i call instead of inferring an offered tool", async () => {
		const inferenceTools = [
			{
				name: "read",
				description: "read tool",
				parameters: {
					type: "object" as const,
					properties: {
						_i: { type: "string" },
						path: { type: "string" },
					},
					required: ["path"],
					additionalProperties: false,
				},
			},
		];
		const example =
			"> <｜DSML｜tool_calls>" +
			'<｜DSML｜invoke name="_i" string="true">Read it</｜DSML｜parameter>' +
			'<｜DSML｜parameter name="path" string="true">src/index.ts</｜DSML｜parameter></｜DSML｜invoke>' +
			"</｜DSML｜tool_calls>";
		const result = await response([{ content: example }], {}, inferenceTools);
		expect(result.stopReason).toBe("stop");
		expect(tools(result)).toEqual([]);
		expect(text(result)).toBe(example);
	});

	it("preserves a multi-parameter example inside a fenced block", async () => {
		const example =
			'Example:\n```\n<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="path" string="true">x</｜DSML｜ parameter>\n```\nDone.';
		const result = await response([{ content: example }], {}, offeredTools, "venice");
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe(example);
	});

	it("preserves the whole wrapperless answer when tools are forbidden", async () => {
		const content =
			'Before <｜DSML｜ invoke name="intent" string="true">sample</｜DSML｜ parameter><｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter> After';
		const result = await response([{ content }], { toolChoice: "none" }, offeredTools, "venice");
		expect(result.stopReason).toBe("stop");
		expect(tools(result)).toEqual([]);
		expect(text(result)).toBe(content);
	});

	it("reports a malformed wrapperless invocation rather than silently ending the turn", async () => {
		const result = await response(
			[
				{ content: "Checking.\n<｜DS" },
				{ content: 'ML｜ invoke name="intent" string="true">probe</｜DS' },
				{ content: "ML｜ parameter>" },
				{ content: '<｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter>' },
			],
			{},
			offeredTools,
			"venice",
		);
		expect(tools(result).filter(call => !call.incompleteArguments)).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(text(result)).not.toContain("DSML");
	});

	it.each([
		"path",
		"code",
		"input",
	])("reports a malformed wrapperless invocation whose next parameter is %s", async parameter => {
		const result = await response(
			[
				{
					content: '\n<｜DSML｜ invoke name="intent" string="true">Editing the shot script</｜DSML｜ parameter>\n',
				},
				{ content: `<｜DSML｜ parameter name="${parameter}" string="true">/tmp/sample.py\n</｜DSML｜ invoke>` },
			],
			{},
			offeredTools,
			"venice",
		);
		expect(tools(result).filter(call => !call.incompleteArguments)).toHaveLength(0);
		expect(result.stopReason).toBe("error");
		expect(result.errorCode).toBe("deepseek_malformed_tool_call");
		expect(text(result)).not.toContain("DSML");
	});

	it("reports the legacy _i wrapperless invocation from a non-Venice DeepSeek host at every split", async () => {
		const body =
			'\n<｜DSML｜ invoke name="_i" string="true">Check schema sync</｜DSML｜ parameter>\n<｜DSML｜ parameter name="command" string="true">grep -n hidden schema.sql</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n<｜DSML｜ invoke name="bash">\n';
		for (let at = 1; at < body.length; at++) {
			const result = await response(
				[{ content: body.slice(0, at) }, { content: body.slice(at) }],
				{},
				offeredTools,
				"opencodex",
			);
			expect(result.stopReason).toBe("error");
			expect(result.errorCode).toBe("deepseek_malformed_tool_call");
			expect(text(result)).not.toContain("DSML");
		}
	});

	it("reports a wrapperless invocation whose intent value contains a code span", async () => {
		const result = await response(
			[
				{
					content:
						'<｜DSML｜ invoke name="intent" string="true">Read `package.json`</｜DSML｜ parameter><｜DSML｜ parameter name="path" string="true">package.json</｜DSML｜ parameter>',
				},
			],
			{},
			offeredTools,
			"opencodex",
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorCode).toBe("deepseek_malformed_tool_call");
	});

	it.each(["nvidia", "deepseek"])("leaves the wrapperless check off for the %s host", async provider => {
		const content =
			'<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter>';
		const result = await response([{ content }], {}, offeredTools, provider);
		expect(result.stopReason).toBe("stop");
	});

	it("keeps an orphan parameter close in prose outside Venice", async () => {
		const result = await response([{ content: "Before</｜DSML｜ parameter>After" }], {}, offeredTools, "opencodex");
		expect(result.stopReason).toBe("stop");
		expect(text(result)).toBe("Before</｜DSML｜ parameter>After");
	});

	it("strips an orphan parameter closing tag split across Venice chunks", async () => {
		const result = await response(
			[
				{ content: "Before</｜DS" },
				{ content: "ML｜ parameter>After", tool_calls: structured('{"path":"synthetic"}') },
			],
			{},
			offeredTools,
			"venice",
		);
		expect(tools(result)).toHaveLength(1);
		expect(text(result)).toBe("BeforeAfter");
	});

	it("does not publish malformed recovered calls in content or streaming events", async () => {
		const emitted: string[] = [];
		const result = await response(
			[{ content: `${wrapperStart}<｜DSML｜invoke name="read"></｜DSML｜parameter></｜DSML｜invoke>${wrapperEnd}` }],
			{},
			offeredTools,
			model.provider,
			name => emitted.push(name),
		);
		expect(tools(result)).toEqual([]);
		expect(emitted).toEqual([]);
	});

	it("does not expose an executable call when invoke closes with its parameter still open", async () => {
		const result = await response([
			{ content: `Before${wrapperStart}${invocationStart}src/` },
			{ content: "index.ts" },
			{ content: `</｜DSML｜invoke>${wrapperEnd}After` },
		]);
		expect(tools(result).filter(call => !call.incompleteArguments)).toHaveLength(0);
		expect(text(result)).toBe("BeforeAfter");
	});

	it("reconciles a recovered invocation whose parameters arrive in a different key order", async () => {
		const result = await response([
			{
				content:
					wrapperStart +
					'<｜DSML｜invoke name="read"><｜DSML｜parameter name="path" string="true">src/index.ts</｜DSML｜parameter>' +
					'<｜DSML｜parameter name="offset" string="false">10</｜DSML｜parameter></｜DSML｜invoke>' +
					wrapperEnd,
			},
			{ tool_calls: structured('{"offset":10,"path":"src/index.ts"}') },
		]);
		expect(tools(result)).toHaveLength(1);
		expect(tools(result)[0].id).toBe("call_structured");
	});

	it("preserves distinct recovered arguments alongside a structured call with the same name", async () => {
		const result = await response([
			{ content: `${wrapperStart}${invocationStart}other.ts` },
			{ content: invocationEnd },
			{ content: wrapperEnd },
			{ tool_calls: structured('{"path":"src/index.ts"}') },
		]);
		expect(tools(result)).toHaveLength(2);
		expect(tools(result).map(call => call.arguments)).toContainEqual({ path: "other.ts" });
		expect(tools(result).map(call => call.arguments)).toContainEqual({ path: "src/index.ts" });
	});

	it("keeps distinct recovered DSML calls when structured calls are present in same delta", async () => {
		const result = await response([
			{
				content:
					wrapperStart +
					'<｜DSML｜invoke name="write"><｜DSML｜parameter name="path" string="true">out.txt</｜DSML｜parameter></｜DSML｜invoke>' +
					wrapperEnd,
				tool_calls: structured('{"path":"in.txt"}'),
			},
		]);
		// Should have both the recovered write call and the structured read call
		expect(tools(result)).toHaveLength(2);
		const callsByName = Object.fromEntries(tools(result).map(c => [c.name, c]));
		expect(callsByName.write).toBeDefined();
		expect(callsByName.read).toBeDefined();
	});

	it("keeps an earlier distinct recovered call executable before a structured call", async () => {
		const write =
			wrapperStart +
			'<｜DSML｜invoke name="write"><｜DSML｜parameter name="path" string="true">out.txt</｜DSML｜parameter></｜DSML｜invoke>' +
			wrapperEnd;
		const events: Array<[string, number]> = [];
		const result = await response(
			[{ content: write }, { tool_calls: structured('{"path":"out.txt"}') }],
			{},
			offeredTools,
			model.provider,
			(name, index) => events.push([name, index]),
		);
		const executable = tools(result).filter(call => !call.incompleteArguments);
		expect(executable.map(call => call.name)).toEqual(["write", "read"]);
		expect(events).toEqual([
			["write", 0],
			["read", 1],
		]);
	});

	it("keeps a recovered call executable when it follows every structured call", async () => {
		const write =
			wrapperStart +
			'<｜DSML｜invoke name="write"><｜DSML｜parameter name="path" string="true">out.txt</｜DSML｜parameter></｜DSML｜invoke>' +
			wrapperEnd;
		const result = await response([{ tool_calls: structured('{"path":"in.txt"}') }, { content: write }]);
		expect(
			tools(result)
				.filter(call => !call.incompleteArguments)
				.map(call => call.name),
		).toEqual(["read", "write"]);
	});

	it("matches structured calls one-to-one with recovered calls", async () => {
		// Two identical recovered calls followed by one structured call
		// The structured call should suppress exactly one recovered call
		const result = await response([
			{
				content:
					wrapperStart +
					'<｜DSML｜invoke name="read"><｜DSML｜parameter name="path" string="true">file.txt</｜DSML｜parameter></｜DSML｜invoke>' +
					'<｜DSML｜invoke name="read"><｜DSML｜parameter name="path" string="true">file.txt</｜DSML｜parameter></｜DSML｜invoke>' +
					wrapperEnd,
			},
			{ tool_calls: structured('{"path":"file.txt"}') },
		]);
		// Should have 2 calls: one structured (suppressing one recovered) and one unmatched recovered
		expect(tools(result)).toHaveLength(2);
	});

	it("recovers only tools present in the final submitted list", async () => {
		const result = await response(
			[{ content: `${wrapperStart}${invocationStart}sample${invocationEnd}${wrapperEnd}` }],
			{
				onPayload(payload) {
					return {
						...(payload as object),
						tools: [{ type: "function", function: { name: "write", parameters: {} } }],
					};
				},
			},
		);
		expect(tools(result)).toEqual([]);
	});

	it("honors tool choice changed in place by onPayload", async () => {
		const result = await response(
			[{ content: `${wrapperStart}${invocationStart}sample${invocationEnd}${wrapperEnd}` }],
			{
				onPayload(payload) {
					(payload as { tool_choice?: string }).tool_choice = "none";
				},
			},
		);
		expect(tools(result)).toHaveLength(0);
	});

	it("drops recovered calls the request's tool choice forbids", async () => {
		const deltas: Delta[] = [
			{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` },
		];
		expect(tools(await response(deltas, { toolChoice: "none" }))).toHaveLength(0);
		expect(tools(await response(deltas, { toolChoice: { type: "tool", name: "write" } }))).toHaveLength(0);
		expect(tools(await response(deltas, { toolChoice: { type: "tool", name: "read" } }))).toHaveLength(1);
	});

	it("applies the caller's tool choice to recovered calls when the host cannot express tool_choice", async () => {
		const noToolChoiceModel: Model<"openai-completions"> = {
			...model,
			id: "deepseek-v4-no-tool-choice",
			compat: { supportsToolChoice: false },
		};
		const deltas: Delta[] = [
			{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` },
		];
		const run = async (toolChoice: OpenAICompletionsOptions["toolChoice"]) => {
			const events = [...deltas, {}].map((delta, index) => ({
				id: "chatcmpl-dsml",
				object: "chat.completion.chunk",
				created: 0,
				model: noToolChoiceModel.id,
				choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
			}));
			const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
			let sentToolChoice: unknown = "unset";
			global.fetch = Object.assign(
				async (_input: unknown, init?: RequestInit) => {
					sentToolChoice = JSON.parse(String(init?.body ?? "{}")).tool_choice;
					return new Response(payload, { headers: { "content-type": "text/event-stream" } });
				},
				{ preconnect: originalFetch.preconnect },
			);
			const result = await streamOpenAICompletions(
				noToolChoiceModel,
				{ messages: [{ role: "user", content: "Read src/index.ts", timestamp: 0 }], tools: offeredTools },
				{ apiKey: "test", toolChoice },
			).result();
			expect(result.stopReason).not.toBe("error");
			// The wire request omits tool_choice, so only the logical request can gate recovery.
			expect(sentToolChoice).toBeUndefined();
			return tools(result);
		};
		expect(await run("none")).toHaveLength(0);
		expect(await run({ type: "tool", name: "write" })).toHaveLength(0);
		expect(await run({ type: "tool", name: "read" })).toHaveLength(1);
		expect(await run(undefined)).toHaveLength(1);
	});

	it("uses effective tool_choice from compat.extraBody when no explicit tool_choice is set", async () => {
		// When compat.extraBody.tool_choice is 'none' and options.toolChoice is not set,
		// the effective tool_choice becomes 'none', and recovered DSML calls should not be admitted.
		const testModelWithExtraBody: Model<"openai-completions"> = {
			...model,
			compat: { extraBody: { tool_choice: "none" as const } },
		};
		const deltas: Delta[] = [
			{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` },
		];
		const events = [...deltas, {}].map((delta, index) => ({
			id: "chatcmpl-dsml",
			object: "chat.completion.chunk",
			created: 0,
			model: testModelWithExtraBody.id,
			choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
		}));
		const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
		const originalFetchInner = global.fetch;
		global.fetch = Object.assign(
			async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
			{ preconnect: originalFetchInner.preconnect },
		);
		try {
			const result = await streamOpenAICompletions(
				testModelWithExtraBody,
				{
					messages: [{ role: "user", content: "Read src/index.ts", timestamp: 0 }],
					tools: [
						{
							name: "read",
							description: "Read a file",
							parameters: { type: "object" as const, properties: {} },
						},
					],
				},
				{
					apiKey: "test",
					// No explicit toolChoice set, so compat.extraBody.tool_choice 'none' should be used
				},
			).result();
			expect(result.stopReason).not.toBe("error");
			// The effective tool_choice is 'none' from compat.extraBody, so recovered calls should not be admitted
			expect(tools(result)).toHaveLength(0);
		} finally {
			global.fetch = originalFetchInner;
		}
	});

	it("respects tool_choice replacement from onPayload hook", async () => {
		const deltas: Delta[] = [
			{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` },
		];
		const events = [...deltas, {}].map((delta, index) => ({
			id: "chatcmpl-dsml",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
		}));
		const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}		data: [DONE]\n\n`;
		const originalFetchInner = global.fetch;
		global.fetch = Object.assign(
			async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
			{ preconnect: originalFetchInner.preconnect },
		);
		try {
			const result = await streamOpenAICompletions(
				model,
				{
					messages: [{ role: "user", content: "Read src/index.ts", timestamp: 0 }],
					tools: [
						{
							name: "read",
							description: "Read a file",
							parameters: { type: "object" as const, properties: {} },
						},
					],
				},
				{
					apiKey: "test",
					// Initial toolChoice is 'auto' (not constrained), but onPayload replaces it with 'none'
					onPayload: payload => {
						const params = payload as Record<string, unknown>;
						return { ...params, tool_choice: "none" };
					},
				},
			).result();
			expect(result.stopReason).not.toBe("error");
			// The final tool_choice from onPayload is 'none', so recovered calls should not be admitted
			expect(tools(result)).toHaveLength(0);
		} finally {
			global.fetch = originalFetchInner;
		}
	});

	it("respects tool_choice replacement to a different named tool from onPayload", async () => {
		const deltas: Delta[] = [
			{ content: `${wrapperStart}${invocationStart}src/index.ts${invocationEnd}${wrapperEnd}` },
		];
		const events = [...deltas, {}].map((delta, index) => ({
			id: "chatcmpl-dsml",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
		}));
		const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}		data: [DONE]\n\n`;
		const originalFetchInner = global.fetch;
		global.fetch = Object.assign(
			async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
			{ preconnect: originalFetchInner.preconnect },
		);
		try {
			const result = await streamOpenAICompletions(
				model,
				{
					messages: [{ role: "user", content: "Read src/index.ts", timestamp: 0 }],
					tools: [
						{
							name: "read",
							description: "Read a file",
							parameters: { type: "object" as const, properties: {} },
						},
						{
							name: "write",
							description: "Write a file",
							parameters: { type: "object" as const, properties: {} },
						},
					],
				},
				{
					apiKey: "test",
					// onPayload changes tool_choice to request only 'write' tool
					onPayload: payload => {
						const params = payload as Record<string, unknown>;
						return {
							...params,
							tool_choice: { type: "function", function: { name: "write" } },
						};
					},
				},
			).result();
			expect(result.stopReason).not.toBe("error");
			// The final tool_choice from onPayload only admits 'write', so the recovered 'read' call should not be admitted
			expect(tools(result)).toHaveLength(0);
		} finally {
			global.fetch = originalFetchInner;
		}
	});

	it("keeps a complete fenced wrapper example as prose instead of a recovered call", async () => {
		const example =
			"Example:\n```xml\n" +
			wrapperStart +
			invocationStart +
			"src/index.ts" +
			invocationEnd +
			wrapperEnd +
			"\n```\nDone.";
		const splitAt = 45;
		const result = await response([{ content: example.slice(0, splitAt) }, { content: example.slice(splitAt) }]);

		expect(result.stopReason).not.toBe("error");
		expect(tools(result)).toEqual([]);
		expect(text(result)).toBe(example);
	});
});
