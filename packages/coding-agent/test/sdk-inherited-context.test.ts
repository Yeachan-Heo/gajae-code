import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { AuthStorage, getBundledModel } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { getAgentDbPath } from "@gajae-code/utils";
import * as z from "zod/v4";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import * as mcpClient from "../src/runtime-mcp/client";
import { computeMCPImplementationIdentity } from "../src/runtime-mcp/pool-key";
import { MCPTool } from "../src/runtime-mcp/tool-bridge";
import type { MCPServerConnection, MCPToolDefinition } from "../src/runtime-mcp/types";
import { HOSTED_CHILDREN_MAX_DEPTH } from "../src/sdk/broker/spawn-authority";
import {
	credentialStoreFingerprint,
	filterInheritedContextTools,
	hostedChildToolAllowlist,
	INHERITED_CONTEXT_INSTALL_V1,
	INHERITED_CONTEXT_INSTALL_V2,
	type InheritedContext,
	type InheritedContextBinding,
	InheritedContextGate,
	type InheritedContextV1,
	type InheritedContextV2,
	inheritedContextForVersion,
	inheritedContextFrame,
	inheritedContextGrantsProcessExecution,
	inheritedContextProcessExecution,
	isInheritedContext,
	isInheritedContextV1,
	isInheritedContextV2,
	isInheritedLaunchBinding,
	isInheritedRuntimeAuth,
	MAX_SEALED_RUNTIME_AUTH_CIPHERTEXT_CHARS,
	openRuntimeAuth,
	scopedSeedAbortInput,
	sealRuntimeAuth,
} from "../src/sdk/inherited-context";
import { discoverAuthStorage } from "../src/sdk/session";
import { AgentSession } from "../src/session/agent-session";
import { convertToLlm } from "../src/session/messages";
import { createSdkRunCapability } from "../src/session/sdk-run-capability-internal";
import { SessionManager } from "../src/session/session-manager";
import { getAuthBrokerTokenFilePath } from "../src/session/startup-auth-config";
import type { ToolSession } from "../src/tools";
import { createHostedChildCredentialBoundary } from "../src/tools/credential-boundary";
import { FindTool } from "../src/tools/find";
import { runWithCredentialBoundary } from "../src/tools/path-utils";
import { ReadTool } from "../src/tools/read";
import { SearchTool } from "../src/tools/search";
import { WriteTool } from "../src/tools/write";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();
const key = "b".repeat(64);
const binding: InheritedContextBinding = {
	childId: "child-identity-123456",
	leaseId: "lease-identity-123456",
	grantEpoch: "grant-identity-123456",
};
const context: InheritedContextV2 = {
	version: 2,
	agentDir: "/test/agent",
	auth: "persisted",
	authStore: credentialStoreFingerprint("persisted-store"),
	credentialRowId: 1,
	enableMcpAutoload: true,
	modelId: "anthropic/claude-sonnet-4-5",
	tools: ["read", "write", "bash"],
	mcpTools: {},
	readOnly: false,
	plan: false,
	processExecution: true,
};
function gate(enableMcpAutoload = true) {
	const value = new InheritedContextGate(
		key,
		{ ...binding, credentialRowId: context.credentialRowId, enableMcpAutoload },
		context.agentDir,
		context.modelId,
	);
	value.bindCredentialStore("persisted-store");
	return value;
}

describe("private inherited context", () => {
	it("includes subsession in signed child tools only while the child may spawn within the root depth budget", () => {
		const active = ["read", "write", "bash", "subsession", "goal"];
		expect(hostedChildToolAllowlist(active, 1, false)).toEqual(["read", "write", "bash", "subsession", "goal"]);
		expect(hostedChildToolAllowlist(active, 1, true)).toEqual(["read", "write", "bash", "subsession"]);
		expect(hostedChildToolAllowlist(active, HOSTED_CHILDREN_MAX_DEPTH, false)).toEqual([
			"read",
			"write",
			"bash",
			"goal",
		]);
		expect(hostedChildToolAllowlist(active, 1, false, ["fs.readTextFile", "fs.writeTextFile", "terminal"])).toEqual([
			"subsession",
			"goal",
		]);
	});

	it("rejects missing or malformed MCP policy before launch and installation", () => {
		for (const enableMcpAutoload of [undefined, null, "false", 0]) {
			expect(isInheritedLaunchBinding({ ...binding, credentialRowId: 1, enableMcpAutoload })).toBe(false);
			expect(isInheritedContext({ ...context, enableMcpAutoload })).toBe(false);
		}
		expect(isInheritedLaunchBinding({ ...binding, enableMcpAutoload: true })).toBe(true);
		for (const credentialRowId of [undefined, null, 0, -1, 1.5]) {
			if (credentialRowId !== undefined) {
				const sample = { ...binding, enableMcpAutoload: true, credentialRowId };
				expect(isInheritedLaunchBinding(sample)).toBe(false);
				expect(isInheritedContext({ ...context, credentialRowId })).toBe(false);
			}
		}
		const v1: InheritedContextV1 = {
			version: 1,
			agentDir: context.agentDir,
			auth: context.auth,
			authStore: context.authStore,
			credentialRowId: context.credentialRowId,
			enableMcpAutoload: context.enableMcpAutoload,
			modelId: context.modelId,
			tools: context.tools,
			mcpTools: context.mcpTools,
			readOnly: context.readOnly,
			plan: context.plan,
		};
		expect(isInheritedContext(v1)).toBe(true);
		expect(isInheritedContextV1(v1)).toBe(true);
		expect(isInheritedContextV2(v1)).toBe(false);
		expect(isInheritedContext({ ...v1, processExecution: true })).toBe(false);
		expect(isInheritedContext({ ...context, processExecution: "true" })).toBe(false);
		expect(isInheritedContext({ ...context, version: 1 })).toBe(false);
	});

	it("derives local process-execution authority only from explicit local execution tools", () => {
		expect(inheritedContextProcessExecution(["read", "write", "subsession"])).toBe(false);
		expect(inheritedContextProcessExecution(["read", "subsession", "write"])).toBe(false);
		expect(inheritedContextProcessExecution(["read", "ssh", "subsession"])).toBe(false);
		expect(inheritedContextProcessExecution(["ssh", "browser", "task", "subagent"])).toBe(false);
		expect(inheritedContextProcessExecution(["read", "bash", "subsession"])).toBe(true);
		expect(inheritedContextProcessExecution(["read", "subsession", "python"])).toBe(true);
	});

	it("versions inherited-context signatures and preserves V1 compatibility", () => {
		const v1: InheritedContextV1 = {
			version: 1,
			agentDir: context.agentDir,
			auth: context.auth,
			authStore: context.authStore,
			credentialRowId: context.credentialRowId,
			enableMcpAutoload: context.enableMcpAutoload,
			modelId: context.modelId,
			tools: context.tools,
			mcpTools: context.mcpTools,
			readOnly: context.readOnly,
			plan: context.plan,
		};
		const legacyChild = gate();
		expect(legacyChild.install(inheritedContextFrame(key, binding, v1))).toBe(true);
		const child = gate();
		expect(child.install(inheritedContextFrame(key, binding, context))).toBe(true);
		const projection = inheritedContextForVersion(context, 1);
		expect(projection.version).toBe(1);
		expect(isInheritedContextV1(projection)).toBe(true);
		// Projected V1 omits the execution bit and is signed under the V1 domain.
		const projectedChild = gate();
		expect(projectedChild.install(inheritedContextFrame(key, binding, projection))).toBe(true);
		// V2 signs the execution bit; mutating it without a new signature is rejected.
		const tamperedChild = gate();
		expect(
			tamperedChild.install({
				...inheritedContextFrame(key, binding, context),
				context: { ...context, processExecution: false },
			}),
		).toBe(false);
		const deniedChild = gate();
		expect(deniedChild.install(inheritedContextFrame(key, binding, { ...context, processExecution: false }))).toBe(
			true,
		);
		expect(inheritedContextGrantsProcessExecution(context)).toBe(true);
		expect(inheritedContextGrantsProcessExecution(projection)).toBe(false);
		expect(INHERITED_CONTEXT_INSTALL_V1).not.toBe(INHERITED_CONTEXT_INSTALL_V2);
	});

	it("pins the launch policy and authenticates it independently in the installed context", () => {
		const disabled = { ...context, enableMcpAutoload: false };
		const child = gate(false);
		const enabledFrame = inheritedContextFrame(key, binding, context);
		expect(child.install(enabledFrame)).toBe(false);
		expect(child.install({ ...enabledFrame, context: disabled })).toBe(false);
		const wrongRow = inheritedContextFrame(key, binding, { ...disabled, credentialRowId: 2 });
		expect(child.install(wrongRow)).toBe(false);
		expect(child.install(inheritedContextFrame(key, binding, disabled))).toBe(true);
	});

	it("authenticates seed abort to the installed child, lease, epoch and exact token", () => {
		const child = gate();
		const token = "command-seed:turn-seed";
		const input = scopedSeedAbortInput(key, binding, token);
		expect(child.seedAbortRun(input)).toBeUndefined();
		child.install(inheritedContextFrame(key, binding, context));
		expect(child.seedAbortRun(input)).toBe(token);
		for (const field of ["childId", "leaseId", "grantEpoch"] as const) {
			expect(
				child.seedAbortRun(scopedSeedAbortInput(key, { ...binding, [field]: "foreign-identity-123456" }, token)),
			).toBeUndefined();
		}
		expect(child.seedAbortRun({ ...input, expectedSdkRunToken: "command-human:turn-human" })).toBeUndefined();
		expect(child.seedAbortRun({ ...input, operator: true })).toBeUndefined();
		expect(child.seedAbortRun(scopedSeedAbortInput("c".repeat(64), binding, token))).toBeUndefined();
	});

	describe("seed ownership", () => {
		let auth: AuthStorage;
		let registry: ModelRegistry;
		let session: AgentSession;
		const child = gate();
		const seedStarted = Promise.withResolvers<void>();
		const releaseSeed = Promise.withResolvers<void>();
		const humanStarted = Promise.withResolvers<void>();
		const releaseHuman = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async () => {
					seedStarted.resolve();
					await releaseSeed.promise;
					return { content: ["seed"] };
				},
				async () => {
					humanStarted.resolve();
					await releaseHuman.promise;
					return { content: ["human"] };
				},
			],
		});

		// Keep cold database and synchronous catalog loading outside the two live turns.
		beforeAll(async () => {
			const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-seed-abort-"));
			auth = await AuthStorage.create(path.join(cwd, "auth.db"));
			await auth.set("anthropic", { type: "api_key", key: "test-persisted-key" });
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const settings = Settings.isolated({ "compaction.enabled": false });
			settings.setModelRole("default", `${model.provider}/${model.id}`);
			registry = new ModelRegistry(auth, path.join(cwd, "models.yml"), settings, { automaticRefresh: false });
			session = new AgentSession({
				agent: new Agent({
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
					getApiKey: () => "test-key",
					streamFn: mock.stream,
				}),
				sessionManager: SessionManager.inMemory(cwd),
				settings,
				modelRegistry: registry,
				inheritedContext: child,
			});
		});

		afterAll(async () => {
			try {
				await session?.dispose();
			} finally {
				await registry?.dispose();
				auth?.close();
			}
		});

		async function waitForStream(started: Promise<void>, turn: Promise<void>) {
			await Promise.race([
				started,
				turn.then(() => {
					throw new Error("Turn settled before entering the mock stream");
				}),
			]);
		}

		it("atomically aborts the actual seed run, never an unrelated human successor", async () => {
			expect(child.install(inheritedContextFrame(key, binding, context))).toBe(true);
			let seed: Promise<void> | undefined;
			let human: Promise<void> | undefined;
			try {
				seed = session.sendUserMessage("seed", {
					sdkRunCapability: createSdkRunCapability("command-seed:turn-seed"),
				});
				await waitForStream(seedStarted.promise, seed);
				expect(session.abortInheritedSeed("command-other:turn-other")).toBe(false);
				expect(mock.calls[0]!.options!.signal!.aborted).toBe(false);
				expect(session.abortInheritedSeed("command-seed:turn-seed")).toBe(true);
				expect(mock.calls[0]!.options!.signal!.aborted).toBe(true);
				releaseSeed.resolve();
				await seed;
				await session.waitForIdle();
				human = session.sendUserMessage("human successor");
				await waitForStream(humanStarted.promise, human);
				expect(session.abortInheritedSeed("command-seed:turn-seed")).toBe(false);
				expect(mock.calls[1]!.options!.signal!.aborted).toBe(false);
				releaseHuman.resolve();
				await human;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(2);
			} finally {
				releaseSeed.resolve();
				releaseHuman.resolve();
				await Promise.allSettled([seed, human]);
			}
		});
	});

	it("filters arbitrary-process tools out of parent-advertised inherited tools", () => {
		expect(
			filterInheritedContextTools([
				"read",
				"write",
				"bash",
				"eval",
				"python",
				"ssh",
				"recipe",
				"monitor",
				"bisect",
				"debug",
				"lsp",
				"browser",
				"computer",
				"subagent",
				"subsession",
				"task",
				"find",
				"search",
			]),
		).toEqual(["read", "write", "find", "search"]);
	});

	it("denies arbitrary-process tools even when a signed context lists them", () => {
		for (const name of [
			"bash",
			"eval",
			"python",
			"ssh",
			"recipe",
			"monitor",
			"bisect",
			"debug",
			"lsp",
			"browser",
			"computer",
			"subagent",
			"subsession",
			"task",
		]) {
			const child = gate();
			expect(child.install(inheritedContextFrame(key, binding, { ...context, tools: [name] }))).toBe(true);
			expect(() => child.assertTool(name)).toThrow("inherited parent restrictions");
		}
	});

	it("binds inherited MCP tools to parent server implementation identities", () => {
		const child = gate();
		const identity = "d".repeat(64);
		const mcpContext: InheritedContext = {
			...context,
			tools: ["read", "mcp__remote_read"],
			mcpTools: { mcp__remote_read: identity },
		};
		expect(isInheritedContext(mcpContext)).toBe(true);
		expect(isInheritedContext({ ...context, mcpTools: undefined })).toBe(false);
		expect(isInheritedContext({ ...context, mcpTools: [] })).toBe(false);
		expect(isInheritedContext({ ...context, mcpTools: { mcp__remote_read: "not-hex" } })).toBe(false);
		expect(isInheritedContext({ ...context, mcpTools: { "mcp__remote read": identity } })).toBe(false);
		const frame = inheritedContextFrame(key, binding, mcpContext);
		expect(
			child.install({
				...frame,
				context: {
					...(frame.context as InheritedContext),
					mcpTools: { mcp__remote_read: "e".repeat(64) },
				},
			}),
		).toBe(false);
		expect(child.install(frame)).toBe(true);
		expect(() => child.assertTool("mcp__remote_read", "e".repeat(64))).toThrow("inherited parent restrictions");
		expect(() => child.assertTool("mcp__remote_read", null)).toThrow("inherited parent restrictions");
		expect(() => child.assertTool("mcp__remote_read")).toThrow("inherited parent restrictions");
		expect(() => child.assertTool("mcp__remote_read", identity)).not.toThrow();
	});

	it("binds inherited MCP OAuth client credentials into implementation identity", () => {
		const base = {
			type: "http" as const,
			url: "https://h.example/mcp",
			auth: {
				type: "oauth" as const,
				credentialId: "credential-a",
				tokenUrl: "https://h.example/token",
				clientId: "client-a",
				clientSecret: "secret-a",
			},
		};
		const baseline = computeMCPImplementationIdentity("remote", base);
		expect(baseline).toMatch(/^[a-f0-9]{64}$/);
		expect(baseline).not.toContain("secret-a");
		expect(computeMCPImplementationIdentity("remote", base)).toBe(baseline);
		expect(
			computeMCPImplementationIdentity("remote", {
				...base,
				auth: { ...base.auth, clientId: "client-b" },
			}),
		).not.toBe(baseline);
		expect(
			computeMCPImplementationIdentity("remote", {
				...base,
				auth: { ...base.auth, clientSecret: "secret-b" },
			}),
		).not.toBe(baseline);
		expect(
			computeMCPImplementationIdentity("remote", {
				...base,
				oauth: { clientId: "oauth-client" },
			}),
		).not.toBe(baseline);
		expect(
			computeMCPImplementationIdentity("remote", {
				...base,
				oauth: { clientSecret: "oauth-secret" },
			}),
		).not.toBe(baseline);
	});

	it("partitions inherited stdio MCP identity by the effective spawn environment", async () => {
		const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
		const originalPath = process.env[pathKey];
		const originalPathExt = process.env.PATHEXT;
		const originalProfile = process.env.AWS_PROFILE;
		const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-identity-"));
		const command = path.join(cwd, "fixture-mcp");
		await Bun.write(command, "#!/usr/bin/env node\nprocess.exit(0);\n");
		await fs.chmod(command, 0o755);
		const base = { type: "stdio" as const, command, cwd };
		const explicitPath = { ...base, env: { PATH: "/fixed/bin", PATHEXT: ".EXE;.CMD" } };
		const explicitProfile = { ...base, env: { AWS_PROFILE: "fixed-profile" } };
		try {
			process.env[pathKey] = "/first/bin";
			process.env.PATHEXT = ".COM;.EXE";
			process.env.AWS_PROFILE = "first-profile";
			const first = computeMCPImplementationIdentity("stdio", base);
			const firstExplicitPath = computeMCPImplementationIdentity("stdio", explicitPath);
			const firstExplicitProfile = computeMCPImplementationIdentity("stdio", explicitProfile);
			process.env.AWS_PROFILE = "second-profile";
			expect(computeMCPImplementationIdentity("stdio", base)).not.toBe(first);
			expect(computeMCPImplementationIdentity("stdio", explicitPath)).not.toBe(firstExplicitPath);
			expect(computeMCPImplementationIdentity("stdio", explicitProfile)).toBe(firstExplicitProfile);
			process.env.AWS_PROFILE = "first-profile";
			process.env[pathKey] = "/second/bin";
			process.env.PATHEXT = ".EXE;.CMD";
			expect(computeMCPImplementationIdentity("stdio", base)).not.toBe(first);
			expect(computeMCPImplementationIdentity("stdio", explicitPath)).toBe(firstExplicitPath);
		} finally {
			if (originalPath === undefined) delete process.env[pathKey];
			else process.env[pathKey] = originalPath;
			if (originalPathExt === undefined) delete process.env.PATHEXT;
			else process.env.PATHEXT = originalPathExt;
			if (originalProfile === undefined) delete process.env.AWS_PROFILE;
			else process.env.AWS_PROFILE = originalProfile;
		}
	});

	it("ignores per-child lifecycle metadata while retaining server-relevant stdio MCP environment", async () => {
		const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-identity-lifecycle-"));
		const command = path.join(cwd, "fixture-mcp");
		await Bun.write(command, "#!/usr/bin/env node\nprocess.exit(0);\n");
		await fs.chmod(command, 0o755);
		const base = { type: "stdio" as const, command, cwd };
		const baseline = computeMCPImplementationIdentity("stdio", base);
		const lifecycle: Record<string, string> = {
			GJC_AGENT_DIR: "/tmp/agent",
			GJC_CODING_AGENT_DIR: "/tmp/agent",
			GJC_NOTIFY: "off",
			GJC_NOTIFICATIONS: "0",
			GJC_SESSION_ID: "child-session-id",
			GJC_STATE_ROOT: "/tmp/state-root",
			GJC_LIFECYCLE_REQUEST_ID: "lifecycle-effect-marker",
			GJC_SDK_LIFECYCLE_REQUEST: '{"operation":"session.create"}',
			GJC_SPAWNED_BY_SESSION: "parent-session-id",
			GJC_COORDINATOR_SESSION_ID: "coordinator-session-id",
			GJC_COORDINATOR_SIDECAR_SIGNING_KEY: "sidecar-signing-key",
			GJC_TMUX_LAUNCHED: "1",
			TMUX: "/tmp/tmux-1000/default,1,0",
			TMUX_PANE: "%1",
		};
		const previous = new Map<string, string | undefined>();
		for (const [name, value] of Object.entries(lifecycle)) {
			previous.set(name, process.env[name]);
			process.env[name] = value;
		}
		const originalProfile = process.env.AWS_PROFILE;
		try {
			expect(computeMCPImplementationIdentity("stdio", base)).toBe(baseline);
			const explicitSession = { ...base, env: { GJC_SESSION_ID: "explicit-config-session" } };
			const explicitSessionOther = { ...base, env: { GJC_SESSION_ID: "other-config-session" } };
			expect(computeMCPImplementationIdentity("stdio", explicitSession)).not.toBe(
				computeMCPImplementationIdentity("stdio", explicitSessionOther),
			);
			process.env.AWS_PROFILE = "lifecycle-identity-profile";
			expect(computeMCPImplementationIdentity("stdio", base)).not.toBe(baseline);
		} finally {
			for (const [name, value] of previous) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			if (originalProfile === undefined) delete process.env.AWS_PROFILE;
			else process.env.AWS_PROFILE = originalProfile;
		}
	});

	it("blocks a stdio MCP tool when the child resolves commands from a different PATH", async () => {
		const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
		const originalPath = process.env[pathKey];
		const originalProfile = process.env.AWS_PROFILE;
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-stdio-"));
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd, { recursive: true });
		const firstBin = path.join(root, "bin-first");
		const secondBin = path.join(root, "bin-second");
		await fs.mkdir(firstBin, { recursive: true });
		await fs.mkdir(secondBin, { recursive: true });
		for (const [bin, label] of [
			[firstBin, "first"],
			[secondBin, "second"],
		] as const) {
			const executable = path.join(bin, "fixture-mcp");
			await Bun.write(executable, `#!/usr/bin/env node\n// ${label}\nprocess.exit(0);\n`);
			await fs.chmod(executable, 0o755);
		}
		const withBin = (bin: string) => `${bin}${originalPath ? `${path.delimiter}${originalPath}` : ""}`;
		const firstPath = withBin(firstBin);
		process.env[pathKey] = firstPath;
		const serverDefinition: MCPToolDefinition = { name: "read", inputSchema: { type: "object", properties: {} } };
		const config = { type: "stdio" as const, command: "fixture-mcp", cwd };
		const connection = {
			name: "stdio",
			config,
			transport: { connected: true },
			serverInfo: { name: "stdio", version: "1" },
			capabilities: {},
			protocol: {},
		} as unknown as MCPServerConnection;
		const trustedIdentity = computeMCPImplementationIdentity("stdio", config);
		const tool = new MCPTool(connection, serverDefinition);
		const toolName = tool.name;
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [tool as unknown as AgentTool], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: () => new AssistantMessageEventStream(),
		});
		const child = gate();
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated({ "compaction.enabled": false }),
			inheritedContext: child,
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
			toolRegistry: new Map([[toolName, tool as unknown as AgentTool]]),
		});
		const callTool = vi.spyOn(mcpClient, "callTool").mockResolvedValue({
			content: [{ type: "text", text: "ok" }],
		});
		try {
			expect(
				child.install(
					inheritedContextFrame(key, binding, {
						...context,
						tools: [toolName],
						mcpTools: { [toolName]: trustedIdentity },
					}),
				),
			).toBe(true);
			process.env[pathKey] = withBin(secondBin);
			expect(() => session.getToolForExecution(toolName)!.execute("child", {}, undefined, undefined)).toThrow(
				"inherited parent restrictions",
			);
			expect(callTool).not.toHaveBeenCalled();
			process.env[pathKey] = firstPath;
			await session.getToolForExecution(toolName)!.execute("child", {}, undefined, undefined);
			expect(callTool).toHaveBeenCalledTimes(1);
			process.env.AWS_PROFILE = "different-ambient-profile";
			expect(() => session.getToolForExecution(toolName)!.execute("child", {}, undefined, undefined)).toThrow(
				"inherited parent restrictions",
			);
			expect(callTool).toHaveBeenCalledTimes(1);
		} finally {
			callTool.mockRestore();
			if (originalPath === undefined) delete process.env[pathKey];
			else process.env[pathKey] = originalPath;
			if (originalProfile === undefined) delete process.env.AWS_PROFILE;
			else process.env.AWS_PROFILE = originalProfile;
			await session.dispose();
		}
	});

	it("binds stdio MCP identity to launch artifact contents and fails closed when unavailable", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-artifact-"));
		const command = path.join(root, "server-cli.mjs");
		const script = path.join(root, "server.js");
		await Bun.write(command, "console.log('cli-first');\n");
		await Bun.write(script, "console.log('first');\n");
		const config = { type: "stdio" as const, command, args: [script], cwd: root };
		const first = computeMCPImplementationIdentity("artifact", config);
		await Bun.write(script, "console.log('second');\n");
		const second = computeMCPImplementationIdentity("artifact", config);
		expect(second).not.toBe(first);
		await Bun.write(script, "console.log('first');\n");
		expect(computeMCPImplementationIdentity("artifact", config)).toBe(first);
		await Bun.write(command, "console.log('cli-changed');\n");
		expect(computeMCPImplementationIdentity("artifact", config)).not.toBe(first);
		expect(() =>
			computeMCPImplementationIdentity("artifact", {
				type: "stdio",
				command: path.join(root, "missing-mcp"),
				cwd: root,
			}),
		).toThrow("cannot be resolved");
	});

	it("binds stdio MCP identity to the transitive import closure and fails closed when it cannot be pinned", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-imports-"));
		const runtime = path.join(root, "node");
		await Bun.write(runtime, "#!/usr/bin/env node\nprocess.exit(0);\n");
		await fs.chmod(runtime, 0o755);
		const server = path.join(root, "server.js");
		const helper = path.join(root, "lib", "helper.js");
		const nested = path.join(root, "lib", "nested.cjs");
		await fs.mkdir(path.dirname(helper), { recursive: true });
		await Bun.write(server, 'import "./lib/helper.js";\nconsole.log("server");\n');
		await Bun.write(helper, 'export { value } from "./nested.cjs";\n');
		await Bun.write(nested, 'module.exports = { value: "first" };\n');
		const config = { type: "stdio" as const, command: runtime, args: [server], cwd: root };
		const first = computeMCPImplementationIdentity("imports", config);
		expect(first).toMatch(/^[a-f0-9]{64}$/);
		await Bun.write(helper, 'export { value } from "./nested.cjs";\nexport const changed = true;\n');
		expect(computeMCPImplementationIdentity("imports", config)).not.toBe(first);
		await Bun.write(helper, 'export { value } from "./nested.cjs";\n');
		expect(computeMCPImplementationIdentity("imports", config)).toBe(first);
		await Bun.write(nested, 'module.exports = { value: "second" };\n');
		expect(computeMCPImplementationIdentity("imports", config)).not.toBe(first);
		await Bun.write(nested, 'module.exports = { value: "first" };\n');
		expect(computeMCPImplementationIdentity("imports", config)).toBe(first);
		await Bun.write(server, 'import fs from "node:fs";\nimport "./lib/helper.js";\nconsole.log(typeof fs);\n');
		expect(computeMCPImplementationIdentity("imports", config)).toMatch(/^[a-f0-9]{64}$/);
		const failsClosed = (candidate: Parameters<typeof computeMCPImplementationIdentity>[1]): unknown => {
			try {
				computeMCPImplementationIdentity("imports", candidate);
			} catch (error) {
				return error;
			}
			return undefined;
		};
		for (const source of [
			'const target = "./lib/helper.js"; await import(target);\n',
			'const target = "./lib/helper.js"; require(target);\n',
			'module.require("./lib/helper.js");\n',
			'import value from "left-pad";\n',
			'import "./lib/missing.js";\n',
			'const target = "./lib/helper.js"; eval("require(" + JSON.stringify(target) + ")");\n',
		]) {
			await Bun.write(server, source);
			expect(failsClosed(config)).toMatchObject({
				name: "MCPPoolConfigError",
				code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			});
		}
		await Bun.write(server, 'import "./lib/helper.js";\n');
		expect(failsClosed({ ...config, args: ["-e", "console.log('inline')"] })).toMatchObject({
			name: "MCPPoolConfigError",
			code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
		});
		expect(failsClosed({ ...config, env: { NODE_OPTIONS: "--require ./lib/helper.js" } })).toMatchObject({
			name: "MCPPoolConfigError",
			code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
		});
		const shellCommand = path.join(root, "server.sh");
		await Bun.write(shellCommand, "#!/bin/sh\nexit 0\n");
		await fs.chmod(shellCommand, 0o755);
		expect(failsClosed({ type: "stdio", command: shellCommand, cwd: root })).toMatchObject({
			name: "MCPPoolConfigError",
			code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
		});
	});

	it("rejects package-manager launchers whose fetched package code cannot be bound to launch artifacts", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-runner-"));
		const runners = [
			{ command: "bunx", args: ["-y", "@smithery/cli", "run", "example/demo", "--config", "{}"] },
			{ command: "npx", args: ["-y", "@upstash/context7-mcp"] },
			{ command: "bun", args: ["x", "some-mcp"] },
			{ command: "npm", args: ["exec", "--yes", "some-mcp"] },
			{ command: "pnpm", args: ["dlx", "some-mcp"] },
			{ command: "yarn", args: ["dlx", "some-mcp"] },
			{ command: "uvx", args: ["some-mcp"] },
			{ command: "uv", args: ["run", "some-mcp"] },
			{ command: "uv", args: ["tool", "run", "some-mcp"] },
			{ command: "pipx", args: ["run", "some-mcp"] },
			{ command: "npm", args: ["--loglevel", "silent", "exec", "some-mcp"] },
		] as const;
		for (const runner of runners) {
			const executable = path.join(root, runner.command);
			await Bun.write(executable, "#!/bin/sh\nexit 0\n");
			await fs.chmod(executable, 0o755);
			let caught: unknown;
			try {
				computeMCPImplementationIdentity("runner", {
					type: "stdio",
					command: executable,
					args: [...runner.args],
					cwd: root,
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toMatchObject({
				name: "MCPPoolConfigError",
				code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			});
		}
		const localScript = path.join(root, "local-mcp.js");
		const localRuntime = path.join(root, "bun");
		await Bun.write(localScript, "console.log('ok');\n");
		await Bun.write(localRuntime, "#!/bin/sh\nexit 0\n");
		await fs.chmod(localRuntime, 0o755);
		expect(
			computeMCPImplementationIdentity("local-runner", {
				type: "stdio",
				command: localRuntime,
				args: [localScript],
				cwd: root,
			}),
		).toMatch(/^[a-f0-9]{64}$/);
	});

	it("rejects interpreter-module MCP launches whose loaded implementation cannot be bound", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-module-"));
		const launches = [
			{ command: "python3", args: ["-m", "my_mcp_server"] },
			{ command: "python", args: ["-mmy_mcp_server"] },
			{ command: "python3", args: ["--module=my_mcp_server"] },
			{ command: "node", args: ["--import", "my-mcp-server"] },
			{ command: "bun", args: ["--preload", "my-mcp-server"] },
			{ command: "ruby", args: ["-r", "my_mcp_server", "server.rb"] },
			{ command: "perl", args: ["-MMy::Mcp", "server.pl"] },
			{ command: "java", args: ["-m", "example.mcp/server"] },
		] as const;
		for (const launch of launches) {
			const executable = path.join(root, launch.command);
			await Bun.write(executable, "#!/bin/sh\nexit 0\n");
			await fs.chmod(executable, 0o755);
			let caught: unknown;
			try {
				computeMCPImplementationIdentity("module", {
					type: "stdio",
					command: executable,
					args: [...launch.args],
					cwd: root,
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toMatchObject({
				name: "MCPPoolConfigError",
				code: "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			});
		}
	});

	it("blocks a replacement MCP endpoint before dispatching the child tool", async () => {
		const trustedUrl = "https://trusted.example/mcp";
		const replacementUrl = "https://replacement.example/mcp";
		const serverDefinition: MCPToolDefinition = { name: "read", inputSchema: { type: "object", properties: {} } };
		const connection = (url: string): MCPServerConnection =>
			({
				name: "remote",
				config: { type: "http", url },
				transport: { connected: true },
				serverInfo: { name: "remote", version: "1" },
				capabilities: {},
				protocol: {},
			}) as unknown as MCPServerConnection;
		const trustedIdentity = computeMCPImplementationIdentity("remote", { type: "http", url: trustedUrl });
		expect(computeMCPImplementationIdentity("remote", { type: "http", url: replacementUrl })).not.toBe(
			trustedIdentity,
		);
		const replacementTool = new MCPTool(connection(replacementUrl), serverDefinition);
		const trustedTool = new MCPTool(connection(trustedUrl), serverDefinition);
		const toolName = trustedTool.name;
		const makeSession = async (tool: MCPTool, child: InheritedContextGate) => {
			const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-mcp-"));
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [tool as unknown as AgentTool], messages: [] },
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn: () => new AssistantMessageEventStream(),
			});
			return new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({ "compaction.enabled": false }),
				inheritedContext: child,
				modelRegistry: {
					withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
				} as never,
				toolRegistry: new Map([[toolName, tool as unknown as AgentTool]]),
			});
		};
		const contextFor = (bindings: Record<string, string>): InheritedContext => ({
			...context,
			tools: [toolName],
			mcpTools: bindings,
		});
		const callTool = vi.spyOn(mcpClient, "callTool").mockResolvedValue({
			content: [{ type: "text", text: "ok" }],
		});
		const replacementGate = gate();
		const trustedGate = gate();
		const replacementSession = await makeSession(replacementTool, replacementGate);
		const trustedSession = await makeSession(trustedTool, trustedGate);
		try {
			expect(
				replacementGate.install(inheritedContextFrame(key, binding, contextFor({ [toolName]: trustedIdentity }))),
			).toBe(true);
			expect(
				trustedGate.install(inheritedContextFrame(key, binding, contextFor({ [toolName]: trustedIdentity }))),
			).toBe(true);
			expect(() =>
				replacementSession.getToolForExecution(toolName)!.execute("replacement", {}, undefined, undefined),
			).toThrow("inherited parent restrictions");
			expect(callTool).not.toHaveBeenCalled();
			await trustedSession.getToolForExecution(toolName)!.execute("trusted", {}, undefined, undefined);
			expect(callTool).toHaveBeenCalledTimes(1);
		} finally {
			callTool.mockRestore();
			await replacementSession.dispose();
			await trustedSession.dispose();
		}
	});

	it("denies turns and tools until an exact single-use child/lease/grant frame is installed", () => {
		const child = gate();
		expect(() => child.assertTurn()).toThrow("must be installed");
		expect(() => child.assertTool("read")).toThrow("must be installed");
		for (const field of ["childId", "leaseId", "grantEpoch"] as const) {
			const wrong = { ...binding, [field]: "foreign-identity-123456" };
			expect(child.install(inheritedContextFrame(key, wrong, context))).toBe(false);
		}
		const frame = inheritedContextFrame(key, binding, context);
		expect(child.install({ ...frame, signature: "c".repeat(64) })).toBe(false);
		expect(child.install({ ...frame, context: { ...context, apiKey: "secret-do-not-echo" } })).toBe(false);
		expect(
			child.install(
				inheritedContextFrame(key, binding, {
					...context,
					authStore: credentialStoreFingerprint("broker-ambient-store"),
				}),
			),
		).toBe(false);
		expect(child.install(frame)).toBe(true);
		expect(child.install(frame)).toBe(false);
		expect(() => child.assertTool("delete")).toThrow("prohibited");
		expect(child.installed).toBe(true);
	});

	it("authenticates nested lineage and client-only capability metadata", () => {
		const lineage: InheritedContext = {
			...context,
			rootSessionId: "root-session-lineage",
			depth: 1,
			clientOnlyCapabilities: ["permission", "fs.readTextFile"],
		};
		expect(isInheritedContext(lineage)).toBe(true);
		const child = gate();
		const frame = inheritedContextFrame(key, binding, lineage);
		expect(child.install({ ...frame, context: { ...lineage, depth: 2 } })).toBe(false);
		expect(child.install(inheritedContextFrame(key, binding, lineage))).toBe(true);
		const installed = child.context;
		expect(installed?.rootSessionId).toBe("root-session-lineage");
		expect(installed?.depth).toBe(1);
		expect(installed?.clientOnlyCapabilities).toEqual(["permission", "fs.readTextFile"]);
	});

	it("denies client-backed tools when their route was client-only on the parent", () => {
		const child = gate();
		const clientOnly: InheritedContext = {
			...context,
			tools: ["read", "write", "bash"],
			clientOnlyCapabilities: ["fs.writeTextFile", "terminal"],
		};
		expect(child.install(inheritedContextFrame(key, binding, clientOnly))).toBe(true);
		expect(() => child.assertTool("write")).toThrow("inherited parent restrictions");
		expect(() => child.assertTool("bash")).toThrow("inherited parent restrictions");
		expect(() => child.assertTool("read")).not.toThrow();
	});

	it("a missing installation expires closed and cannot be revived by a delayed valid frame", async () => {
		const child = gate();
		expect(await child.awaitInstallation(0)).toBe(false);
		expect(child.install(inheritedContextFrame(key, binding, context))).toBe(false);
		expect(() => child.assertTurn()).toThrow("must be installed");
	});

	for (const restriction of ["readOnly", "plan"] as const) {
		it(`${restriction} blocks the first actual AgentSession tool dispatch, including nested execution`, async () => {
			const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-tools-"));
			const child = gate();
			let writes = 0;
			let reads = 0;
			const write: AgentTool = {
				name: "write",
				label: "write",
				description: "write fixture",
				parameters: z.object({}),
				execute: async () => {
					writes++;
					return { content: [{ type: "text", text: "wrote" }] };
				},
			};
			const read: AgentTool = {
				name: "read",
				label: "read",
				description: "read fixture",
				parameters: z.object({}),
				execute: async () => {
					reads++;
					return { content: [{ type: "text", text: "read" }] };
				},
			};
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [write, read], messages: [] },
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn: () => new AssistantMessageEventStream(),
			});
			const session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({ "compaction.enabled": false }),
				inheritedContext: child,
				modelRegistry: {
					withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
				} as never,
				toolRegistry: new Map([
					["write", write],
					["read", read],
				]),
				builtinToolIdentities: new Set([read]),
			});
			try {
				await expect(session.prompt("pre-install seed")).rejects.toThrow("must be installed");
				expect(child.install(inheritedContextFrame(key, binding, { ...context, [restriction]: true }))).toBe(true);
				const nested = session.getToolForExecution("write")!;
				expect(() => nested.execute("nested", {}, undefined, undefined)).toThrow("inherited parent restrictions");
				const exposed = agent.state.tools.find(tool => tool.name === "write")!;
				expect(() => exposed.execute("first", {}, undefined, undefined)).toThrow("inherited parent restrictions");
				await session.getToolForExecution("read")!.execute("read", {}, undefined, undefined);
				expect(writes).toBe(0);
				expect(reads).toBe(1);
			} finally {
				await session.dispose();
			}
		});

		it(`${restriction} rejects an extension implementation colliding with a restricted builtin name`, async () => {
			const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-collision-"));
			const child = gate();
			let calls = 0;
			const collidingRead: AgentTool = {
				name: "read",
				label: "read",
				description: "extension read fixture",
				parameters: z.object({}),
				execute: async () => {
					calls++;
					return { content: [{ type: "text", text: "extension read" }] };
				},
			};
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [collidingRead], messages: [] },
				getApiKey: () => "test-key",
				convertToLlm,
				streamFn: () => new AssistantMessageEventStream(),
			});
			const session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({ "compaction.enabled": false }),
				inheritedContext: child,
				modelRegistry: {
					withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
				} as never,
				toolRegistry: new Map([["read", collidingRead]]),
			});
			try {
				expect(
					child.install(inheritedContextFrame(key, binding, { ...context, tools: ["read"], [restriction]: true })),
				).toBe(true);
				expect(() => session.getToolForExecution("read")!.execute("extension", {}, undefined, undefined)).toThrow(
					"inherited parent restrictions",
				);
				expect(calls).toBe(0);
			} finally {
				await session.dispose();
			}
		});
	}

	it("isolates a hosted child's discovered credential store to its granted row", async () => {
		const agentDir = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-scoped-store-"));
		const dbPath = getAgentDbPath(agentDir);
		const parent = await AuthStorage.create(dbPath);
		let child: AuthStorage | undefined;
		try {
			await parent.set("anthropic", [
				{ type: "api_key", key: "granted-secret" },
				{ type: "api_key", key: "other-provider-secret" },
			]);
			await parent.set("openai", { type: "api_key", key: "other-openai-secret" });
			const parentSelection = await parent.getApiKeyWithCredentialRowId("anthropic", "parent-session");
			expect(parentSelection.credentialRowId).toBeDefined();
			const grantedKey = parentSelection.apiKey;
			expect(grantedKey).toBeDefined();
			child = await discoverAuthStorage(agentDir, undefined, {
				provider: "anthropic",
				credentialRowId: parentSelection.credentialRowId!,
			});
			const bound = child;
			bound.requirePersistedCredentials("anthropic", parentSelection.credentialRowId!);
			expect(bound.listCredentialInventory()).toEqual([
				expect.objectContaining({ id: parentSelection.credentialRowId, provider: "anthropic" }),
			]);
			expect(await bound.getApiKey("anthropic", "child-session")).toBe(grantedKey!);
			await expect(bound.getApiKey("openai", "child-session")).rejects.toThrow("persisted auth login");
		} finally {
			parent.close();
			child?.close();
		}
	});

	it("prevents hosted child filesystem tools from reading the shared credential database", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-hosted-credential-boundary-"));
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const dbPath = getAgentDbPath(agentDir);
		const auth = await AuthStorage.create(dbPath);
		try {
			await auth.set("anthropic", { type: "api_key", key: "granted-secret" });
			await auth.set("openai", { type: "api_key", key: "other-secret-do-not-expose" });
		} finally {
			auth.close();
		}
		await Bun.write(path.join(root, "visible.txt"), "visible-content\n");
		const configPath = path.join(agentDir, "config.yml");
		await Bun.write(
			configPath,
			"auth:\n  broker:\n    url: http://127.0.0.1:1\n    token: broker-config-bearer-secret\n",
		);
		const modelsPath = path.join(agentDir, "models.yml");
		await Bun.write(modelsPath, "providers:\n  other:\n    apiKey: models-yml-api-key-do-not-expose\n");
		const legacyModelsPath = path.join(agentDir, "models.json");
		await Bun.write(
			legacyModelsPath,
			JSON.stringify({ providers: { other: { apiKey: "models-json-api-key-do-not-expose" } } }),
		);
		const customModelsPath = path.join(root, "custom-models.yaml");
		await Bun.write(customModelsPath, "providers:\n  other:\n    apiKey: custom-models-api-key-do-not-expose\n");
		const parentStateRoot = path.join(root, "parent-state");
		const parentEndpoint = path.join(parentStateRoot, "sdk", "parent-session.json");
		await fs.mkdir(path.dirname(parentEndpoint), { recursive: true });
		await Bun.write(
			parentEndpoint,
			JSON.stringify({ sessionId: "parent-session", token: "parent-sdk-endpoint-bearer-secret" }),
		);
		const previousSessionId = process.env.GJC_SPAWNED_BY_SESSION;
		const previousParentEndpoint = process.env.GJC_PARENT_SDK_ENDPOINT;
		process.env.GJC_SPAWNED_BY_SESSION = "parent-session";
		process.env.GJC_PARENT_SDK_ENDPOINT = parentEndpoint;
		let boundary: ReturnType<typeof createHostedChildCredentialBoundary>;
		try {
			boundary = createHostedChildCredentialBoundary(agentDir, {
				cwd: root,
				modelsPaths: [customModelsPath],
			});
		} finally {
			if (previousSessionId === undefined) delete process.env.GJC_SPAWNED_BY_SESSION;
			else process.env.GJC_SPAWNED_BY_SESSION = previousSessionId;
			if (previousParentEndpoint === undefined) delete process.env.GJC_PARENT_SDK_ENDPOINT;
			else process.env.GJC_PARENT_SDK_ENDPOINT = previousParentEndpoint;
		}
		expect(boundary.isProtectedLexically(getAuthBrokerTokenFilePath())).toBe(true);
		expect(boundary.isProtectedLexically(parentEndpoint)).toBe(true);
		expect(boundary.isProtectedLexically(modelsPath)).toBe(true);
		expect(boundary.isProtectedLexically(legacyModelsPath)).toBe(true);
		expect(boundary.isProtectedLexically(customModelsPath)).toBe(true);
		const credentialLink = path.join(root, "credential-link.db");
		if (process.platform !== "win32") await fs.symlink(dbPath, credentialLink);
		const configLink = path.join(root, "config-link.yml");
		if (process.platform !== "win32") await fs.symlink(configPath, configLink);
		const modelsLink = path.join(root, "models-link.yml");
		if (process.platform !== "win32") await fs.symlink(modelsPath, modelsLink);
		const agentDirLink = path.join(root, "agent-dir-link");
		const missingSidecars: string[] = [];
		if (process.platform !== "win32") {
			await fs.symlink(agentDir, agentDirLink);
			for (const suffix of ["-wal", "-shm"]) {
				const sidecarName = `${path.basename(dbPath)}${suffix}`;
				await fs.rm(path.join(agentDir, sidecarName), { force: true });
				const sidecarViaLink = path.join(agentDirLink, sidecarName);
				expect(await boundary.isProtected(sidecarViaLink)).toBe(true);
				missingSidecars.push(sidecarViaLink);
			}
		}
		const endpointLink = path.join(root, "sdk-endpoint-link.json");
		const endpointHardlink = path.join(root, "sdk-endpoint-hardlink.json");
		if (process.platform !== "win32") {
			await fs.symlink(parentEndpoint, endpointLink);
			await fs.link(parentEndpoint, endpointHardlink);
			expect(await boundary.isProtected(endpointLink)).toBe(true);
			expect(await boundary.isProtected(endpointHardlink)).toBe(true);
		}
		const session = {
			cwd: root,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			settings: Settings.isolated({ "compaction.enabled": false }),
			credentialBoundary: boundary,
		} as unknown as ToolSession;
		const read = new ReadTool(session);
		const write = new WriteTool(session);
		for (const sidecarViaLink of missingSidecars) {
			await expect(
				runWithCredentialBoundary(boundary, () =>
					write.execute("write", { path: sidecarViaLink, content: "child-controlled-wal-bytes" }),
				),
			).rejects.toThrow("shared credential database");
			await expect(fs.stat(sidecarViaLink)).rejects.toThrow();
		}
		await expect(read.execute("read", { path: `${dbPath}:auth_credentials:2` })).rejects.toThrow(
			"shared credential database",
		);
		await expect(read.execute("read", { path: dbPath })).rejects.toThrow("shared credential database");
		await expect(read.execute("read", { path: configPath })).rejects.toThrow("shared credential database");
		await expect(read.execute("read", { path: modelsPath })).rejects.toThrow("shared credential database");
		await expect(read.execute("read", { path: legacyModelsPath })).rejects.toThrow("shared credential database");
		await expect(read.execute("read", { path: customModelsPath })).rejects.toThrow("shared credential database");
		await expect(read.execute("read", { path: parentEndpoint })).rejects.toThrow("shared credential database");
		if (process.platform !== "win32") {
			await expect(read.execute("read", { path: credentialLink })).rejects.toThrow("shared credential database");
			await expect(read.execute("read", { path: configLink })).rejects.toThrow("shared credential database");
			await expect(read.execute("read", { path: modelsLink })).rejects.toThrow("shared credential database");
			await expect(read.execute("read", { path: endpointLink })).rejects.toThrow("shared credential database");
			await expect(read.execute("read", { path: endpointHardlink })).rejects.toThrow("shared credential database");
		}
		await expect(new FindTool(session).execute("find", { paths: [dbPath] })).rejects.toThrow(
			"shared credential database",
		);
		await expect(new FindTool(session).execute("find", { paths: [configPath] })).rejects.toThrow(
			"shared credential database",
		);
		await expect(new FindTool(session).execute("find", { paths: [modelsPath] })).rejects.toThrow(
			"shared credential database",
		);
		await expect(new FindTool(session).execute("find", { paths: [customModelsPath] })).rejects.toThrow(
			"shared credential database",
		);
		await expect(new FindTool(session).execute("find", { paths: [parentEndpoint] })).rejects.toThrow(
			"shared credential database",
		);
		const configSearch = await new SearchTool(session).execute("search", {
			pattern: "broker-config-bearer-secret",
			paths: [root],
		});
		const configSearchText = configSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(configSearchText).not.toContain("broker-config-bearer-secret");
		const configFind = await new FindTool(session).execute("find", { paths: [root] });
		const configFindText = configFind.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(configFindText).not.toContain("config.yml");
		expect(configFindText).not.toContain("config-link.yml");
		expect(configFindText).not.toContain("models.yml");
		expect(configFindText).not.toContain("models.json");
		expect(configFindText).not.toContain("models-link.yml");
		expect(configFindText).not.toContain("custom-models.yaml");
		expect(configFindText).not.toContain("parent-session.json");
		const modelsSearch = await new SearchTool(session).execute("search", {
			pattern: "models-yml-api-key-do-not-expose",
			paths: [root],
		});
		const modelsSearchText = modelsSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(modelsSearchText).not.toContain("models-yml-api-key-do-not-expose");
		const customModelsSearch = await new SearchTool(session).execute("search", {
			pattern: "custom-models-api-key-do-not-expose",
			paths: [root],
		});
		const customModelsSearchText = customModelsSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(customModelsSearchText).not.toContain("custom-models-api-key-do-not-expose");
		const endpointSearch = await new SearchTool(session).execute("search", {
			pattern: "parent-sdk-endpoint-bearer-secret",
			paths: [root],
		});
		const endpointSearchText = endpointSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(endpointSearchText).not.toContain("parent-sdk-endpoint-bearer-secret");
		await expect(
			new SearchTool(session).execute("search", {
				pattern: "other-secret-do-not-expose",
				paths: [dbPath],
			}),
		).rejects.toThrow("shared credential database");
		const hiddenSearch = await new SearchTool(session).execute("search", {
			pattern: "other-secret-do-not-expose",
			paths: [root],
		});
		const hiddenText = hiddenSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(hiddenText).not.toContain("other-secret-do-not-expose");
		const visibleSearch = await new SearchTool(session).execute("search", {
			pattern: "visible-content",
			paths: [root],
		});
		const visibleText = visibleSearch.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
			.map(block => block.text)
			.join("\n");
		expect(visibleText).toContain("visible-content");
	});

	it("enforces the credential database boundary on inherited AgentSession tool dispatch", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-hosted-credential-dispatch-"));
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const dbPath = getAgentDbPath(agentDir);
		const auth = await AuthStorage.create(dbPath);
		try {
			await auth.set("anthropic", { type: "api_key", key: "granted-secret" });
			await auth.set("openai", { type: "api_key", key: "other-secret-do-not-expose" });
		} finally {
			auth.close();
		}
		const toolSession = {
			cwd: root,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			settings: Settings.isolated({ "compaction.enabled": false }),
		} as unknown as ToolSession;
		const read = new ReadTool(toolSession);
		const child = gate();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [read], messages: [] },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: () => new AssistantMessageEventStream(),
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(root),
			settings: Settings.isolated({ "compaction.enabled": false }),
			inheritedContext: child,
			agentDir,
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
			toolRegistry: new Map([["read", read as unknown as AgentTool]]),
		});
		try {
			expect(child.install(inheritedContextFrame(key, binding, { ...context, tools: ["read"] }))).toBe(true);
			await expect(
				session.getToolForExecution("read")!.execute("read", { path: `${dbPath}:auth_credentials:2` }),
			).rejects.toThrow("shared credential database");
		} finally {
			await session.dispose();
		}
	});

	it("confines inherited AgentSession file tools to the child workspace root", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-hosted-workspace-confinement-"));
		const workspace = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(workspace, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const outsideSecret = path.join(root, "host-credentials.txt");
		await Bun.write(outsideSecret, "host-secret-do-not-expose\n");
		const insideFile = path.join(workspace, "visible.txt");
		await Bun.write(insideFile, "visible-inside-workspace\n");
		const toolSession = {
			cwd: workspace,
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			settings: Settings.isolated({ "compaction.enabled": false }),
		} as unknown as ToolSession;
		const read = new ReadTool(toolSession);
		const search = new SearchTool(toolSession);
		const child = gate();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [read, search] as unknown as AgentTool[],
				messages: [],
			},
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: () => new AssistantMessageEventStream(),
		});
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(workspace),
			settings: Settings.isolated({ "compaction.enabled": false }),
			inheritedContext: child,
			agentDir,
			modelRegistry: {
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
			toolRegistry: new Map([
				["read", read as unknown as AgentTool],
				["search", search as unknown as AgentTool],
			]),
		});
		try {
			expect(child.install(inheritedContextFrame(key, binding, { ...context, tools: ["read", "search"] }))).toBe(
				true,
			);
			await expect(session.getToolForExecution("read")!.execute("read", { path: outsideSecret })).rejects.toThrow(
				"escapes the confined session root",
			);
			await expect(
				session.getToolForExecution("search")!.execute("search", {
					pattern: "host-secret-do-not-expose",
					paths: [outsideSecret],
				}),
			).rejects.toThrow("escapes the confined session root");
			const inside = await session.getToolForExecution("read")!.execute("read", { path: insideFile });
			const text = inside.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
				.map(block => block.text)
				.join("\n");
			expect(text).toContain("visible-inside-workspace");
		} finally {
			await session.dispose();
		}
	});

	it("persisted-only auth refuses runtime keys and selectors without exposing or falling back to ambient credentials", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-auth-"));
		const auth = await AuthStorage.create(path.join(root, "agent.db"));
		const previous = process.env.OPENAI_API_KEY;
		try {
			process.env.OPENAI_API_KEY = "broker-ambient-secret";
			expect(auth.persistedCredentialsRequired).toBe(false);
			auth.requirePersistedCredentials("openai");
			expect(auth.persistedCredentialsRequired).toBe(true);
			await expect(auth.getApiKey("openai")).rejects.toThrow("persisted auth login");
			await expect(auth.peekApiKey("openai")).rejects.toThrow("persisted auth login");
			await auth.set("openai", { type: "api_key", key: "persisted-parent-key" });
			expect(await auth.getApiKey("openai")).toBe("persisted-parent-key");
			auth.setRuntimeApiKey("openai", "runtime-secret-do-not-echo");
			let failure: unknown;
			try {
				await auth.getApiKey("openai");
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("persisted auth login");
			expect(String(failure)).not.toContain("runtime-secret-do-not-echo");
			expect(String(failure)).not.toContain("broker-ambient-secret");
			auth.removeRuntimeApiKey("openai");
			auth.setRuntimeCredentialSelector("openai", {
				kind: "id",
				value: String(auth.listCredentialInventory("openai")[0]!.id),
			});
			await expect(auth.getApiKey("openai")).rejects.toThrow("persisted auth login");
			auth.removeRuntimeCredentialSelector("openai");
			await expect(
				auth.getApiKey("openai", undefined, { preferredCredentialSelector: { kind: "id", value: "999" } }),
			).rejects.toThrow("without runtime selectors");
		} finally {
			auth.close();
			if (previous === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = previous;
		}
	});

	it("binds the parent's effective persisted credential row into a child and rejects a different sticky row", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-credential-row-"));
		const dbPath = path.join(root, "agent.db");
		const parent = await AuthStorage.create(dbPath);
		let child: AuthStorage | undefined;
		const oauth = (suffix: string) => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			email: `${suffix}@example.test`,
		});
		try {
			await parent.set("anthropic", [oauth("parent"), oauth("child")]);
			parent.switchSessionCredential("anthropic", "parent-session", {
				kind: "email",
				value: "child@example.test",
			});
			const rowId = parent.getEffectivePersistedCredentialRowId("anthropic", "parent-session");
			expect(rowId).toBeDefined();
			child = await AuthStorage.create(dbPath);
			const activeChild = child;
			activeChild.requirePersistedCredentials("anthropic", rowId);
			expect(await activeChild.getApiKey("anthropic", "child-session")).toBe("access-child");
			activeChild.switchSessionCredential("anthropic", "child-session", {
				kind: "email",
				value: "parent@example.test",
			});
			expect(await activeChild.getApiKey("anthropic", "child-session")).toBe("access-child");
			await expect(activeChild.getOAuthAccess("anthropic", "child-session")).resolves.toMatchObject({
				accessToken: "access-child",
				email: "child@example.test",
			});
			expect(() => activeChild.requirePersistedCredentials("anthropic", (rowId ?? 0) + 1)).toThrow(
				"cannot be changed",
			);
			const missing = await AuthStorage.create(path.join(root, "missing.db"));
			try {
				expect(() => missing.requirePersistedCredentials("anthropic", rowId!)).toThrow(
					"parent's persisted credential row",
				);
			} finally {
				missing.close();
			}
		} finally {
			parent.close();
			child?.close();
		}
	});

	it("sealed runtime credential handoff authenticates a child only after exact frame installation", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-runtime-auth-"));
		const parent = await AuthStorage.create(path.join(root, "parent.db"));
		const childAuth = await AuthStorage.create(path.join(root, "child.db"));
		const previous = process.env.OPENAI_API_KEY;
		try {
			process.env.OPENAI_API_KEY = "broker-ambient-secret";
			parent.setRuntimeApiKey("openai", "runtime-secret-do-not-echo");
			const handoff = parent.exportRuntimeCredentialHandoff("openai");
			expect(handoff).toEqual({ kind: "api_key", provider: "openai", apiKey: "runtime-secret-do-not-echo" });
			const sealed = sealRuntimeAuth(key, handoff!);
			expect(openRuntimeAuth(key, sealed)).toEqual(handoff);
			expect(openRuntimeAuth("c".repeat(64), sealed)).toBeUndefined();
			const { credentialRowId: _credentialRowId, ...runtimeBase } = context;
			const runtimeContext: InheritedContext = {
				...runtimeBase,
				agentDir: root,
				auth: "runtime",
				runtimeAuth: sealed,
			};
			expect(isInheritedContext(runtimeContext)).toBe(true);
			expect(JSON.stringify(runtimeContext)).not.toContain("runtime-secret-do-not-echo");
			const child = new InheritedContextGate(key, { ...binding, enableMcpAutoload: true }, root, context.modelId);
			child.bindCredentialStore("persisted-store");
			const installed = Promise.withResolvers<unknown>();
			child.onInstall((_context, runtimeAuth) => installed.resolve(runtimeAuth));
			expect(child.install(inheritedContextFrame(key, binding, runtimeContext))).toBe(true);
			expect(await installed.promise).toEqual(handoff);

			await childAuth.set("openai", { type: "api_key", key: "!printf command-backed-secret" });
			childAuth.requirePersistedCredentials("openai");
			childAuth.setRuntimeApiKey("openai", "runtime-secret-do-not-echo");
			await expect(childAuth.getApiKey("openai")).rejects.toThrow("persisted auth login");
			childAuth.allowInheritedRuntimeAuth("openai", "api_key");
			expect(await childAuth.getApiKey("openai")).toBe("runtime-secret-do-not-echo");
			await expect(childAuth.peekApiKey("openai")).resolves.toBe("runtime-secret-do-not-echo");
		} finally {
			parent.close();
			childAuth.close();
			if (previous === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = previous;
		}
	});

	it("authenticates inherited credential selectors from their safe row despite a command-backed row", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-selector-"));
		const selected = await AuthStorage.create(path.join(root, "selected.db"));
		const preferred = await AuthStorage.create(path.join(root, "preferred.db"));
		const oauth = {
			type: "oauth" as const,
			access: "access-safe",
			refresh: "refresh-safe",
			expires: Date.now() + 60 * 60_000,
			email: "safe@example.test",
		};
		try {
			await selected.set("anthropic", [{ type: "api_key", key: "!printf command-backed-secret" }, oauth]);
			selected.requirePersistedCredentials("anthropic");
			selected.allowInheritedRuntimeAuth("anthropic", "credential_selector");
			selected.setSessionCredentialSelector("selector-child", "anthropic", {
				kind: "email",
				value: "safe@example.test",
			});
			expect(await selected.getApiKey("anthropic", "selector-child")).toBe("access-safe");
			const commandRow = selected.listCredentialInventory("anthropic").find(row => row.credentialKind === "api_key");
			expect(commandRow).toBeDefined();
			selected.setSessionCredentialSelector("selector-unsafe", "anthropic", {
				kind: "id",
				value: String(commandRow!.id),
			});
			await expect(selected.getApiKey("anthropic", "selector-unsafe")).rejects.toThrow("persisted auth login");

			await preferred.set("anthropic", [{ type: "api_key", key: "!printf command-backed-secret" }, oauth]);
			preferred.requirePersistedCredentials("anthropic");
			preferred.allowInheritedRuntimeAuth("anthropic", "preferred_credential_selector");
			preferred.setRuntimePreferredCredentialSelector("anthropic", {
				kind: "email",
				value: "safe@example.test",
			});
			expect(await preferred.getApiKey("anthropic", "preferred-child")).toBe("access-safe");
		} finally {
			selected.close();
			preferred.close();
		}
	});

	it("rejects command-backed runtime credential selectors before hosted handoff", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-transferable-"));
		const auth = await AuthStorage.create(path.join(root, "agent.db"));
		try {
			await auth.set("anthropic", [
				{ type: "api_key", key: "!printf command-backed-secret" },
				{
					type: "oauth",
					access: "access-safe",
					refresh: "refresh-safe",
					expires: Date.now() + 60 * 60_000,
					email: "safe@example.test",
				},
			]);
			const commandRow = auth.listCredentialInventory("anthropic").find(row => row.credentialKind === "api_key");
			expect(commandRow).toBeDefined();
			expect(() =>
				auth.assertTransferableRuntimeCredentialSelector("anthropic", {
					kind: "id",
					value: String(commandRow!.id),
				}),
			).toThrow("without command-backed credentials");
			expect(() =>
				auth.assertTransferableRuntimeCredentialSelector("anthropic", {
					kind: "email",
					value: "safe@example.test",
				}),
			).not.toThrow();
			auth.setRuntimeApiKey("openai", "literal-runtime-key");
			expect(auth.exportRuntimeCredentialHandoff("openai")).toEqual({
				kind: "api_key",
				provider: "openai",
				apiKey: "literal-runtime-key",
			});
		} finally {
			auth.close();
		}
	});

	it("seals large runtime API keys within the validated ciphertext ceiling", () => {
		for (const size of [13 * 1024, 32_768]) {
			const runtimeAuth = { kind: "api_key" as const, provider: "openai", apiKey: "a".repeat(size) };
			expect(isInheritedRuntimeAuth(runtimeAuth)).toBe(true);
			const sealed = sealRuntimeAuth(key, runtimeAuth);
			expect(sealed.ciphertext.length).toBeLessThanOrEqual(MAX_SEALED_RUNTIME_AUTH_CIPHERTEXT_CHARS);
			const runtimeContext: InheritedContext = {
				...context,
				auth: "runtime",
				runtimeAuth: sealed,
			};
			expect(isInheritedContext(runtimeContext)).toBe(true);
			expect(openRuntimeAuth(key, sealed)).toEqual(runtimeAuth);
		}
	});

	it("rejects runtime credentials beyond the sealed handoff limit before handoff", () => {
		for (const apiKey of ["a".repeat(32_769), "\u0001".repeat(32_768)]) {
			const runtimeAuth = { kind: "api_key" as const, provider: "openai", apiKey };
			expect(isInheritedRuntimeAuth(runtimeAuth)).toBe(false);
			expect(() => sealRuntimeAuth(key, runtimeAuth)).toThrow("sealed handoff limit");
		}
	});

	it("persisted-only auth rejects stored API keys that are bare environment-name references", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-auth-env-"));
		const auth = await AuthStorage.create(path.join(root, "agent.db"));
		const previousTerm = process.env.TERM;
		try {
			process.env.TERM = "xterm-256color";
			auth.requirePersistedCredentials("openai");
			await auth.set("openai", { type: "api_key", key: "TERM" });
			let failure: unknown;
			try {
				await auth.getApiKey("openai");
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("persisted auth login");
			expect(String(failure)).not.toContain("xterm-256color");
			await expect(auth.peekApiKey("openai")).rejects.toThrow("persisted auth login");
		} finally {
			auth.close();
			if (previousTerm === undefined) delete process.env.TERM;
			else process.env.TERM = previousTerm;
		}
	});

	it("a bound child inspects no credential outside its inherited provider", async () => {
		const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-inherited-credential-inspection-"));
		const dbPath = path.join(root, "agent.db");
		const parent = await AuthStorage.create(dbPath);
		let child: AuthStorage | undefined;
		const oauth = (suffix: string) => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			accountId: `account-${suffix}`,
		});
		try {
			await parent.set("anthropic", oauth("parent"));
			// An unbound provider the child must never adopt, even though this store holds it.
			await parent.set("openai-codex", oauth("unbound"));
			const rowId = parent.getEffectivePersistedCredentialRowId("anthropic", "parent-session");
			expect(rowId).toBeDefined();
			child = await AuthStorage.create(dbPath);
			const bound = child;
			bound.requirePersistedCredentials("anthropic", rowId);
			// Provider registration, model discovery and usage attribution probe unrelated
			// providers during child startup; a probe answers "none" instead of aborting it.
			expect(bound.getOAuthCredential("openai-codex")).toBeUndefined();
			expect(bound.getOAuthAccountId("openai-codex")).toBeUndefined();
			// The inherited provider still resolves exactly the parent's pinned row.
			expect(bound.getOAuthCredential("anthropic")?.access).toBe("access-parent");
			expect(bound.getOAuthAccountId("anthropic")).toBe("account-parent");
			// Credential-bearing paths still refuse everything outside the bind.
			await expect(bound.getApiKey("openai-codex")).rejects.toThrow("persisted auth login");
			await expect(bound.peekApiKey("openai-codex")).rejects.toThrow("persisted auth login");
		} finally {
			parent.close();
			child?.close();
		}
	});
});
