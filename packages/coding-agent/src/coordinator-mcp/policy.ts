import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $credentialEnv } from "@gajae-code/utils/env";
import { canonicalEnvKey, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { coordinatorMcpStateRoot, gjcRoot } from "../gjc-runtime/session-layout";
import {
	DEFAULT_SESSION_IDLE_TTL_MS,
	DEFAULT_SESSION_SWEEP_INTERVAL_MS,
	MIN_SESSION_IDLE_TTL_MS,
	MIN_SESSION_SWEEP_INTERVAL_MS,
} from "./session-reaper";

export type CoordinatorMutationClass = "sessions" | "questions" | "reports";

/** Artifact reads require Linux's identity-bound `/proc/self/fd` authorization. */
export function coordinatorArtifactCapability(platform: NodeJS.Platform = process.platform): {
	available: boolean;
	reason: "artifact_identity_unavailable" | null;
} {
	return platform === "linux"
		? { available: true, reason: null }
		: { available: false, reason: "artifact_identity_unavailable" };
}

export interface CoordinatorNamespace {
	profile: string | null;
	repo: string | null;
	identity: string;
}

/** Namespace digests: sorted keys; rejects undefined/function/symbol/bigint instead of encoding them. */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	throw new Error("coordinator_namespace_invalid");
}

export function coordinatorNamespaceIdentity(env: NodeJS.ProcessEnv = process.env): string {
	return `ns1_${createHash("sha256")
		.update(
			canonicalJson({
				profile_exact: env.GJC_COORDINATOR_MCP_PROFILE ?? null,
				profile_present: env.GJC_COORDINATOR_MCP_PROFILE !== undefined,
				repo_exact: env.GJC_COORDINATOR_MCP_REPO ?? null,
				repo_present: env.GJC_COORDINATOR_MCP_REPO !== undefined,
			}),
		)
		.digest("hex")
		.slice(0, 32)}`;
}

export interface CoordinatorMcpConfig {
	allowedRoots: string[];
	managedWorktreeRoots: string[];
	mutationClasses: Set<CoordinatorMutationClass>;
	artifactByteCap: number;
	namespace: CoordinatorNamespace;
	stateRoot: string;
	codexTokenRoot: string;
	sessionCommand: string | null;
	requireWorktree: boolean;
	sessionIdleTtlMs: number;
	sessionSweepIntervalMs: number;
	forceStopEnabled: boolean;
}

export interface CoordinatorMutationRequest {
	allow_mutation?: boolean;
}

const DEFAULT_ARTIFACT_BYTE_CAP = 64 * 1024;
const MAX_ARTIFACT_BYTE_CAP = 1024 * 1024;
const MUTATION_CLASSES = new Set<CoordinatorMutationClass>(["sessions", "questions", "reports"]);
const LEGACY_MUTATION_CLASS_ALIASES = new Map<string, CoordinatorMutationClass>([
	["session", "sessions"],
	["prompt", "sessions"],
	["question", "questions"],
	["report", "reports"],
]);

// Number.parseInt reads a leading digit prefix ("64KB" -> 64, "1e6" -> 1,
// "1.5" -> 1), which would silently shrink a cap or TTL to a tiny value. Only
// plain decimal digits count; anything else falls back to the default.
function parsePositiveInt(value: string | undefined): number | undefined {
	const trimmed = (value ?? "").trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parsePositiveIntMs(value: string | undefined, fallback: number, floor: number): number {
	const parsed = parsePositiveInt(value);
	if (parsed === undefined) return fallback;
	return Math.max(floor, parsed);
}

function parseBool(value: string | undefined): boolean {
	return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

function parseList(value: string | undefined): string[] {
	return (value ?? "")
		.split(/[\n,;:]+/)
		.map(part => part.trim())
		.filter(Boolean);
}

function parseRootList(value: string | undefined): string[] {
	const normalized = (value ?? "").replace(/[\n,;]+/g, path.delimiter);
	return normalized
		.split(path.delimiter)
		.map(part => part.trim())
		.filter(Boolean);
}

const MANAGED_WORKTREE_DIR_ENV = "GJC_WORKTREE_DIR";
/** Captured at load so a later chdir or dotenv delete cannot hide the declaration. */
const startupManagedWorktreeSnapshot = projectEnvSnapshot();

/**
 * Operator value only. A project dotenv declaration, including a dynamic one,
 * must not widen managed worktree roots. An operator value the project does
 * not declare is kept.
 */
function trustedManagedWorktreeDir(env: NodeJS.ProcessEnv): string | undefined {
	const raw = env[MANAGED_WORKTREE_DIR_ENV];
	if (!raw) return undefined;
	const key = canonicalEnvKey(MANAGED_WORKTREE_DIR_ENV);
	const declared = startupManagedWorktreeSnapshot.values[key];
	const trimmed = raw.trim();
	if (
		declared !== undefined &&
		(startupManagedWorktreeSnapshot.dynamic.has(key) || declared === raw || declared === trimmed)
	) {
		return undefined;
	}
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A setting that grants access, read without the project dotenv. The trusted value
 * counts only while it is the live one. A host value the project also declares is
 * refused, and a user or agent dotenv must not then replace it with a wider one.
 * An explicit env map is the caller's value.
 */
function operatorEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	if (env !== process.env) return env[name];
	const trusted = $credentialEnv(name);
	return trusted === env[name]?.trim() ? trusted : undefined;
}

/** The older name counts only while the current one is unset, so a refused value cannot widen to it. */
function operatorMutationClasses(env: NodeJS.ProcessEnv): string | undefined {
	return env.GJC_COORDINATOR_MCP_MUTATIONS === undefined
		? operatorEnv(env, "GJC_COORDINATOR_MCP_ENABLE_MUTATION_CLASSES")
		: operatorEnv(env, "GJC_COORDINATOR_MCP_MUTATIONS");
}

function resolveManagedWorktreeRoot(root: string, configured: string | undefined): string {
	// Function replacers so a `$` in the home or repository path is kept verbatim.
	const template = (configured?.trim() || "{repo}/.worktrees").replace(/^~(?=\/|$)/, () => os.homedir());
	const resolved = template.replaceAll("{repo}", () => path.basename(root));
	return path.resolve(path.isAbsolute(resolved) ? resolved : path.join(path.dirname(root), resolved));
}

function parseMutationClasses(value: string | undefined): Set<CoordinatorMutationClass> {
	const classes = new Set<CoordinatorMutationClass>();
	for (const raw of parseList(value)) {
		const normalized = raw.toLowerCase();
		if (normalized === "all") {
			for (const mutationClass of MUTATION_CLASSES) classes.add(mutationClass);
			continue;
		}
		const mutationClass = LEGACY_MUTATION_CLASS_ALIASES.get(normalized) ?? normalized;
		if (MUTATION_CLASSES.has(mutationClass as CoordinatorMutationClass))
			classes.add(mutationClass as CoordinatorMutationClass);
	}
	return classes;
}

function parseByteCap(value: string | undefined): number {
	const parsed = parsePositiveInt(value);
	if (parsed === undefined) return DEFAULT_ARTIFACT_BYTE_CAP;
	return Math.min(parsed, MAX_ARTIFACT_BYTE_CAP);
}

function cleanScope(value: string | undefined): string | null {
	const trimmed = value?.trim();
	if (!trimmed) return null;
	return trimmed.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 100) || null;
}

function defaultCoordinatorMcpStateRoot(cwd: string, gjcSessionId?: string): string {
	return gjcSessionId
		? coordinatorMcpStateRoot(cwd, gjcSessionId)
		: path.join(gjcRoot(cwd), "state", "coordinator-mcp");
}

export function buildCoordinatorMcpConfig(env: NodeJS.ProcessEnv = process.env): CoordinatorMcpConfig {
	const stateRootOverride = env.GJC_COORDINATOR_MCP_STATE_ROOT?.trim();
	const gjcSessionId = env.GJC_SESSION_ID?.trim();
	const stateRoot = stateRootOverride || defaultCoordinatorMcpStateRoot(process.cwd(), gjcSessionId);
	const allowedRoots = parseRootList(operatorEnv(env, "GJC_COORDINATOR_MCP_WORKDIR_ROOTS")).map(root =>
		path.resolve(root),
	);
	return {
		allowedRoots,
		managedWorktreeRoots: allowedRoots.map(root => resolveManagedWorktreeRoot(root, trustedManagedWorktreeDir(env))),
		mutationClasses: parseMutationClasses(operatorMutationClasses(env)),
		artifactByteCap: parseByteCap(
			env.GJC_COORDINATOR_MCP_ARTIFACT_BYTE_CAP ?? env.GJC_COORDINATOR_MCP_ARTIFACT_MAX_BYTES,
		),
		namespace: {
			profile: cleanScope(env.GJC_COORDINATOR_MCP_PROFILE),
			repo: cleanScope(env.GJC_COORDINATOR_MCP_REPO),
			identity: coordinatorNamespaceIdentity(env),
		},
		stateRoot: path.resolve(stateRoot),
		codexTokenRoot: path.resolve(
			env.GJC_COORDINATOR_MCP_CODEX_TOKEN_ROOT?.trim() || path.join(stateRoot, "codex-tokens"),
		),
		sessionCommand: env.GJC_COORDINATOR_MCP_SESSION_COMMAND?.trim() || null,
		// A restriction: the project may add it but may not switch the operator's off.
		requireWorktree:
			parseBool(env.GJC_COORDINATOR_MCP_REQUIRE_WORKTREE) ||
			(env === process.env && parseBool($credentialEnv("GJC_COORDINATOR_MCP_REQUIRE_WORKTREE"))),
		sessionIdleTtlMs: parsePositiveIntMs(
			env.GJC_COORDINATOR_MCP_SESSION_IDLE_TTL_MS,
			DEFAULT_SESSION_IDLE_TTL_MS,
			MIN_SESSION_IDLE_TTL_MS,
		),
		sessionSweepIntervalMs: parsePositiveIntMs(
			env.GJC_COORDINATOR_MCP_SESSION_SWEEP_INTERVAL_MS,
			DEFAULT_SESSION_SWEEP_INTERVAL_MS,
			MIN_SESSION_SWEEP_INTERVAL_MS,
		),
		forceStopEnabled: parseBool(operatorEnv(env, "GJC_COORDINATOR_MCP_FORCE_STOP")),
	};
}

async function realpathIfExists(value: string): Promise<string> {
	let current = path.resolve(value);
	const missing: string[] = [];
	while (true) {
		try {
			const canonical = await fs.realpath(current);
			return path.join(canonical, ...missing.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = path.dirname(current);
			if (parent === current) throw error;
			missing.push(path.basename(current));
			current = parent;
		}
	}
}

function isInside(candidate: string, root: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

async function canonicalAllowedRoots(config: CoordinatorMcpConfig): Promise<string[]> {
	const roots = await Promise.all(config.allowedRoots.map(root => realpathIfExists(root)));
	return roots.map(root => path.resolve(root));
}

async function canonicalSessionRoots(config: CoordinatorMcpConfig): Promise<string[]> {
	const roots = await canonicalAllowedRoots(config);
	const managed = await Promise.all(config.managedWorktreeRoots.map(root => realpathIfExists(root)));
	return [...roots, ...managed.map(root => path.resolve(root))];
}

async function canonicalPersistedAllowedRoots(
	config: CoordinatorMcpConfig,
	canonicalizePath?: (value: string) => Promise<string>,
): Promise<string[]> {
	const roots = canonicalizePath
		? await Promise.all(config.allowedRoots.map(root => canonicalizePath(root)))
		: await canonicalAllowedRoots(config);
	const managed = config.managedWorktreeRoots.map(root =>
		canonicalizePath ? canonicalizePath(root) : realpathIfExists(root),
	);
	return [...roots, ...(await Promise.all(managed)).map(root => path.resolve(root))];
}

function isInsideCanonicalRoot(candidate: string, root: string, platform: NodeJS.Platform): boolean {
	if (platform !== "win32") return isInside(candidate, root);
	const windows = (value: string) => value.replaceAll("/", "\\").toLowerCase();
	const relative = path.win32.relative(windows(root), windows(candidate));
	return relative === "" || (!!relative && !relative.startsWith("..") && !path.win32.isAbsolute(relative));
}

export async function assertCoordinatorWorkdir(config: CoordinatorMcpConfig, cwd: unknown): Promise<string> {
	if (typeof cwd !== "string" || cwd.trim().length === 0) throw new Error("coordinator_workdir_required");
	if (config.allowedRoots.length === 0) throw new Error("coordinator_workdir_roots_required");
	const requested = path.resolve(cwd);
	const canonicalRequested = await realpathIfExists(requested);
	const roots = await canonicalSessionRoots(config);
	if (!roots.some(root => isInside(canonicalRequested, root))) {
		throw new Error(`coordinator_workdir_outside_allowed_roots:${requested}`);
	}
	return requested;
}

/** Revalidate persisted session locations against the current root policy. */
export async function assertCoordinatorSessionLocations(
	config: CoordinatorMcpConfig,
	cwd: unknown,
	brokerWorkspace: unknown,
	options: { canonicalizePath?: (value: string) => Promise<string>; platform?: NodeJS.Platform } = {},
): Promise<void> {
	if (typeof cwd !== "string" || cwd.trim().length === 0) throw new Error("coordinator_workdir_required");
	if (typeof brokerWorkspace !== "string" || brokerWorkspace.trim().length === 0)
		throw new Error("coordinator_workspace_required");
	if (config.allowedRoots.length === 0) throw new Error("coordinator_workdir_roots_required");
	const platform = options.platform ?? process.platform;
	const canonicalize = options.canonicalizePath ?? realpathIfExists;
	const [canonicalCwd, canonicalWorkspace, roots] = await Promise.all([
		canonicalize(cwd),
		canonicalize(brokerWorkspace),
		canonicalPersistedAllowedRoots(config, options.canonicalizePath),
	]);
	// Reauthorize both persisted locations independently. A managed worktree may
	// differ from the requested cwd, but neither may escape the current roots.
	const escaped: string[] = [];
	if (!roots.some(root => isInsideCanonicalRoot(canonicalCwd, root, platform))) escaped.push(`cwd ${canonicalCwd}`);
	if (!roots.some(root => isInsideCanonicalRoot(canonicalWorkspace, root, platform)))
		escaped.push(`workspace ${canonicalWorkspace}`);
	if (escaped.length > 0)
		// The message stays exact because isSessionAuthorityError() in server.ts matches it
		// verbatim; the escaping location rides in `cause` so a caller that logs can name it.
		throw new Error("coordinator_workdir_outside_allowed_roots", {
			cause: new Error(`outside allowed roots: ${escaped.join(", ")}`),
		});
}

export async function assertCoordinatorArtifactPath(
	config: CoordinatorMcpConfig,
	artifactPath: unknown,
): Promise<{ path: string; byteCap: number }> {
	if (typeof artifactPath !== "string" || artifactPath.trim().length === 0)
		throw new Error("coordinator_artifact_path_required");
	if (config.allowedRoots.length === 0) throw new Error("coordinator_artifact_roots_required");
	const requested = path.resolve(artifactPath);
	const canonicalRequested = await realpathIfExists(requested);
	const canonicalStateRoot = await realpathIfExists(config.stateRoot);
	if (isInside(canonicalRequested, canonicalStateRoot)) throw new Error("coordinator_artifact_state_root_denied");
	const roots = await canonicalAllowedRoots(config);
	if (!roots.some(root => isInside(canonicalRequested, root))) {
		throw new Error(`coordinator_artifact_outside_allowed_roots:${requested}`);
	}
	return { path: requested, byteCap: config.artifactByteCap };
}

export function requireCoordinatorMutation(
	config: CoordinatorMcpConfig,
	mutationClass: CoordinatorMutationClass,
	request: CoordinatorMutationRequest,
): void {
	if (!config.mutationClasses.has(mutationClass))
		throw new Error(`coordinator_mutation_class_disabled:${mutationClass}`);
	if (request.allow_mutation !== true) throw new Error(`coordinator_mutation_call_not_allowed:${mutationClass}`);
}

export function coordinatorNamespacePath(config: CoordinatorMcpConfig): string {
	return path.join(config.stateRoot, "v1", config.namespace.identity, "projections");
}

/** Opens and authorizes an artifact by the opened handle identity, not a racy pathname. */
export async function safeOpenCoordinatorArtifact(
	config: CoordinatorMcpConfig,
	artifactPath: unknown,
): Promise<fs.FileHandle> {
	if (typeof artifactPath !== "string" || artifactPath.trim().length === 0)
		throw new Error("coordinator_artifact_path_required");
	if (config.allowedRoots.length === 0) throw new Error("coordinator_artifact_roots_required");
	if (!coordinatorArtifactCapability().available) throw new Error("artifact_identity_unavailable");
	const requested = path.resolve(artifactPath);
	await assertCoordinatorArtifactPath(config, requested);
	const handle = await fs.open(requested, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW);
	try {
		const opened = await handle.stat({ bigint: true });
		if (!opened.isFile()) throw new Error("artifact_identity_unavailable");
		const canonicalTarget = await fs.realpath(`/proc/self/fd/${handle.fd}`);
		const canonicalStateRoot = await realpathIfExists(config.stateRoot);
		const roots = await canonicalAllowedRoots(config);
		if (isInside(canonicalTarget, canonicalStateRoot)) throw new Error("coordinator_artifact_state_root_denied");
		if (!roots.some(root => isInside(canonicalTarget, root)))
			throw new Error(`coordinator_artifact_outside_allowed_roots:${requested}`);
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}
