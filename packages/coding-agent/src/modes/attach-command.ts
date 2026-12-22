import { windowsPowerShellQuote } from "../slash-commands/helpers/aside";

/** Quote one shell argument so copied attach commands remain safe to paste. */
export function shellQuoteArgument(value: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") return windowsPowerShellQuote(value);
	if (/^[A-Za-z0-9._/:@%+=,-]+$/u.test(value) && !value.startsWith("-")) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Format the command another terminal can paste to attach to a hosted session.
 * The host broker's agent directory is explicit so a caller with a different
 * default directory still resolves the same broker. Native Windows commands are
 * quoted for PowerShell, matching the other copyable commands this client prints.
 */
export function formatAttachCommand(
	sessionId: string,
	agentDir: string,
	platform: NodeJS.Platform = process.platform,
): string {
	return `gjc attach ${shellQuoteArgument(sessionId, platform)} --agent-dir ${shellQuoteArgument(agentDir, platform)}`;
}
