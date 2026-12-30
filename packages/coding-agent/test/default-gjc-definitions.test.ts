import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	GJC_MODEL_ASSIGNMENT_TARGETS,
} from "@gajae-code/coding-agent/config/model-registry";
import {
	DEFAULT_GJC_DEFINITION_NAMES,
	getDefaultGjcDefinitions,
	getEmbeddedDefaultGjcSkillFragments,
	getEmbeddedDefaultGjcSkills,
	installDefaultGjcDefinitions,
} from "@gajae-code/coding-agent/defaults/gjc-defaults";
import {
	buildSkillPromptMessage,
	loadSkills,
	resetActiveSkillsForTests,
	setActiveSkills,
} from "@gajae-code/coding-agent/extensibility/skills";
import { parseInternalUrl } from "@gajae-code/coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@gajae-code/coding-agent/internal-urls/skill-protocol";
import { getBundledAgent } from "@gajae-code/coding-agent/task/agents";
import { discoverAgents } from "@gajae-code/coding-agent/task/discovery";
import { checkBashAllowedPrefixes } from "@gajae-code/coding-agent/tools/bash-allowed-prefixes";
import { prompt } from "@gajae-code/utils";
import { safeRm } from "../../../scripts/safe-cleanup";

const tempRoots: string[] = [];
const roleAgentNames = ["architect", "critic", "executor", "planner"] as const;
const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");

function extractPromptSection(content: string, sectionName: string): string {
	const sectionMatch = content.match(new RegExp(`<${sectionName}>\\n([\\s\\S]*?)\\n</${sectionName}>`));
	const sectionContent = sectionMatch?.[1];
	if (sectionContent === undefined) throw new Error(`missing <${sectionName}> section`);
	return sectionContent;
}

async function makeTempRoot(): Promise<string> {
	// Keep project-discovery fixtures outside the real user HOME even when
	// TMPDIR points at ~/tmp; otherwise walk-up discovery can pick up
	// ~/.gjc/agents as a project config directory.
	const tempRoot = await fs.mkdtemp(path.join(path.sep, "tmp", "gjc-default-definitions-"));
	tempRoots.push(tempRoot);
	return tempRoot;
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
	const originalHome = process.env.HOME;
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-default-home-"));
	tempRoots.push(home);
	process.env.HOME = home;
	const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
	try {
		return await fn(home);
	} finally {
		homedirSpy.mockRestore();
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
	}
}

afterEach(async () => {
	resetActiveSkillsForTests();
	await Promise.all(tempRoots.splice(0).map(root => safeRm(root, { recursive: true, force: true })));
});

describe("default GJC definitions", () => {
	it("bundles exactly the four default workflow skills plus deep-interview and ultragoal fragments as installable assets", () => {
		const definitions = getDefaultGjcDefinitions();
		const workflowDefinitions = definitions.filter(definition => definition.kind === "skill");
		const fragmentDefinitions = definitions.filter(definition => definition.kind === "skill-fragment");
		const skills = workflowDefinitions.map(definition => definition.name).sort();
		const expected = [...DEFAULT_GJC_DEFINITION_NAMES].sort();

		expect(skills).toEqual(expected);
		expect(workflowDefinitions).toHaveLength(4);
		expect(definitions).toHaveLength(13);
		expect(workflowDefinitions.every(definition => definition.relativePath.startsWith("skills/"))).toBe(true);
		expect(workflowDefinitions.every(definition => definition.content.includes(definition.name))).toBe(true);
		expect(fragmentDefinitions).toHaveLength(9);
		expect(fragmentDefinitions.map(definition => definition.parentSkillName).sort()).toEqual([
			"autoresearch",
			"autoresearch",
			"deep-interview",
			"deep-interview",
			"ultragoal",
			"ultragoal",
			"ultragoal",
			"ultragoal",
			"ultragoal",
		]);
		expect(fragmentDefinitions.map(definition => definition.relativePath).sort()).toEqual([
			"skill-fragments/autoresearch/auto-critic.md",
			"skill-fragments/autoresearch/auto-iterate.md",
			"skill-fragments/deep-interview/auto-answer-uncertain.md",
			"skill-fragments/deep-interview/lateral-review-panel.md",
			"skill-fragments/ultragoal/ai-slop-cleaner.md",
			"skill-fragments/ultragoal/boundary-cohort-gate.md",
			"skill-fragments/ultragoal/cross-repository-succession.md",
			"skill-fragments/ultragoal/terminal-critic-gate.md",
			"skill-fragments/ultragoal/validation-batch-contracts.md",
		]);
		const autoresearch = workflowDefinitions.find(definition => definition.name === "autoresearch");
		expect(autoresearch?.content).toContain("web");
		expect(autoresearch?.content).toContain("verdict");
		expect(autoresearch?.content).toContain("/skill:autoresearch");
		// The omx-shaped sigil is forbidden by verify-g002-gates.
		expect(autoresearch?.content).not.toContain("$autoresearch");
	});

	it("does not claim third-party Ouroboros commands as deep-interview triggers", () => {
		const deepInterview = getDefaultGjcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "deep-interview",
		);
		expect(deepInterview?.content).not.toContain('"ouroboros"');
	});

	it("exposes deep-interview fragments only through the parent-scoped fragment accessor", () => {
		const fragments = getEmbeddedDefaultGjcSkillFragments("deep-interview");

		expect(
			getEmbeddedDefaultGjcSkills()
				.map(skill => skill.name)
				.sort(),
		).toEqual([...DEFAULT_GJC_DEFINITION_NAMES].sort());
		expect(fragments).toHaveLength(2);
		expect(fragments.map(fragment => fragment.kind)).toEqual(["skill-fragment", "skill-fragment"]);
		expect(fragments.map(fragment => fragment.relativePath).sort()).toEqual([
			"skill-fragments/deep-interview/auto-answer-uncertain.md",
			"skill-fragments/deep-interview/lateral-review-panel.md",
		]);
		expect(fragments.every(fragment => fragment.content.includes("read-only architect"))).toBe(true);
	});

	it("exposes the ultragoal fragments only through the parent-scoped fragment accessor", () => {
		const fragments = getEmbeddedDefaultGjcSkillFragments("ultragoal");

		expect(
			getEmbeddedDefaultGjcSkills()
				.map(skill => skill.name)
				.sort(),
		).toEqual([...DEFAULT_GJC_DEFINITION_NAMES].sort());
		expect(fragments).toHaveLength(5);
		expect(fragments.map(fragment => fragment.kind)).toEqual([
			"skill-fragment",
			"skill-fragment",
			"skill-fragment",
			"skill-fragment",
			"skill-fragment",
		]);
		expect(fragments.map(fragment => fragment.relativePath).sort()).toEqual([
			"skill-fragments/ultragoal/ai-slop-cleaner.md",
			"skill-fragments/ultragoal/boundary-cohort-gate.md",
			"skill-fragments/ultragoal/cross-repository-succession.md",
			"skill-fragments/ultragoal/terminal-critic-gate.md",
			"skill-fragments/ultragoal/validation-batch-contracts.md",
		]);
		const cleaner = fragments.find(fragment => fragment.relativePath.endsWith("ai-slop-cleaner.md"))!;
		expect(cleaner.content).toContain("AI SLOP CLEANUP REPORT");
		expect(cleaner.content).toContain("read-only detector");
		const contracts = fragments.find(fragment => fragment.relativePath.endsWith("validation-batch-contracts.md"))!;
		expect(contracts.content).toContain("never user-facing");
		expect(contracts.content).toContain("fails closed");
	});

	it("keeps moved ultragoal sections summarized and points to their fragments without bloating the skill", async () => {
		const ultragoal = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ultragoal", "SKILL.md"),
		).text();

		for (const [heading, pointer] of [
			["## Boundary completion cohort gate", "embedded:gjc/skill-fragments/ultragoal/boundary-cohort-gate.md"],
			["## Terminal critic gate", "embedded:gjc/skill-fragments/ultragoal/terminal-critic-gate.md"],
			["## Cross-repository succession", "embedded:gjc/skill-fragments/ultragoal/cross-repository-succession.md"],
		] as const) {
			expect(ultragoal).toContain(heading);
			expect(ultragoal).toContain(pointer);
		}
		expect(ultragoal.length).toBeLessThan(40_000);

		// The cohort summary must keep the fragment's applicability: boundary-only,
		// never per intermediate story.
		const cohortStart = ultragoal.indexOf("## Boundary completion cohort gate");
		const cohortEnd = ultragoal.indexOf("\n## ", cohortStart + 1);
		const cohortSummary = ultragoal.slice(cohortStart, cohortEnd === -1 ? undefined : cohortEnd);
		expect(cohortSummary).toContain("the run's final required goal, or an explicit validation batch's final member");
		expect(cohortSummary).toContain("Intermediate stories use the lightweight `deferredToBatch` checkpoint");
	});

	it("authors the ai-slop-cleaner fragment with the mandated report labels and full taxonomy", () => {
		const fragment = getEmbeddedDefaultGjcSkillFragments("ultragoal").find(candidate =>
			candidate.relativePath.endsWith("ai-slop-cleaner.md"),
		)!;
		const content = fragment.content;

		for (const label of [
			"AI SLOP CLEANUP REPORT",
			"Scope:",
			"Mode: read-only detector/report; no edits performed",
			"Blocking Findings",
			"Advisory Findings",
			"Fallback Findings",
			"UI/Design Findings",
			"Missing Test Findings",
			"Recursion Guard",
			"Changed Files Reviewed",
			"Gate Result: PASS | BLOCKED",
		]) {
			expect(content).toContain(label);
		}
		for (const taxonomy of [
			"masking fallback slop",
			"grounded compatibility/fail-safe fallback",
			"Fallback-like code",
			"Duplication",
			"Dead code",
			"Needless abstraction",
			"Boundary violations",
			"UI/design slop",
			"Missing tests",
		]) {
			expect(content).toContain(taxonomy);
		}
	});

	it("wires the ai-slop-cleaner into the ultragoal completion gate before verification and red-team", () => {
		const boundaryCohortGate = getEmbeddedDefaultGjcSkillFragments("ultragoal").find(fragment =>
			fragment.relativePath.endsWith("boundary-cohort-gate.md"),
		);
		if (!boundaryCohortGate) throw new Error("missing bundled ultragoal boundary cohort gate fragment");
		const content = boundaryCohortGate.content;

		const sectionStart = content.indexOf("## Boundary completion cohort gate");
		expect(sectionStart).toBeGreaterThanOrEqual(0);
		const afterStart = content.indexOf("\n## ", sectionStart + 1);
		const section = content.slice(sectionStart, afterStart === -1 ? undefined : afterStart);

		const verifyStep = section.indexOf("1. Run implementation verification");
		const freezeStep = section.indexOf("2. **Freeze the change set.**");
		const cohortStep = section.indexOf("3. **Run the cohort lanes on the frozen snapshot**");
		const architectStep = section.indexOf("4. Delegate an `architect` review");
		const redTeamStep = section.indexOf("5. Delegate an `executor` QA/red-team lane");
		const joinStep = section.indexOf("8. **Join before repairing.**");

		// The cleaner is a cohort lane bound to the frozen snapshot, so freezing must
		// precede it and every lane verdict must join before any repair starts.
		expect(verifyStep).toBeGreaterThanOrEqual(0);
		expect(freezeStep).toBeGreaterThan(verifyStep);
		expect(cohortStep).toBeGreaterThan(freezeStep);
		expect(architectStep).toBeGreaterThan(cohortStep);
		expect(redTeamStep).toBeGreaterThan(architectStep);
		expect(joinStep).toBeGreaterThan(redTeamStep);

		expect(section).toContain("ai-slop-cleaner skill fragment run over the frozen change set");
		expect(section).toContain("AI SLOP CLEANUP REPORT");
		expect(section).toContain("join the cohort findings rather than starting their own fix loop");
		expect(section).toContain("advisory findings are included in the gate report only");
	});

	it("keeps the four role agents bundled when project .gjc is absent", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const agents = await discoverAgents(repoRoot, home);
			const bundledRoleAgents = agents.agents
				.filter(
					agent =>
						agent.source === "bundled" && roleAgentNames.includes(agent.name as (typeof roleAgentNames)[number]),
				)
				.map(agent => agent.name)
				.sort();

			expect(bundledRoleAgents).toEqual([...roleAgentNames].sort());
			expect(agents.projectAgentsDir).toBeNull();
		});
	});

	it("exposes default, four GJC role agents, and image as model assignment targets", () => {
		expect(GJC_MODEL_ASSIGNMENT_TARGET_IDS).toEqual([
			"default",
			"executor",
			"architect",
			"planner",
			"critic",
			"image",
		]);
		expect(GJC_MODEL_ASSIGNMENT_TARGET_IDS.map(id => GJC_MODEL_ASSIGNMENT_TARGETS[id].tag)).toEqual([
			"DEFAULT",
			"EXECUTOR",
			"ARCHITECT",
			"PLANNER",
			"CRITIC",
			"IMAGE",
		]);
	});

	it("enforces role-agent tool boundaries through parsed frontmatter", () => {
		const executor = getBundledAgent("executor");
		const architect = getBundledAgent("architect");
		const planner = getBundledAgent("planner");
		const critic = getBundledAgent("critic");

		expect(executor?.tools).toBeUndefined();
		for (const agent of [architect, planner, critic]) {
			expect(agent?.tools).toBeDefined();
			expect(agent?.tools).toContain("yield");
			expect(agent?.tools).toContain("bash");
			expect(agent?.tools).not.toContain("edit");
			expect(agent?.tools).not.toContain("write");
			expect(agent?.bashAllowedPrefixes).toEqual([
				"gjc ralplan --write",
				"gjc state",
				"git status",
				"git log",
				"git show",
				"git diff",
				"git blame",
				"git rev-parse",
				"git ls-files",
			]);
			expect(agent?.tools).toContain("irc");
		}
		for (const agent of [architect, planner]) {
			expect(agent?.tools).toContain("web_search");
		}
		expect(critic?.tools).not.toContain("web_search");
		for (const agent of [executor, architect, planner, critic]) {
			expect(agent?.model).toBeUndefined();
		}
		expect(architect?.systemPrompt).toContain("Architectural Status");
		expect(architect?.systemPrompt).toContain("CRITICAL");
		expect(architect?.systemPrompt).toContain("REQUEST CHANGES");
		expect(planner?.systemPrompt).toContain("you do not implement");
		expect(critic?.systemPrompt).toContain("OKAY");
		expect(critic?.systemPrompt).toContain("REJECT");
	});
	it("allows read-only git and blocks mutating git for role agents through the real prefix check", () => {
		const allowed = [
			"git status",
			"git log --oneline -20",
			"git log -p src/a.ts",
			"git show HEAD^",
			"git diff",
			"git diff 'HEAD~1'",
			"git blame src/foo.ts",
			"git rev-parse HEAD",
			"git ls-files",
			"gjc ralplan --write --stage architect --stage_n 1 --artifact 'verdict'",
		];
		const blocked = [
			"git commit -m x",
			"git push",
			"git push --force origin main",
			"git reset --hard",
			"git checkout .",
			"git branch -D main",
			"git config user.name x",
			"git status; rm -rf .gjc",
			"rm -rf .gjc",
			"echo verdict",
		];

		for (const name of ["architect", "planner", "critic"] as const) {
			const prefixes = getBundledAgent(name)?.bashAllowedPrefixes;
			expect(prefixes).toBeDefined();

			for (const command of allowed) {
				expect({ name, command, ...checkBashAllowedPrefixes(command, prefixes) }).toMatchObject({
					allowed: true,
				});
			}
			for (const command of blocked) {
				expect({ name, command, ...checkBashAllowedPrefixes(command, prefixes) }).toMatchObject({
					allowed: false,
				});
			}
		}
	});
	it("renders shared ralplan partials while keeping the default executor prompt unchanged", () => {
		const executor = getBundledAgent("executor");
		const planner = getBundledAgent("planner");
		const architect = getBundledAgent("architect");
		const critic = getBundledAgent("critic");

		expect(prompt.render(executor?.systemPrompt ?? "", { ultragoalRedTeam: false })).not.toContain(
			"<ultragoal_red_team_mode>",
		);
		for (const agent of [planner, architect, critic]) {
			expect(agent?.systemPrompt).toContain("GJC_RALPLAN_ARTIFACT");
			expect(agent?.systemPrompt).toContain(`--stage ${agent?.name}`);
			expect(agent?.systemPrompt).toContain("restricted `bash`");
		}
	});

	it("makes installed project workflow skills discoverable without installing project agent stubs", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const projectGjcRoot = path.join(repoRoot, ".gjc");
			await installDefaultGjcDefinitions({ targetRoot: projectGjcRoot });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enablePiProject: true,
				enablePiUser: false,
			});
			const agents = await discoverAgents(repoRoot, home);
			const expected = [...DEFAULT_GJC_DEFINITION_NAMES].sort();

			expect(skills.skills.map(skill => skill.name).sort()).toEqual(expected);
			expect(skills.skills.some(skill => skill.name === "auto-research-greenfield")).toBe(false);
			expect(skills.skills.some(skill => skill.name === "auto-answer-uncertain")).toBe(false);
			expect(
				agents.agents
					.filter(agent => agent.source === "project")
					.map(agent => agent.name)
					.sort(),
			).toEqual([]);
			expect(agents.projectAgentsDir).toBeNull();
		});
	});

	it("preserves project .gjc agent overrides at runtime", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const agentsDir = path.join(repoRoot, ".gjc", "agents");
			await fs.mkdir(agentsDir, { recursive: true });
			await Bun.write(
				path.join(agentsDir, "executor.md"),
				`---
name: executor
description: Project executor override.
---
Project executor override body.
`,
			);

			const agents = await discoverAgents(repoRoot, home);
			const executor = agents.agents.find(agent => agent.name === "executor");

			expect(executor?.source).toBe("project");
			expect(executor?.systemPrompt).toContain("Project executor override body");
			expect(agents.projectAgentsDir).toBe(agentsDir);
		});
	});

	it("keeps role-agent routing concise in the system prompt", async () => {
		const systemPrompt = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "prompts", "system", "system-prompt.md"),
		).text();
		const ultragoal = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ultragoal", "SKILL.md"),
		).text();

		expect(systemPrompt).toContain("Delegate large implementation slices to `executor`");
		expect(systemPrompt).not.toContain("<role-agent-surface>");
		expect(ultragoal).toContain("Role agents return implementation/review evidence");
	});

	it("documents validation-batch granularity, contract, and intra-goal lane parallelism in the ultragoal prompt", async () => {
		const ultragoal = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ultragoal", "SKILL.md"),
		).text();
		const boundaryCohortGate = getEmbeddedDefaultGjcSkillFragments("ultragoal").find(fragment =>
			fragment.relativePath.endsWith("boundary-cohort-gate.md"),
		);
		if (!boundaryCohortGate) throw new Error("missing bundled ultragoal boundary cohort gate fragment");
		const cohortGate = boundaryCohortGate.content;

		// A: create-goals granularity — merge validation-coupled stories, fan out executor slices.
		expect(ultragoal).toContain("validation-coupled");
		expect(ultragoal).toContain("Merge validation-coupled stories into one goal");
		expect(ultragoal).toContain("fan out executor slices");
		expect(ultragoal).toContain("the same feature stack");
		expect(ultragoal).toContain("the same red-team surface");
		expect(ultragoal).toContain("the same final review boundary");

		// B: validation-batch contract summary in the SKILL; full contract in the fragment.
		expect(ultragoal).toContain("## Boundary verification (aggregate default)");
		expect(ultragoal).toContain("### Validation batches (explicit phase/module boundaries)");
		expect(ultragoal).toContain("## Boundary completion cohort gate");
		expect(ultragoal).toContain("gjc ultragoal quality-gate validate");
		expect(cohortGate).toContain(
			"reports **all** structural, evidence, surface, cohort, and declaration errors in one run",
		);
		expect(cohortGate).toContain("strictly read-only");
		expect(cohortGate).toContain("once per boundary generation");
		expect(cohortGate).toContain("iteration.reviewCohort");
		expect(cohortGate).toContain("Join before repairing");
		expect(cohortGate).toContain("one consolidated blocker batch");
		expect(cohortGate).toContain("one new generation");
		expect(cohortGate).toContain("delta-only");
		expect(cohortGate).toContain("scopeExpansion");
		expect(ultragoal).toMatch(/advisory.*canonical review is the boundary cohort gate/s);
		expect(ultragoal).toContain("once per boundary");
		expect(ultragoal).toContain("deferredToBatch.ranLanes");
		expect(ultragoal).toContain("--validation-batch-json");
		expect(ultragoal).toContain("aggregate-only");
		expect(ultragoal).toContain("fail-closed");
		expect(ultragoal).toContain("deferredToBatch");
		expect(ultragoal).toContain("validation-batch-deferred");
		expect(ultragoal).toContain("validationBatchClose");
		expect(ultragoal).toContain("out-of-order close is rejected");
		expect(ultragoal).toContain("append-only proof");
		expect(ultragoal).toContain("cumulative-since-base");
		expect(ultragoal).toContain("skill-fragments/ultragoal/validation-batch-contracts.md");

		const contracts = getEmbeddedDefaultGjcSkillFragments("ultragoal").find(fragment =>
			fragment.relativePath.endsWith("validation-batch-contracts.md"),
		)!;
		expect(contracts.content).toContain("deferredToBatch");
		expect(contracts.content).toContain("validation-batch-deferred");
		expect(contracts.content).toContain("validationBatchClose");
		expect(contracts.content).toContain("out-of-order close is rejected");
		expect(contracts.content).toContain("append-only proof");
		expect(contracts.content).toContain("Never stamp");
		expect(contracts.content).toContain("cumulative-since-base");
		expect(contracts.content).toContain("Lane declaration is fail-closed");
		expect(contracts.content).toContain("`cumulativeFromBase: true`");
		expect(contracts.content).toContain("`memberGoalId` is a label not a per-path attribution");
		expect(contracts.content).toContain("Batch invalidation is fail-closed");

		// B: receipts freshness for deferred members.
		expect(ultragoal).toContain(
			"Deferred per-goal receipts (validation-batch members) are incomplete until a matching fresh batch-close receipt exists",
		);

		// C: intra-goal validation-lane parallelism.
		expect(ultragoal).toContain("### Intra-goal validation-lane parallelism");
		expect(ultragoal).toContain("Cohort lanes are parallel by construction");
		expect(ultragoal).toContain(
			"`cleaner`, `architect`, and `qa` can run concurrently against the identical immutable snapshot",
		);
		expect(ultragoal).toContain("join before checkpoint");
		expect(ultragoal).toContain("Fall back to **sequential** lanes");
		expect(ultragoal).toContain("red-team lane depends on architect fixes");
	});

	it("documents same-domain subagent reuse and terminal-critic resumption for token efficiency", async () => {
		const ultragoal = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ultragoal", "SKILL.md"),
		).text();
		const terminalCriticGate = getEmbeddedDefaultGjcSkillFragments("ultragoal").find(fragment =>
			fragment.relativePath.endsWith("terminal-critic-gate.md"),
		);
		if (!terminalCriticGate) throw new Error("missing bundled ultragoal terminal critic gate fragment");

		// Same-domain executor/architect reuse instead of fresh spawns.
		expect(ultragoal).toContain("### Subagent reuse and resumption (token efficiency)");
		expect(ultragoal).toContain("resume the prior subagent instead of freshly spawning");
		expect(ultragoal).toContain("Reuse is domain-scoped");
		expect(ultragoal).toContain("stale cross-domain context is a liability");
		expect(ultragoal).toContain("Resumption never weakens gates");
		expect(ultragoal).toContain("not rubber-stamp its earlier verdict");

		// Fallback routing mirrors the existing subagent resume outcomes.
		expect(ultragoal).toContain(
			"`context_unavailable`, `not_found`, `no_runner`, or `resume_failed` → fresh spawn fallback",
		);

		// Terminal critic resumption on iteration.
		expect(terminalCriticGate.content).toContain("resume the prior terminal-critic subagent when resumable");
		expect(terminalCriticGate.content).toContain("a prior `ITERATE` is never carried forward as pre-judged");
		expect(terminalCriticGate.content).toContain("fall back to a fresh `critic` spawn with the full context bundle");
	});

	it("routes simple clear implementation requests directly without contradictory workflow escalation", async () => {
		const systemPrompt = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "prompts", "system", "system-prompt.md"),
		).text();
		const routing = extractPromptSection(systemPrompt, "routing");
		const decomposition = extractPromptSection(systemPrompt, "decomposition");

		expect(routing).toContain("Clear, low-risk implementation requests use direct tools");
		expect(routing).toContain("Small verification needs do not turn a clear request into a planning workflow");
		expect(routing).toContain(
			"Ambiguous implementation asks with a missing target, scope, acceptance criteria, or safety boundary",
		);
		expect(routing).toContain("Informational questions are answer-only/read-only");
		expect(routing).toContain("Explicit user intent outranks every routing heuristic");
		expect(routing).toContain("Skills are explicit-invocation surfaces, NEVER autonomous defaults");
		expect(routing).toContain("Do not overestimate task difficulty");
		expect(routing).toContain("offer it through the `ask` tool with a workflow option and a proceed-directly option");
		expect(routing).toContain("recommend `/skill:deep-interview` via `ask`");
		expect(routing).toContain("requirements-only and must not mutate product code");
		expect(routing).toContain("`/skill:ralplan --deliberate`");
		expect(routing).toContain("`/skill:ultragoal`");
		expect(routing).toContain("`/skill:autoresearch`");
		expect(routing).toContain("Delegate large implementation slices to `executor`");
		expect(routing).toContain('explicit user request to use a worktree (for example, "use worktree")');
		expect(routing).toContain("delegate implementation through `task` with `isolated: true`");
		// Isolation-off branch: plain git worktree, never a refusal.
		expect(routing).toContain("create or select a dedicated git worktree with `git worktree add`");
		expect(routing).toContain("NEVER refuse worktree work over that missing parameter");
		expect(routing).toContain("use `{{toolRefs.subsession}}` instead of launching `gjc` or `gjc -p` through bash");
		expect(routing).toContain("read the full skill text and follow it exactly");
		expect(routing).toContain("Before explicit execution approval or a valid non-off ralplan final runtime receipt");
		expect(routing).toContain(
			"reconciliation must persist its final receipt before choosing approval or an admitted handoff",
		);
		// 16 = 13 unconditional lines + both worktree-routing branches + subsession guidance branch.
		expect(routing.split("\n").filter(line => line.startsWith("-"))).toHaveLength(16);
		expect(decomposition).toMatch(/skip it for one-step or obvious two-step fixes/i);
	});

	it("requires visible decision context before every ask (#7324)", async () => {
		const promptsDir = path.join(repoRoot, "packages", "coding-agent", "src", "prompts");
		const askPrompt = await Bun.file(path.join(promptsDir, "tools", "ask.md")).text();
		const systemPrompt = await Bun.file(path.join(promptsDir, "system", "system-prompt.md")).text();
		const askCritical = extractPromptSection(askPrompt, "critical");
		const routing = extractPromptSection(systemPrompt, "routing");
		const communication = extractPromptSection(systemPrompt, "communication");

		expect(askCritical).toContain("**Explain before you ask.**");
		expect(askCritical).toContain("The `ask` call must never be the first thing the user sees about this decision");
		expect(askCritical).toContain("conciseness rules do not waive this explanation");
		expect(askCritical).toContain("keep each question body self-contained");
		expect(communication).toContain("Conciseness never means a silent `ask`");
		expect(routing).toContain("first stating in your reply why the workflow fits and what proceeding directly skips");

		// Examples must model context-bearing bodies, not bare one-line questions.
		const examples = extractPromptSection(askPrompt, "examples");
		const bodies = [...examples.matchAll(/"question": "([^"]+)"/g)].map(match => match[1] ?? "");
		expect(bodies.length).toBeGreaterThan(0);
		for (const body of bodies) expect(body.split(". ").length).toBeGreaterThan(1);
	});

	it("locks ralplan automatic-admission approval and handoff paths", async () => {
		const ralplan = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ralplan", "SKILL.md"),
		).text();
		expect(ralplan).toContain("it does not replace structured approval for the current final artifact");
		expect(ralplan).toContain("Never invent a direct approval record or infer execution consent from the skill name");
		expect(ralplan).toContain("even if the user already named an execution skill");
		expect(ralplan).toContain("A revised final artifact requires a fresh structured approval");
		expect(ralplan).toContain(
			'"plan this, then use `/skill:ultragoal`" still requires the tagged final approval `ask`',
		);
		expect(ralplan).toContain(
			"Free text, refinement, cancellation, timeout, and **Stop here** do not authorize execution",
		);
		expect(ralplan).not.toContain("skip the re-ask");
		expect(ralplan).toContain("gjc.ralplan.autoHandoff");
		expect(ralplan).toContain("`off` (default), `ultragoal`, or `autoresearch`");
		expect(ralplan).not.toContain("team_unavailable");
		expect(ralplan).toContain("Invalid settings reject the final write before any final artifact is persisted");
		expect(ralplan).toContain("ledger-backed runtime-owned `auto_handoff.effectiveTarget`");
		expect(ralplan).toContain("Reconciliation must first reach the successful final receipt");
		expect(ralplan).toContain("valid non-off receipt is explicit operator admission");
		expect(ralplan).toContain("do not choose an approval or handoff path before its final receipt exists");
		expect(ralplan).toContain("planning_stuck");
		expect(ralplan).toContain("never dispatch");
		expect(ralplan).toContain("ordinary `off` approval flow");
		expect(ralplan).toContain("do not issue an approval `ask`");
		expect(ralplan).toContain(
			"mark ralplan ready for handoff so the skill tool's chain guard permits the transition",
		);
	});

	it("documents leader-owned Ultragoal checkpoints", async () => {
		const ultragoal = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "gjc", "skills", "ultragoal", "SKILL.md"),
		).text();

		expect(ultragoal).toContain("Workers must not run `gjc ultragoal checkpoint`");
		expect(ultragoal).toContain("checkpoint authority stays with the leader");
		expect(ultragoal).toContain("performs no hidden goal mutation");
	});

	it("keeps bundled deep-interview skill on GJC-native workflow vocabulary", () => {
		const deepInterview = getDefaultGjcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "deep-interview",
		);
		expect(deepInterview).toBeDefined();
		const content = deepInterview?.content ?? "";

		for (const required of ["ask", ".gjc/_session-{sessionid}/state", "pending approval"]) {
			expect(content).toContain(required);
		}
		expect(content).toContain("/skill:ralplan");
		expect(content).toContain("/skill:autoresearch");
		expect(content).toContain("`gjc ralplan` is a native CLI");
		expect(content).toContain("Direct `.gjc/` file edits are forbidden unless an explicit force override is active");
		expect(content).toContain("do not edit `.gjc/_session-{sessionid}/state` directly without force override");
		expect(content).toContain("gjc deep-interview clear --force");
		expect(content).toContain("gjc deep-interview read --json");
		expect(content).toContain("gjc deep-interview write --input");
		expect(content).toContain("`--reset` only when deliberately replacing state");
		expect(content).not.toContain("gjc state read");
		expect(content).not.toContain("gjc state write");
		expect(content).not.toContain("gjc state clear");
		expect(content).not.toContain("gjc state deep-interview");
		expect(content).toContain("default `0.05`");
		expect(content).toContain("language.instruction");
		expect(content).toContain(
			"default to English unless the appended `User:` request makes another user/session language obvious",
		);
		expect(content).toContain('"language": "<existing language object from active state, if present>"');
		expect(content).toContain("progress reports, and spec prose");
		expect(content).toContain("translated/localized according to `language.instruction`");
		expect(content).toContain("must not print `Question:`/`Options:` blocks as assistant prose");
		expect(content).toContain("call `ask` with the same question/options");
		expect(content).not.toContain("default `0.2`");
		expect(content).not.toContain("20%");

		for (const forbidden of [
			"AskUserQuestion",
			"AskUserQuestionTool",
			"state_write",
			"state_read",
			"Skill(",
			"gajae-code:",
			"/gajae-code",
		]) {
			expect(content).not.toContain(forbidden);
		}
	});

	it("documents full initial Crystal coverage and an explicit Phase 5 execution approval gate", () => {
		const content =
			getDefaultGjcDefinitions().find(
				definition => definition.kind === "skill" && definition.name === "deep-interview",
			)?.content ?? "";
		expect(content).toContain("`snapshot.start` MUST be 0");
		expect(content).toContain("exactly 200 is valid");
		expect(content).toContain("canonical stored prior Crystal preserving the prefix");
		expect(content).toContain("continue the ordinary interview flow");
		const phase5 = content.split("## Phase 5: Execution Bridge")[1]?.split("### Phase 5b:")[0] ?? "";
		const example = phase5.match(/```json\n([\s\S]*?)\n```/);
		expect(example).not.toBeNull();
		const input = JSON.parse(example![1]!);
		expect(input.questions).toHaveLength(1);
		expect(input.questions[0].workflowGate).toEqual({ stage: "deep-interview", kind: "execution" });
		expect(input.questions[0].multi).toBe(false);
		expect(input.questions[0].options).toContainEqual({
			label: "Execute with ultragoal (only when spec is already implementation-ready and really simple)",
			is_approval_option: true,
		});
		expect(phase5).toContain("separate `gjc deep-interview approve-execution --json` action");
		expect(phase5).toContain("require that action to succeed before invoking `/skill:ultragoal`");
		expect(phase5).toContain("does not itself authorize or automatically start implementation");
		expect(phase5).toContain(
			"Research/refinement choices, custom responses, cancellation, timeout, and untagged asks do not grant execution approval",
		);
	});

	it("renders deep-interview arguments once through the loader-owned User field", async () => {
		const skill = getEmbeddedDefaultGjcSkills().find(skill => skill.name === "deep-interview");
		if (!skill) throw new Error("missing bundled deep-interview skill");
		const request = "한국어로 인터뷰해 주세요";
		const rendered = await buildSkillPromptMessage(skill, request);
		const empty = await buildSkillPromptMessage(skill, "");

		expect(rendered.message).not.toContain("{{ARGUMENTS}}");
		expect(rendered.message.split(request)).toHaveLength(2);
		expect(rendered.message).toEndWith(`Skill: ${skill.filePath}\nUser: ${request}`);
		expect(empty.message).not.toContain("{{ARGUMENTS}}");
		expect(empty.message).toEndWith(`Skill: ${skill.filePath}`);
	});

	it("keeps bundled ralplan stage artifacts on CLI write path", () => {
		const ralplan = getDefaultGjcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "ralplan",
		);
		expect(ralplan).toBeDefined();
		const content = ralplan?.content ?? "";

		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --session-id <owner-session-id> --run-id <run-id> --stage <type> --stage_n <N> --artifact",
		);
		expect(content).not.toMatch(/gjc ralplan --write --stage /);
		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage planner",
		);
		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage architect",
		);
		expect(content).toContain("gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage critic");
		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage disposition",
		);
		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage revision",
		);
		expect(content).toContain(
			"gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage post-interview",
		);
		expect(content).toContain("gjc ralplan --write --worktree-root <repository_binding.worktreeRoot> --stage final");
		expect(content).toContain("--stage planner");
		expect(content).toContain("--stage architect");
		expect(content).toContain("--stage critic");
		expect(content).toContain("do not directly edit `.gjc/_session-{sessionid}/plans`");
		expect(content).toContain("gjc state clear --force --mode ralplan");
		expect(content).toContain('workflowGate: { stage: "ralplan", kind: "approval" }');
		expect(content).toContain("A role subagent's own session id is transcript/resume identity only");
		expect(content).toContain("RPC/headless clients receive a `ralplan`/`approval` workflow gate");
		expect(content).toContain(
			"Direct `write`, `edit`, or `ast_edit` calls against `.gjc/_session-{sessionid}/specs`, `.gjc/_session-{sessionid}/plans`, `.gjc/_session-{sessionid}/state`, or any other `.gjc/` path are forbidden",
		);
	});

	it("installs bundled workflow skill definitions without overwriting local edits unless forced", async () => {
		const targetRoot = await makeTempRoot();
		const initial = await installDefaultGjcDefinitions({ targetRoot });
		const deepInterviewSkillPath = path.join(targetRoot, "skills", "deep-interview", "SKILL.md");
		const installedDeepInterview = await Bun.file(deepInterviewSkillPath).text();
		const bundledDeepInterview = getEmbeddedDefaultGjcSkills().find(skill => skill.name === "deep-interview");
		if (!bundledDeepInterview) throw new Error("missing bundled deep-interview skill");

		expect(initial.written).toBe(13);
		expect(initial.total).toBe(13);
		expect(initial.skipped).toBe(0);
		expect(initial.files.filter(file => file.kind === "skill-fragment")).toHaveLength(9);
		expect(
			initial.files
				.filter(file => file.kind === "skill-fragment")
				.map(file => path.relative(targetRoot, file.path).split(path.sep).join("/"))
				.sort(),
		).toEqual([
			"skill-fragments/autoresearch/auto-critic.md",
			"skill-fragments/autoresearch/auto-iterate.md",
			"skill-fragments/deep-interview/auto-answer-uncertain.md",
			"skill-fragments/deep-interview/lateral-review-panel.md",
			"skill-fragments/ultragoal/ai-slop-cleaner.md",
			"skill-fragments/ultragoal/boundary-cohort-gate.md",
			"skill-fragments/ultragoal/cross-repository-succession.md",
			"skill-fragments/ultragoal/terminal-critic-gate.md",
			"skill-fragments/ultragoal/validation-batch-contracts.md",
		]);
		expect(installedDeepInterview).toBe(bundledDeepInterview.content);

		const installedAutoAnswerFragment = await Bun.file(
			path.join(targetRoot, "skill-fragments", "deep-interview", "auto-answer-uncertain.md"),
		).text();
		expect(installedAutoAnswerFragment).toContain("one decisive answer");
		await Bun.write(deepInterviewSkillPath, "local edit");
		const skipped = await installDefaultGjcDefinitions({ targetRoot });
		expect(skipped.written).toBe(0);
		expect(skipped.skipped).toBe(13);
		expect(await Bun.file(deepInterviewSkillPath).text()).toBe("local edit");

		const check = await installDefaultGjcDefinitions({ targetRoot, check: true });
		expect(check.different).toBe(1);
		expect(check.matching).toBe(12);

		const forced = await installDefaultGjcDefinitions({ targetRoot, force: true });
		expect(forced.written).toBe(13);
		expect(await Bun.file(deepInterviewSkillPath).text()).toBe(installedDeepInterview);
		expect(
			forced.files.some(file => file.kind === "skill-fragment" && file.parentSkillName === "deep-interview"),
		).toBe(true);
	});

	it("quarantines a retired bundled skill left on disk instead of leaving it discoverable", async () => {
		const targetRoot = await makeTempRoot();
		const retiredSkill = path.join(targetRoot, "skills", "team", "SKILL.md");
		await Bun.write(retiredSkill, "---\nname: team\n---\n\nstale bundled team skill\n");

		const result = await installDefaultGjcDefinitions({ targetRoot });

		// The retired directory is gone from the discoverable skills root...
		expect(await Bun.file(retiredSkill).exists()).toBe(false);
		const row = result.retired.find(entry => entry.name === "team");
		expect(row?.status).toBe("quarantined");
		// ...but the content survives under retired/, so a customized copy is not destroyed.
		expect(row?.quarantinedTo).toBeDefined();
		expect(await Bun.file(path.join(row!.quarantinedTo!, "SKILL.md")).text()).toContain("stale bundled team skill");
		// Retiring team must not disturb the four current skills.
		expect(await Bun.file(path.join(targetRoot, "skills", "autoresearch", "SKILL.md")).exists()).toBe(true);
	});

	it("reports a retired skill under check without touching the filesystem", async () => {
		const targetRoot = await makeTempRoot();
		const retiredSkill = path.join(targetRoot, "skills", "team", "SKILL.md");
		await Bun.write(retiredSkill, "stale\n");

		const checked = await installDefaultGjcDefinitions({ targetRoot, check: true });

		expect(checked.retired.find(entry => entry.name === "team")?.status).toBe("quarantined");
		// --check is read-only: the file is still exactly where it was.
		expect(await Bun.file(retiredSkill).exists()).toBe(true);
		expect(await Bun.file(retiredSkill).text()).toBe("stale\n");
	});

	it("reports retired definitions as absent when none are on disk and never creates retired/", async () => {
		const targetRoot = await makeTempRoot();

		const result = await installDefaultGjcDefinitions({ targetRoot });

		expect(result.retired.map(entry => entry.name)).toEqual(["team"]);
		expect(result.retired.every(entry => entry.status === "absent")).toBe(true);
		expect(await Bun.file(path.join(targetRoot, "retired")).exists()).toBe(false);
	});

	it("does not collide when the same retired skill is quarantined twice", async () => {
		const targetRoot = await makeTempRoot();
		const retiredSkill = path.join(targetRoot, "skills", "team", "SKILL.md");

		await Bun.write(retiredSkill, "first\n");
		const first = await installDefaultGjcDefinitions({ targetRoot });
		await Bun.write(retiredSkill, "second\n");
		const second = await installDefaultGjcDefinitions({ targetRoot });

		const firstTo = first.retired.find(entry => entry.name === "team")?.quarantinedTo;
		const secondTo = second.retired.find(entry => entry.name === "team")?.quarantinedTo;
		expect(firstTo).toBeDefined();
		expect(secondTo).toBeDefined();
		expect(secondTo).not.toBe(firstTo);
		// Neither quarantine overwrote the other.
		expect(await Bun.file(path.join(firstTo!, "SKILL.md")).text()).toBe("first\n");
		expect(await Bun.file(path.join(secondTo!, "SKILL.md")).text()).toBe("second\n");
	});

	it("refreshOnly rewrites stale local copies but never materializes missing ones", async () => {
		const targetRoot = await makeTempRoot();
		const deepInterviewSkillPath = path.join(targetRoot, "skills", "deep-interview", "SKILL.md");

		// No files on disk yet: refreshOnly must not create any (opt-in preserved).
		const untouched = await installDefaultGjcDefinitions({ targetRoot, refreshOnly: true });
		expect(untouched.written).toBe(0);
		expect(untouched.missing).toBe(13);
		expect(await Bun.file(deepInterviewSkillPath).exists()).toBe(false);

		// User opted in, then a local file went stale relative to the embedded default.
		const installed = await installDefaultGjcDefinitions({ targetRoot });
		const canonicalDeepInterview = await Bun.file(deepInterviewSkillPath).text();
		expect(installed.written).toBe(13);
		await Bun.write(deepInterviewSkillPath, "stale content");

		const refreshed = await installDefaultGjcDefinitions({ targetRoot, refreshOnly: true });
		expect(refreshed.written).toBe(1);
		expect(refreshed.matching).toBe(12);
		expect(refreshed.missing).toBe(0);
		expect(await Bun.file(deepInterviewSkillPath).text()).toBe(canonicalDeepInterview);

		// Second refresh is a no-op once everything matches.
		const stable = await installDefaultGjcDefinitions({ targetRoot, refreshOnly: true });
		expect(stable.written).toBe(0);
		expect(stable.matching).toBe(13);
	});

	it("does not make installed fragments reachable as skill-relative internal URL assets", async () => {
		await withTempHome(async () => {
			const repoRoot = await makeTempRoot();
			await installDefaultGjcDefinitions({ targetRoot: path.join(repoRoot, ".gjc") });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enablePiProject: true,
				enablePiUser: false,
			});
			const deepInterview = skills.skills.find(
				skill => skill.name === "deep-interview" && skill.source === "native:project",
			);
			if (!deepInterview) throw new Error("missing installed deep-interview skill");

			setActiveSkills([deepInterview]);
			await expect(
				new SkillProtocolHandler().resolve(parseInternalUrl("skill://deep-interview/auto-answer-uncertain.md")),
			).rejects.toThrow("File not found");
		});
	});

	it("does not make the ultragoal ai-slop-cleaner fragment reachable as a skill-relative internal URL asset", async () => {
		await withTempHome(async () => {
			const repoRoot = await makeTempRoot();
			await installDefaultGjcDefinitions({ targetRoot: path.join(repoRoot, ".gjc") });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enablePiProject: true,
				enablePiUser: false,
			});
			const ultragoal = skills.skills.find(skill => skill.name === "ultragoal" && skill.source === "native:project");
			if (!ultragoal) throw new Error("missing installed ultragoal skill");

			setActiveSkills([ultragoal]);
			await expect(
				new SkillProtocolHandler().resolve(parseInternalUrl("skill://ultragoal/ai-slop-cleaner.md")),
			).rejects.toThrow("File not found");
			await expect(new SkillProtocolHandler().resolve(parseInternalUrl("skill://ai-slop-cleaner"))).rejects.toThrow(
				"Unknown skill: ai-slop-cleaner",
			);
		});
	});
	it("prints skill inspection guidance for setup defaults without changing JSON output", async () => {
		const externalRoot = await makeTempRoot();
		const home = await makeTempRoot();
		const env = {
			...process.env,
			HOME: home,
			PI_NO_TITLE: "1",
			NO_COLOR: "1",
			FORCE_COLOR: undefined,
		};

		const installProc = Bun.spawn(
			[process.execPath, path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"), "setup", "defaults"],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const installStdout = await new Response(installProc.stdout).text();
		const installStderr = await new Response(installProc.stderr).text();
		expect(await installProc.exited).toBe(0);
		expect(installStderr).toBe("");
		expect(installStdout).toContain("gjc skills list");
		expect(installStdout).toContain("gjc skills read ralplan");

		const skippedProc = Bun.spawn(
			[process.execPath, path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"), "setup", "defaults"],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const skippedStdout = await new Response(skippedProc.stdout).text();
		const skippedStderr = await new Response(skippedProc.stderr).text();
		expect(await skippedProc.exited).toBe(0);
		expect(skippedStderr).toBe("");
		expect(skippedStdout).toContain("gjc skills list");
		expect(skippedStdout).toContain("gjc setup defaults --force");

		const jsonProc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"setup",
				"defaults",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const jsonStdout = await new Response(jsonProc.stdout).text();
		const jsonStderr = await new Response(jsonProc.stderr).text();
		expect(await jsonProc.exited).toBe(0);
		expect(jsonStderr).toBe("");
		expect(jsonStdout).not.toContain("gjc skills list");
		expect(JSON.parse(jsonStdout) as { skipped: number }).toMatchObject({ skipped: 13 });
	});
});

describe("bundled skills CLI", () => {
	it("reads embedded workflow skills from outside the repository without .gjc files", async () => {
		const externalRoot = await makeTempRoot();
		const proc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"skills",
				"read",
				"ultragoal",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: await makeTempRoot(),
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
					FORCE_COLOR: undefined,
				},
			},
		);
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;

		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		const parsed = JSON.parse(stdout) as { name: string; path: string; source: string; content: string };
		expect(parsed.name).toBe("ultragoal");
		expect(parsed.path).toBe("embedded:gjc/skills/ultragoal/SKILL.md");
		expect(parsed.source).toBe("bundled:default");
		expect(parsed.content).toContain("# Ultragoal");
	});

	it("lists exactly the embedded default workflow skills", async () => {
		const externalRoot = await makeTempRoot();
		const proc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"skills",
				"list",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: await makeTempRoot(),
					PI_NO_TITLE: "1",
					NO_COLOR: "1",
					FORCE_COLOR: undefined,
				},
			},
		);
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;

		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		const parsed = JSON.parse(stdout) as { skills: Array<{ name: string; path: string }> };
		expect(parsed.skills.map(skill => skill.name).sort()).toEqual([...DEFAULT_GJC_DEFINITION_NAMES].sort());
		expect(parsed.skills.every(skill => skill.path.startsWith("embedded:gjc/skills/"))).toBe(true);
		expect(parsed.skills.some(skill => skill.name === "auto-answer-uncertain")).toBe(false);
		expect(parsed.skills.some(skill => skill.name === "ai-slop-cleaner")).toBe(false);
	});

	it("does not expose embedded fragments through skills read", async () => {
		for (const fragmentName of ["auto-answer-uncertain", "lateral-review-panel", "ai-slop-cleaner"]) {
			const externalRoot = await makeTempRoot();
			const proc = Bun.spawn(
				[
					process.execPath,
					path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
					"skills",
					"read",
					fragmentName,
					"--json",
				],
				{
					cwd: externalRoot,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						HOME: await makeTempRoot(),
						PI_NO_TITLE: "1",
						NO_COLOR: "1",
						FORCE_COLOR: undefined,
					},
				},
			);
			const stdout = await new Response(proc.stdout).text();
			const stderr = await new Response(proc.stderr).text();
			const exitCode = await proc.exited;

			expect(exitCode).not.toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("unknown embedded skill");
		}
	});
});
