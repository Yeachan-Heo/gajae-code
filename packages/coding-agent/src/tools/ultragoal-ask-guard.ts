import type { AgentTool } from "@gajae-code/agent-core";
import { resolveRalplanCurrentFinal, selectsRalplanApprovalGate } from "../gjc-runtime/ralplan-current-final";
import {
	consumeUltragoalAskNudge,
	isUltragoalAskBlocked,
	isUltragoalPauseBlocked,
	type UltragoalAskBlockDiagnostic,
} from "../gjc-runtime/ultragoal-guard";
import { isBuiltinAskTool } from "./ask";
import { LazyAgentTool } from "./descriptors";
import { ToolAbortError, ToolError } from "./tool-errors";

// A wrapper marker must never land on the target: a second guard pass would then
// treat the raw tool as guarded and hand it back without the cancellation fence.
const guardedAskTools = new WeakSet<AgentTool>();

export interface UltragoalAskGuardContext {
	/**
	 * GJC session id of the session asking the question. This is the guard's only
	 * identity input: durable Ultragoal state and the nudge budget are bound to it
	 * exclusively. Active-skill metadata is deliberately NOT part of this context —
	 * a snapshot restored from another session carries that session's id, and
	 * treating it as the caller's identity leaked a foreign run into the guard.
	 */
	sessionId?: string | null;
	/**
	 * The session's project-settings isolation policy. When true, the ask nudge
	 * budget resolves against the effective session profile without consulting
	 * project settings.
	 */
	skipProjectSettings?: boolean;
}

/**
 * Whether a human-blocked receipt still names the current verified human-only
 * blocker: no newer classification, a fresh clean pause verdict against the
 * current plan, and its single ask unspent. Re-run under the ledger lock when
 * the ask is reserved, so a receipt superseded after the guard ran is refused.
 */
export async function isHumanBlockedAskReceiptCurrent(
	cwd: string,
	receipt: { sessionId: string; classificationEventId: string },
): Promise<boolean> {
	const pause = await isUltragoalPauseBlocked(cwd, { sessionId: receipt.sessionId });
	return !pause.blocked && !pause.askSpent && pause.classificationEventId === receipt.classificationEventId;
}

/** Why the guard let an `ask` through, for the caller that has to settle it. */
export interface UltragoalAskAdmission {
	/**
	 * Set when a verified human-only blocker admitted the ask. Each `human_blocked`
	 * classification admits one question: the caller reserves it with
	 * `recordUltragoalHumanBlockedAskReserved` before asking, then records the
	 * answer or releases the reservation.
	 */
	humanBlockedReceipt?: { sessionId: string; classificationEventId: string };
}

export function formatUltragoalAskBlockMessage(diagnostic: UltragoalAskBlockDiagnostic): string {
	return [
		diagnostic.message,
		`Ultragoal ask guard blocked ask (source: ${diagnostic.source}; reason: ${diagnostic.reason}).`,
		"Use `gjc ultragoal record-review-blockers` to record the blocker instead of asking the user.",
	].join("\n");
}

export async function assertUltragoalAskAllowed(
	cwd: string,
	context: UltragoalAskGuardContext = {},
	agentDir?: string,
	pendingQuestions?: unknown,
): Promise<UltragoalAskAdmission | undefined> {
	// Durable Ultragoal state is session-scoped, so only the caller's own run may
	// block `ask`. An anonymous caller has no run attributable to it, so the guard
	// fails open instead of falling back to GJC_SESSION_ID or an auto-detected
	// session: either can name another (possibly dead) session's abandoned run and
	// would make `ask` unusable for every session in the repository.
	const sessionId = context.sessionId?.trim();
	if (!sessionId) return;
	const diagnostic = await isUltragoalAskBlocked(cwd, { sessionId });
	if (!diagnostic.active) return;
	// The one ask that may proceed while a goal is blocked is the execution
	// approval for an authenticated current ralplan final (issue #6578). The
	// request must select that gate and the final must validate on disk; a
	// caller-declared tag alone never lifts the guard. AskTool still captures and
	// authenticates the publication it records consent against.
	if (selectsRalplanApprovalGate(pendingQuestions)) {
		const resolution = await resolveRalplanCurrentFinal({
			cwd,
			sessionId,
			agentDir,
			skipProjectSettings: context.skipProjectSettings === true,
		});
		if (resolution.ok) return;
		throw new ToolError(`Ultragoal ask guard refused the ralplan execution approval: ${resolution.refusal.reason}`);
	}
	// A verified human-only blocker is the other ask that may proceed. The pause
	// gate already proves it: the latest classification is `human_blocked` and a
	// fresh clean terminal-critic verdict is bound to it. Once the run may park
	// for the user, refusing the question that states what the user must provide
	// only forces the same request into unstructured prose. The receipt is the
	// whole authority: it goes stale on any required-goal change or newer
	// classification, and unreadable state still fails closed. Unlike the pause
	// surface, no try-harder nudge is spent first: a nudge would only delay the
	// question the receipt already proves is the user's to answer.
	//
	// One `human_blocked` classification admits one answered question. The guard
	// cannot judge whether a question is about the blocker, so it bounds the
	// count instead: a single-question ask only, and AskTool records the answer
	// against the classification, which then stops admitting. A cancelled ask
	// leaves it unspent; a spent one is refused like any other ask.
	let guardRefusalReason: string | undefined;
	if (diagnostic.source !== "durable_state_unreadable") {
		const pause = await isUltragoalPauseBlocked(cwd, { sessionId });
		if (pause.guardRefusal) guardRefusalReason = pause.reason;
		if (!pause.blocked) {
			if (!pause.classificationEventId) return;
			if (!pause.askSpent) {
				const questions = (pendingQuestions as { questions?: unknown } | undefined)?.questions;
				if (!Array.isArray(questions) || questions.length !== 1) {
					throw new ToolError(
						"Ultragoal ask guard: a verified human-only blocker admits exactly one question. Ask the single question that states what the user must provide.",
					);
				}
				// A verified human-only blocker permits the ask. The receipt (classification +
				// verdict) is validated at admission time and re-validated under the ledger lock
				// when the ask is reserved, so a superseded classification cannot admit a stale ask.
				return {
					humanBlockedReceipt: {
						sessionId,
						classificationEventId: pause.classificationEventId,
					},
				};
			}
		}
	}
	const nudge = await consumeUltragoalAskNudge(cwd, sessionId, agentDir, context.skipProjectSettings === true);
	if (nudge.nudged) throw new ToolError(nudge.message);
	if (guardRefusalReason) throw new ToolError(`Ultragoal ask guard blocked ask: ${guardRefusalReason}`);
	throw new ToolError(formatUltragoalAskBlockMessage(diagnostic));
}

export function guardToolForUltragoalAsk<T extends AgentTool>(
	tool: T,
	getCwd: () => string,
	getContext: () => UltragoalAskGuardContext = () => ({}),
	getSessionAgentDir: () => string | undefined = () => undefined,
): T {
	if (tool.name !== "ask") return tool;
	if (guardedAskTools.has(tool)) return tool;
	const wrapped = new Proxy(tool, {
		get(target, prop) {
			if (prop !== "execute") return Reflect.get(target, prop);
			return async (...args: unknown[]): Promise<unknown> => {
				// The wrapper runs BEFORE AskTool.execute(): resolve the nudge
				// budget against the SESSION profile, never the process-global one.
				// The caller session id is the only binding, so a foreign session's
				// durable run can never gate this ask.
				const admission = await assertUltragoalAskAllowed(getCwd(), getContext(), getSessionAgentDir(), args[1]);

				// Only the built-in AskTool reserves, records and releases the single
				// human-blocked ask, so nothing else may run on that admission. The
				// registry hands out the built-in behind a lazy facade: judge the
				// implementation the facade dispatches to, not the facade.
				if (admission?.humanBlockedReceipt && !isBuiltinAskTool(await LazyAgentTool.implementationOf(target))) {
					throw new ToolError(
						"Ultragoal ask guard: custom ask tools are not permitted for human-blocked admits. Only the built-in AskTool supports durable one-question settlement.",
					);
				}

				// The guard awaits; do not start the ask if the call was cancelled.
				const signal = args[2] as AbortSignal | undefined;
				if (signal?.aborted) throw new ToolAbortError();
				return Reflect.apply(target.execute, target, args);
			};
		},
	}) as T;
	guardedAskTools.add(wrapped);
	return wrapped as T;
}
