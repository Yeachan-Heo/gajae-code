import { expect, test } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { getKeybindings, setKeybindings } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { KeybindingsManager } from "../src/config/keybindings";
import { Settings } from "../src/config/settings";
import { ModelRoleEditor } from "../src/modes/components/model-role-editor";
import { setThemeInstance } from "../src/modes/theme/theme";
import { loadTestTheme } from "./helpers/test-theme";

const models = [
	getBundledModel("openai", "gpt-4o"),
	getBundledModel("openai", "gpt-4o-mini"),
	getBundledModel("anthropic", "claude-sonnet-4-5"),
];
const ids = models.map(m => `${m.provider}/${m.id}`);
function open(settings: Settings) {
	const done = Promise.withResolvers<boolean>();
	const editor = new ModelRoleEditor(
		settings,
		() => models,
		models[0],
		() => [ThinkingLevel.High],
		() => null,
		done.resolve,
		() => {},
	);
	const keys = (...values: string[]) => {
		for (const key of values) editor.handleInput(key);
	};
	const view = (width = 80) =>
		editor
			.render(width)
			.map(line => {
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
				return Bun.stripANSI(line);
			})
			.join("\n");
	return { keys, view, closed: done.promise };
}
test("image alternatives are labeled as availability-only", async () => {
	setThemeInstance(await loadTestTheme());
	const settings = Settings.isolated();
	settings.setGlobalModelRole("image", ["openai/gpt-image-1", "openai/gpt-image-1-mini"]);
	const { keys, view } = open(settings);
	keys("\t");
	expect(view()).toContain("alt 1");
	expect(view()).toContain("f add alternative");
	expect(view()).toContain("no retry on request failure");
});

test("remapped selection takes precedence over role shortcuts and picker search", async () => {
	setThemeInstance(await loadTestTheme());
	const previous = getKeybindings();
	try {
		setKeybindings(
			KeybindingsManager.inMemory({ "tui.select.down": "j", "tui.select.up": "k", "tui.select.confirm": "f" }),
		);
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", ids[0]);
		const { keys, view, closed } = open(settings);
		keys("j", "k", "f", "j", "j", "k", "f");
		expect(view()).toContain("Model roles");
		keys("s");
		expect(await closed).toBe(true);
		expect(settings.getGlobal("modelRoles")?.default).toBe(ids[1]);
	} finally {
		setKeybindings(previous);
	}
});

test("remapped cancel backs out before picker search, name entry or save", async () => {
	setThemeInstance(await loadTestTheme());
	const previous = getKeybindings();
	try {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "s" }));
		const settings = Settings.isolated();
		const { keys, view, closed } = open(settings);
		keys("\r", "s");
		expect(view()).toContain("Model roles");
		keys("n", "a", "s");
		expect(view()).not.toContain("New role:");
		keys("\r", "\r", "s");
		expect(await closed).toBe(false);
		expect(settings.getModelRole("default")).toBeUndefined();
	} finally {
		setKeybindings(previous);
	}
});

test("role draft reorders retries, cancels and clears back to auto", async () => {
	setThemeInstance(await loadTestTheme());
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", ids);
	const { keys, view } = open(settings);
	expect(view()).toContain("retry 2");
	view(28);
	keys("\x1b[B", "\x1b[B", "[", "s");
	await Bun.sleep(0);
	expect(settings.getGlobal("modelRoles")?.default).toEqual([ids[0], ids[2], ids[1]]);
	const cancelled = open(settings);
	cancelled.keys("x", "\x1b");
	expect(settings.getGlobal("modelRoles")?.default).toBeArray();
	const clear = open(settings);
	clear.keys("x");
	expect(clear.view()).toContain(`Auto: ${ids[0]}`);
	clear.keys("s");
	await Bun.sleep(0);
	expect(settings.getGlobal("modelRoles")?.default).toBeUndefined();
});

test("picker, effort, retries, cycle and limit survive reopening config", async () => {
	setThemeInstance(await loadTestTheme());
	const dir = TempDir.createSync("@role-editor-");
	try {
		const options = { agentDir: dir.path(), cwd: dir.path() };
		const settings = await Settings.loadForScope(options);
		const { keys, view, closed } = open(settings);
		const down = "\x1b[B";
		keys("\r", "\r", "t", "f", down, "\r", "f", down, down, "\r", "[");
		expect(view()).toContain("high");
		keys("n", "f", "a", "s", "t", "\r", down, "\r", "c", "[", "l");
		expect(view()).toContain("fast > default");
		keys("s");
		expect(await closed).toBe(true);
		const loaded = await Settings.loadForScope(options);
		expect(loaded.getModelRole("default")).toEqual([`${ids[0]}:high`, ids[2], ids[1]]);
		expect(loaded.getModelRole("fast")).toBe(ids[1]);
		expect(loaded.get("cycleOrder")).toEqual(["fast", "default"]);
		expect(loaded.get("compaction.thresholdTokens")).toBe(25000);
	} finally {
		dir.removeSync();
	}
});

test("saved global chain supersedes only its retained tail after project removal", async () => {
	setThemeInstance(await loadTestTheme());
	const dir = TempDir.createSync("@role-editor-");
	try {
		const options = { agentDir: dir.path(), cwd: dir.path() };
		const project = Bun.file(`${dir.path()}/.cursor/settings.json`);
		await Bun.write(project, JSON.stringify({ modelRoles: { default: ids[1], fast: ids[1] } }));
		await Bun.write(
			`${dir.path()}/config.yml`,
			Bun.YAML.stringify({
				modelRoles: { default: ids[0], fast: ids[0] },
				retry: { fallbackChains: { default: [ids[2]], fast: [ids[2]] } },
			}),
		);
		const settings = await Settings.loadForScope(options);
		expect(settings.getModelRole("default")).toEqual([ids[1], ids[2]]);
		const { keys, closed } = open(settings);
		keys("f", "\x1b[B", "\r", "s");
		expect(await closed).toBe(true);
		await project.delete();
		const loaded = await Settings.loadForScope(options);
		expect(loaded.getModelRole("default")).toEqual(ids.slice(0, 2));
		expect(loaded.getModelRole("fast")).toEqual([ids[0], ids[2]]);
	} finally {
		dir.removeSync();
	}
});

test("agent override uses a separate path; conflicting draft stays open", async () => {
	setThemeInstance(await loadTestTheme());
	const settings = Settings.isolated();
	const { keys, view } = open(settings);
	expect(view()).toContain("All");
	keys("\t", "\t", "\t", "\r", "\r", "f", "\x1b[B", "\r", "s");
	await Bun.sleep(0);
	expect(settings.get("task.agentModelOverrides").executor).toEqual(ids.slice(0, 2));
	expect(settings.getModelRole("executor")).toBeUndefined();
	const stale = open(settings);
	stale.keys("\r", "\r");
	settings.setGlobalModelRole("default", ids[2]);
	stale.keys("s");
	await Bun.sleep(0);
	expect(stale.view()).toContain("Save failed");
	expect(settings.getModelRole("default")).toBe(ids[2]);
});
