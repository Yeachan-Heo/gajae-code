import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "../src/config/file-lock";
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
		await fs.mkdir(sharedTemp);
		await fs.mkdir(victimTarget);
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
		const oldClient = withFileLock(path.join(legacyDir, tokenFingerprint(token)), async () => {
			events.push("old-start");
			oldAcquired();
			await oldHeld;
			events.push("old-end");
		});
		await oldReady;

		const newClient = withTelegramSetupLease(token, async () => {
			events.push("new-start");
		});
		await Bun.sleep(50);
		releaseOld();
		await Promise.all([oldClient, newClient]);

		expect(events).toEqual(["old-start", "old-end", "new-start"]);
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
