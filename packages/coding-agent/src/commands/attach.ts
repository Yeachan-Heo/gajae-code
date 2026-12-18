import * as path from "node:path";
import { getAgentDir, sanitizeDisplayLine } from "@gajae-code/utils";
import { Args, Command, Flags } from "@gajae-code/utils/cli";
import { runAttachedSessionTerminal } from "../modes/attached-session-mode";
import { initTheme } from "../modes/theme/theme";
import { AttachedSession, describeAttachedError } from "../sdk/attached-session";

export function resolveAttachAgentDir(value: unknown): string {
	const override = typeof value === "string" ? value.trim() : "";
	return override ? path.resolve(override) : getAgentDir();
}

export function formatAttachTerminalError(error: unknown): string {
	return sanitizeDisplayLine(describeAttachedError(error)).replace(/\t/g, " ");
}

export default class Attach extends Command {
	static description =
		"Attach to a running GJC child session in another terminal (read-only live view by default; press c for controls)";

	static args = {
		sessionId: Args.string({
			description: "GJC session id to attach to",
			required: false,
		}),
	};

	static flags = {
		session: Flags.string({
			char: "s",
			description: "GJC session id to attach to (alternative to the positional argument)",
		}),
		"read-only": Flags.boolean({
			description: "Start in read-only live view mode (default; press c in the terminal to enable controls)",
		}),
		"agent-dir": Flags.string({
			description: "Agent directory holding the child's SDK broker (default: the configured agent directory)",
		}),
	};

	static examples = [
		`$ gjc attach ses_abc123`,
		`$ gjc attach --session ses_abc123`,
		`$ gjc attach ses_abc123 --read-only`,
		`$ gjc attach ses_abc123 --agent-dir /custom/gjc-agent`,
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Attach);
		const positional = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
		const selected = typeof flags.session === "string" ? flags.session.trim() : "";
		if (positional && selected && positional !== selected) {
			process.stderr.write("gjc attach: positional sessionId conflicts with --session.\n");
			process.exitCode = 2;
			return;
		}
		const sessionId = selected || positional;
		if (!sessionId) {
			process.stderr.write("Usage: gjc attach <sessionId> [--read-only] [--agent-dir <dir>]\n");
			process.exitCode = 2;
			return;
		}
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			process.stderr.write("gjc attach requires an interactive terminal (TTY).\n");
			process.exitCode = 2;
			return;
		}
		const attached = new AttachedSession({
			agentDir: resolveAttachAgentDir(flags["agent-dir"]),
			sessionId,
			controlMode: false,
		});
		try {
			await initTheme();
			await runAttachedSessionTerminal(attached);
		} catch (error) {
			process.stderr.write(`gjc attach: ${formatAttachTerminalError(error)}\n`);
			process.exitCode = 1;
		}
	}
}
