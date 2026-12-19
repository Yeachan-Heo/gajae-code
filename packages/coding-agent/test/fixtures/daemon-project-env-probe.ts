/**
 * Runs in a directory with a project `.env` and starts a Telegram and a Discord daemon from the
 * directory named by the second argument, the same one or another as after `/move`. The stand-in
 * daemon is the executable named by the first argument; it reports to `<executable>.<telegram|discord>`.
 */
import * as fs from "node:fs";
import "@gajae-code/utils/env";
import { Settings } from "../../src/config/settings";
import { ChatDaemonController } from "../../src/sdk/bus/chat-daemon-control";
import { spawnTelegramDaemonOwner } from "../../src/sdk/bus/telegram-daemon";
import { setPrivateAgentDir } from "../helpers/daemon-control-fixture";

const [execPath, cwd, agentDir] = process.argv.slice(2);
if (!execPath || !cwd || !agentDir) throw new Error("usage: daemon-project-env-probe <exec> <cwd> <agent dir>");
process.chdir(cwd);
const settings = setPrivateAgentDir(
	Settings.isolated({
		"notifications.enabled": true,
		"notifications.discord.botToken": "discord-token",
		"notifications.discord.applicationId": "app",
		"notifications.discord.guildId": "guild",
		"notifications.discord.parentChannelId": "parent",
	}) as Settings,
	agentDir,
);
await spawnTelegramDaemonOwner({ settings, tokenFingerprint: "fingerprint", chatId: "42" }, { execPath });
// The stand-in never reports ready, which `ensure` refuses.
await new ChatDaemonController(settings, "discord", { execPath, spawnReadyTimeoutMs: 0 })
	.ensure()
	.catch(() => undefined);
for (const kind of ["telegram", "discord"]) {
	const deadline = Date.now() + 10_000;
	while (!fs.existsSync(`${execPath}.${kind}`)) {
		if (Date.now() > deadline) throw new Error(`the ${kind} daemon did not start`);
		await Bun.sleep(10);
	}
}
process.exit(0);
