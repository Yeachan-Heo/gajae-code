import { describe, expect, it } from "bun:test";
import { TEMPLATE } from "../../src/export/html/template.generated";
import { SILENT_ABORT_MARKER } from "../../src/session/messages";

interface Entry {
	type: "message";
	id: string;
	parentId: string | null;
	timestamp: string;
	message: Record<string, unknown>;
}

function loadTemplate() {
	const script = TEMPLATE.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1];
	if (!script) throw new Error("inlined <script> block not found in TEMPLATE");
	const start = script.indexOf("const SILENT_ABORT_MARKER");
	const end = script.indexOf("const globalStats = computeStats(entries);", start);
	if (start === -1 || end === -1) throw new Error("template render helpers not found");
	const factory = new Function(
		"leafId",
		"urlTargetId",
		"searchQuery",
		"filterMode",
		"formatTimestamp",
		"safeMarkedParse",
		"document",
		`${script.slice(start, end)}\nreturn { filterNodes, getTreeNodeDisplayHtml, renderEntry };`,
	);
	return factory(
		"leaf",
		undefined,
		"",
		"default",
		() => "",
		(text: string) => text,
		{
			createElement: () => {
				let text = "";
				return {
					set textContent(value: string) {
						text = String(value);
					},
					get innerHTML() {
						return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
					},
				};
			},
		},
	) as {
		filterNodes: (nodes: { node: { entry: Entry; label?: string } }[], currentLeafId: string) => unknown[];
		getTreeNodeDisplayHtml: (entry: Entry, label?: string) => string;
		renderEntry: (entry: Entry) => string;
	};
}

function assistantEntry(id: string, message: Record<string, unknown>): Entry {
	return {
		type: "message",
		id,
		parentId: "user",
		timestamp: new Date(0).toISOString(),
		message: { role: "assistant", content: [], ...message },
	};
}

const retried = assistantEntry("retried", {
	stopReason: "aborted",
	errorCode: "retried_attempt",
	errorMessage: SILENT_ABORT_MARKER,
});
const aborted = assistantEntry("aborted", { stopReason: "aborted" });
const leaf = assistantEntry("leaf", { stopReason: "stop", content: [{ type: "text", text: "done" }] });

describe("HTML export silent-abort projection", () => {
	const template = loadTemplate();

	it("omits a silently retried attempt from the message feed", () => {
		expect(template.renderEntry(retried)).toBe("");
		expect(template.renderEntry(aborted)).toContain("Aborted");
	});

	it("hides the retried attempt from the sidebar tree and never labels it aborted", () => {
		const visible = template.filterNodes(
			[retried, aborted, leaf].map(entry => ({ node: { entry } })),
			leaf.id,
		) as { node: { entry: Entry } }[];
		expect(visible.map(node => node.node.entry.id)).toEqual(["aborted", "leaf"]);
		const label = template.getTreeNodeDisplayHtml(retried);
		expect(label).not.toContain("(aborted)");
		expect(label).not.toContain(SILENT_ABORT_MARKER);
		expect(template.getTreeNodeDisplayHtml(aborted)).toContain("(aborted)");
	});
});
