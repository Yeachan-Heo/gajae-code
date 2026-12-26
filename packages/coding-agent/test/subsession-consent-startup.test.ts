import { describe, expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { getProjectDir, setProjectDir, TempDir } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { runRootCommand } from "../src/main";
import { createParentCapabilityGrant } from "../src/sdk/broker/parent-capability";
import { SdkClientError } from "../src/sdk/client/client";
import { registerParentHostCleanup, SessionSdkSessionRuntime } from "../src/sdk/host/session-runtime";
import { PersistentParentBrokerConnection } from "../src/sdk/lifecycle/parent-connection";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "../src/sdk/session";
import { bindSessionSubsessions, sessionSubsessions } from "../src/sdk/subsession-bootstrap";
import { SubsessionError, SubsessionService } from "../src/sdk/subsession-service";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { SubsessionTool } from "../src/tools/subsession";
import { EventBus } from "../src/utils/event-bus";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected bundled test model");

async function captureOptionsForArgs(dir: string, argv: string[]): Promise<CreateAgentSessionOptions> {
	const previous = getProjectDir();
	setProjectDir(dir);
	const auth = await AuthStorage.create(path.join(dir, "auth.db"));
	const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
	settings.override("marketplace.autoUpdate", "off");
	settings.override("startup.checkUpdate", false);
	let captured: CreateAgentSessionOptions | undefined;
	try {
		// Print captures trusted CLI options without starting an interactive host.
		await runRootCommand(parseArgs(argv), [], {
			createAgentSession: async options => {
				captured = options;
				return {
					session: {
						sessionId: "consent-startup",
						getBackgroundActivity: () => undefined,
						model,
						dispose: async () => {},
						subscribe: () => () => {},
					} as unknown as AgentSession,
					extensionsResult: {},
					setToolUIContext: () => {},
					eventBus: new EventBus(),
				} as unknown as CreateAgentSessionResult;
			},
			discoverAuthStorage: async () => auth,
			settings,
			suppressProcessExit: true,
			initTheme: async () => {},
			readPipedInput: async () => undefined,
			runStartupCredentialAutoImportIfNeeded: async () => undefined,
			getChangelogForDisplay: async () => undefined,
			runPrintMode: async () => {},
		});
	} finally {
		auth.close();
		setProjectDir(previous);
	}
	if (!captured) throw new Error("Session options were not captured");
	return captured;
}

async function captureOptions(dir: string, flags: string[]): Promise<CreateAgentSessionOptions> {
	return captureOptionsForArgs(dir, [
		"--print",
		"--no-session",
		"--no-tools",
		"--no-lsp",
		"--no-skills",
		"--no-rules",
		...flags,
	]);
}

function admission(options: CreateAgentSessionOptions) {
	const attempts: string[] = [];
	const service = new SubsessionService(
		{
			spawn: async () => {
				attempts.push("spawn");
				throw new Error("existing authority gate");
			},
		},
		{
			connect: async () => {
				attempts.push("connect");
			},
			assertCurrent: () => {
				attempts.push("assertCurrent");
			},
			close: async () => {},
		},
		options,
	);
	return { service, attempts };
}

describe("trusted persisted-child consent startup", () => {
	test("host shutdown fences the bound service and joins transition cleanup", async () => {
		using temp = TempDir.createSync("@gjc-parent-host-");
		const cwd = temp.path();
		const sessionManager = SessionManager.inMemory(cwd);
		const sessionId = sessionManager.getSessionId();
		const grant = await createParentCapabilityGrant(sessionId, cwd);
		let transition: (() => Promise<void> | void) | undefined;
		const session = {
			registerToolSessionTransitionCleanup(cleanup: () => Promise<void> | void) {
				transition = cleanup;
			},
		} as unknown as AgentSession;
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const cleanup = bindSessionSubsessions(session, {
			agentDir: cwd,
			cwd,
			sessionManager,
			grant,
			allowPersistedChildren: true,
			jobs: { manager, ownerId: sessionId },
		});
		const verify = grant.verify.bind(grant);
		registerParentHostCleanup(verify, cleanup);
		const runtime = new SessionSdkSessionRuntime({
			parentCapabilityVerify: verify,
			transport: {
				sessionId,
				stateRoot: cwd,
				token: crypto.randomUUID(),
				onFrame: () => undefined,
				sendFrame: () => {},
				start: async () => ({ url: "ws://127.0.0.1" }),
				stop: async () => {},
			},
		});
		await runtime.start();
		const bound = sessionSubsessions(session);
		expect(bound).toBeDefined();
		expect(bound).not.toHaveProperty("dispose");
		const stopped = runtime.stop();
		expect(sessionSubsessions(session)).toBeUndefined();
		expect(() => grant.capability).toThrow("revoked");
		expect(() => bound!.spawn({ requestKey: "late", prompt: "hello" })).toThrow("closing");
		expect(transition).toBeDefined();
		await Promise.all([transition!(), stopped]);
		await manager.dispose();
	});

	test("bound session getter reconciles an uncertain spawn with the original request key", async () => {
		using temp = TempDir.createSync("@gjc-bound-reconcile-");
		const cwd = temp.path();
		const sessionManager = SessionManager.inMemory(cwd);
		const sessionId = sessionManager.getSessionId();
		const grant = await createParentCapabilityGrant(sessionId, cwd);
		const session = {
			isDisposed: false,
			registerToolSessionTransitionCleanup: () => () => {},
		} as unknown as AgentSession;
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const keys: string[] = [];
		const connect = spyOn(PersistentParentBrokerConnection.prototype, "connect").mockResolvedValue(undefined);
		const assertCurrent = spyOn(PersistentParentBrokerConnection.prototype, "assertCurrent").mockImplementation(
			() => {},
		);
		const spawn = spyOn(PersistentParentBrokerConnection.prototype, "spawn").mockImplementation(
			async (_input, key) => {
				keys.push(key);
				if (keys.length === 1) throw new SdkClientError("terminal_uncertain", "lost acknowledgement");
				throw new SubsessionError("unavailable", "stop after retry");
			},
		);
		const reconcileSpawn = spyOn(PersistentParentBrokerConnection.prototype, "reconcileSpawn").mockRejectedValue(
			new Error("reconcile unavailable"),
		);
		const cleanup = bindSessionSubsessions(session, {
			agentDir: cwd,
			cwd,
			sessionManager,
			grant,
			allowPersistedChildren: true,
			jobs: { manager, ownerId: sessionId },
		});
		const bound = sessionSubsessions(session);
		expect(bound).toBeDefined();
		expect(typeof bound!.reconcile).toBe("function");
		const tool = new SubsessionTool(() => sessionSubsessions(session));
		try {
			const uncertain = await tool.execute("call-one", { action: "spawn", prompt: "start" });
			expect(uncertain.isError).toBe(true);
			const reference = (uncertain.details?.error as { reference?: unknown } | undefined)?.reference;
			if (typeof reference !== "string") throw new Error("uncertain spawn did not return a reference");
			const retry = await tool.execute("call-two", { action: "reconcile", reference });
			expect(retry.isError).toBe(true);
			expect(keys).toEqual([reference, reference]);
		} finally {
			await cleanup();
			await manager.dispose();
			connect.mockRestore();
			assertCurrent.mockRestore();
			spawn.mockRestore();
			reconcileSpawn.mockRestore();
		}
	});

	test("actual CLI options reach the service gate and do not carry across invocations", async () => {
		using temp = TempDir.createSync("@gjc-consent-startup-");
		const allowed = admission(await captureOptions(temp.path(), ["--allow-persisted-children"]));
		await expect(allowed.service.spawn({ requestKey: "one", prompt: "hello" })).rejects.toThrow(
			"existing authority gate",
		);
		expect(allowed.attempts).toEqual(["connect", "assertCurrent", "spawn"]);
		const denied = admission(await captureOptions(temp.path(), []));
		expect(() => denied.service.spawn({ requestKey: "two", prompt: "hello" })).toThrow("--allow-persisted-children");
		expect(denied.attempts).toEqual([]);
	});

	test("saved print sessions with a non-subsession tool allowlist keep the ordinary SDK host", async () => {
		using temp = TempDir.createSync("@gjc-print-sdk-host-");
		const options = await captureOptionsForArgs(temp.path(), [
			"--print",
			"--tools",
			"read",
			"--no-lsp",
			"--no-skills",
			"--no-rules",
		]);
		expect(options.sdkHostModeSupported).toBe(true);
		expect(options.toolNames).toEqual(["read"]);
	});

	test("one-shot print sessions without tools or persistence keep the ordinary SDK host", async () => {
		using temp = TempDir.createSync("@gjc-print-sdk-host-oneshot-");
		const options = await captureOptions(temp.path(), []);
		expect(options.sdkHostModeSupported).toBe(true);
	});

	test("environment and project settings cannot supply consent", async () => {
		using temp = TempDir.createSync("@gjc-consent-untrusted-");
		await Bun.write(path.join(temp.path(), ".gjc", "config.yml"), "allowPersistedChildren: true\n");
		const previous = process.env.GJC_ALLOW_PERSISTED_CHILDREN;
		process.env.GJC_ALLOW_PERSISTED_CHILDREN = "true";
		try {
			const denied = admission(await captureOptions(temp.path(), []));
			expect(() => denied.service.spawn({ requestKey: "three", prompt: "hello" })).toThrow(
				"--allow-persisted-children",
			);
			expect(denied.attempts).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.GJC_ALLOW_PERSISTED_CHILDREN;
			else process.env.GJC_ALLOW_PERSISTED_CHILDREN = previous;
		}
	});
});
