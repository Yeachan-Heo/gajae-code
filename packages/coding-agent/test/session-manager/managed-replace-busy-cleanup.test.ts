/**
 * A managed append off Linux stages a full copy of the transcript and swaps it in with the native
 * exact replacement. When that replacement refuses before renaming anything (a destination another
 * writer keeps locked past the wait: `destination_busy`), the attempt must leave neither its staged
 * copy nor its cleanup receipt behind, or repeated contention fills the disk with transcript-sized
 * copies.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { captureManagedFileNoFollow } from "../../src/sdk/session-readonly/inspection";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
	RefusedReplacementCleanupPendingError,
	refusedReplacementCopyAttemptsForTests,
	replaceManagedFileSync,
} from "../../src/session/internal/managed-session-storage";
import { SessionManager } from "../../src/session/session-manager";
import { makeAssistantMessage } from "./helpers";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** Entries beside the transcript other than the transcript itself and its own directories. */
function leftovers(directory: string, transcript: string): string[] {
	return fs
		.readdirSync(directory)
		.filter(name => name !== path.basename(transcript) && name.startsWith("."))
		.filter(name => name.endsWith(".replacement") || name.startsWith(".gjc-replace-"));
}

// Linux appends in place through the retained authority and never stages a copy.
describe.skipIf(process.platform === "linux")("a busy managed replacement", () => {
	it("leaves no staged copy or receipt behind, however often it is retried", async () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-cleanup-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "x".repeat(64_000), timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const transcript = manager.getSessionFile()!;
		const directory = path.dirname(transcript);
		const before = fs.readFileSync(transcript);
		expect(leftovers(directory, transcript)).toEqual([]);
		// Every entry of the directory, whatever its name: a receipt retired under a quarantine name, a
		// staging copy, anything an attempt leaves.
		const listing = (): string[] => fs.readdirSync(directory).sort();
		const entries = listing();

		const original = native.exactReplacePath;
		const busy = vi
			.spyOn(native, "exactReplacePath")
			.mockImplementation((source, target, from, to) =>
				target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
			);
		for (let attempt = 0; attempt < 5; attempt++) {
			expect(() => manager.appendMessage(makeAssistantMessage())).toThrow("destination_busy");
			expect(listing()).toEqual(entries);
		}
		expect(busy.mock.calls.filter(([, target]) => target === transcript)).toHaveLength(5);
		expect(fs.readFileSync(transcript).equals(before)).toBe(true);

		// The refusals latched nothing: once the destination is free the next append lands.
		busy.mockRestore();
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.statSync(transcript).size).toBeGreaterThan(before.byteLength);
		expect(leftovers(directory, transcript)).toEqual([]);
		await manager.close();
	});

	// The receipt is how recovery finds a staging copy: when the copy cannot be removed, the receipt
	// must stay with it, never leave a transcript-sized copy that nothing points at.
	it("keeps the receipt when its staging copy cannot be removed", async () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-cleanup-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "x".repeat(64_000), timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const transcript = manager.getSessionFile()!;
		const directory = path.dirname(transcript);
		const before = fs.readFileSync(transcript);

		const original = native.exactReplacePath;
		vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
			target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
		);
		const unlink = fs.unlinkSync;
		vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
			return unlink(file);
		});
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow("destination_busy");
		vi.restoreAllMocks();

		const left = leftovers(directory, transcript);
		expect(left.filter(name => name.endsWith(".replacement"))).toHaveLength(1);
		expect(left.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);
		expect(fs.readFileSync(transcript).equals(before)).toBe(true);
		await manager.close().catch(() => {});
	});

	/** A busy refusal whose staging unlink failed: its staging copy and canonical receipt remain. */
	async function refusedWithStagingKept() {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-reclaim-"));
		roots.push(root);
		const cwd = path.join(root, "work");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "x".repeat(64_000), timestamp: Date.now() });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		const transcript = manager.getSessionFile()!;
		const directory = path.dirname(transcript);
		const original = native.exactReplacePath;
		vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
			target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
		);
		const unlink = fs.unlinkSync;
		vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
			return unlink(file);
		});
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow("destination_busy");
		vi.restoreAllMocks();
		const staging = leftovers(directory, transcript).filter(name => name.endsWith(".replacement"));
		const receipts = () => leftovers(directory, transcript).filter(name => name.startsWith(".gjc-replace-cleanup-"));
		expect(staging).toHaveLength(1);
		expect(receipts()).toHaveLength(1);
		return { manager, destination, transcript, directory, staging: path.join(directory, staging[0]!), receipts };
	}

	it("reclaims the kept staging copy, then retires its receipt, at the next write", async () => {
		const { manager, transcript, directory, staging, receipts } = await refusedWithStagingKept();
		const before = fs.statSync(transcript).size;
		// The next write reconciles receipts first.
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.existsSync(staging)).toBe(false);
		expect(receipts()).toEqual([]);
		expect(leftovers(directory, transcript).filter(name => name.endsWith(".replacement"))).toEqual([]);
		expect(fs.statSync(transcript).size).toBeGreaterThan(before);
		await manager.close();
	});

	/**
	 * A store-level append to `name` refused with `code` before any rename, its staging unlink failing,
	 * then the next append to the same store: it must reclaim the copy and retire the receipt.
	 */
	function reclaimAfterStoreRefusal(name: string, code: string): void {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-busy-store-"));
		roots.push(root);
		fs.chmodSync(root, 0o700);
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		const transcript = path.join(root, name);
		store.publishNoReplaceSync(name, Buffer.from(`${JSON.stringify({ type: "session", id: "seed" })}\n`));
		const original = native.exactReplacePath;
		vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
			target === transcript ? { ok: false, code } : original(source, target, from, to),
		);
		const unlink = fs.unlinkSync;
		vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
			return unlink(file);
		});
		const record = (id: string) => Buffer.from(`${JSON.stringify({ type: "message", id })}\n`);
		try {
			expect(() => store.appendSync(name, record("refused"))).toThrow(code);
			vi.restoreAllMocks();
			expect(leftovers(root, transcript).filter(entry => entry.endsWith(".replacement"))).toHaveLength(1);
			expect(leftovers(root, transcript).filter(entry => entry.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);

			store.appendSync(name, record("landed"));
			expect(leftovers(root, transcript)).toEqual([]);
			expect(fs.readdirSync(root).filter(entry => entry.startsWith(".gjc-refused-copy-"))).toEqual([]);
			expect(fs.readFileSync(transcript, "utf8")).toContain('"id":"landed"');
		} finally {
			store.close();
		}
	}

	// On Windows the native replacement answers `sharing_violation`, with no path left behind, when the
	// destination stays open without delete sharing past its retries: a refusal before any rename.
	it("reclaims the kept staging copy of a pre-rename sharing refusal at the next write", () => {
		reclaimAfterStoreRefusal("transcript.jsonl", "sharing_violation");
	});

	// The name the reclaim parks the copy under is bounded: a transcript name at the length a nested
	// task transcript can reach would otherwise push it past NAME_MAX and the reclaim could never run.
	it("reclaims the kept staging copy of a transcript with a 107-byte name", () => {
		const name = `${"t".repeat(101)}.jsonl`;
		expect(Buffer.byteLength(name)).toBe(107);
		reclaimAfterStoreRefusal(name, "destination_busy");
	});

	// The proof rests on the staging name, not on the destination: once the refused write is over,
	// another writer may move the transcript on, and the copy is still one nothing published.
	it("reclaims the kept staging copy after another writer has moved the transcript on", async () => {
		const { manager, destination, transcript, directory, staging, receipts } = await refusedWithStagingKept();
		await manager.close();
		expect(fs.existsSync(staging)).toBe(true);
		expect(receipts()).toHaveLength(1);
		// Another writer appends an entry the way a managed append does off Linux: a whole new file
		// renamed over the transcript, so the destination no longer names the predecessor.
		const predecessor = fs.statSync(transcript, { bigint: true });
		const lines = fs.readFileSync(transcript, "utf8").trimEnd().split("\n");
		const last = JSON.parse(lines.at(-1)!) as { id: string };
		const appended = { ...last, id: "0a1b2c3d", parentId: last.id, timestamp: new Date().toISOString() };
		const written = path.join(directory, "other-writer.tmp");
		fs.writeFileSync(written, `${lines.join("\n")}\n${JSON.stringify(appended)}\n`, { mode: 0o600 });
		fs.renameSync(written, transcript);
		const moved = fs.statSync(transcript, { bigint: true });
		expect(moved.ino).not.toBe(predecessor.ino);

		const reopened = await SessionManager.open(transcript, destination);
		reopened.appendMessage(makeAssistantMessage());
		await reopened.flush();
		expect(fs.existsSync(staging)).toBe(false);
		expect(receipts()).toEqual([]);
		expect(leftovers(directory, transcript)).toEqual([]);
		expect(fs.readFileSync(transcript, "utf8")).toContain('"id":"0a1b2c3d"');
		await reopened.close();
	});

	// Another inode at the staging name is not this receipt's copy: it is left alone and the receipt
	// is retired as before, never kept for good.
	it("leaves another file at the staging name alone and retires the receipt", async () => {
		const { manager, staging, receipts } = await refusedWithStagingKept();
		fs.rmSync(staging);
		fs.writeFileSync(staging, "not the staged copy\n", { mode: 0o600 });
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.readFileSync(staging, "utf8")).toBe("not the staged copy\n");
		expect(receipts()).toEqual([]);
		await manager.close();
	});

	// A second link to the refused copy is not one this process made: both names are left alone and the
	// receipt is retired as before, never kept for good.
	it("leaves a refused copy with a second link alone and retires the receipt", async () => {
		const { manager, directory, staging, receipts } = await refusedWithStagingKept();
		const linked = path.join(directory, "linked-copy");
		fs.linkSync(staging, linked);
		const inode = fs.statSync(staging, { bigint: true }).ino;
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.statSync(staging, { bigint: true }).ino).toBe(inode);
		expect(fs.statSync(linked, { bigint: true }).ino).toBe(inode);
		expect(receipts()).toEqual([]);
		await manager.close();
	});

	// The recorded inode with other contents is not provably the copy the refused write made: it is
	// left alone, and the receipt is kept for a later pass.
	it("keeps the receipt when the staged inode no longer matches the recorded copy", async () => {
		const { manager, staging, receipts } = await refusedWithStagingKept();
		const inode = fs.statSync(staging, { bigint: true }).ino;
		fs.appendFileSync(staging, "changed after the refusal\n");
		expect(fs.statSync(staging, { bigint: true }).ino).toBe(inode);
		const before = await Bun.file(manager.getSessionFile()!).text();
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow(RefusedReplacementCleanupPendingError);
		expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
		expect(await Bun.file(manager.getSessionFile()!).text()).toBe(before);
		expect(fs.readFileSync(staging, "utf8").endsWith("changed after the refusal\n")).toBe(true);
		expect(receipts()).toHaveLength(1);
		await manager.close();
	});

	// The exact unlink moves the copy to its quarantine name first; if neither the unlink nor the
	// restore then succeeds, the staging name is gone but the copy is not, and its receipt must stay
	// until the copy itself is removed.
	it("reclaims a copy left at its quarantine name by a detached unlink failure", async () => {
		const { manager, directory, staging, receipts } = await refusedWithStagingKept();
		let detached: string | undefined;
		const unlink = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, identity) => {
			if (pathname !== staging || !identity.quarantineName) throw new Error("unexpected exact unlink");
			detached = path.join(directory, identity.quarantineName);
			fs.renameSync(staging, detached);
			return { ok: false, code: "cleanup_pending", detachedPath: detached };
		});
		const before = await Bun.file(manager.getSessionFile()!).text();
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow(RefusedReplacementCleanupPendingError);
		expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
		expect(await Bun.file(manager.getSessionFile()!).text()).toBe(before);
		expect(detached).toBeDefined();
		expect(fs.existsSync(staging)).toBe(false);
		expect(fs.existsSync(detached!)).toBe(true);
		expect(receipts()).toHaveLength(1);

		unlink.mockRestore();
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(await Bun.file(manager.getSessionFile()!).text()).not.toBe(before);
		expect(fs.existsSync(detached!)).toBe(false);
		expect(fs.existsSync(staging)).toBe(false);
		expect(receipts()).toEqual([]);
		expect(fs.readdirSync(directory).filter(name => name.startsWith(".gjc-remnant-reap-"))).toEqual([]);
		await manager.close();
	});

	it("keeps the copy and its receipt when the exact unlink of the copy fails", async () => {
		const { manager, staging, receipts } = await refusedWithStagingKept();
		const original = native.exactUnlinkDirect;
		const unlink = vi
			.spyOn(native, "exactUnlinkDirect")
			.mockImplementation((pathname, identity) =>
				pathname === staging ? { ok: false, code: "io_error" } : original(pathname, identity),
			);
		const before = await Bun.file(manager.getSessionFile()!).text();
		// The refused copy is still unreclaimed, so the next write must stop before staging another
		// copy. It stays retryable: nothing was written and no failure latches.
		expect(() => manager.appendMessage(makeAssistantMessage())).toThrow(
			"managed_replace_receipt_cleanup_pending:io_error",
		);
		expect(unlink.mock.calls.some(([pathname]) => pathname === staging)).toBe(true);
		expect(fs.existsSync(staging)).toBe(true);
		expect(receipts()).toHaveLength(1);
		expect(await Bun.file(manager.getSessionFile()!).text()).toBe(before);
		expect(manager.getLatchedPersistenceFailure()).toBeUndefined();

		// Once the unlink can finish, the next write reclaims the copy and retires the receipt.
		unlink.mockRestore();
		manager.appendMessage(makeAssistantMessage());
		await manager.flush();
		expect(fs.existsSync(staging)).toBe(false);
		expect(receipts()).toEqual([]);
		await manager.close();
	});
});

// An exact replacement stages a copy on every platform; a store write reconciles its receipts first.
describe("a refused copy whose cleanup keeps failing", () => {
	it("refuses later mutations without accumulating copies, then resumes once cleanup succeeds", () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-refused-cleanup-pending-"));
		roots.push(root);
		fs.chmodSync(root, 0o700);
		const managedRoot = managedDirectoryRoot(root);
		const store = new ManagedSessionDescendantStore(managedRoot, root);
		const name = "transcript.jsonl";
		const transcript = path.join(root, name);
		const record = (id: string) => Buffer.from(`${JSON.stringify({ type: "session", id })}\n`);
		store.publishNoReplaceSync(name, record("seed"));
		const expected = captureManagedFileNoFollow(transcript).identity;
		const stagingEntries = () => fs.readdirSync(root).filter(entry => entry.endsWith(".replacement"));
		const receipts = () => fs.readdirSync(root).filter(entry => entry.startsWith(".gjc-replace-cleanup-"));
		try {
			const originalReplace = native.exactReplacePath;
			vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
				target === transcript
					? { ok: false, code: "sharing_violation" }
					: originalReplace(source, target, from, to),
			);
			const unlinkSync = fs.unlinkSync;
			vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
				if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
				return unlinkSync(file);
			});
			expect(() =>
				replaceManagedFileSync(transcript, record("refused"), managedRoot, "default", undefined, expected),
			).toThrow("sharing_violation");
			vi.restoreAllMocks();

			expect(stagingEntries()).toHaveLength(1);
			expect(receipts()).toHaveLength(1);
			const staging = path.join(root, stagingEntries()[0]!);
			const originalUnlink = native.exactUnlinkDirect;
			const blocked = vi
				.spyOn(native, "exactUnlinkDirect")
				.mockImplementation((pathname, identity) =>
					pathname === staging ? { ok: false, code: "sharing_violation" } : originalUnlink(pathname, identity),
				);
			const before = fs.readFileSync(transcript);
			for (let round = 0; round < 3; round++) {
				expect(() => store.publishNoReplaceSync(`next-${round}.jsonl`, record(`next-${round}`))).toThrow(
					"managed_replace_receipt_cleanup_pending:io_error",
				);
				expect(stagingEntries()).toHaveLength(1);
				expect(receipts()).toHaveLength(1);
				expect(fs.readdirSync(root).filter(entry => entry.startsWith("next-"))).toEqual([]);
				expect(fs.readFileSync(transcript).equals(before)).toBe(true);
			}
			expect(blocked).toHaveBeenCalled();

			blocked.mockRestore();
			store.publishNoReplaceSync("after.jsonl", record("after"));
			expect(stagingEntries()).toEqual([]);
			expect(receipts()).toEqual([]);
			expect(fs.existsSync(path.join(root, "after.jsonl"))).toBe(true);
		} finally {
			vi.restoreAllMocks();
			store.close();
		}
	});
});

describe("a refused copy whose receipt no longer matches its record", () => {
	it("is forgotten once the receipt is retired, never kept for the life of the process", () => {
		const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "replace-refused-gate-"));
		roots.push(root);
		fs.chmodSync(root, 0o700);
		const managedRoot = managedDirectoryRoot(root);
		const store = new ManagedSessionDescendantStore(managedRoot, root);
		const name = "transcript.jsonl";
		const transcript = path.join(root, name);
		const record = (id: string) => Buffer.from(`${JSON.stringify({ type: "session", id })}\n`);
		store.publishNoReplaceSync(name, record("seed"));
		const receipts = () => fs.readdirSync(root).filter(entry => entry.startsWith(".gjc-replace-cleanup-"));
		// The registry is module-global and earlier tests in this file (off Linux) leave their own attempts in
		// it, so only the attempt each refusal adds is asserted on.
		const refuse = (tamper: boolean) => {
			const before = new Set(refusedReplacementCopyAttemptsForTests());
			const original = native.exactReplacePath;
			vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) =>
				target === transcript ? { ok: false, code: "destination_busy" } : original(source, target, from, to),
			);
			const unlink = fs.unlinkSync;
			vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
				if (String(file).endsWith(".replacement")) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
				return unlink(file);
			});
			const expected = captureManagedFileNoFollow(transcript).identity;
			expect(() =>
				replaceManagedFileSync(transcript, record("refused"), managedRoot, "default", undefined, expected),
			).toThrow("destination_busy");
			vi.restoreAllMocks();
			const [receipt] = receipts();
			expect(receipt).toBeDefined();
			const added = refusedReplacementCopyAttemptsForTests().filter(attempt => !before.has(attempt));
			expect(added).toHaveLength(1);
			if (tamper) {
				// Rewrite the receipt's recorded copy in place (same inode): the gate no longer matches.
				const receiptPath = path.join(root, receipt!);
				const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as { successor: { size: number } };
				parsed.successor.size += 1;
				fs.writeFileSync(receiptPath, JSON.stringify(parsed));
			}
			return added[0]!;
		};
		try {
			// Control: a matching receipt is reclaimed and its record dropped.
			const control = refuse(false);
			store.publishNoReplaceSync("control.jsonl", record("control"));
			expect(receipts()).toEqual([]);
			expect(refusedReplacementCopyAttemptsForTests()).not.toContain(control);

			// A mismatched receipt is retired as before (its copy left alone), and its record goes with it.
			for (let round = 0; round < 3; round++) {
				const attempt = refuse(true);
				store.publishNoReplaceSync(`round-${round}.jsonl`, record(`round-${round}`));
				expect(receipts()).toEqual([]);
				expect(refusedReplacementCopyAttemptsForTests()).not.toContain(attempt);
			}
			// Nothing proves those copies are the refused ones any more, so all three stay where they are.
			expect(fs.readdirSync(root).filter(entry => entry.endsWith(".replacement"))).toHaveLength(3);
		} finally {
			store.close();
		}
	});
});
