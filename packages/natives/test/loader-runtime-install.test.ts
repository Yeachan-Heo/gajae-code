import { describe, expect, it } from "bun:test";
import { loadNative, validateLoadedBindings } from "../native/loader-state.js";

describe("native runtime installation", () => {
	it("installs the runtime once immediately after addon loading and before validation", () => {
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

		expect(events).toEqual(["dlopen:candidate.node", "runtime", "validate"]);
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
		};
		const { exactUnlinkRetained: _exactUnlinkRetained, ...stale } = currentBindings;
		const { windowsPayloadAbsentExpected: _windowsPayloadAbsentExpected, ...stalePayloadAbsence } = currentBindings;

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
