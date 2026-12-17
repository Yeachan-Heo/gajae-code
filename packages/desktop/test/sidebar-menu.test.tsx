import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import { browserPath } from "./component-fixture";
import { installNavigationFixture } from "./fixtures/navigation";
import { startViteBrowser, VITE_BROWSER_SETUP_TIMEOUT_MS, type ViteBrowser } from "./vite-browser";

const suite = browserPath ? describe : describe.skip;

const port = 16000 + Math.floor(Math.random() * 20000);
const origin = `http://127.0.0.1:${port}`;
let vite: ViteBrowser | undefined;
let browser: Browser;

const ROW_TRIGGER = '.desktop-sidebar button[aria-label="Actions for Oldest conversation"]';
const PROJECT = '.desktop-sidebar [data-project-id="p"]';
const PROJECT_TRIGGER = `${PROJECT} .project-menu-trigger`;

beforeAll(async () => {
	if (!browserPath) return;
	vite = await startViteBrowser(port);
	browser = vite.browser;
}, VITE_BROWSER_SETUP_TIMEOUT_MS);
afterAll(async () => {
	await vite?.close();
});

async function fixture(): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.createBrowserContext();
	try {
		const page = await context.newPage();
		await page.setViewport({ width: 1400, height: 900 });
		await page.evaluateOnNewDocument(installNavigationFixture, false);
		await page.goto(origin);
		await page.waitForSelector(".session-row");
		return { context, page };
	} catch (error) {
		await context.close();
		throw error;
	}
}

/** The focused control, named the way a screen reader would find it. */
async function focused(page: Page): Promise<string> {
	return page.evaluate(() => {
		const active = document.activeElement as HTMLElement | null;
		if (!active || active === document.body) return "BODY";
		return active.getAttribute("aria-label") ?? active.textContent?.trim() ?? active.tagName;
	});
}

async function menuOpen(page: Page): Promise<void> {
	await page.waitForSelector('.context-menu [role="menuitem"]');
}

async function menuClosed(page: Page): Promise<void> {
	await page.waitForFunction(() => !document.querySelector(".context-menu"));
}

suite("sidebar context menus", () => {
	test("a visible row trigger opens a focused menu that arrows, Home/End and letters move through", async () => {
		const { context, page } = await fixture();
		try {
			expect(await page.$eval(ROW_TRIGGER, node => ({
				popup: node.getAttribute("aria-haspopup"),
				expanded: node.getAttribute("aria-expanded"),
				visible: node.getBoundingClientRect().width > 0,
			}))).toEqual({ popup: "menu", expanded: "false", visible: true });

			await page.click(ROW_TRIGGER);
			await menuOpen(page);
			expect(await page.$eval(".context-menu", node => node.getAttribute("aria-label"))).toBe(
				"Actions for Oldest conversation",
			);
			expect(await page.$eval(ROW_TRIGGER, node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await focused(page)).toBe("Open conversation");

			for (const [key, expected] of [
				["ArrowDown", "Rename"],
				["ArrowDown", "Open conversation"],
				["ArrowUp", "Rename"],
				["Home", "Open conversation"],
				["End", "Rename"],
				["o", "Open conversation"],
				["r", "Rename"],
			] as const) {
				await page.keyboard.press(key);
				expect(await focused(page)).toBe(expected);
			}

			await page.keyboard.press("Escape");
			await menuClosed(page);
			expect(await focused(page)).toBe("Actions for Oldest conversation");
			expect(await page.$eval(ROW_TRIGGER, node => node.getAttribute("aria-expanded"))).toBe("false");
		} finally {
			await context.close();
		}
	}, 30000);

	test("activity moving a focused conversation beyond the page returns focus to its paging control", async () => {
		const { context, page } = await fixture();
		try {
			const reorder = (promote: boolean) => page.evaluate(promote => {
				const snapshot = window.navigationFixture.snapshot();
				const sessions = Array.from({ length: 6 }, (_, i) => ({
					...snapshot.sessions[0]!, id: `row${i}`, title: `Row ${i}`, projectId: 'p',
					lastActivityAt: promote && i === 0 ? 10 : i,
				}));
				window.navigationFixture.emit({ type: 'snapshot', snapshot: { ...snapshot, sessions } });
			}, promote);
			const trigger = '.session-item[data-session-id="row1"] .session-menu-trigger';
			for (const open of [false, true]) {
				await reorder(false);
				await page.waitForSelector(trigger);
				await page.focus(trigger);
				if (open) {
					await page.keyboard.press('Enter');
					await menuOpen(page);
				}
				await reorder(true);
				await page.waitForSelector(trigger, { hidden: true });
				if (open) {
					await page.keyboard.press('Escape');
					await menuClosed(page);
				}
				expect(await focused(page)).toBe('Show 1 more');
			}
		} finally { await context.close(); }
	}, 30000);

	test("Tab closes the menu back onto its trigger and the scrim is never a tab stop", async () => {
		const { context, page } = await fixture();
		try {
			await page.focus(ROW_TRIGGER);
			await page.keyboard.press("Enter");
			await menuOpen(page);
			expect(await page.$eval(".menu-scrim", node => (node as HTMLElement).tabIndex)).toBe(-1);
			await page.keyboard.press("Tab");
			await menuClosed(page);
			expect(await focused(page)).toBe("Actions for Oldest conversation");

			// Shift+Tab leaves the same way rather than walking out behind the scrim.
			await page.keyboard.press("Enter");
			await menuOpen(page);
			await page.keyboard.down("Shift");
			await page.keyboard.press("Tab");
			await page.keyboard.up("Shift");
			await menuClosed(page);
			expect(await focused(page)).toBe("Actions for Oldest conversation");
		} finally {
			await context.close();
		}
	}, 30000);

	test("a scrim click or right-click dismisses without reaching the sidebar and restores focus", async () => {
		const { context, page } = await fixture();
		try {
			for (const button of ["left", "right"] as const) {
				await page.click(ROW_TRIGGER);
				await menuOpen(page);
				const row = await page.$eval('.desktop-sidebar .session-select[title^="Newest conversation"]', node => {
					const box = node.getBoundingClientRect();
					return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
				});
				await page.mouse.click(row.x, row.y, { button });
				await menuClosed(page);
				expect(await focused(page)).toBe("Actions for Oldest conversation");
				// The row under the scrim was neither selected nor given its own menu.
				expect(await page.$('.session-select[title^="Newest conversation"][aria-current="page"]')).toBeNull();
				expect(await page.$(".context-menu")).toBeNull();
			}
		} finally {
			await context.close();
		}
	}, 30000);

	test("a workspace is a named group whose buttons, not its heading, carry the menu", async () => {
		const { context, page } = await fixture();
		try {
			expect(await page.$eval(PROJECT, node => {
				const label = document.getElementById(node.getAttribute("aria-labelledby") ?? "");
				const heading = node.querySelector<HTMLElement>(".project-heading")!;
				return {
					role: node.getAttribute("role"),
					name: label?.textContent?.trim(),
					headingTabStop: heading.tabIndex >= 0 || heading.hasAttribute("aria-haspopup"),
				};
			})).toEqual({ role: "group", name: "pandas", headingTabStop: false });

			await page.click(PROJECT_TRIGGER);
			await menuOpen(page);
			expect(await page.$eval(".context-menu", node => node.getAttribute("aria-label"))).toBe(
				"Actions for workspace pandas",
			);
			// The first workspace cannot move up, so focus starts on the first item that can act.
			expect(await focused(page)).toBe("Move workspace down");
			await page.keyboard.press("ArrowDown");
			// The fixture's middle conversation is running, so closing names the run it stops.
			expect(await focused(page)).toBe("Close workspace and stop its run");
			await page.keyboard.press("ArrowDown");
			expect(await focused(page)).toBe("Move workspace down");
			await page.keyboard.press("Escape");
			await menuClosed(page);
			expect(await focused(page)).toBe("Actions for workspace pandas");

			// The keyboard shortcut still works from the heading's own buttons and returns there.
			await page.focus(`${PROJECT} .project-toggle`);
			await page.keyboard.down("Shift");
			await page.keyboard.press("F10");
			await page.keyboard.up("Shift");
			await menuOpen(page);
			expect(await focused(page)).toBe("Move workspace down");
			await page.keyboard.press("Escape");
			await menuClosed(page);
			expect(await page.$eval(`${PROJECT} .project-toggle`, node => node === document.activeElement)).toBe(true);
		} finally {
			await context.close();
		}
	}, 30000);

	test("pressing the workspace trigger starts no drag, reorder, fold or new conversation", async () => {
		const { context, page } = await fixture();
		try {
			const box = await page.$eval(PROJECT_TRIGGER, node => {
				const rect = node.getBoundingClientRect();
				return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
			});
			const target = await page.$eval('.desktop-sidebar [data-project-id="q"]', node => {
				const rect = node.getBoundingClientRect();
				return { x: rect.left + rect.width / 2, y: rect.bottom - 4 };
			});
			await page.mouse.move(box.x, box.y);
			await page.mouse.down();
			await page.mouse.move(target.x, target.y, { steps: 12 });
			expect(await page.$(".dragging, .drop-target")).toBeNull();
			await page.mouse.up();
			await page.mouse.click(box.x, box.y);
			await menuOpen(page);
			expect(await page.$(".dragging, .drop-target")).toBeNull();
			expect(await page.$eval(`${PROJECT} .project-toggle`, node => node.getAttribute("aria-expanded"))).toBe("true");
			expect(await page.evaluate(() =>
				window.navigationFixture
					.requests()
					.filter(request => request.method === "project.reorder" || request.method === "session.create").length,
			)).toBe(0);
		} finally {
			await context.close();
		}
	}, 30000);
});
