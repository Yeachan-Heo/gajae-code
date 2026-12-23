import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLockTestHooks, withFileLock } from "../src/config/file-lock";
import { tokenFingerprint } from "../src/sdk/bus/config";
import { withTelegramSetupLease } from "../src/sdk/bus/telegram-setup";

const posix = process.platform !== "win32";
const uid = process.getuid?.();

describe.skipIf(!posix)("Telegram setup lease directory", () => {
	let sandbox: string;
	let sharedTemp: string;
	let victimTarget: string;
	let previousTmpdir: string | undefined;

	beforeEach(async () => {
		sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tg-lease-dir-"));
		sharedTemp = path.join(sandbox, "shared-tmp");
		victimTarget = path.join(sandbox, "redirect-target");
		await fs.mkdir(sharedTemp, { mode: 0o700 });
		await fs.mkdir(victimTarget, { mode: 0o700 });
		previousTmpdir = process.env.TMPDIR;
		process.env.TMPDIR = sharedTemp;
	});

	afterEach(async () => {
		if (previousTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmpdir;
		await fs.rm(sandbox, { recursive: true, force: true });
	});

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

	it("does not let a foreign-owned empty legacy directory block this user's lease", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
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
		try {
			expect(await withTelegramSetupLease(token, async () => "done")).toBe("done");
			expect(await fs.readdir(legacyDir)).toEqual([]);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it("fails closed when a foreign-owned legacy directory holds a legacy lock for this bot", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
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
			await expect(
				withTelegramSetupLease(token, async () => {
					ran = true;
				}),
			).rejects.toThrow("owned by another user and holds a legacy setup lock");
			expect(ran).toBe(false);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it("fails closed when a foreign-owned legacy directory cannot be inspected (EACCES)", async () => {
		const token = "123:token";
		const legacyDir = path.join(sharedTemp, "gjc-telegram-setup");
		await fs.mkdir(legacyDir, { mode: 0o700 });
		const legacyLockPath = `${path.join(legacyDir, tokenFingerprint(token))}.lock`;
		const originalLstat = fs.lstat.bind(fs);
		const foreignUid = (uid ?? 0) + 1;
		const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			if (String(args[0]) === legacyLockPath) {
				throw Object.assign(new Error(`EACCES: permission denied, lstat '${legacyLockPath}'`), { code: "EACCES" });
			}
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
			await expect(
				withTelegramSetupLease(token, async () => {
					ran = true;
				}),
			).rejects.toThrow("cannot be inspected for a legacy setup lock");
			expect(ran).toBe(false);
		} finally {
			lstatSpy.mockRestore();
		}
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
