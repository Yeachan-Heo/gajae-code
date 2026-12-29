/**
 * Root command for the coding agent CLI.
 */

import { APP_NAME, getAgentDir, getProjectDir, setProjectDir, VERSION } from "@gajae-code/utils";
import { Args, Command } from "@gajae-code/utils/cli";
import { assertLocalLaunchArgs, type Args as LaunchArgs, parseArgs } from "../cli/args";
import { ROOT_LAUNCH_FLAGS } from "../cli/root-flags";
import { asConfigDirectoryError, ConfigDirectoryError } from "../config/machine-identity";
import { writeCoordinatorAtomic } from "../coordinator-mcp/durability";
import {
	type GjcLaunchWorktreePlan,
	LaunchWorktreeRefusal,
	type PreparedLaunchWorktree,
	parseLaunchWorktreeMode,
	planLaunchWorktree,
	prepareLaunchWorktree,
} from "../gjc-runtime/launch-worktree";
import { type LaunchWorktreeReservation, reserveLaunchWorktree } from "../gjc-runtime/launch-worktree-reservation";
import {
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
	GJC_TMUX_OWNER_GENERATION_ENV,
} from "../gjc-runtime/session-state-sidecar";
import { assertMasterLaunchArgs } from "../master-mode/context";
import { prepareAcpTerminalAuthArgs } from "../modes/acp/terminal-auth";
import { type IndexedSession, SessionIndex } from "../sdk/broker/session-index";
import { worktreeOccupant } from "../sdk/broker/worktree-occupancy";
import type { AuthStorage } from "../session/auth-storage";
import { isConfinementSupported } from "../session/session-confinement";
import { sandboxExecAvailable } from "../tools/confine-sandbox";

export async function persistCoordinatorLaunchFailure(
	error: unknown,
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const stateFile = env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]?.trim();
	if (!stateFile) return;
	const message = error instanceof Error ? error.message : String(error);
	const code = message.split(":", 1)[0] || "launch_failed";
	const now = new Date().toISOString();
	const payload = {
		schema_version: 1,
		session_id: env[GJC_COORDINATOR_SESSION_ID_ENV]?.trim() || null,
		state: "errored",
		ready_for_input: false,
		updated_at: now,
		current_turn_id: null,
		last_turn_id: null,
		live: false,
		reason: code,
		source: "agent_session_event",
		event: "launch_error",
		cwd,
		session_file: null,
		final_response: {
			text: message,
			format: "markdown",
			source: "launch_error",
			artifact_path: null,
			truncated: false,
		},
		error: { code, message, recoverable: true },
		...(env[GJC_COORDINATOR_SESSION_ID_ENV]?.trim()
			? { owner_generation: env[GJC_TMUX_OWNER_GENERATION_ENV] ?? null }
			: {}),
	};
	await writeCoordinatorAtomic(stateFile, `${JSON.stringify(payload, null, 2)}\n`);
}

function worktreeInUseError(worktreePath: string, occupant?: string): LaunchWorktreeRefusal {
	const holder = occupant ? `session ${occupant}` : "another launch";
	return new LaunchWorktreeRefusal(
		`worktree_in_use:${worktreePath} is already held by ${holder}. ` +
			"Use gjc --worktree <name> for a separate checkout, or stop that session.",
	);
}

async function reserveLaunchWorktreeOrFail(agentDir: string, worktreePath: string): Promise<LaunchWorktreeReservation> {
	const reservation = await reserveLaunchWorktree(agentDir, worktreePath).catch(error => {
		throw asConfigDirectoryError(error, agentDir) ?? error;
	});
	if (!reservation) throw worktreeInUseError(worktreePath);
	return reservation;
}

/** Test seam for the path-keyed atomic reservation. */
export async function reserveLaunchWorktreeForTest(
	agentDir: string,
	worktreePath: string,
): Promise<LaunchWorktreeReservation> {
	return await reserveLaunchWorktreeOrFail(agentDir, worktreePath);
}

async function assertLaunchWorktreeUnoccupied(worktree: GjcLaunchWorktreePlan | { enabled: false }): Promise<void> {
	if (!worktree.enabled) return;
	let sessions: readonly IndexedSession[];
	try {
		sessions = (await new SessionIndex(getAgentDir()).open()).listSessionIdentities();
	} catch {
		throw new Error(`worktree_occupancy_unavailable:${worktree.worktreePath}`);
	}
	const occupant = worktreeOccupant(sessions, worktree.worktreePath);
	if (occupant) throw worktreeInUseError(worktree.worktreePath, occupant);
}

async function reserveLaunchWorktreePreflight(
	worktree: GjcLaunchWorktreePlan | { enabled: false },
): Promise<LaunchWorktreeReservation | undefined> {
	if (!worktree.enabled) return undefined;
	const reservation = await reserveLaunchWorktreeOrFail(getAgentDir(), worktree.worktreePath);
	try {
		await assertLaunchWorktreeUnoccupied(worktree);
		return reservation;
	} catch (error) {
		await reservation.release();
		throw error;
	}
}

function shouldConsiderDefaultTmuxLaunch(parsed: LaunchArgs, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.GJC_TMUX_LAUNCHED === "1") return false;
	const rawPolicy = env.GJC_LAUNCH_POLICY?.trim().toLowerCase();
	if (rawPolicy === "direct") return false;
	if (rawPolicy !== "tmux" && (env.GJC_NO_TMUX === "1" || env.GJC_NO_TMUX === "true")) return false;
	const interactiveRoot =
		Boolean(process.stdin.isTTY) &&
		Boolean(process.stdout.isTTY) &&
		!parsed.help &&
		!parsed.version &&
		!parsed.print &&
		parsed.mode === undefined &&
		parsed.export === undefined &&
		parsed.listModels === undefined;
	if (!interactiveRoot) return false;
	return parsed.tmux === true || Boolean(env.TMUX && env.TMUX_PANE?.trim());
}

export default class Index extends Command {
	static description = "Red-claw AI coding assistant";
	static hidden = true;

	static args = {
		messages: Args.string({
			description: "Messages to send (prefix files with @)",
			required: false,
			multiple: true,
		}),
	};

	static flags = ROOT_LAUNCH_FLAGS;

	static examples = [
		`# Interactive mode\n  ${APP_NAME}`,
		`# Interactive mode with initial prompt\n  ${APP_NAME} "List all .ts files in src/"`,
		`# Include files in initial message\n  ${APP_NAME} @prompt.md @image.png "What color is the sky?"`,
		`# Non-interactive mode (process and exit)\n  ${APP_NAME} -p "List all .ts files in src/"`,
		`# Continue previous session\n  ${APP_NAME} --continue "What did we discuss?"`,
		`# Launch in a sibling git worktree\n  ${APP_NAME} --worktree`,
		`# Use different model (fuzzy matching)\n  ${APP_NAME} --model opus "Help me refactor this code"`,
		`# Limit model cycling to specific models\n  ${APP_NAME} --models claude-sonnet,claude-haiku,gpt-4o`,
		`# Pin a stored credential for this session\n  ${APP_NAME} --credential email:me@example.com`,
		`# Prefer a stored credential, falling back on quota limits\n  ${APP_NAME} --prefer-credential id:15`,
		`# Activate a model profile for this session\n  ${APP_NAME} --mpreset codex-medium`,
		`# Persist a model profile as the default\n  ${APP_NAME} --mpreset opencodego --default`,
		`# Export a session file to HTML\n  ${APP_NAME} --export ~/.gjc/agent/sessions/v2-<scope>/session.jsonl`,
		`# Use an explicit session storage directory\n  ${APP_NAME} --session-dir ./sessions`,
		`# Confine a session to this directory and keep it out of ordinary resume\n  ${APP_NAME} --confine`,
		`# Resume that confined session (the same flag is required)\n  ${APP_NAME} --confine --continue`,
		`# Confine a session with outbound internet but no loopback or listening\n  ${APP_NAME} --confine --confine-network internet`,
	];

	static strict = false;

	async run(): Promise<void> {
		const { args } = prepareAcpTerminalAuthArgs(this.argv);
		const parsed = parseArgs([...args], "deferred");
		if (parsed.mode !== "acp") assertLocalLaunchArgs(parsed);
		assertMasterLaunchArgs(parsed);
		if (parsed.version && !parsed.confine) {
			process.stdout.write(`${VERSION}\n`);
			return;
		}
		// Let the root command report unsupported confinement before reserving a worktree or starting tmux.
		if (
			parsed.help ||
			parsed.version ||
			(parsed.confine &&
				(!(isConfinementSupported() && sandboxExecAvailable()) ||
					parsed.mode === "acp" ||
					parseLaunchWorktreeMode(args).mode.enabled))
		) {
			const { runRootCommand } = await import("../main");
			await runRootCommand(parsed, args);
			return;
		}
		// The launch failure record and the tmux launch below read GJC_* coordinator and
		// tmux values, which a confined root's dotenv must not supply.
		const confineEnvRefusal = parsed.confine ? (await import("../main")).confineLaunchEnvRefusal() : undefined;
		if (confineEnvRefusal) {
			process.stderr.write(`${confineEnvRefusal}\n`);
			process.exitCode = 1;
			return;
		}

		const launchProjectDir = process.cwd();
		let launch: PreparedLaunchWorktree;
		let reservation: LaunchWorktreeReservation | undefined;
		try {
			const plannedWorktree = planLaunchWorktree(process.cwd(), parseLaunchWorktreeMode(args).mode);
			reservation = await reserveLaunchWorktreePreflight(plannedWorktree);
			launch = prepareLaunchWorktree(process.cwd(), args);
		} catch (error) {
			await reservation?.release();
			if (error instanceof ConfigDirectoryError) {
				process.stderr.write(`${error.operatorMessage}\n`);
				process.exitCode = 1;
				await persistCoordinatorLaunchFailure(error.operatorMessage, process.cwd());
				return;
			}
			await persistCoordinatorLaunchFailure(error, process.cwd());
			if (!(error instanceof LaunchWorktreeRefusal)) throw error;
			process.stderr.write(`${error.message}\n`);
			process.exitCode = 1;
			return;
		}
		try {
			if (launch.worktree.enabled) {
				process.chdir(launch.cwd);
				setProjectDir(launch.cwd);
			}
			const launchParsed = parseArgs(launch.args, "deferred");
			if (launchParsed.mode !== "acp") assertLocalLaunchArgs(launchParsed);
			assertMasterLaunchArgs(launchParsed);
			if (shouldConsiderDefaultTmuxLaunch(launchParsed)) {
				const { launchDefaultTmuxIfNeeded } = await import("../gjc-runtime/launch-tmux");
				if (
					launchDefaultTmuxIfNeeded({
						parsed: launchParsed,
						rawArgs: launch.args,
						cwd: launch.cwd,
						worktreeBranch:
							launch.worktree.enabled && !launch.worktree.detached ? launch.worktree.branchName : null,
						project: launch.cwd,
						launchProjectDir: launch.worktree.enabled ? launchProjectDir : undefined,
					})
				)
					return;
			}
			// Fast path: `--list-models` (and `gjc models`) never runs an agent session,
			// TUI, MCP servers, or edit tools, so avoid loading `main.ts` and the session graph.
			if (launchParsed.listModels !== undefined && !launchParsed.confine) {
				const [
					{ discoverAuthStorage },
					{ resolveStartupAuthConfig },
					{ ModelRegistry },
					{ runListModelsCommand },
					{ BUNDLED_GROK_BUILD_EXTENSION_ID, getBundledGrokBuildExtensionFactory },
				] = await Promise.all([
					import("../session/discover-auth-storage"),
					import("../session/startup-auth-config"),
					import("../config/model-registry"),
					import("../cli/list-models"),
					import("../defaults/gjc-grok-cli"),
				]);
				const agentDir = getAgentDir();
				const startupAuthConfig = await resolveStartupAuthConfig(agentDir);
				let authStorage: AuthStorage;
				try {
					authStorage = await discoverAuthStorage(agentDir, startupAuthConfig);
				} catch (error) {
					if (!(error instanceof ConfigDirectoryError)) throw error;
					process.stderr.write(`${error.operatorMessage}\n`);
					process.exitCode = 1;
					return;
				}
				const modelRegistry = new ModelRegistry(authStorage);
				try {
					await modelRegistry.refresh("online-if-uncached");
					const searchPattern = typeof launchParsed.listModels === "string" ? launchParsed.listModels : undefined;
					await runListModelsCommand({
						modelRegistry,
						cwd: getProjectDir(),
						extensionFactories: [
							{
								factory: getBundledGrokBuildExtensionFactory(),
								name: BUNDLED_GROK_BUILD_EXTENSION_ID,
								provideCodingAgentModule: false,
							},
						],
						settingsExtensions: [],
						disabledExtensionIds: [],
						disableExtensionDiscovery: true,
						searchPattern,
					});
				} finally {
					modelRegistry.dispose();
					authStorage.close();
				}
				process.exit(0);
			}
			if (launchParsed.export && !launchParsed.confine) {
				try {
					const { exportFromFile } = await import("../export/html");
					const outputPath = launchParsed.messages.length > 0 ? launchParsed.messages[0] : undefined;
					const result = await exportFromFile(launchParsed.export, outputPath);
					process.stdout.write(`Exported to: ${result}\n`);
				} catch (error: unknown) {
					const message = error instanceof Error ? error.message : "Failed to export session";
					process.stderr.write(`Error: ${message}\n`);
					process.exitCode = 1;
				}
				return;
			}
			const { runRootCommand } = await import("../main");
			await runRootCommand(launchParsed, launch.args);
		} finally {
			await reservation?.release();
		}
	}
}
