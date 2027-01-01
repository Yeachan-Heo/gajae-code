import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactGroupBody,
	type ArtifactGroupInspection,
	type HostedArtifactAttemptTarget,
	inspectHostedArtifactAttempt,
	inspectHostedWriterWork,
} from "../src/session/internal/artifact-group-store";
import type { HostedArtifactTarget } from "../src/session/internal/artifact-host-checkpoint";
import {
	type PreparedHostedArtifactWriter,
	prepareHostedArtifactWriter,
} from "../src/session/internal/artifact-hosted-writer";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const sessionId = "writer-session";
const transcriptName = `time_${sessionId}.jsonl`;
const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
type Inspection = ArtifactGroupInspection | { readonly status: "unknown" };

function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	fs.chmodSync(dir, 0o700);
	roots.push(dir);
	return dir;
}

function openStore(dir: string): ManagedSessionDescendantStore {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function preparedFixture(filesystemScope?: "cwd"): PreparedHostedArtifactWriter {
	const dirs = {
		host: temporaryRoot("artifact-hosted-writer-host-"),
		parent: temporaryRoot("artifact-hosted-writer-parent-"),
		witness: temporaryRoot("artifact-hosted-writer-witness-"),
		transcripts: temporaryRoot("artifact-hosted-writer-transcripts-"),
	};
	expect(Object.values(dirs).map(dir => fs.statSync(dir).mode & 0o777)).toEqual([0o700, 0o700, 0o700, 0o700]);
	const containers: HostedArtifactTarget = {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.transcripts),
		sessionId,
		name: transcriptName,
	};
	const prepared = prepareHostedArtifactWriter(
		containers,
		temporaryRoot("artifact-hosted-writer-cwd-"),
		filesystemScope,
	);
	for (const store of [
		prepared.target.host,
		prepared.target.parent,
		prepared.target.witness,
		prepared.target.transcripts,
	])
		stores.push(store);
	return prepared;
}

function attemptId(sequence: number): string {
	return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

function sha256(value: string): string {
	return crypto.createHash("sha256").update(value).digest("hex");
}

function inspectAttempt(prepared: PreparedHostedArtifactWriter, generation: string, attempt: string): Inspection {
	const input: HostedArtifactAttemptTarget = { ...prepared.target, generation, attemptId: attempt };
	return inspectHostedArtifactAttempt(input);
}

function committed(result: Inspection) {
	expect(result.status).toBe("committed");
	if (result.status !== "committed") throw new Error("expected_commit");
	return result;
}

function hostNextId(prepared: PreparedHostedArtifactWriter): number {
	const bytes = fs.readFileSync(path.join(prepared.target.host.dir, "artifact-checkpoint"));
	expect(bytes.subarray(0, 4).toString()).toBe("AHC1");
	return Number(bytes.readBigUInt64BE(4));
}

function counterNextId(file: string, magic: "AID3" | "AIW3"): number {
	const bytes = fs.readFileSync(file);
	expect(bytes.subarray(0, 4).toString()).toBe(magic);
	return Number(bytes.readBigUInt64BE(4));
}

function treeSnapshot(directory: string): string[] {
	return fs
		.readdirSync(directory, { recursive: true, encoding: "utf8" })
		.sort()
		.map(relative => {
			const file = path.join(directory, relative);
			const stat = fs.lstatSync(file, { bigint: true });
			const contents = stat.isSymbolicLink()
				? `link:${fs.readlinkSync(file)}`
				: stat.isFile()
					? `file:${fs.readFileSync(file).toString("base64")}`
					: "directory";
			return `${relative}:${stat.ino}:${stat.mode}:${contents}`;
		});
}

function writerCounters(prepared: PreparedHostedArtifactWriter) {
	return {
		host: hostNextId(prepared),
		witness: counterNextId(path.join(prepared.target.witness.dir, "next-id"), "AIW3"),
		local: counterNextId(path.join(prepared.target.parent.dir, "artifacts-v2", "control", "next-id"), "AID3"),
	};
}

function writerSnapshot(prepared: PreparedHostedArtifactWriter): string[][] {
	return [prepared.target.host, prepared.target.witness, prepared.target.parent].map(store => treeSnapshot(store.dir));
}

function expectWorkRecord(prepared: PreparedHostedArtifactWriter): string {
	const file = path.join(prepared.target.host.dir, "artifact-work");
	expect(fs.readdirSync(prepared.target.host.dir)).toContain("artifact-work");
	const stat = fs.lstatSync(file);
	expect(stat.isFile()).toBe(true);
	expect(stat.size).toBe(44);
	return file;
}

function openFdsUnder(roots: readonly string[]): string[] {
	if (!fs.existsSync("/proc/self/fd")) return [];
	const links: string[] = [];
	for (const entry of fs.readdirSync("/proc/self/fd")) {
		try {
			const link = fs.readlinkSync(`/proc/self/fd/${entry}`);
			if (roots.some(root => link === root || link.startsWith(`${root}${path.sep}`))) links.push(link);
		} catch {
			// A descriptor can close between listing and reading during worker teardown.
		}
	}
	return links;
}

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact writer", () => {
	it("publishes monotonic groups through one worker, drains on close and keeps read-only inspection", async () => {
		const prepared = preparedFixture("cwd");
		const lifetime = new AbortController();
		const active = await prepared.start(lifetime.signal);
		try {
			const generation = active.generation;
			const transcript = fs.readFileSync(path.join(prepared.target.transcripts.dir, transcriptName), "utf8");
			const newline = transcript.indexOf("\n");
			expect(newline).toBeGreaterThan(0);
			const header = JSON.parse(transcript.slice(0, newline)) as Record<string, unknown>;
			expect(header).toMatchObject({
				type: "session",
				version: 7,
				id: sessionId,
				artifactGeneration: generation,
				filesystemScope: "cwd",
			});

			const firstBody = Buffer.from("first-body");
			const firstSlots: (ArtifactGroupBody | null)[] = [
				{ tool: "bash", bytes: firstBody },
				null,
				{ tool: "ssh", bytes: Buffer.from("third-body") },
			];
			const firstAttempt = attemptId(1);
			const firstPending = active.publish(firstAttempt, firstSlots, new AbortController().signal);
			firstBody.fill(0x58);
			firstSlots[0] = { tool: "ssh", bytes: Buffer.from("mutated-slot") };
			firstSlots[1] = { tool: "bash", bytes: Buffer.from("mutated-gap") };
			const first = await firstPending;
			expect(first).toMatchObject({ generation, start: 0, count: 3 });
			const firstResult = committed(inspectAttempt(prepared, generation, firstAttempt));
			expect(firstResult.transaction).toEqual(first);
			expect(firstResult.items.map(item => [item.id, item.tool, item.size, item.digest])).toEqual([
				[0, "bash", 10, sha256("first-body")],
				[2, "ssh", 10, sha256("third-body")],
			]);

			const secondAttempt = attemptId(2);
			const second = active.publish(
				secondAttempt,
				[{ tool: "read", bytes: Buffer.from("second-body") }, null],
				new AbortController().signal,
			);
			const busyAttempt = attemptId(3);
			const busy = expect(active.publish(busyAttempt, [null], new AbortController().signal)).rejects.toThrow(
				"artifact_writer_busy",
			);
			const closing = active.close();
			const secondTransaction = await second;
			await closing;
			await busy;
			expect(secondTransaction).toMatchObject({
				generation,
				start: first.start + first.count,
				count: 2,
			});

			const closedAttempt = attemptId(4);
			await expect(active.publish(closedAttempt, [null], new AbortController().signal)).rejects.toThrow(
				"artifact_writer_closed",
			);
			const secondResult = committed(inspectAttempt(prepared, generation, secondAttempt));
			expect(secondResult.transaction).toEqual(secondTransaction);
			expect(secondResult.items.map(item => [item.id, item.tool])).toEqual([[3, "read"]]);
			expect(inspectAttempt(prepared, generation, busyAttempt)).toEqual({ status: "unknown" });
			expect(inspectAttempt(prepared, generation, closedAttempt)).toEqual({ status: "unknown" });
			expect(committed(inspectAttempt(prepared, generation, firstAttempt))).toEqual(firstResult);
		} finally {
			await active.close();
		}
	});

	it("holds the worker slot through lifetime revocation and physical close", async () => {
		const lifetime = new AbortController();
		const prepared = preparedFixture();
		const waiting = preparedFixture();
		const signal = new AbortController().signal;
		const active = await prepared.start(lifetime.signal);
		try {
			const pending = active.publish(attemptId(1), [{ tool: "bash", bytes: Buffer.alloc(1024 * 1024) }], signal);
			lifetime.abort();
			await expect(waiting.start(signal)).rejects.toThrow("artifact_writer_busy");
			expect(await pending.catch((reason: unknown) => reason)).toEqual(new Error("artifact_writer_unknown"));
			expect(hostNextId(prepared)).toBe(1);
			const replacement = await preparedFixture().start(signal);
			await replacement.close();
		} finally {
			await active.close();
		}
	});

	it("closes retained worker handles on close, lifetime revocation and worker crash", async () => {
		const fdRoots = (prepared: PreparedHostedArtifactWriter) =>
			[prepared.target.host, prepared.target.parent, prepared.target.witness, prepared.target.transcripts].map(
				store => store.dir,
			);
		const prepared = preparedFixture();
		const roots = fdRoots(prepared);
		expect(openFdsUnder(roots)).toEqual([]);
		const active = await prepared.start(new AbortController().signal);
		await active.publish(attemptId(1), [{ tool: "bash", bytes: Buffer.from("held") }], new AbortController().signal);
		expect(openFdsUnder(roots).length).toBeGreaterThan(0);
		await active.close();
		expect(openFdsUnder(roots)).toEqual([]);

		const aborting = preparedFixture();
		const abortRoots = fdRoots(aborting);
		const lifetime = new AbortController();
		const abortActive = await aborting.start(lifetime.signal);
		const pending = abortActive.publish(
			attemptId(1),
			[{ tool: "bash", bytes: Buffer.from("aborted") }],
			new AbortController().signal,
		);
		lifetime.abort();
		expect(await pending.catch((reason: unknown) => reason)).toEqual(new Error("artifact_writer_unknown"));
		await abortActive.close();
		expect(openFdsUnder(abortRoots)).toEqual([]);

		const crashing = preparedFixture();
		const crashRoots = fdRoots(crashing);
		const crashActive = await crashing.start(new AbortController().signal);
		await crashActive.publish(
			attemptId(1),
			[{ tool: "bash", bytes: Buffer.from("before crash") }],
			new AbortController().signal,
		);
		expect(openFdsUnder(crashRoots).length).toBeGreaterThan(0);
		const post = Worker.prototype.postMessage;
		const crash = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
			this: Worker,
			message: unknown,
		) {
			if ((message as { kind?: string } | null)?.kind === "publish") throw new Error("simulated_worker_crash");
			post.call(this, message);
		});
		try {
			expect(
				await crashActive
					.publish(attemptId(2), [{ tool: "ssh", bytes: Buffer.from("crash") }], new AbortController().signal)
					.catch((reason: unknown) => reason),
			).toEqual(new Error("artifact_writer_unknown"));
			await crashActive.close();
		} finally {
			crash.mockRestore();
		}
		expect(openFdsUnder(crashRoots)).toEqual([]);
		const replacement = await preparedFixture().start(new AbortController().signal);
		await replacement.close();
	}, 20_000);

	it("keeps ids untouched on pre-dispatch abort and rejects slots over 64 or one MiB", async () => {
		const prepared = preparedFixture();
		const lifetime = new AbortController();
		const active = await prepared.start(lifetime.signal);
		try {
			const generation = active.generation;
			const signal = new AbortController().signal;

			const preAbortAttempt = attemptId(1);
			const preAbort = new AbortController();
			const reason = new Error("writer_pre_abort");
			preAbort.abort(reason);
			await expect(
				active.publish(preAbortAttempt, [{ tool: "bash", bytes: Buffer.from("never") }], preAbort.signal),
			).rejects.toBe(reason);

			const maxAttempt = attemptId(2);
			const max = await active.publish(
				maxAttempt,
				Array.from({ length: 64 }, () => null),
				signal,
			);
			expect(max).toMatchObject({ generation, start: 0, count: 64 });
			const maxResult = committed(inspectAttempt(prepared, generation, maxAttempt));
			expect(maxResult.transaction).toEqual(max);
			expect(maxResult.items).toEqual([]);

			const manyAttempt = attemptId(3);
			await expect(
				active.publish(
					manyAttempt,
					Array.from({ length: 65 }, () => null),
					signal,
				),
			).rejects.toThrow("invalid_artifact_id_count");
			const largeAttempt = attemptId(4);
			const largeSlots: readonly (ArtifactGroupBody | null)[] = [
				{ tool: "bash", bytes: Buffer.alloc(600_000) },
				{ tool: "ssh", bytes: Buffer.alloc(500_000) },
			];
			await expect(active.publish(largeAttempt, largeSlots, signal)).rejects.toThrow(
				"artifact_group_capacity_exceeded",
			);
			const invalidAttempt = attemptId(6);
			await expect(
				active.publish(invalidAttempt, null as unknown as readonly (ArtifactGroupBody | null)[], signal),
			).rejects.toThrow("invalid_artifact_id_count");

			const validAttempt = attemptId(5);
			const valid = await active.publish(validAttempt, [{ tool: "read", bytes: Buffer.from("valid") }], signal);
			expect(valid).toMatchObject({ generation, start: max.start + max.count, count: 1 });
			const validResult = committed(inspectAttempt(prepared, generation, validAttempt));
			expect(validResult.transaction).toEqual(valid);
			expect(validResult.items.map(item => [item.id, item.tool, item.size, item.digest])).toEqual([
				[64, "read", 5, sha256("valid")],
			]);
			for (const rejected of [preAbortAttempt, manyAttempt, largeAttempt, invalidAttempt]) {
				expect(inspectAttempt(prepared, generation, rejected)).toEqual({ status: "unknown" });
			}
		} finally {
			await active.close();
		}
	});

	it("locates only the latest worker request and keeps read-only work inspection after close", async () => {
		const prepared = preparedFixture();
		const active = await prepared.start(new AbortController().signal);
		try {
			const generation = active.generation;
			const signal = new AbortController().signal;
			expectWorkRecord(prepared);
			expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual({ status: "unknown" });

			const firstAttempt = attemptId(1);
			const first = await active.publish(firstAttempt, [{ tool: "bash", bytes: Buffer.from("first") }], signal);
			expect(first).toMatchObject({ generation, start: 0, count: 1 });
			const firstResult = committed(inspectAttempt(prepared, generation, firstAttempt));
			expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual({
				status: "located",
				attemptId: firstAttempt,
				start: first.start,
				count: first.count,
				inspection: firstResult,
			});

			const secondAttempt = attemptId(2);
			const second = await active.publish(
				secondAttempt,
				Array.from({ length: 64 }, () => null),
				signal,
			);
			expect(second).toMatchObject({ generation, start: first.start + first.count, count: 64 });
			const secondResult = committed(inspectAttempt(prepared, generation, secondAttempt));
			expect(secondResult.items).toEqual([]);
			const located = inspectHostedWriterWork({ ...prepared.target, generation });
			expect(located).toEqual({
				status: "located",
				attemptId: secondAttempt,
				start: second.start,
				count: 64,
				inspection: secondResult,
			});
			expect(inspectHostedWriterWork({ ...prepared.target, generation: `${generation}-changed` })).toEqual({
				status: "unknown",
			});
			expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual(located);
			await active.close();
			expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual(located);
		} finally {
			await active.close();
		}
	});

	it("treats a duplicate uuid as unknown without re-reserving ids and preserves the committed group", async () => {
		const prepared = preparedFixture();
		const active = await prepared.start(new AbortController().signal);
		try {
			const generation = active.generation;
			const signal = new AbortController().signal;
			const attempt = attemptId(1);
			const first = await active.publish(attempt, [{ tool: "bash", bytes: Buffer.from("once") }, null], signal);
			expect(first).toMatchObject({ generation, start: 0, count: 2 });
			expect(hostNextId(prepared)).toBe(2);

			const duplicate = active.publish(attempt, [{ tool: "ssh", bytes: Buffer.from("twice") }], signal);
			expect(await duplicate.catch((reason: unknown) => reason)).toEqual(new Error("artifact_writer_unknown"));
			await expect(active.publish(attemptId(2), [null], signal)).rejects.toThrow("artifact_writer_closed");
			await active.close();

			expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual({
				status: "located",
				attemptId: attempt,
				start: first.start + first.count,
				count: 1,
				inspection: { status: "unknown" },
			});
			expect(hostNextId(prepared)).toBe(2);
			const inspected = committed(inspectAttempt(prepared, generation, attempt));
			expect(inspected.transaction).toEqual(first);
			expect(inspected.items.map(item => [item.id, item.tool, item.size, item.digest])).toEqual([
				[0, "bash", 4, sha256("once")],
			]);
			expect(inspectAttempt(prepared, generation, attemptId(2))).toEqual({ status: "unknown" });
		} finally {
			await active.close();
		}
	});

	it("closes as unknown after an immediate post-dispatch abort while the dispatched group commits", async () => {
		const prepared = preparedFixture();
		const active = await prepared.start(new AbortController().signal);
		try {
			const generation = active.generation;
			const signal = new AbortController().signal;
			const priorAttempt = attemptId(1);
			const prior = await active.publish(
				priorAttempt,
				[{ tool: "bash", bytes: Buffer.from("prior") }, null],
				signal,
			);
			expect(prior).toMatchObject({ generation, start: 0, count: 2 });

			const attempt = attemptId(2);
			const controller = new AbortController();
			const pending = active.publish(
				attempt,
				[{ tool: "ssh", bytes: Buffer.from("dispatched") }, null],
				controller.signal,
			);
			controller.abort(new Error("writer_post_dispatch_abort"));
			// Bun's synchronous rejection matcher can starve the worker reply and close events.
			const error = await pending.catch((reason: unknown) => reason);
			expect(error).toEqual(new Error("artifact_writer_unknown"));
			await expect(active.publish(attemptId(3), [null], signal)).rejects.toThrow("artifact_writer_closed");
			await active.close();

			const result = committed(inspectAttempt(prepared, generation, attempt));
			expect(result.transaction).toMatchObject({
				generation,
				start: prior.start + prior.count,
				count: 2,
			});
			expect(result.items.map(item => [item.id, item.tool])).toEqual([[2, "ssh"]]);
			expect(committed(inspectAttempt(prepared, generation, priorAttempt)).transaction).toEqual(prior);
			expect(inspectAttempt(prepared, generation, attemptId(3))).toEqual({ status: "unknown" });
		} finally {
			await active.close();
		}
	});

	for (const change of ["replacement", "symlink", "chmod"]) {
		it(`closes as unknown without advancing any counter after local recovery ${change}`, async () => {
			const prepared = preparedFixture();
			const active = await prepared.start(new AbortController().signal);
			try {
				const generation = active.generation;
				const signal = new AbortController().signal;
				const firstAttempt = attemptId(1);
				const first = await active.publish(firstAttempt, [{ tool: "bash", bytes: Buffer.from("first") }], signal);
				expect(first).toMatchObject({ generation, start: 0, count: 1 });
				const firstResult = committed(inspectAttempt(prepared, generation, firstAttempt));
				expect(firstResult.transaction).toEqual(first);

				const control = path.join(prepared.target.parent.dir, "artifacts-v2", "control");
				const recovery = path.join(control, ".gjc-recovery");
				const countersBefore = writerCounters(prepared);
				expect(countersBefore).toEqual({ host: 1, witness: 1, local: 1 });
				if (change === "chmod") fs.chmodSync(recovery, 0o755);
				else {
					const displaced = `${recovery}-displaced`;
					fs.renameSync(recovery, displaced);
					if (change === "symlink") fs.symlinkSync(displaced, recovery);
					else fs.mkdirSync(recovery, { mode: 0o700 });
				}
				const before = writerSnapshot(prepared);
				const secondAttempt = attemptId(2);
				// Bun's synchronous rejection matcher can starve the worker reply and close events.
				const failure = await active
					.publish(secondAttempt, [{ tool: "ssh", bytes: Buffer.from("second") }], signal)
					.catch((reason: unknown) => reason);
				expect(failure).toEqual(new Error("artifact_writer_unknown"));
				await active.close();

				expect(writerCounters(prepared)).toEqual(countersBefore);
				expect(writerSnapshot(prepared)).toEqual(before);
				expect(committed(inspectAttempt(prepared, generation, firstAttempt))).toEqual(firstResult);
				expect(inspectAttempt(prepared, generation, secondAttempt)).toEqual({ status: "unknown" });
			} finally {
				await active.close();
			}
		});
	}

	for (const change of ["replacement", "mode", "symlink", "missing", "corrupt", "linked", "oversize"]) {
		it(`closes as unknown without advancing any counter after hosted work record ${change}`, async () => {
			const prepared = preparedFixture();
			const active = await prepared.start(new AbortController().signal);
			try {
				const generation = active.generation;
				const signal = new AbortController().signal;
				const firstAttempt = attemptId(1);
				const first = await active.publish(firstAttempt, [{ tool: "bash", bytes: Buffer.from("first") }], signal);
				expect(first).toMatchObject({ generation, start: 0, count: 1 });
				const firstResult = committed(inspectAttempt(prepared, generation, firstAttempt));
				expect(firstResult.transaction).toEqual(first);

				const workFile = expectWorkRecord(prepared);
				const countersBefore = writerCounters(prepared);
				expect(countersBefore).toEqual({ host: 1, witness: 1, local: 1 });
				if (change === "replacement") {
					const bytes = fs.readFileSync(workFile);
					const inode = fs.lstatSync(workFile, { bigint: true }).ino;
					fs.renameSync(workFile, `${workFile}-displaced`);
					fs.writeFileSync(workFile, bytes, { mode: 0o600, flag: "wx" });
					expect(fs.lstatSync(workFile, { bigint: true }).ino).not.toBe(inode);
					expect(fs.readFileSync(workFile).equals(bytes)).toBe(true);
				} else if (change === "mode") fs.chmodSync(workFile, 0o644);
				else if (change === "symlink") {
					const displaced = `${workFile}-displaced`;
					fs.renameSync(workFile, displaced);
					fs.symlinkSync(displaced, workFile);
				} else if (change === "linked") fs.linkSync(workFile, `${workFile}-alias`);
				else if (change === "oversize") fs.appendFileSync(workFile, "x");
				else if (change === "corrupt") {
					const bytes = fs.readFileSync(workFile);
					bytes[43] ^= 1;
					fs.writeFileSync(workFile, bytes);
				} else fs.unlinkSync(workFile);
				const before = writerSnapshot(prepared);
				if (change !== "replacement")
					expect(inspectHostedWriterWork({ ...prepared.target, generation })).toEqual({ status: "unknown" });
				const secondAttempt = attemptId(2);
				// Bun's synchronous rejection matcher can starve the worker reply and close events.
				const failure = await active
					.publish(secondAttempt, [{ tool: "ssh", bytes: Buffer.from("second") }], signal)
					.catch((reason: unknown) => reason);
				expect(failure).toEqual(new Error("artifact_writer_unknown"));
				await active.close();

				expect(writerCounters(prepared)).toEqual(countersBefore);
				expect(writerSnapshot(prepared)).toEqual(before);
				expect(committed(inspectAttempt(prepared, generation, firstAttempt))).toEqual(firstResult);
				expect(inspectAttempt(prepared, generation, secondAttempt)).toEqual({ status: "unknown" });
			} finally {
				await active.close();
			}
		});
	}
});
