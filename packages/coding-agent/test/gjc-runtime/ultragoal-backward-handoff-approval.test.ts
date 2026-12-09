import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/types";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { runNativeRalplanCommand } from "@gajae-code/coding-agent/gjc-runtime/ralplan-runtime";
import { modeStatePath } from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { AskTool } from "@gajae-code/coding-agent/tools/ask";
import {
	type ExecutionApprovalStage,
	executionApprovalLineage,
	runNativeStateCommand,
} from "../../src/gjc-runtime/state-runtime";
import { stampWorkflowEnvelopeChecksum } from "../../src/gjc-runtime/state-writer";

let askInvocationCounter = 0;

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "approval-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
}

async function withSession(fn: (cwd: string, manager: SessionManager, sessionId: string) => Promise<void>) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ultragoal-backward-")));
	const cwd = root;
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(path.join(root, ".gjc", "sessions")));
	const oldId = process.env.GJC_SESSION_ID;
	const oldFile = process.env.GJC_SESSION_FILE;
	try {
		await initTheme(false);
		process.env.GJC_SESSION_ID = manager.getSessionId();
		manager.appendMessage({ role: "user", content: "Build a report.", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		process.env.GJC_SESSION_FILE = manager.getSessionFile()!;
		await fs.writeFile(path.join(cwd, ".gjc", "config.yml"), "gjc:\n  ralplan:\n    autoHandoff: off\n");
		await fn(cwd, manager, manager.getSessionId());
	} finally {
		await manager.close();
		if (oldId === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = oldId;
		if (oldFile === undefined) delete process.env.GJC_SESSION_FILE;
		else process.env.GJC_SESSION_FILE = oldFile;
		await fs.rm(root, { recursive: true, force: true });
	}
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

async function readJson(filePath: string): Promise<Record<string, unknown> | null> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
}

async function publishRalplanFinal(cwd: string, sessionId: string, version = 1) {
	const result = await runNativeRalplanCommand(
		[
			"--write",
			"--stage",
			"final",
			"--stage_n",
			String(version),
			"--artifact",
			`# Report plan ${version}\n\nImplement and test the report.`,
			"--run-id",
			"ordinary-plan",
			"--session-id",
			sessionId,
			"--json",
		],
		cwd,
	);
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(await fs.readFile(modeStatePath(cwd, sessionId, "ralplan"), "utf8"));
}

async function askApproval(
	cwd: string,
	manager: SessionManager,
	stage: ExecutionApprovalStage,
	id = "approve-report",
): Promise<void> {
	const label = "Approve execution via ultragoal";
	const toolCallId = `provider-${id}-${++askInvocationCounter}`;
	const args = {
		questions: [
			{
				id,
				question: "Approve this published artifact for execution?",
				options: [{ label }, { label: "Keep planning" }],
				workflowGate: { stage, kind: "approval" as const },
			},
		],
	};
	manager.appendMessage(assistant([{ type: "toolCall", id: toolCallId, name: "ask", arguments: args }]));
	await manager.flush();
	const tool = new AskTool({
		cwd,
		hasUI: true,
		settings: Settings.isolated(),
		getSessionId: () => manager.getSessionId(),
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
	});
	const context = { hasUI: true, ui: { select: async () => label }, abort: () => {} } as unknown as AgentToolContext;
	const result = await tool.execute(toolCallId, args, undefined, undefined, context);
	manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName: "ask",
		content: result.content,
		details: result.details,
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage(assistant([{ type: "text", text: "Approval recorded." }]));
	await manager.flush();
}

describe("Ultragoal backward handoff to ralplan execution approval", () => {
	it("accepts ultragoal as valid upstream after backward handoff from ultragoal", async () => {
		await withSession(async (cwd, manager, sessionId) => {
			// 1. Create initial ralplan final and get approval
			await publishRalplanFinal(cwd, sessionId, 1);
			const lineage0 = await executionApprovalLineage(cwd, sessionId, "ralplan");
			expect(lineage0).toBe("ordinary");

			// Get approval for the initial final
			await askApproval(cwd, manager, "ralplan", "approve-plan-v1");

			// Consume the approval (move to consumed state)
			const consumeResult = await runNativeStateCommand(
				["approve-execution", "--mode", "ralplan", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(consumeResult.status, consumeResult.stderr).toBe(0);

			// 2. Hand off from ralplan to ultragoal
			const handoffUltragoal = await runNativeStateCommand(
				["handoff", "--mode", "ralplan", "--to", "ultragoal", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(handoffUltragoal.status, handoffUltragoal.stderr).toBe(0);

			// 3. Perform backward handoff: ultragoal -> ralplan
			const backwardHandoff = await runNativeStateCommand(
				["handoff", "--mode", "ultragoal", "--to", "ralplan", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(backwardHandoff.status, backwardHandoff.stderr).toBe(0);

			// Verify ralplan now has handoff_from: ultragoal
			const ralplanStateAfterHandoff = await readJson(modeStatePath(cwd, sessionId, "ralplan"));
			expect(ralplanStateAfterHandoff?.active).toBe(true);
			expect(ralplanStateAfterHandoff?.handoff_from).toBe("ultragoal");

			// 4. Key test: Try to determine execution approval lineage after backward handoff
			// This should NOT throw "unsupported upstream lineage" error
			const lineage = await executionApprovalLineage(cwd, sessionId, "ralplan");
			expect(lineage).toBe("ordinary");
		});
	});

	it("rejects forged ultragoal handoff without matching ultragoal state", async () => {
		await withSession(async (cwd, _manager, sessionId) => {
			// Publish a ralplan final without any upstream
			await publishRalplanFinal(cwd, sessionId, 1);

			// Forge a handoff_from: ultragoal in ralplan state WITHOUT creating matching ultragoal state
			const ralplanPath = modeStatePath(cwd, sessionId, "ralplan");
			const ralplanStateModified = await readJson(ralplanPath);
			if (ralplanStateModified) {
				ralplanStateModified.handoff_from = "ultragoal";
				ralplanStateModified.handoff_at = new Date().toISOString();
			}
			// Properly update checksum when modifying state
			await writeJson(ralplanPath, stampWorkflowEnvelopeChecksum(ralplanStateModified, ralplanPath));

			// Should throw error because ultragoal state doesn't exist
			let errorThrown = false;
			try {
				await executionApprovalLineage(cwd, sessionId, "ralplan");
			} catch (e) {
				if (e instanceof Error && e.message.includes("cannot authenticate Ultragoal")) {
					errorThrown = true;
				}
			}
			expect(errorThrown).toBe(true);
		});
	});

	// Note: Testing genuinely foreign lineage (neither deep-interview nor ultragoal) requires
	// careful state setup to avoid checksum validation failures. That validation is tested
	// separately and happens before the lineage check. For this test suite, we verify that
	// "ultragoal" is properly accepted as valid upstream and returns "ordinary" lineage.
});
