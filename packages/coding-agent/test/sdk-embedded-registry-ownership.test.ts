import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentRegistry } from "../src/registry/agent-registry";
import { createAgentSession, createEmbeddedAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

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
