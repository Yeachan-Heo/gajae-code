/**
 * Setup CLI command handler.
 *
 * Handles `gjc setup [component]` to install the normal defaults or optional feature dependencies.
 */

import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { AuthStorage, SqliteAuthCredentialStore } from "@gajae-code/ai/core";
import { $which, APP_NAME, getAgentDbPath, getPythonEnvDir } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { $ } from "bun";
import chalk from "chalk";
import { installDefaultGjcDefinitions } from "../defaults/gjc-defaults";
import {
	getDefaultCodexHooksPath,
	mergeGjcManagedCodexHooksConfig,
	readGjcManagedCodexHooksStatus,
} from "../hooks/codex-native-hooks-config";
import { theme } from "../modes/theme/theme";
import {
	type AnthropicCredentialBaseUrlResolver,
	formatCredentialAutoImportResult,
	runExternalCredentialAutoImport,
} from "../setup/credential-auto-import";
import {
	formatDiscoverySummary,
	getAutoImportOAuthCredentialSkips,
	isAutoImportOAuthCredential,
} from "../setup/credential-import";
import {
	formatHermesSetupResult,
	type HermesSetupFlags,
	hermesSetupExitCode,
	runHermesSetup,
} from "../setup/hermes-setup";
import { buildHostPluginSetup, formatHostPluginSetup, type HostPluginKind } from "../setup/host-plugin-setup";
import type { PaseoSetupFlags, PaseoSetupOutcome } from "../setup/paseo/paseo-setup";
import { checkExitCode } from "../setup/paseo/result-types";
import {
	addApiCompatibleProvider,
	commitProviderSetupRename,
	formatProviderPresetList,
	formatProviderSetupResult,
	type ProviderSetupRenameCleanup,
	parseProviderCompatibility,
	resolveAnthropicCredentialBaseUrlForSetup,
} from "../setup/provider-onboarding";
import { installPythonWhisper } from "../stt/downloader";
import { resolvePython } from "../stt/transcriber";

export type SetupComponent =
	| "claude"
	| "codex"
	| "credentials"
	| "defaults"
	| "hermes"
	| "hooks"
	| "paseo"
	| "provider"
	| "python"
	| "stt";

export interface SetupCommandArgs {
	component: SetupComponent;
	flags: {
		json?: boolean;
		check?: boolean;
		force?: boolean;
		preset?: string;
		compat?: string;
		provider?: string;
		baseUrl?: string;
		apiKeyEnv?: string;
		model?: string[];
		discover?: boolean;
		modelsPath?: string;
		smoke?: boolean;
		install?: boolean;
		root?: string[];
		repo?: string;
		profile?: string;
		sessionCommand?: string;
		remove?: boolean;
		mpreset?: string;
		noWorktree?: boolean;
		worktreeName?: string;
		requireWorktree?: boolean;
		stateRoot?: string;
		codingAgentDir?: string;
		mutation?: string[];
		artifactByteCap?: string;
		serverKey?: string;
		gjcCommand?: string;
		target?: string;
		profileDir?: string;
		timeout?: string;
		connectTimeout?: string;
		yes?: boolean;
		dryRun?: boolean;
		keychain?: boolean;
	};
}

const VALID_COMPONENTS: SetupComponent[] = [
	"claude",
	"codex",
	"credentials",
	"defaults",
	"hermes",
	"hooks",
	"paseo",
	"provider",
	"python",
	"stt",
];

/**
 * Flags introduced by the `paseo` component.
 *
 * Deliberately narrow: `--check`, `--json`, and `--force` are pre-existing
 * shared setup flags and are NOT relabeled here, so no other component's
 * behavior changes.
 */
const PASEO_ONLY_FLAGS: readonly (keyof SetupCommandArgs["flags"])[] = ["remove", "mpreset"];
const HERMES_ONLY_FLAGS: readonly (keyof SetupCommandArgs["flags"])[] = [
	"smoke",
	"install",
	"sessionCommand",
	"noWorktree",
	"worktreeName",
	"requireWorktree",
	"stateRoot",
	"codingAgentDir",
	"mutation",
	"artifactByteCap",
	"serverKey",
	"gjcCommand",
	"target",
	"profile",
	"profileDir",
	"timeout",
	"connectTimeout",
];

function rejectHermesFlagsOutsideHermes(component: SetupComponent, flags: SetupCommandArgs["flags"]): void {
	if (component === "hermes") return;
	const offending = HERMES_ONLY_FLAGS.filter(flag => flags[flag] !== undefined);
	if (offending.length === 0) return;
	const flagList = offending.map(flag => `--${flag.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`);
	process.stderr.write(`${chalk.red(`${flagList.join(", ")} require the explicit \`hermes\` component.`)}\n`);
	process.stderr.write(`${chalk.dim(`Run: ${APP_NAME} setup hermes ${flagList.join(" ")}`)}\n`);
	process.exit(1);
}

function rejectPaseoFlagsOutsidePaseo(component: SetupComponent, flags: SetupCommandArgs["flags"]): void {
	if (component === "paseo") return;
	const offending = PASEO_ONLY_FLAGS.filter(flag => flags[flag] !== undefined);
	if (offending.length === 0) return;
	const flagList = offending.map(flag => `--${flag}`);
	process.stderr.write(`${chalk.red(`${flagList.join(", ")} require the explicit \`paseo\` component.`)}\n`);
	process.stderr.write(`${chalk.dim(`Run: ${APP_NAME} setup paseo ${flagList.join(" ")}`)}\n`);
	process.exit(1);
}

function hasProviderSetupFlags(flags: SetupCommandArgs["flags"]): boolean {
	return (
		flags.compat !== undefined ||
		flags.preset !== undefined ||
		flags.provider !== undefined ||
		flags.baseUrl !== undefined ||
		flags.apiKeyEnv !== undefined ||
		flags.model !== undefined ||
		flags.discover !== undefined ||
		flags.modelsPath !== undefined
	);
}

function rejectProviderFlagsOutsideProvider(component: SetupComponent, flags: SetupCommandArgs["flags"]): void {
	if (component === "provider" || !hasProviderSetupFlags(flags)) {
		return;
	}
	console.error(chalk.red("Provider setup flags require the explicit `provider` component."));
	console.error(
		chalk.dim(
			`Run: ${APP_NAME} setup provider --preset <id> (see --help for presets) or ${APP_NAME} setup provider --compat <openai|anthropic> --provider <id> --base-url <url> --api-key-env <ENV> --model <id>`,
		),
	);
	process.exit(1);
}

const MANAGED_PYTHON_ENV = getPythonEnvDir();

/**
 * Parse setup subcommand arguments.
 * Returns undefined if not a setup command.
 */
export function parseSetupArgs(args: string[]): SetupCommandArgs | undefined {
	if (args.length === 0 || args[0] !== "setup") {
		return undefined;
	}

	let component: SetupComponent = "defaults";
	let componentSeen = false;
	const flags: SetupCommandArgs["flags"] = {};
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			flags.json = true;
		} else if (arg === "--check" || arg === "-c") {
			flags.check = true;
		} else if (arg === "--force" || arg === "-f") {
			flags.force = true;
		} else if (arg === "--smoke") {
			flags.smoke = true;
		} else if (arg === "--install") {
			flags.install = true;
		} else if (arg === "--yes" || arg === "-y") {
			flags.yes = true;
		} else if (arg === "--dry-run") {
			flags.dryRun = true;
		} else if (arg === "--keychain") {
			flags.keychain = true;
		} else if (arg === "--root") {
			flags.root = [...(flags.root ?? []), args[++i] ?? ""];
		} else if (arg === "--repo") {
			flags.repo = args[++i];
		} else if (arg === "--profile") {
			flags.profile = args[++i];
		} else if (arg === "--session-command") {
			flags.sessionCommand = args[++i];
		} else if (arg === "--no-worktree") {
			flags.noWorktree = true;
		} else if (arg === "--worktree-name") {
			flags.worktreeName = args[++i];
		} else if (arg === "--require-worktree") {
			flags.requireWorktree = true;
		} else if (arg === "--state-root") {
			flags.stateRoot = args[++i];
		} else if (arg === "--coding-agent-dir") {
			flags.codingAgentDir = args[++i];
		} else if (arg === "--mutation") {
			flags.mutation = [...(flags.mutation ?? []), args[++i] ?? ""];
		} else if (arg === "--artifact-byte-cap") {
			flags.artifactByteCap = args[++i];
		} else if (arg === "--server-key") {
			flags.serverKey = args[++i];
		} else if (arg === "--gjc-command") {
			flags.gjcCommand = args[++i];
		} else if (arg === "--timeout") {
			flags.timeout = args[++i] ?? "";
		} else if (arg === "--connect-timeout") {
			flags.connectTimeout = args[++i] ?? "";
		} else if (arg === "--target") {
			flags.target = args[++i];
		} else if (arg === "--profile-dir") {
			flags.profileDir = args[++i];
		} else if (arg === "--compat") {
			flags.compat = args[++i];
		} else if (arg === "--preset") {
			flags.preset = args[++i];
		} else if (arg === "--provider") {
			flags.provider = args[++i];
		} else if (arg === "--base-url") {
			flags.baseUrl = args[++i];
		} else if (arg === "--api-key") {
			console.error(chalk.red("Provider setup rejects raw --api-key values; use --api-key-env <ENV> instead."));
			process.exit(1);
		} else if (arg === "--api-key-env") {
			flags.apiKeyEnv = args[++i];
		} else if (arg === "--model" || arg === "--models") {
			flags.model = [...(flags.model ?? []), args[++i] ?? ""];
		} else if (arg === "--discover") {
			flags.discover = true;
		} else if (arg === "--models-path") {
			flags.modelsPath = args[++i];
		} else if (arg === "--remove") {
			flags.remove = true;
		} else if (arg === "--mpreset") {
			flags.mpreset = args[++i];
		} else if (!componentSeen && VALID_COMPONENTS.includes(arg as SetupComponent)) {
			component = arg as SetupComponent;
			componentSeen = true;
		} else {
			console.error(chalk.red(`Unknown setup argument: ${arg}`));
			console.error(`Valid components: ${VALID_COMPONENTS.join(", ")}`);
			process.exit(1);
		}
	}

	rejectProviderFlagsOutsideProvider(component, flags);
	rejectPaseoFlagsOutsidePaseo(component, flags);
	rejectHermesFlagsOutsideHermes(component, flags);

	return {
		component,
		flags,
	};
}

interface PythonCheckResult {
	available: boolean;
	pythonPath?: string;
	usingManagedEnv?: boolean;
	managedEnvPath?: string;
}

function managedPythonPath(): string {
	return process.platform === "win32"
		? path.join(MANAGED_PYTHON_ENV, "Scripts", "python.exe")
		: path.join(MANAGED_PYTHON_ENV, "bin", "python");
}

/**
 * Check Python environment and kernel dependencies.
 */
async function checkPythonSetup(): Promise<PythonCheckResult> {
	const result: PythonCheckResult = {
		available: false,
		managedEnvPath: MANAGED_PYTHON_ENV,
	};

	const systemPythonPath = $which("python") ?? $which("python3");
	const managedPath = managedPythonPath();
	const hasManagedEnv = await Bun.file(managedPath).exists();

	const pythonPath = systemPythonPath ?? (hasManagedEnv ? managedPath : undefined);
	if (!pythonPath) {
		return result;
	}
	const probe = await $`${pythonPath} -c "import sys;sys.exit(0)"`.env(projectSafeSpawnEnv()).quiet().nothrow();
	result.pythonPath = pythonPath;
	result.available = probe.exitCode === 0;
	result.usingManagedEnv = pythonPath === managedPath;
	return result;
}

/**
 * Install Python packages using uv (preferred) or pip.
 */
// Python installation helper removed: the subprocess runner has no Python
// package dependencies beyond a working interpreter. `gjc setup python --check`
// remains as a probe; users install optional libs (pandas, matplotlib, ...)
// directly via pip or the in-process `%pip` magic.

/**
 * Run the setup command.
 */
export async function runSetupCommand(cmd: SetupCommandArgs): Promise<void> {
	rejectProviderFlagsOutsideProvider(cmd.component, cmd.flags);
	rejectPaseoFlagsOutsidePaseo(cmd.component, cmd.flags);
	rejectHermesFlagsOutsideHermes(cmd.component, cmd.flags);
	switch (cmd.component) {
		case "claude":
			handleHostPluginSetup("claude", cmd.flags);
			break;
		case "codex":
			handleHostPluginSetup("codex", cmd.flags);
			break;
		case "defaults":
			await handleDefaultsSetup(cmd.flags);
			break;
		case "hermes":
			await handleHermesSetup(cmd.flags);
			break;
		case "hooks":
			await handleHooksSetup(cmd.flags);
			break;
		case "paseo":
			await handlePaseoSetup(cmd.flags);
			break;
		case "provider":
			await handleProviderSetup(cmd.flags);
			break;
		case "python":
			await handlePythonSetup(cmd.flags);
			break;
		case "stt":
			await handleSttSetup(cmd.flags);
			break;
		case "credentials":
			await handleCredentialsSetup(cmd.flags);
			break;
	}
}

async function handleHermesSetup(flags: HermesSetupFlags): Promise<void> {
	try {
		const result = await runHermesSetup(flags);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else {
			process.stdout.write(
				`${result.ok ? chalk.green(`${theme.status.success} Hermes MCP setup ready`) : chalk.red(`${theme.status.error} Hermes MCP setup check failed`)}\n`,
			);
			process.stdout.write(`${chalk.dim(formatHermesSetupResult(result))}\n`);
		}
		if (!result.ok) process.exit(4);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
		} else {
			process.stderr.write(`${chalk.red(`${theme.status.error} Hermes MCP setup failed`)}\n`);
			process.stderr.write(`${chalk.dim(message)}\n`);
		}
		process.exit(hermesSetupExitCode(error));
	}
}

function handleHostPluginSetup(host: HostPluginKind, flags: SetupCommandArgs["flags"]): void {
	const result = buildHostPluginSetup(host, {
		json: flags.json,
		check: flags.check,
		root: flags.root,
		repo: flags.repo,
	});
	if (flags.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}
	const label = host === "claude" ? "Claude Code" : "Codex";
	process.stdout.write(`${chalk.green(`${theme.status.success} ${label} plugin setup ready`)}\n`);
	process.stdout.write(`${chalk.dim(formatHostPluginSetup(result))}\n`);
}
async function handleProviderSetup(flags: {
	json?: boolean;
	force?: boolean;
	preset?: string;
	compat?: string;
	provider?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	model?: string[];
	modelsPath?: string;
	discover?: boolean;
}): Promise<void> {
	try {
		const missing: string[] = [];
		if (!flags.preset) {
			if (!flags.compat) missing.push("--compat");
			if (!flags.provider) missing.push("--provider");
			if (!flags.baseUrl) missing.push("--base-url");
			if (!flags.apiKeyEnv) missing.push("--api-key-env");
			if ((!flags.model || flags.model.length === 0) && !flags.discover) missing.push("--model or --discover");
		}
		if (missing.length > 0) {
			throw new Error(
				`Missing required provider setup option(s): ${missing.join(", ")}. Or use --preset <preset>.\nAvailable presets:\n${formatProviderPresetList()}`,
			);
		}
		let reloadMarker: ProviderSetupRenameCleanup | undefined;
		try {
			const result = await addApiCompatibleProvider({
				compatibility: flags.compat ? parseProviderCompatibility(flags.compat) : undefined,
				preset: flags.preset,
				providerId: flags.provider,
				baseUrl: flags.baseUrl,
				apiKeyEnv: flags.apiKeyEnv,
				models: flags.model,
				modelsPath: flags.modelsPath,
				force: flags.force,
				discover: flags.discover,
				onConfigRolledBack: () => {
					reloadMarker?.rollback();
				},
				commit: (rename, stagedFile) => {
					if (!stagedFile) throw new Error("Provider setup requires a staged config before rename.");
					reloadMarker = commitProviderSetupRename(rename, stagedFile);
				},
			});
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
				return;
			}
			process.stdout.write(`${chalk.green(`${theme.status.success} Provider configured`)}\n`);
			process.stdout.write(`${chalk.dim(formatProviderSetupResult(result))}\n`);
		} finally {
			reloadMarker?.settled();
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
		} else {
			process.stderr.write(`${chalk.red(`${theme.status.error} Provider setup failed`)}\n`);
			process.stderr.write(`${chalk.dim(message)}\n`);
		}
		process.exit(1);
	}
}

/**
 * Register GJC with Paseo, diagnose that registration, or roll it back.
 *
 * Every write target belongs to another application, so failures are reported
 * rather than worked around: a refusal here means the user's files were left
 * exactly as they were.
 */
/**
 * Paseo setup reaches config/settings -> model-registry/discovery (~0.9s of
 * module evaluation). Load it only for `setup paseo` so every other setup
 * component, notably `setup defaults`, starts without that cost (#5949). Same
 * lazy-loader shape as the `commands` table in cli-main.ts.
 */
const loadPaseoSetup = () => Promise.all([import("../setup/paseo/paseo-setup"), import("../setup/paseo/setup-deps")]);

async function handlePaseoSetup(flags: SetupCommandArgs["flags"]): Promise<void> {
	const paseoFlags: PaseoSetupFlags = {
		check: flags.check,
		json: flags.json,
		force: flags.force,
		remove: flags.remove,
		mpreset: flags.mpreset,
	};
	const [{ PaseoSetupUsageError, runPaseoSetup }, { createDefaultPaseoSetupDependencies }] = await loadPaseoSetup();
	try {
		const outcome = await runPaseoSetup(paseoFlags, createDefaultPaseoSetupDependencies());
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(outcome.result, null, 2)}\n`);
			process.exitCode = paseoExitCode(outcome);
			return;
		}
		writePaseoHumanOutput(outcome);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
		} else {
			process.stderr.write(`${chalk.red(`${theme.status.error} Paseo setup failed`)}\n`);
			process.stderr.write(`${chalk.dim(message)}\n`);
		}
		process.exit(error instanceof PaseoSetupUsageError ? 2 : 1);
	}
}

function paseoExitCode(outcome: PaseoSetupOutcome): number {
	if (outcome.kind === "check") return checkExitCode(outcome.result);
	if (outcome.kind === "install") return outcome.result.outcome === "installed" ? 0 : 1;
	return outcome.result.outcome === "partial-removal" ? 1 : 0;
}

function writePaseoHumanOutput(outcome: PaseoSetupOutcome): void {
	if (outcome.kind === "check") {
		const result = outcome.result;
		switch (result.status) {
			case "drift":
				process.stderr.write(`${chalk.red(`${theme.status.error} Paseo setup has drifted`)}\n`);
				for (const reason of result.reasons) {
					process.stderr.write(`${chalk.dim(`  ${reason.code}: ${reason.subject} -- ${reason.detail}`)}\n`);
				}
				process.exitCode = 1;
				return;
			case "stale":
				process.stdout.write(`${chalk.yellow(`${theme.status.warning} Paseo has not picked up the change yet`)}\n`);
				if (result.guidance) process.stdout.write(`${chalk.dim(result.guidance)}\n`);
				return;
			case "skipped":
				process.stdout.write(`${chalk.green(`${theme.status.success} Paseo setup files are correct`)}\n`);
				process.stdout.write(
					`${chalk.dim("The Paseo daemon did not respond, so its live provider list was not verified.")}\n`,
				);
				return;
			case "pass":
				process.stdout.write(`${chalk.green(`${theme.status.success} GJC is registered with Paseo`)}\n`);
				return;
		}
	}

	if (outcome.kind === "install") {
		if (outcome.result.outcome === "installed") {
			process.stdout.write(`${chalk.green(`${theme.status.success} GJC registered with Paseo`)}\n`);
			for (const entry of outcome.result.changed) process.stdout.write(`${chalk.dim(`  updated ${entry}`)}\n`);
			process.stdout.write(
				`${chalk.dim("Restart the Paseo daemon when convenient so it picks up the new provider.")}\n`,
			);
			return;
		}
		process.stderr.write(`${chalk.red(`${theme.status.error} Paseo setup did not complete`)}\n`);
		process.stderr.write(`${chalk.dim(outcome.result.evidence.detail)}\n`);
		process.exitCode = 1;
		return;
	}

	switch (outcome.result.outcome) {
		case "removed":
			process.stdout.write(`${chalk.green(`${theme.status.success} GJC unregistered from Paseo`)}\n`);
			for (const entry of outcome.result.removed) process.stdout.write(`${chalk.dim(`  reverted ${entry}`)}\n`);
			return;
		case "nothing-to-remove":
			process.stdout.write(`${chalk.dim("GJC has nothing recorded to remove from Paseo.")}\n`);
			return;
		case "partial-removal":
			process.stderr.write(`${chalk.red(`${theme.status.error} Paseo removal did not complete`)}\n`);
			process.stderr.write(`${chalk.dim(outcome.result.evidence.detail)}\n`);
			process.exitCode = 1;
			return;
	}
}

async function handleHooksSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const hooksPath = getDefaultCodexHooksPath();
	const existingContent = await Bun.file(hooksPath)
		.text()
		.catch(() => null);
	const status = readGjcManagedCodexHooksStatus(existingContent, hooksPath);

	if (flags.check) {
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
			if (!status.installed) process.exit(1);
			return;
		}
		if (!status.installed) {
			process.stderr.write(`${chalk.red(`${theme.status.error} GJC native Codex hooks are not fully installed`)}\n`);
			process.stderr.write(`${chalk.dim(`Target: ${hooksPath}`)}\n`);
			process.stderr.write(`${chalk.dim(`Missing events: ${status.missingEvents.join(", ")}`)}\n`);
			process.exit(1);
		}
		process.stdout.write(`${chalk.green(`${theme.status.success} GJC native Codex hooks are installed`)}\n`);
		process.stdout.write(`${chalk.dim(`Target: ${hooksPath}`)}\n`);
		return;
	}

	const merged = mergeGjcManagedCodexHooksConfig(existingContent);
	await Bun.write(hooksPath, merged.content);
	const installed = readGjcManagedCodexHooksStatus(merged.content, hooksPath);

	if (flags.json) {
		process.stdout.write(`${JSON.stringify({ ...installed, changed: merged.changed }, null, 2)}\n`);
		return;
	}

	process.stdout.write(`${chalk.green(`${theme.status.success} GJC native Codex hooks installed`)}\n`);
	process.stdout.write(`${chalk.dim(`Target: ${hooksPath}`)}\n`);
	process.stdout.write(
		`${chalk.dim(`Managed events: UserPromptSubmit, Stop; changed: ${merged.changed ? "yes" : "no"}`)}\n`,
	);
}
async function handleDefaultsSetup(flags: { json?: boolean; check?: boolean; force?: boolean }): Promise<void> {
	const result = await installDefaultGjcDefinitions({ check: flags.check, force: flags.force });
	const hasCheckFailure = result.missing > 0 || result.different > 0;
	const inspectGuidance = `Inspect bundled skills with: ${APP_NAME} skills list; read one with: ${APP_NAME} skills read ralplan`;

	if (flags.json) {
		console.log(JSON.stringify(result, null, 2));
		if (flags.check && hasCheckFailure) process.exit(1);
		return;
	}

	if (flags.check) {
		if (hasCheckFailure) {
			console.error(chalk.red(`${theme.status.error} Default GJC workflow skills are not fully installed`));
			console.error(chalk.dim(`Target: ${result.targetRoot}`));
			console.error(
				chalk.dim(`Missing: ${result.missing}; different: ${result.different}; matching: ${result.matching}`),
			);
			console.error(chalk.dim(inspectGuidance));
			console.error(
				chalk.dim(
					`Compare embedded defaults before overwriting local files with: ${APP_NAME} setup defaults --force`,
				),
			);
			process.exit(1);
		}
		console.log(chalk.green(`${theme.status.success} Default GJC workflow skills are installed`));
		console.log(chalk.dim(`Target: ${result.targetRoot}`));
		console.log(chalk.dim(inspectGuidance));
		return;
	}

	console.log(chalk.green(`${theme.status.success} Default GJC workflow skills installed`));
	console.log(chalk.dim(`Target: ${result.targetRoot}`));
	console.log(chalk.dim(`Written: ${result.written}; skipped: ${result.skipped}`));
	console.log(chalk.dim(inspectGuidance));
	const quarantined = result.retired.filter(entry => entry.status === "quarantined");
	for (const entry of quarantined) {
		console.log(
			chalk.dim(
				`Retired: \`${entry.name}\` is no longer a bundled workflow skill; moved to ${entry.quarantinedTo} so it is no longer discoverable.`,
			),
		);
	}
	if (result.skipped > 0 && !flags.force) {
		console.log(
			chalk.dim(
				`Existing local default workflow skill files were preserved. Use ${APP_NAME} setup defaults --force to overwrite them intentionally.`,
			),
		);
	}
}

async function handlePythonSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const check = await checkPythonSetup();

	if (flags.json) {
		console.log(JSON.stringify(check, null, 2));
		if (!check.available) process.exit(1);
		return;
	}

	if (!check.pythonPath) {
		console.error(chalk.red(`${theme.status.error} Python not found`));
		console.error(chalk.dim("Install Python 3.8+ and ensure it's in your PATH"));
		process.exit(1);
	}

	console.log(chalk.dim(`Python: ${check.pythonPath}`));
	if (check.usingManagedEnv) {
		console.log(chalk.dim(`Using managed environment: ${check.managedEnvPath}`));
	}

	if (check.available) {
		console.log(chalk.green(`\n${theme.status.success} Python execution is ready`));
		return;
	}

	console.error(chalk.red(`\n${theme.status.error} Python interpreter reported failure`));
	process.exit(1);
}

async function handleSttSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const { checkDependencies, formatDependencyStatus, formatSTTUsage } = await import("../stt/setup");
	const status = await checkDependencies();

	if (flags.json) {
		console.log(JSON.stringify(status, null, 2));
		if (!status.recorder.available || !status.python.available || !status.whisper.available) process.exit(1);
		return;
	}

	console.log(formatDependencyStatus(status));

	if (status.recorder.available && status.python.available && status.whisper.available) {
		console.log(chalk.green(`\n${theme.status.success} Speech-to-text is ready`));
		console.log(`\n${formatSTTUsage()}`);
		return;
	}

	if (flags.check) {
		process.exit(1);
	}

	if (!status.python.available) {
		console.error(chalk.red(`\n${theme.status.error} Python not found`));
		console.error(chalk.dim("Install Python 3.8+ and ensure it's in your PATH"));
		process.exit(1);
	}

	if (!status.recorder.available) {
		console.error(chalk.yellow(`\n${theme.status.warning} No recording tool found`));
		console.error(chalk.dim(status.recorder.installHint));
	}

	if (!status.whisper.available) {
		console.log(chalk.dim(`\nInstalling openai-whisper...`));
		try {
			const pythonCmd = resolvePython();
			if (!pythonCmd) throw new Error("Python not found");
			await installPythonWhisper(pythonCmd);
		} catch {
			console.error(chalk.red(`\n${theme.status.error} Failed to install openai-whisper`));
			console.error(chalk.dim("Try manually: pip install openai-whisper"));
			process.exit(1);
		}
	}

	const recheck = await checkDependencies();
	if (recheck.recorder.available && recheck.python.available && recheck.whisper.available) {
		console.log(chalk.green(`\n${theme.status.success} Speech-to-text is ready`));
		console.log(`\n${formatSTTUsage()}`);
	} else {
		console.error(chalk.red(`\n${theme.status.error} Setup incomplete`));
		console.log(formatDependencyStatus(recheck));
		process.exit(1);
	}
}
async function confirmImport(count: number): Promise<boolean> {
	if (!process.stdin.isTTY) return false;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await rl.question(`Import ${count} credential(s) into ${getAgentDbPath()}? [y/N] `))
			.trim()
			.toLowerCase();
		return answer === "y" || answer === "yes";
	} finally {
		rl.close();
	}
}

/**
 * Discover existing Claude Code / Codex CLI / Kiro CLI credentials and import them into the
 * gjc credential store after a redacted preview + confirmation. Falls back to
 * manual-setup guidance when nothing importable is found.
 */
export interface CredentialsSetupDependencies {
	openStore?: typeof SqliteAuthCredentialStore.open;
	createAuthStorage?: (store: SqliteAuthCredentialStore) => AuthStorage;
	discover?: Parameters<typeof runExternalCredentialAutoImport>[0]["discover"];
	resolveAnthropicCredentialBaseUrl?: AnthropicCredentialBaseUrlResolver;
}

export async function handleCredentialsSetup(
	flags: {
		json?: boolean;
		yes?: boolean;
		dryRun?: boolean;
		keychain?: boolean;
	},
	deps: CredentialsSetupDependencies = {},
): Promise<void> {
	const discoveryOptions = flags.keychain ? undefined : { readClaudeKeychain: async () => null };
	const store = await (deps.openStore ?? SqliteAuthCredentialStore.open)(getAgentDbPath());
	const authStorage = deps.createAuthStorage?.(store) ?? new AuthStorage(store);
	await authStorage.reload();
	const resolveAnthropicCredentialBaseUrl =
		deps.resolveAnthropicCredentialBaseUrl ?? resolveAnthropicCredentialBaseUrlForSetup;
	try {
		const preview = await runExternalCredentialAutoImport({
			authStorage: {
				importCredentialIfAbsent: async () => ({
					inserted: false,
					reason: "skipped-existing",
					provider: "",
					entries: [],
				}),
			},
			discover: deps.discover,
			discoveryOptions,
			resolveAnthropicCredentialBaseUrl,
			trigger: "setup-cli",
		});
		const result = preview.discovery ?? { importable: [], skipped: [], environment: [] };
		const now = Date.now();
		const candidates = result.importable.filter(credential => isAutoImportOAuthCredential(credential, now));
		const autoImportSkips = getAutoImportOAuthCredentialSkips(result.importable, now);
		const filteredResult = { ...result, importable: candidates, skipped: [...result.skipped, ...autoImportSkips] };
		const redactedPlan = {
			importable: candidates.map(c => ({
				provider: c.provider,
				kind: c.kind,
				source: c.source,
				identity: c.identity,
				expiresAt: c.expiresAt,
				redactedToken: c.redactedToken,
			})),
			skipped: filteredResult.skipped,
			environment: result.environment,
			keychainChecked: flags.keychain === true,
		};

		if (!flags.keychain && !flags.json) {
			process.stdout.write(chalk.dim("Claude Keychain not checked (pass --keychain to include it)\n"));
		}

		if (candidates.length === 0) {
			if (flags.json) {
				process.stdout.write(`${JSON.stringify({ ...redactedPlan, imported: [] })}\n`);
				return;
			}
			for (const line of formatDiscoverySummary(filteredResult)) process.stdout.write(`  ${line}\n`);
			process.stdout.write(
				chalk.yellow(
					`\nNo importable Claude/Codex/Kiro CLI credentials found. Continue with manual setup:\n` +
						`  ${APP_NAME} setup provider   (add an API-compatible provider)\n` +
						`  ${APP_NAME} (then /login)     (interactive OAuth/subscription login)\n`,
				),
			);
			return;
		}

		if (!flags.json) {
			process.stdout.write(chalk.bold("Discovered credentials (redacted):\n"));
			for (const line of formatDiscoverySummary(filteredResult)) process.stdout.write(`  ${line}\n`);
		}

		if (flags.dryRun) {
			if (flags.json) process.stdout.write(`${JSON.stringify({ ...redactedPlan, dryRun: true, imported: [] })}\n`);
			else process.stdout.write(chalk.dim(`\nDry run — no credentials imported.\n`));
			return;
		}

		const confirmed = flags.yes || (await confirmImport(candidates.length));
		if (!confirmed) {
			if (flags.json) {
				process.stdout.write(`${JSON.stringify({ ...redactedPlan, imported: [] })}\n`);
				return;
			}
			process.stdout.write(chalk.dim(`\nImport cancelled. Re-run with --yes to import non-interactively.\n`));
			return;
		}

		const summary = await runExternalCredentialAutoImport({
			authStorage,
			discover: deps.discover,
			discoveryOptions,
			resolveAnthropicCredentialBaseUrl,
			trigger: "setup-cli",
		});

		if (flags.json) {
			process.stdout.write(
				`${JSON.stringify({
					...redactedPlan,
					imported: summary.imported.map(c => ({ provider: c.provider, kind: c.kind, source: c.source })),
					skippedImport: summary.skipped.map(s => ({
						provider: s.credential.provider,
						source: s.credential.source,
						reason: s.reason,
					})),
					failed: summary.failures.map(f => ({
						provider: f.credential?.provider,
						source: f.credential?.source ?? f.source,
						error: f.failureClass,
					})),
				})}\n`,
			);
			if (summary.failures.length > 0) process.exitCode = 1;
			return;
		}

		for (const credential of summary.imported) {
			process.stdout.write(
				`${chalk.green(`${theme.status.success} imported`)} ${formatCredentialSummaryLine(credential)}\n`,
			);
		}
		for (const line of formatCredentialAutoImportResult({ ...summary, imported: [], skipped: [] })) {
			process.stdout.write(`${chalk.dim(line)}\n`);
		}
		if (summary.failures.length > 0) {
			process.exitCode = 1;
			return;
		}
		process.stdout.write(chalk.dim(`\nCredentials saved to ${getAgentDbPath()}\n`));
	} finally {
		store.close();
	}
}

function formatCredentialSummaryLine(credential: { provider: string; kind: string; source: string }): string {
	return `${credential.provider} · ${credential.kind} (from ${credential.source})`;
}

/**
 * Print setup command help.
 */
export function printSetupHelp(): void {
	console.log(`${chalk.bold(`${APP_NAME} setup`)} - Install GJC defaults or optional feature dependencies

${chalk.bold("Usage:")}
  ${APP_NAME} setup [component] [options]

${chalk.bold("Components:")}
  defaults  Install bundled GJC default workflow skills (default)
  hermes   Optional: render/install a Hermes MCP bridge setup package
  hooks     Optional: install GJC native Codex UserPromptSubmit/Stop skill-state hooks
  paseo     Optional: register GJC as a Paseo ACP provider and bridge Paseo's skills
  provider  Optional: add a preset, OpenAI-compatible, or Anthropic-compatible API provider
  python    Optional: verify a Python 3 interpreter is reachable for code execution
  stt       Optional: install speech-to-text dependencies (openai-whisper, recording tools)
  credentials Optional: import existing Claude Code / Codex CLI / Kiro CLI credentials


${chalk.bold("Provider example:")}
  ${APP_NAME} setup provider --preset minimax
  ${APP_NAME} setup provider --preset glm
  ${APP_NAME} setup provider --preset cline-pass
  ${APP_NAME} setup provider --preset commandcode-goat
  ${APP_NAME} setup provider --preset ionet
  ${APP_NAME} setup provider --preset runcrate
  ${APP_NAME} setup provider --preset cloudgpu
  ${APP_NAME} setup provider --preset cheaper-inference
  ${APP_NAME} setup provider --preset standardcompute
  ${APP_NAME} setup provider --preset uberllm
  ${APP_NAME} setup provider --preset requesty
  ${APP_NAME} setup provider --preset aigrow
  ${APP_NAME} setup provider --preset llmtr
  ${APP_NAME} setup provider --preset worldrouter
  ${APP_NAME} setup provider --preset teamorouter
  ${APP_NAME} setup provider --preset atlara
  ${APP_NAME} setup provider --preset impact-relay
  ${APP_NAME} setup provider --preset airub
  ${APP_NAME} setup provider --preset straitly
  ${APP_NAME} setup provider --preset hopscotch
  ${APP_NAME} setup provider --preset morse
  ${APP_NAME} setup provider --preset kunavo
  ${APP_NAME} setup provider --preset bf16
  ${APP_NAME} setup provider --preset xindu
  ${APP_NAME} setup provider --preset droprouter
  ${APP_NAME} setup provider --preset flatkey
  ${APP_NAME} setup provider --preset gmicloud
  ${APP_NAME} setup provider --preset haryai
  ${APP_NAME} setup provider --preset voight
  ${APP_NAME} setup provider --preset nodecode
  ${APP_NAME} setup provider --preset oaklm
  ${APP_NAME} setup provider --preset infron
  ${APP_NAME} setup provider --preset trustedrouter
  ${APP_NAME} setup provider --preset aiapi-network
  ${APP_NAME} setup provider --preset quicksilverpro
  ${APP_NAME} setup provider --preset wafer
  ${APP_NAME} setup provider --preset litellm --base-url https://litellm.example.com/v1
  ${APP_NAME} setup provider --preset openai-compatible-proxy --base-url https://gateway.example.com/v1
  MY_PROVIDER_KEY=sk-... ${APP_NAME} setup provider --compat openai --provider my-oai --base-url https://api.example.com/v1 --api-key-env MY_PROVIDER_KEY --model gpt-example
  MY_PROVIDER_KEY=sk-... ${APP_NAME} setup provider --compat openai --provider my-oai --base-url https://api.example.com/v1 --api-key-env MY_PROVIDER_KEY --discover [--model gpt-example]

${chalk.bold("Hermes example:")}
  ${APP_NAME} setup hermes --root /path/to/repo
  ${APP_NAME} setup hermes --root /path/to/repo --profile my-bot --repo gajae-code --profile-dir /path/to/hermes/profile --install
  ${APP_NAME} setup hermes --root /path/to/repo --worktree-name hermes-gajae-code
  ${APP_NAME} setup hermes --root /path/to/repo --session-command "gjc --worktree hermes-custom"
  ${APP_NAME} setup hermes --root /path/to/repo --session-command gjc
  ${APP_NAME} setup hermes --root /path/to/repo --coding-agent-dir /var/lib/gjc/hermes-agent
  ${APP_NAME} setup hermes --root /path/to/repo --gjc-command "python3 /tmp/gjc-wrapper.py"
  ${APP_NAME} setup hermes --root /path/to/repo --gjc-command /opt/gjc

${chalk.bold("Options:")}
  -c, --check       Check if dependencies are installed without installing
  -f, --force       Overwrite existing default workflow skill files
  --json            Output status as JSON
  --preset          Provider preset id (run setup provider --help to list available presets)
  --compat          Provider compatibility: openai or anthropic
  --provider        Provider id to add to models.yml
  --base-url        Provider API base URL (required for proxy presets: litellm, openai-compatible-proxy)
  --api-key-env     Read provider API key from this environment variable
  --model, --models Model id to add (repeat or comma-separate)
  --discover        Discover models from the provider OpenAI /v1/models endpoint (OpenAI-compatible custom providers; makes --model optional, merges with the live catalog)
  --models-path     Override models config path
  --smoke           Run Hermes MCP setup smoke checks
  --install         Install generated Hermes setup files
  --root            Allowed Hermes MCP workdir/artifact root (repeatable)
  --profile         Hermes MCP profile namespace
  --repo            Hermes MCP repo namespace
  --gjc-command     Full command the controller execs: one token = executable (mcp-serve coordinator still appended); multiple tokens = complete server command verbatim, nothing appended; quote-aware, never shell-evaluated
  --session-command Typed GJC lifecycle selector: gjc | gjc --worktree [name]; disables generated worktree flags
  --no-worktree     Disable default GJC --worktree isolation for Hermes sessions
  --worktree-name   Named GJC --worktree branch for Hermes sessions
  --timeout         Hermes MCP client call timeout in whole seconds 1-3600 (default 180); host client budget, not a GJC turn deadline
  --connect-timeout Hermes MCP connect timeout in whole seconds 1-3600 (default 60); host client budget, not a GJC turn deadline
  --mutation        Hermes MCP mutation classes: sessions,questions,reports,all
  --coding-agent-dir GJC agent-directory override (GJC_CODING_AGENT_DIR, absolute path); distinct from --state-root
  --target          Hermes config file target for config-only install
  --profile-dir     Hermes profile directory for full setup install
  --dry-run         Preview discovered credentials without importing (credentials)
  -y, --yes         Import discovered credentials without an interactive prompt (credentials)
  --keychain        Include Claude macOS Keychain when discovering credentials
  --remove          Roll back the Paseo registration GJC created (paseo)
  --mpreset         Register an additional gjc-<preset> Paseo provider (paseo)

${chalk.bold("Examples:")}
  ${APP_NAME} setup                  Install bundled GJC default workflow skills
  ${APP_NAME} setup defaults         Install bundled GJC default workflow skills explicitly
  ${APP_NAME} setup defaults --check Check bundled GJC default workflow skills are installed
  ${APP_NAME} setup hooks            Install native Codex skill-state hooks
  ${APP_NAME} setup hooks --check    Check native Codex skill-state hooks
  ${APP_NAME} setup hermes --root /path/to/repo Render a model-agnostic Hermes MCP setup preview
  ${APP_NAME} setup python           Install Python execution dependencies
  ${APP_NAME} setup stt              Install speech-to-text dependencies
  ${APP_NAME} setup stt --check      Check if STT dependencies are available
  ${APP_NAME} setup python --check   Check if Python execution is available
  ${APP_NAME} setup credentials      Discover & import existing Claude/Codex/Kiro CLI credentials
  ${APP_NAME} setup credentials --dry-run  Preview importable credentials (redacted)
  ${APP_NAME} setup credentials --yes      Import without an interactive prompt
  ${APP_NAME} setup paseo            Register GJC as a Paseo ACP provider
  ${APP_NAME} setup paseo --check    Diagnose the Paseo registration
  ${APP_NAME} setup paseo --remove   Roll back the Paseo registration
`);
}
