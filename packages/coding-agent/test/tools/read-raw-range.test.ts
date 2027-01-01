import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { InternalUrlRouter } from "@gajae-code/coding-agent/internal-urls";
import { createSecretObfuscator, obfuscateMessages } from "@gajae-code/coding-agent/secrets";
import type { ClientBridge } from "@gajae-code/coding-agent/session/client-bridge";
import { createReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { parseReadUrlTarget } from "@gajae-code/coding-agent/tools/fetch";
import { wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
import type { ReadToolDetails } from "@gajae-code/coding-agent/tools/read";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";
import * as markit from "@gajae-code/coding-agent/utils/markit";
import * as scrapers from "@gajae-code/coding-agent/web/scrapers/types";

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function createSession(cwd: string, options: { settings?: Settings; bridge?: ClientBridge } = {}): ToolSession {
	const settings =
		options.settings ??
		Settings.isolated({
			"read.summarize.enabled": false,
			"fetch.enabled": true,
		});
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings,
		getClientBridge: options.bridge ? () => options.bridge : undefined,
	};
}

function makeLines(count: number, prefix = "line"): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
}

describe("read tool explicit :raw line ranges (#9143)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-raw-range-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	describe("local files", () => {
		it("returns exact lines A to B verbatim for :A-B:raw and :raw:A-B with no extra lines or notices", async () => {
			const lines = makeLines(700, "log");
			const filePath = path.join(tmpDir, "app.log");
			await Bun.write(filePath, `${lines.join("\n")}\n`);

			const tool = new ReadTool(createSession(tmpDir));
			const expectedMid = lines.slice(329, 370).join("\n");
			const expectedHead = lines.slice(0, 5).join("\n");

			const midSuffix = await tool.execute("mid-suffix", { path: `${filePath}:330-370:raw` });
			const midPrefix = await tool.execute("mid-prefix", { path: `${filePath}:raw:330-370` });
			const headSuffix = await tool.execute("head-suffix", { path: `${filePath}:1-5:raw` });
			const headPrefix = await tool.execute("head-prefix", { path: `${filePath}:raw:1-5` });
			const single = await tool.execute("single", { path: `${filePath}:330-330:raw` });

			expect(textOf(midSuffix)).toBe(expectedMid);
			expect(textOf(midPrefix)).toBe(expectedMid);
			expect(midSuffix.details?.truncation).toBeUndefined();
			expect(midSuffix.details?.displayContent).toEqual({ text: expectedMid, startLine: 330 });

			expect(textOf(headSuffix)).toBe(expectedHead);
			expect(textOf(headPrefix)).toBe(expectedHead);
			expect(headSuffix.details?.truncation).toBeUndefined();
			expect(headSuffix.details?.displayContent).toEqual({ text: expectedHead, startLine: 1 });

			expect(textOf(single)).toBe("log 330");
			expect(single.details?.displayContent).toEqual({ text: "log 330", startLine: 330 });
		});

		it("preserves :raw alone and open-ended :A-:raw reading to EOF past default line limit", async () => {
			const lines = makeLines(2500, "row");
			const source = `${lines.join("\n")}\n`;
			const filePath = path.join(tmpDir, "many.log");
			await Bun.write(filePath, source);

			const tool = new ReadTool(createSession(tmpDir));
			const fullRaw = await tool.execute("full-raw", { path: `${filePath}:raw` });
			const openDash = await tool.execute("open-dash", { path: `${filePath}:2495-:raw` });
			const openDashPrefix = await tool.execute("open-dash-prefix", { path: `${filePath}:raw:2495-` });
			const openBare = await tool.execute("open-bare", { path: `${filePath}:10-:raw` });

			expect(textOf(fullRaw)).toBe(source);
			expect(fullRaw.details?.truncation).toBeUndefined();

			const expectedTail = `${lines.slice(2494).join("\n")}\n`;
			expect(textOf(openDash)).toBe(expectedTail);
			expect(textOf(openDashPrefix)).toBe(expectedTail);
			expect(textOf(openBare)).toBe(`${lines.slice(9).join("\n")}\n`);
		});

		it("handles :A+N:raw and :raw:A+N exactly", async () => {
			const lines = makeLines(50);
			const filePath = path.join(tmpDir, "plus.txt");
			await Bun.write(filePath, `${lines.join("\n")}\n`);

			const tool = new ReadTool(createSession(tmpDir));
			const expected = lines.slice(9, 14).join("\n");

			expect(textOf(await tool.execute("plus-suffix", { path: `${filePath}:10+5:raw` }))).toBe(expected);
			expect(textOf(await tool.execute("plus-prefix", { path: `${filePath}:raw:10+5` }))).toBe(expected);
		});

		it("handles multiple raw ranges (disjoint, overlapping, and +count)", async () => {
			const lines = makeLines(50);
			const filePath = path.join(tmpDir, "multi.txt");
			await Bun.write(filePath, `${lines.join("\n")}\n`);

			const tool = new ReadTool(createSession(tmpDir));

			const disjoint = textOf(await tool.execute("disjoint", { path: `${filePath}:3-5,20-22:raw` }));
			const disjointPrefix = textOf(await tool.execute("disjoint-prefix", { path: `${filePath}:raw:3-5,20-22` }));
			const expectedDisjoint = `${lines.slice(2, 5).join("\n")}\n\n…\n\n${lines.slice(19, 22).join("\n")}`;
			expect(disjoint).toBe(expectedDisjoint);
			expect(disjointPrefix).toBe(expectedDisjoint);

			// Overlapping ranges collapse to one range and must still honor the merged end line.
			const merged = textOf(await tool.execute("merged", { path: `${filePath}:3-5,5-7:raw` }));
			expect(merged).toBe(lines.slice(2, 7).join("\n"));

			const plusMulti = textOf(await tool.execute("plus-multi", { path: `${filePath}:2+2,10+2:raw` }));
			expect(plusMulti).toBe(`${lines.slice(1, 3).join("\n")}\n\n…\n\n${lines.slice(9, 11).join("\n")}`);
		});

		it("preserves CRLF, missing final newline, and end past EOF cleanly", async () => {
			const crlfFile = path.join(tmpDir, "crlf.txt");
			const crlfSource = "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n";
			await Bun.write(crlfFile, crlfSource);

			const noNewlineFile = path.join(tmpDir, "no-eof-nl.txt");
			await Bun.write(noNewlineFile, "alpha\nbeta\ngamma\ndelta");

			const withNewlineFile = path.join(tmpDir, "with-eof-nl.txt");
			await Bun.write(withNewlineFile, "alpha\nbeta\ngamma\n");

			const tool = new ReadTool(createSession(tmpDir));

			expect(textOf(await tool.execute("crlf-range", { path: `${crlfFile}:2-4:raw` }))).toBe(
				"two\r\nthree\r\nfour\r",
			);
			expect(textOf(await tool.execute("crlf-prefix", { path: `${crlfFile}:raw:2-4` }))).toBe(
				"two\r\nthree\r\nfour\r",
			);
			expect(textOf(await tool.execute("crlf-full", { path: `${crlfFile}:raw` }))).toBe(crlfSource);

			expect(textOf(await tool.execute("no-nl-mid", { path: `${noNewlineFile}:2-3:raw` }))).toBe("beta\ngamma");
			expect(textOf(await tool.execute("no-nl-end", { path: `${noNewlineFile}:2-4:raw` }))).toBe(
				"beta\ngamma\ndelta",
			);
			expect(textOf(await tool.execute("no-nl-past", { path: `${noNewlineFile}:3-99:raw` }))).toBe("gamma\ndelta");
			expect(textOf(await tool.execute("no-nl-oob", { path: `${noNewlineFile}:5-10:raw` }))).toContain(
				"Line 5 is beyond end of file (4 lines total)",
			);

			expect(textOf(await tool.execute("with-nl-mid", { path: `${withNewlineFile}:2-3:raw` }))).toBe("beta\ngamma");
			expect(textOf(await tool.execute("with-nl-past", { path: `${withNewlineFile}:2-99:raw` }))).toBe(
				"beta\ngamma\n",
			);
		});

		it("honors bounded raw ranges under explicit directional truncation (last / both)", async () => {
			const lines = makeLines(40);
			const filePath = path.join(tmpDir, "dir.txt");
			await Bun.write(filePath, `${lines.join("\n")}\n`);

			const tool = new ReadTool(createSession(tmpDir));
			const expected = lines.slice(9, 14).join("\n");

			expect(textOf(await tool.execute("dir-last", { path: `${filePath}:10-14:raw`, truncation: "last" }))).toBe(
				expected,
			);
			expect(textOf(await tool.execute("dir-both", { path: `${filePath}:10-14:raw`, truncation: "both" }))).toBe(
				expected,
			);
		});
	});

	describe("other raw read paths (ACP bridge, archives, documents, notebooks, internal URLs, web URLs)", () => {
		it("returns exact bounded raw lines through ACP bridge", async () => {
			const lines = makeLines(20, "buf");
			const source = `${lines.join("\n")}\n`;
			const filePath = path.join(tmpDir, "bridge.txt");
			await Bun.write(filePath, "disk-ignored\n");
			const bridge: ClientBridge = {
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			};

			const tool = new ReadTool(createSession(tmpDir, { bridge }));
			expect(textOf(await tool.execute("bridge-raw", { path: `${filePath}:4-6:raw` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("bridge-raw-prefix", { path: `${filePath}:raw:4-6` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("bridge-raw-plus", { path: `${filePath}:4+3:raw` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
		});

		it("returns exact bounded raw lines from archive members", async () => {
			const lines = makeLines(20, "arc");
			const archivePath = path.join(tmpDir, "bundle.tar.gz");
			await Bun.write(
				archivePath,
				await new Bun.Archive({ "docs/app.log": `${lines.join("\n")}\n` }, { compress: "gzip" }).bytes(),
			);

			const tool = new ReadTool(createSession(tmpDir));
			expect(textOf(await tool.execute("arc-range", { path: `${archivePath}:docs/app.log:4-6:raw` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("arc-prefix", { path: `${archivePath}:docs/app.log:raw:4-6` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("arc-plus", { path: `${archivePath}:docs/app.log:4+3:raw` }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("arc-multi", { path: `${archivePath}:docs/app.log:2-3,10-11:raw` }))).toBe(
				`${lines.slice(1, 3).join("\n")}\n\n…\n\n${lines.slice(9, 11).join("\n")}`,
			);
		});

		it("returns exact bounded raw lines from converted documents and notebooks", async () => {
			const docLines = makeLines(20, "doc");
			const pdfPath = path.join(tmpDir, "spec.pdf");
			await Bun.write(pdfPath, "%PDF-1.4 dummy");
			vi.spyOn(markit, "convertFileWithMarkit").mockResolvedValue({
				ok: true,
				content: docLines.join("\n"),
			});

			const nbPath = path.join(tmpDir, "demo.ipynb");
			const nbJson = JSON.stringify(
				{
					nbformat: 4,
					nbformat_minor: 5,
					metadata: {},
					cells: [{ cell_type: "code", metadata: {}, source: ["print(1)\n"], outputs: [] }],
				},
				null,
				2,
			);
			const nbLines = nbJson.split("\n");
			await Bun.write(nbPath, nbJson);

			const tool = new ReadTool(createSession(tmpDir));

			expect(textOf(await tool.execute("doc-range", { path: `${pdfPath}:4-6:raw` }))).toBe(
				docLines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("doc-prefix", { path: `${pdfPath}:raw:4-6` }))).toBe(
				docLines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("doc-multi", { path: `${pdfPath}:2-3,10-11:raw` }))).toBe(
				`${docLines.slice(1, 3).join("\n")}\n\n…\n\n${docLines.slice(9, 11).join("\n")}`,
			);

			expect(textOf(await tool.execute("nb-raw-range", { path: `${nbPath}:2-4:raw` }))).toBe(
				nbLines.slice(1, 4).join("\n"),
			);
			expect(textOf(await tool.execute("nb-raw-prefix", { path: `${nbPath}:raw:2-4` }))).toBe(
				nbLines.slice(1, 4).join("\n"),
			);
		});

		it("returns exact bounded raw lines from internal URLs", async () => {
			const lines = makeLines(12, "art");
			const router = InternalUrlRouter.instance();
			vi.spyOn(router, "resolve").mockResolvedValue({
				url: "artifact://9",
				sourcePath: path.join(tmpDir, "artifacts", "9.log"),
				content: `${lines.join("\n")}\n`,
				contentType: "text/plain",
			});

			const tool = new ReadTool(createSession(tmpDir));
			expect(textOf(await tool.execute("int-single", { path: "artifact://9:4-4:raw" }))).toBe("art 4");
			expect(textOf(await tool.execute("int-range", { path: "artifact://9:4-6:raw" }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("int-prefix", { path: "artifact://9:raw:4-6" }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("int-plus", { path: "artifact://9:4+3:raw" }))).toBe(
				lines.slice(3, 6).join("\n"),
			);
			expect(textOf(await tool.execute("int-multi", { path: "artifact://9:2-3,9-10:raw" }))).toBe(
				`${lines.slice(1, 3).join("\n")}\n\n…\n\n${lines.slice(8, 10).join("\n")}`,
			);
		});

		it("parses and returns exact bounded raw lines from web URLs without breaking host:port", async () => {
			expect(parseReadUrlTarget("https://example.com/page:7-8:raw")).toEqual({
				path: "https://example.com/page",
				raw: true,
				offset: 7,
				limit: 2,
				ranges: [{ startLine: 7, endLine: 8 }],
			});
			expect(parseReadUrlTarget("https://example.com/page:raw:7-8")).toEqual({
				path: "https://example.com/page",
				raw: true,
				offset: 7,
				limit: 2,
				ranges: [{ startLine: 7, endLine: 8 }],
			});
			expect(parseReadUrlTarget("https://example.com/page:7+2:raw")).toEqual({
				path: "https://example.com/page",
				raw: true,
				offset: 7,
				limit: 2,
				ranges: [{ startLine: 7, endLine: 8 }],
			});
			expect(parseReadUrlTarget("https://example.com/page:7-:raw")).toEqual({
				path: "https://example.com/page",
				raw: true,
				offset: 7,
				limit: undefined,
				ranges: [{ startLine: 7, endLine: undefined }],
			});
			expect(parseReadUrlTarget("http://127.0.0.1:41234:raw")).toEqual({
				path: "http://127.0.0.1:41234",
				raw: true,
			});
			expect(parseReadUrlTarget("http://127.0.0.1:41234/page:7-8:raw")).toEqual({
				path: "http://127.0.0.1:41234/page",
				raw: true,
				offset: 7,
				limit: 2,
				ranges: [{ startLine: 7, endLine: 8 }],
			});

			const pageUrl = "https://8.8.8.8/raw-range-test";
			const bodyLines = ["<l1>one</l1>", "<l2>two</l2>", "<l3>three</l3>", "<l4>four</l4>", "<l5>five</l5>"];
			const loadPageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => {
				if (requestedUrl !== pageUrl) throw new Error(`Unexpected URL: ${requestedUrl}`);
				return {
					ok: true,
					status: 200,
					contentType: "text/html",
					finalUrl: pageUrl,
					content: bodyLines.join("\n"),
				};
			});

			const tool = new ReadTool(createSession(tmpDir));
			// Preamble has 6 lines (URL, Content-Type, Method, blank, ---, blank), so body starts at line 7.
			const suffixRes = await tool.execute("url-raw-suffix", { path: `${pageUrl}:8-9:raw` });
			const prefixRes = await tool.execute("url-raw-prefix", { path: `${pageUrl}:raw:8-9` });
			const multiRes = await tool.execute("url-raw-multi", { path: `${pageUrl}:7-7,10-11:raw` });

			expect(loadPageSpy).toHaveBeenCalledWith(pageUrl, expect.anything());
			expect(suffixRes.details?.method).toBe("raw");
			expect(textOf(suffixRes)).toBe("<untrusted-content>\n<l2>two</l2>\n<l3>three</l3>\n</untrusted-content>");
			expect(textOf(prefixRes)).toBe("<untrusted-content>\n<l2>two</l2>\n<l3>three</l3>\n</untrusted-content>");
			expect(textOf(multiRes)).toBe(
				"<untrusted-content>\n<l1>one</l1>\n\n…\n\n<l4>four</l4>\n<l5>five</l5>\n</untrusted-content>",
			);
		});
	});

	describe("byte limits, truncation notices, and secret masking", () => {
		it("still applies collector byte cap and raw truncation notice when a bounded raw range exceeds 2 MiB", async () => {
			const filePath = path.join(tmpDir, "huge.log");
			const payload = "x".repeat(200);
			const lines = Array.from({ length: 15_000 }, (_, i) => `L${i + 1} ${payload}`);
			await Bun.write(filePath, `${lines.join("\n")}\n`);

			const tool = new ReadTool(createSession(tmpDir));
			const headCapped = await tool.execute("huge-head", { path: `${filePath}:10-14000:raw` });
			expect(headCapped.details?.truncation?.truncated).toBe(true);
			expect(headCapped.details?.truncation?.truncatedBy).toBe("bytes");
			expect(textOf(headCapped)).toContain("L10 ");
			expect(textOf(headCapped)).not.toContain("L9 ");
			expect(textOf(headCapped)).toContain("[Raw read capped at ");

			const tailCapped = await tool.execute("huge-tail", {
				path: `${filePath}:10-14000:raw`,
				truncation: "last",
			});
			expect(tailCapped.details?.truncation?.truncated).toBe(true);
			expect(textOf(tailCapped)).toContain("L14000 ");
			expect(textOf(tailCapped)).not.toContain("L14001 ");
			expect(textOf(tailCapped)).toContain("[Raw read capped at ");
			expect(textOf(tailCapped)).toContain("retained last bytes");
		});

		it("still applies wrapper inline byte limit spill and secret masking on bounded raw ranges", async () => {
			const secretValue = "sk-raw-range-secret-9143-abcdef";
			const lines = Array.from({ length: 60 }, (_, i) =>
				i === 29 ? `line ${i + 1} token=${secretValue} ${"z".repeat(40)}` : `line ${i + 1} ${"y".repeat(80)}`,
			);
			const filePath = path.join(tmpDir, "secrets.log");
			await Bun.write(filePath, `${lines.join("\n")}\n`);
			await Bun.write(path.join(tmpDir, ".gjc", "secrets.yml"), `- type: plain\n  content: "${secretValue}"\n`);

			const settings = Settings.isolated({
				"read.summarize.enabled": false,
				"secrets.enabled": true,
				"tools.maxInlineResultBytes": 1,
				"tools.readArtifactSpillThreshold": 1,
			});
			const cwdSpy = vi.spyOn(settings, "getCwd").mockReturnValue(tmpDir);
			const agentSpy = vi.spyOn(settings, "getAgentDir").mockReturnValue(path.join(tmpDir, "agent"));
			const manager = SessionManager.inMemory();
			const saveSpy = vi.spyOn(manager, "saveArtifact").mockRejectedValue(new Error("offline"));
			try {
				const wrapped = wrapToolWithMetaNotice(new ReadTool(createSession(tmpDir, { settings })));
				const masked = await wrapped.execute(
					"secret-raw",
					{ path: `${filePath}:10-30:raw` },
					undefined,
					undefined,
					{
						settings,
						sessionManager: createReadonlySessionManager(manager),
					} as AgentToolContext,
				);
				const maskedText = textOf(masked);
				expect(maskedText).not.toContain(secretValue);
				expect(maskedText).toContain("[REDACTED]");
				expect(maskedText).not.toContain("line 9 ");
				expect(maskedText).not.toContain("line 31 ");
				expect(Buffer.byteLength(maskedText, "utf-8")).toBeLessThanOrEqual(1024);

				// Also verify outbound secret obfuscation over an inline bounded raw result.
				const inlineRaw = await new ReadTool(createSession(tmpDir)).execute("inline-secret-raw", {
					path: `${filePath}:29-31:raw`,
				});
				const obfuscator = createSecretObfuscator([{ type: "plain", content: secretValue }]);
				const [obfuscated] = obfuscateMessages(obfuscator, [
					{
						role: "toolResult",
						toolCallId: "inline-secret-raw",
						toolName: "read",
						content: inlineRaw.content,
						isError: false,
						timestamp: Date.now(),
					},
				]);
				const obfuscatedText =
					obfuscated?.role === "toolResult"
						? obfuscated.content
								.filter(c => c.type === "text")
								.map(c => c.text)
								.join("\n")
						: "";
				expect(obfuscatedText).not.toContain(secretValue);
				expect(obfuscatedText).toContain("line 29 ");
				expect(obfuscatedText).toContain("line 30 token=");
				expect(obfuscatedText).toContain("line 31 ");
				expect(obfuscatedText).not.toContain("line 28 ");
				expect(obfuscatedText).not.toContain("line 32 ");

				// Verify inline byte limit spills a bounded raw range cleanly with a notice and exact bounds.
				const spillFile = path.join(tmpDir, "spill.log");
				await Bun.write(
					spillFile,
					Array.from({ length: 100 }, (_, i) => `spill-${i + 1} ${"y".repeat(60)}`).join("\n"),
				);
				const spillSettings = Settings.isolated({
					"read.summarize.enabled": false,
					"tools.maxInlineResultBytes": 1,
					"tools.readArtifactSpillThreshold": 1,
				});
				const spillManager = SessionManager.create(tmpDir, path.join(tmpDir, "sessions"));
				try {
					const spillTool = wrapToolWithMetaNotice(
						new ReadTool(createSession(tmpDir, { settings: spillSettings })),
					);
					const spilled = await spillTool.execute(
						"spill-raw",
						{ path: `${spillFile}:10-60:raw` },
						undefined,
						undefined,
						{
							settings: spillSettings,
							sessionManager: createReadonlySessionManager(spillManager),
						} as AgentToolContext,
					);
					const artifactId = spilled.details?.meta?.truncation?.artifactId;
					expect(artifactId).toBeDefined();
					expect(textOf(spilled)).toContain("artifact://");
					const artifactPath = await spillManager.getArtifactPath(artifactId ?? "");
					expect(artifactPath).not.toBeNull();
					const artifactBody = await Bun.file(artifactPath ?? "").text();
					expect(artifactBody).toStartWith("spill-10 ");
					expect(artifactBody).toEndWith(`spill-60 ${"y".repeat(60)}`);
					expect(artifactBody).not.toContain("spill-9 ");
					expect(artifactBody).not.toContain("spill-61 ");
				} finally {
					await spillManager.close();
				}
			} finally {
				saveSpy.mockRestore();
				cwdSpy.mockRestore();
				agentSpy.mockRestore();
				await manager.close();
			}
		});
	});
});
