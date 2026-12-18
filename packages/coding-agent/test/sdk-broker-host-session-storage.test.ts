/**
 * A real broker `session.resume` of a transcript that exists only in a host-supplied session
 * store. The broker must admit the saved session through that store (the filesystem inventory
 * cannot see it), launch a real session host that resumes from it, and refuse when the
 * configured store cannot load. No transcript exists under the managed sessions directory.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { setLifecycleCommandResolverForTest } from "../src/sdk/broker/lifecycle";
import { runTail } from "../src/sdk/cli/session-cli";
import { SdkClient } from "../src/sdk/client";
import { HOST_SESSION_STORAGE_MODULE_ENV } from "../src/session/host-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { createSessionStorage } from "./fixtures/host-session-vault-module";

const cleanups: Array<() => Promise<void>> = [];

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await Bun.sleep(100);
	}
	throw new Error("Timed out waiting for the prompt turn");
}
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ENV = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
const cli = path.resolve(import.meta.dir, "../src/cli.ts");
const ABSENT_ID = "00000000-0000-4000-8000-000000000000";

async function fixture(moduleFile: string) {
	const created = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-host-store-"));
	const root = await fs.realpath(created);
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	await fs.mkdir(vault, { recursive: true });
	const previous = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
	process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
	process.env.GJC_TEST_VAULT_DIR = vault;
	process.env.GJC_TEST_VAULT_LOGICAL_ROOT = path.join(agentDir, "sessions");
	const broker = new Broker({ agentDir });
	await broker.start();
	cleanups.push(async () => {
		setLifecycleCommandResolverForTest(broker, undefined);
		await broker.stop();
		for (const name of ENV) {
			if (previous[name] === undefined) delete process.env[name];
			else process.env[name] = previous[name];
		}
		// Windows keeps the dir busy briefly while a stopped host process exits.
		await fs.rm(created, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
	});
	return { root, agentDir, vault, broker };
}

/** Write one saved session through the vault store, as the application that owns the store does. */
async function saveThroughStore(root: string, agentDir: string, text: string) {
	const storage = createSessionStorage();
	const saved = SessionManager.create(
		root,
		SessionManager.explicitDestination(path.join(agentDir, "sessions")),
		storage,
	);
	saved.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	saved.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `reply to ${text}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await saved.flush();
	const sessionId = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	await saved.close();
	if (!sessionPath) throw new Error("Expected a session path");
	return { storage, sessionId, sessionPath };
}

describe("broker session.resume with a host-supplied session store", () => {
	it("admits and resumes a transcript that exists only in the store", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const { storage, sessionId, sessionPath } = await saveThroughStore(root, agentDir, "vaulted hello");

		// Nothing sits at the managed path or anywhere else in the workspace; the vault holds it.
		await expect(fs.stat(sessionPath)).rejects.toThrow();
		const files = (await fs.readdir(root, { recursive: true }))
			.map(file => file.replaceAll("\\", "/"))
			.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
		expect(files.every(file => file.startsWith("vault/"))).toBe(true);
		const stored = files.filter(file => file.startsWith("vault/"));
		expect(stored.length).toBe(1);
		expect(await fs.readFile(path.join(root, stored[0]!), "utf8")).toContain("vaulted hello");
		expect(vault).toBe(path.join(root, "vault"));

		// Cold discovery: session.list resolves the store-only transcript by id, with no plaintext mirror.
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		expect(listed).toMatchObject({ ok: true, result: { savedSession: { id: sessionId, path: sessionPath } } });
		const unknown = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: ABSENT_ID });
		expect(unknown).toMatchObject({ ok: true, result: { savedSessionOmission: { reason: "candidate_not_found" } } });
		const foreign = await broker.handleRequest("session.list", {
			cwd: path.join(root, "other"),
			resolveSessionId: sessionId,
		});
		expect(foreign).toMatchObject({ ok: true, result: { savedSessionOmission: { reason: "candidate_not_found" } } });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"vault-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		// The saved messages still read back through the store after a real host opened it.
		expect(storage.readTextSync(sessionPath)).toContain("vaulted hello");
		// Stop the resumed host so Windows releases its handles on the workspace before cleanup.
		expect((await broker.handleRequest("session.close", { sessionId }, "vault-resume-close")).ok).toBe(true);
	}, 90_000);

	it("admits a host-store transcript through a symlink alias of the workspace", async () => {
		if (process.platform === "win32") return;
		const { root, agentDir, broker } = await fixture(vaultModule);
		const alias = path.join(root, "workspace-alias");
		await fs.symlink(root, alias, "dir");
		const { sessionId, sessionPath } = await saveThroughStore(alias, agentDir, "alias hello");
		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		expect(listed).toMatchObject({ ok: true, result: { savedSession: { id: sessionId, path: sessionPath } } });
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath, readinessTimeoutMs: 60_000 },
			"alias-resume",
		);
		expect(resumed).toMatchObject({ ok: true, result: { sessionId } });
		expect((await broker.handleRequest("session.close", { sessionId }, "alias-close")).ok).toBe(true);
	}, 90_000);

	it("persists a broker-created host session through the store and resumes it by id", async () => {
		const { root, agentDir, vault, broker } = await fixture(vaultModule);
		const answer = "vault provider answer";
		const provider = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname } = new URL(request.url);
				if (request.method === "GET" && pathname === "/v1/models")
					return Response.json({ data: [{ id: "fixture-model" }] });
				if (request.method !== "POST" || pathname !== "/v1/chat/completions")
					return new Response("Not found", { status: 404 });
				const chunk = (delta: Record<string, unknown>, finish: string | null) =>
					`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				return new Response(
					`${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		cleanups.push(async () => {
			await provider.stop(true);
		});
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: http://127.0.0.1:${provider.port}/v1\n    apiKey: fixture-key\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 32768\n        maxTokens: 4096\n`,
		);
		setLifecycleCommandResolverForTest(broker, () => ({
			file: process.execPath,
			args: ["run", cli, "sdk", "session-host-internal"],
		}));
		const created = await broker.handleRequest(
			"session.create",
			{ cwd: root, modelId: "fixture/fixture-model", readinessTimeoutMs: 60_000 },
			"vault-create",
		);
		if (!created.ok) throw new Error(created.error.message);
		const { sessionId, endpoint } = created.result as { sessionId: string; endpoint: { url: string; token: string } };
		const first = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 30_000, reconnectAttempts: 0 });
		try {
			await first.control("turn.prompt", { text: "vault write probe", clientRef: "vault-probe" });
			await waitUntil(async () => {
				const r = (await first.query("turn.result", { kind: "prompt", clientRef: "vault-probe" })) as {
					result?: { status?: string };
				};
				return r.result?.status === "terminal_ok";
			});
		} finally {
			await first.close();
		}
		expect((await broker.handleRequest("session.close", { sessionId }, "vault-close")).ok).toBe(true);

		// The host wrote through the vault; no plaintext transcript sits under the managed path.
		// Broker bookkeeping lives under agent/sdk and is not a session transcript.
		const transcripts = (await fs.readdir(root, { recursive: true }))
			.map(file => file.replaceAll("\\", "/"))
			.filter(file => file.endsWith(".jsonl") && !file.startsWith("agent/sdk/"));
		expect(transcripts.length).toBeGreaterThan(0);
		expect(transcripts.every(file => file.startsWith("vault/"))).toBe(true);
		expect(vault).toBe(path.join(root, "vault"));

		const listed = await broker.handleRequest("session.list", { cwd: root, resolveSessionId: sessionId });
		const saved = (listed as { result?: { savedSession?: { path?: string; identity?: unknown } } }).result
			?.savedSession;
		const savedPath = saved?.path;
		if (!savedPath) throw new Error(`session.list did not resolve the saved session: ${JSON.stringify(listed)}`);
		const resumed = await broker.handleRequest(
			"session.resume",
			{ cwd: root, sessionId, sessionPath: savedPath, readinessTimeoutMs: 60_000 },
			"vault-resume-created",
		);
		if (!resumed.ok) throw new Error(resumed.error.message);
		const reattached = await broker.handleRequest(
			"session.resume",
			{
				cwd: root,
				sessionId,
				sessionPath: savedPath,
				...(saved.identity === undefined ? {} : { sessionIdentity: saved.identity }),
				readinessTimeoutMs: 60_000,
			},
			"vault-resume-reattach",
		);
		expect(reattached).toMatchObject({ ok: true, result: { sessionId, reused: true } });
		const reopenedEndpoint = (resumed.result as { endpoint: { url: string; token: string } }).endpoint;
		const second = await SdkClient.connect(reopenedEndpoint.url, reopenedEndpoint.token, {
			timeoutMs: 30_000,
			reconnectAttempts: 0,
		});
		try {
			const transcript = JSON.stringify(await second.query("transcript.list"));
			expect(transcript).toContain("vault write probe");
			expect(transcript).toContain(answer);
		} finally {
			await second.close();
			expect((await broker.handleRequest("session.close", { sessionId }, "vault-reopened-close")).ok).toBe(true);
		}
		const tail = await runTail(root, agentDir, sessionId, {});
		expect(tail).toMatchObject({ ok: true, result: { source: "offline", terminal: true } });
		const tailText = JSON.stringify(tail);
		expect(tailText).toContain("vault write probe");
		expect(tailText).toContain(answer);
	}, 180_000);

	it("refuses a path outside the store scope, a foreign session id and another workspace", async () => {
		const { root, agentDir, broker } = await fixture(vaultModule);
		const { sessionId, sessionPath } = await saveThroughStore(root, agentDir, "scope");
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: root, sessionId, sessionPath: path.join(root, "x.jsonl") },
				"outside",
			),
		).toMatchObject({ ok: false, error: { code: "invalid_input" } });
		expect(
			await broker.handleRequest("session.resume", { cwd: root, sessionId: ABSENT_ID, sessionPath }, "wrong-id"),
		).toMatchObject({ ok: false });
		expect(
			await broker.handleRequest(
				"session.resume",
				{ cwd: path.join(root, "other"), sessionId, sessionPath },
				"other-cwd",
			),
		).toMatchObject({ ok: false });
	});

	it("fails closed when the configured store cannot load", async () => {
		const { root, broker } = await fixture(path.join(import.meta.dir, "fixtures", "does-not-exist.ts"));
		const response = await broker.handleRequest(
			"session.resume",
			{
				cwd: root,
				sessionId: ABSENT_ID,
				sessionPath: path.join(root, "agent", "sessions", "a.jsonl"),
			},
			"unloadable",
		);
		expect(response).toMatchObject({ ok: false, error: { code: "invalid_input" } });
	});
});
