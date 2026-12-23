import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLockTestHooks, withFileLock } from "../src/config/file-lock";
import { tokenFingerprint } from "../src/sdk/bus/config";
import { TELEGRAM_SETUP_LEGACY_RECOVERY_ENV, withTelegramSetupLease } from "../src/sdk/bus/telegram-setup";

const posix = process.platform !== "win32";
const uid = process.getuid?.();

describe.skipIf(!posix)("Telegram setup lease directory", () => {
	let sandbox: string;
	let sharedTemp: string;
	let victimTarget: string;
	let previousTmpdir: string | undefined;
	let previousLegacyRecovery: string | undefined;

	beforeEach(async () => {
		sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tg-lease-dir-"));
		sharedTemp = path.join(sandbox, "shared-tmp");
		victimTarget = path.join(sandbox, "redirect-target");
		await fs.mkdir(sharedTemp, { mode: 0o700 });
		await fs.mkdir(victimTarget, { mode: 0o700 });
		previousTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = sharedTemp;
		previousLegacyRecovery = process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV];
		delete process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV];
	});

	afterEach(async () => {
		if (previousTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmpdir;
		if (previousLegacyRecovery === undefined) delete process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV];
		else process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV] = previousLegacyRecovery;
		await fs.rm(sandbox, { recursive: true, force: true });
	});

	// Simulate a second POSIX uid while enforcing the real directory mode bits:
	// the simulated uid may only traverse shared ancestors through `other` execute
	// bits, matching a shared sticky temp parent.
	const simulateUidBoundary = (input: { uid: number; legacyDir: string; legacyOwner: number; uidDir: string }) => {
		const originalLstat = fs.lstat;
		const sharedRoot = path.resolve(sharedTemp);
		const legacyDir = path.resolve(input.legacyDir);
		const uidDir = path.resolve(input.uidDir);
		const pathOf = (value: Parameters<typeof fs.lstat>[0]): string => path.resolve(String(value));
		const ownerOf = (target: string): number => {
			if (target === sharedRoot || !target.startsWith(`${sharedRoot}${path.sep}`)) return 0;
			if (target === legacyDir || target.startsWith(`${legacyDir}${path.sep}`)) return input.legacyOwner;
			if (target === uidDir || target.startsWith(`${uidDir}${path.sep}`)) return input.uid;
			return input.legacyOwner;
		};
		const assertCanSearch = async (target: string): Promise<void> => {
			if (target === sharedRoot || !target.startsWith(`${sharedRoot}${path.sep}`)) return;
			const relativeParent = path.relative(sharedRoot, path.dirname(target));
			const components = [sharedRoot];
			for (const part of relativeParent.split(path.sep).filter(Boolean)) {
				components.push(path.join(components.at(-1)!, part));
			}
			for (const component of components) {
				const stat = await originalLstat(component);
				const owner = ownerOf(component);
				const executeBit = owner === input.uid ? 0o100 : 0o001;
				if ((Number(stat.mode) & executeBit) === 0) {
					throw Object.assign(new Error(`EACCES: permission denied, lstat '${target}'`), { code: "EACCES" });
				}
			}
		};
		const simulatedLstat = (async (...args: Parameters<typeof fs.lstat>) => {
			const target = pathOf(args[0]);
			await assertCanSearch(target);
			const stat = await originalLstat(...args);
			const isBigInt =
				typeof args[1] === "object" && args[1] !== null && "bigint" in args[1] && args[1].bigint === true;
			const owner = ownerOf(target);
			return new Proxy(stat, {
				get(value, property) {
					if (property === "uid") return isBigInt ? BigInt(owner) : owner;
					const member = Reflect.get(value, property, value);
					return typeof member === "function" ? member.bind(value) : member;
				},
			});
		}) as typeof fs.lstat;
		return () => {
			const getuidSpy = spyOn(process, "getuid").mockReturnValue(input.uid);
			const promisesLstatSpy = spyOn(fs, "lstat").mockImplementation(simulatedLstat);
			const nodeLstatSpy = spyOn(nodeFs.promises, "lstat").mockImplementation(simulatedLstat);
			return () => {
				nodeLstatSpy.mockRestore();
				promisesLstatSpy.mockRestore();
				getuidSpy.mockRestore();
			};
		};
	};

	it("never places setup lock files through a symlink planted at the shared lease path", async () => {
		await fs.symlink(victimTarget, path.join(sharedTemp, "gjc-telegram-setup"));
		await fs.symlink(victimTarget, path.join(sharedTemp, `gjc-telegram-setup-${uid}`));
		let ran = false;

		await expect(
			withTelegramSetupLease("123:token", async () => {
				ran = true;
			}),
		).rejects.toThrow("is not a private directory owned by this user");

		expect(ran).toBe(false);
		expect(await fs.readdir(victimTarget)).toEqual([]);
	});

	it("tightens an own lease directory that was left group or world accessible", async () => {
		const dir = path.join(sharedTemp, `gjc-telegram-setup-${uid}`);
		await fs.mkdir(dir);
		await fs.chmod(dir, 0o777);

		const result = await withTelegramSetupLease("123:token", async () => "done");

		expect(result).toBe("done");
		expect((await fs.lstat(dir)).mode & 0o777).toBe(0o700);
	});
	it("excludes a pre-upgrade client that locks only the shared legacy directory", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
		const legacyLockFile = path.join(legacyDir, tokenFingerprint(token));
		const events: string[] = [];
		let releaseOld!: () => void;
		const oldHeld = new Promise<void>(resolve => {
			releaseOld = resolve;
		});
		let oldAcquired!: () => void;
		const oldReady = new Promise<void>(resolve => {
			oldAcquired = resolve;
		});
		// A pre-upgrade release locked exactly this path and nothing else.
		const oldClient = withFileLock(legacyLockFile, async () => {
			events.push("old-start");
			oldAcquired();
			await oldHeld;
			events.push("old-end");
		});
		await oldReady;

		// Wait until the new client has actually reached the legacy lock acquisition
		// before releasing the holder, so a regression that skips the bridge cannot
		// pass merely because the callback started after the release.
		const expectedLegacyLockPath = `${legacyLockFile}.lock`;
		const legacyContended = Promise.withResolvers<void>();
		const previousAfterParentMkdir = FileLockTestHooks.afterParentMkdir;
		FileLockTestHooks.afterParentMkdir = lockPath => {
			if (lockPath === expectedLegacyLockPath) legacyContended.resolve();
			return previousAfterParentMkdir?.(lockPath);
		};
		let newClient: Promise<string> | undefined;
		try {
			newClient = withTelegramSetupLease(token, async () => {
				events.push("new-start");
				return "new";
			});
			const outcome = await Promise.race([
				legacyContended.promise.then(() => "contended" as const),
				newClient.then(() => "completed" as const),
			]);
			expect(outcome).toBe("contended");
			releaseOld();
			await Promise.all([oldClient, newClient]);
		} finally {
			if (previousAfterParentMkdir) FileLockTestHooks.afterParentMkdir = previousAfterParentMkdir;
			else delete FileLockTestHooks.afterParentMkdir;
			releaseOld();
			await Promise.allSettled([oldClient, newClient]);
		}

		expect(events).toEqual(["old-start", "old-end", "new-start"]);
	});

	it("tightens its own legacy lease directory to cross-uid searchable without group/other write", async () => {
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
		await fs.chmod(legacyDir, 0o700);

		expect(await withTelegramSetupLease("123:token", async () => "done")).toBe("done");

		expect((await fs.lstat(legacyDir)).mode & 0o777).toBe(0o711);
	});

	it("fails closed for a second uid when the first uid's legacy directory persists", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const uidA = uid ?? 0;
		const uidB = uidA + 1;
		const uidBDir = path.join(sharedTemp, `gjc-telegram-setup-${uidB}`);
		await fs.chmod(sharedTemp, 0o1777);

		const enteredA = Promise.withResolvers<void>();
		const releaseA = Promise.withResolvers<void>();
		const first = withTelegramSetupLease(token, async () => {
			enteredA.resolve();
			await releaseA.promise;
			return "first";
		});
		await enteredA.promise;

		const simulateUidB = simulateUidBoundary({ uid: uidB, legacyDir, legacyOwner: uidA, uidDir: uidBDir });

		const restoreWhileActive = simulateUidB();
		try {
			await expect(withTelegramSetupLease(token, async () => "second")).rejects.toThrow("holds a legacy setup lock");
		} finally {
			restoreWhileActive();
			releaseA.resolve();
			await Promise.allSettled([first]);
		}
		await expect(first).resolves.toBe("first");
		expect((await fs.lstat(legacyDir)).mode & 0o777).toBe(0o711);

		const restoreAfterFinish = simulateUidB();
		try {
			await expect(withTelegramSetupLease(token, async () => "second")).rejects.toThrow(
				"has no visible legacy setup lock",
			);
			const stat = await fs.lstat(legacyDir);
			expect(stat.mode & 0o777).toBe(0o711);
			expect(await fs.readdir(legacyDir)).toEqual([]);
		} finally {
			restoreAfterFinish();
		}
	});

	it("fails closed for a foreign-owned empty 0711 legacy directory", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const uidA = uid ?? 0;
		const uidB = uidA + 1;
		const uidBDir = path.join(sharedTemp, `gjc-telegram-setup-${uidB}`);
		await fs.mkdir(legacyDir, { mode: 0o711 });
		await fs.chmod(legacyDir, 0o711);
		await fs.chmod(sharedTemp, 0o1777);

		// Even a cross-uid inspectable foreign directory cannot be safely skipped:
		// its owner could create the legacy lock immediately after the check.
		const restore = simulateUidBoundary({ uid: uidB, legacyDir, legacyOwner: uidA, uidDir: uidBDir })();
		let ran = false;
		try {
			await expect(
				withTelegramSetupLease(token, async () => {
					ran = true;
					return "done";
				}),
			).rejects.toThrow(/Telegram setup cannot proceed.*has no visible legacy setup lock/);
			await expect(fs.readdir(legacyDir)).resolves.toEqual([]);
		} finally {
			restore();
		}
		expect(ran).toBe(false);
	});

	it("fails open for an empty foreign 0711 legacy directory only with explicit operator acknowledgment", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const uidA = uid ?? 0;
		const uidB = uidA + 1;
		const uidBDir = path.join(sharedTemp, `gjc-telegram-setup-${uidB}`);
		await fs.mkdir(legacyDir, { mode: 0o711 });
		await fs.chmod(legacyDir, 0o711);
		await fs.chmod(sharedTemp, 0o1777);

		const restore = simulateUidBoundary({ uid: uidB, legacyDir, legacyOwner: uidA, uidDir: uidBDir })();
		try {
			process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV] = "1";
			await expect(withTelegramSetupLease(token, async () => "done")).resolves.toBe("done");
			await expect(fs.readdir(legacyDir)).resolves.toEqual([]);
		} finally {
			restore();
		}
	});

	it("fails open for a foreign 0700 legacy directory with explicit operator acknowledgment", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const uidA = uid ?? 0;
		const uidB = uidA + 1;
		const uidBDir = path.join(sharedTemp, `gjc-telegram-setup-${uidB}`);
		await fs.mkdir(legacyDir, { mode: 0o700 });
		await fs.chmod(legacyDir, 0o700);
		await fs.chmod(sharedTemp, 0o1777);

		const restore = simulateUidBoundary({ uid: uidB, legacyDir, legacyOwner: uidA, uidDir: uidBDir })();
		try {
			process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV] = "1";
			await expect(withTelegramSetupLease(token, async () => "done")).resolves.toBe("done");
			await expect(fs.readdir(legacyDir)).resolves.toEqual([]);
		} finally {
			restore();
		}
	});

	it("is a documented fail-open during recovery when a pre-upgrade lock appears after the probe", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const legacyLockPath = `${path.join(legacyDir, tokenFingerprint(token))}.lock`;
		const foreignUid = (uid ?? 0) + 1;
		await fs.mkdir(legacyDir, { mode: 0o711 });
		await fs.chmod(legacyDir, 0o711);

		const originalLstat = fs.lstat.bind(fs);
		let interleaved = false;
		const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			const target = String(args[0]);
			if (target === legacyDir) {
				const stat = await originalLstat(...args);
				return new Proxy(stat, {
					get(value, property) {
						if (property === "uid") return foreignUid;
						const member = Reflect.get(value, property, value);
						return typeof member === "function" ? member.bind(value) : member;
					},
				});
			}
			if (target === legacyLockPath && !interleaved) {
				interleaved = true;
				let observed: unknown;
				try {
					await originalLstat(...args);
				} catch (error) {
					observed = error;
				}
				// Simulate a pre-upgrade client creating its lock after the recovery
				// probe observed ENOENT and before the setup operation starts.
				await fs.mkdir(legacyLockPath, { mode: 0o700 });
				throw observed;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);
		let ran = false;
		try {
			process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV] = "1";
			await expect(
				withTelegramSetupLease(token, async () => {
					ran = true;
					return "done";
				}),
			).resolves.toBe("done");
		} finally {
			lstatSpy.mockRestore();
		}
		expect(interleaved).toBe(true);
		expect(ran).toBe(true);
		expect(await fs.lstat(legacyLockPath)).toBeDefined();
	});

	it("fails closed when a pre-upgrade client creates its legacy lock after the foreign absence check", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const legacyLockPath = `${path.join(legacyDir, tokenFingerprint(token))}.lock`;
		const foreignUid = (uid ?? 0) + 1;
		await fs.mkdir(legacyDir, { mode: 0o711 });
		await fs.chmod(legacyDir, 0o711);

		const originalLstat = fs.lstat.bind(fs);
		let interleaved = false;
		const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			const target = String(args[0]);
			if (target === legacyDir) {
				const stat = await originalLstat(...args);
				return new Proxy(stat, {
					get(value, property) {
						if (property === "uid") return foreignUid;
						const member = Reflect.get(value, property, value);
						return typeof member === "function" ? member.bind(value) : member;
					},
				});
			}
			if (target === legacyLockPath && !interleaved) {
				interleaved = true;
				let observed: unknown;
				try {
					await originalLstat(...args);
				} catch (error) {
					observed = error;
				}
				// Simulate a pre-upgrade client creating its lock between the new
				// client's ENOENT observation and the setup operation start.
				await fs.mkdir(legacyLockPath, { mode: 0o700 });
				throw observed;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);
		let ran = false;
		try {
			await expect(
				withTelegramSetupLease(token, async () => {
					ran = true;
					return "done";
				}),
			).rejects.toThrow("has no visible legacy setup lock");
		} finally {
			lstatSpy.mockRestore();
		}
		expect(interleaved).toBe(true);
		expect(ran).toBe(false);
		expect(await fs.lstat(legacyLockPath)).toBeDefined();
	});

	it("fails closed when a foreign-owned legacy directory holds a legacy lock for this bot, even during recovery", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o711 });
		await fs.chmod(legacyDir, 0o711);
		await fs.mkdir(path.join(legacyDir, `${tokenFingerprint(token)}.lock`), { mode: 0o700 });
		const originalLstat = fs.lstat.bind(fs);
		const foreignUid = (uid ?? 0) + 1;
		const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			const stat = await originalLstat(...args);
			if (String(args[0]) !== legacyDir) return stat;
			return new Proxy(stat, {
				get(target, property) {
					if (property === "uid") return foreignUid;
					return Reflect.get(target, property, target);
				},
			});
		}) as typeof fs.lstat);
		let ran = false;
		try {
			for (const recovery of [undefined, "1"]) {
				if (recovery === undefined) delete process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV];
				else process.env[TELEGRAM_SETUP_LEGACY_RECOVERY_ENV] = recovery;
				await expect(
					withTelegramSetupLease(token, async () => {
						ran = true;
					}),
				).rejects.toThrow("owned by another user and holds a legacy setup lock");
			}
			expect(ran).toBe(false);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it("fails closed when a foreign 0700 legacy directory denies lock-path traversal (EACCES)", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		const uidA = uid ?? 0;
		const uidB = uidA + 1;
		const uidBDir = path.join(sharedTemp, `gjc-telegram-setup-${uidB}`);
		await fs.mkdir(legacyDir, { mode: 0o700 });
		await fs.chmod(legacyDir, 0o700);
		await fs.chmod(sharedTemp, 0o1777);

		// A pre-upgrade client left the shared directory mode 0700. Another uid
		// cannot search it to lstat the known lock path, so an empty foreign 0700
		// directory is intentionally fail-closed: it could hide an active lock.
		const restore = simulateUidBoundary({ uid: uidB, legacyDir, legacyOwner: uidA, uidDir: uidBDir })();
		let ran = false;
		let caught: unknown;
		try {
			await withTelegramSetupLease(token, async () => {
				ran = true;
			});
		} catch (error) {
			caught = error;
		} finally {
			restore();
		}
		expect(ran).toBe(false);
		expect(caught).toBeInstanceOf(Error);
		const error = caught as Error & { cause?: { code?: string } };
		expect(error.message).toContain("owned by another user and cannot be inspected for a legacy setup lock");
		expect(error.message).toContain("normalizing the directory to 0711 only permits inspection");
		expect(error.message).toContain("actual recovery");
		expect(error.message).toContain(TELEGRAM_SETUP_LEGACY_RECOVERY_ENV);
		expect(error.cause?.code).toBe("EACCES");
	});

	it("fails closed for a symlinked legacy directory without writing through it", async () => {
		await fs.symlink(victimTarget, path.join(sharedTemp, "gjc-telegram-setup"));
		let ran = false;

		await expect(
			withTelegramSetupLease("123:token", async () => {
				ran = true;
			}),
		).rejects.toThrow("is not a private directory owned by this user");

		expect(ran).toBe(false);
		expect(await fs.readdir(victimTarget)).toEqual([]);
	});

	it("fails closed when the legacy lease path is not a directory", async () => {
		await fs.writeFile(path.join(sharedTemp, "gjc-telegram-setup"), "not a directory");
		let ran = false;

		await expect(
			withTelegramSetupLease("123:token", async () => {
				ran = true;
			}),
		).rejects.toThrow();

		expect(ran).toBe(false);
	});

	it("recovers an aged empty ownerless legacy lock left by an interrupted old publisher", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
		const legacyLock = path.join(legacyDir, tokenFingerprint(token));
		await fs.mkdir(legacyLock, { mode: 0o700 });
		const oldTime = new Date(Date.now() - 60_000);
		await fs.utimes(legacyLock, oldTime, oldTime);

		expect(await withTelegramSetupLease(token, async () => "done")).toBe("done");
	});
	it("refuses a shared non-sticky temp parent where the lease directory could be swapped", async () => {
		await fs.chmod(sharedTemp, 0o777);
		let ran = false;

		await expect(
			withTelegramSetupLease("123:token", async () => {
				ran = true;
			}),
		).rejects.toThrow("Telegram setup lease temp parent is not owner-protected");

		expect(ran).toBe(false);
		expect(await fs.readdir(sharedTemp)).toEqual([]);
	});

	it("accepts a sticky shared temp parent like /tmp", async () => {
		await fs.chmod(sharedTemp, 0o1777);

		expect(await withTelegramSetupLease("123:token", async () => "done")).toBe("done");
	});
});
