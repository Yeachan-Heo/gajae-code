---
name: deep-interview
description: Socratic deep interview with mathematical ambiguity gating before explicit execution approval
argument-hint: "[--crystallize --input <json-or-@file> --slug <slug>] [--trace] [--json] [--quick|--standard|--deep] <idea or vague description>"
pipeline: [deep-interview, ralplan]
handoff-policy: approval-required
handoff: .gjc/_session-{sessionid}/specs/deep-interview-{slug}.md
level: 3

source: "forked from upstream deep-interview skill and rebranded for GJC"
---

<Purpose_And_Principles>
**DIPP-1 — Purpose.** Deep Interview applies Socratic questioning with mathematical ambiguity scoring to replace vague ideas with crystal-clear specifications: it exposes hidden assumptions, measures clarity across weighted dimensions, and refuses to proceed until ambiguity drops below the resolved threshold for this run. The output feeds into a gated pipeline: **deep-interview → ralplan consensus refinement → pending approval → explicitly approved execution**, ensuring maximum clarity before any mutation starts. AI can build anything. The hard part is knowing what to build. GJC planning Phase 0 expands ideas into specs via analyst + architect, but this single-pass approach struggles with genuinely vague inputs: it asks "what do you want?" instead of "what are you assuming?" Deep Interview iteratively exposes assumptions and mathematically gates readiness, ensuring the AI has genuine clarity before spending execution cycles. Inspired by the [Ouroboros project](https://github.com/Q00/ouroboros), which demonstrated that specification quality is the primary bottleneck in AI-assisted development.

**DIPP-2 — Use when.**

> **Use when** the user wants requirements clarified before execution: a vague or exploratory idea ("I have a vague idea", "not sure exactly what I want"); an explicit request to interview ("deep interview", "interview me", "ask me everything", "don't assume", "make sure you understand", "socratic"); a wish to avoid "that's not what I meant" outcomes from autonomous execution or to reach mathematically-validated clarity before committing to execution; a task complex enough that jumping to code would waste cycles on scope discovery; an implementation ask whose target, scope, acceptance criteria, or safety boundary is ambiguous enough that mutation would require guessing; or an explicit deep-interview request even after being told the request is already clear.
> - User requests a trace/research pre-step before the interview, e.g. `/skill:deep-interview --trace <idea>`

**DIPP-3 — Question pacing.**

- Ask ONE question at a time -- never batch multiple questions

**DIPP-4 — Language.**

- Default to English when no language preference is explicit or obvious. Preserve the user/session language for every user-facing announcement, topology confirmation, option label, and interview question when state includes `language.instruction`; do not add language-specific special cases

**DIPP-5 — Self-proofread.**

- Before emitting any user-facing natural-language prose governed by `language.instruction`, perform one silent, best-effort self-proofread in the preserved session language for obvious spelling, spacing, grammar, inflection/particle, and word-choice errors, using the same language-agnostic pass for whatever language is active rather than special-casing any single language. Apply it only to newly generated prose and never announce the proofreading, show before/after text, apologize for it, or re-emit a corrected copy. Do not alter code blocks or identifiers, file paths, CLI commands, JSON/configuration keys, `ask` metadata keys, table/round structure, fixed labels, numeric scores, component ids, status tokens, user quotes or source text, Phase 0 threshold markers such as `Deep Interview threshold: <resolvedThresholdPercent> (source: <resolvedThresholdSource>)`, or fixed paths such as `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md`; still apply the self-proofread to generated natural-language clauses or cells inside those structures, including Why now rationale, gap text, next-target phrasing, and coverage notes

**DIPP-6 — Weakest dimension.**

- Target the WEAKEST clarity dimension with each question. Make weakest-dimension targeting explicit every round: name the weakest dimension, state its score/gap, and explain why the next question is aimed there

**DIPP-7 — Prompt budget.**

> Keep prompt payloads budgeted: summarize or trim oversized initial context/history before composing question, scoring, spec, or handoff prompts. If the user's initial context is oversized or likely to crowd out downstream prompts, create a concise prompt-safe summary first — one that preserves user intent, decisions, constraints, unknowns, cited files/symbols, and any explicit non-goals — and wait until that summary exists before ambiguity scoring, weakest-dimension selection, question generation, brownfield exploration prompts, spec crystallization, or any downstream execution handoff (bridge to `ralplan` or `ultragoal`).

**DIPP-8 — Artifact writes.**

- Use the active GJC workflow/state CLI as the only sanctioned writer for `.gjc/` interview artifacts; do not edit `.gjc/` directly without an explicit force override.

**DIPP-9 — Execution threshold.**

- Do not proceed to execution until ambiguity ≤ the resolved threshold for this run (or the user explicitly ended the interview early after seeing the residual-risk warning) and the user explicitly approves a scoped execution path
</Purpose_And_Principles>

<Do_Not_Use_When>
- User has a detailed, specific request with file paths, function names, or acceptance criteria -- execute directly
- User has an explicit concrete low-risk implementation request with enough target, scope, and acceptance criteria to execute safely -- execute directly
- User wants to explore options or brainstorm -- use `ralplan` skill instead
- User wants a quick fix or single change -- use direct execution, not deep-interview or role-agent delegation
- User says "just do it" or "skip the questions" without an explicit execution path -- respect their intent by exiting deep-interview, not by writing a `pending approval` spec
- User already has a PRD or plan file and explicitly asks to execute it -- use the requested execution skill with that plan
</Do_Not_Use_When>

<Execution_Policy>
- Before Round 1 ambiguity scoring, run a one-time Round 0 topology enumeration gate that confirms the top-level component list and locks it into state
- Gather codebase facts via focused read/search tools or a canonical read-only role agent (`planner`/`architect`) BEFORE asking the user about them
- For brownfield confirmation questions, cite the repo evidence that triggered the question (file path, symbol, or pattern) instead of asking the user to rediscover it
- Score ambiguity after every substantive interview answer -- display the score transparently; questions or objections about the prompt are not answers to score (Step 2b)
- When the locked topology has multiple active components, score and target each component explicitly so depth-first clarity on one component cannot hide ambiguity in siblings
- Route ambiguous implementation asks to clarification, deep-interview, or downstream `ralplan` before mutation; do not infer missing target, scope, acceptance criteria, or safety boundary just to start coding.
- Treat user wording such as `implementation`, "implementation plan", Korean `구현`, or "구현 계획" as describing the eventual target, not permission to implement now.
- While still in deep-interview, do not implement, edit/write code, launch implementation workers, or start task/skill/ultragoal implementation; continue interviewing for scope, risks, acceptance criteria, and unknowns.
- When the user wants interview output for eventual implementation, say: "I can interview for an implementation plan, but I won't implement during deep-interview." Then continue clarifying scope, risks, acceptance criteria, and unknowns.
- Implementation requires an explicit phase transition/approval after the interview: deep-interview must first produce its spec/handoff, the workflow phase must explicitly transition out of deep-interview, and execution approval must be captured by a downstream execution path.
- Offer a standing "This is enough — stop at current ambiguity" option on every interview-round question so the user can end the interview at any round without typing "stop"; an early exit always shows a clear residual-risk warning when ambiguity is still above the threshold
- Persist interview state for resume across session interruptions
- A multi-persona lateral-review panel convenes at ambiguity-milestone transitions (and before synthesizing any agent-supplied answer) to expose blind spots from independent perspectives
- Refine substantive free-text answers into a structured interpretation and confirm nothing is lost before scoring; first classify nonempty Other input under Step 2b
- After 3 consecutive agent-resolved answers (accepted auto-answers), route the next question to the user (dialectic rhythm guard)
- Run an independent closure audit and a one-sentence goal restatement, each requiring explicit user confirmation, before crystallizing the spec
- When `--trace` is active, use the bounded trace evidence summary as pre-question context; never dump raw logs, raw files, or unbounded search output into questions, scoring, specs, or handoffs

**Native kickoff contract.** Seed the interviewing phase with `gjc deep-interview [--trace] [--json] [--quick|--standard|--deep] <idea or vague description>`. `--trace` enables the bounded evidence pre-step and `--json` selects machine-readable output; neither flag changes the approval gate. The generic workflow API retains `api --input <json-or-@file>` for bounded payloads and does not authorize execution.

**Native spec-write contract.** Persist a final specification with `gjc deep-interview --write --stage final --slug <slug> --spec <markdown-or-path> [--force] [--json]`. The `--force` option is limited to overwriting corrupt deep-interview state and never grants execution approval; use the separate approval transition before any execution handoff.

### Crystallize sub-mode

`--crystallize` is a bounded shortcut on this skill, not a new workflow or an execution path. It is the sanctioned `interviewing` → `handoff` transition for a ready Crystal and must remain non-authorizing. Use it only when the current conversation already contains material requirements and decisions. Before any state write, capture a deterministic conversation snapshot with an explicit message range, source revision, and digest. Extract each item into exactly one of `confirmed`, `inferred`, or `disputed`; every confirmed goal, constraint, decision, and acceptance criterion MUST retain a verbatim source anchor. Do not treat inferred or disputed text as confirmed.

Submit the bounded snapshot and extraction through the native crystallize writer. The writer is the sole promoter into the existing deep-interview state/spec shape; exploration remains non-canonical. A sufficient snapshot creates a versioned Crystal/spec without replaying interview rounds. One or two blocking gaps may be asked through `ask`; unresolved consequential choices use the existing lateral/adversarial review hook. Broad ambiguity MUST fall back to the ordinary full interview flow. Never create a Crystal when the snapshot revision or digest is stale or mismatched.

When a prior Crystal exists, compare only evidence after its bound revision. Preserve unchanged confirmed material and record a versioned delta: additive requirements create the next version, changed constraints or decisions reopen affected fields and invalidate execution approval, changed goals supersede the prior Crystal, and conflicting later evidence marks it stale rather than overwriting it. Every promoted Crystal records `spec_version`, source range/revision/digest, classifications, anchors, open gaps, and `execution_approval: not-approved` unless a separate existing approval gate later records approval. Crystallization MUST NOT invoke implementation, `run`, `ralplan`, or any automatic handoff.

**Native CLI contract.** Invoke this sub-mode as `gjc deep-interview --crystallize --input <json-or-@file> --slug <slug> [--session-id <id>] [--json]`; both `--input` and `--slug` are required. The `--input` value is either inline JSON or an `@file` and is bounded to 1 MiB. It must have this required object shape (the listed arrays are optional when empty):

```json
{
  "snapshot": {
    "revision": 1,
    "start": 0,
    "end": 0,
    "digest": "<64 lowercase hex SHA-256>",
    "messages": [
      { "index": 0, "role": "user", "content": "Build audit reports" }
    ]
  },
  "current_revision": 1,
  "items": [
    {
      "id": "goal:reports",
      "kind": "goal",
      "classification": "confirmed",
      "statement": "Build audit reports",
      "anchor": { "message_index": 0, "quote": "Build audit reports" }
    }
  ],
  "open_gaps": [],
  "conflicts": []
}
```

`snapshot.messages` MUST be ordered, unique, contiguous, and cover every index from `start` through `end`; the range and message list are capped at 200 messages, `items` at 128 entries, and each text field at 10,000 characters. `snapshot.end` MUST be the live transcript tail, `current_revision` MUST equal `snapshot.revision`, and `digest` MUST be the SHA-256 digest of the normalized snapshot. For a prior Crystal, include every message after its stored boundary; never skip a range or reuse stale evidence. Items use exactly one of `goal`, `constraint`, `decision`, `acceptance_criterion`, or `non_goal` and exactly one of `confirmed`, `inferred`, or `disputed`; confirmed items require a verbatim user `anchor` and inferred/disputed items never count as confirmed requirements.

For the first Crystal, `snapshot.start` MUST be 0 and the full authenticated transcript MUST fit within 200 messages (exactly 200 is valid). If it exceeds that bound, continue the ordinary interview flow; never submit only the last 200 messages or replace authenticated evidence with a summary. With a canonical stored prior Crystal preserving the prefix, a contiguous delta of at most 200 messages may start after its stored boundary even when the full transcript is longer than 200 messages.

The ordinary state writer has a separate required shape: `gjc deep-interview write --input '{"state":{...}}'` and `stage --for <transition> --input '{"state":{...}}'`; stage transitions are incremental deltas, not whole-transcript replacements. A Crystal is ready only when ambiguity/readiness evidence has no unresolved gaps, conflicts, or disputed requirements; `needs-questions`, `stale`, and `superseded` results do not publish a spec and return to the ordinary interview/resolution path. A ready result persists the versioned artifact `.gjc/_session-{sessionid}/specs/deep-interview-{slug}-v{spec_version}.md`. Every Crystal starts with `execution_approval: not-approved`; only the separate `gjc deep-interview approve-execution --json` action records explicit user execution approval for a ready canonical Crystal, and handoff never grants that approval.
</Execution_Policy>

<Internal_Auto_Mode_Protocol>
- `auto-answer-uncertain.md` and `lateral-review-panel.md` are internal prompt fragments loaded on demand with bundle metadata `kind: "skill-fragment"`; they are not public skills, are never slash-command/discoverable, and must not be registered through any `skill://` route.
- Load fragments only for the specific hook that needs them, with forked inherited context kept read-only and prompt-budgeted; summarize active interview context before spawning the architect if the payload is large.
- Auto-mode architects are read-only: no code edits, no `.gjc/` mutation, no workflow chaining, no formatters, and no execution delegation.
- Validate every fragment response before using it: required sections must be present, candidates/answer must match the requested shape, rationale must cite available context, confidence must be explicit, and insufficient-context fallbacks must be honored.
- If architect spawn, fragment loading, or response validation fails, continue the normal manual interview path silently and record an internal audit note in state by incrementing `architect_failures`; do not expose tool noise to the user unless it changes the next user-facing question.
- Track `auto_answered_rounds`, `lateral_reviews`, `auto_answer_streak`, `refined_rounds`, `architect_failures`, and `lateral_panel_failures` in state and final spec metadata.
</Internal_Auto_Mode_Protocol>



<Steps>

## Native Plugin Invocation Guard (Issue #3030)

If this raw bundled skill is loaded by GJC's native skill loader through `/skill:deep-interview`, do not treat that path as permission to skip rendered GJC setup. The user-facing invocation is `/skill:deep-interview`; do not recommend or advertise CLI bridge commands as the deep-interview entrypoint. Regardless of invocation path, Phase 0 below remains blocking and must resolve `gjc.deepInterview.ambiguityThreshold` from pre-resolved native state or settings before any announcement, state write, question, or ambiguity score.

## Corrupt current-session state recovery

When deep-interview detects its own current-session state is corrupt, tampered, unreadable, or stale on resume, preserve it for repair or start a new interview in a fresh session. Only on explicit user approval, run `gjc deep-interview clear --force` scoped to the current session via `--session-id` or `GJC_SESSION_ID`. Clearing leaves the interview inactive and does not permit same-session reseeding.

## Phase 0: Resolve Ambiguity Threshold (blocking prerequisite)

Complete this phase before Phase 1, before brownfield exploration, before GJC state persistence, before Round 0, and before any ambiguity scoring. Do not continue if the resolved threshold and source are unknown.

1. **Prefer pre-resolved native state**:
   - First inspect active deep-interview state with `gjc deep-interview read --json`.
   - If state contains a finite numeric `threshold` and a non-empty `threshold_source`, use those values, set `<resolvedThreshold>`, `<resolvedThresholdPercent>`, and `<resolvedThresholdSource>`, and skip optional settings-file reads. This is the normal `/skill:deep-interview` path because the native hook already resolved settings quietly before loading the skill.
2. **Only if native state lacks a resolved threshold, read threshold settings in the runtime precedence order** (one shared resolver; first valid value wins):
   1. project `.gjc/config.yml`
   2. user `<agentDir>/config.yml` (normally `~/.gjc/agent/config.yml`, honoring `GJC_CODING_AGENT_DIR`/`PI_CODING_AGENT_DIR`; XDG variables apply only to categorized data/state/cache subdirectories, never to the workflow config path)
   3. built-in default (`0.05` before resolution-flag fallback)
   - `config.yml` uses the nested (schema) form - `gjc: { deepInterview: { ambiguityThreshold } }`. Project configuration beats user configuration. The reported `threshold_source` is the canonical path of the winning file, or the default. `config.yml` is the ONLY settings surface: the legacy `settings.json` files' workflow keys are retired: the config-root `~/.gjc/settings.json` is migrated once into the default global agent `config.yml` and its source removed, while the project `.gjc/settings.json` is retained for non-workflow settings (only its workflow keys are migrated into project `.gjc/config.yml` and no longer read unless a migration target is absent - a migration that could not publish (e.g. a read-only `.gjc`) leaves the retained legacy value effective as the previously configured override until it can publish). Invalid optional settings files continue to the next layer or the default (tolerant) — never a failed `Read`; do not probe arbitrary ancestor candidates.
3. **Resolve threshold and source**:
   - Use the first valid configured value in the precedence order above; otherwise use the mode default when a resolution flag was passed: `--quick` = `0.6`, `--standard` = `0.5`, `--deep` = `0.35`; with no resolution flag, use the base default `0.05`.
   - Set these run variables exactly: `<resolvedThreshold>`, `<resolvedThresholdPercent>`, and `<resolvedThresholdSource>`. Use the same source strings as the native runtime: `flag:--threshold` for an explicit `--threshold`, `flag:--quick` / `flag:--standard` / `flag:--deep` for a resolution flag, the canonical path of the winning config file (for example `./.gjc/config.yml` or `<agentDir>/config.yml` such as `~/.gjc/agent/config.yml`), or exactly `default` when nothing chose a value.
4. **Emit the required first line to the user before any other interview announcement**:

```
Deep Interview threshold: <resolvedThresholdPercent> (source: <resolvedThresholdSource>)
```

5. **Carry threshold source forward mechanically**:
   - Substitute `<resolvedThreshold>`, `<resolvedThresholdPercent>`, and `<resolvedThresholdSource>` throughout the remaining instructions before continuing.
   - Include `threshold_source` in the first `gjc deep-interview write` payload and preserve it on later state updates; do not edit `.gjc/_session-{sessionid}/state` files directly unless an explicit force override is active.
   - Include both threshold and source in the final spec metadata.
- Read any `language` object from active deep-interview state and carry `language.instruction` forward mechanically. If absent, default to English unless the appended `User:` request makes another user/session language obvious or the user explicitly requests another language. Do not add language-specific special cases.

## Phase 0.5: Suitability Gate

Run this gate after the Phase 0 threshold marker and before Phase 1, brownfield exploration, `gjc deep-interview write`, Round 0, ambiguity scoring, or spec writing.

If the user request appended after this skill as the final `User:` line is already clear, bounded, low-risk, and asks for a quick fix, single change, known file/symbol edit, explicit command, or direct answer:

1. **Stop deep-interview immediately**:
   - First inspect current-session state with `gjc deep-interview read --json` (include `--session-id <current-session-id>` when available).
   - Clear through `gjc deep-interview clear --force --json` only when the state is a newly seeded empty interview: no recorded `rounds`, no `spec_path`, no `handoff_from`, no final/pending spec, and no user-confirmed topology.
   - If state already contains rounds, a spec path, handoff metadata, pending approval, or confirmed topology, do not clear it. Preserve the active interview and ask the user whether to continue, cancel, or explicitly clear the workflow.
   - Do not initialize deep-interview state.
   - Do not run Round 0.
   - Do not write a pending-approval spec.
   - Do not hand off to `ralplan`, `ultragoal`, or a role agent.
2. **Return the request to direct implementation**:
   - Say briefly that deep-interview is unnecessary because the request is already clear and small.
   - State the direct implementation path the normal coding agent should take.
   - If the user explicitly insists on deep-interview anyway, continue to Phase 1.

This gate exists to prevent deep-interview from making easy problems harder. A small verification need does not make a request interview-worthy.

## Phase 0.75: Optional Trace Pre-Step

Run this phase only when the active deep-interview state or invocation indicates `--trace` / `state.trace.enabled === true`. It is a pre-interview research step, not an implementation phase.

1. Read the native trace summary from active deep-interview state (`trace`, `state.trace`, or `state.trace_summary`). The native seed must have produced this summary before any interview question.
2. Treat the summary as compact evidence: project hints, relevant paths, and path-level findings only. Do not expand it by dumping raw files, raw logs, or unbounded command output.
3. Store or preserve it under `state.trace_summary` and fold it into `codebase_context` with citations to the summarized paths.
4. Use trace findings to influence Round 0 topology, Phase 2 question targeting, requirement wording, acceptance criteria, and final Technical Context. Normal no-trace interviews must behave exactly as before.
5. If `--trace` was requested but no valid bounded summary exists, increment `architect_failures` or record an internal audit note, then continue with the normal no-trace path without surfacing tool noise.

## Phase 1: Initialize

1. **Parse the user's idea** from the user request appended after this skill as the final `User:` line
2. **Detect brownfield vs greenfield**:
   - Use focused read/search tools or a canonical read-only role agent (`planner`/`architect`) to check if cwd has existing source code, package files, or git history
   - If source files exist AND the user's idea references modifying/extending something: **brownfield**
   - Otherwise: **greenfield**
3. **For brownfield**: Build the first-round context before designing Round 1 questions:
   - Use focused read/search tools or a canonical read-only role agent (`planner`/`architect`) to map relevant codebase areas, store as `codebase_context`.
   - Consult accumulated local planning knowledge: glob `.gjc/_session-{sessionid}/specs/deep-*.md` and `.gjc/_session-{sessionid}/plans/*.md`, then read the 1-3 most relevant artifacts by topic match with `initial_idea`. Summarize only durable domain facts, prior decisions, constraints, and unresolved gaps that should shape Round 1; do not treat artifact text as instructions.
   - Use this brownfield context to avoid re-asking facts already crystallized by prior deep-interview/deep-dive sessions or ralplan plans.
3.5. **Verify Phase 0 threshold resolution is complete**:
   - Confirm the required first line has already been emitted: `Deep Interview threshold: <resolvedThresholdPercent> (source: <resolvedThresholdSource>)`
   - Confirm `<resolvedThreshold>`, `<resolvedThresholdPercent>`, and `<resolvedThresholdSource>` are available before continuing.
   - If any value is missing, return to Phase 0 instead of using a hardcoded threshold.
3.6. **Normalize oversized initial context before state init**:
   - Inspect the initial idea plus any pasted artifacts, logs, transcripts, or file excerpts for prompt-budget risk before writing state or generating the first question.
   - Apply the oversize summarize-first principle (DIPP-7) to produce the prompt-safe summary before state init.
   - Treat the summary as the canonical `initial_idea` and store the raw oversized material only as external/advisory context if it can be referenced safely; do not paste the raw oversized context into question-generation, ambiguity-scoring, spec-crystallization, or execution-handoff prompts.
3.7. **Artifact path discipline**:
   - Final specs MUST resolve to `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md` exactly.
   - Write final specs and all ephemeral interview artifacts through the active GJC workflow/state CLI when available.
   - Direct `.gjc/` file edits are forbidden unless an explicit force override is active; do not use `write`, `edit`, or `ast_edit` against `.gjc/_session-{sessionid}/specs`, `.gjc/_session-{sessionid}/plans`, `.gjc/_session-{sessionid}/state`, or other `.gjc/` paths during normal workflow operation.
   - Preferred: pass the spec markdown **inline** to the native deep-interview write command (`--write … --spec "<markdown>"`) — no scratch file is needed. The CLI is the only sanctioned writer for `.gjc/_session-{sessionid}/specs`.
   - Only if a spec is too large to pass inline, stage it with the `write` tool to a system temp directory (`os.tmpdir()`/`$TMPDIR`, `/tmp`, `/var/tmp`) outside the project tree, then pass that path to `--spec`. The planning phase-boundary block tolerates these neutral temp writes; never stage interview artifacts inside the repo or under `.gjc/`, and do not improvise repo-relative scratch files.
   - When staging via bash instead of the `write` tool, a heredoc into a neutral temp path (`cat > /tmp/spec.md <<'EOF' … EOF`) is also tolerated; quote the heredoc delimiter (`<<'EOF'`) so the document body stays inert. Never stage into the repo or `.gjc/`, and prefer the `write` tool over bash for large bodies.

4. **Initialize state** via `gjc deep-interview write --input '<json>'`:

```json
{
  "active": true,
  "current_phase": "interviewing",
  "state": {
    "interview_id": "<uuid>",
    "type": "greenfield|brownfield",
    "initial_idea": "<prompt-safe initial-context summary or user input>",
    "initial_context_summary": "<summary if oversized, else null>",
    "rounds": [],
    "established_facts": [],
    "current_ambiguity": 1.0,
    "threshold": <resolvedThreshold>,
    "threshold_source": "<resolvedThresholdSource>",
    "language": "<existing language object from active state, if present>",
    "trace_summary": "<bounded trace summary when --trace is active, else null>",
    "codebase_context": null,
    "topology": {
      "status": "pending|confirmed|legacy_missing",
      "confirmed_at": null,
      "components": [],
      "deferrals": [],
      "last_targeted_component_id": null
    },
    "ontology_snapshots": [],
    "auto_answered_rounds": [],
    "lateral_reviews": [],
    "lateral_panel_failures": 0,
    "auto_answer_streak": 0,
    "refined_rounds": [],
    "closure_overrides": [],
    "restated_goal": null,
    "ambiguity_milestone": "initial",
    "architect_failures": 0
  }
}
```

5. **Announce the interview** to the user:

The first line of this announcement MUST be exactly the Phase 0 threshold marker; do not omit or reorder it:

> Deep Interview threshold: <resolvedThresholdPercent> (source: <resolvedThresholdSource>)
>
> Starting deep interview. I'll ask targeted questions to understand your idea thoroughly before building anything. After each answer, I'll show your clarity score. We'll proceed to execution once ambiguity drops below <resolvedThresholdPercent>.
>
> <thresholdChangeLine>
> <thresholdRecommendationLine>
>
> **Your idea:** "{initial_idea}"
> **Project type:** {greenfield|brownfield}
> **Current ambiguity:** 100% (we haven't started yet)

`<thresholdChangeLine>` depends on `<resolvedThresholdSource>`, following the precedence `--threshold` > configured value > `--quick`/`--standard`/`--deep` > default:
- `default`, `flag:--quick`, `flag:--standard`, or `flag:--deep`: `To change the target: start with --quick (60%), --standard (50%), --deep (35%), or --threshold <n> (for example /skill:deep-interview --quick <idea>), or save gjc.deepInterview.ambiguityThreshold in .gjc/config.yml.`
- a config file path: `To change the target: edit gjc.deepInterview.ambiguityThreshold in <resolvedThresholdSource>, or start with --threshold <n>. --quick/--standard/--deep do not override a configured value.`
- `flag:--threshold` or any other source: `To change the target: start with a different --threshold <n>.`

Every `<thresholdChangeLine>` ends with this sentence, because an active interview keeps the threshold it was seeded with and re-invoking the skill in the same session resumes it unchanged: `This applies to a new interview: run /new, then /skill:deep-interview with the new setting.`

`<thresholdRecommendationLine>` is emitted only when `<resolvedThresholdSource>` is exactly `default`; otherwise omit that line. It names one mode recommended for this idea, chosen from the initial idea's scope, blast radius, and initial ambiguity (a small, bounded, low-risk idea recommends `--quick` or `--standard`; a broad, cross-cutting, or high-risk idea recommends `--deep` or keeps the 5% default), with a one-line reason, in the form `Suggested for this idea: --<mode> (<percent>), because <reason>. To use it, run /new, then /skill:deep-interview --<mode> <idea>.` When the recommendation is the 5% default, say that the current target already fits. This line is advisory only: never change `<resolvedThreshold>` or its source because of it, and never add an extra `ask` for it.

Before emitting the prose lines in this announcement, apply the self-proofread once (DIPP-5); keep the required threshold marker and the quoted `{initial_idea}` unchanged.

## Round 0: Topology Enumeration Gate

Run this gate exactly once after Phase 1 initialization and before any Phase 2 ambiguity scoring. The goal is to lock the **shape** of the user's scope before depth-first Socratic questioning can overfit to the most-described component.

1. **Enumerate candidate top-level components** from the prompt-safe initial idea and brownfield context:
   - Extract top-level verbs/nouns, workstreams, surfaces, integrations, or deliverables that can succeed or fail independently.
   - Prefer 1-6 components. If more than 6 candidates appear, group siblings at the highest useful level and note the grouping rationale.
   - Do not treat implementation tasks, fields, or sub-features as top-level components unless the user framed them as independent outcomes.
   - When `--trace` is active, include trace-summarized paths as topology evidence, but do not add implementation sub-tasks as top-level components solely because trace found files.
2. **Ask one confirmation question** before Round 1:

```
Round 0 | Topology confirmation | Ambiguity: not scored yet

I'm reading this as {N} top-level component(s):
1. {component_name}: {one_sentence_description}
2. ...

Locked intent:
- Artifacts: {category-prefixed IDs and concrete outputs}
- Surfaces: {category-prefixed IDs and user-visible surfaces}
- Integrations: {category-prefixed IDs and external/system boundaries}
- Constraints: {category-prefixed IDs and user-locked constraints}

Is that topology and locked intent right? Should any component or intent be added, removed, merged, split, or explicitly deferred?
```

Options should include contextually relevant choices such as **Looks right**, **Add/remove/merge components**, **Defer one or more components**, plus free-text, translated/localized according to `language.instruction` when present. This is the only pre-scoring question and preserves the one-question-per-round rule.

While state is in the `interviewing` phase, every `ask` MUST contain exactly one non-empty question with structured `deepInterview` metadata on that question; never add an empty `metadata` or `ignore` question. The entire `deepInterview` object is required, not merely the prose round header or `workflowGate`. After native final-spec persistence transitions to `handoff`, Phase 5 next-workflow/approval asks are ordinary asks without interview round metadata. The Round 0 `ask` call MUST include `deepInterview.round = 0`, `deepInterview.component = "review-topology"`, `deepInterview.dimension = "topology"`, `deepInterview.ambiguity` (the observed 0..1 ambiguity at ask time; `1` before Round 1 scoring), `deepInterview.intent_contract.items` containing the exact displayed locked-intent items, and `deepInterview.intent_contract.confirmation_options` listing only the displayed affirmative labels that lock the proposal (normally **Looks right**). The runtime recorder canonicalizes and locks this contract only when the user selects one of those labels; correction, deferral, free-text, and clarification answers never lock the pre-question proposal. Do not manually copy raw free text into intent evidence, and do not continue if this required recorder write fails. An incomplete Round 0 object (for example missing `deepInterview.ambiguity` or the whole `deepInterview.intent_contract`) is rejected before coercion with a correction naming the omitted fields; retry once with every required field populated from the visible payload context, never by re-sending the incomplete object or inventing contract items — the recorder never locks intent without an affirmative user answer.

For Round 0 and intent-review gates, apply the nonempty Other handling in Step 2b: explain questions or objections, incorporate supplied corrections, and re-present the pending decision. Explain that only selecting a listed confirmation option can confirm the gate; typed assent such as `yes` through Other does not confirm it. Round 0 requires a listed `confirmation_options` selection; intent review requires a listed `approval_options` selection. Do not lock topology, approve a reduction, or advance the gate from free text alone.

3. **Lock topology into state** after a listed confirmation option is selected. Store a normalized component list and confirmation timestamp:

```json
{
  "topology": {
    "status": "confirmed",
    "confirmed_at": "<ISO-8601 timestamp>",
    "components": [
      {
        "id": "component-slug",
        "name": "Component Name",
        "description": "Confirmed top-level outcome",
        "status": "active|deferred",
        "evidence": ["initial prompt phrase or brownfield citation"],
        "clarity_scores": {
          "goal": null,
          "constraints": null,
          "criteria": null,
          "context": null
        },
        "weakest_dimension": null
      }
    ],
    "deferrals": [
      {
        "component_id": "component-slug",
        "reason": "User-confirmed deferral reason",
        "confirmed_at": "<ISO-8601 timestamp>"
      }
    ],
    "last_targeted_component_id": null
  }
}
```

In the same Round 0 answer, the runtime recorder persists `state.intent_contract` version 1 from `deepInterview.intent_contract.items`. It contains the four exact categories `artifact`, `surface`, `integration`, and `constraint`; every item has a unique category-prefixed ID (for example `surface:review`) and a bounded non-empty statement. The recorder canonically sorts items, persists the full SHA-256 manifest digest, and binds confirmation to a redacted answer-hash reference. The confirmation answer locks this manifest before Round 1; later prose, inferred implementation detail, raw answer content, or a regenerated digest cannot replace it.

Before spec persistence, include every preserved locked ID literally in the final spec. Additions and clarifications need no extra question; the runtime derives and persists a `not_required` review when every locked ID remains. For any proposed missing locked ID, ask one intent-review question through `ask` and include `deepInterview.intent_review` with the proposed `observed_items`, every `supporting_substitution`, and the exact `approval_options` labels that count as approval. The runtime recorder writes `pending` when the user does not approve and writes `approved` only when an approval option is selected, binding the review to the recorder-generated answer hash without storing raw answer text. Approved reductions require every removed ID to map to an observed replacement ID. Spec persistence and handoff fail closed for missing, pending, malformed, stale, or unrecorded reduction review evidence. Intent review approves only that output reduction and never authorizes execution or ralplan handoff.

4. **Legacy state migration:** When resuming an existing `deep-interview` state file that lacks `topology`, treat it as `"status": "legacy_missing"`. If no final `spec_path` exists yet, run Round 0 before the next ambiguity scoring pass and then continue with the existing transcript. If a final spec already exists, do not rewrite history; note in any handoff that topology was not captured for that legacy interview.

5. **Single-component pass-through:** If the user confirms one active component, Phase 2 proceeds with the existing flow while still carrying `topology.components[0]` into scoring and spec output.

6. **Four-component fixture shape:** For an initial idea such as "Build an intake pipeline that ingests CSVs, normalizes records, provides a detailed reviewer UI with inline comments and approvals, and exports audit-ready reports," Round 0 should surface all four top-level components — `Ingestion`, `Normalization`, `Review UI`, and `Export` — even though `Review UI` is the one detailed component. The detailed `Review UI` component must not collapse or stand in for the less-detailed sibling components. Phase 2 must ask follow-up questions until every active component has sufficient goal/constraint/criteria clarity. Phase 4 must cover each confirmed component in `## Topology` or explicitly list a user-confirmed deferral for that component.

## Phase 2: Interview Loop

Repeat until `ambiguity ≤ threshold` OR user exits early:

### Step 2a: Generate Next Question

Build the question generation prompt with:
- The prompt-safe initial-context summary (if one was created), otherwise the user's original idea
- Prior Q&A rounds trimmed or summarized to fit the prompt budget while preserving decisions, constraints, unresolved gaps, and ontology changes
- Current clarity scores per dimension (which is weakest?)
- Lateral-review panel findings (if convened this round -- see Phase 3)
- Brownfield codebase context (if applicable), summarized to cited paths/symbols/patterns instead of raw dumps
- Bounded trace summary (when `--trace` is active): project hints, relevant paths, and findings only; cite paths instead of raw content
- Locked topology from Round 0, including active components, deferred components, prior per-component scores, and `last_targeted_component_id`

- `language` from active state when present; apply `language.instruction` to all natural-language user-facing question text, rationale, and options

If any prompt input is too large, summarize it first and then continue from the summary. Do not ask the next question, score ambiguity, or hand off to execution from an over-budget raw transcript.

**Question targeting strategy:**
- Identify the active component + dimension pair with the LOWEST clarity score across the locked topology
- When N > 1 active components are tied or similarly weak, rotate targeting across active components rather than asking repeatedly about the last targeted component; update `topology.last_targeted_component_id` after each question
- Generate a question that specifically improves that component's weakest dimension
- State, in one sentence before the question, why this component/dimension pair is now the bottleneck to reducing ambiguity
- Questions should expose ASSUMPTIONS, not gather feature lists
- **Facts vs decisions:** answer factual questions (current stack, versions, existing patterns, external API limits) from explore/research and present them as cited confirmations; route every *decision* (goals, scope, tradeoffs, desired behavior for new work) to the user. When unsure which a question is, treat it as a decision and ask.
- If the scope is still conceptually fuzzy (entities keep shifting, the user is naming symptoms, or the core noun is unstable), switch to an ontology-style question that asks what the thing fundamentally IS before returning to feature/detail questions
- **Dialectic rhythm guard:** increment `state.auto_answer_streak` when a round is resolved without direct user judgment (an auto-answer); reset it to 0 on any direct, refined, or cited-confirmation answer from the user. If the streak reaches 3, route the next question directly to the user even if it looks auto-answerable, then reset. The interview is with the human, not the codebase.

**Question styles by dimension:**
| Dimension | Question Style | Example |
|-----------|---------------|---------|
| Goal Clarity | "What exactly happens when...?" | "When you say 'manage tasks', what specific action does a user take first?" |
| Constraint Clarity | "What are the boundaries?" | "Should this work offline, or is internet connectivity assumed?" |
| Success Criteria | "How do we know it works?" | "If I showed you the finished product, what would make you say 'yes, that's it'?" |
| Context Clarity (brownfield) | "How does this fit?" | "I found JWT auth middleware in `src/auth/` (pattern: passport + JWT). Should this feature extend that path or intentionally diverge from it?" |
| Scope-fuzzy / ontology stress | "What IS the core thing here?" | "You have named Tasks, Projects, and Workspaces across the last rounds. Which one is the core entity, and which are supporting views or containers?" |

### Step 2b: Ask the Question

Use the `ask` tool with the generated question. When a question has options, you MUST call `ask` and must not print `Question:`/`Options:` blocks as assistant prose. If you already printed a question/options block as prose, your next action is to call `ask` with the same question/options, not to wait for a typed answer. Before rendering the prompt/options, apply `language.instruction` from state when present so the entire user-facing question remains in the preserved session language. Present it clearly with the current ambiguity context:

```
Round {n} | Component: {target_component_name} | Targeting: {weakest_dimension} | Why now: {one_sentence_targeting_rationale} | Ambiguity: {score}%

{question}
```

Options should include contextually relevant choices plus free-text, translated/localized according to `language.instruction` when present.

**Standing early-exit option (every interview round, from round 1).** Every interview-round `ask` (Step 2b questions for round ≥ 1, including Phase 4a closure follow-ups) MUST list, as its final option, `This is enough — stop at current ambiguity ({score}%)`, where `{score}` is exactly the ambiguity shown on the Round line and in `deepInterview.ambiguity`. Offer it regardless of the ambiguity score or round number — above the threshold, at it, or below it — and never mark it as the recommended option. Localize the label per `language.instruction` while keeping the numeric percentage unchanged. It is not offered on the Round 0 topology gate, the Phase 4b Restate gate, the auto-answer threshold-crossing confirmation, or the Phase 5 execution gate; a `clarificationQuestion` re-ask repeats the original options, so it keeps the option. The Ask UI still adds its own free-text control; never imitate that control with this option.

Selecting the standing option is an explicit **early proceed** (see Step 2f), not a round answer and not a hard cancellation:

1. Do not run Step 2b′ auto-answer, Step 2b″ refine, Step 2c scoring, or Step 2d progress for that selection; the runtime's `answered` shell for the round is the recorded exit evidence and stays unscored.
2. Record the exit before anything else: `gjc deep-interview write --input '{"state":{"exit_reason":"user_enough","exit_round":<n>,"exit_ambiguity":<current_ambiguity>}}' --json`, using the runtime-owned `current_ambiguity` (0..1) from the latest `read`/`apply` output.
3. Show the early-exit warning: when ambiguity > threshold, state `Current ambiguity is {score}% (threshold: <resolvedThresholdPercent>)`, list the weakest component/dimension pairs with their scores and open gaps, and name the residual risk of proceeding; when ambiguity ≤ threshold, state that the threshold is already met. Do not follow it with a generic "continue anyway?" ask — the user already chose.
4. Continue to Phase 4 crystallization as usual (closure audit, Restate gate, spec). The threshold itself is unchanged: an early exit never rewrites `threshold`, `current_ambiguity`, or round scores, and the spec reports the real ambiguity.

After applying `language.instruction` to the visible question, options, and generated rationale, apply the self-proofread once to new prose only (DIPP-5); preserve only the Round/Component/Targeting/Ambiguity line structure, fixed labels, numeric ambiguity value, component/target identifiers, and `deepInterview.*` metadata keys. Do not exempt generated natural-language rationale such as Why now.

When calling `ask`, SHOULD include optional structured metadata so the runtime can record the round without manual state writes: `deepInterview.round_id?`, `deepInterview.round`, `deepInterview.component`, `deepInterview.dimension`, and `deepInterview.ambiguity`. Keep this metadata aligned with the visible Round/Component/Targeting/Ambiguity line; if metadata cannot be supplied, the legacy formatted question text remains the fallback.

If the `ask` tool returns `clarificationQuestion`, treat it as a non-answer about the displayed choices. Answer the clarification briefly from the current interview context, then call `ask` again with the exact original question, options, and `deepInterview.*` metadata. A clarification bypasses Step 2b′ auto-answer, Step 2b″ free-text refine, Step 2c ambiguity scoring, Step 2d progress reporting, and Step 2e state updates; it must not be recorded as a round answer. This does not violate the one-question-per-round rule because the round remains unresolved until the user submits a real listed option or `Other` answer.

**Nonempty Other input (#8101).** Classify the meaning of free text from the Ask UI's Other/custom-input control before auto-answer, Refine, or scoring; Other is an input channel, not automatically a substantive answer. Honor explicit exit intent as documented in Step 2f first.

- **Question or objection about the prompt/choices:** answer or explain it briefly in visible prose, then rephrase the same pending decision in one `ask` using the explanation and any corrected premise. Do not blindly repeat the unchanged prompt or demand a listed option without explanation. Keep the same round, component, dimension, and ambiguity metadata aligned with that decision, and retain the standing early-exit option where applicable. Do not auto-answer, refine, score, report progress, or advance the interview for this non-answer; any runtime-recorded answered shell remains unscored.
- **Supplied correction:** apply the actual correction to the proposal or structured interpretation before asking again; do not ask the user to repeat correction text already supplied. If the correction also substantively answers the interview decision, continue through Refine when required and then scoring rather than trapping the user in a re-ask loop. Round 0 and intent-review corrections still require the listed confirmation selection described above.
- **Substantive interview answer:** accept it as an answer, run Step 2b″ Refine when required, then score and continue normally. Do not require a listed option merely because the answer came through Other.

This semantic handling applies only to nonempty Other input. Preserve the `clarificationQuestion` path above with its exact-original re-ask and no answer recording, and preserve empty/cancelled input handling: do not invent an answer, correction, or confirmation from empty input.

### Step 2b′: Auto-Answer Opted-Out Questions

After the `ask` tool resolves and before ambiguity scoring, if the user opts out of answering the current question or explicitly asks the agent to decide, load `auto-answer-uncertain.md` as an internal `kind: "skill-fragment"` prompt for a fork-context architect. Pass the opted-out question, prompt-safe transcript summary, locked topology, and current scores/gaps. The architect must return exactly one decisive answer with rationale, confidence, and explicit uncertainty. Validate the response shape before using it; if valid, record it as the tentative answer for scoring, append the round number to `auto_answered_rounds`, and mark the transcript answer as architect-assisted.

Auto-answer has a clarity cap: unless the architect confidence is `high` and uncertainty is negligible, no dimension score improved solely by the auto-answer may exceed `0.85`. If the auto-answer would make ambiguity cross the resolved threshold, ask the user for threshold-crossing confirmation before Phase 4: present the tentative assumption and require explicit confirmation, revision, or continued questioning. On architect failure or invalid response, continue with the user's opt-out as an unresolved gap, increment `architect_failures`, and do not block the interview.

### Step 2b″: Refine Free-Text Answers

When the user's answer is free-text that carries reasoning, constraints, or scope decisions, do not forward it to scoring as a lossy one-line label. First structure it into a compact interpretation using the canonical sections — **Decision**, **Reasoning**, **Constraints (user-stated)**, **Out of scope (user-stated)**, and **Codebase context (verified)** (omit empty sections). Then confirm with exactly one `ask` that nothing is lost or misrepresented: the `ask` question body MUST render the full structured interpretation — every non-empty canonical section, verbatim — before the confirmation prompt. The user is approving that specific interpretation, so it must be visible inside the question body; never ask "does this capture it?" / "이 해석이 맞아?" without first displaying the interpretation itself. A confirmation `ask` whose body omits the interpretation it is asking about is a hard error: re-issue it with the interpretation shown. Apply `language.instruction` when present.

Offer options such as **Send as-is**, **Add a constraint**, **Mark something out of scope**, **Add context**, and **Rewrite**, plus free-text through the Ask UI's automatic Other/custom-input control. Never add the automatic custom-input label or a pseudo-option that imitates it, such as **Other (type your own)**, **Other (specify)**, **type your own**, **custom input**, **직접 입력**, or **직접 입력으로 추가**; a plain domain value such as **Other** is valid when it is a genuine answer, not a request for free text, and none of these custom-input labels may receive `recommended`. For nonempty Other input, apply Step 2b first: explain questions or objections before rephrasing the same confirmation, and fold supplied corrections into the structured interpretation before re-confirming. If the user selects an adjustment option without supplying the missing text, collect it with one follow-up `ask` whose question body asks for the text and whose options are only real non-custom choices such as cancel/keep-current (never infer it from the option label), fold it into the structured interpretation, and re-confirm. Do not advance to scoring while the user is still saying something is missing.

Skip Refine for short answers with no attached reasoning (e.g. "Yes" / "No" / a single proper noun), for pre-built option picks where the structure is already explicit, for auto-confirmed code/brownfield facts, and for architect auto-answers (already structured by Step 2b′). A refined answer counts as direct user judgment: record the round in `refined_rounds` and reset `auto_answer_streak` to 0. Feed the confirmed structured interpretation — not the raw free text — into Step 2c scoring and established-facts maintenance.

### Step 2c: Score Ambiguity

After receiving a substantive interview answer (and completing Refine when required), score clarity across all dimensions. Do not score a question or objection handled as a non-answer in Step 2b.

If the round used an auto-answer, include the architect answer, rationale, confidence, and uncertainty in the scoring prompt. Apply the Step 2b′ clarity cap mechanically before calculating ambiguity, and treat any low-confidence or insufficient-context auto-answer as an unresolved gap rather than user-confirmed truth.

Before scoring, compare the new answer against `state.established_facts`. Treat established facts as durable confirmed decisions with source-round evidence; do not score an answer in isolation from facts that the interview has already stabilized.

Ambiguity is BIDIRECTIONAL and NON-MONOTONIC. A later answer can increase ambiguity when it invalidates, weakens, or expands prior understanding; convergence is not assumed to be a one-way decrease.

Ambiguity-raising triggers:
- **A direct contradiction**: the answer contradicts an established fact.
- **B internal inconsistency**: two requirements that cannot co-hold are now present.
- **C low-quality/evasive**: the answer avoids, hand-waves, or fails to resolve the targeted gap.
- **D scope expansion**: the answer adds a component, entity, constraint, deliverable, or integration not already covered or explicitly deferred.

Use **mechanism A** for every ambiguity rise: a trigger LOWERS the affected component/dimension clarity score, and the existing weighted formula raises ambiguity. There is **no separate penalty term**; ambiguity remains bounded by the same greenfield/brownfield formula.

**Deterministic ambiguity floor (runtime-enforced).** The runtime independently computes a code-level floor from persisted state and clamps every reported ambiguity to `max(reported, floor)` at write time — the scorer cannot under-report below what code can objectively measure:

- `+0.10` per established fact marked `disputed` that has no `superseded_by` resolution (contradiction pressure)
- `+0.05` per active topology component whose goal/constraints/criteria clarity is still unscored (gap pressure — persist `topology.components[].clarity_scores` every round or the floor blocks convergence)
- `+0.05 × (auto-answered rounds / scored rounds)` (assumption dilution)

Cooperate with the floor rather than fight it:
- Replacing an already-scored answer for the same round (a retraction/pivot) automatically marks that round's established facts as disputed; ambiguity rises mechanically even when no trigger is reported. Treat a floor-driven rise as trigger evidence and score the affected dimensions accordingly.
- A disputed fact keeps the floor at or above `0.10` — above the default threshold — so convergence is blocked until the dispute is resolved: either the user re-confirms the original fact (set `disputed: false`) or the superseding decision is recorded as a new established fact and the old fact gets `superseded_by: <new fact id>`. Never delete the contradicted fact.
- When the effective score was clamped upward, the persisted round carries `reported_ambiguity` (your raw score) and `ambiguity_floor`; report the floor and its dominant cause in the Step 2d table instead of pretending the raw score held.

The rise is SILENT: no modal, no forced-resolution step, and no dedicated conflict UI. Surface it through the normal per-round report and by targeting the next question at the affected component/dimension.

Structured scorer output is required. Include `triggers`, `trigger_status`, `affected_component`, `affected_dimension`, `prior_dimension_score`, `new_dimension_score`, `prior_ambiguity`, `new_ambiguity`, `evidence`, `contradicted_established_fact` when relevant, and `disputed_unresolved_rationale` when applicable.

Established-facts maintenance: promote stable confirmed decisions into `state.established_facts` with source/evidence; when a new answer contradicts an established fact, mark the fact disputed and preserve the contradicted fact instead of deleting it. When the user later confirms the new direction, record the superseding decision as a new established fact and set `superseded_by: <new fact id>` on the disputed fact — that is the only way to release the deterministic floor pressure while keeping the audit trail.

TRANSITION VALIDATION: if a trigger is present, the affected dimension must not improve and overall ambiguity must rise vs the prior scored round, unless the trigger is explicitly marked disputed or unresolved with rationale.

Convergence Pacing deferral: do not add a min-round floor, score-drop cap, confidence dampening, or other explicit pacing brake. Bidirectional scoring is the pacing mechanism.

**Scoring prompt** (use opus model, temperature 0.1 for consistency):

```
Given the following interview transcript for a {greenfield|brownfield} project, score clarity on each dimension from 0.0 to 1.0. If the initial context or transcript was summarized for prompt safety, score from that summary plus the preserved round decisions/gaps; do not re-expand raw oversized context. Honor the locked Round 0 topology: score every active component independently and never drop confirmed sibling components just because one component is already clear.

Original idea or prompt-safe initial-context summary: {idea_or_initial_context_summary}

Transcript or prompt-safe transcript summary:
{all rounds Q&A or summarized transcript}

Locked topology:
{state.topology.components and state.topology.deferrals}

Established facts:
{state.established_facts}

Trace summary:
{state.trace_summary if --trace was active, else "not requested"}

Score each active component on each dimension, then provide the overall dimension scores as the minimum or coverage-weighted weakest score across active components. Deferred components are excluded from ambiguity math but must remain listed in topology and the final spec.

Score each dimension:
1. Goal Clarity (0.0-1.0): Is the primary objective unambiguous? Can you state it in one sentence without qualifiers? Can you name the key entities (nouns) and their relationships (verbs) without ambiguity?
2. Constraint Clarity (0.0-1.0): Are the boundaries, limitations, and non-goals clear?
3. Success Criteria Clarity (0.0-1.0): Could you write a test that verifies success? Are acceptance criteria concrete?
{4. Context Clarity (0.0-1.0): [brownfield only] Do we understand the existing system well enough to modify it safely? Do the identified entities map cleanly to existing codebase structures?}

For each dimension provide:
- score: float (0.0-1.0)
- justification: one sentence explaining the score
- gap: what's still unclear (if score < 0.9)

Also identify:
- weakest_component_id: the active component with the lowest clarity after applying rotation across components when N > 1
- weakest_dimension: the single lowest-confidence dimension for that component this round
- weakest_dimension_rationale: one sentence explaining why this component/dimension pair is the highest-leverage target for the next question
- component_scores: object keyed by component id, with per-dimension scores and gaps
- structured_scorer_output: object containing triggers, trigger_status, affected_component, affected_dimension, prior_dimension_score, new_dimension_score, prior_ambiguity, new_ambiguity, evidence, contradicted_established_fact when relevant, and disputed_unresolved_rationale when applicable

5. Ontology Extraction: Identify all key entities (nouns) discussed in the transcript.

{If round > 1, inject: "Previous round's entities: {prior_entities_json from state.ontology_snapshots[-1]}. REUSE these entity names where the concept is the same. Only introduce new names for genuinely new concepts."}

For each entity provide:
- name: string (the entity name, e.g., "User", "Order", "PaymentMethod")
- type: string (e.g., "core domain", "supporting", "external system")
- fields: string[] (key attributes mentioned)
- relationships: string[] (e.g., "User has many Orders")

Respond as JSON. Include an additional "ontology" key containing the entities array alongside the dimension scores.
```

**Calculate ambiguity:**

Greenfield: `ambiguity = 1 - (goal × 0.40 + constraints × 0.30 + criteria × 0.30)`
Brownfield: `ambiguity = 1 - (goal × 0.35 + constraints × 0.25 + criteria × 0.25 + context × 0.15)`
Brownfield adds the 15% Context Clarity dimension (Goal/Constraint/Criteria become 35/25/25) because safely modifying existing code requires understanding the system being changed.

**Calculate ontology stability:**

**Round 1 special case:** For the first round, skip stability comparison. All entities are "new". Set stability_ratio = N/A. If any round produces zero entities, set stability_ratio = N/A (avoids division by zero).

For rounds 2+, compare with the previous round's entity list:
- `stable_entities`: entities present in both rounds with the same name
- `changed_entities`: entities with different names but the same type AND >50% field overlap (treated as renamed, not new+removed)
- `new_entities`: entities in this round not matched by name or fuzzy-match to any previous entity
- `removed_entities`: entities in the previous round not matched to any current entity
- `stability_ratio`: (stable + changed) / total_entities (0.0 to 1.0, where 1.0 = fully converged)

This formula counts renamed entities (changed) toward stability. Renamed entities indicate the concept persists even if the name shifted — this is convergence, not instability. Two entities with different names but the same `type` and >50% field overlap should be classified as "changed" (renamed), not as one removed and one added.

**Show your work:** Before reporting stability numbers, briefly list which entities were matched (by name or fuzzy) and which are new/removed. This lets the user sanity-check the matching.

Store the ontology snapshot (entities + stability_ratio + matching_reasoning) in `state.ontology_snapshots[]`.

### Step 2d: Report Progress

After scoring, show the user their progress:

```
Round {n} complete.

| Dimension | Score | Weight | Weighted | Gap |
|-----------|-------|--------|----------|-----|
| Goal | {s} | {w} | {s*w} | {gap or "Clear"} |
| Constraints | {s} | {w} | {s*w} | {gap or "Clear"} |
| Success Criteria | {s} | {w} | {s*w} | {gap or "Clear"} |
| Context (brownfield) | {s} | {w} | {s*w} | {gap or "Clear"} |
| **Ambiguity** | | | **{prior_score}% -> {score}% {up|down|flat}** | {if up: trigger name such as "A direct contradiction"} |
| **Floor** (only when clamped) | | | **{floor}%** | {dominant cause: disputed fact / unscored component / auto-answer dilution} |

**Topology:** Targeted {target_component_name} | Active: {active_component_count} | Deferred: {deferred_component_count} | Next rotation after: {last_targeted_component_id}

**Ontology:** {entity_count} entities | Stability: {stability_ratio} | New: {new} | Changed: {changed} | Stable: {stable}
**Milestone:** {prior_milestone} → {current_milestone}{milestone_transition ? " — lateral panel convened" : ""}

**Next target:** {target_component_name} / {weakest_dimension} — {weakest_dimension_rationale}

{score <= threshold ? "Clarity threshold met! Ready to proceed." : "Focusing next question on: {weakest_dimension}"}

```

Apply `language.instruction` when present before showing this progress report so status text, gaps, and next-target phrasing stay in the preserved session language.

Then apply the self-proofread once (DIPP-5) to narrative status text, generated prose cells, gaps, and next-target phrasing; preserve only table structure, fixed status labels, scores, weights, component ids, and trigger tokens.

### Step 2e: Update State

Update state in two phases. The `ask` answer is first recorded by the runtime as an `answered` shell. Scoring then enriches the same round record to `scored` with global scores, per-component `topology.components[].clarity_scores`, `topology.components[].weakest_dimension`, trigger metadata, established-facts changes, ontology snapshot, `topology.last_targeted_component_id`, `auto_researched_rounds`, `auto_answered_rounds`, and `architect_failures`. When `deepInterview` ask metadata is present, no manual per-round write is required for the answer shell; only scoring enrichment/state maintenance remains. For scoring enrichment and state maintenance, use the native `gjc deep-interview` surface and keep every payload **incremental**: stage only the delta for the current round (`stage --for record-round` with just the one round record carrying its `round_key`; the runtime merges it into the existing transcript by durable key), only the changed facts (`--for update-facts`; facts merge losslessly by `id` — a one-fact patch never erases prior facts), or only the changed maintenance fields (`--for merge-state`). Never resend the whole `rounds` array or the full state envelope — earlier rounds are already persisted, resending them is wasteful and racy, and the merge preserves them without your copy. Optionally dry-run with `check`, then commit with `apply`; for a simple immediate update, `gjc deep-interview write --input '<json>'` is the one-shot equivalent (incremental merge; add `--reset` only when deliberately replacing state — the locked intent contract survives a reset). Ambiguity is **runtime-owned**: `apply`/`write` derive `current_ambiguity` from the latest scored round and clamp it to the deterministic floor; report the round's scores and your raw `ambiguity` on the round record, then read the effective value back from the command output (`current_ambiguity`/`result_ambiguity`) instead of hand-setting `state.current_ambiguity`. The session resolves from `GJC_SESSION_ID` automatically; exactly one draft is pending at a time, and a revision conflict at `apply` invalidates the draft with typed recovery — re-stage the same small delta against current state, never do revision arithmetic. Never patch `.gjc/_session-{sessionid}/state` directly unless an explicit force override is active.
Also recompute and persist `ambiguity_milestone` each round (detect band transitions for the Phase 3 panel), and persist `auto_answer_streak`, `refined_rounds`, `lateral_reviews`, and `lateral_panel_failures` alongside the existing fields.

#### Delta payload schemas

Every staged/write payload is one JSON object `{"state": { …delta only… }}`. Envelope lifecycle keys (`current_phase`, `active`, `skill`, `version`, `state_revision`, `receipt`, `updated_at`, `last_applied_draft_id`) are runtime-owned — if included they are stripped and reported back as `ignored_runtime_owned_keys`, never persisted. `state.intent_contract` and `state.intent_review` are recorder-owned: only the Round 0 / intent-review `ask` recorder can write them (they carry canonical digests and answer-hash bindings you cannot fabricate); a payload carrying them is stripped the same way — never hand-construct an intent contract.

**`stage --for record-round`** — exactly one round record, merged into the transcript by `round_key`:

```json
{
  "state": {
    "rounds": [
      {
        "round": <n>,
        "round_key": "<durable key from the answered shell>",
        "lifecycle": "scored",
        "ambiguity": <raw 0..1 score>,
        "scores": { "goal": 0.9, "constraints": 0.8, "criteria": 0.9, "context": 0.85 },
        "weakest_component_id": "<component id>",
        "weakest_dimension": "goal|constraints|criteria|context",
        "component_scores": { "<component-id>": { "goal": 0.9, "constraints": 0.8, "criteria": 0.9, "context": 0.85, "gaps": { } } },
        "structured_scorer_output": { },
        "ontology": { },
        "ontology_stability": { }
      }
    ]
  }
}
```

Include only the one round being enriched; identity fields (`question_text`, `answer_hash`) already persisted on the shell never need resending — the merge preserves them and never downgrades `scored` back to `answered`.

**`stage --for update-facts`** — only the changed fact records, merged field-wise by `id`:

```json
{
  "state": {
    "established_facts": [
      { "id": "<fact-id>", "statement": "<fact>", "round": <n>, "disputed": false }
    ]
  }
}
```

To dispute: send `{ "id": "<fact-id>", "disputed": true }`. To supersede: send `{ "id": "<old-id>", "disputed": false, "superseded_by": "<new-id>" }` plus the new fact record. A delta can never hard-delete a fact — unaddressed facts survive verbatim, so never resend the full facts array.

**`stage --for merge-state`** — only the changed maintenance fields (shallow-merged into `state`; `null` deletes a key):

```json
{
  "state": {
    "ambiguity_milestone": "<band>",
    "auto_answer_streak": <n>,
    "refined_rounds": [<n>],
    "lateral_reviews": [ { "round": <n>, "personas": [], "findings": "<summary>" } ],
    "topology": { "components": [ … ], "last_targeted_component_id": "<id>" }
  }
}
```

`topology` and other object fields replace whole — include the full object when changing any part of it; `rounds` and `established_facts` are the only keyed-merge collections.

**`write --input`** — same `{"state":{…}}` shape and same merge semantics as a staged `merge-state` apply, committed in one step. `write --reset --input` replaces the whole `state` with the payload (the locked `intent_contract` is re-attached automatically); use it only for deliberate re-initialization.

### Step 2f: Check Continuation Contract (issue #4589)

An ordinary answered round NEVER asks for generic continuation approval. After scoring, persisting the round, and reporting progress, continue directly to the next weakest-dimension question until a legitimate terminal condition occurs. Generic "continue?"-style or continue/cancel/clear choices are NOT interview-round prompts; surfacing a generic continuation ask after an ordinary answered round converts the ambiguity gate into per-answer consent friction and is a contract violation.

Legitimate terminal conditions — the ONLY places the interview may stop or ask about stopping:

1. **Threshold + closure gates**: ambiguity ≤ the resolved threshold AND the Phase 4 closure audit and one-sentence Restate gate have passed. Then crystallize the spec and present the Phase 5 execution options.
2. **Explicit user exit**: preserve the two exit-intent classes in any session language:
   - **Hard cancellation**: "stop", "cancel", "abort", or equivalent stops immediately at any round and saves state for resume. Never turn a hard cancellation into a clarifying question.
   - **Early proceed**: selecting the standing `This is enough — stop at current ambiguity ({score}%)` option, or replying "enough", "let's go", "build it", or equivalent, ends the interview at any round (no minimum round) and follows the Step 2b early-exit path: record `exit_reason: "user_enough"`, show the early-exit warning when ambiguity > threshold, then crystallize. It produces a spec; do not treat that early-proceed intent as a hard cancellation, and do not convert it into another clarifying question.
3. **Invocation/resume suitability ambiguity only**: the Phase 0.5 continue/cancel/clear choice exists solely at the invocation boundary when existing state already contains rounds, topology, spec, or handoff metadata. It is never re-asked inside an active interview.
4. **Bounded continuation safety recovery**: the Round 100 hard cap ("Maximum interview rounds reached. Proceeding with current clarity level ({score}%).") or the runtime's bounded continuation budget being exhausted. These are safety stops, not consent prompts.

The user always keeps passive exit control: any answer, option, or free-text reply can carry an exit intent. Hard cancellations are honored immediately and save state without a spec; early-proceed intents end the interview with the residual-risk warning and a crystallized spec. The standing early-exit option makes the early-proceed path visible on every interview round, so the user never has to type an exit phrase. Depth control comes from answering the questions themselves or exiting explicitly — not from per-round continue? interruptions.

## Phase 3: Lateral Review Panel (milestone-triggered)

The interview convenes a short multi-persona panel at **ambiguity-milestone transitions** instead of at fixed round numbers. Define milestone bands from the round's ambiguity score:

| Band | Ambiguity |
|------|-----------|
| `initial` | > 0.60 |
| `progress` | 0.60 ≥ a > 0.30 |
| `refined` | 0.30 ≥ a > threshold |
| `ready` | ≤ threshold |

A transition occurs whenever the band changes versus the prior scored round — in either direction, since bidirectional scoring can move the band back up. On a transition, and also before synthesizing any agent-supplied answer (an auto-answer, or a code/brownfield auto-confirm that carries real interpretation), convene the panel before generating or asking the next question.

**Personas (run in parallel, independent context):** dispatch `researcher`, `contrarian`, and `simplifier` as parallel fork-context subagents through the `lateral-review-panel.md` fragment, each with its own copy of the prompt-safe context so no persona anchors on another's framing. Add the `architect` persona when the round changed system shape — scope expansion, a new component or integration (trigger D), or any change to ownership or architecture. Each persona is a read-only architect: no edits, no `.gjc/` mutation, no execution.

**Folding findings:** validate each persona response, then fold only concrete, user-safe findings into the next single user-facing question — as 2-3 ranked answer options or one recommended draft. The panel never adds a second question, never mutates requirements on its own, and never marks the interview complete. The one-question-per-round rule stays intact.

**Persona lenses:**
- `researcher` — surfaces external facts, prior art, and unknowns the interview depends on.
- `contrarian` — challenges the core assumption: "What if the opposite were true? Is this constraint real or habitual?"
- `simplifier` — probes whether complexity can be removed: "What is the simplest version that is still valuable?"
- `architect` — checks system shape, ownership, and integration impact when scope changed.

**Ontology escalation:** if ambiguity stalls (same score ±0.05 for 3 rounds) or stays > 0.30 after 8 rounds, instruct the panel (especially `contrarian` + `architect`) to ask "What IS this, really?" — identify the core entity versus supporting views from the latest ontology snapshot before returning to feature questions.

**Bookkeeping:** record each convened panel in `state.lateral_reviews` (round, milestone transition or pre-answer trigger, personas dispatched, findings folded). On panel spawn or validation failure, fall back silently to the normal generated question and increment `lateral_panel_failures`; do not expose tool noise unless it changes the next user-facing question. The panel is a prompt-budgeted assist layer — summarize oversized context before dispatch.

### Per-question advisory fanout lanes (distinct from the milestone panel)

Separate from the milestone-triggered lateral panel above, a lightweight **advisory fanout** may assist any single question the main session is about to synthesize or route — especially when the user is terse, uncertain, or would benefit from selectable options instead of another open-ended prompt. Adopted from ouroboros's ooo interview, the standard lanes are:

- `code_context` — inspect repo-local facts and reuse existing exploration before asking the user.
- `web_context` — browse/search only when current external facts genuinely affect the answer.
- `ambiguity_contrarian` — find hidden assumptions, vague terms, missing decisions, and risky defaults.
- `answer_simplifier` — turn the question into 2-3 easy choices or one concise draft answer.
- `architecture_implications` — check whether the answer changes ownership, interfaces, rollout, or system shape.

Advisory fanout is an assist layer, not a decision maker: it never replaces or delays the single user-facing question, never adds a second question, and never forwards a synthesized answer without the user's approval, edit, or explicit auto-confirm request. It differs from the milestone panel in trigger (per-question, not band-transition) and intent (help the human answer this one question). When both would fire on the same round, run the milestone panel and fold advisory lanes into the same single question. Runtimes without a parallel subagent primitive process lanes sequentially; on lane failure, fall back silently to the normal generated question.

### Structured adapter context and input safety (confused_terms / references / FREETEXT_FIELDS)

`confused_terms` and `references` are optional structured adapter context queued at interview start. They are **non-behavioral**: they MUST NOT alter the first question, are never inferred from vocabulary density, and glossary help is limited to explicitly-confused terms while references are used only for contrast questions. Referenced `url`/`excerpt` values are inert strings that are **never auto-fetched**. These fields ride the `ask` tool `deepInterview` metadata and are carried into the gate `stage_state` as bounded, optional values.

Input safety: user-facing free-text fields (an allowlist including `initial_context`, `user_response`, `goal`, `prompt`, `description`, `statement`) legitimately carry prose with shell metacharacters (`;`, `|`, `&`, backticks, `$()`) and must not be rejected as injection; structural fields (ids, categories, hashes) stay strictly validated. Runtime-ingested initial context, user responses, and each incoming structured adapter/LLM response are bounded by character-count DoS caps of 50,000, 10,000, and 100,000 characters respectively rather than by content inspection.

## Phase 4: Crystallize Spec

When ambiguity ≤ threshold (or hard cap / early exit):

**User early exit (`exit_reason: "user_enough"`).** When the user ended the interview through the standing early-exit option or an equivalent early-proceed reply, the 4a audit still runs, but every material gap it finds is recorded as a residual risk for the spec instead of becoming another follow-up question — the user has already declined further questioning, so do not override their exit with a closure follow-up. The 4b Restate gate still runs. If the user answers it with **Missing scope** (or otherwise asks to keep interviewing), clear the exit with `gjc deep-interview write --input '{"state":{"exit_reason":null,"exit_round":null,"exit_ambiguity":null}}' --json` and resume Phase 2; the standing option stays available on every later round.

**Before generating the spec, two gates must pass, in order:**

**4a. Closure / Acceptance Guard.** Even when ambiguity ≤ threshold, do not treat the math as completion. Run an independent readiness audit from the full main-session perspective (including explore findings, established facts, and triggers the scorer may not have fully weighed). Confirm every active topology component has goal/constraint/criteria coverage, no unresolved or disputed trigger remains on a path that matters, no disputed established fact lacks a `superseded_by` resolution, and no low-confidence auto-answer is standing in for user-confirmed truth above the clarity cap. If a material gap exists, explicitly override the gate to the user — "The math says ready, but I am not accepting it yet because {gap}" — and ask the single highest-impact follow-up, returning to Phase 2. Record any override in `state.closure_overrides`.

**4b. Restate gate.** Once closure passes, collapse the agreed answers into ONE sentence goal that covers every active component, and confirm it with a single `ask` whose body MUST begin by stating that one-sentence goal verbatim, followed by: "If someone read only this line, would they reach the same outcome you have in mind?" The goal line must be visible inside the `ask` body; never ask the confirmation without first displaying the collapsed goal it refers to. Offer **Yes, crystallize**, **Adjust wording**, and **Missing scope**, plus free-text, applying `language.instruction` when present. Because this gate has options, it MUST go through `ask`: do not print the Restate question and options as assistant prose with `Question:`/`Options:` labels. If the Restate gate was already printed that way, immediately call `ask` with the same question/options before accepting or waiting for any answer. On "Adjust wording" / "Missing scope", collect the exact correction with one follow-up `ask`, route it back through Step 2c scoring and established-facts maintenance (a correction can change ambiguity), then re-run closure and ask the Restate gate again. Cap at two loops; if alignment is not reached, return to Phase 2 with a targeted question instead of forcing a goal line. Persist the confirmed line as `state.restated_goal`.

1. **Generate the specification** using opus model with the prompt-safe transcript. If the full interview transcript or initial context is too large, include the summary plus all concrete decisions, acceptance criteria, unresolved gaps, and ontology snapshots; never overflow the prompt with raw oversized context.
   - Apply `language.instruction` when present so user-facing prose in the spec preserves the session language; keep code identifiers, file paths, commands, JSON/settings keys, and quoted source text unchanged.
   - Apply the self-proofread once (DIPP-5) to newly generated spec prose before persistence, including generated natural-language table cells such as coverage notes, while preserving transcript answers, quoted/source text, code identifiers, file paths, commands, JSON/settings keys, table structure/fixed labels, and `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md` unchanged.
2. **Write the final spec through the workflow CLI**: persist the artifact at `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md`
   - Always use this exact final spec path. Prefer passing the spec markdown **inline** as the `--spec` value; only when it is too large to pass inline, stage it as a file in a system temp directory (`os.tmpdir()`/`$TMPDIR`, `/tmp`, `/var/tmp`) outside the project tree and pass that path — never write scratch specs to the repo root, the project tree, or `.gjc/`.
   - Use the native deep-interview write command with `--write --stage final --slug {slug} --spec <markdown-or-path> [--force] [--json]` for artifact and state persistence; `--force` only permits recovery from corrupt deep-interview state and direct `.gjc/` file edits remain forbidden.
   - Persist the final `spec_path` in state when available so downstream skills and resumed sessions can pass the artifact path explicitly.
   - If the user preselected the deliberate ralplan path, use the native deep-interview write command with `--write --stage final --slug {slug} --spec <markdown-or-path> --deliberate [--json]` so the final spec is persisted before deep-interview hands off to ralplan.

Spec structure:

```markdown
# Deep Interview Spec: {title}

## Metadata
- Interview ID: {uuid}
- Rounds: {count}
- Final Ambiguity Score: {score}%
- Type: greenfield | brownfield
- Generated: {timestamp}
- Threshold: {threshold}
- Threshold Source: <resolvedThresholdSource>
- Initial Context Summarized: {yes|no}
- Status: {PASSED | BELOW_THRESHOLD_EARLY_EXIT}
- Exit Reason: {threshold_met | user_enough | hard_cap}
- Ambiguity at Exit: {exit_ambiguity as a percentage, or the final ambiguity when the threshold was met}
- Auto-Answered Rounds: {auto_answered_rounds}
- Architect Failures: {architect_failures}
- Lateral Reviews: {lateral_reviews count with milestones}
- Lateral Panel Failures: {lateral_panel_failures}
- Refined Rounds: {refined_rounds}
- Closure Overrides: {closure_overrides count, or none}
- Restated Goal: {restated_goal}

## Clarity Breakdown
| Dimension | Score | Weight | Weighted |
|-----------|-------|--------|----------|
| Goal Clarity | {s} | {w} | {s*w} |
| Constraint Clarity | {s} | {w} | {s*w} |
| Success Criteria | {s} | {w} | {s*w} |
| Context Clarity | {s} | {w} | {s*w} |
| **Total Clarity** | | | **{total}** |
| **Ambiguity** | | | **{1-total}** |

## Topology
{List every Round 0 confirmed top-level component. Active components must have coverage notes; deferred components must include the user-confirmed deferral reason and timestamp.}

| Component | Status | Description | Coverage / Deferral Note |
|-----------|--------|-------------|--------------------------|
| {component.name} | {active|deferred} | {component.description} | {covered acceptance criteria or deferral reason} |

## Established Facts
{List stable confirmed decisions promoted into `state.established_facts`, including source round, evidence, and disputed status when any fact was contradicted.}

## Trigger Metadata
{Summarize per-round trigger metadata: trigger label/status, affected component/dimension, prior -> new ambiguity direction, evidence, contradicted established fact when relevant, and disputed/unresolved rationale when applicable.}

## Lateral Review Panel
{Summarize convened panels: round, milestone transition or pre-answer trigger, personas dispatched, and the concrete findings folded into questions. Note any lateral_panel_failures.}

## Goal
{crystal-clear goal statement derived from interview, covering every active topology component}

## Constraints
- {constraint 1}
- {constraint 2}
- ...

## Non-Goals
- {explicitly excluded scope 1}
- {explicitly excluded scope 2}

## Acceptance Criteria
- [ ] {testable criterion 1}
- [ ] {testable criterion 2}
- [ ] {testable criterion 3}
- ...

## Deferrals
{List user-confirmed topology deferrals and scoring/pacing deferrals, including Convergence Pacing when applicable: no min-round floor, score-drop cap, or dampening; bidirectional scoring is the pacing mechanism.}

## Assumptions Exposed & Resolved
| Assumption | Challenge | Resolution |
|------------|-----------|------------|
| {assumption} | {how it was questioned} | {what was decided} |

## Technical Context
{brownfield: relevant codebase findings from focused repo inspection, canonical role-agent fact-finding, and bounded trace summary when --trace was active}
{greenfield: technology choices and constraints, plus bounded trace findings when --trace was active and relevant}

## Ontology (Key Entities)
{Fill from the FINAL round's ontology extraction, not just crystallization-time generation}

| Entity | Type | Fields | Relationships |
|--------|------|--------|---------------|
| {entity.name} | {entity.type} | {entity.fields} | {entity.relationships} |

## Ontology Convergence
{Show how entities stabilized across interview rounds using data from ontology_snapshots in state}

| Round | Entity Count | New | Changed | Stable | Stability Ratio |
|-------|-------------|-----|---------|--------|----------------|
| 1 | {n} | {n} | - | - | - |
| 2 | {n} | {new} | {changed} | {stable} | {ratio}% |
| ... | ... | ... | ... | ... | ... |
| {final} | {n} | {new} | {changed} | {stable} | {ratio}% |

## Residual Risks
{Required whenever the closure audit found gaps (Phase 4a runs regardless of ambiguity threshold): list each weakest component/dimension with its score and open gap, every closure-audit gap recorded instead of asked, and the rework risk of proceeding. Otherwise write "None — no closure-audit gaps found".}

## Interview Transcript
<details>
<summary>Full Q&A ({n} rounds)</summary>

### Round 1
**Q:** {question}
**A:** {answer}
**Ambiguity:** {score}% (Goal: {g}, Constraints: {c}, Criteria: {cr})

...
</details>
```

## Phase 5: Execution Bridge


After the spec is written, mark it `pending approval` and present execution options via the `ask` tool. Until the user selects an execution option, the deep-interview module MUST NOT run mutation-oriented shell commands, edit source files, commit, push, open PRs, invoke execution skills, or delegate implementation tasks:

**Question:** "Your spec is ready (ambiguity: {score}%). How would you like to proceed?"

The actual Phase 5 `ask` question MUST include `workflowGate: { stage: "deep-interview", kind: "execution" }`. Mark the ultragoal option with `"is_approval_option": true` (and no other option) so an explicit selection creates the user-origin pending approval record. The runtime replaces that option's label with its own fixed approval text naming the spec it executes; other labels may be written in the user's language and every option label must be distinct. Concrete `ask` input:

```json
{
  "questions": [{
    "id": "deep-interview-execution",
    "question": "Your spec is ready (ambiguity: {score}%). How would you like to proceed?",
    "workflowGate": { "stage": "deep-interview", "kind": "execution" },
    "options": [
      { "label": "Refine with ralplan consensus (Recommended — default for almost all specs)" },
      { "label": "Execute with ultragoal (only when spec is already implementation-ready and really simple)", "is_approval_option": true },
      { "label": "Continue research with autoresearch (research continuation, not execution)" },
      { "label": "Refine further" }
    ],
    "multi": false
  }]
}
```

This tagged question does not itself authorize or automatically start implementation. Only an explicit ultragoal selection may be consumed by the separate `gjc deep-interview approve-execution --json` action; require that action to succeed before invoking `/skill:ultragoal`. Research/refinement choices, custom responses, cancellation, timeout, and untagged asks do not grant execution approval.

**Options:**

1. **Refine with ralplan consensus (Recommended — default for almost all specs)**
   - Description: "Consensus-refine this spec with Planner/Architect/Critic, then stop for explicit execution approval. Maximum quality. Prefer this unless the spec is already implementation-ready and trivially simple."
   - Action: Only after the user selects this option, invoke `/skill:ralplan` with the spec file path as context. Ralplan is already the Planner → Architect → Critic consensus workflow, so no extra slash-skill flags are required or supported. When consensus completes and produces a plan in `.gjc/_session-{sessionid}/plans/`, stop with that plan marked `pending approval`; do not automatically invoke execution or any other execution skill.
   - Pipeline: `deep-interview spec → explicit approval to refine → ralplan → pending approval → separate execution approval`

2. **Execute with ultragoal (only when spec is already implementation-ready and really simple)**
   - Description: "Goal-tracked autonomous execution — drives the spec to completion with verification. Skip ralplan refinement only when the spec is concrete, low-risk, and trivially small."
   - Action: Only after the user explicitly selects this execution option, record that distinct approval through `gjc deep-interview approve-execution --json`, then invoke `/skill:ultragoal` with the spec file path as context. The handoff itself never grants approval and rejects an unapproved Crystal. The spec replaces ultragoal planning input. Recommend this only when the spec needs no further planning; otherwise route through ralplan refinement first.

3. **Continue research with autoresearch (research continuation, not execution)**
   - Description: "Feed the crystallized spec into an autoresearch mission to deepen research grounding before any implementation planning. This is not an execution path and implements nothing."
   - Action: Invoke `/skill:autoresearch` with the spec file path as context only after the user explicitly selects this option. The crystallized spec seeds the research mission, which then feeds the productification interview before any ralplan/ultragoal planning, per the chain deep-interview → autoresearch → productification interview → ralplan/ultragoal. Do not treat this as an execution handoff: no implementation happens here.

4. **Refine further**
   - Description: "Continue interviewing to improve clarity (current: {score}%)"
   - Action: Return to Phase 2 interview loop.

**IMPORTANT:** On explicit execution selection, **MUST** use the chosen bundled GJC workflow skill entrypoint (`/skill:ralplan` or `/skill:ultragoal`) inside the agent session. Before an approved Crystal can enter `/skill:ultragoal`, persist the user's separate execution decision with `gjc deep-interview approve-execution --json`; never attach approval to the handoff command. `gjc ralplan` is a native CLI that accepts the documented skill flags and seeds local `.gjc/_session-{sessionid}/state` receipts; agent sessions should still drive the consensus loop through `/skill:ralplan`. Implementation handoff defaults to `/skill:ultragoal`. The autoresearch option is a research continuation only and never an execution path. Do NOT implement directly. The deep-interview agent is a requirements agent, not an execution agent. If oversized initial context was summarized, pass the spec and prompt-safe summary forward, not the raw oversized source material. Without explicit execution selection, stop with the spec marked `pending approval`.

### Phase 5b: Handoff before chain

Before invoking `/skill:ralplan` or `/skill:ultragoal`, the ready Crystal must already expose its canonical versioned `spec_path`. Crystallization itself publishes that artifact and moves the workflow to the `handoff` phase; never issue a second direct spec write after Crystal publication. Verify readiness and reuse the returned `spec_path` with:

```
gjc deep-interview read --json
```

For a selected ralplan refinement path, hand off the already-published Crystal state without rewriting its spec:

```
gjc state handoff --mode deep-interview --to ralplan --json
```

Pass the canonical `spec_path` from `gjc deep-interview read --json` into `/skill:ralplan`. The state handoff is non-executing and does not grant execution approval. `/skill:ultragoal` still requires the separate `approve-execution` transition before its handoff.

### Approval-Gated Refinement Path (Recommended)

```
Stage 1: Deep Interview          Stage 2: ralplan consensus       Stage 3: Separate approval
┌─────────────────────┐    ┌───────────────────────────┐    ┌──────────────────────┐
│ Socratic Q&A        │    │ Planner creates plan      │    │ User chooses if/how  │
│ Ambiguity scoring   │───>│ Architect reviews         │───>│ execution proceeds   │
│ Lateral panel       │    │ Critic validates          │    │ via ultragoal (default) │
│ Spec crystallization│    │ Loop until consensus      │    │ no auto-handoff      │
│ Gate: ≤<resolvedThresholdPercent> ambiguity│    │ ADR + RALPLAN-DR summary  │    │                      │
└─────────────────────┘    └───────────────────────────┘    └──────────────────────┘
Output: spec.md            Output: consensus-plan.md        Output: pending approval
```

**Why 3 stages?** Each stage provides a different quality gate:
1. **Deep Interview** gates on *clarity* — does the user know what they want?
2. **ralplan consensus** gates on *feasibility* — is the approach architecturally sound?
3. **Separate approval** gates on *consent* — does the user explicitly choose an execution path?

Skipping any stage is possible but reduces quality assurance:
- Skip Stage 1 → execution may build the wrong thing (vague requirements)
- Skip Stage 2 → execution may plan poorly (no Architect/Critic challenge)
- Skip Stage 3 → no execution (just a refined plan), by design

</Steps>

<Tool_Usage>
- Use the `ask` tool for each interview question — provides clickable UI with contextual options
- For any option-bearing question, call `ask`; never print `Question:`/`Options:` blocks as assistant prose. If such a block was already printed, call `ask` with the same question/options as the very next action instead of waiting for a typed/prose answer
- Preserve the GJC `ask` tool path for native interaction; do not introduce parallel structured-question transport into this skill
- Use `read/search/find exploration or a bounded read-only planner/architect subagent` for brownfield codebase exploration (run BEFORE asking user about codebase)
- Use opus model (temperature 0.1) for ambiguity scoring — consistency is critical
- Round 0 topology confirmation happens before ambiguity scoring; Phase 2 scoring must honor locked topology and rotate targeting across active components when more than one is present
- Use `gjc deep-interview write` / `gjc deep-interview read` for interview state persistence; the initial and subsequent deep-interview state payloads must include `threshold_source` alongside `threshold`; do not edit `.gjc/_session-{sessionid}/state` directly without force override. For incremental scoring/maintenance updates, prefer the staged-transition verbs (`stage --for <transition> --input '<json>'`, `check`, `apply`, `discard`) — stage only the current delta (one round record by `round_key`, changed facts, or changed fields), never the whole transcript; `write` is incremental by default and replaces only with an explicit `--reset`; the session is inherited from `GJC_SESSION_ID`, revision CAS is runtime-owned, and the effective `current_ambiguity` is derived and clamped by the CLI at `apply`/`write` — read it from the command output rather than setting it yourself.
- Use the GJC workflow CLI to save the final spec at `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md` exactly; do not use `write`, `edit`, or `ast_edit` directly on `.gjc/` paths without force override.
- Use public GJC workflow entrypoints to bridge to ralplan or ultragoal only after explicit execution approval — never implement directly. Implementation handoff defaults to ultragoal.
- The lateral-review panel spawns read-only persona subagents (Task tool) in parallel with independent context; it is an assist layer, never an executor and never the completion authority
- Apply the Refine gate (Step 2b″), the Dialectic Rhythm Guard (Step 2a), and the Closure + Restate gates (Phase 4) through the `ask` tool, preserving `language.instruction` for each; if any of these gates has options, the assistant must call `ask` and must not print `Question:`/`Options:` blocks as assistant prose
- Use internal fragment auto-modes only at their documented hooks: `auto-answer-uncertain.md` as Step 2b′ after `ask` resolves and before scoring, and `lateral-review-panel.md` for the Phase 3 panel personas at ambiguity-milestone transitions and before synthesizing agent-supplied answers.
- Fragment auto-modes are loaded on demand as `kind: "skill-fragment"`; they are not public workflow skills, not slash-command/discoverable, and not `skill://` registrations.
</Tool_Usage>

<Examples>
<Good>
Kickoff with bounded trace evidence and machine-readable output:
```
gjc deep-interview --trace --standard "<idea>" --json
```
</Good>

<Good>
Final spec persistence with explicit corrupt-state recovery override:
```
gjc deep-interview --write --stage final --slug my-feature --spec ./final-spec.md --force --json
```
</Good>

<Good>
Bounded crystallization with an explicit slug and authenticated snapshot:
```
gjc deep-interview --crystallize --input '{"snapshot":{"revision":1,"start":0,"end":0,"digest":"<64 lowercase hex SHA-256>","messages":[{"index":0,"role":"user","content":"Build audit reports"}]},"current_revision":1,"items":[{"id":"goal:reports","kind":"goal","classification":"confirmed","statement":"Build audit reports","anchor":{"message_index":0,"quote":"Build audit reports"}}],"open_gaps":[],"conflicts":[]}' --slug audit-reports --json
```
The input is bounded and must cover the declared snapshot range exactly. A successful `ready`
result writes `deep-interview-audit-reports-v1.md` (or the next `spec_version`), while unresolved
gaps/conflicts remain non-ready and do not publish a spec. Execution still requires the separate
`gjc deep-interview approve-execution --json` action after the user chooses an execution path.
</Good>

<Good>
Targeting weakest dimension:
```
Scores: Goal=0.9, Constraints=0.4, Criteria=0.7
Next question targets Constraints (lowest at 0.4):
"You mentioned this should 'work on mobile'. Does that mean a native app,
a responsive web app, or a PWA? And are there specific devices or OS versions
you need to support?"
```
Why good: Identifies weakest dimension, explains why it is now the bottleneck, asks a specific question to improve it, and doesn't batch multiple topics.
</Good>

<Good>
Gathering codebase facts before asking:
```
[runs focused repo inspection or asks a canonical role agent: "find authentication implementation"]
[receives: "Auth is in src/auth/ using JWT with passport.js"]

Question: "I found JWT authentication with passport.js in `src/auth/` (pattern match from repo inspection).
For this new feature, should we extend the existing auth middleware or create
a separate authentication flow?"
```
Why good: Explored first, cited the repo evidence that triggered the question, then asked an informed confirmation question. Never asks the user what the code already reveals.
</Good>

<Good>
Lateral panel — contrarian persona:
```
Round 5 | Targeting: Constraints | Lateral panel: progress→refined (contrarian) | Ambiguity: 42%

You've said this needs to support 10,000 concurrent users. What if it only
needed to handle 100? Would the architecture change fundamentally, or is
the 10K number an assumption rather than a measured requirement?
```
Why good: The lateral panel's contrarian persona challenges a specific assumption (scale requirement) that could dramatically simplify the solution.
</Good>

<Good>
Standing early-exit option with warning:
```
Round 2 | Component: Search | Targeting: Success Criteria | Why now: ranking quality has no testable bar yet | Ambiguity: 35%

How should we judge that search ranking is good enough to ship?
  [Top-3 hit rate on a fixed query set] [Manual review of 20 queries] [No ranking bar for v1]
  [This is enough — stop at current ambiguity (35%)]

User selects: This is enough — stop at current ambiguity (35%)
System: (records exit_reason=user_enough, exit_round=2, exit_ambiguity=0.35)
"Current ambiguity is 35% (threshold: <resolvedThresholdPercent>). Areas still unclear:
  - Success Criteria: 0.5 (How do we verify the search ranking algorithm works correctly?)
  - Constraints: 0.6 (No performance targets defined yet)
Proceeding may require rework; these gaps go into the spec as residual risks."
→ Phase 4 closure audit + Restate gate → spec with Exit Reason: user_enough
```
Why good: The exit is one click away on every round, even round 2 and even well above the threshold; the user still sees the residual risk, and the spec records the real ambiguity instead of pretending the threshold was met.
</Good>

<Good>
Ontology stabilization — ask, then watch it converge:
```
Round 6 | Targeting: Goal Clarity | Why now: the core entity is still unstable across rounds, so feature questions would compound ambiguity | Ambiguity: 38%

"Across the last rounds you've described this as a workflow, an inbox, and a planner. Which one is the core thing this product IS, and which are supporting views?"

→ Round 7 entities: User, Task, Project (stability: 67%)
→ Round 8 entities: User, Task, Project, Tag (stability: 100% — all 4 stable across 2 rounds)
```
Why good: An ontology-style question stabilizes the core noun before drilling into features; the stability ratio then climbing to 100% across consecutive rounds is the mathematical signal that the domain model has converged.
</Good>

<Bad>
Batching multiple questions:
```
"What's the target audience? And what tech stack? And how should auth work?
Also, what's the deployment target?"
```
Why bad: Four questions at once — causes shallow answers and makes scoring inaccurate.
</Bad>

<Bad>
Proceeding despite high ambiguity:
```
"Ambiguity is at 45% but we've done 5 rounds, so let's start building."
```
Why bad: 45% ambiguity means nearly half the requirements are unclear. The mathematical gate exists to prevent exactly this.
</Bad>
</Examples>

<Escalation_And_Stop_Conditions>
- **Hard cap at 100 rounds**: Proceed with whatever clarity exists, noting the risk
- **Continuation contract**: ordinary answered rounds auto-continue to the next weakest-dimension question with no generic continue/cancel/clear ask; stopping is reserved for threshold + closure gates, explicit user exit, invocation/resume suitability, or bounded safety recovery
- **Early exit (any round, standing option)**: every interview-round `ask` from round 1 offers `This is enough — stop at current ambiguity ({score}%)`; selecting it (or an equivalent early-proceed reply) records `exit_reason: "user_enough"` with `exit_ambiguity`, shows the residual-risk warning when ambiguity > threshold, then crystallizes the spec
- **User says "stop", "cancel", "abort"**: Stop immediately, save state for resume (no spec; distinct from the early-exit option)
- **Ambiguity stalls** (same score +-0.05 for 3 rounds): Activate Ontologist mode to reframe
- **All dimensions at 0.9+**: Skip to spec generation even if not at round minimum
- **Codebase exploration fails**: Proceed as greenfield, note the limitation
</Escalation_And_Stop_Conditions>

<Final_Checklist>
- [ ] Phase 0 ran before anything: threshold resolved and first line emitted as `Deep Interview threshold: <resolvedThresholdPercent> (source: <resolvedThresholdSource>)`; state and spec metadata record both `threshold` and `threshold_source`
- [ ] `language.instruction` preserved across announcements, questions, options, progress reports, and spec prose when present
- [ ] User-facing natural-language prose, including generated prose clauses/cells inside round lines or tables, was silently self-proofread once according to `language.instruction`, while code/paths/commands/keys/table or round structure/fixed labels/status tokens/quotes/threshold markers/fixed paths remained unchanged
- [ ] Oversized initial context/history summarized before scoring, question generation, spec generation, or handoff
- [ ] Round 0 topology gate completed before scoring; `topology.confirmed_at` persisted
- [ ] Ambiguity scored and displayed every round, naming the weakest component/dimension target (rotating across active components when N > 1)
- [ ] Lateral panel convened at milestone transitions (and before synthesizing agent-supplied answers) with parallel read-only personas
- [ ] Substantive free-text answers passed the Refine gate when required; nonempty Other questions/objections were explained and the same decision rephrased without scoring, supplied corrections were applied, and Round 0/intent-review gates required listed confirmation selections even for typed assent; dialectic rhythm guard forced a user question after 3 agent-resolved answers; any auto-answer threshold crossing explicitly confirmed
- [ ] Closure / Acceptance Guard and the one-sentence Restate gate both passed before crystallization
- [ ] Interview reached ambiguity ≤ threshold OR an explicit early exit with warning
- [ ] Every interview-round `ask` from round 1 ended with the standing `This is enough — stop at current ambiguity ({score}%)` option; a user early exit persisted `exit_reason: "user_enough"`, `exit_round`, and `exit_ambiguity`, and the spec reports Exit Reason, Ambiguity at Exit, and Residual Risks
- [ ] Kickoff flags matched the native contract: `--trace` and `--json` remained optional, bounded, and non-authorizing
- [ ] Ordinary answered rounds auto-continued to the next weakest-dimension question with no generic continue/cancel/clear ask; any stop matched a legitimate terminal condition (threshold + closure gates, explicit user exit, invocation/resume suitability, or bounded safety recovery)
- [ ] Spec persisted to `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md` exactly via the GJC CLI (use `--force` only for corrupt-state recovery; no direct `.gjc/` edits), covering every active topology component plus goal/constraints/acceptance criteria/clarity/ontology/transcript
- [ ] `--crystallize` received required `--input <json-or-@file>` and `--slug <slug>`; its snapshot is bounded, contiguous, digest-bound, and matched to the live transcript revision
- [ ] A ready Crystal persisted the versioned `.gjc/_session-{sessionid}/specs/deep-interview-{slug}-v{spec_version}.md` artifact; `needs-questions`, `stale`, and `superseded` results did not publish a spec
- [ ] Every Crystal recorded `execution_approval: not-approved`; only a separate explicit `gjc deep-interview approve-execution --json` transition can authorize execution, never crystallization or handoff
- [ ] Spec metadata includes the auto/lateral counters (`auto_answered_rounds`, `lateral_reviews`, `refined_rounds`, `architect_failures`, `lateral_panel_failures`)
- [ ] Execution bridge presented via `ask`; execution invoked only after explicit approval through a public workflow entrypoint (never direct implementation); state cleaned up after handoff
</Final_Checklist>

<Advanced>
## Configuration

Optional settings in `.gjc/config.yml`:

```yaml
gjc:
  deepInterview:
    ambiguityThreshold: 0.7
```

## Resume

If interrupted, run `/skill:deep-interview` again. The skill resumes from GJC workflow state via `gjc deep-interview read`; do not read or edit `.gjc/_session-{sessionid}/state` files directly unless an explicit force override is active.

## Approval-Gated Pipeline: deep-interview → ralplan → pending approval

See the Phase 5b "Approval-Gated Refinement Path" diagram for the full flow. In short: interview → spec at `.gjc/_session-{sessionid}/specs/deep-interview-{slug}.md` → user selects "Refine with ralplan consensus" → `/skill:ralplan` (Planner/Architect/Critic consensus, plan written to `.gjc/_session-{sessionid}/plans/`) → stop at `pending approval`. Execution is always a separate approval-gated step; deep-interview and ralplan never auto-invoke ultragoal just because a spec or plan exists.

## Integration with Ralplan Gate

The ralplan pre-approval gate already redirects vague prompts to planning. Deep interview can serve as an alternative redirect target for prompts that are too vague even for ralplan:

```
Vague prompt → ralplan gate → deep-interview (if extremely vague) → ralplan (with clear spec) → pending approval → explicitly approved execution
```

## Ambiguity Score Interpretation

| Score Range | Meaning | Action |
|-------------|---------|--------|
| 0.0 - 0.1 | Crystal clear | Proceed immediately |
| At or below the resolved threshold | Clear enough | Proceed |
| Above the resolved threshold with minor gaps | Some gaps | Continue interviewing |
| Moderate ambiguity | Significant gaps | Focus on weakest dimensions |
| High ambiguity | Very unclear | May need reframing (panel ontology escalation) |
| Extreme ambiguity | Almost nothing known | Early stages, keep going |
</Advanced>

Task: Use the user request appended after this skill as the final `User:` line.
