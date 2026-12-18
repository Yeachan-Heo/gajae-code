import { expect, mock, spyOn, test } from "bun:test";
import { runAuthBrokerCommand } from "../src/cli/auth-broker-cli";
import { SelectorController } from "../src/modes/controllers/selector-controller";

test("OpenCodex login reports proxy status without an origin or credential write", async () => {
	using _fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
	const messages: string[] = [];
	const controller = new SelectorController({
		session: {
			modelRegistry: {
				authStorage: { listCredentialInventory: () => [], listCredentialRemovalTargets: () => [] },
				refresh: async () => {},
				refreshProvider: async () => {},
			},
		},
		showStatus: (message: string) => messages.push(message),
		showError: (message: string) => {
			throw new Error(message);
		},
	} as unknown as ConstructorParameters<typeof SelectorController>[0]);
	await controller.showOAuthSelector("login", "opencodex");
	expect(messages.at(-1)).toContain("OpenCodex is unavailable");

	using output = spyOn(process.stdout, "write").mockReturnValue(true);
	await runAuthBrokerCommand({ action: "login", flags: { provider: "opencodex" } });
	const text = output.mock.calls.map(call => call[0]).join("");
	expect(text).toContain("OpenCodex is unavailable");
	expect(text).not.toContain("Credentials saved");
});

test("OpenCodex URL-only login forces an online model refresh after successful proxy status without writing credentials", async () => {
	const healthy = async (input: string | URL | Request) => {
		const url = new URL(String(input));
		return Response.json({ ok: true, version: "opencodex", port: Number(url.port) });
	};
	using _fetch = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(healthy, { preconnect: fetch.preconnect }),
	);
	const messages: string[] = [];
	const refreshStarted = Promise.withResolvers<void>();
	const refreshFinished = Promise.withResolvers<void>();
	const login = mock(async () => {});
	const getCredentialBaseUrl = mock(() => "http://127.0.0.1:8080/v1");
	const refresh = mock(async (_strategy: string, _sessionId: string) => {});
	const refreshProvider = mock(async (_providerId: string, _strategy: string, _sessionId: string) => {
		expect(messages.at(-1)).toContain("OpenCodex is available at http://");
		refreshStarted.resolve();
		await refreshFinished.promise;
	});
	const controller = new SelectorController({
		session: {
			credentialSessionId: "opencodex-url-only-session",
			modelRegistry: {
				authStorage: { listCredentialInventory: () => [], listCredentialRemovalTargets: () => [], login },
				getCredentialBaseUrl,
				refresh,
				refreshProvider,
			},
		},
		showStatus: (message: string) => messages.push(message),
		showError: (message: string) => {
			throw new Error(message);
		},
	} as unknown as ConstructorParameters<typeof SelectorController>[0]);
	let completed = false;
	const pendingLogin = controller.showOAuthSelector("login", "opencodex").then(() => {
		completed = true;
	});
	await refreshStarted.promise;
	try {
		await Bun.sleep(0);
		expect(completed).toBe(false);
		expect(refreshProvider.mock.calls).toEqual([["opencodex", "online", "opencodex-url-only-session"]]);
		expect(refresh).not.toHaveBeenCalled();
	} finally {
		refreshFinished.resolve();
		await pendingLogin;
	}
	expect(completed).toBe(true);
	expect(getCredentialBaseUrl).not.toHaveBeenCalled();
	expect(login).not.toHaveBeenCalled();
});
