import { windowsPowerShellQuote } from "../slash-commands/helpers/aside";

export type AttachCommandShell = "posix" | "powershell" | "cmd";

function windowsCmdQuote(value: string): string {
	// cmd.exe expands %NAME% even inside double quotes. Replace every percent
	// with the empty cd substring expansion so the literal percent survives.
	// Exclamation marks are left literal; formatAttachCommand disables delayed
	// expansion before parsing a command whose arguments contain them.
	const escaped = value.replaceAll("%", "%%cd:~,%");
	if (/^[A-Za-z0-9._/:\\@+=,-]+$/u.test(value) && !value.startsWith("-")) return escaped;
	// Windows command-line quoting: escape embedded quotes and trailing backslashes.
	return `"${escaped.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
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
 * The host broker's agent directory is explicit so a caller with a different
 * default directory still resolves the same broker. Native Windows commands are
 * quoted for cmd.exe by default; pass `shell: "powershell"` for a PowerShell copy.
 */
export function formatAttachCommand(
	sessionId: string,
	agentDir: string,
	platform: NodeJS.Platform = process.platform,
	shell?: AttachCommandShell,
): string {
	const effectiveShell = shell ?? (platform === "win32" ? "cmd" : "posix");
	const command = `gjc attach ${shellQuoteArgument(sessionId, platform, effectiveShell)} --agent-dir ${shellQuoteArgument(agentDir, platform, effectiveShell)}`;
	if (platform === "win32" && effectiveShell === "cmd" && (sessionId.includes("!") || agentDir.includes("!"))) {
		// An interactive cmd.exe with delayed expansion enabled would expand !NAME!
		// (and drop unpaired !) before the launcher starts. Disable delayed
		// expansion for this command token only, then restore the caller's state.
		return `setlocal DisableDelayedExpansion & ${command} & endlocal`;
	}
	return command;
}
