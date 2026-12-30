import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { initTheme } from "../../../src/modes/theme/theme";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

afterEach(() => resetSettingsForTest());

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

const tokens = (lines: string[]): string[] =>
	lines.flatMap(
		line => line.match(/shell-history-\d+|old-\d+|new-\d+|reply-\d+|progress-row|bash-finished-ok/g) ?? [],
	);

describe("tool execution session rewind", () => {
	for (const isProcessTerminal of [false, true]) {
		for (const nextCount of [52, 2]) {
			for (const withProgress of [false, true]) {
				it(`keeps history and the pinned footer gap-free across 162->${nextCount} rewind (${isProcessTerminal ? "process" : "virtual"} terminal, progress=${withProgress})`, async () => {
					const terminal = new VirtualTerminal(80, 24, { isProcessTerminal });
					const shellRows = Array.from({ length: 6 }, (_, index) => `shell-history-${index}`);
					terminal.write(`${shellRows.join("\r\n")}\r\n`);
					await terminal.flush();

					const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
					tui.setClearOnShrink(false);
					const oldRows = Array.from({ length: 162 }, (_, index) => `old-${index}`);
					const newRows = Array.from({ length: nextCount }, (_, index) => `new-${index}`);
					const reply = Array.from({ length: 108 }, (_, index) => `reply-${String(index).padStart(3, "0")}`);
					const transcript = new Container();
					transcript.addChild(fixed(oldRows));
					const tool = new ToolExecutionComponent("bash", { command: "printf output" }, {}, undefined, tui);
					const chat = new Container();
					chat.addChild(transcript);
					chat.addChild(tool);
					const footer = fixed(["editor", "footer"]);
					tui.addChild(chat);
					if (withProgress) tui.addChild(fixed(["progress-row"]));
					tui.addChild(footer);
					tui.setBottomPinnedComponent(footer);

					const combined = (): string[] => [
						...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
						...plain(terminal.getViewport()),
					];
					const paint = async () => {
						tui.requestRender();
						await terminal.waitForRender();
						await terminal.waitForRender();
					};
					const checkFrame = (label: string) => {
						const viewport = plain(terminal.getViewport());
						const lines = combined();
						const frameTokens = tokens(lines);
						expect({ label, footer: viewport.slice(-2) }).toEqual({ label, footer: ["editor", "footer"] });
						const lastContent = viewport.at(withProgress ? -4 : -3);
						expect(lastContent, label).toContain(label === "reply" ? "reply-107" : "└");
						if (withProgress) {
							expect({ label, progress: viewport.at(-3) }).toEqual({ label, progress: "progress-row" });
						}
						expect({
							label,
							shell: lines.filter(line => line.startsWith("shell-history-")),
						}).toEqual({ label, shell: shellRows });
						expect({
							label,
							progress: frameTokens.filter(token => token === "progress-row"),
						}).toEqual({ label, progress: withProgress ? ["progress-row"] : [] });
						expect({
							label,
							duplicates: frameTokens.filter((token, index) => frameTokens.indexOf(token) !== index),
						}).toEqual({ label, duplicates: [] });
					};

					try {
						tui.start();
						await terminal.waitForRender();
						await terminal.waitForRender();
						checkFrame("initial");
						const visibleOld = plain(terminal.getViewport()).filter(line => line.startsWith("old-"));
						expect(visibleOld).toEqual(oldRows.slice(-visibleOld.length));
						const committedOld = oldRows.slice(0, oldRows.length - visibleOld.length);
						expect(committedOld.length).toBeGreaterThan(0);

						tui.prepareViewportAnchorForTranscriptRebuild();
						transcript.replaceChildren([fixed(newRows)]);
						await paint();
						checkFrame("reconstructed");

						tool.updateResult(
							{
								content: [
									{
										type: "text",
										text: Array.from({ length: 120 }, (_, index) => `stream-long-${index}`).join("\n"),
									},
								],
							},
							true,
						);
						await paint();
						checkFrame("long");
						const longHeight = tool.render(80).length;

						tool.updateResult({ content: [{ type: "text", text: "stream-short" }] }, true);
						await paint();
						checkFrame("short");
						expect(longHeight).toBeGreaterThan(tool.render(80).length);

						tool.updateResult({ content: [{ type: "text", text: "bash-finished-ok" }] }, false);
						await paint();
						checkFrame("completed");
						expect(plain(terminal.getViewport()).join("\n")).toContain("bash-finished-ok");

						chat.addChild(fixed(reply));
						await paint();
						checkFrame("reply");
						const final = combined();
						expect(tokens(final)).toEqual([
							...shellRows,
							...committedOld,
							...newRows,
							"bash-finished-ok",
							...reply,
							...(withProgress ? ["progress-row"] : []),
						]);
						expect(final.filter(line => line.includes("bash-finished-ok"))).toHaveLength(1);
						expect(final.join("\n")).not.toContain("stream-");
					} finally {
						tool.dispose();
						tui.stop();
					}
				});
			}
		}
	}
});
