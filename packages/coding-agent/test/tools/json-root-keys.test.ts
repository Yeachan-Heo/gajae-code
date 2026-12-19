import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentTool } from "@gajae-code/agent-core";
import type { TUI } from "@gajae-code/tui";
import { ToolExecutionComponent } from "../../src/modes/components/tool-execution";
import { initTheme, theme as liveTheme } from "../../src/modes/theme/theme";
import { renderMCPCall, renderMCPResult } from "../../src/runtime-mcp/render";
import {
	formatArgsInline,
	intentArgumentVisibilityForParameters,
	renderJsonTreeLines,
} from "../../src/tools/json-tree";

beforeAll(async () => {
	await initTheme(false, "unicode");
});

function renderRootTree(args: Record<string, unknown>): string {
	return renderJsonTreeLines(args, liveTheme, 6, 20, 60)
		.lines.map(line => Bun.stripANSI(line))
		.join("\n");
}

describe("own JSON argument keys", () => {
	for (const key of ["constructor", "toString", "__proto__"]) {
		it(`keeps ${key} in inline arguments`, () => {
			const args = JSON.parse(`{"${key}":1,"normal":2}`);
			expect(formatArgsInline(args, 200)).toContain(`${key}=1`);
			expect(formatArgsInline(args, 200)).toContain("normal=2");
		});
		it(`keeps ${key} in root tree arguments`, () => {
			const args = JSON.parse(`{"${key}":1,"normal":2}`);
			expect(renderRootTree(args)).toContain(`${key}: 1`);
		});
	}
	it("still hides only reserved root argument metadata", () => {
		const args = { intent: "intent", __partialJson: true, normal: 2 };
		expect(formatArgsInline(args, 200)).toBe("normal=2");
		const output = renderRootTree(args);
		expect(output).toContain("normal: 2");
		expect(output).not.toContain("intent:");
		expect(output).not.toContain("__partialJson:");
	});
	it("keeps ordinary and nested object keys", () => {
		const args = JSON.parse('{"nested":{"constructor":1,"toString":2,"__proto__":3}}');
		const out = renderRootTree(args);
		for (const key of ["constructor", "toString", "__proto__"]) expect(out).toContain(`${key}:`);
	});
});

describe("schema-owned intent arguments", () => {
	const uiStub = { requestRender() {} } as unknown as TUI;

	function renderGenericTool(tool: AgentTool, args: Record<string, unknown>, expanded: boolean): string {
		const component = new ToolExecutionComponent(tool.name, args, {}, tool, uiStub, process.cwd());
		component.setExpanded(expanded);
		component.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
		return component
			.render(120)
			.map(line => Bun.stripANSI(line))
			.join("\n");
	}

	it("keeps domain intent visible in generic collapsed and expanded rendering", () => {
		const tool = {
			name: "domain-intent",
			label: "Domain intent",
			description: "Tool with a domain intent argument",
			parameters: {
				type: "object",
				properties: { intent: { type: "string" }, path: { type: "string" } },
				required: ["intent"],
				additionalProperties: false,
			},
			execute: async () => ({ content: [], details: {} }),
		} as unknown as AgentTool;
		const args = { intent: "inspect", path: "a.ts" };
		expect(renderGenericTool(tool, args, false)).toContain('intent="inspect"');
		expect(renderGenericTool(tool, args, true)).toContain('intent: "inspect"');
	});

	it("keeps hiding tracing intent for a generic tool whose schema does not own it", () => {
		const tool = {
			name: "plain-intentless",
			label: "Plain",
			description: "Tool without a domain intent argument",
			parameters: {
				type: "object",
				properties: { path: { type: "string" } },
				additionalProperties: false,
			},
			execute: async () => ({ content: [], details: {} }),
		} as unknown as AgentTool;
		const args = { intent: "Tracing intent", path: "a.ts" };
		expect(renderGenericTool(tool, args, false)).not.toContain("intent=");
		expect(renderGenericTool(tool, args, true)).not.toContain("intent:");
	});

	it("honors schema-owned intent in MCP argument rendering", () => {
		const args = { intent: "domain", normal: 2 };
		const visibility = intentArgumentVisibilityForParameters({
			type: "object",
			properties: { intent: { type: "string" }, normal: { type: "number" } },
		});
		const preview = renderMCPCall(args, liveTheme, "MCP domain", visibility)
			.render(100)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(preview).toContain('intent="domain"');
		const expanded = renderMCPResult(
			{ content: [{ type: "text", text: "complete" }] },
			{ expanded: true, isPartial: false },
			liveTheme,
			args,
			visibility,
		)
			.render(100)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(expanded).toContain('intent: "domain"');
	});
});

for (const key of ["constructor", "toString", "__proto__"]) {
	it(`shows ${key} through the real MCP call and expanded result components`, () => {
		const args = JSON.parse(`{"${key}":1,"intent":"intent","__partialJson":true}`);
		const preview = renderMCPCall(args, liveTheme, "MCP example")
			.render(100)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		const expanded = renderMCPResult(
			{ content: [{ type: "text", text: "complete" }] },
			{ expanded: true, isPartial: false },
			liveTheme,
			args,
		)
			.render(100)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(preview).toContain(`${key}=1`);
		expect(expanded).toContain(`${key}: 1`);
		expect(expanded).not.toContain("intent:");
		expect(expanded).not.toContain("__partialJson:");
	});
}
