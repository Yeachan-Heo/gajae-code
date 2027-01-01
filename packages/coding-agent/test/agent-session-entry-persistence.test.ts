import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession, SessionDisposalIncompleteError } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { bashExecutionToText } from "../src/session/messages";
import { SessionManager, SessionNearLimitRewriteError } from "../src/session/session-manager";
import * as titleGenerator from "../src/utils/title-generator";

const roots: string[] = [];
const sessions: AgentSession[] = [];
const managers: SessionManager[] = [];
const registries: ModelRegistry[] = [];
const stores: AuthStorage[] = [];
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const shellResult = (output: string) => ({
	output,
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: output.length,
	outputLines: 1,
	outputBytes: output.length,
	displayOutputs: [],
	stdinRequested: false,
});
let originalNoTitle: string | undefined;
let originalPiNoTitle: string | undefined;

beforeEach(() => {
	originalNoTitle = process.env.GJC_NO_TITLE;
	originalPiNoTitle = process.env.PI_NO_TITLE;
	delete process.env.GJC_NO_TITLE;
	delete process.env.PI_NO_TITLE;
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose();
	for (const registry of registries.splice(0)) await registry.dispose();
	for (const manager of managers.splice(0)) await manager.closeStrict();
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	if (originalNoTitle === undefined) delete process.env.GJC_NO_TITLE;
	else process.env.GJC_NO_TITLE = originalNoTitle;
	if (originalPiNoTitle === undefined) delete process.env.PI_NO_TITLE;
	else process.env.PI_NO_TITLE = originalPiNoTitle;
});

async function fixture() {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-agent-session-entry-persistence-"));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const destination = SessionManager.managedDestination(cwd, agentDir);
	const manager = SessionManager.create(cwd, destination);
	managers.push(manager);
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	stores.push(auth);
	auth.setRuntimeApiKey("anthropic", "test-key");
	const registry = new ModelRegistry(auth);
	registries.push(registry);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled model");
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
	});
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.reminders": false });
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		thinkingLevel: ThinkingLevel.Off,
	});
	sessions.push(session);
	return { session, manager, file: manager.getSessionFile()!, destination };
}

/** The session's dispose owner already rejected terminally; afterEach must not re-dispose it. */
function forgetDisposedSession(session: AgentSession): void {
	const index = sessions.indexOf(session);
	if (index >= 0) sessions.splice(index, 1);
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Expected rejection");
}

/** Leave resident-only content whose first managed publication the store refuses as too large. */
async function refuseFirstPublication({ manager }: { manager: SessionManager }) {
	manager.appendMessage({ role: "user", content: "resident only", timestamp: 1 });
	const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(() => {
		throw new Error("content_too_large");
	});
	try {
		await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
		return replace;
	} catch (error) {
		replace.mockRestore();
		throw error;
	}
}

describe("AgentSession dispose after a refused first publication", () => {
	it("rejects dispose but authorizes dependency release only for its own terminal aggregate", async () => {
		const f = await fixture();
		const replace = await refuseFirstPublication(f);
		try {
			const failure = await captureRejection(f.session.dispose());
			forgetDisposedSession(f.session);
			expect(failure).toBeInstanceOf(AggregateError);
			if (!(failure instanceof AggregateError)) throw new Error("Expected aggregate disposal failure");
			expect(failure.message).toBe("Session closed without saving pending changes");
			expect(failure.errors).toHaveLength(1);
			const closeError = failure.errors[0];
			expect(closeError).toBeInstanceOf(Error);
			expect((closeError as Error).cause).toBeInstanceOf(SessionNearLimitRewriteError);
			expect((closeError as Error).message).toContain("closed without saving pending changes");

			// Both the retained owner and repeated callers reject with the same terminal aggregate.
			expect(await captureRejection(f.session.awaitDisposeCompletion())).toBe(failure);
			expect(await captureRejection(f.session.dispose())).toBe(failure);

			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(true);
			// Only the exact aggregate authorizes release: not its inner close error, a
			// look-alike aggregate, an unrelated error, or no error.
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(closeError)).toBe(false);
			expect(
				f.session.canReleaseDependenciesAfterDisposeFailure(new AggregateError(failure.errors, failure.message)),
			).toBe(false);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(new Error("unrelated"))).toBe(false);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(undefined)).toBe(false);

			// The refused publication never reached disk and is not retried after release.
			const attempts = replace.mock.calls.length;
			expect(await Bun.file(f.file).exists()).toBe(false);
			expect((await f.manager.closeStrict()).kind).toBe("close_unknown");
			expect(replace.mock.calls).toHaveLength(attempts);
		} finally {
			replace.mockRestore();
		}
	});

	it("withholds release when a provider fails to close alongside a sealed refusal", async () => {
		const f = await fixture();
		const providers = f.session.agent.providerSessionState;
		if (!providers) throw new Error("Expected session-owned provider state");
		const broken = vi.fn(() => {
			throw new Error("provider cleanup failed");
		});
		const other = vi.fn(() => {});
		providers.set("broken", { close: broken });
		providers.set("other", { close: other });
		const replace = await refuseFirstPublication(f);
		try {
			const failure = await captureRejection(f.session.awaitDisposeCompletion());
			forgetDisposedSession(f.session);
			expect(broken).toHaveBeenCalledTimes(1);
			expect(other).toHaveBeenCalledTimes(1);
			if (!(failure instanceof AggregateError)) throw new Error("Expected aggregate disposal failure");
			expect(failure.errors).toHaveLength(2);
			expect(failure.errors[1].message).toContain("Provider session cleanup did not complete");
			const outcome = await f.manager.closeStrict();
			if (outcome.kind !== "close_unknown") throw new Error("Expected a refused publication");
			expect(f.manager.isReleasedRewriteFailure(outcome.error)).toBe(true);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(false);
		} finally {
			replace.mockRestore();
		}
	});

	it("remembers a failed provider close even after model switching removes its state", async () => {
		const f = await fixture();
		const { agent, model } = f.session;
		if (!model || !agent.providerSessionState) throw new Error("Expected a model and provider state");
		agent.setModel({ ...model, api: "openai-responses" });
		const key = `openai-responses:${model.provider}`;
		const close = vi.fn(() => {
			throw new Error("switch cleanup failed");
		});
		agent.providerSessionState.set(key, { close });
		await f.session.setModel(model);
		expect(close).toHaveBeenCalledTimes(1);
		expect(agent.providerSessionState.has(key)).toBe(false);
		const replace = await refuseFirstPublication(f);
		try {
			const failure = await captureRejection(f.session.awaitDisposeCompletion());
			forgetDisposedSession(f.session);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(false);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			replace.mockRestore();
		}
	});

	it("does not accept another session's released aggregate", async () => {
		const released = await fixture();
		const replace = await refuseFirstPublication(released);
		let failure: unknown;
		try {
			failure = await captureRejection(released.session.dispose());
			forgetDisposedSession(released.session);
		} finally {
			replace.mockRestore();
		}
		expect(released.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(true);
		const other = await fixture();
		expect(other.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(false);
	});

	it("refuses release for the caller deadline error while accepting the retained terminal aggregate", async () => {
		const f = await fixture();
		const replace = await refuseFirstPublication(f);
		try {
			f.session.setDisposeTimeoutForTests(0);
			const deadline = await captureRejection(f.session.dispose());
			forgetDisposedSession(f.session);
			expect(deadline).toBeInstanceOf(SessionDisposalIncompleteError);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(deadline)).toBe(false);

			const failure = await captureRejection(f.session.awaitDisposeCompletion());
			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure).not.toBe(deadline);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(true);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(deadline)).toBe(false);
		} finally {
			replace.mockRestore();
		}
	});

	it("withholds release if the agent never acknowledged idle before forced recovery", async () => {
		const f = await fixture();
		const replace = await refuseFirstPublication(f);
		const idle = Promise.withResolvers<void>();
		const wait = vi.spyOn(f.session.agent, "waitForIdle").mockReturnValue(idle.promise);
		try {
			f.session.setDisposeTimeoutForTests(0);
			const failure = await captureRejection(f.session.awaitDisposeCompletion());
			forgetDisposedSession(f.session);
			expect(wait).toHaveBeenCalled();
			const outcome = await f.manager.closeStrict();
			if (outcome.kind !== "close_unknown") throw new Error("Expected a refused publication");
			expect(f.manager.isReleasedRewriteFailure(outcome.error)).toBe(true);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(false);
		} finally {
			idle.resolve();
			wait.mockRestore();
			replace.mockRestore();
		}
	});

	it("refuses release for an ordinary close_unknown disposal failure", async () => {
		const f = await fixture();
		f.manager.appendMessage({ role: "user", content: "ordinary", timestamp: 1 });
		const closeError = new Error("writer close outcome unknown");
		const closeStrict = vi
			.spyOn(f.manager, "closeStrict")
			.mockResolvedValue({ kind: "close_unknown", error: closeError });
		try {
			const failure = await captureRejection(f.session.dispose());
			forgetDisposedSession(f.session);
			expect(failure).toBeInstanceOf(AggregateError);
			if (!(failure instanceof AggregateError)) throw new Error("Expected aggregate disposal failure");
			expect(failure.errors).toEqual([closeError]);
			expect(failure.message).toContain("did not reach a terminal state: session manager close");
			expect(f.manager.isReleasedRewriteFailure(closeError)).toBe(false);
			expect(await captureRejection(f.session.awaitDisposeCompletion())).toBe(failure);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(failure)).toBe(false);
			expect(f.session.canReleaseDependenciesAfterDisposeFailure(closeError)).toBe(false);
		} finally {
			closeStrict.mockRestore();
		}
		// Cleanup: the mocked outcome left the real writer open; the real strict close still owns it.
		expect((await f.manager.closeStrict()).kind).toBe("closed");
	});
});

describe("AgentSession entry persistence", () => {
	it("keeps ordinary appends and message_end persistence available after an automatic title", async () => {
		const f = await fixture();
		vi.spyOn(titleGenerator, "generateSessionTitle").mockResolvedValue("Automatic title");
		expect(await f.session.generateAutoSessionTitle("first input")).toEqual({
			kind: "applied",
			title: "Automatic title",
		});
		expect(f.manager.getSessionName()).toBe("Automatic title");

		const custom = f.manager.appendCustomEntry("post-title", { value: 1 });
		expect(f.manager.getLeafId()).toBe(custom);

		f.session.agent.emitExternalEvent({ type: "message_end", message: user("ordinary user message") });
		await f.session.awaitSessionSettlement();
		f.session.agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "custom",
				customType: "post-title",
				content: "extension message",
				display: false,
				timestamp: 1,
			},
		});
		await f.session.awaitSessionSettlement();
		expect(f.session.agent.state.error).toBeUndefined();

		// The transcript is materialized lazily; force it to disk before reading.
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		const persisted = await Bun.file(f.file).text();
		expect(persisted).toContain("ordinary user message");
		expect(persisted).toContain('"customType":"post-title"');
	});

	it("persists a custom message_end emitted after a canonical append", async () => {
		const f = await fixture();
		f.session.agent.emitExternalEvent({ type: "message_end", message: user("root") });
		await f.session.awaitSessionSettlement();
		f.session.agent.emitExternalEvent({
			type: "message_end",
			message: { role: "custom", customType: "after-shared", content: "survives", display: false, timestamp: 1 },
		});
		await f.session.awaitSessionSettlement();
		expect(f.session.agent.state.error).toBeUndefined();
		expect(
			f.manager.getEntries().some(entry => entry.type === "custom_message" && entry.customType === "after-shared"),
		).toBe(true);
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		expect(await Bun.file(f.file).text()).toContain("survives");
	});

	it("records one user Bash save failure without inventing a truncation limit", async () => {
		const f = await fixture();
		const persisted = Promise.withResolvers<void>();
		const notice = "Bash output artifact save failed: artifact save rejected";
		f.session.recordBashResult(
			"git diff",
			{
				...shellResult("filtered output"),
				output: `filtered output\n${notice}\n`,
				artifactFailureDiagnostic: "failed: artifact save rejected",
				artifactFailureNoticeText: notice,
			},
			{ onPersisted: () => persisted.resolve() },
		);
		await persisted.promise;
		const entry = f.manager.getEntries().find(row => row.type === "message" && row.message.role === "bashExecution");
		if (entry?.type !== "message" || entry.message.role !== "bashExecution") throw new Error("missing Bash row");
		expect(entry.message.meta?.truncation).toMatchObject({
			artifactFailureNoticeOwner: "body",
			noticeOwner: "body",
		});
		const text = bashExecutionToText(entry.message);
		expect(text.match(/artifact save rejected/g)).toHaveLength(1);
		expect(text).not.toContain("Showing lines");
		expect(text).not.toContain("Artifact storage failed");
	});

	it("keeps appendEntry, setLabel, a bash result, and a recap durable after the first message", async () => {
		const f = await fixture();
		f.session.agent.emitExternalEvent({ type: "message_end", message: user("first canonical message") });
		await f.session.awaitSessionSettlement();

		const leaf = f.manager.getLeafId();
		if (!leaf) throw new Error("missing leaf");
		await f.session.appendCustomEntryForSession("extension-state", { ok: true });
		expect(await f.session.appendLabelChangeInBackground(leaf, "bookmark")).toEqual({ committed: true });

		const persistedBash = Promise.withResolvers<void>();
		f.session.recordBashResult("echo shared", shellResult("shared bash output"), {
			onPersisted: () => persistedBash.resolve(),
		});
		await persistedBash.promise;

		const requestId = f.manager.appendMessage(user("recap request"));
		const sourceId = f.manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "recap answer" }],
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
		});
		expect(
			await f.session.appendSessionRecapForSession({
				text: "recap text",
				sourceEntryId: sourceId,
				requestEntryId: requestId,
				model: { provider: "anthropic", id: "claude-sonnet-4-5" },
				generatedAt: new Date().toISOString(),
			}),
		).toEqual({ status: "appended", entryId: expect.any(String) });

		expect(f.session.agent.state.error).toBeUndefined();
		await f.manager.flush();
		const persisted = await Bun.file(f.file).text();
		expect(persisted).toContain('"customType":"extension-state"');
		expect(persisted).toContain('"label":"bookmark"');
		expect(persisted).toContain("shared bash output");
		expect(persisted).toContain('"customType":"session_recap"');
	});

	it("persists a tree-navigator label", async () => {
		const f = await fixture();
		f.session.agent.emitExternalEvent({ type: "message_end", message: user("first canonical message") });
		await f.session.awaitSessionSettlement();
		const leaf = f.manager.getLeafId();
		if (!leaf) throw new Error("missing leaf");
		// modes/controllers/selector-controller.ts routes the tree navigator's label submit here.
		expect(await f.session.appendLabelChangeInBackground(leaf, "tree-label")).toEqual({ committed: true });
		await f.session.awaitSessionSettlement();
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		expect(await Bun.file(f.file).text()).toContain('"label":"tree-label"');
	});

	it("persists a TTSR injection marker without failing the run", async () => {
		const f = await fixture();
		f.session.agent.emitExternalEvent({ type: "message_end", message: user("first canonical message") });
		await f.session.awaitSessionSettlement();
		// The message_end TTSR path is driven by the ephemeral custom marker message.
		f.session.agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "custom",
				customType: "ttsr-injection",
				content: "matched rules",
				display: false,
				timestamp: 2,
				details: { rules: ["ttsr-rule-a"] },
			},
		});
		await f.session.awaitSessionSettlement();
		expect(f.session.agent.state.error).toBeUndefined();
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		expect(await Bun.file(f.file).text()).toContain('"injectedRules":["ttsr-rule-a"]');
	});

	it("keeps a refused deferred command result queued and withholds onPersisted", async () => {
		const f = await fixture();
		// Keep both prompts off the real provider: the retry flush persists before the
		// credential preflight, so a buggy first-prompt fallback must also fail here.
		vi.spyOn(ModelRegistry.prototype, "getApiKey").mockResolvedValue(undefined);
		// Bun's spyOn cannot patch accessors; shadow the prototype getter so the result defers.
		Object.defineProperty(f.session, "isStreaming", { configurable: true, value: true });
		const persisted = vi.fn();
		f.session.recordBashResult("echo deferred", shellResult("deferred output"), { onPersisted: persisted });
		delete (f.session as { isStreaming?: unknown }).isStreaming;
		const append = f.manager.appendMessage.bind(f.manager);
		const refused = vi.spyOn(f.manager, "appendMessage").mockImplementation(message => {
			if (message.role === "bashExecution") throw new Error("append refused");
			return append(message);
		});
		const notice = vi.spyOn(f.session, "emitNotice");
		await expect(f.session.prompt("flush now")).rejects.toThrow(
			/Failed to persist 1 of 1 deferred bash execution message/,
		);
		expect(persisted).not.toHaveBeenCalled();
		expect(notice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("Could not save the deferred command result to this session"),
			"session-publication",
		);
		// The entry stayed queued: the next prompt's flush persists it and fires the callback
		// before the credential preflight rejects.
		refused.mockRestore();
		await expect(f.session.prompt("retry flush")).rejects.toThrow("No credentials found for anthropic.");
		expect(persisted).toHaveBeenCalledTimes(1);
		expect(f.session.hasPendingBashMessages).toBe(false);
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		expect((await Bun.file(f.file).text()).split("deferred output")).toHaveLength(2);
	});

	it("does not retry a deferred result whose onPersisted callback throws", async () => {
		const f = await fixture();
		// The first prompt's flush failure must not fall through to a provider, and the
		// retry prompt deliberately stops at the credential preflight.
		vi.spyOn(ModelRegistry.prototype, "getApiKey").mockResolvedValue(undefined);
		Object.defineProperty(f.session, "isStreaming", { configurable: true, value: true });
		const persisted = vi.fn(() => {
			throw new Error("deferred callback exploded");
		});
		f.session.recordBashResult("echo deferred-callback", shellResult("deferred callback output"), {
			onPersisted: persisted,
		});
		delete (f.session as { isStreaming?: unknown }).isStreaming;
		await expect(f.session.prompt("flush now")).rejects.toThrow(/1 onPersisted callback failed/);
		expect(persisted).toHaveBeenCalledTimes(1);
		// The row was already durable, so the callback failure is reported but never requeued.
		expect(f.session.hasPendingBashMessages).toBe(false);
		await expect(f.session.prompt("retry flush")).rejects.toThrow("No credentials found for anthropic.");
		expect(persisted).toHaveBeenCalledTimes(1);
		expect(f.session.hasPendingBashMessages).toBe(false);
		await f.manager.ensureOnDisk();
		await f.manager.flush();
		expect((await Bun.file(f.file).text()).split("deferred callback output")).toHaveLength(2);
	});

	it("fires Python onPersisted inline", async () => {
		const f = await fixture();
		const persisted = vi.fn();
		f.session.recordPythonResult("print('legacy')", shellResult("python legacy output"), { onPersisted: persisted });
		// There is no background commit to wait for: the callback follows the
		// in-memory append and a throw stays inline instead of becoming a background failure.
		expect(persisted).toHaveBeenCalledTimes(1);
		expect(() =>
			f.session.recordPythonResult("print('legacy-throw')", shellResult("python legacy throw"), {
				onPersisted: () => {
					throw new Error("legacy callback exploded");
				},
			}),
		).toThrow("legacy callback exploded");
	});

	it("withholds Python onPersisted when the append throws", async () => {
		const f = await fixture();
		const append = f.manager.appendMessage.bind(f.manager);
		vi.spyOn(f.manager, "appendMessage").mockImplementation(message => {
			if (message.role === "pythonExecution") throw new Error("append refused");
			return append(message);
		});
		const persisted = vi.fn();
		expect(() =>
			f.session.recordPythonResult("print('refused')", shellResult("python refused output"), {
				onPersisted: persisted,
			}),
		).toThrow("append refused");
		expect(persisted).not.toHaveBeenCalled();
	});

	it("reserves the queued continuation before a throwing Python callback", async () => {
		const f = await fixture();
		// Queue directly on the agent: the session's own follow-up path would schedule
		// delivery itself and hide whether this callback path reserved the continuation.
		f.session.agent.followUp(user("queued legacy follow-up"));
		const continueQueued = vi.spyOn(f.session.agent, "continueQueuedMessages").mockImplementation(async options => {
			options?.onRunAccepted?.(undefined as never, { consumedQueuedMessages: [] });
			f.session.agent.clearFollowUpQueue();
		});
		const continueAll = vi.spyOn(f.session.agent, "continue").mockResolvedValue(undefined);
		let callbackSaw: { appended: boolean; hasPostPromptWork: boolean } | undefined;
		const sentinel = new Error("legacy queued callback exploded");
		let thrown: unknown;
		try {
			f.session.recordPythonResult("print('legacy-queued-throw')", shellResult("python legacy queued throw"), {
				onPersisted: () => {
					// Record instead of asserting: an assertion throw here would replace the sentinel
					// whose exact identity the append/callback boundary must preserve.
					callbackSaw = {
						appended: f.manager
							.getEntries()
							.some(
								entry =>
									entry.type === "message" &&
									entry.message.role === "pythonExecution" &&
									entry.message.code === "print('legacy-queued-throw')",
							),
						hasPostPromptWork: f.session.hasPostPromptWork,
					};
					throw sentinel;
				},
			});
		} catch (error) {
			thrown = error;
		}
		// Ordering contract: append -> continuation reservation -> callback with the
		// same inline throw, so the queued delivery survives the callback failure.
		expect(thrown).toBe(sentinel);
		expect(callbackSaw).toEqual({ appended: true, hasPostPromptWork: true });
		expect(continueQueued).not.toHaveBeenCalled();
		expect(continueAll).not.toHaveBeenCalled();

		await f.session.waitForIdle();
		expect(continueQueued).toHaveBeenCalledTimes(1);
		expect(continueAll).not.toHaveBeenCalled();
	});
});
