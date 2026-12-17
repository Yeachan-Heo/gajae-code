import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Settings } from "../../src/config/settings";
import { applyWorkspaceEdit } from "../../src/lsp/edits";
import { readLocationContext, resolveSymbolColumn } from "../../src/lsp/utils";
import type { ToolSession } from "../../src/tools";
import { ReadTool } from "../../src/tools/read";

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async (toolType: string) => ({
			id: `special-${toolType}`,
			path: path.join(cwd, `special-${toolType}.log`),
		}),
		settings: Settings.isolated({ "read.summarize.enabled": false }),
	} as unknown as ToolSession;
}

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "read-special-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("read tool special files", () => {
	test.skipIf(process.platform === "win32")("refuses a FIFO instead of blocking on it", async () => {
		const fifo = path.join(tempDir, "pipe");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const tool = new ReadTool(createSession(tempDir));
		const reading = tool.execute("read-fifo", { path: fifo }).then(
			() => "READ" as const,
			(error: unknown) => error,
		);
		const outcome = await Promise.race([reading, Bun.sleep(1_500).then(() => "HUNG" as const)]);
		if (outcome === "HUNG") {
			// Release the blocked reader so the test process can exit.
			try {
				fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
			} catch {}
			await reading;
		}
		expect(outcome).toBeInstanceOf(Error);
		expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
	});
});

/** Settle `work` within 1.5 s, or release the FIFO's blocked reader and report a hang. */
async function settleOrHang(fifo: string, work: Promise<unknown>): Promise<unknown> {
	const settled = work.then(
		() => "READ" as const,
		(error: unknown) => error,
	);
	const outcome = await Promise.race([settled, Bun.sleep(1_500).then(() => "HUNG" as const)]);
	if (outcome === "HUNG") {
		try {
			fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		} catch {}
		await settled;
	}
	return outcome;
}

describe.skipIf(process.platform === "win32")("special files on other read routes", () => {
	for (const extension of ["sqlite", "sqlite3", "db", "db3"]) {
		for (const suffixMatch of [false, true]) {
			for (const selector of ["", ":users", "?q=SELECT+1"]) {
				test(`refuses a SQLite FIFO via .${extension}${selector} (suffix match: ${suffixMatch})`, async () => {
					const directory = suffixMatch ? path.join(tempDir, "nested") : tempDir;
					fs.mkdirSync(directory, { recursive: true });
					const name = `pipe.${extension}`;
					const fifo = path.join(directory, suffixMatch ? "pipe" : name);
					expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
					if (suffixMatch) fs.symlinkSync(fifo, path.join(directory, name));
					const tool = new ReadTool(createSession(tempDir));
					const outcome = await settleOrHang(
						fifo,
						tool.execute("read-sqlite-fifo", { path: `${name}${selector}` }),
					);
					expect(outcome).toBeInstanceOf(Error);
					expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
				});
			}
		}
	}

	for (const extension of ["tar", "tar.gz", "tgz", "zip"]) {
		for (const selector of ["", ":member.txt:1-2"]) {
			test(`refuses an archive FIFO via .${extension}${selector}`, async () => {
				const fifo = path.join(tempDir, `pipe.${extension}`);
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				const tool = new ReadTool(createSession(tempDir));
				const outcome = await settleOrHang(fifo, tool.execute("read-archive-fifo", { path: `${fifo}${selector}` }));
				expect(outcome).toBeInstanceOf(Error);
				expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
			});
		}
	}

	test("the :conflicts selector refuses a FIFO instead of blocking", async () => {
		const fifo = path.join(tempDir, "pipe.ts");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const tool = new ReadTool(createSession(tempDir));
		const outcome = await settleOrHang(fifo, tool.execute("read-fifo-conflicts", { path: `${fifo}:conflicts` }));
		expect(outcome).toBeInstanceOf(Error);
		expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
	});

	test("LSP symbol-column and location-context reads refuse a FIFO instead of blocking", async () => {
		const fifo = path.join(tempDir, "pipe.ts");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		for (const work of [() => resolveSymbolColumn(fifo, 1, "foo"), () => readLocationContext(fifo, 1)]) {
			const outcome = await settleOrHang(fifo, work());
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
		}
	});

	test("LSP workspace/applyEdit refuses a FIFO target instead of blocking", async () => {
		const fifo = path.join(tempDir, "pipe.ts");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		const edit = {
			changes: {
				[pathToFileURL(fifo).href]: [
					{
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
						newText: "x",
					},
				],
			},
		};
		const outcome = await settleOrHang(fifo, applyWorkspaceEdit(edit, tempDir));
		expect(outcome).toBeInstanceOf(Error);
		expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
	});
});
