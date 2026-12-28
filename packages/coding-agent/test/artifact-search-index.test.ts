import { afterEach, describe, expect, it } from "bun:test";
import {
	ARTIFACT_SEARCH_DEFAULT_LIMIT,
	ARTIFACT_SEARCH_MAX_BODY_BYTES,
	ARTIFACT_SEARCH_MAX_DOCUMENTS,
	ARTIFACT_SEARCH_MAX_LIMIT,
	ARTIFACT_SEARCH_MAX_PENDING_INDEX,
	ARTIFACT_SEARCH_MAX_QUERY_CHARS,
	ARTIFACT_SEARCH_MAX_QUERY_TOKENS,
	ARTIFACT_SEARCH_MAX_TOKEN_CHARS,
	type ArtifactCommittedReader,
	type ArtifactCommittedRecord,
	type ArtifactIndexResult,
	ArtifactSearchIndex,
	type ArtifactSearchResult,
} from "../src/session/internal/artifact-search-index";

const indexes: ArtifactSearchIndex[] = [];

afterEach(() => {
	while (indexes.length > 0) indexes.pop()?.close();
});

function createIndex(sessionId: string, readCommitted: ArtifactCommittedReader): ArtifactSearchIndex {
	const index = new ArtifactSearchIndex({ sessionId, readCommitted });
	indexes.push(index);
	return index;
}

function record(id: string, body: string, generation = "g1", digest = "d1"): ArtifactCommittedRecord {
	return { id, generation, digest, body };
}

function fulltextIds(result: ArtifactSearchResult): string[] {
	expect(result.kind).toBe("fulltext");
	if (result.kind !== "fulltext") throw new Error("expected fulltext result");
	return result.candidates.map(candidate => candidate.id);
}

describe("ArtifactSearchIndex", () => {
	it("keeps one approved session scope per instance and returns only id and score candidates", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha secretword"));
		const calls: string[] = [];
		const index = createIndex("session-a", (sessionId, id) => {
			expect(sessionId).toBe("session-a");
			calls.push(id);
			return store.get(id) ?? null;
		});

		expect(index.index("1")).toEqual({ status: "indexed", replaced: false, evictedId: null });
		const result = index.search("alpha");
		expect(result.kind).toBe("fulltext");
		if (result.kind !== "fulltext") throw new Error("expected fulltext result");
		expect(result.candidates).toHaveLength(1);
		expect(result.candidates[0].id).toBe("1");
		expect(result.candidates[0].score).toBeGreaterThan(0);
		expect(Object.keys(result.candidates[0]).sort()).toEqual(["id", "score"]);
		expect(JSON.stringify(result)).not.toContain("secretword");
		expect(calls).toContain("1");

		const otherCalls: Array<[string, string]> = [];
		const other = createIndex("session-b", (sessionId, id) => {
			otherCalls.push([sessionId, id]);
			return null;
		});
		expect(other.search("alpha")).toEqual({ kind: "fulltext", candidates: [] });
		expect(other.lookup("1")).toBeNull();
		expect(otherCalls.every(([sessionId]) => sessionId === "session-b")).toBe(true);
	});

	it("rechecks committed identity and current authority before returning candidates", () => {
		const store = new Map<string, ArtifactCommittedRecord | null>();
		store.set("1", record("1", "alpha secret", "g1", "d1"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			return store.get(id) ?? null;
		});

		expect(index.index("1").status).toBe("indexed");
		expect(index.lookup("1")).toEqual({ id: "1" });
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);

		// Revocation removes the candidate from both lookup and search even though the row is indexed.
		store.set("1", null);
		calls.length = 0;
		expect(index.lookup("1")).toBeNull();
		expect(index.search("alpha")).toEqual({ kind: "fulltext", candidates: [] });
		expect(calls).toContain("1");

		// The stale row was purged, so restoring the same version does not resurrect old bytes.
		store.set("1", record("1", "alpha secret", "g1", "d1"));
		expect(fulltextIds(index.search("alpha"))).toEqual([]);
		expect(index.index("1").status).toBe("indexed");
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);

		// A newly committed version replaces the old indexed document.
		store.set("1", record("1", "beta new", "g2", "d2"));
		expect(index.index("1")).toEqual({ status: "indexed", replaced: true, evictedId: null });
		expect(fulltextIds(index.search("alpha"))).toEqual([]);
		expect(fulltextIds(index.search("beta"))).toEqual(["1"]);

		// Even if the source changes only the body, the stored body hash catches the replacement.
		store.set("1", record("1", "gamma new", "g2", "d2"));
		expect(fulltextIds(index.search("beta"))).toEqual([]);
		expect(fulltextIds(index.search("gamma"))).toEqual([]);
		expect(index.lookup("1")).toEqual({ id: "1" });
	});

	it("rejects replaced generation or digest even when body bytes are unchanged", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("5", record("5", "omega", "g1", "d1"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		expect(index.index("5").status).toBe("indexed");

		store.set("5", record("5", "omega", "g1", "d2"));
		expect(fulltextIds(index.search("omega"))).toEqual([]);
		expect(index.index("5")).toEqual({ status: "indexed", replaced: false, evictedId: null });

		store.set("5", record("5", "omega", "g2", "d2"));
		expect(fulltextIds(index.search("omega"))).toEqual([]);
	});

	it("does not index uncommitted artifacts and removes stale entries", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);

		expect(index.index("5")).toEqual({ status: "not_committed" });
		store.set("5", record("5", "unique needle"));
		expect(index.index("5").status).toBe("indexed");
		expect(fulltextIds(index.search("needle"))).toEqual(["5"]);

		store.delete("5");
		expect(index.index("5")).toEqual({ status: "not_committed" });
		expect(fulltextIds(index.search("needle"))).toEqual([]);
	});

	it("bounds body size and removes stale bytes when a committed body becomes too large", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "needle"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		expect(index.index("1").status).toBe("indexed");
		expect(fulltextIds(index.search("needle"))).toEqual(["1"]);

		const oversized = "a".repeat(ARTIFACT_SEARCH_MAX_BODY_BYTES + 1);
		store.set("1", record("1", oversized));
		expect(index.index("1")).toEqual({ status: "too_large", bytes: oversized.length });
		expect(fulltextIds(index.search("needle"))).toEqual([]);
		expect(index.lookup("1")).toEqual({ id: "1" });
	});

	it("bounds indexed quantity by evicting the oldest entry", () => {
		const index = createIndex("session-a", (_sessionId, id) => record(id, `word${id}`));
		let last: ArtifactIndexResult | undefined;
		for (let id = 1; id <= ARTIFACT_SEARCH_MAX_DOCUMENTS + 1; id++) {
			last = index.index(String(id));
		}
		expect(last).toEqual({ status: "indexed", replaced: false, evictedId: "1" });
		expect(fulltextIds(index.search("word1"))).toEqual([]);
		expect(fulltextIds(index.search(`word${ARTIFACT_SEARCH_MAX_DOCUMENTS + 1}`))).toEqual([
			String(ARTIFACT_SEARCH_MAX_DOCUMENTS + 1),
		]);
	});

	it("builds safe literal token queries and enforces bounded query inputs", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "run git commit --amend"));
		store.set("2", record("2", "alpha beta"));
		store.set("3", record("3", "alpaca beta"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		for (const id of ["1", "2", "3"]) expect(index.index(id).status).toBe("indexed");

		expect(fulltextIds(index.search("git-commit"))).toEqual(["1"]);
		expect(fulltextIds(index.search("alpha OR beta"))).toEqual([]);
		expect(fulltextIds(index.search("alp*"))).toEqual([]);
		expect(fulltextIds(index.search('"alpha" OR NEAR('))).toEqual([]);
		expect(fulltextIds(index.search("alpha beta"))).toEqual(["2"]);
		expect(fulltextIds(index.search("---"))).toEqual([]);
		expect(fulltextIds(index.search("alpha", { limit: 0 }))).toEqual([]);
		expect(fulltextIds(index.search("alpha", { limit: -1 }))).toEqual([]);

		expect(() => index.search("a".repeat(ARTIFACT_SEARCH_MAX_QUERY_CHARS + 1))).toThrow(
			"artifact_search_query_limit_exceeded",
		);
		const tooManyTokens = Array.from(
			{ length: ARTIFACT_SEARCH_MAX_QUERY_TOKENS + 1 },
			(_, position) => `t${position}`,
		).join(" ");
		expect(() => index.search(tooManyTokens)).toThrow("artifact_search_query_limit_exceeded");
		expect(() => index.search("a".repeat(ARTIFACT_SEARCH_MAX_TOKEN_CHARS + 1))).toThrow(
			"artifact_search_query_limit_exceeded",
		);
	});

	it("clamps search result limits to the hard maximum", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		for (let id = 1; id <= ARTIFACT_SEARCH_MAX_LIMIT + 10; id++) {
			store.set(String(id), record(String(id), "common token"));
		}
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		for (const id of store.keys()) expect(index.index(id).status).toBe("indexed");

		const defaultResult = index.search("common");
		expect(fulltextIds(defaultResult)).toHaveLength(ARTIFACT_SEARCH_DEFAULT_LIMIT);
		const clamped = index.search("common", { limit: 1000 });
		expect(fulltextIds(clamped)).toHaveLength(ARTIFACT_SEARCH_MAX_LIMIT);
	});

	it("routes numeric ids and canonical artifact addresses to exact lookup without fulltext search", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("42", record("42", "unrelated text"));
		store.set("7", record("7", "42 artifact 42"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			return store.get(id) ?? null;
		});
		expect(index.index("42").status).toBe("indexed");
		expect(index.index("7").status).toBe("indexed");

		calls.length = 0;
		expect(index.search("42")).toEqual({ kind: "exact", candidate: { id: "42" } });
		expect(calls).toEqual(["42"]);

		// Revoking the exact id must not fall back to full-text search, even though id 7 contains "42".
		store.delete("42");
		calls.length = 0;
		expect(index.search("42")).toEqual({ kind: "exact", candidate: null });
		expect(calls).toEqual(["42"]);

		store.set("42", record("42", "unrelated text"));
		calls.length = 0;
		expect(index.search("artifact://42")).toEqual({ kind: "exact", candidate: { id: "42" } });
		expect(calls).toEqual(["42"]);
		calls.length = 0;
		expect(index.search("ARTIFACT://42")).toEqual({ kind: "exact", candidate: { id: "42" } });
		expect(calls).toEqual(["42"]);
		calls.length = 0;
		expect(index.search("Artifact://42")).toEqual({ kind: "exact", candidate: { id: "42" } });
		expect(calls).toEqual(["42"]);
		expect(index.lookup("42")).toEqual({ id: "42" });

		// Exact lookup is governed by the source callback, not by indexed rows.
		store.set("99", record("99", "never indexed"));
		calls.length = 0;
		expect(index.search("artifact://99")).toEqual({ kind: "exact", candidate: { id: "99" } });
		expect(calls).toEqual(["99"]);
	});

	it("rejects unsupported artifact URL shapes instead of sending them to fulltext", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("7", record("7", "artifact 42 abc range selector"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			return store.get(id) ?? null;
		});
		expect(index.index("7").status).toBe("indexed");

		for (const query of [
			"artifact://abc",
			"artifact://",
			"artifact://42?range=0-1",
			"ARTIFACT://42?range=0-1",
			"artifact://42:1-10",
			"artifact://42:raw",
			"artifact://42#frag",
			"artifact://42/extra",
			"artifact:42",
		]) {
			calls.length = 0;
			expect(() => index.search(query)).toThrow("artifact_search_unsupported_query");
			expect(calls).toEqual([]);
		}
	});

	it("orders fulltext candidates by FTS5 BM25 relevance and id tie-break", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "needle needle filler filler"));
		store.set("2", record("2", "needle filler filler filler"));
		store.set("3", record("3", "tie"));
		store.set("10", record("10", "tie"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		for (const id of store.keys()) expect(index.index(id).status).toBe("indexed");

		const ranked = index.search("needle");
		expect(ranked.kind).toBe("fulltext");
		if (ranked.kind !== "fulltext") throw new Error("expected fulltext result");
		expect(ranked.candidates.map(candidate => candidate.id)).toEqual(["1", "2"]);
		expect(ranked.candidates[0].score).toBeGreaterThan(ranked.candidates[1].score);
		expect(fulltextIds(index.search("tie"))).toEqual(["10", "3"]);
	});

	it("admits indexing asynchronously without synchronous reads or database writes", async () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha"));
		store.set("2", record("2", "beta"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			return store.get(id) ?? null;
		});

		expect(index.enqueue("1")).toBe(true);
		expect(index.enqueue("1")).toBe(false);
		expect(index.enqueue("2")).toBe(true);
		expect(calls).toEqual([]);
		expect(index.search("alpha")).toEqual({ kind: "fulltext", candidates: [] });
		expect(calls).toEqual([]);

		await index.drain();
		expect(calls).toEqual(["1", "2"]);
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);
		expect(fulltextIds(index.search("beta"))).toEqual(["2"]);
	});

	it("revalidates committed bytes when asynchronous admission is processed", async () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha", "g1", "d1"));
		store.set("2", record("2", "gamma", "g1", "d1"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);

		index.enqueue("1");
		store.set("1", record("1", "beta", "g2", "d2"));
		index.enqueue("2");
		store.delete("2");
		await index.drain();

		expect(fulltextIds(index.search("alpha"))).toEqual([]);
		expect(fulltextIds(index.search("beta"))).toEqual(["1"]);
		expect(fulltextIds(index.search("gamma"))).toEqual([]);
	});

	it("bounds the pending backlog by evicting the oldest pending id", async () => {
		const admitted: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			admitted.push(id);
			return record(id, `word${id}`);
		});
		const total = ARTIFACT_SEARCH_MAX_PENDING_INDEX + 5;
		for (let id = 1; id <= total; id++) expect(index.enqueue(String(id))).toBe(true);
		await index.drain();

		expect(admitted).toHaveLength(ARTIFACT_SEARCH_MAX_PENDING_INDEX);
		expect(admitted[0]).toBe(String(total - ARTIFACT_SEARCH_MAX_PENDING_INDEX + 1));
		expect(admitted.at(-1)).toBe(String(total));
	});

	it("cancels pending admissions on delete, abortPending, and close", async () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha"));
		store.set("2", record("2", "beta"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			return store.get(id) ?? null;
		});

		index.enqueue("1");
		expect(index.delete("1")).toBe(true);
		expect(index.delete("1")).toBe(false);
		index.enqueue("1");
		index.enqueue("2");
		expect(index.abortPending()).toBe(2);
		await index.drain();
		expect(calls).toEqual([]);
		expect(fulltextIds(index.search("alpha"))).toEqual([]);

		index.enqueue("2");
		await index.drain();
		expect(calls).toEqual(["2"]);

		index.enqueue("1");
		index.close();
		await index.drain();
		await Bun.sleep(0);
		expect(calls).toEqual(["2"]);
	});

	it("isolates per-item indexing failures from later work and storage", async () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha"));
		store.set("2", record("2", "beta"));
		store.set("3", record("3", "gamma"));
		const calls: string[] = [];
		const index = createIndex("session-a", (_sessionId, id) => {
			calls.push(id);
			if (id === "9") throw new Error("authority unavailable");
			if (id === "8") return { id: "7", generation: "g1", digest: "d1", body: "invalid" };
			return store.get(id) ?? null;
		});

		for (const id of ["9", "1", "8", "2"]) index.enqueue(id);
		await index.drain();
		expect(calls).toEqual(["9", "1", "8", "2"]);
		expect(index.failedAdmissions).toBe(2);
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);
		expect(fulltextIds(index.search("beta"))).toEqual(["2"]);

		index.enqueue("3");
		await index.drain();
		expect(fulltextIds(index.search("gamma"))).toEqual(["3"]);
	});

	it("revalidates past a revoked top candidate to fill the requested limit", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		for (const id of ["1", "2", "3"]) store.set(id, record(id, "alpha"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		for (const id of ["1", "2", "3"]) expect(index.index(id).status).toBe("indexed");

		store.delete("1");
		expect(fulltextIds(index.search("alpha", { limit: 1 }))).toEqual(["2"]);
		expect(fulltextIds(index.search("alpha", { limit: 1 }))).toEqual(["2"]);
	});

	it("fails closed when the source callback throws during revalidation", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha"));
		let failing = false;
		const index = createIndex("session-a", (_sessionId, id) => {
			if (failing) throw new Error("authority unavailable");
			return store.get(id) ?? null;
		});
		expect(index.index("1").status).toBe("indexed");
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);

		failing = true;
		expect(index.search("alpha")).toEqual({ kind: "fulltext", candidates: [] });
		expect(index.lookup("1")).toBeNull();

		failing = false;
		expect(fulltextIds(index.search("alpha"))).toEqual(["1"]);
	});

	it("deletes index entries only and fails closed after close", () => {
		const store = new Map<string, ArtifactCommittedRecord>();
		store.set("1", record("1", "alpha"));
		const index = createIndex("session-a", (_sessionId, id) => store.get(id) ?? null);
		expect(index.index("1").status).toBe("indexed");

		expect(index.delete("1")).toBe(true);
		expect(index.delete("1")).toBe(false);
		expect(fulltextIds(index.search("alpha"))).toEqual([]);
		expect(index.lookup("1")).toEqual({ id: "1" });

		expect(index.index("1")).toEqual({ status: "indexed", replaced: false, evictedId: null });
		index.close();
		index.close();
		expect(() => index.search("alpha")).toThrow("artifact_search_index_closed");
		expect(() => index.index("1")).toThrow("artifact_search_index_closed");
		expect(() => index.delete("1")).toThrow("artifact_search_index_closed");
		expect(() => index.lookup("1")).toThrow("artifact_search_index_closed");
	});

	it("uses unicode61 case folding for both original and decomposed query text", () => {
		const index = createIndex("session-a", (_session, id) => record(id, "İstanbul café"));
		index.index("1");
		for (const query of ["İstanbul", "café"]) expect(fulltextIds(index.search(query))).toEqual(["1"]);
	});

	it("rejects nested mutations during revalidation and releases the guard afterwards", () => {
		let nested = false;
		const errors: string[] = [];
		const index = createIndex("session-a", (_session, id) => {
			if (nested && id === "2") {
				for (const mutate of [() => index.index("1"), () => index.delete("1")]) {
					try {
						mutate();
					} catch (error) {
						errors.push(String(error));
					}
				}
			}
			return record(id, nested && id === "1" ? "beta" : "alpha");
		});
		index.index("1");
		index.index("2");
		nested = true;
		expect(fulltextIds(index.search("alpha"))).toEqual(["2"]);
		expect(errors).toEqual(["Error: artifact_search_reader_reentry", "Error: artifact_search_reader_reentry"]);
		index.index("1");
		expect(fulltextIds(index.search("beta"))).toEqual(["1"]);
	});

	it("does not deliver exact or ranked results if the reader closes its scope", () => {
		for (const query of ["1", "alpha"]) {
			let close = false;
			const ids: string[] = [];
			const index = createIndex("session-a", (_session, id) => {
				if (close) {
					ids.push(id);
					index.close();
				}
				return record(id, "alpha");
			});
			index.index("1");
			index.index("2");
			close = true;
			expect(() => index.search(query)).toThrow("artifact_search_index_closed");
			expect(ids).toEqual(["1"]);
		}
	});

	it("evicts mismatched identities instead of repeatedly exhausting a bounded scan", () => {
		let mismatch = false;
		const index = createIndex("session-a", (_session, id) => record(mismatch && id !== "5" ? "9" : id, "alpha"));
		for (const id of ["1", "2", "3", "4", "5"]) index.index(id);
		mismatch = true;
		expect(fulltextIds(index.search("alpha", { limit: 1 }))).toEqual([]);
		expect(fulltextIds(index.search("alpha", { limit: 1 }))).toEqual(["5"]);
		mismatch = false;
		expect(fulltextIds(index.search("alpha"))).toEqual(["5"]);
	});

	it("isolates a throwing body getter without evicting the committed row", () => {
		let unavailable = false;
		const index = createIndex("session-a", (_session, id) => ({
			...record(id, "alpha"),
			get body() {
				if (unavailable && id === "1") throw new Error("temporarily offline");
				return "alpha";
			},
		}));
		index.index("1");
		index.index("2");
		unavailable = true;
		expect(index.lookup("1")).toBeNull();
		expect(fulltextIds(index.search("alpha"))).toEqual(["2"]);
		unavailable = false;
		expect(fulltextIds(index.search("alpha"))).toEqual(["1", "2"]);
	});

	it("rejects invalid construction options and ids", () => {
		expect(() => new ArtifactSearchIndex({ sessionId: "", readCommitted: () => null })).toThrow(
			"artifact_search_invalid_session",
		);
		expect(
			() =>
				new ArtifactSearchIndex({
					sessionId: "session-a",
					readCommitted: null as unknown as ArtifactCommittedReader,
				}),
		).toThrow("artifact_search_invalid_source");

		const index = createIndex("session-a", () => null);
		expect(() => index.index("artifact://1")).toThrow("artifact_search_invalid_id");
		expect(() => index.lookup("")).toThrow("artifact_search_invalid_id");
		expect(() => index.delete("abc")).toThrow("artifact_search_invalid_id");
		expect(() => index.search(" alpha\uD800 ")).toThrow("artifact_search_invalid_query");
	});
});
