import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../../src/config/model-registry";
import {
	FRESH_AUDIT_OUTPUT_SCHEMA,
	isolateCriticForPremiseAudit,
	renderPremiseAuditAssignment,
} from "../../src/fresh-audit/audit";
import { buildEvidenceBundle } from "../../src/fresh-audit/evidence";
import { freshAuditWorkspaceGuard } from "../../src/fresh-audit/workspace-guard";
import { getMemoryRoot } from "../../src/memories";
import premiseAuditSystemPrompt from "../../src/prompts/system/fresh-audit-premise-audit-system.md" with {
	type: "text",
};
import { AgentRegistry } from "../../src/registry/agent-registry";
import { Settings } from "../../src/sdk";
import { AuthStorage } from "../../src/session/auth-storage";
import { runSubprocess } from "../../src/task/executor";

const SYSTEM_MARKER = "ISOLATION_PROFILE_SYSTEM_MARKER";
const CONTEXT_MARKER = "ISOLATION_PROFILE_CONTEXT_MARKER";
const APPEND_MARKER = "ISOLATION_PROFILE_APPEND_MARKER";
const MEMORY_MARKER = "ISOLATION_MEMORY_SUMMARY_MARKER";
const HOOK_MARKER = "ISOLATION_CONTEXT_HOOK_MARKER";
const MENTION_MARKER = "ISOLATION_MENTION_FILE_MARKER";
const PLAN_MARKER = "isolation-parent-plan.md";
const WORKFLOW_SKILLS = ["deep-interview", "ralplan", "autoresearch", "ultragoal"];
const VERDICT = {
	verdict: "OKAY",
	goal: "Verify the export",
	premise_assessment: "The evidence supports the goal.",
	hidden_assumptions: [],
	goal_mismatches: [],
	alternative_strategy: "",
	repeats_prior_audit: false,
	evidence_refs: [],
};

async function runChild(trustedPromptOnly: boolean, partial = false) {
	using temp = TempDir.createSync("@gjc-critic-isolation-");
	const cwd = path.join(temp.path(), "workspace");
	const agentDir = path.join(temp.path(), "profile");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir);
	if (!partial) await fs.writeFile(path.join(agentDir, "SYSTEM.md"), SYSTEM_MARKER);
	await fs.writeFile(path.join(agentDir, "AGENTS.md"), CONTEXT_MARKER);
	await fs.writeFile(path.join(agentDir, "APPEND_SYSTEM.md"), APPEND_MARKER);
	const memoryRoot = getMemoryRoot(agentDir, cwd);
	await fs.mkdir(memoryRoot, { recursive: true });
	await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), MEMORY_MARKER);
	await fs.writeFile(path.join(cwd, "mentioned-file.txt"), MENTION_MARKER);
	const userMention = partial ? "@mentioned-file" : "@mentioned-file.txt";
	const focus = partial ? "Check @truly-absent.txt before export" : "Check @mentioned-file.txt before export";
	const { bundle, bundleHash } = buildEvidenceBundle({
		sessionId: "audit-isolation-fixture",
		cwd,
		entries: [],
		userRequests: { entries: [{ index: 1, text: `Verify the export with ${userMention} first` }], omitted: 0 },
		workspace: { kind: "not_git" },
		artifactPaths: [],
		userFocus: focus,
	});
	const assignment = renderPremiseAuditAssignment(bundle, bundleHash, focus);
	const settings = Settings.isolated({
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		"browser.backend": "aside",
		"memory.backend": "local",
		"memories.enabled": true,
		"skills.enableSkillCommands": true,
		"startup.networkPrewarm": false,
	});
	const auth = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings);
	const provider = "critic-isolation-fixture";
	const mock = createMockModel({
		provider,
		id: "capturing-model",
		handler: { content: [{ type: "toolCall", name: "yield", arguments: { result: { data: VERDICT } } }] },
	});
	const commandSnapshots: string[][] = [];
	registerCustomApi(provider, mock.stream, provider);
	try {
		registry.registerProvider(
			provider,
			{
				api: provider,
				apiKey: "test-only-key",
				baseUrl: "https://critic-isolation.invalid/v1",
				models: [
					{
						id: mock.id,
						name: mock.name,
						reasoning: mock.reasoning,
						input: mock.input,
						cost: mock.cost,
						contextWindow: mock.contextWindow,
						maxTokens: mock.maxTokens,
					},
				],
			},
			trustedPromptOnly ? path.join(agentDir, "parent-extension.ts") : undefined,
		);
		const result = await runSubprocess({
			cwd,
			agentDir,
			profileAuthority: "custom",
			agent: isolateCriticForPremiseAudit({
				name: "critic",
				description: "Premise audit fixture",
				source: "bundled",
				systemPrompt: "This unused role body must not appear.",
			}),
			task: assignment,
			assignment,
			index: 0,
			id: "CriticIsolation",
			settings,
			modelRegistry: registry,
			modelOverride: `${provider}/${mock.id}`,
			outputSchema: FRESH_AUDIT_OUTPUT_SCHEMA,
			enableLsp: false,
			sessionFile: null,
			agentRegistry: new AgentRegistry(),
			trustedPromptOnly,
			skills: [],
			...(trustedPromptOnly ? { skipIgnoreFiles: true } : {}),
			planModeState: { enabled: true, planFilePath: `local://${PLAN_MARKER}` },
			extensions: [
				freshAuditWorkspaceGuard(cwd),
				pi => {
					pi.on("session_start", () => {
						commandSnapshots.push(
							pi
								.getCommands()
								.filter(command => command.source === "skill")
								.map(command => command.name),
						);
					});
					pi.on("context", event => ({
						messages: [...event.messages, { role: "user", content: HOOK_MARKER, timestamp: Date.now() }],
					}));
				},
			],
		});
		expect(result.exitCode).toEqual(0);
		expect(mock.calls).toHaveLength(1);
		expect(commandSnapshots).toHaveLength(1);
		// The child has no active extension sources of its own, but it borrows the
		// parent's registry and must not remove the parent's provider registration.
		expect(registry.find(provider, mock.id)).toBeDefined();
		return { request: mock.calls[0].context, assignment, skills: commandSnapshots[0] };
	} finally {
		unregisterCustomApis(provider);
		await registry.dispose();
		auth.close();
	}
}

describe("critic provider prompt isolation", () => {
	it("sends only the premise prompt, literal evidence and audit tools through the real child", async () => {
		const { request, assignment, skills } = await runChild(true);
		expect(request.systemPrompt).toEqual([premiseAuditSystemPrompt.trim()]);
		expect(request.messages).toEqual([
			expect.objectContaining({ role: "user", content: [{ type: "text", text: assignment }] }),
		]);
		expect(request.tools?.map(tool => tool.name).sort()).toEqual(["find", "read", "search", "yield"]);
		expect(skills).toEqual([]);
		const wire = JSON.stringify(request);
		for (const marker of [
			SYSTEM_MARKER,
			CONTEXT_MARKER,
			APPEND_MARKER,
			MEMORY_MARKER,
			HOOK_MARKER,
			MENTION_MARKER,
			PLAN_MARKER,
			"aside exec",
			...WORKFLOW_SKILLS,
		]) {
			expect(wire).not.toContain(marker);
		}
	}, 30_000);

	it("keeps nonexistent mentions literal even when a fuzzy match exists and no SYSTEM.md is present", async () => {
		const { request, assignment, skills } = await runChild(true, true);
		expect(request.systemPrompt).toEqual([premiseAuditSystemPrompt.trim()]);
		expect(request.messages).toEqual([
			expect.objectContaining({ role: "user", content: [{ type: "text", text: assignment }] }),
		]);
		expect(assignment).toContain("@mentioned-file first");
		expect(assignment).toContain("@truly-absent.txt");
		expect(JSON.stringify(request)).not.toContain(MENTION_MARKER);
		expect(skills).toEqual([]);
		const ordinary = await runChild(false, true);
		expect(JSON.stringify(ordinary.request.messages)).toContain(MENTION_MARKER);
	}, 30_000);

	it("ordinary child sessions still expand mentions and retain SYSTEM.md and embedded skills", async () => {
		const { request, skills } = await runChild(false);
		const system = request.systemPrompt?.join("\n");
		expect(system).toContain(SYSTEM_MARKER);
		expect(system).toContain(CONTEXT_MARKER);
		expect(system).toContain(MEMORY_MARKER);
		expect(system).toContain("aside exec");
		expect(JSON.stringify(request.messages)).toContain(MENTION_MARKER);
		expect(JSON.stringify(request.messages)).toContain(HOOK_MARKER);
		for (const name of WORKFLOW_SKILLS) expect(skills).toContain(`skill:${name}`);
	}, 30_000);
});
