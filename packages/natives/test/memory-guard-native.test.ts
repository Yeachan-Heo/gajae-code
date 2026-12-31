import { describe, expect, it } from "bun:test";
import { loadNative, validateLoadedBindings } from "../native/loader-state.js";

type ProbeResult = Record<string, unknown> & { kind: string; platform?: unknown };

function expectTaggedProbeResult(result: unknown): void {
	expect(result).toBeTruthy();
	expect(typeof result).toBe("object");
	const tagged = result as ProbeResult;
	expect(typeof tagged.kind).toBe("string");
	expect(typeof tagged.platform).toBe("string");
	switch (tagged.kind) {
		case "unsupported_platform":
			break;
		case "not_in_job":
			expect(tagged.isInJob).toBe(false);
			break;
		case "api_error":
			expect(typeof tagged.call).toBe("string");
			expect(typeof tagged.code).toBe("string");
			break;
		case "job_snapshot":
			expect(tagged.isInJob).toBe(true);
			for (const key of [
				"jobMemoryUsedBytes",
				"peakJobMemoryUsedBytes",
				"processPrivateUsageBytes",
				"processWorkingSetBytes",
				"peakProcessWorkingSetBytes",
			] as const) {
				expect(typeof tagged[key]).toBe("string");
			}
			for (const key of ["jobMemoryLimitBytes", "processMemoryLimitBytes"] as const) {
				expect(tagged[key] === undefined || tagged[key] === null || typeof tagged[key] === "string").toBe(true);
			}
			break;
		default:
			throw new Error(`Unexpected probe kind: ${tagged.kind}`);
	}
}

describe("probeWindowsJobMemory", () => {
	it("loads through the native loader and returns a tagged result", () => {
		const probe = loadNative().probeWindowsJobMemory;
		expect(typeof probe).toBe("function");
		expectTaggedProbeResult((probe as () => unknown)());
	});

	it("rejects stale same-version bindings without the memory probe capability", () => {
		const bindings = {
			__piNativesVCurrent: () => undefined,
			__gjcInstallTokioRuntime: () => undefined,
			__piNativesPublishOutcomeV3: () => undefined,
			renameNoReplacePath: () => undefined,
		};
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				bindings,
				"cached-addon.node",
			),
		).toThrow("probeWindowsJobMemory");
	});

	it("rejects stale same-version bindings without executable identity capability", () => {
		const bindings = {
			__piNativesVCurrent: () => undefined,
			__gjcInstallTokioRuntime: () => undefined,
			__piNativesPublishOutcomeV3: () => undefined,
			renameNoReplacePath: () => undefined,
			probeWindowsJobMemory: () => undefined,
		};
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				bindings,
				"cached-addon.node",
			),
		).toThrow("currentExecutablePath");
	});

	it("rejects stale same-version bindings without required read, prune or publication capabilities", () => {
		const bindings = {
			__piNativesVCurrent: () => undefined,
			__gjcInstallTokioRuntime: () => undefined,
			__piNativesPublishOutcomeV3: () => undefined,
			renameNoReplacePath: () => undefined,
			probeWindowsJobMemory: () => undefined,
			currentExecutablePath: () => undefined,
		};
		const validate = (candidate: Record<string, unknown>) =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				candidate,
				"cached-addon.node",
			);
		expect(() => validate(bindings)).toThrow("readOwnerOnlyFile");
		const stale = {
			...bindings,
			readOwnerOnlyFile: () => undefined,
			pruneFileLock: async () => ({ status: "removed" }),
		};
		expect(() => validate(stale)).toThrow("two-pass");
		expect(() => validate({ ...stale, FileLockPruneStatus: { Marked: "marked" } })).toThrow("two-pass");
		const twoPass = { ...stale, __piNativesTwoPassPruneV1: () => undefined };
		expect(() => validate({ ...twoPass, pruneFileLock: undefined })).toThrow("two-pass");
		expect(() => validate(twoPass)).toThrow("confined filesystem");
		const current = { ...twoPass, __piNativesConfinedFsV1: () => undefined };
		expect(() => validate(current)).toThrow("`publishLinkedFileNoReplace`");
		const linked = {
			...current,
			publishLinkedFileNoReplace: () => undefined,
			publishLinkedFileNoReplaceAsync: () => Promise.resolve(),
		};
		expect(() => validate(linked)).toThrow("RecoveryFsRoot.prototype.renameManagedFileNoReplaceAsync");
		const StaticOnly = Object.assign(class {}, { renameManagedFileNoReplaceAsync: () => Promise.resolve() });
		expect(() => validate({ ...linked, RecoveryFsRoot: StaticOnly })).toThrow("renameManagedFileNoReplaceAsync");
		class RecoveryFsRoot {
			renameManagedFileNoReplaceAsync() {
				return Promise.resolve();
			}
		}
		expect(() => validate({ ...linked, RecoveryFsRoot })).toThrow("exactUnlinkRetained");
		expect(() => validate({ ...linked, RecoveryFsRoot, exactUnlinkRetained: () => undefined })).toThrow(
			"windowsPayloadAbsentExpected",
		);
		const retained = {
			...linked,
			RecoveryFsRoot,
			exactUnlinkRetained: () => undefined,
			windowsPayloadAbsentExpected: () => false,
		};
		expect(() => validate(retained)).toThrow("retireTranscript");
		const retirement = { ...retained, retireTranscript: () => undefined };
		expect(() => validate(retirement)).toThrow("recoverTranscriptRetirements");
		const recovered = { ...retirement, recoverTranscriptRetirements: () => undefined };
		expect(() => validate(recovered)).toThrow("createPinnedLockFile");
		const complete = { ...recovered, createPinnedLockFile: () => undefined };
		validate(complete);
		// The sync name is a prefix of the async name. Require the exact missing export.
		for (const name of ["publishLinkedFileNoReplace", "publishLinkedFileNoReplaceAsync"]) {
			expect(() => validate({ ...complete, [name]: undefined })).toThrow(`\`${name}\``);
		}
	});
});
