import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import * as compaction from "@gajae-code/agent-core/compaction";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { type AsyncJob, AsyncJobManager } from "@gajae-code/coding-agent/async";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import {
	createReadonlySessionManager,
	type ReadonlySessionManager,
	SessionManager,
	SessionManagerTestHooks,
} from "@gajae-code/coding-agent/session/session-manager";
import { Snowflake, withTimeout } from "@gajae-code/utils";
import { z } from "zod/v4";
import { MCPManager } from "../src/runtime-mcp/manager";
import { attachExactMcpControls, getExactMcpControls } from "../src/runtime-mcp/redaction";
import { reconciliationStorePath } from "../src/sdk/bus/reconciliation-store";
import * as sdkRuntime from "../src/sdk/host/session-runtime";
import { ArtifactManager } from "../src/session/artifacts";
import type { ClientBridge } from "../src/session/client-bridge";
import type { HostSessionStorage } from "../src/session/host-session-storage";
import * as spotlightConfig from "../src/spotlight/config";
import { BUILTIN_TOOL_DESCRIPTORS, LazyAgentTool, type ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import * as bashUrls from "../src/tools/bash-skill-urls";
import * as urlGuard from "../src/web/insane/url-guard";
import * as scrapers from "../src/web/scrapers/types";
import { createSessionStorage } from "./fixtures/host-session-storage-module";
import { withFixtureBrokerEnvironment } from "./helpers/fixture-broker-cleanup";

type ArtifactAllocation = { id?: string; path?: string };
const tempDirs: string[] = [];

async function createFixture(
	destinationKind: "managed" | "explicit" | "memory" = "managed",
	options: Pick<
		CreateAgentSessionOptions,
		"extensions" | "toolNames" | "notificationHostModeSupported" | "parentTaskPrefix" | "inheritedAsyncJobManager"
	> & {
		asyncJobs?: boolean;
		hostStorage?: HostSessionStorage;
	} = {},
) {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-artifact-allocation-${Snowflake.next()}-`));
	tempDirs.push(tempDir);
	const cwd = path.join(tempDir, "cwd");
	fs.mkdirSync(cwd, { recursive: true });
	const sessionManager =
		destinationKind === "memory"
			? SessionManager.inMemory(cwd)
			: destinationKind === "managed"
				? SessionManager.create(
						cwd,
						SessionManager.managedDestination(cwd, tempDir, options.hostStorage),
						options.hostStorage,
					)
				: SessionManager.create(
						cwd,
						SessionManager.explicitDestination(path.join(tempDir, "sessions")),
						options.hostStorage,
					);
	const { session } = await createAgentSession({
		cwd,
		agentDir: tempDir,
		sessionManager,
		settings: Settings.isolated({ "async.enabled": options.asyncJobs ?? false, "eval.py": false, "eval.js": true }),
		model: getBundledModel("openai", "gpt-4o-mini"),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		toolNames: options.toolNames ?? ["eval"],
		extensions: options.extensions,
		notificationHostModeSupported: options.notificationHostModeSupported,
		parentTaskPrefix: options.parentTaskPrefix,
		inheritedAsyncJobManager: options.inheritedAsyncJobManager,
		workspaceTree: {
			rootPath: cwd,
			rendered: ".",
			truncated: false,
			totalLines: 1,
			agentsMdFiles: [],
		},
	});
	return { tempDir, session, sessionManager };
}

async function enableColdRetirement(session: AgentSession) {
	const { sessionManager } = session;
	for (let index = 0; index < 4; index++)
		sessionManager.appendMessage({ role: "user", content: `cold prefix ${index}`, timestamp: index + 1 });
	const firstKept = sessionManager.appendMessage({ role: "user", content: "retained fork tail", timestamp: 5 });
	sessionManager.appendCompaction("cold prefix summary", undefined, firstKept, 64);
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
	session.settings.set("sessionMemory.mode", "enabled");
	expect(sessionManager.getSessionMemoryStats().coldRetirementActive).toBe(true);
	expect(sessionManager.getSessionMemoryStats().coldEntriesRetired).toBeGreaterThan(0);
}

async function interceptMcpRetirement(session: AgentSession, beforeCommit: () => Promise<void>) {
	const cwd = session.sessionManager.getCwd();
	const manager = new MCPManager(cwd, null, { toolsOnly: true });
	await session.replaceOwnedMcpManager(manager);
	attachExactMcpControls(session, {
		grantSource: "root-interactive-exact-config",
		configPath: path.join(cwd, "mcp.json"),
	});
	const reset = manager.prepareExactServerControlReset.bind(manager);
	vi.spyOn(manager, "prepareExactServerControlReset").mockImplementationOnce(async () => {
		const prepared = await reset();
		return {
			...prepared,
			commit: async () => {
				await beforeCommit();
				await prepared.commit();
			},
		};
	});
}

function captureAsyncDelivery(session: AgentSession, jobs: AsyncJobManager): Promise<string> {
	const delivered = Promise.withResolvers<string>();
	vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
		if (kind !== "async-result") return;
		const { generation, result } = entry as { generation: string; result: string };
		queueMicrotask(() => jobs.releaseDeliveryClaim(generation));
		delivered.resolve(result);
	});
	return delivered.promise;
}

function artifactIdOf(result: { details?: unknown }): string {
	const meta = (result.details as { meta?: { truncation?: { artifactId?: string } } } | undefined)?.meta;
	const id = meta?.truncation?.artifactId;
	if (!id) throw new Error("Expected an allocated artifact ID");
	return id;
}

function textOf(result: { content?: ReadonlyArray<{ type?: string; text?: string }> }): string {
	return (result.content ?? [])
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("");
}

function deferSpotlightSecretSnapshot(): { entered: Promise<void>; proceed: () => void } {
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	vi.spyOn(spotlightConfig, "loadOutboundSecretSnapshot").mockImplementation(async () => {
		entered.resolve();
		await proceed.promise;
		return undefined;
	});
	return { entered: entered.promise, proceed: () => proceed.resolve() };
}

describe("SDK output artifact allocation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		for (const tempDir of tempDirs.splice(0)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("forwards the original allocation refusal through a real SDK tool execution", async () => {
		const fixture = await createFixture();
		const refusal = new Error("artifact allocation refused");
		const allocateArtifactPath = vi.spyOn(fixture.sessionManager, "allocateArtifactPath").mockRejectedValue(refusal);

		try {
			const evalTool = fixture.session.getToolByName("eval");
			if (!evalTool) throw new Error("Expected eval tool");
			const execution = evalTool.execute("allocation-refusal", {
				cells: [{ language: "js", code: "const value = 1;" }],
			});

			await expect(execution).rejects.toBe(refusal);
			expect(allocateArtifactPath).toHaveBeenCalledWith("eval");
		} finally {
			await fixture.session.dispose();
		}
	});

	it("keeps the existing stale-eval refusal when disposal starts during allocation", async () => {
		// A managed store reserves nothing, so hold a real pathname-backed allocation.
		const fixture = await createFixture("explicit");
		const allocationStarted = Promise.withResolvers<ArtifactAllocation>();
		const releaseAllocation = Promise.withResolvers<void>();
		const allocateOriginal = fixture.sessionManager.allocateArtifactPath.bind(fixture.sessionManager);
		const allocateArtifactPath = vi
			.spyOn(fixture.sessionManager, "allocateArtifactPath")
			.mockImplementation(async toolType => {
				const allocation = await allocateOriginal(toolType);
				allocationStarted.resolve(allocation);
				await releaseAllocation.promise;
				return allocation;
			});
		let disposeSession: Promise<void> | undefined;

		try {
			const evalTool = fixture.session.getToolByName("eval");
			if (!evalTool) throw new Error("Expected eval tool");
			const execution = evalTool.execute("allocation-during-dispose", {
				cells: [{ language: "js", code: "const value = 1;" }],
			});
			const allocation = await allocationStarted.promise;
			if (!allocation.id) throw new Error("Expected an artifact allocation identity");
			expect(allocation.id).toMatch(/^\d+$/);

			disposeSession = fixture.session.dispose();
			releaseAllocation.resolve();
			await expect(execution).rejects.toThrow(
				"Python execution is unavailable while session disposal is in progress",
			);
			expect(allocateArtifactPath).toHaveBeenCalledWith("eval");
			await disposeSession;
		} finally {
			releaseAllocation.resolve();
			if (disposeSession) {
				await disposeSession;
			} else {
				await fixture.session.dispose();
			}
		}
	});

	it("passes through a real allocation identity and path for a successful SDK tool call", async () => {
		const fixture = await createFixture("explicit");
		const allocateOriginal = fixture.sessionManager.allocateArtifactPath.bind(fixture.sessionManager);
		let allocation: ArtifactAllocation | undefined;
		const allocateArtifactPath = vi
			.spyOn(fixture.sessionManager, "allocateArtifactPath")
			.mockImplementation(async toolType => {
				const allocated = await allocateOriginal(toolType);
				allocation = allocated;
				return allocated;
			});

		try {
			const evalTool = fixture.session.getToolByName("eval");
			if (!evalTool) throw new Error("Expected eval tool");
			const result = await evalTool.execute("allocation-success", {
				cells: [
					{
						language: "js",
						code: "console.log('sdk allocation control'); console.log('x'.repeat(60000));",
					},
				],
			});

			expect(allocateArtifactPath).toHaveBeenCalledWith("eval");
			if (!allocation?.id || !allocation.path) throw new Error("Expected a path-backed artifact allocation");
			expect(allocation.id).toMatch(/^\d+$/);
			const artifactsDir = fixture.sessionManager.getArtifactsDir();
			if (!artifactsDir) throw new Error("Expected a persisted session artifact directory");
			expect(path.resolve(path.dirname(allocation.path))).toBe(path.resolve(artifactsDir));
			expect(path.basename(allocation.path)).toBe(`${allocation.id}.eval.log`);
			expect(fs.readFileSync(allocation.path, "utf8")).toContain("sdk allocation control");
			expect(result.content.some(block => block.type === "text")).toBe(true);
		} finally {
			await fixture.session.dispose();
		}
	});

	it("forks without reserving an unrelated closing job manager's endpoint", async () => {
		const { session } = await createFixture("explicit", { parentTaskPrefix: "0-Child" });
		const previous = AsyncJobManager.instance();
		const foreign = new AsyncJobManager({ onJobComplete: async () => {} });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		try {
			await enableColdRetirement(session);
			expect(AsyncJobManager.forEndpoint(session.sessionId)).toBeUndefined();
			AsyncJobManager.setInstance(foreign);
			foreign.register("bash", "unrelated", async () => {
				started.resolve();
				return release.promise;
			});
			await withTimeout(started.promise, 2000, "Foreign job did not start");
			const closing = foreign.dispose({ timeoutMs: 5000 });
			try {
				expect(AsyncJobManager.instance()).toBe(foreign);
				expect(await session.fork()).toBe(true);
				expect(AsyncJobManager.forEndpoint(session.sessionId)).toBeUndefined();
			} finally {
				release.resolve("done");
				await closing;
			}
		} finally {
			release.resolve("done");
			AsyncJobManager.setInstance(previous);
			await session.dispose();
		}
	});

	it("allocates output from a retained eval tool in the committed cold fork", async () => {
		const { session, sessionManager: original } = await createFixture("explicit");
		try {
			const tool = session.getToolByName("eval");
			if (!tool) throw new Error("Expected eval tool");
			const run = async (marker: string) => {
				const result = await tool.execute(marker, {
					cells: [{ language: "js", code: `console.log('${marker}'); console.log('x'.repeat(60000));` }],
				});
				const file = await session.sessionManager.getArtifactPath(artifactIdOf(result));
				if (!file) throw new Error("Expected saved eval output");
				expect(await Bun.file(file).text()).toContain(marker);
				return file;
			};
			const before = await run("before-fork");
			const bytes = await Bun.file(before).text();
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			expect(session.sessionManager).not.toBe(original);
			expect(original.getArtifactManager()).toBeNull();
			const after = await run("after-fork");
			expect(session.sessionManager.getArtifactsDir()).toBe(path.dirname(after));
			expect(path.dirname(after)).not.toBe(path.dirname(before));
			expect(await Bun.file(before).text()).toBe(bytes);
		} finally {
			await session.dispose();
		}
	});

	it("keeps the previous tool owner through a failed cold fork and retries the switch", async () => {
		const { session, sessionManager: original } = await createFixture("explicit", { asyncJobs: true });
		const foreign = new AsyncJobManager({ onJobComplete: async () => {} });
		try {
			await enableColdRetirement(session);
			const generation = session.sessionLifecycle.generation;
			let pendingOwner: string | undefined;
			let candidate: SessionManager | undefined;
			attachExactMcpControls(session, {
				grantSource: "root-interactive-exact-config",
				configPath: path.join(original.getCwd(), "mcp.json"),
			});
			const grant = getExactMcpControls(session);
			expect(grant).toBeDefined();
			// Race the pending endpoint after provisional adoption but before retiring MCP controls.
			const failure = new Error("observer setup refused");
			vi.spyOn(SessionManager.prototype, "setPersistErrorObserver").mockImplementationOnce(() => {
				candidate = session.sessionManager;
				pendingOwner = session.toolSessionManager.getSessionId();
				expect(AsyncJobManager.forEndpoint(candidate.getSessionId())).toBeUndefined();
				expect(AsyncJobManager.registerForEndpoint(candidate.getSessionId(), foreign)).toBe(false);
				throw failure;
			});
			await expect(session.fork()).rejects.toBe(failure);
			expect(getExactMcpControls(session)).toBe(grant);
			expect(pendingOwner).toBe(original.getSessionId());
			expect(session.sessionManager).toBe(original);
			expect(session.sessionLifecycle.generation).toBe(generation);
			if (!candidate || candidate === original) throw new Error("Expected a provisional fork");
			expect(candidate.getArtifactManager()).toBeNull();
			expect(AsyncJobManager.registerForEndpoint(candidate.getSessionId(), foreign)).toBe(true);
			expect(AsyncJobManager.forEndpoint(original.getSessionId())).toBe(session.getAsyncJobManager());
			const publish = session.toolSessionManager.captureArtifactPublication();
			expect(await publish("still authorized", "note")).toBeDefined();
			expect(await session.fork()).toBe(true);
			expect(session.toolSessionManager).not.toBe(original);
			expect(getExactMcpControls(session)).toBeUndefined();
			expect(AsyncJobManager.forEndpoint(session.sessionId)).toBe(session.getAsyncJobManager());
			await expect(publish("stale", "note")).rejects.toThrow("Session manager is closing");
		} finally {
			AsyncJobManager.unregisterManager(foreign);
			await foreign.dispose();
			await session.dispose();
		}
	});

	it("preserves the committed owner through a rejected asynchronous MCP retirement", async () => {
		const { session, sessionManager: original } = await createFixture("explicit", { asyncJobs: true });
		try {
			await enableColdRetirement(session);
			const failure = new Error("retirement refused");
			let provisional: SessionManager | undefined;
			let id: string | undefined;
			await interceptMcpRetirement(session, async () => {
				provisional = session.sessionManager;
				expect(provisional).not.toBe(original);
				expect(session.toolSessionManager).toBe(original);
				id = await session.toolSessionManager.saveArtifact("prior output", "note");
				throw failure;
			});
			const grant = getExactMcpControls(session);
			expect(grant).toBeDefined();
			await expect(session.fork()).rejects.toBe(failure);
			if (!id || !provisional) throw new Error("Missing retirement attempt");
			expect(session.sessionManager).toBe(original);
			expect(getExactMcpControls(session)).toBe(grant);
			expect(AsyncJobManager.forEndpoint(provisional.getSessionId())).toBeUndefined();
			expect(AsyncJobManager.forEndpoint(original.getSessionId())).toBe(session.getAsyncJobManager());
			expect(await original.getArtifactManager()?.readRange(id)).toBe("prior output");
		} finally {
			await session.dispose();
		}
	});

	it.each([
		"before",
		"during",
		"awaited before",
		"after store replacement during",
	])("restores pending output rights without reviving control handles for first registration %s switch", async when => {
		const { session, sessionManager: original } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			const other = SessionManager.create(
				original.getCwd(),
				SessionManager.explicitDestination(original.getSessionDir()),
			);
			other.appendMessage({ role: "user", content: "other", timestamp: 1 });
			await other.ensureOnDisk();
			await other.flush();
			const file = other.getSessionFile();
			await other.close();
			const jobs = session.getAsyncJobManager();
			if (!jobs || !file) throw new Error("Expected a second session and job manager");
			const awaited = when === "awaited before";
			const replaced = when === "after store replacement during";
			const queued = Promise.withResolvers<void>();
			if (awaited) session.onQueuedAwaitedResult(queued.resolve);
			const delivered = awaited ? undefined : captureAsyncDelivery(session, jobs);
			const endpoint = original.getSessionId();
			const control = jobs.getSubagentControlScope();
			let job: AsyncJob | undefined;
			const register = () => {
				job = jobs.getJob(
					jobs.register(
						"bash",
						"prior",
						() => release.promise,
						awaited ? { ownerId: session.getAgentId(), await: true } : undefined,
					),
				);
			};
			if (when === "before" || awaited) register();
			else {
				if (replaced) {
					const snapshot = original.captureRollbackState.bind(original);
					vi.spyOn(original, "captureRollbackState").mockImplementationOnce(async () => {
						const captured = await snapshot();
						original.adoptArtifactManager(new ArtifactManager(path.join(original.getCwd(), "other-store")));
						return captured;
					});
				}
				const load = original.setSessionFile.bind(original);
				vi.spyOn(original, "setSessionFile").mockImplementationOnce(async (...args) => {
					register();
					await load(...args);
				});
			}
			vi.spyOn(original, "stageAdoptedArtifactManagerForTransition").mockImplementationOnce(() => {
				if (!job) throw new Error("Expected pending job");
				expect(jobs.isCurrentEndpointJob(job)).toBe(false);
				throw new Error("reject switch after registration");
			});
			await expect(session.switchSession(file)).rejects.toThrow("reject switch after registration");
			expect(AsyncJobManager.forEndpoint(endpoint)).toBe(jobs);
			expect(jobs.getSubagentControlScope()).not.toBe(control);
			if (!job) throw new Error("Missing prior registration");
			expect(jobs.isCurrentEndpointJob(job)).toBe(!replaced);
			const output = "restored output\n".repeat(1_000);
			release.resolve(output);
			if (!delivered) {
				await withTimeout(queued.promise, 3000, "Missing awaited result after rollback");
				const token = session.queuedAwaitedResultGeneration;
				if (token === undefined) throw new Error("Missing Stop token after rollback");
				expect(session.discardQueuedAwaitedResult(token)).toBe(true);
				expect(session.yieldQueue.hasQueuedAwaitedResult()).toBe(false);
				return;
			}
			const text = await withTimeout(delivered, 3_000, "Missing completion after rollback");
			if (replaced) {
				expect(text).toContain("restored output");
				expect(text).not.toContain("artifact://");
				return;
			}
			const ref = text.match(/artifact:\/\/(\d+)/)?.[1];
			if (!ref) throw new Error("Missing artifact after rollback");
			expect(await original.getArtifactManager()?.readRange(ref)).toBe(output);
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("only stores unowned async completions registered on the current side of a cold fork", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		const saved = Promise.withResolvers<string>();
		const started = Promise.withResolvers<void>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected an SDK job manager");
			const results = new Map<string, string>();
			const delivered = Promise.withResolvers<void>();
			vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
				if (kind !== "async-result") return;
				const { jobId, generation, result } = entry as { jobId: string; generation: string; result: string };
				// This test consumes the receipt instead of waking a model turn.
				queueMicrotask(() => jobs.releaseDeliveryClaim(generation));
				results.set(jobId, result);
				if (results.size === 3) delivered.resolve();
			});
			await enableColdRetirement(session);
			const prior = jobs.register("bash", "predecessor", () => release.promise);
			vi.spyOn(session.sessionManager, "captureArtifactPublication").mockImplementationOnce(() => async () => {
				started.resolve();
				return saved.promise;
			});
			const inFlight = jobs.register("bash", "saving", async () => "saving output\n".repeat(1_200));
			await withTimeout(started.promise, 3_000, "Missing predecessor save");
			expect(await session.fork()).toBe(true);
			saved.resolve("12345");
			const ownerManager = session.sessionManager;
			const originalPublication = ownerManager.captureArtifactPublication();
			const publish = vi.fn((content: string, toolType: string) => originalPublication(content, toolType));
			const save = vi.spyOn(ownerManager, "captureArtifactPublication").mockImplementation(() => publish);
			const output = "fresh output\n".repeat(1_200);
			const fresh = jobs.register("bash", "successor", async () => output);
			release.resolve("earlier output\n".repeat(1_200));
			await withTimeout(delivered.promise, 3_000, "Missing async completion");
			expect(results.get(inFlight)).toContain("saving output");
			expect(results.get(inFlight)).not.toContain("artifact://");
			expect(results.get(prior)).toContain("earlier output");
			expect(results.get(prior)).not.toContain("artifact://");
			expect(save).toHaveBeenCalledTimes(1);
			expect(publish).toHaveBeenCalledWith(output, "async");
			const id = results.get(fresh)?.match(/artifact:\/\/(\d+)/)?.[1];
			if (!id) throw new Error("Expected async artifact");
			expect(await session.sessionManager.getArtifactManager()?.readRange(id)).toBe(output);
		} finally {
			saved.resolve("12345");
			release.resolve("closing");
			await session.dispose();
		}
	});

	it.each(["replace", "release", "readopt"])("withholds delayed output after same-transcript store %s", async mode => {
		const { session, sessionManager, tempDir } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const store = new ArtifactManager(path.join(tempDir, "first"));
			sessionManager.adoptArtifactManager(store);
			const delivered = captureAsyncDelivery(session, jobs);
			const save = vi.spyOn(sessionManager, "saveArtifact");
			const id = jobs.register("bash", "pending", () => release.promise);
			sessionManager.adoptArtifactManager(store);
			expect(jobs.isCurrentEndpointJob(jobs.getJob(id)!)).toBe(true);
			if (mode === "replace") sessionManager.adoptArtifactManager(new ArtifactManager(path.join(tempDir, "other")));
			else sessionManager.releaseArtifactManager(store);
			if (mode === "readopt") sessionManager.adoptArtifactManager(store);
			release.resolve("earlier storage\n".repeat(1000));
			const text = await withTimeout(delivered, 3000, "Missing previous-store completion");
			expect(text).toContain("earlier storage");
			expect(text).not.toContain("artifact://");
			expect(save).not.toHaveBeenCalled();
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("lease boundary strips local Spotlight marker links after store replacement", async () => {
		const { session, sessionManager, tempDir } = await createFixture("explicit", {
			asyncJobs: true,
			toolNames: ["bash", "job"],
		});
		try {
			await enableColdRetirement(session);
			session.settings.set("tools.bashOutputHeadBytes", 0);
			session.settings.set("tools.bashOutputTailBytes", 1024);
			session.settings.set("spotlight.enabled", true);
			session.settings.set("spotlight.url", "http://127.0.0.1:1");
			session.settings.set("spotlight.timeoutMs", 1_000);
			session.settings.set("spotlight.minBytes", 100);
			vi.spyOn(spotlightConfig, "createSpotlightScorer").mockResolvedValue({
				score: async (lines: readonly string[]) => lines.map(line => (line.includes("needle") ? 1 : 0)),
				usesRegexRedaction: () => false,
			} as never);
			const jobs = session.getAsyncJobManager();
			const bash = session.getToolByName("bash");
			if (!jobs || !bash) throw new Error("Expected async Spotlight Bash");
			const failure = new Error("cancel provisional fork");
			let jobId = "";
			const command = `seq 1 240 | awk 'BEGIN{n=121} { if ($1==n) printf "row %04d needle https://example.invalid/needle artifact:\\057\\05799999 payload padding padding\\n", $1; else printf "row %04d payload padding padding padding padding padding padding\\n", $1 }'; printf 'printed artifact:%s99999 https://example.invalid/tail\\n' '//'`;
			await interceptMcpRetirement(session, async () => {
				const queued = Promise.withResolvers<void>();
				const stop = jobs.onChange(() => {
					if (session.yieldQueue.has("async-result")) queued.resolve();
				});
				try {
					const start = await bash.execute(
						"spotlight-boundary",
						{ command, async: true, timeout: 30 },
						undefined,
						undefined,
						{
							sessionManager: createReadonlySessionManager(sessionManager),
						} as unknown as AgentToolContext,
					);
					jobId = (start.details as { async?: { jobId?: string } }).async?.jobId ?? "";
					await withTimeout(queued.promise, 10_000, "Missing queued Spotlight result");
				} finally {
					stop();
				}
				throw failure;
			});
			await expect(session.fork()).rejects.toBe(failure);
			const job = jobs.getJob(jobId);
			if (!job) throw new Error("Expected completed Spotlight job");
			const rawResult = job.resultText ?? "";
			const markers = rawResult
				.split("\n")
				.filter(line => line.startsWith("… [") && line.includes("full output: artifact://"));
			expect(markers.length).toBeGreaterThan(0);
			const artifactId = markers[0]!.match(/artifact:\/\/(\d+)/u)?.[1] ?? "";
			if (!artifactId) throw new Error(`Missing generated Spotlight artifact reference: ${rawResult}`);
			expect(rawResult).toContain("printed artifact://99999 https://example.invalid/tail");
			expect(rawResult).toContain("needle https://example.invalid/needle artifact://99999");
			sessionManager.adoptArtifactManager(new ArtifactManager(path.join(tempDir, "replacement")));
			await expect(sessionManager.getArtifactManager()!.readRange(artifactId)).rejects.toThrow();
			expect(jobs.isCurrentEndpointJob(job)).toBe(false);
			const batch = session.yieldQueue.drainStepBoundary();
			expect(batch).toHaveLength(1);
			const queuedText = JSON.stringify(batch);
			expect(queuedText).not.toContain(`artifact://${artifactId}`);
			expect(queuedText).not.toContain("full output: artifact://");
			expect(queuedText).toContain("[Output saved in the previous session.]");
			expect(queuedText).toContain("printed artifact://99999 https://example.invalid/tail");
			expect(queuedText).toContain("needle https://example.invalid/needle artifact://99999");
			const jobTool = session.getToolByName("job");
			if (!jobTool) throw new Error("Expected job tool");
			for (const query of [{ list: true }, { poll: [jobId] }]) {
				const snapshot = await jobTool.execute("inspect-spotlight", query);
				for (const output of [textOf(snapshot), JSON.stringify(snapshot.details)]) {
					expect(output).not.toContain(`artifact://${artifactId}`);
					expect(output).not.toContain("full output: artifact://");
					expect(output).toContain("[Output saved in the previous session.]");
					expect(output).toContain("printed artifact://99999 https://example.invalid/tail");
					expect(output).toContain("needle https://example.invalid/needle artifact://99999");
				}
			}
		} finally {
			await session.dispose();
		}
	}, 20_000);

	it("removes already queued references after same-transcript store replacement", async () => {
		const { session, sessionManager, tempDir } = await createFixture("explicit", { asyncJobs: true });
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Missing jobs");
			await enableColdRetirement(session);
			const output = "queued in A\n".repeat(1300);
			const failure = new Error("cancel provisional fork");
			await interceptMcpRetirement(session, async () => {
				const queued = Promise.withResolvers<void>();
				const stop = jobs.onChange(() => {
					if (session.yieldQueue.has("async-result")) queued.resolve();
				});
				try {
					jobs.register("bash", "queued", async () => output);
					await withTimeout(queued.promise, 3000, "Missing queued result");
				} finally {
					stop();
				}
				throw failure;
			});
			await expect(session.fork()).rejects.toBe(failure);
			expect(await sessionManager.getArtifactManager()?.readRange("0")).toBe(output);
			sessionManager.adoptArtifactManager(new ArtifactManager(path.join(tempDir, "second")));
			expect(await sessionManager.saveArtifact("unrelated", "async")).toBe("0");
			const text = JSON.stringify(session.yieldQueue.drainStepBoundary());
			expect(text).toContain("queued in A");
			expect(text).not.toContain("artifact://");
		} finally {
			await session.dispose();
		}
	});

	it("does not revive prior deliveries when the same endpoint and file reappear", async () => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const delivered = captureAsyncDelivery(session, jobs);
			const save = vi.spyOn(sessionManager, "saveArtifact");
			jobs.register("bash", "prior", () => release.promise);
			const generation = sessionManager.getSessionIdentityGeneration();
			vi.spyOn(sessionManager, "getSessionIdentityGeneration").mockReturnValue(generation + 2);
			release.resolve("prior generation\n".repeat(1_000));
			const text = await withTimeout(delivered, 3_000, "Missing completion after reentry");
			expect(text).toContain("prior generation");
			expect(text).not.toContain("artifact://");
			expect(save).not.toHaveBeenCalled();
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("keeps full output when a pending fork hook cancels the transition", async () => {
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { session } = await createFixture("explicit", {
			asyncJobs: true,
			extensions: [
				api => {
					api.on("session_before_switch", async () => {
						entered.resolve();
						await proceed.promise;
						return { cancel: true };
					});
				},
			],
		});
		const release = Promise.withResolvers<string>();
		let pending: Promise<boolean> | undefined;
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const delivered = captureAsyncDelivery(session, jobs);
			const output = "preserved output\n".repeat(1_000);
			jobs.register("bash", "original", () => release.promise);
			pending = session.fork();
			await withTimeout(entered.promise, 3_000, "Missing fork hook");
			release.resolve(output);
			const text = await withTimeout(delivered, 3_000, "Missing completion during hook");
			proceed.resolve();
			expect(await pending).toBe(false);
			const id = text.match(/artifact:\/\/(\d+)/)?.[1];
			if (!id) throw new Error("Missing full output after cancelled fork");
			expect(await session.sessionManager.getArtifactManager()?.readRange(id)).toBe(output);
		} finally {
			proceed.resolve();
			release.resolve("closing");
			await pending;
			await session.dispose();
		}
	});

	it("refuses predecessor output during branch MCP retirement before endpoint rekey", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		let pending: Promise<{ cancelled: boolean }> | undefined;
		try {
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			const owner = session.sessionManager;
			const endpoint = owner.getSessionId();
			const entry = owner.appendMessage({ role: "user", content: "branch here", timestamp: 6 });
			await interceptMcpRetirement(session, async () => {
				entered.resolve();
				await proceed.promise;
			});
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const delivered = captureAsyncDelivery(session, jobs);
			jobs.register("bash", "predecessor", () => release.promise);
			pending = session.branch(entry);
			await withTimeout(entered.promise, 3_000, "Missing MCP retirement");
			expect(session.sessionManager).toBe(owner);
			expect(owner.getSessionId()).not.toBe(endpoint);
			expect(AsyncJobManager.forEndpoint(endpoint)).toBe(jobs);
			const save = vi.spyOn(owner, "saveArtifact");
			release.resolve("prior output\n".repeat(1_200));
			const text = await withTimeout(delivered, 3_000, "Missing completion during retirement");
			expect(save).not.toHaveBeenCalled();
			expect(text).toContain("prior output");
			expect(text).not.toContain("artifact://");
			proceed.resolve();
			expect((await pending).cancelled).toBe(false);
		} finally {
			proceed.resolve();
			release.resolve("closing");
			try {
				await pending;
			} finally {
				await session.dispose();
			}
		}
	});

	it("keeps a successor job registered during branch retirement after routing catches up", async () => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const delivered = captureAsyncDelivery(session, jobs);
			const endpoint = sessionManager.getSessionId();
			sessionManager.appendMessage({ role: "user", content: "base", timestamp: 1 });
			const branch = sessionManager.appendMessage({ role: "user", content: "branch", timestamp: 2 });
			await interceptMcpRetirement(session, async () => {
				expect(sessionManager.getSessionId()).not.toBe(endpoint);
				expect(AsyncJobManager.forEndpoint(endpoint)).toBe(jobs);
				jobs.register("bash", "successor", () => release.promise);
			});
			expect((await session.branch(branch)).cancelled).toBe(false);
			expect(AsyncJobManager.forEndpoint(sessionManager.getSessionId())).toBe(jobs);
			const output = "successor job\n".repeat(1_200);
			release.resolve(output);
			const text = await withTimeout(delivered, 3_000, "Missing successor job");
			const id = text.match(/artifact:\/\/(\d+)/)?.[1];
			if (!id) throw new Error("Missing successor job artifact after rekey");
			expect(await sessionManager.getArtifactManager()?.readRange(id)).toBe(output);
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it.each([
		"explicit",
		"memory",
		"first save during handoff",
	] as const)("restores earlier deliveries after a rejected handoff retirement (%s)", async mode => {
		const { session, sessionManager } = await createFixture(mode === "explicit" ? mode : "memory", {
			asyncJobs: true,
		});
		const release = Promise.withResolvers<string>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs || !session.model) throw new Error("Expected SDK jobs and model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-key");
			vi.spyOn(compaction, "generateHandoff").mockResolvedValue("## Goal\nContinue");
			sessionManager.appendMessage({ role: "user", content: "prior", timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			await sessionManager.ensureOnDisk();
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const endpoint = sessionManager.getSessionId();
			const generation = sessionManager.getSessionIdentityGeneration();
			await interceptMcpRetirement(session, async () => {
				expect(sessionManager.getSessionId()).not.toBe(endpoint);
				throw new Error("handoff MCP refused");
			});
			const delivered = captureAsyncDelivery(session, jobs);
			jobs.register("bash", "prior", () => release.promise);
			if (mode !== "explicit") expect(sessionManager.getArtifactManager()).toBeNull();
			if (mode === "first save during handoff") {
				const prepare = sessionManager.prepareNewSession.bind(sessionManager);
				vi.spyOn(sessionManager, "prepareNewSession").mockImplementationOnce(async (...args) => {
					expect(await sessionManager.saveArtifact("first", "note")).toBe("0");
					return prepare(...args);
				});
			}
			await expect(session.handoff()).rejects.toThrow("handoff MCP refused");
			expect(sessionManager.getSessionId()).toBe(endpoint);
			expect(sessionManager.getSessionIdentityGeneration()).toBeGreaterThan(generation);
			const output = "before handoff\n".repeat(1_200);
			release.resolve(output);
			const text = await withTimeout(delivered, 3_000, "Missing completion after handoff");
			const id = text.match(/artifact:\/\/(\d+)/)?.[1];
			if (!id) throw new Error("Missing artifact after handoff rollback");
			expect(await sessionManager.getArtifactManager()?.readRange(id)).toBe(output);
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("retires a provisional first save across a rejected empty handoff", async () => {
		const { session, sessionManager } = await createFixture("memory");
		try {
			if (!session.model) throw new Error("Expected SDK model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-key");
			vi.spyOn(compaction, "generateHandoff").mockResolvedValue("## Goal\nContinue");
			sessionManager.appendMessage({ role: "user", content: "prior", timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			await sessionManager.ensureOnDisk();
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const endpoint = sessionManager.getSessionId();
			expect(sessionManager.getArtifactManager()).toBeNull();
			await interceptMcpRetirement(session, async () => {
				expect(sessionManager.getSessionId()).not.toBe(endpoint);
				expect(sessionManager.getArtifactManager()).toBeNull();
				expect(await sessionManager.saveArtifact("successor", "note")).toBe("0");
				throw new Error("handoff MCP refused");
			});
			await expect(session.handoff()).rejects.toThrow("handoff MCP refused");
			expect(sessionManager.getSessionId()).toBe(endpoint);
			expect(sessionManager.getArtifactManager()).toBeNull();
			expect(await sessionManager.saveArtifact("predecessor", "note")).toBe("0");
			expect(await sessionManager.getArtifactManager()?.readRange("0")).toBe("predecessor");
			expect(await sessionManager.saveArtifact("after", "note")).toBe("1");
		} finally {
			await session.dispose();
		}
	});

	it("preserves a provisional first save across a committed empty handoff", async () => {
		const { session, sessionManager } = await createFixture("memory");
		try {
			if (!session.model) throw new Error("Expected SDK model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-key");
			vi.spyOn(compaction, "generateHandoff").mockResolvedValue("## Goal\nContinue");
			sessionManager.appendMessage({ role: "user", content: "prior", timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			await sessionManager.ensureOnDisk();
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const endpoint = sessionManager.getSessionId();
			expect(sessionManager.getArtifactManager()).toBeNull();
			await interceptMcpRetirement(session, async () => {
				expect(sessionManager.getSessionId()).not.toBe(endpoint);
				expect(sessionManager.getArtifactManager()).toBeNull();
				expect(await sessionManager.saveArtifact("successor", "note")).toBe("0");
			});
			await session.handoff();
			expect(sessionManager.getSessionId()).not.toBe(endpoint);
			expect(sessionManager.getArtifactManager()).not.toBeNull();
			expect(await sessionManager.getArtifactManager()?.readRange("0")).toBe("successor");
			expect(await sessionManager.saveArtifact("after", "note")).toBe("1");
		} finally {
			await session.dispose();
		}
	});

	it("close waits on an unrecovered predecessor init and reclaims its temp directory", async () => {
		const { session, sessionManager } = await createFixture("memory");
		const hookEntered = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		let predecessorDir: string | undefined;
		let firstSave: Promise<string | undefined> | undefined;
		let disposal: Promise<void> | undefined;
		SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = async dir => {
			predecessorDir = dir;
			hookEntered.resolve();
			await releaseInit.promise;
		};
		try {
			if (!session.model) throw new Error("Expected SDK model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-key");
			vi.spyOn(compaction, "generateHandoff").mockResolvedValue("## Goal\nContinue");
			sessionManager.appendMessage({ role: "user", content: "prior", timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			await sessionManager.ensureOnDisk();
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			firstSave = sessionManager.saveArtifact("first", "note");
			await withTimeout(hookEntered.promise, 3_000, "Missing predecessor init hook");
			if (!predecessorDir) throw new Error("Missing predecessor init directory");
			expect(fs.existsSync(predecessorDir)).toBe(true);
			await interceptMcpRetirement(session, async () => {
				throw new Error("handoff MCP refused");
			});
			await expect(session.handoff()).rejects.toThrow("handoff MCP refused");
			const closeEntered = Promise.withResolvers<void>();
			let closeSettled = false;
			const closeStrict = sessionManager.closeStrict.bind(sessionManager);
			vi.spyOn(sessionManager, "closeStrict").mockImplementationOnce(() => {
				closeEntered.resolve();
				const outcome = closeStrict();
				void outcome.then(
					() => {
						closeSettled = true;
					},
					() => {
						closeSettled = true;
					},
				);
				return outcome;
			});
			disposal = session.dispose();
			await withTimeout(closeEntered.promise, 3_000, "Missing predecessor init close");
			await Bun.sleep(0);
			expect(closeSettled).toBe(false);
			expect(fs.existsSync(predecessorDir)).toBe(true);
			releaseInit.resolve();
			await withTimeout(disposal, 3_000, "Close did not wait for predecessor init cleanup");
			expect(closeSettled).toBe(true);
			expect(fs.existsSync(predecessorDir)).toBe(false);
			expect(await withTimeout(firstSave, 3_000, "Missing predecessor init save")).toBeUndefined();
		} finally {
			releaseInit.resolve();
			SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = undefined;
			if (firstSave) await firstSave;
			if (disposal) await disposal;
			else await session.dispose();
		}
	});

	it.each([
		true,
		false,
	])("binds awaited output during MCP retirement to the committed owner (commit: %s)", async commit => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true });
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const output = "awaited pending fork\n".repeat(900);
			const failure = new Error("MCP rollback");
			let outcome = "";
			await interceptMcpRetirement(session, async () => {
				const provisional = session.sessionManager;
				expect(provisional).not.toBe(sessionManager);
				const save = vi.spyOn(provisional, "saveArtifact");
				const queued = Promise.withResolvers<void>();
				const enqueue = session.yieldQueue.enqueue.bind(session.yieldQueue);
				vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
					enqueue(kind, entry);
					if (kind === "async-result") queued.resolve();
				});
				const id = jobs.register("bash", "awaited", async () => output, {
					ownerId: session.getAgentId(),
					await: true,
				});
				outcome = `Job ${id}: completed\n${output}`;
				await withTimeout(queued.promise, 3_000, "Missing awaited outcome during retirement");
				expect(save).not.toHaveBeenCalled();
				if (!commit) throw failure;
			});
			if (commit) expect(await session.fork()).toBe(true);
			else await expect(session.fork()).rejects.toBe(failure);
			expect(session.yieldQueue.hasQueuedAwaitedResult()).toBe(!commit);
			const batch = session.yieldQueue.drainStepBoundary();
			expect(batch).toHaveLength(1);
			const text = JSON.stringify(batch);
			expect(text).toContain("awaited pending fork");
			if (commit) expect(text).not.toContain("artifact://");
			else {
				const id = text.match(/artifact:\/\/(\d+)/)?.[1];
				if (!id) throw new Error("Missing restored awaited reference");
				expect(await sessionManager.getArtifactManager()?.readRange(id)).toBe(outcome);
			}
		} finally {
			await session.dispose();
		}
	});

	it("keeps the receipt but not the predecessor reference on parked fold replay", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const id = jobs.register("bash", "parked", () => release.promise);
			const job = jobs.getJob(id);
			if (!job) throw new Error("Missing pending job");
			expect(await session.fork()).toBe(true);
			const save = vi.spyOn(session.sessionManager, "captureArtifactPublication");
			const delivered = captureAsyncDelivery(session, jobs);
			const folding = session.foldCoordinator.requestFold({
				kind: "bash-managed",
				jobId: id,
				jobGeneration: job.generation,
				label: "parked",
				cwdSensitive: true,
				originatingTurn: true,
				getJob: () => job,
				outputRef: { jobId: id, generation: job.generation, instruction: "inspect parked output" },
				detachObserver: () => "resolved",
				resolveForegroundObserver: () => "resolved",
			});
			expect(session.foldCoordinator.onDelivery(job, "parked text\n".repeat(1_200)).kind).toBe("parked");
			expect((await folding).status).toBe("folded");
			const text = await withTimeout(delivered, 3_000, "Missing parked output");
			expect(text).toContain("parked text");
			expect(text).toContain("inspect parked output");
			expect(text).not.toContain("artifact://");
			expect(save).not.toHaveBeenCalled();
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("refuses guarded dispatch under a provisional workflow owner before MCP rollback", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
		try {
			await enableColdRetirement(session);
			const bash = session.getToolForExecution("bash");
			if (!bash) throw new Error("Expected guarded Bash");
			const failure = new Error("MCP refused");
			await interceptMcpRetirement(session, async () => {
				expect(session.sessionManager).not.toBe(session.toolSessionManager);
				await expect(bash.execute("provisional-policy", { command: "printf blocked" })).rejects.toThrow(
					"Tool session owner changed",
				);
				throw failure;
			});
			await expect(session.fork()).rejects.toBe(failure);
			expect(textOf(await bash.execute("restored-policy", { command: "printf restored" }))).toContain("restored");
		} finally {
			await session.dispose();
		}
	});

	it.each([
		["commit", 0],
		["rollback", 0],
		["commit", 1],
		["rollback", 1],
	] as const)(
		"binds inline Bash notices across queued fork %s and job list/poll (exit %i)",
		async (mode, exit) => {
			const { session, sessionManager } = await createFixture("explicit", {
				asyncJobs: true,
				toolNames: ["bash", "job"],
			});
			try {
				await enableColdRetirement(session);
				session.settings.set("tools.bashOutputTailBytes", 128);
				const jobs = session.getAsyncJobManager();
				const bash = session.getToolByName("bash");
				if (!jobs || !bash) throw new Error("Expected async Bash");
				const failure = new Error("reject candidate");
				let ref = "";
				let jobId = "";
				await interceptMcpRetirement(session, async () => {
					const queued = Promise.withResolvers<void>();
					const stop = jobs.onChange(() => {
						if (session.yieldQueue.has("async-result")) queued.resolve();
					});
					try {
						const start = await bash.execute("inline-notice", {
							command: `printf '%02048d\\nprinted %s%s\\n' 5 'artifact:' '//99999'; exit ${exit}`,
							async: true,
						});
						jobId = (start.details as { async: { jobId: string } }).async.jobId;
						await withTimeout(queued.promise, 5_000, "Missing inline job output");
						const job = jobs.getJob(jobId);
						const result = (exit ? job?.errorText : job?.resultText) ?? "";
						expect(result.length).toBeLessThan(12_000);
						const id = result.match(/Read artifact:\/\/(\d+) for full output/)?.[1];
						if (!id) throw new Error(`Missing generated output reference: ${result}`);
						expect(await sessionManager.getArtifactManager()?.readRange(id)).toContain(
							"printed artifact://99999",
						);
						ref = `Read artifact://${id} for full output`;
					} finally {
						stop();
					}
					if (mode === "rollback") throw failure;
				});
				if (mode === "commit") expect(await session.fork()).toBe(true);
				else await expect(session.fork()).rejects.toBe(failure);
				const batch = session.yieldQueue.drainStepBoundary();
				expect(batch).toHaveLength(1);
				const text = JSON.stringify(batch);
				expect(text).toContain("printed artifact://99999");
				expect(text.includes(ref)).toBe(mode === "rollback");
				const jobTool = session.getToolByName("job");
				if (!jobTool) throw new Error("Missing job tool");
				for (const query of [{ list: true }, { poll: [jobId] }]) {
					const snapshot = await jobTool.execute("inspect-job", query);
					for (const output of [textOf(snapshot), JSON.stringify(snapshot.details)]) {
						expect(output).toContain("printed artifact://99999");
						expect(output.includes(ref)).toBe(mode === "rollback");
						if (mode === "commit") expect(output).toContain("[Output saved in the previous session.]");
					}
				}
			} finally {
				await session.dispose();
			}
		},
		15_000,
	);

	it.each([
		"parent",
		"child",
	] as const)("preserves only the other producer's Bash links after replacing the %s store", async change => {
		const parentFixture = await createFixture("explicit", {
			asyncJobs: true,
			toolNames: ["bash", "job"],
		});
		const parent = parentFixture.session;
		const parentSessionManager = parentFixture.sessionManager;
		const jobs = parent.getAsyncJobManager();
		if (!jobs) throw new Error("Expected the parent SDK job manager");
		const childFixture = await createFixture("explicit", {
			asyncJobs: true,
			toolNames: ["bash", "job"],
			parentTaskPrefix: "0-Child",
			inheritedAsyncJobManager: jobs,
		});
		const child = childFixture.session;
		const childSessionManager = childFixture.sessionManager;
		try {
			expect(child.getAsyncJobManager()).toBe(jobs);
			parent.settings.set("tools.bashOutputTailBytes", 128);
			child.settings.set("tools.bashOutputTailBytes", 128);

			const startAsyncBash = async (session: AgentSession, toolCallId: string, marker: string) => {
				const bash = session.getToolByName("bash");
				if (!bash) throw new Error("Expected async Bash");
				const start = await bash.execute(toolCallId, {
					command: `printf '%02048d\\nprinted %s %s%s\\n' 5 '${marker}' 'artifact:' '//99999'`,
					async: true,
				});
				const jobId = (start.details as { async?: { jobId?: string } }).async?.jobId;
				if (!jobId) throw new Error("Expected async Bash job ID");
				const job = jobs.getJob(jobId);
				if (!job) throw new Error("Expected registered async Bash job");
				await withTimeout(job.promise, 5_000, `Missing ${toolCallId} completion`);
				return job;
			};

			const parentDelivery = captureAsyncDelivery(parent, jobs);
			const parentJob = await startAsyncBash(parent, "parent-bash", "parent original");
			expect(await withTimeout(parentDelivery, 3000, "Missing parent completion")).toContain("parent original");
			const childDelivery = captureAsyncDelivery(parent, jobs);
			const childJob = await startAsyncBash(child, "child-bash", "child original");
			const parentRefMatch = parentJob.resultText?.match(/Read artifact:\/\/(\d+) for full output/);
			const childRefMatch = childJob.resultText?.match(/Read artifact:\/\/(\d+) for full output/);
			if (!parentRefMatch || !childRefMatch) throw new Error("Expected generated Bash artifact references");
			const parentArtifactId = parentRefMatch[1]!;
			const childArtifactId = childRefMatch[1]!;
			expect(parentArtifactId).toBe(childArtifactId);
			const parentRef = `Read artifact://${parentArtifactId} for full output`;
			const childRef = `Read artifact://${childArtifactId} for full output`;
			const delivered = await withTimeout(childDelivery, 3000, "Missing child completion in parent");
			expect(delivered).toContain("child original artifact://99999");
			expect(delivered).not.toContain(childRef);
			expect(delivered).toContain("[Output saved in the previous session.]");

			const parentStore = parentSessionManager.getArtifactManager();
			const childStore = childSessionManager.getArtifactManager();
			if (!parentStore || !childStore) throw new Error("Expected artifact stores for both sessions");
			expect(parentStore.dir).not.toBe(childStore.dir);
			expect(await parentStore.readRange(parentArtifactId)).toContain("parent original artifact://99999");
			expect(await childStore.readRange(childArtifactId)).toContain("child original artifact://99999");

			const childJobTool = child.getToolByName("job");
			const parentJobTool = parent.getToolByName("job");
			if (!childJobTool || !parentJobTool) throw new Error("Expected job tools for both sessions");
			for (const query of [{ list: true }, { poll: [childJob.id] }]) {
				const snapshot = await childJobTool.execute("child-before-replacement", query);
				for (const output of [textOf(snapshot), JSON.stringify(snapshot.details)]) {
					expect(output).toContain(childRef);
					expect(output).toContain("child original artifact://99999");
				}
			}

			if (change === "parent") {
				parentSessionManager.adoptArtifactManager(
					new ArtifactManager(path.join(parentFixture.tempDir, "replacement")),
				);
				for (const query of [{ list: true }, { poll: [childJob.id] }]) {
					const snapshot = await childJobTool.execute("child-after-parent-change", query);
					expect(textOf(snapshot)).toContain(childRef);
					expect(JSON.stringify(snapshot.details)).toContain(childRef);
					if ("list" in query) await startAsyncBash(parent, "new-parent-job", "parent replacement");
				}
				expect(await childStore.readRange(childArtifactId)).toContain("child original artifact://99999");
				return;
			}
			const replacement = new ArtifactManager(path.join(childFixture.tempDir, "replacement"));
			childSessionManager.adoptArtifactManager(replacement);
			expect(childSessionManager.getArtifactManager()).toBe(replacement);
			expect(parentSessionManager.getArtifactManager()).toBe(parentStore);
			expect(await childSessionManager.saveArtifact("replacement store output", "note")).toBe(childArtifactId);

			for (const query of [{ list: true }, { poll: [childJob.id] }]) {
				const snapshot = await childJobTool.execute("child-after-replacement", query);
				for (const output of [textOf(snapshot), JSON.stringify(snapshot.details)]) {
					expect(output).toContain("child original artifact://99999");
					expect(output).not.toContain(childRef);
					expect(output).not.toContain(`artifact://${childArtifactId}`);
					expect(output).toContain("[Output saved in the previous session.]");
				}
			}

			for (const query of [{ list: true }, { poll: [parentJob.id] }]) {
				const snapshot = await parentJobTool.execute("parent-after-replacement", query);
				for (const output of [textOf(snapshot), JSON.stringify(snapshot.details)]) {
					expect(output).toContain("parent original artifact://99999");
					expect(output).toContain(parentRef);
					expect(output).not.toContain("[Output saved in the previous session.]");
				}
			}
			expect(await parentStore.readRange(parentArtifactId)).toContain("parent original artifact://99999");
		} finally {
			await child.dispose();
			await parent.dispose();
		}
	}, 20_000);

	it("withholds prior job storage while bounded adoption is restoring blobs", async () => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const delivered = captureAsyncDelivery(session, jobs);
			jobs.register("bash", "unowned", () => release.promise);
			const target = SessionManager.create(sessionManager.getCwd(), sessionManager.getDestinationForFork());
			target.appendMessage({ role: "user", content: "before", timestamp: 1 });
			const kept = target.appendMessage({ role: "user", content: "after", timestamp: 2 });
			target.appendCompaction("summary", undefined, kept, 1);
			await target.ensureOnDisk();
			await target.flush();
			const file = target.getSessionFile();
			await target.close();
			if (!file) throw new Error("Missing target transcript");
			const save = vi.spyOn(sessionManager, "captureArtifactPublication");
			const priorId = sessionManager.getSessionId();
			let text: string | undefined;
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = async path => {
				if (path !== file || sessionManager.getSessionId() !== priorId) return;
				release.resolve("old job output\n".repeat(1_200));
				text = await withTimeout(delivered, 3_000, "Missing predecessor completion");
			};
			await sessionManager.setSessionFile(file);
			expect(text).toContain("old job output");
			expect(text).not.toContain("artifact://");
			expect(save).not.toHaveBeenCalled();
			expect(sessionManager.getSessionFile()).toBe(file);
		} finally {
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = undefined;
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = undefined;
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("drops a queued predecessor reference when building a real batch after a cold fork", async () => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			const output = "prior queued output\n".repeat(900);
			jobs.register("bash", "queued", () => release.promise);
			await interceptMcpRetirement(session, async () => {
				expect(session.toolSessionManager).toBe(sessionManager);
				expect(session.sessionManager).not.toBe(sessionManager);
				const publish = vi.fn(async (_content: string, _toolType: string) => "queued-artifact");
				vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => publish);
				const queued = Promise.withResolvers<void>();
				const stop = jobs.onChange(() => {
					if (session.yieldQueue.has("async-result")) queued.resolve();
				});
				try {
					release.resolve(output);
					await withTimeout(queued.promise, 3_000, "Missing queued completion");
				} finally {
					stop();
				}
				expect(publish).toHaveBeenCalledWith(output, "async");
			});
			expect(await session.fork()).toBe(true);
			const batch = session.yieldQueue.drainStepBoundary();
			expect(batch).toHaveLength(1);
			expect(JSON.stringify(batch)).toContain("prior queued output");
			expect(JSON.stringify(batch)).not.toContain("artifact://");
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("rejects a stale permission reply before caching or dispatching in the cold fork", async () => {
		const { session, sessionManager } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
		const entered = Promise.withResolvers<void>();
		const closing = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		let fork: Promise<boolean> | undefined;
		try {
			await enableColdRetirement(session);
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			session.setSdkPermissionMode("prompt");
			let prompts = 0;
			session.setSdkPermissionProvider(async () => {
				prompts++;
				entered.resolve();
				await proceed.promise;
				return { outcome: "selected", optionId: prompts === 1 ? "allow_always" : "reject_once" };
			});
			const tool = session.getToolForExecution("bash");
			if (!tool) throw new Error("Expected guarded Bash");
			const register = vi.spyOn(jobs, "register");
			const close = sessionManager.close.bind(sessionManager);
			vi.spyOn(sessionManager, "close").mockImplementationOnce(async () => {
				closing.resolve();
				await close();
			});
			const run = (id: string) => tool.execute(id, { command: "printf owner", async: true });
			const pending = run("prior");
			await withTimeout(entered.promise, 3_000, "Missing permission request");
			fork = session.fork();
			await withTimeout(closing.promise, 3_000, "Missing predecessor close");
			expect(session.toolSessionManager).not.toBe(sessionManager);
			proceed.resolve();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(await fork).toBe(true);
			await expect(run("fresh")).rejects.toThrow("rejected by user");
			expect(prompts).toBe(2);
			expect(register).not.toHaveBeenCalled();
		} finally {
			proceed.resolve();
			try {
				await fork;
			} finally {
				await session.dispose();
			}
		}
	});

	it("rejects dispatch after a delayed tool hook crosses a cold fork", async () => {
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { session } = await createFixture("explicit", {
			extensions: [
				api => {
					api.on("tool_call", async () => {
						entered.resolve();
						await proceed.promise;
					});
				},
			],
		});
		try {
			await enableColdRetirement(session);
			const tool = session.getToolByName("eval");
			if (!tool) throw new Error("Expected eval tool");
			const pending = tool.execute("hook", { cells: [{ language: "js", code: "1" }] });
			await withTimeout(entered.promise, 3_000, "Missing tool hook");
			expect(await session.fork()).toBe(true);
			const allocate = vi.spyOn(session.sessionManager, "allocateArtifactPath");
			proceed.resolve();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(allocate).not.toHaveBeenCalled();
		} finally {
			proceed.resolve();
			await session.dispose();
		}
	});

	it("rejects dispatch after a delayed implementation load changes owner", async () => {
		let token = Symbol();
		const session: ToolSession = {
			cwd: os.tmpdir(),
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactOwnerToken: () => token,
		};
		const execute = vi.fn(async () => ({ content: [], details: {} }));
		const descriptor = BUILTIN_TOOL_DESCRIPTORS.read;
		const tool = new LazyAgentTool(
			descriptor,
			undefined,
			async () => {
				token = Symbol();
				return { name: "read", label: "Read", description: "Read", parameters: z.object({}), execute };
			},
			session,
		);
		await expect(tool.execute("old", {})).rejects.toThrow("Tool session owner changed");
		expect(execute).not.toHaveBeenCalled();
		await tool.execute("fresh", {});
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("rejects a delayed Bash request before registration on a cold fork", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const jobs = session.getAsyncJobManager();
			const bash = session.getToolByName("bash");
			if (!jobs || !bash) throw new Error("Expected async Bash");
			await enableColdRetirement(session);
			const register = vi.spyOn(jobs, "register");
			vi.spyOn(bashUrls, "expandInternalUrls").mockImplementationOnce(async command => {
				started.resolve();
				await release.promise;
				return command;
			});
			const pending = bash.execute("delayed", { command: "printf test", async: true });
			await withTimeout(started.promise, 3_000, "Missing Bash preparation");
			expect(await session.fork()).toBe(true);
			release.resolve();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(register).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await session.dispose();
		}
	});

	for (const mode of ["async", "foreground"] as const) {
		for (const race of ["owner", "abort"] as const) {
			it(`keeps dispatch evidence: ${mode} Bash refuses registration after Spotlight wait loses ${race === "owner" ? "owner" : "cancellation"}`, async () => {
				const { session } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
				const controller = new AbortController();
				const deferred = deferSpotlightSecretSnapshot();
				try {
					await enableColdRetirement(session);
					session.settings.set("spotlight.enabled", true);
					session.settings.set("secrets.enabled", true);
					const bash = session.getToolByName("bash");
					const jobs = session.getAsyncJobManager();
					if (!bash || !jobs) throw new Error("Expected async Bash");
					const register = vi.spyOn(jobs, "register");
					const marker = path.join(session.sessionManager.getCwd(), `dispatch-${mode}-${race}.marker`);
					const context = {
						sessionManager: createReadonlySessionManager(session.sessionManager),
					} as unknown as AgentToolContext;
					const pending = bash.execute(
						`dispatch-evidence-${mode}-${race}`,
						{ command: `printf leaked > '${marker}'`, async: mode === "async" },
						controller.signal,
						undefined,
						context,
					);
					await withTimeout(deferred.entered, 3_000, "Missing Spotlight wait");
					if (race === "owner") expect(await session.fork()).toBe(true);
					else controller.abort();
					deferred.proceed();
					await expect(pending).rejects.toThrow(
						race === "owner" ? "Tool session owner changed" : "Operation aborted",
					);
					expect(register).not.toHaveBeenCalled();
					expect(fs.existsSync(marker)).toBe(false);
				} finally {
					deferred.proceed();
					await session.dispose();
				}
			});
		}
	}

	for (const race of ["owner", "abort"] as const) {
		it(`keeps dispatch evidence: ACP Bash releases capacity and skips terminal creation after Spotlight wait loses ${race === "owner" ? "owner" : "cancellation"}`, async () => {
			const { session } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
			const controller = new AbortController();
			const deferred = deferSpotlightSecretSnapshot();
			try {
				await enableColdRetirement(session);
				session.settings.set("spotlight.enabled", true);
				session.settings.set("secrets.enabled", true);
				const createTerminal = vi.fn(async () => {
					throw new Error("createTerminal must not be called");
				});
				session.setClientBridge({
					capabilities: { terminal: true },
					createTerminal,
				} as unknown as ClientBridge);
				const bash = session.getToolByName("bash");
				const jobs = session.getAsyncJobManager();
				if (!bash || !jobs) throw new Error("Expected ACP Bash");
				const reserve = vi.spyOn(jobs, "reserveCapacity");
				const release = vi.spyOn(jobs, "releaseCapacity");
				const marker = path.join(session.sessionManager.getCwd(), `dispatch-acp-${race}.marker`);
				const context = {
					sessionManager: createReadonlySessionManager(session.sessionManager),
				} as unknown as AgentToolContext;
				const pending = bash.execute(
					`dispatch-evidence-acp-${race}`,
					{ command: `printf leaked > '${marker}'` },
					controller.signal,
					undefined,
					context,
				);
				await withTimeout(deferred.entered, 3_000, "Missing Spotlight wait");
				expect(reserve).toHaveBeenCalledTimes(1);
				const admission = reserve.mock.results[0]?.value;
				if (race === "owner") expect(await session.fork()).toBe(true);
				else controller.abort();
				deferred.proceed();
				await expect(pending).rejects.toThrow(
					race === "owner" ? "Tool session owner changed" : "Operation aborted",
				);
				expect(createTerminal).not.toHaveBeenCalled();
				expect(admission).toBeDefined();
				expect(release).toHaveBeenCalledWith(admission);
				expect(fs.existsSync(marker)).toBe(false);
			} finally {
				deferred.proceed();
				await session.dispose();
			}
		});
	}

	for (const race of ["owner", "abort"] as const) {
		it(`keeps dispatch evidence: direct Bash refuses execution after Spotlight wait loses ${race === "owner" ? "owner" : "cancellation"}`, async () => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-direct-dispatch-${Snowflake.next()}-`));
			tempDirs.push(cwd);
			const controller = new AbortController();
			const deferred = deferSpotlightSecretSnapshot();
			const sessionId = `direct-dispatch-${Snowflake.next()}`;
			let owner = Symbol("direct dispatch owner");
			try {
				const settings = Settings.isolated({ "spotlight.enabled": true, "secrets.enabled": true });
				const session = {
					cwd,
					hasUI: false,
					settings,
					getSessionFile: () => null,
					getSessionId: () => sessionId,
					getSessionIdentityGeneration: () => 1,
					getArtifactOwnerToken: () => owner,
					getSessionSpawns: () => "*",
					getAsyncJobManager: () => undefined,
					getClientBridge: () => undefined,
				} as unknown as ToolSession;
				const context = {
					sessionManager: createReadonlySessionManager(SessionManager.inMemory(cwd)),
				} as unknown as AgentToolContext;
				const marker = path.join(cwd, `dispatch-direct-${race}.marker`);
				const pending = new BashTool(session).execute(
					`dispatch-evidence-direct-${race}`,
					{ command: `printf leaked > '${marker}'` },
					controller.signal,
					undefined,
					context,
				);
				await withTimeout(deferred.entered, 3_000, "Missing Spotlight wait");
				if (race === "owner") owner = Symbol("successor direct owner");
				else controller.abort();
				deferred.proceed();
				await expect(pending).rejects.toThrow(
					race === "owner" ? "Tool session owner changed" : "Operation aborted",
				);
				expect(fs.existsSync(marker)).toBe(false);
			} finally {
				deferred.proceed();
			}
		});
	}

	it("keeps dispatch evidence: non-interactive PTY Bash refuses execution after Spotlight wait loses its owner", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true, toolNames: ["bash"] });
		const deferred = deferSpotlightSecretSnapshot();
		try {
			await enableColdRetirement(session);
			session.settings.set("spotlight.enabled", true);
			session.settings.set("secrets.enabled", true);
			const bash = session.getToolByName("bash");
			if (!bash) throw new Error("Expected PTY Bash");
			const marker = path.join(session.sessionManager.getCwd(), "dispatch-pty-fallback.marker");
			const context = {
				sessionManager: createReadonlySessionManager(session.sessionManager),
			} as unknown as AgentToolContext;
			const pending = bash.execute(
				"dispatch-evidence-pty-fallback",
				{ command: `printf leaked > '${marker}'`, pty: true },
				undefined,
				undefined,
				context,
			);
			await withTimeout(deferred.entered, 3_000, "Missing Spotlight wait");
			expect(await session.fork()).toBe(true);
			deferred.proceed();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			deferred.proceed();
			await session.dispose();
		}
	});

	it("keeps dispatch evidence: interactive PTY releases capacity and never starts after its owner changes", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-pty-dispatch-${Snowflake.next()}-`));
		tempDirs.push(cwd);
		const sessionId = `pty-dispatch-${Snowflake.next()}`;
		let owner = Symbol("pty dispatch owner");
		const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		const previousGjcNoPty = Bun.env.GJC_NO_PTY;
		const previousPiNoPty = Bun.env.PI_NO_PTY;
		delete Bun.env.GJC_NO_PTY;
		delete Bun.env.PI_NO_PTY;
		try {
			const session = {
				cwd,
				hasUI: false,
				settings: Settings.isolated({
					"async.enabled": false,
					"bash.autoBackground.enabled": false,
				}),
				getSessionFile: () => null,
				getSessionId: () => sessionId,
				getSessionIdentityGeneration: () => 1,
				getArtifactOwnerToken: () => owner,
				getSessionSpawns: () => "*",
				getAsyncJobManager: () => jobs,
				getClientBridge: () => {
					owner = Symbol("successor pty owner");
					return undefined;
				},
			} as unknown as ToolSession;
			const reserve = vi.spyOn(jobs, "reserveCapacity");
			const release = vi.spyOn(jobs, "releaseCapacity");
			const context = {
				hasUI: true,
				ui: {},
				sessionManager: createReadonlySessionManager(SessionManager.inMemory(cwd)),
			} as unknown as AgentToolContext;
			const marker = path.join(cwd, "dispatch-pty.marker");
			await expect(
				new BashTool(session).execute(
					"dispatch-evidence-pty",
					{ command: `printf leaked > '${marker}'`, pty: true },
					undefined,
					undefined,
					context,
				),
			).rejects.toThrow("Tool session owner changed");
			expect(reserve).toHaveBeenCalledTimes(1);
			const admission = reserve.mock.results[0]?.value;
			expect(admission).toBeDefined();
			expect(release).toHaveBeenCalledWith(admission);
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			if (previousGjcNoPty === undefined) delete Bun.env.GJC_NO_PTY;
			else Bun.env.GJC_NO_PTY = previousGjcNoPty;
			if (previousPiNoPty === undefined) delete Bun.env.PI_NO_PTY;
			else Bun.env.PI_NO_PTY = previousPiNoPty;
			await jobs.dispose();
		}
	});

	it("keeps prior async output out of a same-ID transcript after a cold fork", async () => {
		const { session } = await createFixture("explicit", { asyncJobs: true });
		const release = Promise.withResolvers<string>();
		try {
			const jobs = session.getAsyncJobManager();
			if (!jobs) throw new Error("Expected async jobs");
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			const owner = session.sessionManager;
			const file = owner.getSessionFile();
			if (!file) throw new Error("Expected persisted fork");
			const model = session.model;
			if (!model) throw new Error("Expected the fixture model");
			session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "test-key");
			const copy = path.join(owner.getSessionDir(), "copy.jsonl");
			await Bun.write(copy, Bun.file(file));
			const id = owner.getSessionId();
			jobs.register("bash", "prior", () => release.promise);
			expect(await session.switchSession(copy)).toBe(true);
			expect(owner.getSessionId()).toBe(id);
			expect(owner.getSessionFile()).toBe(copy);
			const publish = vi.fn(async (_content: string, _toolType: string) => "fresh-artifact");
			vi.spyOn(owner, "captureArtifactPublication").mockImplementation(() => publish);
			const fresh = "current transcript\n".repeat(1_000);
			const deliveries: string[] = [];
			const delivered = Promise.withResolvers<void>();
			vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
				if (kind !== "async-result") return;
				const { generation, result } = entry as { generation: string; result: string };
				queueMicrotask(() => jobs.releaseDeliveryClaim(generation));
				deliveries.push(result);
				if (deliveries.length === 2) delivered.resolve();
			});
			release.resolve("prior transcript\n".repeat(1_000));
			jobs.register("bash", "fresh", async () => fresh);
			await withTimeout(delivered.promise, 3_000, "Missing async results");
			expect(publish).toHaveBeenCalledTimes(1);
			expect(publish).toHaveBeenCalledWith(fresh, "async");
			expect(deliveries.find(text => text.startsWith("prior transcript"))).not.toContain("artifact://");
		} finally {
			release.resolve("closing");
			await session.dispose();
		}
	});

	it("rejects a delayed URL response after a cold fork returns to the same file and generation", async () => {
		const { session, sessionManager: original } = await createFixture("explicit", { toolNames: ["read"] });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const read = session.getToolByName("read");
			if (!read) throw new Error("Expected read tool");
			const other = SessionManager.create(
				original.getCwd(),
				SessionManager.explicitDestination(original.getSessionDir()),
			);
			other.appendMessage({ role: "user", content: "before fork", timestamp: 1 });
			await other.ensureOnDisk();
			await other.flush();
			const file = other.getSessionFile();
			await other.close();
			if (!file) throw new Error("Expected a second transcript");
			expect(await session.switchSession(file)).toBe(true);
			await enableColdRetirement(session);
			const generation = original.getSessionIdentityGeneration();
			// Keep the ownership regression hermetic: real DNS is irrelevant here and
			// must not decide whether the delayed URL request starts.
			vi.spyOn(urlGuard, "validatePublicHttpUrl").mockImplementation(async rawUrl => {
				const url = new URL(rawUrl);
				expect(url.hostname).toBe("example.com");
				return { ok: true, url, addresses: ["93.184.216.34"] };
			});
			vi.spyOn(scrapers, "loadPage").mockImplementationOnce(async url => {
				started.resolve();
				await release.promise;
				return {
					ok: true,
					status: 200,
					contentType: "text/plain",
					finalUrl: url,
					content: "prior output\n".repeat(6000),
				};
			});
			const pending = read.execute("url", { path: "https://example.com/owner-return", limit: 1 });
			await withTimeout(started.promise, 3_000, "Missing URL request");
			expect(await session.fork()).toBe(true);
			expect(await session.switchSession(file)).toBe(true);
			const owner = session.sessionManager;
			expect(owner).not.toBe(original);
			expect(owner.getSessionIdentityGeneration()).toBe(generation);
			expect(owner.getSessionId()).toBe(original.getSessionId());
			const allocate = vi.spyOn(owner, "allocateArtifactPath");
			release.resolve();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(allocate).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await session.dispose();
		}
	});

	it.skipIf(process.platform !== "linux")("publishes bash output to a managed cold fork", async () => {
		const { session, sessionManager: original } = await createFixture("managed", { toolNames: ["bash"] });
		try {
			const bash = session.getToolByName("bash");
			if (!bash) throw new Error("Expected bash tool");
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			expect(session.sessionManager).not.toBe(original);
			const result = await bash.execute("fork-bash", { command: `printf '%060000d\\n' 1`, timeout: 10 });
			const manager = session.sessionManager.getArtifactManager();
			if (!manager) throw new Error("Expected a successor artifact manager");
			expect(await manager.readRange(artifactIdOf(result))).toBe(`${"0".repeat(59_999)}1\n`);
		} finally {
			await session.dispose();
		}
	});

	for (const delay of ["tool", "result hook"]) {
		it(`does not let a result hook cross a cold fork while the ${delay} waits`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const owners: string[] = [];
			const { session, sessionManager } = await createFixture("explicit", {
				toolNames: ["delayed_owner"],
				extensions: [
					api => {
						api.registerTool({
							name: "delayed_owner",
							label: "Delayed owner",
							description: "Delay output",
							parameters: z.object({}),
							execute: async () => {
								if (delay === "tool") {
									entered.resolve();
									await release.promise;
								}
								return { content: [{ type: "text", text: "original result" }] };
							},
						});
						api.on("tool_result", async (_event, ctx) => {
							owners.push(ctx.sessionManager.getSessionId());
							entered.resolve();
							await release.promise;
						});
					},
				],
			});
			try {
				await enableColdRetirement(session);
				const tool = session.getToolByName("delayed_owner");
				if (!tool) throw new Error("Missing extension tool");
				const pending = tool.execute("prior", {});
				await withTimeout(entered.promise, 3_000, "Missing extension invocation");
				expect(await session.fork()).toBe(true);
				release.resolve();
				await expect(pending).rejects.toThrow("Tool session owner changed");
				expect(owners).toEqual(delay === "tool" ? [] : [sessionManager.getSessionId()]);
			} finally {
				release.resolve();
				await session.dispose();
			}
		});
	}

	it("binds each extension invocation to its own committed artifact owner", async () => {
		const owners: ReadonlySessionManager[] = [];
		const { session, sessionManager: original } = await createFixture("explicit", {
			toolNames: ["inspect_owner"],
			extensions: [
				api => {
					api.registerTool({
						name: "inspect_owner",
						label: "Inspect owner",
						description: "Capture the invoking session's artifact owner.",
						parameters: z.object({}),
						execute: async (_id, _args, _signal, _update, ctx) => {
							owners.push(ctx.sessionManager);
							return { content: [{ type: "text", text: ctx.sessionManager.getSessionId() }] };
						},
					});
				},
			],
		});
		try {
			const tool = session.getToolByName("inspect_owner");
			if (!tool) throw new Error("Expected registered extension tool");
			await tool.execute("original", {});
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			const successor = session.sessionManager;
			const id = await successor.saveArtifact("extension output", "note");
			if (!id) throw new Error("Expected successor artifact");
			await tool.execute("successor", {});
			expect(owners.map(owner => owner.getSessionId())).toEqual([original.getSessionId(), successor.getSessionId()]);
			await expect(owners[0].getArtifactPath(id)).rejects.toThrow("Session manager is closing");
			expect(await owners[1].getArtifactPath(id)).toBe(await successor.getArtifactPath(id));
		} finally {
			await session.dispose();
		}
	});

	it("reads a new artifact through a retained read tool after cold fork", async () => {
		const { session, sessionManager: original } = await createFixture("explicit", { toolNames: ["read"] });
		try {
			const tool = session.getToolByName("read");
			if (!tool) throw new Error("Expected read tool");
			const read = async (id: string) => tool.execute(`read-${id}`, { path: `artifact://${id}` });
			const before = await original.saveArtifact("before fork", "note");
			if (!before) throw new Error("Expected original artifact");
			expect(textOf(await read(before))).toContain("before fork");
			await enableColdRetirement(session);
			expect(await session.fork()).toBe(true);
			const successor = session.sessionManager;
			expect(successor).not.toBe(original);
			const after = await successor.saveArtifact("after fork", "note");
			if (!after) throw new Error("Expected successor artifact");
			const result = await read(after);
			expect(textOf(result)).toContain("after fork");
			expect(result.details).toMatchObject({ resolvedPath: await successor.getArtifactPath(after) });
		} finally {
			await session.dispose();
		}
	});

	it("binds the SDK-only reconciliation store to the committed cold fork", async () => {
		const installed = vi.spyOn(sdkRuntime, "createSdkSessionRuntimeExtension");
		await withFixtureBrokerEnvironment(async () => {
			const { session, sessionManager } = await createFixture("explicit", { notificationHostModeSupported: false });
			try {
				const store = installed.mock.calls.at(-1)?.[1].terminalAbortSeams?.getReconciliationStore;
				if (!store) throw new Error("Missing SDK-only reconciliation binding");
				await enableColdRetirement(session);
				const predecessor = store();
				expect(predecessor?.sessionId).toBe(sessionManager.getSessionId());
				expect(await session.fork()).toBe(true);
				expect(session.sessionManager).not.toBe(sessionManager);
				const successor = store();
				const file = session.sessionManager.getSessionFile();
				if (!file) throw new Error("Missing cold fork transcript");
				expect(successor).not.toBe(predecessor);
				expect(successor?.sessionId).toBe(session.sessionId);
				expect(successor?.path).toBe(reconciliationStorePath(file, session.sessionId));
				expect(store()).toBe(successor);
			} finally {
				await session.dispose();
			}
		});
	}, 30_000);

	it("keeps the host-store cold fork custody guard against a same-name local file", async () => {
		const hostStorage = createSessionStorage();
		const { session, sessionManager: original } = await createFixture("explicit", { hostStorage });
		try {
			await enableColdRetirement(session);
			expect(original.getHostSessionStorage()).toBe(hostStorage);
			const sessionFile = original.getSessionFile();
			if (!sessionFile) throw new Error("Expected a host-store transcript path");
			const hostTranscript = hostStorage.readTextSync(sessionFile);
			if (!hostTranscript.includes("retained fork tail")) throw new Error("Expected the host transcript tail");
			const localDecoy = hostTranscript.replace("retained fork tail", "local decoy tail");
			const sessionDir = path.dirname(sessionFile);
			await fs.promises.mkdir(sessionDir, { recursive: true });
			await Bun.write(sessionFile, localDecoy);
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");

			await expect(session.fork()).rejects.toThrow(
				"A host-supplied session store supports create and resume, not fork.",
			);

			expect(forkFrom).not.toHaveBeenCalled();
			expect(session.sessionManager).toBe(original);
			expect(await Bun.file(sessionFile).text()).toBe(localDecoy);
			expect((await fs.promises.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"))).toEqual([
				path.basename(sessionFile),
			]);
			expect(hostStorage.readTextSync(sessionFile)).toContain("retained fork tail");
		} finally {
			await session.dispose();
		}
	});

	it("host-store cold fork refusal preserves the in-progress turn effect receipt and local transcript", async () => {
		const hostStorage = createSessionStorage();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const signals: Array<AbortSignal | undefined> = [];
		const switchHooks: string[] = [];
		const { session, sessionManager: original } = await createFixture("explicit", {
			hostStorage,
			extensions: [
				api => {
					api.on("session_before_switch", event => {
						switchHooks.push(event.type);
						return undefined;
					});
				},
			],
		});
		let turn: Promise<void> | undefined;
		try {
			if (!session.model) throw new Error("Expected the fixture model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-only-key");
			await enableColdRetirement(session);
			const sessionFile = original.getSessionFile();
			if (!sessionFile) throw new Error("Expected a host-store transcript path");
			const hostTranscript = hostStorage.readTextSync(sessionFile);
			const localDecoy = hostTranscript.replace("retained fork tail", "local decoy tail");
			const sessionDir = path.dirname(sessionFile);
			await fs.promises.mkdir(sessionDir, { recursive: true });
			await Bun.write(sessionFile, localDecoy);
			const mock = createMockModel({
				handler: async (_context, options) => {
					signals.push(options?.signal);
					entered.resolve();
					await release.promise;
					return { content: ["turn preserved through rejection"] };
				},
			});
			session.agent.streamFn = mock.stream;
			const abort = vi.spyOn(session, "abort");
			turn = session.prompt("preserve the active turn");
			await withTimeout(entered.promise, 5_000, "Missing the in-progress mock stream");
			expect(session.agent.state.isStreaming).toBe(true);

			await expect(session.fork()).rejects.toThrow(
				"A host-supplied session store supports create and resume, not fork.",
			);

			expect(session.sessionManager).toBe(original);
			expect(abort).not.toHaveBeenCalled();
			expect(switchHooks).toEqual([]);
			expect(session.agent.state.isStreaming).toBe(true);
			expect(signals).toHaveLength(1);
			expect(signals[0]?.aborted).toBe(false);
			expect(await Bun.file(sessionFile).text()).toBe(localDecoy);
			expect(hostStorage.readTextSync(sessionFile)).toContain("retained fork tail");

			release.resolve();
			await turn;
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.at(-1)?.role).toBe("assistant");
			expect(JSON.stringify(session.messages.at(-1))).toContain("turn preserved through rejection");
		} finally {
			release.resolve();
			if (turn) await turn.catch(() => undefined);
			await session.dispose();
		}
	}, 30_000);

	it("host-store refusal during settlement keeps the predecessor prompt untouched before cold retirement activates", async () => {
		const hostStorage = createSessionStorage();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const signals: Array<AbortSignal | undefined> = [];
		const previousThreshold = SessionManagerTestHooks.autoModeMinTranscriptBytesOverride;
		const { session, sessionManager: original } = await createFixture("explicit", { hostStorage });
		let turn: Promise<void> | undefined;
		try {
			if (!session.model) throw new Error("Expected the fixture model");
			session.modelRegistry.authStorage.setRuntimeApiKey(session.model.provider, "test-only-key");
			session.settings.set("sessionMemory.mode", "auto");
			original.appendMessage({ role: "user", content: "retained pre-compaction prefix", timestamp: 1 });
			const keptId = original.appendMessage({ role: "user", content: "kept after compaction", timestamp: 2 });
			original.appendCompaction("prefix summary", undefined, keptId, 1);
			await original.ensureOnDisk();
			await original.flush();
			session.agent.replaceMessages(original.buildSessionContext().messages);
			expect(original.getSessionMemoryStats().coldRetirementActive).toBe(false);
			const sessionFile = original.getSessionFile();
			if (!sessionFile) throw new Error("Expected a host-store transcript path");
			const mock = createMockModel({
				handler: async (_context, options) => {
					signals.push(options?.signal);
					entered.resolve();
					await new Promise<void>(resolve => {
						const settle = () => resolve();
						release.promise.then(settle);
						options?.signal?.addEventListener(
							"abort",
							() => {
								original.appendCompaction("settlement compaction", undefined, keptId, 1);
								release.resolve();
								settle();
							},
							{ once: true },
						);
					});
					return { content: ["turn preserved through rejection"] };
				},
			});
			session.agent.streamFn = mock.stream;
			const abort = vi.spyOn(session, "abort");
			turn = session.prompt("preserve the active turn near the cold threshold");
			await withTimeout(entered.promise, 5_000, "Missing the in-progress mock stream");
			expect(session.agent.state.isStreaming).toBe(true);
			SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = hostStorage.statSync(sessionFile).size;
			expect(original.getSessionMemoryStats().coldRetirementActive).toBe(false);

			await expect(session.fork()).rejects.toThrow(
				"A host-supplied session store supports create and resume, not fork.",
			);

			expect(session.sessionManager).toBe(original);
			expect(abort).not.toHaveBeenCalled();
			expect(session.agent.state.isStreaming).toBe(true);
			expect(signals).toHaveLength(1);
			expect(signals[0]?.aborted).toBe(false);
			expect(original.getSessionMemoryStats().coldRetirementActive).toBe(false);
			expect(hostStorage.readTextSync(sessionFile)).toContain("kept after compaction");

			release.resolve();
			await turn;
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.at(-1)?.role).toBe("assistant");
			expect(JSON.stringify(session.messages.at(-1))).toContain("turn preserved through rejection");
		} finally {
			SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = previousThreshold;
			release.resolve();
			if (turn) await turn.catch(() => undefined);
			await session.dispose();
		}
	}, 30_000);
});
