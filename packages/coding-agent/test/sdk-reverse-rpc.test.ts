import { describe, expect, test } from "bun:test";
import {
	MAX_REVERSE_PAYLOAD_BYTES,
	type ProviderDefinitionRegistration,
	type ProviderLease,
	REVERSE_RECLAIM_GRACE_MS,
	ReverseLeaseError,
	ReverseLeaseRuntime,
} from "../src/sdk/host";

function syncRegister(
	runtime: ReverseLeaseRuntime,
	...args: Parameters<ReverseLeaseRuntime["registerProvider"]>
): ProviderLease {
	const lease = runtime.registerProvider(...args);
	if (lease instanceof Promise) throw new Error("expected a synchronous provider lease");
	return lease;
}

describe("directed reverse RPC leases", () => {
	test("bootstraps atomically, conflicts, reclaims, and hands off", () => {
		let now = 0;
		const installed: string[] = [];
		const removed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			now: () => now,
			sendFrame: () => {},
			installDefinitions: capability => {
				installed.push(capability);
			},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
		});
		const first = syncRegister(runtime, "a", "terminal", { commands: [] }, undefined, "key");
		expect(syncRegister(runtime, "a", "terminal", { commands: [] }, undefined, "key").leaseId).toBe(first.leaseId);
		expect(() => syncRegister(runtime, "a", "terminal", { ignored: true }, undefined, "key")).toThrow(
			"idempotency_conflict",
		);
		expect(() => syncRegister(runtime, "a", "ui", { commands: [] }, undefined, "key")).toThrow(
			"idempotency_conflict",
		);
		expect(installed).toEqual(["terminal"]);
		expect(() => syncRegister(runtime, "b", "terminal", {})).toThrow(ReverseLeaseError);
		runtime.disconnect("a");
		now = 1;
		expect(syncRegister(runtime, "b", "terminal", {}, first.leaseId).leaseId).toBe(first.leaseId);
		const reclaimed = runtime.getLease("terminal")!;
		runtime.release("b", reclaimed.leaseId, "c");
		expect(runtime.getLease("terminal")).toBeUndefined();
		expect(() => runtime.request("terminal", "run", {})).toThrow("lease_unavailable");
		expect(removed).toEqual(["terminal", "terminal"]);
		expect(() => syncRegister(runtime, "c", "terminal", {})).toThrow("provider_lease_conflict");
		const handedOff = syncRegister(
			runtime,
			"c",
			"terminal",
			{ commands: [{ name: "replacement" }] },
			reclaimed.leaseId,
		);
		expect(handedOff).toMatchObject({
			leaseId: reclaimed.leaseId,
			connectionId: "c",
			active: true,
			definitions: { commands: [{ name: "replacement" }] },
		});
		runtime.release("c", handedOff.leaseId, "d");
		now += 15_000;
		expect(() => runtime.request("terminal", "run", {})).toThrow("provider_required");
		expect(syncRegister(runtime, "d", "terminal", {}).leaseId).not.toBe(handedOff.leaseId);
		expect(() => runtime.release("b", reclaimed.leaseId)).toThrow("not_lease_owner");
	});

	test("directs responses to lease owner and cancels on disconnect", async () => {
		const sent: Array<{ connectionId: string; frame: Record<string, unknown> }> = [];
		const cancelled: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (connectionId, frame) => {
				sent.push({ connectionId, frame });
			},
			onCancel: requestId => cancelled.push(requestId),
		});
		syncRegister(runtime, "owner", "ui", {});
		const pending = runtime.request("ui", "select", { options: ["yes"] });
		const requestId = String(sent[0].frame.id);
		const leaseId = runtime.getLease("ui")!.leaseId;
		expect(sent[0].connectionId).toBe("owner");
		expect(sent[0].frame).toMatchObject({
			type: "reverse_request",
			id: requestId,
			connectionId: "owner",
			leaseId,
			payload: { method: "select", payload: { options: ["yes"] } },
		});
		expect(() => runtime.respond("other", requestId, leaseId, {})).toThrow("not_lease_owner");
		runtime.respond("owner", requestId, leaseId, { selected: "yes" });
		await expect(pending).resolves.toEqual({ selected: "yes" });
		const cancelledRequest = runtime.request("ui", "select", {});
		runtime.disconnect("owner");
		await expect(cancelledRequest).rejects.toThrow("request_cancelled");
		expect(cancelled).toHaveLength(1);
	});
	test("rejects a reverse response whose envelope exceeds the WebSocket frame ceiling", () => {
		const sent: Array<Record<string, unknown>> = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
			},
		});
		const lease = syncRegister(runtime, "owner", "terminal", {});
		const pending = runtime.request("terminal", "terminal.output", {});
		void pending.catch(() => {});
		const id = String(sent[0].id);
		const emptyResultBytes = Buffer.byteLength(JSON.stringify({ value: "" }));
		const result = { value: "x".repeat(MAX_REVERSE_PAYLOAD_BYTES - emptyResultBytes - 1) };
		expect(Buffer.byteLength(JSON.stringify(result))).toBe(MAX_REVERSE_PAYLOAD_BYTES - 1);
		expect(
			Buffer.byteLength(
				JSON.stringify({
					type: "reverse_response",
					id,
					connectionId: "owner",
					leaseId: lease.leaseId,
					ok: true,
					result,
				}),
			),
		).toBeGreaterThan(MAX_REVERSE_PAYLOAD_BYTES);
		expect(() => runtime.respond("owner", id, lease.leaseId, result)).toThrow(ReverseLeaseError);
		runtime.dispose();
	});

	test("propagates caller aborts to the reverse provider", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
			},
		});
		syncRegister(runtime, "owner", "ui", {});
		const controller = new AbortController();
		const pending = runtime.request("ui", "ui.elicit", {}, controller.signal);
		const requestId = String(sent[0]?.id);

		controller.abort();

		await expect(pending).rejects.toMatchObject({ name: "request_cancelled" });
		expect(sent[1]).toMatchObject({
			type: "reverse_cancel",
			id: requestId,
			connectionId: "owner",
		});
		expect(() => runtime.respond("owner", requestId, runtime.getLease("ui")!.leaseId, {})).toThrow("unknown_request");
		runtime.dispose();
	});

	test("swallows synchronous reverse cancellation send failures", async () => {
		let requestId = "";
		let reverseCancelCalls = 0;
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				requestId = String(frame.id);
				if (frame.type === "reverse_cancel") {
					reverseCancelCalls += 1;
					throw new Error("cancel send failed");
				}
			},
		});
		const lease = syncRegister(runtime, "owner", "ui", {});
		const controller = new AbortController();
		const pending = runtime.request("ui", "ui.elicit", {}, controller.signal);
		let rejectionCount = 0;
		const observed = pending.catch(error => {
			rejectionCount += 1;
			throw error;
		});

		expect(() => controller.abort()).not.toThrow();
		await expect(observed).rejects.toMatchObject({ name: "request_cancelled" });
		expect(rejectionCount).toBe(1);
		expect(reverseCancelCalls).toBe(1);
		expect(() => runtime.respond("owner", requestId, lease.leaseId, {})).toThrow("unknown_request");
		runtime.dispose();
	});

	test("swallows asynchronous reverse cancellation send rejections", async () => {
		let requestId = "";
		let reverseCancelCalls = 0;
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				requestId = String(frame.id);
				if (frame.type === "reverse_cancel") {
					reverseCancelCalls += 1;
					return Promise.reject(new Error("cancel send failed"));
				}
			},
		});
		const lease = syncRegister(runtime, "owner", "ui", {});
		const controller = new AbortController();
		const pending = runtime.request("ui", "ui.elicit", {}, controller.signal);
		let rejectionCount = 0;
		const observed = pending.catch(error => {
			rejectionCount += 1;
			throw error;
		});

		expect(() => controller.abort()).not.toThrow();
		await expect(observed).rejects.toMatchObject({ name: "request_cancelled" });
		expect(rejectionCount).toBe(1);
		expect(reverseCancelCalls).toBe(1);
		expect(() => runtime.respond("owner", requestId, lease.leaseId, {})).toThrow("unknown_request");
		runtime.dispose();
	});

	test("dispose rejects pending requests and clears reverse lease state", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const removed: string[] = [];
		const cancelled: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
			},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
			onCancel: requestId => {
				cancelled.push(requestId);
			},
		});
		syncRegister(runtime, "owner", "permission", [{ name: "request" }], undefined, "first");
		const pending = runtime.request("permission", "request", { toolCallId: "call-1" });
		const requestId = String(sent[0].id);
		runtime.dispose();
		await expect(pending).rejects.toThrow("request_cancelled");
		expect(cancelled).toEqual([requestId]);
		expect(removed).toEqual(["permission"]);
		expect(runtime.getLease("permission")).toBeUndefined();
		expect(runtime.getInstalledDefinitions("permission")).toBeUndefined();
		expect(() => runtime.request("permission", "request", {})).toThrow("provider_required");
		expect(syncRegister(runtime, "next", "permission", [], undefined, "first").connectionId).toBe("next");
		runtime.dispose();
	});

	test("dispose remains atomic when external cleanup hooks throw", async () => {
		let requestId = "";
		const reentryErrors: string[] = [];
		let runtime!: ReverseLeaseRuntime;
		runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				requestId = String(frame.id);
			},
			onDefinitionsRemoved: () => {
				try {
					syncRegister(runtime, "reentrant", "permission", []);
				} catch (error) {
					reentryErrors.push(String(error));
				}
				throw new Error("definition cleanup failed");
			},
			onCancel: () => {
				try {
					runtime.request("permission", "request", {});
				} catch (error) {
					reentryErrors.push(String(error));
				}
				throw new Error("cancel hook failed");
			},
		});
		syncRegister(runtime, "owner", "permission", [{ name: "request" }], undefined, "key");
		const pending = runtime.request("permission", "request", {});
		expect(() => runtime.dispose()).not.toThrow();
		await expect(pending).rejects.toThrow("request_cancelled");
		expect(runtime.getLease("permission")).toBeUndefined();
		expect(runtime.getInstalledDefinitions("permission")).toBeUndefined();
		expect(() => runtime.respond("owner", requestId, "missing", {})).toThrow("unknown_request");
		expect(reentryErrors).toHaveLength(2);
		expect(reentryErrors.every(error => error.includes("reverse runtime is disposing"))).toBe(true);
		expect(syncRegister(runtime, "next", "permission", [], undefined, "key").connectionId).toBe("next");
		runtime.dispose();
	});

	test("synchronous reverse send failures remove the pending request", async () => {
		let requestId = "";
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				requestId = String(frame.id);
				throw new Error("send failed");
			},
		});
		const lease = syncRegister(runtime, "owner", "ui", {});
		await expect(runtime.request("ui", "select", {})).rejects.toThrow("send failed");
		expect(() => runtime.respond("owner", requestId, lease.leaseId, {})).toThrow("unknown_request");
		runtime.dispose();
	});

	test("accepts structured error responses without a result payload", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (_connectionId, frame) => {
				sent.push(frame);
			},
		});
		syncRegister(runtime, "owner", "ui", {});
		const pending = runtime.request("ui", "select", {});
		runtime.respond("owner", String(sent[0].id), String(sent[0].leaseId), undefined, {
			code: "lease_expired",
			message: "Lease expired.",
		});
		await expect(pending).rejects.toThrow("Lease expired.");
	});

	test("single winner wins a two-client bootstrap race", () => {
		const runtime = new ReverseLeaseRuntime({ sendFrame: () => {} });
		const winner = syncRegister(runtime, "one", "filesystem", {});
		expect(winner.connectionId).toBe("one");
		expect(() => syncRegister(runtime, "two", "filesystem", {})).toThrow("provider_lease_conflict");
	});

	test("expires installed definitions without a subsequent lease operation", async () => {
		const removed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			leaseTtlMs: 30,
			sendFrame: () => {},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
		});
		const lease = syncRegister(runtime, "owner", "ui", [{ name: "select" }]);
		expect(runtime.getInstalledDefinitions("ui")).toEqual([{ name: "select" }]);
		await Bun.sleep(60);
		expect(runtime.getInstalledDefinitions("ui")).toBeUndefined();
		expect(removed).toEqual(["ui"]);
		// A post-expiry heartbeat must not revive the lease or its definitions.
		expect(() => runtime.heartbeat("owner", lease.leaseId)).toThrow("lease_expired");
		expect(runtime.getInstalledDefinitions("ui")).toBeUndefined();
		// A new provider can acquire the expired capability.
		const replacement = syncRegister(runtime, "next", "ui", [{ name: "confirm" }]);
		expect(replacement.connectionId).toBe("next");
		expect(runtime.getInstalledDefinitions("ui")).toEqual([{ name: "confirm" }]);
		runtime.dispose();
	});

	test("same connection rebinds permission after disconnect and after reclaim grace (#4909)", () => {
		let now = 0;
		const removed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			now: () => now,
			sendFrame: () => {},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
		});
		const lease = syncRegister(runtime, "acp", "permission", []);
		expect(runtime.getInstalledDefinitions("permission")).toEqual([]);
		expect(() => syncRegister(runtime, "intruder", "permission", [])).toThrow("provider_lease_conflict");
		runtime.disconnect("acp");
		expect(runtime.getLease("permission")).toBeUndefined();
		expect(removed).toEqual(["permission"]);
		const rebound = syncRegister(runtime, "acp", "permission", [], lease.leaseId);
		expect(rebound).toMatchObject({
			leaseId: lease.leaseId,
			connectionId: "acp",
			active: true,
		});
		expect(runtime.getInstalledDefinitions("permission")).toEqual([]);
		expect(() => syncRegister(runtime, "intruder", "permission", [])).toThrow("provider_lease_conflict");
		runtime.disconnect("acp");
		now += REVERSE_RECLAIM_GRACE_MS + 1;
		expect(() => runtime.heartbeat("acp", lease.leaseId)).toThrow("lease_expired");
		const afterGrace = syncRegister(runtime, "acp", "permission", [], lease.leaseId);
		expect(afterGrace.connectionId).toBe("acp");
		expect(afterGrace.active).toBe(true);
		expect(runtime.getInstalledDefinitions("permission")).toEqual([]);
		expect(() => syncRegister(runtime, "intruder", "permission", [])).toThrow("provider_lease_conflict");
		runtime.dispose();
	});

	test("same-owner permission refresh renews expiry without reinstalling definitions (#4909)", () => {
		let now = 0;
		const installed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			now: () => now,
			leaseTtlMs: 1_000,
			sendFrame: () => {},
			installDefinitions: capability => {
				installed.push(capability);
			},
		});
		const first = syncRegister(runtime, "acp", "permission", []);
		expect(installed).toEqual(["permission"]);
		now = 100;
		const refreshed = syncRegister(runtime, "acp", "permission", []);
		expect(refreshed.leaseId).toBe(first.leaseId);
		expect(refreshed.expiresAt).toBe(now + 1_000);
		expect(installed).toEqual(["permission"]);
		expect(runtime.getInstalledDefinitions("permission")).toEqual([]);
		runtime.dispose();
	});

	test("reserves a capability while async installation is pending", async () => {
		const release = Promise.withResolvers<void>();
		const installed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				installed.push((definitions as { name: string }).name);
				return release.promise;
			},
		});
		const pending = runtime.registerProvider("one", "host_tools", { name: "first" });
		expect(pending).toBeInstanceOf(Promise);
		expect(() => runtime.registerProvider("two", "host_tools", { name: "second" })).toThrow(
			"provider_lease_conflict",
		);
		expect(() => runtime.request("host_tools", "invoke", {})).toThrow("lease_unavailable");
		expect(runtime.getLease("host_tools")).toBeUndefined();
		release.resolve();
		const lease = await pending;
		expect(lease.connectionId).toBe("one");
		expect(runtime.getLease("host_tools")).toMatchObject({ connectionId: "one" });
		expect(runtime.getInstalledDefinitions("host_tools")).toEqual({ name: "first" });
		expect(installed).toEqual(["first"]);
		runtime.dispose();
	});

	test("disconnect invalidates pending installation and removes late definitions", async () => {
		const release = Promise.withResolvers<void>();
		const removed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				const name = (definitions as { name: string }).name;
				return name === "late" ? release.promise : undefined;
			},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
		});
		const pending = runtime.registerProvider("owner", "host_tools", { name: "late" });
		expect(pending).toBeInstanceOf(Promise);
		runtime.disconnect("owner");
		await expect(pending).rejects.toMatchObject({ code: "not_lease_owner" });
		expect(runtime.getLease("host_tools")).toBeUndefined();
		const replacement = runtime.registerProvider("replacement", "host_tools", { name: "replacement" });
		expect(replacement).toMatchObject({ connectionId: "replacement" });
		release.resolve();
		await Bun.sleep(0);
		expect(runtime.getLease("host_tools")?.connectionId).toBe("replacement");
		expect(runtime.getInstalledDefinitions("host_tools")).toEqual({ name: "replacement" });
		// The late owner's installation must not remove the replacement owner's definitions.
		expect(removed).not.toContain("host_tools");
		runtime.dispose();
	});

	test("late install completion after disconnect removes definitions", async () => {
		const release = Promise.withResolvers<void>();
		const removed: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				const name = (definitions as { name: string }).name;
				return name === "late" ? release.promise : undefined;
			},
			onDefinitionsRemoved: capability => {
				removed.push(capability);
			},
		});
		const pending = Promise.resolve(runtime.registerProvider("owner", "host_tools", { name: "late" }));
		runtime.disconnect("owner");
		await expect(pending).rejects.toMatchObject({ code: "not_lease_owner" });
		release.resolve();
		await Bun.sleep(0);
		expect(removed).toEqual(["host_tools"]);
		expect(runtime.getInstalledDefinitions("host_tools")).toBeUndefined();
		const replacement = runtime.registerProvider("replacement", "host_tools", { name: "replacement" });
		expect(replacement).toMatchObject({ connectionId: "replacement" });
		runtime.dispose();
	});

	test("competing registration after disconnect wins and reconciles a late install", async () => {
		const release = Promise.withResolvers<void>();
		const installs: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				const name = (definitions as { name: string }).name;
				installs.push(name);
				if (name === "stale") return release.promise;
				return undefined;
			},
		});
		const stale = Promise.resolve(runtime.registerProvider("stale-owner", "host_tools", { name: "stale" }));
		const staleError = stale.catch(error => error);
		runtime.disconnect("stale-owner");
		await expect(staleError).resolves.toMatchObject({ code: "not_lease_owner" });
		const replacement = runtime.registerProvider("replacement", "host_tools", { name: "replacement" });
		expect(replacement).toMatchObject({ connectionId: "replacement" });
		expect(installs).toEqual(["stale", "replacement"]);
		release.resolve();
		await Bun.sleep(0);
		expect(installs).toEqual(["stale", "replacement", "replacement"]);
		expect(runtime.getLease("host_tools")?.connectionId).toBe("replacement");
		expect(runtime.getInstalledDefinitions("host_tools")).toEqual({ name: "replacement" });
		runtime.dispose();
	});

	test("binds installed definition requests to their registration generation", async () => {
		const sent: Array<{ connectionId: string; frame: Record<string, unknown> }> = [];
		const registrations: ProviderDefinitionRegistration[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (connectionId, frame) => {
				sent.push({ connectionId, frame });
			},
			installDefinitions: (_capability, _definitions, registration) => {
				registrations.push(registration);
			},
		});
		const first = await runtime.registerProvider("one", "host_tools", { name: "first" });
		const pending = registrations[0]!.request("invoke", { toolCallId: "call-1" });
		const firstRequest = sent[0]!.frame;
		expect(firstRequest).toMatchObject({ type: "reverse_request", connectionId: "one", leaseId: first.leaseId });
		runtime.respond("one", String(firstRequest.id), first.leaseId, { content: [] });
		await expect(pending).resolves.toEqual({ content: [] });

		await runtime.release("one", first.leaseId);
		await runtime.registerProvider("two", "host_tools", { name: "second" });
		let staleError: unknown;
		try {
			registrations[0]!.request("invoke", { toolCallId: "call-2" });
		} catch (error) {
			staleError = error;
		}
		expect(staleError).toMatchObject({ code: "not_lease_owner" });
		expect(sent).toHaveLength(1);
		runtime.dispose();
	});

	test("release awaits asynchronous definition removal before settling", async () => {
		const removal = Promise.withResolvers<void>();
		let removalStarted = false;
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			onDefinitionsRemoved: () => {
				removalStarted = true;
				return removal.promise;
			},
		});
		const lease = await runtime.registerProvider("owner", "host_tools", { name: "first" });
		const releasing = runtime.release("owner", lease.leaseId);
		expect(releasing).toBeInstanceOf(Promise);
		expect(removalStarted).toBe(true);
		let settled = false;
		void Promise.resolve(releasing).then(() => {
			settled = true;
		});
		await Bun.sleep(0);
		expect(settled).toBe(false);
		removal.resolve();
		await expect(releasing).resolves.toMatchObject({ leaseId: lease.leaseId });
		expect(settled).toBe(true);
		await runtime.dispose();
	});

	test("successor installation waits for asynchronous removal", async () => {
		const removal = Promise.withResolvers<void>();
		const events: string[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				events.push(`install:${(definitions as { name: string }).name}`);
			},
			onDefinitionsRemoved: () => {
				events.push("remove:start");
				return removal.promise.then(() => {
					events.push("remove:done");
				});
			},
		});
		const first = await runtime.registerProvider("one", "host_tools", { name: "first" });
		const releasing = runtime.release("one", first.leaseId);
		const successor = runtime.registerProvider("two", "host_tools", { name: "second" });
		expect(successor).toBeInstanceOf(Promise);
		expect(events).toEqual(["install:first", "remove:start"]);
		removal.resolve();
		await Promise.all([releasing, successor]);
		expect(events).toEqual(["install:first", "remove:start", "remove:done", "install:second"]);
		await runtime.dispose();
	});

	test("retries failed asynchronous definition removal", async () => {
		let attempts = 0;
		const runtime = new ReverseLeaseRuntime({
			leaseTtlMs: 20,
			sendFrame: () => {},
			onDefinitionsRemoved: async () => {
				attempts += 1;
				if (attempts === 1) throw new Error("cleanup failed");
			},
		});
		const lease = await runtime.registerProvider("owner", "host_tools", { name: "first" });
		await runtime.release("owner", lease.leaseId);
		expect(attempts).toBe(1);
		await Bun.sleep(40);
		expect(attempts).toBe(2);
		await Bun.sleep(30);
		expect(attempts).toBe(2);
		await runtime.dispose();
	});

	test("retries failed async removal when a pending successor installation fails", async () => {
		let removalAttempts = 0;
		const runtime = new ReverseLeaseRuntime({
			leaseTtlMs: 60_000,
			sendFrame: () => {},
			installDefinitions: (_capability, definitions) => {
				if ((definitions as { name: string }).name === "invalid") {
					return Promise.reject(Object.assign(new Error("invalid successor"), { code: "invalid_input" }));
				}
			},
			onDefinitionsRemoved: async () => {
				removalAttempts += 1;
				if (removalAttempts === 1) throw new Error("cleanup failed");
			},
		});
		const lease = await runtime.registerProvider("owner", "host_tools", { name: "first" });
		const releasing = runtime.release("owner", lease.leaseId);
		const successor = runtime.registerProvider("successor", "host_tools", { name: "invalid" });
		await expect(successor).rejects.toMatchObject({ message: "invalid successor" });
		await releasing;
		expect(removalAttempts).toBe(2);
		await runtime.dispose();
	});

	test("forwards reverse updates to the invoke progress callback", async () => {
		const sent: Array<{ connectionId: string; frame: Record<string, unknown> }> = [];
		const registrations: ProviderDefinitionRegistration[] = [];
		const runtime = new ReverseLeaseRuntime({
			sendFrame: (connectionId, frame) => {
				sent.push({ connectionId, frame });
			},
			installDefinitions: (_capability, _definitions, registration) => {
				registrations.push(registration);
			},
		});
		const lease = await runtime.registerProvider("owner", "host_tools", { name: "host_board" });
		const updates: unknown[] = [];
		const pending = registrations[0]!.request("invoke", { toolCallId: "call-1" }, undefined, update =>
			updates.push(update),
		);
		const requestId = String(sent[0]!.frame.id);
		const update = { content: [{ type: "text", text: "working" }] };
		runtime.update("owner", requestId, lease.leaseId, update);
		expect(updates).toEqual([update]);
		expect(() => runtime.update("intruder", requestId, lease.leaseId, update)).toThrow("not_lease_owner");
		expect(() => runtime.update("owner", requestId, "wrong-lease", update)).toThrow("not_lease_owner");
		runtime.respond("owner", requestId, lease.leaseId, { content: [{ type: "text", text: "done" }] });
		await expect(pending).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
		expect(() => runtime.update("owner", requestId, lease.leaseId, update)).toThrow("unknown_request");
		await runtime.dispose();
	});
});
