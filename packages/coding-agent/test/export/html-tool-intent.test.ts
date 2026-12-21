import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentState } from "@gajae-code/agent-core";
import { exportSessionToHtml } from "@gajae-code/coding-agent/export/html";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TEMPLATE } from "../../src/export/html/template.generated";

function embeddedSessionText(html: string): string {
	const match = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
	if (!match?.[1]) throw new Error("HTML export is missing embedded session data");
	return Buffer.from(match[1], "base64").toString("utf8");
}

function renderToolCallWith(intentOwnedTools: Set<string> | null) {
	const script = TEMPLATE.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1];
	if (!script) throw new Error("inlined <script> block not found in TEMPLATE");
	const start = script.indexOf("function renderToolCall(call)");
	const end = script.indexOf("function buildShareUrl(entryId)", start);
	if (start === -1 || end === -1) throw new Error("renderToolCall block not found in TEMPLATE");
	const source = script.slice(start, end);
	const factory = new Function(
		"intentOwnedTools",
		"findToolResult",
		"escapeHtml",
		"escapeHtmlAttribute",
		"TOOL_RENDERERS",
		"renderGenericTool",
		`${source}\nreturn renderToolCall;`,
	) as (
		intentOwnedTools: Set<string> | null,
		findToolResult: () => undefined,
		escapeHtml: (text: string) => string,
		escapeHtmlAttribute: (text: string) => string,
		renderers: Record<string, unknown>,
		renderGenericTool: (name: string, args: Record<string, unknown>) => string,
	) => (call: { id: string; name: string; arguments: Record<string, unknown> }) => string;
	return factory(
		intentOwnedTools,
		() => undefined,
		text => text,
		text => text,
		{},
		(_name, args) => `<pre>${JSON.stringify(args)}</pre>`,
	);
}

describe("HTML export tool intent projection", () => {
	it("keeps tool-owned intent as an argument instead of a tracing label", () => {
		const renderOwned = renderToolCallWith(new Set(["custom"]));
		const owned = renderOwned({
			id: "own-1",
			name: "custom",
			arguments: { intent: "domain intent", path: "a.ts" },
		});
		expect(owned).not.toContain("tool-intent");
		expect(owned).toContain('"intent":"domain intent"');

		const renderTraced = renderToolCallWith(new Set());
		const traced = renderTraced({
			id: "trace-1",
			name: "bash",
			arguments: { intent: "Tracing narration", _i: "Legacy narration", command: "ls" },
		});
		expect(traced).toContain("Tracing narration");
		expect(traced).not.toContain("Legacy narration");
		expect(traced).not.toContain('"intent"');

		const legacy = renderTraced({
			id: "legacy-1",
			name: "bash",
			arguments: { _i: "Legacy narration", command: "ls" },
		});
		expect(legacy).toContain("Legacy narration");
		expect(legacy).not.toContain('"_i"');
	});

	it("keeps intent as an argument when ownership metadata is unavailable", () => {
		const render = renderToolCallWith(null);
		const rendered = render({
			id: "unknown-1",
			name: "custom",
			arguments: { intent: "domain intent" },
		});
		expect(rendered).not.toContain("tool-intent");
		expect(rendered).toContain('"intent":"domain intent"');
	});

	it("embeds tools that own their intent argument for the renderer", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-html-intent-"));
		let session: SessionManager | undefined;
		try {
			session = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
			session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			const outputPath = path.join(tempDir, "export.html");
			const state = {
				systemPrompt: ["prompt"],
				tools: [
					{
						name: "custom",
						description: "Custom",
						parameters: {
							type: "object",
							properties: { intent: { type: "string" }, path: { type: "string" } },
						},
					},
				],
			} as unknown as AgentState;
			await exportSessionToHtml(session, state, { outputPath });
			const parsed = JSON.parse(embeddedSessionText(await Bun.file(outputPath).text())) as {
				intentOwnedTools?: string[];
			};
			expect(parsed.intentOwnedTools).toEqual(["custom"]);
		} finally {
			await session?.close();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});
});
