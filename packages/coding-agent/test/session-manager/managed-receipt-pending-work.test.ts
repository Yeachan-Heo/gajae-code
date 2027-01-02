import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeExactUnlinkResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { captureManagedFileNoFollow } from "../../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../../src/sdk/session-readonly/scope";
import { ArtifactManager } from "../../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
	prepareManagedDirectoryRoot,
	replaceManagedFileSync,
	SCRUBBED_REMNANT_MIN_AGE_MS,
} from "../../src/session/internal/managed-session-storage";

const killFixture = path.join(import.meta.dir, "../fixtures/managed-receipt-step-kill.ts");
const pauseFixture = path.join(import.meta.dir, "../fixtures/managed-receipt-step-pause.ts");
const deepCrashFixture = path.join(import.meta.dir, "../fixtures/managed-receipt-deep-crash.ts");
const repoRoot = path.resolve(import.meta.dir, "../../../..");
let root: string;
let previousForcePathBacked: boolean | undefined;

interface EntryCounter {
	readonly entries: number;
	reset(): void;
	restore(): void;
}

function installRootEntryCounter(rootDir: string): EntryCounter {
	const resolvedRoot = path.resolve(rootDir);
	let entries = 0;
	const realOpendirSync = fs.opendirSync;
	const realReaddirSync = fs.readdirSync;
	const targetsRoot = (target: unknown) => path.resolve(String(target)) === resolvedRoot;
	const opendir = vi.spyOn(fs, "opendirSync");
	opendir.mockImplementation((target, options) => {
		const directory = realOpendirSync(target, options);
		if (!targetsRoot(target)) return directory;
		return {
			readSync: () => {
				const entry = directory.readSync();
				if (entry) entries++;
				return entry;
			},
			read: async () => {
				const entry = await directory.read();
				if (entry) entries++;
				return entry;
			},
			closeSync: () => directory.closeSync(),
			close: () => directory.close(),
			[Symbol.asyncIterator]: () => ({
				next: async () => {
					const entry = await directory.read();
					if (!entry) return { done: true, value: undefined };
					entries++;
					return { done: false, value: entry };
				},
			}),
		} as unknown as typeof directory;
	});
	const readdirSync = vi.spyOn(fs, "readdirSync");
	readdirSync.mockImplementation(((target: unknown, options?: unknown) => {
		const result = realReaddirSync(target as fs.PathLike, options as never) as unknown;
		if (targetsRoot(target) && Array.isArray(result)) entries += result.length;
		return result;
	}) as typeof fs.readdirSync);
	return {
		get entries() {
			return entries;
		},
		reset() {
			entries = 0;
		},
		restore() {
			opendir.mockRestore();
			readdirSync.mockRestore();
		},
	};
}

function createScope(targetRoot: string): string {
	const scope = path.join(targetRoot, "scope");
	fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
	return scope;
}

function openStore(targetRoot: string, baseDir: string): ManagedSessionDescendantStore {
	return new ManagedSessionDescendantStore(managedDirectoryRoot(targetRoot), baseDir);
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error("waitFor timed out");
}

/** Yield the real event loop under fake timers, where Bun.sleep never resolves. */
async function waitForRealIo(predicate: () => boolean, attempts = 500): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (predicate()) return;
		await fs.promises.lstat(root);
	}
	throw new Error("waitForRealIo timed out");
}

async function yieldRealIo(attempts = 20): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) await fs.promises.lstat(root);
}

async function writePrivateFile(pathname: string, data: string | Uint8Array): Promise<void> {
	await Bun.write(pathname, data);
	fs.chmodSync(pathname, 0o600);
}

function markerFiles(targetRoot: string): string[] {
	const pendingRoot = path.join(targetRoot, ".gjc-pending-work");
	if (!fs.existsSync(pendingRoot)) return [];
	const files: string[] = [];
	for (const keyDir of fs.readdirSync(pendingRoot)) {
		const keyPath = path.join(pendingRoot, keyDir);
		if (!fs.statSync(keyPath).isDirectory()) continue;
		for (const name of fs.readdirSync(keyPath)) files.push(path.join(keyPath, name));
	}
	return files;
}

function spawnKillFixture(step: string, targetName?: string) {
	return Bun.spawn(
		[process.execPath, "--no-env-file", killFixture, root, step, ...(targetName === undefined ? [] : [targetName])],
		{
			cwd: repoRoot,
			env: { ...process.env, GJC_SDK_DISABLE: "1", RAYON_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
}

interface ManagedFileSnapshot {
	readonly dev: string;
	readonly ino: string;
	readonly nlink: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly sha256: string;
}

async function snapshot(file: string): Promise<ManagedFileSnapshot> {
	const stat = fs.lstatSync(file, { bigint: true });
	return {
		dev: stat.dev.toString(),
		ino: stat.ino.toString(),
		nlink: stat.nlink.toString(),
		size: stat.size.toString(),
		mtimeNs: stat.mtimeNs.toString(),
		ctimeNs: stat.ctimeNs.toString(),
		sha256: createHash("sha256")
			.update(Buffer.from(await Bun.file(file).arrayBuffer()))
			.digest("hex"),
	};
}

function canonicalCleanupReceiptName(predecessor: ManagedFileSnapshot, receipt: ManagedFileSnapshot) {
	return `.gjc-replace-cleanup-${BigInt(predecessor.dev).toString(16)}-${BigInt(predecessor.ino).toString(16)}-receipt-${BigInt(receipt.dev).toString(16)}-${BigInt(receipt.ino).toString(16)}.json`;
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gjc-pending-work-"));
	previousForcePathBacked = ManagedSessionStorageTestHooks.forcePathBacked;
	ManagedSessionStorageTestHooks.forcePathBacked = true;
});

afterEach(() => {
	delete ManagedSessionStorageTestHooks.afterReplaceStep;
	if (previousForcePathBacked === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
	else ManagedSessionStorageTestHooks.forcePathBacked = previousForcePathBacked;
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("pending-work receipt migration and crash recovery", () => {
	const steps = [
		"staging",
		"receipt-pending",
		"pending-work",
		"cleanup-receipt",
		"replaced",
		"receipt-retired",
		"pending-work-retired",
	] as const;

	for (const step of steps) {
		it(`leaves pending work findable after a kill at ${step}`, async () => {
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			const child = spawnKillFixture(step);
			await child.exited;
			if (child.exitCode !== null) {
				throw new Error(
					`Fixture exited ${child.exitCode} without killing at ${step}: ${await new Response(child.stderr).text()}`,
				);
			}
			const entries = fs.readdirSync(scope);
			const pending = entries.filter(name => name.startsWith(".gjc-replace-receipt-pending-"));
			const cleanup = entries.filter(name => name.startsWith(".gjc-replace-cleanup-"));
			const markers = markerFiles(root);
			const destinationText = await Bun.file(destination).text();
			if (step === "staging") {
				expect(pending).toEqual([]);
				expect(cleanup).toEqual([]);
				expect(markers).toEqual([]);
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "receipt-pending") {
				expect(pending).toHaveLength(1);
				expect(cleanup).toEqual([]);
				expect(markers).toHaveLength(1);
				expect(JSON.parse(await Bun.file(markers[0]!).text())).toMatchObject({
					version: 1,
					pendingName: pending[0],
				});
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "pending-work") {
				expect(pending).toHaveLength(1);
				expect(cleanup).toEqual([]);
				expect(markers).toHaveLength(1);
				expect(JSON.parse(await Bun.file(markers[0]!).text())).toMatchObject({
					version: 1,
					pendingName: pending[0],
				});
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "cleanup-receipt") {
				expect(pending).toEqual([]);
				expect(cleanup).toHaveLength(1);
				expect(markers).toHaveLength(1);
				expect(JSON.parse(await Bun.file(markers[0]!).text())).toMatchObject({
					version: 1,
					cleanupName: cleanup[0],
				});
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "replaced") {
				expect(pending).toEqual([]);
				expect(cleanup).toHaveLength(1);
				expect(markers).toHaveLength(1);
				expect(destinationText).toBe("successor\n");
			} else if (step === "receipt-retired") {
				expect(pending).toEqual([]);
				expect(cleanup).toEqual([]);
				expect(markers).toHaveLength(1);
				expect(destinationText).toBe("successor\n");
			} else {
				expect(pending).toEqual([]);
				expect(cleanup).toEqual([]);
				expect(markers).toEqual([]);
				expect(destinationText).toBe("successor\n");
			}

			const recovered = openStore(root, scope);
			try {
				recovered.replaceSync("session.jsonl", Buffer.from("recovered\n"));
				const counter = installRootEntryCounter(scope);
				try {
					recovered.replaceSync("session.jsonl", Buffer.from("recovered again\n"));
					expect(counter.entries).toBe(0);
				} finally {
					counter.restore();
				}
			} finally {
				recovered.close();
			}
			expect(await Bun.file(destination).text()).toBe("recovered again\n");
			const after = fs.readdirSync(scope);
			expect(after.filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
			expect(after.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		});
	}

	it("aborts before publishing a receipt when durable marker registration fails, then recovers cleanly", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const before = await snapshot(destination);
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "staging" && target === destination)
					// This synchronous hook must inject the marker-root obstacle before the replacement proceeds.
					fs.writeFileSync(path.join(root, ".gjc-pending-work"), "not a directory", { mode: 0o600 });
			};
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			const afterFailure = await snapshot(destination);
			expect(afterFailure.ino).toBe(before.ino);
			expect(afterFailure.sha256).toBe(before.sha256);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		} finally {
			store.close();
		}
		fs.unlinkSync(path.join(root, ".gjc-pending-work"));
		expect(markerFiles(root)).toEqual([]);
		const recovered = openStore(root, scope);
		try {
			recovered.replaceSync("session.jsonl", Buffer.from("recovered\n"));
			recovered.replaceSync("session.jsonl", Buffer.from("recovered again\n"));
		} finally {
			recovered.close();
		}
		expect(await Bun.file(destination).text()).toBe("recovered again\n");
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
	});

	it("finds another manager's marker without walking the root", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const owner = openStore(root, scope);
		const peer = openStore(root, scope);
		try {
			owner.publishNoReplaceSync("owner-warm.log", Buffer.from("warm\n"));
			peer.publishNoReplaceSync("peer-warm.log", Buffer.from("warm\n"));
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("stop after marker");
			};
			expect(() => owner.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("stop after marker");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(markerFiles(root)).toHaveLength(1);
			const counter = installRootEntryCounter(scope);
			try {
				peer.replaceSync("session.jsonl", Buffer.from("peer recovered\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
		} finally {
			peer.close();
			owner.close();
		}
		expect(await Bun.file(destination).text()).toBe("peer recovered\n");
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
	});

	it("recovers a killed process's dead-publisher marker with one cold pass", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const live = openStore(root, scope);
		try {
			live.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const child = spawnKillFixture("pending-work");
			await child.exited;
			if (child.exitCode !== null) {
				throw new Error(`Fixture exited ${child.exitCode}: ${await new Response(child.stderr).text()}`);
			}
			expect(markerFiles(root)).toHaveLength(1);
			const counter = installRootEntryCounter(scope);
			try {
				live.replaceSync("session.jsonl", Buffer.from("live recovered\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				live.replaceSync("session.jsonl", Buffer.from("live warm again\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("live warm again\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			live.close();
		}
	});

	it("discovers an older version's unregistered receipts only on the next cold open, safely", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "warm destination\n");
		const predecessorPath = path.join(scope, "predecessor");
		await writePrivateFile(predecessorPath, "predecessor\n");
		const predecessor = await snapshot(predecessorPath);
		const warm = openStore(root, scope);
		try {
			warm.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const pending = path.join(scope, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
			await writePrivateFile(
				pending,
				JSON.stringify({
					version: 3,
					staging: path.join(scope, `.session.jsonl.${randomUUID()}.replacement`),
					destination,
					predecessor,
					successor: await snapshot(destination),
				}),
			);
			const pendingBytes = Buffer.from(await Bun.file(pending).arrayBuffer());
			const tempCleanup = path.join(root, `.cleanup-seed-${randomUUID()}`);
			await writePrivateFile(tempCleanup, "old unregistered cleanup receipt\n");
			const cleanupPath = path.join(scope, canonicalCleanupReceiptName(predecessor, await snapshot(tempCleanup)));
			fs.renameSync(tempCleanup, cleanupPath);
			const cleanupBytes = Buffer.from(await Bun.file(cleanupPath).arrayBuffer());
			const counter = installRootEntryCounter(scope);
			try {
				warm.replaceSync("session.jsonl", Buffer.from("warm save\n"));
				expect(counter.entries).toBe(0);
				counter.reset();
				expect(warm.readExpected("session.jsonl")?.bytes.toString("utf8")).toBe("warm save\n");
				expect(counter.entries).toBe(0);
				warm.publishNoReplaceSync("next-id", Buffer.from("41\n"), "artifact-id-control");
				expect(counter.entries).toBe(0);
				expect(await Bun.file(path.join(scope, "next-id")).text()).toBe("41\n");
				expect(warm.readExpected("next-id")?.bytes.toString("utf8")).toBe("41\n");
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("warm save\n");
			expect(Buffer.from(await Bun.file(pending).arrayBuffer())).toEqual(pendingBytes);
			expect(Buffer.from(await Bun.file(cleanupPath).arrayBuffer())).toEqual(cleanupBytes);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			warm.close();
		}

		const reopened = openStore(root, scope);
		try {
			const counter = installRootEntryCounter(scope);
			try {
				reopened.replaceSync("session.jsonl", Buffer.from("cold recovered\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				reopened.replaceSync("session.jsonl", Buffer.from("cold recovered again\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("cold recovered again\n");
			expect(await Bun.file(path.join(scope, "next-id")).text()).toBe("41\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			reopened.close();
		}
	});

	it("keeps a durable pre-publication marker across concurrent sweeps and removes it later", async () => {
		const scope = createScope(root);
		const child = spawnKillFixture("marker-before-receipt");
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
			);
		}
		const entries = fs.readdirSync(scope);
		expect(entries.filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
		expect(entries.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
		const prepared = entries.filter(name => name.startsWith(".gjc-replace-receipt-prepared-"));
		expect(prepared).toHaveLength(1);
		const markers = markerFiles(root);
		expect(markers).toHaveLength(1);
		const record = JSON.parse(await Bun.file(markers[0]!).text()) as Record<string, unknown>;
		expect(record).toMatchObject({
			version: 1,
			parentComponents: ["scope"],
			preparedName: prepared[0],
		});
		const pendingName = record.pendingName as string;
		const cleanupName = record.cleanupName as string;
		expect(pendingName.startsWith(".gjc-replace-receipt-pending-")).toBe(true);
		expect(cleanupName.startsWith(".gjc-replace-cleanup-")).toBe(true);
		expect(fs.existsSync(path.join(scope, pendingName))).toBe(false);
		expect(fs.existsSync(path.join(scope, cleanupName))).toBe(false);

		const concurrent = openStore(root, scope);
		try {
			concurrent.publishNoReplaceSync("concurrent.log", Buffer.from("concurrent\n"));
		} finally {
			concurrent.close();
		}
		expect(markerFiles(root)).toEqual(markers);
		expect(fs.existsSync(path.join(scope, prepared[0]!))).toBe(true);
		expect(fs.existsSync(path.join(scope, pendingName))).toBe(false);
		expect(fs.existsSync(path.join(scope, cleanupName))).toBe(false);

		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(markers[0]!, aged, aged);
		const later = openStore(root, scope);
		try {
			later.publishNoReplaceSync("later.log", Buffer.from("later\n"));
		} finally {
			later.close();
		}
		expect(markerFiles(root)).toEqual([]);
		expect(fs.existsSync(path.join(scope, prepared[0]!))).toBe(false);
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		expect(
			fs.readdirSync(scope).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
		).toEqual([]);
		expect(await Bun.file(path.join(scope, "session.jsonl")).text()).toBe("predecessor\n");
	});

	it("reclaims a markerless prepared receipt staging file after age", async () => {
		const scope = createScope(root);
		const child = spawnKillFixture("prepared-receipt");
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
			);
		}
		const entries = fs.readdirSync(scope);
		expect(entries.filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
		expect(entries.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
		const prepared = entries.filter(name => name.startsWith(".gjc-replace-receipt-prepared-"));
		expect(prepared).toHaveLength(1);
		const preparedPath = path.join(scope, prepared[0]!);
		expect((await Bun.file(preparedPath).arrayBuffer()).byteLength).toBeGreaterThan(0);
		expect(markerFiles(root)).toEqual([]);

		const fresh = openStore(root, scope);
		try {
			fresh.publishNoReplaceSync("fresh.log", Buffer.from("fresh\n"));
			await yieldRealIo(50);
		} finally {
			fresh.close();
		}
		expect(fs.existsSync(preparedPath)).toBe(true);

		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(preparedPath, aged, aged);
		const reopened = openStore(root, scope);
		try {
			reopened.publishNoReplaceSync("reclaimed.log", Buffer.from("reclaimed\n"));
			await waitForRealIo(() => !fs.existsSync(preparedPath));
		} finally {
			reopened.close();
		}
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		expect(
			fs.readdirSync(scope).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
		).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
		expect(await Bun.file(path.join(scope, "session.jsonl")).text()).toBe("predecessor\n");
	});

	it("does not remove an unrelated prepared-name file when the marker identity differs", async () => {
		const scope = createScope(root);
		const child = spawnKillFixture("marker-before-receipt");
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
			);
		}
		const entries = fs.readdirSync(scope);
		const prepared = entries.filter(name => name.startsWith(".gjc-replace-receipt-prepared-"));
		expect(prepared).toHaveLength(1);
		const preparedPath = path.join(scope, prepared[0]!);
		const markers = markerFiles(root);
		expect(markers).toHaveLength(1);

		const unrelatedSource = path.join(scope, "unrelated-source");
		await writePrivateFile(unrelatedSource, "unrelated\n");
		fs.renameSync(unrelatedSource, preparedPath);
		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(markers[0]!, aged, aged);
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("unrelated-control.log", Buffer.from("control\n"));
		} finally {
			store.close();
		}
		expect(markerFiles(root)).toEqual([]);
		expect(fs.existsSync(preparedPath)).toBe(true);
		expect(await Bun.file(preparedPath).text()).toBe("unrelated\n");
	});

	it("retains a prepared receipt and marker when staging repair fails transiently, then retries", async () => {
		const scope = createScope(root);
		const child = spawnKillFixture("marker-before-receipt");
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
			);
		}
		const entries = fs.readdirSync(scope);
		const prepared = entries.find(name => name.startsWith(".gjc-replace-receipt-prepared-"));
		const staging = entries.find(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement"));
		expect(prepared).toBeDefined();
		expect(staging).toBeDefined();
		const preparedPath = path.join(scope, prepared!);
		const stagingPath = path.join(scope, staging!);
		const markers = markerFiles(root);
		expect(markers).toHaveLength(1);
		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(markers[0]!, aged, aged);

		const realExactUnlinkDirect = native.exactUnlinkDirect;
		let failuresRemaining = 20;
		vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, expected) => {
			if (failuresRemaining > 0 && pathname === stagingPath) {
				failuresRemaining--;
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath: path.join(scope, ".gjc-remnant-reap-deferred-staging"),
				} as NativeExactUnlinkResult;
			}
			return realExactUnlinkDirect(pathname, expected);
		});
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("attempt.log", Buffer.from("attempt\n"));
			expect(markerFiles(root)).toEqual(markers);
			expect(fs.existsSync(preparedPath)).toBe(true);
			expect(fs.existsSync(stagingPath)).toBe(true);
			vi.restoreAllMocks();
			store.publishNoReplaceSync("retry.log", Buffer.from("retry\n"));
			expect(markerFiles(root)).toEqual([]);
			expect(fs.existsSync(preparedPath)).toBe(false);
			expect(fs.existsSync(stagingPath)).toBe(false);
		} finally {
			vi.restoreAllMocks();
			store.close();
		}
	});

	it("repairs a sibling scope's prepared staging during a cross-parent orphan sweep", async () => {
		const scopeA = createScope(root);
		const child = spawnKillFixture("marker-before-receipt");
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
			);
		}
		const entries = fs.readdirSync(scopeA);
		const prepared = entries.find(name => name.startsWith(".gjc-replace-receipt-prepared-"));
		const staging = entries.find(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement"));
		expect(prepared).toBeDefined();
		expect(staging).toBeDefined();
		const markers = markerFiles(root);
		expect(markers).toHaveLength(1);
		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(markers[0]!, aged, aged);

		const scopeB = path.join(root, "other-scope");
		fs.mkdirSync(scopeB, { recursive: true, mode: 0o700 });
		const sweeper = openStore(root, scopeB);
		try {
			sweeper.publishNoReplaceSync("sweep.log", Buffer.from("sweep\n"));
		} finally {
			sweeper.close();
		}
		expect(markerFiles(root)).toEqual([]);
		expect(fs.existsSync(path.join(scopeA, prepared!))).toBe(false);
		expect(
			fs.readdirSync(scopeA).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
		).toEqual([]);
		expect(await Bun.file(path.join(scopeA, "session.jsonl")).text()).toBe("predecessor\n");
	});
});

describe("unindexed old-writer recovery and marker failures", () => {
	async function interruptOldWriterAfterExchange(
		step: "old-writer-post-exchange" | "current-writer-post-exchange" = "old-writer-post-exchange",
		targetName?: string,
	): Promise<void> {
		const child = spawnKillFixture(step, targetName);
		await child.exited;
		if (child.exitCode !== null) {
			throw new Error(
				`Fixture exited ${child.exitCode} without killing after exchange: ${await new Response(child.stderr).text()}`,
			);
		}
	}

	it.skipIf(process.platform === "win32")(
		"persists and recovers a POSIX parent component containing a literal backslash",
		async () => {
			const scope = path.join(root, "scope with\\backslash");
			fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
			const destination = path.join(scope, "session.jsonl");
			await writePrivateFile(destination, "predecessor\n");
			const store = openStore(root, scope);
			try {
				ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
					if (step === "pending-work" && target === destination) throw new Error("backslash stop");
				};
				expect(() => store.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("backslash stop");
				delete ManagedSessionStorageTestHooks.afterReplaceStep;
				const markers = markerFiles(root);
				expect(markers).toHaveLength(1);
				const record = JSON.parse(await Bun.file(markers[0]!).text()) as Record<string, unknown>;
				expect(record.parentComponents).toEqual(["scope with\\backslash"]);
				const counter = installRootEntryCounter(scope);
				try {
					store.replaceSync("session.jsonl", Buffer.from("recovered\n"));
					expect(counter.entries).toBe(0);
				} finally {
					counter.restore();
				}
				expect(await Bun.file(destination).text()).toBe("recovered\n");
				expect(markerFiles(root)).toEqual([]);
			} finally {
				store.close();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"resolves literal-backslash managed roots when native realpath rejects them without weakening containment",
		async () => {
			const realNative = fs.realpathSync.native;
			vi.spyOn(fs.realpathSync, "native").mockImplementation(((pathname: fs.PathLike) => {
				if (String(pathname).includes("\\")) {
					const error = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
					error.code = "ENOENT";
					throw error;
				}
				return realNative(pathname);
			}) as typeof fs.realpathSync.native);
			const literalRoot = path.join(root, "literal\\managed-root");
			fs.mkdirSync(literalRoot, { recursive: true, mode: 0o700 });
			const prepared = prepareManagedDirectoryRoot(literalRoot);
			const resolved = managedDirectoryRoot(literalRoot);
			expect(prepared.canonicalPath).toBe(literalRoot);
			expect(resolved.canonicalPath).toBe(literalRoot);
			const store = new ManagedSessionDescendantStore(resolved, resolved.canonicalPath);
			try {
				store.publishNoReplaceSync("saved.log", Buffer.from("ok\n"));
				expect(await Bun.file(path.join(literalRoot, "saved.log")).text()).toBe("ok\n");
			} finally {
				store.close();
			}
			const outside = path.join(root, "outside");
			fs.mkdirSync(outside, { mode: 0o700 });
			const escapeLink = path.join(literalRoot, "escape");
			fs.symlinkSync(outside, escapeLink, "dir");
			expect(() => new ManagedSessionDescendantStore(resolved, escapeLink)).toThrow("Managed path contains symlink");
		},
	);

	it.skipIf(process.platform === "win32")(
		"resolves a differently cased literal-backslash root alias by filesystem identity",
		async () => {
			const realNative = fs.realpathSync.native;
			vi.spyOn(fs.realpathSync, "native").mockImplementation(((pathname: fs.PathLike) => {
				if (String(pathname).includes("\\")) {
					const error = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
					error.code = "ENOENT";
					throw error;
				}
				return realNative(pathname);
			}) as typeof fs.realpathSync.native);
			const actualRoot = path.join(root, "CaseRoot\\Managed");
			const actualScope = path.join(actualRoot, "scope");
			fs.mkdirSync(actualScope, { recursive: true, mode: 0o700 });
			const aliasRoot = path.join(root, "caseroot\\managed");
			const aliasScope = path.join(aliasRoot, "scope");
			// Linux is case-sensitive; simulate a case-insensitive volume by mapping the
			// differently cased root prefix to the same directories in lstat.
			const realLstat = fs.lstatSync;
			vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
				const resolved = path.resolve(String(target));
				if (resolved === aliasRoot || resolved.startsWith(`${aliasRoot}${path.sep}`)) {
					const mapped = path.join(actualRoot, path.relative(aliasRoot, resolved));
					return realLstat(mapped, options as never);
				}
				return realLstat(target, options as never);
			}) as typeof fs.lstatSync);
			const authority = managedDirectoryRoot(actualRoot);
			const aliased = new ManagedSessionDescendantStore(authority, aliasScope);
			try {
				aliased.publishNoReplaceSync("saved.log", Buffer.from("via alias\n"));
				expect(await Bun.file(path.join(actualScope, "saved.log")).text()).toBe("via alias\n");
			} finally {
				aliased.close();
			}
			vi.restoreAllMocks();
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps differently cased literal-backslash directories distinct on a case-sensitive volume",
		async () => {
			const realNative = fs.realpathSync.native;
			vi.spyOn(fs.realpathSync, "native").mockImplementation(((pathname: fs.PathLike) => {
				if (String(pathname).includes("\\")) {
					const error = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
					error.code = "ENOENT";
					throw error;
				}
				return realNative(pathname);
			}) as typeof fs.realpathSync.native);
			const upperRoot = path.join(root, "CaseDistinct\\Root");
			const lowerRoot = path.join(root, "casedistinct\\root");
			fs.mkdirSync(path.join(upperRoot, "scope"), { recursive: true, mode: 0o700 });
			fs.mkdirSync(path.join(lowerRoot, "scope"), { recursive: true, mode: 0o700 });
			const authority = managedDirectoryRoot(upperRoot);
			expect(() => new ManagedSessionDescendantStore(authority, path.join(lowerRoot, "scope"))).toThrow(
				"Managed path escapes configured root",
			);
			vi.restoreAllMocks();
		},
	);

	it("leaves a failed marker registration discoverable by the active store's next mutation", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "staging" && target === destination)
					// This synchronous hook must inject the marker-root obstacle before the replacement proceeds.
					fs.writeFileSync(path.join(root, ".gjc-pending-work"), "not a directory", { mode: 0o600 });
			};
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			fs.unlinkSync(path.join(root, ".gjc-pending-work"));
			expect(markerFiles(root)).toEqual([]);
			const counter = installRootEntryCounter(scope);
			try {
				store.replaceSync("session.jsonl", Buffer.from("recovered\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("recovered\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(
				fs.readdirSync(scope).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
			).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("repairs an old writer's interrupted exchange before active-store reads and retries once", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange();
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
			expect(markerFiles(root)).toEqual([]);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);
			const counter = installRootEntryCounter(scope);
			try {
				const descriptor = store.descriptorExpected("session.jsonl");
				expect(descriptor?.size).toBe(Buffer.byteLength("successor\n"));
				expect(counter.entries).toBeGreaterThan(0);
				expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
				counter.reset();
				const captured = store.readExpected("session.jsonl");
				expect(captured?.bytes.toString("utf8")).toBe("successor\n");
				expect(counter.entries).toBe(0);
				counter.reset();
				store.replaceSync("session.jsonl", Buffer.from("warm recovered\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("warm recovered\n");
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
		} finally {
			store.close();
		}
	});

	it("repairs an old writer's interrupted exchange before an active-store replacement retries once", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange();
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
			const counter = installRootEntryCounter(scope);
			try {
				store.replaceSync("session.jsonl", Buffer.from("mutated after old writer\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				store.replaceSync("session.jsonl", Buffer.from("warm save\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("warm save\n");
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
		} finally {
			store.close();
		}
	});

	for (const step of ["old-writer-receipt-pending", "old-writer-cleanup-receipt"] as const) {
		it(`keeps active reads, saves, and ID allocation correct with ${step} before next cold open`, async () => {
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			const warm = openStore(root, scope);
			try {
				warm.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
				const child = spawnKillFixture(step);
				await child.exited;
				if (child.exitCode !== null) {
					throw new Error(
						`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
					);
				}
				const entries = fs.readdirSync(scope);
				const leftovers = entries.filter(
					name => name.startsWith(".gjc-replace-receipt-pending-") || name.startsWith(".gjc-replace-cleanup-"),
				);
				expect(leftovers).toHaveLength(1);
				if (step === "old-writer-receipt-pending")
					expect(leftovers[0]!.startsWith(".gjc-replace-receipt-pending-")).toBe(true);
				else expect(leftovers[0]!.startsWith(".gjc-replace-cleanup-")).toBe(true);
				expect(markerFiles(root)).toEqual([]);
				const leftoverBytes = Buffer.from(await Bun.file(path.join(scope, leftovers[0]!)).arrayBuffer());

				expect(warm.readExpected("session.jsonl")?.bytes.toString("utf8")).toBe("predecessor\n");
				warm.replaceSync("session.jsonl", Buffer.from("warm save\n"));
				warm.publishNoReplaceSync("next-id", Buffer.from("41\n"), "artifact-id-control");
				expect(warm.readExpected("next-id")?.bytes.toString("utf8")).toBe("41\n");
				expect(await Bun.file(destination).text()).toBe("warm save\n");
				expect(Buffer.from(await Bun.file(path.join(scope, leftovers[0]!)).arrayBuffer())).toEqual(leftoverBytes);
			} finally {
				warm.close();
			}

			const leftoversBeforeCold = fs
				.readdirSync(scope)
				.filter(
					name => name.startsWith(".gjc-replace-receipt-pending-") || name.startsWith(".gjc-replace-cleanup-"),
				);
			expect(leftoversBeforeCold).toHaveLength(1);
			const cold = openStore(root, scope);
			try {
				expect(cold.readExpected("session.jsonl")?.bytes.toString("utf8")).toBe("warm save\n");
				cold.replaceSync("session.jsonl", Buffer.from("cold save\n"));
				expect(await Bun.file(destination).text()).toBe("cold save\n");
				expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
				expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
				expect(
					fs
						.readdirSync(scope)
						.filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
				).toEqual([]);
				expect(markerFiles(root)).toEqual([]);
			} finally {
				cold.close();
			}
		});
	}

	it("cleans pre-exchange old-writer next-id staging on the next cold mutation", async () => {
		const scope = createScope(root);
		const warm = openStore(root, scope);
		try {
			warm.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const child = spawnKillFixture("old-writer-cleanup-receipt", "next-id");
			await child.exited;
			if (child.exitCode !== null) {
				throw new Error(
					`Fixture exited ${child.exitCode} without killing: ${await new Response(child.stderr).text()}`,
				);
			}
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);
			expect(
				fs.readdirSync(scope).filter(name => name.startsWith(".next-id.") && name.endsWith(".replacement")),
			).toHaveLength(1);
			expect(warm.readExpected("next-id")?.bytes.toString("utf8")).toBe("predecessor\n");
		} finally {
			warm.close();
		}
		const cold = openStore(root, scope);
		try {
			cold.replaceSync("next-id", Buffer.from("cold-next\n"));
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(
				fs.readdirSync(scope).filter(name => name.startsWith(".next-id.") && name.endsWith(".replacement")),
			).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			cold.close();
		}
	});

	it("recovers marker-explained post-exchange residue with one cold pass for the dead publisher", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange("current-writer-post-exchange");
			expect(markerFiles(root)).toHaveLength(1);
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(1);
			const counter = installRootEntryCounter(scope);
			try {
				const descriptor = store.descriptorExpected("session.jsonl");
				expect(descriptor?.size).toBe(Buffer.byteLength("successor\n"));
				expect(counter.entries).toBeGreaterThan(0);
				expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
				counter.reset();
				expect(store.readExpected("session.jsonl")?.bytes.toString("utf8")).toBe("successor\n");
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("finds an unmarked receipt beside a dead publisher's marker on a warm store", async () => {
		const scope = createScope(root);
		const sessionDestination = path.join(scope, "session.jsonl");
		const otherDestination = path.join(scope, "other.jsonl");
		await writePrivateFile(sessionDestination, "predecessor\n");
		await writePrivateFile(otherDestination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange("current-writer-post-exchange", "session.jsonl");
			await interruptOldWriterAfterExchange("old-writer-post-exchange", "other.jsonl");
			expect(markerFiles(root)).toHaveLength(1);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toHaveLength(2);
			const counter = installRootEntryCounter(scope);
			try {
				store.replaceSync("warm.log", Buffer.from("after evidence\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				store.replaceSync("warm.log", Buffer.from("warm again\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(sessionDestination).text()).toBe("successor\n");
			expect(await Bun.file(otherDestination).text()).toBe("successor\n");
			expect(fs.lstatSync(sessionDestination, { bigint: true }).nlink).toBe(1n);
			expect(fs.lstatSync(otherDestination, { bigint: true }).nlink).toBe(1n);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("retries dead-publisher cold reconciliation after a transient failure", async () => {
		const scope = createScope(root);
		const sessionDestination = path.join(scope, "session.jsonl");
		const otherDestination = path.join(scope, "other.jsonl");
		await writePrivateFile(sessionDestination, "predecessor\n");
		await writePrivateFile(otherDestination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange("current-writer-post-exchange", "session.jsonl");
			await interruptOldWriterAfterExchange("old-writer-post-exchange", "other.jsonl");
			expect(markerFiles(root)).toHaveLength(1);
			const realOpendirSync = fs.opendirSync;
			let failed = false;
			const opendirSpy = vi.spyOn(fs, "opendirSync");
			opendirSpy.mockImplementation(((target: fs.PathLike, options?: fs.OpenDirOptions) => {
				if (!failed && path.resolve(String(target)) === path.resolve(scope)) {
					failed = true;
					throw new Error("transient cold reconciliation failure");
				}
				return realOpendirSync(target, options);
			}) as typeof fs.opendirSync);
			try {
				expect(() => store.replaceSync("warm.log", Buffer.from("transient\n"))).toThrow(
					"transient cold reconciliation failure",
				);
			} finally {
				opendirSpy.mockRestore();
			}
			expect(failed).toBe(true);
			const counter = installRootEntryCounter(scope);
			try {
				store.replaceSync("warm.log", Buffer.from("after retry\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				store.replaceSync("warm.log", Buffer.from("warm after retry\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(sessionDestination).text()).toBe("successor\n");
			expect(await Bun.file(otherDestination).text()).toBe("successor\n");
			expect(fs.lstatSync(sessionDestination, { bigint: true }).nlink).toBe(1n);
			expect(fs.lstatSync(otherDestination, { bigint: true }).nlink).toBe(1n);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("keeps read-only stores non-mutating when an old writer left an unexplained hard link", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await interruptOldWriterAfterExchange("current-writer-post-exchange");
		const before = fs.readdirSync(scope).sort();
		const receipt = before.find(name => name.startsWith(".gjc-replace-cleanup-"));
		expect(receipt).toBeDefined();
		const receiptBefore = Buffer.from(await Bun.file(path.join(scope, receipt!)).arrayBuffer());
		const scopeStat = fs.lstatSync(scope, { bigint: true });
		const readOnly = new ManagedSessionDescendantStore(
			managedDirectoryRoot(root),
			scope,
			undefined,
			undefined,
			undefined,
			{ canonicalPath: scope, dev: scopeStat.dev, ino: scopeStat.ino },
			"read-only",
		);
		const counter = installRootEntryCounter(scope);
		try {
			expect(() => readOnly.descriptorExpected("session.jsonl")).toThrow("source_changed");
			expect(() => readOnly.readExpected("session.jsonl")).toThrow("source_changed");
			expect(() => readOnly.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_store_read_only",
			);
			expect(counter.entries).toBe(0);
		} finally {
			counter.restore();
			readOnly.close();
		}
		expect(fs.readdirSync(scope).sort()).toEqual(before);
		expect(Buffer.from(await Bun.file(path.join(scope, receipt!)).arrayBuffer())).toEqual(receiptBefore);
		expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
		expect(markerFiles(root)).toHaveLength(1);
	});

	it("does not sweep an orphan marker when closing a read-only store", async () => {
		const scope = createScope(root);
		await interruptOldWriterAfterExchange("current-writer-post-exchange");
		const receipt = fs.readdirSync(scope).find(name => name.startsWith(".gjc-replace-cleanup-"));
		expect(receipt).toBeDefined();
		fs.unlinkSync(path.join(scope, receipt!));
		const markersBefore = markerFiles(root);
		expect(markersBefore).toHaveLength(1);
		const scopeStat = fs.lstatSync(scope, { bigint: true });
		const readOnly = new ManagedSessionDescendantStore(
			managedDirectoryRoot(root),
			scope,
			undefined,
			undefined,
			undefined,
			{ canonicalPath: scope, dev: scopeStat.dev, ino: scopeStat.ino },
			"read-only",
		);
		readOnly.close();
		expect(markerFiles(root)).toEqual(markersBefore);
		expect(fs.existsSync(path.dirname(markersBefore[0]!))).toBe(true);
	});

	it("bounds repeated cold reconciliation when a file stays multiply linked", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "linked\n");
		const external = path.join(scope, "external-link");
		fs.linkSync(destination, external);
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const counter = installRootEntryCounter(scope);
			try {
				expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
				expect(counter.entries).toBe(0);
				counter.reset();
				expect(() => store.descriptorExpected("session.jsonl")).toThrow("source_changed");
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
		} finally {
			store.close();
		}
	});

	it("retries unexplained hardlink recovery after a transient cold failure", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const external = path.join(scope, "external-link");
			fs.linkSync(destination, external);
			const realOpendirSync = fs.opendirSync;
			let failed = false;
			const opendirSpy = vi.spyOn(fs, "opendirSync");
			opendirSpy.mockImplementation(((target: fs.PathLike, options?: fs.OpenDirOptions) => {
				if (!failed && path.resolve(String(target)) === path.resolve(scope)) {
					failed = true;
					throw new Error("transient hardlink cold failure");
				}
				return realOpendirSync(target, options);
			}) as typeof fs.opendirSync);
			try {
				expect(() => store.readExpected("session.jsonl")).toThrow("transient hardlink cold failure");
			} finally {
				opendirSpy.mockRestore();
			}
			expect(failed).toBe(true);
			const counter = installRootEntryCounter(scope);
			try {
				expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			await fs.promises.unlink(external);
			expect(store.readExpected("session.jsonl")?.bytes.toString("utf8")).toBe("predecessor\n");
		} finally {
			store.close();
		}
	});

	it("rejects legacy or unsafe parent path encodings in pending-work markers", async () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["missing components", {}],
			["legacy parentRelative", { parentRelative: "scope" }],
			["empty components", { parentComponents: [] }],
			["empty component", { parentComponents: [""] }],
			["dot component", { parentComponents: ["."] }],
			["parent component", { parentComponents: [".."] }],
			["separator component", { parentComponents: ["a/b"] }],
			["nul component", { parentComponents: ["a\0b"] }],
		];
		for (const [index, [, replacement]] of cases.entries()) {
			const caseRoot = path.join(root, `invalid-marker-${index}`);
			fs.mkdirSync(caseRoot, { recursive: true, mode: 0o700 });
			const scope = createScope(caseRoot);
			const destination = path.join(scope, "session.jsonl");
			await writePrivateFile(destination, "predecessor\n");
			const store = openStore(caseRoot, scope);
			try {
				store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
				ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
					if (step === "pending-work" && target === destination) throw new Error("stop marker");
				};
				expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow("stop marker");
				delete ManagedSessionStorageTestHooks.afterReplaceStep;
				const markers = markerFiles(caseRoot);
				expect(markers).toHaveLength(1);
				const record = JSON.parse(await Bun.file(markers[0]!).text()) as Record<string, unknown>;
				delete record.parentComponents;
				Object.assign(record, replacement);
				await writePrivateFile(markers[0]!, JSON.stringify(record));
				expect(() => store.replaceSync("session.jsonl", Buffer.from("rejected\n"))).toThrow(
					"managed_replace_cleanup_receipt_invalid",
				);
			} finally {
				delete ManagedSessionStorageTestHooks.afterReplaceStep;
				store.close();
			}
		}
	});

	it("retains a cleanup receipt when staging removal reports detached cleanup_pending and retries repair", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange();
			const receiptName = fs.readdirSync(scope).find(name => name.startsWith(".gjc-replace-cleanup-"));
			const stagingName = fs
				.readdirSync(scope)
				.find(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement"));
			expect(receiptName).toBeDefined();
			expect(stagingName).toBeDefined();
			const stagingPath = path.join(scope, stagingName!);
			const detachedPath = path.join(
				scope,
				`.gjc-remnant-reap-${Buffer.from("session.jsonl").toString("hex")}-${randomUUID()}`,
			);
			const realExactUnlinkDirect = native.exactUnlinkDirect;
			let failuresRemaining = 2;
			vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, expected) => {
				if (failuresRemaining > 0 && pathname === stagingPath) {
					failuresRemaining--;
					return { ok: false, code: "cleanup_pending", detachedPath } as NativeExactUnlinkResult;
				}
				return realExactUnlinkDirect(pathname, expected);
			});
			expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
			expect(await Bun.file(path.join(scope, receiptName!)).text()).toContain("successor");
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(2n);
			expect(markerFiles(root)).toHaveLength(1);
			store.replaceSync("session.jsonl", Buffer.from("recovered after cleanup failure\n"));
			expect(await Bun.file(destination).text()).toBe("recovered after cleanup failure\n");
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(
				fs.readdirSync(scope).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
			).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("keeps a cleanup receipt while a detached staging alias still pins the destination", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await interruptOldWriterAfterExchange();
			const stagingName = fs
				.readdirSync(scope)
				.find(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement"));
			expect(stagingName).toBeDefined();
			const stagingPath = path.join(scope, stagingName!);
			const detachedPath = path.join(
				scope,
				`.gjc-remnant-reap-${Buffer.from("session.jsonl").toString("hex")}-${randomUUID()}`,
			);
			const realExactUnlinkDirect = native.exactUnlinkDirect;
			let firstAttempt = true;
			vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, expected) => {
				if (firstAttempt && pathname === stagingPath) {
					firstAttempt = false;
					fs.renameSync(stagingPath, detachedPath);
					return { ok: false, code: "cleanup_pending", detachedPath } as NativeExactUnlinkResult;
				}
				return realExactUnlinkDirect(pathname, expected);
			});
			expect(() => store.readExpected("session.jsonl")).toThrow("source_changed");
			const receiptName = fs.readdirSync(scope).find(name => name.startsWith(".gjc-replace-cleanup-"));
			expect(receiptName).toBeDefined();
			expect(markerFiles(root)).toHaveLength(1);
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow("source_changed");
			expect(fs.readdirSync(scope).some(name => name.startsWith(".gjc-replace-cleanup-"))).toBe(true);
			expect(markerFiles(root)).toHaveLength(1);
			fs.unlinkSync(detachedPath);
			expect(fs.lstatSync(destination, { bigint: true }).nlink).toBe(1n);
			store.replaceSync("session.jsonl", Buffer.from("recovered after alias removal\n"));
			expect(await Bun.file(destination).text()).toBe("recovered after alias removal\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});
});

describe("pending-work placement and orphan reclamation", () => {
	it("shares the configured-root marker namespace with a nested destination store", async () => {
		const configuredRoot = path.join(root, "agent");
		fs.mkdirSync(configuredRoot, { mode: 0o700 });
		const sessionsDir = path.join(configuredRoot, "sessions");
		fs.mkdirSync(sessionsDir, { mode: 0o700 });
		const scope = path.join(sessionsDir, "nested");
		fs.mkdirSync(scope, { mode: 0o700 });
		const artifactsDir = path.join(scope, "artifacts");
		fs.mkdirSync(artifactsDir, { mode: 0o700 });
		const destination = path.join(artifactsDir, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const parent = new ManagedSessionDescendantStore(
			managedDirectoryRoot(configuredRoot),
			artifactsDir,
			undefined,
			undefined,
			configuredRoot,
		);
		const nested = new ManagedSessionDescendantStore(
			managedDirectoryRoot(artifactsDir),
			artifactsDir,
			undefined,
			undefined,
			configuredRoot,
		);
		try {
			parent.publishNoReplaceSync("parent-warm.log", Buffer.from("warm\n"));
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("nested stop");
			};
			expect(() => nested.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("nested stop");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(markerFiles(configuredRoot)).toHaveLength(1);
			expect(fs.existsSync(path.join(artifactsDir, ".gjc-pending-work"))).toBe(false);
			const counter = installRootEntryCounter(artifactsDir);
			try {
				parent.replaceSync("session.jsonl", Buffer.from("nested recovered\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			vi.restoreAllMocks();
			expect(await Bun.file(destination).text()).toBe("nested recovered\n");
			expect(markerFiles(configuredRoot)).toEqual([]);
		} finally {
			nested.close();
			parent.close();
		}
	});

	for (const nesting of [
		{ name: "warm broad, refusing narrow", warm: "broad", refuse: "narrow" },
		{ name: "warm narrow, refusing broad", warm: "narrow", refuse: "broad" },
	] as const) {
		for (const parentKind of ["direct", "nested"] as const) {
			for (const mode of ["path-backed", "retained"] as const) {
				it(`stops a warm store through another configured root (${nesting.name}, ${parentKind} parent, ${mode})`, async () => {
					if (mode === "retained" && process.platform !== "linux") return;
					const sharedRoot = path.join(root, "sharedRoot");
					fs.mkdirSync(sharedRoot, { mode: 0o700 });
					const scope = path.join(sharedRoot, "artifacts");
					fs.mkdirSync(scope, { mode: 0o700 });
					const parent = parentKind === "nested" ? path.join(scope, "nested") : scope;
					if (parentKind === "nested") fs.mkdirSync(parent, { mode: 0o700 });
					const relativeDestination = parentKind === "nested" ? "nested/session.jsonl" : "session.jsonl";
					const destination = path.join(parent, "session.jsonl");
					await writePrivateFile(destination, "predecessor\n");
					const configured = (side: "broad" | "narrow") => (side === "broad" ? root : sharedRoot);
					const openWithMode = (configuredRoot: string, retained: boolean) => {
						ManagedSessionStorageTestHooks.forcePathBacked = !retained;
						try {
							return new ManagedSessionDescendantStore(managedDirectoryRoot(configuredRoot), scope);
						} finally {
							ManagedSessionStorageTestHooks.forcePathBacked = true;
						}
					};
					const warm = openWithMode(configured(nesting.warm), mode === "retained");
					const refuse = openWithMode(configured(nesting.refuse), false);
					let replaceSpy: ReturnType<typeof vi.spyOn> | undefined;
					let unlinkSpy: ReturnType<typeof vi.spyOn> | undefined;
					let exactUnlinkSpy: ReturnType<typeof vi.spyOn> | undefined;
					try {
						warm.publishNoReplaceSync(
							parentKind === "nested" ? "nested/warm.log" : "warm.log",
							Buffer.from("warm\n"),
						);
						const originalExactReplace = native.exactReplacePath;
						replaceSpy = vi
							.spyOn(native, "exactReplacePath")
							.mockImplementation((source, target, successor, predecessor) =>
								target === destination
									? { ok: false, code: "destination_busy" }
									: originalExactReplace(source, target, successor, predecessor),
							);
						const originalUnlinkSync = fs.unlinkSync;
						unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
							if (String(file).endsWith(".replacement"))
								throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
							return originalUnlinkSync(file);
						});
						expect(() => refuse.replaceSync(relativeDestination, Buffer.from("refused\n"))).toThrow(
							"destination_busy",
						);
						replaceSpy.mockRestore();
						replaceSpy = undefined;
						unlinkSpy.mockRestore();
						unlinkSpy = undefined;
						const replacementFiles = () => fs.readdirSync(parent).filter(name => name.endsWith(".replacement"));
						const receipts = () =>
							fs.readdirSync(parent).filter(name => name.startsWith(".gjc-replace-cleanup-"));
						expect(replacementFiles()).toHaveLength(1);
						expect(receipts()).toHaveLength(1);
						expect(markerFiles(configured(nesting.refuse))).toHaveLength(1);
						const stagingPath = path.join(parent, replacementFiles()[0]!);
						const originalExactUnlink = native.exactUnlinkDirect;
						exactUnlinkSpy = vi
							.spyOn(native, "exactUnlinkDirect")
							.mockImplementation((pathname, expected) =>
								pathname === stagingPath
									? { ok: false, code: "io_error" }
									: originalExactUnlink(pathname, expected),
							);
						expect(() => warm.replaceSync(relativeDestination, Buffer.from("blocked\n"))).toThrow(
							"managed_replace_receipt_cleanup_pending:io_error",
						);
						expect(await Bun.file(destination).text()).toBe("predecessor\n");
						expect(replacementFiles()).toEqual([path.basename(stagingPath)]);
						expect(receipts()).toHaveLength(1);
						exactUnlinkSpy.mockRestore();
						exactUnlinkSpy = undefined;
						warm.replaceSync(relativeDestination, Buffer.from("final\n"));
						expect(await Bun.file(destination).text()).toBe("final\n");
						expect(replacementFiles()).toEqual([]);
						expect(receipts()).toEqual([]);
						expect(markerFiles(root)).toEqual([]);
						expect(markerFiles(sharedRoot)).toEqual([]);
						for (const markerRoot of [
							path.join(root, ".gjc-pending-work"),
							path.join(sharedRoot, ".gjc-pending-work"),
						]) {
							if (fs.existsSync(markerRoot)) expect(fs.readdirSync(markerRoot)).toEqual([]);
						}
						expect(fs.readdirSync(parent).filter(name => name.startsWith(".gjc-refused-copy-"))).toEqual([]);
					} finally {
						replaceSpy?.mockRestore();
						unlinkSpy?.mockRestore();
						exactUnlinkSpy?.mockRestore();
						warm.close();
						refuse.close();
						delete ManagedSessionStorageTestHooks.afterReplaceStep;
					}
				});
			}
		}
	}

	it("discovers a marker across different configured roots and reclaims both key directories", async () => {
		const sharedRoot = path.join(root, "sharedRoot");
		fs.mkdirSync(sharedRoot, { mode: 0o700 });
		const artifactsDir = path.join(sharedRoot, "artifacts");
		fs.mkdirSync(artifactsDir, { mode: 0o700 });
		const destination = path.join(artifactsDir, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const narrowStore = new ManagedSessionDescendantStore(managedDirectoryRoot(sharedRoot), artifactsDir);
		const broadStore = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		try {
			broadStore.publishNoReplaceSync("broad-warm.log", Buffer.from("warm\n"));
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("leave alternate-root marker");
			};
			expect(() => narrowStore.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow(
				"leave alternate-root marker",
			);
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(markerFiles(sharedRoot)).toHaveLength(1);
			const counter = installRootEntryCounter(artifactsDir);
			try {
				broadStore.replaceSync("session.jsonl", Buffer.from("broad save\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("broad save\n");
			expect(markerFiles(root)).toEqual([]);
			expect(markerFiles(sharedRoot)).toEqual([]);
			for (const markerRoot of [path.join(root, ".gjc-pending-work"), path.join(sharedRoot, ".gjc-pending-work")]) {
				if (fs.existsSync(markerRoot)) expect(fs.readdirSync(markerRoot)).toEqual([]);
			}
			expect(fs.readdirSync(artifactsDir).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		} finally {
			broadStore.close();
			narrowStore.close();
		}
		const reopened = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		try {
			reopened.replaceSync("session.jsonl", Buffer.from("reopened save\n"));
			reopened.replaceSync("session.jsonl", Buffer.from("reopened drained\n"));
			expect(await Bun.file(destination).text()).toBe("reopened drained\n");
			expect(markerFiles(root)).toEqual([]);
			expect(markerFiles(sharedRoot)).toEqual([]);
		} finally {
			reopened.close();
		}
		const sweeper = new ManagedSessionDescendantStore(managedDirectoryRoot(sharedRoot), artifactsDir);
		try {
			sweeper.publishNoReplaceSync("sweep.log", Buffer.from("sweep\n"));
			expect(await Bun.file(destination).text()).toBe("reopened drained\n");
			expect(markerFiles(root)).toEqual([]);
			expect(markerFiles(sharedRoot)).toEqual([]);
			for (const markerRoot of [path.join(root, ".gjc-pending-work"), path.join(sharedRoot, ".gjc-pending-work")]) {
				if (fs.existsSync(markerRoot)) expect(fs.readdirSync(markerRoot)).toEqual([]);
			}
		} finally {
			sweeper.close();
		}
	});

	it("ignores insecure marker directories in ancestors that are not the store's own root", async () => {
		const sharedRoot = path.join(root, "sharedRoot");
		fs.mkdirSync(sharedRoot, { mode: 0o700 });
		const scope = path.join(sharedRoot, "artifacts");
		fs.mkdirSync(scope, { mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), scope);
		const markerRoot = path.join(sharedRoot, ".gjc-pending-work");
		const key = createHash("sha256")
			.update(`pending-work-v1\0${JSON.stringify(["artifacts"])}`)
			.digest("hex");
		try {
			fs.writeFileSync(markerRoot, "not a directory", { mode: 0o600 });
			store.replaceSync("session.jsonl", Buffer.from("one\n"));
			expect(await Bun.file(destination).text()).toBe("one\n");
			fs.unlinkSync(markerRoot);

			const target = path.join(root, "symlink-target");
			fs.mkdirSync(target, { mode: 0o700 });
			fs.symlinkSync(target, markerRoot, "dir");
			store.replaceSync("session.jsonl", Buffer.from("two\n"));
			expect(await Bun.file(destination).text()).toBe("two\n");
			expect(fs.readdirSync(target)).toEqual([]);
			fs.unlinkSync(markerRoot);

			fs.mkdirSync(markerRoot, { mode: 0o700 });
			fs.symlinkSync(target, path.join(markerRoot, key), "dir");
			store.replaceSync("session.jsonl", Buffer.from("three\n"));
			expect(await Bun.file(destination).text()).toBe("three\n");
			fs.unlinkSync(path.join(markerRoot, key));
			fs.rmdirSync(markerRoot);

			if (process.platform !== "win32") {
				fs.mkdirSync(markerRoot, { mode: 0o700 });
				fs.chmodSync(markerRoot, 0o755);
				store.replaceSync("session.jsonl", Buffer.from("four\n"));
				expect(await Bun.file(destination).text()).toBe("four\n");
			}
		} finally {
			store.close();
		}
	});

	it("fails closed on malformed marker evidence found in a non-own ancestor", async () => {
		const sharedRoot = path.join(root, "sharedRoot");
		fs.mkdirSync(sharedRoot, { mode: 0o700 });
		const scope = path.join(sharedRoot, "artifacts");
		fs.mkdirSync(scope, { mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const markerRoot = path.join(sharedRoot, ".gjc-pending-work");
		const key = createHash("sha256")
			.update(`pending-work-v1\0${JSON.stringify(["artifacts"])}`)
			.digest("hex");
		fs.mkdirSync(path.join(markerRoot, key), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(markerRoot, key, "unexpected"), "x", { mode: 0o600 });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), scope);
		try {
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			expect(await Bun.file(destination).text()).toBe("predecessor\n");
		} finally {
			store.close();
		}
	});

	it("skips an ancestor whose parent path is too long for a marker", async () => {
		const deepRoot = path.join(root, ...componentsWithJoinedLength(1100));
		fs.mkdirSync(deepRoot, { recursive: true, mode: 0o700 });
		const sharedRoot = path.join(deepRoot, "sharedRoot");
		fs.mkdirSync(sharedRoot, { mode: 0o700 });
		const scope = path.join(sharedRoot, "artifacts");
		fs.mkdirSync(scope, { mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const components = path.relative(root, scope).split(path.sep);
		const key = createHash("sha256")
			.update(`pending-work-v1\0${JSON.stringify(components)}`)
			.digest("hex");
		const longMarkerRoot = path.join(root, ".gjc-pending-work");
		fs.mkdirSync(path.join(longMarkerRoot, key), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(longMarkerRoot, key, "unexpected"), "x", { mode: 0o600 });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(deepRoot), scope);
		try {
			store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			expect(await Bun.file(destination).text()).toBe("successor\n");
		} finally {
			store.close();
		}
	});

	it("never places a marker under a session-rooted picker-style store", async () => {
		const sessionDir = path.join(root, "session");
		fs.mkdirSync(sessionDir, { mode: 0o700 });
		const destination = path.join(sessionDir, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(sessionDir), sessionDir);
		try {
			store.replaceSync("session.jsonl", Buffer.from("picker updated\n"));
			expect(await Bun.file(destination).text()).toBe("picker updated\n");
			expect(fs.existsSync(path.join(sessionDir, ".gjc-pending-work"))).toBe(false);
			expect(fs.readdirSync(sessionDir).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("does not create markers for direct staged file replacements", async () => {
		const stagingDir = path.join(root, ".staging");
		fs.mkdirSync(stagingDir, { mode: 0o700 });
		const destination = path.join(stagingDir, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const expected = captureManagedFileNoFollow(destination).identity;
		const steps: string[] = [];
		ManagedSessionStorageTestHooks.afterReplaceStep = step => steps.push(step);
		try {
			replaceManagedFileSync(
				destination,
				Buffer.from("staged replacement\n"),
				managedDirectoryRoot(stagingDir),
				"default",
				undefined,
				expected,
				"staged",
			);
			expect(await Bun.file(destination).text()).toBe("staged replacement\n");
			expect(fs.existsSync(path.join(stagingDir, ".gjc-pending-work"))).toBe(false);
			expect(steps).not.toContain("pending-work");
		} finally {
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
		}
	});

	it("reclaims a key directory when its parent directory is deleted", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const owner = openStore(root, scope);
		try {
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("leave orphan");
			};
			expect(() => owner.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("leave orphan");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
		} finally {
			owner.close();
		}
		expect(markerFiles(root)).toHaveLength(1);
		fs.rmSync(scope, { recursive: true, force: true });
		const otherScope = createScope(root);
		const other = openStore(root, otherScope);
		try {
			other.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			expect(markerFiles(root)).toEqual([]);
		} finally {
			other.close();
		}
	});

	it("reclaims a key directory after the parent is renamed", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const owner = openStore(root, scope);
		try {
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("leave moved orphan");
			};
			expect(() => owner.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("leave moved orphan");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(markerFiles(root)).toHaveLength(1);
			const pendingName = fs.readdirSync(scope).find(name => name.startsWith(".gjc-replace-receipt-pending-"));
			if (!pendingName) throw new Error("pending receipt missing");
			fs.unlinkSync(path.join(scope, pendingName));
			const moved = path.join(root, "moved");
			fs.renameSync(scope, moved);
			const movedStore = openStore(root, moved);
			try {
				movedStore.publishNoReplaceSync("new.log", Buffer.from("new\n"));
				expect(markerFiles(root)).toEqual([]);
				expect(await Bun.file(path.join(moved, "session.jsonl")).text()).toBe("predecessor\n");
			} finally {
				movedStore.close();
			}
		} finally {
			owner.close();
		}
	});

	it("reclaims a marker when close observes its parent already deleted", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const owner = openStore(root, scope);
		try {
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("close orphan");
			};
			expect(() => owner.replaceSync("session.jsonl", Buffer.from("interrupted\n"))).toThrow("close orphan");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(markerFiles(root)).toHaveLength(1);
			fs.rmSync(scope, { recursive: true, force: true });
		} finally {
			owner.close();
		}
		expect(markerFiles(root)).toEqual([]);
	});
});

describe("pending-work bounded root accounting", () => {
	it("keeps repeated awaited path-backed publishNoReplace warm calls at zero root entries", async () => {
		const scope = createScope(root);
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const counter = installRootEntryCounter(scope);
			try {
				for (let index = 0; index < 6; index++) {
					await store.publishNoReplace(`async-${index}.log`, Buffer.from(`async body ${index}\n`));
					expect(counter.entries).toBe(0);
				}
			} finally {
				counter.restore();
			}
			for (let index = 0; index < 6; index++) {
				expect(await Bun.file(path.join(scope, `async-${index}.log`)).text()).toBe(`async body ${index}\n`);
			}
		} finally {
			store.close();
		}
	});

	for (const siblingCount of [8, 50_001]) {
		it(`visits zero root entries on warm saves with ${siblingCount} inert siblings`, async () => {
			const scope = createScope(root);
			for (let index = 0; index < siblingCount; index++) {
				fs.closeSync(
					fs.openSync(
						path.join(scope, `inert-${index.toString().padStart(6, "0")}`),
						fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
						0o600,
					),
				);
			}
			for (let index = 0; index < 6; index++) {
				await writePrivateFile(path.join(scope, `target-${index}.log`), "seed\n");
			}
			const store = openStore(root, scope);
			const counter = installRootEntryCounter(scope);
			try {
				counter.reset();
				const positive = fs.opendirSync(scope);
				try {
					let positiveEntries = 0;
					for (let entry = positive.readSync(); entry; entry = positive.readSync()) positiveEntries++;
					expect(positiveEntries).toBe(siblingCount + 6);
				} finally {
					positive.closeSync();
				}
				expect(counter.entries).toBe(siblingCount + 6);

				counter.reset();
				store.replaceSync("target-0.log", Buffer.from("cold save\n"));
				expect(counter.entries).toBe(siblingCount + 6);

				counter.reset();
				store.replaceSync("target-0.log", Buffer.from("warm save\n"));
				expect(counter.entries).toBe(0);

				counter.reset();
				await Promise.all(
					[0, 1, 2, 3, 4, 5].map(index => store.replace(`target-${index}.log`, Buffer.from(`warm-${index}\n`))),
				);
				expect(counter.entries).toBe(0);

				const foreignManager = openStore(root, scope);
				try {
					foreignManager.publishNoReplaceSync("unrelated-foreign.log", Buffer.from("foreign\n"));
				} finally {
					foreignManager.close();
				}
				counter.reset();
				store.replaceSync("target-1.log", Buffer.from("after foreign file\n"));
				expect(counter.entries).toBe(0);

				const otherStore = openStore(root, scope);
				try {
					otherStore.replaceSync("target-2.log", Buffer.from("other store save\n"));
				} finally {
					otherStore.close();
				}
				counter.reset();
				store.replaceSync("target-3.log", Buffer.from("after other store save\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
				store.close();
				fs.rmSync(scope, { recursive: true, force: true });
			}
			expect(markerFiles(root)).toEqual([]);
		}, 120_000);
	}

	it("still rejects unbounded receipt growth during cold migration while scheduling remnant reaping", async () => {
		const scope = createScope(root);
		for (let index = 0; index < 50_001; index++) {
			fs.closeSync(
				fs.openSync(
					path.join(scope, `.gjc-replace-receipt-pending-${index}`),
					fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
					0o600,
				),
			);
		}
		const remnant = path.join(scope, ".gjc-exact-unlink-placeholder-over-limit");
		await writePrivateFile(remnant, "");
		const aged = new Date(Date.now() - 60 * 60 * 1000);
		fs.utimesSync(remnant, aged, aged);
		await writePrivateFile(path.join(scope, "session.jsonl"), "predecessor\n");
		const store = openStore(root, scope);
		try {
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_limit_exceeded",
			);
			// Reaping was scheduled before the limit throw, so a saturated scope drains instead of staying wedged.
			await waitFor(() => !fs.existsSync(remnant));
			expect(await Bun.file(path.join(scope, "session.jsonl")).text()).toBe("predecessor\n");
		} finally {
			store.close();
			fs.rmSync(scope, { recursive: true, force: true });
		}
	}, 120_000);

	it.skipIf(process.platform !== "linux")(
		"retained warm replace performs one fixed-name pending lookup without receipts or fsyncs",
		async () => {
			ManagedSessionStorageTestHooks.forcePathBacked = false;
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			await writePrivateFile(destination, "predecessor\n");
			const store = openStore(root, scope);
			try {
				store.replaceSync("session.jsonl", Buffer.from("first\n"));
				const markerRoot = path.join(root, ".gjc-pending-work");
				expect(fs.existsSync(markerRoot)).toBe(false);
				const markerLookups: string[] = [];
				const realLstat = fs.lstatSync;
				vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
					if (path.resolve(String(target)) === markerRoot) markerLookups.push(String(target));
					return realLstat(target, options as never);
				}) as typeof fs.lstatSync);
				const fsync = vi.spyOn(fs, "fsyncSync");
				store.replaceSync("session.jsonl", Buffer.from("warm\n"));
				expect(markerLookups).toHaveLength(1);
				expect(fsync).not.toHaveBeenCalled();
				vi.restoreAllMocks();
				expect(await Bun.file(destination).text()).toBe("warm\n");
				expect(fs.existsSync(markerRoot)).toBe(false);
				expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			} finally {
				store.close();
			}
		},
	);

	it("keeps the configured top-level marker directory stable across replacement cycles", async () => {
		const configuredRoot = path.join(root, "agent");
		fs.mkdirSync(configuredRoot, { mode: 0o700 });
		const scope = path.join(configuredRoot, "sessions", "scope");
		fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(configuredRoot, scope);
		try {
			store.replaceSync("session.jsonl", Buffer.from("first\n"));
			const markerRoot = path.join(configuredRoot, ".gjc-pending-work");
			expect(fs.statSync(markerRoot).isDirectory()).toBe(true);
			const profileBefore = fs.lstatSync(configuredRoot, { bigint: true });
			store.replaceSync("session.jsonl", Buffer.from("second\n"));
			const profileAfter = fs.lstatSync(configuredRoot, { bigint: true });
			expect(profileAfter.mtimeNs).toBe(profileBefore.mtimeNs);
			expect(profileAfter.ctimeNs).toBe(profileBefore.ctimeNs);
			expect(fs.readdirSync(scope)).not.toContain(".gjc-pending-work");
			expect(fs.readdirSync(markerRoot)).toEqual([]);
			expect(JSON.stringify(store.captureTree(""))).not.toContain(".gjc-pending-work");
		} finally {
			store.close();
		}
	});
});

describe("pending-work delayed remnant reaping", () => {
	it("reaps a cold-discovered fresh remnant after the minimum age without listing the root", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const remnant = path.join(scope, ".gjc-exact-unlink-placeholder-fresh");
		await writePrivateFile(remnant, "");
		const store = openStore(root, scope);
		const counter = installRootEntryCounter(scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			counter.reset();
			await yieldRealIo();
			expect(fs.existsSync(remnant)).toBe(true);
			expect(counter.entries).toBe(0);

			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000);
			await waitForRealIo(() => !fs.existsSync(remnant));
			expect(counter.entries).toBe(0);
		} finally {
			counter.restore();
			store.close();
			vi.useRealTimers();
		}
	});

	it("reaps a cold-discovered fresh nested remnant after the minimum age without listing the root", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const nestedRelative = ".gjc-task-artifact-owners/owner-cold/manifest.json";
		const nestedParent = path.join(scope, ".gjc-task-artifact-owners", "owner-cold");
		fs.mkdirSync(nestedParent, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, nestedRelative);
		await writePrivateFile(destination, "predecessor\n");
		const remnant = path.join(nestedParent, ".gjc-exact-unlink-placeholder-nested-cold");
		await writePrivateFile(remnant, "");
		const store = openStore(root, scope);
		const counter = installRootEntryCounter(scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await yieldRealIo();
			counter.reset();
			store.replaceSync(nestedRelative, Buffer.from("cold nested\n"));
			await yieldRealIo();
			expect(fs.existsSync(remnant)).toBe(true);
			expect(counter.entries).toBe(0);

			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 2_000);
			await waitForRealIo(() => !fs.existsSync(remnant));
			expect(counter.entries).toBe(0);
		} finally {
			counter.restore();
			store.close();
			vi.useRealTimers();
		}
	});

	it("cancels the delayed remnant pass when the store closes first", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const remnant = path.join(scope, ".gjc-exact-unlink-placeholder-close");
		await writePrivateFile(remnant, "");
		const store = openStore(root, scope);
		const counter = installRootEntryCounter(scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			counter.reset();
			store.close();
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000);
			await yieldRealIo();
			expect(fs.existsSync(remnant)).toBe(true);
			expect(counter.entries).toBe(0);
		} finally {
			counter.restore();
			vi.useRealTimers();
		}
	});

	it("preserves a young detached receipt slot and canonical placeholder across the delayed remnant pass", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		let slotName: string | undefined;
		let cleanupName: string | undefined;
		const creator = openStore(root, scope);
		try {
			const realExactUnlink = native.exactUnlink;
			let intercepted = false;
			vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
				if (
					!intercepted &&
					pathname.includes(".gjc-replace-cleanup-") &&
					expected.quarantineName?.startsWith(".gjc-receipt-remove-")
				) {
					intercepted = true;
					slotName = expected.quarantineName;
					cleanupName = path.basename(pathname);
					const slot = path.join(scope, slotName);
					fs.renameSync(pathname, slot);
					// The synchronous native unlink hook must materialize the failure state before returning.
					fs.writeFileSync(pathname, "", { mode: 0o600 });
					fs.writeFileSync(slot, "", { mode: 0o600 });
					return {
						ok: false,
						code: "cleanup_pending",
						payloadDurable: true,
						detachedPath: slot,
						retainedPlaceholderPath: pathname,
					} as NativeExactUnlinkResult;
				}
				return realExactUnlink(pathname, expected);
			});
			creator.replaceSync("session.jsonl", Buffer.from("successor\n"));
			expect(intercepted).toBe(true);
		} finally {
			creator.close();
		}
		expect(slotName).toBeDefined();
		expect(cleanupName).toBeDefined();
		const slotPath = path.join(scope, slotName!);
		const cleanupPath = path.join(scope, cleanupName!);
		expect(fs.statSync(slotPath).size).toBe(0);
		expect(fs.statSync(cleanupPath).size).toBe(0);
		expect(markerFiles(root)).toHaveLength(1);
		vi.useFakeTimers();
		const store = openStore(root, scope);
		const signal = path.join(scope, ".gjc-exact-unlink-placeholder-delayed-signal");
		await writePrivateFile(signal, "");
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await yieldRealIo();
			expect(fs.existsSync(slotPath)).toBe(true);
			expect(fs.existsSync(cleanupPath)).toBe(true);
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000);
			await waitForRealIo(() => !fs.existsSync(signal));
			expect(fs.existsSync(slotPath)).toBe(true);
			expect(fs.existsSync(cleanupPath)).toBe(true);
			store.replaceSync("session.jsonl", Buffer.from("after timer\n"));
			expect(await Bun.file(destination).text()).toBe("after timer\n");
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
			vi.useRealTimers();
		}
	});

	it("protects a warm-created detached receipt slot across the idle timer without reopening", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await yieldRealIo();
			let slotName: string | undefined;
			let cleanupName: string | undefined;
			const signal = path.join(scope, ".gjc-exact-unlink-placeholder-warm-signal");
			const realExactUnlink = native.exactUnlink;
			let intercepted = false;
			vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
				if (
					!intercepted &&
					pathname.includes(".gjc-replace-cleanup-") &&
					expected.quarantineName?.startsWith(".gjc-receipt-remove-")
				) {
					intercepted = true;
					slotName = expected.quarantineName;
					cleanupName = path.basename(pathname);
					const slot = path.join(scope, slotName);
					fs.renameSync(pathname, slot);
					// The synchronous native unlink hook must materialize the failure state before returning.
					fs.writeFileSync(pathname, "", { mode: 0o600 });
					fs.writeFileSync(slot, "", { mode: 0o600 });
					return {
						ok: false,
						code: "cleanup_pending",
						payloadDurable: true,
						detachedPath: slot,
						retainedSuccessorPath: signal,
						retainedPlaceholderPath: pathname,
					} as NativeExactUnlinkResult;
				}
				return realExactUnlink(pathname, expected);
			});
			expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow();
			expect(intercepted).toBe(true);
			expect(slotName).toBeDefined();
			expect(cleanupName).toBeDefined();
			const slotPath = path.join(scope, slotName!);
			const cleanupPath = path.join(scope, cleanupName!);
			expect(fs.statSync(slotPath).size).toBe(0);
			expect(fs.statSync(cleanupPath).size).toBe(0);
			expect(markerFiles(root)).toHaveLength(1);
			await writePrivateFile(signal, "");
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000);
			await waitForRealIo(() => !fs.existsSync(signal));
			expect(fs.existsSync(slotPath)).toBe(true);
			expect(fs.existsSync(cleanupPath)).toBe(true);
			store.replaceSync("session.jsonl", Buffer.from("after warm timer\n"));
			expect(await Bun.file(destination).text()).toBe("after warm timer\n");
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
			vi.useRealTimers();
		}
	});

	it("does not postpone a tracked fresh remnant across markerless cold passes", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const remnant = path.join(scope, ".gjc-exact-unlink-placeholder-markerless");
		await writePrivateFile(remnant, "");
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(scope), scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			await yieldRealIo();
			vi.advanceTimersByTime(5 * 60_000);
			store.publishNoReplaceSync("warm-2.log", Buffer.from("warm again\n"));
			await yieldRealIo();
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000 - 5 * 60_000);
			await waitForRealIo(() => !fs.existsSync(remnant));
		} finally {
			store.close();
			vi.useRealTimers();
		}
	});
});

function agePreparedProtocolFiles(scope: string): void {
	const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
	for (const name of fs.readdirSync(scope)) {
		if (
			name.startsWith(".gjc-replace-receipt-prepared-") ||
			name.startsWith(".gjc-replace-receipt-pending-") ||
			name.startsWith(".gjc-replace-cleanup-")
		)
			fs.utimesSync(path.join(scope, name), aged, aged);
	}
	for (const marker of markerFiles(root)) fs.utimesSync(marker, aged, aged);
}

async function waitForChildStopped(pid: number): Promise<void> {
	if (!fs.existsSync("/proc/self/stat")) {
		await Bun.sleep(200);
		return;
	}
	await waitFor(() => {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat.slice(stat.lastIndexOf(")") + 2).startsWith("T");
		} catch {
			return false;
		}
	});
}

function spawnPauseFixture(step: string, readyPath: string) {
	return Bun.spawn([process.execPath, "--no-env-file", pauseFixture, root, step, readyPath], {
		cwd: repoRoot,
		env: { ...process.env, GJC_SDK_DISABLE: "1", RAYON_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
}

async function runPeerAndDelayedPasses(scope: string): Promise<void> {
	const peer = openStore(root, scope);
	try {
		peer.publishNoReplaceSync("peer.log", Buffer.from("peer\n"));
	} finally {
		peer.close();
	}
	vi.useFakeTimers();
	try {
		const delayed = openStore(root, scope);
		const signal = path.join(scope, ".gjc-exact-unlink-placeholder-delayed-pause");
		await writePrivateFile(signal, "");
		try {
			delayed.publishNoReplaceSync("delayed.log", Buffer.from("delayed\n"));
			await yieldRealIo();
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 1_000);
			await waitForRealIo(() => !fs.existsSync(signal));
		} finally {
			delayed.close();
		}
	} finally {
		vi.useRealTimers();
	}
}

function serializedIdentityFromSnapshot(value: ManagedFileSnapshot) {
	return {
		dev: value.dev,
		ino: value.ino,
		nlink: value.nlink,
		size: value.size,
		mtimeNs: value.mtimeNs,
		ctimeNs: value.ctimeNs,
		sha256: value.sha256,
	};
}

describe("prepared receipt ownership", () => {
	for (const step of ["prepared-receipt", "marker-before-receipt"] as const) {
		it.skipIf(process.platform === "win32")(
			`keeps a live SIGSTOP writer paused at ${step} across aged peer mutation, close, and delayed pass`,
			async () => {
				const scope = createScope(root);
				const destination = path.join(scope, "session.jsonl");
				const ready = path.join(root, `ready-${step}`);
				const child = spawnPauseFixture(step, ready);
				try {
					await waitFor(() => fs.existsSync(ready));
					await waitForChildStopped(child.pid);
					const prepared = fs.readdirSync(scope).find(name => name.startsWith(".gjc-replace-receipt-prepared-"));
					if (!prepared) throw new Error("prepared receipt missing");
					agePreparedProtocolFiles(scope);
					await runPeerAndDelayedPasses(scope);
					expect(fs.existsSync(path.join(scope, prepared))).toBe(true);
					if (step === "marker-before-receipt") expect(markerFiles(root)).toHaveLength(1);
					child.kill("SIGCONT");
					const childExit = await child.exited;
					if (childExit !== 0)
						throw new Error(
							`Paused fixture exited ${childExit} at ${step}: ${await new Response(child.stderr).text()}`,
						);
					expect(childExit).toBe(0);
					expect(await Bun.file(destination).text()).toBe("successor\n");
					expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
					expect(
						fs
							.readdirSync(scope)
							.filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement")),
					).toEqual([]);
					expect(markerFiles(root)).toEqual([]);
				} finally {
					if (child.exitCode === null) {
						child.kill("SIGCONT");
						child.kill("SIGKILL");
					}
				}
			},
		);

		it(`cleans an aged dead writer killed at ${step} after peer mutation, close, and delayed pass`, async () => {
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			const child = spawnKillFixture(step);
			await child.exited;
			expect(child.exitCode).toBeNull();
			agePreparedProtocolFiles(scope);
			await runPeerAndDelayedPasses(scope);
			await waitFor(
				() =>
					fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-")).length === 0 &&
					fs.readdirSync(scope).filter(name => name.startsWith(".session.jsonl.") && name.endsWith(".replacement"))
						.length === 0 &&
					markerFiles(root).length === 0,
			);
			expect(await Bun.file(destination).text()).toBe("predecessor\n");
		});
	}

	it.skipIf(process.platform === "win32")(
		"keeps another store's warm saves at zero root entries while a live writer is paused",
		async () => {
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			const ready = path.join(root, "ready-warm-paused");
			const child = spawnPauseFixture("marker-before-receipt", ready);
			try {
				await waitFor(() => fs.existsSync(ready));
				await waitForChildStopped(child.pid);
				agePreparedProtocolFiles(scope);
				const other = openStore(root, scope);
				try {
					other.publishNoReplaceSync("warm.log", Buffer.from("warm seed\n"));
					await yieldRealIo(50);
					const counter = installRootEntryCounter(scope);
					try {
						for (let index = 0; index < 6; index++) {
							other.replaceSync("warm.log", Buffer.from(`warm ${index}\n`));
							expect(counter.entries).toBe(0);
						}
					} finally {
						counter.restore();
					}
					expect(await Bun.file(path.join(scope, "warm.log")).text()).toBe("warm 5\n");
				} finally {
					other.close();
				}
				child.kill("SIGCONT");
				const childExit = await child.exited;
				if (childExit !== 0)
					throw new Error(`Paused fixture exited ${childExit}: ${await new Response(child.stderr).text()}`);
				expect(await Bun.file(destination).text()).toBe("successor\n");
				expect(markerFiles(root)).toEqual([]);
			} finally {
				if (child.exitCode === null) {
					child.kill("SIGCONT");
					child.kill("SIGKILL");
				}
			}
		},
	);

	it("keeps a remote-host prepared receipt and its marker across peer sweeps", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const attemptId = randomUUID();
		const stagingName = `.session.jsonl.${attemptId}.replacement`;
		const stagingPath = path.join(scope, stagingName);
		await writePrivateFile(stagingPath, "successor\n");
		const predecessor = serializedIdentityFromSnapshot(await snapshot(destination));
		const successor = serializedIdentityFromSnapshot(await snapshot(stagingPath));
		const preparedName = `.gjc-replace-receipt-prepared-${randomUUID()}.json`;
		const preparedPath = path.join(scope, preparedName);
		const receipt = {
			version: 3,
			staging: stagingPath,
			destination,
			successor,
			predecessor,
			publisher: {
				attemptId,
				ownerId: randomUUID(),
				pid: process.pid,
				incarnation: "linux:1",
				host: "remote-host.invalid",
			},
		};
		await writePrivateFile(preparedPath, JSON.stringify(receipt));
		const preparedStat = fs.lstatSync(preparedPath, { bigint: true });
		const key = createHash("sha256")
			.update(`pending-work-v1\0${JSON.stringify(["scope"])}`)
			.digest("hex");
		const keyDir = path.join(root, ".gjc-pending-work", key);
		fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
		const markerPath = path.join(
			keyDir,
			`.marker-${BigInt(preparedStat.dev).toString(16)}-${BigInt(preparedStat.ino).toString(16)}.json`,
		);
		const pendingName = `.gjc-replace-receipt-pending-0-0-receipt-${predecessor.dev}-${predecessor.ino}.json`;
		await writePrivateFile(
			markerPath,
			JSON.stringify({
				version: 1,
				parentComponents: ["scope"],
				preparedName,
				pendingName,
			}),
		);
		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(preparedPath, aged, aged);
		fs.utimesSync(markerPath, aged, aged);
		await runPeerAndDelayedPasses(scope);
		expect(fs.existsSync(preparedPath)).toBe(true);
		expect(fs.existsSync(stagingPath)).toBe(true);
		expect(fs.existsSync(markerPath)).toBe(true);
	});

	it("does not fail a peer save or close on a malformed prepared receipt", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const attemptId = "not-a-uuid";
		const predecessor = serializedIdentityFromSnapshot(await snapshot(destination));
		const malformedPath = path.join(scope, `.gjc-replace-receipt-prepared-${randomUUID()}.json`);
		await writePrivateFile(
			malformedPath,
			JSON.stringify({
				version: 3,
				staging: path.join(scope, `.session.jsonl.${attemptId}.replacement`),
				destination,
				successor: predecessor,
				predecessor,
				publisher: {
					attemptId,
					ownerId: "bad",
					pid: process.pid,
					incarnation: "linux:1",
					host: os.hostname(),
				},
			}),
		);
		const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
		fs.utimesSync(malformedPath, aged, aged);
		await runPeerAndDelayedPasses(scope);
		expect(fs.existsSync(malformedPath)).toBe(true);
	});
});

function componentsWithJoinedLength(total: number): string[] {
	const components: string[] = [];
	let remaining = total;
	while (remaining > 0) {
		if (remaining <= 200) {
			components.push("x".repeat(remaining));
			break;
		}
		let length = Math.min(200, remaining);
		if (remaining - length === 1) length -= 1;
		components.push("x".repeat(length));
		remaining -= length + 1;
	}
	return components;
}

function createNestedScope(targetRoot: string, relativeLength: number): string {
	const scope = path.join(targetRoot, ...componentsWithJoinedLength(relativeLength));
	fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
	return scope;
}

describe("nested managed parents", () => {
	it("reconciles a warm nested parent marker before another nested replacement without listing the root", async () => {
		const scope = createScope(root);
		const nestedRelative = ".gjc-task-artifact-owners/owner-1/manifest.json";
		const nestedParent = path.join(scope, ".gjc-task-artifact-owners", "owner-1");
		fs.mkdirSync(nestedParent, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, nestedRelative);
		await writePrivateFile(destination, "predecessor\n");
		const owner = openStore(root, scope);
		const peer = openStore(root, scope);
		try {
			owner.publishNoReplaceSync("owner-warm.log", Buffer.from("owner warm\n"));
			peer.publishNoReplaceSync("peer-warm.log", Buffer.from("peer warm\n"));
			const seedExpected = peer.readExpected(nestedRelative)!;
			peer.replaceExpectedIdentitySync(nestedRelative, Buffer.from("peer seed\n"), seedExpected.identity);
			const before = peer.readExpected(nestedRelative)!;
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "pending-work" && target === destination) throw new Error("stop nested after pending");
			};
			expect(() =>
				owner.replaceExpectedIdentitySync(nestedRelative, Buffer.from("interrupted\n"), before.identity),
			).toThrow("stop nested after pending");
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(await Bun.file(destination).text()).toBe("peer seed\n");
			expect(markerFiles(root)).toHaveLength(1);
			expect(fs.readdirSync(nestedParent).filter(name => name.startsWith(".gjc-replace-"))).toHaveLength(1);
			const counter = installRootEntryCounter(scope);
			try {
				counter.reset();
				peer.replaceExpectedIdentitySync(nestedRelative, Buffer.from("recovered\n"), before.identity);
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(await Bun.file(destination).text()).toBe("recovered\n");
		} finally {
			peer.close();
			owner.close();
		}
		expect(
			fs
				.readdirSync(path.join(scope, ".gjc-task-artifact-owners", "owner-1"))
				.filter(name => name.startsWith(".gjc-replace-")),
		).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
	});

	it("rejects a symlinked nested parent without scanning or mutating its target", async () => {
		const scope = createScope(root);
		const external = path.join(root, "external-target");
		const externalSub = path.join(external, "sub");
		fs.mkdirSync(externalSub, { recursive: true, mode: 0o700 });
		const target = path.join(externalSub, "file.json");
		await writePrivateFile(target, "external\n");
		const outsideRemnant = path.join(externalSub, ".gjc-exact-unlink-placeholder-outside");
		await writePrivateFile(outsideRemnant, "");
		fs.symlinkSync(external, path.join(scope, "link"), "dir");
		const store = openStore(root, scope);
		let externalOpens = 0;
		const realOpendirSync = fs.opendirSync;
		const opendir = vi.spyOn(fs, "opendirSync");
		opendir.mockImplementation((targetPath, options) => {
			if (path.resolve(String(targetPath)) === path.resolve(externalSub)) externalOpens++;
			return realOpendirSync(targetPath, options);
		});
		try {
			expect(() => store.ensureDirectory(path.join("link", "sub", "child"))).toThrow();
			expect(externalOpens).toBe(0);
			expect(await Bun.file(target).text()).toBe("external\n");
			expect(fs.existsSync(outsideRemnant)).toBe(true);
			expect(fs.readdirSync(externalSub).sort()).toEqual(
				["file.json", ".gjc-exact-unlink-placeholder-outside"].sort(),
			);
		} finally {
			opendir.mockRestore();
			store.close();
		}
	});

	it("reaps a warm nested replacement remnant on its own parent timer", async () => {
		vi.useFakeTimers();
		const scope = createScope(root);
		const nestedRelative = ".gjc-task-artifact-owners/owner-4/manifest.json";
		const nestedParent = path.join(scope, ".gjc-task-artifact-owners", "owner-4");
		fs.mkdirSync(nestedParent, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, nestedRelative);
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			store.replaceSync(nestedRelative, Buffer.from("warm nested\n"));
			await yieldRealIo();
			const remnantName = ".gjc-exact-unlink-placeholder-nested-warm";
			const remnantPath = path.join(nestedParent, remnantName);
			await writePrivateFile(remnantPath, "");
			const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 5_000);
			fs.utimesSync(remnantPath, aged, aged);
			const realExactUnlink = native.exactUnlink;
			let intercepted = false;
			vi.spyOn(native, "exactUnlink").mockImplementation((pathname, expected) => {
				if (!intercepted && path.dirname(pathname) === nestedParent && pathname.includes(".gjc-replace-cleanup-")) {
					intercepted = true;
					return {
						ok: false,
						code: "cleanup_pending",
						payloadDurable: true,
						retainedUnknownPath: remnantPath,
					} as NativeExactUnlinkResult;
				}
				return realExactUnlink(pathname, expected);
			});
			expect(() => store.replaceSync(nestedRelative, Buffer.from("second nested\n"))).toThrow();
			expect(intercepted).toBe(true);
			vi.advanceTimersByTime(SCRUBBED_REMNANT_MIN_AGE_MS + 2_000);
			await waitForRealIo(() => !fs.existsSync(remnantPath));
		} finally {
			store.close();
			vi.useRealTimers();
		}
	});

	for (const step of ["receipt-pending", "pending-work", "cleanup-receipt", "replaced"] as const) {
		it(`reopens and recovers a nested crash killed at ${step}`, async () => {
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					path.join(import.meta.dir, "../fixtures/managed-receipt-nested-crash.ts"),
					root,
					step,
				],
				{
					cwd: repoRoot,
					env: { ...process.env, GJC_SDK_DISABLE: "1", RAYON_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "pipe",
				},
			);
			await child.exited;
			if (child.exitCode !== null) {
				throw new Error(
					`Nested fixture exited ${child.exitCode} at ${step}: ${await new Response(child.stderr).text()}`,
				);
			}
			const scope = path.join(root, "scope");
			const nestedRelative = ".gjc-task-artifact-owners/owner-nested/manifest.json";
			const nestedParent = path.join(scope, ".gjc-task-artifact-owners", "owner-nested");
			const destination = path.join(scope, nestedRelative);
			const recovered = openStore(root, scope);
			try {
				const afterCrash = recovered.readExpected(nestedRelative);
				expect(afterCrash).not.toBeNull();
				expect(afterCrash!.bytes.toString()).toBe(step === "replaced" ? "successor\n" : "predecessor\n");
				recovered.replaceExpectedIdentitySync(nestedRelative, Buffer.from("recovered\n"), afterCrash!.identity);
				expect(await Bun.file(destination).text()).toBe("recovered\n");
			} finally {
				recovered.close();
			}
			expect(fs.readdirSync(nestedParent).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		});
	}
});

describe("marker representation bounds", () => {
	for (const [relativeLength, expectMarkers] of [
		[1023, true],
		[1024, true],
		[1025, false],
	] as const) {
		it(`replaces a file at parent length ${relativeLength} with ${expectMarkers ? "markers" : "markerless reconciliation"}`, async () => {
			const scope = createNestedScope(root, relativeLength);
			const destination = path.join(scope, "session.jsonl");
			await writePrivateFile(destination, "predecessor\n");
			const store = openStore(root, scope);
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} finally {
				store.close();
			}
			expect(await Bun.file(destination).text()).toBe("successor\n");
			expect(fs.existsSync(path.join(root, ".gjc-pending-work"))).toBe(expectMarkers);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		});
	}

	it("replaces a file at six 200-character parent components and recovers a crash", async () => {
		const components = Array.from({ length: 6 }, (_, index) => `${index}${"d".repeat(199)}`);
		const scope = path.join(root, ...components);
		expect(components.join("/").length).toBeGreaterThan(1024);
		fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.replaceSync("session.jsonl", Buffer.from("successor\n"));
		} finally {
			store.close();
		}
		expect(await Bun.file(destination).text()).toBe("successor\n");
		expect(fs.existsSync(path.join(root, ".gjc-pending-work"))).toBe(false);

		const crashChild = Bun.spawn([process.execPath, "--no-env-file", deepCrashFixture, root, "receipt-pending"], {
			cwd: repoRoot,
			env: { ...process.env, GJC_SDK_DISABLE: "1", RAYON_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		});
		// The fixture overwrites the destination with its own predecessor before killing.
		await crashChild.exited;
		expect(crashChild.exitCode).toBeNull();
		expect(await Bun.file(destination).text()).toBe("predecessor\n");
		const reopened = openStore(root, scope);
		try {
			reopened.publishNoReplaceSync("reopened.log", Buffer.from("reopened\n"));
		} finally {
			reopened.close();
		}
		const recovered = openStore(root, scope);
		try {
			recovered.replaceSync("session.jsonl", Buffer.from("recovered\n"));
			recovered.replaceSync("session.jsonl", Buffer.from("recovered again\n"));
		} finally {
			recovered.close();
		}
		expect(await Bun.file(destination).text()).toBe("recovered again\n");
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
	});

	it("falls back markerless when a within-length parent would overflow the marker file", async () => {
		const components = componentsWithJoinedLength(1024).map(component => "\u0001".repeat(component.length));
		const scope = path.join(root, ...components);
		fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(root, scope);
		try {
			store.replaceSync("session.jsonl", Buffer.from("successor\n"));
		} finally {
			store.close();
		}
		expect(await Bun.file(destination).text()).toBe("successor\n");
		expect(fs.existsSync(path.join(root, ".gjc-pending-work"))).toBe(false);
	});

	it("switches marker fallback around the platform marker path bound", async () => {
		const previousPlatform = ManagedSessionScopeTestHooks.platform;
		ManagedSessionScopeTestHooks.platform = "darwin";
		try {
			const maxMarkerName = `.marker-${"f".repeat(16)}-${"f".repeat(16)}.json`;
			const maxTempName = `.tmp-${"9".repeat(10)}-00000000-0000-0000-0000-000000000000`;
			const relativeSuffix =
				Math.max(
					path.join(".gjc-pending-work", "0".repeat(64), maxMarkerName).length,
					path.join(".gjc-pending-work", "0".repeat(64), maxTempName).length,
				) + 1;
			for (const [caseIndex, markerPathLength, expectMarkers] of [
				[0, 1022, true],
				[1, 1023, true],
				[2, 1024, false],
			] as const) {
				const targetConfiguredLength = markerPathLength - relativeSuffix;
				const relativeLength = targetConfiguredLength - root.length - 1;
				const components = componentsWithJoinedLength(relativeLength);
				components[0] = `${caseIndex}${components[0]!.slice(1)}`;
				const configured = path.join(root, ...components);
				const scope = path.join(configured, "scope");
				fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
				const destination = path.join(scope, "session.jsonl");
				await writePrivateFile(destination, "predecessor\n");
				const store = openStore(configured, scope);
				try {
					store.replaceSync("session.jsonl", Buffer.from("successor\n"));
				} finally {
					store.close();
				}
				expect(await Bun.file(destination).text()).toBe("successor\n");
				expect(fs.existsSync(path.join(configured, ".gjc-pending-work"))).toBe(expectMarkers);
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = previousPlatform;
		}
	});

	it("falls back markerless when the marker path would exceed the platform path bound", async () => {
		const previousPlatform = ManagedSessionScopeTestHooks.platform;
		ManagedSessionScopeTestHooks.platform = "darwin";
		try {
			const configured = createNestedScope(root, 900);
			const scope = path.join(configured, "scope");
			fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
			const destination = path.join(scope, "session.jsonl");
			await writePrivateFile(destination, "predecessor\n");
			const store = openStore(configured, scope);
			try {
				store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			} finally {
				store.close();
			}
			expect(await Bun.file(destination).text()).toBe("successor\n");
			expect(fs.existsSync(path.join(configured, ".gjc-pending-work"))).toBe(false);
		} finally {
			ManagedSessionScopeTestHooks.platform = previousPlatform;
		}
	});

	it("falls back markerless when pending receipt names would exceed the path bound", async () => {
		const relativeLength = 3900 - Buffer.byteLength(root) - 1;
		const configured = createNestedScope(root, relativeLength);
		expect(Buffer.byteLength(configured)).toBe(3900);
		const scope = path.join(configured, "p".repeat(120));
		fs.mkdirSync(scope, { mode: 0o700 });
		expect(Buffer.byteLength(scope)).toBe(4021);
		const destination = path.join(scope, "session.jsonl");
		await writePrivateFile(destination, "predecessor\n");
		const store = openStore(configured, scope);
		try {
			store.replaceSync("session.jsonl", Buffer.from("successor\n"));
			store.replaceSync("short", Buffer.from("again\n"));
		} finally {
			store.close();
		}
		expect(await Bun.file(destination).text()).toBe("successor\n");
		expect(await Bun.file(path.join(scope, "short")).text()).toBe("again\n");
		expect(fs.existsSync(path.join(configured, ".gjc-pending-work"))).toBe(false);
	});
});

describe("artifact save and lookup together", () => {
	for (const siblingCount of [8, 50_001]) {
		it(`warm save and ID reads from two managers visit zero artifact-root entries with ${siblingCount} siblings`, async () => {
			const scope = createScope(root);
			for (let index = 0; index < siblingCount; index++) {
				fs.closeSync(
					fs.openSync(
						path.join(scope, `inert-${index.toString().padStart(6, "0")}`),
						fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
						0o600,
					),
				);
			}
			const store = openStore(root, scope);
			try {
				const first = new ArtifactManager(store);
				const second = new ArtifactManager(store);
				await first.save("warm seed", "task");
				await second.save("warm second seed", "task");
				await yieldRealIo(50);
				const counter = installRootEntryCounter(scope);
				try {
					counter.reset();
					const savedId = await first.save("saved body", "task");
					expect(counter.entries).toBe(0);
					expect(await first.readRange(savedId)).toBe("saved body");
					expect(counter.entries).toBe(0);
					expect(await second.readRange(savedId)).toBe("saved body");
					expect(counter.entries).toBe(0);
				} finally {
					counter.restore();
				}
			} finally {
				store.close();
				fs.rmSync(scope, { recursive: true, force: true });
			}
		}, 120_000);
	}
});
