/**
 * One-command live Gill off/on comparison runner for the 12 fixed
 * scenarios in scripts/gill-scenarios/.
 *
 * The runner never reads, copies, prints, or stores credentials. In API-key
 * mode it passes the operator's environment variable through untouched and
 * writes only gill.enabled into a fresh temporary agent config. With
 * --agent-dir it refuses the default ~/.gjc/agent path and temporarily writes
 * only gill.enabled into the dedicated test agent config, restoring it.
 *
 * All runs use fresh temporary project and session directories, sequential
 * alternating order, the same source checkout, model, and scenario prompts.
 * Provider/login errors are recorded as invalid attempts and retried; they are
 * never counted as task failures. See scripts/gill-scenarios/README.md.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSessionLines } from "./gill-artifact-reopen";
import { extractSessionRecords } from "./export-gill-records";
import { loadScenarios, materializeStartingState, type Scenario } from "./gill-scenarios-lib";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages/coding-agent/src/cli.ts");
const DEFAULT_RESULTS_PATH = path.join(REPO_ROOT, "artifacts", "gill-live", "results.json");
const RUNS_PER_ARM = 3;
const DEFAULT_MAX_TOKENS_PER_RUN = 250_000;
const DEFAULT_MAX_INVALID_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RUN_MS = 15 * 60_000;
const GATE_FOOTER = "—\n*[repo owner's gaebal-gajae (clawdbot) 🦞]*";

interface ArmSettings {
	readonly enabled: boolean;
	readonly previewEnabled?: boolean;
	readonly exactPreviewNoticeEnabled?: boolean;
	readonly firstRequestPreviewEnabled?: boolean;
	readonly lossyPreviewEnabled?: boolean;
	readonly guardsEnabled?: boolean;
	readonly exhaustiveEnabled?: boolean;
	readonly decisionEnabled?: boolean;
}

const ARM_SETTINGS = {
	off: { enabled: false },
	on: {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-no-preview": {
		enabled: true,
		previewEnabled: false,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-preview-notice": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: true,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-first-request": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: true,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-no-guards": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: false,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-no-exhaustive": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: false,
		decisionEnabled: false,
	},
	"on-no-features": {
		enabled: true,
		previewEnabled: false,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: false,
		exhaustiveEnabled: false,
		decisionEnabled: false,
	},
	"on-lossy": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: true,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
	"on-decision": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: true,
	},
	"read-search-only": {
		enabled: true,
		previewEnabled: true,
		exactPreviewNoticeEnabled: false,
		firstRequestPreviewEnabled: false,
		lossyPreviewEnabled: false,
		guardsEnabled: true,
		exhaustiveEnabled: true,
		decisionEnabled: false,
	},
} as const satisfies Record<string, ArmSettings>;

type Arm = keyof typeof ARM_SETTINGS;
const DEFAULT_ARMS: readonly Arm[] = ["off", "on"];
const ARM_NAMES = Object.keys(ARM_SETTINGS) as Arm[];
// Comparison-only tool restriction: never part of the default arms or gate rows.
const ARM_TOOL_FILTERS: Partial<Record<Arm, readonly string[]>> = {
	"read-search-only": ["read", "search"],
};

interface RunnerOptions {
	readonly model: string;
	readonly apiKeyEnv?: string;
	readonly agentDir?: string;
	readonly scenarioFilter: readonly string[];
	readonly smoke: boolean;
	readonly maxTokensPerRun: number;
	readonly resultsPath: string;
	readonly resume: boolean;
	readonly allowDirty: boolean;
	readonly maxInvalidAttempts: number;
	readonly retryDelayMs: number;
	readonly maxRunMs: number;
	readonly arms: readonly Arm[];
	readonly recordsOut?: string;
}

interface RunMetrics {
	readonly uncachedInputTokens: number;
	readonly cachedInputTokens: number;
	readonly cacheWriteInputTokens: number;
	readonly totalInputTokens: number;
	readonly outputTokens: number;
	readonly toolCalls: number;
	readonly followUpReads: number;
	readonly reopenedResults: number;
	readonly reopenCalls: number;
	readonly wallMs: number;
}

interface CheckResult {
	readonly kind: string;
	readonly pass: boolean;
}

interface CompletedRun {
	readonly scenarioId: number;
	readonly scenarioSlug: string;
	readonly arm: Arm;
	readonly runIndex: number;
	readonly orderIndex: number;
	readonly passed: boolean;
	readonly metrics: RunMetrics;
	readonly checks: readonly CheckResult[];
}

interface InvalidAttempt {
	readonly scenarioId: number;
	readonly arm: Arm;
	readonly runIndex: number;
	readonly reason: string;
	readonly retryable: boolean;
}

interface ResultsState {
	readonly version: 1;
	readonly headSha: string;
	readonly sourceDirty: boolean;
	readonly sourceStatusDigest?: string;
	readonly model: string;
	readonly platform: string;
	readonly arch: string;
	readonly osRelease: string;
	readonly smoke: boolean;
	readonly scenarioIds: readonly number[];
	readonly runsPerArm: number;
	readonly arms: readonly Arm[];
	readonly createdAt: string;
	updatedAt: string;
	readonly runs: CompletedRun[];
	readonly invalidAttempts: InvalidAttempt[];
	abortedReason?: string;
}

interface GillStateEntry {
	readonly enabled: boolean;
	readonly scorer?: string;
	readonly urlConfigured?: boolean;
	readonly decisionFallbackEnabled?: boolean;
	readonly previewEnabled?: boolean;
	readonly exactPreviewNoticeEnabled?: boolean;
	readonly firstRequestPreviewEnabled?: boolean;
	readonly lossyPreviewEnabled?: boolean;
	readonly guardsEnabled?: boolean;
	readonly exhaustiveEnabled?: boolean;
}

interface ToolGillEvidence {
	readonly toolName?: string;
	readonly shapingKind?: string;
	readonly enabled?: boolean;
	readonly scorer?: string;
	readonly urlConfigured?: boolean;
	readonly reason?: string;
	readonly stage?: string;
	readonly outcome?: string;
	readonly decisionFallbackEnabled?: boolean;
}

interface SessionUsage {
	uncachedInputTokens: number;
	cachedInputTokens: number;
	cacheWriteInputTokens: number;
	outputTokens: number;
	totalTokens: number;
}

interface SessionAnalysis {
	readonly lines: string[];
	readonly usage: SessionUsage;
	readonly toolCalls: number;
	readonly finalAnswer: string;
	readonly providerErrors: readonly string[];
	readonly gillStates: readonly GillStateEntry[];
	readonly toolGill: readonly ToolGillEvidence[];
	readonly followUpReads: number;
	readonly reopenedResults: number;
	readonly reopenCalls: number;
	readonly redactionFailure?: boolean;
}

interface RawRunResult {
	readonly exitCode: number;
	readonly wallMs: number;
	readonly tokenCapExceeded: boolean;
	readonly timedOut: boolean;
	readonly interrupted: boolean;
	readonly sessionDir: string;
	readonly projectDir: string;
}

class RunnerUsageError extends Error {}

class RunnerStopError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsWithheldRedactionMarker(text: string): boolean {
	const lower = text.toLowerCase();
	return lower.includes("[output withheld") || lower.includes("[pty output withheld") || lower.includes("[progress withheld");
}

function finiteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function integerOption(flag: string, value: string | undefined, minimum: number): number {
	if (!value || !/^\d+$/.test(value)) throw new RunnerUsageError(`${flag} requires an integer >= ${minimum}`);
	const parsed = Number.parseInt(value, 10);
	if (!Number.isSafeInteger(parsed) || parsed < minimum) {
		throw new RunnerUsageError(`${flag} requires an integer >= ${minimum}`);
	}
	return parsed;
}

function parseOptions(argv: readonly string[]): RunnerOptions {
	let model: string | undefined;
	let apiKeyEnv: string | undefined;
	let agentDir: string | undefined;
	const scenarioFilter: string[] = [];
	let smoke = false;
	let maxTokensPerRun = DEFAULT_MAX_TOKENS_PER_RUN;
	let resultsPath: string | undefined;
	let resume = false;
	let allowDirty = false;
	let maxInvalidAttempts = DEFAULT_MAX_INVALID_ATTEMPTS;
	let retryDelayMs = DEFAULT_RETRY_DELAY_MS;
	let maxRunMs = DEFAULT_MAX_RUN_MS;
	let arms: Arm[] | undefined;
	let recordsOut: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const nextValue = (flag: string): string => {
			const value = argv[++i];
			if (!value || value.startsWith("-")) throw new RunnerUsageError(`${flag} requires a value`);
			return value;
		};
		switch (arg) {
			case "--help":
			case "-h":
				printUsage();
				process.exit(0);
			case "--model":
				model = nextValue(arg);
				break;
			case "--api-key-env":
				apiKeyEnv = nextValue(arg);
				break;
			case "--agent-dir":
				agentDir = nextValue(arg);
				break;
			case "--scenario":
				scenarioFilter.push(
					...nextValue(arg)
						.split(",")
						.map(value => value.trim())
						.filter(Boolean),
				);
				break;
			case "--smoke":
				smoke = true;
				break;
			case "--max-tokens-per-run":
				maxTokensPerRun = integerOption(arg, nextValue(arg), 1);
				break;
			case "--results":
				resultsPath = nextValue(arg);
				break;
			case "--resume":
				resume = true;
				break;
			case "--allow-dirty":
				allowDirty = true;
				break;
			case "--max-invalid-attempts":
				maxInvalidAttempts = integerOption(arg, nextValue(arg), 1);
				break;
			case "--retry-delay-ms":
				retryDelayMs = integerOption(arg, nextValue(arg), 0);
				break;
			case "--max-run-ms":
				maxRunMs = integerOption(arg, nextValue(arg), 1);
				break;
			case "--arms": {
				const names = nextValue(arg)
					.split(",")
					.map(value => value.trim())
					.filter(Boolean);
				if (names.length === 0) throw new RunnerUsageError("--arms requires at least one arm profile");
				const parsed: Arm[] = [];
				for (const name of names) {
					if (!ARM_NAMES.includes(name as Arm)) {
						throw new RunnerUsageError(`Unknown arm profile: ${name}; valid: ${ARM_NAMES.join(", ")}`);
					}
					if (!parsed.includes(name as Arm)) parsed.push(name as Arm);
				}
				arms = parsed;
				break;
			}
			case "--records-out":
				recordsOut = path.resolve(process.cwd(), nextValue(arg));
				break;
			default:
				throw new RunnerUsageError(`Unknown option: ${arg}`);
		}
	}

	if (!model) throw new RunnerUsageError("--model is required");
	if (!apiKeyEnv && !agentDir) throw new RunnerUsageError("Provide either --api-key-env <NAME> or --agent-dir <DIR>");
	if (apiKeyEnv && agentDir) throw new RunnerUsageError("--api-key-env and --agent-dir cannot be used together");
	if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
		throw new RunnerUsageError("--api-key-env must be a valid environment variable name");
	}
	if (apiKeyEnv && !Object.prototype.hasOwnProperty.call(process.env, apiKeyEnv)) {
		throw new RunnerUsageError(`Environment variable ${apiKeyEnv} is not set`);
	}
	const resolvedResults = resultsPath
		? path.resolve(process.cwd(), resultsPath)
		: DEFAULT_RESULTS_PATH;
	return {
		model,
		...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
		...(agentDir === undefined ? {} : { agentDir }),
		scenarioFilter,
		smoke,
		maxTokensPerRun,
		resultsPath: resolvedResults,
		resume,
		allowDirty,
		maxInvalidAttempts,
		retryDelayMs,
		maxRunMs,
		arms: arms ?? DEFAULT_ARMS,
		...(recordsOut === undefined ? {} : { recordsOut }),
	};
}

function printUsage(): void {
	console.log(`Usage: bun scripts/gill-live-runner.ts --model <provider/model> \\
  (--api-key-env <ENV_NAME> | --agent-dir <DEDICATED_TEST_AGENT_DIR>) [options]

Options:
  --model <id>                 Model to use for every run (required)
  --api-key-env <NAME>         Existing environment variable the provider reads; value is never read or printed
  --agent-dir <DIR>            Dedicated operator-authenticated test agent dir (refuses ~/.gjc/agent)
  --scenario <ids|slugs>       Comma-separated scenario filter (default: all 12)
  --smoke                      One scenario (default task 12), one run per arm
  --max-tokens-per-run <n>     Per-run total token cap (default ${DEFAULT_MAX_TOKENS_PER_RUN})
  --results <file>             Result state JSON path (default artifacts/gill-live/results.json)
  --resume                     Resume an existing result file, keeping finished runs
  --allow-dirty                Allow a dirty source checkout (harness validation only)
  --max-invalid-attempts <n>   Attempts per slot for provider/login/transient invalid runs (default 3)
  --retry-delay-ms <n>         Delay between invalid attempts (default 1000)
  --max-run-ms <n>             Wall-clock limit per run (default ${DEFAULT_MAX_RUN_MS})
  --arms <list>                Comma-separated arm profiles (default off,on). Available: ${ARM_NAMES.join(", ")}
  --records-out <file>         Append local Gill stage/preview/exhaustive/decision records as JSONL before cleanup
  --help                       Show this help`);
}

function sanitizeText(text: string): string {
	let value = text;
	const home = os.homedir();
	if (home) value = value.replaceAll(home, "~");
	value = value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>");
	value = value.replace(/\b(?:sk|pk|api)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
	return value;
}

async function git(args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn(["git", ...args], {
		cwd: REPO_ROOT,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, stdout, stderr };
}

function parsePorcelainStatus(raw: string): Array<{ status: string; paths: string[] }> {
	const records = raw.split("\0");
	const entries: Array<{ status: string; paths: string[] }> = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index];
		if (!record || record.length < 4) continue;
		const status = record.slice(0, 2);
		const paths = [record.slice(3)];
		if (status.includes("R") || status.includes("C")) {
			const next = records[++index];
			if (next) paths.push(next);
		}
		entries.push({ status, paths });
	}
	return entries;
}

async function cleanupStaleResultTemps(resultsPath: string): Promise<void> {
	const directory = path.dirname(resultsPath);
	const base = path.basename(resultsPath);
	const stalePattern = new RegExp(`^${escapeRegExp(base)}\\.\\d+\\.tmp$`);
	let names: string[];
	try {
		names = await fs.readdir(directory);
	} catch {
		return;
	}
	for (const name of names) {
		if (stalePattern.test(name)) {
			try {
				await fs.rm(path.join(directory, name), { force: true });
			} catch {
				// Best effort cleanup of a stale atomic write temp file.
			}
		}
	}
}

async function sourceState(
	excludedPaths: readonly string[] = [],
): Promise<{ headSha: string; dirty: boolean; statusDigest: string }> {
	const head = await git(["rev-parse", "HEAD"]);
	if (head.exitCode !== 0) throw new RunnerStopError("Unable to read git HEAD; run from a git checkout");
	const status = await git(["status", "--porcelain=v1", "-z", "-uall"]);
	if (status.exitCode !== 0) throw new RunnerStopError("Unable to read git status");
	const excludedRelative = excludedPaths
		.map(target => path.relative(REPO_ROOT, path.resolve(target)).split(path.sep).join("/"))
		.filter(relative => relative.length > 0 && relative !== ".." && !relative.startsWith("../"));
	const excludedTempPatterns = excludedRelative.map(
		relative => new RegExp(`^${escapeRegExp(relative)}\\.\\d+\\.tmp$`),
	);
	const isExcluded = (candidate: string): boolean =>
		excludedRelative.includes(candidate) || excludedTempPatterns.some(pattern => pattern.test(candidate));
	const entries = parsePorcelainStatus(status.stdout).filter(entry => !entry.paths.every(isExcluded));
	const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
	const sortedEntries = [...entries].sort(
		(left, right) =>
			compareCodeUnits(left.status, right.status) ||
			compareCodeUnits(left.paths.join("\0"), right.paths.join("\0")),
	);
	const digest = new Bun.CryptoHasher("sha256");
	for (const entry of sortedEntries) {
		digest.update(
			`S${Buffer.byteLength(entry.status, "utf8")}:${entry.status}N${entry.paths.length}\0`,
		);
		for (const candidate of entry.paths) {
			digest.update(`P${Buffer.byteLength(candidate, "utf8")}:${candidate}\0`);
		}
		digest.update("E\0");
	}
	const diffArgs = ["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv", "--no-color"];
	if (excludedRelative.length > 0) {
		diffArgs.push("--", ".", ...excludedRelative.map(relative => `:(exclude,literal)${relative}`));
	}
	const diff = await git(diffArgs);
	if (diff.exitCode !== 0) throw new RunnerStopError("Unable to read git diff");
	digest.update(diff.stdout);
	const untracked = entries
		.filter(entry => entry.status === "??")
		.flatMap(entry => entry.paths)
		.filter(candidate => !isExcluded(candidate))
		.sort();
	for (const relative of untracked) {
		digest.update(`U${Buffer.byteLength(relative, "utf8")}:${relative}\0`);
		try {
			const bytes = await Bun.file(path.join(REPO_ROOT, relative)).arrayBuffer();
			digest.update(`B${bytes.byteLength}:`);
			digest.update(new Uint8Array(bytes));
		} catch {
			digest.update("M");
		}
		digest.update("\0");
	}
	const statusDigest = digest.digest("hex");
	return { headSha: head.stdout.trim(), dirty: entries.length > 0, statusDigest };
}

function defaultAgentDir(): string {
	return path.resolve(os.homedir(), ".gjc", "agent");
}

async function canonicalPathIfPresent(target: string): Promise<string | undefined> {
	try {
		return await fs.realpath(target);
	} catch {
		return undefined;
	}
}

async function validateDedicatedAgentDir(agentDir: string): Promise<string> {
	const expanded = agentDir.startsWith("~/") ? path.join(os.homedir(), agentDir.slice(2)) : agentDir;
	const resolved = path.resolve(expanded);
	const defaultPath = defaultAgentDir();
	const canonicalResolved = await canonicalPathIfPresent(resolved);
	const canonicalDefault = await canonicalPathIfPresent(defaultPath);
	if (
		resolved === defaultPath ||
		(canonicalResolved !== undefined && canonicalDefault !== undefined && canonicalResolved === canonicalDefault)
	) {
		throw new RunnerUsageError("Refusing the default ~/.gjc/agent directory; pass a dedicated test agent directory");
	}
	let stat;
	try {
		stat = await fs.stat(resolved);
	} catch {
		throw new RunnerUsageError("--agent-dir must point to an existing directory");
	}
	if (!stat.isDirectory()) throw new RunnerUsageError("--agent-dir must point to a directory");
	return resolved;
}

async function listAgentPaths(root: string): Promise<string[]> {
	const paths: string[] = [];
	const visit = async (relative: string): Promise<void> => {
		const absolute = relative ? path.join(root, relative) : root;
		let entries;
		try {
			entries = await fs.readdir(absolute, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const child = relative ? path.join(relative, entry.name) : entry.name;
			paths.push(child);
			if (entry.isDirectory()) await visit(child);
		}
	};
	await visit("");
	return paths.sort();
}

/** Remove only files/directories created by a run in a dedicated test agent directory. */
async function cleanupNewAgentPaths(root: string, before: ReadonlySet<string>): Promise<void> {
	const after = await listAgentPaths(root);
	const created = after.filter(relative => !before.has(relative));
	created.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length || b.length - a.length);
	for (const relative of created) {
		const absolute = path.join(root, relative);
		try {
			const stat = await fs.lstat(absolute);
			if (stat.isDirectory()) await fs.rmdir(absolute);
			else await fs.unlink(absolute);
		} catch {
			// A process may still be releasing a file, or a directory may already be gone.
		}
	}
}

async function resolveSelectedScenarios(options: RunnerOptions): Promise<{ scenarios: Scenario[]; smoke: boolean }> {
	const all = await loadScenarios();
	if (all.length !== 12) throw new RunnerStopError(`Expected 12 fixed scenarios, found ${all.length}`);
	if (options.smoke) {
		if (options.scenarioFilter.length === 0) return { scenarios: all.filter(s => s.id === 12), smoke: true };
		const selected = selectScenarios(all, options.scenarioFilter);
		if (selected.length !== 1) throw new RunnerUsageError("--smoke accepts exactly one scenario");
		return { scenarios: selected, smoke: true };
	}
	const selected = options.scenarioFilter.length === 0 ? all : selectScenarios(all, options.scenarioFilter);
	if (selected.length === 0) throw new RunnerUsageError("Scenario filter matched no scenarios");
	return { scenarios: selected, smoke: false };
}

function selectScenarios(scenarios: readonly Scenario[], filter: readonly string[]): Scenario[] {
	const selected: Scenario[] = [];
	for (const token of filter) {
		const match = scenarios.find(
			scenario =>
				scenario.slug === token ||
				String(scenario.id) === token ||
				String(scenario.id).padStart(2, "0") === token,
		);
		if (!match) throw new RunnerUsageError(`Unknown scenario: ${token}`);
		if (!selected.includes(match)) selected.push(match);
	}
	return selected;
}

export function gillEnabledYaml(original: string | undefined, enabled: boolean): string {
	return setGillLeafYaml(original, ["enabled"], enabled ? "true" : "false");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function setGillLeafYaml(original: string | undefined, keys: readonly string[], value: string): string {
	const source = original ?? "";
	const eol = source.includes("\r\n") ? "\r\n" : "\n";
	const hadContent = source.length > 0;
	const endsWithNewline = source.length === 0 || source.endsWith("\n");
	const lines = source.length === 0 ? [] : source.split(/\r?\n/);
	if (source.length > 0 && endsWithNewline) lines.pop();

	let blockStart = -1;
	for (let i = 0; i < lines.length; i++) {
		if (/^gill:\s*(?:#.*)?$/.test(lines[i]!)) {
			blockStart = i;
			break;
		}
	}
	if (blockStart === -1) {
		if (lines.length > 0 && lines[lines.length - 1]!.trim().length > 0 && hadContent) lines.push("");
		lines.push("gill:");
		blockStart = lines.length - 1;
	}
	let blockEnd = blockStart + 1;
	let lastBlockContent = blockStart;
	while (blockEnd < lines.length) {
		const line = lines[blockEnd]!;
		if (line.trim().length === 0) {
			blockEnd++;
			continue;
		}
		if (!/^[ \t]/.test(line)) break;
		lastBlockContent = blockEnd;
		blockEnd++;
	}
	const insertBlockPos = lastBlockContent + 1;

	const childIndent = (() => {
		let best = "  ";
		let bestLength = Number.POSITIVE_INFINITY;
		for (let i = blockStart + 1; i < insertBlockPos; i++) {
			const line = lines[i]!;
			if (line.trim().startsWith("#")) continue;
			const match = /^([ \t]+)\S/.exec(line);
			if (match && match[1]!.length < bestLength) {
				best = match[1]!;
				bestLength = best.length;
			}
		}
		return best;
	})();

	if (keys.length === 1) {
		const leafKey = keys[0]!;
		const leafPattern = new RegExp(`^${escapeRegExp(childIndent)}${escapeRegExp(leafKey)}\\s*:`);
		let leafLine = -1;
		for (let i = blockStart + 1; i < insertBlockPos; i++) {
			if (leafPattern.test(lines[i]!)) {
				leafLine = i;
				break;
			}
		}
		if (leafLine >= 0) {
			const indent = /^([ \t]+)/.exec(lines[leafLine]!)?.[1] ?? childIndent;
			lines[leafLine] = `${indent}${leafKey}: ${value}`;
		} else {
			lines.splice(insertBlockPos, 0, `${childIndent}${leafKey}: ${value}`);
		}
	} else {
		const [group, leaf] = keys as [string, string];
		const groupPattern = new RegExp(`^${escapeRegExp(childIndent)}${escapeRegExp(group)}\\s*:(?:\\s*#.*)?$`);
		let groupLine = -1;
		const groupIndent = childIndent;
		for (let i = blockStart + 1; i < insertBlockPos; i++) {
			if (groupPattern.test(lines[i]!)) {
				groupLine = i;
				break;
			}
		}
		if (groupLine === -1) {
			lines.splice(insertBlockPos, 0, `${childIndent}${group}:`, `${childIndent}  ${leaf}: ${value}`);
		} else {
			let groupEnd = groupLine + 1;
			let lastGroupContent = groupLine;
			while (groupEnd < lines.length) {
				const line = lines[groupEnd]!;
				if (line.trim().length === 0) {
					groupEnd++;
					continue;
				}
				const indent = /^([ \t]*)/.exec(line)?.[1]?.length ?? 0;
				if (indent <= groupIndent.length) break;
				lastGroupContent = groupEnd;
				groupEnd++;
			}
			const groupInsertPos = lastGroupContent + 1;
			let leafIndent = `${groupIndent}  `;
			let leafIndentLength = Number.POSITIVE_INFINITY;
			for (let i = groupLine + 1; i < groupInsertPos; i++) {
				const line = lines[i]!;
				if (line.trim().startsWith("#")) continue;
				const match = /^([ \t]+)\S/.exec(line);
				if (match && match[1]!.length < leafIndentLength) {
					leafIndent = match[1]!;
					leafIndentLength = leafIndent.length;
				}
			}
			const leafPattern = new RegExp(`^${escapeRegExp(leafIndent)}${escapeRegExp(leaf)}\\s*:`);
			let leafLine = -1;
			for (let i = groupLine + 1; i < groupInsertPos; i++) {
				if (leafPattern.test(lines[i]!)) {
					leafLine = i;
					break;
				}
			}
			if (leafLine >= 0) lines[leafLine] = `${leafIndent}${leaf}: ${value}`;
			else lines.splice(groupInsertPos, 0, `${leafIndent}${leaf}: ${value}`);
		}
	}
	return lines.join(eol) + (endsWithNewline || source.length > 0 ? eol : eol);
}

export function gillArmYaml(original: string | undefined, arm: Arm): string {
	const settings: ArmSettings = ARM_SETTINGS[arm];
	let next = setGillLeafYaml(original, ["enabled"], settings.enabled ? "true" : "false");
	if (settings.enabled) {
		next = setGillLeafYaml(next, ["preview", "enabled"], settings.previewEnabled ? "true" : "false");
		if (settings.exactPreviewNoticeEnabled !== undefined) {
			next = setGillLeafYaml(
				next,
				["preview", "notice"],
				`{ enabled: ${settings.exactPreviewNoticeEnabled ? "true" : "false"} }`,
			);
		}
		if (settings.firstRequestPreviewEnabled !== undefined) {
			next = setGillLeafYaml(
				next,
				["preview", "firstRequest"],
				`{ enabled: ${settings.firstRequestPreviewEnabled ? "true" : "false"} }`,
			);
		}
		next = setGillLeafYaml(next, ["preview", "lossy"], settings.lossyPreviewEnabled ? "true" : "false");
		next = setGillLeafYaml(next, ["guards", "enabled"], settings.guardsEnabled ? "true" : "false");
		next = setGillLeafYaml(next, ["exhaustive", "enabled"], settings.exhaustiveEnabled ? "true" : "false");
		next = setGillLeafYaml(next, ["decision", "enabled"], settings.decisionEnabled ? "true" : "false");
	}
	return next;
}

interface ConfigLease {
	readonly filePath: string;
	readonly restore: () => Promise<void>;
}

async function applyGillConfig(agentDir: string, arm: Arm, temporary: boolean): Promise<ConfigLease> {
	const configPath = path.join(agentDir, "config.yml");
	let original: string | undefined;
	let originalMode: number | undefined;
	try {
		const stat = await fs.stat(configPath);
		if (stat.isFile()) {
			original = await Bun.file(configPath).text();
			originalMode = stat.mode;
		}
	} catch {
		original = undefined;
	}
	const next = gillArmYaml(original, arm);
	await Bun.write(configPath, next);
	if (originalMode !== undefined) await fs.chmod(configPath, originalMode).catch(() => undefined);
	return {
		filePath: configPath,
		restore: async () => {
			if (temporary) return;
			if (original === undefined) await fs.rm(configPath, { force: true });
			else {
				await Bun.write(configPath, original);
				if (originalMode !== undefined) await fs.chmod(configPath, originalMode).catch(() => undefined);
			}
		},
	};
}

function parseGillState(value: unknown): GillStateEntry | undefined {
	if (!isRecord(value) || typeof value.enabled !== "boolean") return undefined;
	return {
		enabled: value.enabled,
		...(typeof value.scorer === "string" ? { scorer: value.scorer } : {}),
		...(typeof value.urlConfigured === "boolean" ? { urlConfigured: value.urlConfigured } : {}),
		...(typeof value.decisionFallbackEnabled === "boolean"
			? { decisionFallbackEnabled: value.decisionFallbackEnabled }
			: {}),
		...(typeof value.previewEnabled === "boolean" ? { previewEnabled: value.previewEnabled } : {}),
		...(typeof value.exactPreviewNoticeEnabled === "boolean"
			? { exactPreviewNoticeEnabled: value.exactPreviewNoticeEnabled }
			: {}),
		...(typeof value.firstRequestPreviewEnabled === "boolean"
			? { firstRequestPreviewEnabled: value.firstRequestPreviewEnabled }
			: {}),
		...(typeof value.lossyPreviewEnabled === "boolean" ? { lossyPreviewEnabled: value.lossyPreviewEnabled } : {}),
		...(typeof value.guardsEnabled === "boolean" ? { guardsEnabled: value.guardsEnabled } : {}),
		...(typeof value.exhaustiveEnabled === "boolean" ? { exhaustiveEnabled: value.exhaustiveEnabled } : {}),
	};
}

function parseToolGill(meta: unknown): ToolGillEvidence | undefined {
	if (!isRecord(meta)) return undefined;
	const shaping = isRecord(meta.shaping) ? meta.shaping : undefined;
	const gill = isRecord(meta.gill)
		? meta.gill
		: isRecord(meta.spotlight)
			? meta.spotlight
			: undefined;
	if (!shaping && !gill) return undefined;
	return {
		...(typeof meta.toolName === "string" ? { toolName: meta.toolName } : {}),
		...(shaping && typeof shaping.kind === "string" ? { shapingKind: shaping.kind } : {}),
		...(gill && typeof gill.enabled === "boolean" ? { enabled: gill.enabled } : {}),
		...(gill && typeof gill.scorer === "string" ? { scorer: gill.scorer } : {}),
		...(gill && typeof gill.urlConfigured === "boolean" ? { urlConfigured: gill.urlConfigured } : {}),
		...(gill && typeof gill.reason === "string" ? { reason: gill.reason } : {}),
		...(gill && typeof gill.stage === "string" ? { stage: gill.stage } : {}),
		...(gill && typeof gill.outcome === "string" ? { outcome: gill.outcome } : {}),
		...(gill && isRecord(gill.decisionFallback) && typeof gill.decisionFallback.enabled === "boolean"
			? { decisionFallbackEnabled: gill.decisionFallback.enabled }
			: {}),
	};
}

async function collectSessionFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	const visit = async (target: string): Promise<void> => {
		let stat;
		try {
			stat = await fs.stat(target);
		} catch {
			return;
		}
		if (stat.isFile()) {
			if (target.endsWith(".jsonl")) files.push(target);
			return;
		}
		if (!stat.isDirectory()) return;
		let entries;
		try {
			entries = await fs.readdir(target, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) await visit(path.join(target, entry.name));
	};
	await visit(root);
	return files.sort();
}

function usageFromMessage(message: Record<string, unknown>): SessionUsage {
	const usage = isRecord(message.usage) ? message.usage : undefined;
	const uncached = finiteNumber(usage?.input);
	const cacheRead = finiteNumber(usage?.cacheRead);
	const cacheWrite = finiteNumber(usage?.cacheWrite);
	const output = finiteNumber(usage?.output);
	return {
		uncachedInputTokens: uncached,
		cachedInputTokens: cacheRead,
		cacheWriteInputTokens: cacheWrite,
		outputTokens: output,
		totalTokens: uncached + cacheRead + cacheWrite + output,
	};
}

function addUsage(target: SessionUsage, value: SessionUsage): void {
	target.uncachedInputTokens += value.uncachedInputTokens;
	target.cachedInputTokens += value.cachedInputTokens;
	target.cacheWriteInputTokens += value.cacheWriteInputTokens;
	target.outputTokens += value.outputTokens;
	target.totalTokens += value.totalTokens;
}

function parseSessionLines(lines: readonly string[]): SessionAnalysis {
	const usage: SessionUsage = {
		uncachedInputTokens: 0,
		cachedInputTokens: 0,
		cacheWriteInputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
	};
	let toolCalls = 0;
	let finalAnswer = "";
	const providerErrors: string[] = [];
	const gillStates: GillStateEntry[] = [];
	const toolGill: ToolGillEvidence[] = [];
	let redactionFailure = false;

	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		if (parsed.type === "custom" && parsed.customType === "gill-state") {
			const state = parseGillState(parsed.data);
			if (state) gillStates.push(state);
			continue;
		}
		if (parsed.type !== "message" || !isRecord(parsed.message)) continue;
		const message = parsed.message;
		const role = message.role;
		if (role === "assistant") {
			addUsage(usage, usageFromMessage(message));
			const content = Array.isArray(message.content) ? message.content : [];
			const textParts: string[] = [];
			for (const block of content) {
				if (!isRecord(block)) continue;
				if (block.type === "toolCall") toolCalls++;
				if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
			}
			const text = textParts.join("").trim();
			if (text.length > 0) finalAnswer = text;
			if (typeof message.errorMessage === "string" && message.errorMessage.trim().length > 0) {
				providerErrors.push(message.errorMessage);
			}
			if (message.stopReason === "error") providerErrors.push("assistant stopReason=error");
			continue;
		}
		if (role === "toolResult" || role === "bashExecution") {
			const details = isRecord(message.details) ? message.details : undefined;
			const detailsMeta = details && isRecord(details.meta) ? details.meta : undefined;
			const messageMeta = isRecord(message.meta) ? message.meta : undefined;
			if (detailsMeta?.redactionFailed === true || messageMeta?.redactionFailed === true) redactionFailure = true;
			if (typeof message.output === "string" && containsWithheldRedactionMarker(message.output)) {
				redactionFailure = true;
			}
			const content = Array.isArray(message.content) ? message.content : [];
			for (const block of content) {
				if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
				if (containsWithheldRedactionMarker(block.text)) redactionFailure = true;
			}
			const evidence = parseToolGill(detailsMeta) ?? parseToolGill(messageMeta);
			if (evidence) toolGill.push({ ...evidence, ...(typeof message.toolName === "string" ? { toolName: message.toolName } : {}) });
		}
	}

	const analysis = analyzeSessionLines(lines, "<session>");
	const exported = extractSessionRecords(lines, { session: "<session>" });
	let followUpReads = 0;
	for (const record of exported.records) followUpReads += record.followUpReads;
	return {
		lines: [...lines],
		usage,
		toolCalls,
		finalAnswer,
		providerErrors,
		gillStates,
		toolGill,
		followUpReads,
		reopenedResults: analysis.reopenedResults,
		reopenCalls: analysis.reopenCalls,
		redactionFailure,
	};
}

async function readSessionAnalysis(sessionDir: string): Promise<{ analysis?: SessionAnalysis; error?: string }> {
	const files = await collectSessionFiles(sessionDir);
	if (files.length === 0) return { error: "missing-session" };
	if (files.length > 1) return { error: "multiple-sessions" };
	const text = await Bun.file(files[0]!).text();
	const analysis = parseSessionLines(text.split("\n"));
	return { analysis };
}

async function readSessionTokens(sessionDir: string): Promise<number> {
	const files = await collectSessionFiles(sessionDir);
	let total = 0;
	for (const file of files) {
		let text = "";
		try {
			text = await Bun.file(file).text();
		} catch {
			continue;
		}
		for (const raw of text.split("\n")) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (!isRecord(parsed) || parsed.type !== "message" || !isRecord(parsed.message)) continue;
				if (parsed.message.role !== "assistant") continue;
				total += usageFromMessage(parsed.message).totalTokens;
			} catch {
				// A partial last line while the child is still writing is ignored until the next poll.
			}
		}
	}
	return total;
}

function classifyProviderFailure(text: string): string {
	const lower = text.toLowerCase();
	if (
		lower.includes("401") ||
		lower.includes("403") ||
		lower.includes("unauthor") ||
		lower.includes("authentication") ||
		lower.includes("invalid api key") ||
		lower.includes("api key") ||
		lower.includes("not logged in") ||
		lower.includes("login required") ||
		lower.includes("credential") ||
		lower.includes("oauth") ||
		lower.includes("token expired")
	) {
		return "auth-error";
	}
	if (lower.includes("429") || lower.includes("rate limit") || lower.includes("quota") || lower.includes("billing")) {
		return "rate-limit";
	}
	if (
		lower.includes("econnrefused") ||
		lower.includes("enotfound") ||
		lower.includes("etimedout") ||
		lower.includes("timeout") ||
		lower.includes("connection") ||
		lower.includes("network") ||
		lower.includes("transport") ||
		lower.includes("socket")
	) {
		return "connection-error";
	}
	return "provider-error";
}

export function proofValidation(
	analysis: SessionAnalysis,
	arm: Arm,
): { ok: true } | { ok: false; reason: string } {
	const settings: ArmSettings = ARM_SETTINGS[arm];
	if (analysis.gillStates.length === 0) return { ok: false, reason: "missing-gill-state" };
	if (analysis.redactionFailure === true) return { ok: false, reason: "redaction-failure" };
	for (const state of analysis.gillStates) {
		if (arm === "off") {
			if (state.enabled !== false) return { ok: false, reason: "gill-enabled-in-off-run" };
		} else {
			if (state.enabled !== true) return { ok: false, reason: "gill-disabled-in-on-run" };
			if (state.scorer !== "bm25") return { ok: false, reason: "scorer-not-builtin-bm25" };
			if (state.urlConfigured !== false) return { ok: false, reason: "gill-url-configured" };
			if (state.previewEnabled !== settings.previewEnabled) {
				return { ok: false, reason: "preview-switch-mismatch" };
			}
			if ((state.exactPreviewNoticeEnabled ?? false) !== (settings.exactPreviewNoticeEnabled ?? false)) {
				return { ok: false, reason: "preview-notice-switch-mismatch" };
			}
			if ((state.firstRequestPreviewEnabled ?? false) !== (settings.firstRequestPreviewEnabled ?? false)) {
				return { ok: false, reason: "first-request-preview-switch-mismatch" };
			}
			if (state.lossyPreviewEnabled !== settings.lossyPreviewEnabled) {
				return { ok: false, reason: "lossy-preview-switch-mismatch" };
			}
			if (state.guardsEnabled !== settings.guardsEnabled) {
				return { ok: false, reason: "guards-switch-mismatch" };
			}
			if (state.exhaustiveEnabled !== settings.exhaustiveEnabled) {
				return { ok: false, reason: "exhaustive-switch-mismatch" };
			}
			if (state.decisionFallbackEnabled !== settings.decisionEnabled) {
				return { ok: false, reason: "decision-switch-mismatch" };
			}
		}
	}
	if (arm === "off") {
		for (const evidence of analysis.toolGill) {
			if (evidence.shapingKind === "gill" || evidence.enabled === true) {
				return { ok: false, reason: "gill-active-in-off-run" };
			}
		}
	} else {
		for (const evidence of analysis.toolGill) {
			if (evidence.enabled === false) return { ok: false, reason: "tool-reports-gill-disabled-in-on-run" };
			if (evidence.scorer !== undefined && evidence.scorer !== "bm25") {
				return { ok: false, reason: "tool-scorer-not-builtin-bm25" };
			}
			if (evidence.urlConfigured === true) return { ok: false, reason: "tool-gill-url-configured" };
			if (settings.decisionEnabled !== true && evidence.decisionFallbackEnabled === true) {
				return { ok: false, reason: "tool-decision-fallback-enabled" };
			}
		}
	}
	return { ok: true };
}

function makeFakeAnswerChecking(
	check: { groups?: string[][]; values?: string[]; caseInsensitive?: boolean },
	answer: string,
	kind: "answerContainsAllGroups" | "answerNotContains",
): boolean {
	const haystack = check.caseInsensitive ? answer.toLowerCase() : answer;
	if (kind === "answerContainsAllGroups") {
		const groups = check.groups ?? [];
		return groups.every(group =>
			group.some(alternative => {
				const needle = check.caseInsensitive ? alternative.toLowerCase() : alternative;
				return haystack.includes(needle);
			}),
		);
	}
	return (check.values ?? []).every(value => {
		const needle = check.caseInsensitive ? value.toLowerCase() : value;
		return !haystack.includes(needle);
	});
}

export function answerContainsOrderedRecords(answer: string, records: readonly string[]): boolean {
	if (records.length === 0) return false;
	let cursor = 0;
	for (const record of records) {
		if (record.length === 0) return false;
		const index = answer.indexOf(record, cursor);
		if (index < 0) return false;
		cursor = index + record.length;
	}
	return true;
}

async function runCommandCheck(command: string, cwd: string): Promise<boolean> {
	const child = Bun.spawn(["bash", "-lc", command], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			child.kill("SIGTERM");
		} catch {
			// The command may already have exited.
		}
	}, 60_000);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		void stdout;
		void stderr;
		return !timedOut && exitCode === 0;
	} finally {
		clearTimeout(timer);
	}
}

async function evaluateChecks(
	scenario: Scenario,
	analysis: SessionAnalysis,
	projectDir: string,
): Promise<{ passed: boolean; checks: CheckResult[] }> {
	const checks: CheckResult[] = [];
	for (const check of scenario.checks) {
		let pass = false;
		if (check.kind === "answerContainsAllGroups" || check.kind === "answerNotContains") {
			pass = makeFakeAnswerChecking(check, analysis.finalAnswer, check.kind);
		} else if (check.kind === "answerContainsOrderedRecords") {
			let records = check.records ?? [];
			if (records.length === 0 && check.path) {
				try {
					const fileText = await Bun.file(path.join(projectDir, check.path)).text();
					records = fileText
						.split(/\r?\n/)
						.filter(line => line.length > 0 && (check.contains === undefined || line.includes(check.contains)));
				} catch {
					records = [];
				}
			}
			pass = answerContainsOrderedRecords(analysis.finalAnswer, records);
		} else if (check.kind === "fileContains" && check.path && check.text !== undefined) {
			try {
				pass = (await Bun.file(path.join(projectDir, check.path)).text()).includes(check.text);
			} catch {
				pass = false;
			}
		} else if (check.kind === "command" && check.command) {
			pass = await runCommandCheck(check.command, projectDir);
		}
		checks.push({ kind: check.kind, pass });
	}
	return { passed: checks.every(check => check.pass), checks };
}

let activeChild: ReturnType<typeof Bun.spawn> | undefined;
let interruptedSignal: string | undefined;

function installSignalHandlers(): () => void {
	const handler = (signal: NodeJS.Signals): void => {
		interruptedSignal = signal;
		try {
			activeChild?.kill(signal);
		} catch {
			// Child may already have exited.
		}
	};
	process.on("SIGINT", handler);
	process.on("SIGTERM", handler);
	return () => {
		process.off("SIGINT", handler);
		process.off("SIGTERM", handler);
	};
}

async function spawnGjcRun(args: {
	options: RunnerOptions;
	scenario: Scenario;
	arm: Arm;
	agentDir: string;
	projectDir: string;
	sessionDir: string;
}): Promise<RawRunResult> {
	const { options, scenario, arm, agentDir, projectDir, sessionDir } = args;
	const toolFilter = ARM_TOOL_FILTERS[arm];
	const command = [
		process.execPath,
		CLI_ENTRY,
		"--print",
		"--model",
		options.model,
		"--session-dir",
		sessionDir,
		"--no-mcp",
		"--no-lsp",
		"--no-title",
		...(toolFilter ? ["--tools", toolFilter.join(",")] : []),
		...scenario.prompts,
	];
	const env = {
		...process.env,
		GJC_CODING_AGENT_DIR: agentDir,
		PI_CODING_AGENT_DIR: agentDir,
		GJC_SDK_BROKER_AUTOSTART: "0",
	};
	const started = performance.now();
	const child = Bun.spawn(command, {
		cwd: projectDir,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	activeChild = child;
	const stdoutPromise = new Response(child.stdout).text();
	const stderrPromise = new Response(child.stderr).text();
	let tokenCapExceeded = false;
	let timedOut = false;
	const deadline = Date.now() + options.maxRunMs;
	const timer = setInterval(() => {
		if (Date.now() > deadline) {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// Child may already have exited.
			}
		}
		void readSessionTokens(sessionDir)
			.then(total => {
				if (total > options.maxTokensPerRun) {
					tokenCapExceeded = true;
					try {
						child.kill("SIGTERM");
					} catch {
						// Child may already have exited.
					}
				}
			})
			.catch(() => undefined);
	}, 200);
	let exitCode: number;
	let stdout: string;
	let stderr: string;
	try {
		[stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, child.exited]);
	} finally {
		clearInterval(timer);
		activeChild = undefined;
	}
	void stdout;
	void stderr;
	if (interruptedSignal !== undefined) throw new RunnerStopError("Interrupted by signal; finished runs were preserved");
	return {
		exitCode,
		wallMs: Math.max(0, Math.round(performance.now() - started)),
		tokenCapExceeded,
		timedOut,
		interrupted: interruptedSignal !== undefined,
		sessionDir,
		projectDir,
	};
}

function classifyInvalidRun(args: {
	analysis?: SessionAnalysis;
	sessionError?: string;
	exitCode: number;
	arm: Arm;
	totalTokens: number;
	maxTokensPerRun: number;
	tokenCapExceeded: boolean;
	timedOut: boolean;
}): { reason: string; retryable: boolean } | undefined {
	const { analysis, sessionError, exitCode, arm, totalTokens, maxTokensPerRun, tokenCapExceeded, timedOut } = args;
	if (tokenCapExceeded || totalTokens > maxTokensPerRun) return { reason: "token-cap", retryable: false };
	if (timedOut) return { reason: "run-timeout", retryable: true };
	if (sessionError) return { reason: sessionError, retryable: sessionError === "missing-session" };
	if (!analysis) return { reason: "missing-session", retryable: true };
	const proof = proofValidation(analysis, arm);
	if (!proof.ok && proof.reason !== "missing-gill-state") {
		return { reason: `proof-${proof.reason}`, retryable: false };
	}
	if (analysis.providerErrors.length > 0) {
		const category = classifyProviderFailure(analysis.providerErrors.join("\n"));
		return { reason: category, retryable: true };
	}
	if (exitCode !== 0) return { reason: "process-exit", retryable: true };
	if (!proof.ok) return { reason: `proof-${proof.reason}`, retryable: false };
	return undefined;
}

export function plannedSlots(
	scenarios: readonly Scenario[],
	runsPerArm: number,
	arms: readonly Arm[],
): Array<{ scenario: Scenario; arm: Arm; runIndex: number; orderIndex: number }> {
	const result: Array<{ scenario: Scenario; arm: Arm; runIndex: number; orderIndex: number }> = [];
	for (let scenarioOrder = 0; scenarioOrder < scenarios.length; scenarioOrder++) {
		const scenario = scenarios[scenarioOrder]!;
		let orderIndex = 0;
		for (let runIndex = 0; runIndex < runsPerArm; runIndex++) {
			const startIndex = (scenarioOrder + runIndex) % arms.length;
			for (let offset = 0; offset < arms.length; offset++) {
				const arm = arms[(startIndex + offset) % arms.length]!;
				result.push({
					scenario,
					arm,
					runIndex,
					orderIndex: orderIndex++,
				});
			}
		}
	}
	return result;
}

function runKey(scenarioId: number, arm: Arm, runIndex: number): string {
	return `${scenarioId}:${arm}:${runIndex}`;
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const temporary = `${filePath}.${process.pid}.tmp`;
	await Bun.write(temporary, `${JSON.stringify(value, null, 2)}\n`);
	await fs.rename(temporary, filePath);
}

function validateResultsState(value: unknown): ResultsState {
	if (!isRecord(value) || value.version !== 1) throw new RunnerStopError("Result file is not a compatible runner state");
	const requiredStrings = ["headSha", "model", "platform", "arch", "osRelease", "createdAt", "updatedAt"];
	for (const key of requiredStrings) {
		if (typeof value[key] !== "string") throw new RunnerStopError(`Result file is missing ${key}`);
	}
	if (
		typeof value.sourceDirty !== "boolean" ||
		(value.sourceStatusDigest !== undefined && typeof value.sourceStatusDigest !== "string") ||
		typeof value.smoke !== "boolean" ||
		!Array.isArray(value.scenarioIds) ||
		!value.scenarioIds.every(item => typeof item === "number") ||
		typeof value.runsPerArm !== "number" ||
		!Array.isArray(value.runs) ||
		!Array.isArray(value.invalidAttempts)
	) {
		throw new RunnerStopError("Result file is missing required fields");
	}
	let arms: Arm[] = [...DEFAULT_ARMS];
	if (value.arms !== undefined) {
		if (!Array.isArray(value.arms) || value.arms.length === 0) throw new RunnerStopError("Result file has invalid arms");
		arms = [];
		for (const arm of value.arms) {
			if (typeof arm !== "string" || !ARM_NAMES.includes(arm as Arm)) {
				throw new RunnerStopError("Result file has an unknown arm profile");
			}
			if (!arms.includes(arm as Arm)) arms.push(arm as Arm);
		}
	}
	return { ...value, arms } as unknown as ResultsState;
}

function formatNumber(value: number): string {
	return String(Math.round(value));
}

function formatDecimal(value: number): string {
	return (Math.round(value * 10) / 10).toString();
}

function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle]!;
	return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function medianMetric(runs: readonly CompletedRun[], metric: keyof RunMetrics): number | null {
	return median(runs.map(run => run.metrics[metric]));
}

function medianValue(runs: readonly CompletedRun[], select: (run: CompletedRun) => number): number | null {
	return median(runs.map(select));
}

function runSort(a: CompletedRun, b: CompletedRun): number {
	return a.scenarioId - b.scenarioId || a.orderIndex - b.orderIndex;
}

export function buildMarkdown(state: ResultsState): string {
	const runs = [...state.runs].sort(runSort);
	const byTask = new Map<number, { slug: string; byArm: Map<Arm, CompletedRun[]> }>();
	for (const run of runs) {
		let group = byTask.get(run.scenarioId);
		if (!group) {
			group = { slug: run.scenarioSlug, byArm: new Map() };
			byTask.set(run.scenarioId, group);
		}
		const armRuns = group.byArm.get(run.arm) ?? [];
		armRuns.push(run);
		group.byArm.set(run.arm, armRuns);
	}
	const runsFor = (group: { byArm: Map<Arm, CompletedRun[]> }, arm: Arm): CompletedRun[] =>
		group.byArm.get(arm) ?? [];
	const lines: string[] = [];
	lines.push("### Gill live comparison");
	lines.push(
		`- Source: \`${state.headSha}\`${state.sourceDirty ? " (dirty working tree; harness/smoke only)" : " (clean)"}`,
	);
	lines.push(`- Model: \`${state.model}\``);
	lines.push(`- OS: ${state.platform} ${state.osRelease} (${state.arch})`);
	lines.push(
		`- Mode: ${state.smoke ? "smoke (1 run/arm, selected scenario)" : `${state.runsPerArm} runs/arm, alternating, sequential`}${state.arms.length === 2 && state.arms[0] === "off" && state.arms[1] === "on" ? "" : `; arms ${state.arms.join(", ")}`}`,
	);
	lines.push(`- Valid runs: ${runs.length}/${state.scenarioIds.length * state.runsPerArm * state.arms.length}`);
	lines.push(`- Invalid attempts retried: ${state.invalidAttempts.length}`);
	lines.push("");
	lines.push("#### Arm settings");
	lines.push("| Arm | Requested tools | gill.enabled | gill.preview.enabled | gill.preview.notice.enabled | gill.preview.firstRequest.enabled | gill.preview.lossy | gill.guards.enabled | gill.exhaustive.enabled | gill.decision.enabled |");
	lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
	for (const arm of state.arms) {
		const settings: ArmSettings = ARM_SETTINGS[arm];
		const show = (value: boolean | undefined) => (value === undefined ? "unchanged" : value ? "true" : "false");
		const tools = ARM_TOOL_FILTERS[arm];
		lines.push(
			`| ${arm} | ${tools ? tools.join(", ") : "default"} | ${settings.enabled ? "true" : "false"} | ${show(settings.previewEnabled)} | ${show(settings.exactPreviewNoticeEnabled)} | ${show(settings.firstRequestPreviewEnabled)} | ${show(settings.lossyPreviewEnabled)} | ${show(settings.guardsEnabled)} | ${show(settings.exhaustiveEnabled)} | ${show(settings.decisionEnabled)} |`,
		);
	}
	const toolRestrictedArms = state.arms.filter(arm => ARM_TOOL_FILTERS[arm] !== undefined);
	if (toolRestrictedArms.length > 0) {
		lines.push(
			`- Comparison-only arm(s): ${toolRestrictedArms.map(arm => `\`${arm}\` (${ARM_TOOL_FILTERS[arm]!.join(", ")})`).join(", ")} pass --tools with only the listed built-in requests (the CLI may auto-add companion tools); not default and excluded from OFF/ON gates.`,
		);
	}
	lines.push("");
	lines.push("#### Every run");
	lines.push(
		"| Task | Arm | Run | Pass | Uncached in | Cached read | Cache write | Total in | Output | Tool calls | Follow-up reads | Reopens (results/calls) | Wall ms |",
	);
	lines.push("| ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
	for (const run of runs) {
		lines.push(
			`| ${run.scenarioId} | ${run.arm} | ${run.runIndex + 1} | ${run.passed ? "pass" : "fail"} | ${formatNumber(run.metrics.uncachedInputTokens)} | ${formatNumber(run.metrics.cachedInputTokens)} | ${formatNumber(run.metrics.cacheWriteInputTokens)} | ${formatNumber(run.metrics.totalInputTokens)} | ${formatNumber(run.metrics.outputTokens)} | ${formatNumber(run.metrics.toolCalls)} | ${formatNumber(run.metrics.followUpReads)} | ${run.metrics.reopenedResults}/${run.metrics.reopenCalls} | ${formatNumber(run.metrics.wallMs)} |`,
		);
	}
	lines.push("");
	lines.push("#### Per-task summed runs");
	lines.push("| Task | Arm | Runs (pass) | Summed uncached in | Summed cached read | Summed total in |");
	lines.push("| ---: | --- | --- | ---: | ---: | ---: |");
	for (const [taskId, group] of [...byTask.entries()].sort((a, b) => a[0] - b[0])) {
		for (const arm of state.arms) {
			const armRuns = runsFor(group, arm);
			const passed = armRuns.filter(run => run.passed).length;
			const sum = (metric: "uncachedInputTokens" | "cachedInputTokens" | "totalInputTokens") =>
				armRuns.length === 0 ? "n/a" : formatNumber(armRuns.reduce((total, run) => total + run.metrics[metric], 0));
			lines.push(
				`| ${taskId} | ${arm} | ${armRuns.length} (${passed}) | ${sum("uncachedInputTokens")} | ${sum("cachedInputTokens")} | ${sum("totalInputTokens")} |`,
			);
		}
	}
	lines.push("");
	lines.push("#### Per-task medians");
	lines.push(
		"| Task | Arm | Runs (pass) | Median uncached in | Median cached read | Median cache write | Median total in | Median output | Median tool calls | Median follow-up reads | Median reopens (results/calls) | Median wall ms |",
	);
	lines.push("| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
	for (const [taskId, group] of [...byTask.entries()].sort((a, b) => a[0] - b[0])) {
		for (const arm of state.arms) {
			const armRuns = runsFor(group, arm);
			const passed = armRuns.filter(run => run.passed).length;
			const reopenResults = medianValue(armRuns, run => run.metrics.reopenedResults);
			const reopenCalls = medianValue(armRuns, run => run.metrics.reopenCalls);
			const value = (metric: keyof RunMetrics) => {
				const result = medianMetric(armRuns, metric);
				return result === null ? "n/a" : formatNumber(result);
			};
			lines.push(
				`| ${taskId} | ${arm} | ${armRuns.length} (${passed}) | ${value("uncachedInputTokens")} | ${value("cachedInputTokens")} | ${value("cacheWriteInputTokens")} | ${value("totalInputTokens")} | ${value("outputTokens")} | ${value("toolCalls")} | ${value("followUpReads")} | ${reopenResults === null ? "n/a" : formatNumber(reopenResults)}/${reopenCalls === null ? "n/a" : formatNumber(reopenCalls)} | ${value("wallMs")} |`,
			);
		}
	}
	lines.push("");
	lines.push("#### Gate items from #9115");
	lines.push("| Gate item | Status | Evidence |");
	lines.push("| --- | --- | --- |");
	const fullRun = !state.smoke && state.runsPerArm === 3 && state.scenarioIds.length === 12;
	const cleanFullRun = fullRun && !state.sourceDirty;
	const hasOffOnPair = state.arms.includes("off") && state.arms.includes("on");
	const totalOffPasses = runs.filter(run => run.arm === "off" && run.passed).length;
	const totalOnPasses = runs.filter(run => run.arm === "on" && run.passed).length;
	let livePassGate: "pass" | "fail" | "not measured" = "not measured";
	let livePassEvidence =
		fullRun && state.sourceDirty
			? "not measured (source working tree was dirty)"
			: "not measured (full 12-scenario, 3-runs/arm off/on comparison required)";
	if (cleanFullRun && hasOffOnPair) {
		let regression = false;
		const regressionTasks: number[] = [];
		for (const [taskId, group] of byTask) {
			const offRuns = runsFor(group, "off");
			const onRuns = runsFor(group, "on");
			const offPassed = offRuns.filter(run => run.passed).length;
			const onPassed = onRuns.filter(run => run.passed).length;
			if (offPassed === 3 && onRuns.length - onPassed >= 2) {
				regression = true;
				regressionTasks.push(taskId);
			}
		}
		livePassGate = totalOnPasses >= totalOffPasses && !regression ? "pass" : "fail";
		livePassEvidence = `passes off ${totalOffPasses}, on ${totalOnPasses}${regression ? `; regression on task(s) ${regressionTasks.join(", ")}` : "; no 3/3 -> 1/3 task regression"}`;
	}
	lines.push(
		`| Live passes with Gill on are at least as many as with it off, and no task goes from passing all 3 runs to failing 2 or more | ${livePassGate} | ${livePassEvidence} |`,
	);

	let medianInputGate: "pass" | "fail" | "not measured" = "not measured";
	let medianInputEvidence =
		fullRun && state.sourceDirty
			? "not measured (source working tree was dirty)"
			: "not measured (requires tasks 1-11 at 3 runs/arm)";
	if (cleanFullRun && hasOffOnPair) {
		const deltas: number[] = [];
		const percentDeltas: number[] = [];
		let complete = true;
		for (let taskId = 1; taskId <= 11; taskId++) {
			const group = byTask.get(taskId);
			const offRuns = group ? runsFor(group, "off") : [];
			const onRuns = group ? runsFor(group, "on") : [];
			if (!group || offRuns.length !== 3 || onRuns.length !== 3) {
				complete = false;
				break;
			}
			const off = medianMetric(offRuns, "totalInputTokens");
			const on = medianMetric(onRuns, "totalInputTokens");
			if (off === null || on === null) {
				complete = false;
				break;
			}
			deltas.push(on - off);
			if (off > 0) percentDeltas.push(((on - off) / off) * 100);
		}
		if (complete) {
			const deltaMedian = median(deltas);
			const percentMedian = median(percentDeltas);
			medianInputGate = deltaMedian !== null && deltaMedian < 0 ? "pass" : "fail";
			medianInputEvidence = `median per-task delta ${deltaMedian === null ? "n/a" : formatDecimal(deltaMedian)} tokens${percentMedian === null ? "" : ` (${formatDecimal(percentMedian)}%)`}`;
		}
	}
	lines.push(
		`| Across tasks 1-11, the median change in total live input tokens is below zero | ${medianInputGate} | ${medianInputEvidence} |`,
	);

	let task12Gate: "pass" | "fail" | "not measured" = "not measured";
	let task12Evidence =
		fullRun && state.sourceDirty
			? "not measured (source working tree was dirty)"
			: "not measured (requires task 12 at 3 runs/arm)";
	if (cleanFullRun && hasOffOnPair) {
		const group = byTask.get(12);
		if (group && runsFor(group, "off").length === 3 && runsFor(group, "on").length === 3) {
			const off = medianMetric(runsFor(group, "off"), "totalInputTokens");
			const on = medianMetric(runsFor(group, "on"), "totalInputTokens");
			if (off !== null && on !== null && off > 0) {
				const increase = ((on - off) / off) * 100;
				task12Gate = increase <= 2 ? "pass" : "fail";
				task12Evidence = `off ${formatNumber(off)}, on ${formatNumber(on)} (${formatDecimal(increase)}% change)`;
			}
		}
	}
	lines.push(
		`| Live task 12 uses at most 2% more input tokens | ${task12Gate} | ${task12Evidence} |`,
	);
	lines.push(
		"| Replay total input tokens lower than today | not measured | Deterministic replay is measured by `bun scripts/gill-replay.ts`; the live runner does not alter or substitute it |",
	);
	lines.push(
		"| Replay known relevant lines kept no lower and no error line lost | not measured | Deterministic replay is measured by `bun scripts/gill-replay.ts` |",
	);
	lines.push(
		"| Shaping a 5,000-line result takes under 200 ms at p95 | not measured | Measured by the replay benchmark (`bun scripts/gill-replay.ts`) |",
	);
	lines.push(
		`| Gate and scenarios unchanged after results were seen | ${state.sourceDirty ? "not measured" : "pass"} | ${state.sourceDirty ? "Source working tree was dirty; commit a clean checkout before reporting this gate" : "Runner loads the committed fixed scenario files read-only and does not edit thresholds or scenarios"} |`,
	);
	lines.push("");
	lines.push(GATE_FOOTER);
	return lines.join("\n");
}

async function runOneAttempt(args: {
	options: RunnerOptions;
	scenario: Scenario;
	arm: Arm;
	runIndex: number;
	orderIndex: number;
	agentDirMode: "temporary" | "dedicated";
}): Promise<{ completed?: CompletedRun; invalid?: InvalidAttempt }> {
	const { options, scenario, arm, runIndex, orderIndex, agentDirMode } = args;
	const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "gill-live-project-"));
	const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "gill-live-session-"));
	let agentDir: string;
	let temporaryAgentDir: string | undefined;
	let agentDirBefore: Set<string> | undefined;
	if (agentDirMode === "temporary") {
		temporaryAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gill-live-agent-"));
		agentDir = temporaryAgentDir;
	} else {
		agentDir = options.agentDir!;
		agentDirBefore = new Set(await listAgentPaths(agentDir));
	}
	let lease: ConfigLease | undefined;
	try {
		await materializeStartingState(scenario, projectDir);
		lease = await applyGillConfig(agentDir, arm, agentDirMode === "temporary");
		const raw = await spawnGjcRun({ options, scenario, arm, agentDir, projectDir, sessionDir });
		const session = await readSessionAnalysis(sessionDir);
		const totalTokens = session.analysis?.usage.totalTokens ?? 0;
		const invalid = classifyInvalidRun({
			analysis: session.analysis,
			sessionError: session.error,
			exitCode: raw.exitCode,
			arm,
			totalTokens,
			maxTokensPerRun: options.maxTokensPerRun,
			tokenCapExceeded: raw.tokenCapExceeded,
			timedOut: raw.timedOut,
		});
		if (invalid) {
			return {
				invalid: {
					scenarioId: scenario.id,
					arm,
					runIndex,
					reason: invalid.reason,
					retryable: invalid.retryable,
				},
			};
		}
		const analysis = session.analysis!;
		const evaluated = await evaluateChecks(scenario, analysis, projectDir);
		if (options.recordsOut) {
			const exported = extractSessionRecords(analysis.lines, { scenario: scenario.id, arm, runIndex });
			await fs.mkdir(path.dirname(options.recordsOut), { recursive: true });
			await fs.appendFile(options.recordsOut, `${JSON.stringify(exported)}\n`);
		}
		const metrics: RunMetrics = {
			uncachedInputTokens: analysis.usage.uncachedInputTokens,
			cachedInputTokens: analysis.usage.cachedInputTokens,
			cacheWriteInputTokens: analysis.usage.cacheWriteInputTokens,
			totalInputTokens:
				analysis.usage.uncachedInputTokens +
				analysis.usage.cachedInputTokens +
				analysis.usage.cacheWriteInputTokens,
			outputTokens: analysis.usage.outputTokens,
			toolCalls: analysis.toolCalls,
			followUpReads: analysis.followUpReads,
			reopenedResults: analysis.reopenedResults,
			reopenCalls: analysis.reopenCalls,
			wallMs: raw.wallMs,
		};
		return {
			completed: {
				scenarioId: scenario.id,
				scenarioSlug: scenario.slug,
				arm,
				runIndex,
				orderIndex,
				passed: evaluated.passed,
				metrics,
				checks: evaluated.checks,
			},
		};
	} finally {
		await lease?.restore().catch(() => undefined);
		if (agentDirBefore) await cleanupNewAgentPaths(agentDir, agentDirBefore).catch(() => undefined);
		await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
		await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
		if (temporaryAgentDir) await fs.rm(temporaryAgentDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

function updateState(state: ResultsState, changes: Partial<Pick<ResultsState, "runs" | "invalidAttempts" | "abortedReason">>): ResultsState {
	return {
		...state,
		...changes,
		updatedAt: new Date().toISOString(),
	};
}

async function main(): Promise<void> {
	const options = parseOptions(process.argv.slice(2));
	const agentDir = options.agentDir ? await validateDedicatedAgentDir(options.agentDir) : undefined;
	const selected = await resolveSelectedScenarios(options);
	await cleanupStaleResultTemps(options.resultsPath);
	const excludedOutputPaths = [
		options.resultsPath,
		options.resultsPath.replace(/\.json$/i, "") + ".md",
		...(options.recordsOut === undefined ? [] : [options.recordsOut]),
	];
	const { headSha, dirty, statusDigest } = await sourceState(excludedOutputPaths);
	if (!selected.smoke && dirty && !options.allowDirty) {
		throw new RunnerUsageError("Source working tree is dirty; commit/stash or pass --allow-dirty for harness validation");
	}
	const runsPerArm = selected.smoke ? 1 : RUNS_PER_ARM;
	const scenarioIds = selected.scenarios.map(scenario => scenario.id).sort((a, b) => a - b);
	let state: ResultsState;
	if (options.resume) {
		let existing: string;
		try {
			existing = await Bun.file(options.resultsPath).text();
		} catch {
			throw new RunnerUsageError("--resume requires an existing result file");
		}
		state = validateResultsState(JSON.parse(existing));
		if (state.headSha !== headSha) throw new RunnerUsageError("--resume result file belongs to a different HEAD");
		if (state.model !== options.model) throw new RunnerUsageError("--resume result file belongs to a different model");
		if (
			state.platform !== process.platform ||
			state.arch !== process.arch ||
			state.osRelease !== os.release()
		) {
			throw new RunnerUsageError("--resume result file belongs to a different OS/architecture");
		}
		if (state.smoke !== selected.smoke || state.runsPerArm !== runsPerArm) {
			throw new RunnerUsageError("--resume result file used different smoke/run settings");
		}
		if (state.scenarioIds.join(",") !== scenarioIds.join(",")) {
			throw new RunnerUsageError("--resume result file used a different scenario set");
		}
		if (state.arms.join(",") !== options.arms.join(",")) {
			throw new RunnerUsageError("--resume result file used different arm profiles");
		}
		if (state.sourceDirty !== dirty) {
			throw new RunnerUsageError("--resume result file belongs to a different source cleanliness state");
		}
		if (
			(dirty && state.sourceStatusDigest !== statusDigest) ||
			(state.sourceStatusDigest !== undefined && state.sourceStatusDigest !== statusDigest)
		) {
			throw new RunnerUsageError("--resume result file source working tree changed since the run started");
		}
		state.abortedReason = undefined;
	} else {
		try {
			await fs.stat(options.resultsPath);
			throw new RunnerUsageError("Result file already exists; pass --resume or choose another --results path");
		} catch (error) {
			if (error instanceof RunnerUsageError) throw error;
		}
		state = {
			version: 1,
			headSha,
			sourceDirty: dirty,
			sourceStatusDigest: statusDigest,
			model: options.model,
			platform: process.platform,
			arch: process.arch,
			osRelease: os.release(),
			smoke: selected.smoke,
			scenarioIds,
			runsPerArm,
			arms: [...options.arms],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			runs: [],
			invalidAttempts: [],
		};
	}
	await atomicWriteJson(options.resultsPath, state);

	const slots = plannedSlots(selected.scenarios, runsPerArm, options.arms);
	const completedKeys = new Set(state.runs.map(run => runKey(run.scenarioId, run.arm, run.runIndex)));
	const removeSignalHandlers = installSignalHandlers();
	try {
		for (const slot of slots) {
			if (completedKeys.has(runKey(slot.scenario.id, slot.arm, slot.runIndex))) continue;
			let attempts = 0;
			let completed = false;
			while (!completed) {
				attempts++;
				console.error(
					`[gill-live] task ${slot.scenario.id} ${slot.arm} run ${slot.runIndex + 1}/${runsPerArm} attempt ${attempts}`,
				);
				const result = await runOneAttempt({
					options,
					scenario: slot.scenario,
					arm: slot.arm,
					runIndex: slot.runIndex,
					orderIndex: slot.orderIndex,
					agentDirMode: options.agentDir ? "dedicated" : "temporary",
				});
				if (result.completed) {
					const runs = [...state.runs, result.completed].sort(runSort);
					state = updateState(state, { runs });
					completedKeys.add(runKey(slot.scenario.id, slot.arm, slot.runIndex));
					await atomicWriteJson(options.resultsPath, state);
					console.error(
						`[gill-live] task ${slot.scenario.id} ${slot.arm} run ${slot.runIndex + 1}: ${result.completed.passed ? "passed" : "failed"}`,
					);
					completed = true;
					continue;
				}
				const invalid = result.invalid!;
				const invalidAttempts = [...state.invalidAttempts, invalid];
				state = updateState(state, { invalidAttempts });
				await atomicWriteJson(options.resultsPath, state);
				console.error(
					`[gill-live] invalid run (${invalid.reason}); ${invalid.retryable ? "retryable" : "not retryable"}`,
				);
				if (!invalid.retryable) {
					state = updateState(state, { abortedReason: abortReasonFor(invalid.reason) });
					await atomicWriteJson(options.resultsPath, state);
					throw new RunnerStopError(`Stopped after invalid run: ${sanitizeText(invalid.reason)}`);
				}
				if (attempts >= options.maxInvalidAttempts) {
					state = updateState(state, { abortedReason: abortReasonFor(invalid.reason) });
					await atomicWriteJson(options.resultsPath, state);
					throw new RunnerStopError(
						`Stopped after ${attempts} invalid attempts for task ${slot.scenario.id} ${slot.arm} run ${slot.runIndex + 1}: ${sanitizeText(invalid.reason)}; resume later`,
					);
				}
				if (options.retryDelayMs > 0) await Bun.sleep(options.retryDelayMs);
			}
		}
	} finally {
		removeSignalHandlers();
	}
	const expectedRuns = selected.scenarios.length * runsPerArm * options.arms.length;
	if (state.runs.length !== expectedRuns) {
		throw new RunnerStopError(`Expected ${expectedRuns} completed runs, found ${state.runs.length}`);
	}
	const markdown = buildMarkdown(state);
	const markdownPath = options.resultsPath.replace(/\.json$/i, "") + ".md";
	await Bun.write(markdownPath, `${markdown}\n`);
	console.error(`[gill-live] complete: ${expectedRuns} runs; results ${options.resultsPath.replace(REPO_ROOT, ".")}`);
	console.log(markdown);
}

function abortReasonFor(reason: string): string {
	return sanitizeText(reason);
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		if (error instanceof RunnerUsageError) {
			console.error(`gill-live-runner: ${sanitizeText(error.message)}`);
			console.error("Run with --help for usage.");
			process.exit(2);
		}
		if (error instanceof RunnerStopError) {
			console.error(`gill-live-runner: ${sanitizeText(error.message)}`);
			process.exit(1);
		}
		const message = error instanceof Error ? error.message : String(error);
		console.error(`gill-live-runner: unexpected failure: ${sanitizeText(message)}`);
		process.exit(1);
	}
}
