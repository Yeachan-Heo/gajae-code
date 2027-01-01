import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ClientBridge } from "@gajae-code/coding-agent/session/client-bridge";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import {
	formatTruncationFooter,
	stripOutputNotice,
	wrapToolWithMetaNotice,
} from "@gajae-code/coding-agent/tools/output-meta";
import type { ReadToolDetails } from "@gajae-code/coding-agent/tools/read";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";

function textOutput(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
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

function createSession(cwd: string, bridge?: ClientBridge): ToolSession {
	const settings = Settings.isolated();
	// Disable structural summarization so multi-range tests assert raw line content
	// regardless of language heuristics.
	settings.set("read.summarize.enabled", false);
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings,
		getClientBridge: bridge ? () => bridge : undefined,
	};
}

function makeNumberedContent(lines: number): string {
	return Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n");
}

function makeWideContent(lines: number): string[] {
	return Array.from({ length: lines }, (_, index) => `${index + 1}|${"x".repeat(1200)}`);
}

describe("read tool multi-range selector", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-multi-range-test-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("returns both ranges separated by an elision marker", async () => {
		const filePath = path.join(tmpDir, "numbered.txt");
		await fs.writeFile(filePath, makeNumberedContent(50));

		const tool = new ReadTool(createSession(tmpDir));
		const result = await tool.execute("call-multi", { path: `${filePath}:3-5,20-22` });
		const text = textOutput(result);

		expect(text).toContain("line 3");
		expect(text).toContain("line 4");
		expect(text).toContain("line 5");
		expect(text).toContain("line 20");
		expect(text).toContain("line 21");
		expect(text).toContain("line 22");
		// Lines between the ranges must be elided
		expect(text).not.toContain("line 10");
		expect(text).not.toContain("line 19");
		// Separator marker is present between blocks
		expect(text).toContain("…");
	});

	it("merges overlapping ranges into a single contiguous block", async () => {
		const filePath = path.join(tmpDir, "numbered.txt");
		await fs.writeFile(filePath, makeNumberedContent(20));

		const tool = new ReadTool(createSession(tmpDir));
		// 3-7 and 6-9 overlap → merged into 3-9 (collapses to a single-range read).
		const result = await tool.execute("call-merge", { path: `${filePath}:3-7,6-9` });
		const text = textOutput(result);

		// All lines from the merged range present
		for (const i of [3, 4, 5, 6, 7, 8, 9]) {
			expect(text).toContain(`line ${i}\n`);
		}
		// No separator because ranges merged into one contiguous block
		expect(text).not.toContain("…");
	});

	it("sorts ranges in ascending order regardless of user order", async () => {
		const filePath = path.join(tmpDir, "numbered.txt");
		await fs.writeFile(filePath, makeNumberedContent(50));

		const tool = new ReadTool(createSession(tmpDir));
		const result = await tool.execute("call-sort", { path: `${filePath}:30-32,5-7` });
		const text = textOutput(result);

		const indexEarly = text.indexOf("line 5");
		const indexLate = text.indexOf("line 30");
		expect(indexEarly).toBeGreaterThanOrEqual(0);
		expect(indexLate).toBeGreaterThan(indexEarly);
	});

	it("surfaces an inline notice when a range is past EOF", async () => {
		const filePath = path.join(tmpDir, "small.txt");
		await fs.writeFile(filePath, makeNumberedContent(10));

		const tool = new ReadTool(createSession(tmpDir));
		const result = await tool.execute("call-oob", { path: `${filePath}:3-5,999-1000` });
		const text = textOutput(result);

		expect(text).toContain("line 3");
		expect(text).toContain("line 5");
		expect(text).toContain("Range 999-1000 is beyond end of file (10 lines total); skipped");
	});

	it("supports the +count syntax in multi-range", async () => {
		const filePath = path.join(tmpDir, "numbered.txt");
		await fs.writeFile(filePath, makeNumberedContent(30));

		const tool = new ReadTool(createSession(tmpDir));
		const result = await tool.execute("call-plus", { path: `${filePath}:2+2,20+2` });
		const text = textOutput(result);

		expect(text).toContain("line 2");
		expect(text).toContain("line 3");
		expect(text).toContain("line 20");
		expect(text).toContain("line 21");
		expect(text).not.toContain("line 4");
		expect(text).not.toContain("line 19");
	});

	it("rejects multi-range selectors on directories", async () => {
		const tool = new ReadTool(createSession(tmpDir));
		await expect(tool.execute("call-dir", { path: `${tmpDir}:1-2,5-6` })).rejects.toThrow(
			/Multi-range line selectors are not supported for directory listings/,
		);
	});

	it("routes multi-range reads through the ACP bridge when available", async () => {
		const filePath = path.join(tmpDir, "disk.txt");
		await fs.writeFile(filePath, "disk one\ndisk two\ndisk three\ndisk four\ndisk five\n");
		const bridgeText = "bridge one\nbridge two\nbridge three\nbridge four\nbridge five\n";
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeText,
		};

		const tool = new ReadTool(createSession(tmpDir, bridge));
		const result = await tool.execute("call-bridge", { path: `${filePath}:1-2,4-5` });
		const text = textOutput(result);

		expect(text).toContain("bridge one");
		expect(text).toContain("bridge two");
		expect(text).toContain("bridge four");
		expect(text).toContain("bridge five");
		expect(text).not.toContain("bridge three");
		expect(text).not.toContain("disk");
	});

	it("keeps disk and ACP directional windows and caches byte-identical", async () => {
		const sourceLines = makeWideContent(300);
		const source = sourceLines.join("\n");
		const filePath = path.join(tmpDir, "wide.txt");
		await fs.writeFile(filePath, source);
		for (const truncation of [undefined, "head", "last", "both"] as const) {
			const diskSession = createSession(tmpDir);
			diskSession.settings.set("readLineNumbers", true);
			const bridgeSession = createSession(tmpDir, {
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			});
			bridgeSession.settings.set("readLineNumbers", true);
			const request = {
				path: `${filePath}:10-20,50-200`,
				...(truncation === undefined ? {} : { truncation }),
			} as { path: string; truncation?: "head" | "last" | "both" };
			const diskResult = await new ReadTool(diskSession).execute("disk-direction", request);
			const bridgeResult = await new ReadTool(bridgeSession).execute("bridge-direction", request);
			expect(textOutput(bridgeResult)).toBe(textOutput(diskResult));
			expect(bridgeResult.details?.meta?.truncation).toEqual(diskResult.details?.meta?.truncation);
			expect(textOutput(diskResult)).toContain(`10|10|${"x".repeat(20)}`);
			if (truncation === "last" || truncation === "both")
				expect(textOutput(diskResult)).toContain(`200|200|${"x".repeat(20)}`);
			else expect(textOutput(diskResult)).not.toContain(`200|200|${"x".repeat(20)}`);
			if (truncation === "last") expect(textOutput(diskResult)).not.toContain(`50|50|${"x".repeat(20)}`);
			else expect(textOutput(diskResult)).toContain(`50|50|${"x".repeat(20)}`);
		}
	});

	it("marks multi-range output non-spillable when any block ends in a partial line", async () => {
		const filePath = path.join(tmpDir, "partial-block.txt");
		const source = ["short", "Z".repeat(60_000), "middle", "last"].join("\n");
		await fs.writeFile(filePath, source);

		for (const session of [
			createSession(tmpDir),
			createSession(tmpDir, {
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			}),
		]) {
			const result = await new ReadTool(session).execute("partial-block", {
				path: `${filePath}:1-2,4-4`,
				truncation: "both",
			});

			expect(result.details?.spillEligible).toBe(false);
		}
	});

	it("discloses partial multi-range segments without anchors across disk, ACP, and archive reads", async () => {
		const source = ["alpha", "Z".repeat(60_000), "gamma", "delta"].join("\n");
		const filePath = path.join(tmpDir, "partial-disclosure.txt");
		await fs.writeFile(filePath, source);
		const archivePath = path.join(tmpDir, "partial-disclosure.tar.gz");
		await fs.writeFile(
			archivePath,
			await new Bun.Archive({ "docs/partial-disclosure.txt": source }, { compress: "gzip" }).bytes(),
		);

		const diskSession = createSession(tmpDir);
		const acpSession = createSession(tmpDir, {
			capabilities: { readTextFile: true },
			readTextFile: async () => source,
		});
		const archiveSession = createSession(tmpDir);
		const cases = [
			{ name: "disk", session: diskSession, path: `${filePath}:1-2,4-4` },
			{ name: "ACP", session: acpSession, path: `${filePath}:1-2,4-4` },
			{ name: "archive", session: archiveSession, path: `${archivePath}:docs/partial-disclosure.txt:1-2,4-4` },
		] as const;

		for (const testCase of cases) {
			const result = await new ReadTool(testCase.session).execute(`partial-${testCase.name}`, {
				path: testCase.path,
				truncation: "both",
			});
			const text = textOutput(result);
			expect(text).toContain("Showing last");
			expect(text).toContain("delta");
			expect(text).not.toContain("0 lines elided");
			expect(text).not.toContain("omitted lines 2-1");
			const omittedRange = /omitted lines (\d+)-(\d+)/.exec(text);
			expect(omittedRange === null || Number(omittedRange[1]) <= Number(omittedRange[2])).toBe(true);
			const partialLine = text.split("\n").find(line => line.startsWith("Z"));
			expect(partialLine).toBeDefined();
			expect(partialLine).not.toMatch(/^\d+\|/);
			expect(text).not.toMatch(/^\d+[a-z]{2}\|Z/m);
			expect(result.details?.meta?.limits?.columnTruncated?.maxColumn).toBe(768);
			expect(result.details?.spillEligible).toBe(false);
			expect(text).toContain("omitted leading bytes of source line 2");
			expect(text).toContain(":2-2 to continue");
			expect(text).not.toContain(":2-2:raw to continue");
			const partialMeta = result.details?.meta?.truncation;
			expect(partialMeta?.partialLine).toEqual({
				line: 2,
				bytes: expect.any(Number),
				sourceBytes: 60_000,
			});
			expect(partialMeta?.partialLine?.bytes).toBeGreaterThan(0);
			expect(partialMeta?.elidedBytes).toBeGreaterThan(0);
		}
	});

	it("discloses both whole-line and partial-line omissions in capped multi-range blocks", async () => {
		const source = [
			...Array.from({ length: 9 }, (_, index) => `line ${index + 1}`),
			"Z".repeat(60_000),
			"line 11",
			"line 12",
		].join("\n");
		const filePath = path.join(tmpDir, "partial-and-middle.txt");
		await fs.writeFile(filePath, source);
		const result = await new ReadTool(createSession(tmpDir)).execute("partial-and-middle", {
			path: `${filePath}:1-10,12-12`,
			truncation: "both",
		});
		const text = textOutput(result);
		const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
		expect(omitted).not.toBeNull();
		expect(Number(omitted![1])).toBeLessThanOrEqual(Number(omitted![2]));
		expect(text).toContain(`omitted source lines ${omitted![1]}-${omitted![2]} and leading bytes of line 10`);
		expect(text).toContain(`${filePath}:${omitted![1]}-${omitted![2]} to continue`);
		expect(text).toContain(`re-read ${filePath}:10-10 for line 10`);
		const meta = result.details?.meta?.truncation;
		expect(meta?.partialLine).toEqual({
			line: 10,
			bytes: expect.any(Number),
			sourceBytes: 60_000,
		});
		expect(meta?.elidedLines).toBeGreaterThan(0);
		expect(meta?.elidedBytes).toBeGreaterThan(34_000);
	});

	it("discloses line-cap omissions and carries truncation metadata for local multi-range reads", async () => {
		const filePath = path.join(tmpDir, "cap-lines.txt");
		const lines = Array.from({ length: 6000 }, (_, index) => `line ${index + 1}`);
		await fs.writeFile(filePath, lines.join("\n"));
		const tool = new ReadTool(createSession(tmpDir));

		for (const raw of [false, true]) {
			for (const truncation of ["head", "last", "both"] as const) {
				const result = await tool.execute(`cap-${raw}-${truncation}`, {
					path: `${filePath}:1-4000,5000-5001${raw ? ":raw" : ""}`,
					truncation,
				});
				const text = textOutput(result);
				const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
				expect(omitted).not.toBeNull();
				const [, start, end] = omitted!;
				expect(text).toContain(`${filePath}:${start}-${end}${raw ? ":raw" : ""} to continue`);
				if (truncation === "head") {
					expect(start).toBe("3001");
					expect(end).toBe("4000");
					// The local example from issue #9153: lines 3001-4000 must be disclosed.
					expect(text).not.toContain("line 3001\n");
				}
				if (truncation === "last") {
					expect(start).toBe("1");
					expect(end).toBe("1000");
				}
				expect(text).toContain("line 5000");
				const meta = result.details?.meta?.truncation;
				expect(meta).toBeDefined();
				expect(meta?.direction).toBe(truncation === "both" ? "middle" : truncation === "last" ? "tail" : "head");
				expect(meta?.truncatedBy).toBe(truncation === "both" ? "middle" : "lines");
				expect(meta?.totalLines).toBe(4002);
				expect(meta?.outputLines).toBeLessThan(meta?.totalLines ?? 0);
				if (truncation === "both") {
					expect(meta?.elidedLines).toBe(1000);
					expect(meta?.elidedBytes).toBeGreaterThan(0);
				}
			}
		}
	});

	it("leaves multi-range blocks of exactly 3000 lines unchanged", async () => {
		const filePath = path.join(tmpDir, "exact-3000.txt");
		const lines = Array.from({ length: 3500 }, (_, index) => `line ${index + 1}`);
		const source = lines.join("\n");
		await fs.writeFile(filePath, source);
		const expectedRaw = `${lines.slice(0, 3000).join("\n")}\n\n…\n\n${lines.slice(3199, 3202).join("\n")}`;
		for (const session of [
			createSession(tmpDir),
			createSession(tmpDir, {
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			}),
		]) {
			for (const raw of [false, true]) {
				const result = await new ReadTool(session).execute(`exact-3000-${raw}`, {
					path: `${filePath}:1-3000,3200-3202${raw ? ":raw" : ""}`,
				});
				const text = textOutput(result);
				if (raw) expect(text).toBe(expectedRaw);
				expect(text).not.toContain("capped");
				expect(result.details?.meta?.truncation).toBeUndefined();
			}
		}
	});

	it("discloses byte-cap omissions across local, ACP, and archive multi-range reads", async () => {
		const sourceLines = Array.from({ length: 400 }, (_, index) => `wide ${index + 1} ${"x".repeat(600)}`);
		const source = sourceLines.join("\n");
		const filePath = path.join(tmpDir, "cap-wide.txt");
		const archivePath = path.join(tmpDir, "cap-wide.tar.gz");
		await fs.writeFile(filePath, source);
		await fs.writeFile(
			archivePath,
			await new Bun.Archive({ "docs/cap-wide.txt": source }, { compress: "gzip" }).bytes(),
		);
		const routes = [
			{ name: "local", session: createSession(tmpDir), selector: filePath },
			{
				name: "acp",
				session: createSession(tmpDir, {
					capabilities: { readTextFile: true },
					readTextFile: async () => source,
				}),
				selector: filePath,
			},
			{
				name: "archive",
				session: createSession(tmpDir),
				selector: `${archivePath}:docs/cap-wide.txt`,
			},
		] as const;

		for (const route of routes) {
			const tool = new ReadTool(route.session);
			for (const raw of [false, true]) {
				for (const truncation of ["head", "last", "both"] as const) {
					const result = await tool.execute(`wide-${route.name}-${raw}-${truncation}`, {
						path: `${route.selector}:1-300,350-352${raw ? ":raw" : ""}`,
						truncation,
					});
					const text = textOutput(result);
					const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
					expect(omitted).not.toBeNull();
					const [, start, end] = omitted!;
					expect(text).toContain(`${route.selector}:${start}-${end}${raw ? ":raw" : ""} to continue`);
					const meta = result.details?.meta?.truncation;
					expect(meta).toBeDefined();
					expect(meta?.totalLines).toBe(303);
					expect(meta?.maxBytes).toBe(300 * 512);
					expect(meta?.truncatedBy).toBe(truncation === "both" ? "middle" : "bytes");
					if (truncation === "both") {
						const marker = /\[… ([\d,]+) lines? elided/.exec(text);
						expect(marker).not.toBeNull();
						expect(meta?.elidedLines).toBe(Number(marker![1].replaceAll(",", "")));
						expect(meta?.elidedBytes).toBeGreaterThan(0);
					}
				}
			}
		}
	});

	it("matches local head open-ended multi-range byte totals with ACP", async () => {
		const lines = Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`);
		const source = lines.join("\n");
		const filePath = path.join(tmpDir, "open-ended.txt");
		await fs.writeFile(filePath, source);
		const sessions = [
			createSession(tmpDir),
			createSession(tmpDir, {
				capabilities: { readTextFile: true },
				readTextFile: async () => source,
			}),
		] as const;
		for (const raw of [false, true]) {
			const metas = [];
			for (const session of sessions) {
				const result = await new ReadTool(session).execute(`open-ended-${raw}`, {
					path: `${filePath}:1-2,5${raw ? ":raw" : ""}`,
					truncation: "head",
				});
				const text = textOutput(result);
				const omitted = /omitted source lines (\d+)-(\d+)/.exec(text);
				expect(omitted).not.toBeNull();
				expect(omitted![1]).toBe("305");
				expect(omitted![2]).toBe("1000");
				const meta = result.details?.meta?.truncation;
				expect(meta).toBeDefined();
				metas.push(meta);
			}
			expect(metas[0]?.totalLines).toBe(998);
			expect(metas[0]?.totalBytes).toBe(metas[1]?.totalBytes);
			expect(metas[0]?.totalBytes).toBeGreaterThan(Buffer.byteLength(lines.slice(4, 304).join("\n"), "utf-8"));
		}
	});

	it("does not duplicate multi-range cap notices through output metadata wrapping", async () => {
		const filePath = path.join(tmpDir, "wrapped-cap.txt");
		const lines = Array.from({ length: 6000 }, (_, index) => `line ${index + 1}`);
		await fs.writeFile(filePath, lines.join("\n"));
		const session = createSession(tmpDir);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"wrapped-cap",
			{
				path: `${filePath}:1-4000,5000-6000`,
				truncation: "head",
			},
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		expect(text.match(/\[Range 1-4000 capped:/g)?.length).toBe(1);
		expect(text).toContain("omitted source lines 3001-4000");
		expect(text).toContain("Read artifact://");
		const meta = result.details?.meta?.truncation;
		expect(meta?.noticeOwner).toBe("body");
		expect(meta?.bodyNotice).toContain("omitted source lines 3001-4000");
		expect(meta?.artifactId).toBeDefined();
	});

	it("does not duplicate retained cap notices and stays within the inline cap", async () => {
		const filePath = path.join(tmpDir, "wrapped-retained.txt");
		const lines = Array.from({ length: 9000 }, (_, index) => `line ${index + 1}`);
		await fs.writeFile(filePath, lines.join("\n"));
		const session = createSession(tmpDir);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"wrapped-retained",
			{ path: `${filePath}:1-4000,5000-9000`, truncation: "head" },
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		expect(text.match(/\[Range 1-4000 capped:/g)?.length).toBe(1);
		expect(text.match(/\[Range 5000-9000 capped:/g)?.length).toBe(1);
		expect(text).toContain("omitted source lines 3001-4000");
		expect(text).toContain("omitted source lines 8000-9000");
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
		const meta = result.details?.meta?.truncation;
		expect(meta?.noticeOwner).toBe("body");
		expect(meta?.bodyNotice).toContain("omitted source lines 3001-4000");
		expect(meta?.bodyNotice).toContain("omitted source lines 8000-9000");
	});

	it("keeps column limits notices and inline cap when wrapping capped output", async () => {
		const filePath = path.join(tmpDir, "wrapped-columns.txt");
		const lines = Array.from({ length: 202 }, (_, index) => `wide ${index + 1} ${"x".repeat(1000)}`);
		await fs.writeFile(filePath, lines.join("\n"));
		const session = createSession(tmpDir);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"wrapped-columns",
			{ path: `${filePath}:1-200,202-202`, truncation: "head" },
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		const maxColumn = result.details?.meta?.limits?.columnTruncated?.maxColumn;
		expect(maxColumn).toBeGreaterThan(0);
		expect(text).toContain(`Some lines truncated to ${maxColumn} chars`);
		expect(text.match(/\[Range 1-200 capped:/g)?.length).toBe(1);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(12 * 1024);
	});

	it("masks secrets in carried multi-range cap notices", async () => {
		const secret = "multi-range-cap-secret-canary";
		await fs.mkdir(path.join(tmpDir, ".gjc"), { recursive: true });
		await fs.writeFile(path.join(tmpDir, ".gjc", "secrets.yml"), `- type: plain\n  content: "${secret}"\n`);
		const filePath = path.join(tmpDir, `${secret}-target.txt`);
		await fs.writeFile(filePath, makeNumberedContent(3003));
		const settings = Settings.isolated({
			"secrets.enabled": true,
			"tools.maxInlineResultBytes": 1,
			"read.summarize.enabled": false,
		});
		const cwdSpy = vi.spyOn(settings, "getCwd").mockReturnValue(tmpDir);
		const agentSpy = vi.spyOn(settings, "getAgentDir").mockReturnValue(path.join(tmpDir, "agent"));
		const session = createSession(tmpDir);
		session.settings = settings;
		try {
			const result = await wrapToolWithMetaNotice(new ReadTool(session)).execute(
				"secret-cap",
				{ path: `${filePath}:1-3001,3003-3003`, truncation: "head" },
				undefined,
				undefined,
				createContext(settings, tmpDir),
			);
			const text = textOutput(result);
			expect(text).not.toContain(secret);
			expect(result.details?.meta?.truncation?.bodyNotice).not.toContain(secret);
			expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		} finally {
			cwdSpy.mockRestore();
			agentSpy.mockRestore();
		}
	});

	it("bounds oversized carried cap notices to the inline byte cap", async () => {
		const filePath = path.join(tmpDir, "notice-cap.txt");
		await fs.writeFile(filePath, makeNumberedContent(36023));
		const settings = Settings.isolated({
			"tools.maxInlineResultBytes": 1,
			"read.summarize.enabled": false,
		});
		const session = createSession(tmpDir);
		session.settings = settings;
		const ranges = Array.from({ length: 12 }, (_, index) => `${1 + 3002 * index}-${3001 + 3002 * index}`);
		const result = await wrapToolWithMetaNotice(new ReadTool(session)).execute(
			"notice-cap",
			{ path: `${filePath}:${ranges.join(",")}`, truncation: "head" },
			undefined,
			undefined,
			createContext(settings, tmpDir),
		);
		const text = textOutput(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(1024);
		const truncation = result.details?.meta?.truncation;
		expect(truncation).toBeDefined();
		if (truncation) {
			expect(Buffer.byteLength(formatTruncationFooter(truncation) ?? "", "utf-8")).toBeLessThan(1024);
		}
	});

	it("keeps carried cap notices and artifact links available for TUI rendering", async () => {
		const filePath = path.join(tmpDir, "tui-retained.txt");
		await fs.writeFile(filePath, makeNumberedContent(9000));
		const session = createSession(tmpDir);
		const result = await wrapToolWithMetaNotice(new ReadTool(session)).execute(
			"tui-retained",
			{ path: `${filePath}:1-4000,5000-9000`, truncation: "head" },
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		const meta = result.details?.meta;
		const truncation = meta?.truncation;
		expect(truncation?.wrapperBodyNotice).toContain("omitted source lines 3001-4000");
		const stripped = stripOutputNotice(text, meta);
		expect(stripped).toContain("[Range 5000-9000 capped:");
		expect(stripped).not.toContain("[Range 1-4000 capped:");
		expect(`${stripped}\n\n${truncation?.wrapperBodyNotice}`).toContain("[Range 1-4000 capped:");
		expect(truncation ? formatTruncationFooter(truncation) : undefined).toContain("artifact://");
	});

	it("preserves body-owned partial-line cap metadata through output-meta wrapping", async () => {
		const filePath = path.join(tmpDir, "wrapped-partial.txt");
		await fs.writeFile(filePath, ["alpha", "Z".repeat(60_000), "gamma", "delta"].join("\n"));
		const session = createSession(tmpDir);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"wrapped-partial",
			{ path: `${filePath}:1-2,4-4`, truncation: "both" },
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		expect(text.match(/\[Range 1-2 capped:/g)?.length).toBe(1);
		expect(text).toContain("omitted leading bytes of source line 2");
		const meta = result.details?.meta?.truncation;
		expect(meta?.noticeOwner).toBe("body");
		expect(meta?.maxBytes).toBe(50 * 1024);
		expect(meta?.partialLine).toEqual({ line: 2, bytes: expect.any(Number), sourceBytes: 60_000 });
		expect(meta?.bodyNotice).toContain("omitted leading bytes of source line 2");
	});

	it("preserves multi-range cap notices through threshold spill", async () => {
		const filePath = path.join(tmpDir, "spilled-cap.txt");
		const lines = Array.from({ length: 9000 }, (_, index) => `line ${index + 1}`);
		await fs.writeFile(filePath, lines.join("\n"));
		const session = createSession(tmpDir);
		session.settings.set("tools.readArtifactSpillThreshold", 1);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"spilled-cap",
			{
				path: `${filePath}:1-4000,5000-9000`,
				truncation: "head",
			},
			undefined,
			undefined,
			createContext(session.settings, tmpDir),
		);
		const text = textOutput(result);
		expect(text.match(/\[Range 1-4000 capped:/g)?.length).toBe(1);
		expect(text.match(/\[Range 5000-9000 capped:/g)?.length).toBe(1);
		expect(text).toContain("omitted source lines 3001-4000");
		expect(text).toContain("omitted source lines 8000-9000");
		const meta = result.details?.meta?.truncation;
		expect(meta?.noticeOwner).toBe("body");
		expect(meta?.artifactId).toBeDefined();
		expect(meta?.bodyNotice).toContain("omitted source lines 3001-4000");
		expect(meta?.bodyNotice).toContain("omitted source lines 8000-9000");
	});

	it("applies the same directional windows to archive multi-range reads", async () => {
		const archiveLines = Array.from(
			{ length: 200 },
			(_, index) => `archive-${String(index + 1).padStart(4, "0")} ${"x".repeat(600)}`,
		);
		const archivePath = path.join(tmpDir, "fixture.tar.gz");
		await fs.writeFile(
			archivePath,
			await new Bun.Archive({ "docs/wide.txt": archiveLines.join("\n") }, { compress: "gzip" }).bytes(),
		);
		for (const truncation of ["last", "both"] as const) {
			const result = await new ReadTool(createSession(tmpDir)).execute("archive-direction", {
				path: `${archivePath}:docs/wide.txt:1-10,50-200`,
				truncation,
			});
			const text = textOutput(result);
			expect(text).toContain("archive-0001");
			expect(text).toContain("archive-0200");
			if (truncation === "last") expect(text).not.toContain("archive-0050");
			else expect(text).toContain("archive-0050");
		}
	});
});
