import { prompt, Snowflake } from "@gajae-code/utils";
import goalContinuationPrompt from "../prompts/goals/goal-continuation.md" with { type: "text" };
import goalModeActivePrompt from "../prompts/goals/goal-mode-active.md" with { type: "text" };
import {
	type Goal,
	type GoalModeState,
	type GoalRuntimeEvent,
	type GoalTokenUsage,
	normalizeGoalModeState,
} from "./state";

export interface GoalRuntimeHost {
	assertCanActivate?(operation: "create" | "replace" | "resume", provenance?: Goal["provenance"]): Promise<void>;
	/** Owning session identity used to reject async mutations after a session switch. */
	getOwnership?(): string | undefined;
	/**
	 * Monotonic human-stop generation, advanced synchronously when a human stop is admitted.
	 * Goal activations recheck it immediately before publishing state so a stop admitted while
	 * admission was awaiting cannot leave a newer goal active outside its cancellation fence.
	 */
	getStopGeneration?(): number;
	canContinue?(): boolean | Promise<boolean>;
	getState(): GoalModeState | undefined;
	setState(state: GoalModeState | undefined): void;
	getCurrentUsage(): GoalTokenUsage;
	emit(event: GoalRuntimeEvent): void | Promise<void>;
	persist(mode: "goal" | "goal_paused" | "none", state?: GoalModeState): void;
	sendHiddenMessage(message: {
		customType: string;
		content: string;
		deliverAs?: "steer" | "followUp" | "nextTurn";
	}): Promise<void>;
	now?(): number;
}

export interface GoalTurnSnapshot {
	turnId: string;
	baselineUsage: GoalTokenUsage;
	activeGoalId?: string;
}

export interface GoalWallClockSnapshot {
	lastAccountedAt: number;
	activeGoalId?: string;
}

export interface GoalRuntimeSnapshot {
	turnSnapshot?: GoalTurnSnapshot;
	wallClock: GoalWallClockSnapshot;
}

export type GoalPromptKind = "active" | "continuation";

function cloneGoal(goal: Goal): Goal {
	return { ...goal };
}

function cloneState(state: GoalModeState): GoalModeState {
	return { ...state, goal: cloneGoal(state.goal) };
}

export function escapeXmlText(input: string): string {
	let firstEscapable = -1;
	for (let index = 0; index < input.length; index++) {
		const char = input.charCodeAt(index);
		if (char === 38 || char === 60 || char === 62) {
			firstEscapable = index;
			break;
		}
	}
	if (firstEscapable === -1) return input;

	let output = input.slice(0, firstEscapable);
	for (let index = firstEscapable; index < input.length; index++) {
		const char = input[index];
		if (char === "&") output += "&amp;";
		else if (char === "<") output += "&lt;";
		else if (char === ">") output += "&gt;";
		else output += char;
	}
	return output;
}

export function renderTrustedObjective(objective: string): string {
	return `<objective>\n${escapeXmlText(objective)}\n</objective>`;
}

export function validateGoalObjective(objective: string, op: "create" | "replace"): string {
	const trimmed = objective.trim();
	if (!trimmed) throw new Error(`objective is required when op=${op}`);
	if (trimmed === "/goal") {
		throw new Error("objective must describe the goal; `/goal` is the command name, not a goal objective");
	}
	return trimmed;
}

export function goalTokenDelta(current: GoalTokenUsage, baseline: GoalTokenUsage): number {
	// Diverges from OpenAI code backend-rs: OpenAI code backend omits cache creation because its target providers
	// do not bill cache writes distinctly through the token-usage stream. Pi receives
	// cacheWrite separately on Anthropic/Bedrock; rotating a 1h ephemeral cache or
	// re-anchoring a changed system prompt can write 100K+ tokens, which usage accounting must track.
	// cacheRead is excluded because it is reused prefix, not new work consumed by the goal.
	return (
		Math.max(0, current.input - baseline.input) +
		Math.max(0, current.cacheWrite - baseline.cacheWrite) +
		Math.max(0, current.output - baseline.output)
	);
}

export function renderGoalPrompt(kind: GoalPromptKind, goal: Goal): string {
	const template = kind === "active" ? goalModeActivePrompt : goalContinuationPrompt;
	return prompt.render(template, {
		objective: escapeXmlText(goal.objective),
	});
}

/** Flush usage into in-memory state only; the caller writes (or defers) the durable entry. */
const IN_MEMORY_FLUSH = { persist: false } as const;

function isAccountingStatus(goal: Goal): boolean {
	return goal.status === "active";
}

export class GoalRuntime {
	readonly #host: GoalRuntimeHost;
	#turnSnapshot: GoalTurnSnapshot | undefined;
	#wallClock: GoalWallClockSnapshot;
	#accountingTail: Promise<void> = Promise.resolve();
	/** In-memory usage advanced at a tool boundary that no durable entry records yet. */
	#usagePendingPersist = false;

	constructor(host: GoalRuntimeHost) {
		this.#host = host;
		this.#wallClock = { lastAccountedAt: this.#now() };
	}

	get snapshot(): GoalRuntimeSnapshot {
		return {
			turnSnapshot: this.#turnSnapshot
				? { ...this.#turnSnapshot, baselineUsage: { ...this.#turnSnapshot.baselineUsage } }
				: undefined,
			wallClock: { ...this.#wallClock },
		};
	}

	#now(): number {
		return this.#host.now?.() ?? Date.now();
	}

	#hasAccountingState(): boolean {
		const state = normalizeGoalModeState(this.#host.getState());
		return Boolean(state?.enabled && isAccountingStatus(state.goal));
	}

	shouldTrackTurnBaseline(): boolean {
		return this.#hasAccountingState();
	}

	async #withAccounting<T>(fn: () => Promise<T> | T): Promise<T> {
		const previous = this.#accountingTail;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#accountingTail = previous.then(
			() => promise,
			() => promise,
		);
		await previous.catch(() => {});
		try {
			return await fn();
		} finally {
			resolve();
		}
	}

	#getStateClone(): GoalModeState | undefined {
		const state = normalizeGoalModeState(this.#host.getState());
		return state ? cloneState(state) : undefined;
	}

	async #commitState(
		state: GoalModeState | undefined,
		options?: { persist?: "goal" | "goal_paused" | "none"; emit?: boolean },
	): Promise<void> {
		this.#host.setState(state ? cloneState(state) : undefined);
		if (options?.persist) {
			this.#usagePendingPersist = false;
			this.#host.persist(options.persist, state);
		}
		if (options?.emit !== false) {
			await this.#host.emit({ type: "goal_updated", goal: state ? cloneGoal(state.goal) : null, state });
		}
	}

	#markActiveAccounting(goal: Goal): void {
		if (this.#wallClock.activeGoalId !== goal.id) {
			this.#wallClock = { lastAccountedAt: this.#now(), activeGoalId: goal.id };
		}
		if (this.#turnSnapshot) {
			this.#turnSnapshot.activeGoalId = goal.id;
			this.#turnSnapshot.baselineUsage = { ...this.#host.getCurrentUsage() };
		} else {
			this.#turnSnapshot = {
				turnId: `activation-${goal.id}`,
				activeGoalId: goal.id,
				baselineUsage: { ...this.#host.getCurrentUsage() },
			};
		}
	}

	#clearActiveAccounting(): void {
		this.#wallClock = { lastAccountedAt: this.#now() };
		if (this.#turnSnapshot) {
			this.#turnSnapshot.activeGoalId = undefined;
		}
	}

	onTurnStart(turnId: string, baselineUsage: GoalTokenUsage): void {
		this.#turnSnapshot = { turnId, baselineUsage: { ...baselineUsage } };
		const state = this.#getStateClone();
		if (state?.enabled && isAccountingStatus(state.goal)) {
			this.#turnSnapshot.activeGoalId = state.goal.id;
			if (this.#wallClock.activeGoalId !== state.goal.id) {
				this.#wallClock = { lastAccountedAt: this.#now(), activeGoalId: state.goal.id };
			}
		}
	}

	/**
	 * Tool boundaries refresh live accounting in memory only. Persisting a
	 * `mode_change` per tool call made usage counters the dominant session-log
	 * writer (issue #5949); the durable copy is written at agent end and on every
	 * status transition, which already carry the latest in-memory counters.
	 */
	async onToolCompleted(toolName: string): Promise<void> {
		if (toolName === "goal") return;
		if (!this.#hasAccountingState()) return;
		await this.#withAccounting(() => this.#flushUsageLocked(this.#host.getCurrentUsage(), IN_MEMORY_FLUSH));
	}

	async onGoalToolCompleted(): Promise<void> {
		if (!this.#hasAccountingState()) return;
		await this.#withAccounting(() => this.#flushUsageLocked(this.#host.getCurrentUsage(), IN_MEMORY_FLUSH));
	}

	async onAgentEnd(options?: { turnCompleted?: boolean; currentUsage?: GoalTokenUsage }): Promise<void> {
		if (!this.#hasAccountingState()) {
			this.#turnSnapshot = undefined;
			return;
		}
		await this.flushUsage(options?.currentUsage);
		this.#turnSnapshot = undefined;
	}

	async onTaskAborted(_options?: { reason?: "interrupted" | "internal" }): Promise<void> {
		const state = this.#getStateClone();
		const needsAccounting = state?.enabled && isAccountingStatus(state.goal);
		if (!needsAccounting) {
			this.#turnSnapshot = undefined;
			return;
		}
		await this.#withAccounting(async () => {
			await this.#flushUsageLocked(this.#host.getCurrentUsage(), IN_MEMORY_FLUSH);
			this.#turnSnapshot = undefined;
			const cloned = this.#getStateClone();
			if (!cloned?.enabled || !isAccountingStatus(cloned.goal)) return;
			cloned.goal.updatedAt = this.#now();
			this.#markActiveAccounting(cloned.goal);
			await this.#commitState(cloned, { persist: "goal" });
		});
	}

	async onThreadResumed(): Promise<GoalModeState | undefined> {
		if ((await this.#host.canContinue?.()) === false) return undefined;
		const state = this.#getStateClone();
		if (!state) return undefined;
		if (state.goal.status === "active") {
			state.enabled = true;
		}
		if (state.enabled && isAccountingStatus(state.goal)) {
			this.#markActiveAccounting(state.goal);
		} else {
			this.#clearActiveAccounting();
		}
		await this.#commitState(state, { emit: true });
		return state;
	}

	async #flushUsageLocked(
		currentUsage: GoalTokenUsage = this.#host.getCurrentUsage(),
		options: { persist: boolean } = { persist: true },
	): Promise<void> {
		const state = this.#getStateClone();
		if (!state?.enabled || !isAccountingStatus(state.goal)) return;
		if (this.#turnSnapshot?.activeGoalId !== state.goal.id && this.#wallClock.activeGoalId !== state.goal.id) return;

		const tokenDelta =
			this.#turnSnapshot?.activeGoalId === state.goal.id
				? goalTokenDelta(currentUsage, this.#turnSnapshot.baselineUsage)
				: 0;
		const wallSeconds =
			this.#wallClock.activeGoalId === state.goal.id
				? Math.max(0, Math.floor((this.#now() - this.#wallClock.lastAccountedAt) / 1000))
				: 0;
		if (tokenDelta <= 0 && wallSeconds <= 0) {
			if (options.persist && this.#usagePendingPersist) {
				this.#usagePendingPersist = false;
				this.#host.persist("goal", state);
			}
			return;
		}

		state.goal.tokensUsed += tokenDelta;
		state.goal.timeUsedSeconds += wallSeconds;
		state.goal.updatedAt = this.#now();

		if (this.#turnSnapshot?.activeGoalId === state.goal.id) {
			this.#turnSnapshot.baselineUsage = { ...currentUsage };
		}
		if (this.#wallClock.activeGoalId === state.goal.id && wallSeconds > 0) {
			this.#wallClock.lastAccountedAt += wallSeconds * 1000;
		}

		this.#usagePendingPersist = !options.persist;
		await this.#commitState(state, options.persist ? { persist: "goal" } : undefined);
	}

	async flushUsage(currentUsage: GoalTokenUsage = this.#host.getCurrentUsage()): Promise<void> {
		await this.#withAccounting(() => this.#flushUsageLocked(currentUsage));
	}

	#activationChanged(ownership: string | undefined, stopGeneration: number | undefined): boolean {
		return (
			(ownership !== undefined && this.#host.getOwnership?.() !== ownership) ||
			(stopGeneration !== undefined && this.#host.getStopGeneration?.() !== stopGeneration)
		);
	}

	#createGoalState(input: { objective: string; provenance?: Goal["provenance"] }): GoalModeState {
		const now = this.#now();
		const goal: Goal = {
			id: String(Snowflake.next()),
			objective: input.objective,
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
			...(input.provenance ? { provenance: input.provenance } : {}),
		};
		return { enabled: true, mode: "active", goal };
	}

	async createGoal(input: { objective: string; provenance?: Goal["provenance"] }): Promise<GoalModeState> {
		const objective = validateGoalObjective(input.objective, "create");
		return await this.#withAccounting(async () => {
			const ownership = this.#host.getOwnership?.();
			const stopGeneration = this.#host.getStopGeneration?.();
			await this.#host.assertCanActivate?.("create", input.provenance ?? { source: "user" });
			if (this.#activationChanged(ownership, stopGeneration)) {
				throw new Error("Goal creation ownership changed before activation could be committed.");
			}
			const existing = this.#getStateClone();
			if (existing?.goal && existing.goal.status !== "dropped" && existing.goal.status !== "complete") {
				throw new Error("cannot create a new goal because this session already has a goal");
			}
			const state = this.#createGoalState({ objective, provenance: input.provenance ?? { source: "user" } });

			this.#markActiveAccounting(state.goal);
			await this.#commitState(state, { persist: "goal" });
			return state;
		});
	}

	async replaceGoal(input: { objective: string }): Promise<GoalModeState> {
		const objective = validateGoalObjective(input.objective, "replace");
		return await this.#withAccounting(async () => {
			const ownership = this.#host.getOwnership?.();
			const stopGeneration = this.#host.getStopGeneration?.();
			const state = this.#getStateClone();
			await this.#host.assertCanActivate?.("replace", { source: "user" });
			if (this.#activationChanged(ownership, stopGeneration)) {
				throw new Error("Goal replacement ownership changed before activation could be committed.");
			}
			if (!state?.enabled || !isAccountingStatus(state.goal)) {
				throw new Error("cannot replace goal because no goal is active");
			}
			const assertStateUnchanged = () => {
				const current = this.#getStateClone();
				if (
					!current?.goal ||
					current.goal.id !== state.goal.id ||
					current.goal.status !== state.goal.status ||
					current.enabled !== state.enabled ||
					current.mode !== state.mode ||
					current.reason !== state.reason
				) {
					throw new Error("Goal replacement ownership changed before activation could be committed.");
				}
			};
			assertStateUnchanged();
			await this.#flushUsageLocked();
			// Human-stop admission and accounting flushes both yield. Recheck the sync
			// stop generation and captured goal identity immediately before the
			// synchronous state publication so a stop that admitted while replacement
			// waited cannot be followed by a newer active goal outside its fence.
			if (this.#activationChanged(ownership, stopGeneration)) {
				throw new Error("Goal replacement ownership changed before activation could be committed.");
			}
			assertStateUnchanged();
			const next = this.#createGoalState({ objective, provenance: { source: "user" } });
			this.#markActiveAccounting(next.goal);
			await this.#commitState(next, { persist: "goal" });
			return next;
		});
	}

	async resumeGoal(): Promise<GoalModeState> {
		return await this.#withAccounting(async () => {
			const ownership = this.#host.getOwnership?.();
			const stopGeneration = this.#host.getStopGeneration?.();
			const state = this.#getStateClone();
			await this.#host.assertCanActivate?.("resume", state?.goal?.provenance);
			if (!state?.goal) throw new Error("No paused goal.");
			if (state.goal.status === "complete") throw new Error("Goal is already complete.");
			const current = this.#getStateClone();
			if (
				this.#activationChanged(ownership, stopGeneration) ||
				!current?.goal ||
				current.goal.id !== state.goal.id ||
				current.goal.status !== state.goal.status ||
				current.enabled !== state.enabled ||
				current.mode !== state.mode ||
				current.reason !== state.reason
			) {
				throw new Error("Goal resume ownership changed before activation could be committed.");
			}
			state.enabled = true;
			state.mode = "active";
			state.reason = undefined;
			state.goal.status = "active";
			state.goal.updatedAt = this.#now();
			this.#markActiveAccounting(state.goal);
			await this.#commitState(state, { persist: "goal" });
			return state;
		});
	}

	async pauseGoal(): Promise<GoalModeState | undefined> {
		return await this.#withAccounting(async () => {
			await this.#flushUsageLocked(this.#host.getCurrentUsage(), IN_MEMORY_FLUSH);
			const state = this.#getStateClone();
			if (!state?.goal) return undefined;
			if (state.goal.status !== "active") {
				throw new Error(`cannot pause a goal that is not active (current status: ${state.goal.status})`);
			}
			state.enabled = false;
			state.mode = "active";
			state.reason = undefined;
			state.goal.status = "paused";
			state.goal.updatedAt = this.#now();
			this.#clearActiveAccounting();
			await this.#commitState(state, { persist: "goal_paused" });
			return state;
		});
	}

	async dropGoal(guard?: { expectedOwnership: string; expectedGoalId?: string }): Promise<Goal | undefined> {
		return await this.#withAccounting(async () => {
			if (guard) this.#assertDropGuard(guard);
			await this.#flushUsageLocked();
			if (guard) this.#assertDropGuard(guard);
			const state = this.#getStateClone();
			if (!state?.goal) return undefined;
			const dropped = { ...state.goal, status: "dropped" as const, updatedAt: this.#now() };
			this.#clearActiveAccounting();
			await this.#host.emit({
				type: "goal_updated",
				goal: dropped,
				state: { ...state, enabled: false, goal: dropped },
			});
			if (guard) this.#assertDropGuard(guard);
			const current = this.#getStateClone();
			if (
				!current?.goal ||
				current.goal.id !== state.goal.id ||
				current.goal.status !== state.goal.status ||
				current.enabled !== state.enabled ||
				current.mode !== state.mode ||
				current.reason !== state.reason
			) {
				throw new Error("Goal drop ownership changed before removal could be committed.");
			}
			await this.#commitState(undefined, { persist: "none", emit: false });
			return dropped;
		});
	}

	#assertDropGuard(guard: { expectedOwnership: string; expectedGoalId?: string }): void {
		const state = this.#getStateClone();
		if (
			this.#host.getOwnership?.() !== guard.expectedOwnership ||
			(state?.goal !== undefined && state.goal.id !== guard.expectedGoalId)
		) {
			throw new Error("Goal drop ownership changed before removal could be committed.");
		}
	}

	async completeGoalFromTool(): Promise<Goal> {
		return await this.#withAccounting(async () => {
			await this.#flushUsageLocked(this.#host.getCurrentUsage(), IN_MEMORY_FLUSH);
			const state = this.#getStateClone();
			if (!state?.goal) {
				throw new Error("cannot complete goal because no goal is active");
			}
			if (state.goal.status === "complete") {
				throw new Error("goal is already complete");
			}
			if (state.goal.status === "dropped") {
				throw new Error("cannot complete a dropped goal");
			}
			state.enabled = false;
			state.goal.status = "complete";
			state.goal.updatedAt = this.#now();
			state.mode = "exiting";
			state.reason = "completed";
			this.#clearActiveAccounting();
			await this.#commitState(state, { persist: "goal" });
			return state.goal;
		});
	}

	/** Exported synchronous contract: callers must not need to await a prompt build. */
	buildActivePrompt(): string | undefined {
		const state = this.#getStateClone();
		return state?.enabled && state.goal.status === "active" ? renderGoalPrompt("active", state.goal) : undefined;
	}

	/** Exported synchronous contract: callers must not need to await a prompt build. */
	buildContinuationPrompt(): string | undefined {
		const state = this.#getStateClone();
		return state?.enabled && state.goal.status === "active"
			? renderGoalPrompt("continuation", state.goal)
			: undefined;
	}

	/** Hold-aware variant for admission/continuation surfaces that must honor an async veto. */
	async buildActivePromptIfAllowed(): Promise<string | undefined> {
		if ((await this.#host.canContinue?.()) === false) return undefined;
		return this.buildActivePrompt();
	}

	/** Hold-aware variant for admission/continuation surfaces that must honor an async veto. */
	async buildContinuationPromptIfAllowed(): Promise<string | undefined> {
		if ((await this.#host.canContinue?.()) === false) return undefined;
		return this.buildContinuationPrompt();
	}
}
