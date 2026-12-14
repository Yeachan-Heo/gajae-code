import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { loadSlashCommands } from "../src/extensibility/slash-commands";
import { createAgentSession } from "../src/sdk/session";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { discoverAgents } from "../src/task/discovery";
import { WorkspaceConfinement } from "../src/tools/workspace-confine";

const PROJECT_MARKERS = [
	"PROJECT_STICKY_RULES_MARKER",
	"PROJECT_RULE_DIR_MARKER",
	"PROJECT_SHADOWING_RULE_MARKER",
	"CURSOR_RULE_MARKER",
	"PROJECT_SKILL_MARKER",
	"PROJECT_PROMPT_MARKER",
	"CUSTOM_DIR_SKILL_MARKER",
];
const SECRET = "OUTSIDE_ROOT_SECRET_MARKER";
const USER_MARKERS = ["USER_RULE_MARKER", "USER_SKILL_MARKER", "USER_PROMPT_MARKER"];

function skillFile(name: string, description: string): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${description} body\n`;
}

async function writeUserScope(agentDir: string): Promise<void> {
	await Bun.write(path.join(agentDir, "rules", "user-rule.md"), "---\nalwaysApply: true\n---\nUSER_RULE_MARKER\n");
	await Bun.write(path.join(agentDir, "rules", "shared.md"), "---\nalwaysApply: true\n---\nUSER_SHARED_RULE_MARKER\n");
	await Bun.write(
		path.join(agentDir, "skills", "user-skill", "SKILL.md"),
		skillFile("user-skill", "USER_SKILL_MARKER"),
	);
	await Bun.write(path.join(agentDir, "prompts", "user-prompt.md"), "USER_PROMPT_MARKER");
}

function present(text: string, markers: string[]): string[] {
	return markers.filter(marker => text.includes(marker));
}

/** Everything a session could surface to the model from rules, skills, and prompt templates. */
function surfacedText(session: AgentSession): string {
	return [
		session.systemPrompt.join("\n"),
		...session.skills.map(skill => `${skill.name} ${skill.description} ${skill.filePath}`),
		...session.promptTemplates.map(template => `${template.name} ${template.description} ${template.content}`),
	].join("\n");
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function openSession(
	cwd: string,
	agentDir: string,
	confined: boolean,
	customDir: string,
	/** `null` leaves settings to the SDK default. */
	settings: Settings | null = Settings.isolated({
		"async.enabled": false,
		"bash.autoBackground.enabled": false,
		"skills.customDirectories": [customDir],
	}),
): Promise<AgentSession> {
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const manager = SessionManager.inMemory(cwd);
	if (confined) manager.confineToCwd();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		settings: settings ?? undefined,
		sessionManager: manager,
		disableExtensionDiscovery: true,
		extensions: [],
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		contextFiles: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		loadGjcPlugins: false,
		parentTaskPrefix: "test",
	});
	cleanups.push(async () => {
		await session.dispose();
		await manager.close();
		authStorage.close();
	});
	return session;
}

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("confined session project discovery", () => {
	async function projectFixture(): Promise<{ cwd: string; agentDir: string; customDir: string }> {
		const base = await tempDir("gjc-confine-discovery-");
		const cwd = path.join(base, "project");
		const agentDir = path.join(base, "agent");
		const customDir = path.join(base, "custom-skills");
		await fs.mkdir(path.join(cwd, ".git"), { recursive: true });
		await Bun.write(path.join(cwd, ".gjc", "RULES.md"), "PROJECT_STICKY_RULES_MARKER");
		await Bun.write(
			path.join(cwd, ".gjc", "rules", "x.md"),
			"---\nalwaysApply: true\n---\nPROJECT_RULE_DIR_MARKER\n",
		);
		await Bun.write(
			path.join(cwd, ".gjc", "rules", "shared.md"),
			"---\nalwaysApply: true\n---\nPROJECT_SHADOWING_RULE_MARKER\n",
		);
		await Bun.write(
			path.join(cwd, ".cursor", "rules", "y.mdc"),
			"---\ndescription: cursor rule\nalwaysApply: true\n---\nCURSOR_RULE_MARKER\n",
		);
		await Bun.write(path.join(cwd, ".gjc", "skills", "s", "SKILL.md"), skillFile("s", "PROJECT_SKILL_MARKER"));
		await Bun.write(path.join(cwd, ".gjc", "prompts", "p.md"), "PROJECT_PROMPT_MARKER");
		await Bun.write(path.join(base, "outside", "secret.md"), SECRET);
		await fs.symlink(path.join(base, "outside", "secret.md"), path.join(cwd, ".gjc", "prompts", "c.md"));
		await Bun.write(path.join(customDir, "custom", "SKILL.md"), skillFile("custom", "CUSTOM_DIR_SKILL_MARKER"));
		await writeUserScope(agentDir);
		return { cwd, agentDir, customDir };
	}

	it("loads project rules, skills, templates, and custom skill directories when unconfined", async () => {
		const { cwd, agentDir, customDir } = await projectFixture();
		const text = surfacedText(await openSession(cwd, agentDir, false, customDir));
		expect(present(text, [...PROJECT_MARKERS, ...USER_MARKERS])).toEqual([...PROJECT_MARKERS, ...USER_MARKERS]);
	});

	it("keeps only user-scope and bundled items when confined", async () => {
		const { cwd, agentDir, customDir } = await projectFixture();
		const session = await openSession(cwd, agentDir, true, customDir);
		const text = surfacedText(session);
		expect(present(text, [...PROJECT_MARKERS, SECRET])).toEqual([]);
		expect(present(text, USER_MARKERS)).toEqual(USER_MARKERS);
		// A dropped project rule must not shadow the user rule of the same name.
		expect(text).toContain("USER_SHARED_RULE_MARKER");
		expect(session.skills.some(skill => skill.name === "user-skill")).toBe(true);
		expect(session.skills.some(skill => skill.name === "ultragoal")).toBe(true);

		// The rescope path reloads skills through the same session closure.
		await session.reloadSkills(cwd);
		expect(session.skills.map(skill => skill.name)).not.toContain("s");
		expect(session.skills.map(skill => skill.name)).not.toContain("custom");
		expect(session.skills.some(skill => skill.name === "user-skill")).toBe(true);
	});

	it("ignores ancestor RULES.md and skills above a confined root", async () => {
		const base = await tempDir("gjc-confine-ancestor-");
		const outer = path.join(base, "repo");
		const cwd = path.join(outer, "pkg");
		const agentDir = path.join(base, "agent");
		const customDir = path.join(base, "custom-skills");
		await fs.mkdir(path.join(outer, ".git"), { recursive: true });
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(customDir, { recursive: true });
		await Bun.write(path.join(outer, ".gjc", "RULES.md"), "ANCESTOR_RULES_MARKER");
		await Bun.write(path.join(outer, ".gjc", "skills", "anc", "SKILL.md"), skillFile("anc", "ANCESTOR_SKILL_MARKER"));
		await writeUserScope(agentDir);

		const unconfined = surfacedText(await openSession(cwd, agentDir, false, customDir));
		const ancestorMarkers = ["ANCESTOR_RULES_MARKER", "ANCESTOR_SKILL_MARKER"];
		expect(present(unconfined, ancestorMarkers)).toEqual(ancestorMarkers);

		const confined = surfacedText(await openSession(cwd, agentDir, true, customDir));
		expect(present(confined, ancestorMarkers)).toEqual([]);
		expect(present(confined, USER_MARKERS)).toEqual(USER_MARKERS);
	});

	it("loads default SDK settings without the project layer for a confined session manager", async () => {
		const base = await tempDir("gjc-confine-sdk-settings-");
		const cwd = path.join(base, "project");
		const agentDir = path.join(base, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(cwd, ".cursor", "settings.json"), JSON.stringify({ github: { enabled: true } }));

		const unconfined = await openSession(cwd, agentDir, false, base, null);
		expect(unconfined.settings.get("github.enabled")).toBe(true);
		const confined = await openSession(cwd, agentDir, true, base, null);
		expect(confined.settings.get("github.enabled")).toBe(false);
	});

	it("loads no project, ancestor, or symlinked agents under a confined root", async () => {
		const base = await tempDir("gjc-confine-agents-");
		const outer = path.join(base, "repo");
		const cwd = path.join(outer, "pkg");
		const agent = (name: string) => `---\nname: ${name}\ndescription: ${name} description\n---\n${name} body\n`;
		await Bun.write(path.join(outer, ".gjc", "agents", "anc.md"), agent("ancestor-agent"));
		await Bun.write(path.join(base, "outside", "out.md"), agent("outside-agent"));
		await fs.mkdir(path.join(cwd, ".gemini"), { recursive: true });
		await fs.symlink(path.join(base, "outside"), path.join(cwd, ".gemini", "agents"));
		const home = path.join(base, "home");
		const projectAgents = ["ancestor-agent", "outside-agent"];

		const unconfined = await discoverAgents(cwd, home);
		expect(projectAgents.filter(name => unconfined.agents.some(entry => entry.name === name))).toEqual(projectAgents);

		WorkspaceConfinement.forRoot(cwd);
		const confined = await discoverAgents(cwd, home);
		expect(confined.agents.filter(entry => entry.source === "project")).toEqual([]);
		expect(projectAgents.filter(name => confined.agents.some(entry => entry.name === name))).toEqual([]);
		expect(confined.projectAgentsDir).toBeNull();
		expect(confined.agents.some(entry => entry.source === "bundled")).toBe(true);
	});

	it("drops project and ancestor command files from a confined session's slash commands", async () => {
		const base = await tempDir("gjc-confine-commands-");
		const outer = path.join(base, "repo");
		const cwd = path.join(outer, "pkg");
		await fs.mkdir(path.join(outer, ".git"), { recursive: true });
		await Bun.write(path.join(outer, ".agents", "commands", "anc-cmd.md"), "ANCESTOR_COMMAND_MARKER");
		await Bun.write(path.join(cwd, ".agents", "commands", "proj-cmd.md"), "PROJECT_COMMAND_MARKER");
		const markers = ["ANCESTOR_COMMAND_MARKER", "PROJECT_COMMAND_MARKER"];
		const text = (commands: Awaited<ReturnType<typeof loadSlashCommands>>) =>
			commands.map(command => `${command.name} ${command.description} ${command.content}`).join("\n");

		const unconfined = text(await loadSlashCommands({ cwd }));
		expect(present(unconfined, ["PROJECT_COMMAND_MARKER"])).toEqual(["PROJECT_COMMAND_MARKER"]);
		const confined = await loadSlashCommands({ cwd, includeProject: false });
		expect(present(text(confined), markers)).toEqual([]);
		// Bundled commands are not project files and stay available.
		expect(confined.some(command => command.source === "bundled")).toBe(true);
	});
});
