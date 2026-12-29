import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { browserPath, closeComponentFixture, componentFixture, componentReady } from "./component-fixture";
import { startViteBrowser, VITE_BROWSER_SETUP_TIMEOUT_MS, type ViteBrowser } from "./vite-browser";

const suite = browserPath ? describe : describe.skip;
const port = 16000 + Math.floor(Math.random() * 20000);
let vite: ViteBrowser | undefined;

beforeAll(async () => {
	if (browserPath) vite = await startViteBrowser(port);
}, VITE_BROWSER_SETUP_TIMEOUT_MS);
afterAll(async () => {
	await vite?.close();
});

async function fixture() {
	if (!vite) throw new Error("Browser fixture not started");
	const { context, page } = await componentFixture(vite.browser, `http://127.0.0.1:${port}`);
	try {
		await componentReady(page, async () => {
			await page.addScriptTag({
				type: "module",
				content: `
					import React from '/node_modules/.vite/deps/react.js';
					import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
					import { Modal } from '/src/components.tsx';
					import { Select } from '/src/Select.tsx';
					const h = React.createElement;
					const options = ['A', 'B', 'C'].map(value => ({ value, label: value }));
					function Fixture() {
						const [changes, setChanges] = React.useState('');
						const select = ariaLabel => h(Select, {
							ariaLabel, options, value: 'B', onChange: value => setChanges(old => old + value),
						});
						return h(Modal, { title: 'Select fixture' }, select('First'), h('input'), select('Last'),
							h('output', null, changes));
					}
					const root = document.createElement('div');
					document.body.replaceChildren(root);
					ReactDOM.createRoot(root).render(h(Fixture));
				`,
			});
			await page.waitForSelector("dialog[open] .select-trigger");
		});
		return { context, page };
	} catch (error) {
		await context.close();
		throw error;
	}
}

suite("Select keyboard traversal", () => {
	test("arrows move focus, Escape cancels and Enter commits once", async () => {
		const { context, page } = await fixture();
		try {
			await page.focus('.select-trigger[aria-label="First"]');
			for (const key of ["Escape", "Enter"] as const) {
				await page.keyboard.press("ArrowDown");
				await page.waitForSelector('[role="option"][aria-selected="true"]:focus');
				expect(await page.$$eval("button.select-option", nodes => nodes.map(node => node.tabIndex))).toEqual([-1, -1, -1]);
				await page.keyboard.press("ArrowUp");
				expect(await page.$eval(":focus", node => node.textContent)).toBe("A");
				await page.keyboard.press(key);
				expect(await page.$('dialog[open] .select-trigger[aria-expanded="false"]:focus')).not.toBeNull();
				expect(await page.$eval("output", node => node.textContent)).toBe(key === "Escape" ? "" : "A");
			}
		} finally {
			await closeComponentFixture(context, page);
		}
	});

	test("Tab and Shift+Tab reach adjacent fields and wrap at modal edges without choosing", async () => {
		const { context, page } = await fixture();
		try {
			const first = '.select-trigger[aria-label="First"]';
			const last = '.select-trigger[aria-label="Last"]';
			for (const [from, reverse, target] of [
				[first, false, "input"],
				[last, true, "input"],
				[first, true, last],
				[last, false, first],
			] as const) {
				await page.click(from);
				await page.waitForSelector('[role="option"][aria-selected="true"]:focus');
				await page.keyboard.press(reverse ? "ArrowDown" : "ArrowUp");
				if (reverse) await page.keyboard.down("Shift");
				await page.keyboard.press("Tab");
				if (reverse) await page.keyboard.up("Shift");
				expect(await page.$(`${target}:focus`)).not.toBeNull();
				expect(await page.$('[role="listbox"]')).toBeNull();
				expect(await page.$eval("output", node => node.textContent)).toBe("");
			}
		} finally {
			await closeComponentFixture(context, page);
		}
	});
});
