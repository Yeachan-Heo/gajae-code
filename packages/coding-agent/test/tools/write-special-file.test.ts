import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { WriteTool } from "../../src/tools/write";

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "write-special-"));
});

afterEach(() => {
	fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Settle `work` within 1.5 s, or release the FIFO's blocked reader and report a hang. */
async function settleOrHang(fifo: string, work: Promise<unknown>): Promise<unknown> {
	const settled = work.then(
		() => "OK" as const,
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

describe.skipIf(process.platform === "win32")("write tool special files", () => {
	for (const extension of ["zip", "tar", "tar.gz", "tgz"]) {
		test(`refuses an archive update against a FIFO via .${extension}`, async () => {
			const fifo = path.join(tempDir, `pipe.${extension}`);
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const tool = new WriteTool(createSession(tempDir));
			const outcome = await settleOrHang(
				fifo,
				tool.execute("write-archive-fifo", { path: `${fifo}:member.txt`, content: "new content" }),
			);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
		});
	}

	for (const extension of ["sqlite", "sqlite3", "db", "db3"]) {
		test(`refuses a SQLite write against a FIFO via .${extension}`, async () => {
			const fifo = path.join(tempDir, `pipe.${extension}`);
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			const tool = new WriteTool(createSession(tempDir));
			const outcome = await settleOrHang(
				fifo,
				tool.execute("write-sqlite-fifo", { path: `${fifo}:items`, content: "new content" }),
			);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toContain("it is a FIFO, not a regular file or directory.");
		});
	}
});
