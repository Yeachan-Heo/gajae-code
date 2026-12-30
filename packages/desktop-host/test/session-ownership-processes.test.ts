import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerCustomApi, unregisterCustomApis } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import * as sdk from "@gajae-code/coding-agent/sdk";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	probeSessionOwners,
} from "@gajae-code/coding-agent/sdk";
import { approvalGate } from "@gajae-code/coding-agent/sdk/workflow-gates";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { DesktopHost, type ReleaseTimings } from "../src/host";
import {
	type DesktopForkResult,
	type DesktopFrame,
	type DesktopProject,
	type DesktopRequest,
	type DesktopSession,
	parseRequest,
} from "../src/protocol";
import { backgroundJob } from "./background-job";
import {
	holdInTerminal,
	installOwnershipPeers,
	ownershipPeersSupported,
	ownershipSlot,
	type Peer,
	resumeInTerminal,
	selectInAppHost,
	startPeer,
} from "./ownership-peers";

/**
 * The app and a real second gjc process on one session, through the kernel claim both take under
 * the same home: whichever holds the session writes it, and the other is refused before it writes.
 */
installOwnershipPeers();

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

/** A real Host with one conversation the app has written a turn to, through a fixture model. */
async function fixture(options: { releaseTimings?: Partial<ReleaseTimings> } = {}) {
	const api = `desktop-ownership-${crypto.randomUUID()}`;
	// A turn can be held open, to show that work in progress is never let go of.
	let turnHold: { release: Promise<void>; fail: boolean } | undefined;
	const turnEntered = { resolve: () => {} };
	const model = createMockModel({
		provider: "desktop-ownership-fixture",
		handler: async () => {
			const hold = turnHold;
			turnHold = undefined;
			if (hold) {
				turnEntered.resolve();
				await hold.release;
				if (hold.fail) throw new Error("The provider failed this turn");
			}
			return { content: ["answer"] };
		},
	});
	Object.defineProperty(model, "api", { value: api });
	registerCustomApi(api, model.stream, api);
	cleanups.push(async () => unregisterCustomApis(api));
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-ownership-")));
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
	const createSession = async (options: CreateAgentSessionOptions) => {
		const result = await createAgentSession(
			Object.assign(options, {
				extensions: [],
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
			} satisfies typeof options),
		);
		result.session.modelRegistry.authStorage.setRuntimeApiKey(model.provider, "fixture-only");
		result.session.settings.set("compaction.enabled", false);
		result.session.settings.set("retry.enabled", false);
		result.session.settings.set("async.enabled", false);
		created.push(result);
		return result;
	};
	const createHost = () =>
		new DesktopHost({
			dataDir,
			emit: frame => frames.push(frame),
			createSession,
			...(options.releaseTimings ? { releaseTimings: options.releaseTimings } : {}),
		});
	let host = createHost();
	await host.initialize();
	// A test that makes a teardown fail for good expects the Host's close to report it.
	let failedTeardown: CreateAgentSessionResult["session"] | undefined;
	cleanups.push(async () => {
		await host.close().catch(error => {
			if (!failedTeardown) throw error;
		});
		await Promise.all(
			created
				.filter(result => result.session !== failedTeardown)
				.map(result => result.session.awaitDisposeCompletion()),
		);
		await fs.rm(directory, { recursive: true, force: true });
	});
	const request = async (method: DesktopRequest["method"], params: Record<string, unknown> = {}) => {
		const id = crypto.randomUUID();
		await host.handle(parseRequest(JSON.stringify({ id, method, params })));
		const frame = frames.findLast(item => item.type === "response" && item.id === id);
		if (frame?.type !== "response") throw new Error(`Missing response for ${method}`);
		return frame;
	};
	const call = async <T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}): Promise<T> => {
		const frame = await request(method, params);
		if (!frame.ok) throw new Error(frame.error);
		return frame.result as T;
	};
	const project = await call<DesktopProject>("project.open", { path: projectDir });
	const session = await call<DesktopSession>("session.create", { projectId: project.id });
	// Shown, as the app shows a conversation it creates.
	await call("session.select", { sessionId: session.id });
	await call("prompt", { sessionId: session.id, text: "app turn" });
	const sdk = created.at(-1)!.session;
	const file = sdk.sessionManager.getSessionFile()!;
	return {
		call,
		request,
		frames,
		snapshot: () => host.snapshot(),
		model,
		agentDir,
		projectDir,
		project,
		session,
		file,
		sdkSessionId: sdk.sessionId,
		created,
		/**
		 * Holds the next model turn until the returned release; resolves `entered` once it runs. With
		 * `fail`, the provider fails the turn once released.
		 */
		holdTurn: (options: { fail?: boolean } = {}) => {
			const release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			turnHold = { release: release.promise, fail: options.fail === true };
			turnEntered.resolve = () => entered.resolve();
			return { entered: entered.promise, release: () => release.resolve() };
		},
		/** Ends this Host (its claims end with its sessions) and starts a fresh one on the same catalog. */
		restart: async () => {
			await host.close();
			await Promise.all(created.map(result => result.session.awaitDisposeCompletion()));
			host = createHost();
			await host.initialize();
		},
		close: () => host.close(),
		/** `session`'s teardown was made to fail for good: the cleanup does not wait on it. */
		expectFailedTeardown: (session: CreateAgentSessionResult["session"]) => {
			failedTeardown = session;
		},
	};
}

const userTexts = (session: DesktopSession) =>
	session.messages.filter(message => message.role === "user").map(message => message.text);

async function renameInTerminal(peer: Peer, title: string): Promise<void> {
	const reader = peer.process.stdout.getReader();
	try {
		peer.process.stdin.write(`${title}\n`);
		await peer.process.stdin.flush();
		const decoder = new TextDecoder();
		let buffered = "";
		while (!buffered.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error("The terminal peer exited before answering");
			buffered += decoder.decode(value, { stream: true });
		}
		expect(JSON.parse(buffered)).toEqual({ status: "renamed", title });
	} finally {
		reader.releaseLock();
	}
}

/** Waits (up to 5 s) until nothing holds `sessionId`; the state it last saw is returned. */
async function untilFree(sessionId: string): Promise<string | undefined> {
	let state: string | undefined;
	for (let attempt = 0; attempt < 100; attempt++) {
		state = (await probeSessionOwners([sessionId])).get(sessionId)?.state;
		if (state === "free") break;
		await Bun.sleep(50);
	}
	return state;
}

describe.if(ownershipPeersSupported)("the app and a terminal on one session", () => {
	test("a conversation a terminal holds is shown read-only, naming the terminal, and nothing reaches it", async () => {
		const h = await fixture();
		await h.restart();
		const terminal = await holdInTerminal(h.sdkSessionId);
		const before = await Bun.file(h.file).text();
		const calls = h.model.calls.length;

		const shown = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(shown.connection).toEqual({ state: "held", holder: { surface: "terminal", pid: terminal.pid } });
		expect(userTexts(shown)).toEqual(["app turn"]);
		expect(shown.controlGeneration).toBeNull();

		const prompt = await h.request("prompt", { sessionId: h.session.id, text: "not here" });
		expect(prompt).toMatchObject({ ok: false, connectionRefusal: "held", deliveryDisposition: "refused" });
		expect(!prompt.ok && prompt.error).toContain(`is open for writing in another terminal (pid ${terminal.pid})`);
		await expect(h.call("session.delete", { sessionId: h.session.id })).rejects.toThrow(
			`Can't delete this conversation: it is open in another terminal (pid ${terminal.pid}).`,
		);

		expect(h.model.calls).toHaveLength(calls);
		expect(await Bun.file(h.file).text()).toBe(before);
		expect(h.snapshot().sessions.map(session => session.id)).toEqual([h.session.id]);
	}, 60_000);

	test("terminal renames reach a held conversation on focus and on the next probe without taking ownership", async () => {
		const h = await fixture();
		await h.restart();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		const terminal = await startPeer({
			PEER_MODE: "open",
			PEER_RENAME: "1",
			PEER_FILE: h.file,
			PEER_CWD: h.projectDir,
			PEER_AGENT_DIR: h.agentDir,
		});
		expect(terminal.first.status).toBe("opened");
		const shown = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(shown.connection).toEqual({ state: "held", holder: { surface: "terminal", pid: terminal.pid } });
		expect(shown.title).toBe("New session");

		await renameInTerminal(terminal, "이름 변경");
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]?.title).toBe("이름 변경");
		using inventory = vi.spyOn(sdk, "listEmbeddedProjectSessions");
		const title = "Parang 0.6.0 UX 구현과 릴리즈";
		await renameInTerminal(terminal, title);
		for (let attempt = 0; attempt < 140 && h.snapshot().sessions[0]?.title !== title; attempt++) await Bun.sleep(50);
		expect(h.snapshot().sessions[0]?.title).toBe(title);
		expect(
			h.frames.some(
				frame => frame.type === "session" && frame.session.id === h.session.id && frame.session.title === title,
			),
		).toBe(true);
		// The title refresh neither released the terminal's claim nor took ownership of the transcript.
		expect(h.snapshot().sessions[0]?.connection).toEqual({
			state: "held",
			holder: { surface: "terminal", pid: terminal.pid },
		});
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: false,
			holder: { surface: "terminal", pid: terminal.pid },
		});
		const afterRename = await Bun.file(h.file).text();
		const refused = await h.request("prompt", { sessionId: h.session.id, text: "not here" });
		expect(refused).toMatchObject({ ok: false, connectionRefusal: "held", deliveryDisposition: "refused" });
		expect(await Bun.file(h.file).text()).toBe(afterRename);
		await renameInTerminal(terminal, "Final title");
		await terminal.kill();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]).toMatchObject({ title: "Final title", connection: { state: "released" } });
		expect(inventory).not.toHaveBeenCalled();
	}, 60_000);

	test("once the terminal is killed, the claim is free and the app opens and writes the conversation", async () => {
		const h = await fixture();
		await h.restart();
		const terminal = await holdInTerminal(h.sdkSessionId);
		expect((await h.call<DesktopSession>("session.select", { sessionId: h.session.id })).connection?.state).toBe(
			"held",
		);

		await terminal.kill();
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toEqual({ state: "free" });

		const reopened = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(reopened.connection).toEqual({ state: "connected" });
		await h.call("prompt", { sessionId: h.session.id, text: "after the terminal" });
		expect(await Bun.file(h.file).text()).toContain("after the terminal");
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: true,
			holder: { surface: "app", pid: process.pid },
		});
	}, 60_000);

	test("a terminal resuming a conversation the app holds is refused, naming the app", async () => {
		const h = await fixture();
		const before = await Bun.file(h.file).text();
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "held",
			code: "session_held",
			holder: { surface: "app", pid: process.pid },
		});
		expect(await Bun.file(h.file).text()).toBe(before);
	}, 60_000);

	test("when the terminal lets go, the app says who closed it, and Continue here takes it into the app", async () => {
		const h = await fixture();
		await h.restart();
		const terminal = await holdInTerminal(h.sdkSessionId);
		await h.call("session.select", { sessionId: h.session.id });
		await terminal.kill();
		// Back in the window: the Host checks at once instead of waiting for its next probe.
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]?.connection).toEqual({
			state: "released",
			closedBy: { surface: "terminal", pid: terminal.pid },
		});
		// Still not the app's: nothing is written until the user continues here.
		const prompt = await h.request("prompt", { sessionId: h.session.id, text: "not yet" });
		expect(prompt).toMatchObject({ ok: false, connectionRefusal: "released" });
		const continued = await h.call<DesktopSession>("session.continue", { sessionId: h.session.id });
		expect(continued.connection).toEqual({ state: "connected" });
		await h.call("prompt", { sessionId: h.session.id, text: "continued here" });
		expect(await Bun.file(h.file).text()).toContain("continued here");
	}, 60_000);

	test("without a window focus, the selected held conversation is still checked every few seconds", async () => {
		const h = await fixture();
		await h.restart();
		const terminal = await holdInTerminal(h.sdkSessionId);
		await h.call("session.select", { sessionId: h.session.id });
		await terminal.kill();
		for (let attempt = 0; attempt < 100 && h.snapshot().sessions[0]?.connection?.state !== "released"; attempt++)
			await Bun.sleep(100);
		expect(h.snapshot().sessions[0]?.connection?.state).toBe("released");
	}, 60_000);

	test("Fork into a new conversation copies a held conversation; the original stays with the terminal", async () => {
		const h = await fixture();
		await h.restart();
		const terminal = await holdInTerminal(h.sdkSessionId);
		await h.call("session.select", { sessionId: h.session.id });
		const before = await Bun.file(h.file).text();
		const forked = await h.call<DesktopForkResult>("session.fork", { sessionId: h.session.id });
		if (forked.cancelled) throw new Error("The fork was cancelled");
		expect(forked.session.id).not.toBe(h.session.id);
		expect(forked.session.connection).toEqual({ state: "connected" });
		expect(userTexts(forked.session)).toEqual(["app turn"]);
		await h.call("session.select", { sessionId: forked.session.id });
		await h.call("prompt", { sessionId: forked.session.id, text: "in the fork" });
		// The original is untouched and still the terminal's.
		expect(await Bun.file(h.file).text()).toBe(before);
		expect(h.snapshot().sessions.find(session => session.id === h.session.id)?.connection).toEqual({
			state: "held",
			holder: { surface: "terminal", pid: terminal.pid },
		});
	}, 60_000);

	test.each(["held", "released"] as const)(
		"a fork of a %s conversation refuses a transcript replaced at its path by another identity",
		async state => {
			const h = await fixture();
			if (state === "held") {
				await h.restart();
				await holdInTerminal(h.sdkSessionId);
				await h.call("session.select", { sessionId: h.session.id });
			} else {
				const released = await h.call<{ released: boolean }>("session.release", {
					sessionId: h.session.id,
				});
				expect(released.released).toBe(true);
			}
			expect(h.snapshot().sessions.find(session => session.id === h.session.id)?.connection?.state).toBe(state);

			const catalogPath = path.join(path.dirname(h.agentDir), "catalog.json");
			const beforeCatalog = (await Bun.file(catalogPath).json()) as {
				sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }>;
			};
			const original = beforeCatalog.sessions.find(row => row.id === h.session.id)!;
			expect(original.sessionId).toBe(h.sdkSessionId);

			// A different, valid transcript now holds the bytes at this conversation's recorded path.
			const replacementDirectory = path.join(path.dirname(h.agentDir), "replacement");
			const replacement = SessionManager.create(h.projectDir, replacementDirectory);
			replacement.appendMessage({
				role: "user",
				content: [{ type: "text", text: "replacement turn" }],
				timestamp: Date.now(),
			});
			await replacement.ensureOnDisk();
			await replacement.flush();
			const replacementId = replacement.getSessionId();
			const replacementBytes = await Bun.file(replacement.getSessionFile()!).text();
			await replacement.close();
			expect(replacementId).not.toBe(h.sdkSessionId);
			await Bun.write(h.file, replacementBytes);

			const from = h.frames.length;
			const refused = await h.request("session.fork", { sessionId: h.session.id });
			expect(refused.ok).toBe(false);
			// No fork was published: no child row, live session frame or snapshot escaped.
			const childFrames = h.frames.slice(from).filter(frame =>
				frame.type === "session"
					? frame.session.id !== h.session.id
					: frame.type === "snapshot" &&
					  frame.snapshot.sessions.some(session => session.id !== h.session.id),
			);
			expect(childFrames).toEqual([]);
			expect(h.snapshot().sessions.map(session => session.id)).toEqual([h.session.id]);
			const afterCatalog = (await Bun.file(catalogPath).json()) as {
				sessions: Array<{ id: string; file?: string; scope?: string; sessionId?: string }>;
			};
			expect(afterCatalog.sessions.map(row => row.id)).toEqual(beforeCatalog.sessions.map(row => row.id));
			expect(afterCatalog.sessions.find(row => row.id === h.session.id)).toEqual(original);
			// The replacement transcript at the path was left exactly as it was.
			expect(await Bun.file(h.file).text()).toBe(replacementBytes);
			expect(h.snapshot().sessions.find(session => session.id === h.session.id)?.connection?.state).toBe(state);
		},
		60_000,
	);

	test("Continue here is offered only for a broker-launched host, and closes it between turns", async () => {
		const h = await fixture();
		await h.restart();
		const host = await holdInTerminal(h.sdkSessionId);
		// The holder stands in for a host the SDK broker launched; the SDK's own tests cover how the
		// session index names one and how the broker closes it.
		const check = vi.spyOn(sdk, "checkSessionHandover").mockImplementation(async error => ({
			error,
			target: {
				sessionId: error.sessionId,
				agentDir: h.agentDir,
				cwd: h.projectDir,
				endpointGeneration: 1,
				endpointIncarnation: "fixture",
			},
		}));
		const handOver = vi
			.spyOn(sdk, "handOverSession")
			.mockResolvedValueOnce({ kind: "refused", message: sdk.SESSION_HANDOVER_BUSY_MESSAGE })
			.mockImplementationOnce(async () => {
				await host.kill();
				return { kind: "closed", claim: undefined };
			});
		await h.call("session.select", { sessionId: h.session.id });
		for (let attempt = 0; attempt < 100 && !h.snapshot().sessions[0]?.connection?.handover; attempt++)
			await Bun.sleep(20);
		expect(h.snapshot().sessions[0]?.connection).toMatchObject({ state: "held", handover: true });
		expect(check).toHaveBeenCalled();
		// A host running a turn refuses; the conversation stays with it.
		await expect(h.call("session.continue", { sessionId: h.session.id })).rejects.toThrow(
			sdk.SESSION_HANDOVER_BUSY_MESSAGE,
		);
		expect(h.snapshot().sessions[0]?.connection?.state).toBe("held");
		const continued = await h.call<DesktopSession>("session.continue", { sessionId: h.session.id });
		expect(continued.connection).toEqual({ state: "connected" });
		expect(handOver).toHaveBeenCalledTimes(2);
		expect(handOver.mock.calls[1]?.[2]).toMatchObject({ surface: "app" });
	}, 60_000);

	test("Continue here that fails to open says why in words, and lets the row go once its holder was closed", async () => {
		const h = await fixture();
		await h.restart();
		const host = await holdInTerminal(h.sdkSessionId);
		vi.spyOn(sdk, "checkSessionHandover").mockImplementation(async error => ({
			error,
			target: {
				sessionId: error.sessionId,
				agentDir: h.agentDir,
				cwd: h.projectDir,
				endpointGeneration: 1,
				endpointIncarnation: "fixture",
			},
		}));
		vi.spyOn(sdk, "handOverSession").mockResolvedValue({ kind: "closed", claim: undefined });
		await h.call("session.select", { sessionId: h.session.id });
		for (let attempt = 0; attempt < 100 && !h.snapshot().sessions[0]?.connection?.handover; attempt++)
			await Bun.sleep(20);
		expect(h.snapshot().sessions[0]?.connection).toMatchObject({ state: "held", handover: true });
		// The open after the handover fails its ownership check: its operator text, not the machine code.
		vi.spyOn(sdk, "createEmbeddedAgentSession").mockRejectedValueOnce(
			new sdk.SessionOwnershipError("owners_directory_unsafe"),
		);
		await expect(h.call("session.continue", { sessionId: h.session.id })).rejects.toThrow(
			"gjc could not check safely whether another process has this session open",
		);
		// The handover closed the holder, so the conversation is nobody's now: released, not held by
		// a process that is gone, and Continue here can be tried again.
		expect(h.snapshot().sessions[0]?.connection?.state).toBe("released");
		await host.kill();
	}, 60_000);

	test("Continue here that fails before any handover keeps the held card", async () => {
		const h = await fixture();
		await h.restart();
		const host = await holdInTerminal(h.sdkSessionId);
		await h.call("session.select", { sessionId: h.session.id });
		for (let attempt = 0; attempt < 100 && h.snapshot().sessions[0]?.connection?.state !== "held"; attempt++)
			await Bun.sleep(20);
		expect(h.snapshot().sessions[0]?.connection?.state).toBe("held");
		vi.spyOn(sdk, "createEmbeddedAgentSession").mockRejectedValueOnce(
			new sdk.SessionOwnershipError("owners_directory_unsafe"),
		);
		await expect(h.call("session.continue", { sessionId: h.session.id })).rejects.toThrow(
			"gjc could not check safely whether another process has this session open",
		);
		expect(h.snapshot().sessions[0]?.connection).toMatchObject({ state: "held" });
		await host.kill();
	}, 60_000);

	test("when the holder changes while Continue here is looked up, the row and the handover name the new one", async () => {
		const h = await fixture();
		await h.restart();
		const first = await holdInTerminal(h.sdkSessionId);
		let second: Peer | undefined;
		// While the lookup waits, the first holder exits and a broker-launched host takes the session.
		vi.spyOn(sdk, "checkSessionHandover").mockImplementation(async error => {
			await first.kill();
			second = await holdInTerminal(error.sessionId);
			const probe = (await probeSessionOwners([error.sessionId])).get(error.sessionId);
			const holder = probe?.state === "held" ? probe.holder : undefined;
			return {
				error: new sdk.SessionHeldError(error.sessionId, holder),
				target: {
					sessionId: error.sessionId,
					agentDir: h.agentDir,
					cwd: h.projectDir,
					endpointGeneration: 1,
					endpointIncarnation: "fixture",
				},
			};
		});
		const handOver = vi.spyOn(sdk, "handOverSession").mockImplementation(async () => {
			await second?.kill();
			return { kind: "closed", claim: undefined };
		});
		await h.call("session.select", { sessionId: h.session.id });
		for (let attempt = 0; attempt < 200 && !h.snapshot().sessions[0]?.connection?.handover; attempt++)
			await Bun.sleep(20);
		expect(h.snapshot().sessions[0]?.connection).toEqual({
			state: "held",
			holder: { surface: "terminal", pid: second!.pid },
			handover: true,
		});
		await h.call("session.continue", { sessionId: h.session.id });
		expect(handOver.mock.calls[0]?.[0].holder?.pid).toBe(second!.pid);
	}, 60_000);

	test("Release frees the conversation for a terminal; Continue here takes it back afterwards", async () => {
		const h = await fixture();
		await h.call("session.select", { sessionId: h.session.id });
		const released = await h.call<{ released: boolean; session: DesktopSession }>("session.release", {
			sessionId: h.session.id,
		});
		expect(released.released && released.session.connection).toEqual({ state: "released" });
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
		const continued = await h.call<DesktopSession>("session.continue", { sessionId: h.session.id });
		expect(continued.connection).toEqual({ state: "connected" });
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "held",
			holder: { surface: "app" },
		});
	}, 60_000);

	test("an explicit Release stays released across selects, focus and a Host restart until Continue here", async () => {
		const h = await fixture();
		await h.call("session.select", { sessionId: h.session.id });
		const released = await h.call<{ released: boolean; session: DesktopSession }>("session.release", {
			sessionId: h.session.id,
		});
		expect(released.released && released.session.connection).toEqual({ state: "released" });
		// Selecting it again does not take it back: only Continue here does.
		for (let attempt = 0; attempt < 2; attempt++) {
			const shown = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
			expect(shown.connection).toEqual({ state: "released" });
		}
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "released" });
		await h.restart();
		const afterRestart = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(afterRestart.connection).toEqual({ state: "released" });
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toEqual({ state: "free" });
		// The released conversation is still free for a terminal to open.
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
			sessionId: h.sdkSessionId,
		});
		const before = await Bun.file(h.file).text();
		const prompt = await h.request("prompt", { sessionId: h.session.id, text: "not while released" });
		expect(prompt).toMatchObject({ ok: false, connectionRefusal: "released" });
		expect(await Bun.file(h.file).text()).toBe(before);
		const continued = await h.call<DesktopSession>("session.continue", { sessionId: h.session.id });
		expect(continued.connection).toEqual({ state: "connected" });
		await h.restart();
		const reopened = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(reopened.connection).toEqual({ state: "connected" });
		await h.call("prompt", { sessionId: h.session.id, text: "continued after the release" });
		expect(await Bun.file(h.file).text()).toContain("continued after the release");
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: true,
			holder: { surface: "app", pid: process.pid },
		});
	}, 60_000);

	test("a terminal winning the reconnect race keeps the manual release in effect", async () => {
		const h = await fixture();
		const params = { sessionId: h.session.id };
		await h.call("session.release", params);
		const terminal = await holdInTerminal(h.sdkSessionId);
		const blocked = await h.call<DesktopSession>("session.continue", params);
		expect(blocked.connection).toMatchObject({ state: "held", holder: { pid: terminal.pid } });
		await terminal.kill();
		await h.restart();
		const selected = await h.call<DesktopSession>("session.select", params);
		expect(selected.connection?.state).toBe("released");
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)?.state).toBe("free");
	}, 60_000);

	test("switching away lets go of the conversation shown before, once it is idle and the grace has passed", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 1_000, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		await h.call("session.select", { sessionId: other.id });
		// Within the grace (Cancel goes back here) the app still holds it.
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: true,
			holder: { surface: "app" },
		});
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
		// Its history is still shown, and selecting it takes it back.
		expect(userTexts(h.snapshot().sessions.find(session => session.id === h.session.id)!)).toEqual(["app turn"]);
		const back = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		expect(back.connection).toEqual({ state: "connected" });
	}, 60_000);

	test("switching away while the conversation is still opening lets go of it once it is open", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 200, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.release", { sessionId: h.session.id });
		// Continue here reopens it; the user moves on before that finishes.
		const reopening = h.call<DesktopSession>("session.continue", { sessionId: h.session.id });
		await h.call("session.select", { sessionId: other.id });
		await reopening;
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
	}, 60_000);

	test("renaming a conversation that is not shown lets go of it again, so a terminal can open it", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 200, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.restart();
		await h.call("session.select", { sessionId: other.id });
		// The rename dialog names its own conversation; renaming writes the title to its transcript.
		await h.call("session.rename", { sessionId: h.session.id, title: "Renamed from the list" });
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
		expect(h.snapshot().sessions.find(session => session.id === h.session.id)?.title).toBe("Renamed from the list");
	}, 60_000);

	test("a fork the window never shows (the user switched away) is let go of, so a terminal can open it", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 200, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		// The user forks, and switches to another conversation before the fork is shown.
		const forking = h.call<DesktopForkResult>("session.fork", { sessionId: h.session.id });
		await h.call("session.select", { sessionId: other.id });
		const forked = await forking;
		if (forked.cancelled) throw new Error("The fork was cancelled");
		// The fork is the last conversation the app opened.
		const copy = h.created.at(-1)!;
		expect(copy.session.sessionId).not.toBe(h.sdkSessionId);
		const forkSessionId = copy.session.sessionId;
		const forkFile = copy.session.sessionManager.getSessionFile()!;
		expect(await untilFree(forkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: forkFile, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
			sessionId: forkSessionId,
		});
	}, 60_000);

	test("a copy reloaded while another conversation is shown is let go of, so a terminal can open it", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 200, sweepMs: 50 } });
		const live = h.created.at(-1)!.session;
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		const turn = h.holdTurn();
		const running = h.request("prompt", { sessionId: h.session.id, text: "turn before the reload" });
		await turn.entered;
		await h.call("session.select", { sessionId: other.id });
		// The turn's write cannot be confirmed, so the copy is reloaded from the transcript when it ends.
		vi.spyOn(sdk, "isEmbeddedWriteUncertain").mockImplementation(session => session === live);
		const created = h.created.length;
		turn.release();
		await running;
		for (let attempt = 0; attempt < 100 && h.created.length === created; attempt++) await Bun.sleep(20);
		expect(h.created.length).toBeGreaterThan(created);
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
	}, 60_000);

	test("a teardown that outlasts the dispose deadline is joined: selecting the conversation again waits for it", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		const live = h.created.at(-1)!.session;
		live.setDisposeTimeoutForTests(50);
		// Closing the transcript writer takes longer than the dispose call's deadline.
		const closing = Promise.withResolvers<void>();
		const finishClose = Promise.withResolvers<void>();
		const joinReaders = live.sessionManager.joinCwdReaders.bind(live.sessionManager);
		let closedWithOpens: number | undefined;
		vi.spyOn(live.sessionManager, "joinCwdReaders").mockImplementation(async () => {
			closing.resolve();
			await finishClose.promise;
			closedWithOpens = h.created.length;
			return joinReaders();
		});
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: other.id });
		await closing.promise;
		const opens = h.created.length;
		// The user goes back to it while the old writer is still closing, past the dispose deadline.
		const back = h.call<DesktopSession>("session.select", { sessionId: h.session.id });
		await Bun.sleep(300);
		finishClose.resolve();
		expect((await back).connection).toEqual({ state: "connected" });
		// No new writer was opened while the old one was still closing.
		expect(closedWithOpens).toBe(opens);
		expect(h.created.length).toBe(opens + 1);
	}, 60_000);

	test("a teardown that throws after the transcript writer closed still ends the claim, so a terminal can open it", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		const live = h.created.at(-1)!.session;
		// Closing the session manager fails for good in its last steps, after the writer is closed:
		// once the close has begun, the first read of whether the session persists throws.
		const manager = live.sessionManager;
		const persists = Object.getOwnPropertyDescriptor(manager, "persist");
		const closeStrict = manager.closeStrict.bind(manager);
		let closing = false;
		vi.spyOn(manager, "closeStrict").mockImplementation(() => {
			closing = true;
			return closeStrict();
		});
		Object.defineProperty(manager, "persist", {
			configurable: true,
			get: () => {
				if (closing) throw new Error("late close step failed");
				return persists?.value;
			},
		});
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: other.id });
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
		});
		// The teardown failed for good, as it was made to, and the Host's close reports it.
		await expect(live.awaitDisposeCompletion()).rejects.toThrow();
		h.expectFailedTeardown(live);
	}, 60_000);

	test("a conversation running a turn is never let go of on its own; it is once the turn ends", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		const turn = h.holdTurn();
		const running = h.call("prompt", { sessionId: h.session.id, text: "long turn" });
		await turn.entered;
		await h.call("session.select", { sessionId: other.id });
		await Bun.sleep(400);
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: true,
		});
		turn.release();
		await running;
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await Bun.file(h.file).text()).toContain("long turn");
	}, 60_000);

	test("a follow-up queued behind the turn keeps the conversation until it has run too", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		const turn = h.holdTurn();
		const running = h.call("prompt", { sessionId: h.session.id, text: "long turn" });
		await turn.entered;
		await h.call("prompt", { sessionId: h.session.id, text: "queued follow-up", deliverAs: "followUp" });
		const followUp = h.snapshot().deliveries.at(-1)!;
		await h.call("session.select", { sessionId: other.id });
		await Bun.sleep(400);
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({ state: "held" });
		turn.release();
		await running;
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(h.snapshot().deliveries.find(receipt => receipt.id === followUp.id)?.disposition).toBe("completed");
		expect(await Bun.file(h.file).text()).toContain("queued follow-up");
	}, 60_000);

	test("an approval waiting in the conversation keeps it; once it is withdrawn the app lets go", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		const live = h.created.at(-1)!.session;
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		const emitter = live.getWorkflowGateEmitter();
		if (!emitter) throw new Error("Missing the session's workflow gate emitter");
		const withdraw = new AbortController();
		void emitter
			.emitGate(approvalGate({ plan: "Plan waiting for approval" }), { signal: withdraw.signal })
			.catch(() => {});
		for (let i = 0; i < 400 && !emitter.listPendingGates?.().length; i++) await Bun.sleep(5);
		await h.call("session.select", { sessionId: other.id });
		await Bun.sleep(400);
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({ state: "held" });
		withdraw.abort();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
	}, 60_000);

	test("background work the conversation runs keeps it, and so does work the app cannot read", async () => {
		const h = await fixture({ releaseTimings: { deselectGraceMs: 50, sweepMs: 50 } });
		await h.call("session.select", { sessionId: h.session.id });
		const result = h.created.at(-1)!;
		const job = backgroundJob(h);
		const other = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: other.id });
		await Bun.sleep(400);
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({ state: "held" });
		expect(job.running()).toBe(true);
		// The job ends, but the app cannot read the job view now: it keeps the conversation.
		job.cancel();
		const unreadable = vi.spyOn(result.jobObservation!, "getSnapshot").mockImplementation(() => {
			throw new Error("The job view is being rebuilt");
		});
		await Bun.sleep(400);
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({ state: "held" });
		unreadable.mockRestore();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
	}, 60_000);

	test("in the background long enough the shown conversation is let go of; back in front, the app takes it again", async () => {
		const h = await fixture({ releaseTimings: { backgroundIdleMs: 200, sweepMs: 50 } });
		await h.call("session.select", { sessionId: h.session.id });
		await h.call("app.focus", { focused: false });
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]?.connection).toEqual({ state: "connected" });
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: true,
			holder: { surface: "app" },
		});
	}, 60_000);

	test("back in front after a terminal took the conversation, the app shows it held", async () => {
		const h = await fixture({ releaseTimings: { backgroundIdleMs: 200, sweepMs: 50 } });
		await h.call("session.select", { sessionId: h.session.id });
		await h.call("app.focus", { focused: false });
		const terminal = await holdInTerminal(h.sdkSessionId);
		await h.call("app.focus", { focused: true });
		expect(h.snapshot().sessions[0]?.connection).toEqual({
			state: "held",
			holder: { surface: "terminal", pid: terminal.pid },
		});
	}, 60_000);

	test("a turn the SDK refuses because another process took the conversation hands the text back and shows it held", async () => {
		const h = await fixture();
		await h.restart();
		// The app opens the conversation without its claim (as when a claim times out or fails open)...
		ownershipSlot().mode = "off";
		try {
			await h.call("session.select", { sessionId: h.session.id });
		} finally {
			delete ownershipSlot().mode;
		}
		// ...and a terminal takes it meanwhile. The SDK refuses the next turn before it starts.
		const terminal = await holdInTerminal(h.sdkSessionId);
		const live = h.created.at(-1)!.session;
		vi.spyOn(live, "prompt").mockRejectedValue(
			new sdk.SessionHeldError(h.sdkSessionId, { surface: "terminal", pid: terminal.pid }),
		);
		const before = await Bun.file(h.file).text();
		const refused = await h.request("prompt", { sessionId: h.session.id, text: "not sent" });
		expect(refused).toMatchObject({ ok: false, connectionRefusal: "held", deliveryDisposition: "refused" });
		expect(h.snapshot().sessions[0]?.connection).toEqual({
			state: "held",
			holder: { surface: "terminal", pid: terminal.pid },
		});
		expect(await Bun.file(h.file).text()).toBe(before);
	}, 60_000);

	test.each([
		["completes", false],
		["fails", true],
	] as const)(
		"a turn whose write could not be confirmed and then %s ends unknown, never offered again, and the copy is reopened",
		async (_ending, fail) => {
			const h = await fixture();
			const live = h.created.at(-1)!.session;
			const opened = h.created.length;
			const turn = h.holdTurn({ fail });
			const running = h.request("prompt", { sessionId: h.session.id, text: "unconfirmed turn" });
			await turn.entered;
			// The store finds the transcript changed during one of this turn's writes.
			vi.spyOn(sdk, "isEmbeddedWriteUncertain").mockImplementation(session => session === live);
			turn.release();
			const answered = await running;
			const receipt = h.snapshot().deliveries.at(-1);
			// Unknown: its text may be in the transcript already, so the app does not hand it back.
			expect(receipt?.disposition).toBe("unknown");
			if (!answered.ok) expect(answered.error).toContain("could not confirm");
			// The copy that cannot write any more was replaced by one reopened from the transcript.
			const shown = await h.call<DesktopSession>("session.select", { sessionId: h.session.id });
			expect(shown.connection).toEqual({ state: "connected" });
			expect(h.created).toHaveLength(opened + 1);
			await h.call("prompt", { sessionId: h.session.id, text: "after the reopen" });
			expect(await Bun.file(h.file).text()).toContain("after the reopen");
		},
		60_000,
	);

	test("a follow-up removed from the queue after a write could not be confirmed ends unknown, not handed back", async () => {
		const h = await fixture();
		const live = h.created.at(-1)!.session;
		const turn = h.holdTurn();
		const running = h.request("prompt", { sessionId: h.session.id, text: "unconfirmed turn" });
		await turn.entered;
		// A write of the turn could not be confirmed, and the SDK then removes the queued follow-up (as
		// when its own run fails to start); `removed` alone would hand its text back.
		vi.spyOn(sdk, "isEmbeddedWriteUncertain").mockImplementation(session => session === live);
		const removed = {
			submissionId: "removed-follow-up",
			delivery: "followUp",
			disposition: "removed",
			reason: "removed",
		} as const;
		vi.spyOn(live, "submitUserMessage").mockResolvedValueOnce({
			submissionId: removed.submissionId,
			admitted: new Promise(() => {}),
			execution: Promise.resolve(removed),
			terminal: Promise.resolve(removed),
			cancel: () => false,
		});
		await h.call("prompt", { sessionId: h.session.id, text: "queued follow-up", deliverAs: "followUp" });
		const followUp = h.snapshot().deliveries.at(-1)!;
		turn.release();
		await running;
		for (
			let attempt = 0;
			attempt < 100 && h.snapshot().deliveries.find(receipt => receipt.id === followUp.id)?.disposition === "queued";
			attempt++
		)
			await Bun.sleep(20);
		expect(h.snapshot().deliveries.find(receipt => receipt.id === followUp.id)?.disposition).toBe("unknown");
	}, 60_000);

	test.each([
		["the transcript is busy", () => new Error("transcript_busy"), "was writing this conversation's transcript"],
		[
			"the ownership check fails",
			() => new sdk.SessionOwnershipError("owners_directory_unsafe"),
			"could not check safely whether another process has this session open",
		],
	] as const)(
		"a prompt refused because %s comes back to the composer, and the next one is written",
		async (_case, refusal, words) => {
			const h = await fixture();
			const manager = h.created.at(-1)!.session.sessionManager;
			vi.spyOn(manager, "_persist").mockImplementationOnce(() => {
				throw refusal();
			});
			const refused = await h.request("prompt", { sessionId: h.session.id, text: "refused turn" });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.error).toContain(words);
			// Nothing was written: the text is handed back for the user to send again.
			expect(h.snapshot().deliveries.at(-1)).toMatchObject({ disposition: "refused" });
			expect(await Bun.file(h.file).text()).not.toContain("refused turn");
			// The refusal did not stop the copy: the next prompt is written.
			await h.call("prompt", { sessionId: h.session.id, text: "refused turn" });
			expect(await Bun.file(h.file).text()).toContain("refused turn");
		},
		60_000,
	);

	test("an app-private transcript another process holds is not deleted", async () => {
		const h = await fixture();
		const directory = path.join(path.dirname(h.agentDir), "private");
		const manager = SessionManager.create(h.projectDir, directory);
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "private turn" }], timestamp: 1 });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		const sessionId = manager.getSessionId();
		await manager.close();
		await holdInTerminal(sessionId);
		const refused = await sdk
			.deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(refused).toBeInstanceOf(Error);
		expect((refused as Error).cause).toBeInstanceOf(sdk.SessionHeldError);
		expect(await Bun.file(file).exists()).toBe(true);
	}, 60_000);

	test("quitting the app frees its conversations for a terminal", async () => {
		const h = await fixture();
		await h.close();
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
			sessionId: h.sdkSessionId,
		});
	}, 60_000);

	test("when the app's Host is killed (kill -9), its conversations are free for a terminal", async () => {
		const h = await fixture();
		await h.close();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		// The app's Host, in its own process, shows the conversation: it claims it as the app.
		const app = await selectInAppHost({
			dataDir: path.dirname(h.agentDir),
			agentDir: h.agentDir,
			conversation: h.session.id,
		});
		expect((await probeSessionOwners([h.sdkSessionId])).get(h.sdkSessionId)).toMatchObject({
			state: "held",
			self: false,
			holder: { surface: "app", pid: app.pid },
		});
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "held",
			holder: { surface: "app", pid: app.pid },
		});
		await app.kill();
		expect(await untilFree(h.sdkSessionId)).toBe("free");
		expect(await resumeInTerminal({ file: h.file, cwd: h.projectDir, agentDir: h.agentDir })).toMatchObject({
			status: "opened",
			sessionId: h.sdkSessionId,
		});
	}, 60_000);
});
