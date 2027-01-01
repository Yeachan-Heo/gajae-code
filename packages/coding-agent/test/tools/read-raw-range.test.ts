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
import { loadSecrets } from "@gajae-code/coding-agent/secrets";
import { SecretObfuscator } from "@gajae-code/coding-agent/secrets/obfuscator";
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

	it("returns exactly the requested lines for :A-B:raw and :raw:A-B on local files", async () => {
		const file = path.join(tmpDir, "numbered.txt");
		const lines = numbered(20);
		await fsp.writeFile(file, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await tool.execute("local-range-raw", { path: `${file}${suffix}` });
			const expected = lines.slice(2, 5).join("\n");
			expect(textOf(result)).toBe(expected);
			expect(result.details?.displayContent).toEqual({ text: expected, startLine: 3 });
			expect(result.details?.truncation).toBeUndefined();
		}
		const lastDirection = await tool.execute("local-range-raw-last", {
			path: `${file}:3-5:raw`,
			truncation: "last",
		});
		expect(textOf(lastDirection)).toBe(lines.slice(2, 5).join("\n"));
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

	it("keeps byte caps and raw truncation notices on bounded raw ranges", async () => {
		const file = path.join(tmpDir, "huge.txt");
		await fsp.writeFile(file, `${"x".repeat(1_500_000)}\n${"s".repeat(1_500_000)}\n`);
		const tool = new ReadTool(createSession(tmpDir));

		const result = await tool.execute("huge-raw", { path: `${file}:1-2:raw` });
		const text = textOf(result);
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.truncation?.truncatedBy).toBe("bytes");
		expect(text).toContain("[Raw read capped at");
	});

	it("returns exact bounded raw lines for archive members", async () => {
		const archive = path.join(tmpDir, "bundle.tar.gz");
		const lines = numbered(20);
		await Bun.write(archive, await new Bun.Archive({ "docs/poem.txt": lines.join("\n") }, { compress: "gzip" }).bytes());
		const tool = new ReadTool(createSession(tmpDir));

		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await tool.execute("archive-raw", { path: `${archive}:docs/poem.txt${suffix}` });
			expect(textOf(result)).toBe(lines.slice(2, 5).join("\n"));
		}
	});

	it("returns exact bounded raw lines for converted documents", async () => {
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
			for (const suffix of [":3-5:raw", ":raw:3-5"]) {
				const result = await tool.execute("internal-raw", { path: `skill://raw-range${suffix}` });
				expect(textOf(result)).toBe(lines.slice(2, 5).join("\n"));
			}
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
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await bridgeTool.execute("bridge-raw", { path: `${file}${suffix}` });
			expect(textOf(result)).toBe(lines.slice(2, 5).join("\n"));
		}
		const missing = path.join(tmpDir, "missing-bridge.txt");
		for (const suffix of [":3-5:raw", ":raw:3-5"]) {
			const result = await bridgeTool.execute("bridge-missing-raw", { path: `${missing}${suffix}` });
			expect(textOf(result)).toBe(lines.slice(2, 5).join("\n"));
		}
	});

	it("keeps the web URL :raw path unchanged", async () => {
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
			const result = await tool.execute("url-raw", { path: `${url}:raw` });
			const text = textOf(result);
			expect(text).toContain(page);
		} finally {
			pageSpy.mockRestore();
		}
	});

	it("keeps secret masking on bounded raw ranges", async () => {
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
		settings.override("tools.maxInlineResultBytes", 0);
		try {
			const file = path.join(cwd, "secret.txt");
			await fsp.writeFile(file, "line 1\nline 2 SECRET_CANARY_123456789\nline 3\nline 4\nline 5\n");
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			const result = await tool.execute(
				"secret-raw",
				{ path: `${file}:2-2:raw` },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const text = textOf(result);
			expect(text).toBe("line 2 SECRET_CANARY_123456789");
			const obfuscator = new SecretObfuscator(await loadSecrets(cwd, agentDir));
			expect(obfuscator.obfuscate(text)).not.toContain(canary);
		} finally {
			await settings.close();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});
});
