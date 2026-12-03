/**
 * The `Additional focus` clause of a compaction prompt has one source, the
 * `compaction-additional-focus.md` template, shared by the local and the native
 * path, and the text a caller passes as the focus reaches the model verbatim.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
} from "@gajae-code/agent-core/compaction";
import type { AgentMessage } from "@gajae-code/agent-core/types";
import * as ai from "@gajae-code/ai";
import { type AssistantMessage, type Context, Effort, type Model } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import focusTemplate from "../src/compaction/prompts/compaction-additional-focus.md" with { type: "text" };

const LOCAL: Model = {
	id: "mock-model",
	name: "mock-model",
	api: "mock",
	provider: "mock",
	baseUrl: "mock://",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 20_000,
	maxTokens: 4_096,
};

const NATIVE: Model = {
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://gateway.example.test",
	reasoning: true,
	thinking: { mode: "anthropic-adaptive", minLevel: Effort.Minimal, maxLevel: Effort.Max },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

// Text a template render would rewrite: trailing blanks, blank-line runs, a table row, a code fence,
// handlebars and markup characters.
const FOCUSES = [
	"focus on retries",
	"two  \nlines   \n\n\n\nafter blanks\n",
	"| a | b |\n|---|---|\n|  x |  y |",
	"```\ncode  \n\n\n```",
	'{{notAVariable}} <b>&amp;</b> "quoted" $& $1',
	"  indented",
	"ends with spaces \n\n",
];

const MESSAGES: AgentMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];

afterEach(() => {
	vi.restoreAllMocks();
});

function localPrompt(focus: string | undefined, previousSummary?: string, promptOverride?: string): Promise<string> {
	const captured: Context[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
		captured.push(ctx as Context);
		return {
			role: "assistant",
			content: [{ type: "text", text: "summary" }],
			api: "mock",
			provider: "mock",
			model: "mock-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		} satisfies AssistantMessage;
	});
	return generateSummary(MESSAGES, LOCAL, 2_000, "key", undefined, focus, previousSummary, { promptOverride }).then(
		() => {
			expect(captured).toHaveLength(1);
			return captured[0].messages
				.map(message =>
					typeof message.content === "string"
						? message.content
						: message.content.map(block => (block.type === "text" ? block.text : "")).join(""),
				)
				.join("");
		},
	);
}

function sse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function nativeInstructions(focus: string | undefined): Promise<string> {
	const bodies: Array<Record<string, unknown>> = [];
	using _hook = hookFetch((input, init, next) => {
		if (!String(input instanceof Request ? input.url : input).startsWith("https://gateway.example.test")) {
			return next(input, init);
		}
		bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
		return sse([
			{ type: "message_start", message: { id: "m", usage: { input_tokens: 0, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "S", signature: "s" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { output_tokens: 0 } },
			{ type: "message_stop" },
		]);
	});
	const preparation: CompactionPreparation = {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: MESSAGES,
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "Next", timestamp: 3 }],
		isSplitTurn: false,
		tokensBefore: 50_000,
		fileOps: createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: true, remoteEndpoint: undefined },
		tokenCorrection: { ratio: 1, keepRecentTokensCorrected: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens },
	};
	await compact(preparation, NATIVE, "sk-ant-api-test", focus, undefined, { systemPrompt: ["Live system prompt."] });
	expect(bodies).toHaveLength(1);
	return (bodies[0].compaction as { instructions: string }).instructions;
}

describe("Additional focus clause", () => {
	it("is the template rendered with the caller's text, appended after the base prompt, on the local path", async () => {
		const plain = await localPrompt(undefined);
		expect(plain).not.toContain("Additional focus");
		for (const focus of FOCUSES) {
			// Byte for byte the text the local path sent before the clause moved into the template.
			expect(await localPrompt(focus)).toBe(`${plain}\n\nAdditional focus: ${focus}`);
			expect(`Additional focus: ${focus}`).toBe(
				focusTemplate.trimEnd().replace("{{customInstructions}}", () => focus),
			);
		}
	});

	it("keeps the clause after an update prompt and after a prompt override", async () => {
		const updatePlain = await localPrompt(undefined, "Earlier summary.");
		expect(await localPrompt("focus on retries", "Earlier summary.")).toBe(
			`${updatePlain}\n\nAdditional focus: focus on retries`,
		);
		const overridePlain = await localPrompt(undefined, undefined, "Hook override prompt.");
		expect(await localPrompt("focus on retries", undefined, "Hook override prompt.")).toBe(
			`${overridePlain}\n\nAdditional focus: focus on retries`,
		);
	});

	it("is the same clause on the native path", async () => {
		const plain = await nativeInstructions(undefined);
		expect(plain).not.toContain("Additional focus");
		const focus = "focus on retries";
		const rendered = focusTemplate.trimEnd().replace("{{customInstructions}}", () => focus);
		expect(await nativeInstructions(focus)).toBe(`${plain}\n\n${rendered}`);
		expect((await localPrompt(focus)).endsWith(`\n\n${rendered}`)).toBe(true);
	});
});
