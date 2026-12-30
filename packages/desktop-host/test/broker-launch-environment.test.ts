import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { brokerLaunchEnvironment, prepareDesktopEnvironment } from "../src/environment-policy";

/** What a Host launched from a user's shell inherits, plus the desktop's own settings. */
const inherited = () => ({
	PATH: "/app/bin:/usr/bin",
	HOME: "/Users/someone",
	ANTHROPIC_API_KEY: "user-key",
	GJC_SESSION_OWNERSHIP: "observe",
	GJC_DESKTOP_DATA_DIR: "/data",
	GJC_DESKTOP_TRACE: "1",
	GJC_DESKTOP_AGENT_DIR: "/agents/desktop",
});

test("a broker the Host launches gets the user's environment, without the desktop's own settings", () => {
	const prepared: Record<string, string | undefined> = inherited();
	const agentDir = prepareDesktopEnvironment(prepared, "/data");
	// The Host sanitizes its own environment...
	expect(prepared.ANTHROPIC_API_KEY).toBeUndefined();
	const broker = brokerLaunchEnvironment(inherited(), prepared, agentDir);
	// ...but the broker, and the hosts it launches for other sessions, see the user's.
	expect(broker).toEqual({
		PATH: "/app/bin:/usr/bin",
		HOME: "/Users/someone",
		ANTHROPIC_API_KEY: "user-key",
		GJC_SESSION_OWNERSHIP: "observe",
		// The agent directory the Host resolved, so the broker and the app share one.
		GJC_CODING_AGENT_DIR: "/agents/desktop",
		PI_CODING_AGENT_DIR: "/agents/desktop",
	});
	// Nothing the Host sets for itself reaches the broker.
	expect(broker).not.toHaveProperty("GJC_LOG_DIR");
	expect(broker).not.toHaveProperty("USERPROFILE");
});

test("a shared broker preserves a caller-supplied project-MCP restriction", () => {
	const caller = { ...inherited(), GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN: "1" };
	const prepared: Record<string, string | undefined> = { ...caller };
	const agentDir = prepareDesktopEnvironment(prepared, "/data");
	// The Host sanitizes its own environment, including the caller's restriction...
	expect(prepared).not.toHaveProperty("GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN");
	const broker = brokerLaunchEnvironment(caller, prepared, agentDir);
	// ...but a restriction the broker inherited from its caller survives unchanged.
	expect(broker.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN).toBe("1");
});

test("both Host preparation passes preserve SDK opt-outs without forwarding routing overrides", () => {
	for (const isolated of ["0", "1"]) {
		const prepared: Record<string, string | undefined> = {
			...inherited(),
			GJC_DESKTOP_ISOLATED: isolated,
			GJC_SDK_DISABLE: "1",
			GJC_SDK_BROKER_AUTOSTART: "0",
			GJC_SDK_SESSION_COMMAND: "/unexpected/command",
		};
		for (let pass = 0; pass < 2; pass++) {
			prepareDesktopEnvironment(prepared, "/data");
			expect(prepared.GJC_SDK_DISABLE).toBe("1");
			expect(prepared.GJC_SDK_BROKER_AUTOSTART).toBe("0");
			expect(prepared.GJC_SDK_SESSION_COMMAND).toBeUndefined();
		}
	}
});

test("both Host preparation passes preserve an operator session-ownership override", () => {
	for (const isolated of ["0", "1"]) {
		const prepared: Record<string, string | undefined> = {
			...inherited(),
			GJC_DESKTOP_ISOLATED: isolated,
			GJC_SESSION_OWNERSHIP: "off",
		};
		for (let pass = 0; pass < 2; pass++) {
			const agentDir = prepareDesktopEnvironment(prepared, "/data");
			expect(prepared.GJC_SESSION_OWNERSHIP).toBe("off");
			const broker = brokerLaunchEnvironment({ ...prepared }, prepared, agentDir);
			expect(broker.GJC_SESSION_OWNERSHIP).toBe("off");
		}
	}
});

test("a project dotenv policy value does not reach the Host or broker", () => {
	const previous = process.cwd();
	const project = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-desktop-env-policy-"));
	try {
		fs.writeFileSync(path.join(project, ".env"), "GJC_SESSION_OWNERSHIP=off\n");
		process.chdir(project);
		const prepared: Record<string, string | undefined> = { ...inherited(), GJC_SESSION_OWNERSHIP: "off" };
		const inheritedForBroker = { ...prepared };
		const agentDir = prepareDesktopEnvironment(prepared, "/data");
		expect(prepared.GJC_SESSION_OWNERSHIP).toBeUndefined();
		for (const isolated of ["0", "1"]) {
			const broker = brokerLaunchEnvironment(
				{ ...inheritedForBroker, GJC_DESKTOP_ISOLATED: isolated },
				{ ...prepared, GJC_DESKTOP_ISOLATED: isolated },
				agentDir,
			);
			expect(broker.GJC_SESSION_OWNERSHIP).toBeUndefined();
		}
	} finally {
		process.chdir(previous);
		fs.rmSync(project, { recursive: true, force: true });
	}
});

test("both Host preparation passes retain only restrictive ACP permission settings", () => {
	for (const mode of ["deny", " DENY ", "invalid", "allow", " ", undefined]) {
		const prepared: Record<string, string | undefined> = {
			...inherited(),
			GJC_AGY_PERMISSION_MODE: mode,
			GJC_DEVIN_PERMISSION_MODE: mode,
			DEVIN_PERMISSION_MODE: " Normal ",
			GJC_DEVIN_CLI_PATH: "/unexpected/devin",
			GJC_AGY_CLI_PATH: "/unexpected/agy",
		};
		const expected = mode === "deny" || mode === " DENY " || mode === "invalid" ? "deny" : undefined;
		for (let pass = 0; pass < 2; pass++) {
			prepareDesktopEnvironment(prepared, "/data");
			expect(prepared.GJC_DEVIN_PERMISSION_MODE).toBe(expected);
			expect(prepared.GJC_AGY_PERMISSION_MODE).toBe(expected);
			expect(prepared.DEVIN_PERMISSION_MODE).toBe("normal");
			expect(prepared.GJC_DEVIN_CLI_PATH).toBeUndefined();
			expect(prepared.GJC_AGY_CLI_PATH).toBeUndefined();
		}
	}
	const prepared: Record<string, string | undefined> = { DEVIN_PERMISSION_MODE: "auto" };
	prepareDesktopEnvironment(prepared, "/data");
	expect(prepared.DEVIN_PERMISSION_MODE).toBeUndefined();
});

test("an isolated QA Host's broker keeps the Host's hermetic roots", () => {
	const isolated = { ...inherited(), GJC_DESKTOP_ISOLATED: "1" };
	const prepared: Record<string, string | undefined> = { ...isolated };
	const agentDir = prepareDesktopEnvironment(prepared, "/data");
	const broker = brokerLaunchEnvironment(isolated, prepared, agentDir);
	expect(broker.HOME).toBe("/data/home");
	expect(broker.GJC_CODING_AGENT_DIR).toBe("/data/agent");
	expect(broker).not.toHaveProperty("ANTHROPIC_API_KEY");
	expect(broker).not.toHaveProperty("GJC_DESKTOP_ISOLATED");
	expect(broker).not.toHaveProperty("GJC_DESKTOP_DATA_DIR");
	expect(broker.GJC_DISABLE_PROJECT_PLUGINS).toBe("1");
	expect(broker.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN).toBe("1");
});
