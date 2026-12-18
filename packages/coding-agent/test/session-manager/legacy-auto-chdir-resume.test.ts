import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "../../src/session/session-manager";

const roots: string[] = [];
const originalTmux = process.env.TMUX;
const originalTmuxPane = process.env.TMUX_PANE;

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
	if (originalTmux === undefined) delete process.env.TMUX;
	else process.env.TMUX = originalTmux;
	if (originalTmuxPane === undefined) delete process.env.TMUX_PANE;
	else process.env.TMUX_PANE = originalTmuxPane;
});

describe("legacy auto-chdir workspace resume discovery", () => {
	it("lists and continues sessions from the former default workspace when requested", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-legacy-scope-"));
		roots.push(root);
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
			[legacyWorkspace],
		);
		try {
			expect(resumed.getSessionFile()).toBe(legacyFile);
			expect(resumed.getCwd()).toBe(legacyWorkspace);
		} finally {
			await resumed.close();
		}
	});
});
