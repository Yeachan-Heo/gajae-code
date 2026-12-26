import { describe, expect, test } from "bun:test";
import { processResponsesStream } from "@gajae-code/ai/providers/openai-responses-shared";
import type { AssistantMessage, Model, ToolCall } from "@gajae-code/ai/types";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import { createResponsesOutput } from "./helpers";

async function* makeStream(events: unknown[]): AsyncIterable<ResponseStreamEvent> {
	for (const event of events) yield event as ResponseStreamEvent;
}

function makeModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-6.3-astra",
		name: "Astra",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: { supportsVideoRead: true },
		...overrides,
	};
}

function makeCapture() {
	const emitted: Array<Record<string, unknown>> = [];
	const stream = { push: (event: Record<string, unknown>) => emitted.push(event), end: () => {} } as never;
	return { emitted, stream };
}

function toolBlocks(output: AssistantMessage): ToolCall[] {
	return output.content.filter(block => block.type === "toolCall") as ToolCall[];
}

function toolCallEnds(emitted: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
	return emitted.filter(event => event.type === "toolcall_end");
}

const completed = {
	type: "response.completed",
	response: { id: "resp_video", status: "completed", output: [] },
};

describe("Responses stream: native video_read calls", () => {
	test("streams video_metadata_call as a video_read ToolCall with provider metadata", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const item = {
			type: "video_metadata_call",
			id: "vm_1",
			call_id: "call_vm",
			execution: "client",
			video_id: "vid_1",
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
			output,
			stream,
			makeModel(),
		);

		expect(emitted.filter(event => event.type === "toolcall_start")).toEqual([
			expect.objectContaining({ contentIndex: 0 }),
		]);
		expect(toolCallEnds(emitted)).toHaveLength(1);
		expect(toolCallEnds(emitted)[0]).toMatchObject({
			contentIndex: 0,
			toolCall: {
				type: "toolCall",
				id: "call_vm|vm_1",
				name: "video_read",
				arguments: { action: "metadata", video_id: "vid_1" },
				providerMetadata: {
					type: "video_metadata",
					providerItemId: "vm_1",
					execution: "client",
					videoId: "vid_1",
				},
			},
		});
		const blocks = toolBlocks(output);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({
			type: "toolCall",
			id: "call_vm|vm_1",
			name: "video_read",
			arguments: { action: "metadata", video_id: "vid_1" },
			providerMetadata: {
				type: "video_metadata",
				providerItemId: "vm_1",
				execution: "client",
				videoId: "vid_1",
			},
		});
		expect(output.stopReason).toBe("toolUse");
	});

	test("streams video_read_call arguments and replay metadata", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const frames = { fps: 2, crop: { x: 0, y: 0, width: 100, height: 80 }, size: { width: 320, height: 180 } };
		const item = {
			type: "video_read_call",
			status: "completed",
			id: "vr_1",
			call_id: "call_vr",
			execution: "client",
			video_id: "vid_1",
			start_seconds: 1.5,
			end_seconds: 4.25,
			modalities: ["frames", "audio"],
			frames,
			compression: 8,
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
			output,
			stream,
			makeModel(),
		);

		const expectedArgs = {
			action: "read",
			video_id: "vid_1",
			start_seconds: 1.5,
			end_seconds: 4.25,
			modalities: ["frames", "audio"],
			frames,
			compression: 8,
		};
		const expectedMetadata = {
			type: "video_read",
			providerItemId: "vr_1",
			execution: "client",
			videoId: "vid_1",
			startSeconds: 1.5,
			endSeconds: 4.25,
			modalities: ["frames", "audio"],
			frames,
			compression: 8,
		};
		expect(toolCallEnds(emitted)).toHaveLength(1);
		expect(toolCallEnds(emitted)[0]).toMatchObject({
			toolCall: {
				id: "call_vr|vr_1",
				name: "video_read",
				arguments: expectedArgs,
				providerMetadata: expectedMetadata,
			},
		});
		const blocks = toolBlocks(output);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({
			id: "call_vr|vr_1",
			name: "video_read",
			arguments: expectedArgs,
			providerMetadata: expectedMetadata,
		});
		expect(output.stopReason).toBe("toolUse");
	});

	test("ignores video calls when the model is not gated for native video reads", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const item = {
			type: "video_metadata_call",
			id: "vm_1",
			call_id: "call_vm",
			execution: "client",
			video_id: "vid_1",
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
			output,
			stream,
			makeModel({ baseUrl: "https://proxy.example/v1" }),
		);

		expect(emitted.some(event => event.type === "toolcall_start" || event.type === "toolcall_end")).toBe(false);
		expect(toolBlocks(output)).toEqual([]);
		expect(output.stopReason).toBe("stop");
	});

	test("never turns server-executed video calls into local ToolCalls", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const explicitServer = {
			type: "video_read_call",
			id: "vr_server",
			call_id: "call_server",
			execution: "server",
			video_id: "vid_1",
		};
		const fileServer = {
			type: "video_metadata_call",
			id: "vm_file",
			call_id: "call_file",
			file_id: "file_1",
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: explicitServer },
				{ type: "response.output_item.done", output_index: 0, item: explicitServer },
				{ type: "response.output_item.added", output_index: 1, item: fileServer },
				{ type: "response.output_item.done", output_index: 1, item: fileServer },
				completed,
			]),
			output,
			stream,
			makeModel(),
		);

		expect(emitted.some(event => event.type === "toolcall_start" || event.type === "toolcall_end")).toBe(false);
		expect(toolBlocks(output)).toEqual([]);
		expect(output.stopReason).toBe("stop");
	});

	test("materializes a done-only video call once with default metadata fields", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const item = {
			type: "video_read_call",
			status: "completed",
			id: "vr_done",
			call_id: "call_done",
			execution: "client",
			video_id: "vid_1",
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
			output,
			stream,
			makeModel(),
		);

		expect(emitted.some(event => event.type === "toolcall_start")).toBe(false);
		expect(toolCallEnds(emitted)).toHaveLength(1);
		expect(toolCallEnds(emitted)[0]).toMatchObject({
			contentIndex: 0,
			toolCall: {
				id: "call_done|vr_done",
				name: "video_read",
				arguments: { action: "read", video_id: "vid_1" },
				providerMetadata: {
					type: "video_read",
					providerItemId: "vr_done",
					execution: "client",
					videoId: "vid_1",
					startSeconds: 0,
					endSeconds: 0,
					modalities: [],
				},
			},
		});
		const blocks = toolBlocks(output);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toMatchObject({
			id: "call_done|vr_done",
			name: "video_read",
			arguments: { action: "read", video_id: "vid_1" },
		});
		expect(output.stopReason).toBe("toolUse");
	});

	test("normalizes implicit client reads only for submitted ids and completed items", async () => {
		const read = { type: "video_read_call", id: "vrc_1", call_id: "call_1", video_id: "clip", status: "completed" };
		for (const item of [
			read,
			{ ...read, video_id: "unknown" },
			{ ...read, file_id: "foreign" },
			{ ...read, execution: "server" },
			{ ...read, status: "in_progress" },
			{ ...read, execution: "client", status: "incomplete" },
		]) {
			const output = createResponsesOutput();
			const { emitted, stream } = makeCapture();
			const recorded: unknown[] = [];
			await processResponsesStream(
				makeStream([
					{ type: "response.output_item.added", output_index: 0, item },
					{ type: "response.output_item.done", output_index: 0, item },
					completed,
				]),
				output,
				stream,
				makeModel(),
				{ videoReadOffered: true, videoIds: new Set(["clip"]), onOutputItemDone: wire => recorded.push(wire) },
			);
			expect(toolCallEnds(emitted)).toHaveLength(item === read ? 1 : 0);
			expect(toolBlocks(output)).toHaveLength(item === read ? 1 : 0);
			expect(recorded).toEqual(item === read ? [{ ...read, execution: "client" }] : []);
		}
	});

	test("only completed native items can authorize a video read", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const fake = {
			type: "function_call",
			name: "video_read",
			id: "fc_1",
			call_id: "call_1",
			arguments: '{"action":"metadata","video_id":"clip"}',
		};
		const added = {
			type: "video_metadata_call",
			id: "vm_2",
			call_id: "call_2",
			execution: "client",
			video_id: "clip",
		};
		const recorded: unknown[] = [];
		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item: fake },
				{ type: "response.output_item.done", output_index: 0, item: fake },
				{ type: "response.output_item.added", output_index: 1, item: added },
				completed,
			]),
			output,
			stream,
			makeModel(),
			{ onOutputItemDone: item => recorded.push(item) },
		);
		expect(toolBlocks(output)).toEqual([]);
		expect(recorded).toEqual([]);
		expect(toolCallEnds(emitted)).toEqual([]);
	});

	test("ignores duplicate terminal events for a streamed video call", async () => {
		const output = createResponsesOutput();
		const { emitted, stream } = makeCapture();
		const item = {
			type: "video_metadata_call",
			id: "vm_dup",
			call_id: "call_dup",
			execution: "client",
			video_id: "vid_1",
		};

		await processResponsesStream(
			makeStream([
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
			output,
			stream,
			makeModel(),
		);

		expect(emitted.filter(event => event.type === "toolcall_start")).toHaveLength(1);
		expect(toolCallEnds(emitted)).toHaveLength(1);
		expect(toolBlocks(output)).toHaveLength(1);
		expect(output.stopReason).toBe("toolUse");
	});
});
