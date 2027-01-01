import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { InternalUrlRouter } from "@gajae-code/coding-agent/internal-urls";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { parseReadUrlTarget } from "@gajae-code/coding-agent/tools/fetch";
import { formatOutputNotice, wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
import type { ReadToolDetails } from "@gajae-code/coding-agent/tools/read";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";
import * as markit from "@gajae-code/coding-agent/utils/markit";
import * as scrapers from "@gajae-code/coding-agent/web/scrapers/types";

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function createSession(cwd: string, settings = Settings.isolated({ "read.summarize.enabled": false })): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async (toolType: string) => ({
			id: "artifact-1",
			path: path.join(cwd, "artifacts", `artifact-1.${toolType}.log`),
		}),
		settings,
	} as unknown as ToolSession;
}

function createContext(settings: Settings, cwd: string): AgentToolContext {
	return {
		sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
		settings,
		toolNames: ["read"],
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	} as unknown as AgentToolContext;
}

function numbered(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `line ${index + 1}`);
}

function wideLines(count: number): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `wide-${String(index + 1).padStart(3, "0")} ${"x".repeat(700)}`,
	);
}

describe("read raw line ranges", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "read-raw-range-"));
	});

	afterEach(async () => {
		await fsp.rm(tmpDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("returns exactly the requested lines for :A-B:raw and :raw:A-B on local files", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		const expected = lines.slice(2, 5).join("\n");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await tool.execute("local-range-raw", { path: `${file}${suffix}` });
			expect(textOf(result)).toBe(expected);
			expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
			expect(result.details?.truncation).toBeUndefined();
			expect(result.details?.spillEligible).toBe(true);
		}
		for (const truncation of ["last", "both"] as const) {
			const directional = await tool.execute("local-range-raw-direction", {
				path: `${file}:3-5:raw`,
				truncation,
			});
			expect(textOf(directional)).toBe(expected);
		}
	});

	it("keeps plain :raw and open-ended :A-:raw behavior unchanged", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		const plain = await tool.execute("plain-raw", { path: `${file}:raw` });
		expect(textOf(plain)).toBe(lines.join("\n"));

		// Open-ended raw ranges keep their existing one-line leading context.
		const openEnded = await tool.execute("open-ended-raw", { path: `${file}:10-:raw` });
		expect(textOf(openEnded)).toBe(lines.slice(8).join("\n"));
		expect(openEnded.details?.displayContent).toEqual({ text: lines.slice(8).join("\n"), startLine: 9 });

		const openEndedRawFirst = await tool.execute("open-ended-raw-first", { path: `${file}:raw:10-` });
		expect(textOf(openEndedRawFirst)).toBe(lines.slice(8).join("\n"));
	});

	it("applies explicit bounds to :A+N:raw and multi-range raw selectors", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		const plus = await tool.execute("plus-raw", { path: `${file}:3+2:raw` });
		expect(textOf(plus)).toBe(lines.slice(2, 4).join("\n"));

		const multi = await tool.execute("multi-raw", { path: `${file}:2-4,10-12:raw` });
		expect(textOf(multi)).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");
	});

	it("handles CRLF, a missing final newline, and an end past EOF", async () => {
		const crlf = path.join(tmpDir, "crlf.txt");
		await fsp.writeFile(crlf, "line 1\r\nline 2\r\nline 3\r\nline 4\r\nline 5\r\n");
		const noNewline = path.join(tmpDir, "no-newline.txt");
		await fsp.writeFile(noNewline, "line 1\nline 2\nline 3");
		const tool = new ReadTool(createSession(tmpDir));

		// Read lines are LF-delimited; CR bytes are preserved verbatim by the collector.
		const crlfRange = await tool.execute("crlf-raw", { path: `${crlf}:2-3:raw` });
		expect(textOf(crlfRange)).toBe("line 2\r\nline 3\r");

		const noNewlineRange = await tool.execute("no-newline-raw", { path: `${noNewline}:2-3:raw` });
		expect(textOf(noNewlineRange)).toBe("line 2\nline 3");
		const noNewlineWhole = await tool.execute("no-newline-whole-raw", { path: `${noNewline}:raw` });
		expect(textOf(noNewlineWhole)).toBe("line 1\nline 2\nline 3");

		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const pastEnd = await tool.execute("past-end-raw", { path: `${file}:18-25:raw` });
		expect(textOf(pastEnd)).toBe(lines.slice(17).join("\n"));
		expect(pastEnd.details?.truncation).toBeUndefined();
	});

	it("keeps byte caps, first-line limits, and raw truncation notices on bounded raw ranges", async () => {
		const file = path.join(tmpDir, "huge.txt");
		await fsp.writeFile(file, `${"x".repeat(1_500_000)}\n${"s".repeat(1_500_000)}\n`);
		const tool = new ReadTool(createSession(tmpDir));

		const result = await tool.execute("huge-raw", { path: `${file}:1-2:raw` });
		const text = textOf(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.truncation?.truncatedBy).toBe("bytes");
		expect(result.details?.truncation?.outputLines).toBe(1);
		expect(text).toContain("[Raw read capped at");
		expect(text).not.toContain("more lines");

		const firstLine = path.join(tmpDir, "first-line-huge.txt");
		await fsp.writeFile(firstLine, "y".repeat(2_200_000));
		const oversized = await tool.execute("first-line-huge-raw", { path: `${firstLine}:1-1:raw` });
		expect(oversized.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(textOf(oversized)).toContain("[Raw read capped at");

		const backstopSettings = Settings.isolated({
			"read.summarize.enabled": false,
			"tools.maxInlineResultBytes": 16,
			"tools.artifactHeadBytes": 0,
		});
		const backstopWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, backstopSettings)));
		const backstop = await backstopWrapped.execute(
			"first-line-huge-backstop",
			{ path: `${firstLine}:1-1:raw` },
			undefined,
			undefined,
			createContext(backstopSettings, tmpDir),
		);
		const backstopShown = backstop.details?.meta?.truncation?.shownRange;
		expect(backstopShown?.end).toBeGreaterThanOrEqual(backstopShown?.start ?? 1);

		const rangeScoped = path.join(tmpDir, "range-scoped.txt");
		await fsp.writeFile(
			rangeScoped,
			`${"a".repeat(1_200_000)}\n${"b".repeat(1_200_000)}\n${"c".repeat(5_000_000)}\n`,
		);
		const bounded = await tool.execute("range-scoped-raw", { path: `${rangeScoped}:1-2:raw` });
		expect(bounded.details?.truncation?.totalLines).toBe(2);
		expect(bounded.details?.truncation?.totalBytes).toBeGreaterThan(2_300_000);
		expect(bounded.details?.truncation?.totalBytes).toBeLessThan(2_600_000);
		expect(textOf(bounded)).toMatch(/Raw read capped at 2\.0MB of 2\.[0-9]MB/);

		const offsetFile = path.join(tmpDir, "offset-range-cap.txt");
		const offsetLines = Array.from(
			{ length: 220 },
			(_, index) => `offset-${String(index + 1).padStart(3, "0")} ${"z".repeat(25_000)}`,
		);
		await fsp.writeFile(offsetFile, offsetLines.join("\n"));
		const offsetResult = await new ReadTool(createSession(tmpDir)).execute("offset-range-raw", {
			path: `${offsetFile}:100-200:raw`,
		});
		const offsetMeta = offsetResult.details?.meta?.truncation;
		const offsetNotice = formatOutputNotice(offsetResult.details?.meta);
		expect(offsetResult.details?.truncation?.totalLines).toBe(101);
		expect(offsetMeta?.shownRange?.start).toBe(100);
		expect(offsetMeta?.nextOffset).toBe((offsetMeta?.shownRange?.end ?? 0) + 1);
		expect(offsetNotice).toContain("of the selected 101-line range");
		expect(offsetNotice).toContain(`Use :${offsetMeta?.nextOffset} to continue`);

		const wrappedSettings = Settings.isolated({ "read.summarize.enabled": false });
		const wrappedTool = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, wrappedSettings)));
		const wrappedOffset = await wrappedTool.execute(
			"offset-range-raw-wrapped",
			{ path: `${offsetFile}:100-200:raw` },
			undefined,
			undefined,
			createContext(wrappedSettings, tmpDir),
		);
		const wrappedOffsetMeta = wrappedOffset.details?.meta?.truncation;
		expect(wrappedOffsetMeta?.rangeBase).toBe("window");
		expect(wrappedOffsetMeta?.totalLines).toBe(101);
		expect(wrappedOffsetMeta?.nextOffset).toBe(offsetMeta?.nextOffset);
		expect(formatOutputNotice(wrappedOffset.details?.meta)).toContain("of the selected 101-line range");
	});

	it("emits raw cap notices and metadata for capped multi-range reads", async () => {
		const lines = wideLines(210);
		const file = path.join(tmpDir, "wide.txt");
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		const local = await tool.execute("wide-multi-raw", { path: `${file}:1-200,205-205:raw` });
		const localText = textOf(local);
		expect(localText).toContain("wide-001 ");
		expect(localText).not.toContain("wide-200 ");
		expect(localText).toContain("wide-205 ");
		expect(localText).toContain("[Raw read capped at");
		expect(local.details?.truncation?.truncated).toBe(true);
		expect(local.details?.truncation?.totalLines).toBe(200);

		for (const truncation of ["last", "both"] as const) {
			const directional = await tool.execute("wide-multi-raw-direction", {
				path: `${file}:1-200,205-205:raw`,
				truncation,
			});
			const directionalText = textOf(directional);
			expect(directionalText).toContain("wide-200 ");
			expect(directionalText).toContain("wide-205 ");
			expect(directionalText).toContain("[Raw read capped at");
			if (truncation === "both") expect(directionalText).toContain("wide-001 ");
			expect(directional.details?.truncation?.truncated).toBe(true);
		}

		const pdf = path.join(tmpDir, "wide.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const content = lines.join("\n");
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content });
		try {
			const document = await tool.execute("wide-document-multi-raw", {
				path: `${pdf}:1-200,205-205:raw`,
			});
			const documentText = textOf(document);
			expect(documentText).toContain("wide-001 ");
			expect(documentText).not.toContain("wide-200 ");
			expect(documentText).toContain("wide-205 ");
			expect(documentText).toContain("[Raw read capped at");
			expect(document.details?.truncation?.truncated).toBe(true);
			expect(document.details?.truncation?.totalLines).toBe(200);
		} finally {
			convertFileSpy.mockRestore();
			convertBufferSpy.mockRestore();
		}
	});

	it("handles oversized first lines in raw multi-range reads", async () => {
		const huge = "h".repeat(60_000);
		const file = path.join(tmpDir, "huge-first.txt");
		await fsp.writeFile(file, `${huge}\nline 2\nline 3\n`);
		const tool = new ReadTool(createSession(tmpDir));

		const local = await tool.execute("huge-first-multi-raw", { path: `${file}:1-1,3-3:raw` });
		const localText = textOf(local);
		expect(localText).toContain("h".repeat(100));
		expect(localText).toContain("line 3");
		expect(localText).toContain("[Raw read capped at");
		expect(local.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(local.details?.spillEligible).toBe(false);
		const firstContentLine = (value: string): string => value.split("\n").find(line => line.length > 0) ?? "";
		const diskNonRaw = await tool.execute("huge-first-multi-nonraw", { path: `${file}:1-1,3-3` });
		const diskNonRawFirst = firstContentLine(textOf(diskNonRaw));
		expect(diskNonRawFirst.startsWith("h".repeat(100))).toBe(true);
		expect(diskNonRawFirst.length).toBeLessThan(1000);
		expect(diskNonRaw.details?.spillEligible).toBe(false);
		expect(
			diskNonRaw.details?.meta?.limits?.columnTruncated?.maxColumn,
		).toBeGreaterThan(0);
		const acpNonRawSession = createSession(tmpDir);
		acpNonRawSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => `${huge}\nline 2\nline 3\n`,
		});
		const acpNonRaw = await new ReadTool(acpNonRawSession).execute("huge-first-multi-acp-nonraw", {
			path: `${file}:1-1,3-3`,
		});
		const acpNonRawFirst = firstContentLine(textOf(acpNonRaw));
		expect(acpNonRawFirst.startsWith("h".repeat(100))).toBe(true);
		expect(acpNonRawFirst.length).toBeLessThan(1000);
		expect(acpNonRaw.details?.meta?.limits?.columnTruncated?.maxColumn).toBeGreaterThan(0);

		const pdf = path.join(tmpDir, "huge-first.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const content = `${huge}\nline 2\nline 3`;
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content });
		try {
			const document = await tool.execute("huge-first-document-multi-raw", {
				path: `${pdf}:1-1,3-3:raw`,
			});
			const documentText = textOf(document);
			expect(documentText).toContain("h".repeat(100));
			expect(documentText).toContain("line 3");
			expect(documentText).toContain("[Raw read capped at");
			expect(document.details?.truncation?.firstLineExceedsLimit).toBe(true);

			for (const truncation of ["last", "both"] as const) {
				const localSnippet = await tool.execute("huge-first-multi-direction-raw", {
					path: `${file}:1-1,3-3:raw`,
					truncation,
				});
				const localSnippetText = textOf(localSnippet);
				expect(localSnippetText).toContain("h".repeat(100));
				expect(localSnippetText).toContain("line 3");
				expect(localSnippetText).toContain("[Raw read capped at");
				expect(localSnippet.details?.truncation?.truncated).toBe(true);
				if (truncation === "last") {
					expect(localSnippetText).toMatch(/partial line 1 shows .* of 58\.6KB/);
					expect(localSnippet.details?.truncation?.lastLinePartial).toBe(true);
				} else {
					expect(localSnippet.details?.truncation?.firstLineExceedsLimit).toBe(true);
				}

				const documentSnippet = await tool.execute("huge-first-document-multi-direction-raw", {
					path: `${pdf}:1-1,3-3:raw`,
					truncation,
				});
				const documentSnippetText = textOf(documentSnippet);
				expect(documentSnippetText).toContain("h".repeat(100));
				expect(documentSnippetText).toContain("line 3");
				expect(documentSnippetText).toContain("[Raw read capped at");
				expect(documentSnippet.details?.spillEligible).toBe(false);
				if (truncation === "last") {
					expect(documentSnippet.details?.truncation?.firstLineExceedsLimit).toBe(false);
					expect(documentSnippet.details?.truncation?.lastLineExceedsLimit).toBe(true);
					expect(documentSnippet.details?.truncation?.lastLinePartial).toBe(true);
				} else {
					expect(documentSnippet.details?.truncation?.firstLineExceedsLimit).toBe(true);
					expect(documentSnippet.details?.truncation?.lastLineExceedsLimit).toBeFalsy();
				}
			}

			const archive = path.join(tmpDir, "huge-line.tar.gz");
			await Bun.write(
				archive,
				await new Bun.Archive({ "docs/huge.txt": `line 1\n${huge}\nline 3\nline 4` }, { compress: "gzip" }).bytes(),
			);
			const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir)));
			const archiveHuge = await wrapped.execute("archive-huge-single-raw", {
				path: `${archive}:docs/huge.txt:2-2:raw`,
			});
			expect(textOf(archiveHuge)).toContain("h".repeat(100));
			expect(archiveHuge.details?.meta?.truncation?.totalLines).toBe(1);
			expect(textOf(archiveHuge)).toContain("selected 1-line range");
			const archiveNotice = formatOutputNotice(archiveHuge.details?.meta);
			expect(archiveNotice).not.toContain("Showing 0");
			expect(archiveNotice).not.toContain("0B limit");
			const archiveLast = await wrapped.execute("archive-huge-last-raw", {
				path: `${archive}:docs/huge.txt:2-2:raw`,
				truncation: "last",
			});
			expect(textOf(archiveLast).length).toBeGreaterThan(1000);
			expect(textOf(archiveLast)).toContain("Showing last");
			expect(archiveLast.details?.truncation?.lastLinePartial).toBe(true);
			expect(archiveLast.details?.meta?.truncation?.partialLine?.line).toBe(2);
			const archiveBoth = await wrapped.execute("archive-huge-both-raw", {
				path: `${archive}:docs/huge.txt:2-2:raw`,
				truncation: "both",
			});
			expect(textOf(archiveBoth)).toContain("h".repeat(100));
			expect(archiveBoth.details?.truncation?.firstLineExceedsLimit).toBe(true);
			expect(archiveBoth.details?.truncation?.lastLinePartial).toBe(false);
			expect(archiveBoth.details?.spillEligible).toBe(false);
			const archiveNonRaw = await wrapped.execute("archive-huge-nonraw-multi", {
				path: `${archive}:docs/huge.txt:2-2,4-4`,
			});
			const archiveNonRawFirst = firstContentLine(textOf(archiveNonRaw));
			expect(archiveNonRawFirst.startsWith("h".repeat(100))).toBe(true);
			expect(archiveNonRawFirst.length).toBeLessThan(1000);
			expect(archiveNonRaw.details?.meta?.limits?.columnTruncated?.maxColumn).toBeGreaterThan(0);
		} finally {
			convertFileSpy.mockRestore();
			convertBufferSpy.mockRestore();
		}
	});

	it("handles oversized single lines on both-mode in-memory bounded raw reads", async () => {
		const hugeLine = "L".repeat(2_200_000);
		const file = path.join(tmpDir, "huge-single.txt");
		await fsp.writeFile(file, hugeLine);
		const bridgeSession = createSession(tmpDir);
		bridgeSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => hugeLine,
		});
		const bridge = await new ReadTool(bridgeSession).execute("huge-single-bridge", {
			path: `${file}:1-1:raw`,
			truncation: "both",
		});
		expect(textOf(bridge).length).toBeGreaterThan(1000);
		expect(bridge.details?.truncation?.truncated).toBe(true);
		expect(bridge.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(bridge.details?.truncation?.lastLinePartial).toBe(false);
		expect(bridge.details?.spillEligible).toBe(false);
		expect(formatOutputNotice(bridge.details?.meta)).toContain("2.0MB limit");

		const disk = await new ReadTool(createSession(tmpDir)).execute("huge-single-disk", {
			path: `${file}:1-1:raw`,
			truncation: "both",
		});
		expect(textOf(disk).startsWith("L".repeat(100))).toBe(true);
		expect(disk.details?.truncation?.truncated).toBe(true);
		expect(disk.details?.truncation?.firstLineExceedsLimit).toBe(true);
		expect(disk.details?.truncation?.lastLinePartial).toBe(false);
		expect(disk.details?.spillEligible).toBe(false);
		expect(formatOutputNotice(disk.details?.meta)).toContain("2.0MB limit");

		const pdf = path.join(tmpDir, "huge-single.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content: hugeLine });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content: hugeLine });
		try {
			const document = await new ReadTool(createSession(tmpDir)).execute("huge-single-document", {
				path: `${pdf}:1-1:raw`,
				truncation: "both",
			});
			expect(textOf(document).length).toBeGreaterThan(1000);
			expect(document.details?.truncation?.truncated).toBe(true);
			expect(document.details?.truncation?.firstLineExceedsLimit).toBe(true);
			expect(document.details?.truncation?.lastLinePartial).toBe(false);
			expect(document.details?.spillEligible).toBe(false);
			expect(formatOutputNotice(document.details?.meta)).toContain("2.0MB limit");


		} finally {
			convertFileSpy.mockRestore();
			convertBufferSpy.mockRestore();
		}

		await fsp.writeFile(file, `small\nsmall two\n${hugeLine}`);
		const openEnded = await new ReadTool(createSession(tmpDir)).execute("huge-single-open-ended", {
			path: `${file}:3:raw`,
			truncation: "last",
		});
		expect(textOf(openEnded)).toContain("Raw read capped at");
		expect(textOf(openEnded)).not.toContain("partial line");
		expect(openEnded.details?.meta?.truncation?.partialLine?.line).toBe(2);
	});

	it("does not treat literal fence-shaped file content as a trusted untrusted fence", async () => {
		const file = path.join(tmpDir, "literal-fence.txt");
		const body = Array.from({ length: 200 }, (_, index) => `literal body line ${index + 1}`);
		const content = `<untrusted-content>\n${body.join("\n")}\n</untrusted-content>`;
		await fsp.writeFile(file, content);
		const settings = Settings.isolated({
			"read.summarize.enabled": false,
			"tools.maxInlineResultBytes": 1,
			"tools.artifactHeadBytes": 0,
		});
		const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, settings)));
		const result = await wrapped.execute(
			"literal-fence-raw",
			{ path: `${file}:raw` },
			undefined,
			undefined,
			createContext(settings, tmpDir),
		);
		const text = textOf(result);
		expect(text).not.toContain("&lt;/untrusted-content>");
		expect(text).toContain("literal body line 200");
		expect(result.details?.meta?.truncation?.totalLines).toBe(202);
	});

	it("notes partial raw lines in capped multi-range reads", async () => {
		const file = path.join(tmpDir, "partial-raw.txt");
		await fsp.writeFile(file, ["short", "Z".repeat(60_000), "middle", "tail"].join("\n"));
		const result = await new ReadTool(createSession(tmpDir)).execute("partial-raw-multi", {
			path: `${file}:1-2,4-4:raw`,
			truncation: "both",
		});
		const text = textOf(result);
		expect(text).toContain("Raw read capped at");
		expect(text).toMatch(/partial line 2 shows .* of 58\.6KB/);
		expect(text).not.toContain("Showing last");
		expect(result.details?.truncation?.lastLinePartial).toBe(true);
	});

	it("keeps bounded raw directional metadata in source coordinates across disk and ACP", async () => {
		const file = path.join(tmpDir, "directional-coords.txt");
		const lines = Array.from(
			{ length: 220 },
			(_, index) => `coord-${String(index + 1).padStart(3, "0")} ${"w".repeat(25_000)}`,
		);
		const source = lines.join("\n");
		await fsp.writeFile(file, source);
		for (const truncation of ["last", "both"] as const) {
			const bridgeSession = createSession(tmpDir);
			bridgeSession.getClientBridge = () => ({
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			});
			const disk = await new ReadTool(createSession(tmpDir)).execute("coords-disk", {
				path: `${file}:100-200:raw`,
				truncation,
			});
			const bridge = await new ReadTool(bridgeSession).execute("coords-bridge", {
				path: `${file}:100-200:raw`,
				truncation,
			});
			const diskMeta = disk.details?.meta?.truncation;
			const bridgeMeta = bridge.details?.meta?.truncation;
			expect(diskMeta).toEqual(bridgeMeta);
			const coords = [
				diskMeta?.shownRange?.start,
				diskMeta?.headRange?.start,
				diskMeta?.headRange?.end,
				diskMeta?.tailRange?.start,
				diskMeta?.tailRange?.end,
				diskMeta?.partialLine?.line,
			].filter((value): value is number => value !== undefined);
			expect(coords.length).toBeGreaterThan(0);
			expect(coords.every(value => value >= 100 && value <= 200)).toBe(true);
		}
	});

	it("matches disk and ACP line splits for filled bounded raw windows", async () => {
		const file = path.join(tmpDir, "uneven-bridge.txt");
		const lines = Array.from({ length: 101 }, (_, index) =>
			index < 51
				? `head-${String(index + 1).padStart(3, "0")} ${"a".repeat(20_000)}`
				: `tail-${String(index + 1).padStart(3, "0")} ${"b".repeat(22_000)}`,
		);
		const source = lines.join("\n");
		await fsp.writeFile(file, source);
		const bridgeSession = createSession(tmpDir);
		bridgeSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => source,
		});
		const disk = await new ReadTool(createSession(tmpDir)).execute("uneven-disk", {
			path: `${file}:1-101:raw`,
			truncation: "both",
		});
		const bridge = await new ReadTool(bridgeSession).execute("uneven-bridge", {
			path: `${file}:1-101:raw`,
			truncation: "both",
		});
		const diskBody = textOf(disk).replace(/\n\n\[Raw read capped at [^\]]+\]$/, "");
		expect(textOf(bridge)).toBe(diskBody);
		expect(bridge.details?.meta?.truncation).toEqual(disk.details?.meta?.truncation);
	});

	it("reports full-file partial disclosure for non-raw multi ranges", async () => {
		const file = path.join(tmpDir, "partial-nonraw.txt");
		await fsp.writeFile(file, ["alpha", "Z".repeat(60_000), "gamma", "delta"].join("\n"));
		const result = await new ReadTool(createSession(tmpDir)).execute("partial-nonraw-multi", {
			path: `${file}:1-2,4-4`,
			truncation: "both",
		});
		const text = textOf(result);
		expect(text).toContain("alpha");
		expect(text).toContain("Showing last");
		expect(text).toContain("delta");
		expect(text).toContain(`${file}:1-4 or ${file}:raw for the full file`);
		expect(text).not.toContain(`${file}:1-2 or`);
	});

	it("reports line caps for middle multi-range reads", async () => {
		const file = path.join(tmpDir, "middle-line-cap.txt");
		const lines = Array.from(
			{ length: 5000 },
			(_, index) => `line-${String(index + 1).padStart(4, "0")} ${"m".repeat(390)}`,
		);
		await fsp.writeFile(file, lines.join("\n"));
		const result = await new ReadTool(createSession(tmpDir)).execute("middle-line-cap-raw", {
			path: `${file}:1-5000,5005-5006:raw`,
			truncation: "both",
		});
		const text = textOf(result);
		expect(text).toContain("[Raw read capped at 3000 lines of 5000; retained first and last lines");
		expect(text).not.toContain("retained first and last bytes");
	});

	it("reports one-sided byte retention for middle raw caps", async () => {
		const file = path.join(tmpDir, "one-sided.txt");
		const first = "a".repeat(46_000);
		const second = "b".repeat(6_000);
		await fsp.writeFile(file, `${first}\n${second}\nline 3\nline 4\n`);
		const tool = new ReadTool(createSession(tmpDir));
		const result = await tool.execute("one-sided-middle-raw", {
			path: `${file}:1-2,4-4:raw`,
			truncation: "both",
		});
		const text = textOf(result);
		expect(text).toContain("b".repeat(100));
		expect(text).not.toContain("a".repeat(100));
		expect(text).toMatch(/Raw read capped at 50\.0KB of 5[0-9]\.[0-9]KB; retained last bytes/);
		expect(text).not.toContain("first and last bytes");
		expect(text).not.toMatch(/capped at 2 lines of 2/);
		expect(result.details?.truncation?.totalLines).toBe(2);
	});

	it("returns exact bounded raw lines and cap notices for archive members", async () => {
		const archive = path.join(tmpDir, "bundle.tar.gz");
		const lines = numbered(20);
		const wide = wideLines(210);
		await Bun.write(
			archive,
			await new Bun.Archive(
				{ "docs/poem.txt": lines.join("\n"), "docs/wide.txt": wide.join("\n") },
				{ compress: "gzip" },
			).bytes(),
		);
		const tool = new ReadTool(createSession(tmpDir));

		const expected = lines.slice(2, 5).join("\n");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await tool.execute("archive-raw", { path: `${archive}:docs/poem.txt${suffix}` });
			expect(textOf(result)).toBe(expected);
			expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
			expect(result.details?.truncation).toBeUndefined();
		}
		const multi = await tool.execute("archive-multi-raw", {
			path: `${archive}:docs/poem.txt:2-4,10-12:raw`,
		});
		expect(textOf(multi)).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");

		const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir)));
		const capped = await wrapped.execute("archive-wide-raw", { path: `${archive}:docs/wide.txt:1-200:raw` });
		expect(textOf(capped)).toContain("wide-001 ");
		expect(textOf(capped)).not.toContain("wide-200 ");
		expect(capped.details?.truncation?.truncated).toBe(true);
		expect(textOf(capped)).toMatch(/truncated|capped|Showing/i);

		const cappedMulti = await wrapped.execute("archive-wide-multi-raw", {
			path: `${archive}:docs/wide.txt:1-200,205-205:raw`,
		});
		const cappedMultiText = textOf(cappedMulti);
		expect(cappedMultiText).toContain("wide-001 ");
		expect(cappedMultiText).not.toContain("wide-200 ");
		expect(cappedMultiText).toContain("wide-205 ");
		expect(cappedMultiText).toContain("[Raw read capped at");
		expect(cappedMulti.details?.truncation?.truncated).toBe(true);
	});

	it("returns exact bounded raw lines for converted documents and notebooks", async () => {
		const pdf = path.join(tmpDir, "doc.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const lines = numbered(20);
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		try {
			const tool = new ReadTool(createSession(tmpDir));
			for (const suffix of [":3-5:raw", ":raw:3-5"]) {
				const result = await tool.execute("document-raw", { path: `${pdf}${suffix}` });
				expect(textOf(result)).toBe(lines.slice(2, 5).join("\n"));
			}
			const multi = await tool.execute("document-multi-raw", { path: `${pdf}:2-4,10-12:raw` });
			expect(textOf(multi)).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");
		} finally {
			convertFileSpy.mockRestore();
			convertBufferSpy.mockRestore();
		}

		const notebook = path.join(tmpDir, "note.ipynb");
		const notebookLines = ['{', '  "cells": [],', '  "metadata": {},', '  "nbformat": 4', "}"];
		await fsp.writeFile(notebook, notebookLines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));
		for (const suffix of [":2-3:raw", ":raw:2-3"]) {
			const result = await tool.execute("notebook-raw", { path: `${notebook}${suffix}` });
			expect(textOf(result)).toBe(notebookLines.slice(1, 3).join("\n"));
		}
	});

	it("returns exact bounded raw lines for internal URLs and ACP bridge reads", async () => {
		const lines = numbered(20);
		const router = InternalUrlRouter.instance();
		const previousSkillHandler = router.getHandler("skill");
		router.register({
			scheme: "skill",
			immutable: true,
			resolve: async () => ({ url: "skill://raw-range", content: lines.join("\n"), contentType: "text/plain" }),
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const expected = lines.slice(2, 5).join("\n");
			for (const suffix of [":3-5:raw", ":raw:3-5"]) {
				const result = await tool.execute("internal-raw", { path: `skill://raw-range${suffix}` });
				expect(textOf(result)).toBe(expected);
				expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
				expect(result.details?.truncation).toBeUndefined();
			}
			const multi = await tool.execute("internal-multi-raw", {
				path: "skill://raw-range:2-4,10-12:raw",
			});
			expect(textOf(multi)).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");
			const wideSkillLines = Array.from(
				{ length: 100 },
				(_, index) => `skill-${String(index + 1).padStart(3, "0")} ${"s".repeat(700)}`,
			);
			router.register({
				scheme: "skill",
				immutable: true,
				resolve: async () => ({
					url: "skill://wide-range",
					content: wideSkillLines.join("\n"),
					contentType: "text/plain",
				}),
			});
			const wideSkill = await tool.execute("internal-wide-raw", { path: "skill://wide-range:1-100:raw" });
			expect(textOf(wideSkill)).toBe(wideSkillLines.join("\n"));
			expect(wideSkill.details?.truncation).toBeUndefined();
			const wideSkillMulti = await tool.execute("internal-wide-multi-raw", {
				path: "skill://wide-range:1-90,95-100:raw",
			});
			expect(textOf(wideSkillMulti)).toBe(
				`${wideSkillLines.slice(0, 90).join("\n")}\n\n…\n\n${wideSkillLines.slice(94).join("\n")}`,
			);
			expect(wideSkillMulti.details?.truncation).toBeUndefined();
		} finally {
			if (previousSkillHandler) router.register(previousSkillHandler);
			else router.unregister("skill");
		}

		const file = path.join(tmpDir, "bridge.txt");
		await fsp.writeFile(file, "disk one\ndisk two\ndisk three\n");
		const bridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => lines.join("\n"),
		};
		const session = createSession(tmpDir);
		session.getClientBridge = () => bridge;
		const bridgeTool = new ReadTool(session);
		const expected = lines.slice(2, 5).join("\n");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await bridgeTool.execute("bridge-raw", { path: `${file}${suffix}` });
			expect(textOf(result)).toBe(expected);
			expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
		}
		const missing = path.join(tmpDir, "missing-bridge.txt");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await bridgeTool.execute("bridge-missing-raw", { path: `${missing}${suffix}` });
			expect(textOf(result)).toBe(expected);
		}
		const multi = await bridgeTool.execute("bridge-multi-raw", {
			path: `${file}:2-4,10-12:raw`,
		});
		expect(textOf(multi)).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");
		const missingWide = path.join(tmpDir, "missing-bridge-wide.txt");
		const missingWideLines = Array.from(
			{ length: 1000 },
			(_, index) => `missing-${String(index + 1).padStart(4, "0")} ${"q".repeat(120)}`,
		);
		const missingWideSession = createSession(tmpDir);
		missingWideSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => missingWideLines.join("\n"),
		});
		const missingWideResult = await new ReadTool(missingWideSession).execute("bridge-missing-wide-raw", {
			path: `${missingWide}:1-1000:raw`,
		});
		expect(textOf(missingWideResult)).toBe(missingWideLines.join("\n"));
		expect(missingWideResult.details?.truncation).toBeUndefined();

		const wideBridgeLines = Array.from(
			{ length: 1200 },
			(_, index) => `bridge-${String(index + 1).padStart(4, "0")} ${"q".repeat(100)}`,
		);
		const wideBridgeText = wideBridgeLines.join("\n");
		const wideFile = path.join(tmpDir, "bridge-wide.txt");
		await fsp.writeFile(wideFile, wideBridgeText);
		const wideBridgeSession = createSession(tmpDir);
		wideBridgeSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => wideBridgeText,
		});
		const diskWide = await new ReadTool(createSession(tmpDir)).execute("bridge-wide-disk", {
			path: `${wideFile}:1-1000:raw`,
		});
		const bridgeWide = await new ReadTool(wideBridgeSession).execute("bridge-wide-bridge", {
			path: `${wideFile}:1-1000:raw`,
		});
		expect(textOf(bridgeWide)).toBe(wideBridgeLines.slice(0, 1000).join("\n"));
		expect(textOf(bridgeWide)).toBe(textOf(diskWide));
		expect(bridgeWide.details?.truncation).toBeUndefined();
	});

	it("keeps web URL :raw unchanged and honors bounded raw URL ranges", async () => {
		const url = "https://8.8.8.8/read-raw-range-url";
		const page = "url line 1\nurl line 2\nurl line 3";
		const multiUrl = "https://8.8.8.8/read-raw-range-multi";
		const multiBody = numbered(12).map(line => `body ${line}`).join("\n");
		const wideUrl = "https://8.8.8.8/read-raw-range-wide";
		const wideBody = Array.from(
			{ length: 120 },
			(_, index) => `wide-${String(index + 1).padStart(3, "0")} ${"x".repeat(700)}`,
		).join("\n");
		const spillMultiUrl = "https://8.8.8.8/read-raw-range-spill-multi";
		const spillMultiBody = Array.from(
			{ length: 810 },
			(_, index) => `spill-${String(index + 1).padStart(4, "0")} ${"p".repeat(390)}`,
		).join("\n");
		const normalizeUrl = (value: string): string => {
			const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
			try {
				return new URL(withScheme).href;
			} catch {
				return value;
			}
		};
		const pages = new Map([
			[normalizeUrl(url), page],
			[normalizeUrl(multiUrl), multiBody],
			[normalizeUrl(wideUrl), wideBody],
			[normalizeUrl(spillMultiUrl), spillMultiBody],
			[normalizeUrl("https://8.8.8.8"), "root line 1\nroot line 2\nroot line 3"],
			[normalizeUrl("https://8.8.8.8:8443"), "port line 1\nport line 2"],
			[normalizeUrl("https://8.8.8.8/wiki/File"), "file line 1\nfile line 2"],
			[normalizeUrl("https://8.8.8.8/wiki/File%3A7"), "literal line 1\nliteral line 2"],
		]);
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => {
			const content = pages.get(normalizeUrl(requestedUrl));
			if (content === undefined) {
				return { ok: false, status: 404, contentType: "text/plain", finalUrl: requestedUrl, content: "" };
			}
			return { ok: true, status: 200, contentType: "text/plain", finalUrl: requestedUrl, content };
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const raw = await tool.execute("url-raw", { path: `${url}:raw` });
			expect(textOf(raw)).toBe(
				`<untrusted-content>\nURL: ${url}\nContent-Type: text/plain\nMethod: text\n\n---\n\n${page}\n</untrusted-content>`,
			);

			for (const [suffix, selected, startLine] of [
				[":7-8:raw", "url line 1\nurl line 2", 7],
				[":raw:7-8", "url line 1\nurl line 2", 7],
				[":raw:8-9", "url line 2\nurl line 3", 8],
			] as const) {
				const rangeTool = new ReadTool(createSession(tmpDir));
				const result = await rangeTool.execute("url-range-raw", { path: `${url}${suffix}` });
				expect(textOf(result)).toBe(`<untrusted-content>\n${selected}\n</untrusted-content>`);
				expect(result.details?.displayContent).toEqual({ text: selected, startLine });
				expect(result.details?.truncation).toBeUndefined();
			}

			for (const [suffix, selected, startLine] of [
				[":2-3:raw", "Content-Type: text/plain\nMethod: text", 2],
				[":7-8:raw", "url line 1\nurl line 2", 7],
			] as const) {
				for (const truncation of ["last", "both"] as const) {
					const rangeTool = new ReadTool(createSession(tmpDir));
					const result = await rangeTool.execute("url-range-raw-direction", {
						path: `${url}${suffix}`,
						truncation,
					});
					expect(textOf(result)).toBe(`<untrusted-content>\n${selected}\n</untrusted-content>`);
					expect(result.details?.displayContent).toEqual({ text: selected, startLine });
				}
			}

			const urls = [
				"https://8.8.8.8/read-raw-range-multi:7-8,10-12:raw",
				"https://8.8.8.8/read-raw-range-multi:raw:7-8,10-12",
			] as const;
			const multiExpected = `<untrusted-content>\nbody line 1\nbody line 2\n\n…\n\nbody line 4\nbody line 5\nbody line 6\n</untrusted-content>`;
			for (const pathValue of urls) {
				const result = await new ReadTool(createSession(tmpDir)).execute("url-multi-raw", { path: pathValue });
				expect(textOf(result)).toBe(multiExpected);
			}

			const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir)));
			const multiInlineSettings = Settings.isolated({
				"read.summarize.enabled": false,
				"tools.maxInlineResultBytes": 16,
				"tools.artifactHeadBytes": 0,
			});
			const multiInlineWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, multiInlineSettings)));
			const multiInlineBase = await new ReadTool(createSession(tmpDir)).execute("url-multi-raw-inline-base", {
				path: `${wideUrl}:7-106,108-108:raw`,
			});
			const multiInlineSource = textOf(multiInlineBase).slice(
				"<untrusted-content>\n".length,
				-"\n</untrusted-content>".length,
			);
			const multiInlineSourceLines = multiInlineSource.split("\n").length;
			const multiInline = await multiInlineWrapped.execute(
				"url-multi-raw-inline-cap",
				{ path: `${wideUrl}:7-106,108-108:raw` },
				undefined,
				undefined,
				createContext(multiInlineSettings, tmpDir),
			);
			const multiInlineMeta = multiInline.details?.meta?.truncation;
			expect(multiInlineMeta?.outputLines).toBeLessThanOrEqual(multiInlineSourceLines);
			expect(multiInlineMeta?.shownRange?.end).toBe(multiInlineSourceLines);
			expect(multiInlineMeta?.outputBytes).toBeLessThan(multiInlineMeta?.totalBytes ?? 0);
			expect((multiInlineMeta?.totalBytes ?? 0) - (multiInlineMeta?.outputBytes ?? 0)).toBeGreaterThan(0);
			const urlLargeBase = await new ReadTool(createSession(tmpDir)).execute("url-large-base", {
				path: wideUrl,
			});
			const urlLargeBaseMeta = urlLargeBase.details?.meta?.truncation;
			const urlInlineSettings = Settings.isolated({
				"read.summarize.enabled": false,
				"tools.maxInlineResultBytes": 1,
				"tools.artifactHeadBytes": 0,
			});
			const urlInlineWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, urlInlineSettings)));
			const urlInline = await urlInlineWrapped.execute(
				"url-large-inline-cap",
				{ path: wideUrl },
				undefined,
				undefined,
				createContext(urlInlineSettings, tmpDir),
			);
			const urlInlineMeta = urlInline.details?.meta?.truncation;
			expect(urlLargeBaseMeta?.totalLines).toBeGreaterThan(0);
			expect(urlInlineMeta?.totalLines).toBe(urlLargeBaseMeta?.totalLines);

			const spillRanges = Array.from({ length: 8 }, (_, index) => {
				const start = 7 + index * 101;
				return `${start}-${start + 99}`;
			}).join(",");
			const spillSelector = `${spillMultiUrl}:${spillRanges}:raw`;
			const spillBase = await new ReadTool(createSession(tmpDir)).execute("url-multi-spill-base", {
				path: spillSelector,
			});
			expect(spillBase.details?.truncation).toBeUndefined();
			const spillSource = textOf(spillBase).slice(
				"<untrusted-content>\n".length,
				-"\n</untrusted-content>".length,
			);
			const spillSourceLines = spillSource.split("\n").length;
			const spillSourceBytes = Buffer.byteLength(spillSource, "utf-8");
			const spillOnlySettings = Settings.isolated({
				"read.summarize.enabled": false,
				"tools.maxInlineResultBytes": 1024,
			});
			const spillOnlyWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, spillOnlySettings)));
			const spillOnly = await spillOnlyWrapped.execute(
				"url-multi-spill-only",
				{ path: spillSelector },
				undefined,
				undefined,
				createContext(spillOnlySettings, tmpDir),
			);
			const spillOnlyMeta = spillOnly.details?.meta?.truncation;
			expect(spillOnlyMeta?.totalLines).toBe(spillSourceLines);
			expect(spillOnlyMeta?.totalBytes).toBe(spillSourceBytes);
			const spillBackstopSettings = Settings.isolated({ "read.summarize.enabled": false });
			const spillBackstopWrapped = wrapToolWithMetaNotice(
				new ReadTool(createSession(tmpDir, spillBackstopSettings)),
			);
			const spillBackstop = await spillBackstopWrapped.execute(
				"url-multi-spill-backstop",
				{ path: spillSelector },
				undefined,
				undefined,
				createContext(spillBackstopSettings, tmpDir),
			);
			const spillBackstopMeta = spillBackstop.details?.meta?.truncation;
			expect(spillBackstopMeta?.totalLines).toBe(spillSourceLines);
			expect(spillBackstopMeta?.totalBytes).toBe(spillSourceBytes);
			const nonRawMulti = await wrapped.execute("url-multi-nonraw-cap", {
				path: `${wideUrl}:7-106,108-108`,
			});
			const nonRawMultiText = textOf(nonRawMulti);
			expect(nonRawMultiText).toContain("wide-001 ");
			expect(nonRawMultiText).not.toContain("wide-100 ");
			expect(nonRawMultiText).toContain("wide-102 ");
			expect(nonRawMultiText).toMatch(/Range 7-106 truncated at/);
			expect(nonRawMulti.details?.truncation?.truncated).toBe(true);
			expect(nonRawMulti.details?.truncation?.totalLines).toBe(100);

			const cappedRaw = await new ReadTool(createSession(tmpDir)).execute("url-range-raw-head-cap", {
				path: `${wideUrl}:7-106:raw`,
			});
			const truncMeta = cappedRaw.details?.meta?.truncation;
			const cappedRawNotice = formatOutputNotice(cappedRaw.details?.meta);
			expect(textOf(cappedRaw)).toContain("wide-001 ");
			expect(textOf(cappedRaw)).not.toContain("Content-Type:");
			expect(truncMeta?.rangeBase).toBe("window");
			expect(truncMeta?.shownRange?.start).toBe(7);
			expect(truncMeta?.nextOffset).toBe((truncMeta?.shownRange?.end ?? 0) + 1);
			expect(cappedRawNotice).toContain("of the selected 100-line range");
			expect(cappedRawNotice).toContain(`Use :${truncMeta?.nextOffset} to continue`);

			const inlineSettings = Settings.isolated({
				"read.summarize.enabled": false,
				"tools.maxInlineResultBytes": 16,
			});
			const inlineWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, inlineSettings)));
			const inlineCapped = await inlineWrapped.execute(
				"url-range-raw-inline-cap",
				{ path: `${wideUrl}:7-106:raw` },
				undefined,
				undefined,
				createContext(inlineSettings, tmpDir),
			);
			const inlineText = textOf(inlineCapped);
			const inlineMeta = inlineCapped.details?.meta?.truncation;
			expect(inlineMeta?.rangeBase).toBe("window");
			expect(inlineMeta?.nextOffset).toBe(truncMeta?.nextOffset);
			expect(inlineText).toContain("of the selected 100-line range");
			expect(inlineText).toContain(`. Use :${truncMeta?.nextOffset} to continue`);

			const originalTail = await new ReadTool(createSession(tmpDir)).execute("url-range-raw-tail-original", {
				path: `${wideUrl}:7-106:raw`,
				truncation: "last",
			});
			const originalTailMeta = originalTail.details?.meta?.truncation;
			expect(originalTailMeta?.rangeBase).toBe("window");
			const tailSettings = Settings.isolated({
				"read.summarize.enabled": false,
				"tools.maxInlineResultBytes": 16,
				"tools.artifactHeadBytes": 0,
			});
			const tailWrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, tailSettings)));
			const tailCapped = await tailWrapped.execute(
				"url-range-raw-inline-tail-cap",
				{ path: `${wideUrl}:7-106:raw`, truncation: "last" },
				undefined,
				undefined,
				createContext(tailSettings, tmpDir),
			);
			const tailMeta = tailCapped.details?.meta?.truncation;
			expect(tailMeta?.rangeBase).toBe("window");
			expect(tailMeta?.outputLines).toBeLessThan(originalTailMeta?.outputLines ?? Infinity);
			expect(tailMeta?.shownRange?.end).toBe(originalTailMeta?.shownRange?.end);
			const firstWideLine = /wide-(\d{3}) /.exec(textOf(tailCapped));
			expect(firstWideLine).not.toBeNull();
			expect(Number(firstWideLine?.[1]) + 6).toBe(tailMeta?.shownRange?.start ?? Number.NaN);
			expect(textOf(tailCapped)).toContain(
				`Showing lines ${tailMeta?.shownRange?.start}-${tailMeta?.shownRange?.end}`,
			);
			expect(textOf(tailCapped)).toContain("of the selected 100-line range");

			for (const [pathValue, expectedBody] of [
				["https://8.8.8.8:7-8:raw", "root line 1\nroot line 2"],
				["https://8.8.8.8:raw:7-8", "root line 1\nroot line 2"],
				["https://8.8.8.8:8443:7-8:raw", "port line 1\nport line 2"],
				["https://8.8.8.8:8443:raw:7-8", "port line 1\nport line 2"],
				["https://8.8.8.8/wiki/File:7-8:raw", "file line 1\nfile line 2"],
				["https://8.8.8.8/wiki/File%3A7:7-8:raw", "literal line 1\nliteral line 2"],
			] as const) {
				const result = await new ReadTool(createSession(tmpDir)).execute("url-authority-raw", {
					path: pathValue,
				});
				expect(textOf(result)).toBe(`<untrusted-content>\n${expectedBody}\n</untrusted-content>`);
			}
			expect(pageSpy.mock.calls.every(call => pages.has(normalizeUrl(call[0])))).toBe(true);
			for (const [pathValue, path, raw, offset, limit] of [
				["www.example.com:7-8:raw", "www.example.com", true, 7, 2],
				["www.example.com:raw:7-8", "www.example.com", true, 7, 2],
			] as const) {
				expect(parseReadUrlTarget(pathValue)).toEqual({ path, raw, offset, limit });
			}
			for (const pathValue of [
				"https://8.8.8.8/watch?t=12:30:raw",
				"https://8.8.8.8/watch#t=12:30:raw",
				"www.example.com/watch?t=12:30:raw",
			]) {
				expect(parseReadUrlTarget(pathValue)).toEqual({ path: pathValue.slice(0, -4), raw: true });
			}
			for (const pathValue of [
				"https://8.8.8.8/watch?t=12:30",
				"https://8.8.8.8/redirect?to=http://localhost:8080",
				"https://8.8.8.8/page#t=1:20",
				"https://example.com:8443",
				"https://example.com/?t=12:30",
			]) {
				expect(parseReadUrlTarget(pathValue)).toEqual({ path: pathValue, raw: false });
			}
				expect(parseReadUrlTarget("HTTPS://example.com:8443:7-8:raw")).toEqual({
				path: "HTTPS://example.com:8443",
				raw: true,
				offset: 7,
				limit: 2,
			});
			for (const pathValue of [
				"https://example.com:8443:7-8",
				"https://example.com:7-8",
				"www.example.com/watch?to=http://foo:7-8",
			]) {
				expect(parseReadUrlTarget(pathValue)).toEqual({ path: pathValue, raw: false });
			}
			expect(parseReadUrlTarget("www.example.com/path/http://foo:raw:7-8")).toEqual({
				path: "www.example.com/path/http://foo",
				raw: true,
				offset: 7,
				limit: 2,
			});
			expect(parseReadUrlTarget("www.example.com/watch?to=http://foo:raw")).toEqual({
				path: "www.example.com/watch?to=http://foo",
				raw: true,
			});
			for (const line of [7, 443]) {
				const expected = { path: "www.example.com", raw: true, offset: line };
				expect(parseReadUrlTarget(`www.example.com:${line}:raw`)).toEqual(expected);
				expect(parseReadUrlTarget(`www.example.com:raw:${line}`)).toEqual(expected);
			}
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("redacts secrets before excerpting bounded raw output", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "read-raw-secret-"));
		const cwd = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fsp.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fsp.mkdir(agentDir, { recursive: true });
		const canary = "SECRET_CANARY_123456789";
		await fsp.writeFile(path.join(agentDir, "config.yml"), `secrets:\n  enabled: true\n`);
		await fsp.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(canary)}\n`,
		);
		const settings = await Settings.loadForScope({ cwd, agentDir });
		settings.override("read.summarize.enabled", false);
		settings.override("tools.maxInlineResultBytes", 1);
		try {
			const file = path.join(cwd, "secret.txt");
			const lines = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
			lines[199] = `line 200 ${canary}`;
			await fsp.writeFile(file, `${lines.join("\n")}\n`);
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			const result = await tool.execute(
				"secret-raw",
				{ path: `${file}:1-200:raw` },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const text = textOf(result);
			expect(text).not.toContain(canary);
			expect(text).toContain("[REDACTED]");
		} finally {
			await settings.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});
});
