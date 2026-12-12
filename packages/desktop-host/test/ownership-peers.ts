import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { probeSessionOwners } from "@gajae-code/coding-agent/sdk";
import type { Subprocess } from "bun";

/**
 * Real second gjc processes for desktop tests. A process shares its own claims, so a "terminal"
 * opened inside the test process can never hold a conversation against the app; one of these can.
 * The app (the test process) and every peer claim under one temporary home.
 */
const peerScript = path.join(import.meta.dir, "fixtures", "ownership-peer.ts");
/** The ownership modules' code-only test slot; the test preload fills it with an isolated home. */
const slot = (globalThis as unknown as Record<symbol, { homeOverride?: string; mode?: string }>)[
	Symbol.for("gajae-code.session-ownership.test-hooks.v1")
] as { homeOverride?: string; mode?: "off" | "observe" | "enforce" };

/** The same slot, for a test that needs a factory to take no claim (`mode: "off"`) for a moment. */
export function ownershipSlot(): { mode?: "off" | "observe" | "enforce" } {
	return slot;
}

export const ownershipPeersSupported = process.platform === "linux" || process.platform === "darwin";

let home = "";
let preloadHome: string | undefined;
const peers: Subprocess<"pipe", "pipe", "pipe">[] = [];

/** Gives every test in the calling file one shared owners home, and stops its peers afterwards. */
export function installOwnershipPeers(): void {
	beforeEach(async () => {
		home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-owners-")));
		preloadHome = slot.homeOverride;
		slot.homeOverride = home;
	});
	afterEach(async () => {
		try {
			for (const peer of peers.splice(0)) {
				peer.kill("SIGKILL");
				await peer.exited;
			}
		} finally {
			slot.homeOverride = preloadHome;
			await fs.rm(home, { recursive: true, force: true });
		}
	});
}

export interface Peer {
	readonly process: Subprocess<"pipe", "pipe", "pipe">;
	readonly pid: number;
	/** The peer's first report. */
	readonly first: Record<string, unknown>;
	/** Ends the peer as a crash would (`kill -9`); its claim ends with it. */
	kill(): Promise<void>;
}

/** Starts a peer, with `HOME` at the shared owners home and no gjc or XDG overrides. */
export async function startPeer(variables: Record<string, string>, script = peerScript): Promise<Peer> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home, ...variables };
	for (const key of Object.keys(env))
		if (key.startsWith("XDG_") || /^(GJC|PI)_(CONFIG|CODING_AGENT)_DIR$/.test(key)) delete env[key];
	const peer = Bun.spawn([process.execPath, script], {
		cwd: import.meta.dir,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	peers.push(peer);
	const reader = peer.stdout.getReader();
	let buffered = "";
	while (!buffered.includes("\n")) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`peer exited early: ${await new Response(peer.stderr).text()}`);
		buffered += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	const first = JSON.parse(buffered.slice(0, buffered.indexOf("\n"))) as Record<string, unknown>;
	return {
		process: peer,
		pid: peer.pid,
		first,
		kill: async () => {
			peer.kill("SIGKILL");
			await peer.exited;
		},
	};
}

/**
 * A terminal in another process that holds `sessionId`. A writer this process closed just before
 * may release its claim a moment after its close, so this waits for the session to be free first.
 */
export async function holdInTerminal(sessionId: string): Promise<Peer> {
	for (let attempt = 0; (await probeSessionOwners([sessionId])).get(sessionId)?.state !== "free"; attempt++) {
		if (attempt > 300) throw new Error("The session never became free for the terminal to take");
		await Bun.sleep(10);
	}
	const peer = await startPeer({ PEER_MODE: "hold", PEER_SESSION_ID: sessionId });
	if (peer.first.status !== "claimed")
		throw new Error(`The terminal could not take the session: ${peer.first.status}`);
	return peer;
}

/**
 * The app's Host in another process, on the catalog in `dataDir`, with `conversation` selected (so
 * claimed as `app`). A Host this process ran on that catalog must be closed first.
 */
export async function selectInAppHost(input: {
	dataDir: string;
	agentDir: string;
	conversation: string;
}): Promise<Peer> {
	const peer = await startPeer(
		{
			GJC_DESKTOP_ISOLATED: "0",
			PEER_DATA_DIR: input.dataDir,
			PEER_AGENT_DIR: input.agentDir,
			PEER_CONVERSATION: input.conversation,
		},
		path.join(import.meta.dir, "fixtures", "app-host-peer.ts"),
	);
	if (peer.first.status !== "selected")
		throw new Error(`The app Host could not open it: ${JSON.stringify(peer.first)}`);
	return peer;
}

/** A terminal in another process resuming the transcript at `file`, reporting how that went. */
export async function resumeInTerminal(input: {
	file: string;
	cwd: string;
	agentDir: string;
}): Promise<Record<string, unknown>> {
	const peer = await startPeer({
		PEER_MODE: "open",
		PEER_FILE: input.file,
		PEER_CWD: input.cwd,
		PEER_AGENT_DIR: input.agentDir,
	});
	await peer.process.exited;
	return peer.first;
}
