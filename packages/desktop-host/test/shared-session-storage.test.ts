import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import type { AssistantMessage, Model } from "@gajae-code/ai/core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import * as sdk from "@gajae-code/coding-agent/sdk";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	captureSessionView,
	createAgentSession,
	getSessionMessageEntryId,
	restoreSessionView,
	type SdkSessionView,
} from "@gajae-code/coding-agent/sdk";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { CronTool, clearOwnerSchedules } from "@gajae-code/coding-agent/tools/cron";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { DesktopHost } from "../src/host";
import {
	type DesktopFrame,
	type DesktopHistory,
	type DesktopProject,
	type DesktopReleaseResult,
	type DesktopRequest,
	type DesktopSession,
	parseRequest,
} from "../src/protocol";
import { backgroundJob } from "./background-job";

let environment: NodeJS.ProcessEnv;
let previousAgentDir: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
	environment = { ...process.env };
	previousAgentDir = getAgentDir();
	process.env.GJC_DESKTOP_ISOLATED = "1";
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

async function fixture(model?: Model) {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-shared-store-")));
	const dataDir = path.join(directory, "app");
	const agentDir = path.join(dataDir, "agent");
	const projectDir = path.join(directory, "project");
	await fs.mkdir(projectDir);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	process.env.GJC_CODING_AGENT_DIR = agentDir;
	setAgentDir(agentDir);
	await setModelPresetRegistryDisabled({ agentDir, disabled: true });
	const frames: DesktopFrame[] = [];
	const created: CreateAgentSessionResult[] = [];
	const managers: SessionManager[] = [];
	let openHold: { entered: () => void; release: Promise<void> } | undefined;
	let writeHold: { entered: () => void; release: Promise<void> } | undefined;
	const createSession = async (options: CreateAgentSessionOptions) => {
		const hold = openHold;
		openHold = undefined;
		if (hold) {
			hold.entered();
			await hold.release;
		}
		const result = await createAgentSession(
			Object.assign(options, {
				extensions: [],
				...(model
					? {
							model,
							systemPrompt: ["Test"],
							toolNames: [],
							skills: [],
							rules: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMcpAutoload: false,
							enableLsp: false,
							skipPythonPreflight: true,
							deferOptionalModelRefresh: true,
						}
					: {}),
			} satisfies typeof options),
		);
		if (model) {
			result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
			result.session.settings.set("compaction.enabled", false);
			result.session.settings.set("retry.enabled", false);
			result.session.settings.set("async.enabled", false);
		}
		created.push(result);
		const write = writeHold;
		writeHold = undefined;
		if (write) {
			// The first write puts the transcript on disk before the catalog row is tied to it.
			const manager = result.session.sessionManager;
			const ensureOnDisk = manager.ensureOnDisk.bind(manager);
			manager.ensureOnDisk = async () => {
				manager.ensureOnDisk = ensureOnDisk;
				await ensureOnDisk();
				write.entered();
				await write.release;
			};
		}
		return result;
	};
	const createHost = () => new DesktopHost({ dataDir, emit: frame => frames.push(frame), createSession });
	let host = createHost();
	await host.initialize();
	cleanups.push(async () => {
		await host.close();
		await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
		for (const manager of managers) await manager.close();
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
	return {
		call,
		created,
		dataDir,
		agentDir,
		projectDir,
		snapshot: () => host.snapshot(),
		frames,
		/** Waits for the workspace refresh a bootstrap started in the background. */
		refreshed: () => host.workspacesRefreshed(),
		restart: async (expectedCloseFailure?: string, count = 1) => {
			if (expectedCloseFailure)
				await expect(host.close()).rejects.toMatchObject({
					errors: Array.from({ length: count }, () =>
						expect.objectContaining({ message: expect.stringContaining(expectedCloseFailure) }),
					),
				});
			else await host.close();
			await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
			host = createHost();
			await host.initialize();
		},
		close: () => host.close(),
		track: (manager: SessionManager) => {
			managers.push(manager);
			return manager;
		},
		/** Holds the next created session right after its transcript first reaches the disk. */
		holdNextWrite: () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			writeHold = { entered: () => entered.resolve(), release: release.promise };
			return { entered: entered.promise, release: () => release.resolve() };
		},
		/** Holds the next SDK session the Host opens until `release` is called. */
		holdOpen: () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			openHold = { entered: () => entered.resolve(), release: release.promise };
			return { entered: entered.promise, release: () => release.resolve() };
		},
	};
}

interface SharedCatalog {
	version: 1;
	projects: DesktopProject[];
	sessions: Array<{
		id: string;
		projectId: string;
		title: string;
		starred: boolean;
		file: string;
		scope: "desktop" | "managed";
		sessionId: string;
		createdAt?: number;
		lastActivityAt?: number;
		view?: SdkSessionView;
		viewTail?: string | null;
		disconnected?: true;
	}>;
	released?: string[];
	pendingDeletes?: Array<{ id: string }>;
	pendingBranches?: Array<{
		projectId: string;
		sourceId?: string;
		scope: "desktop" | "managed";
		file?: string;
		sessionId: string;
	}>;
}

async function readCatalog(dataDir: string): Promise<SharedCatalog> {
	return Bun.file(path.join(dataDir, "catalog.json")).json();
}

async function jsonlFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		});
		for (const entry of entries) {
			const full = path.join(directory, entry.name);
			if (entry.isDirectory()) await walk(full);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
		}
	};
	await walk(root);
	return files.sort();
}

async function controlledFixture(handler?: (signal?: AbortSignal) => Promise<void>) {
	process.env.GJC_NO_TITLE = "1";
	const api = `desktop-exact-view-${crypto.randomUUID()}`;
	const model = createMockModel({
		provider: "desktop-exact-view-fixture",
		handler: async (_context, options) => {
			await handler?.(options?.signal);
			// A call stopped while held ends as aborted, as a provider would.
			return { content: ["controlled answer"], ...(options?.signal?.aborted ? { delayMs: 1 } : {}) };
		},
	});
	Object.defineProperty(model, "api", { value: api });
	registerCustomApi(api, model.stream, api);
	cleanups.push(async () => unregisterCustomApis(api));
	const h = await fixture(model);
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const sdk = () => {
		const current = h.created.at(-1)?.session;
		if (!current) throw new Error("Missing real SDK session");
		return current;
	};
	const lastUser = () => {
		const message = sdk().messages.findLast(message => message.role === "user");
		const entryId = message && getSessionMessageEntryId(message);
		if (!entryId) throw new Error("Missing persisted prompt entry");
		return entryId;
	};
	return { ...h, project, session, sdk, model, lastUser };
}

/** The terminal's own resume path, used here as the other surface of the shared store. */
async function resumeAsTerminal(file: string, cwd: string, agentDir: string) {
	return SessionManager.open(file, SessionManager.managedDestination(cwd, agentDir));
}

/** One complete turn written by the terminal: its prompt and a finished answer. */
async function continueInTerminal(
	file: string,
	cwd: string,
	agentDir: string,
	track: (manager: SessionManager) => SessionManager,
) {
	const terminal = track(await resumeAsTerminal(file, cwd, agentDir));
	const prompt = terminal.appendMessage({
		role: "user",
		content: [{ type: "text", text: "continued in the terminal" }],
		timestamp: Date.now(),
	});
	const answer: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "answered in the terminal" }],
		api: "openai-completions",
		provider: "terminal-fixture",
		model: "terminal-model",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const tail = terminal.appendMessage(answer);
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	return { prompt, tail };
}

test("exact old, revised and continued views survive fresh host and SDK owners without provider calls", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "original prompt" });
	const original = h.lastUser();
	await h.call("prompt", { sessionId, text: "original continuation" });
	const oldView = captureSessionView(h.sdk());
	await h.call("prompt", { sessionId, editEntryId: original, text: "revised prompt" });
	const revised = h.lastUser();
	const revisedView = captureSessionView(h.sdk());
	await h.call("prompt", { sessionId, text: "revised continuation" });
	await h.call("session.rename", { sessionId, title: "Kept title" });
	await h.call("session.star", { sessionId, starred: true });
	const continuedView = captureSessionView(h.sdk());
	const catalogBefore = await readCatalog(h.dataDir);
	const rowBefore = catalogBefore.sessions[0]!;
	const transcript = h.sdk().sessionFile!;
	const bytes = await Bun.file(transcript).text();
	const calls = h.model.calls.length;

	// The old branch is not the last physical branch in the JSONL file.
	await h.call("session.revision", { sessionId, entryId: original });
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(oldView);
	const retired = h.sdk();
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(retired.isDisposed).toBe(true);
	expect(h.sdk()).not.toBe(retired);
	expect(captureSessionView(h.sdk())).toEqual(oldView);
	const oldHistory = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(JSON.stringify(oldHistory.messages)).toContain("original continuation");
	expect(JSON.stringify(oldHistory.messages)).not.toContain("revised prompt");
	expect(h.model.calls).toHaveLength(calls);

	await h.call("session.revision", { sessionId, entryId: revised });
	expect(captureSessionView(h.sdk())).toEqual(continuedView);
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(continuedView);
	const continuedHistory = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(JSON.stringify(continuedHistory.messages)).toContain("revised continuation");
	expect(JSON.stringify(continuedHistory.messages)).not.toContain("original continuation");
	expect(h.model.calls).toHaveLength(calls);

	// Ordinary app continuation must replace, not keep pinning, the restored cursor.
	await h.call("prompt", { sessionId, text: "new settled continuation" });
	const latest = captureSessionView(h.sdk());
	expect(latest).not.toEqual(continuedView);
	expect(latest).not.toEqual(revisedView);
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(latest);
	const settledAt = (await fs.stat(transcript)).mtime.getTime();
	expect(h.snapshot().sessions[0]?.lastActivityAt).toBe(settledAt);
	const callsAfterContinuation = h.model.calls.length;
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(latest);
	expect(h.model.calls).toHaveLength(callsAfterContinuation);
	const row = (await readCatalog(h.dataDir)).sessions[0]!;
	expect(rowBefore.lastActivityAt).toBeNumber();
	expect(row.lastActivityAt).toBeGreaterThan(rowBefore.lastActivityAt!);
	expect(row.lastActivityAt).toBe(settledAt);
	expect({ ...row, view: undefined, viewTail: undefined }).toEqual({
		...rowBefore,
		lastActivityAt: row.lastActivityAt,
		view: undefined,
		viewTail: undefined,
	});
	expect(row.id).toBe(sessionId);
	expect(row.sessionId).toBe(oldView.sessionId);
	expect((await Bun.file(transcript).text()).startsWith(bytes)).toBe(true);
	expect(h.snapshot().sessions.map(item => item.id)).toEqual([sessionId]);
	// The file's first test: it also pays the SDK's first-use loading, on top of five turns and three restarts.
}, 30_000);

test("a busy continuation cannot overwrite the saved selection and its settled ACK advances it", async () => {
	let block = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await controlledFixture(async () => {
		if (!block) return;
		entered.resolve();
		await release.promise;
	});
	cleanups.push(async () => release.resolve());
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "selected before pending run" });
	const selected = captureSessionView(h.sdk());
	block = true;
	const pending = h.call("prompt", { sessionId, text: "not settled yet" });
	try {
		await entered.promise;
		expect(h.sdk().isStreaming).toBe(true);
		expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(selected);
		await h.call("session.select", { sessionId });
		expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(selected);
	} finally {
		release.resolve();
		await pending;
	}
	const settled = captureSessionView(h.sdk());
	expect(settled).not.toEqual(selected);
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(settled);
	const calls = h.model.calls.length;
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(settled);
	expect(h.model.calls).toHaveLength(calls);
});

test("settled public SDK appends are captured during host teardown", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first app turn" });
	await h.sdk().prompt("settled append before shutdown");
	await h.sdk().waitForIdle();
	const expected = captureSessionView(h.sdk());
	const calls = h.model.calls.length;
	await h.close();
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(expected);
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(expected);
	expect(h.model.calls).toHaveLength(calls);
});

test("an exact revised answer without a continuation survives recreation", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "before edit" });
	const original = h.lastUser();
	await h.call("prompt", { sessionId, editEntryId: original, text: "after edit" });
	const revised = captureSessionView(h.sdk());
	const bytes = await Bun.file(h.sdk().sessionFile!).text();
	const calls = h.model.calls.length;
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(revised);
	expect(h.model.calls).toHaveLength(calls);
	expect(await Bun.file(h.sdk().sessionFile!).text()).toBe(bytes);
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(JSON.stringify(history.messages)).toContain("after edit");
	expect(JSON.stringify(history.messages)).not.toContain("before edit");
});

test("a tracked null root remains exact instead of reopening the latest answer", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "retained but not viewed" });
	const root = { sessionId: h.sdk().sessionId, leafEntryId: null };
	await restoreSessionView(h.sdk(), root);
	await h.call("session.star", { sessionId, starred: true });
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(root);
	const bytes = await Bun.file(h.sdk().sessionFile!).text();
	const calls = h.model.calls.length;
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(root);
	expect(await h.call<DesktopHistory>("history.get", { sessionId })).toMatchObject({ total: 0 });
	expect(await Bun.file(h.sdk().sessionFile!).text()).toBe(bytes);
	expect(h.model.calls).toHaveLength(calls);
});

test("missing and foreign exact-view targets fail without publishing latest or changing saved intent", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first transcript" });
	const firstSdk = h.sdk();
	const firstView = captureSessionView(firstSdk);
	const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
	await h.call("prompt", { sessionId: other.id, text: "foreign transcript" });
	const foreign = captureSessionView(h.sdk());
	await h.close();
	const catalog = await readCatalog(h.dataDir);
	const row = catalog.sessions.find(item => item.id === sessionId)!;
	const transcript = firstSdk.sessionFile!;
	const bytes = await Bun.file(transcript).text();
	const calls = h.model.calls.length;
	for (const leafEntryId of ["missing-entry", foreign.leafEntryId]) {
		row.view = { ...firstView, leafEntryId };
		await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify(catalog));
		await h.restart();
		await expect(h.call("session.select", { sessionId })).rejects.toThrow();
		const failed = h.created.at(-1)!.session;
		await failed.awaitDisposeCompletion();
		expect(failed.isDisposed).toBe(true);
		expect((await readCatalog(h.dataDir)).sessions.find(item => item.id === sessionId)?.view).toEqual(row.view);
		expect(h.snapshot().sessions.find(item => item.id === sessionId)?.messages).toEqual([]);
		expect(await Bun.file(transcript).text()).toBe(bytes);
		expect(h.model.calls).toHaveLength(calls);
		await h.close();
	}
});

test("persisted view shape and catalog or actual SDK identity mismatches are rejected", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "identity stays exact" });
	await h.close();
	const catalog = await readCatalog(h.dataDir);
	const row = catalog.sessions[0]!;
	const saved = row.view!;
	const calls = h.model.calls.length;
	for (const view of [
		{ sessionId: saved.sessionId },
		{ ...saved, leafEntryId: 17 },
		{ ...saved, authority: true },
		{ ...saved, sessionId: crypto.randomUUID() },
	]) {
		await Bun.write(
			path.join(h.dataDir, "catalog.json"),
			JSON.stringify({ ...catalog, sessions: [{ ...row, view }] }),
		);
		await expect(h.restart()).rejects.toThrow();
		const persisted = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
		expect(persisted.sessions[0].view).toEqual(view);
	}
	// Matching catalog strings still cannot authorize a foreign actual SDK identity.
	const forgedId = crypto.randomUUID();
	const forged = { ...row, sessionId: forgedId, view: { ...saved, sessionId: forgedId } };
	await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify({ ...catalog, sessions: [forged] }));
	await h.restart();
	await expect(h.call("session.select", { sessionId })).rejects.toThrow();
	expect((await readCatalog(h.dataDir)).sessions[0]).toEqual(forged);
	expect(h.model.calls).toHaveLength(calls);
});

test("a viewless row refuses a same-project replacement transcript when reopening", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const original = h.created.at(-1)!.session;
	const originalId = original.sessionManager.getSessionId();
	const transcript = original.sessionManager.getSessionFile();
	if (!transcript) throw new Error("Expected a managed transcript for the empty row");
	await h.close();
	const before = await readCatalog(h.dataDir);
	const row = before.sessions.find(item => item.id === session.id);
	if (!row) throw new Error("Missing viewless catalog row");
	// An empty conversation row carries no view, only its saved transcript identity.
	expect(row.view).toBeUndefined();
	expect(row.sessionId).toBe(originalId);
	// A different conversation from the same project replaces the transcript at its path.
	const other = h.track(
		SessionManager.create(h.projectDir, SessionManager.managedDestination(h.projectDir, h.agentDir)),
	);
	other.appendMessage({
		role: "user",
		content: [{ type: "text", text: "same-project replacement turn" }],
		timestamp: Date.now(),
	});
	await other.ensureOnDisk();
	await other.flush();
	const replacementId = other.getSessionId();
	expect(replacementId).not.toBe(originalId);
	const replacementBytes = await Bun.file(other.getSessionFile()!).text();
	await Bun.write(transcript, replacementBytes);
	await h.restart();
	await expect(h.call("session.select", { sessionId: session.id })).rejects.toThrow(
		"Saved session identity does not match transcript",
	);
	// The row keeps its identity and the replacement transcript stays untouched.
	const after = await readCatalog(h.dataDir);
	const kept = after.sessions.find(item => item.id === session.id);
	expect(kept?.sessionId).toBe(originalId);
	expect(kept?.file).toBe(row.file);
	expect(kept?.scope).toBe(row.scope);
	expect(kept?.view).toBeUndefined();
	expect(await Bun.file(transcript).text()).toBe(replacementBytes);
	expect(h.snapshot().sessions.find(item => item.id === session.id)?.messages).toEqual([]);
	expect(h.created).toHaveLength(1);
});

test("a saved view does not hide turns the terminal appended after it", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const saved = captureSessionView(h.sdk());
	const transcript = h.sdk().sessionFile!;
	await h.call("project.close", { projectId: h.project.id });
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toEqual(saved);
	const { tail } = await continueInTerminal(transcript, h.projectDir, h.agentDir, h.track);
	const calls = h.model.calls.length;
	await h.restart();
	await h.call("project.open", { path: h.projectDir });
	await h.call("session.select", { sessionId });
	// The reopened conversation lands where the terminal left it, not on the older saved cursor.
	expect(captureSessionView(h.sdk())).toEqual({ sessionId: saved.sessionId, leafEntryId: tail });
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(history.messages.map(message => message.text)).toEqual([
		"app turn",
		"controlled answer",
		"continued in the terminal",
		"answered in the terminal",
	]);
	expect(h.model.calls).toHaveLength(calls);
	// The next app prompt continues the terminal's turn instead of branching beside it.
	await h.call("prompt", { sessionId, text: "app continues" });
	// SDK bookkeeping may sit between them; the terminal's answer is still the prompt's ancestor.
	expect(
		h
			.sdk()
			.sessionManager.getBranch(h.lastUser())
			.map(entry => entry.id),
	).toContain(tail);
	const continued = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(continued.messages.map(message => message.text)).toEqual([
		"app turn",
		"controlled answer",
		"continued in the terminal",
		"answered in the terminal",
		"app continues",
		"controlled answer",
	]);
});

/** Turns a saved row into one written before tails were recorded: the view stays, its tail goes. */
async function forgetRecordedTail(h: { dataDir: string }, view?: SdkSessionView) {
	const catalog = await readCatalog(h.dataDir);
	delete catalog.sessions[0]!.viewTail;
	if (view) catalog.sessions[0]!.view = view;
	await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify(catalog));
}

test("a row saved before tails were recorded opens at a continuation appended after its position", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const saved = captureSessionView(h.sdk());
	const transcript = h.sdk().sessionFile!;
	await h.close();
	await forgetRecordedTail(h);
	const { tail } = await continueInTerminal(transcript, h.projectDir, h.agentDir, h.track);
	await h.restart();
	await h.call("session.select", { sessionId });
	// The saved position was the end of the transcript then; the terminal's turn came after it.
	expect(captureSessionView(h.sdk())).toEqual({ sessionId: saved.sessionId, leafEntryId: tail });
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(history.messages.map(message => message.text)).toContain("continued in the terminal");
	// The next save records where the conversation now is, never the stale position.
	await h.close();
	const row = (await readCatalog(h.dataDir)).sessions[0];
	expect(row?.view).toEqual({ sessionId: saved.sessionId, leafEntryId: tail });
	expect(row?.viewTail).toBe(tail);
});

test("a row saved before tails were recorded keeps an older revision the user chose", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "original prompt" });
	const original = h.lastUser();
	await h.call("prompt", { sessionId, editEntryId: original, text: "revised prompt" });
	// The user went back to the original revision; the newest entry is on the revised branch.
	await h.call("session.revision", { sessionId, entryId: original });
	const older = captureSessionView(h.sdk());
	await h.close();
	await forgetRecordedTail(h);
	await h.restart();
	await h.call("session.select", { sessionId });
	expect(captureSessionView(h.sdk())).toEqual(older);
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(JSON.stringify(history.messages)).toContain("original prompt");
	expect(JSON.stringify(history.messages)).not.toContain("revised prompt");
});

test("a row saved before tails were recorded at the empty root opens at the newest entry", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const shown = captureSessionView(h.sdk());
	await h.close();
	await forgetRecordedTail(h, { sessionId: shown.sessionId, leafEntryId: null });
	await h.restart();
	await h.call("session.select", { sessionId });
	// The empty root is an ancestor of every entry, so the turns after it are shown.
	expect(captureSessionView(h.sdk())).toEqual(shown);
});

test("a released row saved before tails were recorded shows the terminal's continuation", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const transcript = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	await forgetRecordedTail(h);
	await continueInTerminal(transcript, h.projectDir, h.agentDir, h.track);
	// Released, it is read from the transcript; the terminal's turn is shown either way.
	const page = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(page.messages.map(message => message.text)).toContain("continued in the terminal");
	await h.close();
	await h.restart();
	const continued = await h.call<DesktopSession>("session.continue", { sessionId });
	expect(continued.connection).toEqual({ state: "connected" });
	expect(continued.messages.map(message => message.text)).toContain("continued in the terminal");
});

test("a recorded tail needs a saved view and an entry id", async () => {
	const h = await controlledFixture();
	await h.call("prompt", { sessionId: h.session.id, text: "app turn" });
	await h.close();
	const catalog = await readCatalog(h.dataDir);
	const row = catalog.sessions[0]!;
	expect(typeof row.viewTail).toBe("string");
	for (const invalid of [
		{ ...row, viewTail: 17 },
		{ ...row, view: undefined },
	]) {
		await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify({ ...catalog, sessions: [invalid] }));
		await expect(h.restart()).rejects.toThrow("Invalid saved session view");
	}
});

test("Done means a turn ended in this app run; opening, selecting or renaming never changes status", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	const status = () => h.snapshot().sessions.find(session => session.id === sessionId)?.status;
	expect(status()).toBe("idle");
	await h.call("prompt", { sessionId, text: "a turn in this run" });
	expect(status()).toBe("done");
	// Closing the workspace unloads the conversation; what happened in this run still holds.
	await h.call("project.close", { projectId: h.project.id });
	await h.call("project.open", { path: h.projectDir });
	expect(status()).toBe("done");
	await h.call("session.select", { sessionId });
	expect(status()).toBe("done");
	await h.restart();
	expect(status()).toBe("idle");
	// A conversation with history is still idle when it is merely loaded.
	await h.call("session.select", { sessionId });
	expect(status()).toBe("idle");
	await h.call("session.rename", { sessionId, title: "Renamed after restart" });
	expect(status()).toBe("idle");
	await h.call("session.select", { sessionId });
	expect(status()).toBe("idle");
});

const sideBySide = ["app turn", "controlled answer", "continued in the terminal", "answered in the terminal"] as const;

test("an open conversation the terminal continued reloads before the next prompt, which continues it", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	const { tail } = await continueInTerminal(stale.sessionFile!, h.projectDir, h.agentDir, h.track);
	const calls = h.model.calls.length;
	await h.call("prompt", { sessionId, text: "after the terminal" });
	await stale.awaitDisposeCompletion();
	expect(stale.isDisposed).toBe(true);
	expect(h.model.calls).toHaveLength(calls + 1);
	expect(
		h
			.sdk()
			.sessionManager.getBranch(h.lastUser())
			.map(entry => entry.id),
	).toContain(tail);
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(history.messages.map(message => message.text)).toEqual([
		...sideBySide,
		"after the terminal",
		"controlled answer",
	]);
	await h.call("prompt", { sessionId, text: "and again" });
	expect(h.model.calls).toHaveLength(calls + 2);
	expect(h.snapshot().deliveries.every(receipt => receipt.disposition === "completed")).toBe(true);
	expect(h.snapshot().sessions[0]?.error).toBeUndefined();
	await h.close();
});

test("selecting an open conversation the terminal continued shows the terminal's turns", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	await continueInTerminal(stale.sessionFile!, h.projectDir, h.agentDir, h.track);
	await h.call("session.select", { sessionId });
	expect(h.sdk()).not.toBe(stale);
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual([...sideBySide]);
	await h.close();
});

test("concurrent requests after another process appended share one reopened copy", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	await continueInTerminal(stale.sessionFile!, h.projectDir, h.agentDir, h.track);
	const opened = h.created.length;
	const selections = await Promise.all([
		h.call<DesktopSession>("session.select", { sessionId }),
		h.call<DesktopSession>("session.select", { sessionId }),
	]);
	// Both answer from the reopened copy, never from the retired one or a half-open row.
	for (const selected of selections) expect(selected.messages.map(message => message.text)).toEqual([...sideBySide]);
	expect(h.created).toHaveLength(opened + 1);
	expect(h.sdk()).not.toBe(stale);
	await h.call("prompt", { sessionId, text: "on the reopened copy" });
	expect(h.created).toHaveLength(opened + 1);
	expect(
		h
			.snapshot()
			.sessions[0]?.messages.map(message => message.text)
			.slice(0, 4),
	).toEqual([...sideBySide]);
	await h.close();
});

test("a write the store still refuses returns the text, reloads and says what happened in plain words", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	await continueInTerminal(stale.sessionFile!, h.projectDir, h.agentDir, h.track);
	// The other process wins the race: it appends after the app's check, before the app's write.
	const read = sdk.readEmbeddedTranscriptTail;
	const unmoved = vi.spyOn(sdk, "readEmbeddedTranscriptTail").mockImplementation(async session => {
		const tail = await read(session);
		return tail && { committed: tail.held, held: tail.held };
	});
	const calls = h.model.calls.length;
	try {
		await expect(h.call("prompt", { sessionId, text: "stale write" })).rejects.toThrow("was changed outside the app");
	} finally {
		unmoved.mockRestore();
	}
	// Nothing reached the provider, so the app restores the text instead of guessing.
	expect(h.model.calls).toHaveLength(calls);
	expect(h.snapshot().deliveries.at(-1)).toMatchObject({ sessionId, disposition: "refused" });
	expect(h.sdk()).not.toBe(stale);
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual([...sideBySide]);
	await h.call("prompt", { sessionId, text: "sent again" });
	expect(h.model.calls).toHaveLength(calls + 1);
	await h.close();
});

test("a running turn is never reloaded under it; the stale copy is replaced once the turn settles", async () => {
	let hold = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await controlledFixture(async () => {
		if (!hold) return;
		entered.resolve();
		await release.promise;
	});
	cleanups.push(async () => release.resolve());
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	hold = true;
	const running = h.call("prompt", { sessionId, text: "held turn" });
	void running.catch(() => {});
	await entered.promise;
	const live = h.sdk();
	await continueInTerminal(live.sessionFile!, h.projectDir, h.agentDir, h.track);
	await h.call("session.select", { sessionId });
	expect(h.sdk()).toBe(live);
	release.resolve();
	await expect(running).rejects.toThrow("was changed outside the app");
	// The provider was already asked, so the outcome stays uncertain rather than refused.
	expect(h.snapshot().deliveries.at(-1)?.disposition).not.toBe("refused");
	expect(h.sdk()).not.toBe(live);
	const texts = h.snapshot().sessions[0]?.messages.map(message => message.text);
	expect(texts).toContain("held turn");
	expect(texts?.slice(-2)).toEqual(["continued in the terminal", "answered in the terminal"]);
	await h.close();
});

test("a refused write whose reload cannot reopen says so, and selecting again retries", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	await continueInTerminal(stale.sessionFile!, h.projectDir, h.agentDir, h.track);
	const read = sdk.readEmbeddedTranscriptTail;
	const unmoved = vi.spyOn(sdk, "readEmbeddedTranscriptTail").mockImplementation(async session => {
		const tail = await read(session);
		return tail && { committed: tail.held, held: tail.held };
	});
	const reopen = vi.spyOn(sdk, "createEmbeddedAgentSession").mockRejectedValueOnce(new Error("reopen refused"));
	let message = "";
	try {
		await h.call("prompt", { sessionId, text: "stale write" }).catch((error: Error) => {
			message = error.message;
		});
	} finally {
		unmoved.mockRestore();
		reopen.mockRestore();
	}
	expect(message).toContain("was changed outside the app");
	expect(message).toContain("could not reload it");
	expect(message).not.toContain("reloaded it");
	// The receipt never claims a reload either; it only says why the text came back.
	expect(h.snapshot().deliveries.at(-1)).toMatchObject({ sessionId, disposition: "refused" });
	expect(h.snapshot().deliveries.at(-1)?.error).not.toContain("reload");
	await h.call("session.select", { sessionId });
	expect(h.sdk()).not.toBe(stale);
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual([...sideBySide]);
	await h.close();
});

test("a reload that cannot reopen still shows the conversation, and selecting again retries", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	const file = stale.sessionFile!;
	const before = await Bun.file(file).text();
	// A newer terminal appended an entry this build cannot open (a writer refuses the file), though
	// the conversation in it can still be read.
	const tail = h.sdk().sessionManager.getEntries().at(-1)!.id;
	await fs.appendFile(
		file,
		`${JSON.stringify({ type: "future_entry_kind", id: "0f0f0f0f", parentId: tail, timestamp: new Date().toISOString() })}\n`,
	);
	await expect(h.call("session.select", { sessionId })).rejects.toThrow();
	await stale.awaitDisposeCompletion();
	// The transcript stays on screen, read from the file, rather than an empty conversation.
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual(["app turn", "controlled answer"]);
	// Once the file can be opened again, selecting reopens a writer.
	await Bun.write(file, before);
	const reopened = await h.call<DesktopSession>("session.select", { sessionId });
	expect(h.sdk()).not.toBe(stale);
	expect(reopened.connection).toEqual({ state: "connected" });
	expect(reopened.messages.map(message => message.text)).toEqual(["app turn", "controlled answer"]);
	await h.call("prompt", { sessionId, text: "after the retry" });
	expect(h.snapshot().deliveries.at(-1)).toMatchObject({ sessionId, disposition: "completed" });
	await h.close();
});

test("the conversation shown after a failed reopen stays current and its full history loads", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const stale = h.sdk();
	const file = stale.sessionFile!;
	const entries = stale.sessionManager.getEntries();
	const answer = entries.at(-1)!;
	// A newer terminal appended an entry this build cannot open, so every open of it fails.
	await fs.appendFile(
		file,
		`${JSON.stringify({ type: "future_entry_kind", id: "0f0f0f0f", parentId: answer.id, timestamp: new Date().toISOString() })}\n`,
	);
	await expect(h.call("session.select", { sessionId })).rejects.toThrow();
	await stale.awaitDisposeCompletion();
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual(["app turn", "controlled answer"]);
	// The terminal goes on writing; the app still cannot open the file, but it shows what is there now.
	const lines = (await Bun.file(file).text()).trimEnd().split("\n");
	const prompt = lines
		.map(line => JSON.parse(line))
		.find(entry => entry.type === "message" && entry.message?.role === "user");
	await fs.appendFile(
		file,
		`${JSON.stringify({
			...prompt,
			id: "1a1a1a1a",
			parentId: answer.id,
			timestamp: new Date().toISOString(),
			message: { ...prompt.message, content: [{ type: "text", text: "continued in the terminal" }] },
		})}\n`,
	);
	await expect(h.call("session.select", { sessionId })).rejects.toThrow();
	expect(h.snapshot().sessions[0]?.messages.map(message => message.text)).toEqual([
		"app turn",
		"controlled answer",
		"continued in the terminal",
	]);
	// Loading the full history reads it from the transcript too, instead of failing.
	const history = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(history.messages.map(message => message.text)).toEqual([
		"app turn",
		"controlled answer",
		"continued in the terminal",
	]);
	await h.close();
});

test("a refused write hands back queued input it can never send, then reloads", async () => {
	let hold = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await controlledFixture(async () => {
		if (!hold) return;
		hold = false;
		entered.resolve();
		await release.promise;
	});
	cleanups.push(async () => release.resolve());
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	hold = true;
	const running = h.call("prompt", { sessionId, text: "held turn" });
	void running.catch(() => {});
	await entered.promise;
	const live = h.sdk();
	await continueInTerminal(live.sessionFile!, h.projectDir, h.agentDir, h.track);
	await h.call("prompt", { sessionId, text: "queued behind", deliverAs: "followUp" });
	const queued = h.snapshot().deliveries.at(-1)!;
	expect(queued.disposition).toBe("queued");
	release.resolve();
	let message = "";
	await running.catch((error: Error) => {
		message = error.message;
	});
	expect(message).toContain("was changed outside the app");
	expect(message).toContain("reloaded it");
	// The refused copy could never write the queued message; `refused` returns it to the composer.
	expect(h.snapshot().deliveries.find(receipt => receipt.id === queued.id)?.disposition).toBe("refused");
	expect(h.sdk()).not.toBe(live);
	expect(h.snapshot().sessions[0]?.queued).toBeUndefined();
	expect(
		h
			.snapshot()
			.sessions[0]?.messages.map(message => message.text)
			.slice(-2),
	).toEqual(["continued in the terminal", "answered in the terminal"]);
	await h.close();
});

test("deleting a conversation removes its delivery receipts, including after a restart", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const receipt = h.snapshot().deliveries.find(item => item.sessionId === sessionId);
	expect(receipt?.disposition).toBe("completed");
	await h.call("session.delete", { sessionId });
	expect(h.snapshot().deliveries.filter(item => item.sessionId === sessionId)).toEqual([]);
	const published = h.frames.findLast(frame => frame.type === "snapshot");
	expect(
		published?.type === "snapshot" && published.snapshot.deliveries.some(item => item.sessionId === sessionId),
	).toBe(false);
	// The app may still acknowledge the record it held for that conversation.
	await h.call("delivery.ack", { deliveryId: receipt!.id });
	await h.restart();
	expect(h.snapshot().deliveries.filter(item => item.sessionId === sessionId)).toEqual([]);
});

/** Holds the next provider call until released or stopped. */
function heldTurn() {
	let hold = false;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handler = async (signal?: AbortSignal) => {
		if (!hold) return;
		hold = false;
		entered.resolve();
		const stopped = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
		await Promise.race([release.promise, stopped.promise]);
	};
	return { arm: () => (hold = true), entered: entered.promise, release: () => release.resolve(), handler };
}

test("Release lets go of the conversation without deleting it; Continue here reopens it at the terminal's tail", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const live = h.sdk();
	const file = live.sessionFile!;
	const result = await h.call<DesktopReleaseResult>("session.release", { sessionId });
	expect(result.released).toBe(true);
	expect(result.released && result.session.connection).toEqual({ state: "released" });
	expect(result.released && result.session.messages.map(message => message.text)).toEqual([
		"app turn",
		"controlled answer",
	]);
	await live.awaitDisposeCompletion();
	expect(live.isDisposed).toBe(true);
	expect(await Bun.file(file).exists()).toBe(true);
	expect(h.snapshot().sessions.map(session => session.id)).toEqual([sessionId]);
	// History comes from the transcript; no read opens a writer.
	const opened = h.created.length;
	const page = await h.call<DesktopHistory>("history.get", { sessionId });
	expect(page.messages.map(message => message.text)).toEqual(["app turn", "controlled answer"]);
	await h.call("activity.get", { sessionId });
	await h.call("settings.get", { sessionId });
	expect(h.created).toHaveLength(opened);
	// A prompt is refused before anything reaches the provider; its text returns to the composer.
	const calls = h.model.calls.length;
	await expect(h.call("prompt", { sessionId, text: "while released" })).rejects.toThrow("Continue here");
	expect(h.snapshot().deliveries.at(-1)).toMatchObject({ sessionId, disposition: "refused" });
	await expect(h.call("session.rename", { sessionId, title: "renamed" })).rejects.toThrow("Continue here");
	expect(h.model.calls).toHaveLength(calls);
	// The terminal continues meanwhile.
	const { tail } = await continueInTerminal(file, h.projectDir, h.agentDir, h.track);
	expect(h.created).toHaveLength(opened);
	// Continue here reopens through the normal path, at the terminal's tail.
	const connected = await h.call<DesktopSession>("session.continue", { sessionId });
	expect(connected.connection).toEqual({ state: "connected" });
	expect(h.created).toHaveLength(opened + 1);
	expect(captureSessionView(h.sdk()).leafEntryId).toBe(tail);
	await h.call("prompt", { sessionId, text: "back in the app" });
	expect(h.model.calls).toHaveLength(calls + 1);
	expect(
		h
			.sdk()
			.sessionManager.getBranch(h.lastUser())
			.map(entry => entry.id),
	).toContain(tail);
	await h.close();
});

test("Release syncs catalog bytes before rename and the directory before acknowledging", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const events: string[] = [];
	const open = fs.open;
	const rename = fs.rename;
	using observeOpen = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const handle = await open(file, flags, mode);
		const directory = file === h.dataDir;
		if (
			directory ||
			(typeof file === "string" && file.startsWith(path.join(h.dataDir, "catalog.")) && file.endsWith(".tmp"))
		) {
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				await sync();
				events.push(directory ? "directory" : "file");
			};
		}
		return handle;
	});
	using observeRename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to === path.join(h.dataDir, "catalog.json")) events.push("rename");
	});
	await h.call("session.release", { sessionId });
	const expected = process.platform === "win32" ? ["file", "rename"] : ["file", "rename", "directory"];
	expect(events.length).toBeGreaterThan(0);
	for (let index = 0; index < events.length; index += expected.length)
		expect(events.slice(index, index + expected.length)).toEqual(expected);
});

test.each(["directory", "symlink"])("a replaced project %s cannot reopen a saved workspace", async kind => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "original" });
	await h.call("session.release", { sessionId });
	const original = `${h.projectDir}-original`;
	await fs.rename(h.projectDir, original);
	if (kind === "symlink") await fs.symlink(original, h.projectDir, "junction");
	else await fs.mkdir(h.projectDir);
	await h.restart();
	const opened = h.created.length;
	await expect(h.call("session.continue", { sessionId })).rejects.toThrow("Project directory unavailable or changed");
	await expect(h.call("session.create", { projectId: h.project.id })).rejects.toThrow(
		"Project directory unavailable or changed",
	);
	expect(h.created).toHaveLength(opened);
	if (kind === "symlink") await fs.unlink(h.projectDir);
	else await fs.rmdir(h.projectDir);
	await fs.rename(original, h.projectDir);
	const continued = await h.call<DesktopSession>("session.continue", { sessionId });
	expect(continued.connection?.state).toBe("connected");
});

test("an explicit release waits for Continue here and stays released across a restart", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	await h.call("session.release", { sessionId });
	// The earlier build's Disconnect flag is not saved.
	expect((await readCatalog(h.dataDir)).sessions[0]).not.toHaveProperty("disconnected");
	const opened = h.created.length;
	const continued = await h.call<DesktopSession>("session.continue", { sessionId });
	expect(continued.connection).toEqual({ state: "connected" });
	expect(h.created).toHaveLength(opened + 1);
	await h.call("session.release", { sessionId });
	await h.restart();
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "released" });
});

test("a Disconnect an earlier build saved is ignored: the conversation opens when selected", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	await h.close();
	const catalog = await readCatalog(h.dataDir);
	catalog.sessions[0]!.disconnected = true;
	await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify(catalog));
	await h.restart();
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "connected" });
	const selected = await h.call<DesktopSession>("session.select", { sessionId });
	expect(selected.connection).toEqual({ state: "connected" });
	await h.call("prompt", { sessionId, text: "after the upgrade" });
	expect((await readCatalog(h.dataDir)).sessions[0]).not.toHaveProperty("disconnected");
});

test("Release during a turn asks first, then stops it like Stop before letting go", async () => {
	const held = heldTurn();
	const h = await controlledFixture(held.handler);
	cleanups.push(async () => held.release());
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	held.arm();
	const running = h.call("prompt", { sessionId, text: "held turn" });
	void running.catch(() => {});
	await held.entered;
	await h.call("prompt", { sessionId, text: "queued behind", deliverAs: "followUp" });
	const live = h.sdk();
	const asked = await h.call<DesktopReleaseResult>("session.release", { sessionId });
	expect(asked).toEqual({ released: false, confirm: { running: true, queued: 1 } });
	expect(live.isDisposed).toBe(false);
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "connected" });
	const confirmed = await h.call<DesktopReleaseResult>("session.release", { sessionId, confirm: true });
	expect(confirmed.released).toBe(true);
	await running;
	// The stopped prompt and the queued follow-up end exactly as a user Stop leaves them: the
	// prompt that ran is cancelled, and the follow-up that never ran is handed back to the composer.
	const [held_, queued] = h.snapshot().deliveries.slice(-2);
	expect(held_?.disposition).toBe("cancelled");
	expect(queued?.disposition).toBe("removed");
	await live.awaitDisposeCompletion();
	expect(live.isDisposed).toBe(true);
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "released" });
	expect(h.snapshot().sessions[0]?.status).not.toBe("running");
	await h.close();
});

/** A request's own response frame, whether it succeeded or not. */
async function respond(
	h: {
		frames: DesktopFrame[];
		call: (method: DesktopRequest["method"], params?: Record<string, unknown>, id?: string) => Promise<unknown>;
	},
	method: DesktopRequest["method"],
	params: Record<string, unknown>,
) {
	const id = crypto.randomUUID();
	await h.call(method, params, id).catch(() => {});
	return h.frames.findLast(frame => frame.type === "response" && frame.id === id);
}

test("a request that arrives while a Release waits for the conversation to open is refused", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	await h.restart();
	const opening = h.holdOpen();
	const selecting = h.call<DesktopSession>("session.select", { sessionId });
	await opening.entered;
	// Disconnect arrives while the conversation is still opening, then a prompt arrives after it.
	const disconnecting = h.call<DesktopReleaseResult>("session.release", { sessionId });
	const calls = h.model.calls.length;
	const prompted = respond(h, "prompt", { sessionId, text: "sent after Disconnect" });
	// The fence is up from the moment Disconnect arrived: the prompt is answered while the open is
	// still held, without waiting for it (and so without depending on who resumes first after it).
	expect(await Promise.race([prompted.then(() => "answered"), Bun.sleep(1_000).then(() => "waiting")])).toBe(
		"answered",
	);
	opening.release();
	await selecting;
	expect((await disconnecting).released).toBe(true);
	expect(await prompted).toMatchObject({ ok: false, deliveryDisposition: "refused" });
	expect(h.model.calls).toHaveLength(calls);
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "released" });
	await h.close();
});

test("a stale copy kept for its background work says how to reload it sooner", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const live = h.sdk();
	const job = backgroundJob(h);
	// The terminal continues the conversation and closes while the app's background work runs.
	await continueInTerminal(live.sessionFile!, h.projectDir, h.agentDir, h.track);
	const refusal = await h.call("prompt", { sessionId, text: "after the terminal" }).then(
		() => "",
		(error: Error) => error.message,
	);
	// The copy is kept, so the work goes on, and the message names the ways to reload sooner.
	expect(refusal).toContain("once the work still running in it finishes");
	expect(refusal).toContain("Session work panel");
	expect(refusal).toContain("Release");
	expect(h.snapshot().deliveries.at(-1)).toMatchObject({ sessionId, disposition: "refused" });
	expect(job.running()).toBe(true);
	expect(live.isDisposed).toBe(false);
	await h.close();
});

test("a schedule another conversation made is not counted as this conversation's background work", async () => {
	const h = await controlledFixture();
	const scheduling = h.sdk();
	const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
	cleanups.push(async () => clearOwnerSchedules(scheduling.getAgentId()));
	// The first conversation schedules a prompt, as its cron tool would.
	const tools: ToolSession = {
		cwd: scheduling.sessionManager.getCwd(),
		hasUI: false,
		settings: scheduling.settings,
		getSessionFile: () => scheduling.sessionFile ?? null,
		getSessionSpawns: () => null,
		getSessionId: () => scheduling.sessionManager.getSessionId(),
		getAgentId: () => scheduling.getAgentId() ?? null,
		getAsyncJobManager: () => AsyncJobManager.instance(),
		sendCustomMessage: scheduling.sendCustomMessage.bind(scheduling),
	};
	await new CronTool(tools).execute("scheduled-elsewhere", {
		op: "create",
		cron_expression: "0 * * * *",
		recurring: true,
		prompt: "scheduled in the first conversation",
	});
	// The other, idle conversation has nothing running: Disconnect releases it without asking.
	const released = await h.call<DesktopReleaseResult>("session.release", { sessionId: other.id });
	expect(released.released).toBe(true);
	await h.close();
});

test("a Release asked while the session is changing still sees its background work and keeps its job view", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const result = h.created.at(-1)!;
	const live = result.session;
	const job = backgroundJob(h);
	await h.call("session.select", { sessionId });
	const view = result.jobObservation;
	// The session is in the middle of a transition (as during /clear) when Disconnect is asked.
	const lifecycle = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(live), "sessionLifecycle")!;
	Object.defineProperty(live, "sessionLifecycle", {
		configurable: true,
		get: () => ({ ...lifecycle.get!.call(live), transitioning: true }),
	});
	let asked: DesktopReleaseResult;
	try {
		asked = await h.call<DesktopReleaseResult>("session.release", { sessionId });
	} finally {
		delete (live as { sessionLifecycle?: unknown }).sessionLifecycle;
	}
	expect(asked).toEqual({ released: false, confirm: { running: false, queued: 0, background: 1 } });
	expect(job.running()).toBe(true);
	// The activity card's job view was not retired by the question.
	expect(result.jobObservation).toBe(view);
	await h.close();
});

test("Release asks before stopping background work, and a confirmed Release stops it", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const live = h.sdk();
	const job = backgroundJob(h);
	const asked = await h.call<DesktopReleaseResult>("session.release", { sessionId });
	expect(asked).toEqual({ released: false, confirm: { running: false, queued: 0, background: 1 } });
	expect(live.isDisposed).toBe(false);
	expect(job.running()).toBe(true);
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "connected" });
	const confirmed = await h.call<DesktopReleaseResult>("session.release", { sessionId, confirm: true });
	expect(confirmed.released).toBe(true);
	// The job was stopped, not left running in a released conversation.
	expect(job.stopped).toBe(true);
	expect(job.running()).toBe(false);
	await live.awaitDisposeCompletion();
	expect(live.isDisposed).toBe(true);
	expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "released" });
	await h.close();
});

test("Release and Continue here never leave a long transcript shrunk to its snapshot share", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	for (let index = 0; index < 6; index++) await h.call("session.create", { projectId: h.project.id });
	await h.call("project.close", { projectId: h.project.id });
	const terminal = h.track(await resumeAsTerminal(file, h.projectDir, h.agentDir));
	for (let index = 0; index < 40; index++)
		terminal.appendMessage({
			role: "user",
			content: [{ type: "text", text: `${index} ${"x".repeat(7_000)}` }],
			timestamp: Date.now(),
		});
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	await h.call("project.open", { path: h.projectDir });
	const selected = await h.call<DesktopSession>("session.select", { sessionId });
	expect(selected.messages.length).toBeGreaterThan(20);
	// Apply the frames in order, as the app does: a snapshot replaces rows, session frames follow.
	const shownAfter = async (operation: () => Promise<unknown>) => {
		const from = h.frames.length;
		await operation();
		let shown: DesktopSession | undefined;
		for (const frame of h.frames.slice(from)) {
			if (frame.type === "snapshot") shown = frame.snapshot.sessions.find(session => session.id === sessionId);
			if (frame.type === "session" && frame.session.id === sessionId) shown = frame.session;
		}
		return shown;
	};
	const released = await shownAfter(() => h.call("session.release", { sessionId }));
	expect(released?.connection).toEqual({ state: "released" });
	expect(released?.messages.map(message => message.text)).toEqual(selected.messages.map(message => message.text));
	const connected = await shownAfter(() => h.call("session.continue", { sessionId }));
	expect(connected?.connection).toEqual({ state: "connected" });
	expect(connected?.messages.map(message => message.text)).toEqual(selected.messages.map(message => message.text));
	await h.close();
});

test("a new conversation is stored where the terminal reads it, not in a private directory", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });

	const catalog: { sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }> } =
		await Bun.file(path.join(h.dataDir, "catalog.json")).json();
	const entry = catalog.sessions.find(item => item.id === session.id);
	if (!entry?.file) throw new Error("Catalog entry has no transcript reference");
	expect(entry.scope).toBe("managed");
	const transcript = path.join(h.agentDir, "sessions", entry.file);
	expect(await Bun.file(transcript).exists()).toBe(true);
	// The private transcript root stays empty: one conversation, one file.
	const privateFiles = await fs
		.readdir(path.join(h.dataDir, "sessions"), { recursive: true })
		.catch(() => [] as string[]);
	expect(privateFiles.filter(file => String(file).endsWith(".jsonl"))).toEqual([]);
	expect(await h.call<DesktopHistory>("history.get", { sessionId: session.id })).toMatchObject({ total: 0 });
	// The terminal's own read-only picker inventory now lists this conversation.
	if (!entry.sessionId) throw new Error("Catalog entry did not record its SDK transcript identity");
	const inventory = await SessionManager.listManagedForResumePickerReadOnly(h.projectDir, h.agentDir);
	expect(inventory.filter(item => item.id === entry.sessionId)).toHaveLength(1);
});

test("deleting a shared conversation removes the transcript the terminal would resume", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const catalog: { sessions: Array<{ id: string; file: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	const transcript = path.join(h.agentDir, "sessions", catalog.sessions[0]!.file);
	expect(await Bun.file(transcript).exists()).toBe(true);
	await h.call("session.delete", { sessionId: session.id });
	expect(await Bun.file(transcript).exists()).toBe(false);
	expect(await SessionManager.listManagedForResumePickerReadOnly(h.projectDir, h.agentDir)).toEqual([]);
	expect(h.snapshot().sessions).toEqual([]);
});

test("the terminal continues an app conversation and the app reopens that continuation", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const catalog: { sessions: Array<{ id: string; file: string; sessionId?: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	const entry = catalog.sessions[0]!;
	const transcript = path.join(h.agentDir, "sessions", entry.file);
	// The catalog identity is the desktop's own; the transcript identity is the SDK's.
	const appSessionId = entry.sessionId;
	if (!appSessionId) throw new Error("Catalog entry did not record its SDK transcript identity");

	// Empty app sessions must not save a null cursor that would hide the terminal's first turn.
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toBeUndefined();
	// Stop the desktop owner before another surface writes, exactly as the user does.
	await h.call("project.close", { projectId: project.id });
	expect((await readCatalog(h.dataDir)).sessions[0]?.view).toBeUndefined();
	const terminal = h.track(await resumeAsTerminal(transcript, h.projectDir, h.agentDir));
	expect(terminal.getSessionId()).toBe(appSessionId);
	terminal.appendMessage({
		role: "user",
		content: [{ type: "text", text: "continued in the terminal" }],
		timestamp: Date.now(),
	});
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	await h.restart();

	const reopened = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	expect(reopened.id).toBe(project.id);
	expect(h.snapshot().sessions.map(item => item.id)).toEqual([session.id]);
	await h.call("session.select", { sessionId: session.id });
	const after: { sessions: Array<{ id: string; sessionId?: string; file?: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	// The continuation kept both identities: desktop catalog id and SDK transcript id.
	expect(after.sessions.find(item => item.id === session.id)?.sessionId).toBe(appSessionId);
	const history = await h.call<DesktopHistory>("history.get", { sessionId: session.id });
	expect(JSON.stringify(history.messages)).toContain("continued in the terminal");
});

test("a fork of a shared conversation lands in the same store and keeps its source", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const source = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const catalog: { sessions: Array<{ id: string; file: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	const sourceTranscript = path.join(h.agentDir, "sessions", catalog.sessions[0]!.file);
	const sourceBytes = await Bun.file(sourceTranscript).text();
	const fork = await h.call<{ cancelled: boolean; session: DesktopSession }>("session.fork", {
		sessionId: source.id,
	});

	const after: { sessions: Array<{ id: string; file?: string; scope?: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	expect(after.sessions).toHaveLength(2);
	for (const entry of after.sessions) {
		expect(entry.scope).toBe("managed");
		if (!entry.file) throw new Error("Fork catalog entry has no transcript reference");
		expect(await Bun.file(path.join(h.agentDir, "sessions", entry.file)).exists()).toBe(true);
	}
	expect(fork.cancelled).toBe(false);
	expect(fork.session.id).not.toBe(source.id);
	expect(h.snapshot().sessions.map(item => item.id)).toEqual([source.id, fork.session.id]);
	expect(await Bun.file(sourceTranscript).text()).toBe(sourceBytes);
});

test("a workspace refresh never shrinks the open conversation's transcript", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	for (let index = 0; index < 6; index++) await h.call("session.create", { projectId: h.project.id });
	await h.call("project.close", { projectId: h.project.id });
	// A long history: the snapshot's per-row share cannot carry all of it.
	const terminal = h.track(await resumeAsTerminal(file, h.projectDir, h.agentDir));
	for (let index = 0; index < 40; index++)
		terminal.appendMessage({
			role: "user",
			content: [{ type: "text", text: `${index} ${"x".repeat(7_000)}` }],
			timestamp: Date.now(),
		});
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	await h.call("project.open", { path: h.projectDir });
	const selected = await h.call<DesktopSession>("session.select", { sessionId });
	const from = h.frames.length;
	await h.call("bootstrap");
	await h.refreshed();
	// Apply the frames in order, as the app does: the snapshot replaces rows, session frames follow.
	let shown: DesktopSession | undefined;
	for (const frame of h.frames.slice(from)) {
		if (frame.type === "snapshot") shown = frame.snapshot.sessions.find(session => session.id === sessionId);
		if (frame.type === "session" && frame.session.id === sessionId) shown = frame.session;
	}
	expect(shown?.messages.length).toBeGreaterThan(20);
	expect(shown?.messages).toEqual(selected.messages);
});

test("a refresh collected before an ordinary fork is held cannot duplicate its catalog row", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	await h.refreshed();
	const fork = sdk.forkEmbeddedSession;
	const list = sdk.listEmbeddedProjectSessions;
	const realpath = fs.realpath;
	const collected = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let copyPath: string | undefined;
	let listing = false;
	using inventory = vi.spyOn(sdk, "listEmbeddedProjectSessions").mockImplementation(async options => {
		const result = await list(options);
		listing = true;
		return result;
	});
	using resolve = vi.spyOn(fs, "realpath").mockImplementation(
		new Proxy(realpath, {
			async apply(target, receiver, args) {
				if (listing && args[0] === copyPath) {
					listing = false;
					collected.resolve();
					await resume.promise;
				}
				return Reflect.apply(target, receiver, args);
			},
		}),
	);
	using publication = vi.spyOn(sdk, "forkEmbeddedSession").mockImplementation(async options => {
		const manager = await fork(options);
		copyPath = manager.getSessionFile();
		await h.call("bootstrap");
		await collected.promise;
		return manager;
	});
	try {
		await h.call("session.fork", { sessionId });
	} finally {
		resume.resolve();
	}
	await h.refreshed();
	expect(h.snapshot().sessions).toHaveLength(2);
	expect((await readCatalog(h.dataDir)).sessions).toHaveLength(2);
}, 15_000);

test("a refused publication clears its provisional branch and exclusion", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	const id = crypto.randomUUID();
	using publication = vi.spyOn(sdk, "forkEmbeddedSession").mockImplementation(async options => {
		await options.beforePublish?.(id);
		expect((await readCatalog(h.dataDir)).released).toContain(id);
		throw new Error("publication refused");
	});
	await expect(h.call("session.fork", { sessionId, entryId: h.lastUser() })).rejects.toThrow("publication refused");
	const catalog = await readCatalog(h.dataDir);
	expect(catalog.pendingBranches).toBeUndefined();
	expect(catalog.released ?? []).not.toContain(id);
});

test("the private branch copy is already excluded when the SDK returns it", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	const fork = sdk.forkEmbeddedSession;
	using publication = vi.spyOn(sdk, "forkEmbeddedSession").mockImplementation(async options => {
		const manager = await fork(options);
		expect((await readCatalog(h.dataDir)).released).toContain(manager.getSessionId());
		await h.call("bootstrap");
		await h.refreshed();
		expect(h.snapshot().sessions).toHaveLength(1);
		return manager;
	});
	await h.call("session.fork", { sessionId, entryId: h.lastUser() });
	expect(publication).toHaveBeenCalledTimes(1);
	expect(h.snapshot().sessions).toHaveLength(2);
});

test("restart just before the branch catalog commit discovers the child but not its private copy", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	const catalogPath = path.join(h.dataDir, "catalog.json");
	const rename = fs.rename;
	let beforeCommit: SharedCatalog | undefined;
	const capture = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (to === catalogPath && !beforeCommit) {
			const next: SharedCatalog = await Bun.file(String(from)).json();
			if (next.sessions.length === 2) beforeCommit = await readCatalog(h.dataDir);
		}
		await rename(from, to);
	});
	try {
		await h.call("session.fork", { sessionId, entryId: h.lastUser() });
	} finally {
		capture.mockRestore();
	}
	const childId = h.sdk().sessionId;
	await h.close();
	// Recreate the exact durable catalog from before rename, with both transcripts materialized.
	if (!beforeCommit) throw new Error("Branch publication was not observed");
	expect(beforeCommit.sessions.map(row => row.id)).toEqual([sessionId]);
	await Bun.write(catalogPath, JSON.stringify(beforeCommit));
	await h.restart();
	await h.call("bootstrap");
	await h.refreshed();
	const recovered = await readCatalog(h.dataDir);
	expect(recovered.sessions.map(row => row.sessionId ?? row.id).sort()).toEqual(
		[beforeCommit.sessions[0]!.sessionId, childId].sort(),
	);
	expect(h.snapshot().sessions).toHaveLength(2);
});

test.each([
	"provisional",
	"recorded",
	"removed",
] as const)("restart after branch exclusion reconciles a %s copy once", async stage => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	const catalogPath = path.join(h.dataDir, "catalog.json");
	const transcriptPathOf = (row: { file: string; scope: "desktop" | "managed" }) =>
		path.join(
			row.scope === "managed" ? path.join(h.agentDir, "sessions") : path.join(h.dataDir, "sessions"),
			row.file,
		);
	const sourceRow = (await readCatalog(h.dataDir)).sessions.find(row => row.id === sessionId);
	if (!sourceRow) throw new Error("Original conversation row missing");
	const sourcePath = transcriptPathOf(sourceRow);
	const sourceBytes = await Bun.file(sourcePath).text();
	const rename = fs.rename;
	let beforeChild: SharedCatalog | undefined;
	let provisional: SharedCatalog | undefined;
	const capture = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (to === catalogPath && !beforeChild) {
			const next: SharedCatalog = await Bun.file(String(from)).json();
			if (
				next.sessions.length === 1 &&
				next.sessions[0]!.id === sessionId &&
				next.released?.length === 1 &&
				next.pendingBranches?.length === 1
			) {
				if (next.pendingBranches[0]?.file) beforeChild = next;
				else provisional = next;
			}
		}
		await rename(from, to);
	});
	try {
		await h.call("session.fork", { sessionId, entryId: h.lastUser() });
	} finally {
		capture.mockRestore();
	}
	if (!beforeChild) throw new Error("Branch copy exclusion was not observed");
	const pending = beforeChild.pendingBranches![0]!;
	const originalRow = beforeChild.sessions.find(row => row.id === sessionId);
	if (!originalRow) throw new Error("Original conversation missing from pre-branch catalog");
	if (!pending.file) throw new Error("Missing materialized copy path");
	const copyPath = transcriptPathOf({ scope: pending.scope, file: pending.file });
	expect(await Bun.file(copyPath).exists()).toBe(true);
	const copyBytes = await Bun.file(copyPath).text();
	// Leave only the pre-branch copy: move the successor transcript outside the shared store.
	const afterFork = await readCatalog(h.dataDir);
	const successor = afterFork.sessions.find(row => row.id !== sessionId);
	if (!successor) throw new Error("Fork successor was not observed");
	const successorPath = transcriptPathOf(successor);
	const isolated = await fs.mkdtemp(path.join(h.dataDir, "successor-holdout-"));
	await fs.rename(successorPath, path.join(isolated, path.basename(successorPath)));
	expect(await Bun.file(successorPath).exists()).toBe(false);
	await h.close();
	// Recreate the exact durable catalog saved after copy exclusion, before the child existed.
	expect(beforeChild.sessions.map(row => row.id)).toEqual([sessionId]);
	expect(beforeChild.released).toContain(pending.sessionId);
	if (!provisional) throw new Error("Missing pre-publication exclusion");
	await Bun.write(catalogPath, JSON.stringify(stage === "provisional" ? provisional : beforeChild));
	if (stage === "removed") {
		await fs.unlink(copyPath);
		const resume = sdk.resumeMissingManagedSessionDeletion;
		using recovery = vi
			.spyOn(sdk, "resumeMissingManagedSessionDeletion")
			.mockRejectedValueOnce(new Error("cleanup unavailable"))
			.mockImplementation(resume);
		await h.restart();
		expect(recovery).toHaveBeenCalledWith(copyPath, pending.sessionId);
		expect((await readCatalog(h.dataDir)).pendingBranches).toEqual(beforeChild.pendingBranches);
		expect((await readCatalog(h.dataDir)).released).toContain(pending.sessionId);
		await h.restart();
		const cleaned = await readCatalog(h.dataDir);
		expect(cleaned.pendingBranches).toBeUndefined();
		expect(cleaned.released ?? []).not.toContain(pending.sessionId);
		expect(await Bun.file(sourcePath).text()).toBe(sourceBytes);
		return;
	}
	const assertRecovered = async () => {
		await h.call("bootstrap");
		await h.refreshed();
		const catalog = await readCatalog(h.dataDir);
		expect(catalog.sessions.find(row => row.id === sessionId)).toEqual(originalRow);
		const copies = catalog.sessions.filter(row => row.sessionId === pending.sessionId || row.file === pending.file);
		expect(copies).toHaveLength(1);
		expect(copies[0]).toMatchObject({
			projectId: h.project.id,
			scope: pending.scope,
			file: pending.file,
			sessionId: pending.sessionId,
		});
		expect(catalog.pendingBranches ?? []).toEqual([]);
		expect(catalog.released ?? []).not.toContain(pending.sessionId);
		const shown = h.snapshot().sessions;
		expect(shown.map(item => item.id).sort()).toEqual([sessionId, copies[0]!.id].sort());
		expect(shown.filter(item => item.id === copies[0]!.id)).toHaveLength(1);
		expect(await Bun.file(sourcePath).text()).toBe(sourceBytes);
		expect(await Bun.file(copyPath).text()).toBe(copyBytes);
		return copies[0]!.id;
	};
	await h.restart();
	const copyRowId = await assertRecovered();
	await h.restart();
	expect(await assertRecovered()).toBe(copyRowId);
});

test("a failed managed inventory keeps an unpublished branch excluded until a complete listing retires it", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	const sourceId = h.sdk().sessionId;
	const branchSessionId = crypto.randomUUID();
	const unrelatedReleasedId = crypto.randomUUID();
	const catalogPath = path.join(h.dataDir, "catalog.json");
	await h.close();
	const catalog = await readCatalog(h.dataDir);
	const originalRow = catalog.sessions.find(row => row.id === sessionId);
	if (!originalRow) throw new Error("Original conversation row missing");
	catalog.pendingBranches = [{ projectId: h.project.id, scope: "managed", sourceId, sessionId: branchSessionId }];
	catalog.released = [...(catalog.released ?? []), branchSessionId, unrelatedReleasedId];
	await Bun.write(catalogPath, JSON.stringify(catalog));
	{
		using listing = vi.spyOn(sdk, "listManagedSessionCandidates").mockResolvedValue({
			kind: "error",
			code: "scan_failed",
			message: "managed inventory unavailable",
		});
		await h.restart();
		expect(listing).toHaveBeenCalled();
	}
	const held = await readCatalog(h.dataDir);
	expect(held.pendingBranches).toEqual(catalog.pendingBranches);
	expect(held.released).toContain(branchSessionId);
	expect(held.released).toContain(unrelatedReleasedId);
	expect(held.sessions.find(row => row.id === sessionId)).toEqual(originalRow);
	await h.restart();
	const retired = await readCatalog(h.dataDir);
	expect(retired.pendingBranches).toBeUndefined();
	expect(retired.released ?? []).not.toContain(branchSessionId);
	expect(retired.released).toContain(unrelatedReleasedId);
	expect(retired.sessions.find(row => row.id === sessionId)).toEqual(originalRow);
});

test("a fork made before released identities were recorded still hides its private ancestor", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	const fork = await h.call<{ session: DesktopSession }>("session.fork", { sessionId, entryId: h.lastUser() });
	const rows = h.snapshot().sessions.map(session => session.id);
	await h.close();
	// An older build kept no released list: only the fork's lineage marks the copy it was cut from.
	const catalog = await readCatalog(h.dataDir);
	delete catalog.released;
	await Bun.write(path.join(h.dataDir, "catalog.json"), JSON.stringify(catalog));
	await h.restart();
	await h.call("bootstrap");
	await h.refreshed();
	expect(h.snapshot().sessions.map(session => session.id)).toEqual(rows);
	expect(rows).toEqual([sessionId, fork.session.id]);
});

test("a refresh during a new conversation's creation does not list its transcript a second time", async () => {
	const h = await controlledFixture();
	const write = h.holdNextWrite();
	const creating = h.call<DesktopSession>("session.create", { projectId: h.project.id });
	// The new transcript is on disk, and its catalog row does not name it yet.
	await write.entered;
	await h.call("bootstrap");
	await h.refreshed();
	write.release();
	const created = await creating;
	expect(
		h
			.snapshot()
			.sessions.map(session => session.id)
			.sort(),
	).toEqual([h.session.id, created.id].sort());
});

test("a catalog save during a new conversation's materialization does not persist its fileless row", async () => {
	const h = await controlledFixture();
	const write = h.holdNextWrite();
	const creating = h.call<DesktopSession>("session.create", { projectId: h.project.id });
	let saved: SharedCatalog | undefined;
	try {
		// The new transcript is on disk, but its catalog row does not name it yet.
		await write.entered;
		// An unrelated operation saves the catalog while creation still materializes.
		await h.call("session.rename", { sessionId: h.session.id, title: "Kept while creating" });
		saved = await readCatalog(h.dataDir);
	} finally {
		write.release();
	}
	const created = await creating;
	// The in-progress fileless row is not committed, while the unrelated rows and change are.
	expect(saved?.sessions.map(row => row.id)).toEqual([h.session.id]);
	expect(saved?.sessions[0]?.title).toBe("Kept while creating");
	expect(saved?.projects.map(project => project.id)).toContain(h.project.id);
	const after = await readCatalog(h.dataDir);
	expect(after.sessions.map(row => row.id).sort()).toEqual([h.session.id, created.id].sort());
	expect(after.sessions.find(row => row.id === created.id)?.file).toBeTruthy();
});

for (const failCompensation of [false, true]) {
	test.if(process.platform !== "win32")(
		`creation rollback syncs row removal before cleanup (compensation fails: ${failCompensation})`,
		async () => {
			const h = await controlledFixture();
			const open = fs.open;
			let transcript: string | undefined;
			let presentDuringCompensation: boolean | undefined;
			using observed = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
				const handle = await open(name, flags, mode);
				if (name !== h.dataDir) return handle;
				const sync = handle.sync.bind(handle);
				handle.sync = async () => {
					const row = (await readCatalog(h.dataDir)).sessions.find(item => item.id !== h.session.id);
					if (row && !transcript) {
						transcript = path.join(h.agentDir, "sessions", row.file);
						throw new Error("publication sync failed");
					}
					if (!row && transcript && presentDuringCompensation === undefined) {
						presentDuringCompensation = await Bun.file(transcript).exists();
						if (failCompensation) throw new Error("compensation sync failed");
					}
					await sync();
				};
				return handle;
			});
			await expect(h.call("session.create", { projectId: h.project.id })).rejects.toThrow(
				failCompensation ? "Session publication and owned cleanup failed" : "directory sync failed",
			);
			observed.mockRestore();
			expect(presentDuringCompensation).toBe(true);
			if (!transcript) throw new Error("No published transcript");
			expect(await Bun.file(transcript).exists()).toBe(failCompensation);
			expect((await readCatalog(h.dataDir)).sessions.map(row => row.id)).toEqual([h.session.id]);
			await h.restart("directory sync failed", failCompensation ? 2 : 1);
		},
	);
}

test("a released conversation never shows a credential the app knows, in its view or its history", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	const secret = "sk-desktop-released-0123456789abcdef";
	// The Host learns the key; the provider is unknown, so the save itself is refused.
	await respond(h, "auth.setKey", { provider: "unknown-provider", key: secret });
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	// The terminal writes the key into the conversation: a prompt, a tool call's arguments, its output.
	const terminal = h.track(await resumeAsTerminal(file, h.projectDir, h.agentDir));
	const usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	// Long enough that the view (8,000 characters) or a history page (32,000) keeps only its end, and
	// the cut falls inside the key: masking must see the whole text before the cut, or the key's end
	// would survive it.
	const straddling = (keep: number) => `${"a".repeat(100)}${secret}${"b".repeat(keep - 10)}`;
	terminal.appendMessage({
		role: "user",
		content: [{ type: "text", text: straddling(8_000) }],
		timestamp: Date.now(),
	});
	terminal.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: `curl -H 'Bearer ${secret}'` } }],
		api: "openai-completions",
		provider: "terminal-fixture",
		model: "terminal-model",
		stopReason: "toolUse",
		timestamp: Date.now(),
		usage,
	});
	terminal.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: straddling(32_000) }],
		isError: false,
		timestamp: Date.now(),
	});
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	const from = h.frames.length;
	const selected = await h.call<DesktopSession>("session.select", { sessionId });
	const history = await h.call<DesktopHistory>("history.get", { sessionId, offset: 0, limit: 50 });
	// The rows are there, with the key masked where it appeared.
	expect(JSON.stringify(selected.messages)).toContain("[redacted]");
	expect(JSON.stringify(history.messages)).toContain("[redacted]");
	const tail = secret.slice(-10);
	for (const shown of [JSON.stringify(selected), JSON.stringify(history), JSON.stringify(h.frames.slice(from))]) {
		expect(shown).not.toContain(secret);
		expect(shown).not.toContain(tail);
	}
});

test("a released conversation never shows another conversation's transcript found at its path", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	const other = h.track(
		SessionManager.create(h.projectDir, SessionManager.managedDestination(h.projectDir, h.agentDir)),
	);
	other.appendMessage({
		role: "user",
		content: [{ type: "text", text: "someone else's turn" }],
		timestamp: Date.now(),
	});
	await other.ensureOnDisk();
	await other.flush();
	// Another conversation's transcript now sits at the recorded path.
	await Bun.write(file, await Bun.file(other.getSessionFile()!).text());
	const history = await h.call<DesktopHistory>("history.get", { sessionId, offset: 0, limit: 50 });
	expect(JSON.stringify(history.messages)).not.toContain("someone else's turn");
	// Continuing here would take it back, and the SDK refuses a transcript that is not this conversation's.
	await expect(h.call("session.continue", { sessionId })).rejects.toThrow("does not match");
	const shown = h.snapshot().sessions.find(session => session.id === sessionId);
	expect(JSON.stringify(shown?.messages)).not.toContain("someone else's turn");
});

test("refreshing the workspace does not list a branch fork's private ancestor as a conversation", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "first turn" });
	await h.call("prompt", { sessionId, text: "second turn" });
	const fork = await h.call<{ session: DesktopSession }>("session.fork", { sessionId, entryId: h.lastUser() });
	const rows = h.snapshot().sessions.map(session => session.id);
	expect(rows).toEqual([sessionId, fork.session.id]);
	// The SDK keeps the full copy the branch was cut from; only the branch is the user's conversation.
	await h.call("bootstrap");
	await h.refreshed();
	expect(h.snapshot().sessions.map(session => session.id)).toEqual(rows);
	await h.restart();
	await h.call("bootstrap");
	await h.refreshed();
	expect(h.snapshot().sessions.map(session => session.id)).toEqual(rows);
	// Nor does the copy surface once the branch itself is deleted.
	await h.call("session.delete", { sessionId: fork.session.id });
	await h.call("bootstrap");
	await h.refreshed();
	expect(h.snapshot().sessions.map(session => session.id)).toEqual([sessionId]);
});

test("an existing private transcript keeps opening in place after the store change", async () => {
	const h = await fixture();
	const privateDirectory = path.join(h.dataDir, "sessions");
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const legacy = SessionManager.create(
		h.projectDir,
		SessionManager.explicitDestination(path.join(privateDirectory, project.id)),
	);
	h.track(legacy);
	legacy.appendMessage({
		role: "user",
		content: [{ type: "text", text: "written before the store change" }],
		timestamp: Date.now(),
	});
	await legacy.ensureOnDisk();
	await legacy.flush();
	const legacyFile = legacy.getSessionFile();
	if (!legacyFile) throw new Error("Legacy transcript was not persisted");
	await legacy.closeStrict();
	const legacyId = crypto.randomUUID();
	await Bun.write(
		path.join(h.dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [
				{
					id: legacyId,
					projectId: project.id,
					title: "Legacy conversation",
					starred: false,
					file: path.relative(privateDirectory, legacyFile),
				},
			],
		}),
	);
	await h.restart();
	await h.call("project.open", { path: h.projectDir });
	await h.call("session.select", { sessionId: legacyId });
	const history = await h.call<DesktopHistory>("history.get", { sessionId: legacyId });
	expect(JSON.stringify(history.messages)).toContain("written before the store change");
	expect(await Bun.file(legacyFile).exists()).toBe(true);
});

test("a legacy private transcript keeps its data on unverifiable replay and resolves its identity when loaded", async () => {
	const h = await fixture();
	const privateDirectory = path.join(h.dataDir, "sessions");
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const legacy = SessionManager.create(
		h.projectDir,
		SessionManager.explicitDestination(path.join(privateDirectory, project.id)),
	);
	h.track(legacy);
	legacy.appendMessage({
		role: "user",
		content: [{ type: "text", text: "written before trusted transcript identities" }],
		timestamp: Date.now(),
	});
	await legacy.ensureOnDisk();
	await legacy.flush();
	const legacyFile = legacy.getSessionFile();
	if (!legacyFile) throw new Error("Legacy transcript was not persisted");
	const legacySessionId = legacy.getSessionId();
	await legacy.closeStrict();
	const bytes = await Bun.file(legacyFile).text();
	const legacyId = crypto.randomUUID();
	const file = path.relative(privateDirectory, legacyFile);
	const stat = await fs.stat(legacyFile);
	const transcriptFingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	const catalogPath = path.join(h.dataDir, "catalog.json");
	await Bun.write(
		catalogPath,
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [
				{
					id: legacyId,
					projectId: project.id,
					title: "Legacy conversation",
					starred: false,
					file,
				},
			],
			pendingDeletes: [
				{
					id: legacyId,
					file,
					transcriptFingerprint,
				},
			],
		}),
	);
	using deletion = vi.spyOn(sdk, "deleteEmbeddedSession");
	await h.restart();
	await h.call("project.open", { path: h.projectDir });
	const replayed = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(replayed.sessions.some(row => row.id === legacyId)).toBe(true);
	expect(replayed.pendingDeletes ?? []).toEqual([]);
	expect(await Bun.file(legacyFile).text()).toBe(bytes);
	expect(deletion).not.toHaveBeenCalled();
	// A valid same-project replacement cannot become the old row's identity.
	const replacement = bytes.replaceAll(legacySessionId, Bun.randomUUIDv7());
	await Bun.write(legacyFile, replacement);
	await expect(h.call("session.select", { sessionId: legacyId })).rejects.toThrow("identity does not match");
	expect(await Bun.file(legacyFile).text()).toBe(replacement);
	expect(deletion).not.toHaveBeenCalled();
	await Bun.write(legacyFile, bytes);
	// Only the original SDK identity may be recorded for future exact deletion.
	await h.call("session.select", { sessionId: legacyId });
	const loaded = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string; scope?: string; sessionId?: string }>;
	};
	expect(loaded.sessions.find(row => row.id === legacyId)).toMatchObject({
		scope: "desktop",
		sessionId: legacySessionId,
	});
	await h.call("session.delete", { sessionId: legacyId });
	expect(await Bun.file(legacyFile).exists()).toBe(false);
	const deleted = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(deleted.sessions.some(row => row.id === legacyId)).toBe(false);
	expect(deleted.pendingDeletes ?? []).toEqual([]);
});

test("a missing private transcript cannot authorize cleanup or a replacement on retry", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const sessionId = crypto.randomUUID();
	const file = path.join(project.id, `${sessionId}.jsonl`);
	const transcript = path.join(h.dataDir, "sessions", file);
	const artifact = path.join(transcript.slice(0, -6), "retained.txt");
	await Bun.write(artifact, "retained");
	await Bun.write(
		path.join(h.dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [{ id: sessionId, projectId: project.id, title: "Private", starred: false, file }],
		}),
	);
	await h.restart();
	using deletion = vi.spyOn(sdk, "deleteEmbeddedSession");
	await expect(h.call("session.delete", { sessionId })).rejects.toThrow("Cannot verify cleanup");
	await Bun.write(transcript, "replacement");
	await expect(h.call("session.delete", { sessionId })).rejects.toThrow("Transcript changed");
	expect(deletion).not.toHaveBeenCalled();
	expect(await Bun.file(transcript).text()).toBe("replacement");
	expect(await Bun.file(artifact).text()).toBe("retained");
	expect(h.snapshot().sessions.some(row => row.id === sessionId)).toBe(true);
});

test("a creation interrupted before its transcript was recorded stays unplaced without creating a transcript", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const interruptedId = crypto.randomUUID();
	// A crash between the catalog write and the transcript commit leaves this row behind.
	await Bun.write(
		path.join(h.dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [
				{ id: interruptedId, projectId: project.id, title: "Interrupted", starred: false, scope: "managed" },
			],
		}),
	);
	await h.restart();
	const reopened = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	expect(reopened.id).toBe(project.id);
	expect(h.snapshot().sessions.find(item => item.id === interruptedId)?.connection).toEqual({
		state: "unavailable",
		reason: "missing",
	});
	const managedBefore = await jsonlFiles(path.join(h.agentDir, "sessions"));
	const privateBefore = await jsonlFiles(path.join(h.dataDir, "sessions"));
	await expect(h.call("session.select", { sessionId: interruptedId })).rejects.toThrow(
		"its transcript was not found in the shared conversation store",
	);
	// Opening the interrupted row must not create a private or a fresh managed transcript.
	expect(await jsonlFiles(path.join(h.agentDir, "sessions"))).toEqual(managedBefore);
	expect(await jsonlFiles(path.join(h.dataDir, "sessions"))).toEqual(privateBefore);
	const created = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const after: { sessions: Array<{ id: string; scope?: string; managed?: true; file?: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	expect(after.sessions.find(item => item.id === interruptedId)).toMatchObject({ managed: true });
	expect(after.sessions.find(item => item.id === interruptedId)?.scope).toBeUndefined();
	expect(after.sessions.find(item => item.id === interruptedId)?.file).toBeUndefined();
	expect(after.sessions.find(item => item.id === created.id)?.scope).toBe("managed");
});

test("a managed row interrupted before its transcript was recorded reconciles to its original managed transcript", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const original = h.track(
		SessionManager.create(h.projectDir, SessionManager.managedDestination(h.projectDir, h.agentDir)),
	);
	original.appendMessage({
		role: "user",
		content: [{ type: "text", text: "recorded in the managed store" }],
		timestamp: Date.now(),
	});
	await original.ensureOnDisk();
	await original.flush();
	const sessionId = original.getSessionId();
	const originalFile = original.getSessionFile();
	if (!originalFile) throw new Error("Expected managed transcript");
	await original.closeStrict();
	const legacyId = crypto.randomUUID();
	await Bun.write(
		path.join(h.dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [
				{
					id: legacyId,
					projectId: project.id,
					title: "Interrupted managed",
					starred: false,
					scope: "managed",
					sessionId,
				},
			],
		}),
	);
	await h.restart();
	await h.call("project.open", { path: h.projectDir });
	const managedBefore = await jsonlFiles(path.join(h.agentDir, "sessions"));
	const privateBefore = await jsonlFiles(path.join(h.dataDir, "sessions"));
	await h.call("session.select", { sessionId: legacyId });
	const history = await h.call<DesktopHistory>("history.get", { sessionId: legacyId });
	expect(JSON.stringify(history.messages)).toContain("recorded in the managed store");
	expect(await jsonlFiles(path.join(h.agentDir, "sessions"))).toEqual(managedBefore);
	expect(await jsonlFiles(path.join(h.dataDir, "sessions"))).toEqual(privateBefore);
	expect(await Bun.file(originalFile).text()).toContain("recorded in the managed store");
	const catalog: {
		sessions: Array<{ id: string; scope?: string; managed?: true; file?: string; sessionId?: string }>;
	} = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
	const row = catalog.sessions.find(item => item.id === legacyId);
	expect(row).toMatchObject({
		scope: "managed",
		sessionId,
		file: path.relative(path.join(h.agentDir, "sessions"), originalFile),
	});
	expect(row?.managed).toBeUndefined();
});

test("a private creation interrupted before its transcript was recorded still opens in the private store", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const legacyId = crypto.randomUUID();
	const desktopId = crypto.randomUUID();
	await Bun.write(
		path.join(h.dataDir, "catalog.json"),
		JSON.stringify({
			version: 1,
			projects: [{ id: project.id, name: "project", path: h.projectDir }],
			sessions: [
				{ id: legacyId, projectId: project.id, title: "Private without scope", starred: false },
				{ id: desktopId, projectId: project.id, title: "Desktop without file", starred: false, scope: "desktop" },
			],
		}),
	);
	await h.restart();
	await h.call("project.open", { path: h.projectDir });
	const managedBefore = await jsonlFiles(path.join(h.agentDir, "sessions"));
	for (const sessionId of [legacyId, desktopId])
		expect((await h.call<DesktopSession>("session.select", { sessionId })).connection).toEqual({
			state: "connected",
		});
	expect(await jsonlFiles(path.join(h.agentDir, "sessions"))).toEqual(managedBefore);
	const catalog: { sessions: Array<{ id: string; scope?: string; managed?: true; file?: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	for (const sessionId of [legacyId, desktopId]) {
		const row = catalog.sessions.find(item => item.id === sessionId);
		expect(row).toMatchObject({ scope: "desktop" });
		expect(row?.managed).toBeUndefined();
		if (!row?.file) throw new Error("Expected a persisted private transcript");
		expect(await Bun.file(path.join(h.dataDir, "sessions", row.file)).exists()).toBe(true);
	}
});

test("deleting a stale released row preserves a replacement transcript at its path", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	const other = h.track(
		SessionManager.create(h.projectDir, SessionManager.managedDestination(h.projectDir, h.agentDir)),
	);
	other.appendMessage({
		role: "user",
		content: [{ type: "text", text: "replacement turn" }],
		timestamp: Date.now(),
	});
	await other.ensureOnDisk();
	await other.flush();
	const replacementId = other.getSessionId();
	const replacementFile = other.getSessionFile()!;
	const replacementBytes = await Bun.file(replacementFile).text();
	await Bun.write(file, replacementBytes);
	await h.call("session.delete", { sessionId });
	expect(await Bun.file(file).text()).toBe(replacementBytes);
	expect(h.snapshot().sessions.map(session => session.id)).not.toContain(sessionId);
	await h.call("bootstrap");
	await h.refreshed();
	expect(h.snapshot().sessions.some(session => session.id === replacementId)).toBe(true);
});

test.skipIf(process.platform === "win32")(
	"a missing managed deletion cannot discard receipts through a replacement symlink",
	async () => {
		const h = await controlledFixture();
		const sessionId = h.session.id;
		await h.call("prompt", { sessionId, text: "app turn" });
		const receipt = h.snapshot().deliveries.find(item => item.sessionId === sessionId)!;
		expect(receipt.disposition).toBe("completed");
		const file = h.sdk().sessionFile!;
		await h.call("session.release", { sessionId });
		await fs.rm(file);
		const spill = `${file}.spill.unknown`;
		await Bun.write(spill, "preserve");
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("cleanup is pending");
		const target = path.join(h.dataDir, "other.jsonl");
		const bytes = `${JSON.stringify({ type: "session", id: crypto.randomUUID() })}\n`;
		await Bun.write(target, bytes);
		await fs.symlink(target, file);
		await h.restart();
		const saved = (await readCatalog(h.dataDir)) as SharedCatalog & { pendingDeletes?: unknown[] };
		expect(saved.sessions.map(row => row.id)).toContain(sessionId);
		expect(saved.pendingDeletes).toBeUndefined();
		expect(h.snapshot().deliveries.find(item => item.id === receipt.id)?.sessionId).toBe(sessionId);
		expect(await fs.readlink(file)).toBe(target);
		expect(await Bun.file(target).text()).toBe(bytes);
		expect(await Bun.file(spill).text()).toBe("preserve");
	},
);

test("a same-ID hard-link refusal preserves the catalog row and delivery receipts", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const receipt = h.snapshot().deliveries.find(item => item.sessionId === sessionId);
	expect(receipt?.disposition).toBe("completed");
	const sdkId = h.sdk().sessionId;
	const managedFile = h.sdk().sessionFile!;
	const transcript = await Bun.file(managedFile).text();
	await h.call("session.release", { sessionId });
	await h.close();

	// Move the row to the private store so deletion takes the exact-delete path.
	const privateRoot = path.join(h.dataDir, "sessions");
	const privateDir = path.join(privateRoot, h.project.id);
	await fs.mkdir(privateDir, { recursive: true });
	const file = path.join(privateDir, "private-session.jsonl");
	await Bun.write(file, transcript);
	await fs.rm(managedFile);
	const catalogPath = path.join(h.dataDir, "catalog.json");
	const catalog = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }>;
	};
	const row = catalog.sessions.find(item => item.id === sessionId)!;
	row.file = path.relative(privateRoot, file);
	delete row.scope;
	row.sessionId = sdkId;
	await Bun.write(catalogPath, JSON.stringify(catalog));
	await h.restart();

	const extraLink = path.join(h.dataDir, `same-session-link-${crypto.randomUUID()}`);
	const exact = FileSessionStorage.prototype.deleteSessionWithArtifactsExact;
	let linked = false;
	const spy = vi
		.spyOn(FileSessionStorage.prototype, "deleteSessionWithArtifactsExact")
		.mockImplementation(async function (this: FileSessionStorage, sessionPath, expectedSessionId) {
			if (!linked) {
				linked = true;
				await fs.link(sessionPath, extraLink);
			}
			return exact.call(this, sessionPath, expectedSessionId);
		});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow(
			"Single-link transcript authority is required for exact deletion",
		);
	} finally {
		spy.mockRestore();
	}
	expect(linked).toBe(true);
	expect((await fs.stat(file)).nlink).toBe(2);
	expect(await Bun.file(file).exists()).toBe(true);
	expect(await Bun.file(extraLink).exists()).toBe(true);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(true);
	expect(h.snapshot().deliveries.find(item => item.id === receipt!.id)?.sessionId).toBe(sessionId);
	const saved = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(saved.sessions.some(session => session.id === sessionId)).toBe(true);
	expect(saved.pendingDeletes?.map(deletion => deletion.id)).toEqual([sessionId]);

	// Losing the private path after refusal is not proof that cleanup succeeded.
	await fs.unlink(file);
	const spill = `${file}.spill.capture-unapproved`;
	await Bun.write(spill, "preserve");
	await expect(h.call("session.delete", { sessionId })).rejects.toThrow("cleanup is pending");
	await h.close();
	await h.restart();
	const replayed = (await Bun.file(catalogPath).json()) as typeof saved;
	expect(replayed.pendingDeletes?.map(deletion => deletion.id)).toEqual([sessionId]);
	expect(replayed.sessions.some(session => session.id === sessionId)).toBe(true);
	expect(await Bun.file(spill).text()).toBe("preserve");
	expect(await Bun.file(extraLink).text()).toBe(transcript);
});

test("an explicit desktop deletion refuses a same-ID append made after the host freshness check", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const managedFile = h.sdk().sessionFile!;
	const transcript = await Bun.file(managedFile).text();
	await h.call("session.release", { sessionId });
	await h.close();

	// Move the row to the explicit desktop store so deletion takes the exact-delete path.
	const privateRoot = path.join(h.dataDir, "sessions");
	const privateDir = path.join(privateRoot, h.project.id);
	await fs.mkdir(privateDir, { recursive: true });
	const file = path.join(privateDir, "private-session.jsonl");
	await Bun.write(file, transcript);
	await fs.rm(managedFile);
	const catalogPath = path.join(h.dataDir, "catalog.json");
	const catalog = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }>;
	};
	const row = catalog.sessions.find(item => item.id === sessionId)!;
	row.file = path.relative(privateRoot, file);
	row.scope = "desktop";
	row.sessionId = sdkId;
	await Bun.write(catalogPath, JSON.stringify(catalog));
	const artifacts = file.slice(0, -6);
	await Bun.write(path.join(artifacts, "keep.txt"), "owned artifact");
	const identitySize = (await fs.stat(file)).size;
	const identitySha256 = crypto
		.createHash("sha256")
		.update(await Bun.file(file).bytes())
		.digest("hex");
	await h.restart();

	const original = SessionManager.deleteExplicitCandidate.bind(SessionManager);
	const calls: Array<Parameters<typeof original>> = [];
	const spy = vi.spyOn(SessionManager, "deleteExplicitCandidate").mockImplementation(async (...args) => {
		calls.push(args);
		// The host has already checked the saved fingerprint and captured the identity the SDK
		// verifies under its claim. This writer appends to the same transcript before that claim.
		const terminal = h.track(await SessionManager.open(file, SessionManager.explicitDestination(privateDir)));
		terminal.appendMessage({
			role: "user",
			content: [{ type: "text", text: "appended after the host freshness check" }],
			timestamp: Date.now(),
		});
		await terminal.ensureOnDisk();
		await terminal.flush();
		expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
		return original(...args);
	});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow(/transcript changed/i);
	} finally {
		spy.mockRestore();
	}
	expect(calls).toHaveLength(1);
	const forwarded = calls[0]!;
	// The host and SDK forward the whole call, including the captured transcript identity.
	expect(forwarded).toHaveLength(4);
	expect(forwarded.slice(0, 3)).toEqual([file, { surface: "app" }, sdkId]);
	const expectedIdentity = forwarded[3];
	if (!expectedIdentity) throw new Error("Expected deletion identity forwarded to the SDK");
	expect(expectedIdentity.size).toBe(identitySize);
	expect(expectedIdentity.sha256).toBe(identitySha256);
	const appendedBytes = await Bun.file(file).text();
	expect(appendedBytes).toContain("appended after the host freshness check");
	expect(JSON.parse(appendedBytes.slice(0, appendedBytes.indexOf("\n"))).id).toBe(sdkId);
	expect((await fs.stat(file)).size).toBeGreaterThan(identitySize);
	expect(await Bun.file(path.join(artifacts, "keep.txt")).text()).toBe("owned artifact");
	expect((await fs.stat(artifacts)).isDirectory()).toBe(true);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(true);
	const pending = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(pending.sessions.some(item => item.id === sessionId)).toBe(true);
	expect(pending.pendingDeletes?.map(deletion => deletion.id)).toEqual([sessionId]);

	const replay = vi.spyOn(SessionManager, "deleteExplicitCandidate");
	try {
		await h.restart();
		expect(replay).not.toHaveBeenCalled();
	} finally {
		replay.mockRestore();
	}
	expect(await Bun.file(file).text()).toBe(appendedBytes);
	expect(await Bun.file(path.join(artifacts, "keep.txt")).text()).toBe("owned artifact");
	expect((await fs.stat(artifacts)).isDirectory()).toBe(true);
	const saved = (await Bun.file(catalogPath).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(saved.sessions.some(item => item.id === sessionId)).toBe(true);
	expect(saved.pendingDeletes ?? []).toEqual([]);
});

test("a failed final view save rejects startup-pending deletion and reopens with a fresh writer", async () => {
	const startupEntered = Promise.withResolvers<void>();
	const releaseStartup = Promise.withResolvers<void>();
	const createEmbedded = sdk.createEmbeddedAgentSession;
	let heldStartup = false;
	vi.spyOn(sdk, "createEmbeddedAgentSession").mockImplementation(async options => {
		const result = await createEmbedded(options);
		if (!heldStartup && !options.controlOnly) {
			heldStartup = true;
			const initializeUI = result.initializeUI.bind(result);
			vi.spyOn(result, "initializeUI").mockImplementation(async ui => {
				startupEntered.resolve();
				await releaseStartup.promise;
				return initializeUI(ui);
			});
		}
		return result;
	});
	try {
		const h = await controlledFixture();
		const sessionId = h.session.id;
		const live = h.sdk();
		const file = live.sessionFile!;
		const manager = live.sessionManager;
		live.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before failed deletion" }],
			timestamp: Date.now(),
		});
		live.agent.replaceMessages(manager.buildSessionContext().messages);
		await startupEntered.promise;
		const flush = manager.flush.bind(manager);
		let failFlush = false;
		vi.spyOn(manager, "flush").mockImplementation(async () => {
			if (!failFlush) return flush();
			failFlush = false;
			releaseStartup.resolve();
			throw new Error("final view save failed");
		});
		failFlush = true;
		try {
			await expect(h.call("session.delete", { sessionId })).rejects.toThrow(
				"Session failed to release all owned resources",
			);
		} finally {
			failFlush = false;
		}
		expect(live.sessionLifecycle.disposed).toBe(true);
		await live.awaitDisposeCompletion();
		expect(await Bun.file(file).exists()).toBe(true);
		const retained = await readCatalog(h.dataDir);
		expect(retained.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(retained.pendingDeletes ?? []).toEqual([]);
		const createdBefore = h.created.length;
		const selected = await h.call<DesktopSession>("session.select", { sessionId });
		expect(selected.id).toBe(sessionId);
		expect(h.created).toHaveLength(createdBefore + 1);
		const fresh = h.sdk();
		expect(fresh).not.toBe(live);
		expect(fresh.sessionLifecycle.disposed).toBe(false);
		expect(fresh.sessionFile).toBe(file);
		await h.call("prompt", { sessionId, text: "written by the fresh writer" });
		expect(await Bun.file(file).text()).toContain("written by the fresh writer");
	} finally {
		releaseStartup.resolve();
	}
});

test("read-only deletion persists its intent before unlinking and keeps the row on failure", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		const catalog = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string }>;
		};
		expect(catalog.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(catalog.pendingDeletes).toEqual([expect.objectContaining({ id: sessionId, sessionId: sdkId })]);
		throw new Error("simulated interruption");
	});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("simulated interruption");
	} finally {
		spy.mockRestore();
	}
	expect(await Bun.file(file).exists()).toBe(true);
	const failed = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string }>;
	};
	expect(failed.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(failed.pendingDeletes).toEqual([expect.objectContaining({ id: sessionId, sessionId: sdkId })]);
	await h.call("session.delete", { sessionId });
	expect(await Bun.file(file).exists()).toBe(false);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(after.sessions.some(row => row.id === sessionId)).toBe(false);
	expect(after.pendingDeletes ?? []).toEqual([]);
});

test.each([
	["connected", false],
	["released", true],
] as const)("a retried %s deletion refuses a transcript replaced at the path and keeps its pending fingerprint", async (_state, released) => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const file = h.sdk().sessionFile!;
	if (released) await h.call("session.release", { sessionId });
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		const catalog = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
		};
		expect(catalog.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(catalog.pendingDeletes).toEqual([expect.objectContaining({ id: sessionId, sessionId: sdkId })]);
		throw new Error("simulated interruption");
	});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("simulated interruption");
	} finally {
		spy.mockRestore();
	}
	expect(h.snapshot().sessions.find(session => session.id === sessionId)?.connection?.state).toBe(
		released ? "released" : "connected",
	);
	const originalBytes = await Bun.file(file).text();
	const originalStat = await fs.stat(file);
	const failed = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(failed.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(failed.pendingDeletes).toEqual([
		expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: expect.any(String) }),
	]);
	const originalFingerprint = failed.pendingDeletes![0]!.transcriptFingerprint!;
	const preserved = path.join(h.dataDir, "preserved-transcript.original");
	await fs.rename(file, preserved);
	await Bun.write(file, originalBytes);
	const replacementStat = await fs.stat(file);
	expect(replacementStat.ino).not.toBe(originalStat.ino);
	expect(JSON.parse(originalBytes.slice(0, originalBytes.indexOf("\n"))).id).toBe(sdkId);
	expect(await Bun.file(preserved).text()).toBe(originalBytes);
	await expect(h.call("session.delete", { sessionId })).rejects.toThrow(
		"Transcript changed since deletion was requested",
	);
	expect(await Bun.file(file).text()).toBe(originalBytes);
	expect(await Bun.file(preserved).text()).toBe(originalBytes);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(true);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(after.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(after.pendingDeletes).toEqual([
		expect.objectContaining({
			id: sessionId,
			sessionId: sdkId,
			transcriptFingerprint: originalFingerprint,
		}),
	]);
});

test.each([
	false,
	true,
])("losing the original during catalog persistence never dispatches a fresh transcript delete (spill: %s)", async spill => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	const catalog = path.join(h.dataDir, "catalog.json");
	const rename = fs.rename;
	let removed = false;
	using _save = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to !== catalog || removed) return;
		const saved = (await Bun.file(catalog).json()) as { pendingDeletes?: Array<{ id: string }> };
		if (!saved.pendingDeletes?.some(item => item.id === sessionId)) return;
		await fs.rename(file, `${file}.original`);
		if (spill) await Bun.write(`${file}.spill.unknown`, "preserve");
		removed = true;
	});
	using deletion = vi.spyOn(sdk, "deleteEmbeddedSession");
	if (spill) {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("cleanup is pending");
		await h.restart();
		const saved = await readCatalog(h.dataDir);
		expect(saved.sessions.map(row => row.id)).toContain(sessionId);
		expect(saved.pendingDeletes?.map(item => item.id)).toContain(sessionId);
		expect(await Bun.file(`${file}.spill.unknown`).text()).toBe("preserve");
		expect(deletion).not.toHaveBeenCalled();
		await fs.unlink(`${file}.spill.unknown`);
	}
	await h.call("session.delete", { sessionId });
	expect(removed).toBe(true);
	expect(deletion).not.toHaveBeenCalled();
	expect(await Bun.file(`${file}.original`).exists()).toBe(true);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(false);
});

test("a retried deletion clears the row when the original transcript vanished after failure", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const file = h.sdk().sessionFile!;
	await h.call("session.release", { sessionId });
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		const catalog = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
		};
		expect(catalog.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(catalog.pendingDeletes).toEqual([expect.objectContaining({ id: sessionId, sessionId: sdkId })]);
		throw new Error("simulated interruption");
	});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("simulated interruption");
	} finally {
		spy.mockRestore();
	}
	const failed = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(failed.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(failed.pendingDeletes).toEqual([
		expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: expect.any(String) }),
	]);
	await fs.rm(file);
	expect(await Bun.file(file).exists()).toBe(false);
	await h.call("session.delete", { sessionId });
	expect(await Bun.file(file).exists()).toBe(false);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(false);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(after.sessions.some(row => row.id === sessionId)).toBe(false);
	expect(after.pendingDeletes ?? []).toEqual([]);
});

test("a connected deletion retry succeeds while its transcript is unchanged", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const file = h.sdk().sessionFile!;
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		const catalog = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string }>;
		};
		expect(catalog.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(catalog.pendingDeletes).toEqual([expect.objectContaining({ id: sessionId, sessionId: sdkId })]);
		throw new Error("simulated interruption");
	});
	try {
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("simulated interruption");
	} finally {
		spy.mockRestore();
	}
	expect(await Bun.file(file).exists()).toBe(true);
	expect(h.snapshot().sessions.find(session => session.id === sessionId)?.connection).toEqual({ state: "connected" });
	const failed = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(failed.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(failed.pendingDeletes).toEqual([
		expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: expect.any(String) }),
	]);
	await h.call("session.delete", { sessionId });
	expect(await Bun.file(file).exists()).toBe(false);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(false);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(after.sessions.some(row => row.id === sessionId)).toBe(false);
	expect(after.pendingDeletes ?? []).toEqual([]);
});

test.if(process.platform !== "win32")(
	"a published deletion with failed directory sync warns about replay and stays pending",
	async () => {
		const h = await controlledFixture();
		const sessionId = h.session.id;
		await h.call("prompt", { sessionId, text: "preserve until replay" });
		const file = h.sdk().sessionFile!;
		await h.call("session.release", { sessionId });
		const open = fs.open;
		using observed = vi.spyOn(fs, "open").mockImplementation(async (name, flags, mode) => {
			const handle = await open(name, flags, mode);
			if (name === h.dataDir && (await readCatalog(h.dataDir)).pendingDeletes?.length) {
				handle.sync = async () => {
					throw new Error("directory sync failed");
				};
			}
			return handle;
		});
		await expect(h.call("session.delete", { sessionId })).rejects.toThrow("Deletion may complete on restart");
		observed.mockRestore();
		expect(await Bun.file(file).exists()).toBe(true);
		expect((await readCatalog(h.dataDir)).pendingDeletes?.[0]?.id).toBe(sessionId);
		await expect(h.call("session.continue", { sessionId })).rejects.toThrow("pending deletion");
		await h.restart("directory sync failed");
		expect(await Bun.file(file).exists()).toBe(false);
		expect((await readCatalog(h.dataDir)).pendingDeletes).toBeUndefined();
	},
);

test("a duplicate connected delete preserves the in-flight pending deletion", async () => {
	const h = await controlledFixture();
	const sessionId = h.session.id;
	await h.call("prompt", { sessionId, text: "app turn" });
	const sdkId = h.sdk().sessionId;
	const file = h.sdk().sessionFile!;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		entered.resolve();
		await release.promise;
		throw new Error("simulated interruption");
	});
	let originalFingerprint = "";
	let first: Promise<unknown> | undefined;
	let second: Promise<unknown> | undefined;
	try {
		first = h.call("session.delete", { sessionId });
		await entered.promise;
		const pending = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
		};
		expect(pending.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(pending.pendingDeletes).toEqual([
			expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: expect.any(String) }),
		]);
		originalFingerprint = pending.pendingDeletes![0]!.transcriptFingerprint!;
		second = h.call("session.delete", { sessionId });
		await expect(second).rejects.toThrow("Session not found");
		const during = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
		};
		expect(during.sessions.some(row => row.id === sessionId)).toBe(true);
		expect(during.pendingDeletes).toEqual([
			expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: originalFingerprint }),
		]);
		release.resolve();
		await expect(first).rejects.toThrow("simulated interruption");
	} finally {
		release.resolve();
		spy.mockRestore();
		await Promise.allSettled([first, second]);
	}
	expect(await Bun.file(file).exists()).toBe(true);
	expect(h.snapshot().sessions.some(session => session.id === sessionId)).toBe(true);
	await expect(h.call("prompt", { sessionId, text: "must not open" })).rejects.toThrow("pending deletion");
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(after.sessions.some(row => row.id === sessionId)).toBe(true);
	expect(after.pendingDeletes).toEqual([
		expect.objectContaining({ id: sessionId, sessionId: sdkId, transcriptFingerprint: originalFingerprint }),
	]);
});

test("concurrent deletions keep pending intents for different conversations", async () => {
	const h = await controlledFixture();
	const firstId = h.session.id;
	await h.call("prompt", { sessionId: firstId, text: "first turn" });
	const firstSdkId = h.sdk().sessionId;
	const firstFile = h.sdk().sessionFile!;
	const second = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
	await h.call("prompt", { sessionId: second.id, text: "second turn" });
	const secondSdkId = h.sdk().sessionId;
	const secondFile = h.sdk().sessionFile!;
	const bothEntered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async () => {
		calls++;
		if (calls === 2) bothEntered.resolve();
		await release.promise;
		throw new Error("simulated interruption");
	});
	let deletions: Array<Promise<unknown>> = [];
	let firstFingerprint = "";
	let secondFingerprint = "";
	try {
		deletions = [firstId, second.id].map(sessionId => h.call("session.delete", { sessionId }));
		await bothEntered.promise;
		const pending = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
			sessions: Array<{ id: string }>;
			pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
		};
		expect(pending.pendingDeletes).toHaveLength(2);
		const byId = new Map(pending.pendingDeletes!.map(item => [item.id, item]));
		expect(byId.get(firstId)).toEqual(
			expect.objectContaining({ sessionId: firstSdkId, transcriptFingerprint: expect.any(String) }),
		);
		expect(byId.get(second.id)).toEqual(
			expect.objectContaining({ sessionId: secondSdkId, transcriptFingerprint: expect.any(String) }),
		);
		firstFingerprint = byId.get(firstId)!.transcriptFingerprint!;
		secondFingerprint = byId.get(second.id)!.transcriptFingerprint!;
		release.resolve();
		const outcomes = await Promise.allSettled(deletions);
		expect(
			outcomes.map(result => (result.status === "rejected" ? result.reason.message : "resolved")).sort(),
		).toEqual(["simulated interruption", "simulated interruption"]);
	} finally {
		release.resolve();
		spy.mockRestore();
		await Promise.allSettled(deletions);
	}
	expect(await Bun.file(firstFile).exists()).toBe(true);
	expect(await Bun.file(secondFile).exists()).toBe(true);
	expect(h.snapshot().sessions.map(session => session.id)).toEqual(expect.arrayContaining([firstId, second.id]));
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string; sessionId?: string; transcriptFingerprint?: string }>;
	};
	expect(after.sessions.map(row => row.id)).toEqual(expect.arrayContaining([firstId, second.id]));
	expect(after.pendingDeletes).toHaveLength(2);
	const byId = new Map(after.pendingDeletes!.map(item => [item.id, item]));
	expect(byId.get(firstId)).toEqual(
		expect.objectContaining({ sessionId: firstSdkId, transcriptFingerprint: firstFingerprint }),
	);
	expect(byId.get(second.id)).toEqual(
		expect.objectContaining({ sessionId: secondSdkId, transcriptFingerprint: secondFingerprint }),
	);
});

test("a row whose transcript another surface removed can still be deleted", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const catalog: { sessions: Array<{ id: string; file: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	const transcript = path.join(h.agentDir, "sessions", catalog.sessions[0]!.file);
	await h.call("project.close", { projectId: project.id });
	// The terminal deletes the conversation while the app still holds its row.
	await SessionManager.deleteManagedCandidate(transcript);
	await h.call("project.open", { path: h.projectDir });
	await h.call("session.delete", { sessionId: session.id });
	expect(h.snapshot().sessions).toEqual([]);
	const after: { sessions: unknown[] } = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
	expect(after.sessions).toEqual([]);
});

test("an approved managed deletion interrupted after transcript removal resumes cleanup at startup", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const manager = h.created[0]!.session.sessionManager;
	const transcript = manager.getSessionFile();
	if (!transcript) throw new Error("Expected managed transcript");
	const spill = `${transcript}.spill.capture-owned`;
	await Bun.write(spill, "owned derived spill");
	const deleteVerified = FileSessionStorage.prototype.deleteSessionVerified;
	const interrupted = vi
		.spyOn(FileSessionStorage.prototype, "deleteSessionVerified")
		.mockImplementation(async function (this: FileSessionStorage, ...args: Parameters<typeof deleteVerified>) {
			const result = await deleteVerified.apply(this, args);
			if (result.kind === "deleted") throw new Error("simulated interruption after transcript removal");
			return result;
		});
	try {
		await expect(h.call("session.delete", { sessionId: session.id })).rejects.toThrow(
			"simulated interruption after transcript removal",
		);
	} finally {
		interrupted.mockRestore();
	}
	expect(await Bun.file(transcript).exists()).toBe(false);
	expect(await Bun.file(spill).text()).toBe("owned derived spill");
	const pending = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(pending.sessions.some(row => row.id === session.id)).toBe(true);
	expect(pending.pendingDeletes?.map(item => item.id)).toEqual([session.id]);
	await h.restart();
	expect(await Bun.file(spill).exists()).toBe(false);
	expect(h.snapshot().sessions).toEqual([]);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(after.sessions).toEqual([]);
	expect(after.pendingDeletes ?? []).toEqual([]);
});

test("an unapproved artifact payload beside a missing managed transcript is preserved and reported", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const manager = h.created[0]!.session.sessionManager;
	const transcript = manager.getSessionFile();
	const artifacts = manager.getArtifactsDir();
	if (!transcript || !artifacts) throw new Error("Expected managed transcript and artifact scope");
	const retained = path.join(artifacts, "retained-output.txt");
	await Bun.write(retained, "owned derived artifact");
	await h.restart();
	await fs.rm(transcript);
	await expect(h.call("session.delete", { sessionId: session.id })).rejects.toThrow();
	expect(await Bun.file(retained).text()).toBe("owned derived artifact");
	expect((await fs.stat(artifacts)).isDirectory()).toBe(true);
	expect(h.snapshot().sessions.some(row => row.id === session.id)).toBe(true);
	const after = (await Bun.file(path.join(h.dataDir, "catalog.json")).json()) as {
		sessions: Array<{ id: string }>;
		pendingDeletes?: Array<{ id: string }>;
	};
	expect(after.sessions.some(row => row.id === session.id)).toBe(true);
	expect(after.pendingDeletes?.map(item => item.id)).toEqual([session.id]);
});

test("deleting a live conversation whose transcript vanished disposes the session it still owns", async () => {
	const h = await fixture();
	const project = await h.call<DesktopProject>("project.open", { path: h.projectDir });
	const session = await h.call<DesktopSession>("session.create", { projectId: project.id });
	const catalog: { sessions: Array<{ id: string; file: string }> } = await Bun.file(
		path.join(h.dataDir, "catalog.json"),
	).json();
	const transcript = path.join(h.agentDir, "sessions", catalog.sessions[0]!.file);
	const owned = h.created[0]!.session;
	expect(owned.isDisposed).toBe(false);
	// Another surface removes the file while this host still owns the live session.
	await fs.rm(transcript);
	await h.call("session.delete", { sessionId: session.id });
	await owned.awaitDisposeCompletion();
	expect(owned.isDisposed).toBe(true);
	expect(h.snapshot().sessions).toEqual([]);
	// The owned SDK session is gone, so its catalog id is no longer addressable.
	await expect(h.call("history.get", { sessionId: session.id })).rejects.toThrow("Session not found");
});
