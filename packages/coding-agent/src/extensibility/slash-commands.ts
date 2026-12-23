import type { AutocompleteItem } from "@gajae-code/tui";
import { parseFrontmatter, prompt, sanitizeDisplayLine } from "@gajae-code/utils";
import type { LoadOptions } from "../capability";
import { slashCommandCapability } from "../capability/slash-command";
import { appendInlineArgsFallback, templateUsesInlineArgPlaceholders } from "../config/prompt-templates";
import type { SlashCommand } from "../discovery";
import { loadCapability } from "../discovery";
import type { AgentSession } from "../session/agent-session";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	type BuiltinSlashCommand,
	type SubcommandDef,
} from "../slash-commands/builtin-registry";
import { EMBEDDED_COMMAND_TEMPLATES } from "../task/commands";
import { parseCommandArgs, substituteArgs } from "../utils/command-args";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export type SlashCommandLocation = "user" | "project" | "path";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	location?: SlashCommandLocation;
	path?: string;
}

export type { BuiltinSlashCommand, SubcommandDef } from "../slash-commands/builtin-registry";

/**
 * Build getArgumentCompletions from declarative subcommand definitions.
 * Returns subcommand names filtered by prefix in the dropdown.
 */
function buildArgumentCompletions(subcommands: SubcommandDef[]): (prefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (argumentPrefix.includes(" ")) return null; // past the subcommand
		const lower = argumentPrefix.toLowerCase();
		const matches = subcommands
			.filter(s => s.name.toLowerCase().startsWith(lower))
			.map(s => ({
				value: `${s.name} `,
				label: s.name,
				description: s.description,
				hint: s.usage,
			}));
		return matches.length > 0 ? matches : null;
	};
}

/**
 * Build getInlineHint from declarative subcommand definitions.
 * Shows remaining completion + usage as dim ghost text after cursor.
 */
function buildSubcommandInlineHint(subcommands: SubcommandDef[]): (argumentText: string) => string | null {
	return (argumentText: string) => {
		const trimmed = argumentText.trimStart();
		const spaceIndex = trimmed.indexOf(" ");

		if (spaceIndex === -1) {
			// Still typing subcommand name — show remaining chars + usage
			const prefix = trimmed.toLowerCase();
			if (prefix.length === 0) return null;
			const match = subcommands.find(s => s.name.toLowerCase().startsWith(prefix));
			if (!match) return null;
			const remaining = match.name.slice(prefix.length);
			return remaining + (match.usage ? ` ${match.usage}` : "");
		}

		// Subcommand typed — show remaining usage params
		const subName = trimmed.slice(0, spaceIndex).toLowerCase();
		const afterSub = trimmed.slice(spaceIndex + 1);
		const sub = subcommands.find(s => s.name.toLowerCase() === subName);
		if (!sub?.usage) return null;

		if (afterSub.length > 0) {
			const usageParts = sub.usage.split(" ");
			const inputParts = afterSub.trim().split(/\s+/);
			const remaining = usageParts.slice(inputParts.length);
			return remaining.length > 0 ? remaining.join(" ") : null;
		}

		return sub.usage;
	};
}

/**
 * Build getInlineHint for commands with a simple static hint string.
 * Shows the hint only when no arguments have been typed yet.
 */
function buildStaticInlineHint(hint: string): (argumentText: string) => string | null {
	return (argumentText: string) => (argumentText.trim().length === 0 ? hint : null);
}

/**
 * Materialized builtin slash commands with completion functions derived from
 * declarative subcommand/hint definitions.
 */
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<
	BuiltinSlashCommand & {
		getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null;
		getInlineHint?: (argumentText: string) => string | null;
	}
> = BUILTIN_SLASH_COMMAND_DEFS.map(cmd => {
	if (cmd.subcommands) {
		return {
			...cmd,
			getArgumentCompletions: buildArgumentCompletions(cmd.subcommands),
			getInlineHint: buildSubcommandInlineHint(cmd.subcommands),
		};
	}
	if (cmd.inlineHint) {
		return {
			...cmd,
			getInlineHint: buildStaticInlineHint(cmd.inlineHint),
		};
	}
	return cmd;
});

const SESSION_MCP_SUBCOMMANDS: SubcommandDef[] = [
	{ name: "status", description: "Show MCP server status for this session" },
	{ name: "list", description: "Alias for status" },
	{ name: "connect", description: "Connect one server", usage: "<name>" },
	{ name: "disconnect", description: "Disconnect one server", usage: "<name>" },
	{ name: "reconnect", description: "Reconnect one server", usage: "<name>" },
];

/**
 * Server names come from repository-controlled mcp.json files and are inserted into the
 * editor and rendered by the select list. Offer only names that match the mcp.json
 * schema's name pattern, so terminal control bytes never reach the completion UI.
 */
const COMPLETABLE_MCP_SERVER_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Builtin command whose argument completions may resolve asynchronously from session state. */
export type SessionBuiltinSlashCommand = BuiltinSlashCommand & {
	getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	getInlineHint?: (argumentText: string) => string | null;
};

function getSessionMcpSlashCommands(
	session: Pick<AgentSession, "getSessionMcpCompletionCandidates">,
): readonly SessionBuiltinSlashCommand[] {
	return BUILTIN_SLASH_COMMANDS.map(command => {
		if (command.name !== "mcp") return command;
		return {
			...command,
			subcommands: SESSION_MCP_SUBCOMMANDS,
			getArgumentCompletions: async (prefix: string) => {
				if (!prefix.includes(" ")) return buildArgumentCompletions(SESSION_MCP_SUBCOMMANDS)(prefix);
				const match = /^(connect|disconnect|reconnect)\s+(\S*)$/.exec(prefix);
				if (!match) return null;
				const candidates = await session.getSessionMcpCompletionCandidates();
				const list =
					match[1] === "connect"
						? candidates.connectable
						: match[1] === "disconnect"
							? candidates.connected
							: candidates.reconnectable;
				return list
					.filter(server => COMPLETABLE_MCP_SERVER_NAME.test(server.name) && server.name.startsWith(match[2]))
					.map(server => ({
						value: `${match[1]} ${server.name}`,
						label: server.name,
						description: `${server.scope} · ${server.state} · autoload ${server.autoload ? "on" : "off"}`,
					}));
			},
			getInlineHint: buildSubcommandInlineHint(SESSION_MCP_SUBCOMMANDS),
		};
	});
}

export function getBuiltinSlashCommandsForSession(
	hasExactMcpControls: boolean,
	session?: Pick<AgentSession, "hasSessionMcpControls" | "getSessionMcpCompletionCandidates">,
): readonly SessionBuiltinSlashCommand[] {
	if (hasExactMcpControls) return BUILTIN_SLASH_COMMANDS;
	if (session?.hasSessionMcpControls) return getSessionMcpSlashCommands(session);
	return BUILTIN_SLASH_COMMANDS.filter(command => command.name !== "mcp");
}

/**
 * Represents a custom slash command loaded from a file
 */
export interface FileSlashCommand {
	name: string;
	description: string;
	content: string;
	source: string; // e.g., "via Claude Code (User)"
	/** Source metadata for display */
	_source?: { providerName: string; level: "user" | "project" | "native" };
}

const EMBEDDED_SLASH_COMMANDS = EMBEDDED_COMMAND_TEMPLATES;

const COMMAND_DESCRIPTION_PREVIEW = 60;

/** A command name is shown as typed. Names that display sanitization would change are not loaded. */
export function isDisplaySafeCommandName(name: string): boolean {
	// SelectList replaces HT. sanitizeDisplayLine keeps it, so a tabbed name would paint as a different string.
	return name.length > 0 && !name.includes("\t") && sanitizeDisplayLine(name) === name;
}

/**
 * Description shown for a file-backed slash command.
 * Terminal controls are removed before the body-preview cutoff.
 */
export function slashCommandDescription(content: string): string {
	return parseCommandTemplate(content, { source: "slash-command", level: "off" }).description;
}

function parseCommandTemplate(
	content: string,
	options: { source: string; level?: "off" | "warn" | "fatal" },
): { description: string; body: string } {
	const { frontmatter, body } = parseFrontmatter(content, options);
	const frontmatterDesc = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	if (frontmatterDesc) {
		return { description: sanitizeDisplayLine(frontmatterDesc), body };
	}

	const firstLine = body.split("\n").find(line => line.trim());
	if (!firstLine) return { description: "", body };
	const clean = sanitizeDisplayLine(firstLine);
	const description =
		clean.length > COMMAND_DESCRIPTION_PREVIEW ? `${clean.slice(0, COMMAND_DESCRIPTION_PREVIEW)}...` : clean;
	return { description, body };
}

export interface LoadSlashCommandsOptions {
	/** Working directory for project-local commands. Default: getProjectDir() */
	cwd?: string;
	/** Agent config directory for user-level commands. Default: getAgentDir() */
	agentDir?: LoadOptions["agentDir"];
	/** Session settings whose provider policy applies to this load. */
	settings?: LoadOptions["settings"];
	/** Load project-level commands from `cwd` and its ancestors. Default: true */
	includeProject?: boolean;
}

/**
 * Load all custom slash commands using the capability API.
 * Loads from all registered providers (builtin, user, project).
 */
export async function loadSlashCommands(options: LoadSlashCommandsOptions = {}): Promise<FileSlashCommand[]> {
	const result = await loadCapability<SlashCommand>(slashCommandCapability.id, {
		cwd: options.cwd,
		agentDir: options.agentDir,
		settings: options.settings,
		excludeProjectLevel: options.includeProject === false,
	});

	const fileCommands: FileSlashCommand[] = [];
	for (const cmd of result.items) {
		if (!isDisplaySafeCommandName(cmd.name)) continue;
		const { description, body } = parseCommandTemplate(cmd.content, {
			source: cmd.path ?? `slash-command:${cmd.name}`,
			level: cmd.level === "native" ? "fatal" : "warn",
		});

		// Format source label: "via ProviderName Level"
		const capitalizedLevel = cmd.level.charAt(0).toUpperCase() + cmd.level.slice(1);
		const sourceStr = `via ${cmd._source.providerName} ${capitalizedLevel}`;

		fileCommands.push({
			name: cmd.name,
			description,
			content: body,
			source: sourceStr,
			_source: { providerName: cmd._source.providerName, level: cmd.level },
		});
	}

	const seenNames = new Set(fileCommands.map(cmd => cmd.name));
	for (const cmd of EMBEDDED_SLASH_COMMANDS) {
		const name = cmd.name.replace(/\.md$/, "");
		if (seenNames.has(name) || !isDisplaySafeCommandName(name)) continue;

		const { description, body } = parseCommandTemplate(cmd.content, {
			source: `embedded:${cmd.name}`,
			level: "fatal",
		});
		fileCommands.push({
			name,
			description,
			content: body,
			source: "bundled",
		});
		seenNames.add(name);
	}

	return fileCommands;
}

/**
 * Expand a slash command if it matches a file-based command.
 * Returns the expanded content or the original text if not a slash command.
 */
export function expandSlashCommand(text: string, fileCommands: FileSlashCommand[]): string {
	if (!text.startsWith("/")) return text;

	const spaceIndex = text.indexOf(" ");
	const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
	const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

	const fileCommand = fileCommands.find(cmd => cmd.name === commandName);
	if (fileCommand) {
		const args = parseCommandArgs(argsString);
		const argsText = args.join(" ");
		const usesInlineArgPlaceholders = templateUsesInlineArgPlaceholders(fileCommand.content);
		const substituted = substituteArgs(fileCommand.content, args);
		const rendered = prompt.render(substituted, { args, ARGUMENTS: argsText, arguments: argsText });
		return appendInlineArgsFallback(rendered, argsText, usesInlineArgPlaceholders);
	}

	return text;
}
