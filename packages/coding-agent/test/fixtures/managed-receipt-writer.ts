import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { observeProcessIncarnation } from "../../src/sdk/broker/process-incarnation";
import { SessionManager } from "../../src/session/session-manager";
import { makeAssistantMessage } from "../session-manager/helpers";

const [root, lane, mode] = process.argv.slice(2);
if (!root || !lane || !["concurrent", "orphan"].includes(mode)) throw new Error("Invalid fixture arguments");
const cwd = path.join(root, "work");
const agentDir = path.join(root, "agent");
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(agentDir, { recursive: true });
// The observer treats name visibility as readiness. Do not expose an empty
// file between creation and writing the PID or JSON payload.
async function signalReady(contents: string): Promise<void> {
	const pending = path.join(root, `.ready-${lane}.tmp`);
	await Bun.write(pending, contents);
	fs.renameSync(pending, path.join(root, `ready-${lane}`));
}
if (mode === "orphan") {
	const attemptId = randomUUID();
	const destination = path.join(root, "transcript.jsonl");
	const staging = path.join(root, `.transcript.jsonl.${attemptId}.replacement`);
	fs.writeFileSync(destination, "predecessor\n", { mode: 0o600 });
	fs.writeFileSync(staging, "successor\n", { mode: 0o600 });
	const snapshot = (file: string) => {
		const stat = fs.statSync(file, { bigint: true });
		return {
			dev: String(stat.dev),
			ino: String(stat.ino),
			nlink: String(stat.nlink),
			size: String(stat.size),
			mtimeNs: String(stat.mtimeNs),
			ctimeNs: String(stat.ctimeNs),
			sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
		};
	};
	const observed = observeProcessIncarnation(process.pid);
	if (observed.status !== "present") throw new Error("Fixture owner identity unavailable");
	const pending = path.join(root, `.gjc-replace-receipt-pending-${attemptId}.json`);
	fs.writeFileSync(
		pending,
		JSON.stringify({
			version: 3,
			staging,
			destination,
			predecessor: snapshot(destination),
			successor: snapshot(staging),
			publisher: {
				attemptId,
				ownerId: randomUUID(),
				pid: process.pid,
				incarnation: observed.incarnation,
				host: os.hostname(),
			},
		}),
		{ mode: 0o600 },
	);
	await signalReady(JSON.stringify({ pending, pid: process.pid }));
	const deadline = Date.now() + 20000;
	while (!fs.existsSync(path.join(root, "exit"))) {
		if (Date.now() > deadline) throw new Error("Fixture exit barrier timeout");
		await Bun.sleep(10);
	}
} else {
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	manager.appendMessage({ role: "user", content: "x".repeat(430_000), timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
	manager.setSessionMemoryMode("auto");
	await manager.flush();
	await signalReady(String(process.pid));
	const deadline = Date.now() + 20000;
	while (!fs.existsSync(path.join(root, "start"))) {
		if (Date.now() > deadline) throw new Error("Fixture barrier timeout");
		await Bun.sleep(10);
	}
	const appendedIds: string[] = [];
	let failure: { name: string; message: string } | null = null;
	const otherLane = lane === "0" ? "1" : "0";
	const peerFailure = () => {
		const peerAborted = path.join(root, `aborted-${otherLane}`);
		return fs.existsSync(peerAborted) ? fs.readFileSync(peerAborted, "utf8") : undefined;
	};
	const waitForPeer = async (name: string): Promise<void> => {
		const file = path.join(root, name);
		const deadline = Date.now() + 20000;
		while (!fs.existsSync(file)) {
			const peer = peerFailure();
			if (peer !== undefined) throw new Error(`Peer writer failed: ${peer}`);
			if (Date.now() > deadline) throw new Error(`Fixture round barrier timeout: ${name}`);
			await Bun.sleep(1);
		}
	};
	try {
		for (let i = 0; i < 20; i++) {
			// Both same-scope writers reach each round together so their receipts
			// overlap deterministically instead of depending on sleep timing.
			await Bun.write(path.join(root, `round-${lane}-${i}-ready`), "");
			await waitForPeer(`round-${otherLane}-${i}-ready`);
			const modeId = manager.appendModeChange("goal", {
				goal: {
					id: `goal-${lane}`,
					objective: "Concurrent persistence",
					status: "active",
					tokensUsed: i,
					timeUsedSeconds: 0,
					createdAt: 0,
					updatedAt: i,
				},
			});
			appendedIds.push(modeId);
			const reply = makeAssistantMessage();
			reply.content[0].text = `reply-${lane}-${i}`;
			appendedIds.push(manager.appendMessage(reply));
			await Bun.write(path.join(root, `round-${lane}-${i}-done`), "");
			await waitForPeer(`round-${otherLane}-${i}-done`);
		}
		await manager.flush();
	} catch (error) {
		failure =
			error instanceof Error
				? { name: error.name, message: error.message }
				: { name: "unknown", message: String(error) };
		await Bun.write(path.join(root, `aborted-${lane}`), failure ? `${failure.name}: ${failure.message}` : "unknown");
	}
	const file = manager.getSessionFile()!;
	const expected = manager.captureState().managedPersistExpectedIdentity;
	const close = await manager.closeStrict();
	const actual = fs.statSync(file, { bigint: true });
	await Bun.write(
		path.join(root, `result-${lane}.json`),
		JSON.stringify({
			file,
			completedAppends: appendedIds.length,
			appendedIds,
			close: close.kind,
			failure,
			expectedInode: String(expected?.ino),
			actualInode: String(actual.ino),
		}),
	);
	process.exitCode = failure || close.kind !== "closed" ? 1 : 0;
}
