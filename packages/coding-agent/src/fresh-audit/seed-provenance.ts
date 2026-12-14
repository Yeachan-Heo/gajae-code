import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalJson } from "../sdk/broker/canonical-json";
import type { AgentSession } from "../session/agent-session";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../session/internal/managed-session-storage";
import type { SessionEntry } from "../session/session-manager";
import { FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "./evidence";

const SEED_DIR = "fresh-audit-restart-seeds";
const SEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RECORD_BYTES = 4_096;

interface RestartSeedIdentity {
	seedId: string;
	sourceSessionId: string;
	sourceArtifact: string;
}

type RestartSeedEntryIdentity = Pick<SessionEntry, "id" | "parentId" | "timestamp">;

interface RestartSeedProvenance extends RestartSeedIdentity {
	version: 1;
	successorSessionId: string;
	entry: RestartSeedEntryIdentity;
	detailsSha256: string;
}

export function newRestartSeedId(): string {
	return randomUUID();
}

function digestDetails(details: RestartSeedIdentity): string {
	return createHash("sha256")
		.update(canonicalJson(JSON.parse(JSON.stringify(details))))
		.digest("hex");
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
): Promise<void> {
	if (!isSeedIdentity(details) || !successorSessionId || successorSessionId === details.sourceSessionId) {
		throw new Error("Invalid restart seed identity.");
	}
	const { seedId, sourceSessionId, sourceArtifact } = details;
	const record: RestartSeedProvenance = {
		version: 1,
		seedId,
		sourceSessionId,
		sourceArtifact,
		successorSessionId,
		entry: { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp },
		detailsSha256: digestDetails(details),
	};
	const bytes = Buffer.from(JSON.stringify(record));
	if (bytes.byteLength > MAX_RECORD_BYTES) throw new Error("Restart seed provenance record is too large.");
	await fs.promises.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const root = managedDirectoryRoot(agentDir);
	const store = new ManagedSessionDescendantStore(root, path.join(root.canonicalPath, SEED_DIR));
	try {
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
		const root = managedDirectoryRoot(session.getSessionAgentDir());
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
		const sessionId = session.sessionManager.getSessionId();
		for (const entry of candidates) {
			if (entry.type !== "custom_message" || duplicate.has(entry.id) || !isSeedIdentity(entry.details)) continue;
			const details = entry.details;
			try {
				const snapshot = store.readExpectedBounded(`${details.seedId}.json`, MAX_RECORD_BYTES);
				if (!snapshot) continue;
				const record = JSON.parse(snapshot.bytes.toString("utf8")) as Partial<RestartSeedProvenance> | null;
				if (
					record?.version === 1 &&
					record.seedId === details.seedId &&
					record.sourceSessionId === details.sourceSessionId &&
					record.sourceArtifact === details.sourceArtifact &&
					record.successorSessionId === sessionId &&
					record.entry?.id === entry.id &&
					record.entry.parentId === entry.parentId &&
					record.entry.timestamp === entry.timestamp &&
					record.detailsSha256 === digestDetails(details)
				) {
					trusted.add(entry.id);
				}
			} catch {
				// Missing, malformed or unreadable receipts do not authorize this entry.
			}
		}
	} finally {
		store.close();
	}
	return trusted;
}
