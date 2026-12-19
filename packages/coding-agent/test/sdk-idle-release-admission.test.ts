import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { createMockModel, registerMockApi } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { AgentSession, prepareIdleRelease } from "../src/session/agent-session";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

registerMockApi();
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0)) await dispose();
});

async function harness(durable = true) {
	const dir = await mkdtemp(join(tmpdir(), "gjc-release-"));
	const transcript = durable ? SessionManager.create(dir, dir) : SessionManager.inMemory();
	const jobs = new AsyncJobManager({ onJobComplete: () => {} });
	const model = createMockModel({ handler: () => ({ content: ["ok"] }) });
	const session = new AgentSession({
		agent: new Agent({ initialState: { model }, streamFn: model.stream, convertToLlm }),
		sessionManager: transcript,
		ownedAsyncJobManager: jobs,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: { getAvailable: () => [model] } as never,
		agentId: "0-Main",
		convertToLlm: async messages => convertToLlm(messages),
	});
	cleanup.push(async () => {
		await session.dispose();
		await transcript.close();
		await rm(dir, { recursive: true, force: true });
	});
	return { session, transcript, jobs, release: () => session[prepareIdleRelease](transcript.getSessionId()) };
}

it("holds both admission fences across fsync and through accepted release", async () => {
	const { session, transcript, jobs, release } = await harness();
	const flush = transcript.flush.bind(transcript);
	const barrier = Promise.withResolvers<void>();
	let checkpointed = false;
	transcript.flush = async () => {
		await barrier.promise;
		await flush();
		checkpointed = true;
	};
	const pending = release();
	try {
		expect(() => jobs.reserveCapacity()).toThrow();
		expect(() => jobs.register("bash", "late", async () => "unexpected")).toThrow();
		await expect(session.prompt("late")).rejects.toThrow();
		await expect(release()).rejects.toThrow();
		expect(checkpointed).toBe(false);
	} finally {
		barrier.resolve();
	}
	expect(await pending).toEqual({ released: true });
	expect(checkpointed).toBe(true);
	expect(transcript.getTranscriptFileBytes()).toBeGreaterThan(0);
	expect(() => jobs.reserveCapacity()).toThrow();
	await expect(session.prompt("after release")).rejects.toThrow();
});

it("failed checkpoint reopens both admissions without closing the session", async () => {
	const { transcript, jobs, release } = await harness();
	const flush = transcript.flush.bind(transcript);
	transcript.flush = async () => {
		throw new Error("checkpoint failed");
	};
	await expect(release()).rejects.toThrow("checkpoint failed");
	transcript.flush = flush;
	jobs.releaseCapacity(jobs.reserveCapacity());
	expect(await release()).toEqual({ released: true });
});

it("refuses reserved capacity and leaves the reservation usable by its accepted job", async () => {
	const { jobs, release } = await harness();
	const admissionToken = jobs.reserveCapacity();
	await expect(release()).rejects.toMatchObject({ code: "busy" });
	const work = Promise.withResolvers<string>();
	const id = jobs.register("bash", "accepted", () => work.promise, { admissionToken });
	try {
		await expect(release()).rejects.toMatchObject({ code: "busy" });
		expect(jobs.getRunningJobs().map(job => job.id)).toContain(id);
	} finally {
		work.resolve("done");
	}
});

it("refuses ephemeral or mismatched transcripts and preserves queued work", async () => {
	await expect((await harness(false)).release()).rejects.toThrow("durable session");
	const { session, release } = await harness();
	await expect(session[prepareIdleRelease]("other")).rejects.toThrow("durable session");
	session.agent.followUp({ role: "user", content: "pending", timestamp: 1 });
	await expect(release()).rejects.toMatchObject({ code: "busy" });
	expect(session.agent.hasQueuedMessages()).toBe(true);
});
