import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentRegistry } from "../src/registry/agent-registry";
import { createEmbeddedAgentSession } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";

test("shared roots reject concurrent and live default IDs and allow reuse after failure and disposal", async () => {
	const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedded-registry-")));
	const agentDir = path.join(cwd, "agent");
	await fs.mkdir(agentDir);
	const agentRegistry = new AgentRegistry();
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	const options = {
		cwd,
		agentDir,
		agentRegistry,
		authStorage,
		storage: { persist: false } as const,
		systemPrompt: ["Trusted prompt"],
		trustedPromptOnly: true,
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		slashCommands: [],
	};
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const duplicate = 'Agent ID "0-Main" is already in use in this registry';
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
			await rejectDuplicate({ agentId: "0-Main" });
			expect(agentRegistry.list()).toEqual([]);
		} finally {
			finish.resolve();
			await expect(failed).rejects.toThrow("Synthetic startup failure");
		}
		const first = await createEmbeddedAgentSession(options);
		try {
			await rejectDuplicate({});
			await rejectDuplicate({ parentTaskPrefix: "0-Main" });
			expect(agentRegistry.get("0-Main")?.session).toBe(first.session);
			await first.session.dispose();
			const retry = await createEmbeddedAgentSession(options);
			try {
				await first.releaseResources();
				expect(agentRegistry.get("0-Main")?.session).toBe(retry.session);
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
		await authStorage.close();
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
