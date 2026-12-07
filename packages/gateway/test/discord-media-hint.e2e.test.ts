import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReconnectingGateway } from "../../adapter-discord/src/main";
import type { GatewayConfig } from "../src/config";
import { type GatewayServer, startUnixServer } from "../src/server/server";
import { Store } from "../src/store";
import { attachTestBrokerOwnership, sessionPortFromResponder } from "./session-port.fake";

/**
 * Issue #731: the Discord adapter uploads MEDIA: files itself from its config's
 * mediaDirectories, but the gateway can only see the list the adapter reports on
 * its hello. These tests run the real server: the adapter path checks the hint
 * appears with the reported directories, and a raw hello checks validation.
 */

const live = new Set<ReconnectingGateway>();
let server: GatewayServer | undefined;
let directory: string | undefined;

afterEach(async () => {
	live.clear();
	try {
		await server?.stop();
	} finally {
		server = undefined;
		if (directory !== undefined) {
			await rm(directory, { recursive: true, force: true });
			directory = undefined;
		}
	}
});

const CHANNEL_ORIGIN = { platform: "discord", kind: "channel", conversationId: "chan-1" } as const;
const as = (authorId: string) => ({ mentioned: true, group: true, authorId });

async function startGateway(prompts: string[]): Promise<GatewayConfig> {
	directory = await mkdtemp(join(tmpdir(), "gajaeway-discord-media-hint-"));
	const config: GatewayConfig = {
		schemaVersion: 1,
		home: directory,
		gjc: { agentDir: join(directory, "agent") },
		configPath: join(directory, "config.json"),
		socketPath: join(directory, "gateway.sock"),
		dbPath: join(directory, "gateway.db"),
		logVerbosity: "info",
		model: { preset: "base" },
		channels: { "discord:chan-1": { engagement: "mention-open" as const } },
	};
	const database = await Store.open(config.dbPath);
	const sessionPort = sessionPortFromResponder({
		bind: async (originKey, epoch) => `session-${originKey}-${epoch}`,
		respond: async (_sessionId, _text, systemPreamble) => {
			prompts.push(systemPreamble ?? "");
			return "ok";
		},
	});
	attachTestBrokerOwnership(database, sessionPort, join(directory, "agent"));
	server = await startUnixServer({ config, database, sessionPort, onStop: () => database.close() });
	return config;
}

function adapterFor(config: GatewayConfig, mediaDirectories: readonly string[] | undefined): ReconnectingGateway {
	const gateway = new ReconnectingGateway(
		config.socketPath,
		{ channels: { fetch: async () => undefined }, application: undefined } as never,
		{
			tokenFile: "token",
			token: "redacted",
			configPath: "config",
			channels: {},
			...(mediaDirectories ? { mediaDirectories } : {}),
		} as never,
	);
	// No application owners resolved: the media hint must not depend on them.
	gateway.setAppOwnerIds(undefined);
	live.add(gateway);
	return gateway;
}

test("the adapter's hello enables a Discord hint naming its media directories", async () => {
	const prompts: string[] = [];
	const config = await startGateway(prompts);
	const mediaDirectory = join(config.home, "media");
	const gateway = adapterFor(config, [mediaDirectory]);
	await gateway.connect();
	await Bun.sleep(20);

	await gateway.requestInbound("m-media", CHANNEL_ORIGIN, "hello", as("human-1"));
	for (let attempt = 0; attempt < 200 && prompts.length === 0; attempt++) await Bun.sleep(5);
	expect(prompts).toHaveLength(1);
	const preamble = prompts[0] ?? "";
	expect(preamble).toContain("File attachments:");
	expect(preamble).toContain(`\`${mediaDirectory}\``);
	expect(preamble).toContain("outside fenced code blocks");
	expect(preamble).not.toContain("only files inside the workspace");
});

test("without reported media directories a Discord session gets no file hint", async () => {
	const prompts: string[] = [];
	const config = await startGateway(prompts);
	const gateway = adapterFor(config, undefined);
	await gateway.connect();
	await Bun.sleep(20);

	await gateway.requestInbound("m-no-media", CHANNEL_ORIGIN, "hello", as("human-1"));
	for (let attempt = 0; attempt < 200 && prompts.length === 0; attempt++) await Bun.sleep(5);
	expect(prompts).toHaveLength(1);
	expect(prompts[0] ?? "").not.toContain("File attachments:");
});

test("a hello's mediaDirectories keep only non-empty strings, deduped and trimmed", async () => {
	const prompts: string[] = [];
	const config = await startGateway(prompts);
	const frames: unknown[] = [];
	let buffered = "";
	const socket = await Bun.connect({
		unix: config.socketPath,
		socket: {
			data(_socket, data) {
				buffered += Buffer.from(data).toString();
				const lines = buffered.split("\n");
				buffered = lines.pop() ?? "";
				for (const line of lines) if (line) frames.push(JSON.parse(line) as unknown);
			},
		},
	});
	const send = (value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
	send({
		v: "0.1",
		type: "hello",
		payload: {
			supportedVersions: ["0.1"],
			adapter: { platform: "discord", mediaDirectories: ["", "   ", "/tmp/media-hint-one", "/tmp/media-hint-one", 7] },
		},
	});
	for (let attempt = 0; attempt < 60 && frames.length < 1; attempt++) await Bun.sleep(5);
	send({
		v: "0.1",
		type: "request",
		id: "c1",
		verb: "chat.send",
		params: {
			origin: CHANNEL_ORIGIN,
			text: "hello",
			messageId: "m-raw",
			engagement: { mentioned: true, group: true, authorId: "human-1" },
		},
	});
	for (let attempt = 0; attempt < 200 && prompts.length === 0; attempt++) await Bun.sleep(5);
	socket.end();
	expect(prompts).toHaveLength(1);
	const preamble = prompts[0] ?? "";
	expect(preamble).toContain("`/tmp/media-hint-one`");
	expect(preamble.split("`/tmp/media-hint-one`")).toHaveLength(2);
	expect(preamble).not.toContain("``");
	expect(preamble).not.toContain("`7`");
});
