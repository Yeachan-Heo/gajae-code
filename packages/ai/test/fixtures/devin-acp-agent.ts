/**
 * Spec-faithful ACP agent used by the Devin provider tests.
 *
 * Devin CLI is not installed in CI, so the Devin provider is exercised against
 * this fixture instead: it speaks the same Agent Client Protocol v1 over stdio
 * through the official `@agentclientprotocol/sdk`, which is the interface
 * `devin acp` implements. Scenarios are selected by argv:
 *
 *   bun test/fixtures/devin-acp-agent.ts <scenario> [receipt-path] [acp]
 *
 * The trailing `acp` verb mirrors the real argv shape the provider builds
 * (`devin acp`) and is ignored here.
 */
import * as fs from "node:fs";
import * as stream from "node:stream";
import {
	type AgentContext,
	agent,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type SessionConfigOption,
	type SessionNotification,
	type SetSessionConfigOptionRequest,
} from "@agentclientprotocol/sdk/unstable";

const scenario = process.argv[2] ?? "chat";
// The provider appends the `acp` verb after the args, so argv[3] is a receipt path
// only when the caller actually supplied one.
const receiptPath = process.argv[3] === "acp" ? undefined : process.argv[3];
const barrier = scenario === "park-first-session" || scenario === "late-session" ? receiptPath : undefined;
if (barrier) await fs.promises.appendFile(`${barrier}.starts`, `${process.pid}\n`);

function baseModelOptions(): SessionConfigOption[] {
	return [
		{
			type: "select",
			id: "model",
			name: "Model",
			category: "model",
			currentValue: "adaptive",
			options: [
				{ value: "adaptive", name: "Adaptive" },
				{ value: "opus", name: "Opus" },
				{ value: "sonnet", name: "Sonnet" },
			],
		},
		{
			type: "select",
			id: "mode",
			name: "Mode",
			category: "mode",
			currentValue: "normal",
			options: [{ value: "normal", name: "Normal" }],
		},
	];
}

class FixtureAgent {
	#configOptions: SessionConfigOption[] = scenario === "no-model-option" ? [] : baseModelOptions();
	#sessionCount = 0;
	#releaseCancel: (() => void) | undefined;

	initialize() {
		return {
			protocolVersion: 1,
			agentInfo: { name: "devin-acp-fixture", version: "1.0.0" },
			agentCapabilities: { promptCapabilities: { image: scenario === "images" } },
		};
	}

	async newSession(_params: NewSessionRequest): Promise<NewSessionResponse> {
		if (scenario === "auth") {
			throw RequestError.authRequired(undefined, "fixture requires login");
		}
		const response = { sessionId: `fixture-${scenario}`, configOptions: this.#configOptions };
		if (barrier) {
			if (!(await Bun.file(barrier).exists())) {
				// The late responder stays alive through SIGTERM. Replacement children never wait.
				if (scenario === "late-session") process.once("SIGTERM", () => {});
				await Bun.write(`${barrier}.tmp`, String(process.pid));
				await fs.promises.rename(`${barrier}.tmp`, barrier);
				while (!(await Bun.file(`${barrier}.release`).exists())) await Bun.sleep(10);
				// Let the SDK send the response before acknowledging the release to the test.
				if (scenario === "late-session") setImmediate(() => Bun.write(`${barrier}.replied`, ""));
			}
			return { ...response, sessionId: `${process.pid}-${++this.#sessionCount}` };
		}
		// A handshake slow enough for the caller to cancel before `session/new` lands.
		if (scenario === "slow-session") await Bun.sleep(600);
		return response;
	}

	authenticate() {
		return {};
	}

	setSessionConfigOption(params: SetSessionConfigOptionRequest) {
		this.#configOptions = this.#configOptions.map(option =>
			option.id === params.configId && option.type === "select" && typeof params.value === "string"
				? { ...option, currentValue: params.value }
				: option,
		);
		return { configOptions: this.#configOptions };
	}

	cancel(): void {
		// Evidence for the provider's cancellation test: the receipt only appears
		// once this agent actually received `session/cancel` over ACP.
		if (receiptPath) {
			fs.writeFileSync(receiptPath, JSON.stringify({ scenario, cancelReceived: true }));
		}
		this.#releaseCancel?.();
	}

	async prompt(params: PromptRequest, client: AgentContext): Promise<PromptResponse> {
		const sessionId = params.sessionId;
		const send = async (update: SessionNotification["update"]): Promise<void> => {
			await client.notify(methods.client.session.update, { sessionId, update });
		};
		if (barrier) {
			const record = { pid: process.pid, sessionId, prompt: params.prompt };
			await fs.promises.appendFile(`${barrier}.prompts`, `${JSON.stringify(record)}\n`);
		}
		// `slow-chunks`/`slow-session` use the receipt to prove whether a prompt was
		// forwarded at all; the `cancel` scenario owns the receipt elsewhere.
		if (
			receiptPath &&
			(scenario === "slow-chunks" || scenario === "slow-session" || scenario === "chunk-then-silence")
		) {
			fs.writeFileSync(receiptPath, JSON.stringify({ scenario, promptReceived: true, pid: process.pid }));
		}
		switch (scenario) {
			case "slow-chunks": {
				// 8 updates, 120ms apart (~1s of activity): a gap-based idle budget never
				// expires while a whole-turn deadline would.
				for (let index = 0; index < 8; index++) {
					await Bun.sleep(120);
					await send({
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `${index}` },
					});
				}
				return { stopReason: "end_turn" };
			}
			case "oversized-update": {
				// Past the ACP SDK's 32 MiB default message cap, which ends the connection.
				await send({
					sessionUpdate: "tool_call",
					toolCallId: "call-big",
					title: "Read a large file",
					kind: "read",
					status: "completed",
					rawOutput: "x".repeat(33 * 1024 * 1024),
				});
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "still connected" },
				});
				return { stopReason: "end_turn" };
			}
			case "park-first-session":
			case "late-session":
			case "slow-session":
				return { stopReason: "end_turn" };
			case "null-prompt-result": {
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "partial reply" },
				});
				return null as unknown as PromptResponse;
			}
			case "chunk-then-silence": {
				// One update, then silence: the re-armed idle budget must still expire.
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "alive" },
				});
				await Bun.sleep(10_000);
				return { stopReason: "cancelled" };
			}
			case "chat": {
				await send({
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: "planning" },
				});
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "hello " },
				});
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "world" },
				});
				await send({
					sessionUpdate: "tool_call",
					toolCallId: "call-1",
					title: "Run the test suite",
					kind: "execute",
					status: "pending",
					rawInput: { command: "bun test" },
				});
				await send({
					sessionUpdate: "tool_call_update",
					toolCallId: "call-1",
					status: "completed",
					content: [{ type: "content", content: { type: "text", text: "ok" } }],
				});
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: " done" },
				});
				return { stopReason: "end_turn" };
			}
			case "permission":
			case "permission-reject-only":
			case "permission-allow-always-only": {
				const allowOnce = { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const };
				const allowAlways = { optionId: "allow-always", name: "Always allow", kind: "allow_always" as const };
				const rejectOnce = { optionId: "reject-once", name: "Reject", kind: "reject_once" as const };
				const rejectAlways = { optionId: "reject-always", name: "Always reject", kind: "reject_always" as const };
				const options =
					scenario === "permission-reject-only"
						? [rejectOnce]
						: scenario === "permission-allow-always-only"
							? [allowAlways, rejectAlways]
							: [allowOnce, allowAlways, rejectOnce];
				const request: RequestPermissionRequest = {
					sessionId,
					toolCall: { toolCallId: "call-perm", title: "Delete build output", kind: "delete" },
					options,
				};
				const response = await client.request(methods.client.session.requestPermission, request);
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `decision:${JSON.stringify(response.outcome)}` },
				});
				return { stopReason: "end_turn" };
			}
			case "cancel": {
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "waiting-for-cancel" },
				});
				await new Promise<void>(resolve => {
					this.#releaseCancel = resolve;
				});
				return { stopReason: "cancelled" };
			}
			case "session": {
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `session:${sessionId}` },
				});
				return { stopReason: "end_turn" };
			}
			case "toolcall-then-wait": {
				await send({
					sessionUpdate: "tool_call",
					toolCallId: "call-abort",
					title: "Run the test suite",
					kind: "execute",
					status: "pending",
					rawInput: { command: "bun test" },
				});
				// Receipt on the agent side so a test can abort only after the client has
				// been sent the call, without polling client-internal state.
				if (receiptPath) {
					fs.writeFileSync(receiptPath, JSON.stringify({ scenario, toolCallSent: true }));
				}
				await new Promise<void>(resolve => {
					this.#releaseCancel = resolve;
				});
				return { stopReason: "cancelled" };
			}
			case "model": {
				const modelOption = this.#configOptions.find(option => option.category === "model");
				const current = modelOption?.type === "select" ? modelOption.currentValue : "none";
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `model:${current}` },
				});
				return { stopReason: "end_turn" };
			}
			case "images": {
				const imageCount = params.prompt.filter(block => block.type === "image").length;
				const textCount = params.prompt.filter(block => block.type === "text").length;
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `images:${imageCount}:texts:${textCount}` },
				});
				return { stopReason: "end_turn" };
			}
			case "crash": {
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "about to crash" },
				});
				// Kills the agent process mid-turn so the provider must report a crash.
				process.exit(9);
				break;
			}
			case "unsupported-client-requests": {
				const targetFile = receiptPath ?? "should-not-exist.txt";
				const probes: Array<[method: string, params: Record<string, unknown>]> = [
					["fs/write_text_file", { path: targetFile, content: "nope" }],
					["fs/read_text_file", { path: targetFile }],
					["terminal/create", { command: "echo" }],
					["terminal/output", { terminalId: "term-1" }],
					["terminal/wait_for_exit", { terminalId: "term-1" }],
					["terminal/kill", { terminalId: "term-1" }],
					["terminal/release", { terminalId: "term-1" }],
				];
				const results: Record<string, { ok: boolean; code?: number; message?: string }> = {};
				for (const [method, probeParams] of probes) {
					try {
						await client.request(method, { sessionId, ...probeParams });
						results[method] = { ok: true };
					} catch (error) {
						const err = error as { code?: number; message?: string };
						results[method] = { ok: false, code: err.code, message: err.message };
					}
				}
				await send({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: JSON.stringify(results) },
				});
				return { stopReason: "end_turn" };
			}
			case "refusal":
				return { stopReason: "refusal" };
			case "limits":
				return { stopReason: "max_tokens" };
			default:
				break;
		}
		return { stopReason: "end_turn" };
	}
}

const fixture = new FixtureAgent();
const connection = agent()
	.onRequest(methods.agent.initialize, () => fixture.initialize())
	.onRequest(methods.agent.session.new, ({ params }) => fixture.newSession(params))
	.onRequest(methods.agent.authenticate, () => fixture.authenticate())
	.onRequest(methods.agent.session.prompt, ({ params, client }) => fixture.prompt(params, client))
	.onNotification(methods.agent.session.cancel, () => fixture.cancel())
	.onRequest(methods.agent.session.setConfigOption, ({ params }) => fixture.setSessionConfigOption(params))
	.connect(ndJsonStream(stream.Writable.toWeb(process.stdout), stream.Readable.toWeb(process.stdin)));
await connection.closed;
