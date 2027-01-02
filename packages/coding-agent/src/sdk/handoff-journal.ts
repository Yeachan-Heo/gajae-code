import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as piNatives from "@gajae-code/natives";
import { isEexist, isEnoent } from "@gajae-code/utils/fs-error";
import { FileLockAcquireError, withFileLock } from "../config/file-lock";

/** Persisted handoff receipt schema version. */
export const HANDOFF_JOURNAL_SCHEMA_VERSION = 1 as const;

/** Maximum accepted receipt size and identifier length; payloads are never stored. */
export const HANDOFF_JOURNAL_MAX_RECEIPT_BYTES = 16 * 1024;
export const HANDOFF_JOURNAL_MAX_IDENTIFIER_LENGTH = 256;

export type HandoffJournalState =
	| "prepared"
	| "applying"
	| "restored"
	| "verified"
	| "completed"
	| "rolled_back"
	| "unknown";

/** States reachable through {@link HandoffJournal.transition}. */
export type HandoffJournalTransitionTarget = Exclude<HandoffJournalState, "prepared">;

export interface HandoffJournalBindings {
	readonly transferId: string;
	readonly sourceId: string;
	readonly targetId: string;
	readonly reviewedDigest: string;
	readonly destinationWorktreeId: string;
	readonly destinationSessionId: string;
}

/**
 * Durable, immutable metadata for one cross-machine handoff. Only binding
 * identifiers, the reviewed SHA-256 digest, state, revision, and timestamps are
 * persisted. Credentials, transcript content, and other payloads are excluded.
 */
export interface HandoffJournalReceipt extends HandoffJournalBindings {
	readonly version: typeof HANDOFF_JOURNAL_SCHEMA_VERSION;
	readonly state: HandoffJournalState;
	readonly revision: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface HandoffJournalOptions {
	/**
	 * Absolute directory holding receipt files and per-transfer locks. Its parent
	 * must already exist as a real directory; this journal directory is created
	 * (0700) on the first write and not inspected during construction, so this
	 * API stays strictly opt-in.
	 */
	readonly directory: string;
}

export type HandoffJournalMutationKind = "created" | "transitioned" | "duplicate";

export interface HandoffJournalMutation {
	readonly kind: HandoffJournalMutationKind;
	/**
	 * Current receipt. `duplicate` never changes the receipt; callers must read
	 * `state` before executing an effect again.
	 */
	readonly receipt: HandoffJournalReceipt;
}

export type HandoffJournalErrorCode =
	| "invalid_input"
	| "not_found"
	| "conflict"
	| "illegal_transition"
	| "terminal_state"
	| "outcome_unknown"
	| "corrupt_receipt"
	| "io_failed"
	| "lock_unavailable"
	| "write_failed"
	| "write_uncertain";

const ERROR_MESSAGES: Record<HandoffJournalErrorCode, string> = {
	invalid_input: "The handoff journal received invalid options, identifiers, or bindings.",
	not_found: "No handoff receipt exists for this transfer ID.",
	conflict: "The transfer ID is already bound to different immutable handoff fields.",
	illegal_transition: "The requested handoff transition is not allowed from the current state.",
	terminal_state: "The handoff receipt is already in a terminal state.",
	outcome_unknown: "The handoff outcome is unknown; automatic retry and further transitions are refused.",
	corrupt_receipt: "The persisted handoff receipt is malformed or fails validation.",
	io_failed: "The handoff journal filesystem operation failed.",
	lock_unavailable: "The handoff journal lock could not be acquired.",
	write_failed: "The handoff receipt could not be persisted; the previous receipt remains authoritative.",
	write_uncertain: "The handoff receipt write outcome is uncertain; do not retry automatically.",
};

/** Deliberately excludes filesystem paths and caller-supplied field values. */
export class HandoffJournalError extends Error {
	constructor(
		readonly code: HandoffJournalErrorCode,
		cause?: unknown,
	) {
		super(ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
		this.name = "HandoffJournalError";
	}
}

const BINDING_KEYS = [
	"transferId",
	"sourceId",
	"targetId",
	"reviewedDigest",
	"destinationWorktreeId",
	"destinationSessionId",
] as const;

const RECEIPT_KEYS = [
	"version",
	"transferId",
	"sourceId",
	"targetId",
	"reviewedDigest",
	"destinationWorktreeId",
	"destinationSessionId",
	"state",
	"revision",
	"createdAt",
	"updatedAt",
] as const;

const RECEIPT_FILE_PATTERN = /^[0-9a-f]{64}\.json$/;
const REVIEWED_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

interface ReadReceiptResult {
	readonly receipt: HandoffJournalReceipt;
	readonly raw: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSingleLinkRegularFile(stat: fsSync.Stats): boolean {
	return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
}

/** Matches only `${receiptFileName}.${pid}.${uuid}.tmp` staging siblings for one transfer. */
function receiptStagingPattern(receiptFileName: string): RegExp {
	const escaped = receiptFileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped}\\.[1-9]\\d*\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`);
}

function isOpaqueIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= HANDOFF_JOURNAL_MAX_IDENTIFIER_LENGTH &&
		!CONTROL_CHARACTER_PATTERN.test(value) &&
		value.isWellFormed()
	);
}

function isPathShapedIdentifier(value: string): boolean {
	return (
		path.posix.isAbsolute(value) ||
		path.win32.isAbsolute(value) ||
		/^[A-Za-z]:/.test(value) ||
		value === "." ||
		value === ".." ||
		value.includes("/") ||
		value.includes("\\")
	);
}

function isWorktreeIdentifier(value: unknown): value is string {
	return isOpaqueIdentifier(value) && !isPathShapedIdentifier(value);
}

function isReviewedDigest(value: unknown): value is string {
	return typeof value === "string" && value.length === 64 && REVIEWED_DIGEST_PATTERN.test(value);
}

function isHandoffJournalState(value: unknown): value is HandoffJournalState {
	return (
		value === "prepared" ||
		value === "applying" ||
		value === "restored" ||
		value === "verified" ||
		value === "completed" ||
		value === "rolled_back" ||
		value === "unknown"
	);
}

function isHandoffJournalTransitionTarget(value: unknown): value is HandoffJournalTransitionTarget {
	return (
		value === "applying" ||
		value === "restored" ||
		value === "verified" ||
		value === "completed" ||
		value === "rolled_back" ||
		value === "unknown"
	);
}

function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const actual = Object.keys(value);
	return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function requireTransferId(value: unknown): string {
	if (!isOpaqueIdentifier(value)) throw new HandoffJournalError("invalid_input");
	return value;
}

function parseBindings(value: unknown): HandoffJournalBindings {
	if (!isRecord(value) || !hasExactKeys(value, BINDING_KEYS)) throw new HandoffJournalError("invalid_input");
	if (
		!isOpaqueIdentifier(value.transferId) ||
		!isOpaqueIdentifier(value.sourceId) ||
		!isOpaqueIdentifier(value.targetId) ||
		!isReviewedDigest(value.reviewedDigest) ||
		!isWorktreeIdentifier(value.destinationWorktreeId) ||
		!isOpaqueIdentifier(value.destinationSessionId)
	)
		throw new HandoffJournalError("invalid_input");
	return {
		transferId: value.transferId,
		sourceId: value.sourceId,
		targetId: value.targetId,
		reviewedDigest: value.reviewedDigest,
		destinationWorktreeId: value.destinationWorktreeId,
		destinationSessionId: value.destinationSessionId,
	};
}

function parseReceipt(value: unknown): HandoffJournalReceipt | undefined {
	if (!isRecord(value) || !hasExactKeys(value, RECEIPT_KEYS) || value.version !== HANDOFF_JOURNAL_SCHEMA_VERSION)
		return undefined;
	if (
		!isOpaqueIdentifier(value.transferId) ||
		!isOpaqueIdentifier(value.sourceId) ||
		!isOpaqueIdentifier(value.targetId) ||
		!isReviewedDigest(value.reviewedDigest) ||
		!isWorktreeIdentifier(value.destinationWorktreeId) ||
		!isOpaqueIdentifier(value.destinationSessionId) ||
		!isHandoffJournalState(value.state) ||
		typeof value.revision !== "number" ||
		!Number.isSafeInteger(value.revision) ||
		value.revision < 1 ||
		!isTimestamp(value.createdAt) ||
		!isTimestamp(value.updatedAt) ||
		value.updatedAt < value.createdAt ||
		(successRank(value.state) === undefined
			? value.revision < 2 || value.revision > 5
			: value.revision !== Number(successRank(value.state)) + 1)
	)
		return undefined;
	return {
		version: HANDOFF_JOURNAL_SCHEMA_VERSION,
		transferId: value.transferId,
		sourceId: value.sourceId,
		targetId: value.targetId,
		reviewedDigest: value.reviewedDigest,
		destinationWorktreeId: value.destinationWorktreeId,
		destinationSessionId: value.destinationSessionId,
		state: value.state,
		revision: value.revision,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
	};
}

function bindingsEqual(receipt: HandoffJournalReceipt, bindings: HandoffJournalBindings): boolean {
	return (
		receipt.transferId === bindings.transferId &&
		receipt.sourceId === bindings.sourceId &&
		receipt.targetId === bindings.targetId &&
		receipt.reviewedDigest === bindings.reviewedDigest &&
		receipt.destinationWorktreeId === bindings.destinationWorktreeId &&
		receipt.destinationSessionId === bindings.destinationSessionId
	);
}

function serializeReceipt(receipt: HandoffJournalReceipt): string {
	return `${JSON.stringify({
		version: receipt.version,
		transferId: receipt.transferId,
		sourceId: receipt.sourceId,
		targetId: receipt.targetId,
		reviewedDigest: receipt.reviewedDigest,
		destinationWorktreeId: receipt.destinationWorktreeId,
		destinationSessionId: receipt.destinationSessionId,
		state: receipt.state,
		revision: receipt.revision,
		createdAt: receipt.createdAt,
		updatedAt: receipt.updatedAt,
	})}\n`;
}

function transferHash(transferId: string): string {
	return crypto.createHash("sha256").update(transferId, "utf8").digest("hex");
}

/** Success states form a strict chain; failure outcomes are terminal and off-chain. */
function successRank(state: HandoffJournalState): number | undefined {
	switch (state) {
		case "prepared":
			return 0;
		case "applying":
			return 1;
		case "restored":
			return 2;
		case "verified":
			return 3;
		case "completed":
			return 4;
		case "rolled_back":
		case "unknown":
			return undefined;
	}
}

async function syncDirectory(directory: string): Promise<void> {
	if (process.platform === "win32") {
		const result = piNatives.flushDirectoryEntryPath(directory);
		if (!result.ok) {
			throw new Error(`handoff journal directory durability barrier failed: ${result.code ?? "io_error"}`);
		}
		return;
	}
	const handle = await fs.open(directory, fsSync.constants.O_RDONLY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Opt-in durable receipt store for embeddings performing cross-machine handoff.
 *
 * Each transfer is bound once by `prepare`; subsequent immutable binding checks
 * reject reuse under different source, target, digest, destination worktree, or
 * destination session fields. Transitions follow:
 *
 * `prepared -> applying -> restored -> verified -> completed`
 *
 * with known rollback (`rolled_back`) or ambiguous outcome (`unknown`) possible
 * from any non-terminal success state. `completed`, `rolled_back`, and `unknown`
 * are terminal. Repeating an already-reached success state is an idempotent
 * `duplicate`; a stale success retry never downgrades a later state. Once a
 * receipt is `unknown`, every forward transition and rollback is refused with
 * `outcome_unknown` so ambiguous handoff effects are never retried silently.
 *
 * Mutations require the pre-existing real parent directory, create only the
 * final journal directory, and flush the parent directory entry on every
 * mutation before acquiring a cross-process lock per transfer. After validating
 * the current receipt and removing stale per-transfer staging siblings under that
 * lock, each mutation fsyncs a private temporary file, atomically renames it into
 * place, and flushes the journal directory entry (POSIX
 * directory fsync or the native Windows directory-entry barrier). Reads are
 * lock-free and observe only complete receipt files; malformed, foreign, or
 * oversized files fail closed as corrupt rather than being treated as absent. No
 * credentials or payloads are accepted or stored, and no network, content, or
 * worktree operation is performed here.
 */
export class HandoffJournal {
	readonly #directory: string;

	constructor(options: HandoffJournalOptions) {
		if (
			!isRecord(options) ||
			typeof options.directory !== "string" ||
			options.directory.length === 0 ||
			options.directory.length > 4096 ||
			options.directory.includes("\u0000") ||
			!path.isAbsolute(options.directory)
		)
			throw new HandoffJournalError("invalid_input");
		const directory = path.resolve(options.directory);
		const parent = path.dirname(directory);
		// Do not flush a filesystem root entry, such as a Windows drive root.
		if (path.dirname(parent) === parent) throw new HandoffJournalError("invalid_input");
		this.#directory = directory;
	}

	/** Read the authoritative receipt without creating the journal directory. */
	async read(transferId: string): Promise<HandoffJournalReceipt | undefined> {
		const id = requireTransferId(transferId);
		const current = await this.#readReceiptFile(this.#receiptPath(id), id);
		return current?.receipt;
	}

	/** List all valid receipts in deterministic transfer-ID order. */
	async list(): Promise<readonly HandoffJournalReceipt[]> {
		let entries: string[];
		try {
			entries = await fs.readdir(this.#directory);
		} catch (error) {
			if (isEnoent(error)) return [];
			throw new HandoffJournalError("io_failed", error);
		}
		const receipts: HandoffJournalReceipt[] = [];
		for (const entry of entries) {
			if (!RECEIPT_FILE_PATTERN.test(entry)) continue;
			const current = await this.#readReceiptFile(path.join(this.#directory, entry));
			if (!current) continue;
			if (`${transferHash(current.receipt.transferId)}.json` !== entry)
				throw new HandoffJournalError("corrupt_receipt");
			receipts.push(current.receipt);
		}
		receipts.sort((left, right) =>
			left.transferId < right.transferId ? -1 : left.transferId > right.transferId ? 1 : 0,
		);
		return receipts;
	}

	/**
	 * Create the immutable `prepared` receipt. Repeating with identical bindings
	 * returns the current receipt as `duplicate`, in whatever state it has reached.
	 */
	async prepare(input: HandoffJournalBindings): Promise<HandoffJournalMutation> {
		const bindings = parseBindings(input);
		const file = this.#receiptPath(bindings.transferId);
		return await this.#withTransferLock<HandoffJournalMutation>(file, async () => {
			const current = await this.#readReceiptFile(file, bindings.transferId);
			if (current) {
				if (!bindingsEqual(current.receipt, bindings)) throw new HandoffJournalError("conflict");
				return { kind: "duplicate", receipt: current.receipt };
			}
			const now = Date.now();
			const receipt: HandoffJournalReceipt = {
				version: HANDOFF_JOURNAL_SCHEMA_VERSION,
				...bindings,
				state: "prepared",
				revision: 1,
				createdAt: now,
				updatedAt: now,
			};
			await this.#writeReceipt(file, receipt, undefined);
			return { kind: "created", receipt };
		});
	}

	async beginApplying(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "applying");
	}

	async recordRestored(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "restored");
	}

	async recordVerified(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "verified");
	}

	async complete(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "completed");
	}

	/** Record a known rollback. This is terminal and cannot be undone. */
	async rollback(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "rolled_back");
	}

	/**
	 * Record an ambiguous outcome. This is terminal; later calls are refused with
	 * `outcome_unknown` so no ambiguous write is automatically retried.
	 */
	async markUnknown(transferId: string): Promise<HandoffJournalMutation> {
		return await this.transition(transferId, "unknown");
	}

	/**
	 * Advance a receipt along the success chain or record a failure outcome.
	 * Only the next success state is accepted; stale retries of an already-reached
	 * success state return the current receipt as `duplicate` without a write.
	 */
	async transition(transferId: string, target: HandoffJournalTransitionTarget): Promise<HandoffJournalMutation> {
		const id = requireTransferId(transferId);
		if (!isHandoffJournalTransitionTarget(target)) throw new HandoffJournalError("invalid_input");
		const file = this.#receiptPath(id);
		return await this.#withTransferLock<HandoffJournalMutation>(file, async () => {
			const current = await this.#readReceiptFile(file, id);
			if (!current) throw new HandoffJournalError("not_found");
			const state = current.receipt.state;
			if (state === target) return { kind: "duplicate", receipt: current.receipt };
			if (state === "unknown") throw new HandoffJournalError("outcome_unknown");

			const currentRank = successRank(state);
			const targetRank = successRank(target);
			if (currentRank === undefined) throw new HandoffJournalError("terminal_state");
			if (targetRank !== undefined) {
				if (currentRank > targetRank) return { kind: "duplicate", receipt: current.receipt };
				if (targetRank !== currentRank + 1) throw new HandoffJournalError("illegal_transition");
			} else if (state === "completed") {
				throw new HandoffJournalError("terminal_state");
			}

			const receipt: HandoffJournalReceipt = {
				...current.receipt,
				state: target,
				revision: current.receipt.revision + 1,
				updatedAt: Math.max(Date.now(), current.receipt.updatedAt + 1),
			};
			await this.#writeReceipt(file, receipt, current.raw);
			return { kind: "transitioned", receipt };
		});
	}

	#receiptPath(transferId: string): string {
		return path.join(this.#directory, `${transferHash(transferId)}.json`);
	}

	async #withTransferLock<T>(file: string, run: () => Promise<T>): Promise<T> {
		try {
			const parent = path.dirname(this.#directory);
			const parentStat = await fs.lstat(parent);
			if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new HandoffJournalError("io_failed");
			try {
				await fs.mkdir(this.#directory, { mode: 0o700 });
			} catch (error) {
				if (!isEexist(error)) throw error;
			}
			const directoryStat = await fs.lstat(this.#directory);
			if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new HandoffJournalError("io_failed");
			// Re-flush the parent on every mutation, including retries and concurrent
			// instances, so a failed initial directory-entry barrier is never skipped.
			await syncDirectory(parent);
		} catch (error) {
			throw new HandoffJournalError("io_failed", error);
		}
		try {
			return await withFileLock(file, run);
		} catch (error) {
			if (error instanceof HandoffJournalError) throw error;
			if (error instanceof FileLockAcquireError) throw new HandoffJournalError("lock_unavailable", error);
			// Lock release can fail after the locked mutation completed, so do not
			// present this as a safely retryable write failure.
			throw new HandoffJournalError("write_uncertain", error);
		}
	}

	async #readRawText(file: string): Promise<string | undefined> {
		let stat: fsSync.Stats;
		try {
			stat = await fs.lstat(file);
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw new HandoffJournalError("io_failed", error);
		}
		if (!isSingleLinkRegularFile(stat)) throw new HandoffJournalError("corrupt_receipt");
		if (stat.size > HANDOFF_JOURNAL_MAX_RECEIPT_BYTES) throw new HandoffJournalError("corrupt_receipt");
		let raw: string;
		try {
			raw = await Bun.file(file).text();
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw new HandoffJournalError("io_failed", error);
		}
		if (Buffer.byteLength(raw, "utf8") > HANDOFF_JOURNAL_MAX_RECEIPT_BYTES)
			throw new HandoffJournalError("corrupt_receipt");
		return raw;
	}

	async #readReceiptFile(file: string, expectedTransferId?: string): Promise<ReadReceiptResult | undefined> {
		const raw = await this.#readRawText(file);
		if (raw === undefined) return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new HandoffJournalError("corrupt_receipt");
		}
		const receipt = parseReceipt(parsed);
		if (!receipt) throw new HandoffJournalError("corrupt_receipt");
		if (expectedTransferId !== undefined && receipt.transferId !== expectedTransferId)
			throw new HandoffJournalError("corrupt_receipt");
		return { receipt, raw };
	}

	/**
	 * The per-transfer lock is held here, so every matching staging sibling belongs
	 * to an interrupted writer. Validate all candidates before unlinking any of them.
	 */
	async #removeStaleStagingFiles(file: string): Promise<void> {
		const pattern = receiptStagingPattern(path.basename(file));
		let entries: string[];
		try {
			entries = await fs.readdir(this.#directory);
		} catch (error) {
			if (isEnoent(error)) return;
			throw new HandoffJournalError("io_failed", error);
		}
		const stale: string[] = [];
		for (const entry of entries) {
			if (!pattern.test(entry)) continue;
			const candidate = path.join(this.#directory, entry);
			let stat: fsSync.Stats;
			try {
				stat = await fs.lstat(candidate);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw new HandoffJournalError("io_failed", error);
			}
			if (!isSingleLinkRegularFile(stat)) throw new HandoffJournalError("corrupt_receipt");
			stale.push(candidate);
		}
		for (const candidate of stale) {
			try {
				await fs.unlink(candidate);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw new HandoffJournalError("io_failed", error);
			}
		}
	}

	async #writeReceipt(file: string, receipt: HandoffJournalReceipt, previousRaw: string | undefined): Promise<void> {
		await this.#removeStaleStagingFiles(file);
		const content = serializeReceipt(receipt);
		const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
		let published = false;
		try {
			const handle = await fs.open(temp, "wx", 0o600);
			try {
				await handle.writeFile(content, "utf8");
				await handle.sync();
			} finally {
				await handle.close();
			}

			let renameError: unknown;
			try {
				await fs.rename(temp, file);
				published = true;
			} catch (error) {
				renameError = error;
				let observed: string | undefined;
				let observationReliable = true;
				try {
					observed = await this.#readRawText(file);
				} catch {
					observationReliable = false;
				}
				if (observationReliable && observed === content) {
					published = true;
				} else if (observationReliable && observed === previousRaw) {
					throw new HandoffJournalError("write_failed", error);
				} else {
					throw new HandoffJournalError("write_uncertain", error);
				}
			}

			try {
				await syncDirectory(this.#directory);
			} catch (error) {
				throw new HandoffJournalError("write_uncertain", renameError ?? error);
			}
			let observed: string | undefined;
			try {
				observed = await this.#readRawText(file);
			} catch (error) {
				throw new HandoffJournalError("write_uncertain", renameError ?? error);
			}
			if (observed !== content) throw new HandoffJournalError("write_uncertain", renameError);
		} catch (error) {
			if (!published) await fs.rm(temp, { force: true }).catch(() => {});
			if (error instanceof HandoffJournalError) throw error;
			throw new HandoffJournalError("write_failed", error);
		}
	}
}
