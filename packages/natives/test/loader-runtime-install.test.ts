import { describe, expect, it } from "bun:test";
import { loadNative, validateLoadedBindings } from "../native/loader-state.js";

describe("native runtime installation", () => {
	it("installs the runtime once after the candidate passes validation", () => {
		const events: string[] = [];
		const bindings = loadNative({
			context: {
				isCompiledBinary: false,
				platformTag: "darwin-arm64",
				packageVersion: "test",
				candidates: ["candidate.node"],
			},
			extractEmbeddedAddons: () => [],
			stageNodeModulesAddon: () => [],
			requireCandidate: candidate => {
				events.push(`dlopen:${candidate}`);
				return {
					__gjcInstallTokioRuntime: () => events.push("runtime"),
				};
			},
			validateCandidate: () => events.push("validate"),
		});

		expect(events).toEqual(["dlopen:candidate.node", "validate", "runtime"]);
		expect(typeof bindings.__gjcInstallTokioRuntime).toBe("function");
	});

	it("never installs the runtime for a rejected candidate before falling back", () => {
		const events: string[] = [];
		const bindings = loadNative({
			context: {
				isCompiledBinary: false,
				platformTag: "win32-x64",
				packageVersion: "test",
				candidates: ["stale.node", "current.node"],
			},
			extractEmbeddedAddons: () => [],
			stageNodeModulesAddon: () => [],
			requireCandidate: candidate => {
				events.push(`dlopen:${candidate}`);
				return {
					__gjcInstallTokioRuntime: () => events.push(`runtime:${candidate}`),
				};
			},
			validateCandidate: (_candidateBindings, candidate) => {
				events.push(`validate:${candidate}`);
				if (candidate === "stale.node") throw new Error("stale version sentinel");
			},
		});

		expect(events).toEqual([
			"dlopen:stale.node",
			"validate:stale.node",
			"dlopen:current.node",
			"validate:current.node",
			"runtime:current.node",
		]);
		expect(typeof bindings.__gjcInstallTokioRuntime).toBe("function");
	});

	it("refuses same-version renames without terminal identity receipts before publication", () => {
		const bindings = {
			__piNativesVCurrent: () => undefined,
			__piNativesPublishOutcomeV2: () => undefined,
			__gjcInstallTokioRuntime: () => undefined,
			renameNoReplacePath: () => ({ ok: true }),
		};
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				bindings,
				"stale-receipts.node",
			),
		).toThrow("__piNativesPublishOutcomeV3");
	});

	it("rejects same-version bindings without the retained exact-unlink capability", () => {
		const currentBindings = {
			__piNativesVCurrent: () => undefined,
			__gjcInstallTokioRuntime: () => undefined,
			__piNativesPublishOutcomeV3: () => undefined,
			renameNoReplacePath: () => undefined,
			probeWindowsJobMemory: () => undefined,
			currentExecutablePath: () => undefined,
			readOwnerOnlyFile: () => undefined,
			pruneFileLock: async () => ({ status: "removed" }),
			__piNativesTwoPassPruneV1: () => undefined,
			__piNativesConfinedFsV1: () => undefined,
			publishLinkedFileNoReplace: () => undefined,
			publishLinkedFileNoReplaceAsync: () => undefined,
			RecoveryFsRoot: class {
				renameManagedFileNoReplaceAsync() {
					return Promise.resolve();
				}
			},
			exactUnlinkRetained: () => undefined,
			windowsPayloadAbsentExpected: () => false,
			retireTranscript: () => undefined,
			recoverTranscriptRetirements: () => undefined,
			createPinnedLockFile: () => undefined,
		};
		const { exactUnlinkRetained: _exactUnlinkRetained, ...stale } = currentBindings;
		const { windowsPayloadAbsentExpected: _windowsPayloadAbsentExpected, ...stalePayloadAbsence } = currentBindings;
		const { createPinnedLockFile: _createPinnedLockFile, ...stalePinnedLock } = currentBindings;

		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				stale,
				"stale-same-version.node",
			),
		).toThrow("exactUnlinkRetained");
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				{ ...stalePayloadAbsence, windowsPayloadAbsent: () => false },
				"stale-payload-absence.node",
			),
		).toThrow("windowsPayloadAbsentExpected");
		const { retireTranscript: _retireTranscript, ...staleRetirement } = currentBindings;
		const { recoverTranscriptRetirements: _recoverTranscriptRetirements, ...staleRecovery } = currentBindings;
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				staleRetirement,
				"stale-retire-transcript.node",
			),
		).toThrow("retireTranscript");
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				staleRecovery,
				"stale-recover-transcript.node",
			),
		).toThrow("recoverTranscriptRetirements");
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				stalePinnedLock,
				"stale-pinned-lock.node",
			),
		).toThrow("createPinnedLockFile");
		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				currentBindings,
				"current.node",
			),
		).not.toThrow();
	});

	it("rejects otherwise-current bindings without the runtime installer", () => {
		const bindings = {
			__piNativesVCurrent: () => undefined,
			__piNativesPublishOutcomeV3: () => undefined,
			__piNativesConfinedFsV1: () => undefined,
			renameNoReplacePath: () => undefined,
			probeWindowsJobMemory: () => undefined,
			currentExecutablePath: () => undefined,
		};

		expect(() =>
			validateLoadedBindings(
				{ versionSentinelExport: "__piNativesVCurrent", packageVersion: "current" },
				bindings,
				"cached-addon.node",
			),
		).toThrow("__gjcInstallTokioRuntime");
	});
});
