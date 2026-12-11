import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, type Message, type ToolResultMessage } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { z } from "zod";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { ResponseLanguageGuard } from "../src/session/response-language";
import { SessionManager } from "../src/session/session-manager";

// Each session test runs a full AgentSession; under a loaded suite that exceeds the 5 s default.
setDefaultTimeout(60_000);

const ENGLISH_NOTE = "Now let me check the tests to confirm the intent.";
const KOREAN_NOTE = "테스트를 확인해서 의도를 파악하겠습니다.";

describe("ResponseLanguageGuard", () => {
	it("reminds once when a reply to a Korean user is in English", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("테스트 돌려보고 실패하는 것들 고쳐줘", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Korean");
	});

	it("leaves replies in the user's script alone, English terms and code included", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("이 함수 고쳐줘", undefined);
		expect(guard.observeReply("`parseConfig` 함수의 null check가 빠져 있습니다. 바로 고치겠습니다.")).toBeUndefined();
		expect(guard.observeReply("Running the test suite now")).toBe("Korean");
	});

	it("ignores code, quotes, links and identifiers when judging a reply", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("로그 확인해줘", undefined);
		const reply = [
			"```ts\nconst value = readTheConfigFileNow();\n```",
			"> the build failed with an error",
			'"could not find the module"',
			"https://example.com/some/long/path",
			"TypeError GitHub CI v1.2.3 src/session/agent-session.ts",
		].join("\n");
		expect(guard.observeReply(reply)).toBeUndefined();
	});

	it("never checks a user who writes in Latin script", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("please fix the failing tests in this package", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
	});

	it("does not take Korean quoted in an English question as the user's language", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("what does the error message 파일 없음 mean in this tool output", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
	});

	it("trusts the user's chosen interface language on short code-switched messages", () => {
		const unset = new ResponseLanguageGuard();
		unset.observeUserMessage("agent-session refactor this module properly 해줘", undefined);
		expect(unset.observeReply(ENGLISH_NOTE)).toBeUndefined();
		const korean = new ResponseLanguageGuard();
		korean.observeUserMessage("agent-session refactor this module properly 해줘", "ko");
		expect(korean.observeReply(ENGLISH_NOTE)).toBe("Korean");
	});

	it("treats a Latin-only message as a switch, unless the interface language says it is a paste", () => {
		const unset = new ResponseLanguageGuard();
		unset.observeUserMessage("이거 고쳐줘", undefined);
		unset.observeUserMessage("from now on please answer me in plain English", undefined);
		expect(unset.observeReply(ENGLISH_NOTE)).toBeUndefined();
		const korean = new ResponseLanguageGuard();
		korean.observeUserMessage("이거 고쳐줘", "ko");
		korean.observeUserMessage("Error: cannot read properties of undefined while reading the config", "ko");
		expect(korean.observeReply(ENGLISH_NOTE)).toBe("Korean");
	});

	it("tells Japanese from Chinese by kana", () => {
		const japanese = new ResponseLanguageGuard();
		japanese.observeUserMessage("テストを実行して失敗を直してください", undefined);
		expect(japanese.observeReply(ENGLISH_NOTE)).toBe("Japanese");
		expect(japanese.observeReply("测试已经通过了")).toBeUndefined();
		const chinese = new ResponseLanguageGuard();
		chinese.observeUserMessage("运行测试并修复失败的用例", undefined);
		expect(chinese.observeReply(ENGLISH_NOTE)).toBe("Chinese");
	});

	it("does not count a reply in another tracked script as drift", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("运行测试并修复失败的用例", undefined);
		expect(guard.observeReply(KOREAN_NOTE)).toBeUndefined();
	});

	it("needs a few prose words before a reply counts as English", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("고쳐줘", undefined);
		expect(guard.observeReply("Done.")).toBeUndefined();
		expect(guard.observeReply("All done now.")).toBe("Korean");
	});

	it("goes quiet after a reminder is answered in English, until a reply is in the user's script", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("고쳐줘", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Korean");
		guard.reminderDelivered();
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
		// A new Korean message alone does not re-arm it: the user may have asked for English.
		guard.observeUserMessage("계속해줘", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
		expect(guard.observeReply(KOREAN_NOTE)).toBeUndefined();
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Korean");
	});

	it("keeps a reminder owed until it is delivered", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("고쳐줘", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Korean");
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Korean");
	});

	it("re-arms when the user switches to another tracked script", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("고쳐줘", undefined);
		guard.observeReply(ENGLISH_NOTE);
		guard.reminderDelivered();
		guard.observeReply(ENGLISH_NOTE);
		guard.observeUserMessage("テストを直してください", undefined);
		expect(guard.observeReply(ENGLISH_NOTE)).toBe("Japanese");
	});

	it("forgets the user on reset", () => {
		const guard = new ResponseLanguageGuard();
		guard.observeUserMessage("고쳐줘", undefined);
		guard.reset();
		expect(guard.observeReply(ENGLISH_NOTE)).toBeUndefined();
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
		turns: Array<{ text: string; tools?: string[] }>,
		options: { guard?: boolean; tools?: string[] } = {},
	) {
		const tools = (options.tools ?? ["probe"]).map(echoTool);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const modelMessages: Message[][] = [];
		let call = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				modelMessages.push(structuredClone(context.messages));
				const turn = turns[call++] ?? { text: "끝" };
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const calls = (turn.tools ?? []).map((name, index) => ({
						type: "toolCall" as const,
						id: `call-${call}-${index}`,
						name,
						arguments: {},
					}));
					const message: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: turn.text }, ...calls],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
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
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			responseLanguageGuard: options.guard === false ? undefined : new ResponseLanguageGuard(),
		});
		return { session, modelMessages };
	}

	function toolResults(target: AgentSession): ToolResultMessage[] {
		return target.agent.state.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
	}

	function resultText(result: ToolResultMessage): string {
		return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	}

	it("folds one reminder into the result of an English note's tool call, after the tool's own output", async () => {
		const { session } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: KOREAN_NOTE, tools: ["probe"] },
			{ text: "모두 확인했습니다." },
		]);
		await session.prompt("테스트 돌려보고 고쳐줘");
		const [first, second] = toolResults(session);
		expect(first.content[0]).toEqual({ type: "text", text: "probe output" });
		expect(resultText(first)).toContain('<system-reminder reason="response_language">');
		expect(resultText(first)).toContain("Your last message was not in Korean");
		expect(resultText(second)).not.toContain("response_language");
	});

	it("sends the reminder to the model on the next request", async () => {
		const { session, modelMessages } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "확인했습니다." },
		]);
		await session.prompt("고쳐줘");
		const lastRequest = JSON.stringify(modelMessages.at(-1));
		expect(lastRequest).toContain("Your last message was not in Korean");
	});

	it("reminds once per message even when it calls several tools", async () => {
		const { session } = createSession([{ text: ENGLISH_NOTE, tools: ["probe", "probe"] }, { text: "끝났습니다." }]);
		await session.prompt("고쳐줘");
		const reminded = toolResults(session).filter(result => resultText(result).includes("response_language"));
		expect(reminded).toHaveLength(1);
	});

	it("does not fold the reminder into an untrusted-framed debug result", async () => {
		const { session } = createSession([{ text: ENGLISH_NOTE, tools: ["debug", "probe"] }, { text: "끝났습니다." }], {
			tools: ["debug", "probe"],
		});
		await session.prompt("고쳐줘");
		const byName = new Map(toolResults(session).map(result => [result.toolName, resultText(result)]));
		expect(byName.get("debug")).not.toContain("response_language");
		expect(byName.get("probe")).toContain("response_language");
	});

	it("stays quiet when the model keeps English after the reminder", async () => {
		const { session } = createSession([
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: ENGLISH_NOTE, tools: ["probe"] },
			{ text: "Done with all of it." },
		]);
		await session.prompt("고쳐줘");
		const reminded = toolResults(session).filter(result => resultText(result).includes("response_language"));
		expect(reminded).toHaveLength(1);
	});

	it("leaves English users and sessions without a guard alone", async () => {
		const english = createSession([{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "All done here." }]);
		await english.session.prompt("please run the tests and fix the failures");
		expect(toolResults(english.session).some(result => resultText(result).includes("response_language"))).toBe(false);
		await english.session.dispose();
		const unguarded = createSession([{ text: ENGLISH_NOTE, tools: ["probe"] }, { text: "끝" }], { guard: false });
		await unguarded.session.prompt("고쳐줘");
		expect(toolResults(unguarded.session).some(result => resultText(result).includes("response_language"))).toBe(
			false,
		);
	});
});
