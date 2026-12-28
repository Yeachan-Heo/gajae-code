/**
 * MCP Server Manager.
 *
 * Discovers, connects to, and manages MCP servers.
 * Handles tool loading and lifecycle.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	isCanonicalMCPOAuthBinding,
	isMCPOAuthBindingTransportAdmitted,
	resolveMCPOAuthResourceOrigin,
	type TSchema,
} from "@gajae-code/ai/core";
import { getAgentDir, logger } from "@gajae-code/utils";
import type { SourceMeta } from "../capability/types";
import * as configValue from "../config/resolve-config-value";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { AuthStorage, OAuthCredential } from "../session/auth-storage";
import { pathEscapesWorkspace } from "../tools/workspace-confine";
import {
	getPrompt,
	listPrompts,
	listResources,
	listResourceTemplates,
	listTools,
	MCPConnectionCleanupFailure,
	readResource,
	serverSupportsPrompts,
	serverSupportsResources,
} from "./client";
import { loadAllMCPConfigs, validateServerConfig } from "./config";
import {
	MCPConnectionPool,
	MCPPoolAcquireAbortError,
	type MCPPoolEvent,
	type MCPPoolLease,
	MCPPoolLeaseObsoleteError,
	MCPPoolLeaseReleaseError,
} from "./pool";
import { computeMCPImplementationIdentity } from "./pool-key";
import {
	decideUntrustedProjectConfigValue,
	isProjectMcpFileSource,
	isUntrustedLifecycleToolsOnlySource,
	isUntrustedProjectMcpSource,
} from "./project-host-values";
import type { MCPProtocolObservation } from "./protocol";
import { DEFAULT_MCP_STARTUP_WAIT_MS, MAX_MCP_STARTUP_WAIT_MS, MCP_STARTUP_WAIT_GRACE_MS } from "./startup-policy";
import type { MCPToolDetails } from "./tool-bridge";
import { DeferredMCPTool, MCPTool } from "./tool-bridge";
import type { MCPToolCache } from "./tool-cache";
import { HttpTransport } from "./transports/http";
import { stdioChildEnvironment } from "./transports/stdio";
import type {
	MCPGetPromptResult,
	MCPInputRequestHandler,
	MCPPrompt,
	MCPRequestOptions,
	MCPResource,
	MCPResourceReadResult,
	MCPResourceTemplate,
	MCPServerConfig,
	MCPServerConnection,
	MCPStdioServerConfig,
	MCPToolDefinition,
} from "./types";
import { MCPExpectedFailure, MCPHttpRequestError, MCPJsonRpcError, MCPNotificationMethods } from "./types";

type ToolLoadResult = {
	connection: MCPServerConnection;
	serverTools: MCPToolDefinition[];
};

type TrackedPromise<T> = {
	promise: Promise<T>;
	status: "pending" | "fulfilled" | "rejected";
	value?: T;
	reason?: unknown;
};
type ConnectionTask = {
	name: string;
	config: MCPServerConfig;
	tracked: TrackedPromise<ToolLoadResult>;
	connectionPromise: Promise<MCPServerConnection>;
	toolsPromise: Promise<ToolLoadResult>;
	connectionAbort: AbortController;
	connectionEpoch: number;
	disconnectEpoch: number;
};

type ScopedOperation = {
	id: number;
	name: string;
	lifecycleEpoch: number;
	controller: AbortController;
	lease?: MCPPoolLease;
	leaseReady: Promise<MCPPoolLease | undefined>;
	resolveLeaseReady: (lease: MCPPoolLease | undefined) => void;
	releasePromise?: Promise<void>;
	completion: Promise<unknown>;
};
type DeferredSharedRebind = {
	lease: MCPPoolLease;
	managerEpoch: number;
};
type ActiveSharedRebind = {
	lease: MCPPoolLease;
	promise: Promise<void>;
};
type RetiredLeaseRelease = {
	name: string;
	connection: MCPServerConnection;
	poolKey: string;
	promise: Promise<void>;
};

const STARTUP_TIMEOUT_MS = DEFAULT_MCP_STARTUP_WAIT_MS;
const STARTUP_TIMEOUT_GRACE_MS = MCP_STARTUP_WAIT_GRACE_MS;
/**
 * Default ceiling on how long `discoverAndConnect` waits for a server batch to
 * come up. Deliberately short: a config with a large `timeout` must not be able
 * to hang ordinary startup. ACP lifecycle launches carry their own, larger
 * budget derived from the readiness deadline (see `maxStartupTimeoutMs`).
 */
const MAX_STARTUP_TIMEOUT_MS = MAX_MCP_STARTUP_WAIT_MS;
const DEFAULT_EXACT_CONFIG_STARTUP_TIMEOUT_MS = 30_000;
const MCP_STARTUP_TIMEOUT_PREFIX = "MCP server connection timed out during startup:";

export function isMCPStartupTimeoutError(error: unknown): boolean {
	return typeof error === "string"
		? error.startsWith(MCP_STARTUP_TIMEOUT_PREFIX)
		: error instanceof Error && error.message.startsWith(MCP_STARTUP_TIMEOUT_PREFIX);
}

export function resolveStartupTimeoutMs(configs: MCPServerConfig[], maxStartupTimeoutMs?: number): number {
	const ceiling =
		typeof maxStartupTimeoutMs === "number" && Number.isFinite(maxStartupTimeoutMs) && maxStartupTimeoutMs > 0
			? Math.max(STARTUP_TIMEOUT_MS, maxStartupTimeoutMs)
			: MAX_STARTUP_TIMEOUT_MS;
	const configuredTimeouts = configs
		.map(config => config.timeout)
		.filter((timeout): timeout is number => typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0);
	if (configuredTimeouts.length === 0) return STARTUP_TIMEOUT_MS;
	return Math.min(ceiling, Math.max(STARTUP_TIMEOUT_MS, Math.max(...configuredTimeouts) + STARTUP_TIMEOUT_GRACE_MS));
}

export function resolveExactConfigStartupTimeoutMs(configs: MCPServerConfig[]): number {
	const effectiveTimeouts = configs.map(config => {
		const timeout = config.timeout;
		return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
			? timeout
			: DEFAULT_EXACT_CONFIG_STARTUP_TIMEOUT_MS;
	});
	if (effectiveTimeouts.length === 0) return STARTUP_TIMEOUT_MS;
	return Math.max(...effectiveTimeouts) + STARTUP_TIMEOUT_GRACE_MS;
}

/**
 * Whether `config` declared a connection window that is still open `elapsedMs`
 * into startup.
 *
 * The startup wait bounds how long session start blocks; a declared `timeout`
 * bounds how long the server itself may take to come up (`connectToServer`
 * enforces it). Those are different budgets: the wait elapsing says nothing
 * about whether the operator's declared window has been spent.
 */
export function withinDeclaredConnectionWindow(config: MCPServerConfig, elapsedMs: number): boolean {
	const timeout = config.timeout;
	if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) return false;
	return elapsedMs < timeout;
}

/** Keep startup logs bounded and free of remote response text. */
function classifyMCPStartupFailure(error: unknown): string {
	if (error instanceof MCPExpectedFailure) {
		return error.cause === undefined ? "expected-mcp-failure" : classifyMCPStartupFailure(error.cause);
	}
	if (error instanceof MCPHttpRequestError) {
		return Number.isInteger(error.status) && error.status >= 100 && error.status <= 599
			? `http-status:${error.status}`
			: "http-request-error";
	}
	if (error instanceof MCPJsonRpcError) {
		return Number.isInteger(error.code) && Math.abs(error.code) <= 1_000_000
			? `json-rpc-code:${error.code}`
			: "json-rpc-error";
	}
	return "transport-error";
}

function trackPromise<T>(promise: Promise<T>): TrackedPromise<T> {
	const tracked: TrackedPromise<T> = { promise, status: "pending" };
	promise.then(
		value => {
			tracked.status = "fulfilled";
			tracked.value = value;
		},
		reason => {
			tracked.status = "rejected";
			tracked.reason = reason;
		},
	);
	return tracked;
}
const EXPECTED_CONFIG_RESOLUTION_CODES = new Set([
	"EACCES",
	"EISDIR",
	"ELOOP",
	"ENAMETOOLONG",
	"ENOENT",
	"ENOTDIR",
	"EPERM",
	"ESTALE",
]);

function isExpectedConfigResolutionFailure(error: unknown): boolean {
	if (error instanceof DOMException && error.name === "AbortError") return true;
	if (!(error instanceof Error)) return false;
	if (error.name === "AbortError") return true;
	const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
	return code !== undefined && EXPECTED_CONFIG_RESOLUTION_CODES.has(code);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) return Bun.sleep(ms);
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("Aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function canonicalMCPWorkingDirectory(candidate: string): string {
	const absolute = path.resolve(candidate);
	try {
		return fs.realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

function isExecutableCommandFile(candidate: string): boolean {
	try {
		const stat = fs.statSync(candidate);
		if (!stat.isFile()) return false;
		fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

const CONFINED_PROJECT_MCP_REFUSAL = "project MCP servers are not loaded in a confined session";

/** True when `candidate` is the confined `root` or beneath it, as written or once resolved. */
function isInsideConfinedRoot(root: string, candidate: string): boolean {
	return (
		!pathEscapesWorkspace(root, candidate) || !pathEscapesWorkspace(root, canonicalMCPWorkingDirectory(candidate))
	);
}

/**
 * A directory outside the confined `root` for host processes that a confined session
 * starts: the agent directory, else the home directory. Neither is model-writable.
 */
async function confinedSpawnDirectory(root: string): Promise<string> {
	for (const candidate of [getAgentDir(), os.homedir()]) {
		const directory = canonicalMCPWorkingDirectory(candidate);
		if (isInsideConfinedRoot(root, directory)) continue;
		try {
			if ((await fs.promises.stat(directory)).isDirectory()) return directory;
		} catch {
			// Missing: try the next candidate.
		}
	}
	throw new Error(
		`MCP server processes are not started in a confined session rooted at ${root}: neither the agent directory nor the home directory is a directory outside it to run them in`,
	);
}

export class MCPManagerLifecycleError extends Error {
	readonly code = "MCP_MANAGER_LIFECYCLE_CLOSED" as const;
	readonly phase: "disconnect" | "reconnect";

	constructor(phase: "disconnect" | "reconnect", cause?: unknown) {
		super(
			`MCP manager is ${phase === "disconnect" ? "disconnecting" : "rotating MCP connections"}${
				cause instanceof Error ? `: ${cause.message}` : ""
			}`,
			cause instanceof Error ? { cause } : undefined,
		);
		this.name = "MCPManagerLifecycleError";
		this.phase = phase;
	}
}

/**
 * Stable, total ordering on MCP tools by name.
 *
 * Anthropic prompt caching keys on byte-identical tool definitions: any reorder
 * of the tools array invalidates the tools cache breakpoint and forces a full
 * prefix rebuild on the next request. MCP servers connect/reconnect at arbitrary
 * times, so the natural "insertion order" of `#tools` is non-deterministic.
 * Sorting after every mutation makes the array bytes independent of connection
 * sequence.
 */
export function sortMCPToolsByName<T extends { name: string }>(tools: T[]): T[] {
	tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return tools;
}

/**
 * A repository plugin-bundle MCP tool. `plugin-mcp-name-filter` omits the whole
 * plugin server once one of its tools meets a non-plugin owner of the same
 * normalized name, and it can only see that collision while both candidates are
 * in the published list.
 */
function isPluginBundleTool(tool: CustomTool<TSchema, MCPToolDetails>): boolean {
	return (tool instanceof MCPTool || tool instanceof DeferredMCPTool) && tool.gjcPluginBundle;
}

export function resolveSubscriptionPostAction(
	notificationsEnabled: boolean,
	currentEpoch: number,
	subscriptionEpoch: number,
): "rollback" | "ignore" | "apply" {
	if (!notificationsEnabled) return "rollback";
	if (currentEpoch !== subscriptionEpoch) return "ignore";
	return "apply";
}
/** Result of loading MCP tools */
export interface MCPLoadResult {
	/** Loaded tools as CustomTool instances */
	tools: CustomTool<TSchema, MCPToolDetails>[];
	/** Connection errors by server name */
	errors: Map<string, string>;
	/** Connected server names */
	connectedServers: string[];
	/** Extracted Exa API keys from filtered MCP servers */
	exaApiKeys: string[];
}

export type MCPToolCatalogPublication = "unpublished" | "published" | "fenced";

/**
 * Atomic view of the manager's fenced tool catalog and its publication state.
 *
 * `unpublished` is reserved for the initial deferred window where no manager
 * catalog has been published and no exact control is fencing it. An empty
 * `published` or `fenced` catalog is authoritative and must not be replaced
 * with an in-flight discovery result.
 */
export interface MCPToolCatalogSnapshot {
	tools: CustomTool<TSchema, MCPToolDetails>[];
	publication: MCPToolCatalogPublication;
	generation: number;
}

/** Drop project stdio servers unless the user/global opt-in is set. */
export function omitUnapprovedProjectStdio(
	configs: Record<string, MCPServerConfig>,
	sources: Record<string, SourceMeta>,
	allowProjectStdio: boolean,
	toolsOnly = false,
): void {
	if (allowProjectStdio) return;
	for (const name of Object.keys(configs)) {
		const config = configs[name];
		if (!config || config.type === "http" || config.type === "sse") continue;
		if (!isUntrustedProjectMcpSource(sources[name], toolsOnly)) continue;
		delete configs[name];
		delete sources[name];
		if (!toolsOnly) {
			logger.warn("Skipping MCP autoload registration", {
				path: `mcp:${name}`,
				serverName: name,
				reason: "project stdio server is not user-approved",
			});
		}
	}
}

/** Options for discovering and connecting to MCP servers */
export interface MCPDiscoverOptions {
	/** Whether to load project-level config (default: true) */
	enableProjectConfig?: boolean;
	/** Exclude project-scope config entirely; a manager policy also applies. */
	excludeProjectScope?: boolean;
	/** Whether to filter out Exa MCP servers (default: true) */
	filterExa?: boolean;
	/** Whether to filter out browser MCP servers when builtin browser tool is enabled (default: false) */
	filterBrowser?: boolean;
	/** Only connect servers with autoload !== false (default: false) */
	autoloadOnly?: boolean;
	/**
	 * Restrict discovery to GJC's native `.gjc` scopes (user + project).
	 * Runtime MCP authority for GJC sessions; Claude Code/Codex files are
	 * explicit import sources into `.gjc`, not implicit runtime authorities.
	 */
	nativeOnly?: boolean;
	/** Called when starting to connect to servers */
	onConnecting?: (serverNames: string[]) => void;
	/** Load only this explicit MCP config file. */
	configPath?: string;
	/** This exact file was written by the lifecycle host, not chosen by the caller. */
	lifecycleOrigin?: boolean;
	/** Idle retention for shared MCP pool entries. */
	sharedPoolIdleMs?: number;
}

export interface MCPManagerOptions {
	/** Restrict this instance to tools from an explicit MCP config. */
	toolsOnly?: boolean;
	/** Exclude project-scope MCP discovery and reject project-origin registrations for this manager's lifetime. */
	excludeProjectScope?: boolean;
	/** Whether discovery may load project-level config (default: true). */
	enableProjectConfig?: boolean;
	/**
	 * Spawn stdio servers loaded from a project MCP file. Default false.
	 * User-scope servers and an explicit `--mcp-config` file are unaffected.
	 */
	allowUntrustedProjectStdio?: boolean;
	/**
	 * The session is confined (`gjc --confine`) to `cwd`, which the model can write.
	 * Every server runs on the host, outside the session's sandbox, so a confined
	 * manager:
	 * - never reads a project MCP file or connects a server one declares, whatever a
	 *   caller passes: its tools would also sit outside the confined tool set. The
	 *   explicit config of a tools-only manager is the operator's file, not a project one.
	 * - never starts a process in `cwd`. npx, uvx, python and the like load config and
	 *   code from their working directory, so stdio servers and `!command` config values
	 *   run in a neutral directory outside it (the agent directory, else the home
	 *   directory), and a server whose `cwd` or command path is relative or inside `cwd`
	 *   is refused.
	 */
	confined?: boolean;
	/**
	 * Ceiling for the startup wait, in milliseconds. ACP lifecycle launches and
	 * plugin MCP startup use bounded caller-owned budgets; other consumers keep
	 * the short default. Non-positive or non-finite values are ignored and the
	 * default applies.
	 */
	maxStartupTimeoutMs?: number;
	/** Connection pool used for every physical MCP open/close. */
	pool?: MCPConnectionPool;
	/** Session identity included in per-session pool keys. */
	sessionId?: string;
	/** Idle retention for shared pool entries. */
	sharedPoolIdleMs?: number;
	/** Limit tool-cache reads and writes to this manager's conventional servers. */
	toolCacheServerNames?: ReadonlySet<string>;
	/** Test seam for deterministic reconnect backoff scheduling. */
	sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
	/** Test seam for fencing the acquisition-to-registration replacement race. */
	afterLeaseAcquiredForTests?: (name: string, lease: MCPPoolLease) => void | Promise<void>;
}

/** Manager-issued CAS identity. Binding is SDK authority, not browser data. */
export interface MCPServerControlTarget {
	readonly name: string;
	readonly generation: number;
	readonly binding: string;
}

export type MCPServerControlAction = "suspend" | "resume" | "reconnect";
export type MCPServerControlErrorCode =
	| "invalid_target"
	| "stale_target"
	| "busy"
	| "unsupported"
	| "unavailable"
	| "unknown_effect";

export class MCPServerControlError extends Error {
	constructor(readonly code: MCPServerControlErrorCode) {
		super(`MCP server control: ${code}`);
		this.name = "MCPServerControlError";
	}
}

export interface MCPServerControlSnapshot {
	readonly target: MCPServerControlTarget;
	readonly state: "connected" | "connecting" | "disconnected" | "suspended" | "unknown";
	readonly transport: "stdio" | "http" | "sse" | "unknown";
	readonly scope: "manager";
	readonly sharing: "shared" | "per-session" | "unknown";
	readonly toolCount: number;
	readonly controls: readonly MCPServerControlAction[];
}

export interface MCPServerControlResult {
	/** Completion of the manager's connection/catalog operation, not remote termination or session-registry publication. */
	readonly status: "suspended" | "resumed" | "reconnected";
	readonly cleanup: "not_certified";
	readonly target: MCPServerControlTarget;
}

export type ExactMcpServerControlStatus =
	| "suspended"
	| "already-suspended"
	| "resumed"
	| "not-suspended"
	| "reconnected"
	| "unavailable"
	| "unknown-server";

export interface ExactMcpServerControlResult {
	readonly name: string;
	readonly status: ExactMcpServerControlStatus;
	readonly toolCount: number;
}

/**
 * A staged catalog the caller can validate against before it is published.
 * `commit` is the single publication point; `abort` releases anything the
 * preparation opened and leaves the manager on its predecessor.
 */
export interface PreparedExactMcpCatalog {
	readonly tools: CustomTool<TSchema, MCPToolDetails>[];
	canCommit(): boolean;
	commit(): Promise<void>;
	abort(): Promise<void>;
}

export interface PreparedExactMcpServerControl extends PreparedExactMcpCatalog {
	readonly result: ExactMcpServerControlResult;
	/** Validate a resumed replacement before an atomic multi-server publication. */
	precommit?(): void;
	/** Publish after every replacement in the catalog has passed precommit. */
	publish?(): void;
}

/**
 * MCP Server Manager.
 *
 * Manages connections to MCP servers and provides tools to the agent.
 */
export class MCPManager {
	static #instance: MCPManager | undefined;

	/**
	 * Process-global compatibility holder used only by legacy lifecycle/test seams.
	 * Production MCP routing uses the scope-held facade carried through ResolveContext.
	 */
	static instance(): MCPManager | undefined {
		return MCPManager.#instance;
	}

	/** Install or clear the process-global compatibility holder. */
	static setInstance(value: MCPManager | undefined): void {
		MCPManager.#instance = value;
	}

	/** Reset the process-global instance. Test-only. */
	static resetForTests(): void {
		MCPManager.#instance = undefined;
	}

	#connections = new Map<string, MCPServerConnection>();
	readonly #pool: MCPConnectionPool;
	readonly #sessionId: string;
	readonly #leases = new Map<string, MCPPoolLease>();
	readonly #leaseEventUnsubscribers = new Map<string, () => void>();
	readonly #leaseByConnection = new WeakMap<MCPServerConnection, MCPPoolLease>();
	readonly #scopedOperations = new Map<number, ScopedOperation>();
	readonly #retiredLeaseReleases = new Set<RetiredLeaseRelease>();
	#nextScopedOperationId = 1;
	#tools: CustomTool<TSchema, MCPToolDetails>[] = [];
	/** Tools a connected server could not publish because another server holds the name. */
	#shadowedServerTools = new Map<string, CustomTool<TSchema, MCPToolDetails>[]>();
	#toolCatalogGeneration = 0;
	#toolCatalogPublished = false;
	#pendingConnections = new Map<string, Promise<MCPServerConnection>>();
	#pendingConnectionControllers = new Map<string, AbortController>();
	#pendingToolLoads = new Map<string, Promise<ToolLoadResult>>();
	#pendingConnectionCleanups = new Map<string, MCPConnectionCleanupFailure>();
	#pendingAcquireCleanups = new Map<string, Set<MCPPoolAcquireAbortError>>();
	#sources = new Map<string, SourceMeta>();
	#authStorage: AuthStorage | null = null;
	#inputRequestHandler: MCPInputRequestHandler | null = null;
	#onNotification?: (serverName: string, method: string, params: unknown) => void;
	#onToolsChanged?: (tools: readonly Readonly<CustomTool<TSchema, MCPToolDetails>>[]) => void;
	readonly #toolChangeListeners = new Set<(tools: readonly Readonly<CustomTool<TSchema, MCPToolDetails>>[]) => void>();
	#onResourcesChanged?: (serverName: string, uri: string) => void;
	#onPromptsChanged?: (serverName: string) => void;
	#notificationsEnabled = false;
	#notificationsEpoch = 0;
	#subscribedResources = new Map<string, Set<string>>();
	#pendingResourceRefresh = new Map<string, { connection: MCPServerConnection; promise: Promise<void> }>();
	#pendingReconnections = new Map<string, Promise<MCPServerConnection | null>>();
	#deferredSharedRebinds = new Map<string, DeferredSharedRebind>();
	#activeSharedRebinds = new Map<string, ActiveSharedRebind>();
	#disconnectEpochs = new Map<string, number>();
	#reconnectBackoffs = new Map<string, AbortController>();
	/** Preserved configs for reconnection after connection loss. */
	#serverConfigs = new Map<string, MCPServerConfig>();
	readonly #serverControlBinding = crypto.randomUUID();
	#serverControlGeneration = 0;
	readonly #serverControlTargets = new Map<string, MCPServerControlTarget>();
	/** Known release failures are not erased by a later successful open. No rollback proof is inferred. */
	readonly #serverControlUnknown = new Set<string>();
	readonly #pendingServerControls = new Map<string, { signal: AbortSignal | undefined }>();
	readonly #serverControlListeners = new Set<() => void>();
	#serverControlWakePending = false;
	// Exact MCP replacements retain cleanup ownership and cancel in-flight candidates.
	/** Session-local operator suppression; never persisted to MCP config. */
	#suppressedServers = new Set<string>();
	/** Prepare-phase fence that prevents a concurrent close/rebind publication. */
	#pendingExactSuspensions = new Set<string>();
	/** Single per-server candidate axis shared against automatic reconnect. */
	#pendingExactControlServers = new Set<string>();
	/** Monotonic epoch incremented on disconnectAll to invalidate stale reconnections. */
	#epoch = 0;
	#scopedLifecycle: "open" | "disconnecting" | "reconnecting" = "open";
	#scopedLifecycleEpoch = 0;
	readonly #toolsOnly: boolean;
	readonly #allowUntrustedProjectStdio: boolean;
	readonly #confined: boolean;
	readonly #excludeProjectScope: boolean;
	readonly #enableProjectConfig: boolean;
	#toolCacheServerNames: Set<string> | undefined;
	#toolsOnlyConfigLoaded = false;
	#connectionSetMutationBlocked = false;
	#connectionSetSealed = false;

	#serverError(message: string): string {
		return this.#toolsOnly ? "MCP server unavailable" : message;
	}

	#shouldCacheServerTools(name: string): boolean {
		return (
			this.toolCache !== null && (this.#toolCacheServerNames === undefined || this.#toolCacheServerNames.has(name))
		);
	}

	#removePendingAcquireCleanup(name: string, error: MCPPoolAcquireAbortError): void {
		const pending = this.#pendingAcquireCleanups.get(name);
		pending?.delete(error);
		if (pending?.size === 0) {
			this.#pendingAcquireCleanups.delete(name);
			this.#notifyServerControlsChanged();
		}
	}
	#pruneSettledPendingAcquireCleanups(name: string): void {
		for (const error of this.#pendingAcquireCleanups.get(name) ?? []) {
			if (!this.#pool.hasPendingAcquireCleanup(error)) this.#removePendingAcquireCleanup(name, error);
		}
	}

	#retainPendingAcquireCleanup(name: string, error: MCPPoolAcquireAbortError): void {
		if (error.cleanupGeneration === undefined || !error.cleanup || !this.#pool.hasPendingAcquireCleanup(error))
			return;
		let pending = this.#pendingAcquireCleanups.get(name);
		if (!pending) {
			pending = new Set();
			this.#pendingAcquireCleanups.set(name, pending);
		}
		if (pending.has(error)) return;
		pending.add(error);
		void error.cleanup
			.finally(() => {
				if (!this.#pool.hasPendingAcquireCleanup(error)) this.#removePendingAcquireCleanup(name, error);
			})
			.catch(() => {});
	}

	#retainConnectionCleanupFailure(name: string, error: unknown): MCPConnectionCleanupFailure | undefined {
		if (error instanceof MCPPoolAcquireAbortError) {
			this.#retainPendingAcquireCleanup(name, error);
			return undefined;
		}
		if (!(error instanceof MCPConnectionCleanupFailure)) return undefined;
		if (!this.#pool.ownsPendingAcquireCleanupFailure(error)) this.#pendingConnectionCleanups.set(name, error);
		return error;
	}
	async #closePendingConnectionCleanup(name: string, waitForAcquireFlight = true): Promise<void> {
		const failures: unknown[] = [];
		const pendingAcquires = [...(this.#pendingAcquireCleanups.get(name) ?? [])];
		const acquireResults = await Promise.allSettled(
			pendingAcquires.map(error => {
				if (!error.cleanup) return Promise.resolve();
				if (!waitForAcquireFlight && !this.#pool.getPendingAcquireCleanupFailure(error)) return Promise.resolve();
				return error.cleanup.then(
					() => undefined,
					() =>
						this.#pool.closePendingAcquireCleanup(error.poolKey, error.cleanupGeneration!).then(() => undefined),
				);
			}),
		);
		for (const [index, result] of acquireResults.entries()) {
			const pendingAcquire = pendingAcquires[index];
			if (!pendingAcquire) continue;
			if (result.status === "rejected") failures.push(result.reason);
			if (!this.#pool.hasPendingAcquireCleanup(pendingAcquire)) {
				this.#removePendingAcquireCleanup(name, pendingAcquire);
			}
		}

		const cleanup = this.#pendingConnectionCleanups.get(name);
		if (cleanup) {
			let cleanupFailed = false;
			try {
				await cleanup.close();
			} catch (error) {
				cleanupFailed = true;
				const retained = error instanceof MCPConnectionCleanupFailure ? error : cleanup;
				if (this.#pendingConnectionCleanups.get(name) === cleanup) {
					this.#pendingConnectionCleanups.set(name, retained);
				}
				failures.push(error);
			}
			if (this.#pendingConnectionCleanups.get(name) === cleanup && !cleanupFailed) {
				this.#pendingConnectionCleanups.delete(name);
			}
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, `MCP server cleanup failed: ${name}`);
	}

	#assertRawMCPAccessAllowed(): void {
		if (this.#toolsOnly) throw new Error("Tools-only MCP manager does not allow raw MCP access");
	}

	#projectSourceRefusal(source: SourceMeta | undefined): string | undefined {
		if (this.#confined && !this.#toolsOnly && isProjectMcpFileSource(source)) return CONFINED_PROJECT_MCP_REFUSAL;
		// Tools-only managers load one explicit file, also labelled project, and reject raw registration.
		if (!this.#toolsOnly && this.#excludeProjectScope && source?.level === "project")
			return "Project MCP is excluded by manager policy";
		return undefined;
	}

	#assertSourceAdmitted(source: SourceMeta | undefined): void {
		const refusal = this.#projectSourceRefusal(source);
		if (refusal) throw new Error(refusal);
	}
	#beginScopedLifecycle(phase: "disconnecting" | "reconnecting"): number {
		for (const name of this.#serverControlTargets.keys()) this.#advanceServerControlTarget(name);
		this.#scopedLifecycle = phase;
		this.#scopedLifecycleEpoch += 1;
		return this.#scopedLifecycleEpoch;
	}

	#finishScopedLifecycle(epoch: number): void {
		if (this.#scopedLifecycleEpoch !== epoch) return;
		this.#scopedLifecycle = "open";
		this.#notifyServerControlsChanged();
		this.#drainDeferredSharedRebinds();
	}

	#assertScopedAdmission(): number {
		if (this.#scopedLifecycle !== "open") {
			throw new MCPManagerLifecycleError(this.#scopedLifecycle === "disconnecting" ? "disconnect" : "reconnect");
		}
		return this.#scopedLifecycleEpoch;
	}
	#assertConnectionSetMutable(): void {
		if (this.#connectionSetMutationBlocked) {
			throw new Error(
				this.#connectionSetSealed ? "MCP manager connection set is sealed" : "MCP manager connection set is frozen",
			);
		}
	}

	/** Block config mutations and reloads while keeping existing servers reconnectable. */
	freezeConnectionSet(): void {
		this.#connectionSetMutationBlocked = true;
	}

	sealConnectionSet(): void {
		this.freezeConnectionSet();
		this.#connectionSetSealed = true;
	}

	isConnectionSetMutationBlocked(): boolean {
		return this.#connectionSetMutationBlocked;
	}

	isConnectionSetSealed(): boolean {
		return this.#connectionSetSealed;
	}

	async #acquireLease(
		name: string,
		resolvedConfig: MCPServerConfig,
		originalConfig: MCPServerConfig,
		connectionAbort: AbortController,
		trackManagerLease = true,
	): Promise<MCPPoolLease> {
		const pendingCleanup = this.#pendingConnectionCleanups.get(name);
		if (pendingCleanup) throw pendingCleanup;
		if (connectionAbort.signal.aborted) {
			throw connectionAbort.signal.reason ?? new Error(`MCP connection acquisition aborted: ${name}`);
		}
		const sharedConfig = originalConfig.sharing === "shared";
		const sharedEligible =
			sharedConfig &&
			(resolvedConfig.type === "http" ||
				resolvedConfig.type === "sse" ||
				(resolvedConfig.type === "stdio" && this.#toolsOnly));
		if (sharedConfig && !sharedEligible) {
			logger.debug("MCP shared pooling is limited to tools-only stdio and remote HTTP/SSE in W6", {
				path: `mcp:${name}`,
			});
		}
		const lease = await this.#pool.acquire(name, resolvedConfig, {
			keyConfig: originalConfig,
			sharingMode: sharedEligible ? "shared" : "per-session",
			sessionId: sharedEligible ? undefined : this.#sessionId,
			signal: connectionAbort.signal,
			advertiseRoots: !this.#toolsOnly,
			effectiveCwd: resolvedConfig.type === "stdio" ? (resolvedConfig.cwd ?? this.cwd) : this.cwd,
			capabilityProfile: this.#toolsOnly ? "tools-only" : "roots",
			effectiveHeaders:
				resolvedConfig.type === "http" || resolvedConfig.type === "sse" ? resolvedConfig.headers : undefined,
			onRequest: (method, params) => this.#handleServerRequest(method, params),
			onCleanupPending: error => this.#retainPendingAcquireCleanup(name, error),
		});
		this.#pruneSettledPendingAcquireCleanups(name);
		if (trackManagerLease) this.#leaseByConnection.set(lease.connection, lease);
		if (!this.#toolsOnly) lease.updateRoots(this.#getRoots().roots);
		return lease;
	}

	#queueDeferredSharedRebind(name: string, lease: MCPPoolLease, managerEpoch: number): void {
		if (this.#epoch !== managerEpoch || this.#scopedLifecycle === "disconnecting") return;
		this.#deferredSharedRebinds.set(name, { lease, managerEpoch });
	}

	#scheduleSharedRebind(name: string, lease: MCPPoolLease): void {
		if (
			this.#pendingServerControls.has(name) ||
			this.#pendingExactSuspensions.has(name) ||
			this.#pendingExactControlServers.has(name)
		) {
			this.#queueDeferredSharedRebind(name, lease, this.#epoch);
			return;
		}
		if (this.#scopedLifecycle === "disconnecting" || this.#suppressedServers.has(name)) return;
		const active = this.#activeSharedRebinds.get(name);
		if (active) {
			if (active.lease !== lease) this.#queueDeferredSharedRebind(name, lease, this.#epoch);
			return;
		}
		let tracked: Promise<void>;
		tracked = this.#rebindAfterSharedRestart(name, lease)
			.catch(error => {
				logger.debug("MCP shared lease replacement failed", { path: `mcp:${name}`, error });
			})
			.finally(() => {
				const current = this.#activeSharedRebinds.get(name);
				if (current?.promise !== tracked) return;
				this.#activeSharedRebinds.delete(name);
				this.#drainDeferredSharedRebinds();
			});
		this.#activeSharedRebinds.set(name, { lease, promise: tracked });
	}

	#drainDeferredSharedRebinds(): void {
		if (this.#scopedLifecycle !== "open" || this.#deferredSharedRebinds.size === 0) return;
		for (const [name, pending] of this.#deferredSharedRebinds.entries()) {
			// A suspended or in-flight control still owns this server. Keep the newest
			// replacement queued so the manager rebinds after suppression clears instead
			// of staying bound to a retired pool generation.
			if (
				this.#suppressedServers.has(name) ||
				this.#pendingServerControls.has(name) ||
				this.#pendingExactSuspensions.has(name) ||
				this.#pendingExactControlServers.has(name)
			)
				continue;
			if (pending.managerEpoch !== this.#epoch) {
				this.#deferredSharedRebinds.delete(name);
				continue;
			}
			if (this.#activeSharedRebinds.has(name)) continue;
			this.#deferredSharedRebinds.delete(name);
			this.#scheduleSharedRebind(name, pending.lease);
		}
	}

	#connectionForLease(connection: MCPServerConnection): MCPServerConnection {
		return this.#leaseByConnection.get(connection)?.connectionForLease() ?? connection;
	}

	/**
	 * Register `connection`'s lease as the current lease for `name` and install
	 * the reconnect trigger. Called only once a connect/reconnect attempt is
	 * accepted as current; an earlier registered lease is superseded and
	 * released.
	 */
	#registerLease(name: string, connection: MCPServerConnection): void {
		const lease = this.#leaseByConnection.get(connection);
		if (!lease) return;
		const previous = this.#leases.get(name);
		if (previous === lease) {
			if (!this.#toolsOnly) lease.updateRoots(this.#getRoots().roots);
			return;
		}
		this.#leaseEventUnsubscribers.get(name)?.();
		this.#leaseEventUnsubscribers.delete(name);
		previous?.release().catch(error => {
			const diagnostic = new MCPPoolLeaseReleaseError(name, previous.key, error);
			logger.error("MCP stale lease release failed", {
				path: `mcp:${name}`,
				serverName: name,
				poolKey: previous.key,
				error: diagnostic,
			});
		});
		this.#leases.set(name, lease);
		this.#advanceServerControlTarget(name);
		if (!this.#toolsOnly) lease.updateRoots(this.#getRoots().roots);
		this.#leaseEventUnsubscribers.set(
			name,
			lease.onEvent((event: MCPPoolEvent) => {
				if (event.type === "replacement") {
					if (event.success && !this.#pendingReconnections.has(name)) this.#scheduleSharedRebind(name, lease);
					return;
				}
				if (event.type === "notification") {
					this.#handleServerNotification(name, event.method, event.params);
					return;
				}
				if (
					event.type !== "close" ||
					this.#connectionSetSealed ||
					this.#suppressedServers.has(name) ||
					this.#pendingExactSuspensions.has(name) ||
					this.#pendingExactControlServers.has(name)
				)
					return;
				void this.reconnectServer(name).catch(error => {
					if (!(error instanceof MCPExpectedFailure)) {
						logger.error("MCP automatic reconnect failed", { path: `mcp:${name}`, error });
					}
				});
			}),
		);
	}

	async #rebindAfterSharedRestart(name: string, lease: MCPPoolLease, assertControl?: () => void): Promise<void> {
		assertControl?.();
		const managerEpoch = this.#epoch;
		if (
			this.#scopedLifecycle === "disconnecting" ||
			(!assertControl && this.#pendingServerControls.has(name)) ||
			this.#pendingExactSuspensions.has(name) ||
			this.#pendingExactControlServers.has(name)
		)
			return;
		if (this.#scopedLifecycle === "reconnecting") {
			this.#queueDeferredSharedRebind(name, lease, managerEpoch);
			return;
		}
		const lifecycleEpoch = this.#assertScopedAdmission();
		const currentLease = this.#leases.get(name);
		if (currentLease && currentLease !== lease) return;
		const oldConnection = lease.connection;
		const config = this.#serverConfigs.get(name) ?? oldConnection.config;
		const source = this.#sources.get(name) ?? oldConnection._source;
		if (currentLease === lease) {
			await this.#releaseLease(name, oldConnection);
			if (this.#connections.get(name) === oldConnection) this.#connections.delete(name);
		}
		assertControl?.();
		const lifecycleAfterRelease = this.#scopedLifecycle as "open" | "disconnecting" | "reconnecting";
		if (lifecycleAfterRelease === "disconnecting" || this.#epoch !== managerEpoch) return;
		if (lifecycleAfterRelease === "reconnecting") {
			this.#queueDeferredSharedRebind(name, lease, managerEpoch);
			return;
		}
		if (this.#scopedLifecycleEpoch !== lifecycleEpoch) {
			this.#queueDeferredSharedRebind(name, lease, managerEpoch);
			this.#drainDeferredSharedRebinds();
			return;
		}
		try {
			await this.#connectAndWireServer(
				name,
				config,
				source,
				managerEpoch,
				this.#disconnectEpochs.get(name) ?? 0,
				lifecycleEpoch,
			);
		} catch (error) {
			const lifecycleAfterConnect = this.#scopedLifecycle as "open" | "disconnecting" | "reconnecting";
			if (error instanceof MCPPoolLeaseObsoleteError) {
				if (this.#epoch === managerEpoch && lifecycleAfterConnect !== "disconnecting") {
					this.#queueDeferredSharedRebind(name, lease, managerEpoch);
					this.#drainDeferredSharedRebinds();
				}
				return;
			}
			if (this.#epoch !== managerEpoch || lifecycleAfterConnect === "disconnecting") return;
			if (this.#scopedLifecycleEpoch !== lifecycleEpoch) {
				this.#queueDeferredSharedRebind(name, lease, managerEpoch);
				this.#drainDeferredSharedRebinds();
				return;
			}
			logger.debug("MCP shared lease rebind failed", { path: `mcp:${name}`, error });
		}
	}

	/**
	 * Release the lease registered under `name`.
	 *
	 * When `connection` is provided, the release only applies if the registered
	 * lease still belongs to that connection; a stale connect/reconnect task must
	 * never tear down a newer lease registered under the same server name.
	 */
	async #releaseLease(name: string, connection?: MCPServerConnection): Promise<void> {
		const registered = this.#leases.get(name);
		if (connection) {
			// Release exactly the lease that belongs to this connection, whether or
			// not it is the currently registered one; never tear down a newer lease
			// registered under the same server name by a later attempt.
			const lease = this.#leaseByConnection.get(connection);
			if (!lease) return;
			if (registered === lease) {
				this.#leaseEventUnsubscribers.get(name)?.();
				this.#leaseEventUnsubscribers.delete(name);
				this.#leases.delete(name);
			}
			await lease.release();
			return;
		}
		if (!registered) return;
		this.#leaseEventUnsubscribers.get(name)?.();
		this.#leaseEventUnsubscribers.delete(name);
		this.#leases.delete(name);
		await registered.release();
	}

	async #releaseScopedLease(operation: ScopedOperation): Promise<void> {
		if (!operation.releasePromise) {
			operation.releasePromise = operation.leaseReady.then(async lease => {
				if (lease) await lease.release();
			});
		}
		return operation.releasePromise;
	}

	async #retireScopedOperations(name: string, reason: Error): Promise<void> {
		const operations = [...this.#scopedOperations.values()].filter(operation => operation.name === name);
		for (const operation of operations) operation.controller.abort(reason);
		const releases = await Promise.allSettled(operations.map(operation => this.#releaseScopedLease(operation)));
		for (const [index, result] of releases.entries()) {
			if (result.status === "rejected") {
				const operation = operations[index];
				this.#logLeaseReleaseFailure(
					operation?.name ?? name,
					operation?.lease?.connection,
					result.reason,
					operation?.lease?.key,
				);
			}
		}
	}

	async #shutdownScopedOperations(reason: Error): Promise<unknown[]> {
		const operations = [...this.#scopedOperations.values()];
		for (const operation of operations) operation.controller.abort(reason);
		const releases = await Promise.allSettled(operations.map(operation => this.#releaseScopedLease(operation)));
		const failures: unknown[] = [];
		for (const [index, result] of releases.entries()) {
			if (result.status === "rejected") {
				const operation = operations[index];
				failures.push(
					this.#logLeaseReleaseFailure(
						operation?.name ?? "unknown",
						operation?.lease?.connection,
						result.reason,
						operation?.lease?.key,
					),
				);
			}
		}
		await Promise.allSettled(operations.map(operation => operation.completion));
		return failures;
	}
	#leaseReleaseDiagnostic(
		name: string,
		connection: MCPServerConnection | undefined,
		error: unknown,
		poolKey?: string,
	): MCPPoolLeaseReleaseError {
		const lease = connection ? this.#leaseByConnection.get(connection) : this.#leases.get(name);
		return new MCPPoolLeaseReleaseError(name, poolKey ?? lease?.key ?? "unknown", error);
	}

	#logLeaseReleaseFailure(
		name: string,
		connection: MCPServerConnection | undefined,
		error: unknown,
		poolKey?: string,
	): MCPPoolLeaseReleaseError {
		const diagnostic = this.#leaseReleaseDiagnostic(name, connection, error, poolKey);
		this.#serverControlUnknown.add(name);
		this.#advanceServerControlTarget(name);
		this.#notifyServerControlsChanged();
		logger.error("MCP lease release failed", {
			path: `mcp:${name}`,
			serverName: name,
			poolKey: diagnostic.poolKey,
			error: diagnostic,
		});
		return diagnostic;
	}

	#trackRetiredLeaseRelease(name: string, connection: MCPServerConnection, promise: Promise<void>): void {
		const lease = this.#leaseByConnection.get(connection);
		const retired: RetiredLeaseRelease = {
			name,
			connection,
			poolKey: lease?.key ?? "unknown",
			promise,
		};
		this.#retiredLeaseReleases.add(retired);
		void promise.then(
			() => {
				this.#retiredLeaseReleases.delete(retired);
				this.#notifyServerControlsChanged();
			},
			() => {
				// Keep rejected retired releases for disconnectAll aggregation.
			},
		);
	}

	async #drainRetiredLeaseReleases(): Promise<unknown[]> {
		const failures: unknown[] = [];
		for (;;) {
			const retired = [...this.#retiredLeaseReleases];
			if (retired.length === 0) {
				await Promise.resolve();
				if (this.#retiredLeaseReleases.size === 0) return failures;
				continue;
			}
			const results = await Promise.allSettled(retired.map(item => item.promise));
			for (const item of retired) this.#retiredLeaseReleases.delete(item);
			for (const [index, result] of results.entries()) {
				if (result.status !== "rejected") continue;
				const item = retired[index];
				failures.push(
					result.reason instanceof MCPPoolLeaseReleaseError
						? result.reason
						: this.#logLeaseReleaseFailure(
								item?.name ?? "unknown",
								item?.connection,
								result.reason,
								item?.poolKey,
							),
				);
			}
		}
	}
	async #releaseLeasePreservingPrimary(name: string, connection: MCPServerConnection): Promise<void> {
		try {
			await this.#releaseLease(name, connection);
		} catch (cleanupError) {
			this.#logLeaseReleaseFailure(name, connection, cleanupError);
		}
	}

	#isCurrentConnection(
		name: string,
		_config: MCPServerConfig,
		globalEpoch: number,
		disconnectEpoch: number,
		connection: MCPServerConnection,
	): boolean {
		return (
			this.#serverConfigs.has(name) &&
			this.#epoch === globalEpoch &&
			(this.#disconnectEpochs.get(name) ?? 0) === disconnectEpoch &&
			this.#connections.get(name) === connection
		);
	}

	readonly #maxStartupTimeoutMs: number | undefined;
	readonly #sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
	readonly #afterLeaseAcquiredForTests?: (name: string, lease: MCPPoolLease) => void | Promise<void>;

	constructor(
		private cwd: string,
		private toolCache: MCPToolCache | null = null,
		options: MCPManagerOptions = {},
	) {
		this.#toolsOnly = options.toolsOnly === true;
		this.#allowUntrustedProjectStdio = options.allowUntrustedProjectStdio === true;
		this.#confined = options.confined === true;
		this.#excludeProjectScope = options.excludeProjectScope === true;
		this.#enableProjectConfig = options.enableProjectConfig ?? true;
		this.#toolCacheServerNames = options.toolCacheServerNames ? new Set(options.toolCacheServerNames) : undefined;
		this.#maxStartupTimeoutMs = options.maxStartupTimeoutMs;
		this.#sleep = options.sleep ?? delay;
		this.#afterLeaseAcquiredForTests = options.afterLeaseAcquiredForTests;
		this.cwd = canonicalMCPWorkingDirectory(this.cwd);
		this.#pool = options.pool ?? new MCPConnectionPool({ sharedPoolIdleMs: options.sharedPoolIdleMs });
		this.#sessionId = options.sessionId ?? crypto.randomUUID();
	}

	excludesProjectScope(): boolean {
		return this.#excludeProjectScope;
	}

	isToolsOnly(): boolean {
		return this.#toolsOnly;
	}

	/**
	 * Set a callback to receive all server notifications.
	 */
	setOnNotification(handler: (serverName: string, method: string, params: unknown) => void): void {
		if (this.#toolsOnly) return;
		this.#onNotification = handler;
	}

	/**
	 * Set a callback to receive a read-only catalog snapshot when server tools change.
	 */
	setOnToolsChanged(handler: (tools: readonly Readonly<CustomTool<TSchema, MCPToolDetails>>[]) => void): void {
		if (this.#toolsOnly) return;
		this.#onToolsChanged = handler;
	}

	/** Subscribe to readonly catalog snapshots without replacing the manager owner's callback. */
	subscribeToToolsChanged(
		handler: (tools: readonly Readonly<CustomTool<TSchema, MCPToolDetails>>[]) => void,
	): () => void {
		if (this.#toolsOnly) return () => {};
		this.#toolChangeListeners.add(handler);
		return () => {
			this.#toolChangeListeners.delete(handler);
		};
	}

	#notifyToolsChanged(): void {
		const listeners = [...this.#toolChangeListeners];
		// Keep live MCPTool instances for reconnect behavior, but never expose the
		// manager-owned array; callback types make their tool descriptors readonly.
		const snapshot = this.#onToolsChanged || listeners.length > 0 ? Object.freeze([...this.#tools]) : undefined;
		if (snapshot && this.#onToolsChanged) {
			try {
				this.#onToolsChanged(snapshot);
			} catch (error) {
				logger.warn("MCP tool catalog owner callback failed", { error: classifyMCPStartupFailure(error) });
			}
		}
		if (!snapshot) return;
		for (const listener of listeners) {
			try {
				listener(snapshot);
			} catch (error) {
				logger.warn("MCP tool catalog listener failed", { error: classifyMCPStartupFailure(error) });
			}
		}
	}

	/**
	 * Set a callback to fire when any server's resources change.
	 */
	setOnResourcesChanged(handler: (serverName: string, uri: string) => void): void {
		if (this.#toolsOnly) return;
		this.#onResourcesChanged = handler;
	}

	/**
	 * Set a callback to fire when any server's prompts change.
	 */
	setOnPromptsChanged(handler: (serverName: string) => void): void {
		if (this.#toolsOnly) return;
		this.#onPromptsChanged = handler;
		// Fire immediately for servers that already have prompts loaded
		for (const [name, connection] of this.#connections) {
			if (connection.prompts?.length) {
				handler(name);
			}
		}
	}

	async #subscribeAndTrack(
		name: string,
		connection: MCPServerConnection,
		uris: string[],
		notificationEpoch: number,
	): Promise<void> {
		const lease = this.#leaseByConnection.get(connection);
		if (!lease) return;
		try {
			await lease.setResourceSubscriptions(uris);
		} catch (error) {
			logger.error("Failed to subscribe to MCP resources", { path: `mcp:${name}`, error });
			return;
		}
		const action = resolveSubscriptionPostAction(
			this.#notificationsEnabled,
			this.#notificationsEpoch,
			notificationEpoch,
		);
		if (action === "rollback") {
			try {
				await lease.setResourceSubscriptions([]);
			} catch (error) {
				logger.error("Failed to rollback stale MCP resource subscription", { path: `mcp:${name}`, error });
			}
			return;
		}
		if (action === "ignore") return;
		this.#subscribedResources.set(name, new Set(uris));
	}

	setNotificationsEnabled(enabled: boolean): void {
		if (this.#toolsOnly) return;
		const wasEnabled = this.#notificationsEnabled;
		this.#notificationsEnabled = enabled;
		if (enabled === wasEnabled) return;

		this.#notificationsEpoch += 1;
		const notificationEpoch = this.#notificationsEpoch;

		if (enabled) {
			// Subscribe to all connected servers that support it
			for (const [name, connection] of this.#connections) {
				if (connection.capabilities.resources?.subscribe && connection.resources) {
					const uris = connection.resources.map(r => r.uri);
					this.#subscribeAndTrack(name, connection, uris, notificationEpoch);
				}
			}
			return;
		}

		// Unsubscribe from all servers through their leases. Release also clears any
		// remaining aggregate subscription state, so no physical transport call bypasses the pool.
		for (const [name, connection] of this.#connections) {
			const lease = this.#leaseByConnection.get(connection);
			if (!lease) continue;
			void lease.setResourceSubscriptions([]).catch(error => {
				logger.error("Failed to unsubscribe MCP resources", { path: `mcp:${name}`, error });
			});
		}
		this.#subscribedResources.clear();
	}

	/**
	 * Set the auth storage for resolving OAuth credentials.
	 */
	setAuthStorage(authStorage: AuthStorage): void {
		this.#authStorage = authStorage;
	}

	/**
	 * Register the handler for modern MRTR `input_required` results (structured
	 * elicitation/roots/sampling input requests). Runtimes with an interactive
	 * question surface (e.g. ACP `elicitation/create`) register here; without a
	 * handler, `input_required` fails explicitly instead of hanging.
	 */
	setInputRequestHandler(handler: MCPInputRequestHandler | null): void {
		this.#inputRequestHandler = handler;
	}

	/**
	 * Discover and connect to all MCP servers from .mcp.json files.
	 * Returns tools and any connection errors.
	 */
	async discoverAndConnect(options?: MCPDiscoverOptions): Promise<MCPLoadResult> {
		this.#assertConnectionSetMutable();
		const hasConfigPath = options?.configPath !== undefined;
		if (this.#toolsOnly !== hasConfigPath) {
			throw new Error(
				this.#toolsOnly
					? "Tools-only MCP manager requires an explicit config path"
					: "Explicit MCP config requires a tools-only MCP manager",
			);
		}
		if (this.#toolsOnly && this.#toolsOnlyConfigLoaded) {
			throw new Error("Tools-only MCP manager already loaded an explicit config");
		}
		if (this.#toolsOnly) this.#toolsOnlyConfigLoaded = true;
		const { configs, exaApiKeys, sources, configurationWarning } = await loadAllMCPConfigs(this.cwd, {
			enableProjectConfig: options?.enableProjectConfig ?? this.#enableProjectConfig,
			excludeProjectScope: this.#excludeProjectScope || options?.excludeProjectScope === true,
			filterExa: options?.filterExa,
			filterBrowser: options?.filterBrowser,
			autoloadOnly: options?.autoloadOnly,
			nativeOnly: options?.nativeOnly,
			configPath: options?.configPath,
			lifecycleOrigin: options?.lifecycleOrigin,
			confined: this.#confined,
		});
		omitUnapprovedProjectStdio(configs, sources, this.#allowUntrustedProjectStdio, this.#toolsOnly);
		if (this.#toolCacheServerNames !== undefined) {
			this.#toolCacheServerNames = new Set(
				Object.keys(configs).filter(name => sources[name]?.provider !== "gjc-plugins"),
			);
		}
		const result = await this.#connectServers(configs, sources, options?.onConnecting);
		if (configurationWarning) result.errors.set("$config", "MCP configuration unavailable");
		result.exaApiKeys = exaApiKeys;
		return result;
	}

	/**
	 * Connect to specific MCP servers.
	 * Connections are made in parallel for faster startup.
	 */
	async connectServers(
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onConnecting?: (serverNames: string[]) => void,
	): Promise<MCPLoadResult> {
		this.#assertRawMCPAccessAllowed();
		this.#assertConnectionSetMutable();
		return this.#connectServers(configs, sources, onConnecting);
	}

	async #connectServers(
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onConnecting?: (serverNames: string[]) => void,
	): Promise<MCPLoadResult> {
		if (this.#pendingServerControls.size) throw new MCPServerControlError("busy");
		const errors = new Map<string, string>();
		const connectedServers = new Set<string>();
		const allTools: CustomTool<TSchema, MCPToolDetails>[] = [];
		const reportedErrors = new Set<string>();
		let allowBackgroundLogging = false;

		// Prepare connection tasks
		const connectionTasks: ConnectionTask[] = [];
		const existingConnections = new Map<string, { connection: MCPServerConnection; epoch: number }>();

		for (const [name, config] of Object.entries(configs)) {
			if (this.#suppressedServers.has(name)) continue;
			const reason = this.#projectSourceRefusal(sources[name]);
			if (reason) {
				errors.set(name, this.#serverError(reason));
				reportedErrors.add(name);
				logger.warn("Skipping MCP autoload registration", { path: `mcp:${name}`, serverName: name, reason });
				continue;
			}
			// Another manager sharing the pool may have retried and completed an
			// abandoned-acquire cleanup. Retire this manager's observation before
			// applying its reconnect fence; pool ownership remains authoritative.
			this.#pruneSettledPendingAcquireCleanups(name);
			const pendingAcquire = this.#pendingAcquireCleanups.get(name);
			const pendingCleanup = this.#pendingConnectionCleanups.get(name);
			if (pendingCleanup || pendingAcquire) {
				const message =
					pendingCleanup?.message ??
					(pendingAcquire
						? [...pendingAcquire]
								.map(error => this.#pool.getPendingAcquireCleanupFailure(error)?.message ?? error.message)
								.at(0)
						: undefined) ??
					"MCP connection cleanup pending";
				errors.set(name, this.#serverError(message));
				reportedErrors.add(name);
				if (!this.#toolsOnly) {
					logger.warn("Skipping MCP autoload registration", {
						path: `mcp:${name}`,
						serverName: name,
						reason: message,
					});
				}
				continue;
			}
			if (sources[name]) {
				this.#sources.set(name, sources[name]);
				const existing = this.#connections.get(name);
				if (existing) {
					existing._source = sources[name];
				}
			}

			// Skip if already connected.
			if (this.#connections.has(name)) {
				connectedServers.add(name);
				existingConnections.set(name, {
					connection: this.#connections.get(name)!,
					epoch: this.#disconnectEpochs.get(name) ?? 0,
				});
				continue;
			}

			if (
				this.#pendingConnections.has(name) ||
				this.#pendingToolLoads.has(name) ||
				this.#pendingReconnections.has(name)
			) {
				if (!this.#toolsOnly) {
					logger.warn("Skipping MCP autoload registration", {
						path: `mcp:${name}`,
						serverName: name,
						reason: "connection already pending",
					});
				}
				continue;
			}

			// Validate config
			const validationErrors = validateServerConfig(name, config);
			if (validationErrors.length > 0) {
				const reason = validationErrors.join("; ");
				errors.set(name, this.#serverError(reason));
				reportedErrors.add(name);
				if (!this.#toolsOnly) {
					logger.warn("Skipping MCP autoload registration", {
						path: `mcp:${name}`,
						serverName: name,
						reason,
					});
				}
				continue;
			}

			// Save config early so reconnection works even if the initial connect times out
			// and falls back to cached/deferred tools.
			this.#advanceServerControlTarget(name);
			this.#serverConfigs.set(name, config);

			const connectionEpoch = this.#epoch;
			const disconnectEpoch = this.#disconnectEpochs.get(name) ?? 0;
			const connectionAbort = new AbortController();
			this.#pendingConnectionControllers.set(name, connectionAbort);
			// Resolve auth config before connecting, but do so per-server in parallel.
			const configSource = sources[name] ?? this.#sources.get(name);
			const acquireInitialLease = async (): Promise<MCPPoolLease> => {
				const resolvedConfig = await this.#resolveAuthConfig(config, false, configSource);
				let lease: MCPPoolLease | undefined;
				try {
					lease = await this.#acquireLease(name, resolvedConfig, config, connectionAbort);
					await this.#afterLeaseAcquiredForTests?.(name, lease);
					return lease;
				} catch (error) {
					if (lease) await this.#releaseLeasePreservingPrimary(name, lease.connection);
					throw error;
				}
			};
			let connectionPromise!: Promise<MCPServerConnection>;
			connectionPromise = (async () => {
				try {
					let lease = await acquireInitialLease();
					for (;;) {
						const connection = lease.connection;
						// Store original config (without resolved tokens) to keep
						// cache keys stable and avoid leaking rotating credentials.
						connection.config = config;
						if (sources[name]) {
							connection._source = sources[name];
						}
						const stillPending = this.#pendingConnections.get(name) === connectionPromise;
						const stillCurrent =
							this.#epoch === connectionEpoch &&
							(this.#disconnectEpochs.get(name) ?? 0) === disconnectEpoch &&
							this.#serverConfigs.get(name) === config &&
							!connectionAbort.signal.aborted;
						if (!stillPending || !stillCurrent) {
							const disconnectError = new Error(`Server "${name}" was disconnected during connection`);
							await this.#releaseLeasePreservingPrimary(name, connection);
							throw disconnectError;
						}
						if (!this.#pool.isCurrentLease(lease)) {
							const obsoleteError = new MCPPoolLeaseObsoleteError(name, lease.key, lease.generation);
							await this.#releaseLeasePreservingPrimary(name, connection);
							if (
								this.#epoch !== connectionEpoch ||
								(this.#disconnectEpochs.get(name) ?? 0) !== disconnectEpoch ||
								this.#serverConfigs.get(name) !== config ||
								connectionAbort.signal.aborted
							) {
								throw obsoleteError;
							}
							lease = await acquireInitialLease();
							continue;
						}
						this.#pendingConnections.delete(name);
						this.#pendingConnectionControllers.delete(name);
						this.#connections.set(name, connection);
						this.#registerLease(name, connection);
						this.#serverConfigs.set(name, config);

						// Wire auth refresh for HTTP transports, and reconnect for any transport.
						if (connection.transport instanceof HttpTransport && config.auth?.type === "oauth") {
							connection.transport.onAuthError = async () => {
								const refreshed = await this.#resolveAuthConfig(config, true, configSource);
								if (refreshed.type === "http" || refreshed.type === "sse") {
									return refreshed.headers ?? null;
								}
								return null;
							};
						}

						return connection;
					}
				} catch (error) {
					if (this.#pendingConnections.get(name) === connectionPromise) {
						this.#pendingConnections.delete(name);
						if (this.#pendingConnectionControllers.get(name) === connectionAbort) {
							this.#pendingConnectionControllers.delete(name);
						}
					}
					throw error;
				}
			})();
			this.#pendingConnections.set(name, connectionPromise);

			const toolsPromise = connectionPromise.then(async connection => {
				let serverTools: Awaited<ReturnType<typeof listTools>>;
				try {
					serverTools = await listTools(this.#connectionForLease(connection));
				} catch (error) {
					if (this.#connections.get(name) === connection) this.#connections.delete(name);
					await this.#releaseLeasePreservingPrimary(name, connection);
					throw error;
				}
				if (
					connectionAbort.signal.aborted ||
					!this.#isCurrentConnection(name, config, connectionEpoch, disconnectEpoch, connection)
				) {
					const disconnectError = new Error(`Server "${name}" was disconnected during tool loading`);
					await this.#releaseLeasePreservingPrimary(name, connection);
					throw disconnectError;
				}
				return { connection, serverTools };
			});
			this.#pendingToolLoads.set(name, toolsPromise);

			const tracked = trackPromise(toolsPromise);
			connectionTasks.push({
				name,
				config,
				tracked,
				connectionPromise,
				toolsPromise,
				connectionAbort,
				connectionEpoch,
				disconnectEpoch,
			});

			void toolsPromise
				.then(async ({ connection, serverTools }) => {
					if (connectionAbort.signal.aborted) return;
					if (this.#pendingToolLoads.get(name) !== toolsPromise) return;
					if (
						connectionAbort.signal.aborted ||
						!this.#isCurrentConnection(name, config, connectionEpoch, disconnectEpoch, connection)
					)
						return;
					this.#pendingToolLoads.delete(name);
					const reconnect = () => this.reconnectServer(name);
					const customTools = MCPTool.fromTools(
						this.#connectionForLease(connection),
						serverTools,
						reconnect,
						this.#exactToolOptions(name, config.sharing === "shared"),
					);
					this.#replaceServerTools(name, customTools);
					if (!this.#toolsOnly) this.#notifyToolsChanged();
					if (!this.#toolsOnly && this.#shouldCacheServerTools(name))
						void this.toolCache?.set(name, config, serverTools);
					if (!this.#toolsOnly) await this.#loadServerResourcesAndPrompts(name, connection);
				})
				.catch(error => {
					this.#retainConnectionCleanupFailure(name, error);
					if (this.#pendingToolLoads.get(name) !== toolsPromise) return;
					this.#pendingToolLoads.delete(name);
					if (!allowBackgroundLogging || this.#toolsOnly || reportedErrors.has(name)) return;
					const message = error instanceof Error ? error.message : String(error);
					errors.set(name, this.#serverError(message));
					reportedErrors.add(name);
					logger.error("MCP tool load failed", {
						path: `mcp:${name}`,
						serverName: name,
						error: classifyMCPStartupFailure(error),
					});
				});
		}

		// Notify about servers we're connecting to
		if (connectionTasks.length > 0 && onConnecting) {
			try {
				onConnecting(connectionTasks.map(task => task.name));
			} catch (error) {
				await this.#cleanupConnectionTasks(connectionTasks);
				throw error;
			}
		}

		if (connectionTasks.length > 0) {
			const configs = connectionTasks.map(task => task.config);
			// An exact config is explicit operator intent, so its declared connection
			// windows govern startup. Ordinary discovery keeps the short ceiling.
			const startupTimeoutMs =
				this.#toolsOnly && this.#maxStartupTimeoutMs === undefined
					? resolveExactConfigStartupTimeoutMs(configs)
					: resolveStartupTimeoutMs(configs, this.#maxStartupTimeoutMs);
			const firstUnexpectedFailure = Promise.withResolvers<{ reason: unknown }>();
			if (this.#toolsOnly) {
				for (const task of connectionTasks) {
					void task.toolsPromise.catch(reason => {
						if (!(reason instanceof MCPExpectedFailure)) firstUnexpectedFailure.resolve({ reason });
					});
				}
			}
			const startupStartedAt = Date.now();
			const startupOutcome = await Promise.race([
				Promise.allSettled(connectionTasks.map(task => task.tracked.promise)).then(() => undefined),
				delay(startupTimeoutMs).then(() => undefined),
				firstUnexpectedFailure.promise,
			]);
			const unexpectedTask = connectionTasks.find(
				task =>
					task.tracked.status === "rejected" &&
					this.#toolsOnly &&
					!(task.tracked.reason instanceof MCPExpectedFailure),
			);
			const unexpectedFailure =
				startupOutcome ?? (unexpectedTask ? { reason: unexpectedTask.tracked.reason } : undefined);
			if (unexpectedFailure) {
				await this.#cleanupConnectionTasks(connectionTasks);
				throw unexpectedFailure.reason;
			}

			const cachedTools = new Map<string, MCPToolDefinition[]>();
			const startupCleanupEpochs = new Map<string, number>();
			const pendingTasks = connectionTasks.filter(task => task.tracked.status === "pending");

			if (pendingTasks.length > 0) {
				if (this.toolCache && !this.#toolsOnly) {
					await Promise.all(
						pendingTasks.map(async task => {
							if (!this.#shouldCacheServerTools(task.name)) return;
							const cached = await this.toolCache?.get(task.name, task.config);
							if (cached) {
								cachedTools.set(task.name, cached);
							}
						}),
					);
				}

				// Cached tools are only a fallback snapshot; they do not exempt the live
				// connection from the startup cleanup contract. The startup wait elapsing
				// means "stop blocking session start", not "this server failed". A server
				// whose operator declared a `timeout` (`gjc mcp add --timeout`) asked to
				// wait that long for it, so while it is still inside that window it keeps
				// connecting in the background under `connectToServer`'s own timeout, and
				// the background tool load adopts it. Only a server that declared no
				// window, or already spent it, is torn down and reported. Exact-config
				// (`toolsOnly`) startup still fails fast: it builds a catalog once, so a
				// missing server is an error.
				// Abort and disconnect in the background: a misbehaving stdio/MCP transport can
				// ignore AbortSignal and keep startup blocked indefinitely, but it must not remain
				// registered if it eventually connects.
				const startupElapsedMs = Date.now() - startupStartedAt;
				for (const task of pendingTasks) {
					if (task.tracked.status !== "pending") continue;
					if (
						this.#epoch !== task.connectionEpoch ||
						(this.#disconnectEpochs.get(task.name) ?? 0) !== task.disconnectEpoch ||
						this.#serverConfigs.get(task.name) !== task.config
					) {
						continue;
					}
					if (!this.#toolsOnly && withinDeclaredConnectionWindow(task.config, startupElapsedMs)) {
						logger.warn("MCP server still connecting after the startup wait", {
							path: `mcp:${task.name}`,
							serverName: task.name,
							startupWaitMs: startupTimeoutMs,
							declaredTimeoutMs: task.config.timeout,
						});
						continue;
					}
					const message = `MCP server connection timed out during startup: ${task.name}`;
					if (!this.#toolsOnly) {
						logger.warn("MCP server connection timed out during startup", {
							path: `mcp:${task.name}`,
							serverName: task.name,
							startupWaitMs: startupTimeoutMs,
							declaredTimeoutMs: task.config.timeout,
							remediation: "Set a per-server timeout with `gjc mcp add --timeout <ms>` for slower servers.",
						});
					}
					errors.set(task.name, this.#serverError(message));
					reportedErrors.add(task.name);
					task.connectionAbort.abort(new Error(message));
					if (this.#pendingConnections.has(task.name)) this.#pendingConnections.delete(task.name);
					if (this.#pendingToolLoads.get(task.name) === task.toolsPromise)
						this.#pendingToolLoads.delete(task.name);
					this.#pendingConnectionControllers.delete(task.name);
					const cleanup = this.#disconnectServer(task.name, {
						preserveConfig: this.#toolsOnly || cachedTools.has(task.name),
						preserveSource: cachedTools.has(task.name),
						preserveTools: cachedTools.has(task.name),
					});
					// This synchronous epoch advance belongs to startup cleanup, not an
					// external disconnect invalidating the preserved cache fallback.
					startupCleanupEpochs.set(task.name, this.#disconnectEpochs.get(task.name)!);
					void cleanup.catch(error => {
						this.#logLeaseReleaseFailure(task.name, undefined, error);
					});
				}
			}

			for (const task of connectionTasks) {
				const { name } = task;
				if (task.tracked.status === "fulfilled") {
					const value = task.tracked.value;
					if (!value) continue;
					const { connection, serverTools } = value;
					if (this.#pendingToolLoads.has(name) && this.#pendingToolLoads.get(name) !== task.toolsPromise) {
						continue;
					}
					if (
						!this.#isCurrentConnection(name, task.config, task.connectionEpoch, task.disconnectEpoch, connection)
					) {
						continue;
					}
					connectedServers.add(name);
					if (this.#isExactToolPublicationAllowed(name)) {
						const reconnect = () => this.reconnectServer(name);
						try {
							allTools.push(
								...MCPTool.fromTools(
									this.#connectionForLease(connection),
									serverTools,
									reconnect,
									this.#exactToolOptions(name, task.config.sharing === "shared"),
								),
							);
						} catch (error) {
							await this.#cleanupConnectionTasks(connectionTasks);
							throw error;
						}
					}
				} else if (task.tracked.status === "rejected") {
					const reason = task.tracked.reason;
					this.#retainConnectionCleanupFailure(name, reason);
					const message = reason instanceof Error ? reason.message : String(reason);
					if (!(this.#toolsOnly && reason instanceof MCPExpectedFailure)) {
						logger.warn("MCP server connection failed during startup", {
							path: `mcp:${name}`,
							serverName: name,
							error: classifyMCPStartupFailure(reason),
							remediation:
								"Check the server command and set --timeout <ms> when startup is expected to be slow.",
						});
					}
					errors.set(name, this.#serverError(message));
					reportedErrors.add(name);
					if (this.#toolsOnly && reason instanceof MCPExpectedFailure) {
						await this.#disconnectServer(name, { preserveConfig: true }).catch(error => {
							this.#logLeaseReleaseFailure(name, this.#connections.get(name), error);
						});
					}
				} else {
					if (
						this.#epoch !== task.connectionEpoch ||
						(this.#disconnectEpochs.get(name) ?? 0) !== (startupCleanupEpochs.get(name) ?? task.disconnectEpoch)
					) {
						continue;
					}
					const cached = cachedTools.get(name);
					if (cached && this.#isExactToolPublicationAllowed(name)) {
						const source = this.#sources.get(name);
						const reconnect = () => this.reconnectServer(name);
						try {
							allTools.push(
								...DeferredMCPTool.fromTools(
									name,
									cached,
									() => this.#waitForConnection(name).then(connection => this.#connectionForLease(connection)),
									source,
									reconnect,
									this.#exactToolOptions(name, task.config.sharing === "shared"),
								),
							);
						} catch (error) {
							await this.#cleanupConnectionTasks(connectionTasks);
							throw error;
						}
					}
				}
			}
		}

		for (const [name, existing] of existingConnections) {
			if (
				this.#connections.get(name) !== existing.connection ||
				(this.#disconnectEpochs.get(name) ?? 0) !== existing.epoch
			) {
				continue;
			}
			if (!this.#isExactToolPublicationAllowed(name)) continue;
			allTools.push(
				...this.#tools.filter(
					tool => (tool instanceof MCPTool || tool instanceof DeferredMCPTool) && tool.mcpServerName === name,
				),
			);
			allTools.push(...(this.#shadowedServerTools.get(name) ?? []));
		}

		// Stable sort by name so the order is independent of connection completion.
		// See `sortMCPToolsByName` for the cache-stability rationale.
		sortMCPToolsByName(allTools);
		if (this.#toolsOnly && new Set(allTools.map(tool => tool.name)).size !== allTools.length) {
			await this.#cleanupConnectionTasks(connectionTasks);
			throw new Error("MCP tool catalog contains duplicate tool names");
		}

		// Preserve owners already published by connection completions, then retain
		// colliding candidates for promotion when their owner disconnects.
		if (this.#toolsOnly || allTools.length > 0) {
			if (!this.#toolsOnly) {
				const owners = new Map(this.#tools.map(tool => [tool.name, tool]));
				const addressed = new Set(allTools.map(tool => (tool as MCPTool | DeferredMCPTool).mcpServerName));
				const candidates = [
					...allTools,
					...this.#tools.filter(
						tool =>
							!(
								(tool instanceof MCPTool || tool instanceof DeferredMCPTool) &&
								addressed.has(tool.mcpServerName)
							),
					),
				].sort((a, b) => {
					if (a.name !== b.name) return a.name < b.name ? -1 : 1;
					const owner = owners.get(a.name);
					const isOwner = (tool: typeof a) =>
						owner instanceof MCPTool || owner instanceof DeferredMCPTool
							? (tool instanceof MCPTool || tool instanceof DeferredMCPTool) &&
								tool.mcpServerName === owner.mcpServerName
							: false;
					return Number(isOwner(b)) - Number(isOwner(a));
				});
				for (const name of addressed) this.#shadowedServerTools.delete(name);
				allTools.length = 0;
				const published = new Map<string, CustomTool<TSchema, MCPToolDetails>>();
				for (const tool of candidates) {
					const server = (tool as MCPTool | DeferredMCPTool).mcpServerName;
					this.#addServerTool(server, tool, allTools, published);
				}
				sortMCPToolsByName(allTools);
			}
		} else {
			allTools.splice(0, allTools.length, ...this.#tools);
		}
		// Even an empty startup establishes an authoritative current catalog.
		// Stale candidates above are excluded; unrelated current owners remain.
		this.#publishToolCatalog(allTools);
		this.#notifyToolsChanged();
		allowBackgroundLogging = true;
		this.#notifyServerControlsChanged();

		return {
			tools: [...allTools],
			errors,
			connectedServers: Array.from(connectedServers),
			exaApiKeys: [], // Will be populated by discoverAndConnect
		};
	}

	#replaceServerTools(name: string, tools: CustomTool<TSchema, MCPToolDetails>[]): void {
		if (!this.#isExactToolPublicationAllowed(name)) return;
		const publishedTools = this.#tools.filter(
			tool => !((tool instanceof MCPTool || tool instanceof DeferredMCPTool) && tool.mcpServerName === name),
		);
		this.#shadowedServerTools.delete(name);
		if (!this.#suppressedServers.has(name)) {
			// Tool names are normalized per server (`foo-bar` and `foo.bar` both map to
			// `mcp__foo_bar_*`). A server joining or refreshing a live catalog must never
			// replace another server's tool under the same name: keep the existing tool and
			// hold the incoming one until the name is free.
			const published = new Map(publishedTools.map(tool => [tool.name, tool] as const));
			for (const tool of tools) this.#addServerTool(name, tool, publishedTools, published);
		}
		// This server may have dropped a name another connected server is waiting for.
		this.#promoteShadowedTools(publishedTools);
		// Stable sort by name so reconnect order does not perturb the array.
		// See `sortMCPToolsByName` for the cache-stability rationale.
		sortMCPToolsByName(publishedTools);
		this.#publishToolCatalog(publishedTools);
	}

	#addServerTool(
		name: string,
		tool: CustomTool<TSchema, MCPToolDetails>,
		publishedTools: CustomTool<TSchema, MCPToolDetails>[],
		published: Map<string, CustomTool<TSchema, MCPToolDetails>>,
	): void {
		const owner = published.get(tool.name);
		if (owner !== undefined) {
			// The plugin name filter adjudicates plugin collisions at the selection layer and
			// needs both candidates published to drop the whole plugin server, so a plugin
			// candidate must neither shadow nor be shadowed here.
			if (!this.#toolsOnly && (isPluginBundleTool(owner) || isPluginBundleTool(tool))) {
				publishedTools.push(tool);
				return;
			}
			logger.warn("Skipping MCP tool whose name is already published by another server", {
				path: `mcp:${name}`,
				tool: tool.name,
			});
			const shadowed = this.#shadowedServerTools.get(name) ?? [];
			shadowed.push(tool);
			this.#shadowedServerTools.set(name, shadowed);
			return;
		}
		published.set(tool.name, tool);
		publishedTools.push(tool);
	}

	/**
	 * Publish held tools whose name has become free, for servers that are still
	 * connected. Servers are visited in name order so the surviving owner is deterministic.
	 * Returns true when a tool was added.
	 */
	#promoteShadowedTools(publishedTools: CustomTool<TSchema, MCPToolDetails>[]): boolean {
		const publishedNames = new Set(publishedTools.map(tool => tool.name));
		let promoted = false;
		for (const server of [...this.#shadowedServerTools.keys()].sort()) {
			if (!this.#connections.has(server) || this.#suppressedServers.has(server)) continue;
			const stillShadowed: CustomTool<TSchema, MCPToolDetails>[] = [];
			for (const tool of this.#shadowedServerTools.get(server) ?? []) {
				if (publishedNames.has(tool.name)) {
					stillShadowed.push(tool);
					continue;
				}
				publishedNames.add(tool.name);
				publishedTools.push(tool);
				promoted = true;
			}
			if (stillShadowed.length > 0) this.#shadowedServerTools.set(server, stillShadowed);
			else this.#shadowedServerTools.delete(server);
		}
		return promoted;
	}

	#exactToolOptions(
		name: string,
		noReplay: boolean,
	): { noReplay: boolean; isAvailable?: () => boolean; inputHandler: () => MCPInputRequestHandler | undefined } {
		const inputHandler = () => this.#inputRequestHandler ?? undefined;
		return { noReplay, isAvailable: () => !this.#suppressedServers.has(name), inputHandler };
	}

	#triggerNotificationRefresh(serverName: string, kind: "tools" | "resources" | "prompts"): void {
		const refresh = (() => {
			switch (kind) {
				case "tools":
					return this.refreshServerTools(serverName);
				case "resources":
					return this.refreshServerResources(serverName);
				case "prompts":
					return this.refreshServerPrompts(serverName);
			}
		})();
		void refresh.catch(error => {
			logger.debug("Failed MCP notification refresh", { path: `mcp:${serverName}`, kind, error });
		});
	}
	#handleServerNotification(serverName: string, method: string, params: unknown): void {
		logger.debug("MCP notification received", { path: `mcp:${serverName}`, method });

		switch (method) {
			case MCPNotificationMethods.TOOLS_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "tools");
				break;
			case MCPNotificationMethods.RESOURCES_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "resources");
				break;
			case MCPNotificationMethods.RESOURCES_UPDATED: {
				const uri = (params as { uri?: string })?.uri;
				const subscribed = this.#subscribedResources.get(serverName);
				if (uri && subscribed?.has(uri)) {
					this.#onResourcesChanged?.(serverName, uri);
				}
				break;
			}
			case MCPNotificationMethods.PROMPTS_LIST_CHANGED:
				this.#triggerNotificationRefresh(serverName, "prompts");
				break;
			default:
				logger.debug("Ignoring unknown MCP notification", { path: `mcp:${serverName}`, method });
				return;
		}
		this.#onNotification?.(serverName, method, params);
	}

	/** Handle server-to-client JSON-RPC requests (e.g. ping, roots/list). */
	async #handleServerRequest(method: string, _params: unknown): Promise<unknown> {
		if (this.#toolsOnly && method !== "ping") {
			throw Object.assign(new Error(`Unsupported server request: ${method}`), { code: -32601 });
		}
		switch (method) {
			case "ping":
				return {};
			case "roots/list":
				return this.#getRoots();
			default:
				throw Object.assign(new Error(`Unsupported server request: ${method}`), { code: -32601 });
		}
	}

	#getRoots(): { roots: Array<{ uri: string; name: string }> } {
		return {
			roots: [
				{
					uri: url.pathToFileURL(this.cwd).href,
					name: path.basename(this.cwd),
				},
			],
		};
	}

	/**
	 * Get all loaded tools.
	 */
	getTools(): CustomTool<TSchema, MCPToolDetails>[] {
		return this.#tools.filter(tool => !tool.mcpServerName || this.#isExactToolPublicationAllowed(tool.mcpServerName));
	}

	/**
	 * Read the fenced catalog and publication state atomically.
	 *
	 * An empty catalog is still authoritative after publication or while an
	 * exact control is in flight. Deferred startup may fall back to its discovery
	 * result only for the explicit `unpublished` state.
	 */
	getToolCatalogSnapshot(): MCPToolCatalogSnapshot {
		const exactControlFence =
			this.#toolsOnly &&
			(this.#suppressedServers.size > 0 ||
				this.#pendingExactSuspensions.size > 0 ||
				this.#pendingExactControlServers.size > 0);
		return {
			tools: this.getTools(),
			publication: exactControlFence ? "fenced" : this.#toolCatalogPublished ? "published" : "unpublished",
			generation: this.#toolCatalogGeneration,
		};
	}

	#publishToolCatalog(tools: CustomTool<TSchema, MCPToolDetails>[]): void {
		this.#tools = tools;
		this.#toolCatalogGeneration++;
		this.#toolCatalogPublished = true;
	}

	#isExactToolPublicationAllowed(name: string): boolean {
		return (
			!this.#suppressedServers.has(name) &&
			(!this.#toolsOnly || (!this.#pendingExactSuspensions.has(name) && !this.#pendingExactControlServers.has(name)))
		);
	}

	isExactServerSuppressed(name: string): boolean {
		this.#assertExactServerControl();
		return this.#suppressedServers.has(name);
	}

	#exactServerToolCount(name: string): number {
		return this.#tools.reduce((count, tool) => (tool.mcpServerName === name ? count + 1 : count), 0);
	}

	#assertExactServerControl(): void {
		if (!this.#toolsOnly) throw new Error("Exact MCP server controls require a tools-only manager");
	}

	/**
	 * Prepare one exact-config control without publishing manager state. Session
	 * registry and prompt validation run against `tools`; commit is the single
	 * publication point and abort releases only an unpublished candidate.
	 */
	async prepareExactServerControl(
		action: "suspend" | "resume" | "reconnect",
		name: string,
	): Promise<PreparedExactMcpServerControl> {
		this.#assertExactServerControl();
		if (!this.#serverConfigs.has(name) && !this.#connections.has(name)) {
			return this.#settledExactControl({ name, status: "unknown-server", toolCount: 0 });
		}
		if (action === "suspend") {
			if (this.#suppressedServers.has(name)) {
				return this.#settledExactControl({ name, status: "already-suspended", toolCount: 0 });
			}
			this.#pendingExactSuspensions.add(name);
			await this.#activeSharedRebinds.get(name)?.promise;
			const tools = this.#tools.filter(
				tool =>
					tool.mcpServerName !== name && (!tool.mcpServerName || !this.#suppressedServers.has(tool.mcpServerName)),
			);
			return {
				result: { name, status: "suspended", toolCount: 0 },
				tools,
				canCommit: () => true,
				commit: async () => {
					this.#advanceServerControlTarget(name);
					this.#suppressedServers.add(name);
					this.#pendingExactSuspensions.delete(name);
					this.#reconnectBackoffs.get(name)?.abort(new Error(`MCP server suspended: ${name}`));
					for (const tool of this.#tools) {
						if (tool.mcpServerName === name) (tool as MCPTool | DeferredMCPTool).invalidateForSessionControl();
					}
					await this.#activeSharedRebinds.get(name)?.promise;
				},
				abort: async () => {
					this.#pendingExactSuspensions.delete(name);
				},
			};
		}
		if (action === "resume" && !this.#suppressedServers.has(name)) {
			return this.#settledExactControl({
				name,
				status: "not-suspended",
				toolCount: this.#exactServerToolCount(name),
			});
		}
		if (action === "reconnect" && this.#suppressedServers.has(name)) {
			return this.#settledExactControl({ name, status: "unavailable", toolCount: 0 });
		}
		const automaticReconnect = this.#pendingReconnections.get(name);
		if (automaticReconnect) {
			this.#pendingExactControlServers.add(name);
			let connection: MCPServerConnection | null;
			try {
				connection = await automaticReconnect;
			} catch (error) {
				this.#pendingExactControlServers.delete(name);
				this.#drainDeferredSharedRebinds();
				throw error;
			}
			if (!connection) {
				this.#pendingExactControlServers.delete(name);
				this.#drainDeferredSharedRebinds();
				return this.#settledExactControl({ name, status: "unavailable", toolCount: 0 });
			}
			let candidateTools: CustomTool<TSchema, MCPToolDetails>[];
			try {
				candidateTools = await this.#buildExactServerTools(name, connection);
			} catch (error) {
				this.#pendingExactControlServers.delete(name);
				this.#drainDeferredSharedRebinds();
				throw error;
			}
			return this.#preparedCatalogCommit(
				name,
				action === "resume" ? "resumed" : "reconnected",
				candidateTools,
				undefined,
				connection,
			);
		}
		this.#pendingExactControlServers.add(name);
		const existing = this.#connections.get(name);
		if (action === "resume" && existing?.transport.connected) {
			try {
				const candidateTools = await this.#buildExactServerTools(name, existing);
				return this.#preparedCatalogCommit(name, "resumed", candidateTools, undefined, existing);
			} catch {
				// A mapped transport can close while suppressed; recover with an
				// unpublished physical candidate instead of exposing stale state.
			}
		}
		try {
			const candidate = await this.#prepareExactReplacement(name);
			return this.#preparedCatalogCommit(
				name,
				action === "resume" ? "resumed" : "reconnected",
				candidate.tools,
				candidate,
				undefined,
			);
		} catch (error) {
			const cleanupFailure = this.#retainConnectionCleanupFailure(name, error);
			if (cleanupFailure) {
				logger.error("MCP exact replacement cleanup failed", {
					path: `mcp:${name}`,
					error: cleanupFailure,
				});
			}
			this.#pendingExactControlServers.delete(name);
			this.#drainDeferredSharedRebinds();
			return this.#settledExactControl({ name, status: "unavailable", toolCount: 0 });
		}
	}

	/** Clear all session-local suppression before this owner adopts a new identity. */
	async prepareExactServerControlReset(): Promise<PreparedExactMcpCatalog> {
		this.#assertExactServerControl();
		const prepared: PreparedExactMcpServerControl[] = [];
		for (const name of [...this.#suppressedServers]) {
			try {
				const candidate = await this.prepareExactServerControl("resume", name);
				if (candidate.result.status !== "resumed") {
					logger.warn("MCP server did not resume during identity reset", {
						path: `mcp:${name}`,
						status: candidate.result.status,
					});
					await candidate.abort();
					continue;
				}
				prepared.push(candidate);
			} catch (error) {
				// A suspended server's reachability must not block identity adoption.
				logger.warn("MCP server resume failed during identity reset", { path: `mcp:${name}`, error });
			}
		}
		const resumedNames = new Set(prepared.map(candidate => candidate.result.name));
		const carriedOver = this.#tools.filter(
			tool =>
				!tool.mcpServerName ||
				(!this.#suppressedServers.has(tool.mcpServerName) && !resumedNames.has(tool.mcpServerName)),
		);
		const resumedTools = prepared.flatMap(candidate =>
			candidate.tools.filter(tool => tool.mcpServerName === candidate.result.name),
		);
		const tools = [...carriedOver, ...resumedTools];
		sortMCPToolsByName(tools);
		return {
			tools,
			canCommit: () => prepared.every(candidate => candidate.canCommit()),
			commit: async () => {
				try {
					for (const candidate of prepared) {
						if (!candidate.precommit)
							throw new Error("Exact MCP reset candidate does not support atomic publication");
						candidate.precommit();
					}
				} catch (error) {
					await Promise.allSettled(prepared.map(candidate => candidate.abort()));
					throw error;
				}
				for (const candidate of prepared) {
					if (!candidate.publish) throw new Error("Exact MCP reset candidate does not support atomic publication");
					candidate.publish();
				}
				this.#publishToolCatalog(tools);
				this.#suppressedServers.clear();
				this.#pendingExactSuspensions.clear();
				this.#drainDeferredSharedRebinds();
			},
			abort: async () => {
				await Promise.allSettled(prepared.map(candidate => candidate.abort()));
			},
		};
	}

	#settledExactControl(result: ExactMcpServerControlResult): PreparedExactMcpServerControl {
		return { result, tools: this.getTools(), canCommit: () => true, commit: async () => {}, abort: async () => {} };
	}

	async #buildExactServerTools(
		name: string,
		connection: MCPServerConnection,
	): Promise<CustomTool<TSchema, MCPToolDetails>[]> {
		const config = this.#serverConfigs.get(name) ?? connection.config;
		const serverTools = await listTools(this.#connectionForLease(connection));
		const reconnect = () => this.reconnectServer(name);
		return MCPTool.fromTools(
			this.#connectionForLease(connection),
			serverTools,
			reconnect,
			this.#exactToolOptions(name, config.sharing === "shared"),
		);
	}

	async #preparedCatalogCommit(
		name: string,
		status: "resumed" | "reconnected",
		serverTools: CustomTool<TSchema, MCPToolDetails>[],
		candidate:
			| {
					connection: MCPServerConnection;
					lease: MCPPoolLease;
					canCommit(): boolean;
					publish(): void;
					abort(): Promise<void>;
			  }
			| undefined,
		expectedConnection: MCPServerConnection | undefined,
	): Promise<PreparedExactMcpServerControl> {
		const tools = [
			...this.#tools.filter(
				tool =>
					tool.mcpServerName !== name && (!tool.mcpServerName || !this.#suppressedServers.has(tool.mcpServerName)),
			),
			...serverTools,
		];
		sortMCPToolsByName(tools);
		if (this.#toolsOnly && new Set(tools.map(tool => tool.name)).size !== tools.length) {
			let abortError: unknown;
			try {
				await candidate?.abort();
			} catch (error) {
				abortError = error;
			}
			this.#pendingExactControlServers.delete(name);
			this.#drainDeferredSharedRebinds();
			if (abortError !== undefined) throw abortError;
			return this.#settledExactControl({ name, status: "unavailable", toolCount: 0 });
		}
		let settled = false;
		const precommit = (): void => {
			if (settled) return;
			if (
				candidate
					? !candidate.canCommit()
					: expectedConnection &&
						(this.#connections.get(name) !== expectedConnection || !expectedConnection.transport.connected)
			) {
				throw new Error(`MCP exact control predecessor changed before commit: ${name}`);
			}
		};
		const publish = (): void => {
			if (settled) return;
			candidate?.publish();
			this.#advanceServerControlTarget(name);
			settled = true;
			if (candidate) {
				this.#leaseByConnection.set(candidate.connection, candidate.lease);
				this.#connections.set(name, candidate.connection);
				this.#registerLease(name, candidate.connection);
			}
			for (const tool of this.#tools) {
				if (tool.mcpServerName === name) (tool as MCPTool | DeferredMCPTool).invalidateForSessionControl();
			}
			const publishedTools = [
				...this.#tools.filter(
					tool =>
						tool.mcpServerName !== name &&
						(!tool.mcpServerName || !this.#suppressedServers.has(tool.mcpServerName)),
				),
				...serverTools,
			];
			sortMCPToolsByName(publishedTools);
			this.#publishToolCatalog(publishedTools);
			this.#suppressedServers.delete(name);
			this.#pendingExactControlServers.delete(name);
			this.#drainDeferredSharedRebinds();
		};
		return {
			result: { name, status, toolCount: serverTools.length },
			tools,
			canCommit: () =>
				candidate
					? candidate.canCommit()
					: !expectedConnection ||
						(this.#connections.get(name) === expectedConnection && expectedConnection.transport.connected),
			precommit,
			publish,
			commit: async () => {
				if (settled) return;
				try {
					precommit();
					publish();
				} catch (error) {
					let abortError: unknown;
					try {
						await candidate?.abort();
					} catch (cleanupError) {
						abortError = cleanupError;
					}
					this.#pendingExactControlServers.delete(name);
					this.#drainDeferredSharedRebinds();
					if (abortError !== undefined) {
						throw new AggregateError([error, abortError], `MCP exact control commit and cleanup failed: ${name}`);
					}
					throw error;
				}
			},
			abort: async () => {
				if (settled) return;
				let abortError: unknown;
				try {
					await candidate?.abort();
				} catch (cleanupError) {
					abortError = cleanupError;
				}
				settled = true;
				this.#pendingExactControlServers.delete(name);
				this.#drainDeferredSharedRebinds();
				if (abortError !== undefined) throw abortError;
			},
		};
	}

	async #prepareExactReplacement(name: string): Promise<{
		connection: MCPServerConnection;
		lease: MCPPoolLease;
		tools: CustomTool<TSchema, MCPToolDetails>[];
		canCommit(): boolean;
		publish(): void;
		abort(): Promise<void>;
	}> {
		const config = this.#serverConfigs.get(name);
		if (!config) throw new Error(`MCP server unavailable: ${name}`);
		await this.#closePendingConnectionCleanup(name);
		const resolved = await this.#resolveAuthConfig(
			config,
			false,
			this.#sources.get(name) ?? this.#connections.get(name)?._source,
		);
		const abort = new AbortController();
		this.#pendingConnectionControllers.set(name, abort);
		let prepared:
			| {
					lease: MCPPoolLease;
					canCommit(): boolean;
					publish(): void;
					abort(): Promise<void>;
			  }
			| undefined;
		const abortPrepared = async (): Promise<void> => {
			if (!prepared) return;
			try {
				await prepared.abort();
			} catch (error) {
				const cleanupFailure = this.#retainConnectionCleanupFailure(name, error);
				if (cleanupFailure) {
					logger.error("MCP exact replacement abort cleanup failed", {
						path: `mcp:${name}`,
						error: cleanupFailure,
					});
				}
				throw error;
			}
		};
		try {
			prepared = await this.#pool.prepareReplacement(name, resolved, {
				keyConfig: config,
				sharingMode:
					config.sharing === "shared" &&
					(resolved.type === "http" || resolved.type === "sse" || resolved.type === "stdio")
						? "shared"
						: "per-session",
				sessionId: config.sharing === "shared" ? undefined : this.#sessionId,
				signal: abort.signal,
				advertiseRoots: false,
				effectiveCwd: resolved.type === "stdio" ? (resolved.cwd ?? this.cwd) : this.cwd,
				capabilityProfile: "tools-only",
				effectiveHeaders: resolved.type === "http" || resolved.type === "sse" ? resolved.headers : undefined,
				onRequest: (method, params) => this.#handleServerRequest(method, params),
				onCleanupPending: error => this.#retainPendingAcquireCleanup(name, error),
			});
			const connection = prepared.lease.connection;
			connection.config = config;
			const source = this.#sources.get(name) ?? this.#connections.get(name)?._source;
			if (source) connection._source = source;
			const definitions = await listTools(prepared.lease.connectionForLease());
			const reconnect = () => this.reconnectServer(name);
			const tools = MCPTool.fromTools(
				prepared.lease.connectionForLease(),
				definitions,
				reconnect,
				this.#exactToolOptions(name, config.sharing === "shared"),
			);
			return {
				connection,
				lease: prepared.lease,
				tools,
				canCommit: prepared.canCommit,
				publish: prepared.publish,
				abort: abortPrepared,
			};
		} catch (error) {
			this.#retainConnectionCleanupFailure(name, error);
			try {
				await abortPrepared();
			} catch (abortError) {
				throw new AggregateError(
					[error, abortError],
					`MCP exact replacement preparation and cleanup failed: ${name}`,
				);
			}
			throw error;
		} finally {
			if (this.#pendingConnectionControllers.get(name) === abort) {
				this.#pendingConnectionControllers.delete(name);
			}
		}
	}

	#advanceServerControlTarget(name: string): MCPServerControlTarget {
		if (this.#serverControlGeneration >= Number.MAX_SAFE_INTEGER) throw new MCPServerControlError("unavailable");
		const target = Object.freeze({
			name,
			generation: ++this.#serverControlGeneration,
			binding: this.#serverControlBinding,
		});
		this.#serverControlTargets.set(name, target);
		return target;
	}

	#hasUnknownServerControlState(name: string): boolean {
		return (
			this.#serverControlUnknown.has(name) ||
			this.#pendingConnectionCleanups.has(name) ||
			[...(this.#pendingAcquireCleanups.get(name) ?? [])].some(error =>
				this.#pool.hasPendingAcquireCleanup(error),
			) ||
			[...this.#retiredLeaseReleases].some(release => release.name === name)
		);
	}

	#notifyServerControlsChanged(): void {
		if (this.#serverControlWakePending) return;
		this.#serverControlWakePending = true;
		// Observers cannot re-enter a synchronous mutation fence.
		queueMicrotask(() => {
			this.#serverControlWakePending = false;
			for (const listener of [...this.#serverControlListeners]) {
				try {
					listener();
				} catch {
					/* Wakeups are not mutation authority. */
				}
			}
		});
	}

	/** Payload-free wakeups. Consumers must read a fresh snapshot. */
	subscribeToServerControlsChanged(listener: () => void): () => void {
		this.#serverControlListeners.add(listener);
		return () => {
			this.#serverControlListeners.delete(listener);
		};
	}

	/** Read-only, including while session prompt admission is occupied. No resolved config is returned. */
	getServerControlSnapshot(): readonly MCPServerControlSnapshot[] {
		const names = new Set([
			...this.#serverConfigs.keys(),
			...this.#connections.keys(),
			...this.#pendingConnectionCleanups.keys(),
			...this.#pendingAcquireCleanups.keys(),
			...this.#serverControlUnknown,
		]);
		return [...names].map<MCPServerControlSnapshot>(name => {
			const config = this.#serverConfigs.get(name) ?? this.#connections.get(name)?.config;
			const target = this.#serverControlTargets.get(name);
			if (!target) throw new MCPServerControlError("unavailable");
			const unknown = this.#hasUnknownServerControlState(name);
			const pending =
				this.#pendingConnections.has(name) ||
				this.#pendingToolLoads.has(name) ||
				this.#pendingReconnections.has(name) ||
				this.#activeSharedRebinds.has(name) ||
				this.#pendingServerControls.has(name);
			const state = unknown
				? "unknown"
				: pending
					? "connecting"
					: this.#suppressedServers.has(name)
						? "suspended"
						: this.#connections.get(name)?.transport.connected
							? "connected"
							: "disconnected";
			const supported =
				!this.#toolsOnly &&
				!this.#connectionSetSealed &&
				this.#scopedLifecycle === "open" &&
				this.#pendingServerControls.size === 0 &&
				!pending &&
				!unknown &&
				config !== undefined;
			const controls: MCPServerControlAction[] = !supported
				? []
				: state === "suspended"
					? ["resume"]
					: ["suspend", "reconnect"];
			return {
				target: { ...target },
				state,
				transport: config?.type ?? "unknown",
				scope: "manager",
				sharing: this.#leases.get(name)?.sharingMode ?? "unknown",
				toolCount: state === "suspended" ? 0 : this.#exactServerToolCount(name),
				controls,
			};
		});
	}

	/**
	 * Atomic target validation and reservation, before the first await. Existing
	 * disconnect/reconnect/pool machinery remains the only physical mutation path.
	 * Failure is not rollback proof; read the resulting state before retrying.
	 */
	async controlServer(
		expected: MCPServerControlTarget,
		action: MCPServerControlAction,
		options: { signal?: AbortSignal } = {},
	): Promise<MCPServerControlResult> {
		if (!expected || typeof expected !== "object") throw new MCPServerControlError("invalid_target");
		const descriptors = Object.getOwnPropertyDescriptors(expected);
		if (["name", "generation", "binding"].some(key => !descriptors[key] || !("value" in descriptors[key]!)))
			throw new MCPServerControlError("invalid_target");
		const name: unknown = descriptors.name!.value;
		const generation: unknown = descriptors.generation!.value;
		const binding: unknown = descriptors.binding!.value;
		if (
			typeof name !== "string" ||
			typeof generation !== "number" ||
			!Number.isSafeInteger(generation) ||
			typeof binding !== "string" ||
			(action !== "suspend" && action !== "resume" && action !== "reconnect")
		)
			throw new MCPServerControlError("invalid_target");
		const target = this.#serverControlTargets.get(name);
		if (!target || binding !== this.#serverControlBinding || target.generation !== generation)
			throw new MCPServerControlError("stale_target");
		if (this.#toolsOnly || this.#connectionSetSealed) throw new MCPServerControlError("unsupported");
		if (
			this.#pendingServerControls.size ||
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name) ||
			this.#activeSharedRebinds.has(name)
		)
			throw new MCPServerControlError("busy");
		this.#assertScopedAdmission();
		const config = this.#serverConfigs.get(name);
		if (!config || this.#hasUnknownServerControlState(name)) throw new MCPServerControlError("unavailable");
		if ((action === "resume") !== this.#suppressedServers.has(name)) throw new MCPServerControlError("unavailable");
		if (options.signal?.aborted) throw new MCPServerControlError("unavailable");
		const ticket = { signal: options.signal };
		const epoch = this.#epoch;
		this.#pendingServerControls.set(name, ticket);
		this.#advanceServerControlTarget(name);
		const assertCurrent = (): void => {
			if (
				options.signal?.aborted ||
				this.#epoch !== epoch ||
				this.#pendingServerControls.get(name) !== ticket ||
				this.#serverConfigs.get(name) !== config ||
				this.#hasUnknownServerControlState(name)
			)
				throw new MCPServerControlError("unknown_effect");
		};
		const onAbort = (): void => {
			this.#disconnectEpochs.set(name, (this.#disconnectEpochs.get(name) ?? 0) + 1);
			this.#pendingConnectionControllers.get(name)?.abort(new MCPServerControlError("unknown_effect"));
			this.#reconnectBackoffs.get(name)?.abort(new MCPServerControlError("unknown_effect"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (action === "suspend") {
				this.#suppressedServers.add(name);
				for (const tool of this.#tools) {
					if (tool.mcpServerName === name && (tool instanceof MCPTool || tool instanceof DeferredMCPTool))
						tool.invalidateForSessionControl();
				}
				await this.#retireScopedOperations(name, new MCPServerControlError("unavailable"));
				assertCurrent();
				await this.#disconnectServer(name, { preserveConfig: true, preserveSource: true });
			} else {
				if (action === "resume") this.#suppressedServers.delete(name);
				const connection = await this.#reconnectServer(name, assertCurrent);
				if (!connection?.transport.connected || this.#connections.get(name) !== connection)
					throw new MCPServerControlError("unknown_effect");
			}
			assertCurrent();
			return {
				status: action === "suspend" ? "suspended" : action === "resume" ? "resumed" : "reconnected",
				cleanup: "not_certified",
				target: { ...this.#serverControlTargets.get(name)! },
			};
		} catch (error) {
			if (error instanceof MCPServerControlError) throw error;
			this.#serverControlUnknown.add(name);
			this.#advanceServerControlTarget(name);
			throw new MCPServerControlError("unknown_effect");
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#pendingServerControls.get(name) === ticket) this.#pendingServerControls.delete(name);
			this.#notifyServerControlsChanged();
			this.#drainDeferredSharedRebinds();
		}
	}

	/**
	 * Get a specific connection.
	 */
	getConnection(name: string): MCPServerConnection | undefined {
		this.#assertRawMCPAccessAllowed();
		return this.#connections.get(name);
	}

	/**
	 * Get current connection status for a server.
	 */
	getConnectionStatus(name: string): "connected" | "connecting" | "disconnected" {
		if (this.#connections.has(name)) return "connected";
		if (
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name)
		)
			return "connecting";
		return "disconnected";
	}

	/**
	 * Get the authoritative protocol observation for a connected server
	 * (preference, negotiated era/version, downgrade decision, deprecation state).
	 * Secret-free; the single observation model consumed by customization doctor
	 * (#4288) and /extensions (#4291). Returns undefined when not connected.
	 */
	getProtocolObservation(name: string): MCPProtocolObservation | undefined {
		return this.#connections.get(name)?.protocol;
	}

	/**
	 * Snapshot of protocol observations for all connected servers.
	 */
	getProtocolObservations(): ReadonlyMap<string, MCPProtocolObservation> {
		const snapshot = new Map<string, MCPProtocolObservation>();
		for (const [name, connection] of this.#connections) {
			snapshot.set(name, connection.protocol);
		}
		return snapshot;
	}

	/**
	 * Get the source metadata for a server.
	 */
	getSource(name: string): SourceMeta | undefined {
		return this.#sources.get(name) ?? this.#connections.get(name)?._source;
	}

	/**
	 * Wait for a connection to complete (or fail).
	 */
	async waitForConnection(name: string): Promise<MCPServerConnection> {
		this.#assertRawMCPAccessAllowed();
		return this.#waitForConnection(name);
	}

	async #waitForConnection(name: string): Promise<MCPServerConnection> {
		if (this.#pendingServerControls.has(name) || this.#suppressedServers.has(name))
			throw new MCPServerControlError("unavailable");
		const connection = this.#connections.get(name);
		if (connection) return connection;
		const pending = this.#pendingConnections.get(name);
		if (pending) return pending;
		// If a reconnection is in flight, wait for it to complete
		const reconnecting = this.#pendingReconnections.get(name);
		if (reconnecting) {
			const result = await reconnecting;
			if (result) return result;
		}
		throw new Error(`MCP server not connected: ${name}`);
	}

	/**
	 * Resolve auth and shell-command substitutions in config before connecting.
	 */
	async prepareConfig(config: MCPServerConfig, source?: SourceMeta): Promise<MCPServerConfig> {
		this.#assertRawMCPAccessAllowed();
		return this.#resolveAuthConfig(config, false, source);
	}

	/** Acquire a prepared, pool-owned lease for a scoped transient operation. */
	async withPreparedLease<T>(
		name: string,
		config: MCPServerConfig,
		fn: (lease: MCPPoolLease) => Promise<T> | T,
		options: { signal?: AbortSignal; source?: SourceMeta } = {},
	): Promise<T> {
		this.#assertRawMCPAccessAllowed();
		this.#assertSourceAdmitted(options.source ?? this.#sources.get(name));
		if (this.#pendingServerControls.has(name) || this.#suppressedServers.has(name))
			throw new MCPServerControlError("unavailable");
		const lifecycleEpoch = this.#assertScopedAdmission();
		const leaseReady = Promise.withResolvers<MCPPoolLease | undefined>();
		const operation: ScopedOperation = {
			id: this.#nextScopedOperationId++,
			name,
			lifecycleEpoch,
			controller: new AbortController(),
			leaseReady: leaseReady.promise,
			resolveLeaseReady: leaseReady.resolve,
			completion: Promise.resolve(),
		};
		this.#scopedOperations.set(operation.id, operation);
		const completion = this.#runPreparedLease(operation, config, fn, options);
		operation.completion = completion;
		void completion.catch(() => {});
		try {
			return await completion;
		} finally {
			if (this.#scopedOperations.get(operation.id) === operation) this.#scopedOperations.delete(operation.id);
		}
	}

	async #runPreparedLease<T>(
		operation: ScopedOperation,
		config: MCPServerConfig,
		fn: (lease: MCPPoolLease) => Promise<T> | T,
		options: { signal?: AbortSignal; source?: SourceMeta },
	): Promise<T> {
		const callerSignal = options.signal;
		const onAbort = () =>
			operation.controller.abort(callerSignal?.reason ?? new Error(`MCP operation aborted: ${operation.name}`));
		if (callerSignal) {
			if (callerSignal.aborted) onAbort();
			else callerSignal.addEventListener("abort", onAbort, { once: true });
		}

		let removeAbortListener: (() => void) | undefined;
		const abortPromise = new Promise<never>((_resolve, reject) => {
			const rejectIfAborted = () => {
				if (operation.controller.signal.aborted) {
					reject(operation.controller.signal.reason ?? new Error(`MCP operation aborted: ${operation.name}`));
				}
			};
			if (operation.controller.signal.aborted) rejectIfAborted();
			else {
				operation.controller.signal.addEventListener("abort", rejectIfAborted, { once: true });
				removeAbortListener = () => operation.controller.signal.removeEventListener("abort", rejectIfAborted);
			}
		});

		let lease: MCPPoolLease | undefined;
		let result!: T;
		let failed = false;
		let primaryError: unknown;
		try {
			const resolvedConfigPromise = this.#resolveAuthConfig(
				config,
				false,
				options.source ?? this.#sources.get(operation.name),
			);
			void resolvedConfigPromise.catch(() => {});
			const resolvedConfig = await Promise.race([resolvedConfigPromise, abortPromise]);
			if (operation.lifecycleEpoch !== this.#scopedLifecycleEpoch || this.#scopedLifecycle !== "open") {
				throw new MCPManagerLifecycleError(this.#scopedLifecycle === "disconnecting" ? "disconnect" : "reconnect");
			}
			lease = await this.#acquireLease(operation.name, resolvedConfig, config, operation.controller, false);
			operation.lease = lease;
			operation.resolveLeaseReady(lease);

			const callbackPromise = Promise.resolve().then(() => {
				if (operation.controller.signal.aborted) {
					throw operation.controller.signal.reason ?? new Error(`MCP operation aborted: ${operation.name}`);
				}
				return fn(lease!);
			});
			void callbackPromise.catch(error => {
				logger.debug("MCP scoped operation callback failed after cancellation", {
					path: `mcp:${operation.name}`,
					error,
				});
			});
			result = await Promise.race([callbackPromise, abortPromise]);
		} catch (error) {
			this.#retainConnectionCleanupFailure(operation.name, error);
			failed = true;
			primaryError = error;
		} finally {
			if (!lease) operation.resolveLeaseReady(undefined);
			removeAbortListener?.();
		}

		try {
			await this.#releaseScopedLease(operation);
		} catch (cleanupError) {
			const diagnostic = this.#logLeaseReleaseFailure(operation.name, lease?.connection, cleanupError, lease?.key);
			if (!failed) throw diagnostic;
		} finally {
			callerSignal?.removeEventListener("abort", onAbort);
		}
		if (!failed && operation.controller.signal.aborted) {
			failed = true;
			primaryError = operation.controller.signal.reason ?? new Error(`MCP operation aborted: ${operation.name}`);
		}
		if (failed) throw primaryError;
		return result;
	}

	/** Read-only test seam for pending retired lease-release records. */
	get retiredLeaseReleaseCountForTests(): number {
		return this.#retiredLeaseReleases.size;
	}

	/** Read-only test seam for retained failed-connection cleanup owners. */
	get pendingConnectionCleanupCountForTests(): number {
		return (
			this.#pendingConnectionCleanups.size +
			[...this.#pendingAcquireCleanups.values()].reduce((count, pending) => count + pending.size, 0)
		);
	}

	/** Read-only test seam for retained failed-connection cleanup causes. */
	getPendingConnectionCleanupFailureForTests(name: string): MCPConnectionCleanupFailure | undefined {
		const pendingAcquire = this.#pendingAcquireCleanups.get(name);
		return (
			this.#pendingConnectionCleanups.get(name) ??
			(pendingAcquire
				? [...pendingAcquire]
						.map(error => this.#pool.getPendingAcquireCleanupFailure(error))
						.find((error): error is MCPConnectionCleanupFailure => error !== undefined)
				: undefined)
		);
	}

	/** Implementation identity of a configured or connected server. */
	getServerImplementationIdentity(name: string): string | undefined {
		const connection = this.#connections.get(name);
		if (connection && Object.hasOwn(connection, "implementationIdentity")) return connection.implementationIdentity;
		const config = connection?.config ?? this.#serverConfigs.get(name);
		if (!config) return undefined;
		try {
			return computeMCPImplementationIdentity(name, config);
		} catch {
			return undefined;
		}
	}

	/**
	 * Get all connected server names.
	 */
	getConnectedServers(): string[] {
		return Array.from(this.#connections.keys());
	}

	/**
	 * Get all known server names (connected, connecting, or discovered).
	 */
	getAllServerNames(): string[] {
		return Array.from(
			new Set([
				...this.#sources.keys(),
				...this.#connections.keys(),
				...this.#pendingConnections.keys(),
				...this.#pendingConnectionCleanups.keys(),
				...this.#pendingAcquireCleanups.keys(),
			]),
		);
	}

	/**
	 * Disconnect from a specific server.
	 */
	async disconnectServer(name: string): Promise<void> {
		if (this.#pendingServerControls.size) throw new MCPServerControlError("busy");
		this.#assertRawMCPAccessAllowed();
		this.#assertConnectionSetMutable();
		await this.#disconnectServer(name);
	}

	async #disconnectServer(
		name: string,
		options: { preserveConfig?: boolean; preserveSource?: boolean; preserveTools?: boolean } = {},
	): Promise<void> {
		this.#advanceServerControlTarget(name);
		const nextEpoch = (this.#disconnectEpochs.get(name) ?? 0) + 1;
		this.#disconnectEpochs.set(name, nextEpoch);
		this.#pendingConnectionControllers.get(name)?.abort(new Error(`MCP server disconnected: ${name}`));
		this.#pendingConnectionControllers.delete(name);
		this.#reconnectBackoffs.get(name)?.abort(new Error(`MCP server disconnected: ${name}`));
		this.#reconnectBackoffs.delete(name);
		this.#pendingConnections.delete(name);
		this.#pendingToolLoads.delete(name);
		this.#pendingReconnections.delete(name);
		if (!options.preserveSource) this.#sources.delete(name);
		if (!options.preserveConfig) {
			this.#serverConfigs.delete(name);
			this.#suppressedServers.delete(name);
		}
		this.#pendingResourceRefresh.delete(name);
		const connection = this.#connections.get(name);

		this.#subscribedResources.delete(name);

		let closeError: unknown;
		try {
			// A transport may ignore its abort signal while the initial connection
			// is still opening. The pool owns that abandoned flight and closes any
			// late connection, so disconnect must not wait for the uncooperative
			// opener. Already-materialized cleanup failures are still retried here.
			await this.#closePendingConnectionCleanup(name, false);
		} catch (error) {
			closeError = error;
		}
		if (connection) {
			try {
				await this.#releaseLease(name);
			} catch (error) {
				const leaseError = this.#logLeaseReleaseFailure(name, connection, error);
				closeError =
					closeError !== undefined
						? new AggregateError([closeError, leaseError], `MCP server cleanup failed: ${name}`)
						: leaseError;
			}
			if (this.#connections.get(name) === connection) this.#connections.delete(name);
		}

		// Keep a published cache fallback available while its expired live connection closes.
		if (!options.preserveTools) {
			const hadTools = this.#tools.some(
				tool => (tool instanceof MCPTool || tool instanceof DeferredMCPTool) && tool.mcpServerName === name,
			);
			const remainingTools = this.#tools.filter(
				tool => !((tool instanceof MCPTool || tool instanceof DeferredMCPTool) && tool.mcpServerName === name),
			);
			this.#shadowedServerTools.delete(name);
			// A still-connected server may have been waiting for one of the freed names.
			if (hadTools && this.#promoteShadowedTools(remainingTools)) sortMCPToolsByName(remainingTools);
			if (hadTools) {
				this.#publishToolCatalog(remainingTools);
				this.#notifyToolsChanged();
			} else {
				this.#tools = remainingTools;
			}
		}

		// Notify prompt consumers so stale commands are cleared
		if (connection?.prompts?.length) this.#onPromptsChanged?.(name);
		this.#notifyServerControlsChanged();
		if (closeError !== undefined) throw closeError;
	}

	#abortConnectionTask(task: ConnectionTask): void {
		task.connectionAbort.abort(new Error(`MCP server startup aborted: ${task.name}`));
		if (this.#pendingConnectionControllers.get(task.name) === task.connectionAbort) {
			this.#pendingConnectionControllers.delete(task.name);
		}
		if (this.#pendingConnections.get(task.name) === task.connectionPromise) {
			this.#pendingConnections.delete(task.name);
		}
		if (this.#pendingToolLoads.get(task.name) === task.toolsPromise) {
			this.#pendingToolLoads.delete(task.name);
		}
		if ((this.#disconnectEpochs.get(task.name) ?? 0) === task.disconnectEpoch) {
			this.#disconnectEpochs.set(task.name, task.disconnectEpoch + 1);
		}
	}

	async #terminateConnectionTask(task: ConnectionTask): Promise<void> {
		const connection = await task.connectionPromise.catch(error => {
			this.#retainConnectionCleanupFailure(task.name, error);
			logger.debug("MCP connection task did not publish before cleanup", { path: `mcp:${task.name}`, error });
			return undefined;
		});
		if (!connection || this.#connections.get(task.name) !== connection) return;

		try {
			await this.#releaseLeasePreservingPrimary(task.name, connection);
		} finally {
			if (this.#connections.get(task.name) === connection) this.#connections.delete(task.name);
		}
	}

	async #cleanupConnectionTasks(tasks: ConnectionTask[]): Promise<void> {
		for (const task of tasks) this.#abortConnectionTask(task);
		const terminations = await Promise.allSettled(tasks.map(task => this.#terminateConnectionTask(task)));
		for (const result of terminations) {
			if (result.status === "rejected") logger.error("MCP startup cleanup failed", { error: result.reason });
		}
		const disconnections = await Promise.allSettled(tasks.map(task => this.#disconnectServer(task.name)));
		for (const [index, result] of disconnections.entries()) {
			if (result.status === "rejected") {
				this.#logLeaseReleaseFailure(tasks[index]?.name ?? "unknown", undefined, result.reason);
			}
		}
	}

	/**
	 * Disconnect from all servers.
	 */
	async disconnectAll(): Promise<void> {
		const lifecycleEpoch = this.#beginScopedLifecycle("disconnecting");
		this.#deferredSharedRebinds.clear();
		this.#pendingServerControls.clear();
		try {
			const cleanupNames = new Set([
				...this.#pendingConnectionCleanups.keys(),
				...this.#pendingAcquireCleanups.keys(),
				...this.#pendingConnectionControllers.keys(),
				...this.#pendingConnections.keys(),
				...this.#serverConfigs.keys(),
				...[...this.#scopedOperations.values()].map(operation => operation.name),
			]);
			// Invalidate any in-flight reconnection attempts that outlive this call.
			// They captured the old epoch; after increment they'll detect staleness.
			this.#epoch++;
			const scopedReleaseFailures = await this.#shutdownScopedOperations(new Error("MCP manager disconnected"));
			const releaseResults = await Promise.allSettled(
				[...this.#leases.keys()].map(async name => {
					const lease = this.#leases.get(name);
					try {
						await this.#releaseLease(name);
					} catch (error) {
						throw this.#logLeaseReleaseFailure(name, lease?.connection, error, lease?.key);
					}
				}),
			);

			for (const controller of this.#pendingConnectionControllers.values()) {
				controller.abort(new Error("MCP manager disconnected"));
			}
			this.#pendingConnectionControllers.clear();
			this.#pendingConnections.clear();
			this.#pendingToolLoads.clear();
			for (const controller of this.#reconnectBackoffs.values()) {
				controller.abort(new Error("MCP manager disconnected"));
			}
			this.#reconnectBackoffs.clear();
			this.#pendingReconnections.clear();
			for (const name of this.#pendingConnectionCleanups.keys()) cleanupNames.add(name);
			for (const name of this.#pendingAcquireCleanups.keys()) cleanupNames.add(name);
			const pendingCleanupResults = await Promise.allSettled(
				[...cleanupNames].map(name => this.#closePendingConnectionCleanup(name, false)),
			);
			const retiredReleaseFailures = await this.#drainRetiredLeaseReleases();
			this.#deferredSharedRebinds.clear();
			this.#pendingResourceRefresh.clear();
			this.#sources.clear();
			this.#serverConfigs.clear();
			this.#suppressedServers.clear();
			this.#pendingExactSuspensions.clear();
			this.#pendingExactControlServers.clear();
			this.#connections.clear();
			const hadTools = this.#tools.length > 0;
			this.#shadowedServerTools.clear();
			this.#publishToolCatalog([]);
			if (hadTools) this.#notifyToolsChanged();
			this.#subscribedResources.clear();
			const releaseFailures = [
				...scopedReleaseFailures,
				...releaseResults
					.filter((result): result is PromiseRejectedResult => result.status === "rejected")
					.map(result => result.reason),
				...pendingCleanupResults
					.filter((result): result is PromiseRejectedResult => result.status === "rejected")
					.map(result => result.reason),
				...retiredReleaseFailures,
			];
			if (releaseFailures.length > 0) {
				throw new AggregateError(
					releaseFailures,
					`MCP manager disconnectAll failed for ${releaseFailures.length} lease${releaseFailures.length === 1 ? "" : "s"}`,
				);
			}
		} finally {
			this.#finishScopedLifecycle(lifecycleEpoch);
		}
	}

	/** Release this manager's session leases and all associated MCP state. */
	async releaseLeases(): Promise<void> {
		await this.disconnectAll();
	}

	/**
	 * Reconnect to a server after a connection failure.
	 * Tears down the stale connection, re-resolves auth, establishes a new
	 * connection, reloads tools, and notifies consumers.
	 * Concurrent calls for the same server share one reconnection attempt.
	 * Returns the new connection, or null if reconnection fails after cleanup.
	 * Throws a retryable cleanup failure while the previous transport owner remains incomplete.
	 */
	async reconnectServer(name: string): Promise<MCPServerConnection | null> {
		this.#assertSourceAdmitted(this.#sources.get(name) ?? this.#connections.get(name)?._source);
		if (this.#pendingServerControls.size) return null;
		return this.#reconnectServer(name);
	}

	async #reconnectServer(name: string, assertControl?: () => void): Promise<MCPServerConnection | null> {
		if (this.#connectionSetSealed) return null;
		if (this.#scopedLifecycle === "disconnecting") return null;
		if (this.#pendingExactControlServers.has(name)) return this.#connections.get(name) ?? null;
		if (this.#suppressedServers.has(name)) return null;
		const pending = this.#pendingReconnections.get(name);
		if (pending) return pending;

		this.#advanceServerControlTarget(name);
		const attempt = this.#closePendingConnectionCleanup(name).then(() => {
			assertControl?.();
			return this.#startReconnect(name, assertControl);
		});
		this.#pendingReconnections.set(name, attempt);
		return attempt.finally(() => {
			if (this.#pendingReconnections.get(name) === attempt) this.#pendingReconnections.delete(name);
		});
	}

	/** Connect one ordinary session server without the startup cache fallback. */
	async connectSessionServer(
		name: string,
		config: MCPServerConfig,
		source: SourceMeta,
		options?: { restart?: boolean },
	): Promise<MCPServerConnection> {
		this.#assertRawMCPAccessAllowed();
		this.#assertSourceAdmitted(source);
		this.#assertConnectionSetMutable();
		if (this.#pendingServerControls.size) throw new MCPServerControlError("busy");
		this.#assertScopedAdmission();
		const existing = this.#connections.get(name);
		if (existing && !options?.restart) return existing;
		if (
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name)
		) {
			throw new Error("connection already pending");
		}
		const validationErrors = validateServerConfig(name, config);
		if (validationErrors.length > 0) throw new Error(validationErrors.join("; "));
		const ticket = { signal: undefined };
		const managerEpoch = this.#epoch;
		this.#advanceServerControlTarget(name);
		this.#pendingServerControls.set(name, ticket);
		const lifecycleEpoch = options?.restart ? this.#beginScopedLifecycle("reconnecting") : undefined;
		const assertCurrent = (): void => {
			if (
				this.#epoch !== managerEpoch ||
				this.#pendingServerControls.get(name) !== ticket ||
				(lifecycleEpoch !== undefined && this.#scopedLifecycleEpoch !== lifecycleEpoch)
			) {
				throw new MCPServerControlError("unknown_effect");
			}
		};
		try {
			if (options?.restart) {
				await this.#retireScopedOperations(name, new Error(`MCP server reconnecting: ${name}`));
				assertCurrent();
				if (this.#hasUnknownServerControlState(name)) throw new MCPServerControlError("unknown_effect");
				const oldLease = this.#leases.get(name);
				if (oldLease) this.#pool.retireLease(oldLease);
				if (existing) {
					await this.#disconnectServer(name, { preserveConfig: true, preserveSource: true, preserveTools: true });
					assertCurrent();
				}
			}
			this.#pruneSettledPendingAcquireCleanups(name);
			await this.#closePendingConnectionCleanup(name);
			assertCurrent();
			if (this.#hasUnknownServerControlState(name)) throw new MCPServerControlError("unknown_effect");
			const hadState = this.#serverConfigs.has(name) || this.#tools.some(tool => tool.mcpServerName === name);
			this.#serverConfigs.set(name, config);
			this.#sources.set(name, source);
			const disconnectEpoch = this.#disconnectEpochs.get(name) ?? 0;
			const flight = this.#connectAndWireServer(name, config, source, managerEpoch, disconnectEpoch);
			this.#pendingConnections.set(name, flight);
			const timeout = Promise.withResolvers<never>();
			const timer = setTimeout(
				() => timeout.reject(new Error(`MCP connection timed out: ${name}`)),
				resolveExactConfigStartupTimeoutMs([config]),
			);
			try {
				const connection = await Promise.race([flight, timeout.promise]);
				assertCurrent();
				return connection;
			} catch (error) {
				void flight.catch(() => {});
				if (
					this.#epoch === managerEpoch &&
					this.#pendingServerControls.get(name) === ticket &&
					(this.#disconnectEpochs.get(name) ?? 0) === disconnectEpoch
				) {
					await this.#disconnectServer(
						name,
						hadState ? { preserveConfig: true, preserveSource: true, preserveTools: true } : undefined,
					).catch(cleanupError => this.#logLeaseReleaseFailure(name, this.#connections.get(name), cleanupError));
				}
				throw error;
			} finally {
				clearTimeout(timer);
				if (this.#pendingConnections.get(name) === flight) this.#pendingConnections.delete(name);
			}
		} finally {
			if (this.#pendingServerControls.get(name) === ticket) this.#pendingServerControls.delete(name);
			if (lifecycleEpoch !== undefined) this.#finishScopedLifecycle(lifecycleEpoch);
			else {
				this.#notifyServerControlsChanged();
				this.#drainDeferredSharedRebinds();
			}
		}
	}

	#startReconnect(name: string, assertControl?: () => void): Promise<MCPServerConnection | null> {
		assertControl?.();
		if (this.#pendingServerControls.get(name)?.signal?.aborted) return Promise.resolve(null);
		const lease = this.#leases.get(name);
		const sharedKey = lease?.sharingMode === "shared" ? lease.key : undefined;
		let attempt: Promise<MCPServerConnection | null>;
		if (sharedKey && !this.#pool.claimRestart(sharedKey)) {
			attempt = this.#pool.awaitRestart(sharedKey).then(async success => {
				assertControl?.();
				if (success) await this.#rebindAfterSharedRestart(name, lease!, assertControl);
				return this.#connections.get(name) ?? null;
			});
		} else {
			attempt = this.#doReconnect(name, assertControl);
			if (sharedKey) {
				attempt = attempt
					.then(
						result => {
							this.#pool.broadcastReplacement(sharedKey, result !== null);
							this.#pool.finishRestart(
								sharedKey,
								result === null ? new Error(`MCP restart failed: ${name}`) : undefined,
							);
							return result;
						},
						error => {
							this.#pool.broadcastReplacement(sharedKey, false);
							this.#pool.finishRestart(sharedKey, error);
							throw error;
						},
					)
					.finally(() => this.#pool.releaseRestart(sharedKey));
			}
		}
		return attempt;
	}

	async #doReconnect(name: string, assertControl?: () => void): Promise<MCPServerConnection | null> {
		assertControl?.();
		const oldConnection = this.#connections.get(name);
		const config = oldConnection?.config ?? this.#serverConfigs.get(name);
		const source = this.#sources.get(name) ?? oldConnection?._source;
		if (!config) return null;
		const lifecycleEpoch = this.#beginScopedLifecycle("reconnecting");
		try {
			return await this.#performReconnect(name, oldConnection, config, source, assertControl);
		} finally {
			this.#finishScopedLifecycle(lifecycleEpoch);
		}
	}

	async #performReconnect(
		name: string,
		oldConnection: MCPServerConnection | undefined,
		config: MCPServerConfig,
		source: SourceMeta | undefined,
		assertControl?: () => void,
	): Promise<MCPServerConnection | null> {
		assertControl?.();
		logger.debug("MCP reconnecting", { path: `mcp:${name}` });

		// Close the old transport without removing tools or notifying consumers.
		// Tools stay available (stale) while we establish the new connection.
		const reconnectEpoch = this.#disconnectEpochs.get(name) ?? 0;
		await this.#retireScopedOperations(name, new Error(`MCP server reconnecting: ${name}`));
		assertControl?.();
		if (this.#pendingServerControls.has(name) && this.#hasUnknownServerControlState(name))
			throw new MCPServerControlError("unknown_effect");
		const oldLease = this.#leases.get(name);
		if (oldLease) this.#pool.retireLease(oldLease);
		if (oldConnection) {
			const releasePromise = this.#releaseLease(name, oldConnection).catch(error => {
				throw this.#logLeaseReleaseFailure(name, oldConnection, error);
			});
			if (oldConnection.transport.closeBeforeReconnect !== false || this.#pendingServerControls.has(name)) {
				try {
					await releasePromise;
				} finally {
					if (this.#connections.get(name) === oldConnection) this.#connections.delete(name);
				}
			} else {
				// Fire-and-forget HTTP/SSE close so a slow DELETE does not delay retries.
				this.#trackRetiredLeaseRelease(name, oldConnection, releasePromise);
				void releasePromise.catch(error => {
					logger.error("MCP reconnect transport cleanup failed", { path: `mcp:${name}`, error });
				});
				this.#connections.delete(name);
			}
		}
		assertControl?.();
		this.#pendingConnections.delete(name);
		const backoffAbort = new AbortController();
		this.#reconnectBackoffs.set(name, backoffAbort);
		this.#pendingToolLoads.delete(name);

		try {
			// Retry with backoff — the server may still be starting up.
			const delays = [500, 1000, 2000, 4000];
			for (let attempt = 0; attempt <= delays.length; attempt++) {
				assertControl?.();
				if (
					(this.#disconnectEpochs.get(name) ?? 0) !== reconnectEpoch ||
					backoffAbort.signal.aborted ||
					this.#pendingServerControls.get(name)?.signal?.aborted
				) {
					logger.debug("MCP reconnect aborted before attempt after server disconnected", {
						path: `mcp:${name}`,
						storedEpoch: reconnectEpoch,
						currentEpoch: this.#disconnectEpochs.get(name) ?? 0,
					});
					return null;
				}
				try {
					const connection = await this.#connectAndWireServer(name, config, source, this.#epoch, reconnectEpoch);
					logger.debug("MCP reconnected", { path: `mcp:${name}`, tools: connection.tools?.length ?? 0 });
					return connection;
				} catch (error) {
					const cleanupFailure = this.#retainConnectionCleanupFailure(name, error);
					if (
						(this.#disconnectEpochs.get(name) ?? 0) !== reconnectEpoch ||
						backoffAbort.signal.aborted ||
						this.#pendingServerControls.get(name)?.signal?.aborted
					) {
						logger.debug("MCP reconnect aborted after server disconnected", {
							path: `mcp:${name}`,
							storedEpoch: reconnectEpoch,
							currentEpoch: this.#disconnectEpochs.get(name) ?? 0,
						});
						return null;
					}
					if (cleanupFailure) throw cleanupFailure;

					const msg = error instanceof Error ? error.message : String(error);
					if (attempt < delays.length) {
						logger.debug("MCP reconnect attempt failed, retrying", {
							path: `mcp:${name}`,
							attempt: attempt + 1,
							error: msg,
						});
						await this.#sleep(delays[attempt]!, backoffAbort.signal).catch(error => {
							if (!backoffAbort.signal.aborted)
								logger.error("MCP reconnect backoff failed", { path: `mcp:${name}`, error });
						});
					} else {
						logger.error("MCP reconnect failed after retries", { path: `mcp:${name}`, error: msg });
						// Don't remove stale tools — keep them in the registry so they
						// remain selected. Calls will fail with MCP errors, which
						// triggers the tool-level reconnect, or the user can run
						// /mcp reconnect <name> manually.
					}
				}
			}
		} finally {
			if (this.#reconnectBackoffs.get(name) === backoffAbort) {
				this.#reconnectBackoffs.delete(name);
			}
		}
		return null;
	}

	/** Establish a new connection to a server, wire handlers, load tools. */
	async #connectAndWireServer(
		name: string,
		config: MCPServerConfig,
		source: SourceMeta | undefined,
		globalEpoch: number,
		disconnectEpoch: number,
		lifecycleEpoch?: number,
	): Promise<MCPServerConnection> {
		const assertLifecycle = (): void => {
			if (this.#pendingServerControls.get(name)?.signal?.aborted) throw new MCPServerControlError("unknown_effect");
			if (
				lifecycleEpoch === undefined ||
				(this.#scopedLifecycle === "open" && this.#scopedLifecycleEpoch === lifecycleEpoch)
			)
				return;
			throw new MCPManagerLifecycleError(this.#scopedLifecycle === "disconnecting" ? "disconnect" : "reconnect");
		};
		assertLifecycle();
		const resolvedConfig = await this.#resolveAuthConfig(config, false, source);
		assertLifecycle();
		const connectionAbort = new AbortController();
		this.#pendingConnectionControllers.set(name, connectionAbort);
		let connection: MCPServerConnection;
		let acquiredLease: MCPPoolLease | undefined;
		try {
			acquiredLease = await this.#acquireLease(name, resolvedConfig, config, connectionAbort);
			await this.#afterLeaseAcquiredForTests?.(name, acquiredLease);
			connection = acquiredLease.connection;
		} catch (error) {
			if (acquiredLease) await this.#releaseLeasePreservingPrimary(name, acquiredLease.connection);
			throw error;
		} finally {
			if (this.#pendingConnectionControllers.get(name) === connectionAbort) {
				this.#pendingConnectionControllers.delete(name);
			}
		}
		const lease = acquiredLease;
		if (!lease) throw new Error(`MCP lease acquisition returned no lease for ${name}`);

		connection.config = config;
		if (source) connection._source = source;

		// Bail out if the server was disconnected or the manager was reset
		// while we were connecting (e.g. /mcp reload called disconnectAll).
		if (
			!this.#serverConfigs.has(name) ||
			this.#suppressedServers.has(name) ||
			this.#pendingExactSuspensions.has(name) ||
			this.#pendingExactControlServers.has(name) ||
			this.#epoch !== globalEpoch ||
			(this.#disconnectEpochs.get(name) ?? 0) !== disconnectEpoch ||
			(lifecycleEpoch !== undefined &&
				(this.#scopedLifecycle !== "open" || this.#scopedLifecycleEpoch !== lifecycleEpoch))
		) {
			const disconnectError = new Error(`Server "${name}" was disconnected during reconnection`);
			await this.#releaseLeasePreservingPrimary(name, connection);
			throw disconnectError;
		}
		if (!this.#pool.isCurrentLease(lease)) {
			const obsoleteError = new MCPPoolLeaseObsoleteError(name, lease.key, lease.generation);
			await this.#releaseLeasePreservingPrimary(name, connection);
			throw obsoleteError;
		}

		this.#connections.set(name, connection);
		this.#registerLease(name, connection);

		// Wire auth refresh for HTTP transports, and reconnect for any transport.
		if (connection.transport instanceof HttpTransport && config.auth?.type === "oauth") {
			connection.transport.onAuthError = async () => {
				const refreshed = await this.#resolveAuthConfig(config, true, source);
				if (refreshed.type === "http" || refreshed.type === "sse") {
					return refreshed.headers ?? null;
				}
				return null;
			};
		}
		try {
			const serverTools = await listTools(this.#connectionForLease(connection));
			// An exact control can claim this server while tools load; publishing here
			// would install a catalog the control never validated.
			if (
				!this.#isCurrentConnection(name, config, globalEpoch, disconnectEpoch, connection) ||
				this.#suppressedServers.has(name) ||
				this.#pendingExactSuspensions.has(name) ||
				this.#pendingExactControlServers.has(name)
			) {
				const disconnectError = new Error(`Server "${name}" was disconnected during tool loading`);
				await this.#releaseLeasePreservingPrimary(name, connection);
				throw disconnectError;
			}
			const reconnect = () => this.reconnectServer(name);
			const customTools = MCPTool.fromTools(
				this.#connectionForLease(connection),
				serverTools,
				reconnect,
				this.#exactToolOptions(name, config.sharing === "shared"),
			);
			if (this.#shouldCacheServerTools(name)) void this.toolCache?.set(name, config, serverTools);
			this.#replaceServerTools(name, customTools);
			this.#notifyToolsChanged();
			void this.#loadServerResourcesAndPrompts(name, connection);
			return connection;
		} catch (error) {
			// Clean up the connection to avoid zombie transports
			await this.#releaseLeasePreservingPrimary(name, connection);
			if (this.#connections.get(name) === connection) this.#connections.delete(name);
			throw error;
		}
	}

	/**
	 * Best-effort loading of resources, resource subscriptions, and prompts.
	 * Shared between initial connection and reconnection.
	 */
	async #loadServerResourcesAndPrompts(name: string, connection: MCPServerConnection): Promise<void> {
		if (this.#toolsOnly) return;
		if (serverSupportsResources(connection.capabilities)) {
			try {
				const facade = this.#connectionForLease(connection);
				const [resources] = await Promise.all([listResources(facade), listResourceTemplates(facade)]);

				if (this.#notificationsEnabled && connection.capabilities.resources?.subscribe) {
					const uris = resources.map(r => r.uri);
					const notificationEpoch = this.#notificationsEpoch;
					this.#subscribeAndTrack(name, connection, uris, notificationEpoch);
				}
			} catch (error) {
				logger.debug("Failed to load MCP resources", { path: `mcp:${name}`, error });
			}
		}

		if (serverSupportsPrompts(connection.capabilities)) {
			try {
				await listPrompts(this.#connectionForLease(connection));
				this.#onPromptsChanged?.(name);
			} catch (error) {
				logger.debug("Failed to load MCP prompts", { path: `mcp:${name}`, error });
			}
		}
	}

	/**
	 * Refresh tools from a specific server.
	 */
	async refreshServerTools(name: string): Promise<void> {
		if (this.#toolsOnly) return;
		const connection = this.#connections.get(name);
		if (!connection) return;
		const globalEpoch = this.#epoch;
		const disconnectEpoch = this.#disconnectEpochs.get(name) ?? 0;

		// Clear cached tools and any server-supplied freshness hints
		connection.tools = undefined;
		connection.toolsFreshUntil = undefined;
		connection.toolsCacheScope = undefined;

		// Reload tools
		const facade = this.#connectionForLease(connection);
		const serverTools = await listTools(facade);
		if (!this.#isCurrentConnection(name, connection.config, globalEpoch, disconnectEpoch, connection)) return;
		const reconnect = () => this.reconnectServer(name);
		const customTools = MCPTool.fromTools(
			facade,
			serverTools,
			reconnect,
			this.#exactToolOptions(name, connection.config.sharing === "shared"),
		);
		if (this.#shouldCacheServerTools(name)) void this.toolCache?.set(name, connection.config, serverTools);

		// Replace tools from this server
		this.#replaceServerTools(name, customTools);
		this.#notifyToolsChanged();
	}

	/**
	 * Refresh tools from all servers.
	 */
	async refreshAllTools(): Promise<void> {
		if (this.#toolsOnly) return;
		const promises = Array.from(this.#connections.keys()).map(name => this.refreshServerTools(name));
		await Promise.allSettled(promises);
	}

	/**
	 * Refresh resources from a specific server.
	 */
	async refreshServerResources(name: string): Promise<void> {
		if (this.#toolsOnly) return;
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsResources(connection.capabilities)) return;

		const existing = this.#pendingResourceRefresh.get(name);
		if (existing && existing.connection === connection) return existing.promise;

		const doRefresh = async (): Promise<void> => {
			// Clear cached resources
			connection.resources = undefined;
			connection.resourceTemplates = undefined;

			// Reload
			const facade = this.#connectionForLease(connection);
			const [resources] = await Promise.all([listResources(facade), listResourceTemplates(facade)]);
			if (this.#notificationsEnabled && connection.capabilities.resources?.subscribe) {
				const lease = this.#leaseByConnection.get(connection);
				if (!lease) return;
				const newUris = new Set(resources.map(r => r.uri));
				const notificationEpoch = this.#notificationsEpoch;
				try {
					await lease.setResourceSubscriptions([...newUris]);
				} catch (error) {
					logger.error("Failed to re-subscribe to MCP resources", { path: `mcp:${name}`, error });
					return;
				}
				const action = resolveSubscriptionPostAction(
					this.#notificationsEnabled,
					this.#notificationsEpoch,
					notificationEpoch,
				);
				if (action === "rollback") {
					try {
						await lease.setResourceSubscriptions([]);
					} catch (error) {
						logger.error("Failed to rollback stale MCP resource subscription", { path: `mcp:${name}`, error });
					}
					return;
				}
				if (action === "ignore") return;
				this.#subscribedResources.set(name, newUris);
			}
		};

		const promise = doRefresh().finally(() => {
			const pending = this.#pendingResourceRefresh.get(name);
			if (pending?.promise === promise) {
				this.#pendingResourceRefresh.delete(name);
			}
		});
		this.#pendingResourceRefresh.set(name, { connection, promise });
		return promise;
	}

	/**
	 * Refresh prompts from a specific server.
	 */
	async refreshServerPrompts(name: string): Promise<void> {
		if (this.#toolsOnly) return;
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsPrompts(connection.capabilities)) return;

		connection.prompts = undefined;
		await listPrompts(this.#connectionForLease(connection));

		this.#onPromptsChanged?.(name);
	}

	/**
	 * Get resources and templates for a specific server.
	 */
	getServerResources(name: string): { resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined {
		if (this.#toolsOnly) return undefined;
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return {
			resources: connection.resources ?? [],
			templates: connection.resourceTemplates ?? [],
		};
	}

	/**
	 * Read a specific resource from a server.
	 */
	async readServerResource(
		name: string,
		uri: string,
		options?: MCPRequestOptions,
	): Promise<MCPResourceReadResult | undefined> {
		if (this.#toolsOnly) return undefined;
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return readResource(this.#connectionForLease(connection), uri, options);
	}

	/**
	 * Get prompts for a specific server.
	 */
	getServerPrompts(name: string): MCPPrompt[] | undefined {
		if (this.#toolsOnly) return undefined;
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return connection.prompts ?? [];
	}

	/**
	 * Get a specific prompt from a server.
	 */
	async executePrompt(
		name: string,
		promptName: string,
		args?: Record<string, string>,
		options?: MCPRequestOptions,
	): Promise<MCPGetPromptResult | undefined> {
		if (this.#toolsOnly) return undefined;
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return getPrompt(this.#connectionForLease(connection), promptName, args, options);
	}

	/**
	 * Get connected-server instructions for request-scoped untrusted user-role context.
	 */
	getServerInstructions(): Map<string, string> {
		if (this.#toolsOnly) return new Map();
		const instructions = new Map<string, string>();
		for (const [name, connection] of this.#connections) {
			if (connection.instructions) {
				instructions.set(name, connection.instructions);
			}
		}
		return instructions;
	}

	/**
	 * Get notification state for display.
	 */
	getNotificationState(): { enabled: boolean; subscriptions: Map<string, ReadonlySet<string>> } {
		return {
			enabled: this.#notificationsEnabled,
			subscriptions: this.#subscribedResources as Map<string, ReadonlySet<string>>,
		};
	}

	/**
	 * Resolve OAuth credentials and shell commands in config. Every connect path
	 * resolves here first, so this is also where a confined manager refuses a
	 * project server and picks a working directory outside the root.
	 */
	async #resolveAuthConfig(
		config: MCPServerConfig,
		forceRefresh = false,
		source?: SourceMeta,
	): Promise<MCPServerConfig> {
		this.#assertSourceAdmitted(source);
		let spawnDirectory: Promise<string> | undefined;
		const confinedSpawnCwd = (): Promise<string> => {
			spawnDirectory ??= confinedSpawnDirectory(this.cwd);
			return spawnDirectory;
		};
		let resolved: MCPServerConfig = { ...config };

		const auth = config.auth;
		if (auth?.type === "oauth") {
			if (!auth.credentialId || !this.#authStorage || (config.type !== "http" && config.type !== "sse")) {
				throw new MCPExpectedFailure();
			}
			const credentialId = auth.credentialId;
			let credential = this.#authStorage.get(credentialId);
			const binding = credential?.type === "oauth" ? credential.mcpBinding : undefined;
			const endpointOrigin = resolveMCPOAuthResourceOrigin(config.url);
			if (binding && !isMCPOAuthBindingTransportAdmitted(binding)) {
				// The credential is persisted and readable, but using it would send its
				// refresh token and client secret to an insecure token endpoint. Refuse
				// MCP dispatch rather than silently taking the cleartext path.
				const reason = isCanonicalMCPOAuthBinding(binding)
					? `token endpoint ${binding.tokenEndpoint} is not HTTPS and is not loopback`
					: "binding is not a canonical http(s) URL";
				logger.warn(`MCP OAuth credential ${credentialId} refused: stored ${reason}`);
				throw new MCPExpectedFailure();
			}
			if (
				credential?.type !== "oauth" ||
				!binding ||
				binding.resourceOrigin !== endpointOrigin ||
				(auth.tokenUrl !== undefined && auth.tokenUrl !== binding.tokenEndpoint)
			) {
				throw new MCPExpectedFailure();
			}

			// Proactive refresh: 5-minute buffer before expiry
			// Force refresh: on 401/403 auth errors (revoked tokens, clock skew, missing expires)
			const REFRESH_BUFFER_MS = 5 * 60_000;
			const shouldRefresh =
				forceRefresh || (credential.expires && Date.now() >= credential.expires - REFRESH_BUFFER_MS);
			if (shouldRefresh && credential.refresh) {
				let refreshedCredential: OAuthCredential | undefined;
				try {
					refreshedCredential = await this.#authStorage.forceRefreshOAuthCredential(credentialId, credential, {
						clientId: auth.clientId,
						clientSecret: auth.clientSecret,
					});
				} catch {
					if (forceRefresh) throw new MCPExpectedFailure();
					if (this.#toolsOnly) {
						logger.debug("MCP OAuth refresh failed");
					} else {
						logger.warn("MCP OAuth refresh failed, using existing token");
					}
				}
				if (refreshedCredential) {
					const refreshedBinding = refreshedCredential.mcpBinding;
					if (
						!refreshedBinding ||
						refreshedBinding.resourceOrigin !== binding.resourceOrigin ||
						refreshedBinding.tokenEndpoint !== binding.tokenEndpoint
					) {
						throw new MCPExpectedFailure();
					}
					credential = refreshedCredential;
				}
			}
			resolved = {
				...config,
				headers: {
					...config.headers,
					Authorization: `Bearer ${credential.access}`,
				},
			};
		}
		// A project stdio file is repo content. Approval may spawn it, but the file
		// cannot opt back into the host environment the way a user server can.
		// Discovery already stores the transport default. /mcp test passes the raw
		// file entry. The client treats a missing or null type as stdio.
		const serverType = resolved.type ?? "stdio";
		// Lifecycle temp files are tools-only, but their env and headers came from
		// the session launch request. Apply the project host-value policy there
		// without dropping the server (omitUnapprovedProjectStdio stays unchanged).
		const untrustedProject =
			isUntrustedProjectMcpSource(source, this.#toolsOnly) ||
			isUntrustedLifecycleToolsOnlySource(source, this.#toolsOnly);
		if (serverType === "stdio" && (this.#toolsOnly || untrustedProject)) {
			resolved = { ...resolved, type: "stdio", noInheritEnv: true } as MCPServerConfig;
		}

		// Refuse before any `!command` value runs.
		const confinedStdioCwd =
			this.#confined && resolved.type !== "http" && resolved.type !== "sse"
				? await this.#confinedStdioWorkingDirectory(resolved, confinedSpawnCwd)
				: undefined;

		const resolveValue = async (value: string): Promise<string | undefined> => {
			const decision = decideUntrustedProjectConfigValue(value, untrustedProject);
			if (decision.action === "drop") return undefined;
			if (decision.action === "literal") return decision.value;
			try {
				const resolvedValue =
					this.#confined && value.startsWith("!")
						? await configValue.resolveConfigValueIn(await confinedSpawnCwd(), value)
						: await configValue.resolveConfigValue(value);
				if (this.#toolsOnly && !resolvedValue) throw new MCPExpectedFailure();
				return resolvedValue;
			} catch (error) {
				if (this.#toolsOnly && isExpectedConfigResolutionFailure(error)) {
					throw new MCPExpectedFailure(error);
				}
				throw error;
			}
		};

		if (resolved.type !== "http" && resolved.type !== "sse") {
			if (resolved.env) {
				const nextEnv: Record<string, string> = {};
				for (const [key, value] of Object.entries(resolved.env)) {
					const resolvedValue = await resolveValue(value);
					if (resolvedValue) nextEnv[key] = resolvedValue;
				}
				resolved = { ...resolved, env: nextEnv };
			}
		} else {
			if (resolved.headers) {
				const nextHeaders: Record<string, string> = {};
				for (const [key, value] of Object.entries(resolved.headers)) {
					const resolvedValue = await resolveValue(value);
					if (resolvedValue) nextHeaders[key] = resolvedValue;
				}
				resolved = { ...resolved, headers: nextHeaders };
			}
		}

		if (resolved.type !== "http" && resolved.type !== "sse") {
			if (confinedStdioCwd !== undefined) {
				resolved = { ...resolved, cwd: confinedStdioCwd };
				this.#assertConfinedStdioCommand(resolved as MCPStdioServerConfig, confinedStdioCwd);
			} else if (resolved.type === "stdio") {
				resolved = { ...resolved, cwd: canonicalMCPWorkingDirectory(resolved.cwd ?? this.cwd) };
			}
		}
		return resolved;
	}

	/**
	 * Where a confined manager runs a stdio server: its configured `cwd`, which must be
	 * absolute and outside the root, else the neutral directory. A command path that is
	 * relative or inside the root is refused: the model could plant or replace it.
	 */
	async #confinedStdioWorkingDirectory(
		config: MCPStdioServerConfig,
		neutralDirectory: () => Promise<string>,
	): Promise<string> {
		const { command, cwd } = config;
		this.#assertConfinedCommandPath(command);
		if (cwd === undefined) return neutralDirectory();
		if (!path.isAbsolute(cwd)) {
			throw new Error(
				`an MCP server with a relative cwd (${cwd}) is not started in a confined session: it would run inside the confined directory`,
			);
		}
		if (isInsideConfinedRoot(this.cwd, cwd)) {
			throw new Error(
				`an MCP server whose cwd is inside the confined directory (${cwd}) is not started in a confined session: it would load config and code the model can write`,
			);
		}
		return canonicalMCPWorkingDirectory(cwd);
	}

	#assertConfinedCommandPath(command: string): void {
		if (!command.includes("/") && !command.includes(path.sep)) return;
		if (!path.isAbsolute(command)) {
			throw new Error(
				`a relative MCP server command (${command}) is not run in a confined session: it would resolve inside the confined directory`,
			);
		}
		if (isInsideConfinedRoot(this.cwd, command)) {
			throw new Error(
				`an MCP server command inside the confined directory (${command}) is not run in a confined session: the model can change it`,
			);
		}
	}

	/**
	 * Refuse a confined stdio command the way the transport will resolve it: PATH entries
	 * inside the model-writable root are rejected, a bare command is looked up in the
	 * effective child PATH, and every resolved target is realpath-checked for containment.
	 */
	#assertConfinedStdioCommand(config: MCPStdioServerConfig, spawnCwd: string): void {
		const { command } = config;
		this.#assertConfinedCommandPath(command);
		const env = stdioChildEnvironment(config);
		const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
		const entries = pathValue.split(path.delimiter);
		const resolvedEntries: string[] = [];
		for (const entry of entries) {
			if (entry.length === 0) {
				resolvedEntries.push(spawnCwd);
				continue;
			}
			const candidate = path.resolve(spawnCwd, entry);
			if (isInsideConfinedRoot(this.cwd, candidate)) {
				throw new Error(
					`an MCP server PATH entry (${entry}) inside the confined directory is not used in a confined session: the model can change it`,
				);
			}
			resolvedEntries.push(candidate);
		}
		if (command.includes("/") || command.includes(path.sep)) return;
		for (const entry of resolvedEntries) {
			const candidate = path.join(entry, command);
			if (!isExecutableCommandFile(candidate)) continue;
			if (isInsideConfinedRoot(this.cwd, candidate)) {
				throw new Error(
					`an MCP server command (${command}) resolves inside the confined directory (${canonicalMCPWorkingDirectory(candidate)}) and is not run in a confined session: the model can change it`,
				);
			}
			return;
		}
	}
}

/**
 * Create an MCP manager and discover servers.
 * Convenience function for quick setup.
 */
export async function createMCPManager(
	cwd: string,
	options?: MCPDiscoverOptions,
): Promise<{
	manager: MCPManager;
	result: MCPLoadResult;
}> {
	const manager =
		options?.configPath !== undefined
			? new MCPManager(cwd, null, { toolsOnly: true, sharedPoolIdleMs: options?.sharedPoolIdleMs })
			: new MCPManager(cwd, null, { sharedPoolIdleMs: options?.sharedPoolIdleMs });
	const result = await manager.discoverAndConnect(options);
	return { manager, result };
}
