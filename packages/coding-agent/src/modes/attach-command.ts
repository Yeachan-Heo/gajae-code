import { windowsPowerShellQuote } from "../slash-commands/helpers/aside";

export type AttachCommandShell = "posix" | "powershell" | "cmd";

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
	if (
		platform === "win32" &&
		effectiveShell === "cmd" &&
		(sessionId.includes("!") || agentDir.includes("!") || sessionId.includes("%") || agentDir.includes("%"))
	) {
		// Interactive cmd.exe parses the whole pasted line before running it, and
		// setlocal has no effect outside a script, so delayed expansion can rewrite
		// or drop ! before the launcher starts. Percent expansion also runs inside
		// quotes, with no reliable literal escape at the prompt. Passing the
		// PowerShell command as UTF-16LE base64 avoids both forms on the cmd.exe
		// command line.
		const powershell = formatAttachCommand(sessionId, agentDir, platform, "powershell");
		const encoded = Buffer.from(powershell, "utf16le").toString("base64");
		return `powershell -NoLogo -NoProfile -EncodedCommand ${encoded}`;
	}
	return `gjc attach ${shellQuoteArgument(sessionId, platform, effectiveShell)} --agent-dir ${shellQuoteArgument(agentDir, platform, effectiveShell)}`;
}
