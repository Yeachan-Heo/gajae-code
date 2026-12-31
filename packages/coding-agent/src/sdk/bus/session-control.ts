import { logger } from "@gajae-code/utils";
import { setSessionOutboundRedact } from "../host/events";
import {
	type GenericNotificationSessionSource,
	getCurrentTelegramActivationMarker,
	isProviderEffectivelyEnabled,
	type NotificationConfig,
	type NotificationProvider,
	resolveGenericNotificationSessionEligibility,
	resolveGenericNotificationStreamPolicy,
} from "./config";

/** Minimal session-manager surface shared by extension, TUI, and headless hosts. */
export interface NotificationSessionContext {
	sessionManager: {
		getCwd(): string;
		getSessionId(): string;
		getSessionFile?(): string | null | undefined;
	};
}

/** A snapshot of the current session, resolved from the session manager per operation. */
export interface BoundNotificationSession<Context extends NotificationSessionContext = NotificationSessionContext> {
	readonly context: Context;
	readonly cwd: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	unbind(): void;
}

// A copied transcript retains the header ID. Only consent uses the file as
// well; lifecycle ownership and operation serialization still share the ID.
function consentKey(binding: BoundNotificationSession): string {
	return JSON.stringify([binding.sessionId, binding.sessionFile]);
}

function isCurrentTranscript(binding: BoundNotificationSession): boolean {
	const manager = binding.context.sessionManager;
	return (
		manager.getSessionId() === binding.sessionId && (manager.getSessionFile?.() ?? undefined) === binding.sessionFile
	);
}

export type NotificationEndpointStartResult = "started" | "already" | "disabled" | "failed";
/**
 * Outcome of the Telegram daemon preflight.
 *
 * `pending` means ownership acquisition is in flight and was deliberately NOT
 * awaited: chat daemons are optional notification adapters, never session
 * authority, so reconciliation on an awaited session-lifecycle path must never
 * block on one. A pending preflight neither stops the runtime nor marks it
 * blocked — the runtime starts, adapters stay withheld while the owner state is
 * not ready, and the ensure's settle callback re-reconciles.
 */
export type TelegramDaemonPreflightResult = "ready" | "pending" | "blocked_identity" | "failed";

/** Selects provider credentials to withhold during a configuration transition. */
export interface ProviderReplyCredentialSyncOptions {
	exclude?: NotificationProvider;
}

/**
 * The endpoint implementation is deliberately injected. The controller owns
 * policy and session-local state while the extension continues to own its
 * concrete NotificationServer resources.
 */
export interface NotificationSessionRuntime<Context extends NotificationSessionContext = NotificationSessionContext> {
	isRunning(binding: BoundNotificationSession<Context>): boolean;
	start(binding: BoundNotificationSession<Context>): Promise<NotificationEndpointStartResult>;
	stop(binding: BoundNotificationSession<Context>): Promise<boolean>;
	/**
	 * Provider-neutral ownership re-proof, called for ANY effective chat
	 * provider before the Telegram-specific preflight.
	 *
	 * A credential, destination, or actor-authorization change invalidates the
	 * ownership proof that authorized this runtime's adapters. The runtime must
	 * withhold its LOCAL adapters until the new identity is proved. It does NOT
	 * revoke an already-attached external chat daemon's SessionRouter
	 * attachment, so such a daemon can still observe host events and reach the
	 * host's inbound/control paths during the window; closing that requires an
	 * authenticated chat-attachment authority boundary at the Router layer.
	 * Implementations must not await the daemon ensure itself.
	 */
	reproveOwnership?(binding: BoundNotificationSession<Context>): Promise<void>;
	/**
	 * Proves the complete Telegram owner identity before a generic endpoint can
	 * emit a frame. `blocked_identity` is fail-closed and starts nothing.
	 */
	ensureTelegramDaemon?(binding: BoundNotificationSession<Context>): Promise<TelegramDaemonPreflightResult>;
	/** Rotates a running/default endpoint into Telegram-isolated chat scope. */
	isolateTelegram?(binding: BoundNotificationSession<Context>): Promise<NotificationEndpointStartResult>;
	/** Refresh mutable delivery policy from the same configuration snapshot used for reconciliation. */
	refreshPolicy?(binding: BoundNotificationSession<Context>, policy: NotificationRuntimePolicy): void;
	/**
	 * Update the native server's accepted provider reply credentials from the
	 * authoritative configuration, revoking provenance for removed credentials.
	 */
	syncProviderReplyCredentials?(
		binding: BoundNotificationSession<Context>,
		cfg: NotificationConfig,
		options?: ProviderReplyCredentialSyncOptions,
	): void;
	/** Enables delivery only after the controller has committed a stable policy. */
	activate?(binding: BoundNotificationSession<Context>): void;
	setDaemonConsent?(binding: BoundNotificationSession<Context>, consent: boolean): Promise<void>;
	/**
	 * Fail-closed opt-out hook used when consent persistence rejects: revoke or
	 * gate any already-attached daemon router independently of the stale
	 * persisted consent row.
	 */
	revokeDaemonConsent?(binding: BoundNotificationSession<Context>): Promise<void> | void;
	/**
	 * Synchronously fence host notification-router delivery at a same-ID
	 * transcript-file transition, before any wait or queued reconciliation.
	 * The fence stays active until the new transcript's consent is persisted and
	 * validated.
	 */
	fenceTranscriptDelivery?(binding: BoundNotificationSession<Context>): void;
}

export interface NotificationSessionStatus {
	eligible: boolean;
	locallyEnabled: boolean;
	genericSessionEnabled: boolean;
	genericEligibilitySource: GenericNotificationSessionSource;
	running: boolean;
}

export interface NotificationSessionReconcileResult {
	outcome: NotificationEndpointStartResult | "stopped";
	status: NotificationSessionStatus;
}

export interface NotificationRuntimePolicy {
	redact: boolean;
	verbosity: NotificationConfig["verbosity"];
	/** Generic live-frame delivery policy; never proof of provider effectiveness. */
	stream: boolean;
	mode: "provisional" | "committed";
}

export interface NotificationSessionControllerOptions {
	/** Gate A result, resolved once by the SDK from the canonical host predicate. */
	eligible: boolean;
	/** Reads the global-only, schema-default-resolved notification configuration. */
	getConfig(): NotificationConfig;
	/** Kept as a reference so test and embedding hosts can supply their own environment. */
	env?: NodeJS.ProcessEnv;
	/** This process was launched by a marked GJC child spawn site. */
	spawnedByGjc?: boolean;
}

/**
 * Shared owner of notification session policy.
 *
 * Gate A is captured at creation. Gate B is evaluated through the typed generic
 * session policy. Provider effectiveness remains separate; Telegram owner proof
 * runs only when Telegram is effective and has no inactive marker.
 */
const MAX_RECONCILE_ATTEMPTS = 3;

export class NotificationSessionController {
	readonly #eligible: boolean;
	readonly #getConfig: () => NotificationConfig;
	readonly #env: NodeJS.ProcessEnv;
	readonly #spawnedByGjc: boolean;
	readonly #disabledSessions = new Set<string>();
	/** Explicit per-session opt-in overrides only the generic GJC_NOTIFICATIONS=0 auto-admission suppression. */
	readonly #manualOptInSessions = new Set<string>();
	/** Sessions held inactive after a post-commit foreign daemon identity race. */
	readonly #blockedRuntimeSessions = new Set<string>();
	/** Sessions closed during host shutdown; no queued operation may restart them. */
	readonly #shuttingDownSessions = new Set<string>();
	/** Serializes endpoint mutations for each bound session snapshot. */
	readonly #sessionOperations = new Map<string, Promise<void>>();
	#runtime: NotificationSessionRuntime<NotificationSessionContext> | undefined;

	constructor(options: NotificationSessionControllerOptions) {
		this.#eligible = options.eligible;
		this.#getConfig = options.getConfig;
		this.#env = options.env ?? process.env;
		this.#spawnedByGjc = options.spawnedByGjc ?? false;
	}

	/** Attach the concrete generic endpoint implementation used by this host. */
	attachRuntime<Context extends NotificationSessionContext>(runtime: NotificationSessionRuntime<Context>): () => void {
		const attached = runtime as unknown as NotificationSessionRuntime<NotificationSessionContext>;
		this.#runtime = attached;
		return () => {
			if (this.#runtime === attached) this.#runtime = undefined;
		};
	}

	/**
	 * Bind a fresh session snapshot. Callers should not cache it: cwd and session
	 * id may change on `/new`, fork, or resume.
	 */
	bind<Context extends NotificationSessionContext>(context: Context): BoundNotificationSession<Context> {
		let bound = true;
		const getCwd = context.sessionManager.getCwd;
		const cwd =
			typeof getCwd === "function" ? getCwd.call(context.sessionManager) : (context as { cwd?: unknown }).cwd;
		if (typeof cwd !== "string" || cwd.length === 0) {
			throw new Error("Notification session context does not expose a cwd.");
		}
		return {
			cwd,
			sessionId: context.sessionManager.getSessionId(),
			sessionFile: context.sessionManager.getSessionFile?.() ?? undefined,
			unbind: () => {
				bound = false;
			},
			get context() {
				if (!bound) throw new Error("Notification session binding has been released.");
				return context;
			},
		};
	}

	/** Carry safety restrictions across a rekey, but keep explicit opt-in with the consenting transcript. */
	rekeySession(previousSessionId: string, nextSessionId: string): void {
		if (previousSessionId === nextSessionId) return;
		if (this.#disabledSessions.delete(previousSessionId)) this.#disabledSessions.add(nextSessionId);
		if (this.#blockedRuntimeSessions.delete(previousSessionId)) this.#blockedRuntimeSessions.add(nextSessionId);
		if (this.#shuttingDownSessions.delete(previousSessionId)) this.#shuttingDownSessions.add(nextSessionId);

		// Operations are bound to the identity captured when they were queued. Moving
		// a predecessor operation to the successor makes successor startup wait for
		// predecessor teardown, while that teardown can itself await successor
		// authority: a session-switch deadlock. Leave new-session operations owned by
		// their new key and let the predecessor operation settle independently.
		this.#sessionOperations.delete(previousSessionId);
	}

	query<Context extends NotificationSessionContext>(context: Context): NotificationSessionStatus {
		const binding = this.bind(context);
		try {
			return this.#query(binding);
		} finally {
			binding.unbind();
		}
	}

	/** Synchronously fence host notification-router delivery at a transcript transition. */
	fenceTranscriptDelivery<Context extends NotificationSessionContext>(context: Context): void {
		const binding = this.bind(context);
		try {
			const runtime = this.#runtime as NotificationSessionRuntime<Context> | undefined;
			runtime?.fenceTranscriptDelivery?.(binding);
		} finally {
			binding.unbind();
		}
	}

	/** Stop the current endpoint during host shutdown without changing local preference. */
	async stopCurrentSession<Context extends NotificationSessionContext>(context: Context): Promise<boolean> {
		const binding = this.bind(context);
		try {
			// Set this before joining the queue so an in-flight start self-stops before
			// shutdown resolves, and no later operation can restart this session.
			this.#shuttingDownSessions.add(binding.sessionId);
			return await this.#enqueue(binding, async () => {
				const runtime = this.#runtime as NotificationSessionRuntime<Context> | undefined;
				return runtime?.isRunning(binding) ? await runtime.stop(binding) : false;
			});
		} finally {
			binding.unbind();
		}
	}

	/**
	 * Hold this session's endpoint inactive after a foreign-daemon identity race.
	 * The block remains until an explicit same-identity reconnect or CAS restore clears it.
	 */
	async enterBlockedRuntime<Context extends NotificationSessionContext>(context: Context): Promise<boolean> {
		const binding = this.bind(context);
		try {
			return await this.#enqueue(binding, async () => {
				const runtime = this.#runtime as NotificationSessionRuntime<Context> | undefined;
				this.#refreshPolicy(runtime, binding, { redact: true, verbosity: "lean", stream: false }, "provisional");
				let preserveSafeSibling = false;
				try {
					const cfg = this.#getConfig();
					preserveSafeSibling =
						isProviderEffectivelyEnabled(cfg, "discord") || isProviderEffectivelyEnabled(cfg, "slack");
				} catch {
					preserveSafeSibling = false;
				}
				if (preserveSafeSibling && runtime?.isolateTelegram) {
					this.#blockedRuntimeSessions.add(binding.sessionId);
					const outcome = await runtime.isolateTelegram(binding);
					if (!isCurrentTranscript(binding)) return false;
					if (outcome === "started" || outcome === "already") {
						this.#blockedRuntimeSessions.delete(binding.sessionId);
						const cfg = this.#getConfig();
						this.#refreshPolicy(
							runtime,
							binding,
							{
								redact: cfg.redact,
								verbosity: cfg.verbosity,
								stream: resolveGenericNotificationStreamPolicy({
									cfg,
									env: this.#env,
									genericSessionEnabled: true,
								}).enabled,
							},
							"committed",
						);
						runtime.activate?.(binding);
						return true;
					}
				}
				if (runtime?.isRunning(binding)) {
					const stopped = await runtime.stop(binding);
					if (!stopped || runtime.isRunning(binding)) {
						throw new Error("Notification runtime remained active while entering blocked identity state");
					}
				}
				this.#blockedRuntimeSessions.add(binding.sessionId);
				return true;
			});
		} finally {
			binding.unbind();
		}
	}

	/** Update the active session endpoint's accepted provider reply credentials from current config. */
	async syncProviderReplyCredentials<Context extends NotificationSessionContext>(
		context: Context,
		options?: ProviderReplyCredentialSyncOptions,
	): Promise<void> {
		const binding = this.bind(context);
		try {
			await this.#enqueue(binding, async () => {
				let cfg: NotificationConfig;
				try {
					cfg = this.#getConfig();
				} catch {
					return;
				}
				const runtime = this.#runtime as NotificationSessionRuntime<Context> | undefined;
				runtime?.syncProviderReplyCredentials?.(binding, cfg, options);
			});
		} finally {
			binding.unbind();
		}
	}

	/** Clear a block only after the caller has verified a safe same-identity reconnect or restore. */
	async clearBlockedRuntime<Context extends NotificationSessionContext>(context: Context): Promise<void> {
		const binding = this.bind(context);
		try {
			await this.#enqueue(binding, async () => {
				this.#blockedRuntimeSessions.delete(binding.sessionId);
			});
		} finally {
			binding.unbind();
		}
	}

	async setLocalEnabled<Context extends NotificationSessionContext>(
		context: Context,
		enabled: boolean,
	): Promise<NotificationSessionReconcileResult> {
		const binding = this.bind(context);
		try {
			return await this.#enqueue(binding, async () => {
				if (enabled) {
					this.#disabledSessions.delete(binding.sessionId);
					this.#shuttingDownSessions.delete(binding.sessionId);
					this.#manualOptInSessions.add(consentKey(binding));
				} else {
					this.#disabledSessions.add(binding.sessionId);
					this.#manualOptInSessions.delete(consentKey(binding));
				}
				return await this.#reconcile(binding);
			});
		} finally {
			binding.unbind();
		}
	}

	async reconcileCurrentSession<Context extends NotificationSessionContext>(
		context: Context,
	): Promise<NotificationSessionReconcileResult> {
		const binding = this.bind(context);
		try {
			return await this.#enqueue(binding, () => this.#reconcile(binding));
		} finally {
			binding.unbind();
		}
	}

	async #reconcile<Context extends NotificationSessionContext>(
		binding: BoundNotificationSession<Context>,
	): Promise<NotificationSessionReconcileResult> {
		const runtime = this.#runtime as NotificationSessionRuntime<Context> | undefined;
		for (let attempt = 0; attempt < MAX_RECONCILE_ATTEMPTS; attempt++) {
			this.#refreshPolicy(runtime, binding, { redact: true, verbosity: "lean", stream: false }, "provisional");
			let cfg: NotificationConfig;
			try {
				cfg = this.#getConfig();
			} catch {
				if (runtime?.isRunning(binding)) await runtime.stop(binding);
				return { outcome: "failed", status: this.#failClosedStatus(binding, runtime) };
			}
			runtime?.syncProviderReplyCredentials?.(binding, cfg);
			const nonTelegramEffective =
				isProviderEffectivelyEnabled(cfg, "discord") || isProviderEffectivelyEnabled(cfg, "slack");
			if (nonTelegramEffective) this.#blockedRuntimeSessions.delete(binding.sessionId);
			const status = this.#status(binding, cfg, runtime);
			if (runtime?.setDaemonConsent && isCurrentTranscript(binding)) {
				const consent = status.genericSessionEnabled;
				try {
					await runtime.setDaemonConsent(binding, consent);
				} catch (error) {
					if (!consent) await this.#failClosedDaemonOptOut(binding, runtime);
					throw error;
				}
				if (!isCurrentTranscript(binding)) return { outcome: "disabled", status };
			}
			if (!status.genericSessionEnabled) {
				if (runtime && status.running) await runtime.stop(binding);
				if (!this.#isCurrentConfig(cfg)) continue;
				return { outcome: status.running ? "stopped" : "disabled", status: this.#status(binding, cfg, runtime) };
			}

			if (!runtime) return { outcome: "disabled", status };
			const telegramMarker = getCurrentTelegramActivationMarker(cfg);
			const telegramEffective = isProviderEffectivelyEnabled(cfg, "telegram");
			const nonTelegramEffectiveForTelegram =
				isProviderEffectivelyEnabled(cfg, "discord") || isProviderEffectivelyEnabled(cfg, "slack");
			// Ownership identity is provider-neutral: re-prove for ANY effective
			// chat provider before the Telegram-specific preflight, so a
			// Discord-only or Slack-only credential/destination/actor change also
			// withholds adapters until the new identity is proved.
			if (telegramEffective || nonTelegramEffectiveForTelegram) {
				try {
					// Idempotent and keyed: a config change racing this call is caught
					// by the next attempt's key comparison, so no extra
					// current-config check is needed here (adding one would
					// short-circuit the bounded churn loop before its preflight).
					await runtime.reproveOwnership?.(binding);
				} catch {
					// Re-proof is best-effort withholding; a failure must not gate the
					// session. The runtime stays in whatever state it already had.
				}
			}
			if (telegramEffective && telegramMarker && !nonTelegramEffectiveForTelegram) {
				if (runtime.isRunning(binding)) await runtime.stop(binding);
				if (!this.#isCurrentConfig(cfg)) continue;
				return { outcome: "disabled", status: this.#status(binding, cfg, runtime) };
			}
			if (telegramEffective && !telegramMarker) {
				let ensured: TelegramDaemonPreflightResult | undefined;
				try {
					ensured = await runtime.ensureTelegramDaemon?.(binding);
				} catch {
					ensured = "failed";
				}
				if (!this.#isCurrentConfig(cfg)) continue;
				// Only a SETTLED non-ready preflight gates the runtime. `pending`
				// falls through to the normal start path: the session is never held
				// or stopped by an in-flight daemon ensure, and adapters stay
				// withheld by the runtime's own owner-state check until it settles.
				// A missing hook keeps its prior gating semantics; only `pending` is exempt.
				const settledNotReady = ensured !== "ready" && ensured !== "pending";
				if (settledNotReady && !nonTelegramEffectiveForTelegram) {
					if (runtime.isRunning(binding)) await runtime.stop(binding);
					this.#blockedRuntimeSessions.add(binding.sessionId);
					return {
						outcome: ensured === "failed" ? "failed" : "disabled",
						status: this.#status(binding, cfg, runtime),
					};
				}
				if (settledNotReady && nonTelegramEffectiveForTelegram) {
					const isolated = await runtime.isolateTelegram?.(binding);
					if (isolated !== "started" && isolated !== "already") {
						if (runtime.isRunning(binding)) await runtime.stop(binding);
						this.#blockedRuntimeSessions.add(binding.sessionId);
						return { outcome: "failed", status: this.#status(binding, cfg, runtime) };
					}
				}
			}

			const current = this.#status(binding, cfg, runtime);
			if (!current.genericSessionEnabled || !this.#isCurrentConfig(cfg)) continue;
			if (!isCurrentTranscript(binding)) return { outcome: "disabled", status: current };
			// Committing opens daemon inbound independently of adapter activation.
			// Keep the provisional fence across a joined or cold startup.
			const outcome = current.running ? "already" : await runtime.start(binding);
			if (!isCurrentTranscript(binding)) return { outcome: "disabled", status: this.#query(binding) };
			if (!this.#isCurrentConfig(cfg)) {
				const stopped = runtime.isRunning(binding) ? await runtime.stop(binding) : true;
				if (!stopped || runtime.isRunning(binding)) {
					return { outcome: "failed", status: this.#status(binding, this.#getConfig(), runtime) };
				}
				continue;
			}
			this.#refreshPolicy(
				runtime,
				binding,
				{
					redact: cfg.redact,
					verbosity: cfg.verbosity,
					stream: resolveGenericNotificationStreamPolicy({
						cfg,
						env: this.#env,
						genericSessionEnabled: current.genericSessionEnabled,
					}).enabled,
				},
				"committed",
			);
			runtime.activate?.(binding);
			const afterStart = this.#status(binding, cfg, runtime);
			if (!afterStart.genericSessionEnabled) {
				if (afterStart.running) await runtime.stop(binding);
				return {
					outcome: afterStart.running ? "stopped" : "disabled",
					status: this.#status(binding, cfg, runtime),
				};
			}
			return { outcome, status: afterStart };
		}

		this.#refreshPolicy(runtime, binding, { redact: true, verbosity: "lean", stream: false }, "provisional");
		let cfg: NotificationConfig;
		try {
			cfg = this.#getConfig();
		} catch {
			if (runtime?.isRunning(binding)) await runtime.stop(binding);
			return { outcome: "failed", status: this.#failClosedStatus(binding, runtime) };
		}
		const status = this.#status(binding, cfg, runtime);
		if (!runtime || !status.running) return { outcome: "disabled", status };
		const stopped = await runtime.stop(binding);
		const finalStatus = this.#status(binding, cfg, runtime);
		return { outcome: stopped && !finalStatus.running ? "stopped" : "failed", status: finalStatus };
	}

	async #failClosedDaemonOptOut<Context extends NotificationSessionContext>(
		binding: BoundNotificationSession<Context>,
		runtime: NotificationSessionRuntime<Context>,
	): Promise<void> {
		try {
			await runtime.revokeDaemonConsent?.(binding);
		} catch (error) {
			logger.warn(
				`notifications: daemon router revocation failed after opt-out persistence error: ${String(error)}`,
			);
		}
		try {
			if (runtime.isRunning(binding)) await runtime.stop(binding);
		} catch (error) {
			logger.warn(
				`notifications: local notification shutdown failed after opt-out persistence error: ${String(error)}`,
			);
		}
	}

	#failClosedStatus<Context extends NotificationSessionContext>(
		binding: BoundNotificationSession<Context>,
		runtime: NotificationSessionRuntime<Context> | undefined,
	): NotificationSessionStatus {
		return {
			eligible: this.#eligible,
			locallyEnabled: false,
			genericSessionEnabled: false,
			genericEligibilitySource: "none",
			running: runtime?.isRunning(binding) ?? false,
		};
	}

	#refreshPolicy<Context extends NotificationSessionContext>(
		runtime: NotificationSessionRuntime<Context> | undefined,
		binding: BoundNotificationSession<Context>,
		policy: Omit<NotificationRuntimePolicy, "mode">,
		mode: NotificationRuntimePolicy["mode"],
	): void {
		setSessionOutboundRedact(binding.sessionId, policy.redact);
		runtime?.refreshPolicy?.(binding, { ...policy, mode });
	}

	#isCurrentConfig(cfg: NotificationConfig): boolean {
		try {
			return Bun.deepEquals(this.#getConfig(), cfg, true);
		} catch {
			return false;
		}
	}

	#enqueue<Context extends NotificationSessionContext, Result>(
		binding: BoundNotificationSession<Context>,
		operation: () => Promise<Result>,
	): Promise<Result> {
		const previous = this.#sessionOperations.get(binding.sessionId) ?? Promise.resolve();
		const result = previous.then(operation, operation);
		const completion = result.then(
			() => undefined,
			() => undefined,
		);
		this.#sessionOperations.set(binding.sessionId, completion);
		void completion.then(() => {
			if (this.#sessionOperations.get(binding.sessionId) === completion) {
				this.#sessionOperations.delete(binding.sessionId);
			}
		});
		return result;
	}

	#query<Context extends NotificationSessionContext>(
		binding: BoundNotificationSession<Context>,
	): NotificationSessionStatus {
		const cfg = this.#getConfig();
		return this.#status(binding, cfg, this.#runtime as NotificationSessionRuntime<Context> | undefined);
	}

	#status<Context extends NotificationSessionContext>(
		binding: BoundNotificationSession<Context>,
		cfg: NotificationConfig,
		runtime: NotificationSessionRuntime<Context> | undefined,
	): NotificationSessionStatus {
		const locallyEnabled = !this.#disabledSessions.has(binding.sessionId);
		const blockedRuntime = this.#blockedRuntimeSessions.has(binding.sessionId);
		const shuttingDown = this.#shuttingDownSessions.has(binding.sessionId);
		const manualOptIn = this.#manualOptInSessions.has(consentKey(binding));
		const eligibilityEnv =
			manualOptIn && this.#env.GJC_NOTIFICATIONS === "0"
				? { ...this.#env, GJC_NOTIFICATIONS: undefined }
				: this.#env;
		const eligibility = resolveGenericNotificationSessionEligibility({
			cfg,
			env: eligibilityEnv,
			sessionDisabled: !locallyEnabled,
			spawnedByGjc: this.#spawnedByGjc,
		});
		const telegramMarkerBlocksOnlyProvider =
			Boolean(getCurrentTelegramActivationMarker(cfg)) &&
			isProviderEffectivelyEnabled(cfg, "telegram") &&
			!isProviderEffectivelyEnabled(cfg, "discord") &&
			!isProviderEffectivelyEnabled(cfg, "slack");
		const telegramBlockedWithoutSibling =
			blockedRuntime && !isProviderEffectivelyEnabled(cfg, "discord") && !isProviderEffectivelyEnabled(cfg, "slack");
		const genericSessionEnabled =
			!telegramBlockedWithoutSibling &&
			!shuttingDown &&
			!telegramMarkerBlocksOnlyProvider &&
			this.#eligible &&
			eligibility.enabled;
		return {
			eligible: this.#eligible,
			locallyEnabled,
			genericSessionEnabled,
			genericEligibilitySource: eligibility.source,
			running: runtime?.isRunning(binding) ?? false,
		};
	}
}
