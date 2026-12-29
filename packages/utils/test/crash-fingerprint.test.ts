import { describe, expect, it } from "bun:test";
import {
	CRASH_FINGERPRINT_VERSION,
	computeCrashFingerprint,
	computeCrashFingerprintV1,
	computeCrashFingerprintV2,
	computeCrashFingerprintV3,
	computeCrashFingerprintV4,
	computeCrashFingerprintV5,
	computeHandledErrorFingerprint,
	computeHandledErrorFingerprintV2,
	computeHandledErrorFingerprintV3,
	computeHandledErrorFingerprintV4,
	computeHandledErrorFingerprintV5,
	formatCrashRecordMarker,
	NO_APP_FRAME,
	normalizeCrashFrames,
	normalizeCrashMessage,
	parseCrashRecordMarker,
} from "../src/crash-fingerprint";

const OPTIONS = { installRoot: "/opt/gjc", homeDir: "/home/alice" };

function fingerprint(input: { name: string; message: string; stack: string }): string {
	return computeCrashFingerprint(input, OPTIONS).fingerprint;
}

describe("normalizeCrashMessage", () => {
	it("versions changed normalization while retaining the base v2 identity", () => {
		const input = { name: "Error", message: "token:\n  base-first-canary\n  base-second-canary", stack: "" };
		const historical = computeCrashFingerprintV2(input);
		expect(historical.fingerprint).toBe("97ad19b3ab35bf4219043f8e229f99a7");
		expect(historical.version).toBe(2);
		expect(historical.messageClass).not.toContain("base-second-canary");
		const current = computeCrashFingerprint(input);
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).not.toBe(historical.fingerprint);
	});

	it("keeps the frozen v3 normalizer for base multiline equals crash identities", () => {
		const input = { name: "Error", message: 'password="«redacted»\ncontinuation-secret', stack: "" };
		const historical = computeCrashFingerprintV3(input, OPTIONS);
		const current = computeCrashFingerprint(input, OPTIONS);
		expect(historical.version).toBe(3);
		expect(historical.fingerprint).toBe("20a425c9f49be2245e39b3aa95ea0ce5");
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).not.toBe(historical.fingerprint);
	});

	it("versions multiline credential normalization while retaining the frozen v3 fatal identity", () => {
		const input = {
			name: "Error",
			message: 'password="first\nsecond"x\ntrace: safe',
			stack: "Error: boom\n    at fn (/opt/gjc/packages/utils/src/x.ts:1:1)",
		};
		const historical = computeCrashFingerprintV3(input, OPTIONS);
		expect(historical.fingerprint).toBe("954bdbd7ef84c55bd12c116c09093c34");
		expect(historical.version).toBe(3);
		// Displayed fields use current redaction even when verifying a v3 identity.
		expect(historical.messageClass).toBe('password="«redacted» «redacted» «redacted»');
		expect(historical.messageClass).not.toContain("trace: safe");
		const current = computeCrashFingerprint(input, OPTIONS);
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).not.toBe(historical.fingerprint);
	});

	it("records v3 and current handled-error versions without splitting message-indifferent identity", () => {
		const input = {
			name: "Error",
			message: 'password="first\nsecond"x\ntrace: safe',
			stack: "Error: boom\n    at fn (/opt/gjc/packages/utils/src/x.ts:1:1)",
		};
		const historical = computeHandledErrorFingerprintV3(input, OPTIONS);
		expect(historical.fingerprint).toBe("ba292f7d34cda131dc28f566f4262e53");
		expect(historical.version).toBe(3);
		expect(historical.messageClass).not.toContain("trace: safe");
		const current = computeHandledErrorFingerprint(input, OPTIONS);
		expect(current.fingerprint).toBe(historical.fingerprint);
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
	});

	it("keeps unaffected fatal and handled identities across v2, v3, v4, v5 and v6", () => {
		const input = { name: "Error", message: "connection refused", stack: "" };
		const fatal = [
			computeCrashFingerprintV2(input, OPTIONS),
			computeCrashFingerprintV3(input, OPTIONS),
			computeCrashFingerprintV4(input, OPTIONS),
			computeCrashFingerprintV5(input, OPTIONS),
			computeCrashFingerprint(input, OPTIONS),
		];
		expect(fatal.map(result => result.fingerprint)).toEqual([
			"cb74bb9fb80e37acf5d1e81d52f1052f",
			"cb74bb9fb80e37acf5d1e81d52f1052f",
			"cb74bb9fb80e37acf5d1e81d52f1052f",
			"cb74bb9fb80e37acf5d1e81d52f1052f",
			"cb74bb9fb80e37acf5d1e81d52f1052f",
		]);
		expect(fatal.map(result => result.version)).toEqual([2, 3, 4, 5, CRASH_FINGERPRINT_VERSION]);
		const handled = [
			computeHandledErrorFingerprintV2(input, OPTIONS),
			computeHandledErrorFingerprintV3(input, OPTIONS),
			computeHandledErrorFingerprintV4(input, OPTIONS),
			computeHandledErrorFingerprintV5(input, OPTIONS),
			computeHandledErrorFingerprint(input, OPTIONS),
		];
		expect(handled.map(result => result.fingerprint)).toEqual([
			"5b7085bc8b247a726f7a61d2a6d1bbcc",
			"5b7085bc8b247a726f7a61d2a6d1bbcc",
			"5b7085bc8b247a726f7a61d2a6d1bbcc",
			"5b7085bc8b247a726f7a61d2a6d1bbcc",
			"5b7085bc8b247a726f7a61d2a6d1bbcc",
		]);
		expect(handled.map(result => result.version)).toEqual([2, 3, 4, 5, CRASH_FINGERPRINT_VERSION]);
	});

	it("keeps the frozen v5 normalizer for apostrophe-container crash identities", () => {
		const message = "password:\n  [\n    O'Brien\n  ]\nError: can't load usefulDiagnostic\n    at main (app.ts:2:3)";
		const input = { name: "Error", message, stack: "" };
		const historical = computeCrashFingerprintV5(input, OPTIONS);
		expect(historical.version).toBe(5);
		expect(historical.fingerprint).toBe("7b7ceee3fbb20962ae91a75aabb21d8e");
		const current = computeCrashFingerprint(input, OPTIONS);
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).toBe("6dc0c3d4cb94b08ed36d5f4316173969");
		const handled = computeHandledErrorFingerprintV5(input, OPTIONS);
		expect(handled.version).toBe(5);
		expect(computeHandledErrorFingerprint(input, OPTIONS).version).toBe(CRASH_FINGERPRINT_VERSION);
	});

	it("collapses absolute paths, home prefixes and high-entropy ids", () => {
		const normalized = normalizeCrashMessage(
			"ENOSPC writing /var/lib/gjc/state.db for 550e8400-e29b-41d4-a716-446655440000 (pid 2557873, sha deadbeefcafe)",
			OPTIONS,
		);
		expect(normalized).toBe("ENOSPC writing <path> for <uuid> (pid <num>, sha <hex>)");
	});

	it("maps a home-rooted path to <home> and a foreign path to <path>", () => {
		expect(normalizeCrashMessage("read /home/alice/.gjc/agent/x.log", OPTIONS)).toBe("read <home>");
		expect(normalizeCrashMessage("read /home/bob/.gjc/agent/x.log", OPTIONS)).toBe("read <path>");
	});

	it("preserves semantically meaningful codes so 404 and 500 stay distinct classes", () => {
		expect(normalizeCrashMessage("request failed with status 404", OPTIONS)).toBe("request failed with status 404");
		expect(fingerprint({ name: "Error", message: "request failed with status 404", stack: "" })).not.toBe(
			fingerprint({ name: "Error", message: "request failed with status 500", stack: "" }),
		);
	});

	it("routes credential shapes through the redactor's markers", () => {
		expect(normalizeCrashMessage("auth failed: Bearer abcdefgh12345678", OPTIONS)).toBe(
			"auth failed: «redacted-auth»",
		);
	});
});

describe("normalizeCrashFrames", () => {
	const sourceStack = [
		"Error: shared topic authority unavailable",
		"    at resolveTopic (/opt/gjc/packages/coding-agent/src/sdk/bus/topics.ts:412:19)",
		"    at async publish (/opt/gjc/packages/coding-agent/src/sdk/bus/publish.ts:88:5)",
		"    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
	].join("\n");

	it("drops line/column numbers and node internals", () => {
		expect(normalizeCrashFrames(sourceStack, OPTIONS)).toEqual([
			"packages/coding-agent/src/sdk/bus/topics.ts#resolveTopic",
			"packages/coding-agent/src/sdk/bus/publish.ts#publish",
		]);
	});

	it("treats compiled-binary and Windows stacks as the same frames as the source stack", () => {
		const bunfs = sourceStack.replace(/\/opt\/gjc\//g, "/$bunfs/root/");
		const windows = [
			"Error: shared topic authority unavailable",
			"    at resolveTopic (C:\\gjc\\packages\\coding-agent\\src\\sdk\\bus\\topics.ts:9:1)",
			"    at async publish (C:\\gjc\\packages\\coding-agent\\src\\sdk\\bus\\publish.ts:3:2)",
		].join("\n");
		expect(normalizeCrashFrames(bunfs, OPTIONS)).toEqual(normalizeCrashFrames(sourceStack, OPTIONS));
		expect(normalizeCrashFrames(windows, { ...OPTIONS, installRoot: "C:\\gjc" })).toEqual(
			normalizeCrashFrames(sourceStack, OPTIONS),
		);
	});

	it("skips dependency frames and reports <no-app-frame> when nothing is in-app", () => {
		const stack = [
			"TypeError: boom",
			"    at fetch (/opt/gjc/node_modules/undici/lib/api.js:1:1)",
			"    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
		].join("\n");
		expect(normalizeCrashFrames(stack, OPTIONS)).toEqual([NO_APP_FRAME]);
	});
});

describe("computeCrashFingerprint", () => {
	it("keeps the frozen base v3 identity for a multiline Basic credential", () => {
		// Frozen output of the base v3 redactor/normalizer at fe56a3fb81: both the scheme and
		// the continuation token were replaced together.
		const message = "Basic\nZml4dHVyZTpwYXNzd29yZA==";
		const current = computeCrashFingerprint({ name: "Error", message, stack: "" }, OPTIONS);
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).toBe("1ff9bf2ab48c25721e3b36af9bd89c0a");
		expect(current.messageClass).toBe("«redacted-auth»");

		// Persisted head text is masked as cue + continuation marker; it must normalize to the
		// same identity so old and new records group together after upgrade.
		const persisted = computeCrashFingerprint(
			{ name: "Error", message: "Basic\n«redacted-auth»", stack: "" },
			{ ...OPTIONS, alreadyMasked: true },
		);
		expect(persisted.fingerprint).toBe(current.fingerprint);
		expect(persisted.messageClass).toBe(current.messageClass);

		const header = computeCrashFingerprint(
			{ name: "Error", message: "Authorization: Basic\nZml4dHVyZTpwYXNzd29yZA==", stack: "" },
			OPTIONS,
		);
		expect(header.fingerprint).toBe("d94f9e1135962f9823f06d1ff6105e05");
		expect(header.messageClass).toBe("Authorization: «redacted-auth»");
	});

	it("preserves the frozen base v3 identity for a literal cue and marker diagnostic", () => {
		// Base v3 left `Bearer «redacted-auth»` unchanged and fingerprinted the literal text.
		const message = "Bearer «redacted-auth»";
		const literal = computeCrashFingerprint({ name: "Error", message, stack: "" }, OPTIONS);
		expect(literal.fingerprint).toBe("5aa0c36cc6b2f50f11a3d15491de9010");
		expect(literal.messageClass).toBe(message);

		const persisted = computeCrashFingerprint(
			{ name: "Error", message: "Basic «redacted-auth»", stack: "" },
			{ ...OPTIONS, alreadyMasked: true, preserveV3LiteralAuthMarkers: true },
		);
		expect(persisted.fingerprint).toBe("df89ec92b3e6104dd6437b6c543fa6fc");
		expect(persisted.messageClass).toBe("Basic «redacted-auth»");

		const folded = computeCrashFingerprint(
			{ name: "Error", message: "Basic «redacted-auth»", stack: "" },
			{ ...OPTIONS, alreadyMasked: true },
		);
		expect(folded.fingerprint).toBe("1ff9bf2ab48c25721e3b36af9bd89c0a");

		const input = { name: "Error", message: "Basic «redacted-auth»", stack: "" };
		const masked = { ...OPTIONS, alreadyMasked: true };
		expect(computeCrashFingerprintV4(input, masked).fingerprint).toBe(folded.fingerprint);
		expect(computeCrashFingerprintV4(input, { ...masked, preserveV3LiteralAuthMarkers: true }).fingerprint).toBe(
			persisted.fingerprint,
		);
	});

	const stackFor = (root: string, line: number) =>
		[
			"Error: shared topic authority unavailable",
			`    at resolveTopic (${root}/packages/coding-agent/src/sdk/bus/topics.ts:${line}:19)`,
		].join("\n");

	it("is stable across versions, hosts and pids for the same logical crash", () => {
		const a = fingerprint({
			name: "Error",
			message: "shared topic authority unavailable (pid 2557873, /home/alice/.gjc/agent)",
			stack: stackFor("/opt/gjc", 412),
		});
		const b = computeCrashFingerprint(
			{
				name: "Error",
				message: "shared topic authority unavailable (pid 9104, /home/bob/.gjc/agent)",
				stack: stackFor("/usr/lib/gjc", 998),
			},
			{ installRoot: "/usr/lib/gjc", homeDir: "/home/bob" },
		).fingerprint;
		expect(a).toBe(b);
	});

	it("separates distinct error names and distinct top frames", () => {
		const base = { message: "boom", stack: stackFor("/opt/gjc", 1) };
		expect(fingerprint({ ...base, name: "Error" })).not.toBe(fingerprint({ ...base, name: "TypeError" }));
		expect(fingerprint({ name: "Error", message: "boom", stack: stackFor("/opt/gjc", 1) })).not.toBe(
			fingerprint({
				name: "Error",
				message: "boom",
				stack: "Error: boom\n    at other (/opt/gjc/packages/utils/src/other.ts:1:1)",
			}),
		);
	});

	it("emits 32 lowercase hex characters and records the algorithm version", () => {
		const result = computeCrashFingerprint({ name: "Error", message: "boom", stack: "" }, OPTIONS);
		expect(result.fingerprint).toMatch(/^[0-9a-f]{32}$/);
		expect(result.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(result.frames).toEqual([NO_APP_FRAME]);
	});

	it("keeps historical v1 normalization while the current version redacts pw aliases", () => {
		const input = { name: "Error", message: "failed to authenticate pw=top-secret", stack: "" };
		const historical = computeCrashFingerprintV1(input, OPTIONS);
		const current = computeCrashFingerprint(input, OPTIONS);

		expect(historical.messageClass).toBe("failed to authenticate pw=«redacted»");
		expect(historical.messageClass).toBe(current.messageClass);
		expect(historical.version).toBe(1);
		expect(current.messageClass).toBe("failed to authenticate pw=«redacted»");
		expect(current.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(current.fingerprint).not.toBe(historical.fingerprint);

		const unchanged = { name: "Error", message: "connection refused", stack: "" };
		expect(computeCrashFingerprint(unchanged, OPTIONS).fingerprint).toBe(
			computeCrashFingerprintV1(unchanged, OPTIONS).fingerprint,
		);
	});

	it("pins historical v1 fingerprints for even-backslash quoted credentials", () => {
		const backslash = "\\";
		const evenBackslash = backslash.repeat(2);
		const evenBacktickOpener = `${evenBackslash}\``;
		const cases: Array<[string, string]> = [
			[`password=${evenBacktickOpener}first\` note=keep`, "beca546df080b2839fe5b1fca860924a"],
			[`password=${evenBackslash}"first" note=keep`, "1a7b9e330ef1197662ed784eed9f6125"],
			[`password=${evenBackslash}'first' note=keep`, "e410c53f0ec76ac96d6ada4be2aa07db"],
			[`password=${evenBacktickOpener}opaque-secret${backslash}`, "beca546df080b2839fe5b1fca860924a"],
			[`userPassword=${evenBacktickOpener}opaque-secret${backslash}`, "844ad8a7186013429cd57d366594790b"],
		];
		for (const [message, expected] of cases) {
			const historical = computeCrashFingerprintV1({ name: "Error", message, stack: "" }, OPTIONS);
			expect(historical.version).toBe(1);
			expect(historical.fingerprint).toBe(expected);
		}
	});

	it("pins historical v1 fingerprints for apostrophe credential containers", () => {
		const message = "label: ['tis\npassword: |\n v1-secret\n]";
		const historical = computeCrashFingerprintV1({ name: "Error", message, stack: "" }, OPTIONS);

		expect(historical.version).toBe(1);
		expect(historical.messageClass).toBe("label: ['tis password: | «redacted» ]");
		expect(historical.fingerprint).toBe("1e9a14d1c6380cf980ae7d8baf660eab");
	});

	it("keeps the frozen v1 fingerprint when a plain apostrophe precedes a multiline quoted element", () => {
		const message = 'wrapper: [don\'t, "ordinary\n  secret: |\n    continuation"]\npublic: visible';
		const historical = computeCrashFingerprintV1({ name: "Error", message, stack: "" }, OPTIONS);

		expect(historical.version).toBe(1);
		expect(historical.messageClass).toBe('wrapper: [don\'t, "ordinary secret: | continuation"] public: visible');
		expect(historical.fingerprint).toBe("13373abd7aa72c8f07dc4e7e747bccd2");
	});

	it("keeps the v1 fingerprint stable when a malformed preamble precedes a closed container", () => {
		// 40 collapsed `<path>` prefixes stay under the 512-byte message cap, so the closed
		// container below them is still fingerprinted. The hash is base 9bfbc54f90's value.
		const message = `${"/secret={unclosed\n".repeat(40)}secret={\nbody: HISTORICAL_BODY\n}\n`;
		const historical = computeCrashFingerprintV1({ name: "Error", message, stack: "" }, OPTIONS);

		expect(historical.version).toBe(1);
		expect(historical.fingerprint).toBe("ec9d834e32c4de311d44ed855f610ab4");
	});

	it("never hashes raw path or secret text (only its normalized form)", () => {
		const withSecret = computeCrashFingerprint(
			{ name: "Error", message: "credential sk-abcdefgh12345678 at /home/alice/x", stack: "" },
			OPTIONS,
		);
		expect(withSecret.messageClass).toBe("credential «redacted-api-key» at <home>");
		expect(withSecret.fingerprint).toBe(
			computeCrashFingerprint(
				{ name: "Error", message: "credential sk-99999999zzzzzzzz at /home/alice/y", stack: "" },
				OPTIONS,
			).fingerprint,
		);
	});
});

describe("crash record marker", () => {
	it("round-trips a formatted marker", () => {
		const line = formatCrashRecordMarker("a".repeat(32), 1, "0123456789abcdef");
		expect(parseCrashRecordMarker(line)).toEqual({
			fingerprint: "a".repeat(32),
			version: 1,
			recordId: "0123456789abcdef",
		});
	});

	it("round-trips frozen v3, frozen v4, frozen v5 and current version markers", () => {
		expect(CRASH_FINGERPRINT_VERSION).toBe(6);
		for (const version of [3, 4, 5, CRASH_FINGERPRINT_VERSION]) {
			expect(parseCrashRecordMarker(formatCrashRecordMarker("b".repeat(32), version, "0123456789abcdef"))).toEqual({
				fingerprint: "b".repeat(32),
				version,
				recordId: "0123456789abcdef",
			});
		}
	});

	it("refuses legacy records and malformed markers instead of guessing", () => {
		expect(
			parseCrashRecordMarker("2026-08-02T17:05:35.948Z pid=2557873 [Uncaught Exception] Error: x"),
		).toBeUndefined();
		expect(parseCrashRecordMarker("gjc-crash-record.v1 fp:zzz fpv:1 id:0123456789abcdef")).toBeUndefined();
		expect(
			parseCrashRecordMarker(`gjc-crash-record.v1 fp:${"a".repeat(32)} fpv:0 id:0123456789abcdef`),
		).toBeUndefined();
	});
});
