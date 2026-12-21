import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, type Message, type ToolResultMessage } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { z } from "zod";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { MCPManager } from "../src/runtime-mcp/manager";
import { AgentSession, type SessionMcpControlPort } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import {
	isLatinReply,
	type LanguageEvidence,
	RESPONSE_LANGUAGE_REMINDER_TYPE,
	userLanguageOf,
} from "../src/session/response-language";
import { SessionManager } from "../src/session/session-manager";
import { EventBus } from "../src/utils/event-bus";

// Each session test runs a full AgentSession; under a loaded suite that exceeds the 5 s default.
setDefaultTimeout(60_000);

const ENGLISH_NOTE = "Now let me check the tests to confirm the intent.";
const KOREAN_NOTE = "테스트를 확인해서 의도를 파악하겠습니다.";

const user = (text: string): LanguageEvidence => ({ kind: "user", text });
const summary = (text: string): LanguageEvidence => ({ kind: "summary", text });
const branchSummary = (text: string): LanguageEvidence => ({ kind: "branchSummary", text });
const assistant = (text: string): LanguageEvidence => ({ kind: "assistant", text });

describe("userLanguageOf", () => {
	it("names the script the user writes in", () => {
		expect(userLanguageOf([user("테스트 돌려보고 실패하는 것들 고쳐줘")])).toBe("Korean");
		expect(userLanguageOf([user("テストを実行して失敗を直してください")])).toBe("Japanese");
		expect(userLanguageOf([user("运行测试并修复失败的用例")])).toBe("Chinese");
		expect(userLanguageOf([user("please fix the failing tests in this package")])).toBeUndefined();
		expect(userLanguageOf([])).toBeUndefined();
	});

	it("keeps Japanese through a kanji-only follow-up", () => {
		expect(userLanguageOf([user("テストを実行してください"), user("修正希望")])).toBe("Japanese");
		expect(userLanguageOf([user("テストを実行してください"), user("動作確認")])).toBe("Japanese");
		// Without kana earlier on, Han alone is Chinese.
		expect(userLanguageOf([user("修正希望")])).toBe("Chinese");
	});

	it("does not let a Markdown link label outweigh a short Korean request", () => {
		const request =
			"이거 봐줘 [Understanding the TypeScript compiler internals and incremental build caching in depth](https://example.com/a)";
		expect(userLanguageOf([user(request)])).toBe("Korean");
		expect(userLanguageOf([user("이거 봐줘 ![a long English screenshot description here](shot.png)")])).toBe(
			"Korean",
		);
	});

	it("does not take Korean quoted in an English question as the user's language", () => {
		expect(userLanguageOf([user("what does the error message 파일 없음 mean in this tool output")])).toBeUndefined();
		// Tied script and Latin evidence ("go" = 2, "가자" = 2) does not establish a new language.
		expect(userLanguageOf([user("go 가자")])).toBeUndefined();
		// Once Korean is established, a tied follow-up retains it.
		expect(userLanguageOf([user("이거 고쳐줘"), user("go 가자")])).toBe("Korean");
	});

	it("keeps a Korean user's language through English terms and a pasted error", () => {
		expect(userLanguageOf([user("이거 고쳐줘"), user("agent-session refactor this module properly 해줘")])).toBe(
			"Korean",
		);
		expect(
			userLanguageOf([
				user("이거 고쳐줘"),
				user("Error: cannot read properties of undefined while reading the config"),
			]),
		).toBe("Korean");
	});

	it("switches to English after two English messages in a row, and back when the user writes Korean again", () => {
		const english = [user("이거 고쳐줘"), user("from now on please answer in English"), user("now run the tests")];
		expect(userLanguageOf(english)).toBeUndefined();
		expect(userLanguageOf([...english, user("다시 한국어로 답해줘")])).toBe("Korean");
	});

	it("does not combine English messages separated by neutral input", () => {
		const messages = [
			user("이거 고쳐줘"),
			user("from now on please answer in English"),
			user("ok"),
			user("now run the tests"),
		];
		expect(userLanguageOf(messages)).toBe("Korean");
		expect(userLanguageOf([...messages, user("please continue with the fix")])).toBeUndefined();
	});

	it("reads the language a summary or handoff records for the messages it replaced", () => {
		const recorded = "## Constraints & Preferences\n- User language: Korean\n\n## Progress\n- Fixed the build";
		expect(userLanguageOf([summary(recorded), user("continue")])).toBe("Korean");
		expect(userLanguageOf([summary("- **User language:** Japanese")])).toBe("Japanese");
		expect(userLanguageOf([user("이거 고쳐줘"), summary("- User language: English")])).toBeUndefined();
		// A summary that records nothing leaves the language as it was.
		expect(userLanguageOf([user("이거 고쳐줘"), summary("## Progress\n- Done")])).toBe("Korean");
	});

	it("reads a split-turn summary's User Language heading", () => {
		const splitTurn =
			"**Turn Context (split turn):**\n\n## Original Request\n- Fix the build\n\n## User Language\n\nKorean\n\n## Early Progress\n- Checked the config";
		expect(userLanguageOf([summary(splitTurn)])).toBe("Korean");
		expect(userLanguageOf([summary("## User Language\n\nJapanese\n\n## Early Progress")])).toBe("Japanese");
		// A split-turn prefix with no user message must not erase an earlier summary's language.
		expect(userLanguageOf([summary("- User language: Chinese\n\n## User Language\n\nNot shown here")])).toBe(
			"Chinese",
		);
	});

	it("uses a branch summary only as a fallback when the destination has no language evidence", () => {
		// Root rewind or neutral destination: branch summary provides fallback.
		expect(userLanguageOf([branchSummary("- User language: Korean"), user("ok")])).toBe("Korean");
		// Base-version root rewinds persisted untagged branch summaries; their prose or quoted user words recover language.
		expect(userLanguageOf([branchSummary("## 목표\n빌드 오류를 수정했습니다."), user("ok")])).toBe("Korean");
		expect(userLanguageOf([branchSummary('## Goal\nUser asked "이 버그를 고쳐줘"'), user("ok")])).toBe("Korean");
		// Retained Japanese destination: abandoned Korean branch summary must not override it.
		expect(
			userLanguageOf([user("テストを実行してください"), branchSummary("- User language: Korean"), user("ok")]),
		).toBe("Japanese");
		expect(
			userLanguageOf([
				user("テストを実行してください"),
				branchSummary("## 목표\n빌드 오류를 수정했습니다."),
				user("ok"),
			]),
		).toBe("Japanese");
		expect(
			userLanguageOf([
				user("please run the tests and fix the failures"),
				branchSummary("## 목표\n빌드 오류를 수정했습니다."),
				user("ok"),
			]),
		).toBeUndefined();
		// Retained English destination: abandoned Korean branch summary must not override it.
		expect(
			userLanguageOf([
				user("please run the tests and fix the failures"),
				branchSummary("- User language: Korean"),
				user("ok"),
			]),
		).toBeUndefined();
	});

	it("falls back to legacy summary text or earlier assistant replies when a summary has no language metadata", () => {
		expect(userLanguageOf([summary("## 목표\n빌드 오류를 수정합니다."), user("ok")])).toBe("Korean");
		expect(userLanguageOf([summary('## Goal\nUser asked "이 버그를 고쳐줘"'), user("ok")])).toBe("Korean");
		expect(userLanguageOf([summary("## Goal\nFix the build"), assistant("설정을 확인했습니다."), user("ok")])).toBe(
			"Korean",
		);
		// An English session with a legacy summary quoting a Korean error string does not false-positive
		// when earlier assistant replies in view are English.
		expect(
			userLanguageOf([
				summary('## Goal\nFix error "파일 없음" in parser'),
				assistant("I checked the parser and found the root cause."),
				user("ok"),
			]),
		).toBeUndefined();
	});

	it("scrubs pathological unclosed brackets and delimiters in linear time", () => {
		const started = performance.now();
		expect(userLanguageOf([user(`${"[".repeat(50_000)} 고쳐줘`)])).toBe("Korean");
		expect(userLanguageOf([user(`${"[]((".repeat(10_000)} 고쳐줘`)])).toBe("Korean");
		expect(userLanguageOf([user(`${"<".repeat(50_000)} 고쳐줘`)])).toBe("Korean");
		expect(userLanguageOf([user(`${"“".repeat(50_000)} 고쳐줘`)])).toBe("Korean");
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});

describe("isLatinReply", () => {
	it("needs a few prose words and none of the tracked scripts", () => {
		expect(isLatinReply(ENGLISH_NOTE)).toBe(true);
		expect(isLatinReply("Done.")).toBe(false);
		expect(isLatinReply("`parseConfig` 함수의 null check가 빠져 있습니다. 바로 고치겠습니다.")).toBe(false);
		expect(isLatinReply("测试已经通过了")).toBe(false);
	});

	it("ignores code, quotes, links and identifiers", () => {
		const reply = [
			"```ts\nconst value = readTheConfigFileNow();\n```",
			"> the build failed with an error",
			'"could not find the module"',
			"[see the full upstream documentation page](https://example.com/some/long/path)",
			"TypeError GitHub CI v1.2.3 src/session/agent-session.ts",
		].join("\n");
		expect(isLatinReply(reply)).toBe(false);
	});

	it("ignores Hangul inside bare filesystem paths", () => {
		expect(isLatinReply("I found failure in src/테스트/log.txt; let me check the fix")).toBe(true);
		expect(isLatinReply("I found failure in C:\\테스트\\log.txt and will fix the issue")).toBe(true);
	});
});

describe("AgentSession response-language reminder", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "response-language-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	function echoTool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: "Echo",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text", text: `${name} output` }], details: {} }),
		} as unknown as AgentTool;
	}

	/** Scripted turns: each entry is the text of one assistant message and the tools it calls. */
	function createSession(
		turns: Array<{ text: string; tools?: string[]; intent?: string; tokens?: number }>,
		options: {
			guard?: boolean;
			tools?: string[];
			toolFactory?: (name: string) => AgentTool;
			history?: AgentMessage[];
			contextWindow?: number;
			settings?: Record<string, unknown>;
			runner?: (manager: SessionManager, registry: ModelRegistry) => ExtensionRunner;
			sessionMcpControls?: SessionMcpControlPort;
		} = {},
	) {
		const tools = (options.tools ?? ["probe"]).map(name => options.toolFactory?.(name) ?? echoTool(name));
		const bundledModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const model =
			options.contextWindow === undefined ? bundledModel : { ...bundledModel, contextWindow: options.contextWindow };
		const modelMessages: Message[][] = [];
		let call = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: options.history ?? [] },
			convertToLlm,
			intentTracing: true,
			streamFn: (_model, context) => {
				modelMessages.push(structuredClone(context.messages));
				const turn = turns[call++] ?? { text: "끝" };
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const calls = (turn.tools ?? []).map((name, index) => ({
						type: "toolCall" as const,
						id: `call-${call}-${index}`,
						name,
						arguments: turn.intent ? { intent: turn.intent } : {},
					}));
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: turn.text }, ...calls],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: turn.tokens ?? 2,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: turn.tokens ?? 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: calls.length > 0 ? "toolUse" : "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: calls.length > 0 ? "toolUse" : "stop", message });
					stream.end();
				});
				return stream;
			},
		});
		const sessionManager = SessionManager.inMemory(tempDir);
		const modelRegistry = new ModelRegistry(authStorage);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
			modelRegistry,
			extensionRunner: options.runner?.(sessionManager, modelRegistry),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			responseLanguageReminders: options.guard !== false,
			sessionMcpControls: options.sessionMcpControls,
		});
		return { session, modelMessages };
	}

	const REMINDER = "Your last message was not in";

	/** The requests the model received that carry the reminder. */
	function remindedRequests(modelMessages: Message[][]): number {
		return modelMessages.filter(request => JSON.stringify(request).includes(REMINDER)).length;
	}

	function textOf(message: Message): string {
		return typeof message.content === "string"
			? message.content
			: message.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	}

	it("sends one reminder before the next model call after an English note, outside the tool result", async () => {
		const { session, modelMessages } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: KOREAN_NOTE, tools: ["probe"] },
			{ text: "모두 확인했습니다." },
		]);
		await session.prompt("테스트 돌려보고 고쳐줘");
		const second = modelMessages[1];
		const reminder = second.at(-1)!;
		expect(reminder.role).toBe("user");
		expect(textOf(reminder)).toContain('<system-reminder reason="response_language">');
		expect(textOf(reminder)).toContain(`${REMINDER} Korean`);
		// The tool result is the tool's own output, untouched.
		const result = second.find((message): message is ToolResultMessage => message.role === "toolResult")!;
		expect(textOf(result)).toBe("probe output");
		// The reminder stays in the provider prefix for later calls but is not repeated.
		expect(modelMessages[2].filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
	});

	it("never persists, exports or exposes the reminder", async () => {
		const { session, modelMessages } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "확인했습니다." },
		]);
		await session.prompt("고쳐줘");
		expect(remindedRequests(modelMessages)).toBe(1);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(REMINDER);
		expect(JSON.stringify(session.messages)).not.toContain(REMINDER);
		expect(session.formatSessionAsText()).not.toContain(REMINDER);
		expect(session.formatSessionAsText()).toContain("probe output");
	});

	it("reminds when only the tool intents shown to the user are English", async () => {
		const { session, modelMessages } = createSession([
			{ text: "", tools: ["probe"], intent: "Checking the failing tests" },
			{ text: "확인했습니다." },
		]);
		await session.prompt("고쳐줘");
		expect(remindedRequests(modelMessages)).toBe(1);
	});

	it("leaves a Korean note with Korean intents alone", async () => {
		const { session, modelMessages } = createSession([
			{ text: KOREAN_NOTE, tools: ["probe"], intent: "실패한 테스트 확인" },
			{ text: "확인했습니다." },
		]);
		await session.prompt("고쳐줘");
		expect(remindedRequests(modelMessages)).toBe(0);
	});

	it("reminds when a Hangul path in the English tool intent is not prose", async () => {
		const { session, modelMessages } = createSession([
			{
				text: "",
				tools: ["probe"],
				intent: "Checked failure in src/테스트/log.txt and will fix it",
			},
			{ text: "확인했습니다." },
		]);
		await session.prompt("고쳐줘");
		expect(remindedRequests(modelMessages)).toBe(1);
	});

	it("reminds at the next model request when a steer interrupts tool execution", async () => {
		let current: AgentSession | undefined;
		let steered = false;
		const { session, modelMessages } = createSession(
			[
				{ text: ENGLISH_NOTE, tools: ["probe"] },
				{ text: ENGLISH_NOTE, tools: ["probe"] },
				{ text: "확인했습니다." },
			],
			{
				toolFactory: name =>
					({
						name,
						label: name,
						description: "Echo",
						parameters: z.object({}),
						execute: async () => {
							if (!steered) {
								steered = true;
								await current!.steer("계속 진행해 주세요");
							}
							return { content: [{ type: "text", text: `${name} output` }], details: {} };
						},
					}) as unknown as AgentTool,
			},
		);
		current = session;
		await session.prompt("고쳐줘");
		expect(JSON.stringify(modelMessages[1])).toContain(`${REMINDER} Korean`);
		// The steered user message re-arms the cap, but the reminder is not repeated within it.
		expect(modelMessages[2]!.filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
	});

	it("reminds once per user message, and again after the user writes in Korean", async () => {
		const { session, modelMessages } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "Done with all of it." },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "끝났습니다." },
		]);
		await session.prompt("고쳐줘");
		const firstTurnCalls = modelMessages.length;
		expect(modelMessages.at(-1)!.filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
		// The model ignored the reminder; the user asking again in Korean re-arms it.
		await session.prompt("한국어로 답해줘");
		const secondTurn = modelMessages.slice(firstTurnCalls);
		expect(secondTurn.at(-1)!.filter(message => textOf(message).includes(REMINDER))).toHaveLength(2);
	});

	it("learns the language from restored history when a session continues without new input", async () => {
		const history: AgentMessage[] = [
			{ role: "user", content: [{ type: "text", text: "이 버그 고쳐줘" }], timestamp: 1 },
		];
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "확인했습니다." }],
			{ history },
		);
		await session.agent.continue();
		expect(remindedRequests(modelMessages)).toBe(1);
	});

	it("records language on a root rewind even when the branch summary omits the ancestor", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_tree", () => ({ summary: { summary: "Checked the build." } }));
			},
			tempDir,
			new EventBus(),
			runtime,
			"branch-summary",
		);
		const { session, modelMessages } = createSession(
			[{ text: "확인했습니다." }, { text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }],
			{ runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry) },
		);
		await session.prompt("고쳐줘");
		const root = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user")!;
		await session.navigateTree(root.id, { summarize: true });
		await session.prompt("ok");
		expect(textOf(modelMessages.at(-1)!.at(-1)!)).toContain(`${REMINDER} Korean`);
	});

	it("records language on a root rewind when the untagged branch summary is Korean prose", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_tree", () => ({
					summary: { summary: "## 목표\n빌드 오류를 수정했습니다." },
				}));
			},
			tempDir,
			new EventBus(),
			runtime,
			"branch-summary-untagged-korean",
		);
		const { session, modelMessages } = createSession(
			[{ text: "확인했습니다." }, { text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }],
			{ runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry) },
		);
		await session.prompt("고쳐줘");
		const root = session.sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user")!;
		await session.navigateTree(root.id, { summarize: true });
		await session.prompt("ok");
		expect(textOf(modelMessages.at(-1)!.at(-1)!)).toContain(`${REMINDER} Korean`);
	});

	it("recovers language from a legacy untagged branch summary on resume", async () => {
		const history: AgentMessage[] = [
			{
				role: "branchSummary",
				summary: "## 목표\n빌드 오류를 수정했습니다.",
				fromId: "root",
				timestamp: 1,
			} as AgentMessage,
			{ role: "user", content: [{ type: "text", text: "ok" }], timestamp: 2 },
		];
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "확인했습니다." }],
			{ history },
		);
		await session.agent.continue();
		expect(remindedRequests(modelMessages)).toBe(1);
		expect(textOf(modelMessages[1].at(-1)!)).toContain(`${REMINDER} Korean`);
	});

	it("checks a restored tool result before the first request and keeps the cap across compaction", async () => {
		const prior = createSession([{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }]);
		await prior.session.prompt("고쳐줘");
		const history = prior.session.sessionManager.buildSessionContext().messages.slice(0, -1);
		expect(history.at(-1)?.role).toBe("toolResult");
		await prior.session.dispose();
		const { session, modelMessages } = createSession(
			[{ text: "끝" }, { text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }],
			{ history: [...history] },
		);
		await session.agent.continue();
		expect(textOf(modelMessages[0].at(-1)!)).toContain(`${REMINDER} Korean`);
		// Replace the prefix, including the ephemeral reminder, without a new user turn.
		session.agent.replaceMessages([
			{ role: "compactionSummary", summary: "- User language: Korean", tokensBefore: 100, timestamp: 1 },
			...history.slice(-2),
		]);
		await session.agent.continue();
		expect(modelMessages).toHaveLength(3);
		for (const request of modelMessages) {
			expect(request.filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
		}
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(REMINDER);
	});

	it("takes the language a compaction summary records when no user message is in view", async () => {
		const history: AgentMessage[] = [
			{
				role: "compactionSummary",
				summary: "## Constraints & Preferences\n- User language: Korean",
				tokensBefore: 100,
				timestamp: 1,
			} as AgentMessage,
			{ role: "user", content: [{ type: "text", text: "ok" }], timestamp: 2 },
		];
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "확인했습니다." }],
			{ history },
		);
		await session.agent.continue();
		expect(remindedRequests(modelMessages)).toBe(1);
	});

	it("takes the language from a restored split-turn summary that is the only evidence", async () => {
		const history: AgentMessage[] = [
			{
				role: "compactionSummary",
				summary:
					"**Turn Context (split turn):**\n\n## Original Request\n- Fix the build\n\n## User Language\n\nKorean\n\n## Early Progress\n- Checked the config",
				tokensBefore: 100,
				timestamp: 1,
			} as AgentMessage,
			{ role: "user", content: [{ type: "text", text: "ok" }], timestamp: 2 },
		];
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "확인했습니다." }],
			{ history },
		);
		await session.agent.continue();
		expect(remindedRequests(modelMessages)).toBe(1);
	});

	it("keeps an unsent reminder across mid-run maintenance before its first request", async () => {
		const prior = createSession([{ text: "확인하겠습니다." }]);
		await prior.session.prompt("이 버그를 고쳐줘");
		const history = prior.session.sessionManager.buildSessionContext().messages;
		await prior.session.dispose();
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_compact", event => ({
					compaction: {
						summary: "compacted summary",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
			tempDir,
			new EventBus(),
			runtime,
			"compaction-short-circuit",
		);
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"], tokens: 120_000 }, { text: "확인했습니다." }],
			{
				history: [...history],
				contextWindow: 200_000,
				settings: {
					"compaction.enabled": true,
					"compaction.strategy": "context-full",
					"compaction.thresholdTokens": 100_000,
					"compaction.keepRecentTokens": 10,
					"contextPromotion.enabled": false,
				},
				runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry),
			},
		);
		await session.prompt("테스트를 실행해줘");
		await session.awaitSessionSettlement();
		expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		expect(modelMessages).toHaveLength(2);
		expect(remindedRequests(modelMessages)).toBe(1);
		expect(JSON.stringify(modelMessages[1])).toContain("compacted summary");
		expect(textOf(modelMessages[1].at(-1)!)).toContain(`${REMINDER} Korean`);
	});

	it("keeps a delivered reminder in provider context after same-turn compaction", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_compact", event => ({
					compaction: {
						summary: "compacted summary",
						shortSummary: undefined,
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
			tempDir,
			new EventBus(),
			runtime,
			"compaction-after-delivery",
		);
		const prior = createSession([{ text: "확인하겠습니다." }]);
		await prior.session.prompt("이 버그를 고쳐줘");
		const history = prior.session.sessionManager.buildSessionContext().messages;
		await prior.session.dispose();
		const { session, modelMessages } = createSession(
			[
				{ text: ENGLISH_NOTE, tools: ["probe"] },
				{ text: ENGLISH_NOTE, tools: ["probe"], tokens: 120_000 },
				{ text: "확인했습니다." },
			],
			{
				history: [...history],
				contextWindow: 200_000,
				settings: {
					"compaction.enabled": true,
					"compaction.strategy": "context-full",
					"compaction.thresholdTokens": 100_000,
					"compaction.keepRecentTokens": 10,
					"contextPromotion.enabled": false,
				},
				runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry),
			},
		);
		await session.prompt("테스트를 실행해줘");
		await session.awaitSessionSettlement();
		expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		expect(modelMessages).toHaveLength(3);
		expect(remindedRequests(modelMessages)).toBe(2);
		expect(JSON.stringify(modelMessages[2])).toContain("compacted summary");
		expect(modelMessages[2]!.filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
		expect(textOf(modelMessages[2]!.at(-1)!)).toContain(`${REMINDER} Korean`);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(REMINDER);
	});

	it("does not re-arm the reminder across an MCP control transition", async () => {
		const port: SessionMcpControlPort = {
			listDeclaredServers: async () => [
				{
					name: "fake",
					scope: "project",
					autoload: true,
					config: { transport: "stdio", command: "fake" } as never,
					source: { level: "project", path: tempDir } as never,
				},
			],
			getGeneration: () => 0,
			isSettled: () => true,
			getFailedServers: () => new Set<string>(),
			markFailed: () => {},
			clearFailed: () => {},
			restoreAutoload: async () => {},
			disposeRestoration: async () => {},
		};
		let current: AgentSession | undefined;
		let toolCalls = 0;
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }],
			{
				sessionMcpControls: port,
				toolFactory: name =>
					({
						name,
						label: name,
						description: "Echo",
						parameters: z.object({}),
						execute: async () => {
							toolCalls++;
							if (toolCalls === 2) current!.abort();
							return { content: [{ type: "text", text: `${name} output` }], details: {} };
						},
					}) as unknown as AgentTool,
			},
		);
		current = session;
		const manager = {
			isToolsOnly: () => false,
			isConnectionSetMutationBlocked: () => false,
			getTools: () => [],
			getConnectionStatus: () => "connected",
			disconnectServer: async () => {},
			disconnectAll: async () => {},
			releaseLeases: async () => {},
		} as unknown as MCPManager;
		await session.replaceOwnedMcpManager(manager);
		session.refreshMCPTools = async () => {};
		try {
			await session.prompt("고쳐줘");
			expect(remindedRequests(modelMessages)).toBe(1);
			expect(
				session.agent.state.messages.filter(
					message => message.role === "custom" && message.customType === RESPONSE_LANGUAGE_REMINDER_TYPE,
				),
			).toHaveLength(1);
			const result = await session.controlSessionMcpServer("disconnect", "fake");
			expect(result?.status).toBe("disconnected");
			await session.agent.continue();
			const lastRequest = modelMessages.at(-1)!;
			expect(lastRequest.filter(message => textOf(message).includes(REMINDER))).toHaveLength(1);
		} finally {
			await session.replaceOwnedMcpManager(undefined);
		}
	});

	it("keeps the destination branch language on a cross-language rewind with summary", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_tree", () => ({
					summary: { summary: "Abandoned Korean branch.\n\n- User language: Korean" },
				}));
			},
			tempDir,
			new EventBus(),
			runtime,
			"branch-summary-cross-lang",
		);
		const { session, modelMessages } = createSession(
			[
				{ text: "確認しました。" },
				{ text: "확인했습니다." },
				{ text: ENGLISH_NOTE, tools: ["probe"] },
				{ text: "完了しました。" },
			],
			{ runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry) },
		);
		await session.prompt("テストを実行してください");
		await session.prompt("이제 한국어로 고쳐줘");
		const koreanUser = session.sessionManager
			.getEntries()
			.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
		await session.navigateTree(koreanUser.id, { summarize: true });
		await session.prompt("ok");
		expect(textOf(modelMessages.at(-1)!.at(-1)!)).toContain(`${REMINDER} Japanese`);
		expect(textOf(modelMessages.at(-1)!.at(-1)!)).not.toContain(`${REMINDER} Korean`);
	});

	it("does not inject the abandoned branch's language when rewinding to a retained English turn", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			api => {
				api.on("session_before_tree", () => ({ summary: { summary: "Checked the build." } }));
			},
			tempDir,
			new EventBus(),
			runtime,
			"branch-summary-en",
		);
		const { session, modelMessages } = createSession(
			[
				{ text: "Checked." },
				{ text: "확인했습니다." },
				{ text: ENGLISH_NOTE, tools: ["probe"] },
				{ text: "All done." },
			],
			{ runner: (manager, registry) => new ExtensionRunner([extension], runtime, tempDir, manager, registry) },
		);
		await session.prompt("please run the tests and fix the failures");
		await session.prompt("이제 한국어로 설명해줘");
		const koreanUser = session.sessionManager
			.getEntries()
			.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
		await session.navigateTree(koreanUser.id, { summarize: true });
		await session.prompt("ok");
		expect(remindedRequests(modelMessages)).toBe(0);
	});

	it("removes a prior turn's reminder from provider context when the user switches language", async () => {
		const { session, modelMessages } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "확인했습니다." },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "確認しました。" },
		]);
		await session.prompt("고쳐줘");
		const firstTurnCalls = modelMessages.length;
		expect(remindedRequests(modelMessages)).toBe(1);
		await session.prompt("テストを実行してください");
		const secondTurn = modelMessages.slice(firstTurnCalls);
		// The first request of the Japanese turn must not carry the stale Korean reminder.
		expect(JSON.stringify(secondTurn[0])).not.toContain(`${REMINDER} Korean`);
		// After drifting on the Japanese turn, the new reminder names Japanese only.
		expect(JSON.stringify(secondTurn[1])).toContain(`${REMINDER} Japanese`);
		expect(JSON.stringify(secondTurn[1])).not.toContain(`${REMINDER} Korean`);
	});

	it("reminds after resuming a pre-metadata compaction summary with no retained user message", async () => {
		const history: AgentMessage[] = [
			{
				role: "compactionSummary",
				summary: "## Goal\nFix the build failure",
				tokensBefore: 100,
				timestamp: 1,
			} as AgentMessage,
			{
				role: "assistant",
				content: [{ type: "text", text: "빌드 설정을 먼저 확인했습니다." }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: [{ type: "text", text: "ok" }], timestamp: 3 },
		];
		const { session, modelMessages } = createSession(
			[{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "확인했습니다." }],
			{ history },
		);
		await session.agent.continue();
		expect(remindedRequests(modelMessages)).toBe(1);
		expect(textOf(modelMessages[1].at(-1)!)).toContain(`${REMINDER} Korean`);
	});

	it("leaves English users and sessions without reminders alone", async () => {
		const english = createSession([{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "All done here." }]);
		await english.session.prompt("please run the tests and fix the failures");
		expect(remindedRequests(english.modelMessages)).toBe(0);
		await english.session.dispose();
		const off = createSession([{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }], { guard: false });
		await off.session.prompt("고쳐줘");
		expect(remindedRequests(off.modelMessages)).toBe(0);
	});
});
