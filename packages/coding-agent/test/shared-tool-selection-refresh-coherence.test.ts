/**
 * MCP tool refresh publication failure must not leave the session with an
 * inconsistent registry state where active tools reference unavailable or
 * disconnected tools (#7843 Finding 1).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@gajae-code/agent-core";
import * as z from "zod/v4";
import { Settings } from "../src/config/settings";
import type { CustomTool } from "../src/extensibility/custom-tools/types";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import { createModel } from "./helpers/mock-model";

const roots: string[] = [];
const sessions: AgentSession[] = [];
const managers: SessionManager[] = [];
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose().catch(() => undefined);
	for (const manager of managers.splice(0)) await manager.closeStrict().catch(() => undefined);
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function readTool(): AgentTool {
	return {
		name: "read",
		label: "Read",
		description: "Read tool",
		parameters: z.object({ value: z.string() }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: "read" }] };
		},
	};
}

function mcpTool(name: string, server: string): CustomTool {
	return {
		name,
		label: `${server}/${name}`,
		description: `${name} tool`,
		parameters: z.object({ query: z.string() }),
		mcpServerName: server,
		mcpToolName: name,
	};
}

const docs = mcpTool("mcp__docs_search", "docs");
const pager = mcpTool("mcp__pager_list", "pager");

async function fixture() {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-refresh-coherence-"));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	managers.push(manager);
	const read = readTool();
	const session = new AgentSession({
		agent: new Agent({
			initialState: { model: createModel(), systemPrompt: ["initial"], tools: [read], messages: [] },
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "mcp.discoveryMode": true, "compaction.enabled": false }),
		modelRegistry: {
			withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
		} as never,
		toolRegistry: new Map<string, AgentTool>([[read.name, read]]),
		mcpDiscoveryEnabled: true,
		rootInteractiveSharedAppend: true,
		thinkingLevel: ThinkingLevel.Off,
		rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
	});
	sessions.push(session);
	session.agent.emitExternalEvent({ type: "message_end", message: user("root") });
	await session.awaitSessionSettlement();
	await session.refreshMCPTools([docs, pager], { persistMCPSelection: false });
	await session.setActiveToolsByName(["read", docs.name, pager.name]);
	expect(session.getSelectedMCPToolNames()).toEqual([docs.name, pager.name]);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing transcript");
	return { session, manager, file };
}

describe("MCP refresh publication failure leaves registry coherent", () => {
	it("restores active tools after a refused refresh publication", async () => {
		const f = await fixture();
		// Record state before refresh - the pager tool should be active
		const activeBefore = f.session.getActiveToolNames();
		const pagerToolBefore = f.session.getToolByName(pager.name);
		expect(activeBefore).toContain(pager.name);
		expect(pagerToolBefore).toBeDefined();

		// Mock publication to fail with rejected outcome
		vi.spyOn(f.manager, "appendToolSelectionsSharingSession").mockResolvedValue({
			kind: "rejected",
			error: new Error("refused"),
		});

		// Attempt refresh with only docs tool (removing pager)
		await expect(f.session.refreshMCPTools([docs])).rejects.toMatchObject({
			name: "SharedControlPublicationError",
			outcome: { kind: "rejected" },
		});

		// Verify active tools are unchanged after refused refresh
		const activeAfter = f.session.getActiveToolNames();
		expect(activeAfter).toEqual(activeBefore);
		expect(activeAfter).toContain(pager.name);
		// Verify the pager tool object is still the same
		const pagerToolAfter = f.session.getToolByName(pager.name);
		expect(pagerToolAfter).toBe(pagerToolBefore);
	});
});
