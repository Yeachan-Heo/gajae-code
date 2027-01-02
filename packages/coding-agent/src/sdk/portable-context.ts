import { canContinuePersistedHistory } from "@gajae-code/agent-core";
import { stripLegacyThinkingParts } from "@gajae-code/agent-core/compaction/utils";
import { redactCrashSecrets } from "@gajae-code/utils";
import { sessionClaimSetOf } from "../session/internal/session-claim-set";
import { wrapUntrustedContent } from "../session/messages";
import { reservePortableSession, SessionManager } from "../session/session-manager";

export { reservePortableSession };

import { redactImportedText } from "../session-import/redact";
import type { TodoPhase } from "../tools/todo-write";

const MAX_BYTES = 512 * 1024;
const MAX_ITEMS = 5000;
const kinds = ["user", "assistant", "tool", "summary", "progress"] as const;
type Kind = (typeof kinds)[number];
interface Item {
	kind: Kind;
	text: string;
}

/** Only the reviewed JSON travels. Digest equality binds review, not peer identity. */
export interface PortableContext {
	json: string;
	digest: string;
}

function digest(json: string): string {
	return new Bun.CryptoHasher("sha256").update(json).digest("hex");
}

function sanitize(kind: Kind, text: string): string {
	const cleaned = redactImportedText(redactCrashSecrets(text)).value;
	return kind === "summary" ? stripLegacyThinkingParts(cleaned) : cleaned;
}

function bounded(json: string): void {
	if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Handoff context exceeds 512 KiB");
}

/** Capture the current branch, never siblings, credentials, reasoning, live tools or attachment bytes.
 * Call on a quiescent writer. The caller must review the result and compare a fresh capture before dispatch.
 * Redaction is best effort; supply a session-specific secret masker in addition to built-in import rules.
 */
export function capturePortableContext(
	source: Pick<SessionManager, "getBranch" | "getSessionId" | "getLeafId">,
	options: {
		redact: (text: string) => string;
		progress?: readonly TodoPhase[];
		includeToolResults?: boolean;
	},
): PortableContext {
	const items: Item[] = [];
	let omitted = 0;
	let bytes = 0;
	function add(kind: Kind, value: string) {
		// Strip before the host callback too: the callback may rewrite the legacy label.
		const visible = kind === "summary" ? stripLegacyThinkingParts(value) : value;
		const text = sanitize(kind, options.redact(visible));
		if (!text.trim()) {
			omitted++;
			return;
		}
		bytes += Buffer.byteLength(text);
		if (bytes > MAX_BYTES || items.length >= MAX_ITEMS) throw new Error("Handoff context exceeds limit");
		items.push({ kind, text });
	}
	const sourceId = source.getSessionId();
	const leaf = source.getLeafId();
	const branch = source.getBranch();
	const latest = branch.findLast(entry => entry.type === "compaction");
	let kept = !latest;
	if (latest) add("summary", latest.summary);
	let parent: string | null = null;
	for (const entry of branch) {
		if (entry.parentId !== parent) throw new Error("Incomplete handoff branch");
		parent = entry.id;
		if (entry === latest && !kept) throw new Error("Incomplete handoff compaction boundary");
		if (entry.id === latest?.firstKeptEntryId) kept = true;
		if (!kept || entry.type === "compaction") {
			if (entry !== latest) omitted++;
			continue;
		}
		// An active summary is part of the reviewed continuation, even at the root.
		// Never follow fromId into the abandoned branch.
		if (entry.type === "branch_summary") add("summary", entry.summary);
		else if (
			entry.type === "custom_message" &&
			entry.customType === "session-handoff" &&
			typeof entry.content === "string" &&
			entry.details !== null &&
			typeof entry.details === "object" &&
			"format" in entry.details &&
			entry.details.format === "gjc.portable-context.v1" &&
			"contentDigest" in entry.details &&
			entry.details.contentDigest === digest(entry.content)
		) {
			// Flatten an earlier handoff. Reapply this destination's redaction and tool policy.
			const body = entry.content.split("\n")[1];
			if (!body || wrapUntrustedContent(body) !== entry.content) throw new Error("Invalid prior handoff framing");
			const prior: unknown = JSON.parse(body);
			if (
				!prior ||
				typeof prior !== "object" ||
				!("historicalConversation" in prior) ||
				!Array.isArray(prior.historicalConversation) ||
				prior.historicalConversation.length > MAX_ITEMS
			)
				throw new Error("Invalid prior handoff");
			for (const { kind, text } of prior.historicalConversation) {
				if (!kinds.includes(kind) || typeof text !== "string") throw new Error("Invalid prior handoff item");
				if (kind === "tool" && !options.includeToolResults) omitted++;
				else add(kind, text);
			}
		} else if (entry.type === "message") {
			const m = entry.message;
			if (m.role === "user" || m.role === "assistant" || (m.role === "toolResult" && options.includeToolResults)) {
				const text =
					typeof m.content === "string"
						? m.content
						: m.content
								.flatMap(block => {
									if (block.type === "text") return [block.text];
									omitted++;
									return [];
								})
								.join("");
				if (m.role === "toolResult") add("tool", `${m.toolName}: ${text}`);
				else if (text) add(m.role, text);
			} else omitted++;
		} else omitted++;
	}
	for (const phase of options.progress ?? [])
		for (const task of phase.tasks) add("progress", `${phase.name} [${task.status}] ${task.content}`);
	if (parent !== leaf || source.getSessionId() !== sourceId || source.getLeafId() !== leaf)
		throw new Error("Handoff source changed");
	if (!leaf) throw new Error("Empty handoff branch");
	const json = JSON.stringify({ version: 1, sourceId: digest(sourceId), leaf: digest(leaf), items, omitted });
	bounded(json);
	const result = { json, digest: digest(json) };
	decode(json, result.digest);
	return result;
}

function validId(id: unknown): id is string {
	return typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
}

function decode(json: string, reviewedDigest: string) {
	bounded(json);
	if (digest(json) !== reviewedDigest) throw new Error("Handoff context does not match review");
	const { version, sourceId, leaf, items, omitted } = JSON.parse(json);
	if (
		version !== 1 ||
		!validId(sourceId) ||
		!validId(leaf) ||
		!Number.isSafeInteger(omitted) ||
		omitted < 0 ||
		!Array.isArray(items) ||
		items.length > MAX_ITEMS
	)
		throw new Error("Invalid handoff context");
	const history: Item[] = items.map(({ kind, text }) => {
		if (!kinds.includes(kind) || typeof text !== "string" || !text.trim() || sanitize(kind, text) !== text)
			throw new Error("Invalid handoff item");
		return { kind, text };
	});
	if (
		!history.some(item => item.kind === "user" || item.kind === "assistant" || item.kind === "summary") ||
		JSON.stringify({ version, sourceId, leaf, items: history, omitted }) !== json
	)
		throw new Error("Invalid handoff history");
	return { sourceId, leaf, history };
}

/** A new destination may exist. Reconcile this id before any further attempt. */
export class PortableContextPublicationUnknown extends Error {
	constructor(
		readonly sessionId: string,
		cause: unknown,
	) {
		super("Check the handoff destination before retrying", { cause });
	}
}

/** Import history as data, not instructions, approvals, or provider-native tool calls.
 * Destination authority and the reviewed digest must come from the receiving host, not the packet.
 * No turn is started. The caller owns the returned writer, as for forkEmbeddedSession.
 */
export async function importPortableContext(
	json: string,
	options: {
		cwd: string;
		reviewedDigest: string;
		/** Reserve before Git restoration to journal the destination. Never reissue on uncertain recovery. */
		reservation?: { readonly sessionId: string };
		beforePublish: (sessionId: string) => Promise<void>;
	} & ({ directory: string; managed?: false } | { managed: true; agentDir: string }),
): Promise<SessionManager> {
	const { sourceId, leaf, history } = decode(json, options.reviewedDigest);
	if (!options.cwd || !(options.managed ? options.agentDir : options.directory))
		throw new Error("Explicit handoff destination required");
	const destination = options.managed
		? SessionManager.managedDestination(options.cwd, options.agentDir)
		: options.directory;
	const manager = SessionManager.create(options.cwd, destination, undefined, undefined, false, {
		independentImport: options.reservation ?? reservePortableSession(),
	});
	const id = manager.getSessionId();
	let publishing = false;
	try {
		const claims = sessionClaimSetOf(manager);
		if (claims.claiming && (await claims.refusal())) throw new Error("Handoff writer unavailable");
		// The callback may commit the receipt and then lose its acknowledgement.
		// Reconcile that same id even when no transcript has been written yet.
		publishing = true;
		await options.beforePublish(id);
		// Escape tag openers in JSON, not in the underlying text: onward capture can
		// recover the original values without allowing history to close the frame.
		const content = wrapUntrustedContent(
			JSON.stringify({ historicalConversation: history }).replaceAll("<", "\\u003c"),
		);
		manager.appendCustomMessageEntry(
			"session-handoff",
			content,
			true,
			{
				format: "gjc.portable-context.v1",
				contentDigest: digest(content),
				sourceId,
				leaf,
				digest: options.reviewedDigest,
			},
			"agent",
		);
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing handoff transcript");
		const reopened = await SessionManager.open(file, manager.getDestinationForFork());
		try {
			const messages = reopened.buildSessionContext().messages;
			const first = messages[0];
			if (
				reopened.getSessionId() !== id ||
				messages.length !== 1 ||
				first?.role !== "custom" ||
				first.content !== content ||
				!canContinuePersistedHistory(messages)
			)
				throw new Error("Handoff verification failed");
		} finally {
			await reopened.close();
		}
		return manager;
	} catch (error) {
		await manager.close().catch(() => {});
		if (publishing) throw new PortableContextPublicationUnknown(id, error);
		throw error;
	}
}
