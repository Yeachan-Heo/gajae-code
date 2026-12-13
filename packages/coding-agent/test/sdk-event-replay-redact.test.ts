import { describe, expect, test } from "bun:test";
import { lcg32 } from "../../utils/test/helpers/prng";
import {
	clearSessionOutboundRedact,
	SessionEventStream,
	SessionSdkHost,
	setSessionOutboundRedact,
} from "../src/sdk/host";

const MARKER = "PLAINTEXT_REPLAY_MARKER";
const REDACTED_KINDS = [
	"turn_stream",
	"context_update",
	"image_attachment",
	"file_attachment",
	"reasoning_summary",
	"tool_activity",
] as const;

describe("session event replay redaction", () => {
	test("property: session id capture, seed 516, 64 inputs", () => {
		const next = lcg32(516);
		const alphabet = "abcdefghijklmnopqrstuvwxyz";
		const genId = (): string => {
			let id = "s";
			const length = 1 + (next() % 8);
			for (let n = 0; n < length; n++) id += alphabet[next() % alphabet.length]!;
			return id;
		};
		const reference = (frame: Record<string, unknown>): string | undefined => {
			if (typeof frame.sessionId === "string") return frame.sessionId;
			const payload = frame.payload;
			if (!payload || typeof payload !== "object") return undefined;
			const sessionId = (payload as { sessionId?: unknown }).sessionId;
			return typeof sessionId === "string" ? sessionId : undefined;
		};
		const withheld = (stream: SessionEventStream): boolean =>
			!stream.replay(0).events.some(event => event.kind === "turn_stream");
		for (let i = 0; i < 64; i++) {
			const mode = next() % 7;
			const top = genId();
			const nested = genId();
			const frame: Record<string, unknown> = { kind: "activity", payload: { state: "idle" } };
			if (mode === 0) frame.sessionId = top;
			else if (mode === 1) frame.payload = { state: "idle", sessionId: nested };
			else if (mode === 2) {
				frame.sessionId = top;
				frame.payload = { state: "idle", sessionId: nested };
			} else if (mode === 3) frame.sessionId = null;
			else if (mode === 4) frame.sessionId = next() % 1000;
			else if (mode === 5) frame.payload = { state: "idle", sessionId: null };
			else frame.payload = null;
			const expected = reference(frame);
			const stream = new SessionEventStream();
			stream.emit(frame);
			stream.emit({ kind: "turn_stream", payload: { text: MARKER } });
			const other = `${expected ?? "none"}-other-${i}`;
			setSessionOutboundRedact(other, true);
			expect(withheld(stream)).toBe(false);
			if (expected !== undefined) {
				setSessionOutboundRedact(expected, true);
				expect(withheld(stream)).toBe(true);
				const once = stream.replay(0).events.map(event => String(event.kind));
				expect(stream.replay(0).events.map(event => String(event.kind))).toEqual(once);
				setSessionOutboundRedact(expected, false);
				expect(withheld(stream)).toBe(false);
			}
			setSessionOutboundRedact(other, false);
			if (expected !== undefined) setSessionOutboundRedact(expected, false);
		}
	});

	test("property: replay kind filter, seed 516, 64 inputs", () => {
		const next = lcg32(516);
		const alphabet = "abcdefghijklmnopqrstuvwxyz_";
		const kinds: string[] = [];
		for (let i = 0; i < 64; i++) {
			const length = 1 + (next() % 16);
			let kind = "";
			for (let n = 0; n < length; n++) kind += alphabet[next() % alphabet.length]!;
			kinds.push(kind);
		}
		for (const kind of REDACTED_KINDS) kinds.push(kind);
		const stream = new SessionEventStream({ ringSize: 256 });
		for (const kind of kinds) stream.emit({ kind, payload: { text: MARKER } });
		expect(stream.replay(0).events.map(event => String(event.kind))).toEqual(kinds);
		stream.setOutboundRedact(true);
		const hidden = new Set<string>(REDACTED_KINDS);
		const kept = kinds.filter(kind => !hidden.has(kind));
		expect(stream.replay(0).events.map(event => String(event.kind))).toEqual(kept);
		expect(stream.replay(0).events.map(event => String(event.kind))).toEqual(kept);
		stream.setOutboundRedact(false);
		expect(stream.replay(0).events.map(event => String(event.kind))).toEqual(kinds);
	});

	test("config_update and session policy both withhold stored plaintext", () => {
		const stream = new SessionEventStream();
		stream.emit({ name: "session_ready", sessionId: "policy-session" });
		stream.emit({ kind: "turn_stream", payload: { text: MARKER } });
		stream.emit({ kind: "activity", payload: { state: "idle" } });
		setSessionOutboundRedact("policy-session", true);
		expect(stream.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		expect(stream.replay(0).events.map(event => event.kind)).toContain("activity");
		setSessionOutboundRedact("policy-session", false);
		expect(stream.replay(0).events.map(event => event.kind)).toContain("turn_stream");
		stream.emit({ kind: "config_update", payload: { type: "config_update", redact: true } });
		expect(stream.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		expect(JSON.stringify(stream.replay(0).events)).not.toContain(MARKER);
		setSessionOutboundRedact("policy-session", false);
	});

	test("a generation reset replay withholds the same redacted kinds", () => {
		const stream = new SessionEventStream();
		stream.emit({ kind: "turn_stream", payload: { text: MARKER } });
		stream.emit({ kind: "activity", payload: { state: "idle" } });
		stream.setOutboundRedact(true);
		const replay = stream.replay(0, stream.generation + 1);
		expect(replay.gap?.kind).toBe("generation_reset");
		expect(replay.events.map(event => event.kind)).toEqual(["activity"]);
		expect(JSON.stringify(replay.events)).not.toContain(MARKER);
	});

	test("event_replay withholds stored plaintext after redaction and keeps activity", async () => {
		let receive!: (connectionId: string, frame: Record<string, unknown>) => void;
		const sent: Array<Record<string, unknown>> = [];
		const host = new SessionSdkHost({
			sessionId: "replay-redact",
			stateRoot: "/tmp/replay-redact",
			token: "token",
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
				return "written";
			},
			onFrame: handler => {
				receive = handler;
				return () => {};
			},
		});
		await host.start();
		try {
			host.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			host.emitEvent({
				kind: "context_update",
				payload: { type: "context_update", cwd: "secret-dir", diff: "secret.diff" },
			});
			host.emitEvent({ kind: "activity", payload: { type: "activity", state: "idle" } });
			const kindsOf = async (id: string): Promise<string[]> => {
				receive("client", { type: "event_replay", id, sinceSeq: 0 });
				await Bun.sleep(0);
				const frame = sent.at(-1)!;
				expect(frame.type).toBe("event_replay_result");
				expect(frame.ok).toBe(true);
				return (frame.events as Array<{ kind: string }>).map(event => event.kind);
			};
			const open = await kindsOf("open");
			expect(open).toContain("turn_stream");
			expect(open).toContain("context_update");
			expect(open).toContain("activity");
			host.events.setOutboundRedact(true);
			const closed = await kindsOf("closed");
			expect(closed).not.toContain("turn_stream");
			expect(closed).not.toContain("context_update");
			expect(closed).toContain("activity");
			const body = JSON.stringify(sent.at(-1));
			expect(body).not.toContain(MARKER);
			expect(body).not.toContain("secret.diff");
		} finally {
			host.events.setOutboundRedact(false);
			await host.stop();
		}
	});

	test("stopping a host clears session outbound redaction so a later host does not inherit stale state", async () => {
		const sessionId = "rehosted-clear-redact";
		const makeHost = () =>
			new SessionSdkHost({
				sessionId,
				stateRoot: `/tmp/${sessionId}`,
				token: "token",
				sendFrame: () => "written",
				onFrame: () => () => {},
			});
		const first = makeHost();
		await first.start();
		first.events.setOutboundRedact(true);
		first.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
		expect(first.events.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		await first.stop();

		const second = makeHost();
		await second.start();
		try {
			second.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			expect(second.events.replay(0).events.map(event => event.kind)).toContain("turn_stream");
		} finally {
			await second.stop();
		}
	});

	test("stopping one overlapping host preserves active redaction for its peer until the last host stops", async () => {
		const sessionId = "overlapping-redact-hosts";
		const makeHost = () =>
			new SessionSdkHost({
				sessionId,
				stateRoot: `/tmp/${sessionId}`,
				token: "token",
				sendFrame: () => "written",
				onFrame: () => () => {},
			});
		const first = makeHost();
		const second = makeHost();
		await first.start();
		await second.start();
		try {
			setSessionOutboundRedact(sessionId, true);
			second.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			expect(second.events.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");

			// Stopping the older host must not drop redaction while the surviving host is still active.
			await first.stop();
			expect(second.events.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		} finally {
			await second.stop();
		}

		// Once the last active host stops, a subsequent host starts unredacted.
		const third = makeHost();
		await third.start();
		try {
			third.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			expect(third.events.replay(0).events.map(event => event.kind)).toContain("turn_stream");
		} finally {
			await third.stop();
		}
	});

	test("slow broker unregister during stop does not clobber a replacement host's redaction", async () => {
		const sessionId = "slow-unregister-redact";
		const unregisterStarted = Promise.withResolvers<void>();
		const releaseUnregister = Promise.withResolvers<void>();
		const makeHost = () =>
			new SessionSdkHost({
				sessionId,
				stateRoot: `/tmp/${sessionId}`,
				token: "token",
				sendFrame: () => "written",
				onFrame: () => () => {},
			});
		const first = makeHost();
		await first.start();
		await first.registerWithBroker({
			register: async () => {},
			unregister: async () => {
				unregisterStarted.resolve();
				await releaseUnregister.promise;
			},
		});
		first.events.setOutboundRedact(true);

		const stoppingFirst = first.stop();
		await unregisterStarted.promise;

		const replacement = makeHost();
		await replacement.start();
		try {
			setSessionOutboundRedact(sessionId, true);
			replacement.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			releaseUnregister.resolve();
			await stoppingFirst;
			expect(replacement.events.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		} finally {
			releaseUnregister.resolve();
			await stoppingFirst;
			await replacement.stop();
		}
	});

	test("clearSessionOutboundRedact removes the session override while latching active redaction onto live streams", () => {
		const sessionId = "direct-clear-redact";
		const stream = new SessionEventStream();
		stream.emit({ name: "session_ready", sessionId });
		stream.emit({ kind: "turn_stream", payload: { text: MARKER } });
		setSessionOutboundRedact(sessionId, true);
		expect(stream.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		clearSessionOutboundRedact(sessionId);
		// Previously bound streams stay fail-closed once redaction was active; a fresh stream starts unredacted.
		expect(stream.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		const fresh = new SessionEventStream();
		fresh.emit({ name: "session_ready", sessionId });
		fresh.emit({ kind: "turn_stream", payload: { text: MARKER } });
		expect(fresh.replay(0).events.map(event => event.kind)).toContain("turn_stream");
	});

	test("stopping an active host while a replacement awaits generation allocation preserves session redaction", async () => {
		const sessionId = "pending-alloc-replacement-redact";
		const allocStarted = Promise.withResolvers<void>();
		const releaseAlloc = Promise.withResolvers<void>();

		const first = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => () => {},
		});
		await first.start();
		setSessionOutboundRedact(sessionId, true);

		const second = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => () => {},
			allocateEventGeneration: async (_sid, floor) => {
				allocStarted.resolve();
				await releaseAlloc.promise;
				return floor;
			},
		});

		const startingSecond = second.start();
		await allocStarted.promise;

		// Stopping `first` while `second` is still awaiting allocation must not clear redaction.
		await first.stop();

		releaseAlloc.resolve();
		await startingSecond;
		try {
			second.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			const kinds = second.events.replay(0).events.map(event => event.kind);
			expect(kinds).not.toContain("turn_stream");
			expect(JSON.stringify(second.events.replay(0).events)).not.toContain(MARKER);
		} finally {
			await second.stop();
		}
	});

	test("failed replacement start after last active host stops releases ownership and clears session redaction", async () => {
		const sessionId = "failed-replacement-start-redact";
		const allocStarted = Promise.withResolvers<void>();
		const releaseAlloc = Promise.withResolvers<void>();

		const first = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => () => {},
		});
		await first.start();
		setSessionOutboundRedact(sessionId, true);

		const failingSecond = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => {
				throw new Error("adapter subscribe failed");
			},
			allocateEventGeneration: async (_sid, floor) => {
				allocStarted.resolve();
				await releaseAlloc.promise;
				return floor;
			},
		});

		const startingSecond = failingSecond.start();
		await allocStarted.promise;
		await first.stop();
		releaseAlloc.resolve();
		await expect(startingSecond).rejects.toThrow("adapter subscribe failed");
		// Stopping the failed host must be a no-op and never double-release.
		expect(await failingSecond.stop()).toBe("already");

		// Because no started or starting host remains, a subsequent host starts cleanly unredacted.
		const third = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => () => {},
		});
		await third.start();
		try {
			third.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			expect(third.events.replay(0).events.map(event => event.kind)).toContain("turn_stream");
		} finally {
			await third.stop();
		}
	});

	test("stopped host fences retained adapter callbacks without disposer and keeps stream replay redacted", async () => {
		const sessionId = "retained-consumer-after-stop-redact";
		let retainedOnFrame: ((connectionId: string, frame: Record<string, unknown>) => void) | undefined;
		const sent: Array<Record<string, unknown>> = [];
		let admittedAfterStop = 0;
		let stopped = false;

		const host = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
				return "written";
			},
			onFrame: handler => {
				retainedOnFrame = handler;
				// Intentionally return undefined (no disposer), permitted by the public adapter contract.
			},
			onFrameAdmitted: () => {
				if (stopped) admittedAfterStop += 1;
			},
		});
		await host.start();

		// Also attach a standalone SessionEventStream observing the same session policy.
		const standalone = new SessionEventStream();
		standalone.emit({ name: "session_ready", sessionId });
		standalone.emit({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });

		host.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
		host.emitEvent({ kind: "activity", payload: { type: "activity", state: "idle" } });
		// Enable only via the session-wide policy (stream-local #outboundRedact starts false).
		setSessionOutboundRedact(sessionId, true);

		stopped = true;
		await host.stop();

		// 1. Invoking the retained callback after stop must be fenced (no replay response, no admission).
		retainedOnFrame!("stale-client", { type: "event_replay", id: "after-stop", sinceSeq: 0 });
		await Bun.sleep(0);
		expect(sent).toEqual([]);
		expect(admittedAfterStop).toBe(0);

		// 2. Direct replay on the stopped host's stream and on the standalone stream must stay redacted.
		expect(host.events.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		expect(JSON.stringify(host.events.replay(0).events)).not.toContain(MARKER);
		expect(standalone.replay(0).events.map(event => event.kind)).not.toContain("turn_stream");
		expect(JSON.stringify(standalone.replay(0).events)).not.toContain(MARKER);

		// 3. A brand-new host created after stop still starts cleanly unredacted.
		const fresh = new SessionSdkHost({
			sessionId,
			stateRoot: `/tmp/${sessionId}`,
			token: "token",
			sendFrame: () => "written",
			onFrame: () => () => {},
		});
		await fresh.start();
		try {
			fresh.emitEvent({ kind: "turn_stream", payload: { type: "turn_stream", text: MARKER } });
			expect(fresh.events.replay(0).events.map(event => event.kind)).toContain("turn_stream");
		} finally {
			await fresh.stop();
		}
	});
});
