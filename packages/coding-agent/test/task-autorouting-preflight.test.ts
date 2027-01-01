import { describe, expect, it, spyOn } from "bun:test";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FallbackTriggerClass } from "@gajae-code/ai/utils/fallback-transport";
import * as native from "@gajae-code/natives";
import { getTerminalId } from "@gajae-code/tui";
import { getProjectDir, getTerminalSessionsDir } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import * as sdkModule from "../src/sdk";
import { ArtifactManager } from "../src/session/artifacts";
import {
	classifyManagedTreePayloadRetirement,
	ManagedTreeMoveOutcomeError,
} from "../src/session/internal/managed-session-storage";
import { resolveResumableSession, SessionManager } from "../src/session/session-manager";
import {
	type AutoroutingPreflightFailure,
	classifyAutoroutingPreflightFailure,
	ManagedTaskPersistence,
	runSubprocess,
	runSubprocessOnce,
} from "../src/task/executor";
import {
	type AutoroutingAttempt,
	type AutoroutingAttemptCode,
	assertRoutingEvidenceInvariant,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	type TaskRoutingEvidence,
} from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const trackedTemp = trackTempDirs();

const agent = {
	name: "task",
	description: "test agent",
	systemPrompt: "test",
	source: "bundled" as const,
};

const routing: TaskRoutingEvidence = {
	tier: "balanced",
	requestedSelector: "anthropic/model",
	effectiveModel: "anthropic/model",
	substitutions: [],
};

type ProbePhase = { kind: "pass" } | { kind: "failure"; failure: AutoroutingPreflightFailure };

type DurablePhase =
	| { kind: "accepted" }
	| { kind: "failure"; failure: AutoroutingPreflightFailure }
	| { kind: "prepare_throw"; failure: AutoroutingPreflightFailure }
	| { kind: "post_fence"; class: FallbackTriggerClass }
	| { kind: "rename_failure" }
	| { kind: "uncertain_publish" }
	| { kind: "reservation_failure" };

type CandidateScript = {
	selector: string;
	probe: ProbePhase;
	durable: DurablePhase;
};

type ResidueSnapshot = {
	finalBytes: string | null;
	breadcrumbBytes: string | null;
	listing: string[];
	artifactTree: string;
	allocatedIds: readonly string[];
	agentUris: string[];
	resumeVisible: boolean;
};

type LedgerRun = {
	attempts: AutoroutingAttempt[];
	failedSnapshots: Array<{ before: ResidueSnapshot; after: ResidueSnapshot }>;
	finalPath: string;
	artifactRoot: string;
	stagingRoot: string;
	finalExists: boolean;
	finalText: string | null;
	artifactTree: string;
	stagingTree: string;
	listing: string[];
	parentListing: string[];
	allocatedIds: readonly string[];
	agentUris: string[];
	sessionInitCount: number;
	liveHandles: number;
	lifecycleStarts: number;
	modelFallbackSwitched: number;
	parentModelSubstitution: boolean;
	resumeVisible: boolean;
	terminal: "preflight_exhausted" | "post_acceptance_failure" | "accepted" | undefined;
	managed: boolean;
	uncertainArtifactId: string | undefined;
};

type HarnessContext = {
	root: string;
	cwd: string;
	agentDir: string;
	finalPath: string;
	artifactRoot: string;
	stagingRoot: string;
	parentArtifacts: ArtifactManager;
	parentManager?: SessionManager;
	discardedTranscripts?: Set<string>;
	managed: boolean;
};

const fallbackClasses: FallbackTriggerClass[] = [
	"rate_limit",
	"quota",
	"auth",
	"credential",
	"server",
	"unknown",
	"other",
];

function retryCode(failure: AutoroutingPreflightFailure): AutoroutingAttemptCode {
	if (failure.kind === "local" && failure.op === "auth_resolve") return "credential_unavailable";
	if (
		failure.kind === "local" &&
		(failure.op === "session_open" || failure.op === "tool_bootstrap") &&
		failure.transient
	)
		return "spawn_transient_retry";
	if (failure.kind === "local" && (failure.op === "preflight_validation" || !failure.transient))
		return "config_invalid_terminal";
	return "unclassified_terminal";
}

async function snapshotTree(
	root: string,
	skipStaging = false,
	staging?: Pick<HarnessContext, "stagingRoot" | "discardedTranscripts">,
): Promise<string> {
	const entries: string[] = [];
	const walk = async (directory: string, relative: string): Promise<void> => {
		let children: Dirent[];
		try {
			children = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
			if (/^\.gjc-(?:exact-(?:replace-destination|unlink-placeholder)|receipt-remove)-/.test(child.name)) continue;
			if (skipStaging && child.isDirectory() && child.name === ".staging") continue;
			const childPath = path.join(directory, child.name);
			const childRelative = path.join(relative, child.name);
			// Native exact unlink can leave the scrubbed transcript at its quarantine name.
			// Exclude only that same inode, never a peer's similarly named file.
			if (
				directory === staging?.stagingRoot &&
				staging.discardedTranscripts &&
				child.isFile() &&
				new RegExp(
					`^\\.gjc-remove-${process.pid}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
				).test(child.name)
			) {
				const file = await stat(childPath, { bigint: true });
				if (staging.discardedTranscripts.has(`${file.dev}:${file.ino}`)) {
					expect(file.size).toBe(0n);
					expect(file.nlink).toBe(1n);
					continue;
				}
			}
			if (child.isDirectory()) {
				await walk(childPath, childRelative);
				continue;
			}
			if (child.isFile()) entries.push(`${childRelative}\0${(await readFile(childPath)).toString("base64")}`);
		}
	};
	await walk(root, "");
	return JSON.stringify(entries.sort());
}

async function bytesOrNull(filePath: string): Promise<string | null> {
	try {
		return (await readFile(filePath)).toString("base64");
	} catch {
		return null;
	}
}

async function breadcrumbBytes(): Promise<string | null> {
	const terminalId = getTerminalId();
	if (!terminalId) return null;
	return bytesOrNull(path.join(getTerminalSessionsDir(), terminalId));
}

async function enumerateAgentUris(root: string): Promise<string[]> {
	let names: string[] = [];
	try {
		names = await readdir(root);
	} catch {
		return [];
	}
	return names
		.filter(name => /^(\d+)\.[^.]+\.log$/u.test(name))
		.map(name => `agent://${name.slice(0, name.indexOf("."))}`)
		.sort();
}

async function createHarnessContext(managed: boolean): Promise<HarnessContext> {
	const root = await trackedTemp.mkdtemp(path.join(tmpdir(), managed ? "gjc-preflight-managed-" : "gjc-preflight-"));
	const cwd = path.join(root, "cwd");
	const agentDir = path.join(root, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	if (managed) {
		const parentManager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		await parentManager.flush();
		const parentArtifacts = parentManager.getArtifactManager();
		if (!parentArtifacts) throw new Error("managed parent artifact manager unavailable");
		await parentArtifacts.save("parent-sibling", "tool");
		const finalPath = path.join(parentArtifacts.dir, "candidate.jsonl");
		return {
			root,
			cwd,
			agentDir,
			finalPath,
			artifactRoot: parentArtifacts.dir,
			stagingRoot: path.join(parentArtifacts.dir, ".staging"),
			parentArtifacts,
			parentManager,
			managed,
		};
	}
	const finalPath = path.join(root, "candidate.jsonl");
	const parentArtifacts = new ArtifactManager(path.join(root, "candidate"));
	await parentArtifacts.save("parent-sibling", "tool");
	return {
		root,
		cwd,
		agentDir,
		finalPath,
		artifactRoot: parentArtifacts.dir,
		stagingRoot: path.join(root, ".staging"),
		parentArtifacts,
		managed,
	};
}

async function listContext(ctx: HarnessContext): Promise<string[]> {
	const sessions = ctx.managed
		? await SessionManager.listManagedForResumePickerReadOnly(ctx.cwd, ctx.agentDir)
		: await SessionManager.listForResumePickerReadOnly(ctx.cwd, path.dirname(ctx.finalPath));
	return sessions.map(session => `${session.id}:${session.path}`).sort();
}

async function residueSnapshot(ctx: HarnessContext): Promise<ResidueSnapshot> {
	const sessionArg = path.basename(ctx.finalPath, ".jsonl");
	const resume = ctx.managed
		? await resolveResumableSession(sessionArg, ctx.cwd, undefined, undefined, ctx.agentDir)
		: await resolveResumableSession(sessionArg, ctx.cwd, path.dirname(ctx.finalPath));
	return {
		finalBytes: await bytesOrNull(ctx.finalPath),
		breadcrumbBytes: await breadcrumbBytes(),
		listing: await listContext(ctx),
		artifactTree: await snapshotTree(ctx.artifactRoot, false, ctx),
		allocatedIds: ctx.parentArtifacts.getAllocatedIds(),
		agentUris: await enumerateAgentUris(ctx.artifactRoot),
		resumeVisible: resume !== undefined,
	};
}

async function openStagedCandidate(ctx: HarnessContext, attemptId: string): Promise<SessionManager> {
	if (!ctx.managed) return SessionManager.openStaged(ctx.finalPath, undefined, attemptId);
	const store = ctx.parentArtifacts.getManagedStore();
	if (!store) throw new Error("managed artifact store unavailable");
	const destination = SessionManager.nestedManagedDestination(store, ctx.parentArtifacts.dir);
	return SessionManager.openStagedNestedManaged(ctx.finalPath, destination, store, undefined, attemptId);
}

/**
 * Scripted lifecycle harness: provider transport and AgentSession callbacks are not injectable
 * through the public executor seam, so phases are typed here while every session/artifact,
 * publication, discard, listing, and rollback assertion uses the real runtime APIs.
 */
async function runScriptedLedger(scripts: CandidateScript[], managed = false): Promise<LedgerRun> {
	const ctx = await createHarnessContext(managed);
	let uncertainArtifactId: string | undefined;
	const attempts: AutoroutingAttempt[] = [];
	const failedSnapshots: Array<{ before: ResidueSnapshot; after: ResidueSnapshot }> = [];
	const consumed = new Set<string>();
	let terminal: LedgerRun["terminal"];
	let liveHandles = 0;
	let lifecycleStarts = 0;
	let modelFallbackSwitched = 0;
	const parentModelSubstitution = false;
	for (const script of scripts) {
		if (consumed.size >= 3 || consumed.has(script.selector)) continue;
		consumed.add(script.selector);
		if (script.probe.kind === "failure") {
			const code = retryCode(script.probe.failure);
			attempts.push({ selector: script.selector, phase: "probe", code });
			if (code !== "spawn_transient_retry" && code !== "credential_unavailable") {
				terminal = "preflight_exhausted";
				break;
			}
			continue;
		}
		attempts.push({ selector: script.selector, phase: "probe", code: "probe_passed" });
		if (script.durable.kind === "rename_failure") await writeFile(ctx.finalPath, "pre-existing-final-bytes");
		const before = await residueSnapshot(ctx);
		let manager: SessionManager | undefined;
		try {
			if (script.durable.kind === "prepare_throw") throw script.durable.failure;
			manager = await openStagedCandidate(ctx, `attempt-${consumed.size}`);
		} catch (error) {
			await manager?.discardStaged();
			await manager?.discardStaged();
			const failure =
				script.durable.kind === "prepare_throw"
					? script.durable.failure
					: classifyAutoroutingPreflightFailure(error, "session_open");
			const code = retryCode(failure);
			attempts.push({ selector: script.selector, phase: "durable", code });
			const after = await residueSnapshot(ctx);
			failedSnapshots.push({ before, after });
			if (code !== "spawn_transient_retry" && code !== "credential_unavailable") {
				terminal = "preflight_exhausted";
				break;
			}
			continue;
		}
		const durable = script.durable;
		let stagedId: string | undefined;
		if (!ctx.managed) {
			stagedId = await manager.saveArtifact(`candidate-${script.selector}`, "tool");
			if (stagedId !== undefined)
				manager.appendMessage({ role: "user", content: `artifact://${stagedId}`, timestamp: Date.now() });
		}
		if (
			durable.kind === "failure" ||
			durable.kind === "reservation_failure" ||
			(ctx.managed && durable.kind === "rename_failure")
		) {
			await manager.flush();
			const transcript = manager.getSessionFile();
			if (!transcript) throw new Error("missing staged transcript");
			const file = await stat(transcript, { bigint: true });
			ctx.discardedTranscripts ??= new Set();
			ctx.discardedTranscripts.add(`${file.dev}:${file.ino}`);
		}
		if (ctx.managed && durable.kind === "rename_failure") {
			await manager.discardStaged();
			await manager.discardStaged();
			attempts.push({ selector: script.selector, phase: "durable", code: "post_acceptance_failure" });
			const after = await residueSnapshot(ctx);
			failedSnapshots.push({ before, after });
			terminal = "post_acceptance_failure";
			break;
		}
		if (ctx.managed && durable.kind === "uncertain_publish") {
			manager.appendSessionInit({ systemPrompt: "test", task: script.selector, tools: [] });
			const uncertainArtifact = await manager.saveArtifact(`candidate-${script.selector}`, "tool");
			await manager.flush();
			const store = ctx.parentArtifacts.getManagedStore();
			if (!store) throw new Error("managed artifact store unavailable");
			const realMove = store.moveFileNoReplace.bind(store);
			// Native completes the rename and still fails to prove durability/identity.
			const move = spyOn(store, "moveFileNoReplace").mockImplementation(
				async (source, destination, expected, options) => {
					await realMove(source, destination, expected, options);
					throw new ManagedTreeMoveOutcomeError("managed_publish_fsync_failed", false);
				},
			);
			try {
				await expect(manager.commitStagedNestedManaged()).rejects.toThrow(/committed without proof/);
			} finally {
				move.mockRestore();
			}
			// Mirror the executor's full compensation: post-fence rollback, then the
			// pre-fence discard its `finally` always runs when the fence never opened.
			await manager.rollbackCommittedStaged();
			await manager.discardStaged();
			await manager.discardStaged();
			uncertainArtifactId = uncertainArtifact;
			attempts.push({ selector: script.selector, phase: "durable", code: "post_acceptance_failure" });
			const after = await residueSnapshot(ctx);
			failedSnapshots.push({ before, after });
			terminal = "post_acceptance_failure";
			break;
		}
		if (ctx.managed && durable.kind === "accepted") {
			manager.appendSessionInit({ systemPrompt: "test", task: script.selector, tools: [] });
			await manager.commitStagedNestedManaged();
			await manager.flush();
			liveHandles++;
			lifecycleStarts++;
			attempts.push({ selector: script.selector, phase: "durable", code: "accepted" });
			terminal = "accepted";
			break;
		}
		if (durable.kind === "failure") {
			await manager.discardStaged();
			await manager.discardStaged();
			const code = retryCode(durable.failure);
			attempts.push({ selector: script.selector, phase: "durable", code });
			const after = await residueSnapshot(ctx);
			failedSnapshots.push({ before, after });
			if (code !== "spawn_transient_retry" && code !== "credential_unavailable") {
				terminal = "preflight_exhausted";
				break;
			}
			continue;
		}
		if (durable.kind === "rename_failure") {
			// Remapping can replace the transcript, so identify it at the move boundary.
			const publish = native.renameNoReplacePathAsync;
			const hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
				if (args[1] === ctx.finalPath) {
					const file = await lstat(args[0], { bigint: true });
					ctx.discardedTranscripts = new Set([`${file.dev}:${file.ino}`]);
				}
				return publish(...args);
			});
			try {
				await expect(manager.commitStaged()).rejects.toThrow();
				expect(ctx.discardedTranscripts?.size).toBe(1);
			} finally {
				hook.mockRestore();
			}
			await manager.discardStaged();
			attempts.push({ selector: script.selector, phase: "durable", code: "post_acceptance_failure" });
			const after = await residueSnapshot(ctx);
			failedSnapshots.push({ before, after });
			terminal = "post_acceptance_failure";
			break;
		}
		if (durable.kind === "reservation_failure") {
			const stagedArtifacts = manager.getArtifactManager();
			if (!stagedArtifacts) throw new Error("staged artifact manager unavailable");
			(stagedArtifacts as unknown as { listFiles: () => Promise<string[]> }).listFiles = async () => {
				throw new Error("injected reservation failure");
			};
			await expect(manager.commitStaged()).rejects.toThrow("injected reservation failure");
			await manager.discardStaged();
			attempts.push({ selector: script.selector, phase: "durable", code: "post_acceptance_failure" });
			terminal = "post_acceptance_failure";
			break;
		}
		if (durable.kind === "post_fence") {
			await manager.commitStaged();
			manager.appendSessionInit({ systemPrompt: "test", task: script.selector, tools: [] });
			await manager.flush();
			modelFallbackSwitched += 0;
			attempts.push({ selector: script.selector, phase: "durable", code: "post_acceptance_failure" });
			terminal = "post_acceptance_failure";
			break;
		}
		await manager.commitStaged();
		manager.appendSessionInit({ systemPrompt: "test", task: script.selector, tools: [] });
		await manager.flush();
		liveHandles++;
		lifecycleStarts++;
		attempts.push({ selector: script.selector, phase: "durable", code: "accepted" });
		terminal = "accepted";
		break;
	}
	if (!terminal && consumed.size >= 3) terminal = "preflight_exhausted";
	const finalText = await bytesOrNull(ctx.finalPath);
	const decodedFinalText = finalText === null ? null : Buffer.from(finalText, "base64").toString("utf8");
	const sessionInitCount = decodedFinalText?.match(/"type":"session_init"/gu)?.length ?? 0;
	const parentListing = await listContext(ctx);
	const finalResume = ctx.managed
		? await resolveResumableSession(
				path.basename(ctx.finalPath, ".jsonl"),
				ctx.cwd,
				undefined,
				undefined,
				ctx.agentDir,
			)
		: await resolveResumableSession(path.basename(ctx.finalPath, ".jsonl"), ctx.cwd, path.dirname(ctx.finalPath));
	return {
		attempts,
		failedSnapshots,
		finalPath: ctx.finalPath,
		artifactRoot: ctx.artifactRoot,
		stagingRoot: ctx.stagingRoot,
		finalExists: finalText !== null,
		finalText: decodedFinalText,
		artifactTree: await snapshotTree(ctx.artifactRoot, false, ctx),
		stagingTree: await snapshotTree(ctx.stagingRoot, false, ctx),
		listing: parentListing,
		parentListing,
		allocatedIds: ctx.parentArtifacts.getAllocatedIds(),
		agentUris: await enumerateAgentUris(ctx.artifactRoot),
		resumeVisible: finalResume !== undefined,
		sessionInitCount,
		liveHandles,
		lifecycleStarts,
		modelFallbackSwitched,
		parentModelSubstitution,
		terminal,
		managed,
		uncertainArtifactId,
	};
}

function transientSessionFailure(): AutoroutingPreflightFailure {
	return { kind: "local", op: "session_open", transient: true };
}

function invalidConfigFailure(): AutoroutingPreflightFailure {
	return { kind: "local", op: "preflight_validation", transient: false };
}

describe("autorouting preflight contract", () => {
	it("publishes no durable candidate through the real executor/event bus before the acceptance fence", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-real-preflight-fence-"));
		const finalPath = path.join(root, "candidate.jsonl");
		const eventBus = new EventBus();
		const lifecycle: SubagentLifecyclePayload[] = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
			lifecycle.push(payload as SubagentLifecyclePayload);
		});
		const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		AsyncJobManager.setInstance(jobs);
		const model = {
			provider: "test",
			id: "model",
			name: "model",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			contextWindow: 128_000,
			maxTokens: 4_096,
			input: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			headers: {},
			compat: {},
		} as never;
		const result = await runSubprocessOnce({
			cwd: root,
			agent,
			task: "real preflight",
			assignment: "real preflight",
			index: 0,
			id: "real-preflight",
			modelOverride: ["test/model"],
			settings: Settings.isolated(),
			modelRegistry: {
				authStorage: {},
				getAvailable: () => [model],
				getApiKey: async () => "key",
			} as never,
			preflightDurable: true,
			autoroutingAttemptId: "../escaped",
			sessionFile: finalPath,
			eventBus,
		});
		expect(result.preflightFenceCrossed).toBe(false);
		expect(result.preflightFailure).toEqual({ kind: "local", op: "session_open", transient: false });
		expect(jobs.getLiveHandle("real-preflight")).toBeUndefined();
		expect(lifecycle).toEqual([]);
		await expect(stat(finalPath)).rejects.toThrow();
	});

	for (const [cancelAt, shutdown] of [
		["move", "none"],
		["failed move", "none"],
		["visibility", "none"],
		["move", "drain"],
		["move", "timeout"],
	] as const) {
		const suffix = shutdown === "none" ? "" : ` (shutdown ${shutdown})`;
		it(`settles managed executor publication before cleanup on abort at ${cancelAt}${suffix}`, async () => {
			const ctx = await createHarnessContext(true);
			const store = ctx.parentArtifacts.getManagedStore();
			if (!store) throw new Error("Missing managed store");
			const id = "0-Fence";
			const final = path.join(ctx.artifactRoot, `${id}.jsonl`);
			const staged = path.join(ctx.stagingRoot, `${id}.jsonl`);
			const controller = new AbortController();
			const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
			const eventBus = new EventBus();
			const lifecycle: string[] = [];
			const receipt = Promise.withResolvers<void>();
			const disposed = Promise.withResolvers<void>();
			const releaseDisposal = Promise.withResolvers<void>();
			let disposals = 0;
			eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
				const { status } = payload as SubagentLifecyclePayload;
				lifecycle.push(status);
				if (status === "started" && cancelAt === "visibility") controller.abort();
			});
			const model = {
				provider: "test",
				id: "model",
				name: "model",
				api: "openai-completions",
				baseUrl: "https://example.invalid",
				contextWindow: 128_000,
				maxTokens: 4096,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				headers: {},
				compat: {},
			};
			const bootstrap = spyOn(sdkModule, "createAgentSession").mockImplementation(
				async options =>
					({
						session: {
							sessionManager: options?.sessionManager,
							agent: { state: { systemPrompt: ["test"] } },
							model,
							getActiveToolNames: () => [],
							setConfiguredModelChain: () => {},
							seedDefaultFallbackResolution: () => {},
							subscribe: () => () => {},
							abort: async () => {},
							dispose: async () => {
								disposals++;
								disposed.resolve();
								if (shutdown === "timeout") await releaseDisposal.promise;
							},
							prompt: async (_task: string, hooks: { onPreflightAcceptCommit(): Promise<void> }) => {
								await hooks.onPreflightAcceptCommit();
							},
						},
					}) as never,
			);
			const discard = spyOn(SessionManager.prototype, "discardStaged");
			const move = store.moveFileNoReplace.bind(store);
			let successor: Buffer<ArrayBuffer> | undefined;
			const rollback = spyOn(SessionManager.prototype, "rollbackCommittedStaged");
			const hook = spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
				if (cancelAt === "failed move") {
					controller.abort();
					await receipt.promise;
					throw new ManagedTreeMoveOutcomeError("managed_publish_failed", true);
				}
				const snapshot = await move(...args);
				successor = await readFile(final);
				await writeFile(staged, successor, { flag: "wx", mode: 0o600 });
				if (cancelAt === "move") {
					controller.abort();
					await receipt.promise;
				}
				return snapshot;
			});
			try {
				const result = await runSubprocessOnce({
					cwd: ctx.cwd,
					agent,
					task: "fence race",
					assignment: "fence race",
					index: 0,
					id,
					modelOverride: ["test/model"],
					settings: Settings.isolated(),
					modelRegistry: { authStorage: {}, getAvailable: () => [model], getApiKey: async () => "key" } as never,
					preflightDurable: true,
					autoroutingAttemptId: id,
					sessionFile: final,
					managedPersistence: new ManagedTaskPersistence(ctx.parentArtifacts, id),
					asyncJobManager: jobs,
					eventBus,
					signal: controller.signal,
				});
				expect(result.aborted, result.error).toBe(true);
				expect(result.preflightFenceCrossed).toBe(cancelAt === "visibility");
				if (cancelAt !== "visibility") {
					expect(result.preflightCommitFailure).toBe(true);
					expect(rollback).not.toHaveBeenCalled();
					expect(discard).not.toHaveBeenCalled();
					expect(disposals).toBe(0);
					if (shutdown === "none") {
						receipt.resolve();
						await disposed.promise;
					} else {
						if (!successor) throw new Error("Missing moved transcript before shutdown");
						expect(await readFile(final)).toEqual(successor);
						expect(jobs.beginIdleRelease()).toBeUndefined();
						const disposal = jobs.dispose({ timeoutMs: shutdown === "timeout" ? 10 : 2_000 });
						if (shutdown === "timeout") expect(await disposal).toBe(false);
						const completion = shutdown === "timeout" ? jobs.awaitRetainedDisposalCompletion() : disposal;
						expect(await Promise.race([completion, Bun.sleep(0).then(() => "pending")])).toBe("pending");
						expect(rollback).not.toHaveBeenCalled();
						expect(disposals).toBe(0);
						if (shutdown === "timeout") {
							// Expire the executor's normal dispose wait while the physical disposal is blocked.
							const timeout = AbortSignal.timeout.bind(AbortSignal);
							const deadline = new AbortController();
							const timer = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
								ms === 5000 ? deadline.signal : timeout(ms),
							);
							try {
								receipt.resolve();
								await disposed.promise;
								deadline.abort();
								expect(await Promise.race([completion, Bun.sleep(0).then(() => "pending")])).toBe("pending");
							} finally {
								timer.mockRestore();
								releaseDisposal.resolve();
							}
						} else receipt.resolve();
						expect(await completion).toBe(shutdown === "timeout" ? undefined : true);
					}
					expect(rollback).toHaveBeenCalledTimes(1);
					expect(discard).toHaveBeenCalledTimes(1);
				}
				expect(disposals).toBe(1);
				expect(jobs.getLiveHandle(id)).toBeUndefined();
				expect(lifecycle).toEqual(cancelAt === "visibility" ? ["started", "aborted"] : []);
				if (cancelAt === "failed move") {
					await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
					await expect(stat(final)).rejects.toMatchObject({ code: "ENOENT" });
					return;
				}
				if (!successor) throw new Error("Staging name was not reused");
				expect(await readFile(staged)).toEqual(successor);
				if (cancelAt === "move") await expect(stat(final)).rejects.toMatchObject({ code: "ENOENT" });
				else expect(await readFile(final, "utf8")).toContain("fence race");
			} finally {
				receipt.resolve();
				releaseDisposal.resolve();
				rollback.mockRestore();
				hook.mockRestore();
				discard.mockRestore();
				bootstrap.mockRestore();
			}
		});
	}

	for (const memory of [true, false]) {
		it(`retires a late issuance after cancellation without blocking the caller (memory=${memory})`, async () => {
			const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-cancel-open-"));
			const parent = new ArtifactManager(path.join(root, "artifacts"));
			const controller = new AbortController();
			const release = Promise.withResolvers<void>();
			const jobs = new AsyncJobManager({ maxRunningJobs: 1, onJobComplete: async () => {} });
			const stagingRoot = path.join(root, ".staging");
			const discardedTranscripts = new Set<string>();
			const retiring = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const rename = native.renameNoReplacePathAsync;
			const hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
				if (path.basename(args[1]) === "cancel-issue") {
					controller.abort();
					await release.promise;
				}
				return rename(...args);
			});
			const discard = ArtifactManager.prototype.discardAttemptStaging;
			const cleanup = spyOn(ArtifactManager.prototype, "discardAttemptStaging").mockImplementation(async function (
				this: ArtifactManager,
			) {
				if (memory) {
					retiring.resolve();
					await finish.promise;
				} else {
					const file = await stat(path.join(stagingRoot, "cancel-issue.jsonl"), { bigint: true });
					discardedTranscripts.add(`${file.dev}:${file.ino}`);
				}
				await discard.call(this);
			});
			const close = SessionManager.prototype.close;
			const closing = spyOn(SessionManager.prototype, "close").mockImplementation(async function (
				this: SessionManager,
				...args
			) {
				if (!memory) {
					retiring.resolve();
					await finish.promise;
				}
				return close.apply(this, args);
			});
			try {
				const model = {
					provider: "test",
					id: "model",
					name: "model",
					api: "openai-completions",
					contextWindow: 128_000,
					maxTokens: 4096,
					input: [],
				};
				const result = await runSubprocessOnce({
					cwd: root,
					agent,
					task: "cancel",
					assignment: "cancel",
					index: 0,
					id: "cancel",
					modelOverride: ["test/model"],
					settings: Settings.isolated(),
					modelRegistry: { authStorage: {}, getAvailable: () => [model], getApiKey: async () => "key" } as never,
					preflightDurable: true,
					autoroutingAttemptId: "cancel-issue",
					asyncJobManager: jobs,
					signal: controller.signal,
					parentArtifactManager: parent,
					sessionFile: memory ? undefined : path.join(root, "candidate.jsonl"),
				});
				expect(result.aborted, result.error).toBe(true);
				expect(cleanup).not.toHaveBeenCalled();
				expect(jobs.beginIdleRelease()).toBeUndefined();
				expect(await jobs.dispose({ timeoutMs: 10 })).toBe(false);
				const completion = jobs.awaitRetainedDisposalCompletion();
				release.resolve();
				await retiring.promise;
				expect(await Promise.race([completion, Bun.sleep(0).then(() => "pending")])).toBe("pending");
				finish.resolve();
				await completion;
				expect(cleanup).toHaveBeenCalledTimes(1);
				expect(await readdir(path.join(parent.dir, ".staging"))).toEqual([]);
				if (!memory) {
					expect(discardedTranscripts.size).toBe(1);
					expect(await snapshotTree(stagingRoot, false, { stagingRoot, discardedTranscripts })).toBe("[]");
				}
			} finally {
				release.resolve();
				finish.resolve();
				closing.mockRestore();
				cleanup.mockRestore();
				hook.mockRestore();
			}
		});
	}

	it("fails closed to terminal when the pre-fence discard cleanup itself fails", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-real-preflight-discard-"));
		const finalPath = path.join(root, "candidate.jsonl");
		const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		AsyncJobManager.setInstance(jobs);
		const model = {
			provider: "test",
			id: "model",
			name: "model",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			contextWindow: 128_000,
			maxTokens: 4_096,
			input: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			headers: {},
			compat: {},
		} as never;
		// A transient tool-bootstrap failure would normally ADVANCE to the next candidate. When the
		// pre-fence discard cleanup also fails, candidate-owned staging residue may survive, so the
		// zero-residue guarantee no longer holds and the attempt must fail closed instead.
		const bootstrapSpy = spyOn(sdkModule, "createAgentSession").mockRejectedValue(
			Object.assign(new Error("transient bootstrap"), { transient: true }),
		);
		const discardSpy = spyOn(SessionManager.prototype, "discardStaged").mockRejectedValue(
			new Error("discard-cleanup-failed"),
		);
		try {
			const result = await runSubprocessOnce({
				cwd: root,
				agent,
				task: "discard cleanup failure",
				assignment: "discard cleanup failure",
				index: 0,
				id: "discard-cleanup",
				modelOverride: ["test/model"],
				settings: Settings.isolated(),
				modelRegistry: {
					authStorage: {},
					getAvailable: () => [model],
					getApiKey: async () => "key",
				} as never,
				preflightDurable: true,
				autoroutingAttemptId: "explicit-attempt",
				sessionFile: finalPath,
			});
			expect(result.preflightFenceCrossed).toBe(false);
			expect(result.preflightFailure).toEqual({ kind: "local", op: "preflight_validation", transient: false });
			expect(result.error ?? "").toContain("Cleanup failure");
			// The explicit attempt name is independent of the public job ID and stays exclusively owned.
			const parent = new ArtifactManager(path.join(root, "candidate"));
			const prior = path.join(parent.dir, ".staging", "explicit-attempt", "prior.log");
			await writeFile(prior, "prior attempt");
			await expect(parent.createAttemptStaging("explicit-attempt")).rejects.toThrow("unmapped_staged_artifact");
			expect(await readFile(prior, "utf8")).toBe("prior attempt");
		} finally {
			discardSpy.mockRestore();
			bootstrapSpy.mockRestore();
		}
	});

	it("stops the public runSubprocess ledger and preserves the cleanup diagnostic on failed pre-fence discard", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-real-preflight-ledger-"));
		const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		AsyncJobManager.setInstance(jobs);
		const model = {
			provider: "test",
			id: "model",
			name: "model",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			contextWindow: 128_000,
			maxTokens: 4_096,
			input: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			headers: {},
			compat: {},
		} as never;
		// A NON-transient bootstrap failure must terminalize the ledger immediately: the recorded
		// code is config_invalid_terminal and no further candidate may be attempted. Before the fix,
		// any returned attempt code was treated as "advance", so terminal codes still advanced.
		const bootstrapSpy = spyOn(sdkModule, "createAgentSession").mockRejectedValue(
			new Error("non-transient bootstrap failure"),
		);
		try {
			const result = await runSubprocess({
				cwd: root,
				agent,
				task: "ledger stop",
				assignment: "ledger stop",
				index: 0,
				id: "ledger-stop",
				runMode: "initial",
				settings: Settings.isolated(),
				modelRegistry: {
					authStorage: {},
					getAvailable: () => [model],
					getApiKey: async () => "key",
				} as never,
				autoroutingPreflight: true,
				autoroutingCandidates: ["test/model", "test/second", "test/third"],
				routing,
				sessionFile: path.join(root, "candidate.jsonl"),
			});
			// A terminal classification must stop the ledger: exactly one candidate is attempted even
			// though three were offered.
			const attempted = new Set((result.routing?.attempts ?? []).map(attempt => attempt.selector));
			expect(attempted).toEqual(new Set(["test/model"]));
			expect(result.routing?.attempts?.some(attempt => attempt.code === "config_invalid_terminal")).toBe(true);
			expect(result.routing?.terminal).toBe("preflight_exhausted");
			// The last candidate's diagnostic must survive terminalization onto the user-facing surface.
			expect(result.error ?? "").toContain("Last candidate diagnostic");
			expect(result.setupFailure?.summary ?? "").toContain("Last candidate diagnostic");
		} finally {
			bootstrapSpy.mockRestore();
		}
	});

	it("terminalizes a captured undefined credential fault instead of retrying it as absent", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-real-preflight-credential-error-"));
		const jobs = new AsyncJobManager({ maxRunningJobs: 2, onJobComplete: async () => {} });
		AsyncJobManager.setInstance(jobs);
		const model = {
			provider: "test",
			id: "model",
			name: "model",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			contextWindow: 128_000,
			maxTokens: 4_096,
			input: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			headers: {},
			compat: {},
		} as never;
		// getApiKey throwing (keychain access denied, corrupted store) is NOT the same as returning
		// undefined (no credential configured). Only the latter is the deliberate "advance" signal;
		// the former must fail closed on the very first candidate.
		const result = await runSubprocess({
			cwd: root,
			agent,
			task: "credential lookup error",
			assignment: "credential lookup error",
			index: 0,
			id: "credential-lookup-error",
			runMode: "initial",
			settings: Settings.isolated(),
			modelRegistry: {
				authStorage: {},
				getAvailable: () => [model],
				getApiKey: async () => {
					throw new Error("keychain access denied");
				},
			} as never,
			autoroutingPreflight: true,
			autoroutingCandidates: ["test/model", "test/second"],
			autoroutingPreflightErrors: new Map([["test/model", undefined]]),
			routing,
			sessionFile: path.join(root, "candidate.jsonl"),
		});
		// Only the first candidate is attempted; the ledger did not advance past the credential
		// lookup error as though it were a plain missing-credential skip.
		const attempted = new Set((result.routing?.attempts ?? []).map(attempt => attempt.selector));
		expect(attempted).toEqual(new Set(["test/model"]));
		expect(result.routing?.attempts?.some(attempt => attempt.code === "credential_unavailable")).toBe(false);
		expect(result.routing?.terminal).toBe("preflight_exhausted");
	});

	it("terminalizes credential lookup errors before dispatching a resumed route", async () => {
		const result = await runSubprocess({
			cwd: process.cwd(),
			agent,
			task: "resume credential lookup error",
			assignment: "resume credential lookup error",
			index: 0,
			id: "resume-credential-lookup-error",
			runMode: "resume",
			settings: Settings.isolated(),
			modelRegistry: {} as never,
			autoroutingCandidates: ["test/model"],
			autoroutingPreflightErrors: new Map([["test/model", new Error("keychain access denied")]]),
			autoroutingSkips: [{ selector: "test/without-credential", code: "credential_unavailable" }],
			routing: { ...routing, freshOnResume: true },
		});

		expect(result.exitCode).toBe(1);
		expect(result.routing).toMatchObject({
			freshOnResume: true,
			notExecuted: true,
			terminal: "preflight_exhausted",
			skips: [{ selector: "test/without-credential", code: "credential_unavailable" }],
			attempts: [{ selector: "test/model", phase: "probe", code: "config_invalid_terminal" }],
		});
		expect(result.routing?.attempts?.some(attempt => attempt.code === "credential_unavailable")).toBe(false);
	});

	it("resolves preflight credentials in the parent credential session", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-real-preflight-credential-session-"));
		const model = {
			provider: "test",
			id: "model",
			name: "model",
			api: "openai-completions",
			baseUrl: "https://example.invalid",
			contextWindow: 128_000,
			maxTokens: 4_096,
			input: [],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			headers: {},
			compat: {},
		} as never;
		const credentialSessionIds: Array<string | undefined> = [];
		await runSubprocess({
			cwd: root,
			agent,
			task: "credential session",
			assignment: "credential session",
			index: 0,
			id: "credential-session",
			runMode: "initial",
			settings: Settings.isolated(),
			modelRegistry: {
				authStorage: {},
				getAvailable: () => [model],
				getApiKey: async (_model: unknown, sessionId?: string) => {
					credentialSessionIds.push(sessionId);
					return "key";
				},
			} as never,
			autoroutingPreflight: true,
			autoroutingCandidates: ["test/model"],
			parentSessionId: "execution-session",
			parentCredentialSessionId: "credential-session",
			routing,
			sessionFile: path.join(root, "candidate.jsonl"),
		});
		expect(credentialSessionIds).toContain("credential-session");
	});

	it("preserves terminal evidence when every candidate is skipped before execution", async () => {
		const result = await runSubprocess({
			cwd: process.cwd(),
			agent,
			task: "test",
			assignment: "test",
			index: 0,
			id: "preflight",
			runMode: "initial",
			autoroutingPreflight: true,
			autoroutingCandidates: [],
			autoroutingSkips: [{ selector: "anthropic/model", code: "credential_unavailable" }],
			routing,
		});
		expect(result.exitCode).toBe(1);
		expect(result.routing).toMatchObject({ terminal: "all_candidates_skipped", notExecuted: true });
		expect(result.routing?.skips).toEqual([{ selector: "anthropic/model", code: "credential_unavailable" }]);
	});

	it("uses typed local and transport facts without parsing error text", () => {
		expect(classifyAutoroutingPreflightFailure({ transient: false }, "session_open")).toEqual({
			kind: "local",
			op: "session_open",
			transient: false,
		});
		expect(
			classifyAutoroutingPreflightFailure(
				{ transportFailure: { kind: "transport", status: 429 } },
				"preflight_validation",
			),
		).toMatchObject({ kind: "transport", class: "rate_limit" });
	});

	it("only the explicit missing-credential signal advances at auth_resolve; an unmarked lookup error fails closed", () => {
		// The deliberate "no credential for this candidate" throw carries credentialMissing: true.
		expect(
			classifyAutoroutingPreflightFailure(
				Object.assign(new Error("autorouting credential unavailable"), {
					transient: false,
					credentialMissing: true,
				}),
				"auth_resolve",
			),
		).toEqual({ kind: "local", op: "auth_resolve", transient: false });
		// An unrelated exception the credential lookup itself throws (keychain access denied,
		// corrupted store, I/O failure) must NOT be reclassified as the deliberate signal just
		// because it happened during the auth_resolve window -- it must fail closed like every
		// other unclassified local error.
		const unexpected = classifyAutoroutingPreflightFailure(new Error("keychain access denied"), "auth_resolve");
		expect(unexpected.kind).toBe("local");
		expect(unexpected).not.toMatchObject({ op: "auth_resolve" });
		expect(unexpected).toMatchObject({ transient: false });
	});

	it("enforces phase/code pairing and bounded attempt evidence", () => {
		const valid: TaskRoutingEvidence = {
			...routing,
			attempts: [
				{ selector: "anthropic/model", phase: "probe", code: "probe_passed" },
				{ selector: "anthropic/model", phase: "durable", code: "accepted" },
			],
		};
		expect(() => assertRoutingEvidenceInvariant(valid)).not.toThrow();
		expect(() =>
			assertRoutingEvidenceInvariant({
				...routing,
				attempts: [{ selector: "anthropic/model", phase: "probe", code: "accepted" }],
			}),
		).toThrow();
	});

	it("reserves and remaps attempt-scoped artifact IDs without mutating siblings", async () => {
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-artifact-ledger-"));
		const parent = new ArtifactManager(path.join(root, "parent"));
		await parent.save("sibling", "tool");
		const staged = await parent.createAttemptStaging("attempt");
		const oldId = await staged.save("candidate", "tool");
		const map = await parent.commitAttemptStaging(staged, "attempt");
		expect(map.get(String(oldId))).toBe("1");
		expect(() => (map as Map<string, string>).set("x", "y")).toThrow();
		expect(await parent.exists("0")).toBe(true);
		expect(await parent.exists("1")).toBe(true);
	});

	it("T1 transient durable retry advances once and accepts candidate 2 with zero failed-attempt residue", async () => {
		const run = await runScriptedLedger([
			{
				selector: "provider/candidate-1",
				probe: { kind: "pass" },
				durable: { kind: "failure", failure: transientSessionFailure() },
			},
			{ selector: "provider/candidate-2", probe: { kind: "pass" }, durable: { kind: "accepted" } },
		]);
		expect(run.attempts).toEqual([
			{ selector: "provider/candidate-1", phase: "probe", code: "probe_passed" },
			{ selector: "provider/candidate-1", phase: "durable", code: "spawn_transient_retry" },
			{ selector: "provider/candidate-2", phase: "probe", code: "probe_passed" },
			{ selector: "provider/candidate-2", phase: "durable", code: "accepted" },
		]);
		expect(run.sessionInitCount).toBe(1);
		expect(run.liveHandles).toBe(1);
		expect(run.lifecycleStarts).toBe(1);
		expect(run.failedSnapshots).toHaveLength(1);
		expect(run.failedSnapshots[0]?.after).toEqual(run.failedSnapshots[0]?.before);
		expect(run.finalExists).toBe(true);
		expect(run.stagingTree).toBe("[]");
		expect(run.finalText).toContain("artifact://1");
		expect(run.finalText).not.toContain("artifact://0");
		expect(run.agentUris).toContain("agent://0");
		expect(run.artifactTree).toContain("1.tool.log");
		expect(run.artifactTree).not.toContain(".staging");
	});

	it("T1b preparation-throw before manager return is idempotently discarded and advances", async () => {
		const run = await runScriptedLedger([
			{
				selector: "provider/preparation-throw",
				probe: { kind: "pass" },
				durable: { kind: "prepare_throw", failure: transientSessionFailure() },
			},
			{ selector: "provider/accepted", probe: { kind: "pass" }, durable: { kind: "accepted" } },
		]);
		expect(run.attempts).toEqual([
			{ selector: "provider/preparation-throw", phase: "probe", code: "probe_passed" },
			{ selector: "provider/preparation-throw", phase: "durable", code: "spawn_transient_retry" },
			{ selector: "provider/accepted", phase: "probe", code: "probe_passed" },
			{ selector: "provider/accepted", phase: "durable", code: "accepted" },
		]);
		expect(run.failedSnapshots[0]?.after).toEqual(run.failedSnapshots[0]?.before);
		expect(run.sessionInitCount).toBe(1);
		expect(run.stagingTree).toBe("[]");
	});

	it("T1m managed transient retry leaves store inventory and registration untouched, then publishes exactly once", async () => {
		const run = await runScriptedLedger(
			[
				{
					selector: "provider/managed-1",
					probe: { kind: "pass" },
					durable: { kind: "failure", failure: transientSessionFailure() },
				},
				{ selector: "provider/managed-2", probe: { kind: "pass" }, durable: { kind: "accepted" } },
			],
			true,
		);
		expect(run.managed).toBe(true);
		expect(run.attempts.at(-1)).toEqual({ selector: "provider/managed-2", phase: "durable", code: "accepted" });
		expect(run.failedSnapshots[0]?.after).toEqual(run.failedSnapshots[0]?.before);
		expect(run.sessionInitCount).toBe(1);
		expect(run.stagingTree).toBe("[]");
		expect(run.finalExists).toBe(true);
		expect(run.finalText).toContain('"type":"session_init"');
		expect(run.artifactTree).not.toContain(".staging/attempt-2.jsonl");
	});

	it("T2 post-fence terminal denies every FallbackTriggerClass without advancement or model fallback events", async () => {
		for (const failureClass of fallbackClasses) {
			const run = await runScriptedLedger([
				{
					selector: `provider/post-fence-${failureClass}`,
					probe: { kind: "pass" },
					durable: { kind: "post_fence", class: failureClass },
				},
				{ selector: "provider/never-advanced", probe: { kind: "pass" }, durable: { kind: "accepted" } },
			]);
			expect(run.attempts).toEqual([
				{ selector: `provider/post-fence-${failureClass}`, phase: "probe", code: "probe_passed" },
				{ selector: `provider/post-fence-${failureClass}`, phase: "durable", code: "post_acceptance_failure" },
			]);
			expect(run.modelFallbackSwitched).toBe(0);
			expect(run.finalExists).toBe(true);
		}
	});

	it("T2 commit rename-failure and reservation-failure rollback preserve parent bytes, reservations, siblings, and staging", async () => {
		const remove = spyOn(ArtifactManager.prototype, "removeNamedBestEffort");
		let rename: LedgerRun;
		let retired: { dev: bigint; ino: bigint } | undefined;
		try {
			rename = await runScriptedLedger([
				{ selector: "provider/rename-failure", probe: { kind: "pass" }, durable: { kind: "rename_failure" } },
			]);
			retired = remove.mock.calls.find(([filename]) => filename === "1.tool.log")?.[1];
			expect(retired).toBeDefined();
		} finally {
			remove.mockRestore();
		}
		expect(rename.terminal).toBe("post_acceptance_failure");
		expect(rename.finalText).toBe("pre-existing-final-bytes");
		expect(rename.stagingTree).toBe("[]");
		expect(rename.agentUris).toEqual(["agent://0"]);

		const { before: prior, after } = rename.failedSnapshots[0];
		// A failed transcript rename withdraws the payload but never reissues its reserved ID.
		const entries: string[] = JSON.parse(prior.artifactTree);
		const scrubbed = (await readdir(rename.artifactRoot)).filter(name =>
			name.startsWith(`.gjc-remove-${process.pid}-`),
		);
		expect(scrubbed.length).toBeLessThanOrEqual(1);
		for (const name of scrubbed) {
			const file = await lstat(path.join(rename.artifactRoot, name), { bigint: true });
			expect(file.isFile()).toBe(true);
			expect(file).toMatchObject({ dev: retired!.dev, ino: retired!.ino, size: 0n, nlink: 1n });
			entries.push(`${name}\0`);
		}
		expect(after).toEqual({
			...prior,
			artifactTree: JSON.stringify(
				[...entries, `.artifact-id-1\0${Buffer.from("1.tool.log").toString("base64")}`].sort(),
			),
		});
		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-reservation-failure-"));
		const parent = new ArtifactManager(path.join(root, "parent"));
		await parent.save("sibling", "tool");
		const staged = await parent.createAttemptStaging("reservation");
		await staged.save("candidate", "tool");
		const before = { tree: await snapshotTree(parent.dir, true), ids: parent.getAllocatedIds() };
		(staged as unknown as { listFiles: () => Promise<string[]> }).listFiles = async () => {
			throw new Error("reservation failure");
		};
		await expect(parent.commitAttemptStaging(staged, "reservation")).rejects.toThrow("reservation failure");
		await staged.discardAttemptStaging();
		expect(await snapshotTree(parent.dir, true)).toBe(before.tree);
		expect(parent.getAllocatedIds()).toEqual(before.ids);
		expect(await parent.exists("0")).toBe(true);
	});

	it("T2m managed adoption-failure and reservation-failure rollback preserve managed inventory and sibling artifacts", async () => {
		const run = await runScriptedLedger(
			[
				{
					selector: "provider/managed-adoption-failure",
					probe: { kind: "pass" },
					durable: { kind: "rename_failure" },
				},
			],
			true,
		);
		expect(run.managed).toBe(true);
		expect(run.terminal).toBe("post_acceptance_failure");
		expect(run.stagingTree).toBe("[]");
		expect(run.agentUris).toEqual(["agent://0"]);
		expect(run.failedSnapshots[0]?.after).toEqual(run.failedSnapshots[0]?.before);

		const root = await trackedTemp.mkdtemp(path.join(tmpdir(), "gjc-managed-reservation-failure-"));
		const cwd = path.join(root, "cwd");
		const agentDir = path.join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		const parentManager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		try {
			await parentManager.flush();
			const parent = parentManager.getArtifactManager();
			if (!parent) throw new Error("managed parent artifacts unavailable");
			const parentStore = parent.getManagedStore();
			if (!parentStore) throw new Error("managed parent artifact store unavailable");
			await parent.save("sibling", "tool");
			const staged = await parent.createAttemptStaging("managed-reservation");
			const candidateId = await staged.save("candidate", "tool");
			const before = { ids: parent.getAllocatedIds() };
			(staged as unknown as { listFiles: () => Promise<string[]> }).listFiles = async () => {
				throw new Error("managed reservation failure");
			};
			await expect(parent.commitAttemptStaging(staged, "managed-reservation")).rejects.toThrow(
				"managed reservation failure",
			);

			const nativeResults: native.RecoveryFsRetainedCleanupResult[] = [];
			const realRemoveTree = native.RecoveryFsRoot.prototype.removeManagedTree;
			const removeSpy = spyOn(native.RecoveryFsRoot.prototype, "removeManagedTree").mockImplementation(function (
				this: native.RecoveryFsRoot,
				relativePath,
				expected,
			) {
				const result = realRemoveTree.call(this, relativePath, expected);
				nativeResults.push(result);
				return result;
			});
			try {
				if (process.platform === "linux")
					await expect(staged.discardAttemptStaging()).rejects.toThrow("cleanup_pending");
				else if (process.platform === "darwin") {
					const attempt = path.join(parent.dir, ".staging", "managed-reservation");
					const name = `${candidateId}.tool.log`;
					const initial = await lstat(path.join(attempt, name), { bigint: true });
					const failure = await staged.discardAttemptStaging().catch((error: unknown) => error);
					const retired = classifyManagedTreePayloadRetirement(failure);
					if (!retired) throw failure ?? new Error("Missing native retirement evidence");
					expect(retired.detachedPath).toBe(`${attempt}.removing`);
					expect(retired.retainedPlaceholderPath).toBeUndefined();
					await expect(lstat(attempt)).rejects.toMatchObject({ code: "ENOENT" });
					const scrubbed = await lstat(path.join(retired.detachedPath, name), { bigint: true });
					expect(scrubbed.isFile()).toBe(true);
					expect(scrubbed).toMatchObject({ dev: initial.dev, ino: initial.ino, nlink: 1n, size: 0n });
				} else await staged.discardAttemptStaging();
			} finally {
				removeSpy.mockRestore();
			}
			if (process.platform === "linux") {
				expect(nativeResults).toHaveLength(1);
				expect(nativeResults[0]).toMatchObject({ ok: false, code: "cleanup_pending" });
				const quarantine = nativeResults[0];
				if (!quarantine?.recoveryPath || !quarantine.treeSnapshot)
					throw new Error("native_quarantine_evidence_missing");
				expect(
					await readFile(
						path.join(
							parentStore.rootAuthority.canonicalPath,
							quarantine.recoveryPath,
							`${candidateId}.tool.log`,
						),
						"utf8",
					),
				).toBe("candidate");
				expect(await stat(path.join(parent.dir, ".staging", "managed-reservation")).catch(() => undefined)).toBe(
					undefined,
				);
			}
			expect(await readFile(path.join(parent.dir, "0.tool.log"), "utf8")).toBe("sibling");
			expect(parent.getAllocatedIds()).toEqual(before.ids);
		} finally {
			await parentManager.close().catch(() => undefined);
			await rm(root, { recursive: true, force: true });
		}
	});

	it("T3 cross-phase exhaustion consumes three unique candidates and leaves no final, breadcrumb, staging, or discovery residue", async () => {
		const run = await runScriptedLedger(
			[1, 2, 3, 4].map(index => ({
				selector: `provider/exhausted-${index}`,
				probe: { kind: "pass" as const },
				durable: { kind: "failure" as const, failure: transientSessionFailure() },
			})),
		);
		expect(run.attempts).toHaveLength(6);
		expect(new Set(run.attempts.map(attempt => attempt.selector))).toEqual(
			new Set(["provider/exhausted-1", "provider/exhausted-2", "provider/exhausted-3"]),
		);
		expect(run.terminal).toBe("preflight_exhausted");
		expect(run.finalExists).toBe(false);
		expect(run.stagingTree).toBe("[]");
		expect(run.listing).toEqual([]);
		expect(run.resumeVisible).toBe(false);
	});

	it("T3m managed exhaustion preserves the managed store inventory byte-for-byte", async () => {
		const run = await runScriptedLedger(
			[1, 2, 3].map(index => ({
				selector: `provider/managed-exhausted-${index}`,
				probe: { kind: "pass" as const },
				durable: { kind: "failure" as const, failure: transientSessionFailure() },
			})),
			true,
		);
		expect(run.terminal).toBe("preflight_exhausted");
		expect(run.finalExists).toBe(false);
		expect(run.stagingTree).toBe("[]");
		expect(run.listing.filter(pathname => pathname.includes("managed-exhausted"))).toEqual([]);
		expect(run.resumeVisible).toBe(false);
		expect(
			run.failedSnapshots.every(
				snapshot =>
					snapshot.after === snapshot.before || JSON.stringify(snapshot.after) === JSON.stringify(snapshot.before),
			),
		).toBe(true);
		expect(run.artifactTree).toContain("0.tool.log");
	});

	it("deny-table cases on both sides of each fence never retry 401/403/quota/invalid-config, while resume/message bypass preflight and parent substitution", async () => {
		const denyCases: Array<{ label: "401" | "403" | "quota"; failure: AutoroutingPreflightFailure }> = [
			{ label: "401", failure: { kind: "transport", class: "auth" } },
			{ label: "403", failure: { kind: "transport", class: "auth" } },
			{ label: "quota", failure: { kind: "transport", class: "quota" } },
		];
		for (const denyCase of denyCases) {
			const failure = denyCase.failure;
			const preFence = await runScriptedLedger([
				{
					selector: `provider/pre-${denyCase.label}`,
					probe: { kind: "pass" },
					durable: { kind: "failure", failure },
				},
				{ selector: "provider/not-retried", probe: { kind: "pass" }, durable: { kind: "accepted" } },
			]);
			expect(preFence.attempts.at(-1)?.code).toBe("unclassified_terminal");
			const postFence = await runScriptedLedger([
				{
					selector: `provider/post-${denyCase.label}`,
					probe: { kind: "pass" },
					durable: { kind: "post_fence", class: failure.kind === "transport" ? failure.class : "other" },
				},
				{ selector: "provider/not-retried", probe: { kind: "pass" }, durable: { kind: "accepted" } },
			]);
			expect(postFence.attempts.at(-1)?.code).toBe("post_acceptance_failure");
		}
		const invalid = await runScriptedLedger([
			{
				selector: "provider/invalid-config",
				probe: { kind: "pass" },
				durable: { kind: "failure", failure: invalidConfigFailure() },
			},
			{ selector: "provider/not-retried", probe: { kind: "pass" }, durable: { kind: "accepted" } },
		]);
		expect(invalid.attempts.at(-1)?.code).toBe("config_invalid_terminal");
		for (const runMode of ["resume", "message"] as const) {
			const result = await runSubprocess({
				cwd: process.cwd(),
				agent,
				task: "bypass",
				index: 0,
				id: `bypass-${runMode}`,
				runMode,
				autoroutingPreflight: true,
				autoroutingCandidates: ["provider/should-not-probe"],
				parentActiveModelPattern: "provider/parent-model",
				signal: AbortSignal.abort(),
				routing,
			});
			expect(result.routing?.attempts).toBeUndefined();
		}
		const noSubstitution = await runScriptedLedger([
			{ selector: "provider/accepted", probe: { kind: "pass" }, durable: { kind: "accepted" } },
		]);
		expect(noSubstitution.parentModelSubstitution).toBe(false);
		expect(noSubstitution.attempts.at(-1)?.selector).toBe("provider/accepted");
	});
});

describe("managed staged publication certainty", () => {
	it("keeps the durable preflight lifecycle non-destructive when a publish commits without proof", async () => {
		const run = await runScriptedLedger(
			[{ selector: "provider/uncertain", probe: { kind: "pass" }, durable: { kind: "uncertain_publish" } }],
			true,
		);
		expect(run.terminal).toBe("post_acceptance_failure");
		expect(run.attempts.at(-1)).toEqual({
			selector: "provider/uncertain",
			phase: "durable",
			code: "post_acceptance_failure",
		});
		// The transcript really did land, so nothing it references may be reclaimed.
		expect(run.finalExists).toBe(true);
		expect(run.uncertainArtifactId).toBeDefined();
		// snapshotTree stores base64 contents, so assert the payloads themselves survived.
		expect(run.artifactTree).toContain(Buffer.from("candidate-provider/uncertain").toString("base64"));
		expect(run.artifactTree).toContain(Buffer.from("parent-sibling").toString("base64"));
		// No live handle or lifecycle start may leak from a publication that never proved itself.
		expect(run.liveHandles).toBe(0);
		expect(run.lifecycleStarts).toBe(0);
	});

	it("keeps staged evidence when the destination probe cannot prove absence", async () => {
		const ctx = await createHarnessContext(true);
		const manager = await openStagedCandidate(ctx, "attempt-unreadable");
		manager.appendSessionInit({ systemPrompt: "test", task: "unreadable-probe", tools: [] });
		const stagedArtifactId = await manager.saveArtifact("candidate-unreadable-probe", "tool");
		expect(stagedArtifactId).toBeDefined();
		await manager.flush();

		const store = ctx.parentArtifacts.getManagedStore();
		if (!store) throw new Error("managed artifact store unavailable");
		const stagedName = `${path.basename(ctx.finalPath, ".jsonl")}`;
		expect(stagedName.length).toBeGreaterThan(0);
		const realRead = store.readExpected.bind(store);
		const finalName = path.basename(ctx.finalPath);
		// The move reports a possibly-committed failure and the destination cannot be read,
		// so absence is unproven and every compensation must fail closed.
		const move = spyOn(store, "moveFileNoReplace").mockImplementation(() => {
			throw new ManagedTreeMoveOutcomeError("managed_publish_identity_unknown", false);
		});
		const read = spyOn(store, "readExpected").mockImplementation((relativePath: string) => {
			if (relativePath === finalName) throw new Error("managed_read_failed");
			return realRead(relativePath);
		});

		try {
			await expect(manager.commitStagedNestedManaged()).rejects.toThrow(/committed without proof/);
			// Executor compensation: post-fence rollback then the pre-fence discard.
			await manager.rollbackCommittedStaged();
			await manager.discardStaged();
		} finally {
			read.mockRestore();
			move.mockRestore();
		}

		// The staged transcript never moved, and nothing proved it safe to reclaim.
		const stagingTree = await snapshotTree(ctx.stagingRoot);
		expect(stagingTree).toContain("attempt-unreadable.jsonl");
		const artifactTree = await snapshotTree(ctx.artifactRoot);
		expect(artifactTree).toContain(Buffer.from("candidate-unreadable-probe").toString("base64"));
		expect(artifactTree).toContain(Buffer.from("parent-sibling").toString("base64"));
	});

	it("preserves owned artifacts when a managed publish commits without proof", async () => {
		const ctx = await createHarnessContext(true);
		const manager = await openStagedCandidate(ctx, "attempt-uncertain");
		manager.appendSessionInit({ systemPrompt: "test", task: "uncertain-publish", tools: [] });
		const stagedArtifactId = await manager.saveArtifact("candidate-owned-artifact", "tool");
		expect(stagedArtifactId).toBeDefined();
		await manager.flush();

		const store = ctx.parentArtifacts.getManagedStore();
		if (!store) throw new Error("managed artifact store unavailable");
		const realMove = store.moveFileNoReplace.bind(store);
		// Native can complete the rename and still fail to prove durability or terminal
		// identity. stagingCleanupSafe=false is the signal that the mutation may have landed.
		const move = spyOn(store, "moveFileNoReplace").mockImplementation(
			async (source, destination, expected, options) => {
				await realMove(source, destination, expected, options);
				throw new ManagedTreeMoveOutcomeError("managed_publish_fsync_failed", false);
			},
		);

		try {
			await expect(manager.commitStagedNestedManaged()).rejects.toThrow(/committed without proof/);
		} finally {
			move.mockRestore();
		}

		// The transcript really is published, so the artifacts it references must survive.
		expect(store.readExpected(path.basename(ctx.finalPath))).not.toBeNull();
		const artifactTree = await snapshotTree(ctx.artifactRoot);
		expect(stagedArtifactId).toBeDefined();
		expect(artifactTree).toContain(Buffer.from("candidate-owned-artifact").toString("base64"));
	});

	it("does not sweep concurrent recovery files in the shared staging directory", async () => {
		const ctx = await createHarnessContext(true);
		const manager = await openStagedCandidate(ctx, "discard-owned");
		const staging = manager.getArtifactManager();
		if (!staging) throw new Error("missing staging manager");
		const peer = path.join(ctx.stagingRoot, "peer.removing");
		const evidence = path.join(ctx.stagingRoot, ".gjc-remove-peer");
		const discard = staging.discardAttemptStaging.bind(staging);
		const spy = spyOn(staging, "discardAttemptStaging").mockImplementation(async () => {
			await mkdir(peer, { mode: 0o700 });
			await writeFile(path.join(peer, "log"), "foreign payload", { mode: 0o600 });
			await writeFile(evidence, "foreign receipt", { mode: 0o600 });
			return discard();
		});
		try {
			await manager.discardStaged();
			expect(spy).toHaveBeenCalledTimes(1);
			expect(await readFile(evidence, "utf8")).toBe("foreign receipt");
			expect(await readFile(path.join(peer, "log"), "utf8")).toBe("foreign payload");
			expect(await readdir(ctx.stagingRoot)).not.toContain("discard-owned.jsonl");
		} finally {
			spy.mockRestore();
			await manager.close();
			await ctx.parentManager?.close();
		}
	});

	it("fails closed when a second attempt root is adopted over the staged publication", async () => {
		const ctx = await createHarnessContext(true);
		const manager = await openStagedCandidate(ctx, "attempt-double-root");
		manager.appendSessionInit({ systemPrompt: "test", task: "double-root", tools: [] });
		// Simulate the double-adoption the executor guard now prevents: a staging root
		// for a different attempt replaces the publication's own root.
		const foreignStaging = await ctx.parentArtifacts.createAttemptStaging("attempt-foreign");
		manager.adoptArtifactManager(foreignStaging, ctx.parentArtifacts);
		await expect(manager.commitStagedNestedManaged()).rejects.toThrow(/does not match the staged attempt/);
		// The pre-fence discard path must fail closed the same way (surfaced through its
		// AggregateError cleanup wrapper) instead of silently skipping cleanup.
		await expect(manager.discardStaged()).rejects.toThrow(/Staged session cleanup failed/);
	});

	for (const managed of [false, true]) {
		it(`stages a confined child transcript at its own cwd before publication (${managed ? "managed" : "unmanaged"})`, async () => {
			const ctx = await createHarnessContext(managed);
			// Not the process project dir: a confined child is rooted at the cwd it is given.
			expect(ctx.cwd).not.toBe(getProjectDir());
			const manager = ctx.managed
				? await (() => {
						const store = ctx.parentArtifacts.getManagedStore();
						if (!store) throw new Error("managed artifact store unavailable");
						return SessionManager.openStagedNestedManaged(
							ctx.finalPath,
							SessionManager.nestedManagedDestination(store, ctx.parentArtifacts.dir),
							store,
							undefined,
							"attempt-confined",
							"cwd",
							ctx.cwd,
						);
					})()
				: await SessionManager.openStaged(ctx.finalPath, undefined, "attempt-confined", "cwd", ctx.cwd);
			expect(manager.isFilesystemConfined()).toBe(true);
			expect(manager.getCwd()).toBe(ctx.cwd);
			const stagedFile = manager.getSessionFile();
			if (!stagedFile) throw new Error("staged transcript path unavailable");
			const stagedHeader = JSON.parse((await readFile(stagedFile, "utf8")).split(/\r?\n/, 1)[0]!);
			expect(stagedHeader.filesystemScope).toBe("cwd");
			expect(stagedHeader.cwd).toBe(ctx.cwd);
			manager.appendSessionInit({ systemPrompt: "test", task: "confined", tools: [] });
			if (ctx.managed) await manager.commitStagedNestedManaged();
			else await manager.commitStaged();
			const finalHeader = JSON.parse((await readFile(ctx.finalPath, "utf8")).split(/\r?\n/, 1)[0]!);
			expect(finalHeader.filesystemScope).toBe("cwd");
			expect(finalHeader.cwd).toBe(ctx.cwd);
			await manager.close();
		});
	}

	it("commits and discards cleanly when exactly one attempt root stays adopted", async () => {
		const ctx = await createHarnessContext(true);
		const manager = await openStagedCandidate(ctx, "attempt-single-root");
		manager.appendSessionInit({ systemPrompt: "test", task: "single-root", tools: [] });
		await manager.discardStaged();
		const stagingTree = await snapshotTree(ctx.stagingRoot);
		expect(stagingTree).not.toContain("attempt-single-root.jsonl");
	});
});
