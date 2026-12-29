import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as native from "@gajae-code/natives";
import { Settings } from "../../src/config/settings";
import { initializeLocalRoot } from "../../src/internal-urls/local-protocol";
import { captureManagedFileNoFollow } from "../../src/sdk/session-readonly/inspection";
import { AgentSession } from "../../src/session/agent-session";
import {
	exactReplaceTransientRetryLimitForTests,
	ManagedReplaceError,
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
	replaceManagedFileSync,
	withExactReplaceTransientRetryLimit,
} from "../../src/session/internal/managed-session-storage";
import { isPathFreeSharingViolationRefusal } from "../../src/session/passing-refusal";
import { SessionManager } from "../../src/session/session-manager";
import {
	retryTranscriptAppendAfterSharingViolation,
	TRANSCRIPT_APPEND_LOCK_RETRY_DELAYS_MS,
} from "../../src/session/transcript-append-lock-retry";
import { makeAssistantMessage } from "../session-manager/helpers";

const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
});

function sharingViolation(): ManagedReplaceError {
	return new ManagedReplaceError({ ok: false, code: "sharing_violation" }, "receipt", "replacement");
}

async function appendWithTranscriptLockRetry(
	manager: SessionManager,
	message: Parameters<SessionManager["appendMessage"]>[0],
	options?: Parameters<SessionManager["appendMessage"]>[1],
): Promise<string> {
	try {
		return manager.appendMessage(message, options);
	} catch (error) {
		return manager.retryAppendMessageAfterTranscriptLock(message, options, error);
	}
}

async function makeManager(): Promise<{ manager: SessionManager; file: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-transcript-lock-retry-"));
	roots.push(root);
	const cwd = path.join(root, "work");
	await fs.mkdir(cwd);
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
	manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing transcript");
	return { manager, file };
}

describe("transcript append lock retry helper", () => {
	it("classifies only path-free replacement sharing violations", () => {
		expect(isPathFreeSharingViolationRefusal(sharingViolation())).toBe(true);
		expect(
			isPathFreeSharingViolationRefusal(
				new ManagedReplaceError({ ok: false, code: "destination_busy" }, "receipt", "replacement"),
			),
		).toBe(false);
		expect(
			isPathFreeSharingViolationRefusal(
				new ManagedReplaceError({ ok: false, code: "sharing_violation" }, "receipt", "receipt_cleanup"),
			),
		).toBe(false);
		for (const field of [
			"detachedPath",
			"retainedSuccessorPath",
			"retainedPlaceholderPath",
			"retainedUnknownPath",
		] as const) {
			expect(
				isPathFreeSharingViolationRefusal(
					new ManagedReplaceError(
						{ ok: false, code: "sharing_violation", [field]: "/tmp/leftover" },
						"receipt",
						"replacement",
					),
				),
			).toBe(false);
		}
		// A pure re-raise is the refusal; a wrapper with its own failure is not.
		const refusal = sharingViolation();
		expect(isPathFreeSharingViolationRefusal(new Error(refusal.message, { cause: refusal }))).toBe(true);
		expect(isPathFreeSharingViolationRefusal(new Error("rollback failed", { cause: refusal }))).toBe(false);
	});

	it("retries on the bounded delay schedule and stops once an attempt succeeds", async () => {
		const sleeps: number[] = [];
		let attempts = 0;
		const result = await retryTranscriptAppendAfterSharingViolation(
			sharingViolation(),
			() => {
				attempts++;
				if (attempts <= 1) throw sharingViolation();
				return "appended";
			},
			() => true,
			{
				sleep: async delayMs => {
					sleeps.push(delayMs);
				},
			},
		);
		expect(result).toBe("appended");
		expect(attempts).toBe(2);
		expect(sleeps).toEqual([250, 750]);
	});

	it("still fails when the lock outlasts every retry", async () => {
		const refusal = sharingViolation();
		const sleeps: number[] = [];
		let attempts = 0;
		let thrown: unknown;
		try {
			await retryTranscriptAppendAfterSharingViolation(
				refusal,
				() => {
					attempts++;
					throw refusal;
				},
				() => true,
				{
					sleep: async delayMs => {
						sleeps.push(delayMs);
					},
				},
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(refusal);
		expect(attempts).toBe(3);
		expect(sleeps).toEqual([...TRANSCRIPT_APPEND_LOCK_RETRY_DELAYS_MS]);
	});

	it("stops with the original refusal when another writer changes the transcript", async () => {
		const refusal = sharingViolation();
		const sleeps: number[] = [];
		let attempts = 0;
		let checks = 0;
		let thrown: unknown;
		try {
			await retryTranscriptAppendAfterSharingViolation(
				refusal,
				() => {
					attempts++;
					throw refusal;
				},
				() => checks++ === 0, // identical before the wait, changed by the time it returns
				{
					sleep: async delayMs => {
						sleeps.push(delayMs);
					},
				},
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(refusal);
		expect(attempts).toBe(0);
		expect(sleeps).toEqual([250]);
	});

	it("propagates non-matching refusals unchanged without waiting", async () => {
		const refusal = new ManagedReplaceError({ ok: false, code: "destination_busy" }, "receipt", "replacement");
		const sleeps: number[] = [];
		let attempts = 0;
		let thrown: unknown;
		try {
			await retryTranscriptAppendAfterSharingViolation(
				refusal,
				() => {
					attempts++;
					throw refusal;
				},
				() => true,
				{
					sleep: async delayMs => {
						sleeps.push(delayMs);
					},
				},
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(refusal);
		expect(attempts).toBe(0);
		expect(sleeps).toEqual([]);
	});

	it("passes a bounded transient retry limit only inside the synchronous context and restores it", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-lock-retry-limit-"));
		roots.push(root);
		await fs.chmod(root, 0o700);
		const managedRoot = managedDirectoryRoot(root);
		const store = new ManagedSessionDescendantStore(managedRoot, root);
		const transcript = path.join(root, "transcript.jsonl");
		store.publishNoReplaceSync(
			"transcript.jsonl",
			Buffer.from(`${JSON.stringify({ type: "session", id: "seed" })}\n`),
		);
		const original = native.exactReplacePath;
		const observedLimits: Array<number | null | undefined> = [];
		vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to, retryLimit) => {
			observedLimits.push(retryLimit);
			return original(source, target, from, to);
		});
		try {
			expect(exactReplaceTransientRetryLimitForTests()).toBeUndefined();
			withExactReplaceTransientRetryLimit(0, () => {
				expect(exactReplaceTransientRetryLimitForTests()).toBe(0);
				const expected = captureManagedFileNoFollow(transcript).identity;
				replaceManagedFileSync(
					transcript,
					Buffer.from(`${JSON.stringify({ type: "session", id: "bounded" })}\n`),
					managedRoot,
					"default",
					undefined,
					expected,
				);
			});
			expect(exactReplaceTransientRetryLimitForTests()).toBeUndefined();
			const expected = captureManagedFileNoFollow(transcript).identity;
			replaceManagedFileSync(
				transcript,
				Buffer.from(`${JSON.stringify({ type: "session", id: "default" })}\n`),
				managedRoot,
				"default",
				undefined,
				expected,
			);
			expect(observedLimits).toEqual([0, undefined]);
			expect(() =>
				withExactReplaceTransientRetryLimit(0, () => {
					throw new Error("boom");
				}),
			).toThrow("boom");
			expect(exactReplaceTransientRetryLimitForTests()).toBeUndefined();
		} finally {
			store.close();
		}
	});
});

describe("session manager transcript lock recovery", () => {
	it("retries once, forwards thinkingPrefixProvenance, and writes the message exactly once", async () => {
		const { manager, file } = await makeManager();
		try {
			const before = (await Bun.file(file).text()).trimEnd().split("\n");
			const original = ManagedSessionDescendantStore.prototype.appendExpectedIdentitySync;
			let attempts = 0;
			const observedRetryLimits: Array<number | undefined> = [];
			const spy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
				.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath, bytes, expected, mode) {
					observedRetryLimits.push(exactReplaceTransientRetryLimitForTests());
					attempts++;
					if (attempts === 1) throw sharingViolation();
					return original.call(this, relativePath, bytes, expected, mode);
				});
			const marker = "RETRY-MARKER-OPTIONS";
			const message = {
				...makeAssistantMessage(),
				content: [{ type: "text" as const, text: marker }],
			};

			const entryId = await appendWithTranscriptLockRetry(manager, message, {
				thinkingPrefixProvenance: "durable-v1",
			});

			const after = (await Bun.file(file).text()).trimEnd().split("\n");
			expect(after).toHaveLength(before.length + 1);
			const saved = after.at(-1);
			if (!saved) throw new Error("Missing appended line");
			const entry = JSON.parse(saved) as {
				type: string;
				id: string;
				thinkingPrefixProvenance?: string;
				message?: { content?: Array<{ text?: string }> };
			};
			expect(entry.id).toBe(entryId);
			expect(entry.type).toBe("message");
			expect(entry.thinkingPrefixProvenance).toBe("durable-v1");
			expect(entry.message?.content?.[0]?.text).toBe(marker);
			expect(after.join("\n").split(marker)).toHaveLength(2);
			expect(attempts).toBe(2);
			expect(observedRetryLimits).toEqual([undefined, 0]);
			expect(
				spy.mock.calls.filter(([, bytes]) => Buffer.from(bytes).toString("utf8").includes(marker)),
			).toHaveLength(2);
		} finally {
			await manager.closeStrict();
		}
	});

	it("stops retrying when another writer changes the transcript", async () => {
		const { manager, file } = await makeManager();
		try {
			await fs.appendFile(
				file,
				`${JSON.stringify({ type: "custom", id: "foreign", parentId: null, timestamp: new Date().toISOString(), customType: "foreign" })}\n`,
			);
			const refusal = sharingViolation();
			const spy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
				.mockImplementationOnce(() => {
					throw refusal;
				});
			const marker = "MUST-NOT-OVERWRITE";
			const message = {
				...makeAssistantMessage(),
				content: [{ type: "text" as const, text: marker }],
			};
			let thrown: unknown;
			try {
				await appendWithTranscriptLockRetry(manager, message);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBe(refusal);
			expect(spy).toHaveBeenCalledTimes(1);
			const saved = await Bun.file(file).text();
			expect(saved).toContain('"id":"foreign"');
			expect(saved).not.toContain(marker);
		} finally {
			await manager.closeStrict();
		}
	});

	it("stops retrying after a same-size transcript content change", async () => {
		const { manager, file } = await makeManager();
		try {
			const original = await fs.readFile(file, "utf8");
			const changed = original.replace("seed", "SEND");
			expect(changed).not.toBe(original);
			expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
			await fs.writeFile(file, changed);
			const refusal = sharingViolation();
			const spy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
				.mockImplementationOnce(() => {
					throw refusal;
				});
			const marker = "HASH-MUST-MATCH";
			const message = {
				...makeAssistantMessage(),
				content: [{ type: "text" as const, text: marker }],
			};
			let thrown: unknown;
			try {
				await appendWithTranscriptLockRetry(manager, message);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBe(refusal);
			expect(spy).toHaveBeenCalledTimes(1);
			const saved = await fs.readFile(file, "utf8");
			expect(saved).toBe(changed);
			expect(saved).not.toContain(marker);
		} finally {
			await manager.closeStrict();
		}
	});

	it("propagates another replacement refusal unchanged", async () => {
		const { manager } = await makeManager();
		try {
			const refusal = new ManagedReplaceError({ ok: false, code: "destination_busy" }, "receipt", "replacement");
			const spy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
				.mockImplementationOnce(() => {
					throw refusal;
				});
			let thrown: unknown;
			try {
				await appendWithTranscriptLockRetry(manager, makeAssistantMessage());
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBe(refusal);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			await manager.closeStrict();
		}
	});
});

describe("transcript append lock recovery", () => {
	it("keeps the assistant reply when a sharing violation clears after the native retry", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-lock-repro-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
		manager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		await initializeLocalRoot({
			getArtifactsDir: () => manager.getArtifactsDir(),
			isManagedDestination: () => manager.isManagedDestination(),
			getManagedLegacyLocalMigrationSource: () => manager.getManagedLegacyLocalMigrationSource(),
			getSessionId: () => manager.getSessionId(),
		});

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const reply = {
			...makeAssistantMessage(),
			model: model.id,
			content: [{ type: "text" as const, text: "REPLY-MARKER" }],
		};
		const started = Promise.withResolvers<void>();
		const stream = new AssistantMessageEventStream();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["test"], tools: [], messages: [] },
			streamFn: () => {
				queueMicrotask(() => {
					stream.push({ type: "start", partial: reply });
					started.resolve();
				});
				return stream;
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
		});

		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedIdentitySync;
		let failedReplyAppend = false;
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
			.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath, bytes, expected, mode) {
				if (!failedReplyAppend && Buffer.from(bytes).toString("utf8").includes("REPLY-MARKER")) {
					failedReplyAppend = true;
					throw sharingViolation();
				}
				return originalAppend.call(this, relativePath, bytes, expected, mode);
			});

		try {
			const prompt = session.prompt("question");
			await started.promise;
			stream.push({ type: "done", reason: "stop", message: reply });
			await prompt;
			await session.awaitSessionSettlement();

			const last = agent.state.messages.at(-1);
			const saved = await Bun.file(file).text();
			expect(saved.split("REPLY-MARKER")).toHaveLength(2);
			expect({
				stopReason: last?.role === "assistant" ? last.stopReason : undefined,
				saved: saved.includes("REPLY-MARKER"),
			}).toEqual({ stopReason: "stop", saved: true });
			expect(failedReplyAppend).toBe(true);
			expect(
				appendSpy.mock.calls.filter(([, bytes]) => Buffer.from(bytes).toString("utf8").includes("REPLY-MARKER")),
			).toHaveLength(2);
		} finally {
			await session.dispose();
		}
	}, 60_000);
});
