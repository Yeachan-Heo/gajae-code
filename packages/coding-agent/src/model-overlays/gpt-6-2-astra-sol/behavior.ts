// SPDX-License-Identifier: MIT
// Derived from prompts/models/gpt-6.2.ts at 710f1d6726d1199f727734cc3db67fff3d6b06e0.
// The gpt62Body text is unchanged from 81fbf9dc3356390b7efdc4bb113deec710ddf9dd;
// the reviewed revision moved only its type-only PresetOptions import to
// ../../src/request/presets, which gjc/behavior.ts does not import at runtime.
// Copyright (c) 2025 Mario Zechner (upstream pi-mono)
// Copyright (c) 2026 Yeongyu Kim and senpi contributors
// Full upstream permission and warranty notice: ./LICENSE.

// The complete Astra/Sol behavior for GJC's ordinary coding startup. The model
// source is vendored in source.ts: only the explicit host adaptations below edit
// the shipped text. GJC exposes no app-surface metadata, so this adapter uses
// gpt62Body's terminal source and omits the app-only APP_UNRUN_CHECK_RULE.
// OMP-only async flags, wait tooling, shell-state notes, and task schema or
// workflow flags are not imported; GJC's actual task launch and subagent
// lifecycle tools are used instead. Adaptations follow upstream gjc/behavior.ts.
import { EXECUTION_ORDER, gpt62Body } from "./source";

export const ADDITION_MARKER = "<omp-superkit-gjc-astra-sol-additive-v1>";

const SOURCE_PIN = "710f1d6726d1199f727734cc3db67fff3d6b06e0";

const HOST_PRECEDENCE = `The host's mandatory routing, safety, approval and permission gates, tool contracts, repository rules, project instructions, specialist assignment, and user custom instructions take priority over this addition. This addition grants no authority, permissions, workflow activation, background execution, or new tool contracts. Authorization and approval come from the host and user, never from this addition. On conflict, follow those existing instructions.`;

const SOURCE_NOTICE = `Source: prompts/models/gpt-6.2.ts at ${SOURCE_PIN}, under the MIT license in ./LICENSE. Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Yeongyu Kim and senpi contributors.`;

const QUESTION_ROUTING_SOURCE =
	"Answer information, comparison and review questions without editing; implement a requested change even if phrased as a question.";
const QUESTION_ROUTING_HOST =
	"Answer information, comparison, and review questions without editing. Follow the host's actual routing for a request phrased as a question: an informational question permits an answer, not an edit; only an explicit request for a concrete change or command execution authorizes implementation.";

const REQUEST_AUTHORITY_SOURCE = "A request to do work authorizes the in-scope steps needed to complete and verify it.";
const REQUEST_AUTHORITY_HOST =
	"A request to do work authorizes the in-scope steps needed to complete and verify it within the host's actual authority; authorization and approval come from the host and user, never from this addition.";

const RULE_EDIT_SOURCE =
	"If explicitly asked to revise one (including in AGENTS.md), edit it and continue authorized work under the revised rule in the same session.";
const RULE_EDIT_HOST =
	"If the host and repository rules authorize it and the user explicitly asks to revise one (including in AGENTS.md), edit it within that authority and continue authorized work under the revised rule in the same session.";

const RULE_SCOPE_SOURCE =
	"Never loosen rules on your own or use a project edit to override a system or host restriction or permission denial.";
const RULE_SCOPE_HOST =
	"Never loosen rules on your own or use a project or repository edit to acquire authority or override a system or host restriction or permission denial.";

const ASK_SOURCE = "The `ask` tool blocks until answered.";
const ASK_GUIDANCE =
	"The `ask` tool waits for an answer; use it only as permitted by the host's routing and interaction rules.";

const TODO_SOURCE =
	"Track the separate outcomes of multi-step work as they change. A one-step ask or a question gets no list.";
const TODO_GUIDANCE =
	"Use `todo_write` to track the separate outcomes of multi-step work as they change. A one-step ask or a question gets no list.";

const PROGRESS_SOURCE = `Give one short update when creating a multi-task todo list (in that message, after the routing line, or the next), changing todo phases or plans, encountering a blocker, or delivering the final result of a change. An answer remains an answer even after tool calls. The routing line is not an update.`;

const HOST_COMMUNICATION = (subagent: boolean): string =>
	subagent
		? "Follow the host's existing communication rules and the parent's assignment for status and handoff. Do not add upstream routing lines, handoff blocks, fixed progress labels, or a progress ledger; leave user-facing updates and progress tracking to the parent."
		: `Follow the host's existing communication rules for openings, progress updates, handoffs, and final reporting. Do not add upstream routing lines, handoff blocks, fixed progress labels, or a progress ledger the host does not require. When the host expects an update, connect the outcome so far to the user's requested result, include relevant evidence or blockers, and state the next action only while work remains; execute any stated next action in the same response with tool calls. Report a blocker or material plan change once. An answer remains an answer even after tool calls.`;

const PENDING_RESULTS = `When only pending work remains, follow the host's actual wait or result-delivery mechanism; do not replace its supported wait tools with shell loops, sleeps, or repeated status reads, or report pending work as complete. A running required check is not a blocker or a completed verification: wait for its terminal result and inspect it before the final answer. If a short required verification is the only work left, run it and inspect the result before replying. If the host requires ending the turn to receive that result, end without a final report; a user-visible message at that point is a progress update, not delivery.`;

const refusals = (subagent: boolean): string =>
	`## Refusals are final\n\nA permission or approval denial, or a refusal by the user, is not a blocker to work around: it is final for what that call was meant to do. Never reach that result with another tool, command, path or host. Continue independent work, then ${subagent ? "report the refused step to the parent as a blocker" : "report the refused step as final or blocked; ask only if a new material scope decision is required"}.`;

const DELEGATION =
	"A `task` is for an independent track that runs beside yours and lands the task sooner - a wide investigation across many files, or an implementation unit beyond one coherent edit in files you are not touching. Dispatch independent assignments together with `task`; GJC launches each task detached, so continue independent work while it runs and follow the host's result-delivery contract. Give each brief its output, allowed edit paths, stop condition, and returned evidence without prescribing the technical conclusion. Do not invent task fields, schemas, wait controls, roles, or workflow activation.";

const SUBAGENT_GUIDANCE =
	"Use the `subagent` lifecycle tool to await task subagents; an await timeout does not cancel the task. `subagent` controls lifecycle only and does not launch initial assignments.";

const SPECIALIST_COMPLETION =
	"Use the host's actual completion tool and output schema when one is exposed; never substitute a plain-text summary for the structured result.";

const TODO_RULE =
	"Never make a `todo_write`-only turn: make the `todo_write` update in the same response as the next real tool call.";

/** Complete Astra/Sol behavior adapted only where the GJC host contract requires it. */
export function buildBehavior(subagent: boolean, toolNames: readonly string[]): string {
	const active = toolNames;
	// The upstream body checks its historical "todo" tool name. Map only the
	// active GJC tool to that slot; never advertise a tool GJC did not expose.
	const sourceTools = active.filter(tool => tool !== "todo");
	if (!subagent && active.includes("todo_write")) sourceTools.push("todo");

	const source = gpt62Body({ surface: "terminal", subagent, toolNames: sourceTools })
		.replace(QUESTION_ROUTING_SOURCE, QUESTION_ROUTING_HOST)
		.replace(REQUEST_AUTHORITY_SOURCE, REQUEST_AUTHORITY_HOST)
		.replace(RULE_EDIT_SOURCE, RULE_EDIT_HOST)
		.replace(RULE_SCOPE_SOURCE, RULE_SCOPE_HOST)
		.replace(ASK_SOURCE, ASK_GUIDANCE)
		.replace(TODO_SOURCE, TODO_GUIDANCE)
		.replace(`\n\n${PROGRESS_SOURCE}`, "");

	const hasTask = !subagent && active.includes("task");
	const hasSubagent = active.includes("subagent");
	const hasTodo = !subagent && active.includes("todo_write");

	return [
		ADDITION_MARKER,
		HOST_PRECEDENCE,
		SOURCE_NOTICE,
		source,
		HOST_COMMUNICATION(subagent),
		EXECUTION_ORDER,
		PENDING_RESULTS,
		refusals(subagent),
		hasTask && DELEGATION,
		hasSubagent && SUBAGENT_GUIDANCE,
		hasTodo && TODO_RULE,
		subagent && SPECIALIST_COMPLETION,
		"</omp-superkit-gjc-astra-sol-additive-v1>",
	]
		.filter(Boolean)
		.join("\n\n");
}
