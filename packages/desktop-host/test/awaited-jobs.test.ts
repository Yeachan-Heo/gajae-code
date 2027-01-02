/** Real SDK sessions whose turn launches a background job with `await` and stops to wait for it. */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis, z } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { MAIN_AGENT_ID } from "@gajae-code/coding-agent/registry/agent-registry";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	getSessionMessageEntryId,
} from "@gajae-code/coding-agent/sdk";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { DesktopHost } from "../src/host";
import {
	type DesktopFrame,
	type DesktopProject,
	type DesktopReleaseResult,
	type DesktopRequest,
	type DesktopSession,
	parseRequest,
} from "../src/protocol";

let environment: NodeJS.ProcessEnv;
let previousAgentDir: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
	environment = { ...process.env };
	previousAgentDir = getAgentDir();
	process.env.GJC_DESKTOP_ISOLATED = "1";
	process.env.GJC_NO_TITLE = "1";
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
});

afterEach(async () => {
	try {
		while (cleanups.length) await cleanups.pop()?.();
	} finally {
		vi.restoreAllMocks();
		for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
		Object.assign(process.env, environment);
		setAgentDir(previousAgentDir);
	}
});

async function until(predicate: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 8_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(5);
	}
}

/**
 * A Host over the real `createAgentSession`. The model's call number `launchAt` calls a tool that
 * registers a job with `await` on the session's own manager; every other call answers in text. The
 * first call can be held open, so an input can be queued behind it.
 */
async function fixture(options: { launchAt: number; holdFirstCall?: boolean }) {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-awaited-")));
	const dataDir = path.join(directory, "app");
	const agentDir = path.join(dataDir, "agent");
	const projectDir = path.join(directory, "project");
	await fs.mkdir(projectDir);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	process.env.GJC_CODING_AGENT_DIR = agentDir;
	setAgentDir(agentDir);
	await setModelPresetRegistryDisabled({ agentDir, disabled: true });

	const job = Promise.withResolvers<string>();
	const firstCall = Promise.withResolvers<void>();
	/** What each model call was sent, as one string. */
	const calls: string[] = [];
	const api = `desktop-awaited-${crypto.randomUUID()}`;
	const model = createMockModel({
		provider: "desktop-awaited-fixture",
		handler: async context => {
			calls.push(JSON.stringify(context.messages));
			if (calls.length === 1 && options.holdFirstCall) await firstCall.promise;
			if (calls.length === options.launchAt)
				return { content: [{ type: "toolCall", name: "launch", arguments: {} }] };
			return { content: [`answer ${calls.length}`] };
		},
	});
	Object.defineProperty(model, "api", { value: api });
	registerCustomApi(api, model.stream, api);
	cleanups.push(async () => unregisterCustomApis(api));

	const frames: DesktopFrame[] = [];
	const created: CreateAgentSessionResult[] = [];
	/** Every run's ending, as the SDK session reported it. */
	const endings: string[] = [];
	/** The SDK session's own notices, as its public events carried them. */
	const notices: Array<{ level: string; source: string | undefined; message: string }> = [];
	/** The id of each job the `launch` tool registered. */
	const jobIds: string[] = [];
	const createSession = async (input: CreateAgentSessionOptions) => {
		const result = await createAgentSession(
			Object.assign(input, {
				extensions: [],
				model,
				systemPrompt: ["Test"],
				toolNames: ["launch"],
				customTools: [
					{
						name: "launch",
						label: "Launch",
						description: "Launch a background job this turn waits for",
						parameters: z.object({}),
						execute: async () => {
							const manager = AsyncJobManager.instance();
							if (!manager) throw new Error("The SDK session owns no background job manager");
							const id = manager.register("bash", "awaited build", () => job.promise, {
								await: true,
								ownerId: MAIN_AGENT_ID,
							});
							jobIds.push(id);
							return { content: [{ type: "text" as const, text: `Started ${id}` }] };
						},
					},
				],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMcpAutoload: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			} satisfies typeof input),
		);
		result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
		result.session.settings.set("compaction.enabled", false);
		result.session.settings.set("retry.enabled", false);
		result.session.subscribe(event => {
			if (event.type === "agent_end") endings.push(`${event.stopReason}:${event.pauseReason ?? "-"}`);
			if (event.type === "notice")
				notices.push({ level: event.level, source: event.source, message: event.message });
		});
		created.push(result);
		return result;
	};
	const host = new DesktopHost({ dataDir, emit: frame => frames.push(frame), createSession });
	await host.initialize();
	cleanups.push(async () => {
		job.resolve("cleanup");
		firstCall.resolve();
		await host.close();
		await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
		await fs.rm(directory, { recursive: true, force: true });
	});
	const call = async <T>(
		method: DesktopRequest["method"],
		params: Record<string, unknown> = {},
		id: string = crypto.randomUUID(),
	): Promise<T> => {
		await host.handle(parseRequest(JSON.stringify({ id, method, params })));
		const frame = frames.findLast(item => item.type === "response" && item.id === id);
		if (frame?.type !== "response") throw new Error(`Missing response for ${method}`);
		if (!frame.ok) throw new Error(frame.error);
		return frame.result as T;
	};
	const project = await call<DesktopProject>("project.open", { path: projectDir });
	const session = await call<DesktopSession>("session.create", { projectId: project.id });
	const sdk = () => {
		const current = created.at(-1)?.session;
		if (!current) throw new Error("Missing real SDK session");
		return current;
	};
	return {
		call,
		calls,
		endings,
		notices,
		jobIds,
		session,
		sdk,
		releaseFirstCall: () => firstCall.resolve(),
		finishJob: (outcome: string) => job.resolve(outcome),
		/** A request's receipts, in order. */
		receipts: (id: string) =>
			frames.flatMap(frame => (frame.type === "delivery" && frame.receipt.id === id ? [frame.receipt] : [])),
		completions: () => frames.filter(frame => frame.type === "task-completed"),
		/** The transcript of the last view of this conversation the Host published. */
		published: () =>
			frames
				.flatMap(frame => (frame.type === "session" && frame.session.id === session.id ? [frame.session] : []))
				.at(-1)?.messages ?? [],
		/** The last view of this conversation the Host published. */
		view: () =>
			frames
				.flatMap(frame => (frame.type === "session" && frame.session.id === session.id ? [frame.session] : []))
				.at(-1),
	};
}

test("a prompt whose turn waits for a background job is delivered, and the job's result continues it", async () => {
	const h = await fixture({ launchAt: 1 });
	await h.call("prompt", { sessionId: h.session.id, text: "build it" }, "waits");

	// The turn stopped to wait: not a failure, and not a finished task either.
	expect(h.endings).toEqual(["paused:awaited_jobs"]);
	expect(h.receipts("waits").map(receipt => receipt.disposition)).toEqual(["pending", "accepted", "completed"]);
	expect(h.receipts("waits").at(-1)?.error).toBeUndefined();
	expect(h.completions()).toEqual([]);
	expect(h.sdk().isStreaming).toBe(false);
	expect(h.sdk().isAwaitingJobs).toBe(true);

	// The conversation stays usable while the job runs. A delivered prompt moves it up,
	// but merely selecting the same conversation must not change its activity time.
	const activity = h.view()?.lastActivityAt;
	expect(activity).toBeNumber();
	await h.call("session.select", { sessionId: h.session.id });
	expect(h.view()?.lastActivityAt).toBe(activity);
	await h.call("prompt", { sessionId: h.session.id, text: "still there?" }, "during");
	expect(h.view()?.lastActivityAt).toBeGreaterThan(activity!);
	expect(h.receipts("during").at(-1)?.disposition).toBe("completed");
	expect(h.completions()).toHaveLength(1);
	expect(h.sdk().isAwaitingJobs).toBe(true);

	// The result arrives in a turn of its own, which no request of the app's owns.
	h.finishJob("EXACT-ONCE-OUTCOME");
	await until(() => h.calls.length === 3, "the turn the job's result starts");
	await until(() => h.endings.length === 3, "that turn's end");
	await h.sdk().waitForIdle();
	expect(h.endings).toEqual(["paused:awaited_jobs", "completed:-", "completed:-"]);
	expect(h.calls[2]?.match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
	expect(h.sdk().isAwaitingJobs).toBe(false);
	expect(h.receipts("waits").at(-1)?.disposition).toBe("completed");
	expect(h.completions()).toHaveLength(1);
}, 30_000);

test("a Release right after the awaited job ends asks first, and the job's result still continues the turn", async () => {
	const h = await fixture({ launchAt: 1 });
	await h.call("prompt", { sessionId: h.session.id, text: "build it" }, "waits");
	const manager = h.sdk().getAsyncJobManager();
	const running = () => manager?.getRunningJobs({ ownerId: MAIN_AGENT_ID }).length;
	const resultQueued = () => h.sdk().yieldQueue.has("async-result");

	// While the job runs, Release asks because of the background work and the result it would discard.
	expect(await h.call<DesktopReleaseResult>("session.release", { sessionId: h.session.id })).toEqual({
		released: false,
		confirm: { running: false, queued: 0, background: 1, awaitedResults: true },
	});

	// The job is over and its result waits in the SDK's queue for the turn it starts: nothing runs,
	// nothing is in the background, and still Release asks.
	h.finishJob("EXACT-ONCE-OUTCOME");
	await until(resultQueued, "the job's result queued for its turn");
	expect(running()).toBe(0);
	expect(h.sdk().isStreaming).toBe(false);
	expect(h.sdk().isAwaitingJobs).toBe(true);
	expect(await h.call<DesktopReleaseResult>("session.release", { sessionId: h.session.id })).toEqual({
		released: false,
		confirm: { running: true, queued: 0, awaitedResults: true },
	});
	// The answer was read in that state, and asking dropped nothing: the result is still queued, unsent.
	expect(resultQueued()).toBe(true);
	expect(h.calls).toHaveLength(1);

	await until(() => h.endings.length === 2, "the turn the job's result starts");
	await h.sdk().waitForIdle();
	expect(h.endings).toEqual(["paused:awaited_jobs", "completed:-"]);
	expect(h.calls[1]?.match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
	expect(await h.call<DesktopReleaseResult>("session.release", { sessionId: h.session.id })).toMatchObject({
		released: true,
	});
}, 30_000);

test("a Stop right after the awaited job ends leaves a conversation that Release lets go without asking", async () => {
	const h = await fixture({ launchAt: 1 });
	await h.call("prompt", { sessionId: h.session.id, text: "build it" }, "waits");
	const manager = h.sdk().getAsyncJobManager();
	h.finishJob("EXACT-ONCE-OUTCOME");
	await until(() => h.sdk().yieldQueue.has("async-result"), "the job's result queued for its turn");
	expect(manager?.getRunningJobs({ ownerId: MAIN_AGENT_ID })).toHaveLength(0);
	expect(h.sdk().isStreaming).toBe(false);
	expect(h.sdk().isAwaitingJobs).toBe(true);
	expect(h.calls).toHaveLength(1);
	// The Host publishes the pending result, which offers Stop, without calling the conversation busy.
	await until(() => h.view()?.awaitedResultGeneration !== undefined, "queued result view without polling");
	const pending = h.view()!;
	expect(pending.awaitedResultGeneration).toBe(h.sdk().queuedAwaitedResultGeneration);
	expect(["idle", "done"]).toContain(pending.status);
	const stop = {
		sessionId: h.session.id,
		writerId: pending.writerId,
		sessionGeneration: pending.controlGeneration,
		awaitedResultGeneration: pending.awaitedResultGeneration,
	};
	await expect(h.call("abort", { ...stop, awaitedResultGeneration: -1 })).rejects.toThrow("awaited result changed");
	expect(h.sdk().yieldQueue.has("async-result")).toBe(true);
	await h.call("abort", stop);
	await expect(h.call("abort", stop)).rejects.toThrow("awaited result changed");
	expect(h.sdk().yieldQueue.has("async-result")).toBe(false);
	expect(h.sdk().isAwaitingJobs).toBe(false);
	// The view the Stop published no longer offers it.
	expect(h.view()?.awaitedResultGeneration).toBeUndefined();
	expect(h.view()?.status).toMatch(/^(idle|done)$/);
	// The SDK says what the Stop discarded, and the Host shows that warning in the conversation.
	const warning = `Stop discarded queued results for awaited jobs: ${h.jobIds[0]}.`;
	expect(h.jobIds).toHaveLength(1);
	expect(h.notices.filter(notice => notice.source === "awaited-jobs")).toEqual([
		{ level: "warning", source: "awaited-jobs", message: warning },
	]);
	expect(h.published().filter(message => message.text === warning)).toEqual([
		expect.objectContaining({ role: "system", text: warning, isError: true }),
	]);
	expect(await h.call<DesktopReleaseResult>("session.release", { sessionId: h.session.id })).toMatchObject({
		released: true,
	});
	expect(h.endings).toEqual(["paused:awaited_jobs"]);
	expect(h.calls).toHaveLength(1);
	expect(h.calls.join("")).not.toContain("EXACT-ONCE-OUTCOME");
}, 30_000);

test("Stop is offered for an awaited result once its job is over, beside other background work, and Release names the result it discards", async () => {
	const h = await fixture({ launchAt: 1 });
	await h.call("prompt", { sessionId: h.session.id, text: "build it" }, "waits");
	const manager = h.sdk().getAsyncJobManager();
	if (!manager) throw new Error("The SDK session owns no background job manager");
	const other = Promise.withResolvers<string>();
	cleanups.push(async () => other.resolve("cleanup"));
	manager.register("bash", "unrelated build", () => other.promise, { ownerId: MAIN_AGENT_ID });
	const running = () => manager.getRunningJobs({ ownerId: MAIN_AGENT_ID }).length;
	const select = () => h.call<DesktopSession>("session.select", { sessionId: h.session.id });
	const release = () => h.call<DesktopReleaseResult>("session.release", { sessionId: h.session.id });

	// The awaited job still runs. Stop leaves its wait in place, so the Host does not offer it.
	expect((await select()).awaitedResultGeneration).toBeUndefined();
	expect(await release()).toEqual({
		released: false,
		confirm: { running: false, queued: 0, background: 2, awaitedResults: true },
	});
	await h.call("abort", { sessionId: h.session.id });
	expect(h.sdk().isAwaitingJobs).toBe(true);
	expect(running()).toBe(2);
	expect(h.view()?.awaitedResultGeneration).toBeUndefined();

	// The awaited job is over and its result waits for its turn; the unrelated job does not hide it.
	h.finishJob("EXACT-ONCE-OUTCOME");
	await until(() => h.sdk().yieldQueue.has("async-result"), "the job's result queued for its turn");
	expect(running()).toBe(1);
	expect(h.sdk().isAwaitingJobs).toBe(true);
	expect((await select()).awaitedResultGeneration).toBeTypeOf("number");
	expect(h.view()?.awaitedResultGeneration).toBeTypeOf("number");
	// Release counts the other job and still says the result goes with it.
	expect(await release()).toEqual({
		released: false,
		confirm: { running: false, queued: 0, background: 1, awaitedResults: true },
	});

	// Stop discards the result, clears the offer, and leaves the unrelated job running.
	await h.call("abort", { sessionId: h.session.id });
	expect(h.sdk().isAwaitingJobs).toBe(false);
	expect(h.view()?.awaitedResultGeneration).toBeUndefined();
	expect(running()).toBe(1);
	expect(await release()).toEqual({ released: false, confirm: { running: false, queued: 0, background: 1 } });
	expect(h.calls).toHaveLength(1);
	expect(h.calls.join("")).not.toContain("EXACT-ONCE-OUTCOME");
}, 30_000);

test("idle Stop discards the awaited result but still delivers a parked ordinary completion once", async () => {
	const h = await fixture({ launchAt: 1 });
	await h.call("prompt", { sessionId: h.session.id, text: "build it" });
	const manager = h.sdk().getAsyncJobManager()!;
	const other = manager.register("bash", "unrelated build", async () => "ORDINARY-OUTCOME", {
		ownerId: MAIN_AGENT_ID,
	});
	await manager.getJob(other)!.promise;
	await until(() => h.sdk().yieldQueue.has("async-result"), "parked ordinary outcome");
	expect(h.view()?.awaitedResultGeneration).toBeUndefined();
	h.finishJob("AWAITED-OUTCOME");
	await until(() => h.view()?.awaitedResultGeneration !== undefined, "awaited result offered");
	const view = h.view()!;
	await h.call("abort", {
		sessionId: view.id,
		writerId: view.writerId,
		sessionGeneration: view.controlGeneration,
		awaitedResultGeneration: view.awaitedResultGeneration,
	});
	expect(h.sdk().isAwaitingJobs).toBe(false);
	expect(h.sdk().yieldQueue.has("async-result")).toBe(true);
	await until(() => h.calls.length >= 2, "ordinary completion delivered");
	await h.sdk().waitForIdle();
	expect(h.calls).toHaveLength(2);
	expect(h.calls[1].match(/ORDINARY-OUTCOME/g)).toHaveLength(1);
	expect(h.calls[1]).not.toContain("AWAITED-OUTCOME");
}, 30_000);

test("reopening the same conversation advances activity revisions and fences old Stop requests", async () => {
	const h = await fixture({ launchAt: 99 });
	const params = { sessionId: h.session.id };
	await h.call("prompt", { ...params, text: "save a turn" });
	const first = await h.call<DesktopSession>("session.select", params);
	const before = await h.call<{ revision: number }>("activity.get", params);
	expect(await h.call("session.release", params)).toMatchObject({ released: true });
	const next = await h.call<DesktopSession>("session.continue", params);
	expect(next.writerId).toBeDefined();
	expect(next.writerId).not.toBe(first.writerId);
	const after = await h.call<{ revision: number }>("activity.get", params);
	expect(after.revision).toBeGreaterThan(before.revision);
	const abort = vi.spyOn(h.sdk(), "abort");
	await expect(h.call("abort", { ...params, writerId: first.writerId })).rejects.toThrow("session changed");
	await expect(h.call("abort", { ...params, sessionGeneration: -1 })).rejects.toThrow("session changed");
	expect(abort).not.toHaveBeenCalled();
}, 30_000);

test("ordinary queued sends stay sequential under follow-up mode all", async () => {
	const h = await fixture({ launchAt: 99, holdFirstCall: true });
	const params = { sessionId: h.session.id };
	h.sdk().settings.set("busyPromptMode", "queue");
	h.sdk().setFollowUpMode("all");
	const first = h.call("prompt", { ...params, text: "first" });
	try {
		await until(() => h.calls.length === 1, "held first turn");
		await h.call("prompt", { ...params, text: "queued-A" });
		await h.call("prompt", { ...params, text: "queued-B" });
	} finally {
		h.releaseFirstCall();
		await first;
	}
	await h.sdk().waitForIdle();
	expect(h.calls[1]).toContain("queued-A");
	expect(h.calls[1]).not.toContain("queued-B");
	expect(h.calls[2]).toContain("queued-B");
}, 30_000);

test("busy input uses the live queue setting unless explicitly steered", async () => {
	const h = await fixture({ launchAt: 99, holdFirstCall: true });
	const params = { sessionId: h.session.id };
	const first = h.call("prompt", { ...params, text: "first" });
	try {
		await until(() => h.calls.length === 1, "held first turn");
		h.sdk().settings.set("busyPromptMode", "queue");
		await h.call("prompt", { ...params, text: "later" });
		await h.call("prompt", { ...params, text: "now", deliverAs: "steer" });
		const view = await h.call<DesktopSession>("session.select", params);
		expect(view.busyPromptMode).toBe("queue");
		expect(view.queued?.map(item => item.deliverAs)).toEqual(["followUp", "steer"]);
	} finally {
		h.releaseFirstCall();
		await first;
	}
}, 30_000);

test("a queued input whose turn waits for a background job is delivered with the prompt it followed", async () => {
	const h = await fixture({ launchAt: 2, holdFirstCall: true });
	const first = h.call("prompt", { sessionId: h.session.id, text: "first" }, "first");
	await until(() => h.calls.length === 1, "the held model call");
	await h.call("prompt", { sessionId: h.session.id, text: "then build it" }, "queued");
	expect(h.receipts("queued").at(-1)?.disposition).toBe("queued");
	h.releaseFirstCall();
	await first;
	// Its last receipt before a terminal one is the second `accepted`, written when the run takes it.
	await until(
		() => !["pending", "accepted", "queued"].includes(h.receipts("queued").at(-1)?.disposition ?? "pending"),
		"the queued input's terminal receipt",
	);

	// One run answered the prompt, took the queued input and stopped to wait for its job.
	expect(h.endings).toEqual(["paused:awaited_jobs"]);
	expect(h.receipts("first").at(-1)).toMatchObject({ disposition: "completed" });
	expect(h.receipts("queued").at(-1)).toMatchObject({ disposition: "completed" });
	expect(h.receipts("queued").at(-1)?.error).toBeUndefined();
	expect(h.completions()).toEqual([]);
	expect(h.sdk().isAwaitingJobs).toBe(true);
}, 30_000);

test("an edited prompt whose turn waits for a background job is delivered", async () => {
	const h = await fixture({ launchAt: 2 });
	await h.call("prompt", { sessionId: h.session.id, text: "first" }, "first");
	const message = h.sdk().messages.findLast(item => item.role === "user");
	const entryId = message && getSessionMessageEntryId(message);
	if (!entryId) throw new Error("Missing persisted prompt entry");

	await h.call("prompt", { sessionId: h.session.id, editEntryId: entryId, text: "build it instead" }, "edit");

	expect(h.endings).toEqual(["completed:-", "paused:awaited_jobs"]);
	expect(h.receipts("edit").map(receipt => receipt.disposition)).toEqual(["pending", "accepted", "completed"]);
	expect(h.receipts("edit").at(-1)?.error).toBeUndefined();
	// Only the first prompt's own answer was a finished task.
	expect(h.completions()).toHaveLength(1);
	expect(h.sdk().isAwaitingJobs).toBe(true);

	h.finishJob("EXACT-ONCE-OUTCOME");
	await until(() => h.calls.length === 3, "the turn the job's result starts");
	await until(() => h.endings.length === 3, "that turn's end");
	await h.sdk().waitForIdle();
	expect(h.calls[2]?.match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
	expect(h.calls[2]).toContain("build it instead");
	expect(h.completions()).toHaveLength(1);
}, 30_000);
