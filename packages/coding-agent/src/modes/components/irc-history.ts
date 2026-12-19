import * as crypto from "node:crypto";
import { wrapTextWithAnsi } from "@gajae-code/tui";
import type { IrcObservationLedger, IrcObservationRecord } from "../irc-observation-ledger";
import { formatIrcMessageBlock, projectIrcText } from "../utils/irc-message";

export const IRC_HISTORY_MAX_RENDER_ROWS = 2_048;
const IRC_HISTORY_MAX_RENDER_SOURCE_UTF8_BYTES = 64 * 1_024;
const IRC_HISTORY_OLDER_MESSAGES_ELISION = "… older IRC messages elided …";
const IRC_HISTORY_MESSAGE_ELISION = "  … message elided …";

export const __ircHistoryPerfCounters = {
	enabled: false,
	projectionMemoHits: 0,
	projectionMemoMisses: 0,
	recordsVisited: 0,
	sourceBytes: 0,
	rows: 0,
	wrapCalls: 0,
	snapshot() {
		return {
			projectionMemoHits: this.projectionMemoHits,
			projectionMemoMisses: this.projectionMemoMisses,
			recordsVisited: this.recordsVisited,
			sourceBytes: this.sourceBytes,
			rows: this.rows,
			wrapCalls: this.wrapCalls,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.projectionMemoHits = 0;
		this.projectionMemoMisses = 0;
		this.recordsVisited = 0;
		this.sourceBytes = 0;
		this.rows = 0;
		this.wrapCalls = 0;
	},
};

type SemanticLine = Readonly<{
	observationId?: string;
	kind: "header" | "body" | "elision" | "blank";
	text: string;
	sender?: string;
	recipient?: string;
	time?: string;
}>;
export type IrcHistorySemanticProjection = Readonly<{ token: string; lines: readonly SemanticLine[] }>;
const projectionMemo = new WeakMap<
	IrcObservationLedger,
	{ epoch: number; width: number; projection: IrcHistorySemanticProjection }
>();

function semanticProjectionToken(lines: readonly SemanticLine[]): string {
	const hash = crypto.createHash("sha256");
	const length = Buffer.allocUnsafe(4);
	const writeField = (value: string | undefined): void => {
		length.writeUInt32BE(value === undefined ? 0xffffffff : Buffer.byteLength(value, "utf8"));
		hash.update(length);
		if (value !== undefined) hash.update(value, "utf8");
	};

	hash.update("gjc:irc:history-semantic-projection:v1\0");
	length.writeUInt32BE(lines.length);
	hash.update(length);
	for (const line of lines) {
		writeField(line.kind);
		writeField(line.text);
		writeField(line.sender);
		writeField(line.recipient);
		writeField(line.time);
	}
	return hash.digest("hex");
}

function projectRecord(
	record: IrcObservationRecord,
	width: number,
	maxRows: number,
	maxSourceUtf8Bytes: number,
): { lines: SemanticLine[]; sourceUtf8Bytes: number; truncated: boolean } {
	const bodyWidth = Math.max(1, width - 2);
	const sourceLimit = Math.min(maxSourceUtf8Bytes, Math.max(0, maxRows - 1) * bodyWidth);
	const clipped = projectIrcText(record.text, sourceLimit);
	const block = formatIrcMessageBlock({ ...record, text: clipped.text });
	const lines: SemanticLine[] = [
		{
			kind: "header",
			observationId: record.observationId,
			text: `${block.sender} → ${block.recipient} · ${block.time}`,
			sender: block.sender,
			recipient: block.recipient,
			time: block.time,
		},
	];
	let truncated = clipped.truncated;
	body: for (const bodyLine of block.bodyLines) {
		if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.wrapCalls++;
		for (const wrappedLine of wrapTextWithAnsi(bodyLine, bodyWidth)) {
			if (lines.length >= maxRows) {
				truncated = true;
				break body;
			}
			lines.push({ kind: "body", text: `  ${wrappedLine}`, observationId: record.observationId });
		}
	}
	if (truncated && maxRows > 1) {
		const marker: SemanticLine = { kind: "elision", text: IRC_HISTORY_MESSAGE_ELISION };
		if (lines.length >= maxRows) lines[maxRows - 1] = marker;
		else lines.push(marker);
	}
	return { lines, sourceUtf8Bytes: clipped.utf8Bytes, truncated };
}

/** The authoritative bounded, display-neutral IRC history projection. */
export function getIrcHistorySemanticProjection(
	ledger: IrcObservationLedger,
	width: number,
): IrcHistorySemanticProjection {
	if (width <= 0) return { token: "", lines: [] };
	const memo = projectionMemo.get(ledger);
	const cachedProjection = memo?.epoch === ledger.mutationEpoch && memo.width === width ? memo.projection : undefined;
	if (cachedProjection) {
		if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.projectionMemoHits++;
		return cachedProjection;
	}
	if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.projectionMemoMisses++;
	const newestFirstBlocks: SemanticLine[][] = [];
	let renderedRows = 0;
	let renderedSourceUtf8Bytes = 0;
	const records = ledger.getHistoryRecords();
	let omittedOlderRecords = (records[0]?.sequence ?? 0) > 0;
	for (let index = records.length - 1; index >= 0; index--) {
		if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.recordsVisited++;
		const separatorRows = newestFirstBlocks.length > 0 ? 1 : 0;
		const availableRows = IRC_HISTORY_MAX_RENDER_ROWS - renderedRows - separatorRows - 2;
		const availableSourceUtf8Bytes = IRC_HISTORY_MAX_RENDER_SOURCE_UTF8_BYTES - renderedSourceUtf8Bytes;
		const minimumRecordRows = records[index].text.length > 0 ? 2 : 1;
		if (availableRows < minimumRecordRows || (availableSourceUtf8Bytes <= 0 && records[index].text.length > 0)) {
			omittedOlderRecords = true;
			break;
		}
		const projected = projectRecord(records[index], width, availableRows, availableSourceUtf8Bytes);
		newestFirstBlocks.push(projected.lines);
		renderedRows += separatorRows + projected.lines.length;
		renderedSourceUtf8Bytes += projected.sourceUtf8Bytes;
		if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.sourceBytes += projected.sourceUtf8Bytes;
		if (projected.truncated) {
			omittedOlderRecords ||= index > 0;
			break;
		}
	}
	const lines: SemanticLine[] = omittedOlderRecords
		? [{ kind: "elision", text: IRC_HISTORY_OLDER_MESSAGES_ELISION }]
		: [];
	for (const block of newestFirstBlocks.reverse()) {
		if (lines.length > 0) lines.push({ kind: "blank", text: "" });
		lines.push(...block);
	}
	const bounded = lines.slice(0, IRC_HISTORY_MAX_RENDER_ROWS);
	if (__ircHistoryPerfCounters.enabled) __ircHistoryPerfCounters.rows += bounded.length;
	const projection = { token: semanticProjectionToken(bounded), lines: bounded };
	projectionMemo.set(ledger, { epoch: ledger.mutationEpoch, width, projection });
	return projection;
}

export function getIrcHistorySemanticToken(ledger: IrcObservationLedger, width: number): string {
	return getIrcHistorySemanticProjection(ledger, width).token;
}
