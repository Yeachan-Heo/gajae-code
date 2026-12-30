import { describe, expect, it, onTestFinished, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendCrashEvent,
	CRASH_FINGERPRINT_VERSION,
	type CrashOccurrenceEvent,
	computeCrashFingerprint,
	computeCrashFingerprintV1,
	formatCrashEventLine,
	formatCrashRecordMarker,
	parseCrashEventLine,
} from "@gajae-code/utils";
import {
	applyCrashEvent,
	CRASH_INDEX_ENTRY_MAX_BYTES,
	CRASH_INDEX_MAX_SIGNATURES,
	type CrashIndex,
	type CrashSignatureEntry,
	type CrashStatePaths,
	compactCrashIndex,
	emptyCrashIndex,
	listCrashSignatures,
	parseCrashIndex,
	readCrashIndex,
	recordCrashStateEvent,
} from "../src/crash/index-store";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const tempDirs = trackTempDirs();

const NOW = Date.UTC(2026, 7, 11, 12, 0, 0);

function fingerprintFor(seed: number): string {
	return seed.toString(16).padStart(32, "0");
}

async function tempPaths(): Promise<CrashStatePaths> {
	const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-index-"));
	return {
		index: path.join(dir, "gjc-crash-index.json"),
		events: path.join(dir, "gjc-crash-events.jsonl"),
		crashLog: path.join(dir, "gjc-crash.log"),
	};
}

function occurrence(fingerprint: string, recordId: string, at = NOW, fpv = 1): CrashOccurrenceEvent {
	return {
		kind: "occurrence",
		fingerprint,
		fpv,
		recordId,
		at,
		errorName: "Error",
		messageClass: "shared topic authority unavailable",
	};
}

function recordId(seed: number): string {
	return seed.toString(16).padStart(16, "0");
}

function recoverableRecord(
	seed: number,
	message = `recovered crash ${seed}`,
	at = "2026-08-11T12:00:00.000Z",
): { fingerprint: string; recordId: string; text: string } {
	const id = recordId(seed);
	const headline = `Error: ${message}`;
	const stack = `${headline}\n    at recovered (packages/coding-agent/src/crash/recovery.ts:1:1)`;
	const computed = computeCrashFingerprint({ name: "Error", message, stack }, { installRoot: process.cwd() });
	return {
		fingerprint: computed.fingerprint,
		recordId: id,
		text:
			`${at} pid=1 [Uncaught Exception] ${headline}\n` +
			`${stack}\n${formatCrashRecordMarker(computed.fingerprint, computed.version, id)}\n\n`,
	};
}

describe("compactCrashIndex", () => {
	it("groups a base-produced v3 multiline-Basic record with a current record under one fingerprint", async () => {
		const paths = await tempPaths();
		const fingerprint = "1ff9bf2ab48c25721e3b36af9bd89c0a";
		// The first record was produced by base v3; the second is the current persisted form
		// for the same diagnostic (the header joins the cue and masked continuation).
		await Bun.write(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: «redacted-auth»\n` +
				`${formatCrashRecordMarker(fingerprint, 3, "0000000000000787")}\n\n` +
				`2026-08-11T12:01:00.000Z pid=1 [Uncaught Exception] Error: Basic «redacted-auth»\n` +
				`${formatCrashRecordMarker(fingerprint, CRASH_FINGERPRINT_VERSION, "0000000000000788")}\n\n`,
		);

		const recovered = await compactCrashIndex({ paths, now: NOW });
		expect(Object.keys(recovered.signatures)).toEqual([fingerprint]);
		expect(recovered.signatures[fingerprint]?.lifetimeCount).toBe(2);
		expect(recovered.signatures[fingerprint]?.fpv).toBe(CRASH_FINGERPRINT_VERSION);
		expect(recovered.signatures[fingerprint]?.messageClass).toBe("«redacted-auth»");
	});

	it("recovers a base-produced v3 record whose diagnostic literally contains an auth marker", async () => {
		const paths = await tempPaths();
		const fingerprint = "5aa0c36cc6b2f50f11a3d15491de9010";
		await Bun.write(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: Bearer «redacted-auth»\n` +
				`${formatCrashRecordMarker(fingerprint, 3, "0000000000000789")}\n\n`,
		);

		const recovered = await compactCrashIndex({ paths, now: NOW });
		expect(Object.keys(recovered.signatures)).toEqual([fingerprint]);
		expect(recovered.signatures[fingerprint]?.lifetimeCount).toBe(1);
		expect(recovered.signatures[fingerprint]?.messageClass).toBe("Bearer «redacted-auth»");
	});

	it("recovers a base-produced v2 folded-header record without a journal event", async () => {
		const paths = await tempPaths();
		// Produced by 8efbdc6523ef4d602ba72fad5555bb6dfabef146, not the current normalizer.
		const fingerprint = "97ad19b3ab35bf4219043f8e229f99a7";
		await Bun.write(
			paths.crashLog,
			"2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: token:\n  «redacted»\n  base-second-canary\ngjc-crash-record.v1 fp:97ad19b3ab35bf4219043f8e229f99a7 fpv:2 id:0000000000000787\n\n",
		);
		const recovered = await compactCrashIndex({ paths, now: NOW });
		expect(recovered.signatures[fingerprint]?.lifetimeCount).toBe(1);
		expect(recovered.signatures[fingerprint]?.fpv).toBe(2);
		expect(recovered.signatures[fingerprint]?.messageClass).not.toContain("base-second-canary");
		expect((await compactCrashIndex({ paths, now: NOW })).signatures[fingerprint]?.lifetimeCount).toBe(1);
	});

	it("recovers a base-produced v3 multiline equals record without a journal event", async () => {
		const paths = await tempPaths();
		const fingerprint = "20a425c9f49be2245e39b3aa95ea0ce5";
		const id = recordId(788);
		await Bun.write(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: password="«redacted»\ncontinuation-secret\n` +
				`gjc-crash-record.v1 fp:${fingerprint} fpv:3 id:${id}\n\n`,
		);
		const recovered = await compactCrashIndex({ paths, now: NOW });
		expect(recovered.signatures[fingerprint]).toMatchObject({
			fpv: 3,
			lifetimeCount: 1,
			retainedCount: 1,
			lastRecordId: id,
			lastAppendRecordId: id,
		});
		expect(recovered.signatures[fingerprint]?.messageClass).not.toContain("continuation-secret");
		expect((await compactCrashIndex({ paths, now: NOW })).signatures[fingerprint]?.lifetimeCount).toBe(1);
	});

	it("counts every journaled occurrence exactly once, including across repeated compactions", async () => {
		const paths = await tempPaths();
		for (let index = 0; index < 5; index++)
			appendCrashEvent(occurrence(fingerprintFor(1), recordId(index)), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		for (let index = 5; index < 8; index++)
			appendCrashEvent(occurrence(fingerprintFor(1), recordId(index)), paths.events);
		const merged = await compactCrashIndex({ paths, now: NOW });

		expect(merged.signatures[fingerprintFor(1)]?.lifetimeCount).toBe(8);
		// Re-running with an empty journal must not change counts.
		const again = await compactCrashIndex({ paths, now: NOW });
		expect(again.signatures[fingerprintFor(1)]?.lifetimeCount).toBe(8);
	});

	it("updates a signature's version when an unchanged fingerprint gets a newer algorithm marker", () => {
		const index = emptyCrashIndex();
		const fingerprint = fingerprintFor(2);
		expect(applyCrashEvent(index, occurrence(fingerprint, recordId(20), NOW, 1), NOW)).toBe(true);
		expect(applyCrashEvent(index, occurrence(fingerprint, recordId(21), NOW + 1, 2), NOW + 1)).toBe(true);
		expect(index.signatures[fingerprint]).toMatchObject({
			fpv: 2,
			lifetimeCount: 2,
			lastAppendRecordId: recordId(21),
		});
	});

	it("excludes eval and Bun test occurrences without changing legacy or product events", () => {
		const index = emptyCrashIndex();
		expect(applyCrashEvent(index, { ...occurrence(fingerprintFor(90), recordId(90)), provenance: "eval" }, NOW)).toBe(
			false,
		);
		expect(
			applyCrashEvent(index, { ...occurrence(fingerprintFor(91), recordId(91)), provenance: "bun_test" }, NOW),
		).toBe(false);
		expect(applyCrashEvent(index, occurrence(fingerprintFor(92), recordId(92)), NOW)).toBe(true);
		expect(index.signatures[fingerprintFor(90)]).toBeUndefined();
		expect(index.signatures[fingerprintFor(91)]).toBeUndefined();
		expect(index.signatures[fingerprintFor(92)]?.lifetimeCount).toBe(1);
	});

	it("keeps a maximum-sized legacy entry readable after a later occurrence compaction", async () => {
		const paths = await tempPaths();
		const fingerprint = fingerprintFor(2);
		const firstRecordId = recordId(20);
		const legacyEntry = {
			fpv: 1,
			errorName: "Error",
			messageClass: "x".repeat(200),
			lifetimeCount: 1,
			retainedCount: 0,
			firstSeen: NOW - 1000,
			lastSeen: NOW,
			lastRecordId: firstRecordId,
			relayedAt: NOW - 100,
			relayedRecordId: firstRecordId,
			reportedAt: NOW - 50,
			reportedIssueUrl: `https://github.com/Yeachan-Heo/gajae-code/issues/${"r".repeat(180)}`,
			commentedIssues: [
				`https://github.com/Yeachan-Heo/gajae-code/issues/${"x".repeat(180)}`,
				`https://x/${"y".repeat(50)}`,
			],
		};
		const index = {
			version: 1,
			updatedAt: NOW,
			lastNudgedAt: 0,
			overflow: false,
			recentEventIds: [firstRecordId],
			recentJournalDigests: [],
			recoveredRecordIds: [],
			retiredFingerprints: [],
			signatures: { [fingerprint]: legacyEntry },
		};
		expect(Buffer.byteLength(JSON.stringify(legacyEntry), "utf8")).toBeLessThanOrEqual(CRASH_INDEX_ENTRY_MAX_BYTES);
		expect(
			Buffer.byteLength(JSON.stringify({ ...legacyEntry, lastAppendRecordId: recordId(21) }), "utf8"),
		).toBeGreaterThan(CRASH_INDEX_ENTRY_MAX_BYTES);
		await fs.writeFile(paths.index, `${JSON.stringify(index)}\n`);
		appendCrashEvent({ ...occurrence(fingerprint, recordId(21), NOW - 500), messageClass: "" }, paths.events);

		const compacted = await compactCrashIndex({ paths, now: NOW });
		expect(compacted.signatures[fingerprint]?.lifetimeCount).toBe(2);
		expect(compacted.signatures[fingerprint]?.lastAppendRecordId).toBe(recordId(21));
		expect(compacted.signatures[fingerprint]?.relayedRecordId).toBe(firstRecordId);
		expect(compacted.signatures[fingerprint]?.commentedIssues).toContain(`https://x/${"y".repeat(50)}`);

		const reparsed = parseCrashIndex(await fs.readFile(paths.index, "utf8"), NOW);
		expect(reparsed?.signatures[fingerprint]?.lifetimeCount).toBe(2);
		expect(reparsed?.signatures[fingerprint]?.lastAppendRecordId).toBe(recordId(21));
		expect(reparsed?.signatures[fingerprint]?.relayedRecordId).toBe(firstRecordId);
	});

	it("persists refusal markers at the exact entry cap by dropping report metadata", () => {
		const fingerprint = fingerprintFor(22);
		const index = {
			version: 1,
			updatedAt: NOW,
			lastNudgedAt: 0,
			overflow: false,
			recentEventIds: [],
			recentJournalDigests: [],
			recoveredRecordIds: [],
			retiredFingerprints: [],
			signatures: {
				[fingerprint]: {
					fpv: 1,
					errorName: "Error",
					messageClass: "x".repeat(512),
					lifetimeCount: 1,
					retainedCount: 1,
					firstSeen: NOW - 1,
					lastSeen: NOW,
					lastRecordId: recordId(22),
					lastAppendRecordId: recordId(22),
					relayedAt: NOW - 1,
					relayedRecordId: recordId(22),
					reportedAt: NOW - 1,
					reportedIssueUrl: `https://github.com/example/issues/${"r".repeat(180)}`,
					commentedIssues: [`https://github.com/example/issues/${"c".repeat(180)}`],
				},
			},
		};
		const entry = index.signatures[fingerprint] as CrashSignatureEntry;
		expect(Buffer.byteLength(JSON.stringify(entry), "utf8")).toBeGreaterThan(CRASH_INDEX_ENTRY_MAX_BYTES);
		expect(
			applyCrashEvent(
				index,
				{
					kind: "refused",
					fingerprint,
					fpv: 1,
					recordId: recordId(22),
					contractVersion: "sanitize-external-crash-v1",
					at: NOW,
				},
				NOW,
			),
		).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(entry), "utf8")).toBeLessThanOrEqual(CRASH_INDEX_ENTRY_MAX_BYTES);
		expect(entry.relayRefusedRecordId).toBe(recordId(22));
		expect(entry.relayRefusedVersion).toBe("sanitize-external-crash-v1");
	});

	it("deduplicates a replayed rotated journal containing more than the recent id window", async () => {
		const paths = await tempPaths();
		const rotated = `${paths.events}.compacting-replay`;
		for (let seed = 0; seed < 300; seed++)
			appendCrashEvent(occurrence(fingerprintFor(40), recordId(40_000 + seed)), rotated);
		const first = await compactCrashIndex({ paths, now: NOW });
		expect(first.signatures[fingerprintFor(40)]?.lifetimeCount).toBe(300);
		// Simulate publish-before-delete by recreating the exact rotated batch.
		const journal = Array.from({ length: 300 }, (_, seed) => occurrence(fingerprintFor(40), recordId(40_000 + seed)));
		for (const event of journal) appendCrashEvent(event, rotated);
		const replayed = await compactCrashIndex({ paths, now: NOW });
		expect(replayed.signatures[fingerprintFor(40)]?.lifetimeCount).toBe(300);
	});

	it("recovers a complete fingerprint-bound current-version record when its journal append was lost", async () => {
		const paths = await tempPaths();
		const recovered = recoverableRecord(200);
		await fs.writeFile(paths.crashLog, recovered.text);

		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[recovered.fingerprint]).toMatchObject({
			lifetimeCount: 1,
			retainedCount: 1,
			lastRecordId: recovered.recordId,
			lastAppendRecordId: recovered.recordId,
		});
		expect(index.signatures[recovered.fingerprint]?.reportedAt).toBeUndefined();
		expect(index.signatures[recovered.fingerprint]?.acknowledgedAt).toBeUndefined();
	});

	it("recovers a base-era v1 pw marker when its journal append was lost", async () => {
		const paths = await tempPaths();
		const message = "failed to authenticate pw=legacy-secret";
		const headline = `Error: ${message}`;
		const stack = `${headline}\n    at recovered (packages/coding-agent/src/crash/recovery.ts:1:1)`;
		const historical = computeCrashFingerprintV1({ name: "Error", message, stack }, { installRoot: process.cwd() });
		expect(historical.fingerprint).toBe("e91ef2ac7473805c195da1947ae9afab");
		const id = recordId(202);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] ${headline}\n` +
				`${stack}\n${formatCrashRecordMarker(historical.fingerprint, 1, id)}\n\n`,
		);

		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[historical.fingerprint]).toMatchObject({
			fpv: 1,
			messageClass: "failed to authenticate pw=«redacted»",
			lifetimeCount: 1,
			retainedCount: 1,
			lastRecordId: id,
			lastAppendRecordId: id,
		});
	});

	it("recovers a persisted multiline v1 Cookie record without a journal", async () => {
		const paths = await tempPaths();
		const message = "Cookie:\n  «redacted»\n  legacy-continuation";
		const headline = `Error: ${message}`;
		const stack = `${headline}\n    at recovered (packages/coding-agent/src/crash/recovery.ts:1:1)`;
		// Frozen pre-folded-header normalizer output, not computed by the validator under test.
		const fingerprint = "34f8a52849b75f53d848f038fc9bc2c8";
		const id = recordId(203);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] ${headline}\n${stack}\n${formatCrashRecordMarker(fingerprint, 1, id)}\n\n`,
		);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprint]).toMatchObject({
			fpv: 1,
			lifetimeCount: 1,
			retainedCount: 1,
			lastRecordId: id,
		});
	});

	it("recovers lastAppendRecordId from log order rather than display-time lastSeen", async () => {
		const paths = await tempPaths();
		const newer = recoverableRecord(200, "same recovered class", "2026-08-11T12:00:00.000Z");
		const backdated = recoverableRecord(201, "same recovered class", "2026-08-11T11:00:00.000Z");
		expect(backdated.fingerprint).toBe(newer.fingerprint);
		await fs.writeFile(paths.crashLog, newer.text + backdated.text);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[newer.fingerprint]).toMatchObject({
			lastSeen: Date.parse("2026-08-11T12:00:00.000Z"),
			lastRecordId: newer.recordId,
			lastAppendRecordId: backdated.recordId,
		});
	});

	it("deduplicates every delayed journal event for more than 256 recovered records", async () => {
		const paths = await tempPaths();
		const records = Array.from({ length: 300 }, (_, seed) =>
			recoverableRecord(50_000 + seed, "delayed journal batch"),
		);
		await fs.writeFile(paths.crashLog, records.map(record => record.text).join(""));
		const recovered = await compactCrashIndex({ paths, now: NOW });
		expect(recovered.signatures[records[0]?.fingerprint ?? ""]?.lifetimeCount).toBe(300);
		for (const record of records)
			appendCrashEvent(occurrence(record.fingerprint, record.recordId, NOW), paths.events);
		const merged = await compactCrashIndex({ paths, now: NOW });
		expect(merged.signatures[records[0]?.fingerprint ?? ""]?.lifetimeCount).toBe(300);
	});

	it("deduplicates recovered record ids and keeps repeated compaction idempotent", async () => {
		const paths = await tempPaths();
		const recovered = recoverableRecord(201);
		await fs.writeFile(paths.crashLog, recovered.text + recovered.text);

		const first = await compactCrashIndex({ paths, now: NOW });
		const second = await compactCrashIndex({ paths, now: NOW });
		expect(first.signatures[recovered.fingerprint]?.lifetimeCount).toBe(1);
		expect(second.signatures[recovered.fingerprint]?.lifetimeCount).toBe(1);
		expect(second.signatures[recovered.fingerprint]?.retainedCount).toBe(1);
	});

	it("derives recovered first and last seen from out-of-order multi-process timestamps", async () => {
		const paths = await tempPaths();
		const newer = recoverableRecord(204, "out of order", "2026-08-11T13:00:00.000Z");
		const older = recoverableRecord(205, "out of order", "2026-08-11T11:00:00.000Z");
		expect(older.fingerprint).toBe(newer.fingerprint);
		await fs.writeFile(paths.crashLog, newer.text + older.text);

		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[newer.fingerprint]?.firstSeen).toBe(Date.parse("2026-08-11T11:00:00.000Z"));
		expect(index.signatures[newer.fingerprint]?.lastSeen).toBe(Date.parse("2026-08-11T13:00:00.000Z"));
		expect(parseCrashIndex(await fs.readFile(paths.index, "utf8"), NOW)).toBeDefined();
	});

	it("recovers from the log after compaction drained the journal and a later index is quarantined", async () => {
		const paths = await tempPaths();
		const recovered = recoverableRecord(202);
		appendCrashEvent(occurrence(recovered.fingerprint, recovered.recordId), paths.events);
		await fs.writeFile(paths.crashLog, recovered.text);
		await compactCrashIndex({ paths, now: NOW });
		await fs.writeFile(paths.index, "not-json");

		const rebuilt = await compactCrashIndex({ paths, now: NOW });
		expect(rebuilt.signatures[recovered.fingerprint]?.lifetimeCount).toBe(1);
		expect(rebuilt.signatures[recovered.fingerprint]?.retainedCount).toBe(1);
	});

	it("does not revive a reported signature after it is evicted", async () => {
		const paths = await tempPaths();
		const retired = recoverableRecord(203);
		await fs.writeFile(paths.crashLog, retired.text);
		appendCrashEvent(occurrence(retired.fingerprint, retired.recordId, NOW - 1_000_000), paths.events);
		for (let seed = 1; seed < CRASH_INDEX_MAX_SIGNATURES; seed++)
			appendCrashEvent(occurrence(fingerprintFor(seed), recordId(seed), NOW - seed), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		await recordCrashStateEvent(
			{
				kind: "reported",
				fingerprint: retired.fingerprint,
				at: NOW,
				issueUrl: "https://github.com/Yeachan-Heo/gajae-code/issues/1",
			},
			{ paths, now: NOW },
		);
		appendCrashEvent(occurrence(fingerprintFor(9999), recordId(9999), NOW), paths.events);

		const evicted = await compactCrashIndex({ paths, now: NOW });
		expect(evicted.signatures[retired.fingerprint]).toBeUndefined();
		expect(evicted.retiredFingerprints).toContain(retired.fingerprint);
		const again = await compactCrashIndex({ paths, now: NOW });
		expect(again.signatures[retired.fingerprint]).toBeUndefined();
		await fs.writeFile(paths.index, "not-json");
		const rebuilt = await compactCrashIndex({ paths, now: NOW });
		expect(rebuilt.signatures[retired.fingerprint]).toBeUndefined();
		expect(rebuilt.retiredFingerprints).toContain(retired.fingerprint);
	});

	it("preserves retirement when the crash log exists but cannot be read as a regular file", async () => {
		const paths = await tempPaths();
		await fs.mkdir(paths.crashLog);
		await fs.writeFile(
			`${paths.index}.retired`,
			`${JSON.stringify({ version: 1, fingerprints: [fingerprintFor(204)] })}\n`,
		);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.retiredFingerprints).toContain(fingerprintFor(204));
	});

	it("fails closed when the retirement sidecar exists but is unreadable", async () => {
		const paths = await tempPaths();
		await fs.mkdir(`${paths.index}.retired`);
		await expect(compactCrashIndex({ paths, now: NOW })).rejects.toThrow("Crash retirement ledger is unreadable");
	});

	it("keeps latest journal record metadata by timestamp rather than append order", async () => {
		const paths = await tempPaths();
		appendCrashEvent({ ...occurrence(fingerprintFor(41), recordId(410), NOW), messageClass: "newest" }, paths.events);
		appendCrashEvent(
			{ ...occurrence(fingerprintFor(41), recordId(411), NOW - 1000), messageClass: "older" },
			paths.events,
		);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprintFor(41)]?.lastSeen).toBe(NOW);
		expect(index.signatures[fingerprintFor(41)]?.lastRecordId).toBe(recordId(410));
		expect(index.signatures[fingerprintFor(41)]?.lastAppendRecordId).toBe(recordId(411));
		expect(index.signatures[fingerprintFor(41)]?.messageClass).toBe("newest");
	});

	it("supersedes retirement when a new journal occurrence revives the signature", async () => {
		const paths = await tempPaths();
		const retired = recoverableRecord(206, "journal revival", "2026-08-11T11:00:00.000Z");
		await fs.writeFile(paths.crashLog, retired.text);
		appendCrashEvent(occurrence(retired.fingerprint, retired.recordId, NOW - 1_000_000), paths.events);
		for (let seed = 1; seed < CRASH_INDEX_MAX_SIGNATURES; seed++)
			appendCrashEvent(occurrence(fingerprintFor(seed), recordId(seed), NOW - seed), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		await recordCrashStateEvent(
			{
				kind: "reported",
				fingerprint: retired.fingerprint,
				at: NOW,
				issueUrl: "https://github.com/Yeachan-Heo/gajae-code/issues/1",
			},
			{ paths, now: NOW },
		);
		appendCrashEvent(occurrence(fingerprintFor(9999), recordId(9999), NOW), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		await recordCrashStateEvent(
			{ kind: "acknowledged", fingerprint: fingerprintFor(1), at: NOW },
			{ paths, now: NOW },
		);

		const revived = recoverableRecord(207, "journal revival", "2026-08-11T13:00:00.000Z");
		appendCrashEvent(occurrence(revived.fingerprint, revived.recordId, NOW), paths.events);
		await fs.writeFile(paths.crashLog, revived.text);
		const active = await compactCrashIndex({ paths, now: NOW });
		expect(active.signatures[revived.fingerprint]).toBeDefined();
		expect(active.retiredFingerprints).not.toContain(revived.fingerprint);
		await fs.writeFile(paths.index, "not-json");
		const rebuilt = await compactCrashIndex({ paths, now: NOW });
		expect(rebuilt.signatures[revived.fingerprint]).toBeDefined();
	});

	it("replayed revival clears a stale retirement sidecar before occurrence-id deduplication", async () => {
		const paths = await tempPaths();
		const revived = recoverableRecord(208, "interrupted revival", "2026-08-11T13:00:00.000Z");
		appendCrashEvent(occurrence(revived.fingerprint, revived.recordId, NOW), paths.events);
		await fs.writeFile(paths.crashLog, revived.text);
		const active = await compactCrashIndex({ paths, now: NOW });
		expect(active.signatures[revived.fingerprint]).toBeDefined();

		// Simulate a crash after the main index published the occurrence id but
		// before the retirement sidecar replacement removed its stale tombstone.
		await fs.writeFile(
			`${paths.index}.retired`,
			`${JSON.stringify({ version: 1, fingerprints: [revived.fingerprint] })}\n`,
		);
		appendCrashEvent(occurrence(revived.fingerprint, revived.recordId, NOW), paths.events);
		const replayed = await compactCrashIndex({ paths, now: NOW });
		expect(replayed.retiredFingerprints).not.toContain(revived.fingerprint);
		await fs.writeFile(paths.index, "not-json");
		const rebuilt = await compactCrashIndex({ paths, now: NOW });
		expect(rebuilt.signatures[revived.fingerprint]).toBeDefined();
	});

	it("prunes retired signatures with no retained record so sequential retirements never exhaust eviction", async () => {
		const paths = await tempPaths();
		for (let seed = 1; seed <= CRASH_INDEX_MAX_SIGNATURES; seed++)
			appendCrashEvent(occurrence(fingerprintFor(seed), recordId(seed), NOW - seed), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		for (let seed = 1; seed <= CRASH_INDEX_MAX_SIGNATURES; seed++) {
			await recordCrashStateEvent(
				{ kind: "acknowledged", fingerprint: fingerprintFor(seed), at: NOW },
				{ paths, now: NOW },
			);
		}
		await fs.writeFile(paths.crashLog, "");
		for (let round = 0; round <= CRASH_INDEX_MAX_SIGNATURES; round++) {
			const fingerprint = fingerprintFor(900_000 + round);
			appendCrashEvent(occurrence(fingerprint, recordId(900_000 + round), NOW), paths.events);
			const evicted = await compactCrashIndex({ paths, now: NOW });
			expect(evicted.signatures[fingerprint]).toBeDefined();
			await recordCrashStateEvent({ kind: "acknowledged", fingerprint, at: NOW }, { paths, now: NOW });
		}
		const finalIndex = await compactCrashIndex({ paths, now: NOW });
		expect(finalIndex.retiredFingerprints.length).toBeLessThanOrEqual(1);
	}, 30_000);

	it("produces exact counts under concurrent compactors", async () => {
		const paths = await tempPaths();
		const total = 24;
		for (let index = 0; index < total; index++)
			appendCrashEvent(occurrence(fingerprintFor(2), recordId(index)), paths.events);
		await Promise.all([
			compactCrashIndex({ paths, now: NOW }),
			compactCrashIndex({ paths, now: NOW }),
			compactCrashIndex({ paths, now: NOW }),
		]);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprintFor(2)]?.lifetimeCount).toBe(total);
	});

	it("tracks retained counts from the crash log separately from lifetime counts", async () => {
		const paths = await tempPaths();
		for (let index = 0; index < 4; index++)
			appendCrashEvent(occurrence(fingerprintFor(3), recordId(index)), paths.events);
		// The capped crash log only still holds the newest record.
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: x\n${formatCrashRecordMarker(fingerprintFor(3), 1, recordId(3))}\n`,
		);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprintFor(3)]?.lifetimeCount).toBe(4);
		expect(index.signatures[fingerprintFor(3)]?.retainedCount).toBe(1);
	});

	it("does not count a duplicate retained record id twice for an existing signature", async () => {
		const paths = await tempPaths();
		appendCrashEvent(occurrence(fingerprintFor(30), recordId(30)), paths.events);
		appendCrashEvent(occurrence(fingerprintFor(30), recordId(31)), paths.events);
		const marker = formatCrashRecordMarker(fingerprintFor(30), 1, recordId(30));
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: x\n${marker}\n\n` +
				`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: x\n${marker}\n\n`,
		);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprintFor(30)]?.lifetimeCount).toBe(2);
		expect(index.signatures[fingerprintFor(30)]?.retainedCount).toBe(1);
	});

	it("writes an index its own reader accepts when the log holds more records than the journal counted", async () => {
		const paths = await tempPaths();
		// A fatal whose journal append failed — or that spent the per-process latch —
		// still writes its crash-log record, so the log can name a signature more
		// times than the journal counted it.
		appendCrashEvent(occurrence(fingerprintFor(20), recordId(20)), paths.events);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T12:00:00.000Z pid=1 [Uncaught Exception] Error: x\n${formatCrashRecordMarker(fingerprintFor(20), 1, recordId(20))}\n\n` +
				`2026-08-11T12:30:00.000Z pid=1 [Uncaught Exception] Error: x\n${formatCrashRecordMarker(fingerprintFor(20), 1, recordId(21))}\n\n` +
				`2026-08-11T13:00:00.000Z pid=1 [Uncaught Exception] Error: x\n${formatCrashRecordMarker(fingerprintFor(20), 1, recordId(22))}\n\n`,
		);
		const index = await compactCrashIndex({ paths, now: NOW });

		expect(index.signatures[fingerprintFor(20)]?.retainedCount).toBe(1);
		// `parseEntry` rejects a retained count above the lifetime count, so emitting
		// one quarantines the whole index — every signature in it — on the next read.
		expect(parseCrashIndex(await fs.readFile(paths.index, "utf8"), NOW)).toBeDefined();
	});

	it("never evicts an unreported signature and records an overflow marker instead", async () => {
		const paths = await tempPaths();
		for (let seed = 1; seed <= CRASH_INDEX_MAX_SIGNATURES; seed++)
			appendCrashEvent(occurrence(fingerprintFor(seed), recordId(seed), NOW - seed * 1000), paths.events);
		await compactCrashIndex({ paths, now: NOW });

		// One more distinct signature, plus a recurrence of an old, non-evicted one.
		appendCrashEvent(occurrence(fingerprintFor(9999), recordId(9999)), paths.events);
		appendCrashEvent(occurrence(fingerprintFor(7), recordId(7777)), paths.events);
		const index = await compactCrashIndex({ paths, now: NOW });

		expect(index.overflow).toBe(true);
		expect(Object.keys(index.signatures)).toHaveLength(CRASH_INDEX_MAX_SIGNATURES);
		expect(index.signatures[fingerprintFor(9999)]).toBeUndefined();
		expect(index.signatures[fingerprintFor(7)]?.lifetimeCount).toBe(2);
	});

	it("evicts a reported signature to make room for a new one", async () => {
		const paths = await tempPaths();
		for (let seed = 1; seed <= CRASH_INDEX_MAX_SIGNATURES; seed++)
			appendCrashEvent(occurrence(fingerprintFor(seed), recordId(seed), NOW - seed * 1000), paths.events);
		await compactCrashIndex({ paths, now: NOW });
		await recordCrashStateEvent(
			{
				kind: "reported",
				fingerprint: fingerprintFor(5),
				at: NOW,
				issueUrl: "https://github.com/Yeachan-Heo/gajae-code/issues/1",
			},
			{ paths, now: NOW },
		);

		appendCrashEvent(occurrence(fingerprintFor(9999), recordId(9999)), paths.events);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(index.signatures[fingerprintFor(9999)]).toBeDefined();
		expect(index.signatures[fingerprintFor(5)]).toBeUndefined();
		expect(index.overflow).toBe(false);
	});

	it("uses the production clock when no compaction time is injected", async () => {
		const paths = await tempPaths();
		const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
		appendCrashEvent(occurrence(fingerprintFor(8), recordId(8), future - 1000), paths.events);
		const index = await recordCrashStateEvent(
			{ kind: "acknowledged", fingerprint: fingerprintFor(8), at: future },
			{ paths },
		);

		expect(index.signatures[fingerprintFor(8)]).toBeUndefined();
	});

	it("preserves an injected event time when the caller also injects compaction time", async () => {
		const paths = await tempPaths();
		const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
		appendCrashEvent(occurrence(fingerprintFor(9), recordId(9), future - 1000), paths.events);
		const index = await recordCrashStateEvent(
			{ kind: "acknowledged", fingerprint: fingerprintFor(9), at: future },
			{ paths, now: future },
		);

		expect(index.signatures[fingerprintFor(9)]?.acknowledgedAt).toBe(future);
	});

	it("quarantines a hostile index and rebuilds from the journal", async () => {
		const paths = await tempPaths();
		await fs.mkdir(path.dirname(paths.index), { recursive: true });
		await fs.writeFile(
			paths.index,
			JSON.stringify({
				version: 1,
				updatedAt: NOW,
				lastNudgedAt: 0,
				overflow: false,
				recentEventIds: [],
				signatures: {
					[fingerprintFor(4)]: {
						fpv: 1,
						errorName: "Error",
						messageClass: "x",
						lifetimeCount: Number.MAX_SAFE_INTEGER,
						retainedCount: 0,
						firstSeen: NOW,
						lastSeen: NOW + 10 * 365 * 24 * 60 * 60 * 1000,
						lastRecordId: recordId(4),
					},
				},
			}),
		);
		appendCrashEvent(occurrence(fingerprintFor(4), recordId(1)), paths.events);
		const index = await compactCrashIndex({ paths, now: NOW });

		expect(index.signatures[fingerprintFor(4)]?.lifetimeCount).toBe(1);
		const siblings = await fs.readdir(path.dirname(paths.index));
		expect(siblings.some(name => name.includes(".corrupt-"))).toBe(true);
	});

	it("shares state across a symlinked agent dir, exactly like the crash log", async () => {
		const paths = await tempPaths();
		const linkDir = `${path.dirname(paths.index)}-link`;
		await fs.symlink(path.dirname(paths.index), linkDir, "dir");
		onTestFinished(() => fs.unlink(linkDir));
		const linked: CrashStatePaths = {
			index: path.join(linkDir, path.basename(paths.index)),
			events: path.join(linkDir, path.basename(paths.events)),
			crashLog: path.join(linkDir, path.basename(paths.crashLog)),
		};
		appendCrashEvent(occurrence(fingerprintFor(6), recordId(1)), paths.events);
		appendCrashEvent(occurrence(fingerprintFor(6), recordId(2)), linked.events);
		const index = await compactCrashIndex({ paths: linked, now: NOW });
		expect(index.signatures[fingerprintFor(6)]?.lifetimeCount).toBe(2);
		expect((await readCrashIndex(paths)).signatures[fingerprintFor(6)]?.lifetimeCount).toBe(2);
	});

	describe("crash log rescan (#7721)", () => {
		/** Byte lengths of every FileHandle read during `run`; a crash-log rescan reads exactly the log size. */
		async function readLengths(run: () => Promise<unknown>): Promise<number[]> {
			const probe = await fs.open(__filename, "r");
			const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => unknown };
			await probe.close();
			const lengths: number[] = [];
			const original = proto.read;
			const spy = spyOn(proto, "read").mockImplementation(function (this: unknown, ...args: unknown[]) {
				if (Buffer.isBuffer(args[0]) && typeof args[2] === "number") lengths.push(args[2]);
				return original.apply(this, args);
			});
			try {
				await run();
			} finally {
				spy.mockRestore();
			}
			return lengths;
		}

		async function seeded(): Promise<{ paths: CrashStatePaths; logSize: number; retired: string }> {
			const paths = await tempPaths();
			const records = [
				recoverableRecord(7201, "alpha store unavailable"),
				recoverableRecord(7202, "bravo store unavailable"),
				recoverableRecord(7203, "charlie store unavailable"),
			];
			// A retired signature that is still in the log keeps the prune path live; it scans the log too.
			const retired = recoverableRecord(7206, "foxtrot store unavailable");
			await fs.writeFile(paths.crashLog, [retired, ...records].map(record => record.text).join(""));
			for (const record of records) appendCrashEvent(occurrence(record.fingerprint, record.recordId), paths.events);
			await fs.writeFile(
				`${paths.index}.retired`,
				`${JSON.stringify({ version: 1, fingerprints: [retired.fingerprint], recoveredRecordIds: [] })}\n`,
			);
			await compactCrashIndex({ paths, now: NOW });
			expect(await fs.readFile(`${paths.index}.retired`, "utf8")).toContain(retired.fingerprint);
			return { paths, logSize: (await fs.stat(paths.crashLog)).size, retired: retired.fingerprint };
		}

		it("does not reread an unchanged crash log and keeps the reconciled index", async () => {
			const { paths, logSize } = await seeded();
			const before = await readCrashIndex(paths);
			expect(before.crashLogIdentity).toMatch(/^2:\d+:\d+:\d+:\d+$/);

			let second: CrashIndex | undefined;
			const lengths = await readLengths(async () => {
				second = await compactCrashIndex({ paths, now: NOW + 1000 });
			});

			expect(lengths).not.toContain(logSize);
			expect(second?.signatures).toEqual(before.signatures);
			// The persisted identity re-parses: the index is not quarantined as corrupt.
			const dir = await fs.readdir(path.dirname(paths.index));
			expect(dir.some(name => name.includes(".corrupt-"))).toBe(false);
			expect((await readCrashIndex(paths)).crashLogIdentity).toBe(before.crashLogIdentity);
		});

		it("rescans after the crash log is appended or reset", async () => {
			const { paths } = await seeded();
			const appended = recoverableRecord(7204, "delta store unavailable");
			await fs.appendFile(paths.crashLog, appended.text);
			const appendedSize = (await fs.stat(paths.crashLog)).size;
			const afterAppend = await readLengths(() => compactCrashIndex({ paths, now: NOW + 1000 }));
			expect(afterAppend).toContain(appendedSize);
			expect((await readCrashIndex(paths)).signatures[appended.fingerprint]?.retainedCount).toBe(1);

			const reset = recoverableRecord(7205, "echo store unavailable");
			await fs.writeFile(paths.crashLog, reset.text);
			const afterReset = await readLengths(() => compactCrashIndex({ paths, now: NOW + 2000 }));
			expect(afterReset).toContain(Buffer.byteLength(reset.text));
			const index = await readCrashIndex(paths);
			expect(index.signatures[reset.fingerprint]?.retainedCount).toBe(1);
			expect(index.signatures[appended.fingerprint]?.retainedCount).toBe(0);
		});

		it("rescans an unchanged crash log when the journal has new events", async () => {
			const { paths, logSize } = await seeded();
			const extra = recoverableRecord(7202, "bravo store unavailable");
			appendCrashEvent(occurrence(extra.fingerprint, recordId(7299), NOW + 500), paths.events);
			const lengths = await readLengths(() => compactCrashIndex({ paths, now: NOW + 1000 }));
			expect(lengths).toContain(logSize);
			expect((await readCrashIndex(paths)).signatures[extra.fingerprint]?.lifetimeCount).toBe(2);
		});

		it("does not cache the identity when only the retirement prune read fails", async () => {
			const { paths, logSize } = await seeded();
			const extra = recoverableRecord(7202, "bravo store unavailable");
			appendCrashEvent(occurrence(extra.fingerprint, recordId(7298), NOW + 500), paths.events);

			const probe = await fs.open(__filename, "r");
			const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => unknown };
			await probe.close();
			const original = proto.read;
			let logReads = 0;
			// The prune read is the first full-log read of a non-reconciled compaction; the recovery scan follows it.
			const spy = spyOn(proto, "read").mockImplementation(function (this: unknown, ...args: unknown[]) {
				if (Buffer.isBuffer(args[0]) && args[2] === logSize && ++logReads === 1) {
					return Promise.reject(Object.assign(new Error("EIO: injected prune read failure"), { code: "EIO" }));
				}
				return original.apply(this, args);
			});
			let second: CrashIndex | undefined;
			try {
				second = await compactCrashIndex({ paths, now: NOW + 1000 });
			} finally {
				spy.mockRestore();
			}

			// The recovery scan still read the log, so only the prune failed.
			expect(logReads).toBe(2);
			expect(second?.signatures[extra.fingerprint]?.lifetimeCount).toBe(2);
			expect(second?.crashLogIdentity).toBeUndefined();
			expect((await readCrashIndex(paths)).crashLogIdentity).toBeUndefined();
		});

		it("rejects a malformed persisted identity", () => {
			const raw = JSON.stringify({ ...emptyCrashIndex(), updatedAt: NOW, crashLogIdentity: "12.5:1:1:1" });
			expect(parseCrashIndex(raw, NOW)).toBeUndefined();
		});

		it("persists identity only after a successful scan (not when reconciled)", async () => {
			const paths = await tempPaths();
			const record = recoverableRecord(7200, "initial crash");
			await fs.writeFile(paths.crashLog, record.text);

			// First compaction: scan the crash log and persist the identity
			const first = await compactCrashIndex({ paths, now: NOW });
			const firstIdentity = first.crashLogIdentity;
			expect(firstIdentity).toMatch(/^2:\d+:-?\d+:-?\d+:-?\d+$/);

			// Second compaction: reconciled=true (no journal, same identity), so identity should NOT be re-read or updated
			const identityBeforeSecond = firstIdentity;
			const second = await compactCrashIndex({ paths, now: NOW + 1000 });
			// The identity is the same (it wasn't re-read or updated, just kept)
			expect(second.crashLogIdentity).toBe(identityBeforeSecond);

			// Append to the crash log: next compaction should rescan and update identity
			const appended = recoverableRecord(7201, "second crash");
			await fs.appendFile(paths.crashLog, appended.text);
			const third = await compactCrashIndex({ paths, now: NOW + 2000 });
			// Identity should be different now (size changed)
			expect(third.crashLogIdentity).not.toBe(identityBeforeSecond);
		});

		it("accepts negative filesystem timestamps in persisted identity", () => {
			// Negative nanosecond timestamps can theoretically occur on some filesystems
			const withNegativeTimestamps = {
				...emptyCrashIndex(),
				updatedAt: NOW,
				crashLogIdentity: "1024:-9223372036854775808:9223372036854775807:12345",
			};
			const parsed = parseCrashIndex(JSON.stringify(withNegativeTimestamps), NOW);
			expect(parsed).toBeDefined();
			expect(parsed?.crashLogIdentity).toBe("1024:-9223372036854775808:9223372036854775807:12345");
		});

		it("deletes identity when crash log read fails after successful stat", async () => {
			const paths = await tempPaths();
			const record = recoverableRecord(7206, "initial crash");
			await fs.writeFile(paths.crashLog, record.text);

			// First compaction: successful scan, identity persisted
			const first = await compactCrashIndex({ paths, now: NOW });
			const firstIdentity = first.crashLogIdentity;
			expect(firstIdentity).toMatch(/^2:\d+:-?\d+:-?\d+:-?\d+$/);

			// Add a journal entry so the second compaction is not reconciled
			// (reconciled state skips the crash log read entirely)
			appendCrashEvent(occurrence("test-fp", "test-event-1", NOW + 500), paths.events);

			// Track opens to the crash log file and fail reads from the second open
			// The sequence is:
			// 1. readCrashLogIdentity opens (no read, only stat for metadata)
			// 2. pruneRetiredFingerprints -> readNoFollow opens and reads (read must succeed)
			// 3. recoverAndRecomputeRetainedCounts -> readNoFollow opens and reads (read should fail)
			const crashLogHandles = new Set<unknown>();
			let crashLogOpenCount = 0;

			// Spy on fs.open to track which handles are for the crash log
			const originalOpen = fs.open;
			const openSpy = spyOn(fs, "open").mockImplementation(async (path: unknown, ...args: unknown[]) => {
				const handle = await originalOpen.apply(fs, [path, ...args] as Parameters<typeof fs.open>);
				if (typeof path === "string" && path === paths.crashLog) {
					crashLogOpenCount++;
					if (crashLogOpenCount === 2) {
						crashLogHandles.add(handle);
					}
				}
				return handle;
			});

			// Spy on FileHandle.read to fail reads from the second crash-log open
			const probe = await fs.open(__filename, "r");
			const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => unknown };
			await probe.close();
			const original = proto.read;
			const readSpy = spyOn(proto, "read").mockImplementation(function (this: unknown, ...args: unknown[]) {
				if (crashLogHandles.has(this)) {
					const err = new Error("EIO: Input/output error");
					(err as NodeJS.ErrnoException).code = "EIO";
					throw err;
				}
				return original.apply(this, args);
			});

			try {
				// Second compaction: journal forces non-reconciled, read fails during recovery, so identity should be deleted
				const second = await compactCrashIndex({ paths, now: NOW + 1000 });
				// Identity was persisted from first compaction, but deleted because content read failed
				expect(second.crashLogIdentity).toBeUndefined();
				// Verify persistence: read the index back from disk
				const persisted = await readCrashIndex(paths);
				expect(persisted.crashLogIdentity).toBeUndefined();
			} finally {
				openSpy.mockRestore();
				readSpy.mockRestore();
			}

			// Third compaction: without cached identity, must rescan (and now succeeds)
			const third = await compactCrashIndex({ paths, now: NOW + 2000 });
			expect(third.crashLogIdentity).toMatch(/^2:\d+:-?\d+:-?\d+:-?\d+$/);
		});

		it("a crash appended during the recovery scan is rescanned by the next compaction", async () => {
			const paths = await tempPaths();
			const initial = recoverableRecord(7207, "initial crash");
			await fs.writeFile(paths.crashLog, initial.text);
			await compactCrashIndex({ paths, now: NOW });
			appendCrashEvent(occurrence(initial.fingerprint, recordId(7297), NOW + 500), paths.events);
			const logSize = (await fs.stat(paths.crashLog)).size;
			const late = recoverableRecord(7208, "late crash");

			const probe = await fs.open(__filename, "r");
			const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => unknown };
			await probe.close();
			const original = proto.read;
			let appended = false;
			// The recovery scan sized its read from the pre-append stat, so it never sees the late record.
			const spy = spyOn(proto, "read").mockImplementation(async function (this: unknown, ...args: unknown[]) {
				if (!appended && Buffer.isBuffer(args[0]) && args[2] === logSize) {
					appended = true;
					await fs.appendFile(paths.crashLog, late.text);
				}
				return original.apply(this, args);
			});
			let second: CrashIndex | undefined;
			try {
				second = await compactCrashIndex({ paths, now: NOW + 1000 });
			} finally {
				spy.mockRestore();
			}
			expect(appended).toBe(true);
			expect(second?.signatures[late.fingerprint]).toBeUndefined();

			// No journal input: only an identity mismatch makes this compaction read the log again.
			const third = await compactCrashIndex({ paths, now: NOW + 2000 });
			expect(third.signatures[late.fingerprint]?.retainedCount).toBe(1);
		});

		it("deferred records (future timestamp) are eventually recovered when time advances past the deferral window", async () => {
			const paths = await tempPaths();
			const futureTime = NOW + 50 * 60 * 60 * 1000; // 50 hours in the future (beyond MAX_FUTURE_SKEW_MS of 24h)
			const deferred = recoverableRecord(1000, "deferred future crash", new Date(futureTime).toISOString());

			// Write the crash log with a future-timestamped record
			await fs.writeFile(paths.crashLog, deferred.text);

			// At NOW, the record is deferred (timestamp is > NOW + MAX_FUTURE_SKEW_MS)
			const firstCompact = await compactCrashIndex({ paths, now: NOW });
			expect(firstCompact.signatures[deferred.fingerprint]).toBeUndefined(); // Record should NOT be recovered yet
			expect(firstCompact.crashLogIdentity).toBeUndefined(); // Identity should NOT be cached due to deferred records

			// At NOW+24h, the record is still deferred (50-24=26h still in the future)
			const secondCompact = await compactCrashIndex({ paths, now: NOW + 24 * 60 * 60 * 1000 });
			expect(secondCompact.signatures[deferred.fingerprint]).toBeUndefined(); // Still deferred
			expect(secondCompact.crashLogIdentity).toBeUndefined(); // Still not cached due to deferred records

			// At NOW+50h, the record is no longer deferred (timestamp is in the past now)
			// With no journal input and the log unchanged, the identity should now be cached.
			const thirdCompact = await compactCrashIndex({ paths, now: NOW + 50 * 60 * 60 * 1000 });
			expect(thirdCompact.signatures[deferred.fingerprint]?.retainedCount).toBe(1); // Record should NOW be recovered
			expect(thirdCompact.signatures[deferred.fingerprint]?.lifetimeCount).toBe(1);
			expect(thirdCompact.crashLogIdentity).toBeDefined(); // Now identity should be cached (no more deferred records)
		});

		it("rescans once over an identity cached by a build that ignored deferred records", async () => {
			const paths = await tempPaths();
			const futureTime = NOW + 50 * 60 * 60 * 1000;
			const deferred = recoverableRecord(1001, "deferred before upgrade", new Date(futureTime).toISOString());
			await fs.writeFile(paths.crashLog, deferred.text);
			const index = await compactCrashIndex({ paths, now: NOW });
			expect(index.signatures[deferred.fingerprint]).toBeUndefined();
			// The pre-#7759 build cached its unprefixed identity over the deferred record.
			const stat = await fs.stat(paths.crashLog, { bigint: true });
			const preFixIdentity = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
			await fs.writeFile(paths.index, `${JSON.stringify({ ...index, crashLogIdentity: preFixIdentity })}\n`);
			expect((await readCrashIndex(paths)).crashLogIdentity).toBe(preFixIdentity);

			// Unchanged log, no journal input: only the identity version forces the rescan.
			const upgraded = await compactCrashIndex({ paths, now: futureTime });
			expect(upgraded.signatures[deferred.fingerprint]?.retainedCount).toBe(1);
			expect(upgraded.crashLogIdentity).toMatch(/^2:/);
		});
	});
});

describe("parseCrashIndex", () => {
	const valid = {
		version: 1,
		updatedAt: NOW,
		lastNudgedAt: 0,
		overflow: false,
		recentEventIds: [recordId(1)],
		recentJournalDigests: [],
		recoveredRecordIds: [],
		retiredFingerprints: [],
		signatures: {
			[fingerprintFor(1)]: {
				fpv: 1,
				errorName: "Error",
				messageClass: "boom",
				lifetimeCount: 2,
				retainedCount: 1,
				firstSeen: NOW - 1000,
				lastSeen: NOW,
				lastRecordId: recordId(1),
			},
		},
	};

	it("accepts a well-formed index", () => {
		expect(parseCrashIndex(JSON.stringify(valid), NOW)?.signatures[fingerprintFor(1)]?.lifetimeCount).toBe(2);
	});

	it("accepts a maximum-sized legacy entry while deriving its relay watermark", () => {
		const legacyEntry = {
			...valid.signatures[fingerprintFor(1)],
			messageClass: "x".repeat(512),
			commentedIssues: [
				`https://github.com/Yeachan-Heo/gajae-code/issues/${"x".repeat(180)}`,
				`https://x/${"y".repeat(50)}`,
			],
		};
		const legacySize = Buffer.byteLength(JSON.stringify(legacyEntry), "utf8");
		const upgradedSize = Buffer.byteLength(
			JSON.stringify({ ...legacyEntry, lastAppendRecordId: legacyEntry.lastRecordId }),
			"utf8",
		);
		expect(legacySize).toBeLessThanOrEqual(CRASH_INDEX_ENTRY_MAX_BYTES);
		expect(upgradedSize).toBeGreaterThan(CRASH_INDEX_ENTRY_MAX_BYTES);

		const parsed = parseCrashIndex(
			JSON.stringify({ ...valid, signatures: { [fingerprintFor(1)]: legacyEntry } }),
			NOW,
		);
		expect(parsed?.signatures[fingerprintFor(1)]).toBeDefined();
		expect(parsed?.signatures[fingerprintFor(1)]?.lastAppendRecordId).toBeUndefined();
	});

	it.each([
		["unknown top-level key", { ...valid, extra: 1 }],
		[
			"unknown entry key",
			{ ...valid, signatures: { [fingerprintFor(1)]: { ...valid.signatures[fingerprintFor(1)], evil: 1 } } },
		],
		["bad fingerprint alphabet", { ...valid, signatures: { ZZZ: valid.signatures[fingerprintFor(1)] } }],
		[
			"future timestamp",
			{
				...valid,
				signatures: { [fingerprintFor(1)]: { ...valid.signatures[fingerprintFor(1)], lastSeen: NOW + 1e12 } },
			},
		],
		[
			"negative count",
			{
				...valid,
				signatures: { [fingerprintFor(1)]: { ...valid.signatures[fingerprintFor(1)], lifetimeCount: -1 } },
			},
		],
		[
			"retained above lifetime",
			{
				...valid,
				signatures: { [fingerprintFor(1)]: { ...valid.signatures[fingerprintFor(1)], retainedCount: 99 } },
			},
		],
		[
			"control characters",
			{
				...valid,
				signatures: { [fingerprintFor(1)]: { ...valid.signatures[fingerprintFor(1)], messageClass: "a\u0000b" } },
			},
		],
	])("rejects %s", (_label, hostile) => {
		expect(parseCrashIndex(JSON.stringify(hostile), NOW)).toBeUndefined();
	});

	it("refuses prototype-polluting keys", () => {
		const raw = `{"version":1,"updatedAt":${NOW},"lastNudgedAt":0,"overflow":false,"recentEventIds":[],"signatures":{},"__proto__":{"polluted":true}}`;
		const parsed = parseCrashIndex(raw, NOW);
		expect(parsed).toBeDefined();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.getPrototypeOf(parsed?.signatures ?? {})).toBeNull();
	});
});

describe("listCrashSignatures", () => {
	it("orders signatures newest-first", async () => {
		const paths = await tempPaths();
		appendCrashEvent(occurrence(fingerprintFor(10), recordId(1), NOW - 5000), paths.events);
		appendCrashEvent(occurrence(fingerprintFor(11), recordId(2), NOW), paths.events);
		const index = await compactCrashIndex({ paths, now: NOW });
		expect(listCrashSignatures(index).map(signature => signature.fingerprint)).toEqual([
			fingerprintFor(11),
			fingerprintFor(10),
		]);
	});
});

describe("relayed crash events", () => {
	const fingerprint = fingerprintFor(70);
	const eventId = "0123456789abcdef0123456789abcdef";

	it("round-trips all relayed fields through the journal format", () => {
		const recordId = "1".repeat(16);
		const line = formatCrashEventLine({ kind: "relayed", fingerprint, at: NOW, eventId, recordId });

		expect(parseCrashEventLine(line)).toEqual({ kind: "relayed", fingerprint, at: NOW, eventId, recordId });
	});

	it("accepts a legacy relayed journal line without a record id", () => {
		const line = `gjc-crash-event.v1 ${JSON.stringify({ k: "relayed", fp: fingerprint, at: NOW, e: eventId })}\n`;
		expect(parseCrashEventLine(line)).toEqual({ kind: "relayed", fingerprint, at: NOW, eventId });
	});

	it("applies a legacy relayed line as lastSeen coverage without dropping the watermark", () => {
		const index = parseCrashIndex(
			JSON.stringify({
				version: 1,
				updatedAt: NOW,
				lastNudgedAt: 0,
				overflow: false,
				recentEventIds: [],
				signatures: {
					[fingerprint]: {
						fpv: 1,
						errorName: "Error",
						messageClass: "boom",
						lifetimeCount: 1,
						retainedCount: 0,
						firstSeen: NOW,
						lastSeen: NOW,
						lastRecordId: recordId(70),
					},
				},
			}),
			NOW,
		);
		expect(index).toBeDefined();
		if (!index) return;
		expect(applyCrashEvent(index, { kind: "relayed", fingerprint, at: NOW, eventId }, NOW)).toBe(true);
		expect(index.signatures[fingerprint]?.relayedAt).toBe(NOW);
		expect(index.signatures[fingerprint]?.relayedRecordId).toBe(recordId(70));
	});

	it.each([
		["wrong length", "0123456789abcdef0123456789abcde"],
		["uppercase hex", "0123456789ABCDEF0123456789ABCDEF"],
		["non-hex", "0123456789abcdef0123456789abcdeg"],
	])("rejects a relayed event id with %s", (_label, malformedEventId) => {
		const line = `${"gjc-crash-event.v1"} ${JSON.stringify({ k: "relayed", fp: fingerprint, at: NOW, e: malformedEventId })}\n`;

		expect(parseCrashEventLine(line)).toBeUndefined();
	});

	it("records relays monotonically for an existing signature", () => {
		const index = parseCrashIndex(
			JSON.stringify({
				version: 1,
				updatedAt: NOW,
				lastNudgedAt: 0,
				overflow: false,
				recentEventIds: [],
				signatures: {
					[fingerprint]: {
						fpv: 1,
						errorName: "Error",
						messageClass: "boom",
						lifetimeCount: 1,
						retainedCount: 0,
						firstSeen: NOW,
						lastSeen: NOW,
						lastRecordId: recordId(70),
					},
				},
			}),
			NOW,
		);
		expect(index).toBeDefined();
		if (!index) return;

		const relay = { kind: "relayed" as const, fingerprint, at: NOW, eventId, recordId: recordId(1) };
		expect(applyCrashEvent(index, relay, NOW)).toBe(true);
		expect(index.signatures[fingerprint]?.relayedAt).toBe(NOW);
		expect(applyCrashEvent(index, relay, NOW)).toBe(false);
		expect(applyCrashEvent(index, { ...relay, at: NOW - 1 }, NOW)).toBe(false);
		expect(index.signatures[fingerprint]?.relayedAt).toBe(NOW);
	});

	it("does not create a signature for an unknown relay", () => {
		const index = parseCrashIndex(
			JSON.stringify({
				version: 1,
				updatedAt: NOW,
				lastNudgedAt: 0,
				overflow: false,
				recentEventIds: [],
				signatures: {},
			}),
			NOW,
		);
		expect(index).toBeDefined();
		if (!index) return;

		expect(
			applyCrashEvent(index, { kind: "relayed", fingerprint, at: NOW, eventId, recordId: recordId(1) }, NOW),
		).toBe(false);
		expect(index.signatures[fingerprint]).toBeUndefined();
	});

	it("accepts relayedAt and rejects an out-of-range value in the index", () => {
		const entry = {
			fpv: 1,
			errorName: "Error",
			messageClass: "boom",
			lifetimeCount: 1,
			retainedCount: 0,
			firstSeen: NOW,
			lastSeen: NOW,
			lastRecordId: recordId(71),
			relayedAt: NOW,
		};
		const valid = {
			version: 1,
			updatedAt: NOW,
			lastNudgedAt: 0,
			overflow: false,
			recentEventIds: [],
			signatures: { [fingerprint]: entry },
		};

		expect(parseCrashIndex(JSON.stringify(valid), NOW)?.signatures[fingerprint]?.relayedAt).toBe(NOW);
		expect(
			parseCrashIndex(
				JSON.stringify({
					...valid,
					signatures: { [fingerprint]: { ...entry, relayedAt: NOW + 1e12 } },
				}),
				NOW,
			),
		).toBeUndefined();
	});
});
