import { mkdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import type { DesktopMethod, DesktopRequest, DesktopSession } from "@gajae-code/desktop-host/protocol";
import { browserPath } from "./component-fixture";
import { startViteBrowser, VITE_BROWSER_SETUP_TIMEOUT_MS, type ViteBrowser } from "./vite-browser";
import { installNavigationFixture } from "./fixtures/navigation";

const suite = browserPath ? describe : describe.skip;

const port = 16000 + Math.floor(Math.random() * 20000);
const origin = `http://127.0.0.1:${port}`;
let vite: ViteBrowser | undefined;
let browser: Browser;

beforeAll(async () => {
	if (!browserPath) return;
	// Beyond loading the app entry, warm the first long transcript render: the browser's first one
	// is far slower than later ones.
	vite = await startViteBrowser(port, {
		warmUp: async warming => {
			const context = await warming.createBrowserContext();
			try {
				const page = await context.newPage();
				await page.setViewport({ width: 1400, height: 900 });
				await page.evaluateOnNewDocument(installNavigationFixture, false);
				await page.goto(origin, { waitUntil: "networkidle0", timeout: 60000 });
				await page.waitForSelector(".session-row", { timeout: 30000 });
				await seedTranscripts(page);
				await openTranscript(page, "old");
				await openTranscript(page, "new");
			} finally {
				await context.close();
			}
		},
	});
	browser = vite.browser;
}, VITE_BROWSER_SETUP_TIMEOUT_MS);
afterAll(async () => {
	await vite?.close();
});

async function fixture(holdBootstrap = false): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.createBrowserContext();
	try {
		const page = await context.newPage();
		await page.setViewport({ width: 1400, height: 900 });
		await page.evaluateOnNewDocument(installNavigationFixture, holdBootstrap);
		await page.goto(origin);
		await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "bootstrap"));
		if (!holdBootstrap) await page.waitForSelector(".session-row");
		return { context, page };
	} catch (error) { await context.close(); throw error; }
}

async function holdRequest(page: Page, method: DesktopMethod): Promise<void> {
	await page.evaluate(method => {
		const transport = (window as unknown as {
			__TAURI_INTERNALS__: { invoke(command: string, args?: { request?: DesktopRequest }): Promise<unknown> };
		}).__TAURI_INTERNALS__;
		const invoke = transport.invoke.bind(transport);
		transport.invoke = (command, args) => {
			if (command === "engine_request" && args?.request?.method === method) {
				window.navigationFixture.requests().push(args.request);
				return Promise.resolve();
			}
			return invoke(command, args);
		};
	}, method);
}

async function heldRequest(page: Page, method: DesktopMethod, count = 1): Promise<DesktopRequest> {
	await page.waitForFunction((method, count) => window.navigationFixture.requests().filter(request => request.method === method).length === count, {}, method, count);
	const request = await page.evaluate(method => window.navigationFixture.requests().filter(request => request.method === method).at(-1), method);
	if (!request) throw new Error(`Missing held ${method}`);
	return request;
}

async function conversationAction(page: Page, label: string): Promise<void> {
	await page.click('button[aria-label="Conversation actions menu"]');
	await page.waitForSelector('dialog[open] [aria-label="Conversation actions"]');
	await page.evaluate(label => {
		const button = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Conversation actions"] button')]
			.find(button => button.textContent?.trim() === label);
		if (!button) throw new Error(`Missing conversation action ${label}`);
		button.click();
	}, label);
}

async function threeProjects(page: Page): Promise<void> {
	await page.evaluate(() => {
		const snapshot = window.navigationFixture.snapshot();
		window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, projects: [...snapshot.projects, { id: "r", name: "Third workspace", path: "/work/third" }] } });
	});
	await page.waitForSelector('[data-project-id="r"]');
}

async function point(page: Page, selector: string, edge?: "before" | "after"): Promise<{ x: number; y: number }> {
	return page.$eval(selector, (node, edge) => {
		const box = node.getBoundingClientRect();
		return { x: box.left + box.width / 2, y: edge === "before" ? box.top + 8 : edge === "after" ? box.bottom - 8 : box.top + box.height / 2 };
	}, edge);
}

async function startProjectPointer(page: Page, from: string, to: string, edge: "before" | "after", scope = ".desktop-sidebar", handle = "h2"): Promise<void> {
	const start = await point(page, `${scope} [data-project-id="${from}"] ${handle}`);
	const target = await point(page, `${scope} [data-project-id="${to}"]`, edge);
	await page.mouse.move(start.x, start.y);
	await page.mouse.down();
	await page.mouse.move(target.x, target.y, { steps: 12 });
}

async function projectOrder(page: Page): Promise<string[]> {
	return page.$$eval('.desktop-sidebar .project-group', nodes => nodes.map(node => (node as HTMLElement).dataset.projectId!));
}

async function reorderRequests(page: Page): Promise<unknown[]> {
	return page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "project.reorder").map(request => request.params));
}

interface TranscriptReading {
	id: string;
	offset: number;
	top: number;
	count: number;
	bottom: number;
}

async function openTranscript(page: Page, id: string): Promise<void> {
	await page.evaluate(id => {
		const title = window.navigationFixture.snapshot().sessions.find(item => item.id === id)?.title;
		const button = [...document.querySelectorAll<HTMLButtonElement>(".session-select")]
			.find(item => item.querySelector(".session-title")?.textContent === title);
		if (!button) throw new Error(`Missing transcript ${id}`);
		button.click();
	}, id);
	await page.waitForFunction(id => {
		const title = window.navigationFixture.snapshot().sessions.find(item => item.id === id)?.title;
		return document.querySelector('.session-select[aria-current="page"] .session-title')?.textContent === title
			&& document.querySelector<HTMLElement>("[data-transcript-message]")?.dataset.transcriptMessage?.startsWith(`${id}-message-`);
	}, { polling: 20 }, id);
}

async function transcriptReading(page: Page): Promise<TranscriptReading> {
	return page.$eval(".conversation", node => {
		const top = node.getBoundingClientRect().top + node.clientTop;
		const messages = [...node.querySelectorAll<HTMLElement>("[data-transcript-message] > .message")];
		const first = messages.find(item => item.getBoundingClientRect().bottom > top);
		if (!first) throw new Error("No visible transcript anchor");
		return {
			id: first.parentElement!.dataset.transcriptMessage!,
			offset: first.getBoundingClientRect().top - top,
			top: node.scrollTop,
			count: messages.length,
			bottom: node.scrollHeight - node.clientHeight - node.scrollTop,
		};
	});
}

async function scrollTranscript(page: Page, top: number): Promise<TranscriptReading> {
	await page.$eval(".conversation", (node, top) => {
		node.scrollTop = top;
		// Deliver the user scroll before navigation, rather than relying on a browser frame race.
		node.dispatchEvent(new Event("scroll"));
	}, top);
	return transcriptReading(page);
}

async function expectTranscriptAnchor(page: Page, saved: TranscriptReading): Promise<void> {
	await page.waitForFunction(({ id, offset }) => {
		const node = document.querySelector(".conversation");
		const message = [...document.querySelectorAll<HTMLElement>("[data-transcript-message]")]
			.find(item => item.dataset.transcriptMessage === id)?.querySelector(".message");
		return node && message && Math.abs(message.getBoundingClientRect().top
			- node.getBoundingClientRect().top - node.clientTop - offset) < 1;
	}, { polling: 20 }, saved);
	const actual = await transcriptReading(page);
	expect(actual.id).toBe(saved.id);
	expect(Math.abs(actual.offset - saved.offset)).toBeLessThan(1);
}

async function seedTranscripts(page: Page, count = 240): Promise<void> {
	await page.evaluate(count => window.navigationFixture.seedTranscripts(count), count);
}

/** One conversation of an activity catalog, in stored order; `at: null` is a legacy row without an activity time. */
interface ActivityRow {
	id: string;
	at: number | null;
	projectId?: string;
	title?: string;
	starred?: boolean;
}

/** Replaces the catalog's conversations, keeping the given stored order; titles default to the ID. */
async function seedActivity(page: Page, rows: ActivityRow[]): Promise<void> {
	await page.evaluate(rows => {
		const snapshot = window.navigationFixture.snapshot();
		const template = snapshot.sessions[0]!;
		const sessions = rows.map(({ id, at, projectId = "p", title = id, starred = false }) => ({
			...template,
			id,
			title,
			projectId,
			starred,
			...(at === null ? {} : { lastActivityAt: at }),
		}));
		window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
	}, rows);
}

/** Emits one session frame: the stored row with `patch` applied, as the Host publishes an update. */
async function updateSession(page: Page, id: string, patch: Partial<DesktopSession>): Promise<void> {
	await page.evaluate((id, patch) => {
		const current = window.navigationFixture.snapshot().sessions.find(item => item.id === id);
		if (!current) throw new Error(`Missing session ${id}`);
		window.navigationFixture.emit({ type: "session", session: { ...current, ...patch } });
	}, id, patch);
}

async function workspaceTitles(page: Page, projectId: string): Promise<string[]> {
	return page.$$eval(`.desktop-sidebar [data-project-id="${projectId}"] .session-title`, nodes => nodes.map(node => node.textContent ?? ""));
}

async function waitForWorkspaceTitles(page: Page, projectId: string, titles: string[]): Promise<void> {
	await page.waitForFunction((projectId, expected) => {
		const actual = [...document.querySelectorAll(`.desktop-sidebar [data-project-id="${projectId}"] .session-title`)].map(node => node.textContent);
		return JSON.stringify(actual) === expected;
	}, { polling: 20, timeout: 5000 }, projectId, JSON.stringify(titles));
	expect(await workspaceTitles(page, projectId)).toEqual(titles);
}

/** The paging controls of one workspace: the Show more label (null when absent) and whether Show less is offered. */
async function pagingControls(page: Page, projectId: string): Promise<{ more: string | null; less: boolean }> {
	return page.$eval(`.desktop-sidebar [data-project-id="${projectId}"]`, group => ({
		more: group.querySelector(".show-more")?.getAttribute("aria-label") ?? null,
		less: group.querySelector(".show-less") !== null,
	}));
}

const twelveByActivity = (): ActivityRow[] => Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, at: (i + 1) * 1000 }));

const SIDEBAR_WIDTH = 264;

/** Waits until no CSS animation or transition is still running in the document, except the running loader. */
async function waitForAnimations(page: Page): Promise<void> {
	await page.waitForFunction(() => {
		const isLoaderTurn = (animation: Animation) => {
			if (!(animation instanceof CSSAnimation)) return false;
			if (animation.animationName === "session-progress") return animation.effect instanceof KeyframeEffect && animation.effect.target?.matches(".session-state.running svg circle") === true;
			if (animation.animationName !== "desktop-loader-turn") return false;
			const effect = animation.effect;
			return effect instanceof KeyframeEffect && effect.target?.matches("svg.lucide-loader-circle") === true;
		};
		return document.getAnimations().every(animation => animation.playState !== "running" || isLoaderTurn(animation));
	}, { polling: "raf" });
}

/** Lets layout and the sidebar's transform transition settle before reading geometry. */
async function settleFrames(page: Page): Promise<void> {
	await waitForAnimations(page);
	await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

/** Waits until the sidebar rests at its exact hidden or visible geometry with no running transition. */
async function waitForSidebarSlide(page: Page, hidden: boolean): Promise<void> {
	await page.waitForFunction(({ hidden, width }) => {
		const node = document.querySelector<HTMLElement>(".desktop-sidebar");
		if (!node) return false;
		const rect = node.getBoundingClientRect();
		const style = getComputedStyle(node);
		if (style.visibility !== (hidden ? "hidden" : "visible") || style.opacity !== (hidden ? "0" : "1")) return false;
		if (hidden && (style.pointerEvents !== "none" || node.contains(document.elementFromPoint(120, 200)))) return false;
		const expectedX = hidden ? -12 : 0;
		if (Math.abs(rect.left - expectedX) > 0.01 || Math.abs(rect.width - width) > 0.01) return false;
		const isLoaderTurn = (animation: Animation) => {
			if (!(animation instanceof CSSAnimation)) return false;
			if (animation.animationName === "session-progress") return animation.effect instanceof KeyframeEffect && animation.effect.target?.matches(".session-state.running svg circle") === true;
			if (animation.animationName !== "desktop-loader-turn") return false;
			const effect = animation.effect;
			return effect instanceof KeyframeEffect && effect.target?.matches("svg.lucide-loader-circle") === true;
		};
		return node.getAnimations().every(animation => animation.playState !== "running" || isLoaderTurn(animation));
	}, { polling: "raf" }, { hidden, width: SIDEBAR_WIDTH });
}

async function sidebarState(page: Page): Promise<{ floating: boolean; preview: boolean; inert: boolean; x: number; width: number }> {
	return page.$eval(".desktop-sidebar", node => {
		const rect = node.getBoundingClientRect();
		return {
			floating: node.hasAttribute("data-floating"),
			preview: node.hasAttribute("data-preview"),
			inert: node.hasAttribute("inert"),
			x: rect.left,
			width: rect.width,
		};
	});
}

/** Full-page proof for a sidebar state, written only when GJC_UI_PROOF names a directory. */
async function proof(page: Page, name: string): Promise<void> {
	const directory = process.env.GJC_UI_PROOF;
	if (!directory) return;
	const hidden = await page.$eval(".desktop-sidebar", node => node.hasAttribute("data-floating") && !node.hasAttribute("data-preview"));
	await waitForSidebarSlide(page, hidden);
	await settleFrames(page);
	await waitForSidebarSlide(page, hidden);
	await mkdir(directory, { recursive: true });
	await Bun.write(`${directory}/sidebar-${name}.png`, await page.screenshot({ captureBeyondViewport: false }));
}

suite("mounted desktop navigation", () => {
	test("restores a reading anchor across navigation, active streaming and background frames", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			expect((await transcriptReading(page)).bottom).toBeLessThan(1);
			const saved = await scrollTranscript(page, 1123);
			await openTranscript(page, "new");
			expect((await transcriptReading(page)).bottom).toBeLessThan(1);
			await openTranscript(page, "old");
			await expectTranscriptAnchor(page, saved);
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const background = snapshot.sessions.find(item => item.id === "new")!;
				window.navigationFixture.emit({ type: "session", session: {
					...background, status: "running", messages: [...background.messages, { id: "background", role: "assistant", text: "Background output" }],
				} });
				// A whole-catalog frame may replace every message array without changing what A displays.
				window.navigationFixture.emit({ type: "snapshot", snapshot: {
					...window.navigationFixture.snapshot(), sessions: window.navigationFixture.snapshot().sessions.map(item => ({ ...item, messages: [...item.messages] })),
				} });
				const active = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				window.navigationFixture.emit({ type: "session", session: {
					...active, messages: [...active.messages, { id: "streaming", role: "assistant", text: "A growing answer\n".repeat(30) }],
				} });
			});
			await page.waitForSelector('[data-transcript-message="streaming"]');
			await expectTranscriptAnchor(page, saved);
			// Following is also remembered: B still follows its bottom, including the output received away.
			await openTranscript(page, "new");
			expect((await transcriptReading(page)).bottom).toBeLessThan(1);
			await page.evaluate(() => {
				const active = window.navigationFixture.snapshot().sessions.find(item => item.id === "new")!;
				window.navigationFixture.emit({ type: "session", session: {
					...active, messages: [...active.messages, { id: "new-stream", role: "assistant", text: "Another answer\n".repeat(20) }],
				} });
			});
			await page.waitForSelector('[data-transcript-message="new-stream"]');
			expect((await transcriptReading(page)).bottom).toBeLessThan(1);
		} finally { await context.close(); }
	}, 30000);

	test("upward reading intent survives content growth before scroll delivery", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const saved = await page.$eval(".conversation", node => {
				node.scrollTop -= 700;
				const messages = [...node.querySelectorAll<HTMLElement>("[data-transcript-message] > .message")];
				messages[messages.length - 1]!.style.minHeight = "2400px";
				const top = node.getBoundingClientRect().top + node.clientTop;
				const first = messages.find(item => item.getBoundingClientRect().bottom > top)!;
				const reading = {
					id: first.parentElement!.dataset.transcriptMessage!,
					offset: first.getBoundingClientRect().top - top,
					top: node.scrollTop,
					count: messages.length,
					bottom: node.scrollHeight - node.clientHeight - node.scrollTop,
				};
				node.dispatchEvent(new Event("scroll"));
				return reading;
			});
			await expectTranscriptAnchor(page, saved);
			await openTranscript(page, "new");
			await openTranscript(page, "old");
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).bottom).toBeGreaterThan(100);
		} finally { await context.close(); }
	}, 30000);

	test("load earlier preserves the visible message and retains the expanded tail only for this mounted App", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const before = await scrollTranscript(page, 0);
			for (const count of [200, 240]) {
				await page.$eval(".conversation > button", button => (button as HTMLButtonElement).click());
				await page.waitForFunction(count => document.querySelectorAll(".conversation .message").length === count, {}, count);
				// Prepending may expose a predecessor in the loader's former space; keep the original message fixed.
				await page.waitForFunction(({ id, offset }) => {
					const node = document.querySelector(".conversation");
					const message = [...document.querySelectorAll<HTMLElement>("[data-transcript-message]")]
						.find(item => item.dataset.transcriptMessage === id)?.querySelector(".message");
					if (!node || !message) return false;
					const top = node.getBoundingClientRect().top + node.clientTop;
					const rect = message.getBoundingClientRect();
					return Math.abs(rect.top - top - offset) < 1 && rect.bottom > top && rect.top < top + node.clientHeight;
				}, { polling: 20 }, before);
				const expanded = await transcriptReading(page);
				expect(expanded.top).toBeGreaterThan(before.top);
				expect(expanded.count).toBe(count);
			}
			const saved = await scrollTranscript(page, 743);
			await openTranscript(page, "new");
			expect((await transcriptReading(page)).count).toBe(100);
			await openTranscript(page, "old");
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).count).toBe(240);
			// Reload creates a new App; no transcript reading state is serialized into browser storage.
			await page.reload();
			await page.waitForSelector(".session-row");
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const reset = await transcriptReading(page);
			expect(reset.count).toBe(100);
			expect(reset.bottom).toBeLessThan(1);
		} finally { await context.close(); }
	}, 30000);

	test("a legitimate zero scroll top survives A to B to A", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const saved = await scrollTranscript(page, 0);
			expect(saved.top).toBe(0);
			await openTranscript(page, "new");
			await openTranscript(page, "old");
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).top).toBe(0);
		} finally { await context.close(); }
	}, 30000);

	test("keeps the earliest rendered reading anchor when streaming would push it out of the tail", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const saved = await scrollTranscript(page, 0);
			await page.evaluate(() => {
				const active = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				window.navigationFixture.emit({ type: "session", session: {
					...active, messages: [...active.messages, ...Array.from({ length: 5 }, (_, i) => ({ id: `append-${i}`, role: "user" as const, text: `New message ${i}` }))],
				} });
			});
			await page.waitForSelector('[data-transcript-message="append-4"]');
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).count).toBe(105);
			await openTranscript(page, "new");
			await openTranscript(page, "old");
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).count).toBe(105);
		} finally { await context.close(); }
	}, 30000);

	test("restores through temporary budgeted projections without forgetting the full transcript anchor", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const saved = await scrollTranscript(page, 1723);
			const full = await page.evaluate(() => window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!);
			await openTranscript(page, "new");
			await page.evaluate(full => window.navigationFixture.emit({ type: "session", session: { ...full, messages: full.messages.slice(-4), historyTruncated: true } }), full);
			await openTranscript(page, "old");
			expect((await transcriptReading(page)).count).toBe(4);
			await page.evaluate(full => window.navigationFixture.emit({ type: "session", session: full }), full);
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).bottom).toBeGreaterThan(100);
		} finally { await context.close(); }
	}, 30000);

	test("intrinsic layout changes, viewport changes and browser return preserve reading while bottom followers stay pinned", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			const saved = await scrollTranscript(page, 1423);
			await page.$eval(".conversation .message", message => { (message as HTMLElement).style.minHeight = "620px"; });
			await expectTranscriptAnchor(page, saved);
			await page.setViewport({ width: 1000, height: 700 });
			await expectTranscriptAnchor(page, saved);
			await page.evaluate(() => {
				const message = document.querySelector<HTMLElement>(".conversation .message")!;
				message.style.minHeight = "820px";
				window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
				window.dispatchEvent(new Event("focus"));
				document.dispatchEvent(new Event("visibilitychange"));
			});
			await expectTranscriptAnchor(page, saved);
			// A browser-side shrink may clamp the pane to zero before its resize callback.
			await page.$eval(".conversation", node => { (node as HTMLElement).style.display = "none"; });
			await page.waitForFunction(() => document.querySelector<HTMLElement>(".conversation")?.clientHeight === 0);
			await page.$eval(".conversation", node => { (node as HTMLElement).style.display = ""; });
			await expectTranscriptAnchor(page, saved);
			await openTranscript(page, "new");
			await page.$eval(".conversation", node => {
				const messages = node.querySelectorAll<HTMLElement>(".message");
				messages[messages.length - 1]!.style.minHeight = "1800px";
			});
			await page.waitForFunction(() => {
				const node = document.querySelector(".conversation")!;
				return node.scrollHeight - node.clientHeight - node.scrollTop < 1;
			});
			expect((await transcriptReading(page)).bottom).toBeLessThan(1);
		} finally { await context.close(); }
	}, 30000);

	test("cancelled layout callbacks from A and B cannot move the new A visit", async () => {
		const { context, page } = await fixture();
		try {
			await seedTranscripts(page);
			await openTranscript(page, "old");
			await scrollTranscript(page, 1123);
			await page.evaluate(() => {
				window.navigationFixture.holdAnimationFrames(true);
				window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
			});
			expect(await page.evaluate(() => window.navigationFixture.pendingAnimationFrames())).toBeGreaterThan(0);
			await openTranscript(page, "new");
			await page.evaluate(() => window.dispatchEvent(new Event("focus")));
			await openTranscript(page, "old");
			const saved = await scrollTranscript(page, 2323);
			expect(await page.evaluate(() => window.navigationFixture.pendingAnimationFrames())).toBeGreaterThan(1);
			await page.evaluate(() => window.navigationFixture.flushAnimationFrames(true));
			await expectTranscriptAnchor(page, saved);
			expect((await transcriptReading(page)).top).toBe(saved.top);
		} finally { await context.close(); }
	}, 30000);

	test("the 100-entry LRU promotes visits, not background updates, and evicted sessions default to bottom", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => window.navigationFixture.seedTranscripts(130, 101));
			await page.waitForSelector('.session-select[title="Scroll conversation 100 · Idle"]');
			// Expand the existing sidebar paging UI; no alternate selection path is introduced.
			for (let i = 0; i < 20; i++) await page.$eval(".show-more", button => (button as HTMLButtonElement).click());
			await openTranscript(page, "scroll-0");
			const retained = await scrollTranscript(page, 1123);
			await openTranscript(page, "scroll-1");
			await scrollTranscript(page, 0);
			await page.$eval(".conversation > button", button => (button as HTMLButtonElement).click());
			await page.waitForFunction(() => document.querySelectorAll(".conversation .message").length === 130);
			await scrollTranscript(page, 1323);
			for (let i = 2; i < 100; i++) await openTranscript(page, `scroll-${i}`);
			await openTranscript(page, "scroll-0");
			await expectTranscriptAnchor(page, retained);
			await page.evaluate(() => {
				const background = window.navigationFixture.snapshot().sessions.find(item => item.id === "scroll-1")!;
				window.navigationFixture.emit({ type: "session", session: { ...background, messages: [...background.messages] } });
			});
			await openTranscript(page, "scroll-100");
			await openTranscript(page, "scroll-1");
			const evicted = await transcriptReading(page);
			expect(evicted.count).toBe(100);
			expect(evicted.bottom).toBeLessThan(1);
			await openTranscript(page, "scroll-0");
			await expectTranscriptAnchor(page, retained);
		} finally { await context.close(); }
	}, 60000);

	for (const reason of ["deletion", "project-close"] as const) {
		test(`catalog ${reason} prunes scroll and paging memory before the same IDs return`, async () => {
			const { context, page } = await fixture();
			try {
				await seedTranscripts(page);
				await openTranscript(page, "old");
				await scrollTranscript(page, 0);
				await page.$eval(".conversation > button", button => (button as HTMLButtonElement).click());
				await page.waitForFunction(() => document.querySelectorAll(".conversation .message").length === 200);
				await scrollTranscript(page, 1123);
				await openTranscript(page, "other");
				const original = await page.evaluate(() => window.navigationFixture.snapshot());
				await page.evaluate(({ reason, original }) => window.navigationFixture.emit({ type: "snapshot", snapshot: {
					...original,
					projects: reason === "project-close" ? original.projects.filter(item => item.id !== "p") : original.projects,
					sessions: original.sessions.filter(item => reason === "project-close" ? item.projectId !== "p" : item.id !== "old"),
				} }), { reason, original });
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"]', { hidden: true });
				await page.evaluate(snapshot => window.navigationFixture.emit({ type: "snapshot", snapshot }), original);
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"]');
				await openTranscript(page, "old");
				const reset = await transcriptReading(page);
				expect(reset.count).toBe(100);
				expect(reset.bottom).toBeLessThan(1);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const outcome of ["normal", "dismissed", "navigated", "select-refused", "newer-child", "emptied-child", "cancelled"] as const) {
		test(`Fork child draft handoff respects ${outcome}`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.composer textarea:not([disabled])');
				await page.type(".composer textarea", "unrelated parent draft");
				await holdRequest(page, "history.get");
				await holdRequest(page, "session.fork");
				await conversationAction(page, "Fork conversation");
				const history = await heldRequest(page, "history.get");
				await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
					sessionId: "old", total: 1, offset: 0, truncated: false,
					messages: [{ id: "fork-entry", entryId: "fork-entry", role: "user", text: "bounded fork preview" }],
				} }), history.id);
				await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
				await page.click('.fork-panel [aria-label="User message to fork from"]');
				await page.waitForSelector('.fork-panel [role="option"]');
				await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.fork-panel [role="option"]')]
					.find(button => button.textContent?.includes("bounded fork preview"))!.click());
				await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>(".fork-panel button")]
					.find(button => button.textContent?.trim() === "Fork before the selected message")!.click());
				const fork = await heldRequest(page, "session.fork");
				expect(fork.params).toEqual({ sessionId: "old", entryId: "fork-entry" });
				if (outcome === "dismissed" || outcome === "newer-child" || outcome === "emptied-child") {
					await page.keyboard.press("Escape");
					await page.waitForSelector("dialog[open]", { hidden: true });
				}
				if (outcome === "navigated") {
					await page.keyboard.press("Escape");
					await page.waitForSelector("dialog[open]", { hidden: true });
					await page.click('.session-select[title="Newest conversation · Done"]');
					await page.waitForSelector('.session-select[title="Newest conversation · Done"][aria-current="page"]');
					await page.type(".composer textarea", "unrelated selected draft");
				}
				if (outcome === "newer-child" || outcome === "emptied-child") {
					await page.evaluate(() => window.navigationFixture.emit({ type: "session", session: {
						...window.navigationFixture.snapshot().sessions[0]!, id: "fork-child", title: "Fork child",
					} }));
					await page.waitForSelector('.session-select[title="Fork child · Idle"]');
					await page.click('.session-select[title="Fork child · Idle"]');
					await page.waitForSelector('.session-select[title="Fork child · Idle"][aria-current="page"]');
					await page.type(".composer textarea", "newer child draft");
					if (outcome === "emptied-child") {
						await page.$eval(".composer textarea", (el: HTMLTextAreaElement) => el.select());
						await page.keyboard.press("Backspace");
					}
				}
				if (outcome === "select-refused") await holdRequest(page, "session.select");
				const selectedText = "exact canonical fork text\nwith trailing spaces  ";
				await page.evaluate(({ id, selectedText, cancelled }) => {
					const child = { ...window.navigationFixture.snapshot().sessions[0]!, id: "fork-child", title: "Fork child" };
					if (!cancelled) window.navigationFixture.emit({ type: "session", session: child });
					window.navigationFixture.emit({ type: "response", id, ok: true, result: cancelled
						? { cancelled: true }
						: { cancelled: false, session: child, selectedText } });
				}, { id: fork.id, selectedText, cancelled: outcome === "cancelled" });
				if (outcome === "select-refused") {
					const selection = await heldRequest(page, "session.select", 2);
					expect(selection.params).toEqual({ sessionId: "fork-child" });
					await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: false, error: "Child selection refused" }), selection.id);
					await page.waitForFunction(() => document.body.textContent?.includes("Child selection refused"));
				}
				const expected = outcome === "newer-child" ? "newer child draft" : outcome === "emptied-child" ? "" : selectedText;
				if (outcome !== "cancelled") {
					await page.waitForFunction(expected => JSON.parse(localStorage.getItem("gjc.desktop.composer-drafts") || "{}")["fork-child"]?.text === expected, {}, expected);
					await page.waitForFunction(async expected => {
						const opened = Promise.withResolvers<IDBDatabase>();
						const open = indexedDB.open("gjc.desktop.delivery-recovery", 2);
						open.onsuccess = () => opened.resolve(open.result);
						open.onerror = () => opened.reject(open.error);
						const db = await opened.promise;
						try {
							const loaded = Promise.withResolvers<{ text: string } | undefined>();
							const read = db.transaction("drafts").objectStore("drafts").get("fork-child");
							read.onsuccess = () => loaded.resolve(read.result);
							read.onerror = () => loaded.reject(read.error);
							return (await loaded.promise)?.text === expected;
						} finally { db.close(); }
					}, {}, expected);
				}
				expect(await page.evaluate(() => JSON.parse(localStorage.getItem("gjc.desktop.composer-drafts") || "{}").old?.text)).toBe("unrelated parent draft");
				if (outcome === "navigated") {
					expect(await page.$('.session-select[title="Newest conversation · Done"][aria-current="page"]')).not.toBeNull();
					expect(await page.$eval(".composer textarea", (el: HTMLTextAreaElement) => el.value)).toBe("unrelated selected draft");
				}
				if (outcome === "cancelled") {
					await page.waitForFunction(() => document.body.textContent?.includes("Fork cancelled"));
					expect(await page.evaluate(() => Object.hasOwn(JSON.parse(localStorage.getItem("gjc.desktop.composer-drafts") || "{}"), "fork-child"))).toBe(false);
					return;
				}
				if (outcome === "dismissed" || outcome === "select-refused")
					expect(await page.$('.session-select[title="Oldest conversation · Idle"][aria-current="page"]')).not.toBeNull();
				if (outcome === "normal")
					await page.waitForSelector('.session-select[title="Fork child · Idle"][aria-current="page"]');
				// A later independent selection/reload must still recover the exact child-owned text.
				await page.reload();
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"]');
				await page.evaluate(() => window.navigationFixture.emit({ type: "session", session: {
					...window.navigationFixture.snapshot().sessions[0]!, id: "fork-child", title: "Fork child",
				} }));
				await page.waitForSelector('.session-select[title="Fork child · Idle"]');
				await page.click('.session-select[title="Fork child · Idle"]');
				await page.waitForSelector('.session-select[title="Fork child · Idle"][aria-current="page"]');
				await page.waitForSelector('.composer textarea:not([disabled])');
				await page.waitForFunction(expected => (document.querySelector(".composer textarea") as HTMLTextAreaElement)?.value === expected, {}, expected);
				await page.$eval(".composer textarea", (el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
				await page.type(".composer textarea", "still editable");
				expect(await page.$eval(".composer textarea", (el: HTMLTextAreaElement) => el.value)).toBe(`${expected}still editable`);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const retired of ["initial", "pagination", "failed"] as const) {
		test(`reopening Fork admits fresh history while retired ${retired} history is pending`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				await holdRequest(page, "history.get");
				await conversationAction(page, "Fork conversation");
				let old = await heldRequest(page, "history.get");
				if (retired === "pagination") {
					await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
						sessionId: "old", total: 2, offset: 0, truncated: true,
						messages: [{ id: "retired-first", entryId: "retired-first", role: "user", text: "Retired first page" }],
					} }), old.id);
					await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
					await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>(".fork-panel button")]
						.find(button => button.textContent?.trim() === "Load the next 500")!.click());
					old = await heldRequest(page, "history.get", 2);
					expect(old.params).toEqual({ sessionId: "old", offset: 1, limit: 500 });
				}
				await page.keyboard.press("Escape");
				await page.waitForSelector("dialog[open]", { hidden: true });
				await conversationAction(page, "Fork conversation");
				const count = retired === "pagination" ? 3 : 2;
				const current = await heldRequest(page, "history.get", count);
				expect(current.params).toEqual({ sessionId: "old", offset: 0, limit: 500 });
				if (retired === "failed") {
					await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: false, error: "Retired history error" }), old.id);
					expect(await page.$("dialog[open] .error-banner")).toBeNull();
					expect(await page.$eval("dialog[open]", node => node.textContent)).not.toContain("Retired history error");
				}
				await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
					sessionId: "old", total: 2, offset: 0, truncated: true,
					messages: [{ id: "current", entryId: "current", role: "user", text: "Current dialog history" }],
				} }), current.id);
				await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
				// The old read remains pending, but only this dialog's pending scope controls its buttons.
				await page.click('.fork-panel [aria-label="User message to fork from"]');
				await page.waitForSelector('.fork-panel [role="option"]');
				await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.fork-panel [role="option"]')]
					.find(button => button.textContent?.includes("Current dialog history"))!.click());
				await page.waitForFunction(() => (document.querySelector(".fork-panel textarea") as HTMLTextAreaElement)?.value === "Current dialog history");
				if (retired !== "failed") {
					await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
						sessionId: "old", total: 1, offset: 0, truncated: false,
						messages: [{ id: "stale", entryId: "stale", role: "user", text: "Stale dialog history" }],
					} }), old.id);
				}
				// Exercise pagination on the replacement too; it must use the same current generation.
				await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>(".fork-panel button")]
					.find(button => button.textContent?.trim() === "Load the next 500")!.click());
				const next = await heldRequest(page, "history.get", count + 1);
				expect(next.params).toEqual({ sessionId: "old", offset: 1, limit: 500 });
				await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
					sessionId: "old", total: 2, offset: 1, truncated: false,
					messages: [{ id: "current-next", entryId: "current-next", role: "user", text: "Current next page" }],
				} }), next.id);
				await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
				expect(await page.$eval(".fork-panel textarea", (el: HTMLTextAreaElement) => el.value)).toBe("Current dialog history");
				expect(await page.$eval("dialog[open]", node => node.textContent)).not.toContain("Retired history error");
				await page.click('.fork-panel [aria-label="User message to fork from"]');
				await page.waitForSelector('.fork-panel [role="option"]');
				expect(await page.$$eval('.fork-panel [role="option"]', nodes => nodes.map(node => node.textContent)))
					.toEqual(["Select a user message", "1. Current dialog history", "2. Current next page"]);
			} finally { await context.close(); }
		}, 30000);
	}

	test("a newer session secretEpoch immediately hides and rereads a user-only fork history", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.session-select[title="Oldest conversation · Idle"]');
			await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
			await page.evaluate(() => {
				const current = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				const next: DesktopSession & { secretEpoch?: number } = {
					...current,
					secretEpoch: 0,
					messages: [{ id: "prompt", entryId: "prompt", role: "user", text: "user-only prompt" }],
				};
				window.navigationFixture.emit({ type: "session", session: next });
			});
			await holdRequest(page, "history.get");
			await conversationAction(page, "Fork conversation");
			const first = await heldRequest(page, "history.get");
			await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
				sessionId: "old", total: 1, offset: 0, truncated: false,
				messages: [{ id: "secret-preview", entryId: "secret-preview", role: "user", text: "credential-bearing prompt" }],
			} }), first.id);
			await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
			await page.click('.fork-panel [aria-label="User message to fork from"]');
			await page.waitForSelector('.fork-panel [role="option"]');
			await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.fork-panel [role="option"]')]
				.find(button => button.textContent?.includes("credential-bearing prompt"))!.click());
			await page.waitForFunction(() => (document.querySelector(".fork-panel textarea") as HTMLTextAreaElement)?.value === "credential-bearing prompt");
			await page.evaluate(() => {
				const current = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				const next = { ...current, secretEpoch: 1 };
				window.navigationFixture.emit({ type: "session", session: next as DesktopSession });
			});
			// The retired preview disappears before the replacement read is answered.
			await page.waitForFunction(() => {
				const dialog = document.querySelector("dialog[open]");
				const preview = dialog?.querySelector<HTMLTextAreaElement>(".fork-panel textarea");
				return !!dialog && !dialog.textContent?.includes("credential-bearing prompt") && preview?.value === "";
			});
			const refreshed = await heldRequest(page, "history.get", 2);
			expect(refreshed.params).toEqual({ sessionId: "old", offset: 0, limit: 500 });
			await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: {
				sessionId: "old", total: 1, offset: 0, truncated: false,
				messages: [{ id: "redacted-preview", entryId: "redacted-preview", role: "user", text: "redacted prompt" }],
			} }), refreshed.id);
			await page.waitForSelector('.fork-panel [aria-label="User message to fork from"]:not([disabled])');
			await page.click('.fork-panel [aria-label="User message to fork from"]');
			await page.waitForSelector('.fork-panel [role="option"]');
			await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.fork-panel [role="option"]')]
				.find(button => button.textContent?.includes("redacted prompt"))!.click());
			await page.waitForFunction(() => (document.querySelector(".fork-panel textarea") as HTMLTextAreaElement)?.value === "redacted prompt");
		} finally { await context.close(); }
	}, 30000);

	for (const selection of ["unchanged", "different", "roundtrip"] as const) {
		test(`new conversation respects ${selection} selection while creation is pending`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				await holdRequest(page, "session.create");
				await page.click('.desktop-sidebar [aria-label="New conversation in pandas"]');
				const request = await heldRequest(page, "session.create");
				if (selection !== "unchanged") {
					await page.click('.session-select[title="Newest conversation · Done"]');
					await page.waitForSelector('.session-select[title="Newest conversation · Done"][aria-current="page"]');
					if (selection === "roundtrip") {
						await page.click('.session-select[title="Oldest conversation · Idle"]');
						await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
					}
				}
				await page.evaluate(id => {
					const created = { ...window.navigationFixture.snapshot().sessions[0]!, id: "created", title: "Created conversation" };
					window.navigationFixture.emit({ type: "session", session: created });
					window.navigationFixture.emit({ type: "response", id, ok: true, result: created });
				}, request.id);
				await page.waitForSelector('.desktop-sidebar [aria-label="New conversation in pandas"]:not([disabled])');
				expect(await page.$('.session-select[title="Created conversation · Idle"]')).not.toBeNull();
				const selected = selection === "unchanged" ? "Created conversation · Idle" : selection === "different" ? "Newest conversation · Done" : "Oldest conversation · Idle";
				expect(await page.$(`.session-select[title="${selected}"][aria-current="page"]`)).not.toBeNull();
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.select" && request.params.sessionId === "created").length)).toBe(selection === "unchanged" ? 1 : 0);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const selection of ["unchanged", "roundtrip"] as const) {
		test(`/clear respects ${selection} selection while creation is pending`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				await page.waitForSelector('.composer textarea:not([disabled])');
				await holdRequest(page, "session.create");
				await page.type(".composer textarea", "/clear");
				await page.keyboard.press("Enter");
				const request = await heldRequest(page, "session.create");
				await page.keyboard.press("Enter");
				expect(request.params).toEqual({ projectId: "p" });
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.create").length)).toBe(1);
				if (selection === "roundtrip") {
					await page.click('.session-select[title="Newest conversation · Done"]');
					await page.waitForSelector('.session-select[title="Newest conversation · Done"][aria-current="page"]');
					await page.click('.session-select[title="Oldest conversation · Idle"]');
					await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				}
				await page.evaluate(id => {
					const created = { ...window.navigationFixture.snapshot().sessions[0]!, id: "clear-created", title: "Clear-created conversation" };
					window.navigationFixture.emit({ type: "session", session: created });
					window.navigationFixture.emit({ type: "response", id, ok: true, result: created });
				}, request.id);
				await page.waitForSelector('.desktop-sidebar [aria-label="New conversation in pandas"]:not([disabled])');
				expect(await page.$$('.session-select[title="Clear-created conversation · Idle"]')).toHaveLength(1);
				const selected = selection === "unchanged" ? "Clear-created conversation · Idle" : "Oldest conversation · Idle";
				expect(await page.$(`.session-select[title="${selected}"][aria-current="page"]`)).not.toBeNull();
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.select" && request.params.sessionId === "clear-created").length)).toBe(selection === "unchanged" ? 1 : 0);
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.create").length)).toBe(1);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const replaceDialog of [false, true]) {
		test(`export completion ${replaceDialog ? "cannot replace a newer modal" : "shows its normal result"}`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				await holdRequest(page, "session.export");
				await conversationAction(page, "Export conversation");
				const request = await heldRequest(page, "session.export");
				if (replaceDialog) {
					await page.keyboard.press("Escape");
					await page.waitForSelector("dialog[open]", { hidden: true });
					await conversationAction(page, "Delete conversation");
					await page.waitForSelector(".delete-confirmation");
				}
				await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: { path: "/exports/completed.html" } }), request.id);
				if (replaceDialog) {
					await page.waitForSelector('dialog[open] button.danger:not([disabled])');
					expect(await page.$(".delete-confirmation")).not.toBeNull();
					expect(await page.$eval("dialog", node => node.textContent)).not.toContain("completed.html");
				} else {
					await page.waitForFunction(() => document.querySelector("dialog[open]")?.textContent?.includes("/exports/completed.html"));
				}
				expect(request.params).toEqual({ sessionId: "old" });
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.export").length)).toBe(1);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const replaceDialog of [false, true]) {
		test(`delete completion ${replaceDialog ? "cannot close a newer modal" : "closes its own confirmation"}`, async () => {
			const { context, page } = await fixture();
			try {
				await page.click('.session-select[title="Oldest conversation · Idle"]');
				await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
				await holdRequest(page, "session.delete");
				await conversationAction(page, "Delete conversation");
				await page.click("dialog[open] button.danger");
				const request = await heldRequest(page, "session.delete");
				if (replaceDialog) {
					await page.keyboard.press("Escape");
					await page.waitForSelector("dialog[open]", { hidden: true });
					await conversationAction(page, "Delete conversation");
					await page.waitForSelector(".delete-confirmation");
				}
				await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: null }), request.id);
				if (replaceDialog) {
					await page.waitForSelector('dialog[open] button.danger:not([disabled])');
					expect(await page.$(".delete-confirmation")).not.toBeNull();
				} else {
					await page.waitForSelector("dialog[open]", { hidden: true });
				}
				expect(request.params).toEqual({ sessionId: "old" });
				expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.delete").length)).toBe(1);
			} finally { await context.close(); }
		}, 30000);
	}

	for (const { from, to, edge, ids } of [
		{ from: "p", to: "r", edge: "before", ids: ["q", "p", "r"] },
		{ from: "p", to: "r", edge: "after", ids: ["q", "r", "p"] },
		{ from: "r", to: "p", edge: "before", ids: ["r", "p", "q"] },
		{ from: "r", to: "p", edge: "after", ids: ["p", "r", "q"] },
	] as const) {
		test(`pointer inserts ${from} ${edge} ${to} at the painted boundary`, async () => {
			const { context, page } = await fixture();
			try {
				await threeProjects(page);
				await startProjectPointer(page, from, to, edge);
				const selector = `.desktop-sidebar [data-project-id="${to}"].drop-${edge}`;
				await page.waitForSelector(selector);
				expect(await projectOrder(page)).toEqual(["p", "q", "r"]);
				expect(await reorderRequests(page)).toEqual([]);
				const line = await page.$eval(selector, node => {
					const style = getComputedStyle(node, "::after");
					return { content: style.content, height: style.height, color: style.backgroundColor, top: style.top, bottom: style.bottom };
				});
				expect(line.content).toBe('""');
				expect(line.height).toBe("3px");
				expect(line.color).not.toBe("rgba(0, 0, 0, 0)");
				expect(line[edge === "before" ? "top" : "bottom"]).toBe("-4px");
				await page.mouse.up();
				await page.waitForFunction(ids => [...document.querySelectorAll('.desktop-sidebar .project-group')].map(node => (node as HTMLElement).dataset.projectId).join() === ids.join(), {}, ids);
				expect(await reorderRequests(page)).toEqual([{ ids: [...ids] }]);
				expect(await page.$('.dragging, .drop-target')).toBeNull();
			} finally { await context.close(); }
		}, 30000);
	}

	test("dragging in a hover preview reorders without pinning or reflowing and ordinary clicks retain focus", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			const main = () => page.$eval('.main-pane', node => {
				const box = node.getBoundingClientRect();
				return { left: box.left, width: box.width };
			});
			const hiddenMain = await main();
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false, x: 0, width: 264 });
			expect(await main()).toEqual(hiddenMain);
			await startProjectPointer(page, "p", "q", "after", ".desktop-sidebar", ".project-toggle");
			await page.waitForSelector('[data-project-id="q"].drop-after');
			expect(await main()).toEqual(hiddenMain);
			await page.mouse.up();
			await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "project.reorder"));
			expect(await page.$eval('[data-project-id="p"] .project-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false, x: 0, width: 264 });
			expect(await main()).toEqual(hiddenMain);
			expect(await page.evaluate(() => window.navigationFixture.requests().some(request => request.method === "session.create"))).toBe(false);
			const toggle = '.desktop-sidebar [data-project-id="p"] .project-toggle';
			await page.click(toggle);
			expect(await page.$eval(toggle, node => node === document.activeElement && node.getAttribute("aria-expanded") === "false")).toBe(true);
			await page.keyboard.press("Enter");
			expect(await page.$eval(toggle, node => node.getAttribute("aria-expanded"))).toBe("true");
		} finally { await context.close(); }
	}, 30000);

	for (const cancel of ["Escape", "pointercancel", "lostcapture", "catalog"] as const) {
		test(`${cancel} cancels a captured pointer without reordering or leaking a click`, async () => {
			const { context, page } = await fixture();
			try {
				await startProjectPointer(page, "p", "q", "after", ".desktop-sidebar", ".project-toggle");
				await page.waitForSelector('.drop-after');
				if (cancel === "Escape") await page.keyboard.press("Escape");
				else await page.evaluate(cancel => {
					const heading = document.querySelector<HTMLElement>('.desktop-sidebar [data-project-id="p"] .project-heading')!;
					if (cancel === "pointercancel") heading.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 }));
					if (cancel === "lostcapture") heading.releasePointerCapture(1);
					if (cancel === "catalog") {
						const snapshot = window.navigationFixture.snapshot();
						window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, projects: snapshot.projects.toReversed() } });
					}
				}, cancel);
				if (cancel === "lostcapture") {
					const target = await point(page, '.desktop-sidebar [data-project-id="q"]', "after");
					await page.mouse.move(target.x, target.y + 1);
				}
				await page.waitForFunction(() => !document.querySelector('.dragging, .drop-target'));
				await page.mouse.up();
				expect(await reorderRequests(page)).toEqual([]);
				expect(await page.$eval('[data-project-id="p"] .project-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			} finally { await context.close(); }
		}, 30000);
	}

	test("the pointer can cross a target midpoint and leave the navigation without a stale drop", async () => {
		const { context, page } = await fixture();
		try {
			await threeProjects(page);
			await startProjectPointer(page, "p", "r", "before");
			await page.waitForSelector('[data-project-id="r"].drop-before');
			const after = await point(page, '.desktop-sidebar [data-project-id="r"]', "after");
			await page.mouse.move(after.x, after.y);
			await page.waitForSelector('[data-project-id="r"].drop-after');
			await page.mouse.move(500, after.y);
			await page.waitForFunction(() => !document.querySelector('.drop-target'));
			await page.mouse.up();
			expect(await reorderRequests(page)).toEqual([]);
		} finally { await context.close(); }
	}, 30000);

	test("keyboard workspace moves and new-conversation clicks remain independent of dragging", async () => {
		const { context, page } = await fixture();
		try {
			await page.focus('.desktop-sidebar [data-project-id="p"] .project-menu-trigger');
			await page.keyboard.down("Shift");
			await page.keyboard.press("F10");
			await page.keyboard.up("Shift");
			await page.waitForSelector('.context-menu');
			expect(await page.$$eval('.context-menu [role="menuitem"]', nodes => nodes.slice(0, 2).map(node => (node as HTMLButtonElement).disabled))).toEqual([true, false]);
			expect(await page.evaluate(() => document.activeElement === document.querySelector('.context-menu [role="menuitem"]:enabled'))).toBe(true);
			await page.keyboard.press("Enter");
			await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "project.reorder"));
			expect(await reorderRequests(page)).toEqual([{ ids: ["q", "p"] }]);
			const create = '.desktop-sidebar [data-project-id="p"] .project-heading > button[aria-label^="New conversation"]';
			const start = await point(page, create);
			await page.mouse.move(start.x, start.y);
			await page.mouse.down();
			await page.mouse.move(start.x, start.y + 30, { steps: 5 });
			await page.mouse.up();
			expect(await page.$('.dragging, .drop-target')).toBeNull();
			expect(await reorderRequests(page)).toHaveLength(1);
			await page.click(create);
			await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "session.create"));
			expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.create").at(-1)?.params)).toEqual({ projectId: "p" });
		} finally { await context.close(); }
	}, 30000);

	test("pending and rejected reorders retain the catalog order and can be retried", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => window.navigationFixture.holdProjectReorder(true));
			await startProjectPointer(page, "p", "q", "after");
			await page.mouse.up();
			await page.waitForSelector('.sidebar-open-project[disabled]');
			expect(await projectOrder(page)).toEqual(["p", "q"]);
			await startProjectPointer(page, "p", "q", "after");
			await page.mouse.up();
			expect(await reorderRequests(page)).toHaveLength(1);
			expect(await page.$('.dragging, .drop-target')).toBeNull();
			await page.evaluate(() => window.navigationFixture.resolveProjectReorder(false));
			await page.waitForSelector('.sidebar-open-project:not([disabled])');
			expect(await page.$eval('.main-pane .error-banner', node => node.textContent)).toContain("Reorder refused");
			expect(await projectOrder(page)).toEqual(["p", "q"]);
			await page.evaluate(() => window.navigationFixture.holdProjectReorder(false));
			await startProjectPointer(page, "p", "q", "after");
			await page.mouse.up();
			await page.waitForFunction(() => window.navigationFixture.snapshot().projects[0]?.id === "q");
			expect(await reorderRequests(page)).toHaveLength(2);
		} finally { await context.close(); }
	}, 30000);

	test("disconnect cancels an active drag and blocks subsequent gestures", async () => {
		const { context, page } = await fixture();
		try {
			await startProjectPointer(page, "p", "q", "after");
			await page.waitForSelector('.drop-after');
			await page.evaluate(() => window.navigationFixture.emit({ type: "fatal", error: "Host stopped" }));
			await page.waitForFunction(() => !document.querySelector('.dragging, .drop-target'));
			await page.mouse.up();
			await startProjectPointer(page, "p", "q", "after");
			await page.mouse.up();
			expect(await reorderRequests(page)).toEqual([]);
		} finally { await context.close(); }
	}, 30000);

	test("a narrow window hides the sidebar inert, and pinning reserves its width and still reorders", async () => {
		const { context, page } = await fixture();
		try {
			await page.setViewport({ width: 700, height: 800 });
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: false, inert: true, x: -12, width: 264 });
			expect(await page.$('.toolbar .sidebar-toggle')).not.toBeNull();
			expect(await page.$eval('.toolbar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("false");
			expect(await page.$eval('.sidebar-slot', node => node.getBoundingClientRect().width)).toBe(8);
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(0);
			await proof(page, "narrow-hidden");
			await page.click('.toolbar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$eval('.main-pane', node => {
				const box = node.getBoundingClientRect();
				return { left: box.left, width: box.width };
			})).toEqual({ left: 264, width: 436 });
			expect(await page.$$eval('.desktop-sidebar .session-title', nodes => nodes.every(node => node.getBoundingClientRect().width > 0))).toBe(true);
			await proof(page, "narrow-pinned");
			// Collapsing the sidebar mid-gesture retires the drag instead of dropping it somewhere.
			await startProjectPointer(page, "p", "q", "after");
			await page.waitForSelector('.desktop-sidebar .drop-after');
			await page.evaluate(() => document.querySelector<HTMLButtonElement>('.desktop-sidebar .sidebar-toggle')!.click());
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await page.mouse.up();
			expect(await reorderRequests(page)).toEqual([]);
			await waitForSidebarSlide(page, true);
			await page.click('.toolbar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			await startProjectPointer(page, "p", "q", "after");
			await page.mouse.up();
			await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "project.reorder"));
			expect(await reorderRequests(page)).toEqual([{ ids: ["q", "p"] }]);
		} finally { await context.close(); }
	}, 30000);

	test("hovering the leftmost 8px previews the floating sidebar without reflow and leaving hides it inert", async () => {
		const { context, page } = await fixture();
		const layout = () => page.evaluate(() => {
			const box = (selector: string) => {
				const node = document.querySelector(selector);
				if (!node) throw new Error(`Missing ${selector}`);
				const rect = node.getBoundingClientRect();
				return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
			};
			return { main: box(".main-pane"), conversation: box(".conversation"), composer: box(".composer-area") };
		});
		try {
			await page.click('.session-select[title="Newest conversation · Done"]');
			await page.waitForSelector(".conversation");
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval(".main-pane", node => node.getBoundingClientRect().left)).toBe(264);
			await proof(page, "pinned");
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: false, inert: true, x: -12, width: 264 });
			expect(await page.$eval('.toolbar .sidebar-toggle', node => [node.getAttribute("aria-label"), node.getAttribute("aria-expanded")])).toEqual(["Expand sidebar", "false"]);
			expect(await page.$eval('.sidebar-slot', node => node.getBoundingClientRect().width)).toBe(8);
			const hiddenLayout = await layout();
			expect(hiddenLayout.main.left).toBe(0);
			expect(hiddenLayout.main.width).toBe(1400);
			await proof(page, "hidden");
			// Only the leftmost 8px opens the preview.
			await page.mouse.move(10, 450);
			await settleFrames(page);
			expect((await sidebarState(page)).preview).toBe(false);
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false, x: 0, width: 264 });
			expect(await page.$eval('.sidebar-slot', node => node.getBoundingClientRect().width)).toBe(264);
			expect(await layout()).toEqual(hiddenLayout);
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => [node.getAttribute("aria-label"), node.getAttribute("aria-expanded")])).toEqual(["Pin sidebar", "true"]);
			expect(await page.$('.toolbar .sidebar-toggle')).not.toBeNull();
			await proof(page, "preview");
			await page.mouse.move(500, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]:not([data-preview])');
			await waitForSidebarSlide(page, true);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: false, inert: true, x: -12, width: 264 });
			expect(await layout()).toEqual(hiddenLayout);
			expect(await page.$eval('.sidebar-slot', node => node.getBoundingClientRect().width)).toBe(8);
		} finally { await context.close(); }
	}, 30000);

	test("a focused preview stays open and menu or resize never strands focus on an inert sidebar", async () => {
		const { context, page } = await fixture();
		const activeIsLiveToggle = () => page.evaluate(() => {
			const active = document.activeElement;
			return active instanceof HTMLElement && active.classList.contains("sidebar-toggle") && !!active.closest(".toolbar");
		});
		try {
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			// Keyboard focus inside the preview survives the pointer leaving it.
			await page.click("input.sidebar-search");
			await page.mouse.move(500, 450);
			await settleFrames(page);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false });
			expect(await page.evaluate(() => document.activeElement?.classList.contains("sidebar-search"))).toBe(true);
			const openMenu = async () => {
				await page.evaluate(() => {
					const heading = document.querySelector(".desktop-sidebar .project-heading") as HTMLElement | null;
					heading?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 240, clientY: 120 }));
				});
				await page.waitForSelector('.context-menu [role="menuitem"]');
				// Put the real pointer over the menu, outside the sidebar slot.
				const menu = await point(page, ".context-menu");
				await page.mouse.move(menu.x, menu.y);
				await settleFrames(page);
			};
			for (const reverse of [false, true]) {
				await openMenu();
				if (reverse) await page.keyboard.down("Shift");
				try {
					await page.keyboard.press("Tab");
				} finally {
					if (reverse) await page.keyboard.up("Shift");
				}
				await page.waitForFunction(() => !document.querySelector(".context-menu"));
				expect(await sidebarState(page)).toMatchObject({ preview: true, inert: false });
				expect(await page.evaluate(() => {
					const active = document.activeElement;
					return active instanceof HTMLElement && !!active.closest(".desktop-sidebar") && !active.closest("[inert]");
				})).toBe(true);
				await page.click("input.sidebar-search");
				await page.mouse.move(500, 450);
				await settleFrames(page);
			}
			// A pointer dismissal retires the preview and restores focus to a live toolbar control.
			await openMenu();
			await page.mouse.click(500, 450);
			await page.waitForFunction(() => !document.querySelector(".context-menu"));
			expect(await sidebarState(page)).toMatchObject({ preview: false, inert: true });
			expect(await activeIsLiveToggle()).toBe(true);
			// Resizing away from a focused preview cannot leave focus inside the inert sidebar.
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-preview]:not([inert])');
			await page.click("input.sidebar-search");
			await page.setViewport({ width: 700, height: 800 });
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await page.waitForFunction(() => {
				const active = document.activeElement;
				return active instanceof HTMLElement && active.classList.contains("sidebar-toggle") && !!active.closest(".toolbar");
			});
		} finally { await context.close(); }
	}, 30000);

	test("a WebKit-style null blur during a preview search result pointer activation keeps the click working", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			await page.click("input.sidebar-search");
			await page.type("input.sidebar-search", "oldest");
			await waitForWorkspaceTitles(page, "p", ["Oldest conversation"]);
			const result = '.desktop-sidebar .session-select[title="Oldest conversation · Idle"]';
			const { x, y } = await point(page, result);
			await page.mouse.move(x, y);
			await page.mouse.down();
			// WebKit drops focus to the body (relatedTarget null) before a pointer activation finishes.
			await page.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			});
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false });
			await page.mouse.up();
			await page.waitForSelector(`${result}[aria-current="page"]`);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: true, inert: false });
			expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.select").at(-1)?.params)).toEqual({ sessionId: "old" });
		} finally { await context.close(); }
	}, 30000);

	test("pinning from the toolbar or preview toggles the floating sidebar and persists the preference", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "true");
			await waitForSidebarSlide(page, true);
			await page.click('.toolbar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(264);
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(264);
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
		} finally { await context.close(); }
	}, 30000);

	test("session drags, subthreshold presses and same-boundary gestures do not reorder", async () => {
		const { context, page } = await fixture();
		try {
			const session = await point(page, '.desktop-sidebar .session-select');
			await page.mouse.move(session.x, session.y);
			await page.mouse.down();
			await page.mouse.move(session.x, session.y + 60, { steps: 6 });
			await page.mouse.up();
			const heading = await point(page, '.desktop-sidebar .project-heading h2');
			await page.mouse.move(heading.x, heading.y);
			await page.mouse.down();
			await page.mouse.move(heading.x + 3, heading.y);
			await page.mouse.up();
			await startProjectPointer(page, "p", "q", "before");
			await page.waitForSelector('.drop-before');
			await page.mouse.up();
			expect(await reorderRequests(page)).toEqual([]);
			expect(await page.evaluate(() => window.navigationFixture.requests().some(request => request.method === "session.reorder"))).toBe(false);
			expect(await page.$('[draggable="true"]')).toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("the unpinned sidebar persists across reload and keeps projects, search and conversations usable in preview", async () => {
		const { context, page } = await fixture();
		const saved = () => page.evaluate(() => localStorage.getItem("gjc.desktop.sidebar-compact"));
		try {
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "true");
			expect(await page.$('.toolbar .sidebar-toggle')).not.toBeNull();
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.closest('.desktop-sidebar')!.hasAttribute("inert"))).toBe(true);
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(0);
			await page.reload();
			await page.waitForSelector('.desktop-sidebar[data-floating][inert] .session-row');
			await waitForSidebarSlide(page, true);
			expect(await sidebarState(page)).toMatchObject({ floating: true, preview: false, inert: true, x: -12, width: 264 });
			expect(await saved()).toBe("true");
			expect(await page.$eval('.toolbar .sidebar-toggle', node => node.getAttribute("aria-label"))).toBe("Expand sidebar");
			// Hovering the left edge reveals the same full sidebar over the conversation.
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			expect(await page.$$eval('.desktop-sidebar .session-title', nodes => nodes.every(node => node.getBoundingClientRect().width > 0))).toBe(true);
			expect(await page.$$eval('.desktop-sidebar .session-state', nodes => nodes.filter(node => node.getBoundingClientRect().width > 0).length)).toBe(4);
			const newest = '.desktop-sidebar .session-select[title="Newest conversation · Done"]';
			await page.click(newest);
			await page.waitForSelector(`${newest}[aria-current="page"]`);
			expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.select").at(-1)?.params)).toEqual({ sessionId: "new" });
			// Search works while previewing, and Escape clears it before closing the preview.
			await page.click("input.sidebar-search");
			await page.type("input.sidebar-search", "oldest");
			await waitForWorkspaceTitles(page, "p", ["Oldest conversation"]);
			expect(await page.$$eval(".desktop-sidebar .project-group", nodes => nodes.map(node => (node as HTMLElement).dataset.projectId))).toEqual(["p"]);
			await page.keyboard.press("Escape");
			await waitForWorkspaceTitles(page, "p", ["Newest conversation", "Middle conversation", "Oldest conversation"]);
			expect(await page.$eval("input.sidebar-search", node => (node as HTMLInputElement).value)).toBe("");
			expect(await page.$('.desktop-sidebar[data-preview]')).not.toBeNull();
			await page.keyboard.press("Escape");
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]:not([data-preview])');
			await waitForSidebarSlide(page, true);
			expect(await page.$eval('.toolbar .sidebar-toggle', node => node === document.activeElement)).toBe(true);
			// Pinning from the preview persists the expanded preference.
			await page.mouse.move(3, 450);
			await page.waitForSelector('.desktop-sidebar[data-floating][data-preview]:not([inert])');
			await waitForSidebarSlide(page, false);
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(264);
			await page.reload();
			await page.waitForSelector('.desktop-sidebar:not([data-floating]) .session-row');
			await waitForSidebarSlide(page, false);
			expect(await sidebarState(page)).toMatchObject({ floating: false, preview: false, inert: false, x: 0, width: 264 });
			expect(await saved()).toBe("false");
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("narrow auto-hide is transient and never rewrites the saved sidebar preference", async () => {
		const { context, page } = await fixture();
		const floating = () => page.evaluate(() => document.querySelector('.desktop-sidebar')!.hasAttribute("data-floating"));
		const inert = () => page.evaluate(() => document.querySelector('.desktop-sidebar')!.hasAttribute("inert"));
		const saved = () => page.evaluate(() => localStorage.getItem("gjc.desktop.sidebar-compact"));
		try {
			expect(await floating()).toBe(false);
			expect(await inert()).toBe(false);
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "false");
			await page.setViewport({ width: 700, height: 800 });
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await waitForSidebarSlide(page, true);
			expect(await page.$('.toolbar .sidebar-toggle')).not.toBeNull();
			await page.click('.toolbar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			expect(await inert()).toBe(false);
			expect(await page.$('.toolbar .sidebar-toggle')).toBeNull();
			expect(await page.$eval('.desktop-sidebar .sidebar-toggle', node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.$eval('.main-pane', node => node.getBoundingClientRect().left)).toBe(264);
			expect(await saved()).toBe("false");
			// Narrowing again starts hidden; widening restores the saved pinned sidebar.
			await page.setViewport({ width: 1400, height: 900 });
			await page.setViewport({ width: 700, height: 800 });
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await page.setViewport({ width: 1400, height: 900 });
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			// A saved unpinned preference survives pinning in a narrow window.
			await page.click('.desktop-sidebar .sidebar-toggle');
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			await page.waitForFunction(() => localStorage.getItem("gjc.desktop.sidebar-compact") === "true");
			expect(await saved()).toBe("true");
			await page.setViewport({ width: 700, height: 800 });
			await waitForSidebarSlide(page, true);
			await page.click('.toolbar .sidebar-toggle');
			await page.waitForFunction(() => !document.querySelector('.desktop-sidebar[data-floating]'));
			await waitForSidebarSlide(page, false);
			expect(await saved()).toBe("true");
			await page.setViewport({ width: 1400, height: 900 });
			await page.waitForSelector('.desktop-sidebar[data-floating][inert]');
			expect(await floating()).toBe(true);
			expect(await inert()).toBe(true);
		} finally { await context.close(); }
	}, 30000);

	test("puts new conversations first without shuffling the list on status updates", async () => {
		const { context, page } = await fixture();
		try {
			const titles = () => page.$$eval('.project-group:first-child .session-title', nodes => nodes.map(node => node.textContent));
			expect(await titles()).toEqual(["Newest conversation", "Middle conversation", "Oldest conversation"]);
			await page.evaluate(() => {
				const old = window.navigationFixture.snapshot().sessions[0]!;
				window.navigationFixture.emit({ type: "session", session: { ...old, status: "running" } });
			});
			expect(await titles()).toEqual(["Newest conversation", "Middle conversation", "Oldest conversation"]);
			await page.evaluate(() => {
				const old = window.navigationFixture.snapshot().sessions[0]!;
				window.navigationFixture.emit({ type: "session", session: { ...old, id: "latest", title: "Just created" } });
			});
			await page.waitForFunction(() => document.querySelector('.project-group:first-child .session-title')?.textContent === "Just created");
			expect(await titles()).toEqual(["Just created", "Newest conversation", "Middle conversation", "Oldest conversation"]);
			await page.click('.project-group:first-child .session-select', { button: "right" });
			await page.waitForSelector('.context-menu');
			expect(await page.$eval('.context-menu', node => node.textContent)).not.toContain("Move conversation");
		} finally { await context.close(); }
	}, 30000);

	test("running loader turns unless reduced motion is requested", async () => {
		const { context, page } = await fixture();
		const loader = '.session-select[title="Middle conversation · Working"] .session-state.running svg circle';
		try {
			await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
			await page.waitForSelector(loader);
			await page.waitForFunction(selector => {
				const node = document.querySelector(selector);
				return node !== null && getComputedStyle(node).animationName === "session-progress";
			}, { polling: "raf", timeout: 2000 }, loader);
			const running = await page.$eval(loader, node => {
				const style = getComputedStyle(node);
				const animation = node.getAnimations().find(animation =>
					(animation as CSSAnimation).animationName === "session-progress",
				) as CSSAnimation | undefined;
				const duration = style.animationDuration;
				return {
					animationName: style.animationName,
					durationMs: duration.endsWith("ms") ? Number.parseFloat(duration) : Number.parseFloat(duration) * 1000,
					timing: style.animationTimingFunction,
					iterations: style.animationIterationCount,
					playState: animation?.playState ?? null,
					transform: style.transform,
					offset: style.strokeDashoffset,
				};
			});
			expect(running).toMatchObject({
				animationName: "session-progress",
				durationMs: 900,
				timing: "linear",
				iterations: "infinite",
				playState: "running",
			});
			expect(running.transform).toBe("none");
			// The running loader is the only endless animation, so layout settling must ignore just it.
			await waitForAnimations(page);
			await page.waitForFunction(({ loader, offset }) => {
				const node = document.querySelector(loader);
				return node !== null && getComputedStyle(node).strokeDashoffset !== offset;
			}, { polling: "raf", timeout: 2000 }, { loader, offset: running.offset });

			await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
			await page.waitForFunction(selector => {
				const node = document.querySelector(selector);
				return node !== null
					&& getComputedStyle(node).animationName === "none"
					&& node.getAnimations().length === 0;
			}, { polling: "raf" }, loader);
			const reduced = await page.$eval(loader, node => ({
				animationName: getComputedStyle(node).animationName,
				animations: node.getAnimations().length,
				offset: getComputedStyle(node).strokeDashoffset,
			}));
			expect(reduced).toMatchObject({ animationName: "none", animations: 0 });
			await Bun.sleep(120);
			expect(await page.$eval(loader, node => getComputedStyle(node).strokeDashoffset)).toBe(reduced.offset);
			expect(await page.$(".session-state.running")).not.toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("paginates newest first and retains a selected older conversation", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const template = snapshot.sessions[0]!;
				const sessions = Array.from({ length: 12 }, (_, i) => ({ ...template, id: `s${i}`, title: `Conversation ${i}` }));
				window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
			});
			await page.waitForFunction(() => document.querySelector('.session-title')?.textContent === "Conversation 11");
			const titles = () => page.$$eval('.project-group:first-child .session-title', nodes => nodes.map(node => node.textContent));
			expect(await titles()).toEqual([11, 10, 9, 8, 7].map(i => `Conversation ${i}`));
			await page.click('.show-more');
			expect(await titles()).toHaveLength(10);
			await page.click('.show-more');
			expect(await titles()).toHaveLength(12);
			await page.click('.session-select[title="Conversation 0 · Idle"]');
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				window.navigationFixture.emit({ type: "session", session: { ...snapshot.sessions[0]!, id: "s12", title: "Conversation 12" } });
			});
			await page.waitForFunction(() => document.querySelector('.session-title')?.textContent === "Conversation 12");
			expect(await titles()).toHaveLength(13);
			expect(await page.$('.session-select[title="Conversation 0 · Idle"][aria-current="page"]')).not.toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("show more advances past the effective page expanded by a selected older row", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = Array.from({ length: 12 }, (_, i) => ({ ...snapshot.sessions[0]!, id: `s${i}`, title: `Conversation ${i}` }));
				window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
			});
			await page.waitForFunction(() => document.querySelector('.session-title')?.textContent === "Conversation 11");
			await page.click('.session-select[title="Conversation 7 · Idle"]');
			await page.evaluate(() => {
				const template = window.navigationFixture.snapshot().sessions[0]!;
				for (let i = 12; i < 17; i++) window.navigationFixture.emit({ type: "session", session: { ...template, id: `s${i}`, title: `Conversation ${i}` } });
			});
			await page.waitForFunction(() => document.querySelectorAll('.session-row').length === 10);
			await page.click('.show-more');
			await page.waitForFunction(() => document.querySelectorAll('.session-row').length === 15);
			expect(await page.$('.session-select[title="Conversation 7 · Idle"][aria-current="page"]')).not.toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("selecting the sixth of six conversations keeps the explicit collapse action", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = Array.from({ length: 6 }, (_, i) => ({ ...snapshot.sessions[0]!, id: `s${i}`, title: `Conversation ${i}` }));
				window.navigationFixture.emit({ type: 'snapshot', snapshot: { ...snapshot, sessions } });
			});
			await page.waitForSelector('.show-more[aria-label="Show 1 more"]');
			await page.click('.show-more');
			const last = '.session-select[title="Conversation 0 · Idle"]';
			await page.click(last);
			await page.waitForSelector(`${last}[aria-current="page"]`);
			await page.click('.show-less');
			await page.waitForSelector('.show-less', { hidden: true });
			expect(await page.$(`${last}[aria-current="page"]`)).not.toBeNull();
			await page.click('.session-select[title="Conversation 5 · Idle"]');
			await page.waitForSelector('.show-more[aria-label="Show 1 more"]');
			expect(await page.$(last)).toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("show less resets the page from intermediate and final pages while keeping the selected row", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = Array.from({ length: 12 }, (_, i) => ({ ...snapshot.sessions[0]!, id: `s${i}`, title: `Conversation ${i}` }));
				window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
			});
			await page.waitForFunction(() => document.querySelector('.session-title')?.textContent === "Conversation 11");
			const group = '.project-group:first-child';
			const state = () => page.$eval(group, section => ({
				titles: [...section.querySelectorAll('.session-title')].map(node => node.textContent),
				more: section.querySelector('.show-more')?.getAttribute('aria-label') ?? null,
				less: section.querySelector('.show-less')?.getAttribute('aria-label') ?? null,
				lessText: section.querySelector('.show-less')?.textContent?.trim() ?? null,
				order: [...section.querySelectorAll('.show-more, .show-less')].map(node => node.classList.contains('show-more') ? 'more' : 'less'),
			}));
			const rows = (count: number) => page.waitForFunction(
				(selector, expected) => document.querySelectorAll(`${selector} .session-row`).length === expected,
				{},
				group,
				count,
			);
			const firstPage = [11, 10, 9, 8, 7].map(i => `Conversation ${i}`);

			// The initial page has nothing to fold back.
			expect(await state()).toEqual({ titles: firstPage, more: "Show 5 more", less: null, lessText: null, order: ["more"] });

			// Intermediate page: both controls, more before less; Show less returns to the first page.
			await page.click(`${group} .show-more`);
			await rows(10);
			expect(await state()).toMatchObject({ more: "Show 2 more", less: "Show less", lessText: "Show less", order: ["more", "less"] });
			await page.click(`${group} .show-less`);
			await rows(5);
			expect(await state()).toEqual({ titles: firstPage, more: "Show 5 more", less: null, lessText: null, order: ["more"] });

			// Show more pages again from the reset size, through to the final page.
			await page.click(`${group} .show-more`);
			await rows(10);
			await page.click(`${group} .show-more`);
			await rows(12);
			// Final page: Show more is spent but Show less remains.
			expect(await state()).toMatchObject({ more: null, less: "Show less", order: ["less"] });

			// Select a conversation from the hidden tail, then collapse from the final page.
			await page.click(`${group} .session-select[title="Conversation 3 · Idle"]`);
			await page.waitForSelector('.session-select[title="Conversation 3 · Idle"][aria-current="page"]');
			await page.click(`${group} .show-less`);
			await rows(6);
			// Only the selected row stays pinned beyond the first page.
			expect(await state()).toEqual({
				titles: [...firstPage, 'Conversation 3'],
				more: "Show 5 more",
				less: null,
				lessText: null,
				order: ["more"],
			});
			expect(await page.$('.session-select[title="Conversation 3 · Idle"][aria-current="page"]')).not.toBeNull();

			// A pinned row does not consume one of the five newly revealed conversations.
			await page.click(`${group} .show-more`);
			await rows(11);
			expect(await state()).toMatchObject({ more: 'Show 1 more', less: 'Show less' });
			await page.focus(`${group} .show-more`);
			await page.keyboard.press('Enter');
			await rows(12);
			expect(await page.evaluate(() => document.activeElement?.classList.contains('show-less'))).toBe(true);
			await page.click(`${group} .session-select[title="Conversation 0 · Idle"]`);
			await page.waitForSelector('.session-select[title="Conversation 0 · Idle"][aria-current="page"]');
			await page.focus(`${group} .show-less`);
			await page.keyboard.press('Enter');
			await rows(6);
			expect(await state()).toMatchObject({ titles: [...firstPage, 'Conversation 0'], more: 'Show 5 more', less: null });
			expect(await page.evaluate(() => document.activeElement?.classList.contains('show-more'))).toBe(true);
		} finally { await context.close(); }
	}, 30000);

	test("each workspace lists starred conversations first, then the most recent activity, ties in reverse stored order", async () => {
		const { context, page } = await fixture();
		try {
			await seedActivity(page, [
				{ id: "a", at: 100 },
				{ id: "b", at: 300 },
				{ id: "c", at: 200, starred: true },
				{ id: "d", at: 300 },
				{ id: "e", at: null },
				{ id: "x", at: 50, projectId: "q" },
				{ id: "y", at: 10, projectId: "q", starred: true },
				{ id: "w", at: null, projectId: "q", starred: true },
				{ id: "z", at: null, projectId: "q" },
			]);
			// d and b share a time: the later-stored d comes first. A legacy row without a time goes last.
			await waitForWorkspaceTitles(page, "p", ["c", "d", "b", "a", "e"]);
			// Each workspace sorts on its own; starred rows order by activity among themselves.
			await waitForWorkspaceTitles(page, "q", ["y", "w", "x", "z"]);

			// New activity moves a conversation up, but never above a starred one.
			await updateSession(page, "a", { lastActivityAt: 400 });
			await waitForWorkspaceTitles(page, "p", ["c", "a", "d", "b", "e"]);
			// Starring lifts even a row without a time; unstarring returns a row to its activity place.
			await updateSession(page, "e", { starred: true });
			await waitForWorkspaceTitles(page, "p", ["c", "e", "a", "d", "b"]);
			await updateSession(page, "c", { starred: false });
			await waitForWorkspaceTitles(page, "p", ["e", "a", "d", "b", "c"]);
			await waitForWorkspaceTitles(page, "q", ["y", "w", "x", "z"]);
			// Display order only: the catalog keeps its stored order and no reorder is asked of the Host.
			expect(await page.evaluate(() => window.navigationFixture.snapshot().sessions.map(item => item.id))).toEqual(["a", "b", "c", "d", "e", "x", "y", "w", "z"]);
			expect(await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method.includes("reorder") || request.method.includes("move")).length)).toBe(0);
		} finally { await context.close(); }
	}, 30000);

	test("a selected old conversation stays listed and selected while external activity reorders the list", async () => {
		const { context, page } = await fixture();
		try {
			await seedActivity(page, twelveByActivity());
			await waitForWorkspaceTitles(page, "p", ["s11", "s10", "s9", "s8", "s7"]);
			await page.click('.desktop-sidebar [data-project-id="p"] .show-more');
			await page.click('.desktop-sidebar [data-project-id="p"] .show-more');
			const oldest = '.session-select[title="s0 · Idle"]';
			await page.click(oldest);
			await page.waitForSelector(`${oldest}[aria-current="page"]`);
			await page.click('.desktop-sidebar [data-project-id="p"] .show-less');
			await page.waitForSelector('.desktop-sidebar [data-project-id="p"] .show-less', { hidden: true });
			const selects = () => page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.select").length);
			const selectsBefore = await selects();

			// A terminal works in other conversations and the catalog refresh carries their new times.
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = snapshot.sessions.map(item => (item.id === "s5" ? { ...item, lastActivityAt: 50_000 } : { ...item }));
				sessions.push({ ...sessions[0]!, id: "t", title: "t", lastActivityAt: 60_000 });
				window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
			});
			await page.waitForFunction(() => document.querySelector('.desktop-sidebar [data-project-id="p"] .session-title')?.textContent === "t");
			expect((await workspaceTitles(page, "p")).slice(0, 3)).toEqual(["t", "s5", "s11"]);
			expect(await page.$(`${oldest}[aria-current="page"]`)).not.toBeNull();

			// The selected conversation itself is used elsewhere: it rises to the top and stays selected.
			await page.evaluate(() => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = snapshot.sessions.map(item => (item.id === "s0" ? { ...item, lastActivityAt: 70_000 } : item));
				window.navigationFixture.emit({ type: "snapshot", snapshot: { ...snapshot, sessions } });
			});
			await waitForWorkspaceTitles(page, "p", ["s0", "t", "s5", "s11", "s10"]);
			expect(await page.$(`${oldest}[aria-current="page"]`)).not.toBeNull();
			expect(await page.$$eval('.session-select[aria-current="page"]', nodes => nodes.length)).toBe(1);
			// Reordering is display only: it never re-opens the conversation.
			expect(await selects()).toBe(selectsBefore);
		} finally { await context.close(); }
	}, 30000);

	test("streaming and status-only frames never reorder the list", async () => {
		const { context, page } = await fixture();
		try {
			await seedActivity(page, [
				{ id: "a", at: 1000 },
				{ id: "b", at: 3000 },
				{ id: "c", at: 2000 },
				{ id: "d", at: null },
			]);
			const order = ["b", "c", "a", "d"];
			await waitForWorkspaceTitles(page, "p", order);
			await page.click('.session-select[title="c · Idle"]');
			await page.waitForSelector('.session-select[title="c · Idle"][aria-current="page"]');

			for (const id of ["a", "d"]) {
				await updateSession(page, id, { status: "running" });
				await page.waitForSelector(`.session-select[title="${id} · Working"]`);
				expect(await workspaceTitles(page, "p")).toEqual(order);
				// Streamed message frames keep the stored activity time, so they leave the row in place.
				for (let i = 0; i < 3; i++) {
					await page.evaluate((id, i) => {
						const current = window.navigationFixture.snapshot().sessions.find(item => item.id === id)!;
						window.navigationFixture.emit({ type: "session", session: {
							...current,
							messages: [...current.messages, { id: `${id}-stream-${i}`, entryId: `${id}-stream-${i}`, role: "user", text: `Streamed ${i}` }],
						} });
					}, id, i);
					expect(await workspaceTitles(page, "p")).toEqual(order);
				}
				await updateSession(page, id, { status: "done" });
				await page.waitForSelector(`.session-select[title="${id} · Done"]`);
				expect(await workspaceTitles(page, "p")).toEqual(order);
			}
			// The selected conversation's own status changes do not move it either.
			await updateSession(page, "c", { status: "waiting" });
			await page.waitForSelector('.session-select[title="c · Needs input"][aria-current="page"]');
			expect(await workspaceTitles(page, "p")).toEqual(order);
		} finally { await context.close(); }
	}, 30000);

	test("Show more and Show less keep their counts when activity reorders a collapsed or expanded workspace", async () => {
		const { context, page } = await fixture();
		try {
			const group = '.desktop-sidebar [data-project-id="p"]';
			await seedActivity(page, twelveByActivity());
			await waitForWorkspaceTitles(page, "p", ["s11", "s10", "s9", "s8", "s7"]);
			expect(await pagingControls(page, "p")).toEqual({ more: "Show 5 more", less: false });

			// Collapsed: a hidden conversation's activity brings it into the first page and pushes the fifth out.
			await updateSession(page, "s2", { lastActivityAt: 20_000 });
			await waitForWorkspaceTitles(page, "p", ["s2", "s11", "s10", "s9", "s8"]);
			expect(await pagingControls(page, "p")).toEqual({ more: "Show 5 more", less: false });

			// Expanded to the final page: reordering keeps every row and the collapse action.
			await page.click(`${group} .show-more`);
			await page.waitForFunction(group => document.querySelectorAll(`${group} .session-row`).length === 10, {}, group);
			await page.click(`${group} .show-more`);
			await page.waitForFunction(group => document.querySelectorAll(`${group} .session-row`).length === 12, {}, group);
			expect(await pagingControls(page, "p")).toEqual({ more: null, less: true });
			await updateSession(page, "s0", { lastActivityAt: 30_000 });
			await waitForWorkspaceTitles(page, "p", ["s0", "s2", "s11", "s10", "s9", "s8", "s7", "s6", "s5", "s4", "s3", "s1"]);
			expect(await pagingControls(page, "p")).toEqual({ more: null, less: true });

			// Show less collapses to the first page of the new order.
			await page.click(`${group} .show-less`);
			await waitForWorkspaceTitles(page, "p", ["s0", "s2", "s11", "s10", "s9"]);
			expect(await pagingControls(page, "p")).toEqual({ more: "Show 5 more", less: false });
		} finally { await context.close(); }
	}, 30000);

	test("search shows every matching conversation or workspace and clearing restores the paged list", async () => {
		const { context, page } = await fixture();
		try {
			await threeProjects(page);
			await seedActivity(page, [
				{ id: "l0", title: "Login flow draft", at: 1000 },
				...[1, 2, 3, 4, 5].map(i => ({ id: `n${i}`, title: `Notes ${i}`, at: (i + 1) * 1000 })),
				{ id: "l1", title: "Fix login bug", at: 7000 },
				{ id: "k", title: "다른 대화", at: 100, projectId: "q" },
			]);
			const firstPage = ["Fix login bug", "Notes 5", "Notes 4", "Notes 3", "Notes 2"];
			await waitForWorkspaceTitles(page, "p", firstPage);
			const workspaces = () => page.$$eval(".desktop-sidebar .project-group", nodes => nodes.map(node => (node as HTMLElement).dataset.projectId));
			const search = async (text: string) => {
				await page.click("input.sidebar-search", { clickCount: 3 });
				await page.keyboard.press("Backspace");
				if (text) await page.type("input.sidebar-search", text);
			};
			expect(await page.$eval("input.sidebar-search", node => node.getAttribute("aria-label"))).toBe("Search conversations");

			// Title matches ignore case and paging: the row hidden past the first page is listed too.
			await search("LOGIN");
			await waitForWorkspaceTitles(page, "p", ["Fix login bug", "Login flow draft"]);
			expect(await workspaces()).toEqual(["p"]);
			expect(await pagingControls(page, "p")).toEqual({ more: null, less: false });

			// A workspace name match lists all of its conversations.
			await search("한글");
			await waitForWorkspaceTitles(page, "q", ["다른 대화"]);
			expect(await workspaces()).toEqual(["q"]);

			await search("no such words");
			await page.waitForSelector("p.sidebar-search-empty");
			expect(await page.$eval("p.sidebar-search-empty", node => [node.getAttribute("role"), node.textContent?.trim()])).toEqual(["status", "No matching conversations"]);
			expect(await workspaces()).toEqual([]);

			// Clearing returns the unfiltered list with its paging untouched.
			await search("");
			await waitForWorkspaceTitles(page, "p", firstPage);
			expect(await workspaces()).toEqual(["p", "q", "r"]);
			expect(await pagingControls(page, "p")).toEqual({ more: "Show 2 more", less: false });
			expect(await page.$("p.sidebar-search-empty")).toBeNull();

			// An expanded workspace is still expanded after a search is cleared.
			await page.click('.desktop-sidebar [data-project-id="p"] .show-more');
			await waitForWorkspaceTitles(page, "p", [...firstPage, "Notes 1", "Login flow draft"]);
			await search("notes 3");
			await waitForWorkspaceTitles(page, "p", ["Notes 3"]);
			await search("");
			await waitForWorkspaceTitles(page, "p", [...firstPage, "Notes 1", "Login flow draft"]);
			expect(await pagingControls(page, "p")).toEqual({ more: null, less: true });
		} finally { await context.close(); }
	}, 30000);

	test("the empty conversation pane starts a conversation in an empty workspace", async () => {
		const { context, page } = await fixture();
		try {
			await threeProjects(page);
			await page.waitForSelector("button.empty-new-conversation");
			expect(await page.$eval(".main-pane .empty h2", node => node.textContent)).toBe("Select a conversation or start a new one");
			expect(await page.$$eval("button.empty-new-conversation", nodes => nodes.map(node => node.textContent?.trim()))).toEqual([
				"New conversation in pandas",
				"New conversation in 한글 프로젝트",
				"New conversation in Third workspace",
			]);
			const third = async () => {
				return page.evaluateHandle(() => {
					const button = [...document.querySelectorAll<HTMLButtonElement>("button.empty-new-conversation")]
						.find(node => node.textContent?.trim() === "New conversation in Third workspace");
					if (!button) throw new Error("Missing empty-workspace button");
					return button;
				});
			};
			expect(await page.$$('.desktop-sidebar [data-project-id="r"] .session-row')).toHaveLength(0);
			await holdRequest(page, "session.create");
			await (await third()).evaluate(node => node.click());
			const request = await heldRequest(page, "session.create");
			expect(request.params).toEqual({ projectId: "r" });
			// While that creation is pending, the same workspace cannot start a second one.
			expect(await (await third()).evaluate(node => node.disabled)).toBe(true);
			await page.evaluate(id => {
				const created = { ...window.navigationFixture.snapshot().sessions[0]!, id: "fresh", title: "Fresh start", projectId: "r" };
				window.navigationFixture.emit({ type: "session", session: created });
				window.navigationFixture.emit({ type: "response", id, ok: true, result: created });
			}, request.id);
			await page.waitForSelector('.desktop-sidebar [data-project-id="r"] .session-select[title="Fresh start · Idle"][aria-current="page"]');
			await page.waitForFunction(() => window.navigationFixture.requests().some(request => request.method === "session.select" && request.params.sessionId === "fresh"));
		} finally { await context.close(); }
	}, 30000);

	test("focus inside the spacing window coalesces into one trailing look, and focus during a look queues exactly one more", async () => {
		const { context, page } = await fixture();
		try {
			const looks = () => page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "bootstrap").length);
			const focusAfter = (ms: number) => page.evaluate(ms => {
				const scoped = window as unknown as { advanceClock?: (ms: number) => void };
				if (!scoped.advanceClock) {
					const now = Date.now.bind(Date);
					let offset = 0;
					Date.now = () => now() + offset;
					scoped.advanceClock = by => { offset += by; };
				}
				scoped.advanceClock(ms);
				window.dispatchEvent(new Event("focus"));
			}, ms);
			const settle = (ms = 50) => page.evaluate(ms => new Promise(resolve => setTimeout(resolve, ms)), ms);
			expect(await looks()).toBe(1);
			// A burst of focuses right after connecting is answered by one trailing look, not dropped.
			for (let i = 0; i < 3; i++) await focusAfter(0);
			await settle();
			expect(await looks()).toBe(1);
			await page.waitForFunction(() => window.navigationFixture.requests().filter(request => request.method === "bootstrap").length === 2, { polling: 50, timeout: 10_000 });
			await settle(500);
			expect(await looks()).toBe(2);

			// Focuses during an unanswered look queue a single follow-up that starts once it answers.
			await holdRequest(page, "bootstrap");
			await focusAfter(6_000);
			const held = await heldRequest(page, "bootstrap", 3);
			for (let i = 0; i < 3; i++) await focusAfter(60_000);
			await settle();
			expect(await looks()).toBe(3);
			await page.evaluate(id => window.navigationFixture.emit({ type: "response", id, ok: true, result: window.navigationFixture.snapshot() }), held.id);
			await heldRequest(page, "bootstrap", 4);
			await settle(500);
			expect(await looks()).toBe(4);
		} finally { await context.close(); }
	}, 30000);

	test("centers the connection state instead of flashing the conversation empty state", async () => {
		const { context, page } = await fixture(true);
		try {
			await page.waitForSelector(".connection-state");
			expect(await page.$eval(".connection-state", node => node.textContent?.trim())).toBe("Connecting to the host…");
			expect(await page.$(".main-pane > p[role=status]")).toBeNull();
			expect(await page.$(".main-pane .empty h2")).toBeNull();
			const centered = await page.$eval(".connection-state", node => {
				const box = node.getBoundingClientRect();
				const pane = node.closest(".main-pane")!.getBoundingClientRect();
				return { x: Math.abs((box.left + box.right - pane.left - pane.right) / 2), y: (box.top + box.bottom) / 2 - pane.top, height: pane.height };
			});
			expect(centered.x).toBeLessThan(2);
			expect(centered.y).toBeGreaterThan(centered.height * 0.4);
			expect(centered.y).toBeLessThan(centered.height * 0.65);
			await page.evaluate(() => window.navigationFixture.connect());
			await page.waitForSelector(".session-row");
			await page.waitForFunction(() => !document.querySelector(".connection-state"));
			expect(await page.$eval(".main-pane .empty h2", node => node.textContent)).toBe("Select a conversation or start a new one");
		} finally { await context.close(); }
	}, 30000);

	test("window focus asks the Host to look for new conversations, spaced and one look at a time", async () => {
		const { context, page } = await fixture();
		try {
			const looks = () => page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "bootstrap").length);
			const focusAfter = (ms: number) => page.evaluate(ms => {
				const scoped = window as unknown as { advanceClock?: (ms: number) => void };
				if (!scoped.advanceClock) {
					const now = Date.now.bind(Date);
					let offset = 0;
					Date.now = () => now() + offset;
					scoped.advanceClock = by => { offset += by; };
				}
				scoped.advanceClock(ms);
				window.dispatchEvent(new Event("focus"));
			}, ms);
			const settle = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
			expect(await looks()).toBe(1);
			// The connection just bootstrapped; an immediate focus has nothing new to find.
			await focusAfter(0);
			await settle();
			expect(await looks()).toBe(1);
			await focusAfter(6_000);
			await page.waitForFunction(() => window.navigationFixture.requests().filter(request => request.method === "bootstrap").length === 2);
			await focusAfter(1_000);
			await settle();
			expect(await looks()).toBe(2);
			// A look that has not answered yet blocks the next one, however long it takes.
			await holdRequest(page, "bootstrap");
			await focusAfter(6_000);
			await heldRequest(page, "bootstrap", 3);
			await focusAfter(60_000);
			await settle();
			expect(await looks()).toBe(3);
		} finally { await context.close(); }
	}, 30000);

	test("window focus does not ask a disconnected Host for anything", async () => {
		const { context, page } = await fixture();
		try {
			await page.evaluate(() => window.navigationFixture.emit({ type: "fatal", error: "Host stopped" }));
			await page.waitForSelector(".main-pane .error-banner");
			const before = await page.evaluate(() => window.navigationFixture.requests().length);
			await page.evaluate(() => {
				const now = Date.now.bind(Date);
				Date.now = () => now() + 60_000;
				window.dispatchEvent(new Event("focus"));
			});
			await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
			expect(await page.evaluate(() => window.navigationFixture.requests().length)).toBe(before);
		} finally { await context.close(); }
	}, 30000);

	test("keeps a failed connection visible as an error, not a permanent spinner", async () => {
		const { context, page } = await fixture(true);
		try {
			await page.evaluate(() => window.navigationFixture.emit({ type: "fatal", error: "Host stopped" }));
			await page.waitForSelector(".main-pane .error-banner");
			expect(await page.$eval(".main-pane .error-banner", node => node.textContent)).toContain("Host stopped");
			expect(await page.$(".connection-state")).toBeNull();
		} finally { await context.close(); }
	}, 30000);
	test("Release keeps the composer closed until Reconnect restores the draft", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.session-select[title="Oldest conversation · Idle"]');
			await page.waitForSelector(".composer textarea:not([disabled])");
			await page.type(".composer textarea", "kept while released");
			await conversationAction(page, "Release");
			await page.waitForSelector('.connection-notice[data-state="released"]');
			expect(await page.$(".composer textarea")).toBeNull();
			expect(await page.$eval(".connection-notice", node => node.textContent)).toContain("Session released");
			expect(await page.$$eval(".connection-notice [data-action]", nodes => nodes.map(node => node.textContent?.trim()))).toEqual(["Reconnect", "Keep released"]);
			// A terminal continues from the latest message, not from an earlier version the app may show.
			expect(await page.$eval(".connection-notice", node => node.textContent)).toContain("from its latest message");
			expect(await page.$eval(".toolbar .connection-badge", node => node.textContent)).toBe("Released");
			expect(await page.$eval('.session-select[aria-current="page"]', node => node.getAttribute("aria-label"))).toBe(
				"Oldest conversation · Idle · released from the app",
			);
			// A read-only conversation offers only what works without the app's writer.
			expect(await page.$eval('button[aria-label="Review changes"]', node => (node as HTMLButtonElement).disabled)).toBe(true);
			await page.click('button[aria-label="Conversation actions menu"]');
			await page.waitForSelector('dialog[open] [aria-label="Conversation actions"]');
			expect(await page.$$eval('[aria-label="Conversation actions"] button', nodes => nodes.map(node => node.textContent?.trim()))).toEqual(["Delete conversation"]);
			await page.keyboard.press("Escape");
			await page.click('.connection-notice [data-action="continue"]');
			const continued = await heldRequest(page, "session.continue");
			expect(continued.params).toEqual({ sessionId: "old" });
			await page.waitForSelector(".composer textarea");
			expect(await page.$eval(".composer textarea", node => (node as HTMLTextAreaElement).value)).toBe("kept while released");
			expect(await page.$(".toolbar .connection-badge")).toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("Release during a turn asks first and stops it only when confirmed", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.session-select[title="Middle conversation · Working"]');
			await page.waitForSelector(".composer textarea");
			await conversationAction(page, "Release");
			await page.waitForSelector(".release-confirmation");
			expect(await page.$eval("dialog[open]", node => node.textContent)).toContain("Release while it is working?");
			expect(await page.$eval(".release-confirmation", node => node.textContent)).toContain("stops the current turn");
			expect((await page.evaluate(() => window.navigationFixture.requests().filter(request => request.method === "session.release"))).map(request => request.params)).toEqual([{ sessionId: "middle" }]);
			await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>(".release-confirmation button")].find(button => button.textContent === "Stop and release")?.click());
			const confirmed = await heldRequest(page, "session.release", 2);
			expect(confirmed.params).toEqual({ sessionId: "middle", confirm: true });
			await page.waitForSelector(".connection-notice");
			await page.waitForSelector(".release-confirmation", { hidden: true });
		} finally { await context.close(); }
	}, 30000);

	test("in the minimum window at 20 px text, a long title and the held notice keep Fork in view", async () => {
		const { context, page } = await fixture();
		try {
			await page.setViewport({ width: 720, height: 520 });
			await page.waitForSelector('.session-title', { visible: true });
			await page.waitForSelector('.project-heading button[aria-label^="New conversation"]', { visible: true });
			await page.click('.session-select[title="Oldest conversation · Idle"]');
			await page.waitForSelector(".composer textarea");
			await page.evaluate(() => document.documentElement.style.setProperty("--text-size", "20px"));
			// The reviewed case was a title that wraps to about six lines in the header. How many
			// characters that takes depends on the installed fonts (Hangul metrics differ between
			// macOS and Linux), so grow the title until it wraps that far instead of fixing its length.
			const titleLines = () =>
				page.evaluate(() => {
					const title = document.querySelector(".toolbar-title h1")!;
					return Math.round(title.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(title).lineHeight));
				});
			let lines = 0;
			for (let repeat = 3; repeat <= 12 && lines < 6; repeat++) {
				await page.evaluate(repeat => {
					const session = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
					window.navigationFixture.emit({
						type: "session",
						session: {
							...session,
							title: "터미널에서 이어서 작업한 아주 긴 대화 제목이 좁은 창에서도 몇 줄에 걸쳐 줄바꿈되는지 확인하는 제목입니다 ".repeat(repeat).trim(),
							controlGeneration: null,
							connection: { state: "held", holder: { surface: "terminal", pid: 4242 } },
						},
					});
				}, repeat);
				await page.waitForSelector(".connection-notice");
				await page.waitForFunction(
					repeat => document.querySelector(".toolbar-title h1")?.textContent?.length === "터미널에서 이어서 작업한 아주 긴 대화 제목이 좁은 창에서도 몇 줄에 걸쳐 줄바꿈되는지 확인하는 제목입니다 ".repeat(repeat).trim().length,
					{},
					repeat,
				);
				lines = await titleLines();
			}
			const placement = await page.evaluate(() => {
				const button = document.querySelector<HTMLButtonElement>('.connection-notice [data-action="fork"]')!;
				const box = button.getBoundingClientRect();
				const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
				return {
					inView: box.top >= 0 && box.bottom <= window.innerHeight,
					unobstructed: hit === button || button.contains(hit),
					titleLines: Math.round(
						document.querySelector(".toolbar-title h1")!.getBoundingClientRect().height /
							Number.parseFloat(getComputedStyle(document.querySelector(".toolbar-title h1")!).lineHeight),
					),
				};
			});
			expect(placement.titleLines).toBeGreaterThanOrEqual(6);
			expect({ inView: placement.inView, unobstructed: placement.unobstructed }).toEqual({ inView: true, unobstructed: true });
		} finally { await context.close(); }
	}, 30000);

	test("a conversation another process holds asks what to do, then is taken back once its holder lets go", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.session-select[title="Oldest conversation · Idle"]');
			await page.waitForSelector(".composer textarea");
			await page.evaluate(() => {
				const session = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				window.navigationFixture.emit({ type: "session", session: { ...session, controlGeneration: null, connection: { state: "held", holder: { surface: "terminal", pid: 4242 } } } });
			});
			await page.waitForSelector('.connection-notice[data-state="held"]');
			expect(await page.$eval(".connection-notice", node => node.textContent)).toContain("This conversation is open in another process");
			// The app names the holder as the terminal's warning does.
			expect(await page.$eval(".connection-notice", node => node.textContent)).toContain("another terminal (pid 4242)");
			expect(await page.$eval(".toolbar .connection-badge", node => node.textContent)).toBe("Open in another process");
			expect(await page.$$eval(".connection-notice-action", nodes => nodes.map(node => node.textContent))).toEqual([
				"Fork into a new conversation",
				"View read-only",
				"Cancel",
			]);
			// View read-only folds the question to one line; the history stays readable.
			await page.click('.connection-notice [data-action="view"]');
			await page.waitForSelector(".connection-notice[data-viewing]");
			expect(await page.$eval(".connection-notice strong", node => node.textContent)).toBe("Read-only · open in another terminal (pid 4242)");
			expect(await page.$(".composer textarea")).toBeNull();
			// The terminal closes it: the Host says so, and Continue here takes it into the app.
			await page.evaluate(() => {
				const session = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				window.navigationFixture.emit({ type: "session", session: { ...session, controlGeneration: null, connection: { state: "released", closedBy: { surface: "terminal", pid: 4242 } } } });
			});
			await page.waitForSelector('.connection-notice[data-state="released"]');
			expect(await page.$eval(".connection-notice strong", node => node.textContent)).toBe("Another terminal (pid 4242) closed this conversation.");
			await page.click('.connection-notice [data-action="continue"]');
			await heldRequest(page, "session.continue");
			await page.waitForSelector(".composer textarea");
			expect(await page.$(".connection-notice")).toBeNull();
		} finally { await context.close(); }
	}, 30000);

	test("Cancel on a held conversation goes back to the conversation shown before it", async () => {
		const { context, page } = await fixture();
		try {
			await page.click('.session-select[title="Newest conversation · Done"]');
			await page.waitForSelector('.session-select[title="Newest conversation · Done"][aria-current="page"]');
			await page.click('.session-select[title="Oldest conversation · Idle"]');
			await page.waitForSelector(".composer textarea");
			await page.evaluate(() => {
				const session = window.navigationFixture.snapshot().sessions.find(item => item.id === "old")!;
				window.navigationFixture.emit({ type: "session", session: { ...session, controlGeneration: null, connection: { state: "held", holder: { surface: "app", pid: 5151 } } } });
			});
			await page.waitForSelector('.connection-notice[data-state="held"]');
			expect(await page.$eval(".connection-notice", node => node.textContent)).toContain("the Gajae Code app (pid 5151)");
			await page.click('.connection-notice [data-action="cancel"]');
			await page.waitForSelector('.session-select[title="Newest conversation · Done"][aria-current="page"]');
		} finally { await context.close(); }
	}, 30000);
});
