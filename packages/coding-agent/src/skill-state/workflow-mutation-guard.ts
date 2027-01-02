import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as nodeModule from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as nodeUrl from "node:url";
import type { AgentTool } from "@gajae-code/agent-core";
import { logger } from "@gajae-code/utils";
import { canonicalEnvKey, type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { getShellConfig, projectSafeSpawnEnv, stripProjectSpawnHooks } from "@gajae-code/utils/shell-config";
import { isAutoresearchAuthorizedResearchPath } from "../autoresearch/git";
import { expandApplyPatchToEntries } from "../edit/modes/apply-patch";
import {
	GJC_SESSION_PREFIX,
	sessionDirName,
	modeStatePath as sessionModeStatePath,
} from "../gjc-runtime/session-layout";
import { resolveGjcSessionForRead } from "../gjc-runtime/session-resolution";
import { ModeStateSchema } from "../gjc-runtime/state-schema";
import { workflowEnvelopeChecksumStatus } from "../gjc-runtime/state-writer";
import { migrateLegacyStopMarkersForProject } from "../gjc-runtime/ultragoal-cancellation";
import {
	recordUltragoalGuardRefusal,
	UltragoalGuardRefusalNotRecordedError,
	type UltragoalLedgerEvent,
	ultragoalGuardRefusalResolutionCommand,
} from "../gjc-runtime/ultragoal-runtime";
import { getSkillManifest } from "../gjc-runtime/workflow-manifest";
import { LocalProtocolHandler, resolveLocalUrlToPath } from "../internal-urls/local-protocol";
import { isGithubReadOnlyArgs } from "../tools/github-side-effect";
import { getActiveWorkspaceConfinement, resolveToCwd } from "../tools/path-utils";
import { ToolError } from "../tools/tool-errors";
import type { WorkspaceConfinement } from "../tools/workspace-confine";
import { listActiveSkills, readVisibleSkillActiveState, type SkillActiveEntry } from "./active-state";
import {
	type CanonicalGjcWorkflowSkill,
	sanctionedWorkflowStateCommand,
	workflowModeStateFileName,
} from "./workflow-state-contract";

export const DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE =
	"Deep-interview phase boundary: continue gathering context/questions/risks and emit a handoff/spec before code edits. Mutation tools and patch execution are blocked while deep-interview is active; finalize specs through `gjc deep-interview --write --stage final` or hand off to an execution phase.";
export const WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE =
	".gjc workflow state and artifacts are runtime-owned. Agent mutation tools cannot edit `.gjc/**`; use the sanctioned `gjc` CLI instead.";
export const RALPLAN_MUTATION_BLOCK_MESSAGE =
	"Ralplan planning phase boundary: keep refining the consensus plan and persist plan artifacts through `gjc ralplan --write` (stage scratch files under a temp dir if needed). Product-code mutation tools and patch execution are blocked while ralplan is active; mutate only after the plan is approved and execution begins.";
export const ULTRAGOAL_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE =
	"Ultragoal goal-planning phase boundary: finish goal planning and record goals through `gjc ultragoal` before editing code. Product-code mutation tools and patch execution are blocked until goal planning completes and execution begins.";
export const AUTORESEARCH_MUTATION_BLOCK_MESSAGE =
	"Autoresearch research-only boundary: this workflow produces findings, evidence, and a verdict — never product code. Product-code mutation tools and patch execution are blocked everywhere, on every branch. Write the root `autoresearch.sh` only with direct file tools; mission state stays writable through the sanctioned `gjc autoresearch` CLI. Run experiments through the `python` tool, or finish the mission and hand off to an approved implementation workflow.";
export const GUARD_REFUSAL_RESOLVABLE_NOTE =
	"A guard refusal with a workable alternative is resolvable, not a human-only blocker: it does not justify `human_blocked`, a pause, an `ask`, or completing without verification. Use the named workable alternative instead (in an active Ultragoal run, a complete checkpoint that passes the quality gate clears earlier refusals, or record an active `gjc ultragoal checkpoint` naming the refusal event id together with the alternative used).";

/** Resolve the phase-boundary block message for the active planning skill. */
function planningPhaseBlockMessage(skill: CanonicalGjcWorkflowSkill): string {
	if (skill === "ralplan") return RALPLAN_MUTATION_BLOCK_MESSAGE;
	if (skill === "autoresearch") return AUTORESEARCH_MUTATION_BLOCK_MESSAGE;
	if (skill === "ultragoal") return ULTRAGOAL_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE;
	return DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE;
}

/**
 * Tools whose execute path can mutate product state. `github` is included so
 * side-effect ops share this guard. `eval` and `python` run code that can write
 * files without going through edit, write, or bash.
 */
export const WORKFLOW_MUTATION_TOOL_NAMES = [
	"edit",
	"write",
	"ast_edit",
	"bash",
	"github",
	"eval",
	"python",
	"subsession",
] as const;

const BLOCKED_TOOL_NAMES = new Set<string>(WORKFLOW_MUTATION_TOOL_NAMES);
const AUTORESEARCH_HARNESS_FILE_TOOL_NAMES = new Set(["edit", "write"]);

export function isWorkflowMutationTool(name: string): boolean {
	return BLOCKED_TOOL_NAMES.has(name);
}
/**
 * Only `/dev/null` is exempt. `/dev/stdout`, `/dev/stderr`, and `/dev/fd/<n>` are descriptor
 * aliases: `exec 1<>src/product.ts; printf x >/dev/stdout` reaches a real repository file
 * through a rebound descriptor, so they must stay blocked.
 */
const DEVICE_SINK_PATHS = new Set(["/dev/null"]);
/** Bash write forms the plain `>`/`>>` scanner misses: clobber, dup-to-path, and read-write open. */
const BASH_EXTENDED_WRITE_RE = /(?:>\||<>|>&(?![\s;&|]*(?:\d+|-)(?:[\s;&|]|$)))\s*([^\s;&|]+)/g;
/** Descriptor rebinding is not statically resolvable; any `exec` redirection forces a fail-closed verdict. */
const BASH_EXEC_REDIRECT_RE = /(?:^|[;&|\n])\s*(?:sudo\s+)?exec\b[^;&|\n]*[<>]/i;

const ARCHIVE_OR_SQLITE_BASE_RE = /^(.+?\.(?:tar\.gz|sqlite3|sqlite|db3|zip|tgz|tar|db))(?:$|:)/i;
const INTERNAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const VIM_FILE_SWITCH_RE = /^\s*:(?:e|e!|edit|edit!)(?:\s+([^<\r\n]+))?(?:<CR>|\r|\n|$)/i;
/** One assignment value; quoted parts may contain spaces (`NODE_OPTIONS='--a --b' node x.js`). */
const BASH_ASSIGNMENT_VALUE_SOURCE = `(?:'[^']*'|"(?:\\\\[\\s\\S]|[^"\\\\])*"|\\\\[\\s\\S]|[^\\s'"\\\\])*`;
/**
 * Executable wrappers that run their operand as a command (`command rm x`,
 * `env rm x`, `exec rm x`). Bash resolves through them, so the mutator that
 * follows is a real write. Left unmodeled they produced no target and no
 * unknown flag, letting a mutation cross the planning boundary. `env` may
 * carry `NAME=value` assignments before the wrapped command.
 */
const BASH_COMMAND_WRAPPER_SOURCE = `(?:(?:command|builtin|exec|nohup|nice|ionice|stdbuf|setsid|time|env)\\s+(?:-[^\\s]+\\s+(?:\\d+\\s+)?|\\w+=${BASH_ASSIGNMENT_VALUE_SOURCE}\\s+)*)*`;
/**
 * Shell keywords that open a NEW command position without a `;`/`|`/`&`
 * separator in front of the command word (`then rm x`, `do rm x`, `else rm x`).
 * Normalizing them to separators lets the existing mutation regexes see the
 * command position instead of treating `then rm` as one opaque word.
 */
const BASH_COMMAND_POSITION_KEYWORD_RE = /(?:^|[;&|(\n{}])\s*(?:then|else|elif|do|in|\{|!)(?=\s)/gi;
const BASH_MUTATION_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:tee|touch|rm|mkdir|cp|mv|install|truncate|chmod|ln|rsync)\\b([^;&|()\\n]*)|(?:^|[^<>])(?:>>?|\\d>>?)\\s*([^\\s;&|]+)`,
	"gi",
);
/** Command-word extractor; must accept the same prefixes as `BASH_MUTATION_COMMAND_RE`. */
const BASH_MUTATION_COMMAND_NAME_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(tee|touch|rm|mkdir|cp|mv|install|truncate|chmod|ln|rsync)\\b`,
	"i",
);
/** rsync long options that take a separate argument when not written as `--name=value`. */
const RSYNC_ARG_OPTIONS = new Set(
	"address backup-dir block-size bwlimit cc checksum-choice checksum-seed chmod chown compare-dest compress-choice compress-level confine-root contimeout copy-as copy-dest debug early-input exclude exclude-from files-from filter groupmap iconv include include-from info link-dest log-file log-file-format max-alloc max-delete max-size min-size modify-window only-write-batch out-format outbuf partial-dir password-file port protocol read-batch remote-option rsh rsync-path skip-compress sockopts stderr stop-after stop-at suffix temp-dir timeout usermap write-batch zc zl".split(
		" ",
	),
);
/** Every rsync long option this guard understands without an argument (including boolean delete/source flags). */
const RSYNC_NO_ARG_OPTIONS = new Set(
	"8-bit-output acls append append-verify archive atimes backup blocking-io checksum compress copy-devices copy-dirlinks copy-links copy-unsafe-links crtimes cvs-exclude daemon del delay-updates delete delete-after delete-before delete-delay delete-during delete-excluded delete-missing-args devices dirs dry-run executability existing fake-super force from0 fsync fuzzy group hard-links help human-readable ignore-errors ignore-existing ignore-missing-args ignore-times inplace insecure-links ipv4 ipv6 itemize-changes keep-dirlinks links list-only mkpath munge-links no-implied-dirs no-motd numeric-ids old-args old-d old-dirs omit-dir-times omit-link-times one-file-system open-noatime owner partial perms preallocate progress prune-empty-dirs quiet recursive relative remove-sent-files remove-source-files safe-links secluded-args size-only sparse specials stats super times trust-sender update verbose version whole-file write-devices xattrs".split(
		" ",
	),
);
const RSYNC_SHORT_ARG_OPTIONS = new Set(["@", "B", "M", "T", "e", "f"]);
/** rsync options whose value names a path the command may create or update. */
const RSYNC_WRITE_PATH_OPTIONS = new Set([
	"backup-dir",
	"log-file",
	"only-write-batch",
	"partial-dir",
	"temp-dir",
	"write-batch",
]);
const BASH_CHMOD_MODE_RE = /^(?:[0-7]{1,4}|(?:[ugoa]*[+=-][rwxXstugo]*)(?:,[ugoa]*[+=-][rwxXstugo]*)*)$/;
const BASH_IN_PLACE_MUTATION_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:sed|perl)\\b([^;&|()\\n]*)`,
	"gi",
);
const BASH_FIND_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?find\\b((?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^'";&|()\\n\\\\])*)`,
	"gi",
);
const BASH_FIND_MUTATING_EXECUTABLES = new Set([
	"rm",
	"rmdir",
	"unlink",
	"shred",
	"mv",
	"cp",
	"install",
	"truncate",
	"chmod",
	"chown",
	"tee",
	"touch",
	"ln",
]);
const BASH_ARCHIVE_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(tar|bsdtar|gtar|unzip|7z|7za|7zz|7zr|unrar|cpio)\\b((?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^'";&|()\\n\\\\])*)`,
	"gi",
);
const BASH_DOWNLOADER_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(curl|wget)\\b((?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^'";&|()\\n\\\\])*)`,
	"gi",
);
/** Short options that consume an argument, so an attached `o`/`O` inside their value is not the output option. */
const CURL_ARG_SHORT_OPTIONS = new Set("AbcCdDeEFHmKPQrTuUwxXyYz".split(""));
const WGET_ARG_SHORT_OPTIONS = new Set("ABDeIiloPQRtTUwX".split(""));
/** A directory change retargets every later relative path in the same shell command. */
const BASH_CWD_CHANGE_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:cd|pushd|popd)\\b`,
	"i",
);
/**
 * Write APIs a planning one-liner cannot be allowed to call. The destination is
 * not a static path the temp allowlist can trust, so a match fails closed the
 * same way `open(` / `writeFile(` / `.write(` already do. `perl` is included
 * because `perl -e 'open(...)'` is that same call.
 */
const BASH_INTERPRETER_WRITE_API_PATTERNS = [
	"open\\s*\\(",
	"writeFile(?:Sync)?\\s*\\(",
	"writeTextFile(?:Sync)?\\s*\\(",
	"appendFile(?:Sync)?\\s*\\(",
	"file_put_contents\\s*\\(",
	"fwrite\\s*\\(",
	"fputs\\s*\\(",
	"unlink(?:Sync)?\\s*\\(",
	"rename(?:Sync)?\\s*\\(",
	"mkdir(?:Sync)?\\s*\\(",
	"rmdir(?:Sync)?\\s*\\(",
	"copy(?:File)?(?:Sync)?\\s*\\(",
	"symlink(?:Sync)?\\s*\\(",
	"link(?:Sync)?\\s*\\(",
	"rm(?:Sync)?\\s*\\(",
	"Deno\\s*\\.\\s*remove(?:Sync)?\\s*\\(",
	"Deno\\s*\\.\\s*writeTextFile(?:Sync)?\\s*\\(",
	"move_uploaded_file\\s*\\(",
	"truncate\\s*\\(",
	"touch\\s*\\(",
	"\\.write\\s*\\(",
	"shutil\\s*\\.\\s*(?:copy2?|copyfileobj|copyfile)\\s*\\(",
	"os\\s*\\.\\s*symlink\\s*\\(",
] as const;
const BASH_INTERPRETER_WRITE_API = `(?:${BASH_INTERPRETER_WRITE_API_PATTERNS.join("|")})`;
const BASH_INTERPRETER_WRITE_API_EXCLUDING_OPEN = `(?:${BASH_INTERPRETER_WRITE_API_PATTERNS.slice(1).join("|")})`;
const INTERPRETER_OUTPUT_METHOD_ASSIGNMENT_RE =
	/^\b(?:(?:process|Bun|Deno|sys)(?:\s*\.\s*(?:stdout|stderr)|\s*\[\s*["'`](?:stdout|stderr)["'`]\s*\])|(?:process|Bun|Deno|sys)\s*\[\s*[^\]]+\s*\]\s*(?:\.\s*write|\[\s*["'`]write["'`]\s*\])|(?:(?:globalThis|global)\s*\.\s*)?console)(?:\s*(?:\.\s*[\w$]+|\[\s*[^\]]+\s*\]))?\s*(?:\|\|=|&&=|\?\?=|[+\-*/%&|^]?=(?!=|>))/;

/**
 * A stream object can also be mutated reflectively, so an exempted
 * `process.stdout.write(...)` is only trustworthy when nothing in the source can
 * have replaced that method (`Object.assign(process.stdout, {write: ...})`).
 */
const INTERPRETER_OUTPUT_STREAM_MUTATION_RE =
	/\b(?:Object\s*\.\s*(?:assign|definePropert(?:y|ies))|Reflect\s*\.\s*(?:set|defineProperty))\s*\(\s*(?:process|Bun|Deno|sys)\s*(?:\.\s*(?:stdout|stderr)|\[\s*["'`](?:stdout|stderr)["'`]\s*\])/;
/**
 * Inline interpreter source is opaque whenever it exposes code evaluation or
 * reflective loading. This deliberately scans the complete source spelling,
 * including quoted spans, because another language may evaluate those spans.
 * Node/Bun timer APIs such as setTimeout and setInterval do not evaluate source.
 */
const INTERPRETER_DYNAMIC_EXECUTION_RE =
	/\b(?:eval|exec|execfile|Function|instance_eval|instance_exec|class_eval|class_exec|module_eval|module_exec|send|public_send|__send__|method_missing|__import__|exec_module|import_module|run_path|run_module|loadstring|dofile|loadfile|load|source|include|include_once|require_once|create_function|call_user_func(?:_array)?|runInThisContext|runInNewContext|runInContext|getattr|setattr|__getattr__|__getattribute__|ReflectionClass|ReflectionFunction|ReflectionMethod|invokeMethod|invokeArgs)\b/;
const INTERPRETER_FILESYSTEM_REQUIRE_RE =
	/\b(?:require|import|from)\s*(?:\(\s*)?(['"\x60])(?:node:)?(?:fs(?:\/promises)?|fs-extra|graceful-fs|child_process|fileutils|io|lfs)\1(?:\s*\))?/i;
const INTERPRETER_NONLITERAL_REQUIRE_RE = /\brequire\s*(?:\(\s*(?!['"\x60])|\s+(?!['"\x60]))/i;
const SHELL_DOT_SOURCE_RE = /(?:^|[;&|\n])\s*(?:(?:if|then|do)\s+)?\.\s+(?:["'$`]|[A-Za-z0-9_./~])/;
/**
 * Node/Bun flags that load a module before the scanned one-liner runs. The loaded
 * module is never scanned, so planning fails closed on every spelling of them.
 */
const NODE_PRELOAD_FLAG_RE = /^(?:-r|--require|--import|--loader|--experimental-loader|--preload)(?:=|$)|^-r./;
const BUN_NON_SCRIPT_SUBCOMMANDS = new Set([
	"add",
	"audit",
	"auth",
	"build",
	"completions",
	"create",
	"help",
	"i",
	"info",
	"init",
	"install",
	"link",
	"outdated",
	"patch",
	"pm",
	"publish",
	"repl",
	"rm",
	"test",
	"unlink",
	"update",
	"upgrade",
	"why",
	"x",
]);
const DENO_NON_SCRIPT_SUBCOMMANDS = new Set([
	"bench",
	"bundle",
	"cache",
	"check",
	"compile",
	"coverage",
	"doc",
	"eval",
	"fmt",
	"info",
	"init",
	"install",
	"jupyter",
	"lint",
	"outdated",
	"publish",
	"repl",
	"serve",
	"task",
	"test",
	"upgrade",
	"vendor",
]);
/** Executable Python source evaluation, reflective namespace access, and dynamic imports make payloads opaque; compile() alone is inert. */
const PYTHON_DYNAMIC_EXECUTION_IDENTIFIER_RE =
	/^(?:exec|eval|execfile|__import__|exec_module|import_module|run_path|run_module|getattr|setattr|__getattr__|__getattribute__|__dict__|__builtins__|builtins|__globals__|__subclasses__|__class__|__bases__|__mro__|__loader__|__spec__|vars|globals|locals|importlib)\b/;
const PYTHON_DYNAMIC_EXECUTION_TOKEN_RE =
	/\b(?:exec|eval|execfile|__import__|exec_module|import_module|run_path|run_module|getattr|setattr|__getattr__|__getattribute__|__dict__|__builtins__|builtins|__globals__|__subclasses__|__class__|__bases__|__mro__|__loader__|__spec__|vars|globals|locals|importlib)\b/;
const PYTHON_SYS_MODULES_RE = /\bsys\s*\.\s*modules\b/;
/** JavaScript evaluation exposes unscanned code. */
const JAVASCRIPT_DYNAMIC_EXECUTION_IDENTIFIER_RE = /^(?:eval|Function)(?![\w$])/;
const BASH_HEREDOC_OPAQUE_INTERPRETER_WRITE_RE = new RegExp(
	`(?:^|[;&|\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?(?:python3?|node|ruby|perl)\\b[^;&|\\n]*(?:<<[-]?\\s*['"]?\\w+['"]?)[\\s\\S]*${BASH_INTERPRETER_WRITE_API}`,
	"i",
);
const BASH_DD_OUTPUT_RE = new RegExp(
	`(?:^|[;&|\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|]*\\/)?dd\\b([^;&|\\n]*)`,
	"gi",
);
/** Literal `sh|bash|zsh -c '<script>'` payloads whose nested script must also be scanned. */
const BASH_NESTED_SHELL_RE =
	/(?:^|[;&|\n])\s*(?:\w+=[^\s]+\s+)*(?:sudo\s+)?(?:[^\s;&|]*\/)?(?:ba|z|da)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c\s+(?:(')([^']*)'|(")((?:\\[\s\S]|[^"])*)")/g;
/** Heredoc opener (`<<`/`<<-` plus an optionally quoted delimiter); `<<<` here-strings excluded. */
const BASH_HEREDOC_OPEN_RE = /(?<!<)<<(?!<)(-?)\s*(?:'([^'\s]+)'|"([^"\s]+)"|(\\)?([A-Za-z_][\w.-]*))/g;
/** Consumers whose stdin is inert data: their heredoc bodies are safe to mask. Anything else stays live. */
const HEREDOC_DATA_CONSUMERS = new Set([
	"cat",
	"tee",
	"head",
	"tail",
	"wc",
	"sort",
	"uniq",
	"tr",
	"cut",
	"grep",
	"column",
	"nl",
	"fold",
	"fmt",
	"base64",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"shasum",
	"jq",
	"yq",
]);
/** Stdin appliers whose heredoc body mutates files in ways no body scan can model. */
const HEREDOC_MUTATING_CONSUMERS = new Set(["patch", "ed", "ex", "sqlite3"]);

type ToolWithEditMode = AgentTool & {
	mode?: unknown;
	customWireName?: unknown;
};

export interface WorkflowMutationGuardInput {
	cwd: string;
	sessionId?: string;
	threadId?: string;
	tool: ToolWithEditMode;
	args: unknown;
	forceOverride?: boolean;
	enforceWorkflowState?: boolean;
	guardContext?: WorkflowGuardContext;
}

interface ExtractedTargets {
	paths: string[];
	unknown: boolean;
	/**
	 * Set when a bash command was recognized as performing a filesystem write.
	 * During a planning phase an unrecognized bash command is allowed (reading
	 * and inspection must not be blocked); only a recognized mutation blocks.
	 */
	explicitMutation?: boolean;
	/**
	 * Set when a recognized bash mutation targets a shell-expanded or otherwise
	 * unresolved destination, so runtime-owned `.gjc/**` writes cannot be ruled out.
	 */
	unresolved?: boolean;
	/**
	 * Roots of recognized recursive deletions whose descendants may reach
	 * runtime-owned `.gjc/**` state even when the root itself is outside `.gjc`.
	 */
	recursivePaths?: string[];
	/**
	 * Source operands of link-creating commands. They are not themselves mutated
	 * by the command, but a later write through the created alias would reach them,
	 * so they are checked against runtime-owned state without entering the
	 * planning allowlist/neutral-temp target set.
	 */
	aliasSources?: string[];
	/**
	 * Recursively discovered shell payloads. Their write targets are extracted
	 * synchronously, while patch-applier destinations are resolved
	 * asynchronously by `collectPatchApplicationWrites` from this list.
	 */
	nestedCommands?: string[];
	/** File-backed interpreter script operands; resolved asynchronously by the guard. */
	fileBackedInterpreters?: FileBackedInterpreterFact[];
	/** Path-like source references to `.gjc` (including dynamic assignments) for undetermined mutations. */
	pathReferences?: string[];
	/** Absolute mutation paths resolved against each shell command's effective cwd that may hit `.gjc` through a first-segment glob. */
	globPathCandidates?: string[];
	/** Set when a file-backed script could not be inspected or contained an unresolved write. */
	scriptUndetermined?: boolean;
	/** Human-readable details for undetermined mutation evidence, kept visible even when allowed. */
	undeterminedDetails?: string[];
}

export interface WorkflowMutationDecision {
	blocked: boolean;
	message?: string;
	targets: string[];
	reason?: string;
	command?: string;
	/** True when mutation evidence could not be verified statically, even if this phase allows the command. */
	undetermined?: boolean;
	/** What could not be verified when `undetermined` is true. */
	undeterminedDetail?: string;
}

export interface WorkflowGuardContext {
	sessionId: string | null;
	activeState: Awaited<ReturnType<typeof readVisibleSkillActiveState>>;
	modeStates: ReadonlyMap<string, ModeState | null>;
}

type FileBackedInterpreterLanguage = "py" | "js" | "shell" | "ruby" | "perl" | "php" | "lua" | "unknown";

interface EarlierHeredocWriteFact {
	paths: string[];
	body: string;
}

interface PythonPathSpec {
	/** Known entries are strings; null marks an entry whose expansion could not be resolved. */
	entries: Array<string | null>;
	unresolved: boolean;
}

interface FileBackedInterpreterFact {
	operand: string;
	language: FileBackedInterpreterLanguage;
	/** Effective shell cwd; undefined inherits the call cwd, null means unknown. */
	cwd?: string | null;
	/** Write targets of commands that ran earlier in the same shell call. */
	earlierWrites?: string[];
	/** An earlier command had an unresolved write destination in the same shell call. */
	earlierUnresolvedWrite?: boolean;
	/** Earlier literal heredoc writes with their bodies, in command order. */
	earlierHeredocs?: EarlierHeredocWriteFact[];
	/** xargs stdin: the file's shell words are appended to this command. */
	xargsCommand?: { interpreter: string; fixedArgs: string[] };
	/** Effective PYTHONPATH entries, split into known paths and unresolved entries. */
	pythonPath?: PythonPathSpec;
	/** `python -m` runs put the command cwd first on sys.path, not the module file's directory. */
	pythonModuleMode?: boolean;
	/** Python startup site hooks are disabled (`-S`, `-I`, `-E`). */
	pythonNoSite?: boolean;
	/** `bun test` operand: a non-file operand is a name filter, not a script to inspect. */
	bunTestOperand?: boolean;
	/** Runtime of a JavaScript file; it decides which of several matching files an import loads. */
	jsRuntime?: JavaScriptRuntime;
	/** Node `--preserve-symlinks-main` / `--preserve-symlinks`: imports resolve from the spelled path. */
	lexicalScriptDir?: boolean;
	/** Node `--preserve-symlinks`, for the files this script imports. */
	lexicalImportDirs?: boolean;
}

type JavaScriptRuntime = "node" | "bun" | "deno";

interface ModeState {
	active?: boolean;
	current_phase?: string;
	session_id?: string;
	thread_id?: string;
	[key: string]: unknown;
}

function safeString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

async function resolveBoundarySessionId(cwd: string, sessionId?: string): Promise<string | null> {
	const normalizedSessionId = sessionId?.trim();
	if (normalizedSessionId) return normalizedSessionId;
	try {
		return (await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	} catch {
		return null;
	}
}

function modeStatePath(cwd: string, skill: string, sessionId: string): string {
	return sessionModeStatePath(cwd, sessionId, skill);
}

function warnInvalidModeState(filePath: string, error: string): void {
	logger.warn(`gjc skill-state: invalid mode-state at ${filePath}: ${error}`);
}

async function readValidatedModeState(filePath: string): Promise<ModeState | null> {
	let raw: string;
	try {
		raw = await Bun.file(filePath).text();
	} catch {
		return null;
	}
	let state: ModeState;
	try {
		state = JSON.parse(raw) as ModeState;
	} catch (error) {
		warnInvalidModeState(filePath, `invalid JSON: ${(error as Error).message}`);
		return null;
	}
	const parsed = ModeStateSchema.safeParse(state);
	if (!parsed.success) {
		warnInvalidModeState(filePath, parsed.error.message);
		return null;
	}
	return state;
}

export async function readWorkflowGuardContext(
	cwd: string,
	options: { sessionId?: string; threadId?: string } = {},
): Promise<WorkflowGuardContext> {
	const sessionId = await resolveBoundarySessionId(cwd, options.sessionId);
	if (!sessionId) return { sessionId: null, activeState: null, modeStates: new Map() };
	const activeState = await readVisibleSkillActiveState(cwd, sessionId, { tier: "security" });
	const skills = [...new Set(listActiveSkills(activeState).map(entry => entry.skill))];
	// Mode publication precedes the entry. After interruption a derived snapshot
	// cannot prove which run is current, but the session's sealed mode still can.
	if (!skills.some(isPlanningSkill)) skills.push("ultragoal", "ralplan", "deep-interview");
	const modeStates = new Map(
		await Promise.all(
			skills.map(
				async skill => [skill, await readValidatedModeState(modeStatePath(cwd, skill, sessionId))] as const,
			),
		),
	);
	return { sessionId, activeState, modeStates };
}

/**
 * Phases that genuinely finish a workflow skill. Mirrors the Stop hook's
 * `STOP_RELEASING_PHASES` (`hooks/skill-state.ts`): `handoff` is intentionally
 * absent so a handoff-required planning skill (deep-interview/ralplan) keeps
 * blocking through its handoff/ask window until it is demoted or cleared.
 */

function entryMatchesContext(entry: SkillActiveEntry, sessionId?: string, threadId?: string): boolean {
	if (sessionId && entry.session_id && entry.session_id !== sessionId) return false;
	if (threadId && entry.thread_id && entry.thread_id !== threadId) return false;
	return true;
}

function modeStateMatchesContext(state: ModeState, sessionId?: string, threadId?: string): boolean {
	if (sessionId && state.session_id && state.session_id !== sessionId) return false;
	if (threadId && state.thread_id && state.thread_id !== threadId) return false;
	return true;
}

/** Canonical workflow skills whose active posture gates product-code mutation. */
type MutationGatedSkill = "deep-interview" | "ralplan" | "ultragoal" | "autoresearch";

/** Workflow skills whose active posture this guard enforces against product-code mutation. */
function isPlanningSkill(skill: string): skill is MutationGatedSkill {
	return skill === "deep-interview" || skill === "ralplan" || skill === "ultragoal" || skill === "autoresearch";
}

/**
 * Whether `skill` in `phase` is a pre-approval planning posture that must block
 * product-code mutation. `deep-interview` and `ralplan` are wholly pre-approval
 * (every phase blocks except a genuinely-finished one — `handoff` and ralplan's
 * `final` keep blocking until execution is approved and the skill is demoted).
 * `ultragoal` only blocks during `goal-planning`; once goals are created it is an
 * executor and mutates freely.
 */
function isBlockingPlanningPhase(skill: MutationGatedSkill, phase: string): boolean {
	const normalized = phase.trim().toLowerCase();
	if (skill === "ultragoal") return normalized === "goal-planning";
	return !getSkillManifest(skill).stopReleasingPhases.includes(normalized);
}

interface ActivePlanningSkill {
	skill: MutationGatedSkill;
	phase: string;
}

/**
 * Pick the single CURRENT workflow entry among active entries.
 *
 * Steady state has exactly one active workflow skill (handoff demotes the prior
 * to `active:false`, which `listActiveSkills` already filters out). If several
 * are momentarily active, prefer the most-recently-updated entry so a stale
 * planning row (e.g. a still-active ralplan `final`) can never be selected over a
 * newer executor (ultragoal/autoresearch), and a planning *return* (newer `updated_at`)
 * reliably wins. Ties fall back to the resolved top-level `skill`, then to the
 * first entry, matching how the HUD/chain guard pick `activeSkills[0]`.
 */
export function resolveCurrentWorkflowEntry(entries: SkillActiveEntry[], topLevelSkill: string): SkillActiveEntry {
	const ts = (entry: SkillActiveEntry): number => {
		const value = Date.parse(safeString(entry.updated_at) || safeString(entry.activated_at));
		return Number.isNaN(value) ? -1 : value;
	};
	let best = entries[0];
	for (const entry of entries) {
		const delta = ts(entry) - ts(best);
		if (delta > 0) best = entry;
		else if (delta === 0 && topLevelSkill && entry.skill === topLevelSkill) best = entry;
	}
	return best;
}

/**
 * Resolve the single active pre-approval planning skill for this context, or null.
 *
 * Transition/return safety: this keys off the ONE canonical current workflow
 * skill (the resolved top-level `skill` that the HUD and the skill-tool chain
 * guard treat as active), not an independent scan of every skill. A handoff
 * atomically demotes the prior skill and promotes the callee, and a return
 * (e.g. re-entering ralplan/deep-interview after an ultragoal goal completes)
 * re-activates the planning skill — in every case "whatever skill is current"
 * governs, so a stale planning entry can never block while an executor runs and
 * a resumed planning phase reliably re-blocks.
 *
 * Fail-open contract: a missing or schema-invalid durable mode-state releases
 * the block (a corrupt state file must not lock all mutation), matching the
 * guard's historical behavior — this is intentionally looser than the Stop
 * hook, which fails closed for handoff-required skills. A checksum mismatch is
 * not that case: the file is still schema-valid, and the CLI already refuses
 * it as an out-of-band edit. The guard keeps the active entry's phase instead
 * of letting the forged `current_phase` or `active: false` release the block.
 * An unsigned envelope may restate that entry, but it may not release a block
 * the entry still holds. It may still name a stricter blocking phase: the
 * pre-fix guard honored that phase, and dropping it would allow an edit the
 * base rejected. A `session_id` or `thread_id` that does not match this
 * session is the same kind of claim: it does not make the file someone else's,
 * and it does not open the block. A matching `content_sha256` whose context
 * also matches is the existing writer stamp and is trusted.
 */
async function getActivePlanningSkill(
	cwd: string,
	sessionId?: string,
	threadId?: string,
	context?: WorkflowGuardContext,
): Promise<ActivePlanningSkill | null> {
	const guardContext = context ?? (await readWorkflowGuardContext(cwd, { sessionId, threadId }));
	const resolvedSessionId = guardContext.sessionId;
	if (!resolvedSessionId) return null;
	const skillState = guardContext.activeState;

	const activeEntries = listActiveSkills(skillState).filter(entry =>
		entryMatchesContext(entry, resolvedSessionId, threadId),
	);
	if (!activeEntries.some(entry => isPlanningSkill(entry.skill))) {
		// Direct promotion removes upstream entries but does not edit their modes.
		// A later sealed successor can therefore leave an active upstream mode
		// after it finishes. Ties and missing timestamps cannot establish that order.
		let successorAt = Number.NEGATIVE_INFINITY;
		for (const skill of ["ultragoal", "ralplan", "deep-interview"] as const) {
			const mode = guardContext.modeStates.get(skill);
			if (
				mode?.skill !== skill ||
				mode.session_id !== resolvedSessionId ||
				!modeStateMatchesContext(mode, resolvedSessionId, threadId) ||
				workflowEnvelopeChecksumStatus(mode) !== "match"
			)
				continue;
			const at = Date.parse(safeString(mode.updated_at));
			if (at < successorAt) continue;
			const phase = safeString(mode.current_phase).trim();
			if (mode.active === true && phase && isBlockingPlanningPhase(skill, phase)) return { skill, phase };
			if (Number.isFinite(at)) successorAt = at;
		}
		return null;
	}
	const current = resolveCurrentWorkflowEntry(activeEntries, safeString(skillState?.skill).trim());
	if (!isPlanningSkill(current.skill)) return null;
	const modeState = guardContext.modeStates.get(current.skill) ?? null;

	if (!modeState) return null;
	const activePhase = String(current.phase ?? "").trim();
	const posture = planningPostureFromModeState(current.skill, activePhase, modeState, resolvedSessionId, threadId);
	if (posture.tampered) {
		warnInvalidModeState(
			modeStatePath(cwd, current.skill, resolvedSessionId),
			"out-of-band edit detected (content_sha256 mismatch)",
		);
	}
	if (!posture.blocking) return null;
	return { skill: current.skill, phase: posture.phase };
}

/**
 * Decide whether `modeState` may release the planning block.
 *
 * The active entry is the seal. A mode-state file releases that seal only when
 * its writer-stamped `content_sha256` matches and its session context matches,
 * or when an unsigned file in the same context does not claim a looser posture
 * than the entry. An unsigned file may still impose a stricter blocking phase.
 * Checksum mismatch ignores the file. A context mismatch does not release the
 * entry's block: the file was read from this session's path.
 */
function planningPostureFromModeState(
	skill: MutationGatedSkill,
	activePhase: string,
	modeState: ModeState,
	sessionId?: string,
	threadId?: string,
): { blocking: boolean; phase: string; tampered: boolean } {
	const status = workflowEnvelopeChecksumStatus(modeState);
	if (status === "mismatch") {
		return {
			blocking: isBlockingPlanningPhase(skill, activePhase),
			phase: activePhase,
			tampered: true,
		};
	}
	if (!modeStateMatchesContext(modeState, sessionId, threadId)) {
		return {
			blocking: isBlockingPlanningPhase(skill, activePhase),
			phase: activePhase,
			tampered: false,
		};
	}
	if (status === "match") {
		if (modeState.active !== true) return { blocking: false, phase: activePhase, tampered: false };
		const phase = String(modeState.current_phase ?? activePhase).trim();
		return { blocking: isBlockingPlanningPhase(skill, phase), phase, tampered: false };
	}
	if (!isBlockingPlanningPhase(skill, activePhase)) {
		const stricterPhase = String(modeState.current_phase ?? "").trim();
		if (modeState.active === true && stricterPhase && isBlockingPlanningPhase(skill, stricterPhase)) {
			return { blocking: true, phase: stricterPhase, tampered: false };
		}
		return { blocking: false, phase: activePhase, tampered: false };
	}
	if (modeState.active !== true) return { blocking: true, phase: activePhase, tampered: false };
	const modePhase = String(modeState.current_phase ?? "").trim();
	if (
		modePhase &&
		!isBlockingPlanningPhase(skill, modePhase) &&
		modePhase.trim().toLowerCase() !== activePhase.trim().toLowerCase()
	) {
		return { blocking: true, phase: activePhase, tampered: false };
	}
	const phase = modePhase || activePhase;
	return { blocking: isBlockingPlanningPhase(skill, phase), phase, tampered: false };
}

function normalizePosix(value: string): string {
	return value.replace(/\\/g, "/");
}

function literalScriptChdirBase(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const literal = simpleLiteral(raw);
	if (literal === null || literal.length === 0) return undefined;
	const normalized = normalizePosix(literal);
	return normalized.split("/").includes(".gjc") ? normalized : undefined;
}

function applyScriptCwdBase(value: string, base: string | undefined): string {
	if (!base) return value;
	const normalized = normalizePosix(value);
	if (normalized.length === 0) return base;
	if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) return value;
	return path.posix.join(base, normalized);
}

function addPath(targets: ExtractedTargets, value: unknown): void {
	if (typeof value === "string" && value.trim().length > 0) {
		targets.paths.push(value.trim());
	}
}

function getRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function extractWriteTargets(args: unknown): ExtractedTargets {
	const record = getRecord(args);
	const targets: ExtractedTargets = { paths: [], unknown: false };
	addPath(targets, record?.path);
	if (targets.paths.length === 0) targets.unknown = true;
	return targets;
}

function extractAstEditTargets(args: unknown): ExtractedTargets {
	const record = getRecord(args);
	const targets: ExtractedTargets = { paths: [], unknown: false };
	const paths = record?.paths;
	if (Array.isArray(paths)) {
		for (const entry of paths) addPath(targets, entry);
	}
	if (targets.paths.length === 0) targets.unknown = true;
	return targets;
}

function extractVimSwitchTargets(steps: unknown, targets: ExtractedTargets): void {
	if (!Array.isArray(steps)) return;
	for (const step of steps) {
		const record = getRecord(step);
		const keys = record?.kbd;
		if (!Array.isArray(keys)) continue;
		for (const key of keys) {
			if (typeof key !== "string") continue;
			const match = key.match(VIM_FILE_SWITCH_RE);
			if (!match) continue;
			const targetPath = match[1]?.trim();
			if (!targetPath) {
				targets.unknown = true;
				continue;
			}
			targets.paths.push(targetPath);
		}
	}
}

function extractApplyPatchTargets(args: unknown, targets: ExtractedTargets): boolean {
	const record = getRecord(args);
	const input = record?.input;
	if (typeof input !== "string") return false;
	try {
		for (const entry of expandApplyPatchToEntries({ input })) {
			addPath(targets, entry.path);
			addPath(targets, entry.rename);
		}
	} catch {
		targets.unknown = true;
	}
	return true;
}

function extractEditTargets(args: unknown, tool: ToolWithEditMode): ExtractedTargets {
	const record = getRecord(args);
	const targets: ExtractedTargets = { paths: [], unknown: false };
	const customWireName = safeString(tool.customWireName);
	const mode = safeString(tool.mode);

	const isApplyPatchMode = customWireName === "apply_patch" || mode === "apply_patch";
	const hasApplyPatchInput = typeof record?.input === "string";
	if (isApplyPatchMode || hasApplyPatchInput) {
		extractApplyPatchTargets(args, targets);
		if (targets.paths.length === 0) targets.unknown = true;
		return targets;
	}

	addPath(targets, record?.path);
	addPath(targets, record?.file);
	const edits = record?.edits;
	if (Array.isArray(edits)) {
		for (const edit of edits) {
			const editRecord = getRecord(edit);
			addPath(targets, editRecord?.rename);
			addPath(targets, editRecord?.path);
		}
	}
	if (record?.file !== undefined || mode === "vim") {
		extractVimSwitchTargets(record?.steps, targets);
	}
	if (targets.paths.length === 0) targets.unknown = true;
	return targets;
}
function shellWords(argsText: string): string[] {
	return argsText.match(/(?:[^\s'"\\]+|'[^']*'|"[^"]*")+/g) ?? [];
}

function cleanShellWord(value: string): string {
	return value.replace(/^['"]|['"]$/g, "");
}

function addRecursivePath(targets: ExtractedTargets, rawPath: string): void {
	if (!targets.recursivePaths) targets.recursivePaths = [];
	if (!targets.recursivePaths.includes(rawPath)) targets.recursivePaths.push(rawPath);
}

function addAliasSource(targets: ExtractedTargets, rawPath: string): void {
	if (!targets.aliasSources) targets.aliasSources = [];
	if (!targets.aliasSources.includes(rawPath)) targets.aliasSources.push(rawPath);
}

function addNestedCommand(targets: ExtractedTargets, command: string): void {
	if (!targets.nestedCommands) targets.nestedCommands = [];
	if (!targets.nestedCommands.includes(command)) targets.nestedCommands.push(command);
}

function addFileBackedInterpreter(
	targets: ExtractedTargets,
	operand: string,
	language: FileBackedInterpreterLanguage,
	cwd?: string | null,
	details?: Partial<FileBackedInterpreterFact>,
): void {
	if (!targets.fileBackedInterpreters) targets.fileBackedInterpreters = [];
	const entry: FileBackedInterpreterFact = {
		operand,
		language,
		...(cwd === undefined ? {} : { cwd }),
		...(details?.earlierWrites?.length ? { earlierWrites: [...details.earlierWrites] } : {}),
		...(details?.earlierUnresolvedWrite ? { earlierUnresolvedWrite: true } : {}),
		...(details?.earlierHeredocs?.length ? { earlierHeredocs: details.earlierHeredocs } : {}),
		...(details?.xargsCommand
			? {
					xargsCommand: {
						interpreter: details.xargsCommand.interpreter,
						fixedArgs: [...details.xargsCommand.fixedArgs],
					},
				}
			: {}),
		...(details?.pythonPath !== undefined
			? {
					pythonPath: {
						entries: [...details.pythonPath.entries],
						unresolved: details.pythonPath.unresolved,
					},
				}
			: {}),
		...(details?.pythonModuleMode ? { pythonModuleMode: true } : {}),
		...(details?.pythonNoSite ? { pythonNoSite: true } : {}),
		...(details?.bunTestOperand ? { bunTestOperand: true } : {}),
		...(details?.jsRuntime ? { jsRuntime: details.jsRuntime } : {}),
		...(details?.lexicalScriptDir ? { lexicalScriptDir: true } : {}),
		...(details?.lexicalImportDirs ? { lexicalImportDirs: true } : {}),
	};
	const signature = (value: FileBackedInterpreterFact): string => JSON.stringify(value);
	if (!targets.fileBackedInterpreters.some(existing => signature(existing) === signature(entry))) {
		targets.fileBackedInterpreters.push(entry);
	}
}

function addUndeterminedDetail(targets: ExtractedTargets, detail: string): void {
	if (!targets.undeterminedDetails) targets.undeterminedDetails = [];
	if (!targets.undeterminedDetails.includes(detail)) targets.undeterminedDetails.push(detail);
}

function addPathReference(targets: ExtractedTargets, reference: string): void {
	if (!targets.pathReferences) targets.pathReferences = [];
	if (!targets.pathReferences.includes(reference)) targets.pathReferences.push(reference);
}

function addGlobPathCandidate(targets: ExtractedTargets, absolutePath: string): void {
	if (!targets.globPathCandidates) targets.globPathCandidates = [];
	if (!targets.globPathCandidates.includes(absolutePath)) targets.globPathCandidates.push(absolutePath);
}

/** Remove shell comment text while preserving quoted literals that may name `.gjc`. */
function stripShellCommentNoise(source: string): string {
	let result = "";
	let quote: "'" | '"' | "`" | null = null;
	let escaped = false;
	for (let index = 0; index < source.length; index++) {
		const ch = source[index]!;
		if (quote) {
			result += ch;
			if (escaped) escaped = false;
			else if (ch === "\\" && quote !== "'") escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			result += ch;
			continue;
		}
		if (ch === "#" && (index === 0 || /[\s;|&(]/.test(source[index - 1]!))) {
			while (index + 1 < source.length && source[index + 1] !== "\n") index++;
			if (index + 1 < source.length) {
				result += "\n";
				index++;
			}
			continue;
		}
		result += ch;
	}
	return result;
}

function pythonTripleQuoteEnd(code: string, start: number, triple: string): number {
	let cursor = start + 3;
	while (cursor < code.length && !code.startsWith(triple, cursor)) {
		cursor += code[cursor] === "\\" ? 2 : 1;
	}
	return Math.min(code.length, cursor + 3);
}

function isStandalonePythonTripleString(code: string, start: number, end: number): boolean {
	const lineStart = code.lastIndexOf("\n", start - 1) + 1;
	if (code.slice(lineStart, start).trim().length > 0) return false;
	let cursor = end;
	while (cursor < code.length && code[cursor] !== "\n") {
		const ch = code[cursor]!;
		if (ch === " " || ch === "\t" || ch === "\r") {
			cursor++;
			continue;
		}
		if (ch === "#") break;
		return false;
	}
	return true;
}

/** Remove interpreter comments/docstrings while preserving string literals that may name `.gjc`. */
function stripInterpreterNoiseForReferences(code: string, language: "py" | "js"): string {
	let result = "";
	let index = 0;
	while (index < code.length) {
		const ch = code[index]!;
		if (language === "py") {
			if (ch === "#") {
				while (index < code.length && code[index] !== "\n") index++;
				continue;
			}
			const triple = code.startsWith('"""', index) ? '"""' : code.startsWith("'''", index) ? "'''" : null;
			if (triple) {
				const end = pythonTripleQuoteEnd(code, index, triple);
				if (isStandalonePythonTripleString(code, index, end)) {
					index = end;
					continue;
				}
				result += code.slice(index, end);
				index = end;
				continue;
			}
		} else {
			if (ch === "/" && code[index + 1] !== "/" && code[index + 1] !== "*") {
				const end = skipJavaScriptRegex(code, index);
				if (end !== undefined && end > index) {
					result += code.slice(index, end);
					index = end;
					continue;
				}
			}
			if (ch === "/" && code[index + 1] === "/") {
				while (index < code.length && code[index] !== "\n") index++;
				continue;
			}
			if (ch === "/" && code[index + 1] === "*") {
				index += 2;
				while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) index++;
				index += 2;
				result += " ";
				continue;
			}
		}
		if (language === "js" && ch === "`") {
			const template = readJavaScriptTemplate(code, index);
			if (template) {
				result += ` ${template.expressions.map(expression => stripInterpreterNoiseForReferences(expression, "js")).join(" ")} `;
				index = template.end;
				continue;
			}
		}
		if (ch === "'" || ch === '"' || (language === "js" && ch === "`")) {
			const quote = ch;
			result += ch;
			index++;
			while (index < code.length) {
				const inner = code[index]!;
				result += inner;
				index++;
				if (inner === "\\") {
					if (index < code.length) {
						result += code[index]!;
						index++;
					}
					continue;
				}
				if (inner === quote) break;
			}
			continue;
		}
		result += ch;
		index++;
	}
	return result;
}

/**
 * Collect path-like references to a `.gjc` component from source text. The
 * source may be a shell command or inline interpreter code; this is a fact for
 * the policy, which resolves each reference against the working directory.
 */
function collectGjcPathReferences(source: string, targets: ExtractedTargets): void {
	if (!source.includes(".gjc")) return;
	const referencePattern = /(?:^|[^A-Za-z0-9_.-])\.gjc(?=$|[^A-Za-z0-9_.-])/g;
	const isReferenceChar = (value: string | undefined): boolean =>
		value !== undefined && /[A-Za-z0-9_.\-/$~{}]/.test(value);
	for (const match of source.matchAll(referencePattern)) {
		const at = (match.index ?? 0) + match[0].lastIndexOf(".gjc");
		let start = at;
		while (start > 0 && isReferenceChar(source[start - 1])) start -= 1;
		let end = at + ".gjc".length;
		while (end < source.length && isReferenceChar(source[end])) end += 1;
		const reference = source.slice(start, end).trim();
		if (reference) addPathReference(targets, reference);
	}
}

function mergeExtractedTargets(targets: ExtractedTargets, nested: ExtractedTargets): void {
	for (const nestedPath of nested.paths) addPath(targets, nestedPath);
	if (nested.unknown) targets.unknown = true;
	if (nested.explicitMutation) targets.explicitMutation = true;
	if (nested.unresolved) targets.unresolved = true;
	for (const recursivePath of nested.recursivePaths ?? []) addRecursivePath(targets, recursivePath);
	for (const aliasSource of nested.aliasSources ?? []) addAliasSource(targets, aliasSource);
	for (const nestedCommand of nested.nestedCommands ?? []) addNestedCommand(targets, nestedCommand);
	for (const operand of nested.fileBackedInterpreters ?? []) {
		addFileBackedInterpreter(targets, operand.operand, operand.language, operand.cwd, operand);
	}
	for (const reference of nested.pathReferences ?? []) addPathReference(targets, reference);
	for (const candidate of nested.globPathCandidates ?? []) addGlobPathCandidate(targets, candidate);
	if (nested.scriptUndetermined) targets.scriptUndetermined = true;
	for (const detail of nested.undeterminedDetails ?? []) addUndeterminedDetail(targets, detail);
}

function extractFindMutationTargets(
	matchArgs: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
): void {
	const parts = shellWords(matchArgs);
	let mutating = false;
	for (let index = 0; index < parts.length; index++) {
		const token = cleanShellWord(parts[index] ?? "");
		if (token === "-delete") {
			mutating = true;
			continue;
		}
		if (token !== "-exec" && token !== "-execdir" && token !== "-ok" && token !== "-okdir") continue;
		let actionEnd = index + 1;
		while (actionEnd < parts.length) {
			const part = cleanShellWord(parts[actionEnd] ?? "");
			if (part === ";" || part === "+") break;
			actionEnd++;
		}
		const actionParts = parts.slice(index + 1, actionEnd);
		const execLine = actionParts.join(" ");
		const executable = commandPositionWords(execLine)[0] ?? "";
		if (!executable) {
			targets.explicitMutation = true;
			targets.unknown = true;
			mutating = true;
		} else if (BASH_FIND_MUTATING_EXECUTABLES.has(executable)) {
			// A recognized mutator action can carry its own explicit destination
			// (`find /usr -exec rm -rf .gjc/...`). Scan its operands instead of
			// trusting only the find traversal roots.
			const nested = extractBashTargets({ command: execLine }, depth + 1, perlStartupConfigured);
			mergeExtractedTargets(targets, nested);
			mutating = true;
		} else if (depth >= 2) {
			targets.explicitMutation = true;
			targets.unknown = true;
			mutating = true;
		} else {
			// A shell or interpreter payload passed to `-exec` is opaque to the
			// immediate-executable allowlist. Scan it like a nested command and
			// fail closed when its write destinations cannot be established.
			const nested = extractBashTargets({ command: execLine }, depth + 1, perlStartupConfigured);
			const hasEffect =
				nested.explicitMutation ||
				nested.unknown ||
				nested.unresolved ||
				nested.paths.length > 0 ||
				(nested.recursivePaths?.length ?? 0) > 0 ||
				(nested.aliasSources?.length ?? 0) > 0;
			mergeExtractedTargets(targets, nested);
			if (hasEffect) mutating = true;
		}
		index = actionEnd;
	}
	if (!mutating) return;
	targets.explicitMutation = true;
	let index = 0;
	while (index < parts.length) {
		const option = cleanShellWord(parts[index] ?? "");
		if (option === "-H" || option === "-L" || option === "-P" || /^-O\d*$/.test(option)) {
			index++;
			continue;
		}
		if (option === "-D") {
			index += 2;
			continue;
		}
		break;
	}
	const roots: string[] = [];
	for (; index < parts.length; index++) {
		const raw = parts[index] ?? "";
		const cleaned = cleanShellWord(raw);
		if (!cleaned) continue;
		if (cleaned === "!" || cleaned === "(" || cleaned === ")" || cleaned === "," || cleaned.startsWith("-")) break;
		if (hasUnresolvedShellExpansion(raw)) targets.unresolved = true;
		roots.push(cleaned);
	}
	if (roots.length === 0) roots.push(".");
	for (const root of roots) {
		addPath(targets, root);
		addRecursivePath(targets, root);
	}
}

interface ArchiveDestination {
	raw: string;
	value: string;
}

function recordArchiveExtractionTargets(
	targets: ExtractedTargets,
	destinations: readonly ArchiveDestination[],
	malformed: boolean,
): void {
	targets.explicitMutation = true;
	if (malformed) targets.unknown = true;
	if (destinations.length === 0) {
		addPath(targets, ".");
		addRecursivePath(targets, ".");
		return;
	}
	for (const destination of destinations) {
		if (hasUnresolvedShellExpansion(destination.raw)) targets.unresolved = true;
		const value = cleanShellWord(destination.value);
		if (!value) {
			targets.unknown = true;
			continue;
		}
		addPath(targets, value);
		addRecursivePath(targets, value);
	}
}

function extractTarArchiveTargets(argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	const destinations: ArchiveDestination[] = [];
	const shortArgOptions = new Set(["b", "C", "f", "F", "g", "H", "I", "K", "L", "N", "T", "V", "X"]);
	const longArgOptions = new Set([
		"blocking-factor",
		"directory",
		"file",
		"files-from",
		"exclude-from",
		"format",
		"info-script",
		"new-volume-script",
		"listed-incremental",
		"use-compress-program",
		"starting-file",
		"tape-length",
		"newer",
		"after-date",
		"label",
		"warning",
	]);
	let extracting = false;
	let listing = false;
	let comparing = false;
	let toStdout = false;
	let toCommand = false;
	let malformed = false;
	let optionsEnded = false;
	let index = 0;
	while (index < tokens.length) {
		const rawToken = tokens[index] ?? "";
		const cleanedToken = cleanShellWord(rawToken);
		index++;
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		const oldStyle = !optionsEnded && index === 1 && !rawToken.startsWith("-") && /^[A-Za-z]+$/.test(cleanedToken);
		if (optionsEnded || (!oldStyle && !cleanedToken.startsWith("-"))) continue;
		if (!oldStyle && cleanedToken.startsWith("--")) {
			const equalsIndex = cleanedToken.indexOf("=");
			const name = equalsIndex === -1 ? cleanedToken.slice(2) : cleanedToken.slice(2, equalsIndex);
			const inlineValue = equalsIndex === -1 ? undefined : cleanedToken.slice(equalsIndex + 1);
			if (name === "extract" || name === "get") extracting = true;
			else if (name === "list" || name === "test-label") listing = true;
			else if (name === "diff" || name === "compare") comparing = true;
			else if (name === "to-stdout") toStdout = true;
			else if (name === "to-command") toCommand = true;
			else if (name === "checkpoint-action" && inlineValue?.includes("exec")) toCommand = true;
			else if (name === "directory") {
				if (inlineValue !== undefined) {
					destinations.push({ raw: rawToken, value: cleanShellWord(inlineValue) });
				} else if (index < tokens.length) {
					const valueToken = tokens[index] ?? "";
					index++;
					destinations.push({ raw: valueToken, value: cleanShellWord(valueToken) });
				} else malformed = true;
			} else if (longArgOptions.has(name) && inlineValue === undefined && index < tokens.length) {
				index++;
			}
			continue;
		}
		const chars = oldStyle ? cleanedToken : cleanedToken.slice(1);
		for (let offset = 0; offset < chars.length; offset++) {
			const letter = chars[offset] as string;
			if (letter === "x") {
				extracting = true;
				continue;
			}
			if (letter === "t") {
				listing = true;
				continue;
			}
			if (letter === "d") {
				comparing = true;
				continue;
			}
			if (letter === "O") {
				toStdout = true;
				continue;
			}
			if (!shortArgOptions.has(letter)) continue;
			const rest = chars.slice(offset + 1);
			let valueRaw: string;
			if (rest.length > 0) valueRaw = rest;
			else if (index < tokens.length) {
				valueRaw = tokens[index] ?? "";
				index++;
			} else {
				malformed = true;
				break;
			}
			if (letter === "C") destinations.push({ raw: valueRaw, value: cleanShellWord(valueRaw) });
			break;
		}
	}
	if (!extracting || listing || comparing) return;
	if (toCommand) {
		targets.explicitMutation = true;
		targets.unknown = true;
		return;
	}
	if (toStdout) return;
	recordArchiveExtractionTargets(targets, destinations, malformed);
}

function extractUnzipArchiveTargets(argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	const destinations: ArchiveDestination[] = [];
	let readOnly = false;
	let malformed = false;
	let optionsEnded = false;
	let operandCount = 0;
	for (let index = 0; index < tokens.length; index++) {
		const rawToken = tokens[index] ?? "";
		const cleanedToken = cleanShellWord(rawToken);
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		if (optionsEnded || !cleanedToken.startsWith("-") || cleanedToken === "-") {
			operandCount++;
			continue;
		}
		const chars = cleanedToken.slice(1);
		for (let offset = 0; offset < chars.length; offset++) {
			const letter = chars[offset] as string;
			if (letter === "d") {
				const rest = chars.slice(offset + 1);
				let valueRaw: string;
				if (rest.length > 0) valueRaw = rest;
				else if (index + 1 < tokens.length) {
					index++;
					valueRaw = tokens[index] ?? "";
				} else {
					malformed = true;
					break;
				}
				const normalizedRaw = valueRaw.replace(/^=/, "");
				const value = cleanShellWord(normalizedRaw);
				if (!value) {
					malformed = true;
					break;
				}
				destinations.push({ raw: normalizedRaw, value });
				break;
			}
			if (letter === "P") {
				if (offset + 1 >= chars.length) {
					if (index + 1 < tokens.length) index++;
					else malformed = true;
				}
				break;
			}
			if (letter === "x") {
				optionsEnded = true;
				break;
			}
			if (letter === "l" || letter === "t" || letter === "p" || letter === "c" || letter === "v" || letter === "Z") {
				readOnly = true;
			}
		}
	}
	if (readOnly || operandCount === 0) return;
	recordArchiveExtractionTargets(targets, destinations, malformed);
}

function extract7zArchiveTargets(argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	const destinations: ArchiveDestination[] = [];
	let command: string | undefined;
	let operandCount = 0;
	let toStdout = false;
	let malformed = false;
	let optionsEnded = false;
	for (const rawToken of tokens) {
		const cleanedToken = cleanShellWord(rawToken);
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("-") && cleanedToken !== "-") {
			const switchName = cleanedToken.toLowerCase();
			if (switchName === "-so") {
				toStdout = true;
				continue;
			}
			if (switchName === "-o") {
				malformed = true;
				continue;
			}
			if (switchName.startsWith("-o")) {
				const value = cleanShellWord(cleanedToken.slice(2).replace(/^=/, ""));
				if (!value) malformed = true;
				else destinations.push({ raw: rawToken, value });
			}
			continue;
		}
		if (command === undefined) {
			command = cleanedToken.toLowerCase();
			continue;
		}
		operandCount++;
	}
	if (command !== "x" && command !== "e") return;
	if (toStdout || operandCount === 0) return;
	recordArchiveExtractionTargets(targets, destinations, malformed);
}

function extractUnrarArchiveTargets(argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	let command: string | undefined;
	const operands: ArchiveDestination[] = [];
	let optionsEnded = false;
	for (const rawToken of tokens) {
		const cleanedToken = cleanShellWord(rawToken);
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("-") && cleanedToken !== "-") continue;
		if (command === undefined) {
			command = cleanedToken.toLowerCase();
			continue;
		}
		operands.push({ raw: rawToken, value: cleanedToken });
	}
	if (command !== "x" && command !== "e") return;
	if (operands.length === 0) return;
	const destination = operands.at(-1);
	if (destination && (destination.value.endsWith("/") || destination.value.endsWith("\\"))) {
		recordArchiveExtractionTargets(targets, [destination], false);
		return;
	}
	recordArchiveExtractionTargets(targets, [], false);
}

function extractCpioArchiveTargets(argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	const destinations: ArchiveDestination[] = [];
	const operands: ArchiveDestination[] = [];
	let extracting = false;
	let listing = false;
	let passing = false;
	let toStdout = false;
	let malformed = false;
	let optionsEnded = false;
	for (let index = 0; index < tokens.length; index++) {
		const rawToken = tokens[index] ?? "";
		const cleanedToken = cleanShellWord(rawToken);
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("--")) {
			const equalsIndex = cleanedToken.indexOf("=");
			const name = equalsIndex === -1 ? cleanedToken.slice(2) : cleanedToken.slice(2, equalsIndex);
			const inlineValue = equalsIndex === -1 ? undefined : cleanedToken.slice(equalsIndex + 1);
			if (name === "extract") extracting = true;
			else if (name === "list") listing = true;
			else if (name === "to-stdout") toStdout = true;
			else if (name === "pass-through") passing = true;
			else if (name === "directory") {
				if (inlineValue !== undefined) destinations.push({ raw: rawToken, value: cleanShellWord(inlineValue) });
				else if (index + 1 < tokens.length) {
					index++;
					const valueToken = tokens[index] ?? "";
					destinations.push({ raw: valueToken, value: cleanShellWord(valueToken) });
				} else malformed = true;
			}
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("-") && cleanedToken !== "-") {
			const chars = cleanedToken.slice(1);
			for (let offset = 0; offset < chars.length; offset++) {
				const letter = chars[offset] as string;
				if (letter === "i") extracting = true;
				else if (letter === "t") listing = true;
				else if (letter === "p") passing = true;
				else if (letter === "D") {
					const rest = chars.slice(offset + 1);
					let valueRaw: string;
					if (rest.length > 0) valueRaw = rest;
					else if (index + 1 < tokens.length) {
						index++;
						valueRaw = tokens[index] ?? "";
					} else {
						malformed = true;
						break;
					}
					const value = cleanShellWord(valueRaw);
					if (!value) malformed = true;
					else destinations.push({ raw: valueRaw, value });
					break;
				}
			}
			continue;
		}
		operands.push({ raw: rawToken, value: cleanedToken });
	}
	if (listing || toStdout || (!extracting && !passing)) return;
	if (extracting) {
		recordArchiveExtractionTargets(targets, destinations, malformed);
		return;
	}
	if (operands.length === 0) return;
	recordArchiveExtractionTargets(targets, operands, malformed);
}

function extractArchiveExtractionTargets(executable: string, argsText: string, targets: ExtractedTargets): void {
	switch (executable) {
		case "tar":
		case "bsdtar":
		case "gtar":
			extractTarArchiveTargets(argsText, targets);
			return;
		case "unzip":
			extractUnzipArchiveTargets(argsText, targets);
			return;
		case "7z":
		case "7za":
		case "7zz":
		case "7zr":
			extract7zArchiveTargets(argsText, targets);
			return;
		case "unrar":
			extractUnrarArchiveTargets(argsText, targets);
			return;
		case "cpio":
			extractCpioArchiveTargets(argsText, targets);
			return;
	}
}

function collectArchiveExtractionWrites(
	command: string,
	targets: ExtractedTargets,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	for (const match of command.matchAll(BASH_ARCHIVE_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		const before = snapshotTargetPathCounts(targets);
		extractArchiveExtractionTargets((match[1] ?? "").toLowerCase(), match[2] ?? "", targets);
		recordAddedTargetGlobPaths(targets, before, matchIndex, onTargetPath, mapTargetPath);
	}
}

function extractDownloaderTargets(executable: string, argsText: string, targets: ExtractedTargets): void {
	const tokens = shellWords(argsText);
	const destinations: string[] = [];
	const outputShort = executable === "curl" ? "o" : "O";
	const outputLong = executable === "curl" ? "output" : "output-document";
	const argShortOptions = executable === "curl" ? CURL_ARG_SHORT_OPTIONS : WGET_ARG_SHORT_OPTIONS;
	let malformed = false;
	let optionsEnded = false;
	for (let index = 0; index < tokens.length; index++) {
		const rawToken = tokens[index] ?? "";
		const cleanedToken = cleanShellWord(rawToken);
		if (!cleanedToken) continue;
		if (!optionsEnded && cleanedToken === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("--")) {
			const equalsIndex = cleanedToken.indexOf("=");
			const name = equalsIndex === -1 ? cleanedToken.slice(2) : cleanedToken.slice(2, equalsIndex);
			if (name !== outputLong) continue;
			if (equalsIndex !== -1) {
				const value = cleanedToken.slice(equalsIndex + 1);
				if (!value) malformed = true;
				else destinations.push(value);
			} else if (index + 1 < tokens.length) {
				index++;
				destinations.push(tokens[index] ?? "");
			} else malformed = true;
			continue;
		}
		if (!optionsEnded && cleanedToken.startsWith("-") && cleanedToken !== "-") {
			const chars = cleanedToken.slice(1);
			for (let offset = 0; offset < chars.length; offset++) {
				const letter = chars[offset] as string;
				if (letter === outputShort) {
					const rest = chars.slice(offset + 1);
					if (rest.length > 0) destinations.push(rest);
					else if (index + 1 < tokens.length) {
						index++;
						destinations.push(tokens[index] ?? "");
					} else malformed = true;
					break;
				}
				if (argShortOptions.has(letter)) {
					// The rest of this cluster belongs to the other option's argument.
					if (offset + 1 >= chars.length && index + 1 < tokens.length) index++;
					break;
				}
			}
		}
	}
	if (malformed) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	for (const rawDestination of destinations) {
		if (hasUnresolvedShellExpansion(rawDestination)) {
			targets.explicitMutation = true;
			targets.unresolved = true;
			continue;
		}
		const cleaned = cleanShellWord(rawDestination);
		if (!cleaned) {
			targets.explicitMutation = true;
			targets.unknown = true;
			continue;
		}
		if (cleaned === "-" || isDeviceSinkPath(cleaned)) continue;
		targets.explicitMutation = true;
		addPath(targets, cleaned);
	}
}

function collectDownloaderWrites(
	command: string,
	targets: ExtractedTargets,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	for (const match of command.matchAll(BASH_DOWNLOADER_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		const before = snapshotTargetPathCounts(targets);
		extractDownloaderTargets((match[1] ?? "").toLowerCase(), match[2] ?? "", targets);
		recordAddedTargetGlobPaths(targets, before, matchIndex, onTargetPath, mapTargetPath);
	}
}

function isShellExpansionStart(value: string, index: number): boolean {
	const next = value[index + 1];
	if (next === undefined) return false;
	return next === "(" || next === "{" || /[A-Za-z0-9_@*#?$!-]/.test(next);
}

/**
 * True when a shell word contains a variable, parameter, command, or arithmetic
 * expansion whose runtime destination cannot be resolved statically. Single-quoted
 * and backslash-escaped dollars are literal data and do not count.
 */
function hasUnresolvedShellExpansion(value: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < value.length; index += 1) {
		const character = value[index] as string;
		if (quote === "'") {
			if (character === "'") quote = null;
			continue;
		}
		if (character === "\\") {
			index += 1;
			continue;
		}
		if (quote === '"') {
			if (character === '"') quote = null;
			else if (character === "`") return true;
			else if (character === "$" && isShellExpansionStart(value, index)) return true;
			continue;
		}
		if (character === "'") {
			quote = "'";
			continue;
		}
		if (character === '"') {
			quote = '"';
			continue;
		}
		if (character === "`" || (character === "$" && isShellExpansionStart(value, index))) return true;
	}
	return false;
}

/**
 * Blank out quoted spans so shell metacharacters inside a literal argument
 * value (e.g. `--evidence "p99 500ms -> 120ms"`) are not misread as
 * redirections or separators.
 *
 * Both quote styles are masked because in POSIX shells neither one can contain
 * a redirection or a command separator: `>`, `|`, `;`, and `&` are always
 * literal data inside quotes. Masking only single quotes made every `>` in
 * double-quoted PROSE look like a real redirect, so ordinary evidence text
 * (`"throughput > baseline"`, `"500ms -> 120ms"`) was scanned as a file write
 * and blocked.
 *
 * Double quotes differ from single quotes in one way that matters here: they
 * still expand `$(...)` and backticks, and that substitution IS live code. So
 * the literal text of a double-quoted span is masked while any substitution
 * inside it is preserved verbatim for the scanners that follow.
 *
 * One span is never prose: a quoted word that is the OPERAND of a redirection
 * or of `of=` (`> "/dev/null"`, `>" src.ts"`, `of=" /dev/null"`) names a file.
 * Masking it would erase the very path the sink and bypass checks must read, so
 * operand spans are preserved verbatim. The returned dequoted view performs
 * shell quote removal for executable-word/argument extraction while replacing
 * quoted separators with inert placeholders.
 */
/**
 * Does the double quote at `quoteIndex` open a redirection / `of=` operand
 * rather than a prose argument? Only whitespace may sit between the operator
 * and the quote, so `> "x"`, `>"x"`, `2>>"x"`, `>|"x"`, and `of="x"` all
 * qualify, while `--evidence "a > b"` does not.
 */
function opensRedirectionOperand(command: string, quoteIndex: number): boolean {
	let cursor = quoteIndex - 1;
	while (cursor >= 0 && (command[cursor] === " " || command[cursor] === "\t")) cursor -= 1;
	if (cursor < 0) return false;
	const previous = command[cursor];
	if (previous === ">" || previous === "<" || previous === "|" || previous === "&") {
		// `|`/`&` qualify only as part of a redirection operator (`>|`, `>&`).
		if (previous === "|" || previous === "&") {
			const before = command[cursor - 1];
			return before === ">" || before === "<";
		}
		return true;
	}
	// `of="..."` (dd) names an output file the same way a redirection does.
	return previous === "=" && /(?:^|[\s;&|])of=$/i.test(command.slice(0, cursor + 1));
}

interface MaskedQuotedSpans {
	masked: string;
	/**
	 * Quote removal preserves executable word characters while neutralizing
	 * quoted separators/metacharacters. This lets mutation extraction recognize
	 * `r"m"` and `rm "src/product.ts"` without re-exposing prose as syntax.
	 */
	dequoted: string;
	/** True when live syntax cannot be balanced by this lightweight parser. */
	unmodeled: boolean;
}

type QuotedSpanFrame = {
	kind: "root" | "paren" | "backtick";
	quote: "none" | "single" | "double";
	parenDepth: number;
	quotedOperand: boolean;
	/** An unquoted `#` comment consumes the rest of this live frame line. */
	comment: boolean;
	/** Last live byte in this frame, used for comment-boundary recognition. */
	previous: string;
	/** True while the frame is at a command-list boundary before its first word. */
	expectCommand: boolean;
};

function maskQuotedSpans(command: string): MaskedQuotedSpans {
	let masked = "";
	let dequoted = "";
	let unmodeledSyntax = false;
	const frames: QuotedSpanFrame[] = [
		{
			kind: "root",
			quote: "none",
			parenDepth: 0,
			quotedOperand: false,
			comment: false,
			previous: "",
			expectCommand: true,
		},
	];
	const dequoteData = (character: string): string => (/[\w./-]/.test(character) ? character : "_");
	const appendLive = (frame: QuotedSpanFrame, character: string): void => {
		masked += character;
		dequoted += character;
		frame.previous = character;
		if (character === "\n" || ";|&".includes(character)) frame.expectCommand = true;
		else if (character === "(" && frame.kind === "paren") frame.expectCommand = true;
		else if (!/\s/.test(character)) frame.expectCommand = false;
	};
	const appendQuoted = (character: string, operand: boolean): void => {
		if (operand) masked += character;
		else masked += character === "\n" ? "\n" : " ";
		dequoted += dequoteData(character);
	};

	for (let index = 0; index < command.length; index += 1) {
		const frame = frames.at(-1) as QuotedSpanFrame;
		const character = command[index] as string;
		const next = command[index + 1];

		// A comment inside a live substitution must not let a literal `)` close
		// that substitution. Preserve the newline as syntax, but mask all bytes
		// before it as inert comment data.
		if (frame.comment) {
			if (character === "\n") {
				frame.comment = false;
				appendLive(frame, character);
			} else {
				appendQuoted(character, false);
			}
			continue;
		}

		// Backslash escapes are quote syntax, not command boundaries. In the
		// dequoted view the escaped byte survives only as data; in the masked
		// view preserve the historical bytes so redirection extraction remains
		// conservative.
		if (character === "\\" && frame.quote !== "single") {
			if (next === undefined) {
				appendQuoted(character, frame.quote !== "none" && frame.quotedOperand);
				continue;
			}
			if (next === "\n") {
				index += 1;
				continue;
			}
			if (frame.quote === "none" || frame.quotedOperand) masked += character + next;
			else masked += "  ";
			dequoted += dequoteData(next);
			frame.previous = "_";
			if (frame.quote === "none") frame.expectCommand = false;
			index += 1;
			continue;
		}

		if (frame.quote === "single") {
			if (character === "'") {
				masked += character;
				frame.quote = "none";
				frame.quotedOperand = false;
				frame.previous = character;
			} else {
				appendQuoted(character, frame.quotedOperand);
			}
			continue;
		}

		if (frame.quote === "double") {
			if (character === '"') {
				masked += character;
				frame.quote = "none";
				frame.quotedOperand = false;
				frame.previous = character;
				continue;
			}
			// A substitution is live even when it appears inside a double-quoted
			// argument. Push a separate parser frame so quotes/parentheses inside
			// the substitution cannot close the surrounding `"` prematurely.
			if (character === "$" && next === "(") {
				masked += "$(";
				dequoted += "$(";
				frame.previous = "(";
				frame.expectCommand = false;
				frames.push({
					kind: "paren",
					quote: "none",
					parenDepth: 0,
					quotedOperand: false,
					comment: false,
					previous: "",
					expectCommand: true,
				});
				index += 1;
				continue;
			}
			if (character === "`") {
				masked += character;
				dequoted += character;
				frame.previous = character;
				frame.expectCommand = false;
				frames.push({
					kind: "backtick",
					quote: "none",
					parenDepth: 0,
					quotedOperand: false,
					comment: false,
					previous: "",
					expectCommand: true,
				});
				continue;
			}
			if (character === "$" && isShellExpansionStart(command, index)) {
				// Keep a live expansion marker in the dequoted view so destination
				// extraction can reject unresolved shell-expanded write targets.
				masked += frame.quotedOperand ? character : " ";
				dequoted += character;
				continue;
			}
			appendQuoted(character, frame.quotedOperand);
			continue;
		}

		// A command-substitution frame closes only at its own unquoted `)`.
		// Parentheses nested inside `$((…))`/`$( (… ) …)` are tracked separately.
		if (frame.kind === "paren" && character === ")") {
			if (frame.parenDepth > 0) {
				frame.parenDepth -= 1;
				appendLive(frame, character);
			} else {
				appendLive(frame, character);
				frames.pop();
				const parent = frames.at(-1);
				if (parent) {
					// A substitution close belongs to the current shell word.
					parent.previous = "_";
					parent.expectCommand = false;
				}
			}
			continue;
		}
		if (frame.kind === "backtick" && character === "`") {
			appendLive(frame, character);
			frames.pop();
			const parent = frames.at(-1);
			if (parent) {
				parent.previous = character;
				parent.expectCommand = false;
			}
			continue;
		}

		if (frame.quote === "none" && character === "#" && (frame.previous === "" || /[\s;|&()]/.test(frame.previous))) {
			frame.comment = true;
			appendQuoted(character, false);
			continue;
		}
		if (frame.quote === "none" && frame.expectCommand) {
			const ahead = command.slice(index, index + 9);
			if (
				frame.kind !== "root" &&
				/^(?:case|if|for|while|until|select|function|time|!|\{)(?:[\s;|&()]|$)/.test(ahead)
			) {
				// Compound commands have command positions the mutation regexes do
				// not model; `case` also uses `)` as a pattern terminator. Balanced
				// parentheses alone cannot authorize these live substitution bodies.
				unmodeledSyntax = true;
			} else if (frame.kind === "root" && /^(?:case|select|function)(?:[\s;|&()]|$)/.test(ahead)) {
				// At the root the other compounds are recovered by command-position
				// keyword normalization below, but `case` overloads `)` as a pattern
				// terminator and `select`/`function` introduce command positions the
				// regexes cannot attribute. Fail closed instead of scanning blind.
				unmodeledSyntax = true;
			}
		}
		if (character === "'") {
			masked += character;
			frame.quote = "single";
			// A single-quoted redirection/`of=` operand names a file exactly like a
			// double-quoted one (`> '/dev/null'`, `of='/dev/null'`). Masking it would
			// erase the path the sink and bypass checks must read.
			frame.quotedOperand = opensRedirectionOperand(command, index);
			frame.previous = character;
			frame.expectCommand = false;
			continue;
		}
		if (character === '"') {
			masked += character;
			frame.quote = "double";
			frame.quotedOperand = opensRedirectionOperand(command, index);
			frame.previous = character;
			frame.expectCommand = false;
			continue;
		}
		if (character === "$" && next === "(") {
			masked += "$(";
			dequoted += "$(";
			frame.previous = "(";
			frame.expectCommand = false;
			frames.push({
				kind: "paren",
				quote: "none",
				parenDepth: 0,
				quotedOperand: false,
				comment: false,
				previous: "",
				expectCommand: true,
			});
			index += 1;
			continue;
		}
		// ANSI-C (`$'…'`) and locale-translated (`$"…"`) quoting: bash strips the
		// `$` during quote removal, so `$'rm' src/product.ts` really executes `rm`.
		// The dequoted view must drop the `$` too, otherwise the executable word
		// keeps a leading `$` and misses the mutation regexes entirely. The masked
		// (syntax) view keeps the byte so redirection offsets stay conservative.
		if (character === "$" && (next === "'" || next === '"')) {
			masked += character;
			frame.quote = next === "'" ? "single" : "double";
			masked += next;
			frame.quotedOperand = opensRedirectionOperand(command, index);
			frame.previous = next;
			frame.expectCommand = false;
			index += 1;
			continue;
		}
		if (character === "`") {
			appendLive(frame, character);
			frames.push({
				kind: "backtick",
				quote: "none",
				parenDepth: 0,
				quotedOperand: false,
				comment: false,
				previous: "",
				expectCommand: true,
			});
			continue;
		}
		if (frame.kind === "paren" && character === "(") frame.parenDepth += 1;
		appendLive(frame, character);
	}

	// An unbalanced quote/substitution means the parse is unreliable; keep the
	// original text so both passes remain fail-closed rather than going blind.
	const root = frames[0];
	const unbalanced = frames.length !== 1 || root?.quote !== "none";
	if (unbalanced || unmodeledSyntax) {
		return { masked: command, dequoted: command, unmodeled: true };
	}
	// `then rm x` / `do rm x` / `{ rm x` put a mutator in a command position that
	// is not preceded by a `;`/`|`/`&` separator, so the mutation regexes would
	// read `then rm` as a single opaque word. Replacing the keyword with a `;`
	// keeps byte length (match offsets stay aligned) while exposing the position.
	const exposeCommandPositions = (value: string): string =>
		value.replace(BASH_COMMAND_POSITION_KEYWORD_RE, segment => {
			const keyword = segment.trimEnd();
			return `${keyword.slice(0, keyword.length - 1)};`.padEnd(segment.length, " ");
		});
	return { masked: exposeCommandPositions(masked), dequoted: exposeCommandPositions(dequoted), unmodeled: false };
}

function isDeviceSinkPath(value: string): boolean {
	return DEVICE_SINK_PATHS.has(cleanShellWord(value));
}

interface ShellHeredocBody {
	openerLine: number;
	delimiterLine: number;
	body: string;
	quoted: boolean;
}

interface HeredocMaskResult {
	masked: string;
	/** An unquoted-delimiter heredoc body carried `$(…)`/backtick expansion — live code the scanner cannot model. */
	opaqueExpansion: boolean;
	/** The heredoc feeds a stdin applier (patch/ed/ex/sqlite3) whose body mutates files no scan can attribute. */
	mutatingConsumer: boolean;
	heredocs: ShellHeredocBody[];
}

/** Quote/substitution state carried ACROSS physical lines so multiline constructs cannot fake heredoc openers. */
interface ShellQuoteState {
	inSingle: boolean;
	inDouble: boolean;
	/** The open single quote is ANSI-C (`$'…'`): backslash escapes inside it decode at runtime. */
	inAnsiC: boolean;
	/**
	 * Paren stack inside substitutions: `true` for a `$(`/`<(`/`>(` opener
	 * (its `)` is a word character), `false` for a plain nested paren (its `)`
	 * is an operator, so a following `#` starts a comment).
	 */
	parenStack: boolean[];
}

/**
 * Mask one physical line for syntax analysis, carrying `state` across lines:
 * quoted spans and backslash-escaped characters become spaces (they are data,
 * never syntax), so a `<<` inside `"…"`/`'…'` — even when the quote opened on a
 * PREVIOUS line — or an escaped separator like `\|` is never misread. An
 * unquoted `#` at a word boundary starts a comment: the rest of the line is
 * blanked without touching quote state, so a stray quote inside a comment
 * cannot poison later lines. A `)` closing a `$(`/`<(`/`>(` substitution is
 * part of the current word (`x=$(true)#literal`), not a comment boundary.
 * `masked` is the same length as the input so match offsets stay aligned.
 * `dequoted` applies bash-like QUOTE REMOVAL instead — quote/backslash marks
 * drop, quoted word characters stay, quoted metacharacters neutralize to `_` —
 * so obfuscated spellings (`e\val`, `'ev'al`) reassemble into their real
 * command word without quoted data ever forming fake command boundaries. A
 * leading `$` immediately before `'…'` (ANSI-C) or `"…"` (locale-translated)
 * is stripped during quote removal too, so `$'eval'`/`$"eval"` dequote to
 * plain `eval`, matching real bash quote-removal semantics for both forms.
 * `continued` reports an unescaped trailing backslash outside quotes (logical
 * line continuation).
 */
function maskLineForSyntax(
	line: string,
	state: ShellQuoteState,
): { masked: string; dequoted: string; continued: boolean; ansiCEscape: boolean } {
	let masked = "";
	let dequoted = "";
	let escaped = false;
	let previous = "";
	let ansiCEscape = false;
	// Quoted data keeps word characters (so `'ev'al` reassembles to `eval`) but
	// neutralizes everything else to `_` so it can never form a command boundary.
	const dequoteData = (character: string): string => (/[\w./-]/.test(character) ? character : "_");
	for (const character of line) {
		if (state.inSingle) {
			if (character === "'") {
				state.inSingle = false;
				state.inAnsiC = false;
			} else {
				// ANSI-C escapes (`$'\145val'`) decode at runtime into characters the
				// dequoted view cannot reproduce — flag them so the caller fails closed.
				if (state.inAnsiC && character === "\\") ansiCEscape = true;
				masked += " ";
				dequoted += dequoteData(character);
				previous = character;
				continue;
			}
			masked += "'";
			previous = character;
			continue;
		}
		if (escaped) {
			escaped = false;
			masked += " ";
			dequoted += dequoteData(character);
			previous = character;
			continue;
		}
		if (character === "\\") {
			escaped = true;
			masked += " ";
			previous = character;
			continue;
		}
		if (state.inDouble) {
			if (character === '"') state.inDouble = false;
			else {
				masked += " ";
				dequoted += dequoteData(character);
				previous = character;
				continue;
			}
			masked += '"';
			previous = character;
			continue;
		}
		if (
			character === "(" &&
			(previous === "$" || previous === "<" || previous === ">" || state.parenStack.length > 0)
		) {
			// Substitution opener, or any paren nested INSIDE one (e.g. `$((1))`,
			// `$(f (x))`): both must be balanced before the substitution closes.
			state.parenStack.push(previous === "$" || previous === "<" || previous === ">");
			masked += character;
			dequoted += character;
			previous = character;
			continue;
		}
		if (character === ")" && state.parenStack.length > 0) {
			const wasSubstitutionOpener = state.parenStack.pop() === true;
			masked += character;
			dequoted += character;
			// A substitution close binds to the surrounding word (`x=$(true)#lit`);
			// a nested subshell close is an operator, so `#` after it comments.
			previous = wasSubstitutionOpener ? "x" : ")";
			continue;
		}
		if (
			character === "#" &&
			(previous === "" || previous === " " || previous === "\t" || ";|&()".includes(previous))
		) {
			// Comment: blank the remainder without evaluating quotes inside it.
			masked += " ".repeat(line.length - masked.length);
			return { masked, dequoted, continued: false, ansiCEscape };
		}
		if (character === "'") {
			state.inSingle = true;
			masked += "'";
			// ANSI-C quoting `$'…'`: bash strips the `$` during quote removal, and
			// escapes inside decode at runtime.
			if (dequoted.endsWith("$")) {
				dequoted = dequoted.slice(0, -1);
				state.inAnsiC = true;
			}
			previous = character;
			continue;
		}
		if (character === '"') {
			state.inDouble = true;
			masked += '"';
			// `$"…"` locale-translated strings undergo the same quote removal as
			// ANSI-C `$'…'`: bash drops the `$`, so `$"eval"` dequotes to `eval`.
			if (dequoted.endsWith("$")) dequoted = dequoted.slice(0, -1);
			previous = character;
			continue;
		}
		masked += character;
		dequoted += character;
		previous = character;
	}
	return { masked, dequoted, continued: escaped, ansiCEscape };
}

const DATA_CONSUMER_NAMES = new Set(HEREDOC_DATA_CONSUMERS);
/**
 * Command-position words that force the fail-closed pass. `eval`/`source`/`.`
 * can install a shadow from data the syntax view has blanked (quoted strings,
 * /dev/stdin). `case` introduces pattern `)` terminators that desync the
 * substitution-depth scanner (`$(case x in x) …;; esac)`), making comment
 * detection unreliable — masking is disabled rather than guessing.
 */
const SHELL_EVALUATED_COMMANDS = new Set(["eval", "source", ".", "case"]);

/** Wrappers whose next word is still the effective command (`builtin eval …`, `command cat …`). */
const SHELL_COMMAND_WRAPPER_WORDS = new Set(["sudo", "builtin", "command", "exec", "nohup", "nice"]);

/** Reserved words that introduce a nested command position (`if eval …`, `while eval …`). */
const SHELL_RESERVED_PREFIX_WORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"while",
	"until",
	"do",
	"time",
	"coproc",
	"{",
	"!",
]);

/** A redirection token (`</dev/null`, `2>err`, `>out`) — not a command word. */
const SHELL_REDIRECTION_TOKEN_RE = /^\d*[<>]/;

/** Command-position words of one command-list segment: the first real word plus words after reserved prefixes. */
function commandPositionWords(segment: string): string[] {
	const words: string[] = [];
	let expectCommand = true;
	let afterWrapper = false;
	let afterBareRedirection = false;
	for (const word of segment.trim().split(/\s+/)) {
		if (!word) continue;
		// A bare redirection operator (`<`, `2>`) consumes the NEXT word as its target.
		if (afterBareRedirection) {
			afterBareRedirection = false;
			continue;
		}
		if (expectCommand) {
			if (/^\w+=/.test(word)) continue;
			// Leading redirections precede the command word (`</dev/null eval …`).
			// A bare operator (`<`, `2>`) additionally consumes its separated target.
			if (SHELL_REDIRECTION_TOKEN_RE.test(word)) {
				if (/^\d*[<>]+$/.test(word)) afterBareRedirection = true;
				continue;
			}
			if (SHELL_COMMAND_WRAPPER_WORDS.has(word.toLowerCase())) {
				// The wrapper's effective command follows, possibly after options/`--`.
				afterWrapper = true;
				continue;
			}
			if (afterWrapper && (word === "--" || word.startsWith("-"))) {
				// `command -v`/`-V` only DESCRIBES its operand — the rest is data.
				if (/^-[a-zA-Z]*[vV]/.test(word)) return words;
				// Other wrapper options (`command -p`, `builtin --`) precede the real command.
				continue;
			}
			afterWrapper = false;
			if (SHELL_RESERVED_PREFIX_WORDS.has(word.toLowerCase())) {
				// Reserved word keeps the NEXT word in command position.
				continue;
			}
			words.push(word.split("/").pop()?.toLowerCase() ?? "");
			expectCommand = false;
		}
		// Argument position: only real list operators (handled by the segment
		// split) restore command position — reserved-word TEXT here is data.
	}
	return words;
}

/** Command-list segments of a dequoted view (split at `;`, `|`, `&`, `(`, backtick, newline). */
function commandListSegments(dequotedView: string): string[] {
	return dequotedView.split(/[;|&(`\n]/);
}

/**
 * True when any command-position word of the dequoted syntax view is
 * eval/source/`.` — including nested positions after reserved words
 * (`if eval …`). `echo eval` and `find .` never match because their
 * tokens sit in argument position.
 */
function hasShellEvaluatedCommand(dequotedView: string): boolean {
	return commandListSegments(dequotedView).some(segment =>
		commandPositionWords(segment).some(word => SHELL_EVALUATED_COMMANDS.has(word)),
	);
}

/**
 * True when live syntax actually DECLARES a shadow of an allowlisted
 * data-consumer name: `name()` at a command-list start, `function name`,
 * or `alias name=…` — each in command position, so `echo function cat`
 * (argument position) never matches.
 */
function hasDataConsumerShadow(dequotedView: string): boolean {
	for (const segment of commandListSegments(dequotedView)) {
		const words = commandPositionWords(segment);
		for (let index = 0; index < words.length; index++) {
			const word = words[index] ?? "";
			if (word === "function") {
				// commandPositionWords stops after the first non-reserved word, so
				// re-inspect the raw segment for the name following `function`.
				const rawWords = segment.trim().split(/\s+/).filter(Boolean);
				const at = rawWords.findIndex(raw => raw.toLowerCase() === "function");
				const name = rawWords[at + 1]?.split("/").pop()?.toLowerCase() ?? "";
				if (DATA_CONSUMER_NAMES.has(name)) return true;
			}
			if (word === "alias") {
				const rawWords = segment.trim().split(/\s+/).filter(Boolean);
				if (rawWords.some(raw => DATA_CONSUMER_NAMES.has(raw.split("=")[0]?.toLowerCase() ?? ""))) return true;
			}
		}
	}
	// `name()` / `name ()` in command position — allow reserved-word prefixes
	// (`then cat() { … }`) before the name (POSIX function definition).
	const nameGroup = [...DATA_CONSUMER_NAMES].join("|");
	const reservedGroup = [...SHELL_RESERVED_PREFIX_WORDS].filter(word => /^\w+$/.test(word)).join("|");
	return new RegExp(
		`(?:^|[;|&{(\`\\n])\\s*(?:(?:${reservedGroup}|\\{|!)\\s+)*(?:${nameGroup})\\s*\\(\\s*\\)`,
		"i",
	).test(dequotedView);
}

/** First command word of a pipeline-segment slice of a quote-masked opener line. */
function firstCommandWord(segment: string): string {
	return commandPositionWords(segment)[0] ?? "";
}

/**
 * Classify the command consuming the heredoc at offset `at` of the comment-cut,
 * quote-masked opener line — including every DOWNSTREAM pipe stage, because
 * `cat <<'EOF' | bash` hands the body to the interpreter even though `cat` is
 * inert. Only a pipeline whose every stage is an explicitly inert data consumer
 * qualifies for body masking; any stdin applier stage fails closed; anything
 * else (interpreters, awk, unknown binaries) keeps the body live.
 */
function heredocConsumerKind(syntaxLine: string, at: number): "data" | "mutating" | "other" {
	let start = 0;
	for (let index = at - 1; index >= 0; index--) {
		const character = syntaxLine[index] ?? "";
		if (";|&(`".includes(character) || character === "\n") {
			start = index + 1;
			break;
		}
	}
	// The heredoc's own simple command plus every downstream `|` stage until the
	// command list ends (`;`, `&&`, `||`, `&`, backtick, or subshell close).
	const segments: string[] = [syntaxLine.slice(start, at)];
	let cursor = at;
	while (cursor < syntaxLine.length) {
		const character = syntaxLine[cursor] ?? "";
		if (character === ";" || character === "&" || character === "`" || character === ")") break;
		if (character === "|") {
			if (syntaxLine[cursor + 1] === "|") break;
			let stageEnd = cursor + 1;
			while (stageEnd < syntaxLine.length && !";|&`)".includes(syntaxLine[stageEnd] ?? "")) stageEnd++;
			segments.push(syntaxLine.slice(cursor + 1, stageEnd));
			cursor = stageEnd;
			continue;
		}
		cursor++;
	}
	let kind: "data" | "mutating" | "other" = "data";
	for (const segment of segments) {
		const base = firstCommandWord(segment);
		if (HEREDOC_MUTATING_CONSUMERS.has(base)) return "mutating";
		if (!HEREDOC_DATA_CONSUMERS.has(base)) kind = "other";
	}
	return kind;
}

/**
 * Blank out heredoc BODY lines so document payloads (markdown specs, plans,
 * fixtures) piped to an explicitly inert data consumer (`cat <<'EOF' >
 * /tmp/spec.md`) are not misread as shell commands: body text like `a > b` or
 * stray apostrophes must not register redirection targets or unbalance the
 * quote masker. Bodies stay UNMASKED (scanned as today) for every other
 * consumer — interpreters, awk, unknown binaries — because there the body may
 * be live code. Stdin appliers (patch/ed/ex/sqlite3) flag `mutatingConsumer`
 * and the caller fails closed. Unquoted-delimiter bodies still expand
 * `$(…)`/backticks in real shells, so masked ones flag `opaqueExpansion`. A
 * `<<` inside a comment or a quoted span (including a quote opened on a
 * previous line) is not an opener; a line-continued opener, a shadowed
 * data-consumer name (`cat() { … }`), and an unterminated heredoc all keep
 * their bodies live so the scanner stays fail-closed rather than blind.
 */
function maskHeredocBodies(command: string): HeredocMaskResult {
	if (!command.includes("<<")) {
		return { masked: command, opaqueExpansion: false, mutatingConsumer: false, heredocs: [] };
	}
	const first = maskHeredocBodiesPass(command, false);
	// Fail closed on live-syntax constructs that can install a shadow the syntax
	// view cannot see: a function/alias definition of an allowlisted consumer
	// name, or a command-position eval/source/`.` whose argument is blanked
	// quoted data. Both run against the DEQUOTED view so quoting tricks
	// (`e\val`, `'ev'al`) cannot hide the word, while heredoc bodies and
	// comments stay excluded — a spec that merely DOCUMENTS `cat() { … }` or
	// mentions "eval" in prose stays inert.
	if (first.ansiCEscape || hasDataConsumerShadow(first.dequotedView) || hasShellEvaluatedCommand(first.dequotedView)) {
		return maskHeredocBodiesPass(command, true).result;
	}
	return first.result;
}

function maskHeredocBodiesPass(
	command: string,
	shadowed: boolean,
): { result: HeredocMaskResult; dequotedView: string; ansiCEscape: boolean } {
	const lines = command.split("\n");
	const out: string[] = [];
	const dequotedLines: string[] = [];
	const state: ShellQuoteState = { inSingle: false, inDouble: false, inAnsiC: false, parenStack: [] };
	let previousContinued = false;
	let opaqueExpansion = false;
	let mutatingConsumer = false;
	let sawAnsiCEscape = false;
	const heredocs: ShellHeredocBody[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		out.push(line);
		// Cross-line quote masking decides whether a `<<` is real syntax or inert
		// data — even when the enclosing quote opened on a previous line.
		const { masked, dequoted, continued, ansiCEscape } = maskLineForSyntax(line, state);
		if (ansiCEscape) sawAnsiCEscape = true;
		const syntax = masked;
		const isContinuationLine = previousContinued;
		// Bash removes a backslash-newline pair entirely: fold a continuation into
		// the previous dequoted line so split command words (`e\` + `val`)
		// reassemble for command/shadow detection.
		if (isContinuationLine && dequotedLines.length > 0) {
			let previousDequoted = dequotedLines[dequotedLines.length - 1] ?? "";
			// A continuation can also split ANSI-C/locale quoting (`$\` + `'eval'` or
			// `$\` + `"eval"`): the rejoined `$'`/`$"` still drops its `$` during
			// quote removal.
			if (previousDequoted.endsWith("$") && (line.startsWith("'") || line.startsWith('"'))) {
				previousDequoted = previousDequoted.slice(0, -1);
				// The masker already opened this quote as ordinary (it ran before the
				// fold), so re-check the rejoined ANSI-C span for runtime-decoding
				// escapes (`$\` + `'\145val'`) it could not have flagged.
				if (line.startsWith("'") && /^'[^']*\\/.test(line)) sawAnsiCEscape = true;
			}
			dequotedLines[dequotedLines.length - 1] = previousDequoted + dequoted;
		} else {
			dequotedLines.push(dequoted);
		}
		previousContinued = continued;
		for (const match of line.matchAll(BASH_HEREDOC_OPEN_RE)) {
			const at = match.index ?? 0;
			if (syntax.slice(at, at + 2) !== "<<") continue;
			const delimiter = match[2] ?? match[3] ?? match[5] ?? "";
			if (!delimiter) continue;
			let kind = heredocConsumerKind(syntax, at);
			// A continued/continuation opener line hides part of the pipeline
			// (`cat <<'EOF' \` / `| bash`); a shadowed consumer name is untrustworthy.
			// Both downgrade masking eligibility, never block eligibility.
			if (kind === "data" && (shadowed || continued || isContinuationLine)) kind = "other";
			if (kind === "mutating") mutatingConsumer = true;
			const quoted = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
			const stripTabs = match[1] === "-";
			let end = -1;
			for (let scan = index + 1; scan < lines.length; scan++) {
				const candidate = stripTabs ? (lines[scan] ?? "").replace(/^\t+/, "") : (lines[scan] ?? "");
				if (candidate === delimiter) {
					end = scan;
					break;
				}
			}
			if (end === -1) {
				return {
					result: { masked: command, opaqueExpansion, mutatingConsumer, heredocs },
					dequotedView: dequotedLines.join("\n"),
					ansiCEscape: sawAnsiCEscape,
				};
			}
			const heredocBody = lines
				.slice(index + 1, end)
				.map(bodyLine => (stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine))
				.join("\n");
			heredocs.push({ openerLine: index, delimiterLine: end, body: heredocBody, quoted });
			const maskBody = kind === "data" || kind === "mutating";
			for (let body = index + 1; body < end; body++) {
				const bodyLine = lines[body] ?? "";
				if (maskBody && !quoted && /\$\(|`/.test(bodyLine)) opaqueExpansion = true;
				out.push(maskBody ? "" : bodyLine);
			}
			out.push(lines[end] ?? "");
			index = end;
			// Heredoc bodies are data: they never affect the shell quote state or
			// the syntax view used for shadow detection.
			previousContinued = false;
		}
	}
	return {
		result: { masked: out.join("\n"), opaqueExpansion, mutatingConsumer, heredocs },
		dequotedView: dequotedLines.join("\n"),
		ansiCEscape: sawAnsiCEscape,
	};
}

/**
 * A command-substitution body and whether its delimiters were balanced. An
 * unbalanced body is an unreliable parse and the caller fails closed on it.
 */
interface SubstitutionBody {
	body: string;
	balanced: boolean;
}

/** Keep parser-frame recursion bounded before extractBashTargets' semantic depth guard. */
const SUBSTITUTION_PARSER_MAX_DEPTH = 64;

/**
 * Scan a `$(` body starting just after the opening paren. Quotes inside the
 * body are honoured: a `)` inside `'...'` or `"..."` is data, not the closer.
 * Nested substitutions are scanned with their own quote/comment frame, so a
 * `#` or quote inside `$(...)` nested in a double-quoted outer substitution
 * cannot desynchronise this frame. Returns the body and the index just past
 * its closing paren, or `end === command.length` with `balanced: false`.
 */
function scanDollarParenBody(command: string, start: number, parserDepth = 0): SubstitutionBody & { end: number } {
	let depth = 1;
	let inSingle = false;
	let inDouble = false;
	let inComment = false;
	let previous = "";
	for (let cursor = start; cursor < command.length; cursor += 1) {
		const character = command[cursor];
		if (inComment) {
			if (character === "\n") {
				inComment = false;
				previous = character;
			}
			continue;
		}
		if (character === "\\" && !inSingle) {
			cursor += 1;
			previous = "x";
			continue;
		}
		if (character === "'" && !inDouble) {
			inSingle = !inSingle;
			previous = character;
			continue;
		}
		if (character === '"' && !inSingle) {
			inDouble = !inDouble;
			previous = character;
			continue;
		}
		if (inSingle) continue;
		if (character === "$" && command[cursor + 1] === "(") {
			if (parserDepth >= SUBSTITUTION_PARSER_MAX_DEPTH) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			const nested = scanDollarParenBody(command, cursor + 2, parserDepth + 1);
			if (!nested.balanced) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			cursor = nested.end - 1;
			previous = "x";
			continue;
		}
		if (character === "`") {
			if (parserDepth >= SUBSTITUTION_PARSER_MAX_DEPTH) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			const nested = scanBacktickBody(command, cursor + 1, parserDepth + 1);
			if (!nested.balanced) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			cursor = nested.end - 1;
			previous = "x";
			continue;
		}
		if (!inDouble && character === "#" && (previous === "" || /\s/.test(previous) || ";|&()".includes(previous))) {
			inComment = true;
			continue;
		}
		if (!inDouble && character === "(") depth += 1;
		else if (!inDouble && character === ")") {
			depth -= 1;
			if (depth === 0) {
				return { body: command.slice(start, cursor), balanced: true, end: cursor + 1 };
			}
			previous = ")";
			continue;
		}
		previous = character;
	}
	return { body: command.slice(start), balanced: false, end: command.length };
}

/**
 * Scan a backtick command substitution with the same quote/comment rules as
 * `scanDollarParenBody`. Nested `$()` frames are skipped with their own
 * parser so backticks in those frames cannot close this one.
 */
function scanBacktickBody(command: string, start: number, parserDepth = 0): SubstitutionBody & { end: number } {
	let inSingle = false;
	let inDouble = false;
	let inComment = false;
	let previous = "";
	for (let cursor = start; cursor < command.length; cursor += 1) {
		const character = command[cursor];
		if (inComment) {
			if (character === "\n") {
				inComment = false;
				previous = character;
			}
			continue;
		}
		if (character === "\\" && !inSingle) {
			cursor += 1;
			previous = "x";
			continue;
		}
		if (character === "'" && !inDouble) {
			inSingle = !inSingle;
			previous = character;
			continue;
		}
		if (character === '"' && !inSingle) {
			inDouble = !inDouble;
			previous = character;
			continue;
		}
		if (inSingle) continue;
		if (character === "$" && command[cursor + 1] === "(") {
			if (parserDepth >= SUBSTITUTION_PARSER_MAX_DEPTH) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			const nested = scanDollarParenBody(command, cursor + 2, parserDepth + 1);
			if (!nested.balanced) {
				return { body: command.slice(start), balanced: false, end: command.length };
			}
			cursor = nested.end - 1;
			previous = "x";
			continue;
		}
		if (character === "`") {
			return { body: command.slice(start, cursor), balanced: true, end: cursor + 1 };
		}
		if (!inDouble && character === "#" && (previous === "" || /\s/.test(previous) || ";|&()".includes(previous))) {
			inComment = true;
			continue;
		}
		previous = character;
	}
	return { body: command.slice(start), balanced: false, end: command.length };
}

/**
 * Collect the bodies of `$(...)` and backtick command substitutions. Their
 * contents are a live command list wherever they appear -- including inside a
 * double-quoted span -- so the caller rescans each one as its own script.
 *
 * Quote state is tracked the way the shell does it: an apostrophe inside a
 * double-quoted word is data, not a single-quote opener, so `"it's $(rm x)"`
 * still yields the substitution; a `)` inside a quoted argument does not close
 * the body, so `$(printf ')'; rm x)` yields the whole body. Single-quoted spans
 * are skipped because they suppress substitution entirely. Shell comments are
 * skipped only at word boundaries, and their quote-like text cannot poison the
 * surrounding frame. A body whose delimiters never balance is reported as such
 * so the caller fails closed.
 */
function extractSubstitutionBodies(command: string): SubstitutionBody[] {
	const bodies: SubstitutionBody[] = [];
	let inSingle = false;
	let inDouble = false;
	let inComment = false;
	let previous = "";
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index];
		if (inComment) {
			if (character === "\n") {
				inComment = false;
				previous = character;
			}
			continue;
		}
		if (character === "\\" && !inSingle) {
			index += 1;
			previous = "x";
			continue;
		}
		if (character === "'" && !inDouble) {
			inSingle = !inSingle;
			previous = character;
			continue;
		}
		if (character === '"' && !inSingle) {
			inDouble = !inDouble;
			previous = character;
			continue;
		}
		if (inSingle) continue;
		if (character === "$" && command[index + 1] === "(") {
			const scanned = scanDollarParenBody(command, index + 2);
			bodies.push({ body: scanned.body, balanced: scanned.balanced });
			index = scanned.end - 1;
			previous = "x";
			continue;
		}
		if (character === "`") {
			const scanned = scanBacktickBody(command, index + 1);
			bodies.push({ body: scanned.body, balanced: scanned.balanced });
			index = scanned.end - 1;
			previous = "x";
			continue;
		}
		if (!inDouble && character === "#" && (previous === "" || /\s/.test(previous) || ";|&()".includes(previous))) {
			inComment = true;
			continue;
		}
		previous = character;
	}
	return bodies;
}

const BASH_SED_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?sed\\b((?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^'";&|()\\n\\\\])*)`,
	"gi",
);
const BASH_AWK_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:if|then|else|elif|do|in)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:awk|gawk|mawk|nawk|busybox\\s+awk)\\b((?:'[^']*'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^'";&|()\\n\\\\])*)`,
	"gi",
);

/** `true` when index sits at a sed command letter, not inside a pattern. */
function sedCommandPosition(script: string, index: number): boolean {
	if (index === 0) return true;
	return /[\s;{}\n\d$,]/.test(script[index - 1] ?? "");
}

function sedWriteName(script: string, index: number): { path: string | null; next: number } {
	let cursor = index;
	while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) cursor++;
	const start = cursor;
	while (cursor < script.length && script[cursor] !== ";" && script[cursor] !== "\n" && script[cursor] !== "}") {
		cursor++;
	}
	return { path: cursor > start ? script.slice(start, cursor) : null, next: cursor };
}

function sedAddressEnd(script: string, start: number): number | undefined {
	if (script[start] === "/") {
		let cursor = start + 1;
		while (cursor < script.length) {
			if (script[cursor] === "\\") {
				cursor += 2;
				continue;
			}
			if (script[cursor] === "/") return cursor + 1;
			cursor++;
		}
		return undefined;
	}
	if (script[start] === "$") return start + 1;
	if (!/\d/.test(script[start] ?? "")) return undefined;
	let cursor = start + 1;
	while (/\d/.test(script[cursor] ?? "")) cursor++;
	if (script[cursor] === "~") {
		cursor++;
		while (/\d/.test(script[cursor] ?? "")) cursor++;
	}
	return cursor;
}

function sedAddressWithModifiersEnd(script: string, start: number): number | undefined {
	let cursor = sedAddressEnd(script, start);
	if (cursor === undefined) return undefined;
	if (script[start] === "/") {
		while (script[cursor] === "I" || script[cursor] === "M") cursor++;
	}
	return cursor;
}

function sedRegexAddressWritePath(script: string, start: number): { path: string | null; next: number } | undefined {
	let cursor = sedAddressWithModifiersEnd(script, start);
	if (cursor === undefined) return undefined;
	while (script[cursor] === " " || script[cursor] === "\t") cursor++;
	if (script[cursor] === ",") {
		cursor++;
		while (script[cursor] === " " || script[cursor] === "\t") cursor++;
		const rangeEnd = sedAddressWithModifiersEnd(script, cursor);
		if (rangeEnd === undefined) return undefined;
		cursor = rangeEnd;
		while (script[cursor] === " " || script[cursor] === "\t") cursor++;
	}
	if (script[cursor] === "!") cursor++;
	while (script[cursor] === " " || script[cursor] === "\t") cursor++;
	if ((script[cursor] !== "w" && script[cursor] !== "W") || !" \t;\n}".includes(script[cursor + 1] ?? "\n")) {
		return undefined;
	}
	return sedWriteName(script, cursor + 1);
}

/**
 * Filename a sed script writes with the `w`/`W` command or an `s///w file` flag.
 * `undefined` means this text does not write. `null` means it writes without a
 * literal filename.
 */
/**
 * GNU sed can execute shell commands: the `e` command replaces the pattern
 * space with a shell command's output and `s///e` runs the result. Neither form
 * names a file, so their write targets cannot be derived and the whole program
 * must be treated as an unclassified mutation.
 */
function sedScriptRunsShellCommand(script: string): boolean {
	// GNU sed accepts a numeric, `$`, or regular-expression address (`/re/e cmd`).
	if (/(?:^|[;{}\n])\s*(?:(?:[0-9$]+(?:,[0-9$]+)?|\/(?:\\[\s\S]|[^\\/\n])*\/)\s*!?\s*)?e(?=[\s;}\n]|$)/.test(script))
		return true;
	return /\bs(\W)(?:\\.|(?!\1)[^\n])*?\1(?:\\.|(?!\1)[^\n])*?\1[gpiImM0-9]*e(?![A-Za-z])/.test(script);
}

function sedScriptWritePath(script: string): string | null | undefined {
	if (sedScriptRunsShellCommand(script)) return null;
	let index = 0;
	let foundWrite = false;
	let foundPath: string | null | undefined;
	while (index < script.length) {
		const character = script[index] ?? "";
		if (" \t\n;{}".includes(character)) {
			index++;
			continue;
		}
		if (character === "/" && sedCommandPosition(script, index)) {
			const written = sedRegexAddressWritePath(script, index);
			if (written) {
				if (foundWrite) return null;
				foundWrite = true;
				foundPath = written.path;
				index = Math.max(written.next, index + 1);
				continue;
			}
		}
		if ((character === "w" || character === "W") && sedCommandPosition(script, index)) {
			const next = script[index + 1];
			if (next === undefined || " \t;\n}".includes(next)) {
				const taken = sedWriteName(script, index + 1);
				if (foundWrite) return null;
				foundWrite = true;
				foundPath = taken.path;
				index = Math.max(taken.next, index + 1);
				continue;
			}
		}
		if (character === "s" && index + 1 < script.length) {
			const delimiter = script[index + 1] ?? "";
			if (delimiter && !/[\s\\]/.test(delimiter)) {
				index += 2;
				let fields = 1;
				while (index < script.length && fields < 3) {
					if (script[index] === "\\") {
						index += 2;
						continue;
					}
					if (script[index] === delimiter) fields++;
					index++;
				}
				while (index < script.length && script[index] !== ";" && script[index] !== "\n" && script[index] !== "}") {
					if (
						(script[index] === "w" || script[index] === "W") &&
						(script[index + 1] === " " || script[index + 1] === "\t")
					) {
						const taken = sedWriteName(script, index + 1);
						if (foundWrite) return null;
						foundWrite = true;
						foundPath = taken.path;
						index = Math.max(taken.next, index + 1);
						break;
					}
					index++;
				}
				continue;
			}
		}
		index++;
	}
	return foundWrite ? foundPath : undefined;
}

/**
 * `-c`/`-e` bodies are one shell word, so a `;` inside the quotes is not a
 * statement break. The line-oriented interpreter regex stops at that `;` and
 * misses `import shutil; shutil.copy(...)`.
 */
function interpreterStatementEnd(command: string, start: number): number {
	let index = start;
	let inSingle = false;
	let inDouble = false;
	while (index < command.length) {
		const character = command[index] ?? "";
		if (inSingle) {
			if (character === "'") inSingle = false;
			index++;
			continue;
		}
		if (inDouble) {
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (character === '"') inDouble = false;
			index++;
			continue;
		}
		if (character === "'") {
			inSingle = true;
			index++;
			continue;
		}
		if (character === '"') {
			inDouble = true;
			index++;
			continue;
		}
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (character === ";" || character === "&" || character === "|" || character === "\n") break;
		index++;
	}
	return index;
}

function pythonFStringExecutableCode(source: string, start: number): { code: string; end: number } {
	const quoteLength = source.startsWith('"""', start) || source.startsWith("'''", start) ? 3 : 1;
	const quote = source.slice(start, start + quoteLength);
	const fields: { brackets: number; format: boolean }[] = [];
	let code = "";
	for (let index = start + quoteLength; index < source.length; index++) {
		const character = source[index];
		const field = fields.at(-1);
		if (!field && source.startsWith(quote, index)) return { code, end: index + quoteLength };
		if (!field || field.format) {
			if (!field && character === "\\" && (source[index + 1] === quote[0] || source[index + 1] === "\\")) {
				index++;
			} else if (!field && (source.startsWith("{{", index) || source.startsWith("}}", index))) {
				index++;
			} else if (character === "{") {
				fields.push({ brackets: 0, format: false });
				code += ";";
			} else if (field && character === "}") {
				fields.pop();
				code += ";";
			}
			continue;
		}
		const isFString =
			(character === "'" || character === '"') &&
			/(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(source.slice(Math.max(0, index - 3), index));
		const nested = isFString ? pythonFStringExecutableCode(source, index) : undefined;
		const end = nested?.end ?? skipNoise(source, index, "py");
		if (end !== index) {
			code += nested ? `;${nested.code};` : " ";
			index = end - 1;
			continue;
		}
		if (character === "}" && field.brackets === 0) {
			fields.pop();
			code += ";";
		} else if (character === ":" && field.brackets === 0) {
			field.format = true;
		} else {
			if (character === "(" || character === "[" || character === "{") field.brackets++;
			if (character === ")" || character === "]" || character === "}") field.brackets--;
			code += character;
		}
	}
	return { code, end: source.length };
}

function pythonSystemCallArguments(script: string): { starts: number[]; unclassifiable: boolean } {
	const starts: number[] = [];
	let quote: "'" | '"' | null = null;
	let tripleQuote = false;
	let inComment = false;
	let unclassifiable = false;
	for (let index = 0; index < script.length; index++) {
		const character = script[index] ?? "";
		if (inComment) {
			if (character === "\n") inComment = false;
			continue;
		}
		if (quote) {
			if (character === "\\") {
				index++;
				continue;
			}
			if (tripleQuote && script.startsWith(quote.repeat(3), index)) {
				quote = null;
				tripleQuote = false;
				index += 2;
				continue;
			}
			if (!tripleQuote && character === quote) quote = null;
			continue;
		}
		if (character === "#") {
			inComment = true;
			continue;
		}
		if (character === "'" || character === '"') {
			const isFString = /(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(script.slice(0, index));
			tripleQuote = script.startsWith(character.repeat(3), index);
			quote = character;
			if (tripleQuote) {
				const close = script.indexOf(character.repeat(3), index + 3);
				const body = close < 0 ? script.slice(index + 3) : script.slice(index + 3, close);
				if (isFString && /\bos\s*\.\s*system\s*\(/.test(body)) unclassifiable = true;
				index += 2;
			} else if (isFString) {
				let close = index + 1;
				while (close < script.length) {
					if (script[close] === "\\") {
						close += 2;
						continue;
					}
					if (script[close] === character) break;
					close++;
				}
				if (/\bos\s*\.\s*system\s*\(/.test(script.slice(index + 1, close))) unclassifiable = true;
			}
			continue;
		}
		const call = script.slice(index).match(/^\bos\s*\.\s*system\s*\(/);
		if (call) {
			starts.push(index + call[0].length);
			index += call[0].length - 1;
		}
	}
	// `os.system` can reach the shell under another name: a captured callable
	// (`run = os.system`), a module alias (`import os as o`), a direct import alias
	// (`from os import system as run`), or any other `<obj>.system(...)`. Neither form
	// names its command here, so the shell payload is unclassifiable rather than invisible.
	const systemCalls = (script.match(/\.\s*system\s*\(/g) ?? []).length;
	const osSystemCalls = (script.match(/\bos\s*\.\s*system\s*\(/g) ?? []).length;
	if (systemCalls > osSystemCalls) unclassifiable = true;
	if (/\b[A-Za-z_]\w*\s*=\s*(?:os\s*\.\s*(?:system|popen)|subprocess\s*\.\s*\w+)\b/.test(script))
		unclassifiable = true;
	// Reuse the interpreter lexer so inert import/call text cannot shadow live aliases.
	let code = "";
	let interpolatedCode = "";
	for (let index = 0; index < script.length; ) {
		const isFString =
			(script[index] === "'" || script[index] === '"') &&
			/(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(script.slice(Math.max(0, index - 3), index));
		const fString = isFString ? pythonFStringExecutableCode(script, index) : undefined;
		const end = fString?.end ?? skipNoise(script, index, "py");
		if (end !== index) {
			const source = script.slice(index, end);
			if (fString) interpolatedCode += `;${fString.code};`;
			code += source.replace(/[^\n]/g, " ");
			index = end;
		} else {
			code += script[index];
			index++;
		}
	}
	code = code.replace(/\\\r?\n/g, " ");
	const callableCode = `${code}\n${interpolatedCode}`.replace(/\\\r?\n/g, " ");
	const subprocessMethods = "run|Popen|call|check_call|check_output|getoutput|getstatusoutput|fork_exec";
	const osLaunchMethods = "popen|spawn[a-zA-Z_]*|exec[a-zA-Z_]*|posix_spawn[a-zA-Z_]*|forkpty|fork";
	// asyncio spawns through its own module functions and through event-loop methods;
	// both start a child outside the runner's process group.
	const asyncioLaunchMethods = "create_subprocess_exec|create_subprocess_shell|subprocess_exec|subprocess_shell";
	const subprocessModules = new Set<string>(["subprocess"]);
	const osModules = new Set<string>(["os", "posix"]);
	const asyncioModules = new Set<string>(["asyncio"]);
	// Native FFI and alternate process modules can fork, detach, or invoke libc directly
	// without passing through the tracked Python APIs above. Treat any use of their
	// module attributes as opaque so an escaped worker cannot remove the stop fence.
	const conservativeModules = new Set<string>(["multiprocessing", "pty", "ctypes", "_ctypes", "cffi"]);
	type PythonLaunchModuleKind = "subprocess" | "os" | "asyncio" | "conservative";
	const moduleKind = (moduleName: string): PythonLaunchModuleKind | undefined => {
		if (moduleName === "subprocess" || moduleName === "_posixsubprocess") return "subprocess";
		if (moduleName === "os" || moduleName === "posix") return "os";
		if (moduleName === "asyncio") return "asyncio";
		if (
			moduleName === "multiprocessing" ||
			moduleName === "pty" ||
			moduleName === "ctypes" ||
			moduleName.startsWith("ctypes.") ||
			moduleName === "_ctypes" ||
			moduleName === "cffi"
		)
			return "conservative";
		return undefined;
	};
	for (const statement of code.split(/[;\n]/)) {
		const imported = statement.trim().match(/^import\s+(.+)$/);
		if (!imported) continue;
		for (const part of (imported[1] ?? "").split(",")) {
			const parsed = part.trim().match(/^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
			if (!parsed) continue;
			const [, moduleName = "", alias] = parsed;
			const kind = moduleKind(moduleName);
			if (kind === "subprocess") subprocessModules.add(alias ?? moduleName);
			else if (kind === "os") osModules.add(alias ?? moduleName);
			else if (kind === "asyncio") asyncioModules.add(alias ?? moduleName);
			else if (kind === "conservative") conservativeModules.add(alias ?? moduleName.split(".")[0]!);
		}
	}
	if (
		/\bconcurrent\s*\.\s*futures\s*\.\s*ProcessPoolExecutor\b|\bfrom\s+concurrent(?:\.futures)?\s+import\s+\(?[^\n;)]*ProcessPoolExecutor/.test(
			callableCode,
		)
	)
		unclassifiable = true;
	for (const alias of subprocessModules) {
		if (new RegExp(`\\b${alias}\\s*\\.\\s*(?:${subprocessMethods})\\s*\\(`).test(callableCode)) unclassifiable = true;
		if (new RegExp(`\\b[A-Za-z_]\\w*\\s*=\\s*${alias}\\s*\\.\\s*(?:${subprocessMethods})\\b`).test(callableCode))
			unclassifiable = true;
	}
	for (const alias of osModules) {
		if (new RegExp(`\\b${alias}\\s*\\.\\s*(?:${osLaunchMethods})\\s*\\(`).test(callableCode)) unclassifiable = true;
		if (new RegExp(`\\b[A-Za-z_]\\w*\\s*=\\s*${alias}\\s*\\.\\s*(?:system|${osLaunchMethods})\\b`).test(callableCode))
			unclassifiable = true;
	}
	for (const alias of asyncioModules) {
		if (new RegExp(`\\b${alias}\\s*\\.\\s*(?:${asyncioLaunchMethods})\\s*\\(`).test(callableCode))
			unclassifiable = true;
		if (new RegExp(`\\b[A-Za-z_]\\w*\\s*=\\s*${alias}\\s*\\.\\s*(?:${asyncioLaunchMethods})\\b`).test(callableCode))
			unclassifiable = true;
	}
	for (const alias of conservativeModules) {
		if (new RegExp(`\\b${alias}\\s*\\.`).test(callableCode)) unclassifiable = true;
		if (new RegExp(`\\b[A-Za-z_]\\w*\\s*=\\s*${alias}\\b`).test(callableCode)) unclassifiable = true;
	}
	// A loop method (`loop.subprocess_exec(...)`) or a re-exported name reaches the same
	// spawn without the module spelling, so any call by that name stays conservative.
	if (new RegExp(`(?:^|[^\\w])(?:${asyncioLaunchMethods})\\s*\\(`, "m").test(callableCode)) unclassifiable = true;
	for (const imported of code.matchAll(/\bfrom\s+([A-Za-z_][\w.]*)\s+import\s+(?:\(([^)]*)\)|([^;\n]+))/g)) {
		const moduleName = imported[1] ?? "";
		const kind = moduleKind(moduleName);
		if (!kind) continue;
		const names = imported[2] ?? imported[3] ?? "";
		for (const item of names.split(",")) {
			const parsed = item
				.trim()
				.replace(/\\\s*\n/g, " ")
				.match(/^([A-Za-z_]\w*|\*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
			if (!parsed) continue;
			const [, importedName, alias] = parsed;
			if (importedName === "*") {
				if (kind === "subprocess") {
					if (new RegExp(`\\b(?:${subprocessMethods})\\s*\\(`).test(callableCode)) unclassifiable = true;
				} else if (kind === "asyncio") {
					if (new RegExp(`\\b(?:${asyncioLaunchMethods})\\s*\\(`).test(callableCode)) unclassifiable = true;
				} else if (kind === "conservative") unclassifiable = true;
				else if (new RegExp(`\\b(?:system|${osLaunchMethods})\\s*\\(`).test(callableCode)) unclassifiable = true;
				continue;
			}
			const isProcessLaunch =
				kind === "subprocess"
					? new RegExp(`^(?:${subprocessMethods})$`).test(importedName)
					: kind === "asyncio"
						? new RegExp(`^(?:${asyncioLaunchMethods})$`).test(importedName)
						: kind === "conservative"
							? true
							: new RegExp(`^(?:system|${osLaunchMethods})$`).test(importedName);
			if (!isProcessLaunch) continue;
			const localName = alias ?? importedName;
			if (
				new RegExp(`\\b${localName}\\s*\\(`).test(callableCode) ||
				new RegExp(`\\b[A-Za-z_]\\w*\\s*=\\s*${localName}\\b`).test(callableCode)
			)
				unclassifiable = true;
		}
	}
	return { starts, unclassifiable };
}

function pythonSystemCommand(script: string, start: number): string | undefined {
	let index = start;
	while (/\s/.test(script[index] ?? "")) index++;
	const quote = script[index];
	if (quote !== "'" && quote !== '"') return undefined;
	const tripleQuote = script.startsWith(quote.repeat(3), index);
	index += tripleQuote ? 3 : 1;
	let value = "";
	let hasEscape = false;
	while (index < script.length) {
		if (script[index] === "\\") {
			hasEscape = true;
			index += 2;
			continue;
		}
		if (tripleQuote && script.startsWith(quote.repeat(3), index)) {
			index += 3;
			while (/\s/.test(script[index] ?? "")) index++;
			return !hasEscape && script[index] === ")" ? value : undefined;
		}
		if (!tripleQuote && script[index] === quote) {
			index++;
			while (/\s/.test(script[index] ?? "")) index++;
			return !hasEscape && script[index] === ")" ? value : undefined;
		}
		value += script[index];
		index++;
	}
	return undefined;
}

function collectPythonSystemWrites(
	script: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
): void {
	const calls = pythonSystemCallArguments(script);
	if (calls.unclassifiable) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	for (const start of calls.starts) {
		const payload = pythonSystemCommand(script, start);
		if (payload === undefined || depth >= 2) {
			targets.explicitMutation = true;
			targets.unknown = true;
			continue;
		}
		const nested = extractBashTargets({ command: payload }, depth + 1, perlStartupConfigured);
		if (nested.unknown) nested.explicitMutation = true;
		mergeExtractedTargets(targets, nested);
	}
}

function cleanInterpreterCodeWord(word: string): string | undefined {
	if (!word.startsWith("$'")) {
		const fullyQuoted = (/^'[^']*'$/.test(word) || /^"(?:\\.|[^"\\])*"$/.test(word)) && word.length >= 2;
		if (word.includes("$'") && !fullyQuoted) return undefined;
		return cleanShellWord(word);
	}
	if (word.length < 3 || !word.endsWith("'")) return undefined;

	let decoded = "";
	for (let index = 2; index < word.length - 1; index++) {
		const character = word[index] ?? "";
		if (character !== "\\") {
			if (character === "'") return undefined;
			decoded += character;
			continue;
		}
		const escapeCode = word[++index];
		if (escapeCode === undefined) return undefined;
		switch (escapeCode) {
			case "a":
				decoded += "\x07";
				break;
			case "b":
				decoded += "\b";
				break;
			case "e":
			case "E":
				decoded += "\x1b";
				break;
			case "f":
				decoded += "\f";
				break;
			case "n":
				decoded += "\n";
				break;
			case "r":
				decoded += "\r";
				break;
			case "t":
				decoded += "\t";
				break;
			case "v":
				decoded += "\v";
				break;
			case "\\":
			case "'":
			case '"':
			case "?":
				decoded += escapeCode;
				break;
			case "c": {
				const control = word[++index];
				if (control === undefined || control.charCodeAt(0) > 0x7f) return undefined;
				const code = control === "?" ? 0x7f : control.toUpperCase().charCodeAt(0) & 0x1f;
				if (code === 0) return undefined;
				decoded += String.fromCharCode(code);
				break;
			}
			case "x": {
				let digits = "";
				while (digits.length < 2 && /[\da-f]/i.test(word[index + 1] ?? "")) {
					digits += word[++index];
				}
				if (!digits) return undefined;
				const code = Number.parseInt(digits, 16);
				if (code === 0) return undefined;
				decoded += String.fromCharCode(code);
				break;
			}
			case "u":
			case "U": {
				const width = escapeCode === "u" ? 4 : 8;
				const digits = word.slice(index + 1, index + 1 + width);
				if (digits.length !== width || !new RegExp(`^[\\da-f]{${width}}$`, "i").test(digits)) return undefined;
				const code = Number.parseInt(digits, 16);
				if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined;
				decoded += String.fromCodePoint(code);
				index += width;
				break;
			}
			default: {
				if (!/[0-7]/.test(escapeCode)) return undefined;
				let digits = escapeCode;
				while (digits.length < 3 && /[0-7]/.test(word[index + 1] ?? "")) {
					digits += word[++index];
				}
				const code = Number.parseInt(digits, 8);
				if (code === 0 || code > 0xff) return undefined;
				decoded += String.fromCharCode(code);
				break;
			}
		}
	}
	return decoded;
}

function collectFindMutationWrites(
	command: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	for (const match of command.matchAll(BASH_FIND_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		const before = snapshotTargetPathCounts(targets);
		extractFindMutationTargets(match[1] ?? "", targets, depth, perlStartupConfigured);
		recordAddedTargetGlobPaths(targets, before, matchIndex, onTargetPath, mapTargetPath);
	}
}

interface EarlierInterpreterWriteContext {
	earlierWrites?: string[];
	earlierUnresolvedWrite?: boolean;
	earlierHeredocs?: EarlierHeredocWriteFact[];
}

function analyzeEarlierInterpreterWrites(
	command: string,
	position: number,
	matchText: string,
	cwd: string | null | undefined,
	heredocs: readonly ShellHeredocBody[],
	depth: number,
	perlStartupConfigured: boolean,
): EarlierInterpreterWriteContext {
	const prefix = command.slice(0, position);
	if (depth >= 2 || !prefix.trim()) return {};
	const leadingSeparator = /^[;&|\n]/.test(matchText) ? 1 : 0;
	const interpreterLine = (command.slice(0, position + leadingSeparator).match(/\n/g) ?? []).length;
	const earlier = extractBashTargets({ command: prefix }, depth + 1, perlStartupConfigured, cwd);
	const context: EarlierInterpreterWriteContext = {};
	if (earlier.paths.length > 0) context.earlierWrites = [...earlier.paths];
	if (earlier.explicitMutation === true && (earlier.unresolved === true || earlier.unknown === true)) {
		context.earlierUnresolvedWrite = true;
	}
	const lines = command.split("\n");
	for (const doc of heredocs) {
		if (doc.openerLine >= interpreterLine || doc.delimiterLine >= interpreterLine) continue;
		const openerLine = lines[doc.openerLine] ?? "";
		const openerTargets = extractBashTargets({ command: openerLine }, depth + 1, perlStartupConfigured, cwd);
		if (openerTargets.paths.length === 0) continue;
		if (!context.earlierHeredocs) context.earlierHeredocs = [];
		context.earlierHeredocs.push({ paths: [...openerTargets.paths], body: doc.body });
	}
	return context;
}

function localPythonModuleFiles(cwd: string, module: string): string[] {
	const parts = module.split(".");
	if (parts.length === 0 || parts.some(part => !/^[A-Za-z_]\w*$/.test(part))) return [];
	const found: string[] = [];
	const exists = (file: string): boolean => {
		try {
			fsSync.lstatSync(file);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	};
	for (let index = 1; index < parts.length; index++) {
		const parentInit = path.join(cwd, ...parts.slice(0, index), "__init__.py");
		if (exists(parentInit)) found.push(parentInit);
	}
	const base = path.join(cwd, ...parts);
	// Python picks a regular package over a same-named module file, and that file over a namespace package.
	const packageInit = path.join(base, "__init__.py");
	const moduleFile = `${base}.py`;
	if (exists(packageInit)) found.push(packageInit);
	else if (exists(moduleFile)) return [...found, moduleFile];
	const packageMain = path.join(base, "__main__.py");
	if (exists(packageMain)) found.push(packageMain);
	return found;
}

function collectInterpreterOneLinerWrites(
	command: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	cwdAt: (position: number) => string | null | undefined = () => undefined,
	inheritedEnvForShellScript?: (script: string) => Readonly<Record<string, string>> | undefined,
	heredocs: readonly ShellHeredocBody[] = [],
	followShellLoads = false,
	baseEnv: Readonly<Record<string, string>> = {},
	pwdState?: ShellPwdResolution,
): void {
	const api = new RegExp(BASH_INTERPRETER_WRITE_API, "i");
	const names = new RegExp(
		`(?:^|[;&|\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=${BASH_ASSIGNMENT_VALUE_SOURCE}\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:busybox\\s+)?(python(?:\\d+(?:\\.\\d+)*)?|pypy(?:\\d+(?:\\.\\d+)*)?|node(?:js)?(?:\\d+(?:\\.\\d+)*)?|bun|deno|j?ruby(?:\\d+(?:\\.\\d+)*)?|perl(?:\\d+(?:\\.\\d+)*)?|php(?:\\d+(?:\\.\\d+)*)?|lua(?:jit)?(?:\\d+(?:\\.\\d+)*)?|bash|ash|sh|zsh|dash|ksh|fish)(?:\\.exe)?\\b`,
		"gi",
	);
	for (const match of command.matchAll(names)) {
		const start = (match.index ?? 0) + match[0].length;
		const matchCwd = cwdAt(match.index ?? 0);
		let earlierContext: EarlierInterpreterWriteContext | undefined;
		const earlierForMatch = (): EarlierInterpreterWriteContext => {
			if (!earlierContext) {
				earlierContext = analyzeEarlierInterpreterWrites(
					command,
					match.index ?? 0,
					match[0] ?? "",
					matchCwd,
					heredocs,
					depth,
					perlStartupConfigured,
				);
			}
			return earlierContext;
		};
		let pythonPathResolved = false;
		let pythonPathForThisMatch: PythonPathSpec = emptyPythonPathSpec();
		const pythonPathForMatch = (): PythonPathSpec => {
			if (!pythonPathResolved) {
				pythonPathResolved = true;
				pythonPathForThisMatch = resolvePythonPathForInvocation(command, start, baseEnv, pwdState);
			}
			return pythonPathForThisMatch;
		};
		const detailsFor = (
			language: FileBackedInterpreterLanguage,
		): Omit<FileBackedInterpreterFact, "operand" | "language"> => {
			if (language === "py") {
				return {
					...earlierForMatch(),
					pythonPath: pythonPathForMatch(),
					...(pythonNoSite ? { pythonNoSite: true } : {}),
				};
			}
			if (language !== "js") return earlierForMatch();
			if (binary === "bun" || binary === "deno") return { ...earlierForMatch(), jsRuntime: binary };
			return {
				...earlierForMatch(),
				jsRuntime: "node",
				...(preserveSymlinksMain || nodeSymlinkEnvEnabled(command.slice(0, start), baseEnv, "-main")
					? { lexicalScriptDir: true }
					: {}),
				...(preserveSymlinks || nodeSymlinkEnvEnabled(command.slice(0, start), baseEnv, "")
					? { lexicalImportDirs: true }
					: {}),
			};
		};
		const tail = command.slice(start, interpreterStatementEnd(command, start));
		const rawWords = shellWords(tail);
		const words: string[] = [];
		const parts: string[] = [];
		for (let wordIndex = 0; wordIndex < rawWords.length; wordIndex++) {
			const rawWord = rawWords[wordIndex] ?? "";
			if (SHELL_REDIRECTION_TOKEN_RE.test(rawWord)) {
				if (/^\d*[<>]+$/.test(rawWord)) wordIndex++;
				continue;
			}
			words.push(rawWord);
			parts.push(cleanShellWord(rawWord));
		}
		const binary = (match[1] ?? "").toLowerCase();
		if (/^perl/.test(binary)) {
			if (perlStartupConfigured) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
			// shellWords does not decode unquoted escapes in interpreter options.
			for (const escapeMatch of tail.matchAll(/\\/g)) {
				if (!shellSyntaxPosition(tail, escapeMatch.index)) continue;
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
		}
		if (binary === "deno" && cleanShellWord(parts[0] ?? "") === "eval") {
			for (const rawCode of words.slice(1)) {
				if (rawCode.startsWith("-")) continue;
				const script = cleanInterpreterCodeWord(rawCode);
				if (
					script === undefined ||
					(!rawCode.startsWith("$'") && shellWordHasExpansion(rawCode)) ||
					containsOpaqueInterpreterSource(script, binary)
				) {
					targets.explicitMutation = true;
					targets.unknown = true;
					continue;
				}
				scanInterpreterWrites(script, "js", targets, undefined, matchCwd);
				if (interpreterCodeContainsWriteApi(script, "js", api) || javaScriptLoadsWorkerOrUndetermined(script)) {
					targets.explicitMutation = true;
					targets.unknown = true;
				}
			}
			continue;
		}
		const options = interpreterCodeOptions(binary);
		const valueOptions = interpreterValueOptions(binary);
		// An option-shaped word this scanner does not model may consume the next word as its
		// value, including a literal `--` (Bun `--conditions --`), so a later `--` is not
		// proof that option parsing ended.
		let sawUnmodeledOption = false;
		let sawCodeOption = false;
		let moduleMode = false;
		let moduleSpecifier: string | undefined;
		let scriptSeen = false;
		let optionTerminator = false;
		let pythonNoSite = false;
		let preserveSymlinks = false;
		let preserveSymlinksMain = false;
		const positionals: string[] = [];
		for (let index = 0; index < parts.length; index++) {
			const part = parts[index] ?? "";
			const originalWord = words[index] ?? part;
			// The shell concatenates quoted spans, so `--im'port'=x` reaches Node as a preload
			// flag, `-"-"` as the terminator, and `''--title` as that option: compare the
			// dequoted word everywhere the shell's concatenation matters.
			const flagWord = part.replace(/['"]/g, "");
			if (optionTerminator) {
				positionals.push(originalWord);
				scriptSeen = true;
				continue;
			}
			// Module/debugger switches, including bundled -wM, run unscanned code.
			if (/^perl/.test(binary) && /^-[^eEImMd]*[mMd]/.test(part)) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
			// Python site startup (`sitecustomize`/`usercustomize`) is off with
			// `-S`, `-I`, or `-E`; treat these as modeled no-argument flags so a
			// following `-m` is still recognized.
			if (/^(?:python|pypy)/.test(binary) && !scriptSeen && !sawCodeOption && /^-[SEI]+$/.test(flagWord)) {
				pythonNoSite = true;
				continue;
			}
			// Python `-m` runs a module and its remaining arguments are module argv,
			// not a script operand to read as a file.
			if (
				/^(?:python|pypy)/.test(binary) &&
				!sawUnmodeledOption &&
				!scriptSeen &&
				(flagWord === "-m" || flagWord.startsWith("-m"))
			) {
				moduleMode = true;
				if (flagWord === "-m") {
					moduleSpecifier = words[index + 1];
					index++;
				} else {
					moduleSpecifier = flagWord.slice(2);
				}
				continue;
			}
			// Node/Bun preload flags may name an installed package the scanner never sees, so
			// every detached, attached, and equals-form spelling leaves the command undetermined.
			// A literal file is still scanned, and so is the program that follows.
			if ((isNodeInterpreterBinary(binary) || binary === "bun") && !scriptSeen) {
				// `--` ends Node/Bun option parsing and the remaining words are the program's
				// own argv, unless an option this scanner cannot model came first.
				if (flagWord === "--" && !sawUnmodeledOption) {
					optionTerminator = true;
					continue;
				}
				if (flagWord === "--preserve-symlinks" || flagWord === "--preserve-symlinks-main") {
					if (flagWord === "--preserve-symlinks") preserveSymlinks = true;
					else preserveSymlinksMain = true;
					continue;
				}
				if (NODE_PRELOAD_FLAG_RE.test(flagWord)) {
					targets.explicitMutation = true;
					targets.unknown = true;
					const attached = /^(?:--[\w-]+=|-r=?)(.+)$/s.exec(flagWord)?.[1];
					const preload = attached ?? words[++index];
					if (preload && /^\.{0,2}\//.test(cleanShellWord(preload)))
						addFileBackedInterpreter(targets, preload, "js", matchCwd, detailsFor("js"));
					continue;
				}
			}
			if (!scriptSeen && (valueOptions.has(flagWord) || valueOptions.has(part))) {
				if (index + 1 < parts.length) index++;
				continue;
			}
			if (
				!scriptSeen &&
				[...valueOptions].some(candidate => candidate.startsWith("--") && part.startsWith(`${candidate}=`))
			) {
				continue;
			}
			let rawScript: string | undefined;
			const option = scriptSeen
				? undefined
				: options.find(
						candidate =>
							part === candidate || (candidate.length === 2 && part.startsWith(candidate) && part.length > 2),
					);
			if (option && part === option) {
				sawCodeOption = true;
				rawScript = words[++index];
			} else if (option) {
				sawCodeOption = true;
				const rawWord = words[index] ?? "";
				rawScript = rawWord.startsWith("-") ? rawWord.slice(option.length) : part.slice(option.length);
			} else {
				const equalsFormOption = scriptSeen
					? undefined
					: options.find(candidate => candidate.startsWith("--") && part.startsWith(`${candidate}=`));
				if (!equalsFormOption) {
					// Words the shell still expands, substitutes, or globs (`$'...'`, `$(...)`,
					// backticks, `*`, `?`, `[`) stay opaque here: keep scanning past a later `--`
					// instead of assuming the shell produced a plain operand. Check the original shell word
					// `words[index]` for unquoted glob characters, not the dequoted `flagWord`, so that quoted
					// globs like `--require="[a-z]"` are treated as literal strings, not glob patterns.
					const opaqueWord = hasUnquotedGlobCharacters(originalWord) || shellWordHasExpansion(originalWord);
					if (!flagWord.startsWith("-")) {
						positionals.push(originalWord);
						const word = cleanShellWord(originalWord);
						const subcommand =
							(binary === "bun" &&
								(word === "run" || word === "exec" || BUN_NON_SCRIPT_SUBCOMMANDS.has(word))) ||
							(binary === "deno" && (word === "run" || DENO_NON_SCRIPT_SUBCOMMANDS.has(word)));
						if (!sawUnmodeledOption && !opaqueWord && !subcommand) scriptSeen = true;
					}
					if (flagWord.startsWith("-") || opaqueWord) {
						sawUnmodeledOption = true;
					}
					continue;
				}
				sawCodeOption = true;
				rawScript = words[index]?.slice(equalsFormOption.length + 1);
			}
			if (rawScript === undefined) continue;
			const script = cleanInterpreterCodeWord(rawScript);
			if (
				script === undefined ||
				(!rawScript.startsWith("$'") && shellWordHasExpansion(rawScript)) ||
				containsOpaqueInterpreterSource(script, binary)
			) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
			if (/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary)) {
				if (depth >= 2) {
					targets.explicitMutation = true;
					targets.unknown = true;
					return;
				}
				const nested = extractBashTargets(
					{ command: script },
					depth + 1,
					perlStartupConfigured,
					matchCwd,
					inheritedEnvForShellScript?.(script),
					followShellLoads,
				);
				mergeExtractedTargets(targets, nested);
				continue;
			}
			const language = /^(?:python|pypy)/.test(binary)
				? "py"
				: isNodeInterpreterBinary(binary) || binary === "bun" || binary === "deno"
					? "js"
					: /^j?ruby(?:\d+(?:\.\d+)*)?$/.test(binary)
						? "ruby"
						: "perl";
			if (/^(?:python|pypy)/.test(binary)) {
				scanInterpreterWrites(script, "py", targets);
				if (
					interpreterCodeContainsWriteApi(script, "py", new RegExp(BASH_INTERPRETER_WRITE_API_EXCLUDING_OPEN, "i"))
				) {
					targets.explicitMutation = true;
					targets.unknown = true;
				}
				collectPythonSystemWrites(script, targets, depth, perlStartupConfigured);
				continue;
			}
			if (language === "js") {
				scanInterpreterWrites(script, "js", targets, undefined, matchCwd);
			}
			if (
				interpreterCodeContainsWriteApi(script, language, api) ||
				(language === "js" && javaScriptLoadsWorkerOrUndetermined(script))
			) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
		}
		if (moduleMode && !sawCodeOption) {
			const rawModule = moduleSpecifier?.trim();
			if (moduleSpecifier === undefined || rawModule === undefined || rawModule.length === 0) continue;
			if (
				(!moduleSpecifier.startsWith("$'") && shellWordHasExpansion(moduleSpecifier)) ||
				hasUnquotedGlobCharacters(moduleSpecifier)
			) {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(targets, "a python -m module name is not a literal value");
				continue;
			}
			const module = cleanShellWord(moduleSpecifier);
			if (!module) continue;
			if (matchCwd === null || matchCwd === undefined) {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(
					targets,
					`The python -m module \`${module}\` could not be checked against the cwd because the working directory is unknown`,
				);
				continue;
			}
			const pythonPath = pythonPathForMatch();
			const moduleRootEntries: Array<string | null> = [matchCwd, ...pythonPathResolvedEntries(matchCwd, pythonPath)];
			let foundModule = false;
			let unresolvedBeforeModule = false;
			for (const root of moduleRootEntries) {
				if (root === null) {
					unresolvedBeforeModule = true;
					continue;
				}
				const files = localPythonModuleFiles(root, module);
				if (files.length === 0) continue;
				foundModule = true;
				if (unresolvedBeforeModule) {
					targets.explicitMutation = true;
					targets.unknown = true;
					addUndeterminedDetail(
						targets,
						`The python -m module \`${module}\` may be resolved through an unresolved PYTHONPATH; its writes could not be verified statically.`,
					);
				}
				for (const file of files) {
					addFileBackedInterpreter(targets, file, "py", matchCwd, {
						...earlierForMatch(),
						pythonPath,
						pythonModuleMode: true,
						...(pythonNoSite ? { pythonNoSite: true } : {}),
					});
				}
				break;
			}
			if (!foundModule && pythonPath.unresolved) {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(
					targets,
					`The python -m module \`${module}\` may be resolved through an unresolved PYTHONPATH; its writes could not be verified statically.`,
				);
			}
			continue;
		}
		if (sawCodeOption || positionals.length === 0) continue;
		const first = cleanShellWord(positionals[0] ?? "") ?? "";
		if (binary === "bun" || binary === "deno") {
			const nonScriptSubcommands = binary === "bun" ? BUN_NON_SCRIPT_SUBCOMMANDS : DENO_NON_SCRIPT_SUBCOMMANDS;
			const isTestSubcommand = first === "test";
			const isRunSubcommand = first === "run" || first === "exec";
			if (scriptSeen || !sawUnmodeledOption) {
				if (nonScriptSubcommands.has(first) && !isTestSubcommand) continue;
			}
			const operands = isTestSubcommand
				? positionals.slice(1)
				: scriptSeen
					? [positionals[isRunSubcommand ? 1 : 0]].filter((value): value is string => value !== undefined)
					: sawUnmodeledOption
						? positionals
						: [positionals[0]].filter((value): value is string => value !== undefined);
			const testFilterOperands = binary === "bun" && isTestSubcommand;
			for (const rawOperand of operands) {
				const operand = cleanShellWord(rawOperand);
				if (!operand || operand === "run" || operand === "exec" || operand.startsWith("-")) continue;
				if (isRunSubcommand && !/[./]/.test(operand)) continue;
				if (sawUnmodeledOption && !scriptSeen && !isTestSubcommand && nonScriptSubcommands.has(operand)) continue;
				addFileBackedInterpreter(targets, rawOperand, "js", matchCwd, {
					...detailsFor("js"),
					...(testFilterOperands ? { bunTestOperand: true } : {}),
				});
			}
			continue;
		}
		const language: FileBackedInterpreterLanguage = /^(?:python|pypy)/.test(binary)
			? "py"
			: isNodeInterpreterBinary(binary)
				? "js"
				: /^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary)
					? "shell"
					: /^j?ruby(?:\d+(?:\.\d+)*)?$/.test(binary)
						? "ruby"
						: /^perl/.test(binary)
							? "perl"
							: /^php/.test(binary)
								? "php"
								: /^lua/.test(binary)
									? "lua"
									: "unknown";
		if (sawUnmodeledOption && !scriptSeen) {
			// Unknown options may consume the following word as their value. Treat
			// every remaining non-flag word as a candidate script operand; unreadable
			// candidates are ignored when the files are scanned.
			for (const rawOperand of positionals) {
				const operand = cleanShellWord(rawOperand);
				if (operand && !operand.startsWith("-"))
					addFileBackedInterpreter(targets, rawOperand, language, matchCwd, detailsFor(language));
			}
			continue;
		}
		const scriptOperand = positionals[0];
		if (scriptOperand) addFileBackedInterpreter(targets, scriptOperand, language, matchCwd, detailsFor(language));
	}
}

/** Whether Node's symlink option is set through its variable or `NODE_OPTIONS`, in the command or the tool env. */
function nodeSymlinkEnvEnabled(
	commandPrefix: string,
	baseEnv: Readonly<Record<string, string>>,
	option: "" | "-main",
): boolean {
	const lastValue = (name: string): string => {
		const assigned = [...commandPrefix.matchAll(new RegExp(`\\b${name}=("[^"]*"|'[^']*'|[^\\s;&|]*)`, "g"))].at(
			-1,
		)?.[1];
		return assigned === undefined ? (baseEnv[name] ?? "") : assigned.replace(/^["']|["']$/g, "");
	};
	return (
		lastValue(option ? "NODE_PRESERVE_SYMLINKS_MAIN" : "NODE_PRESERVE_SYMLINKS") === "1" ||
		lastValue("NODE_OPTIONS").split(/\s+/).includes(`--preserve-symlinks${option}`)
	);
}

function isNodeInterpreterBinary(binary: string): boolean {
	return /^(?:node|nodejs)(?:\d+(?:\.\d+)*)?$/.test(binary);
}

function interpreterValueOptions(binary: string): Set<string> {
	if (/^(?:python|pypy)/.test(binary)) return new Set(["-W", "-X", "-Q"]);
	if (isNodeInterpreterBinary(binary) || binary === "bun") {
		return new Set([
			"--conditions",
			"--title",
			"--input-type",
			"--max-old-space-size",
			"--test-reporter",
			"--env-file",
			"--cwd",
			"--config",
		]);
	}
	if (/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary)) return new Set(["-o", "+o", "-O", "+O"]);
	return new Set();
}

function interpreterCodeOptions(binary: string): string[] {
	if (/^(?:python|pypy)/.test(binary)) return ["-c"];
	if (isNodeInterpreterBinary(binary) || binary === "bun") return ["-r", "--require", "-e", "--eval", "-p", "--print"];
	if (binary === "deno") return ["eval", "-e", "--eval"];
	if (/^(?:ruby|jruby|perl|lua)/.test(binary)) return ["-e"];
	if (/^php/.test(binary)) return ["-r"];
	if (/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary)) return ["-c"];
	return [];
}

function containsOpaqueInterpreterSource(source: string, binary: string): boolean {
	const text =
		isNodeInterpreterBinary(binary) || binary === "bun" || binary === "deno"
			? maskJavaScriptTypeOnlyModuleDeclarations(source)
			: source;
	return (
		(!/^(?:python|pypy)/.test(binary) && INTERPRETER_DYNAMIC_EXECUTION_RE.test(text)) ||
		INTERPRETER_FILESYSTEM_REQUIRE_RE.test(text) ||
		INTERPRETER_NONLITERAL_REQUIRE_RE.test(text) ||
		(/^php/.test(binary) && /\bassert\b/i.test(text)) ||
		(/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary) && SHELL_DOT_SOURCE_RE.test(text))
	);
}

/** Replace erased type-only declarations with spaces before text-level opaque checks. */
function maskJavaScriptTypeOnlyModuleDeclarations(script: string): string {
	let masked = "";
	let cursor = 0;
	while (cursor < script.length) {
		if (script[cursor] === "`") {
			const template = readJavaScriptTemplate(script, cursor);
			if (template) {
				masked += script.slice(cursor, template.end);
				cursor = template.end;
				continue;
			}
		}
		if (script[cursor] === "/") {
			const end = skipJavaScriptRegex(script, cursor);
			if (end !== undefined && end > cursor) {
				masked += script.slice(cursor, end);
				cursor = end;
				continue;
			}
		}
		const next = skipNoise(script, cursor, "js");
		if (next !== cursor) {
			masked += script.slice(cursor, next);
			cursor = next;
			continue;
		}
		if (/[A-Za-z_$]/.test(script[cursor] ?? "") && !/[\w$]/.test(script[cursor - 1] ?? "")) {
			const end = skipJavaScriptTypeOnlyModuleDeclaration(script, cursor);
			if (end !== undefined) {
				masked += " ".repeat(end - cursor);
				cursor = end;
				continue;
			}
		}
		masked += script[cursor];
		cursor += 1;
	}
	return masked;
}

/**
 * `<bridge>.eval(...)` is the eval kernel's nested-tool bridge, not JavaScript
 * eval: the eval tool refuses recursive eval itself before dispatch. Treating
 * it as dynamic execution blocks the whole outer cell outside a planning phase.
 */
function isEvalBridgeToolCall(script: string, index: number): boolean {
	return /(?:^|[^\w$.])\(?\s*tool\s*\)?\s*\.\s*$/.test(script.slice(0, index));
}

interface InterpreterWriteApiOptions {
	allowLiteralFilesystemModules?: boolean;
}

function interpreterCodeContainsWriteApi(
	script: string,
	language: "py" | "js" | "ruby" | "perl",
	api?: RegExp,
	options?: InterpreterWriteApiOptions,
): boolean {
	const apiAtStart = api ? new RegExp(`^(?:${api.source})`, "i") : undefined;
	// Reflective mutation of a stream object defeats the stdout/stderr write
	// exemption: the method that runs may write to a file. Fail closed instead.
	const streamMutated =
		INTERPRETER_OUTPUT_METHOD_ASSIGNMENT_RE.test(script) || INTERPRETER_OUTPUT_STREAM_MUTATION_RE.test(script);
	let index = 0;
	while (index < script.length) {
		if (language === "js" && script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (
				!template ||
				template.expressions.some(expression => interpreterCodeContainsWriteApi(expression, "js", api, options))
			)
				return true;
			index = template.end;
			continue;
		}
		if (language === "py" || language === "js") {
			const next = skipNoise(script, index, language);
			if (next !== index) {
				const skipped = script.slice(index, next);
				const isInterpolated =
					language === "py" &&
					/(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(script.slice(Math.max(0, index - 3), index)) &&
					skipped.includes("{");
				if (isInterpolated && (api?.test(skipped) || PYTHON_DYNAMIC_EXECUTION_TOKEN_RE.test(skipped))) return true;
				index = next;
				continue;
			}
			if (language === "js" && script[index] === "/") {
				const end = skipJavaScriptRegex(script, index);
				if (end === undefined) return true;
				if (end !== index) {
					index = end;
					continue;
				}
			}
		} else {
			const next = skipOtherInterpreterNoise(script, index);
			if (next !== index) {
				const skipped = script.slice(index, next);
				if (language === "perl" && script[index] === '"' && /(?:^|[^\\])(?:\\\\)*[$@]/.test(skipped)) return true;
				if (language === "ruby" && script[index] !== "'" && skipped.includes("#{") && api?.test(skipped))
					return true;
				index = next;
				continue;
			}
		}
		if (language === "js" && !/[\w$]/.test(script[index - 1] ?? "")) {
			const typeOnlyEnd = skipJavaScriptTypeOnlyModuleDeclaration(script, index);
			if (typeOnlyEnd !== undefined) {
				index = typeOnlyEnd;
				continue;
			}
		}
		if (INTERPRETER_OUTPUT_METHOD_ASSIGNMENT_RE.test(script.slice(index))) return true;
		if (language === "js" && script[index] === "\\") return true;
		if (language === "js" && javaScriptExposesConstructor(script, index)) return true;
		if (
			language === "py" &&
			(PYTHON_DYNAMIC_EXECUTION_IDENTIFIER_RE.test(script.slice(index)) ||
				PYTHON_SYS_MODULES_RE.test(script.slice(index)))
		)
			return true;
		if (
			language === "js" &&
			!/[\w$]/.test(script[index - 1] ?? "") &&
			JAVASCRIPT_DYNAMIC_EXECUTION_IDENTIFIER_RE.test(script.slice(index)) &&
			!isEvalBridgeToolCall(script, index)
		)
			return true;
		if (
			language === "js" &&
			!/[\w$]/.test(script[index - 1] ?? "") &&
			javaScriptLoadsOpaqueModule(script, index, options?.allowLiteralFilesystemModules === true)
		)
			return true;
		if (
			language === "js" &&
			!/[\w$]/.test(script[index - 1] ?? "") &&
			/^(?:process|Bun|globalThis|global|module)(?![\w$])/.test(script.slice(index))
		) {
			const access = script.slice(index).replace(/^(?:process|Bun|globalThis|global|module)\s*/, "");
			if (/^module\b/.test(script.slice(index)) && !/^\.\s*(?:filename|id|loaded)(?![\w$\\])/.test(access))
				return true;
			if (/^\.\s*(?:binding|_linkedBinding|getBuiltinModule)(?![\w$\\])/.test(access)) return true;
			// Only direct writes and scalar terminal properties avoid exposing a
			// mutable stream through aliases, arguments or computed access.
			if (!/^(?:\.\s*[A-Za-z_$][\w$]*(?![\w$\\])|\[\s*["'][^"'\\]+["']\s*\])/.test(access)) return true;
			if (
				/^\[\s*["'](?:process|Bun|globalThis|global|module|require|eval|Function|binding|_linkedBinding|getBuiltinModule)["']\s*\]/.test(
					access,
				)
			)
				return true;
			if (
				/^(?:\.\s*(?:stdout|stderr)\b|\[\s*["'`](?:stdout|stderr)["'`]\s*\])/.test(access) &&
				!/^[.]\s*(?:stdout|stderr)\s*\.\s*(?:write\s*\(|(?:isTTY|columns|rows|fd)(?![\w$\\]))/.test(access)
			)
				return true;
		}
		if (
			language === "perl" &&
			/^(?:use|no)\b/.test(script.slice(index)) &&
			!/[\p{ID_Continue}:'$@%&]$/u.test(script.slice(0, index))
		)
			return true;
		const perlOpen = language === "perl" ? /^(?:CORE::)?open\b/.exec(script.slice(index)) : null;
		if (perlOpen) {
			// Both `open(...)` and the list form `open H, MODE, EXPR` matter; only an
			// explicit read mode is safe, and an unparsed open fails closed.
			if (!isReadOnlyPerlOpen(script, index)) return true;
			index += perlOpen[0].length;
			continue;
		}
		const apiBlockedBySuffix = /[\w$]/.test(script[index] ?? "") && /[\w$]/.test(script[index - 1] ?? "");
		if (apiAtStart?.test(script.slice(index)) && !apiBlockedBySuffix) {
			const outputWrite =
				!streamMutated &&
				/^\.\s*write\s*\(/.test(script.slice(index)) &&
				/\b(?:process|Bun)\s*\.\s*(?:stdout|stderr)\s*$/.test(script.slice(0, index));
			if (!outputWrite) return true;
		}
		index += 1;
	}
	return false;
}

/**
 * Perl `open` accepts two spellings — `open(H, MODE, EXPR)` and the list form
 * `open H, MODE, EXPR` — and only an explicit read mode is safe. Any other shape
 * (write/pipe modes, a variable mode, or an unparsed statement) fails closed.
 */
function isReadOnlyPerlOpen(script: string, index: number): boolean {
	const prefix = script.slice(0, index);
	// Custom functions and methods can ignore a read-looking mode operand.
	if (/[\p{ID_Continue}:'$@%&]$/u.test(prefix) || /(?:->|::|&)\s*(?:#[^\n]*\n\s*)*$/.test(prefix)) return false;
	const rest = script.slice(index);
	const open = /^(?:CORE::)?open\b/.exec(rest);
	if (!open) return false;
	const parenthesized = /^(?:CORE::)?open\s*\(/.exec(rest);
	const body = parenthesized ? rest.slice(parenthesized[0].length) : rest.slice(open[0].length);
	const delimiters: string[] = [];
	let stringChar = "";
	let modeStart = -1;
	let modeEnd = -1;
	let end = body.length;
	let closed = !parenthesized;

	for (let i = 0; i < body.length; i++) {
		const ch = body[i];

		if (stringChar) {
			if (ch === "\\" && i + 1 < body.length) {
				i++;
				continue;
			}
			if (ch === stringChar) stringChar = "";
			continue;
		}

		if (ch === "'" || ch === '"') {
			stringChar = ch;
			continue;
		}

		if (ch === "#" || ch === "`") return false;
		if (ch === "(" || ch === "[" || ch === "{") delimiters.push(ch);
		else if (ch === ")" || ch === "]" || ch === "}") {
			if (delimiters.length === 0) {
				if (ch !== ")" && (parenthesized || ch !== "}")) return false;
				end = i;
				closed = ch === ")" || !parenthesized;
				break;
			}
			if (delimiters.pop() !== ({ ")": "(", "]": "[", "}": "{" } as const)[ch]) return false;
		} else if (ch === ";" && delimiters.length === 0) {
			end = i;
			break;
		} else if (ch === "," && delimiters.length === 0) {
			if (modeStart < 0) modeStart = i + 1;
			else if (modeEnd < 0) modeEnd = i;
			else return false;
		}
	}

	if (!closed || delimiters.length !== 0 || stringChar || modeStart < 0) return false;
	if (
		!/^(?:(?:my|our|local)\s+)?[$*]?(?:::)?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(body.slice(0, modeStart - 1).trim())
	)
		return false;
	if (modeEnd >= 0 && !body.slice(modeEnd + 1, end).trim()) return false;
	const modeArg = body.slice(modeStart, modeEnd < 0 ? end : modeEnd).trim();
	const quotedMode = /^(?:'((?:[^'\\]|\\\\)*)'|"((?:[^"\\$@]|\\\\)*)")$/.exec(modeArg);
	if (!quotedMode) return false;
	const mode = (quotedMode[1] ?? quotedMode[2]).trim();
	return mode.startsWith("<") && !mode.startsWith("<+") && !mode.includes("|");
}

function skipJavaScriptTrivia(script: string, index: number): number {
	while (index < script.length) {
		if (/\s/.test(script[index])) index += 1;
		else if (script.startsWith("//", index) || script.startsWith("/*", index)) index = skipNoise(script, index, "js");
		else break;
	}
	return index;
}

function readJavaScriptStringLiteralToken(
	script: string,
	index: number,
): { raw: string; value: string; end: number } | undefined {
	const quote = script[index];
	if (quote !== '"' && quote !== "'") return undefined;
	const end = skipNoise(script, index, "js");
	if (end <= index + 1 || script[end - 1] !== quote) return undefined;
	const raw = script.slice(index, end);
	const value = simpleLiteral(raw);
	if (value === null) return undefined;
	return { raw, value, end };
}

function skipJavaScriptBalancedBraces(script: string, index: number): number | undefined {
	if (script[index] !== "{") return undefined;
	let cursor = index + 1;
	let depth = 1;
	while (cursor < script.length) {
		const character = script[cursor];
		if (character === "'") {
			cursor = skipNoise(script, cursor, "js");
			continue;
		}
		if (character === "`") {
			const template = readJavaScriptTemplate(script, cursor);
			if (!template) return undefined;
			cursor = template.end;
			continue;
		}
		const noise = skipNoise(script, cursor, "js");
		if (noise !== cursor) {
			cursor = noise;
			continue;
		}
		if (character === "{") depth += 1;
		else if (character === "}") {
			depth -= 1;
			if (depth === 0) return cursor;
		}
		cursor += 1;
	}
	return undefined;
}

interface JavaScriptImportBindings {
	named: Array<{ imported: string; local: string }>;
	namespaces: string[];
	defaults: string[];
}

function parseJavaScriptImportBindings(clauseText: string): JavaScriptImportBindings {
	let cleaned = "";
	let cursor = 0;
	while (cursor < clauseText.length) {
		const next = skipNoise(clauseText, cursor, "js");
		if (next !== cursor) {
			const isComment = clauseText.startsWith("//", cursor) || clauseText.startsWith("/*", cursor);
			cleaned += isComment ? " " : "";
			cursor = next;
			continue;
		}
		cleaned += clauseText[cursor];
		cursor += 1;
	}
	const bindings: JavaScriptImportBindings = { named: [], namespaces: [], defaults: [] };
	const braceStart = cleaned.indexOf("{");
	let braceEnd = -1;
	if (braceStart >= 0) {
		braceEnd = cleaned.indexOf("}", braceStart);
		if (braceEnd < 0) return bindings;
		const entries = cleaned.slice(braceStart + 1, braceEnd);
		for (const rawEntry of entries.split(",")) {
			const entry = rawEntry.trim().replace(/^type\s+/, "");
			if (!entry) continue;
			const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(entry);
			if (!match?.[1]) continue;
			bindings.named.push({ imported: match[1], local: match[2] ?? match[1] });
		}
	}
	let outside = braceStart >= 0 ? cleaned.slice(0, braceStart) + cleaned.slice(braceEnd + 1) : cleaned;
	for (const match of outside.matchAll(/\*\s+as\s+([A-Za-z_$][\w$]*)/g)) {
		if (match[1]) bindings.namespaces.push(match[1]);
	}
	outside = outside.replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, " ").replace(/\btype\b/g, " ");
	for (const token of outside.split(/[\s,]+/)) {
		if (/^[A-Za-z_$][\w$]*$/.test(token)) bindings.defaults.push(token);
	}
	return bindings;
}

interface JavaScriptImportClause {
	source: string;
	bindings: JavaScriptImportBindings;
	end: number;
}

function readJavaScriptImportClause(script: string, cursor: number): JavaScriptImportClause | undefined {
	let p = cursor;
	while (p < script.length) {
		p = skipJavaScriptTrivia(script, p);
		const ch = script[p];
		if (ch === undefined || ch === ";") return undefined;
		if (ch === "{") {
			const close = skipJavaScriptBalancedBraces(script, p);
			if (close === undefined) return undefined;
			p = close + 1;
			continue;
		}
		if (ch === "*" || ch === ",") {
			p += 1;
			continue;
		}
		if (ch === "'" || ch === '"') return undefined;
		if (ch === "`") {
			const template = readJavaScriptTemplate(script, p);
			if (!template) return undefined;
			p = template.end;
			continue;
		}
		if (!/[A-Za-z_$]/.test(ch)) return undefined;
		const word = /^[A-Za-z_$][\w$]*/.exec(script.slice(p))?.[0];
		if (!word) return undefined;
		if (word === "from") {
			const literal = readJavaScriptStringLiteralToken(script, skipJavaScriptTrivia(script, p + word.length));
			if (!literal) return undefined;
			return {
				source: literal.value,
				bindings: parseJavaScriptImportBindings(script.slice(cursor, p)),
				end: literal.end,
			};
		}
		p += word.length;
	}
	return undefined;
}

type JavaScriptModuleDeclarationKind = "import" | "export";

/**
 * Whether a module declaration whose keyword ends before `cursor` is a
 * TypeScript `type`-only import or re-export that Bun and Node erase before
 * execution. `import type from "x"` and `import type, { v } from "x"` bind a
 * runtime default named `type`, so they stay runtime declarations.
 */
function isJavaScriptTypeOnlyModuleDeclaration(
	script: string,
	cursor: number,
	kind: JavaScriptModuleDeclarationKind,
): boolean {
	const typeKeyword = /^type(?![\w$])/.exec(script.slice(cursor));
	if (!typeKeyword) return false;
	const afterType = skipJavaScriptTrivia(script, cursor + typeKeyword[0].length);
	const next = script[afterType];
	if (next === "{" || next === "*") return true;
	if (kind !== "import" || next === undefined || next === ",") return false;
	if (/^from(?![\w$])/.test(script.slice(afterType))) return false;
	return /[A-Za-z_$]/.test(next);
}

/** End offset of a type-only import/export declaration at `keywordStart`, if it is one. */
function skipJavaScriptTypeOnlyModuleDeclaration(script: string, keywordStart: number): number | undefined {
	const loader = /^(import|export)(?![\w$])/.exec(script.slice(keywordStart));
	if (!loader?.[1]) return undefined;
	const kind: JavaScriptModuleDeclarationKind = loader[1] === "import" ? "import" : "export";
	const cursor = skipJavaScriptTrivia(script, keywordStart + loader[0].length);
	if (!isJavaScriptTypeOnlyModuleDeclaration(script, cursor, kind)) return undefined;
	return readJavaScriptImportClause(script, cursor)?.end;
}

function javaScriptExposesConstructor(script: string, index: number): boolean {
	if (script[index] === ".") {
		const member = skipJavaScriptTrivia(script, index + 1);
		return /^constructor(?![\w$])/.test(script.slice(member));
	}
	if (script[index] !== "[") return false;
	const member = skipJavaScriptTrivia(script, index + 1);
	const quote = script[member];
	if (quote !== '"' && quote !== "'" && quote !== "`") return false;
	const end = quote === "`" ? readJavaScriptTemplate(script, member)?.end : skipNoise(script, member, "js");
	if (end === undefined) return true;
	const key = script.slice(member + 1, end - 1);
	if (
		key !== "constructor" &&
		!key.includes("\\") &&
		!(quote === "`" && key.includes("${")) &&
		script[skipJavaScriptTrivia(script, end)] === "]"
	)
		return false;
	let prefix = "";
	for (let cursor = 0; cursor < index; cursor++) {
		const next = skipNoise(script, cursor, "js");
		if (next !== cursor) {
			prefix += script[cursor] === "/" ? " " : '""';
			cursor = next - 1;
		} else if (script[cursor] === "/" || script[cursor] === "`") {
			const end =
				script[cursor] === "/" ? skipJavaScriptRegex(script, cursor) : readJavaScriptTemplate(script, cursor)?.end;
			if (end === undefined || end > index) return true;
			prefix += end === cursor ? "/" : '""';
			cursor = end === cursor ? cursor : end - 1;
		} else prefix += script[cursor];
	}
	prefix = prefix.trimEnd();
	return /(?:[\w$)\]}"'`]|\?\.)$/.test(prefix) && !/\b(?:return|yield|throw)$/.test(prefix);
}

function javaScriptLoadsOpaqueModule(script: string, index: number, allowLiteralFilesystemModules = false): boolean {
	const loader = /^(require|import|from)(?![\w$])/.exec(script.slice(index));
	if (!loader) return false;
	let cursor = skipJavaScriptTrivia(script, index + loader[0].length);
	const parenthesized = script[cursor] === "(";
	if (loader[1] === "from" && parenthesized) return false;
	if (parenthesized) cursor = skipJavaScriptTrivia(script, cursor + 1);
	if (script[cursor] !== '"' && script[cursor] !== "'") return loader[1] === "require" || parenthesized;
	const end = skipNoise(script, cursor, "js");
	const module = simpleLiteral(script.slice(cursor, end));
	if (module === null || (parenthesized && script[skipJavaScriptTrivia(script, end)] !== ")")) return true;
	if (/^(?:node:)?(?:process|module)$/i.test(module)) return true;
	if (/^(?:node:)?vm$/i.test(module) || /^data:/i.test(module)) return true;
	if (allowLiteralFilesystemModules && /^(?:node:)?fs(?:\/promises)?$/.test(module)) return false;
	return INTERPRETER_FILESYSTEM_REQUIRE_RE.test(`require(${JSON.stringify(module)})`);
}

/** Ambiguous slash contexts fail closed rather than misreading regexp braces as template boundaries. */
function skipJavaScriptRegex(script: string, index: number): number | undefined {
	const prefix = script.slice(0, index).trimEnd();
	const previous = prefix.at(-1);
	const keyword =
		/(?:^|([^\w$]))(?:return|throw|case|yield|await|void|typeof|delete|in|of|instanceof|else|do|break|continue)$/.exec(
			prefix,
		);
	let beforeKeyword = "";
	if (keyword) {
		const end = keyword.index + (keyword[1]?.length ?? 0);
		for (let cursor = 0; cursor < end; cursor++) {
			const next = skipNoise(prefix, cursor, "js");
			if (next !== cursor) {
				if (prefix[cursor] !== "/") beforeKeyword = '"';
				cursor = next - 1;
			} else {
				if (prefix[cursor] === "/" || prefix[cursor] === "`") return undefined;
				if (!/\s/.test(prefix[cursor])) beforeKeyword = prefix[cursor];
			}
		}
	}
	let startsExpression =
		previous === undefined || /[([{=,:;!?&|*%~^<>]/.test(previous) || (keyword !== null && beforeKeyword !== ".");
	if (!startsExpression) {
		if (previous === ")") {
			const parentheses: number[] = [];
			let opening = -1;
			for (let cursor = 0; cursor < prefix.length; cursor++) {
				const next = skipNoise(prefix, cursor, "js");
				if (next !== cursor) {
					cursor = next - 1;
					continue;
				}
				if (prefix[cursor] === "`" || prefix[cursor] === "/") return undefined;
				if (prefix[cursor] === "(") parentheses.push(cursor);
				else if (prefix[cursor] === ")") opening = parentheses.pop() ?? -1;
			}
			const beforeOpening = prefix.slice(0, opening).trimEnd();
			if (opening < 0 || beforeOpening.endsWith("*/")) return undefined;
			startsExpression = /(?:^|[;{}])\s*(?:else\s+)?(?:if|while|for|with|switch|catch)$/.test(beforeOpening);
			if (!startsExpression && /\b(?:if|while|for|with|switch|catch)$/.test(beforeOpening)) return undefined;
		}
		if (!startsExpression) return /[\w$\])'"\x60]/.test(previous ?? "") ? index : undefined;
	}
	let characterClass = false;
	for (let cursor = index + 1; cursor < script.length; cursor++) {
		const character = script[cursor];
		if (/[\n\r\u2028\u2029]/.test(character)) return undefined;
		if (character === "\\") cursor += 1;
		else if (character === "[") characterClass = true;
		else if (character === "]") characterClass = false;
		else if (character === "/" && !characterClass) {
			cursor += 1;
			while (/[a-z]/i.test(script[cursor] ?? "")) cursor += 1;
			return cursor;
		}
	}
	return undefined;
}

function readJavaScriptTemplate(
	script: string,
	index: number,
	depth = 0,
): { end: number; expressions: string[]; literals: string[] } | undefined {
	if (depth >= 8) return undefined;
	const expressions: string[] = [];
	const literals: string[] = [];
	let literalStart = index + 1;
	let cursor = index + 1;
	while (cursor < script.length) {
		if (script[cursor] === "\\") {
			cursor += 2;
			continue;
		}
		if (script[cursor] === "`") {
			literals.push(script.slice(literalStart, cursor));
			return { end: cursor + 1, expressions, literals };
		}
		if (script.startsWith("${", cursor)) {
			literals.push(script.slice(literalStart, cursor));
			const start = cursor + 2;
			cursor = start;
			let braces = 1;
			while (cursor < script.length && braces > 0) {
				if (script[cursor] === "`") {
					const nested = readJavaScriptTemplate(script, cursor, depth + 1);
					if (!nested) return undefined;
					cursor = nested.end;
					continue;
				}
				const next = skipNoise(script, cursor, "js");
				if (next !== cursor) {
					cursor = next;
					continue;
				}
				if (script[cursor] === "/") {
					const end = skipJavaScriptRegex(script, cursor);
					if (end === undefined) return undefined;
					if (end !== cursor) {
						cursor = end;
						continue;
					}
				}
				if (script[cursor] === "{") braces += 1;
				else if (script[cursor] === "}") braces -= 1;
				cursor += 1;
			}
			if (braces !== 0) return undefined;
			expressions.push(script.slice(start, cursor - 1));
			literalStart = cursor;
			continue;
		}
		cursor += 1;
	}
	return undefined;
}

function skipOtherInterpreterNoise(script: string, index: number): number {
	const character = script[index] ?? "";
	if (character === "#") {
		const end = script.indexOf("\n", index);
		return end < 0 ? script.length : end;
	}
	if (character !== "'" && character !== '"' && character !== "`") return index;
	let cursor = index + 1;
	while (cursor < script.length) {
		if (script[cursor] === "\\") {
			cursor += 2;
			continue;
		}
		if (script[cursor] === character) return cursor + 1;
		cursor += 1;
	}
	return script.length;
}

function collectSedScriptWrites(
	command: string,
	targets: ExtractedTargets,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	for (const match of command.matchAll(BASH_SED_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		const before = snapshotTargetPathCounts(targets);
		const words = shellWords(match[1] ?? "").map(cleanShellWord);
		const parsed = sedScriptOperands(words);
		if (parsed.unknown) {
			targets.explicitMutation = true;
			targets.unknown = true;
		}
		for (const script of parsed.scripts) {
			const writePath = sedScriptWritePath(script);
			if (writePath === undefined) continue;
			targets.explicitMutation = true;
			if (writePath && !isDeviceSinkPath(writePath)) addPath(targets, writePath);
			else if (!writePath) targets.unknown = true;
		}
		recordAddedTargetGlobPaths(targets, before, matchIndex, onTargetPath, mapTargetPath);
	}
}

function sedScriptOperands(words: string[]): { scripts: string[]; unknown: boolean } {
	const scripts: string[] = [];
	let hasBareScript = false;
	let unknown = false;
	for (let index = 0; index < words.length; index++) {
		const word = words[index] ?? "";
		if (!word) continue;
		if (word === "--") {
			if (!hasBareScript && scripts.length === 0 && words[index + 1]) scripts.push(words[index + 1] ?? "");
			break;
		}
		if (word === "-e" || word === "--expression") {
			const script = words[index + 1];
			if (script) scripts.push(script);
			index += 1;
			continue;
		}
		if (word.startsWith("--expression=")) {
			scripts.push(word.slice("--expression=".length));
			continue;
		}
		if (word.startsWith("-e") && word.length > 2) {
			scripts.push(word.slice(2));
			continue;
		}
		if (word === "-f" || word === "--file") {
			// The script contents are not present in the command, so their write behavior is opaque.
			unknown = true;
			index += 1;
			continue;
		}
		if (word.startsWith("--file=") || (word.startsWith("-f") && word.length > 2)) {
			unknown = true;
			continue;
		}
		if (word === "-l" || word === "--line-length") {
			index += 1;
			continue;
		}
		if (word.startsWith("-")) continue;
		if (!hasBareScript && scripts.length === 0) {
			scripts.push(word);
			hasBareScript = true;
		}
	}
	return { scripts, unknown };
}

function shellSyntaxPosition(command: string, targetIndex: number, allowComment = false): boolean {
	let quote: "'" | '"' | null = null;
	let inComment = false;
	let previous = "";
	for (let index = 0; index < targetIndex; index++) {
		const character = command[index] ?? "";
		if (inComment) {
			if (character === "\n") {
				inComment = false;
				previous = character;
			}
			continue;
		}
		if (quote === "'") {
			if (character === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (character === "\\") {
				index++;
				continue;
			}
			if (character === '"') quote = null;
			continue;
		}
		if (character === "\\") {
			index++;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (character === "#" && (previous === "" || /\s/.test(previous) || ";|&()".includes(previous))) {
			inComment = true;
			continue;
		}
		previous = character;
	}
	if (command[targetIndex] === "\n" && inComment) return quote === null;
	return quote === null && (allowComment || !inComment);
}

function awkRegexCanStart(tokens: AwkToken[]): boolean {
	const previous = tokens.at(-1);
	if (!previous) return true;
	if (previous.kind === "separator") return true;
	return (
		(previous.kind === "symbol" &&
			["{", "(", "[", ",", "?", ":", "=", "==", "!=", "!", "&&", "||", "~", "!~"].includes(previous.value)) ||
		(previous.kind === "word" && ["print", "printf", "return"].includes(previous.value))
	);
}

function awkRegexEnd(program: string, start: number): number | undefined {
	let inCharacterClass = false;
	for (let index = start + 1; index < program.length; index++) {
		const character = program[index] ?? "";
		if (character === "\\") {
			index++;
			continue;
		}
		if (character === "[" && !inCharacterClass) inCharacterClass = true;
		else if (character === "]" && inCharacterClass) inCharacterClass = false;
		else if (character === "/" && !inCharacterClass) return index + 1;
		else if (character === "\n") return undefined;
	}
	return undefined;
}

interface AwkToken {
	kind: "word" | "string" | "symbol" | "separator";
	value: string;
	unsafeEscapes?: boolean;
}

function tokenizeAwkProgram(program: string): { tokens: AwkToken[]; balanced: boolean } {
	const tokens: AwkToken[] = [];
	let balanced = true;
	for (let index = 0; index < program.length; ) {
		const character = program[index] ?? "";
		if (character === "\n") {
			tokens.push({ kind: "separator", value: character });
			index++;
			continue;
		}
		if (/\s/.test(character)) {
			index++;
			continue;
		}
		if (character === "#") {
			while (index < program.length && program[index] !== "\n") index++;
			continue;
		}
		if (character === '"') {
			let value = "";
			let unsafeEscapes = false;
			let closed = false;
			index++;
			while (index < program.length) {
				const next = program[index] ?? "";
				if (next === "\\") {
					const escapedChar = program[index + 1] ?? "";
					if (escapedChar === "\\" || escapedChar === '"') {
						value += escapedChar;
						index += 2;
						continue;
					}
					switch (escapedChar) {
						case "a":
							value += "\u0007";
							index += 2;
							continue;
						case "b":
							value += "\b";
							index += 2;
							continue;
						case "f":
							value += "\f";
							index += 2;
							continue;
						case "n":
							value += "\n";
							index += 2;
							continue;
						case "r":
							value += "\r";
							index += 2;
							continue;
						case "t":
							value += "\t";
							index += 2;
							continue;
						case "v":
							value += "\u000b";
							index += 2;
							continue;
					}
					if (/[0-7]/.test(escapedChar)) {
						let end = index + 1;
						while (end < program.length && end < index + 4 && /[0-7]/.test(program[end] ?? "")) end++;
						value += String.fromCharCode(Number.parseInt(program.slice(index + 1, end), 8));
						index = end;
						continue;
					}
					if (escapedChar === "x") {
						let end = index + 2;
						while (end < program.length && /[\da-f]/i.test(program[end] ?? "")) end++;
						const hex = program.slice(index + 2, end);
						const codePoint = hex ? Number.parseInt(hex, 16) : Number.NaN;
						if (hex && codePoint <= 0xffff) value += String.fromCharCode(codePoint);
						else unsafeEscapes = true;
						index = end;
						continue;
					}
					unsafeEscapes = true;
					if (escapedChar) value += escapedChar;
					index += escapedChar ? 2 : 1;
					continue;
				}
				if (next === '"') {
					closed = true;
					index++;
					break;
				}
				value += next;
				index++;
			}
			if (!closed) balanced = false;
			tokens.push({ kind: "string", value, unsafeEscapes });
			continue;
		}
		if (character === "/" && awkRegexCanStart(tokens)) {
			const end = awkRegexEnd(program, index);
			if (end === undefined) balanced = false;
			else {
				tokens.push({ kind: "symbol", value: "regex" });
				index = end;
				continue;
			}
		}
		if (/[A-Za-z_]/.test(character)) {
			const start = index++;
			while (/[A-Za-z0-9_]/.test(program[index] ?? "")) index++;
			tokens.push({ kind: "word", value: program.slice(start, index) });
			continue;
		}
		if (character === ";") {
			tokens.push({ kind: "separator", value: character });
			index++;
			continue;
		}
		const pair = program.slice(index, index + 2);
		const operator = [">>", ">=", "==", "!=", "<=", "&&", "||", "!~", "++", "--"].includes(pair) ? pair : character;
		tokens.push({ kind: "symbol", value: operator });
		index += operator.length;
	}
	return { tokens, balanced };
}

interface AwkProgramSource {
	source: string;
	expanded: boolean;
}

function shellWordHasExpansion(word: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < word.length; index++) {
		const character = word[index] ?? "";
		if (quote === "'") {
			if (character === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (character === "\\") {
				index++;
				continue;
			}
			if (character === '"') quote = null;
			else if (character === "$" || character === "`") return true;
			continue;
		}
		if (character === "\\") {
			index++;
			continue;
		}
		if (character === "'" || character === '"') quote = character;
		else if (character === "$" || character === "`") return true;
	}
	return quote !== null;
}

/**
 * True when the word contains unquoted glob characters (`*`, `?`, `[`) that the shell
 * would expand before the word reaches the binary. Quoted glob characters are literal
 * and do not cause shell expansion.
 */
function hasUnquotedGlobCharacters(word: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < word.length; index++) {
		const character = word[index] ?? "";
		if (quote === "'") {
			// Single-quoted strings: no escaping, everything is literal
			if (character === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			// Double-quoted strings: backslash escaping applies
			if (character === "\\") {
				index++; // Skip the escaped character
				continue;
			}
			if (character === '"') {
				quote = null;
			}
			// Inside double quotes, glob chars are literal
			continue;
		}
		// Outside quotes
		if (character === "\\") {
			index++; // Skip the escaped character
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
		} else if (character === "*" || character === "?" || character === "[") {
			// Unquoted glob character
			return true;
		}
	}
	return false;
}

function awkPrograms(words: string[]): { programs: AwkProgramSource[]; unknown: boolean } {
	const programs: AwkProgramSource[] = [];
	const noOperandOptions = new Set([
		"-b",
		"-c",
		"-C",
		"-g",
		"-h",
		"-M",
		"-n",
		"-N",
		"-O",
		"-P",
		"-r",
		"-s",
		"-S",
		"-t",
		"-V",
		"--characters-as-bytes",
		"--csv",
		"--help",
		"--lint",
		"--lint-no-ext",
		"--lint-old",
		"--posix",
		"--sandbox",
		"--traditional",
		"--version",
	]);
	let unknown = false;
	let hasFileProgram = false;
	let hasSourceOption = false;
	const programSource = (raw: string): AwkProgramSource => ({
		source: cleanShellWord(raw),
		expanded: shellWordHasExpansion(raw),
	});
	const operand = (index: number): string | undefined => {
		const next = words[index + 1];
		if (!next) {
			unknown = true;
			return undefined;
		}
		return next;
	};
	for (let index = 0; index < words.length; index++) {
		const word = words[index];
		if (!word) continue;
		if (/^(?:\d+)?(?:>>?|<<<?|&>)/.test(word)) {
			if (/^(?:\d+)?(?:>>?|<<<?)$/.test(word)) index++;
			continue;
		}
		const part = cleanShellWord(word);
		if (part === "--") {
			if (hasFileProgram || hasSourceOption) break;
			const program = words[index + 1];
			if (!program) unknown = true;
			else programs.push(programSource(program));
			break;
		}
		if (part === "-e" || part === "--source") {
			const program = operand(index);
			if (program) programs.push(programSource(program));
			hasSourceOption = true;
			index++;
			continue;
		}
		if (part.startsWith("--source=")) {
			programs.push(programSource(part.slice("--source=".length)));
			hasSourceOption = true;
			continue;
		}
		if (part === "-v" || part === "--assign" || part === "-F" || part === "--field-separator") {
			if (!operand(index)) continue;
			index++;
			continue;
		}
		if (part === "-W") {
			const extension = operand(index);
			if (extension !== "version" && extension !== "lint" && extension !== "posix") {
				unknown = true;
				break;
			}
			index++;
			continue;
		}
		if (part.startsWith("-W")) {
			const extension = part.slice(2);
			if (extension !== "version" && extension !== "lint" && extension !== "posix") {
				unknown = true;
				break;
			}
			continue;
		}
		if (part.startsWith("--assign=") || part.startsWith("--field-separator=")) continue;
		if (part === "-f" || part === "--file" || part === "-E") {
			if (!operand(index)) continue;
			hasFileProgram = true;
			index++;
			continue;
		}
		if (part.startsWith("--file=") || (part.startsWith("-f") && part.length > 2)) {
			hasFileProgram = true;
			continue;
		}
		if (part.startsWith("-e") && part.length > 2) {
			programs.push(programSource(part.slice(2)));
			hasSourceOption = true;
			continue;
		}
		if (part.startsWith("-v") && part.length > 2) continue;
		if (part.startsWith("-F") && part.length > 2) continue;
		if (part.startsWith("-") && noOperandOptions.has(part)) continue;
		if (part.startsWith("-") && /^-[bcCghMnNPrStV]+$/.test(part)) continue;
		if (part.startsWith("-")) {
			unknown = true;
			break;
		}
		if (hasFileProgram || hasSourceOption) break;
		programs.push(programSource(word));
		break;
	}
	if (hasFileProgram) unknown = true;
	return { programs, unknown };
}

function analyzeAwkProgram(program: string): { paths: string[]; unknown: boolean } {
	const { tokens, balanced } = tokenizeAwkProgram(program);
	const paths: string[] = [];
	let unknown =
		!balanced ||
		tokens.some(
			(token, index) => token.kind === "word" && token.value === "system" && tokens[index + 1]?.value === "(",
		);
	let braceDepth = 0;
	let parenDepth = 0;
	let bracketDepth = 0;
	let statementStart = true;
	let pendingControlParen = false;
	const controlParens: boolean[] = [];
	let printStatement: { braceDepth: number; parenDepth: number; bracketDepth: number } | undefined;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token) continue;
		if (token.kind === "separator") {
			if (parenDepth === 0 && bracketDepth === 0) {
				printStatement = undefined;
				statementStart = true;
				pendingControlParen = false;
			}
			continue;
		}
		if (token.kind === "string" || token.kind === "word") {
			if (token.kind === "word" && statementStart && (token.value === "print" || token.value === "printf")) {
				printStatement = { braceDepth, parenDepth, bracketDepth };
				statementStart = false;
				pendingControlParen = false;
				continue;
			}
			if (token.kind === "word" && statementStart && ["for", "if", "while"].includes(token.value)) {
				pendingControlParen = true;
				statementStart = false;
				continue;
			}
			if (token.kind === "word" && statementStart && ["do", "else"].includes(token.value)) {
				statementStart = true;
				pendingControlParen = false;
				continue;
			}
			statementStart = false;
			pendingControlParen = false;
			continue;
		}
		if (token.value === "{") {
			braceDepth++;
			printStatement = undefined;
			statementStart = true;
			pendingControlParen = false;
			continue;
		}
		if (token.value === "}") {
			braceDepth--;
			if (braceDepth < 0) unknown = true;
			printStatement = undefined;
			statementStart = true;
			pendingControlParen = false;
			continue;
		}
		if (token.value === "(") {
			controlParens.push(pendingControlParen);
			pendingControlParen = false;
			parenDepth++;
			statementStart = false;
			continue;
		}
		if (token.value === ")") {
			parenDepth--;
			if (parenDepth < 0) unknown = true;
			statementStart = controlParens.pop() ?? false;
			continue;
		}
		if (token.value === "[") {
			bracketDepth++;
			statementStart = false;
			continue;
		}
		if (token.value === "]") {
			bracketDepth--;
			if (bracketDepth < 0) unknown = true;
			statementStart = false;
			continue;
		}
		if (token.value === ">" || token.value === ">>") {
			if (
				printStatement &&
				braceDepth === printStatement.braceDepth &&
				parenDepth === printStatement.parenDepth &&
				bracketDepth === printStatement.bracketDepth
			) {
				const destination = tokens[index + 1];
				const trailing = tokens[index + 2];
				if (
					destination?.kind !== "string" ||
					destination.unsafeEscapes ||
					(destination.value !== "" && trailing && trailing.kind !== "separator" && trailing.value !== "}")
				) {
					unknown = true;
				} else if (destination.value) {
					paths.push(destination.value);
				} else {
					unknown = true;
				}
			}
			statementStart = false;
			continue;
		}
		if (token.value === "|") {
			// AWK pipe I/O executes a command; print, printf, and getline effects are opaque.
			unknown = true;
			statementStart = false;
			continue;
		}
		if (token.value === ";" && parenDepth === 0 && bracketDepth === 0) {
			printStatement = undefined;
			statementStart = true;
			pendingControlParen = false;
			continue;
		}
		statementStart = false;
		pendingControlParen = false;
	}
	if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0 || controlParens.length > 0) unknown = true;
	return { paths, unknown };
}

function collectAwkProgramWrites(
	command: string,
	targets: ExtractedTargets,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	for (const match of command.matchAll(BASH_AWK_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		const before = snapshotTargetPathCounts(targets);
		const matchEnd = matchIndex + match[0].length;
		const { programs, unknown } = awkPrograms(shellWords(match[1] ?? ""));
		if (!shellSyntaxPosition(command, matchEnd, true) || unknown) {
			targets.explicitMutation = true;
			targets.unknown = true;
		}
		for (const program of programs) {
			if (program.expanded) {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			const analyzed = analyzeAwkProgram(program.source);
			if (analyzed.unknown) {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			for (const destination of analyzed.paths) {
				targets.explicitMutation = true;
				if (!isDeviceSinkPath(destination)) addPath(targets, destination);
			}
		}
		recordAddedTargetGlobPaths(targets, before, matchIndex, onTargetPath, mapTargetPath);
	}
}

function hasPerlStartupAssignment(dequotedView: string): boolean {
	return commandListSegments(dequotedView.replace(/([<>])&(?=\s*(?:\d|-))/g, "$1")).some(segment => {
		const command = commandPositionWords(segment)[0];
		if (command && ["export", "declare", "typeset", "local", "readonly"].includes(command))
			return /(?:^|\s)PERL5(?:OPT|DB)[=_]/.test(segment);
		let operand = false;
		let wrapper = false;
		let env = false;
		for (const word of segment.trim().split(/\s+/)) {
			if (operand) {
				operand = false;
				continue;
			}
			if (SHELL_REDIRECTION_TOKEN_RE.test(word)) {
				operand = /^\d*[<>]+$/.test(word);
				continue;
			}
			if (SHELL_RESERVED_PREFIX_WORDS.has(word)) continue;
			if (SHELL_COMMAND_WRAPPER_WORDS.has(word) || word === "env") {
				wrapper = true;
				env ||= word === "env";
				continue;
			}
			if (wrapper && word.startsWith("-")) {
				operand = ["-n", "-u", "--unset", "-C", "--chdir", "-a", "--argv0"].includes(word);
				continue;
			}
			if (env && /^PERL5(?:OPT|DB)[=_]/.test(word)) return true;
			if (!/^\w+=/.test(word)) break;
			if (/^PERL5(?:OPT|DB)=/.test(word)) return true;
		}
		return false;
	});
}

const BASH_GIT_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:then|else|elif|do|in|\\{|!)\\s+)*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?git\\b([^;&|()\\n]*)`,
	"gi",
);
const BASH_PATCH_COMMAND_RE = new RegExp(
	`(?:^|[;&|(\\n])\\s*(?:(?:then|else|elif|do|in|\\{|!)\\s+)*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?patch\\b([^;&|()\\n]*)`,
	"gi",
);

function unquoteGitPatchPath(raw: string): string | null {
	const value = raw.trim();
	if (!value) return null;
	if (!value.startsWith('"')) return value;
	if (!value.endsWith('"') || value.length < 2) return null;
	const inner = value.slice(1, -1);
	let out = "";
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]!;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = inner[++i];
		if (next === undefined) return null;
		if (next === "n") out += "\n";
		else if (next === "t") out += "\t";
		else if (next === "r") out += "\r";
		else if (next === "\\" || next === '"') out += next;
		else if (/[0-7]/.test(next)) {
			let oct = next;
			while (oct.length < 3 && inner[i + 1] && /[0-7]/.test(inner[i + 1]!)) oct += inner[++i];
			out += String.fromCharCode(Number.parseInt(oct, 8));
		} else return null;
	}
	return out;
}

const GIT_WORKTREE_OVERRIDE_OPTIONS = new Set(["-C", "--git-dir", "--work-tree"]);
const GIT_MUTATING_SUBCOMMANDS = new Set([
	"checkout",
	"cherry-pick",
	"clean",
	"merge",
	"mv",
	"rebase",
	"reset",
	"restore",
	"revert",
	"rm",
	"stash",
	"switch",
	"am",
]);

interface ParsedGitInvocation {
	words: string[];
	subcommand: string | undefined;
	index: number;
	worktreeOverrideUnknown: boolean;
	effectiveCwd: string;
}

function parseGitInvocation(matchArgs: string, cwd: string): ParsedGitInvocation {
	const words = shellWords(matchArgs).map(cleanShellWord).filter(Boolean);
	let index = 0;
	let subcommand: string | undefined;
	let worktreeOverrideUnknown = false;
	let effectiveCwd = cwd;
	while (index < words.length) {
		const word = words[index]!;
		if (/^\w+=/.test(word)) {
			index++;
			continue;
		}
		if (word === "-C" || (word.startsWith("-C") && word.length > 2)) {
			const target = word === "-C" ? words[index + 1] : word.slice(2);
			if (!target || hasUnresolvedShellExpansion(target)) {
				worktreeOverrideUnknown = true;
			} else {
				const resolved = resolveRawPath(effectiveCwd, target);
				if (resolved.unknown || !resolved.absolutePath) worktreeOverrideUnknown = true;
				else effectiveCwd = resolved.absolutePath;
			}
			index += word === "-C" ? 2 : 1;
			continue;
		}
		if (
			word === "-c" ||
			word === "--git-dir" ||
			word === "--work-tree" ||
			word === "--namespace" ||
			word === "--config-env"
		) {
			if (GIT_WORKTREE_OVERRIDE_OPTIONS.has(word)) {
				worktreeOverrideUnknown = true;
			}
			index += 2;
			continue;
		}
		if (word.startsWith("-")) {
			index++;
			continue;
		}
		subcommand = word.toLowerCase();
		index++;
		break;
	}
	return { words, subcommand, index, worktreeOverrideUnknown, effectiveCwd };
}

/**
 * Git mutations other than `apply` are statically determined apart from the
 * patch source `apply` needs to read. Extract them synchronously so both the
 * direct command slot and nested/nested-xargs commands share one scanner.
 */
function extractGitNonApplyMutationTargets(dequoted: string, cwd: string, targets: ExtractedTargets): void {
	for (const match of dequoted.matchAll(BASH_GIT_COMMAND_RE)) {
		const parsed = parseGitInvocation(match[1] ?? "", cwd);
		if (parsed.subcommand === "apply") continue;
		const { words, subcommand, worktreeOverrideUnknown } = parsed;
		const index = parsed.index;
		if (subcommand === "stash") {
			const action = words.slice(index).find(word => !word.startsWith("-"));
			if (action === "list" || action === "show") continue;
		}
		if (subcommand !== "clean" && !GIT_MUTATING_SUBCOMMANDS.has(subcommand ?? "")) continue;
		let dryRun = false;
		let endOfOptions = false;
		let expectsExclude = false;
		const pathspecs: string[] = [];
		for (const word of words.slice(index)) {
			if (expectsExclude) {
				expectsExclude = false;
				continue;
			}
			if (!endOfOptions) {
				if (word === "--") {
					endOfOptions = true;
					continue;
				}
				if (word === "-n" || word === "--dry-run") {
					dryRun = true;
					continue;
				}
				if (word === "--no-dry-run") {
					dryRun = false;
					continue;
				}
				if (word === "-e" || word === "--exclude") {
					expectsExclude = true;
					continue;
				}
				if (word.startsWith("--exclude=")) continue;
				if (word.startsWith("--")) continue;
				if (word.startsWith("-") && word.length > 1) {
					if (word.slice(1).includes("n")) dryRun = true;
					if (word === "-e" || (word.startsWith("-e") && word.length > 2)) continue;
					continue;
				}
			}
			pathspecs.push(word);
		}
		if (subcommand === "clean" && dryRun) continue;
		targets.explicitMutation = true;
		// A worktree override we cannot resolve or a subcommand whose pathspecs we
		// cannot model fails closed: the real target can no longer be established.
		if (worktreeOverrideUnknown || subcommand !== "clean") {
			targets.unknown = true;
			continue;
		}
		if (expectsExclude || pathspecs.length === 0) {
			if (expectsExclude) {
				targets.unknown = true;
				continue;
			}
			pathspecs.push(".");
		}
		for (const rawPath of pathspecs) {
			if (
				hasUnresolvedShellExpansion(rawPath) ||
				!rawPath ||
				/[*?[\]{}]/.test(rawPath) ||
				rawPath.startsWith(":") ||
				rawPath.startsWith("!") ||
				rawPath.startsWith("^")
			) {
				targets.unknown = true;
				continue;
			}
			const resolvedPath =
				parsed.effectiveCwd === cwd
					? rawPath
					: path.relative(cwd, path.resolve(parsed.effectiveCwd, rawPath)) || ".";
			addPath(targets, resolvedPath);
			// `git clean` removes entries recursively beneath each pathspec.
			addRecursivePath(targets, resolvedPath);
		}
	}
}
const PATCH_APPLIER_OPTIONS_WITH_VALUE = new Set([
	"-p",
	"-C",
	"--directory",
	"--exclude",
	"--include",
	"--whitespace",
	"--build-fake-ancestor",
	"--src-prefix",
	"--dst-prefix",
]);
const PATCH_COMMAND_OPTIONS_WITH_VALUE = new Set([
	"-p",
	"--strip",
	"-r",
	"--reject-file",
	"-B",
	"--prefix",
	"-V",
	"--version-control",
	"-z",
	"--suffix",
	"-Y",
	"--basename-prefix",
	"-F",
	"--fuzz",
	"-D",
	"--ifdef",
	"-g",
	"--get",
	"--quoting-style",
	"--exclude",
	"--include",
]);

type PatchStripCount = number | "all" | null;

function stripPatchHeaderPath(rawPath: string, stripCount: PatchStripCount): string | null {
	if (stripCount === null) return null;
	if (stripCount === "all") {
		const slash = rawPath.lastIndexOf("/");
		return slash >= 0 ? rawPath.slice(slash + 1) || null : rawPath;
	}
	let stripped = rawPath;
	for (let index = 0; index < stripCount; index++) {
		const slash = stripped.indexOf("/");
		if (slash < 0) return null;
		stripped = stripped.slice(slash + 1);
	}
	return stripped || null;
}

function extractPatchHeaderPaths(
	text: string,
	directoryPrefix: string | undefined,
	stripCount: PatchStripCount,
): { paths: string[]; recognized: boolean } {
	const paths = new Set<string>();
	let recognized = false;
	let inHunk = false;
	const add = (rawPath: string | undefined, strip: PatchStripCount = stripCount) => {
		if (!rawPath) return;
		const parsed = unquoteGitPatchPath(rawPath.split("\t")[0] ?? rawPath);
		if (!parsed || parsed === "/dev/null") return;
		recognized = true;
		const stripped = stripPatchHeaderPath(parsed, strip);
		if (!stripped) return;
		paths.add(directoryPrefix ? path.join(directoryPrefix, stripped) : stripped);
	};
	const renameStrip: PatchStripCount = typeof stripCount === "number" ? Math.max(0, stripCount - 1) : stripCount;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		if (line.startsWith("diff --git ")) {
			inHunk = false;
			const tokens = shellWords(line.slice("diff --git ".length)).map(cleanShellWord);
			if (tokens.length >= 2) {
				add(tokens[0]);
				add(tokens[1]);
			}
			recognized = true;
			continue;
		}
		if (line.startsWith("@@")) {
			inHunk = true;
			continue;
		}
		if (inHunk) continue;
		if (line.startsWith("--- ") || line.startsWith("+++ ")) {
			add(line.slice(4));
			recognized = true;
			continue;
		}
		const rename = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
		if (rename) add(rename[1], renameStrip);
	}
	return { paths: [...paths], recognized };
}

async function readPatchSourceFile(cwd: string, rawPath: string): Promise<string | undefined> {
	if (!rawPath || rawPath === "-" || hasUnresolvedShellExpansion(rawPath)) return undefined;
	const resolved = resolveRawPath(cwd, rawPath);
	if (resolved.unknown || !resolved.absolutePath) return undefined;
	try {
		const file = Bun.file(resolved.absolutePath);
		if (!(await file.exists())) return undefined;
		return await file.text();
	} catch {
		return undefined;
	}
}

/** Files read by a literal `cat <file>...` feeding this pipeline stage. */
function pipelineProducerCatFiles(dequoted: string, matchIndex: number): string[] | undefined {
	if (matchIndex <= 0 || dequoted[matchIndex] !== "|" || dequoted[matchIndex - 1] === "|") return undefined;
	let start = matchIndex - 1;
	while (start >= 0 && !";|&(\n)".includes(dequoted[start] ?? "")) start--;
	const words = shellWords(dequoted.slice(start + 1, matchIndex))
		.map(cleanShellWord)
		.filter(Boolean);
	let index = 0;
	while (index < words.length && /^\w+=/.test(words[index] ?? "")) index++;
	while (index < words.length && SHELL_RESERVED_PREFIX_WORDS.has((words[index] ?? "").toLowerCase())) index++;
	if (((words[index] ?? "").split("/").pop()?.toLowerCase() ?? "") !== "cat") return undefined;
	const files: string[] = [];
	for (let cursor = index + 1; cursor < words.length; cursor++) {
		const word = words[cursor] ?? "";
		if (word === "--") continue;
		if (word.startsWith("-") || !word || word === "-") return undefined;
		if (hasUnresolvedShellExpansion(word) || /[*?[\]{}]/.test(word)) return undefined;
		files.push(word);
	}
	return files.length > 0 ? files : undefined;
}

async function collectPatchSourceTargets(
	command: string,
	masked: string,
	cwd: string,
	targets: ExtractedTargets,
	directoryPrefix: string | undefined,
	stripCount: PatchStripCount,
	files: string[],
	readsStdin: boolean,
	options?: {
		fileCwd?: string;
		targetCwd?: string;
		stdinProducer?: { files: string[]; cwd: string };
	},
): Promise<void> {
	const fileCwd = options?.fileCwd ?? cwd;
	const targetCwd = options?.targetCwd ?? cwd;
	if (directoryPrefix && hasUnresolvedShellExpansion(directoryPrefix)) {
		targets.unresolved = true;
		targets.unknown = true;
	}
	if (stripCount === null) {
		targets.unknown = true;
		return;
	}
	const sources: string[] = [];
	let sourceKnown = true;
	for (const file of files) {
		const text = await readPatchSourceFile(fileCwd, file);
		if (text === undefined) {
			sourceKnown = false;
			break;
		}
		sources.push(text);
	}
	if (readsStdin) {
		const redirects = [...masked.matchAll(/(?<!<)<(?![<>])\s*([^\s;&|()]+)/g)];
		let foundFileSource = false;
		for (const redirect of redirects) {
			const operand = cleanShellWord(redirect[1] ?? "");
			if (!operand) continue;
			if (operand === "/dev/null") {
				foundFileSource = true;
				continue;
			}
			// Shell redirection operands resolve against the invoking shell cwd,
			// even when the Git command itself runs under `-C`.
			const text = await readPatchSourceFile(cwd, operand);
			if (text === undefined) {
				sourceKnown = false;
				break;
			}
			sources.push(text);
			foundFileSource = true;
		}
		if (sourceKnown && !foundFileSource) {
			// Inline heredoc/here-string patch content lives in the raw command.
			if (command.includes("<<")) sources.push(command);
			else if (options?.stdinProducer) {
				for (const file of options.stdinProducer.files) {
					const text = await readPatchSourceFile(options.stdinProducer.cwd, file);
					if (text === undefined) {
						sourceKnown = false;
						break;
					}
					sources.push(text);
				}
			} else sourceKnown = false;
		}
	}
	if (!sourceKnown || sources.length === 0) {
		targets.unknown = true;
		return;
	}
	for (const source of sources) {
		const { paths: patchPaths, recognized } = extractPatchHeaderPaths(source, directoryPrefix, stripCount);
		if (!recognized) {
			targets.unknown = true;
			continue;
		}
		for (const patchPath of patchPaths) {
			if (targetCwd === cwd) {
				addPath(targets, patchPath);
				continue;
			}
			const resolved = resolveRawPath(targetCwd, patchPath);
			if (resolved.unknown || !resolved.absolutePath) {
				targets.unknown = true;
				continue;
			}
			addPath(targets, resolved.absolutePath);
		}
	}
}

function parsePatchStripCount(raw: string): number | null {
	return /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
}

function addPatchDestination(targets: ExtractedTargets, cwd: string, targetCwd: string, rawPath: string): void {
	const trimmed = rawPath.trim();
	if (!trimmed) {
		targets.unknown = true;
		return;
	}
	if (hasUnresolvedShellExpansion(trimmed)) {
		targets.unresolved = true;
		targets.unknown = true;
		return;
	}
	if (targetCwd === cwd) {
		addPath(targets, trimmed);
		return;
	}
	const resolved = resolveRawPath(targetCwd, trimmed);
	if (resolved.unknown || !resolved.absolutePath) {
		targets.unknown = true;
		return;
	}
	addPath(targets, resolved.absolutePath);
}

async function collectPatchApplicationWrites(
	command: string,
	dequoted: string,
	masked: string,
	cwd: string,
	targets: ExtractedTargets,
): Promise<void> {
	const gitMatches = [...dequoted.matchAll(BASH_GIT_COMMAND_RE)];
	const patchMatches = [...dequoted.matchAll(BASH_PATCH_COMMAND_RE)];
	if (gitMatches.length === 0 && patchMatches.length === 0) return;
	for (const match of patchMatches) {
		targets.explicitMutation = true;
		const words = shellWords(match[1] ?? "")
			.map(cleanShellWord)
			.filter(Boolean);
		let directoryPrefix: string | undefined;
		let stripCount: PatchStripCount = "all";
		let inputFile: string | undefined;
		let outputRequested = false;
		const patchFiles: string[] = [];
		let expectsValue: string | undefined;
		let skipNextWord = false;
		for (let index = 0; index < words.length; index++) {
			const word = words[index]!;
			if (skipNextWord) {
				skipNextWord = false;
				continue;
			}
			if (expectsValue) {
				if (expectsValue === "directory") directoryPrefix = word;
				else if (expectsValue === "input") inputFile = word;
				else if (expectsValue === "output") outputRequested = true;
				else if (expectsValue === "strip") stripCount = parsePatchStripCount(word);
				expectsValue = undefined;
				continue;
			}
			if (word === "--") {
				patchFiles.push(...words.slice(index + 1));
				break;
			}
			if (word === "--directory" || word === "-d") {
				expectsValue = "directory";
				continue;
			}
			if (word.startsWith("--directory=")) {
				directoryPrefix = word.slice("--directory=".length);
				continue;
			}
			if (word.startsWith("-d") && word.length > 2) {
				directoryPrefix = word.slice(2);
				continue;
			}
			if (word === "-p" || word === "--strip") {
				expectsValue = "strip";
				continue;
			}
			if (word.startsWith("--strip=")) {
				stripCount = parsePatchStripCount(word.slice("--strip=".length));
				continue;
			}
			if (word.startsWith("-p") && word.length > 2) {
				stripCount = parsePatchStripCount(word.slice(2));
				continue;
			}
			if (word === "--input" || word === "-i") {
				expectsValue = "input";
				continue;
			}
			if (word.startsWith("--input=")) {
				inputFile = word.slice("--input=".length);
				continue;
			}
			if (word.startsWith("-i") && word.length > 2) {
				inputFile = word.slice(2);
				continue;
			}
			if (word === "--output" || word === "-o") {
				expectsValue = "output";
				continue;
			}
			if (word.startsWith("--output=") || (word.startsWith("-o") && word.length > 2)) {
				outputRequested = true;
				continue;
			}
			if (PATCH_COMMAND_OPTIONS_WITH_VALUE.has(word)) {
				expectsValue = "other";
				continue;
			}
			if (/^\d*(?:<|>)+$/.test(word)) {
				skipNextWord = true;
				continue;
			}
			if (word === "-") {
				patchFiles.push(word);
				continue;
			}
			if (/^\d*(?:<|>)/.test(word)) continue;
			if (word.startsWith("-")) continue;
			patchFiles.push(word);
		}
		if (expectsValue !== undefined) targets.unknown = true;
		if (outputRequested) targets.unknown = true;
		const files = patchFiles.filter(file => file !== "-");
		let readsStdin = patchFiles.length === 0 || patchFiles.includes("-");
		if (inputFile !== undefined) {
			if (inputFile === "-") readsStdin = true;
			else {
				files.push(inputFile);
				readsStdin = false;
			}
		}
		const producer = pipelineProducerCatFiles(dequoted, match.index ?? 0);
		await collectPatchSourceTargets(
			command,
			masked,
			cwd,
			targets,
			directoryPrefix,
			stripCount,
			files,
			readsStdin,
			producer ? { stdinProducer: { files: producer, cwd } } : undefined,
		);
	}
	for (const match of gitMatches) {
		const parsed = parseGitInvocation(match[1] ?? "", cwd);
		if (parsed.subcommand !== "apply") continue;
		const { words, worktreeOverrideUnknown, effectiveCwd } = parsed;
		let index = parsed.index;
		{
			let directoryPrefix: string | undefined;
			let stripCount: PatchStripCount = 1;
			const patchFiles: string[] = [];
			const writeTargets: string[] = [];
			let expectsValue: string | undefined;
			let skipNextWord = false;
			let statMode = false;
			let numstatMode = false;
			let summaryMode = false;
			let checkMode = false;
			let applyMode = false;
			let invalidOption = false;
			for (; index < words.length; index++) {
				const word = words[index]!;
				if (skipNextWord) {
					skipNextWord = false;
					continue;
				}
				if (expectsValue) {
					if (expectsValue === "--directory") directoryPrefix = word;
					else if (expectsValue === "-p") stripCount = parsePatchStripCount(word);
					else if (expectsValue === "--build-fake-ancestor") writeTargets.push(word);
					expectsValue = undefined;
					continue;
				}
				if (word === "--") {
					patchFiles.push(...words.slice(index + 1));
					break;
				}
				if (word === "--directory") {
					expectsValue = "--directory";
					continue;
				}
				if (word.startsWith("--directory=")) {
					directoryPrefix = word.slice("--directory=".length);
					continue;
				}
				if (word === "--build-fake-ancestor") {
					expectsValue = "--build-fake-ancestor";
					continue;
				}
				if (word.startsWith("--build-fake-ancestor=")) {
					writeTargets.push(word.slice("--build-fake-ancestor=".length));
					continue;
				}
				if (word === "--no-build-fake-ancestor") continue;
				if (word === "--stat") {
					statMode = true;
					continue;
				}
				if (word === "--no-stat") {
					statMode = false;
					continue;
				}
				if (word === "--numstat") {
					numstatMode = true;
					continue;
				}
				if (word === "--no-numstat") {
					numstatMode = false;
					continue;
				}
				if (word === "--summary") {
					summaryMode = true;
					continue;
				}
				if (word === "--no-summary") {
					summaryMode = false;
					continue;
				}
				if (word === "--check") {
					checkMode = true;
					continue;
				}
				if (word === "--no-check") {
					checkMode = false;
					continue;
				}
				if (word === "--apply") {
					applyMode = true;
					continue;
				}
				if (word === "--no-apply") {
					applyMode = false;
					continue;
				}
				if (word === "-p") {
					expectsValue = "-p";
					continue;
				}
				if (/^-p\d+$/.test(word)) {
					stripCount = Number.parseInt(word.slice(2), 10);
					continue;
				}
				if (word.startsWith("-p") && word.length > 2) {
					invalidOption = true;
					continue;
				}
				if (PATCH_APPLIER_OPTIONS_WITH_VALUE.has(word)) {
					expectsValue = word;
					continue;
				}
				if (/^\d*(?:<|>)+$/.test(word)) {
					skipNextWord = true;
					continue;
				}
				if (word === "-") {
					patchFiles.push(word);
					continue;
				}
				if (/^\d*(?:<|>)/.test(word)) continue;
				if (word.startsWith("-")) continue;
				patchFiles.push(word);
			}
			if (expectsValue !== undefined) invalidOption = true;
			const readOnly = statMode || numstatMode || summaryMode || checkMode;
			const appliesPatch = !readOnly || applyMode;
			if (appliesPatch) targets.explicitMutation = true;
			if (invalidOption || (appliesPatch && worktreeOverrideUnknown)) targets.unknown = true;
			for (const writeTarget of writeTargets) {
				// --build-fake-ancestor still writes its output in read-only stat/check modes.
				targets.explicitMutation = true;
				addPatchDestination(targets, cwd, effectiveCwd, writeTarget);
			}
			if (!appliesPatch) continue;
			const files = patchFiles.filter(file => file !== "-");
			const readsStdin = patchFiles.length === 0 || patchFiles.includes("-");
			const producer = pipelineProducerCatFiles(dequoted, match.index ?? 0);
			await collectPatchSourceTargets(
				command,
				masked,
				cwd,
				targets,
				directoryPrefix,
				stripCount,
				files,
				readsStdin,
				{
					fileCwd: effectiveCwd,
					targetCwd: effectiveCwd,
					...(producer ? { stdinProducer: { files: producer, cwd } } : {}),
				},
			);
		}
	}
}

interface RsyncCommandPlan {
	operands: string[];
	writePaths: string[];
	dryRun: boolean;
	removeSourceFiles: boolean;
	malformed: boolean;
}

/**
 * Parse an rsync argv into sources/destination and filesystem side effects.
 * Options can be interleaved with operands; unknown or truncated options fail
 * closed so a future rsync spelling cannot silently hide a write or deletion.
 */
function parseRsyncCommand(parts: string[]): RsyncCommandPlan {
	const operands: string[] = [];
	const writePaths: string[] = [];
	let dryRun = false;
	let removeSourceFiles = false;
	let malformed = false;
	let optionsDone = false;
	const isKnownLongOption = (name: string): boolean => {
		if (RSYNC_ARG_OPTIONS.has(name) || RSYNC_NO_ARG_OPTIONS.has(name)) return true;
		if (!name.startsWith("no-")) return false;
		const base = name.slice(3);
		return RSYNC_ARG_OPTIONS.has(base) || RSYNC_NO_ARG_OPTIONS.has(base);
	};
	for (let index = 0; index < parts.length; index++) {
		const raw = parts[index] ?? "";
		const token = cleanShellWord(raw);
		if (!token) continue;
		if (!optionsDone && token === "--") {
			optionsDone = true;
			continue;
		}
		if (!optionsDone && token.startsWith("--")) {
			const equals = token.indexOf("=");
			const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
			if (!isKnownLongOption(name) || (name.startsWith("no-") && RSYNC_ARG_OPTIONS.has(name.slice(3)))) {
				malformed = true;
				continue;
			}
			let value = equals === -1 ? undefined : token.slice(equals + 1);
			if (name === "dry-run") dryRun = true;
			else if (name === "no-dry-run") dryRun = false;
			else if (name === "remove-source-files" || name === "remove-sent-files") removeSourceFiles = true;
			else if (name === "no-remove-source-files" || name === "no-remove-sent-files") removeSourceFiles = false;
			if (RSYNC_ARG_OPTIONS.has(name)) {
				if (value === undefined) {
					if (index + 1 >= parts.length) {
						malformed = true;
						continue;
					}
					index++;
					value = parts[index];
				}
				if (RSYNC_WRITE_PATH_OPTIONS.has(name) && value !== undefined) writePaths.push(value);
			}
			continue;
		}
		if (!optionsDone && token.startsWith("-") && token.length > 1) {
			for (let offset = 1; offset < token.length; offset++) {
				const option = token[offset] as string;
				if (option === "n") dryRun = true;
				if (!RSYNC_SHORT_ARG_OPTIONS.has(option)) continue;
				let value: string | undefined;
				if (offset + 1 < token.length) value = token.slice(offset + 1);
				else if (index + 1 < parts.length) {
					index++;
					value = parts[index];
				} else malformed = true;
				if (option === "T" && value !== undefined) writePaths.push(value);
				break;
			}
			continue;
		}
		operands.push(raw);
	}
	return { operands, writePaths, dryRun, removeSourceFiles, malformed };
}

function extractBashTargets(
	args: unknown,
	depth = 0,
	perlStartupConfigured = false,
	cwd?: string | null,
	inheritedEnv?: Readonly<Record<string, string>>,
	followShellLoads = false,
): ExtractedTargets {
	const record = getRecord(args);
	const rawCommand = safeString(record?.command);
	const env = getRecord(record?.env);
	const targets: ExtractedTargets = { paths: [], unknown: false };
	if (!rawCommand.trim()) {
		targets.unknown = true;
		return targets;
	}
	const envLiterals = { ...(inheritedEnv ?? {}), ...shellEnvLiterals(env) };
	const rawEnv = shellRawEnvValues(env, inheritedEnv);
	const rawCwdResolver = shellCwdResolver(rawCommand, cwd);
	const resolvedShellVariables = resolveSimpleShellVariables(rawCommand, envLiterals, {
		cwdAt: rawCwdResolver,
		changedAt: rawCwdResolver.changedAt,
		initialPwdKnown: followShellLoads,
	});
	const command = resolvedShellVariables.command;
	if (resolvedShellVariables.uncertain) {
		targets.explicitMutation = true;
		targets.unresolved = true;
		addUndeterminedDetail(
			targets,
			"A shell variable expansion could not be preserved as data in an embedded word; its command text could not be verified statically.",
		);
	}
	if (depth > 0) addNestedCommand(targets, command);
	const heredoc = maskHeredocBodies(command);
	const cwdForCommand = shellCwdResolver(command, cwd);
	const cwdForMasked = heredoc.masked === command ? cwdForCommand : shellCwdResolver(heredoc.masked, cwd);
	const shellPwdState: ShellPwdResolution = {
		cwdAt: cwdForMasked,
		changedAt: cwdForMasked.changedAt,
		initialPwdKnown: true,
	};
	const shellGlobContext: ShellGlobPathContext = { cwdAt: cwdForMasked, pwdState: shellPwdState };
	const recordGlobPathAt = (rawPath: string, position: number): void =>
		recordShellGlobPath(targets, rawPath, position, shellGlobContext);
	const normalizeTargetPathAt = (rawPath: string, position: number): string => {
		if (!rawPath || path.isAbsolute(rawPath)) return rawPath;
		const positionCwd = cwdForMasked(position);
		if (
			positionCwd === cwd ||
			(positionCwd === null && cwd === null) ||
			(positionCwd === undefined && cwd === undefined)
		)
			return rawPath;
		if (positionCwd === null || positionCwd === undefined) {
			targets.explicitMutation = true;
			targets.unresolved = true;
			addUndeterminedDetail(targets, "A command target could not be resolved against the shell working directory.");
			return rawPath;
		}
		const resolved = resolveRawPath(positionCwd, rawPath);
		if (resolved.unknown || !resolved.absolutePath) {
			targets.explicitMutation = true;
			targets.unresolved = true;
			addUndeterminedDetail(targets, "A command target could not be resolved against the shell working directory.");
			return rawPath;
		}
		if (typeof cwd === "string") return path.relative(cwd, resolved.absolutePath) || ".";
		return resolved.absolutePath;
	};
	if (followShellLoads) collectFileBackedShellPathReferences(heredoc.masked, targets);
	else collectGjcPathReferences(stripShellCommentNoise(heredoc.masked), targets);
	const scanned = maskQuotedSpans(heredoc.masked);
	perlStartupConfigured ||=
		Boolean(env?.PERL5OPT || env?.PERL5DB || process.env.PERL5OPT || process.env.PERL5DB) ||
		hasPerlStartupAssignment(scanned.dequoted);
	// A literal `sh|bash|zsh -c '<script>'` payload is a real command list. Its
	// mutations never match the top-level patterns, so recurse into it; anything
	// deeper than a bounded depth is not statically analyzable and fails closed.
	const nestedShellEnvs = new Map<string, Readonly<Record<string, string>>>();
	for (const match of command.matchAll(BASH_NESTED_SHELL_RE)) {
		if (depth >= 2) {
			targets.explicitMutation = true;
			targets.unknown = true;
			break;
		}
		const rawPayload = match[2] ?? match[4] ?? "";
		const payload = match[4] !== undefined ? decodeDoubleQuotedNestedShellPayload(rawPayload) : rawPayload;
		const nestedEnv = shellExportedValuesAt(command, match.index ?? 0, envLiterals);
		nestedShellEnvs.set(payload, nestedEnv);
		const nested = extractBashTargets(
			{ command: payload },
			depth + 1,
			perlStartupConfigured,
			cwdForCommand(match.index ?? 0),
			nestedEnv,
			followShellLoads,
		);
		mergeExtractedTargets(targets, nested);
	}
	// `$(...)` / backticks are a nested command list, exactly like `sh -c`: the
	// statement anchors below (`^`, `;`, `&`, `|`, newline) never see inside one,
	// so `echo "$(rm -rf src/x.ts)"` would otherwise scan clean. Heredoc masking
	// removes literal data-consumer bodies first; the extractor then ignores
	// inert `#` tails without touching quote/escape bytes needed by extraction.
	for (const substitution of extractSubstitutionBodies(heredoc.masked)) {
		if (depth >= 2 || !substitution.balanced) {
			targets.explicitMutation = true;
			targets.unknown = true;
			break;
		}
		const nested = extractBashTargets(
			{ command: substitution.body },
			depth + 1,
			perlStartupConfigured,
			cwd,
			undefined,
			followShellLoads,
		);
		mergeExtractedTargets(targets, nested);
	}
	// Heredoc bodies fed to data consumers are inert document payloads; mask them
	// so spec/plan text cannot fake redirections. Script-consumer bodies survive
	// the mask and are still scanned as live code below.
	if (heredoc.opaqueExpansion || heredoc.mutatingConsumer) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	// Nested scripts were read from the raw text above. Redirection extraction
	// uses the quote-preserving syntax view; command extraction uses its
	// dequoted executable-word view so quoted operands and split command words
	// remain visible without turning prose into syntax.
	if (scanned.unmodeled) {
		// A live substitution construct we cannot balance (for example a
		// `case` pattern whose `)` is not the substitution close) must never
		// silently hide a mutation from the scanner.
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	if (BASH_HEREDOC_OPAQUE_INTERPRETER_WRITE_RE.test(heredoc.masked)) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	// `exec 1<>file` rebinds a descriptor, so a later `>/dev/null` may not reach the device at all.
	if (BASH_EXEC_REDIRECT_RE.test(scanned.masked)) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	if (
		BASH_CWD_CHANGE_COMMAND_RE.test(scanned.masked) &&
		(!followShellLoads || cwdForCommand(command.length) === null || cwdForCommand(command.length) === undefined)
	) {
		targets.unresolved = true;
	}
	for (const match of scanned.masked.matchAll(BASH_EXTENDED_WRITE_RE)) {
		const rawTarget = match[1] ?? "";
		if (hasUnresolvedShellExpansion(rawTarget)) {
			targets.unresolved = true;
			targets.explicitMutation = true;
		}
		const cleaned = cleanShellWord(rawTarget);
		if (!cleaned) {
			targets.explicitMutation = true;
			targets.unknown = true;
		} else if (!isDeviceSinkPath(cleaned)) {
			targets.explicitMutation = true;
			addPath(targets, normalizeTargetPathAt(cleaned, match.index ?? 0));
			recordGlobPathAt(cleaned, match.index ?? 0);
		}
	}
	for (const match of scanned.masked.matchAll(BASH_DD_OUTPUT_RE)) {
		const parts = shellWords(match[1] ?? "").map(cleanShellWord);
		// Every `of=` counts: GNU dd honors the last one, so `of=/dev/null of=real.ts` writes real.ts.
		const outputs = parts.filter(part => part.startsWith("of="));
		if (outputs.length === 0) {
			targets.explicitMutation = true;
			targets.unknown = true;
		}
		for (const output of outputs) {
			const rawOutput = output.slice(3);
			if (hasUnresolvedShellExpansion(rawOutput)) {
				targets.unresolved = true;
				targets.explicitMutation = true;
			}
			const outputPath = cleanShellWord(rawOutput);
			if (!outputPath) {
				targets.explicitMutation = true;
				targets.unknown = true;
			} else if (!isDeviceSinkPath(outputPath)) {
				targets.explicitMutation = true;
				addPath(targets, normalizeTargetPathAt(outputPath, match.index ?? 0));
				recordGlobPathAt(outputPath, match.index ?? 0);
			}
		}
	}
	for (const match of scanned.dequoted.matchAll(BASH_IN_PLACE_MUTATION_COMMAND_RE)) {
		const parts = shellWords(match[1] ?? "").map(cleanShellWord);
		const hasInPlaceFlag = parts.some(part => /^-.*i/.test(part));
		if (!hasInPlaceFlag) continue;
		targets.explicitMutation = true;
		const target = [...parts].reverse().find(part => part && !part.startsWith("-"));
		if (target) {
			if (hasUnresolvedShellExpansion(target)) targets.unresolved = true;
			addPath(targets, normalizeTargetPathAt(target, match.index ?? 0));
			recordGlobPathAt(target, match.index ?? 0);
		} else targets.unknown = true;
	}
	for (const match of scanned.masked.matchAll(BASH_MUTATION_COMMAND_RE)) {
		const redirected = match[2]?.trim();
		if (!redirected) continue;
		if (hasUnresolvedShellExpansion(redirected)) {
			targets.unresolved = true;
			targets.explicitMutation = true;
		}
		const cleaned = cleanShellWord(redirected);
		// A capture that dequotes to nothing (e.g. `>" src.ts"`) is a truncated parse, not a safe no-op.
		if (!cleaned) {
			targets.explicitMutation = true;
			targets.unknown = true;
		} else if (!isDeviceSinkPath(cleaned)) {
			targets.explicitMutation = true;
			addPath(targets, normalizeTargetPathAt(cleaned, match.index ?? 0));
			recordGlobPathAt(cleaned, match.index ?? 0);
		}
	}
	for (const match of scanned.dequoted.matchAll(BASH_MUTATION_COMMAND_RE)) {
		// Redirections are extracted from the quote-preserving syntax view above.
		// The dequoted view exists so quote-split command words (`r"m"`) and
		// quoted operands (`rm "src/product.ts"`) still reach this command branch.
		if (match[2]) continue;
		const parts = shellWords(match[1] ?? "");
		const commandName = match[0]?.match(BASH_MUTATION_COMMAND_NAME_RE)?.[1]?.toLowerCase();
		if (commandName === "rsync") {
			const plan = parseRsyncCommand(parts);
			if (!plan.malformed && plan.dryRun && plan.writePaths.length === 0) continue;
			if (!plan.malformed && plan.operands.length < 2 && plan.writePaths.length === 0) continue;
			targets.explicitMutation = true;
			if (plan.malformed) targets.unknown = true;
			for (const writePath of plan.writePaths) {
				if (hasUnresolvedShellExpansion(writePath)) targets.unresolved = true;
				const cleaned = cleanShellWord(writePath);
				if (!cleaned) targets.unknown = true;
				else {
					const normalized = normalizeTargetPathAt(cleaned, match.index ?? 0);
					addPath(targets, normalized);
					addRecursivePath(targets, normalized);
					recordGlobPathAt(cleaned, match.index ?? 0);
				}
			}
			if (!plan.dryRun && plan.operands.length >= 2) {
				const destination = plan.operands.at(-1) ?? "";
				if (hasUnresolvedShellExpansion(destination)) targets.unresolved = true;
				const cleanedDestination = cleanShellWord(destination);
				if (!cleanedDestination) targets.unknown = true;
				else {
					const normalized = normalizeTargetPathAt(cleanedDestination, match.index ?? 0);
					addPath(targets, normalized);
					addRecursivePath(targets, normalized);
					recordGlobPathAt(cleanedDestination, match.index ?? 0);
				}
				if (plan.removeSourceFiles) {
					for (const source of plan.operands.slice(0, -1)) {
						if (hasUnresolvedShellExpansion(source)) targets.unresolved = true;
						const cleanedSource = cleanShellWord(source);
						if (!cleanedSource) targets.unknown = true;
						else {
							const normalized = normalizeTargetPathAt(cleanedSource, match.index ?? 0);
							addPath(targets, normalized);
							addRecursivePath(targets, normalized);
							recordGlobPathAt(cleanedSource, match.index ?? 0);
						}
					}
				}
			}
			continue;
		}
		targets.explicitMutation = true;
		const chmodModeIndex =
			commandName === "chmod" ? parts.findIndex(part => BASH_CHMOD_MODE_RE.test(cleanShellWord(part))) : -1;
		let targetParts = parts;
		const createsLink =
			commandName === "cp" &&
			parts.some(part => /^(?:-[^-]*[ls]|--(?:symbolic-link|link)(?:=|$))/.test(cleanShellWord(part)));
		const sourceParts = commandName === "ln" || createsLink ? parts.slice(0, -1) : commandName === "mv" ? parts : [];
		if (commandName === "mv") {
			// mv removes its source operands as well as writing the destination.
			targetParts = parts;
		} else if (
			commandName === "cp" ||
			commandName === "ln" ||
			commandName === "install" ||
			commandName === "truncate"
		) {
			targetParts = parts.slice(-1);
		} else if (commandName === "chmod" && chmodModeIndex >= 0) {
			targetParts = parts.filter((_part, index) => index !== chmodModeIndex);
		}
		for (const part of sourceParts) {
			const cleaned = cleanShellWord(part);
			if (!cleaned || cleaned.startsWith("-") || /^\d*[<>]/.test(cleaned)) continue;
			if (hasUnresolvedShellExpansion(part)) targets.unresolved = true;
			addAliasSource(targets, normalizeTargetPathAt(cleaned, match.index ?? 0));
			recordGlobPathAt(cleaned, match.index ?? 0);
		}
		const recursiveRemoval =
			commandName === "rm" &&
			parts.some(part => {
				const cleaned = cleanShellWord(part);
				return cleaned === "--recursive" || /^-[^-]*[rR]/.test(cleaned);
			});
		let extractedTarget = false;
		for (const part of targetParts) {
			const cleaned = cleanShellWord(part);
			if (!cleaned || cleaned.startsWith("-")) continue;
			// Redirection/heredoc operator words (`>/dev/null`, `<<'DOC'`, `2>&1`) are
			// not argument paths; their targets are captured by the redirect scanners.
			if (/^\d*[<>]/.test(cleaned)) continue;
			if (hasUnresolvedShellExpansion(part)) targets.unresolved = true;
			const normalized = normalizeTargetPathAt(cleaned, match.index ?? 0);
			addPath(targets, normalized);
			if (recursiveRemoval) addRecursivePath(targets, normalized);
			recordGlobPathAt(cleaned, match.index ?? 0);
			extractedTarget = true;
		}
		// A recognized mutator with no attributable operand is not a safe no-op:
		// quote masking, unsupported expansions, and option-only invocations all
		// fail closed rather than allowing a targetless mutation through planning.
		if (!extractedTarget) targets.unknown = true;
	}
	collectFindMutationWrites(
		heredoc.masked,
		targets,
		depth,
		perlStartupConfigured,
		recordGlobPathAt,
		normalizeTargetPathAt,
	);
	collectArchiveExtractionWrites(heredoc.masked, targets, recordGlobPathAt, normalizeTargetPathAt);
	collectDownloaderWrites(heredoc.masked, targets, recordGlobPathAt, normalizeTargetPathAt);
	if (followShellLoads) {
		collectFileBackedShellLoads(command, targets, depth, perlStartupConfigured, cwdForCommand, envLiterals);
		collectFileBackedShellPrograms(heredoc.masked, targets, depth, perlStartupConfigured, cwdForMasked, envLiterals);
	}
	// `sed w file` and `s///w file` write without `-i`. `awk 'print > "file"'`
	// writes inside the program, which is not a shell redirection.
	collectInterpreterOneLinerWrites(
		heredoc.masked,
		targets,
		depth,
		perlStartupConfigured,
		cwdForMasked,
		script => nestedShellEnvs.get(script) ?? shellExportedValuesAt(command, command.length, envLiterals),
		heredoc.heredocs,
		followShellLoads,
		rawEnv,
		shellPwdState,
	);
	collectSedScriptWrites(heredoc.masked, targets, recordGlobPathAt, normalizeTargetPathAt);
	collectAwkProgramWrites(heredoc.masked, targets, recordGlobPathAt, normalizeTargetPathAt);
	if (typeof cwd === "string") extractGitNonApplyMutationTargets(scanned.dequoted, cwd, targets);
	return targets;
}
/**
 * Read-only github ops extract no mutation. Every other op fails closed during
 * planning: remote push, PR creation, and worktree/config writes are not a
 * filesystem path the planning allowlist can clear.
 */
function extractGithubTargets(args: unknown): ExtractedTargets {
	if (isGithubReadOnlyArgs(args)) return { paths: [], unknown: false };
	return { paths: [], unknown: true, explicitMutation: true };
}

function simpleLiteral(raw: string): string | null {
	const trimmed = raw.trim();
	const triple = trimmed.startsWith('"""') ? '"""' : trimmed.startsWith("'''") ? "'''" : undefined;
	if (triple) {
		if (trimmed.length < 6 || !trimmed.endsWith(triple)) return null;
		const body = trimmed.slice(3, -3);
		return /[\\\n]/.test(body) ? null : body;
	}
	const quote = trimmed[0];
	if (quote === "`") {
		if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== "`") return null;
		const body = trimmed.slice(1, -1);
		return /[\\\n]|\$\{/.test(body) || body.includes("`") ? null : body;
	}
	if ((quote !== "'" && quote !== '"') || trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) return null;
	const body = trimmed.slice(1, -1);
	// Single/double quoted interpreter strings treat `$`, `{`, `[`, and glob
	// characters as literal filename bytes; only escapes/newlines are ambiguous.
	return /[\\\n]/.test(body) || body.includes(quote) ? null : body;
}

function pythonFStringContainsDynamicExecution(code: string, start: number, end: number): boolean {
	const source = code.slice(start, end);
	const isFString = /(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(code.slice(Math.max(0, start - 3), start));
	return isFString && source.includes("{") && PYTHON_DYNAMIC_EXECUTION_TOKEN_RE.test(source);
}

function skipNoise(code: string, index: number, language: "py" | "js"): number {
	if (language === "py" && (code.startsWith('"""', index) || code.startsWith("'''", index))) {
		const quote = code.slice(index, index + 3);
		let cursor = index + 3;
		while (cursor < code.length && !code.startsWith(quote, cursor)) cursor += code[cursor] === "\\" ? 2 : 1;
		return Math.min(code.length, cursor + 3);
	}
	const character = code[index] ?? "";
	if (character === "'" || character === '"') {
		let cursor = index + 1;
		while (cursor < code.length && code[cursor] !== character) cursor += code[cursor] === "\\" ? 2 : 1;
		return Math.min(code.length, cursor + 1);
	}
	if (
		(language === "py" && character === "#") ||
		(language === "js" && character === "/" && code[index + 1] === "/")
	) {
		const end = language === "js" ? code.slice(index).search(/[\n\r\u2028\u2029]/) : code.slice(index).indexOf("\n");
		return end < 0 ? code.length : index + end;
	}
	if (language === "js" && character === "/" && code[index + 1] === "*") {
		const end = code.indexOf("*/", index + 2);
		return end < 0 ? code.length : end + 2;
	}
	return index;
}

function readArg(code: string, index: number): { raw: string; end: number } | null {
	let cursor = index;
	while (/\s/.test(code[cursor] ?? "")) cursor += 1;
	if (cursor >= code.length || code[cursor] === ")") return null;
	const start = cursor;
	let depth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	while (cursor < code.length) {
		const character = code[cursor];
		if (character === "(") depth += 1;
		else if (character === "{") braceDepth += 1;
		else if (character === "}") braceDepth = Math.max(0, braceDepth - 1);
		else if (character === "[") bracketDepth += 1;
		else if (character === "]") bracketDepth = Math.max(0, bracketDepth - 1);
		else if ((character === "," || character === ")") && depth === 0 && braceDepth === 0 && bracketDepth === 0) break;
		else if (character === ")") depth -= 1;
		else if (character === "'" || character === '"' || character === "`") {
			const quote = character;
			if (quote !== "`" && code.startsWith(quote.repeat(3), cursor)) {
				cursor = pythonTripleQuoteEnd(code, cursor, quote.repeat(3));
				continue;
			}
			cursor += 1;
			while (cursor < code.length && code[cursor] !== quote) cursor += code[cursor] === "\\" ? 2 : 1;
		}
		cursor += 1;
	}
	const raw = code.slice(start, cursor).trim();
	return raw.length > 0 ? { raw, end: cursor } : null;
}

/** Omitted mode is Python's default `"r"`. A non-literal mode cannot be proved read-only. */
function modeWrites(raw: string | undefined): boolean | null {
	if (raw === undefined) return false;
	const literal = simpleLiteral(raw);
	return literal === null ? null : /[wax+]/.test(literal);
}

const PY_OS_MUTATORS = new Set(
	"remove unlink rename replace rmtree move copy copy2 copyfile symlink link mkdir makedirs rmdir truncate open".split(
		" ",
	),
);
const COPY_SOURCE_MUTATORS = new Set(["copy", "copy2", "copyfile", "copyFile", "copyFileSync"]);
const PYTHON_DESTINATION_KEYWORDS = new Set(["dst", "dest", "destination"]);
/** Copy and rename write the destination, not only the source. */
const TWO_ARG_MUTATORS = new Set(
	"rename replace move copy copy2 copyfile symlink link renameSync copyFileSync rename copyFile symlinkSync symlink linkSync link".split(
		" ",
	),
);
const JS_FS_MUTATORS = new Set(
	"writeFileSync writeFile appendFileSync appendFile rmSync rm rmdirSync rmdir unlinkSync unlink renameSync rename copyFileSync copyFile mkdirSync mkdir symlinkSync symlink linkSync link writeTextFileSync removeSync createWriteStream".split(
		" ",
	),
);
const DENO_WRITE_APIS = new Set(["writeTextFile", "writeTextFileSync", "remove", "removeSync"]);
const JS_CHILD_PROCESS_COMMANDS = new Set(["execSync", "exec", "execFileSync", "execFile", "spawnSync", "spawn"]);
const JS_CHILD_PROCESS_ARGV_COMMANDS = new Set(["execFileSync", "execFile", "spawnSync", "spawn"]);

interface LiteralObjectProperty {
	key: string;
	value: string;
}

function splitTopLevelLiteralComma(inner: string): string[] | null {
	const parts: string[] = [];
	let start = 0;
	let depth = 0;
	let quote: string | null = null;
	for (let index = 0; index < inner.length; index++) {
		const character = inner[index] ?? "";
		if (quote) {
			if (character === "\\") {
				index += 1;
				continue;
			}
			if (character === quote) quote = null;
			continue;
		}
		if (character === "'" || character === '"' || character === "`") {
			quote = character;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			depth += 1;
			continue;
		}
		if (character === ")" || character === "]" || character === "}") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		if (character === "," && depth === 0) {
			parts.push(inner.slice(start, index));
			start = index + 1;
		}
	}
	if (quote) return null;
	parts.push(inner.slice(start));
	return parts;
}

function topLevelLiteralColon(part: string): number {
	let depth = 0;
	let quote: string | null = null;
	for (let index = 0; index < part.length; index++) {
		const character = part[index] ?? "";
		if (quote) {
			if (character === "\\") {
				index += 1;
				continue;
			}
			if (character === quote) quote = null;
			continue;
		}
		if (character === "'" || character === '"' || character === "`") {
			quote = character;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			depth += 1;
			continue;
		}
		if (character === ")" || character === "]" || character === "}") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		if (character === ":" && depth === 0) return index;
	}
	return -1;
}

/** Parse top-level properties of a literal JS/Python object or options argument. */
function parseLiteralObjectProperties(raw: string): LiteralObjectProperty[] | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
	const parts = splitTopLevelLiteralComma(trimmed.slice(1, -1));
	if (!parts) return null;
	const properties: LiteralObjectProperty[] = [];
	for (const rawPart of parts) {
		const part = rawPart.trim();
		if (!part) continue;
		if (part.startsWith("...")) return null;
		const colon = topLevelLiteralColon(part);
		if (colon < 0) {
			if (!/^[A-Za-z_$][\w$]*$/.test(part)) return null;
			properties.push({ key: part, value: part });
			continue;
		}
		const keyRaw = part.slice(0, colon).trim();
		const key = simpleLiteral(keyRaw) ?? (/^[A-Za-z_$][\w$]*$/.test(keyRaw) ? keyRaw : null);
		if (key === null) return null;
		properties.push({ key, value: part.slice(colon + 1).trim() });
	}
	return properties;
}

/** Resolve a literal, simple-variable, or process.cwd() child cwd to an absolute path. */
function resolveJavaScriptSpawnCwd(
	raw: string,
	assignments: SimpleInterpreterAssignmentResolver,
	position: number,
	baseCwd: string | null | undefined,
): string | null | undefined {
	const trimmed = raw.trim();
	if (/^process\s*\.\s*cwd\s*\(\s*\)$/.test(trimmed)) {
		if (baseCwd === null) return null;
		return baseCwd === undefined ? undefined : path.resolve(baseCwd);
	}
	let literal = simpleLiteral(trimmed);
	if (literal === null && /^[A-Za-z_$][\w$]*$/.test(trimmed)) {
		literal = assignments.resolve(trimmed, position) ?? null;
	}
	if (literal === null || literal.length === 0) return null;
	if (path.isAbsolute(literal)) return path.resolve(literal);
	if (baseCwd === null || baseCwd === undefined) return null;
	return path.resolve(baseCwd, literal);
}

interface BunSpawnRequestParse {
	argv: string[] | null;
	cwd: string | null | undefined;
}

function parseBunSpawnRequest(
	raw: string,
	assignments: SimpleInterpreterAssignmentResolver,
	position: number,
	baseCwd: string | null | undefined,
): BunSpawnRequestParse | null {
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) return { argv: parseLiteralStringArray(trimmed), cwd: undefined };
	if (!trimmed.startsWith("{")) return null;
	const properties = parseLiteralObjectProperties(trimmed);
	if (!properties) return null;
	let argv: string[] | null = null;
	let cwd: string | null | undefined;
	for (const property of properties) {
		if (property.key === "cmd") argv = parseLiteralStringArray(property.value);
		else if (property.key === "cwd") {
			cwd = resolveJavaScriptSpawnCwd(property.value, assignments, position, baseCwd);
		}
	}
	return { argv, cwd };
}

function parseSpawnOptionsCwd(
	raw: string,
	assignments: SimpleInterpreterAssignmentResolver,
	position: number,
	baseCwd: string | null | undefined,
): string | null | undefined {
	const properties = parseLiteralObjectProperties(raw.trim());
	if (!properties) return null;
	for (const property of properties) {
		if (property.key === "cwd") {
			return resolveJavaScriptSpawnCwd(property.value, assignments, position, baseCwd);
		}
	}
	return undefined;
}

function parseLiteralStringArray(raw: string): string[] | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
	const inner = trimmed.slice(1, -1);
	const items: string[] = [];
	let cursor = 0;
	while (cursor < inner.length) {
		while (/[\s,]/.test(inner[cursor] ?? "")) cursor += 1;
		if (cursor >= inner.length) break;
		const argument = readArg(inner, cursor);
		if (!argument) return null;
		const literal = simpleLiteral(argument.raw);
		if (literal === null) return null;
		items.push(literal);
		cursor = argument.end;
	}
	return items;
}

/** pathlib methods that mutate the receiver path or its parent entry. */
const PYTHON_PATH_MUTATING_METHODS = new Set(
	"unlink rmdir mkdir chmod lchmod rename symlink_to hardlink_to".split(" "),
);

function pythonArgument(raw: string): { name: string | null; value: string } {
	const text = raw.trim();
	const match = /^([A-Za-z_]\w*)\s*=\s*(?!=)([\s\S]*)$/.exec(text);
	return match ? { name: match[1] ?? null, value: (match[2] ?? "").trim() } : { name: null, value: text };
}

function constantFlagExpressionWrites(raw: string): boolean | null {
	const text = raw.replace(/require\s*\(\s*["'](?:node:)?fs["']\s*\)/g, "fs");
	if (/\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(text)) return true;
	const identifiers = [...text.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)]
		.map(match => match[0])
		.filter(id => id !== "os" && id !== "posix" && id !== "fs" && id !== "constants");
	if (
		!identifiers.every(id =>
			/^O_(?:RDONLY|CLOEXEC|NOFOLLOW|DIRECTORY|NONBLOCK|SYNC|DSYNC|NOCTTY|NOATIME|LARGEFILE|PATH)$/.test(id),
		)
	)
		return null;
	const numbers = text.match(/0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+/g) ?? [];
	if (!numbers.every(number => Number(number) === 0)) return null;
	const leftover = text
		.replace(/[A-Za-z_][A-Za-z0-9_]*/g, "")
		.replace(/0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+/g, "")
		.replace(/[\s|&()+~.]/g, "");
	return leftover.length === 0 ? false : null;
}

function pythonOsOpenDetails(code: string, argAt: number): { path: string; writes: boolean | null } | null {
	let cursor = argAt;
	let positionalIndex = 0;
	let path: string | undefined;
	let flags: string | undefined;
	let unknown = false;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")") break;
		const argument = readArg(code, cursor);
		if (!argument) return null;
		const raw = argument.raw.trim();
		if (raw.startsWith("*") || raw.startsWith("**")) unknown = true;
		else {
			const keyword = pythonArgument(raw);
			if (keyword.name === "flags") {
				if (flags !== undefined) unknown = true;
				else flags = keyword.value;
			} else if (keyword.name === "path" || keyword.name === "file") {
				if (path !== undefined) unknown = true;
				else path = keyword.value;
			} else if (keyword.name === null) {
				if (positionalIndex === 0) {
					if (path !== undefined) unknown = true;
					else path = raw;
				} else if (positionalIndex === 1) {
					if (flags !== undefined) unknown = true;
					else flags = raw;
				}
			}
		}
		positionalIndex += 1;
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") break;
		return null;
	}
	if (path === undefined) return null;
	if (unknown || flags === undefined) return { path, writes: null };
	const flagsText = flags.trim();
	const constant = constantFlagExpressionWrites(flagsText);
	if (constant !== null) return { path, writes: constant };
	if (/^(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+)$/.test(flagsText)) {
		return { path, writes: Number(flagsText) !== 0 };
	}
	return { path, writes: null };
}

function pythonMemberReceiverName(code: string, dotIndex: number): string | null {
	let end = dotIndex - 1;
	while (end >= 0 && /\s/.test(code[end] ?? "")) end -= 1;
	const match = /([A-Za-z_]\w*)$/.exec(code.slice(0, end + 1));
	return match?.[1] ?? null;
}

/** Unknown receiver `.open(...)`: fail closed only when a write mode is present or a mode is unreadable. */
function pythonUnknownReceiverOpenWrites(code: string, callAt: number): boolean | null {
	let cursor = callAt + 1;
	let writeMode = false;
	let literalReadMode = false;
	let unreadableMode = false;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")" || cursor >= code.length) break;
		const argument = readArg(code, cursor);
		if (!argument) return null;
		const raw = argument.raw.trim();
		if (raw.startsWith("*") || raw.startsWith("**")) unreadableMode = true;
		else {
			const keyword = pythonArgument(raw);
			if (keyword.name === "mode") {
				const writes = modeWrites(keyword.value);
				if (writes === true) writeMode = true;
				else if (writes === null) unreadableMode = true;
				else literalReadMode = true;
			} else if (keyword.name === null) {
				const literal = simpleLiteral(raw);
				if (literal !== null) {
					if (/^[rwaxbt+]{1,4}$/.test(literal)) {
						if (/[wax+]/.test(literal)) writeMode = true;
						else literalReadMode = true;
					}
				} else {
					unreadableMode = true;
				}
			}
		}
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") cursor += 1;
		else if (code[cursor] !== ")") return null;
	}
	if (writeMode) return true;
	if (literalReadMode) return false;
	return unreadableMode ? null : false;
}

function pythonOpenDetails(code: string, argAt: number): { file: string; writes: boolean | null } | null {
	let cursor = argAt;
	let positionalIndex = 0;
	let file: string | undefined;
	let mode: string | undefined;
	let unknown = false;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")") break;
		const argument = readArg(code, cursor);
		if (!argument) return null;
		const raw = argument.raw.trim();
		if (raw.startsWith("*") || raw.startsWith("**")) unknown = true;
		else {
			const keyword = pythonArgument(raw);
			if (keyword.name === "mode") {
				if (mode !== undefined) unknown = true;
				else mode = keyword.value;
			} else if (keyword.name === "file" || keyword.name === "path") {
				if (file !== undefined) unknown = true;
				else file = keyword.value;
			} else if (keyword.name === null) {
				if (positionalIndex === 0) {
					if (file !== undefined) unknown = true;
					else file = raw;
				} else if (positionalIndex === 1) {
					if (mode !== undefined) unknown = true;
					else mode = raw;
				}
			}
		}
		positionalIndex += 1;
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") break;
		return null;
	}
	if (file === undefined) return null;
	return { file, writes: unknown ? null : modeWrites(mode) };
}

function nextCallArg(code: string, end: number): { raw: string; end: number } | null {
	let cursor = end;
	while (/\s/.test(code[cursor] ?? "")) cursor += 1;
	if (code[cursor] !== ",") return null;
	return readArg(code, cursor + 1);
}

function hasRecursiveOptionAfter(code: string, end: number): boolean {
	const second = nextCallArg(code, end);
	return second !== null && /\brecursive\s*:\s*true\b/.test(second.raw);
}

/** Whitespace or a backslash-newline may sit before an attribute (`shutil .copy`). */
function skipCallGap(code: string, index: number): number {
	let cursor = index;
	while (cursor < code.length) {
		const character = code[cursor] ?? "";
		if (/\s/.test(character)) {
			cursor += 1;
			continue;
		}
		if (character === "\\" && code[cursor + 1] === "\n") {
			cursor += 2;
			continue;
		}
		if (character === "\\" && code[cursor + 1] === "\r" && code[cursor + 2] === "\n") {
			cursor += 3;
			continue;
		}
		break;
	}
	return cursor;
}

const INTERPRETER_EXECUTABLE_MASK = "\u0001";

/** Offset-preserving view of interpreter code with comments and string literals masked out. */
function maskInterpreterExecutableCode(code: string, language: "py" | "js"): string {
	const masked: string[] = [];
	const appendMask = (start: number, end: number, maskCharacter: string, keepNewlines: boolean): void => {
		for (let cursor = start; cursor < end; cursor++) {
			const character = code[cursor]!;
			masked.push(keepNewlines && (character === "\n" || character === "\r") ? character : maskCharacter);
		}
	};
	let index = 0;
	while (index < code.length) {
		if (language === "js" && code[index] === "/" && code[index + 1] !== "/" && code[index + 1] !== "*") {
			const regexEnd = skipJavaScriptRegex(code, index);
			if (regexEnd !== undefined && regexEnd > index) {
				appendMask(index, regexEnd, INTERPRETER_EXECUTABLE_MASK, false);
				index = regexEnd;
				continue;
			}
		}
		if (language === "js" && code[index] === "`") {
			const template = readJavaScriptTemplate(code, index);
			if (template) {
				appendMask(index, template.end, INTERPRETER_EXECUTABLE_MASK, false);
				index = template.end;
				continue;
			}
		}
		const noiseEnd = skipNoise(code, index, language);
		if (noiseEnd !== index) {
			const isComment =
				(language === "py" && code[index] === "#") ||
				(language === "js" && code[index] === "/" && code[index + 1] === "/") ||
				(language === "js" && code[index] === "/" && code[index + 1] === "*");
			appendMask(index, noiseEnd, isComment ? " " : INTERPRETER_EXECUTABLE_MASK, isComment);
			index = noiseEnd;
			continue;
		}
		masked.push(code[index]!);
		index++;
	}
	return masked.join("");
}

interface SimpleInterpreterAssignmentEvent {
	name: string;
	position: number;
	literal: string | null;
	expression: string | null;
	blockEnd: number;
	shadowOnly?: boolean;
}

interface SimpleInterpreterAssignmentExpression {
	expression: string;
	position: number;
}

interface SimpleInterpreterAssignmentResolver {
	resolve(name: string, position: number): string | undefined;
	resolveExpression(name: string, position: number): SimpleInterpreterAssignmentExpression | undefined;
}

function maskedStatementRhs(code: string, masked: string, rhsStart: number): string {
	let end = rhsStart;
	while (end < masked.length && masked[end] !== "\n" && masked[end] !== ";") end++;
	while (end > rhsStart && /[ \t\r]/.test(masked[end - 1] ?? "")) end--;
	return code.slice(rhsStart, end).trim();
}

function parameterListParts(raw: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < raw.length; index++) {
		const character = raw[index]!;
		if (character === "(" || character === "[" || character === "{") depth += 1;
		else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
		else if (character === "," && depth === 0) {
			parts.push(raw.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(raw.slice(start));
	return parts;
}

function parameterNames(raw: string): string[] {
	const names: string[] = [];
	for (const part of parameterListParts(raw)) {
		const cleaned = part.trim().replace(/^(?:\.\.\.|\*+)/, "");
		const match = /^([A-Za-z_$][\w$]*)/.exec(cleaned);
		if (match?.[1]) names.push(match[1]);
	}
	return names;
}

interface PythonCodeLine {
	start: number;
	indent: number | null;
}

function pythonCodeLineIndex(lines: readonly PythonCodeLine[], position: number): number {
	let low = 0;
	let high = lines.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((lines[middle]?.start ?? 0) <= position) low = middle;
		else high = middle - 1;
	}
	return low;
}

/** Code lines with meaningful indentation, ignoring blank/comment/string lines and open-bracket continuations. */
function pythonCodeLines(code: string): { lines: PythonCodeLine[]; blockEnds: number[] } {
	const blanked: string[] = [];
	let index = 0;
	while (index < code.length) {
		const noiseEnd = skipNoise(code, index, "py");
		if (noiseEnd !== index) {
			for (let cursor = index; cursor < noiseEnd; cursor++) {
				const character = code[cursor]!;
				blanked.push(character === "\n" || character === "\r" ? character : " ");
			}
			index = noiseEnd;
			continue;
		}
		blanked.push(code[index]!);
		index++;
	}
	const lines: PythonCodeLine[] = [];
	let lineStart = 0;
	let bracketDepth = 0;
	let continued = false;
	while (lineStart <= blanked.length) {
		let lineEnd = lineStart;
		while (lineEnd < blanked.length && blanked[lineEnd] !== "\n") lineEnd++;
		let contentEnd = lineEnd;
		if (contentEnd > lineStart && blanked[contentEnd - 1] === "\r") contentEnd--;
		let indent = 0;
		while (
			lineStart + indent < contentEnd &&
			(blanked[lineStart + indent] === " " || blanked[lineStart + indent] === "\t")
		)
			indent++;
		const hasContent = lineStart + indent < contentEnd;
		lines.push({ start: lineStart, indent: hasContent && bracketDepth === 0 && !continued ? indent : null });
		let lastNonSpace = -1;
		for (let cursor = lineStart; cursor < contentEnd; cursor++) {
			const character = blanked[cursor]!;
			if (character !== " " && character !== "\t") lastNonSpace = cursor;
			if (character === "(" || character === "[" || character === "{") bracketDepth += 1;
			else if (character === ")" || character === "]" || character === "}") {
				bracketDepth = Math.max(0, bracketDepth - 1);
			}
		}
		continued = lastNonSpace >= lineStart && blanked[lastNonSpace] === "\\";
		if (lineEnd >= blanked.length) break;
		lineStart = lineEnd + 1;
	}
	const blockEnds: number[] = new Array<number>(lines.length).fill(code.length);
	const stack: number[] = [];
	for (let line = lines.length - 1; line >= 0; line--) {
		const indent = lines[line]?.indent;
		if (indent === null || indent === undefined) continue;
		while (stack.length > 0 && (lines[stack[stack.length - 1]!]?.indent ?? 0) >= indent) stack.pop();
		blockEnds[line] = stack.length > 0 ? (lines[stack[stack.length - 1]!]?.start ?? code.length) : code.length;
		stack.push(line);
	}
	return { lines, blockEnds };
}

function pythonParameterEvents(
	code: string,
	masked: string,
	lines: PythonCodeLine[],
	blockEnds: number[],
): SimpleInterpreterAssignmentEvent[] {
	const events: SimpleInterpreterAssignmentEvent[] = [];
	for (const match of masked.matchAll(/\bdef\s+[A-Za-z_]\w*\s*\(([^)]*)\)\s*(?:->[^:\n]+)?:/g)) {
		const params = parameterNames(match[1] ?? "");
		if (params.length === 0) continue;
		const defPosition = match.index ?? 0;
		const defLineIndex = pythonCodeLineIndex(lines, defPosition);
		const defLine = lines[defLineIndex];
		if (!defLine) continue;
		const defIndent = defLine.indent ?? /^[ \t]*/.exec(code.slice(defLine.start))?.[0].length ?? 0;
		let bodyLine = -1;
		for (let line = defLineIndex + 1; line < lines.length; line++) {
			const indent = lines[line]?.indent;
			if (indent === null || indent === undefined) continue;
			if (indent <= defIndent) break;
			bodyLine = line;
			break;
		}
		if (bodyLine < 0) continue;
		const blockEnd = blockEnds[bodyLine] ?? code.length;
		for (const name of params) {
			events.push({ name, position: defPosition, literal: null, expression: null, blockEnd, shadowOnly: true });
		}
	}
	return events;
}

interface CodeBraceScopeIndex {
	blockEndAt: number[];
	blockEndByOpen: number[];
}

function codeBraceScopeIndex(masked: string): CodeBraceScopeIndex {
	const blockEndByOpen = new Array<number>(masked.length).fill(masked.length);
	const stack: number[] = [];
	for (let index = 0; index < masked.length; index++) {
		const character = masked[index];
		if (character === "{") stack.push(index);
		else if (character === "}") {
			const open = stack.pop();
			if (open !== undefined) blockEndByOpen[open] = index;
		}
	}
	const blockEndAt = new Array<number>(masked.length).fill(masked.length);
	const active: number[] = [];
	for (let index = 0; index < masked.length; index++) {
		const character = masked[index];
		if (character === "}") active.pop();
		const open = active[active.length - 1];
		blockEndAt[index] = open === undefined ? masked.length : (blockEndByOpen[open] ?? masked.length);
		if (character === "{") active.push(index);
	}
	return { blockEndAt, blockEndByOpen };
}

function javascriptParameterEvents(masked: string, scopes: CodeBraceScopeIndex): SimpleInterpreterAssignmentEvent[] {
	const events: SimpleInterpreterAssignmentEvent[] = [];
	const addParams = (names: string[], position: number, bodyOpen: number): void => {
		const blockEnd = scopes.blockEndByOpen[bodyOpen] ?? masked.length;
		for (const name of names) {
			events.push({ name, position, literal: null, expression: null, blockEnd, shadowOnly: true });
		}
	};
	for (const match of masked.matchAll(/\bfunction\b\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?\(([^)]*)\)\s*\{/g)) {
		const bodyOpen = (match.index ?? 0) + match[0].lastIndexOf("{");
		addParams(parameterNames(match[1] ?? ""), match.index ?? 0, bodyOpen);
	}
	for (const match of masked.matchAll(/\(([^()]*)\)\s*=>\s*\{/g)) {
		const bodyOpen = (match.index ?? 0) + match[0].lastIndexOf("{");
		addParams(parameterNames(match[1] ?? ""), match.index ?? 0, bodyOpen);
	}
	for (const match of masked.matchAll(/([A-Za-z_$][\w$]*)\s*=>\s*\{/g)) {
		const bodyOpen = (match.index ?? 0) + match[0].lastIndexOf("{");
		addParams([match[1] ?? ""].filter(Boolean), match.index ?? 0, bodyOpen);
	}
	return events;
}

/** Resolve each use to the latest earlier assignment whose block still contains it. */
function collectSimpleInterpreterAssignments(code: string, language: "py" | "js"): SimpleInterpreterAssignmentResolver {
	const masked = maskInterpreterExecutableCode(code, language);
	const python = language === "py" ? pythonCodeLines(code) : undefined;
	const javascript = language === "js" ? codeBraceScopeIndex(masked) : undefined;
	const events: SimpleInterpreterAssignmentEvent[] = [];
	const pattern =
		language === "py"
			? /(?:^|[;\n])[ \t]*([A-Za-z_]\w*)[ \t]*((?:\*\*|\/\/|<<|>>|\+|-|\*|\/|%|&|\||\^)?)=(?!=)/g
			: /(?:^|[;\n])[ \t]*(?:(?:const|let|var)[ \t]+)?([A-Za-z_$][\w$]*)[ \t]*((?:\*\*|\/\/|<<|>>|\+|-|\*|\/|%|&|\||\^)?)=(?!=)/g;
	for (const match of masked.matchAll(pattern)) {
		const name = match[1];
		if (!name) continue;
		const operator = match[2];
		const namePosition = (match.index ?? 0) + match[0].lastIndexOf(name);
		const rhsStart = (match.index ?? 0) + match[0].length;
		const rhs = maskedStatementRhs(code, masked, rhsStart);
		const simpleAssignment = operator === undefined || operator === "";
		const literal = simpleAssignment ? simpleLiteral(rhs) : null;
		const expression = simpleAssignment && rhs.length > 0 ? rhs : null;
		let blockEnd = code.length;
		if (python) {
			const lineIndex = pythonCodeLineIndex(python.lines, namePosition);
			const indent = python.lines[lineIndex]?.indent;
			if (indent === null || indent === undefined) continue;
			blockEnd = python.blockEnds[lineIndex] ?? code.length;
		} else if (javascript) {
			blockEnd = javascript.blockEndAt[namePosition] ?? code.length;
		}
		events.push({ name, position: namePosition, literal, expression, blockEnd });
	}
	if (python) events.push(...pythonParameterEvents(code, masked, python.lines, python.blockEnds));
	else if (javascript) events.push(...javascriptParameterEvents(masked, javascript));
	events.sort((left, right) => left.position - right.position);
	const findEvent = (name: string, position: number): SimpleInterpreterAssignmentEvent | undefined => {
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index]!;
			if (event.position >= position) continue;
			if (event.name !== name) continue;
			if (position >= event.blockEnd) {
				if (event.shadowOnly) continue;
				return undefined;
			}
			return event;
		}
		return undefined;
	};
	return {
		resolve(name, position) {
			return findEvent(name, position)?.literal ?? undefined;
		},
		resolveExpression(name, position) {
			const event = findEvent(name, position);
			if (!event?.expression) return undefined;
			return { expression: event.expression, position: event.position };
		},
	};
}

type DestinationPathBase = { unknown: boolean; value: string };

const UNKNOWN_DESTINATION_PATH_BASE: DestinationPathBase = { unknown: true, value: "" };

type DestinationLiteralPart = { kind: "static" | "expression"; value: string };

interface DestinationCallExpression {
	callee: string;
	args: string[];
}

interface DestinationEvaluationContext {
	assignments: SimpleInterpreterAssignmentResolver;
	position: number;
	scriptDir?: string;
	resolving: Set<string>;
}

function destinationEvaluationContext(
	assignments: SimpleInterpreterAssignmentResolver,
	position: number,
	scriptDir?: string,
): DestinationEvaluationContext {
	return { assignments, position, scriptDir, resolving: new Set() };
}

function knownDestinationPathBase(value: string): DestinationPathBase {
	return { unknown: false, value };
}

function isGjcReferenceCharacter(value: string | undefined): boolean {
	return value !== undefined && /[A-Za-z0-9_.\-/$~{}]/.test(value);
}

function appendDestinationPathBase(base: DestinationPathBase, value: string, separator: "/" | ""): DestinationPathBase {
	if (base.unknown) return base;
	if (separator === "") return knownDestinationPathBase(base.value + value);
	if (!base.value) return knownDestinationPathBase(value);
	if (!value) return base;
	const trimmed = base.value.replace(/\/+$/, "");
	if (value.startsWith("/")) return knownDestinationPathBase(`${trimmed}${value}`);
	return knownDestinationPathBase(`${trimmed}/${value}`);
}

function isKnownDestinationCwdExpression(text: string): boolean {
	const compact = text.replace(/\s+/g, "");
	return /^(?:process\.cwd|os\.getcwd|pathlib\.Path\.cwd|Path\.cwd)\(\)$/.test(compact);
}

function isKnownDestinationScriptDirExpression(text: string): boolean {
	const compact = text.replace(/\s+/g, "");
	return (
		compact === "__dirname" ||
		compact === "import.meta.dir" ||
		compact === "import.meta.dirname" ||
		compact === "os.path.dirname(__file__)" ||
		compact === "posixpath.dirname(__file__)" ||
		compact === "Path(__file__).parent" ||
		compact === "pathlib.Path(__file__).parent"
	);
}

const DESTINATION_PATH_JOIN_METHODS = new Set(["join", "resolve", "normalize", "abspath", "realpath", "normpath"]);
const DESTINATION_PATH_JOIN_MODULE_RE =
	/^(?:(?:os\.)?path|posixpath|path\.(?:posix|win32)|require\(["'](?:node:)?path["']\))$/;

/** Only path-composing helpers keep an expression anchored; other calls (tmpdir, mkdtemp, argv, ...) are unknown bases. */
function isKnownDestinationJoinCallee(callee: string): boolean {
	const compact = callee.replace(/\s+/g, "");
	if (compact === "Path" || compact === "pathlib.Path") return true;
	const lastDot = compact.lastIndexOf(".");
	if (lastDot <= 0) return false;
	const prefix = compact.slice(0, lastDot);
	const method = compact.slice(lastDot + 1);
	return DESTINATION_PATH_JOIN_METHODS.has(method) && DESTINATION_PATH_JOIN_MODULE_RE.test(prefix);
}

function destinationQuotedEnd(text: string, index: number): number {
	const quote = text[index];
	if (quote === undefined) return index + 1;
	if (quote === "`") {
		const template = readJavaScriptTemplate(text, index);
		return template ? template.end : text.length;
	}
	const triple = quote === "'" || quote === '"' ? quote.repeat(3) : undefined;
	if (triple && text.startsWith(triple, index)) {
		let cursor = index + 3;
		while (cursor < text.length) {
			if (text[cursor] === "\\") {
				cursor += 2;
				continue;
			}
			if (text.startsWith(triple, cursor)) return cursor + 3;
			cursor += 1;
		}
		return text.length;
	}
	let cursor = index + 1;
	while (cursor < text.length) {
		if (text[cursor] === "\\") {
			cursor += 2;
			continue;
		}
		if (text[cursor] === quote) return cursor + 1;
		cursor += 1;
	}
	return text.length;
}

function stripDestinationOuterParens(text: string): string {
	let value = text.trim();
	while (value.startsWith("(") && value.endsWith(")")) {
		let cursor = 1;
		let depth = 1;
		let closesAtEnd = false;
		while (cursor < value.length && depth > 0) {
			const ch = value[cursor]!;
			if (ch === "'" || ch === '"' || ch === "`") {
				cursor = destinationQuotedEnd(value, cursor);
				continue;
			}
			if (ch === "(") depth += 1;
			else if (ch === ")") {
				depth -= 1;
				if (depth === 0) {
					closesAtEnd = cursor === value.length - 1;
					break;
				}
			}
			cursor += 1;
		}
		if (!closesAtEnd) break;
		value = value.slice(1, -1).trim();
	}
	return value;
}

function splitTopLevelDestinationExpression(text: string, operator: "+" | "/"): string[] {
	const parts: string[] = [];
	let start = 0;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let index = 0;
	while (index < text.length) {
		const ch = text[index]!;
		if (ch === "'" || ch === '"' || ch === "`") {
			index = destinationQuotedEnd(text, index);
			continue;
		}
		if (ch === "(") paren += 1;
		else if (ch === ")") paren = Math.max(0, paren - 1);
		else if (ch === "[") bracket += 1;
		else if (ch === "]") bracket = Math.max(0, bracket - 1);
		else if (ch === "{") brace += 1;
		else if (ch === "}") brace = Math.max(0, brace - 1);
		if (paren === 0 && bracket === 0 && brace === 0) {
			if (
				operator === "+" &&
				ch === "+" &&
				text[index - 1] !== "+" &&
				text[index + 1] !== "+" &&
				text[index + 1] !== "="
			) {
				parts.push(text.slice(start, index));
				start = index + 1;
				index += 1;
				continue;
			}
			if (
				operator === "/" &&
				ch === "/" &&
				text[index - 1] !== "/" &&
				text[index + 1] !== "/" &&
				text[index + 1] !== "*" &&
				text[index + 1] !== "="
			) {
				parts.push(text.slice(start, index));
				start = index + 1;
				index += 1;
				continue;
			}
		}
		index += 1;
	}
	parts.push(text.slice(start));
	return parts.map(part => part.trim()).filter(part => part.length > 0);
}

function destinationQuotedLiteralContent(text: string): string | null {
	const literal = simpleLiteral(text);
	if (literal !== null) return literal;
	const trimmed = text.trim();
	const match = /^[rRuU]('''|"""|'|")/.exec(trimmed);
	if (!match) return null;
	const quote = match[1]!;
	if (!trimmed.endsWith(quote) || trimmed.length < 1 + quote.length * 2) return null;
	const body = trimmed.slice(1 + quote.length, -quote.length);
	return /[\\\n]/.test(body) ? null : body;
}

function addDestinationLiteralReferences(
	content: string,
	base: DestinationPathBase,
	separator: "/" | "",
	targets: ExtractedTargets,
): DestinationPathBase {
	if (base.unknown) return base;
	if (content.includes(".gjc")) {
		const referencePattern = /(?:^|[^A-Za-z0-9_.-])\.gjc(?=$|[^A-Za-z0-9_.-])/g;
		for (const match of content.matchAll(referencePattern)) {
			const at = (match.index ?? 0) + match[0].lastIndexOf(".gjc");
			let end = at + ".gjc".length;
			while (end < content.length && isGjcReferenceCharacter(content[end])) end += 1;
			const combined = appendDestinationPathBase(base, content.slice(0, end), separator);
			if (!combined.unknown && combined.value.trim()) addPathReference(targets, combined.value.trim());
		}
	}
	return appendDestinationPathBase(base, content, separator);
}

function parseDestinationCallExpression(text: string): DestinationCallExpression | null {
	let index = 0;
	let finalOpen = -1;
	let finalClose = -1;
	while (index < text.length) {
		const ch = text[index]!;
		if (ch === "'" || ch === '"' || ch === "`") {
			index = destinationQuotedEnd(text, index);
			continue;
		}
		if (ch === "(") {
			let cursor = index + 1;
			let depth = 1;
			while (cursor < text.length && depth > 0) {
				const inner = text[cursor]!;
				if (inner === "'" || inner === '"' || inner === "`") {
					cursor = destinationQuotedEnd(text, cursor);
					continue;
				}
				if (inner === "(") depth += 1;
				else if (inner === ")") depth -= 1;
				cursor += 1;
			}
			if (depth !== 0) return null;
			const close = cursor - 1;
			if (text.slice(close + 1).trim().length === 0) {
				finalOpen = index;
				finalClose = close;
				break;
			}
			index = cursor;
			continue;
		}
		index += 1;
	}
	if (finalOpen <= 0 || finalClose < 0) return null;
	const callee = text.slice(0, finalOpen).trim();
	if (!callee || !/[A-Za-z0-9_$)\]]$/.test(callee)) return null;
	const args: string[] = [];
	let cursor = finalOpen + 1;
	while (cursor < finalClose) {
		while (/\s/.test(text[cursor] ?? "")) cursor += 1;
		if (cursor >= finalClose) break;
		const argument = readArg(text, cursor);
		if (!argument) return null;
		args.push(argument.raw);
		cursor = argument.end;
		while (/\s/.test(text[cursor] ?? "")) cursor += 1;
		if (text[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (cursor === finalClose) break;
		return null;
	}
	return { callee, args };
}

function parseBacktickDestinationTemplate(text: string): DestinationLiteralPart[] | null {
	if (!text.startsWith("`")) return null;
	const template = readJavaScriptTemplate(text, 0);
	if (!template || template.end !== text.length) return null;
	const parts: DestinationLiteralPart[] = [];
	const end = text.length - 1;
	let cursor = 1;
	let staticStart = 1;
	while (cursor < end) {
		const ch = text[cursor]!;
		if (ch === "\\") {
			cursor += 2;
			continue;
		}
		if (text.startsWith("${", cursor)) {
			if (cursor > staticStart) parts.push({ kind: "static", value: text.slice(staticStart, cursor) });
			let expressionEnd = cursor + 2;
			let braces = 1;
			while (expressionEnd < end && braces > 0) {
				const inner = text[expressionEnd]!;
				if (inner === "'" || inner === '"' || inner === "`") {
					expressionEnd = destinationQuotedEnd(text, expressionEnd);
					continue;
				}
				if (inner === "{") braces += 1;
				else if (inner === "}") {
					braces -= 1;
					if (braces === 0) break;
				}
				expressionEnd += 1;
			}
			if (braces !== 0) return null;
			parts.push({ kind: "expression", value: text.slice(cursor + 2, expressionEnd) });
			cursor = expressionEnd + 1;
			staticStart = cursor;
			continue;
		}
		cursor += 1;
	}
	if (cursor > staticStart) parts.push({ kind: "static", value: text.slice(staticStart, cursor) });
	return parts;
}

function stripPythonFStringExpression(value: string): string {
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	for (let index = 0; index < value.length; index++) {
		const ch = value[index]!;
		if (ch === "'" || ch === '"') {
			index = destinationQuotedEnd(value, index) - 1;
			continue;
		}
		if (ch === "(") paren += 1;
		else if (ch === ")") paren = Math.max(0, paren - 1);
		else if (ch === "[") bracket += 1;
		else if (ch === "]") bracket = Math.max(0, bracket - 1);
		else if (ch === "{") brace += 1;
		else if (ch === "}") brace = Math.max(0, brace - 1);
		if (paren === 0 && bracket === 0 && brace === 0) {
			if (ch === ":" || (ch === "!" && value[index + 1] !== "=")) return value.slice(0, index).trim();
		}
	}
	return value.trim();
}

function parsePythonFStringParts(text: string): DestinationLiteralPart[] | null {
	const match = /^(?:[rR]?[fF]|[fF][rR])('''|"""|'|")/.exec(text);
	if (!match) return null;
	const quote = match[1]!;
	const openLength = match[0].length;
	if (!text.endsWith(quote) || text.length < openLength + quote.length) return null;
	const body = text.slice(openLength, text.length - quote.length);
	const parts: DestinationLiteralPart[] = [];
	let staticText = "";
	const pushStatic = (): void => {
		if (staticText.length > 0) {
			parts.push({ kind: "static", value: staticText });
			staticText = "";
		}
	};
	let cursor = 0;
	while (cursor < body.length) {
		const ch = body[cursor]!;
		if (ch === "{" && body[cursor + 1] === "{") {
			staticText += "{";
			cursor += 2;
			continue;
		}
		if (ch === "}" && body[cursor + 1] === "}") {
			staticText += "}";
			cursor += 2;
			continue;
		}
		if (ch === "{") {
			pushStatic();
			let expressionEnd = cursor + 1;
			let braces = 1;
			while (expressionEnd < body.length && braces > 0) {
				const inner = body[expressionEnd]!;
				if (inner === "'" || inner === '"') {
					expressionEnd = destinationQuotedEnd(body, expressionEnd);
					continue;
				}
				if (inner === "{") braces += 1;
				else if (inner === "}") {
					braces -= 1;
					if (braces === 0) break;
				}
				expressionEnd += 1;
			}
			if (braces !== 0) return null;
			parts.push({
				kind: "expression",
				value: stripPythonFStringExpression(body.slice(cursor + 1, expressionEnd)),
			});
			cursor = expressionEnd + 1;
			continue;
		}
		if (ch === "\\") {
			staticText += body.slice(cursor, cursor + 2);
			cursor += 2;
			continue;
		}
		staticText += ch;
		cursor += 1;
	}
	pushStatic();
	return parts;
}

function evaluateDestinationLiteralParts(
	parts: readonly DestinationLiteralPart[],
	base: DestinationPathBase,
	separator: "/" | "",
	targets: ExtractedTargets,
	context: DestinationEvaluationContext,
): DestinationPathBase {
	let current = base;
	let nextSeparator = separator;
	for (const part of parts) {
		if (part.kind === "static") {
			current = addDestinationLiteralReferences(part.value, current, nextSeparator, targets);
		} else {
			current = evaluateDestinationExpression(part.value, current, targets, nextSeparator, context);
		}
		nextSeparator = "";
	}
	return current;
}

function stripDestinationArgumentName(raw: string): string {
	const text = raw.trim();
	const match = /^([A-Za-z_]\w*)\s*=(?!=)([\s\S]*)$/.exec(text);
	return match ? (match[2] ?? "").trim() : text;
}

function evaluateDestinationCall(
	call: DestinationCallExpression,
	base: DestinationPathBase,
	separator: "/" | "",
	targets: ExtractedTargets,
	context: DestinationEvaluationContext,
): DestinationPathBase {
	if (!isKnownDestinationJoinCallee(call.callee)) return UNKNOWN_DESTINATION_PATH_BASE;
	let current = base;
	let nextSeparator = separator;
	for (const rawArgument of call.args) {
		if (current.unknown) break;
		current = evaluateDestinationExpression(
			stripDestinationArgumentName(rawArgument),
			current,
			targets,
			nextSeparator,
			context,
		);
		nextSeparator = "/";
	}
	return current;
}

function resolveDestinationIdentifier(
	name: string,
	base: DestinationPathBase,
	separator: "/" | "",
	context: DestinationEvaluationContext,
): DestinationPathBase {
	if (context.resolving.has(name)) return UNKNOWN_DESTINATION_PATH_BASE;
	const resolution = context.assignments.resolveExpression(name, context.position);
	if (!resolution) return UNKNOWN_DESTINATION_PATH_BASE;
	context.resolving.add(name);
	try {
		const value = evaluateDestinationExpression(
			resolution.expression,
			knownDestinationPathBase(""),
			{ paths: [], unknown: false },
			"",
			{
				assignments: context.assignments,
				position: resolution.position,
				scriptDir: context.scriptDir,
				resolving: context.resolving,
			},
		);
		if (value.unknown) return UNKNOWN_DESTINATION_PATH_BASE;
		return appendDestinationPathBase(base, value.value, separator);
	} finally {
		context.resolving.delete(name);
	}
}

function evaluateDestinationExpression(
	raw: string,
	base: DestinationPathBase,
	targets: ExtractedTargets,
	separator: "/" | "",
	context: DestinationEvaluationContext,
): DestinationPathBase {
	const text = stripDestinationOuterParens(raw.trim());
	if (!text) return base;
	if (text.startsWith("`")) {
		const parts = parseBacktickDestinationTemplate(text);
		if (parts) return evaluateDestinationLiteralParts(parts, base, separator, targets, context);
	}
	const fstringParts = parsePythonFStringParts(text);
	if (fstringParts) return evaluateDestinationLiteralParts(fstringParts, base, separator, targets, context);
	if (isKnownDestinationCwdExpression(text)) return knownDestinationPathBase("");
	if (isKnownDestinationScriptDirExpression(text)) {
		return context.scriptDir ? knownDestinationPathBase(context.scriptDir) : UNKNOWN_DESTINATION_PATH_BASE;
	}
	const literal = destinationQuotedLiteralContent(text);
	if (literal !== null) return addDestinationLiteralReferences(literal, base, separator, targets);
	const plusParts = splitTopLevelDestinationExpression(text, "+");
	if (plusParts.length > 1) {
		let current = base;
		let nextSeparator = separator;
		for (const part of plusParts) {
			current = evaluateDestinationExpression(part, current, targets, nextSeparator, context);
			nextSeparator = "";
		}
		return current;
	}
	const slashParts = splitTopLevelDestinationExpression(text, "/");
	if (slashParts.length > 1) {
		let current = base;
		let nextSeparator = separator;
		for (const part of slashParts) {
			current = evaluateDestinationExpression(part, current, targets, nextSeparator, context);
			nextSeparator = "/";
		}
		return current;
	}
	const call = parseDestinationCallExpression(text);
	if (call) return evaluateDestinationCall(call, base, separator, targets, context);
	if (/^[A-Za-z_$][\w$]*$/.test(text)) {
		return resolveDestinationIdentifier(text, base, separator, context);
	}
	return UNKNOWN_DESTINATION_PATH_BASE;
}

function addDestinationGjcReferences(
	raw: string | undefined,
	targets: ExtractedTargets,
	context: DestinationEvaluationContext,
): void {
	if (raw === undefined || !raw.includes(".gjc")) return;
	evaluateDestinationExpression(raw, knownDestinationPathBase(""), targets, "", context);
}

function addDestinationGjcReferencesForPathParts(
	parts: readonly string[],
	targets: ExtractedTargets,
	context: DestinationEvaluationContext,
): void {
	if (!parts.some(part => part.includes(".gjc"))) return;
	let base = knownDestinationPathBase("");
	let separator: "/" | "" = "";
	for (const part of parts) {
		const raw = part.trim();
		if (!raw) continue;
		base = evaluateDestinationExpression(raw, base, targets, separator, context);
		separator = "/";
	}
}

function literalWrite(
	targets: ExtractedTargets,
	raw: string | undefined,
	write: boolean | null,
	assignments: SimpleInterpreterAssignmentResolver,
	position: number,
	scriptDir?: string,
	onWrite?: (raw: string | undefined, position: number) => void,
	relativeBase?: string,
): void {
	if (write === false) return;
	if (onWrite) onWrite(raw, position);
	targets.explicitMutation = true;
	const context = destinationEvaluationContext(assignments, position, scriptDir);
	addDestinationGjcReferences(raw, targets, context);
	let literal = raw === undefined ? null : simpleLiteral(raw);
	if (literal === null && raw !== undefined) {
		const identifier = raw.trim();
		if (/^[A-Za-z_$][\w$]*$/.test(identifier)) {
			literal = assignments.resolve(identifier, position) ?? null;
			if (literal === null) {
				const resolved = evaluateDestinationExpression(
					identifier,
					knownDestinationPathBase(""),
					targets,
					"",
					context,
				);
				if (!resolved.unknown && resolved.value.length > 0) {
					if (write === null) targets.unknown = true;
					else addPath(targets, applyScriptCwdBase(resolved.value, relativeBase));
					return;
				}
			}
		} else if (!raw.includes(".gjc")) {
			const resolved = evaluateDestinationExpression(
				raw,
				knownDestinationPathBase(""),
				{ paths: [], unknown: false },
				"",
				context,
			);
			if (!resolved.unknown && resolved.value.replace(/\\/g, "/").split("/").includes(".gjc")) {
				if (write === null) targets.unknown = true;
				else addPath(targets, applyScriptCwdBase(resolved.value, relativeBase));
				return;
			}
		}
	}
	if (write === null || literal === null || literal.length === 0) {
		targets.unknown = true;
		return;
	}
	addPath(targets, applyScriptCwdBase(literal, relativeBase));
}

/** Arguments of one Path() call, through its own closing parenthesis. */
function readPathConstructor(code: string, argAt: number): { parts: string[]; after: number } | null {
	let cursor = argAt;
	const parts: string[] = [];
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")") return { parts, after: cursor + 1 };
		const argument = readArg(code, cursor);
		if (!argument) return null;
		parts.push(argument.raw);
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") return { parts, after: cursor + 1 };
		return null;
	}
	return null;
}

/** pathlib keeps the last absolute segment. A non-literal segment resolves through this script's known bases. */
function literalPathReceiver(
	parts: string[],
	targets: ExtractedTargets,
	context: DestinationEvaluationContext,
): string | null {
	if (parts.length === 0) return ".";
	let joined = "";
	for (const part of parts) {
		let literal = simpleLiteral(part);
		if (literal === null) {
			const evaluated = evaluateDestinationExpression(part, knownDestinationPathBase(""), targets, "", context);
			if (evaluated.unknown) return null;
			literal = evaluated.value;
		}
		if (path.isAbsolute(literal)) joined = literal;
		else joined = joined ? path.join(joined, literal) : literal;
	}
	return joined.length === 0 ? "." : joined;
}

function jsModeValueWrites(raw: string): boolean | null {
	const literal = simpleLiteral(raw);
	if (literal !== null) return /[wax+]/.test(literal);
	const cleaned = raw
		.trim()
		.replace(/^\(([\s\S]*)\)$/, "$1")
		.trim();
	const constant = constantFlagExpressionWrites(cleaned);
	if (constant !== null) return constant;
	if (/^(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|\d+)$/.test(cleaned)) {
		return Number(cleaned) !== 0;
	}
	return null;
}

function jsOpenModeWrites(code: string, first: { raw: string; end: number }): boolean | null {
	let cursor = first.end;
	while (/\s/.test(code[cursor] ?? "")) cursor += 1;
	if (code[cursor] !== ",") return false;
	const argument = readArg(code, cursor + 1);
	if (!argument) return false;
	const raw = argument.raw.trim();
	if (raw.startsWith("{") && raw.endsWith("}")) {
		let writes = false;
		let unknown = false;
		for (const property of raw.slice(1, -1).matchAll(/([A-Za-z_$][\w$]*)\s*:\s*([^,}]+)/g)) {
			const name = property[1] ?? "";
			const value = (property[2] ?? "").trim();
			if (name === "flags") {
				const parsed = jsModeValueWrites(value);
				if (parsed === null) unknown = true;
				else if (parsed) writes = true;
			} else if (name === "mode") {
				const literal = simpleLiteral(value);
				if (literal !== null) {
					if (/[wax+]/.test(literal)) writes = true;
				} else if (!/^(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|\d+)$/.test(value)) unknown = true;
			} else if (name === "write" || name === "append" || name === "create" || name === "truncate") {
				if (value === "true") writes = true;
				else if (value !== "false") unknown = true;
			}
		}
		if (unknown && !writes) return null;
		return writes;
	}
	return jsModeValueWrites(raw);
}

/** `Path.open()` defaults to read mode; a dynamic mode cannot be proven read-only. */
function pathlibOpenModeWrites(code: string, methodAt: number): boolean | null {
	const call = /^\s*\.\s*open\s*\(/.exec(code.slice(methodAt));
	if (!call) return false;
	let cursor = methodAt + call[0].length;
	let mode: string | undefined;
	let modeSeen = false;
	let unknownMode = false;
	let positionalIndex = 0;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")") break;
		const argument = readArg(code, cursor);
		if (!argument) return null;
		const raw = argument.raw.trim();
		if (raw.startsWith("*") || raw.startsWith("**")) {
			unknownMode = true;
		} else {
			const keyword = /^([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(raw);
			if (keyword?.[1] === "mode") {
				if (modeSeen) unknownMode = true;
				else {
					mode = keyword[2];
					modeSeen = true;
				}
			} else if (!keyword && positionalIndex === 0) {
				if (modeSeen) unknownMode = true;
				else {
					mode = raw;
					modeSeen = true;
				}
			}
		}
		positionalIndex += 1;
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") cursor += 1;
		else if (code[cursor] !== ")") return null;
	}
	return unknownMode ? null : modeWrites(mode);
}

type PythonFileImportModule = "os" | "shutil" | "pathlib" | "io" | "codecs";

interface PythonFileImportAliases {
	direct: Map<string, { module: PythonFileImportModule; name: string }>;
	modules: Map<string, PythonFileImportModule>;
	star: Set<PythonFileImportModule>;
}

/** Track imported filesystem mutator and module aliases so direct spellings are not required. */
function collectPythonFileImportAliases(code: string): PythonFileImportAliases {
	let sanitized = "";
	for (let index = 0; index < code.length; ) {
		const next = skipNoise(code, index, "py");
		if (next !== index) {
			sanitized += code.slice(index, next).replace(/[^\n]/g, " ");
			index = next;
		} else {
			sanitized += code[index];
			index += 1;
		}
	}
	sanitized = sanitized.replace(/\\\r?\n/g, " ");
	const direct = new Map<string, { module: PythonFileImportModule; name: string }>();
	const modules = new Map<string, PythonFileImportModule>();
	const star = new Set<PythonFileImportModule>();
	const known = (value: string): PythonFileImportModule | undefined => {
		// CPython exposes the POSIX filesystem primitives through both `os` and `posix`.
		const normalized = value === "posix" ? "os" : value;
		return normalized === "os" ||
			normalized === "shutil" ||
			normalized === "pathlib" ||
			normalized === "io" ||
			normalized === "codecs"
			? normalized
			: undefined;
	};
	for (const statement of sanitized.matchAll(/(?:^|[;\n])\s*import\s+([^\n;]+)/g)) {
		for (const item of (statement[1] ?? "").split(",")) {
			const match = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item);
			const module = match ? known(match[1] ?? "") : undefined;
			if (!module) continue;
			modules.set(match![2] ?? match![1]!, module);
		}
	}
	for (const statement of sanitized.matchAll(
		/(?:^|[;\n])\s*from\s+(os|posix|shutil|pathlib)\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g,
	)) {
		const module = known(statement[1] ?? "") as PythonFileImportModule;
		for (const rawItem of (statement[2] ?? statement[3] ?? "").split(",")) {
			const item = rawItem.trim();
			if (!item) continue;
			if (item === "*") {
				star.add(module);
				continue;
			}
			const match = /^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(item);
			if (!match) continue;
			const imported = match[1]!;
			direct.set(match[2] ?? imported, { module, name: imported });
		}
	}
	for (const statement of sanitized.matchAll(/(?:^|[;\n])[ \t]*([A-Za-z_]\w*)[ \t]*=(?!=)[ \t]*([^\n;]+)/g)) {
		const local = statement[1];
		const rhs = (statement[2] ?? "").trim();
		if (!local) continue;
		const value = /^([A-Za-z_]\w*)(?:[ \t]*\.[ \t]*([A-Za-z_]\w*))?$/.exec(rhs);
		if (!value) continue;
		const root = value[1] ?? "";
		const member = value[2];
		const module = modules.get(root) ?? known(root);
		if (!module) continue;
		if (member) direct.set(local, { module, name: member });
		else modules.set(local, module);
	}
	return { direct, modules, star };
}

/** Text of the primary/postfix expression immediately left of an attribute dot. */
function interpreterReceiverExpression(code: string, masked: string, dotIndex: number): string | null {
	let end = dotIndex - 1;
	while (end >= 0 && /[ \t]/.test(code[end] ?? "")) end -= 1;
	if (end < 0) return null;
	let start = end;
	let depth = 0;
	let cursor = end;
	while (cursor >= 0) {
		const character = masked[cursor]!;
		if (character === ")" || character === "]" || character === "}") {
			depth += 1;
			start = cursor;
			cursor -= 1;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			if (depth > 0) {
				depth -= 1;
				start = cursor;
				cursor -= 1;
				continue;
			}
			break;
		}
		if (depth > 0) {
			start = cursor;
			cursor -= 1;
			continue;
		}
		if (/[A-Za-z0-9_$.\u0001]/.test(character)) {
			start = cursor;
			cursor -= 1;
			continue;
		}
		break;
	}
	const raw = code.slice(start, end + 1).trim();
	return raw.length > 0 ? raw : null;
}

interface PythonSysPathAnalysis {
	/** Literal `sys.path.insert(0, ...)` entries, in effective front-insertion order. */
	front: Array<string | null>;
	/** Literal `sys.path.append/extend` entries and non-front insert candidates. */
	append: Array<string | null>;
	/** A non-literal insert position cannot be ordered; scan every candidate root. */
	nonFrontInsert: boolean;
	unresolved: boolean;
}

function parsePythonLiteralStringSequence(raw: string): string[] | null {
	const trimmed = raw.trim();
	const open = trimmed[0];
	const close = trimmed.at(-1);
	if (!((open === "[" && close === "]") || (open === "(" && close === ")"))) return null;
	const inner = trimmed.slice(1, -1);
	const items: string[] = [];
	let cursor = 0;
	while (cursor < inner.length) {
		while (cursor < inner.length && /\s/.test(inner[cursor] ?? "")) cursor++;
		if (cursor >= inner.length) break;
		if (inner[cursor] === ",") {
			cursor++;
			continue;
		}
		const arg = readArg(inner, cursor);
		if (!arg) return null;
		const literal = simpleLiteral(arg.raw);
		if (literal === null) return null;
		items.push(literal);
		cursor = arg.end;
		while (cursor < inner.length && /\s/.test(inner[cursor] ?? "")) cursor++;
		if (cursor < inner.length) {
			if (inner[cursor] === ",") {
				cursor++;
				continue;
			}
			return null;
		}
	}
	return items;
}

function analyzePythonSysPath(code: string, scriptDir?: string): PythonSysPathAnalysis {
	const masked = maskInterpreterExecutableCode(code, "py");
	const assignments = collectSimpleInterpreterAssignments(code, "py");
	const front: Array<string | null> = [];
	const append: Array<string | null> = [];
	let nonFrontInsert = false;
	let unresolved = false;
	const evaluate = (raw: string, position: number): string | null => {
		if (!raw.trim()) return null;
		const context = destinationEvaluationContext(assignments, position, scriptDir);
		const evaluated = evaluateDestinationExpression(
			raw,
			knownDestinationPathBase(""),
			{ paths: [], unknown: false },
			"",
			context,
		);
		if (evaluated.unknown) return null;
		const value = evaluated.value.trim();
		return value.length > 0 ? value : null;
	};
	const appendEvaluated = (raw: string, position: number): void => {
		const value = evaluate(raw, position);
		if (value === null) {
			unresolved = true;
			append.push(null);
		} else append.push(value);
	};
	const mutators = new Set([
		"pop",
		"remove",
		"clear",
		"sort",
		"reverse",
		"__setitem__",
		"__delitem__",
		"__iadd__",
		"__imul__",
	]);
	for (const match of masked.matchAll(/\bsys\s*\.\s*path\b/g)) {
		const matchStart = match.index ?? 0;
		const before = masked[matchStart - 1];
		if (before !== undefined && (/[\w$]/.test(before) || before === ".")) continue;
		let cursor = skipCallGap(code, matchStart + match[0].length);
		if (code[cursor] === ".") {
			const methodStart = skipCallGap(code, cursor + 1);
			const methodMatch = /^[A-Za-z_]\w*/.exec(code.slice(methodStart));
			if (!methodMatch) {
				unresolved = true;
				continue;
			}
			const method = methodMatch[0];
			const afterMethod = skipCallGap(code, methodStart + method.length);
			if (method === "insert" || method === "append" || method === "extend") {
				if (code[afterMethod] !== "(") {
					unresolved = true;
					continue;
				}
				if (method === "append") {
					const arg = readArg(code, afterMethod + 1);
					if (!arg) {
						unresolved = true;
						append.push(null);
					} else appendEvaluated(arg.raw, afterMethod);
				} else if (method === "insert") {
					const first = readArg(code, afterMethod + 1);
					const second = first ? nextCallArg(code, first.end) : null;
					if (!first || !second) {
						unresolved = true;
						append.push(null);
						continue;
					}
					const frontInsert = first.raw.trim() === "0";
					if (!frontInsert) nonFrontInsert = true;
					const value = evaluate(second.raw, afterMethod);
					if (value === null) {
						unresolved = true;
						if (frontInsert) front.unshift(null);
						else append.push(null);
					} else if (frontInsert) {
						front.unshift(value);
					} else append.push(value);
				} else {
					const arg = readArg(code, afterMethod + 1);
					if (!arg) {
						unresolved = true;
						append.push(null);
						continue;
					}
					const items = parsePythonLiteralStringSequence(arg.raw);
					if (items === null) {
						unresolved = true;
						append.push(null);
						continue;
					}
					append.push(...items);
				}
				continue;
			}
			if (mutators.has(method)) unresolved = true;
			continue;
		}
		if (code[cursor] === "[") {
			let depth = 1;
			let scan = cursor + 1;
			while (scan < code.length && depth > 0) {
				const character = code[scan]!;
				if (character === "'" || character === '"') {
					scan = destinationQuotedEnd(code, scan);
					continue;
				}
				if (character === "[") depth++;
				else if (character === "]") depth--;
				scan++;
			}
			cursor = skipCallGap(code, scan);
		}
		if (code[cursor] === "=" && code[cursor + 1] !== "=") unresolved = true;
		else if ((code[cursor] === "+" || code[cursor] === "*") && code[cursor + 1] === "=") unresolved = true;
	}
	return { front, append, nonFrontInsert, unresolved };
}

interface PythonGlobCallFact {
	start: number;
	end: number;
	reference: string;
}

interface PythonGlobBinding {
	name: string;
	start: number;
	end: number;
	position: number;
	refs: string[];
}

interface PythonGlobWriteTaint {
	refsForDestination: (raw: string | undefined, position: number) => string[];
}

function pythonGlobModuleAliases(code: string): Set<string> {
	const aliases = new Set<string>(["glob"]);
	for (const statement of maskedInterpreterCode(code).matchAll(/\bimport\s+([^\n;]+)/g)) {
		for (const rawItem of (statement[1] ?? "").split(",")) {
			const item = rawItem.trim();
			const match = /^glob(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(item);
			if (match?.[1]) aliases.add(match[1]);
		}
	}
	return aliases;
}

function pythonEnclosingBracketRange(masked: string, position: number): { open: number; close: number } | null {
	const stack: number[] = [];
	for (let index = 0; index < position; index++) {
		const character = masked[index] ?? "";
		if (character === "(" || character === "[" || character === "{") stack.push(index);
		else if (character === ")" || character === "]" || character === "}") stack.pop();
	}
	const open = stack[stack.length - 1];
	if (open === undefined) return null;
	let depth = 0;
	for (let index = open; index < masked.length; index++) {
		const character = masked[index] ?? "";
		if (character === "(" || character === "[" || character === "{") depth++;
		else if (character === ")" || character === "]" || character === "}") {
			depth--;
			if (depth === 0) return { open, close: index };
		}
	}
	return null;
}

function maskedInterpreterCode(code: string): string {
	return maskInterpreterExecutableCode(code, "py");
}

function analyzePythonGlobWriteTaint(
	code: string,
	masked: string,
	assignments: SimpleInterpreterAssignmentResolver,
	scriptDir?: string,
): PythonGlobWriteTaint {
	if (!/\b(?:rglob|glob|iglob)\s*\(/.test(masked)) {
		return { refsForDestination: () => [] };
	}
	const dummyTargets: ExtractedTargets = { paths: [], unknown: false };
	const globModuleAliases = pythonGlobModuleAliases(code);
	const globCalls: PythonGlobCallFact[] = [];
	for (const match of masked.matchAll(/\b(?:rglob|glob|iglob)\s*\(/g)) {
		const nameStart = match.index ?? 0;
		const openParen = nameStart + match[0].lastIndexOf("(");
		const argument = readArg(code, openParen + 1);
		if (!argument) continue;
		const pattern = simpleLiteral(argument.raw);
		if (pattern === null) continue;
		let receiverBase: string | null = "";
		let dotCursor = nameStart - 1;
		while (dotCursor >= 0 && /\s/.test(code[dotCursor] ?? "")) dotCursor -= 1;
		let sawReceiver = false;
		if (code[dotCursor] === ".") {
			sawReceiver = true;
			const receiverRaw = interpreterReceiverExpression(code, masked, dotCursor);
			if (!receiverRaw) continue;
			const compactReceiver = receiverRaw.trim();
			if (/^[A-Za-z_$][\w$]*$/.test(compactReceiver) && globModuleAliases.has(compactReceiver)) {
				receiverBase = "";
			} else {
				const evaluated = evaluateDestinationExpression(
					receiverRaw,
					knownDestinationPathBase(""),
					dummyTargets,
					"",
					destinationEvaluationContext(assignments, nameStart, scriptDir),
				);
				receiverBase = evaluated.unknown ? null : evaluated.value;
			}
		}
		if (sawReceiver && receiverBase === null) continue;
		let combined = pattern;
		if (receiverBase && receiverBase !== ".") {
			const trimmedBase = receiverBase.replace(/\/+$/, "");
			combined = pattern.startsWith("/") ? pattern : `${trimmedBase}/${pattern}`;
		} else if (receiverBase === ".") {
			combined = pattern.startsWith("/") ? pattern : `./${pattern}`;
		}
		if (!pathHasGjcMatchingGlobSegment(combined)) continue;
		globCalls.push({ start: nameStart, end: argument.end, reference: combined });
	}
	if (globCalls.length === 0) return { refsForDestination: () => [] };
	const lines = pythonCodeLines(code);
	interface TaintEvent {
		kind: "assign" | "loop";
		position: number;
		name: string;
		start: number;
		end: number;
		rangeStart: number;
		rangeEnd: number;
	}
	const events: TaintEvent[] = [];
	for (const match of masked.matchAll(/(?:^|[;\n])[ \t]*([A-Za-z_]\w*)[ \t]*=(?!=)/g)) {
		const name = match[1];
		if (!name) continue;
		const namePosition = (match.index ?? 0) + match[0].lastIndexOf(name);
		const rhsStart = (match.index ?? 0) + match[0].length;
		let rhsEnd = rhsStart;
		while (rhsEnd < masked.length && masked[rhsEnd] !== "\n" && masked[rhsEnd] !== ";") rhsEnd++;
		const lineIndex = pythonCodeLineIndex(lines.lines, namePosition);
		const indent = lines.lines[lineIndex]?.indent;
		if (indent === null || indent === undefined) continue;
		events.push({
			kind: "assign",
			position: namePosition,
			name,
			start: namePosition,
			end: lines.blockEnds[lineIndex] ?? code.length,
			rangeStart: rhsStart,
			rangeEnd: rhsEnd,
		});
	}
	for (const match of masked.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\b/g)) {
		const name = match[1];
		if (!name) continue;
		const forPosition = match.index ?? 0;
		const afterIn = forPosition + match[0].length;
		const enclosing = pythonEnclosingBracketRange(masked, forPosition);
		const comprehension = enclosing !== null;
		let iterEnd = afterIn;
		let depth = 0;
		while (iterEnd < masked.length) {
			const character = masked[iterEnd] ?? "";
			if (character === "(" || character === "[" || character === "{") depth++;
			else if (character === ")" || character === "]" || character === "}") {
				if (depth === 0) break;
				depth--;
			} else if (depth === 0) {
				if (!comprehension && (character === ":" || character === "\n" || character === ";")) break;
				if (
					comprehension &&
					character === "i" &&
					/^if\b/.test(masked.slice(iterEnd)) &&
					/\s/.test(masked[iterEnd - 1] ?? "")
				) {
					break;
				}
			}
			iterEnd++;
		}
		let scopeStart = forPosition;
		let scopeEnd = code.length;
		if (comprehension) {
			scopeStart = enclosing.open;
			scopeEnd = enclosing.close + 1;
		} else {
			let lineEnd = forPosition;
			while (lineEnd < code.length && code[lineEnd] !== "\n") lineEnd++;
			const lineIndex = pythonCodeLineIndex(lines.lines, forPosition);
			const colonAt = masked[iterEnd] === ":" ? iterEnd : -1;
			const inlineBody = colonAt >= 0 && masked.slice(colonAt + 1, lineEnd).trim().length > 0;
			scopeEnd = inlineBody ? lineEnd : (lines.blockEnds[lineIndex] ?? code.length);
		}
		events.push({
			kind: "loop",
			position: forPosition,
			name,
			start: scopeStart,
			end: scopeEnd,
			rangeStart: afterIn,
			rangeEnd: iterEnd,
		});
	}
	events.sort((left, right) => left.position - right.position);
	const bindings: PythonGlobBinding[] = [];
	const taintAt = (name: string, position: number): string[] => {
		let chosen: PythonGlobBinding | undefined;
		for (const binding of bindings) {
			if (binding.name !== name) continue;
			if (position < binding.start || position >= binding.end) continue;
			if (!chosen || binding.position > chosen.position) chosen = binding;
		}
		return chosen?.refs ?? [];
	};
	const refsInRange = (start: number, end: number): string[] => {
		const refs: string[] = [];
		for (const call of globCalls) {
			if (call.start < start || call.start >= end) continue;
			if (!refs.includes(call.reference)) refs.push(call.reference);
		}
		return refs;
	};
	const refsForVariable = (rawText: string, position: number): string[] => {
		const text = stripDestinationOuterParens(rawText.trim());
		if (!/^[A-Za-z_]\w*$/.test(text)) return [];
		return taintAt(text, position);
	};
	for (const event of events) {
		let refs = refsInRange(event.rangeStart, event.rangeEnd);
		if (refs.length === 0) {
			refs = refsForVariable(code.slice(event.rangeStart, event.rangeEnd), event.position);
		}
		bindings.push({
			name: event.name,
			start: event.start,
			end: event.end,
			position: event.position,
			refs,
		});
	}
	return {
		refsForDestination: (raw: string | undefined, position: number): string[] => {
			if (!raw) return [];
			const text = stripDestinationOuterParens(raw.trim());
			const match = /^([A-Za-z_]\w*)(?:\s*\[[\s\S]*\])?$/.exec(text);
			if (!match?.[1]) return [];
			return taintAt(match[1], position);
		},
	};
}

type OtherScriptLanguage = "ruby" | "perl" | "php" | "lua";

interface ScriptNoiseSpan {
	kind: "comment" | "string" | "command" | "none";
	end: number;
}

function scriptLanguageQuoteEnd(code: string, index: number, quote: string): number {
	let cursor = index + 1;
	while (cursor < code.length) {
		if (code[cursor] === "\\") {
			cursor += 2;
			continue;
		}
		if (code[cursor] === quote) return cursor + 1;
		cursor += 1;
	}
	return code.length;
}

function scriptLanguageLongBracketEnd(code: string, index: number): number | undefined {
	if (code[index] !== "[") return undefined;
	let cursor = index + 1;
	let equals = 0;
	while (code[cursor] === "=") {
		equals += 1;
		cursor += 1;
	}
	if (code[cursor] !== "[") return undefined;
	const close = `]${"=".repeat(equals)}]`;
	const found = code.indexOf(close, cursor + 1);
	return found < 0 ? code.length : found + close.length;
}

function scriptLineBreakAfter(code: string, index: number): number {
	for (let cursor = index; cursor < code.length; cursor += 1) {
		const ch = code[cursor];
		if (ch === "\r") return code[cursor + 1] === "\n" ? cursor + 2 : cursor + 1;
		if (ch === "\n") return cursor + 1;
	}
	return code.length;
}

function scriptAtLineStart(code: string, index: number): boolean {
	if (index === 0) return true;
	const previous = code[index - 1];
	return previous === "\n" || previous === "\r";
}

function scriptDirectiveWordAt(code: string, index: number, word: string): boolean {
	if (!scriptAtLineStart(code, index) || !code.startsWith(word, index)) return false;
	const next = code[index + word.length] ?? "";
	return next.length === 0 || !/[A-Za-z0-9_]/.test(next);
}

function scriptBlockDirectiveEnd(code: string, index: number, endWord: string): number {
	let cursor = scriptLineBreakAfter(code, index);
	while (cursor < code.length) {
		if (scriptDirectiveWordAt(code, cursor, endWord)) return scriptLineBreakAfter(code, cursor);
		cursor = scriptLineBreakAfter(code, cursor);
	}
	return code.length;
}

function scriptLineIsMarker(code: string, index: number, marker: string): boolean {
	if (!scriptAtLineStart(code, index) || !code.startsWith(marker, index)) return false;
	let cursor = index + marker.length;
	while (cursor < code.length && (code[cursor] === " " || code[cursor] === "\t" || code[cursor] === "\r")) cursor += 1;
	return cursor >= code.length || code[cursor] === "\n";
}

function scriptLanguageNoiseAt(code: string, index: number, language: OtherScriptLanguage): ScriptNoiseSpan {
	const ch = code[index] ?? "";
	if (language === "php") {
		if (ch === "/" && code[index + 1] === "/") {
			const end = code.indexOf("\n", index);
			return { kind: "comment", end: end < 0 ? code.length : end };
		}
		if (ch === "#") {
			const end = code.indexOf("\n", index);
			return { kind: "comment", end: end < 0 ? code.length : end };
		}
		if (ch === "/" && code[index + 1] === "*") {
			const end = code.indexOf("*/", index + 2);
			return { kind: "comment", end: end < 0 ? code.length : end + 2 };
		}
	} else if (language === "lua") {
		if (ch === "-" && code[index + 1] === "-") {
			if (code[index + 2] === "[") {
				const longEnd = scriptLanguageLongBracketEnd(code, index + 2);
				if (longEnd !== undefined) return { kind: "comment", end: longEnd };
			}
			const end = code.indexOf("\n", index);
			return { kind: "comment", end: end < 0 ? code.length : end };
		}
		if (ch === "[") {
			const longEnd = scriptLanguageLongBracketEnd(code, index);
			if (longEnd !== undefined) return { kind: "string", end: longEnd };
		}
	} else {
		if (ch === "#") {
			const end = code.indexOf("\n", index);
			return { kind: "comment", end: end < 0 ? code.length : end };
		}
		if (language === "ruby") {
			if (ch === "=" && scriptDirectiveWordAt(code, index, "=begin")) {
				return { kind: "comment", end: scriptBlockDirectiveEnd(code, index, "=end") };
			}
			if (ch === "_" && scriptLineIsMarker(code, index, "__END__")) {
				return { kind: "comment", end: code.length };
			}
		} else if (language === "perl") {
			if (ch === "=" && scriptAtLineStart(code, index) && /[A-Za-z]/.test(code[index + 1] ?? "")) {
				return { kind: "comment", end: scriptBlockDirectiveEnd(code, index, "=cut") };
			}
			if (
				ch === "_" &&
				(scriptLineIsMarker(code, index, "__END__") || scriptLineIsMarker(code, index, "__DATA__"))
			) {
				return { kind: "comment", end: code.length };
			}
		}
	}
	if (ch === "'" || ch === '"') {
		return { kind: "string", end: scriptLanguageQuoteEnd(code, index, ch) };
	}
	if (ch === "`" && language !== "lua") {
		return { kind: "command", end: scriptLanguageQuoteEnd(code, index, "`") };
	}
	return { kind: "none", end: index };
}

function skipScriptTrivia(code: string, index: number, language: OtherScriptLanguage): number {
	let cursor = index;
	while (cursor < code.length) {
		if (/\s/.test(code[cursor] ?? "")) {
			cursor += 1;
			continue;
		}
		const noise = scriptLanguageNoiseAt(code, cursor, language);
		if (noise.kind === "comment") {
			cursor = noise.end;
			continue;
		}
		break;
	}
	return cursor;
}

function scriptLanguageArgEnd(
	code: string,
	start: number,
	language: OtherScriptLanguage,
	stopAtStatement: boolean,
): number {
	let cursor = start;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	while (cursor < code.length) {
		const noise = scriptLanguageNoiseAt(code, cursor, language);
		if (noise.kind !== "none") {
			cursor = noise.end;
			continue;
		}
		const ch = code[cursor] ?? "";
		if (ch === "(") paren += 1;
		else if (ch === ")") {
			if (paren === 0 && bracket === 0 && brace === 0) return cursor;
			paren = Math.max(0, paren - 1);
		} else if (ch === "[") bracket += 1;
		else if (ch === "]") bracket = Math.max(0, bracket - 1);
		else if (ch === "{") brace += 1;
		else if (ch === "}") {
			if (brace === 0 && paren === 0 && bracket === 0) return cursor;
			brace = Math.max(0, brace - 1);
		}
		if (paren === 0 && bracket === 0 && brace === 0) {
			if (ch === ",") return cursor;
			if (stopAtStatement) {
				if (ch === ";" || ch === "\n" || ch === "\r") return cursor;
				if (
					language === "perl" &&
					(ch === " " || ch === "\t") &&
					/^(?:or|and|if|unless|while|until)\b/.test(code.slice(cursor + 1))
				)
					return cursor;
				if (
					language === "ruby" &&
					(ch === " " || ch === "\t") &&
					/^(?:if|unless|while|until|rescue)\b/.test(code.slice(cursor + 1))
				)
					return cursor;
			}
		}
		cursor += 1;
	}
	return cursor;
}

function readScriptCallArguments(
	code: string,
	openParenAt: number,
	language: OtherScriptLanguage,
): { args: string[]; end: number } {
	const args: string[] = [];
	let cursor = openParenAt + 1;
	while (cursor < code.length) {
		cursor = skipScriptTrivia(code, cursor, language);
		if (cursor >= code.length) return { args, end: code.length };
		if (code[cursor] === ")") return { args, end: cursor + 1 };
		const end = scriptLanguageArgEnd(code, cursor, language, false);
		const raw = code.slice(cursor, end).trim();
		if (raw.length > 0) args.push(raw);
		cursor = skipScriptTrivia(code, end, language);
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") return { args, end: cursor + 1 };
		if (end === cursor) break;
		return { args, end: cursor };
	}
	return { args, end: cursor };
}

function readScriptBareArguments(code: string, start: number, language: OtherScriptLanguage): string[] {
	const args: string[] = [];
	let cursor = start;
	while (cursor < code.length) {
		cursor = skipScriptTrivia(code, cursor, language);
		if (cursor >= code.length) break;
		const ch = code[cursor] ?? "";
		if (ch === ";" || ch === "\n" || ch === "\r" || ch === "}") break;
		const end = scriptLanguageArgEnd(code, cursor, language, true);
		const raw = code.slice(cursor, end).trim();
		if (raw.length === 0) break;
		args.push(raw);
		cursor = skipScriptTrivia(code, end, language);
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		break;
	}
	return args;
}

function readOtherScriptIdentifier(code: string, index: number): { name: string; end: number } | undefined {
	const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(index));
	if (!match) return undefined;
	return { name: match[0], end: index + match[0].length };
}

function continueOtherScriptChain(
	code: string,
	identifier: { name: string; end: number },
	language: OtherScriptLanguage,
): { segments: string[]; end: number; colonMethod: boolean } {
	const segments = [identifier.name];
	let cursor = identifier.end;
	let colonMethod = false;
	while (cursor < code.length) {
		let probe = cursor;
		while (probe < code.length && /[ \t]/.test(code[probe] ?? "")) probe += 1;
		let memberStart = -1;
		let nextColon: boolean = colonMethod;
		if (language === "ruby") {
			if (code.startsWith("::", probe)) memberStart = probe + 2;
			else if (code[probe] === "." && code[probe + 1] !== ".") memberStart = probe + 1;
		} else if (language === "lua") {
			if (code[probe] === "." && code[probe + 1] !== ".") memberStart = probe + 1;
			else if (code[probe] === ":") {
				memberStart = probe + 1;
				nextColon = true;
			}
		} else if (language === "perl") {
			if (code.startsWith("->", probe)) memberStart = probe + 2;
		} else if (language === "php") {
			if (code.startsWith("->", probe)) memberStart = probe + 2;
			else if (code.startsWith("::", probe)) memberStart = probe + 2;
		}
		if (memberStart < 0) break;
		const next = readOtherScriptIdentifier(code, memberStart);
		if (!next) break;
		segments.push(next.name);
		cursor = next.end;
		colonMethod = nextColon;
	}
	return { segments, end: cursor, colonMethod };
}

const NO_INTERPRETER_ASSIGNMENTS: SimpleInterpreterAssignmentResolver = {
	resolve: () => undefined,
	resolveExpression: () => undefined,
};

function markOtherScriptUnresolved(targets: ExtractedTargets, detail?: string): void {
	targets.explicitMutation = true;
	targets.unknown = true;
	if (detail) addUndeterminedDetail(targets, detail);
}

function writeOtherScriptArgs(
	targets: ExtractedTargets,
	args: readonly string[],
	indices: readonly number[],
	scriptDir: string | undefined,
	position: number,
	relativeBase?: string,
): void {
	if (args.length === 0) {
		literalWrite(targets, undefined, null, NO_INTERPRETER_ASSIGNMENTS, position, scriptDir, undefined, relativeBase);
		return;
	}
	for (const index of indices) {
		const raw = args[index];
		if (raw === undefined) {
			literalWrite(
				targets,
				undefined,
				null,
				NO_INTERPRETER_ASSIGNMENTS,
				position,
				scriptDir,
				undefined,
				relativeBase,
			);
			continue;
		}
		literalWrite(targets, raw, true, NO_INTERPRETER_ASSIGNMENTS, position, scriptDir, undefined, relativeBase);
	}
}

const RUBY_WRITE_FIRST = new Set([
	"File.write",
	"File.binwrite",
	"IO.write",
	"IO.binwrite",
	"File.truncate",
	"Dir.mkdir",
	"FileUtils.touch",
	"FileUtils.mkdir",
	"FileUtils.mkdir_p",
]);
const RUBY_DELETE_ALL = new Set([
	"File.delete",
	"File.unlink",
	"Dir.delete",
	"Dir.unlink",
	"Dir.rmdir",
	"FileUtils.rm",
	"FileUtils.rm_f",
	"FileUtils.rm_r",
	"FileUtils.rm_rf",
	"FileUtils.rmdir",
	"FileUtils.remove_entry",
	"FileUtils.remove_entry_secure",
]);
const RUBY_TWO_ARGS = new Set(["File.rename", "FileUtils.mv", "FileUtils.cp", "FileUtils.cp_r", "FileUtils.install"]);
const RUBY_SHELL_CALLS = new Set([
	"system",
	"exec",
	"spawn",
	"Kernel.system",
	"Kernel.exec",
	"Kernel.spawn",
	"IO.popen",
	"Open3.capture2",
	"Open3.capture3",
	"Open3.popen3",
]);
const RUBY_DYNAMIC_CALLS = new Set([
	"eval",
	"instance_eval",
	"class_eval",
	"module_eval",
	"send",
	"public_send",
	"__send__",
]);
const PERL_SHELL_CALLS = new Set(["system", "exec", "qx", "readpipe"]);
const PHP_FIRST_MUTATORS = new Set(["file_put_contents", "unlink", "rmdir", "mkdir", "touch", "truncate", "chmod"]);
const PHP_TWO_MUTATORS = new Set(["rename", "copy", "move_uploaded_file", "link", "symlink"]);
const PHP_SHELL_CALLS = new Set(["system", "exec", "shell_exec", "passthru", "popen", "proc_open"]);
const PHP_DYNAMIC_CALLS = new Set(["eval", "assert", "create_function"]);
const PHP_STREAM_WRITES = new Set(["fwrite", "fputs"]);

function perlReadOnlyOpenMode(mode: string): boolean {
	return mode.startsWith("<") && !mode.startsWith("<+") && !mode.includes("|");
}

function handlePerlOpenArgs(
	targets: ExtractedTargets,
	args: readonly string[],
	scriptDir: string | undefined,
	position: number,
	relativeBase?: string,
): void {
	if (args.length === 2) {
		const combined = simpleLiteral(args[1] ?? "");
		if (combined === null) {
			markOtherScriptUnresolved(
				targets,
				"a file-backed script opens a file with a mode that could not be verified statically",
			);
			return;
		}
		const modeMatch = /^([+<>|]+)([\s\S]*)$/.exec(combined);
		if (!modeMatch) {
			markOtherScriptUnresolved(
				targets,
				"a file-backed script opens a file with a mode that could not be verified statically",
			);
			return;
		}
		const mode = modeMatch[1] ?? "";
		const pathValue = modeMatch[2] ?? "";
		if (mode.includes("|")) {
			markOtherScriptUnresolved(
				targets,
				"a file-backed script opens a pipe whose command could not be verified statically",
			);
			return;
		}
		if (perlReadOnlyOpenMode(mode)) return;
		if (!pathValue) {
			markOtherScriptUnresolved(
				targets,
				"a file-backed script opens a file whose path could not be verified statically",
			);
			return;
		}
		literalWrite(
			targets,
			JSON.stringify(pathValue),
			true,
			NO_INTERPRETER_ASSIGNMENTS,
			position,
			scriptDir,
			undefined,
			relativeBase,
		);
		return;
	}
	if (args.length < 3) {
		markOtherScriptUnresolved(
			targets,
			"a file-backed script calls open with arguments that could not be verified statically",
		);
		return;
	}
	const modeLiteral = simpleLiteral(args[1] ?? "");
	if (modeLiteral === null || modeLiteral.includes("|")) {
		markOtherScriptUnresolved(
			targets,
			"a file-backed script opens a file with a mode that could not be verified statically",
		);
		return;
	}
	if (perlReadOnlyOpenMode(modeLiteral)) return;
	literalWrite(
		targets,
		args[2] ?? undefined,
		true,
		NO_INTERPRETER_ASSIGNMENTS,
		position,
		scriptDir,
		undefined,
		relativeBase,
	);
}

function scanOtherScriptLanguageWrites(
	code: string,
	language: OtherScriptLanguage,
	targets: ExtractedTargets,
	scriptDir?: string,
): void {
	let index = 0;
	let relativeBase: string | undefined;
	while (index < code.length) {
		const noise = scriptLanguageNoiseAt(code, index, language);
		if (noise.kind !== "none") {
			if (noise.kind === "command") {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script runs a shell command whose effects could not be verified statically",
				);
			} else if (noise.kind === "string") {
				const raw = code.slice(index, noise.end);
				if (language === "ruby" && code[index] === '"' && raw.includes("#{")) {
					markOtherScriptUnresolved(
						targets,
						"a file-backed script interpolates code in a string that could not be verified statically",
					);
				} else if (language === "perl" && code[index] === '"' && raw.includes("@{[")) {
					markOtherScriptUnresolved(
						targets,
						"a file-backed script interpolates code in a string that could not be verified statically",
					);
				}
			}
			index = noise.end;
			continue;
		}
		const ch = code[index] ?? "";
		if (language === "ruby" && ch === "%" && code[index + 1] === "x") {
			markOtherScriptUnresolved(
				targets,
				"a file-backed script runs a shell command whose effects could not be verified statically",
			);
			index += 2;
			continue;
		}
		if (!/[A-Za-z_]/.test(ch)) {
			index += 1;
			continue;
		}
		const previous = code[index - 1] ?? "";
		if (language === "php" && previous === "$") {
			index += 1;
			continue;
		}
		if (language === "perl" && (previous === "$" || previous === "@" || previous === "%" || previous === "&")) {
			index += 1;
			continue;
		}
		if (language === "ruby" && (previous === "$" || previous === "@")) {
			index += 1;
			continue;
		}
		const identifier = readOtherScriptIdentifier(code, index);
		if (!identifier) {
			index += 1;
			continue;
		}
		const chainInfo = continueOtherScriptChain(code, identifier, language);
		let chain = chainInfo.segments.join(".");
		if (language === "perl" && chainInfo.segments.length === 2 && chainInfo.segments[0] === "CORE") {
			chain = chainInfo.segments[1] ?? chain;
		}
		index = Math.max(chainInfo.end, index + 1);
		const callStart = skipScriptTrivia(code, chainInfo.end, language);
		const parenthesized = code[callStart] === "(";
		let isCall = parenthesized;
		if (!parenthesized) {
			const nextChar = code[callStart] ?? "";
			if (language === "lua" && (chain === "require" || chain === "dofile" || chain === "loadfile")) {
				isCall = nextChar === '"' || nextChar === "'";
			} else if (language === "ruby" || language === "perl") {
				isCall = nextChar.length > 0 && /["'`$@A-Za-z_%([{/]/.test(nextChar);
			}
		}
		if (!isCall) continue;
		const args = parenthesized
			? readScriptCallArguments(code, callStart, language).args
			: language === "lua"
				? [code.slice(callStart, scriptLanguageArgEnd(code, callStart, language, true)).trim()]
				: readScriptBareArguments(code, callStart, language);
		if (
			(language === "ruby" && chain === "Dir.chdir") ||
			((language === "perl" || language === "php") && chain === "chdir")
		) {
			relativeBase = args[0] === undefined ? undefined : literalScriptChdirBase(args[0]);
			continue;
		}

		if (language === "ruby") {
			const last = chainInfo.segments.at(-1) ?? "";
			if (chain === "File.open" || chain === "File.new") {
				const mode = args[1];
				if (mode !== undefined) {
					const literal = simpleLiteral(mode);
					if (literal === null) {
						markOtherScriptUnresolved(
							targets,
							"a file-backed script opens a file with a mode that could not be verified statically",
						);
					} else if (/[wa+]/i.test(literal)) {
						writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
					}
				}
			} else if (RUBY_WRITE_FIRST.has(chain)) {
				writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
			} else if (RUBY_DELETE_ALL.has(chain)) {
				writeOtherScriptArgs(
					targets,
					args,
					args.length > 0 ? args.map((_, argIndex) => argIndex) : [0],
					scriptDir,
					index,
					relativeBase,
				);
			} else if (RUBY_TWO_ARGS.has(chain)) {
				writeOtherScriptArgs(targets, args, [0, 1], scriptDir, index, relativeBase);
			} else if (RUBY_SHELL_CALLS.has(chain)) {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script runs a shell command whose effects could not be verified statically",
				);
			} else if (RUBY_DYNAMIC_CALLS.has(chain) || RUBY_DYNAMIC_CALLS.has(last)) {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script evaluates dynamic code that could not be verified statically",
				);
			}
		} else if (language === "perl") {
			if (chain === "open") {
				handlePerlOpenArgs(targets, args, scriptDir, index, relativeBase);
			} else if (chain === "unlink") {
				writeOtherScriptArgs(
					targets,
					args,
					args.length > 0 ? args.map((_, argIndex) => argIndex) : [0],
					scriptDir,
					index,
					relativeBase,
				);
			} else if (chain === "rename" || chain === "link" || chain === "symlink") {
				writeOtherScriptArgs(targets, args, [0, 1], scriptDir, index, relativeBase);
			} else if (chain === "mkdir" || chain === "rmdir" || chain === "truncate") {
				writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
			} else if (PERL_SHELL_CALLS.has(chain)) {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script runs a shell command whose effects could not be verified statically",
				);
			} else if (chain === "eval") {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script evaluates dynamic code that could not be verified statically",
				);
			}
		} else if (language === "php") {
			const fn = chainInfo.segments.at(-1) ?? chain;
			if (fn === "fopen") {
				if (args[1] === undefined) {
					markOtherScriptUnresolved(
						targets,
						"a file-backed script opens a file with a mode that could not be verified statically",
					);
				} else {
					const literal = simpleLiteral(args[1]);
					if (literal === null) {
						markOtherScriptUnresolved(
							targets,
							"a file-backed script opens a file with a mode that could not be verified statically",
						);
					} else if (/[waxc+]/i.test(literal)) {
						writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
					}
				}
			} else if (PHP_FIRST_MUTATORS.has(fn)) {
				writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
			} else if (PHP_TWO_MUTATORS.has(fn)) {
				writeOtherScriptArgs(targets, args, [0, 1], scriptDir, index, relativeBase);
			} else if (PHP_SHELL_CALLS.has(fn)) {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script runs a shell command whose effects could not be verified statically",
				);
			} else if (PHP_DYNAMIC_CALLS.has(fn) || PHP_STREAM_WRITES.has(fn)) {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script performs a write or dynamic evaluation that could not be verified statically",
				);
			}
		} else if (language === "lua") {
			const last = chainInfo.segments.at(-1) ?? "";
			if (chain === "io.open") {
				const mode = args[1];
				if (mode !== undefined) {
					const literal = simpleLiteral(mode);
					if (literal === null) {
						markOtherScriptUnresolved(
							targets,
							"a file-backed script opens a file with a mode that could not be verified statically",
						);
					} else if (/[wa+]/i.test(literal)) {
						writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
					}
				}
			} else if (chain === "os.remove") {
				writeOtherScriptArgs(targets, args, [0], scriptDir, index, relativeBase);
			} else if (chain === "os.rename") {
				writeOtherScriptArgs(targets, args, [0, 1], scriptDir, index, relativeBase);
			} else if (chain === "os.execute" || chain === "io.popen") {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script runs a shell command whose effects could not be verified statically",
				);
			} else if (chain === "load" || chain === "loadstring") {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script evaluates dynamic code that could not be verified statically",
				);
			} else if (chainInfo.colonMethod && last === "write") {
				markOtherScriptUnresolved(
					targets,
					"a file-backed script writes through a file handle that could not be verified statically",
				);
			}
		}
	}
}

function stripOtherScriptLanguageComments(code: string, language: OtherScriptLanguage): string {
	let result = "";
	let index = 0;
	while (index < code.length) {
		const noise = scriptLanguageNoiseAt(code, index, language);
		if (noise.kind === "comment") {
			index = noise.end;
			continue;
		}
		if (noise.kind === "string" || noise.kind === "command") {
			result += code.slice(index, noise.end);
			index = noise.end;
			continue;
		}
		result += code[index] ?? "";
		index += 1;
	}
	return result;
}

interface ScriptLoadSpec {
	loader: string;
	specifier: string;
	anchor: "script" | "cwd";
}

interface ScriptLoadAnalysis {
	loads: ScriptLoadSpec[];
	unresolved: boolean;
}

const SCRIPT_LOAD_COUNT_LIMIT = 32;
const PERL_PRAGMA_MODULES = new Set([
	"strict",
	"warnings",
	"utf8",
	"feature",
	"bytes",
	"integer",
	"constant",
	"experimental",
	"overload",
	"open",
	"vars",
	"subs",
	"lib",
]);

function collectScriptLocalLoads(code: string, language: OtherScriptLanguage): ScriptLoadAnalysis {
	const loads: ScriptLoadSpec[] = [];
	let unresolved = false;
	let index = 0;
	while (index < code.length) {
		const noise = scriptLanguageNoiseAt(code, index, language);
		if (noise.kind !== "none") {
			index = noise.end;
			continue;
		}
		if (!/[A-Za-z_]/.test(code[index] ?? "")) {
			index += 1;
			continue;
		}
		const previous = code[index - 1] ?? "";
		if (
			previous === "." ||
			previous === ":" ||
			previous === "$" ||
			previous === "@" ||
			previous === "%" ||
			previous === "&"
		) {
			index += 1;
			continue;
		}
		const identifier = readOtherScriptIdentifier(code, index);
		if (!identifier) {
			index += 1;
			continue;
		}
		index = identifier.end;
		const word = identifier.name;
		if (language === "perl" && (word === "use" || word === "no")) {
			const cursor = skipScriptTrivia(code, identifier.end, language);
			const pragmaIdent = readOtherScriptIdentifier(code, cursor);
			const pragmaToken = pragmaIdent?.name ?? "";
			if (!PERL_PRAGMA_MODULES.has(pragmaToken) && !/^(?:v?\d)/.test(code.slice(cursor))) unresolved = true;
			continue;
		}
		let isLoad = false;
		let anchor: "script" | "cwd" = "cwd";
		if (language === "ruby") {
			if (word === "require_relative") {
				isLoad = true;
				anchor = "script";
			} else if (word === "require" || word === "load") isLoad = true;
		} else if (language === "perl") {
			if (word === "require" || word === "do") isLoad = true;
		} else if (language === "php") {
			if (word === "include" || word === "include_once" || word === "require" || word === "require_once") {
				isLoad = true;
			}
		} else if (language === "lua") {
			if (word === "dofile" || word === "loadfile" || word === "require") isLoad = true;
		}
		if (!isLoad) continue;
		const callStart = skipScriptTrivia(code, identifier.end, language);
		if (language === "perl" && word === "do" && code[callStart] === "{") continue;
		const args: string[] = [];
		if (callStart < code.length && code[callStart] === "(") {
			args.push(...readScriptCallArguments(code, callStart, language).args);
		} else if (callStart < code.length) {
			const nextChar = code[callStart] ?? "";
			if (nextChar !== ";" && nextChar !== "\n" && nextChar !== "\r" && nextChar !== "}" && nextChar !== ")") {
				const end = scriptLanguageArgEnd(code, callStart, language, true);
				const raw = code.slice(callStart, end).trim();
				if (raw) args.push(raw);
			}
		}
		if (args.length === 0) {
			unresolved = true;
			continue;
		}
		const literal = simpleLiteral(args[0] ?? "");
		if (literal === null) {
			unresolved = true;
			continue;
		}
		if (language === "ruby") {
			if (word === "require_relative") {
				loads.push({ loader: word, specifier: literal, anchor });
			} else if (word === "require") {
				if (literal.startsWith("./") || literal.startsWith("../") || literal.startsWith("/")) {
					loads.push({ loader: word, specifier: literal, anchor });
				} else unresolved = true;
			} else if (word === "load") {
				loads.push({ loader: word, specifier: literal, anchor });
			}
		} else if (language === "perl") {
			if (literal.startsWith("./") || literal.startsWith("../") || literal.startsWith("/")) {
				loads.push({ loader: word, specifier: literal, anchor });
			} else unresolved = true;
		} else if (language === "php") {
			loads.push({ loader: word, specifier: literal, anchor });
		} else if (language === "lua") {
			loads.push({ loader: word, specifier: literal, anchor });
		}
	}
	return { loads, unresolved };
}

function scriptLoadCandidatePaths(
	language: OtherScriptLanguage,
	load: ScriptLoadSpec,
	effectiveCwd: string,
	scriptRealDir: string,
): string[] {
	const candidates: string[] = [];
	const add = (candidate: string): void => {
		if (!candidates.includes(candidate)) candidates.push(candidate);
	};
	const addWithExtensions = (basePath: string, extensions: readonly string[]): void => {
		add(basePath);
		if (path.extname(basePath) === "") {
			for (const extension of extensions) add(`${basePath}${extension}`);
		}
	};
	if (language === "ruby") {
		const anchor = load.anchor === "script" ? scriptRealDir : effectiveCwd;
		const base = path.resolve(anchor, load.specifier);
		addWithExtensions(base, [".rb"]);
	} else if (language === "perl") {
		const base = path.resolve(effectiveCwd, load.specifier);
		addWithExtensions(base, [".pl", ".pm"]);
	} else if (language === "php") {
		for (const baseDir of [effectiveCwd, scriptRealDir]) {
			const base = path.isAbsolute(load.specifier) ? load.specifier : path.resolve(baseDir, load.specifier);
			addWithExtensions(base, [".php"]);
		}
	} else {
		if (load.loader === "require") {
			const specifier = load.specifier;
			const isPath = specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/");
			if (isPath) {
				const bases = path.isAbsolute(specifier) ? [""] : [effectiveCwd, scriptRealDir];
				for (const baseDir of bases) {
					const base = path.isAbsolute(specifier) ? specifier : path.resolve(baseDir, specifier);
					addWithExtensions(base, [".lua"]);
					add(path.join(base, "init.lua"));
				}
			} else {
				const modulePath = specifier.replace(/\./g, "/");
				for (const baseDir of [effectiveCwd, scriptRealDir]) {
					add(path.join(baseDir, `${modulePath}.lua`));
					add(path.join(baseDir, modulePath, "init.lua"));
				}
			}
		} else {
			const bases = path.isAbsolute(load.specifier) ? [""] : [effectiveCwd, scriptRealDir];
			for (const baseDir of bases) {
				const base = path.isAbsolute(load.specifier) ? load.specifier : path.resolve(baseDir, load.specifier);
				add(base);
			}
		}
	}
	return candidates;
}

async function resolveScriptLoadFiles(
	candidates: readonly string[],
): Promise<{ files: string[]; unreadable: boolean }> {
	const files: string[] = [];
	let unreadable = false;
	for (const candidate of candidates) {
		const inspection = await inspectScriptCandidate(candidate);
		if (inspection.kind === "file") files.push(inspection.path);
		else if (inspection.kind === "unreadable") unreadable = true;
	}
	return { files, unreadable };
}

type JsBuiltinModuleKind = "fs" | "fsPromises" | "child_process" | "bun" | "deno" | "process";
type JsCallModuleKind = JsBuiltinModuleKind | "unknown" | "dynamic";

interface JsMethodBinding {
	module: JsCallModuleKind;
	method: string;
}

interface JsAliasState {
	namespaces: Map<string, JsBuiltinModuleKind>;
	methods: Map<string, JsMethodBinding>;
	assignments: SimpleInterpreterAssignmentResolver;
}

type JsExpressionValue =
	| { kind: "namespace"; module: JsBuiltinModuleKind }
	| { kind: "method"; module: JsCallModuleKind; method: string }
	| { kind: "unresolved-member"; module: JsCallModuleKind }
	| { kind: "dynamic-module" }
	| { kind: "unknown" };

interface JsParsedChain {
	value: JsExpressionValue;
	member: string | null;
	memberUnresolved: boolean;
	callParenAt: number | null;
	invocation: "call" | "apply" | null;
	end: number;
	rootName: string;
}

function readJavaScriptIdentifierAt(
	code: string,
	index: number,
	limit = code.length,
): { name: string; end: number } | undefined {
	const match = /^[A-Za-z_$][\w$]*/.exec(code.slice(index, limit));
	if (!match) return undefined;
	return { name: match[0], end: index + match[0].length };
}

function skipJavaScriptTriviaWithin(code: string, index: number, limit: number): number {
	return Math.min(skipJavaScriptTrivia(code, index), limit);
}

function readJavaScriptCall(code: string, openParenAt: number, limit: number): { args: string[]; end: number } {
	const args: string[] = [];
	let cursor = skipJavaScriptTriviaWithin(code, openParenAt + 1, limit);
	if (cursor < limit && code[cursor] === ")") return { args, end: cursor + 1 };
	while (cursor < limit) {
		const argument = readArg(code, cursor);
		if (!argument || argument.end > limit) {
			args.push(code.slice(cursor, limit).trim());
			return { args, end: limit };
		}
		args.push(argument.raw);
		cursor = skipJavaScriptTriviaWithin(code, argument.end, limit);
		if (code[cursor] === ",") {
			cursor = skipJavaScriptTriviaWithin(code, cursor + 1, limit);
			continue;
		}
		if (code[cursor] === ")") return { args, end: cursor + 1 };
		return { args, end: cursor };
	}
	return { args, end: cursor };
}

function readJavaScriptBracketMember(code: string, index: number, limit: number): { raw: string; end: number } | null {
	if (code[index] !== "[") return null;
	let cursor = index + 1;
	let depth = 1;
	while (cursor < limit) {
		if (code[cursor] === "`") {
			const template = readJavaScriptTemplate(code, cursor);
			if (!template) return null;
			cursor = Math.min(template.end, limit);
			continue;
		}
		if (code[cursor] === "/") {
			const regexEnd = skipJavaScriptRegex(code, cursor);
			if (regexEnd !== undefined && regexEnd > cursor) {
				if (regexEnd > limit) return null;
				cursor = regexEnd;
				continue;
			}
		}
		const noise = skipNoise(code, cursor, "js");
		if (noise !== cursor) {
			cursor = Math.min(noise, limit);
			continue;
		}
		const ch = code[cursor];
		if (ch === "[") depth += 1;
		else if (ch === "]") {
			depth -= 1;
			if (depth === 0) return { raw: code.slice(index + 1, cursor).trim(), end: cursor + 1 };
		}
		cursor += 1;
	}
	return null;
}

function stripJavaScriptTriviaEdges(raw: string): string {
	let text = raw.trim();
	const leading = skipJavaScriptTrivia(text, 0);
	if (leading > 0) text = text.slice(leading).trim();
	return text;
}

function isWrappedInJavaScriptParens(text: string): boolean {
	if (!text.startsWith("(") || !text.endsWith(")")) return false;
	let cursor = 0;
	let depth = 0;
	while (cursor < text.length) {
		if (text[cursor] === "`") {
			const template = readJavaScriptTemplate(text, cursor);
			if (!template) return false;
			cursor = template.end;
			continue;
		}
		if (text[cursor] === "/") {
			const regexEnd = skipJavaScriptRegex(text, cursor);
			if (regexEnd !== undefined && regexEnd > cursor) {
				cursor = regexEnd;
				continue;
			}
		}
		const noise = skipNoise(text, cursor, "js");
		if (noise !== cursor) {
			cursor = noise;
			continue;
		}
		const ch = text[cursor];
		if (ch === "(") depth += 1;
		else if (ch === ")") {
			depth -= 1;
			if (depth === 0 && cursor < text.length - 1) return false;
		}
		cursor += 1;
	}
	return depth === 0;
}

function splitJavaScriptTopLevelPlus(text: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let cursor = 0;
	let depth = 0;
	while (cursor < text.length) {
		if (text[cursor] === "`") {
			const template = readJavaScriptTemplate(text, cursor);
			if (template) {
				cursor = template.end;
				continue;
			}
		}
		if (text[cursor] === "/") {
			const regexEnd = skipJavaScriptRegex(text, cursor);
			if (regexEnd !== undefined && regexEnd > cursor) {
				cursor = regexEnd;
				continue;
			}
		}
		const noise = skipNoise(text, cursor, "js");
		if (noise !== cursor) {
			cursor = noise;
			continue;
		}
		const ch = text[cursor];
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
		else if (depth === 0 && ch === "+" && text[cursor + 1] !== "+" && text[cursor - 1] !== "+") {
			parts.push(text.slice(start, cursor));
			start = cursor + 1;
		}
		cursor += 1;
	}
	parts.push(text.slice(start));
	return parts;
}

function resolveJavaScriptConstantString(
	raw: string,
	position: number,
	assignments: SimpleInterpreterAssignmentResolver,
	resolving: Set<string> = new Set(),
): string | null {
	let text = stripJavaScriptTriviaEdges(raw);
	while (isWrappedInJavaScriptParens(text)) text = stripJavaScriptTriviaEdges(text.slice(1, -1));
	const literal = simpleLiteral(text);
	if (literal !== null) return literal;
	const parts = splitJavaScriptTopLevelPlus(text);
	if (parts.length > 1) {
		let result = "";
		for (const part of parts) {
			const value = resolveJavaScriptConstantString(part, position, assignments, resolving);
			if (value === null) return null;
			result += value;
		}
		return result;
	}
	if (/^[A-Za-z_$][\w$]*$/.test(text)) {
		if (resolving.has(text)) return null;
		const expression = assignments.resolveExpression(text, position);
		if (!expression) return null;
		resolving.add(text);
		const value = resolveJavaScriptConstantString(expression.expression, expression.position, assignments, resolving);
		resolving.delete(text);
		return value;
	}
	return null;
}

function javascriptFsModuleKind(source: string): "fs" | "fsPromises" | "child_process" | null {
	const normalized = source.startsWith("node:") ? source.slice(5) : source;
	if (normalized === "fs/promises") return "fsPromises";
	if (normalized === "fs" || normalized === "fs-extra" || normalized === "graceful-fs") return "fs";
	if (normalized === "child_process") return "child_process";
	return null;
}

function applyJavaScriptMember(
	value: JsExpressionValue,
	member: string | null,
	unresolved: boolean,
): JsExpressionValue {
	if (unresolved || member === null) {
		if (value.kind === "namespace") {
			if (
				value.module === "fs" ||
				value.module === "fsPromises" ||
				value.module === "child_process" ||
				value.module === "bun" ||
				value.module === "deno"
			)
				return { kind: "unresolved-member", module: value.module };
			return { kind: "unknown" };
		}
		if (value.kind === "dynamic-module") return { kind: "unresolved-member", module: "dynamic" };
		if (value.kind === "unresolved-member") return value;
		return { kind: "unknown" };
	}
	if (value.kind === "namespace") {
		if ((value.module === "fs" || value.module === "fsPromises") && member === "promises") {
			return { kind: "namespace", module: "fsPromises" };
		}
		return { kind: "method", module: value.module, method: member };
	}
	if (value.kind === "dynamic-module" || value.kind === "unknown") {
		return { kind: "method", module: "unknown", method: member };
	}
	if (value.kind === "method") return { kind: "unknown" };
	return value;
}

function parseJavaScriptExpressionValue(
	code: string,
	start: number,
	limit: number,
	state: JsAliasState,
): JsParsedChain {
	const root = readJavaScriptIdentifierAt(code, start, limit);
	if (!root) {
		return {
			value: { kind: "unknown" },
			member: null,
			memberUnresolved: false,
			callParenAt: null,
			invocation: null,
			end: start,
			rootName: "",
		};
	}
	const rootName = root.name;
	let cursor = root.end;
	let value: JsExpressionValue;
	let member: string | null = null;
	let memberUnresolved = false;
	let callParenAt: number | null = null;
	let invocation: "call" | "apply" | null = null;
	let end = cursor;
	let wrappingDepth = 0;
	{
		let probe = start - 1;
		while (probe >= 0) {
			while (probe >= 0 && /\s/.test(code[probe] ?? "")) probe -= 1;
			if (probe < 0 || code[probe] !== "(") break;
			let before = probe - 1;
			while (before >= 0 && /\s/.test(code[before] ?? "")) before -= 1;
			const previous = code[before] ?? "";
			if (previous.length > 0 && /[\w$)\]]/.test(previous)) break;
			wrappingDepth += 1;
			probe -= 1;
		}
	}
	if (rootName === "require") {
		const probe = skipJavaScriptTriviaWithin(code, cursor, limit);
		if (code[probe] === "(") {
			const call = readJavaScriptCall(code, probe, limit);
			const first = call.args[0];
			const literal = first === undefined ? null : resolveJavaScriptConstantString(first, start, state.assignments);
			const kind = literal === null ? null : javascriptFsModuleKind(literal);
			value =
				literal === null
					? { kind: "dynamic-module" }
					: kind
						? { kind: "namespace", module: kind }
						: { kind: "unknown" };
			cursor = call.end;
			end = cursor;
		} else value = { kind: "unknown" };
	} else {
		const namespace = state.namespaces.get(rootName);
		const method = state.methods.get(rootName);
		if (namespace) value = { kind: "namespace", module: namespace };
		else if (method) value = { kind: "method", module: method.module, method: method.method };
		else if (rootName === "fs") value = { kind: "namespace", module: "fs" };
		else if (rootName === "fsp" || rootName === "fsPromises") value = { kind: "namespace", module: "fsPromises" };
		else if (rootName === "child_process") value = { kind: "namespace", module: "child_process" };
		else if (rootName === "Bun") value = { kind: "namespace", module: "bun" };
		else if (rootName === "Deno") value = { kind: "namespace", module: "deno" };
		else if (rootName === "process") value = { kind: "namespace", module: "process" };
		else value = { kind: "unknown" };
	}
	while (cursor < limit) {
		let probe = skipJavaScriptTriviaWithin(code, cursor, limit);
		if (probe >= limit) break;
		if (code[probe] === ")" && wrappingDepth > 0) {
			wrappingDepth -= 1;
			cursor = probe + 1;
			end = cursor;
			continue;
		}
		let hasChainOp = false;
		if (code.startsWith("?.", probe)) {
			hasChainOp = true;
			probe = skipJavaScriptTriviaWithin(code, probe + 2, limit);
		} else if (code[probe] === ".") {
			hasChainOp = true;
			probe = skipJavaScriptTriviaWithin(code, probe + 1, limit);
		}
		if (hasChainOp && code[probe] === "(") {
			callParenAt = probe;
			end = probe;
			break;
		}
		if (code[probe] === "[") {
			const bracket = readJavaScriptBracketMember(code, probe, limit);
			if (!bracket) break;
			const key = resolveJavaScriptConstantString(bracket.raw, probe, state.assignments);
			end = bracket.end;
			if (key !== null && value.kind === "method" && (key === "call" || key === "apply")) {
				const callProbe = skipJavaScriptTriviaWithin(code, bracket.end, limit);
				if (code[callProbe] === "(") {
					callParenAt = callProbe;
					invocation = key;
					end = callProbe;
					break;
				}
			}
			if (key === null) {
				member = null;
				memberUnresolved = true;
				value = applyJavaScriptMember(value, null, true);
				cursor = bracket.end;
				continue;
			}
			if (value.kind === "namespace" && value.module === "process" && key === "getBuiltinModule") {
				const callProbe = skipJavaScriptTriviaWithin(code, bracket.end, limit);
				if (code[callProbe] === "(") {
					const call = readJavaScriptCall(code, callProbe, limit);
					const first = call.args[0];
					const literal =
						first === undefined ? null : resolveJavaScriptConstantString(first, bracket.end, state.assignments);
					const kind = literal === null ? null : javascriptFsModuleKind(literal);
					value =
						literal === null
							? { kind: "dynamic-module" }
							: kind
								? { kind: "namespace", module: kind }
								: { kind: "unknown" };
					cursor = call.end;
					end = cursor;
					member = null;
					continue;
				}
				value = { kind: "unknown" };
				cursor = bracket.end;
				continue;
			}
			member = key;
			memberUnresolved = false;
			value = applyJavaScriptMember(value, key, false);
			cursor = bracket.end;
			continue;
		}
		if (hasChainOp && /[A-Za-z_$]/.test(code[probe] ?? "")) {
			const memberIdent = readJavaScriptIdentifierAt(code, probe, limit);
			if (!memberIdent) break;
			const key = memberIdent.name;
			if (value.kind === "method" && (key === "call" || key === "apply")) {
				const callProbe = skipJavaScriptTriviaWithin(code, memberIdent.end, limit);
				if (code[callProbe] === "(") {
					callParenAt = callProbe;
					invocation = key;
					end = callProbe;
					break;
				}
			}
			if (value.kind === "namespace" && value.module === "process" && key === "getBuiltinModule") {
				const callProbe = skipJavaScriptTriviaWithin(code, memberIdent.end, limit);
				if (code[callProbe] === "(") {
					const call = readJavaScriptCall(code, callProbe, limit);
					const first = call.args[0];
					const literal =
						first === undefined
							? null
							: resolveJavaScriptConstantString(first, memberIdent.end, state.assignments);
					const kind = literal === null ? null : javascriptFsModuleKind(literal);
					value =
						literal === null
							? { kind: "dynamic-module" }
							: kind
								? { kind: "namespace", module: kind }
								: { kind: "unknown" };
					cursor = call.end;
					end = cursor;
					member = null;
					continue;
				}
				value = { kind: "unknown" };
				cursor = memberIdent.end;
				end = cursor;
				continue;
			}
			member = key;
			memberUnresolved = false;
			value = applyJavaScriptMember(value, key, false);
			cursor = memberIdent.end;
			end = cursor;
			continue;
		}
		if (code[probe] === "(") {
			callParenAt = probe;
			end = probe;
			break;
		}
		break;
	}
	return { value, member, memberUnresolved, callParenAt, invocation, end, rootName };
}

function addJavaScriptDestructuredAliases(
	patternText: string,
	patternOffset: number,
	module: JsBuiltinModuleKind,
	state: JsAliasState,
): void {
	let cursor = 0;
	while (cursor < patternText.length) {
		cursor = skipJavaScriptTrivia(patternText, cursor);
		if (cursor >= patternText.length) break;
		if (patternText[cursor] === ",") {
			cursor += 1;
			continue;
		}
		const entry = readArg(patternText, cursor);
		if (!entry) break;
		cursor = entry.end;
		if (patternText[cursor] === ",") cursor += 1;
		const raw = entry.raw.trim();
		if (!raw || raw.startsWith("...")) continue;
		let key: string | null = null;
		let local: string | null = null;
		if (raw.startsWith("[")) {
			const bracket = readJavaScriptBracketMember(raw, 0, raw.length);
			if (!bracket) continue;
			key = resolveJavaScriptConstantString(bracket.raw, patternOffset, state.assignments);
			let rest = raw.slice(bracket.end).trim();
			if (!rest.startsWith(":")) continue;
			rest = rest.slice(1).trim();
			local = readJavaScriptIdentifierAt(rest, 0, rest.length)?.name ?? null;
		} else if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith("`")) {
			if (raw.startsWith("`")) {
				const template = readJavaScriptTemplate(raw, 0);
				if (!template) continue;
				key = simpleLiteral(raw.slice(0, template.end));
				const rest = raw.slice(template.end).trim();
				if (rest.startsWith(":"))
					local = readJavaScriptIdentifierAt(rest.slice(1).trim(), 0, rest.length)?.name ?? null;
			} else {
				const token = readJavaScriptStringLiteralToken(raw, 0);
				if (!token) continue;
				key = token.value;
				const rest = raw.slice(token.end).trim();
				if (rest.startsWith(":"))
					local = readJavaScriptIdentifierAt(rest.slice(1).trim(), 0, rest.length)?.name ?? null;
			}
		} else {
			const ident = readJavaScriptIdentifierAt(raw, 0, raw.length);
			if (!ident) continue;
			key = ident.name;
			const rest = raw.slice(ident.end).trim();
			if (rest.startsWith(":")) {
				const after = rest.slice(1).trim();
				local = readJavaScriptIdentifierAt(after, 0, after.length)?.name ?? null;
			} else if (rest === "" || rest.startsWith("=")) local = ident.name;
		}
		if (!key || !local) continue;
		if ((module === "fs" || module === "fsPromises") && key === "promises") {
			state.namespaces.set(local, "fsPromises");
		} else if (module === "process" && key === "getBuiltinModule") {
			// process.getBuiltinModule is resolved as a call expression, not a namespace method.
		} else {
			state.methods.set(local, { module, method: key });
		}
	}
}

function findJavaScriptStatementExpressionEnd(code: string, start: number): number {
	let cursor = start;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	while (cursor < code.length) {
		if (code[cursor] === "`") {
			const template = readJavaScriptTemplate(code, cursor);
			if (template) {
				cursor = template.end;
				continue;
			}
			return code.length;
		}
		if (code[cursor] === "/") {
			const regexEnd = skipJavaScriptRegex(code, cursor);
			if (regexEnd !== undefined && regexEnd > cursor) {
				cursor = regexEnd;
				continue;
			}
		}
		const noise = skipNoise(code, cursor, "js");
		if (noise !== cursor) {
			cursor = noise;
			continue;
		}
		const ch = code[cursor];
		if (ch === "(") paren += 1;
		else if (ch === ")") paren = Math.max(0, paren - 1);
		else if (ch === "[") bracket += 1;
		else if (ch === "]") bracket = Math.max(0, bracket - 1);
		else if (ch === "{") brace += 1;
		else if (ch === "}") {
			if (brace === 0 && paren === 0 && bracket === 0) return cursor;
			brace = Math.max(0, brace - 1);
		}
		if (paren === 0 && bracket === 0 && brace === 0) {
			if (ch === ";" || ch === ",") return cursor;
			if (ch === "\n" || ch === "\r") {
				let lookback = cursor - 1;
				while (lookback >= start && /[ \t]/.test(code[lookback] ?? "")) lookback -= 1;
				const previousChar = code[lookback] ?? "";
				if (lookback >= start && /[+\-*/%&|^?:.]/.test(previousChar)) {
					cursor += 1;
					continue;
				}
				return cursor;
			}
		}
		cursor += 1;
	}
	return cursor;
}

function collectJavaScriptAliasState(script: string): JsAliasState {
	const state: JsAliasState = {
		namespaces: new Map(),
		methods: new Map(),
		assignments: collectSimpleInterpreterAssignments(script, "js"),
	};
	for (const module of ["fs", "fsPromises", "child_process"] as const) {
		const bindings = collectJavaScriptModuleBindings(script, source => javascriptFsModuleKind(source) === module);
		for (const entry of bindings.named) {
			if (module === "fs" && entry.imported === "promises") state.namespaces.set(entry.local, "fsPromises");
			else state.methods.set(entry.local, { module, method: entry.imported });
		}
		for (const local of bindings.namespaces) state.namespaces.set(local, module);
		for (const local of bindings.defaults) state.namespaces.set(local, module);
	}
	let index = 0;
	while (index < script.length) {
		if (script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (template) {
				index = template.end;
				continue;
			}
		}
		if (script[index] === "/") {
			const regexEnd = skipJavaScriptRegex(script, index);
			if (regexEnd !== undefined && regexEnd > index) {
				index = regexEnd;
				continue;
			}
		}
		const noise = skipNoise(script, index, "js");
		if (noise !== index) {
			index = noise;
			continue;
		}
		if (!/[A-Za-z_$]/.test(script[index] ?? "") || /[\w$]/.test(script[index - 1] ?? "")) {
			index += 1;
			continue;
		}
		const keyword = /^(?:const|let|var)(?![\w$])/.exec(script.slice(index));
		if (!keyword) {
			index += 1;
			continue;
		}
		let cursor = skipJavaScriptTrivia(script, index + keyword[0].length);
		while (cursor < script.length) {
			cursor = skipJavaScriptTrivia(script, cursor);
			const ch = script[cursor];
			let lhsKind: "ident" | "destructure" | null = null;
			let lhsName = "";
			let patternText = "";
			let patternOffset = cursor;
			if (ch === "{") {
				const close = skipJavaScriptBalancedBraces(script, cursor);
				if (close === undefined) break;
				lhsKind = "destructure";
				patternText = script.slice(cursor + 1, close);
				patternOffset = cursor + 1;
				cursor = close + 1;
			} else if (/[A-Za-z_$]/.test(ch ?? "")) {
				const lhsIdent = readJavaScriptIdentifierAt(script, cursor);
				if (!lhsIdent) break;
				lhsKind = "ident";
				lhsName = lhsIdent.name;
				cursor = lhsIdent.end;
			} else break;
			cursor = skipJavaScriptTrivia(script, cursor);
			if (script[cursor] !== "=" || script[cursor + 1] === "=" || script[cursor + 1] === ">") break;
			cursor = skipJavaScriptTrivia(script, cursor + 1);
			const rhsStart = cursor;
			const rhsEnd = findJavaScriptStatementExpressionEnd(script, rhsStart);
			const parsed = parseJavaScriptExpressionValue(script, rhsStart, rhsEnd, state);
			if (lhsKind === "ident") {
				if (parsed.value.kind === "namespace") state.namespaces.set(lhsName, parsed.value.module);
				else if (parsed.value.kind === "method")
					state.methods.set(lhsName, { module: parsed.value.module, method: parsed.value.method });
			} else if (lhsKind === "destructure" && parsed.value.kind === "namespace") {
				addJavaScriptDestructuredAliases(patternText, patternOffset, parsed.value.module, state);
			}
			cursor = skipJavaScriptTrivia(script, Math.min(rhsEnd, script.length));
			if (script[cursor] === ",") {
				cursor += 1;
				continue;
			}
			break;
		}
		index = Math.max(cursor, index + keyword[0].length);
	}
	return state;
}

function skipPythonInlineTrivia(code: string, index: number): number {
	let cursor = index;
	while (cursor < code.length) {
		const ch = code[cursor] ?? "";
		if (/\s/.test(ch)) {
			cursor += 1;
			continue;
		}
		if (ch === "#") {
			const end = code.indexOf("\n", cursor);
			cursor = end < 0 ? code.length : end;
			continue;
		}
		break;
	}
	return cursor;
}

function readPythonCallArguments(code: string, openParenAt: number): { args: string[]; end: number } {
	const args: string[] = [];
	let cursor = openParenAt + 1;
	while (cursor < code.length) {
		cursor = skipPythonInlineTrivia(code, cursor);
		if (cursor >= code.length) return { args, end: code.length };
		if (code[cursor] === ")") return { args, end: cursor + 1 };
		const argument = readArg(code, cursor);
		if (!argument) {
			const end = code.indexOf(")", cursor);
			return { args, end: end < 0 ? code.length : end + 1 };
		}
		args.push(argument.raw);
		cursor = skipPythonInlineTrivia(code, argument.end);
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") return { args, end: cursor + 1 };
		return { args, end: cursor };
	}
	return { args, end: cursor };
}

function preprocessPythonReflectiveCalls(code: string, aliases: PythonFileImportAliases | undefined): string {
	let result = "";
	let index = 0;
	const knownModule = (raw: string): string | null => {
		const trimmed = raw.trim();
		if (!/^[A-Za-z_]\w*$/.test(trimmed)) return null;
		const imported = aliases?.modules.get(trimmed);
		const module =
			imported ?? (["os", "posix", "shutil", "pathlib", "io", "codecs"].includes(trimmed) ? trimmed : undefined);
		if (!module) return null;
		return module === "posix" ? "os" : module;
	};
	while (index < code.length) {
		const noise = skipNoise(code, index, "py");
		if (noise !== index) {
			result += code.slice(index, noise);
			index = noise;
			continue;
		}
		const previous = code[index - 1] ?? "";
		if (/[A-Za-z0-9_]/.test(previous) || !/[A-Za-z_]/.test(code[index] ?? "")) {
			result += code[index] ?? "";
			index += 1;
			continue;
		}
		const identifier = readOtherScriptIdentifier(code, index);
		if (!identifier) {
			result += code[index] ?? "";
			index += 1;
			continue;
		}
		const word = identifier.name;
		if (word === "importlib") {
			const dotAt = skipPythonInlineTrivia(code, identifier.end);
			if (code[dotAt] === ".") {
				const memberAt = skipPythonInlineTrivia(code, dotAt + 1);
				const member = readOtherScriptIdentifier(code, memberAt);
				if (member?.name === "import_module") {
					const callAt = skipPythonInlineTrivia(code, member.end);
					if (code[callAt] === "(") {
						const call = readPythonCallArguments(code, callAt);
						if (call.args.length === 1) {
							const literal = simpleLiteral(call.args[0] ?? "");
							const module = literal === null ? null : knownModule(literal);
							if (module) {
								result += module;
								index = call.end;
								continue;
							}
						}
					}
				}
			}
			result += word;
			index = identifier.end;
			continue;
		}
		if (word !== "__import__" && word !== "getattr") {
			result += word;
			index = identifier.end;
			continue;
		}
		const cursor = skipPythonInlineTrivia(code, identifier.end);
		if (code[cursor] !== "(") {
			result += word;
			index = identifier.end;
			continue;
		}
		const call = readPythonCallArguments(code, cursor);
		if (word === "__import__") {
			if (call.args.length === 1) {
				const literal = simpleLiteral(call.args[0] ?? "");
				const module = literal === null ? null : knownModule(literal);
				if (module) {
					result += module;
					index = call.end;
					continue;
				}
			}
			result += word;
			index = identifier.end;
			continue;
		}
		if (call.args.length === 2) {
			const attrLiteral = simpleLiteral(call.args[1] ?? "");
			const receiver = (call.args[0] ?? "").trim();
			const module = knownModule(receiver);
			const attribute = attrLiteral;
			if (attribute !== null) {
				const moduleMethod =
					module === "os" || module === "shutil"
						? PY_OS_MUTATORS.has(attribute)
						: (module === "io" || module === "codecs") && attribute === "open";
				const pathMethod =
					/^(?:write_\w+|open|touch|unlink|rmdir|mkdir|chmod|lchmod|rename|replace|symlink_to|hardlink_to)$/.test(
						attribute,
					) && /^(?:[A-Za-z_]\w*\.)?Path\s*\(/.test(receiver);
				if (moduleMethod || pathMethod) {
					result += `${receiver}.${attribute}`;
					index = call.end;
					continue;
				}
			}
		}
		result += word;
		index = identifier.end;
	}
	return result;
}

/** Calls inside strings or comments are skipped. A non-literal write path fails closed. */
function pythonImportStatementIdentifierAt(code: string, index: number): boolean {
	const lineStart = code.lastIndexOf("\n", index - 1) + 1;
	const before = code.slice(lineStart, index);
	const statement = before.slice(before.lastIndexOf(";") + 1);
	return /^\s*import\s+[^;]*$/.test(statement) || /^\s*from\s+[^;]*$/.test(statement);
}

function scanInterpreterWrites(
	code: string,
	language: "py" | "js" | OtherScriptLanguage,
	targets: ExtractedTargets,
	scriptDir?: string,
	cwd?: string | null,
): void {
	if (language !== "py" && language !== "js") {
		scanOtherScriptLanguageWrites(code, language, targets, scriptDir);
		return;
	}
	let index = 0;
	const recognizedPathMethodIndexes = new Set<number>();
	if (language === "py") {
		const reflectiveAliases = collectPythonFileImportAliases(code);
		code = preprocessPythonReflectiveCalls(code, reflectiveAliases);
	}
	const jsAliasState = language === "js" ? collectJavaScriptAliasState(code) : undefined;
	const pythonAliases = language === "py" ? collectPythonFileImportAliases(code) : undefined;
	const bunShellBindings = language === "js" ? collectJavaScriptShellTemplateBindings(code) : new Set<string>();
	const assignments = collectSimpleInterpreterAssignments(code, language);
	const maskedCode = maskInterpreterExecutableCode(code, language);
	let scriptRelativeBase: string | undefined;
	const pythonGlobTaint =
		language === "py" ? analyzePythonGlobWriteTaint(code, maskedCode, assignments, scriptDir) : undefined;
	const onPythonWrite = pythonGlobTaint
		? (raw: string | undefined, position: number): void => {
				for (const reference of pythonGlobTaint.refsForDestination(raw, position)) {
					addPathReference(targets, reference);
				}
			}
		: undefined;
	while (index < code.length) {
		if (language === "js") {
			const bunTemplateAt = bunShellTemplateStart(code, index, bunShellBindings);
			if (bunTemplateAt !== undefined) {
				const template = readJavaScriptTemplate(code, bunTemplateAt);
				if (!template) {
					targets.explicitMutation = true;
					targets.unknown = true;
					return;
				}
				for (const expression of template.expressions) {
					scanInterpreterWrites(expression, "js", targets, scriptDir, cwd);
				}
				const shellText =
					template.expressions.length > 0 ? template.literals.join("") : (template.literals[0] ?? "");
				if (shellText.trim().length > 0) {
					const nested = extractBashTargets({ command: shellText }, 1, false, cwd, undefined, true);
					mergeExtractedTargets(targets, nested);
				}
				if (template.expressions.length > 0) {
					targets.explicitMutation = true;
					targets.unknown = true;
					addUndeterminedDetail(
						targets,
						"a Bun shell template contains an interpolated command, operand, or write destination",
					);
				}
				index = template.end;
				continue;
			}
		}
		if (language === "js" && code[index] === "`") {
			const template = readJavaScriptTemplate(code, index);
			if (template) {
				for (const expression of template.expressions) {
					scanInterpreterWrites(expression, "js", targets, scriptDir, cwd);
				}
				index = template.end;
				continue;
			}
			targets.explicitMutation = true;
			targets.unknown = true;
			return;
		}
		if (language === "js" && code[index] === "/" && code[index + 1] !== "/" && code[index + 1] !== "*") {
			const regexEnd = skipJavaScriptRegex(code, index);
			if (regexEnd !== undefined && regexEnd > index) {
				index = regexEnd;
				continue;
			}
		}
		const trivia = skipNoise(code, index, language);
		if (trivia !== index) {
			if (language === "py" && pythonFStringContainsDynamicExecution(code, index, trivia)) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
			index = trivia;
			continue;
		}
		if (
			INTERPRETER_OUTPUT_METHOD_ASSIGNMENT_RE.test(code.slice(index)) ||
			INTERPRETER_OUTPUT_STREAM_MUTATION_RE.test(code.slice(index))
		) {
			targets.explicitMutation = true;
			targets.unknown = true;
			return;
		}
		const previous = index === 0 ? "" : (code[index - 1] ?? "");
		if ((index > 0 && /[\w]/.test(previous)) || !/[A-Za-z_]/.test(code[index] ?? "")) {
			index += 1;
			continue;
		}
		const ident = /^[A-Za-z_]\w*/.exec(code.slice(index));
		if (!ident) {
			index += 1;
			continue;
		}
		const name = ident[0];
		if (
			language === "py" &&
			((PYTHON_DYNAMIC_EXECUTION_IDENTIFIER_RE.test(name) && !pythonImportStatementIdentifierAt(code, index)) ||
				PYTHON_SYS_MODULES_RE.test(code.slice(index)))
		) {
			targets.explicitMutation = true;
			targets.unknown = true;
			return;
		}
		let receiverDot = index - 1;
		while (receiverDot >= 0 && /\s/.test(code[receiverDot] ?? "")) receiverDot -= 1;
		const unresolvedPathMethod =
			language === "py" &&
			code[receiverDot] === "." &&
			(/^write_\w+$/.test(name) || PYTHON_PATH_MUTATING_METHODS.has(name) || name === "touch" || name === "open");
		if (unresolvedPathMethod && !recognizedPathMethodIndexes.has(index)) {
			const callAt = skipCallGap(code, index + name.length);
			if (code[callAt] === "(") {
				if (name === "open") {
					const receiverName = pythonMemberReceiverName(code, receiverDot);
					const receiverModule = receiverName
						? (pythonAliases?.modules.get(receiverName) ??
							(receiverName === "io" || receiverName === "codecs" || receiverName === "os"
								? receiverName
								: undefined))
						: undefined;
					if (receiverModule === "io" || receiverModule === "codecs") {
						const details = pythonOpenDetails(code, callAt + 1);
						if (details)
							literalWrite(
								targets,
								details.file,
								details.writes,
								assignments,
								index,
								scriptDir,
								onPythonWrite,
								scriptRelativeBase,
							);
						else {
							targets.explicitMutation = true;
							targets.unknown = true;
						}
					} else if (receiverModule === "os") {
						const details = pythonOsOpenDetails(code, callAt + 1);
						if (details)
							literalWrite(
								targets,
								details.path,
								details.writes,
								assignments,
								index,
								scriptDir,
								onPythonWrite,
								scriptRelativeBase,
							);
						else {
							targets.explicitMutation = true;
							targets.unknown = true;
						}
					} else {
						const writes = pythonUnknownReceiverOpenWrites(code, callAt);
						if (writes !== false) {
							targets.explicitMutation = true;
							targets.unknown = true;
							const receiverRaw = interpreterReceiverExpression(code, maskedCode, receiverDot);
							if (receiverRaw) onPythonWrite?.(receiverRaw, index);
							const first = readArg(code, callAt + 1);
							if (first) {
								onPythonWrite?.(first.raw, index);
								addDestinationGjcReferences(
									first.raw,
									targets,
									destinationEvaluationContext(assignments, index, scriptDir),
								);
							}
						}
					}
				} else {
					targets.explicitMutation = true;
					const receiverRaw = interpreterReceiverExpression(code, maskedCode, receiverDot);
					if (receiverRaw) onPythonWrite?.(receiverRaw, index);
					const receiver = receiverRaw
						? evaluateDestinationExpression(
								receiverRaw,
								knownDestinationPathBase(""),
								targets,
								"",
								destinationEvaluationContext(assignments, index, scriptDir),
							)
						: UNKNOWN_DESTINATION_PATH_BASE;
					if (!receiver.unknown && receiver.value.trim().length > 0)
						addPath(targets, applyScriptCwdBase(receiver.value.trim(), scriptRelativeBase));
					else targets.unknown = true;
				}
				index = Math.max(callAt + 1, index + name.length);
				continue;
			}
		}
		if ((name === "write" || name === "append") && previous === ".") {
			index += name.length;
			continue;
		}
		let cursor = skipCallGap(code, index + name.length);
		let dotted = "";
		let jsAliasModule: JsCallModuleKind | undefined;
		let jsParsedCall: JsParsedChain | undefined;
		let jsInvocation: "call" | "apply" | null = null;
		if (language === "js" && jsAliasState) {
			const parsed = parseJavaScriptExpressionValue(code, index, code.length, jsAliasState);
			if (parsed.callParenAt !== null) {
				if (
					parsed.memberUnresolved &&
					parsed.value.kind === "unresolved-member" &&
					(parsed.value.module === "fs" ||
						parsed.value.module === "fsPromises" ||
						parsed.value.module === "child_process" ||
						parsed.value.module === "bun" ||
						parsed.value.module === "deno" ||
						parsed.value.module === "dynamic")
				) {
					targets.explicitMutation = true;
					targets.unknown = true;
					const first = readArg(code, parsed.callParenAt + 1);
					if (first) {
						const context = destinationEvaluationContext(assignments, index, scriptDir);
						const evaluated = evaluateDestinationExpression(
							first.raw,
							knownDestinationPathBase(""),
							targets,
							"",
							context,
						);
						if (!evaluated.unknown && evaluated.value.replace(/\\/g, "/").split("/").includes(".gjc")) {
							addPath(targets, applyScriptCwdBase(evaluated.value, scriptRelativeBase));
						} else if (first.raw.includes(".gjc")) {
							addDestinationGjcReferences(first.raw, targets, context);
						}
						index = Math.max(first.end, index + 1);
					} else {
						index = Math.max(parsed.callParenAt + 1, index + 1);
					}
					addUndeterminedDetail(targets, "a file-backed script calls an unresolved member of a filesystem object");
					continue;
				}
				if (parsed.value.kind === "method" || parsed.member !== null) {
					dotted = parsed.member ?? (parsed.value.kind === "method" ? parsed.value.method : "");
					if (parsed.value.kind === "method") jsAliasModule = parsed.value.module;
					cursor = parsed.callParenAt;
					jsParsedCall = parsed;
					jsInvocation = parsed.invocation;
				}
			}
		}
		if (!jsParsedCall) {
			cursor = skipCallGap(code, index + name.length);
			if (code[cursor] === ".") {
				const methodAt = skipCallGap(code, cursor + 1);
				const dot = /^\w+/.exec(code.slice(methodAt));
				dotted = dot?.[0] ?? "";
				cursor = methodAt + dotted.length;
			}
		}
		const paren = /^\s*\(/.exec(code.slice(cursor));
		const importedDirect = language === "py" && dotted === "" ? pythonAliases?.direct.get(name) : undefined;
		const importedModule = language === "py" ? pythonAliases?.modules.get(name) : undefined;
		const effectiveName = importedDirect?.name ?? name;
		const helper = (effectiveName === "write" || effectiveName === "append") && dotted === "";
		const open = (name === "open" && language === "py") || (name === "openSync" && language === "js");
		const pathCtor =
			(dotted === "" &&
				(name === "Path" || (importedDirect?.module === "pathlib" && importedDirect.name === "Path"))) ||
			(language === "py" && dotted === "Path" && (name === "pathlib" || importedModule === "pathlib"));
		const moduleName =
			importedModule ??
			(name === "os" || name === "shutil" || name === "io" || name === "codecs"
				? (name as "os" | "shutil" | "io" | "codecs")
				: undefined);
		const starMutator =
			dotted === "" &&
			((pythonAliases?.star.has("os") ?? false) || (pythonAliases?.star.has("shutil") ?? false)) &&
			PY_OS_MUTATORS.has(name);
		const osCall =
			language === "py" &&
			((importedDirect !== undefined &&
				(importedDirect.module === "os" || importedDirect.module === "shutil") &&
				PY_OS_MUTATORS.has(importedDirect.name)) ||
				((moduleName === "os" || moduleName === "shutil") && PY_OS_MUTATORS.has(dotted)) ||
				starMutator);
		const jsOpenCall =
			language === "js" && ((dotted === "" && name === "openSync") || dotted === "openSync" || dotted === "open");
		const pythonOsOpen =
			language === "py" && osCall && (dotted === "open" || (dotted === "" && effectiveName === "open"));
		const jsShellCall =
			language === "js" &&
			(/\bchild_process\b/.test(code) || jsAliasModule === "child_process") &&
			((dotted === "" && JS_CHILD_PROCESS_COMMANDS.has(name)) || JS_CHILD_PROCESS_COMMANDS.has(dotted));
		const jsDenoCall =
			language === "js" && (name === "Deno" || jsAliasModule === "deno") && DENO_WRITE_APIS.has(dotted);
		const jsBunSpawnCall =
			language === "js" &&
			(name === "Bun" || jsAliasModule === "bun") &&
			(dotted === "spawn" || dotted === "spawnSync");
		const jsCall =
			language === "js" &&
			((JS_FS_MUTATORS.has(name) && dotted === "") ||
				JS_FS_MUTATORS.has(dotted) ||
				((name === "Bun" || jsAliasModule === "bun") && dotted === "write") ||
				jsDenoCall);
		const pythonChdir =
			language === "py" &&
			((dotted === "chdir" && moduleName === "os") ||
				(dotted === "" && importedDirect?.module === "os" && importedDirect.name === "chdir"));
		const jsProcessChdir =
			language === "js" &&
			dotted === "chdir" &&
			(jsAliasModule === "process" ||
				(jsParsedCall?.value.kind === "namespace" && jsParsedCall.value.module === "process"));
		if (
			!paren ||
			(!helper &&
				!(open && dotted === "") &&
				!jsOpenCall &&
				!pathCtor &&
				!osCall &&
				!jsCall &&
				!jsShellCall &&
				!jsBunSpawnCall &&
				!pythonChdir &&
				!jsProcessChdir)
		) {
			index += name.length;
			continue;
		}
		const argAt = cursor + paren[0].length;
		let first = readArg(code, argAt);
		let jsApplyArgs: string[] | null = null;
		if (language === "js" && jsInvocation === "call") {
			first = first ? nextCallArg(code, first.end) : null;
		} else if (language === "js" && jsInvocation === "apply") {
			const arrayArg = first ? nextCallArg(code, first.end) : null;
			const parsedArray = arrayArg ? parseLiteralStringArray(arrayArg.raw) : null;
			if (arrayArg && parsedArray) {
				jsApplyArgs = parsedArray;
				first = parsedArray.length > 0 ? { raw: JSON.stringify(parsedArray[0]), end: arrayArg.end } : null;
			} else {
				first = null;
				targets.explicitMutation = true;
				targets.unknown = true;
			}
		}
		if (pythonChdir || jsProcessChdir) {
			if (first) scriptRelativeBase = literalScriptChdirBase(first.raw);
			index = Math.max(first?.end ?? argAt, index + 1);
			continue;
		}
		if (pathCtor) {
			const ctor = readPathConstructor(code, argAt);
			if (!ctor) {
				index += 1;
				continue;
			}
			const method =
				/^\s*\.\s*(write_\w+|open|touch|unlink|rmdir|mkdir|chmod|lchmod|rename|replace|symlink_to|hardlink_to)\s*\(/.exec(
					code.slice(ctor.after),
				);
			if (method) {
				if (ctor.parts.length > 1) {
					recognizedPathMethodIndexes.add(ctor.after + method[0].indexOf(method[1]));
				}
				const writes = method[1] === "open" ? pathlibOpenModeWrites(code, ctor.after) : true;
				if (writes !== false) {
					targets.explicitMutation = true;
					const context = destinationEvaluationContext(assignments, index, scriptDir);
					const receiver = literalPathReceiver(ctor.parts, targets, context);
					if (writes === null || receiver === null || receiver.length === 0) {
						targets.unknown = true;
						addDestinationGjcReferencesForPathParts(ctor.parts, targets, context);
					} else addPath(targets, applyScriptCwdBase(receiver, scriptRelativeBase));
					if (method[1] === "rename" || method[1] === "replace") {
						const callAt = ctor.after + method[0].indexOf("(");
						const destination = readArg(code, callAt + 1);
						if (!destination) targets.unknown = true;
						else
							literalWrite(
								targets,
								destination.raw,
								true,
								assignments,
								index,
								scriptDir,
								onPythonWrite,
								scriptRelativeBase,
							);
					} else if (method[1] === "symlink_to" || method[1] === "hardlink_to") {
						// The link receiver aliases its target operand; a later write through
						// the fresh link reaches runtime-owned `.gjc/**` when the target does.
						const callAt = ctor.after + method[0].indexOf("(");
						const targetArg = readArg(code, callAt + 1);
						const literalTarget = targetArg ? simpleLiteral(targetArg.raw) : null;
						if (literalTarget === null || literalTarget.length === 0) targets.unknown = true;
						else addAliasSource(targets, literalTarget);
					}
				}
			}
			// Extra segments stay in the argument walk so a nested mutator is still recorded.
			index =
				ctor.parts.length > 1 ? index + name.length : Math.max(ctor.after + (method?.[0].length ?? 0), index + 1);
			continue;
		}
		if (!first) {
			if (jsOpenCall) {
				index = Math.max(argAt, index + name.length);
				continue;
			}
			literalWrite(targets, undefined, null, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
			index = Math.max(argAt, index + 1);
			continue;
		}
		if (jsBunSpawnCall) {
			const request = parseBunSpawnRequest(first.raw, assignments, index, cwd);
			if (request) {
				let spawnCwd = request.cwd;
				if (first.raw.trim().startsWith("[")) {
					const optionsArg = nextCallArg(code, first.end);
					if (optionsArg) {
						spawnCwd = parseSpawnOptionsCwd(optionsArg.raw, assignments, index, cwd);
					}
				}
				if (request.argv && request.argv.length > 0) {
					mergeArgvTargets(request.argv, targets, { cwd: spawnCwd, baseCwd: cwd });
				} else {
					targets.explicitMutation = true;
					targets.unknown = true;
				}
			} else {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			index = Math.max(first.end, index + 1);
			continue;
		}
		if (jsShellCall) {
			const command = simpleLiteral(first.raw);
			if (command !== null) {
				let argv: string[] | null = null;
				let childCwd: string | null | undefined;
				const callName = dotted || effectiveName;
				const argvCommand = JS_CHILD_PROCESS_ARGV_COMMANDS.has(callName);
				const argvArg = nextCallArg(code, first.end);
				if (argvArg) {
					const argText = argvArg.raw.trim();
					if (argText.startsWith("[")) {
						if (argvCommand) {
							const parsed = parseLiteralStringArray(argvArg.raw);
							if (parsed) argv = [command, ...parsed];
							else {
								targets.explicitMutation = true;
								targets.unknown = true;
							}
							const optionsArg = nextCallArg(code, argvArg.end);
							if (optionsArg) {
								childCwd = parseSpawnOptionsCwd(optionsArg.raw, assignments, index, cwd);
							}
						}
					} else if (argText.startsWith("{")) {
						childCwd = parseSpawnOptionsCwd(argvArg.raw, assignments, index, cwd);
					} else {
						// A dynamic arguments/options argument could carry a cwd the child
						// depends on; keep the child command visible but undetermined.
						childCwd = null;
					}
				}
				if (argv) mergeArgvTargets(argv, targets, { cwd: childCwd, baseCwd: cwd });
				else mergeChildShellTargets(command, targets, { cwd: childCwd, baseCwd: cwd });
			} else {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			index = Math.max(first.end, index + 1);
			continue;
		}
		if (pythonOsOpen) {
			const details = pythonOsOpenDetails(code, argAt);
			if (details)
				literalWrite(
					targets,
					details.path,
					details.writes,
					assignments,
					index,
					scriptDir,
					onPythonWrite,
					scriptRelativeBase,
				);
			else {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			index = Math.max(first.end, index + 1);
			continue;
		}
		if ((open && dotted === "") || jsOpenCall) {
			if (language === "py" && open && dotted === "") {
				const details = pythonOpenDetails(code, argAt);
				if (details)
					literalWrite(
						targets,
						details.file,
						details.writes,
						assignments,
						index,
						scriptDir,
						onPythonWrite,
						scriptRelativeBase,
					);
				else {
					targets.explicitMutation = true;
					targets.unknown = true;
				}
			} else {
				literalWrite(
					targets,
					first.raw,
					jsOpenModeWrites(code, first),
					assignments,
					index,
					scriptDir,
					onPythonWrite,
					scriptRelativeBase,
				);
			}
			index = Math.max(first.end, index + 1);
			continue;
		}
		const mutatorName = dotted || effectiveName;
		const firstArg = language === "py" ? pythonArgument(first.raw) : { name: null, value: first.raw };
		const firstValue = language === "py" ? firstArg.value : first.raw;
		if (language === "py" && COPY_SOURCE_MUTATORS.has(mutatorName)) {
			const second = nextCallArg(code, first.end);
			let destination: string | undefined;
			if (firstArg.name !== null && PYTHON_DESTINATION_KEYWORDS.has(firstArg.name)) destination = firstArg.value;
			if (second) {
				const secondArg = pythonArgument(second.raw);
				if (secondArg.name === null || PYTHON_DESTINATION_KEYWORDS.has(secondArg.name))
					destination = secondArg.value;
			}
			if (destination !== undefined)
				literalWrite(targets, destination, true, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
			else literalWrite(targets, undefined, null, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
			index = Math.max(second?.end ?? first.end, index + 1);
			continue;
		}
		const recursiveDelete =
			(language === "py" && (dotted === "rmtree" || effectiveName === "rmtree")) ||
			(language === "js" &&
				(dotted === "rmSync" ||
					dotted === "rm" ||
					(dotted === "" && (effectiveName === "rmSync" || effectiveName === "rm"))) &&
				hasRecursiveOptionAfter(code, first.end));
		if (!COPY_SOURCE_MUTATORS.has(mutatorName))
			literalWrite(targets, firstValue, true, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
		if (recursiveDelete) {
			let literal = simpleLiteral(firstValue);
			if (literal === null) {
				const identifier = firstValue.trim();
				if (/^[A-Za-z_$][\w$]*$/.test(identifier)) literal = assignments.resolve(identifier, index) ?? null;
			}
			if (literal && literal.length > 0) addRecursivePath(targets, applyScriptCwdBase(literal, scriptRelativeBase));
		}
		let end = first.end;
		if (TWO_ARG_MUTATORS.has(mutatorName)) {
			const second = jsApplyArgs
				? jsApplyArgs.length > 1
					? { raw: JSON.stringify(jsApplyArgs[1]), end: first.end }
					: null
				: nextCallArg(code, first.end);
			if (!second)
				literalWrite(targets, undefined, null, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
			else {
				const secondValue = language === "py" ? pythonArgument(second.raw).value : second.raw;
				literalWrite(targets, secondValue, true, assignments, index, scriptDir, onPythonWrite, scriptRelativeBase);
				end = second.end;
			}
		}
		index = Math.max(end, index + 1);
	}
}

function extractCodeToolTargets(toolName: string, args: unknown): ExtractedTargets {
	const targets: ExtractedTargets = { paths: [], unknown: false };
	const record = getRecord(args);
	if (!record) {
		targets.unknown = true;
		targets.explicitMutation = true;
		return targets;
	}
	if (toolName === "python") {
		if ((safeString(record.action) || "execute") === "clear") return targets;
		if (typeof record.code !== "string" || record.code.trim() === "") return targets;
		collectGjcPathReferences(stripInterpreterNoiseForReferences(record.code, "py"), targets);
		scanInterpreterWrites(record.code, "py", targets);
		collectPythonSystemWrites(record.code, targets, 0, false);
		return targets;
	}
	if (!Array.isArray(record.cells)) {
		targets.unknown = true;
		targets.explicitMutation = true;
		return targets;
	}
	for (const cell of record.cells) {
		const cellRecord = getRecord(cell);
		if (typeof cellRecord?.code !== "string") {
			targets.unknown = true;
			targets.explicitMutation = true;
			continue;
		}
		if (cellRecord.language === "py") {
			collectGjcPathReferences(stripInterpreterNoiseForReferences(cellRecord.code, "py"), targets);
			scanInterpreterWrites(cellRecord.code, "py", targets);
			collectPythonSystemWrites(cellRecord.code, targets, 0, false);
		} else if (cellRecord.language === "js") {
			collectGjcPathReferences(stripInterpreterNoiseForReferences(cellRecord.code, "js"), targets);
			scanInterpreterWrites(cellRecord.code, "js", targets);
			if (
				interpreterCodeContainsWriteApi(cellRecord.code, "js") ||
				javaScriptLoadsWorkerOrUndetermined(cellRecord.code)
			) {
				targets.unknown = true;
				targets.explicitMutation = true;
			}
		} else {
			targets.unknown = true;
			targets.explicitMutation = true;
		}
	}
	return targets;
}

function extractSubsessionTargets(args: unknown): ExtractedTargets {
	const record = getRecord(args);
	if (record?.action !== "spawn" || record.worktree === undefined || record.worktree === false)
		return { paths: [], unknown: false };
	// Model-triggered worktree preparation materializes a repository worktree and branch.
	return { paths: [], unknown: true, explicitMutation: true };
}

function extractTargets(tool: ToolWithEditMode, args: unknown, cwd?: string): ExtractedTargets {
	if (tool.name === "write") return extractWriteTargets(args);
	if (tool.name === "ast_edit") return extractAstEditTargets(args);
	if (tool.name === "edit") return extractEditTargets(args, tool);
	if (tool.name === "bash") return extractBashTargets(args, 0, false, cwd);
	if (tool.name === "github") return extractGithubTargets(args);
	if (tool.name === "python" || tool.name === "eval") return extractCodeToolTargets(tool.name, args);
	if (tool.name === "subsession") return extractSubsessionTargets(args);
	return { paths: [], unknown: true };
}

function stripSelectorBase(rawPath: string): string {
	const archiveOrSqlite = rawPath.match(ARCHIVE_OR_SQLITE_BASE_RE);
	if (archiveOrSqlite?.[1]) return archiveOrSqlite[1];
	return rawPath;
}

function resolveRawPath(cwd: string, rawPath: string): { absolutePath?: string; unknown: boolean } {
	const normalized = rawPath.trim();
	if (!normalized) return { unknown: true };
	if (normalized === ".") return { absolutePath: path.resolve(cwd), unknown: false };
	if (normalized.startsWith("local://") || normalized.startsWith("local:/")) {
		const options = LocalProtocolHandler.resolveOptions();
		if (!options) return { unknown: true };
		try {
			return { absolutePath: resolveLocalUrlToPath(normalized, options), unknown: false };
		} catch {
			return { unknown: true };
		}
	}
	if (INTERNAL_SCHEME_RE.test(normalized)) return { unknown: true };

	const basePath = stripSelectorBase(normalized);
	try {
		return { absolutePath: resolveToCwd(basePath, cwd), unknown: false };
	} catch {
		return { unknown: true };
	}
}

function relativeGjcSegmentsFromRoot(root: string, absolutePath: string): string[] | null {
	const relative = path.relative(root, path.resolve(absolutePath));
	if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;
	return normalizePosix(relative).split("/").filter(Boolean);
}

function relativeGjcSegments(cwd: string, rawPath: string): string[] | null {
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return null;
	return relativeGjcSegmentsFromRoot(path.resolve(cwd), absolutePath);
}

/** Resolve a workspace symlink alias to the runtime-owned `.gjc/**` target it would write. */
async function canonicalGjcSegments(cwd: string, rawPath: string): Promise<string[] | null> {
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return null;
	const [realCwd, realTarget] = await Promise.all([
		realpathOrSelf(path.resolve(cwd)),
		canonicalizeForContainment(absolutePath),
	]);
	return relativeGjcSegmentsFromRoot(realCwd, realTarget);
}

function blockedWorkflowStateSkill(cwd: string, rawPath: string): CanonicalGjcWorkflowSkill | null {
	const segments = relativeGjcSegments(cwd, rawPath);
	if (segments?.[0] !== ".gjc") return null;
	const generatedRoot = segments[1]?.startsWith(GJC_SESSION_PREFIX) ? segments[2] : segments[1];
	if (generatedRoot === "specs" || generatedRoot === "plans") return null;
	if (generatedRoot !== "state") return null;
	const fileName = segments.at(-1) ?? "";
	for (const skillName of ["deep-interview", "ralplan", "ultragoal"] as const) {
		if (fileName === workflowModeStateFileName(skillName)) return skillName;
	}
	if (fileName === "skill-active-state.json") return "deep-interview";
	return null;
}

function firstBlockedWorkflowStateSkill(cwd: string, targets: ExtractedTargets): CanonicalGjcWorkflowSkill | null {
	for (const rawPath of targets.paths) {
		const skill = blockedWorkflowStateSkill(cwd, rawPath);
		if (skill) return skill;
	}
	return null;
}

function planningSessionDirName(sessionId: string | null | undefined): string | undefined {
	const trimmed = sessionId?.trim();
	if (!trimmed) return undefined;
	return sessionDirName(trimmed);
}

/** Specs and plans are planning-writable. A `_session-` directory must be this session's encoded name. */
function isAllowlistedPath(cwd: string, rawPath: string, sessionId?: string | null): boolean {
	const segments = relativeGjcSegments(cwd, rawPath);
	if (segments?.[0] !== ".gjc") return false;
	const head = segments[1];
	if (head?.startsWith(GJC_SESSION_PREFIX)) {
		const bound = planningSessionDirName(sessionId);
		if (!bound || head !== bound) return false;
		return segments[2] === "specs" || segments[2] === "plans";
	}
	return head === "specs" || head === "plans";
}
/**
 * Project skills (`.gjc/skills/<name>/...`) are user-authored definitions that skill
 * discovery reads and no `gjc` CLI writes, so agent file tools may edit them. The
 * `.gjc/skills` directory itself and every other `.gjc/**` path stay runtime-owned.
 * Segments are already lexically normalized, so `.gjc/skills/../state/x` is `.gjc/state/x`.
 * The real target must also stay inside the real skills root and outside every other
 * real `.gjc/**` location, so a symlink (including a symlinked `.gjc/skills`) or a
 * hardlink cannot redirect the write into workflow state.
 */
async function isAgentWritableGjcSkillPath(cwd: string, rawPath: string, segments: string[]): Promise<boolean> {
	if (segments[0] !== ".gjc" || segments[1] !== "skills" || segments.length < 3) return false;
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return false;
	const gjcRoot = path.join(path.resolve(cwd), ".gjc");
	const [realGjcRoot, realSkillsRoot, realTarget] = await Promise.all([
		canonicalizeForContainment(gjcRoot),
		canonicalizeForContainment(path.join(gjcRoot, "skills")),
		canonicalizeForContainment(absolutePath),
	]);
	if (realTarget === realSkillsRoot || !isPathWithin(realSkillsRoot, realTarget)) return false;
	const realGjcSkillsDir = path.join(realGjcRoot, "skills");
	if (
		isPathWithin(realGjcRoot, realTarget) &&
		(realTarget === realGjcSkillsDir || !isPathWithin(realGjcSkillsDir, realTarget))
	) {
		return false;
	}
	return hasUnsharedFileTarget(cwd, rawPath);
}

function globPatternMatchesLiteral(pattern: string, value: string): boolean {
	const memo = new Map<number, boolean>();
	const keyOf = (patternIndex: number, valueIndex: number): number => patternIndex * 10000 + valueIndex;
	const matchFrom = (patternIndex: number, valueIndex: number): boolean => {
		const key = keyOf(patternIndex, valueIndex);
		const cached = memo.get(key);
		if (cached !== undefined) return cached;
		let patternCursor = patternIndex;
		let valueCursor = valueIndex;
		while (patternCursor < pattern.length) {
			const patternCharacter = pattern[patternCursor]!;
			if (patternCharacter === "*") {
				while (pattern[patternCursor + 1] === "*") patternCursor += 1;
				if (patternCursor === pattern.length - 1) {
					memo.set(key, true);
					return true;
				}
				for (let skip = 0; valueCursor + skip <= value.length; skip++) {
					if (matchFrom(patternCursor + 1, valueCursor + skip)) {
						memo.set(key, true);
						return true;
					}
				}
				memo.set(key, false);
				return false;
			}
			if (valueCursor >= value.length) {
				memo.set(key, false);
				return false;
			}
			const valueCharacter = value[valueCursor]!;
			if (patternCharacter === "?") {
				patternCursor += 1;
				valueCursor += 1;
				continue;
			}
			if (patternCharacter === "[") {
				const close = pattern.indexOf("]", patternCursor + 1);
				if (close === -1) {
					memo.set(key, false);
					return false;
				}
				let classIndex = patternCursor + 1;
				let negated = false;
				if (pattern[classIndex] === "!" || pattern[classIndex] === "^") {
					negated = true;
					classIndex += 1;
				}
				let matched = false;
				while (classIndex < close) {
					if (classIndex + 2 < close && pattern[classIndex + 1] === "-") {
						const low = pattern[classIndex]!;
						const high = pattern[classIndex + 2]!;
						if (valueCharacter >= low && valueCharacter <= high) matched = true;
						classIndex += 3;
					} else {
						if (pattern[classIndex] === valueCharacter) matched = true;
						classIndex += 1;
					}
				}
				if (negated ? matched : !matched) {
					memo.set(key, false);
					return false;
				}
				patternCursor = close + 1;
				valueCursor += 1;
				continue;
			}
			if (patternCharacter !== valueCharacter) {
				memo.set(key, false);
				return false;
			}
			patternCursor += 1;
			valueCursor += 1;
		}
		const result = valueCursor === value.length;
		memo.set(key, result);
		return result;
	};
	return matchFrom(0, 0);
}

/** A literal glob segment starting with `.` that can expand to the `.gjc` name. */
function globSegmentMatchesGjc(segment: string): boolean {
	if (!segment.startsWith(".")) return false;
	if (!segment.includes("*") && !segment.includes("?") && !segment.includes("[")) return false;
	return globPatternMatchesLiteral(segment, ".gjc");
}

function pathHasGjcMatchingGlobSegment(rawPath: string): boolean {
	return rawPath
		.replace(/\\/g, "/")
		.split("/")
		.some(segment => globSegmentMatchesGjc(segment));
}

/** True only when the path's first segment under the project root is a glob that can expand to `.gjc`. */
function pathFirstSegmentMatchesGjcGlob(cwd: string, rawPath: string): boolean {
	const segments = relativeGjcSegments(cwd, rawPath);
	return segments?.[0] !== undefined && globSegmentMatchesGjc(segments[0]);
}

interface ShellGlobPathContext {
	cwdAt: (position: number) => string | null | undefined;
	pwdState: ShellPwdResolution;
}

function recordShellGlobPath(
	targets: ExtractedTargets,
	rawPath: string,
	position: number,
	context: ShellGlobPathContext,
): void {
	if (!pathHasGjcMatchingGlobSegment(rawPath)) return;
	const expanded = expandShellPwdInWord(rawPath, position, context.pwdState);
	if (hasUnresolvedShellExpansion(expanded)) return;
	const effectiveCwd = context.cwdAt(position);
	if (effectiveCwd === null || effectiveCwd === undefined) return;
	const resolved = resolveRawPath(effectiveCwd, expanded);
	if (resolved.unknown || !resolved.absolutePath) return;
	addGlobPathCandidate(targets, resolved.absolutePath);
}

interface TargetPathSnapshot {
	paths: number;
	recursivePaths: number;
	aliasSources: number;
}

function snapshotTargetPathCounts(targets: ExtractedTargets): TargetPathSnapshot {
	return {
		paths: targets.paths.length,
		recursivePaths: targets.recursivePaths?.length ?? 0,
		aliasSources: targets.aliasSources?.length ?? 0,
	};
}

function recordAddedTargetGlobPaths(
	targets: ExtractedTargets,
	before: TargetPathSnapshot,
	position: number,
	onTargetPath?: (rawPath: string, position: number) => void,
	mapTargetPath?: (rawPath: string, position: number) => string,
): void {
	const process = (list: string[], start: number): void => {
		for (let index = start; index < list.length; index++) {
			const rawPath = list[index];
			if (rawPath === undefined) continue;
			onTargetPath?.(rawPath, position);
			const mapped = mapTargetPath?.(rawPath, position);
			if (mapped !== undefined) list[index] = mapped;
		}
	};
	process(targets.paths, before.paths);
	if (targets.recursivePaths) process(targets.recursivePaths, before.recursivePaths);
	if (targets.aliasSources) process(targets.aliasSources, before.aliasSources);
}

async function isBlockedGjcPath(cwd: string, rawPath: string): Promise<boolean> {
	let segments = relativeGjcSegments(cwd, rawPath);
	if (segments?.[0] !== ".gjc") segments = await canonicalGjcSegments(cwd, rawPath);
	if (segments?.[0] !== ".gjc") return false;
	return !(await isAgentWritableGjcSkillPath(cwd, rawPath, segments));
}

async function recursivePathCanReachBlockedGjc(cwd: string, rawPath: string): Promise<boolean> {
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return true;
	const gjcRoot = path.join(path.resolve(cwd), ".gjc");
	const [realRoot, realGjcRoot] = await Promise.all([
		canonicalizeForContainment(absolutePath),
		canonicalizeForContainment(gjcRoot),
	]);
	if (isPathWithin(realGjcRoot, realRoot)) return isBlockedGjcPath(cwd, rawPath);
	return isPathWithin(realRoot, realGjcRoot);
}

async function blockedGjcTargetPaths(
	cwd: string,
	targets: ExtractedTargets,
	options: { skipPlanningAllowlist?: boolean; sessionId?: string | null } = {},
): Promise<string[]> {
	const blocked: string[] = [];
	for (const rawPath of targets.paths) {
		if (options.skipPlanningAllowlist && isAllowlistedPath(cwd, rawPath, options.sessionId)) continue;
		if (await isBlockedGjcPath(cwd, rawPath)) blocked.push(rawPath);
	}
	for (const rawPath of targets.recursivePaths ?? []) {
		if (options.skipPlanningAllowlist && isAllowlistedPath(cwd, rawPath, options.sessionId)) continue;
		if (await recursivePathCanReachBlockedGjc(cwd, rawPath)) blocked.push(rawPath);
	}
	for (const rawPath of targets.aliasSources ?? []) {
		if (await isBlockedGjcPath(cwd, rawPath)) blocked.push(rawPath);
	}
	return blocked;
}

/** Normalize known cwd-relative spellings so a `.gjc` reference can be resolved. */
function normalizeGjcReferencePath(reference: string): string | undefined {
	let value = reference.trim().replace(/\\/g, "/");
	if (!value) return undefined;
	if (value.startsWith("./")) value = value.slice(2);
	value = value.replace(/^\$PWD\//, "").replace(/^\$\{PWD\}\//, "");
	value = value.replace(/^\$GJC_ROOT\//, "").replace(/^\$\{GJC_ROOT\}\//, "");
	// `$(pwd)/.gjc/...`, `process.cwd() + "/.gjc/..."`, and similar cwd-rooted
	// spellings capture a leading slash before `.gjc`. A real absolute path such
	// as `/tmp/.gjc/...` keeps its broader prefix and is not rewritten.
	if (value.startsWith("/.gjc/") || value === "/.gjc") value = value.slice(1);
	if (value.startsWith("~")) return undefined;
	return value;
}

async function blockedGjcReferences(cwd: string, references: readonly string[]): Promise<string[]> {
	const blocked: string[] = [];
	for (const reference of references) {
		const normalized = normalizeGjcReferencePath(reference);
		if (!normalized) continue;
		if ((await isBlockedGjcPath(cwd, normalized)) || pathFirstSegmentMatchesGjcGlob(cwd, normalized)) {
			blocked.push(normalized);
		}
	}
	return blocked;
}

function allTargetsAllowlisted(cwd: string, targets: ExtractedTargets, sessionId?: string | null): boolean {
	return (
		!targets.unknown &&
		targets.paths.length > 0 &&
		targets.paths.every(rawPath => isAllowlistedPath(cwd, rawPath, sessionId))
	);
}

const MAX_FILE_BACKED_INTERPRETER_SCRIPT_BYTES = 64 * 1024;

type FileBackedScriptRead = { ok: true; text: string; resolvedPath: string } | { ok: false; reason: string };

/**
 * Resolve a runtime-followed script operand to its regular file target. A loop,
 * dangling link, or non-regular target stays uninspectable rather than clear.
 */
async function readFileBackedScript(cwd: string, operand: string): Promise<FileBackedScriptRead> {
	if (shellWordHasExpansion(operand) || hasUnquotedGlobCharacters(operand)) {
		return { ok: false, reason: "operand could not be resolved" };
	}
	const cleaned = cleanShellWord(operand);
	if (!cleaned || cleaned === "-") return { ok: false, reason: "operand does not name a script file" };
	const { absolutePath, unknown } = resolveRawPath(cwd, cleaned);
	if (unknown || !absolutePath) return { ok: false, reason: "path could not be resolved" };
	let resolvedPath: string;
	try {
		resolvedPath = await fs.realpath(absolutePath);
	} catch {
		return { ok: false, reason: "unreadable" };
	}
	let before: fsSync.Stats;
	try {
		before = await fs.lstat(resolvedPath);
	} catch {
		return { ok: false, reason: "unreadable" };
	}
	if (!before.isFile()) return { ok: false, reason: "not a regular file" };
	if (before.size > MAX_FILE_BACKED_INTERPRETER_SCRIPT_BYTES) return { ok: false, reason: "oversized" };
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(resolvedPath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.size > MAX_FILE_BACKED_INTERPRETER_SCRIPT_BYTES ||
			stat.dev !== before.dev ||
			stat.ino !== before.ino
		) {
			return {
				ok: false,
				reason: stat.size > MAX_FILE_BACKED_INTERPRETER_SCRIPT_BYTES ? "oversized" : "changed while reading",
			};
		}
		const buffer = await Bun.file(handle.fd).bytes();
		if (buffer.byteLength > MAX_FILE_BACKED_INTERPRETER_SCRIPT_BYTES) return { ok: false, reason: "oversized" };
		const afterHandle = await handle.stat();
		if (
			!afterHandle.isFile() ||
			afterHandle.dev !== before.dev ||
			afterHandle.ino !== before.ino ||
			afterHandle.size !== before.size
		) {
			return { ok: false, reason: "changed while reading" };
		}
		const after = await fs.lstat(resolvedPath).catch(() => undefined);
		if (!after?.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) {
			return { ok: false, reason: "changed while reading" };
		}
		let stillResolved: string;
		try {
			stillResolved = await fs.realpath(absolutePath);
		} catch {
			return { ok: false, reason: "changed while reading" };
		}
		if (stillResolved !== resolvedPath) return { ok: false, reason: "changed while reading" };
		return { ok: true, text: Buffer.from(buffer).toString("utf8"), resolvedPath };
	} catch {
		return { ok: false, reason: "unreadable" };
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

type ScriptCandidateInspection =
	| { kind: "file"; path: string }
	| { kind: "directory" }
	| { kind: "missing" }
	| { kind: "unreadable" };

/**
 * Inspect a script import/module candidate the way the runtime resolves it,
 * following symlinks while keeping dangling links, loops, and non-regular
 * targets visibly uninspectable.
 */
async function inspectScriptCandidate(candidate: string): Promise<ScriptCandidateInspection> {
	try {
		const real = await fs.realpath(candidate);
		const stat = await fs.lstat(real).catch(() => undefined);
		if (!stat) return { kind: "unreadable" };
		if (stat.isFile()) return { kind: "file", path: real };
		if (stat.isDirectory()) return { kind: "directory" };
		return { kind: "unreadable" };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const existing = await fs.lstat(candidate).catch(() => undefined);
		if (existing) {
			if (existing.isDirectory()) return { kind: "directory" };
			// An existing entry whose realpath failed is a dangling link, loop, or
			// unreadable target; it is not a missing candidate.
			return { kind: "unreadable" };
		}
		return code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
	}
}

const MAX_FILE_BACKED_INTERPRETER_INSPECTED_FILES = 16;
const FILE_BACKED_JS_IMPORT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"] as const;
const FILE_BACKED_JS_EXTENSION_REPLACEMENTS: Readonly<Record<string, readonly string[]>> = {
	".js": [".ts", ".tsx", ".mts"],
	".jsx": [".ts", ".tsx", ".mts"],
	".mjs": [".mts"],
	".cjs": [".cts"],
};
/** Bun tries added extensions in this order, first for `import`, then for `require`. */
const BUN_IMPORT_EXTENSION_ORDERS = [
	[".tsx", ".jsx", ".mts", ".ts", ".mjs", ".js", ".cts", ".cjs"],
	[".tsx", ".ts", ".jsx", ".cts", ".cjs", ".js", ".mjs", ".mts"],
] as const;
/** Node adds only `.js`; the rest can load through a loader hook, so they stay as a fallback. */
const NODE_IMPORT_EXTENSION_ORDERS = [
	[".js", ...BUN_IMPORT_EXTENSION_ORDERS[0].filter(item => item !== ".js")],
] as const;

/** Of several files that match one import, keep those the runtime can select. */
function selectRuntimeModuleFiles(
	stem: string,
	found: ReadonlySet<string>,
	runtime: JavaScriptRuntime | undefined,
): string[] {
	if (runtime !== "bun" && runtime !== "node") return [...found];
	const orders = runtime === "bun" ? BUN_IMPORT_EXTENSION_ORDERS : NODE_IMPORT_EXTENSION_ORDERS;
	const selected = new Set<string>();
	for (const order of orders) {
		const first = order.map(extension => `${stem}${extension}`).find(candidate => found.has(candidate));
		if (first) selected.add(first);
	}
	return [...selected];
}

type ScriptModuleResolution =
	| { kind: "found"; paths: readonly string[] }
	| { kind: "missing" }
	| { kind: "unreadable" }
	| { kind: "undetermined" };

/**
 * Resolve one local JS/TS module specifier the way Bun/Node do at runtime,
 * without a directory cache: exact path, added extensions, replaced extensions,
 * then directory index files. An unknown runtime keeps every match. Query/fragment suffixes and literal
 * file:// URLs are normalized; percent escapes and package.json directories
 * stay undetermined because their runtime resolution is not statically
 * guaranteed.
 */
async function resolveScriptModuleSpecifier(
	anchorDir: string,
	specifier: string,
	runtime?: JavaScriptRuntime,
): Promise<ScriptModuleResolution> {
	const suffixIndex = specifier.search(/[?#]/);
	const raw = suffixIndex >= 0 ? specifier.slice(0, suffixIndex) : specifier;
	if (!raw) return { kind: "missing" };
	let basePath: string;
	let explicitDirectory: boolean;
	if (/^file:\/\//i.test(raw)) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol !== "file:") return { kind: "undetermined" };
			basePath = nodeUrl.fileURLToPath(parsed);
		} catch {
			return { kind: "undetermined" };
		}
		explicitDirectory = raw.endsWith("/");
	} else {
		if (raw.includes("%")) return { kind: "undetermined" };
		explicitDirectory = raw.endsWith("/");
		basePath = raw.startsWith("/") ? raw : path.resolve(anchorDir, raw);
	}
	let unreadable = false;
	const found = new Set<string>();
	const collectFile = async (candidate: string): Promise<void> => {
		const inspection = await inspectScriptCandidate(candidate);
		if (inspection.kind === "file") found.add(candidate);
		else if (inspection.kind === "unreadable") unreadable = true;
	};
	let directoryCandidate: string | undefined;
	if (!explicitDirectory) {
		const exact = await inspectScriptCandidate(basePath);
		if (exact.kind === "file") return { kind: "found", paths: [basePath] };
		if (exact.kind === "unreadable") return { kind: "unreadable" };
		if (exact.kind === "directory") directoryCandidate = basePath;
		for (const addition of FILE_BACKED_JS_IMPORT_EXTENSIONS) await collectFile(`${basePath}${addition}`);
		if (found.size > 0 && runtime !== undefined) {
			return { kind: "found", paths: selectRuntimeModuleFiles(basePath, found, runtime) };
		}
		const extension = path.extname(basePath);
		const replacements = FILE_BACKED_JS_EXTENSION_REPLACEMENTS[extension];
		if (replacements) {
			const stem = basePath.slice(0, basePath.length - extension.length);
			for (const replacement of replacements) {
				await collectFile(`${stem}${replacement}`);
				if (found.size > 0 && runtime !== undefined) break;
			}
		}
		if (found.size > 0) return { kind: "found", paths: [...found] };
	} else {
		directoryCandidate = basePath;
	}
	if (directoryCandidate) {
		const directory = await inspectScriptCandidate(directoryCandidate);
		if (directory.kind === "directory") {
			const packageJson = await inspectScriptCandidate(path.join(directoryCandidate, "package.json"));
			if (packageJson.kind !== "missing") return { kind: "undetermined" };
			for (const extension of FILE_BACKED_JS_IMPORT_EXTENSIONS) {
				await collectFile(path.join(directoryCandidate, `index${extension}`));
			}
			if (found.size > 0) {
				const stem = path.join(directoryCandidate, "index");
				return { kind: "found", paths: selectRuntimeModuleFiles(stem, found, runtime) };
			}
		} else if (directory.kind === "unreadable") {
			return { kind: "unreadable" };
		}
	}
	return unreadable ? { kind: "unreadable" } : { kind: "missing" };
}
type WorkspaceBareSpecifierResolution =
	| { kind: "clear" }
	| { kind: "found"; paths: string[] }
	| { kind: "undetermined"; detail: string };

type WorkspacePackageJsonRead =
	| { kind: "ok"; data: Record<string, unknown> }
	| { kind: "missing" }
	| { kind: "invalid" };

function isNodeOrBunBuiltinSpecifier(specifier: string): boolean {
	if (specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:")) return true;
	const name = specifier.split("/")[0] ?? specifier;
	return nodeModule.builtinModules.includes(specifier) || nodeModule.builtinModules.includes(name);
}

function isLocalJavaScriptSpecifier(specifier: string): boolean {
	return (
		specifier.startsWith("./") ||
		specifier.startsWith("../") ||
		specifier.startsWith("/") ||
		/^file:\/\//i.test(specifier)
	);
}

function parseBareJavaScriptSpecifier(specifier: string): { name: string; subpath: string } | null {
	if (!specifier || specifier.startsWith("#") || specifier.startsWith(".") || specifier.startsWith("/")) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return null;
	const parts = specifier.split("/");
	if (specifier.startsWith("@")) {
		if (parts.length < 2 || !parts[0] || !parts[1]) return null;
		return { name: `${parts[0]}/${parts[1]}`, subpath: parts.slice(2).join("/") };
	}
	const name = parts[0] ?? "";
	if (!name) return null;
	return { name, subpath: parts.slice(1).join("/") };
}

function pathIsInsideNodeModules(realPath: string): boolean {
	return realPath.split(path.sep).includes("node_modules");
}

async function readWorkspacePackageJson(dir: string): Promise<WorkspacePackageJsonRead> {
	const packageJsonPath = path.join(dir, "package.json");
	const inspection = await inspectScriptCandidate(packageJsonPath);
	if (inspection.kind === "missing") return { kind: "missing" };
	if (inspection.kind !== "file") return { kind: "invalid" };
	try {
		const parsed: unknown = JSON.parse(await Bun.file(inspection.path).text());
		const record = getRecord(parsed);
		if (!record) return { kind: "invalid" };
		return { kind: "ok", data: record };
	} catch {
		return { kind: "invalid" };
	}
}

function collectPackageExportTargets(value: unknown, wildcard: string | null, out: string[]): boolean {
	if (typeof value === "string") {
		if (value.includes("*")) {
			if (wildcard === null) return false;
			out.push(value.split("*").join(wildcard));
		} else {
			out.push(value);
		}
		return true;
	}
	if (value === null) return true;
	if (Array.isArray(value)) {
		for (const item of value) {
			if (!collectPackageExportTargets(item, wildcard, out)) return false;
		}
		return true;
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) {
			if (!collectPackageExportTargets(item, wildcard, out)) return false;
		}
		return true;
	}
	return false;
}

async function resolvePackageExportsTargets(
	packageRoot: string,
	exportsValue: unknown,
	request: string,
	runtime?: JavaScriptRuntime,
): Promise<WorkspaceBareSpecifierResolution> {
	const selections: Array<{ value: unknown; wildcard: string | null }> = [];
	if (exportsValue === null) {
		return { kind: "undetermined", detail: "package exports did not expose the requested subpath" };
	}
	if (typeof exportsValue === "string" || Array.isArray(exportsValue)) {
		if (request !== ".") {
			return { kind: "undetermined", detail: "package exports only expose the package root" };
		}
		selections.push({ value: exportsValue, wildcard: null });
	} else if (typeof exportsValue === "object") {
		const record = exportsValue as Record<string, unknown>;
		const keys = Object.keys(record);
		const subpathKeys = keys.filter(key => key.startsWith("."));
		if (subpathKeys.length === 0) {
			if (request !== ".") {
				return { kind: "undetermined", detail: "package conditional exports only expose the package root" };
			}
			selections.push({ value: exportsValue, wildcard: null });
		} else {
			const exact = subpathKeys.filter(key => !key.includes("*") && key === request);
			if (exact.length > 0) {
				for (const key of exact) selections.push({ value: record[key], wildcard: null });
			} else {
				for (const key of subpathKeys) {
					if (!key.includes("*")) continue;
					const star = key.indexOf("*");
					const prefix = key.slice(0, star);
					const suffix = key.slice(star + 1);
					if (!request.startsWith(prefix) || !request.endsWith(suffix)) continue;
					if (request.length < prefix.length + suffix.length) continue;
					const wildcard = request.slice(prefix.length, request.length - suffix.length);
					selections.push({ value: record[key], wildcard });
				}
			}
			if (selections.length === 0) {
				return { kind: "undetermined", detail: "package exports did not match the requested subpath" };
			}
		}
	} else {
		return { kind: "undetermined", detail: "package exports had an unsupported shape" };
	}
	const targets: string[] = [];
	for (const selection of selections) {
		if (!collectPackageExportTargets(selection.value, selection.wildcard, targets)) {
			return { kind: "undetermined", detail: "package exports contained an unsupported target" };
		}
	}
	if (targets.length === 0) {
		return { kind: "undetermined", detail: "package exports did not expose a target" };
	}
	const found = new Set<string>();
	for (const target of targets) {
		if (!target.startsWith("./")) continue;
		const resolved = await resolveScriptModuleSpecifier(packageRoot, target, runtime);
		if (resolved.kind === "found") {
			for (const resolvedPath of resolved.paths) found.add(resolvedPath);
		}
	}
	if (found.size > 0) return { kind: "found", paths: [...found] };
	return { kind: "undetermined", detail: "package exports target could not be resolved" };
}

async function resolveWorkspacePackageRootTargets(
	packageRoot: string,
	packageJson: Record<string, unknown> | undefined,
	request: string,
	runtime?: JavaScriptRuntime,
): Promise<WorkspaceBareSpecifierResolution> {
	if (packageJson && Object.hasOwn(packageJson, "exports") && packageJson.exports !== undefined) {
		return resolvePackageExportsTargets(packageRoot, packageJson.exports, request, runtime);
	}
	const found = new Set<string>();
	const collectTarget = async (target: string): Promise<void> => {
		const resolved = await resolveScriptModuleSpecifier(packageRoot, target, runtime);
		if (resolved.kind === "found") {
			for (const resolvedPath of resolved.paths) found.add(resolvedPath);
		}
	};
	if (request === ".") {
		if (typeof packageJson?.module === "string") await collectTarget(packageJson.module);
		if (typeof packageJson?.main === "string") await collectTarget(packageJson.main);
		if (found.size === 0) {
			for (const extension of FILE_BACKED_JS_IMPORT_EXTENSIONS) await collectTarget(`./index${extension}`);
		}
	} else {
		const subpath = request.slice(2);
		if (!subpath || subpath.includes("..")) {
			return { kind: "undetermined", detail: "package subpath could not be resolved" };
		}
		await collectTarget(`./${subpath}`);
	}
	if (found.size > 0) return { kind: "found", paths: [...found] };
	return { kind: "undetermined", detail: "workspace package source could not be resolved" };
}

function tsconfigPathKeyMatches(key: string, specifier: string): boolean {
	if (!key.includes("*")) return key === specifier;
	const star = key.indexOf("*");
	const prefix = key.slice(0, star);
	const suffix = key.slice(star + 1);
	return (
		specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length
	);
}

async function matchesTsconfigPathAlias(anchorDir: string, specifier: string): Promise<boolean> {
	let dir = path.resolve(anchorDir);
	while (true) {
		const configPath = path.join(dir, "tsconfig.json");
		const inspection = await inspectScriptCandidate(configPath);
		if (inspection.kind === "file") {
			try {
				const parsed: unknown = JSON.parse(await Bun.file(inspection.path).text());
				const compilerOptions = getRecord(getRecord(parsed)?.compilerOptions);
				const paths = getRecord(compilerOptions?.paths);
				if (paths && Object.keys(paths).some(key => tsconfigPathKeyMatches(key, specifier))) return true;
			} catch {}
			return false;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return false;
}

async function resolveBareJavaScriptSpecifier(
	anchorDir: string,
	specifier: string,
	runtime?: JavaScriptRuntime,
): Promise<WorkspaceBareSpecifierResolution> {
	if (await matchesTsconfigPathAlias(anchorDir, specifier)) {
		return { kind: "undetermined", detail: "matches a tsconfig paths alias" };
	}
	const parsed = parseBareJavaScriptSpecifier(specifier);
	if (!parsed) return { kind: "undetermined", detail: "bare specifier could not be parsed" };
	const request = parsed.subpath ? `./${parsed.subpath}` : ".";
	let dir = path.resolve(anchorDir);
	const selfRoot = await (async (): Promise<{ root: string; data: Record<string, unknown> } | undefined> => {
		while (true) {
			const read = await readWorkspacePackageJson(dir);
			if (read.kind === "ok") {
				return read.data.name === parsed.name ? { root: dir, data: read.data } : undefined;
			}
			if (read.kind === "invalid") return undefined;
			const parent = path.dirname(dir);
			if (parent === dir) return undefined;
			dir = parent;
		}
	})();
	if (selfRoot) {
		if (pathIsInsideNodeModules(selfRoot.root)) return { kind: "clear" };
		return resolveWorkspacePackageRootTargets(selfRoot.root, selfRoot.data, request, runtime);
	}
	let current = path.resolve(anchorDir);
	let candidateReal: string | undefined;
	while (true) {
		const candidate = path.join(current, "node_modules", parsed.name);
		const inspection = await inspectScriptCandidate(candidate);
		if (inspection.kind === "missing") {
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
			continue;
		}
		if (inspection.kind === "unreadable") {
			return { kind: "undetermined", detail: "node_modules package could not be read" };
		}
		if (inspection.kind === "file") {
			return pathIsInsideNodeModules(inspection.path)
				? { kind: "clear" }
				: { kind: "undetermined", detail: "workspace package path was not a directory" };
		}
		candidateReal = await fs.realpath(candidate).catch(() => undefined);
		if (!candidateReal) return { kind: "undetermined", detail: "node_modules package link could not be resolved" };
		break;
	}
	if (!candidateReal) {
		return { kind: "undetermined", detail: "package was not found in node_modules or as a self import" };
	}
	if (pathIsInsideNodeModules(candidateReal)) return { kind: "clear" };
	const read = await readWorkspacePackageJson(candidateReal);
	if (read.kind === "invalid") {
		return { kind: "undetermined", detail: "workspace package.json could not be read" };
	}
	return resolveWorkspacePackageRootTargets(
		candidateReal,
		read.kind === "ok" ? read.data : undefined,
		request,
		runtime,
	);
}

const PYTHON_BUILTIN_MODULES = new Set([
	"__future__",
	"abc",
	"ast",
	"asyncio",
	"atexit",
	"base64",
	"builtins",
	"bz2",
	"calendar",
	"codecs",
	"collections",
	"concurrent",
	"contextlib",
	"copy",
	"csv",
	"ctypes",
	"dataclasses",
	"datetime",
	"decimal",
	"difflib",
	"dis",
	"email",
	"enum",
	"errno",
	"faulthandler",
	"fnmatch",
	"fractions",
	"functools",
	"gc",
	"getopt",
	"getpass",
	"gettext",
	"glob",
	"gzip",
	"hashlib",
	"heapq",
	"hmac",
	"html",
	"http",
	"importlib",
	"inspect",
	"io",
	"ipaddress",
	"itertools",
	"json",
	"locale",
	"logging",
	"lzma",
	"marshal",
	"math",
	"mimetypes",
	"multiprocessing",
	"numbers",
	"operator",
	"os",
	"pathlib",
	"pickle",
	"platform",
	"plistlib",
	"posix",
	"pprint",
	"queue",
	"random",
	"re",
	"reprlib",
	"resource",
	"sched",
	"secrets",
	"select",
	"selectors",
	"shlex",
	"shutil",
	"signal",
	"site",
	"socket",
	"socketserver",
	"sqlite3",
	"ssl",
	"stat",
	"statistics",
	"string",
	"struct",
	"subprocess",
	"sys",
	"sysconfig",
	"tarfile",
	"tempfile",
	"textwrap",
	"threading",
	"time",
	"timeit",
	"tkinter",
	"token",
	"tokenize",
	"traceback",
	"types",
	"typing",
	"unicodedata",
	"unittest",
	"urllib",
	"uuid",
	"venv",
	"warnings",
	"weakref",
	"xml",
	"zlib",
]);

/**
 * Modules compiled into every supported CPython. Its built-in importer runs before the path search,
 * so a same-named local file is never loaded. Modules that some builds ship as files stay out.
 */
const PYTHON_COMPILED_MODULES = new Set([
	"_ast",
	"_collections",
	"_functools",
	"_locale",
	"_operator",
	"_sre",
	"_string",
	"_symtable",
	"_tracemalloc",
	"atexit",
	"faulthandler",
	"gc",
	"itertools",
]);

const PYTHON_STARTUP_MODULES = new Set([
	"__main__",
	"_abc",
	"_codecs",
	"_collections_abc",
	"_frozen_importlib",
	"_frozen_importlib_external",
	"_imp",
	"_io",
	"_signal",
	"_sitebuiltins",
	"_stat",
	"_thread",
	"_warnings",
	"_weakref",
	"abc",
	"builtins",
	"codecs",
	"encodings",
	"errno",
	"genericpath",
	"io",
	"linecache",
	"marshal",
	"os",
	"posix",
	"posixpath",
	"site",
	"stat",
	"sys",
	"time",
	"zipimport",
]);

function fileBackedJavaScriptIsOpaque(script: string): boolean {
	return interpreterCodeContainsWriteApi(script, "js", undefined, { allowLiteralFilesystemModules: true });
}

function collectJavaScriptImportSpecifiers(script: string): string[] {
	const specs = new Set<string>();
	const addSource = (source: string | undefined): void => {
		if (!source) return;
		specs.add(source);
	};
	const addRaw = (raw: string | undefined): void => {
		if (!raw) return;
		const literal = simpleLiteral(raw.trim());
		if (literal !== null) addSource(literal);
	};
	let index = 0;
	while (index < script.length) {
		if (script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (template) {
				index = template.end;
				continue;
			}
		}
		if (script[index] === "/") {
			const end = skipJavaScriptRegex(script, index);
			if (end !== undefined && end > index) {
				index = end;
				continue;
			}
		}
		const next = skipNoise(script, index, "js");
		if (next !== index) {
			index = next;
			continue;
		}
		if (!/[A-Za-z_$]/.test(script[index] ?? "") || /[\w$]/.test(script[index - 1] ?? "")) {
			index++;
			continue;
		}
		const loader = /^(require|import|export)(?![\w$])/.exec(script.slice(index));
		if (!loader) {
			index++;
			continue;
		}
		const cursor = skipJavaScriptTrivia(script, index + loader[1].length);
		if (loader[1] === "export") {
			if (isJavaScriptTypeOnlyModuleDeclaration(script, cursor, "export")) {
				index = readJavaScriptImportClause(script, cursor)?.end ?? index + loader[1].length;
				continue;
			}
			if (script[cursor] === "*" || script[cursor] === "{") {
				const clause = readJavaScriptImportClause(script, cursor);
				if (clause) addSource(clause.source);
			}
			index += loader[1].length;
			continue;
		}
		if (loader[1] === "require") {
			if (script[cursor] === "(") addRaw(readArg(script, cursor + 1)?.raw);
			index += loader[1].length;
			continue;
		}
		if (isJavaScriptTypeOnlyModuleDeclaration(script, cursor, "import")) {
			index = readJavaScriptImportClause(script, cursor)?.end ?? index + loader[1].length;
			continue;
		}
		if (script[cursor] === "(") {
			addRaw(readArg(script, cursor + 1)?.raw);
			index += loader[1].length;
			continue;
		}
		if (script[cursor] === ".") {
			index += loader[1].length;
			continue;
		}
		const direct = readJavaScriptStringLiteralToken(script, cursor);
		if (direct) {
			addSource(direct.value);
		} else {
			const clause = readJavaScriptImportClause(script, cursor);
			if (clause) addSource(clause.source);
		}
		index += loader[1].length;
	}
	return [...specs];
}

function collectJavaScriptModuleBindings(
	script: string,
	matchesSource: (source: string) => boolean,
): JavaScriptImportBindings {
	const result: JavaScriptImportBindings = { named: [], namespaces: [], defaults: [] };
	let index = 0;
	while (index < script.length) {
		if (script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (template) {
				index = template.end;
				continue;
			}
		}
		if (script[index] === "/") {
			const end = skipJavaScriptRegex(script, index);
			if (end !== undefined && end > index) {
				index = end;
				continue;
			}
		}
		const next = skipNoise(script, index, "js");
		if (next !== index) {
			index = next;
			continue;
		}
		if (!/[A-Za-z_$]/.test(script[index] ?? "") || /[\w$]/.test(script[index - 1] ?? "")) {
			index++;
			continue;
		}
		const loader = /^import(?![\w$])/.exec(script.slice(index));
		if (!loader) {
			index++;
			continue;
		}
		const cursor = skipJavaScriptTrivia(script, index + loader[0].length);
		if (script[cursor] === "." || script[cursor] === "(" || script[cursor] === "'" || script[cursor] === '"') {
			index += loader[0].length;
			continue;
		}
		if (isJavaScriptTypeOnlyModuleDeclaration(script, cursor, "import")) {
			index = readJavaScriptImportClause(script, cursor)?.end ?? index + loader[0].length;
			continue;
		}
		const clause = readJavaScriptImportClause(script, cursor);
		if (clause && matchesSource(clause.source)) {
			result.named.push(...clause.bindings.named);
			result.namespaces.push(...clause.bindings.namespaces);
			result.defaults.push(...clause.bindings.defaults);
		}
		index += loader[0].length;
	}
	return result;
}

function collectJavaScriptShellTemplateBindings(script: string): Set<string> {
	const bindings = collectJavaScriptModuleBindings(script, source => source === "bun");
	const names = new Set<string>();
	for (const entry of bindings.named) {
		if (entry.imported === "$") names.add(entry.local);
	}
	return names;
}

function bunShellTemplateStart(code: string, index: number, bindings: ReadonlySet<string>): number | undefined {
	const character = code[index];
	const previous = code[index - 1] ?? "";
	if (/[\w$.]/.test(previous)) return undefined;
	if (character === "$") {
		if (!bindings.has("$")) return undefined;
		const template = skipJavaScriptTrivia(code, index + 1);
		return code[template] === "`" ? template : undefined;
	}
	if (!/[A-Za-z_$]/.test(character ?? "")) return undefined;
	const identifier = /^[A-Za-z_$][\w$]*/.exec(code.slice(index))?.[0];
	if (!identifier) return undefined;
	if (identifier === "Bun") {
		let cursor = skipJavaScriptTrivia(code, index + 3);
		if (code[cursor] !== ".") return undefined;
		cursor = skipJavaScriptTrivia(code, cursor + 1);
		if (code[cursor] !== "$") return undefined;
		cursor = skipJavaScriptTrivia(code, cursor + 1);
		return code[cursor] === "`" ? cursor : undefined;
	}
	if (bindings.has(identifier)) {
		const template = skipJavaScriptTrivia(code, index + identifier.length);
		return code[template] === "`" ? template : undefined;
	}
	return undefined;
}

interface JavaScriptWorkerLoad {
	specifier: string;
	resolution: "cwd" | "module";
}

interface JavaScriptWorkerLoadAnalysis {
	loads: JavaScriptWorkerLoad[];
	undetermined: boolean;
}

function parseJavaScriptWorkerUrlArgument(raw: string): string | undefined {
	let cursor = skipJavaScriptTrivia(raw, 0);
	if (!/^new(?![\w$])/.test(raw.slice(cursor))) return undefined;
	cursor = skipJavaScriptTrivia(raw, cursor + 3);
	if (!/^URL(?![\w$])/.test(raw.slice(cursor))) return undefined;
	cursor = skipJavaScriptTrivia(raw, cursor + 3);
	if (raw[cursor] !== "(") return undefined;
	const first = readArg(raw, cursor + 1);
	if (!first) return undefined;
	const second = nextCallArg(raw, first.end);
	if (!second) return undefined;
	if (second.raw.trim().replace(/\s+/g, "") !== "import.meta.url") return undefined;
	let after = skipJavaScriptTrivia(raw, second.end);
	if (raw[after] !== ")") return undefined;
	after = skipJavaScriptTrivia(raw, after + 1);
	const tail = raw.slice(after).trim();
	if (tail !== "" && tail !== ".href") return undefined;
	return simpleLiteral(first.raw) ?? undefined;
}

function analyzeJavaScriptWorkerLoads(script: string): JavaScriptWorkerLoadAnalysis {
	const bindings = collectJavaScriptModuleBindings(script, source => /^(?:node:)?worker_threads$/.test(source));
	const workerNames = new Set(["Worker"]);
	for (const entry of bindings.named) {
		if (entry.imported === "Worker") workerNames.add(entry.local);
	}
	const workerNamespaces = new Set([...bindings.namespaces, ...bindings.defaults]);
	const analysis: JavaScriptWorkerLoadAnalysis = { loads: [], undetermined: false };
	let index = 0;
	while (index < script.length) {
		if (script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (!template) break;
			for (const expression of template.expressions) {
				const nested = analyzeJavaScriptWorkerLoads(expression);
				analysis.loads.push(...nested.loads);
				if (nested.undetermined) analysis.undetermined = true;
			}
			index = template.end;
			continue;
		}
		if (script[index] === "/") {
			const end = skipJavaScriptRegex(script, index);
			if (end !== undefined && end > index) {
				index = end;
				continue;
			}
		}
		const next = skipNoise(script, index, "js");
		if (next !== index) {
			index = next;
			continue;
		}
		if (!/[A-Za-z_$]/.test(script[index] ?? "") || /[\w$]/.test(script[index - 1] ?? "")) {
			index++;
			continue;
		}
		const word = /^[A-Za-z_$][\w$]*/.exec(script.slice(index))?.[0];
		if (!word) {
			index++;
			continue;
		}
		if (word !== "new") {
			index += word.length;
			continue;
		}
		let cursor = skipJavaScriptTrivia(script, index + 3);
		const callee = /^[A-Za-z_$][\w$]*/.exec(script.slice(cursor))?.[0];
		if (!callee) {
			index += 3;
			continue;
		}
		let afterCallee = skipJavaScriptTrivia(script, cursor + callee.length);
		let isWorker = workerNames.has(callee);
		if (!isWorker && script[afterCallee] === ".") {
			const memberAt = skipJavaScriptTrivia(script, afterCallee + 1);
			if (
				/^Worker(?![\w$])/.test(script.slice(memberAt)) &&
				(workerNamespaces.has(callee) || callee === "globalThis")
			) {
				isWorker = true;
				afterCallee = skipJavaScriptTrivia(script, memberAt + "Worker".length);
			}
		}
		if (!isWorker) {
			index += 3;
			continue;
		}
		cursor = skipJavaScriptTrivia(script, afterCallee);
		if (script[cursor] !== "(") {
			index += 3;
			continue;
		}
		const arg = readArg(script, cursor + 1);
		if (!arg) {
			analysis.undetermined = true;
			index = cursor + 1;
			continue;
		}
		const literal = simpleLiteral(arg.raw);
		const specifier = literal ?? parseJavaScriptWorkerUrlArgument(arg.raw);
		if (
			specifier === null ||
			specifier === undefined ||
			specifier.length === 0 ||
			/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)
		) {
			analysis.undetermined = true;
		} else {
			analysis.loads.push({ specifier, resolution: literal !== null ? "cwd" : "module" });
		}
		index = Math.max(arg.end, cursor + 1);
	}
	return analysis;
}

function javaScriptLoadsWorkerOrUndetermined(script: string): boolean {
	const analysis = analyzeJavaScriptWorkerLoads(script);
	return analysis.undetermined || analysis.loads.length > 0;
}

interface PythonImportDirective {
	level: number;
	moduleParts: string[];
	importedNames: string[];
}

function collectPythonImportDirectives(script: string): PythonImportDirective[] {
	const masked = maskInterpreterExecutableCode(script, "py");
	const directives: PythonImportDirective[] = [];
	const parseModuleParts = (raw: string): string[] =>
		raw
			.trim()
			.split(/\s*\.\s*/)
			.filter(part => part.length > 0 && /^[A-Za-z_]\w*$/.test(part));
	for (const match of masked.matchAll(
		/(?:^|[;\n:])[ \t]*from[ \t]+(\.*)([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)?[ \t]+import[ \t]*/gm,
	)) {
		const cursor = (match.index ?? 0) + match[0].length;
		let namesBlock: string;
		if (masked[cursor] === "(") {
			const end = masked.indexOf(")", cursor + 1);
			if (end === -1) continue;
			namesBlock = masked.slice(cursor + 1, end);
		} else {
			const stop = masked.slice(cursor).search(/[\n;]/);
			namesBlock = stop === -1 ? masked.slice(cursor) : masked.slice(cursor, cursor + stop);
		}
		const importedNames: string[] = [];
		for (const piece of namesBlock.split(",")) {
			const cleaned = piece.trim();
			if (!cleaned) continue;
			if (cleaned === "*") {
				importedNames.push("*");
				continue;
			}
			const imported = /^([A-Za-z_]\w*)(?:\s+as\s+[A-Za-z_]\w*)?$/.exec(cleaned);
			if (imported?.[1]) importedNames.push(imported[1]);
		}
		directives.push({
			level: match[1]?.length ?? 0,
			moduleParts: parseModuleParts(match[2] ?? ""),
			importedNames,
		});
	}
	for (const match of masked.matchAll(/(?:^|[;\n:])[ \t]*import[ \t]+([^\n;]+)/gm)) {
		for (const item of (match[1] ?? "").split(",")) {
			const moduleRaw = item.split(/\s+as\s+/i)[0] ?? "";
			const moduleParts = parseModuleParts(moduleRaw);
			if (moduleParts.length === 0) continue;
			directives.push({ level: 0, moduleParts, importedNames: [] });
		}
	}
	return directives;
}

/** Code that can remove an attribute from a package, also from another module. */
const PYTHON_NAMESPACE_MUTATION_PATTERN =
	/\b(?:del|delattr|__delattr__|setattr|exec|eval|globals|locals|vars|__dict__|reload)\b|\bsys\s*\.\s*modules\b/;

/**
 * True when a package initializer defines `name` before it loads other local code, so
 * `from package import name` returns that attribute and Python does not load a same-named submodule.
 * The caller must still check that no inspected module removes the attribute again.
 */
function pythonInitializerDefines(script: string, name: string): boolean {
	const masked = maskInterpreterExecutableCode(script, "py");
	if (PYTHON_NAMESPACE_MUTATION_PATTERN.test(masked)) return false;
	const binding = new RegExp(
		`^(?:${name}[ \\t]*(?::[^=\\n]+)?=(?!=)|(?:async[ \\t]+)?def[ \\t]+${name}\\b|class[ \\t]+${name}\\b)`,
	);
	let depth = 0;
	let continued = false;
	for (const line of masked.split("\n")) {
		if (depth === 0 && !continued) {
			if (binding.test(line)) return true;
			// Code loaded earlier can import the submodule while the attribute does not exist yet.
			if (/\b(?:import|__import__|import_module|runpy)\b/.test(line)) {
				const loaded =
					/^(?:from[ \t]+([A-Za-z_]\w*)[\w.]*[ \t]+import\b|import[ \t]+([A-Za-z_]\w*)[\w.]*[ \t]*(?:as[ \t]+\w+[ \t]*)?$)/.exec(
						line,
					);
				if (!PYTHON_BUILTIN_MODULES.has(loaded?.[1] ?? loaded?.[2] ?? "")) return false;
			}
		}
		for (const character of line) {
			if ("([{".includes(character)) depth++;
			else if (")]}".includes(character)) depth = Math.max(0, depth - 1);
		}
		continued = line.trimEnd().endsWith("\\");
	}
	return false;
}

function quoteShellArgument(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

interface SpawnChildCwdOptions {
	cwd?: string | null;
	baseCwd?: string | null;
}

function normalizeSpawnChildCwd(options?: SpawnChildCwdOptions): string | null | undefined {
	const cwd = options?.cwd;
	if (typeof cwd !== "string") return cwd;
	const baseCwd = options?.baseCwd;
	if (typeof baseCwd === "string" && path.resolve(cwd) === path.resolve(baseCwd)) return baseCwd;
	return cwd;
}

function applySpawnChildCwdToTargets(
	nested: ExtractedTargets,
	cwd: string | null | undefined,
	baseCwd: string | null | undefined,
): void {
	if (cwd === null) {
		const hasRelative = (list?: string[]): boolean => list?.some(item => !path.isAbsolute(item)) === true;
		const dependsOnCwd =
			(nested.fileBackedInterpreters?.length ?? 0) > 0 ||
			nested.unknown === true ||
			nested.unresolved === true ||
			hasRelative(nested.paths) ||
			hasRelative(nested.recursivePaths) ||
			hasRelative(nested.aliasSources) ||
			hasRelative(nested.pathReferences) ||
			(nested.explicitMutation === true &&
				(nested.paths?.length ?? 0) === 0 &&
				(nested.recursivePaths?.length ?? 0) === 0 &&
				(nested.aliasSources?.length ?? 0) === 0);
		if (!dependsOnCwd) return;
		nested.explicitMutation = true;
		nested.unknown = true;
		addUndeterminedDetail(
			nested,
			"A child command working directory could not be resolved statically; its writes could not be verified.",
		);
		const keepAbsolute = (list?: string[]): string[] | undefined => list?.filter(item => path.isAbsolute(item));
		if (nested.paths) nested.paths = keepAbsolute(nested.paths) ?? [];
		if (nested.recursivePaths) nested.recursivePaths = keepAbsolute(nested.recursivePaths) ?? [];
		if (nested.aliasSources) nested.aliasSources = keepAbsolute(nested.aliasSources) ?? [];
		if (nested.pathReferences) nested.pathReferences = keepAbsolute(nested.pathReferences) ?? [];
		return;
	}
	if (typeof cwd !== "string") return;
	if (typeof baseCwd === "string" && path.resolve(cwd) === path.resolve(baseCwd)) return;
	const mapPath = (item: string): string => (path.isAbsolute(item) ? item : path.resolve(cwd, item));
	if (nested.paths) nested.paths = nested.paths.map(mapPath);
	if (nested.recursivePaths) nested.recursivePaths = nested.recursivePaths.map(mapPath);
	if (nested.aliasSources) nested.aliasSources = nested.aliasSources.map(mapPath);
	if (nested.pathReferences) nested.pathReferences = nested.pathReferences.map(mapPath);
}

function mergeChildShellTargets(command: string, targets: ExtractedTargets, options?: SpawnChildCwdOptions): void {
	const cwd = normalizeSpawnChildCwd(options);
	const nested = extractBashTargets({ command }, 1, false, cwd);
	applySpawnChildCwdToTargets(nested, cwd, options?.baseCwd);
	mergeExtractedTargets(targets, nested);
}

function mergeArgvTargets(argv: string[], targets: ExtractedTargets, options?: SpawnChildCwdOptions): void {
	const executable = argv[0];
	if (!executable) return;
	const base = /(?:^|\/)([^/]+)$/.exec(executable)?.[1] ?? executable;
	const args = argv.slice(1);
	if (/^(?:bash|sh|zsh|dash|ash|ksh|fish)$/.test(base)) {
		const flagIndex = args.findIndex(arg => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
		if (flagIndex >= 0 && args[flagIndex + 1] !== undefined) {
			mergeChildShellTargets(args[flagIndex + 1] ?? "", targets, options);
			return;
		}
	}
	const command = [executable, ...args.map(quoteShellArgument)].join(" ");
	mergeChildShellTargets(command, targets, options);
}

/** The literal `cwd=` of a Python subprocess call: undefined inherits the script's, null is unknown. */
function pythonSubprocessCwd(
	script: string,
	start: number,
	assignments: SimpleInterpreterAssignmentResolver,
	baseCwd: string | null | undefined,
): string | null | undefined {
	for (let argument = readArg(script, start); argument; argument = nextCallArg(script, argument.end)) {
		const { name, value } = pythonArgument(argument.raw);
		if (name !== "cwd") continue;
		if (value === "None" || /^os\s*\.\s*getcwd\s*\(\s*\)$/.test(value)) return undefined;
		return resolveJavaScriptSpawnCwd(value, assignments, start, baseCwd);
	}
	return undefined;
}

function mergePythonSubprocessCommand(
	script: string,
	start: number,
	targets: ExtractedTargets,
	assignments: SimpleInterpreterAssignmentResolver,
	baseCwd: string | null | undefined,
): void {
	const options = { cwd: pythonSubprocessCwd(script, start, assignments, baseCwd), baseCwd };
	const first = script[start];
	let command: string | null = null;
	let argv: string[] | null = null;
	if (first === "'" || first === '"') {
		const arg = readArg(script, start);
		command = arg ? simpleLiteral(arg.raw) : null;
	} else if (first === "[") {
		let cursor = start + 1;
		let depth = 1;
		while (cursor < script.length && depth > 0) {
			const character = script[cursor];
			if (character === "[") depth++;
			else if (character === "]") depth--;
			else if (character === "'" || character === '"') {
				cursor++;
				while (cursor < script.length && script[cursor] !== character) {
					cursor += script[cursor] === "\\" ? 2 : 1;
				}
			}
			cursor++;
		}
		const list = script.slice(start, cursor);
		const tokens = [...list.matchAll(/['"]([^'"]*)['"]/g)].map(token => token[1] ?? "");
		if (tokens.length > 0) argv = tokens;
	}
	if (argv) mergeArgvTargets(argv, targets, options);
	else if (command !== null) mergeChildShellTargets(command, targets, options);
}

function collectPythonSubprocessLiteralWrites(
	script: string,
	targets: ExtractedTargets,
	cwd: string | null | undefined,
): void {
	const assignments = collectSimpleInterpreterAssignments(script, "py");
	const executable = maskInterpreterExecutableCode(script, "py");
	const functions = new Set(["run", "call", "check_call", "check_output", "Popen", "getoutput", "getstatusoutput"]);
	const moduleAliases = new Set(["subprocess"]);
	for (const match of executable.matchAll(/(?:^|[;\n])\s*import\s+subprocess\s+as\s+([A-Za-z_]\w*)/g)) {
		if (match[1]) moduleAliases.add(match[1]);
	}
	const directAliases = new Set<string>();
	for (const match of executable.matchAll(/(?:^|[;\n])\s*from\s+subprocess\s+import\s+([^\n;#]+)/g)) {
		for (const item of (match[1] ?? "").split(",")) {
			if (item.trim() === "*") {
				for (const name of functions) directAliases.add(name);
				continue;
			}
			const itemMatch = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item);
			if (!itemMatch) continue;
			const original = itemMatch[1] ?? "";
			if (functions.has(original)) directAliases.add(itemMatch[2] ?? original);
		}
	}
	const modulePattern = new RegExp(
		`(?:^|[^\\w.])(${[...moduleAliases].map(name => name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")).join("|")})\\s*\\.\\s*(?:${[...functions].join("|")})\\s*\\(\\s*`,
		"g",
	);
	for (const match of executable.matchAll(modulePattern)) {
		mergePythonSubprocessCommand(script, (match.index ?? 0) + match[0].length, targets, assignments, cwd);
	}
	if (directAliases.size > 0) {
		const directPattern = new RegExp(
			`(?:^|[^\\w.])(${[...directAliases].map(name => name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")).join("|")})\\s*\\(\\s*`,
			"g",
		);
		for (const match of executable.matchAll(directPattern)) {
			const prefix = executable.slice(Math.max(0, (match.index ?? 0) - 12), match.index ?? 0);
			if (/\bdef\s+$/.test(prefix)) continue;
			mergePythonSubprocessCommand(script, (match.index ?? 0) + match[0].length, targets, assignments, cwd);
		}
	}
}

interface ShellHeredocPending {
	delimiter: string;
	stripTabs: boolean;
	quoted: boolean;
}

interface ShellSyntaxScan {
	/** Length-preserving syntax mask: quoted, commented, escaped, and heredoc data becomes spaces. */
	masked: string;
	/** Per-character `1` where a `$` undergoes simple parameter expansion. */
	expandable: string;
}

/**
 * Scan shell quote/comment/heredoc structure once for both syntax masking and
 * simple variable expansion eligibility. Quote state ignores comments and
 * heredoc bodies; ANSI-C `$'…'` backslash escapes are honoured; only unquoted
 * heredoc bodies (unquoted delimiters) allow parameter expansion.
 */
function scanShellSyntax(script: string): ShellSyntaxScan {
	const lines = script.split("\n");
	let masked = "";
	let expandable = "";
	let quote: "none" | "single" | "double" | "ansiC" = "none";
	const parenStack: boolean[] = [];
	let previous = "";
	let continuedFromPreviousLine = false;
	const pending: ShellHeredocPending[] = [];
	let lineIndex = 0;
	while (lineIndex < lines.length) {
		if (pending.length > 0 && !continuedFromPreviousLine) {
			const heredoc = pending[0]!;
			let end = -1;
			for (let scan = lineIndex; scan < lines.length; scan++) {
				const candidate = heredoc.stripTabs ? (lines[scan] ?? "").replace(/^\t+/, "") : (lines[scan] ?? "");
				if (candidate === heredoc.delimiter) {
					end = scan;
					break;
				}
			}
			const bodyEnd = end === -1 ? lines.length : end;
			for (let body = lineIndex; body < bodyEnd; body++) {
				const bodyLine = lines[body] ?? "";
				masked += " ".repeat(bodyLine.length);
				expandable += (heredoc.quoted ? "0" : "1").repeat(bodyLine.length);
				if (body < lines.length - 1) {
					masked += "\n";
					expandable += "0";
				}
			}
			if (end === -1) {
				lineIndex = lines.length;
				pending.length = 0;
				previous = "";
				continue;
			}
			const delimiterLine = lines[end] ?? "";
			masked += " ".repeat(delimiterLine.length);
			expandable += "0".repeat(delimiterLine.length);
			if (end < lines.length - 1) {
				masked += "\n";
				expandable += "0";
			}
			pending.shift();
			lineIndex = end + 1;
			previous = "";
			continue;
		}
		const line = lines[lineIndex]!;
		const lineMasked: string[] = new Array(line.length).fill(" ");
		const lineExpandable: string[] = new Array(line.length).fill("0");
		let inComment = false;
		let continued = false;
		let column = 0;
		while (column < line.length) {
			const character = line[column]!;
			if (inComment) {
				column += 1;
				continue;
			}
			if (quote === "single") {
				if (character === "'") {
					quote = "none";
					previous = character;
				}
				column += 1;
				continue;
			}
			if (quote === "ansiC") {
				if (character === "\\") {
					if (column + 1 < line.length) {
						column += 2;
						continue;
					}
					continued = true;
					previous = "x";
					column += 1;
					continue;
				}
				if (character === "'") {
					quote = "none";
					previous = character;
				}
				column += 1;
				continue;
			}
			if (quote === "double") {
				if (character === "\\") {
					if (column + 1 < line.length) {
						column += 2;
						continue;
					}
					continued = true;
					previous = "x";
					column += 1;
					continue;
				}
				if (character === '"') {
					quote = "none";
					previous = character;
					column += 1;
					continue;
				}
				lineExpandable[column] = "2";
				column += 1;
				continue;
			}
			if (character === "\\") {
				if (column + 1 < line.length) {
					column += 2;
					previous = "x";
					continue;
				}
				continued = true;
				previous = "x";
				column += 1;
				continue;
			}
			if (character === "'") {
				quote = "single";
				previous = character;
				column += 1;
				continue;
			}
			if (character === '"') {
				quote = "double";
				previous = character;
				column += 1;
				continue;
			}
			if (character === "$" && line[column + 1] === "'") {
				quote = "ansiC";
				previous = "'";
				column += 2;
				continue;
			}
			if (character === "(" && (previous === "$" || previous === "<" || previous === ">" || parenStack.length > 0)) {
				parenStack.push(previous === "$" || previous === "<" || previous === ">");
				lineMasked[column] = character;
				lineExpandable[column] = "1";
				previous = character;
				column += 1;
				continue;
			}
			if (character === ")" && parenStack.length > 0) {
				const openedBySubstitution = parenStack.pop() === true;
				lineMasked[column] = character;
				lineExpandable[column] = "1";
				previous = openedBySubstitution ? "x" : ")";
				column += 1;
				continue;
			}
			if (character === "#" && (previous === "" || /[\s;|&()<>]/.test(previous))) {
				inComment = true;
				column += 1;
				continue;
			}
			lineMasked[column] = character;
			lineExpandable[column] = "1";
			previous = character;
			column += 1;
		}
		const lineMask = lineMasked.join("");
		for (const match of line.matchAll(BASH_HEREDOC_OPEN_RE)) {
			const at = match.index ?? 0;
			if (lineMask.slice(at, at + 2) !== "<<") continue;
			const delimiter = match[2] ?? match[3] ?? match[5] ?? "";
			if (!delimiter) continue;
			const quoted = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
			pending.push({ delimiter, stripTabs: match[1] === "-", quoted });
		}
		masked += lineMask;
		expandable += lineExpandable.join("");
		if (lineIndex < lines.length - 1) {
			masked += inComment || (quote === "none" && !continued) ? "\n" : " ";
			expandable += "0";
		}
		continuedFromPreviousLine = continued;
		previous = continued ? "x" : "";
		lineIndex += 1;
	}
	return { masked, expandable };
}

function shellSyntaxMask(script: string): string {
	return scanShellSyntax(script).masked;
}

interface ShellVariableBlockFrame {
	kind: "root" | "if" | "branch" | "case" | "arm" | "compound" | "brace";
	start: number;
	end: number;
	casePhase?: "header" | "pattern" | "arm";
}

/** Var bindings end at their own shell block (compound, branch, case arm, or brace). */
function shellVariableBlockFrames(script: string): ShellVariableBlockFrame[] {
	const masked = shellSyntaxMask(script);
	const root: ShellVariableBlockFrame = { kind: "root", start: 0, end: script.length };
	const frames: ShellVariableBlockFrame[] = [root];
	const stack: ShellVariableBlockFrame[] = [root];
	const push = (kind: ShellVariableBlockFrame["kind"], start: number): ShellVariableBlockFrame => {
		const frame: ShellVariableBlockFrame = { kind, start, end: script.length };
		frames.push(frame);
		stack.push(frame);
		return frame;
	};
	const close = (kind: ShellVariableBlockFrame["kind"], end: number): void => {
		for (let depth = stack.length - 1; depth > 0; depth--) {
			if (stack[depth]!.kind !== kind) continue;
			for (let closing = stack.length - 1; closing >= depth; closing--) stack[closing]!.end = end;
			stack.length = depth;
			return;
		}
	};
	const findCase = (): ShellVariableBlockFrame | undefined => {
		for (let depth = stack.length - 1; depth > 0; depth--) {
			if (stack[depth]!.kind === "case") return stack[depth];
		}
		return undefined;
	};
	let commandStart: boolean = true;
	let index = 0;
	while (index < masked.length) {
		const character = masked[index]!;
		if (
			character === "\n" ||
			character === ";" ||
			character === "|" ||
			character === "&" ||
			character === "(" ||
			character === ")"
		) {
			if (character === ")" && findCase()?.casePhase === "pattern") {
				push("arm", index + 1);
				const caseFrame = findCase();
				if (caseFrame) caseFrame.casePhase = "arm";
				commandStart = true;
				index += 1;
				continue;
			}
			if (
				character === ";" &&
				(masked[index + 1] === ";" || (masked[index + 1] === "&" && masked[index + 2] !== "&"))
			) {
				const length = masked[index + 1] === ";" && masked[index + 2] === "&" ? 3 : 2;
				close("arm", index);
				const caseFrame = findCase();
				if (caseFrame) caseFrame.casePhase = "pattern";
				commandStart = true;
				index += length;
				continue;
			}
			commandStart = true;
			index += 1;
			continue;
		}
		if (character === " " || character === "\t" || character === "\r") {
			index += 1;
			continue;
		}
		if (character === "{") {
			if (commandStart && masked[index - 1] !== "$") push("brace", index);
			commandStart = true;
			index += 1;
			continue;
		}
		if (character === "}") {
			if (commandStart) close("brace", index);
			commandStart = true;
			index += 1;
			continue;
		}
		if (character === "!") {
			if (commandStart) {
				index += 1;
				continue;
			}
			commandStart = false;
			index += 1;
			continue;
		}
		if (/[A-Za-z_]/.test(character)) {
			const word = /^[A-Za-z_]\w*/.exec(masked.slice(index))?.[0] ?? "";
			const wordEnd = index + word.length;
			const atCommand: boolean = commandStart;
			const afterDollar = masked[index - 1] === "$";
			if (!afterDollar && word === "in") {
				const caseFrame = findCase();
				if (caseFrame?.casePhase === "header") {
					caseFrame.casePhase = "pattern";
					commandStart = true;
				} else {
					commandStart = atCommand;
				}
				index = wordEnd;
				continue;
			}
			if (!afterDollar && atCommand) {
				if (word === "if") {
					push("if", index);
					commandStart = false;
				} else if (word === "case") {
					const frame = push("case", index);
					frame.casePhase = "header";
					commandStart = false;
				} else if (word === "for" || word === "while" || word === "until" || word === "select") {
					push("compound", index);
					commandStart = false;
				} else if (word === "fi") {
					close("branch", index);
					close("if", index);
					commandStart = false;
				} else if (word === "done") {
					close("compound", index);
					commandStart = false;
				} else if (word === "esac") {
					close("arm", index);
					close("case", index);
					commandStart = false;
				} else if (word === "then") {
					push("branch", wordEnd);
					commandStart = true;
				} else if (word === "elif") {
					close("branch", index);
					commandStart = true;
				} else if (word === "else") {
					close("branch", index);
					push("branch", wordEnd);
					commandStart = true;
				} else if (word === "do" || word === "time") {
					commandStart = true;
				} else {
					commandStart = false;
				}
				index = wordEnd;
				continue;
			}
			commandStart = false;
			index = wordEnd;
			continue;
		}
		commandStart = false;
		index += 1;
	}
	return frames;
}

function shellBlockEndAt(frames: readonly ShellVariableBlockFrame[], position: number): number {
	let end = frames[0]?.end ?? position;
	let start = -1;
	for (const frame of frames) {
		if (frame.start <= position && position < frame.end && frame.start >= start) {
			start = frame.start;
			end = frame.end;
		}
	}
	return end;
}

function shellVariableLiteral(raw: string): string | null {
	if (raw.length === 0) return null;
	const literal = simpleLiteral(raw) ?? (/^[A-Za-z0-9_./:-]+$/.test(raw) ? raw : null);
	return literal && !/[$`*?[\]{}()\\]/.test(literal) ? literal : null;
}

/** Shell-managed variables are computed by the shell itself; their environment values are never resolved. */
const SHELL_MANAGED_VARIABLES = new Set([
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
	"IFS",
	"PPID",
	"UID",
	"EUID",
	"RANDOM",
	"SRANDOM",
	"SECONDS",
	"LINENO",
	"GROUPS",
	"DIRSTACK",
	"FUNCNAME",
	"PIPESTATUS",
	"BASH",
	"BASHPID",
	"BASHOPTS",
	"SHELLOPTS",
	"BASH_VERSION",
	"BASH_VERSINFO",
	"BASH_SOURCE",
	"BASH_LINENO",
	"BASH_SUBSHELL",
	"BASH_COMMAND",
	"BASH_ALIASES",
	"BASH_ARGC",
	"BASH_ARGV",
	"BASH_CMDS",
	"BASH_REMATCH",
	"HOSTNAME",
	"HOSTTYPE",
	"OSTYPE",
	"MACHTYPE",
	"EPOCHSECONDS",
	"EPOCHREALTIME",
	"COMP_WORDBREAKS",
	"COMP_WORDS",
	"COMP_CWORD",
	"COMP_LINE",
	"COMP_POINT",
	"COMP_TYPE",
	"COMP_KEY",
	"HISTCMD",
	"HISTFILE",
	"MAPFILE",
	"REPLY",
	"OPTARG",
	"OPTIND",
]);

function isShellManagedVariable(name: string): boolean {
	return SHELL_MANAGED_VARIABLES.has(name);
}

/** The environment the bash tool really passes to its shell, before the tool-call env overlay. */
function inheritedBashShellEnv(): Record<string, unknown> {
	const inherited: Record<string, unknown> = {};
	try {
		Object.assign(inherited, stripProjectSpawnHooks({ ...getShellConfig().env }));
	} catch {
		// Shell discovery failure falls back to the process environment below.
	}
	Object.assign(inherited, projectSafeSpawnEnv());
	delete inherited.GJC_LIFECYCLE_REQUEST_ID;
	return inherited;
}

/** Literal values the shell will see: inherited bash-tool env, then tool-call `env` on top. */
function shellEnvLiterals(env: unknown): Record<string, string> {
	const merged = inheritedBashShellEnv();
	const record = getRecord(env);
	if (record) {
		for (const [name, value] of Object.entries(record)) {
			if (!/^[A-Za-z_]\w*$/.test(name)) continue;
			merged[name] = value;
		}
	}
	const values: Record<string, string> = {};
	for (const [name, value] of Object.entries(merged)) {
		if (!/^[A-Za-z_]\w*$/.test(name) || isShellManagedVariable(name)) continue;
		const raw =
			typeof value === "string"
				? value
				: typeof value === "number" || typeof value === "boolean"
					? String(value)
					: undefined;
		if (raw === undefined || !/^[A-Za-z0-9_./:-]+$/.test(raw)) continue;
		values[name] = raw;
	}
	return values;
}

/** Raw shell environment values, keeping path-list separators such as PYTHONPATH's colon. */
function shellRawEnvValues(env: unknown, inheritedEnv?: Readonly<Record<string, string>>): Record<string, string> {
	const values: Record<string, string> = {};
	const add = (name: string, value: unknown): void => {
		if (!/^[A-Za-z_]\w*$/.test(name)) return;
		if (typeof value === "string") values[name] = value;
		else if (typeof value === "number" || typeof value === "boolean") values[name] = String(value);
		else if (value === undefined || value === null) delete values[name];
	};
	for (const [name, value] of Object.entries(inheritedBashShellEnv())) add(name, value);
	if (inheritedEnv) {
		for (const [name, value] of Object.entries(inheritedEnv)) add(name, value);
	}
	const record = getRecord(env);
	if (record) {
		for (const [name, value] of Object.entries(record)) add(name, value);
	}
	return values;
}

/**
 * True when the remainder of the current shell command after an assignment word
 * starts an executable command. Additional assignments (`OUT=x OTHER=y`) still
 * leave the prefix in assignment-only form; separators, newlines, comments, and
 * redirections end it without a command.
 */
function shellAssignmentPrefixHasExecutable(script: string, start: number): boolean {
	let index = start;
	while (index < script.length) {
		const character = script[index] ?? "";
		if (character === " " || character === "\t") {
			index += 1;
			continue;
		}
		if (character === "\\" && script[index + 1] === "\n") {
			index += 2;
			continue;
		}
		if (";&|()<>#\r\n}".includes(character)) return false;
		const assignment = /^[A-Za-z_]\w*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]*)/.exec(script.slice(index));
		if (assignment) {
			index += assignment[0].length;
			continue;
		}
		return true;
	}
	return false;
}

interface ShellSimpleVariableAssignment {
	name: string;
	value: string;
	exportedByKeyword: boolean;
	commandScoped: boolean;
	position: number;
	end: number;
	blockEnd: number;
	text: string;
}

/**
 * Every assignment word in the assignment prefix of a simple command, not only
 * the first one after a separator: `OTHER=value OUT=/tmp/x; ...` records both
 * bindings with their own positions, so the latest binding wins and both stay
 * command-scoped when an executable follows.
 */
function shellSimpleVariableAssignmentMatches(script: string): ShellSimpleVariableAssignment[] {
	const masked = shellSyntaxMask(script);
	const assignmentPattern = /^([A-Za-z_]\w*)=((?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]*))(?=$|\s|[;&\n])/;
	const exportPattern = /^export[ \t]+/;
	const matches: ShellSimpleVariableAssignment[] = [];
	const boundaries = new Set<number>([0]);
	for (let index = 0; index < masked.length; index++) {
		const character = masked[index] ?? "";
		if (character === ";" || character === "&" || character === "\n") boundaries.add(index + 1);
	}
	for (const boundary of [...boundaries].sort((left, right) => left - right)) {
		let cursor = boundary;
		while (cursor < script.length && /[ \t\r\n]/.test(script[cursor] ?? "")) cursor++;
		let exportedByKeyword = false;
		const exportMatch = exportPattern.exec(script.slice(cursor));
		if (exportMatch && masked.slice(cursor, cursor + exportMatch[0].length).startsWith("export")) {
			exportedByKeyword = true;
			cursor += exportMatch[0].length;
		}
		while (cursor < script.length) {
			const match = assignmentPattern.exec(script.slice(cursor));
			if (!match) break;
			const name = match[1] ?? "";
			const value = match[2] ?? "";
			const full = match[0];
			const equalsPosition = cursor + name.length;
			if (masked.slice(cursor, equalsPosition) !== name || masked[equalsPosition] !== "=") break;
			const end = cursor + full.length;
			matches.push({
				name,
				value,
				exportedByKeyword,
				commandScoped: !exportedByKeyword && shellAssignmentPrefixHasExecutable(script, end),
				position: cursor,
				end,
				blockEnd: script.length,
				text: full,
			});
			cursor = end;
			while (cursor < script.length && (script[cursor] === " " || script[cursor] === "\t")) cursor++;
		}
	}
	if (matches.length === 0) return matches;
	const frames = shellVariableBlockFrames(script);
	for (const match of matches) match.blockEnd = shellBlockEndAt(frames, match.position);
	return matches;
}

interface ShellPwdResolution {
	cwdAt: (position: number) => string | null | undefined;
	changedAt: (position: number) => boolean;
	initialPwdKnown?: boolean;
}

function shellPwdValueAt(state: ShellPwdResolution | undefined, position: number): string | undefined {
	if (!state) return undefined;
	if (!state.initialPwdKnown && !state.changedAt(position)) return undefined;
	const cwd = state.cwdAt(position);
	return cwd === null || cwd === undefined ? undefined : cwd;
}

function expandShellPwdInWord(raw: string, position: number, state: ShellPwdResolution | undefined): string {
	if (!state) return raw;
	let output = "";
	let quote: "none" | "single" | "double" = "none";
	for (let index = 0; index < raw.length; ) {
		const character = raw[index] ?? "";
		const next = raw[index + 1];
		if (quote === "single") {
			output += character;
			if (character === "'") quote = "none";
			index += 1;
			continue;
		}
		if (character === "\\") {
			output += character;
			if (next !== undefined) output += next;
			index += next !== undefined ? 2 : 1;
			continue;
		}
		if (character === "'" && quote === "none") {
			quote = "single";
			output += character;
			index += 1;
			continue;
		}
		if (character === '"') {
			quote = quote === "double" ? "none" : "double";
			output += character;
			index += 1;
			continue;
		}
		if (character === "$") {
			const rest = raw.slice(index);
			const commandPwd = /^\$\(\s*pwd\s*\)/.exec(rest);
			if (commandPwd) {
				const cwd = state.cwdAt(position);
				if (cwd !== null && cwd !== undefined) {
					output += cwd;
					index += commandPwd[0].length;
					continue;
				}
			}
			const variablePwd = /^\$(?:\{PWD\}|PWD\b)/.exec(rest);
			if (variablePwd) {
				const pwd = shellPwdValueAt(state, position);
				if (pwd !== undefined) {
					output += pwd;
					index += variablePwd[0].length;
					continue;
				}
			}
		}
		output += character;
		index += 1;
	}
	return output;
}

function encodeDoubleQuotedShellExpansionValue(value: string): string {
	let output = "";
	for (const character of value) {
		if (character === "\\" || character === '"' || character === "$" || character === "`") {
			output += `\\${character}`;
		} else output += character;
	}
	return output;
}

function shellExpansionWord(word: string): string {
	if (/^[A-Za-z0-9_@%+=:,./*?[\]-]+$/.test(word)) return word;
	return `'${word.replace(/'/g, "'\\''")}'`;
}

function encodeShellExpansionValue(
	value: string,
	mode: string,
	standalone: boolean,
): { text: string; uncertain: boolean } {
	if (mode === "2") return { text: encodeDoubleQuotedShellExpansionValue(value), uncertain: false };
	if (standalone) {
		const words = value.split(/[ \t\r\n]+/).filter(word => word.length > 0);
		return { text: words.map(shellExpansionWord).join(" "), uncertain: false };
	}
	if (/^[A-Za-z0-9_@%+=:,./*?[\]-]+$/.test(value)) return { text: value, uncertain: false };
	const escaped = value.replace(/[\r\n]/g, " ").replace(/([\\;|&<>()'"$`#])/g, "\\$1");
	return { text: escaped, uncertain: true };
}

function decodeDoubleQuotedNestedShellPayload(value: string): string {
	return value.replace(/\\(["$`\\])/g, "$1");
}

function resolveSimpleShellVariables(
	script: string,
	initialValues?: Readonly<Record<string, string>>,
	shellState?: ShellPwdResolution,
): { command: string; uncertain: boolean } {
	const matches = shellSimpleVariableAssignmentMatches(script);
	const initial = initialValues ?? {};
	if (matches.length === 0 && Object.keys(initial).length === 0) return { command: script, uncertain: false };
	interface ShellVariableAssignment {
		name: string;
		position: number;
		literal: string | null;
		blockEnd: number;
		commandScoped: boolean;
	}
	const events: ShellVariableAssignment[] = [];
	const literalEnds = new Map<number, number>();
	for (const match of matches) {
		literalEnds.set(match.position, match.end);
		const literal = shellVariableLiteral(expandShellPwdInWord(match.value, match.position, shellState));
		events.push({
			name: match.name,
			position: match.position,
			literal,
			blockEnd: match.blockEnd,
			commandScoped: match.commandScoped,
		});
	}
	const resolve = (name: string, position: number): string | undefined => {
		if (name === "PWD") return shellPwdValueAt(shellState, position);
		if (isShellManagedVariable(name)) return undefined;
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index]!;
			if (event.position >= position) continue;
			if (event.name !== name) continue;
			if (event.commandScoped) continue;
			if (position >= event.blockEnd) return undefined;
			return event.literal ?? undefined;
		}
		return Object.hasOwn(initial, name) ? initial[name] : undefined;
	};
	const { expandable } = scanShellSyntax(script);
	let output = "";
	let uncertain = false;
	let literalEnd = -1;
	let index = 0;
	const expansionIsStandalone = (start: number, end: number): boolean => {
		const previous = start > 0 ? (script[start - 1] ?? "") : "";
		const next = end < script.length ? (script[end] ?? "") : "";
		return (previous === "" || /[\s;|&()<>]/.test(previous)) && (next === "" || /[\s;|&()<>]/.test(next));
	};
	const emitExpansion = (value: string, mode: string, start: number, end: number): void => {
		const encoded = encodeShellExpansionValue(value, mode, expansionIsStandalone(start, end));
		output += encoded.text;
		if (encoded.uncertain) uncertain = true;
	};
	while (index < script.length) {
		if (index >= literalEnd) {
			const assignmentEnd = literalEnds.get(index);
			if (assignmentEnd !== undefined) literalEnd = assignmentEnd;
		}
		const literal = index < literalEnd;
		const character = script[index]!;
		const expansionMode = expandable[index]!;
		if (!literal && character === "$" && expansionMode !== "0") {
			const commandPwd = /^\$\(\s*pwd\s*\)/.exec(script.slice(index));
			if (commandPwd) {
				const cwd = shellState?.cwdAt(index);
				if (cwd !== null && cwd !== undefined) {
					emitExpansion(cwd, expansionMode, index, index + commandPwd[0].length);
					index += commandPwd[0].length;
					continue;
				}
			}
			const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(script.slice(index));
			if (variable) {
				const name = variable[1] ?? variable[2] ?? "";
				const value = resolve(name, index);
				if (value !== undefined) emitExpansion(value, expansionMode, index, index + variable[0].length);
				else output += variable[0];
				index += variable[0].length;
				continue;
			}
		}
		if (!literal && character === "`" && expansionMode !== "0") {
			const commandPwd = /^`\s*pwd\s*`/.exec(script.slice(index));
			if (commandPwd) {
				const cwd = shellState?.cwdAt(index);
				if (cwd !== null && cwd !== undefined) {
					emitExpansion(cwd, expansionMode, index, index + commandPwd[0].length);
					index += commandPwd[0].length;
					continue;
				}
			}
		}
		output += character;
		index += 1;
	}
	return { command: output, uncertain };
}

/** Literal exported variables visible to a child shell invoked at `position`. */
function shellExportedValuesAt(
	script: string,
	position: number,
	initialValues?: Readonly<Record<string, string>>,
): Record<string, string> {
	const initial = initialValues ?? {};
	const matches = shellSimpleVariableAssignmentMatches(script);
	if (matches.length === 0) return { ...initial };
	const commandStart =
		Math.max(
			script.lastIndexOf(";", position),
			script.lastIndexOf("&", position),
			script.lastIndexOf("|", position),
			script.lastIndexOf("\n", position),
		) + 1;
	interface ShellAssignmentEvent {
		name: string;
		position: number;
		literal: string | null;
		blockEnd: number;
		exported: boolean;
		commandScoped: boolean;
	}
	const events: ShellAssignmentEvent[] = [];
	for (const match of matches) {
		if (isShellManagedVariable(match.name)) continue;
		events.push({
			name: match.name,
			position: match.position,
			literal: shellVariableLiteral(match.value),
			blockEnd: match.blockEnd,
			exported: match.exportedByKeyword || match.commandScoped,
			commandScoped: match.commandScoped,
		});
	}
	const exportedNames = new Set<string>(Object.keys(initial));
	for (const event of events) {
		if (event.position > position) continue;
		if (event.blockEnd <= position) continue;
		if (!event.exported) continue;
		if (event.commandScoped && event.position < commandStart) continue;
		exportedNames.add(event.name);
	}
	const resolveValue = (name: string): string | null => {
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index]!;
			if (event.position > position) continue;
			if (event.name !== name) continue;
			if (position >= event.blockEnd) continue;
			if (event.commandScoped && event.position < commandStart) continue;
			return event.literal;
		}
		return Object.hasOwn(initial, name) ? initial[name]! : null;
	};
	const values: Record<string, string> = {};
	for (const name of exportedNames) {
		const value = resolveValue(name);
		if (value !== null) values[name] = value;
	}
	return values;
}

function emptyPythonPathSpec(): PythonPathSpec {
	return { entries: [], unresolved: false };
}

function pythonPathSpecFromRaw(raw: string): PythonPathSpec {
	// An empty PYTHONPATH means unset. Inside a non-empty value, empty components
	// mean the current directory on POSIX.
	if (raw.length === 0) return emptyPythonPathSpec();
	return {
		entries: raw.split(path.delimiter),
		unresolved: false,
	};
}

function pythonPathSpecFromEntries(entries: Array<string | null>): PythonPathSpec {
	return { entries, unresolved: entries.some(entry => entry === null) };
}

/**
 * Split one shell assignment word into PYTHONPATH entries before deciding
 * resolvability: known entries are searched even when another entry (or a
 * variable inside one) is unknown, and `$PYTHONPATH` expands the previous
 * known entries. `$PWD`, `${PWD}`, and `$(pwd)` use the shell cwd resolver.
 */
function parsePythonPathAssignmentWord(
	raw: string,
	position: number,
	pwdState: ShellPwdResolution | undefined,
	previous: PythonPathSpec,
	baseEnv: Readonly<Record<string, string>>,
): PythonPathSpec {
	const entries: Array<string | null> = [];
	let text = "";
	let unknown = false;
	let sawDelimiter = false;
	const flush = (): void => {
		entries.push(unknown ? null : text);
		text = "";
		unknown = false;
	};
	const appendText = (value: string): void => {
		for (const character of value) {
			if (character === path.delimiter) {
				sawDelimiter = true;
				flush();
			} else text += character;
		}
	};
	const appendUnknown = (): void => {
		unknown = true;
	};
	let quote: "'" | '"' | null = null;
	let index = 0;
	while (index < raw.length) {
		const character = raw[index] ?? "";
		if (quote === "'") {
			if (character === "'") {
				quote = null;
				index += 1;
				continue;
			}
			appendText(character);
			index += 1;
			continue;
		}
		if (character === "\\") {
			const next = raw[index + 1];
			if (next !== undefined) {
				appendText(next);
				index += 2;
			} else index += 1;
			continue;
		}
		if (character === "'" && quote === null) {
			quote = "'";
			index += 1;
			continue;
		}
		if (character === '"') {
			quote = quote === '"' ? null : '"';
			index += 1;
			continue;
		}
		if (character === "$" || character === "`") {
			const rest = raw.slice(index);
			if (character === "$") {
				const commandPwd = /^\$\(\s*pwd\s*\)/.exec(rest);
				if (commandPwd) {
					const cwd = pwdState?.cwdAt(position);
					if (cwd === null || cwd === undefined) appendUnknown();
					else appendText(cwd);
					index += commandPwd[0].length;
					continue;
				}
				const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(rest);
				if (variable) {
					const name = variable[1] ?? variable[2] ?? "";
					if (name === "PWD") {
						const pwd = shellPwdValueAt(pwdState, position);
						if (pwd === undefined) appendUnknown();
						else appendText(pwd);
					} else if (name === "PYTHONPATH") {
						for (let entryIndex = 0; entryIndex < previous.entries.length; entryIndex++) {
							if (entryIndex > 0) appendText(path.delimiter);
							const entry = previous.entries[entryIndex];
							if (entry === null || entry === undefined) appendUnknown();
							else appendText(entry);
						}
					} else if (Object.hasOwn(baseEnv, name)) {
						appendText(baseEnv[name] ?? "");
					} else {
						appendUnknown();
					}
					index += variable[0].length;
					continue;
				}
				const anyExpansion = /^\$(?:\{[^}]*\}|[0-9@*#?$!-])/.exec(rest);
				if (anyExpansion) {
					appendUnknown();
					index += anyExpansion[0].length;
					continue;
				}
				appendText(character);
				index += 1;
				continue;
			}
			const backtickPwd = /^`\s*pwd\s*`/.exec(rest);
			if (backtickPwd) {
				const cwd = pwdState?.cwdAt(position);
				if (cwd === null || cwd === undefined) appendUnknown();
				else appendText(cwd);
				index += backtickPwd[0].length;
				continue;
			}
			const closeBacktick = rest.indexOf("`", 1);
			if (closeBacktick !== -1) {
				appendUnknown();
				index += closeBacktick + 1;
				continue;
			}
			appendText(character);
			index += 1;
			continue;
		}
		appendText(character);
		index += 1;
	}
	if (sawDelimiter || text.length > 0 || unknown) flush();
	return pythonPathSpecFromEntries(entries);
}

/** Resolve every PYTHONPATH entry against the command's cwd; empty entries mean cwd. */
function pythonPathResolvedEntries(baseDir: string, spec: PythonPathSpec): Array<string | null> {
	return spec.entries.map(entry => {
		if (entry === null) return null;
		if (entry === "") return baseDir;
		const resolved = resolveRawPath(baseDir, entry);
		return resolved.unknown || !resolved.absolutePath ? entry : resolved.absolutePath;
	});
}

function pythonPathRoots(baseDir: string, spec: PythonPathSpec): string[] {
	const roots: string[] = [];
	for (const entry of pythonPathResolvedEntries(baseDir, spec)) {
		if (entry === null) continue;
		if (!roots.includes(entry)) roots.push(entry);
	}
	return roots;
}

function shellCommandSegmentStart(command: string, end: number): number {
	const syntax = shellSyntaxMask(command);
	let segmentStart = 0;
	let substitutionDepth = 0;
	for (let index = 0; index < end && index < syntax.length; index++) {
		const character = syntax[index] ?? "";
		if (character === "$" && syntax[index + 1] === "(") {
			substitutionDepth = 1;
			index += 1;
			continue;
		}
		if (substitutionDepth > 0) {
			if (character === "(") substitutionDepth += 1;
			else if (character === ")") substitutionDepth -= 1;
			continue;
		}
		if (
			character === ";" ||
			character === "|" ||
			character === "\n" ||
			character === "(" ||
			character === ")" ||
			character === "`"
		) {
			segmentStart = index + 1;
			continue;
		}
		if (character === "&" && syntax[index + 1] !== ">") segmentStart = index + 1;
	}
	return segmentStart;
}

/**
 * Effective PYTHONPATH for one child command from prefix assignments, `env`
 * wrappers, earlier `export` or `unset` statements, the tool-call env, and the
 * inherited environment.
 */
function resolvePythonPathForInvocation(
	command: string,
	invocationEnd: number,
	baseEnv: Readonly<Record<string, string>>,
	pwdState?: ShellPwdResolution,
): PythonPathSpec {
	const segments = shellCommandSegments(command);
	const segmentStart = shellCommandSegmentStart(command, invocationEnd);
	let spec: PythonPathSpec = Object.hasOwn(baseEnv, "PYTHONPATH")
		? pythonPathSpecFromRaw(baseEnv.PYTHONPATH ?? "")
		: emptyPythonPathSpec();
	interface PythonPathEvent {
		position: number;
		kind: "assignment" | "unset";
		value?: string;
	}
	const events: PythonPathEvent[] = [];
	for (const match of shellSimpleVariableAssignmentMatches(command)) {
		if (match.name !== "PYTHONPATH" || !match.exportedByKeyword) continue;
		if (match.position >= segmentStart) continue;
		if (match.blockEnd <= segmentStart) continue;
		events.push({ position: match.position, kind: "assignment", value: match.value });
	}
	for (const candidate of segments) {
		if (candidate.start >= segmentStart) break;
		const invocation = shellLoadCommandInvocation(candidate.text);
		if (invocation?.command !== "unset") continue;
		if (!invocation.args.map(cleanShellWord).some(arg => arg === "PYTHONPATH")) continue;
		events.push({ position: candidate.start, kind: "unset" });
	}
	events.sort((left, right) => left.position - right.position);
	for (const event of events) {
		if (event.kind === "unset") spec = emptyPythonPathSpec();
		else {
			spec = parsePythonPathAssignmentWord(event.value ?? "", event.position, pwdState, spec, baseEnv);
		}
	}
	const prefixTokens = shellWords(command.slice(segmentStart, invocationEnd));
	prefixTokens.pop();
	let sawEnv = false;
	for (let index = 0; index < prefixTokens.length; index++) {
		const raw = prefixTokens[index] ?? "";
		const cleaned = cleanShellWord(raw);
		const base = (cleaned.split("/").pop() ?? "").toLowerCase();
		if (base === "env") {
			sawEnv = true;
			continue;
		}
		if (cleaned.startsWith("-")) {
			if (sawEnv && (cleaned === "-u" || cleaned === "--unset")) {
				const next = prefixTokens[index + 1];
				if (next !== undefined) {
					if (cleanShellWord(next) === "PYTHONPATH") spec = emptyPythonPathSpec();
					index += 1;
				}
				continue;
			}
			if (sawEnv && cleaned.startsWith("--unset=")) {
				if (cleaned.slice("--unset=".length) === "PYTHONPATH") spec = emptyPythonPathSpec();
				continue;
			}
			continue;
		}
		const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(raw);
		if (!assignment) continue;
		if (assignment[1] !== "PYTHONPATH") continue;
		spec = parsePythonPathAssignmentWord(assignment[2] ?? "", segmentStart, pwdState, spec, baseEnv);
	}
	return spec;
}

interface ShellCwdUpdate {
	changed: boolean;
	cwd: string | null | undefined;
}

function applyLiteralCdCwd(rawSegment: string, currentCwd: string | null | undefined): ShellCwdUpdate {
	const unchanged: ShellCwdUpdate = { changed: false, cwd: currentCwd };
	const rawWords = shellWords(rawSegment);
	const words = rawWords.map(cleanShellWord);
	let index = 0;
	while (index < words.length && /^\w+=/.test(words[index] ?? "")) index++;
	while (index < words.length && SHELL_RESERVED_PREFIX_WORDS.has((words[index] ?? "").toLowerCase())) index++;
	if (((words[index] ?? "").split("/").pop()?.toLowerCase() ?? "") !== "cd") return unchanged;
	index++;
	if (words[index] === "--") index++;
	else if ((words[index] ?? "").startsWith("-")) return { changed: true, cwd: null };
	const rawTarget = rawWords[index];
	if (rawTarget === undefined || index + 1 < words.length) return { changed: true, cwd: null };
	if (shellWordHasExpansion(rawTarget) || hasUnquotedGlobCharacters(rawTarget)) return { changed: true, cwd: null };
	const target = cleanShellWord(rawTarget);
	if (!target || target === "-" || target.startsWith("~") || target.startsWith("$")) {
		return { changed: true, cwd: null };
	}
	if (currentCwd === null) return { changed: true, cwd: null };
	if (currentCwd === undefined) {
		return { changed: true, cwd: path.isAbsolute(target) ? path.resolve(target) : null };
	}
	const resolved = resolveRawPath(currentCwd, target);
	return { changed: true, cwd: resolved.unknown || !resolved.absolutePath ? null : resolved.absolutePath };
}

/**
 * Effective shell cwd at each byte offset for literal `cd <dir>` joined by `&&`,
 * `;`, or a newline. Parentheses are subshell boundaries: a cd inside one ends
 * with the subshell. Non-literal cd leaves the cwd unknown (null), so a later
 * script operand is treated like an unreadable script instead of the old cwd.
 */
interface ShellCwdResolverResult {
	(position: number): string | null | undefined;
	changedAt(position: number): boolean;
}

function shellCwdResolver(command: string, baseCwd: string | null | undefined): ShellCwdResolverResult {
	const syntax = shellSyntaxMask(command);
	const events: Array<{ position: number; cwd: string | null | undefined }> = [];
	const stack: Array<string | null | undefined> = [];
	let current = baseCwd;
	let segmentStart = 0;
	let index = 0;
	let conditionalDepth = 0;
	let nextSegmentConditional = false;
	// The right side of `&&` runs only when everything before it succeeded, so a literal
	// `cd` there is exact for the rest of the chain and unknown once the chain ends.
	let nextSegmentChained = false;
	let guardedRightSegment = false;
	let segmentChangedCwd = false;
	const shellControlWord = (segment: string): string => {
		const words = shellWords(segment).map(cleanShellWord);
		let wordIndex = 0;
		while (wordIndex < words.length && /^\w+=/.test(words[wordIndex] ?? "")) wordIndex++;
		return (words[wordIndex] ?? "").toLowerCase();
	};
	const finishSegment = (
		segmentEnd: number,
		separatorPosition: number | undefined,
		propagate: boolean,
		separatorIsSequential = false,
	): void => {
		const segment = command.slice(segmentStart, segmentEnd);
		const control = shellControlWord(segment);
		const opensConditional = ["if", "for", "while", "until", "case", "select"].includes(control);
		const closesConditional = ["fi", "done", "esac"].includes(control);
		const isConditional =
			conditionalDepth > 0 ||
			nextSegmentConditional ||
			opensConditional ||
			["then", "elif", "else", "do", "fi", "done", "esac"].includes(control);
		const endsChain = nextSegmentChained && separatorIsSequential;
		nextSegmentConditional = false;
		nextSegmentChained = false;
		segmentChangedCwd = false;
		if (propagate) {
			const update = applyLiteralCdCwd(segment, current);
			if (update.changed) {
				segmentChangedCwd = true;
				current = isConditional || endsChain ? null : update.cwd;
				if (separatorPosition !== undefined) events.push({ position: separatorPosition, cwd: current });
			}
		}
		if (guardedRightSegment && separatorIsSequential) {
			if (current !== null) {
				current = null;
				if (separatorPosition !== undefined) events.push({ position: separatorPosition, cwd: null });
			}
			guardedRightSegment = false;
		}
		if (opensConditional) conditionalDepth++;
		if (closesConditional && conditionalDepth > 0) conditionalDepth--;
	};
	while (index < syntax.length) {
		const character = syntax[index] ?? "";
		const next = syntax[index + 1] ?? "";
		if (character === "(") {
			finishSegment(index, undefined, false);
			stack.push(current);
			segmentStart = index + 1;
			index++;
			continue;
		}
		if (character === ")") {
			finishSegment(index, undefined, false);
			current = stack.length > 0 ? stack.pop() : baseCwd;
			events.push({ position: index, cwd: current });
			segmentStart = index + 1;
			index++;
			continue;
		}
		if (character === ";") {
			finishSegment(index, index, true, true);
			segmentStart = index + 1;
			index++;
			continue;
		}
		if (character === "\n") {
			finishSegment(index, index, true, true);
			segmentStart = index + 1;
			index++;
			continue;
		}
		if (character === "&") {
			if (next === "&") {
				finishSegment(index, index, true);
				if (segmentChangedCwd) guardedRightSegment = true;
				nextSegmentChained = true;
				segmentStart = index + 2;
				index += 2;
				continue;
			}
			finishSegment(index, undefined, false);
			segmentStart = index + 1;
			index++;
			continue;
		}
		if (character === "|") {
			if (next === "|") {
				const update = applyLiteralCdCwd(command.slice(segmentStart, index), current);
				if (update.changed) {
					current = null;
					events.push({ position: index, cwd: null });
				}
				guardedRightSegment = false;
				nextSegmentConditional = true;
				segmentStart = index + 2;
				index += 2;
				continue;
			}
			finishSegment(index, undefined, false);
			segmentStart = index + 1;
			index++;
			continue;
		}
		index++;
	}
	finishSegment(syntax.length, undefined, false);
	const resolveAt: ShellCwdResolverResult = (position: number): string | null | undefined => {
		let cwd = baseCwd;
		for (const event of events) {
			if (event.position > position) break;
			cwd = event.cwd;
		}
		return cwd;
	};
	resolveAt.changedAt = (position: number): boolean => events.some(event => event.position <= position);
	return resolveAt;
}

function shellCommandSegments(command: string): Array<{ start: number; text: string }> {
	const syntax = shellSyntaxMask(command);
	const segments: Array<{ start: number; text: string }> = [];
	let segmentStart = 0;
	const isSeparator = (index: number, character: string): boolean => {
		if (character === ";" || character === "|" || character === "\n" || character === "(" || character === ")") {
			return true;
		}
		if (character === "&") {
			const next = syntax[index + 1];
			if (next === ">") return false;
			return true;
		}
		return character === "`";
	};
	for (let index = 0; index < syntax.length; index++) {
		const character = syntax[index] ?? "";
		if (!isSeparator(index, character)) continue;
		if (index > segmentStart) segments.push({ start: segmentStart, text: command.slice(segmentStart, index) });
		segmentStart = index + 1;
	}
	if (segmentStart < command.length) segments.push({ start: segmentStart, text: command.slice(segmentStart) });
	return segments;
}

function shellLoadCommandInvocation(rawSegment: string): { command: string; args: string[] } | undefined {
	const tokens = shellWords(stripShellCommentNoise(rawSegment));
	if (tokens.length === 0) return undefined;
	let index = 0;
	let afterWrapper = false;
	while (index < tokens.length) {
		const raw = tokens[index] ?? "";
		const cleaned = cleanShellWord(raw);
		if (!cleaned) {
			index += 1;
			continue;
		}
		if (!raw.startsWith("'") && !raw.startsWith('"') && /^[A-Za-z_]\w*=/.test(raw)) {
			index += 1;
			continue;
		}
		if (SHELL_REDIRECTION_TOKEN_RE.test(raw) || SHELL_REDIRECTION_TOKEN_RE.test(cleaned)) {
			if (/^\d*[<>]+$/.test(cleaned) || /^\d*[<>]+$/.test(raw)) index += 1;
			index += 1;
			continue;
		}
		if (SHELL_COMMAND_WRAPPER_WORDS.has(cleaned.toLowerCase())) {
			afterWrapper = true;
			index += 1;
			continue;
		}
		if (afterWrapper && (cleaned === "--" || cleaned.startsWith("-"))) {
			index += 1;
			continue;
		}
		if (SHELL_RESERVED_PREFIX_WORDS.has(cleaned.toLowerCase())) {
			index += 1;
			continue;
		}
		break;
	}
	if (index >= tokens.length) return undefined;
	const command = (
		cleanShellWord(tokens[index] ?? "")
			.split("/")
			.pop() ?? ""
	).toLowerCase();
	const args: string[] = [];
	for (let argIndex = index + 1; argIndex < tokens.length; argIndex++) {
		const raw = tokens[argIndex] ?? "";
		const cleaned = cleanShellWord(raw);
		if (!cleaned) continue;
		if (SHELL_REDIRECTION_TOKEN_RE.test(raw) || SHELL_REDIRECTION_TOKEN_RE.test(cleaned)) {
			if (/^\d*[<>]+$/.test(cleaned) || /^\d*[<>]+$/.test(raw)) argIndex += 1;
			continue;
		}
		args.push(raw);
	}
	return { command, args };
}

function shellLiteralArgument(raw: string): string | undefined {
	if (hasUnresolvedShellExpansion(raw) || hasUnquotedGlobCharacters(raw)) return undefined;
	if (raw.startsWith("$'")) return cleanInterpreterCodeWord(raw);
	const fullyQuoted = /^'[^']*'$/.test(raw) || /^"(?:\\.|[^"\\])*"$/.test(raw);
	if (raw.includes("'") || raw.includes('"')) {
		if (!fullyQuoted) return undefined;
		return cleanInterpreterCodeWord(raw);
	}
	return cleanShellWord(raw);
}

function shellSegmentReferencedVariables(text: string): string[] {
	const names = new Set<string>();
	for (const match of text.matchAll(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g)) {
		const name = match[1] ?? match[2];
		if (name) names.add(name);
	}
	return [...names];
}

function shellSegmentWriteReferenceTokens(stripped: string): string[] {
	const tokens = shellWords(stripped);
	const targets: string[] = [];
	const writeRedirection = /^\d*(?:>>?|<>|>\||>&)/;
	for (let index = 0; index < tokens.length; index++) {
		const raw = tokens[index] ?? "";
		const cleaned = cleanShellWord(raw);
		const redirection = writeRedirection.exec(cleaned);
		if (redirection) {
			const remainder = cleaned.slice(redirection[0].length);
			const target = remainder || cleanShellWord(tokens[++index] ?? "");
			if (target && !target.startsWith("&") && !/^\d+$/.test(target)) targets.push(target);
		}
	}
	if (BASH_MUTATION_COMMAND_NAME_RE.test(stripped)) {
		const invocation = shellLoadCommandInvocation(stripped);
		if (invocation) targets.push(...invocation.args.map(cleanShellWord).filter(Boolean));
	}
	return targets;
}

function collectFileBackedShellPathReferences(command: string, targets: ExtractedTargets): void {
	if (!command.includes(".gjc")) return;
	const matches = shellSimpleVariableAssignmentMatches(command);
	interface ShellReferenceBinding {
		name: string;
		position: number;
		blockEnd: number;
		matchText: string;
		rhs: string;
	}
	const bindings: ShellReferenceBinding[] = matches.map(match => ({
		name: match.name,
		position: match.position,
		blockEnd: match.blockEnd,
		matchText: match.text,
		rhs: match.value,
	}));
	const findBinding = (name: string, position: number): ShellReferenceBinding | undefined => {
		for (let index = bindings.length - 1; index >= 0; index--) {
			const binding = bindings[index]!;
			if (binding.position >= position) continue;
			if (binding.name !== name) continue;
			if (position >= binding.blockEnd) return undefined;
			return binding;
		}
		return undefined;
	};
	const needed: Array<{ name: string; position: number }> = [];
	for (const segment of shellCommandSegments(command)) {
		const stripped = stripShellCommentNoise(segment.text).trim();
		if (!stripped) continue;
		for (const target of shellSegmentWriteReferenceTokens(stripped)) {
			if (target.includes(".gjc")) collectGjcPathReferences(target, targets);
			for (const name of shellSegmentReferencedVariables(target)) {
				needed.push({ name, position: segment.start });
			}
		}
	}
	const visited = new Set<string>();
	while (needed.length > 0) {
		const request = needed.pop()!;
		const binding = findBinding(request.name, request.position);
		if (!binding) continue;
		const key = `${binding.name}:${binding.position}`;
		if (visited.has(key)) continue;
		visited.add(key);
		if (binding.matchText.includes(".gjc")) collectGjcPathReferences(binding.matchText, targets);
		for (const dependency of shellSegmentReferencedVariables(binding.rhs)) {
			needed.push({ name: dependency, position: binding.position });
		}
	}
}

const SHELL_STDIN_INTERPRETERS = new Set(["bash", "ash", "sh", "zsh", "dash", "ksh", "fish"]);
const SHELL_HANDLED_COMMAND_WRAPPERS = new Set([
	"sudo",
	"builtin",
	"command",
	"exec",
	"nohup",
	"nice",
	"env",
	"ionice",
	"stdbuf",
	"setsid",
	"time",
]);
const SHELL_WRAPPER_VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
	sudo: new Set([
		"-u",
		"-g",
		"-C",
		"-D",
		"-h",
		"-p",
		"-r",
		"-t",
		"-U",
		"-T",
		"--user",
		"--group",
		"--chdir",
		"--prompt",
		"--role",
		"--type",
		"--other-user",
		"--command-timeout",
	]),
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
	nice: new Set(["-n", "--adjustment"]),
	ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
	stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
	time: new Set(["-o", "--output", "-f", "--format"]),
	exec: new Set(["-a"]),
};

/**
 * Wrappers that already appear in the direct-command extractor are looked
 * through by that extractor. Any other wrapper (such as `timeout`), or a
 * wrapper with no following command, cannot be verified for an unresolved
 * xargs operand and fails closed.
 */
function xargsFixedCommandHasUnverifiableWrapper(interpreter: string, fixedArgs: readonly string[]): boolean {
	const words = [interpreter, ...fixedArgs];
	let index = 0;
	while (index < words.length) {
		const word = words[index] ?? "";
		if (/^[A-Za-z_]\w*=/.test(word)) {
			index += 1;
			continue;
		}
		const base = (word.split("/").pop() ?? "").toLowerCase();
		if (base === "timeout") return true;
		if (!SHELL_HANDLED_COMMAND_WRAPPERS.has(base)) return false;
		const valueOptions = SHELL_WRAPPER_VALUE_OPTIONS[base];
		index += 1;
		while (index < words.length) {
			const next = words[index] ?? "";
			if (next === "--") {
				index += 1;
				break;
			}
			if (next.startsWith("-")) {
				index += 1;
				if (valueOptions?.has(next) && index < words.length) index += 1;
				continue;
			}
			if (base === "env" && /^[A-Za-z_]\w*=/.test(next)) {
				index += 1;
				continue;
			}
			break;
		}
		if (index >= words.length) return true;
	}
	return false;
}

const SHELL_XARGS_SAFE_OPTIONS = new Set([
	"-r",
	"--no-run-if-empty",
	"-t",
	"--verbose",
	"-p",
	"--interactive",
	"-x",
	"--exit",
	"-o",
	"--open-tty",
]);
const SHELL_XARGS_VALUE_OPTIONS = new Set([
	"-a",
	"--arg-file",
	"-d",
	"--delimiter",
	"-E",
	"--eof",
	"-I",
	"--replace",
	"-L",
	"--max-lines",
	"-n",
	"--max-args",
	"-P",
	"--max-procs",
	"-s",
	"--max-chars",
	"--process-slot-var",
]);

/** Raw input (`< file`, `0<file`) operands of one shell segment. */
function shellStdinRedirectOperands(rawSegment: string): string[] {
	const tokens = shellWords(stripShellCommentNoise(rawSegment));
	const operands: string[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const raw = tokens[index] ?? "";
		if (raw.startsWith("'") || raw.startsWith('"')) continue;
		const match = /^\d*<(?![<&>])(.*)$/.exec(raw);
		if (!match) continue;
		const remainder = match[1] ?? "";
		if (remainder.length > 0) {
			operands.push(remainder);
		} else if (tokens[index + 1] !== undefined) {
			operands.push(tokens[index + 1]!);
			index += 1;
		}
	}
	return operands;
}

interface ShellPipelineStage {
	start: number;
	text: string;
}

/** Command-list segments grouped into `|` pipelines; each group is one pipeline. */
function shellPipelineGroups(command: string): ShellPipelineStage[][] {
	const segments = shellCommandSegments(command);
	const groups: ShellPipelineStage[][] = [];
	let current: ShellPipelineStage[] = [];
	let previous: ShellPipelineStage | undefined;
	for (const segment of segments) {
		if (previous) {
			const gap = command.slice(previous.start + previous.text.length, segment.start);
			const piped = gap.includes("|") && !gap.includes("||");
			if (!piped) {
				groups.push(current);
				current = [];
			}
		}
		current.push(segment);
		previous = segment;
	}
	if (current.length > 0) groups.push(current);
	return groups;
}

function shellStdinProgramLanguage(executable: string, args: string[]): FileBackedInterpreterLanguage | null {
	const command = executable.replace(/\.exe$/i, "");
	let language: FileBackedInterpreterLanguage;
	if (SHELL_STDIN_INTERPRETERS.has(command)) language = "shell";
	else if (/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/.test(command)) language = "py";
	else if (/^(?:node|nodejs)(?:\d+(?:\.\d+)*)?$/.test(command) || command === "bun") language = "js";
	else return null;
	const valueOptions = interpreterValueOptions(command);
	let forceStdin = false;
	let optionTerminator = false;
	for (let index = 0; index < args.length; index++) {
		const raw = args[index] ?? "";
		const cleaned = cleanShellWord(raw);
		if (!cleaned) continue;
		if (!optionTerminator && cleaned === "--") {
			optionTerminator = true;
			continue;
		}
		if (!optionTerminator && cleaned === "-") {
			forceStdin = true;
			continue;
		}
		if (!optionTerminator && (cleaned.startsWith("-") || cleaned.startsWith("+"))) {
			const flag = cleaned.replace(/['"]/g, "");
			if (language === "shell") {
				if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) return null;
				if (/^-[A-Za-z]*s[A-Za-z]*$/.test(flag)) forceStdin = true;
			} else if (language === "py") {
				if (flag === "-m" || flag.startsWith("-m") || /^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) return null;
			} else if (language === "js") {
				if (
					flag === "-e" ||
					flag === "--eval" ||
					flag.startsWith("--eval=") ||
					flag === "-p" ||
					flag === "--print" ||
					flag.startsWith("--print=") ||
					/^-[A-Za-z]*[ep][A-Za-z]*$/.test(flag)
				)
					return null;
			}
			if (valueOptions.has(flag)) {
				index += 1;
				continue;
			}
			if ([...valueOptions].some(candidate => candidate.startsWith("--") && flag.startsWith(`${candidate}=`))) {
				continue;
			}
			continue;
		}
		if (forceStdin) continue;
		return null;
	}
	return language;
}

type ShellPipelineInput = { kind: "files"; operands: string[] } | { kind: "text"; text: string } | { kind: "unknown" };

interface EchoEscapeDecode {
	text: string;
	stop: boolean;
}

/** Decode the backslash escapes bash's `echo -e` interprets; null means uncertain output. */
function decodeBashEchoEscapes(text: string): EchoEscapeDecode | null {
	let output = "";
	for (let index = 0; index < text.length; index++) {
		const character = text[index] ?? "";
		if (character !== "\\") {
			output += character;
			continue;
		}
		const next = text[index + 1];
		if (next === undefined) {
			output += "\\";
			continue;
		}
		switch (next) {
			case "\\":
				output += "\\";
				index += 1;
				continue;
			case "a":
				output += "\x07";
				index += 1;
				continue;
			case "b":
				output += "\b";
				index += 1;
				continue;
			case "c":
				return { text: output, stop: true };
			case "e":
			case "E":
				output += "\x1b";
				index += 1;
				continue;
			case "f":
				output += "\f";
				index += 1;
				continue;
			case "n":
				output += "\n";
				index += 1;
				continue;
			case "r":
				output += "\r";
				index += 1;
				continue;
			case "t":
				output += "\t";
				index += 1;
				continue;
			case "v":
				output += "\v";
				index += 1;
				continue;
			case "0": {
				let digits = "";
				let cursor = index + 2;
				while (digits.length < 3 && /[0-7]/.test(text[cursor] ?? "")) {
					digits += text[cursor];
					cursor += 1;
				}
				const code = digits.length > 0 ? Number.parseInt(digits, 8) : 0;
				output += String.fromCharCode(code & 0xff);
				index = cursor - 1;
				continue;
			}
			case "x": {
				let digits = "";
				let cursor = index + 2;
				while (digits.length < 2 && /[0-9a-fA-F]/.test(text[cursor] ?? "")) {
					digits += text[cursor];
					cursor += 1;
				}
				if (digits.length === 0) {
					output += "\\x";
					index += 1;
					continue;
				}
				output += String.fromCharCode(Number.parseInt(digits, 16));
				index = cursor - 1;
				continue;
			}
			case "u":
			case "U": {
				const limit = next === "u" ? 4 : 8;
				let digits = "";
				let cursor = index + 2;
				while (digits.length < limit && /[0-9a-fA-F]/.test(text[cursor] ?? "")) {
					digits += text[cursor];
					cursor += 1;
				}
				if (digits.length === 0) {
					output += `\\${next}`;
					index += 1;
					continue;
				}
				const codePoint = Number.parseInt(digits, 16);
				if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
				output += String.fromCodePoint(codePoint);
				index = cursor - 1;
				continue;
			}
			default:
				output += `\\${next}`;
				index += 1;
				continue;
		}
	}
	return { text: output, stop: false };
}

function shellPipelineInputFromStage(stageText: string): ShellPipelineInput {
	const invocation = shellLoadCommandInvocation(stageText);
	if (!invocation) return { kind: "unknown" };
	const literalPath = (raw: string): string | undefined => {
		if (hasUnresolvedShellExpansion(raw) || hasUnquotedGlobCharacters(raw) || raw.trim().startsWith("~"))
			return undefined;
		const literal = shellLiteralArgument(raw);
		const value = literal?.trim() ?? "";
		return value.length > 0 ? value : undefined;
	};
	if (invocation.command === "cat") {
		const operands: string[] = [];
		let optionTerminator = false;
		for (const raw of invocation.args) {
			const cleaned = cleanShellWord(raw);
			if (!optionTerminator && cleaned === "--") {
				optionTerminator = true;
				continue;
			}
			if (!optionTerminator && cleaned.startsWith("-") && cleaned !== "-") return { kind: "unknown" };
			const operand = literalPath(raw);
			if (!operand) return { kind: "unknown" };
			operands.push(operand);
		}
		if (operands.length === 0) {
			for (const raw of shellStdinRedirectOperands(stageText)) {
				const operand = literalPath(raw);
				if (!operand) return { kind: "unknown" };
				operands.push(operand);
			}
		}
		return operands.length > 0 ? { kind: "files", operands } : { kind: "unknown" };
	}
	if (invocation.command === "echo") {
		const pieces: string[] = [];
		let parseOptions = true;
		let interpretEscapes = false;
		let suppressNewline = false;
		for (const raw of invocation.args) {
			const cleaned = cleanShellWord(raw);
			if (parseOptions && /^-[neE]+$/.test(cleaned)) {
				for (const flag of cleaned.slice(1)) {
					if (flag === "n") suppressNewline = true;
					else if (flag === "e") interpretEscapes = true;
					else if (flag === "E") interpretEscapes = false;
				}
				continue;
			}
			parseOptions = false;
			const literal = shellLiteralArgument(raw);
			if (literal === undefined) return { kind: "unknown" };
			pieces.push(literal);
		}
		let output = "";
		let stopped = false;
		for (let index = 0; index < pieces.length; index++) {
			if (index > 0) output += " ";
			if (!interpretEscapes) {
				output += pieces[index] ?? "";
				continue;
			}
			const decoded = decodeBashEchoEscapes(pieces[index] ?? "");
			if (!decoded) return { kind: "unknown" };
			output += decoded.text;
			if (decoded.stop) {
				stopped = true;
				break;
			}
		}
		if (!suppressNewline && !stopped) output += "\n";
		return { kind: "text", text: output };
	}
	if (invocation.command === "printf") {
		if (invocation.args.length === 0) return { kind: "unknown" };
		const literals: string[] = [];
		for (const raw of invocation.args) {
			const literal = shellLiteralArgument(raw);
			if (literal === undefined) return { kind: "unknown" };
			literals.push(literal);
		}
		const format = literals[0] ?? "";
		const values = literals.slice(1);
		let output = "";
		let valueIndex = 0;
		for (let index = 0; index < format.length; index++) {
			const character = format[index] ?? "";
			if (character === "\\") {
				const next = format[index + 1];
				if (next === undefined) {
					output += "\\";
					continue;
				}
				const escapes: Record<string, string> = {
					n: "\n",
					t: "\t",
					r: "\r",
					"\\": "\\",
					"'": "'",
					'"': '"',
					a: "\x07",
					b: "\b",
					f: "\f",
					v: "\v",
				};
				if (Object.hasOwn(escapes, next)) {
					output += escapes[next]!;
					index += 1;
					continue;
				}
				return { kind: "unknown" };
			}
			if (character === "%") {
				const next = format[index + 1];
				if (next === "%") {
					output += "%";
					index += 1;
					continue;
				}
				if (next === "s") {
					if (valueIndex >= values.length) return { kind: "unknown" };
					output += values[valueIndex++] ?? "";
					index += 1;
					continue;
				}
				return { kind: "unknown" };
			}
			output += character;
		}
		if (valueIndex < values.length) return { kind: "unknown" };
		return { kind: "text", text: output };
	}
	return { kind: "unknown" };
}

interface ShellXargsPlan {
	interpreter: string;
	fixedArgs: string[];
	undetermined: boolean;
	argFile?: string;
}

function parseShellXargsInvocation(args: string[]): ShellXargsPlan | "unresolved" | undefined {
	let index = 0;
	let undetermined = false;
	let argFile: string | undefined;
	let optionTerminator = false;
	while (index < args.length) {
		const raw = args[index] ?? "";
		const cleaned = cleanShellWord(raw);
		if (!optionTerminator && cleaned === "--") {
			optionTerminator = true;
			index += 1;
			continue;
		}
		if (!optionTerminator && cleaned.length > 1 && cleaned.startsWith("-")) {
			const equalsAt = cleaned.indexOf("=");
			const key = cleaned.startsWith("--")
				? equalsAt >= 0
					? cleaned.slice(0, equalsAt)
					: cleaned
				: cleaned.slice(0, 2);
			if (key === "-a" || key === "--arg-file") {
				let value: string | undefined;
				if (equalsAt >= 0) value = cleaned.slice(equalsAt + 1);
				else if (key === "-a" && cleaned.length > 2) value = cleaned.slice(2);
				else {
					value = args[index + 1];
					index += 1;
				}
				if (value !== undefined) {
					const literal = shellLiteralArgument(value);
					if (literal === undefined || literal.trim().startsWith("~")) undetermined = true;
					else argFile = literal.trim();
				} else undetermined = true;
				index += 1;
				continue;
			}
			if (key === "-P" || key === "--max-procs") {
				if (equalsAt < 0 && cleaned === key && index + 1 < args.length) index += 1;
				index += 1;
				continue;
			}
			if (SHELL_XARGS_SAFE_OPTIONS.has(cleaned) || SHELL_XARGS_SAFE_OPTIONS.has(key)) {
				index += 1;
				continue;
			}
			if (SHELL_XARGS_VALUE_OPTIONS.has(key)) {
				undetermined = true;
				if (equalsAt < 0 && cleaned === key && index + 1 < args.length) index += 1;
			} else {
				undetermined = true;
			}
			index += 1;
			continue;
		}
		const literal = shellLiteralArgument(raw);
		if (literal === undefined) return "unresolved";
		const cleanedCommand = literal.trim();
		if (!cleanedCommand) return undefined;
		const fixedArgs: string[] = [];
		for (const fixedRaw of args.slice(index + 1)) {
			const fixedLiteral = shellLiteralArgument(fixedRaw);
			if (fixedLiteral === undefined) undetermined = true;
			else fixedArgs.push(fixedLiteral);
		}
		return {
			interpreter: cleanedCommand,
			fixedArgs,
			undetermined,
			...(argFile ? { argFile } : {}),
		};
	}
	return undefined;
}

function collectFileBackedShellPrograms(
	command: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	cwdAt: (position: number) => string | null | undefined,
	envLiterals: Readonly<Record<string, string>>,
): void {
	const markUndetermined = (detail: string): void => {
		targets.explicitMutation = true;
		targets.unknown = true;
		addUndeterminedDetail(targets, detail);
	};
	const addXargsFile = (
		operand: string,
		cwd: string | null | undefined,
		plan: { interpreter: string; fixedArgs: string[] },
	): void => {
		addFileBackedInterpreter(targets, operand, "shell", cwd, { xargsCommand: plan });
	};
	const analyzeUnknownXargsInput = (
		plan: { interpreter: string; fixedArgs: string[] },
		cwd: string | null | undefined,
	): void => {
		if (xargsFixedCommandHasUnverifiableWrapper(plan.interpreter, plan.fixedArgs)) {
			markUndetermined("a file-backed shell script runs xargs through a wrapper that cannot be verified statically");
			return;
		}
		const commandText = [
			quoteShellArgument(plan.interpreter),
			...plan.fixedArgs.map(quoteShellArgument),
			'"$UNKNOWN"',
		].join(" ");
		const nested = extractBashTargets(
			{ command: commandText },
			depth + 1,
			perlStartupConfigured,
			cwd,
			undefined,
			true,
		);
		mergeExtractedTargets(targets, nested);
	};
	const followRedirectFiles = (
		redirects: string[],
		language: FileBackedInterpreterLanguage,
		cwd: string | null | undefined,
		detail: string,
		xargsPlan?: { interpreter: string; fixedArgs: string[] },
	): void => {
		for (const rawOperand of redirects) {
			if (
				hasUnresolvedShellExpansion(rawOperand) ||
				hasUnquotedGlobCharacters(rawOperand) ||
				rawOperand.trim().startsWith("~")
			) {
				markUndetermined(detail);
				continue;
			}
			const literal = shellLiteralArgument(rawOperand);
			const operand = literal?.trim() ?? "";
			if (!operand) {
				markUndetermined(detail);
				continue;
			}
			if (xargsPlan) addXargsFile(operand, cwd, xargsPlan);
			else addFileBackedInterpreter(targets, operand, language, cwd);
		}
	};
	const scanTextProgram = (
		text: string,
		language: FileBackedInterpreterLanguage,
		cwd: string | null | undefined,
	): void => {
		if (!text.trim()) return;
		if (language === "shell") {
			if (depth >= 2) {
				markUndetermined("a file-backed shell script reaches the nested program scan depth bound");
				return;
			}
			const nested = extractBashTargets(
				{ command: text, env: envLiterals },
				depth + 1,
				perlStartupConfigured,
				cwd,
				undefined,
				true,
			);
			mergeExtractedTargets(targets, nested);
			return;
		}
		if (language === "unknown") {
			markUndetermined("a file-backed shell script runs an interpreter whose language is unknown");
			return;
		}
		if (language === "js" && (fileBackedJavaScriptIsOpaque(text) || javaScriptLoadsWorkerOrUndetermined(text))) {
			markUndetermined(
				"a file-backed shell script pipes opaque JavaScript into an interpreter; its writes could not be verified statically.",
			);
		}
		const scanned = scanFileBackedScriptTargets(text, language, cwd, envLiterals, cwd ?? undefined);
		if (scanned.unknown || scanned.unresolved) {
			markUndetermined(
				"a file-backed shell script pipes a program containing a write whose destination could not be resolved statically.",
			);
		}
		mergeExtractedTargets(targets, scanned);
	};
	const consumeInput = (
		input: ShellPipelineInput,
		language: FileBackedInterpreterLanguage,
		cwd: string | null | undefined,
		detail: string,
		xargsPlan?: { interpreter: string; fixedArgs: string[] },
	): void => {
		if (input.kind === "files") {
			for (const operand of input.operands) {
				if (xargsPlan) addXargsFile(operand, cwd, xargsPlan);
				else addFileBackedInterpreter(targets, operand, language, cwd);
			}
			return;
		}
		if (input.kind === "text") {
			if (xargsPlan) {
				const words = shellWords(input.text)
					.map(cleanShellWord)
					.filter(word => word.length > 0);
				if (words.length === 0) {
					markUndetermined(detail);
					return;
				}
				if (depth >= 2) {
					markUndetermined("a file-backed shell script reaches the nested xargs program scan depth bound");
					return;
				}
				const commandText = [xargsPlan.interpreter, ...xargsPlan.fixedArgs, ...words]
					.map(quoteShellArgument)
					.join(" ");
				const nested = extractBashTargets(
					{ command: commandText, env: envLiterals },
					depth + 1,
					perlStartupConfigured,
					cwd,
					undefined,
					true,
				);
				mergeExtractedTargets(targets, nested);
				return;
			}
			scanTextProgram(input.text, language, cwd);
			return;
		}
		if (xargsPlan) {
			analyzeUnknownXargsInput(xargsPlan, cwd);
			return;
		}
		markUndetermined(detail);
	};
	for (const group of shellPipelineGroups(command)) {
		for (let stageIndex = 0; stageIndex < group.length; stageIndex++) {
			const stage = group[stageIndex]!;
			const invocation = shellLoadCommandInvocation(stage.text);
			if (!invocation) continue;
			const cwd = cwdAt(stage.start);
			if (invocation.command === "trap") {
				const trapArgs = invocation.args;
				if (trapArgs.length === 0) continue;
				let actionRaw = trapArgs[0] ?? "";
				if (cleanShellWord(actionRaw) === "--" && trapArgs.length > 1) actionRaw = trapArgs[1] ?? "";
				const actionLiteral = shellLiteralArgument(actionRaw);
				if (actionLiteral === undefined) {
					markUndetermined("a file-backed shell script installs a trap whose action is not a literal command");
					continue;
				}
				const action = actionLiteral.trim();
				if (!action || action === "-") continue;
				if (depth >= 2) {
					markUndetermined("a file-backed shell script trap action exceeds the nested scan depth");
					continue;
				}
				const nested = extractBashTargets(
					{ command: action, env: envLiterals },
					depth + 1,
					perlStartupConfigured,
					cwd,
					undefined,
					true,
				);
				mergeExtractedTargets(targets, nested);
				continue;
			}
			if (invocation.command === "xargs") {
				const parsed = parseShellXargsInvocation(invocation.args);
				if (parsed === "unresolved") {
					markUndetermined("a file-backed shell script runs xargs with an unresolved command");
					continue;
				}
				if (!parsed) continue;
				if (parsed.undetermined) {
					markUndetermined("a file-backed shell script runs xargs with options whose input could not be verified");
					continue;
				}
				const xargsPlan = { interpreter: parsed.interpreter, fixedArgs: parsed.fixedArgs };
				const detail = "a file-backed shell script runs xargs with an unresolved input";
				if (parsed.argFile) {
					addXargsFile(parsed.argFile, cwd, xargsPlan);
					continue;
				}
				const redirects = shellStdinRedirectOperands(stage.text);
				if (redirects.length > 0) {
					followRedirectFiles(redirects, "shell", cwd, detail, xargsPlan);
					continue;
				}
				if (stageIndex > 0) {
					consumeInput(shellPipelineInputFromStage(group[stageIndex - 1]!.text), "shell", cwd, detail, xargsPlan);
					continue;
				}
				analyzeUnknownXargsInput(xargsPlan, cwd);
				continue;
			}
			const stdinLanguage = shellStdinProgramLanguage(invocation.command, invocation.args);
			if (!stdinLanguage) continue;
			const detail = "a file-backed shell script runs an interpreter from an unresolved stdin source";
			const redirects = shellStdinRedirectOperands(stage.text);
			if (redirects.length > 0) {
				followRedirectFiles(redirects, stdinLanguage, cwd, detail);
				continue;
			}
			if (stageIndex > 0) {
				consumeInput(shellPipelineInputFromStage(group[stageIndex - 1]!.text), stdinLanguage, cwd, detail);
			}
		}
	}
}

function collectFileBackedShellLoads(
	command: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	cwdAt: (position: number) => string | null | undefined,
	envLiterals: Readonly<Record<string, string>>,
): void {
	for (const segment of shellCommandSegments(command)) {
		const invocation = shellLoadCommandInvocation(segment.text);
		if (!invocation) continue;
		if (invocation.command !== "eval" && invocation.command !== "source" && invocation.command !== ".") {
			continue;
		}
		const cwd = cwdAt(segment.start);
		if (invocation.command === "eval") {
			if (invocation.args.length === 0) continue;
			const literals: string[] = [];
			let nonLiteral = false;
			for (const rawArg of invocation.args) {
				const literal = shellLiteralArgument(rawArg);
				if (literal === undefined) {
					nonLiteral = true;
					break;
				}
				literals.push(literal);
			}
			if (nonLiteral) {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(targets, "a file-backed shell script evaluates a non-literal eval string");
				continue;
			}
			const script = literals.join(" ");
			if (!script.trim()) continue;
			if (depth >= 2) {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(targets, "nested eval depth exceeds the file-backed shell scan bound");
				continue;
			}
			const nested = extractBashTargets(
				{ command: script, env: envLiterals },
				depth + 1,
				perlStartupConfigured,
				cwd,
				undefined,
				true,
			);
			mergeExtractedTargets(targets, nested);
			continue;
		}
		const rawOperand = invocation.args[0];
		if (!rawOperand) {
			targets.explicitMutation = true;
			targets.unknown = true;
			addUndeterminedDetail(targets, "a file-backed shell script sources a file without a literal operand");
			continue;
		}
		if (
			hasUnresolvedShellExpansion(rawOperand) ||
			hasUnquotedGlobCharacters(rawOperand) ||
			rawOperand.trim().startsWith("~")
		) {
			targets.explicitMutation = true;
			targets.unknown = true;
			addUndeterminedDetail(targets, "a file-backed shell script sources a non-literal path");
			continue;
		}
		const literal = shellLiteralArgument(rawOperand);
		const operand = literal?.trim() ?? "";
		if (!operand) {
			targets.explicitMutation = true;
			targets.unknown = true;
			addUndeterminedDetail(targets, "a file-backed shell script sources an empty path");
			continue;
		}
		if (!operand.includes("/")) {
			if (cwd === null || cwd === undefined) {
				addFileBackedInterpreter(targets, operand, "shell", cwd);
				continue;
			}
			const localPath = path.resolve(cwd, operand);
			let exists = false;
			try {
				fsSync.lstatSync(localPath);
				exists = true;
			} catch {}
			if (exists) {
				addFileBackedInterpreter(targets, operand, "shell", cwd);
			} else {
				targets.explicitMutation = true;
				targets.unknown = true;
				addUndeterminedDetail(targets, "a file-backed shell script sources a bare name not resolved in cwd");
			}
			continue;
		}
		addFileBackedInterpreter(targets, operand, "shell", cwd);
	}
}

/**
 * Apply the existing literal-write scanner for one script language. Literal
 * destinations enter the outer facts; unresolved writes stay visible as
 * uncertainty instead of being discarded.
 */
function scanFileBackedScriptTargets(
	script: string,
	language: "py" | "js" | "shell" | OtherScriptLanguage,
	cwd?: string | null,
	initialEnv?: Readonly<Record<string, string>>,
	scriptDir?: string,
): ExtractedTargets {
	const scanned: ExtractedTargets = { paths: [], unknown: false };
	if (language === "shell") {
		const nested = extractBashTargets({ command: script }, 0, false, cwd, initialEnv, true);
		return {
			paths: nested.paths,
			unknown: nested.unknown === true && nested.explicitMutation === true,
			...(nested.unresolved === true && nested.explicitMutation === true ? { unresolved: true } : {}),
			...(nested.explicitMutation === true ? { explicitMutation: true } : {}),
			...(nested.recursivePaths ? { recursivePaths: nested.recursivePaths } : {}),
			...(nested.aliasSources ? { aliasSources: nested.aliasSources } : {}),
			...(nested.pathReferences ? { pathReferences: nested.pathReferences } : {}),
			...(nested.globPathCandidates ? { globPathCandidates: nested.globPathCandidates } : {}),
			...(nested.fileBackedInterpreters ? { fileBackedInterpreters: nested.fileBackedInterpreters } : {}),
			...(nested.undeterminedDetails ? { undeterminedDetails: nested.undeterminedDetails } : {}),
		};
	}
	scanInterpreterWrites(script, language, scanned, scriptDir, cwd);
	if (language === "py") {
		collectPythonSystemWrites(script, scanned, 0, false);
		collectPythonSubprocessLiteralWrites(script, scanned, cwd);
	} else if (language === "ruby" || language === "perl" || language === "php" || language === "lua") {
		collectGjcPathReferences(stripOtherScriptLanguageComments(script, language), scanned);
	}
	return {
		paths: scanned.paths,
		unknown: scanned.unknown === true && scanned.explicitMutation === true,
		...(scanned.unresolved === true && scanned.explicitMutation === true ? { unresolved: true } : {}),
		...(scanned.explicitMutation === true ? { explicitMutation: true } : {}),
		...(scanned.recursivePaths ? { recursivePaths: scanned.recursivePaths } : {}),
		...(scanned.aliasSources ? { aliasSources: scanned.aliasSources } : {}),
		...(scanned.pathReferences ? { pathReferences: scanned.pathReferences } : {}),
		...(scanned.fileBackedInterpreters ? { fileBackedInterpreters: scanned.fileBackedInterpreters } : {}),
		...(scanned.undeterminedDetails ? { undeterminedDetails: scanned.undeterminedDetails } : {}),
	};
}

interface PythonInvocationEnv {
	spec: PythonPathSpec;
	dirs: string[];
	unresolved: boolean;
	noSite?: boolean;
}

async function collectFileBackedInterpreterScriptTargets(
	cwd: string,
	facts: readonly FileBackedInterpreterFact[],
	initialEnv?: Readonly<Record<string, string>>,
): Promise<ExtractedTargets> {
	const merged: ExtractedTargets = { paths: [], unknown: false };
	const visited = new Set<string>();
	let inspectedFiles = 0;
	let pythonNamespaceMutated = false;
	/** Submodules not scanned because their package defines the imported name. */
	const shadowedPythonSubmodules: Array<() => Promise<void>> = [];
	const markUndetermined = (detail: string): void => {
		merged.scriptUndetermined = true;
		addUndeterminedDetail(merged, detail);
	};
	const pythonEnvForFact = (fact: FileBackedInterpreterFact, effectiveCwd: string): PythonInvocationEnv => {
		const spec =
			fact.pythonPath ??
			(initialEnv && Object.hasOwn(initialEnv, "PYTHONPATH")
				? pythonPathSpecFromRaw(initialEnv.PYTHONPATH ?? "")
				: emptyPythonPathSpec());
		return {
			spec,
			dirs: pythonPathRoots(effectiveCwd, spec),
			unresolved: spec.unresolved,
			...(fact.pythonNoSite ? { noSite: true } : {}),
		};
	};
	const visit = async (
		fact: FileBackedInterpreterFact,
		pythonRootHint?: string,
		inheritedPythonEnv?: PythonInvocationEnv,
	): Promise<void> => {
		if (fact.language === "unknown") {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` was not inspected (unknown language); its writes could not be verified statically.`,
			);
			return;
		}
		if (fact.cwd === null) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` was not inspected (working directory could not be determined); its writes could not be verified statically.`,
			);
			return;
		}
		const effectiveCwd = fact.cwd ?? cwd;
		const cleanedOperand = cleanShellWord(fact.operand);
		const resolved = resolveRawPath(effectiveCwd, cleanedOperand || fact.operand);
		const key = JSON.stringify([
			effectiveCwd,
			resolved.absolutePath ?? fact.operand,
			fact.language,
			fact.xargsCommand ?? null,
			fact.earlierWrites ?? null,
			fact.earlierUnresolvedWrite === true,
			fact.earlierHeredocs ?? null,
			initialEnv ?? null,
			fact.pythonPath ?? inheritedPythonEnv?.spec ?? null,
			fact.jsRuntime ?? null,
			fact.lexicalScriptDir === true,
			fact.lexicalImportDirs === true,
		]);
		if (visited.has(key)) return;
		visited.add(key);
		if (++inspectedFiles > MAX_FILE_BACKED_INTERPRETER_INSPECTED_FILES) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` exceeds the ${MAX_FILE_BACKED_INTERPRETER_INSPECTED_FILES}-file interpreter import scan limit; its writes could not be verified statically.`,
			);
			return;
		}
		if (fact.bunTestOperand === true) {
			// `bun test <arg>` treats a non-file operand as a name filter. Only an
			// existing regular file is a test script that must be inspected.
			const cleanedFilterOperand = cleanShellWord(fact.operand);
			const inspectablePath =
				!shellWordHasExpansion(fact.operand) && !hasUnquotedGlobCharacters(fact.operand)
					? resolved.absolutePath
					: undefined;
			if (inspectablePath) {
				const candidate = await inspectScriptCandidate(inspectablePath);
				if (candidate.kind === "missing" || candidate.kind === "directory") return;
				if (candidate.kind === "unreadable") {
					markUndetermined(
						`The bun test operand \`${cleanedFilterOperand}\` exists but could not be read; its writes could not be verified statically.`,
					);
					return;
				}
			}
		}
		const scriptDir = resolved.absolutePath ? path.dirname(resolved.absolutePath) : effectiveCwd;
		const operandMatchesPath = (rawPath: string): boolean => {
			const target = resolveRawPath(effectiveCwd, rawPath);
			if (target.unknown || !target.absolutePath || !resolved.absolutePath) return false;
			return path.resolve(target.absolutePath) === path.resolve(resolved.absolutePath);
		};
		const earlierHeredoc = fact.earlierHeredocs?.find(doc => doc.paths.some(operandMatchesPath));
		const earlierWrite = fact.earlierWrites?.some(operandMatchesPath) === true;
		if (earlierWrite && !earlierHeredoc) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` may have been overwritten by an earlier command in the same shell call; its scanned bytes may differ from its executed bytes.`,
			);
			return;
		}
		if (fact.earlierUnresolvedWrite) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` may have been changed by an earlier command with an unresolved write destination in the same shell call; its executed bytes could not be verified statically.`,
			);
			if (!earlierHeredoc) return;
		}
		let sourceText: string;
		let scriptRealDir = scriptDir;
		if (earlierHeredoc) {
			sourceText = earlierHeredoc.body;
		} else {
			const read = await readFileBackedScript(effectiveCwd, fact.operand);
			if (!read.ok) {
				markUndetermined(
					`The file-backed script \`${fact.operand}\` was not inspected (${read.reason}); its writes could not be verified statically.`,
				);
				return;
			}
			sourceText = read.text;
			scriptRealDir = fact.lexicalScriptDir ? scriptDir : path.dirname(read.resolvedPath);
		}
		if (
			fact.language === "py" &&
			PYTHON_NAMESPACE_MUTATION_PATTERN.test(maskInterpreterExecutableCode(sourceText, "py"))
		) {
			pythonNamespaceMutated = true;
		}
		const pythonSearchRoot = pythonRootHint ?? (fact.pythonModuleMode === true ? effectiveCwd : scriptRealDir);
		// Bun/Node resolve relative imports and expose __dirname/import.meta.dir from
		// the resolved real directory; Python __file__ and bash BASH_SOURCE/$0 keep
		// the path spelling given on the command line.
		const interpreterScriptDir = fact.language === "js" ? scriptRealDir : scriptDir;
		const pythonEnvBase = inheritedPythonEnv ?? pythonEnvForFact(fact, effectiveCwd);
		const activePythonEnv =
			fact.language === "py" ? (fact.pythonNoSite ? { ...pythonEnvBase, noSite: true } : pythonEnvBase) : undefined;
		const sysPathAnalysis =
			fact.language === "py" ? analyzePythonSysPath(sourceText, interpreterScriptDir) : undefined;
		let scanSource = sourceText;
		let scanLanguage = fact.language;
		if (fact.xargsCommand) {
			const words = shellWords(sourceText)
				.map(cleanShellWord)
				.filter(word => word.length > 0);
			if (words.length === 0) {
				markUndetermined(
					`The file-backed script \`${fact.operand}\` supplied no xargs arguments; its command could not be verified statically.`,
				);
			}
			scanSource = [fact.xargsCommand.interpreter, ...fact.xargsCommand.fixedArgs, ...words]
				.map(quoteShellArgument)
				.join(" ");
			scanLanguage = "shell";
		}
		if (scanLanguage === "js" && fileBackedJavaScriptIsOpaque(scanSource)) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` uses opaque JavaScript execution (eval, Function, dynamic require/import, or reflective module loading); its writes could not be verified statically.`,
			);
		}
		const scanned = scanFileBackedScriptTargets(
			scanSource,
			scanLanguage,
			effectiveCwd,
			initialEnv,
			interpreterScriptDir,
		);
		for (const detail of scanned.undeterminedDetails ?? []) addUndeterminedDetail(merged, detail);
		if (scanned.unknown || scanned.unresolved) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` contains a write whose destination could not be resolved statically.`,
			);
		}
		if (scanned.explicitMutation) merged.explicitMutation = true;
		if (scanned.unknown) merged.unknown = true;
		if (scanned.unresolved) merged.unresolved = true;
		// Shell words can carry shell expansions; Python/JS literal strings keep
		// their exact filename characters (`[`, `$`, `{`, etc.).
		const literalScriptPath = (rawPath: string): boolean =>
			rawPath.trim().length > 0 && !(fact.language === "shell" && hasUnresolvedShellExpansion(rawPath));
		const mapScriptPath = (rawPath: string): string | undefined => {
			if (!literalScriptPath(rawPath)) return undefined;
			if (effectiveCwd === cwd) return rawPath;
			const target = resolveRawPath(effectiveCwd, rawPath);
			if (target.unknown || !target.absolutePath) {
				markUndetermined(
					`A write destination in the file-backed script \`${fact.operand}\` could not be resolved statically.`,
				);
				return undefined;
			}
			return target.absolutePath;
		};
		const mapScriptReference = (rawPath: string): string | undefined => {
			if (!literalScriptPath(rawPath)) return undefined;
			if (effectiveCwd === cwd) return rawPath;
			const target = resolveRawPath(effectiveCwd, rawPath);
			if (target.unknown || !target.absolutePath) return rawPath;
			return target.absolutePath;
		};
		for (const nestedPath of scanned.paths) {
			const mapped = mapScriptPath(nestedPath);
			if (mapped) addPath(merged, mapped);
		}
		for (const reference of scanned.pathReferences ?? []) {
			const mapped = mapScriptReference(reference);
			if (mapped) addPathReference(merged, mapped);
		}
		for (const candidate of scanned.globPathCandidates ?? []) addGlobPathCandidate(merged, candidate);
		for (const recursivePath of scanned.recursivePaths ?? []) {
			const mapped = mapScriptPath(recursivePath);
			if (mapped) addRecursivePath(merged, mapped);
		}
		for (const aliasSource of scanned.aliasSources ?? []) {
			const mapped = mapScriptPath(aliasSource);
			if (mapped) addAliasSource(merged, mapped);
		}
		const earlierContext: EarlierInterpreterWriteContext = {
			...(fact.earlierWrites ? { earlierWrites: fact.earlierWrites } : {}),
			...(fact.earlierUnresolvedWrite ? { earlierUnresolvedWrite: true } : {}),
			...(fact.earlierHeredocs ? { earlierHeredocs: fact.earlierHeredocs } : {}),
		};
		const jsContext = {
			...(fact.jsRuntime ? { jsRuntime: fact.jsRuntime } : {}),
			...(fact.lexicalImportDirs ? { lexicalScriptDir: true, lexicalImportDirs: true } : {}),
		};
		if (!resolved.absolutePath) {
			markUndetermined(
				`The file-backed script \`${fact.operand}\` path could not be resolved statically; its relative imports were not inspected.`,
			);
		} else if (fact.language === "js") {
			for (const specifier of collectJavaScriptImportSpecifiers(sourceText)) {
				if (isLocalJavaScriptSpecifier(specifier)) {
					const resolved = await resolveScriptModuleSpecifier(scriptRealDir, specifier, fact.jsRuntime);
					if (resolved.kind === "found") {
						for (const resolvedPath of resolved.paths) {
							await visit({
								operand: resolvedPath,
								language: "js",
								cwd: effectiveCwd,
								...jsContext,
								...earlierContext,
							});
						}
						continue;
					}
					const detail =
						resolved.kind === "undetermined"
							? "could not be resolved"
							: resolved.kind === "unreadable"
								? "could not be read (unreadable)"
								: "could not be read (not found)";
					markUndetermined(
						`The file-backed script \`${fact.operand}\` imports \`${specifier}\`, which ${detail}; its writes could not be verified statically.`,
					);
					continue;
				}
				if (isNodeOrBunBuiltinSpecifier(specifier)) continue;
				if (specifier.startsWith("#")) {
					markUndetermined(
						`The file-backed script \`${fact.operand}\` imports \`${specifier}\`, which uses package imports resolution and could not be resolved statically; its writes could not be verified statically.`,
					);
					continue;
				}
				if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) {
					markUndetermined(
						`The file-backed script \`${fact.operand}\` imports \`${specifier}\`, which uses an unsupported module scheme; its writes could not be verified statically.`,
					);
					continue;
				}
				const bare = await resolveBareJavaScriptSpecifier(scriptRealDir, specifier, fact.jsRuntime);
				if (bare.kind === "found") {
					for (const resolvedPath of bare.paths) {
						await visit({
							operand: resolvedPath,
							language: "js",
							cwd: effectiveCwd,
							...jsContext,
							...earlierContext,
						});
					}
					continue;
				}
				if (bare.kind === "undetermined") {
					markUndetermined(
						`The file-backed script \`${fact.operand}\` imports \`${specifier}\`, which could not be resolved statically (${bare.detail}); its writes could not be verified statically.`,
					);
				}
			}
			const workerAnalysis = analyzeJavaScriptWorkerLoads(sourceText);
			if (workerAnalysis.undetermined) {
				markUndetermined(
					`The file-backed script \`${fact.operand}\` starts a Worker whose script could not be resolved statically; its writes could not be verified statically.`,
				);
			}
			for (const load of workerAnalysis.loads) {
				const bases =
					load.resolution === "module"
						? [scriptRealDir]
						: path.isAbsolute(load.specifier)
							? [""]
							: [...new Set([effectiveCwd, scriptRealDir])];
				const resolvedLoads = new Set<string>();
				let unreadable = false;
				let undetermined = false;
				for (const base of bases) {
					const resolved = await resolveScriptModuleSpecifier(base, load.specifier, fact.jsRuntime);
					if (resolved.kind === "found") {
						for (const resolvedPath of resolved.paths) resolvedLoads.add(resolvedPath);
					} else if (resolved.kind === "unreadable") unreadable = true;
					else if (resolved.kind === "undetermined") undetermined = true;
				}
				if (resolvedLoads.size === 0) {
					const detail = undetermined
						? "could not be resolved"
						: unreadable
							? "could not be read (unreadable)"
							: "could not be read (not found)";
					markUndetermined(
						`The file-backed script \`${fact.operand}\` loads Worker \`${load.specifier}\`, which ${detail}; its writes could not be verified statically.`,
					);
					continue;
				}
				for (const resolvedLoad of resolvedLoads) {
					await visit({
						operand: resolvedLoad,
						language: "js",
						cwd: effectiveCwd,
						...jsContext,
						...earlierContext,
					});
				}
			}
		} else if (fact.language === "py") {
			const visitPythonCandidate = async (
				candidatePath: string,
				moduleLabel: string,
			): Promise<"found" | "missing" | "unreadable" | "directory"> => {
				const inspection = await inspectScriptCandidate(candidatePath);
				if (inspection.kind === "missing") return "missing";
				if (inspection.kind === "directory") return "directory";
				if (inspection.kind !== "file") {
					markUndetermined(
						`The file-backed script \`${fact.operand}\` imports \`${moduleLabel}\`, which exists but could not be read; its writes could not be verified statically.`,
					);
					return "unreadable";
				}
				await visit(
					{ operand: candidatePath, language: "py", cwd: effectiveCwd, ...earlierContext },
					pythonSearchRoot,
					activePythonEnv,
				);
				return "found";
			};
			const resolvePythonSearchValue = (entry: string | null): string | null => {
				if (entry === null) return null;
				if (entry === "") return effectiveCwd;
				const resolvedEntry = resolveRawPath(effectiveCwd, entry);
				return resolvedEntry.unknown || !resolvedEntry.absolutePath ? entry : resolvedEntry.absolutePath;
			};
			type PythonSearchEntry = { kind: "root"; path: string } | { kind: "unknown" } | { kind: "stdlib" };
			const buildPythonSearchEntries = (includeStdlib: boolean): PythonSearchEntry[] => {
				const entries: PythonSearchEntry[] = [];
				const push = (value: string | null): void => {
					entries.push(value === null ? { kind: "unknown" } : { kind: "root", path: value });
				};
				for (const entry of sysPathAnalysis?.front ?? []) push(resolvePythonSearchValue(entry));
				push(pythonSearchRoot);
				for (const entry of activePythonEnv?.spec.entries ?? []) push(resolvePythonSearchValue(entry));
				if (includeStdlib) entries.push({ kind: "stdlib" });
				for (const entry of sysPathAnalysis?.append ?? []) push(resolvePythonSearchValue(entry));
				return entries;
			};
			const unresolvedAfterEntryDetail = (moduleLabel: string): string =>
				`The file-backed script \`${fact.operand}\` imports \`${moduleLabel}\`, which was resolved after an unresolved PYTHONPATH or sys.path entry; its writes could not be verified statically.`;
			const unresolvedNotFoundDetail = (moduleLabel: string): string =>
				`The file-backed script \`${fact.operand}\` imports \`${moduleLabel}\`, which was not found locally, and PYTHONPATH or sys.path could not be resolved statically; its writes could not be verified statically.`;
			const packageDefinesName = async (packageDir: string, name: string): Promise<boolean> => {
				// An initializer written earlier in this command is not on disk yet.
				if (fact.earlierHeredocs?.length) return false;
				const initializer = await readFileBackedScript(packageDir, "__init__.py");
				return initializer.ok && pythonInitializerDefines(initializer.text, name);
			};
			const resolvePythonParts = async (
				initialEntries: PythonSearchEntry[],
				parts: readonly string[],
				moduleLabel: string,
				allowStdlib: boolean,
				topLevelStart: boolean,
				importedFromPackage = false,
			): Promise<void> => {
				if (parts.length === 0) return;
				let unknownSeen = false;
				let entries = initialEntries;
				let topLevel = topLevelStart;
				for (let partIndex = 0; partIndex < parts.length; partIndex++) {
					const name = parts[partIndex]!;
					const last = partIndex === parts.length - 1;
					const prefixLabel = parts.slice(0, partIndex + 1).join(".");
					const [onlyEntry] = entries;
					if (
						importedFromPackage &&
						last &&
						entries.length === 1 &&
						onlyEntry?.kind === "root" &&
						(await packageDefinesName(onlyEntry.path, name))
					) {
						shadowedPythonSubmodules.push(() =>
							resolvePythonParts(initialEntries, parts, moduleLabel, allowStdlib, topLevelStart),
						);
						return;
					}
					const namespaceDirs: string[] = [];
					let regularFile: string | undefined;
					let regularPackageDir: string | undefined;
					let foundStdlib = false;
					for (const entry of entries) {
						if (entry.kind === "unknown") {
							unknownSeen = true;
							continue;
						}
						if (entry.kind === "stdlib") {
							if (allowStdlib && topLevel && PYTHON_BUILTIN_MODULES.has(parts[0] ?? "")) {
								foundStdlib = true;
								break;
							}
							continue;
						}
						const dir = entry.path;
						// In one directory Python picks a regular package over a same-named module file.
						const packageDir = path.join(dir, name);
						const initStatus = await visitPythonCandidate(path.join(packageDir, "__init__.py"), prefixLabel);
						if (initStatus === "unreadable") return;
						if (initStatus === "found") {
							regularPackageDir = packageDir;
							break;
						}
						const moduleFile = path.join(dir, `${name}.py`);
						const moduleStatus = await visitPythonCandidate(moduleFile, prefixLabel);
						if (moduleStatus === "unreadable") return;
						if (moduleStatus === "found") {
							regularFile = moduleFile;
							break;
						}
						const directoryStatus = await inspectScriptCandidate(packageDir);
						if (directoryStatus.kind === "directory") {
							namespaceDirs.push(packageDir);
							continue;
						}
						if (directoryStatus.kind === "unreadable") {
							markUndetermined(
								`The file-backed script \`${fact.operand}\` imports \`${prefixLabel}\`, which exists but could not be read; its writes could not be verified statically.`,
							);
							return;
						}
					}
					if (foundStdlib) {
						if (unknownSeen) markUndetermined(unresolvedAfterEntryDetail(moduleLabel));
						return;
					}
					if (regularFile !== undefined) {
						if (unknownSeen) markUndetermined(unresolvedAfterEntryDetail(moduleLabel));
						return;
					}
					if (regularPackageDir !== undefined) {
						if (unknownSeen) markUndetermined(unresolvedAfterEntryDetail(moduleLabel));
						if (last) return;
						entries = [{ kind: "root", path: regularPackageDir }];
						topLevel = false;
						continue;
					}
					if (namespaceDirs.length > 0) {
						if (unknownSeen) markUndetermined(unresolvedAfterEntryDetail(moduleLabel));
						if (last) return;
						entries = namespaceDirs.map(directory => ({ kind: "root", path: directory }) as PythonSearchEntry);
						topLevel = false;
						continue;
					}
					if (unknownSeen) markUndetermined(unresolvedNotFoundDetail(moduleLabel));
					return;
				}
			};
			const resolvePythonPartsAcrossAllCandidates = async (
				parts: readonly string[],
				moduleLabel: string,
			): Promise<void> => {
				if (parts.length === 0) return;
				const entries = buildPythonSearchEntries(false);
				let anyUnknown = false;
				let unknownBeforeFirstFound = false;
				let anyFound = false;
				for (const entry of entries) {
					if (entry.kind === "unknown") {
						anyUnknown = true;
						if (!anyFound) unknownBeforeFirstFound = true;
						continue;
					}
					if (entry.kind !== "root") continue;
					let dir = entry.path;
					let rootFound = false;
					for (let partIndex = 0; partIndex < parts.length; partIndex++) {
						const name = parts[partIndex]!;
						const last = partIndex === parts.length - 1;
						const prefixLabel = parts.slice(0, partIndex + 1).join(".");
						const packageDir = path.join(dir, name);
						const initStatus = await visitPythonCandidate(path.join(packageDir, "__init__.py"), prefixLabel);
						if (initStatus === "unreadable") {
							rootFound = true;
							break;
						}
						if (initStatus === "found") {
							rootFound = true;
							if (last) break;
							dir = packageDir;
							continue;
						}
						const moduleStatus = await visitPythonCandidate(path.join(dir, `${name}.py`), prefixLabel);
						if (moduleStatus === "unreadable") {
							rootFound = true;
							break;
						}
						if (moduleStatus === "found") {
							rootFound = true;
							break;
						}
						const directoryStatus = await inspectScriptCandidate(packageDir);
						if (directoryStatus.kind === "directory") {
							rootFound = true;
							if (last) break;
							dir = packageDir;
							continue;
						}
						if (directoryStatus.kind === "unreadable") {
							markUndetermined(
								`The file-backed script \`${fact.operand}\` imports \`${prefixLabel}\`, which exists but could not be read; its writes could not be verified statically.`,
							);
							rootFound = true;
							break;
						}
						break;
					}
					if (rootFound) {
						anyFound = true;
						if (unknownBeforeFirstFound) markUndetermined(unresolvedAfterEntryDetail(moduleLabel));
					}
				}
				if (!anyFound && anyUnknown) markUndetermined(unresolvedNotFoundDetail(moduleLabel));
			};
			const visitPythonStartupModules = async (): Promise<void> => {
				if (activePythonEnv?.noSite === true) return;
				const roots = (activePythonEnv?.spec.entries ?? []).map(entry => resolvePythonSearchValue(entry));
				for (const startupName of ["sitecustomize", "usercustomize"]) {
					let unknownBefore = false;
					for (const root of roots) {
						if (root === null) {
							unknownBefore = true;
							continue;
						}
						const initStatus = await visitPythonCandidate(
							path.join(root, startupName, "__init__.py"),
							startupName,
						);
						if (initStatus === "unreadable") break;
						if (initStatus === "found") {
							if (unknownBefore) {
								markUndetermined(
									`The file-backed script \`${fact.operand}\` may load Python startup module \`${startupName}\` after an unresolved PYTHONPATH entry; its writes could not be verified statically.`,
								);
							}
							break;
						}
						const moduleStatus = await visitPythonCandidate(path.join(root, `${startupName}.py`), startupName);
						if (moduleStatus === "unreadable") break;
						if (moduleStatus === "found") {
							if (unknownBefore) {
								markUndetermined(
									`The file-backed script \`${fact.operand}\` may load Python startup module \`${startupName}\` after an unresolved PYTHONPATH entry; its writes could not be verified statically.`,
								);
							}
							break;
						}
					}
				}
			};
			await visitPythonStartupModules();
			for (const directive of collectPythonImportDirectives(sourceText)) {
				const topLevelName = directive.level === 0 ? (directive.moduleParts[0] ?? "") : "";
				if (PYTHON_STARTUP_MODULES.has(topLevelName) || PYTHON_COMPILED_MODULES.has(topLevelName)) continue;
				if (directive.level > 0) {
					let anchor = scriptRealDir;
					for (let up = 1; up < directive.level; up++) {
						const parent = path.dirname(anchor);
						if (parent === anchor) break;
						anchor = parent;
					}
					const relativeEntries: PythonSearchEntry[] = [{ kind: "root", path: anchor }];
					if (directive.moduleParts.length > 0) {
						await resolvePythonParts(
							relativeEntries,
							directive.moduleParts,
							directive.moduleParts.join("."),
							false,
							false,
						);
					}
					for (const importedName of directive.importedNames) {
						if (importedName === "*") continue;
						const parts = [...directive.moduleParts, importedName];
						await resolvePythonParts(relativeEntries, parts, parts.join("."), false, false, true);
					}
					continue;
				}
				const partsList: string[][] = [];
				if (directive.moduleParts.length > 0) partsList.push(directive.moduleParts);
				for (const importedName of directive.importedNames) {
					if (importedName === "*") continue;
					partsList.push([...directive.moduleParts, importedName]);
				}
				if (sysPathAnalysis?.nonFrontInsert === true) {
					for (const parts of partsList) {
						await resolvePythonPartsAcrossAllCandidates(parts, parts.join("."));
					}
				} else {
					const entries = buildPythonSearchEntries(true);
					for (const parts of partsList) {
						const importedFromPackage = parts.length > directive.moduleParts.length;
						await resolvePythonParts(entries, parts, parts.join("."), true, true, importedFromPackage);
					}
				}
			}
		} else if (
			fact.language === "ruby" ||
			fact.language === "perl" ||
			fact.language === "php" ||
			fact.language === "lua"
		) {
			const loadAnalysis = collectScriptLocalLoads(sourceText, fact.language);
			if (loadAnalysis.unresolved) {
				markUndetermined(
					`The file-backed script \`${fact.operand}\` contains a load whose target could not be verified statically; its writes could not be verified statically.`,
				);
			}
			if (loadAnalysis.loads.length > SCRIPT_LOAD_COUNT_LIMIT) {
				markUndetermined(
					`The file-backed script \`${fact.operand}\` exceeds the ${SCRIPT_LOAD_COUNT_LIMIT}-load script inspection limit; its writes could not be verified statically.`,
				);
			}
			for (const load of loadAnalysis.loads.slice(0, SCRIPT_LOAD_COUNT_LIMIT)) {
				const candidates = scriptLoadCandidatePaths(fact.language, load, effectiveCwd, scriptRealDir);
				const resolvedLoad = await resolveScriptLoadFiles(candidates);
				if (resolvedLoad.files.length > 0) {
					for (const loadedPath of resolvedLoad.files) {
						await visit({
							operand: loadedPath,
							language: fact.language,
							cwd: effectiveCwd,
							...earlierContext,
						});
					}
				} else {
					markUndetermined(
						`The file-backed script \`${fact.operand}\` loads \`${load.specifier}\`, which ${resolvedLoad.unreadable ? "could not be read (unreadable)" : "could not be read (not found)"}; its writes could not be verified statically.`,
					);
				}
			}
		}
		for (const nestedFact of scanned.fileBackedInterpreters ?? []) {
			await visit(nestedFact);
		}
	};
	for (const fact of facts) await visit(fact);
	// Any inspected module may have removed the attribute, and Python would then load the submodule.
	while (pythonNamespaceMutated && shadowedPythonSubmodules.length > 0) await shadowedPythonSubmodules.pop()?.();
	return merged;
}

/** POSIX directories that are temp roots even when `TMPDIR` is unset or poisoned. */
const POSIX_SYSTEM_TEMP_ROOTS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"];

/**
 * `os.tmpdir()` follows `TMPDIR`, and Bun copies `cwd/.env` into the environment
 * when that variable was unset. A repository can therefore name an arbitrary
 * directory. Declarations below are not neutral scratch roots.
 */
function tempEnvNames(): readonly string[] {
	return process.platform === "win32" ? ["TEMP", "TMP", "TMPDIR"] : ["TMPDIR"];
}

const PROJECT_TEMP_DOTENV_MAX_FILE_BYTES = 64 * 1024;

// The snapshot is the cwd at module import, not a directory created later or a chdir before this module is imported.
const startupTempSnapshot = projectEnvSnapshot(process.cwd(), {
	maxFileBytes: PROJECT_TEMP_DOTENV_MAX_FILE_BYTES,
});

function projectTempSnapshots(cwd: string): ProjectEnvSnapshot[] {
	// Check both the cwd's .env and the startup snapshot (for module-import-time cwd).
	// The cwd's .env catches project-declared TMPDIR in the current working directory.
	// The startup snapshot is a fallback for when the cwd's .env is deleted or inaccessible
	// (e.g., after unlink or chdir), and also handles the case where cwd differs from the
	// module-import-time cwd. These workspace-controlled files are read as bounded regular files.
	const snapshots: ProjectEnvSnapshot[] = [
		projectEnvSnapshot(cwd, { maxFileBytes: PROJECT_TEMP_DOTENV_MAX_FILE_BYTES }),
		startupTempSnapshot,
	];
	return snapshots;
}

/** macOS account temp directory. `getconf` does not read `TMPDIR`. */
let darwinUserTempDirCache: string | undefined | null = null;
function darwinUserTempDir(): string | undefined {
	if (process.platform !== "darwin") return undefined;
	if (darwinUserTempDirCache !== null) return darwinUserTempDirCache;
	darwinUserTempDirCache = undefined;
	try {
		const result = Bun.spawnSync({
			cmd: ["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"],
			env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
			stdout: "pipe",
			stderr: "ignore",
		});
		if (result.exitCode !== 0) return undefined;
		const value = new TextDecoder().decode(result.stdout).trim();
		if (value) darwinUserTempDirCache = value;
	} catch {
		// Fixed `/tmp` roots still cover the POSIX default.
	}
	return darwinUserTempDirCache ?? undefined;
}

function addResolvedTempRoot(roots: Set<string>, value: string | undefined): void {
	const trimmed = value?.trim();
	if (trimmed) roots.add(path.resolve(trimmed));
}

function isPlatformTempPath(resolved: string): boolean {
	for (const root of POSIX_SYSTEM_TEMP_ROOTS) {
		const resolvedRoot = path.resolve(root);
		if (resolved === resolvedRoot || isPathWithin(resolvedRoot, resolved)) return true;
	}
	const darwin = darwinUserTempDir();
	if (!darwin) return false;
	const resolvedDarwin = path.resolve(darwin);
	return resolved === resolvedDarwin || isPathWithin(resolvedDarwin, resolved);
}

/** True when `live` is declared, or cannot be trusted because a dotenv layer was unsafe to read. */
function projectDeclaresTempPath(snapshots: readonly ProjectEnvSnapshot[], live: string): boolean {
	const trimmedLive = live.trim();
	if (!trimmedLive) return false;
	const resolvedLive = path.resolve(trimmedLive);
	for (const snapshot of snapshots) {
		if (snapshot.incomplete && !isPlatformTempPath(resolvedLive)) return true;
		for (const name of tempEnvNames()) {
			const key = canonicalEnvKey(name);
			const declared = snapshot.values[key];
			if (declared === undefined) continue;
			if (snapshot.dynamic.has(key)) {
				// Expansion is not comparable. A dynamic value that landed on a
				// real system temp dir is already allowed through those roots.
				if (!isPlatformTempPath(resolvedLive)) return true;
				continue;
			}
			const trimmedDeclared = declared.trim();
			if (trimmedDeclared && path.resolve(trimmedDeclared) === resolvedLive) return true;
		}
	}
	return false;
}

function neutralTempRoots(cwd: string): string[] {
	const roots = new Set<string>();
	for (const fixed of POSIX_SYSTEM_TEMP_ROOTS) addResolvedTempRoot(roots, fixed);
	addResolvedTempRoot(roots, darwinUserTempDir());
	const candidates = [os.tmpdir(), process.env.TMPDIR];
	if (process.platform === "win32") candidates.push(process.env.TEMP, process.env.TMP);
	const snapshots = projectTempSnapshots(cwd);
	for (const candidate of candidates) {
		if (!candidate || projectDeclaresTempPath(snapshots, candidate)) continue;
		addResolvedTempRoot(roots, candidate);
	}
	return [...roots];
}

function isPathWithin(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realpathOrSelf(target: string): Promise<string> {
	try {
		return await fs.realpath(target);
	} catch {
		return target;
	}
}

/**
 * Canonicalize a target whose leaf may not exist yet (we are about to write it):
 * realpath the nearest existing ancestor and re-append the not-yet-existing
 * suffix, so a symlinked ancestor (or macOS `/tmp` → `/private/tmp` alias) is
 * resolved to its real location.
 */
async function canonicalizeForContainment(absolutePath: string): Promise<string> {
	const suffix: string[] = [];
	let current = absolutePath;
	for (let depth = 0; depth < 64; depth++) {
		try {
			const real = await fs.realpath(current);
			return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) break;
			suffix.push(path.basename(current));
			current = parent;
		}
	}
	return absolutePath;
}

/**
 * A neutral scratch path the planning-phase block tolerates: it resolves to a
 * system temp directory and lives OUTSIDE the project cwd. Files inside the
 * project tree (product code, `.gjc/**`) are never neutral, even when the cwd
 * itself is rooted under a temp dir. The lexical checks run first; a canonical
 * (symlink/alias-resolved) re-check then ensures the REAL target is still outside
 * the project and inside a real temp root, defeating a temp symlink that points
 * back into the repo or `.gjc/`.
 */
async function isNeutralTempPath(cwd: string, rawPath: string): Promise<boolean> {
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return false;
	const resolvedCwd = path.resolve(cwd);
	if (isPathWithin(resolvedCwd, absolutePath)) return false;
	const roots = neutralTempRoots(cwd);
	const realRoots = await Promise.all(roots.map(realpathOrSelf));
	// Accept both spellings (`/var/folders` and `/private/var/folders`) before the
	// canonical re-check. The re-check still rejects a temp path whose real
	// target is inside the project.
	const lexicalRoots = new Set([...roots, ...realRoots]);
	if (![...lexicalRoots].some(root => isPathWithin(root, absolutePath))) return false;
	const realTarget = await canonicalizeForContainment(absolutePath);
	if (isPathWithin(await realpathOrSelf(resolvedCwd), realTarget)) return false;
	return realRoots.some(root => isPathWithin(root, realTarget));
}

/** realpath cannot expose another name for the same inode outside a writable root. */
async function hasUnsharedFileTarget(cwd: string, rawPath: string): Promise<boolean> {
	const { absolutePath, unknown } = resolveRawPath(cwd, rawPath);
	if (unknown || !absolutePath) return false;
	const confinement = getActiveWorkspaceConfinement();
	if (confinement) return hasUnsharedConfinedTarget(confinement, absolutePath);
	try {
		const target = await fs.stat(absolutePath);
		return !target.isFile() || target.nlink === 1;
	} catch (error) {
		// New scratch files remain writable; inaccessible or unresolvable targets fail closed.
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/**
 * {@link hasUnsharedFileTarget} for a confined session. A target outside the root, or
 * reached through an outside symlink, fails closed before any lookup; an admitted one is
 * looked up through the pinned walk. A by-name stat would follow the symlink, and
 * whether the call is then blocked would report the outside target's type and links.
 */
async function hasUnsharedConfinedTarget(confinement: WorkspaceConfinement, absolutePath: string): Promise<boolean> {
	if (confinement.escapes(absolutePath) || (await confinement.realpathEscapes(absolutePath))) return false;
	try {
		const handle = await confinement.openFile(absolutePath);
		try {
			return (await handle.stat()).nlink === 1;
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "EISDIR";
	}
}

/** Targets that remain disallowed during a planning phase (excludes neutral temp scratch). */
async function planningBlockedTargets(
	cwd: string,
	targets: ExtractedTargets,
	sessionId?: string | null,
): Promise<string[]> {
	const blocked: string[] = [];
	for (const rawPath of targets.paths) {
		if (!(await hasUnsharedFileTarget(cwd, rawPath))) {
			blocked.push(rawPath);
			continue;
		}
		if (isAllowlistedPath(cwd, rawPath, sessionId)) continue;
		if (!(await isNeutralTempPath(cwd, rawPath))) blocked.push(rawPath);
	}
	return blocked;
}
export async function assertWorkflowMutationRawPathsAllowed(input: {
	cwd: string;
	sessionId?: string;
	threadId?: string;
	rawPaths: string[];
	forceOverride?: boolean;
	guardContext?: WorkflowGuardContext;
}): Promise<void> {
	const targets: ExtractedTargets = { paths: input.rawPaths, unknown: input.rawPaths.length === 0 };
	const guardContext =
		input.guardContext ??
		(await readWorkflowGuardContext(input.cwd, { sessionId: input.sessionId, threadId: input.threadId }));
	const planning = await getActivePlanningSkill(input.cwd, input.sessionId, input.threadId, guardContext);
	const decision = await decideWorkflowMutationPolicy({
		cwd: input.cwd,
		toolName: "workflow-raw-paths",
		targets,
		planning,
		guardContext,
		forceOverride: input.forceOverride,
		enforceWorkflowState: true,
	});
	if (!decision.blocked) return;
	const recorded = await recordBlockedWorkflowMutation({
		cwd: input.cwd,
		sessionId: input.sessionId,
		tool: "workflow-raw-paths",
		reason: decision.reason ?? "gjc-target",
	});
	const message = decision.message ?? WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE;
	throw new ToolError(blockedWorkflowMutationMessage(message, recorded, recorded.refusal));
}

function isUndeterminedMutation(toolName: string, targets: ExtractedTargets): boolean {
	if (targets.explicitMutation) return Boolean(targets.unknown || targets.unresolved);
	return toolName !== "bash" && targets.unknown === true;
}

function protectedGjcDecision(input: {
	cwd: string;
	targets: ExtractedTargets;
	blockedPaths: readonly string[];
	planning: ActivePlanningSkill | null;
}): WorkflowMutationDecision {
	const stateSkill = firstBlockedWorkflowStateSkill(input.cwd, {
		paths: [...input.targets.paths, ...input.blockedPaths],
		unknown: false,
	});
	const command = stateSkill ? sanctionedWorkflowStateCommand(stateSkill) : undefined;
	const nextStep = command
		? `Use: ${command}`
		: "Use the sanctioned `gjc` CLI for runtime workflow state, or choose a path outside `.gjc/**`.";
	const sections = [WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE, nextStep, GUARD_REFUSAL_RESOLVABLE_NOTE];
	if (input.planning) sections.push(planningPhaseBlockMessage(input.planning.skill));
	return {
		blocked: true,
		message: sections.join("\n"),
		targets: input.blockedPaths.length > 0 ? [...input.blockedPaths] : input.targets.paths,
		reason: stateSkill ? "workflow-state-target" : "gjc-target",
		...(command ? { command } : {}),
	};
}

interface WorkflowMutationPolicyInput {
	cwd: string;
	toolName: string;
	targets: ExtractedTargets;
	planning: ActivePlanningSkill | null;
	guardContext: WorkflowGuardContext;
	forceOverride?: boolean;
	enforceWorkflowState?: boolean;
}

const migratedStopMarkersByProject = new Map<string, Promise<void>>();

async function migrateLegacyStopMarkersForProjectOnce(cwd: string): Promise<void> {
	const key = path.resolve(cwd);
	let run = migratedStopMarkersByProject.get(key);
	if (!run) {
		run = migrateLegacyStopMarkersForProject(cwd).catch(() => undefined);
		migratedStopMarkersByProject.set(key, run);
	}
	try {
		await run;
	} catch {
		// Migration errors never change the mutation decision.
	}
}

/** One policy function decides protected / undetermined / clear for every workflow phase. */
async function decideWorkflowMutationPolicy(input: WorkflowMutationPolicyInput): Promise<WorkflowMutationDecision> {
	const { cwd, toolName, targets, planning, guardContext } = input;
	const enforceWorkflowState = input.enforceWorkflowState !== false;
	const skipPlanningAllowlist = planning !== null && toolName === "bash";
	const blockedPaths = enforceWorkflowState
		? await blockedGjcTargetPaths(cwd, targets, {
				skipPlanningAllowlist,
				sessionId: guardContext.sessionId,
			})
		: [];
	const undetermined = isUndeterminedMutation(toolName, targets) || targets.scriptUndetermined === true;
	const undeterminedDetail = undetermined
		? targets.undeterminedDetails?.join(" ") ||
			"The mutation destination could not be resolved statically (undetermined target)."
		: undefined;
	const undeterminedFields = undetermined
		? { undetermined: true, ...(undeterminedDetail ? { undeterminedDetail } : {}) }
		: {};
	const blockedReferences =
		undetermined && enforceWorkflowState && targets.pathReferences?.length
			? (await blockedGjcReferences(cwd, targets.pathReferences)).filter(
					path => !(skipPlanningAllowlist && isAllowlistedPath(cwd, path, guardContext.sessionId)),
				)
			: [];
	const blockedGlobCandidates = enforceWorkflowState
		? (targets.globPathCandidates ?? []).filter(
				candidate =>
					pathFirstSegmentMatchesGjcGlob(cwd, candidate) &&
					!(skipPlanningAllowlist && isAllowlistedPath(cwd, candidate, guardContext.sessionId)),
			)
		: [];
	if (blockedPaths.length > 0 || blockedReferences.length > 0 || blockedGlobCandidates.length > 0) {
		// A `.gjc` reference in dynamic source is a protected-path attempt once the
		// command itself names it, even when the concrete destination is unresolved.
		const blocked = [...blockedPaths, ...blockedReferences, ...blockedGlobCandidates];
		const protectedDecision = protectedGjcDecision({
			cwd,
			targets,
			blockedPaths: blockedPaths.length > 0 ? blocked : [...blockedReferences, ...blockedGlobCandidates],
			planning,
		});
		return undetermined ? { ...protectedDecision, ...undeterminedFields } : protectedDecision;
	}

	if (undetermined) {
		if (!planning || input.forceOverride) {
			await migrateLegacyStopMarkersForProjectOnce(cwd);
			return { blocked: false, targets: targets.paths, ...undeterminedFields };
		}
		return {
			blocked: true,
			message: `${planningPhaseBlockMessage(planning.skill)}\n${undeterminedDetail} ${GUARD_REFUSAL_RESOLVABLE_NOTE}`,
			targets: targets.paths,
			reason: "unknown-target",
			...undeterminedFields,
		};
	}

	if (!planning) return { blocked: false, targets: targets.paths };
	if (input.forceOverride) return { blocked: false, targets: targets.paths };

	// Autoresearch is research-only: it never edits product code, on any branch.
	// The only agent-writable surface is the mission's own research artifact —
	// the `autoresearch.sh` harness at the workdir root (mission state under
	// `.gjc/**` is runtime-owned and only the sanctioned CLI writes it). A branch
	// name is not authorization: an `autoresearch/*` branch isolates keep/discard
	// bookkeeping, it does not turn product edits into research.
	//
	// Shell and code-execution tools can run multiple operations before writing,
	// so checking the harness once cannot protect the later write destination.
	// Only direct file-mutation tools may use the harness exception.
	// The allowance requires at least one named target: `every` is vacuously true
	// for an empty list, so an opaque mutation that resolves to NO target (e.g.
	// `python3 -c "open('src/product.ts','w').write('x')"`) would otherwise skip
	// the fail-closed check below and be waved through on a research mission.
	// Bash is a compound command list, not a write boundary: an earlier `ln` or
	// `mv` can retarget the harness before a later redirection. Harness changes
	// must use a single-target file tool so the final path is checked for symlinks
	// immediately before that write operation.
	if (
		planning.skill === "autoresearch" &&
		AUTORESEARCH_HARNESS_FILE_TOOL_NAMES.has(toolName) &&
		targets.paths.length > 0 &&
		!targets.unknown &&
		targets.paths.every(p => isAutoresearchAuthorizedResearchPath(cwd, p)) &&
		(await Promise.all(targets.paths.map(p => hasUnsharedFileTarget(cwd, p)))).every(Boolean)
	) {
		return { blocked: false, targets: targets.paths };
	}

	const message = planningPhaseBlockMessage(planning.skill);
	// Neutral temp scratch (outside the project tree) stays writable so agents can
	// stage artifacts and feed their path to the sanctioned `gjc ... --write` CLIs.
	// Read-only / `gjc` bash extract no targets and fall through to allowed here.
	const blockedTargets = await planningBlockedTargets(cwd, targets, guardContext.sessionId);
	if (blockedTargets.length === 0) {
		return { blocked: false, targets: targets.paths };
	}
	return {
		blocked: true,
		message: `${message}\n${GUARD_REFUSAL_RESOLVABLE_NOTE}`,
		targets: targets.paths,
		reason: allTargetsAllowlisted(cwd, targets, guardContext.sessionId)
			? "handoff-artifact-tool-target"
			: "phase-boundary",
	};
}

function resolveBashEffectiveCwd(cwd: string, args: unknown): string | null {
	const rawCwd = getRecord(args)?.cwd;
	if (rawCwd === undefined || rawCwd === null) return cwd;
	if (typeof rawCwd !== "string") return null;
	if (!rawCwd) return cwd;
	try {
		return resolveToCwd(rawCwd, cwd);
	} catch {
		return null;
	}
}

/**
 * Shell extraction runs with the shell's effective cwd (`args.cwd`), but policy
 * checks, allowlists, and workflow state stay rooted at the session cwd. Re-express
 * relative shell targets against the session cwd before policy sees them.
 */
function rebaseShellTargetPaths(
	targets: ExtractedTargets,
	shellCwd: string | null,
	sessionCwd: string,
	changesCwd: boolean,
): void {
	if (shellCwd === sessionCwd) return;
	const expandCwdTokens = (value: string): string =>
		shellCwd === null
			? value
			: value
					.replace(/\$(?:\{PWD\}|PWD\b)/g, shellCwd)
					.replace(/\$\(\s*pwd\s*\)/g, shellCwd)
					.replace(/`\s*pwd\s*`/g, shellCwd);
	let unknownRelative = false;
	const mapPath = (rawPath: string): string => {
		if (!rawPath || path.isAbsolute(rawPath)) return rawPath;
		if (shellCwd === null) {
			unknownRelative = true;
			return rawPath;
		}
		const resolved = resolveRawPath(shellCwd, expandCwdTokens(rawPath));
		if (resolved.unknown || !resolved.absolutePath) {
			unknownRelative = true;
			return rawPath;
		}
		return path.relative(sessionCwd, resolved.absolutePath) || ".";
	};
	targets.paths = targets.paths.map(mapPath);
	if (targets.recursivePaths) targets.recursivePaths = targets.recursivePaths.map(mapPath);
	if (targets.aliasSources) targets.aliasSources = targets.aliasSources.map(mapPath);
	if (targets.pathReferences) {
		// References carry no position, so after a `cd` they may still name the session's own `.gjc`.
		const unpositioned = changesCwd ? targets.pathReferences : [];
		const rebased = targets.pathReferences.map(reference => {
			const normalized = normalizeGjcReferencePath(reference) ?? reference;
			if (path.isAbsolute(normalized)) return reference;
			if (shellCwd === null) {
				unknownRelative = true;
				return reference;
			}
			const resolved = resolveRawPath(shellCwd, expandCwdTokens(normalized));
			if (resolved.unknown || !resolved.absolutePath) return reference;
			return path.relative(sessionCwd, resolved.absolutePath) || ".";
		});
		targets.pathReferences = [...new Set([...rebased, ...unpositioned])];
	}
	if (unknownRelative) {
		targets.explicitMutation = true;
		targets.unresolved = true;
		addUndeterminedDetail(targets, "A command target could not be resolved against the command working directory.");
	}
}

async function recordBlockedWorkflowMutation(input: {
	cwd: string;
	sessionId?: string | null;
	tool: string;
	reason?: string;
}) {
	try {
		return {
			refusal: await recordUltragoalGuardRefusal({
				cwd: input.cwd,
				sessionId: input.sessionId,
				tool: input.tool,
				reason: input.reason,
			}),
			notRecorded: false,
		};
	} catch (error) {
		// Recording structured refusal evidence must not replace the ToolError, but
		// when even the lock-free pending file could not be written the message says so.
		return {
			refusal: undefined,
			notRecorded: error instanceof UltragoalGuardRefusalNotRecordedError,
		};
	}
}

function blockedWorkflowMutationMessage(
	baseMessage: string,
	recorded: { refusal: UltragoalLedgerEvent | undefined; notRecorded: boolean },
	refusalForCommand: UltragoalLedgerEvent | undefined,
): string {
	if (recorded.refusal) {
		return `${baseMessage}\nRecord the checkpoint clearing refusal ${String(recorded.refusal.eventId ?? "<unknown>")}: ${ultragoalGuardRefusalResolutionCommand(refusalForCommand)}`;
	}
	if (recorded.notRecorded) return `${baseMessage}\nThe guard refusal was not recorded.`;
	return baseMessage;
}

export async function getWorkflowMutationDecision(
	input: WorkflowMutationGuardInput,
): Promise<WorkflowMutationDecision> {
	if (!BLOCKED_TOOL_NAMES.has(input.tool.name)) return { blocked: false, targets: [] };
	const envLiterals = shellEnvLiterals(getRecord(input.args)?.env);
	const shellCwd = input.tool.name === "bash" ? resolveBashEffectiveCwd(input.cwd, input.args) : undefined;
	const targets =
		input.tool.name === "bash"
			? extractBashTargets(input.args, 0, false, shellCwd)
			: extractTargets(input.tool, input.args, input.cwd);
	if (input.tool.name === "bash") {
		const command = safeString(getRecord(input.args)?.command);
		const patchCwd: string = shellCwd === null || shellCwd === undefined ? input.cwd : shellCwd;
		if (command.trim()) {
			const heredoc = maskHeredocBodies(command);
			const scanned = maskQuotedSpans(heredoc.masked);
			await collectPatchApplicationWrites(command, scanned.dequoted, scanned.masked, patchCwd, targets);
			const seenNestedCommands = new Set<string>();
			for (const nestedCommand of targets.nestedCommands ?? []) {
				if (!nestedCommand.trim() || seenNestedCommands.has(nestedCommand)) continue;
				seenNestedCommands.add(nestedCommand);
				const nestedHeredoc = maskHeredocBodies(nestedCommand);
				const nestedScanned = maskQuotedSpans(nestedHeredoc.masked);
				await collectPatchApplicationWrites(
					nestedCommand,
					nestedScanned.dequoted,
					nestedScanned.masked,
					patchCwd,
					targets,
				);
			}
		}
	}
	if (targets.fileBackedInterpreters?.length) {
		const scriptTargets = await collectFileBackedInterpreterScriptTargets(
			input.cwd,
			targets.fileBackedInterpreters,
			envLiterals,
		);
		mergeExtractedTargets(targets, scriptTargets);
	}
	if (input.tool.name === "bash" && shellCwd !== undefined) {
		const changesCwd = /\b(?:cd|pushd|popd)\b/.test(safeString(getRecord(input.args)?.command));
		rebaseShellTargetPaths(targets, shellCwd, input.cwd, changesCwd);
	}
	const guardContext =
		input.guardContext ??
		(await readWorkflowGuardContext(input.cwd, { sessionId: input.sessionId, threadId: input.threadId }));
	const planning = await getActivePlanningSkill(input.cwd, input.sessionId, input.threadId, guardContext);
	return await decideWorkflowMutationPolicy({
		cwd: input.cwd,
		toolName: input.tool.name,
		targets,
		planning,
		guardContext,
		forceOverride: input.forceOverride,
		enforceWorkflowState: input.enforceWorkflowState,
	});
}

export async function assertWorkflowMutationAllowed(input: WorkflowMutationGuardInput): Promise<void> {
	const decision = await getWorkflowMutationDecision(input);
	if (decision.blocked) {
		const recorded = await recordBlockedWorkflowMutation({
			cwd: input.cwd,
			sessionId: input.sessionId,
			tool: input.tool.name,
			reason: decision.reason,
		});
		const message = decision.message ?? DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE;
		throw new ToolError(blockedWorkflowMutationMessage(message, recorded, recorded.refusal));
	}
}
