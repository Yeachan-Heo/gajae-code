import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import { getBlobsDir } from "@gajae-code/utils";
import { canonicalJson } from "../sdk/broker/canonical-json";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { AgentSession } from "../session/agent-session";
import { BlobStore, parseBlobRef } from "../session/blob-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../session/internal/managed-session-storage";
import type { CustomMessageEntry, SessionEntry } from "../session/session-manager";
import { checkedRedactor, extractEveryUserRequest, FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "./evidence";

const SEED_DIR = "fresh-audit-restart-seeds";
const SEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RECORD_BYTES = 4_096;

interface RestartSeedIdentity {
	seedId: string;
	sourceSessionId: string;
	sourceArtifact: string;
}

type RestartSeedEntryIdentity = Pick<SessionEntry, "id" | "parentId" | "timestamp">;
type ReadSeedBlob = (hash: string) => Uint8Array | null | undefined;

interface RestartSeedProvenance extends RestartSeedIdentity {
	version: 2;
	successorSessionId: string;
	entry: RestartSeedEntryIdentity;
	detailsSha256: string;
	contentSha256: string;
}

/** Both persisted forms are projected as user-visible custom context. */
export function isRestartSeedMessage(message: { role: string; customType?: unknown }): boolean {
	return (
		(message.role === "custom" || message.role === "hookMessage") &&
		message.customType === FRESH_AUDIT_RESTART_MESSAGE_TYPE
	);
}

export function newRestartSeedId(): string {
	return randomUUID();
}

/** Bind all serialized details, including the field spans for each carried request, not just its seed identity. */
function digestDetails(details: RestartSeedIdentity): string {
	return createHash("sha256")
		.update(canonicalJson(JSON.parse(JSON.stringify(details))))
		.digest("hex");
}

function readPersistedBlob(hash: string): Buffer | null {
	return new BlobStore(getBlobsDir()).getSync(hash);
}

/** Preserve text, block order and metadata, but hash image bytes independently of storage form. */
function digestContent(content: unknown, readBlob: ReadSeedBlob = readPersistedBlob): string | undefined {
	let canonical: unknown = content;
	if (Array.isArray(content)) {
		const blocks = [];
		for (const block of content) {
			if (!block || typeof block !== "object" || Array.isArray(block)) return;
			if (block.type === "text" && typeof block.text === "string") {
				blocks.push(block);
				continue;
			}
			if (block.type !== "image" || typeof block.mimeType !== "string" || typeof block.data !== "string") return;
			const ref = parseBlobRef(block.data);
			let bytes: Uint8Array | null | undefined;
			if (ref) {
				bytes = readBlob(ref);
			} else {
				const decoded = Buffer.from(block.data, "base64");
				const base64 = decoded.toString("base64");
				if (block.data !== base64 && block.data !== base64.replace(/=+$/, "")) return;
				bytes = decoded;
			}
			if (!bytes?.byteLength) return;
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			if (ref && sha256 !== ref) return;
			blocks.push({ ...block, data: sha256 });
		}
		canonical = blocks;
	} else if (typeof content !== "string") {
		return;
	}
	return createHash("sha256").update(canonicalJson(canonical)).digest("hex");
}

export function sameRestartSeedContent(saved: unknown, expected: unknown): boolean {
	try {
		const digest = digestContent(expected);
		return digest !== undefined && digestContent(saved) === digest;
	} catch {
		return false;
	}
}

function isSeedIdentity(value: unknown): value is RestartSeedIdentity {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { seedId, sourceSessionId, sourceArtifact } = value as Record<string, unknown>;
	return (
		typeof seedId === "string" &&
		SEED_ID.test(seedId) &&
		typeof sourceSessionId === "string" &&
		sourceSessionId.length > 0 &&
		typeof sourceArtifact === "string" &&
		/^artifact:\/\/\d+$/.test(sourceArtifact)
	);
}

/**
 * Bind the runtime-written seed after its append and before the first model turn.
 * The user profile, not either session's workspace or transcript path, owns this
 * immutable receipt, so moving the successor does not change its authority.
 */
export async function recordRestartSeedProvenance(
	agentDir: string,
	details: RestartSeedIdentity,
	successorSessionId: string,
	entry: RestartSeedEntryIdentity,
	content: string | (TextContent | ImageContent)[],
	assertCanPublish?: () => void,
): Promise<void> {
	if (!isSeedIdentity(details) || !successorSessionId || successorSessionId === details.sourceSessionId) {
		throw new Error("Invalid restart seed identity.");
	}
	const contentSha256 = digestContent(content);
	if (!contentSha256) throw new Error("Invalid restart seed content.");
	const { seedId, sourceSessionId, sourceArtifact } = details;
	const record: RestartSeedProvenance = {
		version: 2,
		seedId,
		sourceSessionId,
		sourceArtifact,
		successorSessionId,
		entry: { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp },
		detailsSha256: digestDetails(details),
		contentSha256,
	};
	const bytes = Buffer.from(JSON.stringify(record));
	if (bytes.byteLength > MAX_RECORD_BYTES) throw new Error("Restart seed provenance record is too large.");
	await fs.promises.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const root = managedDirectoryRoot(agentDir);
	const store = new ManagedSessionDescendantStore(root, path.join(root.canonicalPath, SEED_DIR));
	try {
		assertCanPublish?.();
		store.publishNoReplaceSync(`${seedId}.json`, bytes);
	} finally {
		store.close();
	}
}

/** Verify exact seed entries in this session before any transcript text is masked. */
export function recordedRestartSeeds(
	session: Pick<AgentSession, "getSessionAgentDir"> & {
		sessionManager: Pick<AgentSession["sessionManager"], "getSessionId">;
	},
	entries: readonly SessionEntry[],
): Set<string> {
	return verifyRestartSeeds(session.getSessionAgentDir(), session.sessionManager.getSessionId(), entries);
}

/** Verify seed entries against receipts owned by a caller-supplied trusted profile. */
export function verifyRestartSeeds(
	agentDir: string,
	sessionId: string,
	entries: readonly SessionEntry[],
	readBlob?: ReadSeedBlob,
): Set<string> {
	const trusted = new Set<string>();
	const candidates = entries.filter(
		entry => entry.type === "custom_message" && entry.customType === FRESH_AUDIT_RESTART_MESSAGE_TYPE,
	);
	if (candidates.length === 0) return trusted;
	const seen = new Set<string>();
	const duplicate = new Set<string>();
	for (const entry of entries) {
		if (seen.has(entry.id)) duplicate.add(entry.id);
		seen.add(entry.id);
	}
	let store: ManagedSessionDescendantStore;
	try {
		const root = managedDirectoryRoot(agentDir);
		const dir = path.join(root.canonicalPath, SEED_DIR);
		store = new ManagedSessionDescendantStore(
			root,
			dir,
			undefined,
			undefined,
			undefined,
			managedDirectoryRoot(dir),
			"read-only",
		);
	} catch {
		return trusted;
	}
	try {
		for (const entry of candidates) {
			if (
				entry.type !== "custom_message" ||
				entry.attribution !== "user" ||
				entry.display !== true ||
				duplicate.has(entry.id) ||
				!isSeedIdentity(entry.details)
			)
				continue;
			const details = entry.details;
			try {
				const snapshot = store.readExpectedBounded(`${details.seedId}.json`, MAX_RECORD_BYTES);
				if (!snapshot) continue;
				const record = JSON.parse(snapshot.bytes.toString("utf8")) as Partial<RestartSeedProvenance> | null;
				if (
					record?.version === 2 &&
					record.seedId === details.seedId &&
					record.sourceSessionId === details.sourceSessionId &&
					record.sourceArtifact === details.sourceArtifact &&
					record.successorSessionId === sessionId &&
					record.entry?.id === entry.id &&
					record.entry.parentId === entry.parentId &&
					record.entry.timestamp === entry.timestamp &&
					record.detailsSha256 === digestDetails(details) &&
					typeof record.contentSha256 === "string" &&
					record.contentSha256 === digestContent(entry.content, readBlob)
				) {
					trusted.add(entry.id);
				}
			} catch {
				// A missing, malformed or unreadable receipt or blob does not authorize this entry.
			}
		}
	} finally {
		store.close();
	}
	return trusted;
}

/** Use the same field and wrapper checks before committing and when projecting a seed. */
export function assertRestartSeedMasking(
	mask: SecretObfuscator | undefined,
	{ content, details }: Pick<CustomMessageEntry, "content" | "details">,
): void {
	if (!mask?.hasSecrets()) return;
	const requests = (details as { userRequests?: unknown } | undefined)?.userRequests;
	const redact = checkedRedactor(text => mask.obfuscate(text));
	// The writer uses structured content for attachments, whose bytes a text policy cannot verify.
	// The generated wrapper is not JSON. Inspect its rendered text literally;
	// nested JSON is checked on each original request below without wrapper prose.
	if (typeof content !== "string" || !Array.isArray(requests) || mask.obfuscate(content) !== content) {
		throw new Error("Secret masking cannot verify the restart seed wrapper or its attachments.");
	}
	// Check a single already authorized (or not yet written) seed as carried evidence.
	// This authorizes no transcript entry and never affects receipt accounting.
	const candidate: CustomMessageEntry = {
		type: "custom_message",
		customType: FRESH_AUDIT_RESTART_MESSAGE_TYPE,
		id: "prospective-seed",
		parentId: null,
		timestamp: "",
		display: true,
		attribution: "user",
		content,
		details,
	};
	const carried = extractEveryUserRequest([candidate], new Set([candidate.id]), redact);
	if (carried.length !== requests.length || carried.some(request => request.pendingImages?.length)) {
		throw new Error("Secret masking cannot verify the restart seed requests or their attachments.");
	}
}

/** Receipt integrity is necessary but not sufficient for model or summary history. */
export function projectableRestartSeeds(
	agentDir: string,
	sessionId: string,
	entries: readonly SessionEntry[],
	mask: SecretObfuscator | undefined,
	readBlob: ReadSeedBlob,
): Set<string> {
	const projectable = verifyRestartSeeds(agentDir, sessionId, entries, readBlob);
	if (projectable.size === 0 || !mask?.hasSecrets()) return projectable;
	for (const entry of entries) {
		if (entry.type !== "custom_message" || !projectable.has(entry.id)) continue;
		try {
			assertRestartSeedMasking(mask, entry);
		} catch {
			projectable.delete(entry.id);
		}
	}
	return projectable;
}
