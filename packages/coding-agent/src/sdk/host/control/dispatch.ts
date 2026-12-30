import { createHash } from "node:crypto";
import { validateOrdinaryGoalOperateInput } from "../../../goals/state";
import {
	DEFAULT_MODEL_SELECTION_RECOVERY_MESSAGE,
	parseDefaultModelSelectionRecovery,
} from "../../../session/default-model-selection";
import { findOperatorMessage } from "../../../session/operator-error-message";
import {
	SessionHeldError,
	type SessionOwnerHolderSummary,
	sessionOwnerHolderSummary,
} from "../../../session/session-owner-holder";
import {
	isLocalModelRefusal,
	MODEL_NOT_SELECTED_CODE,
	MODEL_NOT_SELECTED_PUBLIC_MESSAGE,
	MODEL_UNAVAILABLE_CODE,
	MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
} from "../../../setup/model-onboarding-guidance";
import { sanitizePromptFailure } from "../../prompt-failure";
import { validateRequiredPromptText } from "../../protocol/adapter-validation";
import { isSecureLocalOperation } from "../../protocol/client-control-contracts";
import { OPERATIONS, type Operation } from "../../protocol/operation-registry";
import { EXPECTED_SDK_RUN_TOKEN_PATTERN } from "../../protocol/terminal-abort-contract";
import { hasVerifiedExecutionApproval } from "../../secure-local-controls";
import { SdkSideConversationError } from "../../side-conversation";
import {
	ABORT_AND_PROMPT_STEER_CLIENT_REF_PREFIX,
	type ControlInput,
	type ControlSurface,
	type ControlValue,
} from "./operations";
import {
	BROKER_RUNTIME_ABORT_CAPABILITY_FIELD,
	brokerRuntimeCloseCapability,
	hasBrokerRuntimeAbortCapability,
	hasBrokerRuntimeCloseCapability,
	hasBrokerRuntimeReviseCapability,
} from "./runtime-gate";

export interface ControlRequest {
	id: string;
	operation: string;
	input: unknown;
	expectedRevision?: string;
	idempotencyKey?: string;
	confirm?: boolean;
	/** Host-verified human-origin execution approval grant; never read from a wire field. */
	executionApprovalVerified?: boolean;
	/** Internal request lifetime; never populated from a wire frame. */
	signal?: AbortSignal;
}

export type ControlErrorCode = string;

export interface ControlError {
	code: ControlErrorCode;
	message: string;
	currentRevision?: string;
	details?: ControlValue;
	/** The process that holds the session, on a `live_session` refusal (as the broker reports it). */
	holder?: SessionOwnerHolderSummary;
	/** Present as false when a refusal was decided before the submission was admitted. */
	admitted?: false;
}

export interface ControlResponse {
	id: string;
	ok: boolean;
	result?: ControlValue;
	error?: ControlError;
}

/** An error whose code is intentionally safe to expose on the control protocol. */
export class TypedControlError extends Error {
	constructor(
		readonly code: ControlErrorCode,
		message: string,
	) {
		super(message);
		this.name = "TypedControlError";
	}
}

/** Busy is reserved for explicitly typed transient unavailability. */
export class BusyError extends TypedControlError {
	constructor(message = "Control operation is temporarily unavailable.") {
		super("busy", message);
		this.name = "BusyError";
	}
}

const SHARED_ERROR_CODES = new Set([
	"revision_conflict",
	"unknown_operation",
	"invalid_input",
	"busy",
	"resource_gone",
	"unsupported_protocol",
	"provider_lease_conflict",
	"lease_expired",
	"not_lease_owner",
	"endpoint_stale",
	"idempotency_conflict",
	"snapshot_capacity_exceeded",
	"cursor_expired",
	"event_gap",
	"unavailable",
	"operation_prohibited",
	"internal",
]);

/** Lifecycle mutations must enter through the Broker-backed lifecycle service. */
const BROKER_LIFECYCLE_CONTROL_OPERATIONS = new Set([
	"session.revise",
	"session.new",
	"session.fork",
	"session.resume",
	"session.switch",
	"session.branch",
	"session.handoff",
	"session.close",
	"session.delete",
]);
const IDEMPOTENCY_TTL_MS = 15 * 60 * 1_000;
const MAX_IDEMPOTENCY_ENTRIES = 256;

const sessionChains = new WeakMap<ControlSurface, Promise<void>>();
const pendingReplacementBarriers = new WeakMap<ControlSurface, Promise<void>>();
interface IdempotencyEntry {
	hash: string;
	expiresAt: number;
	response: Promise<ControlResponse>;
}
const idempotentRequests = new WeakMap<ControlSurface, Map<string, IdempotencyEntry>>();

type PreflightCancellableSurface = ControlSurface & {
	cancelPendingPreflights?(): void;
};

function failure(
	id: string,
	code: ControlErrorCode,
	message: string,
	currentRevision?: string,
	details?: ControlValue,
	admitted?: false,
): ControlResponse {
	return {
		id,
		ok: false,
		error: {
			code,
			message,
			...(currentRevision === undefined ? {} : { currentRevision }),
			...(details === undefined ? {} : { details }),
			...(admitted === false ? { admitted: false } : {}),
		},
	};
}

function isInput(value: unknown): value is ControlInput {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function controlRequestFromFrame(frame: Record<string, unknown>): ControlRequest {
	return {
		id: typeof frame.id === "string" ? frame.id : "",
		operation: typeof frame.operation === "string" ? frame.operation : "",
		input: frame.input,
		expectedRevision: typeof frame.expectedRevision === "string" ? frame.expectedRevision : undefined,
		idempotencyKey: typeof frame.idempotencyKey === "string" ? frame.idempotencyKey : undefined,
		confirm: frame.confirm === true,
		...(hasVerifiedExecutionApproval(frame) ? { executionApprovalVerified: true } : {}),
	};
}

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value as Record<string, unknown>)
				.sort()
				.map(key => [key, canonicalize((value as Record<string, unknown>)[key])]),
		);
	}
	return value;
}

function inputHash(input: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(canonicalize(input)))
		.digest("hex");
}

export interface TerminalAbortIdentity {
	input: {
		mode: "terminal";
		scope: "turn" | "owned";
		operator?: true;
		expectedSdkRunToken?: string;
		expectedTurnId?: string;
		expectedHoldGeneration?: number;
	};
	inputHash: string;
}

/** One strict, capability-free identity shared by dispatch, durable admission, and delivery observation. */
export function terminalAbortIdentity(input: unknown, operatorAuthorized: boolean): TerminalAbortIdentity | undefined {
	if (!isInput(input) || input.mode !== "terminal") return undefined;
	for (const key of Object.keys(input)) if (!TERMINAL_ABORT_FIELDS.has(key)) return undefined;
	let scope: "turn" | "owned";
	if (input.scope === undefined || input.scope === "turn") scope = "turn";
	else if (input.scope === "owned") scope = "owned";
	else return undefined;
	if (input.operator !== undefined && input.operator !== true) return undefined;
	if (input.operator === true && !operatorAuthorized) return undefined;
	if (
		input.expectedSdkRunToken !== undefined &&
		(typeof input.expectedSdkRunToken !== "string" || !EXPECTED_SDK_RUN_TOKEN_PATTERN.test(input.expectedSdkRunToken))
	)
		return undefined;
	if (
		input.expectedTurnId !== undefined &&
		(typeof input.expectedTurnId !== "string" ||
			input.expectedTurnId.length === 0 ||
			input.expectedTurnId.length > 512)
	)
		return undefined;
	if (
		input.expectedHoldGeneration !== undefined &&
		(typeof input.expectedHoldGeneration !== "number" ||
			!Number.isSafeInteger(input.expectedHoldGeneration) ||
			input.expectedHoldGeneration < 0)
	)
		return undefined;
	const normalized = {
		mode: "terminal" as const,
		scope,
		...(input.operator === true ? { operator: true as const } : {}),
		...(typeof input.expectedSdkRunToken === "string" ? { expectedSdkRunToken: input.expectedSdkRunToken } : {}),
		...(input.expectedTurnId !== undefined ? { expectedTurnId: input.expectedTurnId } : {}),
		...(input.expectedHoldGeneration !== undefined ? { expectedHoldGeneration: input.expectedHoldGeneration } : {}),
	};
	return { input: normalized, inputHash: inputHash(normalized) };
}

function text(input: ControlInput, key = "text"): string {
	return input[key] as string;
}

const TERMINAL_ABORT_FIELDS = new Set([
	"mode",
	"scope",
	"operator",
	"expectedSdkRunToken",
	"expectedTurnId",
	"expectedHoldGeneration",
]);

function invalidInput(message: string): never {
	throw new TypedControlError("invalid_input", message);
}

function enqueueReplacementBarrier(surface: ControlSurface): () => void {
	const previous = pendingReplacementBarriers.get(surface) ?? Promise.resolve();
	const { promise: current, resolve: resolveCurrent } = Promise.withResolvers<void>();
	const barrier = previous.then(() => current);
	pendingReplacementBarriers.set(surface, barrier);
	return () => {
		resolveCurrent();
		if (pendingReplacementBarriers.get(surface) === barrier) pendingReplacementBarriers.delete(surface);
	};
}

/**
 * C04 `turn.abort` dispatch.
 *
 * Legacy behavior (omitted mode or `mode:"turn"`) is preserved verbatim: the
 * input is dropped and the ordinary argument-less `surface.abort()` runs.
 *
 * Terminal mode (`mode:"terminal"`) is validated strictly and side-effect-free
 * before any surface call: only `mode`/`scope`/`operator` and the optional
 * `expectedTurnId`/`expectedHoldGeneration` conditions are accepted,
 * `scope` must be `"turn"` or `"owned"` (default `"turn"`), and a nonempty
 * idempotency key of at most 128 UTF-8 bytes is required on the request envelope.
 * A cross-connection local operator must arrive through the Broker route with a
 * private lifecycle capability, set `operator:true`, and confirm the destructive
 * control request explicitly. Terminal semantics (see the approved plan) always
 * stop the root worker's current turn. `scope:"turn"` leaves owned work running
 * so its completion can resume the root worker; `scope:"owned"` additionally
 * requires exact causal proof and stops that owned work. Operator authority
 * changes only connection ownership, never those settlement proofs.
 */
function invokeAbort(
	surface: ControlSurface,
	input: ControlInput,
	confirm: boolean | undefined,
	idempotencyKey: string | undefined,
): ControlValue {
	const mode = input.mode === undefined ? "turn" : input.mode;
	if (mode === "turn") return surface.abort();
	if (mode !== "terminal") invalidInput('turn.abort mode must be "turn" or "terminal".');
	for (const key of Object.keys(input))
		if (!TERMINAL_ABORT_FIELDS.has(key)) invalidInput(`Unknown turn.abort terminal field: ${key}`);
	const scope = input.scope === undefined ? "turn" : input.scope;
	if (scope !== "turn" && scope !== "owned") invalidInput('turn.abort terminal scope must be "turn" or "owned".');
	if (input.operator !== undefined && input.operator !== true)
		invalidInput("turn.abort terminal operator must be true when provided.");
	if (
		input.expectedTurnId !== undefined &&
		(typeof input.expectedTurnId !== "string" ||
			input.expectedTurnId.length === 0 ||
			input.expectedTurnId.length > 512)
	)
		invalidInput("turn.abort terminal expectedTurnId must be a nonempty string of at most 512 characters.");
	if (
		input.expectedHoldGeneration !== undefined &&
		(typeof input.expectedHoldGeneration !== "number" ||
			!Number.isSafeInteger(input.expectedHoldGeneration) ||
			input.expectedHoldGeneration < 0)
	)
		invalidInput("turn.abort terminal expectedHoldGeneration must be a non-negative safe integer.");
	if (input.operator === true && confirm !== true) invalidInput("operator terminal abort requires confirm:true.");
	if (
		input.expectedSdkRunToken !== undefined &&
		(typeof input.expectedSdkRunToken !== "string" || !EXPECTED_SDK_RUN_TOKEN_PATTERN.test(input.expectedSdkRunToken))
	)
		invalidInput("turn.abort terminal expectedSdkRunToken must be a commandId:turnId pair.");
	if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0)
		invalidInput("terminal abort requires a nonempty idempotency key.");
	if (new TextEncoder().encode(idempotencyKey).length > 128)
		invalidInput("terminal abort idempotency key must be at most 128 UTF-8 bytes.");
	if (!surface.abortTerminal) invalidInput("terminal abort is not supported by this surface.");
	return surface.abortTerminal(
		{
			mode: "terminal",
			scope,
			...(input.operator === true ? { operator: true } : {}),
			...(typeof input.expectedSdkRunToken === "string" ? { expectedSdkRunToken: input.expectedSdkRunToken } : {}),
			...(input.expectedTurnId !== undefined ? { expectedTurnId: input.expectedTurnId as string } : {}),
			...(input.expectedHoldGeneration !== undefined
				? { expectedHoldGeneration: input.expectedHoldGeneration as number }
				: {}),
		},
		idempotencyKey,
	);
}
// ACP and raw SDK callers share this per-invocation option. It requests a hold,
// not permission to deliver results; the session still checks ownership.
function requestsAwaitedHold(input: ControlInput): boolean {
	return Object.hasOwn(input, "holdAwaitedJobs") && input.holdAwaitedJobs === true;
}

function invoke(
	surface: ControlSurface,
	operation: string,
	input: ControlInput,
	confirm: boolean | undefined,
	idempotencyKey: string | undefined,
	signal: AbortSignal | undefined,
	executionApprovalVerified?: boolean,
): Promise<ControlValue> | ControlValue {
	switch (operation) {
		case "turn.prompt":
			return surface.prompt(
				text(input),
				input.images,
				input.clientRef as string | undefined,
				input.stagedImages,
				requestsAwaitedHold(input),
				Object.hasOwn(input, "expectedSdkRunToken") ? (input.expectedSdkRunToken as string | null) : undefined,
			);
		case "turn.image.begin":
			if (!surface.imageBegin) invalidInput("Image uploads are not installed for this session.");
			return surface.imageBegin(input);
		case "turn.image.append":
			if (!surface.imageAppend) invalidInput("Image uploads are not installed for this session.");
			return surface.imageAppend(input);
		case "turn.image.finish":
			if (!surface.imageFinish) invalidInput("Image uploads are not installed for this session.");
			return surface.imageFinish(input);
		case "turn.image.discard":
			if (!surface.imageDiscard) invalidInput("Image uploads are not installed for this session.");
			return surface.imageDiscard(input);
		case "turn.steer":
			if (
				typeof input.clientRef === "string" &&
				input.clientRef.trim().startsWith(ABORT_AND_PROMPT_STEER_CLIENT_REF_PREFIX)
			)
				invalidInput("The abort-and-prompt: clientRef prefix is reserved for fallback steers.");
			return surface.steer(
				text(input),
				typeof input.clientRef === "string" ? input.clientRef : undefined,
				Object.hasOwn(input, "expectedSdkRunToken") ? (input.expectedSdkRunToken as string) : undefined,
			);
		case "turn.follow_up":
			return surface.followUp(text(input));
		case "turn.abort":
			return invokeAbort(surface, input, confirm, idempotencyKey);
		case "turn.abort_and_prompt":
			return surface.abortAndPrompt(text(input), idempotencyKey);
		case "ask.answer":
			if (
				Object.keys(input).some(key => key !== "id" && key !== "answer") ||
				typeof input.id !== "string" ||
				!input.id.trim() ||
				!Object.hasOwn(input, "answer")
			)
				invalidInput("ask.answer requires exactly id and answer.");
			return surface.answerAsk(text(input, "id"), input.answer);
		case "workflow.gate_answer": {
			const approval = executionApprovalVerified === true ? { executionApprovalVerified: true } : undefined;
			if (idempotencyKey === undefined)
				return surface.answerGate(
					text(input, "id"),
					input.response,
					input.expectedSessionId as string | undefined,
					undefined,
					approval,
				);
			return surface.answerGate(
				text(input, "id"),
				input.response,
				input.expectedSessionId as string | undefined,
				idempotencyKey,
				approval,
			);
		}
		case "workflow.plan_approve":
			return surface.approvePlan(text(input, "id"), input.choice, input.expectedSessionId as string | undefined);
		case "skill.invoke":
			return surface.invokeSkill(
				text(input, "name"),
				input.args,
				typeof input.clientRef === "string" ? input.clientRef : undefined,
				requestsAwaitedHold(input),
			);
		case "mode.plan.set":
			return surface.setPlanMode(input.on as boolean);
		case "mode.goal.operate":
			return surface.operateGoal(text(input, "op"), input.objective as string | undefined);
		case "todo.replace":
			return surface.replaceTodo(input.items);
		case "model.role.set":
		case "model.defaults.write":
		case "model.select":
		case "model.profile.select":
		case "config.write":
			if (!surface.preferenceControl)
				throw new TypedControlError("unavailable", "Scoped preferences are unavailable.");
			return surface.preferenceControl(operation, input);
		case "model.set":
			return surface.setModel(text(input, "id"), input.thinkingLevel);
		case "model.startup_bind": {
			if (!surface.bindStartupModel)
				throw new TypedControlError("unavailable", "Startup model binding is unavailable.");
			const deadline = input.deadline;
			if (deadline !== undefined && (typeof deadline !== "number" || !Number.isFinite(deadline) || deadline <= 0))
				invalidInput("model.startup_bind deadline must be a positive number.");
			return surface.bindStartupModel(text(input, "id"), input.thinkingLevel, {
				...(typeof deadline === "number" ? { deadline } : {}),
				...(signal === undefined ? {} : { signal }),
			});
		}
		case "model.profile.set":
			return surface.setModelProfile(text(input, "id"));
		case "model.cycle":
			return surface.cycleModel();
		case "thinking.set":
			return surface.setThinking(input.level);
		case "thinking.cycle":
			return surface.cycleThinking();
		case "permission_mode.set":
			return surface.setPermissionMode(input.mode);
		case "permission.channel.set":
			if (!surface.configurePermissionChannel) invalidInput("External permissions are unavailable.");
			return surface.configurePermissionChannel(input);
		case "permission.respond":
			if (!surface.respondPermission) invalidInput("External permissions are unavailable.");
			return surface.respondPermission(input);
		case "queue.steering_mode.set":
			return surface.setQueueMode("steering", input.mode);
		case "queue.follow_up_mode.set":
			return surface.setQueueMode("follow_up", input.mode);
		case "queue.tool_interrupt_policy.set":
			return surface.setQueueMode("tool_interrupt", input.mode);
		case "compaction.run":
			return surface.runCompaction();
		case "compaction.auto.set":
			return surface.setAutoCompaction(input.on as boolean);
		case "retry.auto.set":
			return surface.setAutoRetry(input.on as boolean);
		case "retry.abort":
			return surface.abortRetry();

		case "operator.execute":
		case "operator.cancel":
			if (!surface.operatorControl) throw new TypedControlError("unavailable", "Operator controls are unavailable.");
			return surface.operatorControl(operation, input);
		case "activity.cancel":
		case "activity.pause":
		case "activity.resume":
		case "activity.delete":
		case "activity.acknowledge":
		case "mcp.suspend":
		case "mcp.resume":
		case "mcp.reconnect":
			if (!surface.activityControl)
				throw new TypedControlError("unavailable", "Owned activity controls are unavailable.");
			return surface.activityControl(operation, input);
		case "btw.open":
		case "btw.submit":
		case "btw.cancel":
		case "btw.close":
			if (!surface.sideControl) throw new TypedControlError("unavailable", "Side conversations unavailable.");
			return surface.sideControl(operation, input);
		case "session.revise":
			if (!surface.reviseSession) throw new TypedControlError("unavailable", "Revision runtime unavailable.");
			return surface.reviseSession(input);

		case "bash.execute":
			return surface.executeBash(text(input, "cmd"));
		case "bash.abort":
			return surface.abortBash();
		case "session.close":
			return surface.closeSession(brokerRuntimeCloseCapability(input), input.ifIdle === true);
		case "session.rename":
			return surface.renameSession(text(input, "name"));
		case "session.export_html":
			return surface.exportHtml();
		case "config.patch":
			return surface.patchConfig(input.patch);
		case "runtime.reload":
			return surface.reloadRuntime(input.components);
		case "auth.login":
			return surface.login(text(input, "provider"));
		case "auth.start":
		case "auth.answer":
		case "auth.cancel":
		case "auth.apiKey.store":
		case "auth.accounts.remove":
		case "auth.import.discover":
		case "auth.import.apply":
			if (!surface.authorizationControl)
				throw new TypedControlError("unavailable", "Authorization controls are unavailable.");
			return surface.authorizationControl(operation, input);
		case "provider.preset.add":
		case "provider.custom.add":
		case "provider.endpoint.set":
			if (!surface.providerSetupControl)
				throw new TypedControlError("unavailable", "Provider setup controls are unavailable.");
			return surface.providerSetupControl(operation, input);
		case "host_tools.register":
			return surface.registerHostTools(input.defs);
		case "host_uri.register":
			return surface.registerHostUri(input.defs);
		case "service_tier.set":
			return surface.setServiceTier(input.tier);
		case "tools.active.set":
			return surface.setActiveTools(input.names);
		case "queue.message.remove":
			return surface.removeQueueMessage(text(input, "id"));
		case "queue.message.move":
			return surface.moveQueueMessage(text(input, "id"), {
				before: input.before as string | undefined,
				after: input.after as string | undefined,
			});
		case "queue.message.update":
			return surface.updateQueueMessage(text(input, "id"), input.patch);
		case "extension.set_enabled":
			return surface.setExtensionEnabled(text(input, "id"), input.on as boolean);
		case "context.clear":
			return surface.clearContext(confirm === true);
		case "session.cwd.move":
			return surface.moveCwd(text(input, "path"));
		case "retry.last":
			return surface.retryLast();
		case "retry.now":
			return surface.retryNow();
		case "bash.background":
			return surface.backgroundBash();
		case "btw.ask":
			return surface.askBtw(input, signal);
		default:
			throw new Error("unknown operation");
	}
}

function errorResponse(id: string, row: Operation, error: unknown): ControlResponse {
	if (row.sdkId === "btw.open" || row.sdkId === "btw.submit") {
		if (
			(error instanceof SdkSideConversationError || error instanceof TypedControlError) &&
			(row.errorCodes.includes(error.code) || SHARED_ERROR_CODES.has(error.code))
		)
			return failure(id, error.code, error.message);
		return failure(id, "internal", "Control operation failed.");
	}
	const candidate = error as {
		code?: unknown;
		message?: unknown;
		recovery?: unknown;
		handoffDocument?: unknown;
		admitted?: unknown;
	};
	const code = typeof candidate?.code === "string" ? candidate.code : undefined;
	const message = typeof candidate?.message === "string" ? candidate.message : "Control operation failed.";
	const admitted = candidate?.admitted === false ? (false as const) : undefined;
	// A failed session.handoff is non-destructive and retains the generated
	// document; surface it on the control protocol so external SDK/ACP/daemon
	// clients can copy/retry it, mirroring the in-process seams and TUI.
	const details: ControlValue | undefined =
		row.sdkId === "session.handoff" && typeof candidate?.handoffDocument === "string"
			? ({ handoffDocument: candidate.handoffDocument } as ControlValue)
			: undefined;
	if (error instanceof BusyError) return failure(id, "busy", message, undefined, details, admitted);
	// Under enforce a turn (or a later write) on a session another process now holds is refused
	// with `SessionHeldError`. Remote clients get the broker's `live_session` outcome for a held
	// session, with the same holder summary, not an opaque `internal`.
	if (error instanceof SessionHeldError) {
		const holder = sessionOwnerHolderSummary(error.holder);
		return {
			id,
			ok: false,
			error: {
				code: "live_session",
				message: error.operatorMessage,
				...(holder ? { holder } : {}),
				...(admitted === false ? { admitted: false } : {}),
			},
		};
	}
	if (code === "default_model_selection_recovery" && row.errorCodes.includes(code)) {
		const recovery = parseDefaultModelSelectionRecovery(candidate.recovery) ?? {
			message: DEFAULT_MODEL_SELECTION_RECOVERY_MESSAGE,
			rollback: { disposition: "unknown" as const, failures: [] },
		};
		return failure(id, code, DEFAULT_MODEL_SELECTION_RECOVERY_MESSAGE, undefined, recovery, admitted);
	}
	// The missing-model preflight message carries local onboarding guidance
	// (providers, commands, env vars, setup paths); publish the fixed safe text
	// instead so the client still learns the actual, actionable state.
	if (code === MODEL_NOT_SELECTED_CODE && row.errorCodes.includes(code))
		return failure(id, code, MODEL_NOT_SELECTED_PUBLIC_MESSAGE, undefined, undefined, admitted);
	// `model_unavailable` is reserved for the session's own admission refusal. A
	// provider or extension stream can collide with the same code and control its
	// message, so only identity-marked local refusal evidence may publish the token,
	// with fixed recovery text for compaction and side questions. Preserve the
	// existing local model diagnostics for other operations.
	if (code === MODEL_UNAVAILABLE_CODE) {
		if (row.errorCodes.includes(code) && isLocalModelRefusal(error)) {
			const fixed = row.sdkId === "btw.ask" || row.sdkId === "compaction.run";
			return failure(id, code, fixed ? MODEL_UNAVAILABLE_RECOVERY_MESSAGE : message, undefined, details, admitted);
		}
		const sanitized = sanitizePromptFailure(error);
		return failure(id, "internal", sanitized.message, undefined, details, admitted);
	}
	if (code && (row.errorCodes.includes(code) || SHARED_ERROR_CODES.has(code)))
		return failure(id, code, message, undefined, details, admitted);
	if (code === "resource_gone" || /not found|gone/i.test(message))
		return failure(id, "resource_gone", message, undefined, undefined, admitted);
	if (code === "unknown_gate") return failure(id, "resource_gone", message, undefined, undefined, admitted);
	if (code === "invalid_input" || /invalid input/i.test(message))
		return failure(id, "invalid_input", message, undefined, details, admitted);
	// Operator messages are fixed, path-free text that names the recovery (for example a
	// transcript another process changed), so they replace the opaque fallback text
	// while the code stays `internal`.
	return failure(
		id,
		"internal",
		findOperatorMessage(error) ?? "Control operation failed.",
		undefined,
		details,
		admitted,
	);
}

async function execute(surface: ControlSurface, row: Operation, request: ControlRequest): Promise<ControlResponse> {
	if (row.revisionResource && request.expectedRevision !== undefined && surface.revisionProvider) {
		const currentRevision = await surface.revisionProvider(row.revisionResource);
		if (currentRevision !== request.expectedRevision)
			return failure(request.id, "revision_conflict", "The resource revision has changed.", currentRevision);
	}
	try {
		return {
			id: request.id,
			ok: true,
			result: await invoke(
				surface,
				row.sdkId,
				request.input as ControlInput,
				request.confirm,
				request.idempotencyKey,
				request.signal,
				request.executionApprovalVerified,
			),
		};
	} catch (error) {
		return errorResponse(request.id, row, error);
	}
}

function serialize(surface: ControlSurface, work: () => Promise<ControlResponse>): Promise<ControlResponse> {
	const previous = sessionChains.get(surface) ?? Promise.resolve();
	const result = previous.then(work, work);
	sessionChains.set(
		surface,
		result.then(
			() => undefined,
			() => undefined,
		),
	);
	return result;
}

function idempotent(
	surface: ControlSurface,
	row: Operation,
	request: ControlRequest,
	work: () => Promise<ControlResponse>,
): Promise<ControlResponse> {
	let requests = idempotentRequests.get(surface);
	if (!requests) {
		requests = new Map();
		idempotentRequests.set(surface, requests);
	}
	const now = Date.now();
	for (const [key, entry] of requests) if (entry.expiresAt <= now) requests.delete(key);
	const key = `${row.sdkId}\u0000${request.idempotencyKey}`;
	const hash = inputHash(request.input);
	const existing = requests.get(key);
	if (existing) {
		requests.delete(key);
		requests.set(key, existing);
		if (existing.hash !== hash)
			return Promise.resolve(
				failure(request.id, "idempotency_conflict", "Idempotency key was reused with different input."),
			);
		return existing.response.then(response => ({ ...response, id: request.id }));
	}
	const response = work();
	requests.set(key, { hash, expiresAt: now + IDEMPOTENCY_TTL_MS, response });
	while (requests.size > MAX_IDEMPOTENCY_ENTRIES) requests.delete(requests.keys().next().value!);
	return response;
}

/** Dispatches a registry-defined per-session control operation. */
export function dispatchControl(
	surface: ControlSurface,
	registryRow: Operation | undefined,
	request: ControlRequest,
): Promise<ControlResponse> {
	const row =
		registryRow?.kind === "control" && registryRow.sdkId === request.operation
			? OPERATIONS.find(
					operation =>
						operation.kind === "control" &&
						operation.id === registryRow.id &&
						operation.sdkId === request.operation,
				)
			: undefined;
	if (!row)
		return Promise.resolve(
			failure(request.id, "unknown_operation", `Unknown control operation: ${request.operation}.`),
		);
	if (isSecureLocalOperation(row.sdkId) && request.idempotencyKey !== undefined)
		return Promise.resolve(
			failure(request.id, "invalid_input", "Authorization controls do not accept idempotency keys."),
		);
	const brokerCloseAuthorized = row.sdkId === "session.close" && hasBrokerRuntimeCloseCapability(request.input);
	const brokerReviseAuthorized = row.sdkId === "session.revise" && hasBrokerRuntimeReviseCapability(request.input);
	const brokerAbortInput = row.sdkId === "turn.abort" && isInput(request.input) ? request.input : undefined;
	const brokerAbortFieldPresent =
		brokerAbortInput !== undefined && Object.hasOwn(brokerAbortInput, BROKER_RUNTIME_ABORT_CAPABILITY_FIELD);
	const brokerAbortAuthorized = row.sdkId === "turn.abort" && hasBrokerRuntimeAbortCapability(request.input);
	if (BROKER_LIFECYCLE_CONTROL_OPERATIONS.has(row.sdkId) && !brokerCloseAuthorized && !brokerReviseAuthorized)
		return Promise.resolve(
			failure(
				request.id,
				"operation_prohibited",
				`${request.operation} is available only through the Broker lifecycle service.`,
			),
		);
	if (!isInput(request.input))
		return Promise.resolve(failure(request.id, "invalid_input", "Control input must be an object."));
	if (row.sdkId === "mode.goal.operate") {
		const goalInput = request.input;
		if (Object.hasOwn(goalInput, "force"))
			return Promise.resolve(
				failure(request.id, "operation_prohibited", "Confirm /goal drop --force in the owning terminal instead."),
			);
		const goalError = validateOrdinaryGoalOperateInput(goalInput);
		if (goalError) return Promise.resolve(failure(request.id, goalError.code, goalError.message));
	}
	if (
		(row.sdkId === "turn.steer" || row.sdkId === "turn.prompt") &&
		Object.hasOwn(request.input, "expectedSdkRunToken")
	) {
		const expectedSdkRunToken = request.input.expectedSdkRunToken;
		const valid =
			row.sdkId === "turn.prompt" && expectedSdkRunToken === null
				? true
				: typeof expectedSdkRunToken === "string" && EXPECTED_SDK_RUN_TOKEN_PATTERN.test(expectedSdkRunToken);
		if (!valid)
			return Promise.resolve(
				failure(
					request.id,
					"invalid_input",
					row.sdkId === "turn.prompt"
						? "expectedSdkRunToken must be a commandId:turnId pair or null for idle admission."
						: "expectedSdkRunToken must be a commandId:turnId pair.",
				),
			);
	}
	if (
		row.sdkId === "turn.abort" &&
		((brokerAbortFieldPresent && !brokerAbortAuthorized) ||
			(request.input.operator === true && !brokerAbortAuthorized))
	)
		return Promise.resolve(
			failure(
				request.id,
				"operation_prohibited",
				"Operator terminal aborts are available only through the Broker control route.",
			),
		);
	if (
		!brokerCloseAuthorized &&
		!brokerReviseAuthorized &&
		surface.installedOperations instanceof Set &&
		!surface.installedOperations.has(row.sdkId)
	)
		return Promise.resolve(
			failure(request.id, "operation_not_session_owned", `${request.operation} is not installed for this session.`),
		);
	let dispatchRequest: ControlRequest = request;
	if (row.sdkId === "turn.abort" && request.input.mode === "terminal") {
		const publicInput = brokerAbortInput
			? (() => {
					const { [BROKER_RUNTIME_ABORT_CAPABILITY_FIELD]: _capability, ...input } = brokerAbortInput;
					return input;
				})()
			: request.input;
		const identity = terminalAbortIdentity(publicInput, brokerAbortAuthorized);
		if (!identity)
			return Promise.resolve(failure(request.id, "invalid_input", "Terminal turn.abort input is malformed."));
		if (identity.input.operator === true && request.confirm !== true)
			return Promise.resolve(failure(request.id, "invalid_input", "operator terminal abort requires confirm:true."));
		if (typeof request.idempotencyKey !== "string" || request.idempotencyKey.length === 0)
			return Promise.resolve(
				failure(request.id, "invalid_input", "terminal abort requires a nonempty idempotency key."),
			);
		if (new TextEncoder().encode(request.idempotencyKey).length > 128)
			return Promise.resolve(
				failure(request.id, "invalid_input", "terminal abort idempotency key must be at most 128 UTF-8 bytes."),
			);
		dispatchRequest = { ...request, input: identity.input };
	}
	const promptError = validateRequiredPromptText(row.sdkId, dispatchRequest.input as ControlInput);
	if (promptError)
		return Promise.resolve(failure(request.id, promptError.code, promptError.message, undefined, undefined, false));
	if ((row.sdkId === "context.clear" || row.sdkId === "session.delete") && request.confirm !== true)
		return Promise.resolve(
			failure(request.id, "invalid_input", "confirm: true is required for this destructive operation."),
		);
	const work = () => execute(surface, row, dispatchRequest);
	if (row.sdkId === "turn.abort_and_prompt") {
		const cancellable = surface as PreflightCancellableSurface;
		const releaseBarrier = enqueueReplacementBarrier(surface);
		try {
			if (Object.hasOwn(cancellable, "cancelPendingPreflights")) cancellable.cancelPendingPreflights?.();
			return serialize(surface, async () => {
				try {
					return await work();
				} finally {
					releaseBarrier();
				}
			});
		} catch (error) {
			releaseBarrier();
			throw error;
		}
	}
	if (row.idempotency === "idempotent" && dispatchRequest.idempotencyKey)
		return idempotent(surface, row, dispatchRequest, work);
	if (row.sdkId === "turn.steer") {
		const replacementBarrier = pendingReplacementBarriers.get(surface);
		return replacementBarrier ? replacementBarrier.then(work) : work();
	}
	// Active feedback must reach the worker even while an earlier ordered control
	// waits for that worker. Correlated steer admission remains deduplicated by
	// the runtime reconciliation store, independently of this dispatch chain.
	//
	// An ask answer or workflow gate resolution is the same kind of feedback: the
	// turn waits for the pending ask or workflow gate, so an ordered control that
	// waits for the turn (model.set during a run waits at the session admission
	// boundary) would otherwise hold the chain while the turn waits for the answer
	// queued behind it. Each is addressed by request or gate id and the pending-ask
	// registry / WorkflowGateBroker refuses stale or duplicate ids, so none needs
	// ordering against other controls. Unlike turn.steer they do not wait for a
	// pending replacement barrier: a replacement queued behind that same control
	// would hold the answer in the same way.
	return row.idempotency === "ordered" &&
		row.sdkId !== "retry.now" &&
		row.sdkId !== "turn.steer" &&
		row.sdkId !== "ask.answer" &&
		row.sdkId !== "workflow.gate_answer" &&
		row.sdkId !== "workflow.plan_approve"
		? serialize(surface, work)
		: work();
}
