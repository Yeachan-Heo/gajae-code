import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { type ReadonlySessionManager, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { Snowflake, withTimeout } from "@gajae-code/utils";
import { z } from "zod/v4";
import { attachExactMcpControls, getExactMcpControls } from "../src/runtime-mcp/redaction";
import * as bashUrls from "../src/tools/bash-skill-urls";
import * as scrapers from "../src/web/scrapers/types";

type ArtifactAllocation = { id?: string; path?: string };
const tempDirs: string[] = [];

async function createFixture(
	destinationKind: "managed" | "explicit" = "managed",
	options: Pick<CreateAgentSessionOptions, "extensions" | "toolNames"> & { asyncJobs?: boolean } = {},
) {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-artifact-allocation-${Snowflake.next()}-`));
	tempDirs.push(tempDir);
	const cwd = path.join(tempDir, "cwd");
	fs.mkdirSync(cwd, { recursive: true });
	const sessionManager =
		destinationKind === "managed"
			? SessionManager.create(cwd, SessionManager.managedDestination(cwd, tempDir))
			: SessionManager.create(cwd, SessionManager.explicitDestination(path.join(tempDir, "sessions")));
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

	it("restores pending output rights without reviving control handles after a failed switch", async () => {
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
			const endpoint = original.getSessionId();
			const control = jobs.getSubagentControlScope();
			const id = jobs.register("bash", "prior", () => release.promise);
			const job = jobs.getJob(id);
			if (!job) throw new Error("Expected pending job");
			vi.spyOn(original, "stageAdoptedArtifactManagerForTransition").mockImplementationOnce(() => {
				expect(jobs.isCurrentEndpointJob(job)).toBe(false);
				throw new Error("reject switch after registration");
			});
			await expect(session.switchSession(file)).rejects.toThrow("reject switch after registration");
			expect(AsyncJobManager.forEndpoint(endpoint)).toBe(jobs);
			expect(jobs.getSubagentControlScope()).not.toBe(control);
			expect(jobs.isCurrentEndpointJob(job)).toBe(true);
			jobs.cancel(id);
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
			vi.spyOn(session.sessionManager, "saveArtifact").mockImplementationOnce(() => {
				started.resolve();
				return saved.promise;
			});
			const inFlight = jobs.register("bash", "saving", async () => "saving output\n".repeat(1_200));
			await withTimeout(started.promise, 3_000, "Missing predecessor save");
			expect(await session.fork()).toBe(true);
			saved.resolve("12345");
			const save = vi.spyOn(session.sessionManager, "saveArtifact");
			const output = "fresh output\n".repeat(1_200);
			const fresh = jobs.register("bash", "successor", async () => output);
			release.resolve("earlier output\n".repeat(1_200));
			await withTimeout(delivered.promise, 3_000, "Missing async completion");
			expect(results.get(inFlight)).toContain("saving output");
			expect(results.get(inFlight)).not.toContain("artifact://");
			expect(results.get(prior)).toContain("earlier output");
			expect(results.get(prior)).not.toContain("artifact://");
			expect(save).toHaveBeenCalledTimes(1);
			expect(save).toHaveBeenCalledWith(output, "async");
			const id = results.get(fresh)?.match(/artifact:\/\/(\d+)/)?.[1];
			if (!id) throw new Error("Expected async artifact");
			expect(await session.sessionManager.getArtifactManager()?.readRange(id)).toBe(output);
		} finally {
			saved.resolve("12345");
			release.resolve("closing");
			await session.dispose();
		}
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
			const save = vi.spyOn(owner, "saveArtifact");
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
			expect(save).toHaveBeenCalledTimes(1);
			expect(save).toHaveBeenCalledWith(fresh, "async");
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
});
