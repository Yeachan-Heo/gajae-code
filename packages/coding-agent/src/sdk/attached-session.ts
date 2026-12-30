import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@gajae-code/agent-core";
import { isRecord, logger } from "@gajae-code/utils";
import { ensureBroker } from "./broker/ensure";
import { cancellableSleep } from "./broker/startup-budget";
import { readSdkBrokerDiscovery, SdkClient, SdkClientError } from "./client";
import { createBrokerSessionLifecycleService } from "./lifecycle/broker-client";
import type { SessionLifecycleService } from "./lifecycle/service";
import {
	EXPECTED_SDK_RUN_TOKEN_PATTERN,
	TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY,
} from "./protocol/terminal-abort-contract";
import {
	type SessionAttachment,
	SessionRouter,
	type SessionRouterDeps,
	SessionRouterError,
	type SessionRouterFrame,
} from "./router";
import { SESSION_REQUEST_TIMEOUT_MS } from "./session-reconnect";
import { isSpawnRelationV1, relationMatchesChild } from "./subsession-relation";
import type { HostedFocusTarget, SubsessionTurn } from "./subsession-service";
import type { TurnResultPage } from "./turn-result";

export type AttachedConnectionState =
	| "connecting"
	| "attached"
	| "reconnecting"
	| "unavailable"
	| "reopen_required"
	| "closed";

export class AttachedSessionError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly detail?: Record<string, unknown>,
	) {
		super(message);
		this.name = "AttachedSessionError";
	}
}

export interface AttachedSessionTransport {
	query(query: string, input?: Record<string, unknown>, cursor?: string): Promise<Record<string, unknown>>;
	control(
		operation: string,
		input: Record<string, unknown>,
		options?: { confirm?: boolean; idempotencyKey?: string },
	): Promise<Record<string, unknown>>;
	operatorAbort?(
		scope: "turn" | "owned",
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	): Promise<Record<string, unknown>>;
	closeSession(): Promise<Record<string, unknown>>;
}

export interface AttachedSessionOptions {
	agentDir: string;
	sessionId: string;
	controlMode?: boolean;
	pollIntervalMs?: number;
	transport?: AttachedSessionTransport;
	lifecycle?: SessionLifecycleService;
	closeAuthority?: { endpointGeneration: number; endpointIncarnation: string };
	/** Test seam: inject Router dependencies and skip broker autostart. */
	routerDeps?: SessionRouterDeps;
	/** Test seam for the bounded attachment readiness wait after Router.start(). */
	attachmentReadyTimeoutMs?: number;
}

export interface AttachedAskInteraction {
	readonly kind: "ask";
	readonly key: string;
	readonly id: string;
	readonly question: string;
	readonly interaction: "selector" | "custom_editor" | "clarification_editor";
	readonly options: readonly string[];
	readonly selectedOptions: readonly string[];
	readonly multi: boolean;
	readonly controls: readonly { id: string; kind: string; label: string; enabled: boolean }[];
	readonly editor?: { title: string; prefill: string };
	readonly recommendedIndex?: number;
}

export interface AttachedPermissionInteraction {
	readonly kind: "permission";
	readonly key: string;
	readonly id: string;
	readonly toolCall: Record<string, unknown>;
	readonly options: readonly { optionId: string; name: string; kind: string }[];
	readonly expiresAt?: string;
}

export interface AttachedPermissionActionDetails {
	readonly available: boolean;
	readonly toolName: string;
	readonly title?: string;
	readonly inputLines: readonly string[];
}

export interface AttachedGateChoice {
	readonly label: string;
	readonly description?: string;
	readonly value: unknown;
	readonly requiresComments?: boolean;
}

export interface AttachedGateInteraction {
	readonly kind: "gate";
	readonly key: string;
	readonly gateId: string;
	readonly stage: string;
	readonly gateKind: string;
	readonly title: string;
	readonly prompt?: string;
	readonly choices: readonly AttachedGateChoice[];
	readonly schema: Record<string, unknown>;
	readonly multi: boolean;
	readonly allowEmpty: boolean;
}

export type AttachedInteraction = AttachedAskInteraction | AttachedPermissionInteraction | AttachedGateInteraction;

interface ActiveTurn {
	clientRef?: string;
	commandId?: string;
	turnId?: string;
	runToken?: string;
}

function activeTurnExpectedToken(active: ActiveTurn | undefined): string | undefined {
	if (!active) return undefined;
	if (active.runToken) return active.runToken;
	if (active.commandId && active.turnId) return `${active.commandId}:${active.turnId}`;
	return undefined;
}

interface BufferedFrame {
	readonly frame: SessionRouterFrame;
	readonly generation: number;
	readonly current: boolean;
}

interface AnswerAttempt {
	answerJson: string;
	idempotencyKey: string;
}

interface AbortAttempt {
	idempotencyKey: string;
	expectedSdkRunToken?: string;
}

const MAX_TRANSCRIPT_PAGES = 64;
const MAX_PENDING_PAGES = 64;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_ATTACHMENT_READY_TIMEOUT_MS = 15_000;
const MAX_INITIAL_HOSTED_REBINDS = 3;
const INITIAL_SNAPSHOT_RETRY_INITIAL_MS = 200;
const HOST_RECOVERY_RETRY_INITIAL_MS = 100;
const RECOVERY_RETRY_MAX_MS = 2_000;
const ATTACH_LIFECYCLE_ACTOR = { id: "gjc-attach", namespace: "gjc:attach" } as const;

function errorFromRecord(
	error: unknown,
	fallbackCode = "request_failed",
	fallbackMessage = "SDK request failed.",
): AttachedSessionError | SessionRouterError {
	if (error instanceof AttachedSessionError) return error;
	if (error instanceof SessionRouterError) return error;
	const record = isRecord(error) ? error : {};
	const code = typeof record.code === "string" ? record.code : fallbackCode;
	const message = typeof record.message === "string" && record.message.length > 0 ? record.message : fallbackMessage;
	return new AttachedSessionError(code, message);
}

function isRetryableInitialSnapshotError(error: unknown): boolean {
	if (error instanceof SessionRouterError) return true;
	if (error instanceof SdkClientError) {
		return (
			error.code === "timeout" ||
			error.code === "unavailable" ||
			error.code === "uncertain_after_send" ||
			error.code === "connection_closed"
		);
	}
	if (!(error instanceof AttachedSessionError)) return false;
	return (
		error.code === "ambiguous" ||
		error.code === "timeout" ||
		error.code === "unavailable" ||
		error.code === "uncertain_after_send" ||
		error.code === "connection_closed" ||
		error.code === "session_unavailable"
	);
}

function isDefinitiveHostedAuthorityError(error: unknown): boolean {
	return (
		error instanceof AttachedSessionError &&
		(error.code === "session_unavailable" ||
			error.code === "not_hosted_child" ||
			error.detail?.certainty === "terminal")
	);
}

function isUnresolvedAbortError(error: unknown): boolean {
	if (error instanceof AttachedSessionError) {
		return (
			error.code === "ambiguous" ||
			error.code === "terminal_uncertain" ||
			error.code === "timeout" ||
			error.code === "uncertain_after_send"
		);
	}
	if (error instanceof SdkClientError) {
		return error.code === "timeout" || error.code === "uncertain_after_send";
	}
	return error instanceof SessionRouterError;
}

function responseFailure(
	response: Record<string, unknown>,
	fallbackCode = "request_failed",
): AttachedSessionError | SessionRouterError | undefined {
	if (response.ok !== false) return undefined;
	return errorFromRecord(response.error, fallbackCode, `SDK ${fallbackCode}.`);
}

function resultRecord(response: Record<string, unknown>): Record<string, unknown> {
	return isRecord(response.result) ? response.result : response;
}

function pageRecord(response: Record<string, unknown>): Record<string, unknown> | undefined {
	if (isRecord(response.page)) return response.page;
	const result = resultRecord(response);
	if (isRecord(result.page)) return result.page;
	if (Array.isArray(result.items)) return result;
	return undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const value = record[key];
	return isRecord(value) ? value : undefined;
}

function agentEventFromFrame(frame: SessionRouterFrame): AgentEvent | undefined {
	const event = isRecord(frame.body.event) ? frame.body.event : frame.body;
	if (typeof event.type !== "string") return undefined;
	return event as unknown as AgentEvent;
}

function parseCheckpoint(response: Record<string, unknown>): {
	checkpointToken?: string;
	revision?: number;
	generation?: number;
	seq?: number;
	idle?: boolean;
	gap?: boolean;
} {
	const result = resultRecord(response);
	const checkpoint = recordField(result, "checkpoint") ?? result;
	const checkpointToken =
		stringField(result, "checkpointToken") ??
		stringField(result, "checkpoint_token") ??
		stringField(checkpoint, "checkpointToken");
	const gap = result.gap !== undefined || checkpoint.gap !== undefined;
	return {
		checkpointToken,
		revision: numberField(checkpoint, "revision"),
		generation: numberField(checkpoint, "generation"),
		seq: numberField(checkpoint, "seq"),
		idle: typeof checkpoint.idle === "boolean" ? checkpoint.idle : undefined,
		gap,
	};
}

function parseRunState(info: Record<string, unknown>): {
	running?: boolean;
	failed?: boolean;
	activeSdkRunToken?: string;
} {
	const run = recordField(info, "run");
	const status = stringField(info, "status") ?? (run ? stringField(run, "status") : undefined);
	const runState = run ? stringField(run, "state") : undefined;
	const streaming = typeof info.streaming === "boolean" ? info.streaming : undefined;
	const failed = status === "failed" || status === "error" || info.lastError !== undefined;
	const token = run ? stringField(run, "activeSdkRunToken") : undefined;
	const activeSdkRunToken = token !== undefined && EXPECTED_SDK_RUN_TOKEN_PATTERN.test(token) ? token : undefined;
	const tokenField = activeSdkRunToken === undefined ? {} : { activeSdkRunToken };
	if (streaming === true) return { running: true, failed: false, ...tokenField };
	if (runState === "running" || runState === "compacting" || runState === "retrying" || runState === "settling")
		return { running: true, failed: false, ...tokenField };
	if (runState === "idle" || status === "idle") return { running: false, failed, ...tokenField };
	return { running: undefined, failed, ...tokenField };
}

function parseAskInteraction(item: Record<string, unknown>): AttachedAskInteraction | undefined {
	const id = stringField(item, "id");
	if (!id) return undefined;
	const question = stringField(item, "question") ?? "";
	const interaction =
		item.interaction === "custom_editor" || item.interaction === "clarification_editor"
			? item.interaction
			: "selector";
	const options = Array.isArray(item.options)
		? item.options.filter((option): option is string => typeof option === "string")
		: [];
	const selectedOptions = Array.isArray(item.selectedOptions)
		? item.selectedOptions.filter((option): option is string => typeof option === "string")
		: [];
	const controls: { id: string; kind: string; label: string; enabled: boolean }[] = [];
	if (Array.isArray(item.controls)) {
		for (const control of item.controls) {
			if (!isRecord(control)) continue;
			const controlId = stringField(control, "id");
			if (!controlId) continue;
			controls.push({
				id: controlId,
				kind: stringField(control, "kind") ?? "navigation",
				label: stringField(control, "label") ?? controlId,
				enabled: control.enabled !== false,
			});
		}
	}
	const editor = recordField(item, "editor");
	const recommendedIndex = numberField(item, "recommendedIndex");
	return {
		kind: "ask",
		key: `ask:${id}`,
		id,
		question,
		interaction,
		options,
		selectedOptions,
		multi: item.multi === true,
		controls,
		...(editor
			? {
					editor: {
						title: stringField(editor, "title") ?? "Answer",
						prefill: stringField(editor, "prefill") ?? "",
					},
				}
			: {}),
		...(recommendedIndex === undefined ? {} : { recommendedIndex }),
	};
}

function parsePermissionInteraction(item: Record<string, unknown>): AttachedPermissionInteraction | undefined {
	const id = stringField(item, "id");
	if (!id) return undefined;
	const toolCall = recordField(item, "toolCall") ?? {};
	const options: { optionId: string; name: string; kind: string }[] = [];
	if (Array.isArray(item.options)) {
		for (const option of item.options) {
			if (!isRecord(option)) continue;
			const optionId = stringField(option, "optionId");
			if (!optionId) continue;
			options.push({
				optionId,
				name: stringField(option, "name") ?? optionId,
				kind: stringField(option, "kind") ?? "",
			});
		}
	}
	return {
		kind: "permission",
		key: `permission:${id}`,
		id,
		toolCall,
		options,
		...(stringField(item, "expiresAt") ? { expiresAt: stringField(item, "expiresAt") } : {}),
	};
}

function permissionContentText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const entry of content) {
		if (!isRecord(entry)) continue;
		const direct = stringField(entry, "text");
		if (direct) {
			texts.push(direct);
			continue;
		}
		const nested = isRecord(entry.content) ? stringField(entry.content, "text") : undefined;
		if (nested) texts.push(nested);
	}
	return texts.join("\n");
}

function permissionInputLines(rawInput: unknown): string[] {
	if (rawInput === undefined || rawInput === null) return [];
	if (typeof rawInput === "string") return rawInput.length === 0 ? [] : rawInput.split(/\r\n|\r|\n/u);
	if (isRecord(rawInput)) {
		const keys = Object.keys(rawInput);
		if (keys.length === 0) return [];
		if (
			keys.length === 1 &&
			keys[0] === "command" &&
			typeof rawInput.command === "string" &&
			rawInput.command.length > 0
		) {
			return rawInput.command.split(/\r\n|\r|\n/u).map((line, index) => (index === 0 ? `$ ${line}` : line));
		}
	}
	try {
		const encoded = JSON.stringify(rawInput, null, 2);
		return typeof encoded === "string" && encoded.length > 0 ? encoded.split(/\r?\n/u) : [];
	} catch {
		return [String(rawInput)];
	}
}

export function attachedPermissionActionDetails(
	interaction: AttachedPermissionInteraction,
): AttachedPermissionActionDetails {
	const toolCall = interaction.toolCall;
	const toolName =
		stringField(toolCall, "toolName") ?? stringField(toolCall, "name") ?? stringField(toolCall, "kind") ?? "tool";
	const rawTitle = typeof toolCall.title === "string" ? toolCall.title : "";
	const title = rawTitle.trim().length > 0 ? rawTitle : undefined;
	let inputLines = permissionInputLines(toolCall.rawInput);
	if (inputLines.length === 0) inputLines = permissionInputLines(toolCall.arguments);
	if (inputLines.length === 0) {
		const contentText = permissionContentText(toolCall.content);
		if (contentText.length > 0) inputLines = contentText.split(/\r\n|\r|\n/u);
	}
	const hasInput = inputLines.some(line => line.trim().length > 0);
	return {
		available: title !== undefined || hasInput,
		toolName,
		...(title === undefined ? {} : { title }),
		inputLines,
	};
}

function decisionRequiresComments(schema: Record<string, unknown>, decision: string): boolean {
	const branches = Array.isArray(schema.anyOf) ? schema.anyOf : [];
	for (const branch of branches) {
		if (!isRecord(branch)) continue;
		const properties = recordField(branch, "properties");
		const decisionSchema = properties ? recordField(properties, "decision") : undefined;
		if (!decisionSchema) continue;
		const matches =
			(typeof decisionSchema.const === "string" && decisionSchema.const === decision) ||
			(Array.isArray(decisionSchema.enum) && decisionSchema.enum.includes(decision));
		if (!matches) continue;
		const required = Array.isArray(branch.required) ? branch.required : [];
		if (required.includes("comments")) return true;
	}
	return false;
}

function withCommentRequirement(schema: Record<string, unknown>, choice: AttachedGateChoice): AttachedGateChoice {
	const decision =
		isRecord(choice.value) && typeof choice.value.decision === "string" ? choice.value.decision : undefined;
	return decision && decisionRequiresComments(schema, decision) ? { ...choice, requiresComments: true } : choice;
}

function gateChoices(schema: Record<string, unknown>, rawOptions: unknown): AttachedGateChoice[] {
	const rawChoices: AttachedGateChoice[] = [];
	if (Array.isArray(rawOptions)) {
		for (const option of rawOptions) {
			if (!isRecord(option)) continue;
			const label = stringField(option, "label");
			if (!label) continue;
			rawChoices.push({
				label,
				...(stringField(option, "description") ? { description: stringField(option, "description") } : {}),
				value: option.value,
			});
		}
	}
	const properties = recordField(schema, "properties");
	const decisionSchema = properties ? recordField(properties, "decision") : undefined;
	const decisionEnum = Array.isArray(decisionSchema?.enum) ? decisionSchema.enum : [];
	if (decisionEnum.length > 0) {
		const byDecision = new Map<string, AttachedGateChoice>();
		const enumDecisions = new Set<string>();
		for (const value of decisionEnum) if (typeof value === "string") enumDecisions.add(value);
		for (const choice of rawChoices) {
			if (isRecord(choice.value) && typeof choice.value.decision === "string") {
				byDecision.set(choice.value.decision, choice);
			}
		}
		const merged: AttachedGateChoice[] = [];
		for (const decision of enumDecisions) {
			const existing = byDecision.get(decision);
			merged.push(
				withCommentRequirement(
					schema,
					existing ?? {
						label: decision,
						value: { decision },
					},
				),
			);
		}
		for (const choice of rawChoices) {
			const decision =
				isRecord(choice.value) && typeof choice.value.decision === "string" ? choice.value.decision : undefined;
			if (decision === undefined || !enumDecisions.has(decision)) merged.push(choice);
		}
		return merged;
	}
	if (rawChoices.length > 0) return rawChoices;
	if (!properties) return [];
	const selected = recordField(properties, "selected");
	const itemSchema = selected ? recordField(selected, "items") : undefined;
	const labels = Array.isArray(itemSchema?.enum)
		? itemSchema.enum.filter((value): value is string => typeof value === "string")
		: Array.isArray(selected?.enum)
			? selected.enum.filter((value): value is string => typeof value === "string")
			: [];
	if (labels.length > 0) {
		return labels.map(label => ({
			label,
			value: { selected: [label], other: false, action: "answer" },
		}));
	}
	return [];
}

function selectedSchemaNodes(schema: Record<string, unknown>): Record<string, unknown>[] {
	const nodes: Record<string, unknown>[] = [];
	const properties = recordField(schema, "properties");
	const selected = properties ? recordField(properties, "selected") : undefined;
	if (selected) nodes.push(selected);
	for (const branch of Array.isArray(schema.anyOf) ? schema.anyOf : []) {
		if (!isRecord(branch)) continue;
		const branchProperties = recordField(branch, "properties");
		const branchSelected = branchProperties ? recordField(branchProperties, "selected") : undefined;
		if (branchSelected) nodes.push(branchSelected);
	}
	return nodes;
}

function gateIsMultiSelect(schema: Record<string, unknown>, stageState: Record<string, unknown> | undefined): boolean {
	if (typeof stageState?.multi === "boolean") return stageState.multi;
	const nodes = selectedSchemaNodes(schema);
	if (!nodes.some(node => node.type === "array")) return false;
	return !nodes.some(node => node.maxItems === 1);
}

function gateAllowsEmptySelection(
	schema: Record<string, unknown>,
	stageState: Record<string, unknown> | undefined,
): boolean {
	if (typeof stageState?.allow_empty === "boolean") return stageState.allow_empty;
	return selectedSchemaNodes(schema).some(node => node.minItems === 0);
}

function parseGateInteraction(item: Record<string, unknown>): AttachedGateInteraction | undefined {
	const gateId = stringField(item, "gate_id") ?? stringField(item, "gateId");
	if (!gateId) return undefined;
	const tag = stringField(item, "tag");
	if (tag !== undefined && tag !== "pending") return undefined;
	const schema = recordField(item, "schema") ?? {};
	const context = recordField(item, "context") ?? {};
	const stageState = recordField(context, "stage_state");
	const options = item.options;
	return {
		kind: "gate",
		key: `gate:${gateId}`,
		gateId,
		stage: stringField(item, "stage") ?? "gate",
		gateKind: stringField(item, "kind") ?? "gate",
		title:
			stringField(context, "title") ??
			stringField(item, "title") ??
			`${stringField(item, "stage") ?? "Workflow"} gate`,
		...((stringField(context, "prompt") ?? stringField(item, "prompt"))
			? { prompt: stringField(context, "prompt") ?? stringField(item, "prompt") }
			: {}),
		choices: gateChoices(schema, options),
		schema,
		multi: gateIsMultiSelect(schema, stageState),
		allowEmpty: gateAllowsEmptySelection(schema, stageState),
	};
}

function gateValueForFreeText(schema: Record<string, unknown>, text: string): unknown {
	const properties = recordField(schema, "properties");
	if (properties && isRecord(properties.custom) && properties.other !== undefined) {
		if (isRecord(properties.action)) return { selected: [], other: true, custom: text, action: "answer" };
		return { selected: [], other: true, custom: text };
	}
	return text;
}

export class AttachedSession {
	readonly sessionId: string;
	readonly handle: string;
	readonly target: HostedFocusTarget;

	#agentDir: string;
	#controlMode: boolean;
	#pollIntervalMs: number;
	#transport: AttachedSessionTransport | undefined;
	#lifecycle: SessionLifecycleService | undefined;
	#closeAuthority: { endpointGeneration: number; endpointIncarnation: string } | undefined;
	#closeAuthorityStale = false;
	#authorizedHostedChild: { relationId: string; endpointIncarnation: string } | undefined;
	#routerDeps: SessionRouterDeps | undefined;
	#attachmentReadyTimeoutMs: number;
	#router: SessionRouter | undefined;
	#routerStarted = false;
	#hostRecovery: Promise<void> | undefined;
	#snapshotRecovery: Promise<void> | undefined;
	#recoveryAbort = new AbortController();
	#startInFlight = false;

	#connectionState: AttachedConnectionState = "connecting";
	#disposed = false;
	#label: string;
	#cwd = "";
	#model: string | undefined;
	#attachmentGeneration: number | undefined;
	#generation = 0;

	#transcript: { id: string; text: string }[] = [];
	#historyGap = false;
	#historyGapReason: string | undefined;
	#snapshotInFlight = false;
	#snapshotFlight: Promise<void> | undefined;
	#snapshotDirty = false;
	#snapshotDirtyThrowOnFailure = false;
	#snapshotSelection = 0;
	#snapshotLoaded = false;
	#focusAfterSnapshot = false;
	#bufferedFrames: BufferedFrame[] = [];
	#lastRingGeneration: number | undefined;
	#lastRingSeq = 0;

	#running = false;
	#lastRunFailed = false;
	#lastTurnStatus: string | undefined;
	#activeTurn: ActiveTurn | undefined;
	#activeTurnEpoch = 0;
	#lastFrameGeneration: number | undefined;

	#pending: AttachedInteraction[] = [];
	#pendingRefreshInFlight: Promise<void> | undefined;
	#pendingRefreshQueued = false;
	#answering = new Map<string, Promise<unknown>>();
	#gateAttempts = new Map<string, AnswerAttempt>();
	#abortAttempts = new Map<"turn" | "owned", AbortAttempt>();

	#pollTimer: ReturnType<typeof setInterval> | undefined;
	#focusListeners = new Set<(event?: AgentEvent) => void>();
	#changeListeners = new Set<() => void>();

	constructor(options: AttachedSessionOptions) {
		this.sessionId = options.sessionId;
		this.handle = `attach:${options.sessionId}`;
		this.#agentDir = options.agentDir;
		this.#controlMode = options.controlMode === true;
		this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.#transport = options.transport;
		this.#lifecycle = options.lifecycle;
		this.#closeAuthority = options.closeAuthority;
		this.#routerDeps = options.routerDeps;
		this.#attachmentReadyTimeoutMs = options.attachmentReadyTimeoutMs ?? DEFAULT_ATTACHMENT_READY_TIMEOUT_MS;
		this.#label = options.sessionId;
		const self = this;
		this.target = {
			get sessionId() {
				return self.sessionId;
			},
			get label() {
				return self.#label;
			},
			get cwd() {
				return self.#cwd;
			},
			get hostState() {
				if (self.#disposed || self.#connectionState === "closed") return "closed" as const;
				if (self.#connectionState === "attached") return "open" as const;
				return "uncertain" as const;
			},
			handle: this.handle,
			turn: {
				clientRef: `attach:${options.sessionId}`,
				commandId: "attach",
				turnId: "attach",
			} satisfies SubsessionTurn,
		};
	}

	get connectionState(): AttachedConnectionState {
		return this.#connectionState;
	}
	get controlMode(): boolean {
		return this.#controlMode;
	}
	get label(): string {
		return this.#label;
	}
	get cwd(): string {
		return this.#cwd;
	}
	get model(): string | undefined {
		return this.#model;
	}
	get historyGap(): boolean {
		return this.#historyGap;
	}
	get historyGapReason(): string | undefined {
		return this.#historyGapReason;
	}
	get running(): boolean {
		return this.#running;
	}
	get pendingCount(): number {
		return this.#pending.length;
	}
	get generation(): number {
		return this.#generation;
	}
	get attachmentGeneration(): number | undefined {
		return this.#attachmentGeneration;
	}

	onChange(listener: () => void): () => void {
		this.#changeListeners.add(listener);
		return () => {
			this.#changeListeners.delete(listener);
		};
	}

	pendingInteractions(): readonly AttachedInteraction[] {
		return this.#pending;
	}

	setControlMode(enabled: boolean): void {
		if (this.#disposed || this.#connectionState === "closed") return;
		if (this.#controlMode === enabled) return;
		this.#controlMode = enabled;
		this.#syncRouterResponderCapabilities();
		this.#emitChange();
	}

	#syncRouterResponderCapabilities(): void {
		const router = this.#router;
		if (!router) return;
		void router
			.updateResponderCapabilities({
				gateResponder: this.#controlMode,
				executionApprovalResponder: this.#controlMode,
			})
			.catch(error => logger.warn(`Attached session responder capability renegotiation failed: ${String(error)}`));
	}

	async start(): Promise<void> {
		if (this.#connectionState !== "connecting") return;
		this.#startInFlight = true;
		try {
			if (!this.#transport) {
				if (!this.#routerDeps) await ensureBroker({ agentDir: this.#agentDir });
				const lifecycle = this.#lifecycle ?? createBrokerSessionLifecycleService(this.#agentDir);
				let hostedChild: { relationId: string; endpointGeneration: number; endpointIncarnation: string };
				try {
					hostedChild = await this.#requireHostedChildAuthority(lifecycle);
				} catch (error) {
					if (
						error instanceof AttachedSessionError &&
						(error.code === "session_unavailable" || error.code === "not_hosted_child")
					)
						this.#connectionState = "unavailable";
					throw error;
				}
				this.#authorizedHostedChild = {
					relationId: hostedChild.relationId,
					endpointIncarnation: hostedChild.endpointIncarnation,
				};
				this.#router = this.#createHostedRouter(hostedChild);
				this.#transport = this.#createRouterTransport();
			}
			let retrySnapshot = false;
			try {
				if (this.#router) await this.#router.start();
				this.#routerStarted = this.#router !== undefined;
				if (this.#router) {
					const attachment = await this.#awaitInitialRouterAttachment();
					this.#attachmentGeneration = attachment.generation;
				}
				this.#connectionState = "attached";
				await this.#refreshInfo({ throwOnFailure: false });
				try {
					await this.refreshSnapshot({ throwOnFailure: true });
				} catch (error) {
					if (!isRetryableInitialSnapshotError(error)) throw error;
					retrySnapshot = true;
					throw error;
				}
				await this.refreshPending().catch(error => {
					logger.warn(`Attached session pending refresh failed: ${String(error)}`);
				});
				this.#startPolling();
				this.#emitChange();
			} catch (error) {
				if (retrySnapshot) {
					// Retain the Router while snapshot recovery is active, but reacquire the
					// idempotent snapshot independently of socket reconnect so a lost reply on
					// an open socket cannot strand attach.
					this.#connectionState = "reconnecting";
					this.#startPolling();
					this.#emitChange();
					this.#startInitialSnapshotRecovery();
					throw error;
				}
				const keepRouter =
					error instanceof AttachedSessionError &&
					error.code === "timeout" &&
					this.#router?.attachmentState(this.sessionId) === "pending";
				this.#recordStartFailureState();
				if (this.#routerStarted && !keepRouter) {
					await this.#router?.stop().catch(() => {});
					this.#routerStarted = false;
				}
				throw error;
			}
		} finally {
			this.#startInFlight = false;
		}
	}

	async #awaitInitialRouterAttachment(): Promise<SessionAttachment> {
		let rebinds = 0;
		for (;;) {
			const router = this.#router;
			if (!router) throw this.#unavailableError();
			let attachment = router.attachment(this.sessionId);
			if (!attachment) {
				if (router.attachmentState(this.sessionId) !== "absent") {
					const ready = await this.#waitForRouterAttachment(router);
					if (ready === "timeout") {
						const late = router.attachment(this.sessionId);
						if (late) {
							attachment = late;
						} else if (router.attachmentState(this.sessionId) !== "absent") {
							throw new AttachedSessionError(
								"timeout",
								`Timed out waiting for SDK session ${this.sessionId} to attach; background retries continue.`,
							);
						}
					} else if (ready !== "absent") {
						attachment = ready;
					}
				}
			}
			if (attachment) return attachment;
			if (this.#router !== router || this.#isInactive()) {
				this.#connectionState = "unavailable";
				throw this.#unavailableError();
			}
			if (rebinds >= MAX_INITIAL_HOSTED_REBINDS) {
				this.#connectionState = "unavailable";
				throw this.#unavailableError();
			}
			const rebound = await this.#rebindInitialHostedRouter(router);
			if (!rebound) {
				this.#connectionState = "unavailable";
				throw this.#unavailableError();
			}
			rebinds += 1;
		}
	}

	/**
	 * Recover the initial startup race where the durable hosted child re-registers
	 * between the authority read and the Router's first index refresh. The Router is
	 * pinned to the incarnation authority proved; only a fresh authority read for
	 * the same durable relation may move that pin.
	 */
	async #rebindInitialHostedRouter(previousRouter: SessionRouter): Promise<boolean> {
		const pinned = this.#authorizedHostedChild;
		const lifecycle = this.#lifecycle ?? createBrokerSessionLifecycleService(this.#agentDir);
		let authority: { relationId: string; endpointGeneration: number; endpointIncarnation: string };
		try {
			authority = await this.#requireHostedChildAuthority(lifecycle);
		} catch (error) {
			if (
				error instanceof AttachedSessionError &&
				(error.code === "session_unavailable" || error.code === "not_hosted_child")
			)
				this.#connectionState = "unavailable";
			throw error;
		}
		if (!pinned || authority.relationId !== pinned.relationId) {
			this.#connectionState = "unavailable";
			throw new AttachedSessionError(
				"not_hosted_child",
				`Session ${this.sessionId} has a conflicting Broker hosted-child relation; attach is refused.`,
			);
		}
		if (authority.endpointIncarnation === pinned.endpointIncarnation) return false;
		this.#router = undefined;
		this.#routerStarted = false;
		await previousRouter
			.stop()
			.catch(error => logger.warn(`Attached session initial rebind stop failed: ${String(error)}`));
		if (this.#isInactive()) return false;
		this.#authorizedHostedChild = {
			relationId: authority.relationId,
			endpointIncarnation: authority.endpointIncarnation,
		};
		this.#closeAuthority = undefined;
		this.#closeAuthorityStale = false;
		const router = this.#createHostedRouter(authority);
		this.#router = router;
		try {
			await router.start();
		} catch (error) {
			if (this.#router === router) {
				this.#router = undefined;
				this.#routerStarted = false;
				await router.stop().catch(() => {});
			}
			throw error;
		}
		if (this.#router !== router) return false;
		this.#routerStarted = true;
		return true;
	}

	#createHostedRouter(hostedChild: {
		relationId: string;
		endpointGeneration: number;
		endpointIncarnation: string;
	}): SessionRouter {
		let router!: SessionRouter;
		router = new SessionRouter({
			agentDir: this.#agentDir,
			observer: true,
			gateResponder: this.#controlMode,
			executionApprovalResponder: this.#controlMode,
			sessionIds: [this.sessionId],
			requiredEndpointIncarnation: hostedChild.endpointIncarnation,
			deps: {
				...this.#routerDeps,
				onFrame: (attachment, frame) => {
					if (this.#router !== router) return;
					try {
						this.ingestFrame(frame, attachment.generation, attachment.isCurrent());
					} catch (error) {
						logger.warn(`Attached session frame handling failed: ${String(error)}`);
					}
				},
				onAttachmentReady: attachment => {
					if (this.#router !== router) return;
					this.receiveAttachment(attachment.generation, false);
				},
				onSessionRemoved: (_attachment, reason) => {
					if (this.#router !== router) return;
					if (reason === "removed") void this.#recoverHostedReplacement();
					else this.markReconnecting();
				},
			},
		});
		return router;
	}

	#recordStartFailureState(): void {
		if (this.#connectionState !== "unavailable") this.#connectionState = "connecting";
	}

	#isInactive(): boolean {
		return this.#disposed || this.#connectionState === "closed";
	}

	#startInitialSnapshotRecovery(): void {
		if (this.#snapshotRecovery) return;
		const recovery = this.#recoverInitialSnapshot().finally(() => {
			if (this.#snapshotRecovery === recovery) this.#snapshotRecovery = undefined;
		});
		this.#snapshotRecovery = recovery;
	}

	async #recoverInitialSnapshot(): Promise<void> {
		let retryDelay = INITIAL_SNAPSHOT_RETRY_INITIAL_MS;
		while (!this.#isInactive() && this.#connectionState === "reconnecting") {
			await cancellableSleep(retryDelay, this.#recoveryAbort.signal);
			if (this.#isInactive() || this.#connectionState !== "reconnecting") return;
			try {
				await this.refreshSnapshot({ throwOnFailure: true });
				if (this.#isInactive() || this.#connectionState !== "reconnecting") return;
				this.#connectionState = "attached";
				this.#startPolling();
				this.#emitFocus(undefined);
				this.#emitChange();
				void this.refreshPending().catch(error => {
					logger.warn(`Attached session pending refresh failed: ${String(error)}`);
				});
				return;
			} catch (error) {
				if (this.#isInactive() || this.#connectionState !== "reconnecting") return;
				if (!isRetryableInitialSnapshotError(error)) {
					logger.warn(`Attached session initial snapshot recovery failed: ${String(error)}`);
					const router = this.#router;
					this.#router = undefined;
					if (router && this.#routerStarted) {
						this.#routerStarted = false;
						await router
							.stop()
							.catch(stopError =>
								logger.warn(`Attached session snapshot failure router stop failed: ${String(stopError)}`),
							);
					}
					if (this.#isInactive()) return;
					this.#connectionState = "unavailable";
					this.#emitFocus(undefined);
					this.#emitChange();
					return;
				}
			}
			retryDelay = Math.min(RECOVERY_RETRY_MAX_MS, retryDelay * 2);
		}
	}

	#recoverHostedReplacement(): Promise<void> {
		if (this.#hostRecovery) return this.#hostRecovery;
		const recovery = (async () => {
			if (this.#isInactive()) return;
			this.markReconnecting();
			let retryDelay = HOST_RECOVERY_RETRY_INITIAL_MS;
			for (;;) {
				if (this.#isInactive()) return;
				const lifecycle = this.#lifecycle ?? createBrokerSessionLifecycleService(this.#agentDir);
				let authority: { relationId: string; endpointGeneration: number; endpointIncarnation: string };
				try {
					authority = await this.#requireHostedChildAuthority(lifecycle);
				} catch (error) {
					if (this.#isInactive()) return;
					if (isDefinitiveHostedAuthorityError(error)) {
						await this.#markReopenRequired();
						return;
					}
					logger.warn(`Attached session host recovery lookup failed; retrying: ${String(error)}`);
					await cancellableSleep(retryDelay, this.#recoveryAbort.signal);
					retryDelay = Math.min(RECOVERY_RETRY_MAX_MS, retryDelay * 2);
					continue;
				}
				if (this.#isInactive()) return;
				if (!this.#authorizedHostedChild || authority.relationId !== this.#authorizedHostedChild.relationId) {
					await this.#markReopenRequired();
					return;
				}
				try {
					await this.#rebindHostedRouter(authority);
					return;
				} catch (error) {
					if (this.#isInactive()) return;
					logger.warn(`Attached session host router rebind failed; retrying: ${String(error)}`);
					this.markReconnecting();
					await cancellableSleep(retryDelay, this.#recoveryAbort.signal);
					retryDelay = Math.min(RECOVERY_RETRY_MAX_MS, retryDelay * 2);
				}
			}
		})();
		const tracked = recovery.finally(() => {
			if (this.#hostRecovery === tracked) this.#hostRecovery = undefined;
		});
		this.#hostRecovery = tracked;
		return tracked;
	}

	async #rebindHostedRouter(authority: {
		relationId: string;
		endpointGeneration: number;
		endpointIncarnation: string;
	}): Promise<void> {
		const previousRouter = this.#router;
		this.#router = undefined;
		if (previousRouter && this.#routerStarted) {
			this.#routerStarted = false;
			await previousRouter
				.stop()
				.catch(error => logger.warn(`Attached session old router stop failed: ${String(error)}`));
		}
		if (this.#isInactive()) return;
		this.#authorizedHostedChild = {
			relationId: authority.relationId,
			endpointIncarnation: authority.endpointIncarnation,
		};
		this.#closeAuthority = undefined;
		this.#closeAuthorityStale = false;
		const router = this.#createHostedRouter(authority);
		this.#router = router;
		try {
			await router.start();
			if (this.#router !== router) return;
			this.#routerStarted = true;
			let attachment = router.attachment(this.sessionId);
			if (!attachment) {
				const ready = await this.#waitForRouterAttachment(router);
				if (ready === "timeout") {
					if (this.#router === router) this.markReconnecting();
					return;
				}
				if (ready === "absent") {
					await this.#markReopenRequired();
					return;
				}
				attachment = ready;
			}
			if (this.#router !== router) return;
			if (this.#connectionState !== "attached" || this.#attachmentGeneration !== attachment.generation)
				this.receiveAttachment(attachment.generation, true);
		} catch (error) {
			if (this.#router === router) {
				this.#router = undefined;
				this.#routerStarted = false;
				await router.stop().catch(() => {});
			}
			throw error;
		}
	}

	async #markReopenRequired(): Promise<void> {
		const router = this.#router;
		this.#router = undefined;
		if (router && this.#routerStarted) {
			this.#routerStarted = false;
			await router.stop().catch(error => logger.warn(`Attached session router stop failed: ${String(error)}`));
		}
		if (this.#isInactive()) return;
		this.#connectionState = "reopen_required";
		this.#running = false;
		this.#emitFocus(undefined);
		this.#emitChange();
	}

	async #requireHostedChildAuthority(
		lifecycle: SessionLifecycleService,
		options: { requireLive?: boolean } = {},
	): Promise<{ relationId: string; endpointGeneration: number; endpointIncarnation: string }> {
		const listed = await lifecycle.list({
			actor: ATTACH_LIFECYCLE_ACTOR,
			capability: "session.list",
			target: { resolveSessionId: this.sessionId },
		});
		if (!listed.ok)
			throw new AttachedSessionError(listed.error.code, listed.error.message, { certainty: listed.certainty });
		if (!("sessions" in listed.result)) {
			throw new AttachedSessionError(
				"malformed_response",
				"Broker returned a scoped result for hosted-child lookup.",
			);
		}
		const rows = listed.result.sessions.filter(session => session.sessionId === this.sessionId);
		if (rows.length === 0) {
			throw new AttachedSessionError(
				"session_unavailable",
				`SDK session ${this.sessionId} is unavailable. Start or resume it first, or check the session id.`,
			);
		}
		if (rows.length !== 1) {
			throw new AttachedSessionError(
				"not_hosted_child",
				`Session ${this.sessionId} has conflicting Broker hosted-child relations; attach is refused.`,
			);
		}
		const row = rows[0]!;
		if (options.requireLive !== false && (row.live !== true || row.terminalUncertain === true)) {
			throw new AttachedSessionError(
				"session_unavailable",
				`SDK session ${this.sessionId} is unavailable. Start or resume it first, or check the session id.`,
			);
		}
		const relation = row.spawnRelation;
		if (relation === undefined || !isSpawnRelationV1(relation) || !relationMatchesChild(relation, this.sessionId)) {
			throw new AttachedSessionError(
				"not_hosted_child",
				`Session ${this.sessionId} has no authoritative Broker hosted-child relation; attach is refused.`,
			);
		}
		if (
			typeof row.endpointGeneration !== "number" ||
			!Number.isSafeInteger(row.endpointGeneration) ||
			row.endpointGeneration <= 0 ||
			typeof row.endpointIncarnation !== "string" ||
			!/^[a-f0-9]{64}$/u.test(row.endpointIncarnation)
		) {
			throw new AttachedSessionError("session_unavailable", "Hosted-child endpoint authority is unavailable.");
		}
		return {
			relationId: relation.relationId,
			endpointGeneration: row.endpointGeneration,
			endpointIncarnation: row.endpointIncarnation,
		};
	}

	#unavailableError(): AttachedSessionError {
		return new AttachedSessionError(
			"session_unavailable",
			`SDK session ${this.sessionId} is unavailable. Start or resume it first, or check the session id.`,
		);
	}

	async #waitForRouterAttachment(router: SessionRouter): Promise<SessionAttachment | "absent" | "timeout"> {
		const deadline = Date.now() + this.#attachmentReadyTimeoutMs;
		for (;;) {
			if (this.#disposed) return "absent";
			const attachment = router.attachment(this.sessionId);
			if (attachment) return attachment;
			if (router.attachmentState(this.sessionId) === "absent") return "absent";
			const remaining = deadline - Date.now();
			if (remaining <= 0) return "timeout";
			await Bun.sleep(Math.min(25, remaining));
		}
	}

	/** Detach from the child. Never aborts its turn or closes its session. */
	async stop(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#pollTimer) {
			clearInterval(this.#pollTimer);
			this.#pollTimer = undefined;
		}
		this.#recoveryAbort.abort();
		this.#snapshotSelection += 1;
		this.#bufferedFrames = [];
		this.#transport = undefined;
		const router = this.#router;
		this.#router = undefined;
		if (router && this.#routerStarted) {
			this.#routerStarted = false;
			await router.stop().catch(error => logger.warn(`Attached session detach failed: ${String(error)}`));
		}
		this.#connectionState = "closed";
		this.#running = false;
		this.#emitChange();
	}

	/** Receiver for Router callbacks and focused tests. */
	receiveAttachment(generation: number, reconnected: boolean): void {
		if (this.#disposed) return;
		const previous = this.#attachmentGeneration;
		if (previous !== undefined && previous !== generation) {
			this.#generation += 1;
			this.#snapshotSelection += 1;
			this.#transcript = [];
			this.#snapshotLoaded = false;
			this.#focusAfterSnapshot = true;
			this.#lastRingGeneration = undefined;
			this.#lastRingSeq = 0;
			this.#bufferedFrames = [];
			this.#replaceActiveTurn(undefined);
			this.#lastTurnStatus = undefined;
			this.#lastRunFailed = false;
			this.#running = false;
			this.#attachmentGeneration = generation;
			this.#connectionState = "attached";
			this.#emitChange();
			void this.#refreshAfterReconnect();
			return;
		}
		const stateBefore = this.#connectionState;
		const wasConnecting = stateBefore === "connecting";
		const wasReconnecting = stateBefore === "reconnecting" || stateBefore === "unavailable" || reconnected;
		this.#attachmentGeneration = generation;
		this.#connectionState = "attached";
		if (wasConnecting && !this.#startInFlight) {
			this.#emitChange();
			this.#emitFocus(undefined);
			this.#startPolling();
			void this.#refreshAfterReconnect();
			return;
		}
		if (wasReconnecting) {
			this.#connectionState = "attached";
			this.#emitChange();
			this.#emitFocus(undefined);
			void this.#refreshAfterReconnect();
		}
	}

	async #refreshAfterReconnect(): Promise<void> {
		if (this.#disposed) return;
		await this.#refreshInfo({ throwOnFailure: false }).catch(() => {});
		await this.refreshSnapshot({ throwOnFailure: false }).catch(() => {});
		await this.refreshPending().catch(() => {});
		this.#emitFocus(undefined);
		this.#emitChange();
	}

	markReconnecting(): void {
		if (this.#disposed || this.#connectionState === "closed") return;
		if (this.#connectionState === "reconnecting") return;
		this.#connectionState = "reconnecting";
		this.#running = false;
		this.#emitFocus(undefined);
		this.#emitChange();
	}

	markUnavailable(): void {
		if (this.#disposed || this.#connectionState === "closed") return;
		if (this.#connectionState === "unavailable") return;
		this.#connectionState = "unavailable";
		this.#running = false;
		this.#emitFocus(undefined);
		this.#emitChange();
	}

	/** Applies one selected attachment frame from onFrame. */
	ingestFrame(frame: SessionRouterFrame, generation: number, current = true): void {
		if (this.#disposed) return;
		if (this.#attachmentGeneration === undefined) this.#attachmentGeneration = generation;
		if (!current || generation !== this.#attachmentGeneration) return;
		if (frame.sessionId !== undefined && frame.sessionId !== this.sessionId) return;
		if (frame.generation !== undefined && frame.generation !== generation) return;
		if (this.#snapshotInFlight) {
			this.#bufferedFrames.push({ frame, generation, current });
			return;
		}
		this.#applyFrame(frame, generation);
	}

	async refreshPending(): Promise<void> {
		if (this.#disposed) return;
		if (this.#pendingRefreshInFlight) {
			this.#pendingRefreshQueued = true;
			return this.#pendingRefreshInFlight;
		}
		const run = this.#doRefreshPending().finally(() => {
			this.#pendingRefreshInFlight = undefined;
			if (this.#pendingRefreshQueued) {
				this.#pendingRefreshQueued = false;
				void this.refreshPending().catch(() => {});
			}
		});
		this.#pendingRefreshInFlight = run;
		return run;
	}

	async #doRefreshPending(): Promise<void> {
		const previous = this.#pending;
		const next = new Map<string, AttachedInteraction>();
		const kinds: Array<{
			kind: AttachedInteraction["kind"];
			query: string;
			parse: (raw: Record<string, unknown>) => AttachedInteraction[];
		}> = [
			{
				kind: "ask",
				query: "ask.requests.list",
				parse: raw => {
					const page = pageRecord(raw);
					if (!page || !Array.isArray(page.items)) return [];
					return page.items
						.map(item => (isRecord(item) ? parseAskInteraction(item) : undefined))
						.filter((item): item is AttachedAskInteraction => item !== undefined);
				},
			},
			{
				kind: "permission",
				query: "permission.requests.list",
				parse: raw => {
					const result = resultRecord(raw);
					if (!Array.isArray(result.requests)) return [];
					return result.requests
						.map(item => (isRecord(item) ? parsePermissionInteraction(item) : undefined))
						.filter((item): item is AttachedPermissionInteraction => item !== undefined);
				},
			},
			{
				kind: "gate",
				query: "workflow.gates.list",
				parse: raw => {
					const page = pageRecord(raw);
					if (!page || !Array.isArray(page.items)) return [];
					return page.items
						.map(item => (isRecord(item) ? parseGateInteraction(item) : undefined))
						.filter((item): item is AttachedGateInteraction => item !== undefined);
				},
			},
		];
		for (const source of kinds) {
			try {
				const interactions: AttachedInteraction[] = [];
				let cursor: string | undefined;
				let complete = false;
				for (let pages = 0; pages < MAX_PENDING_PAGES; pages++) {
					const raw = await this.#query(source.query, {}, cursor);
					interactions.push(...source.parse(raw));
					const page = pageRecord(raw);
					if (!page) {
						complete = true;
						break;
					}
					const nextCursor = stringField(page, "continuationCursor") ?? stringField(page, "cursor");
					if (page.complete === true || !nextCursor) {
						complete = true;
						break;
					}
					if (nextCursor === cursor) break;
					cursor = nextCursor;
				}
				if (!complete) {
					throw new AttachedSessionError(
						"malformed_response",
						`Pending ${source.kind} listing did not return a complete page set.`,
					);
				}
				for (const interaction of interactions) next.set(interaction.key, interaction);
			} catch (error) {
				if (error instanceof SessionRouterError && error.phase === "ambiguous") {
					throw error;
				}
				const code = error instanceof AttachedSessionError ? error.code : undefined;
				if (
					code === "unavailable" ||
					code === "unknown_operation" ||
					code === "not_found" ||
					code === "resource_gone" ||
					code === "session_unavailable"
				) {
					// A session may not expose every pending-interaction channel; treat
					// an unavailable kind as empty while retaining the other kinds.
					continue;
				}
				logger.warn(`Attached session ${source.kind} pending refresh failed: ${String(error)}`);
				for (const interaction of previous) {
					if (interaction.kind === source.kind) next.set(interaction.key, interaction);
				}
			}
		}
		const ordered = [...next.values()];
		if (!sameInteractions(previous, ordered)) {
			this.#pending = ordered;
			this.#emitChange();
		}
	}

	async answerAsk(
		key: string,
		answer: { kind: "value"; value: string } | { kind: "control"; controlId: string },
	): Promise<Record<string, unknown>> {
		this.#assertControlMode();
		const interaction = this.#pending.find(candidate => candidate.key === key);
		if (interaction?.kind !== "ask") {
			throw new AttachedSessionError("stale_request", "That pending question is no longer available.");
		}
		if (interaction.interaction === "selector" && interaction.options.length === 0) {
			throw new AttachedSessionError("invalid_input", "This question has no selectable options.");
		}
		return await this.#singleFlight(key, async () => {
			const result = await this.#control("ask.answer", { id: interaction.id, answer });
			if (typeof result.kind === "string" && result.kind === "invalid_closed") {
				await this.refreshPending().catch(() => {});
				throw new AttachedSessionError("stale_request", "That pending question was already closed.");
			}
			if (typeof result.kind === "string" && result.kind === "invalid") {
				throw new AttachedSessionError("invalid_input", "That answer was not accepted by the pending question.");
			}
			if (typeof result.kind !== "string" || result.kind === "commit" || result.kind === "committed") {
				this.#removePending(key);
			}
			void this.refreshPending().catch(() => {});
			return result;
		});
	}

	async answerPermission(key: string, optionId: string, comment?: string): Promise<Record<string, unknown>> {
		this.#assertControlMode();
		const interaction = this.#pending.find(candidate => candidate.key === key);
		if (interaction?.kind !== "permission") {
			throw new AttachedSessionError("stale_request", "That permission request is no longer pending.");
		}
		if (!interaction.options.some(option => option.optionId === optionId)) {
			throw new AttachedSessionError("invalid_input", "Unknown permission option.");
		}
		if (!attachedPermissionActionDetails(interaction).available) {
			throw new AttachedSessionError("invalid_input", "Permission request has no action details to approve.");
		}
		return await this.#singleFlight(key, async () => {
			const input: Record<string, unknown> = { sessionId: this.sessionId, id: interaction.id, optionId };
			if (comment !== undefined && comment.length > 0) input.comment = comment;
			const result = await this.#control("permission.respond", input);
			this.#removePending(key);
			void this.refreshPending().catch(() => {});
			return result;
		});
	}

	async answerGate(key: string, value: unknown): Promise<Record<string, unknown>> {
		this.#assertControlMode();
		const interaction = this.#pending.find(candidate => candidate.key === key);
		if (interaction?.kind !== "gate") {
			throw new AttachedSessionError("stale_request", "That workflow gate is no longer pending.");
		}
		return await this.#singleFlight(key, async () => {
			const answerJson = JSON.stringify(value);
			const previousAttempt = this.#gateAttempts.get(key);
			const idempotencyKey =
				previousAttempt?.answerJson === answerJson ? previousAttempt.idempotencyKey : randomUUID();
			this.#gateAttempts.set(key, { answerJson, idempotencyKey });
			try {
				const result = await this.#control(
					"workflow.gate_answer",
					{ id: interaction.gateId, response: value, expectedSessionId: this.sessionId },
					{ idempotencyKey },
				);
				if (result.status === "rejected") {
					this.#gateAttempts.delete(key);
					const detail = recordField(result, "error");
					const message =
						stringField(result, "message") ??
						(detail ? stringField(detail, "message") : undefined) ??
						"The workflow gate rejected that answer.";
					throw new AttachedSessionError("rejected", message);
				}
				this.#gateAttempts.delete(key);
				this.#removePending(key);
				void this.refreshPending().catch(() => {});
				return result;
			} catch (error) {
				if (error instanceof SessionRouterError) throw error;
				if (
					error instanceof AttachedSessionError &&
					error.code !== "ambiguous" &&
					error.code !== "terminal_uncertain"
				) {
					this.#gateAttempts.delete(key);
				}
				if (error instanceof SdkClientError && error.code !== "timeout" && error.code !== "uncertain_after_send") {
					// Keep the same key only when the request may have reached the host.
					this.#gateAttempts.delete(key);
				}
				throw error;
			}
		});
	}

	async cancelActiveTurn(scope: "turn" | "owned" = "turn"): Promise<Record<string, unknown>> {
		this.#assertControlMode();
		if (this.#connectionState !== "attached") {
			throw new AttachedSessionError("session_unavailable", "The attached session is unavailable.");
		}
		const transport = this.#requireTransport();
		let attempt: AbortAttempt | undefined;
		if (transport.operatorAbort) {
			const cached = this.#abortAttempts.get(scope);
			let expectedSdkRunToken = activeTurnExpectedToken(this.#activeTurn);
			if (cached) {
				// An unresolved abort attempt belongs to the run it was issued for. A known
				// successor token already proves it cannot be reused; otherwise confirm the
				// current authoritative run before replaying the same key.
				if (!expectedSdkRunToken || expectedSdkRunToken === cached.expectedSdkRunToken) {
					try {
						await this.#refreshInfo({ throwOnFailure: true });
					} catch {
						if (this.#running) {
							throw new AttachedSessionError(
								"abort_target_unavailable",
								"Cannot confirm the active turn before retrying an unresolved cancellation.",
							);
						}
						this.#abortAttempts.delete(scope);
						return { ok: true, aborted: false, turn: "no_active_turn" };
					}
					expectedSdkRunToken = activeTurnExpectedToken(this.#activeTurn);
				}
			} else if (!expectedSdkRunToken) {
				await this.#refreshInfo({ throwOnFailure: false });
				expectedSdkRunToken = activeTurnExpectedToken(this.#activeTurn);
			}
			if (!expectedSdkRunToken) {
				if (cached) this.#abortAttempts.delete(scope);
				if (this.#running) {
					throw new AttachedSessionError(
						"abort_target_unavailable",
						"Cannot cancel the active turn because its authoritative run identity is unavailable.",
					);
				}
				return { ok: true, aborted: false, turn: "no_active_turn" };
			}
			if (cached && cached.expectedSdkRunToken === expectedSdkRunToken) {
				attempt = cached;
			} else {
				attempt = {
					idempotencyKey: `gjc:attach:turn.abort:${scope}:${randomUUID()}`,
					expectedSdkRunToken,
				};
				this.#abortAttempts.set(scope, attempt);
			}
		}
		try {
			const result = transport.operatorAbort
				? await transport.operatorAbort(scope, attempt)
				: await this.#control("turn.abort", { mode: scope === "owned" ? "owned" : "turn" });
			if (isRecord(result) && result.ok === false) {
				throw errorFromRecord(result.error, "abort_failed");
			}
			if (transport.operatorAbort) this.#abortAttempts.delete(scope);
			this.#running = false;
			this.#emitChange();
			void this.#refreshAfterCancel();
			return result;
		} catch (error) {
			if (transport.operatorAbort && !isUnresolvedAbortError(error)) {
				this.#abortAttempts.delete(scope);
			}
			throw error;
		}
	}

	async #refreshAfterCancel(): Promise<void> {
		await this.#refreshInfo({ throwOnFailure: false }).catch(() => {});
		await this.#refreshTurnStatus().catch(() => {});
		this.#emitFocus(undefined);
		this.#emitChange();
	}

	async closeSession(): Promise<Record<string, unknown>> {
		this.#assertControlMode();
		if (this.#connectionState === "closed") {
			throw new AttachedSessionError("session_closed", "The attached session is already closed.");
		}
		const transport = this.#requireTransport();
		const result = await transport.closeSession();
		this.#connectionState = "closed";
		this.#running = false;
		this.#pending = [];
		this.#emitFocus(undefined);
		this.#emitChange();
		return result;
	}

	subscribeFocus(target: HostedFocusTarget, listener: (event?: AgentEvent) => void): () => void {
		this.assertFocus(target);
		this.#focusListeners.add(listener);
		return () => {
			this.#focusListeners.delete(listener);
		};
	}

	assertFocus(target: HostedFocusTarget): void {
		if (this.#disposed) throw new AttachedSessionError("session_detached", "The attach view is detached.");
		if (target.sessionId !== this.sessionId || target.handle !== this.handle) {
			throw new AttachedSessionError("unknown_session", "This attach view only controls its selected session.");
		}
	}

	async read(
		_handle: string,
		_query?: { cursor?: string; limit?: number },
	): Promise<{
		entries: readonly { id: string; text: string }[];
		cursor?: string;
		truncated: boolean;
		retentionGap: boolean;
	}> {
		if (this.#disposed) throw new AttachedSessionError("session_detached", "The attach view is detached.");
		if (this.#connectionState === "attached") {
			await this.refreshSnapshot({ throwOnFailure: false }).catch(error => {
				logger.warn(`Attached session snapshot refresh failed: ${String(error)}`);
			});
		}
		if (this.#transcript.length === 0 && this.#connectionState === "unavailable") {
			throw new AttachedSessionError("session_unavailable", "The attached session is unavailable.");
		}
		const incomplete =
			!this.#snapshotLoaded && (this.#connectionState === "attached" || this.#connectionState === "reconnecting");
		return {
			entries: this.#transcript,
			truncated: this.#historyGap || incomplete,
			retentionGap: this.#historyGap || incomplete,
		};
	}

	async result(_handle: string, _turn?: SubsessionTurn): Promise<TurnResultPage> {
		return { status: this.#resultStatus() };
	}

	#resultStatus(): "unknown" | "admitted" | "accepted" | "in_flight" | "terminal_ok" | "failed" {
		if (this.#disposed || this.#connectionState === "closed") return "unknown";
		if (this.#connectionState === "unavailable") return "unknown";
		if (this.#connectionState === "reopen_required") return "unknown";
		if (this.#connectionState === "reconnecting") return "unknown";
		if (this.#running || this.#lastTurnStatus === "in_flight" || this.#lastTurnStatus === "admitted") {
			return "in_flight";
		}
		if (this.#lastTurnStatus === "failed" || this.#lastRunFailed) return "failed";
		if (this.#pending.length > 0) return "accepted";
		if (this.#lastTurnStatus === "terminal_ok") return "terminal_ok";
		if (this.#lastTurnStatus === "unknown") return "unknown";
		return "terminal_ok";
	}

	async prompt(_handle: string, text: string, key: string): Promise<SubsessionTurn> {
		this.#assertControlMode();
		if (this.#connectionState !== "attached") {
			throw new AttachedSessionError("session_unavailable", "The attached session is unavailable.");
		}
		const result = await this.#control("turn.prompt", { text, clientRef: key }, { idempotencyKey: key });
		const commandId = stringField(result, "commandId");
		const turnId = stringField(result, "turnId");
		const clientRef = stringField(result, "clientRef") ?? key;
		if (!commandId || !turnId) {
			throw new AttachedSessionError("malformed_response", "Session host did not return a prompt turn identity.");
		}
		this.#replaceActiveTurn({ clientRef, commandId, turnId });
		this.#lastTurnStatus = "in_flight";
		this.#lastRunFailed = false;
		this.#running = true;
		this.#emitFocus(undefined);
		this.#emitChange();
		return { clientRef, commandId, turnId };
	}

	async steer(_handle: string, _turn: SubsessionTurn, text: string, key: string): Promise<"acknowledged" | "queued"> {
		this.#assertControlMode();
		if (this.#connectionState !== "attached") {
			throw new AttachedSessionError("session_unavailable", "The attached session is unavailable.");
		}
		const input: Record<string, unknown> = { text, clientRef: key };
		const expectedSdkRunToken = activeTurnExpectedToken(this.#activeTurn);
		if (expectedSdkRunToken) input.expectedSdkRunToken = expectedSdkRunToken;
		const result = await this.#control("turn.steer", input, { idempotencyKey: key });
		if (result.accepted === false) {
			const reason =
				stringField(result, "reason") ??
				stringField(result, "message") ??
				"Steer was not accepted by the active run.";
			throw new AttachedSessionError("steer_rejected", reason);
		}
		return result.queued === true ? "queued" : "acknowledged";
	}

	#assertControlMode(): void {
		if (!this.#controlMode) {
			throw new AttachedSessionError(
				"read_only",
				"This attach view is read-only. Press c to enable controls first.",
			);
		}
		if (this.#disposed) throw new AttachedSessionError("session_detached", "The attach view is detached.");
	}

	#requireTransport(): AttachedSessionTransport {
		if (!this.#transport)
			throw new AttachedSessionError("session_unavailable", "The attached session transport is unavailable.");
		return this.#transport;
	}

	#createRouterTransport(): AttachedSessionTransport {
		return {
			query: async (query, input = {}, cursor) => {
				const attachment = this.#requireAttachment();
				const frame: Record<string, unknown> = { type: "query_request", query, input };
				if (cursor !== undefined) frame.cursor = cursor;
				const response = await this.#router!.request(this.sessionId, frame, attachment.generation, attachment, {
					timeoutMs: SESSION_REQUEST_TIMEOUT_MS,
				});
				return isRecord(response) ? response : {};
			},
			control: async (operation, input, options = {}) => {
				const attachment = this.#requireAttachment();
				const frame: Record<string, unknown> = {
					type: "control_request",
					operation,
					input,
					confirm: options.confirm === true,
					...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
				};
				const response = await this.#router!.request(this.sessionId, frame, attachment.generation, attachment, {
					timeoutMs: SESSION_REQUEST_TIMEOUT_MS,
				});
				const record = isRecord(response) ? response : {};
				if (record.ok === false) return record;
				return isRecord(record.result) ? record.result : record;
			},
			operatorAbort: async (scope, options) => await this.#brokerOperatorAbort(scope, options),
			closeSession: async () => await this.#closeViaLifecycle(),
		};
	}

	#requireAttachment(): SessionAttachment {
		const attachment = this.#router?.attachment(this.sessionId);
		if (!attachment) {
			throw new AttachedSessionError("session_unavailable", `SDK session ${this.sessionId} is unavailable.`);
		}
		return attachment;
	}

	async #brokerOperatorAbort(
		scope: "turn" | "owned",
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	): Promise<Record<string, unknown>> {
		const discovery = await readSdkBrokerDiscovery(this.#agentDir);
		if (!discovery) throw new AttachedSessionError("session_unavailable", "SDK broker discovery is unavailable.");
		const client = await SdkClient.connect(discovery.url, discovery.token, {
			timeoutMs: SESSION_REQUEST_TIMEOUT_MS,
			reconnectAttempts: 0,
		});
		try {
			if (
				options?.expectedSdkRunToken !== undefined &&
				!client.supportsCapability(TERMINAL_ABORT_EXPECTED_RUN_TOKEN_CAPABILITY)
			) {
				return {
					ok: false,
					error: {
						code: "operator_control_unsupported",
						message: "The session host does not support token-bound cancellation.",
					},
				};
			}
			const response = await client.global(
				"session.control",
				{
					sessionId: this.sessionId,
					operation: "turn.abort",
					input: {
						mode: "terminal",
						scope,
						operator: true,
						...(options?.expectedSdkRunToken ? { expectedSdkRunToken: options.expectedSdkRunToken } : {}),
					},
					confirm: true,
				},
				{
					idempotencyKey: options?.idempotencyKey ?? `gjc:attach:turn.abort:${scope}:${randomUUID()}`,
					timeoutMs: SESSION_REQUEST_TIMEOUT_MS,
				},
			);
			const record = isRecord(response) ? response : {};
			if (record.ok === false) return record;
			return isRecord(record.result) ? record.result : record;
		} finally {
			await client
				.close()
				.catch(error => logger.warn(`Attached session abort client close failed: ${String(error)}`));
		}
	}

	#refreshCloseAuthorityAfterStaleRejection(): void {
		if (!this.#closeAuthorityStale) return;
		this.#closeAuthority = undefined;
		this.#closeAuthorityStale = false;
	}

	async #closeViaLifecycle(): Promise<Record<string, unknown>> {
		this.#refreshCloseAuthorityAfterStaleRejection();
		const lifecycle = this.#lifecycle ?? createBrokerSessionLifecycleService(this.#agentDir);
		let authority = this.#closeAuthority;
		if (!authority) {
			const current = await this.#requireHostedChildAuthority(lifecycle, { requireLive: false });
			if (
				this.#authorizedHostedChild !== undefined &&
				current.relationId !== this.#authorizedHostedChild.relationId
			) {
				throw new AttachedSessionError(
					"not_hosted_child",
					`Session ${this.sessionId} has a conflicting Broker hosted-child relation; close is refused.`,
				);
			}
			authority = {
				endpointGeneration: current.endpointGeneration,
				endpointIncarnation: current.endpointIncarnation,
			};
			this.#closeAuthority = authority;
			this.#closeAuthorityStale = false;
		}
		const outcome = await lifecycle.close({
			actor: ATTACH_LIFECYCLE_ACTOR,
			capability: "session.close",
			requestKey: `${ATTACH_LIFECYCLE_ACTOR.namespace}:session.close:${this.sessionId}:${authority.endpointGeneration}:${authority.endpointIncarnation}`,
			target: {
				sessionId: this.sessionId,
				endpointGeneration: authority.endpointGeneration,
				endpointIncarnation: authority.endpointIncarnation,
			},
		});
		if (!outcome.ok) {
			if (outcome.certainty === "terminal" && outcome.error.code === "endpoint_stale") {
				this.#closeAuthorityStale = true;
				this.#refreshCloseAuthorityAfterStaleRejection();
			}
			throw new AttachedSessionError(outcome.error.code, outcome.error.message);
		}
		return isRecord(outcome.result) ? outcome.result : {};
	}

	async #query(query: string, input: Record<string, unknown> = {}, cursor?: string): Promise<Record<string, unknown>> {
		const raw = await this.#requireTransport().query(query, input, cursor);
		const failure = responseFailure(raw, "query_failed");
		if (failure) throw failure;
		return raw;
	}

	async #control(
		operation: string,
		input: Record<string, unknown>,
		options: { confirm?: boolean; idempotencyKey?: string } = {},
	): Promise<Record<string, unknown>> {
		const raw = await this.#requireTransport().control(operation, input, options);
		const failure = responseFailure(raw, "control_failed");
		if (failure) throw failure;
		return resultRecord(raw);
	}

	async #refreshInfo(options: { throwOnFailure: boolean }): Promise<void> {
		const activeTurnEpoch = this.#activeTurnEpoch;
		try {
			const raw = await this.#query("session.info");
			// A turn event or accepted prompt can advance the active turn while
			// session.info is in flight; discard the stale sampled identity.
			if (activeTurnEpoch !== this.#activeTurnEpoch) return;
			const info = resultRecord(raw);
			const label =
				stringField(info, "name") ??
				stringField(info, "label") ??
				stringField(info, "title") ??
				stringField(info, "sessionId");
			if (label) this.#label = label;
			const cwd = stringField(info, "cwd") ?? stringField(info, "workingDirectory");
			if (cwd !== undefined) this.#cwd = cwd;
			const model = stringField(info, "model") ?? stringField(recordField(info, "model") ?? {}, "id");
			if (model) this.#model = model;
			const run = parseRunState(info);
			if (run.activeSdkRunToken) {
				if (activeTurnExpectedToken(this.#activeTurn) !== run.activeSdkRunToken) {
					this.#replaceActiveTurn({
						...(this.#activeTurn?.clientRef ? { clientRef: this.#activeTurn.clientRef } : {}),
						runToken: run.activeSdkRunToken,
					});
				}
			} else if (this.#activeTurn?.runToken && run.running === false) {
				this.#replaceActiveTurn(undefined);
			}
			if (run.running !== undefined && (!this.#activeTurn || this.#activeTurn.runToken !== undefined))
				this.#setRunning(run.running);
			if (run.failed === true) this.#lastRunFailed = true;
			this.#emitChange();
		} catch (error) {
			if (options.throwOnFailure) throw error;
			logger.debug(`Attached session info refresh failed: ${String(error)}`);
		}
	}

	#canRefreshSnapshot(): boolean {
		return (
			!this.#disposed &&
			(this.#connectionState === "attached" ||
				this.#connectionState === "connecting" ||
				this.#connectionState === "reconnecting")
		);
	}

	refreshSnapshot(options: { throwOnFailure: boolean }): Promise<void> {
		if (!this.#canRefreshSnapshot()) return Promise.resolve();
		if (this.#snapshotFlight) {
			this.#snapshotDirty = true;
			if (options.throwOnFailure) this.#snapshotDirtyThrowOnFailure = true;
			return this.#snapshotFlight;
		}
		const flight = this.#drainSnapshotRefresh(options.throwOnFailure).finally(() => {
			if (this.#snapshotFlight === flight) this.#snapshotFlight = undefined;
		});
		this.#snapshotFlight = flight;
		return flight;
	}

	async #drainSnapshotRefresh(throwOnFailure: boolean): Promise<void> {
		let shouldThrow = throwOnFailure;
		for (;;) {
			this.#snapshotDirty = false;
			this.#snapshotDirtyThrowOnFailure = false;
			let failure: unknown;
			let failed = false;
			this.#snapshotInFlight = true;
			try {
				await this.#readSnapshotOnce(shouldThrow);
			} catch (error) {
				failed = true;
				failure = error;
			} finally {
				this.#snapshotInFlight = false;
				const buffered = this.#bufferedFrames;
				this.#bufferedFrames = [];
				for (const entry of buffered) {
					if (!entry.current || entry.generation !== this.#attachmentGeneration) continue;
					this.#applyFrame(entry.frame, entry.generation);
				}
			}
			if (failed) {
				if (this.#snapshotDirty && this.#canRefreshSnapshot()) {
					this.#snapshotDirty = false;
					this.#snapshotDirtyThrowOnFailure = false;
					void this.refreshSnapshot({ throwOnFailure: false }).catch(() => {});
				}
				throw failure;
			}
			if (!this.#snapshotDirty || !this.#canRefreshSnapshot()) return;
			if (this.#snapshotDirtyThrowOnFailure) shouldThrow = true;
		}
	}

	async #readSnapshotOnce(throwOnFailure: boolean): Promise<void> {
		const selection = ++this.#snapshotSelection;
		const generation = this.#attachmentGeneration;
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				await this.#loadSnapshot(selection, generation, attempt > 0);
				return;
			} catch (error) {
				if (attempt === 0 && error instanceof SnapshotRetentionGap) {
					this.#markHistoryGap(error.message);
					continue;
				}
				if (throwOnFailure) throw error;
				logger.warn(`Attached session snapshot failed: ${String(error)}`);
				return;
			}
		}
	}

	async #loadSnapshot(selection: number, generation: number | undefined, fresh: boolean): Promise<void> {
		let checkpointToken: string | undefined;
		let checkpointGeneration = generation;
		let checkpointSeq = 0;
		let checkpointGap = false;
		try {
			const rawCheckpoint = await this.#query("session.checkpoint");
			const checkpoint = parseCheckpoint(rawCheckpoint);
			checkpointToken = checkpoint.checkpointToken;
			checkpointGeneration = checkpoint.generation ?? generation;
			checkpointSeq = checkpoint.seq ?? 0;
			checkpointGap = checkpoint.gap === true;
			if (fresh) checkpointGap = true;
		} catch (error) {
			if (error instanceof SessionRouterError && error.phase === "ambiguous") throw error;
			if (
				error instanceof AttachedSessionError &&
				(error.code === "resource_gone" || error.code === "cursor_expired")
			) {
				if (!fresh) throw new SnapshotRetentionGap("Earlier session transcript is no longer available.");
				throw error;
			}
			// Checkpoint may be unsupported on an older host; a plain transcript
			// query still produces a complete snapshot.
		}
		const entries = new Map<string, { id: string; text: string }>();
		let cursor: string | undefined;
		let pages = 0;
		let gap = checkpointGap || this.#historyGap;
		let complete = false;
		while (pages < MAX_TRANSCRIPT_PAGES) {
			pages += 1;
			const input: Record<string, unknown> = {};
			if (checkpointToken !== undefined && pages === 1) input.checkpointToken = checkpointToken;
			let raw: Record<string, unknown>;
			try {
				raw = await this.#query("transcript.list", input, cursor);
			} catch (error) {
				if (error instanceof AttachedSessionError) {
					if (
						error.code === "resource_gone" ||
						error.code === "cursor_expired" ||
						error.code === "invalid_cursor"
					) {
						if (!fresh) throw new SnapshotRetentionGap("Earlier session transcript is no longer available.");
					}
				}
				throw error;
			}
			const page = pageRecord(raw);
			if (!page) throw new AttachedSessionError("malformed_response", "Session transcript page was malformed.");
			if (page.gap !== undefined || page.retentionGap !== undefined || page.partial === true) gap = true;
			if (Array.isArray(page.items)) {
				for (const item of page.items) {
					if (!isRecord(item)) continue;
					const id = stringField(item, "id");
					if (!id) continue;
					entries.set(id, { id, text: JSON.stringify(item) });
				}
			}
			const nextCursor = stringField(page, "continuationCursor") ?? stringField(page, "cursor");
			if (page.complete === true || !nextCursor) {
				complete = true;
				break;
			}
			if (nextCursor === cursor) break;
			cursor = nextCursor;
		}
		if (!complete) gap = true;
		if (this.#disposed || selection !== this.#snapshotSelection) return;
		if (generation !== this.#attachmentGeneration) return;
		const transcript = [...entries.values()];
		const transcriptChanged = !sameTranscript(this.#transcript, transcript);
		const previousGap = this.#historyGap;
		this.#transcript = transcript;
		this.#snapshotLoaded = true;
		if (gap) this.#markHistoryGap("Some earlier session transcript was unavailable.");
		else {
			this.#historyGap = false;
			this.#historyGapReason = undefined;
		}
		if (checkpointGeneration !== undefined && checkpointGeneration === this.#attachmentGeneration) {
			if (this.#lastRingGeneration === checkpointGeneration) {
				this.#lastRingSeq = Math.max(this.#lastRingSeq, checkpointSeq);
			} else {
				this.#lastRingGeneration = checkpointGeneration;
				this.#lastRingSeq = checkpointSeq;
			}
		}
		this.#emitChange();
		if (this.#focusAfterSnapshot || transcriptChanged || previousGap !== this.#historyGap) {
			this.#focusAfterSnapshot = false;
			this.#emitFocus(undefined);
		}
	}

	#applyFrame(frame: SessionRouterFrame, generation: number): void {
		if (frame.seq !== undefined) {
			const seq = frame.seq;
			if (this.#lastRingGeneration === generation) {
				if (seq <= this.#lastRingSeq) return;
				if (this.#lastRingSeq > 0 && seq > this.#lastRingSeq + 1) {
					this.#markHistoryGap("Some live session events were unavailable.");
					void this.refreshSnapshot({ throwOnFailure: false }).catch(() => {});
				}
			}
			this.#lastRingGeneration = generation;
			this.#lastRingSeq = seq;
		}
		this.#lastFrameGeneration = generation;
		this.#applyEventFrame(frame);
	}

	#applyEventFrame(frame: SessionRouterFrame): void {
		const name = frame.name ?? (typeof frame.body.type === "string" ? frame.body.type : undefined);
		if (frame.commandId && frame.turnId) {
			this.#replaceActiveTurn({
				commandId: frame.commandId,
				turnId: frame.turnId,
				...(this.#activeTurn?.clientRef ? { clientRef: this.#activeTurn.clientRef } : {}),
			});
		}
		if (name === "workflow_gate") {
			void this.refreshPending().catch(() => {});
			this.#emitChange();
			return;
		}
		const event = agentEventFromFrame(frame);
		if (name === "agent_start" || name === "turn_start") {
			this.#setRunning(true);
			this.#lastRunFailed = false;
			this.#emitFocus(undefined);
			void this.#refreshTurnStatus().catch(() => {});
			this.#emitChange();
			return;
		}
		if (name === "agent_end" || name === "turn_end") {
			if (this.#activeTurn?.runToken !== undefined && !this.#activeTurn.commandId && !this.#activeTurn.turnId)
				this.#replaceActiveTurn(undefined);
			this.#setRunning(false);
			if (event) this.#emitFocus(event);
			else this.#emitFocus(undefined);
			void this.#refreshTurnStatus().catch(() => {});
			void this.#refreshInfo({ throwOnFailure: false }).catch(() => {});
			void this.refreshSnapshot({ throwOnFailure: false }).catch(() => {});
			void this.refreshPending().catch(() => {});
			this.#emitChange();
			return;
		}
		if (
			name === "message_start" ||
			name === "message_update" ||
			name === "tool_execution_start" ||
			name === "tool_execution_update"
		) {
			this.#setRunning(true);
			if (event) this.#emitFocus(event);
			this.#emitChange();
			return;
		}
		if (name === "message_end" || name === "tool_execution_end") {
			if (event) this.#emitFocus(event);
			void this.refreshSnapshot({ throwOnFailure: false }).catch(() => {});
			void this.#refreshInfo({ throwOnFailure: false }).catch(() => {});
			this.#emitChange();
			return;
		}
		if (event) this.#emitFocus(event);
	}

	#setRunning(running: boolean): void {
		if (this.#running === running) return;
		this.#running = running;
		this.#emitChange();
	}

	#markHistoryGap(reason: string): void {
		if (this.#historyGap && this.#historyGapReason === reason) return;
		this.#historyGap = true;
		this.#historyGapReason = reason;
		this.#emitChange();
	}

	#removePending(key: string): void {
		const next = this.#pending.filter(interaction => interaction.key !== key);
		if (next.length === this.#pending.length) return;
		this.#pending = next;
		this.#emitChange();
	}

	#singleFlight<T>(key: string, action: () => Promise<T>): Promise<T> {
		const existing = this.#answering.get(key);
		if (existing) return existing as Promise<T>;
		const run = action().finally(() => {
			if (this.#answering.get(key) === run) this.#answering.delete(key);
		});
		this.#answering.set(key, run);
		return run;
	}

	#startPolling(): void {
		if (this.#pollIntervalMs <= 0 || this.#pollTimer || this.#disposed) return;
		this.#pollTimer = setInterval(() => {
			if (this.#disposed || this.#connectionState !== "attached") return;
			void this.#refreshInfo({ throwOnFailure: false }).catch(() => {});
			void this.#refreshTurnStatus().catch(() => {});
			void this.refreshPending().catch(() => {});
		}, this.#pollIntervalMs);
		this.#pollTimer.unref?.();
	}

	#replaceActiveTurn(next: ActiveTurn | undefined): void {
		this.#activeTurn = next;
		this.#activeTurnEpoch += 1;
	}

	#isCurrentActiveTurn(queried: ActiveTurn): boolean {
		const current = this.#activeTurn;
		if (!current) return false;
		if (queried.commandId && queried.turnId) {
			return current.commandId === queried.commandId && current.turnId === queried.turnId;
		}
		if (queried.clientRef) return current.clientRef === queried.clientRef;
		return false;
	}

	async #refreshTurnStatus(): Promise<void> {
		if (this.#disposed || this.#connectionState !== "attached") return;
		const active = this.#activeTurn;
		if (!active) return;
		const selector: Record<string, unknown> = { kind: "prompt" };
		if (active.commandId && active.turnId) {
			selector.commandId = active.commandId;
			selector.turnId = active.turnId;
		} else if (active.clientRef) {
			selector.clientRef = active.clientRef;
		} else return;
		try {
			const raw = await this.#query("turn.result", selector);
			// A poll for an older turn can resolve after a newer turn became active.
			// Discard its status instead of mutating state for the newer turn.
			if (!this.#isCurrentActiveTurn(active)) return;
			const result = resultRecord(raw);
			const status = stringField(result, "status");
			if (!status) return;
			const changed = status !== this.#lastTurnStatus;
			this.#lastTurnStatus = status;
			if (status === "failed") {
				this.#lastRunFailed = true;
			} else if (status === "terminal_ok") {
				this.#lastRunFailed = false;
			}
			const terminal = status === "terminal_ok" || status === "failed" || status === "unknown";
			if (terminal) {
				this.#setRunning(false);
				this.#replaceActiveTurn(undefined);
			} else if (status === "in_flight" || status === "admitted" || status === "accepted") {
				this.#setRunning(true);
			}
			if (changed) {
				this.#emitFocus(undefined);
				this.#emitChange();
			}
		} catch (error) {
			logger.debug(`Attached session turn status failed: ${String(error)}`);
		}
	}

	#emitFocus(event?: AgentEvent): void {
		for (const listener of [...this.#focusListeners]) {
			try {
				listener(event);
			} catch (error) {
				logger.warn(`Attached session focus listener failed: ${String(error)}`);
			}
		}
	}

	#emitChange(): void {
		for (const listener of [...this.#changeListeners]) {
			try {
				listener();
			} catch (error) {
				logger.warn(`Attached session change listener failed: ${String(error)}`);
			}
		}
	}

	/** Test seam used by focused tests that inject an operator abort response. */
	get lastFrameGeneration(): number | undefined {
		return this.#lastFrameGeneration;
	}
}

class SnapshotRetentionGap extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SnapshotRetentionGap";
	}
}

function sameTranscript(
	previous: readonly { id: string; text: string }[],
	next: readonly { id: string; text: string }[],
): boolean {
	if (previous.length !== next.length) return false;
	for (let index = 0; index < previous.length; index += 1) {
		const before = previous[index];
		const after = next[index];
		if (!before || !after || before.id !== after.id || before.text !== after.text) return false;
	}
	return true;
}

function sameInteractions(previous: readonly AttachedInteraction[], next: readonly AttachedInteraction[]): boolean {
	if (previous.length !== next.length) return false;
	for (let index = 0; index < previous.length; index += 1) {
		if (JSON.stringify(previous[index]) !== JSON.stringify(next[index])) return false;
	}
	return true;
}

export function describeAttachedError(error: unknown): string {
	if (error instanceof AttachedSessionError) return error.message;
	if (error instanceof SessionRouterError) return error.message;
	if (error instanceof SdkClientError) return error.message;
	if (error instanceof Error) return error.message;
	return String(error);
}

export function attachedGateValueForFreeText(schema: Record<string, unknown>, text: string): unknown {
	return gateValueForFreeText(schema, text);
}
