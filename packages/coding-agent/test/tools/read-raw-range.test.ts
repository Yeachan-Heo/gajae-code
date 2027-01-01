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

describe("read raw line ranges", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "read-raw-range-"));
	});

	afterEach(async () => {
		await fsp.rm(tmpDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	it("returns exactly the requested lines for bounded raw ranges on local files", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		for (const [suffix, slice] of [
			[":3-5:raw", lines.slice(2, 5)],
			[":raw:3-5", lines.slice(2, 5)],
			[":3+3:raw", lines.slice(2, 5)],
		] as const) {
			const expected = slice.join("\n");
			for (const truncation of ["head", "last", "both"] as const) {
				const result = await tool.execute("local-range-raw", { path: `${file}${suffix}`, truncation });
				expect(textOf(result)).toBe(expected);
				expect(result.details?.displayContent).toEqual({
					text: expected,
					startLine: slice[0] === "line 3" ? 3 : 1,
				});
				expect(result.details?.truncation).toBeUndefined();
			}
		}
	});

	it("keeps plain :raw and open-ended :A-:raw behavior unchanged", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		expect(textOf(await tool.execute("plain-raw", { path: `${file}:raw` }))).toBe(lines.join("\n"));
		expect(textOf(await tool.execute("open-ended-raw", { path: `${file}:5-:raw` }))).toBe(lines.slice(3).join("\n"));
	});

	it("keeps raw multi-range formatting exact on local and ACP reads", async () => {
		const lines = numbered(20);
		const file = path.join(tmpDir, "multi.txt");
		await fsp.writeFile(file, lines.join("\n"));
		const expected = "line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12";

		expect(
			textOf(
				await new ReadTool(createSession(tmpDir)).execute("local-multi-raw", {
					path: `${file}:2-4,10-12:raw`,
				}),
			),
		).toBe(expected);

		const bridgeSession = createSession(tmpDir);
		bridgeSession.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => lines.join("\n"),
		});
		expect(
			textOf(
				await new ReadTool(bridgeSession).execute("bridge-multi-raw", {
					path: `${file}:2-4,10-12:raw`,
				}),
			),
		).toBe(expected);
	});

	it("returns exact bounded raw lines from the ACP bridge", async () => {
		const lines = numbered(20);
		const file = path.join(tmpDir, "bridge.txt");
		await fsp.writeFile(file, "disk only\n");
		const session = createSession(tmpDir);
		session.getClientBridge = () => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => lines.join("\n"),
		});
		const expected = lines.slice(2, 5).join("\n");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await new ReadTool(session).execute("bridge-raw", { path: `${file}${suffix}` });
			expect(textOf(result)).toBe(expected);
			expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
		}
	});

	it("returns exact bounded raw lines for archive members", async () => {
		const archive = path.join(tmpDir, "bundle.tar.gz");
		const lines = numbered(20);
		await Bun.write(
			archive,
			await new Bun.Archive({ "docs/poem.txt": lines.join("\n") }, { compress: "gzip" }).bytes(),
		);
		const tool = new ReadTool(createSession(tmpDir));
		const expected = lines.slice(2, 5).join("\n");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await tool.execute("archive-raw", { path: `${archive}:docs/poem.txt${suffix}` });
			expect(textOf(result)).toBe(expected);
		}
		expect(textOf(await tool.execute("archive-multi-raw", { path: `${archive}:docs/poem.txt:2-4,10-12:raw` }))).toBe(
			"line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12",
		);
	});

	it("returns exact bounded raw lines for converted documents and notebooks", async () => {
		const lines = numbered(20);
		const pdf = path.join(tmpDir, "doc.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const convertFileSpy = vi
			.spyOn(markit, "convertFileWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		const convertBufferSpy = vi
			.spyOn(markit, "convertBufferWithMarkit")
			.mockResolvedValue({ ok: true, content: lines.join("\n") });
		try {
			const tool = new ReadTool(createSession(tmpDir));
			for (const suffix of [":3-5:raw", ":raw:3-5"]) {
				expect(textOf(await tool.execute("document-raw", { path: `${pdf}${suffix}` }))).toBe(
					lines.slice(2, 5).join("\n"),
				);
			}
			const expectedMultiRaw = "line 1\nline 2\n\n…\n\nline 5\nline 6";
			for (const suffix of [":1-2,5-6:raw", ":raw:1-2,5-6"]) {
				expect(textOf(await tool.execute("document-multi-raw", { path: `${pdf}${suffix}` }))).toBe(
					expectedMultiRaw,
				);
			}
			const nonRaw = await tool.execute("document-multi", { path: `${pdf}:1-2,5-6` });
			const nonRawText = textOf(nonRaw);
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
		}

		const notebook = path.join(tmpDir, "note.ipynb");
		const notebookLines = ["{", '  "cells": [],', '  "metadata": {},', '  "nbformat": 4', "}"];
		await fsp.writeFile(notebook, notebookLines.join("\n"));
		for (const suffix of [":2-3:raw", ":raw:2-3"]) {
			expect(
				textOf(
					await new ReadTool(createSession(tmpDir)).execute("notebook-raw", {
						path: `${notebook}${suffix}`,
					}),
				),
			).toBe(notebookLines.slice(1, 3).join("\n"));
		}
	});

	it("returns exact bounded raw lines for internal URLs", async () => {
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
			}
			expect(
				textOf(
					await tool.execute("internal-multi-raw", {
						path: "skill://raw-range:2-4,10-12:raw",
					}),
				),
			).toBe("line 2\nline 3\nline 4\n\n…\n\nline 10\nline 11\nline 12");
		} finally {
			if (previousSkillHandler) router.register(previousSkillHandler);
			else router.unregister("skill");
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
		expect(parseReadUrlTarget("https://example.com:8080")).toEqual({
			path: "https://example.com:8080",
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
				{ url: "skill://cap-lines", ranges: ":1-3001,3003-3004", totalLines: 3003, byteCap: false },
				{ url: "skill://cap-bytes", ranges: ":1-300,350-352", totalLines: 303, byteCap: true },
			]) {
				for (const raw of [false, true]) {
					for (const truncation of ["head", "last", "both"] as const) {
						const result = await tool.execute(`internal-cap-${raw}-${truncation}`, {
							path: `${cap.url}${cap.ranges}${raw ? ":raw" : ""}`,
							truncation,
						});
						const text = textOf(result);
						const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
						expect(omitted).not.toBeNull();
						const [, start, end] = omitted!;
						expect(text).toContain(`${cap.url}:${start}-${end}${raw ? ":raw" : ""} to continue`);
						if (!cap.byteCap && truncation === "head") {
							expect(start).toBe("3001");
							expect(end).toBe("3001");
						}
						const meta = result.details?.meta?.truncation;
						expect(meta).toBeDefined();
						expect(meta?.totalLines).toBe(cap.totalLines);
						expect(meta?.truncatedBy).toBe(truncation === "both" ? "middle" : cap.byteCap ? "bytes" : "lines");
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
				{ url: lineUrl, ranges: ":1-3001,3003-3004", totalLines: 3003, byteCap: false },
				{ url: byteUrl, ranges: ":1-300,350-352", totalLines: 303, byteCap: true },
			]) {
				for (const raw of [false, true]) {
					for (const truncation of ["head", "last", "both"] as const) {
						const result = await tool.execute(`url-cap-${raw}-${truncation}`, {
							path: `${cap.url}${cap.ranges}${raw ? ":raw" : ""}`,
							truncation,
						});
						const text = textOf(result);
						const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
						expect(omitted).not.toBeNull();
						const [, start, end] = omitted!;
						expect(text).toContain(`${normalizeUrl(cap.url)}:${start}-${end}${raw ? ":raw" : ""} to continue`);
						if (!cap.byteCap && truncation === "head") {
							expect(start).toBe("3001");
							expect(end).toBe("3001");
							if (raw) expect(text).not.toContain("body line 2995");
						}
						const meta = result.details?.meta?.truncation;
						expect(meta).toBeDefined();
						expect(meta?.totalLines).toBe(cap.totalLines);
						expect(meta?.truncatedBy).toBe(truncation === "both" ? "middle" : cap.byteCap ? "bytes" : "lines");
						if (cap.byteCap && truncation !== "both") expect(meta?.maxBytes).toBe(153600);
					}
				}
			}
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("keeps internal URL multi-range continuation selectors before query and fragment", async () => {
		const lineSource = numbered(3004).join("\n");
		const router = InternalUrlRouter.instance();
		const previousSkillHandler = router.getHandler("skill");
		router.register({
			scheme: "skill",
			immutable: true,
			resolve: async url => ({ url: url.href, content: lineSource, contentType: "text/plain" }),
		});
		try {
			const tool = new ReadTool(createSession(tmpDir));
			for (const suffix of ["?view=full", "#section"]) {
				for (const raw of [false, true]) {
					const rawSuffix = raw ? ":raw" : "";
					const result = await tool.execute(`internal-query-${raw}`, {
						path: `skill://cap-query:1-3001,3003-3004${rawSuffix}${suffix}`,
						truncation: "head",
					});
					const text = textOf(result);
					expect(text).toContain(`skill://cap-query:3001-3001${rawSuffix}${suffix} to continue`);
					const follow = await tool.execute(`internal-query-follow-${raw}`, {
						path: `skill://cap-query:3001-3001${rawSuffix}${suffix}`,
						truncation: "head",
					});
					expect(textOf(follow)).toContain("line 3001");
				}
			}
		} finally {
			if (previousSkillHandler) router.register(previousSkillHandler);
			else router.unregister("skill");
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
			const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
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

	it("keeps URL multi-range continuation selectors replayable when the final URL has a query", async () => {
		const baseUrl = "https://8.8.8.8/read-raw-range-redirect-cap";
		const finalUrl = `${baseUrl}?page=2`;
		const body = numbered(3004)
			.map(line => `body ${line}`)
			.join("\n");
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl,
			content: requestedUrl.includes("read-raw-range-redirect-cap") ? body : "",
		}));
		try {
			const tool = new ReadTool(createSession(tmpDir));
			const result = await tool.execute("redirect-cap", {
				path: `${baseUrl}:1-3001,3003-3004:raw`,
				truncation: "head",
			});
			const text = textOf(result);
			expect(text).toContain(`${baseUrl}:3001-3001:raw to continue`);
			const follow = await tool.execute("redirect-cap-follow", {
				path: `${baseUrl}:3001-3001:raw`,
				truncation: "head",
			});
			expect(textOf(follow)).toContain("body line");
			expect(textOf(follow)).not.toContain("failed");
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("reports bounded raw head caps against the selected range", async () => {
		const file = path.join(tmpDir, "bounded-head-cap.txt");
		const line = (index: number): string => String(index + 1).padStart(4, "0") + "x".repeat(440);
		await fsp.writeFile(file, Array.from({ length: 6000 }, (_, index) => line(index)).join("\n"));
		const result = await new ReadTool(createSession(tmpDir)).execute("bounded-head-cap", {
			path: `${file}:1-5000:raw`,
		});
		const meta = result.details?.meta?.truncation;
		expect(meta?.totalLines).toBe(5000);
		expect(meta?.rangeBase).toBe("window");
		expect(meta?.maxBytes).toBe(2 * 1024 * 1024);
		expect(meta?.truncatedBy).toBe("bytes");
		expect(meta?.outputLines).toBeGreaterThan(0);
		expect(meta?.outputLines).toBeLessThan(5000);
		expect(meta?.nextOffset).toBe((meta?.outputLines ?? 0) + 1);
		expect(formatOutputNotice(result.details?.meta)).toContain("selected 5000-line range");
		expect(textOf(result)).toContain("selected range 1-5000");
	});

	it("reports retained preview metadata for an oversized bounded raw first line", async () => {
		const file = path.join(tmpDir, "bounded-first-line.txt");
		const source = `${"A".repeat(3 * 1024 * 1024)}\n${numbered(99).join("\n")}`;
		await fsp.writeFile(file, source);
		const local = await new ReadTool(createSession(tmpDir)).execute("bounded-first-line", {
			path: `${file}:1-1:raw`,
		});
		for (const result of [local]) {
			const meta = result.details?.meta?.truncation;
			expect(meta?.totalLines).toBe(1);
			expect(meta?.totalBytes).toBe(3 * 1024 * 1024);
			expect(meta?.outputLines).toBe(1);
			expect(meta?.outputBytes).toBe(2 * 1024 * 1024);
			expect(meta?.maxBytes).toBe(2 * 1024 * 1024);
			expect(meta?.rangeBase).toBe("window");
			expect(meta?.nextOffset).toBeUndefined();
			expect(formatOutputNotice(result.details?.meta)).not.toContain("Use :1 to continue");
			expect(textOf(result)).toContain("selected range 1-1");
		}

		const pdf = path.join(tmpDir, "oversized-first-line.pdf");
		await fsp.writeFile(pdf, "placeholder");
		const convertSpy = vi.spyOn(markit, "convertFileWithMarkit").mockResolvedValue({ ok: true, content: source });
		try {
			const converted = await new ReadTool(createSession(tmpDir)).execute("bounded-first-line-doc", {
				path: `${pdf}:1-1:raw`,
			});
			const meta = converted.details?.meta?.truncation;
			expect(meta?.totalLines).toBe(1);
			expect(meta?.totalBytes).toBe(3 * 1024 * 1024);
			expect(meta?.outputLines).toBe(1);
			expect(meta?.outputBytes).toBe(2 * 1024 * 1024);
			expect(meta?.maxBytes).toBe(2 * 1024 * 1024);
			expect(meta?.rangeBase).toBe("window");
			expect(meta?.nextOffset).toBeUndefined();
			expect(formatOutputNotice(converted.details?.meta)).not.toContain("Use :1 to continue");
		} finally {
			convertSpy.mockRestore();
		}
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
