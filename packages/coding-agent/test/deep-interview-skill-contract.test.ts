import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const skillPath = join(dirname(fileURLToPath(import.meta.url)), "../src/defaults/gjc/skills/deep-interview/SKILL.md");

const skill = readFileSync(skillPath, "utf8");

function extractSection(content: string, sectionName: string): string {
	const sectionMatch = content.match(new RegExp(`<${sectionName}>\\n([\\s\\S]*?)\\n</${sectionName}>`));
	const sectionContent = sectionMatch?.[1];
	if (sectionContent === undefined) throw new Error(`missing <${sectionName}> section`);
	return sectionContent;
}

describe("deep-interview skill conflict-aware scoring contract", () => {
	it("documents the ambiguity-raising triggers and established facts", () => {
		expect(skill).toContain("A direct contradiction");
		expect(skill).toContain("B internal inconsistency");
		expect(skill).toContain("C low-quality/evasive");
		expect(skill).toContain("D scope expansion");
		expect(skill).toContain("established_facts");
	});

	it("documents bidirectional scoring mechanism A without a penalty term", () => {
		expect(skill).toMatch(/BIDIRECTIONAL/i);
		expect(skill).toMatch(/NON-MONOTONIC/i);
		expect(skill).toMatch(/mechanism A/i);
		expect(skill).toMatch(/no separate penalty term/i);
	});

	it("requires structured scorer output for conflict transitions", () => {
		expect(skill).toMatch(/Structured scorer output is required/i);
		expect(skill).toContain("affected_dimension");
		expect(skill).toContain("prior_ambiguity");
		expect(skill).toContain("new_ambiguity");
		expect(skill).toContain("contradicted_established_fact");
	});

	it("reports ambiguity direction and validates trigger transitions", () => {
		expect(skill).toContain("{prior_score}% -> {score}% {up|down|flat}");
		expect(skill).toMatch(/TRANSITION VALIDATION/i);
		expect(skill).toMatch(
			/trigger is present, the affected dimension must not improve and overall ambiguity must rise/i,
		);
	});

	it("documents convergence pacing as deferred", () => {
		expect(skill).toMatch(/Convergence Pacing deferral/i);
		expect(skill).toMatch(/min-round floor, score-drop cap, (confidence )?dampening/i);
		expect(skill).toMatch(/Bidirectional scoring is the pacing mechanism/i);
	});
});

describe("deep-interview simple-request escape hatch", () => {
	it("stops before interview state, Round 0, or spec writing when the request is already clear and small", () => {
		const doNotUseWhen = extractSection(skill, "Do_Not_Use_When");
		const steps = extractSection(skill, "Steps");
		const suitabilityGateIndex = steps.indexOf("## Phase 0.5: Suitability Gate");
		const initializeIndex = steps.indexOf("## Phase 1: Initialize");
		const roundZeroIndex = steps.indexOf("## Round 0: Topology Enumeration Gate");
		const executionBridgeIndex = steps.indexOf("## Phase 5: Execution Bridge");

		expect(doNotUseWhen).toMatch(/detailed,\s+specific request[\s\S]*execute directly/i);
		expect(doNotUseWhen).toMatch(/quick fix or single change[\s\S]*direct execution/i);
		expect(suitabilityGateIndex).toBeGreaterThanOrEqual(0);
		expect(suitabilityGateIndex).toBeLessThan(initializeIndex);
		expect(suitabilityGateIndex).toBeLessThan(roundZeroIndex);
		expect(suitabilityGateIndex).toBeLessThan(executionBridgeIndex);

		const suitabilityGate = steps.slice(suitabilityGateIndex, initializeIndex);
		expect(suitabilityGate).toMatch(/clear,\s+bounded,\s+low-risk/i);
		expect(suitabilityGate).toContain("gjc deep-interview read --json");
		expect(suitabilityGate).toContain("gjc deep-interview clear --force");
		expect(suitabilityGate).toMatch(/newly seeded empty interview/i);
		expect(suitabilityGate).toMatch(/no recorded `rounds`[\s\S]*no `spec_path`[\s\S]*no `handoff_from`/i);
		expect(suitabilityGate).toMatch(/If state already contains rounds[\s\S]*do not clear it/i);
		expect(suitabilityGate).toMatch(/Preserve the active interview/i);
		expect(suitabilityGate).toMatch(/do not initialize deep-interview state/i);
		expect(suitabilityGate).toMatch(/do not run Round 0/i);
		expect(suitabilityGate).toMatch(/do not write a pending-approval spec/i);
		expect(suitabilityGate).toMatch(/direct implementation/i);
	});
});

describe("deep-interview self-proofread output rule", () => {
	it("adds a silent, best-effort self-proofread rule in Execution_Policy", () => {
		expect(skill).toContain("one silent, best-effort self-proofread in the preserved session language");
		expect(skill).toContain("natural-language prose governed by");
		expect(skill).toContain("Apply it only to newly generated prose and never announce the proofreading");
	});

	it("covers generic error classes without language-specific special cases", () => {
		expect(skill).toContain("obvious spelling, spacing, grammar, inflection/particle, and word-choice errors");
		expect(skill).toContain("rather than special-casing any single language");
	});

	it("separates fixed-literal preservation from generated-prose proofreading", () => {
		expect(skill).toContain(
			"still apply the self-proofread to generated natural-language clauses or cells inside those structures",
		);
		expect(skill).toMatch(/Do not alter code blocks or identifiers/);
	});

	it("references the self-proofread at the four emission points", () => {
		expect(skill).toContain("Before emitting the prose lines in this announcement, apply the");
		expect(skill).toContain("apply the self-proofread once to new prose only");
		expect(skill).toContain(
			"apply the self-proofread once (DIPP-5) to narrative status text, generated prose cells, gaps, and next-target phrasing",
		);
		expect(skill).toContain(
			"Apply the self-proofread once (DIPP-5) to newly generated spec prose before persistence",
		);
	});

	it("adds a Final_Checklist item for the silent self-proofread", () => {
		expect(skill).toContain("was silently self-proofread once according to");
	});
});

describe("deep-interview implementation wording boundary", () => {
	it("treats English and Korean implementation wording as eventual target wording, not execution approval", () => {
		expect(skill).toContain('`implementation`, "implementation plan", Korean `구현`, or "구현 계획"');
		expect(skill).toContain("describing the eventual target, not permission to implement now");
		expect(skill).toContain("do not implement, edit/write code, launch implementation workers");
		expect(skill).toContain("start task/skill/ultragoal implementation");
	});

	it("states the deep-interview implementation boundary and required phase transition", () => {
		expect(skill).toContain(
			"I can interview for an implementation plan, but I won't implement during deep-interview.",
		);
		expect(skill).toContain("continue clarifying scope, risks, acceptance criteria, and unknowns");
		expect(skill).toContain("Implementation requires an explicit phase transition/approval after the interview");
		expect(skill).toContain("workflow phase must explicitly transition out of deep-interview");
		expect(skill).toContain("execution approval must be captured by a downstream execution path");
	});
});

describe("deep-interview ask clarification contract", () => {
	it("treats clarificationQuestion as a non-answer and re-asks without scoring", () => {
		expect(skill).toContain("clarificationQuestion");
		expect(skill).toContain("treat it as a non-answer about the displayed choices");
		expect(skill).toContain(
			"call `ask` again with the exact original question, options, and `deepInterview.*` metadata",
		);
		expect(skill).toContain("bypasses Step 2b′ auto-answer, Step 2b″ free-text refine, Step 2c ambiguity scoring");
		expect(skill).toContain("must not be recorded as a round answer");
	});
});

describe("deep-interview ouroboros ooo-interview parity port", () => {
	it("documents the continuation contract: ordinary answered rounds auto-continue without a generic approval ask (issue #4589)", () => {
		expect(skill).toMatch(/Step 2f: Check Continuation Contract/i);
		expect(skill).toMatch(/ordinary answered round NEVER asks for generic continuation approval/i);
		// The regression this pins: the retired tiered cadence asked
		// "Continue, or proceed with current clarity" after every ordinary round 4-15
		// (and 16+), turning the ambiguity gate into per-answer consent friction.
		expect(skill).not.toMatch(/ask to continue/i);
		expect(skill).not.toMatch(/Continue, or proceed with current clarity/i);
		expect(skill).not.toMatch(/Rounds 4-15/i);
		expect(skill).not.toMatch(/diminishing-returns warning/);

		const steps = extractSection(skill, "Steps");
		const continuationIndex = steps.indexOf("### Step 2f: Check Continuation Contract");
		expect(continuationIndex).toBeGreaterThanOrEqual(0);
		const continuation = steps.slice(continuationIndex, steps.indexOf("## Phase 3:"));
		// All four legitimate terminal conditions are documented.
		expect(continuation).toMatch(/Threshold \+ closure gates/);
		expect(continuation).toMatch(/ambiguity ≤ the resolved threshold/);
		expect(continuation).toMatch(/Explicit user exit/);
		expect(continuation).toMatch(/Invocation\/resume suitability ambiguity only/);
		expect(continuation).toMatch(/Bounded continuation safety recovery/);
		// The resume choice is invocation-boundary-only and never re-asked mid-interview.
		expect(continuation).toMatch(/never re-asked inside an active interview/);
		// Hard cancellation and early proceed stay distinct exit-intent classes.
		expect(continuation).toMatch(/Hard cancellation/);
		expect(continuation).toMatch(/stops immediately at any round/);
		expect(continuation).toMatch(/Never turn a hard cancellation into a clarifying question/);
		expect(continuation).toMatch(/Early proceed/);
		expect(continuation).toMatch(/ends the interview at any round \(no minimum round\)/);
		expect(continuation).toMatch(/do not treat that early-proceed intent as a hard cancellation/);
		// The retired pre-round-3 guard must not come back.
		expect(skill).not.toMatch(/Before round 3, ask one targeted clarifying question/);
		expect(skill).not.toMatch(/round[- ]3\+/i);
		// Passive exit control is preserved with the two intent classes kept distinct.
		expect(continuation).toMatch(/any answer, option, or free-text reply can carry an exit intent/);
		expect(continuation).toMatch(/Hard cancellations are honored immediately/);
	});

	it("keeps the hard cap and explicit early-exit controls after retiring the tiered cadence (issue #4589)", () => {
		expect(skill).toContain("Round 100");
		expect(skill).toMatch(/Hard cap at 100 rounds/i);
		expect(skill).toMatch(/Early exit \(any round, standing option\)/i);
		expect(skill).toMatch(/User says "stop", "cancel", "abort"/i);
		expect(skill).toMatch(
			/stop immediately, save state for resume \(no spec; distinct from the early-exit option\)/i,
		);
	});

	it("offers a standing 'enough' option on every interview-round ask from round 1, regardless of ambiguity", () => {
		const steps = extractSection(skill, "Steps");
		const askStep = steps.slice(
			steps.indexOf("### Step 2b: Ask the Question"),
			steps.indexOf("### Step 2b′: Auto-Answer Opted-Out Questions"),
		);
		expect(askStep).toContain("**Standing early-exit option (every interview round, from round 1).**");
		expect(askStep).toContain(
			"MUST list, as its final option, `This is enough — stop at current ambiguity ({score}%)`",
		);
		expect(askStep).toMatch(/regardless of the ambiguity score or round number/);
		expect(askStep).toMatch(/never mark it as the recommended option/);
		// Gates that are not interview rounds keep their own fixed option sets.
		expect(askStep).toMatch(
			/not offered on the Round 0 topology gate, the Phase 4b Restate gate, the auto-answer threshold-crossing confirmation, or the Phase 5 execution gate/,
		);
		// Selecting it is an early proceed: recorded, warned, then crystallized.
		expect(askStep).toMatch(/not a round answer and not a hard cancellation/);
		expect(askStep).toContain('"exit_reason":"user_enough"');
		expect(askStep).toContain('"exit_ambiguity":<current_ambiguity>');
		expect(askStep).toContain("Current ambiguity is {score}% (threshold: <resolvedThresholdPercent>)");
		expect(askStep).toMatch(/Do not follow it with a generic "continue anyway\?" ask/);
		expect(askStep).toMatch(/Continue to Phase 4 crystallization as usual/);
		expect(askStep).toMatch(/never rewrites `threshold`, `current_ambiguity`, or round scores/);
	});

	it("crystallizes a user early exit with residual risks instead of closure follow-up questions", () => {
		const steps = extractSection(skill, "Steps");
		const phase4 = steps.slice(
			steps.indexOf("## Phase 4: Crystallize Spec"),
			steps.indexOf("## Phase 5: Execution Bridge"),
		);
		expect(phase4).toContain('**User early exit (`exit_reason: "user_enough"`).**');
		expect(phase4).toMatch(/recorded as a residual risk for the spec instead of becoming another follow-up question/);
		expect(phase4).toMatch(/The 4b Restate gate still runs/);
		expect(phase4).toContain('"exit_reason":null');
		expect(phase4).toContain("- Exit Reason: {threshold_met | user_enough | hard_cap}");
		expect(phase4).toContain("- Ambiguity at Exit:");
		expect(phase4).toContain("## Residual Risks");
	});

	it("requires residual risks whenever closure-audit gaps are found, not just when threshold-exceeded and user exits early", () => {
		const residualRisksIndex = skill.indexOf("## Residual Risks");
		const interviewTranscriptIndex = skill.indexOf("## Interview Transcript");
		const residualRisksSection = skill.slice(residualRisksIndex, interviewTranscriptIndex);
		// Should mention closure-audit gaps as the trigger
		expect(residualRisksSection).toContain("closure-audit gap");
		// Should NOT require residual risks only when both conditions are met simultaneously:
		// "Exit Reason is user_enough or hard_cap AND ambiguity above threshold"
		// Instead, it should require residual risks whenever closure-audit gaps are found
		expect(residualRisksSection).not.toContain("and ambiguity was above the threshold");
	});

	it("documents advisory fanout lanes distinct from the milestone panel (feature C)", () => {
		expect(skill).toMatch(/advisory fanout/i);
		expect(skill).toMatch(/distinct from the milestone panel/i);
		for (const lane of [
			"code_context",
			"web_context",
			"ambiguity_contrarian",
			"answer_simplifier",
			"architecture_implications",
		])
			expect(skill).toContain(lane);
	});

	it("documents the confused_terms/references non-behavioral contract (feature A)", () => {
		expect(skill).toContain("confused_terms");
		expect(skill).toContain("references");
		expect(skill).toMatch(/MUST NOT alter the first question/i);
		expect(skill).toMatch(/never auto-fetched/i);
	});

	it("documents the FREETEXT_FIELDS allowlist + input size caps (feature D)", () => {
		expect(skill).toContain("FREETEXT_FIELDS");
		expect(skill).toMatch(/shell metacharacters/i);
		expect(skill).toMatch(/50,000/);
		expect(skill).toMatch(/10,000/);
		expect(skill).toMatch(/character-count/i);
	});
});

describe("deep-interview nonempty Other contract (#8101)", () => {
	it("explains non-answers, applies corrections, and progresses substantive answers without changing clarification handling", () => {
		const steps = extractSection(skill, "Steps");
		const askStep = steps.slice(steps.indexOf("### Step 2b: Ask the Question"), steps.indexOf("### Step 2b′:"));
		expect(askStep).toContain("Classify the meaning of free text");
		expect(askStep).toMatch(
			/Question or objection[\s\S]*explain it briefly in visible prose[\s\S]*rephrase the same pending decision/,
		);
		expect(askStep).toContain(
			"Do not auto-answer, refine, score, report progress, or advance the interview for this non-answer",
		);
		expect(askStep).toContain("any runtime-recorded answered shell remains unscored");
		expect(askStep).toContain("apply the actual correction");
		expect(askStep).toContain("do not ask the user to repeat correction text already supplied");
		expect(askStep).toMatch(
			/Substantive interview answer[\s\S]*Refine when required, then score and continue normally/,
		);
		expect(askStep).toContain("exact original question, options, and `deepInterview.*` metadata");
		expect(askStep).toContain("it must not be recorded as a round answer");
		expect(askStep).toContain("preserve empty/cancelled input handling");
		expect(askStep).toContain("do not invent an answer, correction, or confirmation from empty input");
	});

	it("requires listed gate confirmation even for typed assent and handles Refine corrections without repetition", () => {
		const steps = extractSection(skill, "Steps");
		const topology = steps.slice(steps.indexOf("## Round 0:"), steps.indexOf("### Step 2a:"));
		expect(topology).toContain("For Round 0 and intent-review gates");
		expect(topology).toContain("Explain that only selecting a listed confirmation option can confirm the gate");
		expect(topology).toContain("typed assent such as `yes` through Other does not confirm it");
		expect(topology).toContain("Round 0 requires a listed `confirmation_options` selection");
		expect(topology).toContain("intent review requires a listed `approval_options` selection");
		const refine = steps.slice(steps.indexOf("### Step 2b″:"), steps.indexOf("### Step 2c:"));
		expect(refine).toContain("For nonempty Other input, apply Step 2b first");
		expect(refine).toContain("fold supplied corrections into the structured interpretation before re-confirming");
		expect(refine).toContain("selects an adjustment option without supplying the missing text");
	});
});

describe("deep-interview invocation arguments contract", () => {
	it("refers to the loader-appended user request without an unresolved placeholder", () => {
		expect(skill).toContain("the appended `User:` request");
		expect(skill).not.toContain("{{ARGUMENTS}}");
	});
});

describe("deep-interview threshold discoverability at kickoff (#7316)", () => {
	it("tells the user how to change the threshold in a way that matches the threshold source", () => {
		expect(skill).toContain("> <thresholdChangeLine>");
		expect(skill).toContain(
			"- `default`, `flag:--quick`, `flag:--standard`, or `flag:--deep`: `To change the target: start with --quick (60%), --standard (50%), --deep (35%), or --threshold <n> (for example /skill:deep-interview --quick <idea>), or save gjc.deepInterview.ambiguityThreshold in .gjc/config.yml.`",
		);
		// A configured value beats the mode flags, so the config-path wording must not advertise them as overrides.
		expect(skill).toContain(
			"- a config file path: `To change the target: edit gjc.deepInterview.ambiguityThreshold in <resolvedThresholdSource>, or start with --threshold <n>. --quick/--standard/--deep do not override a configured value.`",
		);
		expect(skill).toContain(
			"- `flag:--threshold` or any other source: `To change the target: start with a different --threshold <n>.`",
		);
		// An active interview keeps its seeded threshold on resume, so the advice must point at a new interview.
		expect(skill).toContain(
			"`This applies to a new interview: run /new, then /skill:deep-interview with the new setting.`",
		);
		expect(skill).toContain("To use it, run /new, then /skill:deep-interview --<mode> <idea>.");
	});

	it("suggests a mode only for unconfigured runs without changing the threshold or asking", () => {
		expect(skill).toContain("> <thresholdRecommendationLine>");
		expect(skill).toMatch(
			/`<thresholdRecommendationLine>` is emitted only when `<resolvedThresholdSource>` is exactly `default`/,
		);
		expect(skill).toMatch(/advisory only: never change `<resolvedThreshold>` or its source/);
		expect(skill).toMatch(/never add an extra `ask` for it/);
	});

	it("pins the threshold source strings to the native runtime values", () => {
		expect(skill).toMatch(/`flag:--threshold` for an explicit `--threshold`/);
		expect(skill).toMatch(/`flag:--quick` \/ `flag:--standard` \/ `flag:--deep` for a resolution flag/);
		expect(skill).toMatch(/exactly `default` when nothing chose a value/);
	});
});
