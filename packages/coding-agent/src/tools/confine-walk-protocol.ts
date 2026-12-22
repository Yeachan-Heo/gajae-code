import type {
	AstFindOptions,
	AstFindResult,
	AstReplaceOptions,
	AstReplaceResult,
	GlobMatch,
	GlobOptions,
	GlobResult,
	GrepMatch,
	GrepOptions,
	GrepResult,
} from "@gajae-code/natives";
import type { BuildDirectoryTreeOptions, DirectoryTree } from "../workspace-tree";

/** argv[1] of a compiled gjc binary started as the confined walk worker. */
export const CONFINE_WALK_WORKER_ARG = "--internal-confine-walk-worker";

/**
 * One walk a tool asks for. `signal` is replaced by killing the worker. `stream` asks
 * `grep` to send each match as it is found.
 */
export type ConfineWalkOperation =
	| { op: "directory"; root: string; directory: string; options: BuildDirectoryTreeOptions }
	| { op: "grep"; root: string; stream: boolean; options: Omit<GrepOptions, "signal"> }
	| { op: "glob"; root: string; options: Omit<GlobOptions, "signal"> }
	| { op: "astGrep"; root: string; options: Omit<AstFindOptions, "signal"> }
	| { op: "astEdit"; root: string; options: Omit<AstReplaceOptions, "signal"> };

/**
 * The single request a walk worker reads from stdin: the operation with `root` replaced
 * by the canonical root the session pinned, and `rootId` its `"<dev>:<ino>"`.
 */
export type ConfineWalkRequest = ConfineWalkOperation & { rootId: string };

export type ConfineWalkResult = DirectoryTree | GrepResult | GlobResult | AstFindResult | AstReplaceResult;

export type ConfineWalkMatch = GlobMatch | GrepMatch;

/** One JSON line the worker writes to stdout. `match` lines stream before `result`. */
export type ConfineWalkResponse =
	| { type: "match"; match: ConfineWalkMatch }
	| { type: "result"; result: ConfineWalkResult }
	| { type: "error"; message: string };
