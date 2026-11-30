import type { GlobMatch, GlobOptions, GlobResult, GrepOptions, GrepResult } from "@gajae-code/natives";

/** argv[1] of a compiled gjc binary started as the confined `search`/`find` walk worker. */
export const CONFINE_WALK_WORKER_ARG = "--internal-confine-walk-worker";

/** The single request a walk worker reads from stdin. `signal` is replaced by killing the worker. */
export type ConfineWalkRequest =
	| { op: "grep"; root: string; options: Omit<GrepOptions, "signal"> }
	| { op: "glob"; root: string; options: Omit<GlobOptions, "signal"> };

/** One JSON line the worker writes to stdout. `match` lines stream glob matches before `result`. */
export type ConfineWalkResponse =
	| { type: "match"; match: GlobMatch }
	| { type: "result"; result: GrepResult | GlobResult }
	| { type: "error"; message: string };
