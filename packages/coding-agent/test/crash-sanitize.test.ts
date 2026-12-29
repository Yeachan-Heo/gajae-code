import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { CRASH_BODY_MAX_BYTES, fenceCrashText, sanitizeExternalCrashV1 } from "../src/crash/sanitize";

function sanitized(text: string): string {
	const verdict = sanitizeExternalCrashV1(text);
	if (!verdict.ok) throw new Error(`unexpected refusal: ${verdict.reason}`);
	return verdict.value;
}

describe("sanitizeExternalCrashV1 — real corpus shapes", () => {
	it("keeps the diagnosable text of a topic-authority crash while dropping paths", () => {
		const output = sanitized(
			[
				"Error: shared topic authority unavailable",
				"    at resolveTopic (/home/alice/gjc/packages/coding-agent/src/sdk/bus/topics.ts:412:19)",
			].join("\n"),
		);
		expect(output).toContain("shared topic authority unavailable");
		expect(output).not.toContain("/home/alice");
		expect(output).toContain("<path>");
	});

	it("marks the caller's own home directory as <home>", () => {
		expect(sanitized(`read ${path.join(os.homedir(), ".gjc/agent/gjc-crash.log")}`)).toBe("read <home>");
	});

	it("keeps errno text of an ENOSPC crash", () => {
		expect(sanitized("Error: ENOSPC: no space left on device, write '/var/lib/gjc/x'")).toBe(
			"Error: ENOSPC: no space left on device, write '<path>'",
		);
	});

	it("collapses account/session identifiers that carry no triage value", () => {
		expect(sanitized("topic for account 550e8400-e29b-41d4-a716-446655440000 seq 1234567890123")).toBe(
			"topic for account <uuid> seq <num>",
		);
		expect(sanitized("session deadbeefcafebabe missing")).toBe("session <hex> missing");
		// Short, semantically meaningful codes survive.
		expect(sanitized("request failed with status 404 after 3 retries")).toBe(
			"request failed with status 404 after 3 retries",
		);
	});

	it("collapses a Windows and a UNC path", () => {
		expect(sanitized("load failed C:\\Users\\bob\\AppData\\gjc.node")).toBe("load failed <path>");
		expect(sanitized("load failed \\\\fileserver\\share\\gjc.node")).toBe("load failed <path>");
	});
});

describe("sanitizeExternalCrashV1 — hostile inputs", () => {
	it("strips ANSI, OSC, bidi and zero-width controls", () => {
		const output = sanitized("a\u001b[31mred\u001b]0;title\u0007b\u202ereversed\u200bc\r\nd");
		expect(output).not.toMatch(/[\u001b\u202e\u200b\r]/);
		expect(output).toBe("ared breversedc\nd");
	});

	it("drops URL userinfo, query and fragment and refuses to keep an unparseable URL", () => {
		expect(sanitized("see https://user:pw@example.com/a/b?token=abc#frag now")).toBe("see «url example.com/a/b» now");
		expect(sanitized("see ftp://host/secret now")).toBe("see «url dropped» now");
	});

	it("rewrites credential shapes into markers", () => {
		const output = sanitized("headers: authorization=ghp_0123456789abcdefghij and key sk-abcdefgh12345678");
		expect(output).not.toContain("ghp_0123456789abcdefghij");
		expect(output).not.toContain("sk-abcdefgh12345678");
		expect(output).toContain("«redacted");
	});

	it("redacts a lower-case padded Basic continuation and keeps following prose", () => {
		const token = "ajphajphajphajp=";

		const output = sanitized(`Basic\n${token} keep`);
		expect(output).not.toContain(token);
		expect(output).toBe("«redacted-auth»\n keep");

		const escaped = sanitized(`{"detail":"Basic\\n${token} keep"}`);
		expect(escaped).not.toContain(token);
		expect(escaped).toContain("«redacted-auth» keep");
	});

	it("redacts unterminated multiline credentials before egress", () => {
		for (const input of [
			'password="first-secret\nsecret-continuation',
			'database: sqlite\npassword="first-secret\nsecret-continuation',
		]) {
			const verdict = sanitizeExternalCrashV1(input);
			expect(verdict.ok).toBe(true);
			if (verdict.ok) {
				expect(verdict.value).not.toContain("secret-continuation");
				expect(verdict.value).toContain("«redacted»");
			}
		}
	});

	it("preserves diagnostics after paired trailing backslashes but masks continued secrets before egress", () => {
		for (const newline of ["\n", "\r\n"]) {
			for (const quote of ['"', '\\"']) {
				const closed = `password=${quote}private-value${quote}`;
				const diagnostics = ["TypeError: useful diagnostic", "    at run (file.ts:1:2)"].join(newline);
				const even = sanitized(closed + "\\".repeat(2) + newline + diagnostics);
				expect(even).not.toContain("private-value");
				expect(even).toContain("TypeError: useful diagnostic");
				expect(even).toContain("at run");
				const odd = sanitized(closed + "\\".repeat(3) + newline + "opaque-secret-fragment");
				expect(odd).not.toContain("private-value");
				expect(odd).not.toContain("opaque-secret-fragment");
			}
		}
	});

	it("redacts escaped unterminated nested credentials before egress", () => {
		const backslash = "\\";
		for (const input of [
			`database: sqlite\npassword=${backslash}"outer\napiKey=${backslash}" secret-value\nafter=keep`,
			`database: sqlite\npassword=${backslash}"outer\n${backslash}"apiKey${backslash}": ${backslash}" secret-value\nafter=keep`,
		]) {
			const verdict = sanitizeExternalCrashV1(input);
			expect(verdict.ok).toBe(true);
			if (verdict.ok) {
				for (const secret of ["outer", "secret-value", "after=keep"]) {
					expect(verdict.value).not.toContain(secret);
				}
				expect(verdict.value).toContain("«redacted»");
			}
		}
	});

	it("redacts closed multiline credentials followed by concatenation before egress", () => {
		for (const input of [
			"database: sqlite\npassword=`first-secret\nsecret-continuation` + suffix",
			'database: sqlite\npassword="first-secret\nsecret-continuation" + suffix',
		]) {
			const verdict = sanitizeExternalCrashV1(input);
			expect(verdict.ok).toBe(true);
			if (verdict.ok) {
				expect(verdict.value).not.toContain("secret-continuation");
				expect(verdict.value).toContain("«redacted»");
				expect(verdict.value).toContain("+ suffix");
			}
		}
	});

	it("masks unindented Authorization containers after a source statement", () => {
		for (const prefix of ["", "+", "-"]) {
			for (const value of ["[secondCanary]", "{secondCanary}", `["secondCanary\n${prefix}"]`]) {
				const output = sanitized(`${prefix}Authorization:\n${prefix}  return\n${prefix}${value}\nError: keep`);
				expect(output).not.toContain("secondCanary");
				expect(output).toContain("Error: keep");
			}
		}
	});

	it("keeps an outer credential continuation masked after a nested header", () => {
		const output = sanitized("+password:\n+  [\n+    token:\n+Error: nested\n+  ]\n+  secondCanary\nError: keep");
		expect(output).not.toContain("secondCanary");
		expect(output).toContain("Error: keep");
	});

	it("masks a nested credential after a plural possessive without swallowing the stack", () => {
		for (const quote of ["'", "\\'"]) {
			for (const row of [
				"users' private, b'alpha][",
				"users' favorite '90s archive, b'alpha][",
				`users' favorite 'alpha "beta"][`,
				"users' '90s archive, b'alpha][",
				"users' 'tis private, b'alpha][",
				"'tis private\n+  ]",
			]) {
				const close = row.endsWith("][") ? quote : "";
				if (close)
					expect(
						sanitized(`+password:\n+  [\n+    ${row.replaceAll("'", quote)}\n+Error: secondCanary`),
					).not.toContain("secondCanary");
				const diff = `+password:\n+  [\n+    ${row.replaceAll("'", quote)}\n+Error: secondCanary${close}\n+  ]\nError: keep`;
				expect(sanitized(diff)).not.toContain("secondCanary");
			}
			for (const first of [`users' favorite '90s "playlist"]`, `users' favorite '90s archive, b'alpha'\n+  ]`]) {
				const pair = `+password:\n+  [\n+    ${first.replaceAll("'", quote)}\n+password:\n+  [\n+    ${quote}beta]\n+Error: secondCanary${quote}\n+  ]\nError: keep`;
				expect(sanitized(pair)).not.toMatch(/secondCanary|playlist|alpha|beta/);
			}
			const triple = `+password:\n+  [users' favorite '90s "playlist"]\n+password:\n+  ['tis private]\n+password:\n+  [users' favorite '90s archive, b'alpha][\n+Error: secondCanary'\n+  ]\nError: keep`;
			expect(sanitized(triple.replaceAll("'", quote))).not.toContain("secondCanary");
			const input = `password:\n  [\n    users${quote} [${quote}alpha]\nError: secondCanary`;
			expect(sanitized(input)).not.toContain("secondCanary");
			const output = sanitized(`${input}${quote}]\n  ]\nError: keep\n    at main (app.ts:2:3)`);
			expect(output).not.toMatch(/alpha|secondCanary/);
			expect(output).toContain("Error: keep");
			expect(output).toContain("at main");
		}
	});

	it("preserves diagnostics after short contractions in folded credentials", () => {
		const diagnostics = "Error: keep\n    at main (app.ts:2:3)";
		for (const word of [
			"it's",
			"I'm",
			"we're",
			"he'd",
			"he'd've",
			"I'd've",
			"we'd've",
			"o'clock",
			"ma'am",
			"y'all",
		]) {
			const output = sanitized(`password:\n  [\n    ${word} private\n  ]\n${diagnostics}`);
			expect(output).not.toContain("private");
			expect(output).toContain("Error: keep");
			expect(output).toContain("at main");
		}
		const folded = `+password=\n+  [\n+    it's private,\n+    \\"alpha]\n+Error: secondCanary`;
		expect(sanitized(folded)).not.toContain("secondCanary");
		const closed = sanitized(`${folded}\\"\n+  ]\n${diagnostics}`);
		expect(closed).not.toContain("secondCanary");
		expect(closed).toContain("Error: keep");
		expect(closed).toContain("at main");
		for (const lead of [
			"it's",
			"wait—it's",
			"he'd've told O'Brien",
			"O'Brien and D'Angelo",
			"D'Angelo and O'NEILL",
		]) {
			const input = `+password=\n+  [\n+${lead} private, b'alpha]\n+Error: secondCanary`;
			expect(sanitized(input)).not.toContain("secondCanary");
			const result = sanitized(`${input}'\n+  ]\n${diagnostics}`);
			expect(result).not.toContain("secondCanary");
			expect(result).toContain("Error: keep");
			expect(result).toContain("at main");
		}
		for (const prefix of ["+", "-"]) {
			for (const quote of ["'", "\\'"]) {
				for (const [open, close] of [
					["[", "]"],
					["{", "}"],
				] as const) {
					const nested = `${prefix}password=\n${prefix}  ${open}\n${prefix}O'Brien and D'Angelo,\n${prefix}  ${open}\n${prefix}${quote}alpha${quote}${close},\n${prefix}Error: secondCanary`;
					expect(sanitized(nested)).not.toContain("secondCanary");
					const closed = sanitized(`${nested}\n${prefix}  ${close}\n${diagnostics}`);
					expect(closed).not.toContain("secondCanary");
					expect(closed).toContain("Error: keep");
					expect(closed).toContain("at main");
				}
				const input = `${prefix}password=\n${prefix}  [\n${prefix}O'Brien and D'Angelo,\n${prefix}${quote}alpha]\n${prefix}Error: secondCanary`;
				expect(sanitized(input)).not.toContain("secondCanary");
				const result = sanitized(`${input}${quote}\n${prefix}  ]\n${diagnostics}`);
				expect(result).not.toContain("secondCanary");
				expect(result).toContain("Error: keep");
				expect(result).toContain("at main");
			}
		}
		const mixed = `password:\n  [\n    it's private, don\\'t share,\n    b's][\nError: secondCanary`;
		expect(sanitized(mixed)).not.toContain("secondCanary");
		const recovered = sanitized(`${mixed}'\n  ]\n${diagnostics}`);
		expect(recovered).not.toContain("secondCanary");
		expect(recovered).toContain("Error: keep");
		expect(recovered).toContain("at main");
		for (const opener of [
			"b's",
			"rb'd",
			"'m",
			"br'clock",
			"E'Alpha",
			"N'Alpha",
			"b'abc'b'",
			"b'abc'b'!alpha",
			"O'Brien and D'Angelo private, b'!alpha",
			"O'Brien and D'Angelo private, '!alpha",
			"O'Brien and D'Angelo private, b'x', '!alpha",
			"r'all",
			"'am",
			"'abc'y'all",
			"'abc'o'clock",
			"'abc'ma'am",
			"he'd've told O'Brien, b'alpha",
		]) {
			const output = sanitized(`password:\n  [\n    ${opener}]\nError: secondCanary'\n  ]\n${diagnostics}`);
			expect(output).not.toContain("secondCanary");
			expect(output).toContain("Error: keep");
			expect(output).toContain("at main");
		}
	});

	it("masks a multiline object credential without retaining its value-bearing first line", () => {
		const verdict = sanitizeExternalCrashV1('password={ note: "opaque-value-xyz", nested: {\n  enabled: true\n}}');
		expect(verdict.ok).toBe(true);
		if (verdict.ok) {
			expect(verdict.value).not.toContain("opaque-value-xyz");
			expect(verdict.value).toContain("«redacted»");
		}
	});

	it("refuses rather than guessing when an opaque inline payload survives", () => {
		// A `data:` URI has no origin to reduce to, so no rule can vouch for it and
		// the scanner refuses instead of shipping an unreviewed base64 blob.
		const verdict = sanitizeExternalCrashV1("failed to decode data:image/png;base64,AAAAB3NzaC1");
		expect(verdict.ok).toBe(false);
		expect(verdict.ok === false && verdict.reason).toContain("residual");
	});

	it("bounds an 80 KiB payload well under the body cap", () => {
		const output = sanitized("x".repeat(80 * 1024));
		expect(Buffer.byteLength(output, "utf8")).toBeLessThan(CRASH_BODY_MAX_BYTES);
		expect(output.endsWith("…[truncated]")).toBe(true);
	});

	it("drops the credential shapes the import scrubber already recognizes", () => {
		// All synthetic. These four survived into outbound text because the shared
		// credential layer did not name them, while session-import/redact.ts —
		// which faces strictly less exposure — already listed every one.
		const googleApiKey = `AIza${"S".repeat(35)}`;
		const pemBody = "MIIEowIBAAKCAQEAxGZ0000abcdefgHIJKLmnop";
		const output = sanitized(
			[
				`google: ${googleApiKey}`,
				"principal one: ABIAIOSFODNN7EXAMPLE",
				"principal two: ACCAIOSFODNN7EXAMPLE",
				// Control: already covered before this change.
				"principal three: ASIAIOSFODNN7EXAMPLE",
				`-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----`,
			].join("\n"),
		);

		expect(output).not.toContain(googleApiKey);
		expect(output).not.toContain("ABIAIOSFODNN7EXAMPLE");
		expect(output).not.toContain("ACCAIOSFODNN7EXAMPLE");
		expect(output).not.toContain("ASIAIOSFODNN7EXAMPLE");
		expect(output).not.toContain(pemBody);
		// The surrounding diagnostic text still survives.
		expect(output).toContain("principal one");
		expect(output).toContain("principal two");
	});

	it("keeps url userinfo out of outbound text without hiding the host", () => {
		const output = sanitized(
			"clone failed: https://deploy:s3cr3tvalue@git.example.com/x.git and _https://deploy:wrapped-s3cr3t@git.example.com/x.git_",
		);
		expect(output).not.toContain("s3cr3tvalue");
		expect(output).not.toContain("wrapped-s3cr3t");
		expect(output).toContain("clone failed");
		expect(output).toContain("git.example.com");
	});

	it("scans a large credential-free body in linear time", () => {
		// The url-credential rule bounds its scheme repetition. An unbounded one
		// re-tries every prefix of a long alphabetic run before failing on `://`,
		// which is quadratic: a 200 KB crash body cost ~10s and blew the 5s test
		// timeout in packages/utils/test/crash-journal.test.ts.
		const startedAt = performance.now();
		sanitized("x".repeat(200_000));
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("drops the shapes the Sentry egress guard refuses to transmit", () => {
		// crash/upstream/envelope.ts lists these five as credential-like and
		// refuses the whole envelope, but that guard only wraps the Sentry frame
		// fields. `gjc crash report` builds its body through this function alone,
		// and the user files that body as a public issue. All fixtures are
		// assembled at runtime so no literal of this shape lands in the repo.
		const npmToken = ["npm", "a".repeat(36)].join("_");
		const gitlabToken = ["glpat", "b".repeat(24)].join("-");
		const stripeKey = ["sk", "live", "c".repeat(24)].join("_");
		const hfToken = ["hf", "d".repeat(34)].join("_");
		const output = sanitized(
			[`registry auth ${npmToken}`, `ci token ${gitlabToken}`, `billing ${stripeKey}`, `inference ${hfToken}`].join(
				"\n",
			),
		);

		for (const secret of [npmToken, gitlabToken, stripeKey, hfToken]) {
			expect(output).not.toContain(secret);
		}
		// The surrounding diagnostic text survives.
		expect(output).toContain("registry auth");
		expect(output).toContain("inference");
	});

	it("redacts a closing quote on a nested credential assignment line", () => {
		const output = sanitized("password: \"first\napi_key='nested' QWERTYopaqueTAIL\"");
		for (const secret of ["first", "nested", "QWERTYopaqueTAIL"]) {
			expect(output).not.toContain(secret);
		}
		expect(output).toContain("«redacted»");
	});

	it("keeps opaque credential tails redacted after a benign status line", () => {
		const output = sanitized('password="first-line\nstatus: ok\nQWERTYuiopASDFGHJklZXCVBNM');
		expect(output).not.toContain("first-line");
		expect(output).not.toContain("QWERTYuiopASDFGHJklZXCVBNM");
		expect(output).toContain("«redacted»");
	});

	it("keeps opaque generic-field continuations redacted in unterminated credentials", () => {
		const output = sanitized('password="first-line\nDiagnostic: opaque-secret');
		expect(output).not.toContain("first-line");
		expect(output).not.toContain("opaque-secret");
		expect(output).toContain("«redacted»");
	});

	it("does not resume unterminated credentials at Error-like or status-like lines", () => {
		for (const input of ['password="first\nTypeError: opaque-secret', 'password="first\nstatus: 12345678']) {
			const output = sanitized(input);
			expect(output).not.toContain("first");
			expect(output).not.toContain("opaque-secret");
			expect(output).not.toContain("12345678");
			expect(output).toContain("«redacted»");
		}
	});

	it("keeps prefix lookalikes that are too short to be tokens", () => {
		const output = sanitized("npm install express and the hf_ prefix and glpat-short");
		expect(output).toContain("npm install express");
		expect(output).toContain("hf_ prefix");
		expect(output).toContain("glpat-short");
	});

	it("masks multiline credential continuations with adjacent closing-quote suffixes", () => {
		const output = sanitized(
			'Error: auth failed\npassword="first\ncorrect-horse-battery-staple"suffix\n    at main (app.ts:1:1)',
		);
		expect(output).not.toContain("correct-horse-battery-staple");
		expect(output).toContain("at main");
	});

	it("preserves diagnostics after apostrophe credential values and hides ambiguous quoted tails", () => {
		const values = ["O'Brien", "users'", "'tis", "D'Angelo"];
		const diagnostics = [
			"Error: can't load usefulDiagnostic\n    at main (app.ts:2:3)",
			"Error: usefulDiagnostic [x]\n    at main (app.ts:2:3)",
		];
		for (const value of values) {
			for (const diagnostic of diagnostics) {
				const output = sanitized(`password:\n  [\n    ${value}\n  ]\n${diagnostic}`);
				expect(output).not.toContain(value);
				expect(output).toContain(diagnostic);
			}
		}
		const fake = sanitized("api_key:\n{\nO'Brien\n}\nNote: FAKECANARY'}");
		expect(fake).not.toContain("O'Brien");
		expect(fake).not.toContain("FAKECANARY");
		expect(fake).toContain("«redacted»");
		const closed = sanitized("api_key:\n{\nO'Brien\n}\nError: usefulDiagnostic");
		expect(closed).not.toContain("O'Brien");
		expect(closed).toContain("Error: usefulDiagnostic");
	});

	it("keeps masking a YAML password scalar after a closed apostrophe container", () => {
		const output = sanitized("token: [O'Brien]\npassword: |\n  first' ]\n  opaque-password-secret-tail");
		expect(output).not.toContain("opaque-password-secret-tail");
		expect(output).not.toContain("first'");
		expect(output).toContain("password: |");
	});

	it("recognizes serialized double-quoted and backtick elements during apostrophe lookahead", () => {
		const inputs = [
			`password: [\n  \\"safe\\",\n  O'Brien,\n  \\"users']secretValue\\",\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)`,
			`password: [\n  \\\`safe\\\`,\n  O'Brien,\n  \\\`users']secretValue\\\`,\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)`,
		];
		for (const input of inputs) {
			const output = sanitized(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("tail");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("masks through a paired apostrophe value after an earlier prose bracket", () => {
		const input = "password:\n [\n O'Brien\n ] inside\nnote: hidden-sentinel-phrase']\nError: usefulDiagnostic";
		const output = sanitized(input);
		expect(output).not.toContain("hidden-sentinel-phrase");
		expect(output).not.toContain("inside");
		expect(output).toContain("Error: usefulDiagnostic");
	});

	it("does not skip plain-scalar quotes when pairing ambiguous apostrophes", () => {
		const input = "password: [O'Brien\"]\nError: invalid value \"users']\n    at main (app.ts:2:3)";
		const output = sanitized(input);
		expect(output).toContain("Error: invalid value");
		expect(output).toContain("at main (app.ts:2:3)");
	});

	it("masks fields in an unindented opening-brace credential container", () => {
		const output = sanitized('password:\n{\nlabel: "secretValue"\n}\nError: diagnostic');
		expect(output).not.toContain("secretValue");
		expect(output).toContain("Error: diagnostic");
	});

	it("preserves diagnostics after a nested credential container with word-internal apostrophes", () => {
		const output = sanitized(
			"password:\n  [\n    O'Brien,\n    [users']\n  ]\nError: usefulDiagnostic\n    at main (app.ts:2:3)",
		);
		expect(output).not.toContain("O'Brien");
		expect(output).not.toContain("users'");
		expect(output).toContain("Error: usefulDiagnostic");
		expect(output).toContain("at main (app.ts:2:3)");
	});

	it("masks YAML block-scalar and truncated elision credential tails", () => {
		const blockScalar = sanitized("label: ['tis\npassword: |\n opaque-secret-tail\n]");
		expect(blockScalar).not.toContain("opaque-secret-tail");
		expect(blockScalar).toContain("password: |");
		for (const input of [
			"password:\n  ['tis hiddenSecret\n]\nleakedSecret'",
			"password:\n [\n 'tis\n ]\nlabel: secretValue'",
		]) {
			const output = sanitized(input);
			expect(output).not.toContain("hiddenSecret");
			expect(output).not.toContain("leakedSecret");
			expect(output).not.toContain("secretValue");
		}
	});
});

describe("fenceCrashText", () => {
	it("neutralizes fence escapes and de-fangs mentions", () => {
		expect(fenceCrashText("```js\nrm -rf\n``` @Yeachan-Heo")).toBe("'''js\nrm -rf\n''' (at)Yeachan-Heo");
	});
});
