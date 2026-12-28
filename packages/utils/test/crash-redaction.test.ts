import { describe, expect, it } from "bun:test";
import { redactCrashSecrets, redactCrashSecretsPreservingLines, redactCrashSecretsV1 } from "../src/crash-redaction";
import { redactCrashSecrets as redactCrashSecretsV2Frozen } from "../src/crash-redaction-v2";
import {
	redactCrashSecretsV1 as redactCrashSecretsV1Frozen,
	redactCrashSecrets as redactCrashSecretsV3Frozen,
} from "../src/crash-redaction-v3";
import { redactCrashSecrets as redactCrashSecretsV4Frozen } from "../src/crash-redaction-v4";

const REFERENCE_BARE_AWS_SECRET_KEY_PATTERN =
	/(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]{0,39}[/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g;

describe("redactCrashSecrets precheck boundaries and parity", () => {
	it("does not skip standalone option-shaped assignments or containers", () => {
		for (const input of [
			"--password=sample-value",
			'-password="sample-value"',
			'--password={"entry":"sample-value"}',
		]) {
			expect(redactCrashSecretsV1(input)).toBe(redactCrashSecretsV1Frozen(input));
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const output = redact(input);
				expect(output).not.toContain("sample-value");
				expect(output).toContain("«redacted»");
			}
		}
	});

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

	it("masks frame-shaped continuations and later lines after unterminated quoted values", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = [
					"database: postgresql+asyncpg://host/db",
					'password="secret',
					"    at stackFrame (file.ts:1:2)",
					"after=keep",
				].join(newline);
				expect(redact(input)).toBe(
					["database: postgresql+asyncpg://host/db", 'password="«redacted»', "«redacted»", "«redacted»"].join(
						newline,
					),
				);
			}
			expect(redact('token: "prefix\n  continuation-secret\nend"')).toBe(
				'token: "«redacted»\n«redacted»\n«redacted»"',
			);
		}
	});

	it("conservatively masks opaque unindented continuations after unterminated quotes", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = [
					"Error: boom",
					'password: "unterminated',
					"opaque-secret-value",
					"    at keptFrame (app.ts:3:1)",
				].join(newline);
				const redacted = redact(input);
				expect(redacted).not.toContain("unterminated");
				expect(redacted).not.toContain("opaque-secret-value");
				expect(redacted.split(/\r?\n/)).toEqual([
					"Error: boom",
					'password: "«redacted»',
					"«redacted»",
					"«redacted»",
				]);
			}
		}
	});

	it("masks assignment- and header-shaped lines inside unterminated quoted credentials", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = [
					'password: "unterminated',
					"debug=opaque-secret",
					"X-Debug: opaque-header-secret",
					"    at keptFrame (app.ts:3:1)",
				].join(newline);
				const redacted = redact(input);
				expect(redacted).not.toContain("opaque-secret");
				expect(redacted).not.toContain("opaque-header-secret");
				expect(redacted.split(/\r?\n/)).toEqual([
					'password: "«redacted»',
					"«redacted»",
					"«redacted»",
					"«redacted»",
				]);
			}
			expect(redact('password: "unterminated\ndebug=opaque-secret').split("\n")).toEqual([
				'password: "«redacted»',
				"«redacted»",
			]);
		}
	});

	it("masks frame-shaped continuations inside unterminated quoted credentials", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = [
					'password: "unterminated',
					"at =opaque-assignment-secret",
					"at = opaque-spaced-secret",
					"at noon",
					"debug=opaque-prose-secret",
					"    at frameLike (not-a-location)",
					"    at stackFrame (file.ts:1:2) trailing=opaque-tail-secret",
					"    at keptFrame (app.ts:3:1)",
					"after=opaque-after-frame-secret",
					"    at laterFrame (app.ts:4:1)",
					"tail=opaque-tail-secret",
				].join(newline);
				const redacted = redact(input);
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
					expect(redacted).not.toContain(secret);
				}
				expect(redacted.split(/\r?\n/)).toEqual([
					'password: "«redacted»',
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
					"«redacted»",
				]);
			}
		}
	});

	it("masks synthetic stack-frame shapes inside unterminated quoted credentials", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const frames = [
					"+    at async publish (file.ts:2:3)",
					"    at fn (C:\\gjc\\file.ts:9:1)",
					"    at /opt/app/file.ts:3:4",
					"    at fn (node:internal/process/task_queues:105:5)",
				];
				const redacted = redact(['password: "operating-secret', ...frames].join(newline));
				expect(redacted.split(/\r?\n/)).toEqual(['password: "«redacted»', ...frames.map(() => "«redacted»")]);
			}
			expect(redact('password="    at frame (file.ts:1:2)\nnext-secret')).toBe('password="«redacted»\n«redacted»');
		}
	});

	it("masks escaped interior quotes and keeps ambiguous continuations masked", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const escapedOpening = `password=\\"prefix\\"\\${newline}leak=opaque-secret`;
				const escapedOddInterior = `password=\\"prefix\\\\\\"${newline}leak=opaque-secret`;
				for (const input of [escapedOpening, escapedOddInterior]) {
					for (const secret of ["prefix", "leak=opaque-secret"]) expect(redact(input)).not.toContain(secret);
					const lines = redact(input).split(/\r?\n/);
					expect(lines[0]).toContain("«redacted»");
					expect(lines[1]).toBe("«redacted»");
				}
				const evenClosing = `password=\\"prefix\\\\"${newline}next=keep`;
				const redacted = redact(evenClosing);
				expect(redacted).not.toContain("prefix");
				expect(redacted.split(/\r?\n/)[1]).toBe("next=keep");
			}
		}
	});

	it("continues quoted credentials across physical lines only for odd trailing backslash runs", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const diagnostics = ["TypeError: useful diagnostic", "    at run (file.ts:1:2)"].join(newline);
				for (const quote of ['"', '\\"']) {
					const closed = `password=${quote}private-value${quote}`;
					for (const count of [2, 4]) {
						const output = redact(closed + "\\".repeat(count) + newline + diagnostics);
						expect(output).not.toContain("private-value");
						expect(output).toContain(newline + diagnostics);
					}
					for (const count of [1, 3]) {
						const output = redact(closed + "\\".repeat(count) + newline + "opaque-secret-fragment");
						expect(output).not.toContain("private-value");
						expect(output.split(newline).slice(1)).toEqual(["«redacted»"]);
					}
				}
			}
		}
	});

	it("preserves diagnostics after even-backslash quoted credential openers", () => {
		const redacted = "«redacted»";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const closed = String.raw`password=\\"first${newline}second"${newline}after=diagnostic-keep`;
				expect(redact(closed)).toBe(
					String.raw`password=\\"${redacted}${newline}${redacted}"${newline}after=diagnostic-keep`,
				);

				const closedBeforeSlash = String.raw`password=\\"first${newline}second"/>${newline}after=diagnostic-keep`;
				expect(redact(closedBeforeSlash)).toBe(
					String.raw`password=\\"${redacted}${newline}${redacted}"/>${newline}after=diagnostic-keep`,
				);
			}
		}
	});

	it("keeps even-backslash quoted credentials masked after continuation backslashes", () => {
		const redacted = "«redacted»";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const continuation = String.raw`password=\\"first\\"` + "\\" + newline + "opaque-secret-fragment";
				expect(redact(continuation)).toBe([String.raw`password=\\"${redacted}`, redacted].join(newline));

				const frame = "    at keptFrame (app.ts:3:1)";
				const closed = String.raw`password=\\"first\\"` + newline + frame;
				expect(redact(closed)).toBe([String.raw`password=\\"${redacted}\\"`, frame].join(newline));
			}
		}
	});

	it("masks secrets after escaped interior quotes in first-line-closed even-backslash values", () => {
		const redacted = "«redacted»";
		const diagnostic = "note=keep";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				for (const nextLine of ["after=keep", "    at keptFrame (app.ts:3:1)"]) {
					const input = String.raw`password=\\"first\" opaque-secret"` + newline + nextLine;
					const output = redact(input);
					expect(output).not.toContain("first");
					expect(output).not.toContain("opaque-secret");
					const expected = [String.raw`password=\\"${redacted}"`, nextLine].join(newline);
					expect(output).toBe(expected);
					expect(redact(output)).toBe(expected);

					const withDiagnostic =
						String.raw`password=\\"first\" opaque-secret"` + ` ${diagnostic}` + newline + nextLine;
					const diagnosticOutput = redact(withDiagnostic);
					expect(diagnosticOutput).not.toContain("first");
					expect(diagnosticOutput).not.toContain("opaque-secret");
					const expectedDiagnostic = [String.raw`password=\\"${redacted}" ${diagnostic}`, nextLine].join(newline);
					expect(diagnosticOutput).toBe(expectedDiagnostic);
					expect(redact(diagnosticOutput)).toBe(expectedDiagnostic);

					const withSuffix =
						String.raw`password=\\"first\" opaque-secret"battery-staple` + ` ${diagnostic}` + newline + nextLine;
					const suffixOutput = redact(withSuffix);
					expect(suffixOutput).not.toContain("opaque-secret");
					expect(suffixOutput).not.toContain("battery-staple");
					expect(suffixOutput).toBe(expectedDiagnostic);
					expect(redact(suffixOutput)).toBe(expectedDiagnostic);
				}
			}
		}
	});

	it("preserves normal closes for even-backslash single-quoted and backtick credentials", () => {
		const redacted = "«redacted»";
		const diagnostic = "note=keep";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				for (const nextLine of ["after=keep", "    at keptFrame (app.ts:3:1)"]) {
					for (const quote of ["'", "`"]) {
						const input = `password=\\\\${quote}first${quote} ${diagnostic}${newline}${nextLine}`;
						const expected = `password=\\\\${quote}${redacted}${quote} ${diagnostic}${newline}${nextLine}`;
						const output = redact(input);
						expect(output).not.toContain("first");
						expect(output).toBe(expected);
						expect(redact(output)).toBe(expected);
					}
				}
			}
		}
	});

	it("masks even-backslash unterminated backtick values with a lone trailing backslash at EOF", () => {
		const redacted = "«redacted»";
		const evenBacktickOpener = "\\\\`";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const key of ["password", "api_key", "userPassword", "userApiKey"]) {
				for (const newline of ["", "\n", "\r\n"]) {
					const input = `${key}=${evenBacktickOpener}opaque-secret\\${newline}`;
					const expected = `${key}=${evenBacktickOpener}${redacted}${newline}`;
					expect(redact(input)).toBe(expected);
					expect(redact(input)).not.toContain("opaque-secret");
				}
			}
		}
	});

	it("keeps odd-backslash and unclosed quoted credentials masked through EOF", () => {
		const redacted = "«redacted»";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const oddOpener = String.raw`password=\"first${newline}second"${newline}after=opaque-secret`;
				expect(redact(oddOpener).split(/\r?\n/)).toEqual([String.raw`password=\"${redacted}`, redacted, redacted]);

				const unclosedEvenOpener = String.raw`password=\\"first${newline}after=opaque-secret`;
				expect(redact(unclosedEvenOpener).split(/\r?\n/)).toEqual([String.raw`password=\\"${redacted}`, redacted]);
			}
		}
	});

	it("masks odd-backslash nested assignments and balanced stack quotes through external close", () => {
		const redacted = "«redacted»";
		const backslash = "\\";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				for (const nestedLine of [
					`token=${backslash}"inner${backslash}"`,
					`"token"=${backslash}"inner${backslash}"`,
					`${backslash}"token${backslash}": ${backslash}"inner${backslash}"`,
					`${backslash}"apiKey${backslash}": ${backslash}"inner${backslash}"`,
					`stack ${backslash}"literal${backslash}"`,
				]) {
					const open = [`password=${backslash}"first`, nestedLine, "opaque-tail"].join(newline);
					expect(redact(open)).toBe([`password=${backslash}"${redacted}`, redacted, redacted].join(newline));

					const closed = [
						`password=${backslash}"first`,
						nestedLine,
						`opaque-tail${backslash}"`,
						"after=diagnostic-keep",
					].join(newline);
					expect(redact(closed)).toBe(
						[
							`password=${backslash}"${redacted}`,
							redacted,
							`${redacted}${backslash}"`,
							"after=diagnostic-keep",
						].join(newline),
					);
				}
			}
		}
	});

	it("masks escaped unterminated nested assignments through an unambiguous close or EOF", () => {
		const redacted = "«redacted»";
		const backslash = "\\";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				for (const quote of ['"', "'", "`"]) {
					for (const nestedLine of [
						`apiKey=${backslash}${quote} secret-value`,
						`"apiKey"=${backslash}${quote} secret-value`,
						`${backslash}"apiKey${backslash}": ${backslash}${quote} secret-value`,
					]) {
						const open = [`password=${backslash}${quote}outer`, nestedLine, "after=keep"].join(newline);
						const output = redact(open);
						for (const secret of ["outer", "secret-value", "after=keep"]) {
							expect(output).not.toContain(secret);
						}
						expect(output).toBe([`password=${backslash}${quote}${redacted}`, redacted, redacted].join(newline));

						const closed = [
							`password=${backslash}${quote}outer`,
							nestedLine,
							`opaque-tail${backslash}${quote}`,
							"after=diagnostic-keep",
						].join(newline);
						const closedOutput = redact(closed);
						for (const secret of ["outer", "secret-value", "opaque-tail"]) {
							expect(closedOutput).not.toContain(secret);
						}
						expect(closedOutput).toBe(
							[
								`password=${backslash}${quote}${redacted}`,
								redacted,
								`${redacted}${backslash}${quote}`,
								"after=diagnostic-keep",
							].join(newline),
						);
					}
				}
			}
		}
	});

	it("masks even-backslash openers with unmatched interior quotes at EOF without a newline", () => {
		const redacted = "«redacted»";
		const backslash = "\\";
		const evenBackslash = backslash.repeat(2);
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const key of ["password", "api_key", "userPassword", "userApiKey"]) {
				for (const quote of ['"', "'", "`"]) {
					const input = `${key}=${evenBackslash}${quote}first${backslash}${quote} opaque-tail`;
					const expected = `${key}=${evenBackslash}${quote}${redacted}`;
					expect(redact(input)).toBe(expected);
					expect(redact(input)).not.toContain("opaque-tail");

					const legacy = `${key}=${evenBackslash}${quote}${redacted}${backslash}${quote} opaque-tail`;
					expect(redactCrashSecretsV1(input)).toBe(legacy);
					expect(redactCrashSecretsV1(input)).toBe(redactCrashSecretsV1Frozen(input));
					expect(redactCrashSecretsV2Frozen(input)).toBe(legacy);
					expect(redactCrashSecretsV3Frozen(input)).toBe(legacy);
					expect(redactCrashSecretsV4Frozen(input)).toBe(legacy);
				}
			}
		}
	});

	it("keeps balanced stack literals on continuation lines from closing quotes", () => {
		const redacted = "«redacted»";
		const backslash = "\\";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const open = ['password="outer', `at " literal"${backslash}`, "opaque-tail"].join(newline);
				expect(redact(open)).toBe(['password="«redacted»', redacted, redacted].join(newline));

				const closed = [
					'password="outer',
					`at " literal"${backslash}`,
					'opaque-tail"',
					"after=diagnostic-keep",
				].join(newline);
				expect(redact(closed)).toBe(
					['password="«redacted»', redacted, `${redacted}"`, "after=diagnostic-keep"].join(newline),
				);
			}
		}
	});

	it("scans long escaped-quote multiline diagnostics linearly", () => {
		const candidateCount = 20_000;
		const mismatchedEscapedQuotes = Array.from(
			{ length: candidateCount },
			(_, index) => `${"\\".repeat(index % 2 === 0 ? 3 : 5)}"`,
		).join("");
		for (const newline of ["\n", "\r\n"]) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const escapedInput = `password=\\"${mismatchedEscapedQuotes}${newline}leak=opaque-secret`;
				const startedAt = performance.now();
				const escapedOutput = redact(escapedInput);
				expect(performance.now() - startedAt).toBeLessThan(1_000);
				expect(escapedOutput).toBe([`password=\\"«redacted»`, "«redacted»"].join(newline));

				const rawInput = `password="${mismatchedEscapedQuotes}${newline}leak=opaque-secret`;
				expect(redact(rawInput)).toBe([`password="«redacted»`, "«redacted»"].join(newline));
			}
		}
	});

	it("scans many adjacent single-line credential fields linearly", () => {
		const fieldCount = 4000;
		const fields = Array.from({ length: fieldCount }, (_, index) => `token="value-${index}"`).join(" ");
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const redacted = redact(`${fields} trailing=keep`);
			expect((redacted.match(/token="«redacted»"/g) ?? []).length).toBe(fieldCount);
			expect(redacted.endsWith(" trailing=keep")).toBe(true);
			expect(redacted).not.toContain("value-");
		}
	});

	it("masks the remaining lines when the folded scan work budget runs out", () => {
		const headers = 12;
		const input = [
			...Array.from({ length: headers }, () => ["password:", "  ["]).flat(),
			...Array.from({ length: headers }, () => "  ]"),
			"Note: tailCanary",
			"Error: keep",
		].join("\n");
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const redacted = redact(input);
			expect(redacted).not.toContain("tailCanary");
			expect(redacted).not.toContain("Error: keep");
			if (redact === redactCrashSecretsPreservingLines) {
				expect(redacted.split("\n")).toHaveLength(input.split("\n").length);
			}
		}
	});

	it("masks folded cookie values even when the input has no colon", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			expect(redact("Cookie=\nsid=private-value")).toBe("Cookie=«redacted»\n«redacted»");
			expect(redact("Set-Cookie=\r\nprivate-value")).toBe("Set-Cookie=«redacted»\r\n«redacted»");
			expect(redact("Cookie =\n\tprivate-value")).toBe("Cookie =«redacted»\n\t«redacted»");
		}
	});

	it("does not swallow a second credential header while masking a folded cookie", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const next of [
				"password=\ncorrect horse",
				"Set-Cookie=\nid = secondCanary",
				"\tpassword=\ncorrect horse",
				'"password"=\ncorrect horse',
				'"apiToken"=\ncorrect horse',
			]) {
				const result = redact(`Cookie=\nsid=one\n${next}`);
				expect(result).not.toMatch(/sid=one|correct horse|secondCanary/);
				expect(result.split("\n")).toHaveLength(4);
			}
		}
	});

	it("masks all indented lines after a credential header following a cookie", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = ["Cookie=", "sid=one", "password=", "  alpha", "  secondCanary"].join(newline);
				const result = redact(input);
				expect(result).not.toMatch(/sid=one|alpha|secondCanary/);
				expect(result.split("\n")).toHaveLength(5);
			}
		}
	});

	it("preserves line count and diagnostics after a folded credential container", () => {
		for (const newline of ["\n", "\r\n"]) {
			const input = ["Cookie=", "sid=one", "password=", "  [", "  alpha", "  ]", "Error: keep"].join(newline);
			const result = redactCrashSecretsPreservingLines(input);
			expect(result.split("\n")).toHaveLength(7);
			expect(result).not.toMatch(/sid=one|alpha/);
			expect(result.endsWith("Error: keep")).toBe(true);
		}
	});

	it("preserves diagnostics after apostrophes in folded credential containers", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const input = ["password=", "+  [", "+    user's token", "+  ]", "Error: keep"].join("\n");
			const result = redact(input);
			expect(result).not.toContain("user's token");
			expect(result).toContain("«redacted»");
			expect(result.endsWith("+  ]\nError: keep")).toBe(true);
			expect(redact(input.replace("Error: keep", "Error: can't connect"))).toEndWith("+  ]\nError: can't connect");
		}
		const colonInput = ["password:", "  [", "  don't", "  ]", "Error: keep"].join("\n");
		const result = redactCrashSecretsPreservingLines(colonInput);
		expect(result).not.toContain("don't");
		expect(result).toContain("«redacted»");
		expect(result.endsWith("  ]\nError: keep")).toBe(true);
	});

	it("keeps folded credential scope for unindented opening braces", () => {
		const input = 'password:\n{\nlabel: "secretValue"\n}\nError: diagnostic';
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).toContain("Error: diagnostic");
		}
		const preserved = redactCrashSecretsPreservingLines(input);
		expect(preserved.split("\n")).toHaveLength(input.split("\n").length);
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

	it("preserves diagnostics after a nested credential container with word-internal apostrophes", () => {
		const input =
			"password:\n  [\n    O'Brien,\n    [users']\n  ]\nError: usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("O'Brien");
			expect(output).not.toContain("users'");
			expect(output).toContain("Error: usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("keeps historical v1 redaction identical for apostrophe YAML containers", () => {
		const input = "label: ['tis\npassword: |\n v1-secret\n]";
		const expected = "label: ['tis\npassword: |\n «redacted»\n]";
		expect(redactCrashSecretsV1(input)).toBe(expected);
		expect(redactCrashSecretsV1(input)).toBe(redactCrashSecretsV1Frozen(input));
	});

	it("masks truncated folded credential containers starting with elision apostrophes", () => {
		for (const input of [
			"password:\n  ['tis hiddenSecret\n]\nleakedSecret'",
			"password:\n [\n 'tis\n ]\nlabel: secretValue'",
		]) {
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const output = redact(input);
				expect(output).not.toContain("hiddenSecret");
				expect(output).not.toContain("leakedSecret");
				expect(output).not.toContain("secretValue");
			}
		}
	});

	it("masks YAML block-scalar bodies under a declined apostrophe quote opener", () => {
		const input = "label: ['tis\npassword: |\n opaque-secret-tail\n]";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("opaque-secret-tail");
			expect(output).toContain("password: |");
		}
	});

	it("preserves unified-diff prefixes in unindented brace folded containers", () => {
		for (const prefix of ["+", "-"]) {
			const input = `${prefix}password:\n${prefix}{\n${prefix}O'Brien\n${prefix}}\n${prefix}Error: usefulDiagnostic`;
			const output = redactCrashSecrets(input);
			expect(output).not.toContain("O'Brien");
			expect(output).toContain(`${prefix}Error: usefulDiagnostic`);
			expect(output.split("\n")).toHaveLength(5);
			expect(output.split("\n").every(line => line.startsWith(prefix))).toBe(true);
			const preserved = redactCrashSecretsPreservingLines(input);
			expect(preserved).not.toContain("O'Brien");
			expect(preserved).toContain(`${prefix}Error: usefulDiagnostic`);
			expect(preserved.split("\n")).toHaveLength(5);
			expect(preserved).toContain(`${prefix}«redacted»`);
		}
	});

	it("preserves diagnostics after a supplementary-plane word letter before an apostrophe", () => {
		const input = "password:\n  [\n    𝐎'Brien\n  ]\nError: can't load usefulDiagnostic\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("𝐎'Brien");
			expect(output).toContain("Error: can't load usefulDiagnostic");
			expect(output).toContain("at main (app.ts:2:3)");
		}
	});

	it("redacts repeated multiline credential containers without quadratic rescans", () => {
		const input = "password: [\n 'hello',\n]\n".repeat(4000);
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("hello");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("keeps definite single-quoted values opaque in truncated containers", () => {
		const input = "password:\n [\n 'first]\nlabel: secretValue'\nError: diagnostic";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("first");
		}
	});

	it("redacts truncated quoted containers without quadratic suffix scans", () => {
		const input = "password:\n [\n" + " 'hello',\n".repeat(16_000);
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("hello");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("redacts truncated containers with many elision words without quadratic quote scans", () => {
		const input = `password:\n [\n${" 'tis,\n".repeat(8_000)}`;
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("tis");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("masks elision containers when a closing quote is followed by a suffix", () => {
		const input = "password:\n [\n 'tis\n ]\nlabel: secretValue'suffix\nError: diagnostic";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("suffix");
		}
	});

	it("redacts folded apostrophes before a nested container without quadratic opener scans", () => {
		const input = `password:\n [\n${" O'Brien,\n".repeat(8_000)} [users'],\n]\n]\nError: diagnostic`;
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("O'Brien");
			expect(output).not.toContain("users'");
			expect(output).toContain("Error: diagnostic");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("keeps multiline definite quoted values opaque in truncated containers", () => {
		const input = "password:\n [\n 'first\n ]\nlabel: secretValue'\nError: diagnostic";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("secretValue");
			expect(output).not.toContain("first");
		}
	});

	it("redacts single-line quoted lists without quadratic closer scans", () => {
		const input = "password:\n [\n " + "'hello', ".repeat(64_000) + "]\nError: diagnostic";
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("hello");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("keeps ambiguous apostrophe lookahead linear across same-line closing brackets", () => {
		const input = "password:\n [\n O'Brien\n " + "] ".repeat(32_000) + "\n]\nError: diagnostic";
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("O'Brien");
			expect(output).toContain("Error: diagnostic");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("redacts many same-line containers without quadratic line scans", () => {
		const input = "password: ['hello'], ".repeat(32_000);
		const startedAt = performance.now();
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			const output = redact(input);
			expect(output).not.toContain("hello");
		}
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});

	it("continues the enclosing header after a nested header ends at a diagnostic", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["", "-", "+"]) {
				const text = ["password:", "  [", "    token:", "Error: nested", "  ]", "  secondCanary"]
					.map(row => prefix + row)
					.join("\n");
				const output = redact(`${text}\nError: keep`);
				expect(output).not.toContain("secondCanary");
				expect(output).toEndWith("Error: keep");
			}
			const overlapping = `${"password:\n  [\n".repeat(256)}${"  ]\n".repeat(256)}  secondCanary`;
			const output = redact(overlapping);
			expect(output).not.toContain("secondCanary");
			if (redact === redactCrashSecretsPreservingLines)
				expect(output.split("\n")).toHaveLength(overlapping.split("\n").length);
		}
	});

	it("distinguishes possessives and names from nested quoted credentials", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["", "+", "-"]) {
				for (const quote of ["'", "\\'"]) {
					const start = `${prefix}password:\n${prefix}  [\n${prefix}    `;
					const diagnostics = "Error: keep\n    at main (app.ts:2:3)";
					const end = `\n${prefix}  ]\n${diagnostics}`;
					for (const opener of [
						"users' '90s archive, b'alpha][",
						"users' passwords, b'alpha][",
						"users' favorite '90s archive, b'alpha][",
						"users' private '90s archive, b'alpha]",
						`users' favorite 'alpha "beta"][`,
						`users' password 'alpha "beta"]`,
						"users' private, b'alpha]",
						"users' 'tis private, b'alpha][",
						"'tis private\n  ]",
						"users' private\n  ]",
					]) {
						const row = opener.replaceAll("'", quote).replace("\n", `\n${prefix}`);
						const close = opener.includes("\n") ? "" : quote;
						if (close)
							expect(redact(`${start}${row}\n${prefix}Error: secondCanary`)).not.toContain("secondCanary");
						expect(redact(`${start}${row}\n${prefix}Error: secondCanary${close}${end}`)).not.toContain(
							"secondCanary",
						);
					}
					for (const first of [
						`users' favorite '90s "playlist"]`,
						`users' favorite '90s archive, b'alpha'\n${prefix}  ]`,
					]) {
						const pair = `${start}${first.replaceAll("'", quote)}\n${start}${quote}beta]\n${prefix}Error: secondCanary${quote}${end}`;
						expect(redact(pair)).not.toMatch(/secondCanary|playlist|alpha|beta/);
					}
					const triple = [
						"password:",
						"  [",
						"    users' favorite '90s archive, b'alpha'",
						"  ]",
						"password:",
						"  [",
						"    'beta]",
						"password:",
						"  [",
						"    users' favorite '90s archive, b'alpha]",
						"Error: secondCanary'",
						"  ]",
					]
						.map(line => prefix + line.replaceAll("'", quote))
						.join("\n");
					expect(redact(triple)).not.toContain("secondCanary");
					const nested = `${start}users${quote} [${quote}alpha]\n${prefix}Error: secondCanary`;
					expect(redact(nested)).not.toContain("secondCanary");
					const output = redact(`${nested}${quote}]${end}`);
					expect(output).not.toMatch(/alpha|secondCanary/);
					expect(output).toEndWith(diagnostics);
					for (const word of ["users'", "'tis", "O'Brien", "D'Angelo"]) {
						const row = word.replace("'", quote);
						expect(redact(`${start}${row} private${end}`)).toEndWith(diagnostics);
						expect(redact(`${start}${row}${end}`)).toEndWith(diagnostics);
					}
				}
			}
		}
	});

	it("masks a quoted secret after a possessive in LF and CRLF containers", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = [
					"password:",
					"[",
					"users' 'alpha]",
					"Error: FAKECANARYz793'",
					"]",
					"Error: usefulDiagnostic",
					" at main (app.ts:2:3)",
				].join(newline);
				const redacted = redact(input);
				expect(redacted).not.toContain("FAKECANARYz793");
				expect(redacted).toContain("Error: usefulDiagnostic");
				if (redact === redactCrashSecretsPreservingLines) {
					expect(redacted.split(newline)).toHaveLength(input.split(newline).length);
				}
			}
		}
	});

	it("keeps diagnostics after chained contractions and fixed apostrophe words in folded credentials", () => {
		const diagnostics = "Error: keep\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const word of ["he'd've", "I'd've", "we'd've", "they'd've", "o'clock", "ma'am", "y'all"]) {
				for (const value of [word, word.replaceAll("'", "\\'")]) {
					const result = redact(`password:\n  [\n    ${value} private\n  ]\n${diagnostics}`);
					expect(result).not.toContain("private");
					expect(result).toEndWith(diagnostics);
				}
			}
		}
	});

	it("keeps literal openers after punctuation and diff-prefixed contractions", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["+", "-"]) {
				for (const lead of [
					"it's",
					"wait—it's",
					"we'd've",
					"O'Brien",
					"O'Brien and D'Angelo",
					"D'Angelo and O'NEILL",
					"o'clock",
				]) {
					for (const quote of ["'", "\\'"]) {
						const input = `${prefix}password=\n${prefix}  [\n${prefix}${lead.replaceAll("'", quote)} private, b${quote}alpha]\n${prefix}Error: secondCanary`;
						expect(redact(input)).not.toContain("secondCanary");
						const closed = redact(`${input}${quote}\n${prefix}  ]\nError: keep`);
						expect(closed).not.toContain("secondCanary");
						expect(closed).toEndWith("Error: keep");
					}
				}
			}
		}
	});

	it("recognizes a literal directly after a diff marker on a new line after prose", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["+", "-"]) {
				for (const quote of ["'", "\\'"]) {
					const input = `${prefix}password=\n${prefix}  [\n${prefix}O'Brien and D'Angelo,\n${prefix}${quote}alpha][\n${prefix}Error: secondCanary`;
					expect(redact(input)).not.toContain("secondCanary");
					const result = redact(`${input}${quote}\n${prefix}  ]\nError: keep`);
					expect(result).not.toContain("secondCanary");
					expect(result).toEndWith("Error: keep");
				}
			}
		}
	});

	it("does not extend an Authorization source label to an unindented container", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["", "+", "-"]) {
				for (const value of ["[secondCanary]", "{secondCanary}", `["secondCanary\n${prefix}"]`]) {
					const output = redact(
						`${prefix}Authorization:\n${prefix}  return value;\n${prefix}${value}\nError: keep`,
					);
					expect(output).not.toContain("secondCanary");
					expect(output).toEndWith("Error: keep");
				}
			}
		}
	});

	it("keeps nested folded containers after ambiguous prose inside the outer credential", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const prefix of ["+", "-"]) {
				for (const quote of ["'", "\\'"]) {
					for (const [open, close] of [
						["[", "]"],
						["{", "}"],
						["[{", "}]"],
					] as const) {
						const nested = `${prefix}password=\n${prefix}  ${open}\n${prefix}O'Brien and D'Angelo,\n${prefix}  ${open}\n${prefix}${quote}alpha${quote}\n${prefix}  ${close}\n${prefix}Error: secondCanary`;
						expect(redact(nested)).not.toContain("secondCanary");
						const closed = redact(`${nested}\n${prefix}  ${close}\nError: keep`);
						expect(closed).not.toContain("secondCanary");
						expect(closed).toEndWith("Error: keep");
					}
				}
			}
		}
	});

	it("keeps literal openers after chained contractions inside folded credentials", () => {
		const diagnostics = "Error: keep\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const opener of [
				"b'all",
				"b'Alpha",
				"rb'Alpha",
				"f'Alpha",
				"u'Alpha",
				"E'Alpha",
				"N'Alpha",
				"b'abc'b'",
				"b'abc'b'!alpha",
				"O'Brien and D'Angelo private, b'!alpha",
				"O'Brien and D'Angelo private, '!alpha",
				"O'Brien and D'Angelo private, b'x', '!alpha",
				"rb'clock",
				"br'am",
				"r've",
				"'all",
				"'abc'd've",
				"y'alloy",
				"o'clocks",
				"'abc'y'all",
				"'abc'ma'am",
				"'abc'o'clock",
				"he'd've told O'Brien, b'alpha",
			]) {
				for (const quote of ["'", "\\'"]) {
					const value = opener.replaceAll("'", quote);
					const input = `password:\n  [\n    he'd've private, ${value}]\nError: secondCanary`;
					expect(redact(input)).not.toContain("secondCanary");
					const result = redact(`${input}${quote}\n  ]\n${diagnostics}`);
					expect(result).not.toContain("secondCanary");
					expect(result).toEndWith(diagnostics);
				}
			}
		}
	});

	it("keeps diagnostics after short contractions but masks quoted multiline values", () => {
		const diagnostics = "Error: keep\n    at main (app.ts:2:3)";
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const word of ["it's", "I'm", "we're", "he'd", "I'll", "we've"]) {
				const result = redact(`password:\n  [\n    ${word} private\n  ]\n${diagnostics}`);
				expect(result).not.toContain("private");
				expect(result).toEndWith(diagnostics);
			}
			for (const prefix of ["", "+"]) {
				const input = `${prefix}password:\n${prefix}  [\n${prefix}    it's private,\n${prefix}    b\\"s][\n${prefix}Error: secondCanary`;
				expect(redact(input)).not.toContain("secondCanary");
				const result = redact(`${input}\\"\n${prefix}  ]\n${diagnostics}`);
				expect(result).not.toContain("secondCanary");
				expect(result).toEndWith(diagnostics);
			}
			for (const [open, close] of [
				["don\\'t share, b's", "'"],
				["b\\'one'two", "\\'"],
				["b'one\\'two", "'"],
				["'raw', b\\\"two", '\\"'],
			] as const) {
				const input = `password:\n  [\n    it's private, ${open}][\nError: secondCanary`;
				expect(redact(input)).not.toContain("secondCanary");
				const result = redact(`${input}${close}\n  ]\n${diagnostics}`);
				expect(result).not.toContain("secondCanary");
				expect(result).toEndWith(diagnostics);
			}
			for (const opener of ["b's", "rb'd", "br'll", "'m"]) {
				const input = `password:\n  [\n    ${opener}]\nError: secondCanary`;
				expect(redact(input)).not.toContain("secondCanary");
				const result = redact(`${input}'\n  ]\n${diagnostics}`);
				expect(result).not.toContain("secondCanary");
				expect(result).toEndWith(diagnostics);
			}
		}
	});

	it("keeps quoted brackets inside byte strings and leaves the v1 scanner frozen", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			expect(redact("credentials=[b'abc]', b'secondCanary'] note=keep")).not.toContain("secondCanary");
			const folded = ["password=", "+  [", "+    b'alpha]", "+Error: secondCanary'", "+  ]", "Error: keep"].join(
				"\n",
			);
			const result = redact(folded);
			expect(redact(folded.replace("secondCanary'", "secondCanary"))).not.toMatch(/alpha|secondCanary/);
			expect(result).not.toMatch(/alpha|secondCanary/);
			expect(result).toEndWith("Error: keep");
		}
		const input = "password=[don't] note=keep";
		expect(redactCrashSecretsV1(input)).toBe(redactCrashSecretsV1Frozen(input));
	});

	it("preserves carriage returns on masked folded continuation lines", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			expect(redact("password=\r\n  secret\r\nError: keep")).toBe("password=\r\n  «redacted»\r\nError: keep");
			expect(redact("Set-Cookie=\r\nsecret\r\nError: keep")).toBe(
				"Set-Cookie=«redacted»\r\n«redacted»\r\nError: keep",
			);
		}
	});

	it("masks the closing row of a diff-prefixed container and ignores quoted brackets", () => {
		for (const prefix of ["+", "-"]) {
			const rows = ["Cookie=", "sid=one", "password=", "  [", '  "alpha]",', '  "secondCanary"]', "Error: keep"];
			const input = rows.map(row => prefix + row).join("\r\n");
			for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
				const result = redact(input);
				expect(result).not.toMatch(/sid=one|alpha|secondCanary/);
				expect(result).toContain(`${prefix}  «redacted»]\r\n${prefix}Error: keep`);
			}
		}
	});

	it("masks folded values after blank lines for both LF and CRLF", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const input = ['password: "unterminated', "", "  continuation-secret"].join(newline);
				expect(redact(input).split(/\r?\n/)).toEqual(['password: "«redacted»', "«redacted»", "«redacted»"]);
			}
		}
	});

	it("masks closed multiline quoted values with unindented continuations in both redactors", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			expect(redact('password="first\nsecond"\nafter=keep')).toBe('password="«redacted»\n«redacted»"\nafter=keep');
			expect(redact('url=https://example.invalid\npassword="first\nsecond"\nafter=keep')).toBe(
				'url=https://example.invalid\npassword="«redacted»\n«redacted»"\nafter=keep',
			);
			expect(redact('token: "prefix\ncontinuation-secret\nend" note=keep')).toBe(
				'token: "«redacted»\n«redacted»\n«redacted»" note=keep',
			);
			expect(redact("token: 'prefix\ncontinuation-secret\nend'\nsafe=keep")).toBe(
				"token: '«redacted»\n«redacted»\n«redacted»'\nsafe=keep",
			);
			expect(redact("token: `prefix\ncontinuation-secret\nend`\nsafe=keep")).toBe(
				"token: `«redacted»\n«redacted»\n«redacted»`\nsafe=keep",
			);
			expect(redact('password="first\npart=inside\nlast"\nafter=keep')).toBe(
				'password="«redacted»\n«redacted»\n«redacted»"\nafter=keep',
			);
			expect(redact('password="first\r\nsecond"\r\nafter=keep')).toBe(
				'password="«redacted»\r\n«redacted»"\r\nafter=keep',
			);
		}
	});

	it("preserves following diagnostics after closed multiline credentials before />", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				expect(redact(['password="first', 'second"/>', "after=diagnostic-keep"].join(newline))).toBe(
					['password="«redacted»', '«redacted»"/>', "after=diagnostic-keep"].join(newline),
				);
				expect(redact(['password=\\"first', 'second\\"/>', "after=diagnostic-keep"].join(newline))).toBe(
					['password=\\"«redacted»', '«redacted»\\"/>', "after=diagnostic-keep"].join(newline),
				);
			}
		}
	});

	it("masks adjacent multiline suffixes without losing the next frame on repeated scrubs", () => {
		for (const redact of [redactCrashSecrets, redactCrashSecretsPreservingLines]) {
			for (const newline of ["\n", "\r\n"]) {
				const frame = "    at main (app.ts:1:1)";
				const input = ['password="first', 'correct-horse-battery-staple"suffix', frame].join(newline);
				const expected = ['password="«redacted»', '«redacted»"', frame].join(newline);
				expect(redact(input)).toBe(expected);
				expect(redact(expected)).toBe(expected);
				const ambiguous = ['password="first', 'second"tail"suffix"', frame].join(newline);
				expect(redact(ambiguous)).toBe(['password="«redacted»', "«redacted»", "«redacted»"].join(newline));
			}
		}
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
		expect(redactCrashSecretsV1('password: "unterminated\nopaque-secret-value')).toBe(
			'password: "«redacted»\nopaque-secret-value',
		);
		expect(redactCrashSecretsV1('password: "unterminated\ndebug=opaque-secret')).toBe(
			'password: "«redacted»\ndebug=opaque-secret',
		);
		expect(redactCrashSecrets("pw=secret123")).toBe("pw=«redacted»");
		expect(redactCrashSecrets("userPw=secret123")).toBe("userPw=«redacted»");
	});

	it("keeps v1 quoting behavior frozen to dev and the frozen v3 normalizer", () => {
		const backslash = "\\";
		const evenBackslash = backslash.repeat(2);
		const evenBacktickOpener = `${evenBackslash}\``;
		const cases: Array<[string, string]> = [
			[`password=${evenBacktickOpener}first\` note=keep`, `password=${evenBacktickOpener}«redacted»`],
			[`password=${evenBackslash}"first" note=keep`, `password=${evenBackslash}"«redacted»`],
			[`password=${evenBackslash}'first' note=keep`, `password=${evenBackslash}'«redacted»`],
			[`password=${evenBacktickOpener}opaque-secret${backslash}`, `password=${evenBacktickOpener}«redacted»`],
			[`userPassword=${evenBacktickOpener}first\` note=keep`, `userPassword=${evenBacktickOpener}«redacted»`],
			[
				`userPassword=${evenBacktickOpener}opaque-secret${backslash}`,
				`userPassword=${evenBacktickOpener}«redacted»`,
			],
		];
		for (const [input, expected] of cases) {
			expect(redactCrashSecretsV1(input)).toBe(expected);
			expect(redactCrashSecretsV1(input)).toBe(redactCrashSecretsV1Frozen(input));
		}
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
