import * as path from "node:path";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { windowsPowerShellQuote } from "../slash-commands/helpers/aside";

export type AttachCommandShell = "posix" | "powershell" | "cmd";

export interface AttachCommandLauncherRuntime {
	argv?: readonly string[];
	execPath?: string;
	cwd?: string;
	compiled?: boolean;
}

function isBunVirtualPath(value: string): boolean {
	return /\$bunfs|~BUN|%7EBUN/u.test(value);
}

/**
 * Resolve the active CLI launcher for copied attach commands. A direct Bun source
 * run (for example `bun packages/coding-agent/src/cli.ts` or `bun run dev`) has
 * no installed `gjc` executable, so the copied command uses the active Bun
 * runtime and CLI entrypoint instead of a command that would not be found.
 */
export function resolveAttachCommandLauncher(
	platform: NodeJS.Platform = process.platform,
	runtime: AttachCommandLauncherRuntime = {},
): string[] {
	if (runtime.compiled ?? isCompiledBinary()) return ["gjc"];
	const argv = runtime.argv ?? process.argv;
	const entry = argv[1]?.trim();
	if (!entry || isBunVirtualPath(entry)) return ["gjc"];
	if (!/\.(?:[cm]?[jt]s)$/iu.test(entry) || /\.test\.[^.]+$/iu.test(entry)) return ["gjc"];
	const executable = runtime.execPath?.trim() || process.execPath?.trim();
	if (!executable || isBunVirtualPath(executable)) return ["gjc"];
	const pathModule = platform === "win32" ? path.win32 : path.posix;
	const resolvedEntry = pathModule.isAbsolute(entry) ? entry : pathModule.resolve(runtime.cwd ?? process.cwd(), entry);
	return [executable, resolvedEntry];
}

function windowsCmdQuote(value: string): string {
	// Interactive cmd.exe expands %NAME% even inside double quotes and has no
	// reliable literal-percent escape; ! similarly expands under delayed
	// expansion. formatAttachCommand routes either form through an encoded
	// PowerShell command, so a literal percent must never reach this formatter.
	if (value.includes("%") || value.includes("!")) {
		throw new Error("Windows CMD cannot safely quote a literal percent or exclamation character.");
	}
	if (/^[A-Za-z0-9._/:\\@+=,-]+$/u.test(value) && !value.startsWith("-")) return value;
	// Windows command-line quoting: escape embedded quotes and trailing backslashes.
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
}

/** Quote one shell argument so copied attach commands remain safe to paste. */
export function shellQuoteArgument(
	value: string,
	platform: NodeJS.Platform = process.platform,
	shell?: AttachCommandShell,
): string {
	if (platform === "win32") {
		if (shell === "powershell") return windowsPowerShellQuote(value);
		return windowsCmdQuote(value);
	}
	if (/^[A-Za-z0-9._/:@%+=,-]+$/u.test(value) && !value.startsWith("-")) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Label the destination shell when the copied command is shell-specific. */
export function attachCommandShellLabel(platform: NodeJS.Platform = process.platform): string | undefined {
	return platform === "win32" ? "cmd.exe" : undefined;
}

/** Closed children retain a transcript but have no live host endpoint to attach to. */
export function isAttachAvailable(hostState: string): boolean {
	return hostState !== "closed";
}

export function formatAttachCommandAffordance(command: string, platform: NodeJS.Platform = process.platform): string {
	const label = attachCommandShellLabel(platform);
	return label ? `${label}: ${command}` : command;
}

/**
 * Format the command another terminal can paste to attach to a hosted session.
 * The host broker's agent directory is explicit when supplied so a caller with a
 * different default directory still resolves the same broker; omitting it uses
 * the destination CLI's default directory. Native Windows commands are quoted
 * for cmd.exe by default; pass `shell: "powershell"` for a PowerShell copy.
 */
export function formatAttachCommand(
	sessionId: string,
	agentDir: string | undefined,
	platform: NodeJS.Platform = process.platform,
	shell?: AttachCommandShell,
	launcher?: readonly string[],
): string {
	const effectiveShell = shell ?? (platform === "win32" ? "cmd" : "posix");
	const commandLauncher = launcher && launcher.length > 0 ? [...launcher] : resolveAttachCommandLauncher(platform);
	const scopeValues = agentDir === undefined ? [] : [agentDir];
	if (
		platform === "win32" &&
		effectiveShell === "cmd" &&
		[...commandLauncher, sessionId, ...scopeValues].some(value => value.includes("!") || value.includes("%"))
	) {
		// Interactive cmd.exe parses the whole pasted line before running it, and
		// setlocal has no effect outside a script, so delayed expansion can rewrite
		// or drop ! before the launcher starts. Percent expansion also runs inside
		// quotes, with no reliable literal escape at the prompt. Passing the
		// PowerShell command as UTF-16LE base64 avoids both forms on the cmd.exe
		// command line.
		const powershell = formatAttachCommand(sessionId, agentDir, platform, "powershell", commandLauncher);
		const encoded = Buffer.from(powershell, "utf16le").toString("base64");
		return `powershell -NoLogo -NoProfile -EncodedCommand ${encoded}`;
	}
	const formattedLauncher =
		commandLauncher.length === 1 && commandLauncher[0] === "gjc"
			? "gjc"
			: commandLauncher.map(token => shellQuoteArgument(token, platform, effectiveShell)).join(" ");
	const formattedAgentDir =
		agentDir === undefined ? "" : ` --agent-dir ${shellQuoteArgument(agentDir, platform, effectiveShell)}`;
	return `${formattedLauncher} attach ${shellQuoteArgument(sessionId, platform, effectiveShell)}${formattedAgentDir}`;
}
