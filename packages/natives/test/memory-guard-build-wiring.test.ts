import { describe, expect, it } from "bun:test";
import { assertRequiredSymbols, missingRequiredFunctions } from "../scripts/embed-guard";
import { missingRequiredAddonExports } from "../scripts/embed-native";

const publication = {
	__piNativesPublishOutcomeV3: () => undefined,
	publishLinkedFileNoReplace: () => undefined,
	publishLinkedFileNoReplaceAsync: () => undefined,
	exactUnlinkRetained: () => undefined,
	windowsPayloadAbsentExpected: () => false,
	retireTranscript: () => undefined,
	recoverTranscriptRetirements: () => undefined,
	createPinnedLockFile: () => undefined,
	RecoveryFsRoot: class {
		renameManagedFileNoReplaceAsync() {
			return Promise.resolve();
		}
	},
};

describe("memory-guard native build wiring", () => {
	it("requires V3, both linked publishers and an instance-level async move independently", () => {
		const addon = {
			...publication,
			nativeBuildInfo: () => ({}),
			probeWindowsJobMemory: () => ({}),
			currentExecutablePath: () => ({}),
			readOwnerOnlyFile: () => ({}),
			__piNativesConfinedFsV1: () => ({}),
		};
		expect(missingRequiredAddonExports(addon)).toEqual([]);
		for (const name of [
			"__piNativesPublishOutcomeV3",
			"publishLinkedFileNoReplace",
			"publishLinkedFileNoReplaceAsync",
		]) {
			expect(missingRequiredAddonExports({ ...addon, [name]: undefined })).toEqual([name]);
		}
		expect(missingRequiredAddonExports({ ...addon, RecoveryFsRoot: undefined })).toEqual([
			"RecoveryFsRoot.prototype.renameManagedFileNoReplaceAsync",
		]);
		const StaticOnly = Object.assign(class {}, { renameManagedFileNoReplaceAsync: () => Promise.resolve() });
		expect(missingRequiredAddonExports({ ...addon, RecoveryFsRoot: StaticOnly })).toEqual([
			"RecoveryFsRoot.prototype.renameManagedFileNoReplaceAsync",
		]);
	});
	it("rejects generated bindings that omit the Windows memory probe", () => {
		expect(() =>
			assertRequiredSymbols("export function nativeBuildInfo(): unknown;", [
				"nativeBuildInfo",
				"probeWindowsJobMemory",
			]),
		).toThrow("probeWindowsJobMemory");
	});

	it("rejects native addons that omit the Windows memory probe", () => {
		expect(
			missingRequiredFunctions({ nativeBuildInfo: () => ({}) }, ["nativeBuildInfo", "probeWindowsJobMemory"]),
		).toEqual(["probeWindowsJobMemory"]);
		expect(
			missingRequiredFunctions({ nativeBuildInfo: () => ({}), probeWindowsJobMemory: () => ({}) }, [
				"nativeBuildInfo",
				"probeWindowsJobMemory",
			]),
		).toEqual([]);
	});

	it("requires executable identity in embedded and generated native bindings", () => {
		expect(
			missingRequiredAddonExports({
				nativeBuildInfo: () => ({}),
				probeWindowsJobMemory: () => ({}),
				readOwnerOnlyFile: () => ({}),
				__piNativesConfinedFsV1: () => ({}),
				...publication,
			}),
		).toEqual(["currentExecutablePath"]);
		expect(() =>
			assertRequiredSymbols("export function probeWindowsJobMemory(): unknown;", ["currentExecutablePath"]),
		).toThrow("currentExecutablePath");
	});

	it("requires the owner-only reader in embedded native addons", () => {
		expect(
			missingRequiredAddonExports({
				nativeBuildInfo: () => ({}),
				probeWindowsJobMemory: () => ({}),
				currentExecutablePath: () => ({}),
			}),
		).toEqual([
			"readOwnerOnlyFile",
			"__piNativesConfinedFsV1",
			"__piNativesPublishOutcomeV3",
			"publishLinkedFileNoReplace",
			"publishLinkedFileNoReplaceAsync",
			"exactUnlinkRetained",
			"windowsPayloadAbsentExpected",
			"retireTranscript",
			"recoverTranscriptRetirements",
			"createPinnedLockFile",
			"RecoveryFsRoot.prototype.renameManagedFileNoReplaceAsync",
		]);
	});

	it("requires the confined filesystem sentinel in embedded native addons", () => {
		expect(
			missingRequiredAddonExports({
				nativeBuildInfo: () => ({}),
				probeWindowsJobMemory: () => ({}),
				currentExecutablePath: () => ({}),
				readOwnerOnlyFile: () => ({}),
				...publication,
			}),
		).toEqual(["__piNativesConfinedFsV1"]);
	});
});
