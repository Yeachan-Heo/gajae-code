import { afterEach, describe, expect, it } from "bun:test";
import type { SecretEntry } from "../src/secrets";
import { ApprovedArtifactSearch } from "../src/session/internal/approved-artifact-search";
import type { ArtifactCommittedReader, ArtifactCommittedRecord } from "../src/session/internal/artifact-search-index";

const scopes: ApprovedArtifactSearch[] = [];

afterEach(() => {
	while (scopes.length > 0) scopes.pop()?.close();
});

function plainSecrets(...secrets: string[]): SecretEntry[] {
	return secrets.map(content => ({ type: "plain" as const, content }));
}

function createScope(
	sessionId: string,
	readApproved: ArtifactCommittedReader,
	isCurrent: () => boolean = () => true,
	secretEntries: readonly SecretEntry[] = [],
): ApprovedArtifactSearch {
	const scope = new ApprovedArtifactSearch({ sessionId, readApproved, isCurrent, secretEntries });
	scopes.push(scope);
	return scope;
}

function record(id: string, body: string, generation = "g1", digest = "d1"): ArtifactCommittedRecord {
	return { id, generation, digest, body };
}

async function admit(scope: ApprovedArtifactSearch, ...ids: string[]): Promise<void> {
	for (const id of ids) scope.enqueue(id);
	await scope.drain();
}

describe("ApprovedArtifactSearch", () => {
	it("rechecks the current lease for every search and enqueue", async () => {
		const store = new Map([["1", record("1", "alpha")]]);
		let current = true;
		let checks = 0;
		const reads: string[] = [];
		const scope = createScope(
			"session-a",
			(_sessionId, id) => {
				reads.push(id);
				return store.get(id) ?? null;
			},
			() => {
				checks += 1;
				return current;
			},
		);
		await admit(scope, "1");
		const afterDrain = checks;
		expect(afterDrain).toBeGreaterThan(0);
		expect(scope.search("alpha").hits).toHaveLength(1);
		expect(checks).toBeGreaterThan(afterDrain);

		current = false;
		const readsBeforeRevocation = reads.length;
		expect(() => scope.search("alpha")).toThrow("artifact_search_scope_revoked");
		expect(() => scope.enqueue("1")).toThrow("artifact_search_scope_closed");
		expect(reads).toHaveLength(readsBeforeRevocation);
	});

	it("detects first revocation at enqueue and cancels pending admissions before reading", async () => {
		const reads: string[] = [];
		let current = true;
		const scope = createScope(
			"session-a",
			(_, id) => {
				reads.push(id);
				return record(id, "alpha");
			},
			() => current,
		);
		scope.enqueue("1");
		current = false;
		expect(() => scope.enqueue("2")).toThrow("artifact_search_scope_revoked");
		await scope.drain();
		expect(reads).toEqual([]);
	});

	it("resolves numeric ids and artifact URLs by exact lookup without indexing", () => {
		const store = new Map([
			["7", record("7", "exact body")],
			["8", record("8", "other")],
		]);
		const scope = createScope("session-a", (_sessionId, id) => store.get(id) ?? null);
		expect(scope.search("7")).toEqual({ kind: "exact", hits: [{ id: "7", snippet: "exact body" }] });
		expect(scope.search("artifact://7")).toEqual({ kind: "exact", hits: [{ id: "7", snippet: "exact body" }] });
		expect(scope.search("9")).toEqual({ kind: "exact", hits: [] });
		expect(scope.search("alpha")).toEqual({ kind: "fulltext", hits: [] });
	});

	it("uses the revalidated read for the snippet without reading the same id twice", async () => {
		const store = new Map([["1", record("1", "alpha original")]]);
		const reads: string[] = [];
		const scope = createScope("session-a", (_sessionId, id) => {
			reads.push(id);
			return store.get(id) ?? null;
		});
		await admit(scope, "1");
		reads.length = 0;
		expect(scope.search("alpha")).toEqual({ kind: "fulltext", hits: [{ id: "1", snippet: "alpha original" }] });
		expect(reads).toEqual(["1"]);
	});

	it("bounds snippets to 512 UTF-8 bytes and anchors long body matches in context", async () => {
		const longBody = `${"l".repeat(2000)} needle ${"r".repeat(2000)}`;
		const multibyteBody = "가".repeat(1000);
		const store = new Map([
			["1", record("1", longBody)],
			["2", record("2", multibyteBody)],
		]);
		const scope = createScope("session-a", (_sessionId, id) => store.get(id) ?? null);
		await admit(scope, "1", "2");

		const hit = scope.search("needle").hits[0];
		expect(hit.id).toBe("1");
		expect(hit.snippet).toContain("needle");
		expect(hit.snippet.indexOf("needle")).toBeGreaterThan(100);
		expect(Buffer.byteLength(hit.snippet, "utf8")).toBeLessThanOrEqual(512);
		expect(hit.snippet.length).toBeLessThan(longBody.length);

		const exact = scope.search("2").hits[0];
		expect(exact.id).toBe("2");
		expect(multibyteBody.startsWith(exact.snippet)).toBe(true);
		expect(exact.snippet.length).toBeGreaterThan(0);
		expect(Buffer.byteLength(exact.snippet, "utf8")).toBeLessThanOrEqual(512);
	});

	it("keeps a late unicode61 match following a variation selector in the snippet", async () => {
		const body = `${"prefix ".repeat(200)}${String.fromCodePoint(0xfe0f)}needle`;
		const scope = createScope("session-a", (_, id) => record(id, body));
		await admit(scope, "1");
		expect(scope.search("needle").hits[0]?.snippet).toContain("needle");
	});

	it("excludes bodies larger than 256 KiB from full-text and exact results", async () => {
		const store = new Map([["1", record("1", `needle ${"x".repeat(256 * 1024)}`)]]);
		const scope = createScope("session-a", (_sessionId, id) => store.get(id) ?? null);
		await admit(scope, "1");
		expect(scope.search("needle")).toEqual({ kind: "fulltext", hits: [] });
		expect(scope.search("1")).toEqual({ kind: "exact", hits: [] });
	});

	it("keeps plain secrets out of indexing and excerpts and merges overlapping matches", async () => {
		const store = new Map([["1", record("1", "alpha hunter2 secretword omega")]]);
		const scope = createScope(
			"session-a",
			(_sessionId, id) => store.get(id) ?? null,
			() => true,
			plainSecrets("hunter2", "secret", "secretword"),
		);
		await admit(scope, "1");
		for (const secret of ["hunter2", "secret", "secretword"]) {
			expect(scope.search(secret)).toEqual({ kind: "fulltext", hits: [] });
		}
		const hit = scope.search("alpha").hits[0];
		expect(hit.snippet).toBe("alpha [REDACTED] [REDACTED] omega");
		expect(hit.snippet).not.toContain("secret");
	});

	it("snapshots policy and masks across the exact preview boundary before cutting", async () => {
		const secrets = plainSecrets("confidentialphrase");
		const scope = createScope(
			"session-a",
			(_, id) => record(id, `${`a`.repeat(501)} confidentialphrase after`),
			() => true,
			secrets,
		);
		secrets.length = 0;
		await admit(scope, "7");
		expect(scope.search("confidentialphrase").hits).toEqual([]);
		expect(scope.search("artifact://7").hits[0]?.snippet).toBe(`${"a".repeat(501)} [REDACTED]`);
	});

	it("redacts configured regex and multiline secrets before indexing and slicing", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "TOKEN-[0-9]{4}" },
			{ type: "regex", content: "BEGIN-SECRET[\\s\\S]*?END-SECRET" },
		];
		const store = new Map([
			["1", record("1", `${`x`.repeat(18)}TOKEN-5678${`x`.repeat(122)} needle boundary`)],
			["2", record("2", "alpha BEGIN-SECRET\nTOKEN-9999 hidden-line\nEND-SECRET needle omega")],
		]);
		const scope = createScope(
			"session-a",
			(_, id) => store.get(id) ?? null,
			() => true,
			entries,
		);
		await admit(scope, "1", "2");
		for (const secret of ["TOKEN-5678", "TOKEN-9999", "BEGIN-SECRET", "hidden-line", "END-SECRET"])
			expect(scope.search(secret)).toEqual({ kind: "fulltext", hits: [] });
		const hits = scope.search("needle").hits;
		expect(hits.map(hit => hit.id).sort()).toEqual(["1", "2"]);
		for (const hit of hits) {
			expect(hit.snippet).toContain("needle");
			expect(hit.snippet).not.toMatch(/TOKEN-|5678|9999|BEGIN-SECRET|END-SECRET|hidden-line/);
		}
		expect(hits.find(hit => hit.id === "2")?.snippet).toContain("[REDACTED]");
		expect(scope.search("2").hits[0]?.snippet).not.toMatch(/BEGIN-SECRET|END-SECRET|hidden-line/);
	});

	it("masks sanitize-joined secrets before an excerpt boundary can cut them", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "TOKEN-[0-9]{4}" },
			{ type: "plain", content: "secretpassword123" },
		];
		const store = new Map([
			["3", record("3", `TOK\u001b[31mEN-5678${`y`.repeat(120)} needle`)],
			["4", record("4", `sec\u0007retpassword123${`x`.repeat(120)} needle`)],
		]);
		const scope = createScope(
			"session-a",
			(_, id) => store.get(id) ?? null,
			() => true,
			entries,
		);
		await admit(scope, "3", "4");
		for (const secret of ["EN-5678", "5678", "secretpassword123", "word123"])
			expect(scope.search(secret).hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits.map(hit => hit.id).sort()).toEqual(["3", "4"]);
		for (const hit of hits) {
			expect(hit.snippet).toContain("needle");
			expect(hit.snippet).not.toMatch(/5678|word123|TOKEN-|secretpassword123/);
		}
	});

	it("masks multiline plain secrets across CRLF and display-flattened forms", async () => {
		const entries = plainSecrets("BEGIN-SECRET\nhidden\nEND-SECRET");
		const store = new Map([
			["5", record("5", "before BEGIN-SECRET\r\nhidden\r\nEND-SECRET needle")],
			["6", record("6", "before BEGIN-SECRET hidden END-SECRET needle")],
		]);
		const scope = createScope(
			"session-a",
			(_, id) => store.get(id) ?? null,
			() => true,
			entries,
		);
		await admit(scope, "5", "6");
		expect(scope.search("hidden").hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits.map(hit => hit.id).sort()).toEqual(["5", "6"]);
		for (const hit of hits) {
			expect(hit.snippet).toContain("needle");
			expect(hit.snippet).not.toMatch(/BEGIN-SECRET|hidden|END-SECRET/);
		}
	});

	it("masks line-anchored and boundary-sensitive regex secrets without losing lines", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "^TOKEN-[0-9]{4}$", flags: "m" },
			{ type: "regex", content: "\\bTOKEN-[0-9]{4}\\b" },
		];
		const store = new Map([
			["7", record("7", `alpha\nTOK\u001b[31mEN-5678\nneedle`)],
			["8", record("8", `xTOKEN-1234 ${"a".repeat(116)} needle`)],
		]);
		const scope = createScope(
			"session-a",
			(_, id) => store.get(id) ?? null,
			() => true,
			entries,
		);
		await admit(scope, "7", "8");
		for (const secret of ["EN-5678", "1234"]) expect(scope.search(secret).hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits.map(hit => hit.id).sort()).toEqual(["7", "8"]);
		for (const hit of hits) {
			expect(hit.snippet).toContain("needle");
			expect(hit.snippet).not.toMatch(/5678|1234|TOKEN-/);
		}
	});

	it("preserves U+2028 and U+2029 line boundaries for anchored regex secrets", async () => {
		const entries: SecretEntry[] = [{ type: "regex", content: "^TOKEN-[0-9]{4}$", flags: "m" }];
		const store = new Map([
			["12", record("12", `alpha\u2028TOK\u001b[31mEN-5678\u2028needle`)],
			["13", record("13", `alpha\u2029TOK\u001b[31mEN-5678\u2029needle`)],
		]);
		const scope = createScope(
			"session-a",
			(_, id) => store.get(id) ?? null,
			() => true,
			entries,
		);
		await admit(scope, "12", "13");
		expect(scope.search("TOKEN-5678").hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits.map(hit => hit.id).sort()).toEqual(["12", "13"]);
		for (const hit of hits) {
			expect(hit.snippet).toContain("needle");
			expect(hit.snippet).not.toMatch(/5678|TOKEN-/);
		}
	});

	it("re-redacts after shrinking a snippet whose boundary redaction expands", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "^LEAKME" },
			{ type: "regex", content: "\\bTOKEN-[0-9]{4}\\b" },
		];
		const body = `${"x".repeat(1000)}LEAKME${"a".repeat(121)} needle ${"b".repeat(362)} TOKEN-12345XYZ`;
		const scope = createScope(
			"session-a",
			(_, id) => (id === "10" ? record("10", body) : null),
			() => true,
			entries,
		);
		await admit(scope, "10");
		const hits = scope.search("needle").hits;
		expect(hits).toHaveLength(1);
		expect(hits[0]!.snippet).toContain("needle");
		expect(hits[0]!.snippet).not.toMatch(/LEAKME|TOKEN-1234/);
		expect(Buffer.byteLength(hits[0]!.snippet)).toBeLessThanOrEqual(512);
	});

	it("does not redact common spaces for a whitespace-only plain secret", async () => {
		const entries = plainSecrets("\t");
		const scope = createScope(
			"session-a",
			(_, id) => (id === "11" ? record("11", "alpha needle omega") : null),
			() => true,
			entries,
		);
		await admit(scope, "11");
		expect(scope.search("needle").hits[0]?.snippet).toBe("alpha needle omega");
	});

	it("keeps boundary regex matches redacted across cap truncation without leaking prefixes", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "^L" },
			{ type: "regex", content: "[A-Z0-9]{18}$" },
		];
		const token = "LEAKTOKEN123456789";
		const snippet = `L${"a".repeat(126)} needle ${"b".repeat(359)}${token}`;
		expect(Buffer.byteLength(snippet)).toBe(512);
		const body = `${`x`.repeat(10)}${snippet}.`;
		const scope = createScope(
			"session-a",
			(_, id) => (id === "14" ? record("14", body) : null),
			() => true,
			entries,
		);
		await admit(scope, "14");
		const hits = scope.search("needle").hits;
		expect(hits).toHaveLength(1);
		expect(hits[0]!.snippet).toContain("needle");
		expect(hits[0]!.snippet).not.toMatch(/LEAKTOKE/);
		expect(Buffer.byteLength(hits[0]!.snippet)).toBeLessThanOrEqual(512);
	});

	it("preserves U+2028 and U+2029 consumed by an earlier redacted match", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "^TOKEN-[0-9]{4}$", flags: "m" },
			{ type: "regex", content: "END\\s*" },
		];
		const scope = createScope(
			"session-a",
			(_, id) => (id === "15" ? record("15", `END\u2028TOK\u001b[31mEN-5678\u2028needle`) : null),
			() => true,
			entries,
		);
		await admit(scope, "15");
		expect(scope.search("TOKEN-5678").hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits).toHaveLength(1);
		expect(hits[0]!.snippet).toContain("needle");
		expect(hits[0]!.snippet).not.toMatch(/5678|TOKEN-/);
	});

	it("masks plain secrets that flatten mixed line-terminator and tab spacing", async () => {
		const entries = plainSecrets("a\u2028\tb");
		const scope = createScope(
			"session-a",
			(_, id) => (id === "16" ? record("16", "before a\u2028\t\u001b[31mb needle") : null),
			() => true,
			entries,
		);
		await admit(scope, "16");
		const snippet = scope.search("needle").hits[0]?.snippet ?? "";
		expect(snippet).toContain("[REDACTED]");
		expect(snippet).not.toMatch(/a {2}b|a\tb/);
	});

	it("redacts boundary matches repeatedly when one replacement enables another", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "^LEAK" },
			{ type: "regex", content: "\\bTOKEN-[0-9]{4}\\b" },
		];
		const body = `xLEAKTOKEN-1234 ${"z".repeat(112)} needle omega`;
		const scope = createScope(
			"session-a",
			(_, id) => (id === "17" ? record("17", body) : null),
			() => true,
			entries,
		);
		await admit(scope, "17");
		const hits = scope.search("needle").hits;
		expect(hits).toHaveLength(1);
		expect(hits[0]!.snippet).toContain("needle");
		expect(hits[0]!.snippet).not.toMatch(/LEAK|TOKEN-1234/);
	});

	it("redacts chained body matches to a fixed point before indexing", async () => {
		const entries: SecretEntry[] = [
			{ type: "regex", content: "LEAK x" },
			{ type: "regex", content: "\\bTOKEN-[0-9]{4}\\b" },
		];
		const scope = createScope(
			"session-a",
			(_, id) => (id === "18" ? record("18", "LEAK\nxTOKEN-1234 needle") : null),
			() => true,
			entries,
		);
		await admit(scope, "18");
		expect(scope.search("TOKEN").hits).toEqual([]);
		const hits = scope.search("needle").hits;
		expect(hits).toHaveLength(1);
		expect(hits[0]!.snippet).toContain("needle");
		expect(hits[0]!.snippet).not.toMatch(/TOKEN-1234/);
	});

	it("drops a document when redaction cannot remove a marker-matching secret", async () => {
		const entries: SecretEntry[] = [
			{ type: "plain", content: "secret" },
			{ type: "regex", content: "\\[REDACTED\\]" },
		];
		const scope = createScope(
			"session-a",
			(_, id) => (id === "19" ? record("19", "alpha secret needle") : null),
			() => true,
			entries,
		);
		await admit(scope, "19");
		expect(scope.search("needle").hits).toEqual([]);
	});

	it("withholds full-text hits from another generation or a null record", async () => {
		const store = new Map<string, ArtifactCommittedRecord | null>([["1", record("1", "alpha", "g1", "d1")]]);
		const scope = createScope("session-a", (_sessionId, id) => store.get(id) ?? null);
		await admit(scope, "1");
		expect(scope.search("alpha").hits.map(hit => hit.id)).toEqual(["1"]);

		store.set("1", record("1", "alpha", "g2", "d2"));
		expect(scope.search("alpha")).toEqual({ kind: "fulltext", hits: [] });

		store.set("1", record("1", "alpha", "g3", "d3"));
		await admit(scope, "1");
		expect(scope.search("alpha").hits.map(hit => hit.id)).toEqual(["1"]);
		store.set("1", null);
		expect(scope.search("alpha")).toEqual({ kind: "fulltext", hits: [] });
		expect(scope.search("1")).toEqual({ kind: "exact", hits: [] });
	});

	it("throws the whole result when the reader revokes the lease mid-search", async () => {
		const store = new Map([
			["1", record("1", "alpha one")],
			["2", record("2", "alpha two")],
		]);
		let current = true;
		let revokeDuringSearch = false;
		const scope = createScope(
			"session-a",
			(_sessionId, id) => {
				if (revokeDuringSearch && id === "2") current = false;
				return store.get(id) ?? null;
			},
			() => current,
		);
		await admit(scope, "1", "2");
		expect(scope.search("alpha").hits).toHaveLength(2);

		revokeDuringSearch = true;
		expect(() => scope.search("alpha")).toThrow("artifact_search_index_closed");
	});

	it("rejects operations after close and makes close idempotent", async () => {
		const scope = createScope("session-a", (_sessionId, id) => record(id, "alpha"));
		scope.close();
		scope.close();
		expect(() => scope.search("alpha")).toThrow("artifact_search_scope_closed");
		expect(() => scope.enqueue("1")).toThrow("artifact_search_scope_closed");
		await expect(scope.drain()).resolves.toBeUndefined();
	});
});
