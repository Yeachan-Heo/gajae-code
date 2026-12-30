#!/usr/bin/env bun
/**
 * Runs one print-mode turn of a compiled `gjc` against a loopback Anthropic
 * server that asks for a single `read` call, and requires the file contents to
 * come back in the tool result. `--smoke-test` proves the bundled parts load;
 * this proves a model turn can execute a tool.
 *
 * Both credential kinds run because OAuth requests rename tools on the wire.
 * No real account or external network endpoint is needed.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModels } from "../packages/ai/src/models";

const TURN_TIMEOUT_MS = 120_000;

interface ContentBlock {
	type: string;
	is_error?: boolean;
	content?: unknown;
}

interface MessagesRequest {
	model: string;
	tools?: { name: string }[];
	messages: { content: string | ContentBlock[] }[];
}

function streamBlock(model: string, contentBlock: object, delta: object, stopReason: string): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_fixture",
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: contentBlock },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

async function verifyToolCall(binaryPath: string, modelId: string, credential: Record<string, string>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tool-call-"));
	try {
		const home = path.join(root, "home");
		const cwd = path.join(root, "work");
		await Promise.all([fs.mkdir(home), fs.mkdir(cwd)]);
		const fixturePath = path.join(cwd, "fixture.txt");
		const fixtureText = crypto.randomUUID();
		await Bun.write(fixturePath, fixtureText);

		const offeredTools: string[][] = [];
		const toolResults: ContentBlock[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
					return new Response(null, { status: 404 });
				}
				const body = new Uint8Array(await request.arrayBuffer());
				const json = request.headers.get("content-encoding") === "gzip" ? Bun.gunzipSync(body) : body;
				const payload: MessagesRequest = JSON.parse(new TextDecoder().decode(json));
				const toolNames = (payload.tools ?? []).map(tool => tool.name);
				offeredTools.push(toolNames);
				const content = payload.messages.at(-1)?.content;
				const results = Array.isArray(content) ? content.filter(block => block.type === "tool_result") : [];
				toolResults.push(...results);
				// Like the real API, call the tool by the name this request offered.
				const readTool = toolNames.find(name => name === "read" || name.endsWith("_read"));
				if (results.length > 0 || !readTool) {
					return streamBlock(
						payload.model,
						{ type: "text", text: "" },
						{ type: "text_delta", text: "done" },
						"end_turn",
					);
				}
				return streamBlock(
					payload.model,
					{ type: "tool_use", id: "toolu_fixture", name: readTool, input: {} },
					{ type: "input_json_delta", partial_json: JSON.stringify({ path: fixturePath }) },
					"tool_use",
				);
			},
		});

		const proc = Bun.spawn([binaryPath, "-p", "--no-session", "--model", `anthropic/${modelId}`, "Read the fixture"], {
			cwd,
			// Not inherited: an ambient credential or GJC_* setting could bypass the loopback server.
			env: {
				PATH: Bun.env.PATH,
				HOME: home,
				TMPDIR: root,
				GJC_DISABLE_AUTO_UPDATE: "1",
				ANTHROPIC_BASE_URL: server.url.origin,
				...credential,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: TURN_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const [result] = toolResults;
		const executed =
			toolResults.length === 1 && !result.is_error && JSON.stringify(result.content).includes(fixtureText);
		if (exitCode !== 0 || !executed) {
			throw new Error(
				[
					`compiled gjc did not complete the read call (exit ${exitCode})`,
					`tool results: ${JSON.stringify(toolResults)}`,
					`tools offered per request: ${JSON.stringify(offeredTools)}`,
					`stdout: ${stdout}`,
					`stderr: ${stderr}`,
				].join("\n"),
			);
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

const binaryArg = process.argv[2];
if (!binaryArg) throw new Error("Usage: bun scripts/verify-release-binary-tool-call.ts <binary>");
const [model] = getBundledModels("anthropic");
if (!model) throw new Error("No bundled Anthropic model to test with");

const credentials = {
	"API key": { ANTHROPIC_API_KEY: "sk-ant-api03-fixture" },
	OAuth: { ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat01-fixture" },
};
for (const [kind, credential] of Object.entries(credentials)) {
	try {
		await verifyToolCall(path.resolve(binaryArg), model.id, credential);
		console.log(`PASS compiled tool call (${kind}, ${model.id})`);
	} catch (error) {
		console.error(`FAIL compiled tool call (${kind}, ${model.id}): ${Error.isError(error) ? error.message : error}`);
		process.exitCode = 1;
	}
}
