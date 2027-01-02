import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@gajae-code/agent-core";
import { logger } from "@gajae-code/utils";
import { canonicalEnvKey, type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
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
/**
 * Executable wrappers that run their operand as a command (`command rm x`,
 * `env rm x`, `exec rm x`). Bash resolves through them, so the mutator that
 * follows is a real write. Left unmodeled they produced no target and no
 * unknown flag, letting a mutation cross the planning boundary. `env` may
 * carry `NAME=value` assignments before the wrapped command.
 */
const BASH_COMMAND_WRAPPER_SOURCE =
	"(?:(?:command|builtin|exec|nohup|nice|ionice|stdbuf|setsid|time|env)\\s+(?:-[^\\s]+\\s+(?:\\d+\\s+)?|\\w+=[^\\s]*\\s+)*)*";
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
	"appendFile(?:Sync)?\\s*\\(",
	"file_put_contents\\s*\\(",
	"fwrite\\s*\\(",
	"fputs\\s*\\(",
	"unlink\\s*\\(",
	"rename\\s*\\(",
	"mkdir\\s*\\(",
	"rmdir\\s*\\(",
	"copy\\s*\\(",
	"symlink\\s*\\(",
	"link\\s*\\(",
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
const PYTHON_NO_ARG_SHORT_FLAGS = "BbdEhiIOqsSuvVxP";
const PYTHON_CLUSTER_CODE_OPTION_RE = new RegExp(`^(-[${PYTHON_NO_ARG_SHORT_FLAGS}]*c)([\\s\\S]*)$`);
/** JavaScript evaluation exposes unscanned code. */
const JAVASCRIPT_DYNAMIC_EXECUTION_IDENTIFIER_RE = /^(?:eval|Function)(?![\w$])/;
const BASH_HEREDOC_OPAQUE_OTHER_INTERPRETER_WRITE_RE = new RegExp(
	`(?:^|[;&|\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?(?:node|ruby|perl)\\b[^;&|\\n]*(?:<<[-]?\\s*['"]?\\w+['"]?)[\\s\\S]*${BASH_INTERPRETER_WRITE_API}`,
	"i",
);
const BASH_DD_OUTPUT_RE = new RegExp(
	`(?:^|[;&|\\n])\\s*(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|]*\\/)?dd\\b([^;&|\\n]*)`,
	"gi",
);
/** Literal `sh|bash|zsh -c '<script>'` payloads whose nested script must also be scanned. */
const BASH_NESTED_SHELL_RE =
	/(?:^|[;&|\n])\s*(?:\w+=[^\s]+\s+)*(?:sudo\s+)?(?:[^\s;&|]*\/)?(?:ba|z|da)?sh\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*c\s+(?:(')([^']*)'|(")([^"]*)")/g;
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
	fileBackedInterpreters?: string[];
}

export interface WorkflowMutationDecision {
	blocked: boolean;
	message?: string;
	targets: string[];
	reason?: string;
	command?: string;
}

export interface WorkflowGuardContext {
	sessionId: string | null;
	activeState: Awaited<ReturnType<typeof readVisibleSkillActiveState>>;
	modeStates: ReadonlyMap<string, ModeState | null>;
}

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

function addFileBackedInterpreter(targets: ExtractedTargets, operand: string): void {
	if (!targets.fileBackedInterpreters) targets.fileBackedInterpreters = [];
	if (!targets.fileBackedInterpreters.includes(operand)) targets.fileBackedInterpreters.push(operand);
}

function mergeExtractedTargets(targets: ExtractedTargets, nested: ExtractedTargets): void {
	for (const nestedPath of nested.paths) addPath(targets, nestedPath);
	if (nested.unknown) targets.unknown = true;
	if (nested.explicitMutation) targets.explicitMutation = true;
	if (nested.unresolved) targets.unresolved = true;
	for (const recursivePath of nested.recursivePaths ?? []) addRecursivePath(targets, recursivePath);
	for (const aliasSource of nested.aliasSources ?? []) addAliasSource(targets, aliasSource);
	for (const nestedCommand of nested.nestedCommands ?? []) addNestedCommand(targets, nestedCommand);
	for (const operand of nested.fileBackedInterpreters ?? []) addFileBackedInterpreter(targets, operand);
}

function extractFindMutationTargets(
	matchArgs: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	pythonStartupRisk: PythonStartupRisk,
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
			const nested = extractBashTargets({ command: execLine }, depth + 1, perlStartupConfigured, pythonStartupRisk);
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
			const nested = extractBashTargets({ command: execLine }, depth + 1, perlStartupConfigured, pythonStartupRisk);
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

function collectArchiveExtractionWrites(command: string, targets: ExtractedTargets): void {
	for (const match of command.matchAll(BASH_ARCHIVE_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		extractArchiveExtractionTargets((match[1] ?? "").toLowerCase(), match[2] ?? "", targets);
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

function collectDownloaderWrites(command: string, targets: ExtractedTargets): void {
	for (const match of command.matchAll(BASH_DOWNLOADER_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		extractDownloaderTargets((match[1] ?? "").toLowerCase(), match[2] ?? "", targets);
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

interface HeredocInterpreterBody {
	segment: string;
	body: string;
	unterminated: boolean;
}

interface HeredocMaskResult {
	masked: string;
	/** An unquoted-delimiter heredoc body carried `$(…)`/backtick expansion — live code the scanner cannot model. */
	opaqueExpansion: boolean;
	/** The heredoc feeds a stdin applier (patch/ed/ex/sqlite3) whose body mutates files no scan can attribute. */
	mutatingConsumer: boolean;
	/** Non-data heredoc bodies with the opener command segment, for interpreter analysis. */
	interpreterHeredocs: HeredocInterpreterBody[];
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

const BASH_PIPE_INTERPRETER_BINARY_RE =
	/^(?:python(?:\d+(?:\.\d+)*)?|pypy(?:\d+(?:\.\d+)*)?|node(?:js)?|bun|deno|ruby|jruby|perl|php(?:\d+(?:\.\d+)*)?|lua(?:\d+(?:\.\d+)*)?|bash|ash|sh|zsh|dash|ksh|fish)$/;
const BASH_WRAPPER_VALUE_OPTIONS = new Set([
	"-u",
	"--user",
	"-g",
	"--group",
	"-C",
	"--chdir",
	"-a",
	"--argv0",
	"-n",
	"--unset",
	"-p",
	"--prompt",
	"-S",
	"--split-string",
]);

/** First real executable and arguments of one pipeline stage, skipping wrappers/redirections. */
function bashPipelineStageCommand(stage: string): { binary: string; args: string[] } | undefined {
	const rawWords = shellWords(stage).map(cleanShellWord);
	let index = 0;
	let wrapper: string | undefined;
	let skipWrapperValue = false;
	while (index < rawWords.length) {
		const word = rawWords[index] ?? "";
		if (!word) {
			index += 1;
			continue;
		}
		if (SHELL_REDIRECTION_TOKEN_RE.test(word)) {
			index += /^\d*[<>]+$/.test(word) ? 2 : 1;
			continue;
		}
		if (skipWrapperValue) {
			skipWrapperValue = false;
			index += 1;
			continue;
		}
		if (wrapper && (word === "--" || word.startsWith("-"))) {
			if (BASH_WRAPPER_VALUE_OPTIONS.has(word)) skipWrapperValue = true;
			index += 1;
			continue;
		}
		if (/^\w+=/.test(word)) {
			index += 1;
			continue;
		}
		wrapper = undefined;
		const base = (word.split("/").pop() ?? "").toLowerCase();
		if (SHELL_RESERVED_PREFIX_WORDS.has(base)) {
			index += 1;
			continue;
		}
		if (SHELL_COMMAND_WRAPPER_WORDS.has(base) || ["env", "busybox", "ionice", "stdbuf", "setsid"].includes(base)) {
			wrapper = base;
			index += 1;
			continue;
		}
		if (!BASH_PIPE_INTERPRETER_BINARY_RE.test(base)) return undefined;
		const args: string[] = [];
		for (let argIndex = index + 1; argIndex < rawWords.length; argIndex++) {
			const arg = rawWords[argIndex] ?? "";
			if (!arg) continue;
			if (SHELL_REDIRECTION_TOKEN_RE.test(arg)) {
				if (/^\d*[<>]+$/.test(arg)) argIndex += 1;
				continue;
			}
			args.push(arg);
		}
		return { binary: base, args };
	}
	return undefined;
}

/** True when a short shell option cluster enables `-n` (noexec) before an `-o`/`-O` option name. */
function shellOptionClusterEnablesNoExec(word: string): boolean {
	if (!word.startsWith("-") || word.startsWith("--")) return false;
	for (let index = 1; index < word.length; index++) {
		const character = word[index] ?? "";
		if (character === "o" || character === "O") return false;
		if (character === "n") return true;
	}
	return false;
}

/** True when the interpreter reads and executes its program from stdin rather than `-c`/`-e` or a script file. */
function bashInterpreterReadsProgramFromStdin(binary: string, args: string[]): boolean {
	const shell = /^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary);
	const python = /^(?:python|pypy)/.test(binary);
	const node = /^node(?:js)?$/.test(binary);
	const nodeLike = /^(?:node(?:js)?|bun)$/.test(binary);
	const inlineCodeCluster =
		shell || python
			? /^-[^-]*c/
			: /^(?:ruby|jruby|perl|lua)/.test(binary)
				? /^-[^-]*e/
				: nodeLike
					? /^-[^-]*[ep]/
					: /^php/.test(binary)
						? /^-[^-]*r/
						: undefined;
	let endOfOptions = false;
	let inline = false;
	let syntaxCheckOnly = false;
	let source: "none" | "stdin" | "file" = "none";
	let skipNext = false;
	let pendingShellOption: string | undefined;
	for (const rawArg of args) {
		if (skipNext) {
			skipNext = false;
			if (shell && pendingShellOption === "-o" && rawArg.replace(/['"]/g, "").trim() === "noexec") {
				syntaxCheckOnly = true;
			}
			pendingShellOption = undefined;
			continue;
		}
		const word = rawArg.replace(/['"]/g, "").trim();
		if (!word) continue;
		if (!endOfOptions && word === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && word.startsWith("-") && word !== "-") {
			if (inlineCodeCluster?.test(word) || /^(?:--eval|--print)(?:=|$)/.test(word)) inline = true;
			if (python && /^-[^-]*m/.test(word)) source = "file";
			if (shell && /^-[^-]*s/.test(word)) source = "stdin";
			if (shell && shellOptionClusterEnablesNoExec(word)) syntaxCheckOnly = true;
			// Node's `--check`/`-c` parses stdin without executing it, unless a later
			// `--no-check` re-enables execution. Bun has no equivalent syntax-check flag.
			if (node && (word === "--check" || word === "-c")) syntaxCheckOnly = true;
			if (node && (word === "--no-check" || word.startsWith("--no-check="))) syntaxCheckOnly = false;
			if (python && (word === "-X" || word === "-W")) skipNext = true;
			if (shell && (word === "-o" || word === "+o")) {
				skipNext = true;
				pendingShellOption = word;
			}
			if (nodeLike && ["-r", "--require", "--import", "--loader"].includes(word)) skipNext = true;
			continue;
		}
		if (binary === "deno" && (word === "eval" || word === "repl")) {
			inline = true;
			continue;
		}
		if (binary === "deno" && word === "run") continue;
		if (word === "-") {
			if (source === "none") source = "stdin";
			continue;
		}
		if (source === "none") source = "file";
	}
	// A syntax-check-only interpreter (`bash -n`, `sh -n`, `bash -o noexec`,
	// `node --check`, `node -c`) parses the piped program without executing it, so
	// its stdin is inert data.
	return !inline && source !== "file" && !syntaxCheckOnly;
}

/**
 * A pipeline stage that emits generated program text into a downstream interpreter
 * (`python ... | bash/sh/zsh/...`) cannot be verified statically: the consumer parses
 * the piped bytes as code. Fail closed instead of trusting the producer's stdout.
 */
function bashPipelineInterpreterOutputExecutes(dequotedCommand: string): boolean {
	const stages: string[] = [];
	let stage = "";
	let detected = false;
	let pipeContinuation = false;
	const finalizeStage = (): void => {
		if (stage.trim()) stages.push(stage);
		stage = "";
	};
	const finalizePipeline = (): void => {
		finalizeStage();
		pipeContinuation = false;
		if (stages.length > 1) {
			let producer = false;
			for (const candidate of stages) {
				const command = bashPipelineStageCommand(candidate);
				if (!command) continue;
				if (producer && bashInterpreterReadsProgramFromStdin(command.binary, command.args)) {
					detected = true;
					break;
				}
				producer = true;
			}
		}
		stages.length = 0;
	};
	let quote: "'" | '"' | "" = "";
	for (let index = 0; index < dequotedCommand.length; index++) {
		const character = dequotedCommand[index] ?? "";
		if (quote) {
			stage += character;
			if (quote === '"' && character === "\\") {
				const escaped = dequotedCommand[index + 1];
				if (escaped !== undefined) {
					stage += escaped;
					index += 1;
				}
				continue;
			}
			if (character === quote) quote = "";
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			stage += character;
			continue;
		}
		if (character === "\\") {
			const escaped = dequotedCommand[index + 1];
			if (escaped !== undefined) {
				stage += character + escaped;
				index += 1;
			}
			continue;
		}
		if (character === "|") {
			const next = dequotedCommand[index + 1];
			if (next === "|") {
				index += 1;
				finalizePipeline();
				continue;
			}
			if (next === "&") index += 1;
			finalizeStage();
			pipeContinuation = true;
			continue;
		}
		if (character === "&") {
			const previous = dequotedCommand[index - 1] ?? "";
			const next = dequotedCommand[index + 1];
			if (previous === ">" || previous === "<" || next === ">") {
				stage += character;
				pipeContinuation = false;
				continue;
			}
			if (next === "&") index += 1;
			finalizePipeline();
			continue;
		}
		if (character === ";" || character === "(" || character === ")" || character === "`") {
			finalizePipeline();
			continue;
		}
		if (character === "\n") {
			if (pipeContinuation) {
				stage += " ";
				continue;
			}
			finalizePipeline();
			continue;
		}
		stage += character;
		if (!/\s/.test(character)) pipeContinuation = false;
	}
	finalizePipeline();
	return detected;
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
/** Command-list segment start offset for the heredoc at `at` in a syntax line. */
function heredocCommandStart(syntaxLine: string, at: number): number {
	let start = 0;
	for (let index = at - 1; index >= 0; index--) {
		const character = syntaxLine[index] ?? "";
		if (";|&(`".includes(character) || character === "\n") {
			start = index + 1;
			break;
		}
	}
	return start;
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
	const start = heredocCommandStart(syntaxLine, at);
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
		return { masked: command, opaqueExpansion: false, mutatingConsumer: false, interpreterHeredocs: [] };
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
	const interpreterHeredocs: HeredocInterpreterBody[] = [];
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
			const originalKind = heredocConsumerKind(syntax, at);
			let kind = originalKind;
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
				if (originalKind === "other") {
					interpreterHeredocs.push({
						segment: line.slice(heredocCommandStart(syntax, at), at),
						body: lines.slice(index + 1).join("\n"),
						unterminated: true,
					});
				}
				return {
					result: { masked: command, opaqueExpansion, mutatingConsumer, interpreterHeredocs },
					dequotedView: dequotedLines.join("\n"),
					ansiCEscape: sawAnsiCEscape,
				};
			}
			if (originalKind === "other") {
				interpreterHeredocs.push({
					segment: line.slice(heredocCommandStart(syntax, at), at),
					body: lines.slice(index + 1, end).join("\n"),
					unterminated: false,
				});
			}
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
		result: { masked: out.join("\n"), opaqueExpansion, mutatingConsumer, interpreterHeredocs },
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
	code = collapsePythonReferenceParens(code.replace(/\\\r?\n/g, " "));
	const callableCode = collapsePythonReferenceParens(`${code}\n${interpolatedCode}`.replace(/\\\r?\n/g, " "));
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
	// A parenthesized receiver (including a call result such as
	// `unittest.TestSuite()`) is only a process launch when the receiver
	// expression references a tracked process module or import alias. Unrelated
	// call-result methods like `.run(...)` stay ordinary Python.
	const processModuleReference = new RegExp(
		`(?<![\\w$])(?:${[...subprocessModules, ...osModules, ...asyncioModules, ...conservativeModules]
			.map(alias => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join("|")})(?![\\w$])`,
	);
	const parenthesizedLaunchPattern = new RegExp(
		`\\)\\s*\\.\\s*(?:system|${subprocessMethods}|${osLaunchMethods}|${asyncioLaunchMethods})\\s*\\(`,
		"g",
	);
	for (const match of callableCode.matchAll(parenthesizedLaunchPattern)) {
		const closeAt = match.index ?? -1;
		if (closeAt < 0) continue;
		if (processModuleReference.test(pythonReceiverExpression(callableCode, closeAt))) unclassifiable = true;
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
	pythonStartupRisk: PythonStartupRisk,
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
		const nested = extractBashTargets({ command: payload }, depth + 1, perlStartupConfigured, pythonStartupRisk);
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
	pythonStartupRisk: PythonStartupRisk,
): void {
	for (const match of command.matchAll(BASH_FIND_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
		extractFindMutationTargets(match[1] ?? "", targets, depth, perlStartupConfigured, pythonStartupRisk);
	}
}

function collectInterpreterOneLinerWrites(
	command: string,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	pythonStartupRisk: PythonStartupRisk,
): void {
	const api = new RegExp(BASH_INTERPRETER_WRITE_API, "i");
	const names = new RegExp(
		`(?:^|[;&|\\n])\\s*(?:(?:if|then|else|elif|do|in|while|until)\\s+)*(?:!\\s+)?(?:\\w+=[^\\s]+\\s+)*(?:sudo\\s+)?${BASH_COMMAND_WRAPPER_SOURCE}(?:[^\\s;&|()]*\\/)?(?:busybox\\s+)?(python(?:\\d+(?:\\.\\d+)*)?|pypy(?:\\d+(?:\\.\\d+)*)?|node(?:js)?|bun|deno|ruby|jruby|perl|php(?:\\d+(?:\\.\\d+)*)?|lua(?:\\d+(?:\\.\\d+)*)?|bash|ash|sh|zsh|dash|ksh|fish)\\b`,
		"gi",
	);
	for (const match of command.matchAll(names)) {
		const start = (match.index ?? 0) + match[0].length;
		const tail = command.slice(start, interpreterStatementEnd(command, start));
		const words = shellWords(tail);
		const parts = words.map(cleanShellWord);
		const binary = (match[1] ?? "").toLowerCase();
		if (binary === "perl") {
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
		const options = interpreterCodeOptions(binary);
		// An option-shaped word this scanner does not model may consume the next word as its
		// value, including a literal `--` (Bun `--conditions --`), so a later `--` is not
		// proof that option parsing ended.
		let sawUnmodeledOption = false;
		let sawCodeOption = false;
		let codeOptionIndex = -1;
		const positionals: string[] = [];
		for (let index = 0; index < parts.length; index++) {
			const part = parts[index] ?? "";
			// The shell concatenates quoted spans, so `--im'port'=x` reaches Node as a preload
			// flag, `-"-"` as the terminator, and `''--title` as that option: compare the
			// dequoted word everywhere the shell's concatenation matters.
			const flagWord = part.replace(/['"]/g, "");
			// Module/debugger switches, including bundled -wM, run unscanned code.
			if (binary === "perl" && /^-[^eEImMd]*[mMd]/.test(part)) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
			// Node/Bun preload flags load a module the scanner never sees, so fail closed
			// for every detached, attached, and equals-form spelling.
			if (/^(?:node|bun)$/.test(binary)) {
				// `--` ends Node/Bun option parsing and the remaining words are the program's
				// own argv, unless an option this scanner cannot model came first.
				if (flagWord === "--" && !sawUnmodeledOption) break;
				if (NODE_PRELOAD_FLAG_RE.test(flagWord)) {
					targets.explicitMutation = true;
					targets.unknown = true;
					return;
				}
			}
			let rawScript: string | undefined;
			const pythonClusterCode = /^(?:python|pypy)/.test(binary) ? PYTHON_CLUSTER_CODE_OPTION_RE.exec(part) : null;
			const option = options.find(
				candidate =>
					part === candidate || (candidate.length === 2 && part.startsWith(candidate) && part.length > 2),
			);
			if (pythonClusterCode) {
				sawCodeOption = true;
				codeOptionIndex = index;
				const rawWord = words[index] ?? "";
				if ((pythonClusterCode[2] ?? "").length > 0) {
					rawScript = rawWord.startsWith("-") ? rawWord.slice(pythonClusterCode[1]!.length) : pythonClusterCode[2];
				} else {
					rawScript = words[++index];
				}
			} else if (option && part === option) {
				sawCodeOption = true;
				codeOptionIndex = index;
				rawScript = words[++index];
			} else if (option) {
				sawCodeOption = true;
				codeOptionIndex = index;
				const rawWord = words[index] ?? "";
				rawScript = rawWord.startsWith("-") ? rawWord.slice(option.length) : part.slice(option.length);
			} else {
				const equalsFormOption = options.find(
					candidate => candidate.startsWith("--") && part.startsWith(`${candidate}=`),
				);
				if (!equalsFormOption) {
					// Words the shell still expands, substitutes, or globs (`$'...'`, `$(...)`,
					// backticks, `*`, `?`, `[`) stay opaque here: keep scanning past a later `--`
					// instead of assuming the shell produced a plain operand. Check the original shell word
					// `words[index]` for unquoted glob characters, not the dequoted `flagWord`, so that quoted
					// globs like `--require="[a-z]"` are treated as literal strings, not glob patterns.
					const originalWord = words[index] ?? part;
					if (!flagWord.startsWith("-")) positionals.push(originalWord);
					if (
						flagWord.startsWith("-") ||
						hasUnquotedGlobCharacters(originalWord) ||
						shellWordHasExpansion(originalWord)
					) {
						sawUnmodeledOption = true;
					}
					continue;
				}
				sawCodeOption = true;
				codeOptionIndex = index;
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
				const nested = extractBashTargets({ command: script }, depth + 1, perlStartupConfigured, pythonStartupRisk);
				mergeExtractedTargets(targets, nested);
				continue;
			}
			const language = /^(?:python|pypy)/.test(binary)
				? "py"
				: /^(?:node|bun|deno)$/.test(binary)
					? "js"
					: /^(?:ruby|jruby)$/.test(binary)
						? "ruby"
						: "perl";
			if (/^(?:python|pypy)/.test(binary)) {
				const scriptMutation = scanInterpreterWrites(script, "py", targets);
				const startupSafe = pythonOutputExemptionStartupSafe(pythonStartupRisk, parts, codeOptionIndex);
				if (
					interpreterCodeContainsWriteApi(
						script,
						"py",
						new RegExp(BASH_INTERPRETER_WRITE_API_EXCLUDING_OPEN, "i"),
						startupSafe && !scriptMutation,
					)
				) {
					targets.explicitMutation = true;
					targets.unknown = true;
				}
				collectPythonSystemWrites(script, targets, depth, perlStartupConfigured, pythonStartupRisk);
				continue;
			}
			if (interpreterCodeContainsWriteApi(script, language, api)) {
				targets.explicitMutation = true;
				targets.unknown = true;
				return;
			}
		}
		if (sawCodeOption || positionals.length === 0) continue;
		const first = cleanShellWord(positionals[0] ?? "") ?? "";
		if (binary === "bun") {
			if (BUN_NON_SCRIPT_SUBCOMMANDS.has(first)) continue;
			const operand = first === "run" || first === "exec" ? positionals[1] : positionals[0];
			if (operand) addFileBackedInterpreter(targets, operand);
			continue;
		}
		if (binary === "deno") {
			if (DENO_NON_SCRIPT_SUBCOMMANDS.has(first)) continue;
			const operand = first === "run" ? positionals[1] : positionals[0];
			if (operand) addFileBackedInterpreter(targets, operand);
			continue;
		}
		for (const operand of positionals) addFileBackedInterpreter(targets, operand);
	}
}

function collectPythonInterpreterHeredocs(
	heredoc: HeredocMaskResult,
	targets: ExtractedTargets,
	depth: number,
	perlStartupConfigured: boolean,
	pythonStartupRisk: PythonStartupRisk,
): void {
	for (const record of heredoc.interpreterHeredocs) {
		if (record.unterminated) {
			targets.explicitMutation = true;
			targets.unknown = true;
			continue;
		}
		const rawWords = shellWords(record.segment);
		let pythonIndex = -1;
		let wrapper = false;
		let skipNext = false;
		for (let index = 0; index < rawWords.length; index++) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			const cleaned = cleanShellWord(rawWords[index] ?? "");
			if (/^\d*[<>]/.test(cleaned)) {
				if (/^\d*[<>]+$/.test(cleaned)) skipNext = true;
				continue;
			}
			if (/^\w+=/.test(cleaned)) continue;
			const base = (cleaned.split("/").pop() ?? "").toLowerCase();
			if (SHELL_COMMAND_WRAPPER_WORDS.has(base) || base === "env") {
				wrapper = true;
				continue;
			}
			if (wrapper && (cleaned === "--" || cleaned.startsWith("-"))) continue;
			wrapper = false;
			pythonIndex = index;
			break;
		}
		if (pythonIndex < 0) continue;
		const binary = (
			cleanShellWord(rawWords[pythonIndex] ?? "")
				.split("/")
				.pop() ?? ""
		).toLowerCase();
		if (!/^(?:python|pypy)/.test(binary)) continue;
		const words = rawWords.slice(pythonIndex + 1);
		const parts: string[] = [];
		let skipRedirectionTarget = false;
		for (const rawWord of words) {
			if (skipRedirectionTarget) {
				skipRedirectionTarget = false;
				continue;
			}
			if (/^\d*[<>]/.test(rawWord)) {
				if (/^\d*[<>]+$/.test(rawWord)) skipRedirectionTarget = true;
				continue;
			}
			parts.push(cleanShellWord(rawWord));
		}
		let unparseable = false;
		let codeOption = false;
		let endOfOptions = false;
		const operands: string[] = [];
		for (let index = 0; index < parts.length; index++) {
			const part = parts[index] ?? "";
			const flagWord = part.replace(/['"]/g, "");
			if (!endOfOptions && flagWord === "--") {
				endOfOptions = true;
				continue;
			}
			if (endOfOptions || !flagWord.startsWith("-") || flagWord === "-") {
				if (part === "-") continue;
				operands.push(part);
				continue;
			}
			if (flagWord.startsWith("--")) {
				unparseable = true;
				continue;
			}
			const cluster = flagWord.slice(1);
			for (let offset = 0; offset < cluster.length; offset++) {
				const character = cluster[offset];
				if (character === "c" || character === "m") {
					codeOption = true;
					break;
				}
				if (character === "W" || character === "X") {
					if (offset === cluster.length - 1) index += 1;
					break;
				}
				if (!PYTHON_NO_ARG_SHORT_FLAGS.includes(character)) {
					unparseable = true;
					break;
				}
			}
		}
		if (unparseable || codeOption || operands.length > 0) {
			if (new RegExp(BASH_INTERPRETER_WRITE_API, "i").test(record.body)) {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			continue;
		}
		const scriptMutation = scanInterpreterWrites(record.body, "py", targets);
		collectPythonSystemWrites(record.body, targets, depth, perlStartupConfigured, pythonStartupRisk);
		const startupSafe = pythonOutputExemptionStartupSafe(pythonStartupRisk, parts, parts.length - 1);
		if (
			interpreterCodeContainsWriteApi(
				record.body,
				"py",
				new RegExp(BASH_INTERPRETER_WRITE_API_EXCLUDING_OPEN, "i"),
				startupSafe && !scriptMutation,
			)
		) {
			targets.explicitMutation = true;
			targets.unknown = true;
		}
	}
}

function interpreterCodeOptions(binary: string): string[] {
	if (/^(?:python|pypy)/.test(binary)) return ["-c"];
	if (/^(?:node|bun)$/.test(binary)) return ["-r", "--require", "-e", "--eval", "-p", "--print"];
	if (binary === "deno") return ["eval", "-e", "--eval"];
	if (/^(?:ruby|jruby|perl|lua)/.test(binary)) return ["-e"];
	if (/^php/.test(binary)) return ["-r"];
	if (/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary)) return ["-c"];
	return [];
}

function containsOpaqueInterpreterSource(source: string, binary: string): boolean {
	return (
		(!/^(?:python|pypy)/.test(binary) && INTERPRETER_DYNAMIC_EXECUTION_RE.test(source)) ||
		INTERPRETER_FILESYSTEM_REQUIRE_RE.test(source) ||
		INTERPRETER_NONLITERAL_REQUIRE_RE.test(source) ||
		(/^php/.test(binary) && /\bassert\b/i.test(source)) ||
		(/^(?:bash|ash|sh|zsh|dash|ksh|fish)$/.test(binary) && SHELL_DOT_SOURCE_RE.test(source))
	);
}

/**
 * `<bridge>.eval(...)` is the eval kernel's nested-tool bridge, not JavaScript
 * eval: the eval tool refuses recursive eval itself before dispatch. Treating
 * it as dynamic execution blocks the whole outer cell outside a planning phase.
 */
function isEvalBridgeToolCall(script: string, index: number): boolean {
	return /(?:^|[^\w$.])\(?\s*tool\s*\)?\s*\.\s*$/.test(script.slice(0, index));
}

const PYTHON_SIMPLE_REFERENCE_RE =
	/^[A-Za-z_]\w*(?:\s*(?:\.\s*[A-Za-z_]\w*|\[\s*(?:"[A-Za-z_]\w*"|'[A-Za-z_]\w*')\s*\]))*$/;

function pythonClosingParen(code: string, openAt: number): number {
	let depth = 0;
	for (let index = openAt; index < code.length; ) {
		const next = skipNoise(code, index, "py");
		if (next !== index) {
			index = next;
			continue;
		}
		const character = code[index];
		if (character === "(") depth += 1;
		else if (character === ")") {
			depth -= 1;
			if (depth === 0) return index;
		}
		index += 1;
	}
	return -1;
}

/**
 * Extract the complete receiver expression ending at `closeAt` (a closing
 * bracket or paren), walking attribute chains and call results backward so
 * parenthesized-receiver checks can inspect provenance instead of matching
 * every `).method(`.
 */
function pythonReceiverExpression(source: string, closeAt: number): string {
	const matchingOpen = (closingAt: number): number => {
		const closing = source[closingAt];
		const opener = closing === ")" ? "(" : closing === "]" ? "[" : closing === "}" ? "{" : "";
		if (!opener) return closingAt;
		let depth = 0;
		for (let index = closingAt; index >= 0; index--) {
			if (source[index] === closing) depth += 1;
			else if (source[index] === opener) {
				depth -= 1;
				if (depth === 0) return index;
			}
		}
		return closingAt;
	};
	let start = matchingOpen(closeAt);
	let head = start;
	for (;;) {
		let prev = head - 1;
		while (prev >= 0 && /\s/.test(source[prev] ?? "")) prev -= 1;
		if (prev < 0) return source.slice(start, closeAt + 1);
		const character = source[prev] ?? "";
		if (/[\w]/.test(character)) {
			while (prev >= 0 && /[\w]/.test(source[prev] ?? "")) prev -= 1;
			start = prev + 1;
			let dot = prev;
			while (dot >= 0 && /\s/.test(source[dot] ?? "")) dot -= 1;
			if (source[dot] !== ".") return source.slice(start, closeAt + 1);
			head = dot;
			continue;
		}
		if (character === ")" || character === "]") {
			head = matchingOpen(prev);
			start = head;
			continue;
		}
		return source.slice(start, closeAt + 1);
	}
}

/**
 * Remove grouping parentheses around a simple Python module/stream reference
 * (`(sys)`, `((sp)).Popen`, `(sys.stdout)`), preserving strings/comments. A
 * non-simple parenthesized expression stays intact so callers fail closed when
 * they cannot extract a reference or target from it.
 */
function collapsePythonReferenceParens(code: string): string {
	const chunks: string[] = [];
	const frames: Array<{ marker: number; callParen: boolean; nestedParen: boolean }> = [];
	for (let index = 0; index < code.length; ) {
		const next = skipNoise(code, index, "py");
		if (next !== index) {
			chunks.push(code.slice(index, next));
			index = next;
			continue;
		}
		const character = code[index];
		if (character === "(") {
			let before = index - 1;
			while (before >= 0 && /\s/.test(code[before] ?? "")) before -= 1;
			const callParen = before >= 0 && /[\w)\]]/.test(code[before] ?? "");
			frames.push({ marker: chunks.length, callParen, nestedParen: false });
			chunks.push("(");
			index += 1;
			continue;
		}
		if (character === ")" && frames.length > 0) {
			const frame = frames.pop()!;
			let collapsed = false;
			if (!frame.callParen && !frame.nestedParen) {
				const inner = chunks
					.slice(frame.marker + 1)
					.join("")
					.trim();
				if (PYTHON_SIMPLE_REFERENCE_RE.test(inner)) {
					chunks.length = frame.marker;
					chunks.push(inner);
					collapsed = true;
				}
			}
			if (!collapsed) {
				chunks.push(")");
				const parent = frames[frames.length - 1];
				if (parent) parent.nestedParen = true;
			}
			index += 1;
			continue;
		}
		chunks.push(character ?? "");
		index += 1;
	}
	return chunks.join("");
}

interface PythonOutputStreamProvenance {
	compromised: boolean;
	redirected: boolean;
	sysShadowed: boolean;
	outputWrite: boolean;
}

/**
 * A Python stdout/stderr write is only read-only while the stream binding is
 * unmistakably the literal `sys.stdout`/`sys.stderr` call. An aliased or
 * rebound `sys` module (`stream = sys; stream.stdout = ZipFile(...)`) can
 * replace the stream, and aliasing the stream lets a later `.write = ...`
 * replace the method. Any `contextlib.redirect_stdout`/`redirect_stderr`
 * call replaces the stream as well. Strip strings/comments, preserve stream-key
 * literals, and fail closed on stream-targeted mutations or `sys` rebinding,
 * while leaving unrelated data assignments (mapping keys named stdout/stderr/
 * write) alone by constraining receivers to proven stream aliases. Possible
 * `sys` shadowing (including wildcard imports) only disqualifies an actual
 * stdout/stderr-write exemption; the import itself is not a mutation.
 */
function pythonOutputStreamProvenance(script: string, depth = 0): PythonOutputStreamProvenance {
	if (depth > 8) return { compromised: true, redirected: true, sysShadowed: true, outputWrite: true };
	let code = "";
	let compromised = false;
	let redirected = false;
	let sysShadowed = false;
	let outputWrite = false;
	for (let index = 0; index < script.length; ) {
		const isFString =
			(script[index] === "'" || script[index] === '"') &&
			/(?:^|[^\w])(?:[rR]?[fF]|[fF][rR])$/.test(script.slice(Math.max(0, index - 3), index));
		const fString = isFString ? pythonFStringExecutableCode(script, index) : undefined;
		if (fString) {
			const nested = pythonOutputStreamProvenance(fString.code, depth + 1);
			compromised ||= nested.compromised;
			redirected ||= nested.redirected;
			sysShadowed ||= nested.sysShadowed;
			outputWrite ||= nested.outputWrite;
			code += ";";
			index = fString.end;
			continue;
		}
		const next = skipNoise(script, index, "py");
		if (next !== index) {
			const skipped = script.slice(index, next);
			code += /^(['"])(?:stdout|stderr|write)\1$/.test(skipped) ? skipped : skipped.replace(/[^\n]/g, " ");
			index = next;
			continue;
		}
		code += script[index];
		index++;
	}
	code = collapsePythonReferenceParens(code.replace(/\\\r?\n/g, " "));

	if (/(?:^|[^\w])(?:setattr|__setattr__|__delattr__)\s*\(/.test(code)) {
		compromised = true;
	}

	const parameterListBindsSys = (params: string): boolean => {
		let depth = 0;
		let start = 0;
		const segments: string[] = [];
		for (let index = 0; index < params.length; index++) {
			const character = params[index];
			if (character === "(" || character === "[" || character === "{") depth += 1;
			else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
			else if (character === "," && depth === 0) {
				segments.push(params.slice(start, index));
				start = index + 1;
			}
		}
		segments.push(params.slice(start));
		return segments.some(segment => /^[*\s]*([A-Za-z_]\w*)/.exec(segment.trim())?.[1] === "sys");
	};
	for (const match of code.matchAll(/\bdef\s+[A-Za-z_]\w*\s*\(/g)) {
		const openAt = (match.index ?? 0) + match[0].length - 1;
		const closeAt = pythonClosingParen(code, openAt);
		if (closeAt < 0 || parameterListBindsSys(code.slice(openAt + 1, closeAt))) {
			sysShadowed = true;
			break;
		}
	}
	if (!sysShadowed) {
		for (const match of code.matchAll(/\blambda\b/g)) {
			const start = (match.index ?? 0) + match[0].length;
			let depth = 0;
			let end = -1;
			for (let index = start; index < code.length; index++) {
				const character = code[index];
				if (character === "(" || character === "[" || character === "{") depth += 1;
				else if (character === ")" || character === "]" || character === "}") {
					if (depth === 0) break;
					depth -= 1;
				} else if (character === ":" && depth === 0) {
					end = index;
					break;
				} else if (character === ";" && depth === 0) break;
			}
			if (end >= 0 && parameterListBindsSys(code.slice(start, end))) {
				sysShadowed = true;
				break;
			}
		}
	}
	if (!sysShadowed) {
		for (const match of code.matchAll(/\bfor\s+([^;\n]*?)\s+in\b/g)) {
			if (/\bsys\b/.test(match[1] ?? "")) {
				sysShadowed = true;
				break;
			}
		}
	}
	if (!sysShadowed && (/\bas\s+sys\b/.test(code) || /\b(?:def|class)\s+sys\b/.test(code))) sysShadowed = true;
	if (!sysShadowed) {
		for (const match of code.matchAll(/\bfrom\s+([A-Za-z_][\w.]*)\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g)) {
			if (match[1] === "sys") continue;
			const names = match[2] ?? match[3] ?? "";
			for (const item of names.split(",")) {
				const parsed = /^\s*([A-Za-z_]\w*|\*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item.trim());
				if (!parsed) continue;
				if (parsed[1] === "sys" || parsed[1] === "*" || parsed[2] === "sys") {
					sysShadowed = true;
					break;
				}
			}
			if (sysShadowed) break;
		}
	}
	const sysAliases = new Set<string>(["sys"]);
	const streamAliases = new Set<string>();
	const redirectAliases = new Set<string>(["redirect_stdout", "redirect_stderr"]);
	// Alias-establishing assignments (`s = sys`, `out = sys.stdout`, and their
	// tuple-unpacked forms) are tracked by `=` position and bound name so the
	// rebinding scan can distinguish the initial alias binding from a later
	// assignment that invalidates its provenance.
	const initialAliasBindingNames = new Map<number, Set<string>>();
	const recordInitialAliasBinding = (assignmentIndex: number, name: string): void => {
		let names = initialAliasBindingNames.get(assignmentIndex);
		if (!names) {
			names = new Set();
			initialAliasBindingNames.set(assignmentIndex, names);
		}
		names.add(name);
	};
	for (const statement of code.matchAll(/(?:^|[;\n:])\s*import\s+([^\n;]+)/g)) {
		for (const item of (statement[1] ?? "").split(",")) {
			const match = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item);
			if (!match) continue;
			if (match[1] === "sys") sysAliases.add(match[2] ?? "sys");
		}
	}
	for (const statement of code.matchAll(/(?:^|[;\n:])\s*from\s+sys\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g)) {
		const names = statement[1] ?? statement[2] ?? "";
		for (const item of names.split(",")) {
			const match = /^\s*([A-Za-z_]\w*|\*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item.trim());
			if (!match) continue;
			if (match[1] === "*") {
				streamAliases.add("stdout");
				streamAliases.add("stderr");
				continue;
			}
			if (match[1] === "stdout" || match[1] === "stderr") streamAliases.add(match[2] ?? match[1]);
		}
	}
	for (const statement of code.matchAll(/(?:^|[;\n:])\s*from\s+contextlib\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g)) {
		const names = statement[1] ?? statement[2] ?? "";
		for (const item of names.split(",")) {
			const match = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item.trim());
			if (!match) continue;
			if (match[1] === "redirect_stdout" || match[1] === "redirect_stderr") {
				redirectAliases.add(match[2] ?? match[1]);
			}
		}
	}
	let redirectAliasChanged = true;
	while (redirectAliasChanged) {
		redirectAliasChanged = false;
		for (const statement of code.matchAll(
			/(?:^|[;\n:])[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n;]+?)?[ \t]*=(?![=>])[ \t]*(?:\(\s*)?([A-Za-z_]\w*)(?:[ \t]*\.[ \t]*([A-Za-z_]\w*))?\s*\)?/g,
		)) {
			const target = statement[1]!;
			if (redirectAliases.has(target)) continue;
			const sourceRoot = statement[2]!;
			const sourceAttr = statement[3];
			const sourceIsRedirect = sourceAttr
				? sourceAttr === "redirect_stdout" || sourceAttr === "redirect_stderr"
				: redirectAliases.has(sourceRoot);
			if (!sourceIsRedirect) continue;
			redirectAliases.add(target);
			redirectAliasChanged = true;
		}
	}

	const referenceAt = (start: number): "sys" | "stream" | undefined => {
		const root = /^([A-Za-z_]\w*)/.exec(code.slice(start));
		if (!root) return undefined;
		let cursor = start + root[0].length;
		const attributes: string[] = [];
		for (;;) {
			while (code[cursor] === " " || code[cursor] === "\t") cursor += 1;
			if (code[cursor] === ".") {
				cursor += 1;
				while (code[cursor] === " " || code[cursor] === "\t") cursor += 1;
				const attribute = /^[A-Za-z_]\w*/.exec(code.slice(cursor));
				if (!attribute) return undefined;
				attributes.push(attribute[0]);
				cursor += attribute[0].length;
				continue;
			}
			if (code[cursor] === "[") {
				const key = /^\[\s*(["'])([A-Za-z_]\w*)\1\s*\]/.exec(code.slice(cursor));
				if (!key) return undefined;
				attributes.push(key[2]!);
				cursor += key[0].length;
				continue;
			}
			break;
		}
		let after = cursor;
		while (code[after] === " " || code[after] === "\t") after += 1;
		const terminator = code[after] ?? "";
		if (terminator !== "" && !";\n\r,:".includes(terminator)) return undefined;
		const name = root[1]!;
		if (attributes.length === 0) {
			if (sysAliases.has(name)) return "sys";
			if (streamAliases.has(name)) return "stream";
			return undefined;
		}
		if (sysAliases.has(name) && attributes.length === 1) {
			if (attributes[0] === "stdout" || attributes[0] === "stderr") return "stream";
		}
		return undefined;
	};
	for (const statement of code.matchAll(
		/(?:^|[;\n:])[ \t]*((?:[A-Za-z_]\w*[ \t]*(?::[^=\n;]+?)?[ \t]*(?::=|=(?![=>]))[ \t]*)+)/g,
	)) {
		const rhsStart = (statement.index ?? 0) + statement[0].length;
		const reference = referenceAt(rhsStart);
		if (!reference) continue;
		const targetText = statement[1] ?? "";
		const targetBase = (statement.index ?? 0) + statement[0].length - targetText.length;
		for (const target of targetText.matchAll(/([A-Za-z_]\w*)[ \t]*(?::[^=\n;]+?)?[ \t]*(?::=|=(?![=>]))/g)) {
			const name = target[1]!;
			const operatorAt = target[0].lastIndexOf("=");
			if (operatorAt >= 0) {
				recordInitialAliasBinding(targetBase + (target.index ?? 0) + operatorAt, name);
			}
			if (reference === "sys") sysAliases.add(name);
			else streamAliases.add(name);
		}
	}
	// Tuple-unpacked alias bindings (`s, x = sys, None`, `(out, x) =`
	// `(sys.stdout, None)`) preserve the same provenance as a direct alias
	// assignment; otherwise a later `s.stdout = ...` could rebind sys.stdout.
	const splitTupleItems = (source: string): string[] | undefined => {
		let value = source.trim();
		if (!value) return undefined;
		for (;;) {
			if (value.length < 2 || (value[0] !== "(" && value[0] !== "[")) break;
			const opener = value[0];
			const closer = opener === "(" ? ")" : "]";
			let depth = 0;
			let close = -1;
			for (let index = 0; index < value.length; index++) {
				const character = value[index];
				if (character === "(" || character === "[" || character === "{") depth += 1;
				else if (character === ")" || character === "]" || character === "}") {
					depth -= 1;
					if (depth === 0) {
						close = index;
						break;
					}
					if (depth < 0) return undefined;
				}
			}
			if (close !== value.length - 1 || value[0] !== opener || value[close] !== closer) return undefined;
			value = value.slice(1, close).trim();
		}
		const items: string[] = [];
		let depth = 0;
		let start = 0;
		for (let index = 0; index < value.length; index++) {
			const character = value[index];
			if (character === "(" || character === "[" || character === "{") depth += 1;
			else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
			else if (character === "," && depth === 0) {
				items.push(value.slice(start, index).trim());
				start = index + 1;
			}
		}
		items.push(value.slice(start).trim());
		if (items.length > 1 && items[items.length - 1] === "") items.pop();
		return items.every(item => item.length > 0) ? items : undefined;
	};
	const tupleAliasSegments: Array<{ raw: string; base: number }> = [];
	for (let start = 0, index = 0; index <= code.length; index++) {
		if (index === code.length || code[index] === ";" || code[index] === "\n") {
			tupleAliasSegments.push({ raw: code.slice(start, index), base: start });
			start = index + 1;
		}
	}
	let tupleAliasChanged = true;
	for (let pass = 0; pass < 4 && tupleAliasChanged; pass++) {
		tupleAliasChanged = false;
		for (const rawSegment of tupleAliasSegments) {
			let segment = rawSegment.raw;
			let segmentBase = rawSegment.base;
			const leading = segment.length - segment.trimStart().length;
			segment = segment.trimStart();
			segmentBase += leading;
			if (!segment) continue;
			for (;;) {
				const colon = segment.indexOf(":");
				if (colon < 0) break;
				const prefix = segment.slice(0, colon).trim();
				if (!/^(?:if|elif|else|for|while|try|except|finally|with|def|class|match|case)\b/.test(prefix)) break;
				const tail = segment.slice(colon + 1);
				const tailLeading = tail.length - tail.trimStart().length;
				segmentBase += colon + 1 + tailLeading;
				segment = tail.trim();
			}
			let depth = 0;
			let assignmentIndex = -1;
			let assignmentCount = 0;
			for (let index = 0; index < segment.length; index++) {
				const character = segment[index];
				if (character === "(" || character === "[" || character === "{") depth += 1;
				else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
				else if (character === "=" && depth === 0) {
					const previous = segment[index - 1] ?? "";
					const next = segment[index + 1] ?? "";
					if (next === "=" || "=!<>:+-*/%&|^@~".includes(previous)) continue;
					assignmentIndex = index;
					assignmentCount += 1;
				}
			}
			if (assignmentIndex < 0 || assignmentCount !== 1) continue;
			const lhs = segment.slice(0, assignmentIndex).trim();
			if (
				!lhs.includes(",") &&
				!(lhs.startsWith("(") && lhs.endsWith(")")) &&
				!(lhs.startsWith("[") && lhs.endsWith("]"))
			)
				continue;
			const lhsItems = splitTupleItems(lhs);
			const rhsItems = splitTupleItems(segment.slice(assignmentIndex + 1));
			if (!lhsItems || !rhsItems || lhsItems.length !== rhsItems.length) continue;
			for (let item = 0; item < lhsItems.length; item++) {
				const target = /^([A-Za-z_]\w*)$/.exec(lhsItems[item] ?? "");
				if (!target) continue;
				const source = /^([A-Za-z_]\w*)(?:[ \t]*\.[ \t]*([A-Za-z_]\w*))?$/.exec(rhsItems[item] ?? "");
				if (!source) continue;
				const name = target[1]!;
				const root = source[1]!;
				const attribute = source[2];
				const reference = !attribute
					? sysAliases.has(root)
						? "sys"
						: streamAliases.has(root)
							? "stream"
							: undefined
					: sysAliases.has(root) && (attribute === "stdout" || attribute === "stderr")
						? "stream"
						: undefined;
				if (!reference) continue;
				const aliases = reference === "sys" ? sysAliases : streamAliases;
				recordInitialAliasBinding(segmentBase + assignmentIndex, name);
				if (aliases.has(name)) continue;
				aliases.add(name);
				tupleAliasChanged = true;
			}
		}
	}

	const escapeList = (names: Set<string>): string =>
		[...names].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	const referencesMutableStream = (expression: string, alias: string): boolean => {
		const token = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const streamAccess = new RegExp(
			`(?<![\\w$.])${token}\\s*(?:\\.\\s*(?:stdout|stderr)\\b|\\[\\s*["'](?:stdout|stderr)["']\\s*\\])`,
			"g",
		);
		// A parenthesized scalar read (`(sys.stdout.isatty())`) or direct output
		// write does not expose the mutable stream object to a later rebind; only
		// a reference used as a value (or via a stream-returning attribute such as
		// `.buffer`/`.detach()`/`__self__`) stays fail-closed.
		const safeStreamAccess =
			/^\s*\.\s*(?:write\s*\(|(?:isatty|fileno|encoding|errors|newlines|line_buffering|write_through|closed|name|mode|readable|writable|seekable)\b)(?!\s*(?:\.\s*(?:__\w+__|buffer|raw|detach)\b|\[))/;
		for (const match of expression.matchAll(streamAccess)) {
			const suffix = expression.slice((match.index ?? 0) + match[0].length);
			if (safeStreamAccess.test(suffix)) continue;
			return true;
		}
		const bareReference = new RegExp(
			`(?<![\\w$.])${token}(?![\\w$])(?!\\s*(?:\\.\\s*[A-Za-z_]\\w*|\\[\\s*["'][A-Za-z_]\\w*["']\\s*\\]))`,
		);
		return bareReference.test(expression);
	};
	// A parenthesized receiver (`(sys.stdout if cond else sys.stderr).write = ...`)
	// is only a stream mutation when the receiver expression actually references
	// a proven `sys` or stream alias. Unrelated calls such as
	// `next(iter(items)).stdout = "captured"` are ordinary object assignments.
	const parenthesizedReceiverMutated = (): boolean => {
		const pattern = /\)\s*\.\s*(?:stdout|stderr|write)\b\s*(?:\|\|=|&&=|\?\?=|[+\-*/%&|^@]?=)(?!=|>)/g;
		for (const match of code.matchAll(pattern)) {
			const closeAt = match.index ?? -1;
			if (closeAt < 0) continue;
			const receiver = pythonReceiverExpression(code, closeAt);
			for (const alias of sysAliases) {
				if (referencesMutableStream(receiver, alias)) return true;
			}
			for (const alias of streamAliases) {
				if (referencesMutableStream(receiver, alias)) return true;
			}
		}
		return false;
	};
	for (const match of code.matchAll(
		/(?:^|[;\n:])[ \t]*[A-Za-z_]\w*[ \t]*(?::[^=\n;]+?)?[ \t]*=(?![=>])[ \t]*\(([^;\n]*)/g,
	)) {
		const expression = match[1] ?? "";
		for (const alias of sysAliases) {
			if (referencesMutableStream(expression, alias)) {
				compromised = true;
				break;
			}
		}
		if (compromised) break;
		for (const alias of streamAliases) {
			if (referencesMutableStream(expression, alias)) {
				compromised = true;
				break;
			}
		}
		if (compromised) break;
	}
	const assignment = "(?:\\*\\*=|\\/\\/=|>>=|<<=|:=|[+\\-*\\/%&|^@]?=(?!=|>))";
	const chain = "(?:\\s*(?:\\.\\s*[A-Za-z_]\\w*|\\[[^\\]\\n]*\\]))*";
	const annotation = "(?:\\s*:\\s*[^=\\n;]+?)?";
	const sysStreamMutation = new RegExp(
		`(?<![\\w$])(?:${escapeList(sysAliases)})(?:\\s*\\.\\s*(?:stdout|stderr|write)(?![\\w$])|\\s*\\[\\s*["'](?:stdout|stderr|write)["']\\s*\\])${chain}${annotation}\\s*${assignment}`,
	);
	const streamRoots = streamAliases.size > 0 ? escapeList(streamAliases) : undefined;
	// A `del` statement compromises stream provenance only when it removes a
	// proven stream binding: a stream alias itself, or a `sys` module target that
	// resolves to `stdout`/`stderr`. Deleting unrelated state rooted in `sys`
	// (`del sys.argv[0]`, `del sys.path[...]`) or an unrelated object's `stdout`
	// attribute (for example a `SimpleNamespace`) or an in-memory mapping keyed by
	// a sys value (`del data[sys.platform]`) is ordinary in-memory work and must
	// stay usable; index expressions are reads, not deleted receivers. Keep each
	// target's access chain so a bare `sys` root does not treat all module data as
	// stream state, while dynamic module keys and `sys.__dict__` fail closed.
	const matchingClose = (source: string, openAt: number): number => {
		const stack: string[] = [];
		for (let index = openAt; index < source.length; index++) {
			const character = source[index];
			if (character === "(" || character === "[" || character === "{") {
				stack.push(character === "(" ? ")" : character === "[" ? "]" : "}");
			} else if (character === ")" || character === "]" || character === "}") {
				if (stack.pop() !== character) return -1;
				if (stack.length === 0) return index;
			}
		}
		return -1;
	};
	type DeletedTargetAccess = { kind: "attr" | "key"; name: string | undefined };
	const parseDeletedTarget = (raw: string): { root: string; accesses: DeletedTargetAccess[] } | undefined => {
		const value = raw.trim();
		const root = /^([A-Za-z_]\w*)/.exec(value);
		if (!root) return undefined;
		const accesses: DeletedTargetAccess[] = [];
		let cursor = root[0].length;
		for (;;) {
			while (value[cursor] === " " || value[cursor] === "\t") cursor += 1;
			const character = value[cursor];
			if (character === ".") {
				cursor += 1;
				while (value[cursor] === " " || value[cursor] === "\t") cursor += 1;
				const attribute = /^[A-Za-z_]\w*/.exec(value.slice(cursor));
				if (!attribute) break;
				accesses.push({ kind: "attr", name: attribute[0] });
				cursor += attribute[0].length;
				continue;
			}
			if (character === "[") {
				const close = matchingClose(value, cursor);
				if (close < 0) break;
				const content = value.slice(cursor + 1, close).trim();
				const literal = /^(["'])([A-Za-z_]\w*)\1$/.exec(content);
				accesses.push({ kind: "key", name: literal?.[2] });
				cursor = close + 1;
				continue;
			}
			break;
		}
		return { root: root[1]!, accesses };
	};
	const deletionTargets = (statement: string): Array<{ root: string; accesses: DeletedTargetAccess[] }> => {
		const targets: Array<{ root: string; accesses: DeletedTargetAccess[] }> = [];
		const visitTargetList = (source: string): void => {
			let depth = 0;
			let start = 0;
			for (let index = 0; index < source.length; index++) {
				const character = source[index];
				if (character === "(" || character === "[" || character === "{") depth += 1;
				else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
				else if (character === "," && depth === 0) {
					visitTarget(source.slice(start, index));
					start = index + 1;
				}
			}
			visitTarget(source.slice(start));
		};
		const visitTarget = (raw: string): void => {
			const value = raw.trim();
			if (value.length >= 2 && (value[0] === "(" || value[0] === "[")) {
				const close = matchingClose(value, 0);
				if (close >= 0) {
					visitTargetList(value.slice(1, close));
					return;
				}
			}
			const parsed = parseDeletedTarget(value);
			if (parsed) targets.push(parsed);
		};
		visitTargetList(statement);
		return targets;
	};
	const deletedTargetCompromisesStream = (root: string, accesses: DeletedTargetAccess[]): boolean => {
		if (streamAliases.has(root)) return true;
		if (!sysAliases.has(root)) return false;
		const first = accesses[0];
		if (!first) return false;
		if (first.kind === "attr" && first.name !== "stdout" && first.name !== "stderr") {
			if (first.name !== "__dict__") return false;
			const second = accesses[1];
			if (!second) return true;
			return second.name === undefined || second.name === "stdout" || second.name === "stderr";
		}
		return first.name === undefined || first.name === "stdout" || first.name === "stderr";
	};
	const pythonCallArguments = (source: string, openAt: number, closeAt: number): string[] => {
		const args: string[] = [];
		let depth = 0;
		let start = openAt + 1;
		for (let index = openAt + 1; index < closeAt; ) {
			const next = skipNoise(source, index, "py");
			if (next !== index) {
				index = next;
				continue;
			}
			const character = source[index];
			if (character === "(" || character === "[" || character === "{") depth += 1;
			else if (character === ")" || character === "]" || character === "}") depth -= 1;
			else if (character === "," && depth === 0) {
				args.push(source.slice(start, index));
				start = index + 1;
			}
			index += 1;
		}
		args.push(source.slice(start, closeAt));
		return args;
	};
	const cleanPythonArg = (raw: string): string => {
		let result = "";
		for (let index = 0; index < raw.length; ) {
			const next = skipNoise(raw, index, "py");
			if (next !== index) {
				// Keep string literals for attribute inspection; drop comments.
				result += raw[index] === "#" ? " " : raw.slice(index, next);
				index = next;
				continue;
			}
			result += raw[index] ?? "";
			index += 1;
		}
		return result.trim();
	};
	// `delattr(obj, "name")` is equivalent to deleting `obj.name`; evaluate it
	// against the same stream-provenance rules as a `del` target instead of
	// treating every receiver rooted at `sys` as a stream mutation.
	const delattrCompromisesStream = (source: string): boolean => {
		for (let index = 0; index < source.length; ) {
			const next = skipNoise(source, index, "py");
			if (next !== index) {
				index = next;
				continue;
			}
			const identifier = /^([A-Za-z_]\w*)/.exec(source.slice(index));
			if (!identifier) {
				index += 1;
				continue;
			}
			const name = identifier[0];
			if (name !== "delattr") {
				index += name.length;
				continue;
			}
			let openAt = index + name.length;
			while (/\s/.test(source[openAt] ?? "")) openAt += 1;
			if (source[openAt] !== "(") {
				index += name.length;
				continue;
			}
			const closeAt = pythonClosingParen(source, openAt);
			if (closeAt < 0) return true;
			const args = pythonCallArguments(source, openAt, closeAt);
			const receiverRaw = cleanPythonArg(args[0] ?? "");
			const receiver = parseDeletedTarget(collapsePythonReferenceParens(receiverRaw));
			if (receiver) {
				const attributeRaw = args.length >= 2 ? cleanPythonArg(args[1] ?? "") : "";
				const literal = simpleLiteral(attributeRaw);
				const attribute: DeletedTargetAccess =
					literal === null ? { kind: "key", name: undefined } : { kind: "attr", name: literal };
				if (deletedTargetCompromisesStream(receiver.root, [...receiver.accesses, attribute])) {
					return true;
				}
			}
			index += name.length;
		}
		return false;
	};
	for (const statement of code.matchAll(/(?:^|[^\w$])del\s+([^;\n]*)/g)) {
		for (const target of deletionTargets(statement[1] ?? "")) {
			if (deletedTargetCompromisesStream(target.root, target.accesses)) {
				compromised = true;
				break;
			}
		}
		if (compromised) break;
	}
	const streamObjectMutation = streamRoots
		? new RegExp(
				`(?<![\\w$])(?:${streamRoots})(?:\\s*\\.\\s*write(?![\\w$])|\\s*\\[\\s*["']write["']\\s*\\])${chain}${annotation}\\s*${assignment}`,
			)
		: undefined;
	const sysRebinding = new RegExp(`(?:^|[^\\w.$])sys(?:\\s*:\\s*[^=\\n;]+?)?\\s*(${assignment})`, "g");
	const delimiterDepthAt: number[] = [];
	let delimiterDepth = 0;
	for (let index = 0; index < code.length; index++) {
		delimiterDepthAt[index] = delimiterDepth;
		const character = code[index];
		if (character === "(" || character === "[" || character === "{") delimiterDepth += 1;
		else if (character === ")" || character === "]" || character === "}")
			delimiterDepth = Math.max(0, delimiterDepth - 1);
	}
	const sysIsRebound = (): boolean => {
		for (const match of code.matchAll(sysRebinding)) {
			const operator = match[1];
			// `:=` always binds a name. Plain assignment inside delimiters is a
			// call keyword argument (`dict(sys="linux")`), not a module rebinding.
			if (operator === ":=") return true;
			const tokenAt = (match.index ?? 0) + match[0].indexOf("sys");
			if ((delimiterDepthAt[tokenAt] ?? 0) === 0) return true;
		}
		return false;
	};
	const stripCompoundSuitePrefix = (source: string): string => {
		let result = source.trim();
		for (;;) {
			let depth = 0;
			let colon = -1;
			for (let index = 0; index < result.length; index++) {
				const character = result[index];
				if (character === "(" || character === "[" || character === "{") depth += 1;
				else if (character === ")" || character === "]" || character === "}") depth = Math.max(0, depth - 1);
				else if (character === ":" && depth === 0) {
					colon = index;
					break;
				}
			}
			if (colon < 0) return result;
			const prefix = result.slice(0, colon).trim();
			if (!/^(?:if|elif|else|for|while|try|except|finally|with|def|class|match|case)\b/.test(prefix)) return result;
			result = result.slice(colon + 1).trim();
		}
	};
	// Tuple-unpacked targets (`(sys.stdout,) = (...)`, `sys, x = ...`) bind the
	// same names as a plain assignment. Parse the complete target list rather
	// than only direct `<stream> =` assignments so the stdout exemption cannot
	// be reached through a rebound `sys` or stream binding.
	const targetRebindsStream = (target: { root: string; accesses: DeletedTargetAccess[] }): boolean => {
		const { root, accesses } = target;
		if (sysAliases.has(root)) {
			const first = accesses[0];
			if (!first) return true;
			if (first.name === undefined) return true;
			if (first.name === "stdout" || first.name === "stderr") return true;
			if (first.kind === "attr" && first.name === "__dict__") {
				const second = accesses[1];
				if (!second) return true;
				return second.name === undefined || second.name === "stdout" || second.name === "stderr";
			}
			return false;
		}
		return streamAliases.has(root) && accesses.length === 0;
	};
	const unpackedAssignmentCompromisesStream = (): boolean => {
		for (let index = 0; index < code.length; index++) {
			if (code[index] !== "=" || (delimiterDepthAt[index] ?? 0) !== 0) continue;
			const previous = code[index - 1] ?? "";
			const next = code[index + 1] ?? "";
			if (next === "=" || "=!<>:+-*/%&|^@~".includes(previous)) continue;
			let start = index - 1;
			let depth = 0;
			while (start >= 0) {
				const character = code[start];
				if (character === ")" || character === "]" || character === "}") {
					depth += 1;
					start -= 1;
					continue;
				}
				if (character === "(" || character === "[" || character === "{") {
					if (depth === 0) break;
					depth -= 1;
					start -= 1;
					continue;
				}
				if (depth === 0) {
					if (character === ";" || character === "\n") break;
					if (character === "=" && !"=!<>:+-*/%&|^@~".includes(code[start - 1] ?? "")) break;
				}
				start -= 1;
			}
			const lhs = stripCompoundSuitePrefix(code.slice(start + 1, index));
			if (!lhs) continue;
			for (const target of deletionTargets(lhs)) {
				// The assignment that establishes an alias is not a rebinding; a later
				// assignment to the same alias name (without the matching provenance)
				// still compromises the stream exemption.
				if (target.accesses.length === 0 && initialAliasBindingNames.get(index)?.has(target.root)) {
					continue;
				}
				if (targetRebindsStream(target)) return true;
			}
		}
		return false;
	};
	if (
		sysStreamMutation.test(code) ||
		(streamObjectMutation?.test(code) ?? false) ||
		sysIsRebound() ||
		unpackedAssignmentCompromisesStream() ||
		delattrCompromisesStream(script) ||
		parenthesizedReceiverMutated()
	) {
		compromised = true;
	}
	const sysStreamWrite = new RegExp(
		`(?<![\\w$])(?:${escapeList(sysAliases)})(?:\\s*\\.\\s*(?:stdout|stderr)|\\s*\\[\\s*["'](?:stdout|stderr)["']\\s*\\])${chain}\\s*(?:\\.\\s*write\\s*\\(|\\[\\s*["']write["']\\s*\\]\\s*\\()`,
	);
	const streamAliasWrite = streamRoots
		? new RegExp(
				`(?<![\\w$])(?:${streamRoots})${chain}\\s*(?:\\.\\s*write\\s*\\(|\\[\\s*["']write["']\\s*\\]\\s*\\()`,
			)
		: undefined;
	outputWrite ||= sysStreamWrite.test(code) || (streamAliasWrite?.test(code) ?? false);
	const redirectCall = new RegExp(`(?:^|[^\\w])(?:${escapeList(redirectAliases)})\\s*\\(`);
	if (redirectCall.test(code)) redirected = true;
	return { compromised, redirected, sysShadowed, outputWrite };
}

function interpreterCodeContainsWriteApi(
	script: string,
	language: "py" | "js" | "ruby" | "perl",
	api?: RegExp,
	pythonStartupSafe = true,
): boolean {
	const apiAtStart = api ? new RegExp(`^(?:${api.source})`, "i") : undefined;
	// Reflective mutation of a stream object defeats the stdout/stderr write
	// exemption: the method that runs may write to a file. Fail closed instead.
	const pythonProvenance = language === "py" ? pythonOutputStreamProvenance(script) : undefined;
	const streamMutated =
		INTERPRETER_OUTPUT_METHOD_ASSIGNMENT_RE.test(script) ||
		INTERPRETER_OUTPUT_STREAM_MUTATION_RE.test(script) ||
		(pythonProvenance !== undefined &&
			(pythonProvenance.compromised || pythonProvenance.redirected || pythonProvenance.sysShadowed));
	let index = 0;
	while (index < script.length) {
		if (language === "js" && script[index] === "`") {
			const template = readJavaScriptTemplate(script, index);
			if (
				!template ||
				template.expressions.some(expression => interpreterCodeContainsWriteApi(expression, "js", api))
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
		if (language === "js" && !/[\w$]/.test(script[index - 1] ?? "") && javaScriptLoadsOpaqueModule(script, index))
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
		if (apiAtStart?.test(script.slice(index))) {
			const prefix = script.slice(0, index);
			const outputWrite =
				!streamMutated &&
				/^\.\s*write\s*\(/.test(script.slice(index)) &&
				(/\b(?:process|Bun)\s*\.\s*(?:stdout|stderr)\s*$/.test(prefix) ||
					(language === "py" && pythonStartupSafe && /\bsys\s*\.\s*(?:stdout|stderr)\s*$/.test(prefix)));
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

function javaScriptLoadsOpaqueModule(script: string, index: number): boolean {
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
	return (
		/^(?:node:)?(?:process|module)$/.test(module) ||
		INTERPRETER_FILESYSTEM_REQUIRE_RE.test(`require(${JSON.stringify(module)})`)
	);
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
): { end: number; expressions: string[] } | undefined {
	if (depth >= 8) return undefined;
	const expressions: string[] = [];
	let cursor = index + 1;
	while (cursor < script.length) {
		if (script[cursor] === "\\") {
			cursor += 2;
			continue;
		}
		if (script[cursor] === "`") return { end: cursor + 1, expressions };
		if (script.startsWith("${", cursor)) {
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

function collectSedScriptWrites(command: string, targets: ExtractedTargets): void {
	for (const match of command.matchAll(BASH_SED_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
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

function collectAwkProgramWrites(command: string, targets: ExtractedTargets): void {
	for (const match of command.matchAll(BASH_AWK_COMMAND_RE)) {
		const matchIndex = match.index ?? 0;
		if (!shellSyntaxPosition(command, matchIndex)) continue;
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
	}
}

function hasStartupAssignment(dequotedView: string, variableSource: string): boolean {
	const segmentAssignment = new RegExp(`(?:^|\\s)(?:${variableSource})[=_]`);
	const wordAssignment = new RegExp(`^(?:${variableSource})[=_]`);
	return commandListSegments(dequotedView.replace(/([<>])&(?=\s*(?:\d|-))/g, "$1")).some(segment => {
		const command = commandPositionWords(segment)[0];
		if (command && ["export", "declare", "typeset", "local", "readonly"].includes(command))
			return segmentAssignment.test(segment);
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
			if (env && wordAssignment.test(word)) return true;
			if (!/^\w+=/.test(word)) break;
			if (wordAssignment.test(word)) return true;
		}
		return false;
	});
}

function hasPerlStartupAssignment(dequotedView: string): boolean {
	return hasStartupAssignment(dequotedView, "PERL5(?:OPT|DB)");
}

type PythonStartupRisk = "none" | "site" | "env";

function mergePythonStartupRisk(left: PythonStartupRisk, right: PythonStartupRisk): PythonStartupRisk {
	if (left === "env" || right === "env") return "env";
	if (left === "site" || right === "site") return "site";
	return "none";
}

function pythonStartupRiskFromEnv(record: Record<string, unknown> | null | undefined): PythonStartupRisk {
	if (!record) return "none";
	for (const name of ["PYTHONHOME", "PYTHONSTARTUP", "PYTHONINSPECT", "PYTHON_PRESITE"]) {
		if (record[name] !== undefined) return "env";
	}
	for (const name of ["PYTHONPATH", "PYTHONUSERBASE"]) {
		if (record[name] !== undefined) return "site";
	}
	return "none";
}

function pythonStartupRiskFromAssignment(dequotedView: string): PythonStartupRisk {
	if (hasStartupAssignment(dequotedView, "PYTHONHOME|PYTHONSTARTUP|PYTHONINSPECT|PYTHON_PRESITE")) return "env";
	if (hasStartupAssignment(dequotedView, "PYTHONPATH|PYTHONUSERBASE")) return "site";
	return "none";
}

/** Explicit `-X presite=...` hooks cannot be suppressed by `-S`, `-E`, or `-I`. */
function pythonExplicitPresiteHook(parts: string[], codeIndex: number): boolean {
	const limit = Math.min(codeIndex, parts.length - 1);
	for (let index = 0; index <= limit; index++) {
		const part = (parts[index] ?? "").replace(/['"]/g, "");
		if (part === "--") break;
		if (!part.startsWith("-") || part === "-" || part.startsWith("--")) continue;
		const cluster = part.slice(1);
		for (let offset = 0; offset < cluster.length; offset++) {
			const character = cluster[offset];
			if (character === "c" || character === "m" || character === "W") break;
			if (character === "X") {
				const attached = cluster.slice(offset + 1);
				const next = (parts[index + 1] ?? "").replace(/['"]/g, "");
				const value = attached.length > 0 ? attached : next;
				const normalized = value.toLowerCase();
				if (
					normalized === "" ||
					normalized.startsWith("presite") ||
					normalized.includes("$") ||
					normalized.includes("`") ||
					normalized.includes("\\")
				)
					return true;
				break;
			}
			if (!PYTHON_NO_ARG_SHORT_FLAGS.includes(character)) break;
		}
	}
	return false;
}

function pythonOutputExemptionStartupSafe(risk: PythonStartupRisk, parts: string[], codeIndex: number): boolean {
	if (pythonExplicitPresiteHook(parts, codeIndex)) return false;
	let noSite = false;
	let ignoreEnv = false;
	for (const part of parts.slice(0, codeIndex + 1)) {
		if (part === "--") break;
		if (!part.startsWith("-") || part === "-" || part.startsWith("--")) continue;
		for (const character of part.slice(1)) {
			if (character === "S") noSite = true;
			else if (character === "E" || character === "I") ignoreEnv = true;
			else if (character === "c" || character === "m" || character === "W" || character === "X") break;
			else if (!PYTHON_NO_ARG_SHORT_FLAGS.includes(character)) break;
		}
	}
	// Default Python site initialization can execute sitecustomize, usercustomize,
	// or `.pth` files that replace stdout before the scanned body runs. Only `-S`
	// suppresses site startup; `-E`/`-I` ignore PYTHON* variables but still import site.
	if (!noSite) return false;
	return risk === "env" ? ignoreEnv : true;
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

async function collectPatchSourceTargets(
	command: string,
	masked: string,
	cwd: string,
	targets: ExtractedTargets,
	directoryPrefix: string | undefined,
	stripCount: PatchStripCount,
	files: string[],
	readsStdin: boolean,
	options?: { fileCwd?: string; targetCwd?: string },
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
			else sourceKnown = false;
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
		await collectPatchSourceTargets(command, masked, cwd, targets, directoryPrefix, stripCount, files, readsStdin);
	}
	for (const match of gitMatches) {
		const words = shellWords(match[1] ?? "")
			.map(cleanShellWord)
			.filter(Boolean);
		let index = 0;
		let subcommand: string | undefined;
		let worktreeOverride = false;
		let worktreeOverrideUnknown = false;
		let effectiveCwd = cwd;
		while (index < words.length) {
			const word = words[index]!;
			if (/^\w+=/.test(word)) {
				index++;
				continue;
			}
			if (word === "-C" || (word.startsWith("-C") && word.length > 2)) {
				worktreeOverride = true;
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
					worktreeOverride = true;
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
		if (subcommand === "apply") {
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
				},
			);
			continue;
		}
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
		// A worktree override or a subcommand whose pathspecs we cannot model
		// fails closed: the real target can no longer be established.
		if (worktreeOverride || subcommand !== "clean") {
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
			addPath(targets, rawPath);
			// `git clean` removes entries recursively beneath each pathspec.
			addRecursivePath(targets, rawPath);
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
	pythonStartupRisk: PythonStartupRisk = "site",
): ExtractedTargets {
	const record = getRecord(args);
	const command = safeString(record?.command);
	const env = getRecord(record?.env);
	const targets: ExtractedTargets = { paths: [], unknown: false };
	if (!command.trim()) {
		targets.unknown = true;
		return targets;
	}
	if (depth > 0) addNestedCommand(targets, command);
	const heredoc = maskHeredocBodies(command);
	const scanned = maskQuotedSpans(heredoc.masked);
	if (bashPipelineInterpreterOutputExecutes(scanned.dequoted)) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	perlStartupConfigured ||=
		Boolean(env?.PERL5OPT || env?.PERL5DB || process.env.PERL5OPT || process.env.PERL5DB) ||
		hasPerlStartupAssignment(scanned.dequoted);
	// Default site initialization always runs unless the command opts out with `-S`,
	// so Python calls begin at site risk even when no PYTHON* variable is set.
	pythonStartupRisk = mergePythonStartupRisk(
		"site",
		mergePythonStartupRisk(
			pythonStartupRisk,
			mergePythonStartupRisk(
				pythonStartupRiskFromEnv(env),
				pythonStartupRiskFromEnv(process.env as Record<string, unknown>),
			),
		),
	);
	pythonStartupRisk = mergePythonStartupRisk(pythonStartupRisk, pythonStartupRiskFromAssignment(scanned.dequoted));
	// A literal `sh|bash|zsh -c '<script>'` payload is a real command list. Its
	// mutations never match the top-level patterns, so recurse into it; anything
	// deeper than a bounded depth is not statically analyzable and fails closed.
	for (const match of command.matchAll(BASH_NESTED_SHELL_RE)) {
		if (depth >= 2) {
			targets.explicitMutation = true;
			targets.unknown = true;
			break;
		}
		const nested = extractBashTargets(
			{ command: match[2] ?? match[4] ?? "" },
			depth + 1,
			perlStartupConfigured,
			pythonStartupRisk,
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
			pythonStartupRisk,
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
	collectPythonInterpreterHeredocs(heredoc, targets, depth, perlStartupConfigured, pythonStartupRisk);
	if (BASH_HEREDOC_OPAQUE_OTHER_INTERPRETER_WRITE_RE.test(heredoc.masked)) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	// `exec 1<>file` rebinds a descriptor, so a later `>/dev/null` may not reach the device at all.
	if (BASH_EXEC_REDIRECT_RE.test(scanned.masked)) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	if (BASH_CWD_CHANGE_COMMAND_RE.test(scanned.masked)) targets.unresolved = true;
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
			addPath(targets, cleaned);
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
				addPath(targets, outputPath);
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
			addPath(targets, target);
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
			addPath(targets, cleaned);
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
					addPath(targets, cleaned);
					addRecursivePath(targets, cleaned);
				}
			}
			if (!plan.dryRun && plan.operands.length >= 2) {
				const destination = plan.operands.at(-1) ?? "";
				if (hasUnresolvedShellExpansion(destination)) targets.unresolved = true;
				const cleanedDestination = cleanShellWord(destination);
				if (!cleanedDestination) targets.unknown = true;
				else {
					addPath(targets, cleanedDestination);
					addRecursivePath(targets, cleanedDestination);
				}
				if (plan.removeSourceFiles) {
					for (const source of plan.operands.slice(0, -1)) {
						if (hasUnresolvedShellExpansion(source)) targets.unresolved = true;
						const cleanedSource = cleanShellWord(source);
						if (!cleanedSource) targets.unknown = true;
						else {
							addPath(targets, cleanedSource);
							addRecursivePath(targets, cleanedSource);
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
			addAliasSource(targets, cleaned);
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
			addPath(targets, cleaned);
			if (recursiveRemoval) addRecursivePath(targets, cleaned);
			extractedTarget = true;
		}
		// A recognized mutator with no attributable operand is not a safe no-op:
		// quote masking, unsupported expansions, and option-only invocations all
		// fail closed rather than allowing a targetless mutation through planning.
		if (!extractedTarget) targets.unknown = true;
	}
	collectFindMutationWrites(heredoc.masked, targets, depth, perlStartupConfigured, pythonStartupRisk);
	collectArchiveExtractionWrites(heredoc.masked, targets);
	collectDownloaderWrites(heredoc.masked, targets);
	// `sed w file` and `s///w file` write without `-i`. `awk 'print > "file"'`
	// writes inside the program, which is not a shell redirection.
	collectInterpreterOneLinerWrites(heredoc.masked, targets, depth, perlStartupConfigured, pythonStartupRisk);
	collectSedScriptWrites(heredoc.masked, targets);
	collectAwkProgramWrites(heredoc.masked, targets);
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
	const quote = trimmed[0];
	if ((quote !== "'" && quote !== '"') || trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) return null;
	const body = trimmed.slice(1, -1);
	return /[\\\n${]/.test(body) || body.includes(quote) ? null : body;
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
	while (cursor < code.length) {
		const character = code[cursor];
		if (character === "(") depth += 1;
		else if ((character === "," || character === ")") && depth === 0) break;
		else if (character === ")") depth -= 1;
		else if (character === "'" || character === '"') {
			const quote = character;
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

/**
 * `tarfile.open()` modes are `[access][:|compression]`, so the `x` in `r:xz`
 * is a compression suffix, not exclusive-create mode. Parse the access prefix
 * separately and fail closed on malformed or unknown access modes.
 */
function tarfileModeWrites(raw: string | undefined): boolean | null {
	if (raw === undefined) return false;
	const literal = simpleLiteral(raw);
	if (literal === null) return null;
	const separator = literal.search(/[:|]/);
	const access = separator < 0 ? literal : literal.slice(0, separator);
	if (separator >= 0 && /[:|]/.test(literal.slice(separator + 1))) return null;
	if (access === "") return separator >= 0 ? false : null;
	if (!/^[rwxa]\+?$/.test(access)) return null;
	return /[wax+]/.test(access);
}

const PY_OS_MUTATORS = new Set(
	"remove unlink rename replace rmtree move copy copy2 copyfile symlink link mkdir makedirs rmdir truncate open fdopen dup2 dup3".split(
		" ",
	),
);
/** Descriptor-level mutators whose numeric arguments are never filesystem targets. */
const PY_OS_UNKNOWN_MUTATORS = new Set("dup2 dup3".split(" "));
/** Copy and rename write the destination, not only the source. */
const TWO_ARG_MUTATORS = new Set(
	"rename replace move copy copy2 copyfile symlink link renameSync copyFileSync".split(" "),
);
const JS_FS_MUTATORS = new Set(
	"writeFileSync writeFile appendFileSync appendFile rmSync unlinkSync renameSync copyFileSync mkdirSync openSync".split(
		" ",
	),
);
/** pathlib methods that mutate the receiver path or its parent entry. */
const PYTHON_PATH_MUTATING_METHODS = new Set(
	"unlink rmdir mkdir chmod lchmod rename symlink_to hardlink_to".split(" "),
);

function nextCallArg(code: string, end: number): { raw: string; end: number } | null {
	let cursor = end;
	while (/\s/.test(code[cursor] ?? "")) cursor += 1;
	if (code[cursor] !== ",") return null;
	return readArg(code, cursor + 1);
}

function openModeWrites(
	code: string,
	first: { raw: string; end: number },
	omittedWrites = false,
	tarfile = false,
): boolean | null {
	let cursor = first.end;
	let positionalIndex = 1;
	let mode: string | undefined;
	let unknownMode = false;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] !== ",") break;
		const argument = readArg(code, cursor + 1);
		if (!argument) break;
		const raw = argument.raw.trim();
		if (raw.startsWith("*") || raw.startsWith("**")) {
			unknownMode = true;
		} else {
			const keyword = /^([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(raw);
			if (keyword?.[1] === "mode") {
				if (mode !== undefined) unknownMode = true;
				else mode = keyword[2];
			} else if (!keyword && positionalIndex === 1) {
				if (mode !== undefined) unknownMode = true;
				else mode = raw;
			}
		}
		positionalIndex += 1;
		cursor = argument.end;
	}
	if (unknownMode) return null;
	return mode === undefined ? omittedWrites : tarfile ? tarfileModeWrites(mode) : modeWrites(mode);
}

/** `os.fdopen(fd, mode="r", ...)` opens a descriptor; only its mode decides writes. */
function fdopenModeWrites(code: string, argAt: number): boolean | null {
	let cursor = argAt;
	let positionalIndex = 0;
	let mode: string | undefined;
	let modeSeen = false;
	let unknownMode = false;
	let sawArgument = false;
	while (cursor < code.length) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ")") break;
		const argument = readArg(code, cursor);
		if (!argument) return null;
		sawArgument = true;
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
			} else if (!keyword) {
				if (positionalIndex === 1) {
					if (modeSeen) unknownMode = true;
					else {
						mode = raw;
						modeSeen = true;
					}
				}
				positionalIndex += 1;
			}
		}
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") cursor += 1;
		else if (code[cursor] !== ")") return null;
	}
	if (!sawArgument) return null;
	if (unknownMode) return null;
	return modeWrites(mode);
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

function literalWrite(targets: ExtractedTargets, raw: string | undefined, write: boolean | null): void {
	if (write === false) return;
	targets.explicitMutation = true;
	const literal = raw === undefined ? null : simpleLiteral(raw);
	if (write === null || literal === null || literal.length === 0) {
		targets.unknown = true;
		return;
	}
	addPath(targets, literal);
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

/** pathlib keeps the last absolute segment. A non-literal segment is an unresolved receiver. */
function literalPathReceiver(parts: string[]): string | null {
	if (parts.length === 0) return ".";
	let joined = "";
	for (const part of parts) {
		const literal = simpleLiteral(part);
		if (literal === null) return null;
		if (path.isAbsolute(literal)) joined = literal;
		else joined = joined ? path.join(joined, literal) : literal;
	}
	return joined.length === 0 ? "." : joined;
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

type PythonFileImportModule =
	| "os"
	| "shutil"
	| "pathlib"
	| "zipfile"
	| "io"
	| "logging"
	| "codecs"
	| "gzip"
	| "bz2"
	| "lzma"
	| "tarfile";

const PYTHON_FILE_OPEN_MODULES = new Set<PythonFileImportModule>(["io", "codecs", "gzip", "bz2", "lzma", "tarfile"]);

interface PythonFileAliasReference {
	module: PythonFileImportModule;
	name: string;
}

interface PythonFileImportAliases {
	direct: Map<string, PythonFileAliasReference[]>;
	modules: Map<string, PythonFileImportModule>;
	star: Set<PythonFileImportModule>;
}

const PYTHON_FILE_STREAM_HANDLERS = new Set([
	"FileHandler",
	"WatchedFileHandler",
	"RotatingFileHandler",
	"TimedRotatingFileHandler",
]);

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
	sanitized = collapsePythonReferenceParens(sanitized.replace(/\\\r?\n/g, " "));
	const direct = new Map<string, PythonFileAliasReference[]>();
	const modules = new Map<string, PythonFileImportModule>();
	const star = new Set<PythonFileImportModule>();
	const known = (value: string): PythonFileImportModule | undefined => {
		// CPython exposes both io and its C implementation `_io`; POSIX filesystem
		// primitives likewise live under `posix` as well as `os`.
		const normalized =
			value === "posix" ? "os" : value === "_io" ? "io" : value === "logging.handlers" ? "logging" : value;
		return normalized === "os" ||
			normalized === "shutil" ||
			normalized === "pathlib" ||
			normalized === "zipfile" ||
			normalized === "io" ||
			normalized === "logging" ||
			normalized === "codecs" ||
			normalized === "gzip" ||
			normalized === "bz2" ||
			normalized === "lzma" ||
			normalized === "tarfile"
			? normalized
			: undefined;
	};
	const addReference = (target: string, reference: PythonFileAliasReference): boolean => {
		const current = direct.get(target) ?? [];
		if (current.some(item => item.module === reference.module && item.name === reference.name)) return false;
		direct.set(target, [...current, reference]);
		return true;
	};
	for (const statement of sanitized.matchAll(/(?:^|[;\n:])\s*import\s+([^\n;]+)/g)) {
		for (const item of (statement[1] ?? "").split(",")) {
			const match = /^\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(item);
			const module = match ? known(match[1] ?? "") : undefined;
			if (!match || !module) continue;
			const importedName = match[1]!;
			const alias = match[2] ?? (importedName.includes(".") ? importedName.split(".")[0]! : importedName);
			modules.set(alias, module);
		}
	}
	for (const statement of sanitized.matchAll(
		/(?:^|[;\n:])\s*from\s+(os|posix|shutil|pathlib|zipfile|_?io|logging(?:\.handlers)?|codecs|gzip|bz2|lzma|tarfile)\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g,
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
			addReference(match[2] ?? imported, { module, name: imported });
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const statement of sanitized.matchAll(
			/(?:^|[;\n:])[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n;]+?)?[ \t]*=(?![=>])[ \t]*([A-Za-z_]\w*)(?:[ \t]*\.[ \t]*([A-Za-z_]\w*))?[ \t]*(?=[;\n\r]|$)/g,
		)) {
			const target = statement[1]!;
			const sourceRoot = statement[2]!;
			const sourceAttr = statement[3];
			const references: PythonFileAliasReference[] = [];
			if (sourceAttr) {
				if (
					sourceAttr === "ZipFile" &&
					(sourceRoot === "zipfile" || modules.get(sourceRoot) === "zipfile" || star.has("zipfile"))
				) {
					references.push({ module: "zipfile", name: "ZipFile" });
				} else if (
					sourceAttr === "open" &&
					(sourceRoot === "io" ||
						sourceRoot === "_io" ||
						modules.get(sourceRoot) === "io" ||
						(sourceRoot !== "io" &&
							PYTHON_FILE_OPEN_MODULES.has(modules.get(sourceRoot) ?? (sourceRoot as PythonFileImportModule))) ||
						star.has("io"))
				) {
					const module =
						(sourceRoot === "io" || sourceRoot === "_io" ? "io" : modules.get(sourceRoot)) ??
						(sourceRoot as PythonFileImportModule);
					references.push({ module, name: "open" });
				} else if (
					sourceAttr === "FileIO" &&
					(sourceRoot === "io" || sourceRoot === "_io" || modules.get(sourceRoot) === "io" || star.has("io"))
				) {
					references.push({ module: "io", name: "FileIO" });
				} else if (
					PYTHON_FILE_STREAM_HANDLERS.has(sourceAttr) &&
					(sourceRoot === "logging" || modules.get(sourceRoot) === "logging" || star.has("logging"))
				) {
					references.push({ module: "logging", name: sourceAttr });
				} else if (
					sourceAttr === "basicConfig" &&
					(sourceRoot === "logging" || modules.get(sourceRoot) === "logging" || star.has("logging"))
				) {
					references.push({ module: "logging", name: "basicConfig" });
				}
			} else if (sourceRoot === "ZipFile") {
				references.push({ module: "zipfile", name: "ZipFile" });
			} else if (sourceRoot === "open" || sourceRoot === "FileIO") {
				references.push({ module: "io", name: sourceRoot });
			} else {
				references.push(...(direct.get(sourceRoot) ?? []));
			}
			for (const reference of references) {
				if (addReference(target, reference)) changed = true;
			}
		}
	}
	return { direct, modules, star };
}

/**
 * `logging.basicConfig(filename=..., filemode=...)` creates a FileHandler without a
 * constructor call. Default `filemode="a"` opens a writable stream; only explicit
 * read modes avoid mutation, while dynamic or malformed modes fail closed.
 */
function loggingBasicConfigModeWrites(raw: string | undefined): boolean | null {
	if (raw === undefined) return true;
	const literal = simpleLiteral(raw);
	if (literal === null) return null;
	if (/[wxa+]/.test(literal)) return true;
	if (/^r[bt]?$/.test(literal)) return false;
	return null;
}

function readLoggingBasicConfigArgument(code: string, index: number): { raw: string; end: number } | null {
	let cursor = index;
	while (/\s/.test(code[cursor] ?? "")) cursor += 1;
	if (cursor >= code.length || code[cursor] === ")") return null;
	const start = cursor;
	let depth = 0;
	while (cursor < code.length) {
		const next = skipNoise(code, cursor, "py");
		if (next !== cursor) {
			cursor = next;
			continue;
		}
		const character = code[cursor] ?? "";
		if (character === "(" || character === "[" || character === "{") depth += 1;
		else if (character === ")" || character === "]" || character === "}") {
			if (depth === 0) {
				if (character !== ")") return null;
				break;
			}
			depth -= 1;
		} else if (character === "," && depth === 0) break;
		cursor += 1;
	}
	const raw = code.slice(start, cursor).trim();
	return raw.length > 0 ? { raw, end: cursor } : null;
}

const PYTHON_FALSEY_LITERAL_TOKENS = new Set(["None", "False"]);
const PYTHON_EMPTY_STRING_LITERAL_RE = /^(?:[rRuUbBfF]{0,2})(?:''''''|""""""|''|"")$/;
const PYTHON_ZERO_LITERAL_RE =
	/^(?:[+-]?0+(?:_?0)*(?:\.0*(?:_?0)*)?(?:[eE][+-]?0+(?:_?0)*)?[jJ]?|0[bB]_?0+|0[oO]_?0+|0[xX]_?0+)$/;

/** Python logging treats any falsey `filename` like an omitted one (console-only handler). */
function isKnownFalseyPythonLiteral(raw: string): boolean {
	const trimmed = raw.trim();
	return (
		PYTHON_FALSEY_LITERAL_TOKENS.has(trimmed) ||
		PYTHON_EMPTY_STRING_LITERAL_RE.test(trimmed) ||
		PYTHON_ZERO_LITERAL_RE.test(trimmed)
	);
}

/** `undefined` means no file handler; `null` means the destination cannot be classified. */
function loggingBasicConfigTarget(
	code: string,
	argAt: number,
): { raw: string; writes: boolean | null } | null | undefined {
	let cursor = argAt;
	let filenameRaw: string | undefined;
	let filemodeRaw: string | undefined;
	let hasFilename = false;
	let hasFilemode = false;
	let unclassifiable = false;
	for (;;) {
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (cursor >= code.length) return null;
		if (code[cursor] === ")") break;
		const argument = readLoggingBasicConfigArgument(code, cursor);
		if (!argument) return null;
		const raw = argument.raw.trim();
		if (raw.startsWith("*")) {
			unclassifiable = true;
		} else {
			const keyword = /^([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(raw);
			if (!keyword) unclassifiable = true;
			else if (keyword[1] === "filename") {
				if (hasFilename) unclassifiable = true;
				else {
					hasFilename = true;
					filenameRaw = keyword[2];
				}
			} else if (keyword[1] === "filemode") {
				if (hasFilemode) unclassifiable = true;
				else {
					hasFilemode = true;
					filemodeRaw = keyword[2];
				}
			}
		}
		cursor = argument.end;
		while (/\s/.test(code[cursor] ?? "")) cursor += 1;
		if (code[cursor] === ",") {
			cursor += 1;
			continue;
		}
		if (code[cursor] === ")") break;
		return null;
	}
	if (unclassifiable) return null;
	if (!hasFilename || isKnownFalseyPythonLiteral(filenameRaw ?? "")) return undefined;
	return { raw: filenameRaw ?? "", writes: loggingBasicConfigModeWrites(filemodeRaw) };
}

/** Calls inside strings or comments are skipped. A non-literal write path fails closed. */
function scanInterpreterWritesInto(inputCode: string, language: "py" | "js", targets: ExtractedTargets): void {
	const code = language === "py" ? collapsePythonReferenceParens(inputCode) : inputCode;
	if (language === "py") {
		const provenance = pythonOutputStreamProvenance(code);
		if (provenance.compromised || (provenance.sysShadowed && provenance.outputWrite)) {
			targets.explicitMutation = true;
			targets.unknown = true;
			return;
		}
	}
	let index = 0;
	const recognizedPathMethodIndexes = new Set<number>();
	const pythonAliases = language === "py" ? collectPythonFileImportAliases(code) : undefined;
	while (index < code.length) {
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
			(PYTHON_DYNAMIC_EXECUTION_IDENTIFIER_RE.test(name) || PYTHON_SYS_MODULES_RE.test(code.slice(index)))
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
				const writes = name === "open" ? pathlibOpenModeWrites(code, receiverDot) : true;
				if (writes !== false) {
					targets.explicitMutation = true;
					targets.unknown = true;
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
		if (code[cursor] === ".") {
			const methodAt = skipCallGap(code, cursor + 1);
			const dot = /^\w+/.exec(code.slice(methodAt));
			dotted = dot?.[0] ?? "";
			cursor = methodAt + dotted.length;
		}
		const paren = /^\s*\(/.exec(code.slice(cursor));
		const directReferences = language === "py" && dotted === "" ? (pythonAliases?.direct.get(name) ?? []) : [];
		const importedModule = language === "py" ? pythonAliases?.modules.get(name) : undefined;
		const helper =
			dotted === "" &&
			(directReferences.length > 0
				? directReferences.some(ref => ref.name === "write" || ref.name === "append")
				: name === "write" || name === "append");
		const openCall =
			language === "py"
				? (name === "open" && dotted === "") ||
					(name === "FileIO" && dotted === "") ||
					directReferences.some(
						ref =>
							(ref.module === "io" && (ref.name === "open" || ref.name === "FileIO")) ||
							(PYTHON_FILE_OPEN_MODULES.has(ref.module) && ref.name === "open"),
					) ||
					((dotted === "open" || dotted === "FileIO") &&
						(name === "io" ||
							name === "_io" ||
							(importedModule !== undefined &&
								(PYTHON_FILE_OPEN_MODULES.has(importedModule) || importedModule === "io")) ||
							(dotted === "open" && PYTHON_FILE_OPEN_MODULES.has(name as PythonFileImportModule)) ||
							[...PYTHON_FILE_OPEN_MODULES].some(module => pythonAliases?.star.has(module))))
				: name === "openSync";
		const pathCtor =
			(dotted === "" &&
				(name === "Path" || directReferences.some(ref => ref.module === "pathlib" && ref.name === "Path"))) ||
			(language === "py" && dotted === "Path" && (name === "pathlib" || importedModule === "pathlib"));
		const zipFileCtor =
			language === "py" &&
			((dotted === "" &&
				(name === "ZipFile" || directReferences.some(ref => ref.module === "zipfile" && ref.name === "ZipFile"))) ||
				(dotted === "ZipFile" &&
					(name === "zipfile" || importedModule === "zipfile" || (pythonAliases?.star.has("zipfile") ?? false))));
		const tarfileOpenCall =
			language === "py" &&
			((dotted === "" &&
				(directReferences.some(ref => ref.module === "tarfile" && ref.name === "open") ||
					(name === "open" && directReferences.length === 0 && (pythonAliases?.star.has("tarfile") ?? false)))) ||
				(dotted === "open" &&
					(name === "tarfile" || importedModule === "tarfile" || (pythonAliases?.star.has("tarfile") ?? false))));
		const fileHandlerCtor =
			language === "py" &&
			((dotted === "" &&
				(PYTHON_FILE_STREAM_HANDLERS.has(name) ||
					directReferences.some(ref => ref.module === "logging" && PYTHON_FILE_STREAM_HANDLERS.has(ref.name)))) ||
				(PYTHON_FILE_STREAM_HANDLERS.has(dotted) &&
					(name === "logging" || importedModule === "logging" || (pythonAliases?.star.has("logging") ?? false))));
		const loggingBasicConfigCall =
			language === "py" &&
			((dotted === "basicConfig" &&
				(name === "logging" || importedModule === "logging" || (pythonAliases?.star.has("logging") ?? false))) ||
				(dotted === "" &&
					previous !== "." &&
					(directReferences.some(ref => ref.module === "logging" && ref.name === "basicConfig") ||
						(name === "basicConfig" && (pythonAliases?.star.has("logging") ?? false)))));
		const moduleName =
			importedModule === "os" || importedModule === "shutil"
				? importedModule
				: name === "os" || name === "shutil"
					? (name as "os" | "shutil")
					: undefined;
		const starMutator =
			dotted === "" &&
			((pythonAliases?.star.has("os") ?? false) || (pythonAliases?.star.has("shutil") ?? false)) &&
			PY_OS_MUTATORS.has(name);
		const osCall =
			language === "py" &&
			(directReferences.some(
				ref => (ref.module === "os" || ref.module === "shutil") && PY_OS_MUTATORS.has(ref.name),
			) ||
				(directReferences.length === 0 && moduleName !== undefined && PY_OS_MUTATORS.has(dotted)) ||
				starMutator);
		const osMutatorName =
			language === "py" && osCall
				? dotted !== ""
					? dotted
					: (directReferences.find(
							ref => (ref.module === "os" || ref.module === "shutil") && PY_OS_MUTATORS.has(ref.name),
						)?.name ?? (starMutator ? name : undefined))
				: undefined;
		const jsCall =
			language === "js" && ((JS_FS_MUTATORS.has(name) && dotted === "") || (name === "Bun" && dotted === "write"));
		if (
			!paren ||
			(!helper &&
				!openCall &&
				!pathCtor &&
				!zipFileCtor &&
				!fileHandlerCtor &&
				!loggingBasicConfigCall &&
				!osCall &&
				!jsCall)
		) {
			index += name.length;
			continue;
		}
		if (language === "py" && osCall && osMutatorName === "fdopen") {
			const writes = fdopenModeWrites(code, cursor + paren[0].length);
			if (writes !== false) {
				targets.explicitMutation = true;
				targets.unknown = true;
			}
			index += name.length;
			continue;
		}
		if (language === "py" && osCall && osMutatorName !== undefined && PY_OS_UNKNOWN_MUTATORS.has(osMutatorName)) {
			targets.explicitMutation = true;
			targets.unknown = true;
			index += name.length;
			continue;
		}
		const argAt = cursor + paren[0].length;
		if (loggingBasicConfigCall) {
			const basicConfig = loggingBasicConfigTarget(code, argAt);
			if (basicConfig === null) {
				targets.explicitMutation = true;
				targets.unknown = true;
			} else if (basicConfig !== undefined) {
				literalWrite(targets, basicConfig.raw, basicConfig.writes);
			}
			index += name.length;
			continue;
		}
		const first = readArg(code, argAt);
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
					const receiver = literalPathReceiver(ctor.parts);
					if (writes === null || receiver === null || receiver.length === 0) targets.unknown = true;
					else addPath(targets, receiver);
					if (method[1] === "rename" || method[1] === "replace") {
						const callAt = ctor.after + method[0].indexOf("(");
						const destination = readArg(code, callAt + 1);
						if (!destination) targets.unknown = true;
						else literalWrite(targets, destination.raw, true);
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
			literalWrite(targets, undefined, null);
			index = Math.max(argAt, index + 1);
			continue;
		}
		if (openCall || zipFileCtor || fileHandlerCtor) {
			literalWrite(targets, first.raw, openModeWrites(code, first, fileHandlerCtor, tarfileOpenCall));
			index = Math.max(first.end, index + 1);
			continue;
		}
		literalWrite(targets, first.raw, true);
		let end = first.end;
		const twoArgMutator =
			dotted !== ""
				? TWO_ARG_MUTATORS.has(dotted)
				: directReferences.length > 0
					? directReferences.some(ref => TWO_ARG_MUTATORS.has(ref.name))
					: TWO_ARG_MUTATORS.has(name);
		if (twoArgMutator) {
			const second = nextCallArg(code, first.end);
			if (!second) literalWrite(targets, undefined, null);
			else {
				literalWrite(targets, second.raw, true);
				end = second.end;
			}
		}
		index = Math.max(end, index + 1);
	}
}

function scanInterpreterWrites(inputCode: string, language: "py" | "js", targets: ExtractedTargets): boolean {
	const local: ExtractedTargets = { paths: [], unknown: false };
	scanInterpreterWritesInto(inputCode, language, local);
	mergeExtractedTargets(targets, local);
	return local.explicitMutation === true || local.unknown === true;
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
		scanInterpreterWrites(record.code, "py", targets);
		collectPythonSystemWrites(
			record.code,
			targets,
			0,
			false,
			pythonStartupRiskFromEnv(process.env as Record<string, unknown>),
		);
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
			scanInterpreterWrites(cellRecord.code, "py", targets);
			collectPythonSystemWrites(
				cellRecord.code,
				targets,
				0,
				false,
				pythonStartupRiskFromEnv(process.env as Record<string, unknown>),
			);
		} else if (cellRecord.language === "js") {
			scanInterpreterWrites(cellRecord.code, "js", targets);
			if (interpreterCodeContainsWriteApi(cellRecord.code, "js")) {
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

function extractTargets(tool: ToolWithEditMode, args: unknown): ExtractedTargets {
	if (tool.name === "write") return extractWriteTargets(args);
	if (tool.name === "ast_edit") return extractAstEditTargets(args);
	if (tool.name === "edit") return extractEditTargets(args, tool);
	if (tool.name === "bash") return extractBashTargets(args);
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

async function hasBlockedGjcAliasSource(cwd: string, targets: ExtractedTargets): Promise<boolean> {
	for (const rawPath of targets.aliasSources ?? []) {
		if (await isBlockedGjcPath(cwd, rawPath)) return true;
	}
	return false;
}

async function hasBlockedGjcTarget(cwd: string, targets: ExtractedTargets): Promise<boolean> {
	for (const rawPath of targets.paths) {
		if (await isBlockedGjcPath(cwd, rawPath)) return true;
	}
	for (const rawPath of targets.recursivePaths ?? []) {
		if (await recursivePathCanReachBlockedGjc(cwd, rawPath)) return true;
	}
	return hasBlockedGjcAliasSource(cwd, targets);
}

function allTargetsAllowlisted(cwd: string, targets: ExtractedTargets, sessionId?: string | null): boolean {
	return (
		!targets.unknown &&
		targets.paths.length > 0 &&
		targets.paths.every(rawPath => isAllowlistedPath(cwd, rawPath, sessionId))
	);
}

function hasActiveWorkflowMode(context: WorkflowGuardContext): boolean {
	if (listActiveSkills(context.activeState).length > 0) return true;
	for (const state of context.modeStates.values()) {
		if (state?.active === true) return true;
	}
	return false;
}

async function hasOpaqueFileBackedInterpreter(cwd: string, operands: readonly string[]): Promise<boolean> {
	for (const operand of operands) {
		if (shellWordHasExpansion(operand) || hasUnquotedGlobCharacters(operand)) return true;
		const cleaned = cleanShellWord(operand);
		if (!cleaned || cleaned === "-") return true;
		try {
			if ((await fs.stat(path.resolve(cwd, cleaned))).isFile()) return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return true;
		}
	}
	return false;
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
	// Always-on `.gjc/**` runtime-owned block (except `.gjc/skills/<name>/**`), ahead of forceOverride.
	// A deferred ast_edit apply must not reach `.gjc/**` either.
	if (await hasBlockedGjcTarget(input.cwd, targets)) {
		const stateSkill = firstBlockedWorkflowStateSkill(input.cwd, targets);
		const command = stateSkill ? sanctionedWorkflowStateCommand(stateSkill) : "gjc <workflow-command>";
		throw new ToolError(`${WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE}\nUse: ${command}`);
	}
	if (input.forceOverride) return;
	const guardContext =
		input.guardContext ??
		(await readWorkflowGuardContext(input.cwd, { sessionId: input.sessionId, threadId: input.threadId }));
	const planning = await getActivePlanningSkill(input.cwd, input.sessionId, input.threadId, guardContext);

	if (!planning) return;
	const message = planningPhaseBlockMessage(planning.skill);
	if (input.rawPaths.length === 0) throw new ToolError(message);
	const blocked = await planningBlockedTargets(input.cwd, targets, guardContext.sessionId);
	if (blocked.length > 0) throw new ToolError(message);
}

export async function getWorkflowMutationDecision(
	input: WorkflowMutationGuardInput,
): Promise<WorkflowMutationDecision> {
	if (!BLOCKED_TOOL_NAMES.has(input.tool.name)) return { blocked: false, targets: [] };
	const targets = extractTargets(input.tool, input.args);
	if (input.tool.name === "bash") {
		const command = safeString(getRecord(input.args)?.command);
		if (command.trim()) {
			const heredoc = maskHeredocBodies(command);
			const scanned = maskQuotedSpans(heredoc.masked);
			await collectPatchApplicationWrites(command, scanned.dequoted, scanned.masked, input.cwd, targets);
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
					input.cwd,
					targets,
				);
			}
		}
	}
	if (
		input.tool.name !== "bash" &&
		input.enforceWorkflowState !== false &&
		(await hasBlockedGjcTarget(input.cwd, targets))
	) {
		const stateSkill = firstBlockedWorkflowStateSkill(input.cwd, targets);
		const command = stateSkill ? sanctionedWorkflowStateCommand(stateSkill) : "gjc <workflow-command>";
		return {
			blocked: true,
			message: `${WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE}\nUse: ${command}`,
			targets: targets.paths,
			reason: stateSkill ? "workflow-state-target" : "gjc-target",
			command,
		};
	}
	const guardContext =
		input.guardContext ??
		(await readWorkflowGuardContext(input.cwd, { sessionId: input.sessionId, threadId: input.threadId }));
	const planning = await getActivePlanningSkill(input.cwd, input.sessionId, input.threadId, guardContext);
	if (
		input.tool.name === "bash" &&
		targets.fileBackedInterpreters?.length &&
		(planning !== null || hasActiveWorkflowMode(guardContext)) &&
		(await hasOpaqueFileBackedInterpreter(input.cwd, targets.fileBackedInterpreters))
	) {
		targets.explicitMutation = true;
		targets.unknown = true;
	}
	if (!planning) {
		// Bash is a compound command list and python/eval run arbitrary code, but their
		// recognized writes to runtime-owned `.gjc/**` paths still bypass the planning
		// phase guard outside a planning posture (notably during Ultragoal execution),
		// where they could forge state such as the persistent Ultragoal cancellation
		// marker. Unresolved, variable-expanded, or dynamically computed destinations
		// fail closed because their runtime path cannot be verified outside runtime-owned
		// state. `github` is not a filesystem path mutation, so its non-path
		// `explicitMutation` marker is excluded.
		if (input.tool.name !== "github" && input.enforceWorkflowState !== false) {
			const blockedGjcTarget = input.tool.name === "bash" ? await hasBlockedGjcTarget(input.cwd, targets) : false;
			const unresolvedMutation = targets.explicitMutation && (targets.unresolved || targets.unknown);
			if (blockedGjcTarget || unresolvedMutation) {
				const stateSkill = firstBlockedWorkflowStateSkill(input.cwd, targets);
				const command = stateSkill ? sanctionedWorkflowStateCommand(stateSkill) : "gjc <workflow-command>";
				const message =
					unresolvedMutation && !blockedGjcTarget
						? `${WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE}\nMutation destinations with unresolved, variable-expanded, or dynamically computed paths are blocked because they cannot be verified outside runtime-owned \`.gjc/**\` state. Use a literal path or the sanctioned \`gjc\` CLI.`
						: `${WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE}\nUse: ${command}`;
				return {
					blocked: true,
					message,
					targets: targets.paths,
					reason: stateSkill
						? "workflow-state-target"
						: targets.unresolved && !blockedGjcTarget
							? "unresolved-target"
							: unresolvedMutation && !blockedGjcTarget
								? "unknown-target"
								: "gjc-target",
					command,
				};
			}
		}
		return { blocked: false, targets: [] };
	}
	if (input.forceOverride) return { blocked: false, targets: [] };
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
		AUTORESEARCH_HARNESS_FILE_TOOL_NAMES.has(input.tool.name) &&
		targets.paths.length > 0 &&
		!targets.unknown &&
		targets.paths.every(p => isAutoresearchAuthorizedResearchPath(input.cwd, p)) &&
		(await Promise.all(targets.paths.map(p => hasUnsharedFileTarget(input.cwd, p)))).every(Boolean)
	) {
		return { blocked: false, targets: targets.paths };
	}
	if (input.tool.name === "bash" && (await hasBlockedGjcAliasSource(input.cwd, targets))) {
		const stateSkill = firstBlockedWorkflowStateSkill(input.cwd, targets);
		const command = stateSkill ? sanctionedWorkflowStateCommand(stateSkill) : "gjc <workflow-command>";
		return {
			blocked: true,
			message: `${WORKFLOW_STATE_MUTATION_BLOCK_MESSAGE}\nUse: ${command}`,
			targets: targets.aliasSources ?? targets.paths,
			reason: stateSkill ? "workflow-state-target" : "gjc-target",
			command,
		};
	}
	const message = planningPhaseBlockMessage(planning.skill);
	if (targets.explicitMutation && targets.unresolved) {
		return {
			blocked: true,
			message,
			targets: targets.paths,
			reason: "unresolved-target",
		};
	}
	// Bash during a planning phase blocks only when a filesystem mutation was
	// actually recognized. Inspection, reads, and CLI invocations the scanner does
	// not model stay usable; other tools keep failing closed on unknown targets.
	if (targets.unknown && (input.tool.name !== "bash" || targets.explicitMutation)) {
		return {
			blocked: true,
			message,
			targets: targets.paths,
			reason: "unknown-target",
		};
	}
	// Neutral temp scratch (outside the project tree) stays writable so agents can
	// stage artifacts and feed their path to the sanctioned `gjc ... --write` CLIs.
	// Read-only / `gjc` bash extract no targets and fall through to allowed here.
	const blockedTargets = await planningBlockedTargets(input.cwd, targets, guardContext.sessionId);
	if (blockedTargets.length === 0) {
		return { blocked: false, targets: targets.paths };
	}
	return {
		blocked: true,
		message,
		targets: targets.paths,
		reason: allTargetsAllowlisted(input.cwd, targets, guardContext.sessionId)
			? "handoff-artifact-tool-target"
			: "phase-boundary",
	};
}

export async function assertWorkflowMutationAllowed(input: WorkflowMutationGuardInput): Promise<void> {
	const decision = await getWorkflowMutationDecision(input);
	if (decision.blocked) throw new ToolError(decision.message ?? DEEP_INTERVIEW_MUTATION_BLOCK_MESSAGE);
}
