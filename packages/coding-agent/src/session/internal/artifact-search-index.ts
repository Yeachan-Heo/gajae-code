import { Database, type Statement } from "bun:sqlite";
import { createHash } from "node:crypto";
import { setImmediate as yieldEventLoop } from "node:timers/promises";

/** Hard per-instance bounds. Every instance is independent and in-memory. */
export const ARTIFACT_SEARCH_MAX_DOCUMENTS = 1024;
export const ARTIFACT_SEARCH_MAX_BODY_BYTES = 256 * 1024;
export const ARTIFACT_SEARCH_MAX_QUERY_CHARS = 512;
export const ARTIFACT_SEARCH_MAX_QUERY_TOKENS = 16;
export const ARTIFACT_SEARCH_MAX_TOKEN_CHARS = 64;
export const ARTIFACT_SEARCH_DEFAULT_LIMIT = 10;
export const ARTIFACT_SEARCH_MAX_LIMIT = 50;
export const ARTIFACT_SEARCH_MAX_SCAN = ARTIFACT_SEARCH_MAX_LIMIT * 4;
export const ARTIFACT_SEARCH_MAX_ID_CHARS = 32;
export const ARTIFACT_SEARCH_MAX_SESSION_ID_CHARS = 256;
export const ARTIFACT_SEARCH_MAX_PENDING_INDEX = 64;
export const ARTIFACT_SEARCH_INDEX_BATCH_SIZE = 8;

const MAX_METADATA_CHARS = 256;
const ARTIFACT_ID_RE = /^\d+$/;
const ARTIFACT_SCHEME_PREFIX_RE = /^artifact:/i;
const ARTIFACT_ADDRESS_RE = /^artifact:\/\/(\d+)$/i;
const QUERY_TOKEN_SPLIT_RE = /[^\p{L}\p{M}\p{N}]+/u;

export interface ArtifactCommittedRecord {
	readonly id: string;
	readonly generation: string;
	readonly digest: string;
	readonly body: string;
}

/**
 * Must re-verify the caller's current authority for this approved session scope
 * on every call and return only the currently committed artifact bytes. Return
 * null when the artifact is uncommitted, replaced without a committed identity,
 * garbage-collected, or no longer authorized. Synchronous so a verification
 * cannot be interleaved with an authorization change before the result is read.
 */
export type ArtifactCommittedReader = (sessionId: string, id: string) => ArtifactCommittedRecord | null;

export interface ArtifactSearchIndexOptions {
	readonly sessionId: string;
	readonly readCommitted: ArtifactCommittedReader;
}

export type ArtifactIndexResult =
	| { readonly status: "indexed"; readonly replaced: boolean; readonly evictedId: string | null }
	| { readonly status: "unchanged" }
	| { readonly status: "not_committed" }
	| { readonly status: "too_large"; readonly bytes: number };

export interface ArtifactExactCandidate {
	readonly id: string;
}

export interface ArtifactSearchCandidate {
	readonly id: string;
	readonly score: number;
}

export interface ArtifactSearchOptions {
	readonly limit?: number;
}

export type ArtifactSearchResult =
	| { readonly kind: "exact"; readonly candidate: ArtifactExactCandidate | null }
	| { readonly kind: "fulltext"; readonly candidates: readonly ArtifactSearchCandidate[] };

interface DocumentRow {
	readonly seq: number;
	readonly generation: string;
	readonly digest: string;
	readonly body_hash: string;
}

interface OldestDocumentRow {
	readonly seq: number;
	readonly artifact_id: string;
}

interface SearchRow {
	readonly rowid: number;
	readonly artifactId: string;
	readonly generation: string;
	readonly digest: string;
	readonly bodyHash: string;
	readonly bm25Score: number;
}

interface ArtifactSearchStatements {
	readonly selectDocument: Statement;
	readonly countDocuments: Statement;
	readonly selectOldestDocument: Statement;
	readonly insertDocument: Statement;
	readonly updateDocument: Statement;
	readonly deleteDocumentBySeq: Statement;
	readonly insertFts: Statement;
	readonly deleteFtsByRowid: Statement;
	readonly searchFts: Statement;
}

function isWellFormedScalar(value: string): boolean {
	return value.isWellFormed() && !value.includes("\0");
}

function isArtifactId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= ARTIFACT_SEARCH_MAX_ID_CHARS &&
		ARTIFACT_ID_RE.test(value)
	);
}

function parseCommittedRecord(value: unknown): ArtifactCommittedRecord | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Record<string, unknown>;
	const { id, generation, digest, body } = record;
	if (!isArtifactId(id)) return null;
	if (
		typeof generation !== "string" ||
		generation.length === 0 ||
		generation.length > MAX_METADATA_CHARS ||
		!isWellFormedScalar(generation)
	)
		return null;
	if (
		typeof digest !== "string" ||
		digest.length === 0 ||
		digest.length > MAX_METADATA_CHARS ||
		!isWellFormedScalar(digest)
	)
		return null;
	if (typeof body !== "string" || !body.isWellFormed()) return null;
	return { id, generation, digest, body };
}

function sha256Text(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function tokenizeQuery(query: string): string[] {
	// Let unicode61 fold case; JavaScript lowercasing can introduce combining marks.
	const tokens = query.split(QUERY_TOKEN_SPLIT_RE).filter(token => /[\p{L}\p{N}]/u.test(token));
	if (tokens.length > ARTIFACT_SEARCH_MAX_QUERY_TOKENS) {
		throw new Error("artifact_search_query_limit_exceeded");
	}
	for (const token of tokens) {
		if (token.length > ARTIFACT_SEARCH_MAX_TOKEN_CHARS) {
			throw new Error("artifact_search_query_limit_exceeded");
		}
	}
	return tokens;
}

/**
 * FTS5 expression made only of quoted literal tokens. Query text is tokenized
 * with the same letter/number boundaries as unicode61 before quoting, so FTS
 * operators, column filters, and prefix globs are never interpreted.
 */
function literalFtsQuery(tokens: readonly string[]): string {
	return tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(" ");
}

function normalizeSearchLimit(limit: number | undefined): number {
	if (limit === undefined) return ARTIFACT_SEARCH_DEFAULT_LIMIT;
	if (!Number.isFinite(limit)) return 0;
	const floored = Math.floor(limit);
	if (floored <= 0) return 0;
	return Math.min(floored, ARTIFACT_SEARCH_MAX_LIMIT);
}

function validateSessionId(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > ARTIFACT_SEARCH_MAX_SESSION_ID_CHARS ||
		!isWellFormedScalar(value)
	) {
		throw new Error("artifact_search_invalid_session");
	}
	return value;
}

function openInMemoryDatabase(): { db: Database; statements: ArtifactSearchStatements } {
	const db = new Database(":memory:");
	try {
		db.run(`
			CREATE TABLE artifact_search_documents (
				seq INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				artifact_id TEXT NOT NULL,
				generation TEXT NOT NULL,
				digest TEXT NOT NULL,
				body_hash TEXT NOT NULL,
				UNIQUE(session_id, artifact_id)
			)
		`);
		db.run(`
			CREATE VIRTUAL TABLE artifact_search_fts USING fts5(
				body,
				content='',
				contentless_delete=1,
				tokenize='unicode61 remove_diacritics 0'
			)
		`);
		const statements = prepareStatements(db);
		return { db, statements };
	} catch (error) {
		try {
			db.close(true);
		} catch {
			// Preserve the initialization failure.
		}
		throw error;
	}
}

function prepareStatements(db: Database): ArtifactSearchStatements {
	return {
		selectDocument: db.prepare(
			`SELECT seq, generation, digest, body_hash
			 FROM artifact_search_documents
			 WHERE session_id = ? AND artifact_id = ?`,
		),
		countDocuments: db.prepare("SELECT COUNT(*) AS count FROM artifact_search_documents WHERE session_id = ?"),
		selectOldestDocument: db.prepare(
			`SELECT seq, artifact_id
			 FROM artifact_search_documents
			 WHERE session_id = ?
			 ORDER BY seq ASC
			 LIMIT 1`,
		),
		insertDocument: db.prepare(
			`INSERT INTO artifact_search_documents (session_id, artifact_id, generation, digest, body_hash)
			 VALUES (?, ?, ?, ?, ?)`,
		),
		updateDocument: db.prepare(
			"UPDATE artifact_search_documents SET generation = ?, digest = ?, body_hash = ? WHERE seq = ?",
		),
		deleteDocumentBySeq: db.prepare("DELETE FROM artifact_search_documents WHERE seq = ?"),
		insertFts: db.prepare("INSERT INTO artifact_search_fts(rowid, body) VALUES (?, ?)"),
		deleteFtsByRowid: db.prepare("DELETE FROM artifact_search_fts WHERE rowid = ?"),
		searchFts: db.prepare(
			`SELECT d.seq AS rowid,
			        d.artifact_id AS artifactId,
			        d.generation AS generation,
			        d.digest AS digest,
			        d.body_hash AS bodyHash,
			        bm25(artifact_search_fts) AS bm25Score
			 FROM artifact_search_fts
			 JOIN artifact_search_documents d ON d.seq = artifact_search_fts.rowid
			 WHERE artifact_search_fts MATCH ? AND d.session_id = ?
			 ORDER BY bm25(artifact_search_fts) ASC, d.artifact_id ASC
			 LIMIT ?`,
		),
	};
}

/**
 * Opt-in, per-instance in-memory FTS5/BM25 candidate index for one approved
 * session scope. The database is never an authority: the committed-only source
 * callback is consulted for every index write and every returned candidate.
 *
 * Only candidate ids and scores are returned; bodies, snippets, generations,
 * digests, paths, and transcript contents are never exposed. Session transcripts
 * are not admissible inputs; callers must supply committed artifact bytes and
 * wire their own committed-only reader.
 */
export class ArtifactSearchIndex {
	readonly #sessionId: string;
	readonly #readCommitted: ArtifactCommittedReader;
	readonly #db: Database;
	readonly #statements: ArtifactSearchStatements;
	readonly #pending = new Set<string>();
	#drain?: PromiseWithResolvers<void>;
	#failedAdmissions = 0;
	#reading = false;
	#pumpRunning = false;
	#closed = false;

	constructor(options: ArtifactSearchIndexOptions) {
		if (typeof options !== "object" || options === null) {
			throw new Error("artifact_search_invalid_options");
		}
		const sessionId = validateSessionId(options.sessionId);
		if (typeof options.readCommitted !== "function") {
			throw new Error("artifact_search_invalid_source");
		}
		const { db, statements } = openInMemoryDatabase();
		this.#sessionId = sessionId;
		this.#readCommitted = options.readCommitted;
		this.#db = db;
		this.#statements = statements;
	}

	#assertOpen(): void {
		if (this.#closed) throw new Error("artifact_search_index_closed");
		if (this.#reading) throw new Error("artifact_search_reader_reentry");
	}

	/** Snapshot getters inside the same guard as the callback. A reader can
	 * close the scope, but cannot mutate rows while a search holds their IDs. */
	#snapshot(id: string): ArtifactCommittedRecord | null | undefined {
		this.#assertOpen();
		this.#reading = true;
		try {
			const raw = this.#readCommitted(this.#sessionId, id);
			if (raw == null) return null;
			const record = parseCommittedRecord(raw);
			// Only a thrown read is transient. A malformed snapshot cannot own a row.
			return record?.id === id ? record : undefined;
		} finally {
			this.#reading = false;
			this.#assertOpen();
		}
	}

	/**
	 * Index or refresh one artifact id from the committed-only source callback.
	 * Uncommitted or oversized records remove any stale indexed entry for the id.
	 * At capacity the oldest indexed entry for this session is evicted first.
	 */
	index(id: string): ArtifactIndexResult {
		this.#assertOpen();
		if (!isArtifactId(id)) throw new Error("artifact_search_invalid_id");
		return this.#indexOne(id);
	}

	#indexOne(id: string): ArtifactIndexResult {
		const record = this.#snapshot(id);
		if (!record) {
			this.#removeIndexed(id);
			if (record === undefined) throw new Error("artifact_search_invalid_record");
			return { status: "not_committed" };
		}
		const bytes = Buffer.byteLength(record.body, "utf8");
		if (bytes > ARTIFACT_SEARCH_MAX_BODY_BYTES) {
			this.#removeIndexed(id);
			return { status: "too_large", bytes };
		}
		const bodyHash = sha256Text(record.body);
		const existing = this.#statements.selectDocument.get(this.#sessionId, id) as DocumentRow | null;
		if (
			existing &&
			existing.generation === record.generation &&
			existing.digest === record.digest &&
			existing.body_hash === bodyHash
		) {
			return { status: "unchanged" };
		}
		if (existing) {
			this.#db.transaction(() => {
				this.#statements.deleteFtsByRowid.run(existing.seq);
				this.#statements.updateDocument.run(record.generation, record.digest, bodyHash, existing.seq);
				this.#statements.insertFts.run(existing.seq, record.body);
			})();
			return { status: "indexed", replaced: true, evictedId: null };
		}
		return this.#db.transaction((): ArtifactIndexResult => {
			let evictedId: string | null = null;
			const countRow = this.#statements.countDocuments.get(this.#sessionId) as { count: number } | null;
			if ((countRow?.count ?? 0) >= ARTIFACT_SEARCH_MAX_DOCUMENTS) {
				const oldest = this.#statements.selectOldestDocument.get(this.#sessionId) as OldestDocumentRow | null;
				if (oldest) {
					this.#statements.deleteFtsByRowid.run(oldest.seq);
					this.#statements.deleteDocumentBySeq.run(oldest.seq);
					evictedId = oldest.artifact_id;
				}
			}
			const inserted = this.#statements.insertDocument.run(
				this.#sessionId,
				id,
				record.generation,
				record.digest,
				bodyHash,
			);
			const seq = Number(inserted.lastInsertRowid);
			this.#statements.insertFts.run(seq, record.body);
			return { status: "indexed", replaced: false, evictedId };
		})();
	}

	/**
	 * Admit one id for asynchronous indexing without reading the source or touching
	 * the database synchronously. Repeated ids coalesce while pending; the bounded
	 * backlog evicts its oldest pending id to admit newer work.
	 */
	enqueue(id: string): boolean {
		this.#assertOpen();
		if (!isArtifactId(id)) throw new Error("artifact_search_invalid_id");
		if (this.#pending.has(id)) return false;
		while (this.#pending.size >= ARTIFACT_SEARCH_MAX_PENDING_INDEX) {
			const oldest = this.#pending.keys().next().value;
			if (oldest === undefined) break;
			this.#pending.delete(oldest);
		}
		this.#pending.add(id);
		this.#startPump();
		return true;
	}

	/**
	 * Cancel all pending ids without closing the index. Work enqueued later starts
	 * a new pump. Returns the number of cancelled pending ids.
	 */
	abortPending(): number {
		this.#assertOpen();
		const cancelled = this.#pending.size;
		this.#pending.clear();
		this.#resolveDrainWaiters();
		return cancelled;
	}

	/**
	 * Observe completion of pending asynchronous indexing. This never starts work
	 * or waits for exact lookup/storage paths, and resolves after close/abort.
	 */
	drain(): Promise<void> {
		if (this.#closed || (this.#pending.size === 0 && !this.#pumpRunning)) {
			return Promise.resolve();
		}
		this.#drain ??= Promise.withResolvers<void>();
		return this.#drain.promise;
	}

	/** Count failures without retaining rejected bodies, queries or error messages. */
	get failedAdmissions(): number {
		return this.#failedAdmissions;
	}

	/**
	 * Remove one id from this index only and cancel any pending admission for it.
	 * This does not delete or revoke the artifact itself; exact lookup remains
	 * governed by the source callback.
	 */
	delete(id: string): boolean {
		this.#assertOpen();
		if (!isArtifactId(id)) throw new Error("artifact_search_invalid_id");
		const cancelled = this.#pending.delete(id);
		const removed = this.#removeIndexed(id);
		return removed || cancelled;
	}

	/** Exact committed/authorized lookup for one numeric artifact id. Never runs FTS. */
	lookup(id: string): ArtifactExactCandidate | null {
		this.#assertOpen();
		if (!isArtifactId(id)) throw new Error("artifact_search_invalid_id");
		return this.#readExact(id);
	}

	/**
	 * Numeric ids and `artifact://<id>` addresses (case-insensitive scheme) are
	 * resolved by exact lookup and never enter full-text search. Artifact URLs
	 * with queries, selectors, paths, fragments, or non-numeric ids are rejected as
	 * unsupported instead of falling through to full-text search. Other input is
	 * split into bounded literal tokens and ranked by FTS5 BM25, with ties ordered
	 * by artifact id in SQL.
	 */
	search(query: string, options?: ArtifactSearchOptions): ArtifactSearchResult {
		this.#assertOpen();
		if (typeof query !== "string" || !query.isWellFormed()) {
			throw new Error("artifact_search_invalid_query");
		}
		if (query.length > ARTIFACT_SEARCH_MAX_QUERY_CHARS) {
			throw new Error("artifact_search_query_limit_exceeded");
		}
		const trimmed = query.trim();
		if (trimmed.length === 0) {
			return { kind: "fulltext", candidates: [] };
		}
		if (ARTIFACT_ID_RE.test(trimmed)) {
			if (!isArtifactId(trimmed)) return { kind: "exact", candidate: null };
			return { kind: "exact", candidate: this.#readExact(trimmed) };
		}
		if (ARTIFACT_SCHEME_PREFIX_RE.test(trimmed)) {
			const address = ARTIFACT_ADDRESS_RE.exec(trimmed);
			if (!address) throw new Error("artifact_search_unsupported_query");
			const id = address[1];
			if (!isArtifactId(id)) return { kind: "exact", candidate: null };
			return { kind: "exact", candidate: this.#readExact(id) };
		}
		const tokens = tokenizeQuery(trimmed);
		if (tokens.length === 0) return { kind: "fulltext", candidates: [] };
		const limit = normalizeSearchLimit(options?.limit);
		if (limit === 0) return { kind: "fulltext", candidates: [] };

		const match = literalFtsQuery(tokens);
		const scanLimit = Math.min(limit * 4, ARTIFACT_SEARCH_MAX_SCAN);
		const rows = this.#statements.searchFts.all(match, this.#sessionId, scanLimit) as SearchRow[];
		const candidates: ArtifactSearchCandidate[] = [];
		const staleRowIds: number[] = [];
		for (const row of rows) {
			if (candidates.length >= limit) break;
			const state = this.#revalidate(row);
			if (state === "stale") {
				staleRowIds.push(row.rowid);
				continue;
			}
			if (state === "unavailable") continue;
			const score = -Number(row.bm25Score);
			candidates.push({ id: row.artifactId, score: Number.isFinite(score) ? score : 0 });
		}
		this.#purgeStale(staleRowIds);
		return { kind: "fulltext", candidates };
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#pending.clear();
		this.#resolveDrainWaiters();
		this.#db.close(true);
	}

	#startPump(): void {
		if (this.#pumpRunning || this.#closed || this.#pending.size === 0) return;
		this.#pumpRunning = true;
		void this.#runPump().catch(() => {
			// The pump isolates every item; only an event-loop yield can reject here.
		});
	}

	async #runPump(): Promise<void> {
		try {
			while (!this.#closed && this.#pending.size > 0) {
				await yieldEventLoop();
				if (this.#closed) break;
				let processed = 0;
				while (!this.#closed && processed < ARTIFACT_SEARCH_INDEX_BATCH_SIZE) {
					const oldest = this.#pending.keys().next().value;
					if (oldest === undefined) break;
					this.#pending.delete(oldest);
					processed += 1;
					try {
						this.#indexOne(oldest);
					} catch {
						this.#failedAdmissions++;
					}
				}
			}
		} finally {
			this.#pumpRunning = false;
			if (!this.#closed && this.#pending.size > 0) {
				this.#startPump();
			} else {
				this.#resolveDrainWaiters();
			}
		}
	}

	#resolveDrainWaiters(): void {
		this.#drain?.resolve();
		this.#drain = undefined;
	}

	#readExact(id: string): ArtifactExactCandidate | null {
		try {
			return this.#snapshot(id) ? { id } : null;
		} catch {
			this.#assertOpen();
			return null;
		}
	}

	#revalidate(row: SearchRow): "valid" | "stale" | "unavailable" {
		let record: ArtifactCommittedRecord | null | undefined;
		try {
			record = this.#snapshot(row.artifactId);
		} catch {
			this.#assertOpen();
			return "unavailable";
		}
		if (!record) return "stale";
		if (record.id !== row.artifactId || record.generation !== row.generation || record.digest !== row.digest) {
			return "stale";
		}
		if (Buffer.byteLength(record.body, "utf8") > ARTIFACT_SEARCH_MAX_BODY_BYTES) return "stale";
		if (sha256Text(record.body) !== row.bodyHash) return "stale";
		return "valid";
	}

	#removeIndexed(id: string): boolean {
		const existing = this.#statements.selectDocument.get(this.#sessionId, id) as DocumentRow | null;
		if (!existing) return false;
		this.#db.transaction(() => {
			this.#statements.deleteFtsByRowid.run(existing.seq);
			this.#statements.deleteDocumentBySeq.run(existing.seq);
		})();
		return true;
	}

	#purgeStale(rowIds: readonly number[]): void {
		if (rowIds.length === 0) return;
		this.#db.transaction(() => {
			for (const rowId of rowIds) {
				this.#statements.deleteFtsByRowid.run(rowId);
				this.#statements.deleteDocumentBySeq.run(rowId);
			}
		})();
	}
}
