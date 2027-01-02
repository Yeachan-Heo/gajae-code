/**
 * `gjc daemon` command handler.
 *
 * Generic over the static built-in daemon controller map: lists/inspects
 * daemons and drives cooperative stop/reload. Telegram is the only kind today.
 */

import { Settings } from "../config/settings";
import { BUILT_IN_DAEMON_KINDS, selectDaemonControllers } from "../daemon/builtin";
import type {
	BuiltInDaemonController,
	DaemonKind,
	DaemonOperationOptions,
	DaemonOperationResult,
	DaemonStatus,
} from "../daemon/control-types";
import {
	DAEMON_ACTION_TOKENS,
	daemonOperationOutcome,
	daemonResultWarnings,
	formatDaemonResult,
	formatDaemonStatus,
	resolveDaemonAction,
} from "../daemon/operator-contract";
import { COMPILED_RELOAD_WARNING } from "../daemon/runtime";
import { runChatDaemonInternal } from "../sdk/bus/chat-daemon-cli";
import { requireDaemonInternalOwnerId } from "../sdk/bus/daemon-internal-cli-args";
import { PublicCommandFailure, type PublicDaemonTargetOutcome } from "./public-command-errors";

export type DaemonCliAction = "list" | "status" | "stop" | "restart";
export type DaemonInternalCliAction = "discord-internal" | "slack-internal";
export type DaemonCommandAction = DaemonCliAction | DaemonInternalCliAction;

export class UnknownDaemonKindError extends PublicCommandFailure {
	constructor(
		readonly kinds: readonly string[],
		readonly knownKinds: readonly DaemonKind[],
	) {
		super({ kind: "operation_failed", proof: "pre-effect" });
		this.name = "UnknownDaemonKindError";
	}
}

export function isDaemonInternalAction(action: DaemonCommandAction): action is DaemonInternalCliAction {
	return action === "discord-internal" || action === "slack-internal";
}

export interface DaemonCommandArgs {
	action: DaemonCommandAction;
	kinds: DaemonKind[];
	all: boolean;
	json: boolean;
	force: boolean;
	gracefulTimeoutMs?: number;
	killTimeoutMs?: number;
	spawnIfStopped?: boolean;
	allowDisabledNoop?: boolean;
	smoke?: boolean;
	ownerId?: string;
	agentDir?: string;
	/** Show runtime detail and the full roots list in human output. */
	verbose?: boolean;
}

export interface DaemonCommandDeps {
	settings?: Settings;
	controllers?: BuiltInDaemonController[];
	/** Internal update orchestration retains result rendering and failure aggregation. */
	setExitCode?: (code: number) => void;
	/** Internal callers may capture human output instead of writing it immediately. */
	writeStdout?: (text: string) => void;
	/** Internal callers may inspect structured results before rendering is flushed. */
	onResults?: (results: readonly DaemonOperationResult[]) => void;
}

const INTERNAL_ACTIONS: DaemonInternalCliAction[] = ["discord-internal", "slack-internal"];
const KNOWN_KINDS = BUILT_IN_DAEMON_KINDS;

export function parseDaemonArgs(argv: string[]): DaemonCommandArgs | undefined {
	if (argv.length === 0 || argv[0] !== "daemon") return undefined;
	const rest = argv.slice(1);
	const actionToken = rest[0];
	const resolved = resolveDaemonAction(actionToken);
	const action = (resolved ??
		((INTERNAL_ACTIONS as readonly string[]).includes(actionToken ?? "")
			? actionToken
			: "status")) as DaemonCommandAction;
	const isActionToken =
		(DAEMON_ACTION_TOKENS as readonly string[]).includes(actionToken ?? "") ||
		(INTERNAL_ACTIONS as readonly string[]).includes(actionToken ?? "");
	const positional = isActionToken ? rest.slice(1) : rest;
	const kinds: DaemonKind[] = [];
	let all = false;
	let json = false;
	let force = false;
	let verbose = false;
	let gracefulTimeoutMs: number | undefined;
	let killTimeoutMs: number | undefined;
	let spawnIfStopped: boolean | undefined;
	let smoke = false;
	let ownerId: string | undefined;
	let agentDir: string | undefined;
	for (let i = 0; i < positional.length; i++) {
		const arg = positional[i];
		if (arg === "--all") all = true;
		else if (arg === "--json") json = true;
		else if (arg === "--force") force = true;
		else if (arg === "--verbose" || arg === "-v") verbose = true;
		else if (arg === "--spawn-if-stopped") spawnIfStopped = true;
		else if (arg === "--smoke") smoke = true;
		else if (arg === "--owner-id") ownerId = positional[++i];
		else if (arg === "--agent-dir") agentDir = positional[++i];
		else if (arg === "--graceful-timeout-ms") gracefulTimeoutMs = Number.parseInt(positional[++i], 10);
		else if (arg === "--kill-timeout-ms") killTimeoutMs = Number.parseInt(positional[++i], 10);
		else if (!arg.startsWith("--")) kinds.push(arg as DaemonKind);
	}
	return {
		action,
		kinds,
		all,
		json,
		force,
		verbose,
		gracefulTimeoutMs,
		killTimeoutMs,
		spawnIfStopped,
		smoke,
		ownerId,
		agentDir,
	};
}
export async function runDaemonCommand(cmd: DaemonCommandArgs, deps: DaemonCommandDeps = {}): Promise<void> {
	if (isDaemonInternalAction(cmd.action)) {
		const ownerId = requireDaemonInternalOwnerId(cmd.ownerId ? ["--owner-id", cmd.ownerId] : []);
		const args = [
			...(cmd.smoke ? ["--smoke"] : []),
			"--owner-id",
			ownerId,
			...(cmd.agentDir ? ["--agent-dir", cmd.agentDir] : []),
		];
		await runChatDaemonInternal(cmd.action === "discord-internal" ? "discord" : "slack", args);
		return;
	}
	const unknownKinds = cmd.kinds.filter(kind => !(KNOWN_KINDS as readonly string[]).includes(kind));
	if (unknownKinds.length > 0) throw new UnknownDaemonKindError(unknownKinds, KNOWN_KINDS);
	// Settings and controller construction failures are NOT an availability
	// condition. Malformed configuration, permission/IO errors, and programming
	// errors are permanent and each needs its own root cause: collapsing them into
	// `unavailable` tells an operator (or an AI caller) to retry a failure that
	// will never succeed. Let them propagate to the normal CLI error rendering,
	// which is the pre-existing contract for this path.
	const settings = deps.settings ?? (await Settings.init());
	const controllers: BuiltInDaemonController[] =
		deps.controllers ?? selectDaemonControllers(settings, cmd.kinds, cmd.all);

	if (cmd.action === "list" || cmd.action === "status") {
		const statusResults = await Promise.allSettled(controllers.map(controller => controller.status()));
		const statuses: DaemonStatus[] = [];
		const failedTargets: PublicDaemonTargetOutcome[] = [];
		for (const [index, result] of statusResults.entries()) {
			if (result.status === "fulfilled") statuses.push(result.value);
			else failedTargets.push({ kind: controllers[index]!.kind, outcome: "unknown" });
		}
		if (failedTargets.length > 0) {
			throw new PublicCommandFailure({
				kind: "daemon_mixed",
				proof: "pre-effect",
				targets: failedTargets,
				partialStatuses: statuses,
			});
		}
		if (statuses.length > 0) {
			const writeStdout = deps.writeStdout ?? ((text: string) => void process.stdout.write(text));
			if (cmd.json) writeStdout(`${JSON.stringify(statuses, null, 2)}\n`);
			else writeStdout(`${statuses.map(s => formatDaemonStatus(s, { verbose: cmd.verbose })).join("\n")}\n`);
		}
		return;
	}

	const opts: DaemonOperationOptions = {
		gracefulTimeoutMs: cmd.gracefulTimeoutMs,
		killTimeoutMs: cmd.killTimeoutMs,
		force: cmd.force,
		spawnIfStopped: cmd.spawnIfStopped,
		allowDisabledNoop: cmd.allowDisabledNoop,
	};
	const results: DaemonOperationResult[] = [];
	const targets: PublicDaemonTargetOutcome[] = [];
	for (const [index, controller] of controllers.entries()) {
		let result: DaemonOperationResult;
		try {
			result = cmd.action === "restart" ? await controller.reload(opts) : await controller.stop(opts);
		} catch {
			targets.push({ kind: controller.kind, outcome: "unknown" });
			for (const pending of controllers.slice(index + 1))
				targets.push({ kind: pending.kind, outcome: "not-applied" });
			// Completed targets keep their full results: the envelope warns against
			// replaying applied mutations, so it must carry the resulting state the
			// caller has to reconcile against.
			throw new PublicCommandFailure({ kind: "daemon_mixed", targets, partialResults: results });
		}
		results.push(result);
		targets.push({ kind: controller.kind, outcome: daemonOperationOutcome(result) });
	}
	const failed = results.some(result => !result.ok);
	if (failed && !deps.setExitCode)
		throw new PublicCommandFailure({ kind: "daemon_mixed", targets, partialResults: results });
	deps.onResults?.(results);
	const writeStdout = deps.writeStdout ?? ((text: string) => void process.stdout.write(text));
	if (cmd.json) {
		const presentation = results.map(result => {
			if (result.action !== "stop") return result;
			const stripStatus = (status: DaemonStatus | undefined): DaemonStatus | undefined => {
				if (!status || status.runtime.warning !== COMPILED_RELOAD_WARNING) return status;
				const { warning: _warning, ...runtime } = status.runtime;
				return { ...status, runtime };
			};
			return {
				...result,
				warnings: daemonResultWarnings(result),
				...(result.before ? { before: stripStatus(result.before) } : {}),
				...(result.after ? { after: stripStatus(result.after) } : {}),
			};
		});
		writeStdout(`${JSON.stringify(presentation, null, 2)}\n`);
	} else {
		writeStdout(`${results.map(formatDaemonResult).join("\n")}\n`);
	}
	if (failed) deps.setExitCode?.(1);
}
