import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir, TempDir } from "@gajae-code/utils";
import { closeDb, getInitialPrefixStats, initDb, insertMessageStats } from "../src/db";
import { parseSessionFile } from "../src/parser";

const originalConfigDir = process.env.PI_CONFIG_DIR;
const originalAgentDir = getAgentDir();
let tempDir: TempDir | null = null;

beforeEach(() => {
	tempDir = TempDir.createSync(path.join(os.homedir(), "pi-stats-init-prefix-"));
	const configDir = path.relative(os.homedir(), tempDir.join("config"));
	process.env.PI_CONFIG_DIR = configDir;
	setAgentDir(path.join(os.homedir(), configDir, "agent"));
});

afterEach(() => {
	closeDb();
	if (originalConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
	else process.env.PI_CONFIG_DIR = originalConfigDir;
	setAgentDir(originalAgentDir);
	tempDir?.removeSync();
	tempDir = null;
});

let nextId = 0;
function entry(
	usage: { input: number; cacheRead: number; cacheWrite?: number },
	change: string,
	provider = "anthropic",
	model = "claude-test",
	timestampMs = Date.now(),
): Record<string, unknown> {
	const id = `i${nextId++}`;
	const cacheWrite = usage.cacheWrite ?? 0;
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestampMs).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider,
			model,
			stopReason: "stop",
			timestamp: timestampMs,
			usage: {
				input: usage.input,
				output: 10,
				cacheRead: usage.cacheRead,
				cacheWrite,
				totalTokens: usage.input + usage.cacheRead + cacheWrite + 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			promptPrefix: {
				hash: "0123456789abcdef",
				messages: 1,
				reusedMessages: 0,
				previousMessages: 0,
				change,
			},
		},
	};
}

async function ingest(entries: Record<string, unknown>[]): Promise<void> {
	await initDb();
	const file = tempDir!.join("session.jsonl");
	await fs.writeFile(file, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	const parsed = await parseSessionFile(file);
	insertMessageStats(parsed.stats);
}

describe("getInitialPrefixStats", () => {
	it("returns zeroed stats when no initial requests exist", async () => {
		await ingest([entry({ input: 5000, cacheRead: 4000 }, "append")]);
		expect(getInitialPrefixStats()).toEqual({
			initialRequests: 0,
			warmInitialRequests: 0,
			coldInitialRequests: 0,
			warmStartRate: 0,
			avgInitialInputTokens: 0,
			medianInitialInputTokens: 0,
			avgInitialCacheReadTokens: 0,
			byModel: [],
		});
	});

	it("aggregates cold/warm initial requests across models and excludes non-initial turns", async () => {
		const now = Date.now();
		await ingest([
			// Model A: 3 initial requests (1 cold 1000, 1 warm 2000, 1 warm 6000) -> median 2000, avg 3000
			entry({ input: 1000, cacheRead: 0 }, "initial", "anthropic", "model-a", now - 2000),
			entry({ input: 500, cacheRead: 1500 }, "initial", "anthropic", "model-a", now - 1000),
			entry({ input: 1000, cacheRead: 4000, cacheWrite: 1000 }, "initial", "anthropic", "model-a", now),
			// Follow-up turns must be excluded.
			entry({ input: 50000, cacheRead: 0 }, "append", "anthropic", "model-a", now),
			entry({ input: 50000, cacheRead: 40000 }, "system", "anthropic", "model-a", now),
			// Model B: 1 cold initial request (10000)
			entry({ input: 10000, cacheRead: 0 }, "initial", "openai", "model-b", now),
		]);

		// Even total count (4): sorted [1000, 2000, 6000, 10000] -> median 4000
		const stats = getInitialPrefixStats();
		expect(stats.initialRequests).toBe(4);
		expect(stats.warmInitialRequests).toBe(2);
		expect(stats.coldInitialRequests).toBe(2);
		expect(stats.warmStartRate).toBeCloseTo(0.5, 6);
		expect(stats.avgInitialInputTokens).toBeCloseTo(4750, 6);
		expect(stats.medianInitialInputTokens).toBeCloseTo(4000, 6);
		expect(stats.avgInitialCacheReadTokens).toBeCloseTo(1375, 6);
		expect(stats.byModel).toHaveLength(2);
		expect(stats.byModel[0]).toMatchObject({
			provider: "anthropic",
			model: "model-a",
			initialRequests: 3,
			warmInitialRequests: 2,
			medianInitialInputTokens: 2000,
			avgInitialInputTokens: 3000,
		});
		expect(stats.byModel[1]).toMatchObject({
			provider: "openai",
			model: "model-b",
			initialRequests: 1,
			warmInitialRequests: 0,
			medianInitialInputTokens: 10000,
		});

		// Cutoff filters out the earliest cold row (now - 2000).
		const recent = getInitialPrefixStats(now - 1500);
		expect(recent.initialRequests).toBe(3);
		expect(recent.warmInitialRequests).toBe(2);
		expect(recent.medianInitialInputTokens).toBeCloseTo(6000, 6);
	});
});
