import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { validateToolArguments } from "@gajae-code/ai/utils/validation";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { disposeAllShellSessions, executeBash } from "@gajae-code/coding-agent/exec/bash-executor";
import {
	DEFAULT_ARTIFACT_MAX_BYTES,
	MatchSourceBudget,
	OutputSink,
	type OutputView,
	runWithOutputRedaction,
} from "@gajae-code/coding-agent/session/streaming-output";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { withheldGillDecision } from "../../src/gill/withheld";
import { BashTool, type BashToolDetails, type BashToolInput } from "../../src/tools/bash";
import { OutputMetaBuilder, wrapToolWithMetaNotice } from "../../src/tools/output-meta";

async function dumpView(chunks: string[], view: OutputView, maxColumns = 0) {
	const published: string[] = [];
	const sink = new OutputSink({
		view,
		maxColumns,
		artifactPublisher: async content => {
			published.push(content);
			return { status: "published", artifactId: "7" };
		},
	});
	for (const chunk of chunks) sink.push(chunk);
	return { summary: await sink.dump(), published };
}

describe("OutputSink view", () => {
	it("filters lines split across chunks and keeps the raw stream as the artifact", async () => {
		const { summary, published } = await dumpView(["ok 1\nerr", "or a\nok 2\nerror b\n"], {
			match: "^error",
			maxBytes: 1024,
		});
		expect(summary.output).toBe("error a\nerror b\n[output filter: 2 matching lines]");
		expect(summary.artifactId).toBe("7");
		expect(published).toEqual(["ok 1\nerror a\nok 2\nerror b\n"]);
	});

	it("applies lines after match", async () => {
		const { summary } = await dumpView(["e1\nx\ne2\nx\ne3\nx\n"], { match: "^e", lines: 2, maxBytes: 1024 });
		expect(summary.output).toBe("e2\ne3\n[output filter: 3 matching lines; showing last 2]");
	});

	it("reports zero matches and keeps the output recoverable", async () => {
		const { summary, published } = await dumpView(["one\ntwo\n"], { match: "absent", maxBytes: 1024 });
		expect(summary.output).toBe("[output filter: 0 matching lines]");
		expect(summary.artifactId).toBe("7");
		expect(published).toEqual(["one\ntwo\n"]);
	});

	it("keeps exactly the last N lines with or without a trailing newline", async () => {
		for (const [text, expected] of [
			["a\nb\nc\n", "b\nc\n"],
			["a\nb\nc", "b\nc"],
		] as const) {
			const { summary } = await dumpView([text], { lines: 2, maxBytes: 1024 });
			expect(summary.output).toBe(expected);
			expect(summary.truncated).toBe(true);
			expect(summary.totalLines).toBe(3);
			expect(summary.outputLines).toBe(2);
		}
		const { summary } = await dumpView(["a\nb\nc\n"], { lines: 2, maxBytes: 1024 });
		const meta = new OutputMetaBuilder().truncationFromSummary(summary, { direction: "tail" }).get();
		expect(meta?.truncation?.shownRange).toEqual({ start: 2, end: 3 });
	});

	it("does not mark output truncated or publish it when the view keeps everything", async () => {
		const { summary, published } = await dumpView(["a\nb\n"], { lines: 5, maxBytes: 1024 });
		expect(summary.output).toBe("a\nb\n");
		expect(summary.truncated).toBe(false);
		expect(published).toEqual([]);
	});

	it("bounds matching output by bytes", async () => {
		const lines = Array.from({ length: 500 }, (_, i) => `error ${i} ${"x".repeat(40)}`).join("\n");
		const { summary } = await dumpView([lines], { match: "error", maxBytes: 1024 });
		expect(summary.outputBytes).toBeLessThanOrEqual(1024);
		expect(summary.output).toContain("error 499");
		expect(summary.output).toContain("500 matching lines; showing last");
	});

	it("matches text beyond the column cap and caps only the displayed line", async () => {
		const { summary } = await dumpView(
			[`${"x".repeat(100)} ERR`, "OR\nok\n"],
			{ match: "ERROR$", maxBytes: 1024 },
			20,
		);
		expect(summary.output).toBe(`${"x".repeat(20)}…\n[output filter: 1 matching line]`);
		expect(summary.artifactId).toBe("7");
	});

	it("does not claim truncation when every line matches", async () => {
		const { summary, published } = await dumpView(["a\nb\n"], { match: ".", maxBytes: 1024 });
		expect(summary.truncated).toBe(false);
		expect(published).toEqual([]);
	});

	it("preserves trailing whitespace when matching original source lines", async () => {
		const { summary, published } = await dumpView(["value  \n"], { match: "value", maxBytes: 1024 });
		expect(summary.output).toBe("value  \n[output filter: 1 matching line]");
		expect(summary.outputBytes).toBe(7);
		expect(summary.truncated).toBe(false);
		expect(published).toEqual([]);

		const multi = await dumpView(["skip\nvalue  \n"], { match: "value", maxBytes: 1024 });
		expect(multi.summary.output).toBe("value  \n[output filter: 1 matching line]");
	});

	it("searches the newest output when the stream exceeds the search window", async () => {
		const filler = `${"y".repeat(1023)}\n`.repeat(1024);
		const { summary } = await dumpView(["early error\n", ...Array(24).fill(filler), "late error\n"], {
			match: "error",
			maxBytes: 1024,
		});
		expect(summary.output).toStartWith("late error\n[output filter: 1 matching line in the last 10");
		expect(summary.truncated).toBe(true);
	});

	it("does not search a truncated single-line suffix as a complete line", async () => {
		const needle = "needle-in-suffix";
		const { summary } = await dumpView([`${"x".repeat(DEFAULT_ARTIFACT_MAX_BYTES + 64)}${needle}`], {
			match: needle,
			maxBytes: 1024,
		});
		expect(summary.output).toBe("[output filter: 0 matching lines in the last 10.0MB of output]");
		expect(summary.truncated).toBe(true);
	});

	it("omits shownRange for filtered output metadata", async () => {
		const { summary } = await dumpView(["error first\nkeep\nkeep two\n"], { match: "^error", maxBytes: 1024 });
		expect(summary.viewFiltered).toBe(true);
		const meta = new OutputMetaBuilder().truncationFromSummary(summary, { direction: "tail" }).get();
		expect(meta?.truncation?.rangeBase).toBe("rendered");
		expect(meta?.truncation?.shownRange).toBeUndefined();
	});

	it("redacts before filtering so one line of a multiline secret cannot escape", async () => {
		const secret = "key-first\nkey-second";
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { match: "key", maxBytes: 1024 } });
				sink.push(`before\n${secret}\nafter\n`);
				return (await sink.dump()).output;
			},
			text => text.replaceAll(secret, "[masked]"),
		);
		expect(output).toBe("[output filter: 0 matching lines]");
	});

	it("redacts a multiline secret straddling the search window boundary", async () => {
		const secret = "key-first\nkey-second";
		// The rolling 10 MiB window starts inside the secret's first line.
		const prefix = "x".repeat(95);
		const trailing = "y".repeat(DEFAULT_ARTIFACT_MAX_BYTES - 15);
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { match: "key", maxBytes: 1024 } });
				sink.push(`${prefix}${secret}${trailing}`);
				const summary = await sink.dump();
				expect(summary.truncated).toBe(true);
				return summary.output;
			},
			text => text.replaceAll(secret, "mask-first\nmask-second"),
		);
		expect(output).not.toContain("key-second");
		expect(output).toBe("[output filter: 0 matching lines in the last 10.0MB of output]");
	});

	it("fails closed when a multiline regex secret straddles the search window boundary", async () => {
		const secret = "key-first\nkey-second";
		// The rolling 10 MiB window starts inside the secret's first line.
		const prefix = "x".repeat(95);
		const trailing = "y".repeat(DEFAULT_ARTIFACT_MAX_BYTES - 15);
		const output = await runWithOutputRedaction(
			[],
			async () => {
				const sink = new OutputSink({ view: { match: "key", maxBytes: 1024 } });
				sink.push(`${prefix}${secret}${trailing}`);
				const summary = await sink.dump();
				expect(summary.truncated).toBe(true);
				return summary.output;
			},
			text => text.replace(/key-first\nkey-second/g, "mask-first\nmask-second"),
			true,
		);
		expect(output).not.toContain("key-second");
		expect(output).toContain("output filter withheld");
	});

	it("marks omission when redaction expands a matching line past the column cap", async () => {
		const secret = "abc";
		const result = await runWithOutputRedaction(
			[secret],
			async () => {
				const published: string[] = [];
				const sink = new OutputSink({
					view: { match: "REDACTED", maxBytes: 1024 },
					maxColumns: 8,
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`${secret}\n`);
				const summary = await sink.dump();
				return { summary, published };
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(result.summary.output).toContain("REDACTE…");
		expect(result.summary.truncated).toBe(true);
		expect(result.summary.artifactId).toBe("7");
		expect(result.published).toEqual(["[REDACTED]\n"]);
	});

	it("marks omission when redaction expands a matching line past the byte cap", async () => {
		const secret = "abc";
		const result = await runWithOutputRedaction(
			[secret],
			async () => {
				const published: string[] = [];
				const sink = new OutputSink({
					view: { match: "REDACTED", maxBytes: 5 },
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`${secret}\n`);
				const summary = await sink.dump();
				return { summary, published };
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(result.summary.outputBytes).toBeLessThanOrEqual(5);
		expect(result.summary.truncated).toBe(true);
		expect(result.summary.artifactId).toBe("7");
		expect(result.published).toEqual(["[REDACTED]\n"]);
	});

	it("masks a filtered-view artifact with the active redactor", async () => {
		const secret = "filtered-artifact-secret";
		const result = await runWithOutputRedaction(
			[secret],
			async () => {
				const published: string[] = [];
				const sink = new OutputSink({
					view: { match: "^keep$", maxBytes: 1024 },
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`keep\n${secret}\n`);
				return { summary: await sink.dump(), published };
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(result.summary.artifactId).toBe("7");
		expect(result.summary.truncated).toBe(true);
		expect(result.published).toEqual(["keep\n[REDACTED]\n"]);
		expect(result.published.join("")).not.toContain(secret);
	});

	it("fails closed before publishing an artifact when secret redaction is incomplete", async () => {
		const secret = "partial-secret";
		const published: string[] = [];
		const summary = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({
					view: { lines: 1, maxBytes: 1024 },
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`keep\n${secret}\n`);
				return sink.dump();
			},
			undefined,
			false,
			true,
		);
		expect(summary.artifactId).toBeUndefined();
		expect(summary.artifactFailureDiagnostic).toContain("artifact withheld");
		expect(published).toEqual([]);
	});

	it("fails closed when the active redactor leaves a configured secret in the artifact", async () => {
		const secret = "unmasked-secret";
		const published: string[] = [];
		const summary = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({
					view: { lines: 1, maxBytes: 1024 },
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`keep\n${secret}\n`);
				return sink.dump();
			},
			text => text,
		);
		expect(summary.artifactId).toBeUndefined();
		expect(summary.artifactFailureDiagnostic).toContain("secret masking was incomplete");
		expect(published).toEqual([]);
	});

	it("withholds and discards a pathname-backed view artifact after the writer opened by byte overflow", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-artifact-"));
		const artifactPath = path.join(dir, "view.log");
		const secret = "unmasked-path-secret";
		try {
			const summary = await runWithOutputRedaction(
				[secret],
				async () => {
					const sink = new OutputSink({
						view: { maxBytes: 1024 },
						artifactPath,
						artifactId: "byte-overflow",
					});
					sink.push(`${secret}\n${"x".repeat(2048)}\n`);
					return sink.dump();
				},
				text => text,
			);
			expect(summary.artifactId).toBeUndefined();
			expect(summary.artifactFailureDiagnostic).toContain("artifact withheld");
			expect(await fs.readdir(dir)).toEqual([]);
			await expect(fs.lstat(artifactPath)).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("masks a pathname-backed overflowing artifact before opening and publishing it", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-artifact-masked-"));
		const artifactPath = path.join(dir, "view.log");
		const secret = "unmasked-path-secret";
		try {
			const summary = await runWithOutputRedaction(
				[secret],
				async () => {
					const sink = new OutputSink({
						view: { maxBytes: 1024 },
						artifactPath,
						artifactId: "byte-overflow",
					});
					sink.push(`${secret}\n${"x".repeat(2048)}\n`);
					return sink.dump();
				},
				text => text.replaceAll(secret, "[MASKED]"),
			);
			expect(summary.artifactId).toBe("byte-overflow");
			const published = await fs.readFile(artifactPath, "utf8");
			expect(published).toContain("[MASKED]");
			expect(published).not.toContain(secret);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("withholds and discards a pathname-backed view artifact after the writer opened by column truncation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-artifact-"));
		const artifactPath = path.join(dir, "view.log");
		const secret = "unmasked-path-secret";
		try {
			const summary = await runWithOutputRedaction(
				[secret],
				async () => {
					const sink = new OutputSink({
						view: { lines: 1, maxBytes: 1024 },
						maxColumns: 4,
						artifactPath,
						artifactId: "column-truncation",
					});
					sink.push(`abcdef\n${secret}\n`);
					return sink.dump();
				},
				text => text,
			);
			expect(summary.artifactId).toBeUndefined();
			expect(summary.artifactFailureDiagnostic).toContain("artifact withheld");
			expect(await fs.readdir(dir)).toEqual([]);
			await expect(fs.lstat(artifactPath)).rejects.toThrow();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("publishes a masked pathname-backed artifact for secret-masked column truncation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-artifact-column-masked-"));
		const artifactPath = path.join(dir, "view.log");
		const secret = "unmasked-path-secret";
		try {
			const summary = await runWithOutputRedaction(
				[secret],
				async () => {
					const sink = new OutputSink({
						maxColumns: 4,
						artifactPath,
						artifactId: "column-truncation",
					});
					sink.push(`abcdef\n${secret}\n`);
					return sink.dump();
				},
				text => text.replaceAll(secret, "[MASKED]"),
			);
			expect(summary.truncated).toBe(true);
			expect(summary.artifactId).toBe("column-truncation");
			const published = await fs.readFile(artifactPath, "utf8");
			expect(published).toContain("[MASKED]");
			expect(published).not.toContain(secret);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("marks omission for a redacted no-match view clipped by the column cap", async () => {
		const secret = "abc";
		const result = await runWithOutputRedaction(
			[secret],
			async () => {
				const published: string[] = [];
				const sink = new OutputSink({
					view: { maxBytes: 1024 },
					maxColumns: 8,
					artifactPublisher: async content => {
						published.push(content);
						return { status: "published", artifactId: "7" };
					},
				});
				sink.push(`${secret}DONE`);
				return { summary: await sink.dump(), published };
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(result.summary.truncated).toBe(true);
		expect(result.summary.artifactId).toBe("7");
		expect(result.summary.output).toContain("…");
		expect(result.published).toEqual(["[REDACTED]DONE"]);
	});

	it("reports the actual upstream-truncated match window size", async () => {
		const sink = new OutputSink({
			view: { match: "^m$", maxBytes: 1024 },
			sourceTruncated: true,
		});
		sink.push("m\n".repeat(256 * 1024));
		const summary = await sink.dump();
		expect(summary.output).toContain("in the last 512.0KB of output");
		expect(summary.output).not.toContain("10.0MB");
	});

	it("shares an aggregate match-source budget across concurrent sinks", async () => {
		const budget = new MatchSourceBudget(8 * 1024);
		const content = (label: string) => `EARLY\n${label}:${"x".repeat(9000)}\nEND\n`;
		const sinkA = new OutputSink({ view: { match: "EARLY|END", maxBytes: 1024 }, matchSourceBudget: budget });
		const sinkB = new OutputSink({ view: { match: "EARLY|END", maxBytes: 1024 }, matchSourceBudget: budget });
		sinkA.push(content("a"));
		sinkB.push(content("b"));
		const a = await sinkA.dump();
		const b = await sinkB.dump();
		expect(a.output).toContain("1 matching line in the last 4.0KB of output");
		expect(b.output).toContain("1 matching line in the last 4.0KB of output");
		expect(a.output).not.toContain("EARLY");
		expect(b.output).not.toContain("EARLY");
		const sinkC = new OutputSink({ view: { match: "EARLY|END", maxBytes: 1024 }, matchSourceBudget: budget });
		sinkC.push(content("c"));
		const c = await sinkC.dump();
		expect(c.output).toContain("1 matching line in the last 8.0KB of output");
		expect(c.output).not.toContain("EARLY");
	});

	it("releases a match-source budget participant on dispose without dump", async () => {
		const budget = new MatchSourceBudget(8 * 1024);
		const content = (label: string) => `EARLY\n${label}:${"x".repeat(9000)}\nEND\n`;
		const failed = new OutputSink({ view: { match: "EARLY|END", maxBytes: 1024 }, matchSourceBudget: budget });
		failed.push(content("failed"));
		failed.dispose();
		failed.dispose();

		const next = new OutputSink({ view: { match: "EARLY|END", maxBytes: 1024 }, matchSourceBudget: budget });
		next.push(content("next"));
		const summary = await next.dump();
		expect(summary.output).toContain("1 matching line in the last 8.0KB of output");
		expect(summary.output).not.toContain("EARLY");
	});

	it("redacts before a lines-only view selects the last line of a multiline plain secret", async () => {
		const secret = "first-private-line\nsecond-private-line";
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { lines: 1, maxBytes: 1024 } });
				sink.push(secret);
				return (await sink.dump()).output;
			},
			text => text.replaceAll(secret, "mask-first\nmask-second"),
		);
		expect(output).toBe("mask-second");
	});

	it("redacts before a byte-budget view can drop a multiline secret prefix", async () => {
		const secret = `first-private-line\n${"S".repeat(600)}tail-marker`;
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { maxBytes: 128 } });
				sink.push(`prefix\n${secret}`);
				return (await sink.dump()).output;
			},
			text => text.replaceAll(secret, "mask-first\nmask-second"),
		);
		expect(output).not.toContain("tail-marker");
		expect(output).not.toContain("S".repeat(32));
		expect(output).toContain("mask-second");
	});

	it("withholds a no-match view from upstream-truncated output when a plain secret may be cut", async () => {
		const secret = `LEAK-HEAD-${"s".repeat(600 * 1024)}-LEAK-TAIL`;
		const retained = secret.slice(secret.length - 512 * 1024);
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { maxBytes: 10 * 1024 }, sourceTruncated: true });
				sink.push(retained);
				const summary = await sink.dump();
				expect(summary.truncated).toBe(true);
				return summary.output;
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(output).toContain("output withheld");
		expect(output).not.toContain("LEAK-TAIL");
		expect(output).not.toContain("s".repeat(1024));
	});

	it("withholds a match view from upstream-truncated output when a plain secret may be cut", async () => {
		const secret = `LEAK-HEAD-${"s".repeat(600 * 1024)}\n-LEAK-TAIL`;
		const retained = secret.slice(secret.length - 512 * 1024);
		const output = await runWithOutputRedaction(
			[secret],
			async () => {
				const sink = new OutputSink({ view: { match: "LEAK-TAIL", maxBytes: 1024 }, sourceTruncated: true });
				sink.push(retained);
				return (await sink.dump()).output;
			},
			text => text.replaceAll(secret, "[REDACTED]"),
		);
		expect(output).toContain("output filter withheld");
		expect(output).not.toContain("LEAK-TAIL");
	});

	it("never filters harness diagnostics", async () => {
		const sink = new OutputSink({ view: { match: "keep", maxBytes: 1024 } });
		sink.push("keep\ndrop\n");
		sink.pushDiagnostic("crash report saved\n");
		expect((await sink.dump()).output).toBe("keep\n[output filter: 1 matching line]\ncrash report saved\n");
	});
});

describe("bash output option", () => {
	let dir: string;
	let settings: Settings;
	let manager: AsyncJobManager | undefined;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-"));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir });
		settings = Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false });
	});

	afterEach(async () => {
		await manager?.dispose({ timeoutMs: 1_000 });
		manager = undefined;
		await disposeAllShellSessions();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function createTool(managed = false): BashTool {
		if (managed) manager = new AsyncJobManager({ onJobComplete: async () => {} });
		return new BashTool({
			cwd: dir,
			hasUI: false,
			settings,
			getAsyncJobManager: () => manager,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => "output-options",
			captureArtifactPublication: () => async () => "3",
		} as unknown as ToolSession);
	}

	async function run(tool: BashTool, input: BashToolInput): Promise<string> {
		const wrapped = wrapToolWithMetaNotice(tool);
		const result = await wrapped.execute("call", input, undefined, undefined, {
			settings,
		} as unknown as AgentToolContext);
		return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	}

	it("masks awaiting-input previews when a long plain secret starts before the raw tail window", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-awaiting-secret-"));
		const secret = `SECRETPREFIX-${"S".repeat(3000)}-LEAKSUFFIX`;
		try {
			await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
			settings.override("secrets.enabled", true);
			const cwdSpy = spyOn(settings, "getCwd").mockReturnValue(dir);
			const agentDirSpy = spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
			try {
				const updates: string[] = [];
				const command = `printf '%s\\n' '${secret}'; printf 'To authenticate, visit:\\n\\n\\thttps://login.tailscale.com/a/abc123\\n'; sleep 4.2`;
				await wrapToolWithMetaNotice(createTool()).execute(
					"awaiting-secret",
					{ command, timeout: 20 },
					undefined,
					(partial: AgentToolResult<BashToolDetails>) => {
						if (!partial.details?.awaitingInput) return;
						updates.push(partial.content.map(block => (block.type === "text" ? block.text : "")).join("\n"));
					},
					{ settings } as unknown as AgentToolContext,
				);
				expect(updates.length).toBe(1);
				expect(updates[0]).not.toContain("LEAKSUFFIX");
				expect(updates[0]).not.toContain("S".repeat(128));
			} finally {
				cwdSpy.mockRestore();
				agentDirSpy.mockRestore();
			}
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("fails closed for a match view when secret loading partially fails", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-output-options-agent-"));
		const secretFirst = "secret-first-line";
		const secretSecond = "secret-second-line";
		try {
			await fs.mkdir(path.join(dir, ".gjc"), { recursive: true });
			await Bun.write(
				path.join(agentDir, "secrets.yml"),
				`- type: plain\n  content: |\n    ${secretFirst}\n    ${secretSecond}\n`,
			);
			// Keep the global entry while making the project secrets file fail validation.
			await Bun.write(path.join(dir, ".gjc", "secrets.yml"), "- type: invalid\n  content: broken\n");
			settings.override("secrets.enabled", true);
			const cwdSpy = spyOn(settings, "getCwd").mockReturnValue(dir);
			const agentDirSpy = spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
			try {
				const text = await run(createTool(), {
					command: `printf '%s\\n%s\\n' ${secretFirst} ${secretSecond}`,
					output: { match: "secret-second" },
				});
				expect(text).not.toContain(secretSecond);
				expect(text).toContain("output withheld");
			} finally {
				cwdSpy.mockRestore();
				agentDirSpy.mockRestore();
			}
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("normalizes stale Gill metadata and removes artifact references when completion redaction withholds", async () => {
		expect(
			withheldGillDecision({
				version: 1,
				enabled: true,
				stage: "exhaustive",
				outcome: "projected",
				sourceBytes: 120,
				tokensBefore: 40,
				tokensAfter: 12,
				artifactId: "artifact-7",
				exhaustive: {
					matchedLines: 2,
					outputBytes: 20,
					pageable: true,
					artifactId: "artifact-7",
					completeInOutput: false,
				},
			}),
		).toEqual({
			version: 1,
			enabled: true,
			stage: "exhaustive",
			outcome: "skipped",
			reason: "redaction-failed",
			sourceBytes: 120,
			tokensBefore: 40,
			tokensAfter: 40,
		});
		const result = await executeBash("printf 'abcdef\\n'", {
			settings,
			cwd: dir,
			oneShot: true,
			sessionKey: "redaction-failure",
			gillContextFailureReason: "redaction-failed",
		});
		expect(result.output).toContain("output withheld");
		expect(result.gill?.outcome).toBe("skipped");
		expect(result.gill?.reason).toBe("redaction-failed");
		expect(result.gill?.tokensAfter).toBe(result.gill?.tokensBefore);
		expect(result.shaping).toBeUndefined();
		expect(result.artifactId).toBeUndefined();
	});

	it("rejects out-of-range fields", () => {
		const tool = createTool();
		const validate = (output: unknown) =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call",
				name: "bash",
				arguments: { command: "true", output },
			});
		expect(validate({ match: "x", lines: 3, kib: 2 }).output).toEqual({ match: "x", lines: 3, kib: 2 });
		for (const output of [{ kib: 11 }, { kib: 0 }, { lines: 0 }, { lines: 1.5 }, { match: "" }]) {
			expect(() => validate(output)).toThrow();
		}
	});

	it("matches a malformed match regex literally after validating before the command", async () => {
		const text = await run(createTool(), { command: "printf 'a[b\nc\n'", output: { match: "[" } });
		expect(text).toContain("a[b\n[output filter: 1 matching line]");
		expect(text).not.toContain("\nc\n");
	});

	it("keeps the configured default without the option", async () => {
		const text = await run(createTool(), { command: "seq 1 2000" });
		expect(text).toContain("2000");
		expect(text).not.toContain("\n1700\n");
	});

	for (const managed of [false, true]) {
		describe(managed ? "managed job" : "direct execution", () => {
			it("returns the requested lines past the default budget and links the artifact", async () => {
				using registerSpy = spyOn(AsyncJobManager.prototype, "register");
				const text = await run(createTool(managed), { command: "seq 1 2000", output: { lines: 1000 } });
				expect(text.startsWith("1001\n")).toBe(true);
				expect(text).toContain("\n2000\n");
				expect(text).toContain("artifact://3");
				expect(text).not.toContain("KB limit");
				expect(registerSpy.mock.calls.length).toBe(managed ? 1 : 0);
			});

			it("returns only matching lines", async () => {
				const text = await run(createTool(managed), { command: "seq 1 2000", output: { match: "^19.0$" } });
				expect(text.startsWith("1900\n1910\n")).toBe(true);
				expect(text).toContain("[output filter: 10 matching lines]");
				expect(text).toContain("artifact://3");
			});

			it("preserves trailing whitespace in matching output", async () => {
				const text = await run(createTool(managed), {
					command: "printf 'value  \\n'",
					output: { match: "value" },
				});
				expect(text).toContain("value  \n[output filter: 1 matching line]");
			});

			it("keeps the requested budget and exit status when the command fails", async () => {
				const error = await run(createTool(managed), {
					command: "seq 1 2000; exit 3",
					output: { kib: 8 },
				}).catch((e: Error) => e);
				expect(error).toBeInstanceOf(Error);
				const message = (error as Error).message;
				expect(message).toContain("Command exited with code 3");
				expect(Buffer.byteLength(message)).toBeGreaterThan(7 * 1024);
			});
		});
	}

	it("does not cut a full 10 KiB view a second time", async () => {
		const text = await run(createTool(), { command: "seq 1 20000", output: { kib: 10 } });
		expect(Buffer.byteLength(text)).toBeGreaterThan(10_000);
		expect(text).toContain("\n20000\n");
	});

	it("still applies a shared inline cap smaller than the requested budget", async () => {
		settings.override("tools.maxInlineResultBytes", 4);
		const text = await run(createTool(), { command: "seq 1 20000", output: { kib: 10 } });
		expect(Buffer.byteLength(text)).toBeGreaterThan(3 * 1024);
		expect(Buffer.byteLength(text)).toBeLessThan(5 * 1024);
	});

	it("shows the configured default budget in the description", () => {
		settings.override("tools.bashOutputTailBytes", 5);
		expect(createTool().description).toContain("only the last 5 KiB of long output");
	});
});

describe("tool wrapper secret masking", () => {
	it("masks structured details and partial streaming updates before exposure", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "wrapper-secret-mask-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "zzzz-streaming-secret-123";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
		await Bun.write(path.join(agentDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		const settings = await Settings.loadReadonly({ cwd: project, agentDir });
		const updates: AgentToolResult[] = [];
		try {
			const tool = {
				name: "eval",
				description: "",
				parameters: { type: "object", properties: {} },
				execute: async (
					_id: string,
					_params: unknown,
					_signal?: AbortSignal,
					onUpdate?: (update: AgentToolResult) => void,
				) => {
					onUpdate?.({
						content: [{ type: "text", text: "zzzz" }],
						details: { cells: [{ output: "zzzz" }] },
					});
					onUpdate?.({
						content: [{ type: "text", text: "zzzz-streaming-secret-123 complete" }],
						details: { cells: [{ output: secret }] },
					});
					return {
						content: [{ type: "text", text: `done ${secret}` }],
						details: {
							cells: [{ output: secret }],
							jsonOutputs: [{ value: secret }],
							statusEvents: [secret],
						},
					};
				},
			} as unknown as AgentTool;
			const result = await wrapToolWithMetaNotice(tool).execute(
				"wrapper-structured-secret",
				{},
				undefined,
				update => updates.push(update),
				{ settings } as unknown as AgentToolContext,
			);
			const exposed = JSON.stringify({ content: result.content, details: result.details, updates });
			expect(exposed).not.toContain(secret);
			expect(exposed).not.toContain("zzzz");
			expect(exposed).toContain("output withheld");
			expect(exposed).toContain("REDACTED");
		} finally {
			await settings.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("clears stale shaping markers and arbitrary details when secret masking withholds", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "wrapper-secret-withheld-"));
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		const secret = "zzzz-withheld-secret-456";
		await fs.mkdir(project, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "config.yml"), "secrets:\n  enabled: true\ngill:\n  enabled: false\n");
		await Bun.write(path.join(agentDir, "secrets.yml"), "broken: [yaml\n");
		const settings = await Settings.loadReadonly({ cwd: project, agentDir });
		try {
			const tool = {
				name: "eval",
				description: "",
				parameters: { type: "object", properties: {} },
				execute: async () => ({
					content: [{ type: "text", text: secret }],
					details: {
						meta: {
							gill: { version: 1, enabled: true, stage: "shaping", outcome: "shaped", reason: "ok" },
							shaping: { kind: "gill" },
							limits: { columnTruncated: true },
						},
						cells: [{ output: secret }],
					},
				}),
			} as unknown as AgentTool;
			const result = await wrapToolWithMetaNotice(tool).execute(
				"wrapper-withheld-secret",
				{},
				undefined,
				undefined,
				{ settings } as unknown as AgentToolContext,
			);
			const details = result.details as
				| {
						cells?: unknown;
						meta?: {
							redactionFailed?: boolean;
							shaping?: unknown;
							limits?: { columnTruncated?: boolean };
							gill?: { outcome?: string; reason?: string };
						};
				  }
				| undefined;
			expect(JSON.stringify({ content: result.content, details: result.details })).not.toContain(secret);
			expect(details?.cells).toBeUndefined();
			expect(details?.meta?.redactionFailed).toBe(true);
			expect(details?.meta?.shaping).toBeUndefined();
			expect(details?.meta?.limits?.columnTruncated).toBe(true);
			expect(details?.meta?.gill?.outcome).toBe("skipped");
			expect(details?.meta?.gill?.reason).toBe("redaction-failed");
		} finally {
			await settings.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
