import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { getProjectDir, setProjectDir, TempDir } from "@gajae-code/utils";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { runRootCommand } from "../src/main";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "../src/sdk/session";
import { SubsessionService } from "../src/sdk/subsession-service";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { EventBus } from "../src/utils/event-bus";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected bundled test model");

async function captureOptions(dir: string, flags: string[]): Promise<CreateAgentSessionOptions> {
	const previous = getProjectDir();
	setProjectDir(dir);
	const auth = await AuthStorage.create(path.join(dir, "auth.db"));
	const settings = await Settings.loadForScope({ cwd: dir, agentDir: dir });
	settings.override("marketplace.autoUpdate", "off");
	settings.override("startup.checkUpdate", false);
	let captured: CreateAgentSessionOptions | undefined;
	try {
		// Print is only a startup harness here: no production child factory exists yet.
		await runRootCommand(
			parseArgs(["--print", "--no-session", "--no-tools", "--no-lsp", "--no-skills", "--no-rules", ...flags]),
			[],
			{
				createAgentSession: async options => {
					captured = options;
					return {
						session: {
							sessionId: "consent-startup",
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
			},
		);
	} finally {
		auth.close();
		setProjectDir(previous);
	}
	if (!captured) throw new Error("Session options were not captured");
	return captured;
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
