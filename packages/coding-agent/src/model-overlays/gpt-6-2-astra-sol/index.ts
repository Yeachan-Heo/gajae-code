// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Yeongyu Kim and senpi contributors

import { ADDITION_MARKER, buildBehavior } from "./behavior";
import { isGpt62Model, type Model } from "./model-matchers";

/**
 * Overlay context from the before_agent_start hook.
 * Subset of GJC's extension API compatible with this overlay.
 */
export interface BeforeAgentStartEvent {
	systemPrompt: string[];
}

export interface SessionMetadata {
	kind: "main" | "sub";
	taskDepth: number;
	parentTaskPrefix?: string;
	currentAgentType?: string;
}

export interface OverlayContext {
	model?: Model;
	sessionMetadata?: SessionMetadata;
	getActiveTools(): string[];
}

export interface OverlaySelection {
	status: "applied" | "skipped" | "refused";
	reason: string;
	systemPrompt: string[];
}

/** Apply the shared GPT-6.2 Astra/Sol and GPT-6.3 Astra overlay when all contracts are valid. */
export function selectBehaviorOverlay(event: BeforeAgentStartEvent, ctx: OverlayContext): OverlaySelection {
	const unchanged = (status: "skipped" | "refused", reason: string): OverlaySelection => ({
		status,
		reason,
		systemPrompt: event.systemPrompt,
	});

	// Snapshot this invocation's live model context
	const model = ctx.model;
	if (
		!model ||
		typeof model.id !== "string" ||
		!model.id.trim() ||
		(model.name !== undefined && typeof model.name !== "string")
	) {
		return unchanged("skipped", "unknown-model");
	}

	if (!isGpt62Model(model)) {
		return unchanged("skipped", "non-target-model");
	}

	// Validate session metadata
	const metadata = ctx.sessionMetadata;
	if (
		!metadata ||
		!["main", "sub"].includes(metadata.kind) ||
		!Number.isInteger(metadata.taskDepth) ||
		metadata.taskDepth < 0
	) {
		return unchanged("refused", "unknown-session-role");
	}

	if (
		metadata.kind === "main" &&
		(metadata.taskDepth !== 0 || metadata.currentAgentType !== undefined || metadata.parentTaskPrefix !== undefined)
	) {
		return unchanged("refused", "contradictory-main-role");
	}

	// Validate system prompt structure
	if (
		!Array.isArray(event.systemPrompt) ||
		event.systemPrompt.length === 0 ||
		!event.systemPrompt.every(block => typeof block === "string")
	) {
		return unchanged("refused", "invalid-prompt-blocks");
	}

	// Never append a marker twice
	if (event.systemPrompt.some(block => block.includes(ADDITION_MARKER))) {
		return unchanged("refused", "preexisting-addition-marker");
	}

	// Validate tool contract
	let tools: unknown;
	try {
		tools = ctx.getActiveTools();
	} catch {
		return unchanged("refused", "unknown-tool-contract");
	}

	if (!Array.isArray(tools) || !tools.every(tool => typeof tool === "string")) {
		return unchanged("refused", "unknown-tool-contract");
	}

	// All checks passed; apply the overlay
	return {
		status: "applied",
		reason: "additive-only",
		systemPrompt: [...event.systemPrompt, buildBehavior(metadata.kind === "sub", tools)],
	};
}

/**
 * Apply the shared GPT-6.2 Astra/Sol and GPT-6.3 Astra overlay to a matching system prompt.
 * The historical directory and API names retain the vendored prompt's provenance.
 * OpenAI recommends starting GPT-6.3 Astra with the existing prompt:
 * https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra
 * This is called at the before_agent_start point to inject the overlay.
 */
export function applyGpt62OverlayToSystemPrompt(
	systemPrompt: string[],
	model: Model | undefined,
	isSubagent: boolean,
	toolNames: string[],
): string[] {
	if (
		!model ||
		typeof model.id !== "string" ||
		!model.id.trim() ||
		(model.name !== undefined && typeof model.name !== "string") ||
		!isGpt62Model(model)
	) {
		return systemPrompt;
	}

	// Check if overlay is already applied
	if (systemPrompt.some(block => block.includes(ADDITION_MARKER))) {
		return systemPrompt;
	}

	return [...systemPrompt, buildBehavior(isSubagent, toolNames)];
}
