/**
 * A process that sanitizes its own environment (an application embedding the SDK) names the
 * environment a broker it launches starts from.
 */
import { afterEach, expect, test } from "bun:test";
import { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } from "../src/sdk/broker/ensure";
import type { SdkInternalSpawnCommand } from "../src/sdk/broker/runtime";

const command: SdkInternalSpawnCommand = {
	kind: "compiled",
	file: "gjc",
	args: ["sdk", "broker-internal"],
	env: { OWN_PROCESS_ONLY: "1" },
};

afterEach(() => {
	setBrokerLaunchEnvironment(undefined);
});

test("a broker launched without an explicit environment starts from the one the process names, scrubbed as usual", () => {
	expect(brokerSpawnEnvironmentForTest(command)).toEqual({ OWN_PROCESS_ONLY: "1" });
	setBrokerLaunchEnvironment({ PROVIDER_API_KEY: "user-key", BUN_OPTIONS: "--inspect", GJC_SESSION_ID: "starter" });
	const launched = brokerSpawnEnvironmentForTest(command);
	// The user's environment reaches the broker; the session that started it and Bun flags do not.
	expect(launched.PROVIDER_API_KEY).toBe("user-key");
	expect(launched).not.toHaveProperty("OWN_PROCESS_ONLY");
	expect(launched).not.toHaveProperty("BUN_OPTIONS");
	expect(launched).not.toHaveProperty("GJC_SESSION_ID");
	// An explicit environment still wins.
	expect(brokerSpawnEnvironmentForTest(command, { EXPLICIT: "1" })).toEqual({ EXPLICIT: "1" });
});
