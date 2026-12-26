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

	it("bounds a streaming bash preview to the pending card grammar", async () => {
		const uiTheme = await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, uiStub);

		const pendingPreview = component.renderTranscriptStatus(80, component.render(80));
		const pendingText = Bun.stripANSI(pendingPreview.join("\n"));
		expect(pendingText).toContain("Bash");
		expect(pendingText).toContain("$ printf output");
		expect(pendingText).not.toContain("running…");

		component.updateResult(
			{
				content: [
					{
						type: "text",
						text: Array.from({ length: 40 }, (_, index) => `out-${index}`).join("\n"),
					},
				],
			},
			true,
		);
		const streamingPreview = component.renderTranscriptStatus(80, component.render(80));
		const streamingText = Bun.stripANSI(streamingPreview.join("\n"));
		expect(streamingPreview.length).toBe(pendingPreview.length);
		expect(streamingText).toContain("Bash");
		expect(streamingText).toContain("$ printf output");
		expect(streamingText).toContain("out-39");
		expect(streamingText).toContain(uiTheme.boxSharp.bottomLeft);
		expect(streamingText).not.toContain("running…");
	});

	it("keeps the edit pending header without a synthesized running status", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent(
			"edit",
			{ file_path: "notes/plan.ts", old_string: "a", new_string: "b" },
			{},
			undefined,
			uiStub,
		);
		const preview = component.renderTranscriptStatus(80, component.render(80));
		const text = Bun.stripANSI(preview.join("\n"));
		expect(text).toContain("notes/plan.ts");
		expect(text).not.toContain("running…");
	});

	it("keeps task and subagent renderers instead of synthesizing a running status", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		for (const [toolName, label] of [
			["task", "Task"],
			["subagent", "Subagent"],
		] as const) {
			const component = new ToolExecutionComponent(
				toolName,
				{ agent: "architect", task: "x" },
				{},
				undefined,
				uiStub,
			);
			const preview = component.renderTranscriptStatus(80, component.render(80));
			const text = Bun.stripANSI(preview.join("\n"));
			expect(text).toContain(label);
			expect(text).not.toContain("running…");
		}
	});

	it("bounds eval pending and streaming previews to the settled collapsed card", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const code = Array.from({ length: 15 }, (_, index) => `value_${index} = ${index}`).join("\n");
		const args = { cells: [{ language: "py", code }] };
		const component = new ToolExecutionComponent("eval", args, {}, undefined, uiStub);
		const pendingPreview = component.renderTranscriptStatus(80, component.render(80));
		expect(Bun.stripANSI(pendingPreview.join("\n"))).toContain("more lines");

		component.updateResult(
			{
				content: [],
				details: { cells: [{ index: 0, code, language: "py", output: "live-output", status: "running" }] },
			},
			true,
		);
		const partialPreview = component.renderTranscriptStatus(80, component.render(80));
		component.updateResult(
			{
				content: [],
				details: { cells: [{ index: 0, code, language: "py", output: "final-output", status: "complete" }] },
			},
			false,
		);
		const finalLines = component.render(80);
		expect(pendingPreview.length).toBeLessThanOrEqual(finalLines.length);
		expect(partialPreview.length).toBeLessThanOrEqual(finalLines.length);
	});

	it("keeps the latest streaming output for one-slot ssh and eval previews", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const ssh = new ToolExecutionComponent("ssh", { host: "example", command: "tail -f" }, {}, undefined, uiStub);
		ssh.updateResult({ content: [{ type: "text", text: "oldest\nlatest" }] }, true);
		const sshPreview = Bun.stripANSI(ssh.renderTranscriptStatus(80, ssh.render(80)).join("\n"));
		expect(sshPreview).toContain("latest");
		ssh.updateResult(
			{ content: [{ type: "text", text: Array.from({ length: 8 }, (_, index) => `ssh-${index}`).join("\n") }] },
			true,
		);
		expect(Bun.stripANSI(ssh.renderTranscriptStatus(80, ssh.render(80)).join("\n"))).toContain("ssh-7");

		const evalCell = new ToolExecutionComponent(
			"eval",
			{ cells: [{ language: "py", code: "value = 1" }] },
			{},
			undefined,
			uiStub,
		);
		evalCell.updateResult(
			{
				content: [],
				details: {
					cells: [{ index: 0, code: "value = 1", language: "py", output: "live-output", status: "running" }],
				},
			},
			true,
		);
		const evalPreview = Bun.stripANSI(evalCell.renderTranscriptStatus(80, evalCell.render(80)).join("\n"));
		expect(evalPreview).toContain("live-output");
		evalCell.updateResult(
			{
				content: [],
				details: {
					cells: [
						{
							index: 0,
							code: "value = 1",
							language: "py",
							output: Array.from({ length: 12 }, (_, index) => `eval-${index}`).join("\n"),
							status: "running",
						},
					],
				},
			},
			true,
		);
		expect(Bun.stripANSI(evalCell.renderTranscriptStatus(80, evalCell.render(80)).join("\n"))).toContain("eval-11");
	});

	it("bounds pending previews after projection renders with a live row budget", async () => {
		await getUiTheme();
		const uiStub = {
			requestRender() {},
			getLiveTranscriptRowBudget: () => 10,
		} as unknown as TUI;
		const command = Array.from({ length: 40 }, (_, index) => `echo command-${index}`).join("\n");
		const component = new ToolExecutionComponent("bash", { command }, {}, undefined, uiStub);
		component.setArgsComplete();
		component.updateResult(
			{
				content: [
					{
						type: "text",
						text: Array.from({ length: 40 }, (_, index) => `output-${index}`).join("\n"),
					},
				],
				details: {},
			},
			true,
		);
		const preview = component.renderTranscriptStatus(40, component.render(40));
		expect(preview.length).toBeLessThanOrEqual(10);
		const text = Bun.stripANSI(preview.join("\n"));
		expect(text).toContain("Bash");
		expect(text).toContain("command-0");
	});

	it("does not reuse a pending preview floor captured at a different width", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const command = `printf ${"wrapped-command-".repeat(20)}`;
		const component = new ToolExecutionComponent("bash", { command }, {}, undefined, uiStub);
		const narrowPending = component.renderTranscriptStatus(40, component.render(40));
		expect(narrowPending.length).toBeGreaterThan(5);
		component.updateResult({ content: [{ type: "text", text: "live" }] }, true);
		const widePreview = component.renderTranscriptStatus(100, component.render(100));
		expect(widePreview.length).toBeLessThan(narrowPending.length);
		expect(widePreview.at(-1)).toContain(themeModule.theme.boxSharp.bottomLeft);
	});

	it("prioritizes streaming output over timeout metadata in two-slot previews", async () => {
		await getUiTheme();
		const uiStub = {
			requestRender() {},
			getLiveTranscriptRowBudget: () => 5,
		} as unknown as TUI;
		const component = new ToolExecutionComponent(
			"bash",
			{ command: "printf live", timeout: 30 },
			{},
			undefined,
			uiStub,
		);
		component.renderTranscriptStatus(80, component.render(80));
		component.updateResult({ content: [{ type: "text", text: "live" }], details: { timeoutSeconds: 30 } }, true);
		const preview = Bun.stripANSI(component.renderTranscriptStatus(80, component.render(80)).join("\n"));
		expect(preview).toContain("live");
		expect(preview).not.toContain("Timeout");
	});

	it("normalizes control characters in the pending write path", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent(
			"write",
			{ file_path: "notes/tab\tline\n\u202eevil.txt", content: "value" },
			{},
			undefined,
			uiStub,
		);
		const pending = component.renderTranscriptStatus(80, component.render(80));
		const pendingText = Bun.stripANSI(pending.join("\n"));
		expect(pendingText).not.toContain("\u202e");
		expect(pendingText).toContain("notes/tab line evil.txt");
		component.updateResult({ content: [], details: {} }, false);
		expect(pending.length).toBe(component.render(80).length);
	});

	it("keeps the latest eval output in a narrow one-slot preview", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent(
			"eval",
			{ cells: [{ language: "py", code: "value = 1" }] },
			{},
			undefined,
			uiStub,
		);
		component.renderTranscriptStatus(36, component.render(36));
		component.updateResult(
			{
				content: [],
				details: {
					cells: [
						{
							index: 0,
							code: "value = 1",
							language: "py",
							output: Array.from({ length: 12 }, (_, index) => `eval-${index}`).join("\n"),
							status: "running",
						},
					],
				},
			},
			true,
		);
		const preview = Bun.stripANSI(component.renderTranscriptStatus(36, component.render(36)).join("\n"));
		expect(preview).toContain("eval-11");
	});

	it("renders a boxed ellipsis row when a streaming card clips its middle", async () => {
		const uiTheme = await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const command = `printf ${"wide-command-".repeat(8)}`;
		const component = new ToolExecutionComponent("bash", { command }, {}, undefined, uiStub);
		component.renderTranscriptStatus(40, component.render(40));
		component.updateResult(
			{
				content: [
					{
						type: "text",
						text: Array.from({ length: 20 }, (_, index) => `output-${index}`).join("\n"),
					},
				],
			},
			true,
		);
		const preview = component.renderTranscriptStatus(40, component.render(40));
		const ellipsisRow = preview.find(line => Bun.stripANSI(line).includes("…"));
		expect(ellipsisRow).toBeDefined();
		expect(Bun.stripANSI(ellipsisRow!).split(uiTheme.boxSharp.vertical).length - 1).toBeGreaterThanOrEqual(2);
		expect(Bun.stripANSI(preview.join("\n"))).toContain("output-19");
	});

	it("does not keep an empty-argument floor when eval args update before the first partial", async () => {
		const uiTheme = await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent("eval", {}, {}, undefined, uiStub);
		component.renderTranscriptStatus(80, component.render(80));
		component.updateArgs({ cells: [{ language: "py", code: "value = 1" }] });
		component.setArgsComplete();
		component.updateResult(
			{
				content: [],
				details: {
					cells: [{ index: 0, code: "value = 1", language: "py", output: "live-output", status: "running" }],
				},
			},
			true,
		);
		const preview = component.renderTranscriptStatus(80, component.render(80));
		const text = Bun.stripANSI(preview.join("\n"));
		expect(preview.length).toBeGreaterThan(2);
		expect(text).toContain("live-output");
		expect(text).toContain(uiTheme.boxSharp.bottomLeft);
	});

	it("keeps expanded pending edit preview rows", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const diff = "@@ -1,2 +1,2 @@\n-before\n+after\n keep";
		const component = new ToolExecutionComponent(
			"edit",
			{ file_path: "notes/plan.ts", op: "update", diff },
			{},
			undefined,
			uiStub,
		);
		component.setExpanded(true);
		const rendered = component.render(80);
		const preview = component.renderTranscriptStatus(80, rendered);
		expect(preview.length).toBeGreaterThan(2);
		const text = Bun.stripANSI(preview.join("\n"));
		expect(text).toContain("before");
		expect(text).toContain("after");

		component.updateResult(
			{
				content: [],
				details: { diff, perFileResults: [{ path: "notes/plan.ts", diff }] },
			},
			false,
		);
		expect(preview.length).toBeLessThanOrEqual(component.render(80).length);
	});

	it("keeps write streaming and settled preview heights aligned", async () => {
		await getUiTheme();
		const uiStub = { requestRender() {} } as unknown as TUI;
		const component = new ToolExecutionComponent(
			"write",
			{
				file_path: `notes/${"segment/".repeat(12)}plan.txt`,
				content: Array.from({ length: 8 }, (_, index) => `line-${index}-${"x".repeat(120)}`).join("\n"),
			},
			{},
			undefined,
			uiStub,
		);
		const pendingPreview = component.renderTranscriptStatus(80, component.render(80));
		component.updateResult({ content: [], details: {} }, false);
		expect(pendingPreview.length).toBe(component.render(80).length);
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
