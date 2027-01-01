import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { captureManagedFileNoFollow } from "../../src/sdk/session-readonly/inspection";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
	replaceManagedFileSync,
	SCRUBBED_REMNANT_MIN_AGE_MS,
} from "../../src/session/internal/managed-session-storage";

interface FileSnapshot {
	readonly dev: string;
	readonly ino: string;
	readonly nlink: string;
	readonly size: string;
	readonly mtimeNs: string;
	readonly ctimeNs: string;
	readonly sha256: string;
}

const killFixture = path.join(import.meta.dir, "../fixtures/managed-receipt-step-kill.ts");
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

function spawnKillFixture(step: string) {
	return Bun.spawn([process.execPath, "--no-env-file", killFixture, root, step], {
		cwd: repoRoot,
		env: { ...process.env, GJC_SDK_DISABLE: "1", RAYON_NUM_THREADS: "1", UV_THREADPOOL_SIZE: "1" },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
}

function snapshot(file: string): FileSnapshot {
	const stat = fs.lstatSync(file, { bigint: true });
	return {
		dev: stat.dev.toString(),
		ino: stat.ino.toString(),
		nlink: stat.nlink.toString(),
		size: stat.size.toString(),
		mtimeNs: stat.mtimeNs.toString(),
		ctimeNs: stat.ctimeNs.toString(),
		sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
	};
}

function canonicalCleanupReceiptName(predecessor: FileSnapshot, receipt: FileSnapshot) {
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
			const destinationText = fs.readFileSync(destination, "utf8");
			if (step === "staging") {
				expect(pending).toEqual([]);
				expect(cleanup).toEqual([]);
				expect(markers).toEqual([]);
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "receipt-pending") {
				expect(pending).toHaveLength(1);
				expect(cleanup).toEqual([]);
				expect(markers).toEqual([]);
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "pending-work") {
				expect(pending).toHaveLength(1);
				expect(cleanup).toEqual([]);
				expect(markers).toHaveLength(1);
				expect(JSON.parse(fs.readFileSync(markers[0]!, "utf8"))).toMatchObject({
					version: 1,
					pendingName: pending[0],
				});
				expect(destinationText).toBe("predecessor\n");
			} else if (step === "cleanup-receipt") {
				expect(pending).toEqual([]);
				expect(cleanup).toHaveLength(1);
				expect(markers).toHaveLength(1);
				expect(JSON.parse(fs.readFileSync(markers[0]!, "utf8"))).toMatchObject({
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
			expect(fs.readFileSync(destination, "utf8")).toBe("recovered again\n");
			const after = fs.readdirSync(scope);
			expect(after.filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
			expect(after.filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		});
	}

	it("aborts before mutation when durable marker registration fails, then recovers the pending receipt cold", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const before = snapshot(destination);
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "staging" && target === destination)
					fs.writeFileSync(path.join(root, ".gjc-pending-work"), "not a directory", { mode: 0o600 });
			};
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			const afterFailure = snapshot(destination);
			expect(afterFailure.ino).toBe(before.ino);
			expect(afterFailure.sha256).toBe(before.sha256);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toHaveLength(1);
		} finally {
			store.close();
		}
		fs.unlinkSync(path.join(root, ".gjc-pending-work"));
		const recovered = openStore(root, scope);
		try {
			recovered.replaceSync("session.jsonl", Buffer.from("recovered\n"));
			recovered.replaceSync("session.jsonl", Buffer.from("recovered again\n"));
		} finally {
			recovered.close();
		}
		expect(fs.readFileSync(destination, "utf8")).toBe("recovered again\n");
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
	});

	it("finds another manager's marker without walking the root", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
		expect(fs.readFileSync(destination, "utf8")).toBe("peer recovered\n");
		expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		expect(markerFiles(root)).toEqual([]);
	});

	it("finds a marker left by a killed process without walking the root", async () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(fs.readFileSync(destination, "utf8")).toBe("live recovered\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			live.close();
		}
	});

	it("discovers an older version's unregistered receipts on an already-migrated store", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "warm destination\n", { mode: 0o600 });
		const predecessorPath = path.join(scope, "predecessor");
		fs.writeFileSync(predecessorPath, "predecessor\n", { mode: 0o600 });
		const predecessor = snapshot(predecessorPath);
		const warm = openStore(root, scope);
		try {
			warm.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const pending = path.join(scope, `.gjc-replace-receipt-pending-${randomUUID()}.json`);
			fs.writeFileSync(
				pending,
				JSON.stringify({
					version: 3,
					staging: path.join(scope, `.session.jsonl.${randomUUID()}.replacement`),
					destination,
					predecessor,
					successor: snapshot(destination),
				}),
				{ mode: 0o600 },
			);
			const tempCleanup = path.join(root, `.cleanup-seed-${randomUUID()}`);
			fs.writeFileSync(tempCleanup, "old unregistered cleanup receipt\n", { mode: 0o600 });
			const cleanupPath = path.join(scope, canonicalCleanupReceiptName(predecessor, snapshot(tempCleanup)));
			fs.renameSync(tempCleanup, cleanupPath);
			const counter = installRootEntryCounter(scope);
			try {
				warm.replaceSync("session.jsonl", Buffer.from("active recovered\n"));
				expect(counter.entries).toBeGreaterThan(0);
				counter.reset();
				warm.replaceSync("session.jsonl", Buffer.from("active recovered again\n"));
				expect(counter.entries).toBe(0);
			} finally {
				counter.restore();
			}
			expect(fs.readFileSync(destination, "utf8")).toBe("active recovered again\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			warm.close();
		}
	});

	it.skipIf(process.platform === "win32")(
		"round-trips a POSIX parent component containing a literal backslash",
		() => {
			const literalParent = path.join(root, "scope\\with-backslash");
			fs.mkdirSync(literalParent, { mode: 0o700 });
			const destination = path.join(literalParent, "session.jsonl");
			fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
			const store = openStore(root, literalParent);
			try {
				ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
					if (step === "pending-work" && target === destination) throw new Error("stop after backslash marker");
				};
				expect(() => store.replaceSync("session.jsonl", Buffer.from("successor\n"))).toThrow(
					"stop after backslash marker",
				);
				delete ManagedSessionStorageTestHooks.afterReplaceStep;
				const markers = markerFiles(root);
				expect(markers).toHaveLength(1);
				const marker = JSON.parse(fs.readFileSync(markers[0], "utf8")) as { parentRelative: string };
				expect(marker.parentRelative).toBe("scope%5Cwith-backslash");
				const otherScope = path.join(root, "other-scope");
				fs.mkdirSync(otherScope, { mode: 0o700 });
				const other = openStore(root, otherScope);
				try {
					other.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
					expect(markerFiles(root)).toHaveLength(1);
				} finally {
					other.close();
				}
				store.replaceSync("session.jsonl", Buffer.from("recovered\n"));
				store.replaceSync("session.jsonl", Buffer.from("recovered again\n"));
				expect(fs.readFileSync(destination, "utf8")).toBe("recovered again\n");
				expect(markerFiles(root)).toEqual([]);
			} finally {
				store.close();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"recovers an old-version writer's unregistered receipt and staged alias after migration",
		() => {
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
			const store = openStore(root, scope);
			try {
				store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
				store.replaceSync("session.jsonl", Buffer.from("head\n"));
				const predecessor = snapshot(destination);
				const staging = path.join(scope, `.session.jsonl.${randomUUID()}.replacement`);
				fs.writeFileSync(staging, "old writer successor\n", { mode: 0o600 });
				fs.unlinkSync(destination);
				fs.linkSync(staging, destination);
				const aged = new Date(Date.now() - SCRUBBED_REMNANT_MIN_AGE_MS - 60_000);
				fs.utimesSync(staging, aged, aged);
				const successor = snapshot(staging);
				const tempReceipt = path.join(root, `.receipt-seed-${randomUUID()}`);
				fs.writeFileSync(
					tempReceipt,
					JSON.stringify({ version: 3, staging, destination, predecessor, successor }),
					{ mode: 0o600 },
				);
				const receiptPath = path.join(scope, canonicalCleanupReceiptName(predecessor, snapshot(tempReceipt)));
				fs.renameSync(tempReceipt, receiptPath);
				const recovered = store.readExpected("session.jsonl");
				expect(recovered?.bytes.toString("utf8")).toBe("old writer successor\n");
				expect(fs.existsSync(staging)).toBe(false);
				expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
				expect(fs.lstatSync(destination).nlink).toBe(1);
			} finally {
				store.close();
			}
		},
	);

	it("keeps failed marker registration discoverable for the active store", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
		const store = openStore(root, scope);
		const markerRoot = path.join(root, ".gjc-pending-work");
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			ManagedSessionStorageTestHooks.afterReplaceStep = (step, target) => {
				if (step === "staging" && target === destination)
					fs.writeFileSync(markerRoot, "not a directory", { mode: 0o600 });
			};
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow();
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
			expect(fs.readFileSync(destination, "utf8")).toBe("predecessor\n");
			fs.unlinkSync(markerRoot);
			store.replaceSync("session.jsonl", Buffer.from("active recovered\n"));
			store.replaceSync("session.jsonl", Buffer.from("active recovered again\n"));
			expect(fs.readFileSync(destination, "utf8")).toBe("active recovered again\n");
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-receipt-pending-"))).toEqual([]);
			expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-cleanup-"))).toEqual([]);
			expect(markerFiles(root)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("retries a young cold-discovered remnant after it reaches the reap age", async () => {
		const scope = createScope(root);
		fs.writeFileSync(path.join(scope, "session.jsonl"), "predecessor\n", { mode: 0o600 });
		const remnant = path.join(scope, ".gjc-receipt-remove-young");
		fs.writeFileSync(remnant, "", { mode: 0o600 });
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const store = openStore(root, scope);
		try {
			store.publishNoReplaceSync("warm.log", Buffer.from("warm\n"));
			const delayed = setTimeoutSpy.mock.calls.find(([, delay]) => {
				return (
					typeof delay === "number" &&
					delay >= SCRUBBED_REMNANT_MIN_AGE_MS &&
					delay <= SCRUBBED_REMNANT_MIN_AGE_MS + 10_000
				);
			});
			expect(delayed).toBeDefined();
			const callback = delayed?.[0];
			if (typeof callback !== "function") throw new Error("Expected a delayed remnant reap callback");
			// Let the immediate pass finish skipping the young remnant before the delayed timer fires.
			await Bun.sleep(50);
			const now = Date.now();
			const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now + SCRUBBED_REMNANT_MIN_AGE_MS + 5_000);
			try {
				callback();
			} finally {
				nowSpy.mockRestore();
			}
			await waitFor(() => !fs.existsSync(remnant));
		} finally {
			setTimeoutSpy.mockRestore();
			store.close();
		}
	});
});

describe("pending-work placement and orphan reclamation", () => {
	it("shares the configured-root marker namespace with a nested destination store", () => {
		const configuredRoot = path.join(root, "agent");
		fs.mkdirSync(configuredRoot, { mode: 0o700 });
		const sessionsDir = path.join(configuredRoot, "sessions");
		fs.mkdirSync(sessionsDir, { mode: 0o700 });
		const scope = path.join(sessionsDir, "nested");
		fs.mkdirSync(scope, { mode: 0o700 });
		const artifactsDir = path.join(scope, "artifacts");
		fs.mkdirSync(artifactsDir, { mode: 0o700 });
		const destination = path.join(artifactsDir, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
			expect(fs.readFileSync(destination, "utf8")).toBe("nested recovered\n");
			expect(markerFiles(configuredRoot)).toEqual([]);
		} finally {
			nested.close();
			parent.close();
		}
	});

	it("delays marker discovery across different configured roots safely and reclaims both key directories", () => {
		const sharedRoot = path.join(root, "sharedRoot");
		fs.mkdirSync(sharedRoot, { mode: 0o700 });
		const artifactsDir = path.join(sharedRoot, "artifacts");
		fs.mkdirSync(artifactsDir, { mode: 0o700 });
		const destination = path.join(artifactsDir, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
				expect(counter.entries).toBeGreaterThan(0);
			} finally {
				counter.restore();
			}
			expect(fs.readFileSync(destination, "utf8")).toBe("broad save\n");
			expect(markerFiles(sharedRoot)).toHaveLength(1);
		} finally {
			broadStore.close();
			narrowStore.close();
		}
		const reopened = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		try {
			reopened.replaceSync("session.jsonl", Buffer.from("reopened save\n"));
			reopened.replaceSync("session.jsonl", Buffer.from("reopened drained\n"));
			expect(fs.readFileSync(destination, "utf8")).toBe("reopened drained\n");
			expect(markerFiles(root)).toEqual([]);
		} finally {
			reopened.close();
		}
		const sweeper = new ManagedSessionDescendantStore(managedDirectoryRoot(sharedRoot), artifactsDir);
		try {
			sweeper.publishNoReplaceSync("sweep.log", Buffer.from("sweep\n"));
			expect(markerFiles(sharedRoot)).toEqual([]);
		} finally {
			sweeper.close();
		}
	});

	it("never places a marker under a session-rooted picker-style store", () => {
		const sessionDir = path.join(root, "session");
		fs.mkdirSync(sessionDir, { mode: 0o700 });
		const destination = path.join(sessionDir, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(sessionDir), sessionDir);
		try {
			store.replaceSync("session.jsonl", Buffer.from("picker updated\n"));
			expect(fs.readFileSync(destination, "utf8")).toBe("picker updated\n");
			expect(fs.existsSync(path.join(sessionDir, ".gjc-pending-work"))).toBe(false);
			expect(fs.readdirSync(sessionDir).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("does not create markers for direct staged file replacements", () => {
		const stagingDir = path.join(root, ".staging");
		fs.mkdirSync(stagingDir, { mode: 0o700 });
		const destination = path.join(stagingDir, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
			expect(fs.readFileSync(destination, "utf8")).toBe("staged replacement\n");
			expect(fs.existsSync(path.join(stagingDir, ".gjc-pending-work"))).toBe(false);
			expect(steps).not.toContain("pending-work");
		} finally {
			delete ManagedSessionStorageTestHooks.afterReplaceStep;
		}
	});

	it("reclaims a key directory when its parent directory is deleted", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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

	it("reclaims a key directory after the parent is renamed", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
				expect(fs.readFileSync(path.join(moved, "session.jsonl"), "utf8")).toBe("predecessor\n");
			} finally {
				movedStore.close();
			}
		} finally {
			owner.close();
		}
	});

	it("reclaims a marker when close observes its parent already deleted", () => {
		const scope = createScope(root);
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
				fs.writeFileSync(path.join(scope, `target-${index}.log`), "seed\n", { mode: 0o600 });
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
		fs.writeFileSync(remnant, "", { mode: 0o600 });
		const aged = new Date(Date.now() - 60 * 60 * 1000);
		fs.utimesSync(remnant, aged, aged);
		fs.writeFileSync(path.join(scope, "session.jsonl"), "predecessor\n", { mode: 0o600 });
		const store = openStore(root, scope);
		try {
			expect(() => store.replaceSync("session.jsonl", Buffer.from("blocked\n"))).toThrow(
				"managed_replace_cleanup_receipt_limit_exceeded",
			);
			// Reaping was scheduled before the limit throw, so a saturated scope drains instead of staying wedged.
			await waitFor(() => !fs.existsSync(remnant));
			expect(fs.readFileSync(path.join(scope, "session.jsonl"), "utf8")).toBe("predecessor\n");
		} finally {
			store.close();
			fs.rmSync(scope, { recursive: true, force: true });
		}
	}, 120_000);

	it.skipIf(process.platform !== "linux")(
		"retained warm replace performs one fixed-name pending lookup without receipts or fsyncs",
		() => {
			ManagedSessionStorageTestHooks.forcePathBacked = false;
			const scope = createScope(root);
			const destination = path.join(scope, "session.jsonl");
			fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
				expect(fs.readFileSync(destination, "utf8")).toBe("warm\n");
				expect(fs.existsSync(markerRoot)).toBe(false);
				expect(fs.readdirSync(scope).filter(name => name.startsWith(".gjc-replace-"))).toEqual([]);
			} finally {
				store.close();
			}
		},
	);

	it("keeps the configured top-level marker directory stable across replacement cycles", () => {
		const configuredRoot = path.join(root, "agent");
		fs.mkdirSync(configuredRoot, { mode: 0o700 });
		const scope = path.join(configuredRoot, "sessions", "scope");
		fs.mkdirSync(scope, { recursive: true, mode: 0o700 });
		const destination = path.join(scope, "session.jsonl");
		fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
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
