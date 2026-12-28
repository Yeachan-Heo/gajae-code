import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeNoReplaceResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import { registerOwnedDeletionRoot, safeRm, safeRmSync } from "../../../../scripts/safe-cleanup";
import * as sessionInspection from "../../src/sdk/session-readonly/inspection";
import {
	MANAGED_ARTIFACT_MAX_FILES,
	validateManagedArtifactTree,
	validateNativeSecurityResult,
} from "../../src/sdk/session-readonly/inspection";
import {
	bindManagedCandidateDigest,
	listManagedCandidates,
	MANAGED_SESSION_BINDING_FILE,
	type ManagedScopeResolution,
	ManagedSessionScopeTestHooks,
	resolveManagedScope,
	scopeDigest,
} from "../../src/sdk/session-readonly/scope";
import {
	artifactTreeReplayCompatible,
	deleteManagedSessionCandidate,
	openManagedCandidateForWrite,
	prepareManagedSessionScopeForWrite,
	prepareManagedSessionScopeForWriteSync,
	reconcileManagedTombstones,
} from "../../src/session/internal/managed-session-scope";
import * as managedSessionStorage from "../../src/session/internal/managed-session-storage";
import {
	MANAGED_ARTIFACT_COPY_BATCH_SIZE,
	publishManagedFileNoReplace,
} from "../../src/session/internal/managed-session-storage";
import { classifyNativePublishOutcome } from "../../src/session/internal/native-publish-outcome";
import { SessionMigrationBusyError } from "../../src/session/internal/session-open-errors";
import { SessionArtifactCapacityError, SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

const temporaryDirectories: string[] = [];
// Home-owned fixture roots (under os.homedir()) registered with
// registerOwnedDeletionRoot before creation; their grants must stay live for
// the whole cleanup lifetime and are revoked after the afterEach removal.
const ownedHomeRootReleasers: Array<() => void> = [];

async function removeTemporaryDirectory(directory: string): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			await safeRm(directory, { recursive: true, force: true });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EFAULT" || attempt === 2) throw error;
			await Bun.sleep(25);
		}
	}
}

afterEach(async () => {
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
	ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
	try {
		await Promise.all(temporaryDirectories.splice(0).map(removeTemporaryDirectory));
	} finally {
		while (ownedHomeRootReleasers.length > 0) ownedHomeRootReleasers.pop()!();
	}
});

function legacyDirectory(sessionsRoot: string, cwd: string): string {
	return path.join(
		sessionsRoot,
		`--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
}

async function committedReceiptNames(directory: string): Promise<string[]> {
	const names = await fs.readdir(directory);
	return names.filter(name => {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) return false;
		try {
			return JSON.parse(syncFs.readFileSync(path.join(directory, name), "utf8")).state === "committed";
		} catch {
			return false;
		}
	});
}

function forcePendingArtifactDetach() {
	const exactUnlink = native.exactUnlink;
	return vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
		if (!identity.directory || !identity.detachOnly || !identity.quarantineName)
			return exactUnlink(pathname, identity);
		const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
		const retainedPlaceholderPath = `${pathname}.gjc-exact-unlink-placeholder-test`;
		syncFs.renameSync(pathname, detachedPath);
		syncFs.mkdirSync(retainedPlaceholderPath);
		return {
			ok: false,
			code: "cleanup_pending",
			detachedPath,
			retainedPlaceholderPath,
		};
	});
}

function encoded(value: string): string {
	return value.replace(/[/\\:]/g, "-");
}

function legacyAbsoluteDirectory(sessionsRoot: string, cwd: string): string {
	return path.join(
		sessionsRoot,
		`--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
}

async function writeLegacyTranscript(directory: string, id: string, cwd: string): Promise<void> {
	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(path.join(directory, `${id}.jsonl`), transcript(id, cwd));
}

function transcript(id: string, cwd: string, detail = ""): string {
	return `${JSON.stringify({ type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n${JSON.stringify({ type: "message", detail })}\n`;
}

function physicalIdentity(pathname: string): { dev: bigint; ino: bigint } {
	const stat = syncFs.lstatSync(pathname, { bigint: true });
	return { dev: stat.dev, ino: stat.ino };
}

async function latestCleanupPendingReceipt(tombstones: string): Promise<{
	state: string;
	attempt: number;
	target: { sessionId: string; identity: { dev: string; ino: string } };
	expectedArtifactsIdentity: { dev: string; ino: string };
	detachedArtifactsPath: string;
	plannedArtifactsPath: string;
}> {
	const name = (await fs.readdir(tombstones))
		.filter(candidate => candidate.includes(".cleanup-pending-"))
		.sort()
		.at(-1);
	if (!name) throw new Error("Missing cleanup-pending receipt");
	return JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8"));
}

function strictTranscript(id: string, cwd: string): string {
	const header = { type: "session", id, timestamp: new Date(0).toISOString(), cwd, version: 3 };
	const message = {
		type: "message",
		id: "message",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: "resume", timestamp: 0 },
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`;
}

async function fixture() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-write-"));
	temporaryDirectories.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	expect(resolved.kind).toBe("resolved");
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	return { cwd, sessionsRoot, scope: resolved.scope };
}

describe.skipIf(process.platform !== "linux")("managed session scope shared sticky ancestry", () => {
	async function sharedStickyFixture() {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-shared-sticky-"));
		temporaryDirectories.push(root);
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd);
		return { agentDir, cwd, sessionsRoot: path.join(agentDir, "sessions") };
	}

	it("prepares the managed chain directly below the shared sticky temp directory", async () => {
		let tempRoot = path.resolve(os.tmpdir());
		while (((await fs.stat(tempRoot)).mode & 0o1000) === 0) {
			const parent = path.dirname(tempRoot);
			if (parent === tempRoot) throw new Error("No shared sticky temp ancestor is available.");
			tempRoot = parent;
		}
		const stickyRoot = await fs.mkdtemp(path.join(tempRoot, "gjc-managed-shared-sticky-root-"));
		await safeRm(stickyRoot, { recursive: true, force: true });
		temporaryDirectories.push(stickyRoot);
		const cwdRoot = await fs.mkdtemp(path.join(tempRoot, "gjc-managed-shared-sticky-workspace-"));
		temporaryDirectories.push(cwdRoot);
		const cwd = path.join(cwdRoot, "workspace");
		await fs.mkdir(cwd);
		const agentDir = stickyRoot;
		const sessionsRoot = path.join(agentDir, "sessions");
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		expect(resolved.kind).toBe("resolved");
		if (resolved.kind !== "resolved") throw new Error(resolved.message);

		expect(SessionManager.getDefaultSessionDir(cwd, agentDir)).toBe(resolved.scope.directoryPath);
		expect((await prepareManagedSessionScopeForWrite(resolved.scope)).kind).toBe("resolved");
		expect((await fs.stat(agentDir)).mode & 0o777).toBe(0o700);
	});

	it("rejects symlinked managed intermediates and leaves their targets untouched", async () => {
		const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const external = path.join(path.dirname(agentDir), "external");
		await fs.mkdir(external);
		await fs.symlink(external, sessionsRoot);

		await expect(prepareManagedSessionScopeForWrite(resolved.scope)).resolves.toMatchObject({ kind: "error" });
		expect((await fs.lstat(sessionsRoot)).isSymbolicLink()).toBe(true);
		expect(await fs.readdir(external)).toEqual([]);
	});

	it("retains only bounded startup diagnostics when managed preparation rejects a symlink", async () => {
		const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const external = path.join(path.dirname(agentDir), "startup-diagnostic-external");
		await fs.mkdir(external);
		await fs.symlink(external, sessionsRoot);

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.message).toBe("Could not resolve managed session scope.");
		expect(startupError.message).not.toContain(external);
		expect(JSON.stringify(startupError.cause)).not.toContain(external);
		expect(startupError.cause).toEqual({ classification: "reparse_point" });
	});

	it("surfaces a bounded classification for managed scope preparation failures", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		SessionManager.managedDestination(cwd, agentDir);
		const readExpected = managedSessionStorage.ManagedSessionDescendantStore.prototype.readExpected;
		const readSpy = vi
			.spyOn(managedSessionStorage.ManagedSessionDescendantStore.prototype, "readExpected")
			.mockImplementation(function (
				this: managedSessionStorage.ManagedSessionDescendantStore,
				relativePath: string,
			) {
				const snapshot = readExpected.call(this, relativePath);
				return relativePath === MANAGED_SESSION_BINDING_FILE && snapshot
					? { ...snapshot, bytes: Buffer.from("not-json\n") }
					: snapshot;
			});

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		} finally {
			readSpy.mockRestore();
		}

		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.message).toBe(
			"Could not prepare managed session scope (binding_invalid: prepare:binding_validate).",
		);
		expect(startupError.message).not.toContain(cwd);
		expect(startupError.message).not.toContain(scope.directoryPath);
		expect(JSON.stringify(startupError.cause)).not.toContain(cwd);
		expect(startupError.cause).toEqual({ classification: "binding_invalid", diagnostic: "prepare:binding_validate" });
	});

	it("preserves native security failure classification without exposing the rejected path", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		const verify = vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockReturnValue({
			ok: false,
			code: "acl_denied",
			operation: "query",
			attribute: "access",
		});

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		} finally {
			verify.mockRestore();
		}

		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.message).toBe(
			"Could not prepare managed session scope (acl_denied: prepare:root_authority).",
		);
		expect(startupError.message).not.toContain(cwd);
		expect(startupError.message).not.toContain(scope.directoryPath);
		expect(JSON.stringify(startupError.cause)).not.toContain(cwd);
		expect(startupError.cause).toEqual({ classification: "acl_denied", diagnostic: "prepare:root_authority" });
	});

	it("surfaces bounded native durability diagnostics without raw path detail", async () => {
		const { cwd, sessionsRoot } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		const secretPath = path.join(cwd, "private-session-path");
		const outcome = classifyNativePublishOutcome({
			ok: false,
			code: "fsync_failed",
			mutationState: "committed",
			durabilityState: "not_provable",
			reason: "durability_not_provable",
			primitive: "renameat2_noreplace",
			phase: "destination_parent_sync",
			diagnostic: {
				schemaVersion: 1,
				collectionState: "partial",
				syncFailures: [{ phase: "destination_parent_sync", parentRole: "destination", osCode: 5, kind: "io" }],
			},
		});
		const publishSpy = vi
			.spyOn(managedSessionStorage.ManagedSessionDescendantStore.prototype, "publishNoReplaceSync")
			.mockImplementation(() => {
				const error = new managedSessionStorage.ManagedPublishError("durability_not_provable", outcome);
				error.message = `raw OS failure at ${secretPath}`;
				throw error;
			});

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		} finally {
			publishSpy.mockRestore();
		}

		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.message).toContain("Could not prepare managed session scope (durability_not_provable:");
		expect(startupError.message).toContain("destination:destination_parent_sync:io:5");
		expect(startupError.message).not.toContain(secretPath);
		expect(startupError.message).not.toContain("raw OS failure");
		expect(JSON.stringify(startupError.cause)).not.toContain(secretPath);
	});

	it("identifies the failing managed protocol directory without leaking its path", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		SessionManager.managedDestination(cwd, agentDir);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		await safeRm(tombstones, { recursive: true, force: true });
		await fs.writeFile(tombstones, "not-a-directory\n", { mode: 0o600 });

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.message).toBe(
			"Could not prepare managed session scope (binding_invalid: prepare:tombstones_directory).",
		);
		expect(startupError.message).not.toContain(tombstones);
		expect(JSON.stringify(startupError.cause)).not.toContain(scope.directoryPath);
		expect(startupError.cause).toEqual({
			classification: "binding_invalid",
			diagnostic: "prepare:tombstones_directory",
		});
	});

	it("redacts startup scope failures from the default session-directory wrapper", async () => {
		const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const external = path.join(path.dirname(agentDir), "startup-default-diagnostic-external");
		await fs.mkdir(external);
		await fs.symlink(external, sessionsRoot);

		expect(() => SessionManager.getDefaultSessionDir(cwd, agentDir)).toThrow(
			"Could not resolve managed session scope.",
		);
		try {
			SessionManager.getDefaultSessionDir(cwd, agentDir);
		} catch (error) {
			const startupError = error as Error;
			expect(startupError.message).not.toContain(external);
			expect(JSON.stringify(startupError.cause)).not.toContain(external);
			expect(startupError.cause).toEqual({ classification: "reparse_point" });
		}
	});

	it("rejects a symlinked managed scope leaf without following it", async () => {
		const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
		await fs.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const external = path.join(path.dirname(agentDir), "external-leaf");
		await fs.mkdir(external);
		await fs.symlink(external, resolved.scope.directoryPath);

		await expect(prepareManagedSessionScopeForWrite(resolved.scope)).resolves.toMatchObject({ kind: "error" });
		expect((await fs.lstat(resolved.scope.directoryPath)).isSymbolicLink()).toBe(true);
		expect(await fs.readdir(external)).toEqual([]);
	});

	it.skipIf(process.getuid?.() !== 0)(
		"fails closed for foreign-owned existing managed intermediates and leaves them unchanged",
		async () => {
			const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
			await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
			await fs.mkdir(sessionsRoot, { mode: 0o700 });
			const marker = path.join(sessionsRoot, "foreign-marker");
			await fs.writeFile(marker, "do-not-touch");
			await fs.chown(sessionsRoot, 65534, 65534);
			const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
			if (resolved.kind !== "resolved") throw new Error(resolved.message);

			await expect(prepareManagedSessionScopeForWrite(resolved.scope)).resolves.toMatchObject({ kind: "error" });
			expect(await fs.readFile(marker, "utf8")).toBe("do-not-touch");
		},
	);

	it.skipIf(process.getuid?.() !== 0)(
		"fails closed for a foreign-owned managed leaf without adopting it",
		async () => {
			const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
			await fs.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
			const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
			if (resolved.kind !== "resolved") throw new Error(resolved.message);
			await fs.mkdir(resolved.scope.directoryPath, { mode: 0o700 });
			const marker = path.join(resolved.scope.directoryPath, "foreign-marker");
			await fs.writeFile(marker, "do-not-touch");
			await fs.chown(resolved.scope.directoryPath, 65534, 65534);

			await expect(prepareManagedSessionScopeForWrite(resolved.scope)).resolves.toMatchObject({ kind: "error" });
			expect(await fs.readFile(marker, "utf8")).toBe("do-not-touch");
		},
	);

	it("distinguishes ACL/default-ACL observation from repair failure evidence", () => {
		const observation = { ok: false, code: "acl_present", operation: "query", attribute: "access" } as const;
		const repair = { ok: false, code: "acl_denied", operation: "clear", attribute: "default" } as const;
		expect(validateNativeSecurityResult(observation, "verify", "directory")).toEqual(observation);
		expect(validateNativeSecurityResult(repair, "apply", "directory")).toEqual(repair);
		expect(() => validateNativeSecurityResult(repair, "verify", "directory")).toThrow(
			"Verify failure unexpectedly reports ACL mutation",
		);
	});

	it("accepts Windows access-denied owner-only security results", () => {
		const failure = { ok: false, code: "access_denied" } as const;
		expect(validateNativeSecurityResult(failure, "verify", "directory")).toEqual(failure);
	});

	it("does not re-adopt a replaced managed leaf or write into its external replacement", async () => {
		const { agentDir, cwd, sessionsRoot } = await sharedStickyFixture();
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		expect((await prepareManagedSessionScopeForWrite(resolved.scope)).kind).toBe("resolved");
		const external = path.join(path.dirname(agentDir), "external-replacement");
		await fs.rename(resolved.scope.directoryPath, external);
		await fs.mkdir(resolved.scope.directoryPath, { mode: 0o700 });
		const sentinel = path.join(resolved.scope.directoryPath, "external-sentinel");
		await fs.writeFile(sentinel, "do-not-touch");

		await expect(prepareManagedSessionScopeForWrite(resolved.scope)).resolves.toMatchObject({ kind: "error" });
		expect(await fs.readFile(sentinel, "utf8")).toBe("do-not-touch");
		expect(await fs.readdir(resolved.scope.directoryPath)).toEqual(["external-sentinel"]);
		expect((await fs.lstat(external)).isDirectory()).toBe(true);
	});
});

describe("managed session write protocol", () => {
	it("reports the identity failure that stopped a managed startup instead of a blanket binding_invalid", async () => {
		const { scope } = await fixture();
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");

		// The managed storage identity guards only run under the Windows
		// verify-first policy, so a Windows identity failure is invisible to every
		// other platform's CI. Reproduce that failure and assert the operator is
		// told which invariant broke instead of a blanket `binding_invalid`.
		const real = syncFs.lstatSync;
		const lstat = vi.spyOn(syncFs, "lstatSync");
		lstat.mockImplementation(((target: string, options?: { bigint?: boolean }) => {
			if (target === scope.directoryPath) throw new Error("identity_mismatch");
			return (real as (...args: unknown[]) => unknown)(target, options);
		}) as typeof syncFs.lstatSync);

		let prepared: ManagedScopeResolution;
		try {
			prepared = prepareManagedSessionScopeForWriteSync(scope, "windows-existing-verify-first");
		} finally {
			lstat.mockRestore();
		}

		expect(prepared.kind).toBe("error");
		if (prepared.kind !== "error") throw new Error("Expected a prepare failure");
		expect(prepared.cause?.classification).toBe("identity_mismatch");
		expect(prepared.cause?.diagnostic).toMatch(/^prepare:/);
		expect(JSON.stringify(prepared.cause)).not.toContain(scope.directoryPath);
		expect(prepared.message).not.toContain(scope.directoryPath);
	});

	it("separates an external holder's errno from a corrupted binding without leaking the path", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		SessionManager.managedDestination(cwd, agentDir);

		// An external holder (AV scanner, indexer, cloud-sync agent) denying the
		// managed scope is operationally distinct from a corrupted binding, and
		// only the errno separates them.
		const denied = Object.assign(new Error(`EPERM: operation not permitted, open '${scope.directoryPath}'`), {
			code: "EPERM",
			path: scope.directoryPath,
		});
		// Both retained-native and pathname-backed stores enter this publication
		// boundary. A staging-file open is not part of every platform's path.
		const prototype = managedSessionStorage.ManagedSessionDescendantStore.prototype;
		const realPublish = prototype.publishNoReplaceSync;
		let injected = 0;
		const publish = vi.spyOn(prototype, "publishNoReplaceSync").mockImplementation(function (
			this: managedSessionStorage.ManagedSessionDescendantStore,
			relativePath: string,
			bytes: Uint8Array,
		): void {
			if (relativePath === MANAGED_SESSION_BINDING_FILE) {
				injected += 1;
				throw denied;
			}
			return realPublish.call(this, relativePath, bytes);
		});

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		} finally {
			publish.mockRestore();
		}

		expect(injected).toBe(1);
		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.cause).toEqual({ classification: "EPERM", diagnostic: "prepare:binding_publish" });
		expect(startupError.message).toBe("Could not prepare managed session scope (EPERM: prepare:binding_publish).");
		expect(startupError.message).not.toContain(scope.directoryPath);
		expect(JSON.stringify(startupError.cause)).not.toContain(scope.directoryPath);
		// The injected failure must not damage the existing binding or leak the spy.
		expect(SessionManager.managedDestination(cwd, agentDir).directory).toBe(scope.directoryPath);
	});

	it("names a refused cleanup receipt instead of reporting a corrupted binding (#6820)", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		SessionManager.managedDestination(cwd, agentDir);

		// The receipt preflight inside the binding publish refuses a stale
		// receipt (e.g. a device number that changed across a reboot). The binding
		// itself is healthy, so the operator must be pointed at the receipt.
		const prototype = managedSessionStorage.ManagedSessionDescendantStore.prototype;
		const realPublish = prototype.publishNoReplaceSync;
		let injected = 0;
		const publish = vi.spyOn(prototype, "publishNoReplaceSync").mockImplementation(function (
			this: managedSessionStorage.ManagedSessionDescendantStore,
			relativePath: string,
			bytes: Uint8Array,
		): void {
			if (relativePath === MANAGED_SESSION_BINDING_FILE) {
				injected += 1;
				throw new Error("managed_replace_cleanup_receipt_invalid");
			}
			return realPublish.call(this, relativePath, bytes);
		});

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		} finally {
			publish.mockRestore();
		}

		expect(injected).toBe(1);
		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.cause).toEqual({
			classification: "managed_replace_cleanup_receipt_invalid",
			diagnostic: "prepare:binding_publish",
		});
		expect(startupError.message).toBe(
			"Could not prepare managed session scope (managed_replace_cleanup_receipt_invalid: prepare:binding_publish).",
		);
		expect(startupError.message).not.toContain(scope.directoryPath);
		expect(SessionManager.managedDestination(cwd, agentDir).directory).toBe(scope.directoryPath);
	});

	it("preserves managed publication permission errors in the scope result", async () => {
		const { scope } = await fixture();
		const outcome = classifyNativePublishOutcome({
			ok: false,
			code: "access_denied",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "access_denied",
			primitive: "windows_rename_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
		});
		const denied = new managedSessionStorage.ManagedPublishError("permission_denied", outcome);
		const prototype = managedSessionStorage.ManagedSessionDescendantStore.prototype;
		const realPublish = prototype.publishNoReplaceSync;
		let injected = 0;
		const publish = vi.spyOn(prototype, "publishNoReplaceSync").mockImplementation(function (
			this: managedSessionStorage.ManagedSessionDescendantStore,
			relativePath: string,
			bytes: Uint8Array,
		): void {
			if (relativePath === MANAGED_SESSION_BINDING_FILE) {
				injected += 1;
				throw denied;
			}
			return realPublish.call(this, relativePath, bytes);
		});

		let prepared: ManagedScopeResolution;
		try {
			prepared = prepareManagedSessionScopeForWriteSync(scope, "windows-existing-verify-first");
		} finally {
			publish.mockRestore();
		}

		expect(injected).toBe(1);
		expect(prepared.kind).toBe("error");
		if (prepared.kind !== "error") throw new Error("Expected a prepare failure");
		expect(prepared.code).toBe("permission_denied");
		expect(prepared.cause?.classification).toBe("permission_denied");
		expect(JSON.stringify(prepared.cause)).not.toContain(scope.directoryPath);
	});

	it.each(["open", "delete"] as const)("preserves permission failures through managed %s", async operation => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(path.join(legacy, "2026-01-01_permission-denied.jsonl"), transcript("permission-denied", cwd));
		await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error("Candidate listing was incomplete");
		const candidate = listed.owned.find(entry => entry.provenance === "legacy");
		if (!candidate) throw new Error("Missing legacy candidate");

		const result: NativeNoReplaceResult = {
			ok: false,
			code: "access_denied",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "access_denied",
			primitive: "windows_rename_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
		};
		const bindingPath = path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
		const realRename = native.renameNoReplacePathAsync;
		let injected = 0;
		const rename = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (_source, target) => {
			if (target === bindingPath) {
				injected += 1;
				return result;
			}
			return realRename(_source, target);
		});
		try {
			await fs.rm(bindingPath);
			const result =
				operation === "open"
					? await openManagedCandidateForWrite(scope, candidate)
					: await deleteManagedSessionCandidate(scope, candidate);
			expect(injected).toBe(1);
			expect(result).toMatchObject({ kind: "error", code: "permission_denied" });
		} finally {
			rename.mockRestore();
		}
	});

	it("still redacts an unclassified startup failure that embeds its pathname", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const agentDir = path.dirname(sessionsRoot);
		SessionManager.managedDestination(cwd, agentDir);
		const locks = path.join(scope.directoryPath, ".gjc-managed-session-internal", "locks");
		await fs.rm(locks, { recursive: true, force: true });
		await fs.writeFile(locks, "not-a-directory\n", { mode: 0o600 });

		let failure: unknown;
		try {
			SessionManager.managedDestination(cwd, agentDir);
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(Error);
		const startupError = failure as Error;
		expect(startupError.cause).toEqual({
			classification: "binding_invalid",
			diagnostic: "prepare:locks_directory",
		});
		expect(startupError.message).not.toContain(locks);
	});

	it("accepts partial scrubbed replay trees but rejects moved or rootless entries", () => {
		const expected = {
			rootDev: "1",
			rootIno: "2",
			entries: [
				{
					relativePath: "",
					kind: "directory" as const,
					dev: "1",
					ino: "2",
					nlink: "1",
					size: "0",
					mtimeNs: "1",
					ctimeNs: "1",
				},
				{
					relativePath: "a.bin",
					kind: "file" as const,
					dev: "1",
					ino: "3",
					nlink: "1",
					size: "4",
					mtimeNs: "2",
					ctimeNs: "2",
					sha256: "a".repeat(64),
				},
				{
					relativePath: "b.bin",
					kind: "file" as const,
					dev: "1",
					ino: "4",
					nlink: "1",
					size: "5",
					mtimeNs: "3",
					ctimeNs: "3",
					sha256: "b".repeat(64),
				},
				{
					relativePath: "nested",
					kind: "directory" as const,
					dev: "1",
					ino: "5",
					nlink: "1",
					size: "0",
					mtimeNs: "4",
					ctimeNs: "4",
				},
				{
					relativePath: "nested/c.bin",
					kind: "file" as const,
					dev: "1",
					ino: "6",
					nlink: "1",
					size: "3",
					mtimeNs: "5",
					ctimeNs: "5",
					sha256: "c".repeat(64),
				},
			],
		};
		const root = expected.entries[0]!;
		const scrubbedB = {
			...expected.entries[2]!,
			size: "0",
			sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		};
		const quarantineName = (entry: (typeof expected.entries)[number]) => {
			const material = Buffer.concat([
				Buffer.from(entry.relativePath),
				Buffer.from([0]),
				Buffer.from(entry.dev),
				Buffer.from([0]),
				Buffer.from(entry.ino),
			]);
			return `.pi-tree-detached-${createHash("sha256").update(material).digest("hex")}`;
		};
		const nested = expected.entries[3]!;
		const nestedChild = expected.entries[4]!;
		const quarantinedNested = { ...nested, relativePath: quarantineName(nested) };
		const quarantinedNestedChild = {
			...nestedChild,
			relativePath: `${quarantineName(nested)}/${quarantineName(nestedChild)}`,
		};
		expect(
			artifactTreeReplayCompatible(
				{ ...expected, entries: [root, quarantinedNested, quarantinedNestedChild] },
				expected,
			),
		).toBe(true);
		expect(artifactTreeReplayCompatible({ ...expected, entries: [root, scrubbedB] }, expected)).toBe(true);
		expect(artifactTreeReplayCompatible({ ...expected, entries: [root] }, expected)).toBe(true);
		expect(
			artifactTreeReplayCompatible(
				{ ...expected, entries: [root, { ...scrubbedB, relativePath: "moved.bin" }] },
				expected,
			),
		).toBe(false);
		expect(artifactTreeReplayCompatible({ ...expected, entries: [scrubbedB] }, expected)).toBe(false);
	});
	it("revalidates an existing canonical binding without a Windows fsync failure", async () => {
		const { scope } = await fixture();

		await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
		await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
	});
	it("copy-retains a legacy candidate and coalesces it to its committed v2 transcript", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const source = path.join(legacy, "2026-01-01_session-a.jsonl");
		await fs.writeFile(source, transcript("session-a", cwd));

		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		const listed = listManagedCandidates(scope);
		expect(listed.kind).toBe("complete");
		if (listed.kind !== "complete") return;
		const legacyCandidate = listed.owned.find(candidate => candidate.provenance === "legacy");
		expect(legacyCandidate).toBeDefined();
		if (!legacyCandidate) return;

		const first = await openManagedCandidateForWrite(scope, legacyCandidate);
		expect(first).toMatchObject({ kind: "opened", migrated: true });
		if (first.kind !== "opened") return;
		expect(first.path).toBe(path.join(scope.directoryPath, path.basename(source)));
		expect(await fs.readFile(source, "utf8")).toBe(transcript("session-a", cwd));

		const replay = await openManagedCandidateForWrite(scope, legacyCandidate);
		expect(replay).toMatchObject({ kind: "opened", path: first.path, migrated: true });
		const coalesced = listManagedCandidates(scope);
		expect(coalesced.kind).toBe("complete");
		if (coalesced.kind === "complete") {
			expect(coalesced.owned.filter(candidate => candidate.sessionId === "session-a")).toHaveLength(1);
			expect(coalesced.owned[0]?.provenance).toBe("v2");
			expect(coalesced.owned[0]?.migrationState).toBe("migrated_v2");
		}
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const committedReceipt = path.join(
			receipts,
			(await fs.readdir(receipts)).find(
				name =>
					name.endsWith(".json") &&
					JSON.parse(syncFs.readFileSync(path.join(receipts, name), "utf8")).state === "committed",
			) ?? "",
		);
		const receipt = JSON.parse(await fs.readFile(committedReceipt, "utf8")) as Record<string, unknown>;
		expect(receipt).toMatchObject({
			state: "committed",
			policy: "copy-retain",
			source: { path: source, sessionId: "session-a" },
			destination: { path: first.path, sessionId: "session-a" },
			artifactManifest: [],
		});

		for (const receipt of await fs.readdir(receipts)) await fs.unlink(path.join(receipts, receipt));
		const interruptedReplay = await openManagedCandidateForWrite(scope, legacyCandidate);
		expect(interruptedReplay).toMatchObject({ kind: "opened", path: first.path, migrated: true });
		expect(await committedReceiptNames(receipts)).toHaveLength(1);
	});
	it("coalesces a migrated legacy transcript without full-reading unrelated v2 transcripts", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const source = path.join(legacy, "2026-01-01_session-a.jsonl");
		await fs.writeFile(source, transcript("session-a", cwd));
		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		const unrelated = ["session-b", "session-c", "session-d"].map(id =>
			path.join(scope.directoryPath, `2026-01-02_${id}.jsonl`),
		);
		for (const [index, file] of unrelated.entries())
			await fs.writeFile(file, transcript(["session-b", "session-c", "session-d"][index]!, cwd), { mode: 0o600 });
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error("listing incomplete");
		const legacyCandidate = listed.owned.find(candidate => candidate.provenance === "legacy");
		if (!legacyCandidate) throw new Error("legacy candidate missing");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error("migration failed");

		const capture = vi.spyOn(sessionInspection, "captureManagedFileNoFollow");
		const coalesced = listManagedCandidates(scope);
		const fullyRead = capture.mock.calls.map(([pathname]) => pathname);
		capture.mockRestore();

		if (coalesced.kind !== "complete") throw new Error("listing incomplete");
		expect(coalesced.owned.map(candidate => [candidate.sessionId, candidate.migrationState]).sort()).toEqual([
			["session-a", "migrated_v2"],
			["session-b", "native_v2"],
			["session-c", "native_v2"],
			["session-d", "native_v2"],
		]);
		// Only the matching (source, destination) pair is verified byte-for-byte.
		for (const file of unrelated) expect(fullyRead).not.toContain(file);
		expect(fullyRead).toContain(opened.path);
		expect(fullyRead).toContain(source);
	});
	it("probes migration receipts independently of the number of v2 transcripts", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const migratedSource = path.join(legacy, "2026-01-01_session-a.jsonl");
		await fs.writeFile(migratedSource, transcript("session-a", cwd));
		const unmigratedIds = ["session-e", "session-f", "session-g"];
		for (const id of unmigratedIds)
			await fs.writeFile(path.join(legacy, `2026-01-01_${id}.jsonl`), transcript(id, cwd));
		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		const writeV2 = async (ids: string[]) => {
			for (const id of ids)
				await fs.writeFile(path.join(scope.directoryPath, `2026-01-02_${id}.jsonl`), transcript(id, cwd), {
					mode: 0o600,
				});
		};
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const listWithReceiptReads = () => {
			const capture = vi.spyOn(sessionInspection, "captureManagedFileNoFollow");
			try {
				const result = listManagedCandidates(scope);
				const reads = capture.mock.calls.filter(([pathname]) => path.dirname(pathname) === receipts).length;
				return { result, reads };
			} finally {
				capture.mockRestore();
			}
		};
		// Legacy sources with no v2 transcript cannot be coalesced, so no receipt is read.
		expect(listWithReceiptReads().reads).toBe(0);
		await writeV2(["session-b"]);
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error("listing incomplete");
		const legacyCandidate = listed.owned.find(candidate => candidate.path === migratedSource);
		if (!legacyCandidate) throw new Error("legacy candidate missing");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error("migration failed");

		// Unrelated v2 transcripts go from one to three (two to four counting the migrated one).
		const fewV2 = listWithReceiptReads();
		await writeV2(["session-c", "session-d"]);
		const moreV2 = listWithReceiptReads();
		const coalesced = moreV2.result;

		if (coalesced.kind !== "complete") throw new Error("listing incomplete");
		expect(
			coalesced.owned.map(candidate => [candidate.sessionId, candidate.provenance, candidate.migrationState]).sort(),
		).toEqual([
			["session-a", "v2", "migrated_v2"],
			["session-b", "v2", "native_v2"],
			["session-c", "v2", "native_v2"],
			["session-d", "v2", "native_v2"],
			["session-e", "legacy", "legacy_unmigrated"],
			["session-f", "legacy", "legacy_unmigrated"],
			["session-g", "legacy", "legacy_unmigrated"],
		]);
		// A receipt is keyed by its legacy source and names one destination, so
		// adding unrelated v2 transcripts must not add receipt reads.
		expect(fewV2.reads).toBeGreaterThan(0);
		expect(moreV2.reads).toBe(fewV2.reads);
	});
	it("publishes a committed managed inode with exactly one link", async () => {
		const { scope } = await fixture();
		await prepareManagedSessionScopeForWrite(scope);
		const destination = path.join(scope.directoryPath, "single-link.jsonl");

		await publishManagedFileNoReplace(destination, Buffer.from("managed\n"));

		const stat = await fs.stat(destination, { bigint: true });
		expect(stat.nlink).toBe(1n);
		expect(await fs.readFile(destination, "utf8")).toBe("managed\n");
		expect((await fs.readdir(scope.directoryPath)).filter(name => name.endsWith(".staging"))).toEqual([]);
	});
	// This boundary check used to run all three counts (9,999 / 10,000 / 10,001) inside a single
	// it(..., 120_000) with a shared timeout. Each iteration does a full legacy-artifact migration
	// (identity capture, per-file read + SHA-256 verify, publish, and a second re-verification pass)
	// over ~10,000 files, which is legitimate CPU/IO-bound work. Measured on dev HEAD b853f15d7:
	// combined 3-iteration run took 96.40s unloaded against the shared 120s budget (~24s headroom).
	// Under induced CPU contention (taskset -c 0,1 + 4x `yes`) the combined run crossed 120s at
	// 123.83s with {kind:"error", code:"migration_busy"} instead of {kind:"opened", migrated:true}.
	// Splitting into one it() per boundary removes the 3x-shared-budget problem, but a *single*
	// boundary iteration was independently observed to spike past 120s under ordinary ambient
	// machine contention (31.92s typical, one observed run at 120.85s timing out with
	// {kind:"error", code:"source_changed"}) — the exact failure shape reported by dev CI shard-5
	// job 89986200896. Both observations are the same root cause: this workload's fail-closed
	// identity/timing checks are correct, but the fixed clock budget has too little margin for its
	// own CPU/IO-bound cost under real contention. 300s gives ~10x headroom over the typical ~30s
	// per-boundary cost while still catching a genuinely hung migration. Do not recombine these into
	// a single it() with a shared timeout, and do not shrink this margin without re-measuring.
	it.each([9_999, 10_000, 10_001])("migrates legacy artifact directories at count %i", async count => {
		expect(MANAGED_ARTIFACT_MAX_FILES).toBeGreaterThan(10_001);
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, `artifact-cap-${count}.jsonl`);
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(source, transcript(`artifact-cap-${count}`, cwd));
		for (let index = 0; index < count; index++) syncFs.writeFileSync(path.join(artifacts, `${index}.bin`), "");

		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, listed.owned[0]);
		expect(opened).toMatchObject({ kind: "opened", migrated: true });
		if (opened.kind !== "opened") return;
		expect((await fs.readdir(opened.path.slice(0, -6))).filter(name => name.endsWith(".bin"))).toHaveLength(count);
		expect((await fs.readdir(artifacts)).filter(name => name.endsWith(".bin"))).toHaveLength(count);
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const [committed] = await committedReceiptNames(receipts);
		if (!committed) throw new Error("Missing committed migration receipt");
		const receipt = JSON.parse(await fs.readFile(path.join(receipts, committed), "utf8")) as {
			artifactManifest?: unknown[];
		};
		expect(receipt.artifactManifest).toHaveLength(count + 1);
	}, 300_000);
	it("returns a typed strict-open capacity failure and surfaces it from continueRecent", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "strict-artifact-capacity.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(source, strictTranscript("strict-artifact-capacity", cwd));
		for (let index = 0; index <= MANAGED_ARTIFACT_MAX_FILES; index++) {
			syncFs.writeFileSync(path.join(artifacts, `${index}.bin`), "");
		}

		expect(() => validateManagedArtifactTree(artifacts, { maxFiles: MANAGED_ARTIFACT_MAX_FILES + 1 })).toThrow(
			"artifact_capacity_exceeded",
		);
		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		const inspection = await SessionManager.inspectSessionTailReadOnly(source);
		if (inspection.kind === "error") throw new Error(`Expected resumable source session, got ${inspection.reason}`);
		const opened = await SessionManager.openExistingStrict(
			inspection.identity,
			SessionManager.managedDestination(cwd, path.dirname(sessionsRoot)),
		);
		expect(opened).toMatchObject({
			kind: "error",
			reason: "artifact_capacity_exceeded",
			message: `Legacy session artifacts exceed the migration capacity (${MANAGED_ARTIFACT_MAX_FILES.toLocaleString()} files or 512 MiB).`,
		});
		await expect(
			SessionManager.continueRecent(cwd, SessionManager.managedDestination(cwd, path.dirname(sessionsRoot))),
		).rejects.toThrow(
			`Legacy session artifacts exceed the migration capacity (${MANAGED_ARTIFACT_MAX_FILES.toLocaleString()} files or 512 MiB).`,
		);
		await expect(
			SessionManager.continueRecent(cwd, SessionManager.managedDestination(cwd, path.dirname(sessionsRoot))),
		).rejects.toThrow(SessionArtifactCapacityError);
	}, 120_000);

	it("returns a typed strict-open busy failure and surfaces it from continueRecent", async () => {
		const { cwd, sessionsRoot } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "strict-migration-busy.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, strictTranscript("strict-migration-busy", cwd));
		const inspection = await SessionManager.inspectSessionTailReadOnly(source);
		if (inspection.kind === "error") throw new Error(`Expected resumable source session, got ${inspection.reason}`);
		const lock = vi.spyOn(managedSessionStorage, "acquireManagedLock").mockRejectedValue(new Error("migration_busy"));
		try {
			const destination = SessionManager.managedDestination(cwd, path.dirname(sessionsRoot));
			expect(await SessionManager.openExistingStrict(inspection.identity, destination)).toEqual({
				kind: "error",
				reason: "migration_busy",
			});
			await expect(SessionManager.continueRecent(cwd, destination)).rejects.toThrow(SessionMigrationBusyError);
		} finally {
			lock.mockRestore();
		}
	});

	it("normalizes a real lost-lock release through strict managed open", async () => {
		const { cwd, sessionsRoot } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "strict-release-lost.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, strictTranscript("strict-release-lost", cwd));
		const inspection = await SessionManager.inspectSessionTailReadOnly(source);
		if (inspection.kind === "error") throw new Error(`Expected resumable source session, got ${inspection.reason}`);
		let releaseFenceTriggered = false;
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = ({ path: lockPath, attemptId }) => {
			if (releaseFenceTriggered) return;
			releaseFenceTriggered = true;
			syncFs.renameSync(lockPath, `${lockPath}.${attemptId}.lost`);
			syncFs.writeFileSync(lockPath, "{}\n", { mode: 0o600 });
		};

		const destination = SessionManager.managedDestination(cwd, path.dirname(sessionsRoot));
		expect(await SessionManager.openExistingStrict(inspection.identity, destination)).toEqual({
			kind: "error",
			reason: "migration_busy",
		});
		expect(releaseFenceTriggered).toBe(true);
	});
	it("returns typed migration_busy from a direct managed open lost-lock release", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "direct-release-lost.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, strictTranscript("direct-release-lost", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		let releaseFenceTriggered = false;
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = ({ path: lockPath, attemptId }) => {
			if (releaseFenceTriggered) return;
			releaseFenceTriggered = true;
			syncFs.renameSync(lockPath, `${lockPath}.${attemptId}.lost`);
			syncFs.writeFileSync(lockPath, "{}\n", { mode: 0o600 });
		};

		await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
			kind: "error",
			code: "migration_busy",
			message: "migration_busy",
		});
		expect(releaseFenceTriggered).toBe(true);
	});
	it("normalizes a real lost-lock release through managed candidate deletion", async () => {
		const { cwd, sessionsRoot } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "delete-release-lost.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, strictTranscript("delete-release-lost", cwd));
		let releaseFenceTriggered = false;
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = ({ path: lockPath, attemptId }) => {
			if (releaseFenceTriggered) return;
			releaseFenceTriggered = true;
			syncFs.renameSync(lockPath, `${lockPath}.${attemptId}.lost`);
			syncFs.writeFileSync(lockPath, "{}\n", { mode: 0o600 });
		};

		await expect(SessionManager.deleteManagedCandidate(source)).rejects.toBeInstanceOf(SessionMigrationBusyError);
		expect(releaseFenceTriggered).toBe(true);
	});

	it("distinguishes artifact capacity from unsafe topology violations", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-validation-"));
		temporaryDirectories.push(root);
		syncFs.writeFileSync(path.join(root, "first"), "");
		syncFs.writeFileSync(path.join(root, "second"), "");
		expect(() => validateManagedArtifactTree(root, { maxFiles: 1 })).toThrow("artifact_capacity_exceeded");
		syncFs.writeFileSync(path.join(root, "bytes"), "xx");
		expect(() => validateManagedArtifactTree(root, { maxTotalBytes: 1 })).toThrow("artifact_capacity_exceeded");
		expect(() => validateManagedArtifactTree(root, { maxFiles: 0 })).toThrow("unsafe_artifacts");
		expect(() => validateManagedArtifactTree(root, { maxFiles: Number.POSITIVE_INFINITY })).toThrow(
			"unsafe_artifacts",
		);
		expect(() => validateManagedArtifactTree(root, { maxTotalBytes: 1.5 })).toThrow("unsafe_artifacts");
		await fs.unlink(path.join(root, "bytes"));

		const symlink = path.join(root, "symlink");
		await fs.rm(path.join(root, "second"));
		await fs.symlink(path.join(root, "first"), symlink);
		expect(() => validateManagedArtifactTree(root)).toThrow("unsafe_artifacts");
		await fs.unlink(symlink);

		const hardlink = path.join(root, "hardlink");
		await fs.link(path.join(root, "first"), hardlink);
		expect(() => validateManagedArtifactTree(root)).toThrow("unsafe_artifacts");
		await fs.unlink(hardlink);

		let nested = root;
		for (let depth = 0; depth <= 32; depth++) {
			nested = path.join(nested, "nested");
			await fs.mkdir(nested);
		}
		expect(() => validateManagedArtifactTree(root)).toThrow("unsafe_artifacts");
	});

	it("quarantines and restores the complete legacy artifact topology before committing migration authority", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "topology.jsonl");
		const sourceArtifacts = source.slice(0, -6);
		await fs.mkdir(path.join(sourceArtifacts, "nested", "empty"), { recursive: true });
		await fs.writeFile(source, transcript("topology", cwd));
		await fs.writeFile(path.join(sourceArtifacts, "payload.txt"), "root");
		await fs.writeFile(path.join(sourceArtifacts, "nested", "payload.txt"), "nested");
		await fs.chmod(sourceArtifacts, 0o700);
		await fs.chmod(path.join(sourceArtifacts, "nested"), 0o700);
		await fs.chmod(path.join(sourceArtifacts, "nested", "empty"), 0o700);
		await fs.chmod(path.join(sourceArtifacts, "payload.txt"), 0o600);
		await fs.chmod(path.join(sourceArtifacts, "nested", "payload.txt"), 0o600);
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");

		const opened = await openManagedCandidateForWrite(scope, listed.owned[0]);
		if (opened.kind !== "opened") throw new Error(opened.message);
		const destinationArtifacts = opened.path.slice(0, -6);
		expect(await fs.readFile(path.join(destinationArtifacts, "payload.txt"), "utf8")).toBe("root");
		expect(await fs.readFile(path.join(destinationArtifacts, "nested", "payload.txt"), "utf8")).toBe("nested");
		expect((await fs.stat(path.join(destinationArtifacts, "nested", "empty"))).isDirectory()).toBe(true);
		expect(await fs.readFile(path.join(sourceArtifacts, "payload.txt"), "utf8")).toBe("root");
		expect((await fs.stat(path.join(sourceArtifacts, "nested", "empty"))).isDirectory()).toBe(true);
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const committedReceipt = path.join(
			receipts,
			(await fs.readdir(receipts)).find(
				name =>
					name.endsWith(".json") &&
					JSON.parse(syncFs.readFileSync(path.join(receipts, name), "utf8")).state === "committed",
			) ?? "",
		);
		const receipt = JSON.parse(await fs.readFile(committedReceipt, "utf8")) as { artifactManifest?: unknown[] };
		expect(receipt.artifactManifest).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "directory", path: "nested" }),
				expect.objectContaining({ kind: "directory", path: "nested/empty" }),
				expect.objectContaining({ kind: "file", path: "payload.txt" }),
				expect.objectContaining({ kind: "file", path: "nested/payload.txt" }),
			]),
		);
	});
	it("completes verified placeholder cleanup in the committed migration receipt", async () => {
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "committed-cleanup-pending.jsonl");
		const artifacts = source.slice(0, -6);

		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "payload.txt"), "payload");
		await fs.writeFile(source, transcript("committed-cleanup-pending", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const pendingDetach = forcePendingArtifactDetach();
		try {
			await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({ kind: "opened" });
		} finally {
			pendingDetach.mockRestore();
		}

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const [committed] = await committedReceiptNames(receipts);
		if (!committed) throw new Error("Missing committed receipt");
		const record = JSON.parse(await fs.readFile(path.join(receipts, committed), "utf8")) as {
			sourceArtifactCleanup?: { retainedPath?: unknown };
		};
		expect(record).toMatchObject({
			sourceArtifactCleanup: {
				state: "cleanup_pending",
				role: "exchange_placeholder",
				retainedPath: expect.stringMatching(/\.gjc-exact-unlink-placeholder-/),
			},
		});
	});
	it("does not persist removed placeholder authority during replay", async () => {
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "cleanup-pending-artifact.jsonl");
		const artifacts = source.slice(0, -6);

		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "payload.txt"), "authoritative");
		await fs.writeFile(source, transcript("cleanup-pending-artifact", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");

		const pendingDetach = forcePendingArtifactDetach();
		const restore = vi.spyOn(native, "exactRestore").mockReturnValue({ ok: false, code: "io_error" });
		try {
			await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
		} finally {
			restore.mockRestore();
			pendingDetach.mockRestore();
		}

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const detachedReceipt = (await fs.readdir(receipts)).find(name => name.endsWith(".detached.json"));
		if (!detachedReceipt) throw new Error("Missing detached receipt");
		const record = JSON.parse(await fs.readFile(path.join(receipts, detachedReceipt), "utf8")) as Record<
			string,
			unknown
		>;
		const cleanup = record.sourceArtifactCleanup as { retainedPath?: unknown } | undefined;
		if (!cleanup || typeof cleanup.retainedPath !== "string")
			throw new Error("Missing retained placeholder authority");
		const retainedPath = cleanup.retainedPath;
		expect(record).toMatchObject({
			state: "artifact_detached",
			sourceArtifactCleanup: {
				state: "cleanup_pending",
				role: "exchange_placeholder",
				retainedPath,
			},
		});
		await safeRm(retainedPath, { recursive: true });
		await fs.mkdir(retainedPath);
		await fs.writeFile(path.join(retainedPath, "foreign.txt"), "foreign");

		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		const replay = await openManagedCandidateForWrite(restarted.scope, listed.owned[0]);
		expect(replay).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(await fs.readFile(path.join(retainedPath, "foreign.txt"), "utf8")).toBe("foreign");
		const detached = (await fs.readdir(legacy)).find(
			name => name.startsWith(".gjc-migrate-") && name.endsWith("-artifacts"),
		);
		if (!detached) throw new Error("Missing retained detached artifact root");
		expect(await fs.readFile(path.join(legacy, detached, "payload.txt"), "utf8")).toBe("authoritative");
	});
	it("retains a detached legacy artifact root when exact restoration collides", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "restore-collision.jsonl");
		const sourceArtifacts = source.slice(0, -6);
		await fs.mkdir(sourceArtifacts, { recursive: true });
		await fs.writeFile(source, transcript("restore-collision", cwd));
		await fs.writeFile(path.join(sourceArtifacts, "payload.txt"), "authoritative");
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const exactRestore = native.exactRestore;
		const restore = vi.spyOn(native, "exactRestore").mockImplementation((detachedPath, originalPath, identity) => {
			syncFs.mkdirSync(originalPath);
			return exactRestore(detachedPath, originalPath, identity);
		});
		try {
			await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
		} finally {
			restore.mockRestore();
		}
		expect((await fs.stat(sourceArtifacts)).isDirectory()).toBe(true);
		const detached = (await fs.readdir(legacy)).find(
			name => name.startsWith(".gjc-migrate-") && name.endsWith("-artifacts"),
		);
		expect(detached).toBeDefined();
		if (!detached) throw new Error("Missing retained detached artifact root");
		expect(await fs.readFile(path.join(legacy, detached, "payload.txt"), "utf8")).toBe("authoritative");
		expect(await fs.readFile(source, "utf8")).toBe(transcript("restore-collision", cwd));
	});
	it("lists disabled legacy candidates read-only, rejects mutation, then migrates safely when re-enabled", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "policy.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("policy", cwd));

		const before = listManagedCandidates(scope);
		expect(before.kind).toBe("complete");
		if (before.kind !== "complete" || !before.owned[0]) throw new Error("Missing readonly legacy candidate");
		expect(before.owned[0]).toMatchObject({ provenance: "legacy", migrationState: "legacy_unmigrated" });
		const disabled = await openManagedCandidateForWrite(scope, before.owned[0], "disabled");
		expect(disabled).toMatchObject({ kind: "error", code: "legacy_migration_disabled" });
		expect(await fs.readFile(source, "utf8")).toBe(transcript("policy", cwd));
		await expect(fs.access(path.join(scope.directoryPath, "policy.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });

		const reenabled = await openManagedCandidateForWrite(scope, before.owned[0]);
		expect(reenabled).toMatchObject({ kind: "opened", migrated: true });
		if (reenabled.kind !== "opened") throw new Error(reenabled.message);
		expect(await fs.readFile(source, "utf8")).toBe(transcript("policy", cwd));
		expect(await fs.readFile(reenabled.path, "utf8")).toBe(transcript("policy", cwd));
	});

	it("does not reuse a committed migration receipt for a same-path same-bytes replacement", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "same-bytes-migration.jsonl");
		const content = transcript("same-bytes-migration", cwd);
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, content);
		const firstListing = listManagedCandidates(scope);
		if (firstListing.kind !== "complete") throw new Error(firstListing.message);
		const first = firstListing.owned.find(candidate => candidate.path === source);
		if (!first) throw new Error("Missing first legacy candidate");
		expect(await openManagedCandidateForWrite(scope, first)).toMatchObject({ kind: "opened" });

		await fs.unlink(source);
		await fs.writeFile(source, content);
		await fs.utimes(source, new Date("2030-01-01T00:00:00.000Z"), new Date("2030-01-01T00:00:00.000Z"));
		const secondListing = listManagedCandidates(scope);
		if (secondListing.kind !== "complete") throw new Error(secondListing.message);
		const replacement = secondListing.owned.find(candidate => candidate.path === source);
		if (!replacement) throw new Error("Missing replacement legacy candidate");
		expect(replacement.identity.mtimeNs).not.toBe(first.identity.mtimeNs);
		expect(await openManagedCandidateForWrite(scope, replacement)).toMatchObject({ kind: "opened" });

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		expect(
			(await fs.readdir(receipts)).filter(
				name => name.endsWith(".json") && !name.endsWith(".prepared.json") && !name.endsWith(".published.json"),
			),
		).toHaveLength(2);
	});

	it("does not let a stale tombstone authorize deletion of a same-path same-bytes replacement", async () => {
		const { cwd, scope } = await fixture();
		await prepareManagedSessionScopeForWrite(scope);
		const targetPath = path.join(scope.directoryPath, "same-bytes-delete.jsonl");
		const content = transcript("same-bytes-delete", cwd);
		await fs.writeFile(targetPath, content);
		const firstListing = listManagedCandidates(scope);
		if (firstListing.kind !== "complete") throw new Error(firstListing.message);
		const first = firstListing.owned.find(candidate => candidate.path === targetPath);
		if (!first) throw new Error("Missing first v2 candidate");
		const firstDelete = await deleteManagedSessionCandidate(scope, first);
		expect(firstDelete).toMatchObject({ kind: "deleted" });
		if (firstDelete.kind !== "deleted") throw new Error("Expected deleted");

		await fs.writeFile(targetPath, content);
		await fs.utimes(targetPath, new Date("2031-01-01T00:00:00.000Z"), new Date("2031-01-01T00:00:00.000Z"));
		const secondListing = listManagedCandidates(scope);
		if (secondListing.kind !== "complete") throw new Error(secondListing.message);
		const replacement = secondListing.owned.find(candidate => candidate.path === targetPath);
		if (!replacement) throw new Error("Missing replacement v2 candidate");
		expect(replacement.identity.mtimeNs).not.toBe(first.identity.mtimeNs);
		const secondDelete = await deleteManagedSessionCandidate(scope, replacement);
		expect(secondDelete).toMatchObject({ kind: "deleted" });
		if (secondDelete.kind !== "deleted") throw new Error("Expected deleted");
		expect(secondDelete.tombstonePath).not.toBe(firstDelete.tombstonePath);
		await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });

		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		expect(
			(await fs.readdir(tombstones)).filter(name => name.endsWith(".json") && !name.includes(".cleanup-")),
		).toHaveLength(2);
	});
	it("keeps a migrated session singular after legitimate resumed appends", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "append-list.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("append-list", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing append-list legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);
		await fs.appendFile(opened.path, `${JSON.stringify({ type: "message", detail: "resumed append" })}\n`);
		const artifactRoot = opened.path.slice(0, -6);
		await fs.mkdir(artifactRoot, { recursive: true });
		await fs.writeFile(path.join(artifactRoot, "new-spill.txt"), "post-migration artifact");

		const listed = listManagedCandidates(scope);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "append-list")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("keeps a migrated session singular when the receipts directory cannot be enumerated", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "unlisted-receipts.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("unlisted-receipts", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing unlisted-receipts legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);
		await expect(fs.stat(source)).resolves.toBeDefined();

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const readdirSync = syncFs.readdirSync;
		const denied = vi.spyOn(syncFs, "readdirSync").mockImplementation(((directory, options) => {
			if (path.resolve(String(directory)) === receipts)
				throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			return readdirSync(directory, options as never);
		}) as typeof syncFs.readdirSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				denied.mockRestore();
			}
		})();
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "unlisted-receipts")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("keeps a migrated session singular when receipts are enumerated under another spelling", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "aliased-receipt.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("aliased-receipt", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing aliased-receipt legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);

		// A casefolding directory may list an entry spelled differently from the name a
		// lookup computes ("ſ" folds to "s") and still resolve the computed name to it.
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const alias = (name: string): string => name.replace(/\.json$/u, ".j\u017Fon");
		const aliases = new Map(
			(await fs.readdir(receipts)).map(name => [path.join(receipts, alias(name)), path.join(receipts, name)]),
		);
		const resolveAlias = (target: unknown): unknown =>
			typeof target === "string" ? (aliases.get(path.resolve(target)) ?? target) : target;
		const readdirSync = syncFs.readdirSync;
		const openSync = syncFs.openSync;
		const lstatSync = syncFs.lstatSync;
		const readdir = vi.spyOn(syncFs, "readdirSync").mockImplementation(((directory, options) => {
			const names = readdirSync(directory, options as never);
			return path.resolve(String(directory)) === receipts ? (names as string[]).map(alias) : names;
		}) as typeof syncFs.readdirSync);
		const open = vi
			.spyOn(syncFs, "openSync")
			.mockImplementation(((file, flags, mode) =>
				openSync(resolveAlias(file) as syncFs.PathLike, flags, mode)) as typeof syncFs.openSync);
		const lstat = vi
			.spyOn(syncFs, "lstatSync")
			.mockImplementation(((file, options) =>
				lstatSync(resolveAlias(file) as syncFs.PathLike, options as never)) as typeof syncFs.lstatSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				readdir.mockRestore();
				open.mockRestore();
				lstat.mockRestore();
			}
		})();
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "aliased-receipt")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("looks receipts up by name instead of reading an oversized receipts directory", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "oversized-receipts.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("oversized-receipts", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing oversized-receipts legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const unrelated = path.join(receipts, "unrelated.bin");
		await fs.writeFile(unrelated, "");
		await fs.truncate(unrelated, 64 * 1024 * 1024);
		const openedPaths: string[] = [];
		const openSync = syncFs.openSync;
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((file, flags, mode) => {
			openedPaths.push(path.resolve(String(file)));
			return openSync(file, flags, mode);
		}) as typeof syncFs.openSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				open.mockRestore();
			}
		})();
		expect(openedPaths).toContain(source);
		expect(openedPaths).not.toContain(unrelated);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "oversized-receipts")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("validates aggregate receipts-directory bytes before opening any entry when files only exceed the cap together", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "aggregate-oversized-receipts.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("aggregate-oversized-receipts", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing aggregate-oversized-receipts legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const partA = path.join(receipts, "part-a.bin");
		const partB = path.join(receipts, "part-b.bin");
		// Each file individually fits well under the 16 MiB cap (9 MiB each), but
		// together (18 MiB) they exceed the cap. Neither may be opened by the index.
		await fs.writeFile(partA, "");
		await fs.truncate(partA, 9 * 1024 * 1024);
		await fs.writeFile(partB, "");
		await fs.truncate(partB, 9 * 1024 * 1024);
		const openedPaths: string[] = [];
		const openSync = syncFs.openSync;
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((file, flags, mode) => {
			openedPaths.push(path.resolve(String(file)));
			return openSync(file, flags, mode);
		}) as typeof syncFs.openSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				open.mockRestore();
			}
		})();
		expect(openedPaths).toContain(source);
		expect(openedPaths).not.toContain(partA);
		expect(openedPaths).not.toContain(partB);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "aggregate-oversized-receipts")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("skips non-committed or foreign-scope receipts when building the digest index", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const stagedSource = path.join(legacy, "staged-residue.jsonl");
		const foreignScopeSource = path.join(legacy, "foreign-scope-receipt.jsonl");
		const stagedDest = path.join(scope.directoryPath, "staged-residue.jsonl");
		const foreignScopeDest = path.join(scope.directoryPath, "foreign-scope-receipt.jsonl");
		const stagedBody = transcript("staged-residue", cwd, "x".repeat(64 * 1024));
		const foreignScopeBody = transcript("foreign-scope-receipt", cwd, "y".repeat(64 * 1024));
		const prepared = await prepareManagedSessionScopeForWrite(scope);
		expect(prepared.kind).toBe("resolved");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(stagedSource, stagedBody);
		await fs.writeFile(foreignScopeSource, foreignScopeBody);
		// Simulate an interrupted migration where both source and v2 destination remain visible.
		await fs.writeFile(stagedDest, stagedBody);
		await fs.writeFile(foreignScopeDest, foreignScopeBody);

		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const stagedCandidate = initial.owned.find(candidate => candidate.path === stagedSource);
		const foreignScopeCandidate = initial.owned.find(candidate => candidate.path === foreignScopeSource);
		if (!stagedCandidate || !foreignScopeCandidate) throw new Error("Missing legacy candidates");

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		await fs.mkdir(receipts, { recursive: true });
		// A staged/published residue receipt matches source identity & scope but is not committed.
		await fs.writeFile(
			path.join(receipts, "staged-residue.published.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "published",
				policy: "copy-retain",
				scope: scopeDigest(scope.platform, scope.canonicalCwd),
				source: {
					path: stagedCandidate.path,
					identity: {
						dev: String(stagedCandidate.identity.dev),
						ino: String(stagedCandidate.identity.ino),
						size: stagedCandidate.identity.size,
						mtimeNs: String(stagedCandidate.identity.mtimeNs),
					},
				},
			}),
		);
		// A committed receipt from a different scope cannot match this scope.
		await fs.writeFile(
			path.join(receipts, "foreign-scope.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "committed",
				policy: "copy-retain",
				scope: "0".repeat(64),
				source: {
					path: foreignScopeCandidate.path,
					identity: {
						dev: String(foreignScopeCandidate.identity.dev),
						ino: String(foreignScopeCandidate.identity.ino),
						size: foreignScopeCandidate.identity.size,
						mtimeNs: String(foreignScopeCandidate.identity.mtimeNs),
					},
				},
			}),
		);

		const openedPaths: string[] = [];
		const openSync = syncFs.openSync;
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((file, flags, mode) => {
			openedPaths.push(path.resolve(String(file)));
			return openSync(file, flags, mode);
		}) as typeof syncFs.openSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				open.mockRestore();
			}
		})();

		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.path === stagedSource)).toHaveLength(1);
		expect(listed.owned.filter(candidate => candidate.path === stagedDest)).toHaveLength(1);
		expect(listed.owned.filter(candidate => candidate.path === foreignScopeSource)).toHaveLength(1);
		expect(listed.owned.filter(candidate => candidate.path === foreignScopeDest)).toHaveLength(1);
		// Each legacy file is opened only once (header read), never a second time to hash the full transcript.
		expect(openedPaths.filter(file => file === stagedSource)).toHaveLength(1);
		expect(openedPaths.filter(file => file === foreignScopeSource)).toHaveLength(1);
	});

	it("rejects digest binding when a candidate cwd symlink alias retargets to another workspace", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const root = path.dirname(cwd);
		const otherWorkspace = path.join(root, "workspace-b");
		const cwdAlias = path.join(root, "workspace-alias");
		await fs.mkdir(otherWorkspace, { recursive: true });
		await fs.symlink(cwd, cwdAlias);

		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "retargeted-alias.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("retargeted-alias", cwdAlias));

		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error(listed.message);
		const candidate = listed.owned.find(entry => entry.path === source);
		if (!candidate) throw new Error("Missing aliased candidate");

		// Retarget the symlink alias to another valid workspace before digest binding runs.
		await fs.unlink(cwdAlias);
		await fs.symlink(otherWorkspace, cwdAlias);

		expect(bindManagedCandidateDigest(candidate, scope)).toBeUndefined();
	});

	it("does not open receipts-directory entries past the index cap and looks receipts up by name", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "crowded-receipts.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("crowded-receipts", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing crowded-receipts legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);

		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const padding = 10_000;
		await Promise.all(
			Array.from({ length: padding }, (_, index) => fs.writeFile(path.join(receipts, `pad-${index}`), "")),
		);
		const openedPaths: string[] = [];
		const openSync = syncFs.openSync;
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((file, flags, mode) => {
			openedPaths.push(path.resolve(String(file)));
			return openSync(file, flags, mode);
		}) as typeof syncFs.openSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				open.mockRestore();
			}
		})();
		expect(openedPaths).toContain(source);
		expect(openedPaths.filter(file => path.basename(file).startsWith("pad-"))).toEqual([]);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.filter(candidate => candidate.sessionId === "crowded-receipts")).toEqual([
			expect.objectContaining({ provenance: "v2", path: opened.path }),
		]);
	});

	it("does not read migration receipts when no legacy candidate is visible", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "v2-only.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("v2-only", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing v2-only legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);
		await fs.unlink(source);
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		expect((await fs.readdir(receipts)).length).toBeGreaterThan(0);

		let receiptAccesses = 0;
		const touchesReceipts = (target: unknown): boolean =>
			typeof target === "string" &&
			(path.resolve(target) === receipts || path.dirname(path.resolve(target)) === receipts);
		const readdirSync = syncFs.readdirSync;
		const openSync = syncFs.openSync;
		const readdir = vi.spyOn(syncFs, "readdirSync").mockImplementation(((directory, options) => {
			if (touchesReceipts(directory)) receiptAccesses += 1;
			return readdirSync(directory, options as never);
		}) as typeof syncFs.readdirSync);
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((file, flags, mode) => {
			if (touchesReceipts(file)) receiptAccesses += 1;
			return openSync(file, flags, mode);
		}) as typeof syncFs.openSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				readdir.mockRestore();
				open.mockRestore();
			}
		})();
		expect(listed).toMatchObject({
			kind: "complete",
			owned: [expect.objectContaining({ sessionId: "v2-only", provenance: "v2" })],
		});
		expect(receiptAccesses).toBe(0);
	});

	it("does not list a transcript whose raw lstat identity differs from its descriptor identity", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "signed-identity.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("signed-identity", cwd));
		// A Windows file ID with its top bit set can surface from lstat as the signed
		// form of the unsigned value the descriptor reports. Both canonicalize to the
		// same ID, but the full inspection that binds a digest compares the raw lstat
		// value, so the listing must refuse the file exactly as that inspection does.
		const realIno = (await fs.stat(source, { bigint: true })).ino;
		const unsignedIno = (BigInt.asUintN(64, realIno) & (2n ** 63n - 1n)) | (2n ** 63n);
		const lstatSync = syncFs.lstatSync;
		const fstatSync = syncFs.fstatSync;
		const signedLstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
			const stat = lstatSync(file, options as never);
			if (typeof stat?.ino === "bigint" && stat.ino === realIno)
				(stat as unknown as syncFs.BigIntStats).ino = BigInt.asIntN(64, unsignedIno);
			return stat;
		}) as typeof syncFs.lstatSync);
		const unsignedFstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((descriptor, options) => {
			const stat = fstatSync(descriptor, options as never);
			if (typeof stat?.ino === "bigint" && stat.ino === realIno)
				(stat as unknown as syncFs.BigIntStats).ino = unsignedIno;
			return stat;
		}) as typeof syncFs.fstatSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				signedLstat.mockRestore();
				unsignedFstat.mockRestore();
			}
		})();
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(listed.owned.some(candidate => candidate.path === source)).toBe(false);
		expect(listed.invalid).toContainEqual(expect.objectContaining({ code: "source_changed" }));
	});

	it("completes migrated deletion after descriptor-bound artifact payload scrubbing", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "append-delete.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("append-delete", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing append-delete legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);
		await fs.appendFile(opened.path, `${JSON.stringify({ type: "message", detail: "resumed append" })}\n`);
		const artifactRoot = opened.path.slice(0, -6);
		await fs.mkdir(artifactRoot, { recursive: true });
		await fs.writeFile(path.join(artifactRoot, "new-spill.txt"), "post-migration artifact");
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error(listed.message);
		const active = listed.owned.find(candidate => candidate.path === opened.path);
		if (!active) throw new Error("Missing appended v2 candidate");

		await expect(deleteManagedSessionCandidate(scope, active)).resolves.toMatchObject({
			kind: "deleted",
			tombstonePath: expect.stringContaining(".json"),
		});
		await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.access(opened.path)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.access(artifactRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("advances a root-only retained artifact tree without hiding payload bytes", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "root-only-artifacts.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("root-only-artifacts", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		let retainedRoot: string | undefined;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			retainedRoot = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, retainedRoot);
			return { ok: true, detachedPath: retainedRoot };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			for (const name of syncFs.readdirSync(pathname))
				safeRmSync(path.join(pathname, name), { recursive: true, force: true });
			return { ok: false, code: "cleanup_pending", payloadDurable: true, detachedPath: pathname };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "deleted",
				tombstonePath: expect.stringContaining(".json"),
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		if (!retainedRoot) throw new Error("Missing retained artifact root");
		expect(await fs.readdir(retainedRoot)).toEqual([]);
		await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("completes after a crash following transcript unlink with a durable retained artifact root", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const source = path.join(legacyDirectory(sessionsRoot, cwd), "post-transcript-crash.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("post-transcript-crash", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		let retainedRoot: string | undefined;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			retainedRoot = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, retainedRoot);
			return { ok: true, detachedPath: retainedRoot };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			syncFs.writeFileSync(path.join(pathname, "artifact.txt"), "");
			return { ok: false, code: "cleanup_pending", payloadDurable: true, detachedPath: pathname };
		});
		const verifiedDelete = FileSessionStorage.prototype.deleteSessionVerified;
		let interrupted = false;
		const deleteSpy = vi
			.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
			.mockImplementation(async function (this: FileSessionStorage, target) {
				const result = await verifiedDelete.call(this, target);
				if (!interrupted && target.artifactsRemoved === true && !syncFs.existsSync(source)) {
					interrupted = true;
					throw new Error("test_crash_after_transcript_unlink");
				}
				return result;
			});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				message: "test_crash_after_transcript_unlink",
			});
		} finally {
			deleteSpy.mockRestore();
			remove.mockRestore();
			unlink.mockRestore();
		}
		if (!retainedRoot) throw new Error("Missing retained artifact root");
		await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await fs.readFile(path.join(retainedRoot, "artifact.txt"))).toEqual(Buffer.alloc(0));

		const replayRemove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => ({
			ok: false,
			code: "cleanup_pending",
			payloadDurable: true,
			detachedPath: pathname,
		}));
		try {
			const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
			if (restarted.kind !== "resolved") throw new Error(restarted.message);
			await reconcileManagedTombstones(restarted.scope);
			expect(await prepareManagedSessionScopeForWrite(restarted.scope)).toMatchObject({ kind: "resolved" });
			expect(await fs.readFile(path.join(retainedRoot, "artifact.txt"))).toEqual(Buffer.alloc(0));
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(true);
		} finally {
			replayRemove.mockRestore();
		}
	});

	it("keeps a root-only retained artifact pending without native durability proof", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const source = path.join(legacyDirectory(sessionsRoot, cwd), "undurable-root-only-artifacts.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("undurable-root-only-artifacts", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		let retainedRoot: string | undefined;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			retainedRoot = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, retainedRoot);
			return { ok: true, detachedPath: retainedRoot };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			for (const name of syncFs.readdirSync(pathname))
				safeRmSync(path.join(pathname, name), { recursive: true, force: true });
			return { ok: false, code: "cleanup_pending", detachedPath: pathname };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		if (!retainedRoot) throw new Error("Missing retained artifact root");
		expect(await fs.readdir(retainedRoot)).toEqual([]);
		expect(await fs.readFile(source, "utf8")).toContain("undurable-root-only-artifacts");
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"advances a persisted root-only artifact receipt after a fresh-scope replay",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "root-only-replay.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
			await fs.writeFile(source, transcript("root-only-replay", cwd));
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
			const exactUnlink = native.exactUnlink;
			const exactRemoveDirectoryTree = native.exactRemoveDirectoryTree;
			let retainedRoot: string | undefined;
			const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
				if (pathname !== artifacts) return exactUnlink(pathname, identity);
				if (!identity.directory || !identity.quarantineName)
					throw new Error("Missing artifact quarantine identity");
				retainedRoot = path.join(path.dirname(pathname), identity.quarantineName);
				syncFs.renameSync(pathname, retainedRoot);
				return { ok: true, detachedPath: retainedRoot };
			});
			const remove = vi
				.spyOn(native, "exactRemoveDirectoryTree")
				.mockImplementation(pathname => ({ ok: false, code: "cleanup_pending", detachedPath: pathname }));
			try {
				await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
					kind: "cleanup_pending",
					phase: "artifacts",
				});
			} finally {
				remove.mockRestore();
				unlink.mockRestore();
			}
			if (!retainedRoot) throw new Error("Missing retained artifact root");
			const expectScrubbedRetainedRoot = async (pathname: string): Promise<void> => {
				expect((await fs.readdir(pathname)).sort()).toEqual(["artifact.txt"]);
				expect(await fs.readFile(path.join(pathname, "artifact.txt"))).toEqual(Buffer.alloc(0));
			};
			await fs.writeFile(path.join(retainedRoot, "artifact.txt"), "");

			const legacyFinalize = vi
				.spyOn(native, "exactRemoveDirectoryTree")
				.mockImplementationOnce((pathname, snapshot) => {
					const result = exactRemoveDirectoryTree(pathname, snapshot);
					if (!(result as { payloadDurable?: boolean }).payloadDurable)
						throw new Error("Missing native durable payload proof");
					return result;
				});
			const verifiedDelete = FileSessionStorage.prototype.deleteSessionVerified;
			let interrupted = false;
			const deleteSpy = vi
				.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
				.mockImplementation(async function (this: FileSessionStorage, target) {
					const result = await verifiedDelete.call(this, target);
					if (
						!interrupted &&
						target.detachedArtifactsPath === retainedRoot &&
						result.kind === "cleanup_pending" &&
						result.phase === "artifacts" &&
						result.detachedArtifactsPath === `${retainedRoot}.removing`
					) {
						interrupted = true;
						throw new Error("test_crash_before_detached_root_followup");
					}
					return result;
				});
			try {
				const interruptedScope = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
				if (interruptedScope.kind !== "resolved") throw new Error(interruptedScope.message);
				await expect(reconcileManagedTombstones(interruptedScope.scope)).rejects.toThrow(
					"test_crash_before_detached_root_followup",
				);
			} finally {
				deleteSpy.mockRestore();
				legacyFinalize.mockRestore();
			}
			await expect(fs.access(retainedRoot)).rejects.toMatchObject({ code: "ENOENT" });
			await expectScrubbedRetainedRoot(`${retainedRoot}.removing`);

			const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
			if (restarted.kind !== "resolved") throw new Error(restarted.message);
			await reconcileManagedTombstones(restarted.scope);
			expect(await prepareManagedSessionScopeForWrite(restarted.scope)).toMatchObject({ kind: "resolved" });
			await expectScrubbedRetainedRoot(`${retainedRoot}.removing`);
			await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it("rejects a replaced migration destination even when bytes and session lineage match", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "destination-replacement.jsonl");
		const content = transcript("destination-replacement", cwd);
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, content);
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete") throw new Error(initial.message);
		const legacyCandidate = initial.owned.find(candidate => candidate.path === source);
		if (!legacyCandidate) throw new Error("Missing replacement legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, legacyCandidate);
		if (opened.kind !== "opened") throw new Error(opened.message);
		const replacementPath = `${opened.path}.replacement`;
		await fs.writeFile(replacementPath, content);
		await fs.rename(replacementPath, opened.path);

		const listed = listManagedCandidates(scope);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind !== "complete") return;
		expect(
			listed.owned
				.filter(candidate => candidate.sessionId === "destination-replacement")
				.map(candidate => candidate.provenance)
				.sort(),
		).toEqual(["legacy", "v2"]);
	});
	it("a fresh scope resumes a tombstoned exact-target cleanup without resurrecting either migration copy", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "restart.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("restart", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, listed.owned[0]);
		if (opened.kind !== "opened") throw new Error(opened.message);

		const nativeExactUnlink = native.exactUnlink;
		const exactUnlink = vi
			.spyOn(native, "exactUnlink")
			.mockImplementation((pathname, identity) =>
				pathname === opened.path ? { ok: false, code: "io_error" } : nativeExactUnlink(pathname, identity),
			);
		try {
			const interrupted = await deleteManagedSessionCandidate(scope, opened.candidate);
			expect(interrupted).toMatchObject({ kind: "error", code: "durability_failed" });
		} finally {
			exactUnlink.mockRestore();
		}
		const fresh = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		expect(fresh.kind).toBe("resolved");
		if (fresh.kind !== "resolved") throw new Error(fresh.message);
		const recovered = await deleteManagedSessionCandidate(fresh.scope, opened.candidate);
		expect(recovered).toMatchObject({ kind: "already_deleted", tombstonePath: expect.stringContaining(".json") });
		expect(
			await fs.access(source).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(
			await fs.access(opened.path).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(listManagedCandidates(fresh.scope)).toMatchObject({ kind: "complete", owned: [] });
	});

	it("preserves migration_busy when tombstone reconciliation lock is held", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "busy-tombstone.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("busy-tombstone", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, listed.owned[0]);
		if (opened.kind !== "opened") throw new Error(opened.message);

		const nativeExactUnlink = native.exactUnlink;
		const unlink = vi
			.spyOn(native, "exactUnlink")
			.mockImplementation((pathname, identity) =>
				pathname === opened.path ? { ok: false, code: "io_error" } : nativeExactUnlink(pathname, identity),
			);
		try {
			await expect(deleteManagedSessionCandidate(scope, opened.candidate)).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
		} finally {
			unlink.mockRestore();
		}

		const lock = vi.spyOn(managedSessionStorage, "acquireManagedLock").mockRejectedValue(new Error("migration_busy"));
		try {
			await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({
				kind: "error",
				code: "migration_busy",
				message: "migration_busy",
			});
		} finally {
			lock.mockRestore();
		}
	});

	it("treats a symlinked committed receipt as untrusted and keeps the retained legacy transcript visible", async () => {
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "receipt-link.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("receipt-link", cwd));
		const initial = listManagedCandidates(scope);
		if (initial.kind !== "complete" || !initial.owned[0]) throw new Error("Missing legacy candidate");
		const opened = await openManagedCandidateForWrite(scope, initial.owned[0]);
		if (opened.kind !== "opened") throw new Error(opened.message);
		const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const receipt = (await fs.readdir(receipts)).find(name => /^[a-f0-9]{64}\.json$/.test(name));
		if (!receipt) throw new Error("Missing committed receipt");
		const receiptPath = path.join(receipts, receipt);
		const externalReceipt = path.join(path.dirname(scope.directoryPath), "external-receipt.json");
		await fs.writeFile(externalReceipt, await fs.readFile(receiptPath));
		await fs.unlink(receiptPath);
		await fs.symlink(externalReceipt, receiptPath);

		const listed = listManagedCandidates(scope);
		expect(listed.kind).toBe("complete");
		if (listed.kind !== "complete") return;
		expect(
			listed.owned
				.filter(candidate => candidate.sessionId === "receipt-link")
				.map(candidate => candidate.provenance)
				.sort(),
		).toEqual(["legacy", "v2"]);
		expect(await fs.readFile(source, "utf8")).toBe(transcript("receipt-link", cwd));
	});

	it("rejects a preexisting symlink at the v2 destination without following or replacing it", async () => {
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "destination-link.jsonl");
		const foreign = path.join(path.dirname(scope.directoryPath), "foreign-transcript.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("destination-link", cwd));
		await prepareManagedSessionScopeForWrite(scope);
		await fs.writeFile(foreign, "foreign transcript\n");
		const destination = path.join(scope.directoryPath, path.basename(source));
		await fs.symlink(foreign, destination);
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");

		await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
			kind: "error",
			code: "destination_conflict",
		});
		expect(await fs.readFile(foreign, "utf8")).toBe("foreign transcript\n");
		expect(await fs.readFile(source, "utf8")).toBe(transcript("destination-link", cwd));
		expect((await fs.lstat(destination)).isSymbolicLink()).toBe(true);
	});
	it.skipIf(process.platform !== "win32")(
		"accepts a detached Windows artifact root when native tree size diverges from Bun lstat and identity checks pass",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "volume-detach.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
			await fs.writeFile(source, transcript("volume-detach", cwd));
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
			const tree = native.snapshotDirectoryTree(artifacts);
			const root = tree.snapshot?.entries.find(entry => entry.relativePath === "" && entry.kind === "directory");
			expect(tree.ok).toBe(true);
			expect(root).toBeDefined();
			expect(BigInt(root!.size)).not.toBe(syncFs.lstatSync(artifacts, { bigint: true }).size);
			const unlink = native.exactUnlink;
			const aliased = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
				const result = unlink(pathname, identity);
				if (!identity.directory || !identity.detachOnly || !result.ok || !result.detachedPath) return result;
				return { ...result, detachedPath: result.detachedPath.toUpperCase() };
			});
			try {
				await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
					kind: "opened",
					migrated: true,
				});
			} finally {
				aliased.mockRestore();
			}
		},
	);
	it("refreshes the source snapshot after an authorized artifact detach advances only transcript ctime", async () => {
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "ctime-refresh.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("ctime-refresh", cwd));
		const sourceCtimeNs = syncFs.lstatSync(source, { bigint: true }).ctimeNs;
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const unlink = native.exactUnlink;
		const detached = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			const result = unlink(pathname, identity);
			if (pathname === artifacts && identity.directory && identity.detachOnly) {
				const mode = syncFs.lstatSync(source).mode & 0o777;
				syncFs.chmodSync(source, mode);
			}
			return result;
		});
		try {
			await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "opened",
				migrated: true,
			});
		} finally {
			detached.mockRestore();
		}
		expect(await fs.readFile(source, "utf8")).toBe(transcript("ctime-refresh", cwd));
		expect(syncFs.lstatSync(source, { bigint: true }).ctimeNs).not.toBe(sourceCtimeNs);
		expect(await fs.readFile(path.join(scope.directoryPath, path.basename(source)), "utf8")).toBe(
			transcript("ctime-refresh", cwd),
		);
	});

	it("rejects a substituted legacy source after candidate capture and preserves the replacement", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "substitution.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("substitution", cwd, "original"));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");

		await fs.unlink(source);
		const replacement = transcript("substitution", cwd, "replacement");
		await fs.writeFile(source, replacement);

		await expect(openManagedCandidateForWrite(scope, listed.owned[0])).resolves.toMatchObject({
			kind: "error",
			code: "source_changed",
		});
		expect(await fs.readFile(source, "utf8")).toBe(replacement);
		await expect(fs.access(path.join(scope.directoryPath, path.basename(source)))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("preserves corrupt legacy entries and refuses mutation from invalid authority", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const corrupt = path.join(legacy, "corrupt.jsonl");
		await fs.writeFile(corrupt, "not-json\n");
		const listed = listManagedCandidates(scope);
		expect(listed).toMatchObject({ kind: "complete", invalid: [{ code: "unreadable_candidate" }] });
		expect(await fs.readFile(corrupt, "utf8")).toBe("not-json\n");
	});

	it("serializes concurrent migration and makes tombstoned deletion idempotent", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(path.join(legacy, "session.jsonl"), transcript("session-delete", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error(listed.message);
		const candidate = listed.owned[0];
		if (!candidate) throw new Error("Missing legacy candidate");

		const concurrent = await Promise.all([
			openManagedCandidateForWrite(scope, candidate),
			openManagedCandidateForWrite(scope, candidate),
		]);
		const openedResults = concurrent.filter(
			(result): result is Extract<typeof result, { kind: "opened" }> => result.kind === "opened",
		);
		expect(openedResults).toHaveLength(2);
		expect(new Set(openedResults.map(result => result.path)).size).toBe(1);
		expect(openedResults.every(result => result.migrated)).toBe(true);
		const opened = concurrent.find(
			(result): result is Extract<typeof result, { kind: "opened" }> => result.kind === "opened",
		);
		if (!opened) return;
		const deleted = await deleteManagedSessionCandidate(scope, opened.candidate);
		expect(deleted.kind).toBe("deleted");
		if (deleted.kind !== "deleted") throw new Error("Expected deleted");

		const replay = await deleteManagedSessionCandidate(scope, opened.candidate);
		expect(replay.kind).toBe("already_deleted");
		if (replay.kind !== "already_deleted") throw new Error("Expected already_deleted");
		expect(replay.tombstonePath).toBe(deleted.tombstonePath);
		expect(await fs.stat(deleted.tombstonePath)).toBeDefined();
	});
	it.skipIf(process.platform !== "linux")(
		"does not publish cleanup completion when the deleted transcript parent cannot be fsynced",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "parent-fsync.jsonl");
			await fs.mkdir(legacy, { recursive: true });
			await fs.writeFile(source, transcript("parent-fsync", cwd));
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
			const parent = syncFs.realpathSync(legacy);
			const fsync = syncFs.fsyncSync;
			const failParentFsync = vi.spyOn(syncFs, "fsyncSync").mockImplementation(descriptor => {
				if (syncFs.readlinkSync(`/proc/self/fd/${descriptor}`) === parent) throw new Error("fsync failed");
				return fsync(descriptor);
			});
			try {
				await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
					kind: "error",
					code: "durability_failed",
				});
			} finally {
				failParentFsync.mockRestore();
			}
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			expect((await fs.readdir(tombstones)).some(name => name.includes("cleanup-completed"))).toBe(false);
		},
	);
	it("enumerates the actual historical temp-relative root and child directory names", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const tempRoot = os.tmpdir();
		const tempScope = resolveManagedScope({ cwd: tempRoot, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		expect(tempScope.kind).toBe("resolved");
		if (tempScope.kind !== "resolved") return;
		const tempRelative = path.relative(tempRoot, cwd);
		await writeLegacyTranscript(path.join(sessionsRoot, "-tmp"), "temp-root", tempRoot);
		await writeLegacyTranscript(path.join(sessionsRoot, `-tmp-${encoded(tempRelative)}`), "temp-relative", cwd);

		const childListed = listManagedCandidates(scope);
		const rootListed = listManagedCandidates(tempScope.scope);
		expect(childListed).toMatchObject({ kind: "complete" });
		expect(rootListed).toMatchObject({ kind: "complete" });
		if (childListed.kind === "complete")
			expect(childListed.owned.map(candidate => candidate.sessionId)).toEqual(["temp-relative"]);
		if (rootListed.kind === "complete")
			expect(rootListed.owned.map(candidate => candidate.sessionId)).toEqual(["temp-root"]);
	});
	it("enumerates actual historical home-relative root and child directory names", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-home-"));
		temporaryDirectories.push(root);
		const sessionsRoot = path.join(root, "agent", "sessions");
		const home = os.homedir();
		const child = path.join(home, `.gjc-managed-session-child-${process.pid}-${Date.now()}`);
		// This fixture lives under the REAL home (os.homedir()), which the
		// safe-cleanup boundary refuses without an explicit grant. Register the
		// exact root before creation and keep the grant live until the afterEach
		// cleanup finishes (it is revoked via ownedHomeRootReleasers).
		const forgetChildGrant = registerOwnedDeletionRoot(child);
		await fs.mkdir(child);
		temporaryDirectories.push(child);
		ownedHomeRootReleasers.push(forgetChildGrant);
		const encodedHome = encoded(home);
		const relative = path.relative(home, child);
		const rootScope = resolveManagedScope({ cwd: home, agentDir: path.join(root, "agent"), sessionsRoot });
		const childScope = resolveManagedScope({ cwd: child, agentDir: path.join(root, "agent"), sessionsRoot });
		expect(rootScope.kind).toBe("resolved");
		expect(childScope.kind).toBe("resolved");
		if (rootScope.kind !== "resolved" || childScope.kind !== "resolved") return;

		await writeLegacyTranscript(path.join(sessionsRoot, "-"), "home-relative-root", home);
		await writeLegacyTranscript(path.join(sessionsRoot, `-${encoded(relative)}`), "home-relative", child);
		await writeLegacyTranscript(path.join(sessionsRoot, `--${encodedHome}--`), "old-home-root", home);
		await writeLegacyTranscript(
			path.join(sessionsRoot, `--${encodedHome}-${encoded(relative)}--`),
			"old-home-child",
			child,
		);

		const rootListed = listManagedCandidates(rootScope.scope);
		const childListed = listManagedCandidates(childScope.scope);
		expect(rootListed).toMatchObject({ kind: "complete" });
		expect(childListed).toMatchObject({ kind: "complete" });
		if (rootListed.kind === "complete")
			expect(rootListed.owned.map(candidate => candidate.sessionId).sort()).toEqual([
				"home-relative-root",
				"old-home-root",
			]);
		if (childListed.kind === "complete")
			expect(childListed.owned.map(candidate => candidate.sessionId).sort()).toEqual([
				"home-relative",
				"old-home-child",
			]);
	});
	it("lists an absent sessions root as empty without weakening invalid candidate handling", async () => {
		const { cwd, sessionsRoot } = await fixture();
		const resolved = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		expect(resolved.kind).toBe("resolved");
		if (resolved.kind !== "resolved") return;
		expect(listManagedCandidates(resolved.scope)).toEqual({
			kind: "complete",
			scope: resolved.scope,
			owned: [],
			foreignCount: 0,
			invalid: [],
		});
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const foreignCwd = path.join(path.dirname(cwd), "foreign-workspace");
		await fs.mkdir(foreignCwd);
		await writeLegacyTranscript(legacy, "invalid-after-root-create", cwd);
		await fs.writeFile(path.join(legacy, "foreign.jsonl"), transcript("foreign", foreignCwd));
		await fs.writeFile(path.join(legacy, "corrupt.jsonl"), "not-json\n");
		expect(listManagedCandidates(resolved.scope)).toMatchObject({
			kind: "complete",
			owned: [expect.objectContaining({ sessionId: "invalid-after-root-create" })],
			foreignCount: 1,
			invalid: [{ code: "unreadable_candidate" }],
		});
	});

	it("enumerates a lexical absolute legacy spelling when canonical identity resolves through an alias", async () => {
		if (process.platform === "win32") return;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-lexical-"));
		temporaryDirectories.push(root);
		const canonical = path.join(root, "workspace");
		const lexical = path.join(root, "workspace-alias");
		const agentDir = path.join(root, "agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		await fs.mkdir(canonical);
		await fs.symlink(canonical, lexical);
		const resolved = resolveManagedScope({ cwd: lexical, agentDir, sessionsRoot });
		expect(resolved.kind).toBe("resolved");
		if (resolved.kind !== "resolved") return;
		await writeLegacyTranscript(legacyAbsoluteDirectory(sessionsRoot, lexical), "lexical", lexical);

		const listed = listManagedCandidates(resolved.scope);
		expect(listed).toMatchObject({ kind: "complete" });
		if (listed.kind === "complete") expect(listed.owned.map(candidate => candidate.sessionId)).toEqual(["lexical"]);
	});
	it("discovers a legacy alias directory only for matching canonical workspace identities", async () => {
		if (process.platform === "win32") return;
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-legacy-alias-"));
		temporaryDirectories.push(root);
		const canonical = path.join(root, "workspace");
		const aliasA = path.join(root, "workspace-alias-a");
		const aliasB = path.join(root, "workspace-alias-b");
		const foreign = path.join(root, "foreign-workspace");
		const agentDir = path.join(root, "agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		await Promise.all([fs.mkdir(canonical), fs.mkdir(foreign)]);
		await Promise.all([fs.symlink(canonical, aliasA), fs.symlink(canonical, aliasB)]);
		await writeLegacyTranscript(legacyAbsoluteDirectory(sessionsRoot, aliasA), "alias-a", aliasA);
		await writeLegacyTranscript(path.join(sessionsRoot, "--foreign-alias--"), "foreign", foreign);

		const canonicalScope = resolveManagedScope({ cwd: canonical, agentDir, sessionsRoot });
		const aliasBScope = resolveManagedScope({ cwd: aliasB, agentDir, sessionsRoot });
		expect(canonicalScope.kind).toBe("resolved");
		expect(aliasBScope.kind).toBe("resolved");
		if (canonicalScope.kind !== "resolved" || aliasBScope.kind !== "resolved") return;

		const canonicalListed = listManagedCandidates(canonicalScope.scope);
		const aliasBListed = listManagedCandidates(aliasBScope.scope);
		expect(canonicalListed).toMatchObject({ kind: "complete", foreignCount: 1 });
		expect(aliasBListed).toMatchObject({ kind: "complete", foreignCount: 1 });
		if (canonicalListed.kind !== "complete" || aliasBListed.kind !== "complete") return;
		expect(canonicalListed.owned.map(candidate => candidate.sessionId)).toEqual(["alias-a"]);
		expect(aliasBListed.owned.map(candidate => candidate.sessionId)).toEqual(["alias-a"]);

		const legacy = canonicalListed.owned[0];
		if (!legacy) throw new Error("Missing alias legacy candidate");
		expect(await openManagedCandidateForWrite(canonicalScope.scope, legacy)).toMatchObject({
			kind: "opened",
			migrated: true,
		});
	});
	it("refuses to open or delete a listed candidate whose file was swapped after listing", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const sourcePath = path.join(legacy, "swapped.jsonl");
		const original = transcript("swapped", cwd, "a".repeat(512));
		const replacement = transcript("swapped", cwd, "b".repeat(512));
		expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
		const swaps: Array<(listed: { path: string; identity: { mtimeMs: number } }) => Promise<void>> = [
			// Same inode, same size, different bytes, mtime restored.
			async listed => {
				await fs.writeFile(listed.path, replacement);
				const mtime = new Date(listed.identity.mtimeMs);
				await fs.utimes(listed.path, mtime, mtime);
			},
			// Different inode with the same size and the same bytes.
			async listed => {
				const staged = `${listed.path}.staged`;
				await fs.writeFile(staged, original);
				await fs.rename(staged, listed.path);
			},
		];
		for (const swap of swaps) {
			for (const action of ["open", "delete"] as const) {
				await fs.writeFile(sourcePath, original);
				const listed = listManagedCandidates(scope);
				if (listed.kind !== "complete") throw new Error("Missing candidates");
				const candidate = listed.owned.find(value => value.path === sourcePath);
				if (!candidate) throw new Error("Missing swapped candidate");
				await swap(candidate);
				const before = await fs.readFile(sourcePath);
				const result =
					action === "open"
						? await openManagedCandidateForWrite(scope, candidate)
						: await deleteManagedSessionCandidate(scope, candidate);
				expect(result).toMatchObject({ kind: "error", code: "source_changed" });
				expect(await fs.readFile(sourcePath)).toEqual(before);
			}
		}
	});
	it("refuses a held listed candidate after a metadata-only change because ctime is its only content proof", async () => {
		// A listing carries no digest, so ctime is what catches the mtime-restored rewrite
		// above. A metadata-only change is refused the same way; callers re-list first.
		if (process.platform === "win32") return;
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		for (const action of ["open", "delete"] as const) {
			const sourcePath = path.join(legacy, `chmod-${action}.jsonl`);
			await fs.writeFile(sourcePath, transcript(`chmod-${action}`, cwd, "a".repeat(512)));
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete") throw new Error("Missing candidates");
			const candidate = listed.owned.find(value => value.path === sourcePath);
			if (!candidate) throw new Error("Missing chmod candidate");
			const before = await fs.readFile(sourcePath);
			const { mode } = await fs.stat(sourcePath);
			await new Promise(resolve => setTimeout(resolve, 20));
			await fs.chmod(sourcePath, mode);
			const result =
				action === "open"
					? await openManagedCandidateForWrite(scope, candidate)
					: await deleteManagedSessionCandidate(scope, candidate);
			expect(result).toMatchObject({ kind: "error", code: "source_changed" });
			expect(await fs.readFile(sourcePath)).toEqual(before);

			const relisted = listManagedCandidates(scope);
			if (relisted.kind !== "complete") throw new Error("Missing candidates");
			const fresh = relisted.owned.find(value => value.path === sourcePath);
			if (!fresh) throw new Error("Missing re-listed chmod candidate");
			const retried =
				action === "open"
					? await openManagedCandidateForWrite(scope, fresh)
					: await deleteManagedSessionCandidate(scope, fresh);
			expect(retried.kind).toBe(action === "open" ? "opened" : "deleted");
		}
	});
	it("reads only the header of foreign and owned candidates while listing", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const foreignCwd = path.join(path.dirname(cwd), "foreign-workspace");
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await Promise.all([fs.mkdir(foreignCwd), fs.mkdir(legacy, { recursive: true })]);
		const headerCaptureBytes = 64 * 1024;
		const foreignContent = transcript("large-foreign", foreignCwd, "f".repeat(4 * 1024 * 1024));
		const ownedContent = transcript("large-owned", cwd, "o".repeat(2 * 1024 * 1024));
		const foreignPath = path.join(legacy, "large-foreign.jsonl");
		const ownedPath = path.join(legacy, "large-owned.jsonl");
		await Promise.all([fs.writeFile(foreignPath, foreignContent), fs.writeFile(ownedPath, ownedContent)]);
		const foreignSize = Buffer.byteLength(foreignContent);
		const ownedSize = Buffer.byteLength(ownedContent);
		const capturedBySize = new Map<number, number>([
			[foreignSize, 0],
			[ownedSize, 0],
		]);
		const readSync = syncFs.readSync;
		function trackedReadSync(
			descriptor: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: syncFs.ReadPosition | null,
		): number;
		function trackedReadSync(
			descriptor: number,
			buffer: NodeJS.ArrayBufferView,
			options?: syncFs.ReadOptions,
		): number;
		function trackedReadSync(
			descriptor: number,
			buffer: NodeJS.ArrayBufferView,
			offsetOrOptions?: number | syncFs.ReadOptions,
			length?: number,
			position?: syncFs.ReadPosition | null,
		): number {
			const count =
				typeof offsetOrOptions === "number"
					? readSync(
							descriptor,
							buffer,
							offsetOrOptions,
							length ?? buffer.byteLength - offsetOrOptions,
							position ?? null,
						)
					: readSync(descriptor, buffer, offsetOrOptions);
			const size = syncFs.fstatSync(descriptor).size;
			if (capturedBySize.has(size)) capturedBySize.set(size, (capturedBySize.get(size) ?? 0) + count);
			return count;
		}
		const captureReads = vi.spyOn(syncFs, "readSync").mockImplementation(trackedReadSync);
		const listed = (() => {
			try {
				return listManagedCandidates(scope);
			} finally {
				captureReads.mockRestore();
			}
		})();

		expect(listed).toMatchObject({
			kind: "complete",
			foreignCount: 1,
			owned: [expect.objectContaining({ sessionId: "large-owned" })],
		});
		expect(capturedBySize.get(foreignSize)).toBe(headerCaptureBytes);
		// An owned candidate is listed by its stat identity; its digest is bound when it is opened.
		expect(capturedBySize.get(ownedSize)).toBe(headerCaptureBytes);
	});
	it("filters colliding legacy absolute directory entries by their transcript workspace identity", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-collision-"));
		temporaryDirectories.push(root);
		const agentDir = path.join(root, "agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		const first = path.join(root, "a-b", "c");
		const second = path.join(root, "a", "b-c");
		await Promise.all([fs.mkdir(first, { recursive: true }), fs.mkdir(second, { recursive: true })]);
		const firstScope = resolveManagedScope({ cwd: first, agentDir, sessionsRoot });
		const secondScope = resolveManagedScope({ cwd: second, agentDir, sessionsRoot });
		expect(firstScope.kind).toBe("resolved");
		expect(secondScope.kind).toBe("resolved");
		if (firstScope.kind !== "resolved" || secondScope.kind !== "resolved") return;
		const collisionDirectory = legacyAbsoluteDirectory(sessionsRoot, first);
		expect(collisionDirectory).toBe(legacyAbsoluteDirectory(sessionsRoot, second));
		await writeLegacyTranscript(collisionDirectory, "first", first);
		await writeLegacyTranscript(collisionDirectory, "second", second);

		const firstListed = listManagedCandidates(firstScope.scope);
		const secondListed = listManagedCandidates(secondScope.scope);
		if (firstListed.kind === "complete")
			expect(firstListed.owned.map(candidate => candidate.sessionId)).toEqual(["first"]);
		if (secondListed.kind === "complete")
			expect(secondListed.owned.map(candidate => candidate.sessionId)).toEqual(["second"]);
	});
	it("isolates a permanently unresolvable tombstone without blocking an unrelated candidate, but still fails closed for the affected candidate itself", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const stuckSource = path.join(legacy, "stuck-target.jsonl");
		const okSource = path.join(legacy, "ok-target.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(stuckSource, transcript("stuck-target", cwd));
		await fs.writeFile(okSource, transcript("ok-target", cwd));

		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error("Missing candidates");
		const stuckListed = listed.owned.find(candidate => candidate.sessionId === "stuck-target");
		const okListed = listed.owned.find(candidate => candidate.sessionId === "ok-target");
		const stuckCandidate = stuckListed && bindManagedCandidateDigest(stuckListed);
		const okCandidate = okListed && bindManagedCandidateDigest(okListed);
		if (!stuckCandidate || !okCandidate) throw new Error("Missing candidates");

		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === stuckSource) return { ok: false, code: "identity_mismatch" };
			return exactUnlink(pathname, identity);
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, stuckCandidate)).resolves.toMatchObject({
				kind: "error",
			});

			// A caller opening the unrelated candidate must not be blocked by the stuck tombstone.
			const forOk = await prepareManagedSessionScopeForWrite(
				scope,
				"default",
				undefined,
				okCandidate,
				okCandidate.identity,
			);
			expect(forOk.kind).toBe("resolved");

			// A caller acting on the stuck candidate itself must still fail closed, not be silently
			// isolated — isolation only applies to targets that are provably a different session than
			// the one the caller is actually operating on.
			const forStuck = await prepareManagedSessionScopeForWrite(
				scope,
				"default",
				undefined,
				stuckCandidate,
				stuckCandidate.identity,
			);
			expect(forStuck.kind).toBe("error");
		} finally {
			unlink.mockRestore();
		}
	});
	it("skips durable lock acquisition when a tombstone's targets are already cleanup_completed", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "already-done.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("already-done", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

		await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
			kind: "deleted",
		});

		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);

		const lock = vi.spyOn(managedSessionStorage, "acquireManagedLock");
		try {
			expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
			expect(lock).not.toHaveBeenCalled();
		} finally {
			lock.mockRestore();
		}
	});
	it("still acquires the lock when a completed cleanup receipt no longer binds its target identity", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "tampered-receipt.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("tampered-receipt", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

		await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
			kind: "deleted",
		});

		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const completed = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-completed-"));
		expect(completed.length).toBeGreaterThan(0);
		for (const name of completed) {
			const receiptPath = path.join(tombstones, name);
			const record = JSON.parse(await fs.readFile(receiptPath, "utf8")) as {
				target: { identity: { sha256: string } };
			};
			record.target.identity.sha256 = "0".repeat(64);
			await fs.writeFile(receiptPath, `${JSON.stringify(record)}\n`);
		}

		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);

		const lock = vi.spyOn(managedSessionStorage, "acquireManagedLock");
		try {
			expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
			expect(lock).toHaveBeenCalled();
		} finally {
			lock.mockRestore();
		}
	});
	it("reconciles a crash-after-tombstone on a fresh scope without resurrecting the candidate", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "crash-restart.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("crash-restart", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");

		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			return exactUnlink(pathname, identity);
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
		} finally {
			unlink.mockRestore();
		}
		expect(await fs.stat(source)).toBeDefined();

		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
		const afterRestart = listManagedCandidates(restarted.scope);
		expect(afterRestart).toMatchObject({ kind: "complete" });
		if (afterRestart.kind === "complete")
			expect(afterRestart.owned.some(candidate => candidate.sessionId === "crash-restart")).toBe(false);
	});

	it("recovers a crash after artifact detach but before the native result is persisted", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "crash-after-detach.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("crash-after-detach", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			throw new Error("crash_after_detach");
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
			});
		} finally {
			unlink.mockRestore();
		}
		expect(await fs.stat(source)).toBeDefined();
		expect(await fs.stat(artifacts).catch(() => undefined)).toBeUndefined();
		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	});
	it("replays an unchanged retained deterministic .removing root from its artifact receipt", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "retained-root-replay.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("retained-root-replay", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			const retainedPath = `${pathname}.removing`;
			syncFs.renameSync(pathname, retainedPath);
			return { ok: false, code: "io_error", detachedPath: retainedPath };
		});

		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		expect(await prepareManagedSessionScopeForWrite(restarted.scope)).toMatchObject({ kind: "resolved" });
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	});
	it("rejects a replacement retained deterministic .removing root during replay", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "retained-root-replacement.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		const sourceTranscript = transcript("retained-root-replacement", cwd);
		await fs.writeFile(source, sourceTranscript);
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			const retainedPath = `${pathname}.removing`;
			syncFs.renameSync(pathname, retainedPath);
			return { ok: false, code: "io_error", detachedPath: retainedPath };
		});

		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const receiptName = (await fs.readdir(tombstones))
			.filter(name => name.includes(".cleanup-pending-"))
			.sort()
			.at(-1);
		if (!receiptName) throw new Error("Missing cleanup-pending receipt");
		const receiptPath = path.join(tombstones, receiptName);
		const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8")) as {
			detachedArtifactsPath?: unknown;
			expectedArtifactsIdentity?: { sha256?: unknown };
			expectedArtifactsTree?: unknown;
		};
		if (
			typeof receipt.detachedArtifactsPath !== "string" ||
			typeof receipt.expectedArtifactsIdentity?.sha256 !== "string" ||
			receipt.expectedArtifactsTree === undefined
		)
			throw new Error("Missing retained artifact identity or tree evidence");

		await safeRm(receipt.detachedArtifactsPath, { recursive: true });

		await fs.mkdir(receipt.detachedArtifactsPath);

		await fs.writeFile(path.join(receipt.detachedArtifactsPath, "replacement.txt"), "replacement");

		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		await expect(prepareManagedSessionScopeForWrite(restarted.scope)).resolves.toMatchObject({
			kind: "error",
			code: "binding_invalid",
		});
		expect(await fs.readFile(source, "utf8")).toBe(sourceTranscript);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		expect(await fs.readFile(path.join(receipt.detachedArtifactsPath, "replacement.txt"), "utf8")).toBe(
			"replacement",
		);
	});
	it("reconciles partial tree removal from the deterministic .removing root after restart", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "partial-tree-removing.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("partial-tree-removing", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			const removing = `${pathname}.removing`;
			syncFs.renameSync(pathname, removing);
			return { ok: false, code: "io_error", detachedPath: removing };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		expect(await fs.stat(artifacts).catch(() => undefined)).toBeUndefined();
		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	});

	it("rejects a forged cleanup chain whose detached pathname was not planned by its predecessor", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "forged-cleanup-chain.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("forged-cleanup-chain", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementationOnce(pathname => {
			const retainedPath = `${pathname}.removing`;
			syncFs.renameSync(pathname, retainedPath);
			return { ok: false, code: "io_error", detachedPath: retainedPath };
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
		} finally {
			remove.mockRestore();
		}
		try {
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			const firstName = (await fs.readdir(tombstones)).find(name => name.includes(".cleanup-pending-1"));
			if (!firstName) throw new Error("Missing initial cleanup receipt");
			const firstPath = path.join(tombstones, firstName);
			const first = JSON.parse(await fs.readFile(firstPath, "utf8")) as Record<string, unknown>;
			const forged = {
				...first,
				attempt: 2,
				detachedArtifactsPath: path.join(path.dirname(source), ".gjc-delete-forged-artifacts"),
				plannedArtifactsPath: path.join(path.dirname(source), ".gjc-delete-forged-next-artifacts"),
				plannedTranscriptPath: path.join(path.dirname(source), ".gjc-delete-forged-next-transcript"),
			};
			await fs.writeFile(firstPath.replace("cleanup-pending-1", "cleanup-pending-2"), JSON.stringify(forged));
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
			expect(await fs.stat(source)).toBeDefined();
		} finally {
			unlink.mockRestore();
		}
	});

	it("reconciles transcript post-quarantine cleanup from a sidecar on a fresh scope", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "detached-transcript-restart.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("detached-transcript-restart", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			return exactUnlink(pathname, identity);
		});
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				code: "durability_failed",
			});
		} finally {
			unlink.mockRestore();
		}
		expect(await fs.stat(source)).toBeDefined();
		const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		expect((await prepareManagedSessionScopeForWrite(restarted.scope)).kind).toBe("resolved");
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
		expect(listManagedCandidates(restarted.scope)).toMatchObject({ kind: "complete", owned: [] });
	});
	it("publishes a contiguous append-only quarantine chain before every repeated cleanup detach", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "repeat-detach.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("repeat-detach", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({ ok: false, code: "io_error" });
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
			const firstReceipts = await Promise.all(
				(await fs.readdir(tombstones))
					.filter(name => name.includes(".cleanup-pending-"))
					.map(async name => [name, await fs.readFile(path.join(tombstones, name), "utf8")] as const),
			);
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
			for (const [name, content] of firstReceipts)
				expect(await fs.readFile(path.join(tombstones, name), "utf8")).toBe(content);
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
		const pending = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		expect(pending.length).toBeGreaterThanOrEqual(3);
		const records = await Promise.all(
			pending.map(
				async name => JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>,
			),
		);
		const attempts = records.map(record => record.attempt as number).sort((left, right) => left - right);
		expect(attempts).toEqual(Array.from({ length: attempts.length }, (_, index) => index + 1));
		const plannedArtifacts = records.map(record => record.plannedArtifactsPath);
		expect(new Set(plannedArtifacts).size).toBe(plannedArtifacts.length);
		const latestAttempt = attempts.at(-1)!;
		const latest = records.find(record => record.attempt === latestAttempt);
		expect(latest).toMatchObject({
			detachedArtifactsPath: expect.stringMatching(/-artifacts-1$/),
			plannedArtifactsPath: expect.stringMatching(new RegExp(`-artifacts-${latestAttempt}$`)),
		});
		expect(await fs.stat(source)).toBeDefined();
	});
	it("replays a real crash after transcript detach through a fresh Q2 plan", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "crash-transcript-q1.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.writeFile(source, transcript("crash-transcript-q1", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		let detachedQ1: string | undefined;
		let transcriptCrashInjected = false;
		const crash = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== source) return exactUnlink(pathname, identity);
			detachedQ1 = path.join(path.dirname(source), identity.quarantineName!);
			syncFs.renameSync(source, detachedQ1);
			transcriptCrashInjected = true;
			throw new Error("crash_after_transcript_detach");
		});
		try {
			let crashed = false;
			for (let attempt = 0; attempt < 4; attempt++) {
				const outcome = await deleteManagedSessionCandidate(scope, listed.owned[0]);
				if (outcome.kind === "cleanup_pending" && outcome.phase === "artifacts") continue;
				expect(outcome).toMatchObject({ kind: "error" });
				crashed = true;
				break;
			}
			if (!crashed)
				throw new Error("Transcript crash injection was not reached after bounded artifact cleanup retries");
			expect(transcriptCrashInjected).toBe(true);
		} finally {
			crash.mockRestore();
		}
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const pendingNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		const pendingRecords = await Promise.all(
			pendingNames.map(
				async name => JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>,
			),
		);
		const first = pendingRecords.find(record => record.plannedTranscriptPath === detachedQ1);
		if (!first) throw new Error("Missing transcript crash cleanup receipt");
		const q1 = first.plannedTranscriptPath;
		if (typeof q1 !== "string") throw new Error("Missing persisted Q1 transcript path");
		expect(detachedQ1).toBe(q1);
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
		expect(await fs.stat(q1)).toBeDefined();
		let q2: string | undefined;

		const deleteSessionVerified = FileSessionStorage.prototype.deleteSessionVerified;
		const deleteReplay = vi.spyOn(FileSessionStorage.prototype, "deleteSessionVerified").mockImplementation(function (
			this: FileSessionStorage,
			target,
		) {
			expect(target.detachedTranscriptPath).toBe(q1);
			expect(target.plannedTranscriptPath).not.toBe(q1);
			return deleteSessionVerified.call(this, target);
		});
		const replay = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === q1) {
				const names = syncFs.readdirSync(tombstones).filter(name => name.includes(".cleanup-pending-"));
				const records = names.map(
					name => JSON.parse(syncFs.readFileSync(path.join(tombstones, name), "utf8")) as Record<string, unknown>,
				);
				const latest = records.sort((left, right) => Number(right.attempt) - Number(left.attempt))[0];
				q2 = latest?.plannedTranscriptPath as string | undefined;
				expect(latest?.attempt).toBe(Number(first.attempt) + 1);
				expect(q2).toEqual(expect.any(String));
				expect(q2).not.toBe(q1);
				expect(latest?.detachedTranscriptPath).toBe(q1);
				expect((identity as { quarantineName?: string }).quarantineName).toBe(path.basename(q2!));
			}
			return exactUnlink(pathname, identity);
		});
		try {
			const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
			if (restarted.kind !== "resolved") throw new Error(restarted.message);
			const prepared = await prepareManagedSessionScopeForWrite(restarted.scope);
			if (prepared.kind !== "resolved") throw new Error(prepared.message);
		} finally {
			deleteReplay.mockRestore();
			replay.mockRestore();
		}
		expect(q2).toEqual(expect.any(String));
		expect(await fs.stat(q1).catch(() => undefined)).toBeUndefined();
		const q2Retained = await fs.stat(q2!, { bigint: true });
		expect(q2Retained.isFile()).toBe(true);
		expect(q2Retained.nlink).toBe(1n);
		expect(q2Retained.size).toBe(0n);
		expect(listManagedCandidates(scope)).toMatchObject({ kind: "complete", owned: [] });
	});

	it("retains artifacts-phase cleanup authority across a fresh-process replay", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "phase-receipt-crash.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("phase-receipt-crash", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({ ok: false, code: "io_error" });
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}

		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const pendingReceipts = await Promise.all(
			(await fs.readdir(tombstones))
				.filter(name => name.includes(".cleanup-pending-"))
				.map(async name => [name, await fs.readFile(path.join(tombstones, name), "utf8")] as const),
		);
		if (pendingReceipts.length === 0) throw new Error("Missing cleanup-pending receipt");
		const latest = pendingReceipts
			.map(
				([, content]) =>
					JSON.parse(content) as {
						detachedArtifactsPath?: unknown;
						retainedArtifactsSuccessorPath?: unknown;
						retainedArtifactsPlaceholderPath?: unknown;
						retainedArtifactsUnknownPath?: unknown;
					},
			)
			.reverse()
			.find(receipt =>
				[
					receipt.detachedArtifactsPath,
					receipt.retainedArtifactsSuccessorPath,
					receipt.retainedArtifactsPlaceholderPath,
					receipt.retainedArtifactsUnknownPath,
				].some(pathname => typeof pathname === "string"),
			);
		if (!latest) throw new Error("Missing retained artifact authority receipt");
		const retainedArtifactAuthority = [
			latest.detachedArtifactsPath,
			latest.retainedArtifactsSuccessorPath,
			latest.retainedArtifactsPlaceholderPath,
			latest.retainedArtifactsUnknownPath,
		].find((pathname): pathname is string => typeof pathname === "string");
		if (!retainedArtifactAuthority) throw new Error("Missing retained artifact authority path");
		expect(await fs.lstat(retainedArtifactAuthority)).toBeDefined();

		const nativeModulePath = path.resolve(import.meta.dir, "../../src/session/internal/managed-session-scope.ts");
		const readonlyModulePath = path.resolve(import.meta.dir, "../../src/sdk/session-readonly/scope.ts");
		const replayScript = `
			import { prepareManagedSessionScopeForWrite } from ${JSON.stringify(nativeModulePath)};
			import { resolveManagedScope } from ${JSON.stringify(readonlyModulePath)};
			const resolved = resolveManagedScope(${JSON.stringify({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot })});
			const outcome = resolved.kind === "resolved"
				? await prepareManagedSessionScopeForWrite(resolved.scope)
				: resolved;
			console.log(JSON.stringify({ kind: outcome.kind, message: outcome.kind === "error" ? outcome.message : null }));
		`;
		const replay = Bun.spawn([process.execPath, "--eval", replayScript], {
			cwd: path.resolve(import.meta.dir, "../.."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(replay.stdout).text(),
			new Response(replay.stderr).text(),
			replay.exited,
		]);
		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		expect(JSON.parse(stdout)).toEqual({ kind: "resolved", message: null });
		for (const [name, content] of pendingReceipts)
			expect(await fs.readFile(path.join(tombstones, name), "utf8")).toBe(content);
		if (process.platform === "win32") {
			await expect(fs.access(retainedArtifactAuthority)).rejects.toMatchObject({ code: "ENOENT" });
		} else {
			const retainedTree = native.snapshotDirectoryTree(`${retainedArtifactAuthority}.removing`);
			expect(retainedTree.ok).toBe(true);
			expect(
				retainedTree.snapshot?.entries.every(
					entry =>
						entry.kind === "directory" ||
						(entry.size === "0" &&
							entry.sha256 === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
				),
			).toBe(true);
		}
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"preserves a substituted successor after direct cleanup authorization",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "direct-successor-race.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "stale artifact payload");
			const staleTranscript = transcript("direct-successor-race", cwd, "stale transcript payload");
			await fs.writeFile(source, staleTranscript);
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

			const candidate = listed.owned[0];
			const predecessorIdentity = { dev: candidate.identity.dev, ino: candidate.identity.ino };
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			const retainedTranscript = `${source}.retained-stale`;
			const successorTranscript = transcript("direct-successor-race", cwd, "successor transcript payload");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (event.flow !== "direct" || event.stage !== "artifact-finalization") return;
				entered.resolve();
				return release.promise;
			};
			const deletion = deleteManagedSessionCandidate(scope, candidate);
			let deletionResult: Awaited<typeof deletion> | undefined;
			try {
				await entered.promise;
				const pending = await latestCleanupPendingReceipt(tombstones);
				expect(pending.state).toBe("cleanup_pending");
				expect(pending.attempt).toBeGreaterThanOrEqual(2);
				expect(pending.target.sessionId).toBe(candidate.sessionId);
				expect(String(pending.target.identity.dev)).toBe(String(candidate.identity.dev));
				expect(String(pending.target.identity.ino)).toBe(String(candidate.identity.ino));
				expect(pending.detachedArtifactsPath).not.toBe(pending.plannedArtifactsPath);

				await fs.rename(source, retainedTranscript);
				expect(physicalIdentity(retainedTranscript)).toEqual(predecessorIdentity);
				await fs.writeFile(source, successorTranscript);
				const successorIdentity = physicalIdentity(source);
				expect(
					successorIdentity.dev === predecessorIdentity.dev && successorIdentity.ino === predecessorIdentity.ino,
				).toBe(false);
				await fs.mkdir(artifacts, { recursive: true });
				await fs.writeFile(path.join(artifacts, "successor.txt"), "successor artifact payload");
				const successorArtifactsIdentity = physicalIdentity(artifacts);
				expect(String(successorArtifactsIdentity.dev)).toBe(String(pending.expectedArtifactsIdentity.dev));
				expect(String(successorArtifactsIdentity.ino)).not.toBe(String(pending.expectedArtifactsIdentity.ino));
				release.resolve();
				deletionResult = await deletion;
			} finally {
				release.resolve();
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
				deletionResult ??= await deletion;
			}

			expect(deletionResult).toMatchObject({
				kind: "error",
				code: "managed_storage_unsupported",
				message: "Transcript identity does not match authorization",
			});
			expect(await fs.readFile(source, "utf8")).toBe(successorTranscript);
			expect(await fs.readFile(path.join(artifacts, "successor.txt"), "utf8")).toBe("successor artifact payload");
			expect(await fs.readFile(retainedTranscript, "utf8")).toBe(staleTranscript);
			const successorSnapshot = new FileSessionStorage().readSnapshotSync(source);
			expect(Buffer.from(successorSnapshot.bytes).toString("utf8")).toContain("successor transcript payload");
			expect(successorSnapshot.stat.dev).toBe(physicalIdentity(source).dev);
			expect(successorSnapshot.stat.ino).toBe(physicalIdentity(source).ino);
			expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"preserves a substituted successor during fresh-scope cleanup reconciliation",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "reconcile-successor-race.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "stale artifact payload");
			const staleTranscript = transcript("reconcile-successor-race", cwd, "stale transcript payload");
			await fs.writeFile(source, staleTranscript);
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

			const candidate = listed.owned[0];
			const predecessorIdentity = { dev: candidate.identity.dev, ino: candidate.identity.ino };
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			const retainedTranscript = `${source}.retained-stale`;
			const successorTranscript = transcript("reconcile-successor-race", cwd, "successor transcript payload");
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (event.flow === "direct" && event.stage === "artifact-finalization") throw new Error("test_crash");
			};
			await expect(deleteManagedSessionCandidate(scope, candidate)).resolves.toMatchObject({
				kind: "error",
				message: "test_crash",
			});
			const crashReceipt = await latestCleanupPendingReceipt(tombstones);
			expect(crashReceipt.state).toBe("cleanup_pending");
			expect(crashReceipt.target.sessionId).toBe(candidate.sessionId);
			expect(String(crashReceipt.target.identity.ino)).toBe(String(candidate.identity.ino));
			expect(crashReceipt.detachedArtifactsPath).not.toBe(crashReceipt.plannedArtifactsPath);

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (event.flow !== "reconcile" || event.stage !== "initial") return;
				entered.resolve();
				return release.promise;
			};
			const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
			if (restarted.kind !== "resolved") throw new Error(restarted.message);
			const reconciliation = prepareManagedSessionScopeForWrite(restarted.scope);
			let reconciliationResult: Awaited<typeof reconciliation> | undefined;
			try {
				await entered.promise;
				const replayReceipt = await latestCleanupPendingReceipt(tombstones);
				expect(replayReceipt.target.sessionId).toBe(candidate.sessionId);
				expect(String(replayReceipt.target.identity.dev)).toBe(String(candidate.identity.dev));
				expect(String(replayReceipt.target.identity.ino)).toBe(String(candidate.identity.ino));

				await fs.rename(source, retainedTranscript);
				expect(physicalIdentity(retainedTranscript)).toEqual(predecessorIdentity);
				await fs.writeFile(source, successorTranscript);
				const successorIdentity = physicalIdentity(source);
				expect(
					successorIdentity.dev === predecessorIdentity.dev && successorIdentity.ino === predecessorIdentity.ino,
				).toBe(false);
				await fs.mkdir(artifacts, { recursive: true });
				await fs.writeFile(path.join(artifacts, "successor.txt"), "successor artifact payload");
				const successorArtifactsIdentity = physicalIdentity(artifacts);
				expect(String(successorArtifactsIdentity.dev)).toBe(String(replayReceipt.expectedArtifactsIdentity.dev));
				expect(String(successorArtifactsIdentity.ino)).not.toBe(
					String(replayReceipt.expectedArtifactsIdentity.ino),
				);
				release.resolve();
				reconciliationResult = await reconciliation;
			} finally {
				release.resolve();
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
				reconciliationResult ??= await reconciliation;
			}

			expect(reconciliationResult).toMatchObject({
				kind: "error",
				code: "binding_invalid",
				message: "Managed write protocol setup failed.",
				cause: { classification: "binding_invalid" },
			});
			expect(await fs.readFile(source, "utf8")).toBe(successorTranscript);
			expect(await fs.readFile(path.join(artifacts, "successor.txt"), "utf8")).toBe("successor artifact payload");
			expect(await fs.readFile(retainedTranscript, "utf8")).toBe(staleTranscript);
			const successorSnapshot = new FileSessionStorage().readSnapshotSync(source);
			expect(Buffer.from(successorSnapshot.bytes).toString("utf8")).toContain("successor transcript payload");
			expect(successorSnapshot.stat.dev).toBe(physicalIdentity(source).dev);
			expect(successorSnapshot.stat.ino).toBe(physicalIdentity(source).ino);
			expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects an unauthorized transcript quarantine returned during reconciliation",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const source = path.join(legacyDirectory(sessionsRoot, cwd), "reconcile-transcript-authority.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
			const sourceTranscript = transcript("reconcile-transcript-authority", cwd, "transcript payload");
			await fs.writeFile(source, sourceTranscript);
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

			ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
				if (event.flow === "direct" && event.stage === "artifact-finalization") throw new Error("test_crash");
			};
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "error",
				message: "test_crash",
			});
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			const unexpectedTranscriptPath = path.join(path.dirname(source), ".gjc-delete-unexpected-transcript");
			await fs.writeFile(unexpectedTranscriptPath, "foreign transcript sentinel", { mode: 0o600 });
			let deleteCalls = 0;

			const originalDelete = FileSessionStorage.prototype.deleteSessionVerified;
			FileSessionStorage.prototype.deleteSessionVerified = async target => {
				deleteCalls++;
				return {
					kind: "cleanup_pending",
					phase: "transcript",
					error: new Error("unexpected transcript quarantine"),
					transcriptIdentity: target.transcriptIdentity,
					detachedTranscriptPath: unexpectedTranscriptPath,
				};
			};
			try {
				const restarted = resolveManagedScope({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot });
				if (restarted.kind !== "resolved") throw new Error(restarted.message);
				await expect(prepareManagedSessionScopeForWrite(restarted.scope)).resolves.toMatchObject({
					kind: "error",
					code: "durability_failed",
					// Since #4185 the operator-visible classification mirrors the
					// recognized error code instead of falling back to a false
					// `binding_invalid` corruption report (#4184).
					cause: { classification: "durability_failed" },
				});
			} finally {
				FileSessionStorage.prototype.deleteSessionVerified = originalDelete;
			}
			expect(deleteCalls).toBe(1);
			expect(await fs.readFile(unexpectedTranscriptPath, "utf8")).toBe("foreign transcript sentinel");
			expect(await fs.readFile(source, "utf8")).toBe(sourceTranscript);
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		},
	);
	it.skipIf(process.platform === "win32")(
		"revalidates retained artifact proof after the transcript cleanup seam",
		async () => {
			const { cwd, sessionsRoot, scope } = await fixture();
			const source = path.join(legacyDirectory(sessionsRoot, cwd), "retained-proof-race.jsonl");
			const artifacts = source.slice(0, -6);
			await fs.mkdir(artifacts, { recursive: true });
			await fs.writeFile(path.join(artifacts, "artifact.txt"), "authorized payload");
			const sourceTranscript = transcript("retained-proof-race", cwd, "authorized transcript");
			await fs.writeFile(source, sourceTranscript);
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
			const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
			let retainedArtifactsPath: string | undefined;
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
				if (event.flow !== "direct" || event.stage !== "transcript-after-artifacts-removed") return;
				const receiptName = (await fs.readdir(tombstones))
					.filter(name => name.includes(".cleanup-artifacts_removed-"))
					.sort()
					.at(-1);
				if (!receiptName) throw new Error("Missing artifacts-removed receipt");
				const receipt = JSON.parse(await fs.readFile(path.join(tombstones, receiptName), "utf8")) as {
					detachedArtifactsPath?: string;
					retainedArtifactsRoot?: { path?: string };
				};
				retainedArtifactsPath = receipt.retainedArtifactsRoot?.path;
				expect(retainedArtifactsPath).toBe(receipt.detachedArtifactsPath);
				if (!retainedArtifactsPath) throw new Error("Missing retained artifact proof path");
				await fs.writeFile(path.join(retainedArtifactsPath, "successor.bin"), "successor payload", { mode: 0o600 });
			};
			try {
				await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
					kind: "error",
					code: "durability_failed",
					message: "durability_failed",
				});
			} finally {
				ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			}
			expect(await fs.readFile(source, "utf8")).toBe(sourceTranscript);
			if (!retainedArtifactsPath) throw new Error("Missing retained artifact path");
			expect(await fs.readFile(path.join(retainedArtifactsPath, "successor.bin"), "utf8")).toBe("successor payload");
			expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		},
	);
	it("rejects a dangling replacement at retained artifact authority during fresh replay", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "phase-receipt-replacement.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("phase-receipt-replacement", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");

		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname === source) return { ok: false, code: "io_error" };
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, detachedPath);
			return { ok: true, detachedPath };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({ ok: false, code: "io_error" });
		try {
			await expect(deleteManagedSessionCandidate(scope, listed.owned[0])).resolves.toMatchObject({
				kind: "cleanup_pending",
				phase: "artifacts",
				tombstonePath: expect.stringContaining(".json"),
				message: "Exact cleanup remains pending because descriptor-bound final deletion is unavailable.",
			});
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}

		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const receiptName = (await fs.readdir(tombstones))
			.filter(name => name.includes(".cleanup-pending-"))
			.sort()
			.at(-1);
		if (!receiptName) throw new Error("Missing cleanup-pending receipt");
		const receiptPath = path.join(tombstones, receiptName);
		const receipt = await fs.readFile(receiptPath, "utf8");
		const pending = JSON.parse(receipt) as { detachedArtifactsPath?: unknown };
		if (typeof pending.detachedArtifactsPath !== "string")
			throw new Error("Missing retained artifact authority path");
		await safeRm(pending.detachedArtifactsPath, { recursive: true });
		const replacementTarget = path.join(path.dirname(source), "replacement-target-does-not-exist");
		await fs.symlink(replacementTarget, pending.detachedArtifactsPath);

		const nativeModulePath = path.resolve(import.meta.dir, "../../src/session/internal/managed-session-scope.ts");
		const readonlyModulePath = path.resolve(import.meta.dir, "../../src/sdk/session-readonly/scope.ts");
		const replayScript = `
			import { prepareManagedSessionScopeForWrite } from ${JSON.stringify(nativeModulePath)};
			import { resolveManagedScope } from ${JSON.stringify(readonlyModulePath)};
			const resolved = resolveManagedScope(${JSON.stringify({ cwd, agentDir: path.dirname(sessionsRoot), sessionsRoot })});
			const outcome = resolved.kind === "resolved"
				? await prepareManagedSessionScopeForWrite(resolved.scope)
				: resolved;
			console.log(JSON.stringify({ kind: outcome.kind, code: outcome.kind === "error" ? outcome.code : null }));
		`;
		const replay = Bun.spawn([process.execPath, "--eval", replayScript], {
			cwd: path.resolve(import.meta.dir, "../.."),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(replay.stdout).text(),
			new Response(replay.stderr).text(),
			replay.exited,
		]);
		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		expect(JSON.parse(stdout)).toEqual({ kind: "error", code: "binding_invalid" });
		expect(await fs.readFile(receiptPath, "utf8")).toBe(receipt);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
		const replacement = await fs.lstat(pending.detachedArtifactsPath);
		expect(replacement.isSymbolicLink()).toBe(true);
		expect(await fs.readlink(pending.detachedArtifactsPath)).toBe(replacementTarget);
	});
	it("binds artifact retirement publication to the newest cleanup attempt", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "retirement-attempt.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(artifacts, { recursive: true });
		await fs.writeFile(path.join(artifacts, "artifact.txt"), "payload");
		await fs.writeFile(source, transcript("retirement-attempt", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing candidate");
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (pathname !== artifacts) return exactUnlink(pathname, identity);
			if (!identity.directory || !identity.quarantineName) throw new Error("Missing artifact quarantine identity");
			const retainedRoot = path.join(path.dirname(pathname), identity.quarantineName);
			syncFs.renameSync(pathname, retainedRoot);
			return { ok: true, detachedPath: retainedRoot };
		});
		const remove = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation(pathname => {
			for (const name of syncFs.readdirSync(pathname))
				safeRmSync(path.join(pathname, name), { recursive: true, force: true });
			return { ok: false, code: "cleanup_pending", payloadDurable: true, detachedPath: pathname };
		});
		try {
			const result = await deleteManagedSessionCandidate(scope, listed.owned[0]);
			expect(result.kind).toBe("deleted");
			if (result.kind !== "deleted") throw new Error("unreachable");
			const tombstonesDir = path.dirname(result.tombstonePath);
			const tombstoneFiles = await fs.readdir(tombstonesDir).catch(() => [] as string[]);
			const artifactsRemoved = tombstoneFiles.find(name => name.includes("artifacts_removed"));
			expect(artifactsRemoved).toBeDefined();
			expect(artifactsRemoved).toMatch(/-3\./);
		} finally {
			remove.mockRestore();
			unlink.mockRestore();
		}
	});
});

describe("scrubbed write-protocol remnant reaping", () => {
	const remnantNames = [
		".gjc-exact-unlink-placeholder-100000d-cad4835",
		".gjc-exact-replace-destination-100000d-9f00001",
		".gjc-receipt-remove-100000d-c023948-100000d-c023947",
		".gjc-receipt-placeholder-remove-1-2-3-4-5-6",
		".gjc-replace-retry-100000d-c024971",
	];
	const aged = new Date(Date.now() - 60 * 60 * 1000);

	async function seedAgedRemnants(directory: string, names: readonly string[]): Promise<void> {
		for (const name of names) {
			const pathname = path.join(directory, name);
			await Bun.write(pathname, "", { mode: 0o600 });
			await fs.utimes(pathname, aged, aged);
		}
	}

	async function reap(asyncMode: boolean, directory: string) {
		return asyncMode
			? managedSessionStorage.reapScrubbedProtocolRemnants(directory)
			: managedSessionStorage.reapScrubbedProtocolRemnantsSync(directory);
	}

	for (const asyncMode of [false, true]) {
		const mode = asyncMode ? "async" : "sync";

		it(`${mode} reaping captures and reuses one fresh stable parent identity per invocation`, async () => {
			const { scope } = await fixture();
			await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
			const candidateNames = remnantNames.slice(0, 2);
			await seedAgedRemnants(scope.directoryPath, candidateNames);
			const firstParentIdentity = physicalIdentity(scope.directoryPath);
			let parentCaptures = 0;
			let restoreParentLstat = () => {};
			if (asyncMode) {
				const originalLstat = fs.lstat;
				const lstat = vi.spyOn(fs, "lstat").mockImplementation((async (file, options) => {
					if (file === scope.directoryPath) parentCaptures += 1;
					return originalLstat(file, options as never);
				}) as typeof fs.lstat);
				restoreParentLstat = () => lstat.mockRestore();
			} else {
				const originalLstat = syncFs.lstatSync;
				const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
					if (file === scope.directoryPath) parentCaptures += 1;
					return originalLstat(file, options as never);
				}) as typeof syncFs.lstatSync);
				restoreParentLstat = () => lstat.mockRestore();
			}
			const actualUnlink = native.exactUnlinkDirect;
			const observedParentIdentities: Array<{ dev: bigint | undefined; ino: bigint | undefined }> = [];
			const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, identity) => {
				observedParentIdentities.push({ dev: identity.parentDev, ino: identity.parentIno });
				return actualUnlink(pathname, identity);
			});
			try {
				expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 2, failures: 0 });
				expect(parentCaptures).toBe(1);
				expect(observedParentIdentities).toEqual(
					candidateNames.map(() => ({ dev: firstParentIdentity.dev, ino: firstParentIdentity.ino })),
				);
				const originalDirectory = `${scope.directoryPath}.original`;
				await fs.rename(scope.directoryPath, originalDirectory);
				await fs.mkdir(scope.directoryPath, { mode: 0o700 });
				await seedAgedRemnants(scope.directoryPath, candidateNames);
				const secondParentStat = syncFs.statSync(scope.directoryPath, { bigint: true });
				const secondParentIdentity = { dev: secondParentStat.dev, ino: secondParentStat.ino };
				expect(secondParentIdentity).not.toEqual(firstParentIdentity);

				expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 2, failures: 0 });
				expect(parentCaptures).toBe(2);
				expect(observedParentIdentities).toEqual([
					...candidateNames.map(() => ({ dev: firstParentIdentity.dev, ino: firstParentIdentity.ino })),
					...candidateNames.map(() => ({ dev: secondParentIdentity.dev, ino: secondParentIdentity.ino })),
				]);
				expect((await fs.readdir(scope.directoryPath)).filter(name => candidateNames.includes(name))).toEqual([]);
			} finally {
				restoreParentLstat();
				unlink.mockRestore();
			}
		});

		it(`${mode} reaping does not capture a parent when every candidate is protected`, async () => {
			const { scope } = await fixture();
			await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
			const young = path.join(scope.directoryPath, ".gjc-exact-unlink-placeholder-young");
			const evidence = path.join(scope.directoryPath, ".gjc-exact-unlink-placeholder-evidence");
			const unrelated = path.join(scope.directoryPath, "unrelated.jsonl");
			await fs.writeFile(young, "", { mode: 0o600 });
			await fs.writeFile(evidence, "retained evidence", { mode: 0o600 });
			await fs.utimes(evidence, aged, aged);
			await fs.writeFile(unrelated, "", { mode: 0o600 });
			await fs.utimes(unrelated, aged, aged);
			let parentCaptures = 0;
			let restoreParentLstat = () => {};
			if (asyncMode) {
				const originalLstat = fs.lstat;
				const lstat = vi.spyOn(fs, "lstat").mockImplementation((async (file, options) => {
					if (file === scope.directoryPath) parentCaptures += 1;
					return originalLstat(file, options as never);
				}) as typeof fs.lstat);
				restoreParentLstat = () => lstat.mockRestore();
			} else {
				const originalLstat = syncFs.lstatSync;
				const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
					if (file === scope.directoryPath) parentCaptures += 1;
					return originalLstat(file, options as never);
				}) as typeof syncFs.lstatSync);
				restoreParentLstat = () => lstat.mockRestore();
			}
			try {
				expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 0, failures: 0 });
				expect(parentCaptures).toBe(0);
				expect(await fs.readFile(evidence, "utf8")).toBe("retained evidence");
				await expect(fs.access(young)).resolves.toBeNull();
				await expect(fs.access(unrelated)).resolves.toBeNull();
			} finally {
				restoreParentLstat();
			}
		});

		for (const behavior of ["EACCES", "ENOENT", "invalid-type"] as const) {
			it(`${mode} reaping retries per-file after pre-capture ${behavior}`, async () => {
				const { scope } = await fixture();
				await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
				const candidateNames = remnantNames.slice(0, 2);
				await seedAgedRemnants(scope.directoryPath, candidateNames);
				const nonDirectory = path.join(scope.directoryPath, "not-a-directory");
				await fs.writeFile(nonDirectory, "protected", { mode: 0o600 });
				let parentAttempts = 0;
				let restoreParentLstat = () => {};
				if (asyncMode) {
					const originalLstat = fs.lstat;
					const lstat = vi.spyOn(fs, "lstat").mockImplementation((async (file, options) => {
						if (file === scope.directoryPath) {
							parentAttempts += 1;
							if (parentAttempts === 1 && behavior === "EACCES")
								throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
							if (parentAttempts === 1 && behavior === "ENOENT")
								throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
							if (parentAttempts === 1) return originalLstat(nonDirectory, options as never);
						}
						return originalLstat(file, options as never);
					}) as typeof fs.lstat);
					restoreParentLstat = () => lstat.mockRestore();
				} else {
					const originalLstat = syncFs.lstatSync;
					const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
						if (file === scope.directoryPath) {
							parentAttempts += 1;
							if (parentAttempts === 1 && behavior === "EACCES")
								throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
							if (parentAttempts === 1 && behavior === "ENOENT")
								throw Object.assign(new Error("injected ENOENT"), { code: "ENOENT" });
							if (parentAttempts === 1) return originalLstat(nonDirectory, options as never);
						}
						return originalLstat(file, options as never);
					}) as typeof syncFs.lstatSync);
					restoreParentLstat = () => lstat.mockRestore();
				}
				const actualUnlink = native.exactUnlinkDirect;
				const unlink = vi
					.spyOn(native, "exactUnlinkDirect")
					.mockImplementation((pathname, identity) => actualUnlink(pathname, identity));
				const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
				try {
					const expectedFailures = behavior === "ENOENT" ? 0 : 1;
					expect(await reap(asyncMode, scope.directoryPath)).toEqual({
						reaped: 1,
						failures: expectedFailures,
					});
					expect(parentAttempts).toBe(2);
					expect(unlink).toHaveBeenCalledTimes(1);
					expect(warning).toHaveBeenCalledTimes(expectedFailures);
					if (expectedFailures > 0)
						expect(warning).toHaveBeenCalledWith("Managed session remnant reaping completed with failures", {
							failureCount: expectedFailures,
							reapedCount: 1,
						});
					expect(
						(await fs.readdir(scope.directoryPath)).filter(name => candidateNames.includes(name)),
					).toHaveLength(1);
					expect(await fs.readFile(nonDirectory, "utf8")).toBe("protected");
				} finally {
					restoreParentLstat();
					unlink.mockRestore();
					warning.mockRestore();
				}
			});
		}

		it(`${mode} reaping pins the original parent across a real directory replacement`, async () => {
			const { scope } = await fixture();
			await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
			const candidateNames = remnantNames.slice(0, 2);
			await seedAgedRemnants(scope.directoryPath, candidateNames);
			const originalIdentities = new Map(
				candidateNames.map(name => [name, physicalIdentity(path.join(scope.directoryPath, name))]),
			);
			const movedOriginalDirectory = `${scope.directoryPath}.original`;
			const replacementDirectory = `${scope.directoryPath}.replacement`;
			await fs.mkdir(replacementDirectory, { mode: 0o700 });
			await seedAgedRemnants(replacementDirectory, candidateNames);
			const replacementIdentities = new Map(
				candidateNames.map(name => [name, physicalIdentity(path.join(replacementDirectory, name))]),
			);
			const nativeResults: native.NativeExactUnlinkResult[] = [];
			let replaced = false;
			const actualUnlink = native.exactUnlinkDirect;
			const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, identity) => {
				const result = actualUnlink(pathname, identity);
				nativeResults.push(result);
				if (result.ok && !replaced) {
					replaced = true;
					syncFs.renameSync(scope.directoryPath, movedOriginalDirectory);
					syncFs.renameSync(replacementDirectory, scope.directoryPath);
				}
				return result;
			});
			const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
			try {
				expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 1, failures: 1 });
				expect(warning).toHaveBeenCalledWith("Managed session remnant reaping completed with failures", {
					failureCount: 1,
					reapedCount: 1,
				});
				expect(replaced).toBe(true);
				expect(nativeResults).toHaveLength(2);
				expect(nativeResults[0]?.ok).toBe(true);
				expect(nativeResults[1]).toMatchObject({ ok: false, code: "parent_mismatch" });
				const removedName = candidateNames.find(
					name => !syncFs.existsSync(path.join(movedOriginalDirectory, name)),
				);
				expect(removedName).toBeDefined();
				const remainingName = candidateNames.find(name => name !== removedName)!;
				const originalRemainingPath = path.join(movedOriginalDirectory, remainingName);
				const replacementRemainingPath = path.join(scope.directoryPath, remainingName);
				const originalExpected = originalIdentities.get(remainingName);
				const replacementExpected = replacementIdentities.get(remainingName);
				if (!originalExpected || !replacementExpected) throw new Error("Missing replacement fixture identity");
				expect(physicalIdentity(originalRemainingPath)).toEqual(originalExpected);
				expect(physicalIdentity(replacementRemainingPath)).toEqual(replacementExpected);
				expect(physicalIdentity(replacementRemainingPath)).not.toEqual(physicalIdentity(originalRemainingPath));
				expect(await fs.readFile(originalRemainingPath)).toEqual(Buffer.alloc(0));
				expect(await fs.readFile(replacementRemainingPath)).toEqual(Buffer.alloc(0));
			} finally {
				unlink.mockRestore();
				warning.mockRestore();
			}
		});

		it(`${mode} reaping counts a real parent symlink substitution without unlinking`, async () => {
			const { scope } = await fixture();
			await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
			const name = remnantNames[0]!;
			const pathname = path.join(scope.directoryPath, name);
			await seedAgedRemnants(scope.directoryPath, [name]);
			const originalIdentity = physicalIdentity(pathname);
			const originalDirectory = `${scope.directoryPath}.original`;
			const symlinkTarget = path.join(path.dirname(scope.directoryPath), "symlink-target");
			await fs.mkdir(symlinkTarget, { mode: 0o700 });
			let moved = false;
			let nativeFailure: native.NativeExactUnlinkResult | undefined;
			const actualUnlink = native.exactUnlinkDirect;
			const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, identity) => {
				syncFs.renameSync(scope.directoryPath, originalDirectory);
				moved = true;
				syncFs.symlinkSync(symlinkTarget, scope.directoryPath, process.platform === "win32" ? "junction" : "dir");
				const result = actualUnlink(file, identity);
				nativeFailure = result;
				return result;
			});
			const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
			try {
				expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 0, failures: 1 });
				expect(warning).toHaveBeenCalledWith("Managed session remnant reaping completed with failures", {
					failureCount: 1,
					reapedCount: 0,
				});
				expect(nativeFailure).toMatchObject({ ok: false, code: "reparse_point" });
				expect(syncFs.lstatSync(scope.directoryPath).isSymbolicLink()).toBe(true);
				expect(physicalIdentity(path.join(originalDirectory, name))).toEqual(originalIdentity);
				expect(await fs.readFile(path.join(originalDirectory, name))).toEqual(Buffer.alloc(0));
			} finally {
				unlink.mockRestore();
				warning.mockRestore();
				if (moved) {
					if (
						syncFs.existsSync(scope.directoryPath) ||
						syncFs.lstatSync(scope.directoryPath, { throwIfNoEntry: false })
					)
						syncFs.unlinkSync(scope.directoryPath);
					syncFs.renameSync(originalDirectory, scope.directoryPath);
				}
			}
		});
		for (const code of ["EACCES", "ENOENT"] as const) {
			it(`${mode} reaping preserves post-failure diagnostic ${code} accounting`, async () => {
				const { scope } = await fixture();
				await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
				const name = remnantNames[0]!;
				await seedAgedRemnants(scope.directoryPath, [name]);
				const originalIdentity = physicalIdentity(path.join(scope.directoryPath, name));
				const originalDirectory = `${scope.directoryPath}.original`;
				const target = path.join(path.dirname(scope.directoryPath), "diagnostic-target");
				await fs.mkdir(target, { mode: 0o700 });
				let moved = false;
				let restoreLstat = () => {};
				if (asyncMode) {
					const actualLstat = fs.lstat;
					const observer = vi.spyOn(fs, "lstat").mockImplementation((async (file, options) => {
						if (file === scope.directoryPath && moved)
							throw Object.assign(new Error(`injected diagnostic ${code}`), { code });
						return actualLstat(file, options as never);
					}) as typeof fs.lstat);
					restoreLstat = () => observer.mockRestore();
				} else {
					const actualLstat = syncFs.lstatSync;
					const observer = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
						if (file === scope.directoryPath && moved)
							throw Object.assign(new Error(`injected diagnostic ${code}`), { code });
						return actualLstat(file, options as never);
					}) as typeof syncFs.lstatSync);
					restoreLstat = () => observer.mockRestore();
				}
				const actualUnlink = native.exactUnlinkDirect;
				const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, identity) => {
					syncFs.renameSync(scope.directoryPath, originalDirectory);
					syncFs.symlinkSync(target, scope.directoryPath, process.platform === "win32" ? "junction" : "dir");
					moved = true;
					return actualUnlink(file, identity);
				});
				const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
				try {
					const failures = code === "EACCES" ? 1 : 0;
					expect(await reap(asyncMode, scope.directoryPath)).toEqual({ reaped: 0, failures });
					expect(unlink).toHaveBeenCalledTimes(1);
					expect(warning).toHaveBeenCalledTimes(failures);
					expect(physicalIdentity(path.join(originalDirectory, name))).toEqual(originalIdentity);
					expect(await fs.readFile(path.join(originalDirectory, name))).toEqual(Buffer.alloc(0));
					expect(await fs.readdir(target)).toEqual([]);
				} finally {
					unlink.mockRestore();
					warning.mockRestore();
					restoreLstat();
					if (moved) {
						syncFs.unlinkSync(scope.directoryPath);
						syncFs.renameSync(originalDirectory, scope.directoryPath);
					}
				}
			});
		}
	}

	it("reaps only aged zero-length remnants and preserves evidence", async () => {
		const { scope } = await fixture();
		await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
		for (const name of remnantNames) {
			const pathname = path.join(scope.directoryPath, name);
			await fs.writeFile(pathname, "", { mode: 0o600 });
			await fs.utimes(pathname, aged, aged);
		}
		const fresh = path.join(scope.directoryPath, ".gjc-exact-unlink-placeholder-fresh");
		await fs.writeFile(fresh, "", { mode: 0o600 });
		const evidence = path.join(scope.directoryPath, ".gjc-receipt-remove-retained-evidence");
		await fs.writeFile(evidence, "retained receipt payload", { mode: 0o600 });
		await fs.utimes(evidence, aged, aged);
		const transcriptFile = path.join(scope.directoryPath, "unrelated.jsonl");
		await fs.writeFile(transcriptFile, "", { mode: 0o600 });
		await fs.utimes(transcriptFile, aged, aged);

		expect(managedSessionStorage.reapScrubbedProtocolRemnantsSync(scope.directoryPath)).toEqual({
			reaped: remnantNames.length,
			failures: 0,
		});

		const remaining = await fs.readdir(scope.directoryPath);
		expect(remaining.sort()).toEqual(
			[path.basename(fresh), path.basename(evidence), path.basename(transcriptFile)].sort(),
		);
	});

	it("removes aged remnants during managed scope preparation", async () => {
		const { scope } = await fixture();
		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		for (const name of remnantNames) {
			const pathname = path.join(scope.directoryPath, name);
			await fs.writeFile(pathname, "", { mode: 0o600 });
			await fs.utimes(pathname, aged, aged);
		}

		expect((await prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");

		const remaining = await fs.readdir(scope.directoryPath);
		for (const name of remnantNames) expect(remaining).not.toContain(name);
		expect(remaining).toContain(MANAGED_SESSION_BINDING_FILE);
	});

	it("reaps an over-limit poisoned scope before binding publication and preserves protected entries", async () => {
		const { scope } = await fixture();
		await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
		// Keep every over-limit entry real and aged without serializing 100,002 setup operations.
		for (let start = 0; start <= MANAGED_ARTIFACT_MAX_FILES; start += MANAGED_ARTIFACT_COPY_BATCH_SIZE) {
			const count = Math.min(MANAGED_ARTIFACT_COPY_BATCH_SIZE, MANAGED_ARTIFACT_MAX_FILES + 1 - start);
			await Promise.all(
				Array.from({ length: count }, async (_, offset) => {
					const pathname = path.join(scope.directoryPath, `.gjc-receipt-remove-poison-${start + offset}`);
					await Bun.write(pathname, "", { mode: 0o600, createPath: false });
					syncFs.utimesSync(pathname, aged, aged);
				}),
			);
		}
		expect(
			(await fs.readdir(scope.directoryPath)).filter(name => name.startsWith(".gjc-receipt-remove-poison-")),
		).toHaveLength(MANAGED_ARTIFACT_MAX_FILES + 1);
		const evidence = path.join(scope.directoryPath, ".gjc-receipt-remove-evidence");
		await fs.writeFile(evidence, "retained receipt payload", { mode: 0o600 });
		await fs.utimes(evidence, aged, aged);
		const young = path.join(scope.directoryPath, ".gjc-receipt-remove-young");
		await fs.writeFile(young, "", { mode: 0o600 });
		const unrelated = path.join(scope.directoryPath, "unrelated.jsonl");
		await fs.writeFile(unrelated, "", { mode: 0o600 });
		const hardlink = path.join(scope.directoryPath, ".gjc-receipt-remove-hardlink");
		const hardlinkAlias = path.join(scope.directoryPath, "hardlink-alias");
		await fs.writeFile(hardlink, "", { mode: 0o600 });
		await fs.link(hardlink, hardlinkAlias);
		await fs.utimes(hardlink, aged, aged);
		const symlink = path.join(scope.directoryPath, ".gjc-receipt-remove-symlink");
		if (process.platform !== "win32") await fs.symlink(unrelated, symlink);

		expect(prepareManagedSessionScopeForWriteSync(scope)).toMatchObject({ kind: "resolved" });
		expect(
			(await fs.readdir(scope.directoryPath)).filter(name => name.startsWith(".gjc-receipt-remove-poison-")),
		).toHaveLength(0);

		expect(await fs.readFile(evidence, "utf8")).toBe("retained receipt payload");
		await expect(fs.access(young)).resolves.toBeNull();
		await expect(fs.access(unrelated)).resolves.toBeNull();
		await expect(fs.access(hardlink)).resolves.toBeNull();
		await expect(fs.access(hardlinkAlias)).resolves.toBeNull();
		if (process.platform !== "win32") expect((await fs.lstat(symlink)).isSymbolicLink()).toBe(true);
		expect(await fs.readFile(path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE), "utf8")).toContain(
			'"layoutVersion":2',
		);
	}, 20_000);

	it("counts and logs an lstat failure without aborting remnant reaping", async () => {
		const { scope } = await fixture();
		await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
		const pathname = path.join(scope.directoryPath, remnantNames[0]!);
		await fs.writeFile(pathname, "", { mode: 0o600 });
		await fs.utimes(pathname, aged, aged);
		const lstatSync = syncFs.lstatSync;
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((file, options) => {
			if (file === pathname) throw Object.assign(new Error("injected lstat failure"), { code: "EACCES" });
			return lstatSync(file, options as never);
		}) as typeof syncFs.lstatSync);
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			expect(managedSessionStorage.reapScrubbedProtocolRemnantsSync(scope.directoryPath)).toEqual({
				reaped: 0,
				failures: 1,
			});
			expect(warning).toHaveBeenCalledTimes(1);
			expect(warning).toHaveBeenCalledWith("Managed session remnant reaping completed with failures", {
				failureCount: 1,
				reapedCount: 0,
			});
		} finally {
			warning.mockRestore();
			lstat.mockRestore();
		}
		expect(await fs.readFile(pathname, "utf8")).toBe("");
	});

	it("counts and logs an unlink failure without aborting remnant reaping", async () => {
		const { scope } = await fixture();
		await fs.mkdir(scope.directoryPath, { recursive: true, mode: 0o700 });
		const pathname = path.join(scope.directoryPath, remnantNames[0]!);
		await fs.writeFile(pathname, "", { mode: 0o600 });
		await fs.utimes(pathname, aged, aged);
		const exactUnlinkDirect = native.exactUnlinkDirect;
		const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((file, identity) => {
			if (file === pathname) throw Object.assign(new Error("injected unlink failure"), { code: "EACCES" });
			return exactUnlinkDirect(file, identity);
		});
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			expect(managedSessionStorage.reapScrubbedProtocolRemnantsSync(scope.directoryPath)).toEqual({
				reaped: 0,
				failures: 1,
			});
			expect(warning).toHaveBeenCalledTimes(1);
			expect(warning).toHaveBeenCalledWith("Managed session remnant reaping completed with failures", {
				failureCount: 1,
				reapedCount: 0,
			});
		} finally {
			warning.mockRestore();
			unlink.mockRestore();
		}
		expect(await fs.readFile(pathname, "utf8")).toBe("");
	});

	it("tolerates a missing scope directory", () => {
		expect(
			managedSessionStorage.reapScrubbedProtocolRemnantsSync(path.join(os.tmpdir(), "gjc-reap-missing-none")),
		).toEqual({
			reaped: 0,
			failures: 0,
		});
	});
});
