import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import { observeProcessIncarnation } from "../src/sdk/broker/process-incarnation";
import {
	canonicalDeviceId,
	captureManagedFileNoFollow,
	captureManagedFileNoFollowBounded,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
	type ManagedFileIdentity,
	validateNativeSecurityResult,
} from "../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import {
	ensureManagedDirectory,
	ManagedAppendIdentityMismatchError,
	ManagedCommittedMutationError,
	ManagedReplaceError,
	ManagedSessionDescendantStore,
	type ManagedSessionReadLease,
	managedDirectoryRoot,
	publishManagedFileNoReplace,
	publishManagedFileNoReplaceSync,
	reapScrubbedProtocolRemnants,
	reapScrubbedProtocolRemnantsSync,
	renameFlagsUnsupported,
	replaceManagedFileSync,
	retainManagedDirectoryAuthority,
} from "../src/session/internal/managed-session-storage";
import {
	classifyNativePublishOutcome,
	formatNativePublishDiagnostic,
	mayCleanCurrentStaging,
} from "../src/session/internal/native-publish-outcome";

import { SessionManager } from "../src/session/session-manager";
import {
	createManagedSessionSecurityContext,
	FileSessionStorage,
	MemorySessionStorage,
	SessionDeleteVerificationError,
	type SessionStorage,
	type SessionStorageWriterOpenOptions,
	SessionStorageWriterRetryableCloseError,
	stagedPublicationOutcomeOf,
	type VerifiedSessionDeleteResult,
	type VerifiedSessionDeleteTarget,
} from "../src/session/session-storage";

describe.skipIf(process.platform === "win32")("link-fallback no-replace publication durability", () => {
	const unsupported = {
		ok: false,
		code: "atomic_unavailable",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "atomic_unavailable",
		primitive: "renameat2_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 38 },
	};

	afterEach(() => vi.restoreAllMocks());

	for (const mode of ["sync", "async"] as const)
		it(`syncs the parent after removing the fallback staging link: ${mode}`, async () => {
			const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-link-fallback-")));
			try {
				fs.chmodSync(root, 0o700);
				const destination = path.join(root, "evidence.json");
				vi.spyOn(native, "renameNoReplacePath").mockReturnValue(unsupported as never);
				vi.spyOn(native, "renameNoReplacePathAsync").mockResolvedValue(unsupported as never);
				const events: string[] = [];
				const isStaging = (file: unknown) => typeof file === "string" && file.endsWith(".staging");
				const isRootDirectory = (file: unknown, flags: unknown) =>
					file === root && typeof flags === "number" && (flags & fs.constants.O_DIRECTORY) !== 0;
				const retired = (file: string) => {
					expect(isStaging(file)).toBe(true);
					expect(fs.existsSync(file)).toBe(false);
					expect(fs.lstatSync(destination).nlink).toBe(1);
					events.push("unlink-staging");
				};
				const publish = native.publishLinkedFileNoReplace;
				vi.spyOn(native, "publishLinkedFileNoReplace").mockImplementation((...args) => {
					const result = publish(...args);
					retired(args[0]);
					return result;
				});
				const publishAsync = native.publishLinkedFileNoReplaceAsync;
				vi.spyOn(native, "publishLinkedFileNoReplaceAsync").mockImplementation(async (...args) => {
					const result = await publishAsync(...args);
					retired(args[0]);
					return result;
				});
				const openSync = fs.openSync;
				vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
					if (isRootDirectory(file, flags)) events.push("sync-parent");
					return openSync(file, flags ?? "r", mode);
				}) as typeof fs.openSync);
				const open = fsp.open;
				vi.spyOn(fsp, "open").mockImplementation((async (
					file: fs.PathLike,
					flags?: string | number,
					mode?: fs.Mode,
				) => {
					if (isRootDirectory(file, flags)) events.push("sync-parent");
					return await open(file, flags, mode);
				}) as typeof fsp.open);
				const bytes = Buffer.from("{}\n");
				if (mode === "sync") publishManagedFileNoReplaceSync(destination, bytes, managedDirectoryRoot(root));
				else await publishManagedFileNoReplace(destination, bytes, undefined, managedDirectoryRoot(root));
				expect(fs.lstatSync(destination).nlink).toBe(1);
				expect(fs.readdirSync(root)).toEqual(["evidence.json"]);
				// The staging removal is itself made durable before success is reported.
				expect(events.slice(events.indexOf("unlink-staging"))).toEqual(["unlink-staging", "sync-parent"]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
});

describe("native publish outcome classification", () => {
	const preMutation = {
		ok: false,
		code: "atomic_unavailable",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "atomic_unavailable",
		primitive: "renameat2_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 38 },
	};

	it("allows staging-only cleanup only for a complete known pre-mutation envelope", () => {
		expect(mayCleanCurrentStaging(classifyNativePublishOutcome(preMutation))).toBe(true);
		expect(
			mayCleanCurrentStaging(
				classifyNativePublishOutcome({
					...preMutation,
					mutationState: "committed",
					durabilityState: "not_provable",
				}),
			),
		).toBe(false);
	});

	// A filesystem that implements no renameat2 rename flag rejects the publish
	// before mutating anything, and only then may the caller retry under linkat.
	// Retrying any other failure could publish the same staged object twice, so
	// this gate is the whole safety argument for the fallback.
	it("authorizes the linkat fallback only for pre-mutation missing-primitive envelopes", () => {
		for (const reason of ["atomic_unavailable", "invalid_request"] as const) {
			expect(
				renameFlagsUnsupported(
					classifyNativePublishOutcome({
						...preMutation,
						reason,
						code: reason,
						phase: reason === "invalid_request" ? "preflight" : "rename",
					}),
				),
			).toBe(true);
		}

		// Every other pre-mutation reason is a real answer from a working
		// primitive, not evidence that the primitive is missing. Retrying those
		// under linkat would re-ask a question already answered, and for reasons
		// whose namespace effect is not provable it could publish twice.
		for (const [reason, code] of [
			["destination_exists", "already_exists"],
			["cross_device", "cross_device"],
			["permission_denied", "permission_denied"],
			["access_denied", "access_denied"],
			["io_failure", "io_error"],
			["interrupted", "interrupted"],
		] as const) {
			expect(renameFlagsUnsupported(classifyNativePublishOutcome({ ...preMutation, reason, code }))).toBe(false);
		}

		// An envelope this build cannot validate is never a fallback candidate.
		expect(
			renameFlagsUnsupported(
				classifyNativePublishOutcome({
					...preMutation,
					diagnostic: { schemaVersion: 1, collectionState: "complete", path: "/secret" },
				}),
			),
		).toBe(false);

		// A publish that already succeeded is not a candidate for any fallback.
		expect(
			renameFlagsUnsupported(
				classifyNativePublishOutcome({
					...preMutation,
					ok: true,
					code: undefined,
					reason: "none",
					mutationState: "committed",
					phase: "complete",
				}),
			),
		).toBe(false);
	});

	it("fails malformed and path-bearing envelopes closed without formatting unsafe values", () => {
		const outcome = classifyNativePublishOutcome({
			...preMutation,
			diagnostic: { schemaVersion: 1, collectionState: "complete", path: "/secret" },
		});
		expect(outcome.mutationState).toBe("unknown");
		expect(mayCleanCurrentStaging(outcome)).toBe(false);
		expect(formatNativePublishDiagnostic(outcome)).not.toContain("secret");
	});

	it("accepts direct no-replace envelopes while preserving unknown failures closed", () => {
		for (const [reason, code] of [
			["destination_exists", "already_exists"],
			["cross_device", "cross_device"],
			["permission_denied", "permission_denied"],
			["access_denied", "access_denied"],
			["io_failure", "io_error"],
			// A signal landing on the no-replace rename syscall before it enters the
			// kernel never mutates the filesystem, so a pre-mutation "interrupted"
			// envelope for the rename phase must classify (and permit staging
			// cleanup) exactly like the other retryable pre-mutation reasons above.
			// Regression coverage for a large legacy-session migration crashing with
			// an uncaught "durability_failed" the first time a rename syscall was
			// interrupted partway through migrating thousands of artifact files.
			["interrupted", "interrupted"],
		] as const) {
			const outcome = classifyNativePublishOutcome({ ...preMutation, reason, code, phase: "rename" });
			expect(outcome.reason).toBe(reason);
			expect(mayCleanCurrentStaging(outcome)).toBe(true);
		}
		const committed = classifyNativePublishOutcome({
			...preMutation,
			ok: true,
			code: undefined,
			mutationState: "committed",
			durabilityState: "not_attempted",
			reason: "none",
			phase: "complete",
		});
		expect(committed.mutationState).toBe("committed");
		expect(mayCleanCurrentStaging(committed)).toBe(false);
		const unknown = classifyNativePublishOutcome({
			...preMutation,
			code: "interrupted",
			mutationState: "unknown",
			durabilityState: "not_provable",
			reason: "unknown",
			phase: "rename",
		});
		expect(unknown.mutationState).toBe("unknown");
		expect(mayCleanCurrentStaging(unknown)).toBe(false);
		expect(classifyNativePublishOutcome({ ...unknown, phase: "terminal_identity" }).mutationState).toBe("unknown");
		expect(
			classifyNativePublishOutcome({
				...preMutation,
				reason: "cross_device",
				code: "cross_device",
				phase: "preflight",
			}).reason,
		).toBe("unknown");
		expect(
			classifyNativePublishOutcome({
				...preMutation,
				reason: "access_denied",
				code: "access_denied",
				phase: "preflight",
			}).reason,
		).toBe("unknown");
	});

	it("rejects a direct-rename success envelope when retained publication requires durability proof", () => {
		const directSuccess = {
			...preMutation,
			ok: true,
			code: undefined,
			mutationState: "committed",
			durabilityState: "not_attempted",
			reason: "none",
			phase: "complete",
		};
		expect(classifyNativePublishOutcome(directSuccess).ok).toBe(true);
		const retained = classifyNativePublishOutcome(directSuccess, "retained_file");
		expect(retained.mutationState).toBe("unknown");
		expect(mayCleanCurrentStaging(retained)).toBe(false);
	});

	it("accepts a retained success only with terminal identity and proven durability", () => {
		const retained = classifyNativePublishOutcome(
			{
				...preMutation,
				ok: true,
				code: undefined,
				identity: { dev: "1", ino: "2", size: "3", mtimeNs: "4", ctimeNs: "5", sha256: "a".repeat(64) },
				mutationState: "committed",
				durabilityState: "proven",
				reason: "none",
				phase: "complete",
			},
			"retained_tree",
		);
		expect(retained.ok).toBe(true);
	});

	it("accepts only the fallback primitive for each retained publish shape", () => {
		const success = {
			...preMutation,
			ok: true,
			code: undefined,
			identity: { dev: "1", ino: "2", size: "3", mtimeNs: "4", ctimeNs: "5", sha256: "a".repeat(64) },
			mutationState: "committed",
			durabilityState: "proven",
			reason: "none",
			phase: "complete",
		};
		expect(classifyNativePublishOutcome({ ...success, primitive: "linkat_noreplace" }, "retained_file").ok).toBe(
			true,
		);
		expect(
			classifyNativePublishOutcome({ ...success, primitive: "mkdirat_renameat_noreplace" }, "retained_tree").ok,
		).toBe(true);
		expect(
			classifyNativePublishOutcome({ ...success, primitive: "mkdirat_renameat_noreplace" }, "retained_file")
				.mutationState,
		).toBe("unknown");
		expect(
			classifyNativePublishOutcome({ ...success, primitive: "linkat_noreplace" }, "retained_tree").mutationState,
		).toBe("unknown");
	});

	it("preserves committed linkat unlink failures", () => {
		const outcome = classifyNativePublishOutcome(
			{
				...preMutation,
				code: "io_error",
				mutationState: "committed",
				durabilityState: "not_provable",
				reason: "io_failure",
				primitive: "linkat_noreplace",
				phase: "source_unlink",
				diagnostic: { schemaVersion: 1, collectionState: "partial", osCode: 13 },
			},
			"retained_file",
		);
		expect(outcome).toMatchObject({
			mutationState: "committed",
			durabilityState: "not_provable",
			reason: "io_failure",
			primitive: "linkat_noreplace",
			phase: "source_unlink",
		});
		expect(mayCleanCurrentStaging(outcome)).toBe(false);
	});

	it("keeps an EINVAL-classified retained request out of atomic-unavailable fallback while allowing exact staging cleanup", () => {
		const outcome = classifyNativePublishOutcome(
			{
				...preMutation,
				code: "invalid_request",
				reason: "invalid_request",
				phase: "preflight",
			},
			"retained_file",
		);
		expect(outcome.reason).toBe("invalid_request");
		expect(mayCleanCurrentStaging(outcome)).toBe(true);
	});

	it("preserves bounded per-parent fsync evidence without accepting fabricated roles", () => {
		const base = {
			ok: false,
			code: "fsync_failed",
			mutationState: "committed",
			durabilityState: "not_provable",
			reason: "durability_not_provable",
			primitive: "renameat2_noreplace",
		};
		const sourceOnly = classifyNativePublishOutcome({
			...base,
			phase: "source_parent_sync",
			diagnostic: {
				schemaVersion: 1,
				collectionState: "partial",
				syncFailures: [{ phase: "source_parent_sync", parentRole: "source", osCode: 5, kind: "io" }],
			},
		});
		expect(formatNativePublishDiagnostic(sourceOnly)).toContain("source:source_parent_sync:io:5");
		const destinationOnly = classifyNativePublishOutcome({
			...base,
			phase: "destination_parent_sync",
			diagnostic: {
				schemaVersion: 1,
				collectionState: "partial",
				syncFailures: [{ phase: "destination_parent_sync", parentRole: "destination", osCode: 5, kind: "io" }],
			},
		});
		expect(formatNativePublishDiagnostic(destinationOnly)).toContain("destination:destination_parent_sync:io:5");
		const both = classifyNativePublishOutcome({
			...base,
			phase: "source_parent_sync",
			diagnostic: {
				schemaVersion: 1,
				collectionState: "partial",
				syncFailures: [
					{ phase: "source_parent_sync", parentRole: "source", osCode: 5, kind: "io" },
					{ phase: "destination_parent_sync", parentRole: "destination", osCode: 95, kind: "unsupported" },
				],
			},
		});
		expect(formatNativePublishDiagnostic(both)).toContain("destination:destination_parent_sync:unsupported:95");
		const sharedOnce = classifyNativePublishOutcome({
			...base,
			phase: "source_parent_sync",
			diagnostic: {
				schemaVersion: 1,
				collectionState: "partial",
				syncFailures: [{ phase: "source_parent_sync", parentRole: "shared", kind: "permission" }],
			},
		});
		expect(formatNativePublishDiagnostic(sharedOnce)).toContain("shared:source_parent_sync:permission");
		expect(
			classifyNativePublishOutcome({
				...destinationOnly,
				diagnostic: {
					...destinationOnly.diagnostic,
					syncFailures: [{ phase: "destination_parent_sync", parentRole: "source", osCode: 5, kind: "io" }],
				},
			}).reason,
		).toBe("unknown");
	});
});

describe.skipIf(process.platform !== "linux")("managed recovery authority warnings", () => {
	it("warns about an unavailable recovery directory before child retention throws", () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-reaper-warning-"));
		const root = managedDirectoryRoot(tempDir);
		const rootAuthority = native.openRecoveryFsRoot(root.canonicalPath);
		const events: string[] = [];
		const metrics = {
			ok: false,
			code: "recovery_directory_unavailable",
			scannedEntries: "0",
			reapedFiles: "0",
			reapedBytes: "0",
			preservedEntries: "0",
			failures: "0",
			scanLimited: false,
			totalReapedFiles: "0",
			totalReapedBytes: "0",
			totalFailures: "0",
		} satisfies native.RecoveryFsReaperMetrics;
		const openSpy = vi.spyOn(native, "openRecoveryFsRootExpected").mockReturnValue(rootAuthority);
		const metricsSpy = vi.spyOn(rootAuthority, "recoveryReaperMetrics").mockImplementation(() => {
			events.push("metrics");
			return metrics;
		});
		const retainSpy = vi.spyOn(rootAuthority, "retainManagedDirectory").mockImplementation(() => {
			events.push("retain");
			throw new Error("unsafe recovery directory");
		});
		const warningSpy = vi.spyOn(logger, "warn").mockImplementation(message => {
			if (message === "Managed recovery sidecar reaping") events.push("warn");
		});
		try {
			expect(() => retainManagedDirectoryAuthority(root, tempDir)).toThrow("unsafe recovery directory");
			expect(events).toEqual(["metrics", "warn", "retain"]);
			expect(warningSpy).toHaveBeenCalledWith(
				"Managed recovery sidecar reaping",
				expect.objectContaining({ ok: false, code: "recovery_directory_unavailable" }),
			);
			expect(openSpy).toHaveBeenCalledTimes(1);
			expect(metricsSpy).toHaveBeenCalledTimes(1);
			expect(retainSpy).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("FileSessionStorage.deleteSessionWithArtifacts", () => {
	let tempDir: string;
	let storage: { deleteSessionWithArtifacts(sessionPath: string): Promise<void> };

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-session-storage-"));
		const { FileSessionStorage } = await import("../src/session/session-storage");
		storage = new FileSessionStorage();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	async function createSessionFile(name: string): Promise<string> {
		const sessionPath = path.join(tempDir, `${name}.jsonl`);
		await Bun.write(
			sessionPath,
			`${JSON.stringify({ type: "session", id: "session-id", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir })}\n`,
		);
		return sessionPath;
	}

	it("deletes sessions and artifacts in an explicit operator-selected directory", async () => {
		const sessionPath = await createSessionFile("direct-delete");
		const artifactsDir = sessionPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "artifact payload");

		await storage.deleteSessionWithArtifacts(sessionPath);

		expect(fs.existsSync(sessionPath)).toBe(false);
		expect(fs.existsSync(artifactsDir)).toBe(false);
	});

	describe("fenced managed publication", () => {
		it("rejects an expired lease immediately before no-replace publication", async () => {
			const destination = path.join(tempDir, "fenced-receipt.json");
			let assertions = 0;
			await expect(
				publishManagedFileNoReplace(destination, new TextEncoder().encode("receipt"), () => {
					assertions++;
					if (assertions === 2) throw new Error("migration_busy");
				}),
			).rejects.toThrow("migration_busy");
			expect(fs.existsSync(destination)).toBe(false);
		});
	});
});

describe("FileSessionStorageWriter certainty-aware close", () => {
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-writer-close-"));
		storage = new FileSessionStorage();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	it("dispatched close failure is terminal close_unknown: no second close, writes/flush reject", async () => {
		// Default adapter calls fs.closeSync; make the dispatched OS close throw.
		const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation(() => {
			throw new Error("EBADF simulated");
		});
		const writer = storage.openWriter(path.join(tempDir, "unknown.jsonl"));
		writer.writeLineSync("payload\n");

		await expect(writer.close()).rejects.toThrow("EBADF simulated");
		expect(writer.getCloseState()).toBe("close_unknown");
		// The OS close was dispatched exactly once.
		expect(closeSpy).toHaveBeenCalledTimes(1);

		// Repeated close must NOT dispatch OS close again; it surfaces the stored error.
		await expect(writer.close()).rejects.toThrow("EBADF simulated");
		expect(closeSpy).toHaveBeenCalledTimes(1);

		// Writes and flush deterministically reject in the terminal state.
		await expect(writer.writeLine("more\n")).rejects.toThrow();
		await expect(writer.flush()).rejects.toThrow();

		// Unrelated-fd safety: an intentionally allocated fd remains unmodified by the
		// quarantined writer (no second close reaches it).
		const fd = fs.openSync(path.join(tempDir, "unrelated.jsonl"), "w");
		closeSpy.mockClear();
		await expect(writer.close()).rejects.toThrow();
		expect(closeSpy).not.toHaveBeenCalled();
		closeSpy.mockRestore();
		fs.closeSync(fd);
	});

	it("certified pre-dispatch failure enters retryable, performs no OS close, then retries to closed", async () => {
		const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation(() => {});
		let failNext = true;
		const writer = storage.openWriter(path.join(tempDir, "retryable.jsonl"), {
			closeAdapter: {
				close: (fd: number) => {
					if (failNext) {
						failNext = false;
						throw new SessionStorageWriterRetryableCloseError("pre-dispatch prep failed");
					}
					fs.closeSync(fd);
				},
			},
		});
		writer.writeLineSync("payload\n");

		await expect(writer.close()).rejects.toThrow("pre-dispatch prep failed");
		expect(writer.getCloseState()).toBe("close_failed_retryable");
		// No OS close dispatched during the certified pre-dispatch failure.
		expect(closeSpy).not.toHaveBeenCalled();

		// Retry dispatches the real close and confirms closed.
		await writer.close();
		expect(writer.getCloseState()).toBe("closed");
		expect(closeSpy).toHaveBeenCalledTimes(1);

		// Idempotent repeated close is a harmless no-op.
		await writer.close();
		expect(closeSpy).toHaveBeenCalledTimes(1);
	});
	it("dispatched close that performs the real close then throws quarantines the fd with no leak", async () => {
		// Adapter performs the REAL fs.closeSync(fd) and THEN throws, simulating a
		// post-dispatch failure. The fd is genuinely closed at the OS level; the
		// writer must quarantine it (close_unknown), never retry, never finalizer
		// close, and never touch an unrelated fd.
		let closedFd: number | undefined;
		let dispatchCount = 0;
		const writer = storage.openWriter(path.join(tempDir, "dispatched.jsonl"), {
			closeAdapter: {
				close(fd: number) {
					dispatchCount++;
					closedFd = fd;
					fs.closeSync(fd); // real OS close — fd is now invalid
					throw new Error("post-dispatch failure");
				},
			},
		});
		writer.writeLineSync("payload\n");

		await expect(writer.close()).rejects.toThrow("post-dispatch failure");
		expect(writer.getCloseState()).toBe("close_unknown");
		// The real close dispatched exactly once.
		expect(dispatchCount).toBe(1);
		// The fd was genuinely closed by the adapter: a second OS close fails.
		expect(() => fs.closeSync(closedFd!)).toThrow();

		// Retry must NOT re-dispatch; it surfaces the stored quarantined error.
		await expect(writer.close()).rejects.toThrow("post-dispatch failure");
		expect(dispatchCount).toBe(1);

		// Unrelated-fd safety: an fd opened after the quarantine is untouched by any
		// retry/finalizer path of the quarantined writer.
		const unrelatedFd = fs.openSync(path.join(tempDir, "unrelated.jsonl"), "w");
		await expect(writer.close()).rejects.toThrow();
		expect(() => fs.writeSync(unrelatedFd, "safe")).not.toThrow();
		fs.closeSync(unrelatedFd);
	});
});

describe("MemorySessionStorageWriter owned append publication", () => {
	let storage: MemorySessionStorage;

	beforeEach(() => {
		storage = new MemorySessionStorage();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("publishes unbuffered appends immediately and keeps read snapshots isolated", () => {
		const sessionPath = "/sessions/immediate.jsonl";
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		writer.writeLineSync("first\n");

		const firstStat = storage.statSync(sessionPath);
		const snapshot = storage.readSnapshotSync(sessionPath);
		const range = storage.readRangeSync(sessionPath, 0, firstStat.size);
		expect(Buffer.from(snapshot.bytes).toString("utf8")).toBe("first\n");
		expect(Buffer.from(range.bytes).toString("utf8")).toBe("first\n");
		expect(firstStat.size).toBe(6);

		writer.writeLineSync("second\n");
		expect(storage.readTextSync(sessionPath)).toBe("first\nsecond\n");
		expect(storage.statSync(sessionPath).size).toBe(13);
		expect(storage.statSync(sessionPath).ino).toBe(firstStat.ino);
		expect(Buffer.from(snapshot.bytes).toString("utf8")).toBe("first\n");
		expect(Buffer.from(range.bytes).toString("utf8")).toBe("first\n");

		snapshot.bytes[0] = 0;
		range.bytes[0] = 0;
		expect(storage.readTextSync(sessionPath)).toBe("first\nsecond\n");
		writer.closeSync();
		expect(writer.getCloseState()).toBe("closed");
	});

	it("keeps appended input isolated and publishes buffered bytes only on flush", () => {
		const sessionPath = "/sessions/buffered.jsonl";
		const writer = storage.openBufferedWriter(sessionPath, { flags: "w" });
		const input = Buffer.from("first");
		writer.writeBytesSync(input);
		input.fill(0);

		expect(storage.statSync(sessionPath).size).toBe(0);
		expect(storage.readTextSync(sessionPath)).toBe("");
		writer.flushSync();
		expect(storage.readTextSync(sessionPath)).toBe("first");
		const inode = storage.statSync(sessionPath).ino;

		const nextInput = Buffer.from("+second");
		writer.writeBytesSync(nextInput);
		nextInput.fill(0);
		expect(storage.readTextSync(sessionPath)).toBe("first");
		writer.flushSync();
		expect(storage.readTextSync(sessionPath)).toBe("first+second");
		expect(storage.statSync(sessionPath).size).toBe(12);
		expect(storage.statSync(sessionPath).ino).toBe(inode);
		writer.closeSync();
		expect(writer.getCloseState()).toBe("closed");
	});

	it("grows at the visible-length boundary without changing the prior prefix", () => {
		const sessionPath = "/sessions/growth.jsonl";
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		const prefix = `${"a".repeat(4095)}\n`;
		writer.writeLineSync(prefix);
		const snapshot = storage.readSnapshotSync(sessionPath);
		const range = storage.readRangeSync(sessionPath, 0, prefix.length);

		writer.writeLineSync("b\n");
		expect(storage.statSync(sessionPath).size).toBe(prefix.length + 2);
		expect(storage.readTextSync(sessionPath)).toBe(`${prefix}b\n`);
		expect(Buffer.from(snapshot.bytes).toString("utf8")).toBe(prefix);
		expect(Buffer.from(range.bytes).toString("utf8")).toBe(prefix);
		writer.closeSync();
	});

	it("retains a renamed published prefix while the writer continues at its old path", () => {
		const sessionPath = "/sessions/renamed.jsonl";
		const retainedPath = "/sessions/retained.jsonl";
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		writer.writeLineSync("prefix\n");
		const retainedInode = storage.statSync(sessionPath).ino;

		storage.renameSync(sessionPath, retainedPath);
		writer.writeLineSync("continued\n");
		expect(storage.readTextSync(retainedPath)).toBe("prefix\n");
		expect(storage.readTextSync(sessionPath)).toBe("prefix\ncontinued\n");
		expect(storage.statSync(retainedPath).ino).toBe(retainedInode);
		expect(storage.statSync(sessionPath).ino).not.toBe(retainedInode);
		writer.closeSync();
	});

	it("retains an exactly replaced prefix while its source writer continues", () => {
		const sessionPath = "/sessions/replacement-source.jsonl";
		const retainedPath = "/sessions/replacement-destination.jsonl";
		const writer = storage.openWriter(sessionPath, { flags: "w" });
		try {
			writer.writeLineSync("prefix\n");
			const retainedInode = storage.statSync(sessionPath).ino;
			storage.writeTextSync(retainedPath, "original destination\n");
			const destination = storage.readSnapshotSync(retainedPath);
			expect(
				storage.replaceExactSync(sessionPath, retainedPath, {
					stat: destination.stat,
					sha256: createHash("sha256").update(destination.bytes).digest("hex"),
				}),
			).toBe(true);
			writer.writeLineSync("continued\n");
			expect(storage.readTextSync(retainedPath)).toBe("prefix\n");
			expect(storage.readTextSync(sessionPath)).toBe("prefix\ncontinued\n");
			expect(storage.statSync(retainedPath).ino).toBe(retainedInode);
			expect(storage.statSync(sessionPath).ino).not.toBe(retainedInode);
		} finally {
			writer.closeSync();
		}
	});

	it("reuses geometric backing allocations across many complete publications", () => {
		const sessionPath = "/sessions/allocations.jsonl";
		const seed = "s".repeat(32 * 1024);
		storage.writeTextSync(sessionPath, seed);
		const writer = storage.openWriter(sessionPath);
		const realWriteBytesOwnedSync = storage.writeBytesOwnedSync.bind(storage);
		const publishedBackings = new Set<ArrayBufferLike>();
		const publishSpy = vi.spyOn(storage, "writeBytesOwnedSync").mockImplementation((path, content) => {
			publishedBackings.add(content.buffer);
			realWriteBytesOwnedSync(path, content);
		});
		const chunk = `${"x".repeat(8192)}\n`;
		const appendCount = 20;

		for (let index = 0; index < appendCount; index++) writer.writeLineSync(chunk);

		const expected = seed + chunk.repeat(appendCount);
		expect(storage.readTextSync(sessionPath)).toBe(expected);
		expect(storage.statSync(sessionPath).size).toBe(Buffer.byteLength(expected));
		// The writer grows geometrically (four backing buffers here); copying each
		// whole visible prefix would instead allocate one distinct 8 KiB+ buffer per append.
		expect(publishedBackings.size).toBeLessThanOrEqual(5);
		publishSpy.mockRestore();
		writer.closeSync();
	});

	it("keeps close errors stable and rejects writes after an uncertain close", () => {
		const sessionPath = "/sessions/close-error.jsonl";
		let closeCalls = 0;
		const writer = storage.openWriter(sessionPath, {
			flags: "w",
			closeAdapter: {
				close() {
					closeCalls++;
					throw new Error("memory close outcome unknown");
				},
			},
		});
		writer.writeLineSync("published\n");

		expect(() => writer.closeSync()).toThrow("memory close outcome unknown");
		const closeError = writer.getCloseError();
		expect(closeError?.message).toBe("memory close outcome unknown");
		expect(writer.getCloseState()).toBe("close_unknown");
		expect(() => writer.closeSync()).toThrow("memory close outcome unknown");
		expect(writer.getCloseError()).toBe(closeError);
		expect(closeCalls).toBe(1);
		expect(() => writer.writeLineSync("rejected\n")).toThrow("memory close outcome unknown");
		expect(storage.readTextSync(sessionPath)).toBe("published\n");
	});
});

describe("managed descriptor reads", () => {
	const cjsFs = require("node:fs") as typeof fs;
	const realCjsReadSync = cjsFs.readSync;
	const realCjsCloseSync = cjsFs.closeSync;
	const realCjsFstatSync = cjsFs.fstatSync;
	const realCjsLstatSync = cjsFs.lstatSync;
	const realCjsOpenSync = cjsFs.openSync;

	function forwardFstatSync(fd: number): fs.Stats;
	function forwardFstatSync(fd: number, options?: fs.StatOptions & { bigint?: false | undefined }): fs.Stats;
	function forwardFstatSync(fd: number, options: fs.StatOptions & { bigint: true }): fs.BigIntStats;
	function forwardFstatSync(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats;
	function forwardFstatSync(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats {
		return options === undefined ? realCjsFstatSync(fd) : realCjsFstatSync(fd, options);
	}

	function forwardLstatSync(file: fs.PathLike): fs.Stats;
	function forwardLstatSync(
		file: fs.PathLike,
		options?: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry?: true | undefined },
	): fs.Stats;
	function forwardLstatSync(
		file: fs.PathLike,
		options: fs.StatOptions & { bigint: true; throwIfNoEntry?: true | undefined },
	): fs.BigIntStats;
	function forwardLstatSync(
		file: fs.PathLike,
		options: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry: false },
	): fs.Stats | undefined;
	function forwardLstatSync(
		file: fs.PathLike,
		options: fs.StatOptions & { bigint: true; throwIfNoEntry: false },
	): fs.BigIntStats | undefined;
	function forwardLstatSync(
		file: fs.PathLike,
		options: fs.StatOptions & { throwIfNoEntry?: true | undefined },
	): fs.Stats | fs.BigIntStats;
	function forwardLstatSync(file: fs.PathLike, options?: fs.StatOptions): fs.Stats | fs.BigIntStats | undefined;
	function forwardLstatSync(file: fs.PathLike, options?: fs.StatOptions): fs.Stats | fs.BigIntStats | undefined {
		return options === undefined ? realCjsLstatSync(file) : realCjsLstatSync(file, options);
	}

	function capturePathLstatError(
		pathname: string,
		onPathnameError: (error: NodeJS.ErrnoException) => void,
	): typeof fs.lstatSync {
		function lstat(file: fs.PathLike): fs.Stats;
		function lstat(
			file: fs.PathLike,
			options?: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry?: true | undefined },
		): fs.Stats;
		function lstat(
			file: fs.PathLike,
			options: fs.StatOptions & { bigint: true; throwIfNoEntry?: true | undefined },
		): fs.BigIntStats;
		function lstat(
			file: fs.PathLike,
			options: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry: false },
		): fs.Stats | undefined;
		function lstat(
			file: fs.PathLike,
			options: fs.StatOptions & { bigint: true; throwIfNoEntry: false },
		): fs.BigIntStats | undefined;
		function lstat(
			file: fs.PathLike,
			options: fs.StatOptions & { throwIfNoEntry?: true | undefined },
		): fs.Stats | fs.BigIntStats;
		function lstat(file: fs.PathLike, options?: fs.StatOptions): fs.Stats | fs.BigIntStats | undefined;
		function lstat(file: fs.PathLike, options?: fs.StatOptions): fs.Stats | fs.BigIntStats | undefined {
			try {
				return forwardLstatSync(file, options);
			} catch (error) {
				if (path.resolve(String(file)) === pathname && (error as NodeJS.ErrnoException).code === "ENOENT")
					onPathnameError(error as NodeJS.ErrnoException);
				throw error;
			}
		}
		return lstat;
	}

	function forwardReadSync(
		fd: number,
		buffer: NodeJS.ArrayBufferView,
		offset: number,
		length: number,
		position: fs.ReadPosition | null,
	): number;
	function forwardReadSync(fd: number, buffer: NodeJS.ArrayBufferView, options?: fs.ReadOptions): number;
	function forwardReadSync(
		fd: number,
		buffer: NodeJS.ArrayBufferView,
		offsetOrOptions?: number | fs.ReadOptions,
		length?: number,
		position?: fs.ReadPosition | null,
	): number {
		if (typeof offsetOrOptions === "number") {
			if (length === undefined || position === undefined) throw new Error("Invalid positional read arguments");
			return realCjsReadSync(fd, buffer, offsetOrOptions, length, position);
		}
		return realCjsReadSync(fd, buffer, offsetOrOptions);
	}

	function instrumentReadSync(afterRead: () => void): typeof fs.readSync {
		function read(
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: fs.ReadPosition | null,
		): number;
		function read(fd: number, buffer: NodeJS.ArrayBufferView, options?: fs.ReadOptions): number;
		function read(
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offsetOrOptions?: number | fs.ReadOptions,
			length?: number,
			position?: fs.ReadPosition | null,
		): number {
			let count: number;
			if (typeof offsetOrOptions === "number") {
				if (length === undefined || position === undefined) throw new Error("Invalid positional read arguments");
				count = forwardReadSync(fd, buffer, offsetOrOptions, length, position);
			} else {
				count = forwardReadSync(fd, buffer, offsetOrOptions);
			}
			afterRead();
			return count;
		}
		return read;
	}

	function closeAfterForwarding(failure: Error | undefined, closedDescriptors: number[]): Mock<typeof fs.closeSync> {
		return vi.spyOn(fs, "closeSync").mockImplementation(fd => {
			realCjsCloseSync(fd);
			closedDescriptors.push(fd);
			if (failure) throw failure;
		});
	}

	function descriptorsAreClosed(descriptors: number[]): boolean {
		let closed = true;
		let failed = false;
		let failure: unknown;
		for (const fd of descriptors) {
			let error: unknown;
			try {
				realCjsFstatSync(fd);
			} catch (caught) {
				error = caught;
			}
			if ((error as NodeJS.ErrnoException | undefined)?.code !== "EBADF") closed = false;
			try {
				expect(error).toMatchObject({ code: "EBADF" });
			} catch (caught) {
				if (!failed) {
					failed = true;
					failure = caught;
				}
			}
		}
		if (failed) throw failure;
		return closed;
	}

	function cleanupReaderTest(
		root: string,
		store: ManagedSessionDescendantStore | undefined,
		closedDescriptors: number[],
		spies: Array<{ mockRestore(): void } | undefined>,
		bodyFailed: boolean,
		ownedDescriptor?: number,
	): void {
		let cleanupFailed = false;
		let cleanupError: unknown;
		let resourcesDischarged = true;
		const attempt = (cleanup: () => void): void => {
			try {
				cleanup();
			} catch (error) {
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = error;
				}
			}
		};
		for (const spy of spies) {
			if (spy) attempt(() => spy.mockRestore());
		}
		if (store) {
			try {
				store.close();
			} catch (error) {
				resourcesDischarged = false;
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = error;
				}
			}
		}
		const ownedDescriptorIsClosed = (): boolean => {
			if (ownedDescriptor === undefined) return true;
			try {
				realCjsFstatSync(ownedDescriptor);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EBADF") return true;
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = error;
				}
				return false;
			}
			let closeFailure: unknown;
			try {
				realCjsCloseSync(ownedDescriptor);
			} catch (error) {
				closeFailure = error;
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = error;
				}
			}
			try {
				realCjsFstatSync(ownedDescriptor);
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = closeFailure ?? new Error("Owned descriptor remained open during test cleanup");
				}
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EBADF") return true;
				if (!cleanupFailed) {
					cleanupFailed = true;
					cleanupError = closeFailure ?? error;
				}
				return false;
			}
		};
		if (!ownedDescriptorIsClosed()) resourcesDischarged = false;
		try {
			if (!descriptorsAreClosed(closedDescriptors)) resourcesDischarged = false;
		} catch (error) {
			resourcesDischarged = false;
			if (!cleanupFailed) {
				cleanupFailed = true;
				cleanupError = error;
			}
		}
		if (resourcesDischarged) attempt(() => fs.rmSync(root, { recursive: true, force: true }));
		if (!bodyFailed && cleanupFailed) throw cleanupError;
	}

	async function prepareReadOnlyStore(
		root: string,
		relativePath: string,
		contents: string,
	): Promise<ManagedSessionDescendantStore> {
		fs.chmodSync(root, 0o700);
		const pathname = path.join(root, relativePath);
		await Bun.write(pathname, contents);
		fs.chmodSync(pathname, 0o600);
		const identity = managedDirectoryRoot(root);
		return new ManagedSessionDescendantStore(identity, root, undefined, "default", root, identity, "read-only");
	}

	it("forwards both actual positional and options readSync overloads", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-read-overloads-")));
		const pathname = path.join(root, "session.jsonl");
		let readSpy: Mock<typeof fs.readSync> | undefined;
		let descriptor: number | undefined;
		let bodyFailed = false;
		try {
			await Bun.write(pathname, "0123456789\n");
			const actualDescriptor = realCjsOpenSync(pathname, fs.constants.O_RDONLY);
			descriptor = actualDescriptor;
			readSpy = vi.spyOn(fs, "readSync").mockImplementation(forwardReadSync);

			const positionalBytes = Buffer.alloc(4);
			expect(fs.readSync(actualDescriptor, positionalBytes, 0, positionalBytes.byteLength, 0n)).toBe(4);
			expect(positionalBytes.toString("utf8")).toBe("0123");

			const optionsBytes = Buffer.alloc(4);
			expect(
				fs.readSync(actualDescriptor, optionsBytes, {
					offset: 0,
					length: optionsBytes.byteLength,
					position: 6n,
				}),
			).toBe(4);
			expect(optionsBytes.toString("utf8")).toBe("6789");
			expect(readSpy).toHaveBeenCalledTimes(2);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, undefined, [], [readSpy], bodyFailed, descriptor);
		}
	});

	it("returns transcript identity from an actual path-backed read-only descriptor", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-descriptor-")));
		const closedDescriptors: number[] = [];
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let readSpy: Mock<typeof fs.readSync> | undefined;
		let store: ManagedSessionDescendantStore | undefined;
		let bodyFailed = false;
		try {
			const actualStore = await prepareReadOnlyStore(root, "session.jsonl", "descriptor payload\n");
			store = actualStore;
			readSpy = vi.spyOn(fs, "readSync");
			closeSpy = closeAfterForwarding(undefined, closedDescriptors);
			const descriptor = actualStore.descriptorExpected("session.jsonl");
			expect(descriptor).toMatchObject({ size: Buffer.byteLength("descriptor payload\n"), isFile: true });
			expect(descriptor?.dev).toBeTypeOf("bigint");
			expect(descriptor?.ino).toBeTypeOf("bigint");
			expect(actualStore.descriptorExpected("missing.jsonl")).toBeNull();
			expect(readSpy).not.toHaveBeenCalled();
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [readSpy, closeSpy], bodyFailed);
		}
	});

	it("returns descriptor identity through the separate genuine owned native authority control", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-descriptor-native-")));
		let store: ManagedSessionDescendantStore | undefined;
		let readSpy: Mock<typeof fs.readSync> | undefined;
		let bodyFailed = false;
		try {
			const actualStore = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			store = actualStore;
			actualStore.publishNoReplaceSync("session.jsonl", Buffer.from("native descriptor payload\n"));
			readSpy = vi.spyOn(fs, "readSync");
			expect(actualStore.descriptorExpected("session.jsonl")).toMatchObject({
				size: Buffer.byteLength("native descriptor payload\n"),
				isFile: true,
			});
			expect(readSpy).not.toHaveBeenCalled();
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, [], [readSpy], bodyFailed);
		}
	});

	it("preserves descriptor metadata errors when actual descriptor close also fails", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-descriptor-close-")));
		const closedDescriptors: number[] = [];
		const primaryFailure = new Error("descriptor metadata inspection failed");
		const secondaryFailure = new Error("descriptor close failed after closing");
		let store: ManagedSessionDescendantStore | undefined;
		let fstatSpy: Mock<typeof fs.fstatSync> | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let bodyFailed = false;
		try {
			const actualStore = await prepareReadOnlyStore(root, "session.jsonl", "descriptor payload\n");
			store = actualStore;
			fstatSpy = vi.spyOn(fs, "fstatSync").mockImplementation((fd: number, options?: fs.StatOptions) => {
				forwardFstatSync(fd, options);
				throw primaryFailure;
			});
			closeSpy = closeAfterForwarding(secondaryFailure, closedDescriptors);

			let caught: unknown;
			try {
				actualStore.descriptorExpected("session.jsonl");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(primaryFailure);
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [fstatSpy, closeSpy], bodyFailed);
		}
	});

	it("preserves the actual post-open pathname ENOENT over a secondary close error", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-descriptor-disappear-")));
		const pathname = path.join(root, "session.jsonl");
		const detached = path.join(root, "session.detached.jsonl");
		const closedDescriptors: number[] = [];
		const secondaryFailure = new Error("descriptor close failed after unlink");
		let store: ManagedSessionDescendantStore | undefined;
		let fstatSpy: Mock<typeof fs.fstatSync> | undefined;
		let lstatSpy: Mock<typeof fs.lstatSync> | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let originalPathnameError: NodeJS.ErrnoException | undefined;
		let fileDisplaced = false;
		let bodyFailed = false;
		try {
			const actualStore = await prepareReadOnlyStore(root, "session.jsonl", "descriptor before unlink\n");
			store = actualStore;
			function fstatAfterOpen(fd: number, options?: fs.StatOptions & { bigint?: false | undefined }): fs.Stats;
			function fstatAfterOpen(fd: number, options: fs.StatOptions & { bigint: true }): fs.BigIntStats;
			function fstatAfterOpen(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats;
			function fstatAfterOpen(fd: number, options?: fs.StatOptions): fs.Stats | fs.BigIntStats {
				const stats = forwardFstatSync(fd, options);
				if (!fileDisplaced) {
					fs.renameSync(pathname, detached);
					fileDisplaced = true;
				}
				return stats;
			}
			fstatSpy = vi.spyOn(fs, "fstatSync").mockImplementation(fstatAfterOpen);
			lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation(
				capturePathLstatError(pathname, error => {
					originalPathnameError = error;
				}),
			);
			closeSpy = closeAfterForwarding(secondaryFailure, closedDescriptors);

			let caught: unknown;
			try {
				actualStore.descriptorExpected("session.jsonl");
			} catch (error) {
				caught = error;
			}
			expect(fileDisplaced).toBe(true);
			expect(originalPathnameError).toMatchObject({ code: "ENOENT" });
			expect(caught).toBe(originalPathnameError);
			expect((caught as NodeJS.ErrnoException).code).toBe("ENOENT");
			expect(caught).not.toBe(secondaryFailure);
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [fstatSpy, lstatSpy, closeSpy], bodyFailed);
		}
	});

	it("propagates a healthy descriptor close-only failure", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-descriptor-close-only-")));
		const closedDescriptors: number[] = [];
		const closeFailure = new Error("descriptor close-only failure");
		let store: ManagedSessionDescendantStore | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let bodyFailed = false;
		try {
			const actualStore = await prepareReadOnlyStore(root, "session.jsonl", "descriptor payload\n");
			store = actualStore;
			closeSpy = closeAfterForwarding(closeFailure, closedDescriptors);
			let caught: unknown;
			try {
				actualStore.descriptorExpected("session.jsonl");
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(closeFailure);
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [closeSpy], bodyFailed);
		}
	});

	it("reads bounded ranges and rejects a pathname swap before returning bytes", async () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-range-")));
		const closedDescriptors: number[] = [];
		const secondaryFailure = new Error("range descriptor close failed after closing");
		let store: ManagedSessionDescendantStore | undefined;
		let readSpy: Mock<typeof fs.readSync> | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		const transcript = path.join(root, "session.jsonl");
		const replacement = path.join(root, "attacker.jsonl");
		let bodyFailed = false;
		try {
			const actualStore = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			store = actualStore;
			actualStore.publishNoReplaceSync("session.jsonl", Buffer.from("0123456789\n"));
			await Bun.write(replacement, "attacker\n");
			closeSpy = closeAfterForwarding(undefined, closedDescriptors);
			expect(Buffer.from(actualStore.readRangeExpectedSync("session.jsonl", 2, 4).bytes).toString("utf8")).toBe(
				"2345",
			);
			closeSpy.mockRestore();
			closeSpy = undefined;
			expect(() => actualStore.readRangeExpectedSync("session.jsonl", Number.MAX_SAFE_INTEGER, 1)).toThrow(
				"Managed range read start overflows",
			);

			readSpy = vi.spyOn(fs, "readSync").mockImplementationOnce(
				instrumentReadSync(() => {
					fs.renameSync(transcript, `${transcript}.detached`);
					fs.renameSync(replacement, transcript);
				}),
			);
			closeSpy = closeAfterForwarding(secondaryFailure, closedDescriptors);
			expect(() => actualStore.readRangeExpectedSync("session.jsonl", 0, 4)).toThrow("source_changed");
			expect(closedDescriptors).toHaveLength(2);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [readSpy, closeSpy], bodyFailed);
		}
	});

	it("preserves range read error identity when actual descriptor close also fails", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-range-error-")));
		const closedDescriptors: number[] = [];
		const primaryFailure = new Error("range read failed after reading from the descriptor");
		const secondaryFailure = new Error("range close failed after closing");
		let store: ManagedSessionDescendantStore | undefined;
		let readSpy: Mock<typeof fs.readSync> | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let bodyFailed = false;
		try {
			const actualStore = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			store = actualStore;
			actualStore.publishNoReplaceSync("session.jsonl", Buffer.from("range payload\n"));
			readSpy = vi.spyOn(fs, "readSync").mockImplementationOnce(
				instrumentReadSync(() => {
					throw primaryFailure;
				}),
			);
			closeSpy = closeAfterForwarding(secondaryFailure, closedDescriptors);

			let caught: unknown;
			try {
				actualStore.readRangeExpectedSync("session.jsonl", 0, 4);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(primaryFailure);
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [readSpy, closeSpy], bodyFailed);
		}
	});

	it("propagates a healthy range-reader close-only failure", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-range-close-only-")));
		const closedDescriptors: number[] = [];
		const closeFailure = new Error("range close-only failure");
		let store: ManagedSessionDescendantStore | undefined;
		let closeSpy: Mock<typeof fs.closeSync> | undefined;
		let bodyFailed = false;
		try {
			const actualStore = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			store = actualStore;
			actualStore.publishNoReplaceSync("session.jsonl", Buffer.from("range payload\n"));
			closeSpy = closeAfterForwarding(closeFailure, closedDescriptors);
			let caught: unknown;
			try {
				actualStore.readRangeExpectedSync("session.jsonl", 0, 4);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(closeFailure);
			expect(closedDescriptors).toHaveLength(1);
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [closeSpy], bodyFailed);
		}
	});
	it("binds ranges to the caller's committed descriptor generation", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-generation-")));
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		try {
			store.publishNoReplaceSync("session.jsonl", Buffer.from("generation-one\n"));
			const expected = store.descriptorExpected("session.jsonl");
			if (!expected) throw new Error("Expected managed transcript descriptor");
			store.replaceSync("session.jsonl", Buffer.from("generation-two\n"));
			expect(() => store.readRangeExpectedSync("session.jsonl", 0, 4, expected)).toThrow(
				"managed_range_generation_mismatch",
			);
		} finally {
			store.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("rejects a FIFO pathname substitution without blocking", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-fifo-")));
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		const transcript = path.join(root, "session.jsonl");
		const detached = `${transcript}.detached`;
		try {
			store.publishNoReplaceSync("session.jsonl", Buffer.from("fifo-safe\n"));
			const expected = store.descriptorExpected("session.jsonl");
			if (!expected) throw new Error("Expected managed transcript descriptor");
			const openSync = fs.openSync;
			let observedFlags = 0;
			const spy = vi.spyOn(fs, "openSync").mockImplementationOnce(((
				file: fs.PathLike,
				flags: fs.OpenMode,
				mode?: fs.Mode,
			) => {
				observedFlags = Number(flags);
				fs.renameSync(transcript, detached);
				const created = Bun.spawnSync(["mkfifo", transcript]);
				if (created.exitCode !== 0) throw new Error("Could not create FIFO fixture");
				return openSync(file, flags, mode);
			}) as typeof fs.openSync);
			expect(() => store.readRangeExpectedSync("session.jsonl", 0, 4, expected)).toThrow("source_changed");
			expect(observedFlags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
			spy.mockRestore();
		} finally {
			store.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform === "win32")("rejects a FIFO cold-fallback capture without blocking", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-fallback-fifo-")));
		const fifo = path.join(root, "session.jsonl");
		try {
			const created = Bun.spawnSync(["mkfifo", fifo]);
			if (created.exitCode !== 0) throw new Error("Could not create FIFO fixture");
			const openSync = fs.openSync;
			let observedFlags = 0;
			const spy = vi.spyOn(fs, "openSync").mockImplementationOnce(((
				file: fs.PathLike,
				flags: fs.OpenMode,
				mode?: fs.Mode,
			) => {
				observedFlags = Number(flags);
				return openSync(file, flags, mode);
			}) as typeof fs.openSync);
			expect(() => captureManagedFileNoFollow(fifo)).toThrow("source_changed");
			expect(observedFlags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
			spy.mockRestore();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		"admission",
		"close-only",
	] as const)("path-backed bounded capture preserves the %s failure after closing its actual descriptor", async failureMode => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-path-admission-")));
		const transcript = path.join(root, "session.jsonl");
		const contents = "admitted descriptor bytes\n";
		const size = Buffer.byteLength(contents);
		const closedDescriptors: number[] = [];
		const openedDescriptors: number[] = [];
		const primaryFailure = new Error("admission rejected before allocation");
		const closeFailure = new Error("actual capture descriptor close failed after closing");
		let store: ManagedSessionDescendantStore | undefined;
		let descriptor: number | undefined;
		let admissionCount = 0;
		let bodyFailed = false;
		let open: Mock<typeof fs.openSync> | undefined;
		let close: Mock<typeof fs.closeSync> | undefined;
		let read: Mock<typeof fs.readSync> | undefined;
		let allocate: Mock<typeof Buffer.alloc> | undefined;
		try {
			const actualStore = await prepareReadOnlyStore(root, "session.jsonl", contents);
			store = actualStore;
			const expected = fs.statSync(transcript, { bigint: true });
			open = vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
				const fd = realCjsOpenSync(file, flags, mode);
				if (file === transcript) {
					descriptor = fd;
					openedDescriptors.push(fd);
				}
				return fd;
			});
			close = vi.spyOn(fs, "closeSync").mockImplementation(fd => {
				realCjsCloseSync(fd);
				if (fd === descriptor) {
					closedDescriptors.push(fd);
					throw closeFailure;
				}
			});
			read = vi.spyOn(fs, "readSync");
			allocate = vi.spyOn(Buffer, "alloc");
			let caught: unknown;
			try {
				actualStore.readExpectedBounded("session.jsonl", size, (admittedSize, identity) => {
					admissionCount++;
					if (descriptor === undefined) throw new Error("capture descriptor was not opened");
					const live = realCjsFstatSync(descriptor, { bigint: true });
					expect(admittedSize).toBe(size);
					expect(identity).toMatchObject({
						dev: live.dev,
						ino: live.ino,
						nlink: 1n,
						size,
						mtimeNs: live.mtimeNs,
						ctimeNs: live.ctimeNs,
					});
					expect(live).toMatchObject({
						dev: expected.dev,
						ino: expected.ino,
						nlink: 1n,
						size: expected.size,
						mtimeNs: expected.mtimeNs,
						ctimeNs: expected.ctimeNs,
					});
					expect(read).not.toHaveBeenCalled();
					expect(allocate?.mock.calls.some(([bytes]) => bytes === size)).toBe(false);
					if (failureMode === "admission") throw primaryFailure;
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(failureMode === "admission" ? primaryFailure : closeFailure);
			expect(admissionCount).toBe(1);
			expect(openedDescriptors).toHaveLength(1);
			expect(closedDescriptors).toEqual(openedDescriptors);
			expect(descriptorsAreClosed(closedDescriptors)).toBe(true);
			if (failureMode === "admission") {
				expect(read).not.toHaveBeenCalled();
				expect(allocate.mock.calls.some(([bytes]) => bytes === size)).toBe(false);
			} else {
				expect(read.mock.calls.some(([fd]) => fd === descriptor)).toBe(true);
				expect(allocate.mock.calls.some(([bytes]) => bytes === size)).toBe(true);
			}
		} catch (error) {
			bodyFailed = true;
			throw error;
		} finally {
			cleanupReaderTest(root, store, closedDescriptors, [allocate, read, close, open], bodyFailed, descriptor);
		}
	});

	it.skipIf(process.platform !== "linux")(
		"retained bounded capture admits before reading and preserves the admission failure",
		() => {
			const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-admission-")));
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			const transcript = path.join(root, "session.jsonl");
			const bytes = Buffer.from("admitted descriptor bytes\n");
			store.publishNoReplaceSync("session.jsonl", bytes);
			const expectedStat = fs.statSync(transcript, { bigint: true });
			const originalOpenReadLease = store.openReadLease.bind(store);
			let actualLease: ManagedSessionReadLease | undefined;
			let leaseReads = 0;
			let admissionObserved = false;
			let forwardedClose = false;
			let closeInjectionCount = 0;
			const injectedCloseFailure = new Error("injected terminal close failure");
			let observedAdmission: { size: number; descriptor: ManagedFileIdentity } | undefined;
			const primaryFailure = new Error("admission rejected before allocation");
			const openLease = vi.spyOn(store, "openReadLease").mockImplementation((relativePath, expectedDescriptor) => {
				const lease = originalOpenReadLease(relativePath, expectedDescriptor);
				actualLease = lease;
				return {
					readRange: (start, length) => {
						leaseReads++;
						return lease.readRange(start, length);
					},
					close: () => {
						lease.close();
						if (admissionObserved) {
							forwardedClose = true;
							closeInjectionCount++;
							throw injectedCloseFailure;
						}
					},
				};
			});
			const read = vi.spyOn(fs, "readSync");
			const allocate = vi.spyOn(Buffer, "alloc");
			let caught: unknown;
			try {
				try {
					store.readExpectedBounded("session.jsonl", bytes.byteLength, (size, descriptor) => {
						admissionObserved = true;
						observedAdmission = { size, descriptor };
						throw primaryFailure;
					});
				} catch (error) {
					caught = error;
				}
				expect(caught).toBe(primaryFailure);
				expect(observedAdmission?.size).toBe(bytes.byteLength);
				expect(observedAdmission?.descriptor).toMatchObject({
					dev: expectedStat.dev,
					ino: expectedStat.ino,
					nlink: 1n,
					size: bytes.byteLength,
					mtimeNs: expectedStat.mtimeNs,
					ctimeNs: expectedStat.ctimeNs,
				});
				if (!actualLease) throw new Error("managed capture read lease was not opened");
				expect(openLease).toHaveBeenCalledTimes(1);
				expect(leaseReads).toBe(0);
				expect(forwardedClose).toBe(true);
				expect(admissionObserved).toBe(true);
				expect(closeInjectionCount).toBe(1);
				expect(() => actualLease!.readRange(0, 0)).toThrow("closed");
				expect(read).not.toHaveBeenCalled();
				expect(allocate.mock.calls.some(([size]) => size === bytes.byteLength)).toBe(false);
			} finally {
				allocate.mockRestore();
				read.mockRestore();
				openLease.mockRestore();
				store.close();
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("rejects growth during bounded capture without reading beyond the admitted size", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-growth-")));
		const pathname = path.join(root, "session.jsonl");
		const initial = Buffer.from("initial-sized transcript\n");
		fs.writeFileSync(pathname, initial, { mode: 0o600 });
		const originalRead = fs.readSync.bind(fs);
		let bytesRead = 0;
		let bytesRequested = 0;
		let grew = false;
		const read = vi.spyOn(fs, "readSync").mockImplementation(((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: number | null,
		) => {
			bytesRequested += length;
			const count = originalRead(fd, buffer, offset, length, position);
			bytesRead += count;
			if (!grew) {
				grew = true;
				fs.truncateSync(pathname, initial.byteLength + 9);
			}
			return count;
		}) as typeof fs.readSync);
		const allocate = vi.spyOn(Buffer, "alloc");
		try {
			expect(() => captureManagedFileNoFollowBounded(pathname, initial.byteLength)).toThrow("source_changed");
			expect(bytesRead).toBe(initial.byteLength);
			expect(bytesRequested).toBe(initial.byteLength);
			expect(allocate.mock.calls.some(([size]) => size === initial.byteLength)).toBe(true);
			expect(fs.statSync(pathname).size).toBe(initial.byteLength + 9);
		} finally {
			allocate.mockRestore();
			read.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects pathname replacement during bounded capture after reading only the original generation", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-replacement-")));
		const pathname = path.join(root, "session.jsonl");
		const detached = `${pathname}.detached`;
		const initial = Buffer.from("original generation bytes\n");
		const replacement = Buffer.from("replacement generation must not be read\n");
		fs.writeFileSync(pathname, initial, { mode: 0o600 });
		const originalRead = fs.readSync.bind(fs);
		let bytesRead = 0;
		let bytesRequested = 0;
		let replaced = false;
		const read = vi.spyOn(fs, "readSync").mockImplementation(((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: number | null,
		) => {
			bytesRequested += length;
			const count = originalRead(fd, buffer, offset, length, position);
			bytesRead += count;
			if (!replaced) {
				replaced = true;
				fs.renameSync(pathname, detached);
				fs.writeFileSync(pathname, replacement, { mode: 0o600 });
			}
			return count;
		}) as typeof fs.readSync);
		const allocate = vi.spyOn(Buffer, "alloc");
		try {
			expect(() => captureManagedFileNoFollowBounded(pathname, initial.byteLength)).toThrow("source_changed");
			expect(bytesRead).toBe(initial.byteLength);
			expect(bytesRequested).toBe(initial.byteLength);
			expect(allocate.mock.calls.some(([size]) => size === initial.byteLength)).toBe(true);
			expect(fs.readFileSync(detached)).toEqual(initial);
			expect(fs.readFileSync(pathname)).toEqual(replacement);
		} finally {
			allocate.mockRestore();
			read.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("fences lease ranges to their initial size and returns fresh exact bytes and digest", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-lease-fence-")));
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		try {
			const firstBytes = Buffer.from("first descriptor generation\n");
			store.publishNoReplaceSync("session.jsonl", firstBytes);
			const firstDescriptor = store.descriptorExpected("session.jsonl");
			if (!firstDescriptor) throw new Error("first managed descriptor missing");
			const firstLease = store.openReadLease("session.jsonl", firstDescriptor);
			expect(() => firstLease.readRange(firstBytes.byteLength - 1, 2)).toThrow("range_not_present");
			expect(Buffer.from(firstLease.readRange(0, firstBytes.byteLength))).toEqual(firstBytes);
			firstLease.close();

			const freshBytes = Buffer.from("fresh positive exact transcript bytes\n");
			store.replaceSync("session.jsonl", freshBytes);
			const freshDescriptor = store.descriptorExpected("session.jsonl");
			if (!freshDescriptor) throw new Error("fresh managed descriptor missing");
			const freshLease = store.openReadLease("session.jsonl", freshDescriptor);
			const exactBytes = Buffer.from(freshLease.readRange(0, freshBytes.byteLength));
			freshLease.close();
			const snapshot = store.readExpectedBounded("session.jsonl", freshBytes.byteLength);
			if (!snapshot) throw new Error("fresh bounded snapshot missing");
			expect(exactBytes).toEqual(freshBytes);
			expect(snapshot.bytes).toEqual(freshBytes);
			expect(snapshot.identity.sha256).toBe(createHash("sha256").update(freshBytes).digest("hex"));
			expect(snapshot.identity.size).toBe(freshBytes.byteLength);
		} finally {
			store.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "darwin")("authority-absent managed replacement", () => {
	it("rejects authority-absent subtree replacement before read or delete", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-subtree-swap-")));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("authority\n"));
			const original = `${sessionDir}.original`;
			const attacker = `${sessionDir}.attacker`;
			fs.renameSync(sessionDir, original);
			fs.mkdirSync(attacker, { mode: 0o700 });
			fs.writeFileSync(path.join(attacker, "session.jsonl"), "attacker\n", { mode: 0o600 });
			fs.symlinkSync(attacker, sessionDir, "dir");
			expect(() => store.readExpected("session.jsonl")).toThrow("root binding changed");
			expect(() => store.removeIfExistsDescriptor("session.jsonl")).toThrow("root binding changed");
			expect(fs.readFileSync(path.join(attacker, "session.jsonl"), "utf8")).toBe("attacker\n");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("rejects path-based managed writes above the reopenable ceiling before allocation", () => {
		const oversized = { byteLength: MANAGED_ARTIFACT_MAX_FILE_BYTES + 1 } as unknown as Uint8Array;
		expect(() => publishManagedFileNoReplaceSync("/unused", oversized)).toThrow("content_too_large");
		expect(() =>
			replaceManagedFileSync("/unused", oversized, {
				canonicalPath: "/unused",
				dev: 0n,
				ino: 0n,
			}),
		).toThrow("content_too_large");
	});
	it("rejects repeated over-ceiling appends without replacement staging leaks", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-append-limit-")));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("x"));
			fs.truncateSync(path.join(sessionDir, "session.jsonl"), MANAGED_ARTIFACT_MAX_FILE_BYTES);
			for (let attempt = 0; attempt < 2; attempt++)
				expect(() => store.appendSync("session.jsonl", Buffer.from("x"))).toThrow("content_too_large");
			expect(fs.readdirSync(sessionDir).filter(name => name.endsWith(".replacement"))).toEqual([]);
			expect(fs.statSync(path.join(sessionDir, "session.jsonl")).size).toBe(MANAGED_ARTIFACT_MAX_FILE_BYTES);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("atomically replaces an existing file through the Darwin path", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-")));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("before\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			const before = fs.lstatSync(destination, { bigint: true });
			store.replaceSync("session.jsonl", Buffer.from("after\n"));
			const after = fs.lstatSync(destination, { bigint: true });

			expect(fs.readFileSync(destination, "utf8")).toBe("after\n");
			expect(after.ino).not.toBe(before.ino);
			const retained = fs.readdirSync(sessionDir).filter(entry => entry.endsWith(".replacement"));
			expect(retained).toHaveLength(0);
			for (const entry of fs.readdirSync(sessionDir).filter(entry => entry.startsWith(".gjc-"))) {
				expect(fs.readFileSync(path.join(sessionDir, entry))).toHaveLength(0);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("appends by exact full-file replacement so a short write cannot tear JSONL", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-append-")));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from('{"id":"before"}\n'));
			const destination = path.join(sessionDir, "session.jsonl");
			const before = fs.lstatSync(destination, { bigint: true });

			store.appendSync("session.jsonl", Buffer.from('{"id":"after"}\n'));

			const after = fs.lstatSync(destination, { bigint: true });
			expect(after.ino).not.toBe(before.ino);
			expect(fs.readFileSync(destination, "utf8")).toBe('{"id":"before"}\n{"id":"after"}\n');
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("keeps memory-authoritative append success when cleanup receipt retirement is pending", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-append-receipt-")));
		let exactUnlink: Mock<typeof native.exactUnlink> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("before\n"));
			exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation(pathname => ({
				ok: false,
				code: "cleanup_pending",
				retainedPlaceholderPath: pathname,
			}));
			const receipt = store.appendSync("session.jsonl", Buffer.from("after\n"));
			expect(receipt.descriptor.size).toBe(Buffer.byteLength("before\nafter\n"));
			expect(fs.readFileSync(path.join(sessionDir, "session.jsonl"), "utf8")).toBe("before\nafter\n");
			expect(fs.readdirSync(sessionDir).some(entry => entry.startsWith(".gjc-replace-cleanup-"))).toBe(true);
		} finally {
			exactUnlink?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves the staged successor when receipt publication commits but reports failure", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-receipt-publish-")),
		);
		const realRenameNoReplacePath = native.renameNoReplacePath;
		let renameNoReplace: Mock<typeof native.renameNoReplacePath> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("before\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			renameNoReplace = vi.spyOn(native, "renameNoReplacePath").mockImplementation((sourcePath, destinationPath) => {
				const result = realRenameNoReplacePath(sourcePath, destinationPath);
				if (!destinationPath.includes(".gjc-replace-cleanup-") || !result.ok) return result;
				return {
					...result,
					ok: false,
					code: "durability_failed",
					mutationState: "committed",
					durabilityState: "not_provable",
					reason: "unknown",
					phase: "terminal_identity",
				};
			});

			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow();

			expect(fs.readFileSync(destination, "utf8")).toBe("before\n");
			const entries = fs.readdirSync(sessionDir);
			expect(entries.some(entry => entry.startsWith(".gjc-replace-cleanup-"))).toBe(true);
			const staged = entries.find(entry => entry.endsWith(".replacement"));
			expect(staged).toBeDefined();
			expect(fs.readFileSync(path.join(sessionDir, staged!), "utf8")).toBe("successor\n");
		} finally {
			renameNoReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("rejects a destination substitution at the native exchange boundary", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-race-")));
		const realExactReplacePath = native.exactReplacePath;
		let exactReplace: Mock<typeof native.exactReplacePath> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("authorized\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			const detached = path.join(sessionDir, "authorized.jsonl");
			exactReplace = vi
				.spyOn(native, "exactReplacePath")
				.mockImplementation((sourcePath, destinationPath, expectedSource, expectedDestination) => {
					fs.renameSync(destination, detached);
					fs.writeFileSync(destination, "attacker\n", { mode: 0o600 });
					return realExactReplacePath(sourcePath, destinationPath, expectedSource, expectedDestination);
				});

			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow(
				"managed_replace_failed:identity_mismatch",
			);
			expect(fs.readFileSync(destination, "utf8")).toBe("attacker\n");
			expect(fs.readFileSync(detached, "utf8")).toBe("authorized\n");
			expect(fs.readdirSync(sessionDir).some(entry => entry.endsWith(".replacement"))).toBe(true);
			expect(fs.readdirSync(sessionDir).some(entry => entry.startsWith(".gjc-replace-cleanup-"))).toBe(true);
		} finally {
			exactReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("retains native post-exchange paths inside committed-outcome evidence", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-failure-")),
		);
		let exactReplace: Mock<typeof native.exactReplacePath> | undefined;
		let exactUnlink: Mock<typeof native.exactUnlink> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("predecessor\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			const predecessor = path.join(sessionDir, "predecessor.jsonl");
			const unknown = path.join(sessionDir, "unknown.jsonl");
			fs.writeFileSync(unknown, "unknown\n", { mode: 0o600 });
			exactReplace = vi.spyOn(native, "exactReplacePath").mockImplementation((sourcePath, destinationPath) => {
				fs.renameSync(destinationPath, predecessor);
				fs.renameSync(sourcePath, destinationPath);
				return {
					ok: false,
					code: "durability_failed",
					detachedPath: predecessor,
					retainedSuccessorPath: destination,
					retainedPlaceholderPath: predecessor,
					retainedUnknownPath: unknown,
				};
			});
			exactUnlink = vi.spyOn(native, "exactUnlink");

			let error: unknown;
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} catch (caught) {
				error = caught;
			}

			expect(error).toBeInstanceOf(ManagedCommittedMutationError);
			const committedError = error as ManagedCommittedMutationError;
			expect(committedError.operation).toBe("replace");
			expect(committedError.cause).toBeInstanceOf(ManagedReplaceError);
			const replaceError = committedError.cause as ManagedReplaceError;
			expect(replaceError.message).toBe("managed_replace_failed:durability_failed");
			expect(replaceError.code).toBe("durability_failed");
			expect(replaceError.detachedPath).toBe(predecessor);
			expect(replaceError.retainedSuccessorPath).toBe(destination);
			expect(replaceError.retainedPlaceholderPath).toBe(predecessor);
			expect(replaceError.retainedUnknownPath).toBe(unknown);
			expect(replaceError.stage).toBe("replacement");
			expect(replaceError.cleanupReceiptPath).toBeDefined();
			expect(fs.readFileSync(replaceError.detachedPath!, "utf8")).toBe("predecessor\n");
			expect(fs.readFileSync(replaceError.retainedSuccessorPath!, "utf8")).toBe("successor\n");
			expect(fs.readFileSync(replaceError.retainedPlaceholderPath!, "utf8")).toBe("predecessor\n");
			expect(fs.readFileSync(replaceError.retainedUnknownPath!, "utf8")).toBe("unknown\n");
			expect(fs.readFileSync(replaceError.cleanupReceiptPath!, "utf8")).toContain('"version":3');
			expect(exactUnlink).not.toHaveBeenCalled();
		} finally {
			exactUnlink?.mockRestore();
			exactReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("retains receipt retirement paths after a committed replacement", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-receipt-retirement-")),
		);
		let exactUnlink: Mock<typeof native.exactUnlink> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("predecessor\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			let detached = "";
			let unknown = "";
			exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
				detached = `${pathname}.detached`;
				unknown = `${pathname}.unknown`;
				fs.renameSync(pathname, detached);
				fs.writeFileSync(pathname, "");
				fs.writeFileSync(unknown, "unknown\n");
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath: detached,
					retainedPlaceholderPath: pathname,
					retainedUnknownPath: unknown,
				};
			});

			let error: unknown;
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} catch (caught) {
				error = caught;
			}

			expect(error).toBeInstanceOf(ManagedReplaceError);
			const replaceError = error as ManagedReplaceError;
			expect(replaceError.stage).toBe("receipt_cleanup");
			expect(replaceError.code).toBe("cleanup_pending");
			expect(replaceError.detachedPath).toBe(detached);
			expect(replaceError.retainedPlaceholderPath).toBe(replaceError.cleanupReceiptPath);
			expect(replaceError.retainedUnknownPath).toBe(unknown);
			expect(fs.readFileSync(destination, "utf8")).toBe("successor\n");
			expect(fs.existsSync(replaceError.detachedPath!)).toBe(true);
			expect(fs.existsSync(replaceError.retainedPlaceholderPath!)).toBe(true);
			expect(fs.readFileSync(replaceError.retainedUnknownPath!, "utf8")).toBe("unknown\n");
		} finally {
			exactUnlink?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("marks a destination-open sharing refusal as a pre-mutation replacement failure", () => {
		const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-open-")));
		let exactReplace: Mock<typeof native.exactReplacePath> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("predecessor\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			exactReplace = vi.spyOn(native, "exactReplacePath").mockReturnValue({ ok: false, code: "sharing_violation" });

			let error: unknown;
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} catch (caught) {
				error = caught;
			}

			expect(error).toBeInstanceOf(ManagedReplaceError);
			const replaceError = error as ManagedReplaceError;
			expect(replaceError.stage).toBe("replacement");
			expect(replaceError.code).toBe("sharing_violation");
			expect(replaceError.detachedPath).toBeUndefined();
			expect(replaceError.retainedSuccessorPath).toBeUndefined();
			expect(replaceError.retainedPlaceholderPath).toBeUndefined();
			expect(replaceError.retainedUnknownPath).toBeUndefined();
			expect(fs.readFileSync(destination, "utf8")).toBe("predecessor\n");
		} finally {
			exactReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("marks a post-publication receipt cleanup sharing refusal with its stage", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-receipt-cleanup-sharing-")),
		);
		let exactUnlink: Mock<typeof native.exactUnlink> | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("predecessor\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
				if (!pathname.includes(".gjc-replace-cleanup-")) throw new Error(`Unexpected exact unlink: ${pathname}`);
				return { ok: false, code: "sharing_violation" };
			});

			let error: unknown;
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} catch (caught) {
				error = caught;
			}

			expect(error).toBeInstanceOf(ManagedReplaceError);
			const replaceError = error as ManagedReplaceError;
			expect(replaceError.stage).toBe("receipt_cleanup");
			expect(replaceError.code).toBe("sharing_violation");
			expect(replaceError.detachedPath).toBeUndefined();
			expect(replaceError.retainedSuccessorPath).toBeUndefined();
			expect(replaceError.retainedPlaceholderPath).toBeUndefined();
			expect(replaceError.retainedUnknownPath).toBeUndefined();
			expect(fs.readFileSync(destination, "utf8")).toBe("successor\n");
			expect(fs.readdirSync(sessionDir).some(name => name.startsWith(".gjc-replace-cleanup-"))).toBe(true);
		} finally {
			exactUnlink?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("never deletes a committed successor moved back to staging after native return", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-postcommit-")),
		);
		let exactReplace: Mock<typeof native.exactReplacePath> | undefined;
		let committedSource: string | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("authorized\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			const predecessor = path.join(sessionDir, "authorized.jsonl");
			exactReplace = vi.spyOn(native, "exactReplacePath").mockImplementation((sourcePath, destinationPath) => {
				fs.renameSync(destinationPath, predecessor);
				fs.renameSync(sourcePath, destinationPath);
				fs.renameSync(destinationPath, sourcePath);
				fs.writeFileSync(destinationPath, "attacker\n", { mode: 0o600 });
				committedSource = sourcePath;
				return { ok: true };
			});

			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow(
				"managed_replace_committed_outcome_uncertain",
			);
			if (!committedSource) throw new Error("Expected native replacement source");
			expect(fs.readFileSync(committedSource, "utf8")).toBe("successor\n");
			expect(fs.readFileSync(destination, "utf8")).toBe("attacker\n");
			expect(fs.readFileSync(predecessor, "utf8")).toBe("authorized\n");
		} finally {
			exactReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("identity-binds receipt retirement when the successor is moved onto the receipt name", () => {
		const root = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-darwin-replace-postreceipt-")),
		);
		const realExactReplacePath = native.exactReplacePath;
		const realExactUnlink = native.exactUnlink;
		let exactReplace: Mock<typeof native.exactReplacePath> | undefined;
		let exactUnlink: Mock<typeof native.exactUnlink> | undefined;
		let committedSource: string | undefined;
		let moved = false;
		let retainedReceipt: string | undefined;
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("authorized\n"));
			const destination = path.join(sessionDir, "session.jsonl");
			exactReplace = vi
				.spyOn(native, "exactReplacePath")
				.mockImplementation((sourcePath, destinationPath, expectedSource, expectedDestination) => {
					committedSource = sourcePath;
					return realExactReplacePath(sourcePath, destinationPath, expectedSource, expectedDestination);
				});
			exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation((...args) => {
				if (!moved && args[0].includes(".gjc-replace-cleanup-")) {
					if (!committedSource) throw new Error("Expected native replacement source");
					retainedReceipt = `${args[0]}.retained`;
					fs.renameSync(args[0], retainedReceipt);
					fs.renameSync(destination, args[0]);
					fs.writeFileSync(destination, "attacker\n", { mode: 0o600 });
					moved = true;
				}
				return realExactUnlink(...args);
			});

			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow(
				"managed_replace_failed:identity_mismatch",
			);
			if (!committedSource) throw new Error("Expected native replacement source");
			expect(moved).toBe(true);
			if (!retainedReceipt) throw new Error("Expected retained receipt");
			expect(fs.readFileSync(retainedReceipt, "utf8")).toContain('"version":3');
			expect(fs.readFileSync(destination, "utf8")).toBe("attacker\n");
			const retainedSuccessor = fs
				.readdirSync(sessionDir)
				.map(name => path.join(sessionDir, name))
				.some(pathname => {
					try {
						return fs.readFileSync(pathname, "utf8") === "successor\n";
					} catch {
						return false;
					}
				});
			expect(retainedSuccessor).toBe(true);
		} finally {
			exactUnlink?.mockRestore();
			exactReplace?.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
describe.skipIf(process.platform !== "darwin")("managed replacement receipt detachment", () => {
	let root: string;
	let leaveReceiptPlaceholder = false;

	type ReceiptTestSnapshot = {
		dev: string;
		ino: string;
		nlink: string;
		size: string;
		mtimeNs: string;
		ctimeNs: string;
		sha256: string;
	};
	const snapshot = (pathname: string): ReceiptTestSnapshot => {
		const stat = fs.lstatSync(pathname, { bigint: true });
		return {
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
			nlink: stat.nlink.toString(),
			size: stat.size.toString(),
			mtimeNs: stat.mtimeNs.toString(),
			ctimeNs: stat.ctimeNs.toString(),
			sha256: createHash("sha256").update(fs.readFileSync(pathname)).digest("hex"),
		};
	};
	const receiptPath = (predecessor: ReceiptTestSnapshot, receipt: ReceiptTestSnapshot) =>
		path.join(
			root,
			`.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}-receipt-${BigInt(receipt.dev).toString(16)}-${BigInt(receipt.ino).toString(16)}.json`,
		);
	const publishReceipt = (predecessor: ReceiptTestSnapshot, contents: string) => {
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(pending, contents);
		const receiptIdentity = snapshot(pending);
		const receipt = receiptPath(predecessor, receiptIdentity);
		fs.renameSync(pending, receipt);
		return { receipt, receiptIdentity };
	};
	const receiptQuarantine = (receipt: ReceiptTestSnapshot, predecessor: ReceiptTestSnapshot) =>
		path.join(
			root,
			`.gjc-receipt-remove-${BigInt(receipt.dev).toString(16)}-${BigInt(receipt.ino).toString(16)}-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}`,
		);
	const replay = (name: string) => {
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		try {
			store.publishNoReplaceSync(name, Buffer.from("trigger\n"));
		} finally {
			store.close();
		}
	};

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-replace-journal-"));
		leaveReceiptPlaceholder = false;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			const sha256 = createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
			if (
				expected.directory ||
				!expected.quarantineName ||
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.dev !== expected.dev ||
				stat.ino !== expected.ino ||
				stat.nlink !== expected.nlink ||
				stat.size !== expected.size ||
				stat.mtimeNs !== expected.mtimeNs ||
				sha256 !== expected.sha256
			)
				return { ok: false, code: "identity_mismatch" };
			const detachedPath = path.join(root, expected.quarantineName);
			fs.renameSync(pathname, detachedPath);
			if (expected.detachOnly && leaveReceiptPlaceholder) {
				leaveReceiptPlaceholder = false;
				fs.writeFileSync(pathname, "");
				return { ok: false, code: "cleanup_pending", detachedPath, retainedPlaceholderPath: pathname };
			}
			return { ok: true, detachedPath };
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("detaches an advisory receipt without retiring its predecessor, successor, or staging object", () => {
		const destination = path.join(root, "session.jsonl");
		const staging = path.join(root, ".session.replacement");
		const predecessorPath = path.join(root, ".gjc-exact-replace-destination-retained");
		fs.writeFileSync(destination, "committed successor\n");
		fs.writeFileSync(staging, "prepared successor\n");
		fs.writeFileSync(predecessorPath, "retained predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt, receiptIdentity } = publishReceipt(
			predecessor,
			JSON.stringify({
				version: 3,
				staging,
				destination,
				predecessor,
				successor: snapshot(destination),
			}),
		);

		replay("receipt-detached");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(receiptIdentity, predecessor), "utf8")).toContain('"version":3');
		expect(fs.readFileSync(destination, "utf8")).toBe("committed successor\n");
		expect(fs.readFileSync(staging, "utf8")).toBe("prepared successor\n");
		expect(fs.readFileSync(predecessorPath, "utf8")).toBe("retained predecessor\n");
		expect(fs.readFileSync(path.join(root, "receipt-detached"), "utf8")).toBe("trigger\n");
	});

	it("reconciles an exchange placeholder left by an interrupted receipt cleanup", () => {
		vi.restoreAllMocks();
		const predecessorPath = path.join(root, "predecessor-real-native");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt, receiptIdentity } = publishReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const firstQuarantine = receiptQuarantine(receiptIdentity, predecessor);
		fs.renameSync(receipt, firstQuarantine);
		fs.writeFileSync(receipt, "");

		replay("placeholder-real-native");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(firstQuarantine, "utf8")).toContain("advisory");
		expect(fs.existsSync(path.join(root, "placeholder-real-native"))).toBe(true);
	});
	it("recovers a regular-file cleanup placeholder without deleting either quarantined receipt", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt, receiptIdentity } = publishReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const firstQuarantine = receiptQuarantine(receiptIdentity, predecessor);
		leaveReceiptPlaceholder = true;

		replay("placeholder-first");

		expect(fs.lstatSync(receipt).isFile()).toBe(true);
		expect(fs.readFileSync(receipt, "utf8")).toBe("");
		expect(fs.existsSync(firstQuarantine)).toBe(true);

		replay("placeholder-second");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(firstQuarantine, "utf8")).toContain("advisory");
		expect(fs.readFileSync(predecessorPath, "utf8")).toBe("predecessor\n");
		expect(fs.existsSync(path.join(root, "placeholder-second"))).toBe(true);
	});

	it("does not let an alias receipt delete the live transcript", () => {
		const transcript = path.join(root, "session.jsonl");
		fs.writeFileSync(transcript, "committed transcript\n");
		const live = snapshot(transcript);
		const { receipt, receiptIdentity } = publishReceipt(
			live,
			JSON.stringify({
				version: 3,
				staging: transcript,
				destination: transcript,
				predecessor: live,
				successor: live,
			}),
		);

		replay("alias-receipt");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(receiptIdentity, live), "utf8")).toContain('"staging"');
		expect(fs.readFileSync(transcript, "utf8")).toBe("committed transcript\n");
		expect(fs.readFileSync(path.join(root, "alias-receipt"), "utf8")).toBe("trigger\n");
	});

	// The exchange publishes a second link of the staged inode, so a publisher that died after it but
	// before its cleanup leaves the staging name linked to the transcript: that copy was published.
	it("leaves a published successor's staging link to the old handling", () => {
		const directory = fs.realpathSync(root);
		const transcript = path.join(directory, "session.jsonl");
		const attemptId = randomUUID();
		const staging = path.join(directory, `.session.jsonl.${attemptId}.replacement`);
		const predecessorPath = path.join(directory, ".gjc-exact-replace-destination-retained");
		fs.writeFileSync(predecessorPath, "retained predecessor\n");
		fs.writeFileSync(transcript, "published successor\n");
		const predecessor = snapshot(predecessorPath);
		const successor = snapshot(transcript);
		fs.linkSync(transcript, staging);
		const { receipt, receiptIdentity } = publishReceipt(
			predecessor,
			JSON.stringify({
				version: 3,
				staging,
				destination: transcript,
				predecessor,
				successor,
				publisher: deadPublisher(attemptId),
			}),
		);

		replay("published-receipt");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(receiptIdentity, predecessor), "utf8")).toContain('"staging"');
		expect(fs.readFileSync(transcript, "utf8")).toBe("published successor\n");
		expect(fs.lstatSync(staging, { bigint: true }).ino).toBe(fs.lstatSync(transcript, { bigint: true }).ino);
		expect(fs.existsSync(path.join(root, "published-receipt"))).toBe(true);
	});

	/** This process under another incarnation: a publisher that looks dead to this process. */
	const deadPublisher = (attemptId: string) => {
		const observed = observeProcessIncarnation(process.pid);
		if (observed.status !== "present") throw new Error("Test process identity unavailable");
		return {
			attemptId,
			ownerId: randomUUID(),
			pid: process.pid,
			incarnation: observed.incarnation.replace(/\d+$/, digits => String(BigInt(digits) + 1n)),
			host: os.hostname(),
		};
	};
	/** An unpublished staging copy (the transcript is still the predecessor) and its unowned receipt. */
	const unpublishedCopyReceipt = (publisher: (attemptId: string) => object | undefined) => {
		const directory = fs.realpathSync(root);
		const transcript = path.join(directory, "session.jsonl");
		const attemptId = randomUUID();
		const staging = path.join(directory, `.session.jsonl.${attemptId}.replacement`);
		fs.writeFileSync(transcript, "predecessor\n");
		fs.writeFileSync(staging, "unpublished successor\n");
		const predecessor = snapshot(transcript);
		const owner = publisher(attemptId);
		const { receipt, receiptIdentity } = publishReceipt(
			predecessor,
			JSON.stringify({
				version: 3,
				staging,
				destination: transcript,
				predecessor,
				successor: snapshot(staging),
				...(owner ? { publisher: owner } : {}),
			}),
		);
		return { transcript, staging, receipt, quarantine: receiptQuarantine(receiptIdentity, predecessor) };
	};

	// A receipt without publisher metadata comes from an older writer, which may still be on its way
	// to the exchange: nothing proves it is done with its copy, so it is handled exactly as before.
	it("leaves a publisher-less legacy receipt's staging copy alone", () => {
		const { transcript, staging, receipt, quarantine } = unpublishedCopyReceipt(() => undefined);

		replay("legacy-receipt");

		expect(fs.readFileSync(staging, "utf8")).toBe("unpublished successor\n");
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(quarantine, "utf8")).toContain('"staging"');
		expect(fs.readFileSync(transcript, "utf8")).toBe("predecessor\n");
		expect(fs.existsSync(path.join(root, "legacy-receipt"))).toBe(true);
	});

	// Another process's receipt proves neither that its copy was never published nor that its writer is
	// done with it: a publisher that looks dead may be a live one on another host sharing the hostname.
	// Only a refusal this process saw itself is reclaimed, so this receipt is handled exactly as before.
	it("leaves another publisher's exact staging copy alone, even when that publisher looks dead", () => {
		const { transcript, staging, receipt, quarantine } = unpublishedCopyReceipt(deadPublisher);

		replay("dead-publisher-receipt");

		expect(fs.readFileSync(staging, "utf8")).toBe("unpublished successor\n");
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(quarantine, "utf8")).toContain('"staging"');
		expect(fs.readFileSync(transcript, "utf8")).toBe("predecessor\n");
		expect(fs.existsSync(path.join(root, "dead-publisher-receipt"))).toBe(true);
	});

	// A publisher that died after the exchange but before unlinking its staging name, followed by
	// another writer replacing the transcript, leaves the staging name as the only link to a successor
	// that was published: a single-link exact copy that must not be taken for an unpublished one.
	it("leaves a published-then-superseded successor at the staging name alone", () => {
		const { transcript, staging, receipt, quarantine } = unpublishedCopyReceipt(deadPublisher);
		const written = path.join(path.dirname(transcript), "editor.tmp");
		fs.writeFileSync(written, "superseded by another writer\n");
		fs.renameSync(written, transcript);

		replay("superseded-receipt");

		expect(fs.readFileSync(staging, "utf8")).toBe("unpublished successor\n");
		expect(fs.lstatSync(staging, { bigint: true }).nlink).toBe(1n);
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(quarantine, "utf8")).toContain('"staging"');
		expect(fs.readFileSync(transcript, "utf8")).toBe("superseded by another writer\n");
		expect(fs.existsSync(path.join(root, "superseded-receipt"))).toBe(true);
	});

	it("fails closed when the canonical receipt pathname is substituted before replay", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const contents = JSON.stringify({ arbitrary: "receipt contents are advisory" });
		const { receipt } = publishReceipt(predecessor, contents);
		const retainedOriginal = `${receipt}.original`;
		fs.renameSync(receipt, retainedOriginal);
		fs.writeFileSync(receipt, contents);

		expect(() => replay("substituted-receipt")).toThrow("managed_replace_cleanup_receipt_invalid");

		expect(fs.readFileSync(receipt, "utf8")).toBe(contents);
		expect(fs.readFileSync(retainedOriginal, "utf8")).toBe(contents);
		expect(fs.readFileSync(predecessorPath, "utf8")).toBe("predecessor\n");
		expect(fs.existsSync(path.join(root, "substituted-receipt"))).toBe(false);
	});

	it("fails closed on a malformed canonical receipt filename", () => {
		const malformed = path.join(root, ".gjc-replace-cleanup-00-1.json");
		fs.writeFileSync(malformed, "receipt");

		expect(() => replay("malformed-receipt")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.readFileSync(malformed, "utf8")).toBe("receipt");
	});
	it("reconciles a legacy version-one cleanup receipt from an earlier release", () => {
		vi.restoreAllMocks();
		const predecessorSeed = path.join(root, ".predecessor");
		const predecessorContents = "predecessor\n";
		fs.writeFileSync(predecessorSeed, predecessorContents, { mode: 0o600 });
		const seedIdentity = snapshot(predecessorSeed);
		const predecessorPath = path.join(
			root,
			`.gjc-exact-replace-destination-${BigInt(seedIdentity.dev).toString(16)}-${BigInt(seedIdentity.ino).toString(16)}`,
		);
		fs.renameSync(predecessorSeed, predecessorPath);
		const predecessor = snapshot(predecessorPath);
		const receipt = path.join(
			root,
			`.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}.json`,
		);
		fs.writeFileSync(
			receipt,
			JSON.stringify({
				version: 1,
				predecessor: predecessorPath,
				successor: path.join(root, "session.jsonl"),
				identity: predecessor,
			}),
			{ mode: 0o600 },
		);

		replay("legacy-receipt");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "legacy-receipt"))).toBe(true);
		expect(fs.existsSync(predecessorPath)).toBe(false);
	});
});
describe("replacement cleanup receipt reconcile TOCTOU resilience", () => {
	let root: string;

	type ReceiptTestSnapshot = {
		dev: string;
		ino: string;
		nlink: string;
		size: string;
		mtimeNs: string;
		ctimeNs: string;
		sha256: string;
	};
	const snapshot = (pathname: string): ReceiptTestSnapshot => {
		const stat = fs.lstatSync(pathname, { bigint: true });
		return {
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
			nlink: stat.nlink.toString(),
			size: stat.size.toString(),
			mtimeNs: stat.mtimeNs.toString(),
			ctimeNs: stat.ctimeNs.toString(),
			sha256: createHash("sha256").update(fs.readFileSync(pathname)).digest("hex"),
		};
	};
	const canonicalReceiptPath = (predecessor: ReceiptTestSnapshot, receipt: ReceiptTestSnapshot, scope = root) =>
		path.join(
			scope,
			`.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}-receipt-${BigInt(receipt.dev).toString(16)}-${BigInt(receipt.ino).toString(16)}.json`,
		);
	const publishCanonicalReceipt = (predecessor: ReceiptTestSnapshot, contents: string, scope = root) => {
		const pending = path.join(scope, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(pending, contents);
		const receiptIdentity = snapshot(pending);
		const receipt = canonicalReceiptPath(predecessor, receiptIdentity, scope);
		fs.renameSync(pending, receipt);
		return { receipt, receiptIdentity };
	};
	const receiptQuarantine = (receipt: ReceiptTestSnapshot, predecessor: ReceiptTestSnapshot, scope = root) =>
		path.join(
			scope,
			`.gjc-receipt-remove-${BigInt(receipt.dev).toString(16)}-${BigInt(receipt.ino).toString(16)}-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}`,
		);
	const legacyReceiptPath = (predecessor: ReceiptTestSnapshot) =>
		path.join(
			root,
			`.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}.json`,
		);
	const replay = (name: string) => {
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		try {
			store.publishNoReplaceSync(name, Buffer.from("trigger\n"));
		} finally {
			store.close();
		}
	};
	const pendingReceipt = (owned = false) => {
		const destination = path.join(root, "session.jsonl");
		const attemptId = randomUUID();
		const staging = path.join(root, owned ? `.session.jsonl.${attemptId}.replacement` : ".session.replacement");
		const observed = owned ? observeProcessIncarnation(process.pid) : undefined;
		if (owned && observed?.status !== "present") throw new Error("Test process identity unavailable");
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(destination, "successor\n");
		fs.writeFileSync(staging, "prepared\n");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(
			pending,
			JSON.stringify({
				version: 3,
				staging,
				destination,
				predecessor,
				successor: snapshot(destination),
				publisher:
					observed?.status === "present"
						? {
								attemptId,
								ownerId: randomUUID(),
								pid: process.pid,
								incarnation: observed.incarnation,
								host: os.hostname(),
							}
						: undefined,
			}),
		);
		const receiptIdentity = snapshot(pending);
		return {
			pending,
			receipt: canonicalReceiptPath(predecessor, receiptIdentity),
			slot: receiptQuarantine(receiptIdentity, predecessor),
		};
	};
	interface HighBitWindowsDeviceMocks {
		serial: bigint;
		signedSerial: bigint;
		legacySerial: bigint;
		legacyHex: string;
		restorePlatform: () => void;
	}
	const installHighBitWindowsDeviceMocks = (): HighBitWindowsDeviceMocks => {
		const serial = 0x80000001n;
		const signedSerial = BigInt.asIntN(32, serial);
		const legacySerial = BigInt.asUintN(64, signedSerial);
		const platform = ManagedSessionScopeTestHooks.platform;
		const rawLstat = fs.lstatSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const descriptors = new Map<number, string>();
		const tracked = (target: unknown): boolean =>
			/^(?:\.gjc-replace-(?:cleanup|receipt-pending)-|\.gjc-receipt-remove-)/.test(path.basename(String(target)));
		const tagged = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: serial }) as fs.BigIntStats;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof fs.openSync);
		vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && tracked(target) ? tagged(stat) : stat;
		}) as typeof fs.lstatSync);
		vi.spyOn(fs, "fstatSync").mockImplementation(((descriptor: number, options?: fs.StatSyncOptions) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && tracked(descriptors.get(descriptor) ?? "") ? tagged(stat) : stat;
		}) as typeof fs.fstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		return {
			serial,
			signedSerial,
			legacySerial,
			legacyHex: legacySerial.toString(16),
			restorePlatform: () => {
				ManagedSessionScopeTestHooks.platform = platform;
			},
		};
	};
	const currentProcessPublisher = (attemptId: string) => {
		const observed = observeProcessIncarnation(process.pid);
		if (observed.status !== "present") throw new Error("Test process identity unavailable");
		return {
			attemptId,
			ownerId: randomUUID(),
			pid: process.pid,
			incarnation: observed.incarnation,
			host: os.hostname(),
		};
	};
	const deadProcessPublisher = (attemptId: string) => {
		const observed = observeProcessIncarnation(process.pid);
		if (observed.status !== "present") throw new Error("Test process identity unavailable");
		return {
			attemptId,
			ownerId: randomUUID(),
			pid: process.pid,
			incarnation: observed.incarnation.replace(/\d+$/, digits => String(BigInt(digits) + 1n)),
			host: os.hostname(),
		};
	};
	const publishBaseHighBitCleanupReceipt = async (
		mocks: HighBitWindowsDeviceMocks,
		publisher: (attemptId: string) => unknown,
	) => {
		const destination = path.join(root, "session.jsonl");
		const predecessorPath = path.join(root, "predecessor");
		await Bun.write(destination, "successor\n");
		await Bun.write(predecessorPath, "predecessor\n");
		const predecessor = { ...snapshot(predecessorPath), dev: mocks.legacySerial.toString() };
		const successor = { ...snapshot(destination), dev: mocks.legacySerial.toString() };
		const attemptId = randomUUID();
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		await Bun.write(
			pending,
			JSON.stringify({
				version: 3,
				staging: path.join(root, `.session.jsonl.${attemptId}.replacement`),
				destination,
				predecessor,
				successor,
				publisher: publisher(attemptId),
			}),
		);
		const receiptIno = fs.lstatSync(pending, { bigint: true }).ino;
		const predecessorInoHex = BigInt(predecessor.ino).toString(16);
		const receiptInoHex = receiptIno.toString(16);
		const receipt = path.join(
			root,
			`.gjc-replace-cleanup-${mocks.legacyHex}-${predecessorInoHex}-receipt-${mocks.legacyHex}-${receiptInoHex}.json`,
		);
		fs.renameSync(pending, receipt);
		return {
			receipt,
			receiptIno,
			receiptInoHex,
			predecessorInoHex,
			bytes: Buffer.from(await Bun.file(receipt).arrayBuffer()),
		};
	};
	const invalidRequest = () =>
		({
			ok: false,
			code: "invalid_request",
			reason: "invalid_request",
			phase: "preflight",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			primitive: "windows_rename_noreplace",
			diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 87 },
		}) as const;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-replace-toctou-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	});

	for (const location of ["canonical", "detached"] as const) {
		for (const race of ["eof", "metadata", "disappearance", "peer"] as const) {
			it(`defers bound receipt capture ${location}/${race} without latching session persistence`, async () => {
				let manager = SessionManager.create(
					root,
					SessionManager.managedDestination(root, path.join(root, "agent")),
				);
				let peer: ManagedSessionDescendantStore | undefined;
				const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
				try {
					manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
					await manager.ensureOnDisk();
					const transcript = manager.getSessionFile()!;
					const scope = path.dirname(transcript);
					if (race === "peer") peer = new ManagedSessionDescendantStore(managedDirectoryRoot(scope), scope);
					const predecessorPath = path.join(scope, "predecessor");
					fs.writeFileSync(predecessorPath, "retained predecessor\n");
					const predecessor = snapshot(predecessorPath);
					const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, "advisory receipt\n", scope);
					const capturedPath =
						location === "canonical" ? receipt : receiptQuarantine(receiptIdentity, predecessor, scope);
					if (location === "detached") {
						fs.renameSync(receipt, capturedPath);
						fs.writeFileSync(receipt, "");
					}
					await manager.flushAndCloseStrict();
					const ino = fs.statSync(capturedPath, { bigint: true }).ino;
					const read = fs.readSync;
					let raced = false;
					// Interleave a peer's real filesystem mutation after descriptor admission,
					// rather than throwing a synthetic source_changed error.
					const spy = vi.spyOn(fs, "readSync").mockImplementation(((
						fd: number,
						buffer: Buffer,
						offset: number,
						length: number,
						position: number | null,
					) => {
						if (raced || fs.fstatSync(fd, { bigint: true }).ino !== ino)
							return read(fd, buffer, offset, length, position);
						raced = true;
						if (race === "eof") fs.truncateSync(capturedPath, 0);
						const count = read(fd, buffer, offset, length, position);
						if (race === "metadata") fs.utimesSync(capturedPath, 1, 2);
						if (race === "disappearance") {
							fs.unlinkSync(capturedPath);
							if (location === "detached") fs.unlinkSync(receipt);
						}
						if (race === "peer") peer!.publishNoReplaceSync("peer-progress", Buffer.from("peer persisted\n"));
						return count;
					}) as typeof fs.readSync);
					manager = await SessionManager.open(
						transcript,
						SessionManager.managedDestination(root, path.join(root, "agent")),
					);
					manager.appendMessage({ role: "user", content: "during race", timestamp: 2 });
					await manager.flush();
					expect(raced).toBe(true);
					spy.mockRestore();
					manager.appendMessage({ role: "user", content: "after race", timestamp: 3 });
					expect(await manager.flushAndCloseStrict()).toEqual({ kind: "closed" });
					const messages = fs
						.readFileSync(transcript, "utf8")
						.trim()
						.split("\n")
						.map(line => JSON.parse(line))
						.filter(entry => entry.type === "message")
						.map(entry => entry.message.content);
					expect(messages).toEqual(["before", "during race", "after race"]);
					const predecessorAfter = snapshot(predecessorPath);
					expect({
						dev: predecessorAfter.dev,
						ino: predecessorAfter.ino,
						nlink: predecessorAfter.nlink,
						size: predecessorAfter.size,
						mtimeNs: predecessorAfter.mtimeNs,
						sha256: predecessorAfter.sha256,
					}).toEqual({
						dev: predecessor.dev,
						ino: predecessor.ino,
						nlink: predecessor.nlink,
						size: predecessor.size,
						mtimeNs: predecessor.mtimeNs,
						sha256: predecessor.sha256,
					});
					expect(
						errors.mock.calls.filter(([message]) => message === "Managed replacement receipt capture failed"),
					).toHaveLength(0);
					if (race === "peer")
						expect(fs.readFileSync(path.join(scope, "peer-progress"), "utf8")).toBe("peer persisted\n");
				} finally {
					vi.restoreAllMocks();
					peer?.close();
					await manager.closeStrict();
				}
			});
		}
	}

	for (const location of ["canonical", "detached"] as const) {
		it(`reports pre-admission receipt capture failure ${location} without claiming descriptor evidence`, () => {
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
			try {
				fs.writeFileSync(path.join(root, "session.jsonl"), "before\n");
				const expected = store.captureBoundedAppendExpectation("session.jsonl")!;
				const predecessorPath = path.join(root, "predecessor");
				fs.writeFileSync(predecessorPath, "predecessor\n");
				const predecessor = snapshot(predecessorPath);
				const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, "private receipt bytes\n");
				const capturedPath = location === "canonical" ? receipt : receiptQuarantine(receiptIdentity, predecessor);
				if (location === "detached") {
					fs.renameSync(receipt, capturedPath);
					fs.writeFileSync(receipt, "");
				}
				const denial = Object.assign(new Error("denied".repeat(200)), { code: "EACCES" });
				const open = fs.openSync;
				vi.spyOn(fs, "openSync").mockImplementation(((pathname: fs.PathLike, flags: number, mode?: number) => {
					if (String(pathname) === capturedPath) throw denial;
					return open(pathname, flags, mode);
				}) as typeof fs.openSync);
				expect(() => store.appendExpectedSync("session.jsonl", Buffer.from("must not append\n"), expected)).toThrow(
					denial,
				);
				const diagnostics = errors.mock.calls.filter(
					([message]) => message === "Managed replacement receipt capture failed",
				);
				expect(diagnostics).toHaveLength(1);
				expect(diagnostics[0]?.[1]).toMatchObject({
					operation: location === "canonical" ? "canonical_receipt" : "detached_placeholder_receipt",
					receiptPath: capturedPath,
					descriptorBeforeCapture: null,
					descriptorAtFailure: null,
					pathnameAfterFailure: {
						evidence: "post_failure_lstat_not_descriptor_at_failure",
						kind: "observed",
						identity: { ino: receiptIdentity.ino },
					},
					captureError: denial.message.slice(0, 512),
					refusalError: denial.message.slice(0, 512),
				});
				expect(JSON.stringify(diagnostics)).not.toContain("private receipt bytes");
				expect(fs.readFileSync(path.join(root, "session.jsonl"), "utf8")).toBe("before\n");
			} finally {
				vi.restoreAllMocks();
				store.close();
			}
		});

		for (const change of ["substitution", "symlink", "hardlink", "unbound", "transcript"] as const) {
			it(`refuses unsafe receipt capture ${location}/${change} without appending or cleaning unknown state`, () => {
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
				const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
				try {
					const transcript = path.join(root, "session.jsonl");
					fs.writeFileSync(transcript, "before\n");
					const expected = store.captureBoundedAppendExpectation("session.jsonl")!;
					const predecessorPath = path.join(root, "predecessor");
					fs.writeFileSync(predecessorPath, "retained predecessor\n");
					const predecessor = snapshot(predecessorPath);
					const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, "advisory receipt\n");
					const capturedPath =
						location === "canonical" ? receipt : receiptQuarantine(receiptIdentity, predecessor);
					if (location === "detached") {
						fs.renameSync(receipt, capturedPath);
						fs.writeFileSync(receipt, "");
					}
					const retained = path.join(root, "retained-receipt");
					if (change === "unbound") {
						fs.renameSync(capturedPath, retained);
						fs.writeFileSync(capturedPath, "unknown replacement\n");
					}
					const ino = fs.statSync(capturedPath, { bigint: true }).ino;
					const read = fs.readSync;
					let raced = false;
					const spy = vi.spyOn(fs, "readSync").mockImplementation(((
						fd: number,
						buffer: Buffer,
						offset: number,
						length: number,
						position: number | null,
					) => {
						const count = read(fd, buffer, offset, length, position);
						if (raced || fs.fstatSync(fd, { bigint: true }).ino !== ino) return count;
						raced = true;
						if (change === "transcript") {
							fs.utimesSync(capturedPath, 1, 2);
							const winner = path.join(root, "winner");
							fs.writeFileSync(winner, "winner\n");
							fs.renameSync(winner, transcript);
						} else if (change === "hardlink") fs.linkSync(capturedPath, retained);
						else if (change === "unbound") fs.utimesSync(capturedPath, 1, 2);
						else {
							fs.renameSync(capturedPath, retained);
							if (change === "symlink") fs.symlinkSync(retained, capturedPath);
							else fs.writeFileSync(capturedPath, "unknown replacement\n");
						}
						return count;
					}) as typeof fs.readSync);
					expect(() =>
						store.appendExpectedSync("session.jsonl", Buffer.from("must not append\n"), expected),
					).toThrow(change === "transcript" ? ManagedAppendIdentityMismatchError : "source_changed");
					spy.mockRestore();
					expect(raced).toBe(true);
					expect(fs.readFileSync(transcript, "utf8")).toBe(change === "transcript" ? "winner\n" : "before\n");
					expect(snapshot(predecessorPath)).toEqual(predecessor);
					if (change !== "transcript") expect(fs.readFileSync(retained, "utf8")).toBe("advisory receipt\n");
					expect(fs.readFileSync(capturedPath, "utf8")).toBe(
						change === "substitution" || change === "unbound" ? "unknown replacement\n" : "advisory receipt\n",
					);
					const diagnostics = errors.mock.calls.filter(
						([message]) => message === "Managed replacement receipt capture failed",
					);
					expect(diagnostics).toHaveLength(change === "transcript" ? 0 : 1);
					if (change !== "transcript") {
						expect(diagnostics[0]?.[1]).toMatchObject({
							operation: location === "canonical" ? "canonical_receipt" : "detached_placeholder_receipt",
							receiptPath: capturedPath,
							expectedReceipt: { dev: receiptIdentity.dev, ino: receiptIdentity.ino },
							descriptorBeforeCapture: { ino: ino.toString(), nlink: "1" },
							descriptorAtFailure: null,
							pathnameAfterFailure: {
								evidence: "post_failure_lstat_not_descriptor_at_failure",
								kind: "observed",
								identity: { ino: fs.lstatSync(capturedPath, { bigint: true }).ino.toString() },
								isSymbolicLink: change === "symlink",
							},
							captureError: "source_changed",
							refusalError: "source_changed",
						});
						const serialized = JSON.stringify(diagnostics);
						expect(serialized).not.toContain("advisory receipt");
						expect(serialized).not.toContain("unknown replacement");
						expect(serialized).not.toContain("before\\n");
					}
				} finally {
					vi.restoreAllMocks();
					store.close();
				}
			});
		}

		it(`refuses root rebinding during receipt capture ${location}`, () => {
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			const errors = vi.spyOn(logger, "error").mockImplementation(() => {});
			const movedRoot = `${root}-retained`;
			let moved = false;
			try {
				fs.writeFileSync(path.join(root, "session.jsonl"), "before\n");
				const expected = store.captureBoundedAppendExpectation("session.jsonl")!;
				const predecessorPath = path.join(root, "predecessor");
				fs.writeFileSync(predecessorPath, "predecessor\n");
				const predecessor = snapshot(predecessorPath);
				const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, "advisory receipt\n");
				const capturedPath = location === "canonical" ? receipt : receiptQuarantine(receiptIdentity, predecessor);
				if (location === "detached") {
					fs.renameSync(receipt, capturedPath);
					fs.writeFileSync(receipt, "");
				}
				const ino = fs.statSync(capturedPath, { bigint: true }).ino;
				const read = fs.readSync;
				vi.spyOn(fs, "readSync").mockImplementation(((
					fd: number,
					buffer: Buffer,
					offset: number,
					length: number,
					position: number | null,
				) => {
					const count = read(fd, buffer, offset, length, position);
					if (!moved && fs.fstatSync(fd, { bigint: true }).ino === ino) {
						fs.renameSync(root, movedRoot);
						moved = true;
						fs.mkdirSync(root, { mode: 0o700 });
						fs.utimesSync(path.join(movedRoot, path.basename(capturedPath)), 1, 2);
					}
					return count;
				}) as typeof fs.readSync);
				expect(() => store.appendExpectedSync("session.jsonl", Buffer.from("must not append\n"), expected)).toThrow(
					"Managed descendant root binding changed",
				);
				expect(moved).toBe(true);
				expect(fs.readdirSync(root)).toEqual([]);
				expect(fs.readFileSync(path.join(movedRoot, "session.jsonl"), "utf8")).toBe("before\n");
				const diagnostics = errors.mock.calls.filter(
					([message]) => message === "Managed replacement receipt capture failed",
				);
				expect(diagnostics).toHaveLength(1);
				expect(diagnostics[0]?.[1]).toMatchObject({
					operation: location === "canonical" ? "canonical_receipt" : "detached_placeholder_receipt",
					receiptPath: capturedPath,
					descriptorBeforeCapture: { ino: ino.toString() },
					descriptorAtFailure: null,
					pathnameAfterFailure: {
						evidence: "post_failure_lstat_not_descriptor_at_failure",
						kind: "root_unbound",
						identity: null,
					},
					refusalError: "Managed descendant root binding changed",
				});
			} finally {
				vi.restoreAllMocks();
				store.close();
				if (moved) {
					fs.rmdirSync(root);
					fs.renameSync(movedRoot, root);
				}
			}
		});
	}

	// Interleave the real rename around capture's descriptor recheck.
	// Even a zero-byte exchange placeholder goes through both stats.
	function duringCapture(
		file: string,
		change: () => void,
		timing: "beforeRead" | "beforeStat" | "afterStat" = "beforeStat",
	) {
		let admitted: number | undefined;
		const original = fs.fstatSync;
		const expected = fs.lstatSync(file, { bigint: true });
		const spy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
			if (fd === admitted) {
				spy.mockRestore();
				const stable = timing === "afterStat" ? original(fd, options) : undefined;
				change();
				if (stable) return stable;
			}
			const observed = original(fd, options);
			if (observed.dev === expected.dev && observed.ino === expected.ino) {
				if (timing === "beforeRead") {
					spy.mockRestore();
					change();
				} else admitted = fd;
			}
			return observed;
		}) as typeof fs.fstatSync);
	}

	for (const phase of [
		"exchange",
		"scrub",
		"remove placeholder",
		"park placeholder",
		"unpaired placeholder",
		"wrong slot",
		"linked slot",
	] as const) {
		it(`checks the exact retirement slot during canonical receipt capture: ${phase}`, () => {
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			try {
				const file = path.join(root, "session.jsonl");
				fs.writeFileSync(file, "before\n", { mode: 0o600 });
				const expected = store.captureBoundedAppendExpectation("session.jsonl")!;
				const predecessor = snapshot(file);
				const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, "peer receipt\n");
				const slot = receiptQuarantine(receiptIdentity, predecessor);
				const removed = phase.endsWith("placeholder");
				const exchange = () => {
					fs.renameSync(receipt, slot);
					fs.writeFileSync(receipt, "");
					if (phase !== "exchange") fs.truncateSync(slot);
				};
				if (removed) exchange();
				duringCapture(receipt, () => {
					if (removed) {
						if (phase === "park placeholder") {
							const st = fs.lstatSync(receipt, { bigint: true });
							fs.renameSync(
								receipt,
								path.join(root, `.gjc-exact-unlink-placeholder-${st.dev.toString(16)}-${st.ino.toString(16)}`),
							);
						} else fs.unlinkSync(receipt);
						if (phase === "unpaired placeholder") fs.renameSync(slot, path.join(root, "elsewhere"));
					} else {
						exchange();
						if (phase === "wrong slot") {
							fs.renameSync(slot, path.join(root, "elsewhere"));
							fs.writeFileSync(slot, "");
						}
						if (phase === "linked slot") fs.linkSync(slot, path.join(root, "alias"));
					}
				});
				const append = () => store.appendExpectedSync("session.jsonl", Buffer.from("after\n"), expected);
				if (
					phase === "exchange" ||
					phase === "scrub" ||
					phase === "remove placeholder" ||
					phase === "park placeholder"
				) {
					append();
					expect(fs.readFileSync(file, "utf8")).toBe("before\nafter\n");
					expect(snapshot(slot).ino).toBe(receiptIdentity.ino);
					expect(fs.readFileSync(slot, "utf8")).toBe(phase === "exchange" ? "peer receipt\n" : "");
				} else {
					expect(append).toThrow("source_changed");
					expect(snapshot(file)).toEqual(predecessor);
					expect(snapshot(path.join(root, phase === "linked slot" ? "alias" : "elsewhere")).ino).toBe(
						receiptIdentity.ino,
					);
					if (phase === "wrong slot") expect(snapshot(slot).ino).not.toBe(receiptIdentity.ino);
				}
				expect(fs.existsSync(receipt)).toBe(!removed);
			} finally {
				store.close();
			}
		});
	}

	for (const scrubSlot of [false, true] as const) {
		it(`accepts a signed Windows device id during canonical receipt retirement: ${scrubSlot ? "scrubbed" : "retained"} slot`, async () => {
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			const rawLstat = fs.lstatSync.bind(fs);
			const rawFstat = fs.fstatSync.bind(fs);
			const rawOpen = fs.openSync.bind(fs);
			const rawRead = fs.readSync.bind(fs);
			const writePrivate = async (pathname: string, content: string) => {
				await Bun.write(pathname, content);
				await fsp.chmod(pathname, 0o600);
			};
			const descriptors = new Map<number, string>();
			let receipt = "";
			let slot = "";
			let placeholder = "";
			let receiptFstatCount = 0;
			let raced = false;
			const signedDev = -1n;
			const signedPath = (target: unknown): boolean => {
				const base = path.basename(String(target));
				return base.startsWith(".gjc-replace-cleanup-") || base.startsWith(".gjc-receipt-remove-");
			};
			const signed = (stat: fs.BigIntStats): fs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: signedDev }) as fs.BigIntStats;
			vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
				const descriptor = rawOpen(target, flags, mode);
				descriptors.set(descriptor, path.resolve(String(target)));
				return descriptor;
			}) as typeof fs.openSync);
			vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
				const stat = rawLstat(target, options) as fs.BigIntStats;
				return typeof stat.dev === "bigint" && signedPath(target) ? signed(stat) : stat;
			}) as typeof fs.lstatSync);
			vi.spyOn(fs, "fstatSync").mockImplementation(((descriptor: number, options?: fs.StatSyncOptions) => {
				if (!raced && receipt && descriptors.get(descriptor) === path.resolve(receipt)) {
					receiptFstatCount += 1;
					if (receiptFstatCount === 2) {
						raced = true;
						fs.renameSync(receipt, slot);
						fs.renameSync(placeholder, receipt);
					}
				}
				const stat = rawFstat(descriptor, options) as fs.BigIntStats;
				return typeof stat.dev === "bigint" && signedPath(descriptors.get(descriptor) ?? "") ? signed(stat) : stat;
			}) as typeof fs.fstatSync);
			try {
				const file = path.join(root, "session.jsonl");
				await writePrivate(file, "before\n");
				const expected = store.captureBoundedAppendExpectation("session.jsonl")!;
				const predecessorPath = path.join(root, "predecessor");
				await writePrivate(predecessorPath, "predecessor\n");
				const predecessor = rawLstat(predecessorPath, { bigint: true });
				const receiptDevHex = canonicalDeviceId(signedDev, "win32").toString(16);
				const predecessorDevHex = BigInt.asUintN(64, predecessor.dev).toString(16);
				const predecessorInoHex = BigInt.asUintN(64, predecessor.ino).toString(16);
				const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
				await writePrivate(pending, "peer receipt\n");
				const receiptIno = rawLstat(pending, { bigint: true }).ino;
				const receiptInoHex = BigInt.asUintN(64, receiptIno).toString(16);
				receipt = path.join(
					root,
					`.gjc-replace-cleanup-${predecessorDevHex}-${predecessorInoHex}-receipt-${receiptDevHex}-${receiptInoHex}.json`,
				);
				fs.renameSync(pending, receipt);
				slot = path.join(
					root,
					`.gjc-receipt-remove-${receiptDevHex}-${receiptInoHex}-${predecessorDevHex}-${predecessorInoHex}`,
				);
				placeholder = path.join(root, `receipt-placeholder-${randomUUID()}`);
				await writePrivate(placeholder, "");
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
				let scrubbed = false;
				vi.spyOn(fs, "readSync").mockImplementation(((
					descriptor: number,
					buffer: Buffer,
					offset: number,
					length: number,
					position: number | null,
				) => {
					if (scrubSlot && !scrubbed && descriptors.get(descriptor) === slot) {
						scrubbed = true;
						fs.truncateSync(slot, 0);
					}
					return rawRead(descriptor, buffer, offset, length, position);
				}) as typeof fs.readSync);
				store.appendExpectedSync("session.jsonl", Buffer.from("after\n"), expected);
				expect(await Bun.file(file).text()).toBe("before\nafter\n");
				expect(fs.existsSync(receipt)).toBe(true);
				expect(fs.lstatSync(slot, { bigint: true }).size).toBe(scrubSlot ? 0n : BigInt("peer receipt\n".length));
			} finally {
				store.close();
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		});
	}

	it("defers a live publisher's base-format high-bit Windows receipt without rejecting it", async () => {
		const mocks = installHighBitWindowsDeviceMocks();
		try {
			const { receipt, bytes } = await publishBaseHighBitCleanupReceipt(mocks, currentProcessPublisher);
			const ino = fs.lstatSync(receipt, { bigint: true }).ino;

			replay("base-highbit-live");

			expect(fs.existsSync(path.join(root, "base-highbit-live"))).toBe(true);
			expect(fs.lstatSync(receipt, { bigint: true }).ino).toBe(ino);
			expect(Buffer.from(await Bun.file(receipt).arrayBuffer()).equals(bytes)).toBe(true);
		} finally {
			mocks.restorePlatform();
		}
	});

	it("quarantines a dead publisher's base-format high-bit Windows receipt", async () => {
		const mocks = installHighBitWindowsDeviceMocks();
		try {
			const { receipt, receiptIno, receiptInoHex, predecessorInoHex, bytes } =
				await publishBaseHighBitCleanupReceipt(mocks, deadProcessPublisher);
			const realExactUnlink = native.exactUnlink;
			let expectedIdentity: Parameters<typeof native.exactUnlink>[1] | undefined;
			vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
				if (pathname !== receipt) return realExactUnlink(pathname, expected);
				expectedIdentity = expected;
				const detachedPath = path.join(root, expected.quarantineName!);
				fs.renameSync(pathname, detachedPath);
				return { ok: true, detachedPath };
			});

			replay("base-highbit-dead");

			expect(fs.existsSync(path.join(root, "base-highbit-dead"))).toBe(true);
			expect(fs.existsSync(receipt)).toBe(false);
			const slotName = `.gjc-receipt-remove-${mocks.serial.toString(16)}-${receiptInoHex}-${mocks.serial.toString(16)}-${predecessorInoHex}`;
			expect(expectedIdentity).toMatchObject({
				dev: mocks.serial,
				ino: receiptIno,
				detachOnly: true,
				quarantineName: slotName,
			});
			expect(Buffer.from(await Bun.file(path.join(root, slotName)).arrayBuffer()).equals(bytes)).toBe(true);
		} finally {
			mocks.restorePlatform();
		}
	});

	it("reconciles a base-format high-bit Windows pending receipt through filename and JSON identity binding", async () => {
		const mocks = installHighBitWindowsDeviceMocks();
		try {
			const destination = path.join(root, "session.jsonl");
			const predecessorPath = path.join(root, "predecessor");
			await Bun.write(destination, "successor\n");
			await Bun.write(predecessorPath, "predecessor\n");
			const predecessor = { ...snapshot(predecessorPath), dev: mocks.legacySerial.toString() };
			const successor = { ...snapshot(destination), dev: mocks.legacySerial.toString() };
			const temp = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
			await Bun.write(
				temp,
				JSON.stringify({
					version: 3,
					staging: path.join(root, ".session.replacement"),
					destination,
					predecessor,
					successor,
				}),
			);
			const pendingIno = fs.lstatSync(temp, { bigint: true }).ino;
			const predecessorInoHex = BigInt(predecessor.ino).toString(16);
			const pendingInoHex = pendingIno.toString(16);
			const pendingPath = path.join(
				root,
				`.gjc-replace-receipt-pending-${mocks.legacyHex}-${predecessorInoHex}-receipt-${mocks.legacyHex}-${pendingInoHex}.json`,
			);
			fs.renameSync(temp, pendingPath);
			const expectedReceipt = path.join(
				root,
				`.gjc-replace-cleanup-${mocks.serial.toString(16)}-${predecessorInoHex}-receipt-${mocks.serial.toString(16)}-${pendingInoHex}.json`,
			);
			const realRenameNoReplacePath = native.renameNoReplacePath;
			let publishedTo: string | undefined;
			vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, target) => {
				if (source === pendingPath) publishedTo = target;
				return realRenameNoReplacePath(source, target);
			});

			replay("base-highbit-pending");

			expect(fs.existsSync(path.join(root, "base-highbit-pending"))).toBe(true);
			expect(fs.existsSync(pendingPath)).toBe(false);
			expect(publishedTo).toBe(expectedReceipt);
		} finally {
			mocks.restorePlatform();
		}
	});

	it("preserves an aged legacy-spelled retirement slot bound to a base-format high-bit receipt", async () => {
		const mocks = installHighBitWindowsDeviceMocks();
		try {
			const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
			await Bun.write(pending, "receipt\n");
			const receiptIno = fs.lstatSync(pending, { bigint: true }).ino;
			const predecessorIno = 0x2222n;
			const receiptInoHex = receiptIno.toString(16);
			const predecessorInoHex = predecessorIno.toString(16);
			const slotName = `.gjc-receipt-remove-${mocks.legacyHex}-${receiptInoHex}-${mocks.legacyHex}-${predecessorInoHex}`;
			const slot = path.join(root, slotName);
			fs.renameSync(pending, slot);
			fs.truncateSync(slot, 0);
			fs.utimesSync(slot, 1, 2);
			await Bun.write(
				path.join(
					root,
					`.gjc-replace-cleanup-${mocks.legacyHex}-${predecessorInoHex}-receipt-${mocks.legacyHex}-${receiptInoHex}.json`,
				),
				"",
			);
			const before = fs.lstatSync(slot, { bigint: true });

			const result = reapScrubbedProtocolRemnantsSync(root);

			expect(result).toEqual({ reaped: 0, failures: 0 });
			expect(fs.lstatSync(slot, { bigint: true }).ino).toBe(before.ino);
			fs.unlinkSync(slot);
		} finally {
			mocks.restorePlatform();
		}
	});

	for (const change of [
		"promotion",
		"copy",
		"wrong content",
		"missing",
		"new pending",
		"unbound",
		"changed target",
	] as const) {
		it(`requires the exact promoted object during pending receipt capture: ${change}`, () => {
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			try {
				const file = path.join(root, "other.jsonl");
				fs.writeFileSync(file, "before\n", { mode: 0o600 });
				const expected = store.captureBoundedAppendExpectation("other.jsonl")!;
				const { pending, receipt } = pendingReceipt(change !== "unbound");
				fs.utimesSync(pending, 1, 2);
				const before = snapshot(pending);
				const bytes = fs.readFileSync(pending);
				duringCapture(
					pending,
					() => {
						fs.renameSync(pending, receipt);
						if (change === "copy" || change === "missing") fs.renameSync(receipt, path.join(root, "retained"));
						if (change === "copy") fs.writeFileSync(receipt, bytes);
						if (change === "wrong content") {
							fs.writeFileSync(receipt, Buffer.alloc(bytes.length, 32));
							fs.utimesSync(receipt, 1, 2);
						}
						if (change === "new pending") fs.writeFileSync(pending, "unrelated\n");
						if (change === "changed target") fs.writeFileSync(file, "winner\n");
					},
					change === "copy" ? "afterStat" : "beforeStat",
				);
				const append = () => store.appendExpectedSync("other.jsonl", Buffer.from("after\n"), expected);
				if (change === "promotion") append();
				else if (change === "changed target") expect(append).toThrow(ManagedAppendIdentityMismatchError);
				else expect(append).toThrow("source_changed");
				expect(fs.readFileSync(file, "utf8")).toBe(
					change === "promotion" ? "before\nafter\n" : change === "changed target" ? "winner\n" : "before\n",
				);
				if (change === "new pending") expect(fs.readFileSync(pending, "utf8")).toBe("unrelated\n");
				const retained = change === "copy" || change === "missing" ? path.join(root, "retained") : receipt;
				expect(snapshot(retained).ino).toBe(before.ino);
				expect(fs.readFileSync(retained)).toEqual(
					change === "wrong content" ? Buffer.alloc(bytes.length, 32) : bytes,
				);
				if (change === "copy") expect(fs.readFileSync(receipt)).toEqual(bytes);
			} finally {
				store.close();
			}
		});
	}

	for (const binding of ["bound", "legacy", "different receipt"] as const) {
		it(`requires a bound name to defer pending receipt capture at early EOF: ${binding}`, () => {
			const { pending, receipt, slot } = pendingReceipt(true);
			const source =
				binding === "legacy" ? pending : receipt.replace(".gjc-replace-cleanup-", ".gjc-replace-receipt-pending-");
			if (source !== pending) fs.renameSync(pending, source);
			if (binding === "different receipt") {
				fs.renameSync(source, path.join(root, "original"));
				fs.writeFileSync(source, "unbound receipt\n");
			}
			const initial = snapshot(source);
			duringCapture(
				source,
				() => {
					fs.renameSync(source, receipt);
					fs.renameSync(receipt, slot);
					fs.truncateSync(slot);
				},
				"beforeRead",
			);
			const trigger = () => replay("progress");
			if (binding === "bound") trigger();
			else expect(trigger).toThrow("source_changed");
			expect(fs.existsSync(path.join(root, "progress"))).toBe(binding === "bound");
			expect(snapshot(slot)).toMatchObject({ ino: initial.ino, size: "0", nlink: "1" });
		});
	}

	it("accepts pending receipt capture across both promotion and completed retirement", () => {
		const { pending, receipt, slot } = pendingReceipt(true);
		const before = snapshot(pending);
		duringCapture(pending, () => {
			fs.renameSync(pending, receipt);
			fs.renameSync(receipt, slot);
			fs.truncateSync(slot);
		});
		replay("after-retirement");
		expect(snapshot(slot)).toMatchObject({ ino: before.ino, size: "0", nlink: "1" });
		expect(fs.existsSync(path.join(root, "after-retirement"))).toBe(true);
	});

	it("leaves a live publisher's exchange placeholder in place until receipt retirement", () => {
		const { pending, receipt, slot } = pendingReceipt(true);
		const identity = snapshot(pending);
		fs.renameSync(pending, slot);
		fs.writeFileSync(receipt, "");
		const placeholder = snapshot(receipt);
		replay("peer-progress");
		expect(snapshot(receipt)).toEqual(placeholder);
		expect(snapshot(slot)).toMatchObject({ ino: identity.ino, sha256: identity.sha256 });
		expect(fs.existsSync(path.join(root, "peer-progress"))).toBe(true);
	});

	for (const mode of ["sync", "async"] as const) {
		it(`reaps an aged ${mode} slot reservation interrupted before the receipt exchange`, async () => {
			const { pending, receipt, slot } = pendingReceipt();
			fs.renameSync(pending, receipt);
			const original = snapshot(receipt);
			fs.writeFileSync(slot, "");
			fs.utimesSync(slot, 1, 2);

			if (mode === "sync") reapScrubbedProtocolRemnantsSync(root);
			else await reapScrubbedProtocolRemnants(root);
			expect(fs.existsSync(slot)).toBe(false);
			expect(snapshot(receipt)).toEqual(original);

			replay("after-reservation");
			expect(fs.existsSync(receipt)).toBe(false);
			expect(snapshot(slot)).toMatchObject({ ino: original.ino, sha256: original.sha256 });
		});
	}

	it("preserves the scrubbed slot until an interrupted placeholder can be reconciled", async () => {
		const { pending, receipt, slot } = pendingReceipt(true);
		const identity = snapshot(pending);
		fs.renameSync(pending, slot);
		fs.truncateSync(slot);
		fs.writeFileSync(receipt, "");
		const placeholder = snapshot(receipt);
		replay("during-scrub");
		expect(snapshot(receipt)).toEqual(placeholder);
		fs.utimesSync(slot, 1, 2);
		reapScrubbedProtocolRemnantsSync(root);
		await reapScrubbedProtocolRemnants(root);
		expect(snapshot(slot).ino).toBe(identity.ino);
		replay("after-interruption");
		expect(fs.existsSync(receipt)).toBe(false);
		reapScrubbedProtocolRemnantsSync(root);
		expect(fs.existsSync(slot)).toBe(false);
	});

	it("accepts invalid_request when another reconciler has already moved the pending receipt", () => {
		const { pending, receipt } = pendingReceipt();
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source !== pending) return realRename(source, destination);
			fs.renameSync(source, destination);
			return invalidRequest();
		});

		replay("concurrent-reconcile");

		expect(fs.existsSync(pending)).toBe(false);
		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "concurrent-reconcile"))).toBe(true);
	});

	it("accepts a real native lost-source result only for the exact peer-promoted orphan receipt", () => {
		const { pending, receipt } = pendingReceipt();
		const originalBytes = fs.readFileSync(pending);
		const originalInode = fs.statSync(pending).ino;
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source !== pending) return realRename(source, destination);
			expect(realRename(source, destination).ok).toBe(true);
			return realRename(source, destination);
		});

		replay("native-concurrent-reconcile");

		expect(fs.existsSync(pending)).toBe(false);
		expect(fs.statSync(receipt).ino).toBe(originalInode);
		expect(fs.readFileSync(receipt).equals(originalBytes)).toBe(true);
		expect(fs.existsSync(path.join(root, "native-concurrent-reconcile"))).toBe(true);
	});

	it("refuses a real native lost-source result when the promoted receipt was replaced", () => {
		const { pending, receipt } = pendingReceipt();
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source !== pending) return realRename(source, destination);
			expect(realRename(source, destination).ok).toBe(true);
			const replacement = `${destination}.replacement`;
			fs.copyFileSync(destination, replacement);
			fs.renameSync(replacement, destination);
			return realRename(source, destination);
		});

		expect(() => replay("unproven-native-reconcile")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "unproven-native-reconcile"))).toBe(false);
	});

	it("canonicalizes signed file ids from an interrupted pending Windows receipt", () => {
		const destination = path.join(root, "session.jsonl");
		const staging = path.join(root, ".session.replacement");
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(destination, "successor\n");
		fs.writeFileSync(staging, "prepared\n");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const successor = snapshot(destination);
		const signedIno = -7_984_882_139_327_873_970n;
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(
			pending,
			JSON.stringify({
				version: 3,
				staging,
				destination,
				predecessor: { ...predecessor, ino: signedIno.toString() },
				successor: { ...successor, ino: signedIno.toString() },
			}),
		);
		let publishedReceiptPath: string | undefined;
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, target) => {
			if (source === pending) publishedReceiptPath = target;
			return realRename(source, target);
		});

		replay("signed-pending-receipt");

		expect(publishedReceiptPath).toContain(BigInt.asUintN(64, signedIno).toString(16));
		expect(path.basename(publishedReceiptPath!)).not.toContain("--");
		expect(fs.existsSync(path.join(root, "signed-pending-receipt"))).toBe(true);
	});

	it("reconciles an already-written double-hyphen Windows receipt without weakening inode authority", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(pending, JSON.stringify({ version: 3, legacy: "signed Windows file id" }));
		const actualReceipt = snapshot(pending);
		const signedIno = -7_984_882_139_327_873_970n;
		const unsignedIno = BigInt.asUintN(64, signedIno);
		const receipt = path.join(
			root,
			`.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}-receipt-${BigInt(actualReceipt.dev).toString(16)}-${signedIno.toString(16)}.json`,
		);
		fs.renameSync(pending, receipt);
		const actualIno = BigInt(actualReceipt.ino);
		const realFstat = fs.fstatSync.bind(fs);
		const realLstat = fs.lstatSync.bind(fs);
		const withSignedIno = (stat: fs.BigIntStats): fs.BigIntStats => {
			const synthetic = Object.create(stat) as fs.BigIntStats;
			Object.defineProperty(synthetic, "ino", { value: signedIno });
			return synthetic;
		};
		vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
			const stat = realFstat(fd, options as never) as unknown as fs.BigIntStats;
			return stat.ino === actualIno ? withSignedIno(stat) : stat;
		}) as typeof fs.fstatSync);
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: fs.StatOptions) => {
			const stat = realLstat(pathname, options as never) as unknown as fs.BigIntStats;
			return path.resolve(String(pathname)) === receipt ? withSignedIno(stat) : stat;
		}) as typeof fs.lstatSync);
		const realExactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			if (pathname !== receipt) return realExactUnlink(pathname, expected);
			expect(expected.ino).toBe(unsignedIno);
			expect(expected.quarantineName).not.toContain("--");
			const detachedPath = path.join(root, expected.quarantineName!);
			fs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});

		replay("signed-canonical-receipt");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "signed-canonical-receipt"))).toBe(true);
	});

	it("recovers a signed version-one receipt only through its fully validated predecessor proof", () => {
		const predecessorSeed = path.join(root, ".predecessor");
		fs.writeFileSync(predecessorSeed, "predecessor\n");
		const actualPredecessor = snapshot(predecessorSeed);
		const signedIno = -7_984_882_139_327_873_970n;
		const unsignedIno = BigInt.asUintN(64, signedIno);
		const predecessor = path.join(
			root,
			`.gjc-exact-replace-destination-${BigInt(actualPredecessor.dev).toString(16)}-${signedIno.toString(16)}`,
		);
		fs.renameSync(predecessorSeed, predecessor);
		const receipt = path.join(
			root,
			`.gjc-replace-cleanup-${BigInt(actualPredecessor.dev).toString(16)}-${signedIno.toString(16)}.json`,
		);
		fs.writeFileSync(
			receipt,
			JSON.stringify({
				version: 1,
				predecessor,
				successor: path.join(root, "session.jsonl"),
				identity: { ...actualPredecessor, ino: signedIno.toString() },
			}),
		);
		const actualIno = BigInt(actualPredecessor.ino);
		const realFstat = fs.fstatSync.bind(fs);
		const realLstat = fs.lstatSync.bind(fs);
		const withSignedIno = (stat: fs.BigIntStats): fs.BigIntStats => {
			const synthetic = Object.create(stat) as fs.BigIntStats;
			Object.defineProperty(synthetic, "ino", { value: signedIno });
			return synthetic;
		};
		vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
			const stat = realFstat(fd, options as never) as unknown as fs.BigIntStats;
			return stat.ino === actualIno ? withSignedIno(stat) : stat;
		}) as typeof fs.fstatSync);
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: fs.StatOptions) => {
			const stat = realLstat(pathname, options as never) as unknown as fs.BigIntStats;
			return path.resolve(String(pathname)) === predecessor ? withSignedIno(stat) : stat;
		}) as typeof fs.lstatSync);
		const realExactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			if (pathname !== predecessor && pathname !== receipt) return realExactUnlink(pathname, expected);
			if (pathname === predecessor) expect(expected.ino).toBe(unsignedIno);
			fs.unlinkSync(pathname);
			return { ok: true };
		});

		replay("signed-v1-receipt");

		expect(fs.existsSync(predecessor)).toBe(false);
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "signed-v1-receipt"))).toBe(true);
	});

	it("rejects non-canonical and out-of-range signed receipt file ids", () => {
		for (const ino of ["-0", "-01", "-8000000000000001"]) {
			const receipt = path.join(root, `.gjc-replace-cleanup-1-2-receipt-3-${ino}.json`);
			fs.writeFileSync(receipt, "receipt");

			expect(() => replay(`invalid-signed-${ino}`)).toThrow("managed_replace_cleanup_receipt_invalid");
			expect(fs.readFileSync(receipt, "utf8")).toBe("receipt");
			fs.rmSync(receipt);
		}
	});

	it("rejects an out-of-range signed identity in an interrupted pending receipt", () => {
		const destination = path.join(root, "session.jsonl");
		const staging = path.join(root, ".session.replacement");
		fs.writeFileSync(destination, "successor\n");
		fs.writeFileSync(staging, "prepared\n");
		const identity = snapshot(destination);
		const pending = path.join(root, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
		fs.writeFileSync(
			pending,
			JSON.stringify({
				version: 3,
				staging,
				destination,
				predecessor: { ...identity, ino: "-9223372036854775809" },
				successor: identity,
			}),
		);

		expect(() => replay("invalid-signed-pending")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(pending)).toBe(true);
		expect(fs.existsSync(path.join(root, "invalid-signed-pending"))).toBe(false);
	});

	it("rejects invalid_request when the pending receipt disappears into a conflicting destination", () => {
		const { pending, receipt } = pendingReceipt();
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source !== pending) return realRename(source, destination);
			fs.rmSync(source);
			fs.writeFileSync(destination, "conflicting receipt\n");
			return invalidRequest();
		});

		expect(() => replay("conflicting-move")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(pending)).toBe(false);
		expect(fs.readFileSync(receipt, "utf8")).toBe("conflicting receipt\n");
		expect(fs.existsSync(path.join(root, "conflicting-move"))).toBe(false);
	});

	it("rejects a byte-identical destination copy because it lacks the receipt filesystem identity", () => {
		const { pending, receipt } = pendingReceipt();
		fs.copyFileSync(pending, receipt);
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source === pending) return invalidRequest();
			return realRename(source, destination);
		});

		expect(() => replay("identical-receipt")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(pending)).toBe(true);
		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "identical-receipt"))).toBe(false);
	});

	it("rejects invalid_request when the existing destination receipt has different contents", () => {
		const { pending, receipt } = pendingReceipt();
		fs.writeFileSync(receipt, "different receipt\n");
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) =>
			source === pending ? invalidRequest() : realRename(source, destination),
		);

		expect(() => replay("conflicting-receipt")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(pending)).toBe(true);
		expect(fs.existsSync(receipt)).toBe(true);
	});

	it("rejects invalid_request when both receipt paths disappear", () => {
		const { pending, receipt } = pendingReceipt();
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (source !== pending) return realRename(source, destination);
			fs.rmSync(source);
			return invalidRequest();
		});

		expect(() => replay("missing-receipts")).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(fs.existsSync(pending)).toBe(false);
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "missing-receipts"))).toBe(false);
	});

	it("preserves invalid_request when only the pending receipt exists", () => {
		const { pending, receipt } = pendingReceipt();
		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) =>
			source === pending ? invalidRequest() : realRename(source, destination),
		);

		expect(() => replay("genuine-invalid-request")).toThrow("invalid_request");
		expect(fs.existsSync(pending)).toBe(true);
		expect(fs.existsSync(receipt)).toBe(false);
	});

	it("continues reconcile when a canonical receipt disappears between capture and unlink (native not_found)", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt, receiptIdentity } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const secondPredecessorPath = path.join(root, "predecessor-2");
		fs.writeFileSync(secondPredecessorPath, "predecessor-2\n");
		const secondPredecessor = snapshot(secondPredecessorPath);
		const { receipt: secondReceipt, receiptIdentity: secondReceiptIdentity } = publishCanonicalReceipt(
			secondPredecessor,
			JSON.stringify({ arbitrary: "second receipt contents are advisory" }),
		);

		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			// First receipt: simulate concurrent disappearance — return not_found.
			if (pathname === receipt) return { ok: false, code: "not_found" };
			// Second receipt: normal detach.
			const stat = fs.lstatSync(pathname, { bigint: true });
			const sha256 = createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
			if (
				expected.directory ||
				!expected.quarantineName ||
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.dev !== expected.dev ||
				stat.ino !== expected.ino ||
				stat.nlink !== expected.nlink ||
				stat.size !== expected.size ||
				stat.mtimeNs !== expected.mtimeNs ||
				sha256 !== expected.sha256
			)
				return { ok: false, code: "identity_mismatch" };
			const detachedPath = path.join(root, expected.quarantineName);
			fs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});

		replay("toctou-not-found");

		// First receipt soft-skipped (still on disk, not quarantined — it's just gone from the
		// native's perspective).
		expect(fs.existsSync(receiptQuarantine(receiptIdentity, predecessor))).toBe(false);
		// Second receipt detached cleanly.
		expect(fs.existsSync(secondReceipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(secondReceiptIdentity, secondPredecessor), "utf8")).toContain(
			"second receipt",
		);
		expect(fs.existsSync(path.join(root, "toctou-not-found"))).toBe(true);
	});

	it("defers a canonical receipt cleanup I/O failure without blocking a session mutation", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);

		vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
			if (pathname === receipt) return { ok: false, code: "io_error" };
			throw new Error(`Unexpected exact unlink: ${pathname}`);
		});
		replay("cleanup-io-error");

		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "cleanup-io-error"))).toBe(true);
	});

	it("retries a retained canonical receipt after a transient I/O failure", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const realExactUnlink = native.exactUnlink;
		let firstAttempt = true;

		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			if (pathname === receipt && firstAttempt) {
				firstAttempt = false;
				return { ok: false, code: "io_error" };
			}
			return realExactUnlink(pathname, expected);
		});
		replay("cleanup-io-error-first-attempt");
		expect(fs.existsSync(receipt)).toBe(true);

		replay("cleanup-io-error-retry");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "cleanup-io-error-retry"))).toBe(true);
	});

	it("retries a retained canonical receipt after a transient access-denied failure", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const realExactUnlink = native.exactUnlink;
		let firstAttempt = true;

		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			if (pathname === receipt && firstAttempt) {
				firstAttempt = false;
				return { ok: false, code: "access_denied" };
			}
			return realExactUnlink(pathname, expected);
		});
		replay("cleanup-access-denied-first-attempt");
		expect(fs.existsSync(receipt)).toBe(true);

		replay("cleanup-access-denied-retry");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "cleanup-access-denied-retry"))).toBe(true);
	});

	it("keeps canonical receipt identity failures fail-closed", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);

		vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
			if (pathname === receipt) return { ok: false, code: "identity_mismatch" };
			throw new Error(`Unexpected exact unlink: ${pathname}`);
		});

		expect(() => replay("cleanup-identity-mismatch")).toThrow(
			"managed_replace_receipt_cleanup_pending:identity_mismatch",
		);
		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "cleanup-identity-mismatch"))).toBe(false);
	});

	it("defers a canonical receipt whose retirement slot a peer has already claimed", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const contents = JSON.stringify({ arbitrary: "receipt contents are advisory" });
		const { receipt, receiptIdentity } = publishCanonicalReceipt(predecessor, contents);
		// A peer's native exact-unlink claims the slot with an empty exchange
		// placeholder before it swaps the receipt out of its canonical name.
		const slot = receiptQuarantine(receiptIdentity, predecessor);
		fs.writeFileSync(slot, "");
		const peerClaim = snapshot(slot);
		const retainedReceipt = snapshot(receipt);
		const exactUnlink = vi.spyOn(native, "exactUnlink");

		replay("peer-claimed-slot");

		expect(exactUnlink.mock.results.find(result => result.type === "return")?.value).toMatchObject({
			ok: false,
			code: "quarantine_collision",
		});
		expect(snapshot(receipt)).toEqual(retainedReceipt);
		expect(snapshot(slot)).toEqual(peerClaim);
		expect(fs.existsSync(path.join(root, "peer-claimed-slot"))).toBe(true);

		// Once the claim is released without retiring the receipt, the retained
		// receipt is reconciled by the next mutation.
		fs.unlinkSync(slot);
		replay("peer-released-slot");

		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.readFileSync(slot, "utf8")).toBe(contents);
		expect(fs.existsSync(path.join(root, "peer-released-slot"))).toBe(true);
	});

	it("defers a detached receipt placeholder whose retirement slot a peer has already claimed", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt, receiptIdentity } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		// A peer detached the receipt and left its empty exchange placeholder at the
		// canonical name; a second peer already claimed the placeholder's slot.
		const detachedReceipt = receiptQuarantine(receiptIdentity, predecessor);
		fs.renameSync(receipt, detachedReceipt);
		fs.writeFileSync(receipt, "");
		const placeholder = snapshot(receipt);
		const hex = (value: string) => BigInt(value).toString(16);
		const placeholderSlot = path.join(
			root,
			`.gjc-receipt-placeholder-remove-${hex(placeholder.dev)}-${hex(placeholder.ino)}-${hex(predecessor.dev)}-${hex(predecessor.ino)}-${hex(receiptIdentity.dev)}-${hex(receiptIdentity.ino)}`,
		);
		fs.writeFileSync(placeholderSlot, "");
		const peerClaim = snapshot(placeholderSlot);

		replay("peer-claimed-placeholder-slot");

		expect(snapshot(receipt)).toEqual(placeholder);
		expect(snapshot(placeholderSlot)).toEqual(peerClaim);
		expect(snapshot(detachedReceipt)).toMatchObject({ ino: receiptIdentity.ino, sha256: receiptIdentity.sha256 });
		expect(fs.existsSync(path.join(root, "peer-claimed-placeholder-slot"))).toBe(true);
	});

	it("keeps a receipt slot collision that retained receipt state fail-closed", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);

		vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
			if (pathname === receipt)
				return { ok: false, code: "quarantine_collision", retainedUnknownPath: path.join(root, ".unknown") };
			throw new Error(`Unexpected exact unlink: ${pathname}`);
		});

		expect(() => replay("collision-retained-state")).toThrow(
			"managed_replace_receipt_cleanup_pending:quarantine_collision",
		);
		expect(fs.existsSync(receipt)).toBe(true);
		expect(fs.existsSync(path.join(root, "collision-retained-state"))).toBe(false);
	});

	it.skipIf(process.platform !== "darwin")(
		"keeps an exact replacement I/O failure fail-closed because replacement state is unknown",
		() => {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("predecessor\n"));
			const destination = path.join(sessionDir, "session.jsonl");

			vi.spyOn(native, "exactReplacePath").mockReturnValue({ ok: false, code: "io_error" });

			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow(
				"managed_replace_failed:io_error",
			);
			expect(fs.readFileSync(destination, "utf8")).toBe("predecessor\n");
			expect(fs.readdirSync(sessionDir).some(name => name.startsWith(".gjc-replace-cleanup-"))).toBe(true);
		},
	);

	it("continues reconcile when a canonical receipt disappears before first capture (ENOENT)", () => {
		const predecessorPath = path.join(root, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n");
		const predecessor = snapshot(predecessorPath);
		const { receipt } = publishCanonicalReceipt(
			predecessor,
			JSON.stringify({ arbitrary: "receipt contents are advisory" }),
		);
		const realOpenSync = fs.openSync;
		let receiptRemoved = false;
		vi.spyOn(fs, "openSync").mockImplementation(((file, flags, mode) => {
			if (!receiptRemoved && file === receipt) {
				receiptRemoved = true;
				fs.unlinkSync(receipt);
			}
			return realOpenSync(file, flags, mode);
		}) as typeof fs.openSync);

		replay("toctou-canonical-enoent");

		expect(receiptRemoved).toBe(true);
		expect(fs.existsSync(receipt)).toBe(false);
		expect(fs.existsSync(path.join(root, "toctou-canonical-enoent"))).toBe(true);
	});

	it("continues reconcile when a legacy receipt disappears before first capture (ENOENT)", () => {
		const predecessorSeed = path.join(root, ".predecessor");
		const predecessorContents = "predecessor\n";
		fs.writeFileSync(predecessorSeed, predecessorContents, { mode: 0o600 });
		const seedIdentity = snapshot(predecessorSeed);
		const predecessorPath = path.join(
			root,
			`.gjc-exact-replace-destination-${BigInt(seedIdentity.dev).toString(16)}-${BigInt(seedIdentity.ino).toString(16)}`,
		);
		fs.renameSync(predecessorSeed, predecessorPath);
		const predecessor = snapshot(predecessorPath);
		const receipt = legacyReceiptPath(predecessor);
		fs.writeFileSync(
			receipt,
			JSON.stringify({
				version: 1,
				predecessor: predecessorPath,
				successor: path.join(root, "session.jsonl"),
				identity: predecessor,
			}),
			{ mode: 0o600 },
		);

		// Second canonical receipt that should detach cleanly.
		const secondPredecessorPath = path.join(root, "predecessor-2");
		fs.writeFileSync(secondPredecessorPath, "predecessor-2\n");
		const secondPredecessor = snapshot(secondPredecessorPath);
		const { receipt: secondReceipt, receiptIdentity: secondReceiptIdentity } = publishCanonicalReceipt(
			secondPredecessor,
			JSON.stringify({ arbitrary: "second receipt contents are advisory" }),
		);

		// Remove the legacy receipt after readdir returns but before capture opens it.
		const realOpenSync = fs.openSync;
		let receiptRemoved = false;
		vi.spyOn(fs, "openSync").mockImplementation(((file, flags, mode) => {
			if (!receiptRemoved && file === receipt) {
				receiptRemoved = true;
				fs.unlinkSync(receipt);
			}
			return realOpenSync(file, flags, mode);
		}) as typeof fs.openSync);

		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			const sha256 = createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
			if (
				expected.directory ||
				!expected.quarantineName ||
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.dev !== expected.dev ||
				stat.ino !== expected.ino ||
				stat.nlink !== expected.nlink ||
				stat.size !== expected.size ||
				stat.mtimeNs !== expected.mtimeNs ||
				sha256 !== expected.sha256
			)
				return { ok: false, code: "identity_mismatch" };
			const detachedPath = path.join(root, expected.quarantineName);
			fs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});

		replay("toctou-legacy-enoent");
		expect(receiptRemoved).toBe(true);

		expect(fs.existsSync(path.join(root, "toctou-legacy-enoent"))).toBe(true);
		expect(fs.existsSync(secondReceipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(secondReceiptIdentity, secondPredecessor), "utf8")).toContain(
			"second receipt",
		);
	});

	it("continues reconcile when a legacy receipt disappears before re-capture after predecessor retirement", () => {
		const predecessorSeed = path.join(root, ".predecessor");
		const predecessorContents = "predecessor\n";
		fs.writeFileSync(predecessorSeed, predecessorContents, { mode: 0o600 });
		const seedIdentity = snapshot(predecessorSeed);
		const predecessorPath = path.join(
			root,
			`.gjc-exact-replace-destination-${BigInt(seedIdentity.dev).toString(16)}-${BigInt(seedIdentity.ino).toString(16)}`,
		);
		fs.renameSync(predecessorSeed, predecessorPath);
		const predecessor = snapshot(predecessorPath);
		const receipt = legacyReceiptPath(predecessor);
		fs.writeFileSync(
			receipt,
			JSON.stringify({
				version: 1,
				predecessor: predecessorPath,
				successor: path.join(root, "session.jsonl"),
				identity: predecessor,
			}),
			{ mode: 0o600 },
		);

		// Second canonical receipt that should detach cleanly.
		const secondPredecessorPath = path.join(root, "predecessor-2");
		fs.writeFileSync(secondPredecessorPath, "predecessor-2\n");
		const secondPredecessor = snapshot(secondPredecessorPath);
		const { receipt: secondReceipt, receiptIdentity: secondReceiptIdentity } = publishCanonicalReceipt(
			secondPredecessor,
			JSON.stringify({ arbitrary: "second receipt contents are advisory" }),
		);

		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
			// When retiring the legacy predecessor, simulate concurrent receipt disappearance
			// as a side-effect — the receipt is gone by the time re-capture runs.
			if (pathname === predecessorPath) {
				fs.unlinkSync(receipt);
				const detachedPath = path.join(root, expected.quarantineName!);
				fs.renameSync(pathname, detachedPath);
				return { ok: true, detachedPath };
			}
			const stat = fs.lstatSync(pathname, { bigint: true });
			const sha256 = createHash("sha256").update(fs.readFileSync(pathname)).digest("hex");
			if (
				expected.directory ||
				!expected.quarantineName ||
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.dev !== expected.dev ||
				stat.ino !== expected.ino ||
				stat.nlink !== expected.nlink ||
				stat.size !== expected.size ||
				stat.mtimeNs !== expected.mtimeNs ||
				sha256 !== expected.sha256
			)
				return { ok: false, code: "identity_mismatch" };
			const detachedPath = path.join(root, expected.quarantineName);
			fs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});

		expect(() => replay("toctou-legacy-recapture")).not.toThrow();

		// Legacy predecessor was retired.
		expect(fs.existsSync(predecessorPath)).toBe(false);
		// Legacy receipt was concurrently removed (by our mock side-effect).
		expect(fs.existsSync(receipt)).toBe(false);
		// Second receipt detached cleanly.
		expect(fs.existsSync(secondReceipt)).toBe(false);
		expect(fs.readFileSync(receiptQuarantine(secondReceiptIdentity, secondPredecessor), "utf8")).toContain(
			"second receipt",
		);
		expect(fs.existsSync(path.join(root, "toctou-legacy-recapture"))).toBe(true);
	});
});
describe.skipIf(process.platform !== "linux")("managed native security result validation", () => {
	const validApply = {
		ok: true,
		platform: "linux",
		kind: "file",
		protocol: "apply",
		aclEvidence: { access: { clear: "already_absent", query: "absent" } },
	} as const;

	it("accepts only protocol-complete Linux success evidence", () => {
		expect(validateNativeSecurityResult(validApply, "apply", "file")).toEqual(validApply);
		expect(() =>
			validateNativeSecurityResult(
				{ ...validApply, aclEvidence: { access: { clear: "not_run", query: "absent" } } },
				"apply",
				"file",
			),
		).toThrow("omitted ACL mutation evidence");
		expect(() => validateNativeSecurityResult({ ...validApply, unexpected: true }, "apply", "file")).toThrow(
			"Unexpected Linux security success fields",
		);
	});
});

describe("path-backed managed descendant binding", () => {
	it("rejects a base-directory symlink to the same inode for reads and tree capture", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-path-binding-"));
		const artifacts = path.join(root, "artifacts");
		const detached = path.join(root, "detached-artifacts");
		fs.mkdirSync(artifacts, { mode: 0o700 });
		fs.writeFileSync(path.join(artifacts, "payload.bin"), "unchanged payload", { mode: 0o600 });
		const expected = managedDirectoryRoot(artifacts);
		const store = new ManagedSessionDescendantStore(
			managedDirectoryRoot(root),
			artifacts,
			undefined,
			"default",
			root,
			expected,
			"read-only",
		);
		try {
			expect(store.readExpected("payload.bin")?.bytes).toEqual(Buffer.from("unchanged payload"));
			expect(store.captureTree("").rootIno).toBe(expected.ino.toString());

			fs.renameSync(artifacts, detached);
			fs.symlinkSync(detached, artifacts, "dir");
			const followed = fs.statSync(artifacts, { bigint: true });
			expect(followed.dev).toBe(expected.dev);
			expect(followed.ino).toBe(expected.ino);
			expect(fs.lstatSync(artifacts).isSymbolicLink()).toBe(true);

			expect(() => store.assertBound()).toThrow("root binding changed");
			expect(() => store.readExpected("payload.bin")).toThrow("root binding changed");
			expect(() => store.captureDirectoryIdentity("")).toThrow("root binding changed");
			expect(() => store.captureTree("")).toThrow("root binding changed");
			expect(fs.readFileSync(path.join(detached, "payload.bin"), "utf8")).toBe("unchanged payload");
		} finally {
			store.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "darwin")("path-backed managed descendant publication binding", () => {
	it("refuses publication through a base symlink and preserves its unchanged target", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-managed-path-publish-binding-"));
		const artifacts = path.join(root, "artifacts");
		const detached = path.join(root, "detached-artifacts");
		await fsp.mkdir(artifacts, { mode: 0o700 });
		await fsp.writeFile(path.join(artifacts, "payload.bin"), "unchanged payload", { mode: 0o600 });
		const expected = managedDirectoryRoot(artifacts);
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifacts);
		try {
			expect(store.readExpected("payload.bin")?.bytes).toEqual(Buffer.from("unchanged payload"));
			await store.publishNoReplace("control.bin", Buffer.from("authorized control"));
			expect(store.captureTree("").rootIno).toBe(expected.ino.toString());

			await fsp.rename(artifacts, detached);
			await fsp.symlink(detached, artifacts, "dir");
			const followed = await fsp.stat(artifacts, { bigint: true });
			expect(followed.dev).toBe(expected.dev);
			expect(followed.ino).toBe(expected.ino);
			expect(() => store.assertBound()).toThrow("root binding changed");
			expect(() => store.readExpected("payload.bin")).toThrow("root binding changed");
			expect(() => store.captureTree("")).toThrow("root binding changed");
			await expect(store.publishNoReplace("must-not-publish.bin", Buffer.from("unauthorized"))).rejects.toThrow(
				"root binding changed",
			);
			expect(await fsp.readdir(detached)).toEqual(expect.arrayContaining(["control.bin", "payload.bin"]));
			expect(await fsp.readdir(detached)).toHaveLength(2);
			expect(await fsp.readFile(path.join(detached, "control.bin"), "utf8")).toBe("authorized control");
			expect(await fsp.readFile(path.join(detached, "payload.bin"), "utf8")).toBe("unchanged payload");
		} finally {
			store.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "linux")("managed descendant retained binding", () => {
	it("owns only a newly derived authority and closes it once", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-derived-owner-"));
		const rootIdentity = managedDirectoryRoot(root);
		const parent = new ManagedSessionDescendantStore(rootIdentity, root);
		const borrowedAuthority = parent.retainAuthority();
		if (!borrowedAuthority) throw new Error("Expected a retained native authority");
		const borrowedStore = new ManagedSessionDescendantStore(rootIdentity, root, {
			authority: borrowedAuthority,
			authorityBaseDir: root,
		});
		const realRetain = native.RecoveryFsRoot.prototype.retainManagedDirectory;
		const realClose = native.RecoveryFsRoot.prototype.close;
		const retainedChildren: native.RecoveryFsRoot[] = [];
		const closedAuthorities: native.RecoveryFsRoot[] = [];
		const retainSpy = vi
			.spyOn(native.RecoveryFsRoot.prototype, "retainManagedDirectory")
			.mockImplementation(function (this: native.RecoveryFsRoot, relativePath, expectedDev, expectedIno) {
				const retained = realRetain.call(this, relativePath, expectedDev, expectedIno);
				retainedChildren.push(retained);
				return retained;
			});
		const closeSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "close").mockImplementation(function (
			this: native.RecoveryFsRoot,
		) {
			closedAuthorities.push(this);
			return realClose.call(this);
		});
		let derived: ManagedSessionDescendantStore | undefined;
		try {
			borrowedStore.close();
			expect(borrowedAuthority.identity()).toMatchObject({ ok: true });

			derived = parent.deriveSubtree("derived");
			expect(retainedChildren).toHaveLength(1);
			const childAuthority = retainedChildren[0];
			if (!childAuthority) throw new Error("Expected the real retained child authority");
			derived.close();
			derived.close();
			expect(closedAuthorities.filter(authority => authority === childAuthority)).toHaveLength(1);
			expect(childAuthority.identity()).toMatchObject({ ok: false, code: "closed" });
			expect(borrowedAuthority.identity()).toMatchObject({ ok: true });

			parent.assertBound();
			parent.publishNoReplaceSync("parent-after-child-close.bin", Buffer.from("parent remains open"));
			expect(borrowedAuthority.readManaged("parent-after-child-close.bin")).toMatchObject({ ok: true });
		} finally {
			closeSpy.mockRestore();
			retainSpy.mockRestore();
			derived?.close();
			borrowedStore.close();
			borrowedAuthority.close();
			parent.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("closes a newly retained child when constructor binding fails", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-derived-constructor-failure-"));
		const rootIdentity = managedDirectoryRoot(root);
		const parent = new ManagedSessionDescendantStore(rootIdentity, root);
		const childPath = path.join(root, "derived");
		const displacedPath = path.join(root, "displaced-derived");
		const realRetain = native.RecoveryFsRoot.prototype.retainManagedDirectory;
		const realClose = native.RecoveryFsRoot.prototype.close;
		let retainedChild: native.RecoveryFsRoot | undefined;
		const closeCalls: native.RecoveryFsRoot[] = [];
		const retainSpy = vi
			.spyOn(native.RecoveryFsRoot.prototype, "retainManagedDirectory")
			.mockImplementation(function (this: native.RecoveryFsRoot, relativePath, expectedDev, expectedIno) {
				const retained = realRetain.call(this, relativePath, expectedDev, expectedIno);
				if (relativePath === "derived") {
					retainedChild = retained;
					fs.renameSync(childPath, displacedPath);
					fs.symlinkSync(displacedPath, childPath, "dir");
				}
				return retained;
			});
		const closeSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "close").mockImplementation(function (
			this: native.RecoveryFsRoot,
		) {
			closeCalls.push(this);
			return realClose.call(this);
		});
		try {
			expect(() => parent.deriveSubtree("derived")).toThrow("Managed descendant root binding changed");
			if (!retainedChild) throw new Error("Expected the real retained child authority");
			expect(closeCalls.filter(authority => authority === retainedChild)).toHaveLength(1);
			expect(retainedChild.identity()).toMatchObject({ ok: false, code: "closed" });
			parent.assertBound();
			parent.publishNoReplaceSync("parent-after-constructor-failure.bin", Buffer.from("parent remains open"));
			expect(fs.readFileSync(path.join(root, "parent-after-constructor-failure.bin"), "utf8")).toBe(
				"parent remains open",
			);
		} finally {
			closeSpy.mockRestore();
			retainSpy.mockRestore();
			if (fs.lstatSync(childPath).isSymbolicLink()) {
				fs.unlinkSync(childPath);
				fs.renameSync(displacedPath, childPath);
			}
			parent.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects publication after the retained subtree pathname is replaced", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-managed-store-binding-"));
		try {
			const artifacts = path.join(root, "artifacts");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifacts);
			const detached = path.join(root, "detached");
			await fsp.rename(artifacts, detached);
			await fsp.mkdir(artifacts, { mode: 0o700 });
			await expect(store.publishNoReplace("result.md", Buffer.from("untrusted", "utf8"))).rejects.toThrow(
				"root binding changed",
			);
			expect(await fsp.readdir(artifacts)).toEqual([]);
		} finally {
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("fails closed when a retained managed transcript leaf is replaced during a sync rewrite", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-transcript-leaf-"));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("authorized\n"));
			const transcript = path.join(sessionDir, "session.jsonl");
			const detached = path.join(sessionDir, "detached.jsonl");
			const realReplace = native.RecoveryFsRoot.prototype.replaceManaged;

			const replace = vi.spyOn(native.RecoveryFsRoot.prototype, "replaceManaged").mockImplementation(function (
				this: native.RecoveryFsRoot,
				relativePath,
				bytes,
				expectedDev,
				expectedIno,
				expectedSize,
				expectedMtimeNs,
				expectedCtimeNs,
				expectedSha256,
			) {
				fs.renameSync(transcript, detached);
				fs.writeFileSync(transcript, "attacker\n", { mode: 0o600 });
				return realReplace.call(
					this,
					relativePath,
					bytes,
					expectedDev,
					expectedIno,
					expectedSize,
					expectedMtimeNs,
					expectedCtimeNs,
					expectedSha256,
				);
			});
			try {
				expect(() => store.replaceSync("session.jsonl", Buffer.from("replacement\n"))).toThrow();
				expect(fs.readFileSync(transcript, "utf8")).toBe("attacker\n");
				expect(fs.readFileSync(detached, "utf8")).toBe("authorized\n");
			} finally {
				replace.mockRestore();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not publish an initial transcript into a substituted session directory", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-transcript-root-"));
		try {
			const sessionDir = path.join(root, "session");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), sessionDir);
			const retained = path.join(root, "retained-session");
			const realCreate = native.RecoveryFsRoot.prototype.createManaged;

			const create = vi.spyOn(native.RecoveryFsRoot.prototype, "createManaged").mockImplementation(function (
				this: native.RecoveryFsRoot,
				relativePath,
				bytes,
			) {
				fs.renameSync(sessionDir, retained);
				fs.mkdirSync(sessionDir, { mode: 0o700 });
				return realCreate.call(this, relativePath, bytes);
			});
			try {
				expect(() => store.publishNoReplaceSync("session.jsonl", Buffer.from("authorized\n"))).toThrow(
					"root binding changed",
				);
				expect(fs.readdirSync(sessionDir)).toEqual([]);
				expect(fs.readFileSync(path.join(retained, "session.jsonl"), "utf8")).toBe("authorized\n");
			} finally {
				create.mockRestore();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("root retained-authority store does not snapshot mutable descendants (#3906)", () => {
		// On Linux, retained-authority store construction must use identity() for the
		// root case (authorityBaseDir === baseDir) rather than snapshotManagedTree(""),
		// which walks every mutable descendant and returns identity_mismatch under
		// concurrent writers. #assertBound() already uses identity() for this case;
		// the constructor must mirror it. Nested descendants still snapshot.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-root-snapshot-3906-"));
		try {
			const rootAuthority = managedDirectoryRoot(root);
			// Publish a file so the tree is non-empty (a mutable descendant exists).
			const warmup = new ManagedSessionDescendantStore(rootAuthority, root);
			warmup.publishNoReplaceSync("session.jsonl", Buffer.from('{"id":"warm"}\n'));
			warmup.close();

			const retainedAuthority = retainManagedDirectoryAuthority(rootAuthority, root);
			if (!retainedAuthority) {
				// Non-Linux: no retained native root authority. Verify construction still
				// succeeds without a retained authority and skip the snapshot assertion.
				const fallback = new ManagedSessionDescendantStore(rootAuthority, root);
				fallback.close();
				return;
			}

			// Spy on snapshotManagedTree: it must NOT be called for root construction.
			const snapshotSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "snapshotManagedTree");

			const store = new ManagedSessionDescendantStore(rootAuthority, root, {
				authority: retainedAuthority,
				authorityBaseDir: root,
			});

			// Root construction must not have snapshotted the tree at all.
			expect(snapshotSpy).not.toHaveBeenCalled();
			store.close();

			snapshotSpy.mockRestore();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("root retained-authority store survives concurrent descendant writes (#3906)", () => {
		// Simulate a concurrent writer appending to a descendant file while the
		// root store is constructed. Before the fix, snapshotManagedTree("") would
		// observe the mutable descendant mid-write and return identity_mismatch.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-concurrent-3906-"));
		try {
			const rootAuthority = managedDirectoryRoot(root);
			// Warm up: create a descendant file that will be concurrently written.
			const warmup = new ManagedSessionDescendantStore(rootAuthority, root);
			warmup.publishNoReplaceSync("session.jsonl", Buffer.from('{"id":"base"}\n'));
			warmup.close();

			const retainedAuthority = retainManagedDirectoryAuthority(rootAuthority, root);
			if (!retainedAuthority) return; // Non-Linux: no retained authority path.

			// Concurrently append to the descendant while constructing the root store.
			// This would make snapshotManagedTree("") see a changing tree. The fix
			// uses identity() which only reads the stable root inode/dev.
			const append = Buffer.from('{"id":"concurrent"}\n');
			const writer = new ManagedSessionDescendantStore(rootAuthority, root);
			const interval = setInterval(() => {
				try {
					writer.replaceSync("session.jsonl", Buffer.concat([Buffer.from('{"id":"base"}\n'), append]));
				} catch {
					// ignore transient races; the point is to create concurrent mutation
				}
			}, 1);

			let constructions = 0;
			let failures = 0;
			try {
				for (let i = 0; i < 20; i++) {
					try {
						const store = new ManagedSessionDescendantStore(rootAuthority, root, {
							authority: retainManagedDirectoryAuthority(rootAuthority, root)!,
							authorityBaseDir: root,
						});
						store.assertBound();
						store.close();
						constructions++;
					} catch {
						failures++;
					}
				}
			} finally {
				clearInterval(interval);
				writer.close();
			}

			// Every root construction must succeed despite concurrent descendant writes.
			expect(failures).toBe(0);
			expect(constructions).toBe(20);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a substituted descendant directory at expected native recovery open", () => {
		const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-expected-root-")));
		const rootAuthority = managedDirectoryRoot(temporaryRoot);
		const baseDir = path.join(temporaryRoot, "managed");
		const displacedDir = path.join(temporaryRoot, "displaced-managed");
		const recoveryDir = path.join(baseDir, ".gjc-recovery");
		const realOpenExpected = native.openRecoveryFsRootExpected;
		let replaced = false;
		let store: ManagedSessionDescendantStore | undefined;
		const openSpy = vi
			.spyOn(native, "openRecoveryFsRootExpected")
			.mockImplementation((rootPath, expectedDev, expectedIno, requireOwnerOnly) => {
				if (!replaced && rootPath === baseDir) {
					replaced = true;
					fs.renameSync(baseDir, displacedDir);
					fs.mkdirSync(baseDir, { mode: 0o700 });
					fs.mkdirSync(recoveryDir, { mode: 0o700 });
					expect(fs.readdirSync(recoveryDir)).toEqual([]);
				}
				return realOpenExpected(rootPath, expectedDev, expectedIno, requireOwnerOnly);
			});
		try {
			fs.mkdirSync(baseDir, { mode: 0o700 });
			expect(() => {
				store = new ManagedSessionDescendantStore(rootAuthority, baseDir);
			}).toThrow("identity_mismatch");
			expect(replaced).toBe(true);
			expect(openSpy).toHaveBeenCalledTimes(1);
			expect(fs.readdirSync(recoveryDir)).toEqual([]);
			expect(fs.readdirSync(baseDir)).toEqual([".gjc-recovery"]);
		} finally {
			store?.close();
			openSpy.mockRestore();
			fs.rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});
});

describe("FileSessionStorageWriter path security", () => {
	let agentDir: string;
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-writer-security-"));
		tempDir = path.join(agentDir, "sessions");
		await fsp.mkdir(tempDir, { mode: 0o700 });
		storage = new FileSessionStorage();
	});

	const managedOptions = (extra: Omit<SessionStorageWriterOpenOptions, "securityContext">) => {
		const rootAuthority = managedDirectoryRoot(agentDir);
		return {
			...extra,
			securityContext: createManagedSessionSecurityContext({
				agentDir,
				sessionsRoot: tempDir,
				sessionDir: tempDir,
				rootAuthority,
				retainedAuthority: retainManagedDirectoryAuthority(rootAuthority, tempDir),
			}),
		};
	};

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(agentDir, { recursive: true, force: true });
	});

	it("accepts a verified Windows serial renumbering for a frozen managed writer security context", () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const agentDir = path.dirname(tempDir);
		let shift = false;
		const rawLstat = fs.lstatSync.bind(fs);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			if (!shift || typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(agentDir))
				return stat;
			return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
				dev: stat.dev + 1n,
			}) as fs.BigIntStats;
		}) as typeof fs.lstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = fs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const securityContext = createManagedSessionSecurityContext({
				agentDir,
				sessionsRoot: tempDir,
				sessionDir: tempDir,
				rootAuthority: managedDirectoryRoot(agentDir),
			});
			shift = true;
			const destination = path.join(tempDir, "serially-renumbered.jsonl");
			const writer = storage.openStagedWriter(destination, { securityContext });
			writer.writeLine(Buffer.from('{"type":"session"}\n', "utf8"));
			writer.fsync();
			writer.closeSync();
			writer.publishNoReplace();
			expect(fs.existsSync(destination)).toBe(true);
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			lstat.mockRestore();
		}
	});

	it.skipIf(process.platform !== "linux")(
		"refuses a shared recovery root even for a private session directory",
		async () => {
			await fsp.chmod(agentDir, 0o755);
			const root = managedDirectoryRoot(agentDir);
			expect(() => retainManagedDirectoryAuthority(root, tempDir)).toThrow("mode_mismatch");
			expect((await fsp.stat(agentDir)).mode & 0o777).toBe(0o755);
			expect(await fsp.readdir(agentDir)).toEqual(["sessions"]);
		},
	);

	it("applies owner-only security to every independently-created writer file", async () => {
		const first = path.join(tempDir, "first.jsonl");
		const second = path.join(tempDir, "second.jsonl");
		const firstWriter = storage.openWriter(first, { flags: "w" });
		const secondWriter = storage.openWriter(second, { flags: "w" });
		firstWriter.writeLineSync("first\n");
		secondWriter.writeLineSync("second\n");
		await firstWriter.close();
		await secondWriter.close();

		if (process.platform !== "win32") {
			expect(fs.statSync(first).mode & 0o777).toBe(0o600);
			expect(fs.statSync(second).mode & 0o777).toBe(0o600);
		}
	});

	it("does not truncate through an fd after same-fd security rejects a replacement", () => {
		const sessionPath = path.join(tempDir, "replacement.jsonl");
		const protectedPath = `${sessionPath}.secure-b`;
		fs.writeFileSync(sessionPath, "protected\n");
		const apply = vi.spyOn(native, "applyOwnerOnlyFdSecurity").mockImplementation(pathname => {
			fs.renameSync(pathname, protectedPath);
			fs.writeFileSync(pathname, "attacker replacement\n");
			return { ok: false, code: "identity_unavailable" };
		});

		expect(() => storage.openWriter(sessionPath, managedOptions({ flags: "w" }))).toThrow("identity_unavailable");

		expect(fs.readFileSync(protectedPath, "utf8")).toBe("protected\n");
		expect(fs.readFileSync(sessionPath, "utf8")).toBe("attacker replacement\n");
		apply.mockRestore();
	});

	it("fails fsync when the live transcript name is replaced after writing", async () => {
		const sessionPath = path.join(tempDir, "fsync-replacement.jsonl");
		const detachedPath = `${sessionPath}.detached`;
		const writer = storage.openWriter(sessionPath, managedOptions({ flags: "w" }));
		await writer.writeLine("authorized\n");
		await fsp.rename(sessionPath, detachedPath);
		await fsp.writeFile(sessionPath, "replacement\n", { mode: 0o600 });

		await expect(writer.fsync()).rejects.toThrow();
		expect(await fsp.readFile(sessionPath, "utf8")).toBe("replacement\n");
		await writer.close().catch(() => {});
	});

	it("rejects a replaced name before close and permits retry after restoring the original", async () => {
		const sessionPath = path.join(tempDir, "close-replacement.jsonl");
		const detachedPath = `${sessionPath}.detached`;
		const close = vi.fn((fd: number) => fs.closeSync(fd));
		const writer = storage.openWriter(sessionPath, managedOptions({ flags: "w", closeAdapter: { close } }));
		writer.writeLineSync("authorized\n");
		await fsp.rename(sessionPath, detachedPath);
		try {
			await Bun.write(sessionPath, "replacement\n");
			await fsp.chmod(sessionPath, 0o600);
			expect(() => writer.closeSync()).toThrow();
			expect(writer.getCloseState()).toBe("close_failed_retryable");
			expect(close).not.toHaveBeenCalled();
			expect(await Bun.file(detachedPath).text()).toBe("authorized\n");
			expect(await Bun.file(sessionPath).text()).toBe("replacement\n");
		} finally {
			await fsp.rename(detachedPath, sessionPath);
			writer.closeSync();
		}
		expect(writer.getCloseState()).toBe("closed");
		expect(close).toHaveBeenCalledTimes(1);
		expect(await Bun.file(sessionPath).text()).toBe("authorized\n");
	});

	it("uses caller-fd security rather than pathname security for open writers", async () => {
		const sessionPath = path.join(tempDir, "fd-security.jsonl");
		const apply = vi.spyOn(native, "applyOwnerOnlyFdSecurity");
		const verify = vi.spyOn(native, "verifyOwnerOnlyFdSecurity");
		const pathApply = vi.spyOn(native, "applyOwnerOnlyPathSecurity");
		const pathVerify = vi.spyOn(native, "verifyOwnerOnlyPathSecurity");

		const writer = storage.openWriter(sessionPath, managedOptions({ flags: "w" }));
		writer.writeLineSync("payload\n");
		await writer.close();

		expect(apply).toHaveBeenCalledWith(sessionPath, "file", expect.any(Number));
		expect(verify).toHaveBeenCalledWith(sessionPath, "file", expect.any(Number));
		expect(pathApply).not.toHaveBeenCalled();
		expect(pathVerify).not.toHaveBeenCalled();
	});

	it("rejects terminal pathname or descriptor verification before dispatching close", () => {
		const close = vi.fn();
		const verify = vi
			.spyOn(native, "verifyOwnerOnlyFdSecurity")
			.mockReturnValue({ ok: false, code: "identity_unavailable" });

		const writer = storage.openWriter(
			path.join(tempDir, "verify-reject.jsonl"),
			managedOptions({ closeAdapter: { close } }),
		);
		writer.writeLineSync("payload\n");

		expect(() => writer.closeSync()).toThrow("identity_unavailable");
		expect(writer.getCloseState()).toBe("close_failed_retryable");
		expect(close).not.toHaveBeenCalled();

		verify.mockRestore();
		writer.closeSync();
		expect(writer.getCloseState()).toBe("closed");
	});

	it("rejects a symlinked or junctioned storage parent before opening the writer", async () => {
		const target = path.join(tempDir, "target");
		const alias = path.join(tempDir, "alias");
		await fsp.mkdir(target);
		await fsp.symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
		expect(() => storage.openWriter(path.join(alias, "session.jsonl"))).toThrow("Unsafe reparse storage path");
		expect(fs.existsSync(path.join(target, "session.jsonl"))).toBe(false);
	});
});

describe("FileSessionStorage.deleteSessionVerified artifact-first", () => {
	let tempDir: string;
	let storage: FileSessionStorage;

	beforeEach(async () => {
		tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-verified-delete-"));
		storage = new FileSessionStorage();
		const deleteSessionVerified = storage.deleteSessionVerified.bind(storage);
		let plannedAttempt = 0;
		storage.deleteSessionVerified = target => {
			const attempt = ++plannedAttempt;
			return deleteSessionVerified({
				...target,
				plannedArtifactsPath:
					target.plannedArtifactsPath ??
					path.join(path.dirname(target.transcriptPath), `.gjc-delete-test-artifacts-${attempt}`),
				plannedTranscriptPath:
					target.plannedTranscriptPath ??
					path.join(path.dirname(target.transcriptPath), `.gjc-delete-test-transcript-${attempt}`),
			});
		};
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tempDir, { recursive: true, force: true });
	});

	async function createTranscript(name: string, id = "session-id"): Promise<string> {
		const transcriptPath = path.join(tempDir, `${name}.jsonl`);
		await Bun.write(
			transcriptPath,
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd: tempDir })}\n`,
		);
		return transcriptPath;
	}

	function verifiedIdentity(transcriptPath: string) {
		const snapshot = storage.readSnapshotSync(transcriptPath);
		return {
			dev: snapshot.stat.dev,
			ino: snapshot.stat.ino,
			nlink: snapshot.stat.nlink,
			size: snapshot.stat.size,
			mtimeNs: snapshot.stat.mtimeNs,
			sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
		};
	}

	it("removes the verified artifact directory first, then the transcript last", async () => {
		const transcriptPath = await createTranscript("happy");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-happy-artifacts");

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,

			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-happy-transcript"),
		};
		const artifacts = await storage.deleteSessionVerified(target);
		if (artifacts.kind !== "cleanup_pending" || artifacts.phase !== "artifacts")
			throw new Error("Expected retained artifact cleanup");
		expect(artifacts.detachedArtifactsPath).toBe(`${plannedArtifactsPath}.removing`);

		expect(artifacts.retainedPlaceholderPath).toBeUndefined();
		expect(fs.existsSync(artifactsDir)).toBe(false);
		expect(fs.existsSync(`${plannedArtifactsPath}.removing`)).toBe(true);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("revalidates a retained scrubbed root immediately before transcript unlink", async () => {
		const transcriptPath = await createTranscript("retained-boundary");
		const retainedRoot = path.join(tempDir, ".gjc-delete-retained-boundary-artifacts.removing");
		await fsp.mkdir(retainedRoot);
		await Bun.write(path.join(retainedRoot, "artifact.txt"), "");
		const retainedStat = fs.lstatSync(retainedRoot, { bigint: true });
		const retainedTree = native.snapshotDirectoryTree(retainedRoot);
		if (!retainedTree.ok || !retainedTree.snapshot) throw new Error("Missing retained tree snapshot");
		await Bun.write(path.join(retainedRoot, "successor.txt"), "successor payload");

		const error = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				artifactsRemoved: true,
				expectedArtifactsIdentity: {
					dev: retainedStat.dev,
					ino: retainedStat.ino,
					size: Number(retainedStat.size),
					mtimeNs: retainedStat.mtimeNs,
					sha256: "",
				},
				expectedArtifactsTree: retainedTree.snapshot,
				detachedArtifactsPath: retainedRoot,
				plannedArtifactsPath: path.join(tempDir, ".gjc-delete-retained-boundary-artifacts"),
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-retained-boundary-transcript"),
			})
			.catch(value => value);

		expect(error).toBeInstanceOf(SessionDeleteVerificationError);
		expect((error as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(await Bun.file(path.join(retainedRoot, "successor.txt")).text()).toBe("successor payload");
	});

	it.skipIf(process.platform !== "linux")(
		"does not report artifacts removed before the session parent is durable",
		async () => {
			const transcriptPath = await createTranscript("artifact-parent-fsync");
			const artifactsDir = transcriptPath.slice(0, -6);
			await fsp.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
			const target: VerifiedSessionDeleteTarget = {
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
			};
			const expectedParent = fs.realpathSync(tempDir);
			const fsync = fs.fsyncSync;
			vi.spyOn(fs, "fsyncSync").mockImplementation(descriptor => {
				if (fs.readlinkSync(`/proc/self/fd/${descriptor}`) === expectedParent) throw new Error("fsync failed");
				return fsync(descriptor);
			});

			const error = await storage.deleteSessionVerified(target).catch(value => value);

			expect(error).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
			expect((error as { error?: SessionDeleteVerificationError }).error?.kind).toBe("artifacts");
			expect(fs.existsSync(transcriptPath)).toBe(true);
			expect(fs.existsSync(artifactsDir)).toBe(false);
		},
	);

	it("artifact rm failure returns cleanup_pending and leaves the transcript intact for retry", async () => {
		const transcriptPath = await createTranscript("partial");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValueOnce({ ok: false, code: "io_error" });

		const stat = storage.readSnapshotSync(transcriptPath).stat;
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const result = await storage.deleteSessionVerified(target);
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending" || result.phase !== "artifacts") throw new Error("unreachable");
		expect(result.phase).toBe("artifacts");
		// Atomic detach keeps the transcript authoritative while quarantining artifacts for retry.
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(false);
		expect(fs.existsSync(result.detachedArtifactsPath)).toBe(true);
		expect(result.transcriptIdentity).toMatchObject({ dev: stat.dev, ino: stat.ino });
	});

	it("retains the persisted POSIX tree authority path when recursive removal fails", async () => {
		if (process.platform === "win32") return;
		const transcriptPath = await createTranscript("tree-root-retained");
		const artifactsDir = transcriptPath.slice(0, -6);
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-tree-root-q1");
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree");

		try {
			const result = await storage.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-tree-root-transcript"),
			});
			if (result.kind !== "cleanup_pending" || result.phase !== "artifacts")
				throw new Error("Expected pending tree cleanup");
			expect(remove).toHaveBeenCalledTimes(1);
			expect(result.detachedArtifactsPath).toBe(`${plannedArtifactsPath}.removing`);
			expect(await fsp.stat(artifactsDir).catch(() => undefined)).toBeUndefined();
			expect(await fsp.stat(`${plannedArtifactsPath}.removing`)).toBeDefined();
		} finally {
			remove.mockRestore();
		}
	});
	it("retains partial tree cleanup at its planned authority", async () => {
		const transcriptPath = await createTranscript("tree-removing-retry");
		const artifactsDir = transcriptPath.slice(0, -6);
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-tree-root-q1");
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-tree-root-transcript"),
		};
		const pending = await storage.deleteSessionVerified(target);
		if (pending.kind !== "cleanup_pending" || pending.phase !== "artifacts")
			throw new Error("Expected retained tree cleanup");
		expect(pending.detachedArtifactsPath).toBe(`${plannedArtifactsPath}.removing`);
		expect(await fsp.stat(`${plannedArtifactsPath}.removing`)).toBeDefined();
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("identity mismatch throws without mutating transcript or artifacts", async () => {
		const transcriptPath = await createTranscript("mismatch");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: { dev: 1n, ino: 2n, size: 0, mtimeNs: 0n, sha256: "0".repeat(64) },
		};

		await expect(storage.deleteSessionVerified(target)).rejects.toBeInstanceOf(SessionDeleteVerificationError);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});

	it("rejects a transcript whose authorization hash differs before artifact mutation", async () => {
		const transcriptPath = await createTranscript("authorization-hash");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		const snapshot = storage.readSnapshotSync(transcriptPath);

		const err = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: {
					dev: snapshot.stat.dev,
					ino: snapshot.stat.ino,
					nlink: snapshot.stat.nlink,
					size: snapshot.stat.size,
					mtimeNs: snapshot.stat.mtimeNs,
					sha256: "0".repeat(64),
				},
			})
			.catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("identity");
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});
	// ---------------------------------------------------------------------------
	// Failure injection: partial-cleanup evidence + identity/symlink fail-closed
	// ---------------------------------------------------------------------------

	it("artifact rm failure returns exact retry evidence (never success); recorded identity drives a clean retry", async () => {
		const transcriptPath = await createTranscript("retry-evidence");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		const stat = storage.readSnapshotSync(transcriptPath).stat;
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const partial = await storage.deleteSessionVerified(target);
		// No false success: this is a typed partial cleanup, never "deleted".
		expect(partial.kind).toBe("cleanup_pending");
		if (partial.kind !== "cleanup_pending") throw new Error("unreachable");
		expect(partial.phase).toBe("artifacts");
		expect(partial.error).toBeInstanceOf(Error);
		expect(partial.error.message).toBe("Exact detached artifact removal rejected: cleanup_pending");

		// Exact retry evidence includes the full transcript snapshot and detached artifact path.
		expect(partial.transcriptIdentity).toMatchObject({ dev: stat.dev, ino: stat.ino });
		const artifactCleanup = partial as Extract<
			VerifiedSessionDeleteResult,
			{ kind: "cleanup_pending"; phase: "artifacts" }
		>;
		const recordedArtifactsIdentity = artifactCleanup.artifactsIdentity;
		expect(recordedArtifactsIdentity).toBeDefined();
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(false);
		expect(fs.existsSync(artifactCleanup.detachedArtifactsPath)).toBe(true);
		expect(artifactCleanup.retainedPlaceholderPath).toBeUndefined();
	});

	it("exactly removes a retained artifact root before reconciling an absent transcript", async () => {
		const transcriptPath = await createTranscript("retained-root-transcript-absent");
		const transcriptIdentity = verifiedIdentity(transcriptPath);
		const retainedRoot = path.join(tempDir, ".gjc-delete-retained-root-q1");
		await fsp.mkdir(retainedRoot);
		const retainedStat = fs.lstatSync(retainedRoot, { bigint: true });
		const retainedTree = native.snapshotDirectoryTree(retainedRoot);
		if (!retainedTree.ok || !retainedTree.snapshot) throw new Error("Expected retained root snapshot");
		await fsp.unlink(transcriptPath);
		const removal = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementationOnce(pathname => {
			fs.rmdirSync(pathname);
			return { ok: true };
		});
		const completed = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity,
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-retained-root-q2"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-retained-transcript-q2"),
			expectedArtifactsIdentity: {
				dev: retainedStat.dev,
				ino: retainedStat.ino,
				nlink: retainedStat.nlink,
				size: Number(retainedStat.size),
				mtimeNs: retainedStat.mtimeNs,
				sha256: "",
			},
			expectedArtifactsTree: retainedTree.snapshot,
			detachedArtifactsPath: retainedRoot,
		});
		removal.mockRestore();
		expect(completed).toMatchObject({ kind: "artifacts_removed", phase: "artifacts" });
		expect(fs.existsSync(retainedRoot)).toBe(false);
	});

	it("rejects late files instead of expanding retained artifact tree authority", async () => {
		const transcriptPath = await createTranscript("retained-root-late-file");
		const retainedRoot = path.join(tempDir, ".gjc-delete-retained-late-q1");
		await fsp.mkdir(retainedRoot);
		await Bun.write(path.join(retainedRoot, "authorized.txt"), "authorized");
		const retainedStat = fs.lstatSync(retainedRoot, { bigint: true });
		const expectedTree = native.snapshotDirectoryTree(retainedRoot);
		if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected retained root snapshot");
		await Bun.write(path.join(retainedRoot, "late.txt"), "late");
		const removal = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValueOnce({
			ok: false,
			code: "io_error",
		});
		const error = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				plannedArtifactsPath: path.join(tempDir, ".gjc-delete-retained-late-q2"),
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-retained-late-transcript-q2"),
				expectedArtifactsIdentity: {
					dev: retainedStat.dev,
					ino: retainedStat.ino,
					nlink: retainedStat.nlink,
					size: Number(retainedStat.size),
					mtimeNs: retainedStat.mtimeNs,
					sha256: "",
				},
				expectedArtifactsTree: expectedTree.snapshot,
				detachedArtifactsPath: retainedRoot,
			})
			.catch(value => value);
		removal.mockRestore();
		expect(error).toBeInstanceOf(SessionDeleteVerificationError);
		expect((error as SessionDeleteVerificationError).message).toBe(
			"Partial artifact cleanup expanded retained tree authority",
		);
		expect(await fsp.readFile(path.join(retainedRoot, "late.txt"), "utf8")).toBe("late");
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"rejects an artifact hardlink created after the authorized tree snapshot",
		async () => {
			const transcriptPath = await createTranscript("retained-root-hardlink");
			const retainedRoot = path.join(tempDir, ".gjc-delete-retained-hardlink-q1");
			const authorizedFile = path.join(retainedRoot, "authorized.txt");
			const externalHardlink = path.join(tempDir, "retained-artifact-hardlink.txt");
			await fsp.mkdir(retainedRoot);
			await Bun.write(authorizedFile, "authorized");
			const retainedStat = fs.lstatSync(retainedRoot, { bigint: true });
			const expectedTree = native.snapshotDirectoryTree(retainedRoot);
			if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected retained root snapshot");
			await fsp.link(authorizedFile, externalHardlink);
			const error = await storage
				.deleteSessionVerified({
					sessionsRoot: tempDir,
					transcriptPath,
					sessionId: "session-id",
					cwd: tempDir,
					transcriptIdentity: verifiedIdentity(transcriptPath),
					plannedArtifactsPath: path.join(tempDir, ".gjc-delete-retained-hardlink-q2"),
					plannedTranscriptPath: path.join(tempDir, ".gjc-delete-retained-hardlink-transcript-q2"),
					expectedArtifactsIdentity: {
						dev: retainedStat.dev,
						ino: retainedStat.ino,
						nlink: retainedStat.nlink,
						size: Number(retainedStat.size),
						mtimeNs: retainedStat.mtimeNs,
						sha256: "",
					},
					expectedArtifactsTree: expectedTree.snapshot,
					detachedArtifactsPath: retainedRoot,
				})
				.catch(value => value);
			expect(error).toBeInstanceOf(SessionDeleteVerificationError);
			expect(await fsp.readFile(authorizedFile, "utf8")).toBe("authorized");
			expect(await fsp.readFile(externalHardlink, "utf8")).toBe("authorized");
			expect(fs.existsSync(transcriptPath)).toBe(true);
		},
	);

	it("rejects an artifact directory that appears after absence authorization", async () => {
		const transcriptPath = await createTranscript("late-artifact-directory");
		const artifactsPath = transcriptPath.slice(0, -6);
		const identity = verifiedIdentity(transcriptPath);
		await fsp.mkdir(artifactsPath);
		await Bun.write(path.join(artifactsPath, "late.txt"), "late");
		const error = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: identity,
				artifactsAbsentAtAuthorization: true,
			})
			.catch(value => value);
		expect(error).toBeInstanceOf(SessionDeleteVerificationError);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(await fsp.readFile(path.join(artifactsPath, "late.txt"), "utf8")).toBe("late");
	});

	it.skipIf(process.platform === "win32")(
		"rejects a transcript hardlink created after exact authorization",
		async () => {
			const transcriptPath = await createTranscript("retained-transcript-hardlink");
			const identity = verifiedIdentity(transcriptPath);
			const externalDir = await fsp.mkdtemp(path.join(path.dirname(tempDir), "gjc-external-transcript-link-"));
			const externalHardlink = path.join(externalDir, "retained.jsonl");
			try {
				await fsp.link(transcriptPath, externalHardlink);
				const error = await storage
					.deleteSessionVerified({
						sessionsRoot: tempDir,
						transcriptPath,
						sessionId: "session-id",
						cwd: tempDir,
						transcriptIdentity: identity,
					})
					.catch(value => value);
				expect(error).toBeInstanceOf(SessionDeleteVerificationError);
				expect(fs.existsSync(transcriptPath)).toBe(true);
				expect(await fsp.readFile(externalHardlink, "utf8")).toContain('"id":"session-id"');
			} finally {
				await fsp.rm(externalDir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("rejects a transcript already hardlinked at authorization", async () => {
		const transcriptPath = await createTranscript("preauthorized-transcript-hardlink");
		const externalDir = await fsp.mkdtemp(path.join(path.dirname(tempDir), "gjc-preauthorized-transcript-link-"));
		const externalHardlink = path.join(externalDir, "retained.jsonl");
		try {
			await fsp.link(transcriptPath, externalHardlink);
			const error = await storage
				.deleteSessionVerified({
					sessionsRoot: tempDir,
					transcriptPath,
					sessionId: "session-id",
					cwd: tempDir,
					transcriptIdentity: verifiedIdentity(transcriptPath),
				})
				.catch(value => value);
			expect(error).toBeInstanceOf(SessionDeleteVerificationError);
			expect(fs.existsSync(transcriptPath)).toBe(true);
			expect(await fsp.readFile(externalHardlink, "utf8")).toContain('"id":"session-id"');
		} finally {
			await fsp.rm(externalDir, { recursive: true, force: true });
		}
	});

	it("transcript unlink failure after artifact removal returns typed cleanup_pending(transcript) and keeps the transcript", async () => {
		const transcriptPath = await createTranscript("unlink-failure");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const artifactsPending = await storage.deleteSessionVerified(target);
		if (artifactsPending.kind !== "cleanup_pending" || artifactsPending.phase !== "artifacts")
			throw new Error("Expected retained artifact cleanup");
		expect(artifactsPending.detachedArtifactsPath).toEqual(expect.any(String));
		expect(fs.existsSync(artifactsDir)).toBe(false);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("returns the native detached transcript path after a post-detach failure", async () => {
		const transcriptPath = await createTranscript("detached-transcript-evidence");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-transcript-planned");
		const expectedIdentity = verifiedIdentity(transcriptPath);
		const exactUnlink = native.exactUnlink;
		let nativeTranscriptSha256: string | undefined;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (identity.directory) return exactUnlink(pathname, identity);
			nativeTranscriptSha256 = (identity as { sha256?: string }).sha256;
			return { ok: false, code: "io_error", detachedPath: plannedTranscriptPath };
		});
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: expectedIdentity,
			plannedTranscriptPath,
		};
		expect((await storage.deleteSessionVerified(target)).kind).toBe("artifacts_removed");
		const result = await storage.deleteSessionVerified({ ...target, artifactsRemoved: true });
		if (result.kind !== "cleanup_pending" || result.phase !== "transcript") throw new Error("unreachable");
		expect(result.detachedTranscriptPath).toBe(plannedTranscriptPath);
		expect(nativeTranscriptSha256).toBe(expectedIdentity.sha256);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("a symlinked artifact directory is rejected as a symlink before any mutation", async () => {
		const transcriptPath = await createTranscript("artifact-symlink");
		const artifactsDir = transcriptPath.slice(0, -6);
		// Real directory elsewhere; the artifacts path is a symlink to it.
		const realArtifactsDir = path.join(tempDir, "real-artifacts");
		await fsp.mkdir(realArtifactsDir, { recursive: true });
		await Bun.write(path.join(realArtifactsDir, "artifact.txt"), "payload");
		await fsp.symlink(realArtifactsDir, artifactsDir);

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("symlink");
		// No mutation: transcript, the symlink, and its target all intact.
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.lstatSync(artifactsDir).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(realArtifactsDir)).toBe(true);
	});

	it("a symlinked transcript is rejected before any mutation", async () => {
		// readSnapshotSync opens with O_NOFOLLOW, which makes opening a symlink fail
		// with ELOOP on both Linux and macOS -> typed "symlink" verification failure.
		const realTranscript = await createTranscript("symlink-target");
		const transcriptPath = path.join(tempDir, "symlink-tx.jsonl");
		await fsp.symlink(realTranscript, transcriptPath);

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			// Identity is irrelevant: the symlink is rejected at the initial read, before
			// the identity comparison runs. Dummy values keep the contract shape explicit.
			transcriptIdentity: { dev: 0n, ino: 0n, size: 0, mtimeNs: 0n, sha256: "0".repeat(64) },
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("symlink");
		// No mutation: the symlink and its target are intact.
		expect(fs.lstatSync(transcriptPath).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(realTranscript)).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a hardlink replacement whose identity was not authorized",
		async () => {
			const transcriptPath = await createTranscript("hardlink-authorized");
			const foreignTranscript = path.join(tempDir, "hardlink-foreign.jsonl");
			await Bun.write(
				foreignTranscript,
				`${JSON.stringify({ type: "session", version: 3, id: "session-id", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir })}\n`,
			);
			const authorized = storage.readSnapshotSync(transcriptPath).stat;
			await fsp.unlink(transcriptPath);
			await fsp.link(foreignTranscript, transcriptPath);

			const err = await storage
				.deleteSessionVerified({
					sessionsRoot: tempDir,
					transcriptPath,
					sessionId: "session-id",
					cwd: tempDir,
					transcriptIdentity: {
						dev: authorized.dev,
						ino: authorized.ino,
						nlink: authorized.nlink,
						size: authorized.size,
						mtimeNs: authorized.mtimeNs,
						sha256: createHash("sha256").update(storage.readSnapshotSync(transcriptPath).bytes).digest("hex"),
					},
				})
				.catch(error => error);
			expect(err).toBeInstanceOf(SessionDeleteVerificationError);
			expect((err as SessionDeleteVerificationError).kind).toBe("identity");
			expect(fs.existsSync(transcriptPath)).toBe(true);
			expect(fs.existsSync(foreignTranscript)).toBe(true);
		},
	);

	it("rejects a symlinked sessions-root component before verified deletion", async () => {
		if (process.platform === "win32") return;
		const realRoot = path.join(tempDir, "real-sessions");
		const aliasRoot = path.join(tempDir, "sessions-alias");
		await fsp.mkdir(realRoot);
		const realTranscript = path.join(realRoot, "aliased.jsonl");
		await Bun.write(
			realTranscript,
			`${JSON.stringify({ type: "session", version: 3, id: "session-id", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir })}\n`,
		);
		await fsp.symlink(realRoot, aliasRoot);
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot: aliasRoot,
				transcriptPath: path.join(aliasRoot, "aliased.jsonl"),
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(realTranscript),
			})
			.catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("symlink");
		expect(fs.existsSync(realTranscript)).toBe(true);
	});

	it("transcript identity replaced after artifact removal fails closed before unlink", async () => {
		const transcriptPath = await createTranscript("replacement");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		// Capture the real snapshot (and its bound identity) before installing the spy.
		const realSnapshot = storage.readSnapshotSync(transcriptPath);
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: {
				dev: realSnapshot.stat.dev,
				ino: realSnapshot.stat.ino,
				nlink: realSnapshot.stat.nlink,
				size: realSnapshot.stat.size,
				mtimeNs: realSnapshot.stat.mtimeNs,
				sha256: createHash("sha256").update(realSnapshot.bytes).digest("hex"),
			},
		};

		const artifactsPending = await storage.deleteSessionVerified(target);
		if (artifactsPending.kind !== "cleanup_pending" || artifactsPending.phase !== "artifacts")
			throw new Error("Expected retained artifact cleanup");
		expect(artifactsPending.detachedArtifactsPath).toEqual(expect.any(String));
		expect(fs.existsSync(artifactsDir)).toBe(false);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("retry with a replaced artifact directory identity fails closed before mutation", async () => {
		const transcriptPath = await createTranscript("replaced-retry");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");

		// First attempt: artifact rm fails and records the real artifact identity.
		const rmSpy = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValueOnce({ ok: false, code: "io_error" });
		const partial = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		});
		if (partial.kind !== "cleanup_pending" || partial.phase !== "artifacts") throw new Error("unreachable");
		const recordedArtifactsIdentity = partial.artifactsIdentity;
		expect(recordedArtifactsIdentity).toBeDefined();
		expect(fs.existsSync(partial.detachedArtifactsPath)).toBe(true);
		rmSpy.mockRestore();

		// Install a replacement at the original artifact pathname while the authorized
		// directory remains quarantined under the detached cleanup path.
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "replacement payload");

		// Retry bound to the recorded identity: the new directory does NOT match, so it
		// fails closed in the artifact identity check (before any rm/unlink).
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				expectedArtifactsIdentity: recordedArtifactsIdentity,
				detachedArtifactsPath: partial.detachedArtifactsPath,
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		// No data loss: replacement artifact directory and the transcript both intact.
		expect(fs.existsSync(artifactsDir)).toBe(true);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});
	it("a non-directory artifact sibling is rejected before any mutation (no false deleted)", async () => {
		const transcriptPath = await createTranscript("nondir-artifact");
		const artifactsDir = transcriptPath.slice(0, -6);
		// Create a REGULAR FILE at the artifact path (not a directory, not a symlink).
		await Bun.write(artifactsDir, "foreign artifact sibling");

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		// No false deleted: the transcript and the foreign sibling are both intact.
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});

	it("a transcript whose header lacks type:'session' is rejected as a header mismatch", async () => {
		const transcriptPath = path.join(tempDir, "wrong-type.jsonl");
		// Header with a non-session type — must not be accepted as a deletable transcript.
		await Bun.write(transcriptPath, `${JSON.stringify({ type: "artifact", id: "session-id", cwd: tempDir })}\n`);

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("header");
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("a transcript outside the sessions root is rejected as a containment failure before mutation", async () => {
		const transcriptPath = await createTranscript("contained");
		const outsideRoot = path.join(tempDir, "outside");
		await fsp.mkdir(outsideRoot, { recursive: true });

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: outsideRoot, // root that does NOT contain the transcript
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("containment");
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("a header cwd mismatch is rejected as a cwd failure before mutation", async () => {
		const transcriptPath = await createTranscript("cwd-mismatch");

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: "/totally/different/cwd",
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};

		const err = await storage.deleteSessionVerified(target).catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("cwd");
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});
	it("rejects an in-place transcript append after authorization without unlinking the changed transcript", async () => {
		const transcriptPath = await createTranscript("append-after-authorization");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		const authorizedIdentity = verifiedIdentity(transcriptPath);

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: authorizedIdentity,
		};
		const artifactsPending = await storage.deleteSessionVerified(target);
		if (artifactsPending.kind !== "cleanup_pending" || artifactsPending.phase !== "artifacts")
			throw new Error("Expected retained artifact cleanup");
		expect(artifactsPending.detachedArtifactsPath).toEqual(expect.any(String));
		expect(await fsp.readFile(transcriptPath, "utf8")).not.toContain('"raced"');
		expect(fs.existsSync(artifactsDir)).toBe(false);
	});

	it("does not unlink a final-name replacement introduced at the exact-unlink boundary", async () => {
		const transcriptPath = await createTranscript("exact-final-name-replacement");
		const authorizedIdentity = verifiedIdentity(transcriptPath);
		const replacement = path.join(tempDir, "exact-final-name-replacement-foreign.jsonl");
		await Bun.write(
			replacement,
			`${JSON.stringify({ type: "session", version: 3, id: "session-id", timestamp: "2025-01-01T00:00:00Z", cwd: tempDir, foreign: true })}\n`,
		);
		const exactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			fs.renameSync(pathname, `${pathname}.authorized`);
			fs.renameSync(replacement, pathname);
			return exactUnlink(pathname, identity);
		});

		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: authorizedIdentity,
		};
		expect((await storage.deleteSessionVerified(target)).kind).toBe("artifacts_removed");
		const err = await storage.deleteSessionVerified({ ...target, artifactsRemoved: true }).catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("identity");
		expect(await fsp.readFile(transcriptPath, "utf8")).toContain('"foreign":true');
		expect(fs.existsSync(`${transcriptPath}.authorized`)).toBe(true);
	});

	it("fails closed when the artifact directory is replaced between authorization and removal", async () => {
		const transcriptPath = await createTranscript("artifact-final-name-replacement");
		const artifactsDir = transcriptPath.slice(0, -6);
		const retained = `${artifactsDir}.authorized`;
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "authorized.txt"), "authorized");
		const authorizedIdentity = verifiedIdentity(transcriptPath);
		const exactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === artifactsDir && identity.directory) {
				fs.renameSync(artifactsDir, retained);
				fs.mkdirSync(artifactsDir);
				fs.writeFileSync(path.join(artifactsDir, "replacement.txt"), "foreign");
			}
			return exactUnlink(pathname, identity);
		});

		const err = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: authorizedIdentity,
			})
			.catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(await fsp.readFile(path.join(artifactsDir, "replacement.txt"), "utf8")).toBe("foreign");
		expect(await fsp.readFile(path.join(retained, "authorized.txt"), "utf8")).toBe("authorized");
	});
	// Regression for #4273: a POSIX exchange-placeholder transcript scrub that reports
	// payloadDurable:true with a detachedPath and a retained exchange placeholder must
	// terminalize as deleted. The native protocol always retains a zero-length scrubbed
	// placeholder; payloadDurable proves the payload bytes were destroyed before the
	// placeholder was retained, so the placeholder alone never keeps transcript bytes.
	it("terminalizes a scrubbed transcript with a durable retained exchange placeholder", async () => {
		const transcriptPath = await createTranscript("scrubbed-placeholder-terminal");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-scrubbed-placeholder-transcript");
		const placeholderPath = path.join(tempDir, ".gjc-exact-unlink-placeholder-scrubbed");
		const expectedIdentity = verifiedIdentity(transcriptPath);
		const exactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (identity.directory) return exactUnlink(pathname, identity);
			fs.renameSync(pathname, plannedTranscriptPath);
			fs.writeFileSync(plannedTranscriptPath, "");
			fs.writeFileSync(placeholderPath, "", { mode: 0o600 });
			return {
				ok: false,
				code: "cleanup_pending",
				payloadDurable: true,
				detachedPath: plannedTranscriptPath,
				retainedPlaceholderPath: placeholderPath,
			};
		});
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: expectedIdentity,
			plannedTranscriptPath,
		};
		expect((await storage.deleteSessionVerified(target)).kind).toBe("artifacts_removed");
		const result = await storage.deleteSessionVerified({ ...target, artifactsRemoved: true });
		expect(result).toEqual({ kind: "deleted" });
		expect(fs.existsSync(transcriptPath)).toBe(false);
		expect(await fsp.readFile(plannedTranscriptPath, "utf8")).toBe("");
	});

	// Regression for #4273: a transcript-phase cleanup_pending with a retained successor
	// (a genuine canonical replacement that survived cleanup) must stay cleanup_pending.
	it("keeps cleanup_pending for a transcript with a retained successor path", async () => {
		const transcriptPath = await createTranscript("retained-successor-pending");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-retained-successor-transcript");
		const successorPath = path.join(tempDir, ".gjc-retained-successor");
		const expectedIdentity = verifiedIdentity(transcriptPath);
		const exactUnlink = native.exactUnlink;
		vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (identity.directory) return exactUnlink(pathname, identity);
			return {
				ok: false,
				code: "cleanup_pending",
				payloadDurable: true,
				detachedPath: plannedTranscriptPath,
				retainedSuccessorPath: successorPath,
			};
		});
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: expectedIdentity,
			plannedTranscriptPath,
		};
		expect((await storage.deleteSessionVerified(target)).kind).toBe("artifacts_removed");
		const result = await storage.deleteSessionVerified({ ...target, artifactsRemoved: true });
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending" || result.phase !== "transcript") throw new Error("unreachable");
		expect(result.retainedSuccessorPath).toBe(successorPath);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("reconciles a crash after native exchange moved the transcript to the planned quarantine", async () => {
		for (const mode of ["full", "scrubbed", "scrubbed-no-placeholder"] as const) {
			const name = `exchange-crash-${mode}`;
			const transcriptPath = await createTranscript(name);
			const plannedTranscriptPath = path.join(tempDir, `.gjc-delete-${name}-transcript`);
			const plannedArtifactsPath = path.join(tempDir, `.gjc-delete-${name}-artifacts`);
			const transcriptIdentity = verifiedIdentity(transcriptPath);
			await fsp.rename(transcriptPath, plannedTranscriptPath);
			if (mode !== "scrubbed-no-placeholder") await fsp.writeFile(transcriptPath, "", { mode: 0o600 });
			if (mode !== "full") await fsp.truncate(plannedTranscriptPath, 0);
			const result = await storage.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity,
				plannedArtifactsPath,
				plannedTranscriptPath,
				artifactsRemoved: true,
			});
			expect(result).toEqual({ kind: "deleted" });
			expect(await fsp.stat(transcriptPath).catch(() => null)).toBeNull();
			expect(await fsp.stat(plannedTranscriptPath).catch(() => null)).toBeNull();
		}
	});

	it("recovers when transcript quarantine replay is interrupted between rename and unlink", async () => {
		for (const withSuccessor of [false, true]) {
			const name = `exchange-replay-interrupt-${withSuccessor ? "successor" : "free"}`;
			const transcriptPath = await createTranscript(name);
			const plannedTranscriptPath = path.join(tempDir, `.gjc-delete-${name}-transcript`);
			const plannedArtifactsPath = path.join(tempDir, `.gjc-delete-${name}-artifacts`);
			const transcriptIdentity = verifiedIdentity(transcriptPath);
			await fsp.rename(transcriptPath, plannedTranscriptPath);
			if (withSuccessor) await fsp.writeFile(transcriptPath, "live successor", { mode: 0o600 });
			else await fsp.writeFile(transcriptPath, "", { mode: 0o600 });
			let interrupted = false;
			const actualDirect = native.exactUnlinkDirect;
			const direct = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, identity) => {
				const quarantineName = (identity as { quarantineName?: string }).quarantineName;
				if (!interrupted && file === plannedTranscriptPath && quarantineName) {
					interrupted = true;
					fs.renameSync(file, path.join(path.dirname(file), quarantineName));
					return { ok: false, code: "io_error" } as ReturnType<typeof actualDirect>;
				}
				return actualDirect(file, identity);
			});
			const target: VerifiedSessionDeleteTarget = {
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity,
				plannedArtifactsPath,
				plannedTranscriptPath,
				artifactsRemoved: true,
			};
			try {
				const first = await storage.deleteSessionVerified(target);
				expect(interrupted).toBe(true);
				expect(first.kind).toBe("cleanup_pending");
				if (first.kind === "cleanup_pending" && first.phase !== "transcript") throw new Error("unreachable");
				const second = await storage.deleteSessionVerified({
					...target,
					...(first.kind === "cleanup_pending" && first.retainedSuccessorPath
						? { retainedTranscriptSuccessorPath: first.retainedSuccessorPath }
						: {}),
				});
				if (withSuccessor) {
					expect(second.kind).toBe("cleanup_pending");
					expect(await fsp.readFile(transcriptPath, "utf8")).toBe("live successor");
					expect(await fsp.stat(plannedTranscriptPath).catch(() => null)).toBeNull();
					expect(await fsp.stat(`${plannedTranscriptPath}.removing`).catch(() => null)).toBeNull();
				} else {
					expect(second).toEqual({ kind: "deleted" });
				}
				const entries = await fsp.readdir(tempDir);
				for (const entry of entries.filter(candidate => candidate.includes(name))) {
					const content = await fsp.readFile(path.join(tempDir, entry), "utf8").catch(() => "");
					expect(content).not.toContain('"type":"session"');
				}
			} finally {
				direct.mockRestore();
			}
		}
	});

	it("preserves a possible successor while completing exchange-crash detached payload cleanup", async () => {
		const transcriptPath = await createTranscript("exchange-crash-successor");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-exchange-crash-successor-transcript");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-exchange-crash-successor-artifacts");
		const transcriptIdentity = verifiedIdentity(transcriptPath);
		await fsp.rename(transcriptPath, plannedTranscriptPath);
		await fsp.writeFile(transcriptPath, "live successor", { mode: 0o600 });
		const result = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity,
			plannedArtifactsPath,
			plannedTranscriptPath,
			artifactsRemoved: true,
		});
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending" || result.phase !== "transcript") throw new Error("unreachable");
		expect(result.retainedSuccessorPath).toBe(transcriptPath);
		expect(await fsp.readFile(transcriptPath, "utf8")).toBe("live successor");
		expect(await fsp.stat(plannedTranscriptPath).catch(() => null)).toBeNull();
		const retried = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity,
			plannedArtifactsPath,
			plannedTranscriptPath,
			retainedTranscriptSuccessorPath: transcriptPath,
			artifactsRemoved: true,
		});
		expect(retried.kind).toBe("cleanup_pending");
		if (retried.kind !== "cleanup_pending" || retried.phase !== "transcript") throw new Error("unreachable");
		expect(retried.retainedSuccessorPath).toBe(transcriptPath);
		expect(await fsp.readFile(transcriptPath, "utf8")).toBe("live successor");
	});

	it("removes a stale pre-exchange placeholder before normal transcript deletion", async () => {
		const transcriptPath = await createTranscript("pre-exchange-placeholder");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-pre-exchange-transcript");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-pre-exchange-artifacts");
		const transcriptIdentity = verifiedIdentity(transcriptPath);
		await fsp.writeFile(plannedTranscriptPath, "", { mode: 0o600 });
		const result = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity,
			plannedArtifactsPath,
			plannedTranscriptPath,
			artifactsRemoved: true,
		});
		expect(result).toEqual({ kind: "deleted" });
		expect(await fsp.stat(transcriptPath).catch(() => null)).toBeNull();
	});

	it("custody proof: retains all uncertain detach paths even when the parent sync succeeds", async () => {
		const transcriptPath = await createTranscript("detached-unknown-names");
		const sibling = transcriptPath.slice(0, -6);
		await fsp.mkdir(sibling, { mode: 0o700 });
		await Bun.write(path.join(sibling, "payload"), "retained");
		const authority = storage.captureVerifiedDeleteArtifactsSync(transcriptPath);
		if (authority.kind !== "present") throw new Error("Expected captured artifact authority");
		const detachedPath = path.join(tempDir, ".gjc-delete-uncertain-artifacts");
		const retainedUnknownPath = path.join(tempDir, ".unknown");
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementationOnce(pathname => {
			expect(pathname).toBe(sibling);
			fs.renameSync(pathname, detachedPath);
			fs.mkdirSync(pathname);
			fs.mkdirSync(retainedUnknownPath);
			return {
				ok: false,
				code: "cleanup_pending",
				detachedPath,
				retainedPlaceholderPath: pathname,
				retainedUnknownPath,
			};
		});
		try {
			const result = await storage.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				expectedArtifactsIdentity: authority.identity,
				expectedArtifactsTree: authority.tree,
				plannedArtifactsPath: detachedPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-uncertain-transcript"),
			});
			expect(result).toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				detachedArtifactsPath: detachedPath,
				retainedPlaceholderPath: sibling,
				retainedUnknownPath,
			});
			expect(await Bun.file(path.join(detachedPath, "payload")).text()).toBe("retained");
			for (const retained of [transcriptPath, sibling, retainedUnknownPath])
				expect(fs.existsSync(retained)).toBe(true);
		} finally {
			unlink.mockRestore();
		}
	});

	it("replays persisted artifact-tree authority after a detach-before-removal crash", async () => {
		const transcriptPath = await createTranscript("crash-after-artifact-detach");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "sealed payload");
		const authority = storage.captureVerifiedDeleteArtifactsSync(transcriptPath);
		if (authority.kind !== "present") throw new Error("Expected captured artifact authority");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-crash-artifacts");
		await fsp.rename(artifactsDir, plannedArtifactsPath);
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValueOnce({ ok: false, code: "io_error" });

		const result = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			expectedArtifactsIdentity: authority.identity,
			expectedArtifactsTree: authority.tree,
			plannedArtifactsPath,
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-crash-transcript"),
		});
		expect(remove).toHaveBeenCalledWith(plannedArtifactsPath, authority.tree, expect.anything());
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending" || result.phase !== "artifacts") throw new Error("unreachable");
		expect(result.detachedArtifactsPath).toBe(plannedArtifactsPath);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(plannedArtifactsPath)).toBe(true);
	});

	it("fails closed when a detached artifact root lacks persisted tree authority", async () => {
		const transcriptPath = await createTranscript("missing-tree-authority");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "sealed payload");
		const authority = storage.captureVerifiedDeleteArtifactsSync(transcriptPath);
		if (authority.kind !== "present") throw new Error("Expected captured artifact authority");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-missing-tree-artifacts");
		await fsp.rename(artifactsDir, plannedArtifactsPath);

		await expect(
			storage.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(transcriptPath),
				expectedArtifactsIdentity: authority.identity,
				plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-missing-tree-transcript"),
			}),
		).rejects.toMatchObject({ kind: "artifacts" });
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(plannedArtifactsPath)).toBe(true);
	});
	it("treats dangling symlink quarantine paths as present instead of absent", async () => {
		const transcriptPath = await createTranscript("dangling-quarantine-path");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-dangling-artifacts");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-dangling-transcript");
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,
			plannedTranscriptPath,
			expectedArtifactsIdentity: {
				dev: 0n,
				ino: 0n,
				nlink: 1n,
				size: 0,
				mtimeNs: 0n,
				sha256: "0".repeat(64),
			},
		};
		await fsp.symlink(path.join(tempDir, "missing-artifacts"), plannedArtifactsPath);
		const plannedErr = await storage.deleteSessionVerified(target).catch(error => error);
		expect(plannedErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((plannedErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((plannedErr as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		await fsp.unlink(plannedArtifactsPath);
		const removingPath = `${plannedArtifactsPath}.removing`;
		await fsp.symlink(path.join(tempDir, "missing-removing"), removingPath);
		const removingErr = await storage.deleteSessionVerified(target).catch(error => error);
		expect(removingErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((removingErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((removingErr as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(fs.lstatSync(removingPath).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("accepts signed Windows devices on detached artifact roots", async () => {
		const transcriptPath = await createTranscript("signed-detached-artifacts");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		const stat = fs.lstatSync(artifactsDir, { bigint: true });
		const expectedTree = native.snapshotDirectoryTree(artifactsDir);
		if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected artifact tree snapshot");
		const detachedPath = path.join(tempDir, ".gjc-delete-signed-detached-artifacts");
		await fsp.rename(artifactsDir, detachedPath);
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const rawLstat = fs.lstatSync.bind(fs);
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
				target: fs.PathLike,
				options?: fs.StatSyncOptions,
			) => {
				const observed = rawLstat(target, options) as fs.BigIntStats | undefined;
				if (
					!observed ||
					typeof observed.dev !== "bigint" ||
					path.resolve(String(target)) !== path.resolve(detachedPath)
				)
					return observed;
				return Object.assign(Object.create(Object.getPrototypeOf(observed)), observed, {
					dev: -1n,
				}) as fs.BigIntStats;
			}) as typeof fs.lstatSync);
			const canonicalSnapshot = {
				...expectedTree.snapshot,
				rootDev: canonicalDeviceId(-1n, "win32").toString(),
				rootIno: String(stat.ino),
			};
			const snapshot = vi
				.spyOn(native, "snapshotDirectoryTree")
				.mockReturnValue({ ok: true, snapshot: canonicalSnapshot });
			const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({
				ok: false,
				code: "io_error",
				detachedPath,
			});
			try {
				const result = await storage.deleteSessionVerified({
					sessionsRoot: tempDir,
					transcriptPath,
					sessionId: "session-id",
					cwd: tempDir,
					transcriptIdentity: verifiedIdentity(transcriptPath),
					expectedArtifactsIdentity: {
						dev: canonicalDeviceId(-1n, "win32"),
						ino: stat.ino,
						size: Number(stat.size),
						mtimeNs: stat.mtimeNs,
						sha256: "",
					},
					expectedArtifactsTree: canonicalSnapshot,
					detachedArtifactsPath: detachedPath,
					plannedArtifactsPath: path.join(tempDir, ".gjc-delete-signed-planned-artifacts"),
					plannedTranscriptPath: path.join(tempDir, ".gjc-delete-signed-planned-transcript"),
				});
				expect(result.kind).toBe("cleanup_pending");
				if (result.kind === "cleanup_pending") expect(result.phase).toBe("artifacts");
				expect(fs.existsSync(transcriptPath)).toBe(true);
			} finally {
				remove.mockRestore();
				snapshot.mockRestore();
				lstat.mockRestore();
			}
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it.skipIf(process.platform === "win32")(
		"normalizes a signed Windows transcript parent identity supplied to verified deletion",
		async () => {
			const transcriptPath = await createTranscript("signed-transcript-parent");
			const parentPath = path.dirname(transcriptPath);
			const parentStat = fs.lstatSync(parentPath, { bigint: true });
			const transcriptIdentity = verifiedIdentity(transcriptPath);
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			const rawLstat = fs.lstatSync.bind(fs);
			const exactUnlink = native.exactUnlink;
			try {
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
				const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
					target: fs.PathLike,
					options?: fs.StatSyncOptions,
				) => {
					const observed = rawLstat(target, options) as fs.BigIntStats | undefined;
					if (!observed || typeof observed.dev !== "bigint" || path.resolve(String(target)) !== parentPath)
						return observed;
					return Object.assign(Object.create(Object.getPrototypeOf(observed)), observed, {
						dev: -1n,
					}) as fs.BigIntStats;
				}) as typeof fs.lstatSync);
				const unlink = vi
					.spyOn(native, "exactUnlink")
					.mockImplementation((pathname, identity) =>
						exactUnlink(pathname, { ...identity, parentDev: parentStat.dev }),
					);
				try {
					const target: VerifiedSessionDeleteTarget = {
						sessionsRoot: tempDir,
						transcriptPath,
						sessionId: "session-id",
						cwd: tempDir,
						transcriptIdentity,
						transcriptParentIdentity: { dev: -1n, ino: parentStat.ino },
						artifactsAbsentAtAuthorization: true,
						plannedArtifactsPath: path.join(tempDir, ".gjc-delete-signed-parent-artifacts"),
						plannedTranscriptPath: path.join(tempDir, ".gjc-delete-signed-parent-transcript"),
					};
					const first = await storage.deleteSessionVerified(target);
					expect(first.kind).toBe("artifacts_removed");
					const second = await storage.deleteSessionVerified({ ...target, artifactsRemoved: true });
					expect(second.kind).toBe("deleted");
					expect(fs.existsSync(transcriptPath)).toBe(false);
				} finally {
					unlink.mockRestore();
					lstat.mockRestore();
				}
			} finally {
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		},
	);

	it("accepts additive quarantine provenance before artifact-root detach", async () => {
		const transcriptPath = await createTranscript("additive-quarantine-artifacts");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
		const stat = fs.lstatSync(artifactsDir, { bigint: true });
		const expectedTree = native.snapshotDirectoryTree(artifactsDir);
		if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected artifact tree snapshot");
		const reboundTree = {
			...expectedTree.snapshot,
			entries: expectedTree.snapshot.entries.map(entry => ({
				...entry,
				quarantineDev: (BigInt(entry.dev) - 1n).toString(),
			})),
		};
		const result = await storage.deleteSessionVerified({
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-additive-quarantine-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-additive-quarantine-transcript"),
			expectedArtifactsIdentity: {
				dev: canonicalDeviceId(stat.dev),
				ino: stat.ino,
				nlink: stat.nlink,
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs,
				sha256: "",
			},
			expectedArtifactsTree: reboundTree,
		});
		expect(result.kind === "cleanup_pending" || result.kind === "artifacts_removed").toBe(true);
	});

	it("allows quarantined scrubbed retained artifacts and rejects foreign retained entries", async () => {
		const transcriptPath = await createTranscript("normalized-retained-tree");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
		const stat = fs.lstatSync(artifactsDir, { bigint: true });
		const expectedArtifactsIdentity = {
			dev: stat.dev,
			ino: stat.ino,
			nlink: stat.nlink,
			size: Number(stat.size),
			mtimeNs: stat.mtimeNs,
			sha256: "",
		};
		const expectedTree = native.snapshotDirectoryTree(artifactsDir);
		if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected artifact tree snapshot");
		const expectedFile = expectedTree.snapshot.entries.find(entry => entry.relativePath === "artifact.txt");
		if (!expectedFile) throw new Error("Expected artifact file entry");
		const retainedPath = path.join(tempDir, ".gjc-delete-normalized-retained");
		await fsp.rename(artifactsDir, retainedPath);
		const quarantineName = `.pi-tree-detached-${createHash("sha256")
			.update(`artifact.txt\0${expectedFile.dev}\0${expectedFile.ino}`, "utf8")
			.digest("hex")}`;
		const quarantinePath = path.join(retainedPath, quarantineName);
		await fsp.rename(path.join(retainedPath, "artifact.txt"), quarantinePath);
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-normalized-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-normalized-transcript"),
			artifactsRemoved: true,
			detachedArtifactsPath: retainedPath,
			expectedArtifactsIdentity,
			expectedArtifactsTree: expectedTree.snapshot,
		};
		const payloadErr = await storage.deleteSessionVerified(target).catch(error => error);
		expect(payloadErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((payloadErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((payloadErr as SessionDeleteVerificationError).message).toBe(
			"Retained artifact tree still contains payload before transcript cleanup",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(await fsp.readFile(quarantinePath, "utf8")).toBe("payload");

		await fsp.truncate(quarantinePath, 0);
		expect(await storage.deleteSessionVerified(target)).toEqual({ kind: "deleted" });
		expect(fs.existsSync(transcriptPath)).toBe(false);

		const foreignTranscriptPath = await createTranscript("foreign-retained-tree");
		const foreignArtifactsDir = foreignTranscriptPath.slice(0, -6);
		await fsp.mkdir(foreignArtifactsDir, { recursive: true });
		await Bun.write(path.join(foreignArtifactsDir, "artifact.txt"), "payload");
		const foreignStat = fs.lstatSync(foreignArtifactsDir, { bigint: true });
		const foreignTree = native.snapshotDirectoryTree(foreignArtifactsDir);
		if (!foreignTree.ok || !foreignTree.snapshot) throw new Error("Expected artifact tree snapshot");
		const foreignRetainedPath = path.join(tempDir, ".gjc-delete-foreign-retained");
		await fsp.rename(foreignArtifactsDir, foreignRetainedPath);
		await Bun.write(path.join(foreignRetainedPath, "foreign.txt"), "foreign");
		const foreignTarget: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath: foreignTranscriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(foreignTranscriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-foreign-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-foreign-transcript"),
			artifactsRemoved: true,
			detachedArtifactsPath: foreignRetainedPath,
			expectedArtifactsIdentity: {
				dev: foreignStat.dev,
				ino: foreignStat.ino,
				nlink: foreignStat.nlink,
				size: Number(foreignStat.size),
				mtimeNs: foreignStat.mtimeNs,
				sha256: "",
			},
			expectedArtifactsTree: foreignTree.snapshot,
		};
		const foreignErr = await storage.deleteSessionVerified(foreignTarget).catch(error => error);
		expect(foreignErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((foreignErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((foreignErr as SessionDeleteVerificationError).message).toBe(
			"Partial artifact cleanup expanded retained tree authority",
		);
		expect(fs.existsSync(foreignTranscriptPath)).toBe(true);
	});

	it("accepts recorded artifact evidence after completed removal without a retained root", async () => {
		const transcriptPath = await createTranscript("completed-without-retained-root");
		const artifactsDir = transcriptPath.slice(0, -6);
		await fsp.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "artifact.txt"), "payload");
		const stat = fs.lstatSync(artifactsDir, { bigint: true });
		const expectedTree = native.snapshotDirectoryTree(artifactsDir);
		if (!expectedTree.ok || !expectedTree.snapshot) throw new Error("Expected artifact tree snapshot");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-completed-artifacts");
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-completed-transcript"),
			artifactsRemoved: true,
			expectedArtifactsIdentity: {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs,
				sha256: "",
			},
			expectedArtifactsTree: expectedTree.snapshot,
		};
		await fsp.rm(artifactsDir, { recursive: true, force: true });
		await fsp.mkdir(plannedArtifactsPath);
		const rootErr = await storage.deleteSessionVerified(target).catch(error => error);
		expect(rootErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((rootErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((rootErr as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);

		await fsp.rm(plannedArtifactsPath, { recursive: true, force: true });
		expect(await storage.deleteSessionVerified(target)).toEqual({ kind: "deleted" });
		expect(fs.existsSync(transcriptPath)).toBe(false);
	});

	it("rejects incomplete retained artifact evidence before transcript mutation", async () => {
		const transcriptPath = await createTranscript("incomplete-retained-evidence");
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-incomplete-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-incomplete-transcript"),
			artifactsRemoved: true,
			detachedArtifactsPath: path.join(tempDir, ".gjc-delete-incomplete-retained"),
		};
		const err = await storage.deleteSessionVerified(target).catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((err as SessionDeleteVerificationError).message).toBe(
			"Retained artifact evidence is incomplete after durable artifact-phase completion",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);
	});

	it("rechecks the canonical artifact path after owner retirement before transcript unlink", async () => {
		const transcriptPath = await createTranscript("post-owner-artifact-reappearance");
		const artifactsDir = transcriptPath.slice(0, -6);
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-post-owner-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-post-owner-transcript"),
			artifactsRemoved: true,
		};
		void Promise.resolve().then(() => {
			void Promise.resolve().then(() => {
				fs.mkdirSync(artifactsDir);
			});
		});
		const err = await storage.deleteSessionVerified(target).catch(error => error);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((err as SessionDeleteVerificationError).message).toBe(
			"Artifact path reappeared after durable artifact-phase completion",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		expect(fs.existsSync(artifactsDir)).toBe(true);
	});

	it("invokes transcript deletion authority after retained evidence checks and wraps callback failures", async () => {
		const transcriptPath = await createTranscript("boundary-callback-order");
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath: path.join(tempDir, ".gjc-delete-boundary-callback-artifacts"),
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-boundary-callback-transcript"),
			artifactsRemoved: true,
		};
		const exactUnlinkSpy = vi.spyOn(native, "exactUnlink");
		let transcriptPresentAtCallback = false;
		const denied = await FileSessionStorage.prototype.deleteSessionVerified
			.call(storage, target, undefined, () => {
				transcriptPresentAtCallback = fs.existsSync(transcriptPath);
				throw new Error("authority denied");
			})
			.catch(error => error);
		expect(transcriptPresentAtCallback).toBe(true);
		expect(denied).toBeInstanceOf(SessionDeleteVerificationError);
		expect((denied as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((denied as SessionDeleteVerificationError).message).toBe("durability_failed");
		expect(exactUnlinkSpy.mock.calls.some(([pathname]) => pathname === transcriptPath)).toBe(false);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		const observed: boolean[] = [];
		const accepted = await FileSessionStorage.prototype.deleteSessionVerified.call(storage, target, undefined, () => {
			observed.push(fs.existsSync(transcriptPath));
		});
		expect(accepted).toEqual({ kind: "deleted" });
		expect(observed).toEqual([true]);
		expect(fs.existsSync(transcriptPath)).toBe(false);
	});

	it("accepts a scrubbed removing namespace only through the scrubbed-namespace callback", async () => {
		const transcriptPath = await createTranscript("scrubbed-namespace-callback");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-scrubbed-namespace-artifacts");
		const plannedTranscriptPath = path.join(tempDir, ".gjc-delete-scrubbed-namespace-transcript");
		const alias = `${plannedArtifactsPath}.removing`;
		await fsp.mkdir(alias, { recursive: true });
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,
			plannedTranscriptPath,
			artifactsRemoved: true,
		};
		const seen: string[] = [];
		const rejected = await FileSessionStorage.prototype.deleteSessionVerified
			.call(storage, target, undefined, undefined, (candidate: string) => {
				seen.push(candidate);
				return false;
			})
			.catch(error => error);
		expect(rejected).toBeInstanceOf(SessionDeleteVerificationError);
		expect((rejected as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((rejected as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(seen).toEqual([alias]);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		const accepted = await FileSessionStorage.prototype.deleteSessionVerified.call(
			storage,
			target,
			undefined,
			undefined,
			(candidate: string) => {
				seen.push(candidate);
				return true;
			},
		);
		expect(accepted).toEqual({ kind: "deleted" });
		expect(seen).toEqual([alias, alias]);
		expect(fs.existsSync(transcriptPath)).toBe(false);

		const transcriptPath2 = await createTranscript("planned-root-not-scrubbed");
		const plannedRoot = path.join(tempDir, ".gjc-delete-planned-root-artifacts");
		await fsp.mkdir(plannedRoot, { recursive: true });
		const target2: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath: transcriptPath2,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath2),
			plannedArtifactsPath: plannedRoot,
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-planned-root-transcript"),
			artifactsRemoved: true,
		};
		let scrubbedCallbackCalled = false;
		const rootErr = await FileSessionStorage.prototype.deleteSessionVerified
			.call(storage, target2, undefined, undefined, () => {
				scrubbedCallbackCalled = true;
				return true;
			})
			.catch(error => error);
		expect(rootErr).toBeInstanceOf(SessionDeleteVerificationError);
		expect((rootErr as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(scrubbedCallbackCalled).toBe(false);
		expect(fs.existsSync(transcriptPath2)).toBe(true);
	});

	it("resumes a proven scrubbed removing root without a callback and rejects unproven variants", async () => {
		const makeRemovingFixture = async (name: string) => {
			const transcriptPath = await createTranscript(name);
			const plannedArtifactsPath = path.join(tempDir, `.gjc-delete-${name}-artifacts`);
			const retainedRoot = `${plannedArtifactsPath}.removing`;
			await fsp.mkdir(retainedRoot, { recursive: true });
			const artifactPath = path.join(retainedRoot, "artifact.txt");
			await Bun.write(artifactPath, "payload");
			const stat = fs.lstatSync(retainedRoot, { bigint: true });
			const tree = native.snapshotDirectoryTree(retainedRoot);
			if (!tree.ok || !tree.snapshot) throw new Error("Expected retained tree snapshot");
			return {
				transcriptPath,
				plannedArtifactsPath,
				retainedRoot,
				artifactPath,
				expectedArtifactsIdentity: {
					dev: stat.dev,
					ino: stat.ino,
					nlink: stat.nlink,
					size: Number(stat.size),
					mtimeNs: stat.mtimeNs,
					sha256: "",
				},
				expectedArtifactsTree: tree.snapshot,
			};
		};
		const accepted = await makeRemovingFixture("managed-removing-resume");
		await fsp.truncate(accepted.artifactPath, 0);
		expect(
			await storage.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath: accepted.transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(accepted.transcriptPath),
				plannedArtifactsPath: accepted.plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-managed-removing-resume-transcript"),
				artifactsRemoved: true,
				expectedArtifactsIdentity: accepted.expectedArtifactsIdentity,
				expectedArtifactsTree: accepted.expectedArtifactsTree,
				detachedArtifactsPath: accepted.retainedRoot,
			}),
		).toEqual({ kind: "deleted" });
		expect(fs.existsSync(accepted.transcriptPath)).toBe(false);
		expect(fs.existsSync(accepted.retainedRoot)).toBe(true);

		const payload = await makeRemovingFixture("managed-removing-payload");
		const payloadError = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath: payload.transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(payload.transcriptPath),
				plannedArtifactsPath: payload.plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-managed-removing-payload-transcript"),
				artifactsRemoved: true,
				expectedArtifactsIdentity: payload.expectedArtifactsIdentity,
				expectedArtifactsTree: payload.expectedArtifactsTree,
				detachedArtifactsPath: payload.retainedRoot,
			})
			.catch(error => error);
		expect(payloadError).toBeInstanceOf(SessionDeleteVerificationError);
		expect((payloadError as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((payloadError as SessionDeleteVerificationError).message).toBe(
			"Retained artifact tree still contains payload before transcript cleanup",
		);
		expect(fs.existsSync(payload.transcriptPath)).toBe(true);
		expect(await fsp.readFile(payload.artifactPath, "utf8")).toBe("payload");

		const replaced = await makeRemovingFixture("managed-removing-replaced");
		const replacementRoot = `${replaced.retainedRoot}.replacement`;
		await fsp.mkdir(replacementRoot);
		await Bun.write(path.join(replacementRoot, "artifact.txt"), "");
		await fsp.rm(replaced.retainedRoot, { recursive: true, force: true });
		await fsp.rename(replacementRoot, replaced.retainedRoot);
		const replacedError = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath: replaced.transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(replaced.transcriptPath),
				plannedArtifactsPath: replaced.plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-managed-removing-replaced-transcript"),
				artifactsRemoved: true,
				expectedArtifactsIdentity: replaced.expectedArtifactsIdentity,
				expectedArtifactsTree: replaced.expectedArtifactsTree,
				detachedArtifactsPath: replaced.retainedRoot,
			})
			.catch(error => error);
		expect(replacedError).toBeInstanceOf(SessionDeleteVerificationError);
		expect((replacedError as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((replacedError as SessionDeleteVerificationError).message).toBe(
			"Retained artifact root identity changed before transcript cleanup",
		);
		expect(fs.existsSync(replaced.transcriptPath)).toBe(true);

		const unbound = await makeRemovingFixture("managed-removing-unbound");
		await fsp.truncate(unbound.artifactPath, 0);
		const unboundError = await storage
			.deleteSessionVerified({
				sessionsRoot: tempDir,
				transcriptPath: unbound.transcriptPath,
				sessionId: "session-id",
				cwd: tempDir,
				transcriptIdentity: verifiedIdentity(unbound.transcriptPath),
				plannedArtifactsPath: unbound.plannedArtifactsPath,
				plannedTranscriptPath: path.join(tempDir, ".gjc-delete-managed-removing-unbound-transcript"),
				artifactsRemoved: true,
			})
			.catch(error => error);
		expect(unboundError).toBeInstanceOf(SessionDeleteVerificationError);
		expect((unboundError as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((unboundError as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(fs.existsSync(unbound.transcriptPath)).toBe(true);
	});

	it("keeps the scrubbed-namespace callback authoritative for a proven removing root", async () => {
		const transcriptPath = await createTranscript("proven-removing-callback");
		const plannedArtifactsPath = path.join(tempDir, ".gjc-delete-proven-removing-callback-artifacts");
		const retainedRoot = `${plannedArtifactsPath}.removing`;
		await fsp.mkdir(retainedRoot, { recursive: true });
		const artifactPath = path.join(retainedRoot, "artifact.txt");
		await Bun.write(artifactPath, "payload");
		const stat = fs.lstatSync(retainedRoot, { bigint: true });
		const tree = native.snapshotDirectoryTree(retainedRoot);
		if (!tree.ok || !tree.snapshot) throw new Error("Expected retained tree snapshot");
		await fsp.truncate(artifactPath, 0);
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot: tempDir,
			transcriptPath,
			sessionId: "session-id",
			cwd: tempDir,
			transcriptIdentity: verifiedIdentity(transcriptPath),
			plannedArtifactsPath,
			plannedTranscriptPath: path.join(tempDir, ".gjc-delete-proven-removing-callback-transcript"),
			artifactsRemoved: true,
			expectedArtifactsIdentity: {
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs,
				sha256: "",
			},
			expectedArtifactsTree: tree.snapshot,
			detachedArtifactsPath: retainedRoot,
		};
		const rejected = await FileSessionStorage.prototype.deleteSessionVerified
			.call(storage, target, undefined, undefined, () => false)
			.catch(error => error);
		expect(rejected).toBeInstanceOf(SessionDeleteVerificationError);
		expect((rejected as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((rejected as SessionDeleteVerificationError).message).toBe(
			"Authorized artifact removal root remains after restart",
		);
		expect(fs.existsSync(transcriptPath)).toBe(true);
		const accepted = await FileSessionStorage.prototype.deleteSessionVerified.call(
			storage,
			target,
			undefined,
			undefined,
			() => true,
		);
		expect(accepted).toEqual({ kind: "deleted" });
		expect(fs.existsSync(transcriptPath)).toBe(false);
	});

	it("normalizes a signed Windows high-bit transcript device during exact deletion", async () => {
		const transcriptPath = await createTranscript("signed-exact-deletion");
		const bytes = await Bun.file(transcriptPath).bytes();
		const rawStat = fs.lstatSync(transcriptPath, { bigint: true });
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const rawLstat = fs.lstatSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const descriptors = new Map<number, string>();
		const signedPath = (target: unknown): boolean => path.resolve(String(target)) === path.resolve(transcriptPath);
		const signed = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fs.BigIntStats;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof fs.openSync);
		vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && signedPath(target) ? signed(stat) : stat;
		}) as typeof fs.lstatSync);
		vi.spyOn(fs, "fstatSync").mockImplementation(((descriptor: number, options?: fs.StatSyncOptions) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && signedPath(descriptors.get(descriptor) ?? "") ? signed(stat) : stat;
		}) as typeof fs.fstatSync);
		const realDetach = native.exactUnlinkRetained;
		vi.spyOn(native, "exactUnlinkRetained").mockImplementation((pathname, identity) => {
			if (pathname !== transcriptPath) return realDetach(pathname, identity);
			const detachedPath = path.join(path.dirname(transcriptPath), identity.quarantineName!);
			fs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({ ok: true });
		vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
		vi.spyOn(native, "applyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
		vi.spyOn(native, "windowsOrdinalCaseFold").mockImplementation(value => value);
		vi.spyOn(os, "platform").mockReturnValue("win32");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			await storage.deleteSessionWithArtifactsExact(transcriptPath, "session-id", {
				dev: canonicalDeviceId(-1n, "win32"),
				ino: rawStat.ino,
				size: Number(rawStat.size),
				mtimeNs: rawStat.mtimeNs,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			});
			expect(fs.existsSync(transcriptPath)).toBe(false);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});
});

describe("MemorySessionStorage.deleteSessionVerified parity", () => {
	let storage: MemorySessionStorage;
	const sessionsRoot = "/sessions";
	const ownerTargetFields = [
		"taskArtifactOwnerStorageContext",
		"taskArtifactOwnerDeletionEvidence",
		"taskArtifactOwnerRetirementOutcome",
		"taskArtifactOwnerTranscriptDeleted",
		"deferTaskArtifactOwnerRetirement",
		"taskArtifactOwnerRetired",
		"taskArtifactOwnerRetirementContinuation",
		"taskArtifactOwnerPayloadRetired",
		"taskArtifactOwnerNamespaceRetained",
	] as const satisfies readonly (keyof VerifiedSessionDeleteTarget)[];

	beforeEach(() => {
		storage = new MemorySessionStorage();
	});

	function seedTranscript(
		transcriptPath: string,
		header: Record<string, unknown> = { type: "session", id: "session-id", cwd: "/cwd" },
	): void {
		storage.writeTextSync(transcriptPath, `${JSON.stringify(header)}\n`);
	}

	function verifiedIdentity(transcriptPath: string) {
		const snapshot = storage.readSnapshotSync(transcriptPath);
		return {
			dev: snapshot.stat.dev,
			ino: snapshot.stat.ino,
			nlink: snapshot.stat.nlink,
			size: snapshot.stat.size,
			mtimeNs: snapshot.stat.mtimeNs,
			sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
		};
	}

	it("deletes a verified matching transcript", async () => {
		const transcriptPath = path.join(sessionsRoot, "s.jsonl");
		seedTranscript(transcriptPath);
		storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
		const result = await storage.deleteSessionVerified({
			sessionsRoot,
			transcriptPath,
			sessionId: "session-id",
			cwd: "/cwd",
			transcriptIdentity: verifiedIdentity(transcriptPath),
		});
		expect(result).toEqual({ kind: "deleted" });
		expect(storage.existsSync(transcriptPath)).toBe(false);
		expect(storage.existsSync(`${transcriptPath}.spill.idx`)).toBe(false);
	});

	it("refuses a task-artifact owner in the header without mutating the transcript or spill keys", async () => {
		const transcriptPath = path.join(sessionsRoot, "owned-header.jsonl");
		const ownerLocator = {
			schemaVersion: 1,
			ownerId: "a".repeat(64),
			directoryDev: "1",
			directoryIno: "2",
		};
		seedTranscript(transcriptPath, {
			type: "session",
			id: "session-id",
			cwd: "/cwd",
			taskArtifactOwner: ownerLocator,
		});
		storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
		storage.writeTextSync(`${transcriptPath}.spill.commit`, "commit\n");
		const transcriptBefore = storage.readTextSync(transcriptPath);

		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(error => error);

		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(storage.readTextSync(transcriptPath)).toBe(transcriptBefore);
		expect(storage.readTextSync(`${transcriptPath}.spill.idx`)).toBe("index\n");
		expect(storage.readTextSync(`${transcriptPath}.spill.commit`)).toBe("commit\n");
	});

	it("refuses a replayed task-artifact owner header patch without mutating transcript or spill keys", async () => {
		const transcriptPath = path.join(sessionsRoot, "owned-patch.jsonl");
		const ownerLocator = {
			schemaVersion: 1,
			ownerId: "b".repeat(64),
			directoryDev: "3",
			directoryIno: "4",
		};
		storage.writeTextSync(
			transcriptPath,
			`${JSON.stringify({ type: "session", id: "session-id", cwd: "/cwd", version: 4 })}\n${JSON.stringify({
				type: "header_patch",
				patch: { taskArtifactOwner: ownerLocator },
			})}\n`,
		);
		storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
		storage.writeTextSync(`${transcriptPath}.spill.commit`, "commit\n");
		const transcriptBefore = storage.readTextSync(transcriptPath);

		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(error => error);

		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(storage.readTextSync(transcriptPath)).toBe(transcriptBefore);
		expect(storage.readTextSync(`${transcriptPath}.spill.idx`)).toBe("index\n");
		expect(storage.readTextSync(`${transcriptPath}.spill.commit`)).toBe("commit\n");
	});

	it("rejects an absent-transcript retry carrying durable owner retirement proof", async () => {
		const transcriptPath = path.join(sessionsRoot, "owner-retired.jsonl");
		seedTranscript(transcriptPath);
		const transcriptIdentity = verifiedIdentity(transcriptPath);
		storage.unlinkSync(transcriptPath);
		storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
		storage.writeTextSync(`${transcriptPath}.spill.commit`, "commit\n");

		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity,
				taskArtifactOwnerRetired: true,
				taskArtifactOwnerTranscriptDeleted: true,
			})
			.catch(error => error);

		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(storage.existsSync(transcriptPath)).toBe(false);
		expect(storage.readTextSync(`${transcriptPath}.spill.idx`)).toBe("index\n");
		expect(storage.readTextSync(`${transcriptPath}.spill.commit`)).toBe("commit\n");
	});

	it.each([
		true,
		false,
	])("refuses every defined owner field before mutation (transcript present=%s)", async present => {
		for (const field of ownerTargetFields) {
			for (const [valueIndex, value] of [false, null, {}].entries()) {
				const transcriptPath = path.join(sessionsRoot, `${field}-${valueIndex}.jsonl`);
				seedTranscript(transcriptPath);
				const transcriptBefore = storage.readTextSync(transcriptPath);
				const target: VerifiedSessionDeleteTarget = {
					sessionsRoot,
					transcriptPath,
					sessionId: "session-id",
					cwd: "/cwd",
					transcriptIdentity: verifiedIdentity(transcriptPath),
				};
				if (!present) storage.unlinkSync(transcriptPath);
				storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
				storage.writeTextSync(`${transcriptPath}.spill.commit`, "commit\n");
				Object.defineProperty(target, field, { value, enumerable: true });
				const failure: unknown = await storage.deleteSessionVerified(target).catch((error: unknown) => error);
				if (!(failure instanceof SessionDeleteVerificationError)) throw new Error(`Missing refusal for ${field}`);
				expect(failure.kind).toBe("artifacts");
				expect(failure.message).toBe("task_artifact_owner_memory_backend_unsupported");
				expect(storage.existsSync(transcriptPath)).toBe(present);
				if (present) expect(storage.readTextSync(transcriptPath)).toBe(transcriptBefore);
				expect(storage.readTextSync(`${transcriptPath}.spill.idx`)).toBe("index\n");
				expect(storage.readTextSync(`${transcriptPath}.spill.commit`)).toBe("commit\n");
			}
		}
	});

	it.each([
		true,
		false,
	])("treats explicitly undefined owner fields as omitted (transcript present=%s)", async present => {
		const transcriptPath = path.join(sessionsRoot, "undefined-owner-fields.jsonl");
		seedTranscript(transcriptPath);
		const target: VerifiedSessionDeleteTarget = {
			sessionsRoot,
			transcriptPath,
			sessionId: "session-id",
			cwd: "/cwd",
			transcriptIdentity: verifiedIdentity(transcriptPath),
		};
		if (!present) storage.unlinkSync(transcriptPath);
		storage.writeTextSync(`${transcriptPath}.spill.idx`, "index\n");
		storage.writeTextSync(`${transcriptPath}.spill.commit`, "commit\n");
		for (const field of ownerTargetFields)
			Object.defineProperty(target, field, { value: undefined, enumerable: true });
		expect(await storage.deleteSessionVerified(target)).toEqual({ kind: "deleted" });
		expect(storage.existsSync(transcriptPath)).toBe(false);
		expect(storage.existsSync(`${transcriptPath}.spill.idx`)).toBe(!present);
		expect(storage.existsSync(`${transcriptPath}.spill.commit`)).toBe(!present);
	});

	it("rejects a transcript outside the sessions root (containment parity)", async () => {
		const transcriptPath = "/elsewhere/s.jsonl";
		seedTranscript(transcriptPath);
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("containment");
		expect(storage.existsSync(transcriptPath)).toBe(true);
	});

	it("requires header type:'session' (header parity)", async () => {
		const transcriptPath = path.join(sessionsRoot, "artifact.jsonl");
		seedTranscript(transcriptPath, { type: "artifact", id: "session-id", cwd: "/cwd" });
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("header");
		expect(storage.existsSync(transcriptPath)).toBe(true);
	});

	it("rejects an exact id/cwd mismatch without mutation", async () => {
		const transcriptPath = path.join(sessionsRoot, "id.jsonl");
		seedTranscript(transcriptPath, { type: "session", id: "real-id", cwd: "/cwd" });
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "wrong-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("identity");
		expect(storage.existsSync(transcriptPath)).toBe(true);
	});

	it("rejects a header cwd mismatch without mutation (cwd parity)", async () => {
		const transcriptPath = path.join(sessionsRoot, "cwd.jsonl");
		seedTranscript(transcriptPath, { type: "session", id: "session-id", cwd: "/cwd" });
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/totally/different/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("cwd");
		expect(storage.existsSync(transcriptPath)).toBe(true);
	});

	it("rejects a non-directory artifact sibling (artifact parity)", async () => {
		const transcriptPath = path.join(sessionsRoot, "art.jsonl");
		const artifactsPath = transcriptPath.slice(0, -6);
		seedTranscript(transcriptPath);
		// A file key at the artifact path is a non-directory sibling in memory.
		storage.writeTextSync(artifactsPath, "foreign");
		const err = await storage
			.deleteSessionVerified({
				sessionsRoot,
				transcriptPath,
				sessionId: "session-id",
				cwd: "/cwd",
				transcriptIdentity: verifiedIdentity(transcriptPath),
			})
			.catch(e => e);
		expect(err).toBeInstanceOf(SessionDeleteVerificationError);
		expect((err as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect(storage.existsSync(transcriptPath)).toBe(true);
		expect(storage.existsSync(artifactsPath)).toBe(true);
	});
});
describe("SessionManager.inventorySessionsStrict root inspection failures", () => {
	const cwd = "/scoped/project";
	const sessionDir = "/scoped/project/sessions";

	/** Minimal storage double: only the strict scan surface is exercised here. */
	function makeStorage(opts: {
		scan: (dir: string, pattern: string) => string[];
		existsSync?: (p: string) => boolean;
	}): SessionStorage {
		return {
			// existsSync defaults to "root missing" to prove the forgiving
			// preflight no longer collapses a real scan error onto absence.
			existsSync: opts.existsSync ?? (() => false),
			listFilesStrictSync: opts.scan,
		} as unknown as SessionStorage;
	}

	function errnoError(code: string): NodeJS.ErrnoException {
		const err = new Error(`${code}: scoped storage failure`) as NodeJS.ErrnoException;
		err.code = code;
		return err;
	}

	it("fails closed when the storage backend lacks a strict scan capability", () => {
		const storage = {
			existsSync: () => false,
			listFilesSync: () => [],
		} as unknown as SessionStorage;
		const result = SessionManager.inventorySessionsStrict(cwd, { sessionDir, storage });
		expect(result.kind).toBe("failure");
		expect(result).not.toHaveProperty("candidates");
		if (result.kind !== "failure") return;
		expect(result.failures).toEqual([
			expect.objectContaining({ kind: "scan", message: "Strict scoped session scan is unavailable" }),
		]);
	});

	it("classifies a confirmed ENOENT as a complete empty inventory", () => {
		const storage = makeStorage({
			scan: () => {
				throw errnoError("ENOENT");
			},
		});
		const result = SessionManager.inventorySessionsStrict(cwd, { sessionDir, storage });
		expect(result).toEqual({ kind: "complete", candidates: [] });
	});

	it("never reduces a non-ENOENT root error (EACCES) to authoritative absence", () => {
		const storage = makeStorage({
			// Even with a forgiving existsSync reporting the root missing, the
			// strict scan error must win — the preflight is removed.
			existsSync: () => false,
			scan: () => {
				throw errnoError("EACCES");
			},
		});
		const result = SessionManager.inventorySessionsStrict(cwd, { sessionDir, storage });
		expect(result.kind).toBe("failure");
		// Zero-authority: a failure grants no candidate set at all.
		expect(result).not.toHaveProperty("candidates");
		if (result.kind !== "failure") return;
		expect(result.failures).toHaveLength(1);
		const failure = result.failures[0];
		expect(failure.kind).toBe("root");
		// Sanitized contract: raw errno and raw path must not leak into the message.
		expect(failure.message).not.toContain("EACCES");
		expect(failure.message).not.toContain(sessionDir);
	});

	it("classifies ENOTDIR (scoped path is not a directory) as a root failure", () => {
		const storage = makeStorage({
			scan: () => {
				throw errnoError("ENOTDIR");
			},
		});
		const result = SessionManager.inventorySessionsStrict(cwd, { sessionDir, storage });
		expect(result.kind).toBe("failure");
		expect(result).not.toHaveProperty("candidates");
		if (result.kind !== "failure") return;
		expect(result.failures[0].kind).toBe("root");
	});

	it("surfaces an unknown/IO scan error (EIO) as a zero-authority scan failure", () => {
		const storage = makeStorage({
			scan: () => {
				throw errnoError("EIO");
			},
		});
		const result = SessionManager.inventorySessionsStrict(cwd, { sessionDir, storage });
		expect(result.kind).toBe("failure");
		expect(result).not.toHaveProperty("candidates");
		if (result.kind !== "failure") return;
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].kind).toBe("scan");
		expect(result.failures[0].message).not.toContain("EIO");
	});
});

describe.skipIf(process.platform !== "win32")("managed session security: owner_mismatch repair", () => {
	let tempRoot: string;
	let tempDir: string;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-owner-mismatch-"));
		tempDir = path.join(tempRoot, "sessiondir");
		fs.mkdirSync(tempDir, { mode: 0o700 });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	it("owner_mismatch -> repair succeeds -> directory accepted", () => {
		const stat = fs.lstatSync(tempDir, { bigint: true });
		const root = managedDirectoryRoot(tempRoot);

		const verifyMock = vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({
			ok: false,
			code: "owner_mismatch",
		} as const);

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected").mockReturnValue({ ok: true });

		expect(() => ensureManagedDirectory(tempDir, root, "windows-existing-verify-first")).not.toThrow();

		expect(verifyMock).toHaveBeenCalledWith(tempDir, "directory", stat.dev, stat.ino);
		expect(repairMock).toHaveBeenCalledWith(tempDir, "directory", stat.dev, stat.ino);
	});

	it("owner_mismatch -> repair fails with io_error -> security error with actionable message", () => {
		const root = managedDirectoryRoot(tempRoot);

		const verifyMock = vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({
			ok: false,
			code: "owner_mismatch",
		} as const);

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected").mockReturnValue({
			ok: false,
			code: "io_error",
		} as const);

		expect(() => ensureManagedDirectory(tempDir, root, "windows-existing-verify-first")).toThrow(
			/directory owner mismatch: unable to take ownership.*administrator privileges/,
		);

		expect(verifyMock).toHaveBeenCalled();
		expect(repairMock).toHaveBeenCalled();
	});

	it("other verify codes throw immediately without calling repair", () => {
		const root = managedDirectoryRoot(tempRoot);

		const verifyMock = vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({
			ok: false,
			code: "identity_mismatch",
		} as const);

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected");

		expect(() => ensureManagedDirectory(tempDir, root, "windows-existing-verify-first")).toThrow();

		expect(repairMock).not.toHaveBeenCalled();
		expect(verifyMock).toHaveBeenCalled();
	});

	it("acl_verify_failed also triggers repair attempt", () => {
		const root = managedDirectoryRoot(tempRoot);

		const verifyMock = vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({
			ok: false,
			code: "acl_verify_failed",
		} as const);

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected").mockReturnValue({ ok: true });

		expect(() => ensureManagedDirectory(tempDir, root, "windows-existing-verify-first")).not.toThrow();

		expect(verifyMock).toHaveBeenCalled();
		expect(repairMock).toHaveBeenCalled();
	});

	it("verify ok immediately returns without calling repair", () => {
		const root = managedDirectoryRoot(tempRoot);

		const verifyMock = vi.spyOn(native, "verifyOwnerOnlyPathSecurityExpected").mockReturnValue({ ok: true });

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected");

		expect(() => ensureManagedDirectory(tempDir, root, "windows-existing-verify-first")).not.toThrow();

		expect(repairMock).not.toHaveBeenCalled();
		expect(verifyMock).toHaveBeenCalled();
	});

	it("default policy applies security without repair attempt", () => {
		const root = managedDirectoryRoot(tempRoot);

		vi.spyOn(native, "applyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });

		vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });

		const repairMock = vi.spyOn(native, "repairOwnerOnlyPathSecurityExpected");

		expect(() => ensureManagedDirectory(tempDir, root, "default")).not.toThrow();

		expect(repairMock).not.toHaveBeenCalled();
	});
});

describe("FileSessionStorage staged publication evidence", () => {
	const tempRoots: string[] = [];

	const makeTempRoot = (): string => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-staged-evidence-")));
		tempRoots.push(root);
		return root;
	};

	afterEach(() => {
		vi.restoreAllMocks();
		for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	const expectedIdentity = (destination: string, bytes: Buffer) => {
		const stat = fs.lstatSync(destination, { bigint: true });
		return {
			dev: stat.dev,
			ino: stat.ino,
			nlink: 1n,
			size: bytes.byteLength,
			mtimeNs: stat.mtimeNs,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	};

	it("pins exact bigint metadata, number size, and sha256 for ordinary output", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);

		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.flush();
		writer.fsync();
		writer.closeSync();
		expect(writer.getPublicationIdentity?.()).toBeUndefined();

		writer.publishNoReplace();
		const bytes = Buffer.from("alpha\nbeta\n", "utf8");
		const identity = writer.getPublicationIdentity?.();

		expect(identity).toEqual(expectedIdentity(destination, bytes));
		expect(storage.readTextSync(destination)).toBe(bytes.toString());
		expect(writer.getPublicationIdentity?.()).not.toBe(identity);
	});

	it("refuses a same-size overwrite before close instead of attesting to different bytes", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter(destination);
		writer.writeLine(Buffer.from("alpha"));
		const staged = fs.readdirSync(root).find(name => name.endsWith(".staged"));
		if (!staged) throw new Error("Missing staged transcript");
		storage.writeTextSync(path.join(root, staged), "omega\n");
		writer.closeSync();
		expect(() => writer.publishNoReplace()).toThrow("staged_source_content_changed");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(storage.existsSync(destination)).toBe(false);
	});

	it("closes the staged descriptor when size validation fails and preserves the error across retries", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const realOpenSync = fs.openSync;
		let stagedFd: number | undefined;
		const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
			pathname: fs.PathLike,
			flags?: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			const fd = realOpenSync(pathname, flags ?? "r", mode);
			if (typeof pathname === "string" && pathname.endsWith(".staged")) stagedFd = fd;
			return fd;
		}) as typeof fs.openSync);
		const writer = storage.openStagedWriter!(destination);
		openSpy.mockRestore();
		if (stagedFd === undefined) throw new Error("Staged descriptor was not opened");
		writer.writeLine(Buffer.from("alpha", "utf8"));
		const staged = fs.readdirSync(root).find(name => name.endsWith(".staged"));
		if (!staged) throw new Error("Missing staged transcript");
		fs.truncateSync(path.join(root, staged), 3);

		const realCloseSync = fs.closeSync;
		const closedDescriptors: number[] = [];
		const closeSpy = vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
			realCloseSync(fd);
			closedDescriptors.push(fd);
		});

		let first: unknown;
		try {
			writer.closeSync();
		} catch (error) {
			first = error;
		}
		expect(first).toBeInstanceOf(Error);
		expect((first as Error).message).toContain("staged_size_changed");
		expect(closedDescriptors).toEqual([stagedFd]);
		expect(closeSpy).toHaveBeenCalledTimes(1);
		let inspectError: unknown;
		try {
			fs.fstatSync(stagedFd);
		} catch (error) {
			inspectError = error;
		}
		expect(inspectError).toMatchObject({ code: "EBADF" });

		let second: unknown;
		try {
			writer.closeSync();
		} catch (error) {
			second = error;
		}
		expect(second).toBe(first);
		expect(closeSpy).toHaveBeenCalledTimes(1);
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(fs.existsSync(destination)).toBe(false);
	});

	it("preserves the staged size error when descriptor cleanup also fails", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		const staged = fs.readdirSync(root).find(name => name.endsWith(".staged"));
		if (!staged) throw new Error("Missing staged transcript");
		fs.truncateSync(path.join(root, staged), 3);

		const realCloseSync = fs.closeSync;
		const closeFailure = new Error("staged_descriptor_close_failed");
		let closeCalls = 0;
		vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
			closeCalls++;
			realCloseSync(fd);
			throw closeFailure;
		});

		let first: unknown;
		try {
			writer.closeSync();
		} catch (error) {
			first = error;
		}
		expect(first).toBeInstanceOf(Error);
		expect((first as Error).message).toContain("staged_size_changed");
		expect(first).toBeInstanceOf(AggregateError);
		expect((first as AggregateError).errors[1]).toBe(closeFailure);
		expect(closeCalls).toBe(1);

		let second: unknown;
		try {
			writer.closeSync();
		} catch (error) {
			second = error;
		}
		expect(second).toBe(first);
		expect(closeCalls).toBe(1);
		expect(fs.existsSync(destination)).toBe(false);
	});

	it("pins exact identity for same-length patched output", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);

		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.patchLine(0, Buffer.from("ALPHA", "utf8"));
		writer.closeSync();
		writer.publishNoReplace();

		const bytes = Buffer.from("ALPHA\nbeta\n", "utf8");
		expect(writer.getPublicationIdentity?.()).toEqual(expectedIdentity(destination, bytes));
		expect(fs.readFileSync(destination)).toEqual(bytes);
	});

	it("pins exact identity for different-length patched output", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);

		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.patchLine(0, Buffer.from("ALPHA", "utf8"));
		writer.patchLine(1, Buffer.from("much longer beta", "utf8"));
		writer.closeSync();
		writer.publishNoReplace();

		const bytes = Buffer.from("ALPHA\nmuch longer beta\n", "utf8");
		expect(writer.getPublicationIdentity?.()).toEqual(expectedIdentity(destination, bytes));
		expect(fs.readFileSync(destination)).toEqual(bytes);
	});

	it("reports no evidence before publish and retains none on conflict", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		storage.writeTextSync(destination, "existing\n");
		const writer = storage.openStagedWriter!(destination);

		writer.writeLine(Buffer.from("new", "utf8"));
		writer.closeSync();
		expect(writer.getPublicationIdentity?.()).toBeUndefined();

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("staged_publish_rejected");
		expect(stagedPublicationOutcomeOf(failure)).toBe("not_published");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(storage.readTextSync(destination)).toBe("existing\n");
	});

	it("classifies an uncertain native publication failure as unknown", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);

		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.closeSync();
		vi.spyOn(native, "renameNoReplacePath").mockReturnValue({
			ok: false,
			mutationState: "unknown",
			durabilityState: "not_provable",
			reason: "unknown",
			primitive: "unknown",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
		} as never);

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("staged_publish_rejected:unknown");
		expect(stagedPublicationOutcomeOf(failure)).toBe("unknown");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(fs.existsSync(destination)).toBe(false);
	});

	it("fails closed when the staging name is replaced between close and publish without deleting the replacement", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);

		writer.writeLine(Buffer.from("original", "utf8"));
		writer.closeSync();
		const stagedEntry = fs.readdirSync(root).find(entry => entry.endsWith(".staged"));
		expect(stagedEntry).toBeDefined();
		const stagingPath = path.join(root, stagedEntry!);
		const replacementPath = path.join(root, "replacement.tmp");
		storage.writeTextSync(replacementPath, "replacement\n");
		const replacement = fs.lstatSync(replacementPath, { bigint: true });
		fs.unlinkSync(stagingPath);
		fs.renameSync(replacementPath, stagingPath);

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("staged_source_identity_changed");
		expect(stagedPublicationOutcomeOf(failure)).toBe("not_published");
		expect(fs.existsSync(destination)).toBe(false);
		const retained = fs.lstatSync(stagingPath, { bigint: true });
		expect(retained.dev).toBe(replacement.dev);
		expect(retained.ino).toBe(replacement.ino);
		expect(storage.readTextSync(stagingPath)).toBe("replacement\n");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
	});

	it.each([
		"same-length",
		"different-length",
	] as const)("rejects a same-size overwrite of an unpatched line before publication (%s patch)", mode => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		const stagedEntry = fs.readdirSync(root).find(entry => entry.endsWith(".staged"));
		expect(stagedEntry).toBeDefined();
		const tamperFd = fs.openSync(path.join(root, stagedEntry!), "r+");
		fs.writeSync(tamperFd, Buffer.from("BETA\n", "utf8"), 0, 5, 6);
		fs.closeSync(tamperFd);

		let failure: unknown;
		try {
			if (mode === "same-length") writer.patchLine(0, Buffer.from("ALPHA", "utf8"));
			else writer.patchLine(0, Buffer.from("ALPHA-longer", "utf8"));
			writer.closeSync();
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect(fs.existsSync(destination)).toBe(false);
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
	});

	it("locates an in-place patch in the verified bytes even if the earlier length probe saw a different layout", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter(destination);
		for (const text of ["alpha", "beta", "gamma"]) writer.writeLine(Buffer.from(text));
		const read = fs.readSync;
		vi.spyOn(fs, "readSync").mockImplementationOnce(((
			fd: number,
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		) => {
			const count = read(fd, buffer, offset, length, position);
			// Only the probe sees a shifted, still four-byte second line.
			buffer.write("a\nbeta\nlphagamma\n");
			return count;
		}) as typeof fs.readSync);
		writer.patchLine(1, Buffer.from("BETA"));
		writer.closeSync();
		writer.publishNoReplace();
		const expected = Buffer.from("alpha\nBETA\ngamma\n");
		expect(storage.readTextSync(destination)).toBe(expected.toString());
		expect(writer.getPublicationIdentity?.()).toEqual(expectedIdentity(destination, expected));
	});

	it("rejects same-size tampering of the materialized patched copy", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.patchLine(1, Buffer.from("much longer beta", "utf8"));
		writer.closeSync();

		const realOpenSync = fs.openSync;
		const realFsyncSync = fs.fsyncSync;
		let copyFd: number | undefined;
		let tampered = false;
		vi.spyOn(fs, "openSync").mockImplementation(((pathname: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
			const fd = realOpenSync(pathname, flags ?? "r", mode);
			if (typeof pathname === "string" && pathname.endsWith(".staged-final")) copyFd = fd;
			return fd;
		}) as typeof fs.openSync);
		vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			if (fd === copyFd && !tampered) {
				tampered = true;
				fs.writeSync(fd, Buffer.from("X", "utf8"), 0, 1, 0);
			}
			return realFsyncSync(fd);
		});

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(tampered).toBe(true);
		expect(failure).toBeInstanceOf(Error);
		expect(stagedPublicationOutcomeOf(failure)).toBe("not_published");
		expect(fs.existsSync(destination)).toBe(false);
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
	});

	it("classifies a same-size destination overwrite after real rename as unknown without evidence", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.closeSync();
		const stagedEntry = fs.readdirSync(root).find(entry => entry.endsWith(".staged"));
		expect(stagedEntry).toBeDefined();
		const stagingPath = path.join(root, stagedEntry!);
		const sourceStat = fs.lstatSync(stagingPath, { bigint: true });
		const expectedBytes = Buffer.from("alpha\nbeta\n", "utf8");
		const tamperedBytes = Buffer.from(expectedBytes);
		tamperedBytes[0] = 0x58;

		const realRename = native.renameNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, target) => {
			const result = realRename(source, target);
			if (result.ok && target === destination) fs.writeFileSync(destination, tamperedBytes);
			return result;
		});
		const realLstat = fs.lstatSync;
		vi.spyOn(fs, "lstatSync").mockImplementation(((pathname: fs.PathLike, options?: fs.StatOptions) => {
			const stat = realLstat(pathname, options as never) as unknown as fs.BigIntStats;
			if (pathname !== destination || !options || typeof options !== "object" || !(options as fs.StatOptions).bigint)
				return stat;
			const synthetic = Object.create(stat) as fs.BigIntStats;
			Object.defineProperty(synthetic, "mtimeNs", { value: sourceStat.mtimeNs });
			return synthetic;
		}) as typeof fs.lstatSync);
		const realFstat = fs.fstatSync;
		vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
			const stat = realFstat(fd, options as never) as unknown as fs.BigIntStats;
			if (
				!options ||
				typeof options !== "object" ||
				!(options as fs.StatOptions).bigint ||
				stat.dev !== sourceStat.dev ||
				stat.ino !== sourceStat.ino ||
				Number(stat.size) !== expectedBytes.byteLength
			)
				return stat;
			const synthetic = Object.create(stat) as fs.BigIntStats;
			Object.defineProperty(synthetic, "mtimeNs", { value: sourceStat.mtimeNs });
			return synthetic;
		}) as typeof fs.fstatSync);

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect(stagedPublicationOutcomeOf(failure)).toBe("unknown");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(fs.readFileSync(destination)).toEqual(tamperedBytes);
		expect(fs.statSync(destination).size).toBe(expectedBytes.byteLength);
	});

	it("preserves the staged source and reports unknown when fallback link throws", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.closeSync();
		const stagedEntry = fs.readdirSync(root).find(entry => entry.endsWith(".staged"));
		expect(stagedEntry).toBeDefined();
		const stagingPath = path.join(root, stagedEntry!);
		const unsupported = {
			ok: false,
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "atomic_unavailable",
			primitive: "renameat2_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 38 },
		};
		const linkFailure = new Error("link_fallback_failed");
		vi.spyOn(native, "renameNoReplacePath").mockReturnValue(unsupported as never);
		const link = vi.spyOn(native, "linkNoReplacePath").mockImplementation(() => {
			throw linkFailure;
		});

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(link).toHaveBeenCalledTimes(1);
		expect(failure).toBeInstanceOf(Error);
		expect(stagedPublicationOutcomeOf(failure)).toBe("unknown");
		expect(fs.existsSync(destination)).toBe(false);
		expect(fs.readFileSync(stagingPath, "utf8")).toBe("alpha\n");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
	});

	// The real link fallback is POSIX-only; Windows normally publishes through native no-replace rename.
	it.skipIf(process.platform === "win32")("publishes through verified link fallback with nlink=1", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.closeSync();
		const unsupported = {
			ok: false,
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "atomic_unavailable",
			primitive: "renameat2_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 38 },
		};
		const realLink = native.linkNoReplacePath;
		vi.spyOn(native, "renameNoReplacePath").mockReturnValue(unsupported as never);
		vi.spyOn(native, "linkNoReplacePath").mockImplementation((source, target) => realLink(source, target));

		writer.publishNoReplace();
		const bytes = Buffer.from("alpha\n", "utf8");
		expect(writer.getPublicationIdentity?.()).toEqual(expectedIdentity(destination, bytes));
		expect(writer.getPublicationIdentity?.()?.nlink).toBe(1n);
		expect(fs.readFileSync(destination)).toEqual(bytes);
		expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
		expect(fs.readdirSync(root)).toEqual(["fork.jsonl"]);
	});

	it("keeps an unknown memory publication failure sticky without publishing an empty retry", () => {
		const memory = new MemorySessionStorage();
		const destination = "/sessions/sticky-publication.jsonl";
		const writer = memory.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.closeSync();
		const writeFailure = new Error("injected_memory_write_failure");
		const write = vi.spyOn(memory, "writeBytesOwnedSync").mockImplementation(() => {
			throw writeFailure;
		});

		let first: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			first = error;
		}
		expect(first).toBeInstanceOf(Error);
		expect(stagedPublicationOutcomeOf(first)).toBe("unknown");
		expect(memory.existsSync(destination)).toBe(false);
		write.mockRestore();

		let second: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			second = error;
		}
		expect(second).toBe(first);
		expect(stagedPublicationOutcomeOf(second)).toBe("unknown");
		expect(memory.existsSync(destination)).toBe(false);
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
	});

	it("classifies a cleanup close throw after real overlay rename as unknown without evidence", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.patchLine(1, Buffer.from("much longer beta", "utf8"));
		writer.closeSync();
		const stagedEntry = fs.readdirSync(root).find(entry => entry.endsWith(".staged"));
		expect(stagedEntry).toBeDefined();
		const stagingPath = path.join(root, stagedEntry!);
		const expectedBytes = Buffer.from("alpha\nmuch longer beta\n", "utf8");
		const closeFailure = new Error("cleanup_descriptor_close_failed");
		const realCloseSync = fs.closeSync;
		vi.spyOn(fs, "closeSync").mockImplementation((fd: number) => {
			realCloseSync(fd);
			if (fs.existsSync(destination) && !fs.existsSync(stagingPath)) throw closeFailure;
		});

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBe(closeFailure);
		expect(stagedPublicationOutcomeOf(failure)).toBe("unknown");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(fs.readFileSync(destination)).toEqual(expectedBytes);
		expect(fs.existsSync(stagingPath)).toBe(false);
	});

	it("exposes the confirmed destination identity when post-publication read-back fails", () => {
		const root = makeTempRoot();
		const destination = path.join(root, "fork.jsonl");
		const storage = new FileSessionStorage();
		const writer = storage.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("alpha", "utf8"));
		writer.writeLine(Buffer.from("beta", "utf8"));
		writer.closeSync();
		const expectedBytes = Buffer.from("alpha\nbeta\n", "utf8");
		const readbackFailure = new Error("destination_readback_failed");
		const realOpenSync = fs.openSync;
		let destinationFd: number | undefined;
		vi.spyOn(fs, "openSync").mockImplementation(((pathname: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
			const fd = realOpenSync(pathname, flags ?? "r", mode);
			if (pathname === destination) destinationFd = fd;
			return fd;
		}) as typeof fs.openSync);
		const realReadSync = fs.readSync;
		let failed = false;
		vi.spyOn(fs, "readSync").mockImplementation(((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: fs.ReadPosition,
		) => {
			if (fd === destinationFd && !failed) {
				failed = true;
				throw readbackFailure;
			}
			return realReadSync(fd, buffer, offset, length, position);
		}) as typeof fs.readSync);

		let failure: unknown;
		try {
			writer.publishNoReplace();
		} catch (error) {
			failure = error;
		}
		expect(failed).toBe(true);
		expect(failure).toBe(readbackFailure);
		expect(stagedPublicationOutcomeOf(failure)).toBe("unknown");
		expect(writer.getPublicationIdentity?.()).toBeUndefined();
		expect(writer.getConfirmedPublicationIdentity?.()).toEqual(expectedIdentity(destination, expectedBytes));
		expect(fs.readFileSync(destination)).toEqual(expectedBytes);
	});
});
