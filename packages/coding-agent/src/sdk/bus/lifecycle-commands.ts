/**
 * Paired-chat /session_* command grammar (G009).
 *
 * Pure parser + shared target validator for the Telegram session-lifecycle
 * commands. The daemon parses an inbound paired-chat message here, then attaches
 * transport identity (chatId/updateId/token/requestId) and routes the resulting
 * frame to the orchestrator. Keeping this pure makes the grammar, the MVP
 * prompt-rejection, and target validation unit-testable without the daemon.
 *
 * MVP scope: an initial prompt (`-- <prompt>`) is REJECTED with usage text — no
 * prompt text ever enters a frame, audit, log, or response until daemon-owned
 * 0600 prompt refs are designed.
 */
import * as os from "node:os";
import * as path from "node:path";
import type { SessionCloseTarget, SessionCreateTarget, SessionLifecycleResponse, SessionResumeTarget } from "./index";

export type LifecycleCommandVerb = "session_create" | "session_close" | "session_resume";

export interface LifecycleCommandContext {
	chatType?: string;
	botUsername?: string;
	/** Session durably associated with the Telegram topic containing the command. */
	threadSessionId?: string;
}

function normalizeLifecycleCommandToken(token: string, ctx: LifecycleCommandContext = {}): string | undefined {
	const at = token.indexOf("@");
	const command = at === -1 ? token : token.slice(0, at);
	if (!/^\/session_(create|close|resume|recent)\b/.test(command)) return undefined;
	if (at === -1) return ctx.chatType === undefined || ctx.chatType === "private" ? command : undefined;

	const botUsername = ctx.botUsername;
	if (!botUsername || token.slice(at + 1).toLowerCase() !== botUsername.toLowerCase()) return undefined;
	return command;
}

/** A parsed, validated lifecycle command (transport identity added by caller). */
export type ParsedLifecycleCommand =
	| { kind: "create"; target: SessionCreateTarget; modelPreset?: string }
	| { kind: "close"; target: SessionCloseTarget }
	| { kind: "resume"; target: SessionResumeTarget }
	| { kind: "recent"; which: "create" | "resume" | "all" }
	| { kind: "usage"; message: string }
	| { kind: "reject"; reason: "invalid_target" | "prompt_unsupported"; message: string }
	| { kind: "none" };

const USAGE = [
	"Session commands:",
	"/session_create path <dir> [--mpreset <profile>]",
	"/session_create worktree <repo> <branch> [--mpreset <profile>]",
	"/session_create dir <newdir> [--mpreset <profile>]",
	"/session_close <sessionId> (ID optional inside its session thread)",
	"/session_resume <sessionId|prefix> (ID optional inside its session thread)",
	"/session_recent [create|resume]",
].join("\n");

const PATH_HINT = "Use an absolute path or one that starts with ~/.";

function tokenizeLifecycleCommand(value: string): string[] | undefined {
	const tokens: string[] = [];
	let token = "";
	let quote: '"' | "'" | undefined;
	let started = false;
	for (let index = 0; index < value.length; index++) {
		const character = value[index]!;
		if (character === "\\") {
			const next = value[index + 1];
			if (next !== undefined && (next === "\\" || next === '"' || next === "'" || /\s/u.test(next))) {
				token += next;
				index++;
			} else token += character;
			started = true;
			continue;
		}
		if (quote) {
			if (character === quote) quote = undefined;
			else token += character;
			started = true;
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			started = true;
			continue;
		}
		if (/\s/u.test(character)) {
			if (started) {
				tokens.push(token);
				token = "";
				started = false;
			}
			continue;
		}
		token += character;
		started = true;
	}
	if (quote) return undefined;
	if (started) tokens.push(token);
	return tokens;
}

/** True when the text begins with any /session_* token, regardless of addressability. */
export function isLifecycleCommandLikeText(text: string | undefined): boolean {
	if (!text) return false;
	const [token] = text.trim().split(/\s+/, 1);
	if (!token) return false;
	const at = token.indexOf("@");
	const command = at === -1 ? token : token.slice(0, at);
	return /^\/session_(create|close|resume|recent)\b/.test(command);
}

/** True when the text begins an addressable /session_* command (cheap pre-gate). */
export function isLifecycleCommandText(text: string | undefined, ctx: LifecycleCommandContext = {}): boolean {
	if (!text) return false;
	const [rawCommand] = text.trim().split(/\s+/, 1);
	return normalizeLifecycleCommandToken(rawCommand ?? "", ctx) !== undefined;
}

/** Extract `--mpreset <name>` (or `--mpreset=<name>`) from args, returning remaining positional args. */
function extractModelPreset(args: string[]): { positional: string[]; modelPreset?: string } {
	const positional: string[] = [];
	let modelPreset: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--mpreset" && i + 1 < args.length) {
			modelPreset = args[++i]!;
		} else if (arg.startsWith("--mpreset=")) {
			modelPreset = arg.slice("--mpreset=".length);
		} else {
			positional.push(arg);
		}
	}
	return { positional, modelPreset };
}

/**
 * Parse a paired-chat message into a lifecycle command. Returns `none` for
 * non-lifecycle text, `usage`/`reject` for malformed input (no side effect), or
 * a validated `create`/`close`/`resume`/`recent` intent.
 *
 * The caller MUST have already enforced paired-chat authorization; this function
 * performs grammar + target validation only.
 */
export function parseLifecycleCommand(
	text: string | undefined,
	ctx: LifecycleCommandContext = {},
): ParsedLifecycleCommand {
	const tokens = tokenizeLifecycleCommand((text ?? "").trim());
	if (!tokens) return { kind: "usage", message: USAGE };
	const [rawCommand, ...args] = tokens;
	const raw = (text ?? "").trim();
	const command = normalizeLifecycleCommandToken(rawCommand ?? "", ctx);
	if (command === undefined) return { kind: "none" };

	// MVP: reject any initial-prompt separator outright (no prompt handling yet).
	if (/\s--(\s|$)/.test(raw)) {
		return {
			kind: "reject",
			reason: "prompt_unsupported",
			message: `Initial prompts (\`-- <prompt>\`) are not supported yet. Create the session, then send a normal message in its thread.\n\n${USAGE}`,
		};
	}

	if (command === "/session_recent") {
		const which = args[0];
		if (which === undefined || which === "create" || which === "resume") {
			return { kind: "recent", which: which ?? "all" };
		}
		return { kind: "usage", message: USAGE };
	}

	if (command === "/session_close") {
		if (args.length === 0 && ctx.threadSessionId)
			return { kind: "close", target: { sessionId: ctx.threadSessionId } };
		if (args.length !== 1) return { kind: "usage", message: USAGE };
		const sessionId = args[0]!;
		if (!isSafeIdentifier(sessionId)) {
			return { kind: "reject", reason: "invalid_target", message: `Invalid session id.\n\n${USAGE}` };
		}
		return { kind: "close", target: { sessionId } };
	}

	if (command === "/session_resume") {
		if (args.length === 0 && ctx.threadSessionId)
			return { kind: "resume", target: { sessionIdOrPrefix: ctx.threadSessionId } };
		if (args.length !== 1) return { kind: "usage", message: USAGE };
		const idOrPrefix = args[0]!;
		if (!isSafeIdentifier(idOrPrefix)) {
			return { kind: "reject", reason: "invalid_target", message: `Invalid session id/prefix.\n\n${USAGE}` };
		}
		return { kind: "resume", target: { sessionIdOrPrefix: idOrPrefix } };
	}

	// /session_create <kind> ... [--mpreset <profile>]
	const { positional, modelPreset } = extractModelPreset(args);
	if (modelPreset !== undefined && modelPreset.length === 0)
		return { kind: "reject", reason: "invalid_target", message: `Invalid model preset name.\n\n${USAGE}` };
	const kind = positional[0];
	if (kind === "path") {
		if (positional.length !== 2) return { kind: "usage", message: USAGE };
		const p = normalizeLifecyclePath(positional[1]!);
		if (!p) return { kind: "reject", reason: "invalid_target", message: `Invalid path. ${PATH_HINT}\n\n${USAGE}` };
		return { kind: "create", target: { kind: "existing_path", path: p }, modelPreset };
	}
	if (kind === "dir") {
		if (positional.length !== 2) return { kind: "usage", message: USAGE };
		const p = normalizeLifecyclePath(positional[1]!);
		if (!p) return { kind: "reject", reason: "invalid_target", message: `Invalid dir. ${PATH_HINT}\n\n${USAGE}` };
		return { kind: "create", target: { kind: "plain_dir", path: p }, modelPreset };
	}
	if (kind === "worktree") {
		if (positional.length !== 3) return { kind: "usage", message: USAGE };
		const repo = normalizeLifecyclePath(positional[1]!);
		const branch = positional[2]!;
		if (!repo)
			return { kind: "reject", reason: "invalid_target", message: `Invalid repo path. ${PATH_HINT}\n\n${USAGE}` };
		if (!isSafeBranch(branch)) {
			return { kind: "reject", reason: "invalid_target", message: `Invalid branch name.\n\n${USAGE}` };
		}
		return { kind: "create", target: { kind: "worktree", repo, branch }, modelPreset };
	}
	return { kind: "usage", message: USAGE };
}

/** The canonical usage text (exported for the daemon's help replies). */
export function lifecycleUsage(): string {
	return USAGE;
}

/**
 * Shared target validator reused at the policy/effect boundary (after paired-chat
 * auth, before any side effect). Returns null when valid, or an `invalid_target`
 * reason. The orchestrator remains authoritative; this is a defensive pre-check
 * the parser and any other entry point share.
 */
export function validateLifecycleTarget(
	verb: LifecycleCommandVerb,
	target: SessionCreateTarget | SessionCloseTarget | SessionResumeTarget,
): { ok: true } | { ok: false; reason: "invalid_target"; message: string } {
	const bad = (message: string) => ({ ok: false as const, reason: "invalid_target" as const, message });
	if (verb === "session_create") {
		const t = target as SessionCreateTarget;
		if (t.kind === "existing_path" || t.kind === "plain_dir") {
			return normalizeLifecyclePath(t.path) ? { ok: true } : bad("invalid path");
		}
		if (t.kind === "worktree") {
			if (!normalizeLifecyclePath(t.repo)) return bad("invalid repo path");
			return isSafeBranch(t.branch) ? { ok: true } : bad("invalid branch");
		}
		return bad("unknown create target");
	}
	if (verb === "session_close") {
		const t = target as SessionCloseTarget;
		return isSafeIdentifier(t.sessionId) ? { ok: true } : bad("invalid session id");
	}
	const t = target as SessionResumeTarget;
	return isSafeIdentifier(t.sessionIdOrPrefix) ? { ok: true } : bad("invalid session id/prefix");
}

// --- Safety primitives (defensive; the full-trust paired chat is accepted, but
// we still reject obviously malformed/injection-shaped inputs early). ---

/**
 * The folder `value` names, or undefined. A relative one is refused: the daemon serves every
 * repository from a directory of its own, so there is none the sender could mean.
 */
export function normalizeLifecyclePath(value: string): string | undefined {
	if (!isSafePath(value)) return undefined;
	if (value === "~") return os.homedir() || undefined;
	if (value.startsWith("~/")) {
		const home = os.homedir();
		return home ? `${home}${value.slice(1)}` : undefined;
	}
	return path.isAbsolute(value) ? value : undefined;
}
function isSafeIdentifier(value: string): boolean {
	return /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

function isSafePath(value: string): boolean {
	// Reject empty, shell-metacharacter, or newline-bearing paths: the chat is
	// fully trusted, but injection shapes are not accepted.
	if (value.length === 0 || value.length > 4096) return false;
	if (/[\n\r\0]/.test(value)) return false;
	// Backslash is a shell escape on POSIX but the native path separator on
	// Windows; allow it there so absolute Windows paths validate correctly.
	const metachars = process.platform === "win32" ? /[;&|`$(){}<>*?!"']/ : /[;&|`$(){}<>*?!\\"']/;
	return !metachars.test(value);
}

function isSafeBranch(value: string): boolean {
	// Defense-in-depth: also reject leading-hyphen names so a branch can never be
	// mistaken for a CLI flag downstream.
	return /^[A-Za-z0-9._/-]{1,255}$/.test(value) && !value.includes("..") && !value.startsWith("-");
}

/**
 * Map a lifecycle response/error to a user-facing Telegram message (G010).
 *
 * Only derives text from sessionId, mode, reason, a safe message, the originating
 * lifecycle verb, and candidate {sessionId,path} — never a token or prompt. Each
 * error reason gets tailored, actionable copy; an "in progress" pending response
 * is surfaced distinctly.
 */
export function formatLifecycleOutcome(r: SessionLifecycleResponse, verb?: LifecycleCommandVerb): string {
	switch (r.type) {
		case "session_create_response":
			return `\u{1f680} Launching session ${r.sessionId} through SDK core. It will appear once ready — check /session_recent.`;
		case "session_close_response":
			return `\u2705 Closed session ${r.sessionId} (history preserved \u2014 you can resume it later).`;
		case "session_resume_response":
			return r.mode === "reattached"
				? `\u2705 Reattached to live session ${r.sessionId}.`
				: `\u{1f680} Resuming session ${r.sessionId} from saved history through SDK core — check /session_recent.`;
		case "session_lifecycle_error":
			break;
		default:
			return "Unknown lifecycle response.";
	}
	if (r.reason === "ambiguous_target" && r.candidates?.length) {
		const list = r.candidates.map(c => `\u2022 ${c.sessionId}${c.path ? ` (${c.path})` : ""}`).join("\n");
		return `\u2753 Multiple sessions match \u2014 reply with the exact id:\n${list}`;
	}
	switch (r.reason) {
		case "unauthorized":
			return "\u26d4 Not authorized for session lifecycle commands.";
		case "rate_limited":
			return "\u23f3 Too many create requests \u2014 please wait a bit and try again.";
		case "duplicate_conflict":
			return "\u26a0\ufe0f That command id was already used for a different request; send a fresh command.";
		case "invalid_target":
			return `\u26a0\ufe0f Invalid target. ${r.message}`;
		case "spawn_failed":
			return "\u26a0\ufe0f The session failed to start. Nothing was left running.";
		case "discovery_timeout":
		case "readiness_timeout":
			return "\u23f3 The session did not become ready in time. It may still be starting \u2014 check /session_recent.";
		case "worktree_preparation_timeout":
			return "\u23f3 Worktree preparation exceeded its deadline before the session host was spawned.";
		case "dependency_preparation_timeout":
			return "\u23f3 Dependency preparation exceeded its deadline before the session host was spawned.";
		case "close_refused":
			return "\u26a0\ufe0f Close refused: that session is not GJC-managed or did not match.";
		case "not_found":
			return "\u2753 No matching session was found.";
		case "live_session":
			// Resume of a session another process holds without an SDK endpoint yet; the broker's
			// path-free message names that process.
			return `\u23f3 ${r.message}`;
		case "unsupported_platform":
			return "Remote session lifecycle is unavailable on this psmux host because GJC cannot prove immutable session identity. No lifecycle action was performed. Use a local GJC terminal with a supported tmux provider.";
		case "terminal_uncertain":
			if (/in progress/i.test(r.message)) return "\u23f3 That request is already in progress \u2014 hold on.";
			switch (verb) {
				case "session_create":
					return "\u26a0\ufe0f Create outcome uncertain. The session may already be starting \u2014 check /session_recent before retrying to avoid starting it twice.";
				case "session_close":
					return "\u26a0\ufe0f Close outcome uncertain. The session may already be closed \u2014 check /session_recent before retrying.";
				case "session_resume":
					return "\u26a0\ufe0f Resume outcome uncertain. The session may already be reattached or restarting \u2014 check /session_recent before retrying.";
				default:
					return "\u26a0\ufe0f Outcome uncertain. Check /session_recent before retrying.";
			}
		default:
			return `\u26a0\ufe0f ${r.reason}: ${r.message}`;
	}
}
