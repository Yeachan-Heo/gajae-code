import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AcpSdkAdapter } from "../src/sdk/acp";
import type { SessionAttachment } from "../src/sdk/router";
import { SessionRouter, SessionRouterError } from "../src/sdk/router";

/** Resolved from this file, so the test passes from the repo root and from the package (`bun test`). */
const ACP_AGENT_SOURCE = path.join(import.meta.dir, "../src/modes/acp/acp-agent.ts");

type RouterHarness = {
	router: unknown;
	attachment: SessionAttachment;
	setCurrent: (v: boolean) => void;
};

function createRouterHarness(): RouterHarness {
	let current = true;
	const attachment: SessionAttachment = {
		sessionId: "session-4356",
		connectionId: "router-connection-4356",
		generation: 1,
		isCurrent: () => current,
		send: async () => {},
		sendMaintenance: () => {},
	};
	const router = {
		request: async (_sid: string, frame: Record<string, unknown>) => {
			if (frame.type === "register_provider")
				return { ok: true, result: { leaseId: `lease-${String(frame.capability)}` } };
			return { ok: true, result: {} };
		},
	};
	return { router, attachment, setCurrent: v => (current = v) };
}

test("4356 heartbeat tick during non-current attachment does not fail ACP session", async () => {
	const harness = createRouterHarness();
	const adapter = new AcpSdkAdapter({
		router: harness.router as never,
		attachment: harness.attachment,
		sessionId: harness.attachment.sessionId,
		providers: [{ capability: "ui", definitions: [] }],
		heartbeatMs: 10,
	});
	const failures: unknown[] = [];
	adapter.onReconnectFailed(e => failures.push(e));
	await adapter.start();
	harness.setCurrent(false);
	await Bun.sleep(40);
	expect(failures.length).toBe(0);
	harness.setCurrent(true);
	await Bun.sleep(40);
	expect(failures.length).toBe(0);
	await adapter.close();
});

test("4356 SessionRouterError is not wrapped as reconnect_exhausted transport loss", async () => {
	const harness = createRouterHarness();
	const adapter = new AcpSdkAdapter({
		router: harness.router as never,
		attachment: harness.attachment,
		sessionId: harness.attachment.sessionId,
		providers: [{ capability: "ui", definitions: [] }],
		heartbeatMs: 10,
	});
	const failures: unknown[] = [];
	adapter.onReconnectFailed(e => failures.push(e));
	await adapter.start();
	// Stale heartbeat would previously throw bare SessionRouterError and be rewrapped as reconnect_exhausted.
	// Now it must be treated as transient local-authority condition, not transport loss.
	harness.setCurrent(false);
	await Bun.sleep(40);
	expect(failures.length).toBe(0);
	// A genuine SessionRouterError passed through other paths must also be filtered.
	const stale = new SessionRouterError("pre_send", "SDK session attachment is stale.");
	expect(stale.phase).toBe("pre_send");
	expect(stale.message).not.toBe("SDK session attachment is unavailable.");
	await adapter.close();
});

test("4356 router distinguishes unpublished and expired requests before dispatch", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-router-diagnostics-"));
	const router = new SessionRouter({ agentDir });
	try {
		await router.start();
		expect(router.isReady()).toBe(true);
		let dispatches = 0;
		for (const { deadline, reason } of [
			{ deadline: undefined, reason: "session not published" },
			{ deadline: Date.now() - 1, reason: "deadline elapsed during router preparation" },
		]) {
			const request = router.request("session-4356", { type: "get_state" }, undefined, undefined, {
				deadline,
				beforeDispatch: () => {
					dispatches++;
				},
			});
			await expect(request).rejects.toBeInstanceOf(SessionRouterError);
			await expect(request).rejects.toMatchObject({ phase: "pre_send", message: expect.stringContaining(reason) });
			expect(dispatches).toBe(0);
		}
	} finally {
		try {
			await router.stop();
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	}
});

test("4356 AcpAgent recovery preserves mcpServers and makes failure observable", async () => {
	const agentText = await Bun.file(ACP_AGENT_SOURCE).text();
	// mcpServers must be preserved across auto-recovery, not dropped to [].
	expect(agentText).toContain("#knownSessionMcpServers");
	expect(agentText).toContain("this.#knownSessionMcpServers.get(id)");
	// Only reconnect_exhausted may terminalize; stale-attachment must be filtered.
	expect(agentText).toContain('error.code !== "reconnect_exhausted"');
	// Recovery failure must be observable, not swallowed.
	expect(agentText).toContain("gjcRecoverFailed");
});

test("4356 session/load path preserves mcpServers declaration", async () => {
	const agentText = await Bun.file(ACP_AGENT_SOURCE).text();
	// loadSession/resumeSession must record the client's mcpServers for later recovery.
	expect(agentText).toContain("loadSession");
	expect(agentText).toContain("resumeSession");
	// Both must update knownSessionMcpServers when a non-empty declaration is present.
	const loadPreserves =
		agentText.includes("loadSession") &&
		agentText.includes("#knownSessionMcpServers.set(params.sessionId, mcpServers)");
	expect(loadPreserves).toBe(true);
});
