import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import { createMockModel, type MockModel } from "@gajae-code/ai/providers/mock";
import { hookFetch, TempDir } from "@gajae-code/utils";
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
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { runSubprocess } from "../../src/task/executor";

const SYSTEM_MARKER = "ISOLATION_PROFILE_SYSTEM_MARKER";
const CONTEXT_MARKER = "ISOLATION_PROFILE_CONTEXT_MARKER";
const APPEND_MARKER = "ISOLATION_PROFILE_APPEND_MARKER";
const MEMORY_MARKER = "ISOLATION_MEMORY_SUMMARY_MARKER";
const HOOK_MARKER = "ISOLATION_CONTEXT_HOOK_MARKER";
const MENTION_MARKER = "ISOLATION_MENTION_FILE_MARKER";
const PLAN_MARKER = "isolation-parent-plan.md";
const PRIMARY_SUMMARY = "PRIMARY_COMPACTION_SUMMARY";
const FALLBACK_HISTORY_SUMMARY = "FALLBACK_HISTORY_COMPACTION_SUMMARY";
const FALLBACK_PREFIX_SUMMARY = "FALLBACK_PREFIX_COMPACTION_SUMMARY";
const TURN_PREFIX_MARKER = "This is reminder 1 of 3.";
const REMOTE_SUMMARY = "REMOTE_COMPACTION_SUMMARY";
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

function registerFixtureModel(registry: ModelRegistry, mock: MockModel, sourcePath?: string): void {
	registry.registerProvider(
		mock.provider,
		{
			api: mock.provider,
			apiKey: "test-only-key",
			baseUrl: `https://${mock.provider}.invalid/v1`,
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
		sourcePath,
	);
}

async function runChild(
	trustedPromptOnly: boolean,
	partial = false,
	forcedCompaction?: { pinned: boolean; failPrimary: boolean; remoteEndpoint?: string },
	verdict = VERDICT,
) {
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
		artifactPaths: [],
		userFocus: focus,
	});
	const assignment = renderPremiseAuditAssignment(bundle, bundleHash, focus);
	const provider = "critic-isolation-fixture";
	let fallbackSummaryCalls = 0;
	const fallback = forcedCompaction
		? createMockModel({
				provider: "critic-isolation-fallback",
				id: "fallback-model",
				handler: () => ({
					content: [fallbackSummaryCalls++ === 0 ? FALLBACK_HISTORY_SUMMARY : FALLBACK_PREFIX_SUMMARY],
				}),
			})
		: undefined;
	const settings = Settings.isolated({
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		"browser.backend": "aside",
		"memory.backend": "local",
		"memories.enabled": true,
		"skills.enableSkillCommands": true,
		"startup.networkPrewarm": false,
		...(fallback
			? {
					"compaction.enabled": false,
					// Cut at the last assistant response, independently of the yield reminder's length.
					"compaction.keepRecentTokens": 1,
					"retry.enabled": false,
					modelRoles: { default: `${fallback.provider}/${fallback.id}` },
				}
			: {}),
		...(forcedCompaction?.remoteEndpoint
			? { "compaction.remoteEnabled": true, "compaction.remoteEndpoint": forcedCompaction.remoteEndpoint }
			: {}),
	});
	const auth = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings);
	let promptCalls = 0;
	const mock = createMockModel({
		provider,
		id: "capturing-model",
		...(forcedCompaction ? { contextWindow: 32_768, maxTokens: 4_096 } : {}),
		handler: (_context, options) => {
			if (options?.maintenanceCall) {
				return forcedCompaction?.failPrimary
					? { throw: "Pinned summary rejected" }
					: { content: [PRIMARY_SUMMARY] };
			}
			// The executor's yield reminders give the child two complete turns before compaction.
			if (forcedCompaction && ++promptCalls <= 2) return { content: ["Examining the audit evidence."] };
			return { content: [{ type: "toolCall", name: "yield", arguments: { result: { data: verdict } } }] };
		},
	});
	const selector = `${provider}/${mock.id}`;
	const commandSnapshots: string[][] = [];
	const prompt = AgentSession.prototype.prompt;
	const promptSpy = forcedCompaction
		? vi.spyOn(AgentSession.prototype, "prompt").mockImplementation(function (this: AgentSession, ...args) {
				if (this.sessionManager.getCwd() === cwd) {
					// The remote endpoint handles history, not a split turn's prefix.
					if (forcedCompaction.remoteEndpoint && mock.calls.length === 0) {
						this.sessionManager.appendMessage({
							role: "user",
							content: "Verify the export",
							timestamp: Date.now(),
						});
					}
					this.setResourceSampler(() => ({
						heapUsedBytes: 0,
						providerBytes: 0,
						messageCount: mock.calls.length === 2 ? 4_001 : 0,
						imageBytes: 0,
					}));
				}
				return prompt.apply(this, args);
			})
		: undefined;
	try {
		registerCustomApi(provider, mock.stream, provider);
		const sourcePath = trustedPromptOnly ? path.join(agentDir, "parent-extension.ts") : undefined;
		registerFixtureModel(registry, mock, sourcePath);
		if (fallback) {
			registerCustomApi(fallback.provider, fallback.stream, fallback.provider);
			registerFixtureModel(registry, fallback, sourcePath);
		}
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
			modelOverride: selector,
			...(forcedCompaction?.pinned ? { requiredModel: selector } : {}),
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
		if (!forcedCompaction) expect(mock.calls).toHaveLength(1);
		expect(commandSnapshots).toHaveLength(1);
		// The child has no active extension sources of its own, but it borrows the
		// parent's registry and must not remove the parent's provider registration.
		expect(registry.find(provider, mock.id)).toBeDefined();
		return {
			output: result.output,
			request: mock.calls[0].context,
			assignment,
			skills: commandSnapshots[0],
			primaryCalls: mock.calls,
			fallbackCalls: fallback?.calls ?? [],
		};
	} finally {
		promptSpy?.mockRestore();
		unregisterCustomApis(provider);
		if (fallback) unregisterCustomApis(fallback.provider);
		await registry.dispose();
		auth.close();
	}
}

describe("critic provider prompt isolation", () => {
	it("carries a missing fact and question through the actual yield tool", async () => {
		const verdict = {
			...VERDICT,
			verdict: "INSUFFICIENT_EVIDENCE",
			missing_fact: "Required export format",
			clarifying_question: "Which export format is required?",
		};
		const { output, request } = await runChild(true, false, undefined, verdict);
		expect(JSON.parse(output)).toEqual(verdict);
		const system = request.systemPrompt?.join("\n");
		for (const rule of [
			"TASK_*.md",
			"not user intent",
			"decision and its source together",
			"unless the user revises its scope",
			"Request history is not a backlog",
			"cannot tell whether a question was answered",
			"Do not report a missed reply or recommend revisiting an earlier request",
			"user explicitly asks again",
			"keeping, changing or removing",
			"not permission to act or restart",
			"advice for continuing without a pivot",
			"Do not abstain just because",
			"measurable improvement",
			"reversible_comparison",
			"stop_condition",
			"exactly one targeted question",
		])
			expect(system).toContain(rule);
	}, 30000);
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

	it("does not dispatch to a fallback model when forced compaction fails on the pinned critic model", async () => {
		const { primaryCalls, fallbackCalls } = await runChild(true, false, { pinned: true, failPrimary: true });
		// History and the split turn prefix are separate maintenance requests.
		expect(primaryCalls.map(call => call.options?.maintenanceCall === true)).toEqual([
			false,
			false,
			true,
			true,
			false,
		]);
		expect(JSON.stringify(primaryCalls[2].context.messages)).toContain("Verify the export");
		expect(JSON.stringify(primaryCalls[3].context.messages)).not.toContain("Verify the export");
		expect(JSON.stringify(primaryCalls[3].context.messages)).toContain(TURN_PREFIX_MARKER);
		expect(fallbackCalls).toHaveLength(0);
		expect(JSON.stringify(primaryCalls[4].context.messages)).toContain("Verify the export");
	}, 30_000);

	it("keeps forced compaction local for a pinned critic even with a remote endpoint configured", async () => {
		const remoteEndpoint = "https://critic-compaction-fixture.invalid/compact";
		const remoteRequests: Array<{ method: string | undefined; body: string }> = [];
		using _hook = hookFetch((input, init, next) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== remoteEndpoint) return next(input, init);
			remoteRequests.push({ method: init?.method, body: String(init?.body) });
			return Response.json({ summary: REMOTE_SUMMARY });
		});

		const pinned = await runChild(true, false, { pinned: true, failPrimary: false, remoteEndpoint });
		expect(remoteRequests).toHaveLength(0);
		expect(pinned.primaryCalls.map(call => call.options?.maintenanceCall === true)).toEqual([
			false,
			false,
			true,
			true,
			false,
		]);
		expect(pinned.fallbackCalls).toHaveLength(0);
		expect(JSON.stringify(pinned.primaryCalls[4].context.messages)).toContain(PRIMARY_SUMMARY);

		const unpinned = await runChild(true, false, { pinned: false, failPrimary: false, remoteEndpoint });
		expect(remoteRequests).toEqual([{ method: "POST", body: expect.stringContaining("Verify the export") }]);
		expect(unpinned.primaryCalls.map(call => call.options?.maintenanceCall === true)).toEqual([
			false,
			false,
			true,
			false,
		]);
		expect(unpinned.fallbackCalls).toHaveLength(0);
		expect(JSON.stringify(unpinned.primaryCalls[3].context.messages)).toContain(REMOTE_SUMMARY);
	}, 30_000);

	it("falls back to the configured role model when forced compaction fails without a pin", async () => {
		const { primaryCalls, fallbackCalls } = await runChild(true, false, { pinned: false, failPrimary: true });
		// History and the split turn prefix are separate maintenance requests.
		expect(primaryCalls.map(call => call.options?.maintenanceCall === true)).toEqual([
			false,
			false,
			true,
			true,
			false,
		]);
		expect(JSON.stringify(primaryCalls[2].context.messages)).toContain("Verify the export");
		expect(JSON.stringify(primaryCalls[3].context.messages)).not.toContain("Verify the export");
		expect(JSON.stringify(primaryCalls[3].context.messages)).toContain(TURN_PREFIX_MARKER);
		expect(fallbackCalls.map(call => call.options?.maintenanceCall === true)).toEqual([true, true]);
		expect(JSON.stringify(fallbackCalls[0].context.messages)).toContain("Verify the export");
		expect(JSON.stringify(fallbackCalls[1].context.messages)).not.toContain("Verify the export");
		expect(JSON.stringify(fallbackCalls[1].context.messages)).toContain(TURN_PREFIX_MARKER);
		const finalContext = JSON.stringify(primaryCalls[4].context.messages);
		expect(finalContext).toContain(FALLBACK_HISTORY_SUMMARY);
		expect(finalContext).toContain(FALLBACK_PREFIX_SUMMARY);
	}, 30_000);
});
