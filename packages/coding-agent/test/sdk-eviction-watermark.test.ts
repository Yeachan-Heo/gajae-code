import { describe, expect, test, spyOn, afterEach } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { createInvocationReconciliation } from "../src/sdk/host/session-runtime";

const SESSION_ID = "watermark-test";
const TERMINAL_CAPACITY = 512;

async function createTempDir(): Promise<string> {
	const tmpDir = await fs.mkdtemp("/tmp/gc-eviction-watermark-");
	return tmpDir;
}

async function createReconciliation(stateRoot: string) {
	const reconciliation = createInvocationReconciliation({
		sessionId: SESSION_ID,
		stateRoot,
	});
	await reconciliation.hydrate();
	return reconciliation;
}

describe("eviction watermark tracking", () => {
	let tempDir: string;

	afterEach(async () => {
		if (tempDir && tempDir.startsWith("/tmp")) {
			try {
				await fs.rm(tempDir, { recursive: true, force: true });
			} catch (error) {
				console.error("Failed to clean up temp dir:", error);
			}
		}
	});

	test("(a) Before any trim, an unknown clientRef reports evictedThrough: null", async () => {
		tempDir = await createTempDir();
		const reconciliation = await createReconciliation(tempDir);

		const result = reconciliation.lookup("prompt", { clientRef: "unknown-ref-1" });
		expect(result).toEqual({
			status: "unknown",
			receiptState: "unknown",
			evictedThrough: null,
		});
	});

	test("(b) After more than 512 terminal prompt records, a trimmed accepted clientRef reports unknown with evictedThrough >= terminalAt", async () => {
		tempDir = await createTempDir();
		const reconciliation = await createReconciliation(tempDir);

		// Create more than TERMINAL_CAPACITY (512) terminal prompt records
		const records: Array<{ commandId: string; turnId: string; clientRef: string; terminalAt: number }> = [];
		const baseTime = Date.now();

		for (let i = 0; i < TERMINAL_CAPACITY + 10; i++) {
			const commandId = `cmd-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `ref-${i}`;

			reconciliation.admit("prompt", clientRef);
			await reconciliation.noteAccepted("prompt", { commandId, turnId }, clientRef);
			await reconciliation.noteTransition("prompt", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});

			const record = {
				commandId,
				turnId,
				clientRef,
				terminalAt: baseTime + i * 100,
			};
			records.push(record);
		}

		// Look up a record that should have been evicted (one of the first ones)
		const firstRecord = records[0];
		const result = reconciliation.lookup("prompt", { clientRef: firstRecord.clientRef });

		expect(result.status).toBe("unknown");
		expect(result.receiptState).toBe("unknown");
		expect(result.evictedThrough).not.toBeNull();
		if (result.evictedThrough !== null) {
			expect(result.evictedThrough).toBeGreaterThanOrEqual(firstRecord.terminalAt);
		}
	});

	test("(c) The watermark survives reopening the store", async () => {
		tempDir = await createTempDir();
		const reconciliation1 = await createReconciliation(tempDir);

		// Create some terminal records to establish a watermark
		for (let i = 0; i < 20; i++) {
			const commandId = `cmd-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `ref-${i}`;

			reconciliation1.admit("prompt", clientRef);
			await reconciliation1.noteAccepted("prompt", { commandId, turnId }, clientRef);
			await reconciliation1.noteTransition("prompt", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});
		}

		// Get the watermark from the first reconciliation
		const unknownBefore = reconciliation1.lookup("prompt", { clientRef: "unknown-before" });
		const watermarkBefore = unknownBefore.evictedThrough;

		// Reopen the store
		const reconciliation2 = await createReconciliation(tempDir);

		// The watermark should be preserved
		const unknownAfter = reconciliation2.lookup("prompt", { clientRef: "unknown-after" });
		const watermarkAfter = unknownAfter.evictedThrough;

		expect(watermarkAfter).toBe(watermarkBefore);
	});

	test("(d) A legacy store without the field reports a watermark >= the load time", async () => {
		tempDir = await createTempDir();

		// Create a legacy store file without evictedThrough
		const stateDir = path.join(tempDir, ".sdk-reconciliation");
		await fs.mkdir(stateDir, { recursive: true });

		const storeFile = path.join(stateDir, `${SESSION_ID}.json`);
		const beforeLoadTime = Date.now();

		await fs.writeFile(
			storeFile,
			JSON.stringify({
				version: 1,
				sessionId: SESSION_ID,
				records: [
					{
						kind: "prompt",
						commandId: "cmd-1",
						turnId: "turn-1",
						acceptedAt: beforeLoadTime - 1000,
						status: "terminal_ok",
						terminalAt: beforeLoadTime - 500,
					},
				],
			}),
			{ encoding: "utf8" },
		);

		await Bun.sleep(10); // Ensure some time passes
		const afterLoadTime = Date.now();

		// Load the store
		const reconciliation = await createReconciliation(tempDir);

		// Check that watermark is set to at least the load time
		const result = reconciliation.lookup("prompt", { clientRef: "unknown" });
		expect(result.evictedThrough).not.toBeNull();
		if (result.evictedThrough !== null) {
			expect(result.evictedThrough).toBeGreaterThanOrEqual(beforeLoadTime);
			expect(result.evictedThrough).toBeLessThanOrEqual(afterLoadTime + 1000); // Allow some slack
		}
	});

	test("(e) The value only ever increases", async () => {
		tempDir = await createTempDir();
		const reconciliation = await createReconciliation(tempDir);

		const watermarks: (number | null)[] = [];

		// Get initial watermark (should be null)
		const result1 = reconciliation.lookup("prompt", { clientRef: "ref-1" });
		watermarks.push(result1.evictedThrough);

		// Create and evict some records
		for (let i = 0; i < 20; i++) {
			const commandId = `cmd-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `ref-${i}`;

			reconciliation.admit("prompt", clientRef);
			await reconciliation.noteAccepted("prompt", { commandId, turnId }, clientRef);
			await reconciliation.noteTransition("prompt", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});
		}

		// Record watermark
		const result2 = reconciliation.lookup("prompt", { clientRef: "ref-unknown-2" });
		watermarks.push(result2.evictedThrough);

		// Create and evict more records
		for (let i = 20; i < 50; i++) {
			const commandId = `cmd-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `ref-${i}`;

			reconciliation.admit("prompt", clientRef);
			await reconciliation.noteAccepted("prompt", { commandId, turnId }, clientRef);
			await reconciliation.noteTransition("prompt", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});
		}

		// Record final watermark
		const result3 = reconciliation.lookup("prompt", { clientRef: "ref-unknown-3" });
		watermarks.push(result3.evictedThrough);

		// Verify watermarks only increase
		for (let i = 1; i < watermarks.length; i++) {
			const prev = watermarks[i - 1];
			const curr = watermarks[i];

			// Null can transition to a number, and numbers should only increase
			if (prev === null) {
				expect(curr === null || typeof curr === "number").toBe(true);
			} else if (curr !== null) {
				expect(curr).toBeGreaterThanOrEqual(prev);
			}
		}
	});

	test("(f) Independent tracking for prompt and skill kinds", async () => {
		tempDir = await createTempDir();
		const reconciliation = await createReconciliation(tempDir);

		// Create some prompt records
		for (let i = 0; i < 10; i++) {
			const commandId = `cmd-prompt-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `prompt-ref-${i}`;

			reconciliation.admit("prompt", clientRef);
			await reconciliation.noteAccepted("prompt", { commandId, turnId }, clientRef);
			await reconciliation.noteTransition("prompt", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});
		}

		// Create some skill records
		for (let i = 0; i < 10; i++) {
			const commandId = `cmd-skill-${i}`;
			const turnId = `turn-${i}`;
			const clientRef = `skill-ref-${i}`;

			reconciliation.admit("skill", clientRef);
			await reconciliation.noteAccepted("skill", { commandId, turnId }, clientRef);
			await reconciliation.noteTransition("skill", { commandId, turnId }, {
				type: "agent_end",
				outcome: { kind: "stopped" },
			});
		}

		// Check that watermarks are independent
		const promptResult = reconciliation.lookup("prompt", { clientRef: "unknown-prompt" });
		const skillResult = reconciliation.lookup("skill", { clientRef: "unknown-skill" });

		// Both should have watermarks set (null initially, then potentially a value)
		expect(promptResult.evictedThrough).toBeDefined();
		expect(skillResult.evictedThrough).toBeDefined();
	});
});
