import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { TUI } from "@gajae-code/tui";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

const components: ToolExecutionComponent[] = [];
afterEach(() => {
	for (const component of components.splice(0)) component.dispose();
});

function create(toolName = "subsession", shortcut = "Alt+H"): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		toolName,
		{ action: "spawn", prompt: "private-prompt", environment: "private-environment" },
		{ observerShortcut: shortcut, parentAgentId: "0-Main", showImages: false },
		undefined,
		{ requestRender() {} } as unknown as TUI,
	);
	components.push(component);
	return component;
}

function details(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		action: "spawn",
		handle: "review-2",
		sessionId: "private-session-id",
		label: "Review ownership",
		cwd: `${os.homedir()}/repo/.worktrees/review`,
		hostState: "open",
		initialTurn: { clientRef: "turn-ref", commandId: "command-ref", turnId: "turn-id" },
		transcriptRef: "private-transcript-ref",
		grant: "private-grant",
		...overrides,
	};
}

function update(component: ToolExecutionComponent, receipt: unknown, partial = false, isError = false): void {
	component.updateResult(
		{ content: [{ type: "text", text: "private-raw-output" }], details: receipt, isError },
		partial,
	);
}

function render(component: ToolExecutionComponent, width = 160): string {
	return component
		.render(width)
		.map(line => Bun.stripANSI(line))
		.join("\n");
}

describe("Agent Hub transcript receipts", () => {
	it("uses the effective shortcut and owned handle, not session authority fields", () => {
		const component = create();
		update(component, details());
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const output = render(component);
			expect(output).toContain("Subsession started");
			expect(output).toContain("Review ownership [GJC] · review-2");
			expect(output).toContain("cwd: ~/repo/.worktrees/review · parent: 0-Main · turn: turn-ref");
			expect(output).toContain("Alt+H: Agent Hub · /hub sessions review-2");
			expect(output).not.toContain("private-");
			expect(output).not.toContain("Ctrl+S");
			expect(output).not.toContain("attach");
		}
	});

	it("reconciles the same component without duplicating its receipt", () => {
		const component = create();
		expect(render(component)).toContain("admission pending");
		update(component, details(), true);
		expect(render(component)).not.toContain("Subsession started");
		update(component, details({ hostState: "uncertain" }));
		expect(render(component)).toContain("admission unconfirmed");
		update(component, details());
		const output = render(component);
		expect(output.match(/Subsession started/g)).toHaveLength(1);
		expect(output).not.toContain("admission unconfirmed");
	});

	it("does not claim admission for errors or malformed receipts", () => {
		const component = create();
		for (const receipt of [
			null,
			[],
			details({ initialTurn: {} }),
			details({ handle: "review-2\n/hub jobs" }),
			details({ hostState: "unknown" }),
		]) {
			update(component, receipt);
			const output = render(component);
			expect(output).toContain("admission unconfirmed");
			expect(output).not.toContain("Subsession started");
			expect(output).not.toContain("private-");
			expect(output).not.toContain("/hub jobs");
		}
		update(component, details(), false, true);
		expect(render(component)).not.toContain("Subsession started");
	});

	it("sanitizes display fields and fits narrow terminal widths", () => {
		const component = create();
		update(
			component,
			details({ label: "\u001b]52;c;clipboard-secret\u0007리뷰\tlabel\nnext", cwd: `${os.homedir()}/repo\npath` }),
		);
		const output = render(component);
		expect(output).toContain("리뷰 label next");
		expect(output).not.toContain("clipboard-secret");
		for (const width of [24, 48, 80]) {
			for (const line of component.render(width)) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("links Task and detached subagent cards to the same hub without a hard-coded shortcut", () => {
		for (const name of ["task", "subagent"]) {
			const component = create(name);
			expect(render(component)).toContain("[Task] · Alt+H: Agent Hub · /hub sessions");
		}
		const component = create("subsession", "");
		update(component, details());
		expect(render(component)).toContain("Agent Hub · /hub sessions review-2");
		expect(render(component)).not.toContain("Ctrl+S");
	});
});
