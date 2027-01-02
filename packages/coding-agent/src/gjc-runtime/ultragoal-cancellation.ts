import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getAgentProfileAuthority, getTrustedHomeDir, resolveEquivalentPath } from "@gajae-code/utils";
import { signHostEvidenceEnvelope, verifyHostEvidenceStatus } from "../config/machine-identity";
import { sessionStateDir, sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

/**
 * Shared per-session lock serializing stop-marker publication with hold-aware
 * state writes. It sits beside mode state, not under the Ultragoal plan
 * directory, so acquiring it never makes an absent plan directory look present.
 */
export function ultragoalStopFenceLockPath(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(cwd, sessionId), "ultragoal-stop-fence");
}

export function publicationGenerationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "publication-generation.json");
}

export function stoppedHistoryFencePath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "stopped-history.json");
}

const INLINE_CANCELLATION_PREFIX = "inline-cancellation-";

export function inlineGoalCancellationPath(cwd: string, sessionId: string, goalId: string): string {
	const key = crypto.createHash("sha256").update(goalId).digest("hex");
	return path.join(sessionUltragoalDir(cwd, sessionId), `${INLINE_CANCELLATION_PREFIX}${key}.json`);
}

export type HumanCancellationMarker = ({ held: true; goalId: string } | { held: true; scope: "run" }) & {
	stopGeneration?: string;
};
export type SignedHumanCancellationMarker = HumanCancellationMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};
export type InlineGoalCancellationMarker = { held: true; publicationPending?: true; eventId?: string };
export type SignedInlineGoalCancellationMarker = InlineGoalCancellationMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};
export type PublicationGenerationMarker = {
	generation: string;
	retirePendingEventIds: string[];
	hostAuth: string;
	hostAuthKeyId: string;
};
export type StoppedHistoryState = "stopped" | "resumed";
export type StoppedHistoryMarker = { state: StoppedHistoryState; stopGenerations?: string[] };
export type SignedStoppedHistoryMarker = StoppedHistoryMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};

const HUMAN_CANCELLATION_DOMAIN = "ultragoal-human-cancellation";
const INLINE_CANCELLATION_DOMAIN = "ultragoal-inline-cancellation";
const PUBLICATION_GENERATION_DOMAIN = "ultragoal-publication-generation";
const STOPPED_HISTORY_DOMAIN = "ultragoal-stopped-history";
const STOP_RECOVERY_DIRECTORY = "ultragoal-stop-recovery";
const STOP_RECOVERY_HOME_DIRECTORY = ".gjc-ultragoal-stop-recovery";
const STOP_RECOVERY_KEY_FILENAME = "recovery.secret";
const STOP_RECOVERY_KEY_PATTERN = /^[0-9a-f]{64}$/;
const HARD_LINK_UNAVAILABLE_CODES = new Set(["EPERM", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);

function stopRecoveryDirectories(): string[] {
	const directories = [path.join(getAgentDir(), STOP_RECOVERY_DIRECTORY)];
	if (getAgentProfileAuthority() === "default") {
		try {
			directories.push(path.join(getTrustedHomeDir(), STOP_RECOVERY_HOME_DIRECTORY));
		} catch {
			// A missing trustworthy home leaves only the agent-directory recovery location.
		}
	}
	return [...new Set(directories)];
}

function stopRecoveryDigest(domain: string, payload: string, hostAuth: string, keyId: unknown): string {
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(["ultragoal-stop-recovery:v1", domain, payload, hostAuth, keyId ?? null]))
		.digest("hex");
}

function stopRecoveryHmac(keyHex: string, domain: string, payload: string, hostAuth: string, keyId: unknown): string {
	return crypto
		.createHmac("sha256", Buffer.from(keyHex, "hex"))
		.update(JSON.stringify(["ultragoal-stop-recovery:hmac:v1", domain, payload, hostAuth, keyId ?? null]))
		.digest("hex");
}

async function ensureStopRecoveryDirectory(directory: string, create = true): Promise<boolean> {
	try {
		const existing = await fs.lstat(directory).catch(() => undefined);
		if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) return false;
		if (!existing) {
			if (!create) return false;
			await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		}
		if (process.platform === "win32") {
			const stat = await fs.lstat(directory);
			return stat.isDirectory() && !stat.isSymbolicLink();
		}
		const handle = await fs.open(
			directory,
			fsSync.constants.O_RDONLY | (fsSync.constants.O_DIRECTORY ?? 0) | (fsSync.constants.O_NOFOLLOW ?? 0),
		);
		try {
			const stat = await handle.stat();
			if (!stat.isDirectory()) return false;
			if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
			if (create) {
				if ((stat.mode & 0o777) !== 0o700) await handle.chmod(0o700);
			} else if ((stat.mode & 0o022) !== 0) {
				return false;
			}
			return true;
		} finally {
			await handle.close();
		}
	} catch {
		return false;
	}
}

function isCurrentUserOwnedRegularFile(stat: fsSync.Stats | undefined): stat is fsSync.Stats {
	return (
		stat?.isFile() === true &&
		!stat.isSymbolicLink() &&
		(process.platform === "win32" || typeof process.getuid !== "function" || stat.uid === process.getuid())
	);
}

async function readRegularUtf8FileWithMeta(file: string): Promise<{ text: string; mtimeMs: number } | undefined> {
	try {
		const before = await fs.lstat(file);
		if (!isCurrentUserOwnedRegularFile(before)) return undefined;
		const handle = await fs.open(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		try {
			const stat = await handle.stat();
			if (!isCurrentUserOwnedRegularFile(stat) || stat.dev !== before.dev || stat.ino !== before.ino)
				return undefined;
			return { text: await Bun.file(handle.fd).text(), mtimeMs: stat.mtimeMs };
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

async function readRegularUtf8File(file: string): Promise<string | undefined> {
	return (await readRegularUtf8FileWithMeta(file))?.text;
}

async function readUsableStopRecoveryKey(directory: string): Promise<string | undefined> {
	const keyText = (await readRegularUtf8File(path.join(directory, STOP_RECOVERY_KEY_FILENAME)))?.trim();
	return keyText && STOP_RECOVERY_KEY_PATTERN.test(keyText) ? keyText : undefined;
}

async function readStopRecoveryKey(file: string, retries = 0): Promise<string | undefined> {
	for (let attempt = 0; attempt <= retries; attempt++) {
		const raw = (await readRegularUtf8File(file))?.trim();
		if (raw !== undefined && STOP_RECOVERY_KEY_PATTERN.test(raw)) return raw;
		if (raw === undefined && attempt === 0) return undefined;
		if (attempt < retries) await Bun.sleep(10);
	}
	return undefined;
}

async function writeExclusiveStopRecoveryKey(file: string, key: string): Promise<void> {
	const handle = await fs.open(file, "wx", 0o600);
	try {
		await Bun.write(Bun.file(handle.fd), `${key}\n`);
		await handle.chmod(0o600);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function syncStopRecoveryDirectory(file: string): Promise<void> {
	if (process.platform === "win32") return;
	const handle = await fs.open(path.dirname(file), "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function loadOrCreateStopRecoveryKey(file: string): Promise<string | undefined> {
	const existing = (await readRegularUtf8File(file))?.trim();
	if (existing !== undefined) {
		if (STOP_RECOVERY_KEY_PATTERN.test(existing)) return existing;
		return await readStopRecoveryKey(file, 4);
	}
	const key = crypto.randomBytes(32).toString("hex");
	const temporary = `${file}.${crypto.randomBytes(8).toString("hex")}`;
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await Bun.write(Bun.file(handle.fd), `${key}\n`);
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		try {
			await fs.link(temporary, file);
			await syncStopRecoveryDirectory(file);
			return (await readStopRecoveryKey(file, 4)) ?? key;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") return await readStopRecoveryKey(file, 4);
			if (!HARD_LINK_UNAVAILABLE_CODES.has(code ?? "")) throw error;
		}
		try {
			await writeExclusiveStopRecoveryKey(file, key);
			await syncStopRecoveryDirectory(file);
			return key;
		} catch (writeError) {
			if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
			return await readStopRecoveryKey(file, 4);
		}
	} catch {
		return undefined;
	} finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
	}
}

async function writeStopRecoveryReceipt(
	directory: string,
	digest: string,
	domain: string,
	hmac: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
): Promise<boolean> {
	const file = path.join(directory, `${digest}.json`);
	const temporary = path.join(directory, `.${digest}.json-${crypto.randomBytes(8).toString("hex")}`);
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			const record = { version: 1, digest, domain, hmac, payload, hostAuth, hostAuthKeyId: keyId ?? null };
			await Bun.write(Bun.file(handle.fd), `${JSON.stringify(record)}\n`);
			await handle.chmod(0o600);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, file);
		await syncStopRecoveryDirectory(file);
		return true;
	} catch {
		return false;
	} finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
	}
}

/**
 * Persist an independent host-owned receipt for signed stop evidence. The
 * receipt is authenticated with its own durable recovery key (separate from the
 * installation-key continuity copies), so an existing stop marker still fences
 * recovery when the installation secret and continuity copies are unavailable.
 */
async function recordStopRecoveryReceipt(
	domain: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
): Promise<boolean> {
	const digest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
	let recorded = false;
	for (const directory of stopRecoveryDirectories()) {
		try {
			if (!(await ensureStopRecoveryDirectory(directory))) continue;
			const key = await loadOrCreateStopRecoveryKey(path.join(directory, STOP_RECOVERY_KEY_FILENAME));
			if (!key) continue;
			if (
				await writeStopRecoveryReceipt(
					directory,
					digest,
					domain,
					stopRecoveryHmac(key, domain, payload, hostAuth, keyId),
					payload,
					hostAuth,
					keyId,
				)
			) {
				recorded = true;
			}
		} catch {
			// Try the remaining host recovery locations.
		}
	}
	return recorded;
}

function parseJsonSafe(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

async function hasStopRecoveryReceipt(
	domain: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
): Promise<boolean> {
	const digest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory, false))) continue;
		const raw = await readRegularUtf8File(path.join(directory, `${digest}.json`));
		const parsed = raw === undefined ? undefined : parseJsonSafe(raw);
		if (!isRecord(parsed) || parsed.version !== 1 || parsed.digest !== digest || parsed.domain !== domain) continue;
		const keyText = await readUsableStopRecoveryKey(directory);
		if (!keyText) return true;
		const expected = stopRecoveryHmac(keyText, domain, payload, hostAuth, keyId);
		if (
			typeof parsed.hmac === "string" &&
			HOST_AUTH_PATTERN.test(parsed.hmac) &&
			crypto.timingSafeEqual(Buffer.from(parsed.hmac, "hex"), Buffer.from(expected, "hex"))
		) {
			return true;
		}
	}
	return false;
}

function stopRecoveryIndexPath(directory: string, domain: string, cwd: string, sessionId: string): string {
	const key = crypto
		.createHash("sha256")
		.update(JSON.stringify(["ultragoal-stop-recovery-index:v1", domain, markerCwdIdentity(cwd), sessionId]))
		.digest("hex");
	return path.join(directory, `index-${key}.txt`);
}

function parseStopRecoveryIndex(text: string): Map<string, number> {
	const entries = new Map<string, number>();
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		const digest = line.trim();
		if (HOST_AUTH_PATTERN.test(digest)) entries.set(digest, index);
	}
	return entries;
}

async function readStopRecoveryIndex(
	directory: string,
	domain: string,
	cwd: string,
	sessionId: string,
): Promise<Map<string, number> | undefined> {
	const text = await readRegularUtf8File(stopRecoveryIndexPath(directory, domain, cwd, sessionId));
	return text === undefined ? undefined : parseStopRecoveryIndex(text);
}

async function hasValidPayloadBearingReceipt(directory: string, domain: string, digest: string): Promise<boolean> {
	const raw = await readRegularUtf8File(path.join(directory, `${digest}.json`));
	const parsed = raw === undefined ? undefined : parseJsonSafe(raw);
	if (
		!isRecord(parsed) ||
		parsed.version !== 1 ||
		parsed.digest !== digest ||
		parsed.domain !== domain ||
		typeof parsed.payload !== "string" ||
		parsed.payload.length === 0 ||
		typeof parsed.hostAuth !== "string" ||
		!HOST_AUTH_PATTERN.test(parsed.hostAuth) ||
		typeof parsed.hostAuthKeyId !== "string" ||
		!HOST_AUTH_KEY_ID_PATTERN.test(parsed.hostAuthKeyId)
	) {
		return false;
	}
	if (stopRecoveryDigest(domain, parsed.payload, parsed.hostAuth, parsed.hostAuthKeyId) !== digest) {
		return false;
	}
	const keyText = await readUsableStopRecoveryKey(directory);
	if (!keyText) return true;
	if (typeof parsed.hmac !== "string" || !HOST_AUTH_PATTERN.test(parsed.hmac)) return false;
	const expected = stopRecoveryHmac(keyText, domain, parsed.payload, parsed.hostAuth, parsed.hostAuthKeyId);
	return crypto.timingSafeEqual(Buffer.from(parsed.hmac, "hex"), Buffer.from(expected, "hex"));
}

async function isDigestIndexed(domain: string, cwd: string, sessionId: string, digest: string): Promise<boolean> {
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory, false))) continue;
		if (!(await readStopRecoveryIndex(directory, domain, cwd, sessionId))?.has(digest)) continue;
		if (await hasValidPayloadBearingReceipt(directory, domain, digest)) return true;
	}
	return false;
}

async function markStopRecoveryReceiptPublished(
	domain: string,
	cwd: string,
	sessionId: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
): Promise<boolean> {
	const digest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
	let marked = false;
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory))) continue;
		if (!(await hasValidPayloadBearingReceipt(directory, domain, digest))) continue;
		const indexPath = stopRecoveryIndexPath(directory, domain, cwd, sessionId);
		try {
			const existing = await fs.lstat(indexPath).catch(() => undefined);
			if (existing && !isCurrentUserOwnedRegularFile(existing)) continue;
			const handle = await fs.open(
				indexPath,
				fsSync.constants.O_WRONLY |
					fsSync.constants.O_APPEND |
					fsSync.constants.O_CREAT |
					(fsSync.constants.O_NOFOLLOW ?? 0),
				0o600,
			);
			try {
				const stat = await handle.stat();
				if (!isCurrentUserOwnedRegularFile(stat)) continue;
				if (existing && (stat.dev !== existing.dev || stat.ino !== existing.ino)) continue;
				if (process.platform !== "win32") await handle.chmod(0o600);
				await Bun.write(Bun.file(handle.fd), `${digest}\n`);
				await handle.sync();
			} finally {
				await handle.close();
			}
			await syncStopRecoveryDirectory(indexPath);
			marked = true;
		} catch {}
	}
	return marked;
}

export async function markHumanCancellationMarkerPublished(
	cwd: string,
	sessionId: string,
	marker: SignedHumanCancellationMarker,
): Promise<boolean> {
	return await markStopRecoveryReceiptPublished(
		HUMAN_CANCELLATION_DOMAIN,
		cwd,
		sessionId,
		humanMarkerPayload(cwd, sessionId, marker),
		marker.hostAuth,
		marker.hostAuthKeyId,
	);
}

export async function markStoppedHistoryMarkerPublished(
	cwd: string,
	sessionId: string,
	marker: SignedStoppedHistoryMarker,
): Promise<boolean> {
	return await markStopRecoveryReceiptPublished(
		STOPPED_HISTORY_DOMAIN,
		cwd,
		sessionId,
		stoppedHistoryMarkerPayload(cwd, sessionId, marker),
		marker.hostAuth,
		marker.hostAuthKeyId,
	);
}

/**
 * Cheap read-only check for whether any published stopped-history recovery
 * index exists for this session outside `.gjc/`. Avoids acquiring workflow
 * state locks (which create `.gjc/.../ultragoal/`) on unstopped sessions.
 */
export async function hasIndexedStoppedHistoryReceipt(cwd: string, sessionId: string): Promise<boolean> {
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory, false))) continue;
		const digests = await readStopRecoveryIndex(directory, STOPPED_HISTORY_DOMAIN, cwd, sessionId);
		if (digests && digests.size > 0) return true;
	}
	return false;
}

/**
 * The shared run-level fence records the inline goal active at confirmation time.
 * A stop confirmed without a captured goal writes an explicit run-only fence so
 * later ordinary goals are not mistaken for the cancelled goal.
 */
function humanMarkerShape(goalId?: string, stopGeneration?: string): HumanCancellationMarker {
	const marker: HumanCancellationMarker = goalId ? { held: true, goalId } : { held: true, scope: "run" };
	if (stopGeneration !== undefined) marker.stopGeneration = stopGeneration;
	return marker;
}

/**
 * Sign and verify every marker with one canonical cwd identity so a session
 * reopened through an equivalent workspace alias (symlink, macOS `/private`)
 * still authenticates the fence written under the other spelling.
 */
function markerCwdIdentity(cwd: string): string {
	return resolveEquivalentPath(cwd);
}

function humanMarkerPayload(cwd: string, sessionId: string, marker: HumanCancellationMarker): string {
	const payload: unknown[] = [
		"human-cancellation",
		markerCwdIdentity(cwd),
		sessionId,
		"goalId" in marker ? marker.goalId : null,
		"scope" in marker ? marker.scope : null,
	];
	if (marker.stopGeneration !== undefined) payload.push(marker.stopGeneration);
	return JSON.stringify(payload);
}

function inlineMarkerPayload(
	cwd: string,
	sessionId: string,
	file: string,
	marker: InlineGoalCancellationMarker,
): string {
	return JSON.stringify([
		"inline-cancellation",
		markerCwdIdentity(cwd),
		sessionId,
		path.basename(file),
		marker.publicationPending === true,
		marker.eventId ?? null,
	]);
}

function publicationMarkerPayload(
	cwd: string,
	sessionId: string,
	generation: string,
	retirePendingEventIds: readonly string[],
): string {
	return JSON.stringify([
		"publication-generation",
		markerCwdIdentity(cwd),
		sessionId,
		generation,
		retirePendingEventIds,
	]);
}

function stoppedHistoryMarkerPayload(cwd: string, sessionId: string, marker: StoppedHistoryMarker): string {
	const payload: unknown[] = ["stopped-history", markerCwdIdentity(cwd), sessionId, marker.state];
	if (marker.stopGenerations !== undefined) payload.push(marker.stopGenerations);
	return JSON.stringify(payload);
}

export async function createHumanCancellationMarker(
	cwd: string,
	sessionId: string,
	goalId?: string,
	stopGeneration: string = crypto.randomUUID(),
): Promise<SignedHumanCancellationMarker> {
	const marker = humanMarkerShape(goalId, stopGeneration);
	const payload = humanMarkerPayload(cwd, sessionId, marker);
	const envelope = await signHostEvidenceEnvelope(HUMAN_CANCELLATION_DOMAIN, payload);
	if (
		!(await recordStopRecoveryReceipt(HUMAN_CANCELLATION_DOMAIN, payload, envelope.hostAuth, envelope.hostAuthKeyId))
	) {
		throw new Error("Unable to persist host stop recovery evidence");
	}
	return { ...marker, ...envelope };
}

type InlineMarkerOptions = { publicationPending?: boolean; eventId?: string };

function inlineMarkerShape(options: InlineMarkerOptions): InlineGoalCancellationMarker {
	if (options.publicationPending) {
		if (!options.eventId) throw new Error("Pending inline cancellation marker requires a publication event id.");
		return { held: true, publicationPending: true, eventId: options.eventId };
	}
	return { held: true, eventId: options.eventId ?? crypto.randomUUID() };
}

export async function createInlineGoalCancellationMarker(
	cwd: string,
	sessionId: string,
	goalId: string,
	options: InlineMarkerOptions = {},
): Promise<SignedInlineGoalCancellationMarker> {
	return createInlineGoalCancellationMarkerAtFile(
		cwd,
		sessionId,
		inlineGoalCancellationPath(cwd, sessionId, goalId),
		options,
	);
}

export async function createInlineGoalCancellationMarkerAtFile(
	cwd: string,
	sessionId: string,
	file: string,
	options: InlineMarkerOptions = {},
): Promise<SignedInlineGoalCancellationMarker> {
	const marker = inlineMarkerShape(options);
	const payload = inlineMarkerPayload(cwd, sessionId, file, marker);
	const envelope = await signHostEvidenceEnvelope(INLINE_CANCELLATION_DOMAIN, payload);
	if (
		!(await recordStopRecoveryReceipt(INLINE_CANCELLATION_DOMAIN, payload, envelope.hostAuth, envelope.hostAuthKeyId))
	) {
		throw new Error("Unable to persist host stop recovery evidence");
	}
	return { ...marker, ...envelope };
}

export async function createPublicationGenerationMarker(
	cwd: string,
	sessionId: string,
	eventId: string,
	retirePendingEventIds: readonly string[] = [],
): Promise<PublicationGenerationMarker> {
	if (!eventId) throw new Error("Publication generation requires an event id.");
	const retire = [...new Set(retirePendingEventIds)].filter(id => id !== eventId).sort();
	const envelope = await signHostEvidenceEnvelope(
		PUBLICATION_GENERATION_DOMAIN,
		publicationMarkerPayload(cwd, sessionId, eventId, retire),
	);
	return { generation: eventId, retirePendingEventIds: retire, ...envelope };
}

export async function createStoppedHistoryMarker(
	cwd: string,
	sessionId: string,
	state: StoppedHistoryState = "stopped",
	stopGenerations: readonly string[] = [],
): Promise<SignedStoppedHistoryMarker> {
	const marker: StoppedHistoryMarker = {
		state,
		stopGenerations: [...new Set(stopGenerations)].filter(generation => generation.length > 0).sort(),
	};
	const payload = stoppedHistoryMarkerPayload(cwd, sessionId, marker);
	const envelope = await signHostEvidenceEnvelope(STOPPED_HISTORY_DOMAIN, payload);
	if (!(await recordStopRecoveryReceipt(STOPPED_HISTORY_DOMAIN, payload, envelope.hostAuth, envelope.hostAuthKeyId))) {
		throw new Error("Unable to persist host stop recovery evidence");
	}
	return { ...marker, ...envelope };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readRegularJsonFile(file: string): Promise<unknown | undefined> {
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile()) return undefined;
		return (await Bun.file(file).json()) as unknown;
	} catch {
		return undefined;
	}
}

type MarkerVerification<T> =
	| { state: "absent" }
	| { state: "trusted"; marker: T }
	| { state: "unverifiable"; marker: T };

type WorkspaceMarkerVerification<T> =
	| { state: "absent" }
	| { state: "trusted" | "unverifiable"; marker: T; hostAuth: string; hostAuthKeyId?: string };

const HOST_AUTH_PATTERN = /^[0-9a-f]{64}$/;
const HOST_AUTH_KEY_ID_PATTERN = /^[0-9a-f]{32}$/;

async function verifyMarkerEvidence<T>(
	domain: string,
	payload: string,
	hostAuth: unknown,
	keyId: unknown,
	marker: T,
): Promise<MarkerVerification<T>> {
	if (typeof hostAuth !== "string" || !HOST_AUTH_PATTERN.test(hostAuth)) return { state: "absent" };
	if (keyId !== undefined && (typeof keyId !== "string" || !HOST_AUTH_KEY_ID_PATTERN.test(keyId))) {
		return { state: "absent" };
	}
	const verification = await verifyHostEvidenceStatus(domain, payload, hostAuth, keyId);
	if (verification === "valid") return { state: "trusted", marker };
	if (await hasStopRecoveryReceipt(domain, payload, hostAuth, keyId)) return { state: "unverifiable", marker };
	return { state: "absent" };
}

async function verifyWorkspaceMarkerEvidence<T>(
	domain: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
	marker: T,
): Promise<WorkspaceMarkerVerification<T>> {
	const verified = await verifyMarkerEvidence(domain, payload, hostAuth, keyId, marker);
	if (verified.state === "absent") return verified;
	return { ...verified, hostAuth, ...(typeof keyId === "string" ? { hostAuthKeyId: keyId } : {}) };
}

interface HostRecoveredReceiptPayload {
	digest: string;
	parts: unknown[];
	mtimeMs: number;
	directory: string;
	order: number;
	verified: boolean;
}

/** Whether `a` was published after `b`. Ties or cross-directory comparisons fail closed toward `a`. */
function publishedAfter(
	a: Omit<HostRecoveredReceiptPayload, "parts" | "digest">,
	b: Omit<HostRecoveredReceiptPayload, "parts" | "digest">,
): boolean {
	if (a.directory !== b.directory) return a.mtimeMs >= b.mtimeMs;
	return a.order >= b.order;
}

function latestByPublishedOrder<T extends Omit<HostRecoveredReceiptPayload, "parts" | "digest">>(
	entries: readonly T[],
): T | undefined {
	let best: T | undefined;
	for (const entry of entries) {
		if (!best || publishedAfter(entry, best)) best = entry;
	}
	return best;
}

async function readIndexedHostRecoveredReceiptPayloads(
	domain: string,
	cwd: string,
	sessionId: string,
): Promise<HostRecoveredReceiptPayload[]> {
	const identity = markerCwdIdentity(cwd);
	const results: HostRecoveredReceiptPayload[] = [];
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory, false))) continue;
		const digests = await readStopRecoveryIndex(directory, domain, cwd, sessionId);
		if (!digests || digests.size === 0) continue;
		const usableKey = await readUsableStopRecoveryKey(directory);
		for (const [expectedDigest, order] of digests) {
			const fileMeta = await readRegularUtf8FileWithMeta(path.join(directory, `${expectedDigest}.json`));
			if (!fileMeta) continue;
			const parsed = parseJsonSafe(fileMeta.text);
			if (!isRecord(parsed) || parsed.version !== 1 || parsed.domain !== domain) continue;
			const { digest, hmac, payload, hostAuth, hostAuthKeyId } = parsed;
			if (
				digest !== expectedDigest ||
				typeof hmac !== "string" ||
				typeof payload !== "string" ||
				typeof hostAuth !== "string" ||
				!HOST_AUTH_PATTERN.test(hostAuth) ||
				!HOST_AUTH_PATTERN.test(hmac)
			) {
				continue;
			}
			const keyId = hostAuthKeyId === null ? undefined : hostAuthKeyId;
			if (keyId !== undefined && (typeof keyId !== "string" || !HOST_AUTH_KEY_ID_PATTERN.test(keyId))) continue;
			if (digest !== stopRecoveryDigest(domain, payload, hostAuth, keyId)) continue;
			if (usableKey) {
				const expectedHmac = stopRecoveryHmac(usableKey, domain, payload, hostAuth, keyId);
				if (!crypto.timingSafeEqual(Buffer.from(hmac, "hex"), Buffer.from(expectedHmac, "hex"))) continue;
			}
			const parts = parseJsonSafe(payload);
			if (!Array.isArray(parts) || parts.length < 3 || parts[1] !== identity || parts[2] !== sessionId) continue;
			results.push({
				digest,
				parts,
				mtimeMs: fileMeta.mtimeMs,
				directory,
				order,
				verified: usableKey !== undefined,
			});
		}
	}
	return results;
}

function parseHumanCancellationParts(parts: unknown[]): HumanCancellationMarker | undefined {
	if (parts[0] !== "human-cancellation" || (parts.length !== 5 && parts.length !== 6)) return undefined;
	const [, , , goalId, scope, stopGeneration] = parts;
	const marker: HumanCancellationMarker | undefined =
		typeof goalId === "string" && goalId.length > 0 && scope === null
			? { held: true, goalId }
			: scope === "run" && goalId === null
				? { held: true, scope: "run" }
				: undefined;
	if (!marker) return undefined;
	if (parts.length === 6) {
		if (typeof stopGeneration !== "string" || stopGeneration.length === 0) return undefined;
		marker.stopGeneration = stopGeneration;
	}
	return marker;
}

interface HostHumanMarker extends Omit<HostRecoveredReceiptPayload, "parts"> {
	marker: HumanCancellationMarker;
}

async function readHostRecoveredHumanReceipts(cwd: string, sessionId: string): Promise<HostHumanMarker[]> {
	const receipts: HostHumanMarker[] = [];
	for (const { parts, ...published } of await readIndexedHostRecoveredReceiptPayloads(
		HUMAN_CANCELLATION_DOMAIN,
		cwd,
		sessionId,
	)) {
		const marker = parseHumanCancellationParts(parts);
		if (marker) receipts.push({ marker, ...published });
	}
	return receipts;
}

async function readHostRecoveredHumanStopGenerations(
	cwd: string,
	sessionId: string,
): Promise<{ latest?: HumanCancellationMarker; generations: string[] }> {
	const receipts = await readHostRecoveredHumanReceipts(cwd, sessionId);
	const generations: string[] = [];
	for (const { marker } of receipts) {
		if (marker.stopGeneration !== undefined) generations.push(marker.stopGeneration);
	}
	return { latest: latestByPublishedOrder(receipts)?.marker, generations };
}

interface HostStoppedHistoryMarker extends Omit<HostRecoveredReceiptPayload, "parts"> {
	marker: StoppedHistoryMarker;
}

async function readHostRecoveredStoppedHistoryMarkers(
	cwd: string,
	sessionId: string,
): Promise<HostStoppedHistoryMarker[]> {
	const markers: HostStoppedHistoryMarker[] = [];
	for (const { parts, ...published } of await readIndexedHostRecoveredReceiptPayloads(
		STOPPED_HISTORY_DOMAIN,
		cwd,
		sessionId,
	)) {
		if (parts[0] !== "stopped-history" || (parts.length !== 4 && parts.length !== 5)) continue;
		const state = parts[3];
		if (state !== "stopped" && state !== "resumed") continue;
		if (parts.length === 5) {
			const raw = parts[4];
			if (!Array.isArray(raw) || raw.some(g => typeof g !== "string" || g.length === 0)) continue;
			markers.push({ marker: { state, stopGenerations: [...raw] }, ...published });
		} else {
			markers.push({ marker: { state }, ...published });
		}
	}
	return markers;
}

async function readWorkspaceHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<WorkspaceMarkerVerification<HumanCancellationMarker>> {
	const raw = await readRegularJsonFile(humanCancellationPath(cwd, sessionId));
	if (!isRecord(raw) || raw.held !== true) return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	const keys = Object.keys(raw);
	let marker: HumanCancellationMarker;
	if (
		keys.some(
			key =>
				key !== "held" &&
				key !== "goalId" &&
				key !== "scope" &&
				key !== "stopGeneration" &&
				key !== "hostAuth" &&
				key !== "hostAuthKeyId",
		)
	)
		return { state: "absent" };
	const stopGeneration = Object.hasOwn(raw, "stopGeneration") ? raw.stopGeneration : undefined;
	if (stopGeneration !== undefined && (typeof stopGeneration !== "string" || stopGeneration.length === 0))
		return { state: "absent" };
	if (Object.hasOwn(raw, "goalId")) {
		if (typeof raw.goalId !== "string" || raw.goalId.length === 0) return { state: "absent" };
		marker = { held: true, goalId: raw.goalId };
	} else if (raw.scope === "run") {
		marker = { held: true, scope: "run" };
	} else {
		return { state: "absent" };
	}
	if (stopGeneration !== undefined) marker.stopGeneration = stopGeneration;
	return await verifyWorkspaceMarkerEvidence(
		HUMAN_CANCELLATION_DOMAIN,
		humanMarkerPayload(cwd, sessionId, marker),
		hostAuth,
		keyId,
		marker,
	);
}

async function completeStopRecoveryIndex(
	domain: string,
	cwd: string,
	sessionId: string,
	payload: string,
	verified: WorkspaceMarkerVerification<unknown>,
): Promise<boolean> {
	if (verified.state === "absent" || verified.hostAuthKeyId === undefined) return true;
	const digest = stopRecoveryDigest(domain, payload, verified.hostAuth, verified.hostAuthKeyId);
	if (await isDigestIndexed(domain, cwd, sessionId, digest)) return true;
	if (
		await markStopRecoveryReceiptPublished(domain, cwd, sessionId, payload, verified.hostAuth, verified.hostAuthKeyId)
	) {
		return true;
	}
	if (verified.state !== "trusted") return false;
	if (!(await recordStopRecoveryReceipt(domain, payload, verified.hostAuth, verified.hostAuthKeyId))) return false;
	return await markStopRecoveryReceiptPublished(
		domain,
		cwd,
		sessionId,
		payload,
		verified.hostAuth,
		verified.hostAuthKeyId,
	);
}

/**
 * Finish indexing a committed human stop when the process failed between the
 * workspace marker write and the host index append (or if the receipt file
 * itself was lost while the workspace marker remains trusted).
 */
export async function completeHumanStopRecoveryIndex(cwd: string, sessionId: string): Promise<boolean> {
	const verified = await readWorkspaceHumanMarker(cwd, sessionId);
	if (verified.state === "absent") return true;
	return await completeStopRecoveryIndex(
		HUMAN_CANCELLATION_DOMAIN,
		cwd,
		sessionId,
		humanMarkerPayload(cwd, sessionId, verified.marker),
		verified,
	);
}

/**
 * Finish indexing a committed stopped-history fence when the process failed
 * between the workspace marker write and the host index append (or if the
 * receipt file itself was lost while the workspace marker remains trusted).
 */
export async function completeStoppedHistoryRecoveryIndex(cwd: string, sessionId: string): Promise<boolean> {
	const verified = await readWorkspaceStoppedHistoryFence(cwd, sessionId);
	if (verified.state === "absent") return true;
	return await completeStopRecoveryIndex(
		STOPPED_HISTORY_DOMAIN,
		cwd,
		sessionId,
		stoppedHistoryMarkerPayload(cwd, sessionId, verified.marker),
		verified,
	);
}

async function readReconciledHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<{ verification: MarkerVerification<HumanCancellationMarker>; hostReceipts: HostHumanMarker[] }> {
	const workspace = await readWorkspaceHumanMarker(cwd, sessionId);
	const hostReceipts = await readHostRecoveredHumanReceipts(cwd, sessionId);
	const latestHost = latestByPublishedOrder(hostReceipts);
	if (workspace.state === "absent") {
		return {
			verification: latestHost
				? { state: latestHost.verified ? "trusted" : "unverifiable", marker: latestHost.marker }
				: { state: "absent" },
			hostReceipts,
		};
	}
	const workspaceDigest = stopRecoveryDigest(
		HUMAN_CANCELLATION_DOMAIN,
		humanMarkerPayload(cwd, sessionId, workspace.marker),
		workspace.hostAuth,
		workspace.hostAuthKeyId,
	);
	const indexedWorkspace = latestByPublishedOrder(hostReceipts.filter(entry => entry.digest === workspaceDigest));
	if (latestHost) {
		if (
			indexedWorkspace &&
			latestHost.digest !== indexedWorkspace.digest &&
			publishedAfter(latestHost, indexedWorkspace)
		) {
			return {
				verification: { state: latestHost.verified ? "trusted" : "unverifiable", marker: latestHost.marker },
				hostReceipts,
			};
		}
	}
	// Cold-start reconciliation: if a committed workspace stop was interrupted before
	// host-index publication (no host index entry for this trusted marker yet), repair
	// the index before a later workspace deletion can erase the stop.
	if (workspace.state === "trusted" && !indexedWorkspace && !latestHost) {
		await completeStopRecoveryIndex(
			HUMAN_CANCELLATION_DOMAIN,
			cwd,
			sessionId,
			humanMarkerPayload(cwd, sessionId, workspace.marker),
			workspace,
		).catch(() => false);
	}
	return { verification: workspace, hostReceipts };
}

async function readAuthenticatedHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<HumanCancellationMarker>> {
	return (await readReconciledHumanMarker(cwd, sessionId)).verification;
}

async function readAuthenticatedInlineMarker(
	cwd: string,
	sessionId: string,
	file: string,
): Promise<MarkerVerification<InlineGoalCancellationMarker>> {
	const raw = await readRegularJsonFile(file);
	if (!isRecord(raw) || raw.held !== true) return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	const keys = Object.keys(raw);
	if (
		keys.some(
			key =>
				key !== "held" &&
				key !== "publicationPending" &&
				key !== "eventId" &&
				key !== "hostAuth" &&
				key !== "hostAuthKeyId",
		)
	)
		return { state: "absent" };
	const publicationPending = Object.hasOwn(raw, "publicationPending") ? raw.publicationPending : undefined;
	if (publicationPending !== undefined && publicationPending !== true) return { state: "absent" };
	const eventId = Object.hasOwn(raw, "eventId") ? raw.eventId : undefined;
	if (eventId !== undefined && (typeof eventId !== "string" || eventId.length === 0)) return { state: "absent" };
	if (publicationPending === true && eventId === undefined) return { state: "absent" };
	const marker: InlineGoalCancellationMarker = publicationPending
		? { held: true, publicationPending: true, eventId: eventId as string }
		: { held: true, ...(eventId !== undefined ? { eventId } : {}) };
	return await verifyMarkerEvidence(
		INLINE_CANCELLATION_DOMAIN,
		inlineMarkerPayload(cwd, sessionId, file, marker),
		hostAuth,
		keyId,
		marker,
	);
}

async function scanAuthenticatedInlineMarkers(
	cwd: string,
	sessionId: string,
): Promise<{ entries: Array<{ file: string; marker: InlineGoalCancellationMarker }>; unreadable: boolean }> {
	const dir = sessionUltragoalDir(cwd, sessionId);
	let dirents: { name: string; isFile(): boolean }[];
	try {
		dirents = await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], unreadable: false };
		// Unreadable state cannot establish that it is safe to continue.
		return { entries: [], unreadable: true };
	}
	const entries: Array<{ file: string; marker: InlineGoalCancellationMarker }> = [];
	for (const entry of dirents) {
		if (!entry.name.startsWith(INLINE_CANCELLATION_PREFIX) || !entry.name.endsWith(".json")) continue;
		if (!entry.isFile()) continue;
		const file = path.join(dir, entry.name);
		const result = await readAuthenticatedInlineMarker(cwd, sessionId, file);
		if (result.state !== "absent") entries.push({ file, marker: result.marker });
	}
	return { entries, unreadable: false };
}

/** Read the identity carried by an authenticated shared fence without following symlinks. */
export async function readHumanCancellationGoalId(cwd: string, sessionId: string): Promise<string | undefined> {
	const result = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (result.state === "absent") return undefined;
	return "goalId" in result.marker ? result.marker.goalId : undefined;
}

/**
 * User-provenance goals may bypass the Ultragoal run hold so fresh ordinary
 * goals remain admissible after a stop. Unauthenticated workspace markers
 * never hold; a host-published stop marker whose installation key is
 * unavailable fails closed through its independent recovery receipt.
 */
export async function humanCancellationHoldsGoal(cwd: string, sessionId: string, goalId: string): Promise<boolean> {
	const { verification, hostReceipts } = await readReconciledHumanMarker(cwd, sessionId);
	if (verification.state === "absent") return false;
	if (verification.state === "unverifiable") return true;
	if ("goalId" in verification.marker && verification.marker.goalId === goalId) return true;
	return hostReceipts.some(entry => "goalId" in entry.marker && entry.marker.goalId === goalId);
}

/**
 * A marker written before publication-generation replacement stays pending
 * until that replacement commits. First-plan admission fails closed while any
 * authenticated pending marker remains, so a failed generation write cannot
 * let a stale creator publish past an interrupted stop.
 */
export async function hasPendingInlineGoalCancellation(cwd: string, sessionId: string): Promise<boolean> {
	const { entries, unreadable } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	if (unreadable) return true;
	return entries.some(entry => entry.marker.publicationPending === true);
}

export async function listPendingInlineGoalCancellations(
	cwd: string,
	sessionId: string,
): Promise<Array<{ file: string; eventId: string }>> {
	const { entries } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	const pending: Array<{ file: string; eventId: string }> = [];
	for (const entry of entries) {
		if (entry.marker.publicationPending === true && entry.marker.eventId) {
			pending.push({ file: entry.file, eventId: entry.marker.eventId });
		}
	}
	return pending;
}

export async function readPublicationGeneration(
	cwd: string,
	sessionId: string,
): Promise<{ generation: string; retirePendingEventIds: string[] } | undefined> {
	const raw = await readRegularJsonFile(publicationGenerationPath(cwd, sessionId));
	if (!isRecord(raw)) return undefined;
	const keys = Object.keys(raw);
	if (
		keys.some(
			key =>
				key !== "generation" && key !== "retirePendingEventIds" && key !== "hostAuth" && key !== "hostAuthKeyId",
		)
	)
		return undefined;
	const generation = raw.generation;
	const retirePendingEventIds = raw.retirePendingEventIds;
	const hostAuth = raw.hostAuth;
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	if (typeof generation !== "string" || generation.length === 0 || typeof hostAuth !== "string") return undefined;
	if (
		!Array.isArray(retirePendingEventIds) ||
		retirePendingEventIds.some(eventId => typeof eventId !== "string" || eventId.length === 0)
	)
		return undefined;
	if (
		(await verifyHostEvidenceStatus(
			PUBLICATION_GENERATION_DOMAIN,
			publicationMarkerPayload(cwd, sessionId, generation, retirePendingEventIds),
			hostAuth,
			keyId,
		)) !== "valid"
	) {
		return undefined;
	}
	return { generation, retirePendingEventIds: [...retirePendingEventIds] };
}

async function readWorkspaceStoppedHistoryFence(
	cwd: string,
	sessionId: string,
): Promise<WorkspaceMarkerVerification<StoppedHistoryMarker>> {
	const raw = await readRegularJsonFile(stoppedHistoryFencePath(cwd, sessionId));
	if (!isRecord(raw)) return { state: "absent" };
	const keys = Object.keys(raw);
	if (keys.some(key => key !== "state" && key !== "stopGenerations" && key !== "hostAuth" && key !== "hostAuthKeyId"))
		return { state: "absent" };
	if (raw.state !== "stopped" && raw.state !== "resumed") return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	let stopGenerations: string[] | undefined;
	if (Object.hasOwn(raw, "stopGenerations")) {
		if (
			!Array.isArray(raw.stopGenerations) ||
			raw.stopGenerations.some(generation => typeof generation !== "string" || generation.length === 0)
		)
			return { state: "absent" };
		stopGenerations = [...raw.stopGenerations];
	}
	const marker: StoppedHistoryMarker =
		stopGenerations === undefined ? { state: raw.state } : { state: raw.state, stopGenerations };
	return await verifyWorkspaceMarkerEvidence(
		STOPPED_HISTORY_DOMAIN,
		stoppedHistoryMarkerPayload(cwd, sessionId, marker),
		hostAuth,
		keyId,
		marker,
	);
}

function stoppedHistoryCovers(marker: StoppedHistoryMarker, generations: readonly string[]): boolean {
	const recorded = new Set(marker.stopGenerations ?? []);
	return generations.every(generation => recorded.has(generation));
}

async function reconcileHostStoppedHistoryFence(
	cwd: string,
	sessionId: string,
	hostMarkers: HostStoppedHistoryMarker[],
): Promise<MarkerVerification<StoppedHistoryMarker>> {
	if (hostMarkers.length === 0) return { state: "absent" };
	const current = await collectAuthenticatedStopGenerations(cwd, sessionId, hostMarkers);
	const required = current.generations;
	const stopped = hostMarkers.filter(entry => entry.marker.state === "stopped");
	const resumed = hostMarkers.filter(
		entry => entry.marker.state === "resumed" && !stopped.some(stop => publishedAfter(stop, entry)),
	);
	if (!current.unreadable && !current.ungenerated) {
		const validResumed = resumed
			.filter(entry => stoppedHistoryCovers(entry.marker, required))
			.sort(
				(a, b) =>
					(b.marker.stopGenerations?.length ?? 0) - (a.marker.stopGenerations?.length ?? 0) ||
					b.mtimeMs - a.mtimeMs,
			)[0];
		if (validResumed) return { state: "unverifiable", marker: validResumed.marker };
	}
	const validStopped = stopped
		.filter(entry => stoppedHistoryCovers(entry.marker, required))
		.sort((a, b) => (b.marker.stopGenerations?.length ?? 0) - (a.marker.stopGenerations?.length ?? 0))[0];
	if (validStopped) return { state: "unverifiable", marker: validStopped.marker };
	const stopGenerations = new Set<string>(required);
	for (const entry of hostMarkers) {
		for (const generation of entry.marker.stopGenerations ?? []) stopGenerations.add(generation);
	}
	if (stopGenerations.size === 0 && !current.unreadable && !current.ungenerated && resumed.length > 0) {
		return { state: "unverifiable", marker: resumed.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]!.marker };
	}
	return {
		state: "unverifiable",
		marker: { state: "stopped", stopGenerations: [...stopGenerations].sort() },
	};
}

async function readAuthenticatedStoppedHistoryFence(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<StoppedHistoryMarker>> {
	const workspace = await readWorkspaceStoppedHistoryFence(cwd, sessionId);
	if (workspace.state !== "absent") {
		if (workspace.state === "trusted" && workspace.marker.state === "stopped") {
			const digest = stopRecoveryDigest(
				STOPPED_HISTORY_DOMAIN,
				stoppedHistoryMarkerPayload(cwd, sessionId, workspace.marker),
				workspace.hostAuth,
				workspace.hostAuthKeyId,
			);
			if (!(await isDigestIndexed(STOPPED_HISTORY_DOMAIN, cwd, sessionId, digest))) {
				const hostMarkers = await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId);
				if (hostMarkers.length === 0) {
					await completeStopRecoveryIndex(
						STOPPED_HISTORY_DOMAIN,
						cwd,
						sessionId,
						stoppedHistoryMarkerPayload(cwd, sessionId, workspace.marker),
						workspace,
					).catch(() => false);
				}
			}
		}
		return workspace;
	}
	// With the workspace marker missing, reconcile every published host receipt by
	// stop-generation coverage and publication order.
	const hostMarkers = await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId);
	return await reconcileHostStoppedHistoryFence(cwd, sessionId, hostMarkers);
}

/** Persistent distinction between a stopped transcript tail and work admitted after the stop. */
export async function readStoppedHistoryState(cwd: string, sessionId: string): Promise<StoppedHistoryState | "absent"> {
	const verification = await readAuthenticatedStoppedHistoryFence(cwd, sessionId);
	return verification.state === "absent" ? "absent" : verification.marker.state;
}

export async function readStoppedHistoryMarker(
	cwd: string,
	sessionId: string,
): Promise<StoppedHistoryMarker | undefined> {
	const verification = await readAuthenticatedStoppedHistoryFence(cwd, sessionId);
	return verification.state === "absent" ? undefined : verification.marker;
}

async function collectAuthenticatedStopGenerations(
	cwd: string,
	sessionId: string,
	preloadedHostStoppedHistory?: HostStoppedHistoryMarker[],
): Promise<{ generations: string[]; ungenerated: boolean; unreadable: boolean }> {
	const generations = new Set<string>();
	let ungenerated = false;
	const workspaceHuman = await readWorkspaceHumanMarker(cwd, sessionId);
	if (workspaceHuman.state !== "absent") {
		if (workspaceHuman.marker.stopGeneration !== undefined) generations.add(workspaceHuman.marker.stopGeneration);
		else ungenerated = true;
	}
	const hostHuman = await readHostRecoveredHumanStopGenerations(cwd, sessionId);
	for (const generation of hostHuman.generations) generations.add(generation);
	if (workspaceHuman.state === "absent" && hostHuman.latest && hostHuman.latest.stopGeneration === undefined) {
		ungenerated = true;
	}
	const hostStoppedHistory =
		preloadedHostStoppedHistory ?? (await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId));
	for (const { marker } of hostStoppedHistory) {
		if (marker.state !== "stopped") continue;
		for (const generation of marker.stopGenerations ?? []) generations.add(generation);
	}
	const inline = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	for (const entry of inline.entries) {
		if (entry.marker.eventId !== undefined) generations.add(entry.marker.eventId);
		else ungenerated = true;
	}
	return {
		generations: [...generations].sort(),
		ungenerated,
		unreadable: inline.unreadable,
	};
}

/**
 * Collect the authenticated stop-generation ids carried by current stop evidence.
 * A resumed-history marker only supersedes the generations it recorded, so any
 * newer committed stop generation invalidates it during recovery.
 */
export async function readAuthenticatedStopGenerations(
	cwd: string,
	sessionId: string,
): Promise<{ generations: string[]; ungenerated: boolean; unreadable: boolean }> {
	return await collectAuthenticatedStopGenerations(cwd, sessionId);
}

/** Whether a persisted `resumed` marker is stale against a newer authenticated stop. */
export async function resumedHistorySupersededByStop(cwd: string, sessionId: string): Promise<boolean> {
	const workspace = await readWorkspaceStoppedHistoryFence(cwd, sessionId);
	const hostMarkers = await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId);
	const verification =
		workspace.state !== "absent" ? workspace : await reconcileHostStoppedHistoryFence(cwd, sessionId, hostMarkers);
	if (verification.state === "absent") return false;
	// The caller read `resumed` before; a stop can have been published since.
	if (verification.marker.state === "stopped") return true;
	if (workspace.state !== "absent") {
		const digest = stopRecoveryDigest(
			STOPPED_HISTORY_DOMAIN,
			stoppedHistoryMarkerPayload(cwd, sessionId, workspace.marker),
			workspace.hostAuth,
			workspace.hostAuthKeyId,
		);
		const indexedWorkspace = latestByPublishedOrder(hostMarkers.filter(entry => entry.digest === digest));
		const stoppedHostMarkers = hostMarkers.filter(entry => entry.marker.state === "stopped");
		if (
			stoppedHostMarkers.length > 0 &&
			(!indexedWorkspace || stoppedHostMarkers.some(entry => publishedAfter(entry, indexedWorkspace)))
		) {
			return true;
		}
	}
	const superseded = new Set(verification.marker.stopGenerations ?? []);
	const current = await collectAuthenticatedStopGenerations(cwd, sessionId, hostMarkers);
	if (current.unreadable || current.ungenerated) return true;
	return current.generations.some(generation => !superseded.has(generation));
}

/** A stopped-history fence keeps a fresh host from resuming the stopped transcript tail. */
export async function stoppedHistoryFenceExists(cwd: string, sessionId: string): Promise<boolean> {
	return (await readStoppedHistoryState(cwd, sessionId)) === "stopped";
}

/**
 * Project files can veto continuation only when they carry authenticated host
 * evidence; a host-published stop marker whose installation key is unavailable
 * remains held through its independent recovery receipt.
 */
export async function isUltragoalRunHeld(cwd: string, sessionId: string): Promise<boolean> {
	return (await readAuthenticatedHumanMarker(cwd, sessionId)).state !== "absent";
}

export async function inlineGoalCancellationEvidenceExists(
	cwd: string,
	sessionId: string,
	goalId: string,
): Promise<boolean> {
	const file = inlineGoalCancellationPath(cwd, sessionId, goalId);
	return (await readAuthenticatedInlineMarker(cwd, sessionId, file)).state !== "absent";
}

/**
 * A committed goal-scoped inline stop remains authoritative session-level recovery
 * evidence when the stopped-history fence is missing, even after the goal is cleared.
 */
export async function committedInlineGoalCancellationExists(cwd: string, sessionId: string): Promise<boolean> {
	const { entries, unreadable } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	if (unreadable) return true;
	return entries.some(entry => entry.marker.publicationPending !== true);
}

export async function cancellationEvidenceExists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		// An unreadable state directory cannot establish that it is safe to continue.
		return true;
	}
}
