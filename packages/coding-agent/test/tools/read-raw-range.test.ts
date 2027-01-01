import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { InternalUrlRouter } from "@gajae-code/coding-agent/internal-urls";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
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
	});

	it("keeps web URL :raw unchanged and honors bounded raw URL ranges", async () => {
		const url = "https://8.8.8.8/read-raw-range-url";
		const page = "url line 1\nurl line 2\nurl line 3";
		const pageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => {
			if (requestedUrl !== url) {
				return { ok: false, status: 404, contentType: "text/plain", finalUrl: requestedUrl, content: "" };
			}
			return { ok: true, status: 200, contentType: "text/plain", finalUrl: requestedUrl, content: page };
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
			expect(pageSpy.mock.calls.every(call => call[0] === url)).toBe(true);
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
