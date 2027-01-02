import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import * as zlib from "node:zlib";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { DEFAULT_BASH_INTERCEPTOR_RULES, Settings } from "@gajae-code/coding-agent/config/settings";
import { EditTool } from "@gajae-code/coding-agent/edit";
import * as bashExecutor from "@gajae-code/coding-agent/exec/bash-executor";
import { type CreateAgentSessionResult, createAgentSession } from "@gajae-code/coding-agent/sdk";
import { saveAgentBashOriginalArtifact } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import type { ClientBridge } from "@gajae-code/coding-agent/session/client-bridge";
import type { FoldAdapter } from "@gajae-code/coding-agent/session/fold-coordinator";
import { type PreparedNewSession, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import {
	DEFAULT_ARTIFACT_MAX_BYTES,
	OutputSink,
	truncateHeadBytes,
} from "@gajae-code/coding-agent/session/streaming-output";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import {
	type BashOriginalArtifactSaveResult,
	BashTool,
	saveBashOriginalArtifactForTests,
} from "@gajae-code/coding-agent/tools/bash";
import { FindTool } from "@gajae-code/coding-agent/tools/find";
import { JobTool } from "@gajae-code/coding-agent/tools/job";
import {
	formatArtifactReference,
	formatOutputNotice,
	outputMeta,
	wrapToolWithMetaNotice,
} from "@gajae-code/coding-agent/tools/output-meta";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";
import { DEFAULT_FILE_LIMIT, MULTI_FILE_PER_FILE_MATCHES, SearchTool } from "@gajae-code/coding-agent/tools/search";
import { WriteTool } from "@gajae-code/coding-agent/tools/write";
import { $which, Snowflake } from "@gajae-code/utils";
import { unzipSync } from "fflate";

// Helper to extract text from content blocks
function getTextOutput(result: any): string {
	return (
		result.content
			?.filter((c: any) => c.type === "text")
			.map((c: any) => c.text)
			.join("\n") || ""
	);
}

function hasInteriorMiddleLine(content: string, minimum = 1_000, maximum = 5_000): boolean {
	return content.split("\n").some(line => {
		const match = /^middle-(\d+)$/.exec(line);
		if (!match) return false;
		const value = Number(match[1]);
		return value > minimum && value < maximum;
	});
}

function writeFileWithMtime(filePath: string, content: string, mtimeMs: number): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
	const mtime = new Date(mtimeMs);
	fs.utimesSync(filePath, mtime, mtime);
}

function createFifoOrSkip(fifoPath: string): boolean {
	if (process.platform === "win32") {
		return false;
	}

	const mkfifoPath = $which("mkfifo");
	if (!mkfifoPath) {
		return false;
	}

	const result = Bun.spawnSync([mkfifoPath, fifoPath], { stdout: "ignore", stderr: "pipe" });
	if (result.exitCode !== 0) {
		const errorText = result.stderr.toString("utf-8").trim();
		throw new Error(`mkfifo failed${errorText ? `: ${errorText}` : ""}`);
	}

	return true;
}

interface ArchiveFixtureEntry {
	path: string;
	content: string;
}

function writeTarString(buffer: Buffer, offset: number, length: number, value: string): void {
	const valueBuffer = Buffer.from(value, "utf-8");
	valueBuffer.copy(buffer, offset, 0, Math.min(valueBuffer.length, length));
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
	const octal = value.toString(8).padStart(length - 1, "0");
	buffer.write(octal, offset, length - 1, "ascii");
	buffer[offset + length - 1] = 0;
}

function createTarArchive(entries: ArchiveFixtureEntry[]): Buffer {
	const parts: Buffer[] = [];

	for (const entry of entries) {
		const header = Buffer.alloc(512, 0);
		const content = Buffer.from(entry.content, "utf-8");

		writeTarString(header, 0, 100, entry.path);
		writeTarOctal(header, 100, 8, 0o644);
		writeTarOctal(header, 108, 8, 0);
		writeTarOctal(header, 116, 8, 0);
		writeTarOctal(header, 124, 12, content.length);
		writeTarOctal(header, 136, 12, Math.floor(Date.now() / 1000));
		header.fill(0x20, 148, 156);
		header[156] = "0".charCodeAt(0);
		writeTarString(header, 257, 6, "ustar");
		writeTarString(header, 263, 2, "00");

		let checksum = 0;
		for (const byte of header) checksum += byte;
		const checksumText = checksum.toString(8).padStart(6, "0");
		header.write(checksumText, 148, 6, "ascii");
		header[154] = 0;
		header[155] = 0x20;

		parts.push(header, content);
		const remainder = content.length % 512;
		if (remainder !== 0) {
			parts.push(Buffer.alloc(512 - remainder, 0));
		}
	}

	parts.push(Buffer.alloc(1024, 0));
	return Buffer.concat(parts);
}

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) {
			value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}
		table[index] = value >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let value = 0xffffffff;
	for (const byte of bytes) {
		value = CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
	}
	return (value ^ 0xffffffff) >>> 0;
}

function createZipArchive(entries: ArchiveFixtureEntry[]): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let localOffset = 0;

	for (const entry of entries) {
		const pathBuffer = Buffer.from(entry.path.replace(/\\/g, "/"), "utf-8");
		const content = Buffer.from(entry.content, "utf-8");
		const compressed = zlib.deflateRawSync(content);
		const checksum = crc32(content);

		const localHeader = Buffer.alloc(30, 0);
		localHeader.writeUInt32LE(0x04034b50, 0);
		localHeader.writeUInt16LE(20, 4);
		localHeader.writeUInt16LE(0x0800, 6);
		localHeader.writeUInt16LE(8, 8);
		localHeader.writeUInt32LE(checksum, 14);
		localHeader.writeUInt32LE(compressed.length, 18);
		localHeader.writeUInt32LE(content.length, 22);
		localHeader.writeUInt16LE(pathBuffer.length, 26);

		localParts.push(localHeader, pathBuffer, compressed);

		const centralHeader = Buffer.alloc(46, 0);
		centralHeader.writeUInt32LE(0x02014b50, 0);
		centralHeader.writeUInt16LE(20, 4);
		centralHeader.writeUInt16LE(20, 6);
		centralHeader.writeUInt16LE(0x0800, 8);
		centralHeader.writeUInt16LE(8, 10);
		centralHeader.writeUInt32LE(checksum, 16);
		centralHeader.writeUInt32LE(compressed.length, 20);
		centralHeader.writeUInt32LE(content.length, 24);
		centralHeader.writeUInt16LE(pathBuffer.length, 28);
		centralHeader.writeUInt32LE(localOffset, 42);

		centralParts.push(centralHeader, pathBuffer);
		localOffset += localHeader.length + pathBuffer.length + compressed.length;
	}

	const centralDirectory = Buffer.concat(centralParts);
	const endOfCentralDirectory = Buffer.alloc(22, 0);
	endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
	endOfCentralDirectory.writeUInt16LE(entries.length, 8);
	endOfCentralDirectory.writeUInt16LE(entries.length, 10);
	endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
	endOfCentralDirectory.writeUInt32LE(localOffset, 16);

	return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

const testSessionManagers: SessionManager[] = [];

function createTestToolSession(
	cwd: string,
	settings: Settings = Settings.isolated(),
	overrides: Partial<ToolSession> = {},
	sessionManager?: SessionManager,
): ToolSession {
	const owner = sessionManager ?? SessionManager.create(cwd, SessionManager.explicitDestination(cwd));
	if (!sessionManager) testSessionManagers.push(owner);
	return {
		cwd,
		hasUI: false,
		getSessionId: () => owner.getSessionId(),
		getSessionFile: () => owner.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => owner.getArtifactsDir(),
		getArtifactManager: () => owner.getArtifactManager(),
		captureArtifactPublication: () => owner.captureArtifactPublication(),
		settings,
		...overrides,
	};
}

function getTestArtifactsDir(session: ToolSession): string {
	const artifactsDir = session.getArtifactsDir?.();
	if (artifactsDir === undefined || artifactsDir === null) {
		throw new Error("Expected the test session to provide an artifacts directory.");
	}
	return artifactsDir;
}

interface HeldFilesystemStat {
	started: Promise<void>;
	release(): void;
	restore(): void;
}

function holdFilesystemStatAfterResult(targetPath: string): HeldFilesystemStat {
	const releaseHeldStat = Promise.withResolvers<void>();
	const heldStatStarted = Promise.withResolvers<void>();
	const originalStat = fs.promises.stat.bind(fs.promises);
	let held = false;
	function interceptedStat(filePath: fs.PathLike): Promise<fs.Stats>;
	function interceptedStat(
		filePath: fs.PathLike,
		options?: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry?: true | undefined },
	): Promise<fs.Stats>;
	function interceptedStat(
		filePath: fs.PathLike,
		options: fs.StatOptions & { bigint: true; throwIfNoEntry?: true | undefined },
	): Promise<fs.BigIntStats>;
	function interceptedStat(
		filePath: fs.PathLike,
		options: fs.StatOptions & { bigint?: false | undefined; throwIfNoEntry: false },
	): Promise<fs.Stats | undefined>;
	function interceptedStat(
		filePath: fs.PathLike,
		options: fs.StatOptions & { bigint: true; throwIfNoEntry: false },
	): Promise<fs.BigIntStats | undefined>;
	function interceptedStat(
		filePath: fs.PathLike,
		options: fs.StatOptions & { throwIfNoEntry?: true | undefined },
	): Promise<fs.Stats | fs.BigIntStats>;
	function interceptedStat(
		filePath: fs.PathLike,
		options?: fs.StatOptions,
	): Promise<fs.Stats | fs.BigIntStats | undefined>;
	async function interceptedStat(
		filePath: fs.PathLike,
		options?: fs.StatOptions,
	): Promise<fs.Stats | fs.BigIntStats | undefined> {
		const result = await originalStat(filePath, options);
		if (filePath === targetPath && !held) {
			held = true;
			heldStatStarted.resolve();
			await releaseHeldStat.promise;
		}
		return result;
	}
	const statSpy = vi.spyOn(fs.promises, "stat").mockImplementation(interceptedStat);
	return {
		started: heldStatStarted.promise,
		release: () => releaseHeldStat.resolve(),
		restore: () => statSpy.mockRestore(),
	};
}

async function readDirectoryBytes(directory: string): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
	if (!fs.existsSync(directory)) return new Map();
	const entries = new Map<string, Uint8Array<ArrayBuffer>>();
	for (const name of (await fs.promises.readdir(directory)).sort()) {
		entries.set(name, await Bun.file(path.join(directory, name)).bytes());
	}
	return entries;
}

function artifactIdsInText(text: string): string[] {
	return Array.from(text.matchAll(/artifact:\/\/([A-Za-z0-9_-]+)/g), match => match[1]).filter(
		(id): id is string => id !== undefined,
	);
}

async function findExactPublishedArtifact(
	manager: SessionManager,
	text: string,
	expectedContent: string,
): Promise<{ id: string; path: string } | undefined> {
	for (const id of artifactIdsInText(text)) {
		const artifactPath = await manager.getArtifactPath(id);
		if (artifactPath && (await Bun.file(artifactPath).text()) === expectedContent) {
			return { id, path: artifactPath };
		}
	}
	return undefined;
}

async function closeTestToolSessions(): Promise<void> {
	const errors: unknown[] = [];
	for (const manager of testSessionManagers.splice(0)) {
		try {
			await manager.close();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw new AggregateError(errors, "Failed to close test session managers.");
}

function createTestToolContext(toolNames: string[]): AgentToolContext {
	const sessionManager = SessionManager.inMemory();
	testSessionManagers.push(sessionManager);
	return {
		sessionManager,
		modelRegistry: {
			find: () => undefined,
			getAll: () => [],
			getApiKey: async () => undefined,
			withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
		} as unknown as AgentToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		toolNames,
	} as AgentToolContext;
}

/**
 * Drive a fold the way the coordinator does: hand the adapter the receipt it
 * would have captured, which settles the foreground caller exactly once.
 */
function foldViaAdapter(adapter: FoldAdapter): void {
	adapter.detachObserver({
		jobId: adapter.jobId,
		jobGeneration: adapter.jobGeneration,
		kind: adapter.kind,
		label: adapter.label,
		outputRef: adapter.outputRef,
		remainingIntent: undefined,
		foldedAt: Date.now(),
		cwdSensitive: adapter.cwdSensitive,
		reason: "chord",
	});
}

describe("Coding Agent Tools", () => {
	let testDir: string;
	let session: ToolSession;
	let readTool: ReadTool;
	let writeTool: WriteTool;
	let editTool: EditTool;
	let bashTool: BashTool;
	let searchTool: SearchTool;
	let findTool: FindTool;
	let originalEditVariant: string | undefined;

	beforeEach(() => {
		// Force replace mode for edit tool tests using old_text/new_text
		originalEditVariant = Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_EDIT_VARIANT = "replace";

		// Create a unique temporary directory for each test
		testDir = path.join(os.tmpdir(), `coding-agent-test-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });

		// Create tools for this test directory
		session = createTestToolSession(testDir);
		readTool = wrapToolWithMetaNotice(new ReadTool(session));
		writeTool = wrapToolWithMetaNotice(new WriteTool(session));
		editTool = wrapToolWithMetaNotice(new EditTool(session));
		bashTool = wrapToolWithMetaNotice(new BashTool(session));
		searchTool = wrapToolWithMetaNotice(new SearchTool(session));
		findTool = wrapToolWithMetaNotice(new FindTool(session));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await closeTestToolSessions();

		// Clean up test directory
		fs.rmSync(testDir, { recursive: true, force: true });

		// Restore original edit variant
		if (originalEditVariant === undefined) {
			delete Bun.env.PI_EDIT_VARIANT;
		} else {
			Bun.env.PI_EDIT_VARIANT = originalEditVariant;
		}
		AsyncJobManager.resetForTests();
	});

	describe("read tool", () => {
		it("should read file contents that fit within limits", async () => {
			const testFile = path.join(testDir, "test.txt");
			const content = "Hello, world!\nLine 2\nLine 3";
			fs.writeFileSync(testFile, content);

			const result = await readTool.execute("test-call-1", { path: testFile });

			const output = getTextOutput(result);
			expect(output).toContain("Hello, world!");
			expect(output).toContain("Line 2");
			expect(output).toContain("Line 3");
			// No truncation message since file fits within limits
			expect(getTextOutput(result)).not.toContain("Use :");
			expect(result.details?.truncation).toBeUndefined();
		});

		it("truncates lines wider than the read column cap, leaving narrow lines untouched", async () => {
			const wideLine = "x".repeat(1500);
			const testFile = path.join(testDir, "wide.txt");
			fs.writeFileSync(testFile, `header\n${wideLine}\nfooter`);

			const result = await readTool.execute("test-call-column-truncate", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("header");
			expect(output).toContain("footer");
			expect(output).not.toContain(wideLine); // verbatim wide line is gone
			expect(output).toContain("…"); // ellipsis marker
			expect(output).toContain("Some lines truncated to 768 chars");
		});

		it("returns wide lines verbatim with the :raw selector", async () => {
			const wideLine = "y".repeat(1500);
			const testFile = path.join(testDir, "wide-raw.txt");
			fs.writeFileSync(testFile, `head\n${wideLine}\ntail`);

			const result = await readTool.execute("test-call-column-raw", { path: `${testFile}:raw` });
			const output = getTextOutput(result);

			expect(output).toContain(wideLine);
			expect(output).not.toContain("Some lines truncated to 768 chars");
		});

		it("should read ipynb files as editable cell text", async () => {
			const notebookPath = path.join(testDir, "notebook.ipynb");
			const notebook = {
				cells: [
					{
						cell_type: "markdown",
						metadata: { keep: true },
						source: ["# Notebook Title\n", "\n", "Notebook body\n"],
					},
					{
						cell_type: "code",
						metadata: {},
						source: ["print('hello')\n"],
						execution_count: 7,
						outputs: [{ output_type: "stream", name: "stdout", text: "hello\n" }],
					},
				],
				metadata: {},
				nbformat: 4,
				nbformat_minor: 5,
			};
			fs.writeFileSync(notebookPath, JSON.stringify(notebook));

			const result = await readTool.execute("test-call-ipynb", { path: notebookPath });
			const output = getTextOutput(result);

			expect(output).toContain("# %% [markdown] cell:0");
			expect(output).toContain("# Notebook Title");
			expect(output).toContain("Notebook body");
			expect(output).toContain("# %% [code] cell:1");
			expect(output).toContain("print('hello')");
			expect(output).not.toContain('"cell_type"');
		});

		it("should apply edits to the ipynb editable representation", async () => {
			const notebookPath = path.join(testDir, "editable.ipynb");
			const notebook = {
				cells: [
					{
						cell_type: "markdown",
						metadata: { keep: true },
						source: ["Original title\n"],
					},
					{
						cell_type: "code",
						metadata: { trusted: true },
						source: ["print('old')\n"],
						execution_count: 3,
						outputs: [{ output_type: "stream", name: "stdout", text: "old\n" }],
					},
				],
				metadata: { kernelspec: { name: "python3" } },
				nbformat: 4,
				nbformat_minor: 5,
			};
			fs.writeFileSync(notebookPath, JSON.stringify(notebook));
			const noLspEditTool = wrapToolWithMetaNotice(new EditTool({ ...session, enableLsp: false }));

			await noLspEditTool.execute("test-edit-ipynb", {
				path: notebookPath,
				edits: [{ old_text: "print('old')", new_text: "print('new')" }],
			});

			const updated = JSON.parse(fs.readFileSync(notebookPath, "utf-8"));
			expect(updated.cells).toHaveLength(2);
			expect(updated.cells[1].source).toEqual(["print('new')\n"]);
			expect(updated.cells[1].metadata).toEqual({ trusted: true });
			expect(updated.cells[1].execution_count).toBe(3);
			expect(updated.cells[1].outputs).toEqual([{ output_type: "stream", name: "stdout", text: "old\n" }]);
			expect(updated.metadata).toEqual({ kernelspec: { name: "python3" } });
		});

		it("should handle non-existent files", async () => {
			const testFile = path.join(testDir, "nonexistent.txt");

			await expect(readTool.execute("test-call-2", { path: testFile })).rejects.toThrow(/ENOENT|not found/i);
		});

		it("should read local files passed as file:// URLs", async () => {
			const testFile = path.join(testDir, "file-url.txt");
			fs.writeFileSync(testFile, "Hello from file URL");

			const result = await readTool.execute("test-call-file-url", { path: url.pathToFileURL(testFile).href });
			const output = getTextOutput(result);

			expect(output).toContain("Hello from file URL");
		});

		it("truncates files exceeding the line limit to the tail by default", async () => {
			const testFile = path.join(testDir, "large.txt");
			const lines = Array.from({ length: 3500 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));
			const defaultLimit = session.settings.get("read.receiptBudgetLines");

			const result = await readTool.execute("test-call-3", { path: testFile });
			const output = getTextOutput(result);

			// The default direction is `last`, so a bare read keeps the end of the file.
			const firstKept = 3500 - defaultLimit + 1;
			expect(output).toContain(`Line ${firstKept}`);
			expect(output).toContain("Line 3500");
			expect(output).not.toContain(`Line ${firstKept - 1}\n`);
			expect(output).toContain(`[Showing last ${defaultLimit} of 3500 lines`);
		});

		it("truncates to the tail when the byte limit is exceeded", async () => {
			const testFile = path.join(testDir, "large-bytes.txt");
			// Create file with long lines so the byte budget triggers before the line limit.
			const lines = Array.from({ length: 1000 }, (_, i) => `Line ${i + 1}: ${"x".repeat(600)}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-4", { path: testFile });
			const output = getTextOutput(result);

			// Byte budget trips before the line budget; the tail is retained.
			expect(output).toContain("Line 1000:");
			expect(output).not.toContain("Line 1:");
			expect(output).toMatch(/\[Showing last \d+ of 1000 lines/);
		});

		it("should handle offset parameter (with leading context expansion)", async () => {
			const testFile = path.join(testDir, "offset-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-5", { path: `${testFile}:L51` });
			const output = getTextOutput(result);

			// Read tool widens by 1 leading + 3 trailing unanchored context lines
			// so anchors at the boundary stay fresh. Line 50 is the single leading
			// context line; lines 47..49 are NOT included.
			expect(output).not.toContain("Line 49");
			expect(output).toContain("Line 50");
			expect(output).toContain("Line 51");
			expect(output).toContain("Line 100");
			// No truncation message since file fits within limits
			expect(output).not.toContain("Use :");
		});

		it("should handle limit parameter (with trailing context expansion)", async () => {
			const testFile = path.join(testDir, "limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-6", { path: `${testFile}:L1-L10` });
			const output = getTextOutput(result);

			// Trailing context: lines 11..13 included so an edit anchored at
			// the boundary stays fresh.
			expect(output).toContain("Line 1");
			expect(output).toContain("Line 10");
			expect(output).toContain("Line 13");
			expect(output).not.toContain("Line 14");
			expect(output).toContain("[Showing lines 1-13 of 100. Use :14 to continue]");
		});

		it("does not expand on the leading side when offset is 1 or unspecified", async () => {
			const testFile = path.join(testDir, "no-leading.txt");
			const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			// :L1-L5 has offset=1 → no leading context (already at the top).
			// Trailing context still applies.
			const result = await readTool.execute("test-no-leading", {
				path: `${testFile}:L1-L5`,
			});
			const output = getTextOutput(result);

			expect(output).toContain("Line 1");
			expect(output).toContain("Line 5");
			expect(output).toContain("Line 8");
			expect(output).not.toContain("Line 9");
			expect(output).toContain("[Showing lines 1-8 of 50. Use :9 to continue]");
		});

		it("clamps leading context at file start without errors", async () => {
			const testFile = path.join(testDir, "leading-clamp.txt");
			const lines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			// :L2-L5: offset=2 → expand by min(1, 1) = 1 leading line.
			const result = await readTool.execute("test-leading-clamp", {
				path: `${testFile}:L2-L5`,
			});
			const output = getTextOutput(result);

			expect(output).toContain("Line 1");
			expect(output).toContain("Line 2");
			expect(output).toContain("Line 5");
			expect(output).toContain("Line 8");
			expect(output).not.toContain("Line 9");
		});

		it("should handle offset + limit together (1 leading + 3 trailing)", async () => {
			const testFile = path.join(testDir, "offset-limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-7", {
				path: `${testFile}:L41-L60`,
			});
			const output = getTextOutput(result);

			// Both endpoints are user-constrained: 1 leading + 3 trailing.
			expect(output).not.toContain("Line 39");
			expect(output).toContain("Line 40");
			expect(output).toContain("Line 41");
			expect(output).toContain("Line 60");
			expect(output).toContain("Line 63");
			expect(output).not.toContain("Line 64");
			expect(output).toContain("[Showing lines 40-63 of 100. Use :64 to continue]");
		});

		it("should show error when offset is beyond file length", async () => {
			const testFile = path.join(testDir, "short.txt");
			fs.writeFileSync(testFile, "Line 1\nLine 2\nLine 3");

			const result = await readTool.execute("test-call-8", { path: `${testFile}:L100` });
			const output = getTextOutput(result);

			expect(output).toContain("Line 100 is beyond end of file (3 lines total)");
			expect(output).toContain("Use :1 to read from the start, or :3 to read the last line.");
		});

		it("should include truncation details when truncated", async () => {
			const testFile = path.join(testDir, "large-file.txt");
			const lines = Array.from({ length: 3500 }, (_, i) => `Line ${i + 1}`);
			fs.writeFileSync(testFile, lines.join("\n"));
			const defaultLimit = session.settings.get("read.receiptBudgetLines");

			const result = await readTool.execute("test-call-9", { path: testFile });

			expect(result.details).toBeDefined();
			expect(result.details?.truncation).toBeDefined();
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.truncatedBy).toBe("lines");
			expect(result.details?.truncation?.totalLines).toBe(3500);
			expect(result.details?.truncation?.outputLines).toBe(defaultLimit);
		});

		it("should render directories as a two-level tree without capping root entries", async () => {
			const childDir = path.join(testDir, "child");
			const base = Date.now() - 60_000;
			fs.mkdirSync(childDir, { recursive: true });
			writeFileWithMtime(path.join(testDir, ".hidden-root"), "hidden", base + 20_000);
			writeFileWithMtime(path.join(testDir, ".DS_Store"), "mac metadata", base + 25_000);
			writeFileWithMtime(path.join(testDir, "node_modules", "pkg", "index.js"), "ignored", base + 24_000);
			for (let i = 0; i < 13; i += 1) {
				const fileName = `root-${String(i).padStart(2, "0")}.txt`;
				writeFileWithMtime(path.join(testDir, fileName), fileName, base + i);
			}
			for (let i = 0; i < 13; i += 1) {
				const fileName = `child-${String(i).padStart(2, "0")}.txt`;
				writeFileWithMtime(path.join(childDir, fileName), fileName, base + i);
			}
			writeFileWithMtime(path.join(childDir, "nested", "deep.txt"), "deep", base + 30_000);

			const result = await readTool.execute("test-call-directory-tree", { path: testDir });
			const output = getTextOutput(result);

			expect(result.details?.isDirectory).toBe(true);
			expect(output).toContain(".");
			expect(output).toContain(".hidden-root");
			expect(output).not.toContain(".DS_Store");
			expect(output).not.toContain("node_modules");
			expect(output).toContain("root-00.txt");
			expect(output).toContain("root-01.txt");
			expect(output).toContain("root-12.txt");
			expect(output).toContain("child/");
			expect(output).toContain("nested/");
			expect(output).toContain("… 2 more");
			expect(output).not.toContain("child-01.txt");
			expect(output).toContain("child-00.txt");
			expect(output).not.toContain("deep.txt");
		});

		it("should treat .tar archives like directories", async () => {
			const archivePath = path.join(testDir, "fixture.tar");
			fs.writeFileSync(
				archivePath,
				createTarArchive([
					{ path: "pkg/README.md", content: "# Tar README\nLine 2\n" },
					{ path: "pkg/src/index.ts", content: "export const tarValue = 1;\n" },
					{ path: "top.txt", content: "top level\n" },
				]),
			);

			const result = await readTool.execute("test-call-tar-root", { path: archivePath });
			const output = getTextOutput(result);

			expect(output).toContain("pkg/");
			expect(output).toContain("top.txt");
			expect(result.details?.isDirectory).toBe(true);
		});

		it("should list archive subdirectories", async () => {
			const archivePath = path.join(testDir, "fixture.zip");
			fs.writeFileSync(
				archivePath,
				createZipArchive([
					{ path: "pkg/README.md", content: "# Zip README\n" },
					{ path: "pkg/src/index.ts", content: "export const zipValue = 2;\n" },
					{ path: "pkg/src/util.ts", content: "export const utilValue = 3;\n" },
				]),
			);

			const result = await readTool.execute("test-call-zip-dir", { path: `${archivePath}:pkg/src` });
			const output = getTextOutput(result);

			expect(output).toContain("index.ts");
			expect(output).toContain("util.ts");
			expect(result.details?.isDirectory).toBe(true);
		});

		for (const archiveCase of [
			{
				label: ".tar",
				path: "fixture-subpath.tar",
				create: (entries: ArchiveFixtureEntry[]) => createTarArchive(entries),
			},
			{
				label: ".tar.gz",
				path: "fixture-subpath.tar.gz",
				create: (entries: ArchiveFixtureEntry[]) => zlib.gzipSync(createTarArchive(entries)),
			},
			{
				label: ".tgz",
				path: "fixture-subpath.tgz",
				create: (entries: ArchiveFixtureEntry[]) => zlib.gzipSync(createTarArchive(entries)),
			},
			{
				label: ".zip",
				path: "fixture-subpath.zip",
				create: (entries: ArchiveFixtureEntry[]) => createZipArchive(entries),
			},
		]) {
			it(`should read ${archiveCase.label} subpaths`, async () => {
				const archivePath = path.join(testDir, archiveCase.path);
				fs.writeFileSync(
					archivePath,
					archiveCase.create([
						{ path: "pkg/README.md", content: "# Archive README\nLine 2\nLine 3\n" },
						{ path: "pkg/src/index.ts", content: "export const archiveValue = 4;\n" },
					]),
				);

				const result = await readTool.execute("test-call-archive-subpath", {
					path: `${archivePath}:pkg/README.md:L1-L2`,
				});
				const output = getTextOutput(result);

				expect(output).toContain("# Archive README");
				expect(output).toContain("Line 2");
				// Trailing context (±3) keeps Line 3 visible when present.
				expect(output).toContain("Line 3");
			});
		}

		it("should detect image MIME type from file magic (not extension)", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=";
			const pngBuffer = Buffer.from(png1x1Base64, "base64");

			const testFile = path.join(testDir, "image.txt");
			fs.writeFileSync(testFile, pngBuffer);

			const legacyReadTool = wrapToolWithMetaNotice(new ReadTool(createTestToolSession(testDir)));
			const result = await legacyReadTool.execute("test-call-img-1", { path: testFile });

			expect(result.content[0]?.type).toBe("text");
			expect(getTextOutput(result)).toContain("Read image file [image/png]");

			const imageBlock = result.content.find(
				(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
			);
			expect(imageBlock).toBeDefined();
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(typeof imageBlock?.data).toBe("string");
			expect((imageBlock?.data ?? "").length).toBeGreaterThan(0);
		});

		it("should rasterize local SVG files into PNG image content", async () => {
			const fixture = fs.readFileSync(path.join(import.meta.dir, "../../natives/test/fixtures/svg/geometry.svg"));
			const testFile = path.join(testDir, "geometry.svg");
			fs.writeFileSync(testFile, fixture);

			const result = await new ReadTool(createTestToolSession(testDir)).execute("test-call-svg", { path: testFile });
			const imageBlock = result.content.find(
				(content): content is { type: "image"; mimeType: string; data: string } => content.type === "image",
			);

			expect(getTextOutput(result)).toContain("Read image file [image/png]");
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(Buffer.from(imageBlock?.data ?? "", "base64").subarray(0, 8)).toEqual(
				Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			);
		});
		it("should treat files with image extension but non-image content as text", async () => {
			const testFile = path.join(testDir, "not-an-image.png");
			fs.writeFileSync(testFile, "definitely not a png");

			const result = await readTool.execute("test-call-img-2", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("definitely not a png");
			expect(result.content.some((c: any) => c.type === "image")).toBe(false);
		});
	});

	describe("write tool", () => {
		it("should write file contents", async () => {
			const testFile = path.join(testDir, "write-test.txt");
			const content = "Test content";

			const result = await writeTool.execute("test-call-3", { path: testFile, content });

			expect(getTextOutput(result)).toContain("Successfully wrote");
			expect(getTextOutput(result)).toContain(path.basename(testFile));
		});

		it("should create parent directories", async () => {
			const testFile = path.join(testDir, "nested", "dir", "test.txt");
			const content = "Nested content";

			const result = await writeTool.execute("test-call-4", { path: testFile, content });

			expect(getTextOutput(result)).toContain("Successfully wrote");
		});
		it("should write to a new local:// path under the session local root", async () => {
			const localPath = "local://handoffs/new-output.json";
			const content = '{"ok":true}\n';
			const expectedPath = path.join(getTestArtifactsDir(session), "local", "handoffs", "new-output.json");

			const result = await writeTool.execute("test-call-4-local", { path: localPath, content });

			expect(getTextOutput(result)).toContain(
				`Successfully wrote ${content.length} bytes to ${path.relative(testDir, expectedPath)}`,
			);
			expect(fs.existsSync(expectedPath)).toBe(true);
			expect(fs.readFileSync(expectedPath, "utf-8")).toBe(content);
		});

		it("should write to an existing archive entry", async () => {
			const archivePath = path.join(testDir, "write-existing.zip");
			fs.writeFileSync(
				archivePath,
				createZipArchive([
					{ path: "pkg/README.md", content: "# Original\n" },
					{ path: "pkg/src/index.ts", content: "export const archiveValue = 1;\n" },
				]),
			);

			const content = "# Updated\nLine 2\n";
			const result = await writeTool.execute("test-call-archive-write-existing", {
				path: `${archivePath}:pkg/README.md`,
				content,
			});

			expect(getTextOutput(result)).toContain(
				`Successfully wrote ${content.length} bytes to ${path.basename(archivePath)}:pkg/README.md`,
			);

			const unzipped = unzipSync(new Uint8Array(fs.readFileSync(archivePath)));
			expect(new TextDecoder().decode(unzipped["pkg/README.md"])).toBe(content);
			expect(new TextDecoder().decode(unzipped["pkg/src/index.ts"])).toBe("export const archiveValue = 1;\n");
		});

		it("should create a new archive when writing to an archive subpath", async () => {
			const archivePath = path.join(testDir, "nested", "created.tar.gz");
			const content = "created inside archive\n";

			const result = await writeTool.execute("test-call-archive-write-create", {
				path: `${archivePath}:pkg/new.txt`,
				content,
			});

			expect(getTextOutput(result)).toContain(
				`Successfully wrote ${content.length} bytes to nested/${path.basename(archivePath)}:pkg/new.txt`,
			);
			expect(fs.existsSync(archivePath)).toBe(true);

			const archive = new Bun.Archive(await Bun.file(archivePath).bytes());
			const files = await archive.files();
			expect(await files.get("pkg/new.txt")?.text()).toBe(content);
		});

		it("should treat a plain archive filename as a regular file write", async () => {
			const archivePath = path.join(testDir, "literal.zip");
			const content = "plain file contents\n";

			const result = await writeTool.execute("test-call-archive-plain-file", {
				path: archivePath,
				content,
			});

			expect(getTextOutput(result)).toContain(
				`Successfully wrote ${content.length} bytes to ${path.basename(archivePath)}`,
			);
			expect(fs.readFileSync(archivePath, "utf-8")).toBe(content);
		});
	});

	describe("edit tool", () => {
		it("should replace text in file", async () => {
			const testFile = path.join(testDir, "edit-test.txt");
			const originalContent = "Hello, world!";
			fs.writeFileSync(testFile, originalContent);

			const result = await editTool.execute("test-call-5", {
				path: testFile,
				edits: [{ old_text: "world", new_text: "testing" }],
			});
			const details = result.details as { diff?: string } | undefined;

			expect(getTextOutput(result)).toContain("Successfully replaced");
			expect(details).toBeDefined();
			expect(details?.diff).toBeDefined();
			expect(typeof details?.diff).toBe("string");
			expect(details?.diff).toContain("testing");
		});

		it("should fail if text not found", async () => {
			const testFile = path.join(testDir, "edit-test.txt");
			const originalContent = "Hello, world!";
			fs.writeFileSync(testFile, originalContent);

			await expect(
				editTool.execute("test-call-6", {
					path: testFile,
					edits: [{ old_text: "nonexistent", new_text: "testing" }],
				}),
			).rejects.toThrow(/Could not find/);
		});

		it("should fail if text appears multiple times", async () => {
			const testFile = path.join(testDir, "edit-test.txt");
			const originalContent = "foo foo foo";
			fs.writeFileSync(testFile, originalContent);

			await expect(
				editTool.execute("test-call-7", {
					path: testFile,
					edits: [{ old_text: "foo", new_text: "bar" }],
				}),
			).rejects.toThrow(/Found 3 occurrences/);
		});

		it("should replace all occurrences with all: true", async () => {
			const testFile = path.join(testDir, "edit-all-test.txt");
			fs.writeFileSync(testFile, "foo bar foo baz foo");

			const result = await editTool.execute("test-all-1", {
				path: testFile,
				edits: [{ old_text: "foo", new_text: "qux", all: true }],
			});

			expect(getTextOutput(result)).toContain("Successfully replaced 3 occurrences");
			const content = await Bun.file(testFile).text();
			expect(content).toBe("qux bar qux baz qux");
		});

		it("should reject all: true when multiple fuzzy matches are ambiguous", async () => {
			const testFile = path.join(testDir, "edit-all-fuzzy.txt");
			// File has two similar blocks with different indentation
			fs.writeFileSync(
				testFile,
				`function a() {
  if (x) {
    doThing();
  }
}
function b() {
    if (x) {
        doThing();
    }
}
`,
			);

			// With multiple fuzzy matches, the tool rejects for safety to avoid ambiguous replacements
			await expect(
				editTool.execute("test-all-fuzzy", {
					path: testFile,
					edits: [
						{
							old_text: "if (x) {\n  doThing();\n}",
							new_text: "if (y) {\n  doOther();\n}",
							all: true,
						},
					],
				}),
			).rejects.toThrow(/Found 2 high-confidence matches/);
		});

		it("should fail with all: true if no matches found", async () => {
			const testFile = path.join(testDir, "edit-all-nomatch.txt");
			fs.writeFileSync(testFile, "hello world");

			await expect(
				editTool.execute("test-all-nomatch", {
					path: testFile,
					edits: [{ old_text: "nonexistent", new_text: "bar", all: true }],
				}),
			).rejects.toThrow(/Could not find/);
		});

		it("should replace multiline text with all: true", async () => {
			const testFile = path.join(testDir, "edit-all-multiline.txt");
			fs.writeFileSync(testFile, "start\nfoo\nbar\nend\nstart\nfoo\nbar\nend");

			const result = await editTool.execute("test-all-multiline", {
				path: testFile,
				edits: [{ old_text: "foo\nbar", new_text: "replaced", all: true }],
			});

			expect(getTextOutput(result)).toContain("Successfully replaced 2 occurrences");
			const content = await Bun.file(testFile).text();
			expect(content).toBe("start\nreplaced\nend\nstart\nreplaced\nend");
		});

		it("should work with all: true when only one occurrence exists", async () => {
			const testFile = path.join(testDir, "edit-all-single.txt");
			fs.writeFileSync(testFile, "hello world");

			const result = await editTool.execute("test-all-single", {
				path: testFile,
				edits: [{ old_text: "world", new_text: "universe", all: true }],
			});

			expect(getTextOutput(result)).toContain("Successfully replaced text");
			const content = await Bun.file(testFile).text();
			expect(content).toBe("hello universe");
		});
	});

	describe("bash tool", () => {
		it("should execute simple commands", async () => {
			const result = await bashTool.execute("test-call-8", { command: "echo 'test output'" });

			expect(getTextOutput(result)).toContain("test output");
			expect(result.details?.timeoutSeconds).toBe(300);
		});

		it("should expose built-in interceptor defaults truthfully", () => {
			const defaultSettings = Settings.isolated({ "bashInterceptor.enabled": true });
			const explicitEmptySettings = Settings.isolated({
				"bashInterceptor.enabled": true,
				"bashInterceptor.patterns": [],
			});

			expect(defaultSettings.get("bashInterceptor.patterns")).toEqual(DEFAULT_BASH_INTERCEPTOR_RULES);
			expect(defaultSettings.getBashInterceptorRules()).toEqual(DEFAULT_BASH_INTERCEPTOR_RULES);
			expect(explicitEmptySettings.get("bashInterceptor.patterns")).toEqual([]);
			expect(explicitEmptySettings.getBashInterceptorRules()).toEqual([]);
		});

		it("should block built-in interceptor commands when enabled with default patterns", async () => {
			const interceptedBashTool = wrapToolWithMetaNotice(
				new BashTool(createTestToolSession(testDir, Settings.isolated({ "bashInterceptor.enabled": true }))),
			);

			await expect(
				interceptedBashTool.execute(
					"test-call-8-intercept-default",
					{ command: "cat test.txt" },
					undefined,
					undefined,
					createTestToolContext(["read"]),
				),
			).rejects.toThrow(/Use the `read` tool instead of cat\/head\/tail/);
		});

		it("should allow an explicit empty interceptor pattern list", async () => {
			const allowedFile = path.join(testDir, "allow-empty.txt");
			fs.writeFileSync(allowedFile, "empty means empty\n");

			const interceptedBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bashInterceptor.enabled": true,
							"bashInterceptor.patterns": [],
						}),
					),
				),
			);

			const result = await interceptedBashTool.execute(
				"test-call-8-intercept-empty",
				{ command: `cat ${allowedFile}` },
				undefined,
				undefined,
				createTestToolContext(["read"]),
			);

			expect(getTextOutput(result)).toContain("empty means empty");
		});

		it("should honor custom bash interceptor patterns", async () => {
			const interceptedBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bashInterceptor.enabled": true,
							"bashInterceptor.patterns": [
								{
									pattern: "^\\s*customcmd\\s+",
									tool: "grep",
									message: "Use the `grep` tool for customcmd.",
								},
							],
						}),
					),
				),
			);
			await expect(
				interceptedBashTool.execute(
					"test-call-8-intercept-custom",
					{ command: "customcmd foo" },
					undefined,
					undefined,
					createTestToolContext(["grep"]),
				),
			).rejects.toThrow(/Use the `grep` tool for customcmd\./);
		});

		it("should expose env values without shell re-parsing", async () => {
			const mermaid = [
				"flowchart TD",
				'N0["attack"]',
				'N1["[target] cluster"]',
				'N2["diff-review"]',
				'N3["extract"]',
				'N4["report"]',
				'N5["setup"]',
				"N3 --> N0",
				"N0 --> N1",
				"N2 --> N1",
				"N3 --> N2",
				"N5 --> N3",
				"N1 --> N4",
			].join("\n");
			const result = await bashTool.execute("test-call-8-env", {
				command: "printf '%s' \"$MERMAID\"",
				env: { MERMAID: mermaid },
			});
			const output = getTextOutput(result);
			expect(output).toContain('N0["attack"]');
			expect(output).toContain("N1 --> N4");
			expect(fs.existsSync(path.join(testDir, "N0"))).toBe(false);
			expect(fs.existsSync(path.join(testDir, "N4"))).toBe(false);
		});

		it("should resolve local:// destination paths for mv commands", async () => {
			const sourcePath = path.join(testDir, "move-source.json");
			const targetPath = path.join(getTestArtifactsDir(session), "local", "moved-via-bash.json");
			fs.writeFileSync(sourcePath, '{"move":true}\n');

			await bashTool.execute("test-call-8-local-mv", { command: `mv ${sourcePath} local://moved-via-bash.json` });

			expect(fs.existsSync(sourcePath)).toBe(false);
			expect(fs.existsSync(targetPath)).toBe(true);
			expect(fs.readFileSync(targetPath, "utf-8")).toBe('{"move":true}\n');
		});

		it("should stream output updates", async () => {
			const updates: string[] = [];
			const result = await bashTool.execute(
				"test-call-8-stream",
				{ command: "for i in 1 2 3; do echo $i; sleep 0.05; done" },
				undefined,
				update => {
					const text = update.content?.find(c => c.type === "text")?.text ?? "";
					updates.push(text);
				},
			);

			expect(updates.length).toBeGreaterThan(1);
			expect(getTextOutput(result)).toContain("1");
			expect(getTextOutput(result)).toContain("3");
		});

		it("should persist environment variables between commands", async () => {
			if (process.platform === "win32" || Bun.env.PI_SHELL_PERSIST !== "1") {
				return;
			}

			await bashTool.execute("test-call-8-env-set", { command: "export PI_TEST_VAR=hello" });
			const result = await bashTool.execute("test-call-8-env-get", { command: "echo $PI_TEST_VAR" });
			expect(getTextOutput(result)).toContain("hello");
		});

		it("should keep only the tail of truncated output by default and write the full artifact", async () => {
			const result = await bashTool.execute("test-call-8-artifact", {
				command:
					"printf 'HEAD\\n'; i=1; while [ \"$i\" -le 6000 ]; do printf 'middle-%05d\\n' \"$i\"; i=$((i + 1)); done; printf 'TAIL\\n'",
			});
			const output = getTextOutput(result);
			const truncation = result.details?.meta?.truncation;

			expect(output).not.toContain("HEAD");
			expect(output).toContain("TAIL");
			expect(truncation?.direction).toBe("tail");
			expect(truncation?.headRange).toBeUndefined();
			expect(truncation?.outputBytes).toBe(1024);
			const artifactId = truncation?.artifactId;
			expect(artifactId).toBeDefined();
			if (artifactId) {
				const artifactPath = path.join(getTestArtifactsDir(session), `${artifactId}.bash.log`);
				expect(await Bun.file(artifactPath).exists()).toBe(true);
				const artifact = await Bun.file(artifactPath).text();
				expect(artifact).toContain("HEAD");
				expect(artifact).toContain("middle-03000");
				expect(artifact).toContain("TAIL");
			}
		});

		it("publishes truncated output through managed storage without a writable path", async () => {
			const agentDir = path.join(testDir, "managed-agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const manager = SessionManager.create(testDir, SessionManager.managedDestination(testDir, agentDir));
			testSessionManagers.push(manager);
			await manager.ensureOnDisk();
			const managedSession = createTestToolSession(
				testDir,
				Settings.isolated(),
				{ allocateOutputArtifact: undefined },
				manager,
			);
			expect(managedSession.allocateOutputArtifact).toBeUndefined();
			const tool = wrapToolWithMetaNotice(new BashTool(managedSession));
			const result = await tool.execute("test-call-managed-artifact", {
				command:
					"printf 'HEAD\\n'; i=1; while [ \"$i\" -le 400 ]; do printf 'middle-%05d\\n' \"$i\"; i=$((i + 1)); done; printf 'TAIL\\n'",
			});
			const truncation = result.details?.meta?.truncation;
			const artifactId = truncation?.artifactId;

			expect(getTextOutput(result)).not.toContain("HEAD");
			expect(getTextOutput(result)).toContain("TAIL");
			expect(artifactId).toBeDefined();
			if (!artifactId) throw new Error("expected managed artifact id");
			const artifactPath = await manager.getArtifactPath(artifactId);
			expect(artifactPath).not.toBeNull();
			const artifact = await Bun.file(artifactPath!).text();
			expect(artifact).toContain("HEAD");
			expect(artifact).toContain("middle-00200");
			expect(artifact).toContain("TAIL");
		});

		it("reports artifact writer creation failure without publishing an artifact id", async () => {
			const sink = new OutputSink({
				artifactPath: path.join(testDir, "missing-artifact-parent", "output.log"),
				artifactId: "unpublished-artifact",
				spillThreshold: 4,
			});
			sink.push("abcdefgh");
			const summary = await sink.dump();

			expect(summary.artifactId).toBeUndefined();
			expect(summary.artifactFailureDiagnostic).toMatch(/^(create|write|end):/);

			const unavailable = new OutputSink({ spillThreshold: 4 });
			unavailable.push("abcdefgh");
			const unavailableSummary = await unavailable.dump();
			expect(unavailableSummary.artifactFailureDiagnostic).toBeUndefined();
		});

		it("publishes capped original output through the real session publisher", async () => {
			const originalText = "界".repeat(Math.floor(DEFAULT_ARTIFACT_MAX_BYTES / 3) + 1);
			const retainedPrefix = truncateHeadBytes(originalText, DEFAULT_ARTIFACT_MAX_BYTES);
			const originalBytes = Buffer.byteLength(originalText, "utf-8");
			const expectedOmittedBytes = originalBytes - retainedPrefix.bytes;
			let cappedResult: BashOriginalArtifactSaveResult | undefined;
			const manager = SessionManager.inMemory();
			try {
				const managerSession = createTestToolSession(
					testDir,
					Settings.isolated(),
					{ getArtifactManager: undefined, allocateOutputArtifact: undefined },
					manager,
				);
				await saveBashOriginalArtifactForTests(managerSession, originalText, result => {
					cappedResult = result;
				});
				if (cappedResult?.status !== "saved") {
					throw new Error("expected capped original output to be saved by the session publisher");
				}
				expect(cappedResult).toEqual({
					status: "saved",
					artifactId: "0",
					complete: false,
					omittedBytes: expectedOmittedBytes,
				});
				expect(retainedPrefix.bytes).toBe(DEFAULT_ARTIFACT_MAX_BYTES - 1);
				expect(expectedOmittedBytes).toBe(3);
				expect(Buffer.byteLength(retainedPrefix.text, "utf-8")).toBe(retainedPrefix.bytes);

				const reference = formatArtifactReference(cappedResult.artifactId, cappedResult.omittedBytes);
				expect(reference).toContain("retained output");
				expect(reference).toContain("omitted by the artifact storage cap");
				expect(reference).not.toContain("full output");

				const artifactPath = await manager.getArtifactPath(cappedResult.artifactId);
				expect(artifactPath).not.toBeNull();
				if (!artifactPath) throw new Error("expected a resolvable session artifact URI");
				expect(path.basename(artifactPath)).toBe("0.bash-original.log");
				expect(await Bun.file(artifactPath).text()).toBe(
					`${retainedPrefix.text}\n[artifact truncated after ${retainedPrefix.bytes} bytes; omitted at least ${expectedOmittedBytes} bytes]\n`,
				);
				expect(Buffer.byteLength(originalText, "utf-8")).toBe(originalBytes);
			} finally {
				await manager.close();
			}
		});

		it("publishes foreground Bash output through the invocation-bound session publisher", async () => {
			const sessionFile = path.join(testDir, "bash-publisher.jsonl");
			await Bun.write(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "bash-publisher", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				sessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			try {
				const expectedOutput = `START\n${"界".repeat(6_000)}\nEND\n`;
				const tool = wrapToolWithMetaNotice(
					new BashTool(
						createTestToolSession(
							testDir,
							Settings.isolated({ "tools.bashOutputHeadBytes": 8, "tools.bashOutputTailBytes": 8 }),
							{ getArtifactManager: undefined, allocateOutputArtifact: undefined },
							manager,
						),
					),
				);
				const result = await tool.execute("bash-publisher-call", {
					command:
						"printf 'START\\n'; i=0; while [ \"$i\" -lt 6000 ]; do printf '界'; i=$((i + 1)); done; printf '\\nEND\\n'",
				});
				const artifactId = result.details?.meta?.truncation?.artifactId;
				expect(artifactId).toBeDefined();
				if (!artifactId) throw new Error("Expected a session-published Bash artifact");
				const artifactPath = await manager.getArtifactPath(artifactId);
				expect(artifactPath).toBe(path.join(sessionFile.slice(0, -6), `${artifactId}.bash.log`));
				expect(await Bun.file(artifactPath!).bytes()).toEqual(Buffer.from(expectedOutput, "utf8"));
				expect(await Bun.file(artifactPath!).text()).toBe(expectedOutput);
			} finally {
				await manager.close();
			}
		});

		it("reports a real session publisher failure and genuine publisher unavailability", async () => {
			const blockedArtifactDirectory = path.join(testDir, "blocked-artifact-directory");
			await Bun.write(blockedArtifactDirectory, "not a directory");
			const sessionFile = `${blockedArtifactDirectory}.jsonl`;
			await Bun.write(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "publisher-failure", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				sessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			try {
				let failedResult: BashOriginalArtifactSaveResult | undefined;
				const managerSession = createTestToolSession(
					testDir,
					Settings.isolated(),
					{ getArtifactManager: undefined, allocateOutputArtifact: undefined },
					manager,
				);
				await saveBashOriginalArtifactForTests(managerSession, "original", result => {
					failedResult = result;
				});
				expect(failedResult?.status).toBe("failed");
				if (failedResult?.status !== "failed") throw new Error("expected real artifact publisher failure");
				expect(failedResult.diagnostic).toBe(`Unsafe managed directory: ${blockedArtifactDirectory}`);
				expect(await Bun.file(blockedArtifactDirectory).text()).toBe("not a directory");

				let unavailableResult: BashOriginalArtifactSaveResult | undefined;
				const unavailableSession = createTestToolSession(testDir, Settings.isolated(), {
					captureArtifactPublication: undefined,
					getArtifactManager: undefined,
					allocateOutputArtifact: undefined,
				});
				await saveBashOriginalArtifactForTests(unavailableSession, "original", result => {
					unavailableResult = result;
				});
				expect(unavailableResult).toEqual({ status: "unavailable" });
			} finally {
				await manager.close();
			}
		});

		it("does not expose ids from a retired session artifact publisher", async () => {
			const sessionFile = path.join(testDir, "retired-publisher.jsonl");
			await Bun.write(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "retired-publisher", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				sessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			let prepared: PreparedNewSession | undefined;
			try {
				const publication = manager.captureArtifactPublication();
				prepared = await manager.prepareFork();
				if (!prepared) throw new Error("expected a prepared successor session");
				manager.commitPreparedNewSession(prepared);
				prepared = undefined;

				const result = await saveAgentBashOriginalArtifact(publication, "raw output from a retired publisher");
				expect(result.status).toBe("failed");
				if (result.status !== "failed") throw new Error("expected retired publication to fail closed");
				expect(result.diagnostic).toContain("Session artifact continuation is no longer authorized.");
				expect(JSON.stringify(result)).not.toContain("artifact://");
			} finally {
				if (prepared) await manager.discardPreparedNewSession(prepared);
				await manager.close();
			}
		});

		it("publishes direct SDK Bash originals only to the session active at execution entry", async () => {
			const bashCwd = path.join(testDir, "sdk-bash-cwd");
			fs.mkdirSync(bashCwd);
			const changedFile = path.join(bashCwd, "output.txt");
			const git = (...args: string[]): void => {
				const result = Bun.spawnSync(["git", "-C", bashCwd, ...args], { stdout: "pipe", stderr: "pipe" });
				if (result.exitCode !== 0) {
					throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString("utf8")}`);
				}
			};
			git("init", "--quiet");
			git("config", "user.name", "GJC test");
			git("config", "user.email", "gjc-test@example.invalid");
			await Bun.write(changedFile, "baseline\n");
			git("add", "--", "output.txt");
			git("commit", "--quiet", "-m", "baseline");
			const expectedOriginal = `${Array.from({ length: 6_000 }, (_, index) => `changed-${index}-界`).join("\n")}\n`;
			await Bun.write(changedFile, expectedOriginal);
			const bashCommand = "git diff --no-color --unified=0 -- output.txt";
			const expectedDiff = Bun.spawnSync(
				["git", "-C", bashCwd, "diff", "--no-color", "--unified=0", "--", "output.txt"],
				{ stdout: "pipe", stderr: "pipe" },
			).stdout.toString("utf8");
			const sessionFile = path.join(testDir, "sdk-bash-session.jsonl");
			await Bun.write(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "sdk-bash-source", timestamp: "0", cwd: bashCwd })}\n`,
			);
			const manager = await SessionManager.open(
				sessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			const authStorage = await AuthStorage.create(path.join(testDir, "sdk-bash-auth.db"));
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("expected bundled Anthropic test model");
			const hookStarted = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			let holdHook = false;
			let created: CreateAgentSessionResult | undefined;
			let prepared: PreparedNewSession | undefined;
			const captureSpy = vi.spyOn(manager, "captureArtifactPublication");
			try {
				created = await createAgentSession({
					cwd: bashCwd,
					agentDir: testDir,
					authStorage,
					model,
					sessionManager: manager,
					settings: Settings.isolated({ "shellMinimizer.enabled": true, "compaction.enabled": false }),
					disableExtensionDiscovery: true,
					extensions: [
						pi => {
							pi.on("user_bash", async event => {
								if (!holdHook || event.command !== bashCommand) return;
								holdHook = false;
								hookStarted.resolve();
								await releaseHook.promise;
							});
						},
					],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					notificationHostModeSupported: false,
					sdkHostModeSupported: false,
				});
				captureSpy.mockClear();

				const sourceResult = await created.session.executeBash(bashCommand);
				const sourceArtifactId = /\[raw output: artifact:\/\/([^\]\s]+)\]/u.exec(sourceResult.output)?.[1];
				expect(sourceArtifactId).toBeDefined();
				if (!sourceArtifactId) throw new Error("expected direct SDK Bash to publish its minimized original output");
				const sourceArtifactPath = await manager.getArtifactPath(sourceArtifactId);
				expect(sourceArtifactPath).toBe(
					path.join(sessionFile.slice(0, -6), `${sourceArtifactId}.bash-original.log`),
				);
				if (!sourceArtifactPath) throw new Error("expected direct SDK Bash original artifact path");
				expect(await Bun.file(sourceArtifactPath).bytes()).toEqual(Buffer.from(expectedDiff, "utf8"));
				expect(captureSpy).toHaveBeenCalledTimes(1);

				prepared = await manager.prepareFork();
				if (!prepared?.sessionFile) throw new Error("expected a prepared SDK successor session");
				const successorSessionFile = prepared.sessionFile;
				const successorArtifactsDir = successorSessionFile.slice(0, -6);
				const readSuccessorInventory = async (): Promise<Map<string, Uint8Array<ArrayBuffer> | null>> => {
					const inventory = new Map<string, Uint8Array<ArrayBuffer> | null>();
					const visit = async (relativeDirectory: string): Promise<void> => {
						const entries = fs.readdirSync(path.join(successorArtifactsDir, relativeDirectory), {
							withFileTypes: true,
						});
						entries.sort((left, right) => left.name.localeCompare(right.name));
						for (const entry of entries) {
							const relativePath = path.join(relativeDirectory, entry.name);
							if (entry.isDirectory()) {
								inventory.set(`${relativePath}/`, null);
								await visit(relativePath);
							} else if (entry.isFile()) {
								inventory.set(
									relativePath,
									await Bun.file(path.join(successorArtifactsDir, relativePath)).bytes(),
								);
							} else {
								throw new Error(`unexpected successor artifact entry: ${relativePath}`);
							}
						}
					};
					if (fs.existsSync(successorArtifactsDir)) await visit("");
					return inventory;
				};
				const successorInventoryBefore = await readSuccessorInventory();
				expect(successorInventoryBefore.get(`${sourceArtifactId}.bash-original.log`)).toEqual(
					Buffer.from(expectedDiff, "utf8"),
				);
				expect(successorInventoryBefore.has(`.artifact-id-${sourceArtifactId}`)).toBe(true);
				captureSpy.mockClear();

				holdHook = true;
				const staleExecution = created.session.executeBash(bashCommand);
				await hookStarted.promise;
				expect(captureSpy).toHaveBeenCalledTimes(1);
				manager.commitPreparedNewSession(prepared);
				prepared = undefined;
				releaseHook.resolve();
				const staleResult = await staleExecution;
				// A session replaced while the user hook is pending fences the stale execution (#7577).
				expect(staleResult).toMatchObject({ output: "[Command cancelled]\n", cancelled: true });
				expect(await readSuccessorInventory()).toEqual(successorInventoryBefore);

				const successorResult = await created.session.executeBash(bashCommand);
				const successorArtifactId = /\[raw output: artifact:\/\/([^\]\s]+)\]/u.exec(successorResult.output)?.[1];
				expect(successorArtifactId).toBeDefined();
				if (!successorArtifactId) throw new Error("expected fresh successor Bash original publication");
				expect(successorArtifactId).not.toBe(sourceArtifactId);
				const successorArtifactPath = await manager.getArtifactPath(successorArtifactId);
				expect(successorArtifactPath).toBe(
					path.join(successorArtifactsDir, `${successorArtifactId}.bash-original.log`),
				);
				if (!successorArtifactPath) throw new Error("expected successor Bash original artifact path");
				expect(await Bun.file(successorArtifactPath).bytes()).toEqual(Buffer.from(expectedDiff, "utf8"));
				const inheritedArtifactPath = await manager.getArtifactPath(sourceArtifactId);
				expect(inheritedArtifactPath).toBe(
					path.join(successorArtifactsDir, `${sourceArtifactId}.bash-original.log`),
				);
				if (!inheritedArtifactPath) throw new Error("expected inherited source Bash original artifact path");
				expect(await Bun.file(inheritedArtifactPath).bytes()).toEqual(Buffer.from(expectedDiff, "utf8"));
				expect(captureSpy).toHaveBeenCalledTimes(2);
			} finally {
				releaseHook.resolve();
				if (prepared) await manager.discardPreparedNewSession(prepared);
				captureSpy.mockRestore();
				if (created) await created.session.dispose();
				else await manager.close();
				authStorage.close();
			}
		}, 30_000);

		it("executes Bash with a captured original publisher across async preparation and session commit", async () => {
			const firstCwd = path.join(testDir, "first-cwd");
			const heldCwd = path.join(testDir, "held-cwd");
			fs.mkdirSync(firstCwd);
			fs.mkdirSync(heldCwd);
			const sessionFile = path.join(testDir, "session.jsonl");
			await Bun.write(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "bash-capture-source", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				sessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			let prepared: PreparedNewSession | undefined;
			const heldStat = holdFilesystemStatAfterResult(heldCwd);
			const captureSpy = vi.spyOn(manager, "captureArtifactPublication");
			try {
				prepared = await manager.prepareFork();
				if (!prepared?.sessionFile) throw new Error("expected an uncommitted successor session");
				const successorSessionFile = prepared.sessionFile;
				const successorArtifactsDir = successorSessionFile.slice(0, -6);
				const readSuccessorInventory = async (): Promise<Map<string, Uint8Array<ArrayBuffer>>> => {
					const names = fs.existsSync(successorArtifactsDir) ? fs.readdirSync(successorArtifactsDir).sort() : [];
					const inventory = new Map<string, Uint8Array<ArrayBuffer>>();
					for (const name of names) {
						inventory.set(name, await Bun.file(path.join(successorArtifactsDir, name)).bytes());
					}
					return inventory;
				};
				const successorInventoryBefore = await readSuccessorInventory();
				const settings = Settings.isolated({
					"tools.bashOutputTailBytes": 8,
					"tools.bashOutputHeadBytes": 8,
				});
				const bridgeFor = (): ClientBridge =>
					({
						capabilities: { terminal: true },
						createTerminal: async ({ command, cwd }: { command: string; cwd: string }) => {
							const child = Bun.spawn(["bash", "-lc", command], { cwd, stdout: "pipe", stderr: "pipe" });
							const output = Promise.all([
								new Response(child.stdout).text(),
								new Response(child.stderr).text(),
							]).then(([stdout, stderr]) => stdout + stderr);
							return {
								terminalId: "test-terminal",
								currentOutput: async () => ({ output: await output, truncated: false }),
								waitForExit: async () => ({ exitCode: await child.exited }),
								kill: async () => {
									child.kill();
								},
								release: async () => {},
							};
						},
					}) as unknown as ClientBridge;
				const createBashSession = (cwd: string): ToolSession =>
					createTestToolSession(
						cwd,
						settings,
						{
							getClientBridge: bridgeFor,
						},
						manager,
					);
				const originalCommand = (label: string): string =>
					`printf '${label}\\n'; i=0; while [ "$i" -lt 6000 ]; do printf '界'; i=$((i + 1)); done; printf '\\nEND\\n'`;
				const firstOriginal = `FIRST\n${"界".repeat(6_000)}\nEND\n`;
				const firstTool = new BashTool(createBashSession(firstCwd));
				const firstResult = await firstTool.execute("bash-original-before-commit", {
					command: originalCommand("FIRST"),
				});
				const firstArtifactId = firstResult.details?.meta?.truncation?.artifactId;
				expect(firstArtifactId).toBeDefined();
				if (!firstArtifactId) throw new Error("expected a saved original-output reference");
				const firstArtifactPath = await manager.getArtifactPath(firstArtifactId);
				expect(firstArtifactPath).not.toBeNull();
				if (!firstArtifactPath) throw new Error("expected the source session artifact path");
				expect(path.basename(firstArtifactPath)).toBe(`${firstArtifactId}.bash-original.log`);
				expect(firstArtifactPath).toBe(path.join(sessionFile.slice(0, -6), `${firstArtifactId}.bash-original.log`));
				expect(await Bun.file(firstArtifactPath).text()).toBe(firstOriginal);
				expect(captureSpy).toHaveBeenCalledTimes(1);

				const secondTool = new BashTool(createBashSession(heldCwd));
				const secondExecution = secondTool.execute("bash-original-after-commit", {
					command: originalCommand("SECOND"),
				});
				await heldStat.started;
				expect(captureSpy).toHaveBeenCalledTimes(2);
				manager.commitPreparedNewSession(prepared);
				prepared = undefined;
				heldStat.release();
				const secondResult = await secondExecution;
				const secondText = getTextOutput(secondResult);
				expect(secondText).toContain("Bash output artifact save failed");
				expect(secondText.match(/Bash output artifact (?:save|writer) failed/gu)).toHaveLength(1);
				expect(secondText).not.toContain("Bash output artifact writer failed");
				expect(secondText).not.toContain(`artifact://${firstArtifactId}`);
				const successorInventoryAfter = await readSuccessorInventory();
				expect(successorInventoryAfter).toEqual(successorInventoryBefore);
				for (const [name] of successorInventoryBefore) {
					expect(await Bun.file(path.join(successorArtifactsDir, name)).text()).not.toContain("SECOND");
				}
			} finally {
				heldStat.release();
				heldStat.restore();
				captureSpy.mockRestore();
				if (prepared) await manager.discardPreparedNewSession(prepared);
				await manager.close();
			}
		});
		it("renders one minimized-save failure notice through BashTool without duplicate writer notices", async () => {
			const bashCwd = path.join(testDir, "bash-minimized-failure");
			fs.mkdirSync(bashCwd);
			const changedFile = path.join(bashCwd, "output.txt");
			const git = (...args: string[]): void => {
				const result = Bun.spawnSync(["git", "-C", bashCwd, ...args], { stdout: "pipe", stderr: "pipe" });
				if (result.exitCode !== 0) {
					throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString("utf8")}`);
				}
			};
			git("init", "--quiet");
			git("config", "user.name", "GJC test");
			git("config", "user.email", "gjc-test@example.invalid");
			await Bun.write(changedFile, "baseline\n");
			git("add", "--", "output.txt");
			git("commit", "--quiet", "-m", "baseline");
			const expectedOriginal = `${Array.from({ length: 6_000 }, (_, index) => `changed-${index}-界`).join("\n")}\n`;
			await Bun.write(changedFile, expectedOriginal);
			const manager = SessionManager.create(bashCwd, SessionManager.explicitDestination(testDir));
			const captureSpy = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async () => {
				throw new Error("artifact save rejected");
			});
			try {
				const tool = new BashTool(
					createTestToolSession(bashCwd, Settings.isolated({ "shellMinimizer.enabled": true }), {}, manager),
				);
				const result = await tool.execute("bash-minimized-save-failure", {
					command: "git diff --no-color --unified=0 -- output.txt",
				});
				const text = getTextOutput(result);
				expect(text).toContain("Bash output artifact save failed: artifact save rejected");
				expect(text.match(/Bash output artifact (?:save|writer) failed/gu)).toHaveLength(1);
				expect(text).not.toContain("Bash output artifact writer failed");
				expect(result.details?.meta?.truncation?.artifactFailureNoticeOwner).toBe("body");
				expect(result.details?.meta?.truncation?.artifactFailureNoticeText).toBe(
					"Bash output artifact save failed: artifact save rejected",
				);
			} finally {
				captureSpy.mockRestore();
				await manager.close();
			}
		});

		it(
			"keeps real Bash and Monitor publishers bound across preparation and session commits",
			async () => {
				type PublicationMode = "native-foreground" | "managed-foreground" | "async-background" | "monitor";
				const modes: PublicationMode[] = ["native-foreground", "managed-foreground", "async-background", "monitor"];

				for (const mode of modes) {
					AsyncJobManager.resetForTests();
					const modeDir = path.join(testDir, mode);
					const heldCwd = path.join(modeDir, "held-cwd");
					fs.mkdirSync(heldCwd, { recursive: true });
					const manager = SessionManager.create(modeDir, SessionManager.explicitDestination(modeDir));
					await manager.ensureOnDisk();
					const sessionFile = manager.getSessionFile();
					if (!sessionFile) throw new Error(`expected persisted session for ${mode}`);

					const deliveries: Array<{ jobId: string; text: string }> = [];
					const asyncManager =
						mode === "native-foreground"
							? undefined
							: new AsyncJobManager({
									onJobComplete: async (jobId, text) => {
										deliveries.push({ jobId, text });
									},
								});
					if (asyncManager) AsyncJobManager.setInstance(asyncManager);
					const settings = Settings.isolated({
						"async.enabled": mode === "async-background" || mode === "monitor",
						"bash.autoBackground.enabled": false,
						"tools.bashOutputHeadBytes": 8,
						"tools.bashOutputTailBytes": 8,
					});
					const captureSpy = vi.spyOn(manager, "captureArtifactPublication");
					const expectedOutput = (label: string): string => `${label}\n${"界".repeat(400)}\nEND\n`;
					const commandFor = (label: string): string =>
						`printf '${label}\\n'; i=0; while [ "$i" -lt 400 ]; do printf '界'; i=$((i + 1)); done; printf '\\nEND\\n'`;
					const runInvocation = async (
						label: string,
						cwd?: string,
					): Promise<{ text: string; artifactIds: string[] }> => {
						const session = createTestToolSession(modeDir, settings, {}, manager);
						const tool = new BashTool(session);
						const wrappedTool = wrapToolWithMetaNotice(tool);
						const command = commandFor(label);
						const callId = `publisher-${mode}-${label}`;
						let managedForegroundCompletion: Promise<void> | undefined;
						let unsubscribeManagedForeground: (() => void) | undefined;
						if (mode === "managed-foreground") {
							if (!asyncManager) throw new Error("Managed foreground fixture requires an async job manager");
							const existingJobIds = new Set(asyncManager.getJobsSnapshot().jobs.map(job => job.id));
							const captureRegisteredJob = (): void => {
								for (const entry of asyncManager.getJobsSnapshot().jobs) {
									if (entry.kind !== "bash" || existingJobIds.has(entry.id)) continue;
									existingJobIds.add(entry.id);
									const job = asyncManager.getJob(entry.id);
									if (!job) continue;
									managedForegroundCompletion = job.promise;
									unsubscribeManagedForeground?.();
									return;
								}
							};
							unsubscribeManagedForeground = asyncManager.onChange(captureRegisteredJob);
						}
						if (mode === "monitor") {
							if (!asyncManager) throw new Error("Monitor fixture requires an async job manager");
							const rawLines: string[] = [];
							const started = await tool.startMonitorJob(
								{ command, cwd },
								{ onRawLine: line => rawLines.push(line) },
							);
							const job = asyncManager.getJob(started.jobId);
							if (!job) throw new Error("expected the Monitor job in its actual manager");
							await job.promise;
							await asyncManager.drainDeliveries({ timeoutMs: 1 });
							expect(rawLines.join("\n")).toContain(label);
							const delivery = deliveries.find(item => item.jobId === started.jobId);
							if (!delivery) throw new Error("expected Monitor's actual job completion delivery");
							return { text: delivery.text, artifactIds: artifactIdsInText(delivery.text) };
						}

						if (mode === "async-background") {
							if (!asyncManager) throw new Error("Async Bash fixture requires an async job manager");
							const result = await wrappedTool.execute(callId, { command, cwd, async: true });
							const jobId = result.details?.async?.jobId;
							if (!jobId) throw new Error("expected the actual async Bash job id");
							const job = asyncManager.getJob(jobId);
							if (!job) throw new Error("expected the async Bash job in its actual manager");
							await job.promise;
							await asyncManager.drainDeliveries({ timeoutMs: 1 });
							const delivery = deliveries.find(item => item.jobId === jobId);
							if (!delivery) throw new Error("expected async Bash's actual job completion delivery");
							return { text: delivery.text, artifactIds: artifactIdsInText(delivery.text) };
						}

						try {
							const result = await wrappedTool.execute(callId, { command, cwd });
							const text = getTextOutput(result);
							if (mode === "managed-foreground") {
								if (!managedForegroundCompletion)
									throw new Error("expected the actual managed foreground job completion promise");
								await managedForegroundCompletion;
							}
							return { text, artifactIds: artifactIdsInText(text) };
						} finally {
							unsubscribeManagedForeground?.();
						}
					};

					let prepared: PreparedNewSession | undefined;
					let heldStat: HeldFilesystemStat | undefined;
					try {
						const original = await runInvocation("SOURCE-A");
						expect(captureSpy).toHaveBeenCalledTimes(1);
						expect(original.text).toContain("END");
						const sourceArtifact = await findExactPublishedArtifact(
							manager,
							original.text,
							expectedOutput("SOURCE-A"),
						);
						expect(sourceArtifact).toBeDefined();
						if (!sourceArtifact) throw new Error(`expected real SOURCE-A artifact for ${mode}`);
						const sourceArtifactsDir = sessionFile.slice(0, -6);
						const sourceInventory = await readDirectoryBytes(sourceArtifactsDir);
						const artifactMarkerNames = [...sourceInventory.keys()].filter(name => name.includes(".artifact-id"));
						expect(artifactMarkerNames.length).toBeGreaterThan(0);

						prepared = await manager.prepareFork();
						if (!prepared?.sessionFile) throw new Error(`expected a fork candidate for ${mode}`);
						const successorSessionId = prepared.sessionId;
						const successorSessionFile = prepared.sessionFile;
						const successorArtifactsDir = successorSessionFile.slice(0, -6);
						const successorInventory = await readDirectoryBytes(successorArtifactsDir);
						expect(successorInventory).toEqual(sourceInventory);
						for (const markerName of artifactMarkerNames) {
							expect(successorInventory.get(markerName)).toEqual(sourceInventory.get(markerName));
						}
						const inheritedArtifactBytes = successorInventory.get(path.basename(sourceArtifact.path));
						expect(inheritedArtifactBytes).toEqual(await Bun.file(sourceArtifact.path).bytes());

						heldStat = holdFilesystemStatAfterResult(heldCwd);
						const retainedInvocation = runInvocation("RETAINED-A", heldCwd);
						await heldStat.started;
						expect(captureSpy).toHaveBeenCalledTimes(2);
						manager.commitPreparedNewSession(prepared);
						prepared = undefined;
						expect(manager.getSessionId()).toBe(successorSessionId);
						heldStat.release();

						const retained = await retainedInvocation;
						expect(retained.text).toContain("END");
						expect(retained.text).toContain("Bash output artifact writer failed");
						expect(retained.text).toContain("Session artifact continuation is no longer authorized.");
						expect(retained.artifactIds).toEqual([]);
						const successorAfterRetained = await readDirectoryBytes(successorArtifactsDir);
						expect(successorAfterRetained).toEqual(successorInventory);
						for (const [name, bytes] of successorInventory) {
							expect(await Bun.file(path.join(successorArtifactsDir, name)).bytes()).toEqual(bytes);
						}

						const successor = await runInvocation("SUCCESSOR-B");
						expect(captureSpy).toHaveBeenCalledTimes(3);
						expect(successor.text).toContain("END");
						expect(successor.artifactIds.length).toBeGreaterThan(0);
						const successorArtifact = await findExactPublishedArtifact(
							manager,
							successor.text,
							expectedOutput("SUCCESSOR-B"),
						);
						expect(successorArtifact).toBeDefined();
						if (!successorArtifact) throw new Error(`expected real SUCCESSOR-B artifact for ${mode}`);
						expect(successorArtifact.id).not.toBe(sourceArtifact.id);
						expect(successorArtifact.path.startsWith(`${successorArtifactsDir}${path.sep}`)).toBe(true);
						const inheritedAPath = await manager.getArtifactPath(sourceArtifact.id);
						expect(inheritedAPath).not.toBeNull();
						if (!inheritedAPath) throw new Error(`expected inherited SOURCE-A artifact after ${mode} commit`);
						expect(await Bun.file(inheritedAPath).bytes()).toEqual(await Bun.file(sourceArtifact.path).bytes());
					} finally {
						heldStat?.release();
						heldStat?.restore();
						if (prepared) await manager.discardPreparedNewSession(prepared);
						if (asyncManager) await asyncManager.dispose();
						AsyncJobManager.resetForTests();
						captureSpy.mockRestore();
						await manager.close();
					}
				}
			},
			{ timeout: 45000 },
		);

		it("surfaces artifact writer diagnostics on successful Bash results", async () => {
			const baselineSession = createTestToolSession(testDir);
			const captureArtifactPublication = baselineSession.captureArtifactPublication;
			if (!captureArtifactPublication) throw new Error("expected a session artifact publisher");
			const baselinePublication = captureArtifactPublication();
			const baselineId = await baselinePublication("enabled publisher baseline", "bash");
			expect(baselineId).toBeDefined();
			if (!baselineId) throw new Error("expected genuine enabled publisher baseline");
			const getArtifactManager = baselineSession.getArtifactManager;
			if (!getArtifactManager) throw new Error("expected the session artifact manager accessor");
			const baselineManager = getArtifactManager();
			if (!baselineManager) throw new Error("expected baseline artifact manager");
			const baselinePath = await baselineManager.getPath(baselineId);
			expect(baselinePath).not.toBeNull();
			if (!baselinePath) throw new Error("expected the published baseline artifact path");
			expect(path.basename(baselinePath)).toBe(`${baselineId}.bash.log`);
			expect(await Bun.file(baselinePath).text()).toBe("enabled publisher baseline");
			const blockedArtifactDirectory = path.join(testDir, "missing-bash-artifact-parent");
			await Bun.write(blockedArtifactDirectory, "not a directory");
			const blockedSessionFile = `${blockedArtifactDirectory}.jsonl`;
			await Bun.write(
				blockedSessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "writer-failure", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				blockedSessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			try {
				const failingTool = wrapToolWithMetaNotice(
					new BashTool(
						createTestToolSession(
							testDir,
							Settings.isolated(),
							{ allocateOutputArtifact: undefined, getArtifactManager: undefined },
							manager,
						),
					),
				);
				const result = await failingTool.execute("test-writer-failure", {
					command: 'i=0; while [ "$i" -lt 2000 ]; do printf x; i=$((i + 1)); done',
				});
				const text = getTextOutput(result);

				expect(text).toContain(
					`Bash output artifact writer failed: Unsafe managed directory: ${blockedArtifactDirectory}`,
				);
				expect(text).not.toContain("Read artifact://");
				expect(await Bun.file(blockedArtifactDirectory).text()).toBe("not a directory");
			} finally {
				await manager.close();
			}
		});

		it("does not let spoofed command output suppress a Bash artifact writer notice", async () => {
			const blockedArtifactDirectory = path.join(testDir, "missing-bash-spoof-parent");
			await Bun.write(blockedArtifactDirectory, "not a directory");
			const blockedSessionFile = `${blockedArtifactDirectory}.jsonl`;
			await Bun.write(
				blockedSessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "writer-spoof", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				blockedSessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			try {
				const failingTool = wrapToolWithMetaNotice(
					new BashTool(
						createTestToolSession(
							testDir,
							Settings.isolated(),
							{ allocateOutputArtifact: undefined, getArtifactManager: undefined },
							manager,
						),
					),
				);
				const spoof = `Bash output artifact save failed: Unsafe managed directory: ${blockedArtifactDirectory}`;
				const command = `printf '%s\\n' ${JSON.stringify(spoof)}; i=0; while [ "$i" -lt 2000 ]; do printf x; i=$((i + 1)); done`;
				const result = await failingTool.execute("test-writer-spoof", { command });
				const text = getTextOutput(result);
				expect(text).toContain(spoof);
				expect(text).toContain(
					`Bash output artifact writer failed: Unsafe managed directory: ${blockedArtifactDirectory}`,
				);
			} finally {
				await manager.close();
			}
		});

		it("surfaces artifact writer diagnostics on failed Bash results", async () => {
			const baselineSession = createTestToolSession(testDir);
			const captureArtifactPublication = baselineSession.captureArtifactPublication;
			if (!captureArtifactPublication) throw new Error("expected a session artifact publisher");
			const baselinePublication = captureArtifactPublication();
			const baselineId = await baselinePublication("enabled publisher baseline", "bash");
			expect(baselineId).toBeDefined();
			if (!baselineId) throw new Error("expected genuine enabled publisher baseline");
			const getArtifactManager = baselineSession.getArtifactManager;
			if (!getArtifactManager) throw new Error("expected the session artifact manager accessor");
			const baselineManager = getArtifactManager();
			if (!baselineManager) throw new Error("expected baseline artifact manager");
			const baselinePath = await baselineManager.getPath(baselineId);
			expect(baselinePath).not.toBeNull();
			if (!baselinePath) throw new Error("expected the published baseline artifact path");
			expect(path.basename(baselinePath)).toBe(`${baselineId}.bash.log`);
			expect(await Bun.file(baselinePath).text()).toBe("enabled publisher baseline");

			const blockedArtifactDirectory = path.join(testDir, "missing-bash-failure-parent");
			await Bun.write(blockedArtifactDirectory, "not a directory");
			const blockedSessionFile = `${blockedArtifactDirectory}.jsonl`;
			await Bun.write(
				blockedSessionFile,
				`${JSON.stringify({ type: "session", version: 5, id: "writer-failure-command", timestamp: "0", cwd: testDir })}\n`,
			);
			const manager = await SessionManager.open(
				blockedSessionFile,
				SessionManager.explicitDestination(testDir),
				new FileSessionStorage(),
			);
			try {
				const failingTool = new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated(),
						{ allocateOutputArtifact: undefined, getArtifactManager: undefined },
						manager,
					),
				);

				let caught: unknown;
				try {
					await failingTool.execute("test-writer-failure-command", {
						command: 'i=0; while [ "$i" -lt 2000 ]; do printf x; i=$((i + 1)); done; exit 7',
					});
				} catch (error) {
					caught = error;
				}

				expect(caught).toBeInstanceOf(Error);
				const message = caught instanceof Error ? caught.message : String(caught);
				expect(message).toContain(
					`Bash output artifact writer failed: Unsafe managed directory: ${blockedArtifactDirectory}`,
				);
				expect(message).toContain("Command exited with code 7");
				expect(message).not.toContain("artifact://");
				expect(await Bun.file(blockedArtifactDirectory).text()).toBe("not a directory");
			} finally {
				await manager.close();
			}
		});

		it("propagates writer diagnostics through truncation notices", () => {
			const meta = outputMeta()
				.truncationFromSummary(
					{
						output: "tail",
						truncated: true,
						totalLines: 3,
						totalBytes: 20,
						outputLines: 1,
						outputBytes: 4,
						artifactFailureDiagnostic: "write: disk full",
					},
					{ direction: "tail" },
				)
				.get();

			expect(formatOutputNotice(meta)).toContain("Artifact storage failed: write: disk full");
		});

		it("keeps a raw OutputSink artifact reachable after a short replacement body", async () => {
			const artifactPath = path.join(testDir, "session", "minimized-output.log");
			fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
			const sink = new OutputSink({ artifactPath, artifactId: "raw-sink", spillThreshold: 1024 });
			sink.push("x".repeat(2_048));
			sink.replace("minimized");
			sink.push("\n[raw output: artifact://raw-sink]\n");
			const summary = await sink.dump();
			const artifact = fs.readFileSync(artifactPath, "utf-8");

			expect(summary.truncated).toBe(false);
			expect(summary.artifactId).toBe("raw-sink");
			expect(artifact).toBe(`${"x".repeat(2_048)}\n[raw output: artifact://raw-sink]\n`);
			const meta = outputMeta().truncationFromSummary(summary, { direction: "tail" }).get();
			expect(meta?.truncation?.artifactId).toBe("raw-sink");
			expect(meta?.truncation?.noticeOwner).toBe("body");
			expect(formatOutputNotice(meta)).toBe("");
		});

		it("should handle command errors", async () => {
			await expect(bashTool.execute("test-call-9", { command: "exit 1" })).rejects.toThrow(
				/(Command failed|code 1)/,
			);
		});

		it("should keep the artifact reference when noisy output exits non-zero", async () => {
			let caught: unknown;
			try {
				await bashTool.execute("test-call-9-noisy-exit", {
					command:
						"printf 'HEAD\\n'; i=1; while [ \"$i\" -le 6000 ]; do printf 'middle-%05d\\n' \"$i\"; i=$((i + 1)); done; printf 'TAIL\\n'; exit 7",
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const message = caught instanceof Error ? caught.message : "";
			expect(message).toContain("Command exited with code 7");
			const artifactId = /artifact:\/\/([A-Za-z0-9_-]+)/.exec(message)?.[1];
			expect(artifactId).toBeDefined();
			if (!artifactId) throw new Error("expected noisy-exit artifact id");
			const artifactPath = path.join(getTestArtifactsDir(session), `${artifactId}.bash.log`);
			expect(await Bun.file(artifactPath).exists()).toBe(true);
			const artifact = await Bun.file(artifactPath).text();
			expect(artifact).toContain("HEAD");
			expect(hasInteriorMiddleLine(artifact)).toBe(true);
			expect(artifact).toContain("TAIL");
		});

		it("bounds configured noisy errors while retaining status and artifact evidence", async () => {
			const configuredTool = new BashTool(
				createTestToolSession(
					testDir,
					Settings.isolated({ "tools.bashOutputTailBytes": 8, "tools.bashOutputHeadBytes": 8 }),
				),
			);
			let caught: unknown;
			try {
				await configuredTool.execute("test-call-9-configured-noisy-exit", {
					command:
						"printf 'HEAD\\n'; i=1; while [ \"$i\" -le 6000 ]; do printf 'middle-%05d\\n' \"$i\"; i=$((i + 1)); done; printf 'TAIL\\n'; exit 23",
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const message = caught instanceof Error ? caught.message : "";
			expect(Buffer.byteLength(message, "utf-8")).toBeLessThanOrEqual(4096);
			expect(message).toContain("Command exited with code 23");
			expect(message).toMatch(/Read artifact:\/\/[A-Za-z0-9_-]+/);
		});

		it("keeps the structured timeout cause when command output says aborted", async () => {
			let caught: unknown;
			try {
				await bashTool.execute("test-call-9-timeout-status-precedence", {
					command:
						"i=0; while [ \"$i\" -lt 6000 ]; do printf x; i=$((i + 1)); done; printf '\\nCommand aborted\\n'; sleep 5",
					timeout: 1,
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const message = caught instanceof Error ? caught.message : "";
			expect(Buffer.byteLength(message, "utf-8")).toBeLessThanOrEqual(4096);
			expect(message).toContain("Command aborted");
			expect(message.trimEnd().endsWith("Command timed out after 1 seconds")).toBe(true);
			expect(message).toContain("artifact://");
		});

		it("should keep the artifact reference when noisy output times out", async () => {
			let caught: unknown;
			try {
				await bashTool.execute("test-call-9-noisy-timeout", {
					command:
						"printf 'HEAD\\n'; i=1; while [ \"$i\" -le 6000 ]; do printf 'middle-%05d\\n' \"$i\"; i=$((i + 1)); done; sleep 5",
					timeout: 1,
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			const message = caught instanceof Error ? caught.message : "";
			expect(message).toContain("Command timed out after 1 seconds");
			const artifactId = /artifact:\/\/([A-Za-z0-9_-]+)/.exec(message)?.[1];
			expect(artifactId).toBeDefined();
			if (!artifactId) throw new Error("expected noisy-timeout artifact id");
			const artifactPath = path.join(getTestArtifactsDir(session), `${artifactId}.bash.log`);
			expect(await Bun.file(artifactPath).exists()).toBe(true);
			const artifact = await Bun.file(artifactPath).text();
			expect(artifact).toContain("HEAD");
			expect(hasInteriorMiddleLine(artifact)).toBe(true);
		});

		for (const mode of ["foreground", "folded", "async"] as const) {
			for (const status of ["completed", "failed"] as const) {
				it(`settles a ${status} ${mode} bash job while its final observer is pending`, async () => {
					const deliveries: string[] = [];
					const manager = new AsyncJobManager({
						maxRunningJobs: 1,
						onJobComplete: (_id, text) => {
							deliveries.push(text);
						},
					});
					AsyncJobManager.setInstance(manager);
					const observer = Promise.withResolvers<void>();
					const updates: Array<{ text: string; state?: string; hadCapacity: boolean }> = [];
					try {
						const tool = new BashTool(
							createTestToolSession(
								testDir,
								Settings.isolated({ "async.enabled": true, "bash.autoBackground.enabled": false }),
								{
									registerForegroundFoldParticipant: adapter => {
										if (mode === "folded") foldViaAdapter(adapter);
										return () => {};
									},
								},
							),
						);
						// Silent commands produce only the final update, including in the foreground.
						const execution = tool.execute(
							"pending-observer",
							{ command: status === "completed" ? "true" : "exit 7", async: mode === "async" },
							undefined,
							update => {
								updates.push({
									text: getTextOutput(update),
									state: update.details?.async?.state,
									hadCapacity: manager.hasCapacity(),
								});
								return observer.promise;
							},
						);
						const expected = status === "completed" ? "(no output)" : "Command exited with code 7";
						if (mode === "foreground" && status === "failed") {
							await expect(execution).rejects.toThrow(expected);
						} else {
							const result = await execution;
							if (mode === "foreground") expect(getTextOutput(result)).toContain(expected);
							else expect(result.details?.async?.state).toBe("running");
						}
						const id = manager.getJobsSnapshot().jobs[0]?.id;
						const job = id && manager.getJob(id);
						if (!job) throw new Error("expected a managed bash job");
						const settled = await Promise.race([job.promise.then(() => true), Bun.sleep(2000).then(() => false)]);
						expect(settled).toBe(true);
						expect(job.status).toBe(status);
						expect(manager.hasCapacity()).toBe(true);
						expect(updates).toEqual([
							{
								text: expect.stringContaining(expected),
								state: mode === "foreground" ? undefined : status,
								hadCapacity: false,
							},
						]);
						await manager.drainDeliveries({ timeoutMs: 1000 });
						expect(deliveries).toEqual(mode === "foreground" ? [] : [expect.stringContaining(expected)]);
					} finally {
						// A late rejection must still be handled by the manager's progress wrapper.
						if (updates.length) observer.reject(new Error("observer disconnected"));
						else observer.resolve();
						await manager.dispose();
					}
				});
			}
		}

		for (const winner of ["chord", "timer", "completion", "abort"] as const) {
			for (const exitCode of [0, 7]) {
				it(`delivers exactly once when ${winner} wins the managed bash race (exit ${exitCode})`, async () => {
					const deliveries: string[] = [];
					const manager = new AsyncJobManager({
						onJobComplete: (_id, text) => {
							deliveries.push(text);
						},
					});
					const controller = new AbortController();
					const registered = Promise.withResolvers<FoldAdapter>();
					const timerRequested = Promise.withResolvers<void>();
					const timerResponse = Promise.withResolvers<boolean>();
					const command = Promise.withResolvers<bashExecutor.BashResult>();
					const started = Promise.withResolvers<void>();
					const spy = vi.spyOn(bashExecutor, "executeBash").mockImplementation(() => {
						started.resolve();
						return command.promise;
					});
					try {
						const tool = new BashTool(
							createTestToolSession(
								testDir,
								Settings.isolated({
									"bash.autoBackground.enabled": winner === "timer",
									"bash.autoBackground.thresholdMs": 10,
								}),
								{
									getAsyncJobManager: () => manager,
									registerForegroundFoldParticipant: adapter => {
										registered.resolve(adapter);
										return () => {};
									},
									requestForegroundBashBackground: () => {
										timerRequested.resolve();
										return timerResponse.promise;
									},
								},
							),
						);
						const execution = tool.execute("fold-race", { command: "true" }, controller.signal);
						const adapter = await registered.promise;
						await started.promise;
						// Queue the winning callback immediately before the executor continuation,
						// with no yield for a derived promise or the foreground waiter to resume.
						if (winner === "timer") {
							await timerRequested.promise;
							timerResponse.resolve(false);
						} else if (winner === "chord") queueMicrotask(() => foldViaAdapter(adapter));
						else if (winner === "abort") queueMicrotask(() => controller.abort());
						command.resolve({
							output: "",
							exitCode,
							cancelled: false,
							truncated: false,
							totalBytes: 0,
							totalLines: 0,
							outputBytes: 0,
							outputLines: 0,
						});
						if (winner === "completion" || winner === "abort") queueMicrotask(() => foldViaAdapter(adapter));
						const expected = exitCode ? "Command exited with code 7" : "(no output)";
						const folded = winner === "chord" || winner === "timer";
						if (folded) expect((await execution).details?.async?.state).toBe("running");
						else if (winner === "abort") await expect(execution).rejects.toThrow(/abort/i);
						else if (exitCode) await expect(execution).rejects.toThrow(expected);
						else expect(getTextOutput(await execution)).toContain(expected);
						const job = manager.getJob(adapter.jobId);
						if (!job) throw new Error("expected managed job");
						await job.promise;
						await manager.drainDeliveries({ timeoutMs: 1000 });
						expect(deliveries).toEqual(folded ? [expect.stringContaining(expected)] : []);
					} finally {
						spy.mockRestore();
						await manager.dispose();
					}
				});
			}
		}

		it("should keep short commands inline when auto-background is enabled", async () => {
			const deliveries: string[] = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (_jobId, text) => {
					deliveries.push(text);
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			const autoBackgroundBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bash.autoBackground.enabled": true,
							// Generous threshold so a trivial `echo` always finishes inline; a tight
							// budget (e.g. 50ms) races process-spawn overhead under full-suite load
							// and flakily backgrounds an instant command.
							"bash.autoBackground.thresholdMs": 30_000,
						}),
					),
				),
			);

			const result = await autoBackgroundBashTool.execute("test-call-9-auto-inline", { command: "echo short" });

			expect(getTextOutput(result)).toContain("short");
			expect(result.details?.timeoutSeconds).toBe(300);
			expect(result.details?.async).toBeUndefined();
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			expect(deliveries).toEqual([]);
			await asyncJobManager.dispose();
		});

		it("should auto-background long-running commands when enabled", async () => {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			const autoBackgroundBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bash.autoBackground.enabled": true,
							"bash.autoBackground.thresholdMs": 10,
						}),
					),
				),
			);

			const result = await autoBackgroundBashTool.execute("test-call-9-auto-running", {
				command: "printf 'start\\n'; sleep 0.05; printf 'done\\n'",
			});

			expect(result.details?.async?.state).toBe("running");
			expect(result.details?.async?.type).toBe("bash");
			expect(getTextOutput(result)).toContain("Background job");
			expect(getTextOutput(result)).toContain("start");

			const jobId = result.details?.async?.jobId;
			if (!jobId) {
				throw new Error("expected an auto-backgrounded job id");
			}
			const runningJob = asyncJobManager.getJob(jobId);
			expect(runningJob?.status).toBe("running");
			expect(runningJob?.metadata?.backgrounded).toBe(true);
			await runningJob?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.jobId).toBe(jobId);
			expect(deliveries[0]?.text).toContain("done");
			await asyncJobManager.dispose();
		});

		it("marks zero-wait auto-background jobs in the manager snapshot", async () => {
			const asyncJobManager = new AsyncJobManager({ onJobComplete: async () => {} });
			AsyncJobManager.setInstance(asyncJobManager);
			const tool = new BashTool(
				createTestToolSession(
					testDir,
					Settings.isolated({
						"bash.autoBackground.enabled": true,
						"bash.autoBackground.thresholdMs": 0,
					}),
				),
			);

			const result = await tool.execute("test-call-9-auto-zero-wait", { command: "sleep 0.05" });
			const jobId = result.details?.async?.jobId;
			if (!jobId) throw new Error("expected an immediate auto-background job id");
			expect(asyncJobManager.getJob(jobId)?.metadata?.backgrounded).toBe(true);
			expect(asyncJobManager.getJobsSnapshot().jobs.find(job => job.id === jobId)?.backgrounded).toBe(true);
			await asyncJobManager.getJob(jobId)?.promise;
			await asyncJobManager.dispose();
		});

		it("should bound async and monitor output while preserving full local evidence", async () => {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const monitorLines: string[] = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			const asyncSession = createTestToolSession(
				testDir,
				Settings.isolated({ "async.enabled": true, "bash.autoBackground.enabled": false }),
			);
			const tool = new BashTool(asyncSession);
			const middle = Array.from({ length: 400 }, (_, index) => `middle-${String(index).padStart(5, "0")}`).join(
				"\\n",
			);
			const command = `printf 'HEAD\\n${middle}\\nTAIL\\n'`;

			const asyncStarted = await tool.execute("test-call-async-tail", { command, async: true });
			const asyncJobId = asyncStarted.details?.async?.jobId;
			expect(asyncJobId).toBeDefined();
			expect(asyncJobManager.getJob(asyncJobId!)?.metadata?.backgrounded).toBe(true);
			expect(asyncJobManager.getJobsSnapshot().jobs.find(job => job.id === asyncJobId)?.backgrounded).toBe(true);
			await asyncJobManager.getJob(asyncJobId!)?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });

			const asyncDelivery = deliveries.find(delivery => delivery.jobId === asyncJobId)?.text ?? "";
			const asyncReferenceOffset = asyncDelivery.indexOf("\nRead artifact://");
			expect(asyncReferenceOffset).toBeGreaterThan(0);
			const asyncBody = asyncDelivery.slice(0, asyncReferenceOffset);
			expect(asyncDelivery).not.toContain("HEAD");
			expect(asyncDelivery).toContain("TAIL");
			expect(asyncDelivery).toContain("Read artifact://");
			expect(Buffer.byteLength(asyncBody, "utf-8")).toBeLessThanOrEqual(1024);
			expect(asyncBody.split("\n").some(line => line.startsWith("middle-"))).toBe(true);
			const asyncArtifactIds = Array.from(
				asyncDelivery.matchAll(/artifact:\/\/([A-Za-z0-9_-]+)/g),
				match => match[1],
			).filter((id): id is string => id !== undefined);
			expect(asyncArtifactIds).toHaveLength(1);

			const monitorStarted = await tool.startMonitorJob({ command }, { onRawLine: line => monitorLines.push(line) });
			await asyncJobManager.getJob(monitorStarted.jobId)?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			const monitorDelivery = deliveries.find(delivery => delivery.jobId === monitorStarted.jobId)?.text ?? "";
			const monitorReferenceOffset = monitorDelivery.indexOf("\nRead artifact://");
			expect(monitorReferenceOffset).toBeGreaterThan(0);
			const monitorBody = monitorDelivery.slice(0, monitorReferenceOffset);
			expect(monitorDelivery).not.toContain("HEAD");
			expect(monitorDelivery).toContain("TAIL");
			expect(monitorDelivery).toContain("Read artifact://");
			expect(Buffer.byteLength(monitorBody, "utf-8")).toBeLessThanOrEqual(1024);
			expect(monitorBody.split("\n").some(line => line.startsWith("middle-"))).toBe(true);
			expect(hasInteriorMiddleLine(monitorLines.join("\n"), 50, 350)).toBe(true);
			expect(monitorLines[0]).toBe("HEAD");
			expect(monitorLines.at(-1)).toBe("TAIL");
			const monitorArtifactIds = Array.from(
				monitorDelivery.matchAll(/artifact:\/\/([A-Za-z0-9_-]+)/g),
				match => match[1],
			).filter((id): id is string => id !== undefined);
			expect(monitorArtifactIds).toHaveLength(1);

			for (const artifactId of [asyncArtifactIds[0]!, monitorArtifactIds[0]!]) {
				const artifactPath = path.join(getTestArtifactsDir(asyncSession), `${artifactId}.bash.log`);
				expect(await Bun.file(artifactPath).exists()).toBe(true);
				const artifact = await Bun.file(artifactPath).text();
				expect(artifact).toContain("HEAD");
				expect(hasInteriorMiddleLine(artifact, 50, 350)).toBe(true);
				expect(artifact).toContain("TAIL");
			}
			await asyncJobManager.dispose();
		});

		it("should fold a managed foreground command into a background job when requested", async () => {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const updates: Array<{ text: string; asyncState?: string }> = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			let foldAdapter: FoldAdapter | undefined;
			const autoBackgroundBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bash.autoBackground.enabled": true,
							"bash.autoBackground.thresholdMs": 30_000,
						}),
						{
							registerForegroundFoldParticipant: adapter => {
								foldAdapter = adapter;
								return () => {
									if (foldAdapter === adapter) foldAdapter = undefined;
								};
							},
						},
					),
				),
			);

			const resultPromise = autoBackgroundBashTool.execute(
				"test-call-9-fold-foreground",
				{
					command: "printf 'start\\n'; sleep 0.05; printf 'after-fold\\n'; sleep 0.2; printf 'done\\n'",
				},
				undefined,
				partialResult => {
					updates.push({
						text: getTextOutput(partialResult),
						asyncState: partialResult.details?.async?.state,
					});
				},
			);

			for (let i = 0; i < 50 && !foldAdapter; i++) {
				await Bun.sleep(10);
			}
			expect(foldAdapter).toBeDefined();
			if (foldAdapter) foldViaAdapter(foldAdapter);

			const result = await resultPromise;
			expect(result.details?.async?.state).toBe("running");
			expect(result.details?.async?.type).toBe("bash");
			expect(getTextOutput(result)).toContain("Background job");
			expect(getTextOutput(result)).toContain("start");
			expect(foldAdapter).toBeUndefined();

			const jobId = result.details?.async?.jobId;
			if (!jobId) {
				throw new Error("expected a folded background job id");
			}
			const runningJob = asyncJobManager.getJob(jobId);
			expect(runningJob?.status).toBe("running");
			expect(runningJob?.metadata?.backgrounded).toBe(true);
			expect(asyncJobManager.getJobsSnapshot().jobs.find(job => job.id === jobId)?.backgrounded).toBe(true);
			await runningJob?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			const postFoldProgress = updates.filter(update => update.text.includes("after-fold"));
			expect(postFoldProgress.length).toBeGreaterThan(0);
			expect(postFoldProgress.every(update => update.asyncState !== undefined)).toBe(true);
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.jobId).toBe(jobId);
			expect(deliveries[0]?.text).toContain("done");
			await asyncJobManager.dispose();
		});

		it("should fold a managed foreground command even when auto-background is disabled", async () => {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			let foldAdapter: FoldAdapter | undefined;
			const foregroundBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bash.autoBackground.enabled": false,
						}),
						{
							registerForegroundFoldParticipant: adapter => {
								foldAdapter = adapter;
								return () => {
									if (foldAdapter === adapter) foldAdapter = undefined;
								};
							},
						},
					),
				),
			);

			const resultPromise = foregroundBashTool.execute(
				"test-call-9-fold-foreground-noauto",
				{
					command: "printf 'start\\n'; sleep 0.05; printf 'after-fold\\n'; sleep 0.2; printf 'done\\n'",
				},
				undefined,
			);

			for (let i = 0; i < 50 && !foldAdapter; i++) {
				await Bun.sleep(10);
			}
			expect(foldAdapter).toBeDefined();
			if (foldAdapter) foldViaAdapter(foldAdapter);

			const result = await resultPromise;
			expect(result.details?.async?.state).toBe("running");
			expect(getTextOutput(result)).toContain("Background job");

			const jobId = result.details?.async?.jobId;
			if (!jobId) {
				throw new Error("expected a folded background job id");
			}
			const runningJob = asyncJobManager.getJob(jobId);
			await runningJob?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.jobId).toBe(jobId);
			expect(deliveries[0]?.text).toContain("done");
			await asyncJobManager.dispose();
		});

		it("should background instead of timing out when auto-background wait exceeds the effective timeout", async () => {
			const deliveries: Array<{ jobId: string; text: string }> = [];
			const asyncJobManager = new AsyncJobManager({
				onJobComplete: async (jobId, text) => {
					deliveries.push({ jobId, text });
				},
			});
			AsyncJobManager.setInstance(asyncJobManager);
			const autoBackgroundBashTool = wrapToolWithMetaNotice(
				new BashTool(
					createTestToolSession(
						testDir,
						Settings.isolated({
							"bash.autoBackground.enabled": true,
							"bash.autoBackground.thresholdMs": 60_000,
						}),
					),
				),
			);

			const result = await autoBackgroundBashTool.execute("test-call-9-auto-timeout-background", {
				command: "printf 'start\\n'; sleep 1.2; printf 'done\\n'",
				timeout: 1,
			});

			expect(result.details?.timeoutSeconds).toBe(1);
			expect(result.details?.async?.state).toBe("running");
			expect(getTextOutput(result)).toContain("Background job");
			const jobId = result.details?.async?.jobId;
			if (!jobId) {
				throw new Error("expected an auto-backgrounded job id");
			}
			const runningJob = asyncJobManager.getJob(jobId);
			expect(runningJob?.status).toBe("running");
			expect(runningJob?.metadata?.backgrounded).toBe(true);
			expect(asyncJobManager.getJobsSnapshot().jobs.find(job => job.id === jobId)?.backgrounded).toBe(true);
			await runningJob?.promise;
			await asyncJobManager.drainDeliveries({ timeoutMs: 1 });
			expect(deliveries).toHaveLength(1);
			expect(deliveries[0]?.jobId).toBe(jobId);
			expect(deliveries[0]?.text).toContain("Command timed out after 1 seconds");
			await asyncJobManager.dispose();
		});

		it("should surface clamped timeout in results", async () => {
			const result = await bashTool.execute("test-call-timeout-clamp", { command: "echo ok", timeout: 7200 });

			const output = getTextOutput(result);
			expect(output).toContain("ok");
			expect(output).toContain("Timeout clamped to 3600s (requested 7200s; allowed range 1-3600s).");
			expect(result.details?.timeoutSeconds).toBe(3600);
			expect(result.details?.requestedTimeoutSeconds).toBe(7200);
		});

		it("should respect timeout", async () => {
			await expect(bashTool.execute("test-call-10", { command: "sleep 5", timeout: 1 })).rejects.toThrow(
				/timed out/i,
			);
		});

		it("should preserve bounded terminal evidence when a managed foreground command is aborted", async () => {
			const manager = new AsyncJobManager({ onJobComplete: async () => {} });
			AsyncJobManager.setInstance(manager);
			try {
				const controller = new AbortController();
				const appendOutput = manager.appendOutput.bind(manager);
				let output = "";
				// Observe unthrottled process output, not the lossy UI preview or worker startup time.
				vi.spyOn(manager, "appendOutput").mockImplementation((jobId, chunk) => {
					appendOutput(jobId, chunk);
					output += chunk;
					if (output.includes("\nREADY\n")) controller.abort("test abort");
				});
				const promise = bashTool.execute(
					"test-call-10-abort",
					{
						command:
							"i=0; while [ \"$i\" -lt 2000 ]; do printf x; i=$((i + 1)); done; printf '\\nREADY\\n'; sleep 60",
						timeout: 30,
					},
					controller.signal,
				);

				let caught: unknown;
				try {
					await promise;
				} catch (error) {
					caught = error;
				}
				expect(caught).toBeInstanceOf(Error);
				const message = caught instanceof Error ? caught.message : "";
				expect(message).toContain("Command aborted");
				expect(message).toContain("artifact://");
				expect(Buffer.byteLength(message, "utf-8")).toBeLessThanOrEqual(4096);
				const result = await bashTool.execute("test-call-10-after-abort", { command: "echo ok" });
				expect(getTextOutput(result)).toContain("ok");
			} finally {
				await manager.dispose();
				AsyncJobManager.setInstance(undefined);
			}
		}, 15_000);

		it("should throw an actionable error when cwd does not exist", async () => {
			const nonexistentCwd = "/this/directory/definitely/does/not/exist/12345";

			const bashToolWithBadCwd = new BashTool({ ...session, cwd: nonexistentCwd });

			await expect(bashToolWithBadCwd.execute("test-call-11", { command: "echo test" })).rejects.toThrow(
				/Working directory does not exist: .*Pass an existing directory as `cwd`.*the command was not run/,
			);
		});

		it("runs a leading `cd` with a redirect verbatim instead of lifting it into cwd", async () => {
			const result = await bashTool.execute("test-call-cd-redirect", {
				command: "cd /this/directory/definitely/does/not/exist/12345 2>/dev/null && echo moved || echo stayed",
			});
			expect(getTextOutput(result)).toContain("stayed");
		});

		it("lifts a quoted single-word leading `cd` into cwd", async () => {
			const spaced = path.join(testDir, "dir with space");
			fs.mkdirSync(spaced);
			const result = await bashTool.execute("test-call-cd-quoted", { command: `cd "${spaced}" && pwd` });
			expect(getTextOutput(result).trim()).toBe(spaced);
		});

		it("should not pull cwd from a later-line `&&` when the command is multiline", async () => {
			// Regression for #?: the `^cd ... && ...` extractor used `\s` and `[^&\\]`,
			// which let the lazy match cross newlines and capture the whole script as the
			// "cwd" when any later line contained `&&`. The model intended `cd` to run as
			// part of a multiline script, not to relocate the entire command.
			const command = [
				"cd /this/directory/definitely/does/not/exist/12345",
				"echo first-line",
				"echo second && echo third",
			].join("\n");
			const result = await bashTool.execute("test-call-multiline-cd", { command });
			const output = getTextOutput(result);
			expect(output).toContain("first-line");
			expect(output).toContain("second");
			expect(output).toContain("third");
		});

		it("should expose background-job tools when bash auto-background is enabled", () => {
			const autoBackgroundSession = createTestToolSession(
				testDir,
				Settings.isolated({ "bash.autoBackground.enabled": true }),
			);

			expect(JobTool.createIf(autoBackgroundSession)).not.toBeNull();
		});
	});

	describe("JobTool", () => {
		it("should wait for jobs and acknowledge deliveries to prevent race conditions", async () => {
			const manager = new AsyncJobManager({
				onJobComplete: async () => {},
			});
			const session = createTestToolSession(testDir, Settings.isolated({ "bash.autoBackground.enabled": true }), {});
			AsyncJobManager.setInstance(manager);
			const jobTool = JobTool.createIf(session)!;

			const jobId = manager.register("bash", "test job", async () => "success");

			// Job is running, call poll
			const resultPromise = jobTool.execute("test-call-poll-1", { poll: [jobId] });

			// Ensure poll finished
			const result = await resultPromise;
			expect(getTextOutput(result)).toContain("Completed");

			// Wait for deliveries to be processed
			await manager.drainDeliveries({ timeoutMs: 100 });

			// If it correctly acknowledged, the delivery is suppressed.
			expect(manager.hasPendingDeliveries()).toBe(false);
		});

		it("should show retained output for a running job without waiting", async () => {
			const manager = new AsyncJobManager({
				onJobComplete: async () => {},
			});
			const session = createTestToolSession(testDir, Settings.isolated({ "bash.autoBackground.enabled": true }), {});
			AsyncJobManager.setInstance(manager);
			const jobTool = JobTool.createIf(session)!;

			const jobId = manager.register("bash", "long job", async ({ signal }) => {
				await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
				return "done";
			});
			manager.appendOutput(jobId, "line one\n");
			manager.appendOutput(jobId, "line two\n");

			const result = await jobTool.execute("test-call-tail-1", { tail: [jobId] });
			const output = getTextOutput(result);

			expect(output).toContain("Still Running");
			expect(output).toContain("Retained Output");
			expect(output).toContain("line one");
			expect(output).toContain("line two");
			expect(result.details?.output?.[0]).toMatchObject({
				id: jobId,
				text: "line one\nline two\n",
				truncated: false,
			});

			manager.cancel(jobId);
			await manager.dispose({ timeoutMs: 100 });
		});

		it("should scope retained output tails to the calling owner", async () => {
			const manager = new AsyncJobManager({
				onJobComplete: async () => {},
			});
			const ownerSession = createTestToolSession(
				testDir,
				Settings.isolated({ "bash.autoBackground.enabled": true }),
				{
					getAgentId: () => "0-Owner",
				},
			);
			const otherSession = createTestToolSession(
				testDir,
				Settings.isolated({ "bash.autoBackground.enabled": true }),
				{
					getAgentId: () => "0-Other",
				},
			);
			AsyncJobManager.setInstance(manager);
			const ownerTool = JobTool.createIf(ownerSession)!;
			const otherTool = JobTool.createIf(otherSession)!;

			const jobId = manager.register(
				"bash",
				"private job",
				async ({ signal }) => {
					await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
					return "done";
				},
				{ ownerId: "0-Owner" },
			);
			manager.appendOutput(jobId, "owner-only\n");

			const ownerResult = await ownerTool.execute("test-call-tail-owner", { tail: [jobId] });
			const otherResult = await otherTool.execute("test-call-tail-other", { tail: [jobId] });

			expect(ownerResult.details?.output?.[0]?.text).toBe("owner-only\n");
			expect(otherResult.details?.output).toBeUndefined();
			expect(getTextOutput(otherResult)).not.toContain("owner-only");

			manager.cancel(jobId);
			await manager.dispose({ timeoutMs: 100 });
		});
	});

	describe("search tool", () => {
		it("should include filename when searching a single file", async () => {
			const testFile = path.join(testDir, "example.txt");
			fs.writeFileSync(testFile, "first line\nmatch line\nlast line");

			const result = await searchTool.execute("test-call-11", {
				pattern: "match",
				paths: [testFile],
			});

			const output = getTextOutput(result);
			expect(output).not.toContain("# example.txt");
			// PI_EDIT_VARIANT=replace in beforeEach sets output mode; expect line-number format
			expect(output).toMatch(/\*2\|match line/);
		});

		it("should accept wildcard patterns in paths", async () => {
			fs.writeFileSync(path.join(testDir, "schema-review-alpha.test.ts"), "review target\n");
			fs.writeFileSync(path.join(testDir, "schema-review-beta.test.ts"), "review target\n");
			fs.writeFileSync(path.join(testDir, "schema-other.test.ts"), "review target\n");

			const result = await searchTool.execute("test-call-11-path-glob", {
				pattern: "review target",
				paths: [`${testDir}/schema-review-*.test.ts`],
			});

			const output = getTextOutput(result);
			expect(output).toContain("# schema-review-alpha.test.ts");
			expect(output).toContain("# schema-review-beta.test.ts");
			expect(output).not.toContain("schema-other.test.ts");
			expect(result.details?.fileCount).toBe(2);
		});
		it("should accept nested wildcard filters in paths", async () => {
			const packageDir = path.join(testDir, "node_modules", ".bun");
			const aiDir = path.join(packageDir, "ai@6.0.119+build123", "node_modules", "ai");
			const nestedDir = path.join(aiDir, "nested");
			fs.mkdirSync(nestedDir, { recursive: true });
			fs.writeFileSync(path.join(aiDir, "root.ts"), "providerOptions\n");
			fs.writeFileSync(path.join(nestedDir, "child.d.ts"), "providerOptions\n");
			fs.writeFileSync(path.join(aiDir, "ignore.js"), "providerOptions\n");
			fs.writeFileSync(path.join(testDir, "outside.ts"), "providerOptions\n");

			const result = await searchTool.execute("test-call-11-path-and-glob", {
				pattern: "providerOptions",
				paths: [`${packageDir}/ai@6.0.119+*/node_modules/ai/**/*.{d.ts,ts}`],
				gitignore: false,
			});

			const output = getTextOutput(result);
			expect(output).toContain("## root.ts");
			expect(output).toContain("## child.d.ts");
			expect(output).not.toContain("ignore.js");
			expect(output).not.toContain("outside.ts");
			expect(result.details?.fileCount).toBe(2);
		});

		it("should include configured context lines", async () => {
			const testFile = path.join(testDir, "context.txt");
			const content = ["before", "match one", "after", "middle", "match two", "after two"].join("\n");
			fs.writeFileSync(testFile, content);

			const contextSettings = Settings.isolated({ "search.contextBefore": 1, "search.contextAfter": 1 });
			const contextSearchTool = wrapToolWithMetaNotice(
				new SearchTool(createTestToolSession(testDir, contextSettings)),
			);
			const result = await contextSearchTool.execute("test-call-12", {
				pattern: "match",
				paths: [testFile],
			});

			const output = getTextOutput(result);
			expect(output).not.toContain("# context.txt");
			expect(output).toMatch(/ 1\|before/);
			expect(output).toMatch(/\*2\|match one/);
			expect(output).toMatch(/ 3\|after/);
			expect(output).toMatch(/\*5\|match two/);
		});

		it("inserts a gap separator between non-contiguous match blocks", async () => {
			const testFile = path.join(testDir, "gaps.txt");
			const lines = Array.from({ length: 10 }, (_, idx) => (idx === 0 || idx === 5 ? "match" : `filler ${idx}`));
			fs.writeFileSync(testFile, lines.join("\n"));

			const noContextSettings = Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 });
			const noContextSearchTool = wrapToolWithMetaNotice(
				new SearchTool(createTestToolSession(testDir, noContextSettings)),
			);
			const result = await noContextSearchTool.execute("test-call-12-gap", {
				pattern: "match",
				paths: [testFile],
			});

			const output = getTextOutput(result);
			expect(output).toMatch(/\*1\|match\n\.\.\.\n\*6\|match/);
		});

		it("should paginate files via the skip parameter", async () => {
			const skipDir = path.join(testDir, "skip-dir");
			fs.mkdirSync(skipDir, { recursive: true });
			for (let i = 1; i <= 4; i++) {
				fs.writeFileSync(path.join(skipDir, `file-${i}.txt`), `needle ${i}`);
			}

			const first = await searchTool.execute("test-call-12-skip-first", {
				pattern: "needle",
				paths: [skipDir],
			});
			expect(first.details?.fileCount).toBe(4);

			const second = await searchTool.execute("test-call-12-skip-page", {
				pattern: "needle",
				paths: [skipDir],
				skip: 2,
			});
			const secondOutput = getTextOutput(second);
			expect(second.details?.fileCount).toBe(2);
			expect(secondOutput).not.toContain("# file-1.txt");
			expect(secondOutput).not.toContain("# file-2.txt");
			expect(secondOutput).toContain("# file-3.txt");
			expect(secondOutput).toContain("# file-4.txt");
		});

		it("should group multi-file matches", async () => {
			for (let i = 1; i <= 3; i++) {
				fs.writeFileSync(path.join(testDir, `file-${i}.txt`), `needle in file ${i}\nextra needle ${i}`);
			}
			fs.writeFileSync(path.join(testDir, "dominant.txt"), "needle a\nneedle b\nneedle c\nneedle d");

			const result = await searchTool.execute("test-call-13-round-robin", {
				pattern: "needle",
				paths: [testDir],
			});

			const output = getTextOutput(result);
			expect(output).toContain("# file-1.txt");
			expect(output).toContain("# file-2.txt");
			expect(output).toContain("# file-3.txt");
			expect(output).toContain("# dominant.txt");
			expect(output).not.toContain("# .");
			expect(output).not.toContain("Result limit reached");
			expect(result.details?.fileCount).toBe(4);
			expect(result.details?.matchCount).toBe(10);
		});

		it("should not repeat file headings for multiple matches per file", async () => {
			fs.writeFileSync(path.join(testDir, "alpha.txt"), "needle a1\nneedle a2\nneedle a3");
			fs.writeFileSync(path.join(testDir, "beta.txt"), "needle b1\nneedle b2\nneedle b3");

			const result = await searchTool.execute("test-call-14-grouped-headings", {
				pattern: "needle",
				paths: [testDir],
			});

			const output = getTextOutput(result);
			const alphaHeadings = output.match(/# alpha\.txt/g)?.length ?? 0;
			const betaHeadings = output.match(/# beta\.txt/g)?.length ?? 0;
			expect(alphaHeadings).toBe(1);
			expect(betaHeadings).toBe(1);
			expect(result.details?.fileMatches).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: "alpha.txt", count: 3 }),
					expect.objectContaining({ path: "beta.txt", count: 3 }),
				]),
			);
		});

		it("should group files under directory headings", async () => {
			const nestedDir = path.join(testDir, "packages", "ai");
			fs.mkdirSync(nestedDir, { recursive: true });
			fs.writeFileSync(path.join(nestedDir, "CHANGELOG.md"), "Claude Opus\n");
			fs.writeFileSync(path.join(nestedDir, "models.json"), '{ "name": "Claude Opus" }\n');

			const result = await searchTool.execute("test-call-15-directory-headings", {
				pattern: "Claude Opus",
				paths: [testDir],
			});

			const output = getTextOutput(result);
			expect(output).toContain("# packages/ai");
			expect(output).toContain("## CHANGELOG.md");
			expect(output).toContain("## models.json");
			expect(result.details?.fileCount).toBeGreaterThanOrEqual(2);
		});

		it("should respect .gitignore by default", async () => {
			const scenarioDir = path.join(testDir, "grep-gitignore-default");
			fs.mkdirSync(path.join(scenarioDir, ".git"), { recursive: true });
			fs.writeFileSync(path.join(scenarioDir, ".gitignore"), "ignored.txt\n");
			fs.writeFileSync(path.join(scenarioDir, "ignored.txt"), "needle ignored\n");
			fs.writeFileSync(path.join(scenarioDir, "kept.txt"), "needle kept\n");

			const result = await searchTool.execute("test-call-15-gitignore-default", {
				pattern: "needle",
				paths: [scenarioDir],
			});

			const output = getTextOutput(result);
			expect(output).toContain("kept.txt");
			expect(output).not.toContain("ignored.txt");
			expect(result.details?.fileCount).toBe(1);
			expect(result.details?.matchCount).toBe(1);
		});

		it("should include ignored files when gitignore is false", async () => {
			const scenarioDir = path.join(testDir, "grep-gitignore-off");
			fs.mkdirSync(path.join(scenarioDir, ".git"), { recursive: true });
			fs.writeFileSync(path.join(scenarioDir, ".gitignore"), "ignored.txt\n");
			fs.writeFileSync(path.join(scenarioDir, "ignored.txt"), "needle ignored\n");

			const result = await searchTool.execute("test-call-16-gitignore-off", {
				pattern: "needle",
				paths: [scenarioDir],
				gitignore: false,
			});

			const output = getTextOutput(result);
			expect(output).toContain("ignored.txt");
			expect(result.details?.fileCount).toBe(1);
			expect(result.details?.matchCount).toBe(1);
		});

		it("should ignore FIFOs when searching a directory with gitignore disabled", async () => {
			const scenarioDir = path.join(testDir, "grep-fifo-dir");
			fs.mkdirSync(scenarioDir, { recursive: true });
			fs.writeFileSync(path.join(scenarioDir, "match.txt"), "needle kept\n");
			const fifoPath = path.join(scenarioDir, "blocked.fifo");

			if (!createFifoOrSkip(fifoPath)) {
				return;
			}

			const result = await searchTool.execute("test-call-16-fifo-dir", {
				pattern: "needle",
				paths: [scenarioDir],
				gitignore: false,
			});

			const output = getTextOutput(result);
			expect(output).toContain("match.txt");
			expect(output).toContain("needle kept");
			expect(output).not.toContain("blocked.fifo");
			expect(output).not.toContain("## blocked.fifo");
			expect(result.details?.fileCount).toBe(1);
			expect(result.details?.matchCount).toBe(1);
		});
		it("should cap distinct files and surface pagination", async () => {
			const limitDir = path.join(testDir, "file-limit-dir");
			fs.mkdirSync(limitDir, { recursive: true });
			const totalFiles = DEFAULT_FILE_LIMIT + 4;
			for (let i = 1; i <= totalFiles; i++) {
				fs.writeFileSync(path.join(limitDir, `f-${String(i).padStart(2, "0")}.txt`), `needle ${i}`);
			}

			const result = await searchTool.execute("test-call-14-file-limit", {
				pattern: "needle",
				paths: [limitDir],
			});

			const output = getTextOutput(result);
			expect(result.details?.fileCount).toBe(DEFAULT_FILE_LIMIT);
			expect(result.details?.matchCount).toBe(DEFAULT_FILE_LIMIT);
			expect(result.details?.fileLimitReached).toBe(DEFAULT_FILE_LIMIT);
			expect(output).toContain(`Showing files 1-${DEFAULT_FILE_LIMIT} of ${totalFiles}`);
			expect(output).toContain(`Use skip=${DEFAULT_FILE_LIMIT}`);
		});

		it("should cap matches per file in multi-file scopes", async () => {
			const concDir = path.join(testDir, "concentration-dir");
			fs.mkdirSync(concDir, { recursive: true });
			const hotMatches = MULTI_FILE_PER_FILE_MATCHES + 30;
			fs.writeFileSync(
				path.join(concDir, "hot.txt"),
				Array.from({ length: hotMatches }, (_, i) => `needle ${i + 1}`).join("\n"),
			);
			fs.writeFileSync(path.join(concDir, "cool.txt"), "needle cool");

			const result = await searchTool.execute("test-call-14-per-file-cap", {
				pattern: "needle",
				paths: [concDir],
			});

			const hotCount = result.details?.fileMatches?.find(entry => entry.path.endsWith("hot.txt"))?.count ?? 0;
			expect(hotCount).toBe(MULTI_FILE_PER_FILE_MATCHES);
			expect(result.details?.perFileLimitReached).toBe(MULTI_FILE_PER_FILE_MATCHES);
		});

		it("should let a single-file scope exceed the multi-file per-file cap", async () => {
			const single = path.join(testDir, "single-file.txt");
			const count = MULTI_FILE_PER_FILE_MATCHES + 30;
			fs.writeFileSync(single, Array.from({ length: count }, (_, i) => `needle ${i + 1}`).join("\n"));

			const result = await searchTool.execute("test-call-14-single-file-cap", {
				pattern: "needle",
				paths: [single],
			});

			expect(result.details?.matchCount).toBe(count);
			expect(result.details?.fileLimitReached).toBeUndefined();
			expect(result.details?.perFileLimitReached).toBeUndefined();
		});
	});

	describe("find tool", () => {
		it("should return a single file when given a file path", async () => {
			const testFile = path.join(testDir, "single.txt");
			fs.writeFileSync(testFile, "single");

			const result = await findTool.execute("test-call-13a", {
				paths: [testFile],
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);

			expect(outputLines).toEqual(["single.txt"]);
		});

		it("should include hidden files that are not gitignored", async () => {
			const hiddenDir = path.join(testDir, ".secret");
			fs.mkdirSync(hiddenDir);
			fs.writeFileSync(path.join(hiddenDir, "hidden.txt"), "hidden");
			fs.writeFileSync(path.join(testDir, "visible.txt"), "visible");

			const result = await findTool.execute("test-call-13", {
				paths: [`${testDir}/**/*.txt`],
				hidden: true,
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);

			expect(outputLines).toContain("visible.txt");
			expect(outputLines).toContain(".secret/hidden.txt");
		});

		it("should respect .gitignore", async () => {
			fs.mkdirSync(path.join(testDir, ".git"));
			fs.writeFileSync(path.join(testDir, ".gitignore"), "ignored.txt\n");
			fs.writeFileSync(path.join(testDir, "ignored.txt"), "ignored");
			fs.writeFileSync(path.join(testDir, "kept.txt"), "kept");

			const result = await findTool.execute("test-call-14", {
				paths: [`${testDir}/**/*.txt`],
			});

			const output = getTextOutput(result);
			expect(output).toContain("kept.txt");
			expect(output).not.toContain("ignored.txt");
		});

		it("should sort exact recursive filename matches by mtime", async () => {
			const olderDir = path.join(testDir, "a");
			const newerDir = path.join(testDir, "z");
			fs.mkdirSync(olderDir, { recursive: true });
			fs.mkdirSync(newerDir, { recursive: true });

			const olderFile = path.join(olderDir, "auth-actions.spec.ts");
			const newerFile = path.join(newerDir, "auth-actions.spec.ts");
			fs.writeFileSync(olderFile, "old\n");
			fs.writeFileSync(newerFile, "new\n");

			const olderTime = new Date(Date.now() - 60_000);
			const newerTime = new Date();
			fs.utimesSync(olderFile, olderTime, olderTime);
			fs.utimesSync(newerFile, newerTime, newerTime);

			const result = await findTool.execute("test-call-14b", {
				paths: [`${testDir}/**/auth-actions.spec.ts`],
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);

			expect(outputLines).toEqual(["z/auth-actions.spec.ts", "a/auth-actions.spec.ts"]);
		});

		it("should bound progress and break equal-mtime ties by path", async () => {
			const fixedTime = new Date(Date.now() - 30_000);
			for (const name of ["z.txt", "a.txt", "m.txt"]) {
				const filePath = path.join(testDir, name);
				fs.writeFileSync(filePath, name);
				fs.utimesSync(filePath, fixedTime, fixedTime);
			}
			const updates: string[][] = [];
			const result = await findTool.execute(
				"test-call-14f",
				{
					paths: [`${testDir}/**/*.txt`],
					limit: 2,
				},
				undefined,
				update => {
					if (update.details?.files) updates.push(update.details.files);
				},
			);
			const updatesAtCompletion = updates.length;
			await Bun.sleep(25);

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);
			expect(outputLines.slice(0, 2)).toEqual(["a.txt", "m.txt"]);
			expect(outputLines).not.toContain("z.txt");
			expect(updates.length).toBeGreaterThan(0);
			expect(updates.every(files => files.length <= 2)).toBe(true);
			expect(updates).toHaveLength(updatesAtCompletion);
		});

		it("should render nested glob results relative to the session cwd", async () => {
			const nestedDir = path.join(testDir, "apps", "daemon", "src", "telemetry");
			fs.mkdirSync(nestedDir, { recursive: true });
			fs.writeFileSync(path.join(nestedDir, "daemon-telemetry.ts"), "telemetry\n");

			const result = await findTool.execute("test-call-14c", {
				paths: ["apps/daemon/src/**/daemon-telemetry.ts"],
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean);

			expect(outputLines).toEqual(["apps/daemon/src/telemetry/daemon-telemetry.ts"]);
		});

		it("should not double-prefix multi-pattern results under a shared base", async () => {
			const daemonDir = path.join(testDir, "apps", "daemon", "src");
			const clientDir = path.join(testDir, "apps", "client", "src");
			fs.mkdirSync(daemonDir, { recursive: true });
			fs.mkdirSync(clientDir, { recursive: true });
			fs.writeFileSync(path.join(daemonDir, "daemon.ts"), "daemon\n");
			fs.writeFileSync(path.join(clientDir, "client.ts"), "client\n");

			const result = await findTool.execute("test-call-14e", {
				paths: ["apps/daemon/src/**/*.ts", "apps/client/src/**/*.ts"],
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean)
				.sort();

			expect(outputLines).toEqual(["apps/client/src/client.ts", "apps/daemon/src/daemon.ts"]);
		});

		it("should not disable gitignore after an ignored broad hidden-file search finds no matches", async () => {
			fs.mkdirSync(path.join(testDir, ".git"));
			fs.writeFileSync(path.join(testDir, ".gitignore"), ".env*\nignored-generated/\n");
			fs.writeFileSync(path.join(testDir, ".env.local"), "SECRET=value\n");
			fs.mkdirSync(path.join(testDir, "ignored-generated"));
			fs.writeFileSync(path.join(testDir, "ignored-generated", ".env.generated"), "SECRET=value\n");

			const startedAt = performance.now();
			const result = await findTool.execute("test-call-14d", {
				paths: ["**/.env*"],
			});
			const elapsedMs = performance.now() - startedAt;

			const output = getTextOutput(result);
			expect(output).toContain("No files found matching pattern");
			expect(output).not.toContain(".env.local");
			expect(output).not.toContain(".env.generated");
			expect(elapsedMs).toBeLessThan(1000);
		});
	});
});

describe("edit tool CRLF handling", () => {
	let testDir: string;
	let editTool: EditTool;
	let originalEditVariant: string | undefined;

	beforeEach(() => {
		// Force replace mode for edit tool tests using old_text/new_text
		originalEditVariant = Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_EDIT_VARIANT = "replace";

		testDir = path.join(os.tmpdir(), `coding-agent-crlf-test-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		editTool = new EditTool(createTestToolSession(testDir));
	});

	afterEach(async () => {
		await closeTestToolSessions();
		fs.rmSync(testDir, { recursive: true, force: true });

		// Restore original edit variant
		if (originalEditVariant === undefined) {
			delete Bun.env.PI_EDIT_VARIANT;
		} else {
			Bun.env.PI_EDIT_VARIANT = originalEditVariant;
		}
	});

	it("should match LF old_text against CRLF file content", async () => {
		const testFile = path.join(testDir, "crlf-test.txt");

		fs.writeFileSync(testFile, "line one\r\nline two\r\nline three\r\n");

		const result = await editTool.execute("test-crlf-1", {
			path: testFile,
			edits: [{ old_text: "line two\n", new_text: "replaced line\n" }],
		});

		expect(getTextOutput(result)).toContain("Successfully replaced");
	});

	it("should preserve CRLF line endings after edit", async () => {
		const testFile = path.join(testDir, "crlf-preserve.txt");
		fs.writeFileSync(testFile, "first\r\nsecond\r\nthird\r\n");

		await editTool.execute("test-crlf-2", {
			path: testFile,
			edits: [{ old_text: "second\n", new_text: "REPLACED\n" }],
		});

		const content = await Bun.file(testFile).text();
		expect(content).toBe("first\r\nREPLACED\r\nthird\r\n");
	});

	it("should preserve LF line endings for LF files", async () => {
		const testFile = path.join(testDir, "lf-preserve.txt");
		fs.writeFileSync(testFile, "first\nsecond\nthird\n");

		await editTool.execute("test-lf-1", {
			path: testFile,
			edits: [{ old_text: "second\n", new_text: "REPLACED\n" }],
		});

		const content = await Bun.file(testFile).text();
		expect(content).toBe("first\nREPLACED\nthird\n");
	});

	it("should detect duplicates across CRLF/LF variants", async () => {
		const testFile = path.join(testDir, "mixed-endings.txt");

		fs.writeFileSync(testFile, "hello\r\nworld\r\n---\r\nhello\nworld\n");

		await expect(
			editTool.execute("test-crlf-dup", {
				path: testFile,
				edits: [{ old_text: "hello\nworld\n", new_text: "replaced\n" }],
			}),
		).rejects.toThrow(/Found 2 occurrences/);
	});

	it("should preserve UTF-8 BOM and CRLF line endings after edit", async () => {
		const testFile = path.join(testDir, "bom-test.txt");
		fs.writeFileSync(testFile, "\uFEFFfirst\r\nsecond\r\nthird\r\n");

		await editTool.execute("test-bom", {
			path: testFile,
			edits: [{ old_text: "second\n", new_text: "REPLACED\n" }],
		});

		const content = fs.readFileSync(testFile, "utf8");
		expect(content).toBe("\uFEFFfirst\r\nREPLACED\r\nthird\r\n");
		expect([...fs.readFileSync(testFile).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
	});
});
