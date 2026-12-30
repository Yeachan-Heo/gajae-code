import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import { isRecord, normalizePathForComparison } from "@gajae-code/utils";
import type { AsyncJobAdmission, AsyncJobManager } from "../async/job-manager";
import { type SessionInfo, SessionManager } from "../session/session-manager";
import type { SubsessionParentConnection } from "./lifecycle/parent-connection";
import type { CreateAgentSessionOptions } from "./session";
import { readSessionMetadata } from "./session-readonly/metadata";
import {
	cloneSpawnRelation,
	isSpawnRelationV1,
	MAX_RETAINED_SPAWN_RELATIONS,
	readSubsessionLinks,
	type SpawnRelationV1,
	SUBSESSION_LINK_CUSTOM_TYPE,
} from "./subsession-relation";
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
	readonly worktree?: boolean | { readonly name?: string };
	readonly spawningToolCallId?: string;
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

export type HostedSessionHostState = SubsessionReceipt["hostState"] | "offline" | "unavailable";
export type HostedSessionSummary = {
	readonly sessionId: string;
	readonly label: string;
	readonly cwd: string;
	readonly hostState: HostedSessionHostState;
};
export type HostedFocusTarget = Pick<SubsessionReceipt, "sessionId" | "label" | "cwd" | "hostState"> & {
	readonly handle: string;
	readonly turn: SubsessionTurn;
};

/** Durable child retained from the parent's relation graph, including offline history. */
export interface RetainedSubsessionSummary extends HostedSessionSummary {
	readonly relation: SpawnRelationV1;
	readonly sessionFile?: string;
}

export interface SubsessionGraphChild extends HostedSessionSummary {
	readonly relation?: SpawnRelationV1;
	readonly sessionFile?: string;
}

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
	readonly relation?: SpawnRelationV1;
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

function normalizeWorktreeTarget(value: SubsessionSpawnInput["worktree"]): boolean | { name?: string } | undefined {
	if (value === undefined || value === false) return undefined;
	if (value === true) return true;
	if (!isRecord(value) || Object.keys(value).some(key => key !== "name"))
		throw new SubsessionError("invalid_input", "worktree must be a boolean or an object with an optional name.");
	if (value.name === undefined) return {};
	const name = text(value.name as string, 256, "worktree.name").trim();
	return { name };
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
	readonly #sessionManager?: CreateAgentSessionOptions["sessionManager"];
	readonly #agentDir?: string;
	readonly #mayPersistChildren: boolean;
	readonly #children = new Map<string, ChildRecord>();
	readonly #retained = new Map<string, RetainedSubsessionSummary>();
	readonly #linkIds = new Set<string>();
	#retainedLoadStart = 0;
	#publishedRetainedLoadStart = 0;
	readonly #rosterListeners = new Set<() => void>();
	readonly #spawns = new Map<
		string,
		{ digest: string; request: SubsessionSpawnInput; result?: Promise<SubsessionReceipt> }
	>();
	#disposed = false;
	#disposal: Promise<readonly SubsessionReceipt[]> | undefined;

	/** Parent agent-directory scope; the generated attach command must select this broker. */
	get agentDir(): string | undefined {
		return this.#agentDir;
	}

	constructor(
		authority: SubsessionParentAuthority,
		connection: SubsessionParentConnection,
		options: Pick<CreateAgentSessionOptions, "sessionManager" | "allowPersistedChildren"> & {
			jobs?: { manager: AsyncJobManager; ownerId: string };
			agentDir?: string;
		},
	) {
		this.#jobs = options.jobs;
		this.#authority = authority;
		this.#connection = connection;
		this.#sessionManager = options.sessionManager;
		this.#agentDir = options.agentDir;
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
		const worktree = normalizeWorktreeTarget(input.worktree);
		const request: SubsessionSpawnInput = {
			requestKey: text(input.requestKey, 256, "requestKey"),
			prompt: text(input.prompt, 1_000_000, "prompt"),
			...(input.label === undefined ? {} : { label: text(input.label, 256, "label") }),
			...(input.cwd === undefined ? {} : { cwd: text(input.cwd, 4096, "cwd") }),
			...(input.model === undefined ? {} : { model: text(input.model, 256, "model") }),
			...(input.profile === undefined ? {} : { profile: text(input.profile, 256, "profile") }),
			...(worktree === undefined ? {} : { worktree }),
			...(input.spawningToolCallId === undefined
				? {}
				: { spawningToolCallId: text(input.spawningToolCallId, 256, "spawningToolCallId") }),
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
				if (child.relation !== undefined && isSpawnRelationV1(child.relation))
					this.#recordParentLink(child.relation);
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

	/** Retained relation children that are not currently live in this process. */
	retainedRoster(): readonly RetainedSubsessionSummary[] {
		const live = new Set(
			[...this.#children.values()]
				.filter(record => record.hostState !== "closed")
				.map(record => record.child.sessionId),
		);
		return [...this.#retained.values()]
			.filter(record => !live.has(record.sessionId))
			.map(record => ({
				sessionId: record.sessionId,
				label: record.label,
				cwd: record.cwd,
				hostState: record.hostState,
				relation: cloneSpawnRelation(record.relation),
				...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
			}));
	}

	/** Synchronous parent→child graph from durable parent links, live children and cached retention. */
	knownChildLinks(): readonly SubsessionGraphChild[] {
		const bySession = new Map<string, SubsessionGraphChild>();
		for (const relation of readSubsessionLinks(this.#sessionManager?.getEntries() ?? [])) {
			bySession.set(relation.childSessionId, {
				sessionId: relation.childSessionId,
				label: relation.label ?? "Hosted session",
				cwd: relation.workspace.cwd,
				hostState: "offline",
				relation,
			});
		}
		for (const record of this.#retained.values())
			bySession.set(record.sessionId, {
				sessionId: record.sessionId,
				label: record.label,
				cwd: record.cwd,
				hostState: record.hostState,
				relation: cloneSpawnRelation(record.relation),
				...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
			});
		for (const record of this.#children.values()) {
			const relation = record.child.relation;
			const existing = bySession.get(record.child.sessionId);
			if (existing?.sessionFile !== undefined && record.hostState === "closed") {
				bySession.set(record.child.sessionId, {
					...existing,
					label: record.label,
					cwd: record.child.cwd,
					hostState: record.hostState,
					...(relation === undefined ? {} : { relation: cloneSpawnRelation(relation) }),
				});
				continue;
			}
			bySession.set(record.child.sessionId, {
				sessionId: record.child.sessionId,
				label: record.label,
				cwd: record.child.cwd,
				hostState: record.hostState,
				...(relation === undefined ? {} : { relation: cloneSpawnRelation(relation) }),
			});
		}
		return [...bySession.values()]
			.sort(
				(left, right) =>
					(right.relation?.createdAt ?? 0) - (left.relation?.createdAt ?? 0) ||
					left.sessionId.localeCompare(right.sessionId),
			)
			.slice(0, MAX_RETAINED_SPAWN_RELATIONS)
			.sort((left, right) => (left.relation?.createdAt ?? 0) - (right.relation?.createdAt ?? 0));
	}

	/**
	 * Reconcile the durable relation graph from the Broker, appending missing parent
	 * transcript links without ever creating another child, and resolve saved
	 * transcripts read-only (never claiming a writer lock).
	 */
	async loadRetainedChildren(): Promise<readonly RetainedSubsessionSummary[]> {
		if (this.#disposed) return this.retainedRoster();
		const start = ++this.#retainedLoadStart;
		const brokerEntries = new Map<string, { relation: SpawnRelationV1; closeState?: unknown }>();
		if (typeof this.#connection.relations === "function") {
			try {
				await this.#connection.connect();
				this.#connection.assertCurrent();
				const raw = await this.#connection.relations();
				if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.result) || !Array.isArray(raw.result.relations))
					throw new SubsessionError("unavailable", "Retained child relations could not be read.");
				for (const item of raw.result.relations.slice(0, MAX_RETAINED_SPAWN_RELATIONS)) {
					if (!isRecord(item) || !isSpawnRelationV1(item.relation)) continue;
					const relation = cloneSpawnRelation(item.relation);
					brokerEntries.set(relation.relationId, { relation, closeState: item.closeState });
				}
			} catch {
				// Broker reconciliation is best-effort; durable parent links still resolve read-only.
			}
			if (this.#disposed) return this.retainedRoster();
		}
		const linkedEntries = new Map<string, { relation: SpawnRelationV1; closeState?: unknown }>();
		for (const relation of readSubsessionLinks(this.#sessionManager?.getEntries() ?? []))
			linkedEntries.set(relation.relationId, { relation });
		for (const [relationId, entry] of brokerEntries) linkedEntries.set(relationId, entry);
		const selected = [...linkedEntries.values()]
			.sort((left, right) => right.relation.createdAt - left.relation.createdAt)
			.slice(0, MAX_RETAINED_SPAWN_RELATIONS)
			.sort((left, right) => left.relation.createdAt - right.relation.createdAt);
		const scopedInventories = new Map<string, Promise<readonly SessionInfo[]>>();
		const scopedInventory = (cwd: string): Promise<readonly SessionInfo[]> => {
			const key = path.resolve(cwd);
			let inventory = scopedInventories.get(key);
			if (!inventory) {
				inventory = SessionManager.listManagedForResumePickerReadOnly(cwd, this.#agentDir, undefined, [], {
					retainedHeadersOnly: true,
				}).catch(() => []);
				scopedInventories.set(key, inventory);
			}
			return inventory;
		};
		const readEffectiveCwd = createEffectiveCwdReader();
		for (const { relation } of selected) scopedInventory(relation.workspace.cwd);
		let agentInventory: Promise<readonly SessionInfo[]> | undefined;
		const findRetainedSessionFile = async (relation: SpawnRelationV1): Promise<string | undefined> => {
			const scoped = await selectRetainedTranscriptPath(
				await scopedInventory(relation.workspace.cwd),
				relation,
				readEffectiveCwd,
			);
			if (scoped) return scoped;
			// Worktree children keep their transcript in the agent-scoped managed root even
			// after the worktree directory is moved or removed, so resolve by stable ID.
			agentInventory ??= SessionManager.listAll(undefined, this.#agentDir, {
				retainedHeadersOnly: true,
			}).catch(() => []);
			return selectRetainedTranscriptPath(await agentInventory, relation, readEffectiveCwd);
		};
		const next = new Map<string, RetainedSubsessionSummary>();
		const liveChildren = new Map(
			[...this.#children.values()].map(record => [record.child.sessionId, record] as const),
		);
		for (const { relation, closeState } of selected) {
			this.#recordParentLink(relation);
			const live = liveChildren.get(relation.childSessionId);
			if ((live !== undefined && live.hostState !== "closed") || next.has(relation.childSessionId)) continue;
			const sessionFile = await findRetainedSessionFile(relation);
			const hostState: HostedSessionHostState = sessionFile
				? closeState === "closed"
					? "closed"
					: "offline"
				: "unavailable";
			next.set(relation.childSessionId, {
				sessionId: relation.childSessionId,
				label: relation.label ?? "Hosted session",
				cwd: relation.workspace.cwd,
				hostState,
				relation,
				...(sessionFile === undefined ? {} : { sessionFile }),
			});
		}
		if (this.#disposed) return this.retainedRoster();
		if (start > this.#publishedRetainedLoadStart) {
			this.#retained.clear();
			for (const [sessionId, record] of next) this.#retained.set(sessionId, record);
			this.#publishedRetainedLoadStart = start;
			this.#emitRosterChange();
		}
		return this.retainedRoster();
	}

	#recordParentLink(relation: SpawnRelationV1): void {
		const manager = this.#sessionManager;
		if (!manager) return;
		if (!this.#linkIds.has(relation.relationId)) {
			// A near-limit append can retain its entry in memory while throwing before the
			// relation reaches #linkIds. Rescanning whenever the relation is unknown keeps a
			// retry from appending the same subsession_link twice.
			for (const known of readSubsessionLinks(manager.getEntries())) this.#linkIds.add(known.relationId);
		}
		if (this.#linkIds.has(relation.relationId)) return;
		try {
			manager.appendCustomEntry(SUBSESSION_LINK_CUSTOM_TYPE, cloneSpawnRelation(relation));
			this.#linkIds.add(relation.relationId);
		} catch {
			// Reconciliation remains retryable when a transient append is unavailable.
		}
	}

	/** Internal observer view. Never resolve controls by a display label or a session id. */
	focusRoster(): HostedFocusTarget[] {
		return [...this.#children.values()]
			.filter(record => record.hostState !== "closed" || !this.#retained.has(record.child.sessionId))
			.map(record => ({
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

function locatorPlatform(value: string): "win32" | "posix" | undefined {
	if (path.win32.isAbsolute(value) && !path.posix.isAbsolute(value)) return "win32";
	if (path.posix.isAbsolute(value) && !path.win32.isAbsolute(value)) return "posix";
	return undefined;
}

function equivalentLocator(left: string, right: string): boolean {
	const leftPlatform = locatorPlatform(left);
	const rightPlatform = locatorPlatform(right);
	if (leftPlatform !== undefined && rightPlatform !== undefined && leftPlatform !== rightPlatform) return false;
	const platform = leftPlatform === "win32" || rightPlatform === "win32" ? "win32" : process.platform;
	return normalizePathForComparison(left, platform) === normalizePathForComparison(right, platform);
}

function relationProvenanceMatches(candidate: SpawnRelationV1 | undefined, relation: SpawnRelationV1): boolean {
	return (
		candidate !== undefined &&
		candidate.relationId === relation.relationId &&
		candidate.parentSessionId === relation.parentSessionId &&
		candidate.rootSessionId === relation.rootSessionId &&
		candidate.childSessionId === relation.childSessionId &&
		candidate.createdAt === relation.createdAt
	);
}

function relationWorkspaceMatches(cwd: string, relation: SpawnRelationV1): boolean {
	const locators = [relation.workspace.cwd, relation.workspace.worktree?.path].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	return locators.some(locator => equivalentLocator(cwd, locator));
}

type EffectiveCwdReader = (filePath: string) => Promise<string | undefined>;

function createEffectiveCwdReader(): EffectiveCwdReader {
	const cache = new Map<string, Promise<string | undefined>>();
	return filePath => {
		let pending = cache.get(filePath);
		if (!pending) {
			pending = readSessionMetadata([filePath]).then(
				rows => (rows.length === 1 ? rows[0]!.cwd : undefined),
				() => undefined,
			);
			cache.set(filePath, pending);
		}
		return pending;
	};
}

async function selectRetainedTranscriptPath(
	sessions: readonly SessionInfo[],
	relation: SpawnRelationV1,
	readEffectiveCwd: EffectiveCwdReader,
): Promise<string | undefined> {
	const candidates = sessions.filter(session => session.id === relation.childSessionId);
	if (candidates.length === 0) return undefined;
	if (candidates.length === 1) {
		const only = candidates[0]!;
		if (only.spawnProvenance !== undefined) {
			return relationProvenanceMatches(only.spawnProvenance, relation) ? only.path : undefined;
		}
		const cwd = await readEffectiveCwd(only.path);
		return cwd !== undefined && relationWorkspaceMatches(cwd, relation) ? only.path : undefined;
	}
	const proven = candidates.filter(session => relationProvenanceMatches(session.spawnProvenance, relation));
	if (proven.length > 0) return proven.length === 1 ? proven[0]!.path : undefined;
	const unproven = candidates.filter(session => session.spawnProvenance === undefined);
	const workspaceMatches: string[] = [];
	for (const candidate of unproven) {
		const cwd = await readEffectiveCwd(candidate.path);
		if (cwd === undefined) continue;
		if (relationWorkspaceMatches(cwd, relation)) workspaceMatches.push(candidate.path);
	}
	return workspaceMatches.length === 1 ? workspaceMatches[0] : undefined;
}

/** Resolve durable parent transcript links against the read-only managed transcript inventory. */
export async function resolveRetainedTranscriptLinks(
	entries: readonly { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }[],
	agentDir: string | undefined,
): Promise<readonly RetainedSubsessionSummary[]> {
	const links = readSubsessionLinks(entries);
	if (links.length === 0) return [];
	const inventory = await SessionManager.listAll(undefined, agentDir, {
		retainedHeadersOnly: true,
	}).catch(() => []);
	const readEffectiveCwd = createEffectiveCwdReader();
	const resolved: RetainedSubsessionSummary[] = [];
	for (const relation of links) {
		const sessionFile = await selectRetainedTranscriptPath(inventory, relation, readEffectiveCwd);
		resolved.push({
			sessionId: relation.childSessionId,
			label: relation.label ?? "Hosted session",
			cwd: relation.workspace.cwd,
			hostState: sessionFile ? "offline" : "unavailable",
			relation,
			...(sessionFile === undefined ? {} : { sessionFile }),
		});
	}
	return resolved;
}
