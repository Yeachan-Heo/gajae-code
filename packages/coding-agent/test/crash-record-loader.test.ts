import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	CRASH_FINGERPRINT_VERSION,
	computeCrashFingerprint,
	computeCrashFingerprintV1,
	computeCrashFingerprintV3,
	computeCrashFingerprintV4,
	computeHandledErrorFingerprint,
	formatCrashRecordMarker,
	postmortem,
} from "@gajae-code/utils";
import {
	findLatestRecord,
	findRecordById,
	parseCrashRecords,
	parseRecoverableCrashRecords,
} from "../src/crash/record-loader";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const tempDirs = trackTempDirs();

const FP_A = "a".repeat(32);
const FP_B = "b".repeat(32);

function recordWithStackHeader(fingerprint: string, recordId: string, message: string): string {
	return (
		`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
		`Error: ${message}\n    at frame (x.ts:1:1)\n${formatCrashRecordMarker(fingerprint, 1, recordId)}\n\n`
	);
}

function record(fingerprint: string, recordId: string, message: string, body: string): string {
	return (
		`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
		`${body}\n${formatCrashRecordMarker(fingerprint, 1, recordId)}\n\n`
	);
}

function boundRecord(
	recordId: string,
	message: string,
	body: string,
): { fingerprint: string; version: number; text: string } {
	const headline = `Error: ${message}`;
	const stack = `${headline}\n${body}`;
	const computed = computeCrashFingerprint({ name: "Error", message, stack }, { installRoot: process.cwd() });
	return {
		fingerprint: computed.fingerprint,
		version: computed.version,
		text:
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] ${headline}\n` +
			`${stack}\n${formatCrashRecordMarker(computed.fingerprint, computed.version, recordId)}\n\n`,
	};
}

function boundDiagnosticRecord(
	recordId: string,
	name: string,
	message: string,
	stack: string,
): { fingerprint: string; version: number; text: string } {
	const computed = computeCrashFingerprint({ name, message, stack }, { installRoot: process.cwd() });
	return {
		fingerprint: computed.fingerprint,
		version: computed.version,
		text:
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] ${name}: ${message}\n` +
			`${stack}\n${formatCrashRecordMarker(computed.fingerprint, computed.version, recordId)}\n\n`,
	};
}

describe("parseCrashRecords", () => {
	it("recovers identity-bearing records and ignores legacy ones", () => {
		const log =
			"2026-08-02T17:05:35.948Z pid=2557873 [Uncaught Exception] Error: legacy record with no identity\n    at x\n\n" +
			record(FP_A, "0123456789abcdef", "shared topic authority unavailable", "    at resolveTopic (topics.ts:1:1)");
		const records = parseCrashRecords(log);
		expect(records).toHaveLength(1);
		expect(records[0]?.fingerprint).toBe(FP_A);
		expect(records[0]?.headline).toBe("Error: shared topic authority unavailable");
		expect(records[0]?.body).toBe("    at resolveTopic (topics.ts:1:1)");
	});

	it("re-establishes boundaries so an interleaved neighbour cannot smear into the next record", () => {
		// The real corpus contains two crash headers merged onto one line under
		// concurrent writers; the record that follows must stay clean.
		const log =
			"2026-08-02T17:05:35.948Z pid=2557873 [Uncaught Exception] Error: ENOSPC 2026-08-02T17:05:35.948Z pid=1 [Uncaught Exception] Error: EIO\n" +
			"    at interleaved\n" +
			record(FP_B, "fedcba9876543210", "clean record", "    at clean (x.ts:1:1)");
		const records = parseCrashRecords(log);
		expect(records).toHaveLength(1);
		expect(records[0]?.body).toBe("    at clean (x.ts:1:1)");
		expect(records[0]?.body).not.toContain("interleaved");
	});

	it("returns the newest record for a fingerprint", () => {
		const log =
			record(FP_A, "1111111111111111", "first", "    at a") + record(FP_A, "2222222222222222", "second", "    at b");
		expect(findLatestRecord(log, FP_A)?.recordId).toBe("2222222222222222");
		expect(findLatestRecord(log, FP_B)).toBeUndefined();
	});

	it("drops the stack's duplicate headline so the rendered report says it once", () => {
		const records = parseCrashRecords(recordWithStackHeader(FP_A, "0123456789abcdef", "boom"));
		expect(records[0]?.headline).toBe("Error: boom");
		expect(records[0]?.body).toBe("    at frame (x.ts:1:1)");
	});

	it("ignores a forged marker that has no record header before it", () => {
		const log = `${formatCrashRecordMarker(FP_A, 1, "0123456789abcdef")}\n`;
		expect(parseCrashRecords(log)).toHaveLength(0);
	});

	it("accepts only complete current-version records bound to their own diagnostic fingerprint", () => {
		const valid = boundRecord("0123456789abcdef", "bound crash", "    at frame (packages/coding-agent/src/x.ts:1:1)");
		expect(valid.version).toBe(CRASH_FINGERPRINT_VERSION);
		expect(parseRecoverableCrashRecords(valid.text).map(record => record.fingerprint)).toEqual([valid.fingerprint]);
		expect(parseRecoverableCrashRecords(valid.text.trimEnd())).toHaveLength(0);
	});

	it("recovers a base-produced fpv:3 multiline equals record and finds it by relay append id", () => {
		// Base v3 redacted only the first line of password="... continuations; the
		// head keeps a frozen v3 normalizer so these old markers still bind.
		const message = 'password="«redacted»\ncontinuation-secret';
		const stack = `Error: ${message}\n    at frame (packages/utils/src/x.ts:1:1)`;
		const recordId = "3123456789abcdef";
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
			`${stack}\n${formatCrashRecordMarker("20a425c9f49be2245e39b3aa95ea0ce5", 3, recordId)}\n\n`;

		const recovered = parseRecoverableCrashRecords(text);
		expect(recovered.map(record => [record.fingerprint, record.fpv, record.recordId])).toEqual([
			["20a425c9f49be2245e39b3aa95ea0ce5", 3, recordId],
		]);
		expect(findRecordById(text, "20a425c9f49be2245e39b3aa95ea0ce5", recordId)?.recordId).toBe(recordId);
	});

	it("keeps fpv:3 record recovery bound when a base continuation resembles a generic field", () => {
		const message = 'password="«redacted»\nDiagnostic: opaque-secret';
		const stack = `Error: ${message}\n    at frame (packages/utils/src/x.ts:1:1)`;
		const historical = computeCrashFingerprintV3({ name: "Error", message, stack }, { installRoot: process.cwd() });
		const recordId = "4123456789abcdef";
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
			`${stack}\n${formatCrashRecordMarker(historical.fingerprint, 3, recordId)}\n\n`;

		expect(historical.version).toBe(3);
		expect(
			parseRecoverableCrashRecords(text).map(record => [record.fingerprint, record.fpv, record.recordId]),
		).toEqual([[historical.fingerprint, 3, recordId]]);
		expect(findRecordById(text, historical.fingerprint, recordId)?.recordId).toBe(recordId);
	});

	it("recovers a frozen fpv:4 record bound with the v4 normalizer", () => {
		const message = 'password="first\nsecond"x\ntrace: safe';
		const stack = `Error: ${message}\n    at frame (packages/utils/src/x.ts:1:1)`;
		const historical = computeCrashFingerprintV4({ name: "Error", message, stack }, { installRoot: process.cwd() });
		const recordId = "5123456789abcdef";
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
			`${stack}\n${formatCrashRecordMarker(historical.fingerprint, 4, recordId)}\n\n`;

		expect(historical.version).toBe(4);
		expect(
			parseRecoverableCrashRecords(text).map(record => [record.fingerprint, record.fpv, record.recordId]),
		).toEqual([[historical.fingerprint, 4, recordId]]);
		expect(findRecordById(text, historical.fingerprint, recordId)?.recordId).toBe(recordId);
	});

	it("recovers a base-produced fpv:5 apostrophe-container record", () => {
		const message = "password:   «redacted» «redacted»     «redacted»";
		const fingerprint = "7b7ceee3fbb20962ae91a75aabb21d8e";
		const recordId = "5123456789abcdef";
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
			`${formatCrashRecordMarker(fingerprint, 5, recordId)}\n\n`;

		expect(
			parseRecoverableCrashRecords(text).map(record => [record.fingerprint, record.fpv, record.recordId]),
		).toEqual([[fingerprint, 5, recordId]]);
		expect(findRecordById(text, fingerprint, recordId)?.recordId).toBe(recordId);
	});

	it("recomputes historical v1 markers with the pre-alias normalizer", () => {
		const message = "failed to authenticate pw=legacy-secret";
		const headline = `Error: ${message}`;
		const stack = `${headline}\n    at frame (packages/coding-agent/src/x.ts:1:1)`;
		const historical = computeCrashFingerprintV1({ name: "Error", message, stack }, { installRoot: process.cwd() });
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] ${headline}\n` +
			`${stack}\n${formatCrashRecordMarker(historical.fingerprint, 1, "3123456789abcdef")}\n\n`;

		expect(historical.fingerprint).toBe("e91ef2ac7473805c195da1947ae9afab");
		expect(historical.messageClass).toBe("failed to authenticate pw=«redacted»");
		expect(parseRecoverableCrashRecords(text).map(record => [record.fingerprint, record.fpv])).toEqual([
			[historical.fingerprint, 1],
		]);
	});

	it("recovers a base-produced v3 record whose diagnostic literally contains an auth marker", () => {
		const fingerprint = "5aa0c36cc6b2f50f11a3d15491de9010";
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: Bearer «redacted-auth»\n` +
			`${formatCrashRecordMarker(fingerprint, 3, "4123456789abcdef")}\n\n`;

		const records = parseRecoverableCrashRecords(text);
		expect(records.map(record => [record.fingerprint, record.fpv])).toEqual([[fingerprint, 3]]);
		expect(records[0]?.messageClass).toBe("Bearer «redacted-auth»");
	});

	it("accepts a bound record with a serialized object payload after its stack", () => {
		const valid = boundRecord("0123456789abcdef", "bound crash", "    at frame (packages/coding-agent/src/x.ts:1:1)");
		const withPayload = valid.text.replace(
			formatCrashRecordMarker(valid.fingerprint, valid.version, "0123456789abcdef"),
			`{"phase":"startup","reason":"pending"}\n${formatCrashRecordMarker(valid.fingerprint, valid.version, "0123456789abcdef")}`,
		);
		expect(parseRecoverableCrashRecords(withPayload).map(record => record.fingerprint)).toEqual([valid.fingerprint]);
	});

	it("accepts a handled record bound to the handled fingerprint identity", () => {
		const name = "ToolError";
		const message = "tool failed";
		const stack = `${name}: ${message}\n    at frame (packages/coding-agent/src/x.ts:1:1)`;
		const fingerprint = computeHandledErrorFingerprint({ name, message, stack }, { installRoot: process.cwd() });
		const text =
			`2026-08-11T12:00:00.000Z pid=4242 [Tool functions.read] ${name}: ${message}\n` +
			`${stack}\n${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, "0123456789abcdef")}\n\n`;

		expect(parseRecoverableCrashRecords(text).map(record => record.fingerprint)).toEqual([fingerprint.fingerprint]);
	});

	it("recovers current-version records with a colon in the error name", () => {
		const valid = boundDiagnosticRecord(
			"1123456789abcdef",
			"Provider:ProtocolError",
			"stream failed",
			"Provider:ProtocolError: stream failed\n    at frame (packages/coding-agent/src/x.ts:1:1)",
		);
		expect(parseRecoverableCrashRecords(valid.text).map(record => record.fingerprint)).toEqual([valid.fingerprint]);
	});

	it("recovers current-version records with a multiline message", () => {
		const valid = boundDiagnosticRecord(
			"2123456789abcdef",
			"Error",
			"first line\nsecond line",
			"Error: first line\nsecond line\n    at frame (packages/coding-agent/src/x.ts:1:1)",
		);
		expect(parseRecoverableCrashRecords(valid.text).map(record => record.fingerprint)).toEqual([valid.fingerprint]);
	});

	it("recovers a bounded expanded equals-only multiline fatal record by relay id", () => {
		const dir = tempDirs.mkdtempSync(path.join(os.tmpdir(), "crash-expanded-"));
		const target = path.join(dir, "gjc-crash.log");
		const continuation = Array.from({ length: 9000 }, (_, index) => `line-${index}`).join("\n");
		const message = `password="first\n${continuation}\nlast"`;
		const frame = `    at crashSite (${path.resolve(import.meta.dir, "../src/site.ts")}:1:1)`;
		const error = new Error(message);
		error.stack = `Error: ${message}\n${frame}`;

		expect(postmortem.recordFatalCrash("Uncaught Exception", error, { path: target })).toBe(target);

		const text = fs.readFileSync(target, "utf8");
		const recovered = parseRecoverableCrashRecords(text);
		expect(recovered).toHaveLength(1);
		const record = recovered[0]!;
		expect(record.recordId).toHaveLength(16);
		expect(record.body).toContain("packages/coding-agent/src/site.ts");
		expect(findRecordById(text, record.fingerprint, record.recordId)?.recordId).toBe(record.recordId);
		expect(findLatestRecord(text, record.fingerprint)?.recordId).toBe(record.recordId);
	});

	it("rebinds a name-only empty-message stack with its frame", () => {
		const root = path.resolve(import.meta.dir, "..", "..");
		const frame = `    at emptySite (${path.join(root, "packages/coding-agent/src/empty-message.ts")}:3:1)`;
		const err = new Error("");
		err.stack = `Error\n${frame}`;
		const dir = tempDirs.mkdtempSync(path.join(os.tmpdir(), "crash-empty-"));
		const target = path.join(dir, "gjc-crash.log");
		expect(postmortem.recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);

		const text = fs.readFileSync(target, "utf8");
		const preserved = computeCrashFingerprint({
			name: "Error",
			message: "(no message)",
			stack: `Error\n${frame}`,
		});
		const records = parseRecoverableCrashRecords(text);
		expect(text.split("\n")).toContain(frame);
		expect(preserved.frames[0]).not.toBe("<no-app-frame>");
		expect(records.map(record => record.fingerprint)).toEqual([preserved.fingerprint]);
	});

	it("rebinds a flattened control and a boundary-spanning credential", () => {
		const dir = tempDirs.mkdtempSync(path.join(os.tmpdir(), "crash-rebind-"));
		const target = path.join(dir, "gjc-crash.log");
		const nul = new Error(`boom${"\u0000"}here`);
		nul.stack = `Error: ${nul.message}\n    at frame (packages/coding-agent/src/x.ts:1:1)`;
		expect(postmortem.recordFatalCrash("Uncaught Exception", nul, { path: target })).toBe(target);

		const token = "z".repeat(24);
		const crossed = new Error("Bearer");
		crossed.stack = `Error: Bearer\n${token}\n    at frame (packages/coding-agent/src/x.ts:2:1)`;
		expect(postmortem.recordFatalCrash("Uncaught Exception", crossed, { path: target })).toBe(target);

		const text = fs.readFileSync(target, "utf8");
		expect(text).not.toContain(token);
		expect(text).not.toContain("\u0000");
		expect(parseRecoverableCrashRecords(text)).toHaveLength(2);
	});

	it("rejects arbitrary-text identity decoys and mismatched markers", () => {
		const valid = boundRecord("0123456789abcdef", "bound crash", "    at frame (packages/coding-agent/src/x.ts:1:1)");
		const decoy =
			`2026-08-11T12:00:00.000Z pid=4242 [Uncaught Exception] Error: decoy\n` +
			`${formatCrashRecordMarker(valid.fingerprint, valid.version, "fedcba9876543210")}\n` +
			`${formatCrashRecordMarker(valid.fingerprint, valid.version, "aaaaaaaaaaaaaaaa")}\n\n`;
		expect(parseRecoverableCrashRecords(decoy)).toHaveLength(0);
	});
});
