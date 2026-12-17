/**
 * SL-1: a confined session must never host its SDK control endpoint. Its token
 * file would land under the confined root, where the sandboxed shell can read it
 * and drive the unsandboxed host (config.patch writing outside the root, or riding
 * an unconfined sibling session's endpoint). `createAgentSession` ANDs
 * `!sessionManager.isFilesystemConfined()` into both `notificationsExtensionEligible`
 * and `sdkHostEligible` to prevent this.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const tempDirs: string[] = [];
const authStorages: AuthStorage[] = [];

afterEach(async () => {
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(20);
	}
}

async function startSession(confined: boolean) {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), "confine-sdk-endpoint-"));
	tempDirs.push(base);
	// A confined session keeps the agent directory outside its root.
	const cwd = path.join(base, "root");
	const agentDir = path.join(base, "agent");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir);
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	authStorages.push(authStorage);
	const sessionManager = SessionManager.inMemory(cwd);
	if (confined) sessionManager.confineToCwd();
	const created = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		sessionManager,
		settings: Settings.isolated({}),
		model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true,
		loadGjcPlugins: false,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		sdkHostModeSupported: true,
		notificationHostModeSupported: false,
		toolNames: ["read"],
	});
	return {
		session: created.session,
		cwd,
		endpointFile: path.join(cwd, ".gjc", "state", "sdk", `${sessionManager.getSessionId()}.json`),
	};
}

describe("--confine SDK control endpoint", () => {
	it("publishes no SDK endpoint for a confined session", async () => {
		const { session, endpointFile } = await startSession(true);
		try {
			await session.extensionRunner?.emit({ type: "session_start" });
			// Give a real endpoint publication every chance to appear before asserting its absence.
			await Bun.sleep(500);
			expect(fsSync.existsSync(endpointFile)).toBe(false);
		} finally {
			await session.dispose();
		}
	}, 10_000);

	it("publishes an SDK endpoint for an ordinary session (control for the confined case above)", async () => {
		const { session, endpointFile } = await startSession(false);
		try {
			await session.extensionRunner?.emit({ type: "session_start" });
			await waitFor(() => fsSync.existsSync(endpointFile), "endpoint file");
			expect(fsSync.existsSync(endpointFile)).toBe(true);
		} finally {
			await session.dispose();
		}
	}, 10_000);
});
