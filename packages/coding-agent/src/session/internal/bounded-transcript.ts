import type { ConfiguredModelChain, ConfiguredModelChainEntry, FileEntry } from "../session-manager";

/**
 * Bounded first-open transcript scan limits. The eager authoritative path handles
 * anything outside these bounds; the bounded path only ever fails closed to it.
 */
export const BOUNDED_FIRST_OPEN_MAX_LINE_BYTES = 8 * 1024 * 1024;

export type BoundedLineScanFailure = "read_failed" | "oversized_line" | "unterminated" | "aborted";

/**
 * Stream a JSONL transcript in bounded 64 KiB range reads without materializing
 * the whole file or building an entry graph. `visit(lineStart, lineBytes)` is
 * invoked for every newline-terminated line with its exact absolute byte offset
 * and exact bytes including the trailing "\n"; returning `false` aborts with
 * `"aborted"`. Returns a failure reason when the file is not exactly
 * newline-terminated, any line exceeds `BOUNDED_FIRST_OPEN_MAX_LINE_BYTES`, or a
 * range read fails — the caller then fails closed to the eager authoritative
 * path. Returns `undefined` only after every byte was consumed as a complete
 * newline-terminated line.
 */
const boundedJsonLineDecoder = new TextDecoder("utf-8", { fatal: true });
export function decodeBoundedJsonLine(lineBytes: Uint8Array): string {
	const length = lineBytes.at(-1) === 0x0a ? lineBytes.byteLength - 1 : lineBytes.byteLength;
	return boundedJsonLineDecoder.decode(lineBytes.subarray(0, length));
}

export function createBoundedLineChunkConsumer(
	visit: (lineStart: number, lineBytes: Uint8Array) => boolean | undefined,
): {
	consume(chunk: Buffer, chunkStart: number): BoundedLineScanFailure | undefined;
	hasLargePendingLine(): boolean;
	finish(includeUnterminated?: boolean): BoundedLineScanFailure | undefined;
} {
	let pendingChunks: Buffer[] = [];
	let pendingBytes = 0;
	let pendingStart = 0;
	return {
		consume(chunk, chunkStart) {
			let consumed = 0;
			for (;;) {
				const newline = chunk.indexOf(0x0a, consumed);
				if (newline < 0) break;
				const segment = chunk.subarray(consumed, newline + 1);
				const lineStart = pendingChunks.length === 0 ? chunkStart + consumed : pendingStart;
				const lineBytes = pendingBytes + segment.byteLength;
				if (lineBytes > BOUNDED_FIRST_OPEN_MAX_LINE_BYTES) return "oversized_line";
				let line = segment;
				if (pendingChunks.length > 0) {
					pendingChunks.push(segment);
					line = Buffer.concat(pendingChunks, lineBytes);
				}
				pendingChunks = [];
				pendingBytes = 0;
				if (visit(lineStart, line) === false) return "aborted";
				consumed = newline + 1;
			}
			if (consumed < chunk.byteLength) {
				if (pendingChunks.length === 0) pendingStart = chunkStart + consumed;
				const remainder = chunk.subarray(consumed);
				pendingBytes += remainder.byteLength;
				if (pendingBytes > BOUNDED_FIRST_OPEN_MAX_LINE_BYTES) return "oversized_line";
				pendingChunks.push(remainder);
			}
			return undefined;
		},
		hasLargePendingLine() {
			return pendingBytes >= 256 * 1024;
		},
		finish(includeUnterminated = false) {
			if (pendingBytes === 0) return undefined;
			if (!includeUnterminated) return "unterminated";
			const line = Buffer.concat(pendingChunks, pendingBytes);
			pendingChunks = [];
			pendingBytes = 0;
			return visit(pendingStart, line) === false ? "aborted" : undefined;
		},
	};
}

export function preservesGlobalProfile(chain: Partial<ConfiguredModelChain>): boolean {
	return (
		chain.role === "default" &&
		chain.origin === "model_selection" &&
		chain.cleared !== true &&
		chain.preserveGlobalProfile === true
	);
}

export function normalizeConfiguredModelChainEntry(entry: unknown): ConfiguredModelChain | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const candidate = entry as Partial<ConfiguredModelChainEntry>;
	if (typeof candidate.role !== "string" || candidate.role.length === 0) return undefined;
	if (candidate.cleared === true) {
		return {
			role: candidate.role,
			entries: [],
			origin: typeof candidate.origin === "string" ? candidate.origin : "session",
			...("sessionModelProfileState" in candidate && candidate.sessionModelProfileState !== undefined
				? { sessionModelProfileState: candidate.sessionModelProfileState }
				: {}),
			explicitHead: candidate.explicitHead === true,
			cleared: true,
		};
	}
	if (!Array.isArray(candidate.entries)) return undefined;
	const entries = candidate.entries.filter((model): model is string => typeof model === "string" && model.length > 0);
	if (entries.length === 0) return undefined;
	return {
		role: candidate.role,
		entries,
		origin: typeof candidate.origin === "string" ? candidate.origin : "session",
		...(typeof candidate.identity === "string" ? { identity: candidate.identity } : {}),
		...(preservesGlobalProfile(candidate) ? { preserveGlobalProfile: true } : {}),
		...("sessionModelProfileState" in candidate && candidate.sessionModelProfileState !== undefined
			? { sessionModelProfileState: candidate.sessionModelProfileState }
			: {}),
		...(typeof candidate.roleSelectionCorrelationId === "string" && candidate.roleSelectionCorrelationId.length > 0
			? { roleSelectionCorrelationId: candidate.roleSelectionCorrelationId }
			: {}),
		...(candidate.roleSelectionProvenance === "default_only"
			? { roleSelectionProvenance: "default_only" as const }
			: {}),
		explicitHead: candidate.explicitHead === true,
	};
}

export function hasStrictSessionSchema(entries: readonly FileEntry[]): boolean {
	return inspectSessionSchema(entries) === "known";
}

/** Only display readers may opt in to traversing unknown nodes by their common fields. */
export function inspectSessionSchema(entries: readonly FileEntry[]): "known" | "unknown" | false {
	let unknown = false;
	for (const entry of entries) {
		const value = entry as unknown as Record<string, unknown>;
		if (typeof value.type !== "string") return false;
		if (value.type === "session") {
			if (typeof value.id !== "string" || typeof value.cwd !== "string" || typeof value.timestamp !== "string")
				return false;
			continue;
		}
		if (
			typeof value.id !== "string" ||
			(value.parentId !== null && typeof value.parentId !== "string") ||
			typeof value.timestamp !== "string"
		) {
			return false;
		}
		switch (value.type) {
			case "message": {
				if (typeof value.message !== "object" || value.message === null) return false;
				const message = value.message as Record<string, unknown>;
				if (typeof message.role !== "string") return false;
				break;
			}
			case "model_change":
				if (
					typeof value.model !== "string" &&
					!(typeof value.provider === "string" && typeof value.modelId === "string")
				)
					return false;
				break;
			case "configured_model_chain": {
				const chain = normalizeConfiguredModelChainEntry(value);
				if (!chain || value.preserveGlobalProfile !== chain.preserveGlobalProfile) return false;
				if (
					value.roleSelectionProvenance !== undefined &&
					value.roleSelectionProvenance !== chain.roleSelectionProvenance
				)
					return false;
				if (
					value.selectionThinkingLevel !== undefined &&
					value.selectionThinkingLevel !== null &&
					typeof value.selectionThinkingLevel !== "string"
				)
					return false;
				break;
			}
			case "compaction":
				if (
					typeof value.summary !== "string" ||
					typeof value.firstKeptEntryId !== "string" ||
					typeof value.tokensBefore !== "number"
				)
					return false;
				break;
			case "branch_summary":
				if (typeof value.fromId !== "string" || typeof value.summary !== "string") return false;
				break;
			case "custom":
				if (typeof value.customType !== "string") return false;
				break;
			case "custom_message":
				if (
					typeof value.customType !== "string" ||
					(typeof value.content !== "string" && !Array.isArray(value.content)) ||
					typeof value.display !== "boolean"
				)
					return false;
				break;
			case "label":
				if (typeof value.targetId !== "string" || (value.label !== undefined && typeof value.label !== "string"))
					return false;
				break;
			case "ttsr_injection":
				if (!Array.isArray(value.injectedRules) || !value.injectedRules.every(rule => typeof rule === "string"))
					return false;
				break;
			case "mcp_tool_selection":
				if (
					!Array.isArray(value.selectedToolNames) ||
					!value.selectedToolNames.every(name => typeof name === "string") ||
					(value.selectedDiscoveredBuiltinToolNames !== undefined &&
						(!Array.isArray(value.selectedDiscoveredBuiltinToolNames) ||
							!value.selectedDiscoveredBuiltinToolNames.every(name => typeof name === "string"))) ||
					(value.mutationCorrelationId !== undefined && typeof value.mutationCorrelationId !== "string")
				)
					return false;
				break;
			case "discovered_builtin_tool_selection":
				if (
					!Array.isArray(value.selectedToolNames) ||
					!value.selectedToolNames.every(name => typeof name === "string") ||
					(value.mutationCorrelationId !== undefined && typeof value.mutationCorrelationId !== "string")
				)
					return false;
				break;
			case "session_init":
				if (
					typeof value.systemPrompt !== "string" ||
					typeof value.task !== "string" ||
					!Array.isArray(value.tools) ||
					!value.tools.every(tool => typeof tool === "string")
				)
					return false;
				break;
			case "mode_change":
				if (typeof value.mode !== "string") return false;
				break;
			case "thinking_level_change":
				if (
					value.thinkingLevel !== undefined &&
					value.thinkingLevel !== null &&
					typeof value.thinkingLevel !== "string"
				)
					return false;
				if (value.operatorIntent !== undefined && typeof value.operatorIntent !== "boolean") return false;
				break;
			case "service_tier_change":
				if (value.serviceTier !== null && typeof value.serviceTier !== "string") return false;
				break;
			default:
				if (!value.type.trim()) return false;
				unknown = true;
		}
	}
	return unknown ? "unknown" : "known";
}
