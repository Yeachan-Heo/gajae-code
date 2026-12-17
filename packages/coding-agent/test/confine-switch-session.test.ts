/**
 * SL-6: switchSession checked only the confined flag, not the root, so a confined
 * session could adopt another root's confined transcript (tools stayed pinned to
 * the original root while that root's work landed in the other transcript). A
 * confined session must refuse a switch target confined to a different root, and
 * refuse a missing target outright, while still allowing a same-root switch.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

describe("AgentSession switchSession in a confined session", () => {
	const activeSessions: AgentSession[] = [];
	const authStorages: AuthStorage[] = [];
	const tempDirs: TempDir[] = [];

	afterEach(async () => {
		for (const session of activeSessions.splice(0)) await session.dispose();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
	});

	/** A confined root and, outside it as a confined session requires, its session directory. */
	function confinedLayout(prefix: string): { root: string; sessions: string } {
		const tempDir = TempDir.createSync(prefix);
		tempDirs.push(tempDir);
		const base = path.resolve(tempDir.path());
		const root = path.join(base, "root");
		const sessions = path.join(base, "sessions");
		fs.mkdirSync(root);
		fs.mkdirSync(sessions);
		return { root, sessions };
	}

	async function createConfinedSession(): Promise<{ session: AgentSession; root: string; sessions: string }> {
		const { root, sessions } = confinedLayout("confine-switch-");
		const authStorage = await AuthStorage.create(path.join(sessions, "auth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("missing bundled model");
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: createMockModel({ responses: [{ content: ["Done"] }, { content: ["Done"] }] }).stream,
			}),
			sessionManager: SessionManager.create(
				root,
				SessionManager.explicitDestination(sessions),
				undefined,
				undefined,
				true,
			),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		activeSessions.push(session);
		return { session, root, sessions };
	}

	async function persistConfinedSession(
		root: string,
		sessions: string,
		content = "other root's confined session",
	): Promise<string> {
		const manager = SessionManager.create(
			root,
			SessionManager.explicitDestination(sessions),
			undefined,
			undefined,
			true,
		);
		try {
			manager.appendMessage({ role: "user", content, timestamp: 1 });
			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("expected confined session file");
			return sessionFile;
		} finally {
			await manager.close();
		}
	}

	it("refuses a switch to a transcript confined to another root", async () => {
		const { session, root } = await createConfinedSession();
		const other = confinedLayout("confine-switch-other-");
		const otherRoot = other.root;
		const otherFile = await persistConfinedSession(otherRoot, other.sessions);
		const predecessorFile = session.sessionFile;

		await expect(session.switchSession(otherFile)).rejects.toThrow(
			`Cannot switch a session confined to ${root} to one confined to ${otherRoot}.`,
		);
		expect(session.sessionFile).toBe(predecessorFile);
	});

	it("refuses a switch to a missing transcript", async () => {
		const { session, root } = await createConfinedSession();
		const missing = path.join(root, "does-not-exist.jsonl");
		const predecessorFile = session.sessionFile;

		await expect(session.switchSession(missing)).rejects.toThrow(
			`Cannot switch a confined session to ${missing}: the transcript does not exist.`,
		);
		expect(session.sessionFile).toBe(predecessorFile);
	});

	it("still allows switching to another confined transcript in the same root", async () => {
		const { session, root, sessions } = await createConfinedSession();
		const sameRootFile = await persistConfinedSession(root, sessions, "same root's confined session");

		expect(await session.switchSession(sameRootFile)).toBe(true);
		expect(session.sessionFile).toBe(sameRootFile);
	});
});
