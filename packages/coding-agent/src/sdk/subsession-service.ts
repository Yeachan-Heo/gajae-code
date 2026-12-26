import { createHash, randomUUID } from "node:crypto";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AsyncJobAdmission, AsyncJobManager } from "../async/job-manager";
import type { SubsessionParentConnection } from "./lifecycle/parent-connection";
import type { CreateAgentSessionOptions } from "./session";
import { sanitizeTurnResultContent, type TurnResultPage } from "./turn-result";

/** Public references never confer authority outside the service that issued them. */
export interface SubsessionTurn {
	readonly clientRef: string;
	readonly commandId: string;
	readonly turnId: string;
}

export interface SubsessionSpawnInput {
	readonly requestKey: string;
	readonly prompt: string;
	readonly label?: string;
	readonly cwd?: string;
	readonly model?: string;
	readonly profile?: string;
}

export interface SubsessionReceipt {
	readonly handle: string;
	readonly sessionId: string;
	readonly label: string;
	readonly cwd: string;
	readonly transcriptRef: string;
	readonly hostState: "open" | "closing" | "closed" | "uncertain";
	readonly initialTurn: SubsessionTurn;
}

export type HostedSessionSummary = Pick<SubsessionReceipt, "sessionId" | "label" | "cwd" | "hostState">;
export type HostedFocusTarget = HostedSessionSummary & { readonly handle: string; readonly turn: SubsessionTurn };

export interface SubsessionTranscriptPage {
	readonly entries: readonly { readonly id: string; readonly text: string }[];
	readonly cursor?: string;
	readonly truncated: boolean;
	readonly retentionGap: boolean;
}

/**
 * An SDK-owned, parent-scoped child capability. Implementations must pin the
 * exact host, not rediscover authority from the public sessionId. In particular,
 * cancelTurn must authorize the Broker's seed as well as this parent's prompts,
 * and fence the selected run atomically at the host before aborting it.
 *
 * This interface is deliberately not a model-facing transport: no arbitrary
 * operation, endpoint, connection, token, or caller-selected owner is accepted.
 */
export interface SubsessionChild {
	readonly sessionId: string;
	readonly cwd: string;
	readonly transcriptRef: string;
	readonly initialTurn: SubsessionTurn;
	/** `expectedTurn` null fences fresh admission to an idle child. */
	prompt(text: string, clientRef: string, expectedTurn?: SubsessionTurn | null): Promise<SubsessionTurn>;
	steer(text: string, clientRef: string, expected: SubsessionTurn): Promise<"queued" | "acknowledged">;
	result(turn: SubsessionTurn): Promise<TurnResultPage>;
	read(input: { cursor?: string; limit: number; maxBytes: number }): Promise<SubsessionTranscriptPage>;
	/** Subscribe before querying a result; notification means requery, not completion. */
	subscribe(listener: (event?: AgentEvent) => void): () => void;
	assertCurrent?(): void;
	cancelTurn(turn: SubsessionTurn): Promise<"cancelled" | "already_terminal" | "stale_turn">;
	/** Close through Broker lifecycle authority. Never kill an unpinned PID. */
	close(): Promise<"closed" | "uncertain">;
}

/** Trusted bootstrap supplies this capability; it is never constructed from tool input. */
export interface SubsessionParentAuthority {
	/**
	 * The Broker must durably deduplicate requestKey, commit lineage before seed
	 * delivery, enforce the root host budget, and install inherited policy/auth
	 * before running the seed. Transport uncertainty must never relaunch a child.
	 * An aborted call must not dispatch. If cancellation arrives after admission,
	 * return the exact admitted child so the service can cancel the seed and close
	 * the child, retaining its handle when cleanup cannot be confirmed.
	 */
	spawn(input: SubsessionSpawnInput, signal?: AbortSignal): Promise<SubsessionChild>;
}

export class SubsessionError extends Error {
	constructor(
		readonly code:
			| "invalid_input"
			| "not_owned"
			| "idempotency_conflict"
			| "capacity"
			| "closed"
			| "unavailable"
			| "aborted"
			| "prompt_rejected"
			| "uncertain",
		message: string,
	) {
		super(message);
		this.name = "SubsessionError";
	}
}

interface ChildRecord {
	readonly observations: Set<string>;
	readonly child: SubsessionChild;
	readonly handle: string;
	readonly label: string;
	readonly initialTurn: SubsessionTurn;
	readonly turns: Map<string, SubsessionTurn>;
	readonly prompts: Map<string, { digest: string; clientRef: string; result?: Promise<SubsessionTurn> }>;
	hostState: SubsessionReceipt["hostState"];
	close?: Promise<"closed" | "uncertain">;
}

const MAX_RETAINED_CHILDREN = 256;
const MAX_RETAINED_TURNS = 1024;
const MAX_PAGE_BYTES = 32_768;
const MAX_PAGE_ENTRIES = 100;
const MAX_WAIT_MS = 300_000;

function boundedInteger(value: number, maximum: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
		throw new SubsessionError("invalid_input", `${name} must be an integer from 1 to ${maximum}.`);
	return value;
}

function text(value: string, maximum: number, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum)
		throw new SubsessionError("invalid_input", `${name} must be nonempty and at most ${maximum} characters.`);
	return value;
}

function copyTurn(turn: SubsessionTurn): SubsessionTurn {
	return Object.freeze({
		clientRef: text(turn.clientRef, 256, "clientRef"),
		commandId: text(turn.commandId, 256, "commandId"),
		turnId: text(turn.turnId, 256, "turnId"),
	});
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Session-owned control and observation. Only this instance's opaque handles and
 * exact issued turns are accepted. Its public receipts are explicitly projected:
 * backend objects (including accidental credential fields) are never returned.
 */
export class SubsessionService {
	readonly #jobs?: { manager: AsyncJobManager; ownerId: string };
	readonly #authority: SubsessionParentAuthority;
	readonly #connection: SubsessionParentConnection;
	readonly #mayPersistChildren: boolean;
	readonly #children = new Map<string, ChildRecord>();
	readonly #rosterListeners = new Set<() => void>();
	readonly #spawns = new Map<
		string,
		{ digest: string; request: SubsessionSpawnInput; result?: Promise<SubsessionReceipt> }
	>();
	#disposed = false;
	#disposal: Promise<readonly SubsessionReceipt[]> | undefined;

	constructor(
		authority: SubsessionParentAuthority,
		connection: SubsessionParentConnection,
		options: Pick<CreateAgentSessionOptions, "sessionManager" | "allowPersistedChildren"> & {
			jobs?: { manager: AsyncJobManager; ownerId: string };
		},
	) {
		this.#jobs = options.jobs;
		this.#authority = authority;
		this.#connection = connection;
		// Bootstrap must supply the resolved parent manager, not a caller-selected
		// session ID. Missing persistence evidence fails closed. Snapshot consent
		// so later config/object mutations cannot silently change privacy policy.
		this.#mayPersistChildren =
			options.sessionManager?.getSessionFile() !== undefined || options.allowPersistedChildren === true;
	}

	spawn(input: SubsessionSpawnInput, signal?: AbortSignal): Promise<SubsessionReceipt> {
		this.#assertOpen();
		if (!this.#mayPersistChildren) {
			throw new SubsessionError(
				"unavailable",
				"This parent does not save its session. Hosted children save transcripts and remain discoverable. Restart with --allow-persisted-children to explicitly consent, or use a saved parent session.",
			);
		}
		if (signal?.aborted) {
			return Promise.reject(
				new SubsessionError("aborted", "The spawn was aborted before admission; nothing was dispatched."),
			);
		}
		const request: SubsessionSpawnInput = {
			requestKey: text(input.requestKey, 256, "requestKey"),
			prompt: text(input.prompt, 1_000_000, "prompt"),
			...(input.label === undefined ? {} : { label: text(input.label, 256, "label") }),
			...(input.cwd === undefined ? {} : { cwd: text(input.cwd, 4096, "cwd") }),
			...(input.model === undefined ? {} : { model: text(input.model, 256, "model") }),
			...(input.profile === undefined ? {} : { profile: text(input.profile, 256, "profile") }),
		};
		const binding = digest(request);
		const existing = this.#spawns.get(request.requestKey);
		if (existing) {
			if (existing.digest !== binding)
				throw new SubsessionError("idempotency_conflict", "requestKey already names a different spawn.");
			if (existing.result) return existing.result.then(receipt => this.#receipt(this.#owned(receipt.handle)));
		}
		// This is a retention bound, NOT the Broker's concurrent-host root budget.
		// Failed/uncertain admissions retain their binding. A retry must re-enter
		// the Broker with the SAME key to reconcile, never allocate a new identity.
		if (!existing && this.#spawns.size >= MAX_RETAINED_CHILDREN)
			throw new SubsessionError("capacity", "This parent has reached its retained child limit.");
		const result = Promise.resolve().then(async () => {
			const admission = this.#jobs?.manager.reserveCapacity();
			try {
				if (signal?.aborted)
					throw new SubsessionError("aborted", "The spawn was aborted before admission; nothing was dispatched.");
				await this.#connection.connect();
				this.#connection.assertCurrent();
				if (signal?.aborted)
					throw new SubsessionError("aborted", "The spawn was aborted before admission; nothing was dispatched.");
				const child = await this.#authority.spawn(request, signal);
				let record: ChildRecord;
				try {
					const initialTurn = copyTurn(child.initialTurn);
					text(child.sessionId, 256, "sessionId");
					text(child.cwd, 4096, "cwd");
					text(child.transcriptRef, 4096, "transcriptRef");
					record = {
						observations: new Set(),
						child,
						handle: randomUUID(),
						label: request.label ?? "Hosted session",
						initialTurn,
						turns: new Map([[initialTurn.clientRef, initialTurn]]),
						prompts: new Map(),
						hostState: "open",
					};
				} catch (error) {
					await child.close();
					throw error;
				}
				if (signal?.aborted) {
					// Admission may have committed lineage and the seed before cancellation
					// was observed. Cancel only that exact seed, then close the exact child.
					let seedCancelled = false;
					try {
						const outcome = await child.cancelTurn(copyTurn(child.initialTurn));
						seedCancelled = outcome === "cancelled" || outcome === "already_terminal";
					} catch {
						// Best-effort exact seed cancellation; still attempt exact child close.
					}
					let closeState: "closed" | "uncertain";
					try {
						closeState = await child.close();
					} catch {
						closeState = "uncertain";
					}
					if (closeState !== "closed") {
						record.hostState = "uncertain";
						this.#children.set(record.handle, record);
						this.#emitRosterChange();
						throw new SubsessionError(
							"aborted",
							"The spawn was aborted after admission; cleanup could not be confirmed and the child was retained for retry.",
						);
					}
					record.hostState = "closed";
					throw new SubsessionError(
						"aborted",
						seedCancelled
							? "The spawn was aborted after admission; the exact seed was cancelled and the child was closed."
							: "The spawn was aborted after admission; the exact seed cancellation could not be confirmed, but the child was closed.",
					);
				}
				this.#children.set(record.handle, record);
				this.#emitRosterChange();
				if (this.#disposed) await this.#close(record);
				else {
					try {
						this.#observe(record, record.initialTurn, admission);
					} catch (error) {
						await this.#close(record);
						throw error;
					}
				}
				return this.#receipt(record);
			} finally {
				if (admission) this.#jobs!.manager.releaseCapacity(admission);
			}
		});
		const entry = {
			digest: binding,
			request,
			result: result as Promise<SubsessionReceipt> | undefined,
		};
		this.#spawns.set(request.requestKey, entry);
		void result.catch(() => {
			if (entry.result === result) entry.result = undefined;
		});
		return result;
	}

	/** Re-enter the Broker with the original spawn request and tool-call key. */
	reconcile(reference: string, signal?: AbortSignal): Promise<SubsessionReceipt> {
		this.#assertOpen();
		const key = text(reference, 256, "reference");
		const existing = this.#spawns.get(key);
		if (!existing) throw new SubsessionError("not_owned", "This parent did not retain that spawn reference.");
		return this.spawn(existing.request, signal);
	}

	prompt(
		handle: string,
		prompt: string,
		requestKey: string,
		expectedTurn?: SubsessionTurn | null,
	): Promise<SubsessionTurn> {
		this.#assertOpen();
		const record = this.#owned(handle);
		if (record.hostState !== "open") throw new SubsessionError("closed", "The child is not open for prompts.");
		text(prompt, 1_000_000, "prompt");
		text(requestKey, 256, "requestKey");
		const expected =
			expectedTurn === undefined || expectedTurn === null ? expectedTurn : this.#turn(record, expectedTurn);
		const binding = digest({ prompt, ...(expected === undefined ? {} : { expectedTurn: expected }) });
		const existing = record.prompts.get(requestKey);
		if (existing) {
			if (existing.digest !== binding)
				throw new SubsessionError("idempotency_conflict", "requestKey already names a different prompt.");
			if (existing.result) return existing.result;
		}
		if (!existing && record.prompts.size >= MAX_RETAINED_TURNS - 1)
			throw new SubsessionError("capacity", "This child has reached its retained turn limit.");
		const clientRef = existing?.clientRef ?? randomUUID();
		const result = Promise.resolve().then(async () => {
			this.#assertOpen();
			if (record.hostState !== "open") throw new SubsessionError("closed", "The child is not open for prompts.");
			const admission = this.#jobs?.manager.reserveCapacity();
			try {
				const turn = copyTurn(await record.child.prompt(prompt, clientRef, expected));
				if (turn.clientRef !== clientRef)
					throw new SubsessionError("unavailable", "The child returned a mismatched prompt reference.");
				record.turns.set(turn.clientRef, turn);
				this.#emitRosterChange();
				if (!this.#disposed && record.hostState === "open") this.#observe(record, turn, admission);
				return turn;
			} finally {
				if (admission) this.#jobs!.manager.releaseCapacity(admission);
			}
		});
		const entry = { digest: binding, clientRef, result: result as Promise<SubsessionTurn> | undefined };
		record.prompts.set(requestKey, entry);
		void result.catch(() => {
			if (entry.result === result) entry.result = undefined;
		});
		return result;
	}

	async steer(
		handle: string,
		turn: SubsessionTurn,
		prompt: string,
		requestKey: string,
	): Promise<"queued" | "acknowledged"> {
		this.#assertOpen();
		const record = this.#owned(handle);
		if (record.hostState !== "open") throw new SubsessionError("closed", "The child is not open for steers.");
		const expected = this.#turn(record, turn);
		text(prompt, 1_000_000, "prompt");
		text(requestKey, 256, "requestKey");
		return await record.child.steer(prompt, requestKey, expected);
	}

	async result(handle: string, turn: SubsessionTurn): Promise<TurnResultPage> {
		const record = this.#owned(handle);
		const expected = this.#turn(record, turn);
		const result = await record.child.result(expected);
		if (
			(result.commandId !== undefined && result.commandId !== expected.commandId) ||
			(result.turnId !== undefined && result.turnId !== expected.turnId) ||
			(result.clientRef !== undefined && result.clientRef !== expected.clientRef)
		)
			throw new SubsessionError("unavailable", "The child returned a mismatched turn result.");
		const content = sanitizeTurnResultContent(result.content?.text);
		return {
			status: result.status,
			kind: "prompt",
			...expected,
			...(result.receiptState === undefined ? {} : { receiptState: result.receiptState }),
			...(content === undefined
				? {}
				: { content: { ...content, truncated: content.truncated || result.content?.truncated === true } }),
		};
	}

	async read(handle: string, input: { cursor?: string; limit?: number } = {}): Promise<SubsessionTranscriptPage> {
		const record = this.#owned(handle);
		const limit = boundedInteger(input.limit ?? 50, MAX_PAGE_ENTRIES, "limit");
		if (input.cursor !== undefined) text(input.cursor, 4096, "cursor");
		// The child owns cursor semantics, including loss of retained history. Do not
		// synthesize a cursor after truncation: that could silently skip entries.
		const page = await record.child.read({
			...(input.cursor === undefined ? {} : { cursor: input.cursor }),
			limit,
			maxBytes: MAX_PAGE_BYTES,
		});
		const entries = page.entries.map(entry => ({ id: entry.id, text: entry.text }));
		if (entries.length > limit || new TextEncoder().encode(JSON.stringify(entries)).length > MAX_PAGE_BYTES)
			throw new SubsessionError("unavailable", "The child exceeded the transcript page bound.");
		return {
			entries,
			...(page.cursor === undefined ? {} : { cursor: text(page.cursor, 4096, "cursor") }),
			truncated: page.truncated,
			retentionGap: page.retentionGap,
		};
	}

	async wait(
		handle: string,
		turn: SubsessionTurn,
		timeoutMs = 30_000,
		signal?: AbortSignal,
	): Promise<{
		status: "terminal" | "timeout";
		result?: TurnResultPage;
	}> {
		const record = this.#owned(handle);
		const expected = this.#turn(record, turn);
		boundedInteger(timeoutMs, MAX_WAIT_MS, "timeoutMs");
		let changed = Promise.withResolvers<void>();
		const unsubscribe = record.child.subscribe(() => changed.resolve());
		const timeout = Promise.withResolvers<"timeout">();
		const stop = () => timeout.resolve("timeout");
		signal?.addEventListener("abort", stop, { once: true });
		const timer = setTimeout(() => timeout.resolve("timeout"), timeoutMs);
		let latest: TurnResultPage | undefined;
		try {
			for (;;) {
				if (signal?.aborted) return { status: "timeout" };
				// Capture notification before querying so a terminal event arriving during
				// the query cannot be lost. Events only wake Q26 reconciliation.
				const observed = changed;
				const result = await Promise.race([this.result(handle, expected), timeout.promise]);
				if (result === "timeout") return { status: "timeout", ...(latest ? { result: latest } : {}) };
				latest = result;
				if (result.status === "terminal_ok" || result.status === "failed") return { status: "terminal", result };
				const wake = await Promise.race([observed.promise, timeout.promise]);
				if (wake === "timeout") return { status: "timeout", result };
				if (changed === observed) changed = Promise.withResolvers<void>();
			}
		} finally {
			signal?.removeEventListener("abort", stop);
			clearTimeout(timer);
			unsubscribe();
		}
	}

	// Generic async task delivery, not a Task subagent. Cancelling the observer
	// never signals a child process or a successor turn.
	#observe(record: ChildRecord, turn: SubsessionTurn, admissionToken?: AsyncJobAdmission): void {
		if (!this.#jobs) return;
		const { manager, ownerId } = this.#jobs;
		const label = `Hosted turn ${record.handle} / ${turn.clientRef}`;
		const id = manager.register(
			"task",
			label,
			async ({ jobId, signal }) => {
				try {
					while (!signal.aborted) {
						const page = await this.wait(record.handle, turn, 10_000, signal);
						if (page.status !== "terminal") continue;
						if (page.result?.status === "terminal_ok") return `${label} completed.`;
						throw new Error();
					}
					return `${label} observation stopped.`;
				} catch {
					throw new Error(`${label} failed or is unavailable.`);
				} finally {
					record.observations.delete(jobId);
				}
			},
			{ ownerId, admissionToken },
		);
		record.observations.add(id);
	}

	async cancel(
		handle: string,
		selection: { scope: "turn"; turn: SubsessionTurn } | { scope: "session" },
	): Promise<string> {
		const record = this.#owned(handle);
		if (selection.scope === "turn") return await record.child.cancelTurn(this.#turn(record, selection.turn));
		return await this.#close(record);
	}

	roster(): readonly HostedSessionSummary[] {
		return [...this.#children.values()].map(record => ({
			sessionId: record.child.sessionId,
			label: record.label,
			cwd: record.child.cwd,
			hostState: record.hostState,
		}));
	}

	/** Internal observer view. Never resolve controls by a display label or a session id. */
	focusRoster(): HostedFocusTarget[] {
		return [...this.#children.values()].map(record => ({
			sessionId: record.child.sessionId,
			label: record.label,
			cwd: record.child.cwd,
			hostState: record.hostState,
			handle: record.handle,
			turn: copyTurn([...record.turns.values()].at(-1)!),
		}));
	}

	assertFocus(target: HostedFocusTarget): void {
		this.#assertOpen();
		const record = this.#owned(target.handle);
		if (
			record.child.sessionId !== target.sessionId ||
			record.hostState !== "open" ||
			this.#turn(record, target.turn) !== [...record.turns.values()].at(-1)
		)
			throw new SubsessionError("unavailable", "Child or turn unavailable.");
		record.child.assertCurrent?.();
	}

	subscribeFocus(target: HostedFocusTarget, listener: (event?: AgentEvent) => void): () => void {
		this.assertFocus(target);
		return this.#owned(target.handle).child.subscribe(listener);
	}

	onRosterChange(listener: () => void): () => void {
		this.#rosterListeners.add(listener);
		return () => {
			this.#rosterListeners.delete(listener);
		};
	}

	#emitRosterChange(): void {
		for (const listener of [...this.#rosterListeners]) {
			try {
				listener();
			} catch {
				// Observation must not interrupt lifecycle transitions or other listeners.
			}
		}
	}

	list(input: { offset?: number; limit?: number } = {}): {
		children: readonly SubsessionReceipt[];
		nextOffset?: number;
	} {
		const offset = input.offset ?? 0;
		if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_RETAINED_CHILDREN)
			throw new SubsessionError("invalid_input", "offset is out of range.");
		const limit = boundedInteger(input.limit ?? 20, MAX_PAGE_ENTRIES, "limit");
		const records = [...this.#children.values()];
		return {
			children: records.slice(offset, offset + limit).map(record => this.#receipt(record)),
			...(offset + limit < records.length ? { nextOffset: offset + limit } : {}),
		};
	}

	/** In-flight spawn admissions are settled and closed too; rejection does not skip siblings. */
	dispose(): Promise<readonly SubsessionReceipt[]> {
		if (this.#disposal) return this.#disposal;
		this.#disposed = true;
		this.#disposal = (async () => {
			await Promise.allSettled([...this.#spawns.values()].map(spawn => spawn.result));
			await Promise.allSettled([...this.#children.values()].map(record => this.#close(record)));
			await this.#connection.close();
			return [...this.#children.values()].map(record => this.#receipt(record));
		})();
		return this.#disposal;
	}

	#assertOpen(): void {
		if (this.#disposed) throw new SubsessionError("closed", "The parent session is closing.");
	}

	#owned(handle: string): ChildRecord {
		const record = this.#children.get(handle);
		if (!record) throw new SubsessionError("not_owned", "This parent does not own that child handle.");
		this.#connection.assertCurrent();
		return record;
	}

	#turn(record: ChildRecord, candidate: SubsessionTurn): SubsessionTurn {
		const turn = record.turns.get(candidate.clientRef);
		if (!turn || turn.commandId !== candidate.commandId || turn.turnId !== candidate.turnId)
			throw new SubsessionError("not_owned", "This parent did not submit that child turn.");
		return turn;
	}

	#receipt(record: ChildRecord): SubsessionReceipt {
		return {
			handle: record.handle,
			sessionId: record.child.sessionId,
			label: record.label,
			cwd: record.child.cwd,
			transcriptRef: record.child.transcriptRef,
			hostState: record.hostState,
			initialTurn: record.initialTurn,
		};
	}

	#close(record: ChildRecord): Promise<"closed" | "uncertain"> {
		if (record.hostState === "closed") return Promise.resolve("closed");
		if (record.close) return record.close;
		record.hostState = "closing";
		for (const id of record.observations) this.#jobs?.manager.cancel(id, { ownerId: this.#jobs.ownerId });
		const deferred = Promise.withResolvers<"closed" | "uncertain">();
		record.close = deferred.promise;
		this.#emitRosterChange();
		// Invoke child.close() synchronously so a closing child observes the close
		// barrier before any queued prompt/steer can reach its dispatch boundary.
		void (async () => {
			try {
				const state = await record.child.close();
				record.hostState = state;
				deferred.resolve(state);
			} catch {
				record.hostState = "uncertain";
				deferred.resolve("uncertain");
			} finally {
				record.close = undefined;
				this.#emitRosterChange();
			}
		})();
		return deferred.promise;
	}
}
