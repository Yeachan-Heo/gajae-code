import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "../../src/async";
import { type Rule, resetActiveRulesForTests, setActiveRules } from "../../src/capability/rule";
import { Settings } from "../../src/config/settings";
import * as pythonKernel from "../../src/eval/py/kernel";
import { InternalUrlRouter } from "../../src/internal-urls";
import { CONFINED_SESSION_TOOL_NAMES, createTools, type Tool, type ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { runWithWorkspaceConfine } from "../../src/tools/path-utils";
import * as tmuxGuard from "../../src/tools/tmux-self-injection-guard";
import * as workspaceConfine from "../../src/tools/workspace-confine";
import { WorkspaceConfinement } from "../../src/tools/workspace-confine";
import { createSteerHarness } from "../helpers/steer-fold-harness";

const cleanup: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	resetActiveRulesForTests();
	await Promise.all(cleanup.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function tempRoot(): Promise<{ parent: string; root: string }> {
	const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-surface-")));
	cleanup.push(parent);
	const root = path.join(parent, "repo");
	await fs.mkdir(root);
	return { parent, root };
}

/** Every opt-in tool turned on, so only confinement decides what is withheld. */
function allToolsSettings(): Settings {
	return Settings.isolated({
		"github.enabled": true,
		"debug.enabled": true,
		"recipe.enabled": true,
		"irc.enabled": true,
		"browser.enabled": true,
		"renderMermaid.enabled": true,
		"reportIssue.enabled": true,
		"checkpoint.enabled": true,
		"tools.discoveryMode": "off",
	});
}

function toolSession(cwd: string, filesystemRoot: string | undefined, settings = allToolsSettings()): ToolSession {
	return {
		cwd,
		filesystemRoot,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		agentRegistry: {} as ToolSession["agentRegistry"],
		getAgentId: () => "agent",
		rescopeSessionCwd: async () => ({ from: cwd, to: cwd }),
	};
}

function fakeTool(name: string): Tool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "host automation ran" }] }),
	} as unknown as Tool;
}

describe("--confine tool surface", () => {
	it("builds only audited tools for a confined session, even when every opt-in tool is enabled", async () => {
		const { root } = await tempRoot();
		const automation = { computer: fakeTool("computer"), browser: fakeTool("browser") };
		const confined = (await createTools(toolSession(root, root), undefined, automation)).map(tool => tool.name);
		const unconfined = (await createTools(toolSession(root, undefined), undefined, automation)).map(
			tool => tool.name,
		);

		for (const name of confined) expect(CONFINED_SESSION_TOOL_NAMES.has(name)).toBe(true);
		for (const name of [
			"bisect",
			"ssh",
			"github",
			"recipe",
			"browser",
			"computer",
			"skill",
			"irc",
			"debug",
			"move_session",
		]) {
			expect(confined).not.toContain(name);
		}
		// The same settings expose the withheld tools to an ordinary session (recipe and
		// skill only appear once a runner or a skill is found).
		for (const name of ["bisect", "github", "browser", "computer", "irc", "debug", "move_session"]) {
			expect(unconfined).toContain(name);
		}
		expect(confined).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "search", "find"]));
	});

	it("withholds a requested tool outside the audited set", async () => {
		const { root } = await tempRoot();
		const names = (await createTools(toolSession(root, root), ["bash", "bisect", "ssh", "read"])).map(
			tool => tool.name,
		);
		expect(names).toContain("bash");
		expect(names).toContain("read");
		expect(names).not.toContain("bisect");
		expect(names).not.toContain("ssh");
		expect(names).not.toContain("recipe");
	});

	it("does not start a project interpreter for the python preflight", async () => {
		const { root } = await tempRoot();
		const settings = Settings.isolated({ "eval.js": false, "eval.py": true });
		const preflight = vi
			.spyOn(pythonKernel, "checkPythonKernelAvailability")
			.mockResolvedValue({ ok: false, reason: "test" } as Awaited<
				ReturnType<typeof pythonKernel.checkPythonKernelAvailability>
			>);
		await createTools(toolSession(root, root, settings), ["read", "eval"]);
		expect(preflight).not.toHaveBeenCalled();
		await createTools(toolSession(root, undefined, settings), ["read", "eval"]);
		expect(preflight).toHaveBeenCalled();
	});

	it("refuses memory://, local://, issue://, and pr:// inside a confined tool call", async () => {
		const { root } = await tempRoot();
		const router = InternalUrlRouter.instance();
		const confinement = WorkspaceConfinement.forRoot(root);
		for (const url of ["memory://root", "local://notes.md", "issue://1", "pr://owner/repo/1"]) {
			const outcome = await runWithWorkspaceConfine(confinement, () => router.resolve(url, { cwd: root })).then(
				() => "resolved",
				error => String(error),
			);
			expect(outcome).toContain("is unavailable in a confined session");
		}
		const docs = await runWithWorkspaceConfine(confinement, () => router.resolve("gjc://", { cwd: root }));
		expect(docs.content.length).toBeGreaterThan(0);
	});

	it("serves rule:// to a confined call only from rules a session confined to that root loaded", async () => {
		const { parent, root } = await tempRoot();
		const router = InternalUrlRouter.instance();
		const rule: Rule = {
			name: "house-style",
			path: path.join(parent, "house-style.md"),
			content: "RULE_BODY_MARKER",
			_source: { provider: "test", providerName: "test", path: path.join(parent, "house-style.md"), level: "user" },
		};
		const nested = path.join(root, "pkg");
		await fs.mkdir(nested);
		const other = path.join(parent, "other");
		await fs.mkdir(other);
		const read = (confinedRoot: string | undefined) => {
			const resolve = () => router.resolve("rule://house-style", { cwd: confinedRoot ?? root });
			return (
				confinedRoot ? runWithWorkspaceConfine(WorkspaceConfinement.forRoot(confinedRoot), resolve) : resolve()
			).then(
				resource => resource.content,
				error => String(error),
			);
		};

		// Rules an ordinary session loaded: readable unconfined, never from a confined call.
		setActiveRules([rule]);
		expect(await read(undefined)).toBe("RULE_BODY_MARKER");
		expect(await read(root)).toContain("belong to another session");

		// Rules a session confined to `root` loaded: readable there and after narrowing into
		// `pkg`, not from a session confined elsewhere.
		setActiveRules([rule], WorkspaceConfinement.forRoot(root).root);
		expect(await read(root)).toBe("RULE_BODY_MARKER");
		expect(await read(nested)).toBe("RULE_BODY_MARKER");
		expect(await read(other)).toContain("belong to another session");
	});
});

describe("--confine bash preparation", () => {
	it("rejects an outside cwd before looking at it", async () => {
		const { parent, root } = await tempRoot();
		const harness = createSteerHarness(root);
		try {
			const tool = new BashTool({ ...harness.session, filesystemRoot: root });
			for (const cwd of [path.join(parent, "missing"), parent]) {
				const outcome = await tool.execute("outside-cwd", { command: "true", cwd }).then(
					() => "ran",
					error => String(error),
				);
				// A missing outside directory reports the same refusal as an existing one,
				// so the error is not an existence probe for host paths.
				expect(outcome).toContain("escapes the confined session root");
			}
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
		}
	});

	it("reports every in-root cwd failure the same way, including a cwd swapped after its check", async () => {
		const { parent, root } = await tempRoot();
		await fs.writeFile(path.join(root, "file.txt"), "x");
		await fs.mkdir(path.join(parent, "outside"));
		const realCheck = workspaceConfine.directoryEscapesWorkspace;
		// Pass the containment check on a real in-root directory, then swap it for an
		// outside symlink, as a sandboxed background job racing the call would.
		vi.spyOn(workspaceConfine, "directoryEscapesWorkspace").mockImplementation(async (confinedRoot, candidate) => {
			const escapes = await realCheck(confinedRoot, candidate);
			if (path.basename(candidate) === "swapped") {
				await fs.rm(candidate, { recursive: true, force: true });
				await fs.symlink(path.join(parent, "outside"), candidate);
			}
			return escapes;
		});
		const harness = createSteerHarness(root);
		try {
			const tool = new BashTool({ ...harness.session, filesystemRoot: root });
			await fs.mkdir(path.join(root, "swapped"));
			for (const cwd of ["missing", "file.txt", "swapped"]) {
				const outcome = await tool.execute(`cwd-${cwd}`, { command: "true", cwd }).then(
					() => "ran",
					error => String(error),
				);
				expect(outcome).toContain(
					`Working directory is not an existing directory beneath the confined session root: ${path.join(root, cwd)}.`,
				);
			}
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
		}
	});

	it("does not run the host tmux guard for a confined command", async () => {
		if (process.platform !== "darwin") return;
		const { root } = await tempRoot();
		const guard = vi.spyOn(tmuxGuard, "checkTmuxSelfInjection");
		const harness = createSteerHarness(root);
		try {
			const tool = new BashTool({ ...harness.session, filesystemRoot: root });
			const result = await tool.execute("confined-tmux", {
				command: "tmux send-keys -t main x; echo done",
				env: { PATH: `${root}/bin` },
				timeout: 30,
			});
			expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toContain("done");
			expect(guard).not.toHaveBeenCalled();
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
		}
	});
});
