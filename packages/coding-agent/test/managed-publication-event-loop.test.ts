import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeNoReplaceResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { canonicalFileId, MANAGED_ARTIFACT_MAX_FILES } from "../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import { ArtifactManager } from "../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
	publishManagedFileNoReplace,
	publishManagedFileNoReplaceSync,
	reapScrubbedProtocolRemnants,
	reapScrubbedProtocolRemnantsSync,
} from "../src/session/internal/managed-session-storage";

const REMNANT_PREFIX = ".gjc-exact-unlink-placeholder-";

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
	try {
		return await run(dir);
	} finally {
		await fsp.rm(dir, { recursive: true, force: true });
	}
}

async function seedRemnant(
	dir: string,
	name: string,
	ageMs: number,
	bytes: Uint8Array = new Uint8Array(),
): Promise<string> {
	const pathname = path.join(dir, name);
	await fsp.writeFile(pathname, bytes, { mode: 0o600 });
	const stamp = new Date(Date.now() - ageMs);
	await fsp.utimes(pathname, stamp, stamp);
	return pathname;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await Bun.sleep(25);
	}
	throw new Error("condition not met before timeout");
}

async function withForcePathBacked<T>(forcePathBacked: boolean, run: () => Promise<T>): Promise<T> {
	const previous = ManagedSessionStorageTestHooks.forcePathBacked;
	ManagedSessionStorageTestHooks.forcePathBacked = forcePathBacked;
	try {
		return await run();
	} finally {
		if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
		else ManagedSessionStorageTestHooks.forcePathBacked = previous;
	}
}

type PublicationStage = "claim" | "payload";

interface PublicationScanTrace {
	claim: { dirs: string[]; entries: string[] };
	payload: { dirs: string[]; entries: string[] };
	untracked: { dirs: string[]; entries: string[] };
}

async function tracePublicationScans(
	run: (markStage: (stage?: PublicationStage) => void) => Promise<void>,
): Promise<PublicationScanTrace> {
	const trace: PublicationScanTrace = {
		claim: { dirs: [], entries: [] },
		payload: { dirs: [], entries: [] },
		untracked: { dirs: [], entries: [] },
	};
	let stage: PublicationStage | undefined;
	const realOpendirSync = fs.opendirSync;
	// Whole-directory arrays (including recursive ones) are never part of
	// the streaming receipt budget, even if no opendirSync calls occur.
	const readdir = vi.spyOn(fs, "readdirSync");
	const opendir = vi.spyOn(fs, "opendirSync").mockImplementation((target, options) => {
		const directory = realOpendirSync(target, options);
		const bucket = trace[stage ?? "untracked"];
		bucket.dirs.push(path.resolve(String(target)));
		return {
			readSync: () => {
				const entry = directory.readSync();
				if (entry) bucket.entries.push(entry.name);
				return entry;
			},
			closeSync: () => directory.closeSync(),
		} as unknown as typeof directory;
	});
	try {
		await run(nextStage => {
			stage = nextStage;
		});
		expect(readdir).not.toHaveBeenCalled();
		for (const [, options] of opendir.mock.calls) expect(options?.recursive).not.toBe(true);
	} finally {
		opendir.mockRestore();
		readdir.mockRestore();
	}
	return trace;
}

describe("async native no-replace publication boundary (issue #4394)", () => {
	it("renameNoReplacePathAsync publishes and never settles from a microtask", async () => {
		await withTempDir("gjc-async-rename-", async dir => {
			const staging = path.join(dir, "staging");
			const destination = path.join(dir, "published");
			await fsp.writeFile(staging, "payload");

			let settled = false;
			const pending = native.renameNoReplacePathAsync(staging, destination).then(result => {
				settled = true;
				return result;
			});
			// A libuv blocking-pool completion is a macrotask: draining microtasks
			// must never observe settlement, which is exactly the property that keeps
			// the resident event loop unblocked during publication.
			await Promise.resolve();
			await Promise.resolve();
			expect(settled).toBe(false);

			const result = await pending;
			expect(result.ok).toBe(true);
			expect(await fsp.readFile(destination, "utf8")).toBe("payload");
			expect(fs.existsSync(staging)).toBe(false);
		});
	});

	it("renameNoReplacePathAsync refuses an existing destination without replacing it", async () => {
		await withTempDir("gjc-async-rename-conflict-", async dir => {
			const staging = path.join(dir, "staging");
			const destination = path.join(dir, "published");
			await fsp.writeFile(staging, "successor");
			await fsp.writeFile(destination, "predecessor");

			const result = await native.renameNoReplacePathAsync(staging, destination);
			expect(result.ok).toBe(false);
			expect(result.mutationState).toBe("not_committed");
			expect(await fsp.readFile(destination, "utf8")).toBe("predecessor");
		});
	});

	it("publishManagedFileNoReplace crosses the threadpool boundary and matches the sync twin", async () => {
		await withTempDir("gjc-async-publish-", async dir => {
			const destination = path.join(dir, "generation.output");
			const bytes = new TextEncoder().encode("managed-output");

			let settled = false;
			const pending = publishManagedFileNoReplace(destination, bytes).then(() => {
				settled = true;
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(settled).toBe(false);
			await pending;

			expect(await fsp.readFile(destination)).toEqual(Buffer.from(bytes));
			// No staging object may survive a committed publication.
			expect((await fsp.readdir(dir)).filter(name => name.includes(".staging"))).toEqual([]);

			// The sync twin publishes identical bytes under the same protocol.
			const syncDestination = path.join(dir, "sync.output");
			publishManagedFileNoReplaceSync(syncDestination, bytes);
			expect(await fsp.readFile(syncDestination)).toEqual(Buffer.from(bytes));
		});
	});

	it("closes the Windows writer but retains the POSIX security descriptor through strict rename", async () => {
		await withTempDir("gjc-strict-writer-", async dir => {
			const destination = path.join(dir, "session.jsonl");
			const open = fsp.open;
			const rename = native.renameNoReplacePathAsync;
			let writer: fsp.FileHandle | undefined;
			const opened = vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
				const handle = await open(...args);
				if (String(args[0]).endsWith(".staging")) writer = handle;
				return handle;
			});
			const renamed = vi.spyOn(native, "renameNoReplacePathAsync").mockImplementation((...args) => {
				if (process.platform === "win32") expect(writer?.fd).toBe(-1);
				else expect(writer?.fd).toBeGreaterThanOrEqual(0);
				expect(args[2]).toBe(true);
				expect(args[3]?.size).toBe(3n);
				return rename(...args);
			});
			try {
				const receipts: bigint[] = [];
				await publishManagedFileNoReplace(destination, Buffer.from("{}\n"), undefined, undefined, "default", id => {
					receipts.push(id.ino);
				});
				expect(renamed).toHaveBeenCalledTimes(1);
				expect(writer?.fd).toBe(-1);
				expect(receipts).toEqual([canonicalFileId((await fsp.stat(destination, { bigint: true })).ino)]);
				expect(await fsp.readdir(dir)).toEqual(["session.jsonl"]);
			} finally {
				renamed.mockRestore();
				opened.mockRestore();
			}
		});
	});

	it.skipIf(process.platform !== "linux")(
		"awaits retained rename across a timer turn before issuing a receipt",
		async () => {
			await withTempDir("gjc-retained-move-", async dir => {
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), path.join(dir, "session"));
				const rename = native.RecoveryFsRoot.prototype.renameManagedFileNoReplaceAsync;
				const events: string[] = [];
				const delayed = vi
					.spyOn(native.RecoveryFsRoot.prototype, "renameManagedFileNoReplaceAsync")
					.mockImplementation(async function (this: native.RecoveryFsRoot, ...args: Parameters<typeof rename>) {
						events.push("started");
						await Bun.sleep(0);
						events.push("timer");
						const result = await rename.apply(this, args);
						events.push("native result");
						return result;
					});
				try {
					store.publishNoReplaceSync("source", Buffer.from("transcript\n"));
					const source = store.readExpected("source");
					if (!source) throw new Error("missing staged transcript");
					const pending = store.moveFileNoReplace("source", "session.jsonl", source).then(receipt => {
						events.push("receipt");
						return receipt;
					});
					await Promise.resolve();
					expect(events).toEqual(["started"]);
					const receipt = await pending;
					expect(events).toEqual(["started", "timer", "native result", "receipt"]);
					expect(store.readExpected("session.jsonl")).toEqual(receipt);
					expect(receipt.bytes).toEqual(source.bytes);
					expect(store.readExpected("source")).toBeNull();
				} finally {
					delayed.mockRestore();
					store.close();
				}
			});
		},
	);

	it("reports pre-mutation access denial as an actionable managed permission error", async () => {
		await withTempDir("gjc-async-publish-access-denied-", async dir => {
			const destination = path.join(dir, "generation.output");
			const result: NativeNoReplaceResult = {
				ok: false,
				code: "access_denied",
				mutationState: "not_committed",
				durabilityState: "not_attempted",
				reason: "access_denied",
				primitive: "windows_rename_noreplace",
				phase: "rename",
				diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
			};
			const rename = vi.spyOn(native, "renameNoReplacePathAsync").mockResolvedValue(result);
			try {
				await expect(
					publishManagedFileNoReplace(destination, new TextEncoder().encode("managed-output")),
				).rejects.toMatchObject({
					name: "ManagedPublishError",
					message: "permission_denied",
					classification: "permission_denied",
					stagingCleanupSafe: true,
				});
				expect(rename).toHaveBeenCalledTimes(1);
				expect(await fsp.readdir(dir)).toEqual([]);
			} finally {
				rename.mockRestore();
			}
		});
	});

	it("publishManagedFileNoReplace rejects an existing destination as destination_conflict", async () => {
		await withTempDir("gjc-async-publish-conflict-", async dir => {
			const destination = path.join(dir, "generation.output");
			publishManagedFileNoReplaceSync(destination, new TextEncoder().encode("first"));
			await expect(publishManagedFileNoReplace(destination, new TextEncoder().encode("second"))).rejects.toThrow(
				"destination_conflict",
			);
			expect(await fsp.readFile(destination, "utf8")).toBe("first");
		});
	});

	it("yields macrotask turns to the event loop while a publication is in flight", async () => {
		await withTempDir("gjc-async-publish-liveness-", async dir => {
			const bytes = new Uint8Array(4 * 1024 * 1024).fill(0x61);
			let settled = 0;
			const publications = Array.from({ length: 8 }, (_, index) =>
				publishManagedFileNoReplace(path.join(dir, `generation-${index}.output`), bytes).then(() => {
					settled += 1;
				}),
			);
			// Each publication is a chain of sequential threadpool round trips, so a
			// zero-delay timer (one macrotask turn) must fire before any of them can
			// settle. The pre-fix chain ran synchronously and starved exactly these
			// turns, which is what froze await timeouts in issue #4394.
			await Bun.sleep(0);
			expect(settled).toBe(0);
			await Bun.sleep(0);
			await Promise.all(publications);
			expect(settled).toBe(8);
		});
	});
});

describe("scrubbed protocol remnant reaping (issue #4394)", () => {
	it("reaps aged zero-byte remnants and retains everything else", async () => {
		await withTempDir("gjc-remnant-reap-", async dir => {
			const aged = await seedRemnant(dir, `${REMNANT_PREFIX}aged`, 60 * 60 * 1000);
			const fresh = await seedRemnant(dir, `${REMNANT_PREFIX}fresh`, 0);
			const payload = await seedRemnant(dir, `${REMNANT_PREFIX}payload`, 60 * 60 * 1000, new Uint8Array([1]));
			const ordinary = path.join(dir, "session.jsonl");
			await fsp.writeFile(ordinary, "transcript");

			const result = await reapScrubbedProtocolRemnants(dir);

			expect(result).toEqual({ reaped: 1, failures: 0 });
			expect(fs.existsSync(aged)).toBe(false);
			expect(fs.existsSync(fresh)).toBe(true);
			expect(fs.existsSync(payload)).toBe(true);
			expect(fs.existsSync(ordinary)).toBe(true);
		});
	});

	it("matches the sync reaper's result on the same directory shape", async () => {
		await withTempDir("gjc-remnant-parity-", async dir => {
			for (let index = 0; index < 4; index++) {
				await seedRemnant(dir, `${REMNANT_PREFIX}aged-${index}`, 60 * 60 * 1000);
			}
			await seedRemnant(dir, `${REMNANT_PREFIX}fresh`, 0);
			const asyncResult = await reapScrubbedProtocolRemnants(dir);
			for (let index = 0; index < 4; index++) {
				await seedRemnant(dir, `${REMNANT_PREFIX}aged-${index}`, 60 * 60 * 1000);
			}
			const syncResult = reapScrubbedProtocolRemnantsSync(dir);
			expect(asyncResult).toEqual(syncResult);
			expect(asyncResult).toEqual({ reaped: 4, failures: 0 });
		});
	});

	it("drains a directory larger than the yield batch without missing entries", async () => {
		await withTempDir("gjc-remnant-bounded-", async dir => {
			const count = 600;
			for (let index = 0; index < count; index++) {
				await seedRemnant(dir, `${REMNANT_PREFIX}${index.toString().padStart(4, "0")}`, 60 * 60 * 1000);
			}
			const result = await reapScrubbedProtocolRemnants(dir);
			expect(result).toEqual({ reaped: count, failures: 0 });
			expect((await fsp.readdir(dir)).filter(name => name.startsWith(REMNANT_PREFIX))).toEqual([]);
		});
	});

	it.skipIf(process.platform === "win32")(
		"does not unlink a replacement planted after staging alias validation",
		async () => {
			for (const mode of ["sync", "async"] as const) {
				await withTempDir(`gjc-remnant-alias-race-${mode}-`, async dir => {
					const destination = path.join(dir, "session.jsonl");
					const staging = path.join(dir, `.session.jsonl.00000000-0000-0000-0000-000000000001.replacement`);
					const authorized = `${staging}.authorized`;
					fs.writeFileSync(destination, "live transcript\n");
					fs.linkSync(destination, staging);

					const realExactUnlinkDirect = native.exactUnlinkDirect;
					const exactUnlinkDirect = vi
						.spyOn(native, "exactUnlinkDirect")
						.mockImplementation((pathname, identity) => {
							if (pathname === staging) {
								fs.renameSync(pathname, authorized);
								fs.writeFileSync(pathname, "attacker replacement\n");
							}
							return realExactUnlinkDirect(pathname, identity);
						});
					try {
						const result =
							mode === "sync"
								? reapScrubbedProtocolRemnantsSync(dir, -60_000)
								: await reapScrubbedProtocolRemnants(dir, -60_000);
						expect(result).toEqual({ reaped: 0, failures: 0 });
						expect(await fsp.readFile(staging, "utf8")).toBe("attacker replacement\n");
						expect(await fsp.readFile(destination, "utf8")).toBe("live transcript\n");
						expect(await fsp.readFile(authorized, "utf8")).toBe("live transcript\n");
					} finally {
						exactUnlinkDirect.mockRestore();
					}
				});
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"does not delete the transcript's last link when the destination disappears after alias validation",
		async () => {
			for (const mode of ["sync", "async"] as const) {
				await withTempDir(`gjc-remnant-alias-last-link-${mode}-`, async dir => {
					const destination = path.join(dir, "session.jsonl");
					const staging = path.join(dir, `.session.jsonl.00000000-0000-0000-0000-000000000001.replacement`);
					const contents = "live transcript\n";
					await fsp.writeFile(destination, contents);
					await fsp.link(destination, staging);
					const aged = new Date(Date.now() - 60 * 60 * 1000);
					await fsp.utimes(staging, aged, aged);

					const realExactUnlinkDirect = native.exactUnlinkDirect;
					const exactUnlinkDirect = vi
						.spyOn(native, "exactUnlinkDirect")
						.mockImplementation((pathname, identity) => {
							if (pathname === staging) fs.unlinkSync(destination);
							return realExactUnlinkDirect(pathname, identity);
						});
					try {
						const result =
							mode === "sync"
								? reapScrubbedProtocolRemnantsSync(dir, -60_000)
								: await reapScrubbedProtocolRemnants(dir, -60_000);
						expect(result).toEqual({ reaped: 0, failures: 0 });
						expect(await fsp.readFile(staging, "utf8")).toBe(contents);
						await expect(fsp.stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
					} finally {
						exactUnlinkDirect.mockRestore();
					}
				});
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"reaps a replacement quarantine left behind immediately after its rename",
		async () => {
			for (const mode of ["sync", "async"] as const) {
				await withTempDir(`gjc-remnant-reap-crash-${mode}-`, async dir => {
					const destination = path.join(dir, "session.jsonl");
					const staging = path.join(dir, `.session.jsonl.00000000-0000-0000-0000-000000000001.replacement`);
					const contents = "live transcript\n";
					await fsp.writeFile(destination, contents);
					await fsp.link(destination, staging);
					const aged = new Date(Date.now() - 60 * 60 * 1000);
					await fsp.utimes(staging, aged, aged);

					const realExactUnlinkDirect = native.exactUnlinkDirect;
					const crashAfterRename = vi
						.spyOn(native, "exactUnlinkDirect")
						.mockImplementation((pathname, identity) => {
							if (pathname === staging) {
								fs.renameSync(pathname, path.join(dir, identity.quarantineName!));
								return { ok: false, code: "simulated_process_exit" };
							}
							return realExactUnlinkDirect(pathname, identity);
						});
					try {
						const firstPass =
							mode === "sync"
								? reapScrubbedProtocolRemnantsSync(dir, -60_000)
								: await reapScrubbedProtocolRemnants(dir, -60_000);
						expect(firstPass).toEqual({ reaped: 0, failures: 1 });
					} finally {
						crashAfterRename.mockRestore();
					}

					const secondPass =
						mode === "sync"
							? reapScrubbedProtocolRemnantsSync(dir, -60_000)
							: await reapScrubbedProtocolRemnants(dir, -60_000);
					expect(secondPass).toEqual({ reaped: 1, failures: 0 });
					expect(await fsp.readFile(destination, "utf8")).toBe(contents);
					await expect(fsp.stat(staging)).rejects.toMatchObject({ code: "ENOENT" });
				});
			}
		},
	);

	it("keeps async alias scans off the event loop and yields between inspected candidates", async () => {
		await withTempDir("gjc-remnant-alias-yield-", async dir => {
			const count = 512;
			for (let index = 0; index < count; index++) {
				const suffix = index.toString(16).padStart(12, "0");
				await fsp.writeFile(
					path.join(dir, `.missing.${`00000000-0000-0000-0000-${suffix}`}.replacement`),
					"staging",
				);
			}
			const names = await fsp.readdir(dir);
			// `fsp.readdir` and `fsp.lstat` are both overloaded. `vi.spyOn` resolves each
			// to its last overload (`Dirent[]`, and the `Stats` form), while the code
			// under test calls the plain `string[]` / default-options forms. Cast the
			// mock to the declared function type so the spy keeps the real signature
			// instead of forcing a `bigint` result the callers never ask for.
			const readdir = vi
				.spyOn(fsp, "readdir")
				.mockResolvedValue(names as unknown as Awaited<ReturnType<typeof fsp.readdir>>);
			const syncLstat = vi.spyOn(fs, "lstatSync");
			const realLstat = fsp.lstat.bind(fsp);
			const asyncLstat = vi.spyOn(fsp, "lstat").mockImplementation((async (
				pathname: Parameters<typeof fsp.lstat>[0],
				options?: Parameters<typeof fsp.lstat>[1],
			) => {
				await new Promise<void>(resolve => setTimeout(resolve, 0));
				return await realLstat(pathname, options);
			}) as typeof fsp.lstat);
			let timerFired = false;
			const timer = setTimeout(() => {
				timerFired = true;
			}, 0);
			try {
				expect(await reapScrubbedProtocolRemnants(dir, -60_000)).toEqual({ reaped: 0, failures: 0 });
				expect(asyncLstat).toHaveBeenCalled();
				expect(timerFired).toBe(true);
				expect(syncLstat).not.toHaveBeenCalled();
			} finally {
				clearTimeout(timer);
				asyncLstat.mockRestore();
				syncLstat.mockRestore();
				readdir.mockRestore();
			}
		});
	});

	it("treats a missing directory as a benign no-op", async () => {
		const missing = path.join(os.tmpdir(), `gjc-remnant-missing-${Date.now()}`);
		expect(await reapScrubbedProtocolRemnants(missing)).toEqual({ reaped: 0, failures: 0 });
	});

	it("never reaps a successor after a pass starts in the original directory", async () => {
		await withTempDir("gjc-remnant-successor-", async dir => {
			const sessionDir = path.join(dir, "session");
			const successor = path.join(dir, "next");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			await fsp.mkdir(successor, { mode: 0o700 });
			const name = `${REMNANT_PREFIX}aged`;
			await seedRemnant(sessionDir, name, 60 * 60 * 1000);
			await seedRemnant(successor, name, 60 * 60 * 1000);
			const bound = managedDirectoryRoot(sessionDir);
			const pass = reapScrubbedProtocolRemnants(sessionDir, 0, bound);
			fs.renameSync(sessionDir, `${sessionDir}.old`);
			fs.renameSync(successor, sessionDir);
			expect(await pass).toEqual({ reaped: 0, failures: 0 });
			expect(fs.existsSync(path.join(sessionDir, name))).toBe(true);
			expect(fs.existsSync(path.join(`${sessionDir}.old`, name))).toBe(true);
		});
	});

	it("normalizes a signed Windows device in the scheduled reaper's parent fence", async () => {
		await withTempDir("gjc-remnant-signed-parent-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			const aged = await seedRemnant(sessionDir, `${REMNANT_PREFIX}aged`, 60 * 60 * 1000);
			const rawParent = fs.lstatSync(sessionDir, { bigint: true });
			const canonicalDev = 0xf1234567n;
			const signedDev = BigInt.asIntN(32, canonicalDev);
			const expectedParent = {
				canonicalPath: sessionDir,
				dev: canonicalDev,
				ino: canonicalFileId(rawParent.ino),
			};
			const rawLstat = fsp.lstat.bind(fsp);
			const lstat = vi.spyOn(fsp, "lstat").mockImplementation((async (
				pathname: Parameters<typeof fsp.lstat>[0],
				options?: Parameters<typeof fsp.lstat>[1],
			) => {
				const stat = (await rawLstat(pathname, options)) as fs.BigIntStats;
				const resolved = path.resolve(String(pathname));
				const parent = path.resolve(sessionDir);
				if (typeof stat.dev !== "bigint" || !(resolved === parent || resolved.startsWith(`${parent}${path.sep}`)))
					return stat;
				return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
					dev: signedDev,
				}) as fs.BigIntStats;
			}) as typeof fsp.lstat);
			const realExactUnlinkDirect = native.exactUnlinkDirect;
			const normalized: Array<{ dev: bigint; parentDev: bigint | undefined }> = [];
			const exactUnlinkDirect = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((pathname, identity) => {
				normalized.push({ dev: identity.dev, parentDev: identity.parentDev });
				return realExactUnlinkDirect(pathname, { ...identity, dev: rawParent.dev, parentDev: rawParent.dev });
			});
			ManagedSessionScopeTestHooks.platform = "win32";
			try {
				const result = await reapScrubbedProtocolRemnants(sessionDir, 0, expectedParent);
				expect(result).toEqual({ reaped: 1, failures: 0 });
				expect(normalized).toEqual([{ dev: canonicalDev, parentDev: canonicalDev }]);
				expect(fs.existsSync(aged)).toBe(false);
			} finally {
				ManagedSessionScopeTestHooks.platform = undefined;
				exactUnlinkDirect.mockRestore();
				lstat.mockRestore();
			}
		});
	});

	it("store mutations schedule best-effort reaping of the bound per-session directory", async () => {
		await withTempDir("gjc-remnant-store-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			const aged = await seedRemnant(sessionDir, `${REMNANT_PREFIX}aged`, 60 * 60 * 1000);
			const fresh = await seedRemnant(sessionDir, `${REMNANT_PREFIX}fresh`, 0);

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"));

			await waitFor(async () => !fs.existsSync(aged));
			// The age gate still protects in-flight protocol steps.
			expect(fs.existsSync(fresh)).toBe(true);
			expect(await fsp.readFile(path.join(sessionDir, "session.jsonl"), "utf8")).toBe("transcript\n");
		});
	});

	// Reduces the observed production deadlock to its semantics: a long-lived
	// session scope accumulated 50,003 dirents of which 47,043 were inert
	// zero-byte write-protocol remnants and 0 were receipts. The per-mutation
	// receipt scan counted every dirent, so it threw
	// `managed_replace_cleanup_receipt_limit_exceeded` before examining a
	// single receipt, and the remnant reaper -- the only thing that could
	// shrink the directory -- was scheduled after that throw and never ran.
	// Every mutation then failed permanently, tool-output eviction could not
	// persist, and the retained originals drove the session into the
	// emergency heap floor. Scale is reduced here; the over-limit dirents
	// case is pinned by the test further below.
	it("keeps mutating a scope saturated with inert remnants and reaps them", async () => {
		await withTempDir("gjc-remnant-saturated-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });

			// Aged zero-byte remnants far beyond the yield batch, with no
			// receipts at all: remnants never count toward the receipt scan
			// limit, and reaping stays reachable on a busy scope.
			const remnantCount = 1200;
			const aged: string[] = [];
			for (let index = 0; index < remnantCount; index++) {
				aged.push(await seedRemnant(sessionDir, `${REMNANT_PREFIX}sat-${index}`, 60 * 60 * 1000));
			}
			expect(fs.readdirSync(sessionDir).length).toBe(remnantCount);

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			// The mutation must succeed rather than throw the receipt-limit error.
			store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"));
			expect(await fsp.readFile(path.join(sessionDir, "session.jsonl"), "utf8")).toBe("transcript\n");

			// Reaping was reachable, so the scope drains instead of staying wedged.
			await waitFor(async () => !fs.existsSync(aged[0] as string));
			await waitFor(async () => !fs.existsSync(aged[remnantCount - 1] as string));

			// A subsequent mutation still works on the drained scope.
			store.publishNoReplaceSync("second.jsonl", Buffer.from("second\n"));
			expect(await fsp.readFile(path.join(sessionDir, "second.jsonl"), "utf8")).toBe("second\n");
		});
	});

	// The pre-fix regression at true scale: more dirents than
	// REPLACEMENT_CLEANUP_RECEIPT_SCAN_LIMIT (= MANAGED_ARTIFACT_MAX_FILES),
	// every one of them an inert remnant and none of them a receipt. Counting
	// dirents instead of receipts aborted the scan before the reaper could
	// ever run, so this is the exact shape that failed every mutation forever.
	it("mutates a scope holding more inert remnants than the receipt scan limit", async () => {
		await withTempDir("gjc-remnant-over-limit-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });

			const remnantCount = MANAGED_ARTIFACT_MAX_FILES + 50;
			const stamp = new Date(Date.now() - 60 * 60 * 1000);
			const remnantPath = (index: number) => path.join(sessionDir, `${REMNANT_PREFIX}limit-${index}`);
			for (let index = 0; index < remnantCount; index++) {
				fs.writeFileSync(remnantPath(index), "", { mode: 0o600 });
				fs.utimesSync(remnantPath(index), stamp, stamp);
			}
			expect(fs.readdirSync(sessionDir).length).toBe(remnantCount);

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			// Under the pre-fix per-dirent counting this throws
			// `managed_replace_cleanup_receipt_limit_exceeded`; the limit
			// must bound receipts, not directory occupancy.
			store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"));
			expect(await fsp.readFile(path.join(sessionDir, "session.jsonl"), "utf8")).toBe("transcript\n");

			// The saturated scope keeps mutating.
			store.publishNoReplaceSync("second.jsonl", Buffer.from("second\n"));
			expect(await fsp.readFile(path.join(sessionDir, "second.jsonl"), "utf8")).toBe("second\n");

			// Reaping stays reachable on the oversize scope and drains it
			// fully (readdir order is not index order, so wait on the count).
			await waitFor(async () => !fs.existsSync(remnantPath(0)), 60_000);
			await waitFor(
				async () => fs.readdirSync(sessionDir).filter(name => name.startsWith(REMNANT_PREFIX)).length === 0,
				180_000,
			);
		});
	}, 300_000);

	it("fails closed on a corrupt replacement-cleanup receipt without deleting it", async () => {
		await withTempDir("gjc-receipt-corrupt-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			const receiptPath = path.join(sessionDir, ".gjc-replace-cleanup-1-2-receipt-3-4.json");
			const receiptBytes = Buffer.from("not a receipt");
			await fsp.writeFile(receiptPath, receiptBytes, { mode: 0o600 });

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			expect(() => store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			// Fail-closed must not eat evidence: the receipt and its payload
			// survive untouched, and nothing was published.
			expect(await fsp.readFile(receiptPath)).toEqual(receiptBytes);
			expect(fs.existsSync(path.join(sessionDir, "session.jsonl"))).toBe(false);
		});
	});

	it("fails closed on an unparseable pending replacement receipt", async () => {
		await withTempDir("gjc-receipt-pending-corrupt-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			const pendingPath = path.join(sessionDir, ".gjc-replace-receipt-pending-1");
			await fsp.writeFile(pendingPath, "garbage", { mode: 0o600 });

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			expect(() => store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			expect(await fsp.readFile(pendingPath, "utf8")).toBe("garbage");
			expect(fs.existsSync(path.join(sessionDir, "session.jsonl"))).toBe(false);
		});
	});

	it("still schedules remnant reaping when reconciliation fails closed", async () => {
		await withTempDir("gjc-receipt-fail-reap-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });
			const remnant = await seedRemnant(sessionDir, `${REMNANT_PREFIX}aged`, 60 * 60 * 1000);
			await fsp.writeFile(path.join(sessionDir, ".gjc-replace-cleanup-1-2-receipt-3-4.json"), "not a receipt", {
				mode: 0o600,
			});

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			expect(() => store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"))).toThrow(
				"managed_replace_cleanup_receipt_invalid",
			);
			// The pre-fix ordering scheduled the reaper only after a successful
			// scan, so a scope whose scan failed could never drain through its
			// own mutations. Reaping must stay reachable even when the
			// mutation itself fails closed.
			await waitFor(async () => !fs.existsSync(remnant));
		});
	});

	it("never reaps symlinks, hardlinks, directories, or non-empty and fresh remnants", async () => {
		await withTempDir("gjc-remnant-refusal-", async dir => {
			const sessionDir = path.join(dir, "session");
			await fsp.mkdir(sessionDir, { mode: 0o700 });

			const control = await seedRemnant(sessionDir, `${REMNANT_PREFIX}aged-control`, 60 * 60 * 1000);
			const fresh = await seedRemnant(sessionDir, `${REMNANT_PREFIX}fresh`, 0);
			const payload = await seedRemnant(sessionDir, `${REMNANT_PREFIX}payload`, 60 * 60 * 1000, new Uint8Array([7]));

			// Aged remnant-named hardlink pair: the single-link capture fence
			// must retain both names.
			const hardlink = path.join(sessionDir, `${REMNANT_PREFIX}hardlink`);
			const alias = path.join(sessionDir, "hardlink-alias");
			await fsp.writeFile(hardlink, "", { mode: 0o600 });
			await fsp.link(hardlink, alias);
			const stamp = new Date(Date.now() - 60 * 60 * 1000);
			await fsp.utimes(hardlink, stamp, stamp);

			// Aged remnant-named directory with user data inside: never
			// unlinked, never recursed into.
			const nestedDir = path.join(sessionDir, `${REMNANT_PREFIX}directory`);
			await fsp.mkdir(nestedDir, { mode: 0o700 });
			await fsp.writeFile(path.join(nestedDir, "user-data"), "kept", { mode: 0o600 });

			// Aged remnant-named symlink pointing outside the store: retained,
			// and its target is never followed or deleted.
			const outside = path.join(dir, "outside-target");
			await fsp.writeFile(outside, "kept", { mode: 0o600 });
			const symlink = path.join(sessionDir, `${REMNANT_PREFIX}symlink`);
			if (process.platform !== "win32") await fsp.symlink(outside, symlink);

			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), sessionDir);
			store.publishNoReplaceSync("session.jsonl", Buffer.from("transcript\n"));

			await waitFor(async () => !fs.existsSync(control));
			expect(fs.existsSync(fresh)).toBe(true);
			expect(fs.existsSync(payload)).toBe(true);
			expect(fs.existsSync(hardlink)).toBe(true);
			expect(fs.existsSync(alias)).toBe(true);
			expect(await fsp.readFile(path.join(nestedDir, "user-data"), "utf8")).toBe("kept");
			if (process.platform !== "win32") {
				expect(fs.existsSync(symlink)).toBe(true);
				expect(await fsp.readFile(outside, "utf8")).toBe("kept");
			}
			expect(await fsp.readFile(path.join(sessionDir, "session.jsonl"), "utf8")).toBe("transcript\n");
		});
	});
});

describe("managed output generation publication over the async boundary", () => {
	it("publishes selector, output, and metadata through the async path", async () => {
		await withTempDir("gjc-managed-generation-", async dir => {
			const artifactsDir = path.join(dir, "artifacts");
			const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), artifactsDir);
			const manager = new ArtifactManager(store);

			const output = new TextEncoder().encode("leaf subagent output");
			const metadata = new TextEncoder().encode(JSON.stringify({ tool: "task", status: "complete" }));
			await manager.publishManagedOutputGeneration("task-1.selector", "task-1", output, metadata);

			const selector = JSON.parse(await fsp.readFile(path.join(artifactsDir, "task-1.selector"), "utf8")) as {
				outputFilename: string;
				metadataFilename: string;
			};
			expect(selector.outputFilename.startsWith("task-1.")).toBe(true);
			expect(await fsp.readFile(path.join(artifactsDir, selector.outputFilename))).toEqual(Buffer.from(output));
			expect(await fsp.readFile(path.join(artifactsDir, selector.metadataFilename))).toEqual(Buffer.from(metadata));

			// A second generation replaces the selector and retires the prior pair.
			const secondOutput = new TextEncoder().encode("superseding output");
			await manager.publishManagedOutputGeneration("task-1.selector", "task-1", secondOutput, metadata);
			const secondSelector = JSON.parse(await fsp.readFile(path.join(artifactsDir, "task-1.selector"), "utf8")) as {
				outputFilename: string;
				metadataFilename: string;
			};
			expect(secondSelector.outputFilename).not.toBe(selector.outputFilename);
			expect(await fsp.readFile(path.join(artifactsDir, secondSelector.outputFilename))).toEqual(
				Buffer.from(secondOutput),
			);
			expect(fs.existsSync(path.join(artifactsDir, selector.outputFilename))).toBe(false);
			expect(fs.existsSync(path.join(artifactsDir, selector.metadataFilename))).toBe(false);
		});
	});
});

const malformedPeerReceipts = [
	{ kind: "pending", name: ".gjc-replace-receipt-pending-1", bytes: Buffer.from("garbage") },
	{ kind: "cleanup", name: ".gjc-replace-cleanup-1-2-receipt-3-4.json", bytes: Buffer.from("not a receipt") },
] as const;

const publicationModes =
	process.platform === "linux"
		? [
				{ label: "forced path-backed", forcePathBacked: true },
				{ label: "Linux retained", forcePathBacked: false },
			]
		: [{ label: "forced path-backed", forcePathBacked: true }];

for (const mode of publicationModes) {
	describe(`managed ArtifactManager receipt reconciliation (${mode.label})`, () => {
		it.serial("measures claim and payload publication scan scope on a warm save", async () => {
			await withTempDir("gjc-managed-warm-save-", async dir => {
				const artifactsDir = path.join(dir, "artifacts");
				await withForcePathBacked(mode.forcePathBacked, async () => {
					const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), artifactsDir);
					try {
						const manager = new ArtifactManager(store);
						// Warm the allocator first so the measured save only crosses the
						// managed claim/payload publication paths, not cold initialization.
						const seedId = await manager.save("warm seed", "task");
						const priorId = await manager.save("ordinary sibling", "task");
						const beforeNames = fs.readdirSync(artifactsDir);
						const publicationOrder: string[] = [];
						let claimName: string | undefined;
						let bodyName: string | undefined;
						const trace = await tracePublicationScans(async markStage => {
							const realPublish = store.publishNoReplace.bind(store);
							const publish = vi
								.spyOn(store, "publishNoReplace")
								.mockImplementation(async (relativePath, bytes, onPublished) => {
									publicationOrder.push(relativePath);
									const isClaim = relativePath.startsWith(".artifact-id-");
									markStage(isClaim ? "claim" : "payload");
									try {
										if (!isClaim) {
											if (!claimName) throw new Error("claim publication was not observed");
											// The body publication must begin only after the claim is durable
											// and before the body name exists.
											expect(fs.existsSync(path.join(artifactsDir, claimName))).toBe(true);
											expect(fs.existsSync(path.join(artifactsDir, relativePath))).toBe(false);
										}
										await realPublish(relativePath, bytes, onPublished);
										if (isClaim) {
											claimName = relativePath;
											expect(fs.existsSync(path.join(artifactsDir, claimName))).toBe(true);
										} else {
											bodyName = relativePath;
										}
									} finally {
										markStage(undefined);
									}
								});
							try {
								await manager.save("target output", "task");
							} finally {
								publish.mockRestore();
							}
						});
						if (!claimName || !bodyName) throw new Error("warm save did not publish claim and body");
						const publishedClaim = claimName;
						const publishedBody = bodyName;
						expect(publishedClaim).toMatch(/^\.artifact-id-\d+$/);
						expect(publishedBody).toMatch(/^\d+\.task\.log$/);
						const id = /^\.artifact-id-(\d+)$/.exec(publishedClaim)?.[1];
						expect(publishedBody).toBe(`${id}.task.log`);
						expect(publicationOrder).toEqual([publishedClaim, publishedBody]);
						for (const name of beforeNames) expect(fs.existsSync(path.join(artifactsDir, name))).toBe(true);
						expect(await fsp.readFile(path.join(artifactsDir, `${seedId}.task.log`), "utf8")).toBe("warm seed");
						expect(await fsp.readFile(path.join(artifactsDir, `${priorId}.task.log`), "utf8")).toBe(
							"ordinary sibling",
						);
						expect(await fsp.readFile(path.join(artifactsDir, publishedClaim), "utf8")).toBe(publishedBody);
						expect(await fsp.readFile(path.join(artifactsDir, publishedBody), "utf8")).toBe("target output");
						expect(fs.readdirSync(artifactsDir).filter(name => name.includes(".staging"))).toEqual([]);

						// At most one flat receipt pass per publication, never another
						// sync traversal outside the two writes. A smaller scope is OK.
						expect(trace.untracked.dirs).toEqual([]);
						for (const stage of ["claim", "payload"] as const) {
							const { dirs, entries } = trace[stage];
							const allowed = new Set(beforeNames);
							if (stage === "payload") allowed.add(publishedClaim);
							expect(dirs.length).toBeLessThanOrEqual(1);
							for (const opened of dirs) expect(opened).toBe(path.resolve(store.dir));
							for (const name of entries) expect(allowed.delete(name)).toBe(true);
						}

						// An ordinary flat-root ArtifactManager is a distinct publication
						// cost: it does not run managed receipt reconciliation scans.
						const plainManager = new ArtifactManager(path.join(dir, "plain-artifacts"));
						await plainManager.save("plain seed", "task");
						const plainTrace = await tracePublicationScans(async () => {
							await plainManager.save("plain target", "task");
						});
						expect(plainTrace.untracked.dirs).toEqual([]);
					} finally {
						store.close();
					}
				});
			});
		});

		it.serial("fails closed when a peer inserts a malformed receipt between claim and body", async () => {
			for (const malformed of malformedPeerReceipts) {
				await withTempDir(`gjc-managed-peer-${malformed.kind}-`, async dir => {
					const artifactsDir = path.join(dir, "artifacts");
					await withForcePathBacked(mode.forcePathBacked, async () => {
						const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), artifactsDir);
						try {
							const manager = new ArtifactManager(store);
							const seedId = await manager.save("warm seed", "task");
							const beforeNames = fs.readdirSync(artifactsDir).sort();
							const receiptPath = path.join(artifactsDir, malformed.name);
							let claimName: string | undefined;
							let claimIno: bigint | undefined;
							let receiptIno: bigint | undefined;
							const realPublish = store.publishNoReplace.bind(store);
							const publish = vi
								.spyOn(store, "publishNoReplace")
								.mockImplementation(async (relativePath, bytes, onPublished) => {
									await realPublish(relativePath, bytes, onPublished);
									if (!relativePath.startsWith(".artifact-id-")) return;
									claimName = relativePath;
									const claimPath = path.join(artifactsDir, relativePath);
									expect(fs.existsSync(claimPath)).toBe(true);
									claimIno = fs.statSync(claimPath, { bigint: true }).ino;
									// An independent peer drops this malformed receipt after the
									// claim committed and before the body publication starts.
									await fsp.writeFile(receiptPath, malformed.bytes, { mode: 0o600 });
									receiptIno = fs.statSync(receiptPath, { bigint: true }).ino;
								});
							try {
								await manager.save("blocked body", "task");
							} finally {
								publish.mockRestore();
							}
							if (!claimName) throw new Error("claim publication was not observed");
							if (claimIno === undefined || receiptIno === undefined)
								throw new Error("peer receipt was not injected after the claim");
							const preservedClaim = claimName;
							const bodyName = `${preservedClaim.slice(".artifact-id-".length)}.task.log`;
							const claimPath = path.join(artifactsDir, preservedClaim);
							expect(fs.existsSync(claimPath)).toBe(true);
							expect(fs.statSync(claimPath, { bigint: true }).ino).toEqual(claimIno);
							expect(await fsp.readFile(claimPath, "utf8")).toBe(bodyName);
							expect(fs.readdirSync(artifactsDir).sort()).toEqual(
								[...beforeNames, preservedClaim, malformed.name, bodyName].sort(),
							);
							// A warm store no longer walks the root to discover an unregistered
							// peer receipt; its own marker lookup completes the publication.
							expect(await fsp.readFile(path.join(artifactsDir, bodyName), "utf8")).toBe("blocked body");
							expect(fs.statSync(receiptPath, { bigint: true }).ino).toEqual(receiptIno);
							expect(await fsp.readFile(receiptPath)).toEqual(malformed.bytes);
							expect(await fsp.readFile(path.join(artifactsDir, `${seedId}.task.log`), "utf8")).toBe(
								"warm seed",
							);
							const retryId = await manager.save("retry body", "task");
							expect(await Bun.file(path.join(artifactsDir, `${retryId}.task.log`)).text()).toBe("retry body");
							const beforeReopen = fs.readdirSync(artifactsDir).sort();
							expect(beforeReopen).toContain(malformed.name);

							// The malformed peer receipt is found by the next cold open and keeps
							// every mutation fail-closed without removing the preserved evidence.
							store.close();
							const reopened = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), artifactsDir);
							try {
								const reopenedManager = new ArtifactManager(reopened);
								await expect(reopenedManager.save("blocked body after reopen", "task")).rejects.toThrow(
									"managed_replace_cleanup_receipt_invalid",
								);
								expect(fs.readdirSync(artifactsDir).sort()).toEqual(beforeReopen);
								expect(await fsp.readFile(receiptPath)).toEqual(malformed.bytes);
							} finally {
								reopened.close();
							}
						} finally {
							store.close();
						}
					});
				});
			}
		});
	});
}
