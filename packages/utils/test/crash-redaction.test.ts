import { describe, expect, it } from "bun:test";
import { redactCrashSecrets, redactCrashSecretsPreservingLines, redactCrashSecretsV1 } from "../src/crash-redaction";

const REFERENCE_BARE_AWS_SECRET_KEY_PATTERN =
	/(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]{0,39}[/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g;

describe("redactCrashSecrets precheck boundaries and parity", () => {
	it("retains source statements but removes opaque Authorization literals", () => {
		const secret = "GHIJKLMNOPQRSTUVWXYZGHIJKLMNOPGH";
		expect(redactCrashSecrets(`Authorization:\n  return "${secret}";`)).toBe(
			'Authorization:\n  return "«redacted»";',
		);
		// Short source-like literal values must be redacted before crash persistence too.
		expect(redactCrashSecrets('Authorization:\n  return "m4Qp9xL2vB7nK5rT8wC1";')).toBe(
			'Authorization:\n  return "«redacted»";',
		);
		expect(redactCrashSecrets("Authorization:\n  return value;")).toBe("Authorization:\n  return value;");
		// Unindented source-like continuations must redact literal values too.
		expect(redactCrashSecrets('Authorization:\nreturn "opaque-private-value";')).toBe(
			'Authorization:\nreturn "«redacted»";',
		);
	});

	it("redacts multiline quoted credentials with whitespace suffixes", () => {
		const input = 'Error: auth failed\npassword="first\ncorrect-horse-battery-staple "suffix';
		const redacted = redactCrashSecrets(input);
		expect(redacted).not.toContain("correct-horse-battery-staple");
		expect(redacted).toContain('password="«redacted»\n«redacted»"suffix');
		expect(redactCrashSecretsPreservingLines(input)).not.toContain("correct-horse-battery-staple");
	});

	it("redacts unterminated multiline quoted credential values", () => {
		const input = 'Error: failure\npassword="first-secret\nsecret-continuation\nfinal-secret';
		expect(redactCrashSecrets(input)).toBe('Error: failure\npassword="«redacted»\n«redacted»\n«redacted»');
		expect(redactCrashSecrets(input)).not.toContain("secret");
		const preserving = redactCrashSecretsPreservingLines(input);
		expect(preserving).not.toContain("secret");
		expect(preserving.split("\n")).toHaveLength(input.split("\n").length);
		expect(redactCrashSecretsPreservingLines('password="first-secret\nsecret-continuation')).toBe(
			'password="«redacted»\n«redacted»',
		);
	});

	it("redacts closed multiline quoted credential values followed by expressions", () => {
		const template = "database: sqlite\npassword=`first-secret\nsecret-continuation` + suffix";
		expect(redactCrashSecrets(template)).toBe("database: sqlite\npassword=`«redacted»\n«redacted»` + suffix");
		expect(redactCrashSecrets(template)).not.toContain("secret");
		expect(redactCrashSecretsPreservingLines(template)).toBe(
			"database: sqlite\npassword=`«redacted»\n«redacted»` + suffix",
		);
		expect(redactCrashSecretsPreservingLines(template)).not.toContain("secret");
		const quoted = 'database: sqlite\npassword="first-secret\nsecret-continuation" + suffix';
		expect(redactCrashSecrets(quoted)).toBe('database: sqlite\npassword="«redacted»\n«redacted»" + suffix');
		expect(redactCrashSecrets(quoted)).not.toContain("secret");
	});

	it("redacts standalone multiline quoted credentials without a colon", () => {
		const closed = 'password="first-secret\nsecret-continuation"';
		expect(redactCrashSecretsPreservingLines(closed)).toBe('password="«redacted»\n«redacted»"');
		expect(redactCrashSecretsPreservingLines(closed)).not.toContain("secret");
		expect(redactCrashSecretsPreservingLines(closed).split("\n")).toHaveLength(2);
	});

	it("masks complete credential containers without preserving a value-bearing first line", () => {
		const input = 'password={ note: "opaque-value-xyz", nested: {\n  enabled: true\n}}';
		const redacted = redactCrashSecretsPreservingLines(input);
		expect(redacted).not.toContain("opaque-value-xyz");
		expect(redacted).toContain("«redacted»");
		expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
	});

	it("preserves exact minimum-length redaction boundaries across all rules", () => {
		// Global minimum 4-char labeled assignments and containers
		expect(redactCrashSecrets("")).toBe("");
		expect(redactCrashSecrets("pw:")).toBe("pw:");
		expect(redactCrashSecrets("pw:x")).toBe("pw:«redacted»");
		expect(redactCrashSecrets("pw=x")).toBe("pw=«redacted»");
		expect(redactCrashSecrets("pw:[")).toBe("pw:«redacted»");
		expect(redactCrashSecrets("pw:{")).toBe("pw:«redacted»");

		// Labeled auth scheme minimum 10 chars (`pw:Basic a`)
		expect(redactCrashSecrets("pw:Basic a")).toBe("pw:«redacted»");
		// Bare auth scheme minimum 14 chars (`Basic 12345678`)
		expect(redactCrashSecrets("Basic 1234567")).toBe("Basic 1234567");
		expect(redactCrashSecrets("Basic 12345678")).toBe("«redacted-auth»");
		expect(redactCrashSecrets("bearer\u00a0abcdefgh")).toBe("«redacted-auth»");

		// Authorization header minimum 6 chars (`auth:a`) and cookie minimum 7 chars (`cookie:`)
		expect(redactCrashSecrets("auth:")).toBe("auth:");
		expect(redactCrashSecrets("auth:a")).toBe("auth:«redacted»");
		expect(redactCrashSecrets("cookie:")).toBe("cookie:«redacted»");

		// YAML block scalar minimum 7 chars (`pw:|\n a`), single-line untouched
		expect(redactCrashSecrets("pw:|")).toBe("pw:|");
		expect(redactCrashSecrets("pw:|\n a")).toBe("pw:|\n «redacted»");
		expect(redactCrashSecrets("pw:>\n\t1")).toBe("pw:>\n\t«redacted»");

		// URL basic-auth minimum 5 chars (`a://@`)
		expect(redactCrashSecrets("a://@")).toBe("a://«redacted-url-credential»@");
		expect(redactCrashSecrets("https://example.com/path")).toBe("https://example.com/path");

		// Vendor token exact boundaries (1 below threshold vs exact threshold)
		expect(redactCrashSecrets("sk-1234567")).toBe("sk-1234567");
		expect(redactCrashSecrets("sk-12345678")).toBe("«redacted-api-key»");
		expect(redactCrashSecrets("eyJ1234567.12345678.12345678")).toBe("eyJ1234567.12345678.12345678");
		expect(redactCrashSecrets("eyJ12345678.12345678.12345678")).toBe("«redacted-jwt»");
		expect(redactCrashSecrets(`ghp_${"a".repeat(15)}`)).toBe(`ghp_${"a".repeat(15)}`);
		expect(redactCrashSecrets(`ghp_${"a".repeat(16)}`)).toBe("«redacted-github-token»");
		expect(redactCrashSecrets(`github_pat_${"a".repeat(19)}`)).toBe(`github_pat_${"a".repeat(19)}`);
		expect(redactCrashSecrets(`github_pat_${"a".repeat(20)}`)).toBe("«redacted-github-token»");
		expect(redactCrashSecrets("xoxb-1234567")).toBe("xoxb-1234567");
		expect(redactCrashSecrets("xoxb-12345678")).toBe("«redacted-slack-token»");
		expect(redactCrashSecrets(`npm_${"a".repeat(19)}`)).toBe(`npm_${"a".repeat(19)}`);
		expect(redactCrashSecrets(`npm_${"a".repeat(20)}`)).toBe("«redacted-npm-token»");
		expect(redactCrashSecrets(`glpat-${"a".repeat(19)}`)).toBe(`glpat-${"a".repeat(19)}`);
		expect(redactCrashSecrets(`glpat-${"a".repeat(20)}`)).toBe("«redacted-gitlab-token»");
		expect(redactCrashSecrets(`sk_live_${"a".repeat(15)}`)).toBe(`sk_live_${"a".repeat(15)}`);
		expect(redactCrashSecrets(`sk_live_${"a".repeat(16)}`)).toBe("«redacted-api-key»");
		expect(redactCrashSecrets(`rk_test_${"a".repeat(16)}`)).toBe("«redacted-api-key»");
		expect(redactCrashSecrets(`hf_${"a".repeat(19)}`)).toBe(`hf_${"a".repeat(19)}`);
		expect(redactCrashSecrets(`hf_${"a".repeat(20)}`)).toBe("«redacted-api-key»");
		expect(redactCrashSecrets(`AIza${"A".repeat(34)}`)).toBe(`AIza${"A".repeat(34)}`);
		expect(redactCrashSecrets(`AIza${"A".repeat(35)}`)).toBe("«redacted-google-api-key»");
		expect(redactCrashSecrets("-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----")).toBe("«redacted-private-key»");
		for (const prefix of ["AKIA", "ASIA", "ABIA", "ACCA"]) {
			expect(redactCrashSecrets(`${prefix}${"A".repeat(15)}`)).toBe(`${prefix}${"A".repeat(15)}`);
			expect(redactCrashSecrets(`${prefix}${"A".repeat(16)}`)).toBe("«redacted-aws-key»");
		}

		// Session ID assignment (18 chars) and percent-encoded (20 chars)
		expect(redactCrashSecrets("sessionid=1234567")).toBe("sessionid=1234567");
		expect(redactCrashSecrets("sessionid=12345678")).toBe("sessionid=«redacted»");
		expect(redactCrashSecrets("session_id:12345678")).toBe("session_id:«redacted»");
		expect(redactCrashSecrets("session-id=12345678")).toBe("session-id=«redacted»");
		expect(redactCrashSecrets("sessionid%3D1234567")).toBe("sessionid%3D1234567");
		expect(redactCrashSecrets("sessionid%3D12345678")).toBe("sessionid%3D«redacted»");
		expect(redactCrashSecrets("session-manager: flushed 1234567890")).toBe("session-manager: flushed 1234567890");
	});

	it("resets stateful container regexes cleanly across consecutive calls and escaped backticks", () => {
		for (let i = 0; i < 4; i++) {
			expect(redactCrashSecrets('token=["secret-1","secret-2"] mySecret={a:1}')).toBe(
				"token=«redacted» mySecret=«redacted»",
			);
			expect(redactCrashSecrets("token=\\`secret value\\` myApiKey=\\`unclosed secret")).toBe(
				"token=\\`«redacted»\\` myApiKey=\\`«redacted»",
			);
		}
	});

	it("preserves v1 fingerprint rules for pw vs pwd aliases", () => {
		expect(redactCrashSecretsV1("pw=secret123")).toBe("pw=secret123");
		expect(redactCrashSecretsV1("pwd=secret123")).toBe("pwd=«redacted»");
		expect(redactCrashSecretsV1("userPw=secret123")).toBe("userPw=secret123");
		expect(redactCrashSecretsV1("userPwd=secret123")).toBe("userPwd=«redacted»");
		expect(redactCrashSecrets("pw=secret123")).toBe("pw=«redacted»");
		expect(redactCrashSecrets("userPw=secret123")).toBe("userPw=«redacted»");
	});

	it("matches the bare 40-char AWS secret key regex identically across edge cases and seeded inputs", () => {
		const edgeCases = [
			`${"/".padEnd(40, "A")}`,
			`${"A".repeat(39)}/`,
			`${"+".padEnd(40, "z")}`,
			`${"0".repeat(39)}+`,
			`${"a".repeat(20)}/${"b".repeat(19)}`, // 40 chars with /
			`${"a".repeat(20)}/${"b".repeat(18)}`, // 39 chars with /
			`${"a".repeat(20)}/${"b".repeat(20)}`, // 41 chars with /
			`${"a".repeat(40)}`, // 40-char pure alnum (SHA-like)
			`${"A".repeat(19)}/${"B".repeat(20)} ${"C".repeat(10)}+${"D".repeat(29)}`, // two adjacent keys
			`한${"A".repeat(19)}/${"B".repeat(20)}🙂`, // non-ASCII/surrogate boundaries
			`prefix/${"A".repeat(19)}+${"B".repeat(20)}/suffix`, // bounded by / inside run (>40)
			`prefix-${"A".repeat(19)}+${"B".repeat(20)}-suffix`, // bounded by - (exact 40)
			"packages/coding-agent/src/session/session-manager.ts",
		];
		for (const sample of edgeCases) {
			const expected = sample.replace(REFERENCE_BARE_AWS_SECRET_KEY_PATTERN, "«redacted-aws-key»");
			expect(redactCrashSecrets(sample)).toBe(expected);
		}

		// Deterministic LCG seeded differential check across 200 mixed inputs
		let state = 0x5eed1234;
		const nextInt = (max: number): number => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state % max;
		};
		const tokenChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+";
		const separators = [" ", "\n", "-", "_", ".", '"', "🙂", "한"];
		for (let trial = 0; trial < 200; trial++) {
			const parts: string[] = [];
			const segments = 1 + nextInt(5);
			for (let s = 0; s < segments; s++) {
				const len = nextInt(2) === 0 ? 38 + nextInt(5) : 1 + nextInt(25);
				let seg = "";
				for (let c = 0; c < len; c++) {
					const pick = nextInt(20);
					seg += pick === 0 ? "/" : pick === 1 ? "+" : tokenChars[nextInt(62)];
				}
				parts.push(seg);
				if (s + 1 < segments) parts.push(separators[nextInt(separators.length)]!);
			}
			const input = parts.join("");
			const expected = input.replace(REFERENCE_BARE_AWS_SECRET_KEY_PATTERN, "«redacted-aws-key»");
			expect(redactCrashSecrets(input)).toBe(expected);
		}
	});
});
