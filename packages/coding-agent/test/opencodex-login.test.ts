import { expect, spyOn, test } from "bun:test";
import { runAuthBrokerCommand } from "../src/cli/auth-broker-cli";
import { SelectorController } from "../src/modes/controllers/selector-controller";

test("OpenCodex login reports proxy status without an origin or credential write", async () => {
	using _fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
	const messages: string[] = [];
	const controller = new SelectorController({
		session: {
			modelRegistry: { authStorage: { listCredentialInventory: () => [], listCredentialRemovalTargets: () => [] } },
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
