/**
 * Public types for the `gjc daemon` control plane.
 *
 * Deliberately compact: a small result/status surface plus a built-in
 * controller contract. There is exactly one daemon kind today (`telegram`);
 * a richer registry is intentionally deferred until a second kind exists.
 */

export type DaemonKind = "telegram" | "discord" | "slack";

/** `reload` remains the controller result verb; `restart` is the CLI canonical action. */
export type DaemonAction = "list" | "status" | "stop" | "restart" | "reload";

export type DaemonHealth = "not_configured" | "stopped" | "running" | "stale" | "stopping" | "error";

export interface DaemonRuntimeInfo {
	/** `source` when respawn goes through bun/node + the entry script; `compiled` for a single-file binary. */
	mode: "source" | "compiled";
	execPath: string;
	/** True only in source/dev mode, where a respawn loads amended TypeScript directly. */
	reloadPicksUpSourceEdits: boolean;
	/** Present when the runtime mode constrains what reload can achieve (e.g. compiled binary). */
	warning?: string;
}

export interface DaemonStatus {
	kind: DaemonKind;
	configured: boolean;
	health: DaemonHealth;
	pid?: number;
	ownerId?: string;
	startedAt?: number;
	heartbeatAt?: number;
	roots?: string[];
	rootCount?: number;
	runtime: DaemonRuntimeInfo;
	detail?: string;
}

export interface DaemonOperationOptions {
	/** How long to wait for cooperative release before escalating. */
	gracefulTimeoutMs?: number;
	/** How long to wait for the old pid to die after SIGKILL. */
	killTimeoutMs?: number;
	/** Allow hard-kill escalation / acting on a still-live owner. */
	force?: boolean;
	/** For reload: spawn a fresh owner even when none is currently running. */
	spawnIfStopped?: boolean;
	/**
	 * A post-update recovery has already force-stopped every selected daemon.
	 * When global delivery is disabled, acknowledge its canonical restart stage
	 * without spawning a transport that would resume delivery.
	 */
	allowDisabledNoop?: boolean;
}

export interface DaemonRecovery {
	/** Machine-readable recovery category for automation branching. */
	reason: "ownership_mismatch";
	/** One-line human summary of why the operation could not proceed. */
	summary: string;
	/** Ordered, copy-pasteable remediation steps. */
	steps: string[];
}

export interface DaemonOperationResult {
	kind: DaemonKind;
	action: Exclude<DaemonAction, "list">;
	ok: boolean;
	before?: DaemonStatus;
	after?: DaemonStatus;
	warnings: string[];
	message: string;
	/**
	 * Present on stop results. `true` only when this operation retired a live
	 * persisted daemon owner; `false` when no live owner needed stopping.
	 * Structured because a configless status hides owner identity behind
	 * `not_configured`, so before/after status alone cannot prove a stop.
	 */
	stoppedOwner?: boolean;
	/** Present when the operation was refused with an actionable recovery path (e.g. ownership mismatch). */
	recovery?: DaemonRecovery;
}

export interface BuiltInDaemonController {
	readonly kind: DaemonKind;
	status(): Promise<DaemonStatus>;
	stop(opts?: DaemonOperationOptions): Promise<DaemonOperationResult>;
	reload(opts?: DaemonOperationOptions): Promise<DaemonOperationResult>;
}
