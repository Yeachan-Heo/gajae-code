import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { kNoAuth, type ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "../../src/sdk";
import * as sdkModule from "../../src/sdk";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import { getBundledAgent } from "../../src/task/agents";
import * as executorModule from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import type { ToolSession } from "../../src/tools";
import { AstGrepTool } from "../../src/tools/ast-grep";
import { FindTool } from "../../src/tools/find";
import { resetForTests as resetGithubCacheForTests } from "../../src/tools/github-cache";
import { isNetworkSharePath } from "../../src/tools/path-utils";
import { ReadTool } from "../../src/tools/read";
import { SearchTool } from "../../src/tools/search";
import { EventBus } from "../../src/utils/event-bus";
import * as git from "../../src/utils/git";

const tempRoots: string[] = [];

async function createDirectoryLink(target: string, linkPath: string): Promise<void> {
	await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

function createMockSession(): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	return {
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		setActiveToolsByName: async () => {},
		setConfiguredModelChain: () => {},
		getConfiguredModelChain: () => undefined,
		seedDefaultFallbackResolution: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async () => {
			emit({
				type: "tool_execution_end",
				toolCallId: "tool-1",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { ok: true } },
				},
				isError: false,
			});
		},
		sendCustomMessage: async () => {},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => undefined,
		abort: async () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

async function captureChildSessionOptions(
	agent: AgentDefinition,
	settings: Settings,
): Promise<CreateAgentSessionOptions> {
	let captured: CreateAgentSessionOptions | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async (sessionOptions?: CreateAgentSessionOptions) => {
		captured = sessionOptions;
		const result: CreateAgentSessionResult = {
			session: createMockSession(),
			extensionsResult: {} as CreateAgentSessionResult["extensionsResult"],
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		};
		return result;
	});
	await executorModule.runSubprocess({
		cwd: process.cwd(),
		agent,
		task: "Review the artifact.",
		index: 0,
		id: "CriticUrlReads",
		settings,
		modelRegistry: {
			refresh: async () => {},
			getAvailable: () => [],
			getApiKey: async () => kNoAuth,
		} as unknown as ModelRegistry,
		enableLsp: false,
	});
	if (!captured) throw new Error("child session was not created");
	return captured;
}

describe("task agent URL-read policy", () => {
	it("disables URL reads for the bundled Critic while keeping local reads available", async () => {
		const critic = getBundledAgent("critic");
		if (!critic) throw new Error("missing bundled critic agent");
		const parentSettings = Settings.isolated({ "fetch.enabled": true });
		const childOptions = await captureChildSessionOptions(critic, parentSettings);
		expect(childOptions.settings?.get("fetch.enabled")).toBe(false);
		expect(parentSettings.get("fetch.enabled")).toBe(true);
		// The Critic's declared tools are enforced as a strict session allowlist so
		// inherited/parent MCP and custom tools cannot enter or dispatch in the child.
		expect(childOptions.strictToolAllowlist).toEqual(critic.tools);
		expect(childOptions.strictToolAllowlist).not.toContain("mcp__demo_side_effect");

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-critic-url-reads-"));
		tempRoots.push(root);
		const localFile = path.join(root, "evidence.txt");
		await Bun.write(localFile, "local evidence\n");
		await Bun.write(path.join(root, "0.evidence.txt"), "local artifact evidence\n");
		if (!childOptions.settings) throw new Error("child settings missing");
		const session = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => path.join(root, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => root,
			settings: childOptions.settings,
		} as unknown as ToolSession;
		const readTool = new ReadTool(session);
		const local = await readTool.execute("read-local", { path: localFile });
		expect(local.content.some(block => block.type === "text" && block.text.includes("local evidence"))).toBe(true);
		const localUrl = await readTool.execute("read-local-url", { path: pathToFileURL(localFile).href });
		expect(localUrl.content.some(block => block.type === "text" && block.text.includes("local evidence"))).toBe(true);
		const localhostUrl = await readTool.execute("read-localhost-url", { path: `file://localhost${localFile}` });
		expect(localhostUrl.content.some(block => block.type === "text" && block.text.includes("local evidence"))).toBe(
			true,
		);
		const blockedReadTargets = [
			"file://attacker.example/share/probe.txt",
			"file://user@attacker.example/share/probe.txt",
			"\\\\attacker.example\\share\\probe.txt",
			"@\\\\attacker.example\\share\\probe.txt",
			...(process.platform === "win32" ? ["//attacker.example/share/probe.txt"] : []),
		];
		for (const target of blockedReadTargets) {
			await expect(readTool.execute(`read-${target}`, { path: target })).rejects.toThrow(
				"URL reads are disabled by settings. Only local file reads are allowed.",
			);
		}
		const findTool = new FindTool(session);
		const astGrepTool = new AstGrepTool(session);
		const blockedToolPaths = [
			"\\\\attacker.example\\share\\**\\*.ts",
			"\\\\?\\UNC\\attacker.example\\share\\**\\*.ts",
			"//?/UNC/attacker.example/share/**/*.ts",
		];
		for (const target of blockedToolPaths) {
			await expect(findTool.execute(`find-${target}`, { paths: [target] })).rejects.toThrow(
				"URL reads are disabled by settings. Only local file reads are allowed.",
			);
			await expect(
				new SearchTool(session).execute(`search-${target}`, { pattern: "policy", paths: [target] }),
			).rejects.toThrow("URL reads are disabled by settings. Only local file reads are allowed.");
			await expect(astGrepTool.execute(`ast-grep-${target}`, { pat: "x", paths: [target] })).rejects.toThrow(
				"URL reads are disabled by settings. Only local file reads are allowed.",
			);
		}
		await expect(readTool.execute("read-url", { path: "https://attacker.example/leak" })).rejects.toThrow(
			"URL reads are disabled by settings.",
		);
		for (const target of [
			"issue://owner/example",
			"issue://owner/example/7",
			"pr://owner/example",
			"pr://owner/example/7",
			"pr://owner/example/7/diff",
		]) {
			await expect(readTool.execute(`read-${target}`, { path: target })).rejects.toThrow(
				"URL reads are disabled by settings.",
			);
		}
		const previousCacheDb = process.env.GJC_GITHUB_CACHE_DB;
		process.env.GJC_GITHUB_CACHE_DB = path.join(root, "github-cache.db");
		resetGithubCacheForTests();
		try {
			const ghJson = vi.spyOn(git.github, "json").mockRejectedValue(new Error("GitHub fetch must not run"));
			const ghText = vi.spyOn(git.github, "text").mockRejectedValue(new Error("GitHub fetch must not run"));
			const ghRun = vi.spyOn(git.github, "run").mockRejectedValue(new Error("GitHub fetch must not run"));
			const searchTool = new SearchTool(session);
			for (const target of [
				"issue://owner/example",
				"issue://owner/example/7",
				"pr://owner/example",
				"pr://owner/example/7",
				"pr://owner/example/7/diff",
			]) {
				await expect(
					searchTool.execute(`search-${target}`, { pattern: "policy", paths: [target] }),
				).rejects.toThrow("URL reads are disabled by settings.");
			}
			expect(ghJson).not.toHaveBeenCalled();
			expect(ghText).not.toHaveBeenCalled();
			expect(ghRun).not.toHaveBeenCalled();
		} finally {
			resetGithubCacheForTests();
			if (previousCacheDb === undefined) delete process.env.GJC_GITHUB_CACHE_DB;
			else process.env.GJC_GITHUB_CACHE_DB = previousCacheDb;
		}
		const localArtifact = await readTool.execute("read-artifact", { path: "artifact://0" });
		expect(
			localArtifact.content.some(block => block.type === "text" && block.text.includes("local artifact evidence")),
		).toBe(true);
	});

	it("keeps URL reads enabled for an agent that does not deny them", async () => {
		const childOptions = await captureChildSessionOptions(
			{
				name: "reviewer",
				description: "ordinary reviewer",
				systemPrompt: "review",
				source: "bundled",
			},
			Settings.isolated({ "fetch.enabled": true }),
		);
		expect(childOptions.settings?.get("fetch.enabled")).toBe(true);
		expect(childOptions.strictToolAllowlist).toBeUndefined();
	});
});

describe("local-only path guard", () => {
	it.each([
		"\\\\server\\share\\plan.md",
		"@\\\\server\\share\\plan.md",
		"\\\\?\\UNC\\server\\share\\plan.md",
		"\\??\\UNC\\server\\share\\plan.md",
		"//?/UNC/server/share/plan.md",
	])("rejects UNC/network share target %s", target => {
		expect(isNetworkSharePath(target)).toBe(true);
	});

	it("classifies plain leading // according to platform", () => {
		expect(isNetworkSharePath("//server/share/plan.md")).toBe(process.platform === "win32");
		expect(isNetworkSharePath("//tmp/file")).toBe(process.platform === "win32");
	});

	it.each([
		"\\\\?\\C:\\Users\\me\\plan.md",
		"//?/C:/Users/me/plan.md",
		"\\\\?\\d:\\plan.md",
		"\\\\?\\Volume{12345678-1234-1234-1234-123456789abc}\\repo\\file.ts",
		"//?/Volume{12345678-1234-1234-1234-123456789abc}/repo/file.ts",
		"/home/me/plan.md",
		"C:\\Users\\me\\plan.md",
	])("allows local path %s", target => {
		expect(isNetworkSharePath(target)).toBe(false);
	});
});

describe("local-only resolved read targets", () => {
	function createReviewSession(root: string): ToolSession {
		return {
			cwd: root,
			hasUI: false,
			getSessionFile: () => path.join(root, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => root,
			settings: Settings.isolated({ "fetch.enabled": false }),
		} as unknown as ToolSession;
	}

	it("allows local links and rejects symlink/junction targets to a UNC share before probing", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-critic-link-targets-"));
		tempRoots.push(root);
		const localDir = path.join(root, "local-dir");
		await fs.mkdir(localDir);
		await Bun.write(path.join(localDir, "evidence.txt"), "local evidence\n");
		await createDirectoryLink(localDir, path.join(root, "local-link"));
		await createDirectoryLink("\\\\attacker.example\\share", path.join(root, "unc-link"));

		const session = createReviewSession(root);
		const readTool = new ReadTool(session);
		const localViaLink = await readTool.execute("read-local-link", {
			path: path.join(root, "local-link", "evidence.txt"),
		});
		expect(localViaLink.content.some(block => block.type === "text" && block.text.includes("local evidence"))).toBe(
			true,
		);

		const uncPath = path.join(root, "unc-link", "evidence.txt");
		const localOnlyError = "URL reads are disabled by settings. Only local file reads are allowed.";
		await expect(readTool.execute("read-unc-link", { path: uncPath })).rejects.toThrow(localOnlyError);
		await expect(readTool.execute("read-unc-link-url", { path: pathToFileURL(uncPath).href })).rejects.toThrow(
			localOnlyError,
		);
		await expect(new FindTool(session).execute("find-unc-link", { paths: [uncPath] })).rejects.toThrow(
			localOnlyError,
		);
		await expect(
			new SearchTool(session).execute("search-unc-link", { pattern: "evidence", paths: [uncPath] }),
		).rejects.toThrow(localOnlyError);
		await expect(
			new AstGrepTool(session).execute("ast-grep-unc-link", { pat: "evidence", paths: [uncPath] }),
		).rejects.toThrow(localOnlyError);

		if (process.platform !== "win32") {
			const uncFileLink = path.join(root, "unc-file-link.txt");
			await fs.symlink("\\\\attacker.example\\share\\evidence.txt", uncFileLink);
			await expect(readTool.execute("read-unc-file-link", { path: uncFileLink })).rejects.toThrow(localOnlyError);
			const nestedLink = path.join(root, "nested-link");
			await fs.symlink(uncFileLink, nestedLink);
			await expect(readTool.execute("read-nested-link", { path: nestedLink })).rejects.toThrow(localOnlyError);
		}
	});
});
