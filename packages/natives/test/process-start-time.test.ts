import { describe, expect, test } from "bun:test";
import { hostMachineUuid, Process } from "../native/index.js";

describe("Process native UTC start time", () => {
	test("returns null for invalid or non-existent PIDs on every platform", () => {
		for (const invalidPid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x7fff_ffff - 1000]) {
			expect(Process.startTimeUtcMs(invalidPid)).toBeNull();
			expect(Process.startTimeUtcLstart(invalidPid)).toBeNull();
		}
	});

	test.if(process.platform === "darwin")("matches TZ=UTC LC_ALL=C ps -o lstart= byte-for-byte on macOS", () => {
		const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(process.pid)], {
			stdout: "pipe",
			stderr: "ignore",
			env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C", TZ: "UTC" },
		});
		expect(ps.exitCode).toBe(0);
		const psLstart = new TextDecoder().decode(ps.stdout).trim();
		const psMs = Date.parse(`${psLstart} GMT`);

		const nativeLstart = Process.startTimeUtcLstart(process.pid);
		const nativeMs = Process.startTimeUtcMs(process.pid);

		expect(nativeLstart).toBe(psLstart);
		expect(nativeMs).toBe(psMs);
	});

	test.if(process.platform === "darwin")("hostMachineUuid matches ioreg IOPlatformUUID byte-for-byte on macOS", () => {
		const ioreg = Bun.spawnSync(["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], {
			stdout: "pipe",
			stderr: "ignore",
		});
		expect(ioreg.exitCode).toBe(0);
		const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(new TextDecoder().decode(ioreg.stdout));
		expect(match?.[1]).toBeTruthy();
		expect(hostMachineUuid()).toBe(match![1]!.toLowerCase());
	});
});
