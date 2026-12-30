import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { visibleWidth } from "@gajae-code/tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { formatAttachTerminalError } from "../src/commands/attach";
import { Settings } from "../src/config/settings";
import { AttachTerminalComponent, runAttachedSessionTerminal } from "../src/modes/attached-session-mode";
import { initTheme } from "../src/modes/theme/theme";
import { AttachedSession, AttachedSessionError, type AttachedSessionTransport } from "../src/sdk/attached-session";
import { SdkClientError } from "../src/sdk/client";
import { SessionRouterError } from "../src/sdk/router";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});

const flush = async (rounds = 10) => {
	for (let i = 0; i < rounds; i += 1) await Bun.sleep(0);
};

async function waitFor(predicate: () => boolean, message = "Condition not reached"): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await Bun.sleep(5);
	}
}

class FakeTransport implements AttachedSessionTransport {
	controls: Array<{ operation: string; input: Record<string, unknown>; options?: Record<string, unknown> }> = [];
	operatorAborts: string[] = [];
	operatorAbortOptions: Array<{ scope: string; options?: { idempotencyKey?: string; expectedSdkRunToken?: string } }> =
		[];
	operatorAbortHandler?: (
		scope: string,
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	) => Promise<Record<string, unknown>> | Record<string, unknown>;
	closeCalls = 0;
	queries: string[] = [];
	info: Record<string, unknown> = {
		sessionId: "child-1",
		name: "review-child",
		cwd: "/tmp/review-child",
		streaming: false,
	};
	asks: Record<string, unknown>[] = [];
	permissions: Record<string, unknown>[] = [];
	gates: Record<string, unknown>[] = [];
	transcriptItems: Record<string, unknown>[] = [
		{ id: "e1", type: "message", role: "user", body: "hello from parent", ts: "2025-01-01T00:00:00.000Z" },
		{
			id: "e2",
			type: "message",
			role: "assistant",
			body: "working on the requested change with a fairly long line that needs wrapping",
			ts: "2025-01-01T00:00:01.000Z",
		},
	];
	turnStatus = "terminal_ok";
	controlHandler?: (
		operation: string,
		input: Record<string, unknown>,
		options?: Record<string, unknown>,
	) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

	async query(
		query: string,
		_input: Record<string, unknown> = {},
		_cursor?: string,
	): Promise<Record<string, unknown>> {
		this.queries.push(query);
		switch (query) {
			case "session.info":
				return { ok: true, result: { ...this.info } };
			case "session.checkpoint":
				return {
					ok: true,
					result: {
						checkpointToken: "cp-7-5",
						checkpoint: { revision: 2, generation: 7, seq: 5, idle: false },
					},
				};
			case "transcript.list":
				return {
					ok: true,
					page: { items: this.transcriptItems, complete: true, revision: "rev-1" },
				};
			case "ask.requests.list":
				return { ok: true, page: { items: [...this.asks], complete: true, revision: "rev-1" } };
			case "permission.requests.list":
				return {
					ok: true,
					result: { sessionId: "child-1", enabled: true, requests: [...this.permissions] },
				};
			case "workflow.gates.list":
				return { ok: true, page: { items: [...this.gates], complete: true, revision: "rev-1" } };
			case "turn.result":
				return { ok: true, result: { status: this.turnStatus } };
			default:
				return { ok: false, error: { code: "unavailable", message: `Unknown query ${query}` } };
		}
	}

	async control(
		operation: string,
		input: Record<string, unknown>,
		options?: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		this.controls.push({ operation, input, ...(options ? { options } : {}) });
		if (this.controlHandler) {
			const override = await this.controlHandler(operation, input, options);
			if (override !== undefined) return override;
		}
		switch (operation) {
			case "ask.answer":
				this.asks = this.asks.filter(ask => ask.id !== input.id);
				return { ok: true, result: { kind: "commit" } };
			case "permission.respond":
				this.permissions = this.permissions.filter(request => request.id !== input.id);
				return { ok: true, result: { accepted: true } };
			case "workflow.gate_answer":
				this.gates = this.gates.filter(gate => gate.gate_id !== input.id);
				return { ok: true, result: { status: "accepted" } };
			case "turn.prompt":
				return {
					ok: true,
					result: {
						commandId: `cmd-${String(input.clientRef)}`,
						turnId: `turn-${String(input.clientRef)}`,
						clientRef: input.clientRef,
					},
				};
			case "turn.steer":
				return { ok: true, result: { accepted: true, queued: true } };
			default:
				return { ok: false, error: { code: "unknown_operation", message: operation } };
		}
	}

	async operatorAbort(
		scope: string,
		options?: { idempotencyKey?: string; expectedSdkRunToken?: string },
	): Promise<Record<string, unknown>> {
		this.operatorAborts.push(scope);
		this.operatorAbortOptions.push({ scope, options });
		if (this.operatorAbortHandler) return await this.operatorAbortHandler(scope, options);
		return { aborted: true, turn: "stopped" };
	}

	async closeSession(): Promise<Record<string, unknown>> {
		this.closeCalls += 1;
		return { status: "closed" };
	}
}

function appendPending(transport: FakeTransport): void {
	transport.asks = [
		{
			id: "ask-1",
			question: "Which plan should I implement?",
			options: ["Plan A", "Plan B"],
			interaction: "selector",
			controls: [],
			recommendedIndex: 0,
		},
	];
	transport.permissions = [
		{
			id: "perm-1",
			toolCall: {
				toolCallId: "tool-1",
				toolName: "bash",
				title: "echo hi",
				kind: "execute",
				status: "pending",
				rawInput: { command: "echo hi" },
				content: [{ type: "content", content: { type: "text", text: "$ echo hi" } }],
				locations: [{ path: "/tmp/review-child" }],
			},
			options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
			expiresAt: "2099-01-01T00:00:00.000Z",
		},
	];
	transport.gates = [
		{
			gate_id: "gate-1",
			tag: "pending",
			stage: "plan",
			kind: "approval",
			schema: { type: "object", properties: { decision: { enum: ["approve"] } } },
			context: { title: "Approve the plan?" },
			options: [{ value: { decision: "approve" }, label: "Approve" }],
		},
	];
}

async function setup(options: { controlMode?: boolean; pending?: boolean } = {}) {
	const transport = new FakeTransport();
	if (options.pending) appendPending(transport);
	const attached = new AttachedSession({
		agentDir: "/unused",
		sessionId: "child-1",
		pollIntervalMs: 0,
		controlMode: options.controlMode === true,
		transport,
	});
	await attached.start();
	attached.receiveAttachment(7, false);
	let detached = 0;
	const component = new AttachTerminalComponent(
		attached,
		() => {
			detached += 1;
		},
		() => {},
	);
	const view = (columns = 120, rows = 36) => {
		Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });
		const lines = component.render(columns);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
		expect(lines.length).toBeLessThanOrEqual(rows);
		return Bun.stripANSI(lines.join("\n"));
	};
	await waitFor(() => view().includes("hello from parent"), "Attach transcript never loaded");
	const keys = (...inputs: string[]) => {
		for (const input of inputs) component.handleInput(input);
	};
	const dispose = async () => {
		component.dispose();
		await attached.stop();
	};
	return { transport, attached, component, view, keys, dispose, detached: () => detached };
}

describe("attached session terminal mode", () => {
	test("renders the target/control-mode banner, focused composer label, and refuses read-only control entry", async () => {
		const ctx = await setup();
		const banner = ctx.view(120, 36);
		expect(banner).toContain("Target: review-child");
		expect(banner).toContain("Session: child-1 · parent-owned");
		expect(banner).toContain("[connected]");
		expect(banner).toContain("Mode: READ-ONLY");
		expect(banner).toContain("p:pending(0)");
		expect(banner).toContain("c:toggle");
		expect(banner).toContain("X:close");

		ctx.keys("i");
		expect(ctx.component.hub.sessions.composing).toBe(false);
		expect(ctx.view()).toContain("Read-only attach · press c to enable controls.");
		expect(ctx.transport.controls).toHaveLength(0);

		ctx.keys("c");
		expect(ctx.attached.controlMode).toBe(true);
		expect(ctx.view()).toContain("Mode: CONTROL");
		ctx.keys("i");
		expect(ctx.component.hub.sessions.composing).toBe(true);
		expect(ctx.view()).toContain("Prompt review-child · GJC · idle");
		// Composer letters are text, never attach shortcuts.
		for (const char of "cpxX") ctx.keys(char);
		expect(ctx.attached.controlMode).toBe(true);
		expect(ctx.component.closeArmed).toBe(false);
		expect(ctx.component.hub.sessions.composing).toBe(true);
		expect(ctx.view()).toContain("cpxX");
		ctx.keys("\x1b");
		expect(ctx.component.hub.sessions.composing).toBe(false);
		await ctx.dispose();
	});

	test("updates a late-join view mid-message and mid-tool, then replaces live output with the reloaded transcript", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.attached.ingestFrame(
			{
				name: "message_update",
				body: {
					event: {
						type: "message_update",
						message: { role: "assistant", content: [{ type: "text", text: "streaming live partial" }] },
					},
				},
				sessionId: "child-1",
				generation: 7,
				seq: 6,
			},
			7,
			true,
		);
		await waitFor(() => ctx.view().includes("streaming live partial"));
		ctx.attached.ingestFrame(
			{
				name: "tool_execution_start",
				body: {
					event: {
						type: "tool_execution_start",
						toolCallId: "tool-live",
						toolName: "bash",
						args: { command: "bun test" },
					},
				},
				sessionId: "child-1",
				generation: 7,
				seq: 7,
			},
			7,
			true,
		);
		await waitFor(() => ctx.view().includes("bun test"));
		ctx.transport.transcriptItems = [
			...ctx.transport.transcriptItems,
			{ id: "e3", type: "message", role: "assistant", body: "final live answer", ts: "2025-01-01T00:00:02.000Z" },
		];
		ctx.attached.ingestFrame(
			{
				name: "message_end",
				body: {
					event: {
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "final live answer" }] },
					},
				},
				sessionId: "child-1",
				generation: 7,
				seq: 8,
			},
			7,
			true,
		);
		await waitFor(() => ctx.view().includes("final live answer"));
		expect(ctx.view()).not.toContain("streaming live partial");
		await ctx.dispose();
	});

	test("preserves the target draft across Ctrl+S composer back-out and Escape restores roster before detach", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.keys("i");
		for (const char of "keep this draft") ctx.keys(char);
		// Ctrl+S maps to the hub back key; inside the composer it leaves composition without detaching.
		ctx.keys("\x13");
		expect(ctx.component.hub.sessions.composing).toBe(false);
		expect(ctx.detached()).toBe(0);
		ctx.keys("i");
		expect(ctx.view()).toContain("keep this draft");
		ctx.keys("\x1b");
		expect(ctx.component.hub.sessions.composing).toBe(false);
		expect(ctx.detached()).toBe(0);

		ctx.keys("\x1b");
		expect(ctx.view()).toContain("Sessions [1]");
		expect(ctx.view()).toContain("Enter:focus");
		expect(ctx.detached()).toBe(0);
		ctx.keys("\x1b");
		await flush();
		expect(ctx.detached()).toBe(1);
		await ctx.dispose();
	});

	test("presents pending ask, permission, and workflow gate through existing SDK controls exactly once", async () => {
		const ctx = await setup({ pending: true });
		ctx.keys("p");
		let view = ctx.view();
		expect(view).toContain("Pending interactions [3]");
		expect(view).toContain("[ASK] Which plan should I implement?");
		expect(view).toContain("[PERMISSION] echo hi");
		expect(view).toContain("[WORKFLOW GATE] Approve the plan?");

		// Read-only Enter refuses to enter answer mode.
		ctx.keys("\r");
		expect(ctx.view()).toContain("Read-only attach · press c to enable controls.");
		expect(ctx.transport.controls).toHaveLength(0);

		ctx.keys("c");
		expect(ctx.view()).toContain("CONTROL");
		// Ask selector: choose Plan B and submit once.
		ctx.keys("\r");
		expect(ctx.view()).toContain("Plan A");
		ctx.keys("j");
		ctx.keys("\r");
		await flush();
		expect(ctx.transport.controls.filter(call => call.operation === "ask.answer")).toHaveLength(1);
		expect(ctx.transport.controls.find(call => call.operation === "ask.answer")?.input).toMatchObject({
			id: "ask-1",
			answer: { kind: "value", value: "Plan B" },
		});
		expect(ctx.attached.pendingCount).toBe(2);

		// Permission option submit; the canonical payload exposes title and actionable input.
		view = ctx.view();
		expect(view).toContain("[PERMISSION] echo hi");
		expect(view).toContain("Tool: bash");
		expect(view).toContain("Requested action: echo hi");
		expect(view).toContain("$ echo hi");
		expect(view).toContain("Allow once");
		ctx.keys("\r");
		ctx.keys("\r");
		await flush();
		expect(ctx.transport.controls.filter(call => call.operation === "permission.respond")).toHaveLength(1);
		expect(ctx.transport.controls.find(call => call.operation === "permission.respond")?.input).toMatchObject({
			sessionId: "child-1",
			id: "perm-1",
			optionId: "allow",
		});
		expect(ctx.attached.pendingCount).toBe(1);

		// Workflow gate answer and automatic return to hub when the list is empty.
		ctx.keys("\r");
		ctx.keys("\r");
		await flush();
		expect(ctx.transport.controls.filter(call => call.operation === "workflow.gate_answer")).toHaveLength(1);
		expect(ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.input).toMatchObject({
			id: "gate-1",
			response: { decision: "approve" },
			expectedSessionId: "child-1",
		});
		expect(
			ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.options?.idempotencyKey,
		).toBeString();
		expect(ctx.attached.pendingCount).toBe(0);
		await waitFor(() => ctx.component.pending === undefined);
		expect(ctx.view()).toContain("Target: review-child");
		await ctx.dispose();
	});

	test("attached permission approval requires action details and offers full detail inspection", async () => {
		const ctx = await setup({ controlMode: true });
		const longCommand = Array.from({ length: 40 }, (_, index) => `echo line-${index}`).join("\n");
		ctx.transport.permissions = [
			{
				id: "perm-long",
				toolCall: {
					toolCallId: "tool-long",
					toolName: "bash",
					title: longCommand,
					kind: "execute",
					status: "pending",
					rawInput: { command: longCommand },
					content: [{ type: "content", content: { type: "text", text: `$ ${longCommand}` } }],
				},
				options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
				expiresAt: "2099-01-01T00:00:00.000Z",
			},
		];
		await ctx.attached.refreshPending();
		ctx.keys("p");
		let view = ctx.view(120, 30);
		expect(view).toContain("Requested action: echo line-0");
		expect(view).toContain("d:full details");
		expect(view).toContain("Allow once");
		ctx.keys("d");
		view = ctx.view(120, 30);
		expect(view).toContain("j/k:scroll");
		expect(view).toContain("$ echo line-0");
		expect(view).not.toContain("Allow once");
		for (let index = 0; index < 35; index += 1) ctx.keys("j");
		expect(ctx.view(120, 30)).toContain("echo line-35");
		ctx.keys("\x1b");
		expect(ctx.view(120, 30)).toContain("Allow once");
		await ctx.dispose();
	});

	test("attached permission approval is disabled when action details are unavailable", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.transport.permissions = [
			{
				id: "perm-missing",
				toolCall: { toolName: "bash" },
				options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
				expiresAt: "2099-01-01T00:00:00.000Z",
			},
		];
		await ctx.attached.refreshPending();
		ctx.keys("p");
		const view = ctx.view(120, 30);
		expect(view).toContain("Action details unavailable; approval is disabled.");
		expect(view).not.toContain("Allow once");
		ctx.keys("\r");
		expect(ctx.view(120, 30)).toContain("Permission action details unavailable; approval is disabled.");
		ctx.keys("d");
		expect(ctx.view(120, 30)).toContain("Permission action details unavailable; approval is disabled.");
		expect(ctx.transport.controls).toHaveLength(0);
		await ctx.dispose();
	});

	test("approval gates expose request-changes and require nonblank comments before submitting", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.transport.gates = [
			{
				gate_id: "gate-approval",
				tag: "pending",
				stage: "ralplan",
				kind: "approval",
				schema: {
					type: "object",
					properties: {
						decision: { type: "string", enum: ["approve", "request-changes", "reject"] },
						comments: { type: "string", description: "required when requesting changes" },
					},
					required: ["decision"],
					additionalProperties: false,
					anyOf: [
						{ properties: { decision: { enum: ["approve", "reject"] } } },
						{
							properties: {
								decision: { const: "request-changes" },
								comments: { type: "string", pattern: "\\S" },
							},
							required: ["comments"],
						},
					],
				},
				context: { title: "Approve the plan?" },
				options: [
					{ value: { decision: "approve" }, label: "approve" },
					{ value: { decision: "reject" }, label: "reject" },
				],
			},
		];
		await ctx.attached.refreshPending();
		ctx.keys("p");
		expect(ctx.view()).toContain("request-changes");
		expect(ctx.view()).toContain("(comments required)");
		ctx.keys("\r");
		ctx.keys("j");
		ctx.keys("\r");
		expect(ctx.view()).toContain("Comments for request-changes:");
		expect(ctx.transport.controls).toHaveLength(0);
		ctx.keys(" ");
		ctx.keys("\r");
		await flush();
		expect(ctx.transport.controls).toHaveLength(0);
		expect(ctx.attached.pendingCount).toBe(1);
		expect(ctx.view()).toContain("Enter non-empty comments.");
		ctx.keys("\x1b");
		ctx.keys("\r");
		ctx.keys("j");
		ctx.keys("\r");
		for (const char of "Please revise") ctx.keys(char);
		expect(ctx.view()).toContain("Please revise");
		ctx.keys("\r");
		await waitFor(() => ctx.transport.controls.some(call => call.operation === "workflow.gate_answer"));
		expect(ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.input).toMatchObject({
			id: "gate-approval",
			response: { decision: "request-changes", comments: "Please revise" },
		});
		await ctx.dispose();
	});

	test("multi-select workflow gates toggle locally and submit the complete selection on commit", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.transport.gates = [
			{
				gate_id: "gate-multi",
				tag: "pending",
				stage: "deep-interview",
				kind: "ask",
				schema: {
					type: "object",
					properties: {
						selected: {
							type: "array",
							items: { type: "string", enum: ["Alpha", "Beta"] },
							uniqueItems: true,
						},
					},
					additionalProperties: false,
				},
				context: {
					title: "Pick directions",
					stage_state: { multi: true, allow_empty: false },
				},
				options: [
					{ value: { selected: ["Alpha"] }, label: "Alpha" },
					{ value: { selected: ["Beta"] }, label: "Beta" },
				],
			},
		];
		await ctx.attached.refreshPending();
		ctx.keys("p");
		ctx.keys("\r");
		expect(ctx.view()).toContain("[ ] Alpha");
		ctx.keys("\r");
		await flush();
		expect(ctx.transport.controls).toHaveLength(0);
		expect(ctx.view()).toContain("Select at least one option.");
		ctx.keys(" ");
		ctx.keys("j");
		ctx.keys(" ");
		await flush();
		expect(ctx.transport.controls).toHaveLength(0);
		expect(ctx.attached.pendingCount).toBe(1);
		expect(ctx.view()).toContain("[x] Alpha");
		expect(ctx.view()).toContain("[x] Beta");
		ctx.keys("\r");
		await waitFor(() => ctx.transport.controls.some(call => call.operation === "workflow.gate_answer"));
		expect(ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.input).toMatchObject({
			id: "gate-multi",
			response: { selected: ["Alpha", "Beta"] },
		});
		await ctx.dispose();
	});

	test("free-text pending answers accept c and p without toggling controls or closing the pending view", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.transport.asks = [
			{
				id: "ask-free",
				question: "Describe the plan",
				interaction: "custom_editor",
				editor: { title: "Custom answer", prefill: "" },
				options: [],
				controls: [],
			},
		];
		ctx.transport.gates = [
			{
				gate_id: "gate-free",
				tag: "pending",
				stage: "ralplan",
				kind: "ask",
				schema: {
					type: "object",
					properties: {
						custom: { type: "string" },
						other: { type: "boolean" },
						action: { type: "string" },
					},
				},
				context: { title: "Free-form gate", prompt: "Type the plan" },
			},
		];
		await ctx.attached.refreshPending();
		ctx.keys("p");
		expect(ctx.view()).toContain("[ASK] Describe the plan");
		ctx.keys("\r");
		expect(ctx.view()).toContain("Enter:submit");
		const answer = "c p custom plan";
		for (const char of answer) ctx.keys(char);
		expect(ctx.attached.controlMode).toBe(true);
		expect(ctx.component.pending).toBeDefined();
		expect(ctx.view()).toContain(answer);
		ctx.keys("\r");
		await waitFor(() => ctx.transport.controls.some(call => call.operation === "ask.answer"));
		expect(ctx.transport.controls.find(call => call.operation === "ask.answer")?.input).toMatchObject({
			id: "ask-free",
			answer: { kind: "value", value: answer },
		});
		expect(ctx.attached.controlMode).toBe(true);
		await waitFor(() => ctx.view().includes("Answer submitted."));

		await waitFor(() => ctx.view().includes("[WORKFLOW GATE] Free-form gate"));
		ctx.keys("\r");
		expect(ctx.view()).toContain("Enter:submit");
		for (const char of "pc") ctx.keys(char);
		expect(ctx.attached.controlMode).toBe(true);
		expect(ctx.component.pending).toBeDefined();
		expect(ctx.view()).toContain("pc");
		ctx.keys("\r");
		await waitFor(() => ctx.transport.controls.some(call => call.operation === "workflow.gate_answer"));
		expect(ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.input).toMatchObject({
			id: "gate-free",
			response: { selected: [], other: true, custom: "pc", action: "answer" },
			expectedSessionId: "child-1",
		});
		await ctx.dispose();
	});

	test("pending notices render host error text as a sanitized single line and CLI errors are terminal-safe", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.transport.asks = [
			{
				id: "ask-1",
				question: "Plan?",
				interaction: "custom_editor",
				editor: { title: "Answer", prefill: "" },
				options: [],
				controls: [],
			},
		];
		ctx.transport.controlHandler = operation => {
			if (operation === "ask.answer") {
				return {
					ok: false,
					error: {
						code: "host_failure",
						message: "Host failed \x1b]0;owned-title\x07\nsecond line",
					},
				};
			}
			return undefined;
		};
		await ctx.attached.refreshPending();
		ctx.keys("p");
		ctx.keys("\r");
		ctx.keys("x");
		ctx.keys("\r");
		await waitFor(() => ctx.view().includes("Host failed"));
		const raw = ctx.component.render(120).join("\n");
		expect(raw).not.toContain("\x1b]0;");
		expect(raw).not.toContain("owned-title");
		const noticeRawLine = raw.split("\n").find(line => line.includes("Host failed"));
		expect(noticeRawLine).toBeDefined();
		expect(noticeRawLine).not.toContain("\x07");
		expect(noticeRawLine).not.toContain("\x1b]");
		const noticeLine = Bun.stripANSI(noticeRawLine ?? "");
		expect(noticeLine).toContain("second line");

		const formatted = formatAttachTerminalError(new Error("Host failed \x1b]52;c;ZXZpbA==\x07\nsecond line"));
		expect(formatted).not.toContain("\x1b");
		expect(formatted).not.toContain("ZXZpbA==");
		expect(formatted).not.toContain("\n");
		expect(formatted).toContain("Host failed");
		expect(formatted).toContain("second line");
		await ctx.dispose();
	});

	test("destructive close needs control mode and y confirmation; detach and cancel stay separate", async () => {
		const ctx = await setup();
		ctx.keys("X");
		expect(ctx.view()).toContain("Closing a session requires control mode");
		expect(ctx.component.closeArmed).toBe(false);
		ctx.keys("c");
		ctx.keys("X");
		expect(ctx.component.closeArmed).toBe(true);
		expect(ctx.view()).toContain("Close session child-1?");
		expect(ctx.view()).toContain("Press y to confirm");
		ctx.keys("n");
		expect(ctx.component.closeArmed).toBe(false);
		expect(ctx.transport.closeCalls).toBe(0);
		ctx.keys("X");
		ctx.keys("y");
		await waitFor(() => ctx.transport.closeCalls === 1);
		expect(ctx.attached.connectionState).toBe("closed");
		expect(ctx.view()).toContain("closed");
		await ctx.dispose();

		const cancelCtx = await setup({ controlMode: true });
		await cancelCtx.attached.prompt(cancelCtx.attached.handle, "run", "cancel-turn");
		cancelCtx.keys("x");
		await waitFor(() => cancelCtx.transport.operatorAborts.length === 1);
		await waitFor(() => cancelCtx.view().includes("Cancellation requested for the active turn."));
		expect(cancelCtx.transport.operatorAborts).toEqual(["turn"]);
		expect(cancelCtx.transport.closeCalls).toBe(0);
		await cancelCtx.dispose();
	});

	test("reuses an unresolved cancellation key while the same turn remains authoritative", async () => {
		const ctx = await setup({ controlMode: true });
		let calls = 0;
		ctx.transport.operatorAbortHandler = () => {
			calls += 1;
			if (calls === 1) throw new AttachedSessionError("ambiguous", "Cancellation response was lost.");
			return { aborted: true, turn: "stopped" };
		};
		try {
			await ctx.attached.prompt(ctx.attached.handle, "first", "turn-a");
			await expect(ctx.attached.cancelActiveTurn("turn")).rejects.toThrow("Cancellation response was lost.");
			await ctx.attached.cancelActiveTurn("turn");
			const attempts = ctx.transport.operatorAbortOptions;
			expect(attempts).toHaveLength(2);
			expect(attempts[0]?.options?.idempotencyKey).toBe(attempts[1]?.options?.idempotencyKey);
			expect(attempts[0]?.options?.expectedSdkRunToken).toBe("cmd-turn-a:turn-turn-a");
			expect(attempts[1]?.options?.expectedSdkRunToken).toBe("cmd-turn-a:turn-turn-a");
		} finally {
			await ctx.dispose();
		}
	});

	test("does not replay an unresolved cancellation key for a successor turn", async () => {
		const ctx = await setup({ controlMode: true });
		let calls = 0;
		ctx.transport.operatorAbortHandler = () => {
			calls += 1;
			if (calls === 1) throw new AttachedSessionError("ambiguous", "Cancellation response was lost.");
			return { aborted: true, turn: "stopped" };
		};
		try {
			await ctx.attached.prompt(ctx.attached.handle, "first", "turn-a");
			await expect(ctx.attached.cancelActiveTurn("turn")).rejects.toThrow("Cancellation response was lost.");
			await ctx.attached.prompt(ctx.attached.handle, "second", "turn-b");
			await ctx.attached.cancelActiveTurn("turn");
			const attempts = ctx.transport.operatorAbortOptions;
			expect(attempts).toHaveLength(2);
			expect(attempts[1]?.options?.idempotencyKey).not.toBe(attempts[0]?.options?.idempotencyKey);
			expect(attempts[1]?.options?.expectedSdkRunToken).toBe("cmd-turn-b:turn-turn-b");
		} finally {
			await ctx.dispose();
		}
	});

	test("offers Other and clarification responses for ask gates with listed choices", async () => {
		const ctx = await setup({ controlMode: true });
		const schema = {
			type: "object",
			properties: {
				selected: { type: "array", items: { type: "string", enum: ["Option A", "Option B"] } },
				other: { type: "boolean" },
				custom: { type: "string" },
				action: { type: "string", enum: ["answer", "clarify"] },
				question: { type: "string" },
			},
			anyOf: [
				{ type: "object", properties: { action: { const: "answer" } } },
				{
					type: "object",
					properties: { other: { const: true }, custom: { type: "string" }, action: { const: "answer" } },
				},
				{ type: "object", properties: { action: { const: "clarify" }, question: { type: "string" } } },
			],
		};
		const askGate = (gateId: string) => ({
			gate_id: gateId,
			tag: "pending",
			stage: "ask",
			kind: "question",
			schema,
			context: { title: "Pick one", prompt: "Which option?" },
			options: [
				{ label: "Option A", value: { selected: ["Option A"] } },
				{ label: "Option B", value: { selected: ["Option B"] } },
			],
		});
		try {
			ctx.transport.gates = [askGate("gate-other")];
			await ctx.attached.refreshPending();
			ctx.keys("p");
			expect(ctx.view()).toContain("Other (type your own)");
			expect(ctx.view()).toContain("Clarify (ask a question)");
			ctx.keys("\r");
			ctx.keys("j");
			ctx.keys("j");
			ctx.keys("\r");
			ctx.keys("my custom answer");
			ctx.keys("\r");
			await waitFor(() => ctx.transport.controls.some(call => call.operation === "workflow.gate_answer"));
			expect(ctx.transport.controls.find(call => call.operation === "workflow.gate_answer")?.input).toMatchObject({
				id: "gate-other",
				response: { selected: [], other: true, custom: "my custom answer", action: "answer" },
			});
			await waitFor(() => ctx.attached.pendingCount === 0);
			await flush();
			ctx.transport.gates = [askGate("gate-clarify")];
			await ctx.attached.refreshPending();
			await waitFor(() => ctx.attached.pendingCount === 1);
			ctx.keys("p");
			expect(ctx.view()).toContain("Pick one");
			ctx.keys("\r");
			ctx.keys("j");
			ctx.keys("j");
			ctx.keys("j");
			ctx.keys("\r");
			ctx.keys("Which option is safest?");
			ctx.keys("\r");
			await waitFor(
				() => ctx.transport.controls.filter(call => call.operation === "workflow.gate_answer").length === 2,
			);
			expect(
				ctx.transport.controls.filter(call => call.operation === "workflow.gate_answer")[1]?.input,
			).toMatchObject({
				id: "gate-clarify",
				response: { action: "clarify", question: "Which option is safest?" },
			});
		} finally {
			await ctx.dispose();
		}
	});

	test("keeps the attach terminal alive in a retrying state after a readiness timeout and recovers", async () => {
		const terminal = new VirtualTerminal(120, 36);
		const transport = new FakeTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		const startSpy = spyOn(attached, "start").mockRejectedValueOnce(
			new AttachedSessionError(
				"timeout",
				"Timed out waiting for SDK session child-1 to attach; background retries continue.",
			),
		);
		const running = runAttachedSessionTerminal(attached, { terminal });
		try {
			await waitFor(() => {
				const screen = terminal.getViewport().join("\n");
				return screen.includes("[connecting…]") && screen.includes("retrying until it becomes available");
			});
			expect(attached.connectionState).toBe("connecting");
			attached.receiveAttachment(7, false);
			await waitFor(() => terminal.getViewport().join("\n").includes("[connected]"));
			expect(attached.connectionState).toBe("attached");
			terminal.sendInput("\x03");
			await Promise.race([running.then(() => "done" as const), Bun.sleep(2_000).then(() => "timeout" as const)]);
			expect(attached.connectionState).toBe("closed");
		} finally {
			startSpy.mockRestore();
			terminal.sendInput("\x03");
			await Promise.race([running, Bun.sleep(100)]);
		}
	});

	test("keeps the attach terminal retrying after a lost initial transcript response and refreshes on reconnect", async () => {
		class LostSnapshotTransport extends FakeTransport {
			transcriptCalls = 0;
			override async query(
				query: string,
				input: Record<string, unknown> = {},
				cursor?: string,
			): Promise<Record<string, unknown>> {
				if (query === "transcript.list") {
					this.transcriptCalls += 1;
					if (this.transcriptCalls === 1)
						throw new SessionRouterError("ambiguous", "lost initial transcript response");
				}
				return await super.query(query, input, cursor);
			}
		}
		const terminal = new VirtualTerminal(120, 36);
		const transport = new LostSnapshotTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		const running = runAttachedSessionTerminal(attached, { terminal });
		try {
			await waitFor(() => {
				const screen = terminal.getViewport().join("\n");
				return screen.includes("[reconnecting…]") && screen.includes("retrying and refreshing the snapshot");
			});
			expect(attached.connectionState).toBe("reconnecting");
			attached.receiveAttachment(7, true);
			await waitFor(() => terminal.getViewport().join("\n").includes("[connected]"));
			await waitFor(() => terminal.getViewport().join("\n").includes("working on the requested change"));
			expect(transport.transcriptCalls).toBeGreaterThanOrEqual(2);
			terminal.sendInput("\x03");
			await Promise.race([running.then(() => "done" as const), Bun.sleep(2_000).then(() => "timeout" as const)]);
			expect(attached.connectionState).toBe("closed");
		} finally {
			terminal.sendInput("\x03");
			await Promise.race([running, Bun.sleep(100)]);
		}
	});

	test("keeps the attach terminal open and retries an uncertain snapshot response without a socket reconnect", async () => {
		class UncertainSnapshotTransport extends FakeTransport {
			transcriptCalls = 0;
			override async query(
				query: string,
				input: Record<string, unknown> = {},
				cursor?: string,
			): Promise<Record<string, unknown>> {
				if (query === "transcript.list") {
					this.transcriptCalls += 1;
					if (this.transcriptCalls === 1) {
						throw new SdkClientError(
							"uncertain_after_send",
							"SDK session request deadline elapsed after dispatch.",
						);
					}
				}
				return await super.query(query, input, cursor);
			}
		}
		const terminal = new VirtualTerminal(120, 36);
		const transport = new UncertainSnapshotTransport();
		const attached = new AttachedSession({
			agentDir: "/unused",
			sessionId: "child-1",
			pollIntervalMs: 0,
			controlMode: true,
			transport,
		});
		const running = runAttachedSessionTerminal(attached, { terminal });
		try {
			await waitFor(() => {
				const screen = terminal.getViewport().join("\n");
				return screen.includes("[reconnecting…]") && screen.includes("retrying and refreshing the snapshot");
			});
			expect(attached.connectionState).toBe("reconnecting");
			await waitFor(() => terminal.getViewport().join("\n").includes("[connected]"));
			await waitFor(() => terminal.getViewport().join("\n").includes("working on the requested change"));
			expect(transport.transcriptCalls).toBeGreaterThanOrEqual(2);
			terminal.sendInput("\x03");
			await Promise.race([running.then(() => "done" as const), Bun.sleep(2_000).then(() => "timeout" as const)]);
			expect(attached.connectionState).toBe("closed");
		} finally {
			terminal.sendInput("\x03");
			await Promise.race([running, Bun.sleep(100)]);
		}
	});

	test("shows reconnect and unavailable state feedback and recovers after reattachment", async () => {
		const ctx = await setup({ controlMode: true });
		ctx.attached.markReconnecting();
		await flush();
		let view = ctx.view();
		expect(view).toContain("reconnecting…");
		expect(view).toContain("[reconnecting…]");
		ctx.attached.receiveAttachment(7, false);
		await waitFor(() => ctx.view().includes("[connected]"));
		ctx.attached.markUnavailable();
		await flush();
		view = ctx.view();
		expect(view).toContain("unavailable");
		expect(view).toContain("[unavailable]");
		ctx.attached.receiveAttachment(7, false);
		await waitFor(() => ctx.view().includes("[connected]"));
		ctx.attached.receiveAttachment(8, false);
		await waitFor(() => ctx.view().includes("Session host generation changed; live view refreshed."));
		expect(ctx.attached.generation).toBe(1);
		await ctx.dispose();
	});

	test("renders narrow and wide layouts without exceeding viewport and preserves manual scroll with global g/G keys", async () => {
		const ctx = await setup({ controlMode: true });
		const longItems = Array.from({ length: 30 }, (_, index) => ({
			id: `long-${index}`,
			type: "message",
			role: index % 2 === 0 ? "user" : "assistant",
			body: `entry ${index} — 한글 CJK content for wrapping and scrolling ${"x".repeat(30)}`,
			ts: `2025-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
		}));
		ctx.transport.transcriptItems = longItems;
		ctx.attached.ingestFrame(
			{
				name: "message_end",
				body: { event: { type: "message_end", message: { role: "assistant", content: [] } } },
				sessionId: "child-1",
				generation: 7,
				seq: 6,
			},
			7,
			true,
		);
		await waitFor(() => ctx.view(120, 36).includes("entry 29"));
		// Default follows tail: bottom entry visible.
		expect(ctx.view(120, 36)).toContain("entry 29");
		ctx.keys("g");
		await flush();
		expect(ctx.view(120, 36)).toContain("entry 0");
		expect(ctx.view(80, 24)).toContain("entry 0");
		ctx.keys("G");
		await flush();
		expect(ctx.view(160, 48)).toContain("entry 29");
		// Narrow layout replaces roster with detail but remains within width and keeps the escape path.
		const narrow = ctx.view(60, 20);
		expect(narrow).toContain("Target: review-child");
		expect(narrow).toContain("Session: child-1 · parent-owned");
		expect(narrow).toContain("Esc/ctrl+s:roster");
		const narrowest = ctx.view(48, 36);
		expect(narrowest).toContain("parent-owned");
		expect(narrowest).toContain("[connected]");
		expect(narrowest).toContain("p:pending(0)");
		expect(narrowest).toContain("Esc/ctrl+s:roster");
		await ctx.dispose();
	});

	test("compact terminal keeps attach connection, mode, and control guidance visible", async () => {
		const previousRows = process.stdout.rows;
		const ctx = await setup();
		try {
			const compact = ctx.view(80, 8);
			expect(compact).toContain("[connected]");
			expect(compact).toContain("READ-ONLY");
			expect(compact).toContain("p:pending(0)");
			expect(compact).toContain("x:cancel");
			expect(compact).toContain("X:close");
			expect(compact).toContain("working on the requested change");
			const compactNoHint = ctx.view(80, 5);
			expect(compactNoHint).toContain("[connected]");
			expect(compactNoHint).toContain("READ-ONLY");
			expect(compactNoHint).toContain("x:cancel");
			expect(compactNoHint).toContain("X:close");
			const narrow = ctx.view(48, 5);
			expect(narrow).toContain("[connected]");
			expect(narrow).toContain("READ-ONLY");
			expect(narrow).toContain("p:0");
			expect(narrow).toContain("x:cancel");
			expect(narrow).toContain("X:close");
			ctx.keys("c");
			expect(ctx.view(80, 8)).toContain("CONTROL");
		} finally {
			await ctx.dispose();
			Object.defineProperty(process.stdout, "rows", { value: previousRows, configurable: true });
		}
	});
});
