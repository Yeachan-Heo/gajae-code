import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type NativeNoReplaceResult, renameDirectoryNoReplacePathAsync } from "@gajae-code/natives";
import { acquireFileLock, FileLockTestHooks } from "../src/config/file-lock";

const tempDirs: string[] = [];
const primaryPrimitive =
	process.platform === "linux"
		? "renameat2_noreplace"
		: process.platform === "darwin"
			? "renameatx_np_excl"
			: process.platform === "win32"
				? "windows_rename_noreplace"
				: undefined;

function sharingViolationPublication(): NativeNoReplaceResult {
	return {
		ok: false,
		code: "sharing_violation",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "sharing_violation",
		primitive: "windows_rename_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
}

function successfulPublication(primitive: NonNullable<NativeNoReplaceResult["primitive"]>): NativeNoReplaceResult {
	return {
		ok: true,
		mutationState: "committed",
		durabilityState: "not_attempted",
		reason: "none",
		primitive,
		phase: "complete",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	FileLockTestHooks.nativePublicationBindings = undefined;
	FileLockTestHooks.cleanupPendingStaging = undefined;
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("lock key stays stable while realpath of the lock entry answers a release transition name", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-lock-key-transitional-"));
	tempDirs.push(root);
	const file = path.join(root, "state.json");
	const lock = `${file}.lock`;

	let cleanupCalls = 0;
	FileLockTestHooks.nativePublicationBindings = () => ({
		renameNoReplacePathAsync: async () => sharingViolationPublication(),
		renameDirectoryNoReplacePathAsync,
	});
	FileLockTestHooks.cleanupPendingStaging = async () => {
		cleanupCalls++;
		throw Object.assign(new Error("staging cleanup denied"), { code: "EACCES" });
	};

	await expect(acquireFileLock(file, { retries: 1, retryDelayMs: 1 })).rejects.toMatchObject({
		name: "FileLockStagingCleanupError",
	});
	const pendingAfterFailure = (await fs.readdir(root)).filter(name => name.includes(".pending."));
	expect(pendingAfterFailure).toHaveLength(1);
	const cleanupCallsBeforeRetry = cleanupCalls;

	FileLockTestHooks.cleanupPendingStaging = async stagingPath => {
		cleanupCalls++;
		await fs.rm(stagingPath, { recursive: true, force: true });
	};
	FileLockTestHooks.nativePublicationBindings = () => ({
		renameNoReplacePathAsync: async (source, destination) => {
			await fs.rename(source, destination);
			return successfulPublication(primaryPrimitive ?? "windows_rename_noreplace");
		},
		renameDirectoryNoReplacePathAsync,
	});

	// While another holder releases the lock, the entry can be renamed under the
	// caller and realpath can answer that transitional `.removing` name. The key
	// must still come from the resolved parent and basename so acquisition finds
	// the retained staging cleanup and release agrees with acquisition.
	const originalRealpath = fs.realpath;
	let entryRealpathCalls = 0;
	vi.spyOn(fs, "realpath").mockImplementation((async target => {
		if (String(target) === lock) {
			entryRealpathCalls++;
			return `${lock}.removing.${entryRealpathCalls}`;
		}
		return originalRealpath(target);
	}) as typeof fs.realpath);

	const release = await acquireFileLock(file, { retries: 1, retryDelayMs: 1 });
	expect(entryRealpathCalls).toBe(0);
	expect(cleanupCalls).toBe(cleanupCallsBeforeRetry + 1);
	expect((await fs.readdir(root)).filter(name => name.includes(".pending."))).toHaveLength(0);

	await release();
	expect(await fs.readdir(root)).toEqual([]);
});
