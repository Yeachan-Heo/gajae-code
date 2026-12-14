import { sanitizeDisplayLine } from "@gajae-code/utils";
import type { DaemonOperationResult, DaemonRecovery, DaemonStatus } from "../daemon/control-types";
import {
	type EvidenceClassification,
	type EvidenceContinuation,
	type EvidenceReference,
	type EvidenceReferenceKind,
	type EvidenceUnavailableReason,
	publishCommandEvidence,
} from "./public-command-evidence";

export type PublicFailureKind =
	| "usage"
	| "invalid_json"
	| "unavailable"
	| "broker_unavailable"
	| "endpoint_stale"
	| "broker_restarting"
	| "authorization_denied"
	| "timeout"
	| "wait_timeout"
	| "uncertain_after_send"
	| "busy"
	| "not_found"
	| "unknown_selector"
	| "unknown_profile"
	| "daemon_unhealthy"
	| "daemon_stale"
	| "daemon_mixed"
	| "operation_failed"
	| "internal";
export type PublicEffectProof = "pre-send" | "pre-effect" | "accepted" | "completed" | "sent" | "unknown";
export interface PublicDaemonTargetOutcome {
	kind: "telegram" | "discord" | "slack";
	outcome: "not-applied" | "applied" | "unknown";
}
export interface PublicCommandFailureInput {
	kind: PublicFailureKind;
	proof?: PublicEffectProof;
	references?: readonly EvidenceReference[];
	daemonKind?: "telegram" | "discord" | "slack";
	restartJustified?: boolean;
	targets?: readonly PublicDaemonTargetOutcome[];
	partialStatuses?: readonly DaemonStatus[];
	/**
	 * Operation results already completed before a later target failed. Without them
	 * a `daemon_mixed` failure tells the caller not to repeat applied mutations but
	 * withholds the resulting state it would have to reconcile against.
	 */
	partialResults?: readonly DaemonOperationResult[];
	diagnostics?: readonly PublicCommandDiagnosticCode[];
	/**
	 * The failed request was a `session.close` lifecycle mutation. Set where the command path does
	 * not say so (`sdk session raw global --op session.close`), so close refusals get the same
	 * recovery guidance as `sdk session close`.
	 */
	sessionClose?: true;
}
export class PublicCommandFailure extends Error {
	readonly input: PublicCommandFailureInput;
	constructor(input: PublicCommandFailureInput) {
		super("Public command failed");
		this.name = "PublicCommandFailure";
		this.input = input;
	}
}
export interface PublicRecoveryStep {
	description: string;
	disruption: "none" | "interrupts-work" | "force-kill";
	requiresConfirmation: boolean;
	executable?: "gjc";
	argv?: string[];
}
export interface ClassifiedPublicCommandFailure extends EvidenceClassification {
	message: string;
	references: EvidenceReference[];
	nextSteps: PublicRecoveryStep[];
	partialStatuses?: DaemonStatus[];
	partialResults?: PublicDaemonOperationResult[];
	exitCode: 1 | 2;
}
/** Bounded projection of a completed daemon operation result for failure envelopes. */
export interface PublicDaemonOperationResult {
	kind: "telegram" | "discord" | "slack";
	action: DaemonOperationResult["action"];
	ok: boolean;
	before?: DaemonStatus;
	after?: DaemonStatus;
	/**
	 * Typed allowlisted recovery category only. The failure envelope never echoes
	 * controller-supplied free text, so the message, warnings, and remediation
	 * strings of a completed operation stay out of it.
	 */
	recovery?: { reason: DaemonRecovery["reason"] };
}
export const EVIDENCE_UNAVAILABLE_WARNING =
	"Necessary reconciliation evidence could not be retained; no lossless continuation is available. Do not blindly retry the original operation.";
export type PublicEvidenceStatus =
	| { status: "inline" }
	| { status: "retained"; id: string; sha256: string; bytes: number; expiresAt: string }
	| {
			status: "unavailable";
			reason: EvidenceUnavailableReason;
			requiredBytes: number | null;
			missingKinds: string[];
			warning: typeof EVIDENCE_UNAVAILABLE_WARNING;
	  };
export const PUBLIC_COMMAND_DIAGNOSTICS = {
	spawn_anchor_identity_unavailable:
		"The original sdk/broker.identity is missing, invalid, or unreadable. Restore the original identity key before attesting spawn mirrors.",
	spawn_anchor_attestation_invalid:
		"The existing spawn-anchor attestation is malformed, unreadable, larger than the lifecycle ledger byte bound, or lists an entry that is not a lowercase 64-character hex identity. Preserve it and investigate before writing.",
	spawn_anchor_ledger_invalid:
		"The lifecycle ledger is malformed, unsupported, unreadable, or past the bounds the broker applies when it opens it. No attestation was written.",
	spawn_anchor_journal_invalid:
		"The spawn-authority journal failed authenticated replay validation or could not be read. No attestation was written.",
	spawn_anchor_write_failed:
		"Spawn-anchor attestation publication failed before rename, or the union would exceed the byte bound the broker loads. The previous attestation was not replaced.",
	spawn_anchor_publication_uncertain:
		"The attestation was renamed, but its durability could not be confirmed. Inspect the existing attestation before any retry; it may take effect at the next broker start.",
	spawn_anchor_output_failed:
		"Attestation processing finished, but its result could not be emitted. Inspect the existing attestation before any retry.",
	macos_nofile_limit_low:
		"The macOS open-file limit is below the recommended minimum; increase it before starting additional concurrent work.",
	sdk_resource_gone:
		"The requested resource is not available from this session endpoint; this reports absent resource state, not an empty result.",
	sdk_unknown_operation:
		"The --op value is not a known SDK operation id for this command. Per-session control ids include turn.prompt, turn.steer, turn.follow_up, turn.abort and turn.abort_and_prompt.",
	sdk_scope_requires_repository:
		"The selected session-list scope requires a Git repository. Run inside a checkout, pass --repo <path>, or use --scope cwd or --scope all.",
	sdk_operator_control_unsupported:
		"The session's host does not publish operator control authority, so the broker did not send the operator abort and nothing was stopped. The host likely runs a gjc release that predates operator control; restart that session with a current gjc. Retrying the same request will not succeed.",
	router_cleanup_failed: "SDK session Router cleanup failed.",
	broker_cleanup_failed: "SDK broker client cleanup failed.",
	// The broker reports this code from several distinct causes, so the text names none
	// of them and never implies that another key would be safe.
	lifecycle_idempotency_conflict:
		"The broker reported an idempotency conflict. Reconcile existing lifecycle state before deciding whether another request is safe.",
	lifecycle_legacy_history_ambiguous:
		"The broker refused admission because legacy lifecycle history cannot prove this target is unrelated. This request was not dispatched; this refusal does not settle earlier effects. Preserve the ledger and original operation, request key, and target. For a prior session.create, use read-only session.lookup with its original key and create target; not_found is not proof of no effect. An empty transcript, stopped host, or fresh key does not resolve this fence. Do not edit the ledger, force deletion, or retry with another key; missing identity or terminal effect evidence requires operator investigation.",
	// Refusals of the request payload itself: the broker's own text names the missing field
	// (a required `sessionPath`, for one), and it is never rendered, so the class is named here.
	lifecycle_input_refused:
		"The broker refused the request as invalid input. Correct the request payload and reconcile existing lifecycle state before deciding whether another request is safe.",
	// A resume refused with `live_session` naming a holder (under `enforce`): the holder's name rides
	// in the broker message, which is never rendered.
	lifecycle_session_held:
		"Another gjc process holds this session for writing and has not published an SDK endpoint to attach to, so no session host was launched. Try again with a new idempotency key once that process is ready (the same key replays this answer), or fork the session.",
	// Fixed text only: the lock path and the broker's own message stay out of the
	// envelope; `gjc sdk broker run` prints them to its own stderr.
	broker_cleanup_unverified:
		"SDK broker startup failed and cleanup of the spawned broker could not be verified; it may still be running.",
	lock_refused:
		"SDK broker startup refused an existing broker lock held by a live, foreign-host or host-unqualified owner. The lock is never displaced automatically.",
	usage_transport_exclusive: "Specify exactly one of --stdio or --socket <path>.",
	usage_duplicate_option: "Each option on this command may occur at most once.",
	usage_unknown_argument: "An unrecognized argument was supplied; re-read the command help for its accepted grammar.",
	usage_missing_value: "An option that requires a value was supplied without one.",
	usage_invalid_option_value: "An option value is invalid; re-read the command help for its accepted values.",
} as const;
export type PublicCommandDiagnosticCode = keyof typeof PUBLIC_COMMAND_DIAGNOSTICS;
export interface PublicCommandDiagnostic {
	code: PublicCommandDiagnosticCode;
	message: string;
}
export interface PublicCommandErrorEnvelope {
	schema: "gjc.command-error";
	version: 1;
	ok: false;
	command: string[];
	error: Omit<ClassifiedPublicCommandFailure, "exitCode">;
	diagnostics?: PublicCommandDiagnostic[];
	omittedOptional: { path: string; reason: string }[];
	complete: boolean;
	evidence: PublicEvidenceStatus;
	continuation: EvidenceContinuation | null;
}
export interface RenderPublicCommandFailureOptions {
	command: readonly string[];
	json?: boolean;
	agentDir?: string;
	scopeAgentDir?: string;
	diagnostics?: readonly PublicCommandDiagnosticCode[];
}
export interface RenderedPublicCommandFailure {
	stdout: string;
	stderr: string;
	exitCode: 1 | 2;
	envelope: PublicCommandErrorEnvelope;
}

const referenceKinds = new Set<EvidenceReferenceKind>([
	"sessionId",
	"operationRef",
	"idempotencyKey",
	"claimId",
	"commandId",
	"turnId",
]);
const messages: Record<PublicFailureKind, string> = {
	usage: "The command arguments are invalid.",
	invalid_json: "The command JSON input is invalid.",
	unavailable: "The requested service is unavailable.",
	broker_unavailable: "The SDK broker is unavailable.",
	endpoint_stale: "The SDK endpoint is stale or unavailable.",
	broker_restarting: "The SDK broker is restarting. Do not initiate another restart.",
	authorization_denied: "The operation was denied by authorization policy.",
	timeout: "The operation timed out; its outcome requires reconciliation.",
	wait_timeout: "Waiting timed out after the operation was accepted. Do not replay it.",
	uncertain_after_send: "The request was sent but its outcome is uncertain. Reconcile before any replay.",
	busy: "The session has pending work and refused the request.",
	not_found: "The target was not found.",
	unknown_selector:
		"The model selector was not found in the available catalog. Check the selector or refresh the model cache through normal startup.",
	unknown_profile:
		"The model profile was not found. Check the profile name in models.yml or the accepted preset registry.",
	daemon_unhealthy: "The selected daemon is unhealthy.",
	daemon_stale: "The selected daemon has stale runtime state.",
	daemon_mixed: "Some daemon targets failed. Do not repeat mutations that already succeeded.",
	operation_failed: "The operation failed. Its outcome could not be established.",
	internal: "The command encountered an internal failure.",
};
function commandPath(command: readonly string[]): string[] {
	if (
		command.length > 0 &&
		command.length <= 5 &&
		["sdk", "daemon"].includes(command[0]!) &&
		command.every(token => /^[a-z][a-z-]{0,31}$/.test(token))
	)
		return [...command];
	return [command[0] === "daemon" ? "daemon" : "sdk"];
}
function safeReferences(references: readonly EvidenceReference[] | undefined): EvidenceReference[] {
	if (!Array.isArray(references)) return [];
	return references
		.filter(ref => ref && referenceKinds.has(ref.kind) && typeof ref.value === "string")
		.map(ref => ({ kind: ref.kind, value: ref.value }));
}
const DAEMON_STATUS_TEXT_BYTES = 128;
const DAEMON_KINDS = ["telegram", "discord", "slack"] as const;
const DAEMON_HEALTHS = ["not_configured", "stopped", "running", "stale", "stopping", "error"] as const;

function boundedUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	let end = Math.min(value.length, maxBytes);
	while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end--;
	return value.slice(0, end);
}
function boundedDaemonText(value: string): string {
	return boundedUtf8(sanitizeDisplayLine(value).replaceAll(/[\u2028\u2029]/gu, " "), DAEMON_STATUS_TEXT_BYTES);
}

function boundedDaemonStatuses(statuses: readonly DaemonStatus[] | undefined): DaemonStatus[] {
	if (!Array.isArray(statuses)) return [];
	return statuses.slice(0, 3).map(status => ({
		kind: DAEMON_KINDS.includes(status.kind) ? status.kind : "telegram",
		configured: status.configured === true,
		health: DAEMON_HEALTHS.includes(status.health) ? status.health : "error",
		...(Number.isSafeInteger(status.pid) && status.pid > 0 ? { pid: status.pid } : {}),
		...(typeof status.ownerId === "string" ? { ownerId: boundedDaemonText(status.ownerId) } : {}),
		...(Number.isSafeInteger(status.rootCount) && status.rootCount >= 0 ? { rootCount: status.rootCount } : {}),
		runtime: {
			mode: status.runtime.mode === "compiled" ? "compiled" : "source",
			execPath: boundedDaemonText(status.runtime.execPath),
			reloadPicksUpSourceEdits: status.runtime.reloadPicksUpSourceEdits === true,
			...(typeof status.runtime.warning === "string" ? { warning: boundedDaemonText(status.runtime.warning) } : {}),
		},
		...(typeof status.detail === "string" ? { detail: boundedDaemonText(status.detail) } : {}),
	}));
}

const DAEMON_RESULT_ACTIONS = ["status", "stop", "restart", "reload"] as const;

/** Bounded projection: only allowlisted identity, typed outcome, and structured state survive. */
function boundedDaemonResults(results: readonly DaemonOperationResult[] | undefined): PublicDaemonOperationResult[] {
	if (!Array.isArray(results)) return [];
	return results.slice(0, 3).map(result => ({
		kind: DAEMON_KINDS.includes(result.kind) ? result.kind : "telegram",
		action: DAEMON_RESULT_ACTIONS.includes(result.action) ? result.action : "restart",
		ok: result.ok === true,
		...(result.before === undefined ? {} : { before: boundedDaemonStatuses([result.before])[0]! }),
		...(result.after === undefined ? {} : { after: boundedDaemonStatuses([result.after])[0]! }),
		...(result.recovery === undefined ? {} : { recovery: { reason: result.recovery.reason } }),
	}));
}
export function normalizePublicCommandFailure(error: unknown): PublicCommandFailure {
	if (error instanceof PublicCommandFailure && error.input && Object.hasOwn(messages, error.input.kind)) return error;
	return new PublicCommandFailure({ kind: "operation_failed" });
}
function step(
	description: string,
	argv?: string[],
	disruption: PublicRecoveryStep["disruption"] = "none",
): PublicRecoveryStep {
	return {
		description,
		disruption,
		requiresConfirmation: disruption !== "none",
		...(argv ? { executable: "gjc" as const, argv } : {}),
	};
}
const CLOSE_BUSY_STEP =
	"The session is not idle and nothing was closed. Inspect it, wait until its turn, queued input and jobs settle, then rerun the same close command; a busy refusal keeps the same idempotency key retryable. Do not switch to a forced close to get past busy.";
const CLOSE_STALE_STEP =
	"This close refusal is terminal for its idempotency key and may follow an earlier close attempt, so replaying it only repeats the refusal. Inspect the session and its current endpoint authority before deciding whether a new close with a new idempotency key is needed.";
export function classifyPublicCommandFailure(
	error: unknown,
	command: readonly string[],
): ClassifiedPublicCommandFailure {
	const input = normalizePublicCommandFailure(error).input;
	const kind = input.kind;
	const references = safeReferences(input.references);
	const canonical = commandPath(command);
	const beforeEffect = input.proof === "pre-send" || input.proof === "pre-effect";
	let outcomeCertainty: EvidenceClassification["outcomeCertainty"] = beforeEffect
		? "not-applied"
		: input.proof === "accepted" || input.proof === "completed"
			? "applied"
			: "unknown";
	let retryability: EvidenceClassification["retryability"] = "unknown";
	let category: EvidenceClassification["category"] = "operation";
	const nextSteps: PublicRecoveryStep[] = [];
	const usage = kind === "usage" || kind === "invalid_json";
	if (usage) {
		category = "usage";
		outcomeCertainty = "not-applied";
		retryability = "no";
		nextSteps.push(step("Read the exact command help and correct the input.", [...canonical, "--help"]));
	} else if (kind === "authorization_denied") {
		category = "authorization";
		retryability = "no";
		nextSteps.push(step("Use the authorized caller and required master context. Do not print or share credentials."));
	} else if (kind === "wait_timeout") {
		category = "timeout";
		outcomeCertainty = "applied";
		retryability = "no";
	} else if (kind === "timeout") category = "timeout";
	else if (kind === "uncertain_after_send") {
		category = "uncertain";
		outcomeCertainty = "unknown";
	} else if (kind === "busy") {
		category = "unavailable";
		if (outcomeCertainty === "not-applied") retryability = "yes";
	} else if (kind === "not_found" || kind === "unknown_selector" || kind === "unknown_profile") {
		retryability = "no";
	} else if (
		[
			"unavailable",
			"broker_unavailable",
			"endpoint_stale",
			"broker_restarting",
			"daemon_unhealthy",
			"daemon_stale",
		].includes(kind)
	)
		category = "unavailable";
	else if (kind === "internal") category = "internal";
	if (kind === "daemon_mixed") {
		const targets = input.targets;
		outcomeCertainty =
			targets?.length && targets.every(target => target.outcome === "applied")
				? "applied"
				: targets?.length && targets.every(target => target.outcome === "not-applied")
					? "not-applied"
					: "unknown";
		// Only the bounded allowlisted target identity and typed outcome are rendered.
		for (const daemonKind of ["telegram", "discord", "slack"] as const) {
			const matches = targets?.filter(target => target.kind === daemonKind);
			if (!matches?.length) continue;
			const outcome = matches.every(target => target.outcome === "applied")
				? "applied"
				: matches.every(target => target.outcome === "not-applied")
					? "not-applied"
					: "unknown";
			nextSteps.push(
				step(`${daemonKind}: outcome ${outcome}. Inspect this target; do not replay a successful mutation.`, [
					"daemon",
					"status",
					daemonKind,
				]),
			);
		}
	}
	if (!usage) {
		if (kind === "broker_restarting")
			nextSteps.push(step("Wait for the existing restart to finish, then inspect status; do not restart again."));
		const session = references.find(ref => ref.kind === "sessionId");
		const operation = references.find(ref => ref.kind === "operationRef");
		const isSessionClose =
			canonical[0] === "sdk" &&
			((canonical[1] === "session" && canonical[2] === "close") || input.sessionClose === true);
		const inspectArgv =
			session && executableValue(session.value)
				? ["sdk", "session", "inspect", session.value]
				: ["sdk", "session", "list"];
		if (kind === "broker_unavailable" && input.diagnostics?.includes("lock_refused")) {
			// The refused owner still holds broker.lock. Every broker-contacting step (session list
			// autostarts the broker) would only be refused again, so the guidance stays inert.
			if (canonical[0] === "sdk" && canonical[1] === "broker" && canonical[2] === "run")
				nextSteps.push(
					step(
						"Follow the lock, code and recovery step printed on stderr. The lock is never reclaimed from a live, foreign-host or host-unqualified owner. Resolve the owner before attempting to restart the broker.",
					),
				);
			else
				nextSteps.push(
					step(
						"Run the broker in the foreground with `gjc sdk broker run` to print the blocking lock, its code and the recovery step. The lock is never reclaimed from a live, foreign-host or host-unqualified owner. Resolve the owner first.",
					),
				);
		} else if (canonical[0] === "sdk" && canonical[1] === "broker" && canonical[2] === "attest-spawn-anchors") {
			// Offline repair: any broker-contacting step (session list autostarts the broker) could
			// load an uncertain attestation or mint a replacement identity key, so only inert guidance.
			nextSteps.push(
				step(
					"Keep the broker stopped. Preserve the existing attestation and restore the original sdk/broker.identity, then rerun this command without --write to inspect the result.",
				),
			);
		} else if (isSessionClose && kind === "busy" && outcomeCertainty === "not-applied") {
			// Idle close is retirement: steering would add work. busy stays retryable under the same key.
			nextSteps.push(step(CLOSE_BUSY_STEP, inspectArgv));
		} else if (isSessionClose && kind === "endpoint_stale" && outcomeCertainty !== "not-applied") {
			// Unlike busy, a broker stale-endpoint close is terminal for its key and does not prove no effect.
			// A pre-send refusal (no live endpoint authority) sent no close and falls through to inspect.
			nextSteps.push(step(CLOSE_STALE_STEP, inspectArgv));
		} else if (kind === "busy" && canonical[0] === "sdk" && outcomeCertainty === "not-applied") {
			// A refused-before-execution request has no operation record to reconcile:
			// point at the busy turn instead of a status lookup that can only say unknown.
			nextSteps.push(
				step(
					"Steer the active turn with `sdk session raw control <sessionId> --op turn.steer`, or wait until the session is idle before sending again.",
					inspectArgv,
				),
			);
		} else if (
			canonical[0] === "sdk" &&
			session &&
			operation &&
			executableValue(session.value) &&
			executableValue(operation.value)
		) {
			nextSteps.push(
				step(
					"Reconcile the existing operation by its complete session and operation references before any replay.",
					["sdk", "session", "status", session.value, operation.value],
				),
			);
		} else if (canonical[0] === "sdk" && kind !== "authorization_denied") {
			nextSteps.push(
				step("Inspect existing session state before deciding whether another operation is safe.", [
					"sdk",
					"session",
					"list",
				]),
			);
		}
		if (
			canonical[0] === "daemon" &&
			input.daemonKind &&
			["telegram", "discord", "slack"].includes(input.daemonKind)
		) {
			nextSteps.push(step("Inspect only the affected daemon target.", ["daemon", "status", input.daemonKind]));
			if ((kind === "daemon_unhealthy" || kind === "daemon_stale") && input.restartJustified === true)
				nextSteps.push(
					step(
						"Restart only this diagnosed daemon after confirming interruption of its work is acceptable.",
						["daemon", "restart", input.daemonKind],
						"interrupts-work",
					),
				);
		}
		if (outcomeCertainty === "unknown")
			nextSteps.push(
				step("The operation outcome is unknown. Reconcile available evidence and do not blindly retry."),
			);
	}
	return {
		code: kind,
		category,
		message: messages[kind],
		retryability,
		outcomeCertainty,
		references,
		nextSteps,
		...(input.partialStatuses === undefined ? {} : { partialStatuses: boundedDaemonStatuses(input.partialStatuses) }),
		...(input.partialResults === undefined ? {} : { partialResults: boundedDaemonResults(input.partialResults) }),
		exitCode: usage ? 2 : 1,
	};
}
function executableValue(value: string): boolean {
	return value.length > 0 && value.length <= 1024 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/.test(value);
}
function serialize(envelope: PublicCommandErrorEnvelope, json: boolean): string {
	if (json) return `${JSON.stringify(envelope)}\n`;
	// JSON quoting escapes terminal controls and preserves complete values. Display
	// strings are not shell commands: executable suggestions remain argv arrays.
	return `COMMAND ${JSON.stringify(envelope.command)}\nERROR ${JSON.stringify(envelope.error)}\n${envelope.diagnostics ? `DIAGNOSTICS ${JSON.stringify(envelope.diagnostics)}\n` : ""}COMPLETE ${envelope.complete}\nEVIDENCE ${JSON.stringify(envelope.evidence)}\nOMITTED_OPTIONAL ${JSON.stringify(envelope.omittedOptional)}\nCONTINUATION ${JSON.stringify(envelope.continuation)}\n`.replace(
		/[\x7f-\x9f\u2028\u2029]/g,
		character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}
function fits(envelope: PublicCommandErrorEnvelope, json: boolean): boolean {
	return Buffer.byteLength(serialize(envelope, json)) <= 8192;
}
function trimSteps(envelope: PublicCommandErrorEnvelope, json: boolean): void {
	while (!fits(envelope, json) && envelope.error.nextSteps.length) {
		envelope.error.nextSteps.pop();
		if (!envelope.omittedOptional.some(item => item.path === "error.nextSteps"))
			envelope.omittedOptional.push({ path: "error.nextSteps", reason: "output_budget" });
	}
}
function omitPartialStatusesForBudget(envelope: PublicCommandErrorEnvelope, json: boolean): void {
	// Completed operation results are the reconciliation payload; the status view is
	// redundant beside them, so the status view is dropped first under budget pressure.
	for (const path of ["error.partialStatuses", "error.partialResults"] as const) {
		const present =
			path === "error.partialStatuses"
				? envelope.error.partialStatuses !== undefined
				: envelope.error.partialResults !== undefined;
		if (!present || fits(envelope, json)) continue;
		if (path === "error.partialStatuses") delete envelope.error.partialStatuses;
		else delete envelope.error.partialResults;
		if (!envelope.omittedOptional.some(item => item.path === path))
			envelope.omittedOptional.push({ path, reason: "output_budget" });
	}
}

function reserveDiagnostics(
	envelope: PublicCommandErrorEnvelope,
	options: RenderPublicCommandFailureOptions,
	failureDiagnostics?: readonly PublicCommandDiagnosticCode[],
): PublicCommandDiagnostic[] {
	// Iterate the static allowlist, not caller-sized input; messages are never caller supplied.
	const diagnostics = (Object.keys(PUBLIC_COMMAND_DIAGNOSTICS) as PublicCommandDiagnosticCode[])
		.filter(code => options.diagnostics?.includes(code) || failureDiagnostics?.includes(code))
		.map(code => ({ code, message: PUBLIC_COMMAND_DIAGNOSTICS[code] }));
	if (diagnostics.length) envelope.omittedOptional.push({ path: "diagnostics", reason: "output_budget" });
	return diagnostics;
}

function includeDiagnostics(
	envelope: PublicCommandErrorEnvelope,
	diagnostics: PublicCommandDiagnostic[],
	json: boolean,
): void {
	if (!diagnostics.length) return;
	const omissions = envelope.omittedOptional;
	envelope.omittedOptional = omissions.filter(item => item.path !== "diagnostics");
	envelope.diagnostics = diagnostics;
	if (!fits(envelope, json)) {
		delete envelope.diagnostics;
		envelope.omittedOptional = omissions;
	}
}
export async function renderPublicCommandFailure(
	error: unknown,
	options: RenderPublicCommandFailureOptions,
): Promise<RenderedPublicCommandFailure> {
	const classified = classifyPublicCommandFailure(error, options.command);
	const { exitCode, ...safeError } = classified;
	const references = safeError.references;
	const json = options.json === true;
	if (options.scopeAgentDir !== undefined) {
		for (const recovery of safeError.nextSteps) {
			if (recovery.argv?.[0] !== "sdk" || recovery.argv.at(-1) === "--help") continue;
			if (options.scopeAgentDir.length <= 1024 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(options.scopeAgentDir))
				recovery.argv.push(`--agent-dir=${options.scopeAgentDir}`);
			else {
				delete recovery.executable;
				delete recovery.argv;
			}
		}
	}
	const envelope: PublicCommandErrorEnvelope = {
		schema: "gjc.command-error",
		version: 1,
		ok: false,
		command: commandPath(options.command),
		error: { ...safeError, references: [] },
		omittedOptional: [],
		complete: true,
		evidence: { status: "inline" },
		continuation: null,
	};
	const diagnostics = reserveDiagnostics(envelope, options, normalizePublicCommandFailure(error).input.diagnostics);
	// Avoid serializing a caller-sized reference merely to discover it cannot fit.
	let overflow = false;
	for (const reference of references) {
		if (reference.value.length > 8192) {
			overflow = true;
			continue;
		}
		envelope.error.references.push(reference);
		if (!fits(envelope, json)) trimSteps(envelope, json);
		if (!fits(envelope, json)) {
			envelope.error.references.pop();
			overflow = true;
		}
	}
	trimSteps(envelope, json);
	if (overflow) {
		envelope.complete = false;
		const retained =
			options.agentDir === undefined
				? { status: "unavailable" as const, reason: "io_error" as const, requiredBytes: null }
				: await publishCommandEvidence(
						{ agentDir: options.agentDir, command: envelope.command, error: classified, references },
						{ family: envelope.command[0] as "sdk" | "daemon", scopeAgentDir: options.scopeAgentDir, json },
					);
		if (retained.status === "retained") {
			envelope.evidence = {
				status: "retained",
				id: retained.id,
				sha256: retained.sha256,
				bytes: retained.bytes,
				expiresAt: retained.expiresAt,
			};
			envelope.continuation = retained.continuation;
		} else {
			envelope.evidence = {
				status: "unavailable",
				reason: retained.reason,
				requiredBytes: retained.requiredBytes,
				missingKinds: [...new Set(references.map(ref => ref.kind))],
				warning: EVIDENCE_UNAVAILABLE_WARNING,
			};
		}
		trimSteps(envelope, json);
		omitPartialStatusesForBudget(envelope, json);
		while (!fits(envelope, json) && envelope.error.references.length) envelope.error.references.pop();
		if (envelope.evidence.status === "unavailable") {
			const included = new Set(envelope.error.references);
			envelope.evidence.missingKinds = [
				...new Set(references.filter(ref => !included.has(ref)).map(ref => ref.kind)),
			];
		}
	}
	// Text control escaping can expand a locator beyond its JSON admission size.
	// Never advertise a continuation that cannot be represented within this mode.
	if (!fits(envelope, json)) {
		envelope.complete = false;
		envelope.continuation = null;
		envelope.evidence = {
			status: "unavailable",
			reason: "locator_too_large",
			requiredBytes: envelope.evidence.status === "retained" ? envelope.evidence.bytes : null,
			missingKinds: [...new Set(references.map(ref => ref.kind))],
			warning: EVIDENCE_UNAVAILABLE_WARNING,
		};
		trimSteps(envelope, json);
		while (!fits(envelope, json) && envelope.error.references.length) envelope.error.references.pop();
	}
	includeDiagnostics(envelope, diagnostics, json);
	omitPartialStatusesForBudget(envelope, json);
	const output = serialize(envelope, json);
	return { stdout: json ? output : "", stderr: json ? "" : output, exitCode, envelope };
}

/** Retrieval failures never recursively publish evidence or replay an operation. */
export function renderPublicEvidenceUnavailable(
	unavailable: { reason: EvidenceUnavailableReason; requiredBytes: number | null },
	options: RenderPublicCommandFailureOptions,
): RenderedPublicCommandFailure {
	const { exitCode: _exitCode, ...error } = classifyPublicCommandFailure(
		new PublicCommandFailure({ kind: "operation_failed", proof: "pre-effect" }),
		options.command,
	);
	const envelope: PublicCommandErrorEnvelope = {
		schema: "gjc.command-error",
		version: 1,
		ok: false,
		command: commandPath(options.command),
		error: {
			...error,
			code: "evidence_unavailable",
			message: "Retained command evidence is unavailable; do not replay the original operation.",
		},
		omittedOptional: [],
		complete: false,
		evidence: {
			status: "unavailable",
			reason: unavailable.reason,
			requiredBytes: unavailable.requiredBytes,
			missingKinds: [],
			warning: EVIDENCE_UNAVAILABLE_WARNING,
		},
		continuation: null,
	};
	const diagnostics = reserveDiagnostics(envelope, options);
	trimSteps(envelope, options.json === true);
	includeDiagnostics(envelope, diagnostics, options.json === true);
	const output = serialize(envelope, options.json === true);
	return { stdout: options.json ? output : "", stderr: options.json ? "" : output, exitCode: 1, envelope };
}
