import { sanitizeDisplayLine } from "@gajae-code/utils";
import { createLinePreservingSecretRedactor, type SecretEntry } from "../../secrets";
import { truncateHeadBytes, truncateTailBytes } from "../streaming-output";
import {
	ARTIFACT_SEARCH_MAX_BODY_BYTES,
	type ArtifactCommittedReader,
	type ArtifactCommittedRecord,
	ArtifactSearchIndex,
	type ArtifactSearchOptions,
} from "./artifact-search-index";

interface ApprovedArtifactSearchOptions {
	readonly sessionId: string;
	/** Read only separately search-approved, final publications. Never pass transcript text. */
	readonly readApproved: ArtifactCommittedReader;
	/** Monotonic lease for this session, approval set and masking policy. */
	readonly isCurrent: () => boolean;
	readonly secretEntries: readonly SecretEntry[];
}

interface ApprovedArtifactHit {
	readonly id: string;
	/** Still untrusted text. Only the delivery layer can apply its output boundary. */
	readonly snippet: string;
}

const SNIPPET_BYTES = 512;

function normalizeApprovedSearchLines(text: string): string {
	return text
		.replace(/\r\n?|\u2028|\u2029/gu, "\n")
		.split("\n")
		.map(line => sanitizeDisplayLine(line))
		.join("\n");
}

function redactBoundedSnippet(redact: (text: string) => string, snippet: string): string | undefined {
	let candidate = snippet;
	for (let attempt = 0; attempt < 8; attempt++) {
		const redacted = redact(candidate);
		const bytes = Buffer.byteLength(redacted);
		if (bytes <= SNIPPET_BYTES) return redacted;
		const overflow = bytes - SNIPPET_BYTES;
		const nextBytes = Math.max(0, Buffer.byteLength(candidate) - overflow - 1);
		candidate = truncateHeadBytes(candidate, nextBytes).text;
	}
	return undefined;
}

function excerpt(body: string, anchor: RegExp | undefined, literal: RegExp | undefined): string {
	// unicode61 can split where JavaScript sees a combining mark. Prefer a
	// whole word, then a literal on the same masked snapshot, never a reread.
	const position = anchor?.exec(body)?.index ?? literal?.exec(body)?.index ?? 0;
	if (!position) return truncateHeadBytes(body, SNIPPET_BYTES).text;
	const before = truncateTailBytes(body.slice(0, position), SNIPPET_BYTES / 4);
	return before.text + truncateHeadBytes(body.slice(position), SNIPPET_BYTES - before.bytes).text;
}

/**
 * One private, opt-in search scope. The owner must close it on revocation and
 * check its lease again after any async delivery boundary. This is not an
 * authorization source or proof of search completeness. Run beside the reader,
 * not on a foreground tool path that would block on synchronous file I/O.
 */
export class ApprovedArtifactSearch {
	readonly #index: ArtifactSearchIndex;
	readonly #isCurrent: () => boolean;
	readonly #readApproved: ArtifactCommittedReader;
	#redact: ((text: string) => string) | undefined;
	#collect?: (id: string, body: string) => void;
	#checking = false;
	#closed = false;

	constructor(options: ApprovedArtifactSearchOptions) {
		this.#isCurrent = options.isCurrent;
		this.#readApproved = options.readApproved;
		const policy = options.secretEntries;
		if (!Array.isArray(policy) || policy.length > 256) throw new Error("artifact_search_invalid_source");
		const entries: SecretEntry[] = [];
		let total = 0;
		for (const entry of policy) {
			if (
				entry === null ||
				typeof entry !== "object" ||
				(entry.type !== "plain" && entry.type !== "regex") ||
				typeof entry.content !== "string" ||
				entry.content.length > 16384 ||
				!entry.content.isWellFormed() ||
				(entry.flags !== undefined &&
					(typeof entry.flags !== "string" || entry.flags.length > 16 || !entry.flags.isWellFormed()))
			)
				throw new Error("artifact_search_invalid_source");
			total += entry.content.length;
			if (total > 16384) throw new Error("artifact_search_invalid_source");
			entries.push(
				entry.flags === undefined
					? { type: entry.type, content: entry.content }
					: { type: entry.type, content: entry.content, flags: entry.flags },
			);
		}
		if (typeof this.#isCurrent !== "function" || typeof this.#readApproved !== "function")
			throw new Error("artifact_search_invalid_source");
		const redactor = createLinePreservingSecretRedactor(entries);
		this.#redact = (text: string) => redactor.redact(text);
		this.#index = new ArtifactSearchIndex({
			sessionId: options.sessionId,
			readCommitted: (sessionId, id) => this.#snapshot(sessionId, id),
		});
	}

	#redactText(text: string): string {
		if (!this.#redact) throw new Error("artifact_search_scope_closed");
		return this.#redact(text);
	}

	#assertCurrent(): void {
		if (this.#closed) throw new Error("artifact_search_scope_closed");
		if (this.#checking) throw new Error("artifact_search_reader_reentry");
		this.#checking = true;
		try {
			if (this.#isCurrent() !== true || this.#closed) throw new Error("artifact_search_scope_revoked");
		} catch (error) {
			this.close();
			throw error;
		} finally {
			this.#checking = false;
		}
	}

	#snapshot(sessionId: string, id: string): ArtifactCommittedRecord | null {
		this.#assertCurrent();
		let snapshot: ArtifactCommittedRecord;
		try {
			const raw = this.#readApproved(sessionId, id);
			if (!raw) return null;
			const { id: observed, generation, digest, body } = raw;
			snapshot = { id: observed, generation, digest, body };
		} finally {
			// Even a reader that returned null or threw can have revoked this scope.
			this.#assertCurrent();
		}
		const { id: observed, generation, digest, body } = snapshot;
		if (
			observed !== id ||
			typeof body !== "string" ||
			body.length > ARTIFACT_SEARCH_MAX_BODY_BYTES ||
			!body.isWellFormed() ||
			Buffer.byteLength(body) > ARTIFACT_SEARCH_MAX_BODY_BYTES
		)
			return null;
		// Mask before both tokenization and slicing. A query hit alone could
		// otherwise disclose a secret even if the displayed text were clean.
		// Redact raw text, then a line-preserving sanitized form so multiline and
		// line-anchored patterns still match, then the delivery-normalized form so
		// display-flattened secrets are masked before an excerpt boundary can cut
		// them. The final excerpt is redacted again with the same policy.
		const rawMasked = this.#redactText(body);
		const lineMasked = this.#redactText(normalizeApprovedSearchLines(rawMasked));
		const normalized = sanitizeDisplayLine(lineMasked.replace(/[\t\u2028\u2029]+/gu, " "));
		const masked = this.#redactText(normalized);
		if (Buffer.byteLength(masked) > ARTIFACT_SEARCH_MAX_BODY_BYTES) return null;
		this.#collect?.(id, masked);
		return { id, generation, digest, body: masked };
	}

	enqueue(id: string): boolean {
		this.#assertCurrent();
		return this.#index.enqueue(id);
	}

	drain(): Promise<void> {
		return this.#index.drain();
	}

	search(
		query: string,
		options?: ArtifactSearchOptions,
	): { kind: "exact" | "fulltext"; hits: readonly ApprovedArtifactHit[] } {
		if (this.#collect) throw new Error("artifact_search_reader_reentry");
		this.#assertCurrent();
		const excerpts = new Map<string, string>();
		// The index validates the query before invoking the reader. Anchor only
		// on literal word characters; exact IDs show the head, not an ID match.
		let anchor: RegExp | undefined;
		let literal: RegExp | undefined;
		let initialized = false;
		this.#collect = (id, body) => {
			if (!initialized) {
				initialized = true;
				const text = query.trim();
				const token = /^(?:artifact:\/\/)?\d+$/i.test(text)
					? undefined
					: text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/u)?.[0];
				if (token) {
					anchor = new RegExp(String.raw`(?<![\p{L}\p{N}\p{M}])${token}(?![\p{L}\p{N}\p{M}])`, "iu");
					literal = new RegExp(token, "iu");
				}
			}
			excerpts.set(id, excerpt(body, anchor, literal));
		};
		try {
			const result = this.#index.search(query, options);
			const candidates = result.kind === "fulltext" ? result.candidates : result.candidate ? [result.candidate] : [];
			// Only the index can admit an observed row. Never reopen by ID: that
			// could quote a different generation than the one that earned the hit.
			const hits = candidates.flatMap(({ id }) => {
				const snippet = excerpts.get(id);
				if (snippet === undefined) throw new Error("artifact_search_snapshot_missing");
				// Slicing can create a new boundary match. Shrink before the last
				// redaction rather than truncating a redacted string and creating a
				// fresh boundary.
				const redacted = redactBoundedSnippet(text => this.#redactText(text), snippet);
				return redacted === undefined ? [] : [{ id, snippet: redacted }];
			});
			this.#assertCurrent();
			return { kind: result.kind, hits };
		} finally {
			this.#collect = undefined;
		}
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#redact = undefined;
		this.#index.close();
	}
}
