import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@gajae-code/agent-core";
import { TreeSelectorComponent } from "../../../src/modes/components/tree-selector";
import * as themeModule from "../../../src/modes/theme/theme";
import { SILENT_ABORT_MARKER } from "../../../src/session/messages";
import type { SessionEntry, SessionTreeNode } from "../../../src/session/session-manager";

let counter = 0;
function makeMessageNode(message: AgentMessage, parent?: SessionTreeNode): SessionTreeNode {
	const id = `entry-${counter++}`;
	const entry: SessionEntry = {
		type: "message",
		id,
		parentId: parent?.entry.id ?? null,
		timestamp: new Date().toISOString(),
		message,
	};
	const node: SessionTreeNode = { entry, children: [] };
	parent?.children.push(node);
	return node;
}

function assistant(fields: Record<string, unknown>): AgentMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "opencodex",
		model: "deepseek",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
		...fields,
	} as AgentMessage;
}

function render(root: SessionTreeNode, leafId: string): string {
	const selector = new TreeSelectorComponent(
		[root],
		leafId,
		60,
		() => {},
		() => {},
	);
	return Bun.stripANSI(selector.render(120).join("\n"));
}

describe("TreeSelectorComponent silent-abort rendering", () => {
	beforeAll(async () => {
		await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
	});

	it("hides a silently retried attempt instead of showing it as aborted", () => {
		const root = makeMessageNode({ role: "user", content: "look up the value", timestamp: 1 });
		const retried = makeMessageNode(
			assistant({ stopReason: "aborted", errorCode: "retried_attempt", errorMessage: SILENT_ABORT_MARKER }),
			root,
		);
		const answer = makeMessageNode(assistant({ content: [{ type: "text", text: "done" }] }), retried);

		const rendered = render(root, answer.entry.id);

		expect(rendered).toContain("done");
		expect(rendered).not.toContain("(aborted)");
		expect(rendered).not.toContain(SILENT_ABORT_MARKER);
	});

	it("labels the silently retried attempt without the marker when it is the current leaf", () => {
		const root = makeMessageNode({ role: "user", content: "look up the value", timestamp: 1 });
		const retried = makeMessageNode(
			assistant({ stopReason: "aborted", errorCode: "retried_attempt", errorMessage: SILENT_ABORT_MARKER }),
			root,
		);

		const rendered = render(root, retried.entry.id);

		expect(rendered).not.toContain("(aborted)");
		expect(rendered).not.toContain(SILENT_ABORT_MARKER);
	});

	it("still labels a genuine abort", () => {
		const root = makeMessageNode({ role: "user", content: "look up the value", timestamp: 1 });
		const aborted = makeMessageNode(assistant({ stopReason: "aborted" }), root);
		const answer = makeMessageNode(assistant({ content: [{ type: "text", text: "done" }] }), aborted);

		expect(render(root, answer.entry.id)).toContain("(aborted)");
	});
});
