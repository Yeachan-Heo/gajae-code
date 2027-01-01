import { afterEach, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { Effort, type Model } from "@gajae-code/ai";
import { AsyncJobManager } from "../src/async/job-manager";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import {
	ManagedAppendIdentityMismatchError,
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";
import { SessionClaimSet } from "../src/session/internal/session-claim-set";
import { getSessionMessageEntryId, SessionManager } from "../src/session/session-manager";
import { SessionHeldError } from "../src/session/session-owner-holder";
import { beginSessionTitleGeneration, isSessionTitleGenerationCurrent } from "../src/utils/session-title-generation";

const roots: string[] = [];
const executorModel: Model = {
	id: "executor",
	name: "Executor",
	api: "anthropic-messages",
	provider: "test-provider",
	baseUrl: "https://example.invalid",
	reasoning: true,
	thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.High },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
};
afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function makeRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-append-identity-"));
	roots.push(root);
	return root;
}

it.skipIf(process.platform !== "darwin")(
	"keeps the same-byte winner installed after the path-backed append check",
	async () => {
		const root = await makeRoot();
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		try {
			const file = path.join(root, "session.jsonl");
			const winner = path.join(root, "winner");
			await Bun.write(file, "unchanged\n");
			await Bun.write(winner, "unchanged\n");
			const winnerStat = await fs.stat(winner, { bigint: true });
			const expected = store.captureBoundedAppendExpectation("session.jsonl");
			if (!expected) throw new Error("Missing expectation");
			let swapped = false;
			const raced = {
				...expected,
				get sha256() {
					// The descriptor has already been captured. Swap the name before the copy.
					if (!swapped) fsSync.renameSync(winner, file);
					swapped = true;
					return expected.sha256;
				},
			};
			expect(() => store.appendExpectedSync("session.jsonl", Buffer.from("suffix\n"), raced)).toThrow(
				/identity_mismatch/,
			);
			expect(swapped).toBe(true);
			expect((await fs.stat(file, { bigint: true })).ino).toBe(winnerStat.ino);
			expect(await Bun.file(file).text()).toBe("unchanged\n");
		} finally {
			store.close();
		}
	},
);

it("throws the typed pre-write rejection when the append expectation no longer matches", async () => {
	const root = await makeRoot();
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
	try {
		await Bun.write(path.join(root, "session.jsonl"), "original\n");
		const expected = store.captureBoundedAppendExpectation("session.jsonl");
		if (!expected) throw new Error("Missing expectation");
		await Bun.write(path.join(root, "successor"), "winner\n");
		await fs.rename(path.join(root, "successor"), path.join(root, "session.jsonl"));
		expect(() => store.appendExpectedSync("session.jsonl", Buffer.from("loser\n"), expected)).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		expect(await Bun.file(path.join(root, "session.jsonl")).text()).toBe("winner\n");
	} finally {
		store.close();
	}
});

it.each([
	false,
	true,
])("disposes a rejected append without rewriting the winner (flush first: %s)", async flushFirst => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		const winner = await Bun.file(file).text();
		await Bun.write(`${file}.successor`, winner);
		await fs.rename(`${file}.successor`, file);
		expect(() => manager.appendMessage({ role: "user", content: "loser", timestamp: 2 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		if (flushFirst) expect(await manager.flushAndCloseStrict()).toEqual({ kind: "closed" });
		await expect(session.dispose()).resolves.toBeUndefined();
		expect(await manager.closeStrict()).toEqual({ kind: "closed" });
		expect(await Bun.file(file).text()).toBe(winner);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("keeps the successor's transcript and resumes it after a rejected append", async () => {
	const root = await makeRoot();
	const agentDir = path.join(root, "agent");
	const destination = SessionManager.managedDestination(root, agentDir);
	const manager = SessionManager.create(root, destination);
	let sessionFile: string | undefined;
	try {
		manager.appendMessage({ role: "user", content: "kept-before-resume", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		sessionFile = file;

		// A second process resumes the same transcript and appends through its own
		// writer. Reproduces the concurrent-writer condition behind the original
		// `managed_append_identity_mismatch` crash without touching the filesystem
		// outside the store's own append path.
		const successor = await SessionManager.open(file, destination);
		try {
			successor.appendMessage({ role: "user", content: "appended-by-successor", timestamp: 2 });
			await successor.flush();
		} finally {
			await successor.close();
		}
		const winnerBytes = await Bun.file(file).text();

		expect(() => manager.appendMessage({ role: "user", content: "rejected-loser", timestamp: 3 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		expect(manager.getAppendIdentityMismatch()).toBeInstanceOf(ManagedAppendIdentityMismatchError);
		// The fence is pre-write: the loser wrote no bytes and the winner's records stay.
		expect(await Bun.file(file).text()).toBe(winnerBytes);
		expect(await manager.closeStrict()).toEqual({ kind: "closed" });
	} finally {
		await manager.close().catch(() => {});
	}

	// Resume path: a fresh process reads every record the winner persisted.
	if (!sessionFile) throw new Error("Missing transcript");
	const resumed = await SessionManager.open(sessionFile, destination);
	try {
		const userTexts = resumed
			.getEntries()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "user" ? [String(entry.message.content)] : [],
			);
		expect(userTexts).toEqual(["kept-before-resume", "appended-by-successor"]);
	} finally {
		await resumed.close();
	}
});

it("warns the operator once when the managed append fence rejects", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	const notices: { level: string; message: string; source?: string }[] = [];
	session.subscribe(event => {
		if (event.type === "notice") notices.push({ level: event.level, message: event.message, source: event.source });
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		const winner = await Bun.file(file).text();
		await Bun.write(`${file}.successor`, winner);
		await fs.rename(`${file}.successor`, file);

		// Every later append fails against the same sticky error; the operator is
		// told once instead of the session running on without a transcript.
		expect(() => manager.appendMessage({ role: "user", content: "loser-1", timestamp: 2 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		expect(() => manager.appendMessage({ role: "user", content: "loser-2", timestamp: 3 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		await Bun.sleep(10);
		expect(notices).toEqual([
			{
				level: "error",
				message: new ManagedAppendIdentityMismatchError("session.jsonl").operatorMessage,
				source: "session-persistence",
			},
		]);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("warns once for a loss on each transcript after adopting a new session", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "session-persistence") notices.push(event.message);
	});
	try {
		manager.appendMessage({ role: "user", content: "first transcript", timestamp: 1 });
		await manager.ensureOnDisk();
		const firstFile = manager.getSessionFile();
		if (!firstFile) throw new Error("Missing transcript");
		await replaceTranscript(firstFile);
		expect(() => manager.appendMessage({ role: "user", content: "loser-first", timestamp: 2 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		await manager.newSession();
		manager.appendMessage({ role: "user", content: "second transcript", timestamp: 3 });
		await manager.ensureOnDisk();
		const secondFile = manager.getSessionFile();
		if (!secondFile || secondFile === firstFile) throw new Error("Expected a switched transcript");
		await replaceTranscript(secondFile);
		expect(() => manager.appendMessage({ role: "user", content: "loser-second", timestamp: 4 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		await Bun.sleep(10);
		expect(notices).toEqual([
			new ManagedAppendIdentityMismatchError("session.jsonl").operatorMessage,
			new ManagedAppendIdentityMismatchError("session.jsonl").operatorMessage,
		]);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("warns after same-path recovery of an ignored generic persistence failure", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "session-persistence") notices.push(event.message);
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		const spy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
			.mockImplementationOnce(() => {
				throw new Error("uncertain managed append");
			});
		expect(() => manager.appendMessage({ role: "user", content: "failed", timestamp: 2 })).toThrow();
		spy.mockRestore();

		// The generic failure is ignored by the session notice observer; successful
		// recovery adopts the still-valid transcript before a later peer replacement.
		await manager.recoverPersistenceFailure();
		await replaceTranscript(file);
		expect(() => manager.appendMessage({ role: "user", content: "loser", timestamp: 3 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		await Bun.sleep(10);
		expect(notices).toEqual([new ManagedAppendIdentityMismatchError("session.jsonl").operatorMessage]);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("keeps ownership-loss guidance after a generic failure before an observer is attached", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		const spy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
			.mockImplementationOnce(() => {
				throw new Error("uncertain managed append");
			});
		expect(() => manager.appendMessage({ role: "user", content: "failed", timestamp: 2 })).toThrow();
		spy.mockRestore();

		// No observer is attached yet; recovery must not consume the notice latch.
		await manager.recoverPersistenceFailure();
		const session = new AgentSession({
			agent: new Agent(),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "session-persistence") notices.push(event.message);
		});
		try {
			await replaceTranscript(file);
			expect(() => manager.appendMessage({ role: "user", content: "loser", timestamp: 3 })).toThrow(
				ManagedAppendIdentityMismatchError,
			);
			await Bun.sleep(10);
			expect(notices).toEqual([new ManagedAppendIdentityMismatchError("session.jsonl").operatorMessage]);
		} finally {
			await session.dispose();
		}
	} finally {
		auth.close();
	}
});

// A peer replaced the transcript: the expected-identity fence refuses the next append.
async function replaceTranscript(file: string): Promise<void> {
	await Bun.write(`${file}.successor`, await Bun.file(file).text());
	await fs.rename(`${file}.successor`, file);
}

// The native append gave up waiting for another writer's hold (Linux-only natively).
async function holdTranscriptBusy(): Promise<void> {
	vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync").mockImplementationOnce(() => {
		throw new Error("transcript_busy");
	});
}

// Another process holds the session: enforce's write gate refuses before any write.
async function holdSessionElsewhere(): Promise<void> {
	vi.spyOn(SessionClaimSet.prototype, "checkWrite").mockImplementationOnce(() => {
		throw new SessionHeldError("peer-session");
	});
}

it.each([
	{ refusal: "identity mismatch", refuse: replaceTranscript, error: ManagedAppendIdentityMismatchError },
	{ refusal: "transcript_busy", refuse: holdTranscriptBusy, error: "transcript_busy" },
	{ refusal: "session held", refuse: holdSessionElsewhere, error: SessionHeldError },
])("leaves no entry id, title invalidation or revision advance behind a refused append ($refusal)", async ({
	refuse,
	error,
}) => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		await refuse(file);
		const transcript = await Bun.file(file).text();
		const entriesBefore = manager.getEntries().map(entry => entry.id);
		const leafBefore = manager.getLeafId();
		const revisionsBefore = manager.revisionSnapshot();
		const titleGeneration = beginSessionTitleGeneration(manager);
		const loser = { role: "user" as const, content: "loser", timestamp: 2 };

		expect(() => manager.appendMessage(loser)).toThrow(error);

		expect(manager.getEntries().map(entry => entry.id)).toEqual(entriesBefore);
		expect(manager.getLeafId()).toBe(leafBefore);
		// Nothing was written, so the message must not claim a transcript entry.
		expect(getSessionMessageEntryId(loser)).toBeUndefined();
		// A pending title regeneration is still current: no newer user message landed.
		expect(isSessionTitleGenerationCurrent(manager, titleGeneration)).toBe(true);
		expect(manager.revisionSnapshot()).toEqual(revisionsBefore);
		expect(await Bun.file(file).text()).toBe(transcript);
	} finally {
		await manager.closeStrict();
	}
});

it("keeps a message's previous entry id when appending it again is refused", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	try {
		const message = { role: "user" as const, content: "original", timestamp: 1 };
		const durableId = manager.appendMessage(message);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		await replaceTranscript(file);

		expect(() => manager.appendMessage(message)).toThrow(ManagedAppendIdentityMismatchError);

		// The refused attempt's id is gone; the entry the message already owns is not.
		expect(getSessionMessageEntryId(message)).toBe(durableId);
		expect(manager.getEntry(durableId)).toBeDefined();
	} finally {
		await manager.closeStrict();
	}
});

it("retains close_unknown for a genuine managed append I/O failure", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
	await manager.ensureOnDisk();
	const failure = new Error("uncertain write");
	const spy = vi
		.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
		.mockImplementation(() => {
			throw failure;
		});
	expect(() => manager.appendMessage({ role: "user", content: "loser", timestamp: 2 })).toThrow(failure);
	spy.mockRestore();
	expect(await manager.closeStrict()).toEqual({ kind: "close_unknown", error: failure });
});

it.each([false, true])("detaches only the retired owner's observer (replacement: %s)", async replacement => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const retired = vi.fn();
	const successor = vi.fn();
	const detach = manager.setPersistErrorObserver(retired);
	if (replacement) manager.setPersistErrorObserver(successor);
	detach();
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing transcript");
		await Bun.write(`${file}.successor`, await Bun.file(file).text());
		await fs.rename(`${file}.successor`, file);
		expect(() => manager.appendMessage({ role: "user", content: "loser", timestamp: 2 })).toThrow(
			ManagedAppendIdentityMismatchError,
		);
		expect(retired).not.toHaveBeenCalled();
		expect(successor).toHaveBeenCalledTimes(replacement ? 1 : 0);
	} finally {
		await manager.closeStrict();
	}
});

it.each([false, true])("releases observer registrations after disposal (bounded replacement: %s)", async fork => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const registrations = new Map<SessionManager, { detach: () => void; closed: boolean }>();
	const originalSet = SessionManager.prototype.setPersistErrorObserver;
	vi.spyOn(SessionManager.prototype, "setPersistErrorObserver").mockImplementation(function (
		this: SessionManager,
		observer,
	) {
		const detach = originalSet.call(this, observer);
		const registration = {
			detach: vi.fn(() => detach?.()),
			closed: false,
		};
		registrations.set(this, registration);
		return registration.detach;
	});
	const originalClose = SessionManager.prototype.close;
	vi.spyOn(SessionManager.prototype, "close").mockImplementation(async function (this: SessionManager) {
		await originalClose.call(this);
		const registration = registrations.get(this);
		if (registration) {
			expect(registration.detach).not.toHaveBeenCalled();
			registration.closed = true;
		}
	});
	const originalCloseStrict = SessionManager.prototype.closeStrict;
	vi.spyOn(SessionManager.prototype, "closeStrict").mockImplementation(async function (this: SessionManager) {
		const result = await originalCloseStrict.call(this);
		const registration = registrations.get(this);
		if (registration) {
			expect(registration.detach).not.toHaveBeenCalled();
			registration.closed = result.kind === "closed";
		}
		return result;
	});
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		if (fork) {
			const stats = manager.getSessionMemoryStats();
			vi.spyOn(manager, "getSessionMemoryStats").mockReturnValue({ ...stats, coldRetirementActive: true });
			expect(await session.fork()).toBe(true);
			expect(session.sessionManager).not.toBe(manager);
			expect(registrations.get(manager)?.closed).toBe(true);
			expect(registrations.get(manager)?.detach).toHaveBeenCalledTimes(1);
		}
		expect(registrations.get(session.sessionManager)?.detach).not.toHaveBeenCalled();
		await session.dispose();
		expect(registrations.get(session.sessionManager)?.closed).toBe(true);
		expect(registrations.get(session.sessionManager)?.detach).toHaveBeenCalledTimes(1);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("detaches a rejected successor after close while restoring the predecessor's observer", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const registrations = new Map<SessionManager, Array<() => void>>();
	const originalSet = SessionManager.prototype.setPersistErrorObserver;
	vi.spyOn(SessionManager.prototype, "setPersistErrorObserver").mockImplementation(function (
		this: SessionManager,
		observer,
	) {
		const detach = originalSet.call(this, observer);
		const tracked = vi.fn(() => detach?.());
		registrations.set(this, [...(registrations.get(this) ?? []), tracked]);
		return tracked;
	});
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth, path.join(root, "models.yml")),
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		const stats = manager.getSessionMemoryStats();
		vi.spyOn(manager, "getSessionMemoryStats").mockReturnValue({ ...stats, coldRetirementActive: true });
		vi.spyOn(session, "retireSessionAgentModelOverrides").mockImplementationOnce(() => {
			throw new Error("adoption failed");
		});
		await expect(session.fork()).rejects.toThrow("adoption failed");
		expect(session.sessionManager).toBe(manager);
		const successor = [...registrations.keys()].find(candidate => candidate !== manager);
		expect(successor).toBeDefined();
		expect(registrations.get(successor!)?.[0]).toHaveBeenCalledTimes(1);
		expect(registrations.get(manager)?.[0]).toHaveBeenCalledTimes(1);
		expect(registrations.get(manager)?.[1]).not.toHaveBeenCalled();
		await session.dispose();
		expect(registrations.get(manager)?.[1]).toHaveBeenCalledTimes(1);
	} finally {
		await session.dispose();
		auth.close();
	}
});

it("restores predecessor model overrides when bounded cold-fork rekey is rejected", async () => {
	const root = await makeRoot();
	const manager = SessionManager.create(root, SessionManager.managedDestination(root, path.join(root, "agent")));
	const jobs = new AsyncJobManager({ onJobComplete: () => {} });
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	const modelRegistry = new ModelRegistry(auth, path.join(root, "models.yml"));
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([executorModel]);
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "key",
			initialState: { model: executorModel, systemPrompt: ["Test"], tools: [] },
		}),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		ownedAsyncJobManager: jobs,
		disposeAsyncJobManager: false,
	});
	try {
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		expect(AsyncJobManager.registerForEndpoint(manager.getSessionId(), jobs)).toBe(true);
		await session.setSessionAgentModelSelection("executor", executorModel);
		expect(session.hasSessionAgentModelOverride("executor")).toBe(true);
		expect(session.getAgentModelOverrides().executor).toBe("test-provider/executor");
		const stats = manager.getSessionMemoryStats();
		vi.spyOn(manager, "getSessionMemoryStats").mockReturnValue({ ...stats, coldRetirementActive: true });
		vi.spyOn(AsyncJobManager, "rekeyForEndpoint").mockReturnValue(false);

		await expect(session.fork()).rejects.toThrow("Session identity transition rejected");

		expect(session.sessionManager).toBe(manager);
		expect(session.hasSessionAgentModelOverride("executor")).toBe(true);
		expect(session.getAgentModelOverrides().executor).toBe("test-provider/executor");
	} finally {
		AsyncJobManager.unregisterForEndpoint(manager.getSessionId(), jobs);
		await session.dispose();
		auth.close();
	}
});
