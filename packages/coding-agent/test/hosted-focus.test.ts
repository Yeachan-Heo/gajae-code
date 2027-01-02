import { beforeAll, expect, spyOn, test } from "bun:test";
import type { AgentEvent } from "@gajae-code/agent-core";
import { Settings } from "../src/config/settings";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import { SdkClientError } from "../src/sdk/client/client";
import { SessionRouter } from "../src/sdk/router/session-router";
import { RouterSubsessionParentAuthority } from "../src/sdk/router/subsession-child";
import {
	type SubsessionChild,
	SubsessionError,
	SubsessionService,
	type SubsessionTranscriptPage,
	type SubsessionTurn,
} from "../src/sdk/subsession-service";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});
const flush = () => Bun.sleep(0);
async function fixture() {
	const listeners = new Map<string, (event?: AgentEvent) => void>();
	const sent: { id: string; text: string; turn: SubsessionTurn }[] = [];
	const children = new Map<string, SubsessionChild>();
	const service = new SubsessionService(
		{
			async spawn({ requestKey: id }) {
				const child: SubsessionChild = {
					sessionId: id,
					cwd: "/repo",
					transcriptRef: id,
					initialTurn: { clientRef: id, commandId: id, turnId: id },
					async read() {
						return {
							entries: Array.from({ length: 24 }, (_, i) => ({
								id: `${id}-${i}`,
								text: JSON.stringify({ role: "assistant", body: `${id} line ${i}` }),
							})),
							truncated: false,
							retentionGap: false,
						};
					},
					async result() {
						return { status: "in_flight" };
					},
					subscribe(listener) {
						listeners.set(id, listener);
						return () => {
							listeners.delete(id);
						};
					},
					async steer(text, _, turn) {
						sent.push({ id, text, turn });
						return "queued";
					},
					async prompt(_, clientRef) {
						return { clientRef, turnId: "next", commandId: "next" };
					},
					async close() {
						return "closed";
					},
					async cancelTurn() {
						return "cancelled";
					},
				};
				children.set(id, child);
				return child;
			},
		},
		{ async connect() {}, assertCurrent() {}, async close() {} },
		{ allowPersistedChildren: true },
	);
	const a = await service.spawn({ requestKey: "alpha", prompt: "seed", label: "검토" });
	await service.spawn({ requestKey: "beta", prompt: "seed", label: "Review" });
	let closed = false;
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	const overlay = new SessionObserverOverlayComponent(
		registry,
		() => {
			closed = true;
		},
		[],
		{ hosted: () => service.focusRoster(), service },
	);
	const keys = (...keys: string[]) => {
		for (const key of keys) overlay.handleInput(key);
	};
	const view = () => Bun.stripANSI(overlay.render(80).join("\n"));
	await flush();
	return { keys, view, listeners, children, sent, overlay, service, registry, a, closed: () => closed };
}
async function replacedTurnSteer(next: (call: number) => Promise<"queued" | "acknowledged">) {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	const refs: string[] = [];
	const turns: SubsessionTurn[] = [];
	child.steer = async (_text, ref, turn) => {
		refs.push(ref);
		turns.push(turn);
		if (refs.length === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return next(refs.length);
	};
	f.keys("i", "retain", "\r");
	await flush();
	const replacement = await f.service.prompt(f.a.handle, "next", "replacement");
	f.overlay.refreshFromRegistry();
	await flush();
	return { f, child, refs, turns, replacement };
}
test("hosted focus follows tools, restores manual anchors and isolates drafts", async () => {
	const f = await fixture();
	expect(f.view()).toContain("alpha line 23");
	f.keys("g");
	const start = f.overlay.selectedEntryId;
	f.listeners.get("alpha")?.({ type: "tool_execution_start", toolCallId: "call", toolName: "read", args: {} });
	expect(f.view()).toContain("New output");
	expect(f.overlay.selectedEntryId).toBe(start);
	f.keys("i", "draft", "\x1b", "]");
	await flush();
	f.keys("i");
	expect(f.view()).not.toContain("draft");
	f.keys("\x1b", "[");
	await flush();
	expect(f.overlay.selectedEntryId).toBe(start);
	f.keys("G", "i");
	expect(f.view()).toContain("draft");
	f.keys("\x1b", "\x1b");
	expect(f.view()).toContain("Sessions [2]");
	expect(f.closed()).toBe(false);
	f.keys("\x1b");
	expect(f.closed()).toBe(true);
});
test("accepted steer stays confirmed when a successor prompt advances the latest turn", async () => {
	const f = await fixture();
	const response = Promise.withResolvers<"queued">();
	f.children.get("alpha")!.steer = () => response.promise;
	f.keys("i", "retain", "\r");
	await flush();
	await f.service.prompt(f.a.handle, "next", "replacement");
	f.overlay.refreshFromRegistry();
	response.resolve("queued");
	await flush();
	await flush();
	const view = f.view();
	expect(view).toContain("Steer queued for alpha");
	expect(view).not.toContain("draft retained");
	expect(view).not.toContain("unavailable");
	f.keys("i");
	expect(f.view()).not.toContain("retain");
	f.overlay.dispose();
	await f.service.dispose();
});
test("production steer acceptance followed by a successor prompt stays confirmed", async () => {
	const f = await fixture();
	const alpha = f.children.get("alpha")!;
	const accept = alpha.steer.bind(alpha);
	alpha.steer = async (text, clientRef, turn) => {
		const status = await accept(text, clientRef, turn);
		await f.service.prompt(f.a.handle, "next", "replacement");
		return status;
	};
	f.keys("i", "retain", "\r");
	await flush();
	await flush();
	const view = f.view();
	expect(view).toContain("Steer queued for alpha");
	expect(view).not.toContain("draft retained");
	expect(view).not.toContain("unavailable");
	expect(f.sent).toEqual([{ id: "alpha", text: "retain", turn: alpha.initialTurn }]);
	f.keys("i");
	expect(f.view()).not.toContain("retain");
	f.overlay.dispose();
	await f.service.dispose();
});
test("ambiguous delivery retries with the same request identity", async () => {
	const f = await fixture();
	const refs: string[] = [];
	f.children.get("alpha")!.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return "acknowledged";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[0]).toBe(refs[1]);
	expect(f.view()).toContain("Steer acknowledged");
});
test("uncertain host steer outcome retains the retry identity", async () => {
	const f = await fixture();
	const refs: string[] = [];
	f.children.get("alpha")!.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1)
			throw new SubsessionError("uncertain", "Child steer delivery is uncertain; retry the same draft.");
		return "acknowledged";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[0]).toBe(refs[1]);
	expect(f.view()).toContain("Steer acknowledged");
});
test("uncertain_after_send retries with the same request identity", async () => {
	const f = await fixture();
	const refs: string[] = [];
	f.children.get("alpha")!.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1)
			throw new SdkClientError("uncertain_after_send", "SDK request outcome is uncertain after the frame was sent.");
		return "acknowledged";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[0]).toBe(refs[1]);
	expect(f.view()).toContain("Steer acknowledged");
});
test("uncertain Router steer response retains request identity across UI retry", async () => {
	const initialTurn = { clientRef: "seed", commandId: "seed-command", turnId: "seed-turn" };
	const pin = {
		sessionId: "alpha",
		endpointGeneration: 1,
		pid: 123,
		processIncarnation: "incarnation",
		cwd: "/repo",
		stateRoot: "/state",
	};
	const forbidden = async (): Promise<never> => {
		throw new Error("Unexpected transport operation");
	};
	const parent = {
		assertCurrent() {},
		async spawn() {
			return { ok: true, result: { sessionId: pin.sessionId, seed: initialTurn } };
		},
		reconcileSpawn: forbidden,
		async childAuthority() {
			return { ok: true, result: { pin } };
		},
		prepareTurn: forbidden,
		abortTurn: forbidden,
		abortSeed: forbidden,
		async closeChild() {
			return { ok: true, result: { status: "closed" } };
		},
	};
	const router = new SessionRouter({ agentDir: "/unused-offline" });
	const reconcile = spyOn(router, "reconcile").mockResolvedValue(undefined);
	const attachment = spyOn(router, "pinnedAttachment").mockReturnValue({
		sessionId: pin.sessionId,
		connectionId: "connection",
		generation: 1,
		isCurrent: () => true,
		send() {},
	});
	const wireRefs: string[] = [];
	const dispatched = new Set<string>();
	const request = spyOn(router, "request").mockImplementation(async (_sessionId, frame) => {
		if (frame.type === "control_request" && frame.operation === "turn.steer") {
			const input = frame.input as { clientRef: string };
			wireRefs.push(input.clientRef);
			dispatched.add(input.clientRef);
			return {
				ok: true,
				result: {
					accepted: false,
					status: "uncertain",
					commandId: initialTurn.commandId,
					turnId: initialTurn.turnId,
					clientRef: input.clientRef,
					acceptedAt: 1,
					error: { code: "delivery_uncertain", message: "Steer delivery is still dispatching or uncertain." },
				},
			};
		}
		if (frame.query === "turn.result") {
			return { ok: true, result: { status: "in_flight", ...initialTurn } };
		}
		return {
			ok: true,
			page: {
				items: [{ id: "seed-entry", text: JSON.stringify({ role: "assistant", body: "alpha line 0" }) }],
				complete: true,
			},
		};
	});
	const service = new SubsessionService(
		new RouterSubsessionParentAuthority(parent, router, pin.cwd),
		{ async connect() {}, assertCurrent() {}, async close() {} },
		{ allowPersistedChildren: true },
	);
	let overlay: SessionObserverOverlayComponent | undefined;
	try {
		await service.spawn({ requestKey: "alpha", prompt: "seed", label: "Alpha" });
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			hosted: () => service.focusRoster(),
			service,
		});
		const keys = (...values: string[]) => {
			for (const value of values) overlay!.handleInput(value);
		};
		const view = () => Bun.stripANSI(overlay!.render(80).join("\n"));
		await flush();
		keys("i", "retain", "\r");
		await flush();
		expect(view()).toContain("Delivery unconfirmed; retry the same draft.");
		keys("\r");
		await flush();
		expect(wireRefs).toHaveLength(2);
		expect(wireRefs[0]).toBe(wireRefs[1]);
		expect(dispatched.size).toBe(1);
		expect(view()).toContain("Delivery unconfirmed; retry the same draft.");
	} finally {
		overlay?.dispose();
		await service.dispose();
		request.mockRestore();
		attachment.mockRestore();
		reconcile.mockRestore();
	}
});
test("durably rejected Router steer replay releases the pending request identity", async () => {
	const initialTurn = { clientRef: "seed", commandId: "seed-command", turnId: "seed-turn" };
	const pin = {
		sessionId: "alpha",
		endpointGeneration: 1,
		pid: 123,
		processIncarnation: "incarnation",
		cwd: "/repo",
		stateRoot: "/state",
	};
	const forbidden = async (): Promise<never> => {
		throw new Error("Unexpected transport operation");
	};
	const parent = {
		assertCurrent() {},
		async spawn() {
			return { ok: true, result: { sessionId: pin.sessionId, seed: initialTurn } };
		},
		reconcileSpawn: forbidden,
		async childAuthority() {
			return { ok: true, result: { pin } };
		},
		prepareTurn: forbidden,
		abortTurn: forbidden,
		abortSeed: forbidden,
		async closeChild() {
			return { ok: true, result: { status: "closed" } };
		},
	};
	const router = new SessionRouter({ agentDir: "/unused-offline" });
	const reconcile = spyOn(router, "reconcile").mockResolvedValue(undefined);
	const attachment = spyOn(router, "pinnedAttachment").mockReturnValue({
		sessionId: pin.sessionId,
		connectionId: "connection",
		generation: 1,
		isCurrent: () => true,
		send() {},
	});
	const wireRefs: string[] = [];
	const request = spyOn(router, "request").mockImplementation(async (_sessionId, frame) => {
		if (frame.type === "control_request" && frame.operation === "turn.steer") {
			const input = frame.input as { clientRef: string };
			wireRefs.push(input.clientRef);
			if (wireRefs.length === 1) throw Object.assign(new Error("lost response"), { phase: "ambiguous" });
			if (wireRefs.length === 2)
				return {
					ok: true,
					result: {
						accepted: false,
						status: "rejected",
						commandId: initialTurn.commandId,
						turnId: initialTurn.turnId,
						clientRef: input.clientRef,
						acceptedAt: 1,
						terminalAt: 2,
						error: { code: "busy", message: "Run is busy", admitted: false },
					},
				};
			return {
				ok: true,
				result: {
					accepted: true,
					status: "queued",
					commandId: initialTurn.commandId,
					turnId: initialTurn.turnId,
					clientRef: input.clientRef,
					acceptedAt: 3,
				},
			};
		}
		if (frame.query === "turn.result") {
			return { ok: true, result: { status: "in_flight", ...initialTurn } };
		}
		return {
			ok: true,
			page: {
				items: [{ id: "seed-entry", text: JSON.stringify({ role: "assistant", body: "alpha line 0" }) }],
				complete: true,
			},
		};
	});
	const service = new SubsessionService(
		new RouterSubsessionParentAuthority(parent, router, pin.cwd),
		{ async connect() {}, assertCurrent() {}, async close() {} },
		{ allowPersistedChildren: true },
	);
	let overlay: SessionObserverOverlayComponent | undefined;
	try {
		await service.spawn({ requestKey: "alpha", prompt: "seed", label: "Alpha" });
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			hosted: () => service.focusRoster(),
			service,
		});
		const keys = (...values: string[]) => {
			for (const value of values) overlay!.handleInput(value);
		};
		const view = () => Bun.stripANSI(overlay!.render(80).join("\n"));
		await flush();
		keys("i", "retain", "\r");
		await flush();
		expect(view()).toContain("Delivery unconfirmed");
		keys("\r");
		await flush();
		expect(wireRefs).toHaveLength(2);
		expect(wireRefs[1]).toBe(wireRefs[0]);
		expect(view()).toContain("Run is busy");
		expect(view()).not.toContain("Delivery unconfirmed");
		keys("!", "\r");
		await flush();
		expect(wireRefs).toHaveLength(3);
		expect(wireRefs[2]).not.toBe(wireRefs[0]);
		expect(view()).toContain("Steer queued");
	} finally {
		overlay?.dispose();
		await service.dispose();
		request.mockRestore();
		attachment.mockRestore();
		reconcile.mockRestore();
	}
});
test("reopening hosted focus restores an unconfirmed steer draft", async () => {
	const f = await fixture();
	const refs: string[] = [];
	f.children.get("alpha")!.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return "acknowledged";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.overlay.dispose();
	const reopened = new SessionObserverOverlayComponent(f.registry, () => {}, [], {
		hosted: () => f.service.focusRoster(),
		service: f.service,
	});
	await flush();
	const reopenedView = () => Bun.stripANSI(reopened.render(80).join("\n"));
	reopened.handleInput("i");
	expect(reopenedView()).toContain("retain");
	reopened.handleInput("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(reopenedView()).toContain("Steer acknowledged");
	reopened.dispose();
	await f.service.dispose();
});
test("reopening hosted focus restores and marks an unconfirmed prompt draft", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const refs: string[] = [];
	child.prompt = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1) throw Object.assign(new Error("lost"), { code: "uncertain_after_send" });
		return { clientRef: ref, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed; retry the same draft.");
	expect(f.view()).toContain("retain");
	f.overlay.dispose();
	const reopened = new SessionObserverOverlayComponent(f.registry, () => {}, [], {
		hosted: () => f.service.focusRoster(),
		service: f.service,
	});
	await flush();
	const reopenedView = () => Bun.stripANSI(reopened.render(80).join("\n"));
	expect(reopenedView()).toContain("Delivery unconfirmed; retry the same draft.");
	reopened.handleInput("i");
	expect(reopenedView()).toContain("Delivery unconfirmed; retry the same draft.");
	expect(reopenedView()).toContain("retain");
	reopened.handleInput("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(reopenedView()).toContain("Prompt accepted");
	reopened.dispose();
	await f.service.dispose();
});
test("agent start refreshes accepted hosted turn status", async () => {
	const f = await fixture();
	f.overlay.dispose();
	let status: "accepted" | "in_flight" = "accepted";
	let reads = 0;
	f.children.get("alpha")!.result = async () => {
		reads++;
		return { status };
	};
	const overlay = new SessionObserverOverlayComponent(f.registry, () => {}, [], {
		hosted: () => f.service.focusRoster(),
		service: f.service,
	});
	await flush();
	const view = () => Bun.stripANSI(overlay.render(80).join("\n"));
	const before = reads;
	status = "in_flight";
	f.listeners.get("alpha")?.({ type: "agent_start" });
	await flush();
	expect(reads).toBeGreaterThan(before);
	expect(view()).toContain("Running");
	overlay.handleInput("i");
	expect(view()).toContain("Steer 검토");
	overlay.dispose();
	await f.service.dispose();
});
test("live tool is scoped to the attached child and retired on close", async () => {
	const f = await fixture();
	f.listeners.get("alpha")?.({
		type: "tool_execution_start",
		toolCallId: "x",
		toolName: "read",
		args: { path: "test.ts" },
	});
	f.listeners.get("alpha")?.({
		type: "tool_execution_update",
		toolCallId: "x",
		toolName: "read",
		args: { path: "test.ts" },
		partialResult: { content: [{ type: "text", text: "partial tool output" }] },
	});
	expect(f.view()).toContain("test.ts");
	f.keys("G");
	const range = f.view().match(/\[(\d+)-(\d+)\/(\d+)\]/);
	expect(Number(range?.[1])).toBeLessThan(Number(range?.[2]));
	expect(range?.[2]).toBe(range?.[3]);
	f.overlay.dispose();
	expect(f.listeners.size).toBe(0);
});
test("only selected run receives steer; pending locks navigation and queued clears draft", async () => {
	const f = await fixture();
	f.keys("]");
	await flush();
	f.keys("i", "check", "\r", "]", "\x1b", "\r");
	expect(f.view()).toContain("Sending");
	await flush();
	expect(f.sent).toEqual([{ id: "beta", text: "check", turn: f.children.get("beta")!.initialTurn }]);
	expect(f.view()).toContain("Steer queued for beta");
	f.keys("i");
	expect(f.view()).not.toContain("check");
});
test("rejected run retains draft and changed turn cannot receive it", async () => {
	const f = await fixture();
	f.children.get("alpha")!.steer = async () => {
		throw new Error("run ended");
	};
	f.keys("i", "keep", "\r");
	await flush();
	expect(f.view()).toContain("run ended");
	expect(f.view()).toContain("keep");
	await f.service.prompt(f.a.handle, "next", "key");
	f.keys("\r");
	await flush();
	expect(f.view()).toContain("unavailable");
	expect(f.sent).toEqual([]);
});
test("late snapshot and stale event cannot replace selected child", async () => {
	const f = await fixture();
	const delayed = Promise.withResolvers<SubsessionTranscriptPage>();
	f.children.get("beta")!.read = () => delayed.promise;
	f.keys("]");
	const stale = f.listeners.get("beta");
	f.keys("[");
	await flush();
	delayed.resolve({
		entries: [{ id: "late", text: JSON.stringify({ role: "assistant", body: "wrong child" }) }],
		retentionGap: false,
		truncated: false,
	});
	stale?.({ type: "tool_execution_start", toolName: "wrong tool", toolCallId: "late", args: {} });
	await flush();
	expect(f.view()).toContain("alpha line 23");
	expect(f.view()).not.toContain("wrong");
});

test("hosted focus continues beyond 32 pages and follows newly completed output", async () => {
	const f = await fixture();
	let pages = 41;
	const cursors: (string | undefined)[] = [];
	f.children.get("alpha")!.read = async ({ cursor }) => {
		cursors.push(cursor);
		const index = cursor === undefined ? 0 : Number(cursor);
		return {
			entries: [{ id: `page-${index}`, text: JSON.stringify({ role: "assistant", body: `tail page ${index}` }) }],
			...(index + 1 < pages ? { cursor: String(index + 1) } : {}),
			truncated: index + 1 < pages,
			retentionGap: false,
		};
	};
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("tail page 40");
	expect(cursors).toEqual(Array.from({ length: 41 }, (_, i) => (i === 0 ? undefined : String(i))));
	pages = 42;
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	f.keys("G");
	expect(f.view()).toContain("tail page 41");
	expect(f.view()).not.toContain("partial transcript");
	expect(f.listeners.has("alpha")).toBe(true);
	f.overlay.dispose();
	await f.service.dispose();
});

test("hosted focus restores a saved selection beyond the first 32-page batch", async () => {
	const f = await fixture();
	f.children.get("alpha")!.read = async ({ cursor }) => {
		const index = cursor === undefined ? 0 : Number(cursor);
		return {
			entries: [{ id: `page-${index}`, text: JSON.stringify({ role: "assistant", body: `tail page ${index}` }) }],
			...(index + 1 < 41 ? { cursor: String(index + 1) } : {}),
			truncated: index + 1 < 41,
			retentionGap: false,
		};
	};
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	const saved = f.overlay.selectedEntryId;
	expect(saved).toBeDefined();
	f.keys("]");
	await flush();
	f.keys("[");
	await flush();
	expect(f.overlay.selectedEntryId).toBe(saved);
	f.overlay.dispose();
	await f.service.dispose();
});

test("bounded transcript previews remain readable without losing the subscription", async () => {
	const f = await fixture();
	f.children.get("alpha")!.read = async () => ({
		entries: [
			{ id: "preview", text: JSON.stringify({ role: "assistant", body: "Readable preview", preview: true }) },
		],
		truncated: true,
		retentionGap: false,
	});
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Readable preview");
	expect(f.view()).toContain("partial transcript");
	expect(f.view()).not.toContain("attachment or run unavailable");
	expect(f.listeners.has("alpha")).toBe(true);
	f.overlay.dispose();
	await f.service.dispose();
});

test("turn_not_active steer rejection releases the retry identity and preserves the draft", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	const refs: string[] = [];
	child.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1)
			throw Object.assign(new Error("The expected run is not active."), { code: "turn_not_active" });
		return "queued";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("The expected run is not active.");
	expect(f.view()).toContain("retain");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("!", "\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[0]).not.toBe(refs[1]);
	expect(f.view()).toContain("Steer queued");
});

test("idle prompt carries its idle fence across an uncertain retry", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: Array<{ text: string; ref: string; expectedTurn: SubsessionTurn | null | undefined }> = [];
	child.prompt = async (text, clientRef, expectedTurn) => {
		calls.push({ text, ref: clientRef, expectedTurn });
		if (calls.length === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(calls).toHaveLength(2);
	expect(calls[0]!.ref).toBe(calls[1]!.ref);
	expect(calls.map(call => call.expectedTurn)).toEqual([null, null]);
	expect(f.view()).toContain("Prompt accepted");
	await f.service.dispose();
});

test("confirmed busy rejection releases prompt identity so an edited draft can be sent", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: Array<{ text: string; ref: string; expectedTurn: SubsessionTurn | null | undefined }> = [];
	child.prompt = async (text, clientRef, expectedTurn) => {
		calls.push({ text, ref: clientRef, expectedTurn });
		if (calls.length === 1) throw Object.assign(new Error("session is busy"), { code: "busy" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("session is busy");
	expect(f.view()).toContain("retain");
	f.keys("!", "\r");
	await flush();
	expect(calls.map(call => call.text)).toEqual(["retain", "retain!"]);
	expect(calls[0]!.ref).not.toBe(calls[1]!.ref);
	expect(calls.map(call => call.expectedTurn)).toEqual([null, null]);
	expect(f.view()).toContain("Prompt accepted");
});

test("model_not_selected rejection releases prompt identity so an edited draft can be sent", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: { text: string; ref: string }[] = [];
	child.prompt = async (text, clientRef) => {
		calls.push({ text, ref: clientRef });
		if (calls.length === 1) throw Object.assign(new Error("No model selected."), { code: "model_not_selected" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("No model selected.");
	expect(f.view()).toContain("retain");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("!", "\r");
	await flush();
	expect(calls.map(call => call.text)).toEqual(["retain", "retain!"]);
	expect(calls[0]!.ref).not.toBe(calls[1]!.ref);
	expect(f.view()).toContain("Prompt accepted");
});

test("late prompt acceptance after the local timeout reconciles the original prompt instead of steering", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const late = Promise.withResolvers<SubsessionTurn>();
	const promptRefs: string[] = [];
	let steerCalls = 0;
	child.prompt = (_, clientRef) => {
		promptRefs.push(clientRef);
		return late.promise;
	};
	child.steer = async () => {
		steerCalls += 1;
		return "queued";
	};
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) =>
		realSetTimeout(callback, delay === 10_000 ? 1 : delay, ...args)) as typeof setTimeout;
	try {
		f.keys("i", "retain", "\r");
		await Bun.sleep(10);
		await flush();
		expect(f.view()).toContain("Delivery unconfirmed");
		expect(f.view()).toContain("retain");
		expect(promptRefs).toHaveLength(1);
		child.result = async () => ({ status: "in_flight" });
		late.resolve({ clientRef: promptRefs[0]!, commandId: "late-command", turnId: "late-turn" });
		await flush();
		f.overlay.refreshFromRegistry();
		await flush();
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	expect(f.view()).toContain("Running");
	f.keys("i", "\r");
	await flush();
	expect(steerCalls).toBe(0);
	expect(promptRefs).toHaveLength(1);
	expect(f.view()).toContain("Prompt accepted");
	expect(f.view()).not.toContain("retain");
	await f.service.dispose();
});

test("rejected steer during turn replacement reconciles to the new turn and preserves the draft", async () => {
	const f = await fixture();
	const response = Promise.withResolvers<"queued">();
	let body = "old turn";
	f.children.get("alpha")!.read = async () => ({
		entries: [{ id: "stream", text: JSON.stringify({ role: "assistant", body }) }],
		truncated: false,
		retentionGap: false,
	});
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("old turn");
	f.children.get("alpha")!.steer = () => response.promise;
	f.keys("i", "retained", "\r");
	await flush();
	body = "new turn";
	await f.service.prompt(f.a.handle, "next", "replacement");
	f.overlay.refreshFromRegistry();
	f.listeners.get("alpha")?.({ type: "agent_start" });
	await flush();
	response.reject(Object.assign(new Error("The expected run is not active."), { code: "turn_not_active" }));
	await flush();
	await flush();
	expect(f.view()).toContain("new turn");
	expect(f.view()).not.toContain("old turn");
	expect(f.view()).toContain("The expected run is not active.");
	f.keys("i");
	expect(f.view()).toContain("retained");
	f.overlay.dispose();
	await f.service.dispose();
});

test("reselecting the selected hosted child reattaches a lost detail", async () => {
	const f = await fixture();
	let body = "old turn";
	f.children.get("alpha")!.read = async () => ({
		entries: [{ id: "stream", text: JSON.stringify({ role: "assistant", body }) }],
		truncated: false,
		retentionGap: false,
	});
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("old turn");
	body = "new turn";
	await f.service.prompt(f.a.handle, "next", "replacement");
	f.listeners.get("alpha")?.({ type: "agent_start" });
	await flush();
	expect(f.view()).toContain("Child attachment or run unavailable");
	expect(f.overlay.focusChild("alpha")).toBe(true);
	await flush();
	expect(f.view()).toContain("new turn");
	expect(f.view()).not.toContain("old turn");
	f.overlay.dispose();
	await f.service.dispose();
});

test("unconfirmed steer stays bound to its replaced turn and reconciles instead of resending on the successor", async () => {
	const { f, child, refs, turns, replacement } = await replacedTurnSteer(async () => "acknowledged");
	expect(f.view()).toContain("Delivery unconfirmed");
	expect(f.view()).toContain("Ctrl+X");
	f.keys("i");
	expect(f.view()).toContain("retain");
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(turns[1]).toEqual(child.initialTurn);
	expect(turns[1]).not.toEqual(replacement);
	expect(f.view()).toContain("Steer acknowledged for alpha.");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("i");
	expect(f.view()).not.toContain("retain");
	f.overlay.dispose();
	await f.service.dispose();
});

test("unconfirmed steer on a replaced turn reconciles to a confirmed rejection and unblocks the successor", async () => {
	const { f, child, refs, turns, replacement } = await replacedTurnSteer(async call => {
		if (call === 2) throw Object.assign(new Error("The expected run is not active."), { code: "turn_not_active" });
		return "queued";
	});
	f.keys("i");
	expect(f.view()).toContain("retain");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(turns[1]).toEqual(child.initialTurn);
	expect(f.view()).toContain("The expected run is not active.");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	expect(f.view()).toContain("retain");
	f.keys("!", "\r");
	await flush();
	expect(refs).toHaveLength(3);
	expect(refs[2]).not.toBe(refs[0]);
	expect(turns[2]).toEqual(replacement);
	expect(f.view()).toContain("Steer queued for alpha");
	f.overlay.dispose();
	await f.service.dispose();
});

test("explicit abandonment releases a replaced-turn steer for a new successor request", async () => {
	const { f, refs, turns, replacement } = await replacedTurnSteer(async () => "queued");
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("x");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	expect(f.view()).toContain("Unconfirmed steer abandoned");
	f.keys("i");
	expect(f.view()).toContain("retain");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).not.toBe(refs[0]);
	expect(turns[1]).toEqual(replacement);
	expect(f.view()).toContain("Steer queued for alpha");
	f.overlay.dispose();
	await f.service.dispose();
});

test("Ctrl+X abandons an unconfirmed replaced-turn steer from the composer", async () => {
	const { f, refs, turns, replacement } = await replacedTurnSteer(async () => "queued");
	f.keys("i");
	expect(f.view()).toContain("retain");
	f.keys("\x18");
	expect(f.view()).toContain("Unconfirmed steer abandoned");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).not.toBe(refs[0]);
	expect(turns[1]).toEqual(replacement);
	f.overlay.dispose();
	await f.service.dispose();
});

test("unconfirmed replaced-turn steer survives switching sessions and reconciling afterward", async () => {
	const { f, child, refs, turns } = await replacedTurnSteer(async () => "acknowledged");
	f.keys("]");
	await flush();
	expect(f.view()).toContain("beta line 23");
	f.keys("[");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("i");
	expect(f.view()).toContain("retain");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(turns[1]).toEqual(child.initialTurn);
	expect(f.view()).toContain("Steer acknowledged");
	f.overlay.dispose();
	await f.service.dispose();
});

test("closing and reopening the Hub restores an unresolved replaced-turn steer", async () => {
	const { f, child, refs, turns } = await replacedTurnSteer(async () => "acknowledged");
	f.overlay.dispose();
	const reopened = new SessionObserverOverlayComponent(f.registry, () => {}, [], {
		hosted: () => f.service.focusRoster(),
		service: f.service,
	});
	await flush();
	const reopenedView = () => Bun.stripANSI(reopened.render(80).join("\n"));
	expect(reopenedView()).toContain("Delivery unconfirmed");
	reopened.handleInput("i");
	expect(reopenedView()).toContain("retain");
	reopened.handleInput("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(turns[1]).toEqual(child.initialTurn);
	expect(reopenedView()).toContain("Steer acknowledged");
	reopened.dispose();
	await f.service.dispose();
});

test("unconfirmed replaced-turn steer survives a disposed child detail and reconciles after reattach", async () => {
	const { f, child, refs, turns } = await replacedTurnSteer(async () => "acknowledged");
	const read = child.read.bind(child);
	let fail = true;
	child.read = async input => {
		if (fail) {
			fail = false;
			throw new Error("disposed child detail");
		}
		return read(input);
	};
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	f.overlay.refreshFromRegistry();
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("i");
	expect(f.view()).toContain("retain");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).toBe(refs[0]);
	expect(turns[1]).toEqual(child.initialTurn);
	expect(f.view()).toContain("Steer acknowledged");
	f.overlay.dispose();
	await f.service.dispose();
});

test("an unconfirmed steer on a disposed child stays visible and abandonable without resending", async () => {
	const { f, refs } = await replacedTurnSteer(async () => "queued");
	await f.service.cancel(f.a.handle, { scope: "session" });
	f.overlay.refreshFromRegistry();
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	expect(f.view()).toContain("Ctrl+X");
	f.keys("x");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	expect(f.view()).toContain("Unconfirmed steer abandoned");
	expect(refs).toHaveLength(1);
	f.overlay.dispose();
	await f.service.dispose();
});

test("Hub forwards x abandon before observe-key rewriting closes the overlay", async () => {
	const { f } = await replacedTurnSteer(async () => "queued");
	const hub = new SessionHub(f.overlay, new IrcObservationLedger(), undefined, ["x", "ctrl+x"], {
		close() {},
		requestRender() {},
	});
	try {
		expect(f.overlay.hasPendingSteer).toBe(true);
		hub.handleInput("x");
		expect(f.overlay.hasPendingSteer).toBe(false);
		expect(Bun.stripANSI(f.overlay.render(80).join("\n"))).toContain("Unconfirmed steer abandoned");
	} finally {
		hub.dispose();
		await f.service.dispose();
	}
});

test("Hub forwards Ctrl+X abandon from the composer before observe-key rewriting", async () => {
	const { f } = await replacedTurnSteer(async () => "queued");
	const hub = new SessionHub(f.overlay, new IrcObservationLedger(), undefined, ["x", "ctrl+x"], {
		close() {},
		requestRender() {},
	});
	try {
		hub.handleInput("i");
		expect(f.overlay.composing).toBe(true);
		hub.handleInput("\x18");
		expect(f.overlay.hasPendingSteer).toBe(false);
		expect(f.overlay.composing).toBe(true);
		expect(Bun.stripANSI(f.overlay.render(80).join("\n"))).toContain("Unconfirmed steer abandoned");
	} finally {
		hub.dispose();
		await f.service.dispose();
	}
});

test("recoverable transcript read failure reattaches on same-target refresh", async () => {
	const f = await fixture();
	const alpha = f.children.get("alpha")!;
	const read = alpha.read.bind(alpha);
	let fail = true;
	alpha.read = async input => {
		if (fail) {
			fail = false;
			throw new Error("transient transcript read failure");
		}
		return read(input);
	};
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.listeners.has("alpha")).toBe(false);
	f.overlay.refreshFromRegistry();
	await flush();
	expect(f.view()).toContain("alpha line 23");
	expect(f.listeners.has("alpha")).toBe(true);
	f.overlay.dispose();
	await f.service.dispose();
});

test("roster refresh during pending steer reattaches after accepted send and clears the draft", async () => {
	const f = await fixture();
	const response = Promise.withResolvers<"queued">();
	let body = "old turn";
	f.children.get("alpha")!.read = async () => ({
		entries: [{ id: "stream", text: JSON.stringify({ role: "assistant", body }) }],
		truncated: false,
		retentionGap: false,
	});
	f.children.get("alpha")!.steer = () => response.promise;
	f.keys("i", "retained", "\r");
	await flush();
	body = "new turn";
	await f.service.prompt(f.a.handle, "next", "replacement");
	f.overlay.refreshFromRegistry();
	response.resolve("queued");
	await flush();
	await flush();
	const view = f.view();
	expect(view).toContain("new turn");
	expect(view).not.toContain("old turn");
	expect(view).toContain("Steer queued for alpha");
	expect(view).not.toContain("draft retained");
	f.keys("i");
	expect(f.view()).not.toContain("retained");
	f.overlay.dispose();
	await f.service.dispose();
});

test("hosted labels strip ANSI, line breaks and bidi controls in roster and focused header", async () => {
	const f = await fixture();
	const label = "safe\u001b[31m evil\u202E\nnext\u2066";
	const evil = await f.service.spawn({ requestKey: "evil", prompt: "seed", label });
	await flush();
	expect(f.overlay.focusChild(evil.handle)).toBe(true);
	await flush();
	const header = f.view();
	expect(header).toContain("safe evil next");
	expect(header).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
	f.keys("\x1b");
	const roster = f.view();
	expect(roster).toContain("Sessions [3]");
	expect(roster).toContain("safe evil next");
	expect(roster).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
	f.overlay.dispose();
	await f.service.dispose();
});

test("accepted steer stays confirmed when the child ends the run before the UI continuation", async () => {
	const f = await fixture();
	const response = Promise.withResolvers<"queued">();
	let status: "in_flight" | "terminal_ok" = "in_flight";
	f.children.get("alpha")!.result = async () => ({ status });
	f.children.get("alpha")!.steer = () => response.promise;
	f.keys("i", "confirmed", "\r");
	await flush();
	status = "terminal_ok";
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished · prompt available");
	response.resolve("queued");
	await flush();
	expect(f.view()).toContain("Steer queued for alpha");
	expect(f.view()).not.toContain("draft retained");
	status = "in_flight";
	f.listeners.get("alpha")?.({ type: "agent_start" });
	await flush();
	f.keys("i");
	expect(f.view()).not.toContain("confirmed");
	f.overlay.dispose();
	await f.service.dispose();
});

test("turn_not_active steer rejection releases the retry identity and preserves the draft", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	const refs: string[] = [];
	child.steer = async (_, ref) => {
		refs.push(ref);
		if (refs.length === 1)
			throw Object.assign(new Error("The expected run is not active."), { code: "turn_not_active" });
		return "queued";
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("The expected run is not active.");
	expect(f.view()).toContain("retain");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("!", "\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[0]).not.toBe(refs[1]);
	expect(f.view()).toContain("Steer queued");
});

test("idle prompt carries its idle fence across an uncertain retry", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: Array<{ text: string; ref: string; expectedTurn: SubsessionTurn | null | undefined }> = [];
	child.prompt = async (text, clientRef, expectedTurn) => {
		calls.push({ text, ref: clientRef, expectedTurn });
		if (calls.length === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(calls).toHaveLength(2);
	expect(calls[0]!.ref).toBe(calls[1]!.ref);
	expect(calls.map(call => call.expectedTurn)).toEqual([null, null]);
	expect(f.view()).toContain("Prompt accepted");
	await f.service.dispose();
});

test("confirmed busy rejection releases prompt identity so an edited draft can be sent", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: Array<{ text: string; ref: string; expectedTurn: SubsessionTurn | null | undefined }> = [];
	child.prompt = async (text, clientRef, expectedTurn) => {
		calls.push({ text, ref: clientRef, expectedTurn });
		if (calls.length === 1) throw Object.assign(new Error("session is busy"), { code: "busy" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("session is busy");
	expect(f.view()).toContain("retain");
	f.keys("!", "\r");
	await flush();
	expect(calls.map(call => call.text)).toEqual(["retain", "retain!"]);
	expect(calls[0]!.ref).not.toBe(calls[1]!.ref);
	expect(calls.map(call => call.expectedTurn)).toEqual([null, null]);
	expect(f.view()).toContain("Prompt accepted");
});

test("model_not_selected rejection releases prompt identity so an edited draft can be sent", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const calls: { text: string; ref: string }[] = [];
	child.prompt = async (text, clientRef) => {
		calls.push({ text, ref: clientRef });
		if (calls.length === 1) throw Object.assign(new Error("No model selected."), { code: "model_not_selected" });
		return { clientRef, commandId: "command", turnId: "turn" };
	};
	f.keys("i", "retain", "\r");
	await flush();
	expect(f.view()).toContain("No model selected.");
	expect(f.view()).toContain("retain");
	expect(f.view()).not.toContain("Delivery unconfirmed");
	f.keys("!", "\r");
	await flush();
	expect(calls.map(call => call.text)).toEqual(["retain", "retain!"]);
	expect(calls[0]!.ref).not.toBe(calls[1]!.ref);
	expect(f.view()).toContain("Prompt accepted");
});

test("late prompt acceptance after the local timeout reconciles the original prompt instead of steering", async () => {
	const f = await fixture();
	const child = f.children.get("alpha")!;
	child.result = async () => ({ status: "terminal_ok" });
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	expect(f.view()).toContain("Finished");
	const late = Promise.withResolvers<SubsessionTurn>();
	const promptRefs: string[] = [];
	let steerCalls = 0;
	child.prompt = (_, clientRef) => {
		promptRefs.push(clientRef);
		return late.promise;
	};
	child.steer = async () => {
		steerCalls += 1;
		return "queued";
	};
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) =>
		realSetTimeout(callback, delay === 10_000 ? 1 : delay, ...args)) as typeof setTimeout;
	try {
		f.keys("i", "retain", "\r");
		await Bun.sleep(10);
		await flush();
		expect(f.view()).toContain("Delivery unconfirmed");
		expect(f.view()).toContain("retain");
		expect(promptRefs).toHaveLength(1);
		child.result = async () => ({ status: "in_flight" });
		late.resolve({ clientRef: promptRefs[0]!, commandId: "late-command", turnId: "late-turn" });
		await flush();
		f.overlay.refreshFromRegistry();
		await flush();
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	expect(f.view()).toContain("Running");
	f.keys("i", "\r");
	await flush();
	expect(steerCalls).toBe(0);
	expect(promptRefs).toHaveLength(1);
	expect(f.view()).toContain("Prompt accepted");
	expect(f.view()).not.toContain("retain");
	await f.service.dispose();
});
