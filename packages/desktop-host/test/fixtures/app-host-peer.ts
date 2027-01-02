/**
 * The desktop app's Host in a process of its own, for the desktop ownership and remote-control
 * tests, run with `HOME` at the test's temp home and `GJC_DESKTOP_ISOLATED=0`, so it claims where
 * the test probes.
 *
 * It opens the catalog in `PEER_DATA_DIR` (agent directory `PEER_AGENT_DIR`) and selects each
 * conversation in `PEER_CONVERSATION` (comma separated) as the app does, which claims it as `app`;
 * the last one stays shown. It prints `{"status":"selected","pid":N}` (or
 * `{"status":"failed","error":…}`) and stays until killed. With `PEER_REMOTE_CONTROL=1` it runs as
 * the app's Host process does, publishing an SDK endpoint for each managed conversation;
 * `PEER_RELEASE_TIMINGS` (JSON) shortens when it lets go of conversations on its own, and
 * `PEER_OWNER_CLOSE_DELAY_MS` delays the broker's answer about owner-routed close.
 *
 * On stdin, the line `snapshot` prints `{"status":"snapshot","sessions":[…]}`: each conversation's
 * id, connection and user turns, as the app shows them, `release` ends a held turn, and
 * `prompt <conversation> <text>` sends the app's own prompt, `select <conversation>` shows another
 * conversation, and `extension-turn <SDK session id> <text>` starts a turn as an extension does. Models are
 * not refreshed; the model is a local mock that answers every turn with `answer`, holding a turn
 * whose prompt says `[hold]` when `PEER_HOLD_MARKER` names a file to write once it holds.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { registerCustomApi } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import {
	brokerSupportsOwnerSessionClose,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
} from "@gajae-code/coding-agent/sdk";
import { sessionOwnersDirectory } from "../../../coding-agent/src/session/session-ownership";
import { DesktopHost } from "../../src/host";
import { type DesktopFrame, parseRequest } from "../../src/protocol";

const report = (value: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(value)}\n`);
const home = process.env.HOME;
const dataDir = process.env.PEER_DATA_DIR;
const agentDir = process.env.PEER_AGENT_DIR;
const conversations = process.env.PEER_CONVERSATION?.split(",").filter(Boolean) ?? [];
if (!home || !dataDir || !agentDir || conversations.length === 0) throw new Error("missing peer variables");
// Never claim outside the test's temp home.
if (!sessionOwnersDirectory().startsWith(`${await fs.realpath(home)}${path.sep}`)) {
	report({ status: "home_escaped" });
	process.exit(3);
}
process.env.GJC_DESKTOP_AGENT_DIR = agentDir;
ModelRegistry.prototype.refresh = async () => {};
await setModelPresetRegistryDisabled({ agentDir, disabled: true });
const api = "desktop-app-host-peer";
/** With `PEER_HOLD_MARKER`, a turn whose prompt says `[hold]` writes that file and waits for `release` or a stop. */
const holdMarker = process.env.PEER_HOLD_MARKER;
let releaseHeld: (() => void) | undefined;
const model = createMockModel({
	provider: "desktop-app-host-peer",
	handler: async (context, options) => {
		if (holdMarker && JSON.stringify(context.messages.at(-1) ?? "").includes("[hold]")) {
			const release = Promise.withResolvers<void>();
			releaseHeld = () => release.resolve();
			options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
			await Bun.write(holdMarker, "held");
			await release.promise;
		}
		return { content: ["answer"], ...(options?.signal?.aborted ? { delayMs: 1 } : {}) };
	},
});
Object.defineProperty(model, "api", { value: api });
registerCustomApi(api, model.stream, api);
const frames: DesktopFrame[] = [];
const ownerCloseDelayMs = Number(process.env.PEER_OWNER_CLOSE_DELAY_MS ?? 0);
/** Every session the Host opened, for `extension-turn`. */
const sessions: Array<CreateAgentSessionResult["session"]> = [];
const host = new DesktopHost({
	dataDir,
	emit: frame => frames.push(frame),
	remoteControl: process.env.PEER_REMOTE_CONTROL === "1",
	// A broker slow to say whether it supports owner-routed close (milliseconds).
	// Read now: the Host's environment policy drops unknown variables as it initializes.
	...(ownerCloseDelayMs
		? {
				brokerSupportsOwnerSessionClose: async (dir: string) => {
					await Bun.sleep(ownerCloseDelayMs);
					return await brokerSupportsOwnerSessionClose(dir);
				},
			}
		: {}),
	// Shorter release timings (JSON), so a test can watch the app let go of a conversation.
	...(process.env.PEER_RELEASE_TIMINGS ? { releaseTimings: JSON.parse(process.env.PEER_RELEASE_TIMINGS) } : {}),
	createSession: async (options: CreateAgentSessionOptions) => {
		// The options object itself carries what the Host asked for (its control surface), so the
		// fixture overrides are written into it rather than spread into a copy.
		Object.assign(options, {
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
		});
		const result = await createAgentSession(options);
		result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
		result.session.settings.set("compaction.enabled", false);
		result.session.settings.set("retry.enabled", false);
		sessions.push(result.session);
		return result;
	},
});
await host.initialize();
const call = async (method: string, params: Record<string, unknown>) => {
	const id = crypto.randomUUID();
	await host.handle(parseRequest(JSON.stringify({ id, method, params })));
	const answer = frames.findLast(frame => frame.type === "response" && frame.id === id);
	if (answer?.type === "response" && answer.ok) return undefined;
	return answer?.type === "response" && !answer.ok ? answer.error : "no answer";
};
for (const conversation of conversations) {
	const error = await call("session.select", { sessionId: conversation });
	if (error) {
		report({ status: "failed", error });
		break;
	}
}
if (!frames.some(frame => frame.type === "response" && !frame.ok)) report({ status: "selected", pid: process.pid });
// Stays, holding what it opened, until the test kills it, answering `snapshot` lines meanwhile.
let buffered = "";
for await (const chunk of process.stdin) {
	buffered += Buffer.from(chunk).toString("utf8");
	for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
		const line = buffered.slice(0, newline).trim();
		buffered = buffered.slice(newline + 1);
		if (line === "release") releaseHeld?.();
		// `prompt <conversation> <text>`: the app's own prompt, as typed in the window. It answers
		// with nothing printed, so `snapshot` replies stay in order.
		if (line.startsWith("prompt ")) {
			const [, conversation, ...words] = line.split(" ");
			void call("prompt", { sessionId: conversation, text: words.join(" ") });
			continue;
		}
		// `select <conversation>`: the window shows that conversation.
		if (line.startsWith("select ")) {
			void call("session.select", { sessionId: line.slice("select ".length) });
			continue;
		}
		// `extension-turn <SDK session id> <text>`: a turn an extension starts (`sendUserMessage`), with
		// no request of the app's in flight.
		if (line.startsWith("extension-turn ")) {
			const [, sessionId, ...words] = line.split(" ");
			const session = sessions.findLast(item => item.sessionId === sessionId);
			void session?.sendUserMessage(words.join(" ")).catch(() => {});
			continue;
		}
		if (line !== "snapshot") continue;
		report({
			status: "snapshot",
			sessions: host.snapshot().sessions.map(session => ({
				id: session.id,
				connection: session.connection,
				userTexts: session.messages.filter(message => message.role === "user").map(message => message.text),
			})),
		});
	}
}
