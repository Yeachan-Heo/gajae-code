import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getAgentProfileAuthority,
	getEscapingLegacyAgentDir,
	getTrustedHomeDir,
	resolveEquivalentPath,
} from "@gajae-code/utils";
import {
	type HostEvidenceEnvelope,
	hostEvidenceEnvelopeForExistingSecret,
	readExistingHostEvidenceSecrets,
	signHostEvidenceEnvelope,
	verifyHostEvidenceStatus,
} from "../config/machine-identity";
import { gjcRoot, sessionIdFromDirName, sessionStateDir, sessionUltragoalDir } from "./session-layout";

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

/**
 * Recovery directories that older config roots wrote to and that remain trusted
 * after a config-root move: the default agent directory, the escaping legacy
 * agent directory, and the fixed home-level continuity copy.
 */
function legacyStopRecoveryDirectories(): string[] {
	const directories = stopRecoveryDirectories();
	try {
		const home = getTrustedHomeDir();
		directories.push(path.join(home, STOP_RECOVERY_HOME_DIRECTORY));
		directories.push(path.join(home, CONFIG_DIR_NAME, "agent", STOP_RECOVERY_DIRECTORY));
	} catch {
		// A missing trustworthy home leaves only the active recovery location.
	}
	const escapingLegacyAgentDir = getEscapingLegacyAgentDir();
	if (escapingLegacyAgentDir !== undefined) {
		directories.push(path.join(escapingLegacyAgentDir, STOP_RECOVERY_DIRECTORY));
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
		const stat = await fs.lstat(directory);
		if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
		if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
			return false;
		}
		if (process.platform !== "win32") await fs.chmod(directory, 0o700);
		return true;
	} catch {
		return false;
	}
}

async function readRegularUtf8File(file: string): Promise<string | undefined> {
	try {
		const before = await fs.lstat(file);
		if (!before.isFile() || before.isSymbolicLink()) return undefined;
		const handle = await fs.open(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) return undefined;
			return await Bun.file(handle.fd).text();
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

function isCurrentUserOwnedRegularFile(stat: fsSync.Stats | undefined): stat is fsSync.Stats {
	return (
		stat?.isFile() === true &&
		!stat.isSymbolicLink() &&
		(process.platform === "win32" || typeof process.getuid !== "function" || stat.uid === process.getuid())
	);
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
			await Bun.write(
				Bun.file(handle.fd),
				`${JSON.stringify({
					version: 1,
					digest,
					domain,
					hmac,
					payload,
					hostAuth,
					hostAuthKeyId: keyId ?? null,
				})}\n`,
			);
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
			)
				return true;
		} catch {
			// Try the remaining host recovery locations.
		}
	}
	return false;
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
		if (raw === undefined) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!isRecord(parsed) || parsed.version !== 1 || parsed.digest !== digest || parsed.domain !== domain) continue;
		const keyText = (await readRegularUtf8File(path.join(directory, STOP_RECOVERY_KEY_FILENAME)))?.trim();
		if (!keyText || !STOP_RECOVERY_KEY_PATTERN.test(keyText)) return true;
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

/**
 * Mark the already-written human cancellation marker as published. A recovery
 * receipt is prepared before the workspace write so a crash is fail-closed; only
 * a successful publication makes that receipt authoritative when the workspace
 * marker is later missing.
 */
function stopRecoveryIndexPath(directory: string, domain: string, cwd: string, sessionId: string): string {
	const key = crypto
		.createHash("sha256")
		.update(JSON.stringify(["ultragoal-stop-recovery-index:v1", domain, markerCwdIdentity(cwd), sessionId]))
		.digest("hex");
	return path.join(directory, `index-${key}.txt`);
}

/**
 * Index lines are appended in publication order. A receipt discovered by digest
 * was published at an earlier, unknown point, so its line carries the original
 * receipt time instead of taking the position of the append.
 */
function parseStopRecoveryIndex(text: string): Map<string, StopRecoveryOrder> {
	const entries = new Map<string, StopRecoveryOrder>();
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		const [digest = "", kind, time] = line.trim().split(" ");
		if (!HOST_AUTH_PATTERN.test(digest)) continue;
		if (kind === undefined) {
			entries.set(digest, { indexed: true, value: index });
		} else if (kind === "discovered" && !entries.has(digest)) {
			const value = Number(time);
			if (Number.isFinite(value)) entries.set(digest, { indexed: false, value });
		}
	}
	return entries;
}

async function markStopRecoveryReceiptPublished(
	domain: string,
	cwd: string,
	sessionId: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
	discoveredMtimeMs?: number,
): Promise<boolean> {
	const digest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
	let marked = false;
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory))) continue;
		const receiptPath = path.join(directory, `${digest}.json`);
		try {
			const receipt = await fs.lstat(receiptPath);
			if (!receipt.isFile()) continue;
		} catch {
			continue;
		}
		try {
			const handle = await fs.open(
				stopRecoveryIndexPath(directory, domain, cwd, sessionId),
				fsSync.constants.O_WRONLY | fsSync.constants.O_APPEND | fsSync.constants.O_CREAT,
				0o600,
			);
			try {
				const line = discoveredMtimeMs === undefined ? digest : `${digest} discovered ${discoveredMtimeMs}`;
				await Bun.write(Bun.file(handle.fd), `${line}\n`);
				await handle.chmod(0o600);
				await handle.sync();
			} finally {
				await handle.close();
			}
			await syncStopRecoveryDirectory(stopRecoveryIndexPath(directory, domain, cwd, sessionId));
			marked = true;
		} catch {}
	}
	return marked;
}

async function stopRecoveryReceiptMigrationState(
	domain: string,
	cwd: string,
	sessionId: string,
	digest: string,
): Promise<"indexed" | "current" | "legacy"> {
	let foundBase = false;
	let foundCurrent = false;
	for (const directory of stopRecoveryDirectories()) {
		try {
			const directoryStat = fsSync.lstatSync(directory);
			if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) continue;
			if (
				process.platform !== "win32" &&
				typeof process.getuid === "function" &&
				directoryStat.uid !== process.getuid()
			) {
				continue;
			}
		} catch {
			continue;
		}
		const indexText = await readRegularUtf8File(stopRecoveryIndexPath(directory, domain, cwd, sessionId));
		if (indexText !== undefined && parseStopRecoveryIndex(indexText).has(digest)) return "indexed";
		const receiptPath = path.join(directory, `${digest}.json`);
		let stat: fsSync.Stats;
		try {
			stat = fsSync.lstatSync(receiptPath);
		} catch {
			continue;
		}
		if (
			!stat.isFile() ||
			stat.isSymbolicLink() ||
			(process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
			stat.size > MAX_LEGACY_RECOVERY_RECEIPT_BYTES
		) {
			foundCurrent = true;
			continue;
		}
		const raw = await readRegularUtf8File(receiptPath);
		if (!raw) {
			foundCurrent = true;
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			foundCurrent = true;
			continue;
		}
		if (
			isRecord(parsed) &&
			parsed.version === 1 &&
			parsed.digest === digest &&
			parsed.domain === domain &&
			typeof parsed.hmac === "string" &&
			HOST_AUTH_PATTERN.test(parsed.hmac) &&
			!("payload" in parsed) &&
			!("hostAuth" in parsed) &&
			!("hostAuthKeyId" in parsed)
		) {
			foundBase = true;
		} else {
			foundCurrent = true;
		}
	}
	return !foundBase && foundCurrent ? "current" : "legacy";
}

/**
 * Upgrade authenticated legacy evidence to a payload-bearing indexed receipt.
 * Best effort: a failed migration must never throw from a read or change the
 * result the read has already established.
 */
async function migrateStopRecoveryReceipt(
	domain: string,
	cwd: string,
	sessionId: string,
	payload: string,
	hostAuth: string,
	keyId: unknown,
	discoveredMtimeMs?: number,
): Promise<void> {
	try {
		const digest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
		if ((await stopRecoveryReceiptMigrationState(domain, cwd, sessionId, digest)) !== "legacy") return;
		if (!(await recordStopRecoveryReceipt(domain, payload, hostAuth, keyId))) return;
		await markStopRecoveryReceiptPublished(domain, cwd, sessionId, payload, hostAuth, keyId, discoveredMtimeMs);
	} catch {
		// Migration is best effort; the verified read result stays authoritative.
	}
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

interface StopRecoveryOrder {
	/** True for a line position in the publication index, false for a receipt file time. */
	indexed: boolean;
	value: number;
}

interface HostRecoveredReceiptPayload {
	parts: unknown[];
	mtimeMs: number;
	directory: string;
	order: StopRecoveryOrder;
}

/** Whether `a` was published after `b`. An order that cannot be told apart counts as after. */
function publishedAfter(
	a: Omit<HostRecoveredReceiptPayload, "parts">,
	b: Omit<HostRecoveredReceiptPayload, "parts">,
): boolean {
	// Discovered receipts come from a version that kept no index, so they are older.
	if (a.order.indexed !== b.order.indexed) return a.order.indexed;
	if (a.order.indexed && a.directory !== b.directory) return a.mtimeMs >= b.mtimeMs;
	return a.order.value >= b.order.value;
}

/**
 * Read published, authenticated host-owned stop recovery receipts for one
 * domain, workspace identity, and session. The receipt payload binds the
 * canonical cwd identity and session id, so deleting the workspace file cannot
 * clear a committed stop.
 */
async function readIndexedHostRecoveredReceiptPayloads(
	domain: string,
	cwd: string,
	sessionId: string,
): Promise<HostRecoveredReceiptPayload[]> {
	const identity = markerCwdIdentity(cwd);
	const results: HostRecoveredReceiptPayload[] = [];
	for (const directory of stopRecoveryDirectories()) {
		if (!(await ensureStopRecoveryDirectory(directory, false))) continue;
		const indexPath = stopRecoveryIndexPath(directory, domain, cwd, sessionId);
		const indexText = await readRegularUtf8File(indexPath);
		if (indexText === undefined) continue;
		const digests = parseStopRecoveryIndex(indexText);
		if (digests.size === 0) continue;
		const keyText = (await readRegularUtf8File(path.join(directory, STOP_RECOVERY_KEY_FILENAME)))?.trim();
		const usableKey = keyText && STOP_RECOVERY_KEY_PATTERN.test(keyText) ? keyText : undefined;
		for (const [expectedEntryDigest, order] of digests) {
			const entry = `${expectedEntryDigest}.json`;
			const file = path.join(directory, entry);
			const published = await fs.lstat(file).catch(() => undefined);
			if (!isCurrentUserOwnedRegularFile(published)) continue;
			const rawText = await readRegularUtf8File(file);
			if (rawText === undefined) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(rawText);
			} catch {
				continue;
			}
			if (!isRecord(parsed) || parsed.version !== 1 || parsed.domain !== domain) continue;
			const { digest, hmac, payload, hostAuth, hostAuthKeyId } = parsed;
			if (
				typeof digest !== "string" ||
				typeof hmac !== "string" ||
				typeof payload !== "string" ||
				typeof hostAuth !== "string" ||
				!HOST_AUTH_PATTERN.test(hostAuth) ||
				!HOST_AUTH_PATTERN.test(hmac)
			) {
				continue;
			}
			const keyId = hostAuthKeyId === null ? undefined : hostAuthKeyId;
			if (keyId !== undefined && (typeof keyId !== "string" || !HOST_AUTH_KEY_ID_PATTERN.test(keyId))) {
				continue;
			}
			const expectedDigest = stopRecoveryDigest(domain, payload, hostAuth, keyId);
			if (digest !== expectedDigest || entry !== `${expectedDigest}.json`) continue;
			// Mirror hasStopRecoveryReceipt: without a usable recovery key the matching
			// digest, filename, domain, owner, type, cwd identity, and session are
			// authoritative; a wrong HMAC under a usable key is still rejected.
			if (usableKey) {
				const expectedHmac = stopRecoveryHmac(usableKey, domain, payload, hostAuth, keyId);
				if (hmac !== expectedHmac) continue;
			}
			let parts: unknown;
			try {
				parts = JSON.parse(payload);
			} catch {
				continue;
			}
			if (!Array.isArray(parts) || parts.length < 3 || parts[1] !== identity || parts[2] !== sessionId) continue;
			const stat = await fs.lstat(file).catch(() => undefined);
			if (!isCurrentUserOwnedRegularFile(stat)) continue;
			results.push({ parts, mtimeMs: stat.mtimeMs, directory, order });
		}
	}
	return results;
}

const MAX_LEGACY_RECOVERY_RECEIPT_BYTES = 384;
const MAX_STOP_RECOVERY_RECEIPT_BYTES = 64 * 1024;
const MAX_LEGACY_CANDIDATE_VALUES = 64;
const MAX_LEGACY_CANDIDATE_PAYLOADS = 256;
const MAX_LEGACY_CANDIDATE_FILE_BYTES = 256 * 1024;
const INDEXED_STOP_RECOVERY_DOMAINS = [
	HUMAN_CANCELLATION_DOMAIN,
	STOPPED_HISTORY_DOMAIN,
	INLINE_CANCELLATION_DOMAIN,
] as const;

interface LegacyStopRecoveryReceipt {
	digest: string;
	directory: string;
	hmac: string;
	usableKey?: string;
	mtimeMs: number;
}

interface LegacyStopCandidateValues {
	stopValues: Set<string>;
	goalValues: Set<string>;
}

async function readBoundedRegularJsonText(file: string): Promise<string | undefined> {
	const stat = await fs.lstat(file).catch(() => undefined);
	if (!stat?.isFile() || stat.isSymbolicLink()) return undefined;
	if (stat.size > MAX_LEGACY_CANDIDATE_FILE_BYTES) return undefined;
	return await readRegularUtf8File(file);
}

function addLegacyCandidateValue(set: Set<string>, value: unknown): void {
	if (typeof value !== "string" || value.length === 0 || value.length > 512) return;
	if (set.size < MAX_LEGACY_CANDIDATE_VALUES) set.add(value);
}

function collectStructuredLegacyCandidates(value: unknown, candidates: LegacyStopCandidateValues): void {
	if (Array.isArray(value)) {
		for (const item of value) collectStructuredLegacyCandidates(item, candidates);
		return;
	}
	if (!isRecord(value)) return;
	for (const [key, item] of Object.entries(value)) {
		if (key === "stopGenerations" && Array.isArray(item)) {
			for (const generation of item) addLegacyCandidateValue(candidates.stopValues, generation);
			continue;
		}
		if (key === "goalId" || key === "id") {
			addLegacyCandidateValue(candidates.goalValues, item);
			continue;
		}
		if (key === "stopGeneration" || key === "generation" || key === "eventId" || key === "mutation_id") {
			addLegacyCandidateValue(candidates.stopValues, item);
			continue;
		}
		collectStructuredLegacyCandidates(item, candidates);
	}
}

async function readJsonlCandidates(
	file: string,
	candidates: LegacyStopCandidateValues,
	filter?: (row: Record<string, unknown>) => boolean,
): Promise<void> {
	const text = await readBoundedRegularJsonText(file);
	if (!text) return;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row: unknown;
		try {
			row = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(row) || (filter && !filter(row))) continue;
		collectStructuredLegacyCandidates(row, candidates);
	}
}

async function collectLegacyStopCandidateValues(
	cwd: string,
	sessionId: string,
	preloadedIndexed?: Map<string, HostRecoveredReceiptPayload[]>,
): Promise<LegacyStopCandidateValues> {
	const candidates: LegacyStopCandidateValues = { stopValues: new Set(), goalValues: new Set() };
	const addJson = async (file: string): Promise<void> => {
		const text = await readBoundedRegularJsonText(file);
		if (!text) return;
		try {
			collectStructuredLegacyCandidates(JSON.parse(text), candidates);
		} catch {}
	};
	await addJson(humanCancellationPath(cwd, sessionId));
	await addJson(stoppedHistoryFencePath(cwd, sessionId));
	await addJson(publicationGenerationPath(cwd, sessionId));
	const ultragoalDir = sessionUltragoalDir(cwd, sessionId);
	await addJson(path.join(ultragoalDir, "goals.json"));
	let entries: { name: string; isFile(): boolean }[] = [];
	try {
		entries = await fs.readdir(ultragoalDir, { withFileTypes: true });
	} catch {}
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (entry.name.startsWith(INLINE_CANCELLATION_PREFIX) && entry.name.endsWith(".json")) {
			await addJson(path.join(ultragoalDir, entry.name));
		}
	}
	await readJsonlCandidates(
		path.join(ultragoalDir, "ledger.jsonl"),
		candidates,
		row => row.event === "human_cancelled",
	);
	await readJsonlCandidates(path.join(sessionStateDir(cwd, sessionId), "audit.jsonl"), candidates, row => {
		const paths = row.paths;
		return (
			Array.isArray(paths) &&
			paths.some(entry => typeof entry === "string" && entry.endsWith("human-cancellation.json"))
		);
	});
	const indexedDomains = INDEXED_STOP_RECOVERY_DOMAINS;
	const indexed = await Promise.all(
		indexedDomains.map(
			domain => preloadedIndexed?.get(domain) ?? readIndexedHostRecoveredReceiptPayloads(domain, cwd, sessionId),
		),
	);
	for (const list of indexed) {
		for (const { parts } of list) {
			if (parts[0] === "human-cancellation") {
				addLegacyCandidateValue(candidates.goalValues, parts[3]);
				addLegacyCandidateValue(candidates.stopValues, parts[5]);
			} else if (parts[0] === "stopped-history" && Array.isArray(parts[4])) {
				for (const generation of parts[4]) addLegacyCandidateValue(candidates.stopValues, generation);
			} else if (parts[0] === "inline-cancellation") {
				addLegacyCandidateValue(candidates.stopValues, parts[5]);
			}
		}
	}
	return candidates;
}

async function readLegacyStopRecoveryReceipt(
	directory: string,
	digest: string,
	domain: string,
	usableKey: string | undefined,
	expected: { payload: string; hostAuth: string; keyId: unknown },
): Promise<LegacyStopRecoveryReceipt | undefined> {
	const file = path.join(directory, `${digest}.json`);
	const stat = await fs.lstat(file).catch(() => undefined);
	if (!isCurrentUserOwnedRegularFile(stat)) return undefined;
	if (stat.size > MAX_STOP_RECOVERY_RECEIPT_BYTES) return undefined;
	const raw = await readRegularUtf8File(file);
	if (!raw) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || parsed.version !== 1 || parsed.digest !== digest || parsed.domain !== domain)
		return undefined;
	if (typeof parsed.hmac !== "string" || !HOST_AUTH_PATTERN.test(parsed.hmac)) return undefined;
	const hasCurrentFields = "payload" in parsed || "hostAuth" in parsed || "hostAuthKeyId" in parsed;
	if (hasCurrentFields) {
		// Current-format receipts are indexed evidence. Keep the pre-indexing rule
		// that an unindexed current receipt is not authoritative with a usable key
		// (a failed workspace publication can leave one behind); only the missing/
		// malformed-key gap falls back to candidate-envelope matching.
		if (usableKey !== undefined) return undefined;
		if (!("payload" in parsed) || !("hostAuth" in parsed) || !("hostAuthKeyId" in parsed)) return undefined;
		if (parsed.payload !== expected.payload || parsed.hostAuth !== expected.hostAuth) return undefined;
		const parsedKeyId = parsed.hostAuthKeyId === null ? undefined : parsed.hostAuthKeyId;
		if (parsedKeyId !== expected.keyId) return undefined;
	} else if (stat.size > MAX_LEGACY_RECOVERY_RECEIPT_BYTES) {
		return undefined;
	}
	return { digest, directory, hmac: parsed.hmac, ...(usableKey ? { usableKey } : {}), mtimeMs: stat.mtimeMs };
}

interface LegacyStopLookupContext {
	secrets: string[];
	directories: Array<{ directory: string; usableKey?: string }>;
}

async function prepareLegacyStopLookupContext(): Promise<LegacyStopLookupContext | undefined> {
	const existingDirectories: string[] = [];
	for (const directory of legacyStopRecoveryDirectories()) {
		try {
			const stat = fsSync.lstatSync(directory);
			if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
			if (process.platform !== "win32" && typeof process.getuid === "function" && stat.uid !== process.getuid()) {
				continue;
			}
			existingDirectories.push(directory);
		} catch {}
	}
	if (existingDirectories.length === 0) return undefined;
	const secrets = await readExistingHostEvidenceSecrets();
	if (secrets.length === 0) return undefined;
	const directories: Array<{ directory: string; usableKey?: string }> = [];
	for (const directory of existingDirectories) {
		const keyText = (await readRegularUtf8File(path.join(directory, STOP_RECOVERY_KEY_FILENAME)))?.trim();
		directories.push({
			directory,
			...(keyText && STOP_RECOVERY_KEY_PATTERN.test(keyText) ? { usableKey: keyText } : {}),
		});
	}
	return { secrets, directories };
}

async function readLegacyStopRecoveredReceiptPayloads(
	domain: string,
	cwd: string,
	sessionId: string,
	candidates: LegacyStopCandidateValues,
	lookup: LegacyStopLookupContext,
): Promise<HostRecoveredReceiptPayload[]> {
	const payloads = new Set<string>();
	const addPayload = (payload: string): void => {
		if (payloads.size < MAX_LEGACY_CANDIDATE_PAYLOADS) payloads.add(payload);
	};
	const stopValues = [...candidates.stopValues];
	if (domain === HUMAN_CANCELLATION_DOMAIN) {
		const goalIds: Array<string | undefined> = [undefined, ...candidates.goalValues];
		const stops: Array<string | undefined> = [undefined, ...stopValues];
		// Prefer the common marker shapes before the cross-product of stored ids.
		for (const goalId of goalIds) {
			const marker: HumanCancellationMarker = goalId ? { held: true, goalId } : { held: true, scope: "run" };
			addPayload(humanMarkerPayload(cwd, sessionId, marker));
		}
		for (const stopGeneration of stops) {
			if (!stopGeneration) continue;
			addPayload(humanMarkerPayload(cwd, sessionId, { held: true, scope: "run", stopGeneration }));
		}
		for (const goalId of goalIds) {
			if (!goalId) continue;
			for (const stopGeneration of stops) {
				if (!stopGeneration) continue;
				addPayload(humanMarkerPayload(cwd, sessionId, { held: true, goalId, stopGeneration }));
			}
		}
	} else if (domain === STOPPED_HISTORY_DOMAIN) {
		const sorted = [...candidates.stopValues].sort().slice(0, 12);
		const generationSets: Array<string[] | undefined> = [undefined, []];
		for (const generation of sorted) generationSets.push([generation]);
		if (sorted.length > 0) {
			generationSets.push(sorted);
			for (let length = 1; length <= sorted.length; length++) generationSets.push(sorted.slice(0, length));
		}
		if (sorted.length > 0 && sorted.length <= 6) {
			for (let mask = 1; mask < 1 << sorted.length; mask++) {
				generationSets.push(sorted.filter((_generation, index) => (mask & (1 << index)) !== 0));
			}
		}
		for (const state of ["stopped", "resumed"] as const) {
			for (const stopGenerations of generationSets) {
				const marker: StoppedHistoryMarker = stopGenerations === undefined ? { state } : { state, stopGenerations };
				addPayload(stoppedHistoryMarkerPayload(cwd, sessionId, marker));
			}
		}
	} else {
		return [];
	}
	const results: HostRecoveredReceiptPayload[] = [];
	const { secrets, directories } = lookup;
	for (const payload of payloads) {
		let parts: unknown;
		try {
			parts = JSON.parse(payload);
		} catch {
			continue;
		}
		if (!Array.isArray(parts) || parts.length < 3 || parts[1] !== markerCwdIdentity(cwd) || parts[2] !== sessionId) {
			continue;
		}
		let matched: { receipt: LegacyStopRecoveryReceipt; envelope: HostEvidenceEnvelope } | undefined;
		for (const secret of secrets) {
			const envelope = hostEvidenceEnvelopeForExistingSecret(secret, domain, payload);
			if (!envelope) continue;
			const digest = stopRecoveryDigest(domain, payload, envelope.hostAuth, envelope.hostAuthKeyId);
			for (const { directory, usableKey } of directories) {
				const receipt = await readLegacyStopRecoveryReceipt(directory, digest, domain, usableKey, {
					payload,
					hostAuth: envelope.hostAuth,
					keyId: envelope.hostAuthKeyId,
				});
				if (!receipt) continue;
				if (receipt.usableKey) {
					const expected = stopRecoveryHmac(
						receipt.usableKey,
						domain,
						payload,
						envelope.hostAuth,
						envelope.hostAuthKeyId,
					);
					if (
						receipt.hmac.length !== expected.length ||
						!crypto.timingSafeEqual(Buffer.from(receipt.hmac, "hex"), Buffer.from(expected, "hex"))
					) {
						continue;
					}
				}
				matched = { receipt, envelope };
				break;
			}
			if (matched) break;
		}
		if (!matched) continue;
		const { directory, mtimeMs } = matched.receipt;
		results.push({ parts, mtimeMs, directory, order: { indexed: false, value: mtimeMs } });
		await migrateStopRecoveryReceipt(
			domain,
			cwd,
			sessionId,
			payload,
			matched.envelope.hostAuth,
			matched.envelope.hostAuthKeyId,
			mtimeMs,
		);
	}
	return results;
}

async function readHostRecoveredReceiptPayloads(
	domain: string,
	cwd: string,
	sessionId: string,
): Promise<HostRecoveredReceiptPayload[]> {
	const indexed = await readIndexedHostRecoveredReceiptPayloads(domain, cwd, sessionId);
	const lookup = await prepareLegacyStopLookupContext();
	if (!lookup) return indexed;
	const indexedByDomain = new Map<string, HostRecoveredReceiptPayload[]>([[domain, indexed]]);
	for (const indexedDomain of INDEXED_STOP_RECOVERY_DOMAINS) {
		if (indexedByDomain.has(indexedDomain)) continue;
		indexedByDomain.set(indexedDomain, await readIndexedHostRecoveredReceiptPayloads(indexedDomain, cwd, sessionId));
	}
	const candidates = await collectLegacyStopCandidateValues(cwd, sessionId, indexedByDomain);
	const legacy = await readLegacyStopRecoveredReceiptPayloads(domain, cwd, sessionId, candidates, lookup);
	if (legacy.length === 0) return indexed;
	return [...indexed, ...legacy];
}

async function readHostRecoveredHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<HumanCancellationMarker>> {
	let best: { marker: HumanCancellationMarker; mtimeMs: number } | undefined;
	for (const { parts, mtimeMs } of await readHostRecoveredReceiptPayloads(HUMAN_CANCELLATION_DOMAIN, cwd, sessionId)) {
		if (parts[0] !== "human-cancellation" || parts.length < 5) continue;
		const [, , , goalId, scope, stopGeneration] = parts;
		let marker: HumanCancellationMarker;
		if (typeof goalId === "string" && goalId.length > 0 && scope === null) {
			marker = { held: true, goalId };
		} else if (scope === "run" && goalId === null) {
			marker = { held: true, scope: "run" };
		} else {
			continue;
		}
		if (stopGeneration !== undefined) {
			if (typeof stopGeneration !== "string" || stopGeneration.length === 0) continue;
			marker.stopGeneration = stopGeneration;
		} else if (parts.length !== 5) {
			continue;
		}
		if (!best || mtimeMs >= best.mtimeMs) best = { marker, mtimeMs };
	}
	return best ? { state: "unverifiable", marker: best.marker } : { state: "absent" };
}

interface HostStoppedHistoryMarker extends Omit<HostRecoveredReceiptPayload, "parts"> {
	marker: StoppedHistoryMarker;
}

async function readHostRecoveredStoppedHistoryMarkers(
	cwd: string,
	sessionId: string,
): Promise<HostStoppedHistoryMarker[]> {
	const markers: HostStoppedHistoryMarker[] = [];
	for (const { parts, ...published } of await readHostRecoveredReceiptPayloads(
		STOPPED_HISTORY_DOMAIN,
		cwd,
		sessionId,
	)) {
		if (parts[0] !== "stopped-history" || parts.length < 4 || parts.length > 5) continue;
		const state = parts[3];
		if (state !== "stopped" && state !== "resumed") continue;
		let marker: StoppedHistoryMarker;
		if (parts.length === 5) {
			const rawGenerations = parts[4];
			if (
				!Array.isArray(rawGenerations) ||
				rawGenerations.some(generation => typeof generation !== "string" || generation.length === 0)
			) {
				continue;
			}
			marker = { state, stopGenerations: [...rawGenerations] };
		} else {
			marker = { state };
		}
		markers.push({ marker, ...published });
	}
	return markers;
}

async function readHostRecoveredHumanStopGenerations(cwd: string, sessionId: string): Promise<string[]> {
	const generations: string[] = [];
	for (const { parts } of await readHostRecoveredReceiptPayloads(HUMAN_CANCELLATION_DOMAIN, cwd, sessionId)) {
		if (parts[0] !== "human-cancellation" || parts.length < 5 || parts.length > 6) continue;
		if (parts.length === 6 && typeof parts[5] === "string" && parts[5].length > 0) generations.push(parts[5]);
	}
	return generations;
}

async function readWorkspaceHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<HumanCancellationMarker>> {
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
	const payload = humanMarkerPayload(cwd, sessionId, marker);
	const result = await verifyMarkerEvidence(HUMAN_CANCELLATION_DOMAIN, payload, hostAuth, keyId, marker);
	if (result.state !== "absent") {
		await migrateStopRecoveryReceipt(HUMAN_CANCELLATION_DOMAIN, cwd, sessionId, payload, hostAuth, keyId);
	}
	return result;
}

/**
 * Finish the recovery index of a committed human stop when the process failed or exited between
 * the workspace marker write and the index write. The surviving signed marker proves the commit.
 * Returns false when a committed stop is still not indexed.
 */
export async function completeHumanStopRecoveryIndex(cwd: string, sessionId: string): Promise<boolean> {
	const verified = await readWorkspaceHumanMarker(cwd, sessionId);
	if (verified.state === "absent") return true;
	const raw = await readRegularJsonFile(humanCancellationPath(cwd, sessionId));
	// Every marker that uses the index carries a key id; the read above migrates older ones.
	if (!isRecord(raw) || typeof raw.hostAuth !== "string" || typeof raw.hostAuthKeyId !== "string") return true;
	const marker: SignedHumanCancellationMarker = {
		...verified.marker,
		hostAuth: raw.hostAuth,
		hostAuthKeyId: raw.hostAuthKeyId,
	};
	const digest = stopRecoveryDigest(
		HUMAN_CANCELLATION_DOMAIN,
		humanMarkerPayload(cwd, sessionId, marker),
		marker.hostAuth,
		marker.hostAuthKeyId,
	);
	const state = await stopRecoveryReceiptMigrationState(HUMAN_CANCELLATION_DOMAIN, cwd, sessionId, digest);
	return state === "indexed" || (await markHumanCancellationMarkerPublished(cwd, sessionId, marker));
}

async function readAuthenticatedHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<HumanCancellationMarker>> {
	const workspace = await readWorkspaceHumanMarker(cwd, sessionId);
	if (workspace.state !== "absent") return workspace;
	// A published host receipt remains authoritative when the workspace marker is
	// missing or has been overwritten/corrupted into an unauthenticated value. An
	// unsigned marker with no published receipt still returns absent.
	return await readHostRecoveredHumanMarker(cwd, sessionId);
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
	const result = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (result.state === "absent") return false;
	if (result.state === "unverifiable") return true;
	return "goalId" in result.marker ? result.marker.goalId === goalId : false;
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
): Promise<MarkerVerification<StoppedHistoryMarker>> {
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
	const payload = stoppedHistoryMarkerPayload(cwd, sessionId, marker);
	const result = await verifyMarkerEvidence(STOPPED_HISTORY_DOMAIN, payload, hostAuth, keyId, marker);
	if (result.state !== "absent") {
		await migrateStopRecoveryReceipt(STOPPED_HISTORY_DOMAIN, cwd, sessionId, payload, hostAuth, keyId);
	}
	return result;
}

function stoppedHistoryCovers(marker: StoppedHistoryMarker, generations: readonly string[]): boolean {
	const recorded = new Set(marker.stopGenerations ?? []);
	return generations.every(generation => recorded.has(generation));
}

async function readAuthenticatedStoppedHistoryFence(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<StoppedHistoryMarker>> {
	const workspace = await readWorkspaceStoppedHistoryFence(cwd, sessionId);
	if (workspace.state !== "absent") return workspace;
	// With the workspace marker missing, reconcile every published host receipt by
	// stop-generation coverage. A cleanup retry can publish `stopped` again for a
	// generation that was already resumed, so a resume counts only while no stopped
	// receipt was published after it.
	const hostMarkers = await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId);
	if (hostMarkers.length === 0) return { state: "absent" };
	const current = await readAuthenticatedStopGenerations(cwd, sessionId);
	const required = current.generations;
	const stopped = hostMarkers.filter(entry => entry.marker.state === "stopped");
	const resumed = hostMarkers.filter(
		entry => entry.marker.state === "resumed" && !stopped.some(stop => publishedAfter(stop, entry)),
	);
	const validResumed = resumed
		.filter(entry => stoppedHistoryCovers(entry.marker, required))
		.sort(
			(a, b) =>
				(b.marker.stopGenerations?.length ?? 0) - (a.marker.stopGenerations?.length ?? 0) || b.mtimeMs - a.mtimeMs,
		)[0];
	if (validResumed) return { state: "unverifiable", marker: validResumed.marker };
	const validStopped = stopped
		.filter(entry => stoppedHistoryCovers(entry.marker, required))
		.sort((a, b) => (b.marker.stopGenerations?.length ?? 0) - (a.marker.stopGenerations?.length ?? 0))[0];
	if (validStopped) return { state: "unverifiable", marker: validStopped.marker };
	const stopGenerations = new Set<string>(required);
	for (const entry of hostMarkers) {
		for (const generation of entry.marker.stopGenerations ?? []) stopGenerations.add(generation);
	}
	if (stopGenerations.size === 0 && resumed.length > 0) {
		return { state: "unverifiable", marker: resumed.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]!.marker };
	}
	return {
		state: "unverifiable",
		marker: { state: "stopped", stopGenerations: [...stopGenerations].sort() },
	};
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

/**
 * Collect the authenticated stop-generation ids carried by current stop evidence.
 * A resumed-history marker only supersedes the generations it recorded, so any
 * newer committed stop generation invalidates it during recovery.
 */
export async function readAuthenticatedStopGenerations(
	cwd: string,
	sessionId: string,
): Promise<{ generations: string[]; ungenerated: boolean; unreadable: boolean }> {
	const generations = new Set<string>();
	let ungenerated = false;
	const human = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (human.state !== "absent") {
		if (human.marker.stopGeneration !== undefined) generations.add(human.marker.stopGeneration);
		else ungenerated = true;
	}
	for (const generation of await readHostRecoveredHumanStopGenerations(cwd, sessionId)) generations.add(generation);
	for (const { marker } of await readHostRecoveredStoppedHistoryMarkers(cwd, sessionId)) {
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

/** Whether a persisted `resumed` marker is stale against a newer authenticated stop. */
export async function resumedHistorySupersededByStop(cwd: string, sessionId: string): Promise<boolean> {
	const verification = await readAuthenticatedStoppedHistoryFence(cwd, sessionId);
	if (verification.state === "absent") return false;
	// The caller read `resumed` before; a stop can have been published since.
	if (verification.marker.state === "stopped") return true;
	const superseded = new Set(verification.marker.stopGenerations ?? []);
	const current = await readAuthenticatedStopGenerations(cwd, sessionId);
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

const MAX_PROJECT_STOP_MARKER_SESSIONS = 1024;

/**
 * Proactively verify a project's existing session stop markers through the
 * authenticated readers. Reading an old-format marker while it still exists
 * migrates its legacy host receipt to the payload-bearing indexed form, so a
 * sibling session deleting the workspace marker cannot lose the stop. A committed
 * human stop whose index write was interrupted is indexed here too.
 *
 * Bounded and best effort: one scan per project per process, and errors never
 * change any mutation decision.
 */
export async function migrateLegacyStopMarkersForProject(cwd: string): Promise<void> {
	let dirents: { name: string; isDirectory(): boolean }[];
	try {
		dirents = await fs.readdir(gjcRoot(cwd), { withFileTypes: true });
	} catch {
		return;
	}
	let scanned = 0;
	for (const entry of dirents) {
		if (!entry.isDirectory()) continue;
		const sessionId = sessionIdFromDirName(entry.name);
		if (!sessionId) continue;
		if (scanned >= MAX_PROJECT_STOP_MARKER_SESSIONS) break;
		scanned += 1;
		try {
			let names: string[];
			try {
				names = await fs.readdir(sessionUltragoalDir(cwd, sessionId));
			} catch {
				continue;
			}
			if (names.includes("human-cancellation.json")) {
				await completeHumanStopRecoveryIndex(cwd, sessionId).catch(() => undefined);
			}
			if (names.includes("stopped-history.json")) {
				await readAuthenticatedStoppedHistoryFence(cwd, sessionId).catch(() => undefined);
			}
		} catch {
			// Stop-marker migration is best effort and never changes a decision.
		}
	}
}
