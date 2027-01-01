import { logger } from "@gajae-code/utils";
import type { Settings } from "../config/settings";
import type { OutboundSecretSnapshot } from "../spotlight/config";
import { type CompletionTextRedaction, redactCompletionText } from "../tools/output-meta";

export const MASKED_STREAM_MAX_PENDING_CHARS = 64 * 1024;
export const MASKED_STREAM_WITHHELD =
	"[Output withheld because background output redaction failed or exceeded buffering limits.]";

export interface MaskedStreamRedaction {
	readonly snapshot?: OutboundSecretSnapshot;
	readonly admissionFailed?: boolean;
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
	let holdAll = false;
	let carryLines = 0;
	for (const entry of options.redaction.snapshot?.entries ?? []) {
		if (entry.type === "regex") {
			holdAll = true;
			continue;
		}
		if (entry.type !== "plain") continue;
		const lines = entry.content.split(/\r\n|\r|\n/).length - 1;
		if (lines > carryLines) carryLines = lines;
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
	const cutFor = (text: string, final: boolean): number => {
		if (final) return text.length;
		if (holdAll) return 0;
		const totalNewlines = countNewlines(text);
		if (totalNewlines <= carryLines) return 0;
		return indexAfterNthNewline(text, totalNewlines - carryLines);
	};
	const processPending = async (final: boolean): Promise<void> => {
		if (withheld || pending.length === 0) return;
		if (pending.length > MASKED_STREAM_MAX_PENDING_CHARS) {
			withhold();
			return;
		}
		const snapshot = pending;
		const cut = cutFor(snapshot, final);
		if (cut <= 0) return;
		const rawPart = snapshot.slice(0, cut);
		// Detach the raw prefix before awaiting redaction so chunks pushed during
		// secret-file I/O are never overwritten; they remain after maskedTail.
		pending = "";
		const redacted = await (options.redact
			? options.redact(snapshot)
			: redactCompletionText(options.settings, snapshot, options.redaction));
		if (withheld) return;
		if (!redacted.ok) {
			withhold(redacted.message);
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
			if (pending.length > MASKED_STREAM_MAX_PENDING_CHARS && cutFor(pending, false) <= 0) {
				withheld = true;
				pending = "";
				void enqueue(async () => {
					options.emit(MASKED_STREAM_WITHHELD);
				});
				return;
			}
			if (cutFor(pending, false) > 0) void enqueue(() => processPending(false));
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
