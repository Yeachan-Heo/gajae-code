import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FILE_LOCK_CLOUD_SYNC_HINT, FileLockAcquireError } from "../src/config/file-lock";
import type { BrokerStartupExitRecord } from "../src/sdk/broker/broker-exit";
import {
	brokerStartupFailureIndicatesStartupFenceForTest,
	brokerStartupFailureReasonForTest,
	brokerStartupFailureReasonsForTest,
	ensureBroker,
} from "../src/sdk/broker/ensure";
import {
	BrokerStartupError,
	type BrokerStartupFailureMarker,
	brokerStartupFailureCleanupTargetsLock,
	brokerStartupFailurePath,
	clearBrokerStartupFailureMarker,
	readBrokerStartupFailureMarker,
	writeBrokerStartupFailureMarker,
} from "../src/sdk/broker/startup-failure";

async function makeAgentDir(): Promise<string> {
	return fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-broker-lifecycle-"));
}

test("write creates the marker at the expected path and read round-trips it", async () => {
	const agentDir = await makeAgentDir();
	try {
		await writeBrokerStartupFailureMarker(agentDir, {
			reason: "no discovery within deadline",
			exitCode: 3,
			signal: "SIGTERM",
			pid: process.pid,
		});

		const stat = await fs.stat(brokerStartupFailurePath(agentDir));
		expect(stat.isFile()).toBe(true);
		expect(stat.size).toBeGreaterThan(0);

		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.version).toBe(2);
		expect(marker?.reason).toBe("no discovery within deadline");
		expect(marker?.exitCode).toBe(3);
		expect(marker?.signal).toBe("SIGTERM");
		expect(marker?.pid).toBe(process.pid);
		expect(typeof marker?.incarnation).toBe("string");
		expect(typeof marker?.writtenAt).toBe("number");
		expect(Number.isFinite(marker?.writtenAt)).toBe(true);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("aborted write does not publish a marker after its temporary write completes", async () => {
	const agentDir = await makeAgentDir();
	const controller = new AbortController();
	const writeStarted = Promise.withResolvers<void>();
	const finishWrite = Promise.withResolvers<void>();
	const originalWrite = Bun.write.bind(Bun);
	const writeSpy = spyOn(Bun, "write").mockImplementation(async (destination, contents) => {
		if (typeof destination !== "string" || typeof contents !== "string")
			throw new Error("Expected a string path and serialized marker contents.");
		writeStarted.resolve();
		await finishWrite.promise;
		return originalWrite(destination, contents);
	});
	let writePromise: Promise<boolean> | undefined;
	try {
		writePromise = writeBrokerStartupFailureMarker(
			agentDir,
			{ reason: "late startup failure", exitCode: 1, signal: null, pid: process.pid },
			controller.signal,
		);
		await writeStarted.promise;
		controller.abort();
		finishWrite.resolve();

		expect(await writePromise).toBe(false);
		expect(await readBrokerStartupFailureMarker(agentDir)).toBeUndefined();
		const entries = await fs.readdir(path.dirname(brokerStartupFailurePath(agentDir)));
		expect(entries.filter(entry => entry.endsWith(".tmp"))).toEqual([]);
	} finally {
		finishWrite.resolve();
		await writePromise?.catch(() => undefined);
		writeSpy.mockRestore();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("write truncates a reason longer than 512 characters to exactly 512", async () => {
	const agentDir = await makeAgentDir();
	try {
		await writeBrokerStartupFailureMarker(agentDir, {
			reason: "x".repeat(600),
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});

		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker?.reason?.length).toBe(512);
		expect(marker?.reason).toBe("x".repeat(512));
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("startup error reconstructed from a marker keeps a validated long-path lock cleanup command", async () => {
	const agentDir = await makeAgentDir();
	try {
		const filePath = path.join(agentDir, "sdk", "l".repeat(210), "sessions.index");
		const lockPath = `${filePath}.lock`;
		const manualCleanupCommand =
			process.platform === "win32"
				? `Remove-Item -LiteralPath '${lockPath.replace(/'/g, "''")}' -Recurse -Force`
				: `rm -rf -- '${lockPath.replace(/'/g, "'\\''")}'`;
		const lockError = new FileLockAcquireError(filePath, lockPath, 3, "dead owner", "acquire_timeout", undefined, {
			outcome: "cleanup_failed",
			message: "permission denied",
			manualCleanupCommand,
		});

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.reason.length).toBeLessThanOrEqual(512);
		expect(marker?.reason.endsWith(manualCleanupCommand)).toBe(true);

		const callerError = new BrokerStartupError({
			exitCode: marker?.exitCode ?? null,
			signal: marker?.signal ?? null,
			reason: brokerStartupFailureReasonForTest(marker),
		});
		expect(callerError.reason).toContain(manualCleanupCommand);
		expect(callerError.message).toContain(manualCleanupCommand);

		const unsafeReason = lockError.message.replace(manualCleanupCommand, `${manualCleanupCommand}; echo unsafe-tail`);
		await writeBrokerStartupFailureMarker(agentDir, {
			reason: unsafeReason,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const unsafeMarker = await readBrokerStartupFailureMarker(agentDir);
		expect(unsafeMarker?.reason).toBe(unsafeReason.slice(0, 512));
		expect(unsafeMarker?.cleanupCommand).toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("overflowing compact lock cleanup reason stores and reconstructs the full validated command", async () => {
	const agentDir = await makeAgentDir();
	try {
		const nestedComponents = Array.from({ length: 4 }, (_, index) => `part-${index}-${"l".repeat(180)}`);
		expect(nestedComponents.every(component => component.length <= 255)).toBe(true);
		const filePath = path.join(agentDir, "sdk", ...nestedComponents, "sessions.index");
		const lockPath = `${filePath}.lock`;
		const manualCleanupCommand =
			process.platform === "win32"
				? `Remove-Item -LiteralPath '${lockPath.replace(/'/g, "''")}' -Recurse -Force`
				: `rm -rf -- '${lockPath.replace(/'/g, "'\\''")}'`;
		const lockError = new FileLockAcquireError(filePath, lockPath, 3, "dead owner", "acquire_timeout", undefined, {
			outcome: "cleanup_failed",
			message: "permission denied",
			manualCleanupCommand,
		});

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.version).toBe(2);
		expect(marker?.reason.length).toBeLessThanOrEqual(512);
		expect((marker?.reason.length ?? 0) + manualCleanupCommand.length).toBeGreaterThan(512);
		expect(marker?.cleanupCommand).toBe(manualCleanupCommand);
		expect(brokerStartupFailureCleanupTargetsLock(marker, lockPath)).toBe(true);

		const reconstructedReason = brokerStartupFailureReasonForTest(marker);
		const callerError = new BrokerStartupError({
			exitCode: marker?.exitCode ?? null,
			signal: marker?.signal ?? null,
			reason: reconstructedReason,
		});
		expect(callerError.reason).toBe(`${marker?.reason}${manualCleanupCommand}`);
		expect(callerError.reason).toContain("no successor has taken it");
		expect(callerError.reason).toContain(manualCleanupCommand);
		expect(callerError.message).toContain(manualCleanupCommand);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("inline compact lock cleanup guidance classifies the exact startup lock after it disappears", async () => {
	const agentDir = await makeAgentDir();
	try {
		const startupLockPath = path.join(agentDir, "sdk", "broker.startup");
		const lockPath = `${startupLockPath}.lock`;
		const manualCleanupCommand =
			process.platform === "win32"
				? `Remove-Item -LiteralPath '${lockPath.replace(/'/g, "''")}' -Recurse -Force`
				: `rm -rf -- '${lockPath.replace(/'/g, "'\\''")}'`;
		const lockError = new FileLockAcquireError(
			startupLockPath,
			lockPath,
			3,
			"dead owner details ".repeat(40),
			"acquire_timeout",
			undefined,
			{
				outcome: "cleanup_failed",
				message: "permission denied",
				manualCleanupCommand,
			},
		);
		expect(lockError.message.length).toBeGreaterThan(512);
		await fs.mkdir(lockPath, { recursive: true });

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.reason.length).toBeLessThanOrEqual(512);
		expect(marker?.reason.endsWith(manualCleanupCommand)).toBe(true);
		expect(marker?.cleanupCommand).toBeUndefined();
		await fs.rm(lockPath, { recursive: true });
		await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });

		// This is the same classification used before ensureBroker's filesystem
		// fallback; it must survive the lock directory disappearing after the child exits.
		expect(brokerStartupFailureCleanupTargetsLock(marker, lockPath)).toBe(true);
		expect(brokerStartupFailureCleanupTargetsLock(marker, `${lockPath}.other`)).toBe(false);
		expect(
			brokerStartupFailureCleanupTargetsLock(
				{ ...marker!, reason: `${marker!.reason}; echo unsafe-tail` },
				lockPath,
			),
		).toBe(false);
		expect(brokerStartupFailureCleanupTargetsLock(undefined, lockPath)).toBe(false);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("startup fence classification recognizes cloud-sync hinted access-denied markers", async () => {
	const agentDir = await makeAgentDir();
	try {
		const startupLockPath = path.join(agentDir, "sdk", "broker.startup");
		const lockPath = `${startupLockPath}.lock`;
		const lockError = new FileLockAcquireError(
			startupLockPath,
			lockPath,
			5,
			"dead owner details ".repeat(40),
			"acquire_timeout",
			undefined,
			undefined,
			"access_denied",
			false,
		);
		expect(lockError.message.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
		expect(lockError.message.length).toBeGreaterThan(512);

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.reason.length).toBeLessThanOrEqual(512);
		expect(brokerStartupFailureIndicatesStartupFenceForTest(marker, startupLockPath)).toBe(true);
		expect(brokerStartupFailureIndicatesStartupFenceForTest(marker, path.join(agentDir, "sdk", "other"))).toBe(false);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("long cloud-sync hinted markers retain the startup fence identity despite reason truncation", async () => {
	const agentDir = await makeAgentDir();
	try {
		const startupLockPath = path.join(agentDir, "sdk", "broker.startup", "f".repeat(330), "fence");
		const lockPath = `${startupLockPath}.lock`;
		const lockError = new FileLockAcquireError(
			startupLockPath,
			lockPath,
			5,
			"dead owner details ".repeat(40),
			"acquire_timeout",
			undefined,
			undefined,
			"access_denied",
			false,
		);
		expect(startupLockPath.length).toBeLessThan(478);
		expect(lockError.message.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
		expect(lockError.message.length).toBeGreaterThan(512);

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
			lockTargetPath: lockError.filePath,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.reason.length).toBe(512);
		expect(marker?.lockTargetPath).toBe(startupLockPath);
		expect(brokerStartupFailureIndicatesStartupFenceForTest(marker, startupLockPath)).toBe(true);
		const reasonOnlyMarker = { ...marker! };
		delete reasonOnlyMarker.lockTargetPath;
		expect(brokerStartupFailureIndicatesStartupFenceForTest(reasonOnlyMarker, startupLockPath)).toBe(false);
		expect(brokerStartupFailureIndicatesStartupFenceForTest(marker, path.join(agentDir, "sdk", "other"))).toBe(false);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("trusted startup-lock-unavailable records keep the cloud-sync hint from the marker unless the holder was live", () => {
	const record: BrokerStartupExitRecord = {
		version: 1,
		mode: "startup",
		reason: "startup-lock-unavailable",
		fenceReason: null,
		fencedForMs: 0,
		uptimeMs: 100,
		pid: process.pid,
		signal: null,
		exitCode: 1,
		timeoutMs: null,
		writtenAt: Date.now(),
		blockingLockPath: "/tmp/gjc-agent/sdk/broker.startup.lock",
	};
	const baseMarker: BrokerStartupFailureMarker = {
		version: 2,
		reason: `${FILE_LOCK_CLOUD_SYNC_HINT}Failed to acquire lock for /tmp/gjc-agent/sdk/broker.startup after 5 attempts: dead owner`,
		exitCode: 1,
		signal: null,
		writtenAt: Date.now(),
		pid: process.pid,
		incarnation: "linux:test",
	};
	const hinted = brokerStartupFailureReasonsForTest(record, baseMarker);
	expect(hinted.reason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
	expect(hinted.detailedReason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
	expect(hinted.detailedReason).toContain("could not acquire required lock");
	const live = brokerStartupFailureReasonsForTest(record, {
		...baseMarker,
		reason:
			"Failed to acquire lock for /tmp/gjc-agent/sdk/broker.startup after 5 attempts: held by live process; a live owner is never displaced",
	});
	expect(live.reason).not.toContain("cloud-synced folder");
	expect(live.detailedReason).not.toContain("cloud-synced folder");
});

test("cloud-sync hinted long access-denied markers keep validated startup lock cleanup guidance", async () => {
	const agentDir = await makeAgentDir();
	try {
		const startupLockPath = path.join(agentDir, "sdk", "broker.startup");
		const lockPath = `${startupLockPath}.lock`;
		const manualCleanupCommand =
			process.platform === "win32"
				? `Remove-Item -LiteralPath '${lockPath.replace(/'/g, "''")}' -Recurse -Force`
				: `rm -rf -- '${lockPath.replace(/'/g, "'\\''")}'`;
		const lockError = new FileLockAcquireError(
			startupLockPath,
			lockPath,
			5,
			"dead owner details ".repeat(40),
			"acquire_timeout",
			undefined,
			{ outcome: "cleanup_failed", message: "permission denied", manualCleanupCommand },
			"access_denied",
			false,
		);
		expect(lockError.message.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
		expect(lockError.message.length).toBeGreaterThan(512);

		await writeBrokerStartupFailureMarker(agentDir, {
			reason: lockError.message,
			exitCode: 1,
			signal: null,
			pid: process.pid,
		});
		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker).toBeDefined();
		expect(marker?.reason.length).toBeLessThanOrEqual(512);
		expect(marker?.reason.endsWith(manualCleanupCommand)).toBe(true);
		expect(marker?.cloudSyncHint).toBe(true);
		expect(brokerStartupFailureCleanupTargetsLock(marker, lockPath)).toBe(true);
		expect(brokerStartupFailureIndicatesStartupFenceForTest(marker, startupLockPath)).toBe(true);
		const reconstructedReason = brokerStartupFailureReasonForTest(marker);
		expect(reconstructedReason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
		expect(reconstructedReason).toContain(manualCleanupCommand);

		const trustedRecord: BrokerStartupExitRecord = {
			version: 1,
			mode: "startup",
			reason: "startup-lock-unavailable",
			fenceReason: null,
			fencedForMs: 0,
			uptimeMs: 100,
			pid: process.pid,
			signal: null,
			exitCode: 1,
			timeoutMs: null,
			writtenAt: Date.now(),
			blockingLockPath: lockPath,
		};
		const restored = brokerStartupFailureReasonsForTest(trustedRecord, marker);
		expect(restored.reason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
		expect(restored.detailedReason.startsWith(FILE_LOCK_CLOUD_SYNC_HINT)).toBe(true);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("read returns undefined when no marker exists", async () => {
	const agentDir = await makeAgentDir();
	try {
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("read returns undefined for a marker file that is not valid JSON", async () => {
	const agentDir = await makeAgentDir();
	try {
		await Bun.write(brokerStartupFailurePath(agentDir), "{not valid json");
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("read returns undefined for a marker with an unsupported version", async () => {
	const agentDir = await makeAgentDir();
	try {
		await Bun.write(
			brokerStartupFailurePath(agentDir),
			JSON.stringify({ version: 2, reason: "old shape", exitCode: 1, signal: null, writtenAt: 123, pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("read rejects truncated or over-bound cleanup command fields", async () => {
	const agentDir = await makeAgentDir();
	try {
		const markerPath = brokerStartupFailurePath(agentDir);
		const marker = {
			version: 2,
			reason:
				"Manual cleanup is appropriate only after independently verifying this exact directory still belongs to the dead owner and no successor has taken it: ",
			exitCode: 1,
			signal: null,
			writtenAt: Date.now(),
			pid: process.pid,
			incarnation: "test-incarnation",
		};
		const prefix = process.platform === "win32" ? "Remove-Item -LiteralPath '" : "rm -rf -- '";
		const suffix = process.platform === "win32" ? "' -Recurse -Force" : "'";

		await Bun.write(markerPath, JSON.stringify({ ...marker, cleanupCommand: `${prefix}truncated` }));
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ ...marker, cleanupCommand: `${prefix}${"x".repeat(66_001)}${suffix}` }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("read returns undefined when a marker field has an invalid type", async () => {
	const agentDir = await makeAgentDir();
	try {
		const markerPath = brokerStartupFailurePath(agentDir);
		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "r", exitCode: "1", signal: null, writtenAt: 123, pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(markerPath, JSON.stringify({ version: 1, exitCode: 1, signal: null, writtenAt: 123, pid: 1 }));
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("clear removes the marker and tolerates an already-absent marker", async () => {
	const agentDir = await makeAgentDir();
	try {
		await writeBrokerStartupFailureMarker(agentDir, { reason: "stale", exitCode: 0, signal: null, pid: process.pid });
		await clearBrokerStartupFailureMarker(agentDir);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await expect(clearBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("BrokerStartupError carries the typed fields and exact message", () => {
	const error = new BrokerStartupError({
		exitCode: 9,
		signal: "SIGKILL",
		reason: "marker reason",
		stderrExcerpt: "bounded stderr",
	});
	expect(error).toBeInstanceOf(Error);
	expect(error.name).toBe("BrokerStartupError");
	expect(error.code).toBe("broker_startup_failed");
	expect(error.exitCode).toBe(9);
	expect(error.signal).toBe("SIGKILL");
	expect(error.reason).toBe("marker reason");
	expect(error.stderrExcerpt).toBe("bounded stderr");
	expect(error.message).toBe(
		"Detached SDK broker exited before discovery (code=9, signal=SIGKILL): marker reason Broker stderr: bounded stderr",
	);

	const withoutExcerpt = new BrokerStartupError({ exitCode: null, signal: null, reason: "bare" });
	expect(withoutExcerpt.stderrExcerpt).toBeUndefined();
	expect(withoutExcerpt.message).toBe("Detached SDK broker exited before discovery (code=null, signal=null): bare");
});

test("write is best-effort when the sdk directory cannot be created", async () => {
	const agentDir = await makeAgentDir();
	try {
		// Turn the agent dir into a regular file so `sdk/` cannot be created beneath it.
		await fs.rm(agentDir, { recursive: true, force: true });
		await Bun.write(agentDir, "not a directory");

		await expect(
			writeBrokerStartupFailureMarker(agentDir, { reason: "boom", exitCode: 1, signal: null, pid: process.pid }),
		).resolves.toBe(false);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("null exitCode and signal round-trip as null, not undefined", async () => {
	const agentDir = await makeAgentDir();
	try {
		await writeBrokerStartupFailureMarker(agentDir, {
			reason: "no exit",
			exitCode: null,
			signal: null,
			pid: process.pid,
		});

		const marker = await readBrokerStartupFailureMarker(agentDir);
		expect(marker?.exitCode).toBeNull();
		expect(marker?.signal).toBeNull();
		expect(marker?.pid).toBe(process.pid);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
test("read returns undefined for an empty reason, a non-string signal, or a missing writtenAt", async () => {
	const agentDir = await makeAgentDir();
	try {
		const markerPath = brokerStartupFailurePath(agentDir);

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "", exitCode: 1, signal: null, writtenAt: 1, pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "r", exitCode: 1, signal: 7, writtenAt: 1, pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(markerPath, JSON.stringify({ version: 1, reason: "r", exitCode: 1, signal: null, pid: 1 }));
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "r", exitCode: 1, signal: null, writtenAt: "now", pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "r", exitCode: 1, signal: null, writtenAt: 1, pid: "1" }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 1, reason: "r", exitCode: 1, signal: null, writtenAt: 1, pid: 0 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();

		await Bun.write(
			markerPath,
			JSON.stringify({ version: 2, reason: "r", exitCode: 1, signal: null, writtenAt: 1, pid: 1 }),
		);
		await expect(readBrokerStartupFailureMarker(agentDir)).resolves.toBeUndefined();
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("ensureBroker surfaces the marker reason as a typed BrokerStartupError", async () => {
	const agentDir = await makeAgentDir();
	try {
		// An unsupported session-index snapshot makes the spawned broker's start()
		// reject, so it writes a startup-failure marker and exits before discovery.
		// The caller must see the marker reason through the typed error.
		await fs.mkdir(path.join(agentDir, "sdk", "sessions"), { recursive: true });
		await Bun.write(path.join(agentDir, "sdk", "sessions", "index.snapshot.json"), JSON.stringify({ version: 99 }));

		const failure = await ensureBroker({ agentDir }).then(
			() => undefined,
			(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
		);
		expect(failure).toBeInstanceOf(BrokerStartupError);
		const typed = failure as BrokerStartupError;
		expect(typed.code).toBe("broker_startup_failed");
		expect(typed.exitCode).toBe(1);
		expect(typed.signal).toBeNull();
		expect(typed.reason).toContain("index.snapshot.json");
		expect(typed.message).toContain("index.snapshot.json");
		expect(typed.stderrExcerpt).toBeDefined();
		expect(typed.stderrExcerpt).toContain("Unsupported SDK state version 99");

		// The per-spawn diagnostic sink must not be retained after the failure.
		const sdkEntries = await fs.readdir(path.join(agentDir, "sdk"));
		expect(sdkEntries.filter(name => name.startsWith("broker-spawn"))).toEqual([]);
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
}, 30_000);
