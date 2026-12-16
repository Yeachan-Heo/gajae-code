/**
 * Regression test: an SDK session dispatching to `devin-acp` must bind the Devin
 * ACP child to the session's own cwd, never to the host's `process.cwd()`.
 *
 * The real `createAgentSession` stream dispatch runs against the real Devin
 * provider; only the CLI is a stand-in. The stand-in (written per test) speaks a
 * minimal ACP v1 over stdio and answers every prompt with the directory it was
 * spawned in plus the `cwd` it received in `session/new`. Two sessions rooted in
 * different directories run concurrently in one process without any global
 * `chdir`, so each answer can only be correct if the cwd travels per session.
 *
 * Devin CLI itself is not installed here: the traffic is stand-in traffic and no
 * live Devin session is claimed.
 */

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@gajae-code/ai";
import {
	DEVIN_ACP_BASE_URL,
	DEVIN_ACP_CLI_ENV,
	DEVIN_ACP_CONTEXT_WINDOW,
	DEVIN_ACP_MAX_TOKENS,
} from "@gajae-code/ai/providers/devin-acp";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { withTempHome } from "./helpers/temp-home";

const WINDOWS_SKIP = "the Devin CLI stand-in is a POSIX shebang executable";

/**
 * Minimal ACP v1 agent over newline-delimited JSON-RPC. Plain JavaScript with no
 * imports so it runs from a temp directory outside the workspace. Notifications
 * (no `id`, e.g. `session/cancel`) are ignored; unknown requests get -32601.
 */
const STANDIN_SOURCE = `
let sessionCwd = null;
let buffer = "";
const decoder = new TextDecoder();
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\\n");
		if (line.length === 0) continue;
		const message = JSON.parse(line);
		if (message.id === undefined || message.id === null) continue;
		switch (message.method) {
			case "initialize":
				send({
					id: message.id,
					result: {
						protocolVersion: 1,
						agentInfo: { name: "devin-cwd-standin", version: "1.0.0" },
						agentCapabilities: { promptCapabilities: { image: false } },
					},
				});
				break;
			case "session/new":
				sessionCwd = message.params.cwd;
				send({ id: message.id, result: { sessionId: "standin-session" } });
				break;
			case "session/prompt":
				send({
					method: "session/update",
					params: {
						sessionId: message.params.sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: JSON.stringify({ spawnCwd: process.cwd(), sessionCwd }) },
						},
					},
				});
				send({ id: message.id, result: { stopReason: "end_turn" } });
				break;
			default:
				send({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
		}
	}
}
`;

function devinModel(): Model<"devin-acp"> {
	return {
		id: "adaptive",
		name: "adaptive",
		api: "devin-acp",
		provider: "devin",
		baseUrl: DEVIN_ACP_BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEVIN_ACP_CONTEXT_WINDOW,
		maxTokens: DEVIN_ACP_MAX_TOKENS,
	};
}

const tempDirs: TempDir[] = [];
const restoreEnv: Array<() => void> = [];

function createTempDir(prefix: string): TempDir {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir;
}

function setEnvForTest(key: string, value: string): void {
	const previous = process.env[key];
	process.env[key] = value;
	restoreEnv.push(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
}

afterEach(() => {
	for (const restore of restoreEnv.splice(0).reverse()) restore();
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

async function writeStandin(dir: string): Promise<string> {
	const cliPath = path.join(dir, "devin");
	// Absolute interpreter: the provider spawns with a project-safe env, so PATH
	// lookup of `bun` is not something this test should depend on.
	await Bun.write(cliPath, `#!${process.execPath}\n${STANDIN_SOURCE}`);
	await fs.promises.chmod(cliPath, 0o755);
	return cliPath;
}

async function openSession(cwd: string, authStorage: AuthStorage, modelsPath: string): Promise<AgentSession> {
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, modelsPath),
		settings: Settings.isolated({ "bash.autoBackground.enabled": false }),
		agentRegistry: new AgentRegistry(),
		model: devinModel(),
		sessionManager: SessionManager.inMemory(cwd),
		disableExtensionDiscovery: true,
		toolNames: [],
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		enableMcpAutoload: false,
		sdkHostModeSupported: false,
		notificationHostModeSupported: false,
		enableLsp: false,
		skipPythonPreflight: true,
		deferOptionalModelRefresh: true,
	});
	return session;
}

function lastAssistant(session: AgentSession): AssistantMessage {
	for (let index = session.messages.length - 1; index >= 0; index--) {
		const message = session.messages[index];
		if (message.role === "assistant") return message as AssistantMessage;
	}
	throw new Error("session produced no assistant message");
}

/** The stand-in's reply, with both directories canonicalized (macOS /var -> /private/var). */
function reportedCwds(session: AgentSession): { spawnCwd: string; sessionCwd: string } {
	const message = lastAssistant(session);
	expect({ stopReason: message.stopReason, errorMessage: message.errorMessage }).toEqual({
		stopReason: "stop",
		errorMessage: undefined,
	});
	const text = message.content.map(block => (block.type === "text" ? block.text : "")).join("");
	const reply = JSON.parse(text) as { spawnCwd: string; sessionCwd: string | null };
	expect(typeof reply.sessionCwd).toBe("string");
	return { spawnCwd: fs.realpathSync(reply.spawnCwd), sessionCwd: fs.realpathSync(reply.sessionCwd as string) };
}

describe("devin-acp SDK dispatch cwd", () => {
	test.skipIf(process.platform === "win32")(
		`binds each session's Devin child to that session's cwd, not process.cwd() (${WINDOWS_SKIP})`,
		async () => {
			await withTempHome(async () => {
				const hostCwd = process.cwd();
				const support = createTempDir("@devin-cwd-support-");
				const cwdA = createTempDir("@devin-cwd-session-a-");
				const cwdB = createTempDir("@devin-cwd-session-b-");
				const realA = fs.realpathSync(cwdA.path());
				const realB = fs.realpathSync(cwdB.path());
				const realHost = fs.realpathSync(hostCwd);
				// The assertion is only meaningful when neither session lives in the host cwd.
				expect(new Set([realA, realB, realHost]).size).toBe(3);

				setEnvForTest(DEVIN_ACP_CLI_ENV, await writeStandin(support.path()));
				setEnvForTest("GJC_MODEL_PRESET_REGISTRY_DISABLED", "true");
				const modelsPath = path.join(support.path(), "models.json");
				await Bun.write(modelsPath, JSON.stringify({ providers: {} }));
				const authStorage = await AuthStorage.create(path.join(support.path(), "auth.db"));

				const sessions: AgentSession[] = [];
				try {
					const sessionA = await openSession(cwdA.path(), authStorage, modelsPath);
					sessions.push(sessionA);
					const sessionB = await openSession(cwdB.path(), authStorage, modelsPath);
					sessions.push(sessionB);

					// Concurrent turns in one process: a process-global cwd cannot satisfy both.
					await Promise.all([sessionA.prompt("where are you?"), sessionB.prompt("where are you?")]);

					expect(reportedCwds(sessionA)).toEqual({ spawnCwd: realA, sessionCwd: realA });
					expect(reportedCwds(sessionB)).toEqual({ spawnCwd: realB, sessionCwd: realB });
					const scope = sessionB.createBtwConversationScope("Answer this side question.");
					try {
						const [background, btw] = await Promise.all([
							sessionA.runEphemeralTurn({ purpose: "background", promptText: "where?" }),
							sessionB.runEphemeralTurn({ purpose: "btw", turn: { scope, question: "where?" } }),
						]);
						expect(JSON.parse(background.replyText)).toEqual({ spawnCwd: realA, sessionCwd: realA });
						expect(JSON.parse(btw.replyText)).toEqual({ spawnCwd: realB, sessionCwd: realB });
					} finally {
						sessionB.releaseBtwConversationScope(scope);
					}
					// A cold fork replaces the manager on the existing AgentSession. Isolate that
					// boundary without depending on the memory pressure threshold or disk retirement.
					const original = sessionA.sessionManager;
					const successor = SessionManager.inMemory(realB);
					try {
						sessionA.sessionManager = successor;
						await sessionA.prompt("where after replacement?");
						expect(reportedCwds(sessionA)).toEqual({ spawnCwd: realB, sessionCwd: realB });
					} finally {
						sessionA.sessionManager = original;
						await successor.close();
					}
					// No global chdir happened along the way.
					expect(process.cwd()).toBe(hostCwd);
				} finally {
					for (const session of sessions) {
						await session.dispose();
						await session.awaitDisposeCompletion();
						session.modelRegistry.dispose();
						session.settings.close();
					}
					authStorage.close();
				}
			});
		},
	);
});
