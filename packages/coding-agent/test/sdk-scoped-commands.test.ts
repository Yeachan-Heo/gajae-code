import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { loadSlashCommands } from "../src/extensibility/slash-commands";

const originalAgentDir = getAgentDir();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	setAgentDir(originalAgentDir);
	while (cleanups.length) await cleanups.pop()?.();
});

async function workspace() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-scoped-commands-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const customAgentDir = path.join(root, "profile-agent");
	const ambientAgentDir = path.join(root, "ambient-agent");
	const cwd = path.join(root, "project");
	await Promise.all([customAgentDir, ambientAgentDir, cwd].map(dir => fs.mkdir(dir, { recursive: true })));
	return { customAgentDir, ambientAgentDir, cwd };
}

async function writeCommand(directory: string, name: string, body: string): Promise<void> {
	const file = path.join(directory, `${name}.md`);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, `---\ndescription: ${name} description\n---\n${body}\n`);
}

test("loadSlashCommands isolates an explicit profile from the ambient agent directory", async () => {
	const { customAgentDir, ambientAgentDir, cwd } = await workspace();
	await writeCommand(path.join(customAgentDir, "commands"), "profile-only", "profile body");
	await writeCommand(path.join(ambientAgentDir, "commands"), "ambient-only", "ambient body");
	setAgentDir(ambientAgentDir);

	const scoped = (await loadSlashCommands({ cwd, agentDir: customAgentDir })).map(command => command.name);
	expect(scoped).toContain("profile-only");
	expect(scoped).not.toContain("ambient-only");

	const ambient = (await loadSlashCommands({ cwd })).map(command => command.name);
	expect(ambient).toContain("ambient-only");
	expect(ambient).not.toContain("profile-only");
});

test("loadSlashCommands applies the scoped settings provider policy", async () => {
	const { customAgentDir, cwd } = await workspace();
	await writeCommand(path.join(cwd, ".opencode", "commands"), "opencode-command", "opencode body");
	const disabledSettings = Settings.isolated({ disabledProviders: ["opencode"] });

	const disabled = (await loadSlashCommands({ cwd, agentDir: customAgentDir, settings: disabledSettings })).map(
		command => command.name,
	);
	expect(disabled).not.toContain("opencode-command");

	const enabled = (await loadSlashCommands({ cwd, agentDir: customAgentDir })).map(command => command.name);
	expect(enabled).toContain("opencode-command");
});
