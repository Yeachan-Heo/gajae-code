import type { GlobMatch, GlobOptions, GlobResult, GrepMatch, GrepOptions, GrepResult } from "@gajae-code/natives";

/** argv[1] of a compiled gjc binary started as the confined `search`/`find` walk worker. */
export const CONFINE_WALK_WORKER_ARG = "--internal-confine-walk-worker";

/**
 * The single request a walk worker reads from stdin. `signal` is replaced by killing the
 * worker. `stream` asks `grep` to send each match as it is found.
 */
export type ConfineWalkRequest =
	| { op: "grep"; root: string; stream: boolean; options: Omit<GrepOptions, "signal"> }
	| { op: "glob"; root: string; options: Omit<GlobOptions, "signal"> };

export type ConfineWalkResult = GrepResult | GlobResult;

export type ConfineWalkMatch = GlobMatch | GrepMatch;

/** One JSON line the worker writes to stdout. `match` lines stream before `result`. */
export type ConfineWalkResponse =
	| { type: "match"; match: ConfineWalkMatch }
	| { type: "result"; result: ConfineWalkResult }
	| { type: "error"; message: string };
