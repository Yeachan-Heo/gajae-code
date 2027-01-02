import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import * as native from "@gajae-code/natives";
import { safeRm } from "../../../../scripts/safe-cleanup";
import {
	HANDOFF_JOURNAL_MAX_RECEIPT_BYTES,
	HandoffJournal,
	type HandoffJournalBindings,
	HandoffJournalError,
	type HandoffJournalErrorCode,
	type HandoffJournalMutationKind,
	type HandoffJournalTransitionTarget,
} from "../../src/sdk";

const tempRoots: string[] = [];

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(root => safeRm(root, { recursive: true, force: true })));
});

async function makeJournal(): Promise<{ directory: string; journal: HandoffJournal }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-handoff-journal-"));
	tempRoots.push(root);
	const directory = path.join(root, "journal");
	return { directory, journal: new HandoffJournal({ directory }) };
}

const REVIEWED_DIGEST = "a".repeat(64);

function makeBindings(overrides: Partial<HandoffJournalBindings> = {}): HandoffJournalBindings {
	return {
		transferId: "transfer-001",
		sourceId: "source-001",
		targetId: "target-002",
		reviewedDigest: REVIEWED_DIGEST,
		destinationWorktreeId: "worktree-opaque-7f3a",
		destinationSessionId: "session-preallocated-01",
		...overrides,
	};
}

async function captureError(operation: () => Promise<unknown>): Promise<HandoffJournalError> {
	try {
		await operation();
	} catch (error) {
		if (error instanceof HandoffJournalError) return error;
		throw error;
	}
	throw new Error("Expected operation to reject");
}

async function expectCode(operation: () => Promise<unknown>, code: HandoffJournalErrorCode): Promise<void> {
	const error = await captureError(operation);
	expect(error.name).toBe("HandoffJournalError");
	expect(error.code).toBe(code);
}

async function receiptFileNames(directory: string): Promise<string[]> {
	const entries = await fs.readdir(directory);
	return entries.filter(entry => /^[0-9a-f]{64}\.json$/.test(entry)).sort();
}

describe("HandoffJournal", () => {
	it("is opt-in and creates nothing on construction, read, or list", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings();

		expect(await journal.read(input.transferId)).toBeUndefined();
		expect(await journal.list()).toEqual([]);
		expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined();
	});

	it("binds immutable metadata and rejects invalid or payload-bearing inputs", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings();

		expect(() => new HandoffJournal({ directory: "relative/journal" })).toThrow(HandoffJournalError);
		expect(() => new HandoffJournal({ directory: path.join(path.parse(directory).root, "journal") })).toThrow(
			HandoffJournalError,
		);
		await expectCode(() => journal.prepare(makeBindings({ reviewedDigest: "A".repeat(64) })), "invalid_input");
		await expectCode(() => journal.prepare(makeBindings({ reviewedDigest: "a".repeat(63) })), "invalid_input");
		await expectCode(
			() => journal.prepare(makeBindings({ reviewedDigest: `${REVIEWED_DIGEST}\n` })),
			"invalid_input",
		);
		await expectCode(
			() => journal.prepare(makeBindings({ destinationWorktreeId: "/tmp/worktree" })),
			"invalid_input",
		);
		await expectCode(
			() => journal.prepare(makeBindings({ destinationWorktreeId: "worktree/branch" })),
			"invalid_input",
		);
		await expectCode(() => journal.prepare(makeBindings({ destinationWorktreeId: "..\\worktree" })), "invalid_input");
		await expectCode(() => journal.prepare(makeBindings({ sourceId: "bad\u0000id" })), "invalid_input");
		await expectCode(() => journal.prepare(makeBindings({ transferId: "" })), "invalid_input");

		const payloadBearing = {
			...makeBindings(),
			credential: "secret-token",
			payload: "transcript text",
		} as unknown as HandoffJournalBindings;
		await expectCode(() => journal.prepare(payloadBearing), "invalid_input");

		expect(await journal.list()).toEqual([]);
		expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined();

		const prepared = await journal.prepare(input);
		expect(prepared.kind).toBe("created");
		expect(prepared.receipt).toMatchObject({
			version: 1,
			...input,
			state: "prepared",
			revision: 1,
		});
		expect(prepared.receipt.createdAt).toBe(prepared.receipt.updatedAt);

		const [receiptFileName] = await receiptFileNames(directory);
		expect(receiptFileName).toBeDefined();
		const receiptFile = path.join(directory, receiptFileName!);
		const rawText = await Bun.file(receiptFile).text();
		const rawRecord = JSON.parse(rawText) as Record<string, unknown>;
		expect(Object.keys(rawRecord).sort()).toEqual(
			[
				"version",
				"transferId",
				"sourceId",
				"targetId",
				"reviewedDigest",
				"destinationWorktreeId",
				"destinationSessionId",
				"state",
				"revision",
				"createdAt",
				"updatedAt",
			].sort(),
		);
		expect(rawText).not.toContain("secret-token");
		expect(rawText).not.toContain("transcript text");

		if (process.platform !== "win32") {
			expect((await fs.stat(receiptFile)).mode & 0o777).toBe(0o600);
			expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
		}
	});

	it("rejects unpaired UTF-16 surrogates in identifiers without aliasing U+FFFD", async () => {
		const { directory, journal } = await makeJournal();
		const identifierFields = [
			"transferId",
			"sourceId",
			"targetId",
			"destinationWorktreeId",
			"destinationSessionId",
		] as const;
		for (const field of identifierFields) {
			for (const value of ["\ud800", "\udc00", "\ud800x"]) {
				await expectCode(() => journal.prepare(Object.assign(makeBindings(), { [field]: value })), "invalid_input");
			}
		}
		await expectCode(() => journal.read("\ud800"), "invalid_input");
		await expectCode(() => journal.beginApplying("\ud800"), "invalid_input");
		expect(await journal.list()).toEqual([]);
		expect(await fs.stat(directory).catch(() => undefined)).toBeUndefined();

		const replacement = await journal.prepare(makeBindings({ transferId: "\ufffd" }));
		expect(replacement.kind).toBe("created");
		const paired = await journal.prepare(makeBindings({ transferId: "transfer-\ud83d\ude00" }));
		expect(paired.kind).toBe("created");
		expect(await journal.read("\ufffd")).toEqual(replacement.receipt);
		expect(await receiptFileNames(directory)).toHaveLength(2);
	});

	it("enforces the success chain and treats repeated attempts as idempotent duplicates", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings();

		const prepared = await journal.prepare(input);
		const duplicatePrepare = await journal.prepare(input);
		expect(duplicatePrepare.kind).toBe("duplicate");
		expect(duplicatePrepare.receipt).toEqual(prepared.receipt);
		await expectCode(() => journal.prepare(makeBindings({ targetId: "target-other" })), "conflict");
		expect(await journal.read(input.transferId)).toEqual(prepared.receipt);

		const applying = await journal.beginApplying(input.transferId);
		expect(applying.kind).toBe("transitioned");
		expect(applying.receipt).toMatchObject({ state: "applying", revision: 2 });
		expect(applying.receipt.updatedAt).toBeGreaterThan(prepared.receipt.updatedAt);

		const duplicateApplying = await journal.beginApplying(input.transferId);
		expect(duplicateApplying.kind).toBe("duplicate");
		expect(duplicateApplying.receipt).toEqual(applying.receipt);

		const restored = await journal.recordRestored(input.transferId);
		expect(restored.kind).toBe("transitioned");
		expect(restored.receipt).toMatchObject({ state: "restored", revision: 3 });

		const verified = await journal.recordVerified(input.transferId);
		expect(verified.kind).toBe("transitioned");
		expect(verified.receipt).toMatchObject({ state: "verified", revision: 4 });

		const completed = await journal.complete(input.transferId);
		expect(completed.kind).toBe("transitioned");
		expect(completed.receipt).toMatchObject({ state: "completed", revision: 5 });

		expect(await journal.complete(input.transferId)).toEqual({
			kind: "duplicate",
			receipt: completed.receipt,
		});
		expect(await journal.recordRestored(input.transferId)).toEqual({
			kind: "duplicate",
			receipt: completed.receipt,
		});
		expect(await journal.beginApplying(input.transferId)).toEqual({
			kind: "duplicate",
			receipt: completed.receipt,
		});

		const restarted = new HandoffJournal({ directory });
		expect(await restarted.read(input.transferId)).toEqual(completed.receipt);
		expect(await restarted.list()).toEqual([completed.receipt]);
	});

	it("rejects skipped transitions without mutating the receipt", async () => {
		const { journal } = await makeJournal();
		const input = makeBindings();
		await journal.prepare(input);

		await expectCode(() => journal.recordRestored(input.transferId), "illegal_transition");
		await expectCode(() => journal.recordVerified(input.transferId), "illegal_transition");
		await expectCode(() => journal.complete(input.transferId), "illegal_transition");
		expect(await journal.read(input.transferId)).toMatchObject({ state: "prepared", revision: 1 });

		await journal.beginApplying(input.transferId);
		await expectCode(() => journal.recordVerified(input.transferId), "illegal_transition");
		await expectCode(() => journal.complete(input.transferId), "illegal_transition");
		expect(await journal.read(input.transferId)).toMatchObject({ state: "applying", revision: 2 });

		await expectCode(
			() => journal.transition(input.transferId, "prepared" as unknown as HandoffJournalTransitionTarget),
			"invalid_input",
		);
		await expectCode(() => journal.transition("missing-transfer", "applying"), "not_found");
		await expectCode(() => journal.read(""), "invalid_input");
	});

	it("records known rollback as terminal and refuses reuse or ambiguous reclassification", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings();
		await journal.prepare(input);
		await journal.beginApplying(input.transferId);

		const rolledBack = await journal.rollback(input.transferId);
		expect(rolledBack.kind).toBe("transitioned");
		expect(rolledBack.receipt).toMatchObject({ state: "rolled_back", revision: 3 });
		expect(await journal.rollback(input.transferId)).toEqual({
			kind: "duplicate",
			receipt: rolledBack.receipt,
		});

		for (const operation of [
			() => journal.beginApplying(input.transferId),
			() => journal.recordRestored(input.transferId),
			() => journal.complete(input.transferId),
			() => journal.markUnknown(input.transferId),
		]) {
			await expectCode(operation, "terminal_state");
		}

		expect(await journal.prepare(input)).toEqual({
			kind: "duplicate",
			receipt: rolledBack.receipt,
		});
		await expectCode(() => journal.prepare(makeBindings({ destinationSessionId: "other-session" })), "conflict");

		const restarted = new HandoffJournal({ directory });
		expect(await restarted.read(input.transferId)).toEqual(rolledBack.receipt);

		const early = makeBindings({ transferId: "transfer-early" });
		await journal.prepare(early);
		expect((await journal.rollback(early.transferId)).receipt).toMatchObject({
			state: "rolled_back",
			revision: 2,
		});
	});

	it("keeps ambiguous outcomes unknown and never silently retries them across restart", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-unknown" });
		await journal.prepare(input);
		await journal.beginApplying(input.transferId);

		const unknown = await journal.markUnknown(input.transferId);
		expect(unknown.kind).toBe("transitioned");
		expect(unknown.receipt).toMatchObject({ state: "unknown", revision: 3 });
		expect(await journal.markUnknown(input.transferId)).toEqual({
			kind: "duplicate",
			receipt: unknown.receipt,
		});

		for (const operation of [
			() => journal.beginApplying(input.transferId),
			() => journal.recordRestored(input.transferId),
			() => journal.recordVerified(input.transferId),
			() => journal.complete(input.transferId),
			() => journal.rollback(input.transferId),
		]) {
			await expectCode(operation, "outcome_unknown");
		}

		const replayPrepare = await journal.prepare(input);
		expect(replayPrepare).toEqual({ kind: "duplicate", receipt: unknown.receipt });
		expect(replayPrepare.receipt.state).toBe("unknown");

		const restarted = new HandoffJournal({ directory });
		expect(await restarted.read(input.transferId)).toEqual(unknown.receipt);
		await expectCode(() => restarted.beginApplying(input.transferId), "outcome_unknown");
		await expectCode(
			() => restarted.prepare(makeBindings({ transferId: input.transferId, targetId: "target-other" })),
			"conflict",
		);
		expect((await restarted.read(input.transferId))?.revision).toBe(3);
	});

	it("fails closed on corrupt, oversized, or foreign persisted receipts", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-corrupt" });
		await journal.prepare(input);

		const [receiptFileName] = await receiptFileNames(directory);
		expect(receiptFileName).toBeDefined();
		const receiptFile = path.join(directory, receiptFileName!);
		const originalRaw = await Bun.file(receiptFile).text();
		const originalRecord = JSON.parse(originalRaw) as Record<string, unknown>;

		const malformed = "{not valid json";
		await Bun.write(receiptFile, malformed);
		await expectCode(() => journal.read(input.transferId), "corrupt_receipt");
		await expectCode(() => journal.prepare(input), "corrupt_receipt");
		await expectCode(() => journal.beginApplying(input.transferId), "corrupt_receipt");
		expect(await Bun.file(receiptFile).text()).toBe(malformed);

		await Bun.write(receiptFile, `${JSON.stringify({ ...originalRecord, credential: "secret-token" })}\n`);
		await expectCode(() => journal.read(input.transferId), "corrupt_receipt");

		await Bun.write(receiptFile, `${JSON.stringify({ ...originalRecord, transferId: "foreign-transfer" })}\n`);
		await expectCode(() => journal.read(input.transferId), "corrupt_receipt");

		for (const field of [
			"transferId",
			"sourceId",
			"targetId",
			"destinationWorktreeId",
			"destinationSessionId",
		] as const) {
			await Bun.write(receiptFile, `${JSON.stringify({ ...originalRecord, [field]: "\ud800" })}\n`);
			await expectCode(() => journal.read(input.transferId), "corrupt_receipt");
			await expectCode(() => journal.list(), "corrupt_receipt");
			await expectCode(() => journal.prepare(input), "corrupt_receipt");
		}
		await Bun.write(
			receiptFile,
			`${JSON.stringify({ ...originalRecord, reviewedDigest: `${REVIEWED_DIGEST}\n` })}\n`,
		);
		await expectCode(() => journal.read(input.transferId), "corrupt_receipt");

		await Bun.write(receiptFile, "x".repeat(HANDOFF_JOURNAL_MAX_RECEIPT_BYTES + 1));
		await expectCode(() => journal.read(input.transferId), "corrupt_receipt");
		await expectCode(() => journal.list(), "corrupt_receipt");
	});

	it("removes stale per-transfer staging siblings and preserves unrelated files before writing", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-staging-cleanup" });
		const receiptFileName = `${crypto.createHash("sha256").update(input.transferId, "utf8").digest("hex")}.json`;
		const otherReceiptFileName = `${crypto
			.createHash("sha256")
			.update("transfer-staging-other", "utf8")
			.digest("hex")}.json`;
		await fs.mkdir(directory, { mode: 0o700 });

		const staleNames = Array.from(
			{ length: 4 },
			(_, index) => `${receiptFileName}.${1000 + index}.${crypto.randomUUID()}.tmp`,
		);
		const preservedNames = [
			"unrelated.txt",
			`${receiptFileName}.${process.pid}.not-a-uuid.tmp`,
			`${receiptFileName}.not-a-pid.${crypto.randomUUID()}.tmp`,
			`${receiptFileName}.${process.pid}.${crypto.randomUUID()}.tmp.bak`,
			`${otherReceiptFileName}.${process.pid}.${crypto.randomUUID()}.tmp`,
		];
		for (const name of staleNames) await Bun.write(path.join(directory, name), "stale staged receipt");
		for (const name of preservedNames) await Bun.write(path.join(directory, name), `keep:${name}`);

		const prepared = await journal.prepare(input);
		expect(prepared.kind).toBe("created");
		for (const name of staleNames) {
			expect(await fs.stat(path.join(directory, name)).catch(() => undefined)).toBeUndefined();
		}
		for (const name of preservedNames) {
			expect(await Bun.file(path.join(directory, name)).text()).toBe(`keep:${name}`);
		}

		const repeatedStaleNames = Array.from(
			{ length: 3 },
			(_, index) => `${receiptFileName}.${2000 + index}.${crypto.randomUUID()}.tmp`,
		);
		for (const name of repeatedStaleNames) await Bun.write(path.join(directory, name), "killed writer");
		const applying = await journal.beginApplying(input.transferId);
		expect(applying.kind).toBe("transitioned");
		expect(applying.receipt).toMatchObject({ state: "applying", revision: 2 });
		for (const name of repeatedStaleNames) {
			expect(await fs.stat(path.join(directory, name)).catch(() => undefined)).toBeUndefined();
		}
		for (const name of preservedNames) {
			expect(await Bun.file(path.join(directory, name)).text()).toBe(`keep:${name}`);
		}
		expect(await journal.list()).toEqual([applying.receipt]);
	});

	it("refuses unsafe symlinked or multiply linked staging siblings without deleting them", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-staging-unsafe" });
		const prepared = await journal.prepare(input);
		const [receiptFileName] = await receiptFileNames(directory);
		expect(receiptFileName).toBeDefined();
		const root = path.dirname(directory);
		const safeStalePath = path.join(directory, `${receiptFileName}.${process.pid}.${crypto.randomUUID()}.tmp`);
		await Bun.write(safeStalePath, "safe stale");

		const hardLinkSource = path.join(root, "hardlink-source");
		const hardLinkStaging = path.join(directory, `${receiptFileName}.${process.pid}.${crypto.randomUUID()}.tmp`);
		await Bun.write(hardLinkSource, "shared content");
		await fs.link(hardLinkSource, hardLinkStaging);
		await expectCode(() => journal.beginApplying(input.transferId), "corrupt_receipt");
		expect((await fs.lstat(hardLinkStaging)).nlink).toBe(2);
		expect(await Bun.file(safeStalePath).text()).toBe("safe stale");
		expect(await Bun.file(hardLinkSource).text()).toBe("shared content");
		expect(await journal.read(input.transferId)).toEqual(prepared.receipt);
		await fs.unlink(hardLinkStaging);

		if (process.platform !== "win32") {
			const symlinkTarget = path.join(root, "symlink-target");
			const symlinkStaging = path.join(directory, `${receiptFileName}.${process.pid}.${crypto.randomUUID()}.tmp`);
			await Bun.write(symlinkTarget, "symlink target");
			await fs.symlink(symlinkTarget, symlinkStaging, "file");
			await expectCode(() => journal.beginApplying(input.transferId), "corrupt_receipt");
			expect((await fs.lstat(symlinkStaging)).isSymbolicLink()).toBe(true);
			expect(await Bun.file(safeStalePath).text()).toBe("safe stale");
			expect(await Bun.file(symlinkTarget).text()).toBe("symlink target");
			expect(await journal.read(input.transferId)).toEqual(prepared.receipt);
			await fs.unlink(symlinkStaging);
		}

		const applying = await journal.beginApplying(input.transferId);
		expect(applying.kind).toBe("transitioned");
		expect(await fs.stat(safeStalePath).catch(() => undefined)).toBeUndefined();
		expect(await fs.stat(hardLinkSource).catch(() => undefined)).toBeDefined();
	});

	it("serializes concurrent attempts within one process", async () => {
		const { journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-in-process" });

		const prepares = await Promise.all(Array.from({ length: 8 }, () => journal.prepare(input)));
		expect(prepares.filter(result => result.kind === "created")).toHaveLength(1);
		expect(prepares.filter(result => result.kind === "duplicate")).toHaveLength(7);
		expect(await journal.read(input.transferId)).toEqual(prepares[0]?.receipt);

		const applies = await Promise.all(Array.from({ length: 8 }, () => journal.beginApplying(input.transferId)));
		expect(applies.filter(result => result.kind === "transitioned")).toHaveLength(1);
		expect(applies.filter(result => result.kind === "duplicate")).toHaveLength(7);
		for (const result of applies) expect(result.receipt).toMatchObject({ state: "applying", revision: 2 });
		expect((await journal.read(input.transferId))?.revision).toBe(2);
	});

	it("uses the native Windows directory-entry barrier on every mutation", async () => {
		const { directory, journal } = await makeJournal();
		const parent = path.dirname(directory);
		const input = makeBindings({ transferId: "transfer-windows-barrier" });
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const events: string[] = [];
		const barrierSpy = spyOn(native, "flushDirectoryEntryPath").mockImplementation(target => {
			events.push(target === directory ? "barrier:receipt" : target === parent ? "barrier:parent" : "barrier:other");
			return { ok: true };
		});
		const realRename = fs.rename.bind(fs);
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			events.push("rename");
			return await realRename(from, to);
		});
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const prepared = await journal.prepare(input);
			expect(prepared.kind).toBe("created");
			expect(events).toEqual(["barrier:parent", "rename", "barrier:receipt"]);
			expect(barrierSpy).toHaveBeenCalledWith(parent);
			expect(barrierSpy).toHaveBeenCalledWith(directory);

			events.length = 0;
			const applying = await journal.beginApplying(input.transferId);
			expect(applying.kind).toBe("transitioned");
			expect(events).toEqual(["barrier:parent", "rename", "barrier:receipt"]);
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			renameSpy.mockRestore();
			barrierSpy.mockRestore();
		}
	});

	it("reports a failed native Windows directory-entry barrier as write_uncertain", async () => {
		const { directory, journal } = await makeJournal();
		const parent = path.dirname(directory);
		const input = makeBindings({ transferId: "transfer-windows-barrier-fail" });
		await journal.prepare(input);
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const calls: string[] = [];
		const barrierSpy = spyOn(native, "flushDirectoryEntryPath").mockImplementation(target => {
			calls.push(target);
			return target === directory ? { ok: false, code: "injected_barrier_failure" } : { ok: true };
		});
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			await expectCode(() => journal.beginApplying(input.transferId), "write_uncertain");
			expect(calls).toEqual([parent, directory]);
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			barrierSpy.mockRestore();
		}
	});

	it("re-establishes parent durability after a failed initial barrier on retry and restart", async () => {
		const { directory, journal } = await makeJournal();
		const parent = path.dirname(directory);
		const input = makeBindings({ transferId: "transfer-windows-parent-barrier-retry" });
		let failParentBarrier = true;
		const parentBarrierCalls: string[] = [];
		const open = fs.open.bind(fs);
		const flush = native.flushDirectoryEntryPath;
		const barrierSpy =
			process.platform === "win32"
				? spyOn(native, "flushDirectoryEntryPath").mockImplementation(target => {
						if (target === parent) {
							parentBarrierCalls.push(target);
							if (failParentBarrier) return { ok: false, code: "injected_parent_barrier_failure" };
						}
						return flush(target);
					})
				: spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
						if (target === parent) {
							parentBarrierCalls.push(parent);
							if (failParentBarrier) throw new Error("injected_parent_barrier_failure");
						}
						return open(target, flags, mode);
					});
		try {
			await expectCode(() => journal.prepare(input), "io_failed");
			expect((await fs.lstat(directory)).isDirectory()).toBe(true);
			expect(await journal.read(input.transferId)).toBeUndefined();

			failParentBarrier = false;
			parentBarrierCalls.length = 0;
			const restarted = new HandoffJournal({ directory });
			const concurrent = new HandoffJournal({ directory });
			const retried = await Promise.all([restarted.prepare(input), concurrent.prepare(input)]);
			expect(retried.filter(result => result.kind === "created")).toHaveLength(1);
			expect(retried.filter(result => result.kind === "duplicate")).toHaveLength(1);
			expect(parentBarrierCalls).toEqual([parent, parent]);
			expect((await restarted.read(input.transferId))?.state).toBe("prepared");

			failParentBarrier = true;
			parentBarrierCalls.length = 0;
			await expectCode(() => restarted.beginApplying(input.transferId), "io_failed");
			expect(parentBarrierCalls).toEqual([parent]);
			expect((await restarted.read(input.transferId))?.state).toBe("prepared");

			failParentBarrier = false;
			parentBarrierCalls.length = 0;
			const applying = await restarted.beginApplying(input.transferId);
			expect(applying.kind).toBe("transitioned");
			expect(parentBarrierCalls).toEqual([parent]);
			expect((await restarted.read(input.transferId))?.state).toBe("applying");
		} finally {
			barrierSpy.mockRestore();
		}
	});

	it("requires a pre-existing real parent and does not create missing ancestors", async () => {
		const { directory } = await makeJournal();
		const root = path.dirname(directory);
		const missingParent = path.join(root, "missing-parent");
		const journal = new HandoffJournal({ directory: path.join(missingParent, "journal") });

		await expectCode(() => journal.prepare(makeBindings()), "io_failed");
		expect(await fs.stat(missingParent).catch(() => undefined)).toBeUndefined();
		expect(await fs.stat(path.join(missingParent, "journal")).catch(() => undefined)).toBeUndefined();

		if (process.platform === "win32") return;
		const realParent = path.join(root, "real-parent");
		const linkedParent = path.join(root, "linked-parent");
		await fs.mkdir(realParent);
		await fs.symlink(realParent, linkedParent, "dir");
		const linkedJournal = new HandoffJournal({ directory: path.join(linkedParent, "journal") });
		await expectCode(() => linkedJournal.prepare(makeBindings()), "io_failed");
		expect(await fs.stat(path.join(realParent, "journal")).catch(() => undefined)).toBeUndefined();
	});

	const moduleUrl = url.pathToFileURL(path.join(import.meta.dir, "../../src/sdk/handoff-journal.ts")).href;

	type WorkerAction = "prepare" | "beginApplying" | "rollback";

	function workerScript(mode: "same" | "conflict" = "same"): string {
		const candidateExpression = mode === "conflict" ? '{ ...bindings, targetId: "target-" + worker }' : "bindings";
		return `
const { HandoffJournal } = await import(${JSON.stringify(moduleUrl)});
const journal = new HandoffJournal({ directory: process.env.GJC_HANDOFF_JOURNAL_DIR });
const bindings = JSON.parse(process.env.GJC_HANDOFF_JOURNAL_BINDINGS);
const action = process.env.GJC_HANDOFF_JOURNAL_ACTION;
const worker = Number(process.env.GJC_HANDOFF_JOURNAL_WORKER);
try {
  let result;
  if (action === "prepare") {
    const candidate = ${candidateExpression};
    result = await journal.prepare(candidate);
  } else if (action === "beginApplying") {
    result = await journal.beginApplying(bindings.transferId);
  } else {
    result = await journal.rollback(bindings.transferId);
  }
  process.stdout.write("RESULT:" + JSON.stringify({
    ok: true,
    kind: result.kind,
    state: result.receipt.state,
    revision: result.receipt.revision,
    targetId: result.receipt.targetId,
  }) + "\\n");
} catch (error) {
  process.stdout.write("RESULT:" + JSON.stringify({ ok: false, code: error?.code ?? "unknown" }) + "\\n");
}
`;
	}

	async function runWorkers(
		directory: string,
		input: HandoffJournalBindings,
		action: WorkerAction,
		workers: number,
		mode: "same" | "conflict" = "same",
	): Promise<
		Array<{
			ok: boolean;
			kind?: HandoffJournalMutationKind;
			state?: string;
			revision?: number;
			targetId?: string;
			code?: string;
		}>
	> {
		const script = workerScript(mode);
		const packageRoot = path.join(import.meta.dir, "../..");
		const children = Array.from({ length: workers }, (_, worker) =>
			Bun.spawn({
				cmd: [process.execPath, "-e", script],
				cwd: packageRoot,
				env: {
					...process.env,
					GJC_HANDOFF_JOURNAL_DIR: directory,
					GJC_HANDOFF_JOURNAL_BINDINGS: JSON.stringify(input),
					GJC_HANDOFF_JOURNAL_ACTION: action,
					GJC_HANDOFF_JOURNAL_WORKER: String(worker),
				},
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
		return await Promise.all(
			children.map(async child => {
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(exitCode, stderr || stdout).toBe(0);
				const line = stdout.split("\n").find(entry => entry.startsWith("RESULT:"));
				expect(line, `worker produced no result: ${stdout}${stderr}`).toBeDefined();
				return JSON.parse(line!.slice("RESULT:".length)) as {
					ok: boolean;
					kind?: HandoffJournalMutationKind;
					state?: string;
					revision?: number;
					targetId?: string;
					code?: string;
				};
			}),
		);
	}

	it("serializes concurrent processes for prepare, applying, rollback, and duplicates", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-multi-process" });

		const prepares = await runWorkers(directory, input, "prepare", 4);
		expect(prepares.every(result => result.ok)).toBe(true);
		expect(prepares.filter(result => result.kind === "created")).toHaveLength(1);
		expect(prepares.filter(result => result.kind === "duplicate")).toHaveLength(3);
		const prepared = await journal.read(input.transferId);
		expect(prepared).toMatchObject({ state: "prepared", revision: 1 });
		if (!prepared) throw new Error("Missing prepared receipt");
		expect(await journal.list()).toEqual([prepared]);

		const applies = await runWorkers(directory, input, "beginApplying", 4);
		expect(applies.every(result => result.ok)).toBe(true);
		expect(applies.filter(result => result.kind === "transitioned")).toHaveLength(1);
		expect(applies.filter(result => result.kind === "duplicate")).toHaveLength(3);
		const applying = await journal.read(input.transferId);
		expect(applying).toMatchObject({ state: "applying", revision: 2 });
		if (!applying) throw new Error("Missing applying receipt");
		expect(await journal.list()).toEqual([applying]);

		const rollbacks = await runWorkers(directory, input, "rollback", 4);
		expect(rollbacks.every(result => result.ok)).toBe(true);
		expect(rollbacks.filter(result => result.kind === "transitioned")).toHaveLength(1);
		expect(rollbacks.filter(result => result.kind === "duplicate")).toHaveLength(3);
		const rolledBack = await journal.read(input.transferId);
		expect(rolledBack).toMatchObject({ state: "rolled_back", revision: 3 });
		if (!rolledBack) throw new Error("Missing rollback receipt");
		expect(await journal.list()).toEqual([rolledBack]);
	}, 30_000);

	it("serializes conflicting binding attempts across processes", async () => {
		const { directory, journal } = await makeJournal();
		const input = makeBindings({ transferId: "transfer-conflict-process" });

		const results = await runWorkers(directory, input, "prepare", 4, "conflict");
		const created = results.filter(result => result.ok && result.kind === "created");
		const conflicts = results.filter(result => !result.ok && result.code === "conflict");
		expect(created).toHaveLength(1);
		expect(conflicts).toHaveLength(3);

		const final = await journal.read(input.transferId);
		expect(final).toMatchObject({ state: "prepared", revision: 1 });
		expect(final?.targetId).toBe(created[0]?.targetId);
		if (!final) throw new Error("Missing final receipt");
		expect(await journal.list()).toEqual([final]);
	}, 30_000);
});
