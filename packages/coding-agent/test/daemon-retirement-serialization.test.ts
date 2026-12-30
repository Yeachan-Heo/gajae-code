import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runManagedNotifyRecovery, writeDaemonRecoveryIntent } from "../src/cli/managed-notify-recovery";
import { Settings } from "../src/config/settings";
import { daemonPaths } from "../src/sdk/bus/daemon-paths";
import {
	DAEMON_RECOVERY_RESTART_ENV,
	withDaemonRecoveryRestartAuthorization,
} from "../src/sdk/bus/daemon-recovery-fence";
import {
	exactUnlinkNotificationFile,
	readNotificationEndpointFile,
	releaseDaemonTransitionLock,
} from "../src/sdk/bus/notification-service";
import {
	acquireDaemonOwnership,
	acquireTransitionLock,
	DAEMON_GENERATION,
	readDaemonState,
	renewDaemonHeartbeat,
	SERVING_EPOCH,
	type TelegramDaemonFs,
} from "../src/sdk/bus/telegram-daemon";

const BOT_TOKEN = "1234567890:ABCDEFghijkLmnOpQrsTuvWxYz012345678";
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true });
});

async function tempAgentDir(): Promise<string> {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-daemon-retirement-test-"));
	roots.push(root);
	return root;
}

function settingsWithAgentDir(agentDir: string): Settings {
	const isolated = Settings.isolated({
		"notifications.enabled": true,
		"notifications.telegram.enabled": true,
		"notifications.telegram.botToken": BOT_TOKEN,
		"notifications.telegram.chatId": "42",
	} as never);
	return new Proxy(isolated, {
		get(target, property) {
			if (property === "getAgentDir") return () => agentDir;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Settings;
}

function testTelegramFs(overrides: Partial<TelegramDaemonFs> = {}): TelegramDaemonFs {
	return {
		...(fs.promises as unknown as TelegramDaemonFs),
		readEndpointFile: readNotificationEndpointFile,
		exactUnlink: async (file, identity) =>
			exactUnlinkNotificationFile(file, identity, `retirement-test-${crypto.randomUUID()}`),
		...overrides,
	};
}

function pidIncarnation(pid: number): string {
	return `linux:${pid}`;
}

describe("daemon retirement publication serialization", () => {
	test("a Telegram start paused after its pre-lock fence cannot publish after the intent appears", async () => {
		const agentDir = await tempAgentDir();
		const settings = settingsWithAgentDir(agentDir);
		const paths = daemonPaths(agentDir);
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const pausingFs = testTelegramFs({
			mkdir: async (dir, options) => {
				if (path.resolve(String(dir)) === paths.dir) {
					paused.resolve();
					await resume.promise;
				}
				await fsp.mkdir(dir, options);
			},
		});

		let blocked: Awaited<ReturnType<typeof acquireDaemonOwnership>> | undefined;
		const start = acquireDaemonOwnership({
			settings,
			tokenFingerprint: "fingerprint",
			chatId: "42",
			fs: pausingFs,
			now: () => 1_000,
			pid: 4242,
			pidIncarnation,
			ownerId: "start-owner",
		}).then(result => {
			blocked = result;
			return result;
		});
		try {
			await paused.promise;
			await writeDaemonRecoveryIntent(settings);
			resume.resolve();
			await expect(start).resolves.toMatchObject({
				acquired: false,
				attached: false,
				blocked: true,
			});
			expect(blocked).toMatchObject({ acquired: false, attached: false, blocked: true });
			expect(fs.existsSync(paths.lock)).toBe(false);
			expect(fs.existsSync(paths.state)).toBe(false);
		} finally {
			resume.resolve();
		}
	});

	test("retire-only trusts a start holding the transition lock only after observing its publication", async () => {
		const agentDir = await tempAgentDir();
		const settings = settingsWithAgentDir(agentDir);
		const paths = daemonPaths(agentDir);
		await fsp.mkdir(paths.dir, { recursive: true, mode: 0o700 });
		const realFs = testTelegramFs();
		const held = await acquireTransitionLock({ fs: realFs, path: paths.steal });
		expect(held).toBeDefined();
		const stopEntered = Promise.withResolvers<void>();
		const resumeStop = Promise.withResolvers<void>();
		let retirement: Promise<void> | undefined;
		try {
			retirement = runManagedNotifyRecovery(
				{
					settings: async () => settings,
					stopDaemon: async () => {
						stopEntered.resolve();
						await resumeStop.promise;
					},
				},
				{ retireOnly: true },
			);
			await stopEntered.promise;
			// The simulated start already holds the transition lock and publishes
			// owner artifacts before releasing it.
			await fsp.writeFile(
				paths.lock,
				`${JSON.stringify({
					pid: process.pid,
					incarnation: "linux:123456",
					ownerId: "late-owner",
					acquisitionId: "late-owner",
					startedAt: 1_000,
				})}\n`,
				{ mode: 0o600 },
			);
			await fsp.writeFile(
				paths.state,
				`${JSON.stringify({
					pid: process.pid,
					incarnation: "linux:123456",
					ownerId: "late-owner",
					acquisitionId: "late-owner",
					ownershipPhase: "ready",
					tokenFingerprint: "fingerprint",
					chatId: "42",
					startedAt: 1_000,
					heartbeatAt: 1_000,
					version: 1,
					generation: DAEMON_GENERATION,
					servingEpoch: SERVING_EPOCH,
				})}\n`,
				{ mode: 0o600 },
			);
			resumeStop.resolve();
			await releaseDaemonTransitionLock({ fs: realFs, path: paths.steal, lock: held! });
			await expect(retirement).rejects.toThrow("telegram daemon ownership is still published");
		} finally {
			resumeStop.resolve();
			if (held) await releaseDaemonTransitionLock({ fs: realFs, path: paths.steal, lock: held });
			await retirement?.catch(() => undefined);
		}
	});

	test("a pending recovery intent fences Telegram ready renewal and the captured restart grant bypasses it", async () => {
		const agentDir = await tempAgentDir();
		const settings = settingsWithAgentDir(agentDir);
		const acquired = await acquireDaemonOwnership({
			settings,
			tokenFingerprint: "fingerprint",
			chatId: "42",
			now: () => 1_000,
			pid: process.pid,
			pidIncarnation,
			ownerId: "start-owner",
		});
		expect(acquired).toMatchObject({ acquired: true });
		await writeDaemonRecoveryIntent(settings);
		const renewal = {
			settings,
			ownerId: "start-owner",
			acquisitionId: "start-owner",
			pid: process.pid,
			pidIncarnation,
			tokenFingerprint: "fingerprint",
			chatId: "42",
			now: () => 1_000,
		};
		expect(await renewDaemonHeartbeat(renewal)).toBe(false);
		expect((await readDaemonState(settings))?.ownershipPhase).toBe("provisional");
		expect(await renewDaemonHeartbeat({ ...renewal, recoveryRestartAuthorized: true })).toBe(true);
		expect((await readDaemonState(settings))?.ownershipPhase).toBe("ready");
	});

	test("the recovery restart grant still allows Telegram acquisition with a pending intent", async () => {
		const agentDir = await tempAgentDir();
		const settings = settingsWithAgentDir(agentDir);
		await writeDaemonRecoveryIntent(settings);
		const previous = process.env[DAEMON_RECOVERY_RESTART_ENV];
		try {
			delete process.env[DAEMON_RECOVERY_RESTART_ENV];
			const acquired = await withDaemonRecoveryRestartAuthorization(() =>
				acquireDaemonOwnership({
					settings,
					tokenFingerprint: "fingerprint",
					chatId: "42",
					now: () => 1_000,
					pid: process.pid,
					pidIncarnation,
					ownerId: "recovery-owner",
				}),
			);
			expect(acquired).toMatchObject({ acquired: true, ownerId: "recovery-owner" });
			expect(fs.existsSync(daemonPaths(agentDir).lock)).toBe(true);
			expect((await readDaemonState(settings))?.ownershipPhase).toBe("provisional");
		} finally {
			if (previous === undefined) delete process.env[DAEMON_RECOVERY_RESTART_ENV];
			else process.env[DAEMON_RECOVERY_RESTART_ENV] = previous;
		}
	});
});
