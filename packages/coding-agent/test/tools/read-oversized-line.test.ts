import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "../../src/config/settings";
import { InternalUrlRouter } from "../../src/internal-urls";
import type { ToolSession } from "../../src/tools";
import { wrapToolWithMetaNotice } from "../../src/tools/output-meta";
import { ReadTool, type ReadToolDetails } from "../../src/tools/read";

const OVERSIZED = "x".repeat(60_000);

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

function createSession(
	cwd: string,
	settings: Settings,
	bridge?: { readTextFile: (params: { path: string }) => Promise<string> },
): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async (toolType: string) => ({
			id: `oversized-${toolType}`,
			path: path.join(cwd, `oversized-${toolType}.log`),
		}),
		settings,
		getClientBridge: bridge
			? () => ({ capabilities: { readTextFile: true }, readTextFile: bridge.readTextFile })
			: undefined,
	} as unknown as ToolSession;
}

function baseSettings(extra: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"read.summarize.enabled": false,
		"tools.maxInlineResultBytes": 0,
		"tools.outputMaxColumns": 0,
		...extra,
	});
}

function createContext(settings: Settings, cwd: string): AgentToolContext {
	return {
		settings,
		toolNames: ["read"],
		cwd,
	} as unknown as AgentToolContext;
}

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-oversized-line-"));
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

describe("read oversized line handling (#9159)", () => {
	test("archive member range with truncation last keeps a partial line suffix and metadata", async () => {
		const archivePath = path.join(tempDir, "two.tar.gz");
		await Bun.write(
			archivePath,
			await new Bun.Archive({ "docs/two.txt": `ok\n${OVERSIZED}` }, { compress: "gzip" }).bytes(),
		);
		const settings = baseSettings();
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		const result = await tool.execute(
			"archive-range-last",
			{ path: `${archivePath}:docs/two.txt:1-2`, truncation: "last" },
			undefined,
			undefined,
			createContext(settings, tempDir),
		);
		const text = textOf(result);

		expect(text.length).toBeGreaterThan(1_000);
		expect(text).toContain("x");
		expect(text).toContain("Showing last");
		expect(text).toContain("of line 2");
		expect(text).toContain("line is");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.truncation?.lastLinePartial).toBe(true);
		expect(result.details?.truncation?.outputBytes).toBe(51_200);
		expect(result.details?.meta?.truncation).toMatchObject({
			direction: "tail",
			truncatedBy: "bytes",
			totalLines: 2,
			totalBytes: 60_003,
			outputLines: 1,
			outputBytes: 51_200,
			maxBytes: 51_200,
			partialLine: { line: 2, bytes: 51_200, sourceBytes: 60_000 },
		});
	});

	test("local single oversized line with truncation both and one line receipt budget keeps a partial line suffix", async () => {
		const file = path.join(tempDir, "one-line.txt");
		await Bun.write(file, OVERSIZED);
		const settings = baseSettings({ "read.receiptBudgetLines": 1 });
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		const result = await tool.execute(
			"local-both",
			{ path: file, truncation: "both" },
			undefined,
			undefined,
			createContext(settings, tempDir),
		);
		const text = textOf(result);

		expect(text.length).toBeGreaterThan(1_000);
		expect(text).toContain("x");
		expect(text).not.toContain("Showing first 0");
		expect(text).toContain("Showing last");
		expect(text).toContain("of line 1");
		expect(text).toContain("line is");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.truncation?.lastLinePartial).toBe(true);
		expect(result.details?.truncation?.outputBytes).toBe(5_120);
		expect(result.details?.meta?.truncation).toMatchObject({
			direction: "tail",
			truncatedBy: "bytes",
			totalLines: 1,
			totalBytes: 60_000,
			outputLines: 1,
			outputBytes: 5_120,
			maxBytes: 10_240,
			partialLine: { line: 1, bytes: 5_120, sourceBytes: 60_000 },
		});
	});

	test("malformed UTF-8 bytes do not expand the one-line both fallback past its budget", async () => {
		const file = path.join(tempDir, "one-line-malformed-utf8.txt");
		await Bun.write(file, new Uint8Array(60_000).fill(0xff));
		const settings = baseSettings({ "read.receiptBudgetLines": 1 });
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		const result = await tool.execute(
			"local-both-malformed-utf8",
			{ path: file, truncation: "both" },
			undefined,
			undefined,
			createContext(settings, tempDir),
		);
		const text = textOf(result);
		const body = result.details?.displayContent?.text ?? "";
		const bodyBytes = Buffer.byteLength(body, "utf8");

		expect(body.length).toBeGreaterThan(0);
		expect(bodyBytes).toBeLessThanOrEqual(5_120);
		expect(Buffer.from(body, "utf8").toString("utf8")).toBe(body);
		expect(text).toContain("Showing last");
		expect(text).not.toContain("Showing first 0");
		expect(text).toContain("of line 1");
		expect(result.details?.truncation?.lastLinePartial).toBe(true);
		expect(result.details?.truncation?.outputBytes).toBe(bodyBytes);
		expect(result.details?.meta?.truncation).toMatchObject({
			direction: "tail",
			truncatedBy: "bytes",
			totalLines: 1,
			totalBytes: 60_000,
			outputLines: 1,
			outputBytes: bodyBytes,
			maxBytes: 10_240,
			partialLine: { line: 1, bytes: bodyBytes, sourceBytes: 60_000 },
		});
	});

	test("local single oversized line with truncation both and a zero-line receipt budget keeps an empty body", async () => {
		const file = path.join(tempDir, "one-line-zero-budget.txt");
		await Bun.write(file, OVERSIZED);
		const settings = baseSettings({ "read.receiptBudgetLines": 0 });
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		const result = await tool.execute(
			"local-both-zero",
			{ path: file, truncation: "both" },
			undefined,
			undefined,
			createContext(settings, tempDir),
		);
		const text = textOf(result);

		expect(text).not.toContain(OVERSIZED.slice(0, 64));
		expect(result.details?.displayContent?.text ?? "").toBe("");
		expect(result.details?.truncation?.outputBytes ?? 0).toBe(0);
	});

	test("ACP bridge reads keep oversized-line previews and metadata for head, last, and both", async () => {
		const file = path.join(tempDir, "acp.txt");
		await Bun.write(file, "disk");
		const settings = baseSettings();
		const tool = wrapToolWithMetaNotice(
			new ReadTool(createSession(tempDir, settings, { readTextFile: async () => OVERSIZED })),
		);

		for (const direction of ["head", "last", "both"] as const) {
			const result = await tool.execute(
				`acp-${direction}`,
				{ path: file, truncation: direction },
				undefined,
				undefined,
				createContext(settings, tempDir),
			);
			const text = textOf(result);
			const meta = result.details?.meta?.truncation;

			expect(text.length).toBeGreaterThan(1_000);
			expect(text).toContain("x");
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.totalBytes).toBe(60_000);
			expect(meta).toBeDefined();
			expect(meta?.truncatedBy).toBe("bytes");
			expect(meta?.totalLines).toBe(1);
			expect(meta?.totalBytes).toBe(60_000);
			expect(meta?.outputBytes).toBeGreaterThan(0);
			if (direction === "head") {
				expect(text).toContain("Showing 0 of 1 lines");
				expect(text).toContain("50.0KB limit");
				expect(meta?.direction).toBe("head");
			} else {
				expect(text).toContain("Showing last");
				expect(text).toContain("line is");
				expect(meta?.direction).toBe("tail");
				expect(meta?.partialLine).toEqual({
					line: 1,
					bytes: direction === "last" ? 51_200 : 25_600,
					sourceBytes: 60_000,
				});
			}
		}
	});

	test("archive member reads keep oversized-line previews and metadata for head, last, and both", async () => {
		const archivePath = path.join(tempDir, "one.tar.gz");
		await Bun.write(archivePath, await new Bun.Archive({ "docs/one.txt": OVERSIZED }, { compress: "gzip" }).bytes());
		const settings = baseSettings();
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		for (const direction of ["head", "last", "both"] as const) {
			const result = await tool.execute(
				`archive-${direction}`,
				{ path: `${archivePath}:docs/one.txt`, truncation: direction },
				undefined,
				undefined,
				createContext(settings, tempDir),
			);
			const text = textOf(result);
			const meta = result.details?.meta?.truncation;

			expect(text.length).toBeGreaterThan(1_000);
			expect(text).toContain("x");
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.totalBytes).toBe(60_000);
			expect(meta).toBeDefined();
			expect(meta?.truncatedBy).toBe("bytes");
			expect(meta?.totalLines).toBe(1);
			expect(meta?.totalBytes).toBe(60_000);
			expect(meta?.outputBytes).toBeGreaterThan(0);
			if (direction === "head") {
				expect(text).toContain("Showing 0 of 1 lines");
				expect(text).toContain("50.0KB limit");
				expect(meta?.direction).toBe("head");
			} else {
				expect(text).toContain("Showing last");
				expect(text).toContain("line is");
				expect(meta?.direction).toBe("tail");
				expect(meta?.partialLine).toEqual({
					line: 1,
					bytes: direction === "last" ? 51_200 : 25_600,
					sourceBytes: 60_000,
				});
			}
		}
	});

	test("internal URL reads keep oversized-line previews and metadata for head, last, and both", async () => {
		const router = InternalUrlRouter.instance();
		const resolveSpy = spyOn(router, "resolve").mockResolvedValue({
			url: "artifact://3",
			sourcePath: path.join(tempDir, "artifacts", "3.bash.log"),
			content: OVERSIZED,
			contentType: "text/plain",
		});
		const settings = baseSettings();
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		try {
			for (const direction of ["head", "last", "both"] as const) {
				const result = await tool.execute(
					`internal-${direction}`,
					{ path: "artifact://3", truncation: direction },
					undefined,
					undefined,
					createContext(settings, tempDir),
				);
				const text = textOf(result);
				const meta = result.details?.meta?.truncation;

				expect(text.length).toBeGreaterThan(1_000);
				expect(text).toContain("x");
				expect(result.details?.truncation?.truncated).toBe(true);
				expect(result.details?.truncation?.totalBytes).toBe(60_000);
				expect(meta).toBeDefined();
				expect(meta?.truncatedBy).toBe("bytes");
				expect(meta?.totalLines).toBe(1);
				expect(meta?.totalBytes).toBe(60_000);
				expect(meta?.outputBytes).toBeGreaterThan(0);
				if (direction === "head") {
					expect(text).toContain("Showing 0 of 1 lines");
					expect(text).toContain("50.0KB limit");
					expect(meta?.direction).toBe("head");
				} else {
					expect(text).toContain("Showing last");
					expect(text).toContain("line is");
					expect(meta?.direction).toBe("tail");
					expect(meta?.partialLine).toEqual({
						line: 1,
						bytes: direction === "last" ? 51_200 : 25_600,
						sourceBytes: 60_000,
					});
				}
			}
		} finally {
			resolveSpy.mockRestore();
		}
	});

	test("LF-terminated oversized line keeps partial previews for last and one-line-budget both", async () => {
		const file = path.join(tempDir, "lf-terminated.txt");
		await Bun.write(file, `${OVERSIZED}\n`);
		const settings = baseSettings({ "read.receiptBudgetLines": 1 });
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		for (const direction of ["last", "both"] as const) {
			const result = await tool.execute(
				`lf-${direction}`,
				{ path: file, truncation: direction },
				undefined,
				undefined,
				createContext(settings, tempDir),
			);
			const text = textOf(result);
			const meta = result.details?.meta?.truncation;

			expect(text).toContain("x");
			expect(text).toContain("Showing last");
			expect(text).toContain("of line 1");
			expect(text).toContain("line is");
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.lastLinePartial).toBe(true);
			expect(result.details?.truncation?.totalBytes).toBe(60_001);
			expect(meta).toBeDefined();
			expect(meta?.truncatedBy).toBe("bytes");
			expect(meta?.totalBytes).toBe(60_001);
			expect(meta?.partialLine).toEqual({
				line: 1,
				bytes: direction === "last" ? 10_240 : 5_120,
				sourceBytes: 60_000,
			});
		}
	});

	test("LF-terminated oversized line keeps partial previews on archive and ACP reads", async () => {
		const archivePath = path.join(tempDir, "lf.tar.gz");
		await Bun.write(
			archivePath,
			await new Bun.Archive({ "docs/lf.txt": `${OVERSIZED}\n` }, { compress: "gzip" }).bytes(),
		);
		const settings = baseSettings();
		const archiveTool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));
		const acpFile = path.join(tempDir, "lf-acp.txt");
		await Bun.write(acpFile, "disk");
		const acpTool = wrapToolWithMetaNotice(
			new ReadTool(createSession(tempDir, settings, { readTextFile: async () => `${OVERSIZED}\n` })),
		);

		for (const direction of ["last", "both"] as const) {
			for (const [label, tool, pathArg] of [
				["archive", archiveTool, `${archivePath}:docs/lf.txt`],
				["acp", acpTool, acpFile],
			] as const) {
				const result = await tool.execute(
					`lf-${label}-${direction}`,
					{ path: pathArg, truncation: direction },
					undefined,
					undefined,
					createContext(settings, tempDir),
				);
				const text = textOf(result);
				const meta = result.details?.meta?.truncation;

				expect(text).toContain("x");
				expect(text).toContain("Showing last");
				expect(text).toContain("of line 1");
				expect(result.details?.truncation?.lastLinePartial).toBe(true);
				expect(meta?.direction).toBe("tail");
				expect(meta?.truncatedBy).toBe("bytes");
				expect(meta?.partialLine).toEqual({
					line: 1,
					bytes: direction === "last" ? 51_200 : 25_600,
					sourceBytes: 60_000,
				});
			}
		}
	});

	test("local receipt reads keep oversized-line previews and metadata for head, last, and both", async () => {
		const file = path.join(tempDir, "local.txt");
		await Bun.write(file, OVERSIZED);
		const settings = baseSettings({ "read.receiptBudgetLines": 1 });
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(tempDir, settings)));

		for (const direction of ["head", "last", "both"] as const) {
			const result: AgentToolResult<ReadToolDetails> = await tool.execute(
				`local-${direction}`,
				{ path: file, truncation: direction },
				undefined,
				undefined,
				createContext(settings, tempDir),
			);
			const text = textOf(result);
			const meta = result.details?.meta?.truncation;

			expect(text.length).toBeGreaterThan(1_000);
			expect(text).toContain("x");
			expect(text).not.toContain("Showing first 0");
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.totalBytes).toBe(60_000);
			expect(meta).toBeDefined();
			expect(meta?.truncatedBy).toBe("bytes");
			expect(meta?.totalLines).toBe(1);
			expect(meta?.totalBytes).toBe(60_000);
			expect(meta?.outputBytes).toBeGreaterThan(0);
			expect(text).toContain("line is");
			if (direction === "head") {
				expect(text).toContain("Showing first");
				expect(text).toContain("of line 1");
				expect(meta?.direction).toBe("head");
				expect(meta?.maxBytes).toBe(10_240);
			} else {
				expect(text).toContain("Showing last");
				expect(text).toContain("of line 1");
				expect(meta?.direction).toBe("tail");
				expect(meta?.partialLine).toEqual({
					line: 1,
					bytes: direction === "last" ? 10_240 : 5_120,
					sourceBytes: 60_000,
				});
			}
		}
	});
});
