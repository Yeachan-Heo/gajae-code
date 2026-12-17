import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { KeybindingsManager } from "@gajae-code/coding-agent/config/keybindings";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import * as themeModule from "@gajae-code/coding-agent/modes/theme/theme";
import { bashToolRenderer } from "@gajae-code/coding-agent/tools/bash";
import { sshToolRenderer } from "@gajae-code/coding-agent/tools/ssh";
import { resetVimRendererStateForTest, vimToolRenderer } from "@gajae-code/coding-agent/tools/vim";
import { getKeybindings, setKeybindings, type TUI } from "@gajae-code/tui";
import { loadTestTheme } from "../helpers/test-theme";

async function getUiTheme() {
	await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
	const theme = await loadTestTheme();
	expect(theme).toBeDefined();
	return theme!;
}

describe("pending tool card rendering", () => {
	let originalKeybindings: ReturnType<typeof getKeybindings>;

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		originalKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
	});

	afterEach(() => {
		resetSettingsForTest();
		resetVimRendererStateForTest();
		setKeybindings(originalKeybindings);
	});

	it("renders the bash pending card from renderCall and matches an empty partial result", async () => {
		const uiTheme = await getUiTheme();
		const args = { command: "echo hello" };
		const options = { expanded: false, isPartial: true };
		const call = bashToolRenderer.renderCall(args, options, uiTheme).render(80);
		const partial = bashToolRenderer
			.renderResult({ content: [], details: {}, isError: false }, options, uiTheme, args)
			.render(80);

		expect(Bun.stripANSI(call.join("\n"))).toContain("echo hello");
		expect(call).toEqual(partial);
	});

	it("shows a single pending bash card before and after the first partial output", async () => {
		const uiTheme = await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent("bash", { command: "echo hello" }, {}, undefined, uiStub);
		const topLeft = uiTheme.boxSharp.topLeft;

		const before = Bun.stripANSI(component.render(80).join("\n"));
		expect(before.split(topLeft)).toHaveLength(2);
		expect(before).toContain("Bash");
		expect(before).toContain("$ echo hello");

		component.updateResult({ content: [{ type: "text", text: "hello\n" }], details: {} }, true);

		const after = Bun.stripANSI(component.render(80).join("\n"));
		expect(after.split(topLeft)).toHaveLength(2);
		expect(after.match(/Bash/g)).toHaveLength(1);
		expect(after).toContain("hello");
	});

	it("renders the ssh pending card from renderCall and matches an empty partial result", async () => {
		const uiTheme = await getUiTheme();
		const args = { host: "example", command: "ls" };
		const options = { expanded: false, isPartial: true };
		const call = sshToolRenderer.renderCall(args, options, uiTheme).render(80);
		const partial = sshToolRenderer.renderResult({ content: [], details: {} }, options, uiTheme, args).render(80);

		expect(Bun.stripANSI(call.join("\n"))).toContain("[example] $ ls");
		expect(call).toEqual(partial);
	});

	it("renders a pending card for the first streamed vim call", async () => {
		const uiTheme = await getUiTheme();
		const component = vimToolRenderer.renderCall(
			{ file: "preview.txt", steps: [{ kbd: ["ggdGi"] }] },
			{ expanded: false, isPartial: true, spinnerFrame: 0 },
			uiTheme,
		);
		const raw = component.render(80).join("\n");
		const rendered = Bun.stripANSI(raw);

		expect(raw).toContain(uiTheme.boxSharp.topLeft);
		expect(rendered).toContain("ggdGi");
		expect(rendered).not.toContain(">1│");
	});
});
