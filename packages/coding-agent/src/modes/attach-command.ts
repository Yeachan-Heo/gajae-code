/** Quote one shell argument so copied attach commands remain safe to paste. */
export function shellQuoteArgument(value: string): string {
	if (/^[A-Za-z0-9._/:@%+=,-]+$/u.test(value) && !value.startsWith("-")) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Format the command another terminal can paste to attach to a hosted session.
 * The host broker's agent directory is explicit so a caller with a different
 * default directory still resolves the same broker.
 */
export function formatAttachCommand(sessionId: string, agentDir: string): string {
	return `gjc attach ${shellQuoteArgument(sessionId)} --agent-dir ${shellQuoteArgument(agentDir)}`;
}
