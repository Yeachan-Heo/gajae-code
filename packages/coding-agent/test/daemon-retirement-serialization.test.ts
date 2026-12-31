import { afterEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ManagedNotifyRecoveryOptions,
	runManagedNotifyRecovery,
	writeDaemonRecoveryIntent,
} from "../src/cli/managed-notify-recovery";
import { Settings } from "../src/config/settings";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import { chatDaemonPaths, verifyChatDaemonOwnerAbsent } from "../src/sdk/bus/chat-daemon-control";
import { agentDirDigest, daemonPaths } from "../src/sdk/bus/daemon-paths";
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
	verifyTelegramDaemonOwnerAbsent,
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

		const start = acquireDaemonOwnership({
			settings,
			tokenFingerprint: "fingerprint",
			chatId: "42",
			fs: pausingFs,
			now: () => 1_000,
			pid: 4242,
			pidIncarnation,
			ownerId: "start-owner",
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
		const liveIncarnation = processIncarnation(process.pid);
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
			await Bun.write(
				paths.lock,
				`${JSON.stringify({
					pid: process.pid,
					incarnation: liveIncarnation,
					ownerId: "late-owner",
					acquisitionId: "late-owner",
					startedAt: 1_000,
				})}\n`,
				{ mode: 0o600 },
			);
			await Bun.write(
				paths.state,
				`${JSON.stringify({
					pid: process.pid,
					incarnation: liveIncarnation,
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

const SELF_INCARNATION = "linux:999999";

function livenessProbe(incarnations: Record<number, string>, livePids: readonly number[] = []) {
	const live = new Set(livePids);
	return {
		pidAlive: (pid: number) => pid === process.pid || live.has(pid),
		pidIncarnation: (pid: number) => (pid === process.pid ? SELF_INCARNATION : incarnations[pid]),
	};
}

function telegramState(pid: number, incarnation: string, overrides: Record<string, unknown> = {}) {
	return {
		pid,
		incarnation,
		ownerId: "owner-1",
		acquisitionId: "owner-1",
		ownershipPhase: "ready",
		tokenFingerprint: "fingerprint",
		chatId: "42",
		startedAt: 1_000,
		heartbeatAt: 1_000,
		version: 1,
		generation: DAEMON_GENERATION,
		servingEpoch: SERVING_EPOCH,
		...overrides,
	};
}

function telegramLock(pid: number, incarnation: string) {
	return {
		pid,
		incarnation,
		ownerId: "owner-1",
		acquisitionId: "owner-1",
		startedAt: 1_000,
	};
}

async function writeTelegramOwner(
	agentDir: string,
	files: { state?: unknown; lock?: unknown; rawState?: string; rawLock?: string },
): Promise<void> {
	const paths = daemonPaths(agentDir);
	await fsp.mkdir(paths.dir, { recursive: true, mode: 0o700 });
	if (files.rawState !== undefined) await Bun.write(paths.state, files.rawState, { mode: 0o600 });
	else if (files.state !== undefined)
		await Bun.write(paths.state, `${JSON.stringify(files.state)}\n`, { mode: 0o600 });
	if (files.rawLock !== undefined) await Bun.write(paths.lock, files.rawLock, { mode: 0o600 });
	else if (files.lock !== undefined) await Bun.write(paths.lock, `${JSON.stringify(files.lock)}\n`, { mode: 0o600 });
}

function chatState(
	kind: "discord" | "slack",
	pid: number,
	incarnation: string,
	overrides: Record<string, unknown> = {},
) {
	return {
		version: 1,
		kind,
		pid,
		ownerId: "owner-1",
		identity: "identity-1",
		incarnation,
		startedAt: 1_000,
		heartbeatAt: 1_000,
		transportHealthy: true,
		generation: 1,
		...overrides,
	};
}

function chatLock(pid: number, incarnation: string) {
	return { version: 1, pid, incarnation, createdAt: 1_000, ownerId: "owner-1" };
}

async function writeChatOwner(
	agentDir: string,
	kind: "discord" | "slack",
	files: { state?: unknown; lock?: unknown; rawState?: string; rawLock?: string },
): Promise<void> {
	const paths = chatDaemonPaths(agentDir, kind);
	await fsp.mkdir(paths.dir, { recursive: true, mode: 0o700 });
	if (files.rawState !== undefined) await Bun.write(paths.state, files.rawState, { mode: 0o600 });
	else if (files.state !== undefined)
		await Bun.write(paths.state, `${JSON.stringify(files.state)}\n`, { mode: 0o600 });
	if (files.rawLock !== undefined) await Bun.write(paths.lock, files.rawLock, { mode: 0o600 });
	else if (files.lock !== undefined) await Bun.write(paths.lock, `${JSON.stringify(files.lock)}\n`, { mode: 0o600 });
}

describe("retired daemon owner proof", () => {
	const deadPid = 3_999_991;
	const anotherDeadPid = 3_999_992;
	const livePid = 3_999_993;
	const launcherPid = 3_999_994;

	test("telegram accepts a dead owner with leftover lock and state", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeTelegramOwner(agentDir, {
			state: telegramState(deadPid, incarnation),
			lock: telegramLock(deadPid, incarnation),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [deadPid]: incarnation }),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
		expect(fs.existsSync(daemonPaths(agentDir).lock)).toBe(true);
		expect(fs.existsSync(daemonPaths(agentDir).state)).toBe(true);
	});

	test("telegram accepts a dead owner with state only", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeTelegramOwner(agentDir, { state: telegramState(deadPid, incarnation) });
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [deadPid]: incarnation }),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
	});

	test("telegram accepts a live pid with a provably different incarnation", async () => {
		const agentDir = await tempAgentDir();
		await writeTelegramOwner(agentDir, {
			state: telegramState(deadPid, `linux:${deadPid}`),
			lock: telegramLock(deadPid, `linux:${deadPid}`),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [deadPid]: `linux:${anotherDeadPid}` }, [deadPid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
	});

	test("telegram refuses a live matching owner or unreadable incarnation", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${livePid}`;
		await writeTelegramOwner(agentDir, {
			state: telegramState(livePid, incarnation),
			lock: telegramLock(livePid, incarnation),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [livePid]: incarnation }, [livePid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				pidAlive: pid => pid === process.pid || pid === livePid,
				pidIncarnation: pid => (pid === process.pid ? SELF_INCARNATION : undefined),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
	});

	test("telegram refuses malformed lock or state files", async () => {
		const malformedStateDir = await tempAgentDir();
		await writeTelegramOwner(malformedStateDir, { rawState: "{not-json" });
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(malformedStateDir),
				...livenessProbe({ [deadPid]: `linux:${deadPid}` }),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
		const malformedLockDir = await tempAgentDir();
		await writeTelegramOwner(malformedLockDir, {
			state: telegramState(deadPid, `linux:${deadPid}`),
			rawLock: "{not-json",
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(malformedLockDir),
				...livenessProbe({ [deadPid]: `linux:${deadPid}` }),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
	});

	test("telegram refuses a provisional start whose launcher is still alive", async () => {
		const agentDir = await tempAgentDir();
		const childIncarnation = `linux:${deadPid}`;
		await writeTelegramOwner(agentDir, {
			state: telegramState(deadPid, childIncarnation, {
				ownershipPhase: "provisional",
				launcherPid,
			}),
			lock: telegramLock(deadPid, childIncarnation),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [deadPid]: childIncarnation }, [launcherPid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
	});

	test.each([
		"ready",
		"provisional",
	] as const)("telegram accepts a reused %s owner pid that is also its launcher", async phase => {
		const agentDir = await tempAgentDir();
		const recorded = `linux:${livePid}`;
		await writeTelegramOwner(agentDir, {
			state: telegramState(livePid, recorded, { ownershipPhase: phase, launcherPid: livePid }),
			lock: telegramLock(livePid, recorded),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [livePid]: `linux:${anotherDeadPid}` }, [livePid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
	});

	test("telegram accepts a dead ready owner while its launcher session is still open", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeTelegramOwner(agentDir, {
			state: telegramState(deadPid, incarnation, { launcherPid }),
			lock: telegramLock(deadPid, incarnation),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe({ [deadPid]: incarnation }, [launcherPid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
	});

	describe("telegram owner markers beside a cleanly stopped daemon", () => {
		async function stoppedDaemonWithMarkers(
			markers: readonly { pid: number; raw?: string }[],
			withState = true,
		): Promise<string> {
			const agentDir = await tempAgentDir();
			if (withState)
				await writeTelegramOwner(agentDir, {
					state: telegramState(deadPid, `linux:${deadPid}`, { stoppedAt: 2_000 }),
				});
			for (const [index, { pid, raw }] of markers.entries()) {
				const acquisitionId = `older-${index}`;
				await Bun.write(
					path.join(daemonPaths(agentDir).ownerRegistry, `${acquisitionId}.json`),
					raw ??
						JSON.stringify({
							version: 1,
							agentDir,
							agentDirDigest: agentDirDigest(agentDir),
							ownerId: acquisitionId,
							acquisitionId,
							pid,
							incarnation: `linux:${pid}`,
							createdAt: 1_000,
							startedAt: 1_000,
						}),
				);
			}
			return agentDir;
		}

		function ownerAbsent(agentDir: string, incarnations: Record<number, string>, livePids: readonly number[] = []) {
			return verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(agentDir),
				...livenessProbe(incarnations, livePids),
				retries: 0,
				retryDelayMs: 0,
			});
		}

		test("refuses a live older owner", async () => {
			const agentDir = await stoppedDaemonWithMarkers([{ pid: livePid }]);
			expect(await ownerAbsent(agentDir, { [livePid]: `linux:${livePid}` }, [livePid])).toBe(false);
		});

		test("refuses a live older owner without canonical state", async () => {
			const agentDir = await stoppedDaemonWithMarkers([{ pid: livePid }], false);
			expect(await ownerAbsent(agentDir, { [livePid]: `linux:${livePid}` }, [livePid])).toBe(false);
		});

		test("refuses a live marker whose incarnation cannot be read", async () => {
			const agentDir = await stoppedDaemonWithMarkers([{ pid: livePid }]);
			expect(await ownerAbsent(agentDir, {}, [livePid])).toBe(false);
		});

		test("refuses a malformed marker", async () => {
			const agentDir = await stoppedDaemonWithMarkers([{ pid: deadPid, raw: "{not-json" }]);
			expect(await ownerAbsent(agentDir, {})).toBe(false);
		});

		test("refuses a registry that cannot be listed", async () => {
			const agentDir = await stoppedDaemonWithMarkers([]);
			await Bun.write(daemonPaths(agentDir).ownerRegistry, "not a directory");
			expect(await ownerAbsent(agentDir, {})).toBe(false);
		});

		test("finds one live owner among more markers than the orphan sweep inspects", async () => {
			const markers = Array.from({ length: 80 }, () => ({ pid: deadPid }));
			const dead = await stoppedDaemonWithMarkers(markers);
			expect(await ownerAbsent(dead, {})).toBe(true);
			const withLive = await stoppedDaemonWithMarkers([...markers, { pid: livePid }]);
			expect(await ownerAbsent(withLive, { [livePid]: `linux:${livePid}` }, [livePid])).toBe(false);
		});

		test("accepts dead and reused-PID markers", async () => {
			const agentDir = await stoppedDaemonWithMarkers([{ pid: deadPid }, { pid: livePid }]);
			expect(await ownerAbsent(agentDir, { [livePid]: `linux:${anotherDeadPid}` }, [livePid])).toBe(true);
		});
	});

	test("telegram accepts disagreeing dead owners but refuses when one is live", async () => {
		const deadDir = await tempAgentDir();
		await writeTelegramOwner(deadDir, {
			state: telegramState(deadPid, `linux:${deadPid}`),
			lock: telegramLock(anotherDeadPid, `linux:${anotherDeadPid}`),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(deadDir),
				...livenessProbe({ [deadPid]: `linux:${deadPid}`, [anotherDeadPid]: `linux:${anotherDeadPid}` }),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(true);
		const liveDir = await tempAgentDir();
		const liveIncarnation = `linux:${livePid}`;
		await writeTelegramOwner(liveDir, {
			state: telegramState(deadPid, `linux:${deadPid}`),
			lock: telegramLock(livePid, liveIncarnation),
		});
		expect(
			await verifyTelegramDaemonOwnerAbsent({
				settings: settingsWithAgentDir(liveDir),
				...livenessProbe({ [deadPid]: `linux:${deadPid}`, [livePid]: liveIncarnation }, [livePid]),
				retries: 0,
				retryDelayMs: 0,
			}),
		).toBe(false);
	});

	test("chat accepts a dead owner with leftover lock and state", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeChatOwner(agentDir, "discord", {
			state: chatState("discord", deadPid, incarnation),
			lock: chatLock(deadPid, incarnation),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: incarnation }),
			}),
		).toBe(true);
		expect(fs.existsSync(chatDaemonPaths(agentDir, "discord").lock)).toBe(true);
		expect(fs.existsSync(chatDaemonPaths(agentDir, "discord").state)).toBe(true);
	});

	test("chat accepts a dead owner with state only", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeChatOwner(agentDir, "discord", { state: chatState("discord", deadPid, incarnation) });
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: incarnation }),
			}),
		).toBe(true);
	});

	test("chat accepts a live pid with a provably different incarnation", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${deadPid}`;
		await writeChatOwner(agentDir, "discord", {
			state: chatState("discord", deadPid, incarnation),
			lock: chatLock(deadPid, incarnation),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${anotherDeadPid}` }, [deadPid]),
			}),
		).toBe(true);
	});

	test("chat refuses a live matching owner, unreadable incarnation, or live lock", async () => {
		const agentDir = await tempAgentDir();
		const incarnation = `linux:${livePid}`;
		await writeChatOwner(agentDir, "discord", {
			state: chatState("discord", livePid, incarnation),
			lock: chatLock(livePid, incarnation),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir,
				kind: "discord",
				...livenessProbe({ [livePid]: incarnation }, [livePid]),
			}),
		).toBe(false);
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir,
				kind: "discord",
				pidAlive: pid => pid === livePid,
				pidIncarnation: () => undefined,
			}),
		).toBe(false);
		const liveLockDir = await tempAgentDir();
		await writeChatOwner(liveLockDir, "discord", {
			state: chatState("discord", deadPid, `linux:${deadPid}`),
			lock: chatLock(livePid, incarnation),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir: liveLockDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${deadPid}`, [livePid]: incarnation }, [livePid]),
			}),
		).toBe(false);
	});

	test("chat refuses malformed lock or state files", async () => {
		const malformedStateDir = await tempAgentDir();
		await writeChatOwner(malformedStateDir, "discord", { rawState: "{not-json" });
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir: malformedStateDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${deadPid}` }),
			}),
		).toBe(false);
		const malformedLockDir = await tempAgentDir();
		await writeChatOwner(malformedLockDir, "discord", {
			state: chatState("discord", deadPid, `linux:${deadPid}`),
			rawLock: "{not-json",
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir: malformedLockDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${deadPid}` }),
			}),
		).toBe(false);
	});

	test("chat accepts disagreeing dead owners but refuses when one is live", async () => {
		const deadDir = await tempAgentDir();
		await writeChatOwner(deadDir, "discord", {
			state: chatState("discord", deadPid, `linux:${deadPid}`),
			lock: chatLock(anotherDeadPid, `linux:${anotherDeadPid}`),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir: deadDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${deadPid}`, [anotherDeadPid]: `linux:${anotherDeadPid}` }),
			}),
		).toBe(true);
		const liveDir = await tempAgentDir();
		const liveIncarnation = `linux:${livePid}`;
		await writeChatOwner(liveDir, "discord", {
			state: chatState("discord", deadPid, `linux:${deadPid}`),
			lock: chatLock(livePid, liveIncarnation),
		});
		expect(
			await verifyChatDaemonOwnerAbsent({
				agentDir: liveDir,
				kind: "discord",
				...livenessProbe({ [deadPid]: `linux:${deadPid}`, [livePid]: liveIncarnation }, [livePid]),
			}),
		).toBe(false);
	});
});

describe("config root that older versions resolved outside the home directory", () => {
	async function runRecovery(env: Record<string, string>, options: ManagedNotifyRecoveryOptions) {
		const root = await tempAgentDir();
		const home = path.join(root, "home", "user");
		await fsp.mkdir(home, { recursive: true });
		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
		for (const key of ["GJC_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "GJC_CONFIG_DIR", "PI_CONFIG_DIR"])
			delete childEnv[key];
		const source = path.resolve(import.meta.dir, "../src/cli/managed-notify-recovery.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { runManagedNotifyRecovery } from ${JSON.stringify(source)};
				try {
					await runManagedNotifyRecovery({ stopDaemon: async () => {} }, ${JSON.stringify(options)});
					process.stdout.write("RETIRED");
				} catch (error) { process.stdout.write(error.message); }
				process.exit(0);`,
			],
			{ cwd: root, env: { ...childEnv, ...env }, stdout: "pipe", stderr: "pipe" },
		);
		const output = await new Response(child.stdout).text();
		await child.exited;
		return { root, output };
	}

	test.each([
		{ retireOnly: true },
		{ persistIntentOnly: true },
	])("refuses %p and names the old agent directory", async options => {
		const { root, output } = await runRecovery({ GJC_CONFIG_DIR: "/../cfg" }, options);
		expect(output).toContain(`Set GJC_CODING_AGENT_DIR to ${path.join(root, "home", "cfg", "agent")} `);
		expect(output).not.toContain("RETIRED");
	}, 30_000);

	async function startCli(root: string, env: Record<string, string>): Promise<string> {
		const home = path.join(root, "home", "user");
		await fsp.mkdir(home, { recursive: true });
		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
		for (const key of ["GJC_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "GJC_CONFIG_DIR", "PI_CONFIG_DIR"])
			delete childEnv[key];
		const child = Bun.spawn(
			[
				process.execPath,
				path.resolve(import.meta.dir, "../src/cli.ts"),
				"-p",
				"--model",
				"no-such-provider/no-such-model",
				"hi",
			],
			{ cwd: home, env: { ...childEnv, ...env }, stdin: "ignore", stdout: "ignore", stderr: "pipe" },
		);
		const stderr = await new Response(child.stderr).text();
		await child.exited;
		return stderr;
	}

	test("startup names the old agent directory only while an update is unfinished there", async () => {
		const root = await tempAgentDir();
		const oldAgentDir = path.join(root, "home", "cfg", "agent");
		const guidance = `Set GJC_CODING_AGENT_DIR to ${oldAgentDir} `;
		expect(await startCli(root, { GJC_CONFIG_DIR: "/../cfg" })).not.toContain(guidance);

		const intentPath = daemonPaths(oldAgentDir).recoveryIntent;
		await Bun.write(intentPath, "{}");
		expect(await startCli(root, { GJC_CONFIG_DIR: "/../cfg" })).toContain(guidance);
		expect(await Bun.file(intentPath).exists()).toBe(true);
	}, 90_000);

	test("retires normally once the old agent directory is selected explicitly", async () => {
		const agentDir = path.join(await tempAgentDir(), "cfg", "agent");
		const { output } = await runRecovery(
			{ GJC_CONFIG_DIR: "/../cfg", GJC_CODING_AGENT_DIR: agentDir },
			{ retireOnly: true },
		);
		expect(output).toContain("RETIRED");
		expect(fs.existsSync(daemonPaths(agentDir).recoveryIntent)).toBe(true);
	}, 30_000);

	test("retires normally for a rooted name that stays under the home directory", async () => {
		const { output } = await runRecovery({ GJC_CONFIG_DIR: "/etc/gjc" }, { retireOnly: true });
		expect(output).toContain("RETIRED");
	}, 30_000);
});
