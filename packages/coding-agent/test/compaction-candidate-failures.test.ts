/**
 * Auto-compaction walks a candidate chain: the session model, then each
 * explicitly configured role. When every candidate fails, the error the user
 * sees must lead with the *first* failure and list the rest, not name whichever
 * candidate the chain happened to end on.
 */
import { describe, expect, it } from "bun:test";
import {
	CompactionCandidatesFailedError,
	compactionFailureClassificationText,
	describeCompactionCandidateFailures,
} from "@gajae-code/coding-agent/session/fallback-chain-controller";

describe("describeCompactionCandidateFailures", () => {
	const failures = [
		{ model: "openai-codex/gpt-6-astra", message: "Model openai-codex/gpt-6-astra does not support thinking" },
		{ model: "anthropic/claude-sonnet-4-5", message: "Model anthropic/claude-sonnet-4-5 does not support thinking" },
		{ model: "openai/gpt-5", message: "Model openai/gpt-5 does not support thinking" },
	];

	it("leads with the first candidate's failure, not the last fallback's", () => {
		const last = new Error(failures[2]!.message);
		const error = describeCompactionCandidateFailures(failures, last);
		expect(
			error.message.startsWith(
				"Model openai-codex/gpt-6-astra does not support thinking (openai-codex/gpt-6-astra)",
			),
		).toBe(true);
	});

	it("lists every candidate that was tried with its own error", () => {
		const error = describeCompactionCandidateFailures(failures, new Error("x"));
		expect(error.message).toContain("3 compaction candidates failed:");
		for (const failure of failures) expect(error.message).toContain(`  ${failure.model}: ${failure.message}`);
	});

	it("keeps the final error reachable as cause for callers that classify by type", () => {
		const last = new Error("final");
		expect(describeCompactionCandidateFailures(failures, last).cause).toBe(last);
	});

	it("redacts credentials and provider base URLs from every listed failure", () => {
		const error = describeCompactionCandidateFailures(
			[
				{
					model: "provider/first",
					message: "Request failed at https://secret.example/v1?trace=private-id",
				},
				{ model: "provider/second", message: 'authorization: "Bearer secret-token"' },
			],
			new Error("final"),
		);

		expect(error.message).not.toContain("secret.example");
		expect(error.message).not.toContain("secret-token");
		expect(error.message).toContain("[redacted URL]");
	});

	// #8216: provider errors are multi-line and carry escaped JSON; the reason must survive.
	it("keeps a multi-line, escaped-JSON provider reason while scrubbing its secrets", () => {
		const providerError = [
			"400 Bad Request",
			'{\\"type\\":\\"error\\",\\"error\\":{\\"message\\":\\"prompt is too long: 523041 tokens > 500000 maximum\\"}}',
			"x-api-key: sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
			"Authorization: Bearer sk-proj-BBBBBBBBBBBBBBBBBBBBBBBBBBBB",
			"see https://api.example.test/v1/messages?key=CCCC",
		].join("\n");
		const error = describeCompactionCandidateFailures(
			[{ model: "anthropic/claude-opus-5-5", message: providerError }],
			new Error("final"),
		);

		expect(error.message).toContain("prompt is too long: 523041 tokens > 500000 maximum");
		expect(error.message).not.toContain("Credential diagnostic unavailable.");
		for (const secret of ["AAAAAAAAAAAAAAAA", "BBBBBBBBBBBBBBBB", "CCCC", "api.example.test"])
			expect(error.message).not.toContain(secret);
		// One line per candidate: the provider's own newlines are folded.
		expect(error.message.split("\n")).toHaveLength(2);
	});

	it("scrubs credentials a provider echoes without a key=value label", () => {
		const echoes = [
			"Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.",
			"Invalid API key ABCDEFGHIJKLMNOPQRSTUVWX1234567890abcd for project",
			"x-goog-api-key AIzaSyA1234567890abcdefghijklmnopqrstu rejected",
		];
		const error = describeCompactionCandidateFailures(
			echoes.map((message, index) => ({ model: `p/m${index}`, message })),
			new Error("final"),
		);
		for (const secret of [
			"abcdefghijklmnopqrstuvwxyz0123456789",
			"ABCDEFGHIJKLMNOPQRSTUVWX1234567890abcd",
			"AIzaSyA1234567890",
		])
			expect(error.message).not.toContain(secret);
		expect(error.message).toContain("Incorrect API key provided: [credential details withheld]");
	});

	it("scrubs JSON-escaped URLs and all-letter echoed keys", () => {
		const error = describeCompactionCandidateFailures(
			[
				{
					model: "p/a",
					message: '{"error":"upstream https:\\/\\/alice:hunter2pass@private.example\\/v1 refused"}',
				},
				{ model: "p/b", message: "Invalid API key ABCDEFGHIJKLMNOPQRSTUVWX for project" },
			],
			new Error("final"),
		);
		for (const secret of ["alice", "hunter2pass", "private.example", "ABCDEFGHIJKLMNOPQRSTUVWX"])
			expect(error.message).not.toContain(secret);
		expect(error.message).toContain("refused");
		expect(error.message).toContain("Invalid API key");
	});

	it("marks the aggregate so overflow classification reads the raw last failure", () => {
		const last = new Error("rate limited");
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "proxy says: prompt is too long for this tier" },
				{ model: "p/b", message: "rate limited" },
			],
			last,
		);
		expect(error).toBeInstanceOf(CompactionCandidatesFailedError);
		expect(error.cause).toBe(last);
		// Every raw failure stays available for classification, including the earlier overflow.
		expect((error as CompactionCandidatesFailedError).failures.map(failure => failure.message)).toEqual([
			"proxy says: prompt is too long for this tier",
			"rate limited",
		]);
	});

	it("scrubs short and all-letter labelled keys, unicode-escaped fields and local paths", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "Invalid API key AbCdEfGh123" },
				{ model: "p/b", message: "key: ABCDEFGHIJKLMNOPQRSTUVWX" },
				{ model: "p/c", message: '{"\\u0061pi_key":"\\u0073hortSecret9"}' },
				{ model: "p/d", message: "TLS file not found: C:\\Users\\alice\\certs\\foundry.pem" },
				{ model: "p/e", message: "TLS file not found: C:\\temp\\bob\\note\\cert.pem" },
			],
			new Error("final"),
		);
		for (const secret of [
			"AbCdEfGh123",
			"ABCDEFGHIJKLMNOPQRSTUVWX",
			"hortSecret9",
			"alice",
			"foundry.pem",
			"bob",
			"cert.pem",
		])
			expect(error.message).not.toContain(secret);
		expect(error.message).toContain("TLS file not found");
	});

	it("scrubs space-containing Windows paths and colon-bearing Basic credentials", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "cannot read C:\\Users\\First Last\\workspace\\settings.json" },
				{ model: "p/b", message: "upstream rejected Authorization: Basic alice:s3cretpw, retry later" },
			],
			new Error("final"),
		);
		for (const secret of ["First", "Last", "workspace", "settings.json", "alice", "s3cretpw"])
			expect(error.message).not.toContain(secret);
		expect(error.message).toContain("cannot read");
		// The shared redactor owns Authorization headers and fails closed to the end of the value.
		expect(error.message).toContain("upstream rejected Authorization:");
	});

	it("scrubs comma-bearing Windows paths and short keys after bare labels", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "TLS file not found: C:\\Users\\First, Last\\certs\\ca.pem" },
				{ model: "p/b", message: "Invalid API key foo" },
				{ model: "p/c", message: "prompt is too long: 523041 tokens > 500000 maximum" },
			],
			new Error("final"),
		);
		for (const secret of ["First", "Last", "certs", "ca.pem", " foo"]) expect(error.message).not.toContain(secret);
		expect(error.message).toContain("TLS file not found");
		expect(error.message).toContain("523041 tokens > 500000 maximum");
	});

	it("classifies only the bounded prefix of a raw candidate failure", () => {
		const text = compactionFailureClassificationText(`${"x".repeat(600)} too many tokens`);
		expect(text).not.toContain("too many tokens");
	});

	it("redacts nested credential containers before free-form echo rewriting", () => {
		const error = describeCompactionCandidateFailures(
			[{ model: "p/a", message: '{"credentials":{"value":"opaque-sensitive-value"},"error":"denied"}' }],
			new Error("final"),
		);
		expect(error.message).not.toContain("opaque-sensitive-value");
		expect(error.message).toContain("[credential details withheld]");
	});

	it("withholds the candidate's own alphabetic-only key echoed in a multi-line provider error", () => {
		const key = "qwertyuiopasdfghjklzxcvbnm";
		const error = describeCompactionCandidateFailures(
			[
				{
					model: "p/a",
					message: `upstream rejected the request\nreceived ${key}\nretry later`,
					credentials: [key],
				},
				{ model: "p/b", message: "Model p/b does not support thinking" },
			],
			new Error("final"),
		);
		expect(error.message).not.toContain(key);
		expect(error.message).toContain("upstream rejected the request received [credential details withheld]");
		expect(error.message).toContain("does not support thinking");
	});

	it("withholds a 16-character unlabelled key and keeps the reason after punctuation-only key prose", () => {
		const key = "qwertyu1opasdfgh";
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: `Provider failure:\n${key}` },
				{ model: "p/b", message: "Request rejected for this account key. Check provider policy" },
			],
			new Error("final"),
		);
		expect(error.message).not.toContain(key);
		expect(error.message).toContain("  p/a: Provider failure: [credential details withheld]");
		expect(error.message).toContain("  p/b: Request rejected for this account key. Check provider policy");
	});

	it("withholds any candidate's configured key by value, whatever its shape, and keeps error identifiers", () => {
		const custom = "ABCD-EFGH-IJKL-MNOP";
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: `upstream failed\n${custom}\nretry`, credentials: [custom] },
				{ model: "p/b", message: `peer echoed ${custom}`, credentials: ["other-candidate-key"] },
				{ model: "p/c", message: "ServiceUnavailableException: upstream unavailable; retry later" },
			],
			new Error("final"),
		);
		expect(error.message).not.toContain("ABCD");
		expect(error.message).not.toContain("MNOP");
		expect(error.message).toContain("  p/a: upstream failed [credential details withheld]");
		expect(error.message).toContain("  p/b: peer echoed [credential details withheld]");
		expect(error.message).toContain("  p/c: ServiceUnavailableException: upstream unavailable; retry later");
		expect(error).toBeInstanceOf(CompactionCandidatesFailedError);
		for (const failure of (error as CompactionCandidatesFailedError).failures)
			expect(Object.keys(failure).sort()).toEqual(["message", "model"]);
	});

	it("withholds a short configured key by value and ignores an empty one", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "gateway refused\nzq7\nretry", credentials: ["zq7"] },
				{ model: "p/b", message: "Model p/b does not support thinking", credentials: [""] },
			],
			new Error("final"),
		);
		expect(error.message).not.toContain("zq7");
		expect(error.message).toContain("  p/a: gateway refused [credential details withheld]");
		expect(error.message).toContain("  p/b: Model p/b does not support thinking");
	});

	it("strips bidi format controls from the displayed reason", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "upstream\n\u202Edeliaf\u202C request" },
				{ model: "p/b", message: "\u2066isolated\u2069 failure" },
			],
			new Error("final"),
		);
		expect(error.message).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
		expect(error.message).toContain("  p/a: upstream deliaf request");
		expect(error.message).toContain("  p/b: isolated failure");
	});

	it("withholds a configured key that only appears once escapes or format characters are removed", () => {
		const key = "zyxwvutsrqponm";
		const error = describeCompactionCandidateFailures(
			[
				{
					model: "p/a",
					message: `upstream failed\\n${key.slice(0, -1)}\\u006d\nretry`,
					credentials: [key],
				},
				{ model: "p/b", message: `upstream failed\nzyxw\u202Evuts\u200Brqponm\nretry`, credentials: [key] },
				{ model: "p/c", message: "upstream failed\nab12cd34\u200Bef56gh78\nretry" },
			],
			new Error("final"),
		);
		for (const fragment of ["zyxw", "rqponm", "ab12", "gh78"]) expect(error.message).not.toContain(fragment);
		for (const model of ["p/a", "p/b", "p/c"])
			expect(error.message).toContain(`  ${model}: upstream failed [credential details withheld]`);
	});

	it("redacts quoted Basic and Bearer values", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: 'upstream rejected Basic "alice:s3cretpw"' },
				{ model: "p/b", message: "upstream rejected Bearer 'opaque-sensitive-token'" },
			],
			new Error("final"),
		);
		for (const secret of ["alice", "s3cretpw", "opaque-sensitive-token"]) expect(error.message).not.toContain(secret);
		expect(error.message).toContain("upstream rejected");
	});

	it("scrubs POSIX paths containing spaces from a multi-line provider error", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "tool failed\ncannot read /opt/tooling/Private Workspace/notes.txt\nretry later" },
				{ model: "p/b", message: "open ~/Secret Plans/q3 draft.md: denied" },
				{ model: "p/c", message: "expected text/plain and/or 1/2 shards" },
				{ model: "p/d", message: String.raw`{"error":"cannot read \/srv\/Tooling Secret\/plan.txt"}` },
			],
			new Error("final"),
		);
		for (const fragment of [
			"tooling",
			"Private",
			"Workspace",
			"notes.txt",
			"Secret",
			"Plans",
			"q3 draft",
			"Tooling",
			"plan.txt",
		])
			expect(error.message).not.toContain(fragment);
		expect(error.message).toContain("tool failed cannot read <path> retry later");
		expect(error.message).toContain("open <path>");
		expect(error.message).toContain("expected text/plain and/or 1/2 shards");
	});

	it("redacts JSON credential values with escaped quotes whatever else the value contains", () => {
		const prefixes = ["prefix", "Bearer abc", "Basic a:b", "https://x.example/p", "C:\\Users\\alice", "/home/alice"];
		for (const prefix of prefixes) {
			const error = describeCompactionCandidateFailures(
				[{ model: "p/a", message: JSON.stringify({ password: `${prefix}" hunter2`, error: "denied" }) }],
				new Error("final"),
			);
			expect(error.message, prefix).not.toContain("hunter2");
			expect(error.message, prefix).toContain("[credential details withheld]");
		}
	});

	it("withholds everything after the first detected credential", () => {
		const error = describeCompactionCandidateFailures(
			[
				{ model: "p/a", message: "upstream rejected Basic longusername:s3cretpw" },
				{ model: "p/b", message: String.raw`{"\u0070assword":"prefix\" hunter2","error":"denied"}` },
			],
			new Error("final"),
		);
		for (const secret of ["longusername", "s3cretpw", "hunter2"]) expect(error.message).not.toContain(secret);
		expect(error.message).toContain("  p/a: upstream rejected [credential details withheld]");
		expect(error.message).toContain("[credential details withheld]");
	});

	it("caps the reason length when a credential is withheld after a long prefix", () => {
		const error = describeCompactionCandidateFailures(
			[{ model: "p/a", message: `${"word ".repeat(1000)}API key foo` }],
			new Error("final"),
		);
		const line = error.message.split("\n").find(entry => entry.startsWith("  p/a: "));
		expect(line?.length).toBeLessThanOrEqual("  p/a: ".length + 512);
		expect(line).toEndWith("... [credential details withheld]");
		expect(error.message).not.toContain("foo");
	});

	it("scans a huge hostile provider body in bounded time", () => {
		const hostile = "ab-".repeat(500_000);
		const started = performance.now();
		describeCompactionCandidateFailures([{ model: "p/a", message: hostile }], new Error("final"));
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("bounds a very long provider reason", () => {
		const error = describeCompactionCandidateFailures(
			[{ model: "p/m", message: "x".repeat(5_000) }],
			new Error("final"),
		);
		expect(error.message.split("\n")[1]!.length).toBeLessThan(600);
	});
});
