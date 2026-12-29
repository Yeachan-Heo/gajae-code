import * as path from "node:path";
import { RuntimeOwner } from "../../../src/harness-control-plane/owner";
import type { HarnessSessionTransport } from "../../../src/harness-control-plane/session-transport";

const [root, sessionId, markerDir] = process.argv.slice(2);
if (!root || !sessionId || !markerDir) throw new Error("missing crash fixture arguments");
const keepAlive = Promise.withResolvers<never>();

const transport: HarnessSessionTransport = {
	async getState() {
		return { isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 };
	},
	eventCursor() {
		return 0;
	},
	supportsPromptCorrelation() {
		return true;
	},
	async sendPrompt(_prompt, options) {
		const clientRef = options?.clientRef ?? "";
		// The host executes the command and records that fact, but the owner is killed
		// before sendPrompt returns its acknowledgement for durable persistence.
		await Bun.write(
			path.join(markerDir, "host-record.json"),
			JSON.stringify({ clientRef, commandId: "sdk-command-executed", executions: 1 }),
		);
		await Bun.write(path.join(markerDir, "executed.flag"), clientRef);
		await keepAlive.promise;
		return { commandId: "sdk-command-executed", ack: true };
	},
	async waitForAgentStart() {
		return null;
	},
	async reconcilePrompt() {
		return { status: "unknown" };
	},
	async close() {},
};

const owner = new RuntimeOwner({
	root,
	sessionId,
	transport,
	heartbeatMs: 60_000,
	acceptanceTimeoutMs: 500,
});
const info = await owner.start();
await Bun.write(path.join(markerDir, "ready.json"), JSON.stringify(info));
await keepAlive.promise;
