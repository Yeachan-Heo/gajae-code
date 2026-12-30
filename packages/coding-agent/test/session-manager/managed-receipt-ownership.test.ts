import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import * as replay from "../../src/sdk/session-readonly/scope";
import {
	CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
	type ListedManagedCandidate,
	listManagedCandidates,
	type ManagedScope,
	ManagedSessionScopeTestHooks,
	resolveManagedScope,
} from "../../src/sdk/session-readonly/scope";
import {
	deleteManagedSessionCandidate,
	reconcileManagedTombstones,
} from "../../src/session/internal/managed-session-scope";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";
import { SessionManager } from "../../src/session/session-manager";
import { makeAssistantMessage } from "./helpers";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function scenario(phase: "pending" | "replacement" | "cleanup"): Promise<void> {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "receipt-interleaving-"));
	roots.push(root);
	const cwd = path.join(root, "work");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(cwd);
	fs.mkdirSync(agentDir);
	const destination = SessionManager.managedDestination(cwd, agentDir);
	if (destination.kind !== "managed") throw new Error("Expected managed destination");
	const manager = SessionManager.create(cwd, destination);
	manager.appendMessage({ role: "user", content: "x".repeat(430_000), timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
	manager.setSessionMemoryMode("auto");
	manager.appendModeChange("goal", {
		goal: {
			id: "goal-fixture",
			objective: "Verify publication interleaving",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		},
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "goal-fixture",
		toolName: "goal",
		content: [{ type: "text", text: "created" }],
		isError: false,
		timestamp: Date.now(),
	});
	await manager.flush();
	const transcript = manager.getSessionFile()!;
	const priorBytes = fs.readFileSync(transcript);
	const identity = manager.captureState().managedPersistExpectedIdentity;
	expect(String(identity!.ino)).toBe(String(fs.statSync(transcript).ino));
	const peerDirectory = destination.directory;
	const peer = new ManagedSessionDescendantStore(managedDirectoryRoot(peerDirectory), peerDirectory);
	const originalRename = native.renameNoReplacePath;
	const originalReplace = native.exactReplacePath;
	const originalUnlink = native.exactUnlink;
	let interleavings = 0;
	let sourceSurvivedPeer = false;
	let receiptPath: string | undefined;
	const interleave = () => {
		if (interleavings > 0) return;
		interleavings++;
		if (!receiptPath) throw new Error("Expected live receipt");
		const before = fs.readFileSync(receiptPath);
		const beforeInode = fs.statSync(receiptPath).ino;
		peer.ensureDirectory("peer-output");
		sourceSurvivedPeer = fs.existsSync(receiptPath);
		expect(fs.statSync(receiptPath).ino).toBe(beforeInode);
		expect(fs.readFileSync(receiptPath).equals(before)).toBe(true);
	};
	vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, target) => {
		if (
			path.basename(source).startsWith(".gjc-replace-receipt-pending-") &&
			path.basename(target).startsWith(".gjc-replace-cleanup-")
		) {
			receiptPath = source;
			if (phase === "pending") interleave();
			const renamed = originalRename(source, target);
			receiptPath = target;
			return renamed;
		}
		return originalRename(source, target);
	});
	vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) => {
		if (target === transcript && phase === "replacement") interleave();
		return originalReplace(source, target, from, to);
	});
	vi.spyOn(native, "exactUnlink").mockImplementation((target, expected) => {
		if (target === receiptPath && phase === "cleanup") interleave();
		return originalUnlink(target, expected);
	});
	let observedError: unknown;
	try {
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
	} catch (error) {
		observedError = error;
	} finally {
		vi.restoreAllMocks();
	}
	expect(interleavings).toBe(1);
	expect(observedError).toBeUndefined();
	expect(sourceSurvivedPeer).toBe(true);
	expect(fs.statSync(transcript).size).toBeGreaterThan(priorBytes.byteLength);
	expect(String(manager.captureState().managedPersistExpectedIdentity!.ino)).toBe(String(fs.statSync(transcript).ino));
	await manager.close().catch(() => {});
	peer.close();
}

// Linux retained-authority appends do not enter this replacement-receipt path.
describe.skipIf(process.platform === "linux")("installed-native receipt publication interleaving", () => {
	for (const phase of ["pending", "replacement", "cleanup"] as const)
		it(`preserves the active writer's receipt at ${phase}`, async () => {
			await scenario(phase);
		});
});

async function managedDeletionFixture() {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "managed-completion-resume-"));
	roots.push(root);
	const cwd = path.join(root, "work");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(cwd);
	fs.mkdirSync(agentDir);
	const destination = SessionManager.managedDestination(cwd, agentDir);
	if (destination.kind !== "managed") throw new Error("Expected managed destination");
	const manager = SessionManager.create(cwd, destination);
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	const transcript = manager.getSessionFile();
	if (!transcript) throw new Error("Expected managed session transcript");
	await manager.close();
	const artifacts = transcript.slice(0, -6);
	fs.mkdirSync(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "artifact.txt"), "artifact payload");
	const sessionsRoot = path.join(agentDir, "sessions");
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	const listed = listManagedCandidates(resolved.scope);
	if (listed.kind !== "complete") throw new Error(listed.message);
	const candidate = listed.owned.find(entry => entry.path === transcript) ?? listed.owned[0];
	if (!candidate) throw new Error("Missing managed candidate");
	return { cwd, agentDir, sessionsRoot, scope: resolved.scope, transcript, candidate };
}

async function interruptAfterArtifactsRemovedReceipt(fixture: {
	scope: ManagedScope;
	candidate: ListedManagedCandidate;
	transcript: string;
}): Promise<string> {
	const artifacts = fixture.transcript.slice(0, -6);
	const unlink = native.exactUnlink;
	let detachedPath: string | undefined;
	const detach = vi.spyOn(native, "exactUnlink").mockImplementation((target, expected) => {
		if (target !== artifacts || !expected.directory) return unlink(target, expected);
		if (!expected.quarantineName) throw new Error("Missing artifact quarantine name");
		detachedPath = path.join(path.dirname(target), expected.quarantineName);
		fs.renameSync(target, detachedPath);
		return { ok: true, detachedPath };
	});
	const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
		if (pathname !== detachedPath) throw new Error("Unexpected removal target");
		fs.rmSync(pathname, { recursive: true });
		return { ok: true };
	});
	let interrupted = false;
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
		if (event.flow === "direct" && event.stage === "transcript-after-artifacts-removed") {
			interrupted = true;
			throw new Error("interrupt_after_artifacts_removed_receipt");
		}
	};
	try {
		await expect(deleteManagedSessionCandidate(fixture.scope, fixture.candidate)).resolves.toMatchObject({
			kind: "error",
			message: "interrupt_after_artifacts_removed_receipt",
		});
	} finally {
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		remove.mockRestore();
		detach.mockRestore();
	}
	expect(interrupted).toBe(true);
	expect(fs.existsSync(fixture.transcript)).toBe(true);
	expect(fs.existsSync(fixture.transcript.slice(0, -6))).toBe(false);
	const tombstones = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	const receiptName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-artifacts_removed-"));
	if (!receiptName) throw new Error("Missing artifacts_removed receipt");
	const receipt = (await Bun.file(path.join(tombstones, receiptName)).json()) as {
		state?: string;
		retainedArtifactsRoot?: unknown;
	};
	expect(receipt.state).toBe("artifacts_removed");
	expect(receipt.retainedArtifactsRoot).toBeUndefined();
	return tombstones;
}

function scrubArtifactsPayload(root: string): void {
	const pending = [root];
	while (pending.length > 0) {
		const directory = pending.pop();
		if (!directory) continue;
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const pathname = path.join(directory, entry.name);
			if (entry.isDirectory()) pending.push(pathname);
			else if (entry.isFile()) fs.truncateSync(pathname, 0);
		}
	}
}

async function interruptDuringScrubbedRemovingArtifacts(fixture: {
	scope: ManagedScope;
	candidate: ListedManagedCandidate;
	transcript: string;
	cwd: string;
	agentDir: string;
	sessionsRoot: string;
}): Promise<{
	tombstones: string;
	retainedRoot: string;
	pendingNames: string[];
	pendingRecords: Array<Record<string, unknown>>;
	receiptName: string;
	receiptRecord: Record<string, unknown> & {
		attempt: number;
		retainedArtifactsRoot: { path: string };
	};
}> {
	const artifacts = fixture.transcript.slice(0, -6);
	const unlink = native.exactUnlink;
	let detachedPath: string | undefined;
	const detach = vi.spyOn(native, "exactUnlink").mockImplementation((target, expected) => {
		if (target !== artifacts || !expected.directory) return unlink(target, expected);
		if (!expected.quarantineName) throw new Error("Missing artifact quarantine name");
		detachedPath = path.join(path.dirname(target), expected.quarantineName);
		fs.renameSync(target, detachedPath);
		return { ok: true, detachedPath };
	});
	const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
		if (!detachedPath) throw new Error("Unexpected removal target");
		if (pathname !== detachedPath && pathname !== `${detachedPath}.removing`)
			throw new Error("Unexpected removal target");
		const retainedPath = pathname === detachedPath ? `${detachedPath}.removing` : pathname;
		if (pathname === detachedPath) fs.renameSync(pathname, retainedPath);
		scrubArtifactsPayload(retainedPath);
		return { ok: false, code: "cleanup_pending", payloadDurable: true, detachedPath: retainedPath };
	});
	let interrupted = false;
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
		if (event.flow === "direct" && event.stage === "transcript-after-artifacts-removed") {
			interrupted = true;
			throw new Error("interrupt_after_scrubbed_removing_receipt");
		}
	};
	try {
		await expect(deleteManagedSessionCandidate(fixture.scope, fixture.candidate)).resolves.toMatchObject({
			kind: "error",
			message: "interrupt_after_scrubbed_removing_receipt",
		});
	} finally {
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		remove.mockRestore();
		detach.mockRestore();
	}
	expect(interrupted).toBe(true);
	expect(fs.existsSync(fixture.transcript)).toBe(true);
	expect(fs.existsSync(fixture.transcript.slice(0, -6))).toBe(false);
	const tombstones = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	const names = fs.readdirSync(tombstones);
	const pendingNames = names.filter(name => name.includes(".cleanup-pending-"));
	const receiptName = names.find(name => name.includes(".cleanup-artifacts_removed-"));
	if (pendingNames.length === 0 || !receiptName) throw new Error("Missing cleanup receipts");
	const pendingRecords = await Promise.all(
		pendingNames.map(async name => (await Bun.file(path.join(tombstones, name)).json()) as Record<string, unknown>),
	);
	const receiptJson = (await Bun.file(path.join(tombstones, receiptName)).json()) as Record<string, unknown> & {
		attempt: number;
		retainedArtifactsRoot?: { path?: unknown };
	};
	const retainedRootReceipt = receiptJson.retainedArtifactsRoot;
	const retainedPath = retainedRootReceipt?.path;
	if (!retainedRootReceipt || typeof retainedPath !== "string")
		throw new Error("Missing retained artifacts root receipt");
	return {
		tombstones,
		retainedRoot: retainedPath,
		pendingNames,
		pendingRecords,
		receiptName,
		receiptRecord: {
			...receiptJson,
			retainedArtifactsRoot: { ...retainedRootReceipt, path: retainedPath },
		},
	};
}

async function interruptAfterScrubbedRemovingArtifacts(
	fixture: {
		scope: ManagedScope;
		candidate: ListedManagedCandidate;
		transcript: string;
		cwd: string;
		agentDir: string;
		sessionsRoot: string;
	},
	retainedPathForRetry?: (plannedRetainedRoot: string) => string,
): Promise<{ tombstones: string; retainedRoot: string }> {
	const state = await interruptDuringScrubbedRemovingArtifacts(fixture);
	const pending = state.pendingRecords.find(record => record.attempt === 1) as
		| { plannedArtifactsPath: string; plannedTranscriptPath: string }
		| undefined;
	if (!pending) throw new Error("Missing original pending receipt");
	const plannedRetainedRoot = state.retainedRoot;
	expect(plannedRetainedRoot).toBe(`${pending.plannedArtifactsPath}.removing`);
	expect(fs.existsSync(plannedRetainedRoot)).toBe(true);
	const retainedSnapshot = native.snapshotDirectoryTree(plannedRetainedRoot);
	if (!retainedSnapshot.ok || !retainedSnapshot.snapshot)
		throw new Error("Expected retained scrubbed root tree snapshot");
	const emptySha256 = createHash("sha256").update("").digest("hex");
	expect(
		retainedSnapshot.snapshot.entries.every(
			entry =>
				entry.kind === "directory" || (entry.kind === "file" && entry.size === "0" && entry.sha256 === emptySha256),
		),
	).toBe(true);
	const retainedRoot = retainedPathForRetry?.(plannedRetainedRoot) ?? plannedRetainedRoot;
	if (retainedRoot !== plannedRetainedRoot) fs.renameSync(plannedRetainedRoot, retainedRoot);
	const resumedReceipt = {
		...state.receiptRecord,
		attempt: 1,
		plannedArtifactsPath: pending.plannedArtifactsPath,
		plannedTranscriptPath: pending.plannedTranscriptPath,
		detachedArtifactsPath: retainedRoot,
		retainedArtifactsRoot: { ...state.receiptRecord.retainedArtifactsRoot, path: retainedRoot },
	};
	const resumedReceiptName = state.receiptName.replace(`-${state.receiptRecord.attempt}.json`, "-1.json");
	fs.unlinkSync(path.join(state.tombstones, state.receiptName));
	await Bun.write(path.join(state.tombstones, resumedReceiptName), JSON.stringify(resumedReceipt));
	for (const name of state.pendingNames) fs.unlinkSync(path.join(state.tombstones, name));
	return { tombstones: state.tombstones, retainedRoot };
}

function scrubRetainedArtifactFiles(directory: string): void {
	for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
		const child = path.join(directory, entry.name);
		if (entry.isDirectory()) scrubRetainedArtifactFiles(child);
		else if (entry.isFile()) fs.truncateSync(child, 0);
		else throw new Error(`Unexpected retained artifact entry: ${child}`);
	}
}

function mockRetainedDirectoryRemoval() {
	return vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
		const retainedRoot = pathname.endsWith(".removing") ? pathname : `${pathname}.removing`;
		if (retainedRoot !== pathname) fs.renameSync(pathname, retainedRoot);
		scrubRetainedArtifactFiles(retainedRoot);
		return { ok: false, code: "cleanup_pending", payloadDurable: true, detachedPath: retainedRoot };
	});
}

describe("managed artifact completion receipt resume", () => {
	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`resumes transcript deletion via ${resumeFlow} after a durable completion receipt without a retained root`, async () => {
			const fixture = await managedDeletionFixture();
			const tombstones = await interruptAfterArtifactsRemovedReceipt(fixture);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			if (resumeFlow === "public API retry") {
				const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
				expect(["deleted", "already_deleted"]).toContain(result.kind);
			} else {
				const restarted = resolveManagedScope({
					cwd: fixture.cwd,
					agentDir: fixture.agentDir,
					sessionsRoot: fixture.sessionsRoot,
				});
				if (restarted.kind !== "resolved") throw new Error(restarted.message);
				await reconcileManagedTombstones(restarted.scope);
			}
			expect(fs.existsSync(fixture.transcript)).toBe(false);
			expect(fs.existsSync(fixture.transcript.slice(0, -6))).toBe(false);
			expect(fs.readdirSync(tombstones).some(name => name.includes(".cleanup-completed-"))).toBe(true);
		});
	}

	it("resumes transcript deletion from a receipt-bound scrubbed removing root without pending receipts", async () => {
		const fixture = await managedDeletionFixture();
		const { tombstones } = await interruptAfterScrubbedRemovingArtifacts(fixture);
		expect(fs.existsSync(fixture.transcript)).toBe(true);
		const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
		expect(["deleted", "already_deleted"]).toContain(result.kind);
		expect(fs.existsSync(fixture.transcript)).toBe(false);
		expect(fs.readdirSync(tombstones).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	});

	it("resumes transcript deletion from a legacy signed-device artifacts_removed receipt with an unchanged retained root", async () => {
		const fixture = await managedDeletionFixture();
		const { tombstones, retainedRoot } = await interruptAfterScrubbedRemovingArtifacts(fixture);
		const receiptName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-artifacts_removed-"));
		if (!receiptName) throw new Error("Missing artifacts_removed receipt");
		const receiptPath = path.join(tombstones, receiptName);
		const receipt = (await Bun.file(receiptPath).json()) as {
			retainedArtifactsRoot?: { identity?: { dev?: string } };
		};
		if (!receipt.retainedArtifactsRoot?.identity) throw new Error("Missing retained artifacts root identity");
		// Legacy receipts could persist a signed device string (for example Windows sign-extended
		// `stat.dev`); replay must canonicalize both encodings when no serial rebinding occurred.
		receipt.retainedArtifactsRoot.identity.dev = "-1";
		await Bun.write(receiptPath, JSON.stringify(receipt));
		const rawLstat = fs.lstatSync.bind(fs);
		const signedStat = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n });
		const resolvedRetainedRoot = path.resolve(retainedRoot);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && path.resolve(String(target)) === resolvedRetainedRoot
				? signedStat(stat)
				: stat;
		}) as typeof fs.lstatSync);
		try {
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
			if (result.kind === "error") throw new Error(JSON.stringify(result));
			expect(["deleted", "already_deleted"]).toContain(result.kind);
		} finally {
			lstat.mockRestore();
		}
		expect(fs.existsSync(fixture.transcript)).toBe(false);
		expect(fs.readdirSync(tombstones).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	});

	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`resumes transcript deletion via ${resumeFlow} after the receipt-bound scrubbed removing root is removed before replay`, async () => {
			const fixture = await managedDeletionFixture();
			const { tombstones, retainedRoot } = await interruptAfterScrubbedRemovingArtifacts(fixture);
			fs.rmSync(retainedRoot, { recursive: true, force: true });
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.existsSync(retainedRoot)).toBe(false);
			if (resumeFlow === "public API retry") {
				const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
				expect(["deleted", "already_deleted"]).toContain(result.kind);
			} else {
				const restarted = resolveManagedScope({
					cwd: fixture.cwd,
					agentDir: fixture.agentDir,
					sessionsRoot: fixture.sessionsRoot,
				});
				if (restarted.kind !== "resolved") throw new Error(restarted.message);
				await reconcileManagedTombstones(restarted.scope);
			}
			expect(fs.existsSync(fixture.transcript)).toBe(false);
			expect(fs.existsSync(fixture.transcript.slice(0, -6))).toBe(false);
			expect(fs.readdirSync(tombstones).some(name => name.includes(".cleanup-completed-"))).toBe(true);
		});
	}

	it.each([
		"removed root",
		"detached transcript",
	] as const)("publishes completion after a second interruption with %s", async scenario => {
		const fixture = await managedDeletionFixture();
		let tombstones: string;
		if (scenario === "detached transcript") {
			tombstones = await interruptAfterArtifactsRemovedReceipt(fixture);
			const pending = fs.readdirSync(tombstones).find(name => name.endsWith(".cleanup-pending-1.json"));
			if (!pending) throw new Error("Missing original pending receipt");
			const plan = await Bun.file(path.join(tombstones, pending)).json();
			fs.renameSync(fixture.transcript, plan.plannedTranscriptPath);
		} else {
			const interrupted = await interruptAfterScrubbedRemovingArtifacts(fixture);
			tombstones = interrupted.tombstones;
			fs.rmSync(interrupted.retainedRoot, { recursive: true, force: true });
		}
		const originalRenameAsync = native.renameNoReplacePathAsync;
		let interrupted = false;
		const rename = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (source, target) => {
			if (path.basename(target).includes(".cleanup-completed-")) {
				interrupted = true;
				throw new Error("interrupt_before_cleanup_completed");
			}
			return originalRenameAsync(source, target);
		});
		try {
			if (scenario === "detached transcript") {
				await expect(reconcileManagedTombstones(fixture.scope)).rejects.toThrow(
					"interrupt_before_cleanup_completed",
				);
			} else {
				const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
				expect(result.kind).toBe("error");
			}
		} finally {
			rename.mockRestore();
		}
		expect(interrupted).toBe(true);
		expect(fs.existsSync(fixture.transcript)).toBe(false);
		expect(
			fs.readdirSync(tombstones).some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
		).toBe(false);
		const restarted = resolveManagedScope({
			cwd: fixture.cwd,
			agentDir: fixture.agentDir,
			sessionsRoot: fixture.sessionsRoot,
		});
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		await reconcileManagedTombstones(restarted.scope);
		expect(fs.existsSync(fixture.transcript)).toBe(false);
		expect(
			fs.readdirSync(tombstones).some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
		).toBe(true);
	});

	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`rejects a late replacement at a historical retained root via ${resumeFlow} before transcript deletion`, async () => {
			const fixture = await managedDeletionFixture();
			const { tombstones, retainedRoot } = await interruptAfterScrubbedRemovingArtifacts(fixture, root =>
				root.replace(/\.removing$/, "-historical.removing"),
			);
			expect(retainedRoot.endsWith("-historical.removing")).toBe(true);
			// Keep the old inode allocated outside the managed tree until the replacement is checked.
			// Removing it first can recycle its identity and exercise the payload guard instead.
			fs.renameSync(retainedRoot, path.join(fixture.cwd, "displaced-root"));
			expect(fs.existsSync(retainedRoot)).toBe(false);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			let replaced = false;
			const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (replaced || event.stage !== "initial") return;
				replaced = true;
				fs.mkdirSync(retainedRoot, { recursive: true });
				fs.writeFileSync(path.join(retainedRoot, "late.txt"), "late payload");
			};
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result.kind).toBe("error");
				} else {
					const restarted = resolveManagedScope({
						cwd: fixture.cwd,
						agentDir: fixture.agentDir,
						sessionsRoot: fixture.sessionsRoot,
					});
					if (restarted.kind !== "resolved") throw new Error(restarted.message);
					await expect(reconcileManagedTombstones(restarted.scope)).rejects.toThrow(
						"Retained artifact root identity changed before transcript cleanup",
					);
				}
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
			}
			expect(replaced).toBe(true);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.readFileSync(path.join(retainedRoot, "late.txt"), "utf8")).toBe("late payload");
			expect(
				fs.readdirSync(tombstones).some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
			).toBe(false);
		});
	}

	it("rejects a reoccupied historical artifact plan alias after retry rotation", async () => {
		const fixture = await managedDeletionFixture();
		const remove = mockRetainedDirectoryRemoval();
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "transcript-after-artifacts-removed")
				throw new Error("interrupt_after_rotated_artifact_plan");
		};
		try {
			await expect(deleteManagedSessionCandidate(fixture.scope, fixture.candidate)).resolves.toMatchObject({
				kind: "error",
				message: "interrupt_after_rotated_artifact_plan",
			});
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			remove.mockRestore();
		}
		const tombstones = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const names = fs.readdirSync(tombstones);
		const pendingName = names.find(name => name.includes(".cleanup-pending-1.json"));
		if (!pendingName) throw new Error("Missing first cleanup plan");
		const pending = (await Bun.file(path.join(tombstones, pendingName)).json()) as { plannedArtifactsPath: string };
		expect(names.some(name => name.includes(".cleanup-pending-") && !name.includes("-1.json"))).toBe(true);
		const historicalArtifactsPath = pending.plannedArtifactsPath;
		fs.rmSync(`${historicalArtifactsPath}.removing`, { recursive: true, force: true });
		let reoccupied = false;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.stage !== "initial" || reoccupied) return;
			reoccupied = true;
			fs.mkdirSync(historicalArtifactsPath, { recursive: true });
			fs.writeFileSync(path.join(historicalArtifactsPath, "late.txt"), "late payload");
		};
		try {
			const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
			expect(result.kind).toBe("error");
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(reoccupied).toBe(true);
		expect(fs.existsSync(fixture.transcript)).toBe(true);
		expect(fs.readFileSync(path.join(historicalArtifactsPath, "late.txt"), "utf8")).toBe("late payload");
		expect(
			fs.readdirSync(tombstones).some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
		).toBe(false);
	});

	it("rejects a receipt-bound removing root that still carries payload", async () => {
		const fixture = await managedDeletionFixture();
		const { retainedRoot } = await interruptAfterScrubbedRemovingArtifacts(fixture);
		await Bun.write(path.join(retainedRoot, "artifact.txt"), "payload");
		expect(fs.existsSync(fixture.transcript)).toBe(true);
		const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
		expect(result.kind).toBe("error");
		expect(fs.existsSync(fixture.transcript)).toBe(true);
	});

	it("rejects a replaced receipt-bound removing root before transcript deletion", async () => {
		const fixture = await managedDeletionFixture();
		const { retainedRoot } = await interruptAfterScrubbedRemovingArtifacts(fixture);
		fs.renameSync(retainedRoot, path.join(fixture.cwd, "displaced-root"));
		fs.mkdirSync(retainedRoot, { recursive: true });
		await Bun.write(path.join(retainedRoot, "replacement.txt"), "replacement payload");
		expect(fs.existsSync(fixture.transcript)).toBe(true);
		const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
		expect(result.kind).toBe("error");
		expect(fs.existsSync(fixture.transcript)).toBe(true);
	});

	it("replays ordinary complete removal without a retained removing root", async () => {
		const fixture = await managedDeletionFixture();
		const tombstones = await interruptAfterArtifactsRemovedReceipt(fixture);
		const pendingName = fs.readdirSync(tombstones).find(name => name.endsWith(".cleanup-pending-1.json"));
		const receiptName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-artifacts_removed-"));
		if (!pendingName || !receiptName) throw new Error("Missing cleanup receipts");
		const pending = (await Bun.file(path.join(tombstones, pendingName)).json()) as {
			plannedArtifactsPath: string;
		};
		const receipt = (await Bun.file(path.join(tombstones, receiptName)).json()) as {
			retainedArtifactsRoot?: unknown;
		};
		expect(receipt.retainedArtifactsRoot).toBeUndefined();
		expect(fs.existsSync(pending.plannedArtifactsPath)).toBe(false);
		expect(fs.existsSync(`${pending.plannedArtifactsPath}.removing`)).toBe(false);
		const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
		expect(["deleted", "already_deleted"]).toContain(result.kind);
		expect(fs.existsSync(fixture.transcript)).toBe(false);
		expect(fs.readdirSync(tombstones).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	});

	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`rejects payload at a historical artifact plan alias via ${resumeFlow} before transcript deletion`, async () => {
			const fixture = await managedDeletionFixture();
			const state = await interruptDuringScrubbedRemovingArtifacts(fixture);
			const historicalPlan = state.pendingRecords.find(record => record.attempt === 1) as
				| { plannedArtifactsPath?: unknown }
				| undefined;
			if (!historicalPlan || typeof historicalPlan.plannedArtifactsPath !== "string")
				throw new Error("Missing historical artifact plan");
			const historicalArtifactsPath = historicalPlan.plannedArtifactsPath;
			fs.rmSync(state.retainedRoot, { recursive: true, force: true });
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.existsSync(historicalArtifactsPath)).toBe(false);
			let occupied = false;
			const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (occupied || event.stage !== "initial") return;
				occupied = true;
				fs.mkdirSync(historicalArtifactsPath, { recursive: true });
				fs.writeFileSync(path.join(historicalArtifactsPath, "late.txt"), "late payload");
			};
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result.kind).toBe("error");
				} else {
					const restarted = resolveManagedScope({
						cwd: fixture.cwd,
						agentDir: fixture.agentDir,
						sessionsRoot: fixture.sessionsRoot,
					});
					if (restarted.kind !== "resolved") throw new Error(restarted.message);
					await expect(reconcileManagedTombstones(restarted.scope)).rejects.toThrow(
						"Authorized artifact removal root remains after restart",
					);
				}
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
			}
			expect(occupied).toBe(true);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.readFileSync(path.join(historicalArtifactsPath, "late.txt"), "utf8")).toBe("late payload");
			expect(
				fs
					.readdirSync(state.tombstones)
					.some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
			).toBe(false);
		});
	}

	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`rejects a malformed receipt before reading the next body via ${resumeFlow}`, async () => {
			const fixture = await managedDeletionFixture();
			const state = await interruptDuringScrubbedRemovingArtifacts(fixture);
			const pendingName = state.pendingNames.find(name => name.endsWith(".cleanup-pending-1.json"));
			const nextName = state.pendingNames.find(name => name.endsWith(".cleanup-pending-2.json"));
			if (!pendingName || !nextName) throw new Error("Missing replay receipts");
			const pendingPath = path.join(state.tombstones, pendingName);
			const nextPath = path.join(state.tombstones, nextName);
			const nextSize = 4 * 1024 * 1024 + 64;
			expect(nextSize).toBeGreaterThan(1024 * 1024);
			expect(nextSize).toBeLessThanOrEqual(CLEANUP_RECEIPT_REPLAY_MAX_BYTES);
			const allocations = vi.spyOn(Buffer, "alloc");
			let largeAllocation = false;
			let mutated = false;
			const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (mutated || event.stage !== "initial") return;
				mutated = true;
				fs.writeFileSync(pendingPath, "{}");
				const descriptor = fs.openSync(nextPath, "r+");
				try {
					fs.ftruncateSync(descriptor, nextSize);
				} finally {
					fs.closeSync(descriptor);
				}
			};
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result).toMatchObject({ kind: "error", code: "durability_failed" });
				} else {
					const restarted = resolveManagedScope({
						cwd: fixture.cwd,
						agentDir: fixture.agentDir,
						sessionsRoot: fixture.sessionsRoot,
					});
					if (restarted.kind !== "resolved") throw new Error(restarted.message);
					await expect(reconcileManagedTombstones(restarted.scope)).rejects.toThrow("durability_failed");
				}
				largeAllocation = allocations.mock.calls.some(([size]) => typeof size === "number" && size >= nextSize);
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
				allocations.mockRestore();
			}
			expect(mutated).toBe(true);
			expect(largeAllocation).toBe(false);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.existsSync(pendingPath)).toBe(true);
			expect(fs.existsSync(nextPath)).toBe(true);
			expect(
				fs
					.readdirSync(state.tombstones)
					.some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
			).toBe(false);
		});
	}

	for (const resumeFlow of ["public API retry", "reconcile"] as const) {
		it(`preserves capacity errors on the occupied alias reread via ${resumeFlow}`, async () => {
			const fixture = await managedDeletionFixture();
			const state = await interruptDuringScrubbedRemovingArtifacts(fixture);
			const admit = replay.admitCleanupReceiptReplayRead;
			const receiptSize = fs.statSync(path.join(state.tombstones, state.receiptName)).size;
			const seen = new WeakSet<replay.CleanupReceiptReplayBudget>();
			let reread = false;
			const spy = vi.spyOn(replay, "admitCleanupReceiptReplayRead").mockImplementation((budget, size) => {
				if (size === receiptSize) {
					if (seen.has(budget)) {
						reread = true;
						// Exhaust the cumulative allowance without allocating hundreds of MiB.
						budget.readBytes = Number.MAX_SAFE_INTEGER;
					}
					seen.add(budget);
				}
				admit(budget, size);
			});
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result).toMatchObject({ kind: "error", code: "managed_gc_journal_capacity_exceeded" });
				} else {
					await expect(reconcileManagedTombstones(fixture.scope)).rejects.toThrow(
						"managed_gc_journal_capacity_exceeded",
					);
				}
			} finally {
				spy.mockRestore();
			}
			expect(reread).toBe(true);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			const names = fs.readdirSync(state.tombstones);
			for (const pending of state.pendingNames) expect(names).toContain(pending);
			expect(names.some(name => name.includes(".cleanup-completed-"))).toBe(false);
		});

		it(`bounds the occupied alias verifier receipt read via ${resumeFlow}`, async () => {
			const fixture = await managedDeletionFixture();
			const state = await interruptAfterScrubbedRemovingArtifacts(fixture);
			const receiptName = fs
				.readdirSync(state.tombstones)
				.find(name => name.includes(".cleanup-artifacts_removed-"));
			if (!receiptName) throw new Error("Missing artifacts_removed receipt");
			const receiptPath = path.join(state.tombstones, receiptName);
			const allocations = vi.spyOn(Buffer, "alloc");
			let oversized = false;
			const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (oversized || event.stage !== "initial") return;
				oversized = true;
				const descriptor = fs.openSync(receiptPath, "r+");
				try {
					fs.ftruncateSync(descriptor, CLEANUP_RECEIPT_REPLAY_MAX_BYTES + 1);
				} finally {
					fs.closeSync(descriptor);
				}
			};
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result).toMatchObject({ kind: "error", code: "managed_gc_journal_capacity_exceeded" });
				} else {
					const restarted = resolveManagedScope({
						cwd: fixture.cwd,
						agentDir: fixture.agentDir,
						sessionsRoot: fixture.sessionsRoot,
					});
					if (restarted.kind !== "resolved") throw new Error(restarted.message);
					await expect(reconcileManagedTombstones(restarted.scope)).rejects.toThrow(
						"managed_gc_journal_capacity_exceeded",
					);
				}
				expect(
					allocations.mock.calls.some(
						([size]) => typeof size === "number" && size >= CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
					),
				).toBe(false);
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
				allocations.mockRestore();
			}
			expect(oversized).toBe(true);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			expect(fs.existsSync(state.retainedRoot)).toBe(true);
			expect(fs.statSync(receiptPath).size).toBe(CLEANUP_RECEIPT_REPLAY_MAX_BYTES + 1);
			expect(
				fs
					.readdirSync(state.tombstones)
					.some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
			).toBe(false);
		});

		it(`preserves transcript and cleanup pending receipts when receipt replay exceeds capacity via ${resumeFlow}`, async () => {
			const fixture = await managedDeletionFixture();
			const state = await interruptDuringScrubbedRemovingArtifacts(fixture);
			const receiptMatch = /^(.*\.cleanup-artifacts_removed-)([1-9][0-9]*)(\.json)$/u.exec(state.receiptName);
			if (!receiptMatch) throw new Error("Missing artifacts_removed receipt name");
			const oversizedAttempt = Number(receiptMatch[2]) + 1;
			const oversizedPath = path.join(state.tombstones, `${receiptMatch[1]}${oversizedAttempt}${receiptMatch[3]}`);
			const allocations = vi.spyOn(Buffer, "alloc");
			let oversizedCreated = false;
			let oversizedAllocation = false;
			const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (oversizedCreated || event.stage !== "initial") return;
				oversizedCreated = true;
				const descriptor = fs.openSync(oversizedPath, "wx", 0o600);
				try {
					fs.ftruncateSync(descriptor, CLEANUP_RECEIPT_REPLAY_MAX_BYTES + 1);
				} finally {
					fs.closeSync(descriptor);
				}
			};
			try {
				if (resumeFlow === "public API retry") {
					const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
					expect(result).toMatchObject({
						kind: "error",
						code: "managed_gc_journal_capacity_exceeded",
					});
				} else {
					const restarted = resolveManagedScope({
						cwd: fixture.cwd,
						agentDir: fixture.agentDir,
						sessionsRoot: fixture.sessionsRoot,
					});
					if (restarted.kind !== "resolved") throw new Error(restarted.message);
					await expect(reconcileManagedTombstones(restarted.scope)).rejects.toThrow(
						"managed_gc_journal_capacity_exceeded",
					);
				}
				oversizedAllocation = allocations.mock.calls.some(
					([size]) => typeof size === "number" && size >= CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
				);
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
				allocations.mockRestore();
			}
			expect(oversizedCreated).toBe(true);
			expect(oversizedAllocation).toBe(false);
			expect(fs.existsSync(fixture.transcript)).toBe(true);
			for (const pendingName of state.pendingNames)
				expect(fs.existsSync(path.join(state.tombstones, pendingName))).toBe(true);
			expect(
				fs
					.readdirSync(state.tombstones)
					.some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
			).toBe(false);
		});
	}

	it("bounds current artifacts_removed receipt lookup and preserves capacity errors", async () => {
		const fixture = await managedDeletionFixture();
		const remove = mockRetainedDirectoryRemoval();
		const allocations = vi.spyOn(Buffer, "alloc");
		let grownPath: string | undefined;
		const previousHook = ManagedSessionScopeTestHooks.beforeVerifiedDelete;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (grownPath || event.flow !== "direct" || event.stage !== "transcript-after-artifacts-removed") return;
			const tombstones = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			const receiptName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-artifacts_removed-"));
			if (!receiptName) throw new Error("Missing artifacts_removed receipt");
			grownPath = path.join(tombstones, receiptName);
			const descriptor = fs.openSync(grownPath, "r+");
			try {
				fs.ftruncateSync(descriptor, CLEANUP_RECEIPT_REPLAY_MAX_BYTES + 1);
			} finally {
				fs.closeSync(descriptor);
			}
		};
		try {
			const result = await deleteManagedSessionCandidate(fixture.scope, fixture.candidate);
			expect(result).toMatchObject({ kind: "error", code: "managed_gc_journal_capacity_exceeded" });
			expect(
				allocations.mock.calls.some(
					([size]) => typeof size === "number" && size >= CLEANUP_RECEIPT_REPLAY_MAX_BYTES,
				),
			).toBe(false);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = previousHook;
			allocations.mockRestore();
			remove.mockRestore();
		}
		expect(grownPath).toBeDefined();
		if (!grownPath) throw new Error("Missing grown receipt path");
		expect(fs.existsSync(fixture.transcript)).toBe(true);
		expect(fs.statSync(grownPath).size).toBe(CLEANUP_RECEIPT_REPLAY_MAX_BYTES + 1);
		expect(
			fs
				.readdirSync(path.dirname(grownPath))
				.some(name => name.endsWith(".json") && name.includes(".cleanup-completed-")),
		).toBe(false);
	});
});
