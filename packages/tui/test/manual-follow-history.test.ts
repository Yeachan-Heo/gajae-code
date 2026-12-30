import { describe, expect, it } from "bun:test";
import {
	Container,
	setKittyProtocolActive,
	Text,
	TUI,
	type ViewportAnchorRender,
	type ViewportAnchorSource,
} from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

class OutputCard extends Text {
	settled = false;

	isTranscriptSettled(): boolean {
		return this.settled;
	}
}

class BrokenRenderCard extends OutputCard {
	fail = true;

	override render(width: number): string[] {
		if (this.fail) throw new Error("broken render");
		return super.render(width);
	}

	override renderWithViewportAnchorSource(width: number, source: ViewportAnchorSource): ViewportAnchorRender {
		if (this.fail) throw new Error("broken render");
		return super.renderWithViewportAnchorSource(width, source);
	}

	moveToTranscriptTail(): void {}
}

class ThrowingSettlementCard extends BrokenRenderCard {
	override isTranscriptSettled(): boolean {
		if (this.fail) throw new Error("broken settlement probe");
		return super.isTranscriptSettled();
	}
}

class PreviewCard extends OutputCard {
	renderTranscriptStatus(_width: number, _rendered: readonly string[]): string[] {
		return ["running"];
	}
}

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);

describe("native history after following a manual viewport", () => {
	it.each([
		"follow",
		"page down",
		"unsent",
		"uncertain",
		"acknowledged",
	])("recovers from unavailable native history: %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const offsets: number[] = [];
		const received: string[] = [];
		const recovery = Promise.withResolvers<number>();
		const explicit = action === "follow" || action === "page down";
		const tui = new TUI(term, undefined, {
			scrollHistory: async (offset): Promise<number | "unsent" | undefined> => {
				offsets.push(offset);
				if (action === "unsent") return "unsent";
				if (offsets.length === 1) return action === "acknowledged" ? offset : undefined;
				if (offsets.length === 2) return explicit ? undefined : "unsent";
				if (action === "acknowledged" && offsets.length === 3) return "unsent";
				return recovery.promise;
			},
		});
		const body = new Container();
		const text = rows("row", 60);
		body.addChild(new Text(text.join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		tui.addInputListener(data => {
			if (data === "x") tui.followLiveViewport();
			return undefined;
		});
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await Bun.sleep(0);
			await term.flush();
			if (action !== "acknowledged") {
				expect(visible(term)).toEqual([...text.slice(41, 51), "status", "editor"]);
			}
			if (explicit) {
				expect(action === "follow" ? tui.followLiveViewport() : tui.scrollViewportPages(1)).toBe(true);
				expect(offsets).toEqual([9, 0, 0]);
			} else {
				term.sendInput("x");
				await Bun.sleep(0);
				term.sendInput("\r");
				if (action === "unsent") {
					expect(offsets).toEqual([9]);
					expect(received).toEqual(["x", "\r"]);
					return;
				}
				expect(received).toEqual([]);
				expect(offsets).toEqual(action === "acknowledged" ? [9, 0, 0, 0] : [9, 0, 0]);
			}
			recovery.resolve(0);
			await Bun.sleep(0);
			await term.flush();
			expect(received).toEqual(explicit ? [] : ["x", "\r"]);
			expect(tui.manualViewportActive).toBe(false);
			expect(visible(term)).toEqual([...text.slice(-10), "status", "editor"]);
		} finally {
			recovery.resolve(0);
			tui.stop();
		}
	});

	it.each([
		"typing",
		"reset",
		"stop",
		"overlay",
		"disconnect",
		"clamp",
		"lost return",
		"empty host",
		"empty host queued",
		"empty host follow",
		"stream",
		"stream queued",
		"unbacked preview",
	])("orders host scrolling and recovery on %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const pending = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (action === "lost return" && offsets.length === 2) return undefined;
				return offsets.length === 1 ? pending.promise : offset;
			},
		});
		const body = new Container();
		const text = rows("row", 60);
		body.addChild(new Text(text.join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			const writes = term.getWriteLog().length;
			expect(tui.scrollViewportPages(-1)).toBe(true);
			expect(tui.manualViewportActive).toBe(true);
			expect(term.getWriteLog()).toHaveLength(writes);
			if (action === "unbacked preview") {
				pending.resolve(9);
				await Bun.sleep(0);
				const card = new OutputCard(rows("preview", 12).join("\n"), 0, 0);
				body.addChild(card);
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await term.waitForRender();
				const archived = () =>
					term
						.getScrollBuffer()
						.slice(0, -term.rows)
						.map(line => line.trimEnd());
				expect(archived()).toEqual(text.slice(0, 50));
				tui.scrollViewportBy(-1);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 10]);
				card.settled = true;
				card.setText(rows("result", 12).join("\n"));
				tui.setViewportOutputSource({ identity: "chat", revision: 3n });
				await term.waitForRender();
				expect(archived()).toEqual([...text, "result-0", "result-1"]);
				tui.scrollViewportBy(1);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 10, 21]);
				return;
			}
			if (action === "clamp" || action === "lost return") {
				pending.resolve(4);
				await Bun.sleep(0);
				expect(tui.scrollViewportBy(3)).toBe(true);
				await Bun.sleep(0);
				expect(offsets).toEqual(action === "clamp" ? [9, 1] : [9, 1, 0]);
				expect(tui.followLiveViewport()).toBe(true);
				await Bun.sleep(0);
				expect(offsets.at(-1)).toBe(0);
				return;
			}
			if (action.startsWith("empty host")) {
				if (action === "empty host queued") tui.scrollViewportPages(-1);
				if (action === "empty host follow") tui.followLiveViewport();
				pending.resolve(0);
				await Bun.sleep(0);
				await term.flush();
				if (action === "empty host follow") {
					expect(tui.manualViewportActive).toBe(false);
				} else {
					const end = action === "empty host queued" ? 42 : 51;
					expect(visible(term)).toEqual([...text.slice(end - 10, end), "status", "editor"]);
					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					expect(visible(term)).toEqual([...text.slice(end - 19, end - 9), "status", "editor"]);
					expect(tui.followLiveViewport()).toBe(true);
					await term.flush();
				}
				expect(offsets).toEqual([9]);
				expect(visible(term)).toEqual([...text.slice(-10), "status", "editor"]);
				expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([...text, "status", "editor"]);
				return;
			}
			if (action === "disconnect") {
				pending.resolve(undefined);
				await Bun.sleep(0);
				await term.flush();
				expect(visible(term)).toEqual([...text.slice(41, 51), "status", "editor"]);
				expect(tui.followLiveViewport()).toBe(true);
				await term.flush();
				expect(visible(term)).toEqual([...text.slice(-10), "status", "editor"]);
				expect(offsets).toEqual([9, 0]);
				return;
			}
			if (!action.startsWith("stream")) tui.scrollViewportPages(-1);
			const more = rows("result", 25);
			body.addChild(new Text(more.join("\n"), 0, 0));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([...text, ...more, "status", "editor"]);
			if (action.startsWith("stream")) {
				if (action === "stream queued") tui.scrollViewportBy(3);
				pending.resolve(4);
				await Bun.sleep(0);
				if (action === "stream") tui.scrollViewportBy(3);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1]);
				tui.scrollViewportPages(1);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1, 0]);
				return;
			}
			if (action === "stop") tui.stop();
			else if (action === "reset") tui.resetViewportAnchorIntent();
			else if (action === "overlay") tui.showOverlay(new Text("choose", 0, 0));
			else expect(tui.followLiveViewport()).toBe(true);
			// The host still owns the viewport until its return to live is acknowledged.
			expect(tui.manualViewportActive).toBe(true);
			expect(offsets).toEqual([9]);
			pending.resolve(9);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);
			expect(tui.manualViewportActive).toBe(false);
		} finally {
			pending.resolve(undefined);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([
		"clamp",
		"later wheel",
		"follow",
		"offline",
	])("recovers a lost host clamp before applying queued motion: %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const retry = Promise.withResolvers<number | undefined>();
		const live = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const received: string[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return undefined;
				if (offsets.length === 2) return retry.promise;
				return offset === 0 ? live.promise : Math.min(4, offset);
			},
		});
		const body = new Container();
		const text = rows("row", 60);
		body.addChild(new Text(text.join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		try {
			tui.start();
			await term.waitForRender();
			tui.scrollViewportPages(-1);
			tui.scrollViewportBy(3);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 9]);
			if (action === "later wheel") tui.scrollViewportBy(-2);
			if (action === "follow") term.sendInput("x");
			retry.resolve(action === "offline" ? undefined : 4);
			await Bun.sleep(0);
			if (action === "offline") {
				expect(offsets).toEqual([9, 9, 0]);
				tui.scrollViewportBy(1);
				live.resolve(0);
				await Bun.sleep(0);
				await term.flush();
				expect(offsets).toEqual([9, 9, 0]);
				expect(visible(term)).toEqual([...text.slice(45, 55), "status", "editor"]);
				return;
			}
			if (action !== "follow") {
				const target = action === "later wheel" ? 3 : 1;
				expect(offsets).toEqual([9, 9, target]);
				tui.scrollViewportBy(1);
				await Bun.sleep(0);
				expect(offsets.at(-1)).toBe(target - 1);
				term.sendInput("x");
			} else {
				expect(offsets).toEqual([9, 9, 0]);
			}
			expect(received).toEqual([]);
			live.resolve(0);
			await Bun.sleep(0);
			expect(received).toEqual(["x"]);
			expect(tui.manualViewportActive).toBe(false);
		} finally {
			retry.resolve(undefined);
			live.resolve(0);
			tui.stop();
		}
	});

	it.each([
		"resume",
		"stop",
		"suspend",
		"repeat follow",
		"page during return",
		"disconnect",
		"disconnect then follow",
		"disconnect before typing",
		"replace",
		"interrupt",
		"click",
		"queued click",
	])("rebases wheel input on the host clamp and gates focused input on %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number>();
		const live = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const recovery = Promise.withResolvers<number>();
		const disconnected = action.startsWith("disconnect");
		const listened: string[] = [];
		const received: string[] = [];
		let clicks = 0;
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return page.promise;
				if (disconnected && offsets.length === 3) return undefined;
				if (disconnected && offsets.length > 4) return recovery.promise;
				return offset === 0 ? live.promise : offset;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
			handleMouse() {
				clicks++;
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		tui.addInputListener(data => {
			if (data === "\x1b[5~") return { consume: tui.scrollViewportPages(-1) };
			if (data === "\r") listened.push(data);
			return undefined;
		});
		try {
			tui.start();
			await term.waitForRender();
			term.sendInput("\x1b[5~");
			if (action === "page during return") {
				page.resolve(9);
				await Bun.sleep(0);
				tui.followLiveViewport();
				expect(tui.scrollViewportPages(-1)).toBe(true);
				tui.stop();
				live.resolve(0);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 0]);
				return;
			}
			term.sendInput("\x1b[<65;1;1M"); // Wheel down three rows before PageUp settles.
			expect(offsets).toEqual([9]);
			page.resolve(4);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 1]);

			if (action.endsWith("click")) {
				if (action === "click") tui.followLiveViewport();
				else term.sendInput("x");
				expect(offsets).toEqual([9, 1, 0]);
				term.sendInput("\x1b[<0;2;2M");
				term.sendInput("\x1b[<0;2;2m");
				expect(clicks).toBe(0);
				live.resolve(0);
				await Bun.sleep(0);
				expect(clicks).toBe(0);
				expect(received).toEqual(action === "click" ? [] : ["x"]);
				term.sendInput("\x1b[<0;2;2M");
				expect(clicks).toBe(1);
				return;
			}
			const input = ["x", "\x1b[200~pasted text\x1b[201~", "\r"];
			if (action === "disconnect before typing") {
				expect(tui.followLiveViewport()).toBe(true);
			} else {
				for (const data of input) term.sendInput(data);
			}
			await Bun.sleep(0);
			expect(offsets).toEqual(disconnected ? [9, 1, 0, 0] : [9, 1, 0]);
			expect(received).toEqual([]);
			if (action === "interrupt") {
				// Cancel before the host returns. A pending Enter must not be
				// replayed when the slow reply eventually arrives.
				term.sendInput("\x03");
				expect(received).toEqual(["\x03"]);
				term.sendInput("y");
				expect(received).toEqual(["\x03"]);
				live.resolve(0);
				await Bun.sleep(0);
				expect(received).toEqual(["\x03", "y"]);
				return;
			}
			if (action === "stop" || action === "suspend" || action === "repeat follow") {
				if (action === "stop") tui.stop();
				else if (action === "suspend") tui.suspend();
				else expect(tui.followLiveViewport()).toBe(true);
				if (!tui.isRunning) tui.start();
				term.sendInput("y");
				expect(received).toEqual([]);
				live.resolve(0);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1, 0]);
				expect(received).toEqual(action === "repeat follow" ? [...input, "y"] : ["y"]);
				expect(tui.manualViewportActive).toBe(false);
				return;
			}
			if (action === "replace") tui.setViewportOutputSource({ identity: "other", revision: 0n });
			if (disconnected) {
				live.reject(new Error("offline"));
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1, 0, 0]);
				expect(received).toEqual([]);
				expect(listened).toEqual([]);
				expect(tui.manualViewportActive).toBe(true);
				if (action === "disconnect then follow") {
					expect(tui.followLiveViewport()).toBe(true);
					expect(offsets).toEqual([9, 1, 0, 0, 0]);
				}
				if (action === "disconnect before typing") {
					for (const data of input) term.sendInput(data);
				}
				term.sendInput("y");
				term.sendInput("\r");
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1, 0, 0, 0]);
				expect(received).toEqual([]);
				expect(listened).toEqual([]);
				recovery.resolve(0);
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 1, 0, 0, 0]);
				expect(received).toEqual([...input, "y", "\r"]);
				expect(listened).toEqual(["\r", "\r"]);
				expect(tui.manualViewportActive).toBe(false);
				return;
			}
			live.resolve(0);
			await Bun.sleep(0);
			expect(received).toEqual(action === "replace" ? [] : input);
		} finally {
			recovery.resolve(0);
			page.resolve(4);
			live.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([
		"page",
		"unconfirmed reset",
		"follow during erase",
		"erase failure",
	] as const)("gates native paging on painted raster cleanup: %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number>();
		const live = Promise.withResolvers<number>();
		const offsets: number[] = [];
		let cause: string | undefined;
		let causeAtPage: string | undefined;
		let writesAtPage = "";
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offset === 0) return live.promise;
				causeAtPage = cause;
				writesAtPage = term.getWriteLog().join("");
				return page.promise;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		const bytes = (value: string) => new TextEncoder().encode(value);
		const request = (ownerId: string, column: number): Parameters<TUI["acquireRasterLease"]>[0] => ({
			ownerId,
			rect: { column, row: 0, width: 2, height: 1 },
			erase: { type: "raster-erase", bytes: bytes("PET_ERASE") },
		});
		const blocked = { status: "rejected", reason: "manual-viewport" } as const;
		try {
			tui.start();
			await term.waitForRender();
			const lease = await tui.acquireRasterLease({
				...request("pet", 0),
				onInvalidated: notice => {
					cause = notice.cause;
				},
			});
			if (lease.status !== "acquired") throw new Error("lease not acquired");
			const paint = () =>
				tui.submitTerminalOutput({
					token: lease.token,
					operation: { type: "raster-multipart-batch", records: [bytes("PET_PAINT")] },
				});
			expect((await paint()).status).toBe("written");
			term.clearWriteLog();

			if (action === "erase failure") {
				const write = term.write.bind(term);
				term.write = data => {
					if (data.includes("PET_ERASE")) throw new Error("injected erase failure");
					write(data);
				};
				expect(tui.scrollViewportPages(-1)).toBe(true);
				await Bun.sleep(0);
				expect(offsets).toEqual([]);
				expect(tui.manualViewportActive).toBe(false);
				expect(tui.terminalAvailable).toBe(false);
				term.write = write;
				tui.start();
				await term.waitForRender();
				expect(tui.terminalAvailable).toBe(true);
				expect(offsets).toEqual([]);
			}
			// Admission runs on the raster queue, after PageUp takes ownership of the viewport.
			const queued = tui.acquireRasterLease(request("queued", 5));
			expect(tui.scrollViewportPages(-1)).toBe(true);
			if (action === "follow during erase") expect(tui.followLiveViewport()).toBe(true);
			expect(await queued).toEqual(blocked);
			await Bun.sleep(0);
			if (action === "follow during erase") {
				expect(offsets).toEqual([]);
				expect(cause).toBe("manual-viewport");
				expect(tui.manualViewportActive).toBe(false);
				return;
			}
			expect(offsets).toEqual([9]);
			expect(writesAtPage).toContain("PET_ERASE");
			expect(causeAtPage).toBe("manual-viewport");
			expect((await paint()).status).toBe("stale-token");
			expect(term.getWriteLog().join("")).not.toContain("PET_PAINT");
			page.resolve(9);
			await Bun.sleep(0);
			expect(await tui.acquireRasterLease(request("reading", 5))).toEqual(blocked);

			expect(tui.followLiveViewport()).toBe(true);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);
			expect(await tui.acquireRasterLease(request("returning", 5))).toEqual(blocked);
			if (action === "unconfirmed reset") {
				live.reject(new Error("offline"));
				await Bun.sleep(0);
				expect(offsets).toEqual([9, 0, 0]);
				expect(await tui.acquireRasterLease(request("pet", 0))).toEqual(blocked);
				return;
			}
			live.resolve(0);
			await Bun.sleep(0);
			expect((await tui.acquireRasterLease(request("pet", 0))).status).toBe("acquired");
		} finally {
			page.resolve(9);
			live.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([false, true])("keeps initial move errors out of scrollback (full suffix: %s)", async full => {
		const term = new VirtualTerminal(48, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		const card = Object.assign(new OutputCard("in progress", 0, 0), {
			moveToTranscriptTail() {
				throw new Error("broken move");
			},
		});
		const prefix = rows("message", 18);
		body.addChild(card);
		body.addChild(new Text(prefix.join("\n"), 0, 0));
		const footer = new Text(rows("footer", full ? 6 : 2).join("\n"), 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(term.getScrollBuffer().slice(0, -term.rows).join("")).not.toContain("render error");
			if (!full) expect(visible(term).join("")).toContain("render error");
			footer.setText("footer");
			card.settled = true;
			card.setText("done");
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(Boolean),
			).toEqual([...prefix, "done", "footer"]);
		} finally {
			tui.stop();
		}
	});

	it("maps a pending tool's settled prefix while reading history across a width change", async () => {
		const term = new VirtualTerminal(36, 12, { isProcessTerminal: true });
		const tui = new TUI(term, undefined, { widthSettleMs: 10 });
		const transcript = new Container();
		const original = rows("original", 80).map((line, i) => (i < 30 ? line.padEnd(40, "x") : line));
		const card = new OutputCard("", 0, 0);
		transcript.addChild(new Text(original.join("\n"), 0, 0));
		transcript.addChild(card);
		const pinned = new Text("status\neditor", 0, 0);
		tui.addChild(transcript);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(transcript);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			term.resize(48, 12);
			await term.waitForRender();
			const result = rows("result", 120);
			card.settled = true;
			card.setText(result.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe([...original, ...result, "status", "editor"].join(""));
		} finally {
			tui.stop();
		}
	});

	it.each([
		{ label: "incremental output", sizes: [1, 6, 11, 17, 24, 32], card: false },
		{ label: "a long batch", sizes: [120], card: false },
		{ label: "a deferred width repair", sizes: [120], card: false, resize: true },
		{ label: "a pending card replaced by its completed result", sizes: [3, 42, 25], card: true },
	])("keeps every settled row exactly once across $label and a later reply", async ({ sizes, card, resize }) => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const shell = rows("shell", 4);
		term.write(`${shell.join("\r\n")}\r\n`);
		await term.flush();

		const tui = new TUI(term, undefined, { widthSettleMs: 10 });
		const transcript = new Container();
		const original = rows("original", 80);
		const footer = ["status", "editor"];
		const pinned = new Text(footer.join("\n"), 0, 0);
		const append = (id: string, component: Text) => {
			transcript.addChild(component);
			transcript.setViewportAnchorSource(component, { id });
		};
		append("original", new Text(original.join("\n"), 0, 0));
		tui.addChild(transcript);
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		if (resize) tui.setViewportAnchorComponent(transcript);
		tui.setViewportOutputSource({ identity: "assistant", revision: 0n });

		const expectLive = (body: string[]) => {
			expect(visible(term)).toEqual([...body.slice(-10), ...footer]);
			// xterm includes the screen in the buffer. Only the shell may have trailing blank lines.
			const buffer = term.getScrollBuffer().map(line => line.trimEnd());
			const start = buffer.indexOf(original[0]);
			expect(buffer.slice(0, start).filter(Boolean)).toEqual(shell);
			expect(buffer.slice(start)).toEqual([...body, ...footer]);
		};
		try {
			tui.start();
			await term.waitForRender();
			expectLive(original);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			const page = original.slice(61, 71);
			expect(visible(term)).toEqual([...page, ...footer]);

			if (resize) {
				term.resize(36, 12);
				await term.waitForRender();
				term.resize(48, 12);
				await term.waitForRender();
				await Bun.sleep(35);
			}
			const output = new OutputCard("", 0, 0);
			append("assistant", output);
			let result: string[] = [];
			for (const [index, size] of sizes.entries()) {
				output.settled = !card || index === sizes.length - 1;
				result = rows(output.settled ? "result" : "pending", size);
				output.setText(result.join("\n"));
				tui.setViewportOutputSource({ identity: "assistant", revision: BigInt(index + 1) });
				tui.requestRender();
				await term.waitForRender();
				expect(visible(term)).toEqual([...page.slice(0, 9), "New output — type to follow", ...footer]);
			}

			const writes = term.getWriteLog().length;
			expect(tui.followLiveViewport()).toBe(true);
			// Inspect the synchronous transaction, not the deferred resize repair on the next tick.
			const follow = term.getWriteLog().slice(writes).join("");
			expect(follow.split("\x1b[?2026l")).toHaveLength(2);
			expect(follow.indexOf("\x1b[?2026h")).toBe(0);
			expect(follow.lastIndexOf("\x1bD")).toBeLessThan(follow.lastIndexOf("editor"));
			expect(follow.endsWith("\x1b[?2026l")).toBe(true);
			await term.flush();
			expectLive([...original, ...result]);

			const reply = rows("reply", 16);
			append("reply", new Text(reply.join("\n"), 0, 0));
			tui.requestRender();
			await term.waitForRender();
			expectLive([...original, ...result, ...reply]);
			expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
		} finally {
			tui.stop();
		}
	});
});

describe("host paging across a transcript rewind", () => {
	it("keeps relative wheel movement and admitted output across a rewind that shrinks the prefix", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const pending = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? pending.promise : offset;
			},
		});
		const body = new Container();
		const original = rows("row", 60);
		const retained = original.slice(0, 30);
		const bodyText = new Text(original.join("\n"), 0, 0);
		body.addChild(bodyText);
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			const beforeRewind = term.getScrollBuffer().map(line => line.trimEnd());
			expect(beforeRewind).toHaveLength(62);
			expect(beforeRewind.slice(0, -term.rows)).toEqual(original.slice(0, 50));
			expect(tui.scrollViewportPages(-1)).toBe(true);
			pending.resolve(9);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);

			tui.prepareViewportAnchorForTranscriptRebuild();
			bodyText.setText(retained.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();
			const afterRewind = term.getScrollBuffer().map(line => line.trimEnd());
			expect(afterRewind).toHaveLength(beforeRewind.length);
			expect(afterRewind.slice(0, -term.rows)).toEqual(beforeRewind.slice(0, -term.rows));
			expect(visible(term)).toEqual([...retained.slice(-10), "status", "editor"]);

			// Reflow is not evidence that the host scrolled these rows away.
			for (const width of [49, 48]) {
				term.resize(width, 12);
				await term.waitForRender();
				expect(visible(term)).toEqual([...retained.slice(-10), "status", "editor"]);
			}

			tui.scrollViewportBy(1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 8]);
			tui.scrollViewportBy(-1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 8, 9]);

			const continuation = rows("next", 15);
			body.addChild(new Text(continuation.join("\n"), 0, 0));
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			tui.requestRender();
			await term.waitForRender();
			const archivedAfter = term
				.getScrollBuffer()
				.map(line => line.trimEnd())
				.slice(0, -term.rows);
			expect(archivedAfter.slice(0, beforeRewind.length - term.rows)).toEqual(beforeRewind.slice(0, -term.rows));
			expect(archivedAfter.slice(beforeRewind.length - term.rows)).toEqual(continuation.slice(0, 5));
			expect(visible(term)).toEqual([...continuation.slice(5), "status", "editor"]);
			tui.scrollViewportBy(-1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 8, 9, 15]);
		} finally {
			pending.resolve(9);
			if (tui.isRunning) tui.stop();
		}
	});

	it("preserves a host offset above a smaller retained prefix", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const pending = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? pending.promise : offset;
			},
		});
		const body = new Container();
		const original = rows("row", 60);
		const retained = original.slice(0, 5);
		const bodyText = new Text(original.join("\n"), 0, 0);
		body.addChild(bodyText);
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			pending.resolve(9);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);

			tui.prepareViewportAnchorForTranscriptRebuild();
			bodyText.setText(retained.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();

			tui.scrollViewportBy(1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 8]);
			tui.scrollViewportBy(-1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 8, 9]);
		} finally {
			pending.resolve(9);
			if (tui.isRunning) tui.stop();
		}
	});

	it("rebases on a clamped host reply after a rewind", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const pending = Promise.withResolvers<number>();
		const offsets: number[] = [];
		let maxOffset = 50;
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return pending.promise;
				return Math.min(offset, maxOffset);
			},
		});
		const body = new Container();
		const original = rows("row", 60);
		const retained = original.slice(0, 30);
		const bodyText = new Text(original.join("\n"), 0, 0);
		body.addChild(bodyText);
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			pending.resolve(9);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);

			tui.prepareViewportAnchorForTranscriptRebuild();
			bodyText.setText(retained.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();
			maxOffset = 8;

			tui.scrollViewportBy(-1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 10]);
			tui.scrollViewportBy(1);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 10, 7]);
			expect(tui.manualViewportActive).toBe(true);
		} finally {
			pending.resolve(9);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each(["follow", "replace-source", "reset-anchor"])("returns to live on %s after a rewind", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const pending = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? pending.promise : offset;
			},
		});
		const body = new Container();
		const original = rows("row", 60);
		const retained = original.slice(0, 30);
		const bodyText = new Text(original.join("\n"), 0, 0);
		body.addChild(bodyText);
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			pending.resolve(9);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);

			tui.prepareViewportAnchorForTranscriptRebuild();
			bodyText.setText(retained.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();

			if (action === "follow") expect(tui.followLiveViewport()).toBe(true);
			else if (action === "replace-source") tui.setViewportOutputSource({ identity: "other", revision: 0n });
			else tui.resetViewportAnchorIntent();
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);
			expect(tui.manualViewportActive).toBe(false);
		} finally {
			pending.resolve(9);
			if (tui.isRunning) tui.stop();
		}
	});
});

describe("host paging and initial paint regressions", () => {
	it.each([
		"follow",
		"stop",
		"suspend",
	] as const)("does not send another return to live while one is in flight: %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const live = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? offset : live.promise;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);

			expect(tui.followLiveViewport()).toBe(true);
			expect(offsets).toEqual([9, 0]);
			if (action === "follow") expect(tui.followLiveViewport()).toBe(true);
			else if (action === "stop") tui.stop();
			else tui.suspend();
			expect(offsets).toEqual([9, 0]);

			live.resolve(0);
			await Bun.sleep(0);
			await term.flush();
			expect(offsets).toEqual([9, 0]);
			expect(tui.manualViewportActive).toBe(false);
		} finally {
			live.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each(["stop", "suspend"] as const)("retries a failed recovery reset after %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const reset = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		let host = 0;
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) {
					host = offset;
					return undefined;
				}
				if (offsets.length === 2) return reset.promise;
				host = offset;
				return offset;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);

			if (action === "stop") tui.stop();
			else tui.suspend();
			expect(offsets).toEqual([9, 0]);
			reset.resolve(undefined);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0, 0]);
			expect(host).toBe(0);
		} finally {
			reset.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([
		"stop",
		"suspend",
	] as const)("does not resend a lost page's return to live while it is in flight: %s", async action => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const reset = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? undefined : reset.promise;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);

			if (action === "stop") tui.stop();
			else tui.suspend();
			expect(offsets).toEqual([9, 0]);
			reset.resolve(0);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);
		} finally {
			reset.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it("preserves queued wheel navigation while a lost page's recovery reset is in flight", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number | undefined>();
		const reset = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return page.promise;
				if (offsets.length === 2) return reset.promise;
				return offset;
			},
		});
		const body = new Container();
		const text = rows("row", 60);
		body.addChild(new Text(text.join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			expect(offsets).toEqual([9]);
			page.resolve(undefined);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);

			term.sendInput("\x1b[<65;1;1M"); // Wheel down three rows during recovery.
			expect(offsets).toEqual([9, 0]);
			reset.resolve(0);
			await Bun.sleep(0);
			await term.flush();
			expect(offsets).toEqual([9, 0]);
			expect(visible(term)).toEqual([...text.slice(44, 54), "status", "editor"]);
		} finally {
			page.resolve(0);
			reset.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it("notifies queued-input listeners for host-paged typing while Ctrl+C still dispatches immediately", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		const queued: string[] = [];
		const received: string[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return page.promise;
				return offset;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		const unsubscribe = tui.addQueuedInputListener(data => queued.push(data));
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			expect(offsets).toEqual([9]);

			term.sendInput("x");
			expect(queued).toEqual(["x"]);
			expect(received).toEqual([]);
			expect(offsets).toEqual([9]);

			term.sendInput("\x03");
			expect(queued).toEqual(["x"]);
			expect(received).toEqual(["\x03"]);

			page.resolve(0);
			await Bun.sleep(0);
			expect(offsets).toEqual([9]);
			expect(received).toEqual(["\x03"]);
		} finally {
			unsubscribe();
			page.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([
		"acknowledged",
		"failed",
	] as const)("retains a queued live request when a recovery reset is %s", async outcome => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const reset = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		const received: string[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				if (offsets.length === 1) return undefined;
				if (offsets.length === 2) return reset.promise;
				return 0;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 0]);

			term.sendInput("x"); // Queue input while the recovery reset is pending.
			expect(offsets).toEqual([9, 0]);
			reset.resolve(outcome === "acknowledged" ? 0 : undefined);
			await Bun.sleep(0);
			expect(offsets).toEqual(outcome === "acknowledged" ? [9, 0] : [9, 0, 0]);
			expect(received).toEqual(["x"]);
		} finally {
			reset.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it("falls back locally instead of sending a queued wheel target after a lost host reply", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number | undefined>();
		const offsets: number[] = [];
		let host = 0;
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				host = Math.min(offset, 4);
				if (offsets.length === 1) return page.promise;
				if (offsets.length === 2) return undefined;
				return host;
			},
		});
		const body = new Container();
		const text = rows("row", 60);
		body.addChild(new Text(text.join("\n"), 0, 0));
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.addInputListener(data => {
			if (data === "\x1b[5~") return { consume: tui.scrollViewportPages(-1) };
			return undefined;
		});
		try {
			tui.start();
			await term.waitForRender();
			term.sendInput("\x1b[5~");
			term.sendInput("\x1b[<65;1;1M"); // Wheel down three rows before PageUp settles.
			expect(offsets).toEqual([9]);

			page.resolve(undefined);
			await Bun.sleep(0);
			await term.flush();
			expect(offsets).toEqual([9, 9, 0]);
			expect(host).toBe(0);
			// The queued wheel delta lands on its local row instead of a clamped host row.
			expect(visible(term)).toEqual([...text.slice(44, 54), "status", "editor"]);
			await Bun.sleep(0);
			expect(offsets).toEqual([9, 9, 0]);
		} finally {
			page.resolve(0);
			if (tui.isRunning) tui.stop();
		}
	});

	it.each([
		{ full: false, clearOnShrink: false, source: false },
		{ full: true, clearOnShrink: false, source: false },
		{ full: false, clearOnShrink: true, source: false },
		{ full: true, clearOnShrink: true, source: false },
		{ full: true, clearOnShrink: false, source: true },
	])("keeps initial render errors out of scrollback: %o", async ({ full, clearOnShrink, source }) => {
		const term = new VirtualTerminal(48, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		if (clearOnShrink) tui.setClearOnShrink(true);
		const body = new Container();
		const card = new BrokenRenderCard("in progress", 0, 0);
		const prefix = rows("message", 18);
		body.addChild(card);
		body.addChild(new Text(prefix.join("\n"), 0, 0));
		if (source) body.setViewportAnchorSource(card, { id: "card" });
		const footer = new Text(rows("footer", full ? 6 : 2).join("\n"), 0, 0);
		tui.addChild(body);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(term.getScrollBuffer().slice(0, -term.rows).join("")).not.toContain("render error");
			if (!full) expect(visible(term).join("")).toContain("render error");

			footer.setText("footer");
			card.fail = false;
			card.settled = true;
			card.setText("done");
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.filter(Boolean),
			).toEqual([...prefix, "done", "footer"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps a throwing settlement hook inside the render-error fallback", async () => {
		const term = new VirtualTerminal(48, 8, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		body.addChild(new Text("body", 0, 0));
		const pinned = new ThrowingSettlementCard("pinned", 0, 0);
		tui.addChild(body);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(visible(term).join("")).toContain("render error");
		} finally {
			tui.stop();
		}
	});

	it("keeps a nonzero-baseline transient render error from admitting rows through the retained anchor preview", async () => {
		const term = new VirtualTerminal(48, 8, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		const initial = rows("message", 12);
		const next = rows("message", 14);
		const prefix = new Text(initial.join("\n"), 0, 0);
		const card = new PreviewCard("pending", 0, 0);
		body.addChild(prefix);
		body.addChild(card);
		const status = new BrokenRenderCard("note", 0, 0);
		status.fail = false;
		status.settled = true;
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(status);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		const archived = () =>
			term
				.getScrollBuffer()
				.slice(0, -term.rows)
				.map(line => line.trimEnd());
		try {
			tui.start();
			await term.waitForRender();
			expect(archived()).toEqual(initial.slice(0, 8));

			prefix.setText(next.join("\n"));
			status.fail = true;
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();
			expect(archived()).toEqual(initial.slice(0, 8));
			expect(visible(term).join("")).toContain("render error");

			status.fail = false;
			status.setText("note");
			tui.setViewportOutputSource({ identity: "chat", revision: 3n });
			tui.requestRender();
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
				...next,
				"pending",
				"note",
				"status",
				"editor",
			]);
		} finally {
			tui.stop();
		}
	});

	it("retains the anchor preview start across a resize when a status sibling clears the combined preview", async () => {
		const term = new VirtualTerminal(48, 8, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		const initial = rows("message", 2);
		body.addChild(new Text(initial.join("\n"), 0, 0));
		const card = new PreviewCard("pending", 0, 0);
		body.addChild(card);
		const statusRows = rows("note", 5);
		const status = new Text(statusRows.join("\n"), 0, 0);
		const footer = new Text("status\neditor", 0, 0);
		tui.addChild(body);
		tui.addChild(status);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			term.resize(48, 6);
			await term.waitForRender();

			card.settled = true;
			card.setText("done");
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			tui.requestRender();
			await term.waitForRender();
			// A height shrink physically archives the preview row and first status
			// row ("pending", "note-0"). Settling the preview must still emit the
			// updated card row and its first sibling instead of losing them.
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
				...initial,
				"pending",
				"note-0",
				"done",
				"note-0",
				...statusRows.slice(1),
				"status",
				"editor",
			]);
		} finally {
			tui.stop();
		}
	});

	for (const [bottom, growSibling, priorRows] of [
		[false, false, 0],
		[true, false, 0],
		[true, true, 0],
		[true, true, 3],
	] as const)
		it(`keeps transient errors visible without overcommitting on resize (bottom=${bottom}, sibling=${growSibling}, prior=${priorRows})`, async () => {
			class Host extends VirtualTerminal {
				readonly resizeAnchor = bottom ? ("bottom" as const) : undefined;
			}
			const term = new Host(48, 8, { isProcessTerminal: true });
			const tui = new TUI(term);
			const body = new Container();
			const initial = rows("message", 12);
			const next = growSibling ? initial : rows("message", 14);
			const prefix = new Text(initial.join("\n"), 0, 0);
			const card = new PreviewCard("pending", 0, 0);
			body.addChild(prefix);
			body.addChild(card);
			const status = new BrokenRenderCard("note", 0, 0);
			status.fail = false;
			status.settled = true;
			const footer = new Text("status\neditor", 0, 0);
			tui.addChild(body);
			tui.addChild(status);
			const sibling = new Container();
			if (priorRows) sibling.addChild(new Text("a\nb\nc", 0, 0));
			tui.addChild(sibling);
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportAnchorComponent(body);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const archived = () =>
				term
					.getScrollBuffer()
					.slice(0, -term.rows)
					.map(line => line.trimEnd());
			try {
				tui.start();
				await term.waitForRender();
				expect(archived()).toEqual(initial.slice(0, 8 + priorRows));

				prefix.setText(next.join("\n"));
				if (growSibling) {
					sibling.clear();
					sibling.addChild(new Text(priorRows ? "\na\nb\nc\nd" : "extra-1\nextra-2", 0, 0));
				}
				status.fail = true;
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				tui.requestRender();
				await term.waitForRender();
				expect(archived()).toEqual(initial.slice(0, 8 + priorRows));
				expect(visible(term).join("")).toContain("render error");

				if (bottom) {
					term.write("\x1b[8;1H");
					await term.flush();
				}
				term.resize(48, 6);
				await term.waitForRender();

				if (growSibling) tui.removeChild(sibling);
				status.fail = false;
				status.setText("note");
				card.settled = true;
				card.setText("done");
				tui.setViewportOutputSource({ identity: "chat", revision: 3n });
				tui.requestRender();
				await term.waitForRender();
				// The failed frame must not displace its first visible row ahead of the missing prefix.
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(Boolean),
				).toEqual([...next, "done", "note", "status", "editor"]);
			} finally {
				tui.stop();
			}
		});
});

describe("Ctrl+C input routing while host history is paged", () => {
	it("delivers Kitty press/repeat to listeners and filters release while host paging is in flight", async () => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const page = Promise.withResolvers<number>();
		const offsets: number[] = [];
		const seen: string[] = [];
		const received: string[] = [];
		const tui = new TUI(term, undefined, {
			scrollHistory: async offset => {
				offsets.push(offset);
				return offsets.length === 1 ? page.promise : offset;
			},
		});
		const body = new Container();
		body.addChild(new Text(rows("row", 60).join("\n"), 0, 0));
		const footer = Object.assign(new Text("status\neditor", 0, 0), {
			handleInput(data: string) {
				received.push(data);
			},
		});
		tui.addChild(body);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(body);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		tui.setFocus(footer);
		const press = "\x1b[99;5u";
		const repeat = "\x1b[99;5:2u";
		const release = "\x1b[99;5:3u";
		tui.addInputListener(data => {
			seen.push(data);
			if (data === press || data === repeat) return { consume: true };
			return undefined;
		});
		setKittyProtocolActive(true);
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			expect(tui.manualViewportActive).toBe(true);
			term.sendInput(press);
			term.sendInput(repeat);
			term.sendInput(release);
			expect(seen).toEqual([press, repeat, release]);
			expect(received).toEqual([]);
			page.resolve(9);
			await Bun.sleep(0);
			await term.flush();
		} finally {
			setKittyProtocolActive(false);
			page.resolve(9);
			tui.stop();
		}
	});
});
