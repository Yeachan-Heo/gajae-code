import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import * as discovery from "../src/sdk/broker/discovery";
import { prepareDoctorBrokerRestart } from "../src/sdk/broker/doctor-restart";
import { reconcileBrokerGenerationForStartup, withBrokerStartupLock } from "../src/sdk/broker/ensure";
import type { SdkClient } from "../src/sdk/client/client";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temp = trackTempDirs();
const stale: discovery.BrokerDiscovery = {
	version: 1,
	protocolVersion: 3,
	packageGeneration: "old",
	ownerId: "fixture",
	pid: process.pid,
	incarnation: "fixture",
	host: "127.0.0.1",
	port: 1,
	url: "ws://127.0.0.1:1",
	token: "fixture",
	startedAt: Date.now(),
	heartbeatAt: Date.now(),
};

it("refuses stale retirement when prepare publishes after the spawn-lock check", async () => {
	const agentDir = await temp.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "restart-retire-"));
	const read = spyOn(discovery, "readBrokerDiscovery").mockResolvedValueOnce(stale).mockResolvedValue(null);
	try {
		expect(await discovery.readBrokerRestartIntent(agentDir)).toBeNull();
		await Bun.write(
			discovery.brokerRestartIntentPath(agentDir),
			JSON.stringify({ phase: "prepared", requestId: "doctor", lease: "fixture", expiresAt: Date.now() + 30000 }),
		);
		await expect(
			withBrokerStartupLock(agentDir, deadline => reconcileBrokerGenerationForStartup({ agentDir }, deadline)),
		).rejects.toThrow("broker_restart_in_progress");
	} finally {
		read.mockRestore();
	}
});

for (const phase of ["prepared", "committed"] as const) {
	it(`blocks replacement when a legacy doctor publishes a ${phase} lease during retirement`, async () => {
		const agentDir = await temp.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "restart-legacy-"));
		const read = spyOn(discovery, "readBrokerDiscovery")
			.mockResolvedValueOnce(stale)
			.mockImplementationOnce(async () => {
				await Bun.write(
					discovery.brokerRestartIntentPath(agentDir),
					JSON.stringify({ phase, requestId: "legacy", lease: "fixture", expiresAt: Date.now() + 30_000 }),
				);
				return null;
			})
			.mockResolvedValue(null);
		try {
			await expect(
				withBrokerStartupLock(agentDir, deadline => reconcileBrokerGenerationForStartup({ agentDir }, deadline)),
			).rejects.toThrow("broker_restart_in_progress");
			expect((await discovery.readBrokerRestartIntent(agentDir))?.phase).toBe(phase);
		} finally {
			read.mockRestore();
		}
	});
}

it("keeps retirement outside the doctor drain before the intent exists", async () => {
	const agentDir = await temp.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "restart-drain-"));
	const order: string[] = [];
	const draining = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const client = {
		onFrame: () => () => {},
		global: async () => {
			draining.resolve();
			await finish.promise;
			order.push("prepared");
			return { ok: true };
		},
	} as unknown as SdkClient;
	const prepare = prepareDoctorBrokerRestart(client, stale, { agentDir, requestId: "doctor" });
	await draining.promise;
	await withBrokerStartupLock(
		agentDir,
		async () => {
			order.push("retirement");
			finish.resolve();
		},
		{ onContended: () => finish.resolve() },
	);
	await prepare;
	expect(order).toEqual(["prepared", "retirement"]);
});
