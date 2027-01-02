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
import { formatTruncationMetaNotice, wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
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

function notebookText(lines: readonly string[]): string {
	const sourceLines = lines
		.map(
			(line, index) =>
				`        ${JSON.stringify(index < lines.length - 1 ? `${line}\n` : line)}${index < lines.length - 1 ? "," : ""}`,
		)
		.join("\n");
	return `{
  "cells": [
    {
      "cell_type": "code",
      "source": [
${sourceLines}
      ]
    }
  ],
  "metadata": {},
  "nbformat": 4,
  "nbformat_minor": 5
}`;
}

function assertValidUtf8(text: string): void {
	expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
	expect(text).not.toContain("\uFFFD");
}

function independentHeadPreview(text: string, maxBytes: number): { text: string; bytes: number } {
	const buffer = Buffer.from(text, "utf8");
	if (maxBytes >= buffer.length) return { text, bytes: buffer.length };
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
	const slice = buffer.subarray(0, end);
	return { text: slice.toString("utf8"), bytes: slice.length };
}

function independentTailPreview(text: string, maxBytes: number): { text: string; bytes: number } {
	const buffer = Buffer.from(text, "utf8");
	if (maxBytes >= buffer.length) return { text, bytes: buffer.length };
	let start = buffer.length - maxBytes;
	while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
	const slice = buffer.subarray(start);
	return { text: slice.toString("utf8"), bytes: slice.length };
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

	it("keeps plain :raw and open-ended :A-:raw behavior unchanged", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		expect(textOf(await tool.execute("plain-raw", { path: `${file}:raw` }))).toBe(lines.join("\n"));
		expect(textOf(await tool.execute("open-ended-raw", { path: `${file}:5-:raw` }))).toBe(lines.slice(3).join("\n"));
	});

	it("returns exact bounded raw lines and multi-range formatting across local, ACP, and archive reads", async () => {
		const lines = numbered(20);
		const file = path.join(tmpDir, "numbered.txt");
		await fsp.writeFile(file, lines.join("\n"));
		const bridgeFile = path.join(tmpDir, "bridge.txt");
		await fsp.writeFile(bridgeFile, "disk only\n");
		const archive = path.join(tmpDir, "bundle.tar.gz");
		await Bun.write(
			archive,
			await new Bun.Archive({ "docs/poem.txt": lines.join("\n") }, { compress: "gzip" }).bytes(),
		);
		const bridgeSession = createSession(tmpDir);
		bridgeSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => lines.join("\n"),
		});
		const multiExpected = "line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12";
		const expected = lines.slice(2, 5).join("\n");
		const routes = [
			{
				name: "local",
				path: file,
				session: createSession(tmpDir),
				suffixes: [":3-5:raw", ":raw:3-5", ":3+3:raw"],
				assertDisplay: true,
			},
			{
				name: "acp",
				path: bridgeFile,
				session: bridgeSession,
				suffixes: [":3-5:raw", ":raw:3-5"],
				assertDisplay: true,
			},
			{
				name: "archive",
				path: `${archive}:docs/poem.txt`,
				session: createSession(tmpDir),
				suffixes: [":3-5:raw", ":raw:3-5"],
				assertDisplay: false,
			},
		] as const;

		for (const route of routes) {
			const tool = new ReadTool(route.session);
			for (const suffix of route.suffixes) {
				for (const truncation of ["head", "last", "both"] as const) {
					const result = await tool.execute(`${route.name}-range-raw`, {
						path: `${route.path}${suffix}`,
						truncation,
					});
					expect(textOf(result)).toBe(expected);
					if (route.assertDisplay) {
						expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
					}
					expect(result.details?.truncation).toBeUndefined();
				}
			}
			expect(textOf(await tool.execute(`${route.name}-multi-raw`, { path: `${route.path}:2-4,10-12:raw` }))).toBe(
				multiExpected,
			);
		}
	});

	it("keeps in-memory bounded raw head metadata aligned with full source totals", async () => {
		const archive = path.join(tmpDir, "oversized.tar.gz");
		const lines = ["line 1", "line 2", "A".repeat(100_000), "line 4", "line 5", "line 6"];
		const content = lines.join("\n");
		const contentBytes = Buffer.byteLength(content);
		await Bun.write(archive, await new Bun.Archive({ "docs/poem.txt": content }, { compress: "gzip" }).bytes());
		const tool = new ReadTool(createSession(tmpDir));

		const onOversized = await tool.execute("archive-cap-oversized", {
			path: `${archive}:docs/poem.txt:3-5:raw`,
			truncation: "head",
		});
		expect(textOf(onOversized)).toBe("A".repeat(51_200));
		expect(onOversized.details?.meta?.truncation).toMatchObject({
			direction: "head",
			truncatedBy: "bytes",
			totalLines: 6,
			totalBytes: contentBytes,
			outputLines: 1,
			outputBytes: 51_200,
			maxBytes: 51_200,
			shownRange: { start: 3, end: 3 },
			nextOffset: 4,
		});

		const beforeOversized = await tool.execute("archive-cap-before", {
			path: `${archive}:docs/poem.txt:2-5:raw`,
			truncation: "head",
		});
		expect(textOf(beforeOversized)).toBe("line 2");
		expect(beforeOversized.details?.meta?.truncation).toMatchObject({
			direction: "head",
			totalLines: 6,
			totalBytes: contentBytes,
			outputLines: 1,
			outputBytes: 6,
			maxBytes: 51_200,
			shownRange: { start: 2, end: 2 },
			nextOffset: 3,
		});
		expect(beforeOversized.details?.truncation).toMatchObject({
			totalLines: 6,
			totalBytes: contentBytes,
			outputLines: 1,
			outputBytes: 6,
		});

		const settings = Settings.isolated({ "read.summarize.enabled": false });
		try {
			const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, settings)));
			const wrappedResult = await wrapped.execute(
				"archive-head-cap-notice",
				{ path: `${archive}:docs/poem.txt:2-5:raw`, truncation: "head" },
				undefined,
				undefined,
				createContext(settings, tmpDir),
			);
			const wrappedText = textOf(wrappedResult);
			expect(wrappedText).toContain("line 2");
			expect(wrappedText).toContain("Showing lines 2-2 of 6 (50.0KB limit)");
			expect(wrappedText).not.toContain("6B limit");
		} finally {
			await settings.close();
		}

		const router = InternalUrlRouter.instance();
		const resolveSpy = vi.spyOn(router, "resolve").mockResolvedValue({
			url: "artifact://3",
			sourcePath: path.join(tmpDir, "artifacts", "3.bash.log"),
			content,
			contentType: "text/plain",
		});
		try {
			const internalResult = await tool.execute("internal-cap-oversized", {
				path: "artifact://3:3-5:raw",
				truncation: "head",
			});
			expect(textOf(internalResult)).toBe("A".repeat(51_200));
			expect(internalResult.details?.meta?.truncation).toMatchObject({
				direction: "head",
				totalLines: 6,
				totalBytes: contentBytes,
				outputLines: 1,
				outputBytes: 51_200,
				maxBytes: 51_200,
				shownRange: { start: 3, end: 3 },
				nextOffset: 4,
			});
		} finally {
			resolveSpy.mockRestore();
		}
	});

	it("keeps bounded raw head cap notices coherent for late ranges", async () => {
		const lines = Array.from({ length: 20 }, (_, index) =>
			index === 9 ? "A".repeat(3 * 1024 * 1024) : `line ${index + 1}`,
		);
		const content = lines.join("\n");
		const contentBytes = Buffer.byteLength(content);
		const file = path.join(tmpDir, "late-range.txt");
		await fsp.writeFile(file, content);
		const fileBytes = (await fsp.stat(file)).size;
		const archive = path.join(tmpDir, "late-range.tar.gz");
		await Bun.write(archive, await new Bun.Archive({ "docs/x.txt": content }, { compress: "gzip" }).bytes());
		const tool = new ReadTool(createSession(tmpDir));

		const local = await tool.execute("late-local", { path: `${file}:10-12:raw`, truncation: "head" });
		expect(textOf(local)).toContain("Raw read capped at 2.0MB of 3.0MB");
		const localMeta = local.details?.meta?.truncation;
		expect(localMeta).toMatchObject({
			direction: "head",
			totalLines: 20,
			totalBytes: fileBytes,
			outputLines: 1,
			outputBytes: 2 * 1024 * 1024,
			maxBytes: 2 * 1024 * 1024,
			shownRange: { start: 10, end: 10 },
			nextOffset: 11,
		});
		expect(formatTruncationMetaNotice(localMeta!)).toBe(
			"Showing lines 10-10 of 20 (2.0MB limit). Use :11 to continue",
		);

		const archiveResult = await tool.execute("late-archive", {
			path: `${archive}:docs/x.txt:10-12:raw`,
			truncation: "head",
		});
		const archiveMeta = archiveResult.details?.meta?.truncation;
		expect(archiveMeta).toMatchObject({
			direction: "head",
			totalLines: 20,
			totalBytes: contentBytes,
			outputLines: 1,
			outputBytes: 51_200,
			maxBytes: 51_200,
			shownRange: { start: 10, end: 10 },
			nextOffset: 11,
		});
		expect(formatTruncationMetaNotice(archiveMeta!)).toBe(
			"Showing lines 10-10 of 20 (50.0KB limit). Use :11 to continue",
		);

		const settings = Settings.isolated({
			"read.summarize.enabled": false,
			"tools.artifactSpillThreshold": 4096,
			"tools.maxInlineResultBytes": 4096,
		});
		try {
			const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, settings)));
			const wrappedResult = await wrapped.execute(
				"late-local-wrapped",
				{ path: `${file}:10-12:raw`, truncation: "head" },
				undefined,
				undefined,
				createContext(settings, tmpDir),
			);
			const wrappedText = textOf(wrappedResult);
			expect(wrappedText).toContain("Showing lines 10-10 of 20 (2.0MB limit). Use :11 to continue");
			expect(wrappedText).not.toContain("10-10 of 3");

			const wrappedArchive = await wrapped.execute(
				"late-archive-wrapped",
				{ path: `${archive}:docs/x.txt:10-12:raw`, truncation: "head" },
				undefined,
				undefined,
				createContext(settings, tmpDir),
			);
			expect(textOf(wrappedArchive)).toContain("Showing lines 10-10 of 20 (50.0KB limit). Use :11 to continue");
		} finally {
			await settings.close();
		}

		const router = InternalUrlRouter.instance();
		const resolveSpy = vi.spyOn(router, "resolve").mockResolvedValue({
			url: "artifact://4",
			sourcePath: path.join(tmpDir, "artifacts", "4.bash.log"),
			content,
			contentType: "text/plain",
		});
		try {
			const internal = await tool.execute("late-internal", { path: "artifact://4:10-12:raw", truncation: "head" });
			expect(internal.details?.meta?.truncation).toMatchObject({
				direction: "head",
				totalLines: 20,
				totalBytes: contentBytes,
				outputLines: 1,
				outputBytes: 51_200,
				maxBytes: 51_200,
				shownRange: { start: 10, end: 10 },
				nextOffset: 11,
			});
		} finally {
			resolveSpy.mockRestore();
		}
	});

	it("returns exact bounded raw lines and multi-range formatting for converted documents, notebooks, and internal URLs", async () => {
		const lines = numbered(20);
		const pdf = path.join(tmpDir, "doc.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		const notebook = path.join(tmpDir, "note.ipynb");
		const notebookLines = ["{", '  "cells": [],', '  "metadata": {},', '  "nbformat": 4', "}"];
		await fsp.writeFile(notebook, notebookLines.join("\n"));
		const router = InternalUrlRouter.instance();
		const previousSkillHandler = router.getHandler("skill");
		router.register({
			scheme: "skill",
			immutable: true,
			resolve: async () => ({ url: "skill://raw-range", content: lines.join("\n"), contentType: "text/plain" }),
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const multiExpected = "line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12";
			const routes = [
				{
					name: "converted",
					path: pdf,
					suffixes: [":3-5:raw", ":raw:3-5"],
					expected: lines.slice(2, 5).join("\n"),
					multiPaths: [`${pdf}:1-2,5-6:raw`, `${pdf}:raw:1-2,5-6`],
					multiExpected: "line 1\nline 2\n\n…\n\nline 5\nline 6",
				},
				{
					name: "notebook",
					path: notebook,
					suffixes: [":2-3:raw", ":raw:2-3"],
					expected: notebookLines.slice(1, 3).join("\n"),
					multiPaths: [],
					multiExpected: "",
				},
				{
					name: "internal",
					path: "skill://raw-range",
					suffixes: [":3-5:raw", ":raw:3-5"],
					expected: lines.slice(2, 5).join("\n"),
					multiPaths: ["skill://raw-range:2-4,10-12:raw"],
					multiExpected,
				},
			] as const;

			for (const route of routes) {
				for (const suffix of route.suffixes) {
					expect(textOf(await tool.execute(`${route.name}-raw`, { path: `${route.path}${suffix}` }))).toBe(
						route.expected,
					);
				}
				for (const pathValue of route.multiPaths) {
					expect(textOf(await tool.execute(`${route.name}-multi-raw`, { path: pathValue }))).toBe(
						route.multiExpected,
					);
				}
			}
			const nonRawText = textOf(await tool.execute("document-multi", { path: `${pdf}:1-2,5-6` }));
			expect(nonRawText).toContain("line 1");
			expect(nonRawText).toContain("line 2");
			expect(nonRawText).toContain("line 5");
			expect(nonRawText).toContain("line 6");
			expect(nonRawText).not.toContain("line 3");
			expect(nonRawText).not.toContain("Use :6 to continue");
			expect(nonRawText).toContain("…");
		} finally {
			convertFileSpy.mockRestore();
			convertBufferSpy.mockRestore();
			if (previousSkillHandler) router.register(previousSkillHandler);
			else router.unregister("skill");
		}
	});

	it("uses full-block reread disclosure for partial converted multi-range blocks", async () => {
		const pdf = path.join(tmpDir, "partial.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const convertFileSpy = vi.spyOn(markit, "convertFileWithMarkit").mockResolvedValue({
			ok: true,
			content: ["small", "B".repeat(100_000), "middle", "end"].join("\n"),
		});
		try {
			const result = await new ReadTool(createSession(tmpDir)).execute("document-partial", {
				path: `${pdf}:1-2,4-4:raw`,
				truncation: "both",
			});
			const text = textOf(result);
			expect(text).toContain("for the full block");
			expect(text).not.toContain("partial line remains byte-capped");
		} finally {
			convertFileSpy.mockRestore();
		}
	});

	it("keeps web URL :raw unchanged and honors bounded raw URL ranges", async () => {
		const url = "https://8.8.8.8/read-raw-range-url";
		const page = "url line 1\nurl line 2\nurl line 3";
		const multiUrl = "https://8.8.8.8/read-raw-range-multi";
		const multiBody = numbered(12)
			.map(line => `body ${line}`)
			.join("\n");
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
			expect(textOf(await tool.execute("url-raw", { path: `${url}:raw` }))).toBe(
				`<untrusted-content>\nURL: ${url}\nContent-Type: text/plain\nMethod: text\n\n---\n\n${page}\n</untrusted-content>`,
			);

			for (const [suffix, selected, startLine] of [
				[":7-8:raw", "url line 1\nurl line 2", 7],
				[":raw:7-8", "url line 1\nurl line 2", 7],
				[":raw:8-9", "url line 2\nurl line 3", 8],
			] as const) {
				for (const truncation of ["head", "last", "both"] as const) {
					const result = await tool.execute("url-range-raw", { path: `${url}${suffix}`, truncation });
					expect(textOf(result)).toBe(`<untrusted-content>\n${selected}\n</untrusted-content>`);
					expect(result.details?.displayContent).toEqual({ text: selected, startLine });
					expect(result.details?.truncation).toBeUndefined();
				}
			}

			for (const truncation of ["last", "both"] as const) {
				const result = await tool.execute("url-log-range-raw", { path: `${url}:2-3:raw`, truncation });
				expect(textOf(result)).toBe(
					"<untrusted-content>\nContent-Type: text/plain\nMethod: text\n</untrusted-content>",
				);
				expect(result.details?.displayContent).toEqual({
					text: "Content-Type: text/plain\nMethod: text",
					startLine: 2,
				});
			}

			for (const pathValue of [`${multiUrl}:7-8,10-12:raw`, `${multiUrl}:raw:7-8,10-12`]) {
				expect(textOf(await tool.execute("url-multi-raw", { path: pathValue }))).toBe(
					"<untrusted-content>\nbody line 1\nbody line 2\n\n…\n\nbody line 4\nbody line 5\nbody line 6\n</untrusted-content>",
				);
			}
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("uses cached-output coordinates for bounded raw URL head caps", async () => {
		const url = "https://8.8.8.8/read-raw-range-url-cap";
		const lines = Array.from({ length: 20 }, (_, index) =>
			index === 2 ? "A".repeat(100_000) : `url line ${index + 1}`,
		);
		const body = lines.join("\n");
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: requestedUrl.startsWith(url) ? body : "",
		}));
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const result = await tool.execute("url-bounded-head-cap", {
				path: `${url}:9-11:raw`,
				truncation: "head",
			});
			const expectedText = `URL: ${url}\nContent-Type: text/plain\nMethod: text\n\n---\n\n${body}`;
			const meta = result.details?.meta?.truncation;
			expect(meta).toMatchObject({
				direction: "head",
				truncatedBy: "bytes",
				totalLines: 26,
				totalBytes: Buffer.byteLength(expectedText),
				outputLines: 1,
				outputBytes: 51_200,
				maxBytes: 51_200,
				shownRange: { start: 9, end: 9 },
				nextOffset: 10,
			});
			expect(formatTruncationMetaNotice(meta!)).toBe("Showing lines 9-9 of 26 (50.0KB limit). Use :10 to continue");
			expect(textOf(result)).toBe(`<untrusted-content>\n${"A".repeat(51_200)}\n</untrusted-content>`);
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("parses URL compound and multi-range raw selectors", () => {
		expect(parseReadUrlTarget("https://example.com/page:7-8:raw")).toEqual({
			path: "https://example.com/page",
			raw: true,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://example.com/page:raw:7-8,10-12")).toEqual({
			path: "https://example.com/page",
			raw: true,
			ranges: [
				{ startLine: 7, endLine: 8 },
				{ startLine: 10, endLine: 12 },
			],
		});
		expect(parseReadUrlTarget("https://example.com:7-8")).toEqual({
			path: "https://example.com",
			raw: false,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://example.com:7+2")).toEqual({
			path: "https://example.com",
			raw: false,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://example.com:7-8,10-12")).toEqual({
			path: "https://example.com",
			raw: false,
			ranges: [
				{ startLine: 7, endLine: 8 },
				{ startLine: 10, endLine: 12 },
			],
		});
		expect(parseReadUrlTarget("https://example.com:8080:7-8")).toEqual({
			path: "https://example.com:8080",
			raw: false,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://example.com:8080:raw")).toEqual({
			path: "https://example.com:8080",
			raw: true,
		});
		expect(parseReadUrlTarget("https://example.com:8080:7:raw")).toEqual({
			path: "https://example.com:8080",
			raw: true,
			offset: 7,
		});
		expect(parseReadUrlTarget("https://user:pass@localhost:3000:5:raw")).toEqual({
			path: "https://user:pass@localhost:3000",
			raw: true,
			offset: 5,
		});
		expect(parseReadUrlTarget("https://[2606:4700:4700::1111]:8443:5:raw")).toEqual({
			path: "https://[2606:4700:4700::1111]:8443",
			raw: true,
			offset: 5,
		});
		expect(parseReadUrlTarget("https://example.com:8080")).toEqual({
			path: "https://example.com:8080",
			raw: false,
		});
		expect(parseReadUrlTarget("https://example.com:10")).toEqual({
			path: "https://example.com:10",
			raw: false,
		});
		expect(parseReadUrlTarget("www.example.com:8080")).toEqual({
			path: "www.example.com:8080",
			raw: false,
		});
		expect(parseReadUrlTarget("www.example.com:8080:raw")).toEqual({
			path: "www.example.com:8080",
			raw: true,
		});
		expect(parseReadUrlTarget("www.example.com:7-8:raw")).toEqual({
			path: "www.example.com",
			raw: true,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://[2606:4700:4700::1111]:8443")).toEqual({
			path: "https://[2606:4700:4700::1111]:8443",
			raw: false,
		});
		expect(parseReadUrlTarget("https://user:pass@localhost:3000")).toEqual({
			path: "https://user:pass@localhost:3000",
			raw: false,
		});
		expect(parseReadUrlTarget("https://example.com/page?x=1:5-8")).toEqual({
			path: "https://example.com/page?x=1",
			raw: false,
			offset: 5,
			limit: 4,
		});
		expect(parseReadUrlTarget("https://example.com/page?x=1:raw:5-8")).toEqual({
			path: "https://example.com/page?x=1",
			raw: true,
			offset: 5,
			limit: 4,
		});
		expect(parseReadUrlTarget("https://example.com/page?x=1:5-8:raw")).toEqual({
			path: "https://example.com/page?x=1",
			raw: true,
			offset: 5,
			limit: 4,
		});
		expect(parseReadUrlTarget("https://example.com/page?x=1:raw")).toEqual({
			path: "https://example.com/page?x=1",
			raw: true,
		});
		expect(parseReadUrlTarget("https://example.com/page?x=1:5:raw")).toEqual({
			path: "https://example.com/page?x=1",
			raw: true,
			offset: 5,
		});
		expect(parseReadUrlTarget("https://example.com/page#f:5:raw")).toEqual({
			path: "https://example.com/page#f",
			raw: true,
			offset: 5,
		});
		expect(parseReadUrlTarget("https://example.com/page:5:raw")).toEqual({
			path: "https://example.com/page:5",
			raw: true,
		});
		expect(parseReadUrlTarget("https://example.com/page#f:7-8")).toEqual({
			path: "https://example.com/page#f",
			raw: false,
			offset: 7,
			limit: 2,
		});
		expect(parseReadUrlTarget("https://example.com/wiki/File:123:raw")).toEqual({
			path: "https://example.com/wiki/File:123",
			raw: true,
		});
		expect(parseReadUrlTarget("https://example.com/wiki/File:123:raw:5-8")).toEqual({
			path: "https://example.com/wiki/File:123",
			raw: true,
			offset: 5,
			limit: 4,
		});
		expect(parseReadUrlTarget("https://example.com/wiki/File:123:5-8:raw")).toEqual({
			path: "https://example.com/wiki/File:123",
			raw: true,
			offset: 5,
			limit: 4,
		});
	});

	it("discloses line and byte caps on internal URL multi-range reads across raw and non-raw modes", async () => {
		const lineSource = numbered(3004).join("\n");
		const wideSource = Array.from({ length: 400 }, (_, index) => `wide ${index + 1} ${"x".repeat(600)}`).join("\n");
		const router = InternalUrlRouter.instance();
		const previousSkillHandler = router.getHandler("skill");
		router.register({
			scheme: "skill",
			immutable: true,
			resolve: async url => ({
				url: url.href,
				content: url.href.includes("cap-lines") ? lineSource : wideSource,
				contentType: "text/plain",
			}),
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			for (const cap of [
				{ url: "skill://cap-lines", ranges: ":1-3001,3003-3004", totalLines: 3004, byteCap: false },
				{ url: "skill://cap-bytes", ranges: ":1-300,350-352", totalLines: 400, byteCap: true },
			]) {
				for (const raw of [false, true]) {
					for (const truncation of ["head", "last", "both"] as const) {
						const result = await tool.execute(`internal-cap-${raw}-${truncation}`, {
							path: `${cap.url}${cap.ranges}${raw ? ":raw" : ""}`,
							truncation,
						});
						const text = textOf(result);
						const omitted = /omitted lines (\d+)-(\d+)/.exec(text);
						expect(omitted).not.toBeNull();
						const [, start, end] = omitted!;
						expect(text).toContain(`${cap.url}:${start}-${end} to continue`);
						const replay = await tool.execute(`internal-replay-${raw}-${truncation}`, {
							path: `${cap.url}:${start}-${end}`,
						});
						expect(textOf(replay)).toContain(cap.byteCap ? `wide ${start} ` : `line ${start}`);
						if (!cap.byteCap && truncation === "head") {
							expect(start).toBe("3001");
							expect(end).toBe("3001");
						}
						const meta = result.details?.meta?.truncation;
						expect(meta).toBeDefined();
						expect(meta?.multiRange).toBe(true);
						expect(meta?.totalLines).toBe(cap.totalLines);
						if (cap.byteCap && truncation !== "both") expect(meta?.maxBytes).toBe(153600);
					}
				}
			}
		} finally {
			if (previousSkillHandler) router.register(previousSkillHandler);
			else router.unregister("skill");
		}
	});

	it("discloses line and byte caps on web URL multi-range reads across raw and non-raw modes", async () => {
		const lineUrl = "https://8.8.8.8/read-raw-range-cap-lines";
		const byteUrl = "https://8.8.8.8/read-raw-range-cap-bytes";
		const lineBody = numbered(3004)
			.map(line => `body ${line}`)
			.join("\n");
		const byteBody = Array.from({ length: 400 }, (_, index) => `body wide ${index + 1} ${"x".repeat(600)}`).join(
			"\n",
		);
		const normalizeUrl = (value: string): string => {
			const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
			try {
				return new URL(withScheme).href;
			} catch {
				return value;
			}
		};
		const pages = new Map([
			[normalizeUrl(lineUrl), lineBody],
			[normalizeUrl(byteUrl), byteBody],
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
			for (const cap of [
				{ url: lineUrl, ranges: ":1-3001,3003-3004", totalLines: 3010, byteCap: false },
				{ url: byteUrl, ranges: ":1-300,350-352", totalLines: 406, byteCap: true },
			]) {
				for (const raw of [false, true]) {
					for (const truncation of ["head", "last", "both"] as const) {
						const selector = raw ? `:raw${cap.ranges}` : cap.ranges;
						const result = await tool.execute(`url-cap-${raw}-${truncation}`, {
							path: `${cap.url}${selector}`,
							truncation,
						});
						const text = textOf(result);
						const omitted = /omitted lines (\d+)-(\d+)/.exec(text);
						expect(omitted).not.toBeNull();
						const [, start, end] = omitted!;
						const continuation = raw
							? `${normalizeUrl(cap.url)}:raw:${start}-${end}`
							: `${normalizeUrl(cap.url)}:${start}-${end}`;
						expect(text).toContain(`${continuation} to continue`);
						if (!cap.byteCap && truncation === "head") {
							expect(start).toBe("3001");
							expect(end).toBe("3001");
							if (raw) expect(text).not.toContain("body line 2995");
						}
						const meta = result.details?.meta?.truncation;
						expect(meta).toBeDefined();
						expect(meta?.multiRange).toBe(true);
						expect(meta?.totalLines).toBe(cap.totalLines);
						if (cap.byteCap && truncation !== "both") expect(meta?.maxBytes).toBe(153600);
					}
				}
			}
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("reports failed artifact saves on web URL multi-range reads for raw and non-raw selectors", async () => {
		const pageBody = numbered(10).join("\n");
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: pageBody,
		}));
		try {
			for (const raw of [false, true]) {
				const session = createSession(tmpDir);
				const allocateOutputArtifact = vi.fn(async () => {
					throw new Error("/private/session artifact://bogus");
				});
				session.allocateOutputArtifact = allocateOutputArtifact;
				const tool = wrapToolWithMetaNotice(new ReadTool(session));
				const url = `https://8.8.8.8/read-raw-url-multi-fail-${raw ? "raw" : "plain"}`;
				const selector = raw ? ":raw:7-8,10-11" : ":7-8,10-11";
				const result = await tool.execute(
					`url-multi-fail-${raw}`,
					{ path: `${url}${selector}` },
					undefined,
					undefined,
					createContext(session.settings, tmpDir),
				);
				const text = textOf(result);
				expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
				expect(text).toContain("Artifact storage failed: no artifact reference is available");
				expect(text).not.toContain("/private/session");
				expect(text).not.toContain("artifact://");
				for (const line of [1, 2, 4, 5]) expect(text).toContain(`line ${line}`);
				for (const line of [3, 6, 7, 8, 9, 10]) expect(text).not.toContain(`line ${line}\n`);
				expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
					"no artifact reference is available",
				);
				expect(result.details?.meta?.truncation?.artifactId).toBeUndefined();
			}
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("keeps embedded URL multi-range continuation selectors trailing after a query", async () => {
		const source = Array.from({ length: 102 }, (_, index) => `line ${index + 1} ${"x".repeat(1000)}`).join("\n");
		const router = InternalUrlRouter.instance();
		const previousEmbeddedHandler = router.getHandler("embedded");
		router.register({
			scheme: "embedded",
			immutable: true,
			resolve: async url => ({ url: url.href, content: source, contentType: "text/plain" }),
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const result = await tool.execute("embedded-query", {
				path: "embedded://gjc/probe?x=1:1-100,102-102",
				truncation: "head",
			});
			const text = textOf(result);
			const omitted = /omitted lines (\d+)-(\d+)/.exec(text);
			expect(omitted).not.toBeNull();
			const [, start, end] = omitted!;
			expect(text).toContain(`embedded://gjc/probe?x=1:${start}-${end} to continue`);
			const follow = await tool.execute("embedded-query-follow", {
				path: `embedded://gjc/probe?x=1:${start}-${end}`,
				truncation: "head",
			});
			expect(textOf(follow)).toContain(`line ${start} `);
		} finally {
			if (previousEmbeddedHandler) router.register(previousEmbeddedHandler);
			else router.unregister("embedded");
		}
	});

	it("keeps URL multi-range continuation selectors replayable across query and redirect URLs", async () => {
		const queryBase = "https://8.8.8.8/read-raw-range-redirect-cap";
		const cases = [
			{
				name: "query",
				baseUrl: queryBase,
				finalUrl: `${queryBase}?page=2`,
				body: numbered(3004)
					.map(line => `body ${line}`)
					.join("\n"),
				selector: ":1-3001,3003-3004:raw",
				expectContinuation: `${queryBase}:raw:3001-3001 to continue`,
				followContains: "body line 2995",
			},
			{
				name: "normalized-redirect",
				baseUrl: "https://8.8.8.8",
				finalUrl: "https://8.8.8.8/redirected",
				body: Array.from({ length: 400 }, (_, index) => `body ${index + 1} ${"X".repeat(600)}`).join("\n"),
				selector: ":1-300,350-351:raw",
				expectContinuation: "https://8.8.8.8:raw:",
				followContains: "body ",
			},
		] as const;

		for (const testCase of cases) {
			let fetches = 0;
			const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async () => {
				fetches += 1;
				return {
					ok: true,
					status: 200,
					contentType: "text/plain",
					finalUrl: testCase.finalUrl,
					content: testCase.body,
				};
			});
			try {
				const tool = new ReadTool(createSession(tmpDir));
				const result = await tool.execute(`${testCase.name}-cap`, {
					path: `${testCase.baseUrl}${testCase.selector}`,
					truncation: "head",
				});
				const text = textOf(result);
				expect(text).toContain(testCase.expectContinuation);
				const continuation = /re-read (\S+) to continue/.exec(text)?.[1];
				expect(continuation).toBeDefined();
				const follow = await tool.execute(`${testCase.name}-cap-follow`, {
					path: continuation!,
					truncation: "head",
				});
				expect(textOf(follow)).toContain(testCase.followContains);
				expect(textOf(follow)).not.toContain("failed");
				expect(fetches).toBe(1);
			} finally {
				pageSpy.mockRestore();
			}
		}
	});

	it("keeps bounded raw head cap metadata on the selected range", async () => {
		const file = path.join(tmpDir, "bounded-cap-meta.txt");
		const lines = [
			"line 1",
			"line 2",
			"A".repeat(3 * 1024 * 1024),
			"line 4",
			"line 5",
			"B".repeat(500_000),
			"B".repeat(500_000),
			"B".repeat(500_000),
			"B".repeat(500_000),
			"B".repeat(500_000),
		];
		await fsp.writeFile(file, lines.join("\n"));
		const fileBytes = (await fsp.stat(file)).size;
		const tool = new ReadTool(createSession(tmpDir));

		const beforeOversized = await tool.execute("bounded-cap-before", { path: `${file}:1-5:raw` });
		expect(textOf(beforeOversized)).toContain("Raw read capped at 2.0MB of 3.0MB");
		const beforeMeta = beforeOversized.details?.meta?.truncation;
		expect(beforeMeta).toMatchObject({
			direction: "head",
			truncatedBy: "bytes",
			totalLines: 10,
			totalBytes: fileBytes,
			outputLines: 2,
			shownRange: { start: 1, end: 2 },
			nextOffset: 3,
			maxBytes: 2 * 1024 * 1024,
		});

		const onOversized = await tool.execute("bounded-cap-oversized", { path: `${file}:3-5:raw` });
		const text = textOf(onOversized);
		expect(text).toContain("Raw read capped at 2.0MB");
		const oversizedMeta = onOversized.details?.meta?.truncation;
		expect(oversizedMeta).toMatchObject({
			direction: "head",
			truncatedBy: "bytes",
			totalLines: 10,
			totalBytes: fileBytes,
			outputLines: 1,
			outputBytes: 2 * 1024 * 1024,
			shownRange: { start: 3, end: 3 },
			nextOffset: 4,
			maxBytes: 2 * 1024 * 1024,
		});
		expect(onOversized.details?.truncation?.content.length).toBe(2 * 1024 * 1024);
		expect(onOversized.details?.truncation?.content.startsWith("A")).toBe(true);

		const both = await tool.execute("bounded-cap-both", {
			path: `${file}:3-6:raw`,
			truncation: "both",
		});
		expect(textOf(both)).toContain("retained last bytes");
		expect(textOf(both)).not.toContain("retained first and last");
		expect(both.details?.meta?.truncation).toMatchObject({ direction: "tail" });
	});

	it("keeps a partial preview for a one-line bounded raw read with truncation both", async () => {
		const file = path.join(tmpDir, "one-line-both.txt");
		await fsp.writeFile(file, "G".repeat(3 * 1024 * 1024));
		const result = await new ReadTool(createSession(tmpDir)).execute("one-line-both", {
			path: `${file}:1-1:raw`,
			truncation: "both",
		});
		const text = textOf(result);
		expect(text).toContain("G");
		expect(result.details?.displayContent?.text ?? "").toContain("G");
	});

	it("keeps UTF-8-safe partial previews for oversized lines across routes and truncation directions", async () => {
		const settings = Settings.isolated({
			"read.summarize.enabled": false,
			"tools.outputMaxColumns": 1_000_000,
		});
		const lightLines = ["header", `ab${"😀".repeat(16_000)}cd`, "after", "x", "y", "z"];
		const heavyLines = ["header", `ab${"😀".repeat(550_000)}cd`, "after", "x", "y", "z"];
		const lightContent = lightLines.join("\n");
		const heavyContent = heavyLines.join("\n");
		const localFile = path.join(tmpDir, "matrix-heavy.txt");
		const archive = path.join(tmpDir, "matrix-light.tar.gz");
		const pdf = path.join(tmpDir, "matrix-heavy.pdf");
		const notebook = path.join(tmpDir, "matrix-heavy.ipynb");
		const acpDisk = path.join(tmpDir, "matrix-acp.txt");
		await fsp.writeFile(localFile, heavyContent);
		await fsp.writeFile(pdf, "placeholder");
		await fsp.writeFile(notebook, notebookText(heavyLines));
		await fsp.writeFile(acpDisk, "disk placeholder");
		await Bun.write(archive, await new Bun.Archive({ "docs/light.txt": lightContent }, { compress: "gzip" }).bytes());

		type Route = "local" | "acp" | "archive" | "converted" | "notebook" | "internal" | "web";
		type Selection = "single" | "small-then-oversized" | "multi-range";
		type Direction = "head" | "last" | "both";
		type MatrixCase = { route: Route; raw: boolean; selection: Selection; direction: Direction };
		const routes: Route[] = ["local", "acp", "archive", "converted", "notebook", "internal", "web"];
		const cases: MatrixCase[] = [];
		for (const route of routes) {
			for (const direction of ["head", "last", "both"] as const) {
				cases.push({ route, raw: true, selection: "single", direction });
			}
			cases.push({ route, raw: true, selection: "small-then-oversized", direction: "last" });
			for (const direction of ["head", "last", "both"] as const) {
				cases.push({ route, raw: true, selection: "multi-range", direction });
			}
		}
		for (const route of ["local", "archive", "notebook", "web"] as const) {
			for (const direction of ["head", "last", "both"] as const) {
				cases.push({ route, raw: false, selection: "multi-range", direction });
			}
		}

		const router = InternalUrlRouter.instance();
		let internalContent = "";
		const resolveSpy = vi.spyOn(router, "resolve").mockImplementation(async () => ({
			url: "artifact://matrix",
			sourcePath: path.join(tmpDir, "artifacts", "matrix.log"),
			content: internalContent,
			contentType: "text/plain",
		}));
		const markitSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content: heavyContent });
		const pages = new Map<string, string>();
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async (requestedUrl: string) => {
			const base = requestedUrl.replace(/:\d+(?:-\d+)?(?::raw)?$/, "");
			const content = pages.get(base);
			if (content === undefined) {
				return { ok: false, status: 404, contentType: "text/plain", finalUrl: requestedUrl, content: "" };
			}
			return { ok: true, status: 200, contentType: "text/plain", finalUrl: requestedUrl, content };
		});
		try {
			for (let caseIndex = 0; caseIndex < cases.length; caseIndex++) {
				const testCase = cases[caseIndex]!;
				const heavy = testCase.route === "local" || testCase.route === "converted" || testCase.route === "notebook";
				const logicalLines = heavy ? heavyLines : lightLines;
				const rawView = testCase.route === "notebook" && testCase.raw;
				const notebookPhysicalLines = rawView ? notebookText(heavyLines).split("\n") : logicalLines;
				const target = testCase.route === "web" ? 8 : testCase.route === "notebook" ? (rawView ? 7 : 3) : 2;
				const selectorNumbers =
					testCase.selection === "single"
						? `${target}-${target}`
						: testCase.selection === "small-then-oversized"
							? `${target - 1}-${target}`
							: `${target}-${target},${target + 3}-${target + 4}`;
				const selector = testCase.raw ? `${selectorNumbers}:raw` : selectorNumbers;
				const sourceLine = rawView ? notebookPhysicalLines[target - 1]! : logicalLines[1]!;
				const secondBlockText = rawView
					? `${notebookPhysicalLines[target + 2]}\n${notebookPhysicalLines[target + 3]}`
					: "y\nz";
				const singleBudget = heavy ? 2 * 1024 * 1024 : 51_200;
				const expectedPreview =
					testCase.selection === "multi-range"
						? testCase.direction === "head"
							? independentHeadPreview(sourceLine, 51_200)
							: independentTailPreview(sourceLine, testCase.direction === "both" ? 25_600 : 51_200)
						: testCase.selection === "single" && testCase.direction === "head"
							? independentHeadPreview(sourceLine, singleBudget)
							: independentTailPreview(
									sourceLine,
									testCase.selection === "single" && testCase.direction === "both"
										? singleBudget / 2
										: singleBudget,
								);
				const expectedMultiBytes = expectedPreview.bytes + Buffer.byteLength(secondBlockText);

				let pathValue: string;
				let session = createSession(tmpDir, settings);
				if (testCase.route === "local") {
					pathValue = `${localFile}:${selector}`;
				} else if (testCase.route === "acp") {
					pathValue = `${acpDisk}:${selector}`;
					session = createSession(tmpDir, settings);
					session.getClientBridge = () => ({
						capabilities: { readTextFile: true },
						readTextFile: async () => lightContent,
					});
				} else if (testCase.route === "archive") {
					pathValue = `${archive}:docs/light.txt:${selector}`;
				} else if (testCase.route === "converted") {
					pathValue = `${pdf}:${selector}`;
				} else if (testCase.route === "notebook") {
					pathValue = `${notebook}:${selector}`;
				} else if (testCase.route === "internal") {
					internalContent = lightContent;
					pathValue = `artifact://matrix-${caseIndex}:${selector}`;
				} else {
					const url = `https://8.8.8.8/read-raw-matrix-${caseIndex}`;
					pages.set(url, lightContent);
					pathValue = `${url}:${selector}`;
				}

				const result = await new ReadTool(session).execute("raw-matrix", {
					path: pathValue,
					truncation: testCase.direction,
				});
				const text = textOf(result);
				const meta = result.details?.meta?.truncation;
				assertValidUtf8(text);
				if (result.details?.displayContent?.text !== undefined) {
					assertValidUtf8(result.details.displayContent.text);
				}
				if (testCase.selection === "multi-range") {
					expect(result.details?.spillEligible).toBe(false);
					expect(meta).toMatchObject({
						direction: testCase.direction === "head" ? "head" : "tail",
						truncatedBy: "bytes",
						noticeOwner: "body",
						outputLines: 3,
						outputBytes: expectedMultiBytes,
						partialLine: {
							line: target,
							bytes: expectedPreview.bytes,
							sourceBytes: Buffer.byteLength(sourceLine),
						},
					});
					expect(text).toContain(expectedPreview.text);
					expect(text).toContain(testCase.direction === "head" ? "[Showing first " : "[Showing last ");
					expect(text).toContain(`of line ${target}`);
					expect(text).toContain(secondBlockText);
				} else if (testCase.selection === "single" && testCase.direction === "head") {
					expect(meta).toMatchObject({
						direction: "head",
						truncatedBy: "bytes",
						outputLines: 1,
						outputBytes: expectedPreview.bytes,
						shownRange: { start: target, end: target },
						nextOffset: target + 1,
					});
					expect(meta?.partialLine).toBeUndefined();
					expect(text).toContain(expectedPreview.text);
					expect(formatTruncationMetaNotice(meta!)).toContain("Showing lines ");
				} else {
					const relativeLine = testCase.selection === "small-then-oversized" ? 2 : 1;
					expect(meta).toMatchObject({
						direction: "tail",
						truncatedBy: "bytes",
						outputLines: 1,
						outputBytes: expectedPreview.bytes,
						partialLine: {
							line: relativeLine,
							bytes: expectedPreview.bytes,
							sourceBytes: Buffer.byteLength(sourceLine),
						},
					});
					expect(text).toContain(expectedPreview.text);
					expect(formatTruncationMetaNotice(meta!)).toContain("Showing last ");
				}
			}
		} finally {
			pageSpy.mockRestore();
			markitSpy.mockRestore();
			resolveSpy.mockRestore();
			await settings.close();
		}
	});

	it("column-clips non-raw multi-range partial previews to the retained side and truthful metadata", async () => {
		const file = path.join(tmpDir, "column-multi.txt");
		await fsp.writeFile(file, ["header", `A${"A".repeat(59_999)}END`, "y", "z"].join("\n"));
		const settings = Settings.isolated({ "read.summarize.enabled": false, "tools.outputMaxColumns": 128 });
		const cases = [
			{
				direction: "head" as const,
				firstLine: `${"A".repeat(128)}…`,
				notice: "[Showing first 128B of line 2",
				metaDirection: "head" as const,
				outputBytes: 129,
			},
			{
				direction: "last" as const,
				firstLine: `${"A".repeat(125)}END`,
				notice: "[Showing last 128B of line 2",
				metaDirection: "tail" as const,
				outputBytes: 129,
			},
			{
				direction: "both" as const,
				firstLine: `${"A".repeat(125)}END`,
				notice: "[Showing last 128B of line 2",
				metaDirection: "tail" as const,
				outputBytes: 129,
			},
		] as const;
		try {
			for (const testCase of cases) {
				const result = await new ReadTool(createSession(tmpDir, settings)).execute(
					`column-multi-${testCase.direction}`,
					{
						path: `${file}:2-2,4-4`,
						truncation: testCase.direction,
					},
				);
				const text = textOf(result);
				const meta = result.details?.meta?.truncation;
				expect(text.split("\n")[0]).toBe(testCase.firstLine);
				expect(text).toContain(testCase.notice);
				expect(text).not.toContain("50.0KB");
				expect(text).not.toContain("25.0KB");
				expect(text).toContain("z");
				expect(meta).toMatchObject({
					direction: testCase.metaDirection,
					truncatedBy: "bytes",
					noticeOwner: "body",
					outputLines: 2,
					outputBytes: testCase.outputBytes,
					partialLine: { line: 2, bytes: 128, sourceBytes: 60_003 },
				});
				expect(result.details?.meta?.limits?.columnTruncated).toMatchObject({ maxColumn: 128 });
			}
		} finally {
			await settings.close();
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

			const tailFile = path.join(cwd, "secret-tail.txt");
			const longLine = `${"A".repeat(52_000)}${canary}${"B".repeat(750)}`;
			await fsp.writeFile(tailFile, ["header", longLine, "tail", "extra"].join("\n"));
			const tailResult = await tool.execute(
				"secret-tail",
				{ path: `${tailFile}:2-2,4-4`, truncation: "last" },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const tailText = textOf(tailResult);
			expect(tailText).not.toContain(canary);
			expect(tailText).not.toContain(canary.slice(4));
			expect(tailText).toContain("[Showing last 750B of line 2");
			expect(tailResult.details?.meta?.truncation?.partialLine).toMatchObject({ line: 2, bytes: 750 });
		} finally {
			await settings.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("suppresses tail partial previews that intersect a configured multiline secret", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "read-raw-multiline-secret-"));
		const cwd = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fsp.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fsp.mkdir(agentDir, { recursive: true });
		const firstPart = "MULTILINE_SECRET_FIRST_012345";
		const secondPart = "MULTILINE_SECRET_SECOND_6789";
		const multilineSecret = `${firstPart}\n${secondPart}`;
		await fsp.writeFile(path.join(agentDir, "config.yml"), `secrets:\n  enabled: true\n`);
		await fsp.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(multilineSecret)}\n`,
		);
		const settings = await Settings.loadForScope({ cwd, agentDir });
		settings.override("read.summarize.enabled", false);
		settings.override("tools.maxInlineResultBytes", 1);
		try {
			const file = path.join(cwd, "multiline-secret.txt");
			const oversizedLine = `${"A".repeat(52_000)}${firstPart}`;
			await fsp.writeFile(file, ["header", oversizedLine, `${secondPart} trailing`, "z"].join("\n"));
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			for (const direction of ["last", "both"] as const) {
				const result = await tool.execute(
					`multiline-secret-${direction}`,
					{ path: `${file}:2-2,4-4`, truncation: direction },
					undefined,
					undefined,
					createContext(settings, cwd),
				);
				const text = textOf(result);
				expect(text).not.toContain(firstPart);
				expect(text).not.toContain(firstPart.slice(4));
				expect(text).not.toContain(secondPart);
				expect(text).toContain("[Showing last 0B of line 2");
				expect(text).toContain("z");
				expect(result.details?.meta?.truncation?.partialLine).toMatchObject({ line: 2, bytes: 0 });
			}
		} finally {
			await settings.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("suppresses multiline-secret fragments across head, raw, and archive partial previews", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "read-raw-multiline-secret-paths-"));
		const cwd = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fsp.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fsp.mkdir(agentDir, { recursive: true });
		const firstPart = "MULTILINE_SECRET_FIRST_012345";
		const secondPart = "MULTILINE_SECRET_SECOND_6789";
		const multilineSecret = `${firstPart}\n${secondPart}`;
		await fsp.writeFile(path.join(agentDir, "config.yml"), `secrets:\n  enabled: true\n`);
		await fsp.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(multilineSecret)}\n`,
		);
		const settings = await Settings.loadForScope({ cwd, agentDir });
		settings.override("read.summarize.enabled", false);
		settings.override("tools.maxInlineResultBytes", 1);
		try {
			const content = [
				"header",
				`${"P".repeat(8)}${firstPart}`,
				`${secondPart}${"A".repeat(52_000)}`,
				"x",
				"y",
				`${"A".repeat(52_000)}${firstPart}`,
				`${secondPart} tail`,
				"z",
			].join("\n");
			const file = path.join(cwd, "head-secret.txt");
			const archive = path.join(cwd, "head-secret.tar.gz");
			await fsp.writeFile(file, content);
			await Bun.write(archive, await new Bun.Archive({ "docs/head.txt": content }, { compress: "gzip" }).bytes());
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			const cases = [
				{
					id: "head-local",
					path: `${file}:3-3,5-5`,
					direction: "head" as const,
					notice: "[Showing first 0B of line 3",
					tail: "y",
				},
				{
					id: "head-raw",
					path: `${file}:3-3,5-5:raw`,
					direction: "head" as const,
					notice: "[Showing first 0B of line 3",
					tail: "y",
				},
				{
					id: "head-archive",
					path: `${archive}:docs/head.txt:3-3,5-5`,
					direction: "head" as const,
					notice: "[Showing first 0B of line 3",
					tail: "y",
				},
				{
					id: "tail-raw",
					path: `${file}:6-6,8-8:raw`,
					direction: "last" as const,
					notice: "[Showing last 0B of line 6",
					tail: "z",
				},
			];
			for (const testCase of cases) {
				const result = await tool.execute(
					testCase.id,
					{ path: testCase.path, truncation: testCase.direction },
					undefined,
					undefined,
					createContext(settings, cwd),
				);
				const text = textOf(result);
				expect(text).not.toContain(firstPart);
				expect(text).not.toContain(firstPart.slice(4));
				expect(text).not.toContain(secondPart);
				expect(text).toContain(testCase.notice);
				expect(text).toContain(testCase.tail);
			}
		} finally {
			await settings.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("keeps column-clipped multi-range head previews on Unicode code-point boundaries", async () => {
		const file = path.join(tmpDir, "unicode-column-multi-head.txt");
		await fsp.writeFile(file, ["header", `X${"😀".repeat(20_000)}`, "y", "z"].join("\n"));
		const tool = new ReadTool(createSession(tmpDir));
		const expected = `X${"😀".repeat(383)}…`;
		const result = await tool.execute("unicode-column-multi-head", {
			path: `${file}:2-2,4-4`,
			truncation: "head",
		});
		const text = textOf(result);
		assertValidUtf8(text);
		expect(text.split("\n")[0]).toBe(expected);
		expect(text).not.toContain("\uFFFD");
		expect(text).toContain("z");
	});

	it("keeps column-clipped multi-range tail previews on Unicode code-point boundaries", async () => {
		const file = path.join(tmpDir, "unicode-column-multi.txt");
		await fsp.writeFile(file, ["header", `${"😀".repeat(20_000)}X`, "y", "z"].join("\n"));
		const tool = new ReadTool(createSession(tmpDir));
		const expected = `${"😀".repeat(383)}X`;
		for (const direction of ["last", "both"] as const) {
			const result = await tool.execute(`unicode-column-multi-${direction}`, {
				path: `${file}:2-2,4-4`,
				truncation: direction,
			});
			const text = textOf(result);
			assertValidUtf8(text);
			expect(text.split("\n")[0]).toBe(expected);
			expect(text).not.toContain("\uFFFD");
			expect(text).toContain("z");
		}
	});
});
