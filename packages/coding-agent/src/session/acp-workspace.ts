import type { Model, SimpleStreamOptions } from "@gajae-code/ai/core";
import type { SessionManager } from "./session-manager";

/** Embedded sessions share a process, not a workspace. Resolve at dispatch, including after a move. */
export function withAcpWorkspace(
	model: Model,
	options: SimpleStreamOptions,
	manager: SessionManager,
): SimpleStreamOptions {
	if (model.api === "devin-acp" && options.devinAcp?.cwd === undefined)
		return { ...options, devinAcp: { ...options.devinAcp, cwd: manager.getCwd() } };
	if (model.api === "antigravity-acp" && options.antigravityAcp?.cwd === undefined)
		return { ...options, antigravityAcp: { ...options.antigravityAcp, cwd: manager.getCwd() } };
	return options;
}
