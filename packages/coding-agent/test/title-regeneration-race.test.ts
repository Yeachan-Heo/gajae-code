import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { Api, Model } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { CommandController } from "../src/modes/controllers/command-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import type { AgentSession } from "../src/session/agent-session";
import type { SessionManager } from "../src/session/session-manager";
import { SessionManager as RealSessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";
import { executeAcpBuiltinSlashCommand } from "../src/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "../src/slash-commands/types";
import { makeAssistantMessage } from "./session-manager/helpers";

const model = {
	provider: "test-provider",
	id: "test-title-model",
	name: "test-title-model",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	contextWindow: 128_000,
	maxTokens: 4096,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	headers: {},
	compat: {},
} as unknown as Model<Api>;

const DIGEST_EMPTY_DIR = join(tmpdir(), "title-regen-digest-empty");
const STRADDLE_SECRET = "abcdefgh";
const STRADDLE_TEXT = `${"x".repeat(393)}${STRADDLE_SECRET}`;
const STRADDLE_PREFIX = "abcdefg";
const SPACED_SECRET = "abcdefgh ";
const SPACED_TEXT = `${"x".repeat(393)}${SPACED_SECRET}`;
const tempDirs: string[] = [];

function user(content: string): AgentMessage {
	return { role: "user", content, timestamp: 0 } as AgentMessage;
}

function summaryMessage(text: string): AgentMessage {
	return { role: "compactionSummary", summary: text, tokensBefore: 0, timestamp: 0 } as unknown as AgentMessage;
}

function createTitleSession(messages: AgentMessage[], secretsEnabled?: boolean): AgentSession {
	const settings = {
		getModelRole(role: string) {
			return role === "default" ? `${model.provider}/${model.id}` : undefined;
		},
		getStorage() {
			return undefined;
		},
		...(secretsEnabled === undefined
			? {}
			: {
					get(key: string) {
						return key === "secrets.enabled" ? secretsEnabled : undefined;
					},
					getCwd() {
						return DIGEST_EMPTY_DIR;
					},
					getAgentDir() {
						return join(DIGEST_EMPTY_DIR, "agent");
					},
				}),
	};
	return {
		messages,
		model,
		modelRegistry: {
			getAvailable: () => [model],
			getApiKey: async () => "test-key",
		},
		settings,
		credentialSessionId: "credential-session",
		agent: { metadataForProvider: () => undefined },
	} as unknown as AgentSession;
}

/** Production renames go through AgentSession, which owns the session manager. */
function bindSessionManager(session: AgentSession, manager: SessionManager): void {
	Object.assign(session, {
		sessionManager: manager,
		setSessionName: (name: string, source: string) => manager.setSessionName(name, source as "auto" | "user"),
	});
}

function titleResponse(title: string): unknown {
	return {
		stopReason: "stop",
		content: [{ type: "toolCall", id: "title-call", name: "set_title", arguments: { title } }],
	};
}

function createManager(persistedUserTexts: string[] = []): SessionManager & {
	_sessionName: string | undefined;
	_cwd: string;
	_persistedUserTexts: string[];
	_persistedUserTextReads: number;
	_titleHistoryPolicyCurrent: boolean;
	moveTo: (cwd: string) => Promise<void>;
	setSessionName: (name: string, source: string) => Promise<boolean>;
	isTitleHistoryPolicyCurrent: () => boolean;
} {
	const manager = {
		_sessionName: "Original",
		_cwd: "/tmp/project",
		_persistedUserTexts: persistedUserTexts,
		_persistedUserTextReads: 0,
		_titleHistoryPolicyCurrent: true,
		getCwd() {
			return this._cwd;
		},
		async moveTo(cwd: string) {
			this._cwd = cwd;
			this._titleHistoryPolicyCurrent = false;
		},
		getSessionName() {
			return this._sessionName;
		},
		isTitleHistoryPolicyCurrent() {
			return this._titleHistoryPolicyCurrent;
		},
		async setSessionName(name: string) {
			this._sessionName = name;
			return true;
		},
		getActiveBranchUserTexts() {
			this._persistedUserTextReads++;
			return [...this._persistedUserTexts];
		},
	};
	return manager as unknown as SessionManager & {
		_sessionName: string | undefined;
		_cwd: string;
		_persistedUserTexts: string[];
		_persistedUserTextReads: number;
		_titleHistoryPolicyCurrent: boolean;
		moveTo: (cwd: string) => Promise<void>;
		setSessionName: (name: string, source: string) => Promise<boolean>;
		isTitleHistoryPolicyCurrent: () => boolean;
	};
}

function createTuiContext(
	session: AgentSession,
	sessionManager: SessionManager,
	showStatus: ReturnType<typeof vi.fn>,
	showError: ReturnType<typeof vi.fn> = vi.fn(),
) {
	const ctx = {
		session,
		sessionManager,
		settings: session.settings,
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showError,
		showStatus,
	} as unknown as InteractiveModeContext;
	return ctx;
}

afterEach(async () => {
	vi.restoreAllMocks();
	delete process.env.TITLE_TOKEN;
	for (const dir of tempDirs.splice(0, tempDirs.length)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function outboundTitle(call: { mock: { calls: unknown[][] } }): string {
	const context = call.mock.calls[0]?.[1] as { messages?: Array<{ content?: string }> } | undefined;
	const content = context?.messages?.[0]?.content;
	if (typeof content !== "string") throw new Error("title request had no user text");
	return content;
}

const SECRET_ENV_NAME = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH)(?:_|$)/i;

interface RenameOutboundOptions {
	messages?: AgentMessage[];
	persistedUserTexts?: string[];
	onManager?: (manager: ReturnType<typeof createManager>) => void;
	manager?: SessionManager;
}

interface RenameOutboundAttempt {
	sent: string | undefined;
	manager: SessionManager;
	completeSimpleCalls: number;
	notices: string[];
}

async function writeCompactedTranscript(
	cwd: string,
	sessionDir: string,
	storage: MemorySessionStorage,
	summary: string,
): Promise<string> {
	const manager = RealSessionManager.create(cwd, sessionDir, storage);
	manager.setSessionMemoryMode("off");
	const kept = manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction(summary, undefined, kept, 123);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected a persisted session file");
	await manager.close();
	return file;
}

async function attemptRenameOutbound(
	entry: "tui" | "acp",
	secretsEnabled: boolean,
	text: string,
	token = STRADDLE_SECRET,
	movedCwd?: string,
	options?: RenameOutboundOptions,
): Promise<RenameOutboundAttempt> {
	const saved: Record<string, string | undefined> = {};
	for (const key of Object.keys(process.env)) {
		if (!SECRET_ENV_NAME.test(key)) continue;
		saved[key] = process.env[key];
		delete process.env[key];
	}
	process.env.TITLE_TOKEN = token;
	try {
		const completeSimple = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(titleResponse("Generated Title") as never);
		const session = createTitleSession(options?.messages ?? [user(text)], secretsEnabled);
		let manager: SessionManager;
		if (options?.manager) {
			manager = options.manager;
		} else {
			const created = createManager(options?.persistedUserTexts);
			options?.onManager?.(created);
			manager = created;
		}
		bindSessionManager(session, manager);
		if (movedCwd) await manager.moveTo(movedCwd);
		const notices: string[] = [];
		if (entry === "tui") {
			const showError = vi.fn();
			const showStatus = vi.fn();
			const controller = new CommandController(createTuiContext(session, manager, showStatus, showError));
			await controller.handleRenameCommand();
			for (const call of [...showError.mock.calls, ...showStatus.mock.calls]) notices.push(String(call[0]));
		} else {
			const runtime = {
				session,
				sessionManager: manager,
				settings: session.settings,
				cwd: DIGEST_EMPTY_DIR,
				output: (text: string) => notices.push(text),
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			} as unknown as SlashCommandRuntime;
			await executeAcpBuiltinSlashCommand("/rename", runtime);
		}
		return {
			sent: completeSimple.mock.calls.length > 0 ? outboundTitle(completeSimple) : undefined,
			manager,
			completeSimpleCalls: completeSimple.mock.calls.length,
			notices,
		};
	} finally {
		delete process.env.TITLE_TOKEN;
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function renameOutbound(
	entry: "tui" | "acp",
	secretsEnabled: boolean,
	text: string,
	token = STRADDLE_SECRET,
	movedCwd?: string,
	options?: RenameOutboundOptions,
): Promise<string> {
	const result = await attemptRenameOutbound(entry, secretsEnabled, text, token, movedCwd, options);
	if (result.sent === undefined) throw new Error("title request had no user text");
	return result.sent;
}

describe("session title regeneration ordering", () => {
	it("drops a stale TUI regeneration silently after an explicit rename", async () => {
		const completion = Promise.withResolvers<unknown>();
		const completeSimpleCalled = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			completeSimpleCalled.resolve();
			return completion.promise as never;
		});

		const messages = [user("Investigate the original task")];
		const session = createTitleSession(messages);
		const manager = createManager();
		bindSessionManager(session, manager);
		const showStatus = vi.fn();
		const controller = new CommandController(createTuiContext(session, manager, showStatus));

		const staleRegeneration = controller.handleRenameCommand();
		await completeSimpleCalled.promise;
		await controller.handleRenameCommand("Manual");

		completion.resolve(titleResponse("Stale Generated Title"));
		await staleRegeneration;

		expect(manager._sessionName).toBe("Manual");
		expect(showStatus).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenCalledWith('Session renamed to "Manual".');
	});

	it("drops a stale ACP regeneration silently after an explicit rename", async () => {
		const completion = Promise.withResolvers<unknown>();
		const completeSimpleCalled = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			completeSimpleCalled.resolve();
			return completion.promise as never;
		});

		const messages = [user("Investigate the original task")];
		const session = createTitleSession(messages);
		const manager = createManager();
		bindSessionManager(session, manager);
		const output: string[] = [];
		const runtime = {
			session,
			sessionManager: manager,
			settings: session.settings,
			cwd: "/tmp/project",
			output: (text: string) => output.push(text),
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		} as unknown as SlashCommandRuntime;

		const staleRegeneration = executeAcpBuiltinSlashCommand("/rename", runtime);
		await completeSimpleCalled.promise;
		await executeAcpBuiltinSlashCommand("/rename Manual", runtime);

		completion.resolve(titleResponse("Stale Generated Title"));
		expect(await staleRegeneration).toEqual({ consumed: true });

		expect(manager._sessionName).toBe("Manual");
		expect(output).toEqual(["Session renamed to Manual."]);
	});

	it("commits a pending TUI title regeneration across assistant and tool-result appends", async () => {
		const completion = Promise.withResolvers<unknown>();
		const completeSimpleCalled = Promise.withResolvers<void>();
		const completeSimple = vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			completeSimpleCalled.resolve();
			return completion.promise as never;
		});

		const manager = RealSessionManager.inMemory("/tmp/project");
		manager.appendMessage(user("Investigate the original task") as Parameters<typeof manager.appendMessage>[0]);
		const session = createTitleSession([]);
		(session as unknown as { messages: AgentMessage[] }).messages = manager.buildSessionContext().messages;
		bindSessionManager(session, manager);
		const showStatus = vi.fn();
		const showError = vi.fn();
		const controller = new CommandController(createTuiContext(session, manager, showStatus, showError));

		const pending = controller.handleRenameCommand();
		await completeSimpleCalled.promise;
		manager.appendMessage(makeAssistantMessage());
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: Date.now(),
		} as Parameters<typeof manager.appendMessage>[0]);
		(session as unknown as { messages: AgentMessage[] }).messages = manager.buildSessionContext().messages;

		completion.resolve(titleResponse("Generated during turn"));
		await pending;

		expect(completeSimple).toHaveBeenCalledTimes(1);
		expect(showError).not.toHaveBeenCalled();
		expect(manager.getSessionName()).toBe("Generated during turn");
		expect(showStatus).toHaveBeenCalledWith('Session renamed to "Generated during turn".');
	});
});

describe("rename digest secret boundary", () => {
	for (const entry of ["tui", "acp"] as const) {
		it(`still sends a straddling secret prefix on ${entry} /rename when obfuscation is off`, async () => {
			const sent = await renameOutbound(entry, false, STRADDLE_TEXT);
			expect(sent.startsWith("<user-message>\n")).toBe(true);
			expect(sent.endsWith("\n</user-message>")).toBe(true);
			expect(sent).toContain(STRADDLE_PREFIX);
			expect(sent).not.toContain(STRADDLE_SECRET);
		});

		it(`obfuscates a secret that crosses the 400-character cut on ${entry} /rename`, async () => {
			const sent = await renameOutbound(entry, true, STRADDLE_TEXT);
			expect(sent.startsWith("<user-message>\n")).toBe(true);
			expect(sent.endsWith("\n</user-message>")).toBe(true);
			expect(sent).not.toContain(STRADDLE_SECRET);
			expect(sent).not.toContain(STRADDLE_PREFIX);
		});

		it(`still sends the trimmed prefix on ${entry} /rename when a spaced secret is not obfuscated`, async () => {
			const sent = await renameOutbound(entry, false, SPACED_TEXT, SPACED_SECRET);
			expect(sent.startsWith("<user-message>\n")).toBe(true);
			expect(sent.endsWith("\n</user-message>")).toBe(true);
			expect(sent).toContain(STRADDLE_PREFIX);
			expect(sent).not.toContain(SPACED_SECRET);
		});

		it(`obfuscates a trailing-space secret that crosses the 400-character cut on ${entry} /rename`, async () => {
			const sent = await renameOutbound(entry, true, SPACED_TEXT, SPACED_SECRET);
			expect(sent.startsWith("<user-message>\n")).toBe(true);
			expect(sent.endsWith("\n</user-message>")).toBe(true);
			expect(sent).not.toContain(STRADDLE_SECRET);
			expect(sent).not.toContain(STRADDLE_PREFIX);
		});

		it(`uses destination project secrets after moving cwd for ${entry} /rename`, async () => {
			const root = await fs.mkdtemp(join(tmpdir(), "title-regen-moved-cwd-"));
			tempDirs.push(root);
			const destinationCwd = join(root, "project-b");
			const destinationSecretsDir = join(destinationCwd, ".gjc");
			const projectSecret = "destination-project-title-secret-7003";
			await fs.mkdir(destinationSecretsDir, { recursive: true });
			await Bun.write(
				join(destinationSecretsDir, "secrets.yml"),
				`- type: plain\n  content: ${JSON.stringify(projectSecret)}\n`,
			);

			const sent = await renameOutbound(
				entry,
				true,
				`${"x".repeat(393)}${projectSecret}`,
				STRADDLE_SECRET,
				destinationCwd,
			);
			expect(sent).not.toContain(projectSecret);
			expect(sent).not.toContain(projectSecret.slice(0, 7));
		});

		it(`does not send persisted source-project text after moving cwd for ${entry} /rename`, async () => {
			const destinationCwd = await fs.mkdtemp(join(tmpdir(), "title-regen-source-secret-"));
			tempDirs.push(destinationCwd);
			const sourceSecret = "source-project-title-secret-7970";
			const summaryText = "Compacted source work";
			let manager: ReturnType<typeof createManager> | undefined;

			const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, destinationCwd, {
				messages: [summaryMessage(summaryText)],
				persistedUserTexts: [`deploy with ${sourceSecret}`],
				onManager: value => {
					manager = value;
				},
			});
			expect(result.sent).toBeUndefined();
			expect(result.completeSimpleCalls).toBe(0);
			expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
			expect(manager?._persistedUserTextReads).toBe(0);
		});

		it(`refuses a secret-bearing summary after moving cwd with secrets enabled for ${entry} /rename`, async () => {
			const destinationCwd = await fs.mkdtemp(join(tmpdir(), "title-regen-source-summary-"));
			tempDirs.push(destinationCwd);
			const sourceSecret = "source-project-summary-secret-7970";

			const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, destinationCwd, {
				messages: [summaryMessage(`Compacted source work with ${sourceSecret}`)],
			});
			expect(result.sent).toBeUndefined();
			expect(result.completeSimpleCalls).toBe(0);
			expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
		});

		it(`refuses summary fallback with secrets enabled while the session policy is current for ${entry} /rename`, async () => {
			const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, undefined, {
				messages: [summaryMessage("Safe compacted summary")],
			});
			expect(result.sent).toBeUndefined();
			expect(result.completeSimpleCalls).toBe(0);
			expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
		});

		it(`refuses compacted summary fallback after same-session secret rotation or removal for ${entry} /rename`, async () => {
			for (const change of ["rotate", "remove"] as const) {
				const root = await fs.mkdtemp(join(tmpdir(), "title-regen-same-session-secret-"));
				tempDirs.push(root);
				const cwd = join(root, change);
				const projectSecrets = join(cwd, ".gjc", "secrets.yml");
				await fs.mkdir(join(cwd, ".gjc"), { recursive: true });
				const oldSecret = `old-session-secret-${change}-7970`;
				await Bun.write(projectSecrets, `- type: plain\n  content: ${JSON.stringify(oldSecret)}\n`);
				const manager = RealSessionManager.create(cwd, join(cwd, "sessions"), new MemorySessionStorage());
				manager.setSessionMemoryMode("off");
				try {
					const kept = manager.appendMessage(makeAssistantMessage());
					manager.appendCompaction(`Compacted work with ${oldSecret}`, "short", kept, 123);
					expect(manager.isTitleHistoryPolicyCurrent()).toBe(true);
					if (change === "rotate") {
						const replacement = `rotated-session-secret-${change}-7970`;
						await Bun.write(projectSecrets, `- type: plain\n  content: ${JSON.stringify(replacement)}\n`);
					} else {
						await fs.rm(projectSecrets);
					}
					const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, undefined, {
						messages: manager.buildSessionContext().messages,
						manager,
					});
					expect(result.sent).toBeUndefined();
					expect(result.completeSimpleCalls).toBe(0);
					expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
				} finally {
					await manager.close();
				}
			}
		});

		it(`restores untrusted title-history policy after hot rollback for ${entry} /rename`, async () => {
			const root = await fs.mkdtemp(join(tmpdir(), "title-regen-rollback-trust-"));
			tempDirs.push(root);
			const cwd = join(root, "project");
			const sessionDir = join(cwd, "sessions");
			await fs.mkdir(cwd, { recursive: true });
			const storage = new MemorySessionStorage();
			const secret = "rollback-summary-secret-7970";
			const file = await writeCompactedTranscript(cwd, sessionDir, storage, `Compacted work with ${secret}`);
			const resumed = await RealSessionManager.open(file, sessionDir, storage);
			try {
				expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
				const snapshot = await resumed.captureRollbackState();
				const prepared = await resumed.prepareNewSession();
				resumed.commitPreparedNewSession(prepared);
				expect(resumed.isTitleHistoryPolicyCurrent()).toBe(true);
				await resumed.restoreRollbackState(snapshot);
				expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
				const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, undefined, {
					messages: resumed.buildSessionContext().messages,
					manager: resumed,
				});
				expect(result.sent).toBeUndefined();
				expect(result.completeSimpleCalls).toBe(0);
				expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
			} finally {
				await resumed.close();
			}
		});

		it(`reads persisted title text once for ${entry} /rename freshness validation`, async () => {
			let manager: ReturnType<typeof createManager> | undefined;
			const sent = await renameOutbound(entry, false, STRADDLE_SECRET, STRADDLE_SECRET, undefined, {
				messages: [summaryMessage("Compacted summary")],
				persistedUserTexts: ["Persisted prompt"],
				onManager: value => {
					manager = value;
				},
			});
			expect(sent).toBe("<user-message>\nPersisted prompt\n</user-message>");
			expect(manager?._persistedUserTextReads).toBe(1);
		});
	}

	it("still sends an ordinary rename digest when secrets are enabled", async () => {
		const text = "Plan the weekly release notes";
		const sent = await renameOutbound("tui", true, text);
		expect(sent).toBe(`<user-message>\n${text}\n</user-message>`);
	});
});

describe("rename summary scope across session adoption", () => {
	it("refuses secret summaries after resuming a compacted transcript in enabled and auto modes", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "title-regen-resume-modes-"));
		tempDirs.push(root);
		SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = 1;
		try {
			for (const mode of ["enabled", "auto"] as const) {
				const cwd = join(root, mode);
				const sessionDir = join(cwd, "sessions");
				await fs.mkdir(cwd, { recursive: true });
				const storage = new MemorySessionStorage();
				const secret = `resumed-summary-secret-${mode}-7970`;
				const file = await writeCompactedTranscript(
					cwd,
					sessionDir,
					storage,
					`Compacted source work with ${secret}`,
				);
				for (let reopen = 0; reopen < 2; reopen++) {
					const resumed = await RealSessionManager.open(file, sessionDir, storage, "copy-retain", mode);
					try {
						expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
						for (const entry of ["tui", "acp"] as const) {
							const result = await attemptRenameOutbound(
								entry,
								true,
								STRADDLE_SECRET,
								STRADDLE_SECRET,
								undefined,
								{
									messages: resumed.buildSessionContext().messages,
									manager: resumed,
								},
							);
							expect(result.sent).toBeUndefined();
							expect(result.completeSimpleCalls).toBe(0);
							expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
						}
					} finally {
						await resumed.close();
					}
				}
			}
		} finally {
			SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = undefined;
		}
	});

	it("refuses secret summaries after a cross-project fork with secrets enabled", async () => {
		const root = await fs.mkdtemp(join(tmpdir(), "title-regen-cross-project-fork-"));
		tempDirs.push(root);
		for (const mode of ["shadow", "enabled"] as const) {
			const sourceCwd = join(root, `${mode}-project-a`);
			const destinationCwd = join(root, `${mode}-project-b`);
			await fs.mkdir(sourceCwd, { recursive: true });
			await fs.mkdir(destinationCwd, { recursive: true });
			const storage = new MemorySessionStorage();
			const secret = `forked-summary-secret-${mode}-7970`;
			const sourceFile = await writeCompactedTranscript(
				sourceCwd,
				join(sourceCwd, "sessions"),
				storage,
				`Compacted source work with ${secret}`,
			);
			const forked = await RealSessionManager.forkFrom(
				sourceFile,
				destinationCwd,
				RealSessionManager.explicitDestination(join(destinationCwd, "sessions")),
				storage,
				"copy-retain",
				mode,
			);
			try {
				expect(forked.isTitleHistoryPolicyCurrent()).toBe(false);
				for (const entry of ["tui", "acp"] as const) {
					const result = await attemptRenameOutbound(entry, true, STRADDLE_SECRET, STRADDLE_SECRET, undefined, {
						messages: forked.buildSessionContext().messages,
						manager: forked,
					});
					expect(result.sent).toBeUndefined();
					expect(result.completeSimpleCalls).toBe(0);
					expect(result.notices.join("\n")).toContain("Nothing to summarize yet");
				}
			} finally {
				await forked.close();
			}
		}
	});
});
