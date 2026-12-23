import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser } from "puppeteer-core";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/Markdown";
import { closeComponentFixture, componentFixture, componentReady, browserPath } from "./component-fixture";
import { startViteBrowser, VITE_BROWSER_SETUP_TIMEOUT_MS, type ViteBrowser } from "./vite-browser";

const suite = browserPath ? describe : describe.skip;

function render(text: string): string {
	return renderToStaticMarkup(<Markdown text={text} />);
}

describe("desktop Markdown", () => {
	test("renders common and GFM structures as semantic nodes", () => {
		const html = render("# Heading\n\nA **bold**, *em*, ~~gone~~ and `code`.  \nNext\n\n> quoted\n\n- [x] done\n- [ ] pending\n\n3. first\n4. second\n\n| A | B |\n| :- | -: |\n| x | y |\n\n---\n\n    indented");
		for (const fragment of ["<h1>Heading</h1>", "<strong>bold</strong>", "<em>em</em>", "<del>gone</del>", "<code>code</code>", "<br/>", "<blockquote>", "type=\"checkbox\"", "checked=\"\"", "<ol start=\"3\">", "<table>", "<th", "<td", "<hr/>", "indented"]) expect(html).toContain(fragment);
	});

	test("escapes raw HTML, blocks unsafe links and never renders markdown images", () => {
		const html = render('<script>alert(1)</script>\n\n<img src="https://evil.test/pixel">\n\n[bad](javascript:alert(1)) [protocol](//evil.test) [data](data:text/html,x) [safe](https://example.com) [plain](http://example.com) [mail](mailto:a@example.com) [anchor](#part) ![private](https://evil.test/pixel.png)');
		expect(html).toContain("&lt;script&gt;");
		expect(html).toContain("&lt;img");
		expect(html).not.toContain("<script");
		expect(html).not.toContain("<img");
		expect(html).not.toContain('href="javascript:');
		expect(html).not.toContain('href="//');
		expect(html).not.toContain('href="data:');
		expect(html).toContain('href="https://example.com"');
		expect(html).toContain('href="#part"');
		expect(html).toContain("private");
	});

	test("links only what the HTTPS opener can open and never asks the webview for a new window", () => {
		const html = render("[safe](https://example.com) [plain](http://example.com) [mail](mailto:a@example.com) [anchor](#part)");
		expect(html).not.toContain('href="http://');
		expect(html).not.toContain('href="mailto:');
		expect(html).toContain("plain");
		expect(html).toContain("mail");
		expect(html).not.toContain("target=");
		expect(html).not.toContain('role="alert"');
	});

	test("decodes Markdown entities once without interpreting them as HTML", () => {
		const html = render("A &amp; B &#65; &#x1F600; &copy; &lt;script&gt; &amp;lt; `&amp; <tag>` \\&amp;");
		expect(html).toContain("A &amp; B A 😀 © &lt;script&gt; &amp;lt;");
		expect(html).toContain("<code>&amp;amp; &lt;tag&gt;</code>");
		expect(html).toContain("&amp;amp;");
		expect(html).not.toContain("<script>");
	});

	test("removes bidi formatting controls from rendered and copied code", () => {
		const source = "```ts\nconst safe = '\u202eabc\u2066def\u2069';\n```";
		const html = render(source);
		for (const control of ["\u202e", "\u2066", "\u2069"]) expect(html).not.toContain(control);
		expect(html).toContain("const safe = &#x27;abcdef&#x27;;");
		expect(render("`a\u2066b`")).toContain("<code>ab</code>");
	});

	test("rejects unicode format controls in link destinations", () => {
		const html = render(
			"[bidi](https://example.com/se\u200ecret) [isolate](https://example.com/\u2066x) [bom](https://example.com/\u200b)",
		);
		expect(html).not.toContain("href=\"https://example.com");
		expect(html).not.toContain("\u200e");
		for (const label of ["bidi", "isolate", "bom"]) expect(html).toContain(label);
	});

	test("keeps incomplete streamed markdown visible and safe", () => {
		for (const text of ["unfinished **strong", "[partial](https://", "```ts\nconst x = 1", "<script"]) {
			const html = render(text);
			expect(html).not.toContain("<script");
			expect(html).toContain(text.startsWith("```") ? "const x = 1" : text.startsWith("<") ? "&lt;script" : text.startsWith("[") ? "partial" : "unfinished");
		}
	});
});

suite("desktop Markdown clipboard", () => {
	const port = 16000 + Math.floor(Math.random() * 20000);
	const origin = `http://127.0.0.1:${port}`;
	let vite: ViteBrowser | undefined;
	let browser: Browser;

	beforeAll(async () => {
		if (!browserPath) return;
		vite = await startViteBrowser(port);
		browser = vite.browser;
	}, VITE_BROWSER_SETUP_TIMEOUT_MS);

	afterAll(async () => {
		await vite?.close();
	});

	test("copies exactly rendered code and reports success and failure", async () => {
		const { context, page } = await componentFixture(browser, origin);
		try {
			const initial = '  ```ts\r\n    const x = "<tag>";\r\n  \r\n  ```';
			const updated = '  ```ts\r\n    const x = 2;\r\n  ```';
			await componentReady(page, async () => {
			await page.setContent(`<div id="markdown-clipboard-fixture"></div><script type="module">
				import '/src/styles.css';
				import React from '${origin}/node_modules/.vite/deps/react.js';
				import ReactDOM from '${origin}/node_modules/.vite/deps/react-dom_client.js';
				const { createRoot } = ReactDOM;
				import { Markdown } from '${origin}/src/Markdown.tsx';
				const container = document.getElementById('markdown-clipboard-fixture');
				const root = createRoot(container);
				const render = text => root.render(React.createElement(Markdown, { text }));
				container.addEventListener('markdown-update', event => render(event.detail));
				render(${JSON.stringify(initial)});
				container.dataset.fixtureReady = 'yes';
			</script>`);
			await page.waitForSelector('#markdown-clipboard-fixture[data-fixture-ready="yes"] .markdown-code-copy');
			});
			await page.evaluate(() => {
				Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } });
			});
			// The control is an icon: its accessible name carries the label the text used to show.
		expect(
			await page.$eval("#markdown-clipboard-fixture .markdown-code-copy", node => ({
				text: (node.textContent ?? "").trim(),
				label: node.getAttribute("aria-label"),
			})),
		).toEqual({ text: "", label: "Copy code" });
		await page.click("#markdown-clipboard-fixture .markdown-code-copy");
			await page.waitForFunction(() => document.querySelector('#markdown-clipboard-fixture [role="status"]')?.textContent === "Copied");
			expect(await page.evaluate(() => document.body.dataset.copied)).toBe('  const x = "<tag>";\n');
			expect(await page.evaluate(() => document.body.dataset.copied)).toBe(await page.$eval('#markdown-clipboard-fixture pre code', element => element.textContent));
			await page.evaluate(text => {
				document.querySelector('#markdown-clipboard-fixture')?.dispatchEvent(new CustomEvent('markdown-update', { detail: text }));
			}, updated);
			await page.waitForFunction(() => document.querySelector('#markdown-clipboard-fixture pre')?.textContent?.includes('const x = 2'));
			expect(await page.$eval('#markdown-clipboard-fixture [role="status"]', node => node.textContent)).toBe('');
			await page.evaluate(() => {
				Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } });
			});
			await page.click("#markdown-clipboard-fixture .markdown-code-copy");
			await page.waitForFunction(() => document.querySelector('#markdown-clipboard-fixture [role="status"]')?.textContent === "Copy failed");
			await page.evaluate(text => {
				document.querySelector('#markdown-clipboard-fixture')?.dispatchEvent(new CustomEvent('markdown-update', { detail: text }));
			}, initial);
			await page.waitForFunction(() => document.querySelector('#markdown-clipboard-fixture pre')?.textContent?.includes('const x = "<tag>"'));
			expect(await page.$eval('#markdown-clipboard-fixture [role="status"]', node => node.textContent)).toBe('');
			await page.evaluate(() => {
				Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } } });
			});
			for (const { source, expected } of [
				{ source: '> ```ts\r\n> const quote = 1;\r\n> ```', expected: 'const quote = 1;' },
				{ source: '- item\r\n\r\n  ```ts\r\n  const list = 2;\r\n  ```', expected: 'const list = 2;' },
				{ source: '    const indent = 3;\r\n    next();', expected: 'const indent = 3;\nnext();' },
				{ source: '```ts\nconst hidden = "\u202eabc\u2066";\n```', expected: 'const hidden = "abc";' },
			]) {
				await page.evaluate(text => document.querySelector('#markdown-clipboard-fixture')?.dispatchEvent(new CustomEvent('markdown-update', { detail: text })), source);
				await page.waitForFunction(text => document.querySelector('#markdown-clipboard-fixture pre code')?.textContent === text, {}, expected);
				await page.click('#markdown-clipboard-fixture .markdown-code-copy');
				await page.waitForFunction(text => document.body.dataset.copied === text, {}, expected);
				expect(await page.evaluate(() => document.body.dataset.copied)).toBe(expected);
			}
		} finally {
			await closeComponentFixture(context, page);
		}
	}, 30000);

	test("opens response links only through the desktop opener and reports its failure", async () => {
		const { context, page } = await componentFixture(browser, origin);
		try {
			await componentReady(page, async () => {
				await page.setContent(`<div id="markdown-link-fixture"></div><script type="module">
				import '/src/styles.css';
				import React from '${origin}/node_modules/.vite/deps/react.js';
				import ReactDOM from '${origin}/node_modules/.vite/deps/react-dom_client.js';
				import { Markdown } from '${origin}/src/Markdown.tsx';
				const container = document.getElementById('markdown-link-fixture');
				ReactDOM.createRoot(container).render(React.createElement(Markdown, { text: '[safe](https://example.com) and [anchor](#part)' }));
				container.dataset.fixtureReady = 'yes';
			</script>`);
				await page.waitForSelector('#markdown-link-fixture[data-fixture-ready="yes"] a[href="https://example.com"]');
			});
			const url = page.url();
			const targets = context.targets().length;
			// Record whether each event's default action survived, after React's handlers ran.
			await page.evaluate(() => {
				const seen: string[] = [];
				(window as unknown as { seen: string[] }).seen = seen;
				for (const type of ["click", "auxclick", "contextmenu"])
					window.addEventListener(type, event => {
						const link = (event.target as Element).closest("a");
						if (link) seen.push(`${type}:${link.getAttribute("href")}:${event.defaultPrevented ? "prevented" : "default"}`);
					});
			});
			const link = '#markdown-link-fixture a[href="https://example.com"]';
			await page.click(link);
			// Outside the desktop app the opener refuses, and the block says why instead of failing silently.
			await page.waitForFunction(() => document.querySelector('#markdown-link-fixture [role="alert"]')?.textContent === "The desktop app is required to connect.");
			await page.click(link, { button: "middle" });
			await page.click(link, { button: "right" });
			await page.keyboard.down("Meta");
			await page.click(link);
			await page.keyboard.up("Meta");
			await page.click('#markdown-link-fixture a[href="#part"]', { button: "middle" });
			const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
			expect(seen.filter(entry => entry.includes(":https:") && entry.endsWith(":default"))).toEqual([]);
			expect(seen).toContain("click:https://example.com:prevented");
			expect(seen).toContain("auxclick:https://example.com:prevented");
			expect(seen).toContain("contextmenu:https://example.com:prevented");
			expect(seen).toContain("auxclick:#part:prevented");
			expect(await page.$$eval('#markdown-link-fixture [role="alert"]', nodes => nodes.length)).toBe(1);
			expect(page.url()).toBe(url);
			expect(context.targets().length).toBe(targets);
		} finally {
			await closeComponentFixture(context, page);
		}
	}, 30000);
});
