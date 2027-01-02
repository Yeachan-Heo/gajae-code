import { expect, test } from "bun:test";
import { SdkClientError } from "../src/sdk/client/client";
import { RouterSubsessionParentAuthority } from "../src/sdk/router/subsession-child";

const pin = {
	sessionId: "child",
	endpointGeneration: 1,
	pid: 123,
	processIncarnation: "incarnation",
	cwd: "/repo",
	stateRoot: "/state",
};
const seedTurn = { clientRef: "seed", commandId: "seed-command", turnId: "seed-turn" };

function fixture(handler: (frame: Record<string, unknown>) => Record<string, unknown>) {
	const attachment = { generation: 1, connectionId: "connection", isCurrent: () => true };
	const frames: Record<string, unknown>[] = [];
	let prepares = 0;
	const parent = {
		assertCurrent() {},
		async spawn() {
			return { ok: true, result: { sessionId: pin.sessionId, seed: seedTurn } };
		},
		async childAuthority() {
			return { ok: true, result: { pin } };
		},
		async prepareTurn() {
			prepares++;
			return { ok: true, result: { pin, clientRef: "wire-ref" } };
		},
	};
	const router = {
		async reconcile() {},
		pinnedAttachment(value: { sessionId?: string }) {
			return value.sessionId === pin.sessionId ? attachment : null;
		},
		async request(
			_sessionId: string,
			frame: Record<string, unknown>,
			_generation?: number,
			_attachment?: unknown,
			options?: { onDispatch?: (context: Record<string, unknown>) => void },
		) {
			frames.push(frame);
			options?.onDispatch?.({ frame, connectionId: "connection", generation: 1 });
			return handler(frame);
		},
	};
	const authority = new RouterSubsessionParentAuthority(parent as never, router as never, "/repo");
	return {
		authority,
		frames,
		get prepares() {
			return prepares;
		},
	};
}

test("an uncertain prompt reconciles the reserved turn without resending", async () => {
	let prompts = 0;
	let queries = 0;
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			throw new SdkClientError("uncertain_after_send", "delivery uncertain");
		}
		if (frame.query === "turn.result") {
			queries++;
			return {
				ok: true,
				result: {
					status: "accepted",
					clientRef: "wire-ref",
					commandId: "command",
					turnId: "turn",
					receiptState: "absent",
				},
			};
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	const turn = await child.prompt("continue", "request-key");
	expect(turn).toEqual({ clientRef: "request-key", commandId: "command", turnId: "turn" });
	expect(await child.prompt("continue", "request-key")).toEqual(turn);
	expect(prompts).toBe(1);
	expect(queries).toBe(1);
	expect(f.prepares).toBe(1);
});

test("reconciliation resolves a failed turn with a missing receipt instead of resending", async () => {
	let prompts = 0;
	let queries = 0;
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			throw new SdkClientError("uncertain_after_send", "delivery uncertain");
		}
		if (frame.query === "turn.result") {
			queries++;
			return {
				ok: true,
				result: {
					status: "failed",
					clientRef: "wire-ref",
					commandId: "command",
					turnId: "turn",
					acceptedAt: 1,
					receiptState: "missing",
					terminalAt: Date.now(),
					error: { code: "prompt_failed", message: "failed" },
				},
			};
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	const turn = await child.prompt("continue", "request-key");
	expect(turn).toEqual({ clientRef: "request-key", commandId: "command", turnId: "turn" });
	expect(prompts).toBe(1);
	expect(queries).toBe(1);
});

test("a retained preflight rejection surfaces definitively and permits a fresh attempt", async () => {
	let prompts = 0;
	let queries = 0;
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			if (prompts === 1) throw new SdkClientError("uncertain_after_send", "delivery uncertain");
			return { ok: true, result: { commandId: "retry-command", turnId: "retry-turn", accepted: true } };
		}
		if (frame.query === "turn.result") {
			queries++;
			return {
				ok: true,
				result: {
					status: "failed",
					clientRef: "wire-ref",
					commandId: "command",
					turnId: "turn",
					receiptState: "missing",
					terminalAt: 1,
					error: {
						code: "cancelled",
						message:
							"The submission was rejected before it was accepted. It never ran and was not recorded in the transcript; submit it again.",
					},
				},
			};
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({
		code: "prompt_rejected",
		message: expect.stringContaining("rejected before it was accepted"),
	});
	expect(prompts).toBe(1);
	expect(queries).toBe(1);
	const turn = await child.prompt("continue", "request-key");
	expect(turn).toEqual({ clientRef: "request-key", commandId: "retry-command", turnId: "retry-turn" });
	expect(prompts).toBe(2);
	expect(queries).toBe(1);
	expect(f.prepares).toBe(2);
});

test("a proven rejected steer replay surfaces definitively", async () => {
	const f = fixture(frame => {
		if (frame.operation === "turn.steer")
			return {
				ok: true,
				result: {
					accepted: false,
					status: "rejected",
					commandId: "command",
					turnId: "turn",
					clientRef: "wire-ref",
					acceptedAt: 1,
					terminalAt: 2,
					error: { code: "turn_not_active", message: "The expected run is not active." },
				},
			};
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await expect(child.steer("revise", "steer-key", seedTurn)).rejects.toMatchObject({
		code: "prompt_rejected",
		message: "The expected run is not active.",
	});
});

test("steer preserves an authoritative turn_not_active rejection", async () => {
	const f = fixture(frame => {
		if (frame.operation === "turn.steer")
			throw new SdkClientError("turn_not_active", "The expected run is not active.");
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await expect(child.steer("revise", "steer-key", seedTurn)).rejects.toMatchObject({
		code: "turn_not_active",
		message: "The expected run is not active.",
	});
});

test("prompt sends the idle or expected-turn fence to the child control surface", async () => {
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt")
			return { ok: true, result: { commandId: "command", turnId: "turn", accepted: true } };
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await child.prompt("idle", "idle-ref", null);
	await child.prompt("expected", "expected-ref", seedTurn);
	const promptFrames = f.frames.filter(frame => frame.operation === "turn.prompt");
	expect(promptFrames.map(frame => (frame.input as { expectedSdkRunToken?: unknown }).expectedSdkRunToken)).toEqual([
		null,
		"seed-command:seed-turn",
	]);
	const forged = { ...seedTurn, commandId: "forged" };
	await expect(child.prompt("forged", "forged-ref", forged)).rejects.toMatchObject({ code: "not_owned" });
	expect(f.frames.filter(frame => frame.operation === "turn.prompt")).toHaveLength(2);
});

test("client_ref_conflict reconciles an accepted turn without a second dispatch", async () => {
	let prompts = 0;
	let queries = 0;
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			throw new SdkClientError("client_ref_conflict", "already retained");
		}
		if (frame.query === "turn.result") {
			queries++;
			return {
				ok: true,
				result: {
					status: "in_flight",
					clientRef: "wire-ref",
					commandId: "command",
					turnId: "turn",
					receiptState: "absent",
				},
			};
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	const turn = await child.prompt("continue", "request-key");
	expect(turn).toEqual({ clientRef: "request-key", commandId: "command", turnId: "turn" });
	expect(prompts).toBe(1);
	expect(queries).toBe(1);
});

test("reconciliation unknown after an attempted prompt never replays the reserved identity", async () => {
	let prompts = 0;
	let queries = 0;
	const promptRefs: string[] = [];
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			promptRefs.push((frame.input as { clientRef: string }).clientRef);
			throw new SdkClientError("uncertain_after_send", "delivery uncertain");
		}
		if (frame.query === "turn.result") {
			queries++;
			return { ok: true, result: { status: "unknown", receiptState: "unknown" } };
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({ code: "uncertain_after_send" });
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({
		code: "uncertain_after_send",
		message: expect.stringContaining("no longer retains"),
	});
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({ code: "uncertain_after_send" });
	expect(prompts).toBe(1);
	expect(queries).toBe(3);
	expect(promptRefs).toEqual(["wire-ref"]);
	expect(f.prepares).toBe(1);
});

test("reconciliation keeps an admitted preflight prompt pending instead of accepting it", async () => {
	let prompts = 0;
	let queries = 0;
	const f = fixture(frame => {
		if (frame.operation === "turn.prompt") {
			prompts++;
			throw new SdkClientError("uncertain_after_send", "delivery uncertain");
		}
		if (frame.query === "turn.result") {
			queries++;
			if (queries <= 2)
				return {
					ok: true,
					result: {
						status: "admitted",
						clientRef: "wire-ref",
						commandId: "command",
						turnId: "turn",
						receiptState: "absent",
					},
				};
			return {
				ok: true,
				result: {
					status: "accepted",
					clientRef: "wire-ref",
					commandId: "command",
					turnId: "turn",
					receiptState: "absent",
				},
			};
		}
		throw new Error("unexpected request");
	});
	const child = await f.authority.spawn({ requestKey: "seed-key", prompt: "seed" });
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({ code: "uncertain_after_send" });
	await expect(child.prompt("continue", "request-key")).rejects.toMatchObject({ code: "uncertain_after_send" });
	expect(prompts).toBe(1);
	expect(queries).toBe(2);
	const turn = await child.prompt("continue", "request-key");
	expect(turn).toEqual({ clientRef: "request-key", commandId: "command", turnId: "turn" });
	expect(prompts).toBe(1);
	expect(queries).toBe(3);
});
