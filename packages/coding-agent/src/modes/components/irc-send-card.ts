import type { IrcDetails, IrcObservationLink } from "../../tools/irc";
import type { IrcObservationPresence } from "../irc-observation-presence";
import { normalizeIrcIdentity } from "../utils/irc-message";

export type IrcToolCardPhase = "awaiting-reply" | "sending" | "broadcasting";

export type IrcToolCardPresentation =
	| { kind: "full" }
	| { kind: "hidden" }
	| { kind: "compact"; recipient: string; phase: IrcToolCardPhase };

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function requiredObservationIds(details: Partial<IrcDetails>): string[] | null {
	if (!Array.isArray(details.delivered) || details.delivered.length === 0) return null;
	if (!details.delivered.every(nonEmptyString)) return null;
	if (Array.isArray(details.failed) && details.failed.length > 0) return null;
	if (Array.isArray(details.notFound) && details.notFound.length > 0) return null;
	if (!Array.isArray(details.observations) || details.observations.length !== details.delivered.length) return null;

	const links = new Map<string, IrcObservationLink>();
	for (const link of details.observations) {
		if (!link || typeof link !== "object" || !nonEmptyString(link.target)) return null;
		if (!nonEmptyString(link.incomingObservationId)) return null;
		if (link.replyObservationId !== undefined && !nonEmptyString(link.replyObservationId)) return null;
		if (links.has(link.target)) return null;
		links.set(link.target, link);
	}

	const required: string[] = [];
	for (const target of details.delivered) {
		const link = links.get(target);
		if (!link) return null;
		required.push(link.incomingObservationId);
		if (link.replyObservationId !== undefined) required.push(link.replyObservationId);
	}

	const replies = Array.isArray(details.replies) ? details.replies : [];
	for (const reply of replies) {
		if (!reply || typeof reply !== "object" || !nonEmptyString(reply.from)) return null;
		const link = links.get(reply.from);
		if (!link?.replyObservationId) return null;
		required.push(link.replyObservationId);
	}
	return required;
}

function canHideSuccessfulSend(details: Partial<IrcDetails>, presence: IrcObservationPresence | undefined): boolean {
	if (!presence) return false;
	const required = requiredObservationIds(details);
	return required?.every(id => presence.isObservationPresent(id)) === true;
}

/** True while a completed successful send is still waiting for observation blocks it can link to. */
export function ircSendAwaitsObservation(input: {
	args: unknown;
	result: { details?: unknown; isError?: boolean } | undefined;
	isPartial: boolean;
	presence?: IrcObservationPresence;
}): boolean {
	if (!input.presence || !input.result || input.isPartial || input.result.isError) return false;
	const args = input.args && typeof input.args === "object" ? (input.args as Record<string, unknown>) : undefined;
	const details =
		input.result.details && typeof input.result.details === "object"
			? (input.result.details as Partial<IrcDetails>)
			: undefined;
	const op = typeof args?.op === "string" ? args.op : details?.op;
	if (op !== "send" || details?.op !== "send") return false;
	const required = requiredObservationIds(details);
	if (required === null) return false;
	return required.some(id => !input.presence!.isObservationPresent(id));
}

/**
 * Resolve the visible card for an `irc` tool call. A successful `send` hides
 * its card only when every linked observation block is genuinely present in
 * this transcript; everything else keeps a full card, and a waiting send with
 * its observation block already visible compacts to a single progress row.
 */
export function resolveIrcToolCardPresentation(input: {
	toolCallId?: string;
	args: unknown;
	result?: { details?: unknown; isError?: boolean } | undefined;
	isPartial: boolean;
	presence?: IrcObservationPresence;
}): IrcToolCardPresentation {
	const args = input.args && typeof input.args === "object" ? (input.args as Record<string, unknown>) : undefined;
	const details =
		input.result?.details && typeof input.result.details === "object"
			? (input.result.details as Partial<IrcDetails>)
			: undefined;
	const op = typeof args?.op === "string" ? args.op : details?.op;
	if (op !== "send") return { kind: "full" };
	if (input.result?.isError) return { kind: "full" };

	if (!input.result || input.isPartial) {
		const toolCallId = input.toolCallId;
		if (!toolCallId || !input.presence?.hasToolCallObservation(toolCallId)) return { kind: "full" };
		const rawTo =
			(typeof args?.to === "string" && args.to.trim()) ||
			(typeof details?.to === "string" && details.to.trim()) ||
			"?";
		const recipient = normalizeIrcIdentity(rawTo);
		const awaitReply = typeof args?.awaitReply === "boolean" ? args.awaitReply : recipient !== "all";
		const phase: IrcToolCardPhase = awaitReply ? "awaiting-reply" : recipient === "all" ? "broadcasting" : "sending";
		return { kind: "compact", recipient, phase };
	}

	if (details?.op !== "send") return { kind: "full" };
	if (!canHideSuccessfulSend(details, input.presence)) return { kind: "full" };
	return { kind: "hidden" };
}
