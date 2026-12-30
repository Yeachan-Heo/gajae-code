import { describe, expect, it } from "bun:test";
import { type Component, Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

function lines(render: () => string[]): Component {
	return { render, invalidate() {} };
}

describe("folding completed output above the pinned composer", () => {
	it("admits displaced rows when a new revision and a taller editor share a frame", async () => {
		const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		const chat = new Container();
		const body = Array.from({ length: 30 }, (_, i) => `row-${i}`);
		const draft = ["status", "editor"];
		const footer = lines(() => draft.slice());
		chat.addChild(lines(() => body.slice()));
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			// Keep body height constant so editor growth alone displaces two rows.
			body[29] = "completed";
			draft.push("second line", "third line");
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(term.getScrollBuffer().map(row => row.trimEnd())).toEqual([...body, ...draft]);
		} finally {
			tui.stop();
		}
	});

	it("admits a settled reply when tool expansion is requested before its first paint", async () => {
		const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		const chat = new Container();
		const original = Array.from({ length: 30 }, (_, i) => `old-${i}`);
		const reply = Array.from({ length: 24 }, (_, i) => `reply-${i}`);
		const footer = lines(() => ["status", "editor"]);
		chat.addChild(lines(() => original));
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			chat.addChild(lines(() => reply));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender(false, "tools.expansion");
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
				...original,
				...reply,
				"status",
				"editor",
			]);
		} finally {
			tui.stop();
		}
	});

	it("admits the next reply after folding a card that completed while expanded", async () => {
		const term = new VirtualTerminal(80, 32, { isProcessTerminal: true });
		const tui = new TUI(term);
		const chat = new Container();
		let pending = true;
		let expanded = true;
		const output = Array.from({ length: 52 }, (_, i) => `output-${i}`);
		const card = lines(() => ["command", ...(pending ? ["running"] : expanded ? output : output.slice(-1))]);
		card.isTranscriptSettled = () => !pending;
		chat.addChild(lines(() => ["question", "answer"]));
		chat.addChild(card);
		const footer = lines(() => ["status", "editor"]);
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			pending = false;
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expanded = false;
			tui.requestRender(false, "tools.expansion");
			await term.waitForRender();
			const next = Array.from({ length: 36 }, (_, i) => `next-${i}`);
			chat.addChild(lines(() => next));
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			await term.waitForRender();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(Boolean),
			).toEqual(["question", "answer", "command", ...output.slice(0, 22), "output-51", ...next, "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	it("preserves repeated and blank rows across a fold above the visible suffix", async () => {
		const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		const chat = new Container();
		let open = false;
		const tail = ["before", "same", "", "same", "", "same", "", "same", "", "after", "end", "last"];
		const footer = lines(() => ["status", "editor"]);
		chat.addChild(lines(() => (open ? ["command", "detail", "detail", "", ""] : ["command"])));
		chat.addChild(lines(() => tail));
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			for (open of [true, false]) {
				tui.requestRender(false, "tools.expansion");
				await term.waitForRender();
				expect(term.getScrollBuffer().map(row => row.trimEnd())).toEqual(["command", ...tail, "status", "editor"]);
			}
			tail.push("reply");
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(term.getScrollBuffer().map(row => row.trimEnd())).toEqual(["command", ...tail, "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	for (const settled of [true, false]) {
		for (const withReply of [true, false]) {
			it(`${settled ? "settled Bash" : "manual !seq"}, trailing reply: ${withReply}`, async () => {
				const height = 32;
				const term = new VirtualTerminal(80, height, { isProcessTerminal: true });
				const tui = new TUI(term);
				tui.setClearOnShrink(false);
				const chat = new Container();
				const turn = new Container();
				const conversation = ["user: hello", "assistant: ready"];
				const command = settled ? "Bash: seq 52" : "!seq 52";
				const output = Array.from({ length: 52 }, (_, i) => String(i + 1));
				const expanded = [command, ...output];
				const folded = [command, ...output.slice(settled ? -1 : -10)];
				const reply = withReply ? ["assistant: done"] : [];
				let open = false;
				let draft = ">";
				const card = lines(() => (open ? expanded : folded));
				if (settled) card.isTranscriptSettled = () => true;
				chat.addChild(lines(() => conversation));
				chat.addChild(turn);
				turn.addChild(card);
				if (withReply) turn.addChild(lines(() => reply));
				const footer = lines(() => ["status", draft]);
				footer.handleInput = data => {
					if (data === "\x0f") {
						open = !open;
						tui.requestRender(false, "tools.expansion");
					} else draft += data;
				};
				tui.addChild(chat);
				tui.setViewportAnchorComponent(chat);
				tui.setViewportOutputSource({ identity: "chat", revision: 1n });
				tui.addChild(footer);
				tui.setBottomPinnedComponent(footer);
				tui.setFocus(footer);

				const history = () =>
					term
						.getScrollBuffer()
						.slice(0, -height)
						.map(row => row.trimEnd());
				const input = async (key: string) => {
					term.sendInput(key);
					await term.waitForRender();
				};
				const compact = [...conversation, ...folded, ...reply];
				const full = [...conversation, ...expanded, ...reply];
				const expectFolded = (prompt: string) => {
					const leading = Array<string>(height - compact.length - 2).fill("");
					expect(visible(term)).toEqual([...leading, ...compact, "status", prompt]);
				};
				try {
					tui.start();
					await term.waitForRender();
					expect(visible(term).filter(Boolean)).toEqual([...compact, "status", ">"]);
					await input("\x0f");
					expect(visible(term)).toEqual([...full, "status", ">"].slice(-height));
					// A view toggle must not archive its expanded preview as another turn.
					const committed = history();
					expect(committed.filter(Boolean)).toEqual([]);
					await input("\x0f");
					expectFolded(">");
					expect(history()).toEqual(committed);
					tui.requestRender();
					await term.waitForRender();
					expectFolded(">");
					await input("x");
					expectFolded(">x");
					await input("\x0f");
					expect(visible(term)).toEqual([...full, "status", ">x"].slice(-height));
					expect(history()).toEqual(committed);
					await input("\x0f");
					expectFolded(">x");
					expect(history()).toEqual(committed);

					const next = Array.from({ length: height + 4 }, (_, i) => `next-${i}`);
					chat.addChild(lines(() => next));
					tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					tui.requestRender();
					await term.waitForRender();
					expect(visible(term)).toEqual([...next, "status", ">x"].slice(-height));
					expect(history()).toEqual([...committed, ...compact, ...next.slice(0, 2 - height)]);
				} finally {
					tui.stop();
				}
			});
		}
	}
});
