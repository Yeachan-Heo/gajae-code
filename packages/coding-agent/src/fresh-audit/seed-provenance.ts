import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import type { flushDirectoryEntryPath as flushDirectoryEntryPathFn } from "@gajae-code/natives";
import { getBlobsDir } from "@gajae-code/utils";
import { canonicalJson } from "../sdk/broker/canonical-json";
import { buildStoredSessionEntries } from "../sdk/session-readonly/format";
import { captureManagedFileNoFollowBounded, MANAGED_ARTIFACT_MAX_FILE_BYTES } from "../sdk/session-readonly/inspection";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { AgentSession } from "../session/agent-session";
import { BlobStore, parseBlobRef } from "../session/blob-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../session/internal/managed-session-storage";
import type { CustomMessageEntry, FileEntry, SessionEntry, SessionPatchRecord } from "../session/session-manager";
import { checkedRedactor, extractEveryUserRequest, FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "./evidence";

const SEED_DIR = "fresh-audit-restart-seeds";
const SEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RECORD_BYTES = 4_096;

interface SeedProvenanceNativeBindings {
	flushDirectoryEntryPath: typeof flushDirectoryEntryPathFn;
}

let seedProvenanceNativeBindingsCache: SeedProvenanceNativeBindings | undefined;

function getSeedProvenanceNativeBindings(): SeedProvenanceNativeBindings {
	if (!seedProvenanceNativeBindingsCache) {
		seedProvenanceNativeBindingsCache = require("@gajae-code/natives") as SeedProvenanceNativeBindings;
	}
	return seedProvenanceNativeBindingsCache;
}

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
	successorFile?: string;
	cleanupSha256?: string;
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

function matchesReceipt(
	value: unknown,
	expected: RestartSeedIdentity,
	successorSessionId: string,
): value is RestartSeedProvenance {
	if (!isSeedIdentity(value)) return false;
	const record = value as Partial<RestartSeedProvenance>;
	const entry = record.entry;
	const isDigest = (hash: unknown) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
	return (
		record.version === 2 &&
		record.seedId === expected.seedId &&
		record.sourceSessionId === expected.sourceSessionId &&
		record.sourceArtifact === expected.sourceArtifact &&
		record.successorSessionId === successorSessionId &&
		successorSessionId !== expected.sourceSessionId &&
		typeof entry?.id === "string" &&
		entry.id.length > 0 &&
		(entry.parentId === null || typeof entry.parentId === "string") &&
		typeof entry.timestamp === "string" &&
		Number.isFinite(Date.parse(entry.timestamp)) &&
		isDigest(record.contentSha256) &&
		isDigest(record.detailsSha256)
	);
}

/** Bind the trusted transcript locator as well as the seed and captured workflows. */
function cleanupProof(record: RestartSeedProvenance, intentDigest: string): string {
	const { cleanupSha256: _, ...seed } = record;
	return createHash("sha256").update(canonicalJson({ seed, intentDigest })).digest("hex");
}

/** An explicit file rewrite syncs the staged bytes, but its rename also needs a barrier. */
async function syncSuccessorDirectory(sessionFile: string): Promise<void> {
	const parent = path.dirname(sessionFile);
	if (process.platform === "win32") {
		if (!getSeedProvenanceNativeBindings().flushDirectoryEntryPath(parent).ok)
			throw new Error("Could not sync restart transcript directory.");
		return;
	}
	const handle = await fsPromises.open(parent, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Bind the runtime-written seed after its append and before the first model turn.
 * Seed provenance belongs to the trusted profile. Pending retirement additionally
 * requires the seed at the recorded location; never take a path from the workspace intent.
 */
export async function recordRestartSeedProvenance(
	agentDir: string,
	details: RestartSeedIdentity,
	successorSessionId: string,
	entry: RestartSeedEntryIdentity,
	content: string | (TextContent | ImageContent)[],
	assertCanPublish?: () => void,
	cleanup?: { intentDigest: string; sessionFile: string },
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
	if (cleanup) {
		record.successorFile = path.resolve(cleanup.sessionFile);
		record.cleanupSha256 = cleanupProof(record, cleanup.intentDigest);
		await syncSuccessorDirectory(record.successorFile);
	}
	const bytes = Buffer.from(JSON.stringify(record));
	if (bytes.byteLength > MAX_RECORD_BYTES) throw new Error("Restart seed provenance record is too large.");
	const store = await openWritableReceiptStore(agentDir);
	try {
		assertCanPublish?.();
		store.publishNoReplaceSync(`${seedId}.json`, bytes);
	} finally {
		store.close();
	}
}

async function openWritableReceiptStore(agentDir: string): Promise<ManagedSessionDescendantStore> {
	await fsPromises.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const root = managedDirectoryRoot(agentDir);
	return new ManagedSessionDescendantStore(root, path.join(root.canonicalPath, SEED_DIR));
}

/**
 * Move the profile-owned cleanup authority with a committed successor transcript.
 * The receipt keeps binding the verified seed row, while its transcript locator
 * and cleanup proof advance to the successor's new workspace path.
 */
export async function relocateRestartSeedProvenance(input: {
	agentDir: string;
	seedId: string;
	sourceSessionId: string;
	sourceArtifact: string;
	successorSessionId: string;
	intentDigest: string;
	previousSessionFile: string;
	nextSessionFile: string;
}): Promise<boolean> {
	const expected: RestartSeedIdentity = {
		seedId: input.seedId,
		sourceSessionId: input.sourceSessionId,
		sourceArtifact: input.sourceArtifact,
	};
	const nextFile = path.resolve(input.nextSessionFile);
	const relativePath = `${input.seedId}.json`;
	const store = await openWritableReceiptStore(input.agentDir);
	try {
		const snapshot = store.readExpectedBounded(relativePath, MAX_RECORD_BYTES);
		if (!snapshot) return false;
		const record = JSON.parse(snapshot.bytes.toString("utf8")) as Partial<RestartSeedProvenance> | null;
		if (!matchesReceipt(record, expected, input.successorSessionId)) return false;
		if (!record.cleanupSha256 || record.cleanupSha256 !== cleanupProof(record, input.intentDigest)) return false;
		if (record.successorFile === nextFile) return true;
		if (record.successorFile !== path.resolve(input.previousSessionFile)) return false;
		const relocated: RestartSeedProvenance = { ...record, successorFile: nextFile };
		relocated.cleanupSha256 = cleanupProof(relocated, input.intentDigest);
		await syncSuccessorDirectory(nextFile);
		const bytes = Buffer.from(JSON.stringify(relocated));
		if (bytes.byteLength > MAX_RECORD_BYTES) throw new Error("Restart seed provenance record is too large.");
		store.replaceExpected(relativePath, bytes, snapshot);
		return true;
	} finally {
		store.close();
	}
}

function openReceiptStore(agentDir: string): ManagedSessionDescendantStore | undefined {
	try {
		const root = managedDirectoryRoot(agentDir);
		const dir = path.join(root.canonicalPath, SEED_DIR);
		if (!fs.existsSync(dir)) return undefined;
		return new ManagedSessionDescendantStore(
			root,
			dir,
			undefined,
			undefined,
			undefined,
			managedDirectoryRoot(dir),
			"read-only",
		);
	} catch {
		return undefined;
	}
}

function settlementReceiptPath(seedId: string, digest: string): string {
	if (!SEED_ID.test(seedId) || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid restart settlement identity.");
	return `${seedId}.${digest}.settled`;
}

function hasSettlementReceipt(store: ManagedSessionDescendantStore, seedId: string, digest: string): boolean {
	const snapshot = store.readExpectedBounded(settlementReceiptPath(seedId, digest), digest.length);
	return snapshot?.bytes.toString("utf8") === digest;
}

/** Attest an observed outcome before the workspace CAS can publish it as complete. */
export async function recordRestartCleanupSettlement(agentDir: string, seedId: string, digest: string): Promise<void> {
	const file = settlementReceiptPath(seedId, digest);
	const store = await openWritableReceiptStore(agentDir);
	try {
		store.publishNoReplaceSync(file, Buffer.from(digest));
	} finally {
		store.close();
	}
}

function matchesSeedRow(record: RestartSeedProvenance, entry: SessionEntry, readBlob?: ReadSeedBlob): boolean {
	return (
		entry.type === "custom_message" &&
		entry.customType === FRESH_AUDIT_RESTART_MESSAGE_TYPE &&
		entry.attribution === "user" &&
		entry.display === true &&
		isSeedIdentity(entry.details) &&
		record.entry.id === entry.id &&
		record.entry.parentId === entry.parentId &&
		record.entry.timestamp === entry.timestamp &&
		record.detailsSha256 === digestDetails(entry.details) &&
		record.contentSha256 === digestContent(entry.content, readBlob)
	);
}

/** Only the verified profile receipt selects the file. Missing or ambiguous seeds leave cleanup pending. */
function persistedSuccessorSeed(record: RestartSeedProvenance): boolean {
	if (!record.successorFile || !path.isAbsolute(record.successorFile)) return false;
	const { bytes } = captureManagedFileNoFollowBounded(record.successorFile, MANAGED_ARTIFACT_MAX_FILE_BYTES);
	const records = Bun.JSONL.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Array<
		FileEntry | SessionPatchRecord
	>;
	const entries = buildStoredSessionEntries<FileEntry>(records);
	const header = entries[0];
	if (header?.type !== "session" || header.id !== record.successorSessionId) return false;
	let found = false;
	for (let i = 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "session") return false;
		if (entry.id !== record.entry.id) continue;
		if (found || !matchesSeedRow(record, entry)) return false;
		found = true;
	}
	return found;
}

/** A transcript row cannot authorize retirement, and a workspace status cannot authorize pruning. */
export function committedRestartCleanup(
	agentDir: string,
	intent: RestartSeedIdentity & { successorSessionId: string },
	digest: string,
	settlementDigest?: string,
): boolean {
	const { seedId } = intent;
	if (!SEED_ID.test(seedId)) return false;
	const store = openReceiptStore(agentDir);
	if (!store) return false;
	try {
		const snapshot = store.readExpectedBounded(`${seedId}.json`, MAX_RECORD_BYTES);
		if (!snapshot) return false;
		const record: unknown = JSON.parse(snapshot.bytes.toString("utf8"));
		return (
			matchesReceipt(record, intent, intent.successorSessionId) &&
			record.cleanupSha256 === cleanupProof(record, digest) &&
			(settlementDigest === undefined
				? persistedSuccessorSeed(record)
				: hasSettlementReceipt(store, seedId, settlementDigest))
		);
	} catch {
		// Match seed admission: an unreadable or malformed receipt is not evidence.
		return false;
	} finally {
		store.close();
	}
}

/** A warning can outlive the workspace intent. Bind it to one profile, session and transcript row. */
function warningDigest(sessionId: string, seedId: string, entry: RestartSeedEntryIdentity): string {
	const { id, parentId, timestamp } = entry;
	return createHash("sha256").update(canonicalJson({ sessionId, seedId, id, parentId, timestamp })).digest("hex");
}

/** Publish before appending the row so interruption cannot leave a genuine but unauthenticated tail. */
export function recordRestartWarning(
	agentDir: string,
	sessionId: string,
	intent: RestartSeedIdentity & { successorSessionId: string },
	intentDigest: string,
	entry: RestartSeedEntryIdentity,
): void {
	if (
		(sessionId !== intent.sourceSessionId && sessionId !== intent.successorSessionId) ||
		!committedRestartCleanup(agentDir, intent, intentDigest)
	)
		throw new Error("Restart cleanup proof is missing.");
	const digest = warningDigest(sessionId, intent.seedId, entry);
	const root = managedDirectoryRoot(agentDir);
	const store = new ManagedSessionDescendantStore(root, path.join(root.canonicalPath, SEED_DIR));
	try {
		store.publishNoReplaceSync(`${digest}.warning`, Buffer.from(digest));
	} finally {
		store.close();
	}
}

export function hasRestartWarningReceipt(
	agentDir: string,
	sessionId: string,
	seedId: string,
	entry: RestartSeedEntryIdentity,
): boolean {
	if (!SEED_ID.test(seedId)) return false;
	const store = openReceiptStore(agentDir);
	if (!store) return false;
	try {
		const digest = warningDigest(sessionId, seedId, entry);
		return store.readExpectedBounded(`${digest}.warning`, digest.length)?.bytes.toString("utf8") === digest;
	} catch {
		return false;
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
	const store = openReceiptStore(agentDir);
	if (!store) return trusted;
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
				if (matchesReceipt(record, details, sessionId) && matchesSeedRow(record, entry, readBlob)) {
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
