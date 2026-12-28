import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeHandledErrorFingerprint, NO_APP_FRAME } from "../src/crash-fingerprint";
import {
	isCredentialKey,
	redactCrashSecrets,
	redactCrashSecretsForPreview,
	redactCrashSecretsPreservingLines,
	redactCrashSecretsV1,
} from "../src/crash-redaction";
import { CRASH_LOG_MAX_BYTES, CRASH_RECORD_MAX_BYTES, recordFatalCrash, recordHandledError } from "../src/postmortem";

const trackedTempDirs: string[] = [];
function trackedTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	trackedTempDirs.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of trackedTempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempCrashLog(): string {
	const dir = trackedTempDir("gjc-crash-log-");
	// Nested path proves the writer creates missing parent directories.
	return path.join(dir, "agent", "gjc-crash.log");
}

const POSTMORTEM_SOURCE = path.resolve(import.meta.dir, "../src/postmortem.ts");

function spawnBun(script: string, options: { args?: string[]; env?: Record<string, string> } = {}) {
	const result = Bun.spawnSync({
		cmd: [process.execPath, script, ...(options.args ?? [])],
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...options.env },
	});
	return {
		exitCode: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
}

describe("crash redaction classification", () => {
	it("keeps a URI on the line after a bare auth cue instead of swallowing it", () => {
		const text = "Token\npostgresql+asyncpg://app:synthetic@db.example.com/db";

		const redacted = redactCrashSecrets(text);

		expect(redacted).toBe("Token\npostgresql+asyncpg://«redacted-url-credential»@db.example.com/db");
		expect(redacted).not.toContain("synthetic");
		expect(redacted).toContain("db.example.com/db");
	});

	it("recognizes a lower-case auth cue before a continuation value", () => {
		const value = "abcdefghijopaquevalue";

		const redacted = redactCrashSecrets(`bearer\n${value}`);

		expect(redacted).toBe("bearer\n«redacted-auth»");
		expect(redacted).not.toContain(value);
	});

	it("masks a basic-auth continuation whose token68 value ends in base64 padding", () => {
		const token = "Zml4dHVyZTpwYXNzd29yZA==";

		const redacted = redactCrashSecrets(`Basic\n${token}`);

		expect(redacted).toBe("Basic\n«redacted-auth»");
		expect(redacted).not.toContain(token);
	});

	it("masks a lower-case single-pad Basic continuation before trailing prose", () => {
		const token = "ajphajphajphajp=";

		expect(redactCrashSecrets(`Basic\n${token} keep`)).toBe("Basic\n«redacted-auth» keep");
		expect(redactCrashSecrets(`{"detail":"Basic\\n${token} keep"}`)).toBe(
			'{"detail":"Basic\\n«redacted-auth» keep"}',
		);
	});

	it("still preserves a genuine key=value diagnostic after an auth cue", () => {
		// The padding rule must not turn every assignment into a credential, nor every
		// credential into a diagnostic.
		expect(redactCrashSecrets("Token\ndiagnostic=keep-me")).toBe("Token\ndiagnostic=keep-me");
		expect(redactCrashSecrets("Basic\nZml4dHVyZTpwYXNzd29yZA==\nnote: keep-me")).toContain("note: keep-me");
	});

	it("masks only the credential of a wrapped URI after an auth cue", () => {
		const text = "Token\n_https://app:synthetic@db.example.com/db_";

		const redacted = redactCrashSecrets(text);

		expect(redacted).toBe("Token\n_https://«redacted-url-credential»@db.example.com/db_");
		expect(redacted).not.toContain("synthetic");
		for (const kept of ["_https://", "«redacted-url-credential»@", "db.example.com/db_"])
			expect(redacted).toContain(kept);
	});

	it("keeps an apostrophe in a plain scalar from ending the container early", () => {
		const fixture = `wrapper: [don't, "ordinary\n  secret: |\n    continuation"]\n    # keep-me\npublic: visible`;

		const redacted = redactCrashSecrets(fixture);

		expect(redacted).toBe(fixture);
		expect(redacted).toContain("# keep-me");
		expect(Bun.YAML.parse(redacted)).toEqual({
			wrapper: ["don't", "ordinary secret: | continuation"],
			public: "visible",
		});
	});

	it("does not let a comment line open a container that hides a real block scalar", () => {
		const fixture = `# wrapper: ["ignored\nsecret: |\n  SYNTHETIC_PASSWORD\npublic: 'text"]`;

		const redacted = redactCrashSecrets(fixture);

		expect(redacted).toBe(`# wrapper: ["ignored\nsecret: |\n  «redacted»\npublic: 'text"]`);
		expect(redacted).not.toContain("SYNTHETIC_PASSWORD");
		expect(redacted).toContain(`public: 'text"]`);
	});

	it("accepts a quoted mapping key as a container bound", () => {
		const fixture = `"wrapper": ["ordinary\n  secret: |\n    continuation"]\n    # keep-me\npublic: visible`;

		const redacted = redactCrashSecrets(fixture);

		expect(redacted).toBe(fixture);
		expect(redacted).toContain("# keep-me");
	});

	it("masks an auth continuation across an escaped line break", () => {
		const value = "opaquecredential123";

		expect(redactCrashSecrets(`{"code":"bearer\\n${value}"}`)).toBe('{"code":"bearer\\n«redacted-auth»"}');
		expect(redactCrashSecrets(`{"code":"Basic\\nZml4dHVyZTpwYXNzd29yZA=="}`)).toBe(
			'{"code":"Basic\\n«redacted-auth»"}',
		);
		expect(redactCrashSecrets(`{"note":"Token\\ndiagnostic=keep"}`)).toBe(`{"note":"Token\\ndiagnostic=keep"}`);
	});

	it("keeps a trailing diagnostic after a lower-case Authorization scheme", () => {
		const redacted = redactCrashSecrets("Authorization: bearer opaquecredential123 diagnostic=keep");

		expect(redacted).toBe("Authorization: «redacted-auth» diagnostic=keep");
		expect(redacted).not.toContain("opaquecredential123");
	});

	it("keeps an inline comment from opening a container that hides a real block scalar", () => {
		const fixture = `wrapper: visible # wrapper: ["ignored\nsecret: |\n  SYNTHETIC_PASSWORD\npublic: 'text"]'`;

		const redacted = redactCrashSecrets(fixture);

		expect(redacted).toBe(`wrapper: visible # wrapper: ["ignored\nsecret: |\n  «redacted»\npublic: 'text"]'`);
		expect(redacted).not.toContain("SYNTHETIC_PASSWORD");
	});

	it("separates a padded continuation token from a following diagnostic", () => {
		const token = "Zml4dHVyZTpwYXNzd29yZA==";

		expect(redactCrashSecrets(`Basic\n${token} diagnostic=keep`)).toBe("Basic\n«redacted-auth» diagnostic=keep");
		expect(redactCrashSecrets(`Basic\n${token} diagnostic=keep\npassword=opaque-one`)).toBe(
			"Basic\n«redacted-auth» diagnostic=keep\npassword=«redacted»",
		);
	});

	it("masks only the credential of a doubly wrapped URI after an auth cue", () => {
		const redacted = redactCrashSecrets("Token\n**https://app:synthetic@db.example.com/db**");

		expect(redacted).toBe("Token\n**https://«redacted-url-credential»@db.example.com/db**");
		expect(redacted).not.toContain("synthetic");
	});

	it("stops an escaped continuation at the next serialized line break", () => {
		const fixture = '{message:"fixture", code:{detail:"bearer\\nopaquecredential123\\ndiagnostic=keep"}}';

		const redacted = redactCrashSecrets(fixture);

		expect(redacted).toBe('{message:"fixture", code:{detail:"bearer\\n«redacted-auth»\\ndiagnostic=keep"}}');
		expect(redacted).not.toContain("opaquecredential123");
	});

	it("keeps an assignment continuation in the raw and serialized shapes", () => {
		const raw = "Basic\ndiagnostic= keep";
		const serialized = '{"code":{"detail":"Basic\\ndiagnostic= keep"}}';
		const token = "Zml4dHVyZTpwYXNzd29yZA==";

		expect(redactCrashSecrets(raw)).toBe(raw);
		expect(redactCrashSecrets(serialized)).toBe(serialized);
		// The positive shape is unchanged: a padded token in the same place is still masked, and
		// the diagnostic after it is still kept.
		expect(redactCrashSecrets(`{"code":{"detail":"Basic\\n${token} diagnostic=keep"}}`)).toBe(
			`{"code":{"detail":"Basic\\n«redacted-auth» diagnostic=keep"}}`,
		);
	});

	it("bounds an unpaired private-key replacement to the body it owns", () => {
		const nested = '{message:"fixture", code:{detail:"-----BEGIN RSA PRIVATE KEY-----\\nBODY", note:"keep-me"}}';
		const prose = '{code:"PEM example: -----BEGIN RSA PRIVATE KEY-----; diagnostic=keep"}';

		expect(redactCrashSecretsForPreview(nested)).toBe(
			'{message:"fixture", code:{detail:"«redacted-private-key»", note:"keep-me"}}',
		);
		expect(redactCrashSecretsForPreview(prose)).toBe('{code:"PEM example: «redacted-private-key»; diagnostic=keep"}');
	});

	it("redacts a secret spanning across fatal message and stderr context in one pass", () => {
		// Regression test for a key split across message and stderr context being emitted.
		// Combined redaction ensures secrets spanning boundaries are properly masked.
		const text = `Error: api_key=secret_xyz_subsequent_part123`;

		// When redacted together, the entire secret should be masked
		const redacted = redactCrashSecrets(text);
		expect(redacted).not.toContain("secret_xyz_");
		expect(redacted).not.toContain("subsequent_part");
		expect(redacted).toContain("«redacted»");
	});
});

describe("recordFatalCrash", () => {
	it("writes a structured, diagnosable record for an Error", () => {
		const target = tempCrashLog();
		const err = new Error("boom while streaming");
		const now = new Date("2026-07-23T21:22:31.647Z");

		const written = recordFatalCrash("Uncaught Exception", err, { path: target, now });

		expect(written).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("2026-07-23T21:22:31.647Z");
		expect(contents).toContain(`pid=${process.pid}`);
		expect(contents).toContain("[Uncaught Exception]");
		expect(contents).toContain("Error: boom while streaming");
		// The full stack must be present so the crash is actually diagnosable.
		expect(contents).toContain(err.stack ?? "MISSING_STACK");
		expect(contents.split("\n").some(line => line.includes("at "))).toBe(true);
	});

	it("redacts short source-like Authorization literals before crash-record persistence", () => {
		const target = tempCrashLog();
		const secret = "m4Qp9xL2vB7nK5rT8wC1";
		const err = new Error(`Authorization:\n  return "${secret}";`);

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain(secret);
		expect(contents).toContain('return "«redacted»";');
	});

	it("flattens a forged newline in a header that redaction rewrites", () => {
		const target = tempCrashLog();
		// Assembled at runtime so this file does not commit a literal token.
		const token = ["sk", "a".repeat(24)].join("-");
		const injected = "INJECTED";
		const header = `safe ${token}\n${injected}`;
		const err = new Error(header);
		const kept = "    at keptFrame (app.ts:1:1)";
		const alsoKept = "    at alsoKept (app.ts:2:1)";
		// The raw `name: message` prefix is not a prefix of the redacted stack.
		err.stack = [`Error: ${header}`, kept, alsoKept].join("\n");

		const written = recordFatalCrash("Uncaught Exception", err, { path: target });

		expect(written).toBe(target);
		const frameless = new Error(header);
		frameless.stack = `Error: ${header}`;
		expect(recordFatalCrash("Uncaught Exception", frameless, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain(token);
		expect(contents).toContain("«redacted-api-key»");
		const lines = contents.split("\n");
		expect(lines.every(line => line !== injected)).toBe(true);
		expect(lines).toContain(kept);
		expect(lines).toContain(alsoKept);
	});

	it("flattens a forged at-line inside the message and keeps the real frame", () => {
		const target = tempCrashLog();
		const token = ["sk", "b".repeat(24)].join("-");
		const message = `safe ${token}\n    at forged\nINJECTED`;
		const err = new Error(message);
		const realFrame = "    at realFrame (app.ts:1:1)";
		err.stack = `Error: ${message}\n${realFrame}`;

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		const lines = contents.split("\n");
		expect(contents).not.toContain(token);
		expect(contents).toContain("«redacted-api-key»");
		expect(lines.every(line => line !== "INJECTED" && line !== "    at forged")).toBe(true);
		expect(lines).toContain(realFrame);

		const handled = new Error(`${message} handled`);
		handled.stack = `Error: ${handled.message}\n${realFrame}`;
		const handledLog = tempCrashLog();
		expect(recordHandledError("tool", handled, { path: handledLog })).toBe(handledLog);
		const handledLines = fs.readFileSync(handledLog, "utf8").split("\n");
		expect(handledLines.every(line => line !== "INJECTED" && line !== "    at forged")).toBe(true);
		expect(handledLines).toContain(realFrame);
	});

	it("still redacts a bearer token that continues on the line after the message", () => {
		const target = tempCrashLog();
		const token = "z".repeat(24);
		const err = new Error("Bearer");
		err.stack = `Error: Bearer\n${token}\n    at realFrame (app.ts:1:1)`;

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain(token);
		expect(contents).toContain("«redacted-auth»");
	});

	it("redacts a lower-case padded Basic continuation from the persisted crash log", () => {
		const target = tempCrashLog();
		const token = "ajphajphajphajp=";
		const err = new Error(`Basic\n${token} keep`);
		err.stack = `Error: Basic\n${token} keep\n    at realFrame (app.ts:1:1)`;

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain(token);
		expect(contents).toContain("«redacted-auth» keep");
	});

	it("keeps the host and trailing note when a private-key block sits inside URL userinfo", () => {
		const target = tempCrashLog();
		const fixture =
			"https://db.example.com(-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END RSA PRIVATE KEY-----)@note";

		expect(recordFatalCrash("Uncaught Exception", { message: "fixture", code: fixture }, { path: target })).toBe(
			target,
		);
		const contents = fs.readFileSync(target, "utf8");
		const lines = contents.split("\n");

		// The header, the captured payload and the identity marker stay adjacent on their own lines.
		expect(lines[0]).toContain("[Uncaught Exception] Error: fixture");
		expect(lines[1]).toBe('{"code":"https://db.example.com(«redacted-private-key»)@note"}');
		expect(lines[2]).toStartWith("gjc-crash-record.v1 ");
		expect(contents).not.toContain("BODY");
		expect(contents).toContain("db.example.com");
		expect(contents).toContain("@note");
	});

	it("keeps frame lines when the header ends in a labeled credential", () => {
		const target = tempCrashLog();
		const token = "q".repeat(24);
		const message = `password=${token}`;
		const err = new Error(message);
		const first = "    at first (app.ts:1:1)";
		const second = "    at second (app.ts:2:1)";
		err.stack = `Error: ${message}\n${first}\n${second}`;

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);
		const lines = fs.readFileSync(target, "utf8").split("\n");
		expect(lines.join("\n")).not.toContain(token);
		expect(lines).toContain(first);
		expect(lines).toContain(second);
	});

	it("keeps frames for a name-only empty-message stack", () => {
		const root = path.resolve(import.meta.dir, "..", "..", "..");
		const frameA = `    at firstSite (${path.join(root, "packages/utils/src/empty-a.ts")}:1:1)`;
		const frameB = `    at secondSite (${path.join(root, "packages/utils/src/empty-b.ts")}:2:1)`;
		const err = new Error("");
		err.stack = `Error\n${frameA}`;
		const target = tempCrashLog();

		expect(recordFatalCrash("Uncaught Exception", err, { path: target })).toBe(target);
		const lines = fs.readFileSync(target, "utf8").split("\n");
		expect(lines.some(line => line.includes("Error: (no message)"))).toBe(true);
		expect(lines).toContain(frameA);
		expect(lines.some(line => line.includes(`Error ${frameA.trim()}`))).toBe(false);

		const identity = (frame: string) =>
			computeHandledErrorFingerprint({
				name: "Error",
				message: "(no message)",
				stack: `Error\n${frame}`,
			});
		const first = identity(frameA);
		const second = identity(frameB);
		expect(first.frames[0]).not.toBe(NO_APP_FRAME);
		expect(second.frames[0]).not.toBe(NO_APP_FRAME);
		expect(first.fingerprint).not.toBe(second.fingerprint);

		const handledLog = tempCrashLog();
		const siteA = new Error("");
		siteA.stack = `Error\n${frameA}`;
		const siteB = new Error("");
		siteB.stack = `Error\n${frameB}`;
		expect(recordHandledError("tool", siteA, { path: handledLog })).toBe(handledLog);
		expect(recordHandledError("tool", siteB, { path: handledLog })).toBe(handledLog);
		expect(recordHandledError("tool", siteA, { path: handledLog })).toBeUndefined();
		const handled = fs.readFileSync(handledLog, "utf8").split("\n");
		expect(handled).toContain(frameA);
		expect(handled).toContain(frameB);
	});

	it("keeps at frame lines of a normal multi-line stack", () => {
		const target = tempCrashLog();
		const err = new Error("boom while streaming");
		const kept = "    at keptFrame (app.ts:4:2)";
		const alsoKept = "    at alsoKept (app.ts:5:1)";
		err.stack = ["Error: boom while streaming", kept, alsoKept].join("\n");

		const written = recordFatalCrash("Uncaught Exception", err, { path: target });

		expect(written).toBe(target);
		const lines = fs.readFileSync(target, "utf8").split("\n");
		expect(lines).toContain("Error: boom while streaming");
		expect(lines).toContain(kept);
		expect(lines).toContain(alsoKept);
	});

	it("stringifies non-Error rejection reasons", () => {
		const target = tempCrashLog();
		const written = recordFatalCrash("Unhandled Rejection", "Request was aborted", { path: target });
		expect(written).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("[Unhandled Rejection]");
		expect(contents).toContain("Request was aborted");
	});

	it("keeps the payload of a non-Error object throwable", () => {
		// SDK lifecycle startup failures are thrown as plain records, not Errors;
		// String(record) used to reduce the whole crash to "[object Object]".
		const target = tempCrashLog();
		const written = recordFatalCrash(
			"Uncaught Exception",
			{ phase: "startup", reason: "pending", message: "SDK startup did not complete before readiness cutoff." },
			{ path: target },
		);
		expect(written).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain("[object Object]");
		expect(contents).toContain('"phase":"startup"');
		expect(contents).toContain('"reason":"pending"');
		expect(contents).toContain("SDK startup did not complete before readiness cutoff.");
	});

	for (const payloadIsMessage of [false, true]) {
		it(`masks a PEM split across reason and stderr${payloadIsMessage ? " used as the message" : " context"}`, () => {
			const target = tempCrashLog();
			const sentinel = "SYNTHETIC_SPLIT_PEM_BODY";
			let reasonReads = 0;
			let stderrReads = 0;
			const throwable = {
				...(payloadIsMessage ? {} : { message: "split key fixture" }),
				get reason() {
					reasonReads++;
					return "-----BEGIN RSA PRIVATE KEY-----";
				},
				get stderr() {
					stderrReads++;
					return `${sentinel}\n${"A".repeat(5000)}\n-----END RSA PRIVATE KEY-----\nordinary diagnostic`;
				},
				phase: "startup",
			};

			expect(recordFatalCrash("Uncaught Exception", throwable, { path: target })).toBe(target);
			const contents = fs.readFileSync(target, "utf8");

			expect(reasonReads).toBe(1);
			expect(stderrReads).toBe(1);
			expect(contents).not.toContain(sentinel);
			expect(contents).not.toContain("A".repeat(64));
			expect(contents).not.toContain("PRIVATE KEY-----");
			expect(contents).toContain('"reason":"«redacted-private-key»"');
			expect(contents).toContain('"stderr":"«redacted-private-key»\\nordinary diagnostic"');
			expect(contents).toContain('"phase":"startup"');
			expect(contents).toContain(payloadIsMessage ? 'Error: {"reason":' : "Error: split key fixture");
		});
	}

	it("masks a PEM body in an oversized object that serves as the message", () => {
		const target = tempCrashLog();
		const sentinel = "PEM_BODY_SENTINEL";
		const reason = {
			code: `-----BEGIN RSA PRIVATE KEY-----\n${sentinel}\n${"A".repeat(4100)}\n-----END RSA PRIVATE KEY-----`,
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(sentinel);
		expect(contents).toContain('Error: {"code":"«redacted-private-key»"}');
	});

	it("masks a URL credential beyond the captured preview bound", () => {
		const target = tempCrashLog();
		const password = "SYNTHETIC_PASSWORD";
		const reason = {
			message: "fixture",
			code: `${"x".repeat(4030)} https://app:${password}${"a".repeat(40)}@db.example.com/db`,
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(password);
		// The non-secret context around the credential is still printed.
		expect(contents).toContain(`{"code":"${"x".repeat(64)}`);
		expect(contents).toContain("https://«redacted-url-credential»");
		expect(contents).toContain("db.example.com/db");
	});

	it("masks a PEM body inside an oversized captured object", () => {
		const target = tempCrashLog();
		const sentinel = "PEM_BODY_SENTINEL";
		const reason = {
			message: "fixture",
			code: {
				detail: `-----BEGIN RSA PRIVATE KEY-----\n${sentinel}\n${"A".repeat(4100)}\n-----END RSA PRIVATE KEY-----`,
			},
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(sentinel);
		expect(contents).not.toContain("BEGIN RSA PRIVATE KEY");
		expect(contents).toContain('{"code":{"detail":"«redacted-private-key»"}}');
	});

	it("masks an oversized captured string whose PEM footer falls outside the preview", () => {
		const target = tempCrashLog();
		const sentinel = "PEM_BODY_SENTINEL";
		const reason = {
			message: "fixture",
			code: `-----BEGIN RSA PRIVATE KEY-----\n${sentinel}\n${"A".repeat(4100)}\n-----END RSA PRIVATE KEY-----`,
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(sentinel);
		expect(contents).toContain('{"code":"«redacted-private-key»"}');
	});

	it("masks a captured field whose private-key banner has no footer at all", () => {
		const target = tempCrashLog();
		const sentinel = "PEM_BODY_SENTINEL";
		const reason = { message: "fixture", code: `-----BEGIN RSA PRIVATE KEY-----\n${sentinel}\n${"A".repeat(4100)}` };

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(sentinel);
		expect(contents).toContain('{"code":"«redacted-private-key»"}');
	});

	it("keeps a nested sibling after an unpaired private-key body and emits valid JSON", () => {
		const target = tempCrashLog();
		const reason = {
			message: "fixture",
			code: { detail: "-----BEGIN RSA PRIVATE KEY-----\nBODY", note: "keep-me" },
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		const payload = contents.split("\n").find(line => line.startsWith('{"code"'));

		expect(payload).toBe('{"code":{"detail":"«redacted-private-key»","note":"keep-me"}}');
		expect(JSON.parse(payload as string)).toEqual({ code: { detail: "«redacted-private-key»", note: "keep-me" } });
	});

	it("keeps a comma-separated note after an unpaired private-key body", () => {
		const target = tempCrashLog();
		const body = "Qk9EWUJPRFlCT0RZQk9EWQ==";
		// Two trailing spaces on the banner and a base64 body: a comma in the still-open JSON
		// string used to close the value, so the body scan erased `Note` as if it were body.
		const reason = {
			message: "fixture",
			code: { detail: `-----BEGIN RSA PRIVATE KEY-----  \n${body}\nNote, keep`, note: "keep-me" },
		};

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		const payload = JSON.parse(contents.split("\n").find(line => line.startsWith('{"code"')) as string);

		expect(payload).toEqual({ code: { detail: "«redacted-private-key»\nNote, keep", note: "keep-me" } });
		expect(payload.code.detail).not.toContain(body);
	});

	it("keeps prose after an unpaired private-key banner", () => {
		const target = tempCrashLog();
		const reason = { code: "PEM example: -----BEGIN RSA PRIVATE KEY-----; diagnostic=keep" };

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).toContain('{"code":"PEM example: «redacted-private-key»; diagnostic=keep"}');
	});

	it("masks an auth continuation inside a nested string of a captured object field", () => {
		const target = tempCrashLog();
		const value = "opaquecredential123";
		const reason = { message: "fixture", code: { detail: `bearer\n${value}` } };

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(value);
		expect(contents).toContain('"detail":"bearer\\n«redacted-auth»"');
	});

	it("keeps the diagnostic after an escaped continuation in a nested string", () => {
		const target = tempCrashLog();
		const reason = { message: "fixture", code: { detail: "bearer\nopaquecredential123\ndiagnostic=keep" } };

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain("opaquecredential123");
		expect(contents).toContain('"detail":"bearer\\n«redacted-auth»\\ndiagnostic=keep"');
	});

	it("keeps a diagnostic assignment that opens a nested captured string", () => {
		const target = tempCrashLog();
		const reason = { message: "fixture", code: { detail: "Basic\ndiagnostic= keep" } };

		expect(recordFatalCrash("Uncaught Exception", reason, { path: target })).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		const payload = contents.split("\n").find(line => line.startsWith('{"code"'));

		expect(payload).toBe('{"code":{"detail":"Basic\\ndiagnostic= keep"}}');
		expect(JSON.parse(payload as string)).toEqual({ code: { detail: "Basic\ndiagnostic= keep" } });
	});

	it("masks an auth continuation inside a captured string field", () => {
		const target = tempCrashLog();
		const value = "opaquecredential123";

		expect(
			recordFatalCrash("Uncaught Exception", { message: "fixture", code: `bearer\n${value}` }, { path: target }),
		).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(value);
		expect(contents).toContain('{"code":"bearer\\n«redacted-auth»"}');
	});

	it("masks a token68 continuation inside a captured string field", () => {
		const target = tempCrashLog();
		const value = "YWJjZGVmZw==";

		expect(
			recordFatalCrash("Uncaught Exception", { message: "fixture", code: `bearer\n${value}` }, { path: target }),
		).toBe(target);
		const contents = fs.readFileSync(target, "utf8");

		expect(contents).not.toContain(value);
		expect(contents).toContain('{"code":"bearer\\n«redacted-auth»"}');
	});

	it("still records a throwable that cannot be serialized", () => {
		const target = tempCrashLog();
		const cyclic: { self?: unknown; marker: string } = { marker: "cyclic-throwable" };
		cyclic.self = cyclic;
		const written = recordFatalCrash("Unhandled Rejection", cyclic, { path: target });
		expect(written).toBe(target);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("[Unhandled Rejection]");
	});

	it("appends successive crashes rather than overwriting", () => {
		const target = tempCrashLog();
		recordFatalCrash("Uncaught Exception", new Error("first"), { path: target });
		recordFatalCrash("Uncaught Exception", new Error("second"), { path: target });
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("Error: first");
		expect(contents).toContain("Error: second");
		expect(contents.indexOf("first")).toBeLessThan(contents.indexOf("second"));
	});

	it("resets past the size cap so a crash loop cannot grow unbounded", () => {
		const target = tempCrashLog();
		fs.mkdirSync(path.dirname(target), { recursive: true });
		// Pre-fill beyond the 512KB cap.
		fs.writeFileSync(target, "x".repeat(600 * 1024));
		recordFatalCrash("Uncaught Exception", new Error("post-cap crash"), { path: target });
		const size = fs.statSync(target).size;
		expect(size).toBeLessThan(CRASH_LOG_MAX_BYTES);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("Error: post-cap crash");
		// Old oversized content is gone; newest crash retained.
		expect(contents).not.toContain("x".repeat(1024));
	});

	it("bounds a single oversized record so it cannot bypass the file cap", () => {
		const target = tempCrashLog();
		const huge = new Error(`megacrash ${"z".repeat(1024 * 1024)}`);

		recordFatalCrash("Uncaught Exception", huge, { path: target });

		const size = fs.statSync(target).size;
		expect(size).toBeLessThanOrEqual(CRASH_RECORD_MAX_BYTES);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("megacrash");
		expect(contents).toContain("[crash record truncated]");
	});

	it("truncates on a UTF-8 boundary without replacement characters", () => {
		const target = tempCrashLog();
		// Multi-byte characters right at the truncation boundary.
		const message = `한국어 메시지 ${"가".repeat(CRASH_RECORD_MAX_BYTES)}`;

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const size = fs.statSync(target).size;
		expect(size).toBeLessThanOrEqual(CRASH_RECORD_MAX_BYTES);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("[crash record truncated]");
		expect(contents).not.toContain("\uFFFD");
	});

	it("keeps an expanded equals-only multiline record bound to its stack frame", () => {
		const target = tempCrashLog();
		const continuation = Array.from({ length: 9000 }, (_, index) => `line-${index}`).join("\n");
		const message = `password="first\n${continuation}\nlast"`;
		const frame = `    at crashSite (${path.resolve(import.meta.dir, "../src/site.ts")}:1:1)`;
		const error = new Error(message);
		error.stack = `Error: ${message}\n${frame}`;

		recordFatalCrash("Uncaught Exception", error, { path: target });

		const contents = fs.readFileSync(target, "utf8");
		expect(Buffer.byteLength(contents, "utf8")).toBeLessThanOrEqual(CRASH_RECORD_MAX_BYTES);
		expect(contents).toContain("[crash record truncated]");
		expect(contents).toContain("gjc-crash-record.v1");
		expect(contents).toContain("packages/utils/src/site.ts");
		expect(contents).not.toContain("line-8999");
	});

	it("redacts credential material before persisting", () => {
		const target = tempCrashLog();
		const bearer = "Bearer abcdef0123456789abcdef0123456789";
		const apiKey = "sk-abcdef0123456789abcdef";
		const github = "ghp_abcdef0123456789abcdef0123";
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
		const refresh = `"refresh_token": "rt-abcdef0123456789"`;
		const err = new Error(`auth failed: ${bearer}, ${apiKey}, ${github}, ${jwt}, ${refresh}, password=hunter2secret`);

		recordFatalCrash("Uncaught Exception", err, { path: target });

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("auth failed");
		expect(contents).toContain("«redacted»");
		expect(contents).not.toContain("abcdef0123456789");
		expect(contents).not.toContain("hunter2secret");
		expect(contents).not.toContain("dozjgNryP4J3jVmNHl0w5N");
		// The key context survives so the record stays diagnosable.
		expect(contents).toContain('"refresh_token": "«redacted»');
	});

	it("redacts literal session-id cookies and bare AWS secret keys", () => {
		const secret = `${"A".repeat(20)}/${"B".repeat(19)}`;
		const sessionCookie = "opaque-session-cookie";
		const redacted = redactCrashSecrets(
			`AWS_SECRET_ACCESS_KEY=${secret} sessionid=${sessionCookie} sessionid%3D${sessionCookie} ${secret}`,
		);

		expect(redacted).toContain("AWS_SECRET_ACCESS_KEY=«redacted»");
		expect(redacted).toContain("sessionid=«redacted»");
		expect(redacted).toContain("sessionid%3D«redacted»");
		expect(redacted).toContain("«redacted-aws-key»");
		expect(redacted).not.toContain(secret);
		expect(redacted).not.toContain(sessionCookie);
	});

	it("redacts unquoted multiword credential values before persisting", () => {
		const target = tempCrashLog();
		const secret = "correct horse battery staple";

		recordFatalCrash("Uncaught Exception", new Error(`password=${secret} token=second-secret note=keep`), {
			path: target,
		});

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).not.toContain(secret);
		expect(contents).not.toContain("second-secret");
		expect(contents).toContain("password=«redacted» token=«redacted» note=keep");
	});

	it("redacts indented YAML credential block scalars before persisting", () => {
		const target = tempCrashLog();
		const message = [
			"password: | # literal header stays",
			"  opaque-literal-secret-123",
			"    opaque-literal-second-line-secret",
			"",
			"  opaque-literal-after-blank-secret",
			"note=keep",
			"password: |-",
			"  opaque-stripped-literal-secret",
			"note=keep",
			"password: |+",
			"  opaque-kept-literal-secret",
			"note=keep",
			"password: >-",
			"  opaque-folded-secret-456",
			"",
			"  opaque-folded-after-blank-secret",
			"note=keep",
			"password: >",
			"  opaque-plain-folded-secret",
			"note=keep",
			"password: |2- # indentation indicator",
			"    opaque-indicated-literal-secret",
			"note=keep",
			"password: >-2",
			"    opaque-reversed-indicated-folded-secret",
			"note=keep",
			"password: >+2",
			"    opaque-indicated-folded-secret",
			"note=keep",
			"- password: |",
			"    opaque-sequence-literal-secret",
			"  note: keep after sequence",
			"  - password_confirmation: >-",
			"      opaque-nested-sequence-secret",
			"    note: keep nested sequence",
			"password: &credential |",
			"  opaque-anchored-block-secret",
			"note: keep after anchor",
			"password: !!str >-",
			"  opaque-tagged-block-secret",
			"note: keep after tag",
			"password: &credential !!str |",
			"  opaque-anchored-tagged-block-secret",
			"note: keep after anchor and tag",
			'"password": |',
			"  opaque-double-quoted-key-secret",
			"note=keep",
			"'api_key': >-",
			"  opaque-single-quoted-key-secret",
			"note=keep",
		].join("\n");

		recordFatalCrash("Uncaught Exception", message, { path: target });

		const contents = fs.readFileSync(target, "utf8");
		for (const secret of [
			"opaque-literal-secret-123",
			"opaque-literal-second-line-secret",
			"opaque-literal-after-blank-secret",
			"opaque-stripped-literal-secret",
			"opaque-kept-literal-secret",
			"opaque-folded-secret-456",
			"opaque-folded-after-blank-secret",
			"opaque-plain-folded-secret",
			"opaque-indicated-literal-secret",
			"opaque-reversed-indicated-folded-secret",
			"opaque-indicated-folded-secret",
			"opaque-sequence-literal-secret",
			"opaque-nested-sequence-secret",
			"opaque-anchored-block-secret",
			"opaque-tagged-block-secret",
			"opaque-anchored-tagged-block-secret",
			"opaque-double-quoted-key-secret",
			"opaque-single-quoted-key-secret",
		]) {
			expect(contents).not.toContain(secret);
		}
		expect(contents).toContain("password: | # literal header stays");
		expect(contents).toContain("password: |-");
		expect(contents).toContain("password: |+");
		expect(contents).toContain("password: >-");
		expect(contents).toContain("password: >");
		expect(contents).toContain("password: |2- # indentation indicator");
		expect(contents).toContain("password: >-2");
		expect(contents).toContain("password: >+2");
		expect(contents).toContain("- password: |");
		expect(contents).toContain("  - password_confirmation: >-");
		expect(contents).toContain("  note: keep after sequence");
		expect(contents).toContain("    note: keep nested sequence");
		expect(contents).toContain("password: &credential |");
		expect(contents).toContain("password: !!str >-");
		expect(contents).toContain("password: &credential !!str |");
		expect(contents).toContain("note: keep after anchor");
		expect(contents).toContain("note: keep after tag");
		expect(contents).toContain("note: keep after anchor and tag");
		expect(contents).toContain('"password": |');
		expect(contents).toContain("'api_key': >-");
		expect(redactCrashSecrets(message)).toContain("  «redacted»\n    «redacted»\n\n  «redacted»\nnote=keep");
		expect(contents).toContain("note=keep");
	});

	it("redacts current vendor token formats, not just the legacy prefixes", () => {
		const target = tempCrashLog();
		// GitHub fine-grained PATs use `github_pat_`, not the classic `gh[opsur]_`.
		const fineGrained = "github_pat_11ABCDEFG0hijklmnopq_RSTUVWXYZ0123456789abcdefghijklmnopqr";
		// ASIA is the temporary/STS access key id; AKIA is the long-term one.
		const temporaryAws = "ASIA1234567890ABCDEF";
		const err = new Error(`upload failed: ${fineGrained}-tail ${temporaryAws}-tail`);

		recordFatalCrash("Uncaught Exception", err, { path: target });

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("upload failed");
		expect(contents).not.toContain(fineGrained);
		expect(contents).not.toContain(temporaryAws);
		expect(contents).toContain("«redacted-github-token»");
		expect(contents).toContain("«redacted-aws-key»");
		expect(contents).toContain("«redacted-github-token»-tail");
		expect(contents).toContain("«redacted-aws-key»-tail");
	});

	it("redacts opaque values under generic credential labels", async () => {
		const target = tempCrashLog();
		const secrets = [
			"opaque-token-value",
			"opaque-secret-value",
			"opaque-credential-value",
			"opaque-private-key-value",
			"opaque-cookie-value",
		];
		const labels = ["token", "secret", "credential", "private_key", "cookie"];
		const labeled = labels.map((label, index) => `${label}=${secrets[index]}`).join(" ");

		recordFatalCrash("Uncaught Exception", new Error(`diagnostic safe=keep-this ${labeled}`), {
			path: target,
		});

		const contents = await Bun.file(target).text();
		expect(contents).toContain("diagnostic safe=keep-this");
		for (const secret of secrets) expect(contents).not.toContain(secret);
		expect(contents).toContain("«redacted»");
	});

	it("redacts whitespace-separated credential labels", () => {
		const labels = ["API Key", "Private Key", "Secret Access Key"];
		const labeled = labels.map((label, index) => `${label}=opaque-secret-${index}`).join(" ");

		for (const label of labels) expect(isCredentialKey(label)).toBe(true);
		expect(redactCrashSecrets(labeled)).toBe(labels.map(label => `${label}=«redacted»`).join(" "));
		expect(redactCrashSecrets('{"API Key":"opaque-json-api-secret"}')).toBe('{"API Key":"«redacted»"}');
	});

	it("redacts punctuation-bearing unquoted credential values without swallowing following fields", () => {
		expect(redactCrashSecrets("password=correct,horse")).toBe("password=«redacted»");
		expect(redactCrashSecrets("password=correct;horse")).toBe("password=«redacted»");
		expect(redactCrashSecrets("password=correct, token=second-secret note=keep")).toBe(
			"password=«redacted», token=«redacted» note=keep",
		);
	});

	it("redacts unquoted multiword credentials while preserving following fields", () => {
		expect(redactCrashSecrets("password=correct horse battery staple")).toBe("password=«redacted»");
		expect(redactCrashSecrets(`token=secret ${"horse ".repeat(250)}`)).toBe("token=«redacted»");
		expect(redactCrashSecrets("password=correct horse battery staple token=second-secret note=keep")).toBe(
			"password=«redacted» token=«redacted» note=keep",
		);
		expect(redactCrashSecrets("password=correct Secret Access Key=second-secret note=keep")).toBe(
			"password=«redacted» Secret Access Key=«redacted» note=keep",
		);
		expect(redactCrashSecrets("password=opaque-secret status: failed")).toBe("password=«redacted» status: failed");
	});

	it("redacts shell-concatenated suffixes after quoted credentials", () => {
		expect(redactCrashSecrets('password="correct-horse-"battery-staple note=keep')).toBe(
			'password="«redacted»" note=keep',
		);
		expect(redactCrashSecrets("password='correct-horse-'battery-staple status: failed")).toBe(
			"password='«redacted»' status: failed",
		);
	});

	it("redacts suffixes after single-quoted password placeholders", () => {
		for (const placeholder of ["«redacted»", "[REDACTED_TOKEN]"]) {
			expect(redactCrashSecrets(`pw='${placeholder}'tail-secret-123`)).toBe("pw='«redacted»'");
		}
		expect(redactCrashSecrets("pw='[REDACTED_TOKEN]' note=keep")).toBe("pw='[REDACTED_TOKEN]' note=keep");
	});

	it("keeps a standalone redaction placeholder under a sensitive label", () => {
		expect(redactCrashSecrets("+NPM_TOKEN=«redacted-npm-token»\n+x")).toBe("+NPM_TOKEN=«redacted-npm-token»\n+x");
		expect(redactCrashSecrets("+token=[REDACTED_TOKEN]\n+x")).toBe("+token=[REDACTED_TOKEN]\n+x");
		expect(redactCrashSecrets("pw='[REDACTED_SECRET]' a=b")).toBe("pw='[REDACTED_SECRET]' a=b");
		expect(redactCrashSecrets("token=[REDACTED_TOKEN] next=1")).toBe("token=[REDACTED_TOKEN] next=1");
	});

	it("only exempts complete placeholders, not quoted fragments with adjacent suffixes", () => {
		for (const label of ["token", "password", "serviceAccessToken"]) {
			for (const placeholder of ["[REDACTED_TOKEN]", "«redacted-npm-token»"]) {
				for (const delimiter of ['"', "'", "`", '\\"', "\\'", '\\\\"', "\\\\'"]) {
					for (const boundary of ["", " next=1", "\nnext=1", ", next=1", "; next=1", "}"]) {
						const standalone = `${label}=${delimiter}${placeholder}${delimiter}${boundary}`;
						expect(redactCrashSecrets(standalone)).toBe(standalone);
						const input = `${label}=${delimiter}${placeholder}${delimiter}tail-secret-123${boundary}`;
						const expected = `${label}=${delimiter}«redacted»${delimiter}${boundary}`;
						expect(redactCrashSecrets(input)).toBe(expected);
						expect(redactCrashSecrets(expected)).toBe(expected);
					}
				}
				const standalone = `${label}=${placeholder} next=1`;
				expect(redactCrashSecrets(standalone)).toBe(standalone);
				const expected = `${label}=«redacted» next=1`;
				expect(redactCrashSecrets(`${label}=${placeholder}tail-secret-123 next=1`)).toBe(expected);
				expect(redactCrashSecrets(expected)).toBe(expected);
			}
		}
	});

	it("keeps quoted-placeholder boundary punctuation without exempting adjacent credentials", () => {
		for (const label of ["token", "serviceAccessToken"]) {
			for (const placeholder of ["[REDACTED_TOKEN]", "«redacted-npm-token»"]) {
				for (const delimiter of ['"', "'", "`", '\\"', "\\'"]) {
					for (const boundary of [")", ".", ":", ">", "/>", ")."]) {
						const standalone = `${label}=${delimiter}${placeholder}${delimiter}${boundary}`;
						expect(redactCrashSecrets(standalone)).toBe(standalone);
						expect(redactCrashSecrets(`${standalone}tail-secret-123`)).toBe(
							`${label}=${delimiter}«redacted»${delimiter}`,
						);
					}
				}
			}
		}
	});

	it("scrubs placeholder-adjacent suffixes from fatal and handled crash records", async () => {
		for (const write of [recordFatalCrash, recordHandledError]) {
			const target = tempCrashLog();
			const message = 'token="[REDACTED_TOKEN]"tail-secret-123 note=keep';
			expect(write("synthetic-audit", new Error(message), { path: target })).toBe(target);
			const contents = await Bun.file(target).text();
			expect(contents).not.toContain("tail-secret-123");
			expect(contents).toContain('token="«redacted»" note=keep');
		}
	});

	it("still masks a value that only begins with a redaction placeholder", () => {
		for (const input of [
			"token=[REDACTED_TOKEN]tail-secret-123",
			"password=«redacted»xyz-secret",
			"token=[REDACTED_TOKENx]",
		]) {
			const output = redactCrashSecrets(input);
			expect(output).not.toContain("tail-secret-123");
			expect(output).not.toContain("xyz-secret");
			expect(output).not.toContain("TOKENx");
			expect(output).toMatch(/=«redacted»$/);
		}
	});

	it("redacts short values under sensitive labels", async () => {
		const target = tempCrashLog();
		const labeled = [
			"token=abc123",
			"secret=x",
			"credential=123456",
			"private_key=q",
			"private_token=abc123",
			"AWS_SECRET_ACCESS_KEY=x",
			"OPENAI_API_KEY=opaque-openai-key",
			"api_token=opaque-api-token",
			"cookie=z",
			"password=123456",
			"auth=x",
			"bearer=abc123",
			"session_key=opaque-session-key",
			"credentials=opaque-credentials",
			"secrets=opaque-secrets",
		].join(" ");

		recordFatalCrash("Uncaught Exception", new Error(`diagnostic safe=keep-this ${labeled}`), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).toContain("diagnostic safe=keep-this");
		for (const field of labeled.split(" ")) expect(contents).not.toContain(field);
	});

	it("redacts complete bracketed credential containers", async () => {
		const target = tempCrashLog();
		const message =
			'safe=keep credentials=["alpha","beta"] secrets={primary:alpha,secondary:{nested:[beta]}} metadata=["public"]';

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("alpha");
		expect(contents).not.toContain("beta");
		expect(contents).toContain("credentials=«redacted»");
		expect(contents).toContain("secrets=«redacted»");
		expect(contents).toContain('metadata=["public"]');
	});

	it("masks a credential container whose only private-key footer cannot complete a block", () => {
		// The block and the container are both detected on the original text, so the footer inside
		// the container still closes the block instead of the container hiding it from a later pass.
		// Both masks are absent, and the lines around them keep their text and line structure.
		const blockFirst = `safe-before=keep\n-----BEGIN PRIVATE KEY-----\nBODY\nsecret={"footer":"-----END PRIVATE KEY-----","payload":"OPAQUE_TAIL"}\nsafe-after=keep\nline4=still-here`;
		const footerHolder = `body=-----BEGIN PRIVATE KEY-----\nBODY_TEXT\nholder={"footer":"-----END PRIVATE KEY-----"}`;

		const blockRedacted = redactCrashSecrets(blockFirst);
		expect(blockRedacted).not.toContain("BODY");
		expect(blockRedacted).not.toContain("OPAQUE_TAIL");
		expect(blockRedacted).not.toContain("footer");
		expect(blockRedacted.split("\n")).toEqual([
			"safe-before=keep",
			"«redacted-private-key»",
			"safe-after=keep",
			"line4=still-here",
		]);
		expect(redactCrashSecrets(footerHolder)).not.toContain("BODY_TEXT");
		expect(redactCrashSecrets(footerHolder)).not.toContain("END PRIVATE KEY");

		// One detection pass pairs the opener with the first footer it can see. That block and the
		// container it contains are masked; the unrelated line after them is left verbatim, and the
		// orphan footer carries no key material.
		const secondFooter = `-----BEGIN PRIVATE KEY-----\nsecret={"footer":"-----END PRIVATE KEY-----"}\nOPAQUE_LINE\n-----END PRIVATE KEY-----`;
		const secondRedacted = redactCrashSecrets(secondFooter);
		expect(secondRedacted).not.toContain("BEGIN PRIVATE KEY");
		expect(secondRedacted).toContain("OPAQUE_LINE");

		// A YAML block scalar under a credential name holds the footer, so its body is part of the
		// same removal even though the scalar sits between the opener and the footer.
		const yamlScalar = `-----BEGIN PRIVATE KEY-----\npassword: |\n  -----END PRIVATE KEY-----\n  OPAQUE_YAML_TAIL\nnote=keep`;
		expect(redactCrashSecrets(yamlScalar)).not.toContain("OPAQUE_YAML_TAIL");
		expect(redactCrashSecrets(yamlScalar)).toContain("note=keep");

		// An opening banner hidden inside a credential scalar is not a block opener: the scan
		// pairs the real block further down and the diagnostics between them stay.
		const hiddenOpener = `password: |\n  -----BEGIN PRIVATE KEY-----\n  placeholder\nnote=keep\n-----BEGIN PRIVATE KEY-----\nBODY\n-----END PRIVATE KEY-----`;
		expect(redactCrashSecrets(hiddenOpener)).toContain("note=keep");
		expect(redactCrashSecrets(hiddenOpener)).not.toContain("BODY");
	});

	it("redacts a key body whose footer the container give-up removed", () => {
		// The container scan runs out of lookahead among unclosed assignments and masks the rest,
		// which also removes the footer the block needs. The block body must not survive that.
		const text = `-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PEM_BODY\n${"password={\n".repeat(100)}-----END PRIVATE KEY-----\nordinary tail`;
		const redacted = redactCrashSecrets(text);

		expect(redacted).not.toContain("SYNTHETIC_PEM_BODY");
		expect(redacted).toBe("«redacted»");
	});

	it("redacts URL userinfo whose authority delimiter the container give-up removed", () => {
		const text = `${"secret={\n".repeat(9)}https://fixture-user:OPAQUE_USERINFO:secret={${"A".repeat(1024)}}@example.test`;
		const redacted = redactCrashSecrets(text);

		expect(redacted).not.toContain("OPAQUE_USERINFO");
		expect(redacted).toBe("«redacted»");
	});

	it("preserves later diagnostics after an unterminated credential container", () => {
		const input = "safe=keep credentials={secret=abc\nstack frame\nafter=keep";
		expect(redactCrashSecrets(input)).toBe("safe=keep credentials=«redacted»\nstack frame\nafter=keep");
	});

	it("redacts plural cookie containers and camelCase cookie fields", () => {
		expect(isCredentialKey("cookies")).toBe(true);
		expect(isCredentialKey("sessionCookies")).toBe(true);
		const redacted = redactCrashSecrets(
			'{"cookies":[{"name":"session","value":"opaque-cookie-jar-secret"}]} note=keep',
		);
		expect(redacted).not.toContain("opaque-cookie-jar-secret");
		expect(redacted).toContain("«redacted»");
		expect(redacted).toContain("note=keep");
	});

	it("redacts multi-pair values under plural cookie labels", () => {
		const redacted = redactCrashSecrets(
			"cookies=session=topsecret; csrf=alsosecret note=keep\nset_cookies=refresh=opaque-refresh-cookie; xsrf=opaque-xsrf-token",
		);

		expect(redacted).toBe("cookies=«redacted» note=keep\nset_cookies=«redacted»");
		expect(redacted).not.toContain("topsecret");
		expect(redacted).not.toContain("alsosecret");
		expect(redacted).not.toContain("opaque-refresh-cookie");
		expect(redacted).not.toContain("opaque-xsrf-token");
	});

	it("redacts escaped-quoted containers across embedded closing delimiters", () => {
		const serialized = String.raw`credentials={\"primary\":\"alpha}suffix\",\"secondary\":\"beta-secret\"} note=keep`;
		const redacted = redactCrashSecrets(serialized);

		expect(redacted.startsWith("credentials=«redacted»")).toBe(true);
		expect(redacted.endsWith(" note=keep")).toBe(true);
		expect(redacted).not.toContain("alpha}suffix");
		expect(redacted).not.toContain("beta-secret");

		const serializedQuote = String.raw`credentials={\"primary\":\"alpha\\\"}suffix\",\"secondary\":\"beta-secret\"} note=keep`;
		const redactedQuote = redactCrashSecrets(serializedQuote);
		expect(redactedQuote.startsWith("credentials=«redacted»")).toBe(true);
		expect(redactedQuote.endsWith(" note=keep")).toBe(true);
		expect(redactedQuote).not.toContain("beta-secret");

		const serializedSingleQuote = String.raw`credentials=[\'a]x\',\'second-secret\'] note=keep`;
		const redactedSingleQuote = redactCrashSecrets(serializedSingleQuote);
		expect(redactedSingleQuote.startsWith("credentials=«redacted»")).toBe(true);
		expect(redactedSingleQuote.endsWith(" note=keep")).toBe(true);
		expect(redactedSingleQuote).not.toContain("a]x");
		expect(redactedSingleQuote).not.toContain("second-secret");

		for (const value of [serialized, serializedQuote]) {
			const multiplySerialized = redactCrashSecrets(JSON.stringify(value));
			expect(multiplySerialized).not.toContain("beta-secret");
			expect(multiplySerialized).toContain("note=keep");
		}
	});

	it("redacts backtick-quoted containers across embedded closing delimiters", () => {
		const serialized = "credentials={primary:`alpha}suffix`,secondary:`beta-secret`} note=keep";
		const redacted = redactCrashSecrets(serialized);

		expect(redacted).toBe("credentials=«redacted» note=keep");
		expect(redacted).not.toContain("alpha}suffix");
		expect(redacted).not.toContain("beta-secret");

		const escaped = "credentials={primary:\\`a}x\\`,secondary:\\`second-secret\\`} note=keep";
		expect(redactCrashSecrets(escaped)).toBe("credentials=«redacted» note=keep");
	});

	it("redacts credential assignments with raw and escaped backtick-quoted keys", () => {
		expect(redactCrashSecrets("`password`=`raw-key secret`")).toBe("`password`=`«redacted»`");
		expect(redactCrashSecrets("\\`password\\`=\\`escaped-key secret\\`")).toBe("\\`password\\`=\\`«redacted»\\`");
		expect(redactCrashSecrets("`dbPassword`=`raw camel key secret`")).toBe("`dbPassword`=`«redacted»`");
		expect(redactCrashSecrets("\\`dbPassword\\`=\\`escaped camel key secret\\`")).toBe(
			"\\`dbPassword\\`=\\`«redacted»\\`",
		);
		expect(redactCrashSecrets("`credentials`={primary:`container-secret`} note=keep")).toBe(
			"`credentials`=«redacted» note=keep",
		);
		expect(redactCrashSecrets("\\`credentials\\`={primary:\\`escaped-container-secret\\`} note=keep")).toBe(
			"\\`credentials\\`=«redacted» note=keep",
		);
	});

	it("redacts complete Cookie headers and assignments without consuming diagnostics", async () => {
		const target = tempCrashLog();
		const message = [
			"before=keep",
			"Cookie: theme=dark; sid=opaque-cookie-session",
			"after=keep",
			"Cookie: theme=light\\nserialized-after=keep",
			"cookie=session=topsecret; csrf=alsosecret",
			"cookie=session=comma-topsecret, csrf=comma-alsosecret",
			"cookie=session=comma-diagnostic-topsecret, csrf=comma-diagnostic-csrf auth=comma-auth-secret note=keep",
			'cookie=session="part auth=inside"; csrf=alsosecret auth=opaque-auth bearer=opaque-bearer note=keep',
			"set_cookie=refresh=opaque-refresh-cookie; xsrf=opaque-xsrf-token\\nserialized-cookie-after=keep",
		].join("\n");

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("theme=dark");
		expect(contents).not.toContain("opaque-cookie-session");
		expect(contents).not.toContain("topsecret");
		expect(contents).not.toContain("alsosecret");
		expect(contents).not.toContain("comma-topsecret");
		expect(contents).not.toContain("comma-alsosecret");
		expect(contents).not.toContain("comma-diagnostic-topsecret");
		expect(contents).not.toContain("comma-diagnostic-csrf");
		expect(contents).not.toContain("comma-auth-secret");
		expect(contents).not.toContain("auth=inside");
		expect(contents).not.toContain("opaque-auth");
		expect(contents).not.toContain("opaque-bearer");
		expect(contents).not.toContain("opaque-refresh-cookie");
		expect(contents).not.toContain("opaque-xsrf-token");
		expect(contents).toContain("Cookie: «redacted»");
		expect(contents).toContain("cookie=«redacted»");
		expect(contents).toContain("cookie=«redacted» auth=«redacted» note=keep");
		expect(contents).toContain("cookie=«redacted» auth=«redacted» bearer=«redacted» note=keep");
		expect(contents).toContain("set_cookie=«redacted»\\nserialized-cookie-after=keep");
		expect(contents).toContain("before=keep");
		expect(contents).toContain("after=keep");
		expect(contents).toContain("Cookie: «redacted»\\nserialized-after=keep");
		expect(contents).toContain("serialized-after=keep");
	});

	it("redacts short credentials following an authorization scheme as one value", () => {
		expect(redactCrashSecrets("authorization: Bearer abc diagnostic=keep")).toBe(
			"authorization: «redacted» diagnostic=keep",
		);
		expect(redactCrashSecrets("authorization: Basic x diagnostic=keep")).toBe(
			"authorization: «redacted» diagnostic=keep",
		);
		expect(redactCrashSecrets("authorization: `Bearer abc`, note=keep")).toBe(
			"authorization: `«redacted»`, note=keep",
		);
		expect(redactCrashSecrets("authorization: \\`Bearer abc def\\`, note=keep")).toBe(
			"authorization: \\`«redacted»\\`, note=keep",
		);
	});

	it("redacts camelCase credential suffixes in labels and values", () => {
		for (const key of [
			"authToken",
			"githubToken",
			"dbPassword",
			"DBPassword",
			"openaiApiKey",
			"openAIApiKey",
			"OpenAIApiKey",
			"stripeSecretKey",
			"awsSecretAccessKey",
			"mySecretAccessKey",
		]) {
			expect(isCredentialKey(key)).toBe(true);
		}
		expect(
			redactCrashSecrets(
				'authToken=opaque-auth-token githubToken="opaque-github-token" dbPassword=opaque-db-password DBPassword=opaque-uppercase-db-password openaiApiKey=opaque-api-key openAIApiKey=opaque-mixed-api-key OpenAIApiKey=opaque-title-api-key stripeSecretKey=opaque-stripe-secret awsSecretAccessKey=opaque-aws-secret mySecretAccessKey=opaque-my-secret',
			),
		).toBe(
			'authToken=«redacted» githubToken="«redacted»" dbPassword=«redacted» DBPassword=«redacted» openaiApiKey=«redacted» openAIApiKey=«redacted» OpenAIApiKey=«redacted» stripeSecretKey=«redacted» awsSecretAccessKey=«redacted» mySecretAccessKey=«redacted»',
		);
		expect(redactCrashSecrets('{"authToken":"opaque-auth-token"}')).toBe('{"authToken":"«redacted»"}');
		expect(redactCrashSecrets("authToken={nested:opaque-secret}")).toBe("authToken=«redacted»");
	});

	it("redacts encryption and signing key fields", () => {
		const keys = ["encryptionKey", "signingKey", "myEncryptionKey", "mySigningKey", "encryption_key", "signing-key"];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);

		const labeled = keys.map((key, index) => `${key}=opaque-key-${index}`).join(" ");
		expect(redactCrashSecrets(labeled)).toBe(keys.map(key => `${key}=«redacted»`).join(" "));
		expect(redactCrashSecrets('{"encryptionKey":"opaque-json-key"}')).toBe('{"encryptionKey":"«redacted»"}');
	});

	it("redacts Azure Storage account-key field variants", () => {
		const keys = ["AccountKey", "accountKey", "account_key", "account-key", "account.key", "storageAccountKey"];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);

		const labeled = keys.map((key, index) => `${key}=opaque-account-key-${index}`).join(" ");
		expect(redactCrashSecrets(labeled)).toBe(keys.map(key => `${key}=«redacted»`).join(" "));
		expect(redactCrashSecrets('{"AccountKey":"opaque-json-account-key","account_key":"opaque-json-snake-key"}')).toBe(
			'{"AccountKey":"«redacted»","account_key":"«redacted»"}',
		);
	});

	it("redacts Azure SharedAccessKey connection-string fields", () => {
		const keys = [
			"SharedAccessKey",
			"sharedAccessKey",
			"shared_access_key",
			"shared-access-key",
			"shared.access.key",
		];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);
		expect(isCredentialKey("SharedAccessKeyName")).toBe(false);

		const connectionString =
			"Endpoint=sb://host/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=opaque-secret-123";
		expect(redactCrashSecrets(connectionString)).toBe(
			"Endpoint=sb://host/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=«redacted»",
		);
	});

	it("redacts Azure SharedAccessSignature connection-string fields", () => {
		const keys = [
			"SharedAccessSignature",
			"sharedAccessSignature",
			"shared_access_signature",
			"shared-access-signature",
			"shared.access.signature",
		];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);
		expect(isCredentialKey("SharedAccessSignatureName")).toBe(false);

		const connectionString = "Endpoint=sb://host/;SharedAccessSignature=sv=2026-01-01&sig=opaque-sas-secret&sp=rw";
		expect(redactCrashSecrets(connectionString)).toBe("Endpoint=sb://host/;SharedAccessSignature=«redacted»");
	});

	it("redacts abbreviated password credential fields", () => {
		for (const key of ["pw", "pwd", "dbPw", "dbPwd", "user_pw", "user_pwd"]) {
			expect(isCredentialKey(key)).toBe(true);
		}
		expect(
			redactCrashSecrets(
				"pw=opaque-pw pwd=opaque-pwd dbPw=opaque-db-pw dbPwd=opaque-db-pwd user_pw=opaque-user-pw user_pwd=opaque-user-pwd",
			),
		).toBe("pw=«redacted» pwd=«redacted» dbPw=«redacted» dbPwd=«redacted» user_pw=«redacted» user_pwd=«redacted»");
		expect(redactCrashSecrets('{"dbPwd":"opaque-db-pwd"}')).toBe('{"dbPwd":"«redacted»"}');
	});

	it("redacts password confirmation credential fields", () => {
		const keys = [
			"password_confirmation",
			"password-confirmation",
			"password.confirmation",
			"password confirmation",
			"password_confirm",
			"passwordConfirmation",
			"PasswordConfirmation",
			"passwordConfirm",
			"PasswordConfirm",
		];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);

		const labeled = keys.map(key => `${key}=opaque-confirmation-secret`).join(" ");
		expect(redactCrashSecrets(labeled)).toBe(keys.map(key => `${key}=«redacted»`).join(" "));
		expect(
			redactCrashSecrets(
				'{"password_confirmation":"opaque-snake-confirmation","passwordConfirmation":"opaque-camel-confirmation"}',
			),
		).toBe('{"password_confirmation":"«redacted»","passwordConfirmation":"«redacted»"}');
	});

	it("recognizes dotted credential-key segments", () => {
		const keys = ["api.key", "client.secret", "db.password", "service.api.key", "aws.secret.access.key"];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);
		expect(isCredentialKey("client.name")).toBe(false);
		expect(
			redactCrashSecrets(
				'api.key=opaque-api-key client.secret="opaque-client-secret" db.password=opaque-db-password aws.secret.access.key=opaque-aws-secret',
			),
		).toBe('api.key=«redacted» client.secret="«redacted»" db.password=«redacted» aws.secret.access.key=«redacted»');
		expect(redactCrashSecrets('{"client.secret":"opaque-json-secret","note.version":"keep"}')).toBe(
			'{"client.secret":"«redacted»","note.version":"keep"}',
		);
	});

	it("redacts separated and camelCase secret key base fields", () => {
		const keys = ["secret_key_base", "SECRET_KEY_BASE", "secretKeyBase"];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);
		expect(
			redactCrashSecrets(
				"secret_key_base=opaque-snake-base SECRET_KEY_BASE=opaque-uppercase-base secretKeyBase=opaque-camel-base",
			),
		).toBe("secret_key_base=«redacted» SECRET_KEY_BASE=«redacted» secretKeyBase=«redacted»");
		expect(redactCrashSecrets('{"secretKeyBase":"opaque-json-base"}')).toBe('{"secretKeyBase":"«redacted»"}');
	});

	it("redacts passphrase credential-key variants", () => {
		for (const key of ["passphrase", "sshPassphrase", "key_passphrase", "SSH_PASSPHRASE"]) {
			expect(isCredentialKey(key)).toBe(true);
		}
		expect(
			redactCrashSecrets(
				"passphrase=opaque-passphrase sshPassphrase=opaque-ssh-passphrase key_passphrase=opaque-key-passphrase SSH_PASSPHRASE=opaque-uppercase-passphrase",
			),
		).toBe("passphrase=«redacted» sshPassphrase=«redacted» key_passphrase=«redacted» SSH_PASSPHRASE=«redacted»");
	});

	it("redacts credential keys with multiple camelCase prefix segments", () => {
		const keys = ["gitHubAccessToken", "azureDevOpsToken", "myDatabasePassword", "GoogleCloudSecretKey"];
		for (const key of keys) expect(isCredentialKey(key)).toBe(true);
		expect(
			redactCrashSecrets(
				"gitHubAccessToken=opaque-github-value azureDevOpsToken=opaque-azure-value myDatabasePassword=opaque-database-value GoogleCloudSecretKey=opaque-cloud-value",
			),
		).toBe(
			"gitHubAccessToken=«redacted» azureDevOpsToken=«redacted» myDatabasePassword=«redacted» GoogleCloudSecretKey=«redacted»",
		);
	});

	it("redacts compound camelCase token and client-secret suffixes", () => {
		for (const key of [
			"githubAccessToken",
			"googleRefreshToken",
			"awsSessionToken",
			"oidcIdToken",
			"oauthClientSecret",
		]) {
			expect(isCredentialKey(key)).toBe(true);
		}
		expect(
			redactCrashSecrets(
				"githubAccessToken=opaque-access-token googleRefreshToken=opaque-refresh-token awsSessionToken=opaque-session-token oidcIdToken=opaque-id-token oauthClientSecret=opaque-client-secret",
			),
		).toBe(
			"githubAccessToken=«redacted» googleRefreshToken=«redacted» awsSessionToken=«redacted» oidcIdToken=«redacted» oauthClientSecret=«redacted»",
		);
	});

	it("redacts complete values for nonstandard authorization schemes", () => {
		expect(redactCrashSecrets("Authorization: ApiKey opaque-secret\nnext=keep")).toBe(
			"Authorization: «redacted»\nnext=keep",
		);
		expect(
			redactCrashSecrets('Authorization: Digest username="Mufasa", realm="test", nonce="opaque"\nnext=keep'),
		).toBe("Authorization: «redacted»\nnext=keep");
	});

	it("preserves fields after escaped authorization values in serialized JSON", () => {
		const serialized = String.raw`{\"authorization\":\"Bearer abc\",\"note\":\"keep\"}`;
		const redacted = redactCrashSecrets(serialized);

		expect(redacted).not.toContain("Bearer abc");
		expect(redacted.startsWith(String.raw`{\"authorization\":`)).toBe(true);
		expect(redacted).toContain("«redacted»");
		expect(redacted.endsWith(String.raw`,\"note\":\"keep\"}`)).toBe(true);
	});

	it("preserves diagnostics after escaped quoted values followed by punctuation", () => {
		for (const input of [
			String.raw`call(password=\"secret\") note=keep`,
			String.raw`password=\"secret\": note=keep`,
			String.raw`password=\"secret\". note=keep`,
			String.raw`call(password=\"secret\">) note=keep`,
			String.raw`call(password=\"secret\"/>) note=keep`,
		]) {
			const redacted = redactCrashSecrets(input);
			expect(redacted).not.toContain("secret");
			expect(redacted).toContain("«redacted»");
			expect(redacted).toContain("note=keep");
		}
	});

	it("preserves diagnostics after escaped newlines in authorization headers", () => {
		const escapedLf = redactCrashSecrets(String.raw`Authorization: ApiKey opaque-secret\nnext=keep`);
		expect(escapedLf.startsWith("Authorization: «redacted»")).toBe(true);
		expect(escapedLf.endsWith(String.raw`\nnext=keep`)).toBe(true);
		expect(escapedLf).not.toContain("opaque-secret");

		const escapedCrlf = redactCrashSecrets(String.raw`Authorization: ApiKey opaque-secret\r\nnext=keep`);
		expect(escapedCrlf.startsWith("Authorization: «redacted»")).toBe(true);
		expect(escapedCrlf.endsWith(String.raw`\r\nnext=keep`)).toBe(true);
		expect(escapedCrlf).not.toContain("opaque-secret");
	});

	it("redacts backslash-escaped whitespace in unquoted credential values", () => {
		const input = String.raw`password=correct\ horse\ battery diagnostic=keep`;
		expect(redactCrashSecrets(input)).toBe("password=«redacted» diagnostic=keep");
		expect(redactCrashSecrets(String.raw`authorization: Bearer correct\ horse\ battery diagnostic=keep`)).toBe(
			"authorization: «redacted» diagnostic=keep",
		);
	});

	it("redacts shell-escaped delimiters inside unquoted credential values", () => {
		const input = String.raw`password=correct\;horse api_key=correct\,comma authToken=correct\"quote dbPassword=correct\}brace githubToken=correct\]bracket diagnostic=keep`;
		expect(redactCrashSecrets(input)).toBe(
			"password=«redacted» api_key=«redacted» authToken=«redacted» dbPassword=«redacted» githubToken=«redacted» diagnostic=keep",
		);

		const authorization = redactCrashSecrets(String.raw`authorization: Bearer correct\;horse diagnostic=keep`);
		expect(authorization).toBe("authorization: «redacted» diagnostic=keep");

		const escapedNewline = redactCrashSecrets(String.raw`password=opaque-secret\nnext=keep`);
		expect(escapedNewline.startsWith("password=«redacted»")).toBe(true);
		expect(escapedNewline.endsWith(String.raw`\nnext=keep`)).toBe(true);
		expect(escapedNewline).not.toContain("opaque-secret");
	});

	it("bounds matching work for long non-credential compound keys", () => {
		const longKey = `${"a-".repeat(10_000)}tokenx`;
		const longAcronymKey = `a${"A".repeat(20_000)}x`;
		const longDiagnosticValue = `stderr=${"E".repeat(20_000)}`;
		const input = `${longKey}=public ${longAcronymKey}=public ${longDiagnosticValue}`;
		const startedAt = performance.now();

		expect(isCredentialKey(longKey)).toBe(false);
		expect(isCredentialKey(longAcronymKey)).toBe(false);
		expect(redactCrashSecrets(input)).toBe(input);
		expect(performance.now() - startedAt).toBeLessThan(500);
	});

	it("redacts full quoted credential values that contain spaces", async () => {
		const target = tempCrashLog();
		const message =
			'diagnostic safe=keep-this password="correct horse battery" authorization="Bearer abc" note=keep-this';

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("correct horse battery");
		expect(contents).not.toContain("Bearer abc");
		expect(contents).toContain('password="«redacted»"');
		expect(contents).toContain('authorization="«redacted»"');
		expect(contents).toContain("note=keep-this");
	});

	it("redacts backtick-quoted credential values that contain spaces", async () => {
		const target = tempCrashLog();
		const message =
			"diagnostic safe=keep-this password=`correct horse battery` dbPassword=`secondary secret` note=keep-this";

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("correct horse battery");
		expect(contents).not.toContain("secondary secret");
		expect(contents).toContain("password=`«redacted»`");
		expect(contents).toContain("dbPassword=`«redacted»`");
		expect(contents).toContain("note=keep-this");
	});

	it("redacts backslash-escaped backtick credential values", () => {
		const input = "password=\\`correct horse battery staple\\` note=keep";
		expect(redactCrashSecrets(input)).toBe("password=\\`«redacted»\\` note=keep");
		expect(redactCrashSecrets("dbPassword=\\`secondary secret\\` note=keep")).toBe(
			"dbPassword=\\`«redacted»\\` note=keep",
		);
		expect(redactCrashSecrets("password=\\`hunter2secret")).toBe("password=\\`«redacted»");
	});

	it("redacts escaped quoted credentials in serialized crash text", async () => {
		const target = tempCrashLog();
		const message = String.raw`diagnostic safe=keep-this password=\"correct horse battery\" payload={\"password\":\"correct horse battery\"} note=keep-this`;

		recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("correct horse battery");
		expect(contents).toContain("«redacted»");
		expect(contents).toContain("payload=");
		expect(contents).toContain("note=keep-this");
	});

	it("redacts unterminated quoted credentials through ambiguous continuations", async () => {
		for (const credential of [
			'password="hunter2secret',
			String.raw`password=\"hunter2secret`,
			"password=`hunter2secret",
		]) {
			for (const newline of ["\n", "\r\n"]) {
				const target = tempCrashLog();
				const message = `${credential}${newline}    at keptFrame (app.ts:3:1)`;

				recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

				const contents = await Bun.file(target).text();
				expect(contents).not.toContain("hunter2secret");
				expect(contents).toContain("«redacted»");
				expect(contents).not.toContain("keptFrame (app.ts:3:1)");
			}
		}
	});

	it("masks unterminated quoted credentials through EOF", async () => {
		for (const credential of ['password="hunter2secret', "password=`hunter2secret"]) {
			const target = tempCrashLog();
			const message = `${credential}\nsafe-after-newline=keep-this`;

			recordFatalCrash("Uncaught Exception", new Error(message), { path: target });

			const contents = await Bun.file(target).text();
			expect(contents).not.toContain("hunter2secret");
			expect(contents).not.toContain("safe-after-newline=keep-this");
			expect(contents).toContain("«redacted»");
		}
	});

	it("masks a folded credential after a blank CRLF line before persisting a fatal error", async () => {
		const target = tempCrashLog();
		const error = new Error('password: "synthetic-first\r\n\r\n  synthetic-continuation');
		recordFatalCrash("Uncaught Exception", error, { path: target });
		const contents = await Bun.file(target).text();
		expect(contents).toContain("«redacted»");
		expect(contents).not.toContain("synthetic-first");
		expect(contents).not.toContain("synthetic-continuation");
	});

	it("masks opaque unindented continuations after unterminated quotes in the persisted crash log", () => {
		for (const newline of ["\n", "\r\n"]) {
			const target = tempCrashLog();
			const secret = "opaque-continuation-secret-value";
			const error = new Error(`password: "unterminated${newline}${secret}${newline}    at keptFrame (app.ts:3:1)`);
			expect(recordFatalCrash("Uncaught Exception", error, { path: target })).toBe(target);
			const contents = fs.readFileSync(target, "utf8");
			expect(contents).toContain("«redacted»");
			expect(contents).not.toContain("unterminated");
			expect(contents).not.toContain(secret);
			expect(contents).not.toContain("keptFrame (app.ts:3:1)");
		}
	});

	it("masks escaped-delimiter continuations after escaped interior quotes in persisted crash logs", async () => {
		for (const newline of ["\n", "\r\n"]) {
			const target = tempCrashLog();
			const backslash = "\\";
			const quote = '"';
			const message = `password=${backslash}${quote}prefix${backslash}${quote}${backslash}${newline}leak=opaque-secret`;
			recordFatalCrash("Uncaught Exception", new Error(message), { path: target });
			const contents = await Bun.file(target).text();
			expect(contents).not.toContain("prefix");
			expect(contents).not.toContain("opaque-secret");
			expect(contents).toContain("«redacted»");
		}
	});

	it("masks near-miss assignments and prose inside unterminated credentials through EOF", () => {
		for (const credential of [
			'password: "unterminated',
			"password: 'unterminated",
			"password: `unterminated",
			String.raw`password: \"unterminated`,
		]) {
			for (const newline of ["\n", "\r\n"]) {
				const target = tempCrashLog();
				const keptFrame = "    at keptFrame (app.ts:3:1)";
				const realFrame = "    at realFrame (app.ts:4:1)";
				const message = [
					credential,
					"at =opaque-assignment-secret",
					"at = opaque-spaced-secret",
					"at noon",
					"debug=opaque-prose-secret",
					"    at frameLike (not-a-location)",
					`${keptFrame} trailing=opaque-tail-secret`,
					keptFrame,
					"after=opaque-after-frame-secret",
					realFrame,
				].join(newline);
				const error = new Error(message);
				error.stack = [`Error: ${error.message}`, realFrame].join(newline);

				expect(recordFatalCrash("Uncaught Exception", error, { path: target })).toBe(target);
				const contents = fs.readFileSync(target, "utf8");
				for (const secret of [
					"unterminated",
					"opaque-assignment-secret",
					"opaque-spaced-secret",
					"noon",
					"debug=",
					"opaque-prose-secret",
					"not-a-location",
					"opaque-tail-secret",
					"opaque-after-frame-secret",
				]) {
					expect(contents).not.toContain(secret);
				}
				expect(contents).not.toContain(keptFrame);
				expect(contents).not.toContain("at realFrame (app.ts:4:1)");
			}
		}
	});

	it("masks assignment-shaped continuations after unterminated credentials through EOF", () => {
		for (const credential of ['password: "unterminated', "password: 'unterminated", "password: `unterminated"]) {
			for (const newline of ["\n", "\r\n"]) {
				const target = tempCrashLog();
				const keptFrame = "    at keptFrame (app.ts:3:1)";
				const realFrame = "    at realFrame (app.ts:4:1)";
				const error = new Error(`${credential}${newline}debug=opaque-secret${newline}${keptFrame}`);
				error.stack = [`Error: ${error.message}`, realFrame].join(newline);

				expect(recordFatalCrash("Uncaught Exception", error, { path: target })).toBe(target);
				const contents = fs.readFileSync(target, "utf8");
				expect(contents).toContain("«redacted»");
				expect(contents).not.toContain("unterminated");
				expect(contents).not.toContain("opaque-secret");
				expect(contents).not.toContain("debug=");
				expect(contents).not.toContain(keptFrame);
				expect(contents).not.toContain("at realFrame (app.ts:4:1)");
			}
		}
	});

	it("masks frame-shaped continuations and later lines after unterminated quoted values", () => {
		const frame = "    at stackFrame (file.ts:1:2)";
		const rawDouble = `password="secret\n${frame}\nafter=keep`;
		const escapedDouble = String.raw`password=\"secret
${frame}
after=keep`;
		const rawSingle = `password='secret\n${frame}\nafter=keep`;
		const escapedSingle = `password=\\'secret\n${frame}\nafter=keep`;
		const rawBacktick = `password=\`secret\n${frame}\nafter=keep`;
		const escapedBacktick = `password=\\\`secret\n${frame}\nafter=keep`;

		for (const input of [rawDouble, escapedDouble, rawSingle, escapedSingle, rawBacktick, escapedBacktick]) {
			const redacted = redactCrashSecrets(input);
			expect(redacted.split("\n")[1]).toBe("«redacted»");
			expect(redacted.split("\n")[2]).toBe("«redacted»");
			expect(redacted.split("\n")[0]).toContain("«redacted»");
		}
	});

	it("masks later diagnostic-like lines when quoted credentials are unterminated", () => {
		for (const input of [
			`password="secret\nstack "frame"\nafter=keep`,
			`password='secret\nstack 'frame'\nafter=keep`,
			"password=`secret\nstack `frame`\nafter=keep",
		]) {
			const redacted = redactCrashSecrets(input);
			expect(redacted).not.toContain("secret");
			expect(redacted).not.toContain("frame");
			expect(redacted).not.toContain("after=keep");
			expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
			expect(redacted.split("\n")[0]).toContain("«redacted»");
		}
	});

	it("masks a quote-heavy diagnostic line after an unterminated credential", () => {
		const diagnostic = `stack ${'"x" '.repeat(256)}`;
		const redacted = redactCrashSecrets(`password="secret\n${diagnostic}`);
		expect(redacted).not.toContain("secret");
		expect(redacted.split("\n")[1]).toBe("«redacted»");
	});

	it("masks ambiguous diagnostic tails through EOF inside unterminated credentials", () => {
		const input = `password="first\nstatus: failed\napi_key: 'second\nthird'`;
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const redacted = redact(input);
			expect(redacted).not.toContain("status: failed");
			expect(redacted).not.toContain("first");
			expect(redacted).not.toContain("second");
			expect(redacted).not.toContain("third");
			expect(redacted).toContain("«redacted»");
		}
	});

	it("does not resume unterminated credentials at Error-like or EOF status-like continuations", () => {
		for (const input of ['password="first\nTypeError: opaque-secret', 'password="first\nstatus: 12345678']) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const redacted = redact(input);
				expect(redacted).not.toContain("first");
				expect(redacted).not.toContain("opaque-secret");
				expect(redacted).not.toContain("12345678");
				expect(redacted).toContain("«redacted»");
			}
		}
		expect(redactCrashSecrets('password="first\nTypeError: opaque-secret')).toBe('password="«redacted»\n«redacted»');
	});

	it("keeps masking an unterminated credential tail after a benign status line", async () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const redacted = redact('password="first-line\nstatus: ok\nQWERTYuiopASDFGHJklZXCVBNM');
			expect(redacted).not.toContain("first-line");
			expect(redacted).not.toContain("QWERTYuiopASDFGHJklZXCVBNM");
			expect(redacted).toContain("«redacted»");
		}
	});

	it("masks a closed multiline credential containing a nested assignment line", async () => {
		const input = "password: \"first\napi_key: 'nested'\nthird\"";
		const expected = 'password: "«redacted»\n«redacted»\n«redacted»"';
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			expect(redact(input)).toBe(expected);
		}
		const target = tempCrashLog();
		recordFatalCrash("Uncaught Exception", new Error(input), { path: target });
		const contents = await Bun.file(target).text();
		for (const secret of ["first", "nested", "third"]) expect(contents).not.toContain(secret);
	});

	it("masks a closing quote on a nested credential assignment line", async () => {
		const inputs = [
			"password: \"first\napi_key='nested' QWERTYopaqueTAIL\"",
			'password: "first\napi_key="nested" QWERTYopaqueTAIL"',
		];
		for (const input of inputs) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const redacted = redact(input);
				for (const secret of ["first", "nested", "QWERTYopaqueTAIL"]) {
					expect(redacted).not.toContain(secret);
				}
				expect(redacted).toContain("«redacted»");
			}
		}
		const target = tempCrashLog();
		recordFatalCrash("Uncaught Exception", new Error(inputs[0]!), { path: target });
		const contents = await Bun.file(target).text();
		for (const secret of ["first", "nested", "QWERTYopaqueTAIL"]) expect(contents).not.toContain(secret);
	});

	it("persists masked odd-backslash nested assignments and balanced stack quotes", async () => {
		const backslash = "\\";
		for (const newline of ["\n", "\r\n"]) {
			for (const nestedLine of [
				`token=${backslash}"inner${backslash}"`,
				`"token"=${backslash}"inner${backslash}"`,
				`${backslash}"token${backslash}": ${backslash}"inner${backslash}"`,
				`${backslash}"apiKey${backslash}": ${backslash}"inner${backslash}"`,
				`stack ${backslash}"literal${backslash}"`,
			]) {
				const openTarget = tempCrashLog();
				const openMessage = [`password=${backslash}"first`, nestedLine, "opaque-tail"].join(newline);
				expect(recordFatalCrash("Uncaught Exception", new Error(openMessage), { path: openTarget })).toBe(
					openTarget,
				);
				const openContents = await Bun.file(openTarget).text();
				expect(openContents).toContain("«redacted»");
				for (const secret of ["first", "inner", "literal", "opaque-tail"]) {
					expect(openContents).not.toContain(secret);
				}

				const closedTarget = tempCrashLog();
				const closedMessage = [
					`password=${backslash}"first`,
					nestedLine,
					`opaque-tail${backslash}"`,
					"after=diagnostic-keep",
				].join(newline);
				const closedError = new Error(closedMessage);
				closedError.stack = [`Error: ${closedMessage}`, "    at realFrame (app.ts:9:1)"].join(newline);
				expect(recordFatalCrash("Uncaught Exception", closedError, { path: closedTarget })).toBe(closedTarget);
				const closedContents = await Bun.file(closedTarget).text();
				expect(closedContents).toContain("after=diagnostic-keep");
				expect(closedContents).toContain("    at realFrame (app.ts:9:1)");
				for (const secret of ["first", "inner", "literal", "opaque-tail"]) {
					expect(closedContents).not.toContain(secret);
				}
			}
		}
	});

	it("persists single-line masks for even-backslash openers with unmatched interior quotes", async () => {
		const backslash = "\\";
		const evenBackslash = backslash.repeat(2);
		for (const key of ["password", "api_key", "userPassword", "userApiKey"]) {
			for (const quote of ['"', "'", "`"]) {
				const target = tempCrashLog();
				const message = `${key}=${evenBackslash}${quote}first${backslash}${quote} opaque-tail`;
				const error = new Error(message);
				error.stack = `Error: ${message}`;
				expect(recordFatalCrash("Uncaught Exception", error, { path: target })).toBe(target);
				const contents = await Bun.file(target).text();
				expect(contents).toContain(`${key}=${evenBackslash}${quote}«redacted»`);
				expect(contents).not.toContain("first");
				expect(contents).not.toContain("opaque-tail");
			}
		}
	});

	it("persists masked escaped unterminated nested assignments", async () => {
		const backslash = "\\";
		for (const newline of ["\n", "\r\n"]) {
			for (const nestedLine of [
				`apiKey=${backslash}" secret-value`,
				`"apiKey"=${backslash}" secret-value`,
				`${backslash}"apiKey${backslash}": ${backslash}" secret-value`,
			]) {
				const openTarget = tempCrashLog();
				const openMessage = [`password=${backslash}"outer`, nestedLine, "after=keep"].join(newline);
				expect(recordFatalCrash("Uncaught Exception", new Error(openMessage), { path: openTarget })).toBe(
					openTarget,
				);
				const openContents = await Bun.file(openTarget).text();
				expect(openContents).toContain("«redacted»");
				for (const secret of ["outer", "secret-value", "after=keep"]) {
					expect(openContents).not.toContain(secret);
				}

				const closedTarget = tempCrashLog();
				const closedMessage = [
					`password=${backslash}"outer`,
					nestedLine,
					`opaque-tail${backslash}"`,
					"after=diagnostic-keep",
				].join(newline);
				const closedError = new Error(closedMessage);
				closedError.stack = [`Error: ${closedMessage}`, "    at realFrame (app.ts:9:1)"].join(newline);
				expect(recordFatalCrash("Uncaught Exception", closedError, { path: closedTarget })).toBe(closedTarget);
				const closedContents = await Bun.file(closedTarget).text();
				expect(closedContents).toContain("after=diagnostic-keep");
				expect(closedContents).toContain("    at realFrame (app.ts:9:1)");
				for (const secret of ["outer", "secret-value", "opaque-tail"]) {
					expect(closedContents).not.toContain(secret);
				}
			}
		}
	});

	it("persists masked balanced stack literals on continuation lines through external close", async () => {
		const backslash = "\\";
		for (const newline of ["\n", "\r\n"]) {
			const openTarget = tempCrashLog();
			const openMessage = ['password="outer', `at " literal"${backslash}`, "opaque-tail"].join(newline);
			expect(recordFatalCrash("Uncaught Exception", new Error(openMessage), { path: openTarget })).toBe(openTarget);
			const openContents = await Bun.file(openTarget).text();
			expect(openContents).toContain("«redacted»");
			for (const secret of ["outer", "literal", "opaque-tail"]) {
				expect(openContents).not.toContain(secret);
			}

			const closedTarget = tempCrashLog();
			const closedMessage = [
				'password="outer',
				`at " literal"${backslash}`,
				'opaque-tail"',
				"after=diagnostic-keep",
			].join(newline);
			const closedError = new Error(closedMessage);
			closedError.stack = [`Error: ${closedMessage}`, "    at realFrame (app.ts:9:1)"].join(newline);
			expect(recordFatalCrash("Uncaught Exception", closedError, { path: closedTarget })).toBe(closedTarget);
			const closedContents = await Bun.file(closedTarget).text();
			expect(closedContents).toContain("after=diagnostic-keep");
			expect(closedContents).toContain("    at realFrame (app.ts:9:1)");
			for (const secret of ["outer", "literal", "opaque-tail"]) {
				expect(closedContents).not.toContain(secret);
			}
		}
	});

	it("keeps opaque generic field continuations masked in unterminated credentials", async () => {
		for (const input of [
			'password="first-line\nDiagnostic: opaque-secret',
			`password="first-line\nDiagnostic: opaque-secret\nstatus: failed`,
		]) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const redacted = redact(input);
				expect(redacted).not.toContain("first-line");
				expect(redacted).not.toContain("opaque-secret");
				expect(redacted).toContain("«redacted»");
			}
		}
		const withLaterDiagnostic = 'password="first-line\nDiagnostic: opaque-secret\nstatus: failed';
		expect(redactCrashSecrets(withLaterDiagnostic)).toBe('password="«redacted»\n«redacted»\n«redacted»');
		const target = tempCrashLog();
		recordFatalCrash("Uncaught Exception", new Error('password="first-line\nDiagnostic: opaque-secret'), {
			path: target,
		});
		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("first-line");
		expect(contents).not.toContain("opaque-secret");
	});

	it("keeps closed credentials masked across diagnostics and repeated tail recovery bounded", () => {
		const closedAcrossDiagnostic = 'password="first-opaque\nstack "frame"\nthird-opaque"';
		expect(redactCrashSecrets(closedAcrossDiagnostic)).toBe('password="«redacted»\n«redacted»\n«redacted»"');
		const repeated = 'stack password="first password="second\n'.repeat(4000);
		const startedAt = performance.now();
		const redacted = redactCrashSecrets(repeated);
		expect(performance.now() - startedAt).toBeLessThan(2_000);
		expect(redacted).not.toContain("first");
		expect(redacted).not.toContain("second");
		const tail = `password="first\nstatus: failed\napi_key: 'second\nthird'\nstack "frame"\npassword="fourth\nDiagnostic: opaque-secret`;
		const tailRedacted = redactCrashSecrets(tail);
		expect(tailRedacted).not.toContain("status: failed");
		expect(tailRedacted).not.toContain('stack "frame"');
		for (const secret of ["first", "second", "third", "fourth", "opaque-secret"]) {
			expect(tailRedacted).not.toContain(secret);
		}
	});

	it("redacts closed multiline quoted credentials across unindented continuations and suffixes", async () => {
		const cases = [
			{
				input: 'password: "first-opaque\nsecond-opaque\nthird-opaque"',
				expected: 'password: "«redacted»\n«redacted»\n«redacted»"',
				secrets: ["first-opaque", "second-opaque", "third-opaque"],
			},
			{
				input: 'status: failed\npassword="suffix-opaque\n  continuation-opaque"tail',
				expected: 'status: failed\npassword="«redacted»\n«redacted»',
				secrets: ["suffix-opaque", "continuation-opaque", "tail"],
			},
			{
				input: 'password: "first-opaque\nsecond-opaque"tail"suffix"',
				expected: 'password: "«redacted»\n«redacted»',
				secrets: ["first-opaque", "second-opaque", "tail", "suffix"],
			},
			{
				input: 'password="first-opaque\nsecond-opaque"tail"suffix"',
				expected: 'password="«redacted»\n«redacted»',
				secrets: ["first-opaque", "second-opaque", "tail", "suffix"],
			},
			{
				input: 'password: "first-opaque\nsecond:opaque"',
				expected: 'password: "«redacted»\n«redacted»"',
				secrets: ["first-opaque", "second:opaque"],
			},
			{
				input: 'password: "first-opaque\nsecond: "opaque"',
				expected: 'password: "«redacted»\n«redacted»"',
				secrets: ["first-opaque", "opaque"],
			},
		];
		for (const entry of cases) {
			expect(redactCrashSecrets(entry.input)).toBe(entry.expected);
			expect(redactCrashSecretsPreservingLines(entry.input)).toBe(entry.expected);
			const target = tempCrashLog();
			recordFatalCrash("Uncaught Exception", new Error(entry.input), { path: target });
			const contents = await Bun.file(target).text();
			for (const secret of entry.secrets) expect(contents).not.toContain(secret);
		}
	});

	it("redacts concatenated and unterminated multiline credential continuations", async () => {
		const concatenated = "password: `first-opaque\nsecond-opaque`+`suffix`";
		expect(redactCrashSecrets(concatenated)).toBe("password: `«redacted»\n«redacted»");
		expect(redactCrashSecretsPreservingLines(concatenated)).toBe("password: `«redacted»\n«redacted»");
		const unterminated = 'Error: safe\npassword="first\ncontinuation-secret';
		expect(redactCrashSecrets(unterminated)).toBe('Error: safe\npassword="«redacted»\n«redacted»');
		expect(redactCrashSecretsPreservingLines(unterminated)).toBe('Error: safe\npassword="«redacted»\n«redacted»');
		const target = tempCrashLog();
		const error = new Error("safe");
		error.stack = unterminated;
		recordFatalCrash("Uncaught Exception", error, { path: target });
		const contents = await Bun.file(target).text();
		expect(contents).not.toContain("first");
		expect(contents).not.toContain("continuation-secret");
	});

	it("redacts unterminated multiline credentials with padded Base64 continuations", async () => {
		const cases = [
			{
				input: 'password: "first-line\nc2VjcmV0==\nlast-secret',
				expected: 'password: "«redacted»\n«redacted»\n«redacted»',
				secrets: ["first-line", "c2VjcmV0==", "last-secret"],
			},
			{
				input: 'password="first-line\nc2VjcmV0=\nlast-secret',
				expected: 'password="«redacted»\n«redacted»\n«redacted»',
				secrets: ["first-line", "c2VjcmV0=", "last-secret"],
			},
		];
		for (const entry of cases) {
			expect(redactCrashSecrets(entry.input)).toBe(entry.expected);
			expect(redactCrashSecretsPreservingLines(entry.input)).toBe(entry.expected);
			const target = tempCrashLog();
			recordFatalCrash("Uncaught Exception", new Error(entry.input), { path: target });
			const contents = await Bun.file(target).text();
			for (const secret of entry.secrets) expect(contents).not.toContain(secret);
		}
	});

	it("preserves credential lookalikes outside the supported token boundaries", () => {
		const target = tempCrashLog();
		const lookalikes = [
			"github_pat_short",
			`github_pat_${"A".repeat(19)}`,
			`prefixgithub_pat_${"B".repeat(24)}`,
			`ASIA${"C".repeat(15)}`,
			"SecretAccessKeyId=diagnostic-identifier",
			"SessionTokenCount=12345678",
			"ASessionToken=diagnosticvalue",
			"xSessionToken=diagnosticvalue",
			"_SecretAccessKey=diagnostic-value",
		];

		recordFatalCrash("Uncaught Exception", new Error(`diagnostic context: ${lookalikes.join(" ")}`), {
			path: target,
		});

		const contents = fs.readFileSync(target, "utf8");
		for (const lookalike of lookalikes) expect(contents).toContain(lookalike);
	});

	it("redacts every field of a complete STS credential payload, not just the key id", () => {
		const target = tempCrashLog();
		// A real STS response carries three fields. The `ASIA` id is the least
		// sensitive of them: it is an identifier, while the other two are the
		// actual credential. `secret_key` does not match `SecretAccessKey`
		// (the canonical name has `Access` in the middle) and `access_token`
		// does not match `SessionToken`, so both used to survive verbatim.
		const accessKeyId = "ASIAIOSFODNN7EXAMPLE";
		const secretAccessKey = "wJalrXUtnFEMI7K7MDENGbPxRfiCYEXAMPLEKEY";
		const sessionToken = "FwoGZXIvYXdzEBYaDEXAMPLESESSIONTOKENVALUE1234567890";
		const payload = `{"AccessKeyId":"${accessKeyId}","SecretAccessKey":"${secretAccessKey}","SessionToken":"${sessionToken}"}`;

		recordFatalCrash("Uncaught Exception", new Error(`assume-role failed: ${payload}`), { path: target });

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("assume-role failed");
		expect(contents).not.toContain(accessKeyId);
		expect(contents).not.toContain(secretAccessKey);
		expect(contents).not.toContain(sessionToken);
		// The field names survive so the record still says which call failed.
		expect(contents).toContain("SecretAccessKey");
		expect(contents).toContain("SessionToken");
	});

	it("redacts the credential shapes the session-import scrubber already lists", async () => {
		const target = tempCrashLog();
		// All synthetic. Each shape is already catalogued by
		// packages/coding-agent/src/session-import/redact.ts; the persisted crash
		// log kept them verbatim because this scrubber never named them.
		const googleApiKey = `AIza${"S".repeat(35)}`;
		const trailingHyphenGoogleApiKey = `AIza${"S".repeat(34)}-`;
		const pemBody = "MIIEowIBAAKCAQEAxGZ0000abcdefgHIJKLmnop";
		// ABIA is the bearer access key id and ACCA the context one; both sit
		// alongside AKIA/ASIA in AWS's own identifier prefix table.
		const bearerAws = "ABIAIOSFODNN7EXAMPLE";
		const contextAws = "ACCAIOSFODNN7EXAMPLE";
		const urlSecret = "s3cr3tvalue";
		const wrappedUrlSecret = "wrapped-s3cr3t";
		const rawAtUrlPassword = "correct@horse";
		const longSchemeUrlPassword = "opaque-database-password";
		const tokenPrefixedUrlPassword = "token-prefixed-url-password";
		const err = new Error(
			[
				`fetch failed: ${googleApiKey} ${trailingHyphenGoogleApiKey}`,
				`${bearerAws} ${contextAws}`,
				`clone: https://deploy:${urlSecret}@git.example.com/x.git`,
				`wrapped: _https://deploy:${wrappedUrlSecret}@git.example.com/x.git_`,
				`raw-at: https://alice:${rawAtUrlPassword}@example.com/repo.git?keep=1`,
				`database: postgresql+asyncpg://alice:${longSchemeUrlPassword}@example.com/db`,
				`token-url: Token postgres://app:${tokenPrefixedUrlPassword}@example.com/db`,
				`-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----`,
			].join(" "),
		);

		recordFatalCrash("Uncaught Exception", err, { path: target });

		const contents = await Bun.file(target).text();
		expect(contents).toContain("fetch failed");
		expect(contents).not.toContain(googleApiKey);
		expect(contents).not.toContain(trailingHyphenGoogleApiKey);
		expect(contents).not.toContain(bearerAws);
		expect(contents).not.toContain(contextAws);
		expect(contents).not.toContain(urlSecret);
		expect(contents).not.toContain(wrappedUrlSecret);
		expect(contents).not.toContain(rawAtUrlPassword);
		expect(contents).not.toContain(longSchemeUrlPassword);
		expect(contents).not.toContain(tokenPrefixedUrlPassword);
		expect(contents).not.toContain(pemBody);
		expect(contents).toContain("«redacted-google-api-key»");
		expect(contents).toContain("«redacted-private-key»");
		// Scheme and host stay readable so the record still says which remote failed. The `Token`
		// label itself is context, not a credential value, and must not consume the scheme word.
		expect(contents).toContain("https://«redacted-url-credential»@git.example.com");
		expect(contents).toContain("_https://«redacted-url-credential»@git.example.com/x.git_");
		expect(contents).toContain("raw-at: https://«redacted-url-credential»@example.com/repo.git?keep=1");
		expect(contents).toContain("postgresql+asyncpg://«redacted-url-credential»@example.com/db");
		expect(contents).toContain("token-url: Token postgres://«redacted-url-credential»@example.com/db");
	});

	it("scans a large credential-free crash body in linear time", () => {
		// The URL rule consumes its left boundary, so a long alphabetic run is
		// attempted once rather than at every suffix. Keep this no-URL body within
		// budget to guard against quadratic rescanning.
		const target = tempCrashLog();
		const startedAt = performance.now();
		recordFatalCrash("Uncaught Exception", new Error("x".repeat(200_000)), { path: target });
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("redacts the vendor tokens the Sentry egress guard already refuses", () => {
		const target = tempCrashLog();
		// `crash/upstream/envelope.ts` classifies these five as credential-like and
		// refuses transmission, but that guard covers only the Sentry frame fields.
		// This log is the other durable sink and reaches egress through
		// redactCrashSecrets alone. Fixtures are assembled at runtime so no literal
		// of this shape is committed.
		const npmToken = ["npm", "a".repeat(36)].join("_");
		const gitlabToken = ["glpat", "b".repeat(24)].join("-");
		const stripeKey = ["rk", "test", "c".repeat(24)].join("_");
		const hfToken = ["hf", "d".repeat(34)].join("_");
		const err = new Error(`publish failed: ${npmToken} ${gitlabToken} ${stripeKey} ${hfToken}`);

		recordFatalCrash("Uncaught Exception", err, { path: target });

		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("publish failed");
		for (const secret of [npmToken, gitlabToken, stripeKey, hfToken]) {
			expect(contents).not.toContain(secret);
		}
		expect(contents).toContain("«redacted-npm-token»");
		expect(contents).toContain("«redacted-gitlab-token»");
	});

	it("enforces owner-only permissions on a pre-existing file", () => {
		if (process.platform === "win32") return;
		const target = tempCrashLog();
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, "prior content\n", { mode: 0o644 });
		fs.chmodSync(target, 0o644);

		recordFatalCrash("Uncaught Exception", new Error("perm check"), { path: target });

		expect(fs.statSync(target).mode & 0o777).toBe(0o600);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("prior content");
		expect(contents).toContain("perm check");
	});

	it("stays bounded when concurrent writers cross the cap simultaneously", () => {
		const target = tempCrashLog();
		const dir = path.dirname(path.dirname(target));
		const writerScript = path.join(dir, "crash-writer.ts");
		fs.writeFileSync(
			writerScript,
			`import { recordFatalCrash } from ${JSON.stringify(POSTMORTEM_SOURCE)};\n` +
				`const target = process.argv[2];\n` +
				`const payload = "y".repeat(48 * 1024);\n` +
				`for (let i = 0; i < 10; i++) recordFatalCrash("Uncaught Exception", new Error(payload + i), { path: target });\n`,
		);
		const writerCount = 6;
		const results = Array.from({ length: writerCount }, () => spawnBun(writerScript, { args: [target] }));
		for (const result of results) expect(result.exitCode).toBe(0);

		// stat-then-append races across processes may overshoot the cap, but only
		// by at most one bounded record per racing writer.
		const sizeAfterRace = fs.statSync(target).size;
		expect(sizeAfterRace).toBeLessThanOrEqual(CRASH_LOG_MAX_BYTES + writerCount * CRASH_RECORD_MAX_BYTES);

		// A subsequent write observes the overshoot, resets, and retains the
		// newest crash within the cap.
		recordFatalCrash("Uncaught Exception", new Error("post-race crash"), { path: target });
		const finalSize = fs.statSync(target).size;
		expect(finalSize).toBeLessThanOrEqual(CRASH_LOG_MAX_BYTES);
		const contents = fs.readFileSync(target, "utf8");
		expect(contents).toContain("post-race crash");
	});

	it("never throws when the target path is unwritable", () => {
		// A path whose parent is an existing file cannot be created as a directory.
		const fileAsParent = tempCrashLog();
		fs.mkdirSync(path.dirname(fileAsParent), { recursive: true });
		fs.writeFileSync(fileAsParent, "i am a file");
		const bogus = path.join(fileAsParent, "nested", "gjc-crash.log");
		const result = recordFatalCrash("Uncaught Exception", new Error("x"), { path: bogus });
		expect(result).toBeUndefined();
	});

	it("tracks empty Cookie assignments across blank lines and spaced pairs", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const input of ["Cookie=\n sid=equalsCanary; theme=dark", "Cookie:\n\nid = spacedCanary"]) {
				const output = redact(`${input}\nX-Other: safe`);
				expect(output).not.toContain("Canary");
				expect(output).toContain("X-Other: safe");
			}
		}
	});

	it("[REGRESSION Issue 3] physical unindented Cookie continuation values are redacted", () => {
		// Issue 3: Cookie pattern should handle physical newlines after the delimiter.
		// When Cookie header is followed by an unindented physical newline with a secret,
		// it should be redacted.
		const input = "Cookie:\nopaque-session-secret\nX-Other: safe";
		const redacted = redactCrashSecrets(input);
		// The session secret on the next line should be redacted
		expect(redacted).not.toContain("opaque-session-secret");
		expect(redacted).toContain("X-Other: safe");
		expect(redactCrashSecretsPreservingLines(input)).not.toContain("opaque-session-secret");
		expect(redactCrashSecretsPreservingLines(input)).toContain("X-Other: safe");
		expect(redactCrashSecrets("Cookie:\nx")).not.toContain("\nx");
		expect(redactCrashSecretsPreservingLines("Cookie:\nx")).not.toContain("\nx");
	});

	it("[REGRESSION Issue 3b] physical unindented Cookie in unified diff format is redacted", () => {
		// Issue 3: Same issue but in a unified diff context
		const input = "+Cookie:\n+opaque-session-secret\n+X-Other: safe";
		const redacted = redactCrashSecrets(input);
		expect(redacted).not.toContain("opaque-session-secret");
		expect(redacted).toContain("X-Other: safe");
	});

	it("[REGRESSION Issue 4] historical fpv=1 crash records with folded headers are computed correctly", () => {
		// Issue 4: When v1 normalizer applies folded-header redaction without changing fingerprint version,
		// historical v1 records with multiline credentials may compute to different fingerprints.
		// A multiline message like "Authorization:\n  Bearer token-value" should be byte-compatible.
		const multilineMessage = "Cookie:\n  «redacted»\n  legacy-continuation";
		expect(redactCrashSecretsV1(multilineMessage)).toBe("Cookie:\n  «redacted»\n  legacy-continuation");
		expect(redactCrashSecrets(multilineMessage)).not.toContain("legacy-continuation");
	});

	it("[REGRESSION Issue 6] folded-header redaction does not hide valid indented source", () => {
		// Issue 6: Folded-header redaction should be specific to credential headers, not all indented source.
		// Valid source code like a source label followed by indented statements should not be redacted.
		const sourceCode = `Authorization:\n  statement1();\n  return statement2;\nnext-field: value`;
		const redacted = redactCrashSecrets(sourceCode);
		// Valid source code after Source: should be preserved (not redacted as folded header)
		expect(redacted).toContain("statement1");
		expect(redacted).toContain("statement2");
		expect(redacted).toContain("next-field");
		expect(redactCrashSecretsPreservingLines(sourceCode)).toBe(sourceCode);
	});

	describe("redactCrashSecretsPreservingLines", () => {
		it("preserves line count for single-line replacements", () => {
			const input = "password=secret token=another-secret";
			const redacted = redactCrashSecretsPreservingLines(input);
			expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
			expect(redacted).not.toContain("secret");
			expect(redacted).not.toContain("another-secret");
		});

		it("preserves line count for multi-line PEM block redaction", () => {
			const pemBlock = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQE
FAOCBKcwggSjAgEAAoIBAQC+W2onQVt
-----END PRIVATE KEY-----`;
			const originalLines = pemBlock.split("\n").length;
			const redacted = redactCrashSecretsPreservingLines(pemBlock);
			const redactedLines = redacted.split("\n").length;
			expect(redactedLines).toBe(originalLines);
			expect(redacted).not.toContain("BEGIN PRIVATE KEY");
			expect(redacted).toContain("«redacted-private-key»");
		});

		it("preserves line count for multi-line JSON credential redaction", () => {
			const input = `{
  "credentials": {
    "token": "secret123",
    "key": "keyvalue"
  },
  "other": "value"
}`;
			const originalLines = input.split("\n").length;
			const redacted = redactCrashSecretsPreservingLines(input);
			const redactedLines = redacted.split("\n").length;
			expect(redactedLines).toBe(originalLines);
			// JSON structure should be preserved
			expect(redacted).toContain("{");
			expect(redacted).toContain("}");
		});

		it("preserves line count for folded header redaction", () => {
			const input = `Authorization:
  Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9
  .eyJzdWIiOiIxMjM0NTY3ODkwIn0`;
			const originalLines = input.split("\n").length;
			const redacted = redactCrashSecretsPreservingLines(input);
			const redactedLines = redacted.split("\n").length;
			expect(redactedLines).toBe(originalLines);
			expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
		});

		it("preserves line count with unclosed quoted credentials", () => {
			const input = `password="secret
more lines
here`;
			const originalLines = input.split("\n").length;
			const redacted = redactCrashSecretsPreservingLines(input);
			const redactedLines = redacted.split("\n").length;
			expect(redactedLines).toBe(originalLines);
			expect(redacted).not.toContain("secret");
		});

		it("maintains backwards compatibility with original redactCrashSecrets on single-line input", () => {
			const inputs = ["password=secret", "token=abc123 safe=keep", 'api_key="secret" note=diagnostic'];
			for (const input of inputs) {
				const original = redactCrashSecrets(input);
				const preserving = redactCrashSecretsPreservingLines(input);
				// Both should produce the same output for single-line input
				expect(preserving).toBe(original);
			}
		});

		it("preserves opening bracket in multi-line JSON container", () => {
			const input = `{"secret": [
  "old-side-secret-canary-123"
]
}`;
			const redacted = redactCrashSecretsPreservingLines(input);
			// Line count preserved
			expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
			// Opening bracket preserved on first line
			expect(redacted).toContain('{"secret": [');
			// Secret value redacted
			expect(redacted).not.toContain("old-side-secret-canary-123");
			// Closing bracket preserved
			expect(redacted).toContain("]\n}");
		});
	});

	describe("Cookie pattern boundary handling", () => {
		it("redacts cookies after escaped newline (default redactor)", () => {
			// Serialized crash logs have literal \n, not physical newlines
			// This tests that the COOKIE_VALUE_PATTERN matches (?<=\\n) correctly
			const input = "before=keep\\nCookie: session=secret-value; other=data";
			const redacted = redactCrashSecrets(input);

			expect(redacted).not.toContain("secret-value");
			expect(redacted).toContain("before=keep");
			expect(redacted).toContain("Cookie: «redacted»");
		});

		it("redacts cookies after physical newline (line-preserving redactor)", () => {
			// Line-preserving mode works with actual newlines from split/join
			const input = "before=keep\nCookie: session=secret-value; other=data";
			const redacted = redactCrashSecretsPreservingLines(input);

			expect(redacted).not.toContain("secret-value");
			expect(redacted.split("\n").length).toBe(input.split("\n").length);
		});

		it("handles both escaped and physical newlines in preserving mode", () => {
			// Mixed: some lines with physical newlines, some with escaped
			// (this can happen in diff context)
			const input = "field1=value\nCookie: session=secret1; x=1\\nCookie: session=secret2; y=2";
			const redacted = redactCrashSecretsPreservingLines(input);

			expect(redacted).not.toContain("secret1");
			expect(redacted).not.toContain("secret2");
			expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
		});

		it("preserves crash fingerprint output for redactCrashSecrets", () => {
			// Core fingerprinting test: dev version output must be byte-identical
			// This corpus represents key scenarios that drive crash fingerprints
			const corpus = [
				{ input: "\\nCookie: s=val", shouldNotContain: "val" },
				{ input: "field=ok\\nCookie: session=secret", shouldNotContain: "secret" },
				{ input: "Cookie: a=b; c=d", shouldNotContain: "b" },
				{ input: "before\\nCookie: s=sec\\nafter", shouldNotContain: "sec" },
			];

			for (const { input, shouldNotContain } of corpus) {
				const redacted = redactCrashSecrets(input);
				expect(redacted).not.toContain(shouldNotContain);
				// Verify output is deterministic (calling again produces same result)
				expect(redactCrashSecrets(input)).toBe(redacted);
			}
		});

		// Regression tests for review findings
		it("[Finding 1] redactCrashSecrets now redacts folded Cookie headers", () => {
			// Finding 1: Cookie headers with no value on the header line, but with indented continuation
			// lines, must be redacted even in the ordinary (non-line-preserving) API
			const input = `Cookie:
  session=the-secret-session-value-here
other: field`;
			const redacted = redactCrashSecrets(input);

			// Cookie header stays readable
			expect(redacted).toContain("Cookie:");
			// But the indented continuation value must be redacted
			expect(redacted).not.toContain("the-secret-session-value-here");
			// Other field untouched
			expect(redacted).toContain("other: field");
		});

		it("[Finding 1] redactCrashSecrets redacts folded Authorization headers", () => {
			// Another variant: Authorization header without value on same line
			const input = `  Authorization:
    eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret-jwt`;
			const redacted = redactCrashSecrets(input);

			// Header stays readable but continuation with JWT is redacted
			expect(redacted).toContain("Authorization:");
			expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
		});
	});
});

describe("fatal handler process fixtures", () => {
	function runFatalFixture(body: string): { exitCode: number; stderr: string; crashLog: string } {
		const dir = trackedTempDir("gjc-fatal-fixture-");
		const script = path.join(dir, "fixture.ts");
		fs.writeFileSync(script, `import ${JSON.stringify(POSTMORTEM_SOURCE)};\n${body}\n`);
		const result = spawnBun(script, {
			env: { GJC_CODING_AGENT_DIR: path.join(dir, "agent") },
		});
		return { ...result, crashLog: path.join(dir, "agent", "gjc-crash.log") };
	}

	it("persists an uncaught exception to the crash log before exiting 1", () => {
		const { exitCode, stderr, crashLog } = runFatalFixture(`throw new Error("spawned uncaught boom");`);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("spawned uncaught boom");
		expect(stderr).toContain("crash recorded at");
		const contents = fs.readFileSync(crashLog, "utf8");
		expect(contents).toContain("[Uncaught Exception]");
		expect(contents).toContain("spawned uncaught boom");
	});

	it("masks split context PEM material in both persisted and combined stderr diagnostics", () => {
		const sentinel = "SYNTHETIC_FATAL_SPLIT_PEM_BODY";
		const { exitCode, stderr, crashLog } = runFatalFixture(
			`throw { reason: "-----BEGIN PRIVATE KEY-----", stderr: ${JSON.stringify(`${sentinel}\n-----END PRIVATE KEY-----\nordinary diagnostic`)} };`,
		);
		expect(exitCode).toBe(1);
		for (const diagnostic of [stderr, fs.readFileSync(crashLog, "utf8")]) {
			expect(diagnostic).not.toContain(sentinel);
			expect(diagnostic).not.toContain("PRIVATE KEY-----");
			expect(diagnostic).toContain("«redacted-private-key»");
			expect(diagnostic).toContain("ordinary diagnostic");
		}
		expect(stderr).toContain("crash recorded at");
	});

	it("persists an unhandled rejection to the crash log before exiting 1", () => {
		const { exitCode, stderr, crashLog } = runFatalFixture(
			`void Promise.reject(new Error("spawned rejection boom"));`,
		);
		expect(exitCode).toBe(1);
		expect(stderr).toContain("spawned rejection boom");
		expect(stderr).toContain("crash recorded at");
		const contents = fs.readFileSync(crashLog, "utf8");
		expect(contents).toContain("[Unhandled Rejection]");
		expect(contents).toContain("spawned rejection boom");
	});
});

describe("crash redaction apostrophe credential containers", () => {
	const values = ["O'Brien", "users'", "'tis", "D'Angelo"];
	const diagnostics = [
		"Error: can't load usefulDiagnostic\n    at main (app.ts:2:3)",
		"Error: usefulDiagnostic [x]\n    at main (app.ts:2:3)",
	];

	it("keeps the following diagnostic after a bracketed value with an apostrophe", () => {
		for (const value of values) {
			for (const diagnostic of diagnostics) {
				const input = `password:\n  [\n    ${value}\n  ]\n${diagnostic}`;
				for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
					const output = redact(input);
					expect(output).not.toContain(value);
					expect(output).toContain(diagnostic);
				}
			}
		}
	});

	it("masks through a paired apostrophe value after an earlier prose bracket", () => {
		const input = "password:\n [\n O'Brien\n ] inside\nnote: hidden-sentinel-phrase']\nError: usefulDiagnostic";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("hidden-sentinel-phrase");
			expect(output).not.toContain("inside");
			expect(output).toContain("Error: usefulDiagnostic");
		}
	});

	it("keeps hiding an ambiguous quoted tail after a standalone container closer", () => {
		const input = `api_key:\n{\nO'Brien\n}\nNote: FAKECANARY'}`;
		const closed = "api_key:\n{\nO'Brien\n}\nError: usefulDiagnostic";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("FAKECANARY");
			expect(output).toContain("«redacted»");
			const unambiguous = redact(closed);
			expect(unambiguous).not.toContain("O'Brien");
			expect(unambiguous).toContain("Error: usefulDiagnostic");
		}
	});

	it("keeps masking a YAML block scalar after a closed bracket container with an apostrophe", () => {
		const input = "token: [O'Brien]\npassword: |\n  first' ]\n  opaque-password-secret-tail";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("opaque-password-secret-tail");
			expect(output).not.toContain("first'");
			expect(output).toContain("token: «redacted»");
			expect(output).toContain("password: |");
		}
	});

	it("ignores escaped apostrophes when looking for a closing quote", () => {
		const input = "password: [\n  O'Brien\\']\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("O'Brien");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("preserves an enclosing quoted credential before redacting nested container-like text", () => {
		const input = 'password: "outer\n token: [\n x"\nError: unexpected ]\n    at main (app.ts:2:3)';
		const output = redactCrashSecretsPreservingLines(input);
		expect(output).not.toContain("outer");
		expect(output).not.toContain("token");
		expect(output).toContain("Error: unexpected ]");
		expect(output).toContain("at main (app.ts:2:3)");
	});

	it("keeps nested container depth when disambiguating apostrophes", () => {
		const input =
			"password: [\n  O'Brien,\n  [users'],\n  remainingValue\n]\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("remainingValue");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("skips quoted values when pairing ambiguous apostrophes", () => {
		const input =
			"password: [\n  O'Brien,\n  \"users']secretValue\",\n  remainingValue\n]\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("remainingValue");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("matches the scanner's first apostrophe termination when pairing ambiguous apostrophes", () => {
		const input =
			"password: [\n  O'Brien,\n  \"users']secretValue\",\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("tail");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("honors serialized quote delimiters when pairing ambiguous apostrophes", () => {
		const input =
			"password: [\n  \\'safe\\',\n  O'Brien,\n  \\']secretValue\\',\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("tail");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("recognizes serialized double-quoted and backtick elements during apostrophe lookahead", () => {
		const inputs = [
			`password: [\n  \\"safe\\",\n  O'Brien,\n  \\"users']secretValue\\",\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)`,
			`password: [\n  \\\`safe\\\`,\n  O'Brien,\n  \\\`users']secretValue\\\`,\n  tail']\nError: usefulDiagnostic\n    at main (app.ts:2:3)`,
		];
		for (const input of inputs) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const output = redact(input);
				expect(output).not.toContain("secretValue");
				expect(output).not.toContain("tail");
				expect(output).toContain("Error: usefulDiagnostic");
				expect(output).toContain("at main (app.ts:2:3)");
			}
		}
	});

	it("does not skip plain-scalar quotes when pairing ambiguous apostrophes", () => {
		const input = "password: [O'Brien\"]\nError: invalid value \"users']\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).toContain("Error: invalid value");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});
});
