import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { YAML } from "bun";
import { registerOwnedDeletionRoot, safeRm } from "../../../../scripts/safe-cleanup";
import { parseArgs } from "../../src/cli/args";
import { Settings } from "../../src/config/settings";
import { createSessionManager } from "../../src/main";
import { SessionManager } from "../../src/session/session-manager";

const roots: Array<{ path: string; forgetGrant: () => void }> = [];
const originalTmux = process.env.TMUX;
const originalTmuxPane = process.env.TMUX_PANE;

async function createOwnedRoot(prefix: string): Promise<string> {
	const root = path.join(os.tmpdir(), `${prefix}${crypto.randomUUID()}`);
	const forgetGrant = registerOwnedDeletionRoot(root);
	try {
		await fs.mkdir(root);
	} catch (error) {
		forgetGrant();
		throw error;
	}
	roots.push({ path: root, forgetGrant });
	return root;
}

afterEach(async () => {
	vi.restoreAllMocks();
	try {
		for (const { path: root, forgetGrant } of roots.splice(0)) {
			try {
				await safeRm(root, { recursive: true, force: true });
			} finally {
				forgetGrant();
			}
		}
	} finally {
		if (originalTmux === undefined) delete process.env.TMUX;
		else process.env.TMUX = originalTmux;
		if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
		else process.env.TMUX_PANE = originalTmuxPane;
	}
});

describe("legacy auto-chdir workspace resume discovery", () => {
	it("lists and continues sessions from the former default workspace when requested", async () => {
		const root = await createOwnedRoot("gjc-legacy-scope-");
		const home = path.join(root, "home");
		const legacyWorkspace = path.join(home, "tmp");
		const workspace = path.join(home, ".gjc", "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(legacyWorkspace, { recursive: true });
		await fs.mkdir(workspace, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.TMUX = "/tmp/gjc-legacy-resume,1,0";
		process.env.TMUX_PANE = `%gjc-legacy-resume-${Date.now()}-${Math.random()}`;

		const legacyDestination = SessionManager.managedDestination(legacyWorkspace, agentDir);
		const legacy = SessionManager.create(legacyWorkspace, legacyDestination);
		legacy.appendMessage({ role: "user", content: "legacy session", timestamp: Date.now() });
		await legacy.ensureOnDisk();
		await legacy.flush();
		const legacyFile = legacy.getSessionFile();
		await legacy.close();
		if (!legacyFile) throw new Error("Expected managed session file");

		const currentDestination = SessionManager.managedDestination(workspace, agentDir);
		const withoutLegacy = await SessionManager.listManagedForResumePickerReadOnly(workspace, agentDir);
		expect(withoutLegacy.map(session => session.path)).not.toContain(legacyFile);
		const withLegacy = await SessionManager.listManagedForResumePickerReadOnly(workspace, agentDir, undefined, [
			legacyWorkspace,
		]);
		expect(withLegacy.map(session => session.path)).toContain(legacyFile);

		const resumed = await SessionManager.continueRecent(
			workspace,
			currentDestination,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			[legacyWorkspace],
		);
		try {
			expect(resumed.getSessionFile()).toBe(legacyFile);
			expect(resumed.getCwd()).toBe(legacyWorkspace);
		} finally {
			await resumed.close();
		}
	});

	it("continues a legacy workspace with that workspace's migration and memory policy", async () => {
		const root = await createOwnedRoot("gjc-legacy-policy-");
		const home = path.join(root, "home");
		const legacyWorkspace = path.join(home, "tmp");
		const workspace = path.join(home, ".gjc", "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(legacyWorkspace, ".gjc"), { recursive: true });
		await fs.mkdir(path.join(workspace, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(legacyWorkspace, ".gjc", "config.yml"),
			YAML.stringify({ session: { directoryMigration: "disabled" }, sessionMemory: { mode: "off" } }),
		);
		await Bun.write(
			path.join(workspace, ".gjc", "config.yml"),
			YAML.stringify({ session: { directoryMigration: "copy-retain" }, sessionMemory: { mode: "enabled" } }),
		);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.TMUX = "/tmp/gjc-legacy-policy,1,0";
		process.env.TMUX_PANE = `%gjc-legacy-policy-${Date.now()}-${Math.random()}`;

		const legacyDestination = SessionManager.managedDestination(legacyWorkspace, agentDir);
		const legacy = SessionManager.create(legacyWorkspace, legacyDestination);
		legacy.appendMessage({ role: "user", content: "legacy session", timestamp: Date.now() });
		await legacy.ensureOnDisk();
		await legacy.flush();
		const legacyFile = legacy.getSessionFile();
		await legacy.close();
		if (!legacyFile) throw new Error("Expected managed session file");

		const activeSettings = await Settings.loadReadonly({ cwd: workspace, agentDir });
		const openSpy = vi.spyOn(SessionManager, "openExistingStrict");
		try {
			const resumed = await createSessionManager(parseArgs(["--continue"]), workspace, activeSettings);
			try {
				expect(resumed?.getSessionFile()).toBe(legacyFile);
			} finally {
				await resumed?.close();
			}
			const call = openSpy.mock.calls.find(args => args[3] !== "copy-retain" || args[4] !== "enabled");
			expect(call?.[3]).toBe("disabled");
			expect(call?.[4]).toBe("off");
		} finally {
			await activeSettings.close();
		}
	});
});
