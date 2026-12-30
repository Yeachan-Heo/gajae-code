import { describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	StreamFn,
} from "@gajae-code/agent-core/types";
import type { AssistantMessage, ToolChoice } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as z from "zod/v4";
import { createAssistantMessage, createUserMessage, identityConverter } from "./helpers";

interface ScriptStep {
	submittedTools: string[];
	content: AssistantMessage["content"];
	stopReason?: AssistantMessage["stopReason"];
}

function scriptedStream(steps: ScriptStep[], onRequest?: () => void): StreamFn {
	let requestIndex = 0;
	return (_activeModel, _context, options) => {
		onRequest?.();
		const step = steps[requestIndex] ?? {
			submittedTools: ["read", "bash"],
			content: [{ type: "text" as const, text: "runaway guard" }],
			stopReason: "stop" as const,
		};
		requestIndex += 1;
		options?.onPayloadObserved?.({
			tools: step.submittedTools.map(name => ({ type: "function", function: { name } })),
		});
		const stream = new AssistantMessageEventStream();
		const message = createAssistantMessage(step.content, step.stopReason ?? "toolUse");
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: message.stopReason === "stop" ? "stop" : "toolUse", message });
		});
		return stream;
	};
}

function countingTool(
	name: string,
	executions: string[],
): AgentTool<z.ZodObject<Record<string, never>>, Record<string, never>> {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: z.object({}),
		async execute() {
			executions.push(name);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
}

function toolCalls(ids: string[]): AssistantMessage["content"] {
	return ids.map((id, index) => ({
		type: "toolCall" as const,
		id,
		name: index % 2 === 0 ? "read" : "bash",
		arguments: {},
	}));
}

function assertToolPairing(messages: readonly AgentMessage[]): void {
	const calledIds: string[] = [];
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") calledIds.push(block.id);
		}
	}
	const resultIds = new Set(
		messages
			.filter(message => message.role === "toolResult")
			.map(message => (message as { toolCallId: string }).toolCallId),
	);
	for (const id of calledIds) expect(resultIds.has(id)).toBe(true);
}

async function run(
	steps: ScriptStep[],
	options?: {
		fallbackManaged?: boolean;
		toolChoice?: ToolChoice;
		onManagedAttemptAccepted?: () => void;
	},
) {
	const executions: string[] = [];
	const context: AgentContext = {
		systemPrompt: [""],
		messages: [],
		tools: ["read", "bash"].map(name => countingTool(name, executions)),
	};
	const mock = createMockModel();
	let requests = 0;
	const config: AgentLoopConfig = {
		model: mock,
		convertToLlm: identityConverter,
		...(options?.fallbackManaged ? { fallbackManaged: true } : {}),
		...(options?.toolChoice ? { getToolChoice: () => options.toolChoice } : {}),
		...(options?.onManagedAttemptAccepted ? { onManagedAttemptAccepted: options.onManagedAttemptAccepted } : {}),
	};
	const stream = agentLoop(
		[createUserMessage("inspect the repository")],
		context,
		config,
		undefined,
		scriptedStream(steps, () => (requests += 1)),
	);
	const events = [];
	for await (const event of stream) events.push(event);
	const messages = await stream.result();
	return { executions, requests, events, messages };
}

describe("tool admission rejection loop guard", () => {
	it("stops after repeated batches rejected by the submitted tool list", async () => {
		const runawayCap = 30;
		// Prefix-mismatched submitted declarations: every returned call is not admitted.
		const batch = toolCalls(["tool-1", "tool-2", "tool-3", "tool-4"]);
		const steps: ScriptStep[] = [{ submittedTools: ["proxy_read", "proxy_bash"], content: batch }];
		// Repeat the same rejected batch forever; the runaway guard only protects the runner.
		const repeated = Array.from({ length: runawayCap }, () => steps[0]);
		const { executions, requests, events, messages } = await run(repeated);

		expect(requests).toBeLessThan(runawayCap);
		expect(requests).toBe(2);
		expect(executions).toEqual([]);
		expect(events.some(event => event.type === "agent_end")).toBe(true);
		const last = messages.findLast(message => message.role === "assistant");
		expect(last?.role).toBe("assistant");
		if (last?.role !== "assistant") throw new Error("expected assistant message");
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain("admission");
		expect(last.errorMessage).toContain('Tool call "read" was not admitted by the submitted tool list.');
		assertToolPairing(messages);
	}, 30_000);

	it("publishes the terminal admission error to managed message_end consumers", async () => {
		const batch = toolCalls(["tool-1", "tool-2"]);
		const step: ScriptStep = { submittedTools: ["proxy_read", "proxy_bash"], content: batch };
		const repeated = Array.from({ length: 30 }, () => step);
		const { executions, requests, events, messages } = await run(repeated, { fallbackManaged: true });

		expect(requests).toBe(2);
		expect(executions).toEqual([]);
		const assistantEnds = events.filter(
			(event): event is Extract<AgentEvent, { type: "message_end" }> =>
				event.type === "message_end" && event.message.role === "assistant",
		);
		const terminal = assistantEnds.at(-1);
		if (terminal?.type !== "message_end" || terminal.message.role !== "assistant") {
			throw new Error("expected a terminal assistant message_end");
		}
		expect(terminal.message.stopReason).toBe("error");
		expect(terminal.message.errorMessage).toContain("admission");
		expect(terminal.message.errorMessage).toContain('Tool call "read" was not admitted by the submitted tool list.');
		assertToolPairing(messages);
	}, 30_000);

	it("keeps managed acceptance for the upstream response that trips the breaker", async () => {
		const batch = toolCalls(["tool-1", "tool-2"]);
		const step: ScriptStep = { submittedTools: ["proxy_read", "proxy_bash"], content: batch };
		const repeated = Array.from({ length: 30 }, () => step);
		let accepted = 0;
		const { requests } = await run(repeated, {
			fallbackManaged: true,
			onManagedAttemptAccepted: () => {
				accepted += 1;
			},
		});

		expect(requests).toBe(2);
		expect(accepted).toBe(2);
	}, 30_000);

	it("uses a cause-neutral breaker diagnostic for tool-choice rejections", async () => {
		const batch = toolCalls(["tool-1", "tool-2"]);
		const step: ScriptStep = { submittedTools: ["read", "bash"], content: batch };
		const repeated = Array.from({ length: 30 }, () => step);
		const { executions, requests, messages } = await run(repeated, { toolChoice: "none" });

		expect(requests).toBe(2);
		expect(executions).toEqual([]);
		const last = messages.findLast(message => message.role === "assistant");
		if (last?.role !== "assistant") throw new Error("expected assistant message");
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain("rejected by tool admission");
		expect(last.errorMessage).toContain('toolChoice is "none"');
		expect(last.errorMessage).not.toContain("requested tools did not match");
	}, 30_000);

	it("allows a retry after the submitted tool list updates and admits the same calls", async () => {
		const batch = toolCalls(["tool-1", "tool-2"]);
		const steps: ScriptStep[] = [
			{ submittedTools: ["proxy_read", "proxy_bash"], content: batch },
			{ submittedTools: ["read", "bash"], content: batch },
			{ submittedTools: ["read", "bash"], content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { executions, requests, messages } = await run(steps);

		expect(requests).toBe(3);
		expect(executions).toEqual(["read", "bash"]);
		const last = messages.findLast(message => message.role === "assistant");
		if (last?.role !== "assistant") throw new Error("expected assistant message");
		expect(last.stopReason).not.toBe("error");
		expect(last.content.some(block => block.type === "text" && block.text === "done")).toBe(true);
		assertToolPairing(messages);
	}, 30_000);
});
