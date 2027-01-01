import { logger } from "@gajae-code/utils";
import type { Settings } from "../config/settings";
import type { OutboundSecretSnapshot } from "../spotlight/config";
import { type CompletionTextRedaction, resolveCompletionRedaction } from "../tools/output-meta";

export const MASKED_STREAM_MAX_PENDING_CHARS = 64 * 1024;
export const MASKED_STREAM_WITHHELD =
	"[Output withheld because background output redaction failed or exceeded buffering limits.]";

export interface MaskedStreamRedaction {
	readonly snapshot?: OutboundSecretSnapshot;
	readonly admissionFailed?: boolean;
}

interface MaskedStreamPlan {
	readonly carryLines: number;
	readonly holdAll: boolean;
	readonly redact?: (text: string) => string;
}

function countNewlines(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return count;
}

function indexAfterNthNewline(text: string, count: number): number {
	if (count <= 0) return 0;
	let seen = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) !== 10) continue;
		seen += 1;
		if (seen === count) return i + 1;
	}
	return text.length;
}

export function createMaskedStreamBatcher(options: {
	settings: Settings;
	redaction: MaskedStreamRedaction;
	emit: (text: string) => void;
	redact?: (text: string) => Promise<CompletionTextRedaction>;
}): { push: (chunk: string) => void; flush: () => Promise<void>; idle: () => Promise<void> } {
	const active =
		options.redaction.admissionFailed === true ||
		options.settings.get("secrets.enabled") === true ||
		(options.redaction.snapshot?.entries.length ?? 0) > 0;
	if (!active) {
		return {
			push: chunk => {
				if (chunk) options.emit(chunk);
			},
			flush: async () => {},
			idle: async () => {},
		};
	}
	let admissionHoldAll = false;
	let admissionCarryLines = 0;
	for (const entry of options.redaction.snapshot?.entries ?? []) {
		if (entry.type === "regex") {
			admissionHoldAll = true;
			continue;
		}
		if (entry.type !== "plain") continue;
		const lines = entry.content.split(/\r\n|\r|\n/).length - 1;
		if (lines > admissionCarryLines) admissionCarryLines = lines;
	}
	let pending = "";
	let withheld = false;
	let chain = Promise.resolve();
	const enqueue = (operation: () => Promise<void>): Promise<void> => {
		const next = chain.then(operation).catch(error => {
			logger.warn("Background output redaction failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
		chain = next;
		return next;
	};
	const withhold = (message = MASKED_STREAM_WITHHELD): void => {
		if (withheld) return;
		withheld = true;
		pending = "";
		options.emit(message);
	};
	const cutFor = (text: string, final: boolean, holdAll: boolean, carryLines: number): number => {
		if (final) return text.length;
		if (holdAll) return 0;
		const totalNewlines = countNewlines(text);
		if (totalNewlines <= carryLines) return 0;
		return indexAfterNthNewline(text, totalNewlines - carryLines);
	};
	const resolvePlan = async (): Promise<CompletionTextRedaction | MaskedStreamPlan> => {
		if (options.redact) {
			return {
				carryLines: admissionCarryLines,
				holdAll: admissionHoldAll,
			};
		}
		const resolution = await resolveCompletionRedaction(options.settings, options.redaction);
		return resolution.ok ? resolution.plan : resolution;
	};
	const processPending = async (final: boolean): Promise<void> => {
		if (withheld || pending.length === 0) return;
		if (pending.length > MASKED_STREAM_MAX_PENDING_CHARS) {
			withhold();
			return;
		}
		const snapshot = pending;
		// Detach the raw snapshot before awaiting secret-file I/O so concurrent
		// pushes remain ordered after the processed tail instead of being overwritten.
		pending = "";
		const planOrFailure = await resolvePlan();
		if (withheld) return;
		if ("ok" in planOrFailure && planOrFailure.ok === false) {
			withhold(planOrFailure.message);
			return;
		}
		const plan = planOrFailure as MaskedStreamPlan;
		const cut = cutFor(snapshot, final, plan.holdAll, plan.carryLines);
		if (cut <= 0) {
			pending = snapshot + pending;
			if (pending.length > MASKED_STREAM_MAX_PENDING_CHARS) withhold();
			return;
		}
		const rawPart = snapshot.slice(0, cut);
		let redacted: CompletionTextRedaction;
		if (options.redact) {
			redacted = await options.redact(snapshot);
		} else if (!plan.redact) {
			redacted = { ok: true, text: snapshot };
		} else {
			try {
				const text = plan.redact(snapshot);
				redacted =
					countNewlines(text) === countNewlines(snapshot)
						? { ok: true, text }
						: { ok: false, message: "[output withheld: secret redaction changed line layout]" };
			} catch {
				redacted = { ok: false, message: "[output withheld: secret redaction failed]" };
			}
		}
		if (withheld) return;
		if (!redacted.ok) {
			withhold(redacted.message);
			return;
		}
		if (withheld) return;
		if (countNewlines(redacted.text) !== countNewlines(snapshot)) {
			withhold("[output withheld: secret redaction changed line layout]");
			return;
		}
		if (final) {
			if (redacted.text) options.emit(redacted.text);
			return;
		}
		const maskedCut = indexAfterNthNewline(redacted.text, countNewlines(rawPart));
		const emitPart = redacted.text.slice(0, maskedCut);
		const maskedTail = redacted.text.slice(maskedCut);
		pending = maskedTail + pending;
		if (pending.length > MASKED_STREAM_MAX_PENDING_CHARS) {
			withhold();
			return;
		}
		if (emitPart) options.emit(emitPart);
	};
	return {
		push(chunk: string): void {
			if (withheld || !chunk) return;
			pending += chunk;
			if (
				pending.length > MASKED_STREAM_MAX_PENDING_CHARS &&
				cutFor(pending, false, admissionHoldAll, admissionCarryLines) <= 0
			) {
				withheld = true;
				pending = "";
				void enqueue(async () => {
					options.emit(MASKED_STREAM_WITHHELD);
				});
				return;
			}
			if (cutFor(pending, false, admissionHoldAll, admissionCarryLines) > 0) {
				void enqueue(() => processPending(false));
			}
		},
		async flush(): Promise<void> {
			while (!withheld) {
				await enqueue(() => processPending(true));
				if (withheld) break;
				await chain;
				if (pending.length === 0) break;
			}
			await chain;
		},
		async idle(): Promise<void> {
			await chain;
		},
	};
}
