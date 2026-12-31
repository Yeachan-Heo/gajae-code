/**
 * Factory claims (single-owner design §2.4, §13 step 1): each persisting factory claims its id
 * before its first write, under the mode it read once; `observe` never refuses; `off` makes no lock
 * call at all. The static and prototype writer inventories cover every factory's write paths; this
 * file pins the rules they cannot see: sync factories, refusal-free outcomes, a fork's legacy
 * source, the successor claim before the artifact copy, and subagent and staged children.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { FileLockAcquireStatus, FileLockProbeState, probeFileLock, tryAcquireFileLock } from "@gajae-code/natives";
import { Container, getTerminalId, TUI } from "@gajae-code/tui";
import { getAgentDir, getTerminalSessionsDir } from "@gajae-code/utils";
import type { Subprocess } from "bun";
import * as z from "zod/v4";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import type { Args } from "../../src/cli/args";
import { deleteSessionPickerCandidate } from "../../src/cli/session-picker";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import {
	createSessionManager,
	operatorFacingSessionOpenMessage,
	SessionResumeCancelledError,
	submitInteractiveInput,
} from "../../src/main";
import { type HeldSessionChoice, heldSessionWarningDialog } from "../../src/modes/components/session-held-warning";
import { SelectorController } from "../../src/modes/controllers/selector-controller";
import { initTheme } from "../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../src/modes/types";
import { createAgentSession, probeSessionOwners } from "../../src/sdk";
import { AgentSession, type AgentSessionConfig, type AgentSessionEvent } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { ManagedSessionDescendantStore } from "../../src/session/internal/managed-session-storage";
import {
	probeHeldSessions,
	RECLAIM_BACKOFF_BASE_MS,
	RECLAIM_HELD_FLOOR_MS,
	sessionClaimSetOf,
} from "../../src/session/internal/session-claim-set";
import { type SessionDestination, SessionManager, SessionManagerTestHooks } from "../../src/session/session-manager";
import {
	claimSessionOwner,
	inspectSessionOwners,
	probeSessionOwner,
	resetSessionOwnershipForTests,
	SessionHeldError,
	type SessionOwnerClaim,
	type SessionOwnerLockBackend,
	SessionOwnershipError,
	SessionOwnershipTestHooks,
	sessionOwnerKey,
	sessionOwnershipCounters,
} from "../../src/session/session-ownership";
import { liveSessionOwnershipMode, sessionOwnershipMode } from "../../src/session/session-ownership-mode";
import { FileSessionStorage } from "../../src/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const supported = process.platform === "linux" || process.platform === "darwin";
const roots: string[] = [];
const managers: SessionManager[] = [];

beforeAll(() => initTheme());

beforeEach(() => {
	SessionOwnershipTestHooks.mode = "observe";
});

afterEach(async () => {
	try {
		setSystemTime();
		for (const session of turnSessions.splice(0)) await session.dispose();
		for (const auth of authStores.splice(0)) auth.close();
		for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
		for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	} finally {
		delete SessionOwnershipTestHooks.mode;
		delete SessionOwnershipTestHooks.lockBackend;
		delete SessionManagerTestHooks.beforeExistingSessionHydration;
		vi.restoreAllMocks();
		resetSessionOwnershipForTests();
	}
});

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function keep<T extends SessionManager>(manager: T): T {
	managers.push(manager);
	return manager;
}

async function workspace() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-factory-claims-")));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const destination = SessionManager.managedDestination(cwd, agentDir);
	if (destination.kind !== "managed") throw new Error("expected a managed destination");
	return { root, cwd, destination };
}

/** A committed managed session, written in `off` so its own writes claim nothing. */
async function committed(place: Awaited<ReturnType<typeof workspace>>) {
	SessionOwnershipTestHooks.mode = "off";
	const manager = SessionManager.create(place.cwd, place.destination);
	manager.appendMessage(user("question"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile()!;
	const id = manager.getSessionId();
	await manager.close();
	SessionOwnershipTestHooks.mode = "observe";
	return { file, id };
}

/** The native locks, except that `heldIds` read as held by another process. */
function heldElsewhere(...heldIds: string[]): SessionOwnerLockBackend {
	const held = (sidecar: string) => heldIds.some(id => path.basename(sidecar).startsWith(`${sessionOwnerKey(id)}.`));
	return {
		tryAcquire: (sidecar, timeoutMs) =>
			held(sidecar)
				? Promise.resolve({ status: FileLockAcquireStatus.Held })
				: tryAcquireFileLock(sidecar, timeoutMs),
		probe: (sidecar, timeoutMs) =>
			held(sidecar) ? Promise.resolve({ state: FileLockProbeState.Held }) : probeFileLock(sidecar, timeoutMs),
	};
}

/** The native locks, except that claims of `failedIds` fail as an owners-directory lock error would. */
function failingFor(...failedIds: string[]): SessionOwnerLockBackend {
	const failed = (sidecar: string) =>
		failedIds.some(id => path.basename(sidecar).startsWith(`${sessionOwnerKey(id)}.`));
	return {
		tryAcquire: (sidecar, timeoutMs) =>
			failed(sidecar)
				? Promise.resolve({ status: FileLockAcquireStatus.Failed, code: "EACCES" })
				: tryAcquireFileLock(sidecar, timeoutMs),
		probe: (sidecar, timeoutMs) =>
			failed(sidecar) ? Promise.resolve({ state: FileLockProbeState.Free }) : probeFileLock(sidecar, timeoutMs),
	};
}

/** Every claim fails as an owners-directory lock error would; probes see nothing held. */
function failingForEveryId(): SessionOwnerLockBackend {
	return {
		tryAcquire: async () => ({ status: FileLockAcquireStatus.Failed, code: "EACCES" }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	};
}

async function state(sessionId: string): Promise<string> {
	return (await probeSessionOwner(sessionId)).state;
}

describe.if(supported)("factory claims", () => {
	it("create claims its fresh id in the background, a write in the same tick is covered, close releases", async () => {
		const place = await workspace();
		const manager = keep(SessionManager.create(place.cwd, place.destination));
		manager.appendMessage(user("same tick"));
		await manager.ensureOnDisk();
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		expect(sessionOwnershipCounters()).toMatchObject({ write_while_held: 0, write_without_claim: 0 });
		const owners = await inspectSessionOwners();
		expect(owners.held.map(sidecar => [sidecar.sessionId, sidecar.self])).toEqual([[manager.getSessionId(), true]]);
		await manager.close();
		expect(await state(manager.getSessionId())).toBe("free");
	});

	it("a strict close that throws after its writer closed releases the claims: nothing more is written", async () => {
		const place = await workspace();
		const manager = keep(SessionManager.create(place.cwd, place.destination));
		manager.appendMessage(user("before the close"));
		await manager.ensureOnDisk();
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		// Once the close has begun, the first read of whether the session persists fails. The close
		// reads it only after the writer is closed, in its last steps.
		const persists = Object.getOwnPropertyDescriptor(manager, "persist");
		let closing = false;
		const readers = vi.spyOn(manager, "joinCwdReaders").mockImplementation(async () => {
			closing = true;
		});
		Object.defineProperty(manager, "persist", {
			configurable: true,
			get: () => {
				if (closing) throw new Error("late close step failed");
				return persists?.value;
			},
		});
		await expect(manager.closeStrict()).rejects.toThrow("late close step failed");
		if (persists) Object.defineProperty(manager, "persist", persists);
		readers.mockRestore();
		expect(await state(manager.getSessionId())).toBe("free");
	});

	it("a strict close that throws before its writer closed keeps the claims for its retry", async () => {
		const place = await workspace();
		const manager = keep(SessionManager.create(place.cwd, place.destination));
		manager.appendMessage(user("before the close"));
		await manager.ensureOnDisk();
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		const readers = vi.spyOn(manager, "joinCwdReaders").mockImplementation(async () => {
			throw new Error("cwd readers failed");
		});
		await expect(manager.closeStrict()).rejects.toThrow("cwd readers failed");
		readers.mockRestore();
		// The writer is still open and could still write, so no other process may take the session.
		expect(await state(manager.getSessionId())).toBe("held");
		// The retry closes it, and then lets the claims go.
		expect((await manager.closeStrict()).kind).toBe("closed");
		expect(await state(manager.getSessionId())).toBe("free");
	});

	it("observe: a session held elsewhere, or a lock failure enforce would refuse, opens without a claim and is counted", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.lockBackend = heldElsewhere(id);
		const held = keep(await SessionManager.open(file, place.destination));
		// The refusal gate can tell the outcomes apart; only enforce refuses them.
		expect([held.getSessionId(), sessionClaimSetOf(held).has(id), await sessionClaimSetOf(held).settled()]).toEqual([
			id,
			false,
			"held",
		]);
		expect(sessionOwnershipCounters().claim_conflict).toBeGreaterThan(0);
		await held.close();

		SessionOwnershipTestHooks.lockBackend = failingFor(id);
		const failed = keep(await SessionManager.open(file, place.destination));
		expect([
			failed.getSessionId(),
			sessionClaimSetOf(failed).has(id),
			await sessionClaimSetOf(failed).settled(),
		]).toEqual([id, false, "failed"]);
		expect(sessionOwnershipCounters().claim_failed).toBeGreaterThan(0);
	});

	it("gjc acp keeps an in-memory manager: autoResume never opens, or contends for, the cwd's newest session", async () => {
		const place = await workspace();
		const settings = Settings.isolated({ autoResume: true });
		const destination = SessionManager.managedDestination(place.cwd, settings.getAgentDir());
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		const { id } = await committed({ ...place, destination });
		SessionOwnershipTestHooks.lockBackend = heldElsewhere(id);
		const args = { mode: "acp" } as Args;
		const acp = keep((await createSessionManager(args, place.cwd, settings))!);
		expect([acp.getSessionId() === id, acp.isPersisted(), sessionClaimSetOf(acp).sessionIds]).toEqual([
			false,
			false,
			[],
		]);
		// A resumed history marked the launch `--continue`, which the ACP option check refuses at startup.
		expect(args.continue).toBeUndefined();
		expect(sessionOwnershipCounters().claim_conflict).toBe(0);
		expect((await inspectSessionOwners()).held).toEqual([]);
	});

	it("gjc acp with autoResume off (the default) creates no persisting session and claims no fresh id", async () => {
		const place = await workspace();
		const acp = keep(
			(await createSessionManager({ mode: "acp" } as Args, place.cwd, Settings.isolated({ autoResume: false })))!,
		);
		expect([acp.isPersisted(), await sessionClaimSetOf(acp).settled()]).toEqual([false, undefined]);
		expect(sessionOwnershipCounters().claim_taken).toBe(0);
		expect((await inspectSessionOwners()).held).toEqual([]);
	});

	it("off: no factory or prepare makes a lock call", async () => {
		const place = await workspace();
		const { file } = await committed(place);
		SessionOwnershipTestHooks.mode = "off";
		const calls: string[] = [];
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async sidecar => {
				calls.push(sidecar);
				return { status: FileLockAcquireStatus.Held };
			},
			probe: async sidecar => {
				calls.push(sidecar);
				return { state: FileLockProbeState.Held };
			},
		};
		const opened = keep(await SessionManager.open(file, place.destination));
		await opened.prepareFork();
		keep(await SessionManager.forkFrom(file, place.cwd, place.destination));
		keep(await SessionManager.continueRecent(place.cwd, place.destination));
		keep(SessionManager.create(place.cwd, place.destination));
		expect(calls).toEqual([]);
	});

	it("prepareFork claims the successor after freezing its id and before copying artifacts", async () => {
		const place = await workspace();
		const { file } = await committed(place);
		const manager = keep(await SessionManager.open(file, place.destination));
		const claims = sessionClaimSetOf(manager);
		const copy = manager.copyArtifactsForFork.bind(manager);
		const claimedAtCopy: boolean[] = [];
		vi.spyOn(manager, "copyArtifactsForFork").mockImplementation(async (source, target) => {
			// The successor's id is in its transcript name; compare ids, not only order.
			const successor = path
				.basename(target)
				.replace(/\.jsonl$/, "")
				.split("_")
				.at(-1)!;
			claimedAtCopy.push(claims.has(successor) && successor !== manager.getSessionId());
			return copy(source, target);
		});
		const prepared = await manager.prepareFork();
		expect(claimedAtCopy).toEqual([true]);
		expect(await state(prepared!.sessionId)).toBe("held");
	});

	describe("a fork's legacy-directory source", () => {
		async function legacySource() {
			const place = await workspace();
			const { file, id } = await committed(place);
			const encoded = path
				.resolve(place.cwd)
				.replace(/^[/\\]/, "")
				.replace(/[/\\:]/g, "-");
			const legacyDir = path.join(place.destination.securityContext.sessionsRoot, `--${encoded}--`);
			await fs.mkdir(legacyDir, { recursive: true, mode: 0o700 });
			const legacy = path.join(legacyDir, path.basename(file));
			await fs.rename(file, legacy);
			return { place, legacy, id };
		}

		async function migratedCopies(directory: string, id: string): Promise<number> {
			const names = await fs.readdir(directory);
			return names.filter(name => name.endsWith(`${id}.jsonl`)).length;
		}

		it("free: migrates under a scoped claim, released once the fork holds its own id", async () => {
			const { place, legacy, id } = await legacySource();
			const fork = keep(await SessionManager.forkFrom(legacy, place.cwd, place.destination));
			expect(await migratedCopies(place.destination.directory, id)).toBe(1);
			expect([await state(id), await state(fork.getSessionId())]).toEqual(["free", "held"]);
		});

		it("a source whose id no sidecar can name still forks in observe", async () => {
			const { place, legacy } = await legacySource();
			const lines = (await fs.readFile(legacy, "utf8")).split("\n");
			lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), id: "" });
			await fs.writeFile(legacy, lines.join("\n"));
			const fork = keep(await SessionManager.forkFrom(legacy, place.cwd, place.destination));
			expect(sessionClaimSetOf(fork).has(fork.getSessionId())).toBe(true);
		});

		it("held elsewhere: is read in place, never migrated, never contended", async () => {
			const { place, legacy, id } = await legacySource();
			SessionOwnershipTestHooks.lockBackend = heldElsewhere(id);
			const fork = keep(await SessionManager.forkFrom(legacy, place.cwd, place.destination));
			expect(await migratedCopies(place.destination.directory, id)).toBe(0);
			expect(fork.getHeader()?.parentSession).toBe(id);
			expect(sessionOwnershipCounters().claim_conflict).toBe(0);
			expect(sessionClaimSetOf(fork).has(fork.getSessionId())).toBe(true);
		});
	});

	it("children are exempt for now (design §13 L2): a nested or staged child claims nothing, before or after commit", async () => {
		const place = await workspace();
		const parent = new ManagedSessionDescendantStore(
			place.destination.securityContext.rootAuthority,
			place.destination.directory,
			undefined,
			undefined,
			place.destination.securityContext.profileAgentDir,
		);
		const store = parent.deriveSubtree("child");
		const destination = SessionManager.nestedManagedDestination(store, store.dir);
		const nested = keep(
			await SessionManager.openNestedManaged(path.join(store.dir, "task.jsonl"), destination, store),
		);
		const staged = keep(
			await SessionManager.stagedNestedManaged(path.join(store.dir, "staged.jsonl"), destination, store),
		);
		staged.appendMessage(user("staged"));
		await staged.flush();
		await staged.commitStaged();
		nested.appendMessage(user("nested"));
		await nested.flush();
		expect((await inspectSessionOwners()).held).toEqual([]);
		expect(sessionOwnershipCounters()).toMatchObject({ write_while_held: 0, write_without_claim: 0 });
	});

	it("a background claim that lands after the manager rotated away is released at once", async () => {
		const place = await workspace();
		// Hold back the first claim until the rotation has settled.
		const gate = Promise.withResolvers<void>();
		let calls = 0;
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async (sidecar, timeoutMs) => {
				// The first acquire is create's background claim.
				if (calls++ === 0) await gate.promise;
				return tryAcquireFileLock(sidecar, timeoutMs);
			},
			probe: (sidecar, timeoutMs) => probeFileLock(sidecar, timeoutMs),
		};
		const manager = keep(SessionManager.create(place.cwd, place.destination));
		const first = manager.getSessionId();
		await manager.newSession();
		gate.resolve();
		await sessionClaimSetOf(manager).settled();
		await Bun.sleep(0);
		expect([await state(first), sessionClaimSetOf(manager).sessionIds]).toEqual(["free", [manager.getSessionId()]]);
	});
	it("setSessionFile (the /resume switch) claims an existing or a fresh target; a held target still switches, counted", async () => {
		const place = await workspace();
		const a = await committed(place);
		const b = await committed(place);
		const c = await committed(place);
		const manager = keep(await SessionManager.open(a.file, place.destination));
		await manager.setSessionFile(b.file);
		expect([await state(a.id), await state(b.id), sessionClaimSetOf(manager).sessionIds]).toEqual([
			"free",
			"held",
			[b.id],
		]);
		await manager.setSessionFile(path.join(path.dirname(a.file), "2026-01-01T00-00-00-000Z_fresh.jsonl"));
		expect([await state(b.id), sessionClaimSetOf(manager).sessionIds]).toEqual(["free", [manager.getSessionId()]]);
		expect(await state(manager.getSessionId())).toBe("held");
		// Observe never refuses: a target held elsewhere is switched to, without a claim, and counted.
		SessionOwnershipTestHooks.lockBackend = heldElsewhere(c.id);
		await manager.setSessionFile(c.file);
		expect([manager.getSessionId(), sessionClaimSetOf(manager).sessionIds]).toEqual([c.id, []]);
		expect(sessionOwnershipCounters().claim_conflict).toBe(1);
	});

	it("a failed open, or a strict open that returns early, keeps no claim", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionManagerTestHooks.beforeExistingSessionHydration = () => {
			throw new Error("hydration failed");
		};
		await expect(SessionManager.open(file, place.destination)).rejects.toThrow("hydration failed");
		await expect(SessionManager.open(file, SessionManager.explicitDestination(path.dirname(file)))).rejects.toThrow(
			"hydration failed",
		);
		expect(await state(id)).toBe("free");
		delete SessionManagerTestHooks.beforeExistingSessionHydration;
		const capture = SessionManager.captureTranscriptStrict(file);
		if (capture.kind !== "captured") throw new Error(`capture failed: ${capture.reason}`);
		const stale = { ...capture.snapshot.identity, sha256: "0".repeat(64) };
		capture.snapshot.close();
		expect((await SessionManager.openExistingStrict(stale, place.destination)).kind).toBe("error");
		expect(await state(id)).toBe("free");

		// A missing path creates a fresh session, claimed before its header write, which fails here.
		const missing = path.join(place.root, "missing.jsonl");
		const taken = sessionOwnershipCounters().claim_taken;
		const write = vi.spyOn(FileSessionStorage.prototype, "openWriter").mockImplementation(() => {
			throw new Error("disk full");
		});
		try {
			await expect(SessionManager.open(missing, SessionManager.explicitDestination(place.root))).rejects.toThrow(
				"disk full",
			);
		} finally {
			write.mockRestore();
		}
		expect(sessionOwnershipCounters().claim_taken).toBe(taken + 1);
		expect((await inspectSessionOwners()).held).toEqual([]);
	});
});

const holderScript = path.join(import.meta.dir, "session-ownership-holder-child.ts");
const holders: Subprocess<"pipe", "pipe", "pipe">[] = [];

afterEach(async () => {
	for (const child of holders.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
});

/** Another process, with HOME at the test's owners home, that holds `sessionId`; returns its pid. */
async function holdInAnotherProcess(sessionId: string): Promise<number> {
	const home = SessionOwnershipTestHooks.homeOverride;
	if (!home) throw new Error("the test preload sets the owners home");
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		OWNER_SESSION_ID: sessionId,
		OWNER_SURFACE: "terminal",
	};
	for (const key of Object.keys(env))
		if (key.startsWith("XDG_") || /^(GJC|PI)_(CONFIG|CODING_AGENT)_DIR$/.test(key)) delete env[key];
	const child = Bun.spawn([process.execPath, holderScript], {
		cwd: import.meta.dir,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	holders.push(child);
	const reader = child.stdout.getReader();
	let text = "";
	while (!text.includes("\n")) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`holder exited early: ${await new Response(child.stderr).text()}`);
		text += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	const ready = JSON.parse(text.slice(0, text.indexOf("\n"))) as { status: string; pid: number };
	if (ready.status !== "claimed") throw new Error(`holder did not claim: ${ready.status}`);
	return ready.pid;
}

/** Every file under `root`, with its bytes' hash and mtime: equal snapshots mean nothing was written. */
async function tree(root: string): Promise<string[]> {
	const names = (await fs.readdir(root, { recursive: true })).sort();
	return Promise.all(
		names.map(async name => {
			const stat = await fs.lstat(path.join(root, name));
			const bytes = stat.isFile() ? Bun.hash(await fs.readFile(path.join(root, name))).toString() : "dir";
			return `${name} ${bytes} ${stat.mtimeMs}`;
		}),
	);
}

// `committed()` leaves the mode at `observe`, so each test sets `enforce` after it.
describe.if(supported)("enforce refusals (5a)", () => {
	it("a session another process holds is refused, naming the holder, before the open writes anything", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		const pid = await holdInAnotherProcess(id);
		const before = await tree(place.root);
		const holder = { surface: "terminal" as const, pid };
		await expect(SessionManager.open(file, place.destination)).rejects.toMatchObject({
			code: "session_held",
			holder,
		});
		const capture = SessionManager.captureTranscriptStrict(file);
		if (capture.kind !== "captured") throw new Error(`capture failed: ${capture.reason}`);
		const identity = capture.snapshot.identity;
		capture.snapshot.close();
		await expect(SessionManager.openExistingStrict(identity, place.destination)).rejects.toBeInstanceOf(
			SessionHeldError,
		);
		// A large transcript opens bounded, which builds session-memory sidecars before the manager's
		// own claim: the refusal comes before them.
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 64;
		try {
			await expect(
				SessionManager.open(file, place.destination, undefined, undefined, "enabled"),
			).rejects.toBeInstanceOf(SessionHeldError);
		} finally {
			delete SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
		}
		expect(await tree(place.root)).toEqual(before);
		expect((await inspectSessionOwners()).held.filter(sidecar => sidecar.self)).toEqual([]);
		expect(operatorFacingSessionOpenMessage(new SessionHeldError(id, holder), { print: true })).toBe(
			`error: session ${id.slice(0, 8)} is open for writing in another terminal (pid ${pid}).\nOnly one process can write a session at a time. Close it there, or continue in a copy:\n  gjc -p --fork ${id} "<message>"`,
		);
		// A standalone rotation onto the held session is refused before it changes anything (design §1
		// row 9): the manager stays on its own session.
		const rotated = keep(SessionManager.create(place.cwd, place.destination));
		const own = rotated.getSessionId();
		await expect(rotated.setSessionFile(file)).rejects.toMatchObject({ code: "session_held", holder });
		expect(rotated.getSessionId()).toBe(own);
		// The SDK factory's gate: a manager whose rotation reached the held session while the live mode
		// was lowered is refused before createAgentSession's first write once enforce is back.
		SessionOwnershipTestHooks.mode = "observe";
		await rotated.setSessionFile(file);
		SessionOwnershipTestHooks.mode = "enforce";
		await expect(createAgentSession({ sessionManager: rotated })).rejects.toMatchObject({ code: "session_held" });
	});

	it("a switch onto a held target is refused before any event; a free target opens and stays claimed (design §1 row 9)", async () => {
		const place = await workspace();
		const heldTarget = await committed(place);
		const freeTarget = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		const pid = await holdInAnotherProcess(heldTarget.id);
		const events: string[] = [];
		const { session } = await createAgentSession({
			cwd: place.cwd,
			agentDir: path.join(place.root, "agent"),
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions: [
				api => {
					api.on("session_before_switch", async () => {
						events.push("session_before_switch");
					});
				},
			],
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["__none__"],
		});
		try {
			const own = session.sessionManager.getSessionId();
			await expect(session.switchSession(heldTarget.file)).rejects.toMatchObject({
				code: "session_held",
				holder: { surface: "terminal", pid },
			});
			expect(events).toEqual([]);
			expect(session.sessionManager.getSessionId()).toBe(own);
			// A free target opens; its admission claim is gone once the switch's own claim holds it.
			expect(await session.switchSession(freeTarget.file)).toBe(true);
			expect(events).toEqual(["session_before_switch"]);
			expect(session.sessionManager.getSessionId()).toBe(freeTarget.id);
			expect(sessionClaimSetOf(session.sessionManager).sessionIds).toEqual([freeTarget.id]);
		} finally {
			await session.dispose();
		}
		expect((await probeSessionOwners([freeTarget.id])).get(freeTarget.id)).toEqual({ state: "free" });
	});

	it("picker star and delete of a session another process holds are refused; observe writes as before (design §1 row 17)", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		const agentDir = path.join(place.root, "agent");
		const row = async () => {
			const found = (await SessionManager.listManagedForResumePickerReadOnly(place.cwd, agentDir)).find(
				session => session.id === id,
			);
			if (!found) throw new Error("the session is not listed");
			return found;
		};
		const starred = async () => (await row()).starred === true;
		SessionOwnershipTestHooks.mode = "enforce";
		const tui = keep(SessionManager.create(place.cwd, place.destination));
		const pid = await holdInAnotherProcess(id);
		const before = await tree(place.root);
		const held = `it is open in another terminal (pid ${pid}).`;
		// The bare `--resume` picker and the in-TUI `/resume` picker.
		await expect(
			SessionManager.setSessionStarredForPicker(await row(), true, undefined, { surface: "terminal" }),
		).rejects.toThrow(`Can't star this session: ${held}`);
		await expect(deleteSessionPickerCandidate(file)).rejects.toThrow(`Can't delete this session: ${held}`);
		// The `--session-dir` delete claims the id its header names.
		await expect(SessionManager.deleteExplicitCandidate(file, { surface: "terminal" })).rejects.toThrow(
			`Can't delete this session: ${held}`,
		);
		await expect(tui.setSessionStarredForPicker(await row(), true)).rejects.toThrow(
			`Can't star this session: ${held}`,
		);
		await expect(tui.dropSession(file)).rejects.toThrow(`Can't delete this session: ${held}`);
		// An in-memory TUI's manager claims nothing itself, but its picker still writes other sessions' files.
		const memory = keep(SessionManager.inMemory(place.cwd));
		await expect(memory.setSessionStarredForPicker(await row(), true)).rejects.toThrow(
			`Can't star this session: ${held}`,
		);
		expect(await tree(place.root)).toEqual(before);
		expect((await inspectSessionOwners()).held.filter(sidecar => sidecar.self && sidecar.sessionId === id)).toEqual(
			[],
		);
		// Observe: the write goes ahead as on dev, and the conflict is counted.
		SessionOwnershipTestHooks.mode = "observe";
		const conflicts = sessionOwnershipCounters().claim_conflict;
		await SessionManager.setSessionStarredForPicker(await row(), true, undefined, { surface: "terminal" });
		expect(await starred()).toBe(true);
		expect(sessionOwnershipCounters().claim_conflict).toBe(conflicts + 1);
		// The holder quits: a session this process holds is its own, so its picker writes go ahead.
		for (const child of holders.splice(0)) {
			child.kill("SIGKILL");
			await child.exited;
		}
		SessionOwnershipTestHooks.mode = "enforce";
		const own = keep(await SessionManager.open(file, place.destination));
		await own.setSessionStarredForPicker(await row(), false);
		expect(await starred()).toBe(false);
		await own.dropSession(file);
		expect(await Bun.file(file).exists()).toBe(false);
		expect(own.getSessionId()).not.toBe(id);
		expect(await state(id)).toBe("free");
	});

	it("enforce: resumeMissingExplicitSessionDeletion refuses a held explicit session before resuming its cleanup", async () => {
		const place = await workspace();
		const directory = path.join(place.root, "explicit");
		await fs.mkdir(directory, { recursive: true });
		const file = path.join(directory, "missing.jsonl");
		const id = "resume-missing-explicit-session";
		SessionOwnershipTestHooks.mode = "enforce";
		const pid = await holdInAnotherProcess(id);
		const before = await tree(place.root);
		await expect(
			SessionManager.resumeMissingExplicitSessionDeletion(file, { surface: "terminal" }, id),
		).rejects.toThrow(`Can't delete this session: it is open in another terminal (pid ${pid}).`);
		expect(await tree(place.root)).toEqual(before);
		expect((await inspectSessionOwners()).held.filter(sidecar => sidecar.self && sidecar.sessionId === id)).toEqual(
			[],
		);
	});

	it("observe adds no await: the switch admission and the held probes return undefined at once, even for a held session", async () => {
		const place = await workspace();
		const target = await committed(place);
		await holdInAnotherProcess(target.id);
		const manager = keep(SessionManager.create(place.cwd, place.destination));
		const observe = { surface: "terminal" as const, mode: "observe" as const };
		expect(manager.switchTargetAdmission(target.file)).toBeUndefined();
		expect(SessionManager.probeHeldTranscript(target.file, observe)).toBeUndefined();
		expect(probeHeldSessions(observe, [target.id])).toBeUndefined();
		// The same calls under enforce see the holder.
		SessionOwnershipTestHooks.mode = "enforce";
		await expect(
			SessionManager.probeHeldTranscript(target.file, { ...observe, mode: "enforce" }),
		).resolves.toBeInstanceOf(SessionHeldError);
	});

	it("/resume Fork whose switch a hook cancels deletes the copy; breadcrumb, session and source stay as they were", async () => {
		const place = await workspace();
		const source = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		await holdInAnotherProcess(source.id);
		// A terminal id, whatever runs the test: tmux and a stdin TTY take precedence over kitty's id,
		// so clear tmux's and read the breadcrumb path back from the same resolver gjc uses.
		const terminalEnv = ["TMUX", "TMUX_PANE", "KITTY_WINDOW_ID"].map(key => [key, process.env[key]] as const);
		const restoreTerminalEnv = () => {
			for (const [key, value] of terminalEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};
		delete process.env.TMUX;
		delete process.env.TMUX_PANE;
		process.env.KITTY_WINDOW_ID = "held-fork-test";
		const terminal = getTerminalId();
		const breadcrumb = terminal && path.join(getTerminalSessionsDir(), terminal);
		if (!breadcrumb) {
			restoreTerminalEnv();
			throw new Error("expected a terminal id");
		}
		const previousBreadcrumb = (await Bun.file(breadcrumb).exists()) ? await Bun.file(breadcrumb).text() : undefined;
		const { session } = await createAgentSession({
			cwd: place.cwd,
			agentDir: path.join(place.root, "agent"),
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions: [
				api => {
					api.on("session_before_switch", async () => ({ cancel: true }));
				},
			],
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["__none__"],
		}).catch(error => {
			restoreTerminalEnv();
			throw error;
		});
		const ui = new TUI(new VirtualTerminal(80, 12));
		try {
			session.sessionManager.appendMessage(user("own"));
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			await Bun.write(breadcrumb, "before\n");
			const own = session.sessionManager.getSessionId();
			const sourceBytes = await Bun.file(source.file).bytes();
			const transcripts = async () =>
				(await fs.readdir(path.dirname(source.file))).filter(name => name.endsWith(".jsonl")).sort();
			const before = await transcripts();
			const statuses: string[] = [];
			const fork = heldSessionWarningDialog(new SessionHeldError(source.id)).options[0];
			const context = {
				ui,
				statusContainer: new Container(),
				pendingMessagesContainer: new Container(),
				compactionQueuedMessages: [],
				pendingTools: new Map(),
				session,
				sessionManager: session.sessionManager,
				settings: { get: () => undefined, getAgentDir },
				showHookSelector: async () => fork,
				showStatus: (message: string) => statuses.push(message),
				resetIrcSession: () => {},
				resetAssistantTextPresentation: () => {},
				updateEditorBorderColor: () => {},
				rebuildInitialMessages: () => {},
				reloadTodos: async () => undefined,
			} as unknown as InteractiveModeContext;
			const controller = new SelectorController(context);
			await controller.handleResumeSession(source.file);

			expect(await transcripts()).toEqual(before);
			expect(await Bun.file(breadcrumb).text()).toBe("before\n");
			expect(session.sessionManager.getSessionId()).toBe(own);
			expect(await Bun.file(source.file).bytes()).toEqual(sourceBytes);
			expect(statuses).not.toContain("Resumed session");
			// The guard was released: a second /resume runs (and its copy goes the same way).
			await controller.handleResumeSession(source.file);
			expect(statuses).not.toContain("Resume already in progress");
			expect(await transcripts()).toEqual(before);
		} finally {
			ui.stop();
			restoreTerminalEnv();
			if (previousBreadcrumb === undefined) await fs.rm(breadcrumb, { force: true });
			else await Bun.write(breadcrumb, previousBreadcrumb);
			await session.dispose();
		}
	});

	it("a failed claim refuses too, but a fork reads a source it cannot claim in place", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = failingFor(id);
		await expect(SessionManager.open(file, place.destination)).rejects.toBeInstanceOf(SessionOwnershipError);
		// The fork's legacy source needs a migration, whose claim fails: it is read where it is.
		const encoded = path
			.resolve(place.cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-");
		const legacyDir = path.join(place.destination.securityContext.sessionsRoot, `--${encoded}--`);
		await fs.mkdir(legacyDir, { recursive: true, mode: 0o700 });
		const legacy = path.join(legacyDir, path.basename(file));
		await fs.rename(file, legacy);
		const fork = keep(await SessionManager.forkFrom(legacy, place.cwd, place.destination));
		expect(fork.getHeader()?.parentSession).toBe(id);
		expect((await fs.readdir(place.destination.directory)).filter(name => name.endsWith(`${id}.jsonl`))).toEqual([]);
	});

	it("the live mode only lowers a refusal: an operator's observe reaches a manager opened under enforce", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		await holdInAnotherProcess(id);
		SessionOwnershipTestHooks.mode = "observe";
		const opened = keep(
			await SessionManager.open(file, place.destination, undefined, undefined, undefined, {
				surface: "terminal",
				mode: "enforce",
			}),
		);
		expect([opened.getSessionId(), await sessionClaimSetOf(opened).settled()]).toEqual([id, "held"]);
		await opened.close();
		// Only an explicit lower mode lowers it: this process's config names none, so a factory that
		// read enforce from its own settings (another agent directory, say) still refuses.
		delete SessionOwnershipTestHooks.mode;
		await expect(
			SessionManager.open(file, place.destination, undefined, undefined, undefined, {
				surface: "app",
				mode: "enforce",
			}),
		).rejects.toBeInstanceOf(SessionHeldError);
	});

	it("--continue and autoResume start fresh with the notice when the newest session is held; -p --continue refuses", async () => {
		const place = await workspace();
		const settings = Settings.isolated({ autoResume: true });
		const destination = SessionManager.managedDestination(place.cwd, settings.getAgentDir());
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		const older = await committed({ ...place, destination });
		const newest = await committed({ ...place, destination });
		SessionOwnershipTestHooks.mode = "enforce";
		const pid = await holdInAnotherProcess(newest.id);
		const notices: string[] = [];
		const tui = { interactive: true, notice: (message: string) => notices.push(message) };
		const fresh = keep(
			(await createSessionManager({ continue: true } as Args, place.cwd, settings, "terminal", tui))!,
		);
		expect([fresh.getSessionId() === newest.id, fresh.getSessionId() === older.id]).toEqual([false, false]);
		expect(notices).toEqual([
			`Your most recent session is open in another terminal (pid ${pid}), so a new session was started. Run gjc --resume to pick a session.`,
		]);
		const print = { interactive: false, notice: (message: string) => notices.push(message) };
		await expect(
			createSessionManager({ continue: true } as Args, place.cwd, settings, "print", print),
		).rejects.toMatchObject({ code: "session_held", sessionId: newest.id });
		// autoResume was not asked for, so even -p starts fresh, with the notice, and is not marked --continue.
		const args = {} as Args;
		const auto = keep((await createSessionManager(args, place.cwd, settings, "print", print))!);
		expect([auto.getSessionId() === newest.id, args.continue, notices.length]).toEqual([false, undefined, 2]);
	});

	it.each([
		"id",
		"path",
	] as const)("an interactive --resume <%s> of a held session warns before the folder question: Fork copies it, Cancel opens nothing (design §1 row 1)", async form => {
		const place = await workspace();
		const settings = Settings.isolated();
		// The session belongs to another folder, so a free one would get the y/N fork question first.
		const elsewhere = path.join(place.root, "elsewhere");
		await fs.mkdir(elsewhere);
		const destination = SessionManager.managedDestination(elsewhere, settings.getAgentDir());
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		const source = await committed({ ...place, cwd: elsewhere, destination });
		SessionOwnershipTestHooks.mode = "enforce";
		const pid = await holdInAnotherProcess(source.id);
		const bytes = await Bun.file(source.file).bytes();
		const warned: (number | undefined)[] = [];
		const forked: string[] = [];
		const tui = (choice: HeldSessionChoice) => ({
			interactive: true,
			notice: () => {},
			held: {
				choose: async (error: SessionHeldError) => {
					warned.push(error.holder?.pid);
					return choice;
				},
				forked: (message: string) => forked.push(message),
			},
		});
		const resume = () => ({ resume: form === "id" ? source.id : source.file }) as Args;
		await expect(
			createSessionManager(resume(), place.cwd, settings, "terminal", tui("cancel")),
		).rejects.toBeInstanceOf(SessionResumeCancelledError);
		const copy = keep((await createSessionManager(resume(), place.cwd, settings, "terminal", tui("fork")))!);
		expect([copy.getSessionId() === source.id, copy.getHeader()?.parentSession, copy.getCwd()]).toEqual([
			false,
			source.id,
			place.cwd,
		]);
		expect(warned).toEqual([pid, pid]);
		expect(forked).toEqual([`Forked into a new session. The original stays with another terminal (pid ${pid}).`]);
		expect(await Bun.file(source.file).bytes()).toEqual(bytes);
		// Without a terminal to ask on, the open itself refuses, as in 5a.
		await expect(
			createSessionManager({ resume: source.file } as Args, place.cwd, settings, "terminal", {
				interactive: true,
				notice: () => {},
			}),
		).rejects.toMatchObject({ code: "session_held", holder: { pid } });
	});

	it("continueRecent skips a held bounded candidate it could not continue, and stops at one it could", async () => {
		const place = await workspace();
		/** A linear, compacted transcript, as the bounded loader serves; `reply` ends it on an assistant turn. */
		const compacted = async (reply: boolean): Promise<string> => {
			SessionOwnershipTestHooks.mode = "off";
			const manager = SessionManager.create(place.cwd, place.destination);
			const kept = manager.appendMessage(user("question"));
			if (reply)
				manager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "answer" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				});
			manager.appendCompaction("summary", "short", kept, 10);
			await manager.ensureOnDisk();
			await manager.flush();
			const id = manager.getSessionId();
			await manager.close();
			SessionOwnershipTestHooks.mode = "enforce";
			return id;
		};
		const older = { id: await compacted(false) };
		// The newest ends on an assistant reply: today's bounded rule does not continue it.
		const finishedId = await compacted(true);
		await holdInAnotherProcess(finishedId);
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 64;
		try {
			const continued = keep(
				await SessionManager.continueRecent(place.cwd, place.destination, undefined, undefined, "enabled"),
			);
			expect(continued.getSessionId()).toBe(older.id);
			await continued.close();
			// Held and continuable: the search ends there, refused.
			await holdInAnotherProcess(older.id);
			await expect(
				SessionManager.continueRecent(place.cwd, place.destination, undefined, undefined, "enabled"),
			).rejects.toMatchObject({ code: "session_held", sessionId: older.id });
		} finally {
			delete SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
		}
	});

	it("the kill switch reads the operator's config.yml: off or observe there drops the next refusal; a silent or unreadable one keeps it", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		await holdInAnotherProcess(id);
		// No test mode: both reads are real. The factory read enforce; only the reread file may lower it.
		delete SessionOwnershipTestHooks.mode;
		const openUnderEnforce = () =>
			SessionManager.open(file, place.destination, undefined, undefined, undefined, {
				surface: "terminal",
				mode: "enforce",
			});
		const decisions = async (configPath: string) => {
			const seen: string[] = [];
			for (const mode of ["off", "observe", undefined, "unreadable"] as const) {
				await fs.rm(configPath, { recursive: true, force: true });
				if (mode === "unreadable") await fs.mkdir(configPath);
				else if (mode !== undefined) await Bun.write(configPath, `session:\n  ownership:\n    mode: ${mode}\n`);
				try {
					await (await openUnderEnforce()).close();
					seen.push(`${mode}: opened`);
				} catch (error) {
					seen.push(`${mode}: ${(error as { code?: string }).code}`);
				}
			}
			await fs.rm(configPath, { recursive: true, force: true });
			return seen;
		};
		const expected = ["off: opened", "observe: opened", "undefined: session_held", "unreadable: session_held"];
		// Without process settings (an embedding): the process agent directory's file.
		const processConfig = path.join(getAgentDir(), "config.yml");
		if (!getAgentDir().includes("gjc-test-agent-")) throw new Error("the test preload isolates the agent directory");
		if (await Bun.file(processConfig).exists())
			throw new Error("expected no config.yml in the isolated agent directory");
		// A refusal's reread never changes the mode later factories read once.
		resetSettingsForTest();
		// No config.yml: the default mode, which the factory then keeps.
		expect(sessionOwnershipMode()).toBe("enforce");
		await Bun.write(processConfig, "session:\n  ownership:\n    mode: off\n");
		expect(liveSessionOwnershipMode()).toBe("off");
		expect(sessionOwnershipMode()).toBe("enforce");
		expect(await decisions(processConfig)).toEqual(expected);
		// With process settings (the TUI, -p): their agent directory's file, read again past their cache.
		const agentDir = path.join(place.root, "agent");
		await Settings.init({ cwd: place.cwd, agentDir });
		try {
			expect(await decisions(path.join(agentDir, "config.yml"))).toEqual(expected);
		} finally {
			resetSettingsForTest();
		}
	});

	it("createAgentSession refuses the session it creates when its claim fails, closes it, and keeps no claim", async () => {
		const place = await workspace();
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = failingForEveryId();
		const close = vi.spyOn(SessionManager.prototype, "close");
		await expect(
			createAgentSession({
				cwd: place.cwd,
				agentDir: path.join(place.root, "agent"),
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: ["__none__"],
			}),
		).rejects.toBeInstanceOf(SessionOwnershipError);
		expect(close).toHaveBeenCalledTimes(1);
		expect((await inspectSessionOwners()).held).toEqual([]);
	});

	it("a refused missing-path open leaves no file, and no session directory it created", async () => {
		const place = await workspace();
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = failingForEveryId();
		const directory = path.join(place.root, "explicit");
		await expect(
			SessionManager.open(path.join(directory, "new.jsonl"), SessionManager.explicitDestination(directory)),
		).rejects.toBeInstanceOf(SessionOwnershipError);
		expect(await Bun.file(directory).exists()).toBe(false);
		expect(await fs.stat(directory).catch(() => "absent")).toBe("absent");
	});

	it("createAgentSession's owner option names the holder other processes see", async () => {
		const place = await workspace();
		const { session } = await createAgentSession({
			cwd: place.cwd,
			agentDir: path.join(place.root, "agent"),
			settings: Settings.isolated(),
			owner: { surface: "app" },
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["__none__"],
		});
		try {
			const id = session.sessionManager.getSessionId();
			expect((await probeSessionOwners([id])).get(id)).toMatchObject({
				state: "held",
				self: true,
				holder: { surface: "app", pid: process.pid },
			});
		} finally {
			await session.dispose();
		}
	});
});

const turnSessions: AgentSession[] = [];
const authStores: AuthStorage[] = [];

/** An AgentSession on `manager` whose model answers every turn, counting the turns that reach it. */
async function turnSession(
	manager: SessionManager,
	settings: Record<string, unknown> = {},
	config: Partial<AgentSessionConfig> = {},
) {
	const auth = await AuthStorage.create(path.join(roots.at(-1)!, `auth-${authStores.length}.db`));
	authStores.push(auth);
	auth.setRuntimeApiKey("anthropic", "test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("expected a bundled model");
	let turns = 0;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: () => {
			turns += 1;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = { ...createAssistantMessage("ok"), timestamp: Date.now() };
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
		modelRegistry: new ModelRegistry(auth, path.join(roots.at(-1)!, "models.yml")),
		...config,
	});
	turnSessions.push(session);
	const notices: string[] = [];
	session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "notice" && event.source === "session-ownership") notices.push(event.message);
	});
	return { session, notices, turns: () => turns };
}

/** The native locks, except that every claim times out while `stall.on` is set. */
function stallingLocks(stall: { on: boolean }): SessionOwnerLockBackend {
	return {
		tryAcquire: (sidecar, timeoutMs) =>
			stall.on
				? Promise.resolve({ status: FileLockAcquireStatus.TimedOut, code: "timed_out" })
				: tryAcquireFileLock(sidecar, timeoutMs),
		probe: probeFileLock,
	};
}

async function stopHolder(): Promise<void> {
	const child = holders.at(-1);
	if (!child) throw new Error("no holder to stop");
	child.kill("SIGKILL");
	await child.exited;
}

const ownedHere = async (sessionId: string) =>
	(await inspectSessionOwners()).held.some(sidecar => sidecar.sessionId === sessionId && sidecar.self);

// Design §2.7 and §13.1 (timeout-latch policy): turn start re-attempts a claim the open did not take.
describe.if(supported)("turn start re-attempts the current session's claim", () => {
	it("observe: a session held at open runs unclaimed; once the holder exits, the next turn after the backoff claims it", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		await holdInAnotherProcess(id);
		const manager = keep(await SessionManager.open(file, place.destination));
		const claims = sessionClaimSetOf(manager);
		expect(await claims.settled()).toBe("held");
		const conflicts = sessionOwnershipCounters().claim_conflict;
		const { session, turns } = await turnSession(manager);

		// Past the open's backoff the turn re-attempts in the background; the same outcome again is not
		// counted again, so the counters count the open, not the turns.
		setSystemTime(Date.now() + RECLAIM_HELD_FLOOR_MS + 1);
		await session.prompt("while held");
		expect([turns(), await claims.settled(), await ownedHere(id)]).toEqual([1, "held", false]);
		expect(sessionOwnershipCounters().claim_conflict).toBe(conflicts);
		await stopHolder();
		// Within the backoff no lock call is made: the turn runs unclaimed, as observe never refuses.
		await session.prompt("inside the backoff");
		expect([turns(), await claims.settled(), await ownedHere(id)]).toEqual([2, "held", false]);
		setSystemTime(Date.now() + RECLAIM_HELD_FLOOR_MS + 1);
		await session.prompt("after the holder exited");
		expect([turns(), await claims.settled(), await ownedHere(id)]).toEqual([3, "claimed", true]);
		expect(await fs.readFile(file, "utf8")).toContain("after the holder exited");
	});

	it("observe: a turn never waits on a stalled lock; the re-attempt runs beside it and claims once the lock recovers", async () => {
		const place = await workspace();
		const { id, file } = await committed(place);
		SessionOwnershipTestHooks.lockBackend = stallingLocks({ on: true });
		const manager = keep(await SessionManager.open(file, place.destination));
		const claims = sessionClaimSetOf(manager);
		expect(await claims.settled()).toBe("none");
		const failOpen = sessionOwnershipCounters().fail_open;
		const { session, turns } = await turnSession(manager);

		// The retry must actually start, and the turn must finish before we let it time out.
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async () => {
				entered.resolve();
				await gate.promise;
				return { status: FileLockAcquireStatus.TimedOut, code: "timed_out" };
			},
			probe: probeFileLock,
		};
		setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
		try {
			const started = performance.now();
			await Promise.all([session.prompt("beside a stall"), entered.promise]);
			expect(performance.now() - started).toBeLessThan(1_000);
			expect(turns()).toBe(1);
		} finally {
			gate.resolve();
		}
		expect(await claims.settled()).toBe("none");
		expect(sessionOwnershipCounters().fail_open).toBe(failOpen);
		SessionOwnershipTestHooks.lockBackend = stallingLocks({ on: false });
		setSystemTime(Date.now() + 2 * RECLAIM_BACKOFF_BASE_MS + 1);
		await session.prompt("after the stall");
		expect([turns(), await claims.settled(), await ownedHere(id)]).toEqual([2, "claimed", true]);
	});

	it("enforce: a claim that timed out at open leaves claims on; the turn runs with a notice, and a later turn claims", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		const stall = { on: true };
		SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
		const manager = keep(await SessionManager.open(file, place.destination));
		expect(await sessionClaimSetOf(manager).settled()).toBe("none");
		const { session, notices, turns } = await turnSession(manager);

		const failOpen = sessionOwnershipCounters().fail_open;

		// The open's own timeout seeds the backoff: the first turn does not stall on the lock again.
		await session.prompt("right after the open");
		expect([turns(), notices.length, await ownedHere(id)]).toEqual([1, 0, false]);
		setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
		await session.prompt("while stalled");
		expect([turns(), notices.length, await ownedHere(id)]).toEqual([2, 1, false]);
		expect(sessionOwnershipCounters().fail_open).toBe(failOpen);
		stall.on = false;
		await session.prompt("inside the backoff");
		expect([turns(), notices.length, await ownedHere(id)]).toEqual([3, 1, false]);
		// A re-attempt that fails is refused as at open, at every turn: no backoff lets a turn through.
		SessionOwnershipTestHooks.lockBackend = failingFor(id);
		setSystemTime(Date.now() + 2 * RECLAIM_BACKOFF_BASE_MS + 1);
		await expect(session.prompt("failed")).rejects.toBeInstanceOf(SessionOwnershipError);
		await expect(session.prompt("failed again")).rejects.toBeInstanceOf(SessionOwnershipError);
		expect(turns()).toBe(3);
		SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
		await session.prompt("after the stall");
		expect([turns(), notices.length, await ownedHere(id)]).toEqual([4, 1, true]);
	});

	it("enforce: a turn that starts while a re-attempt is in flight waits for it, then refuses the held outcome", async () => {
		const place = await workspace();
		const { file } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = stallingLocks({ on: true });
		const manager = keep(await SessionManager.open(file, place.destination));
		const { session, turns } = await turnSession(manager);
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let attempts = 0;
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async () => {
				attempts += 1;
				entered.resolve();
				await gate.promise;
				return { status: FileLockAcquireStatus.Held };
			},
			probe: probeFileLock,
		};
		try {
			// Another re-attempt, started before the turn: the turn must join it, not start its own.
			setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
			const inFlight = sessionClaimSetOf(manager).reclaimCurrent();
			await entered.promise;
			let settled = false;
			const turn = session.prompt("joins the re-attempt").finally(() => {
				settled = true;
			});
			turn.catch(() => undefined);
			await Bun.sleep(50);
			expect([settled, turns(), attempts]).toEqual([false, 0, 1]);
			gate.resolve();
			await expect(turn).rejects.toBeInstanceOf(SessionHeldError);
			expect((await inFlight)?.refusal).toBeInstanceOf(SessionHeldError);
			expect([turns(), attempts]).toEqual([0, 1]);
		} finally {
			gate.resolve();
		}
	});

	it("enforce: a turn on a session another process now holds is refused before it writes, and the TUI shows the held warning", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		const stall = { on: true };
		SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
		const manager = keep(await SessionManager.open(file, place.destination));
		const { session, turns } = await turnSession(manager);
		stall.on = false;
		// Unclaimed after the stall, so another process could claim it.
		const pid = await holdInAnotherProcess(id);
		const before = await fs.readFile(file);

		setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
		await expect(session.prompt("refused")).rejects.toMatchObject({
			code: "session_held",
			holder: { surface: "terminal", pid },
		});
		expect(turns()).toBe(0);
		expect(await fs.readFile(file)).toEqual(before);
		// The turn gate found the holder; the write path enforces it for writers outside a turn.
		let written: unknown;
		try {
			manager.appendCustomEntry("reclaim-test", { note: "outside a turn" });
		} catch (error) {
			written = error;
		}
		expect(written).toBeInstanceOf(SessionHeldError);
		// A refused header patch (a rename, an auto-title) is undone in memory too, so no later rewrite
		// writes it.
		const name = manager.getSessionName();
		await expect(manager.setSessionName("renamed while held", "user")).rejects.toBeInstanceOf(SessionHeldError);
		expect([manager.getSessionName(), manager.getHeader()?.title]).toEqual([name, name]);
		expect(await fs.readFile(file)).toEqual(before);
		// A held session is checked at every turn (no backoff), and the TUI routes the refusal.
		const refused: unknown[] = [];
		const errors: string[] = [];
		await submitInteractiveInput(
			{
				markPendingSubmissionStarted: () => true,
				finishPendingSubmission: () => {},
				showError: message => errors.push(message),
				checkShutdownRequested: async () => {},
				waitForAgentEnd: () => ({ promise: Promise.withResolvers<void>().promise, dispose: () => {} }),
				handleRefusedSessionTurn: error => refused.push(error),
			},
			session,
			{ text: "refused again", cancelled: false, started: false },
		);
		expect([refused.length, refused[0] instanceof SessionHeldError, errors, turns()]).toEqual([1, true, [], 0]);

		// The TUI's warning is /resume's flow for the session's own file, Fork and Cancel only; Cancel
		// keeps the session here, unsent.
		const heldWarning = await resumeOwnFile(session, manager, file, "cancel");
		expect([heldWarning.offered, heldWarning.status, manager.getSessionId()]).toEqual([2, "Not sent", id]);
		expect(await fs.readFile(file)).toEqual(before);

		// The holder gone, the next enforce turn claims (no backoff), and the write gate lifts.
		await stopHolder();
		await session.prompt("after the holder exited");
		expect([turns(), await ownedHere(id)]).toEqual([1, true]);
		manager.appendCustomEntry("reclaim-test", { note: "claimed now" });
		await manager.flush();
		expect(await fs.readFile(file, "utf8")).toContain("claimed now");
	});

	it("enforce: header patches queued together leave memory matching the transcript in every order, refused or with the gate lifting between them", async () => {
		/** The header as the transcript records it: the header line with its patches applied. */
		const diskHeader = async (file: string) => {
			const records = (await fs.readFile(file, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>);
			const header = { ...records[0] } as { title?: string; titleSource?: string; starred?: boolean };
			for (const record of records)
				if (record.type === "header_patch") Object.assign(header, record.patch as object);
			return { title: header.title, titleSource: header.titleSource, starred: header.starred === true };
		};
		const memoryHeader = (manager: SessionManager) => {
			const header = manager.getHeader();
			expect(manager.getSessionName()).toBe(header?.title);
			return { title: header?.title, titleSource: header?.titleSource, starred: manager.isSessionStarred() };
		};
		const settle = () => Bun.sleep(10);
		// Each order queues its patches while the first waits (a title waits on its hook; star-first patches
		// are queued back to back), and with `liftAt` the gate lifts at that write.
		const orders: {
			readonly name: string;
			readonly liftAt: number;
			readonly run: (manager: SessionManager, releaseTitle: () => void) => Promise<unknown>[];
		}[] = [
			{
				name: "title then star",
				liftAt: 2,
				run: (manager, release) => {
					const title = manager.setSessionName("queued title", "user");
					return [
						title,
						settle().then(() => manager.setSessionStarred(true)),
						settle().then(settle).then(release),
					];
				},
			},
			{
				name: "star then title",
				liftAt: 2,
				run: (manager, release) => {
					release();
					return [manager.setSessionStarred(true), manager.setSessionName("queued title", "user")];
				},
			},
			{
				name: "star, star, star (true, false, true) behind a held title",
				liftAt: 3,
				run: (manager, release) => {
					const blocker = manager.setSessionName("queued title", "user");
					const stars = (async () => {
						const outcomes: unknown[] = [];
						for (const starred of [true, false, true]) {
							await settle();
							outcomes.push(manager.setSessionStarred(starred).catch(error => error));
						}
						await settle();
						release();
						return Promise.all(outcomes);
					})();
					return [blocker, stars];
				},
			},
		];
		try {
			for (const order of orders) {
				for (const lift of [false, true]) {
					const place = await workspace();
					const { file, id } = await committed(place);
					SessionOwnershipTestHooks.mode = "enforce";
					const stall = { on: true };
					SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
					const manager = keep(await SessionManager.open(file, place.destination));
					const { session } = await turnSession(manager);
					stall.on = false;
					await holdInAnotherProcess(id);
					setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
					await expect(session.prompt("refused")).rejects.toBeInstanceOf(SessionHeldError);
					const before = memoryHeader(manager);
					expect(await diskHeader(file)).toEqual(before);
					let lifted: SessionOwnerClaim | undefined;
					if (lift) {
						await stopHolder();
						const taken = await claimSessionOwner(id, { surface: "terminal" });
						if (taken.status !== "claimed") throw new Error(`expected a claim, got ${taken.status}`);
						lifted = taken.claim;
					}
					const titleWaits = Promise.withResolvers<void>();
					SessionManagerTestHooks.beforeTitlePatchPersistence = () => titleWaits.promise;
					let fences = 0;
					SessionManagerTestHooks.beforePersistPatchFence = () => {
						fences += 1;
						if (fences === order.liftAt && lifted) sessionClaimSetOf(manager).add(lifted);
					};
					await Promise.allSettled(order.run(manager, () => titleWaits.resolve()));
					const memory = memoryHeader(manager);
					expect({ order: order.name, lift, disk: await diskHeader(file) }).toEqual({
						order: order.name,
						lift,
						disk: memory,
					});
					if (!lift) expect({ order: order.name, memory }).toEqual({ order: order.name, memory: before });
					lifted?.release();
					delete SessionManagerTestHooks.beforeTitlePatchPersistence;
					delete SessionManagerTestHooks.beforePersistPatchFence;
				}
			}
		} finally {
			delete SessionManagerTestHooks.beforeTitlePatchPersistence;
			delete SessionManagerTestHooks.beforePersistPatchFence;
		}
	});

	it("enforce: a legacy-starred header upgraded for a star that is then refused stays unstarred, and a later title writes no star", async () => {
		const place = await workspace();
		const directory = path.join(place.root, "explicit");
		const destination = SessionManager.explicitDestination(directory);
		SessionOwnershipTestHooks.mode = "off";
		const seed = SessionManager.create(place.cwd, destination);
		seed.appendMessage(user("question"));
		await seed.ensureOnDisk();
		await seed.flush();
		const file = seed.getSessionFile()!;
		const id = seed.getSessionId();
		await seed.close();
		// A legacy header: `starred` in the header line, no star patch version.
		const lines = (await fs.readFile(file, "utf8")).split("\n");
		const legacy = JSON.parse(lines[0]) as Record<string, unknown>;
		delete legacy.starredPatchVersion;
		legacy.starred = true;
		lines[0] = JSON.stringify(legacy);
		await Bun.write(file, lines.join("\n"));
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = stallingLocks({ on: true });
		const manager = keep(await SessionManager.open(file, destination));
		const claims = sessionClaimSetOf(manager);
		await manager.setSessionName("first title", "user");
		try {
			// The star's upgrade rewrites the file without the legacy `starred`; then the star patch itself
			// meets a held session.
			SessionManagerTestHooks.beforePersistPatchFence = () => claims.noteOutcome(id, { status: "held" });
			await expect(manager.setSessionStarred(true)).rejects.toBeInstanceOf(SessionHeldError);
		} finally {
			delete SessionManagerTestHooks.beforePersistPatchFence;
		}
		expect([manager.isSessionStarred(), manager.getHeader()?.starred]).toEqual([false, undefined]);
		expect((await transcriptHeader(file)).starred).toBe(false);
		// The gate lifts; the next title's star companion comes from what the transcript holds.
		claims.noteOutcome(id, { status: "none", skipped: "timed_out" });
		await manager.setSessionName("second title", "user");
		await manager.flush();
		expect(await transcriptHeader(file)).toMatchObject({ title: "second title", starred: false });
		expect(manager.isSessionStarred()).toBe(false);
	});

	it("a write failure on the first of queued star toggles leaves the last one's value, then the transcript's", async () => {
		// No ownership here: the latched write failure keeps close() from releasing a claim.
		for (const sequence of [
			[true, false, true],
			[true, false],
		]) {
			const place = await workspace();
			const { file } = await committed(place);
			SessionOwnershipTestHooks.mode = "off";
			const manager = keep(await SessionManager.open(file, place.destination));
			const titleWaits = Promise.withResolvers<void>();
			let fences = 0;
			let atFirstFailure: boolean | undefined;
			SessionManagerTestHooks.beforeTitlePatchPersistence = () => titleWaits.promise;
			SessionManagerTestHooks.beforePersistPatchFence = () => {
				fences += 1;
				if (fences === 2) throw new Error("injected write failure");
			};
			try {
				const blocker = manager.setSessionName("blocker", "user");
				const toggles: Promise<unknown>[] = [];
				for (const starred of sequence) {
					await Bun.sleep(10);
					const toggle = manager.setSessionStarred(starred);
					if (toggles.length === 0)
						toggle.catch(() => {
							atFirstFailure = manager.isSessionStarred();
						});
					toggles.push(toggle);
				}
				await Bun.sleep(10);
				titleWaits.resolve();
				const outcomes = await Promise.allSettled([blocker, ...toggles]);
				const expected: string[] = ["fulfilled", ...sequence.map(() => "rejected")];
				expect(outcomes.map(outcome => outcome.status as string)).toEqual(expected);
			} finally {
				delete SessionManagerTestHooks.beforeTitlePatchPersistence;
				delete SessionManagerTestHooks.beforePersistPatchFence;
			}
			// The first's failure left the last toggle's value; every toggle failed, so memory ends where
			// the transcript is.
			expect({ sequence, atFirstFailure }).toEqual({ sequence, atFirstFailure: sequence.at(-1) });
			expect({ sequence, starred: manager.isSessionStarred() }).toEqual({
				sequence,
				starred: (await transcriptHeader(file)).starred,
			});
		}
	});

	it("enforce: Fork from a refused turn continues in a copy and leaves the original to its holder", async () => {
		const place = await workspace();
		const { file, id } = await committed(place);
		SessionOwnershipTestHooks.mode = "enforce";
		const stall = { on: true };
		SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
		const manager = keep(await SessionManager.open(file, place.destination));
		const { session, turns } = await turnSession(manager);
		stall.on = false;
		await holdInAnotherProcess(id);
		const before = await fs.readFile(file);
		setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
		await expect(session.prompt("refused")).rejects.toBeInstanceOf(SessionHeldError);

		expect((await resumeOwnFile(session, manager, file, "fork")).offered).toBe(2);
		const forkId = manager.getSessionId();
		expect(forkId).not.toBe(id);
		await session.prompt("in the fork");
		expect([turns(), await ownedHere(forkId), await ownedHere(id)]).toEqual([1, true, false]);
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("enforce: an append through an already-open transcript writer is refused once another process holds the session", async () => {
		const place = await workspace();
		const directory = path.join(place.root, "explicit");
		const destination = SessionManager.explicitDestination(directory);
		SessionOwnershipTestHooks.mode = "off";
		const seed = SessionManager.create(place.cwd, destination);
		seed.appendMessage(user("question"));
		await seed.ensureOnDisk();
		await seed.flush();
		const file = seed.getSessionFile()!;
		const id = seed.getSessionId();
		await seed.close();
		SessionOwnershipTestHooks.mode = "enforce";
		const stall = { on: true };
		SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
		const manager = keep(await SessionManager.open(file, destination));
		const { session, turns } = await turnSession(manager);
		// The unclaimed turn after the stalled open opens the transcript writer.
		await session.prompt("opens the writer");
		await manager.flush();
		expect(turns()).toBe(1);
		stall.on = false;
		const pid = await holdInAnotherProcess(id);
		setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
		await expect(session.prompt("refused")).rejects.toMatchObject({ code: "session_held", holder: { pid } });
		const before = await fs.readFile(file);
		let written: unknown;
		try {
			manager.appendCustomEntry("reclaim-test", { note: "through the open writer" });
		} catch (error) {
			written = error;
		}
		expect(written).toBeInstanceOf(SessionHeldError);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);

		// A refused write re-attempts in the background, so once the holder exits the gate lifts
		// without a turn.
		await stopHolder();
		setSystemTime(Date.now() + RECLAIM_HELD_FLOOR_MS + 1);
		expect(() => manager.appendCustomEntry("reclaim-test", { note: "stale held" })).toThrow();
		await Bun.sleep(0);
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		manager.appendCustomEntry("reclaim-test", { note: "after the gate lifted" });
		await manager.flush();
		expect(await fs.readFile(file, "utf8")).toContain("after the gate lifted");
	});
});

/** Compaction settings that leave the seeded conversation something to summarize. */
const compactable = {
	"compaction.keepRecentTokens": 1,
	"contextPromotion.enabled": false,
	"retry.enabled": false,
	"todo.reminders": false,
};

/** A conversation long enough to compact, committed in `off` so its own writes claim nothing. */
async function compactableConversation(cwd: string, destination: SessionDestination) {
	SessionOwnershipTestHooks.mode = "off";
	const seed = SessionManager.create(cwd, destination);
	for (let turn = 0; turn < 4; turn++) {
		seed.appendMessage(user(`question ${turn}`));
		seed.appendMessage({ ...createAssistantMessage(`answer ${turn}`), timestamp: Date.now() });
	}
	await seed.ensureOnDisk();
	await seed.flush();
	const file = seed.getSessionFile()!;
	const id = seed.getSessionId();
	await seed.close();
	return { file, id };
}

/**
 * Process A's session after a turn-start re-attempt found process B holding it: A's recorded
 * outcome is `held`. `kind` picks gjc's managed store or a `--session-dir` transcript, which has no
 * identity fence underneath, so only the claim keeps A from appending beside B.
 */
async function heldAfterRefusedTurn(
	kind: "managed" | "explicit",
	config: Partial<AgentSessionConfig> = {},
	beforeHolder?: (session: AgentSession) => Promise<void>,
) {
	const place = await workspace();
	const destination =
		kind === "managed" ? place.destination : SessionManager.explicitDestination(path.join(place.root, "explicit"));
	const { file, id } = await compactableConversation(place.cwd, destination);
	SessionOwnershipTestHooks.mode = "enforce";
	const stall = { on: true };
	SessionOwnershipTestHooks.lockBackend = stallingLocks(stall);
	const manager = keep(await SessionManager.open(file, destination));
	const turn = await turnSession(manager, compactable, config);
	// The conversation in memory too, as a resumed session has it, so a clear has history to drop.
	turn.session.agent.replaceMessages(manager.buildSessionContext().messages);
	stall.on = false;
	await beforeHolder?.(turn.session);
	const pid = await holdInAnotherProcess(id);
	setSystemTime(Date.now() + RECLAIM_BACKOFF_BASE_MS + 1);
	await expect(turn.session.prompt("refused")).rejects.toMatchObject({ code: "session_held", holder: { pid } });
	expect(await sessionClaimSetOf(manager).settled()).toBe("held");
	return { ...turn, place, destination, manager, file, id, pid, before: await fs.readFile(file) };
}

/** The summarization model, answering without a provider call. */
function stubSummarizer() {
	return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "summary of the earlier turns",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
	}));
}

// A history transition writes to the session it runs in: under enforce one that another process now
// holds is refused before the summarizer and before any reset, exactly as a turn is.
describe.if(supported)("history transitions on a session another process now holds", () => {
	for (const kind of ["managed", "explicit"] as const) {
		it(`${kind}: /compact and /clear are refused with the holder, and the transcript is unchanged`, async () => {
			const { session, manager, file, id, pid, before } = await heldAfterRefusedTurn(kind);
			const summarize = stubSummarizer();
			const messages = session.messages.length;
			expect(messages).toBeGreaterThan(0);

			// A write the transition makes to the session it began in reaches the claim set's own
			// gate, even with the early checks below out of the way.
			{
				using _transition = sessionClaimSetOf(manager).transition();
				expect(() => manager.appendCustomEntry("inside-transition", { note: "over the holder" })).toThrow(
					SessionHeldError,
				);
			}
			await expect(session.compact()).rejects.toMatchObject({
				code: "session_held",
				holder: { surface: "terminal", pid },
			});
			await expect(session.clearContext()).rejects.toMatchObject({ code: "session_held", holder: { pid } });
			expect([summarize.mock.calls.length, session.messages.length, manager.getSessionId()]).toEqual([
				0,
				messages,
				id,
			]);
			await manager.flush();
			expect(await fs.readFile(file)).toEqual(before);

			// Once the holder exits, the next turn claims the session and compaction writes again.
			await stopHolder();
			await session.prompt("after the holder exited");
			await session.compact();
			await manager.flush();
			expect([summarize.mock.calls.length, await ownedHere(id)]).toEqual([1, true]);
			expect(await fs.readFile(file, "utf8")).toContain("summary of the earlier turns");
		});
	}

	it("auto-compaction does not run: a session-ownership notice, no summarizer call, transcript unchanged", async () => {
		const { session, manager, file, notices, before } = await heldAfterRefusedTurn("explicit");
		const summarize = stubSummarizer();
		const started: string[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") started.push(event.reason);
		});

		await session.runIdleCompaction();
		expect([summarize.mock.calls.length, started]).toEqual([0, []]);
		expect(notices).toEqual([expect.stringContaining("Auto-compaction did not run")]);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("a tree move with a branch summary is refused before the summarizer, and the leaf stays", async () => {
		const { session, manager, file, pid, before } = await heldAfterRefusedTurn("explicit");
		const summarize = vi
			.spyOn(compactionModule, "generateBranchSummary")
			.mockResolvedValue({ summary: "summary of the abandoned branch" });
		const leaf = manager.getLeafId();
		const target = manager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user" && entry.parentId !== null);
		if (!target) throw new Error("expected a user entry to move to");

		await expect(session.navigateTree(target.id, { summarize: true })).rejects.toMatchObject({
			code: "session_held",
			holder: { pid },
		});
		expect([summarize.mock.calls.length, manager.getLeafId()]).toEqual([0, leaf]);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);
	});

	/** An MCP tool whose selection the session records. */
	const mcpTool = (tool: string) => ({
		name: `mcp__held_${tool}`,
		label: tool,
		description: "An MCP tool whose selection the session records",
		parameters: z.object({}),
		mcpServerName: "held",
		mcpToolName: tool,
		async execute(): Promise<never> {
			throw new Error("not called");
		},
	});

	it("a selection change that only reorders the MCP tools is refused before it applies", async () => {
		const [first, second] = [mcpTool("first"), mcpTool("second")];
		const { session, manager, file, pid, before } = await heldAfterRefusedTurn(
			"explicit",
			{
				mcpDiscoveryEnabled: true,
				toolRegistry: new Map([
					[first.name, first],
					[second.name, second],
				]),
				rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
			},
			// Recorded while the claim is unknown (the open timed out), before the holder claims.
			async session => session.setActiveToolsByName([first.name, second.name]),
		);
		const tools = session.getActiveToolNames();
		expect(tools).toEqual([first.name, second.name]);
		// The save compares in order, so a reorder is a selection it records: refused before it applies.
		await expect(session.setActiveToolsByName([second.name, first.name])).rejects.toMatchObject({
			code: "session_held",
			holder: { pid },
		});
		expect([session.getActiveToolNames(), session.getSelectedMCPToolNames()]).toEqual([tools, tools]);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("an active-tool change that records an MCP selection, or an MCP server control, is refused before it applies", async () => {
		const lookup = mcpTool("lookup");
		const { session, manager, file, pid, before } = await heldAfterRefusedTurn("explicit", {
			mcpDiscoveryEnabled: true,
			toolRegistry: new Map([[lookup.name, lookup]]),
			rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
		});
		const tools = session.getActiveToolNames();
		await expect(session.setActiveToolsByName([lookup.name])).rejects.toMatchObject({
			code: "session_held",
			holder: { pid },
		});
		// Refused before the tool set changed: the session keeps the tools its transcript records.
		expect([session.getActiveToolNames(), session.getSelectedMCPToolNames()]).toEqual([tools, []]);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);

		// An MCP server control (suspend, resume, reconnect) is refused before it moves the server.
		const control = vi.fn(async () => "moved");
		await expect(session.withMcpControlAdmission(session.sessionLifecycle.generation, control)).rejects.toMatchObject(
			{ code: "session_held", holder: { pid } },
		);
		expect([control.mock.calls.length, session.sessionLifecycle.transitioning]).toEqual([0, false]);
	});

	it("/new, fork, branch and handoff still leave a held session for a writable successor; the original stays its holder's", async () => {
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue");
		const leave = {
			new: async (session: AgentSession) => expect(await session.newSession()).toBe(true),
			fork: async (session: AgentSession) => expect(await session.fork()).toBe(true),
			branch: async (session: AgentSession, manager: SessionManager) => {
				const entry = manager
					.getBranch()
					.find(item => item.type === "message" && item.message.role === "user" && item.parentId !== null);
				if (!entry) throw new Error("expected a user entry to branch from");
				expect((await session.branch(entry.id)).cancelled).toBe(false);
			},
			handoff: async (session: AgentSession) => expect(await session.handoff()).toBeDefined(),
		};
		for (const [kind, way] of ["managed", "explicit"].flatMap(kind =>
			Object.keys(leave).map(way => [kind, way] as ["managed" | "explicit", keyof typeof leave]),
		)) {
			const { session, manager, file, id, turns, before } = await heldAfterRefusedTurn(kind);
			await leave[way](session, manager);
			const successor = manager.getSessionId();
			expect(successor).not.toBe(id);
			await session.prompt(`in the ${way} session (${kind})`);
			expect([turns(), await ownedHere(successor), await ownedHere(id)]).toEqual([1, true, false]);
			expect(await fs.readFile(file)).toEqual(before);
			await stopHolder();
		}
		// Eight held fixtures, each with its own holder process: past the default per-test budget.
	}, 60_000);

	it("/resume away from a held session opens the other one, claimed and writable", async () => {
		const { session, manager, place, destination, file, id, turns, before } = await heldAfterRefusedTurn("managed");
		// Another session here, written in `off`: a user turn only, so no model is restored on the switch.
		SessionOwnershipTestHooks.mode = "off";
		const seed = SessionManager.create(place.cwd, destination);
		seed.appendMessage(user("another question"));
		await seed.ensureOnDisk();
		await seed.flush();
		const other = { file: seed.getSessionFile()!, id: seed.getSessionId() };
		await seed.close();
		SessionOwnershipTestHooks.mode = "enforce";
		expect(await session.switchSession(other.file)).toBe(true);
		expect(manager.getSessionId()).toBe(other.id);
		await session.prompt("in the resumed session");
		expect([turns(), await ownedHere(other.id), await ownedHere(id)]).toEqual([1, true, false]);
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("a tree move without a summary writes nothing, so it is not refused", async () => {
		const { session, manager, file, before } = await heldAfterRefusedTurn("explicit");
		const target = manager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user" && entry.parentId !== null);
		if (!target) throw new Error("expected a user entry to move to");
		expect((await session.navigateTree(target.id)).cancelled).toBe(false);
		expect(manager.getLeafId()).toBe(target.parentId);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("/drop of a held session is refused before it switches; the holder keeps its transcript", async () => {
		const { session, manager, file, id, pid, before } = await heldAfterRefusedTurn("managed");
		await expect(session.newSession({ drop: true })).rejects.toMatchObject({ code: "session_held", holder: { pid } });
		expect(manager.getSessionId()).toBe(id);
		expect(await fs.readFile(file)).toEqual(before);
	});

	it("deferred command results for a held session are dropped with a notice when /new leaves it", async () => {
		const { session, manager, file, before } = await heldAfterRefusedTurn("explicit");
		const unsaved: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "session-publication") unsaved.push(event.message);
		});
		const output = "queued deferred output";
		// Recorded while a turn streams, so it waits for the transition's settle to save it.
		Object.defineProperty(session, "isStreaming", { configurable: true, value: true });
		session.recordBashResult("queued", {
			output,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: output.length,
			outputLines: 1,
			outputBytes: output.length,
		});
		Reflect.deleteProperty(session, "isStreaming");
		expect(session.hasPendingBashMessages).toBe(true);

		expect(await session.newSession()).toBe(true);
		expect(session.hasPendingBashMessages).toBe(false);
		expect(unsaved).toEqual([expect.stringContaining("deferred command result")]);
		await manager.flush();
		expect(await fs.readFile(file)).toEqual(before);
		expect(JSON.stringify(session.messages)).not.toContain(output);
	});

	it("observe counts a compaction and a clear of a session held elsewhere, and refuses neither", async () => {
		const place = await workspace();
		const { file, id } = await compactableConversation(place.cwd, place.destination);
		SessionOwnershipTestHooks.mode = "observe";
		await holdInAnotherProcess(id);
		const manager = keep(await SessionManager.open(file, place.destination));
		expect(await sessionClaimSetOf(manager).settled()).toBe("held");
		const { session } = await turnSession(manager, compactable);
		const summarize = stubSummarizer();
		// A held outcome counts its writes as write_while_held.
		const whileHeld = sessionOwnershipCounters().write_while_held;

		await session.compact();
		expect(await session.clearContext()).toBe(true);
		await manager.flush();
		expect(summarize).toHaveBeenCalledTimes(1);
		expect(await fs.readFile(file, "utf8")).toContain("summary of the earlier turns");
		expect(sessionOwnershipCounters().write_while_held).toBeGreaterThan(whileHeld);
	});
});

/** The header as a transcript records it: the header line with its header patches applied. */
async function transcriptHeader(file: string) {
	const records = (await fs.readFile(file, "utf8"))
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Record<string, unknown>);
	const header = { ...records[0] } as { title?: string; titleSource?: string; starred?: boolean };
	for (const record of records) if (record.type === "header_patch") Object.assign(header, record.patch as object);
	return { title: header.title, titleSource: header.titleSource, starred: header.starred === true };
}

/** `/resume`'s flow for the session's own file, choosing Fork or Cancel on the held-session warning. */
async function resumeOwnFile(session: AgentSession, manager: SessionManager, file: string, choice: "fork" | "cancel") {
	let offered = 0;
	let status: string | undefined;
	const ui = new TUI(new VirtualTerminal(80, 12));
	try {
		const controller = new SelectorController({
			ui,
			statusContainer: new Container(),
			pendingMessagesContainer: new Container(),
			compactionQueuedMessages: [],
			pendingTools: new Map(),
			session,
			sessionManager: manager,
			settings: { get: () => undefined, getAgentDir },
			showHookSelector: async (_title: string, options: string[]) => {
				offered = options.length;
				return choice === "fork" ? options[0] : options.at(-1);
			},
			showStatus: (message: string) => {
				status = message;
			},
			resetIrcSession: () => {},
			resetAssistantTextPresentation: () => {},
			updateEditorBorderColor: () => {},
			rebuildInitialMessages: () => {},
			reloadTodos: async () => undefined,
		} as unknown as InteractiveModeContext);
		await controller.handleResumeSession(file, { cancelledStatus: "Not sent", continueHere: false });
	} finally {
		ui.stop();
	}
	return { offered, status };
}
