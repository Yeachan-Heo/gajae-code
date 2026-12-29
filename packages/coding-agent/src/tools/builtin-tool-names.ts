/**
 * Pure zero-dependency static list of built-in tool names.
 *
 * Kept separate from `./descriptors` so CLI argument parsing (`cli/args.ts`)
 * validates `--tools` without pulling the full tool catalog and descriptor
 * graph into the startup path. `test/wave2-startup-isolation.test.ts` asserts
 * that this list stays in exact sync with `Object.keys(BUILTIN_TOOLS)`.
 */
const ALL_BUILTIN_TOOL_NAMES = [
	"read",
	"bash",
	"edit",
	"ast_grep",
	"ast_edit",
	"render_mermaid",
	"ask",
	"debug",
	"bisect",
	"eval",
	"python",
	"calc",
	"ssh",
	"github",
	"find",
	"search",
	"lsp",
	"browser",
	"computer",
	"checkpoint",
	"rewind",
	"task",
	"subagent",
	"subsession",
	"job",
	"monitor",
	"cron",
	"recipe",
	"irc",
	"todo_write",
	"web_search",
	"search_tool_bm25",
	"skill_discovery",
	"telegram_send",
	"write",
	"skill",
	"goal",
	"move_session",
	"report_issue",
	"video_read",
] as const;

export type BuiltinToolName = (typeof ALL_BUILTIN_TOOL_NAMES)[number];

/** Built-in tool names loadable on this host (matches `Object.keys(BUILTIN_TOOLS)`). */
export const BUILTIN_TOOL_NAMES: readonly BuiltinToolName[] = ALL_BUILTIN_TOOL_NAMES.filter(
	name => name !== "computer" || process.platform !== "win32",
);

export const BUILTIN_TOOL_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);
