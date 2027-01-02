import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { SpawnHostRegistration } from "../broker/endpoint-authority";
import { SdkClientError, SdkPreparedDispatchError } from "../client/client";
import type { PersistentParentBrokerConnection } from "../lifecycle/parent-connection";
import { isSpawnRelationV1, type SpawnRelationV1 } from "../subsession-relation";
import {
	type SubsessionChild,
	SubsessionError,
	type SubsessionParentAuthority,
	type SubsessionSpawnInput,
	type SubsessionTranscriptPage,
	type SubsessionTurn,
} from "../subsession-service";
import type { TurnResultPage } from "../turn-result";
import { type SessionAttachment, type SessionRouter, SessionRouterError } from "./session-router";

type Parent = Pick<
	PersistentParentBrokerConnection,
	| "assertCurrent"
	| "spawn"
	| "reconcileSpawn"
	| "childAuthority"
	| "prepareTurn"
	| "abortSeed"
	| "abortTurn"
	| "closeChild"
>;

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new SubsessionError("unavailable", "Invalid child response.");
	return value as Record<string, unknown>;
}
function result(value: unknown): Record<string, unknown> {
	const response = record(value);
	if (response.ok !== true) throw new SubsessionError("unavailable", "Child request was not confirmed.");
	return record(response.result);
}
function string(value: unknown): string {
	if (typeof value !== "string" || !value) throw new SubsessionError("unavailable", "Missing child correlation.");
	return value;
}
function pinFrom(value: unknown): SpawnHostRegistration {
	const pin = record(value);
	if (!Number.isSafeInteger(pin.endpointGeneration) || !Number.isSafeInteger(pin.pid))
		throw new SubsessionError("unavailable", "Incomplete child host pin.");
	return {
		sessionId: string(pin.sessionId),
		endpointGeneration: pin.endpointGeneration as number,
		pid: pin.pid as number,
		processIncarnation: string(pin.processIncarnation),
		cwd: string(pin.cwd),
		stateRoot: string(pin.stateRoot),
	};
}

async function reconcileSpawn(
	parent: Parent,
	input: SubsessionSpawnInput,
	cwd: string,
): Promise<"closed" | "uncertain"> {
	try {
		const response = result(await parent.reconcileSpawn({ cwd }, input.requestKey, 60_000));
		return response.status === "closed" ? "closed" : "uncertain";
	} catch {
		return "uncertain";
	}
}

async function closeChild(parent: Parent, sessionId: string): Promise<"closed" | "uncertain"> {
	parent.assertCurrent();
	const response = result(await parent.closeChild(sessionId));
	return response.status === "closed" ? "closed" : "uncertain";
}

async function cancelSeed(
	parent: Parent,
	sessionId: string,
	turn: SubsessionTurn,
): Promise<"cancelled" | "already_terminal" | "stale_turn"> {
	parent.assertCurrent();
	let response: Record<string, unknown>;
	try {
		response = result(await parent.abortSeed({ sessionId, commandId: turn.commandId, turnId: turn.turnId }));
	} catch (error) {
		if (error instanceof SdkClientError && error.code === "stale_turn") return "stale_turn";
		throw error;
	}
	if (response.status !== "cancelled" && response.status !== "already_terminal" && response.status !== "stale_turn")
		throw new SubsessionError("unavailable", "Child cancellation was not confirmed.");
	return response.status;
}

/** Trusted callers supply a scoped Router and the SAME enrolled parent socket as the service. */
export class RouterSubsessionParentAuthority implements SubsessionParentAuthority {
	constructor(
		readonly connection: Parent,
		readonly router: SessionRouter,
		readonly cwd: string,
		readonly admitAttachment?: (sessionId: string) => Promise<void>,
	) {}

	async spawn(input: SubsessionSpawnInput, signal?: AbortSignal): Promise<SubsessionChild> {
		this.connection.assertCurrent();
		if (signal?.aborted)
			throw new SubsessionError("aborted", "The spawn was aborted before admission; nothing was dispatched.");
		if (input.model !== undefined || input.profile !== undefined)
			throw new SubsessionError(
				"invalid_input",
				"Hosted children inherit the parent's model and authentication profile.",
			);
		let spawned: Record<string, unknown>;
		const requestedCwd = input.cwd ?? this.cwd;
		try {
			spawned = result(
				await this.connection.spawn(
					{
						task: input.prompt,
						cwd: requestedCwd,
						...(input.worktree === undefined ? {} : { worktree: input.worktree }),
						...(input.label === undefined ? {} : { label: input.label }),
						...(input.spawningToolCallId === undefined ? {} : { toolCallId: input.spawningToolCallId }),
					},
					input.requestKey,
					60_000,
					signal,
				),
			);
		} catch (error) {
			if (error instanceof SdkPreparedDispatchError) {
				if (signal?.aborted)
					throw new SubsessionError("aborted", "The spawn was aborted before admission; nothing was dispatched.");
				throw error;
			}
			if (signal?.aborted) {
				// The request may have reached the Broker before the signal fired. Reconcile the
				// same durable requestKey rather than claiming nothing was dispatched.
				const reconciled = await reconcileSpawn(this.connection, input, requestedCwd);
				if (reconciled === "closed")
					throw new SubsessionError(
						"aborted",
						"The spawn was aborted after dispatch; the exact child was reconciled and closed.",
					);
				throw new SubsessionError(
					"uncertain",
					"The spawn was aborted after dispatch; cleanup could not be confirmed. Retry the same request to reconcile.",
				);
			}
			if (
				error instanceof SdkClientError &&
				(error.code === "terminal_uncertain" || error.code === "uncertain_after_send")
			) {
				const reconciled = await reconcileSpawn(this.connection, input, requestedCwd);
				if (reconciled === "closed")
					throw new SubsessionError(
						"unavailable",
						"The spawn outcome was uncertain; the exact child was reconciled and closed.",
					);
				throw new SubsessionError(
					"uncertain",
					"The spawn outcome is uncertain; cleanup could not be confirmed. Retry the same request to reconcile.",
				);
			}
			throw error;
		}
		const sessionId = string(spawned.sessionId);
		if (spawned.relation !== undefined && !isSpawnRelationV1(spawned.relation))
			throw new SubsessionError("unavailable", "Child relation correlation mismatch.");
		const relation =
			spawned.relation === undefined
				? undefined
				: isSpawnRelationV1(spawned.relation)
					? spawned.relation
					: undefined;
		const seed = record(spawned.seed);
		const initialTurn = {
			clientRef: string(seed.clientRef),
			commandId: string(seed.commandId),
			turnId: string(seed.turnId),
		};
		const lifecycleChild = (cwd: string): SubsessionChild => {
			// Admission already committed lineage and the seed. Retain only Broker
			// lifecycle authority; never adopt a later attachment or replacement pin.
			const unavailable = (): never => {
				throw new SubsessionError("unavailable", "The admitted child has no verified attachment.");
			};
			return {
				sessionId,
				cwd,
				transcriptRef: `session:${sessionId}`,
				initialTurn,
				...(relation === undefined ? {} : { relation }),
				prompt: async () => unavailable(),
				steer: async () => unavailable(),
				result: async () => unavailable(),
				read: async () => unavailable(),
				subscribe: unavailable,
				assertCurrent: unavailable,
				cancelTurn: async turn => {
					if (
						turn.clientRef !== initialTurn.clientRef ||
						turn.commandId !== initialTurn.commandId ||
						turn.turnId !== initialTurn.turnId
					)
						throw new SubsessionError("not_owned", "This parent did not submit that child turn.");
					return await cancelSeed(this.connection, sessionId, initialTurn);
				},
				close: () => closeChild(this.connection, sessionId),
			};
		};
		if (signal?.aborted) return lifecycleChild(input.cwd ?? this.cwd);
		let cwd = input.cwd ?? this.cwd;
		try {
			const pin = pinFrom(result(await this.connection.childAuthority(sessionId)).pin);
			if (signal?.aborted) return lifecycleChild(cwd);
			if (pin.sessionId !== sessionId) throw new SubsessionError("not_owned", "Child pin mismatch.");
			cwd = pin.cwd;
			await this.admitAttachment?.(sessionId);
			if (signal?.aborted) return lifecycleChild(cwd);
			this.connection.assertCurrent();
			await this.router.reconcile();
			if (signal?.aborted) return lifecycleChild(cwd);
			this.connection.assertCurrent();
			const attachment = this.router.pinnedAttachment(pin);
			if (!attachment) throw new SubsessionError("unavailable", "The exact child host is not attached.");
			return new RouterSubsessionChild(this.connection, this.router, attachment, pin, initialTurn, relation);
		} catch (error) {
			if (signal?.aborted) return lifecycleChild(cwd);
			if (error instanceof SubsessionError && error.code === "uncertain") throw error;
			throw new SubsessionError(
				"uncertain",
				"The admitted child is not verified as attached; retry the same request to reconcile.",
			);
		}
	}
}

interface ReadCursor {
	entries: { id: string; text: string }[];
	remote?: string;
	truncated: boolean;
}

function previewContent(value: unknown, body: string): unknown[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const blocks: unknown[] = [];
	let hasText = false;
	for (const raw of value) {
		if (!raw || typeof raw !== "object") continue;
		const part = raw as Record<string, unknown>;
		if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
			blocks.push({
				type: "toolCall",
				id: part.id.slice(0, 512),
				name: part.name.slice(0, 128),
				arguments: {},
			});
			continue;
		}
		if (part.type === "text" && typeof part.text === "string") hasText = true;
	}
	if (!blocks.length) return undefined;
	if (hasText) blocks.unshift({ type: "text", text: body });
	return blocks;
}

function transcriptPreview(entry: { id: string; text: string }, maxBytes: number): { id: string; text: string } {
	const row = record(JSON.parse(entry.text));
	const body = typeof row.body === "string" ? row.body : entry.text;
	const characters = Array.from(body);
	const toolCallId = typeof row.toolCallId === "string" ? row.toolCallId.slice(0, 512) : undefined;
	const toolName = typeof row.toolName === "string" ? row.toolName.slice(0, 128) : undefined;
	const isError = typeof row.isError === "boolean" ? row.isError : undefined;
	const preview = (length: number) => {
		const previewBody = `${characters.slice(0, length).join("")}\n[Transcript entry truncated]`;
		const content = previewContent(row.content, previewBody);
		return {
			id: entry.id,
			text: JSON.stringify({
				role: typeof row.role === "string" ? row.role.slice(0, 64) : "assistant",
				ts: typeof row.ts === "string" ? row.ts.slice(0, 64) : "",
				...(toolCallId ? { toolCallId } : {}),
				...(toolName ? { toolName } : {}),
				...(isError !== undefined ? { isError } : {}),
				...(content ? { content } : {}),
				body: previewBody,
				preview: true,
			}),
		};
	};
	const fits = (length: number) => new TextEncoder().encode(JSON.stringify([preview(length)])).length <= maxBytes;
	if (!fits(0))
		throw new SubsessionError("unavailable", "Transcript entry identity exceeds the requested byte bound.");
	let low = 0;
	let high = characters.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (fits(middle)) low = middle;
		else high = middle - 1;
	}
	return preview(low);
}

/** Attachment grants transport only. Every operation is fenced by the persistent owner's Broker lease. */
class RouterSubsessionChild implements SubsessionChild {
	readonly sessionId: string;
	readonly cwd: string;
	readonly transcriptRef: string;
	readonly #connectionId: string;
	readonly #turns = new Map<string, { wireRef: string; turn?: SubsessionTurn; text?: string; dispatched?: boolean }>();
	#closing = false;
	readonly #steers = new Map<string, { binding: string; wireRef: string }>();
	readonly #cursors = new Map<string, ReadCursor>();

	constructor(
		readonly parent: Parent,
		readonly router: SessionRouter,
		readonly attachment: SessionAttachment,
		readonly pin: SpawnHostRegistration,
		readonly initialTurn: SubsessionTurn,
		readonly relation?: SpawnRelationV1,
	) {
		this.sessionId = pin.sessionId;
		this.cwd = pin.cwd;
		this.transcriptRef = `session:${pin.sessionId}`;
		this.#connectionId = string(attachment.connectionId);
		this.#turns.set(initialTurn.clientRef, { wireRef: initialTurn.clientRef, turn: initialTurn });
	}

	#assertAttachment(): void {
		this.parent.assertCurrent();
		if (
			this.router.pinnedAttachment(this.pin) !== this.attachment ||
			!this.attachment.isCurrent() ||
			this.attachment.connectionId !== this.#connectionId
		)
			throw new SubsessionError("not_owned", "The child attachment was replaced; ownership cannot be adopted.");
	}
	#assertPin(value: unknown): void {
		if (JSON.stringify(pinFrom(value)) !== JSON.stringify(this.pin))
			throw new SubsessionError("not_owned", "Child host authority changed.");
	}
	#assertNotClosing(): void {
		if (this.#closing) throw new SubsessionError("closed", "The child is closing.");
	}
	async #authorize(): Promise<void> {
		this.#assertAttachment();
		this.#assertPin(result(await this.parent.childAuthority(this.sessionId)).pin);
		this.#assertAttachment();
	}
	async #request(
		frame: Record<string, unknown>,
		options?: { turn?: boolean; onDispatch?: () => void },
	): Promise<Record<string, unknown>> {
		const turn = options?.turn === true;
		if (turn) this.#assertNotClosing();
		await this.#authorize();
		if (turn) this.#assertNotClosing();
		const response = await this.router.request(this.sessionId, frame, this.attachment.generation, this.attachment, {
			beforeDispatch: () => {
				this.#assertAttachment();
				if (turn) this.#assertNotClosing();
			},
			...(options?.onDispatch ? { onDispatch: () => options.onDispatch?.() } : {}),
			...(turn
				? {
						dispatchFence: async (dispatch: () => Promise<Record<string, unknown>>) => {
							// Re-observe the Broker's close barrier at the dispatch boundary so an
							// authorization that raced close initiation cannot still send the turn.
							await this.#authorize();
							this.#assertNotClosing();
							return await dispatch();
						},
					}
				: {}),
		});
		this.#assertAttachment();
		return response;
	}
	#owned(turn: SubsessionTurn): string {
		const owned = this.#turns.get(turn.clientRef);
		if (!owned?.turn || owned.turn.commandId !== turn.commandId || owned.turn.turnId !== turn.turnId)
			throw new SubsessionError("not_owned", "This parent did not submit that child turn.");
		return owned.wireRef;
	}
	async #reconcilePrompt(
		clientRef: string,
		reserved: { wireRef: string; turn?: SubsessionTurn; text?: string; dispatched?: boolean },
	): Promise<SubsessionTurn | undefined> {
		const response = result(
			await this.#request({
				type: "query_request",
				query: "turn.result",
				input: { kind: "prompt", clientRef: reserved.wireRef },
			}),
		);
		const status = String(response.status);
		if (status === "unknown") return undefined;
		if (!["admitted", "accepted", "in_flight", "terminal_ok", "failed"].includes(status))
			throw new SubsessionError("unavailable", "Invalid child result status.");
		if (response.clientRef !== undefined && string(response.clientRef) !== reserved.wireRef)
			throw new SubsessionError("unavailable", "Child result correlation mismatch.");
		if (status === "admitted")
			throw new SdkClientError("uncertain_after_send", "Prompt preflight is still pending; retry after it settles.");
		if (status === "failed" && response.acceptedAt === undefined) {
			if (this.#turns.get(clientRef) === reserved) this.#turns.delete(clientRef);
			const failure =
				response.error && typeof response.error === "object" && !Array.isArray(response.error)
					? (response.error as { message?: unknown })
					: undefined;
			throw new SubsessionError(
				"prompt_rejected",
				typeof failure?.message === "string" && failure.message
					? failure.message
					: "The child rejected the prompt before it was accepted; submit it again.",
			);
		}
		const turn = {
			clientRef,
			commandId: string(response.commandId),
			turnId: string(response.turnId),
		};
		reserved.turn = turn;
		return turn;
	}
	async prompt(text: string, clientRef: string, expected?: SubsessionTurn | null): Promise<SubsessionTurn> {
		this.#assertNotClosing();
		if (expected !== undefined && expected !== null) this.#owned(expected);
		await this.#authorize();
		this.#assertNotClosing();
		const existing = this.#turns.get(clientRef);
		if (existing && existing.text !== text)
			throw new SubsessionError("idempotency_conflict", "Prompt reference already used.");
		if (existing?.turn) return existing.turn;
		if (existing) {
			const reconciled = await this.#reconcilePrompt(clientRef, existing);
			if (reconciled) return reconciled;
			if (existing.dispatched)
				throw new SdkClientError(
					"uncertain_after_send",
					"Prompt delivery is unconfirmed; the host no longer retains a result for this reference.",
				);
		}
		let reserved = existing;
		if (!reserved) {
			const prepared = result(await this.parent.prepareTurn(this.sessionId, clientRef));
			this.#assertPin(prepared.pin);
			reserved = { wireRef: string(prepared.clientRef), text };
			this.#turns.set(clientRef, reserved);
		}
		let response: Record<string, unknown>;
		try {
			response = result(
				await this.#request(
					{
						type: "control_request",
						operation: "turn.prompt",
						input: {
							text,
							clientRef: reserved.wireRef,
							...(expected === undefined
								? {}
								: {
										expectedSdkRunToken:
											expected === null ? null : `${expected.commandId}:${expected.turnId}`,
									}),
						},
					},
					{
						turn: true,
						onDispatch: () => {
							reserved.dispatched = true;
						},
					},
				),
			);
		} catch (error) {
			if (error instanceof SdkClientError && error.code === "client_ref_conflict") {
				const reconciled = await this.#reconcilePrompt(clientRef, reserved);
				if (reconciled) return reconciled;
				throw error;
			}
			if (
				!(error instanceof SdkPreparedDispatchError) &&
				((error instanceof SdkClientError && error.code === "uncertain_after_send") ||
					(error instanceof SessionRouterError && error.phase === "ambiguous"))
			) {
				reserved.dispatched = true;
				const reconciled = await this.#reconcilePrompt(clientRef, reserved);
				if (reconciled) return reconciled;
				throw new SdkClientError(
					"uncertain_after_send",
					"Prompt delivery is unconfirmed; the host no longer retains a result for this reference.",
				);
			}
			throw error;
		}
		const turn = { clientRef, commandId: string(response.commandId), turnId: string(response.turnId) };
		reserved.turn = turn;
		return turn;
	}
	async steer(text: string, clientRef: string, expected: SubsessionTurn): Promise<"queued" | "acknowledged"> {
		this.#assertNotClosing();
		this.#owned(expected);
		const binding = JSON.stringify([text, expected.commandId, expected.turnId]);
		let steer = this.#steers.get(clientRef);
		if (steer && steer.binding !== binding)
			throw new SubsessionError("idempotency_conflict", "Steer reference already used for different input.");
		if (!steer) {
			if (this.#steers.size >= 1024) throw new SubsessionError("capacity", "Child retained steer limit reached.");
			steer = { binding, wireRef: randomUUID() };
			this.#steers.set(clientRef, steer);
		}
		const response = result(
			await this.#request(
				{
					type: "control_request",
					operation: "turn.steer",
					input: {
						text,
						clientRef: steer.wireRef,
						expectedSdkRunToken: `${expected.commandId}:${expected.turnId}`,
					},
				},
				{ turn: true },
			),
		);
		if (response.accepted !== true) {
			if (response.status === "rejected") {
				const failure =
					response.error && typeof response.error === "object" && !Array.isArray(response.error)
						? (response.error as { message?: unknown })
						: undefined;
				throw new SubsessionError(
					"prompt_rejected",
					typeof failure?.message === "string" && failure.message ? failure.message : "Child steer was rejected.",
				);
			}
			if (response.status === "uncertain" || response.status === "unknown")
				throw new SubsessionError(
					"uncertain",
					"Child steer outcome is uncertain; retry the same request to reconcile.",
				);
			throw new SubsessionError("unavailable", "Child steer was not accepted.");
		}
		return response.status === "acknowledged" ? "acknowledged" : "queued";
	}
	async result(turn: SubsessionTurn): Promise<TurnResultPage> {
		const wireRef = this.#owned(turn);
		const response = result(
			await this.#request({
				type: "query_request",
				query: "turn.result",
				input: { kind: "prompt", clientRef: wireRef },
			}),
		);
		if (
			(response.clientRef !== undefined && response.clientRef !== wireRef) ||
			(response.commandId !== undefined && response.commandId !== turn.commandId) ||
			(response.turnId !== undefined && response.turnId !== turn.turnId)
		)
			throw new SubsessionError("unavailable", "Child result correlation mismatch.");
		if (!["unknown", "admitted", "accepted", "in_flight", "terminal_ok", "failed"].includes(String(response.status)))
			throw new SubsessionError("unavailable", "Invalid child result status.");
		return { ...response, clientRef: turn.clientRef } as unknown as TurnResultPage;
	}
	async read(input: { cursor?: string; limit: number; maxBytes: number }): Promise<SubsessionTranscriptPage> {
		await this.#authorize();
		let pending = input.cursor === undefined ? undefined : this.#cursors.get(input.cursor);
		if (input.cursor !== undefined && !pending)
			throw new SubsessionError("invalid_input", "Unknown child transcript cursor.");
		if (!pending || pending.entries.length === 0) {
			const response = await this.#request({
				type: "query_request",
				query: "transcript.list",
				...(pending?.remote ? { cursor: pending.remote } : {}),
			});
			if (response.ok !== true)
				throw new SubsessionError("unavailable", "Transcript retention or cursor unavailable; restart the read.");
			const page = record(response.page);
			if (!Array.isArray(page.items)) throw new SubsessionError("unavailable", "Invalid child transcript page.");
			pending = {
				entries: page.items.map(item => {
					const entry = record(item);
					return { id: string(entry.id), text: JSON.stringify(entry) };
				}),
				remote: typeof page.continuationCursor === "string" ? page.continuationCursor : undefined,
				truncated: page.preview === true,
			};
		}
		const entries: { id: string; text: string }[] = [];
		let offset = 0;
		while (offset < pending.entries.length && entries.length < input.limit) {
			const entry = pending.entries[offset]!;
			if (new TextEncoder().encode(JSON.stringify([...entries, entry])).length > input.maxBytes) break;
			entries.push(entry);
			offset++;
		}
		if (entries.length === 0 && pending.entries.length > 0) {
			entries.push(transcriptPreview(pending.entries[0]!, input.maxBytes));
			offset = 1;
			pending.truncated = true;
		}
		const more = offset < pending.entries.length || pending.remote !== undefined;
		let cursor: string | undefined;
		if (more) {
			const consumedCursor = input.cursor;
			const reusesConsumedCursor = consumedCursor !== undefined && this.#cursors.has(consumedCursor);
			if (!reusesConsumedCursor && this.#cursors.size >= 256)
				throw new SubsessionError("capacity", "Child transcript cursor limit reached.");
			cursor = randomUUID();
			// Reuse the consumed slot at capacity only after the next page was fetched
			// successfully; a failed fetch above leaves the consumed cursor intact.
			if (reusesConsumedCursor) this.#cursors.delete(consumedCursor);
			this.#cursors.set(cursor, { ...pending, entries: pending.entries.slice(offset) });
		}
		if (input.cursor !== undefined && this.#cursors.has(input.cursor) && input.cursor !== cursor)
			this.#cursors.delete(input.cursor);
		return { entries, ...(cursor ? { cursor } : {}), truncated: more || pending.truncated, retentionGap: false };
	}
	assertCurrent(): void {
		this.#assertAttachment();
	}
	subscribe(listener: (event?: AgentEvent) => void): () => void {
		this.#assertAttachment();
		return this.router.subscribeAttachment(this.attachment, frame => {
			if (!frame) return listener();
			this.#assertAttachment();
			const event = frame.body.event as AgentEvent | undefined;
			listener(event?.type === frame.name ? event : undefined);
		});
	}
	async cancelTurn(turn: SubsessionTurn): Promise<"cancelled" | "already_terminal" | "stale_turn"> {
		const wireRef = this.#owned(turn);
		await this.#authorize();
		const input = { sessionId: this.sessionId, commandId: turn.commandId, turnId: turn.turnId };
		let response: Record<string, unknown>;
		try {
			response = result(
				await (turn.clientRef === this.initialTurn.clientRef
					? this.parent.abortSeed(input)
					: this.parent.abortTurn({ ...input, clientRef: wireRef })),
			);
		} catch (error) {
			if (error instanceof SdkClientError && error.code === "stale_turn") return "stale_turn";
			throw error;
		}
		if (response.status !== "cancelled" && response.status !== "already_terminal" && response.status !== "stale_turn")
			throw new SubsessionError("unavailable", "Child cancellation was not confirmed.");
		return response.status;
	}
	async close(): Promise<"closed" | "uncertain"> {
		this.#closing = true;
		return await closeChild(this.parent, this.sessionId);
	}
}
