import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendCrashEvent,
	computeCrashFingerprint,
	computeCrashFingerprintV3,
	computeCrashFingerprintV4,
	formatCrashRecordMarker,
	sanitizeDisplayLine,
} from "@gajae-code/utils";
import fc from "fast-check";
import { type CrashStatePaths, compactCrashIndex, readCrashIndex } from "../src/crash/index-store";
import {
	buildPrefillUrl,
	CRASH_REPORT_REPO,
	type CrashReportIo,
	checkForDuplicateIssue,
	isCanonicalIssueUrl,
	runCrashReportFlow,
} from "../src/crash/report";
import type { GhResult, RunGh } from "../src/utils/gh";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const tempDirs = trackTempDirs();

const NOW = Date.UTC(2026, 7, 11, 12, 0, 0);
const ENVIRONMENT = { platform: "Linux", gjcVersion: "0.13.1", bunVersion: "1.3.14" };
const STACK = [
	"Error: shared topic authority unavailable",
	"    at resolveTopic (/opt/gjc/packages/coding-agent/src/sdk/bus/topics.ts:412:19)",
].join("\n");
const FINGERPRINT = computeCrashFingerprint({
	name: "Error",
	message: "shared topic authority unavailable",
	stack: STACK,
}).fingerprint;
const RECORD_ID = "abcdef0123456789";
const ISSUE_URL = `https://github.com/${CRASH_REPORT_REPO}/issues/4321`;

interface Harness {
	paths: CrashStatePaths;
	snapshotDir: string;
	output: string[];
	ghCalls: string[][];
}

async function harness(options: { withRecord?: boolean } = {}): Promise<Harness> {
	const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
	const paths: CrashStatePaths = {
		index: path.join(dir, "gjc-crash-index.json"),
		events: path.join(dir, "gjc-crash-events.jsonl"),
		crashLog: path.join(dir, "gjc-crash.log"),
	};
	appendCrashEvent(
		{
			kind: "occurrence",
			fingerprint: FINGERPRINT,
			fpv: 1,
			recordId: RECORD_ID,
			at: NOW - 1000,
			errorName: "Error",
			messageClass: "shared topic authority unavailable",
		},
		paths.events,
	);
	if (options.withRecord !== false) {
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: shared topic authority unavailable\n` +
				`${STACK}\n${formatCrashRecordMarker(FINGERPRINT, 1, RECORD_ID)}\n\n`,
		);
	}
	return { paths, snapshotDir: dir, output: [], ghCalls: [] };
}

function scriptedIo(
	harness: Harness,
	script: { selects: (number | undefined)[]; confirms: boolean[]; inputs?: string[] },
): CrashReportIo {
	const selects = [...script.selects];
	const confirms = [...script.confirms];
	const inputs = [...(script.inputs ?? [])];
	return {
		print: text => {
			harness.output.push(text);
		},
		select: async () => selects.shift(),
		confirm: async () => confirms.shift() ?? false,
		input: async () => inputs.shift() ?? "",
	};
}

function gh(harness: Harness, responses: Record<string, GhResult>): RunGh {
	return async args => {
		harness.ghCalls.push(args);
		const key = `${args[0]} ${args[1]}`;
		return responses[key] ?? { exitCode: 1, stdout: "", stderr: `unstubbed gh call: ${args.join(" ")}` };
	};
}

const IDENTITY: GhResult = { exitCode: 0, stdout: "octocat\n", stderr: "" };
const NO_DUPLICATE: GhResult = { exitCode: 0, stdout: "[]", stderr: "" };
const CREATED: GhResult = { exitCode: 0, stdout: `${ISSUE_URL}\n`, stderr: "" };

describe("runCrashReportFlow — consent ordering", () => {
	it("never touches gh before the digest-confirmed consent gate", async () => {
		const h = await harness();
		const seenBeforeConsent: string[][] = [];
		let consented = false;
		const io = scriptedIo(h, { selects: [0, 0], confirms: [true], inputs: ["steps", "expected", "", "", ""] });
		const trackingIo: CrashReportIo = {
			...io,
			confirm: async prompt => {
				// Every gh call recorded up to this point happened pre-consent.
				seenBeforeConsent.push(...h.ghCalls);
				consented = true;
				return io.confirm(prompt);
			},
		};
		const outcome = await runCrashReportFlow({
			io: trackingIo,
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, { "api user": IDENTITY, "issue list": NO_DUPLICATE, "issue create": CREATED }),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});

		expect(consented).toBe(true);
		expect(seenBeforeConsent).toEqual([]);
		expect(outcome).toEqual({ status: "created", url: ISSUE_URL });
		expect(h.ghCalls[0]?.slice(0, 2)).toEqual(["api", "user"]);
		// Every gh invocation is pinned to the canonical repository.
		for (const call of h.ghCalls.filter(call => call[0] === "issue")) {
			expect(call).toContain("--repo");
			expect(call[call.indexOf("--repo") + 1]).toBe(CRASH_REPORT_REPO);
		}
		expect((await readCrashIndex(h.paths)).signatures[FINGERPRINT]?.reportedIssueUrl).toBe(ISSUE_URL);
	});

	it("transmits nothing when the preview is declined", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("cancelled");
		expect(h.ghCalls).toEqual([]);
	});

	it("refuses when the snapshot changed after it was confirmed", async () => {
		const h = await harness();
		const io = scriptedIo(h, { selects: [0, 0], confirms: [true], inputs: ["", "", "", "", ""] });
		const tamperingIo: CrashReportIo = {
			...io,
			confirm: async prompt => {
				const snapshot = (await fs.readdir(h.snapshotDir)).find(name => name.startsWith("crash-report-"));
				if (snapshot) await fs.writeFile(path.join(h.snapshotDir, snapshot), "tampered");
				return io.confirm(prompt);
			},
		};
		const outcome = await runCrashReportFlow({
			io: tamperingIo,
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, { "api user": IDENTITY }),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "refused", reason: "snapshot digest mismatch" });
		expect(h.ghCalls).toEqual([]);
	});
});

describe("runCrashReportFlow — duplicate handling", () => {
	const CANDIDATE: GhResult = {
		exitCode: 0,
		stdout: JSON.stringify([{ url: ISSUE_URL, title: "crash: Error in topics.ts", author: { login: "someone" } }]),
		stderr: "",
	};

	it("stops at the existing issue by default", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0, 0], confirms: [true], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, { "api user": IDENTITY, "issue list": CANDIDATE }),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "duplicate", url: ISSUE_URL });
		expect(h.ghCalls.some(call => call[1] === "create")).toBe(false);
	});

	it("comments once and never again from the same install", async () => {
		const h = await harness();
		const deps = {
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": CANDIDATE,
				"issue comment": { exitCode: 0, stdout: "", stderr: "" },
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		};
		const first = await runCrashReportFlow({
			...deps,
			io: scriptedIo(h, { selects: [0, 0, 1], confirms: [true, true], inputs: ["", "", "", "", ""] }),
		});
		expect(first).toEqual({ status: "commented", url: ISSUE_URL });

		const second = await runCrashReportFlow({
			...deps,
			io: scriptedIo(h, { selects: [0, 0, 1], confirms: [true, true], inputs: ["", "", "", "", ""] }),
		});
		expect(second).toEqual({ status: "duplicate", url: ISSUE_URL });
		expect(h.ghCalls.filter(call => call[1] === "comment")).toHaveLength(1);
	});

	it("refuses to create when the duplicate search is inconclusive and the user declines the override", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [true, false], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": { exitCode: 1, stdout: "", stderr: "HTTP 401", timedOut: false },
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("refused");
		expect(h.ghCalls.some(call => call[1] === "create")).toBe(false);
	});

	it("rejects a duplicate hit whose URL is not on the canonical repository", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [true, false], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": {
					exitCode: 0,
					stdout: JSON.stringify([{ url: "https://evil.example/issues/1", title: "x", author: { login: "y" } }]),
					stderr: "",
				},
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("refused");
	});

	it("does not emit terminal controls from a duplicate issue title", async () => {
		const esc = "\u001b";
		const bel = "\u0007";
		const title =
			`visible${esc}]52;c;cGF5bG9hZA==${bel}${esc}[2J\n  "forged line" by attacker` +
			`${esc}]0;spoofed-title${bel}\u009d52;c;c1payload${bel}\u202e`;
		const author = `login${bel}${esc}[31m`;
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0, 0], confirms: [true], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": {
					exitCode: 0,
					stdout: JSON.stringify([{ url: ISSUE_URL, title, author: { login: author } }]),
					stderr: "",
				},
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "duplicate", url: ISSUE_URL });
		const printed = h.output.join("");
		expect(printed).toContain(ISSUE_URL);
		expect(printed).not.toContain(esc);
		expect(printed).not.toContain(bel);
		expect(printed).not.toContain("\u009d");
		expect(printed).not.toContain("cGF5bG9hZA");
		expect(printed).not.toContain("spoofed-title");
		expect(printed).not.toContain("\u202e");
		const titleRow = printed.split("\n").find(line => line.includes("visible"));
		expect(titleRow).toBe(`  "visible   "forged line" by attacker" by login`);
		expect(printed.split("\n").some(line => line.startsWith('  "forged'))).toBe(false);
	});

	it("still allows a spaced punctuation duplicate title", async () => {
		const title = "  Crash:\tTypeError in renderer #12 (macOS) — see https://example.com/issues/12  ";
		const author = "Some-User";
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0, 0], confirms: [true], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": {
					exitCode: 0,
					stdout: JSON.stringify([{ url: ISSUE_URL, title, author: { login: author } }]),
					stderr: "",
				},
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "duplicate", url: ISSUE_URL });
		expect(h.output.join("")).toContain(`  "${title}" by ${author}\n`);
	});

	it("still allows a missing author login to read as unknown", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0, 0], confirms: [true], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {
				"api user": IDENTITY,
				"issue list": {
					exitCode: 0,
					stdout: JSON.stringify([{ url: ISSUE_URL, title: "crash: Error in topics.ts" }]),
					stderr: "",
				},
			}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "duplicate", url: ISSUE_URL });
		expect(h.output.join("")).toContain(`  "crash: Error in topics.ts" by unknown\n`);
	});
});

describe("duplicate candidate display", () => {
	const marker = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\r\n\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

	it("property: duplicate candidate title and author are one display row", async () => {
		const prop = fc.asyncProperty(
			fc.string({ unit: "binary", maxLength: 80 }),
			fc.string({ unit: "binary", maxLength: 40 }),
			async (title, login) => {
				const result = await checkForDuplicateIssue(
					async () => ({
						exitCode: 0,
						stdout: JSON.stringify([{ url: ISSUE_URL, title, author: { login } }]),
						stderr: "",
					}),
					FINGERPRINT,
				);
				expect(result.status).toBe("candidate");
				if (result.status !== "candidate") return false;
				expect(result.candidate.title).toBe(sanitizeDisplayLine(title));
				expect(result.candidate.author).toBe(sanitizeDisplayLine(login));
				expect(marker.test(result.candidate.title)).toBe(false);
				expect(marker.test(result.candidate.author)).toBe(false);
				return true;
			},
		);
		await fc.assert(prop, { seed: 6532026, numRuns: 64 });
	});
});

describe("runCrashReportFlow — degraded environments", () => {
	it("falls back to a snapshot path and a bounded prefill URL without gh", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [true], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("manual");
		if (outcome.status !== "manual") return;
		expect(await fs.readFile(outcome.snapshotPath, "utf8")).toContain("gjc-crash-fp.v1:");
		expect(outcome.prefillUrl).toContain(`https://github.com/${CRASH_REPORT_REPO}/issues/new?`);
		expect(outcome.prefillUrl).not.toContain("topic+authority");
	});

	it("refuses submission in a non-interactive invocation and prints a report path", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [], confirms: [] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: false,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("non-interactive");
		expect(h.ghCalls).toEqual([]);
		expect(h.output.join("")).toContain("nothing was transmitted");
	});

	it("refuses to report a legacy record with no identity line", async () => {
		const h = await harness({ withRecord: false });
		await fs.writeFile(
			h.paths.crashLog,
			"2026-08-02T17:05:35.948Z pid=2557873 [Uncaught Exception] Error: shared topic authority unavailable\n",
		);
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome).toEqual({ status: "unmatchable", fingerprint: FINGERPRINT });
		expect(h.ghCalls).toEqual([]);
	});

	it("dismissing a signature stamps an acknowledgement without any gh call", async () => {
		const h = await harness();
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 1], confirms: [] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("acknowledged");
		expect(h.ghCalls).toEqual([]);
		const index = await compactCrashIndex({ paths: h.paths, now: NOW });
		expect(index.signatures[FINGERPRINT]?.acknowledgedAt).toBe(NOW);
	});
});

describe("report body and URL guards", () => {
	it("emits every required bug_report.yml field with explicit prompts for what is not captured", async () => {
		const h = await harness();
		await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths: h.paths,
			snapshotDir: h.snapshotDir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		const body = h.output.join("");
		for (const heading of [
			"## Description",
			"## Steps to Reproduce",
			"## Expected Behavior",
			"## Error Output",
			"## Platform",
			"## gjc version",
			"## Bun version",
		]) {
			expect(body).toContain(heading);
		}
		expect(body).toContain("not captured — please fill in");
		expect(body).toContain(`gjc-crash-fp.v1:${FINGERPRINT}`);
		expect(body).not.toContain("pid=4242");
		expect(body).not.toContain("/opt/gjc/packages");
	});

	it("validates issue URLs against the canonical repository", () => {
		expect(isCanonicalIssueUrl(ISSUE_URL)).toBe(true);
		expect(isCanonicalIssueUrl("https://github.com/evil/gajae-code/issues/1")).toBe(false);
		expect(isCanonicalIssueUrl(`https://github.com/${CRASH_REPORT_REPO}/issues/abc`)).toBe(false);
		expect(isCanonicalIssueUrl("not a url")).toBe(false);
	});

	it("builds a prefill URL only from bounded-grammar fields", () => {
		expect(buildPrefillUrl("crash: Error in topics.ts", FINGERPRINT, "0.13.1")).toContain("template=bug_report.yml");
		expect(buildPrefillUrl("crash: `rm -rf`", FINGERPRINT, "0.13.1")).toBeUndefined();
		expect(buildPrefillUrl("crash: Error", "not-a-fingerprint", "0.13.1")).toBeUndefined();
		expect(buildPrefillUrl("crash: Error", FINGERPRINT, "nightly")).toBeUndefined();
	});
});

describe("report body message class", () => {
	it("renders the record's full message class, not the 256-byte journal preview", async () => {
		const message =
			"Failed to acquire lock after 1 attempts: blocked by retained removal transition; " +
			"retry the owning process cleanup or inspect the exact orphan manually; " +
			"unproven transition ownership is never removed; a live owner is never displaced — " +
			"if this is an SDK broker, it must finish or be stopped before retrying";
		expect(Buffer.byteLength(message, "utf8")).toBeGreaterThan(256);
		const stack = `Error: ${message}\n    at acquire (/opt/gjc/packages/coding-agent/src/config/file-lock.ts:88:11)`;
		const fingerprint = computeCrashFingerprint({ name: "Error", message, stack });
		expect(fingerprint.messageClass).toBe(message);

		const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
		const paths: CrashStatePaths = {
			index: path.join(dir, "gjc-crash-index.json"),
			events: path.join(dir, "gjc-crash-events.jsonl"),
			crashLog: path.join(dir, "gjc-crash.log"),
		};
		appendCrashEvent(
			{
				kind: "occurrence",
				fingerprint: fingerprint.fingerprint,
				fpv: 1,
				recordId: RECORD_ID,
				at: NOW - 1000,
				errorName: "Error",
				messageClass: fingerprint.messageClass,
			},
			paths.events,
		);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: ${message}\n` +
				`${stack}\n${formatCrashRecordMarker(fingerprint.fingerprint, 1, RECORD_ID)}\n\n`,
		);
		const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
		await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths,
			snapshotDir: dir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		const rendered = /- Normalized message class:\n\n```\n([^`]*)\n```/.exec(h.output.join(""))?.[1];
		expect(rendered).toBe(message);
	});

	it("redacts opaque credential continuations when constructing a report body", async () => {
		const secret = "opaque-report-continuation";
		const message = `boom\npassword: "unterminated\n${secret}`;
		const stack = "    at keptFrame (app.ts:3:1)";
		const fingerprint = computeCrashFingerprint({ name: "Error", message, stack });
		const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
		const paths: CrashStatePaths = {
			index: path.join(dir, "gjc-crash-index.json"),
			events: path.join(dir, "gjc-crash-events.jsonl"),
			crashLog: path.join(dir, "gjc-crash.log"),
		};
		appendCrashEvent(
			{
				kind: "occurrence",
				fingerprint: fingerprint.fingerprint,
				fpv: fingerprint.version,
				recordId: RECORD_ID,
				at: NOW - 1000,
				errorName: "Error",
				messageClass: fingerprint.messageClass,
			},
			paths.events,
		);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: boom\n` +
				`password: "unterminated\n${secret}\n${stack}\n` +
				`${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, RECORD_ID)}\n\n`,
		);
		const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths,
			snapshotDir: dir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("cancelled");
		const rendered = h.output.join("");
		expect(rendered).not.toContain("unterminated");
		expect(rendered).not.toContain(secret);
		expect(rendered).toContain('password: "«redacted»');
		expect(rendered).not.toContain("keptFrame");
	});

	it("redacts escaped-delimiter continuations in report bodies", async () => {
		const newline = "\n";
		const backslash = "\\";
		const quote = '"';
		const message = `boom${newline}password=${backslash}${quote}prefix${backslash}${quote}${backslash}${newline}leak=opaque-secret`;
		const stack = "    at keptFrame (app.ts:3:1)";
		const fingerprint = computeCrashFingerprint({ name: "Error", message, stack });
		const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
		const paths: CrashStatePaths = {
			index: path.join(dir, "gjc-crash-index.json"),
			events: path.join(dir, "gjc-crash-events.jsonl"),
			crashLog: path.join(dir, "gjc-crash.log"),
		};
		appendCrashEvent(
			{
				kind: "occurrence",
				fingerprint: fingerprint.fingerprint,
				fpv: fingerprint.version,
				recordId: RECORD_ID,
				at: NOW - 1000,
				errorName: "Error",
				messageClass: fingerprint.messageClass,
			},
			paths.events,
		);
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: boom\n` +
				`password=${backslash}${quote}prefix${backslash}${quote}${backslash}${newline}leak=opaque-secret\n${stack}\n` +
				`${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, RECORD_ID)}\n\n`,
		);
		const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths,
			snapshotDir: dir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("cancelled");
		const rendered = h.output.join("");
		for (const secret of ["prefix", "leak=opaque-secret", "keptFrame"]) expect(rendered).not.toContain(secret);
		expect(rendered).toContain("«redacted»");
	});

	it("redacts assignment-shaped credential continuations when constructing a report body", async () => {
		for (const newline of ["\n", "\r\n"]) {
			const message = `boom\npassword: "unterminated${newline}debug=opaque-secret`;
			const stack = "    at keptFrame (app.ts:4:1)";
			const fingerprint = computeCrashFingerprint({ name: "Error", message, stack });
			const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
			const paths: CrashStatePaths = {
				index: path.join(dir, "gjc-crash-index.json"),
				events: path.join(dir, "gjc-crash-events.jsonl"),
				crashLog: path.join(dir, "gjc-crash.log"),
			};
			appendCrashEvent(
				{
					kind: "occurrence",
					fingerprint: fingerprint.fingerprint,
					fpv: fingerprint.version,
					recordId: RECORD_ID,
					at: NOW - 1000,
					errorName: "Error",
					messageClass: fingerprint.messageClass,
				},
				paths.events,
			);
			await fs.writeFile(
				paths.crashLog,
				`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: boom\n` +
					`password: "unterminated${newline}debug=opaque-secret\n${stack}\n` +
					`${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, RECORD_ID)}\n\n`,
			);
			const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
			const outcome = await runCrashReportFlow({
				io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
				paths,
				snapshotDir: dir,
				runGh: gh(h, {}),
				interactive: true,
				environment: ENVIRONMENT,
				now: () => new Date(NOW),
			});
			expect(outcome.status).toBe("cancelled");
			const rendered = h.output.join("");
			expect(rendered).not.toContain("unterminated");
			expect(rendered).not.toContain("opaque-secret");
			expect(rendered).not.toContain("debug=");
			expect(rendered).toContain('password: "«redacted»');
			expect(rendered).not.toContain("keptFrame");
		}
	});

	it("masks frame-shaped continuations in report bodies", async () => {
		for (const newline of ["\n", "\r\n"]) {
			const keptFrame = "    at keptFrame (app.ts:5:1)";
			const laterFrame = "    at laterFrame (app.ts:7:1)";
			const stackFrame = "    at stackFrame (app.ts:8:1)";
			const messageLines = [
				'password: "unterminated',
				"at =opaque-assignment-secret",
				"at = opaque-spaced-secret",
				"at noon",
				"debug=opaque-prose-secret",
				"    at frameLike (not-a-location)",
				"    at frameLike (app.ts:6:1) trailing=opaque-tail-secret",
				keptFrame,
				"after-frame=opaque-after-secret",
				laterFrame,
			];
			const message = ["boom", ...messageLines].join(newline);
			const stack = [keptFrame, laterFrame, stackFrame].join(newline);
			const fingerprint = computeCrashFingerprint({ name: "Error", message, stack });
			const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
			const paths: CrashStatePaths = {
				index: path.join(dir, "gjc-crash-index.json"),
				events: path.join(dir, "gjc-crash-events.jsonl"),
				crashLog: path.join(dir, "gjc-crash.log"),
			};
			appendCrashEvent(
				{
					kind: "occurrence",
					fingerprint: fingerprint.fingerprint,
					fpv: fingerprint.version,
					recordId: RECORD_ID,
					at: NOW - 1000,
					errorName: "Error",
					messageClass: fingerprint.messageClass,
				},
				paths.events,
			);
			await fs.writeFile(
				paths.crashLog,
				`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: boom\n` +
					`${messageLines.join(newline)}\n${stack}\n` +
					`${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, RECORD_ID)}\n\n`,
			);
			const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
			const outcome = await runCrashReportFlow({
				io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
				paths,
				snapshotDir: dir,
				runGh: gh(h, {}),
				interactive: true,
				environment: ENVIRONMENT,
				now: () => new Date(NOW),
			});
			expect(outcome.status).toBe("cancelled");
			const rendered = h.output.join("");
			for (const secret of [
				"unterminated",
				"opaque-assignment-secret",
				"opaque-spaced-secret",
				"noon",
				"debug=",
				"opaque-prose-secret",
				"not-a-location",
				"frameLike",
				"opaque-tail-secret",
				"opaque-after-secret",
			]) {
				expect(rendered).not.toContain(secret);
			}
			expect(rendered).toContain('password: "«redacted»');
			expect(rendered).not.toContain("keptFrame");
			expect(rendered).not.toContain("laterFrame");
			expect(rendered).not.toContain("stackFrame");
		}
	});
});

describe("stored fingerprint compatibility", () => {
	it("previews a stored v3 record under the current fingerprint version", async () => {
		const message = 'password="first\nsecond"x\ntrace: safe';
		const stack = "    at frame (app.ts:1:1)";
		const v3 = computeCrashFingerprintV3({ name: "Error", message, stack });
		const current = computeCrashFingerprint({ name: "Error", message, stack });
		expect(v3.version).toBe(3);
		expect(current.version).not.toBe(3);
		expect(v3.fingerprint).not.toBe(current.fingerprint);

		const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
		const paths: CrashStatePaths = {
			index: path.join(dir, "gjc-crash-index.json"),
			events: path.join(dir, "gjc-crash-events.jsonl"),
			crashLog: path.join(dir, "gjc-crash.log"),
		};
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: password="first\n` +
				`second"x\ntrace: safe\n${stack}\n` +
				`${formatCrashRecordMarker(v3.fingerprint, v3.version, RECORD_ID)}\n\n`,
		);
		const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths,
			snapshotDir: dir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("cancelled");
		const rendered = h.output.join("");
		expect(rendered).toContain(`gjc-crash-fp.v1:${v3.fingerprint}`);
		expect(rendered).toContain("(algorithm v3)");
		expect(h.ghCalls).toEqual([]);
	});

	it("previews a stored v4 record under the current fingerprint version", async () => {
		const backslash = "\\";
		const quote = '"';
		const message = `password=${backslash}${quote}prefix${backslash}${quote}${backslash}\nleak=opaque-secret`;
		const stack = "    at frame (app.ts:2:1)";
		const v4 = computeCrashFingerprintV4({ name: "Error", message, stack });
		const current = computeCrashFingerprint({ name: "Error", message, stack });
		expect(v4.version).toBe(4);
		expect(current.version).toBe(5);
		expect(v4.fingerprint).not.toBe(current.fingerprint);

		const dir = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-crash-flow-"));
		const paths: CrashStatePaths = {
			index: path.join(dir, "gjc-crash-index.json"),
			events: path.join(dir, "gjc-crash-events.jsonl"),
			crashLog: path.join(dir, "gjc-crash.log"),
		};
		await fs.writeFile(
			paths.crashLog,
			`2026-08-11T11:59:59.000Z pid=4242 [Uncaught Exception] Error: password=${backslash}${quote}prefix${backslash}${quote}${backslash}\n` +
				`leak=opaque-secret\n${stack}\n` +
				`${formatCrashRecordMarker(v4.fingerprint, v4.version, RECORD_ID)}\n\n`,
		);
		const h: Harness = { paths, snapshotDir: dir, output: [], ghCalls: [] };
		const outcome = await runCrashReportFlow({
			io: scriptedIo(h, { selects: [0, 0], confirms: [false], inputs: ["", "", "", "", ""] }),
			paths,
			snapshotDir: dir,
			runGh: gh(h, {}),
			interactive: true,
			environment: ENVIRONMENT,
			now: () => new Date(NOW),
		});
		expect(outcome.status).toBe("cancelled");
		const rendered = h.output.join("");
		expect(rendered).toContain(`gjc-crash-fp.v1:${v4.fingerprint}`);
		expect(rendered).toContain("(algorithm v4)");
		expect(h.ghCalls).toEqual([]);
	});
});
