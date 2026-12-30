import type { AskAnswerSource } from "../../tools/index";

/**
 * Host-attested interactive ask sources created by the built-in notification
 * runtime. Membership is module-private: public registry callers cannot label
 * an arbitrary callback as human-origin for human-blocked asks.
 */
const hostAttestedAskAnswerSources = new WeakSet<AskAnswerSource>();

/** Internal: mark an ask source created by the host notification runtime. */
export function attestHostAskAnswerSource<T extends AskAnswerSource>(source: T): T {
	hostAttestedAskAnswerSources.add(source);
	return source;
}

/** Whether `source` was created and attested by the host notification runtime. */
export function isHostAttestedAskAnswerSource(source: AskAnswerSource | undefined): boolean {
	return source !== undefined && hostAttestedAskAnswerSources.has(source);
}
