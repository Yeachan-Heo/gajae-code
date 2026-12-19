import { describe, expect, test, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import {
	type NotifyCommandArgs,
	type NotifyCommandDeps,
	parseNotifyArgs,
	printNotifyHelp,
	promptForToken,
	runNotifyCliCommand,
	runNotifyCommand as runNotifyCommandImpl,
} from "../src/cli/notify-cli";
import type { CasReceipt } from "../src/config/atomic-yaml-patch";
import { Settings, type SettingsAtomicPatch } from "../src/config/settings";
import { getNotificationConfig, maskToken, tokenFingerprint } from "../src/sdk/bus/config";
import { createTelegramActivationMarker, telegramActivationIdentity } from "../src/sdk/bus/notification-orchestration";
import { daemonPaths } from "../src/sdk/bus/telegram-daemon";
import {
	createLightweightDaemonSettings,
	loadLightweightDaemonSettings,
	ownerPidFromOwnerId,
	runDaemonInternal,
} from "../src/sdk/bus/telegram-daemon-cli";
import { runTelegramSetup, type TelegramSetupPreflight } from "../src/sdk/bus/telegram-setup";

type FakeCall = { method: string; body: Record<string, unknown> };

function makeFetch(results: Record<string, unknown[]>): { fetchImpl: typeof fetch; calls: FakeCall[] } {
	const calls: FakeCall[] = [];
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		const text = String(url);
		const method = text.slice(text.lastIndexOf("/") + 1);
		const body = init?.body ? JSON.parse(String(init.body)) : {};
		calls.push({ method, body });
		const queue = results[method] ?? [];
		const payload =
			queue.length > 0
				? queue.shift()
				: method === "getChat"
					? { ok: true, result: { id: body.chat_id, type: "private" } }
					: { ok: true, result: [] };
		return new Response(JSON.stringify(payload), {
			status: (payload as { ok?: boolean }).ok === false ? 400 : 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	return { fetchImpl, calls };
}
let captureOutputQueue: Promise<void> = Promise.resolve();
async function captureOutput(run: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
	const previous = captureOutputQueue;
	let release!: () => void;
	captureOutputQueue = new Promise<void>(resolve => {
		release = resolve;
	});
	await previous;
	const originalStdout = process.stdout.write.bind(process.stdout);
	const originalStderr = process.stderr.write.bind(process.stderr);
	let stdout = "";
	let stderr = "";
	process.stdout.write = ((chunk: string | Uint8Array): boolean => {
		stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stderr.write;
	try {
		await run();
	} finally {
		process.stdout.write = originalStdout;
		process.stderr.write = originalStderr;
		release();
	}
	return { stdout, stderr };
}

const token = "1234:super-secret-token";
const NO_DAEMON_PREFLIGHT = {} as const satisfies TelegramSetupPreflight;
let isolatedSettingsCounter = 0;

function runNotifyCommand(cmd: NotifyCommandArgs, deps: NotifyCommandDeps = {}): Promise<void> {
	return runNotifyCommandImpl(cmd, deps);
}

/** Explicit daemon boundary for setup tests that do not exercise activation. */
function runTelegramSetupWithAttachedDaemon(cmd: NotifyCommandArgs, deps: NotifyCommandDeps): Promise<void> {
	return runNotifyCommand(cmd, { ...deps, ensureTelegramDaemon: async () => "attached" });
}

function setupSettings(globalSettings: Record<string, unknown> = {}): Settings {
	const settings = Settings.isolated(globalSettings as never);
	const agentDir = path.join(os.tmpdir(), `gjc-notify-setup-test-${process.pid}-${isolatedSettingsCounter++}`);
	Object.defineProperty(settings, "getAgentDir", {
		configurable: true,
		value: () => agentDir,
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (patches: readonly SettingsAtomicPatch[]): Promise<CasReceipt> => {
			await Settings.prototype.commitAtomicBatch.call(settings, patches);
			return {
				revisions: [],
				restore: async () => ({ status: "discarded" }),
				discard() {},
			};
		},
	});
	return settings;
}

class FakeTokenInput extends EventEmitter {
	isTTY = true;
	isRaw = false;
	resumeCalls = 0;
	pauseCalls = 0;

	setRawMode(mode: boolean): this {
		this.isRaw = mode;
		return this;
	}

	resume(): this {
		this.resumeCalls++;
		return this;
	}
	pause(): this {
		this.pauseCalls++;
		return this;
	}
}

class FakeTokenOutput {
	text = "";

	write(chunk: string | Uint8Array): boolean {
		this.text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}
}

describe("notify setup cli", () => {
	test("parseNotifyArgs recognizes notify subcommands", () => {
		expect(parseNotifyArgs(["shell"])).toBeUndefined();
		expect(parseNotifyArgs(["notify", "setup"])).toEqual({
			action: "setup",
			rawArgs: [],
			token: undefined,
			chatId: undefined,
			redact: false,
		});
		expect(parseNotifyArgs(["notify", "daemon-internal", "--smoke"])).toEqual({
			action: "daemon-internal",
			smoke: true,
			rawArgs: ["--smoke"],
		});
	});
	test("parses the explicit dead-owner recovery escape hatch", () => {
		expect(parseNotifyArgs(["notify", "recovery", "--force-daemon-lock"])).toEqual({
			action: "recovery",
			rawArgs: ["--force-daemon-lock"],
			forceDaemonLock: true,
		});
	});

	test("interactive token prompt disables echo and does not write raw token", async () => {
		const input = new FakeTokenInput();
		const output = new FakeTokenOutput();

		const prompt = promptForToken(input as unknown as NodeJS.ReadStream, output);
		expect(input.isRaw).toBe(true);
		input.emit("data", Buffer.from(token));
		input.emit("data", Buffer.from("\n"));

		await expect(prompt).resolves.toBe(token);
		expect(input.isRaw).toBe(false);
		expect(input.resumeCalls).toBe(1);
		expect(input.pauseCalls).toBe(1);
		expect(output.text).toContain("Telegram BotFather token: ");
		expect(output.text).not.toContain(token);
	});

	test("interactive token prompt pauses input when cancelled", async () => {
		const input = new FakeTokenInput();
		const output = new FakeTokenOutput();

		const prompt = promptForToken(input as unknown as NodeJS.ReadStream, output);
		input.emit("data", Buffer.from("\u0003"));

		await expect(prompt).rejects.toThrow("Telegram bot token prompt cancelled.");
		expect(input.isRaw).toBe(false);
		expect(input.resumeCalls).toBe(1);
		expect(input.pauseCalls).toBe(1);
		expect(output.text).toContain("Telegram BotFather token: ");
	});

	test("getMe ok plus private message writes settings and reads via config helper", async () => {
		const settings = setupSettings();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: { id: 1, username: "bot" } }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: true, result: [{ update_id: 10, message: { chat: { id: 987654321, type: "private" } } }] },
			],
		});

		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					apiBase: "https://fake.invalid",
					settings,
					setupToken: token,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);

		const cfg = getNotificationConfig(settings);
		expect(cfg.enabled).toBe(true);
		expect(cfg.botToken).toBe(token);
		expect(cfg.chatId).toBe("987654321");
		expect(stdout).toContain(maskToken(token));
		expect(stdout).not.toContain(token);
	});

	test("group supergroup and channel updates are rejected without writing settings", async () => {
		for (const type of ["group", "supergroup", "channel"]) {
			const settings = Settings.isolated();
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: { id: 1 } }],
				getUpdates: [
					{ ok: true, result: [] },
					{ ok: true, result: [{ update_id: 1, message: { chat: { id: -100, type } } }] },
				],
			});

			await expect(
				captureOutput(() =>
					runTelegramSetupWithAttachedDaemon(
						{ action: "setup", rawArgs: [] },
						{
							fetchImpl,
							settings,
							setupToken: token,
							pollTimeoutMs: 5,
							pollIntervalMs: 0,
							setupPreflight: NO_DAEMON_PREFLIGHT,
						},
					),
				),
			).rejects.toThrow(`Pairing rejected ${type} chat`);
			expect(getNotificationConfig(settings).enabled).toBe(false);
			expect(getNotificationConfig(settings).botToken).toBeUndefined();
			expect(getNotificationConfig(settings).chatId).toBeUndefined();
		}
	});

	test("stale pre-existing updates are skipped by advancing offset", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: { id: 1 } }],
			getUpdates: [
				{ ok: true, result: [{ update_id: 41, message: { chat: { id: 111, type: "private" } } }] },
				{ ok: true, result: [{ update_id: 42, message: { chat: { id: 222, type: "private" } } }] },
			],
		});

		await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);

		expect(getNotificationConfig(settings).chatId).toBe("222");
		expect(calls.filter(call => call.method === "getUpdates")[1]?.body.offset).toBe(42);
	});

	test("CLI setup shares the live same-token no-poll orchestration path", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: { id: 1, username: "bot", has_topics_enabled: true } }],
			getChat: [{ ok: true, result: { id: 777, type: "private" } }],
		});

		await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: false,
					setupPreflight: {
						storedChatId: "777",
						daemon: { live: true, tokenFingerprint: tokenFingerprint(token), chatId: "777" },
					},
				},
			),
		);

		expect(getNotificationConfig(settings)).toMatchObject({ enabled: true, botToken: token, chatId: "777" });
		expect(calls.filter(call => call.method === "getChat")).toHaveLength(1);
		expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
	});

	test("CLI setup does not commit after a Telegram 409 polling conflict", async () => {
		const settings = setupSettings();
		let commitCalls = 0;
		Object.defineProperty(settings, "commitAtomicBatch", {
			value: async (): Promise<CasReceipt> => {
				commitCalls++;
				return {
					revisions: [],
					restore: async () => ({ status: "discarded" }),
					discard() {},
				};
			},
		});
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: { id: 1, has_topics_enabled: true } }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" },
			],
		});

		await expect(
			captureOutput(() =>
				runTelegramSetupWithAttachedDaemon(
					{ action: "setup", rawArgs: [] },
					{
						fetchImpl,
						settings,
						setupToken: token,
						setupInteractive: false,
						setupPreflight: NO_DAEMON_PREFLIGHT,
						pollTimeoutMs: 50,
						pollIntervalMs: 0,
					},
				),
			),
		).rejects.toThrow("Telegram setup stopped because another poller owns this bot");

		expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(2);
		expect(commitCalls).toBe(0);
		expect(getNotificationConfig(settings)).toMatchObject({ enabled: false, botToken: undefined, chatId: undefined });
	});

	test("setup times out deterministically when no private DM arrives", async () => {
		const settings = Settings.isolated();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: { id: 1 } }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: true, result: [] },
				{ ok: true, result: [] },
			],
		});

		await expect(
			captureOutput(() =>
				runTelegramSetupWithAttachedDaemon(
					{ action: "setup", rawArgs: [] },
					{
						fetchImpl,
						settings,
						setupToken: token,
						pollTimeoutMs: 1,
						pollIntervalMs: 0,
						setupPreflight: NO_DAEMON_PREFLIGHT,
					},
				),
			),
		).rejects.toThrow("Timed out waiting for a private Telegram message");
		expect(getNotificationConfig(settings).enabled).toBe(false);
	});
	test("cli setup reports pairing timeout without uncaught stack", async () => {
		const settings = Settings.isolated();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: { id: 1 } }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: true, result: [] },
			],
		});
		let exitCode: number | undefined;

		const { stderr } = await captureOutput(() =>
			runNotifyCliCommand(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					pollTimeoutMs: 1,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
					setExitCode: code => {
						exitCode = code;
					},
				},
			),
		);

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Error: Timed out waiting for a private Telegram message");
		expect(stderr).not.toContain("[Uncaught Exception]");
		expect(stderr).not.toContain("at waitForPrivateChat");
		expect(getNotificationConfig(settings).enabled).toBe(false);
	});

	test("cli setup reports token prompt cancellation cleanly", async () => {
		const settings = Settings.isolated();
		let exitCode: number | undefined;

		const { stderr } = await captureOutput(() =>
			runNotifyCliCommand(
				{ action: "setup", rawArgs: [] },
				{
					settings,
					tokenPrompt: async () => {
						throw new Error("Telegram bot token prompt cancelled.");
					},
					setExitCode: code => {
						exitCode = code;
					},
				},
			),
		);

		expect(exitCode).toBe(130);
		expect(stderr).toBe("Notify setup cancelled.\n");
		expect(stderr).not.toContain("[Uncaught Exception]");
		expect(stderr).not.toContain("Telegram bot token prompt cancelled.");
		expect(getNotificationConfig(settings).enabled).toBe(false);
	});

	test("status prints masked token and never raw token", async () => {
		const settings = Settings.isolated({
			"notifications.enabled": true,
			"notifications.telegram.botToken": token,
			"notifications.telegram.chatId": "12345",
			"notifications.redact": true,
		});
		const { stdout } = await captureOutput(() => runNotifyCommand({ action: "status", rawArgs: [] }, { settings }));
		expect(stdout).toContain("enabled: true");
		expect(stdout).toContain(maskToken(token));
		expect(stdout).toContain("telegram.destination: 12345");
		expect(stdout).toContain("redact: true");
		expect(stdout).not.toContain(token);
	});

	describe("Telegram setup activation boundary", () => {
		const setupCommand: NotifyCommandArgs = { action: "setup", rawArgs: [] };

		test("ready activation uses the injected daemon boundary exactly once", async () => {
			const settings = setupSettings();
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: userOn }],
				getChat: [{ ok: true, result: { id: 999, type: "private" } }],
			});
			const ensureTelegramDaemon = vi.fn(async () => "attached" as const);

			await captureOutput(() =>
				runNotifyCommand(setupCommand, {
					settings,
					fetchImpl,
					setupToken: token,
					setupChatId: "999",
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
					ensureTelegramDaemon,
				}),
			);

			expect(ensureTelegramDaemon).toHaveBeenCalledTimes(1);
			expect(getNotificationConfig(settings)).toMatchObject({ enabled: true, botToken: token, chatId: "999" });
		});

		test("notify-cli setup leaves pre-existing root registrations untouched", async () => {
			const settings = setupSettings();
			const roots = daemonPaths(settings.getAgentDir()).roots;
			const existing = {
				version: 1,
				roots: ["/existing/.gjc/state"],
				managedRoots: ["/existing/.gjc/state"],
				sessions: { existing: "/existing/.gjc/state" },
			};
			fs.mkdirSync(path.dirname(roots), { recursive: true });
			fs.writeFileSync(roots, JSON.stringify(existing));
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: userOn }],
				getChat: [{ ok: true, result: { id: 999, type: "private" } }],
			});

			await captureOutput(() =>
				runNotifyCommand(setupCommand, {
					settings,
					fetchImpl,
					setupToken: token,
					setupChatId: "999",
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
					ensureTelegramDaemon: async () => "attached",
				}),
			);

			expect(JSON.parse(fs.readFileSync(roots, "utf8"))).toEqual(existing);
		});

		test("blocked identity restores the previous configuration through the injected daemon boundary", async () => {
			const settings = setupSettings({
				"notifications.enabled": true,
				"notifications.telegram.botToken": "previous-token",
				"notifications.telegram.chatId": "previous-chat",
			});
			let commits = 0;
			Object.defineProperty(settings, "commitAtomicBatch", {
				value: async (patches: readonly SettingsAtomicPatch[]): Promise<CasReceipt> => {
					await Settings.prototype.commitAtomicBatch.call(settings, patches);
					const commit = ++commits;
					return {
						revisions: [],
						restore: async () => {
							if (commit === 1) {
								settings.set("notifications.enabled", true);
								settings.set("notifications.telegram.botToken", "previous-token");
								settings.set("notifications.telegram.chatId", "previous-chat");
							} else settings.unset("notifications.telegram.activation");
							return {
								status: "restored",
								receipt: { revisions: [], restore: async () => ({ status: "discarded" }), discard() {} },
							};
						},
						discard() {},
					};
				},
			});
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: userOn }],
				getChat: [{ ok: true, result: { id: 999, type: "private" } }],
			});
			const ensureTelegramDaemon = vi.fn(async () =>
				ensureTelegramDaemon.mock.calls.length === 1 ? "blocked_identity" : "attached",
			);

			await expect(
				captureOutput(() =>
					runNotifyCommand(setupCommand, {
						settings,
						fetchImpl,
						setupToken: token,
						setupChatId: "999",
						setupInteractive: false,
						setupPreflight: NO_DAEMON_PREFLIGHT,
						ensureTelegramDaemon,
					}),
				),
			).rejects.toThrow("previous settings were restored");
			expect(ensureTelegramDaemon).toHaveBeenCalledTimes(2);
			expect(getNotificationConfig(settings)).toMatchObject({
				enabled: true,
				botToken: "previous-token",
				chatId: "previous-chat",
			});
		});

		test("daemon activation failure rejects rather than reporting setup success", async () => {
			const settings = setupSettings();
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: userOn }],
				getChat: [{ ok: true, result: { id: 999, type: "private" } }],
			});
			const ensureTelegramDaemon = vi.fn(async () => {
				throw new Error("daemon readiness failed");
			});

			await expect(
				captureOutput(() =>
					runNotifyCommand(setupCommand, {
						settings,
						fetchImpl,
						setupToken: token,
						setupChatId: "999",
						setupInteractive: false,
						setupPreflight: NO_DAEMON_PREFLIGHT,
						ensureTelegramDaemon,
					}),
				),
			).rejects.toThrow("settings were saved, but activation or recovery failed");
			expect(ensureTelegramDaemon).toHaveBeenCalledTimes(1);
		});

		test("blocked identity concurrent restore conflict refuses success", async () => {
			const settings = setupSettings();
			let commits = 0;
			Object.defineProperty(settings, "commitAtomicBatch", {
				value: async (patches: readonly SettingsAtomicPatch[]): Promise<CasReceipt> => {
					await Settings.prototype.commitAtomicBatch.call(settings, patches);
					const commit = ++commits;
					return {
						revisions: [],
						restore: async () =>
							commit === 1
								? { status: "conflict", paths: ["notifications.telegram"] }
								: {
										status: "restored",
										receipt: { revisions: [], restore: async () => ({ status: "discarded" }), discard() {} },
									},
						discard() {},
					};
				},
			});
			const { fetchImpl } = makeFetch({
				getMe: [{ ok: true, result: userOn }],
				getChat: [{ ok: true, result: { id: 999, type: "private" } }],
			});
			const ensureTelegramDaemon = vi.fn(async () => "blocked_identity" as const);

			await expect(
				captureOutput(() =>
					runNotifyCommand(setupCommand, {
						settings,
						fetchImpl,
						setupToken: token,
						setupChatId: "999",
						setupInteractive: false,
						setupPreflight: NO_DAEMON_PREFLIGHT,
						ensureTelegramDaemon,
					}),
				),
			).rejects.toThrow("settings changed concurrently");
			expect(ensureTelegramDaemon).toHaveBeenCalledTimes(1);
		});
	});
});

test("non-interactive setup with --token and --chat-id verifies private chat without polling", async () => {
	const staleIdentity = telegramActivationIdentity("123:abc", "999");
	const staleMarker = createTelegramActivationMarker({
		botToken: "123:abc",
		chatId: "999",
		state: "inactive",
		reason: "saved_inactive",
		now: new Date("2026-07-12T00:00:00.000Z"),
	});
	const otherMarker = createTelegramActivationMarker({
		botToken: "other-token",
		chatId: "other-chat",
		state: "blocked",
		reason: "identity_mismatch",
		now: new Date("2026-07-12T00:00:00.000Z"),
	});
	const settings = setupSettings({
		"notifications.telegram.activation": {
			[staleIdentity]: staleMarker,
			[otherMarker.identity]: otherMarker,
		},
	});
	let getUpdatesCalls = 0;
	let getChatCalls = 0;
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		const u = String(url);
		const body = init?.body ? (JSON.parse(String(init.body)) as { chat_id?: string | number }) : {};
		if (u.includes("/getMe"))
			return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true } }), {
				headers: { "content-type": "application/json" },
			});
		if (u.includes("/getChat")) {
			getChatCalls++;
			return new Response(JSON.stringify({ ok: true, result: { id: body.chat_id, type: "private" } }), {
				headers: { "content-type": "application/json" },
			});
		}
		if (u.includes("/getUpdates")) {
			getUpdatesCalls++;
			return new Response(JSON.stringify({ ok: true, result: [] }), {
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ ok: true, result: {} }), {
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	const cmd = parseNotifyArgs(["notify", "setup", "--token", "123:abc", "--chat-id", "999", "--redact"]);
	expect(cmd).toBeTruthy();
	await captureOutput(() =>
		runTelegramSetupWithAttachedDaemon(cmd!, {
			settings,
			fetchImpl,
			apiBase: "https://api.telegram.org",
			setupPreflight: NO_DAEMON_PREFLIGHT,
		}),
	);
	const cfg = getNotificationConfig(settings);
	expect(cfg.enabled).toBe(true);
	expect(cfg.chatId).toBe("999");
	expect(cfg.redact).toBe(true);
	expect(cfg.botToken).toBe("123:abc");
	expect(settings.get("notifications.telegram.activation")).toEqual({ [otherMarker.identity]: otherMarker });
	expect(getChatCalls).toBe(1);
	expect(getUpdatesCalls).toBe(0);
});

test("non-interactive setup rejects non-private chat ids without writing config", async () => {
	for (const type of ["group", "supergroup", "channel"]) {
		const settings = Settings.isolated({});
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: { id: 1, is_bot: true, has_topics_enabled: true } }],
			getChat: [{ ok: true, result: { id: -100, type } }],
		});
		const cmd = parseNotifyArgs(["notify", "setup", "--token", "123:abc", "--chat-id", "-100"]);

		await expect(
			captureOutput(() =>
				runTelegramSetupWithAttachedDaemon(cmd!, {
					settings,
					fetchImpl,
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				}),
			),
		).rejects.toThrow(`Provided chat id -100 is a ${type} chat`);

		expect(getNotificationConfig(settings).enabled).toBe(false);
		expect(getNotificationConfig(settings).botToken).toBeUndefined();
		expect(getNotificationConfig(settings).chatId).toBeUndefined();
		expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
	}
});

test("injected setup preflight overrides ambient foreign daemon state", async () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-notify-setup-preflight-"));
	const foreignTokenFingerprint = "deadbeef-foreign";
	try {
		fs.mkdirSync(path.join(agentDir, "notifications"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "notifications", "telegram-daemon.state.json"),
			JSON.stringify({ pid: 4242, tokenFingerprint: foreignTokenFingerprint }),
		);
		const settings = setupSettings();
		Object.defineProperty(settings, "getAgentDir", { configurable: true, value: () => agentDir });
		const allowed = makeFetch({
			getMe: [{ ok: true, result: { id: 1 } }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: true, result: [{ update_id: 1, message: { chat: { id: 123, type: "private" } } }] },
			],
		});
		let ambientPidAliveCalls = 0;

		await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					settings,
					fetchImpl: allowed.fetchImpl,
					setupToken: token,
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
					setupPidAlive: () => {
						ambientPidAliveCalls++;
						return true;
					},
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
				},
			),
		);
		const allowedConfig = getNotificationConfig(settings);
		expect(ambientPidAliveCalls).toBe(0);
		expect(allowedConfig.chatId).toBe("123");
		expect(allowed.calls.filter(call => call.method === "getUpdates")).toHaveLength(2);

		const foreignSettings = setupSettings();
		const blocked = makeFetch({ getMe: [{ ok: true, result: { id: 1 } }] });
		await expect(
			captureOutput(() =>
				runTelegramSetupWithAttachedDaemon(
					{ action: "setup", rawArgs: [] },
					{
						settings: foreignSettings,
						fetchImpl: blocked.fetchImpl,
						setupToken: token,
						setupInteractive: false,
						setupPreflight: {
							daemon: { live: true, tokenFingerprint: foreignTokenFingerprint, chatId: "999" },
						},
					},
				),
			),
		).rejects.toThrow("Telegram setup cancelled: a live daemon has a foreign identity.");
		expect(getNotificationConfig(foreignSettings).enabled).toBe(false);
		expect(blocked.calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
	} finally {
		fs.rmSync(agentDir, { force: true, recursive: true });
	}
});

test("ambient setup preflight accepts only matching canonical daemon provenance", async () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-notify-setup-incarnation-"));
	const statePath = path.join(agentDir, "notifications", "telegram-daemon.state.json");
	const daemonSecret = "foreign-daemon-secret";
	const cases: Array<{
		persistedIncarnation: string;
		currentIncarnation: string | undefined;
		blocks: boolean;
	}> = [
		{ persistedIncarnation: "linux:4242", currentIncarnation: "linux:4242", blocks: true },
		{ persistedIncarnation: "linux:4242", currentIncarnation: "linux:9999", blocks: false },
		{ persistedIncarnation: "linux:4242", currentIncarnation: undefined, blocks: false },
		{ persistedIncarnation: "stable", currentIncarnation: "linux:4242", blocks: false },
	];
	try {
		fs.mkdirSync(path.dirname(statePath), { recursive: true });
		for (const fixture of cases) {
			fs.writeFileSync(
				statePath,
				JSON.stringify({
					pid: 4242,
					incarnation: fixture.persistedIncarnation,
					tokenFingerprint: daemonSecret,
					chatId: "999",
				}),
			);
			const settings = setupSettings();
			Object.defineProperty(settings, "getAgentDir", { configurable: true, value: () => agentDir });
			const daemonCalls = makeFetch({
				getMe: [{ ok: true, result: { id: 1 } }],
				getUpdates: [
					{ ok: true, result: [] },
					{ ok: true, result: [{ update_id: 1, message: { chat: { id: 123, type: "private" } } }] },
				],
			});
			const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
				const response = await daemonCalls.fetchImpl(url, init);
				if (daemonCalls.calls.filter(call => call.method === "getUpdates").length === 2)
					fs.rmSync(statePath, { force: true });
				return response;
			}) as typeof fetch;
			const run = () =>
				captureOutput(() =>
					runNotifyCommand(
						{ action: "setup", rawArgs: [] },
						{
							settings,
							fetchImpl,
							setupToken: token,
							setupInteractive: false,
							setupPidAlive: () => true,
							setupPidIncarnation: () => fixture.currentIncarnation,
							ensureTelegramDaemon: async () => "attached",
							pollTimeoutMs: 50,
							pollIntervalMs: 0,
						},
					),
				);
			if (fixture.blocks) {
				const error = await run().catch(error => error);
				expect(error).toBeInstanceOf(Error);
				expect((error as Error).message).toContain(
					"Telegram setup cancelled: a live daemon has a foreign identity.",
				);
				expect((error as Error).message).not.toContain(daemonSecret);
				expect((error as Error).message).not.toContain(token);
				expect(daemonCalls.calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
			} else {
				const output = await run();
				expect(output.stdout).not.toContain(daemonSecret);
				expect(output.stderr).not.toContain(daemonSecret);
				expect(output.stdout).not.toContain(token);
				expect(output.stderr).not.toContain(token);
				expect(daemonCalls.calls.filter(call => call.method === "getUpdates")).toHaveLength(2);
			}
		}
	} finally {
		fs.rmSync(agentDir, { force: true, recursive: true });
	}
});

function privateUpdates(chatId = 555111): unknown[] {
	return [
		{ ok: true, result: [] },
		{ ok: true, result: [{ update_id: 7, message: { chat: { id: chatId, type: "private" } } }] },
	];
}

function makePrompt(answers: string[]): { prompt: (message: string) => Promise<string>; asked: string[] } {
	const asked: string[] = [];
	const queue = [...answers];
	const prompt = async (message: string): Promise<string> => {
		asked.push(message);
		return queue.length > 0 ? (queue.shift() as string) : "skip";
	};
	return { prompt, asked };
}

const userOn = { id: 1, username: "bot", has_topics_enabled: true };
const userOff = { id: 1, username: "bot", has_topics_enabled: false };
const userMissing = { id: 1, username: "bot" };

function expectSessionTopicGuidance(output: string, occurrences = 1): void {
	const text = output.replace(/\s+/g, " ");
	expect(text).not.toContain("coordinator/lifecycle");
	expect(text).toContain("Threaded Mode enabled on the bot");
	expect(text).toContain("Telegram notifications configured and active");
	expect(text.match(/each session can have its own private-chat topic/g)).toHaveLength(occurrences);
	expect(text).toContain("ordinary interactive sessions");
}

test("printNotifyHelp explains Telegram topic eligibility and fallback", async () => {
	const { stdout } = await captureOutput(async () => printNotifyHelp());
	expectSessionTopicGuidance(stdout);
	expect(stdout).toContain("getMe.has_topics_enabled");
	expect(stdout).toContain("paired private chat");
});

describe("notify setup threaded mode verification", () => {
	test("threaded ON interactive verifies capability and pairs", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: userOn }],
			getUpdates: privateUpdates(),
		});
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("Threaded Mode capability verified");
		expectSessionTopicGuidance(stdout);
		expect(stdout).toContain("notifications fall back to this flat chat");
		expect(stdout).toContain("one-time Threaded Mode nudge");
		expect(stdout).toContain("threaded=verified");
		expect(stdout).toContain(maskToken(token));
		expect(stdout).not.toContain(token);
		expect(getNotificationConfig(settings).chatId).toBe("555111");
		expect(calls.filter(c => c.method === "getMe")).toHaveLength(1);
	});

	test("threaded ON non-interactive verifies without polling", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
		const cmd = parseNotifyArgs(["notify", "setup", "--token", "123:abc", "--chat-id", "999", "--redact"]);
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(cmd!, {
				fetchImpl,
				settings,
				setupInteractive: false,
				setupPreflight: NO_DAEMON_PREFLIGHT,
			}),
		);
		expectSessionTopicGuidance(stdout);
		expect(stdout).toContain("threaded=verified");
		expect(calls.filter(c => c.method === "getUpdates")).toHaveLength(0);
		expect(getNotificationConfig(settings).enabled).toBe(true);
		expect(getNotificationConfig(settings).chatId).toBe("999");
		expect(stdout).not.toContain("123:abc");
	});

	test("missing field interactive warns unknown and proceeds", async () => {
		const settings = setupSettings();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: userMissing }],
			getUpdates: privateUpdates(),
		});
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("has_topics_enabled");
		expect(stdout).toContain("threaded=unknown");
		expect(getNotificationConfig(settings).enabled).toBe(true);
		expect(stdout).not.toContain(token);
	});

	test("missing field non-interactive warns unknown without polling", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({ getMe: [{ ok: true, result: userMissing }] });
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupChatId: "888",
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("has_topics_enabled");
		expect(stdout).toContain("threaded=unknown");
		expect(calls.filter(c => c.method === "getUpdates")).toHaveLength(0);
		expect(getNotificationConfig(settings).chatId).toBe("888");
	});

	test("non-boolean has_topics_enabled is unknown, not verified", async () => {
		const settings = setupSettings();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: { id: 1, username: "bot", has_topics_enabled: "true" } }],
			getUpdates: privateUpdates(),
		});
		const { stdout, stderr } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("threaded=unknown");
		expect(stdout).not.toContain("threaded=verified");
		expect(getNotificationConfig(settings).enabled).toBe(true);
		expect(`${stdout}\n${stderr}`).not.toContain(token);
	});

	test("getMe missing id rejects even when has_topics_enabled is present", async () => {
		const settings = Settings.isolated();
		const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: { username: "bot", has_topics_enabled: true } }] });
		const { stdout, stderr } = await captureOutput(async () => {
			await expect(
				runTelegramSetupWithAttachedDaemon(
					{ action: "setup", rawArgs: [] },
					{
						fetchImpl,
						settings,
						setupToken: token,
						setupChatId: "555",
						setupInteractive: false,
						setupPreflight: NO_DAEMON_PREFLIGHT,
					},
				),
			).rejects.toThrow("invalid Telegram response");
		});
		expect(getNotificationConfig(settings).enabled).toBe(false);
		expect(getNotificationConfig(settings).botToken).toBeUndefined();
		expect(getNotificationConfig(settings).chatId).toBeUndefined();
		expect(`${stdout}\n${stderr}`).not.toContain(token);
	});

	test("malformed getMe result rejects without writing settings", async () => {
		for (const result of [null, {}, { username: "bot" }]) {
			const settings = Settings.isolated();
			const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result }] });
			await expect(
				captureOutput(() =>
					runTelegramSetupWithAttachedDaemon(
						{ action: "setup", rawArgs: [] },
						{
							fetchImpl,
							settings,
							setupToken: token,
							setupInteractive: false,
							setupPreflight: NO_DAEMON_PREFLIGHT,
						},
					),
				),
			).rejects.toThrow("invalid Telegram response");
			expect(getNotificationConfig(settings).enabled).toBe(false);
			expect(getNotificationConfig(settings).botToken).toBeUndefined();
			expect(getNotificationConfig(settings).chatId).toBeUndefined();
		}
	});

	test("threaded OFF interactive retry then enabled verifies", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [
				{ ok: true, result: userOff },
				{ ok: true, result: userOn },
			],
			getUpdates: privateUpdates(),
		});
		const { prompt, asked } = makePrompt([""]);
		const { stdout, stderr } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					threadedModePrompt: prompt,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("Threaded Mode is OFF");
		expectSessionTopicGuidance(stdout, 2);
		expect(asked[0]).toContain("Press Enter after enabling Threaded Mode");
		expect(stdout).toContain("@BotFather");
		expect(stdout).toContain("Bot Settings > Threads Settings");
		expect(stdout).toContain("inline ask buttons only");
		expect(stdout).toContain("threaded=verified");
		expect(calls.filter(c => c.method === "getMe")).toHaveLength(2);
		expect(`${stdout}\n${stderr}`).not.toContain(token);
	});

	test("threaded OFF interactive skip completes with unverified warning", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: userOff }],
			getUpdates: privateUpdates(),
		});
		const { prompt } = makePrompt(["skip"]);
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					threadedModePrompt: prompt,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("continuing without verified");
		expect(stdout).toContain("threaded=unverified");
		expect(stdout).toContain("inline ask buttons only");
		expect(stdout).toContain("free-text replies and session commands");
		expect(getNotificationConfig(settings).enabled).toBe(true);
		expect(getNotificationConfig(settings).chatId).toBe("555111");
		expect(calls.filter(c => c.method === "getMe")).toHaveLength(1);
		expect(stdout).not.toContain(token);
	});

	test("threaded OFF non-interactive warns and completes unverified", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({ getMe: [{ ok: true, result: userOff }] });
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupChatId: "777",
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("non-interactive");
		expect(stdout).toContain("threaded=unverified");
		expect(stdout).toContain("Bot Settings > Threads Settings");
		expect(stdout).toContain("inline ask buttons only");
		expect(calls.filter(c => c.method === "getUpdates")).toHaveLength(0);
		expect(getNotificationConfig(settings).chatId).toBe("777");
		expect(stdout).not.toContain(token);
	});

	test("threaded OFF interactive invalid input then skip does not re-check", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: userOff }],
			getUpdates: privateUpdates(),
		});
		const { prompt, asked } = makePrompt(["wat", "skip"]);
		const { stdout } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					threadedModePrompt: prompt,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout).toContain("Type Enter to retry or skip");
		expect(stdout).toContain("threaded=unverified");
		expect(asked).toHaveLength(2);
		expect(calls.filter(c => c.method === "getMe")).toHaveLength(1);
		expect(getNotificationConfig(settings).enabled).toBe(true);
	});

	test("threaded OFF interactive invalid inputs then retry re-checks once and verifies", async () => {
		const settings = setupSettings();
		const { fetchImpl, calls } = makeFetch({
			getMe: [
				{ ok: true, result: userOff },
				{ ok: true, result: userOn },
			],
			getUpdates: privateUpdates(),
		});
		const { prompt, asked } = makePrompt(["wat", "still bad", ""]);
		const { stdout, stderr } = await captureOutput(() =>
			runTelegramSetupWithAttachedDaemon(
				{ action: "setup", rawArgs: [] },
				{
					fetchImpl,
					settings,
					setupToken: token,
					setupInteractive: true,
					threadedModePrompt: prompt,
					pollTimeoutMs: 50,
					pollIntervalMs: 0,
					setupPreflight: NO_DAEMON_PREFLIGHT,
				},
			),
		);
		expect(stdout.match(/Type Enter to retry or skip/g)).toHaveLength(2);
		expect(stdout).toContain("threaded=verified");
		expect(asked).toHaveLength(3);
		expect(calls.filter(c => c.method === "getMe")).toHaveLength(2);
		expect(getNotificationConfig(settings).enabled).toBe(true);
		expect(`${stdout}\n${stderr}`).not.toContain(token);
	});

	test("group rejection still holds with threaded enabled bot", async () => {
		const settings = Settings.isolated();
		const { fetchImpl } = makeFetch({
			getMe: [{ ok: true, result: userOn }],
			getUpdates: [
				{ ok: true, result: [] },
				{ ok: true, result: [{ update_id: 1, message: { chat: { id: -100, type: "supergroup" } } }] },
			],
		});
		await expect(
			captureOutput(() =>
				runTelegramSetupWithAttachedDaemon(
					{ action: "setup", rawArgs: [] },
					{
						fetchImpl,
						settings,
						setupToken: token,
						setupInteractive: true,
						pollTimeoutMs: 5,
						pollIntervalMs: 0,
						setupPreflight: NO_DAEMON_PREFLIGHT,
					},
				),
			),
		).rejects.toThrow("Pairing rejected supergroup chat");
		expect(getNotificationConfig(settings).enabled).toBe(false);
	});
});

describe("shared Telegram setup poller-contention policy", () => {
	test("live same-token daemon reuses an unchanged stored chat without polling", async () => {
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: userOn }],
			getChat: [{ ok: true, result: { id: 111, type: "private" } }],
		});
		const result = await runTelegramSetup({
			token,
			preflight: {
				storedChatId: "111",
				daemon: { live: true, tokenFingerprint: tokenFingerprint(token), chatId: "111" },
			},
			interactive: false,
			deps: { fetchImpl },
		});

		expect(result).toMatchObject({ ok: true, chatId: "111", pairingSource: "reused" });
		expect(calls.filter(call => call.method === "getChat")).toHaveLength(1);
		expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
	});

	test("live same-token daemon requires an explicit changed or missing chat without polling", async () => {
		const missing = makeFetch({ getMe: [{ ok: true, result: userOn }] });
		const missingResult = await runTelegramSetup({
			token,
			preflight: { daemon: { live: true, tokenFingerprint: tokenFingerprint(token), chatId: "111" } },
			interactive: false,
			deps: { fetchImpl: missing.fetchImpl },
		});
		expect(missingResult).toMatchObject({ ok: false, status: "requires_explicit_chat" });
		expect(missing.calls.filter(call => call.method === "getUpdates")).toHaveLength(0);

		const changed = makeFetch({
			getMe: [{ ok: true, result: userOn }],
			getChat: [{ ok: true, result: { id: 222, type: "private" } }],
		});
		const changedResult = await runTelegramSetup({
			token,
			chatId: "222",
			preflight: {
				storedChatId: "111",
				daemon: { live: true, tokenFingerprint: tokenFingerprint(token), chatId: "111" },
			},
			interactive: false,
			deps: { fetchImpl: changed.fetchImpl },
		});
		expect(changedResult).toMatchObject({ ok: true, chatId: "222", pairingSource: "provided" });
		expect(changed.calls.filter(call => call.method === "getChat")).toHaveLength(1);
		expect(changed.calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
	});

	test("foreign and unknown live daemon identities cancel without polling", async () => {
		for (const daemon of [{ live: true, tokenFingerprint: "foreign-fingerprint" }, { live: true }]) {
			const { fetchImpl, calls } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
			const result = await runTelegramSetup({
				token,
				preflight: { daemon },
				interactive: false,
				deps: { fetchImpl },
			});
			expect(result).toMatchObject({ ok: false, status: "cancelled" });
			expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(0);
		}
	});

	test("direct discovery discards stale updates before bounded safe polling", async () => {
		const { fetchImpl, calls } = makeFetch({
			getMe: [{ ok: true, result: userOn }],
			getUpdates: [
				{ ok: true, result: [{ update_id: 41, message: { chat: { id: 111, type: "private" } } }] },
				{ ok: true, result: [{ update_id: 42, message: { chat: { id: 222, type: "private" } } }] },
			],
		});
		let revalidations = 0;
		const result = await runTelegramSetup({
			token,
			preflight: {},
			revalidatePreflight: async () => {
				revalidations++;
				return {};
			},
			interactive: false,
			pollTimeoutMs: 50,
			pollIntervalMs: 0,
			deps: { fetchImpl },
		});
		expect(revalidations).toBe(2);
		expect(result).toMatchObject({ ok: true, chatId: "222", pairingSource: "discovered" });
		expect(calls.filter(call => call.method === "getUpdates")).toHaveLength(2);
		expect(calls.filter(call => call.method === "getUpdates")[1]?.body.offset).toBe(42);
	});

	test("AbortSignal cancels setup before any Bot API request", async () => {
		const controller = new AbortController();
		controller.abort();
		let calls = 0;
		const fetchImpl = (async () => {
			calls++;
			return new Response(JSON.stringify({ ok: true, result: userOn }));
		}) as unknown as typeof fetch;
		const result = await runTelegramSetup({
			token,
			preflight: {},
			interactive: false,
			signal: controller.signal,
			deps: { fetchImpl },
		});
		expect(result).toEqual({ ok: false, status: "aborted", detail: "Telegram setup cancelled." });
		expect(calls).toBe(0);
	});

	test("Bot API failures sanitize token-bearing diagnostics", async () => {
		const fetchImpl = (async () => {
			throw new Error(`request failed for https://api.telegram.org/bot${token}/getMe`);
		}) as unknown as typeof fetch;
		const result = await runTelegramSetup({ token, preflight: {}, interactive: false, deps: { fetchImpl } });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.detail).not.toContain(token);
			expect(result.detail).toContain("<redacted>");
		}
	});
});

test("Discord setup prompts missing values and commits them atomically", async () => {
	const settings = setupSettings();
	const prompts: Array<[string, boolean]> = [];
	const values = ["discord-secret", "app", "guild", "channel"];
	await runNotifyCommand(
		{ action: "setup", provider: "discord", rawArgs: [] },
		{
			settings,
			setupInteractive: true,
			valuePrompt: async (label, masked) => {
				prompts.push([label, masked]);
				return values.shift() ?? "";
			},
			ensureProviderDaemon: async () => "attached",
		},
	);
	expect(prompts).toEqual([
		["discord-bot-token: ", true],
		["discord-application-id: ", false],
		["discord-guild-id: ", false],
		["discord-parent-channel-id: ", false],
	]);
	expect(getNotificationConfig(settings).discord).toMatchObject({
		botToken: "discord-secret",
		applicationId: "app",
		guildId: "guild",
		parentChannelId: "channel",
	});
});

test("CLI setup reports configured Discord daemon readiness before success", async () => {
	const settings = setupSettings();
	let ensured = false;
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{
				action: "setup",
				provider: "discord",
				rawArgs: [],
				discordBotToken: "discord-secret",
				discordApplicationId: "app",
				discordGuildId: "guild",
				discordParentChannelId: "channel",
			},
			{
				settings,
				ensureProviderDaemon: async provider => {
					expect(provider).toBe("discord");
					ensured = true;
					return "attached";
				},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(ensured).toBe(true);
	expect(exitCode).toBeUndefined();
	expect(stderr).toBe("");
	expect(stdout).toContain("Discord configuration saved and activated.");
});

test("CLI setup preserves configured Slack daemon readiness diagnostics and withholds success", async () => {
	const settings = setupSettings();
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{
				action: "setup",
				provider: "slack",
				rawArgs: [],
				slackBotToken: "slack-bot-secret",
				slackAppToken: "slack-app-secret",
				slackWorkspaceId: "workspace",
				slackChannelId: "channel",
			},
			{
				settings,
				ensureProviderDaemon: async () => {
					throw new Error("Slack socket connection rejected by workspace");
				},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(exitCode).toBe(1);
	expect(stdout).not.toContain("Slack configuration saved and activated.");
	expect(stderr).toContain("Slack daemon did not become ready: Slack socket connection rejected by workspace");
});

test("interactive Discord setup validates prompted required values before persistence", async () => {
	for (const prompted of ["   ", "--redact"]) {
		const settings = setupSettings();
		await expect(
			runNotifyCommand(
				{ action: "setup", provider: "discord", rawArgs: [] },
				{
					settings,
					setupInteractive: true,
					valuePrompt: async () => prompted,
				},
			),
		).rejects.toThrow(prompted.trim() ? "must not start with --" : "is required");
		expect(getNotificationConfig(settings).discord?.botToken).toBeUndefined();
	}
});

test("notify parser rejects flag values that look like flags and unknown subcommands", () => {
	expect(parseNotifyArgs(["notify", "setup", "discord", "--discord-bot-token", "--redact"])).toBeUndefined();
	expect(parseNotifyArgs(["notify", "bogus"])).toBeUndefined();
});
test("CLI setup reports atomic persistence failure without an enabled success message", async () => {
	const settings = setupSettings({
		"notifications.enabled": true,
		"notifications.telegram.botToken": "prior-token",
		"notifications.telegram.chatId": "prior-chat",
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		value: async () => {
			throw new Error(`could not persist ${token}`);
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{ action: "setup", rawArgs: [] },
			{
				settings,
				fetchImpl,
				setupToken: token,
				setupChatId: "999",
				setupInteractive: false,
				setupPreflight: {},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("Unable to persist and activate Telegram notification settings");
	expect(`${stdout}\n${stderr}`).not.toContain(token);
	expect(stdout).not.toContain("Notifications enabled.");
	expect(getNotificationConfig(settings)).toMatchObject({
		enabled: true,
		botToken: "prior-token",
		chatId: "prior-chat",
	});
});

test("CLI setup reports a save when the durable identity landed before the failure", async () => {
	// Regression for the field failure in #3761: the commit applies the new identity and then
	// throws, so the code path never reaches its `settingsCommitted` flag while `notify status`
	// already reports the new bot. The wording must follow the durable state, not the flag.
	const settings = setupSettings({
		"notifications.enabled": true,
		"notifications.telegram.botToken": "prior-token",
		"notifications.telegram.chatId": "prior-chat",
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (patches: readonly SettingsAtomicPatch[]): Promise<CasReceipt> => {
			await Settings.prototype.commitAtomicBatch.call(settings, patches);
			throw new Error("Telegram daemon provisional ownership could not be retired safely");
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{ action: "setup", rawArgs: [] },
			{
				settings,
				fetchImpl,
				setupToken: token,
				setupChatId: "999",
				setupInteractive: false,
				setupPreflight: {},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("settings were saved, but activation or recovery failed");
	expect(stderr).not.toContain("Unable to persist");
	expect(`${stdout}\n${stderr}`).not.toContain(token);
	expect(stdout).not.toContain("Notifications enabled.");
	// The reported wording matches what a follow-up `notify status` would show.
	expect(getNotificationConfig(settings)).toMatchObject({ enabled: true, botToken: token, chatId: "999" });
});

test("CLI setup reports a persistence failure when the identity was already present but disabled", async () => {
	// The same token and chat id can already sit in a disabled configuration. A commit that fails
	// before enabling Telegram has persisted nothing new, so identity alone must not read as saved.
	const settings = setupSettings({
		"notifications.enabled": false,
		"notifications.telegram.botToken": token,
		"notifications.telegram.chatId": "999",
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (): Promise<CasReceipt> => {
			throw new Error("could not persist");
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{ action: "setup", rawArgs: [] },
			{
				settings,
				fetchImpl,
				setupToken: token,
				setupChatId: "999",
				setupInteractive: false,
				setupPreflight: {},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("Unable to persist and activate Telegram notification settings");
	expect(stderr).not.toContain("settings were saved");
	expect(`${stdout}\n${stderr}`).not.toContain(token);
	expect(getNotificationConfig(settings)).toMatchObject({ enabled: false });
});

test("CLI setup reports a persistence failure when only the Telegram provider flag is missing", async () => {
	// Global notifications can already be on with the same identity while the Telegram provider
	// itself is disabled. `notify setup` writes both flags, so a commit that fails before the
	// provider flag lands has persisted nothing new — status would still show Telegram off.
	const settings = setupSettings({
		"notifications.enabled": true,
		"notifications.telegram.enabled": false,
		"notifications.telegram.botToken": token,
		"notifications.telegram.chatId": "999",
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (): Promise<CasReceipt> => {
			throw new Error("could not persist");
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{ action: "setup", rawArgs: [] },
			{
				settings,
				fetchImpl,
				setupToken: token,
				setupChatId: "999",
				setupInteractive: false,
				setupPreflight: {},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("Unable to persist and activate Telegram notification settings");
	expect(stderr).not.toContain("settings were saved");
	expect(`${stdout}\n${stderr}`).not.toContain(token);
	expect(getNotificationConfig(settings).telegram?.enabled).not.toBe(true);
});

test("CLI setup falls back to the code path when the durable state cannot be read", async () => {
	// An unreadable durable state must not silently read as "not persisted": the commit landed,
	// so the code-path flag is the only remaining evidence and it says the settings were saved.
	const settings = setupSettings({
		"notifications.enabled": false,
		"notifications.telegram.botToken": "prior-token",
		"notifications.telegram.chatId": "prior-chat",
	});
	let committed = false;
	let blockedReads = 0;
	const readSnapshot = settings.getNotificationSettingsSnapshot.bind(settings);
	Object.defineProperty(settings, "getNotificationSettingsSnapshot", {
		configurable: true,
		writable: true,
		value: () => {
			if (committed) {
				blockedReads += 1;
				throw new Error("settings snapshot unavailable");
			}
			return readSnapshot();
		},
	});
	const commit = settings.commitAtomicBatch.bind(settings);
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (patches: readonly SettingsAtomicPatch[]): Promise<CasReceipt> => {
			const receipt = await commit(patches);
			committed = true;
			return receipt;
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	await expect(
		captureOutput(() =>
			runNotifyCommand(
				{ action: "setup", rawArgs: [] },
				{
					settings,
					fetchImpl,
					setupToken: token,
					setupChatId: "999",
					setupInteractive: false,
					setupPreflight: NO_DAEMON_PREFLIGHT,
					ensureTelegramDaemon: async () => {
						throw new Error("daemon readiness failed");
					},
				},
			),
		),
	).rejects.toThrow("settings were saved, but activation or recovery failed");
	// Proves the wording came from the code-path fallback, not from a readable durable state.
	expect(blockedReads).toBeGreaterThan(0);
});

test("CLI setup reports an undecided outcome when a failed commit leaves the state unreadable", async () => {
	// `commitAtomicBatch` can persist and still throw, so a throw from inside the commit plus an
	// unreadable durable state is genuinely undecided. Asserting either wording would be a guess.
	const settings = setupSettings({
		"notifications.enabled": false,
		"notifications.telegram.botToken": "prior-token",
		"notifications.telegram.chatId": "prior-chat",
	});
	let committed = false;
	const readSnapshot = settings.getNotificationSettingsSnapshot.bind(settings);
	Object.defineProperty(settings, "getNotificationSettingsSnapshot", {
		configurable: true,
		writable: true,
		value: () => {
			if (committed) throw new Error("settings snapshot unavailable");
			return readSnapshot();
		},
	});
	Object.defineProperty(settings, "commitAtomicBatch", {
		configurable: true,
		writable: true,
		value: async (): Promise<CasReceipt> => {
			committed = true;
			throw new Error("commit failed after writing");
		},
	});
	const { fetchImpl } = makeFetch({ getMe: [{ ok: true, result: userOn }] });
	let exitCode: number | undefined;
	const { stdout, stderr } = await captureOutput(() =>
		runNotifyCliCommand(
			{ action: "setup", rawArgs: [] },
			{
				settings,
				fetchImpl,
				setupToken: token,
				setupChatId: "999",
				setupInteractive: false,
				setupPreflight: {},
				setExitCode: code => {
					exitCode = code;
				},
			},
		),
	);
	expect(committed).toBe(true);
	expect(exitCode).toBe(1);
	expect(stderr).toContain("may or may not have been saved");
	expect(stderr).toContain("notify status");
	expect(stderr).not.toContain("Unable to persist and activate");
	expect(`${stdout}\n${stderr}`).not.toContain(token);
});

describe("notify daemon-internal lightweight startup", () => {
	function tempAgentDir(): string {
		return fs.mkdtempSync(path.join(os.tmpdir(), "gjc-notify-daemon-agent-"));
	}

	test("lightweight daemon settings read only notification keys from config.yml", async () => {
		const agentDir = tempAgentDir();
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			`notifications:
  enabled: true
  telegram:
    botToken: 1234:token
    chatId: "999"
  redact: true
  verbosity: verbose
  daemon:
    idleTimeoutMs: 12345
`,
		);

		const settings = await loadLightweightDaemonSettings(agentDir);
		const cfg = getNotificationConfig(settings);
		expect(settings.getAgentDir()).toBe(agentDir);
		expect(cfg.enabled).toBe(true);
		expect(cfg.botToken).toBe("1234:token");
		expect(cfg.chatId).toBe("999");
		expect(cfg.redact).toBe(true);
		expect(cfg.verbosity).toBe("verbose");
		expect(cfg.idleTimeoutMs).toBe(12345);
	});

	test("lightweight daemon settings fall back to safe notification defaults", () => {
		const settings = createLightweightDaemonSettings({ agentDir: "/tmp/gjc-agent", rawConfig: {} });
		const cfg = getNotificationConfig(settings);
		expect(cfg.enabled).toBe(false);
		expect(cfg.botToken).toBeUndefined();
		expect(cfg.chatId).toBeUndefined();
		expect(cfg.redact).toBe(false);
		expect(cfg.verbosity).toBe("lean");
		expect(cfg.idleTimeoutMs).toBe(60_000);
	});

	test("daemon-internal exits before loading settings when owner pid is stale", async () => {
		let settingsLoaded = false;
		let daemonConstructed = false;
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			await runDaemonInternal(["--owner-id", `12345-${token}`, "--agent-dir", tempAgentDir()], {
				pidAlive: () => false,
				SettingsImpl: {
					async init() {
						settingsLoaded = true;
						return createLightweightDaemonSettings({ agentDir: "/tmp/gjc-agent", rawConfig: {} });
					},
				},
				DaemonImpl: class {
					constructor() {
						daemonConstructed = true;
					}
					requestStop(): void {}
					getStopCause() {
						return undefined;
					}
					async run(): Promise<void> {}
				} as never,
			});
			expect(warning).toHaveBeenCalledWith("GJC notify daemon exiting because its owner is not alive");
			expect(warning.mock.calls.flat().join("\n")).not.toContain(token);
			expect(settingsLoaded).toBe(false);
			expect(daemonConstructed).toBe(false);
		} finally {
			warning.mockRestore();
		}
	});

	test("daemon startup fires the debris sweep without awaiting it and survives its rejection", async () => {
		// Startup hygiene must never own daemon availability: the sweep is fired
		// and forgotten, a never-settling sweep does not delay daemon
		// construction, and a rejection is logged instead of failing startup.
		const agentDir = tempAgentDir();
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			`notifications:
  enabled: true
  telegram:
    botToken: 1234:token
    chatId: "999"
`,
		);
		const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			for (const mode of ["never-settles", "rejects", "resolves-with-failures"] as const) {
				let sweptDir: string | undefined;
				let daemonRan = false;
				const rejection = new Error("sweep exploded");
				await runDaemonInternal(["--owner-id", `${process.pid}-${token}`, "--agent-dir", agentDir], {
					processPid: process.pid,
					pidAlive: () => true,
					loadInstallationHostId: async () => "host-id",
					sweepNotificationDebris: async input => {
						sweptDir = input.dir;
						if (mode === "rejects") throw rejection;
						if (mode === "resolves-with-failures") return { removed: [], kept: 0, failures: 2, scanFailed: true };
						return await new Promise(() => {});
					},
					DaemonImpl: class {
						requestStop(): void {}
						getStopCause() {
							return undefined;
						}
						async run(): Promise<void> {
							daemonRan = true;
						}
					} as never,
				});
				// Startup completed: a never-settling sweep never blocked it.
				expect(daemonRan).toBe(true);
				expect(sweptDir).toBe(path.join(agentDir, "notifications"));
			}
			await Bun.sleep(10);
			expect(warning.mock.calls.flat().join("\n")).toContain("startup debris sweep failed");
			// A RESOLVED report carrying operational failures must not disappear.
			expect(warning.mock.calls.flat().join("\n")).toContain("startup debris sweep incomplete");
			expect(warning.mock.calls.flat().join("\n")).toContain("failed 2, scan failed");
		} finally {
			warning.mockRestore();
		}
	}, 30_000);

	test("owner pid parser accepts pid-prefixed owner ids only", () => {
		expect(ownerPidFromOwnerId("12345-kabc-random")).toBe(12345);
		expect(ownerPidFromOwnerId("12345")).toBe(12345);
		expect(ownerPidFromOwnerId("owner-12345")).toBeUndefined();
		expect(ownerPidFromOwnerId("0-dead")).toBeUndefined();
	});
});
