/**
 * The desktop app's Host in a process of its own, for the desktop ownership tests, run with `HOME`
 * at the test's temp home and `GJC_DESKTOP_ISOLATED=0`, so it claims where the test probes.
 *
 * It opens the catalog in `PEER_DATA_DIR` (agent directory `PEER_AGENT_DIR`), selects the
 * conversation `PEER_CONVERSATION` as the app does, which claims it as `app`, prints
 * `{"status":"selected","pid":N}` (or `{"status":"failed","error":…}`), and stays until killed.
 * No model is called; models are not refreshed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@gajae-code/coding-agent/sdk";
import { sessionOwnersDirectory } from "../../../coding-agent/src/session/session-ownership";
import { DesktopHost } from "../../src/host";
import { type DesktopFrame, parseRequest } from "../../src/protocol";

const report = (value: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(value)}\n`);
const home = process.env.HOME;
const dataDir = process.env.PEER_DATA_DIR;
const agentDir = process.env.PEER_AGENT_DIR;
const conversation = process.env.PEER_CONVERSATION;
if (!home || !dataDir || !agentDir || !conversation) throw new Error("missing peer variables");
// Never claim outside the test's temp home.
if (!sessionOwnersDirectory().startsWith(`${await fs.realpath(home)}${path.sep}`)) {
	report({ status: "home_escaped" });
	process.exit(3);
}
process.env.GJC_DESKTOP_AGENT_DIR = agentDir;
ModelRegistry.prototype.refresh = async () => {};
await setModelPresetRegistryDisabled({ agentDir, disabled: true });
const model = createMockModel({ provider: "desktop-ownership-peer", handler: async () => ({ content: ["answer"] }) });
const frames: DesktopFrame[] = [];
const host = new DesktopHost({
	dataDir,
	emit: frame => frames.push(frame),
	createSession: (options: CreateAgentSessionOptions) =>
		createAgentSession({
			...options,
			extensions: [],
			model,
			systemPrompt: ["Test"],
			toolNames: [],
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMcpAutoload: false,
			enableLsp: false,
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
		}),
});
await host.initialize();
const id = crypto.randomUUID();
await host.handle(parseRequest(JSON.stringify({ id, method: "session.select", params: { sessionId: conversation } })));
const answer = frames.findLast(frame => frame.type === "response" && frame.id === id);
if (answer?.type === "response" && answer.ok) report({ status: "selected", pid: process.pid });
else report({ status: "failed", error: answer?.type === "response" && !answer.ok ? answer.error : "no answer" });
// Stays, holding what it opened, until the test kills it.
for await (const _ of process.stdin);
