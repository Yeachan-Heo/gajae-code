import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
	DesktopAuthAccount,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopMethod,
	DesktopRequest,
} from "@gajae-code/desktop-host/protocol";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomStep } from "../src/ProviderSetupSteps";
import type { ProviderCustomState } from "../src/provider-status";
import { browserPath } from "./component-fixture";
import { startViteBrowser, VITE_BROWSER_SETUP_TIMEOUT_MS, type ViteBrowser } from "./vite-browser";
import { installNavigationFixture, type NavigationFixtureOptions } from "./fixtures/navigation";

const suite = browserPath ? describe : describe.skip;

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

const provider = (id: string, name: string, overrides: Partial<DesktopAuthProvider> = {}): DesktopAuthProvider => ({
	id,
	name,
	configured: false,
	stored: false,
	credentialKinds: [],
	canSignIn: true,
	canStoreKey: true,
	...overrides,
});
const fixtureProviders: DesktopAuthProvider[] = [
	provider("fixture", "Fixture Cloud", { canSignIn: false }),
	provider("google-gemini-cli", "Google Cloud Code Assist (Gemini CLI)"),
	provider("openai", "openai", { canSignIn: false }),
];
const GEMINI = "google-gemini-cli";
const FLOW = "00000000-0000-4000-8000-0000000000c1";
const WARNING = "00000000-0000-4000-8000-0000000000c2";
const warningMessage = "⚠️  WARNING: fixture provider risk notice";

/** The mounted App on the page-owned navigation transport, with the idle "old" conversation selected. */
async function fixture(options: NavigationFixtureOptions = {}): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.createBrowserContext();
	try {
		const page = await context.newPage();
		// A wait that never settles fails at its own step, well inside the test's 30 s budget.
		page.setDefaultTimeout(10_000);
		await page.setViewport({ width: 1400, height: 900 });
		await page.evaluateOnNewDocument(installNavigationFixture, false, { providers: fixtureProviders, ...options });
		await page.goto(origin);
		await page.waitForSelector(".session-row");
		await page.click('.session-select[title="Oldest conversation · Idle"]');
		await page.waitForSelector('.session-select[title="Oldest conversation · Idle"][aria-current="page"]');
		return { context, page };
	} catch (error) {
		await context.close();
		throw error;
	}
}

async function emitAuth(page: Page, auth: DesktopAuthState): Promise<void> {
	await page.evaluate(value => window.navigationFixture.emit({ type: "auth", auth: value }), auth);
}
async function sent(page: Page, method: DesktopMethod): Promise<DesktopRequest["params"][]> {
	return page.evaluate(
		method =>
			window.navigationFixture
				.requests()
				.filter(request => request.method === method)
				.map(request => request.params),
		method,
	);
}
async function dialogTitles(page: Page): Promise<string[]> {
	return page.$$eval("dialog[open] > header h2", nodes => nodes.map(node => node.textContent ?? ""));
}
/** Opens the Providers dialog from the model picker's add-providers action. */
async function openFromModelPicker(page: Page): Promise<void> {
	await page.waitForSelector(".model-trigger:not([disabled])");
	await page.click(".model-trigger");
	await page.waitForSelector("dialog[open] .model-provider-actions button");
	await page.click("dialog[open] .model-provider-actions button");
	await page.waitForFunction(() => document.querySelector("dialog.providers-dialog[open]"));
	await page.waitForFunction(
		() => !document.querySelector(".providers-panel .provider-summary")?.textContent?.includes("Loading"),
	);
}
async function clickInDialog(page: Page, text: string): Promise<void> {
	await page.evaluate(label => {
		const button = [...document.querySelectorAll<HTMLButtonElement>("dialog.providers-dialog[open] button")].find(
			node => node.textContent?.trim() === label,
		);
		if (!button) throw new Error(`Missing button: ${label}`);
		button.click();
	}, text);
}
async function dialogButtons(page: Page): Promise<string[]> {
	return page.$$eval("dialog.providers-dialog[open] .providers-panel button", nodes =>
		nodes.map(node => node.textContent?.trim() ?? ""),
	);
}
async function waitDialogText(page: Page, text: string): Promise<void> {
	await page.waitForFunction(
		value => document.querySelector("dialog.providers-dialog[open]")?.textContent?.includes(value),
		{},
		text,
	);
}

/** Answers the oldest held `method` request for `provider` (null: none named) once it is sent. */
async function answer(
	page: Page,
	method: DesktopMethod,
	provider: string | null,
	outcome: { result: unknown } | { error: string },
): Promise<void> {
	await page.waitForFunction(
		(method, provider) =>
			window.navigationFixture.heldProviderRequests().some(
				request => request.method === method && (request.params.provider ?? null) === provider,
			),
		{},
		method,
		provider,
	);
	await page.evaluate(
		(method, provider, outcome) => {
			const held = window.navigationFixture.heldProviderRequests();
			const index = held.findIndex(
				request => request.method === method && (request.params.provider ?? null) === provider,
			);
			const id = held.splice(index, 1)[0]!.id;
			window.navigationFixture.emit(
				"error" in outcome
					? { type: "response", id, ok: false, error: outcome.error }
					: { type: "response", id, ok: true, result: outcome.result },
			);
		},
		method,
		provider,
		outcome,
	);
}
const account = (id: string, label: string): DesktopAuthAccount => ({
	id,
	kind: "api_key",
	label,
	active: true,
	removable: true,
});

describe("Provider address changes", () => {
	function renderAdd(state: ProviderCustomState): string {
		return renderToStaticMarkup(
			<CustomStep
				presets={null}
				state={state}
				locked={false}
				heading={{ current: null }}
				models={2}
				onRetryPresets={() => {}}
				onAddPreset={() => {}}
				onAddCustom={() => {}}
			/>,
		);
	}

	const saved = { source: "custom", name: "Fixture", status: "saved" } as const;
	const unavailableHint = "The saved key for Fixture cannot be used at this address.";
	test("an unavailable saved key does not imply that the server rejected a key", () => {
		const html = renderAdd({ ...saved, source: "litellm", credential: "unavailable", catalogRefreshed: false, catalogStatus: "unauthenticated" });
		expect(html).toContain('data-tone="waiting"');
		expect(html).toContain("Added Fixture.");
		expect(html).toContain(unavailableHint);
		expect(html).not.toContain("needs an API key");
		expect(html).not.toContain("2 models available");
		expect(html).not.toContain("accept the key");
		expect(html).not.toContain("verify whether a stored key");
	});

	test("fresh models remain available even when the saved key cannot be used", () => {
		const html = renderAdd({ ...saved, source: "litellm", credential: "unavailable", catalogRefreshed: true });
		expect(html).toContain('data-tone="done"');
		expect(html).toContain("Added Fixture · 2 models available");
		expect(html).toContain(unavailableHint);
		expect(html).not.toContain("needs an API key");
	});

	test("an unverified key is not a missing key or a confirmed environment key", () => {
		const unknown = renderAdd({ ...saved, credential: "unverified" });
		expect(unknown).toContain("verify whether a stored key is available for Fixture");
		expect(unknown).not.toContain("needs an API key");
		expect(unknown).not.toContain(unavailableHint);
		const environment = renderAdd({ ...saved, credential: "environment" });
		expect(environment).toContain("Added Fixture · 2 models available");
		expect(environment).not.toContain("verify whether a stored key");
		expect(environment).not.toContain("needs an API key");
		expect(environment).not.toContain(unavailableHint);
	});

	test("confirmation does not offer to move the old key", () => {
		const html = renderAdd({ ...saved, status: "error", rebind: true });
		expect(html).toContain("It will not be sent to the new address.");
		expect(html).toContain("a key from your environment may be used");
	});
});

suite("Providers dialog in the mounted app", () => {
	test("the model picker hands over to the dialog, which focuses search and returns focus to the model trigger", async () => {
		const { context, page } = await fixture();
		try {
			await openFromModelPicker(page);
			// The picker closed itself first: only the Providers dialog is open.
			expect(await dialogTitles(page)).toEqual(["Providers"]);
			expect(await page.evaluate(() => document.activeElement?.closest(".model-search") !== null)).toBe(true);
			expect(
				await page.$$eval("dialog.providers-dialog .provider-row", nodes =>
					nodes.map(node => node.getAttribute("data-provider-id")),
				),
			).toEqual(["fixture", GEMINI, "openai"]);
			await page.keyboard.press("Escape");
			await page.waitForFunction(() => !document.querySelector("dialog.providers-dialog"));
			expect(await page.evaluate(() => document.activeElement?.classList.contains("model-trigger"))).toBe(true);
		} finally {
			await context.close();
		}
	}, 30000);

	test("a rejected reconnect keeps the detail and query, fencing writes until Retry succeeds", async () => {
		const { context, page } = await fixture();
		try {
			// A fatal frame stops the app permanently. Drive the dialog's connection prop instead.
			await page.addScriptTag({
				type: "module",
				content: `
					import React from '/node_modules/.vite/deps/react.js';
					import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
					import { ProvidersDialog } from '/src/ProvidersDialog.tsx';
					const root = ReactDOM.createRoot(document.body.appendChild(document.createElement('div')));
					const render = connected => root.render(React.createElement(ProvidersDialog, {
						connected, models: [], onClose: () => root.unmount(),
					}));
					window.addEventListener('fixture-connection', event => render(event.detail));
					render(true);
				`,
			});
			await page.waitForSelector('.provider-row[data-provider-id="openai"]');
			const search = ".providers-panel .model-search input";
			await page.type(search, "openai");
			await page.click('.provider-row[data-provider-id="openai"]');
			await page.waitForSelector(".provider-key input:enabled");
			// A nonempty draft makes the save button reflect the write fence, not input validation.
			const save = '.provider-key button[type="submit"]';
			await page.type(".provider-key input", "fixture-draft");
			await page.waitForSelector(`${save}:enabled`);
			await page.evaluate(() => {
				window.navigationFixture.holdProviderRequests();
				window.dispatchEvent(new CustomEvent("fixture-connection", { detail: false }));
			});
			await page.waitForSelector(".provider-key input:disabled");
			await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture-connection", { detail: true })));
			await answer(page, "auth.providers", null, { error: "fixture refusal" });
			await waitDialogText(page, "Could not load the provider list.");
			expect(await page.$$(".provider-load-error")).toHaveLength(1);
			expect(await page.$(`${save}:disabled`)).not.toBeNull();
			await page.click(".provider-load-error button");
			await page.waitForSelector(".provider-load-error", { hidden: true });
			expect(await page.$(`${save}:disabled`)).not.toBeNull();
			await answer(page, "auth.providers", null, { result: fixtureProviders });
			await page.waitForSelector(`${save}:enabled`);
			await page.click(".provider-back");
			await page.waitForSelector(search);
			expect(await page.$eval(search, node => (node as HTMLInputElement).value)).toBe("openai");
			expect(await page.$(".provider-load-error")).toBeNull();
			expect(await sent(page, "auth.providers")).toHaveLength(3);
		} finally {
			await context.close();
		}
	}, 30000);

	test("resumes a waiting provider warning; Continue answers with the literal confirm and Cancel goes through auth.cancel", async () => {
		const { context, page } = await fixture();
		try {
			await emitAuth(page, {
				id: FLOW,
				provider: GEMINI,
				status: "waiting",
				warning: { id: WARNING, message: warningMessage },
			});
			await openFromModelPicker(page);
			await page.waitForSelector("dialog.providers-dialog .provider-warning");
			expect(await page.$eval(".provider-warning p", node => node.textContent)).toBe(warningMessage);
			expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("H5");
			await clickInDialog(page, "Continue");
			await page.waitForFunction(() => !document.querySelector(".provider-warning"));
			expect(await sent(page, "auth.answer")).toEqual([{ flowId: FLOW, promptId: WARNING, value: "confirm" }]);
			// Authorizing again: no confirmation is offered even if a warning were still attached.
			await emitAuth(page, {
				id: FLOW,
				provider: GEMINI,
				status: "authorizing",
				warning: { id: WARNING, message: warningMessage },
			});
			await waitDialogText(page, "Notice from");
			expect(await dialogButtons(page)).not.toContain("Continue");
			// Waiting on the warning again: Cancel sign-in declines through auth.cancel.
			await emitAuth(page, {
				id: FLOW,
				provider: GEMINI,
				status: "waiting",
				warning: { id: WARNING, message: warningMessage },
			});
			await page.waitForSelector(".provider-warning button");
			expect((await dialogButtons(page)).filter(label => label === "Cancel sign-in")).toHaveLength(1);
			await clickInDialog(page, "Cancel sign-in");
			await waitDialogText(page, "Sign-in cancelled");
			expect(await sent(page, "auth.cancel")).toEqual([{ flowId: FLOW }]);
			expect(await sent(page, "auth.answer")).toHaveLength(1);
		} finally {
			await context.close();
		}
	}, 30000);

	test("an answer the sign-in waits on takes focus, whether it was pending at opening or arrives while open", async () => {
		const { context, page } = await fixture();
		const activeType = () => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type);
		try {
			await emitAuth(page, {
				id: FLOW,
				provider: GEMINI,
				status: "waiting",
				prompt: { id: "00000000-0000-4000-8000-0000000000c3", message: "Paste the fixture code" },
			});
			await openFromModelPicker(page);
			await page.waitForSelector("dialog.providers-dialog .provider-prompt input");
			expect(await activeType()).toBe("password");
			await emitAuth(page, { id: FLOW, provider: GEMINI, status: "cancelled" });
			await waitDialogText(page, "Sign-in cancelled");
			// A sign-in started in the open dialog whose provider then asks for an answer.
			await clickInDialog(page, "Try again");
			await waitDialogText(page, "Signing in to Google Cloud Code Assist (Gemini CLI)");
			const running = await page.evaluate(() => window.navigationFixture.authState());
			if (!running) throw new Error("Expected the running sign-in");
			await emitAuth(page, {
				...running,
				status: "waiting",
				prompt: { id: "00000000-0000-4000-8000-0000000000c4", message: "Paste the second fixture code" },
			});
			await waitDialogText(page, "Paste the second fixture code");
			expect(await activeType()).toBe("password");
			expect(await page.evaluate(() => document.activeElement?.closest("dialog.providers-dialog") !== null)).toBe(true);
		} finally {
			await context.close();
		}
	}, 30000);

	test("a flow that finished before opening is history; closing never cancels a running sign-in and reopening resumes it", async () => {
		const { context, page } = await fixture();
		try {
			await emitAuth(page, { id: FLOW, provider: GEMINI, status: "error", error: "Authorization failed" });
			await openFromModelPicker(page);
			expect(
				await page.$eval(`.provider-row[data-provider-id="${GEMINI}"] .provider-status`, node => node.textContent),
			).toBe("Not connected");
			await page.click(`.provider-row[data-provider-id="${GEMINI}"]`);
			await page.waitForSelector(".provider-detail");
			expect(await page.$(".provider-flow")).toBeNull();
			await clickInDialog(page, "Sign in");
			await waitDialogText(page, "Signing in to Google Cloud Code Assist (Gemini CLI)");
			expect(await sent(page, "auth.login")).toEqual([{ provider: GEMINI }]);
			await page.keyboard.press("Escape");
			await page.waitForFunction(() => !document.querySelector("dialog.providers-dialog"));
			expect(await sent(page, "auth.cancel")).toEqual([]);
			await openFromModelPicker(page);
			await waitDialogText(page, "Signing in to Google Cloud Code Assist (Gemini CLI)");
			// A sign-in this dialog resumed reports its own outcome; a stranger's never does.
			const running = await page.evaluate(() => window.navigationFixture.authState());
			if (!running) throw new Error("Expected the running sign-in");
			await emitAuth(page, { ...running, status: "error", error: "Authorization failed" });
			await waitDialogText(page, "Sign-in failed");
			expect(await dialogButtons(page)).toContain("Try again");
			await emitAuth(page, { id: FLOW, provider: GEMINI, status: "error", error: "Someone else's flow" });
			await page.waitForFunction(() => !document.querySelector(".provider-flow"));
			expect(await dialogButtons(page)).toContain("Sign in");
		} finally {
			await context.close();
		}
	}, 30000);

	test("saves a trimmed key, refuses a command key without a request and reports the provider's models", async () => {
		const { context, page } = await fixture();
		try {
			await openFromModelPicker(page);
			await page.click('.provider-row[data-provider-id="openai"]');
			await page.waitForSelector(".provider-key input");
			await page.type(".provider-key input", "!op read secret");
			await page.keyboard.press("Enter");
			await waitDialogText(page, "terminal command");
			expect(await sent(page, "auth.setKey")).toEqual([]);
			await page.type(".provider-key input", "  sk-fixture-key  ");
			await page.keyboard.press("Enter");
			await waitDialogText(page, "Connected · 1 model available");
			expect(await sent(page, "auth.setKey")).toEqual([{ provider: "openai", key: "sk-fixture-key" }]);
			expect(await page.evaluate(() => document.body.innerHTML.includes("sk-fixture-key"))).toBe(false);
			await clickInDialog(page, "Back to providers");
			await page.waitForSelector('.provider-row[data-provider-id="openai"]');
			// The re-read provider list now places it under Connected.
			await page.waitForFunction(() =>
				document.querySelector('.provider-group[aria-label="Connected"] .provider-row[data-provider-id="openai"]'),
			);
			expect(await page.evaluate(() => document.activeElement?.getAttribute("data-provider-id"))).toBe("openai");
		} finally {
			await context.close();
		}
	}, 30000);

	const retired = provider("retired", "Retired Cloud", {
		stored: true,
		canSignIn: false,
		canStoreKey: false,
		removalOnly: true,
	});
	/** What the Host answers when the SDK refuses a read: a retired provider with nothing stored is one cause. */
	const refused = { error: "Authorization operation failed or is no longer available" };
	const withoutRetired = { result: fixtureProviders };

	test("a retired provider the terminal emptied meanwhile leaves the list after its last app account goes", async () => {
		const { context, page } = await fixture({ providers: [...fixtureProviders, retired] });
		try {
			await openFromModelPicker(page);
			await page.evaluate(() => window.navigationFixture.holdProviderRequests());
			await page.click('.provider-row[data-provider-id="retired"]');
			await answer(page, "auth.accounts.list", "retired", {
				result: [account("app-key", "App key"), account("terminal-key", "Terminal key")],
			});
			await (await page.waitForSelector('button[aria-label="Remove App key"]'))?.click();
			await clickInDialog(page, "Remove account");
			// The terminal removed the other account meanwhile, so this removal leaves nothing stored.
			await answer(page, "auth.accounts.remove", "retired", {
				result: { provider: "retired", accountId: "app-key", removed: true, catalogRefreshed: false },
			});
			await answer(page, "auth.providers", null, { error: "Catalog refresh failed" });
			await answer(page, "auth.accounts.list", "retired", refused);
			// The refusal is checked against the catalog, which no longer lists the provider.
			await answer(page, "auth.providers", null, withoutRetired);
			await waitDialogText(page, "Removed App key.");
			expect(await page.$('dialog.providers-dialog [role="alert"]')).toBeNull();
			expect(await page.$('button[aria-label="Remove Terminal key"]')).toBeNull();
			await page.click(".provider-back");
			await page.waitForSelector('.provider-row[data-provider-id="openai"]');
			expect(await page.$('.provider-row[data-provider-id="retired"]')).toBeNull();
		} finally {
			await context.close();
		}
	}, 30000);

	test("a failed read of a retired provider the catalog still lists says so and keeps its row", async () => {
		const { context, page } = await fixture({ providers: [...fixtureProviders, retired] });
		try {
			await openFromModelPicker(page);
			await page.evaluate(() => window.navigationFixture.holdProviderRequests());
			await page.click('.provider-row[data-provider-id="retired"]');
			await answer(page, "auth.accounts.list", "retired", refused);
			await answer(page, "auth.providers", null, { result: [...fixtureProviders, retired] });
			await page.waitForSelector('dialog.providers-dialog [role="alert"]');
			await page.click(".provider-back");
			await page.waitForSelector('.provider-row[data-provider-id="retired"]');
		} finally {
			await context.close();
		}
	}, 30000);

	test("reopening a retired provider while its last account is being removed shows no refusal", async () => {
		const { context, page } = await fixture({ providers: [...fixtureProviders, retired] });
		try {
			await openFromModelPicker(page);
			await page.evaluate(() => window.navigationFixture.holdProviderRequests());
			await page.click('.provider-row[data-provider-id="retired"]');
			await answer(page, "auth.accounts.list", "retired", { result: [account("retired-key", "Retired key")] });
			await (await page.waitForSelector('button[aria-label="Remove Retired key"]'))?.click();
			await clickInDialog(page, "Remove account");
			await waitDialogText(page, "Removing…");
			await page.click(".provider-back");
			await (await page.waitForSelector('.provider-row[data-provider-id="retired"]'))?.click();
			// The SDK deleted the account before it answered the removal: the new read is refused.
			await answer(page, "auth.accounts.list", "retired", refused);
			await answer(page, "auth.providers", null, withoutRetired);
			await answer(page, "auth.accounts.remove", "retired", {
				result: { provider: "retired", accountId: "retired-key", removed: true, catalogRefreshed: true },
			});
			await waitDialogText(page, "Removed Retired key.");
			expect(await page.$('dialog.providers-dialog [role="alert"]')).toBeNull();
			await page.click(".provider-back");
			await page.waitForSelector('.provider-row[data-provider-id="openai"]');
			expect(await page.$('.provider-row[data-provider-id="retired"]')).toBeNull();
		} finally {
			await context.close();
		}
	}, 30000);

	test("a removal that finishes after the user opened another provider leaves that provider's accounts read alone", async () => {
		const stored = { stored: true, configured: true, canSignIn: false };
		const alpha = provider("alpha", "Alpha Cloud", { ...retired, id: "alpha", name: "Alpha Cloud" });
		const beta = provider("beta", "Beta Cloud", stored);
		const { context, page } = await fixture({ providers: [...fixtureProviders, alpha, beta] });
		try {
			await openFromModelPicker(page);
			await page.evaluate(() => window.navigationFixture.holdProviderRequests());
			await page.click('.provider-row[data-provider-id="alpha"]');
			await answer(page, "auth.accounts.list", "alpha", { result: [account("alpha-key", "Alpha key")] });
			await (await page.waitForSelector('button[aria-label="Remove Alpha key"]'))?.click();
			await clickInDialog(page, "Remove account");
			await waitDialogText(page, "Removing…");
			await page.click(".provider-back");
			await (await page.waitForSelector('.provider-row[data-provider-id="beta"]'))?.click();
			await waitDialogText(page, "Loading accounts…");
			await answer(page, "auth.accounts.remove", "alpha", {
				result: { provider: "alpha", accountId: "alpha-key", removed: true, catalogRefreshed: true },
			});
			// The catalog read after the removal fails; Beta's read, sent before, still counts.
			await answer(page, "auth.providers", null, { error: "Catalog refresh failed" });
			expect(await sent(page, "auth.accounts.list")).toEqual([{ provider: "alpha" }, { provider: "beta" }]);
			await answer(page, "auth.accounts.list", "beta", { result: [account("beta-key", "Beta key")] });
			await waitDialogText(page, "Beta key");
			expect(await page.$('dialog.providers-dialog [role="alert"]')).toBeNull();
			// Nothing has said Alpha is gone yet. Opening it settles that: its read is refused and the
			// catalog, read again, no longer lists it.
			await page.click(".provider-back");
			await (await page.waitForSelector('.provider-row[data-provider-id="alpha"]'))?.click();
			// Record even a short-lived error before either held reply can update the detail.
			const alerts = await page.evaluateHandle(() => {
				const dialog = document.querySelector("dialog.providers-dialog[open]");
				if (!dialog) throw new Error("Missing providers dialog");
				const selector = '[role="alert"]';
				let seen = !!dialog.querySelector(selector);
				const observer = new MutationObserver(records => {
					for (const record of records) {
						for (const node of record.addedNodes) {
							if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) seen = true;
						}
					}
				});
				observer.observe(dialog, { childList: true, subtree: true });
				return () => {
					observer.disconnect();
					return seen;
				};
			});
			await answer(page, "auth.accounts.list", "alpha", refused);
			await answer(page, "auth.providers", null, { result: [...fixtureProviders, beta] });
			// Reconciliation drops the catalog name, then removes the accounts section. The modal
			// recenters as it shrinks, so activate Back by label rather than by its old coordinates.
			await page.waitForFunction(() => {
				const detail = document.querySelector("dialog.providers-dialog[open] .provider-detail");
				return detail?.querySelector("h3")?.textContent === "alpha" && !detail.querySelector(".provider-accounts");
			});
			expect(await alerts.evaluate(stop => stop())).toBe(false);
			await alerts.dispose();
			expect(await page.$('dialog.providers-dialog [role="alert"]')).toBeNull();
			await clickInDialog(page, "All providers");
			await page.waitForSelector('.providers-panel[data-step="list"] .provider-row[data-provider-id="beta"]');
			expect(await page.$('.provider-row[data-provider-id="alpha"]')).toBeNull();
		} finally {
			await context.close();
		}
	}, 30000);
});
