import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	runWithOutputRedaction,
	truncateContent,
	truncateTextWithSecretAwareness,
} from "@gajae-code/coding-agent/session/streaming-output";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { loadReadUrlCacheEntry, readUrlCacheTestHooks } from "@gajae-code/coding-agent/tools/fetch";
import { wrapToolWithMetaNotice } from "@gajae-code/coding-agent/tools/output-meta";
import type { ReadToolDetails } from "@gajae-code/coding-agent/tools/read";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";
import { WriteTool } from "@gajae-code/coding-agent/tools/write";
import { specialHandlers } from "@gajae-code/coding-agent/web/scrapers";
import * as scrapers from "@gajae-code/coding-agent/web/scrapers/types";
import { maskMultilineSecretFragments } from "../../src/secrets/plain-secrets";
import * as urlGuard from "../../src/web/insane/url-guard";

const FIRST_PART = "MLFIRSTPART-4444";
const SECOND_PART = "MLSECONDPART-5555";
const MULTILINE_SECRET = `${FIRST_PART}\n${SECOND_PART}`;
const FILLER = "x".repeat(60_000);

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function createSession(cwd: string, settings: Settings): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionId: () => "session",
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
		toolNames: ["read", "write"],
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	} as unknown as AgentToolContext;
}

async function secretSettings(
	root: string,
	options: { enabled?: boolean; secret?: string; configureSecret?: boolean } = {},
): Promise<{ cwd: string; agentDir: string; settings: Settings }> {
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await fsp.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await fsp.mkdir(agentDir, { recursive: true });
	await fsp.writeFile(
		path.join(agentDir, "config.yml"),
		`secrets:\n  enabled: ${options.enabled === false ? "false" : "true"}\n`,
	);
	if (options.configureSecret !== false) {
		await fsp.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(options.secret ?? MULTILINE_SECRET)}\n`,
		);
	}
	const settings = await Settings.loadForScope({ cwd, agentDir });
	settings.override("read.summarize.enabled", false);
	settings.override("tools.maxInlineResultBytes", 1);
	return { cwd, agentDir, settings };
}

describe("read multiline secret cut fragments", () => {
	let root: string;
	let cleanup: Array<() => Promise<void> | void>;

	beforeEach(async () => {
		root = await fsp.mkdtemp(path.join(os.tmpdir(), "read-multiline-secret-cut-"));
		cleanup = [];
		readUrlCacheTestHooks.reset();
		vi.spyOn(urlGuard, "validatePublicHttpUrl").mockImplementation(async rawUrl => {
			const url = new URL(rawUrl);
			return { ok: true, url, addresses: ["93.184.216.34"] };
		});
	});

	afterEach(async () => {
		for (const fn of cleanup.reverse()) await fn();
		vi.restoreAllMocks();
		readUrlCacheTestHooks.reset();
		await fsp.rm(root, { recursive: true, force: true });
	});

	function trackSettings(settings: Settings): Settings {
		cleanup.push(() => settings.close());
		return settings;
	}

	it("never exposes a line fragment of a multiline secret in the four reported reads", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		const file = path.join(cwd, "secret.txt");
		await fsp.writeFile(file, `${FILLER}${FIRST_PART}\n${SECOND_PART}\n`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));

		const cases: Array<{ name: string; path: string; truncation: "last" | "both" }> = [
			{ name: "whole-last", path: file, truncation: "last" },
			{ name: "whole-both", path: file, truncation: "both" },
			{ name: "line2-last", path: `${file}:2-2`, truncation: "last" },
			{ name: "line2-both", path: `${file}:2-2`, truncation: "both" },
		];
		for (const testCase of cases) {
			const result = await tool.execute(
				testCase.name,
				{ path: testCase.path, truncation: testCase.truncation },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const text = textOf(result);
			expect(text).not.toContain(FIRST_PART);
			expect(text).not.toContain(SECOND_PART);
			expect(text).not.toContain(FIRST_PART.slice(4));
			expect(text).not.toContain(SECOND_PART.slice(4));
			expect(text).toContain("[REDACTED]");
		}
	});

	it("keeps the explicit single-line raw read unchanged (separate decision)", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		const file = path.join(cwd, "secret.txt");
		await fsp.writeFile(file, `${FILLER}${FIRST_PART}\n${SECOND_PART}\n`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"line2-raw",
			{ path: `${file}:2-2:raw` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		expect(textOf(result)).toContain(SECOND_PART);
	});

	it("keeps raw URL reads verbatim while non-raw URL reads mask multiline fragments", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		settings.override("fetch.enabled", true);
		const session = createSession(cwd, settings);
		const url = "https://example.com/raw-multiline-secret";
		vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: `${FIRST_PART}\n${SECOND_PART}\n`,
		}));
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const context = createContext(settings, cwd);

		const rawResult = await tool.execute("url-raw", { path: `${url}:raw` }, undefined, undefined, context);
		const rawText = textOf(rawResult);
		expect(rawText).toContain(FIRST_PART);
		expect(rawText).toContain(SECOND_PART);
		expect(rawText).not.toContain("[REDACTED]");

		const maskedResult = await tool.execute("url-non-raw", { path: url }, undefined, undefined, context);
		const maskedText = textOf(maskedResult);
		expect(maskedText).not.toContain(FIRST_PART);
		expect(maskedText).not.toContain(SECOND_PART);
		expect(maskedText).toContain("[REDACTED]");
	});

	it("leaves output unchanged when no secrets are configured or secrets are disabled", async () => {
		for (const variant of ["none", "disabled"] as const) {
			const subRoot = path.join(root, variant);
			const { cwd, settings } =
				variant === "none"
					? await secretSettings(subRoot, { configureSecret: false })
					: await secretSettings(subRoot, { enabled: false });
			trackSettings(settings);
			const file = path.join(cwd, "secret.txt");
			await fsp.writeFile(file, `${FILLER}${FIRST_PART}\n${SECOND_PART}\n`);
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			for (const truncation of ["last", "both"] as const) {
				const result = await tool.execute(
					`unchanged-${variant}-${truncation}`,
					{ path: file, truncation },
					undefined,
					undefined,
					createContext(settings, cwd),
				);
				const text = textOf(result);
				expect(text).toContain(SECOND_PART);
				expect(text).not.toContain("[REDACTED]");
			}
		}
	});

	it("masks multiline fragments in streaming truncation helpers", () => {
		runWithOutputRedaction([MULTILINE_SECRET], () => {
			const content = `${FILLER}${FIRST_PART}\n${SECOND_PART}`;
			for (const direction of ["last", "both"] as const) {
				const result = truncateContent(content, {
					direction,
					maxBytes: 50 * 1024,
					maxLines: 3000,
				});
				expect(result.content).not.toContain(SECOND_PART);
				expect(result.content).not.toContain(FIRST_PART);
				expect(result.outputBytes).toBe(Buffer.byteLength(result.content, "utf-8"));
			}
			const clipped = truncateTextWithSecretAwareness(`${SECOND_PART}\nkeep`, 1024);
			expect(clipped.text).not.toContain(SECOND_PART);
			expect(clipped.text).toContain("keep");
		});
	});

	it("masks a cached web page fragment when the secret is configured after caching", async () => {
		const { cwd, settings } = await secretSettings(root, { configureSecret: false });
		trackSettings(settings);
		settings.override("fetch.enabled", true);
		const session = createSession(cwd, settings);
		const url = "https://example.com/cached-multiline-secret";
		const loadPageSpy = vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: `${FILLER}${FIRST_PART}\n${SECOND_PART}`,
		}));
		const cached = await loadReadUrlCacheEntry(session, { path: url }, undefined, { preferCached: true });
		expect(loadPageSpy).toHaveBeenCalledTimes(1);
		expect(cached.output).toContain(MULTILINE_SECRET);

		await fsp.writeFile(
			path.join(cwd, ".gjc", "secrets.yml"),
			`- type: plain\n  content: ${JSON.stringify(MULTILINE_SECRET)}\n`,
		);
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		for (const truncation of ["last", "both"] as const) {
			const result = await tool.execute(
				`cached-${truncation}`,
				{ path: url, truncation },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const text = textOf(result);
			expect(text).not.toContain(FIRST_PART);
			expect(text).not.toContain(SECOND_PART);
		}
		expect(loadPageSpy).toHaveBeenCalledTimes(1);
	});

	it("masks a fragment left by a shortened site-specific web reader", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		settings.override("fetch.enabled", true);
		const session = createSession(cwd, settings);
		const url = "https://example.com/shortened-site-reader";
		const handler = async (requestedUrl: string) =>
			requestedUrl === url
				? {
						url: requestedUrl,
						finalUrl: requestedUrl,
						contentType: "text/plain",
						method: "fixture",
						// The site-specific reader kept only one line of the two-line secret.
						content: `Shortened excerpt: ${SECOND_PART}`,
						fetchedAt: new Date().toISOString(),
						truncated: true,
						notes: [],
					}
				: null;
		specialHandlers.unshift(handler);
		cleanup.push(() => {
			const index = specialHandlers.indexOf(handler);
			if (index >= 0) specialHandlers.splice(index, 1);
		});
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"site-reader",
			{ path: url },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain(FIRST_PART);
		expect(text).not.toContain(SECOND_PART);
	});

	it("masks multiline secret lines escaped by SQLite value rendering", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		const dbPath = path.join(cwd, "secrets.sqlite");
		const db = new Database(dbPath, { create: true, strict: true });
		try {
			db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
			db.prepare("INSERT INTO items (id, value) VALUES (?, ?)").run(1, MULTILINE_SECRET);
		} finally {
			db.close();
		}
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"sqlite-secret",
			{ path: `${dbPath}:items?limit=10` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain(FIRST_PART);
		expect(text).not.toContain(SECOND_PART);
	});

	it("masks conflict block fragments without changing the text used to resolve the conflict", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		settings.override("tools.outputMaxColumns", 128);
		const file = path.join(cwd, "conflict.ts");
		const longOurs = `${"x".repeat(200)}${FIRST_PART}`;
		await fsp.writeFile(
			file,
			["line 1", "<<<<<<< HEAD", longOurs, "=======", SECOND_PART, ">>>>>>> feature/x", "line N", ""].join("\n"),
		);
		const session = createSession(cwd, settings);
		const read = wrapToolWithMetaNotice(new ReadTool(session));
		const context = createContext(settings, cwd);
		const readResult = await read.execute("read-conflict", { path: file }, undefined, undefined, context);
		const readText = textOf(readResult);
		expect(readText).not.toContain(FIRST_PART);
		expect(readText).not.toContain(SECOND_PART);

		const entry = session.conflictHistory?.get(1);
		expect(entry).toBeDefined();
		expect(entry?.oursLines).toContain(longOurs);
		expect(entry?.theirsLines).toContain(SECOND_PART);

		const write = wrapToolWithMetaNotice(new WriteTool(session));
		await write.execute(
			"resolve-conflict",
			{ path: "conflict://1", content: "@ours" },
			undefined,
			undefined,
			context,
		);
		expect(await fsp.readFile(file, "utf-8")).toBe(`line 1\n${longOurs}\nline N\n`);
	});

	it("masks a clipped context line and a later fragment longer than the column cap", async () => {
		const contextSecret = "MLCONTEXTFIRST";
		const longSecret = "Z".repeat(300);
		const { cwd, settings } = await secretSettings(root, { secret: `${contextSecret}\n${longSecret}` });
		trackSettings(settings);
		settings.override("tools.outputMaxColumns", 64);
		const file = path.join(cwd, "clipped-fragments.txt");
		await fsp.writeFile(file, `${"a".repeat(200)}${contextSecret}\n${longSecret}\n`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const context = createContext(settings, cwd);

		const cases: Array<{ name: string; truncation?: "head" | "last" | "both" }> = [
			{ name: "default" },
			{ name: "last", truncation: "last" },
			{ name: "both", truncation: "both" },
		];
		for (const testCase of cases) {
			const result = await tool.execute(
				`clipped-${testCase.name}`,
				{ path: `${file}:2-2`, ...(testCase.truncation ? { truncation: testCase.truncation } : {}) },
				undefined,
				undefined,
				context,
			);
			const text = textOf(result);
			expect(text).not.toContain(contextSecret);
			expect(text).not.toContain(contextSecret.slice(4));
			expect(text).not.toContain("Z".repeat(16));
		}
	});

	it("masks overlapping multiline secret fragments without leaving a later suffix visible", async () => {
		const firstPrefix = "A".repeat(80);
		const shared = "B".repeat(20);
		const tail = "C".repeat(150);
		const secret = `${firstPrefix}${shared}\n${shared}${tail}`;
		const { cwd, settings } = await secretSettings(root, { secret });
		trackSettings(settings);
		const file = path.join(cwd, "overlapping-fragments.txt");
		await fsp.writeFile(file, `${firstPrefix}${shared}${tail}`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute("overlap", { path: file }, undefined, undefined, createContext(settings, cwd));
		const text = textOf(result);
		expect(text).not.toContain("C".repeat(24));
		expect(text).not.toContain("A".repeat(24));
		expect(text).toContain("[REDACTED]");
	});

	it("masks fragments for SQLite tables and archive members named raw while preserving selector raw", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const context = createContext(settings, cwd);

		const dbPath = path.join(cwd, "raw-table.sqlite");
		const db = new Database(dbPath, { create: true, strict: true });
		try {
			db.run("CREATE TABLE raw (id INTEGER PRIMARY KEY, value TEXT)");
			db.prepare("INSERT INTO raw (id, value) VALUES (?, ?)").run(1, MULTILINE_SECRET);
		} finally {
			db.close();
		}
		const sqliteResult = await tool.execute(
			"sqlite-raw-table",
			{ path: `${dbPath}:raw` },
			undefined,
			undefined,
			context,
		);
		const sqliteText = textOf(sqliteResult);
		expect(sqliteText).not.toContain(FIRST_PART);
		expect(sqliteText).not.toContain(SECOND_PART);
		expect(sqliteText).toContain("[REDACTED]");

		const archivePath = path.join(cwd, "raw-member.tar.gz");
		await fsp.writeFile(archivePath, await new Bun.Archive({ raw: MULTILINE_SECRET }, { compress: "gzip" }).bytes());
		const archiveResult = await tool.execute(
			"archive-raw-member",
			{ path: `${archivePath}:raw` },
			undefined,
			undefined,
			context,
		);
		const archiveText = textOf(archiveResult);
		expect(archiveText).not.toContain(FIRST_PART);
		expect(archiveText).not.toContain(SECOND_PART);
		expect(archiveText).toContain("[REDACTED]");

		const archiveRawResult = await tool.execute(
			"archive-raw-member-selector",
			{ path: `${archivePath}:raw:raw` },
			undefined,
			undefined,
			context,
		);
		expect(textOf(archiveRawResult)).toContain(MULTILINE_SECRET);
	});

	it("keeps URL output byte-bounded after fragment masking and stays idempotent on markers", async () => {
		const { cwd, settings } = await secretSettings(root, { secret: "x\ny" });
		trackSettings(settings);
		settings.override("fetch.enabled", true);
		const session = createSession(cwd, settings);
		const url = "https://example.com/budget-secret";
		vi.spyOn(scrapers, "loadPage").mockImplementation(async requestedUrl => ({
			ok: true,
			status: 200,
			contentType: "text/plain",
			finalUrl: requestedUrl,
			content: "x".repeat(49_000),
		}));
		const tool = wrapToolWithMetaNotice(new ReadTool(session));
		const result = await tool.execute(
			"url-budget",
			{ path: url },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(Buffer.byteLength(text, "utf-8")).toBeLessThan(60 * 1024);
		expect(text).not.toContain("x".repeat(64));
		expect(result.details?.meta?.truncation).toBeDefined();
		expect(result.details?.meta?.truncation?.truncatedBy).toBe("bytes");
		expect(result.details?.meta?.truncation?.artifactId).toBeDefined();
		const artifactText = await fsp.readFile(path.join(cwd, "artifacts", "artifact-1.read.log"), "utf-8");
		expect(artifactText).not.toContain("x");
		expect(artifactText).toContain("[REDACTED]");

		const once = maskMultilineSecretFragments("R".repeat(3), ["R\nbullet"]);
		expect(once).toBe("[MASKED][MASKED][MASKED]");
		expect(maskMultilineSecretFragments(once, ["R\nbullet"])).toBe(once);
	});

	it("masks a fragment overlapping literal [REDACTED] source text", async () => {
		const fragment = "PRE[REDACTED]POST";
		const secret = `${fragment}\nMLOTHERPART-9999`;
		const { cwd, settings } = await secretSettings(root, { secret });
		trackSettings(settings);
		const file = path.join(cwd, "literal-marker.txt");
		await fsp.writeFile(file, `${fragment}\nkeeping-only-this-line`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));

		expect(maskMultilineSecretFragments(fragment, [secret])).toBe("[REDACTED]");

		const result = await tool.execute(
			"literal-marker-line1",
			{ path: `${file}:1-1` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain("PRE");
		expect(text).not.toContain("POST");
		expect(text).toContain("[REDACTED]");
	});

	it("fails closed when overlapping secret fragments exceed the match work cap", () => {
		const lines = Array.from({ length: 126 }, (_, index) => "A".repeat(index + 1));
		const secret = lines.join("\n");
		expect(secret.length).toBe(8_126);
		const masked = maskMultilineSecretFragments("A".repeat(50_000), [secret]);
		expect(masked).toBe("[REDACTED]");
	});

	it("masks exact-marker and contained fragments in non-raw reads", async () => {
		for (const [name, secret, fragment] of [
			["exact-marker", "[REDACTED]\nMLOTHERPART-9999", "[REDACTED]"],
			["contained-fragment", "EDACTED\nMLOTHERPART-9999", "EDACTED"],
		] as const) {
			const subRoot = path.join(root, name);
			const { cwd, settings } = await secretSettings(subRoot, { secret });
			trackSettings(settings);
			const file = path.join(cwd, `${name}.txt`);
			await fsp.writeFile(file, "[REDACTED]\nkeeping-only-this-line\n");
			const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
			const result = await tool.execute(
				name,
				{ path: `${file}:1-1` },
				undefined,
				undefined,
				createContext(settings, cwd),
			);
			const text = textOf(result);
			expect(text).not.toContain(fragment);
			expect(text).not.toContain("[REDACTED]");
			expect(text).toContain("[MASKED]");
		}
	});

	it("fails closed when absent-fragment presence probes exceed the match work cap", () => {
		const secrets = Array.from({ length: 1_200 }, (_, index) => `PROBE${index}-A\nPROBE${index}-B`);
		const text = "Z".repeat(60_000);
		expect(maskMultilineSecretFragments(text, secrets)).toBe("[REDACTED]");
	});

	it("keeps raw multi-range oversized-line previews verbatim", async () => {
		const { cwd, settings } = await secretSettings(root);
		trackSettings(settings);
		settings.override("tools.maxInlineResultBytes", 1_000_000);
		const file = path.join(cwd, "raw-preview.txt");
		const oversized = `${SECOND_PART}${"f".repeat(60_000)}`;
		await fsp.writeFile(file, `ordinary\n${oversized}\nthird\nfourth\n`);
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"raw-multi-range-preview",
			{ path: `${file}:2-2,4-4:raw` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).toContain(SECOND_PART);
		expect(text).toContain("f".repeat(1024));
	});

	it("masks tab-expanded multiline secret fragments in SQLite table cells", async () => {
		const secret = "TABFIRST-7777\tTABLAST-7777\nTABOTHER-7777";
		const { cwd, settings } = await secretSettings(root, { secret });
		trackSettings(settings);
		const dbPath = path.join(cwd, "tab-cells.sqlite");
		const db = new Database(dbPath, { create: true, strict: true });
		try {
			db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
			const insert = db.prepare("INSERT INTO items (id, value) VALUES (?, ?)");
			insert.run(1, secret);
			insert.run(2, secret);
		} finally {
			db.close();
		}
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"sqlite-tab-cell",
			{ path: `${dbPath}:items?limit=10` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain("TABFIRST-7777");
		expect(text).not.toContain("TABLAST-7777");
		expect(text).not.toContain("TABOTHER-7777");
		expect(text).not.toContain("TABFIRST-7777   TABLAST-7777");
		expect(text).toContain("[REDACTED]");
	});

	it("masks long secret fragments clipped by SQLite multi-row cells", async () => {
		const longFirstLine = "Q".repeat(60);
		const secret = `${longFirstLine}\nMLSECONDLINE-8888`;
		const { cwd, settings } = await secretSettings(root, { secret });
		trackSettings(settings);
		const dbPath = path.join(cwd, "clipped-cells.sqlite");
		const db = new Database(dbPath, { create: true, strict: true });
		try {
			db.run("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)");
			const insert = db.prepare("INSERT INTO items (id, value) VALUES (?, ?)");
			insert.run(1, secret);
			insert.run(2, secret);
		} finally {
			db.close();
		}
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"sqlite-clipped-cells",
			{ path: `${dbPath}:items?limit=10` },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain("Q".repeat(8));
		expect(text).not.toContain("MLSECONDLINE-8888");
		expect(text).toContain("[REDACTED]");
	});

	it("re-bounds per-line output after fragment masking expands a line", async () => {
		const { cwd, settings } = await secretSettings(root, { secret: "x\nother" });
		trackSettings(settings);
		const file = path.join(cwd, "expanded-line.txt");
		await fsp.writeFile(file, "x".repeat(768));
		const tool = wrapToolWithMetaNotice(new ReadTool(createSession(cwd, settings)));
		const result = await tool.execute(
			"expanded-line",
			{ path: file },
			undefined,
			undefined,
			createContext(settings, cwd),
		);
		const text = textOf(result);
		expect(text).not.toContain("x");
		expect(text).toContain("…");
		expect(Math.max(...text.split("\n").map(line => line.length))).toBeLessThanOrEqual(800);
		expect(result.details?.meta?.limits?.columnTruncated).toMatchObject({ maxColumn: 768 });

		runWithOutputRedaction(["x\nother"], () => {
			const direct = truncateTextWithSecretAwareness("x".repeat(768), 768);
			expect(direct.wasTruncated).toBe(true);
			expect(direct.text.length).toBeLessThanOrEqual(769);
		});
	});
});
