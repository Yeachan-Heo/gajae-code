import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getEscapingLegacyAgentDir, logger, VERSION } from "@gajae-code/utils";
import { withFileLock } from "../config/file-lock";
import { Settings } from "../config/settings";
import type { DaemonOperationResult } from "../daemon/control-types";
import { SessionIndex } from "../sdk/broker/session-index";
import { verifyChatDaemonOwnerAbsent } from "../sdk/bus/chat-daemon-control";
import { getNotificationConfig, type NotificationProvider, resolveNotificationProvider } from "../sdk/bus/config";
import { daemonPaths } from "../sdk/bus/daemon-paths";
import { withDaemonRecoveryRestartAuthorization } from "../sdk/bus/daemon-recovery-fence";
import {
	formatNotificationRecoveryReport,
	type NotificationRecoveryReport,
	recoverNotifications,
} from "../sdk/bus/notification-service";
import { verifyTelegramDaemonOwnerAbsent } from "../sdk/bus/telegram-daemon";
import { runDaemonCommand } from "./daemon-cli";

export interface LegacyNotificationHost {
	sessionId: string;
	pid: number;
}

export interface ManagedNotifyRecoveryDependencies {
	settings?: () => Promise<Settings>;
	stopDaemon?: (settings: Settings) => Promise<void>;
	verifyRetiredDaemonOwners?: (settings: Settings) => Promise<void>;
	restartDaemon?: (settings: Settings) => Promise<void>;
	recoverNotifications?: (settings: Settings) => Promise<void>;
	inspectLegacyNotificationHosts?: (settings: Settings) => Promise<LegacyNotificationHost[]>;
	writeRecoveryWarning?: (message: string) => void;
}

/**
 * A complete, non-quarantined provider with provider-level desired intent is a
 * durable managed-notify setup. The global switch is deliberately excluded:
 * disabling delivery must not leave credential-backed daemon locks unrecovered.
 */
export function hasManagedNotifySetup(settings: Settings): boolean {
	return managedNotifyDaemonKinds(settings).length > 0;
}

export function managedNotifyDaemonKinds(settings: Settings): NotificationProvider[] {
	const config = getNotificationConfig(settings);
	return (["telegram", "discord", "slack"] as const).filter(provider => {
		const resolution = resolveNotificationProvider(config, provider);
		return resolution.configured && !resolution.quarantined && resolution.desiredEnabled;
	});
}

function writeOutput(text: string): void {
	if (text.length > 0) process.stdout.write(text);
}

function summarizeStoppedDaemons(results: readonly DaemonOperationResult[]): string[] {
	return results
		.filter(
			result =>
				result.action === "stop" &&
				result.ok &&
				result.before?.health === "running" &&
				result.after?.health !== "running",
		)
		.map(result => result.kind);
}

function reloadStartedDaemon(result: DaemonOperationResult): boolean {
	if (result.action !== "reload" || !result.ok) return false;
	const before = result.before;
	const after = result.after;
	if (after?.health !== "running") return false;
	if (before === undefined) return true;
	if (before.health !== "running") return true;
	if (before.pid !== undefined && after.pid !== undefined && before.pid !== after.pid) return true;
	if (before.ownerId !== undefined && after.ownerId !== undefined && before.ownerId !== after.ownerId) return true;
	return before.startedAt !== undefined && after.startedAt !== undefined && before.startedAt !== after.startedAt;
}

function summarizeRestartedDaemons(results: readonly DaemonOperationResult[]): string[] {
	return results.filter(reloadStartedDaemon).map(result => result.kind);
}

function notificationRecoveryFailed(report: NotificationRecoveryReport): boolean {
	return (
		report.daemon.blockingReason !== undefined ||
		report.daemon.forceCommand !== undefined ||
		report.daemon.action === "left-contended" ||
		report.daemon.action === "orphan-lock-left" ||
		(report.endpointsRetainedSuccessors?.length ?? 0) > 0 ||
		(report.endpointsRetainedPlaceholders?.length ?? 0) > 0 ||
		(report.endpointsRetainedUnknown?.length ?? 0) > 0 ||
		((report.endpointsDetached?.length ?? 0) > 0 && report.endpointsRemoved.length === 0) ||
		(report.debrisFailures ?? 0) > 0 ||
		report.debrisScanFailed === true
	);
}

async function stopManagedDaemon(settings: Settings, verbose: boolean): Promise<void> {
	// Retire every daemon using its persisted owner identity, independent of the
	// current provider configuration: a live owner started before credentials
	// were removed must still exit before the binary is replaced.
	let failed = false;
	let captured = "";
	let results: readonly DaemonOperationResult[] = [];
	await runDaemonCommand(
		{ action: "stop", kinds: [], all: true, json: false, force: true },
		{
			settings,
			setExitCode: code => {
				if (code !== 0) failed = true;
			},
			writeStdout: text => {
				captured += text;
			},
			onResults: value => {
				results = value;
			},
		},
	);
	if (failed) {
		writeOutput(captured);
		throw new Error("daemon stop reported failure");
	}
	if (verbose) {
		writeOutput(captured);
		return;
	}
	for (const kind of summarizeStoppedDaemons(results)) process.stdout.write(`Stopped ${kind} daemon.\n`);
}

async function verifyRetiredDaemonOwners(settings: Settings): Promise<void> {
	if (!(await verifyTelegramDaemonOwnerAbsent({ settings })))
		throw new Error("telegram daemon ownership is still published or could not be proved absent");
	for (const kind of ["discord", "slack"] as const) {
		if (!(await verifyChatDaemonOwnerAbsent({ agentDir: settings.getAgentDir(), kind })))
			throw new Error(`${kind} daemon ownership is still published or could not be proved absent`);
	}
}

async function restartManagedDaemon(settings: Settings, verbose: boolean): Promise<void> {
	const kinds = managedNotifyDaemonKinds(settings);
	if (kinds.length === 0) return;
	let failed = false;
	let captured = "";
	let results: readonly DaemonOperationResult[] = [];
	await runDaemonCommand(
		{ action: "restart", kinds, all: false, json: false, force: false, allowDisabledNoop: true },
		{
			settings,
			setExitCode: code => {
				if (code !== 0) failed = true;
			},
			writeStdout: text => {
				captured += text;
			},
			onResults: value => {
				results = value;
			},
		},
	);
	if (failed) {
		writeOutput(captured);
		throw new Error("daemon restart reported failure");
	}
	if (verbose) {
		writeOutput(captured);
		return;
	}
	for (const kind of summarizeRestartedDaemons(results)) process.stdout.write(`Restarted ${kind} daemon.\n`);
}

async function recoverManagedNotifications(settings: Settings, verbose: boolean): Promise<void> {
	const report = await recoverNotifications({ settings, forceDaemonLock: false });
	if (verbose || notificationRecoveryFailed(report)) {
		process.stdout.write(`${formatNotificationRecoveryReport(report)}\n`);
	}
}

/**
 * Live session hosts registered by an older build have no persisted
 * notificationsOptOut value. Notification routers fail closed on that unknown
 * consent, so those sessions stay excluded until their host restarts under the
 * installed build; make that consequence visible in the upgrade flow.
 */
export async function inspectLiveLegacyNotificationHosts(settings: Settings): Promise<LegacyNotificationHost[]> {
	try {
		return await new SessionIndex(settings.getAgentDir()).listLiveLegacyNotificationHosts();
	} catch (error) {
		logger.warn("Post-update legacy notification host inspection failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

export async function listLiveNotificationConsentUnsafeHosts(
	settings: Pick<Settings, "getAgentDir">,
): Promise<Array<{ sessionId: string; pid: number; notificationsOptOut?: boolean }>> {
	return await new SessionIndex(settings.getAgentDir()).listLiveNotificationConsentUnsafeHosts();
}

export function formatLiveLegacyNotificationHostWarning(hosts: readonly LegacyNotificationHost[]): string | undefined {
	if (hosts.length === 0) return undefined;
	const listed = hosts.map(host => `${host.sessionId} (pid ${host.pid})`).join(", ");
	return `Warning: ${hosts.length} running session host(s) were started by an older GJC version without persisted notification consent, so notification delivery remains withheld for them: ${listed}. Restart those session hosts under the installed version to refresh consent and restore notifications for eligible sessions.\n`;
}

const DAEMON_RECOVERY_INTENT_SCHEMA = "gjc.notification-recovery-intent.v1";

export function daemonRecoveryIntentPath(settings: Pick<Settings, "getAgentDir">): string {
	return daemonPaths(settings.getAgentDir()).recoveryIntent;
}

export async function hasDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<boolean> {
	try {
		await fs.access(daemonRecoveryIntentPath(settings));
		return true;
	} catch {
		return false;
	}
}

export async function readDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<string | undefined> {
	try {
		return await fs.readFile(daemonRecoveryIntentPath(settings), "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Persist the crash-recovery intent before retirement stops any daemon. The
 * marker is idempotent: a normal installed-runtime start or full update
 * recovery consumes it after the stopping runtime has been replaced or proved
 * current, and retire-only never consumes it because that would start daemons
 * from a staged candidate.
 */
export async function writeDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<void> {
	const intentPath = daemonRecoveryIntentPath(settings);
	const dir = path.dirname(intentPath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const tempPath = `${intentPath}.tmp-${randomUUID()}`;
	try {
		const handle = await fs.open(tempPath, "wx", 0o600);
		try {
			await handle.writeFile(
				JSON.stringify({
					schema: DAEMON_RECOVERY_INTENT_SCHEMA,
					version: VERSION,
					generation: randomUUID(),
					createdAt: new Date().toISOString(),
				}),
				"utf8",
			);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(tempPath, intentPath);
		try {
			const dirHandle = await fs.open(dir, "r");
			try {
				await dirHandle.sync();
			} finally {
				await dirHandle.close();
			}
		} catch {
			// Directory fsync is best-effort; the file itself is already synced.
		}
	} catch (error) {
		await fs.rm(tempPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function clearDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<void> {
	await fs.rm(daemonRecoveryIntentPath(settings), { force: true });
}

/**
 * Atomically consume only the intent generation this recovery actually
 * observed. A newer generation published while recovery ran is restored and
 * left for the next startup or updater recovery instead of being deleted by
 * stale cleanup.
 */
export async function consumeDaemonRecoveryIntent(
	settings: Pick<Settings, "getAgentDir">,
	expected: string | undefined,
): Promise<void> {
	if (expected === undefined) return;
	const intentPath = daemonRecoveryIntentPath(settings);
	if ((await readDaemonRecoveryIntent(settings)) !== expected) return;
	const quarantinePath = `${intentPath}.consume-${randomUUID()}`;
	try {
		await fs.rename(intentPath, quarantinePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const observed = await fs.readFile(quarantinePath, "utf8").catch(() => undefined);
	if (observed !== expected) {
		try {
			await fs.link(quarantinePath, intentPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				await fs.rename(quarantinePath, intentPath);
				return;
			}
		}
	}
	await fs.rm(quarantinePath, { force: true });
}

/**
 * Consume a durable daemon-retirement intent from normal startup or recovery.
 * Returns true when recovery ran; the intent generation observed before
 * recovery is consumed, while a newer generation is preserved so an
 * interrupted updater still leaves a marker for the next start.
 */
const DAEMON_RECOVERY_INTENT_LOCK_TIMEOUT_MS = 60_000;
const DAEMON_RECOVERY_INTENT_LOCK_RETRY_DELAY_MS = 100;

/**
 * Serialize recovery intent publication/retirement/recovery across processes
 * for one agent directory, so startup recovery cannot consume an updater's
 * marker between intent publication and daemon retirement.
 */
export function withDaemonRecoveryIntentLock<T>(
	settings: Pick<Settings, "getAgentDir">,
	operation: () => Promise<T>,
): Promise<T> {
	const intentDir = path.dirname(daemonRecoveryIntentPath(settings));
	return withFileLock(path.join(intentDir, "notification-recovery-intent"), operation, {
		signal: AbortSignal.timeout(DAEMON_RECOVERY_INTENT_LOCK_TIMEOUT_MS),
		retries: Math.ceil(DAEMON_RECOVERY_INTENT_LOCK_TIMEOUT_MS / DAEMON_RECOVERY_INTENT_LOCK_RETRY_DELAY_MS),
		retryDelayMs: DAEMON_RECOVERY_INTENT_LOCK_RETRY_DELAY_MS,
	});
}

export async function recoverPendingDaemonRetirement(
	settings: Settings,
	deps: Omit<ManagedNotifyRecoveryDependencies, "settings"> = {},
): Promise<boolean> {
	try {
		return await withDaemonRecoveryIntentLock(settings, async () => {
			const observedIntent = await readDaemonRecoveryIntent(settings);
			if (observedIntent === undefined) return false;
			await executeManagedNotifyRecovery({ ...deps, settings: async () => settings }, {}, settings, observedIntent);
			return true;
		});
	} catch (error) {
		logger.warn("Pending post-update notification recovery failed; will retry on next start", {
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

export interface ManagedNotifyRecoveryOptions {
	retireOnly?: boolean;
	persistIntentOnly?: boolean;
	clearIntentOnly?: boolean;
	verbose?: boolean;
}

/**
 * Older versions honored a config directory name that escapes the home
 * directory. Their daemons live under that root, which this version no longer
 * resolves, so an update must not claim to have retired them.
 */
function assertNoEscapingLegacyConfigRoot(): void {
	const agentDir = getEscapingLegacyAgentDir();
	if (agentDir === undefined) return;
	throw new Error(
		`GJC_CONFIG_DIR or PI_CONFIG_DIR points outside the home directory, which is no longer supported, and a daemon from an older version may still use ${agentDir}. Set GJC_CODING_AGENT_DIR to ${agentDir} to keep using that directory, then retry the update`,
	);
}

export async function runManagedNotifyRecovery(
	deps: ManagedNotifyRecoveryDependencies,
	options: ManagedNotifyRecoveryOptions = {},
): Promise<void> {
	if (options.retireOnly || options.persistIntentOnly) assertNoEscapingLegacyConfigRoot();
	const settings = await (deps.settings ?? (() => Settings.init()))();
	await withDaemonRecoveryIntentLock(settings, async () =>
		executeManagedNotifyRecovery(deps, options, settings, undefined),
	);
}

async function executeManagedNotifyRecovery(
	deps: ManagedNotifyRecoveryDependencies,
	options: ManagedNotifyRecoveryOptions,
	settings: Settings,
	observedIntentOverride: string | undefined,
): Promise<void> {
	if (options.clearIntentOnly) {
		await clearDaemonRecoveryIntent(settings);
		return;
	}
	if (options.persistIntentOnly) {
		await writeDaemonRecoveryIntent(settings);
		return;
	}
	if (options.retireOnly) await writeDaemonRecoveryIntent(settings);
	const observedIntent = options.retireOnly
		? undefined
		: (observedIntentOverride ?? (await readDaemonRecoveryIntent(settings)));
	if (!options.retireOnly) {
		const legacyHosts = await (deps.inspectLegacyNotificationHosts ?? inspectLiveLegacyNotificationHosts)(settings);
		const warning = formatLiveLegacyNotificationHostWarning(legacyHosts);
		if (warning) (deps.writeRecoveryWarning ?? (message => void process.stderr.write(message)))(warning);
	}
	// Always retire stale daemons and recover dead locks; only restart daemons
	// that still have a complete, unquarantined managed setup.
	const verbose = options.verbose === true;
	const restartManaged = !options.retireOnly && hasManagedNotifySetup(settings);
	const stages: [string, (settings: Settings) => Promise<void>][] = [
		["daemon stop --force", deps.stopDaemon ?? (settings => stopManagedDaemon(settings, verbose))],
	];
	if (restartManaged)
		stages.push([
			"daemon restart",
			async settings => {
				await withDaemonRecoveryRestartAuthorization(async () => {
					await (deps.restartDaemon ?? (settings => restartManagedDaemon(settings, verbose)))(settings);
				});
			},
		]);
	if (!options.retireOnly)
		stages.push([
			"notify recovery",
			deps.recoverNotifications ?? (settings => recoverManagedNotifications(settings, verbose)),
		]);
	for (const [name, run] of stages) {
		try {
			await run(settings);
		} catch (error) {
			throw new Error(`Post-update ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (options.retireOnly) {
		try {
			await (deps.verifyRetiredDaemonOwners ?? verifyRetiredDaemonOwners)(settings);
		} catch (error) {
			throw new Error(
				`Pre-update daemon retirement failed: ${error instanceof Error ? error.message : String(error)}. Retry the update so the persisted recovery intent retires the remaining owner, or stop it with 'gjc daemon stop --force'.`,
			);
		}
	}
	if (!options.retireOnly) await consumeDaemonRecoveryIntent(settings, observedIntent);
}
