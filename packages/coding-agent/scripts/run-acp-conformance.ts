#!/usr/bin/env bun

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentDirClosure } from "./acp-conformance-close";

export const ACPX_VERSION = "0.13.0";
export const ACPX_GIT_HEAD = "47dc1c56b20da3c248a4a1b5c5106f52e65e6594";
/** `conformance/profiles/acp-core-v1.json#required_cases` at the pinned commit. */
export const ACP_CORE_V1_CASE_IDS = [
	"acp.v1.initialize.handshake",
	"acp.v1.session.new.basic",
	"acp.v1.session.prompt.single_turn",
	"acp.v1.session.update.termination",
	"acp.v1.session.cancel.in_flight",
	"acp.v1.session.cancel.idle",
	"acp.v1.session.prompt.multi_turn",
	"acp.v1.errors.invalid_params",
	"acp.v1.errors.invalid_prompt_session_type",
	"acp.v1.errors.permission_denied",
	"acp.v1.errors.permission_denied.write",
	"acp.v1.errors.unknown_session",
	"acp.v1.session.prompt.echo_empty",
	"acp.v1.session.prompt.unrecognized",
	"acp.v1.errors.invalid_params.cwd_null",
	"acp.v1.session.prompt.structured_blocks",
	"acp.v1.permissions.read.approved",
	"acp.v1.permissions.write.approved",
	"acp.v1.session.prompt.background_completion",
	"acp.v1.session.cancel.followup_prompt",
	"acp.v1.session.prompt.post_success_drain",
] as const;

export type AcpxMetadata = { version: string; gitHead?: string };
export type AcpxCheckout = { root: string; head: string };
export type CaseResult = { id: string; passed: boolean; [key: string]: unknown };
export type UpstreamReport = {
	profileId: string;
	results: CaseResult[];
	totals?: { cases: number; passed: number; failed: number };
	[key: string]: unknown;
};
export type ConformanceReport = {
	command: string[];
	cwd: string;
	gjc: { commit: string; dirty: boolean };
	acpx: { version: string; gitHead: string };
	profile: string;
	agentCommand: string;
	matrix: CaseResult[];
	totals: { cases: number; passed: number; failed: number };
};

/**
 * A HOME for the agent command. Unset, the run gives it a temporary HOME and removes it
 * afterwards, so a local run writes no user state (session owners, broker state) to the
 * caller's real home.
 */
export const AGENT_HOME_ENV = "GJC_ACP_CONFORMANCE_HOME";

/**
 * A directory the run passes to the agent command. The conformance agent records there each agent
 * directory it makes and leaves it to the run, which closes the session hosts and SDK broker its ACP
 * child launched (detached, they outlive the agent by up to an hour, each with a stderr drain) and
 * then removes it.
 */
export const AGENT_DIRS_ENV = "GJC_ACP_CONFORMANCE_AGENT_DIRS";

/**
 * `home` is the HOME the upstream runner and the agent command it spawns run under; `agentDirs` is
 * the {@link AGENT_DIRS_ENV} directory.
 */
export type RunnerOptions = { command: string[]; cwd: string; sessionCwd?: string; home: string; agentDirs: string };

export interface RunAcpConformanceOptions {
	agentCommand: string;
	reportPath: string;
	format?: "json";
	cwd?: string;
	profile?: string;
	fetchMetadata?: () => Promise<AcpxMetadata>;
	checkout?: () => Promise<AcpxCheckout>;
	runRunner?: (options: RunnerOptions) => Promise<void>;
	readReport?: (reportPath: string) => Promise<unknown>;
	writeReport?: (reportPath: string, report: ConformanceReport) => Promise<void>;
	/** Close and remove the agent directories recorded in `agentDirs`, run with the agent HOME. */
	closeAgentDirs?: (agentDirs: string, home: string) => Promise<void>;
}

function assertProvenance(metadata: AcpxMetadata, checkout: AcpxCheckout): void {
	if (metadata.version !== ACPX_VERSION)
		throw new Error(`Expected acpx@${ACPX_VERSION}; received ${metadata.version}.`);
	if (metadata.gitHead !== ACPX_GIT_HEAD)
		throw new Error(`Expected acpx gitHead ${ACPX_GIT_HEAD}; received ${metadata.gitHead ?? "missing"}.`);
	if (checkout.head !== ACPX_GIT_HEAD)
		throw new Error(`Expected source checkout HEAD ${ACPX_GIT_HEAD}; received ${checkout.head}.`);
}

function validateResults(report: unknown, profile: string): CaseResult[] {
	if (!report || typeof report !== "object") throw new Error("Conformance runner report is missing or malformed.");
	const value = report as Partial<UpstreamReport>;
	if (value.profileId !== profile || !Array.isArray(value.results))
		throw new Error("Conformance runner report is missing profileId or results.");
	const expected = new Set<string>(ACP_CORE_V1_CASE_IDS);
	const seen = new Set<string>();
	for (const result of value.results) {
		if (!result || typeof result.id !== "string" || typeof result.passed !== "boolean")
			throw new Error("Conformance runner report contains a malformed case result.");
		if (seen.has(result.id)) throw new Error(`Conformance runner report has duplicate case ID: ${result.id}.`);
		seen.add(result.id);
		if (!expected.has(result.id)) throw new Error(`Conformance runner report has unexpected case ID: ${result.id}.`);
		if (!result.passed) throw new Error(`Conformance case failed: ${result.id}.`);
	}
	for (const id of ACP_CORE_V1_CASE_IDS)
		if (!seen.has(id)) throw new Error(`Conformance runner report is missing required case ID: ${id}.`);
	return value.results;
}

/**
 * Runs the pinned upstream conformance suite against a real ACP agent command.
 *
 * `--cwd` must be a real path, not one reached through a symlink (macOS `/tmp` is a
 * link to `/private/tmp`): the upstream client enforces its session cwd root against
 * the resolved path, so a symlinked workspace fails the client-authority cases.
 */
export async function runAcpConformance(options: RunAcpConformanceOptions): Promise<ConformanceReport> {
	const profile = options.profile ?? "acp-core-v1";
	const requestedCwd = options.cwd ?? process.cwd();
	const resolvedCwd = await fs.realpath(requestedCwd).catch(() => requestedCwd);
	if (path.resolve(requestedCwd) !== resolvedCwd)
		throw new Error(
			`--cwd must be a real path; ${requestedCwd} resolves to ${resolvedCwd} and the client rejects paths outside its session cwd root.`,
		);
	if (profile !== "acp-core-v1") throw new Error(`Unsupported conformance profile: ${profile}.`);
	// The upstream runner spawns the agent from its own checkout, so any repo-relative
	// path in the command must be resolved against this repository first.
	const agentCommand = options.agentCommand
		.split(" ")
		.map(token => (token.endsWith(".ts") && !path.isAbsolute(token) ? path.resolve(token) : token))
		.join(" ");
	const metadata = await (options.fetchMetadata ?? fetchNpmMetadata)();
	const checkout = await (options.checkout ?? checkoutAcpxSource)();
	assertProvenance(metadata, checkout);
	const upstreamReportPath = path.join(os.tmpdir(), `gjc-acpx-${crypto.randomUUID()}.json`);
	const command = [
		"bun",
		path.join(checkout.root, "conformance", "runner", "run.ts"),
		"--profile",
		path.join(checkout.root, "conformance", "profiles", `${profile}.json`),
		"--cases-dir",
		path.join(checkout.root, "conformance", "cases"),
		"--agent-command",
		agentCommand,
		"--format",
		"json",
		"--report",
		upstreamReportPath,
		"--cwd",
		options.cwd ?? process.cwd(),
	];
	// A failing run still writes its report. Preserve that matrix as CI evidence before
	// surfacing the failure, so the uploaded artifact explains what actually broke.
	let runnerFailure: unknown;
	const callerHomeSetting = process.env[AGENT_HOME_ENV]?.trim();
	// Resolved here: the runner's child runs in the acpx checkout, not the caller's cwd.
	const callerHome = callerHomeSetting ? path.resolve(callerHomeSetting) : undefined;
	const home =
		callerHome ?? (await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-conformance-home-"))));
	const agentDirs = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-conformance-agents-"));
	try {
		await (options.runRunner ?? runRunner)({
			command,
			cwd: checkout.root,
			sessionCwd: options.cwd ?? process.cwd(),
			home,
			agentDirs,
		});
	} catch (error) {
		runnerFailure = error;
	} finally {
		// Cleanup must never fail the run.
		await (options.closeAgentDirs ?? closeAgentDirs)(agentDirs, home).catch(error => {
			process.stderr.write(`acp conformance: could not close the agents' sessions: ${String(error)}\n`);
		});
		await fs.rm(agentDirs, { recursive: true, force: true }).catch(() => undefined);
		if (!callerHome)
			await fs.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
				process.stderr.write(`acp conformance: could not remove the agent HOME ${home}: ${String(error)}\n`);
			});
	}
	const upstream = await (options.readReport ?? readReport)(upstreamReportPath).catch(() => undefined);
	if (runnerFailure !== undefined) {
		if (upstream && typeof upstream === "object") {
			const failed = upstream as Partial<UpstreamReport>;
			await (options.writeReport ?? writeReport)(options.reportPath, {
				command,
				cwd: options.cwd ?? process.cwd(),
				gjc: gjcIdentity(),
				acpx: { version: metadata.version, gitHead: metadata.gitHead as string },
				profile,
				agentCommand,
				matrix: Array.isArray(failed.results) ? failed.results : [],
				totals: failed.totals ?? { cases: 0, passed: 0, failed: 0 },
			});
		}
		throw runnerFailure;
	}
	const matrix = validateResults(upstream, profile);
	const report: ConformanceReport = {
		command,
		cwd: options.cwd ?? process.cwd(),
		gjc: gjcIdentity(),
		acpx: { version: metadata.version, gitHead: metadata.gitHead! },
		profile,
		agentCommand,
		matrix,
		totals: { cases: matrix.length, passed: matrix.length, failed: 0 },
	};
	await (options.writeReport ?? writeReport)(options.reportPath, report);
	return report;
}

function gjcIdentity(): { commit: string; dirty: boolean } {
	try {
		const commit = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
		const dirty = Bun.spawnSync(["git", "status", "--porcelain"]).stdout.toString().trim().length > 0;
		return { commit, dirty };
	} catch {
		return { commit: "unknown", dirty: true };
	}
}

async function fetchNpmMetadata(): Promise<AcpxMetadata> {
	const response = await fetch(`https://registry.npmjs.org/acpx/${ACPX_VERSION}`);
	if (!response.ok)
		throw new Error(`Unable to resolve acpx@${ACPX_VERSION}: ${response.status} ${response.statusText}.`);
	return (await response.json()) as AcpxMetadata;
}

async function commandOutput(command: string[], cwd?: string, env?: Record<string, string>): Promise<string> {
	const child = Bun.spawn(command, {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		...(env ? { env: { ...process.env, ...env } } : {}),
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0)
		throw new Error(`${command.join(" ")} failed (exit ${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	return stdout.trim();
}

async function checkoutAcpxSource(): Promise<AcpxCheckout> {
	const root = path.join(os.homedir(), ".cache", "gjc", "acpx", ACPX_GIT_HEAD);
	try {
		await fs.access(path.join(root, ".git"));
	} catch {
		await fs.mkdir(path.dirname(root), { recursive: true });
		await commandOutput(["git", "clone", "https://github.com/openclaw/acpx.git", root]);
	}
	await commandOutput(["git", "fetch", "--depth", "1", "origin", ACPX_GIT_HEAD], root);
	await commandOutput(["git", "checkout", "--detach", ACPX_GIT_HEAD], root);
	// A reused cache must match the pin exactly; local edits would invalidate the
	// provenance the report claims.
	await commandOutput(["git", "reset", "--hard", ACPX_GIT_HEAD], root);
	await commandOutput(["git", "clean", "-fdx", "--exclude=node_modules"], root);
	const status = await commandOutput(["git", "status", "--porcelain"], root);
	if (status.length > 0) throw new Error(`acpx source checkout is not clean at ${ACPX_GIT_HEAD}.`);
	// The upstream runner resolves its own imports (`@agentclientprotocol/sdk`, `zod`)
	// from this checkout, not from the gjc workspace, so the pin has to be installed
	// before it can run. `git clean` deliberately preserves node_modules so a warm
	// cache skips the reinstall.
	await commandOutput(["bun", "install", "--no-save", "--ignore-scripts"], root);
	return { root, head: await commandOutput(["git", "rev-parse", "HEAD"], root) };
}

async function runRunner(options: RunnerOptions): Promise<void> {
	await commandOutput(options.command, options.cwd, {
		HOME: options.home,
		USERPROFILE: options.home,
		[AGENT_DIRS_ENV]: options.agentDirs,
		// The fixture seeds the corpus scratch workspace; the runner only creates it.
		...(options.sessionCwd ? { GJC_ACP_CONFORMANCE_CWD: options.sessionCwd } : {}),
	});
}

const CLOSE_SCRIPT = path.join(import.meta.dir, "acp-conformance-close.ts");
/** How long a closed agent directory's broker or drains get to exit before SIGTERM. */
const LEFTOVER_EXIT_MS = 5_000;

function warn(message: string): void {
	process.stderr.write(`acp conformance: ${message}\n`);
}

/**
 * This user's gjc processes that belong to `agentDir`: its SDK broker (`sdk broker-internal
 * --agent-dir <agentDir>`) and the stderr drain of each of its session hosts (`sdk
 * stderr-drain-internal --path <agentDir>/sdk/...`). A host's own command line names no directory;
 * its broker closes it. Any other process, whatever it mentions, is never matched. `agentDirs` are
 * the spellings of one directory: the broker may get it resolved (macOS `/private/var` for `/var`).
 */
export function agentDirProcesses(listing: string, agentDirs: readonly string[], uid: number): number[] {
	const owned = agentDirs.flatMap(dir => [
		{ prefix: `sdk broker-internal --agent-dir ${dir}`, whole: true },
		{ prefix: `sdk stderr-drain-internal --path ${dir}/sdk/`, whole: false },
	]);
	const pids: number[] = [];
	for (const line of listing.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match || Number(match[2]) !== uid || !/\bcli\.ts sdk |\bgjc sdk /.test(match[3])) continue;
		const args = match[3];
		// The broker's agent directory must end its argument, not prefix a longer path.
		const owner = owned.find(({ prefix, whole }) => {
			const at = args.indexOf(prefix);
			return at >= 0 && (!whole || [undefined, " "].includes(args[at + prefix.length]));
		});
		const pid = Number(match[1]);
		if (owner && pid !== process.pid) pids.push(pid);
	}
	return pids;
}

/** `agentDir` as written and as resolved: `/var/...` and `/private/var/...` on macOS. */
function agentDirSpellings(agentDir: string): string[] {
	const spellings = new Set([agentDir]);
	try {
		spellings.add(fsSync.realpathSync(agentDir));
	} catch {}
	for (const spelling of [...spellings])
		if (spelling.startsWith("/private/")) spellings.add(spelling.slice("/private".length));
	return [...spellings];
}

function processesNaming(agentDir: string): number[] {
	const uid = process.getuid?.();
	// `-ww`: never truncate a long command line, or its agent directory could be cut off.
	const listing = Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,uid=,args="]);
	if (uid === undefined || !listing.success) return [];
	return agentDirProcesses(listing.stdout.toString(), agentDirSpellings(agentDir), uid);
}

/**
 * Close one agent directory the conformance agent recorded: its session hosts and SDK broker, through
 * the broker, under the agent HOME. Then its broker or a host's stderr drain still running
 * ({@link agentDirProcesses}) gets {@link LEFTOVER_EXIT_MS} to exit before SIGTERM, and the directory goes.
 */
async function closeAgentDir(agentDir: string, home: string): Promise<void> {
	try {
		const closure = JSON.parse(
			await commandOutput(["bun", CLOSE_SCRIPT, agentDir], undefined, { HOME: home, USERPROFILE: home }),
		) as AgentDirClosure;
		for (const host of closure.unclosed) warn(`session ${host.sessionId} did not close: ${host.reason}`);
		if (closure.brokerError) warn(`the SDK broker of ${agentDir} did not stop: ${closure.brokerError}`);
	} catch (error) {
		warn(`could not close the sessions in ${agentDir}: ${String(error)}`);
	}
	if (process.platform !== "win32") {
		const deadline = Date.now() + LEFTOVER_EXIT_MS;
		let leftovers = processesNaming(agentDir);
		while (leftovers.length > 0 && Date.now() < deadline) {
			await Bun.sleep(100);
			leftovers = processesNaming(agentDir);
		}
		for (const pid of leftovers) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {}
		}
		if (leftovers.length > 0) warn(`stopped ${leftovers.length} leftover process(es) of ${agentDir}.`);
	}
	await fs.rm(agentDir, { recursive: true, force: true });
}

/** Only directories the conformance agent makes, in this machine's temp directory, are closed. */
function recordedAgentDir(value: string): string | undefined {
	const agentDir = value.trim();
	const fresh =
		path.dirname(agentDir) === path.resolve(os.tmpdir()) &&
		path.basename(agentDir).startsWith("gjc-acp-conformance-");
	return path.isAbsolute(agentDir) && fresh ? agentDir : undefined;
}

async function closeAgentDirs(agentDirs: string, home: string): Promise<void> {
	const recorded: string[] = [];
	for (const name of await fs.readdir(agentDirs)) {
		const agentDir = recordedAgentDir(await Bun.file(path.join(agentDirs, name)).text());
		if (agentDir) recorded.push(agentDir);
		else warn(`ignored an unexpected agent directory record ${name}.`);
	}
	for (let start = 0; start < recorded.length; start += 4)
		await Promise.all(recorded.slice(start, start + 4).map(agentDir => closeAgentDir(agentDir, home)));
}
async function readReport(reportPath: string): Promise<unknown> {
	return await Bun.file(reportPath).json();
}
async function writeReport(reportPath: string, report: ConformanceReport): Promise<void> {
	await fs.mkdir(path.dirname(reportPath), { recursive: true });
	await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`);
}

function parseCli(argv: string[]): RunAcpConformanceOptions {
	const values: Partial<RunAcpConformanceOptions> = { format: "json", profile: "acp-core-v1" };
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		if (flag === "--format") {
			if (argv[++index] !== "json") throw new Error("--format must be json.");
			continue;
		}
		if (flag === "--agent-command") {
			values.agentCommand = argv[++index];
			continue;
		}
		if (flag === "--report") {
			values.reportPath = argv[++index];
			continue;
		}
		if (flag === "--cwd") {
			values.cwd = argv[++index];
			continue;
		}
		if (flag === "--profile") {
			values.profile = argv[++index];
			continue;
		}
		throw new Error(`Unknown argument: ${flag}.`);
	}
	if (!values.agentCommand || !values.reportPath)
		throw new Error(
			`Usage: conformance:run --agent-command <command> --format json --report <path> [--cwd <path>] [--profile acp-core-v1]\nThe agent command runs under a temporary HOME; set ${AGENT_HOME_ENV} to choose one.`,
		);
	return values as RunAcpConformanceOptions;
}

if (import.meta.main) {
	runAcpConformance(parseCli(process.argv.slice(2))).catch(error => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
