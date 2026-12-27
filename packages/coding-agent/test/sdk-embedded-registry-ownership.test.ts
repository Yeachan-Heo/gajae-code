import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { type AgentRef, AgentRegistry } from "../src/registry/agent-registry";
import { createAgentSession, createEmbeddedAgentSession } from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { runSubprocess } from "../src/task/executor";
import type { SingleResult } from "../src/task/types";

test.each([
	"explicit",
	"implicit",
] as const)("embedded roots reject duplicate IDs with an %s SDK registry until failure or disposal", async mode => {
	const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedded-registry-")));
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir);
	const agentRegistry = mode === "implicit" ? AgentRegistry.global() : new AgentRegistry();
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	const settings = Settings.isolated();
	const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), settings, { agentDir });
	const shared = {
		cwd,
		agentDir,
		agentRegistry,
		authStorage,
		deferOptionalModelRefresh: true,
		skipPythonPreflight: true,
		toolNames: [],
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	};
	const options = { ...shared, storage: { persist: false } as const };
	const createOrdinary = (sessionManager = SessionManager.inMemory(cwd)) =>
		createAgentSession({
			...shared,
			agentRegistry: mode === "implicit" ? undefined : agentRegistry,
			agentId: "0-Main",
			settings,
			modelRegistry,
			sessionManager,
		});
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const duplicate = 'Agent ID "0-Main" is already in use in this registry';
	const rejectOrdinary = async () => {
		const attempt = createOrdinary();
		try {
			await expect(attempt).rejects.toThrow(duplicate);
		} finally {
			const unexpected = await attempt.catch(() => undefined);
			await unexpected?.session.dispose();
		}
	};
	const failed = createEmbeddedAgentSession({
		...options,
		async createSession() {
			entered.resolve();
			await finish.promise;
			throw new Error("Synthetic startup failure");
		},
	});
	const rejectDuplicate = async (identity: { agentId?: string; parentTaskPrefix?: string }) => {
		await expect(
			createEmbeddedAgentSession({
				...options,
				...identity,
				async createSession() {
					throw new Error("Duplicate entered the session factory");
				},
			}),
		).rejects.toThrow(duplicate);
	};
	try {
		try {
			await Promise.race([entered.promise, failed]);
			await rejectOrdinary();
			await rejectDuplicate({ agentId: "0-Main" });
			expect(agentRegistry.list()).toEqual([]);
		} finally {
			finish.resolve();
			await expect(failed).rejects.toThrow("Synthetic startup failure");
		}
		const manager = SessionManager.inMemory(cwd);
		const opening = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const admission = vi.spyOn(manager, "finalizePendingWritableOpen").mockImplementationOnce(async () => {
			opening.resolve();
			await resume.promise;
			throw new Error("Ordinary startup failed");
		});
		const pending = createOrdinary(manager);
		try {
			await Promise.race([opening.promise, pending]);
			await rejectDuplicate({});
			expect(agentRegistry.list()).toEqual([]);
		} finally {
			resume.resolve();
			admission.mockRestore();
			await expect(pending).rejects.toThrow("Ordinary startup failed");
			await manager.close();
		}
		// Unlike ordinary SDK recovery, an embedded root must not be returned
		// without the IRC address it reserved for this host.
		let replacement: AgentRef | undefined;
		const unsubscribe = agentRegistry.onChange(event => {
			if (event.type !== "registered" || event.ref.id !== "0-Main") return;
			unsubscribe();
			replacement = agentRegistry.register({ ...event.ref, displayName: "replacement" });
		});
		try {
			await expect(createEmbeddedAgentSession(options)).rejects.toThrow(duplicate);
			expect(replacement).toBeDefined();
			expect(agentRegistry.get("0-Main")).toBe(replacement);
			expect(replacement?.session).toBeNull();
		} finally {
			unsubscribe();
			if (replacement && agentRegistry.get("0-Main") === replacement) agentRegistry.unregister("0-Main");
		}
		const first = await createEmbeddedAgentSession(options);
		try {
			expect(agentRegistry.get("0-Main")?.session).toBe(first.session);
			await rejectOrdinary();
			expect(agentRegistry.get("0-Main")?.session).toBe(first.session);
			await rejectDuplicate({});
			await rejectDuplicate({ parentTaskPrefix: "0-Main" });
			expect(agentRegistry.get("0-Main")?.session).toBe(first.session);
			await first.session.dispose();
			const ordinary = await createOrdinary();
			try {
				expect(agentRegistry.get("0-Main")?.session).toBe(ordinary.session);
				await rejectDuplicate({});
				expect(agentRegistry.get("0-Main")?.session).toBe(ordinary.session);
			} finally {
				await ordinary.session.dispose();
			}
			expect(agentRegistry.list()).toEqual([]);
			const retry = await createEmbeddedAgentSession(options);
			try {
				await first.releaseResources();
				expect(agentRegistry.get("0-Main")?.session).toBe(retry.session);
				const successor = agentRegistry.register({
					id: "0-Main",
					displayName: "successor",
					kind: "main",
					session: null,
				});
				await retry.session.dispose();
				expect(agentRegistry.get("0-Main")).toBe(successor);
				agentRegistry.unregister("0-Main");
			} finally {
				await retry.session.dispose();
				await retry.releaseResources();
			}
		} finally {
			await first.session.dispose();
			await first.releaseResources();
		}
		expect(agentRegistry.list()).toEqual([]);
	} finally {
		await modelRegistry.dispose();
		await settings.close();
		await authStorage.close();
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("ordinary roots sharing a registry can run overlapping 0-Review tasks at distinct IRC addresses", async () => {
	using temp = TempDir.createSync("gjc-shared-task-registry-");
	const cwd = path.join(temp.path(), "workspace");
	const agentDir = path.join(temp.path(), "profile");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir);
	const agentRegistry = new AgentRegistry();
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const settings = Settings.isolated({ "startup.networkPrewarm": false, "retry.enabled": false });
	const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), settings, { agentDir });
	const shared = { cwd, agentDir, agentRegistry, authStorage, settings, modelRegistry, enableLsp: false };
	const gates = ["First", "Second"].map(agentId => ({
		agentId,
		entered: Promise.withResolvers<void>(),
		finish: Promise.withResolvers<void>(),
	}));
	const provider = "shared-task-registry-fixture";
	const mock = createMockModel({
		provider,
		id: "review",
		responses: gates.map(({ entered, finish, agentId }) => async () => {
			entered.resolve();
			await finish.promise;
			return {
				content: [{ type: "toolCall" as const, name: "yield", arguments: { result: { data: { agentId } } } }],
			};
		}),
	});
	const roots: AgentSession[] = [];
	const tasks: Promise<SingleResult>[] = [];
	try {
		registerCustomApi(provider, mock.stream, provider);
		modelRegistry.registerProvider(provider, {
			api: provider,
			apiKey: "test-only-key",
			baseUrl: `https://${provider}.invalid/v1`,
			models: [
				{
					id: mock.id,
					name: mock.name,
					reasoning: mock.reasoning,
					input: mock.input,
					cost: mock.cost,
					contextWindow: mock.contextWindow,
					maxTokens: mock.maxTokens,
				},
			],
		});
		const model = modelRegistry.find(provider, mock.id);
		if (!model) throw new Error("Fixture model was not registered");
		for (const { agentId } of gates) {
			const { session } = await createAgentSession({
				...shared,
				agentId,
				model,
				sessionManager: SessionManager.inMemory(cwd),
				deferOptionalModelRefresh: true,
				skipPythonPreflight: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				toolNames: ["irc"],
				slashCommands: [],
			});
			roots.push(session);
		}
		const children: AgentRef[] = [];
		for (const [index, { agentId, entered }] of gates.entries()) {
			const task = runSubprocess({
				...shared,
				profileAuthority: "custom",
				parentSessionId: roots[index].sessionId,
				agent: {
					name: "review",
					description: "Review",
					source: "bundled",
					systemPrompt: "Review.",
					tools: ["irc", "yield"],
				},
				task: `Review for ${agentId}`,
				index: 0,
				id: "0-Review",
				modelOverride: `${provider}/${mock.id}`,
				ircAvailable: true,
				sessionFile: null,
				persistArtifacts: false,
				skills: [],
				contextFiles: [],
			});
			tasks.push(task);
			const early = await Promise.race([entered.promise, task]);
			if (early)
				throw new Error(
					`Task ${index} exited before reaching the provider: ${early.error ?? early.stderr ?? early.output}`,
				);
			const live = agentRegistry.list().filter(ref => ref.kind === "sub");
			expect(live).toHaveLength(index + 1);
			const child = live.find(ref => !children.includes(ref));
			if (!child?.session) throw new Error("Missing live child session");
			children.push(child);
			expect(mock.calls[index].context.systemPrompt?.join("\n")).toContain(`Your id is \`${child.id}\``);
		}
		expect(mock.calls).toHaveLength(2);
		expect(children[0].id).not.toBe(children[1].id);
		expect(children[0].session).not.toBe(children[1].session);
		for (const child of children) expect(agentRegistry.get(child.id)).toBe(child);
		gates[0].finish.resolve();
		expect((await tasks[0]).exitCode).toBe(0);
		expect(agentRegistry.get(children[0].id)).toBeUndefined();
		expect(agentRegistry.get(children[1].id)).toBe(children[1]);
		gates[1].finish.resolve();
		expect((await tasks[1]).exitCode).toBe(0);
		expect(agentRegistry.get(children[1].id)).toBeUndefined();
		for (const [index, { agentId }] of gates.entries())
			expect(agentRegistry.get(agentId)?.session).toBe(roots[index]);
	} finally {
		for (const gate of gates) gate.finish.resolve();
		await Promise.allSettled(tasks);
		for (const root of roots) await root.dispose();
		unregisterCustomApis(provider);
		await modelRegistry.dispose();
		await settings.close();
		await authStorage.close();
	}
}, 30_000);
