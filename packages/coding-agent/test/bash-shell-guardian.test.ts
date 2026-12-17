import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Process as NativeProcess } from "@gajae-code/natives";
import {
	authenticateOwnershipRecord,
	brokerEnvironmentMatches,
	createDarwinAncestryTracker,
	decodeDarwinProcessEnvironment,
	extendOwnedDarwinAncestry,
	findSparedSdkBrokerPids,
	findSparedSdkBrokerPidsBounded,
	hasBrokerStartupInjection,
	parseOwnershipRecord,
	retainOwnedProcess,
	sdkBrokerAgentDirFromArgs,
	verifyForeignBrokerLaunch,
} from "../src/exec/bash-shell-guardian";
import { signalOwnedProcessAlone } from "../src/exec/bash-shell-release";
import { brokerLaunchEnvProvenanceArgs } from "../src/sdk/broker/launch-environment-provenance";

type ProcessDouble = { pid: number; incarnation: string; children: () => NativeProcess[] };

/** Typed double for the members of the native Process contract the guardian reads. */
function processDouble(pid: number, incarnation: string, children: () => NativeProcess[] = () => []): NativeProcess {
	const double: ProcessDouble = { pid, incarnation, children };
	return double as unknown as NativeProcess;
}

/** Process lookup over a fixed set of live doubles, standing in for the native table. */
function lookupOf(...live: NativeProcess[]): (pid: number) => NativeProcess | undefined {
	return pid => live.find(processRef => processRef.pid === pid);
}

type Observation = { status: "present" | "absent" | "unknown"; incarnation?: string };

/** Native observation over the same doubles: present with its incarnation, else absent. */
function observeOf(...live: NativeProcess[]): (pid: number) => Observation {
	return pid => {
		const found = live.find(processRef => processRef.pid === pid);
		return found ? { status: "present", incarnation: found.incarnation } : { status: "absent" };
	};
}

/**
 * Tests for bash-shell-guardian ownership tracking and Darwin ancestry tracking.
 */
describe("bash-shell-guardian", () => {
	describe("hasBrokerStartupInjection", () => {
		it("accepts a clean broker environment", () => {
			expect(hasBrokerStartupInjection(["PATH=/usr/bin", "HOME=/Users/me", "TERM=xterm"], "darwin")).toBe(false);
			expect(hasBrokerStartupInjection(["PATH=/usr/bin", "HOME=/root"], "linux")).toBe(false);
		});

		for (const assignment of [
			"DYLD_INSERT_LIBRARIES=/tmp/hook.dylib",
			"DYLD_LIBRARY_PATH=/tmp/lib",
			"DYLD_FRAMEWORK_PATH=/tmp/fw",
			"DYLD_SHARED_CACHE_DIR=/tmp/cache",
			"DYLD_SHARED_REGION=private",
			"BUN_OPTIONS=--preload=/tmp/hook.ts",
			"NODE_OPTIONS=--require=/tmp/hook.js",
		]) {
			it(`rejects ${assignment.slice(0, assignment.indexOf("="))}`, () => {
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment, "HOME=/Users/me"], "darwin")).toBe(true);
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment], "linux")).toBe(true);
			});
		}

		it("rejects LD_PRELOAD and LD_AUDIT on POSIX platforms that honor them", () => {
			for (const assignment of ["LD_PRELOAD=/tmp/hook.so", "LD_AUDIT=/tmp/audit.so"]) {
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment], "darwin")).toBe(false);
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment], "linux")).toBe(true);
			}
		});

		it("accepts benign NODE_OPTIONS and rejects code-loading NODE_OPTIONS", () => {
			for (const platform of ["darwin", "linux"] as const) {
				expect(hasBrokerStartupInjection(["NODE_OPTIONS=--no-warnings", "PATH=/usr/bin"], platform)).toBe(false);
			}
			for (const nodeOptions of [
				"--require /tmp/hook.js",
				"--require=/tmp/hook.js",
				"-r /tmp/hook.js",
				"--import file:///tmp/hook.mjs",
				"--loader /tmp/loader.mjs",
				"--experimental-loader /tmp/loader.mjs",
				"--preload /tmp/hook.ts",
				"--no-warnings --require /tmp/hook.js",
			]) {
				for (const platform of ["darwin", "linux"] as const) {
					expect(hasBrokerStartupInjection([`NODE_OPTIONS=${nodeOptions}`, "PATH=/usr/bin"], platform)).toBe(true);
				}
			}
		});

		it("rejects a code-loading option hidden after a space in NODE_OPTIONS", () => {
			expect(
				hasBrokerStartupInjection(["NODE_OPTIONS=--no-warnings --require /tmp/hook.js", "PATH=/usr/bin"], "darwin"),
			).toBe(true);
		});

		it("rejects any BUN_OPTIONS assignment even with a benign-looking leading option", () => {
			expect(
				hasBrokerStartupInjection(["BUN_OPTIONS=--smol --preload /tmp/hook.ts", "PATH=/usr/bin"], "darwin"),
			).toBe(true);
		});

		it("does not treat a name suffix as an injection variable", () => {
			expect(hasBrokerStartupInjection(["MY_BUN_OPTIONS=x", "XLD_PRELOAD=y"], "darwin")).toBe(false);
		});

		it("does not treat DYLD_PRINT_LIBRARIES (a diagnostic variable) as an injection", () => {
			expect(hasBrokerStartupInjection(["DYLD_PRINT_LIBRARIES=1", "PATH=/usr/bin"], "darwin")).toBe(false);
			expect(hasBrokerStartupInjection(["DYLD_PRINT_LIBRARIES=1", "PATH=/usr/bin"], "linux")).toBe(false);
		});

		it("does not treat injection-like text inside a benign value as an injection", () => {
			for (const platform of ["darwin", "linux"] as const) {
				expect(
					hasBrokerStartupInjection(
						[
							"PATH=/usr/bin",
							"NOTE=DYLD_INSERT_LIBRARIES=/tmp/x BUN_OPTIONS=--preload=/tmp/y NODE_OPTIONS=--require /tmp/hook.js",
							"IGNORED=LD_PRELOAD=/tmp/x",
						],
						platform,
					),
				).toBe(false);
			}
		});

		it("fails closed on malformed environment entries", () => {
			expect(hasBrokerStartupInjection(["PATH=/usr/bin", "MALFORMED"], "darwin")).toBe(true);
			expect(hasBrokerStartupInjection(["=value"], "linux")).toBe(true);
		});

		it("rejects all documented DYLD code-loading variables", () => {
			const dyldVars = [
				"DYLD_INSERT_LIBRARIES",
				"DYLD_LIBRARY_PATH",
				"DYLD_FRAMEWORK_PATH",
				"DYLD_FALLBACK_LIBRARY_PATH",
				"DYLD_FALLBACK_FRAMEWORK_PATH",
				"DYLD_VERSIONED_LIBRARY_PATH",
				"DYLD_VERSIONED_FRAMEWORK_PATH",
				"DYLD_ROOT_PATH",
				"DYLD_IMAGE_SUFFIX",
			];
			for (const varName of dyldVars) {
				const assignment = `${varName}=/tmp/value`;
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment], "darwin")).toBe(true);
				expect(hasBrokerStartupInjection(["PATH=/usr/bin", assignment], "linux")).toBe(true);
			}
		});
	});

	describe("decodeDarwinProcessEnvironment", () => {
		const encode = (argc: number, executable: string, argv: string[], env: string[], applev: string[] = []) => {
			const encoder = new TextEncoder();
			const parts: Uint8Array[] = [];
			const argcBytes = new Uint8Array(4);
			new DataView(argcBytes.buffer).setInt32(0, argc, true);
			parts.push(argcBytes, encoder.encode(`${executable}\0\0\0`));
			for (const arg of argv) parts.push(encoder.encode(`${arg}\0`));
			for (const entry of env) parts.push(encoder.encode(`${entry}\0`));
			if (applev.length > 0) {
				// XNU aligns argv+envp with zero bytes before appending applev.
				parts.push(encoder.encode("\0"));
				for (const entry of applev) parts.push(encoder.encode(`${entry}\0`));
				parts.push(encoder.encode("\0"));
			}
			const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
			let offset = 0;
			for (const part of parts) {
				bytes.set(part, offset);
				offset += part.byteLength;
			}
			return bytes;
		};

		it("decodes structured environment entries without flattening values", () => {
			const env = ["PATH=/usr/bin:/bin", "NOTE=DYLD_INSERT_LIBRARIES=/tmp/x BUN_OPTIONS=--preload=/tmp/y", "EMPTY="];
			const bytes = encode(3, "/opt/gjc", ["/opt/gjc", "sdk", "broker-internal"], env);
			expect(decodeDarwinProcessEnvironment(bytes, 4096)).toEqual(env);
		});

		it("distinguishes envp from XNU applev padded after the environment", () => {
			const env = ["PATH=/usr/bin:/bin", "HOME=/Users/me", "EMPTY="];
			const bytes = encode(5, "/opt/gjc", ["/opt/gjc", "sdk", "broker-internal", "--agent-dir", "/agent"], env, [
				"pfz=0x1234",
				"stack_guard=0x5678",
				"dyld_flags=0x1",
			]);
			expect(decodeDarwinProcessEnvironment(bytes, 4096)).toEqual(env);
			expect(hasBrokerStartupInjection(decodeDarwinProcessEnvironment(bytes, 4096)!, "darwin")).toBe(false);
		});

		it("rejects a malformed applev suffix instead of treating it as clean padding", () => {
			const bytes = encode(1, "/opt/gjc", ["/opt/gjc"], ["PATH=/usr/bin"], ["pfz=0x1"]);
			const malformed = bytes.subarray(0, bytes.byteLength - 2);
			expect(decodeDarwinProcessEnvironment(malformed, 4096)).toBeUndefined();
		});

		it("returns undefined for truncated, malformed, or non-UTF8 buffers", () => {
			const valid = encode(1, "/opt/gjc", ["/opt/gjc"], ["PATH=/usr/bin"]);
			expect(decodeDarwinProcessEnvironment(valid, valid.byteLength)).toBeUndefined();
			expect(decodeDarwinProcessEnvironment(valid.subarray(0, valid.byteLength - 2), 4096)).toBeUndefined();
			const unterminated = encode(1, "/opt/gjc", ["/opt/gjc"], ["PATH=/usr/bin"]);
			unterminated[unterminated.byteLength - 1] = 0x41;
			expect(decodeDarwinProcessEnvironment(unterminated, 4096)).toBeUndefined();
			const badUtf8 = encode(1, "/opt/gjc", ["/opt/gjc"], ["PATH=/usr/bin"]);
			badUtf8[badUtf8.byteLength - "PATH=/usr/bin\0".length + 1] = 0xff;
			expect(decodeDarwinProcessEnvironment(badUtf8, 4096)).toBeUndefined();
		});
	});

	describe("brokerEnvironmentMatches", () => {
		const supported = process.platform === "linux" || process.platform === "darwin";
		async function matchesWithEnv(env: Record<string, string>): Promise<boolean> {
			const child = Bun.spawn(["sleep", "30"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
			try {
				// Give exec a moment so the probe reads sleep's environment, not the pre-exec parent's.
				await Bun.sleep(50);
				return await brokerEnvironmentMatches(child.pid);
			} finally {
				child.kill("SIGKILL");
				await child.exited;
			}
		}

		it.skipIf(!supported)("accepts a process started with a clean environment", async () => {
			expect(await matchesWithEnv({ HOME: "/tmp" })).toBe(true);
		});

		it.skipIf(!supported)("accepts a benign value containing injection-like text", async () => {
			expect(
				await matchesWithEnv({
					GJC_TEST_NOTE:
						"DYLD_INSERT_LIBRARIES=/tmp/x BUN_OPTIONS=--preload=/tmp/y NODE_OPTIONS=--require /tmp/hook.js",
				}),
			).toBe(true);
		});

		it.skipIf(!supported)("accepts DYLD_PRINT_LIBRARIES, a diagnostic-only variable", async () => {
			expect(await matchesWithEnv({ DYLD_PRINT_LIBRARIES: "1" })).toBe(true);
		});

		it.skipIf(!supported)("accepts benign NODE_OPTIONS", async () => {
			expect(await matchesWithEnv({ NODE_OPTIONS: "--no-warnings" })).toBe(true);
		});

		it.skipIf(!supported)("rejects a process started with a code-loading variable", async () => {
			expect(await matchesWithEnv({ DYLD_INSERT_LIBRARIES: "/tmp/hook.dylib" })).toBe(false);
			expect(await matchesWithEnv({ BUN_OPTIONS: "--smol" })).toBe(false);
			expect(await matchesWithEnv({ NODE_OPTIONS: "--require /tmp/hook.js" })).toBe(false);
		});

		it("fails closed for missing, invalid, or unreadable process environments", async () => {
			expect(await brokerEnvironmentMatches(999999)).toBe(false);
			for (const pid of [0, -1, 1.5, Number.NaN]) {
				expect(await brokerEnvironmentMatches(pid)).toBe(false);
			}
		});
	});

	describe("parseOwnershipRecord", () => {
		it("parses valid ownership records", () => {
			const record = parseOwnershipRecord(
				JSON.stringify({
					pid: 1234,
					incarnation: "uuid-abc",
					darwinUniqueId: "9876543210",
					signature: "abcd1234",
				}),
			);
			expect(record).toEqual({
				pid: 1234,
				incarnation: "uuid-abc",
				darwinUniqueId: "9876543210",
				signature: "abcd1234",
			});
		});

		it("parses records without darwinUniqueId (incarnation-only)", () => {
			const record = parseOwnershipRecord(
				JSON.stringify({
					pid: 1234,
					incarnation: "uuid-abc",
					signature: "abcd1234",
				}),
			);
			expect(record).toEqual({
				pid: 1234,
				incarnation: "uuid-abc",
				signature: "abcd1234",
			});
		});

		it("rejects invalid JSON", () => {
			expect(parseOwnershipRecord("not json")).toBeUndefined();
		});

		it("rejects records with missing required fields", () => {
			expect(
				parseOwnershipRecord(
					JSON.stringify({
						pid: 1234,
						// missing incarnation
						signature: "abcd1234",
					}),
				),
			).toBeUndefined();
		});

		it("rejects records with invalid darwinUniqueId (non-numeric)", () => {
			expect(
				parseOwnershipRecord(
					JSON.stringify({
						pid: 1234,
						incarnation: "uuid-abc",
						darwinUniqueId: "not-a-number",
						signature: "abcd1234",
					}),
				),
			).toBeUndefined();
		});
	});

	describe("authenticateOwnershipRecord", () => {
		const token = "ledger-token";
		const sign = (pid: number, incarnation: string, uniqueId: string) =>
			createHmac("sha256", token).update(`${pid}:${incarnation}:${uniqueId}`).digest("hex");

		it("authenticates an incarnation-only record on every platform", () => {
			const line = JSON.stringify({ pid: 1234, incarnation: "uuid-abc", signature: sign(1234, "uuid-abc", "") });
			const authenticated = authenticateOwnershipRecord(line, token);
			expect(authenticated).toBeDefined();
			expect(authenticated?.darwinUniqueId).toBeUndefined();
		});

		it("settles a record whose process is confirmed gone instead of keeping it pending", () => {
			// Spawn and reap a real child so its pid is confirmed absent, not unknown.
			const child = Bun.spawnSync(["true"]);
			const pid = child.pid;
			const line = JSON.stringify({ pid, incarnation: "gone", signature: sign(pid, "gone", "") });
			const authenticated = authenticateOwnershipRecord(line, token);
			expect(authenticated).toBeDefined();
			expect(authenticated?.pending).toBeUndefined();
			expect(authenticated?.processRef).toBeUndefined();
		});

		it("keeps a record pending while its live process cannot be referenced", () => {
			// A live process can deny the authority Process.fromPid needs (so it returns null) while
			// Process.observe still reads it: that proves liveness, not ownership, so it must not settle.
			const line = JSON.stringify({ pid: 4321, incarnation: "live-inc", signature: sign(4321, "live-inc", "") });
			const bindings = (observation: { status: string; incarnation?: string }) =>
				({ fromPid: () => null, observe: () => observation }) as never;
			const samePresent = authenticateOwnershipRecord(
				line,
				token,
				bindings({ status: "present", incarnation: "live-inc" }),
			);
			expect(samePresent?.pending).toBe(true);
			expect(samePresent?.processRef).toBeUndefined();
			// A different incarnation or a confirmed absence proves the recorded process is gone.
			expect(
				authenticateOwnershipRecord(line, token, bindings({ status: "present", incarnation: "replacement" }))
					?.pending,
			).toBeUndefined();
			expect(authenticateOwnershipRecord(line, token, bindings({ status: "absent" }))?.pending).toBeUndefined();
		});

		it("rejects malformed and forged records without loading the native addon", () => {
			// Cleanup must still reject untrusted ledger lines and kill the supervised tree when the
			// addon cannot load, so the binding is resolved only for an authenticated record.
			const nativesId = require.resolve("@gajae-code/natives");
			const previous = require.cache[nativesId];
			const unavailable = new Proxy(
				{},
				{
					get() {
						throw new Error("native addon unavailable");
					},
				},
			);
			require.cache[nativesId] = { id: nativesId, filename: nativesId, loaded: true, exports: unavailable } as never;
			try {
				expect(authenticateOwnershipRecord("not json", token)).toBeUndefined();
				const forged = JSON.stringify({ pid: 1234, incarnation: "uuid-abc", signature: sign(1234, "other", "") });
				expect(authenticateOwnershipRecord(forged, token)).toBeUndefined();
				const line = JSON.stringify({ pid: 1234, incarnation: "uuid-abc", signature: sign(1234, "uuid-abc", "") });
				expect(() => authenticateOwnershipRecord(line, token)).toThrow("native addon unavailable");
			} finally {
				if (previous) require.cache[nativesId] = previous;
				else delete require.cache[nativesId];
			}
		});

		it("binds the Darwin unique id into the signature", () => {
			const signature = sign(1234, "uuid-abc", "");
			const forged = JSON.stringify({ pid: 1234, incarnation: "uuid-abc", darwinUniqueId: "42", signature });
			expect(authenticateOwnershipRecord(forged, token)).toBeUndefined();

			const line = JSON.stringify({
				pid: 1234,
				incarnation: "uuid-abc",
				darwinUniqueId: "42",
				signature: sign(1234, "uuid-abc", "42"),
			});
			expect(authenticateOwnershipRecord(line, token)?.darwinUniqueId).toBe(42n);
		});
	});

	describe("retainOwnedProcess", () => {
		it("retains a process by pid:incarnation key", () => {
			const owned = new Map<string, NativeProcess>();
			const processRef = processDouble(1234, "uuid-abc");
			const result = retainOwnedProcess(owned, processRef);
			expect(result).toBe(true);
			expect(owned.get("1234:uuid-abc")).toBe(processRef);
		});

		it("returns false if process pid matches guardian pid", () => {
			const owned = new Map<string, NativeProcess>();
			const processRef = processDouble(process.pid, "uuid-abc");
			const result = retainOwnedProcess(owned, processRef);
			expect(result).toBe(false);
			expect(owned.size).toBe(0);
		});

		it("allows overwriting process with same key", () => {
			const owned = new Map<string, NativeProcess>();
			const processRef1 = processDouble(1234, "uuid-abc");
			const processRef2 = processDouble(1234, "uuid-abc");
			retainOwnedProcess(owned, processRef1);
			retainOwnedProcess(owned, processRef2);
			expect(owned.size).toBe(1);
			expect(owned.get("1234:uuid-abc")).toBe(processRef2);
		});
	});

	describe("extendOwnedDarwinAncestry", () => {
		it("extends ancestry chain using parent-child relationships", () => {
			const knownUniqueIds = new Set<bigint>([BigInt(100)]);
			const candidates = new Map<number, { uniqueId: bigint; parentUniqueId: bigint }>([
				[1001, { uniqueId: BigInt(101), parentUniqueId: BigInt(100) }],
				[1002, { uniqueId: BigInt(102), parentUniqueId: BigInt(101) }],
				[1003, { uniqueId: BigInt(103), parentUniqueId: BigInt(200) }], // unrelated
			]);
			const added = extendOwnedDarwinAncestry(knownUniqueIds, candidates);
			expect(added).toEqual([1001, 1002]);
			expect(knownUniqueIds).toEqual(new Set([BigInt(100), BigInt(101), BigInt(102)]));
		});

		it("handles empty candidates", () => {
			const knownUniqueIds = new Set<bigint>([BigInt(100)]);
			const candidates = new Map<number, { uniqueId: bigint; parentUniqueId: bigint }>();
			const added = extendOwnedDarwinAncestry(knownUniqueIds, candidates);
			expect(added).toEqual([]);
		});

		it("returns empty array if no candidates match known IDs", () => {
			const knownUniqueIds = new Set<bigint>([BigInt(100)]);
			const candidates = new Map<number, { uniqueId: bigint; parentUniqueId: bigint }>([
				[1001, { uniqueId: BigInt(200), parentUniqueId: BigInt(201) }],
			]);
			const added = extendOwnedDarwinAncestry(knownUniqueIds, candidates);
			expect(added).toEqual([]);
		});
	});

	describe("Darwin ancestry tracker (injected identity and process lookup)", () => {
		const noUniqueIdentity = (): undefined => undefined;

		it("retains incarnation-only records when the unique-id query is denied", () => {
			const processRef = processDouble(12345, "test-incarnation");
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				uniqueIdentity: noUniqueIdentity,
				fromPid: lookupOf(processRef),
				observe: observeOf(processRef),
			});
			if (!tracker) return; // Darwin-only tracker.
			expect(tracker.track(processRef)).toBe(true);
			expect(owned.get("12345:test-incarnation")).toBe(processRef);
			tracker.close();
		});

		it("does not retain a record whose pid was reused after authentication", () => {
			const recorded = processDouble(12345, "recorded");
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				uniqueIdentity: noUniqueIdentity,
				fromPid: lookupOf(processDouble(12345, "replacement")),
				observe: observeOf(processDouble(12345, "replacement")),
			});
			if (!tracker) return;
			expect(tracker.track(recorded)).toBe(true);
			expect(owned.size).toBe(0);
			tracker.close();
		});

		it("keeps a record as an anchor when the post-query lookup is inconclusive", () => {
			const processRef = processDouble(12345, "recorded");
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				// A unique id is returned but cannot be vouched for without a conclusive
				// incarnation check, so it must not be seeded.
				uniqueIdentity: () => ({ uniqueId: 77n, parentUniqueId: 0n }),
				fromPid: () => null,
				observe: () => ({ status: "unknown" }),
			});
			if (!tracker) return;
			expect(tracker.track(processRef)).toBe(true);
			expect(owned.get("12345:recorded")).toBe(processRef);
			tracker.close();
		});

		it("ignores an anchor's child snapshot once the anchor pid was reused", () => {
			const stranger = processDouble(200, "stranger");
			let reused = false;
			// The anchor is live and valid when tracked; its pid is reused while
			// children() takes the snapshot, which therefore lists a stranger's child.
			const anchor = processDouble(100, "anchor", () => {
				reused = true;
				return [stranger];
			});
			const current = (pid: number): NativeProcess =>
				pid === 100 ? (reused ? processDouble(100, "replacement") : anchor) : stranger;
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				uniqueIdentity: () => undefined,
				fromPid: current,
				observe: pid => ({ status: "present", incarnation: current(pid).incarnation }),
			});
			if (!tracker) return;
			expect(tracker.track(anchor)).toBe(true);
			expect(owned.get("100:anchor")).toBe(anchor);
			expect(owned.has("200:stranger")).toBe(false);
			tracker.close();
		});

		it("anchors descendants of an incarnation-only record by their unique ids (#6086)", () => {
			const ids = new Map<number, { uniqueId: bigint; parentUniqueId: bigint }>([
				[101, { uniqueId: 9001n, parentUniqueId: 0n }],
			]);
			const grandchild = processDouble(101, "g");
			let spawned = false;
			const child = processDouble(100, "c", () => (spawned ? [grandchild] : []));
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				uniqueIdentity: pid => ids.get(pid),
				fromPid: lookupOf(child, grandchild),
				observe: observeOf(child, grandchild),
			});
			if (!tracker) return;
			expect(tracker.track(child)).toBe(true);
			expect(owned.has("101:g")).toBe(false);
			// A descendant forked after the ledger record was read is picked up by the
			// next poll, which re-walks the incarnation-only anchor.
			spawned = true;
			tracker.poll();
			expect(owned.get("101:g")).toBe(grandchild);
			tracker.close();
		});

		it("trackGuardian() requires a unique id", () => {
			const processRef = processDouble(12345, "test-incarnation");
			const owned = new Map<string, NativeProcess>();
			const tracker = createDarwinAncestryTracker(owned, {
				uniqueIdentity: noUniqueIdentity,
				fromPid: lookupOf(processRef),
			});
			if (!tracker) return;
			expect(tracker.trackGuardian(processRef)).toBe(false);
			expect(owned.size).toBe(0);
			expect(tracker.trackGuardian(processRef, 999n)).toBe(true);
			expect(owned.get("12345:test-incarnation")).toBe(processRef);
			tracker.close();
		});
	});

	describe("sdkBrokerAgentDirFromArgs", () => {
		const provenanceArg = brokerLaunchEnvProvenanceArgs({
			kind: "filtered",
			dirs: ["/a"],
			modes: { NODE_ENV: "production" },
			declarations: { values: {}, dynamic: [] },
		})[0]!;

		it("reads the agent dir from compiled and source broker launches", () => {
			expect(sdkBrokerAgentDirFromArgs(["/bin/gjc", "sdk", "broker-internal", "--agent-dir", "/a"])).toBe("/a");
			expect(
				sdkBrokerAgentDirFromArgs([
					"bun",
					"--no-env-file",
					"--config=/x/bunfig.toml",
					"/x/cli.ts",
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/b",
				]),
			).toBe("/b");
			expect(
				sdkBrokerAgentDirFromArgs(["/bin/gjc", "sdk", "broker-internal", "--agent-dir", "/a", provenanceArg]),
			).toBe("/a");
			expect(
				sdkBrokerAgentDirFromArgs([
					"bun",
					"--no-env-file",
					"--config=/x/bunfig.toml",
					"/x/cli.ts",
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/b",
					provenanceArg,
				]),
			).toBe("/b");
		});

		it("rejects other sdk commands and malformed broker argv", () => {
			expect(sdkBrokerAgentDirFromArgs(["gjc", "sdk", "broker", "run", "--agent-dir", "/a"])).toBeUndefined();
			expect(
				sdkBrokerAgentDirFromArgs(["gjc", "sdk", "session-host-internal", "--agent-dir", "/a"]),
			).toBeUndefined();
			expect(sdkBrokerAgentDirFromArgs(["gjc", "broker-internal", "--agent-dir", "/a"])).toBeUndefined();
			expect(sdkBrokerAgentDirFromArgs(["gjc", "sdk", "broker-internal", "--agent-dir"])).toBeUndefined();
			expect(sdkBrokerAgentDirFromArgs(["gjc", "sdk", "broker-internal", "--agent-dir", ""])).toBeUndefined();
			expect(
				sdkBrokerAgentDirFromArgs(["gjc", "sdk", "broker-internal", "--agent-dir", "/a", "--extra"]),
			).toBeUndefined();
			expect(
				sdkBrokerAgentDirFromArgs([
					"gjc",
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/a",
					"--launch-env-provenance=not-valid!",
				]),
			).toBeUndefined();
			expect(
				sdkBrokerAgentDirFromArgs(["gjc", "sdk", "broker-internal", "--agent-dir", "/a", provenanceArg, "--extra"]),
			).toBeUndefined();
		});
	});

	describe("findSparedSdkBrokerPids", () => {
		const brokerArgv = (agentDir: string) => ["/bin/gjc", "sdk", "broker-internal", "--agent-dir", agentDir];
		const launchDeps = {
			expectedBrokerArgv: brokerArgv,
			executableMatches: () => true,
			environMatches: async () => true,
		};
		const owned = (pid: number, incarnation: string, args: string[] | (() => string[])) => ({
			pid,
			incarnation,
			args: typeof args === "function" ? args : () => args,
		});

		it("spares the published broker and its lineage, and nothing else", async () => {
			const spared = await findSparedSdkBrokerPids(
				[owned(10, "b", brokerArgv("/agent")), owned(20, "x", ["python3", "-c", "sleep"])],
				{
					readDiscovery: async dir => (dir === "/agent" ? { pid: 10, incarnation: "b" } : null),
					...launchDeps,
					lineage: pid => (pid === 10 ? new Set([10, 11, 12]) : undefined),
					incarnationOf: pid => (pid === 10 ? "b" : undefined),
				},
			);
			expect([...spared].sort()).toEqual([10, 11, 12]);
		});

		it("spares an own broker launch that appends a validated provenance argument", async () => {
			const provenanceArg = brokerLaunchEnvProvenanceArgs({
				kind: "filtered",
				dirs: ["/agent"],
				modes: { NODE_ENV: "production" },
				declarations: { values: {}, dynamic: [] },
			})[0]!;
			const checks: Array<[number, string, string]> = [];
			const spared = await findSparedSdkBrokerPids([owned(10, "b", [...brokerArgv("/agent"), provenanceArg])], {
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
				expectedBrokerArgv: brokerArgv,
				executableMatches: (pid, incarnation, command) => {
					checks.push([pid, incarnation, command]);
					return true;
				},
				environMatches: async () => true,
			});
			expect([...spared]).toEqual([10]);
			expect(checks).toEqual([[10, "b", "/bin/gjc"]]);
			expect(
				(
					await findSparedSdkBrokerPids([owned(10, "b", [...brokerArgv("/agent"), provenanceArg, "--extra"])], {
						readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
						lineage: () => new Set([10]),
						incarnationOf: () => "b",
						expectedBrokerArgv: brokerArgv,
						executableMatches: () => true,
						environMatches: async () => true,
					})
				).size,
			).toBe(0);
		});

		for (const { name, expected, forged } of [
			{
				name: "an unrelated executable",
				expected: ["/bin/gjc", "sdk", "broker-internal"],
				forged: ["/usr/bin/python3", "x.py", "sdk", "broker-internal"],
			},
			{
				name: "a different Bun script",
				expected: [
					process.execPath,
					"--no-env-file",
					"--config=/repo/bunfig.toml",
					"/repo/cli.ts",
					"sdk",
					"broker-internal",
				],
				forged: [process.execPath, "/tmp/evil.ts", "sdk", "broker-internal"],
			},
		]) {
			it(`rejects ${name} even when it publishes a matching discovery record`, async () => {
				const deps = {
					readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
					lineage: () => new Set([10, 11]),
					incarnationOf: () => "b",
					expectedBrokerArgv: (dir: string) => [...expected, "--agent-dir", dir],
					executableMatches: () => true,
					environMatches: async () => true,
				};
				const spared = await findSparedSdkBrokerPids([owned(10, "b", [...forged, "--agent-dir", "/agent"])], deps);
				expect([...spared]).toEqual([]);
			});
		}

		it("spares an exact source-mode broker launch only with matching executable identity", async () => {
			const dir = "/agent with spaces";
			const expected = [
				process.execPath,
				"--no-env-file",
				"--config=/repo/bunfig.toml",
				"/repo/cli.ts",
				"sdk",
				"broker-internal",
				"--agent-dir",
				dir,
			];
			const calls: Array<[number, string, string]> = [];
			const spared = await findSparedSdkBrokerPids([owned(10, "b", expected)], {
				expectedBrokerArgv: agentDir => (agentDir === dir ? expected : undefined),
				executableMatches: (pid, incarnation, command) => {
					calls.push([pid, incarnation, command]);
					return true;
				},
				environMatches: async () => true,
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10, 11]),
				incarnationOf: () => "b",
			});
			expect([...spared].sort()).toEqual([10, 11]);
			expect(calls).toEqual([[10, "b", process.execPath]]);
		});

		it("rejects altered source-mode launch options, command, or CLI path", async () => {
			const expected = [
				process.execPath,
				"--no-env-file",
				"--config=/repo/bunfig.toml",
				"/repo/cli.ts",
				"sdk",
				"broker-internal",
				"--agent-dir",
				"/agent",
			];
			const deps = {
				expectedBrokerArgv: () => expected,
				executableMatches: () => true,
				environMatches: async () => true,
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10, 11]),
				incarnationOf: () => "b",
			};
			for (const [index, replacement] of [
				[0, "/bin/other-bun"],
				[1, "--env-file=evil"],
				[2, "--config=/tmp/evil.toml"],
				[3, "/tmp/evil.ts"],
			] as const) {
				const forged = [...expected];
				forged[index] = replacement;
				expect((await findSparedSdkBrokerPids([owned(10, "b", forged)], deps)).size).toBe(0);
			}
		});

		it("spares a verified cross-install broker whose clients can reuse it", async () => {
			const sourceRoot = "/opt/other/packages/coding-agent/src";
			const foreignArgvs = [
				["/opt/other/gjc", "sdk", "broker-internal", "--agent-dir", "/agent"],
				[
					"/opt/other/bin/bun",
					"--no-env-file",
					`--config=${sourceRoot}/sdk/broker/internal-source.bunfig.toml`,
					`${sourceRoot}/cli.ts`,
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/agent",
				],
			];
			for (const foreign of foreignArgvs) {
				const provenanceChecks: string[] = [];
				const spared = await findSparedSdkBrokerPids([owned(10, "b", foreign)], {
					expectedBrokerArgv: brokerArgv,
					executableMatches: (_pid, _incarnation, command) => command === foreign[0],
					environMatches: async () => true,
					expectedPackageGeneration: "1.2.3",
					runtimeImagePresent: async file => file === foreign[0],
					foreignBrokerProvenance: async (shape, generation) => {
						provenanceChecks.push(`${shape.kind}:${generation}`);
						return true;
					},
					readDiscovery: async () => ({
						pid: 10,
						incarnation: "b",
						packageGeneration: "1.2.3",
						runtime: foreign[0],
					}),
					lineage: () => new Set([10, 11]),
					incarnationOf: () => "b",
				});
				expect([...spared].sort()).toEqual([10, 11]);
				expect(provenanceChecks).toEqual([`${foreign[0] === "/opt/other/gjc" ? "compiled" : "source"}:1.2.3`]);
			}
		});

		it("reaps a foreign-install broker unless generation, runtime, identity, and provenance verify", async () => {
			const foreign = ["/opt/other/gjc", "sdk", "broker-internal", "--agent-dir", "/agent"];
			const base = {
				pid: 10,
				incarnation: "b",
				packageGeneration: "1.2.3",
				runtime: "/opt/other/gjc",
			};
			const baseDeps = {
				expectedBrokerArgv: brokerArgv,
				executableMatches: () => true,
				environMatches: async () => true,
				expectedPackageGeneration: "1.2.3",
				runtimeImagePresent: async () => true,
				foreignBrokerProvenance: async () => true,
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
			};
			for (const [name, deps] of [
				["package generation mismatch", { readDiscovery: async () => ({ ...base, packageGeneration: "9.9.9" }) }],
				["missing package generation", { readDiscovery: async () => ({ ...base, packageGeneration: undefined }) }],
				["runtime image absent", { runtimeImagePresent: async () => false, readDiscovery: async () => base }],
				["executable mismatch", { executableMatches: () => false, readDiscovery: async () => base }],
				[
					"argv executable differs from runtime",
					{ readDiscovery: async () => ({ ...base, runtime: "/opt/other/other-gjc" }) },
				],
				["non-absolute runtime", { readDiscovery: async () => ({ ...base, runtime: "other/gjc" }) }],
				["discovery incarnation mismatch", { readDiscovery: async () => ({ ...base, incarnation: "other" }) }],
				["missing provenance dependency", { foreignBrokerProvenance: undefined, readDiscovery: async () => base }],
				["provenance rejected", { foreignBrokerProvenance: async () => false, readDiscovery: async () => base }],
				["local generation unavailable", { expectedPackageGeneration: undefined, readDiscovery: async () => base }],
			] as const) {
				const spared = await findSparedSdkBrokerPids([owned(10, "b", foreign)], { ...baseDeps, ...deps });
				expect(spared.size, name).toBe(0);
			}
		});

		it("spares a verified legacy foreign broker whose discovery has no runtime image", async () => {
			const foreign = ["/opt/other/gjc", "sdk", "broker-internal", "--agent-dir", "/agent"];
			const checks: string[] = [];
			const spared = await findSparedSdkBrokerPids([owned(10, "b", foreign)], {
				expectedBrokerArgv: brokerArgv,
				executableMatches: (_pid, _incarnation, command) => {
					checks.push(`exe:${command}`);
					return command === "/opt/other/gjc";
				},
				environMatches: async () => true,
				expectedPackageGeneration: "1.2.3",
				runtimeImagePresent: async file => {
					checks.push(`image:${file}`);
					return file === "/opt/other/gjc";
				},
				foreignBrokerProvenance: async () => {
					checks.push("provenance");
					return true;
				},
				readDiscovery: async () => ({ pid: 10, incarnation: "b", packageGeneration: "1.2.3" }),
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
			});
			expect([...spared]).toEqual([10]);
			expect(checks).toEqual(["image:/opt/other/gjc", "exe:/opt/other/gjc", "provenance"]);
		});

		describe("verifyForeignBrokerLaunch", () => {
			const generation = "1.2.3";
			async function sourceInstall(root: string): Promise<string[]> {
				const sourceRoot = path.join(root, "src");
				const brokerDir = path.join(sourceRoot, "sdk", "broker");
				await fs.mkdir(brokerDir, { recursive: true });
				await Bun.write(
					path.join(root, "package.json"),
					JSON.stringify({ name: "@gajae-code/coding-agent", version: generation }),
				);
				await Bun.write(path.join(sourceRoot, "cli.ts"), "console.log('gjc');\n");
				const config = path.join(brokerDir, "internal-source.bunfig.toml");
				await Bun.write(config, "# config\n");
				await Bun.write(
					path.join(brokerDir, "internal-source-marker-2178.txt"),
					"gjc-sdk-broker-internal-source-marker-2178\n",
				);
				return [
					process.execPath,
					"--no-env-file",
					`--config=${config}`,
					path.join(sourceRoot, "cli.ts"),
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/agent",
				];
			}

			it("verifies contained source assets and rejects mismatched or missing assets", async () => {
				const root = await fs.mkdtemp(path.join(import.meta.dir, "../.tmp-foreign-source-"));
				try {
					const argv = await sourceInstall(root);
					const shape = {
						kind: "source" as const,
						executable: argv[0]!,
						config: argv[2]!.slice("--config=".length),
						cli: argv[3]!,
						agentDir: "/agent",
					};
					expect(await verifyForeignBrokerLaunch(shape, generation)).toBe(true);
					expect(await verifyForeignBrokerLaunch(shape, "9.9.9")).toBe(false);
					await Bun.write(path.join(root, "package.json"), JSON.stringify({ name: "other", version: generation }));
					expect(await verifyForeignBrokerLaunch(shape, generation)).toBe(false);
					await Bun.write(
						path.join(root, "package.json"),
						JSON.stringify({ name: "@gajae-code/coding-agent", version: generation }),
					);
					await Bun.write(path.join(root, "src", "sdk", "broker", "internal-source-marker-2178.txt"), "wrong\n");
					expect(await verifyForeignBrokerLaunch(shape, generation)).toBe(false);
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			});

			it("verifies compiled binaries by their embedded product marker", async () => {
				const root = await fs.mkdtemp(path.join(import.meta.dir, "../.tmp-foreign-compiled-"));
				try {
					const binary = path.join(root, "gjc");
					await Bun.write(binary, "not a real binary\n");
					const shape = { kind: "compiled" as const, executable: binary, agentDir: "/agent" };
					expect(await verifyForeignBrokerLaunch(shape, generation)).toBe(false);
					await Bun.write(binary, "prefix\ngjc-sdk-broker-internal-source-marker-2178\nsuffix\n");
					expect(await verifyForeignBrokerLaunch(shape, generation)).toBe(true);
					expect(await verifyForeignBrokerLaunch(shape, "")).toBe(false);
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			});
		});

		it("rejects forged launch shapes and non-broker argv tails", async () => {
			const sourceRoot = "/opt/other/packages/coding-agent/src";
			const forgedArgvs = [
				["/usr/bin/python3", "x.py", "sdk", "broker-internal", "--agent-dir", "/agent"],
				[
					"/opt/gjc/bin/gjc",
					"--env-file=evil",
					`--config=${sourceRoot}/sdk/broker/internal-source.bunfig.toml`,
					`${sourceRoot}/cli.ts`,
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/agent",
				],
				[
					"/opt/gjc/bin/gjc",
					"--no-env-file",
					"--config=/tmp/evil.toml",
					`${sourceRoot}/cli.ts`,
					"sdk",
					"broker-internal",
					"--agent-dir",
					"/agent",
				],
			];
			const deps = {
				...launchDeps,
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
			};
			for (const argv of forgedArgvs) {
				expect((await findSparedSdkBrokerPids([owned(10, "b", argv)], deps)).size).toBe(0);
			}
		});

		it("rejects a copied full argv when the executable identity does not match", async () => {
			const calls: Array<[number, string, string]> = [];
			const spared = await findSparedSdkBrokerPids([owned(10, "b", brokerArgv("/agent"))], {
				...launchDeps,
				executableMatches: (pid, incarnation, command) => {
					calls.push([pid, incarnation, command]);
					return false;
				},
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10, 11]),
				incarnationOf: () => "b",
			});
			expect([...spared]).toEqual([]);
			expect(calls).toEqual([[10, "b", "/bin/gjc"]]);
		});

		it("spares nothing when the expected launch cannot be resolved", async () => {
			for (const expected of [undefined, []]) {
				const spared = await findSparedSdkBrokerPids([owned(10, "b", brokerArgv("/agent"))], {
					...launchDeps,
					expectedBrokerArgv: () => expected,
					readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
					lineage: () => new Set([10, 11]),
					incarnationOf: () => "b",
				});
				expect(spared.size).toBe(0);
			}
		});

		it("kills a broker-shaped process whose identity does not match the discovery record", async () => {
			const deps = {
				lineage: (pid: number) => new Set([pid]),
				expectedBrokerArgv: brokerArgv,
				executableMatches: () => true,
				environMatches: async () => true,
				incarnationOf: () => "b",
			};
			// A reused pid: same pid, different incarnation.
			expect(
				(
					await findSparedSdkBrokerPids([owned(10, "stale", brokerArgv("/agent"))], {
						...deps,
						readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
					})
				).size,
			).toBe(0);
			// A second broker for the same agent dir that lost the publication race.
			expect(
				(
					await findSparedSdkBrokerPids([owned(30, "b", brokerArgv("/agent"))], {
						...deps,
						readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
					})
				).size,
			).toBe(0);
			// Nothing published, or the discovery read fails.
			for (const readDiscovery of [async () => null, async () => Promise.reject(new Error("unsupported state"))]) {
				expect(
					(await findSparedSdkBrokerPids([owned(10, "b", brokerArgv("/agent"))], { ...deps, readDiscovery })).size,
				).toBe(0);
			}
		});

		it("does not spare a broker that changed incarnation during the lineage walk", async () => {
			const spared = await findSparedSdkBrokerPids([owned(10, "b", brokerArgv("/agent"))], {
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				...launchDeps,
				lineage: () => new Set([10, 11]),
				incarnationOf: () => "replacement",
			});
			expect(spared.size).toBe(0);
		});

		it("still spares the broker itself when its lineage cannot be read", async () => {
			const spared = await findSparedSdkBrokerPids([owned(10, "b", brokerArgv("/agent"))], {
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				...launchDeps,
				lineage: () => undefined,
				incarnationOf: () => "b",
			});
			expect([...spared]).toEqual([10]);
		});

		it("skips processes whose argv cannot be read", async () => {
			const spared = await findSparedSdkBrokerPids(
				[
					owned(10, "b", () => {
						throw new Error("EPERM");
					}),
				],
				{
					readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
					...launchDeps,
					lineage: () => new Set([10]),
					incarnationOf: () => "b",
				},
			);
			expect(spared.size).toBe(0);
		});

		it("does not spare a broker when environment contains preload", async () => {
			const dir = "/agent";
			const expected = [process.execPath, "/repo/cli.ts", "sdk", "broker-internal", "--agent-dir", dir];
			const spared = await findSparedSdkBrokerPids([owned(10, "b", expected)], {
				expectedBrokerArgv: agentDir => (agentDir === dir ? expected : undefined),
				executableMatches: () => true,
				environMatches: async () => false, // Simulates broker with preload or DYLD_INSERT_LIBRARIES
				readDiscovery: async () => ({ pid: 10, incarnation: "b" }),
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
			});
			expect([...spared]).toEqual([]);
		});
	});

	describe("findSparedSdkBrokerPidsBounded", () => {
		const broker = {
			pid: 10,
			incarnation: "b",
			args: () => ["/bin/gjc", "sdk", "broker-internal", "--agent-dir", "/agent"],
		};
		const published = async () => ({ pid: 10, incarnation: "b" });
		const launchDeps = {
			expectedBrokerArgv: (dir: string) => ["/bin/gjc", "sdk", "broker-internal", "--agent-dir", dir],
			executableMatches: () => true,
			environMatches: async () => true,
		};

		it("spares the published broker when the lookup completes in time", async () => {
			const spared = await findSparedSdkBrokerPidsBounded([broker], {
				readDiscovery: published,
				...launchDeps,
				lineage: () => new Set([10, 11]),
				incarnationOf: () => "b",
			});
			expect([...spared].sort()).toEqual([10, 11]);
		});

		for (const failingCheck of ["expectedBrokerArgv", "executableMatches", "environMatches"] as const) {
			it(`spares nothing when ${failingCheck} throws after an earlier broker matched`, async () => {
				const second = { ...broker, pid: 20, args: () => launchDeps.expectedBrokerArgv("/other") };
				const spared = await findSparedSdkBrokerPidsBounded([broker, second], {
					readDiscovery: async dir => ({ pid: dir === "/agent" ? 10 : 20, incarnation: "b" }),
					expectedBrokerArgv: dir => {
						if (dir === "/other" && failingCheck === "expectedBrokerArgv") throw new Error("unavailable");
						return launchDeps.expectedBrokerArgv(dir);
					},
					executableMatches: pid => {
						if (pid === 20 && failingCheck === "executableMatches") throw new Error("unavailable");
						return true;
					},
					environMatches: async pid => {
						if (pid === 20 && failingCheck === "environMatches") throw new Error("unavailable");
						return true;
					},
					lineage: pid => new Set([pid]),
					incarnationOf: () => "b",
				});
				expect(spared.size).toBe(0);
			});
		}

		it("spares nothing when the lineage walk throws", async () => {
			const spared = await findSparedSdkBrokerPidsBounded([broker], {
				readDiscovery: published,
				...launchDeps,
				lineage: () => {
					throw new Error("proc_listallpids failed");
				},
				incarnationOf: () => "b",
			});
			expect(spared.size).toBe(0);
		});

		it("spares nothing when the discovery read throws synchronously", async () => {
			const spared = await findSparedSdkBrokerPidsBounded([broker], {
				...launchDeps,
				readDiscovery: () => {
					throw new Error("sync failure");
				},
				lineage: () => new Set([10]),
				incarnationOf: () => "b",
			});
			expect(spared.size).toBe(0);
		});

		it("spares nothing when the discovery read stalls past the timeout", async () => {
			const started = Date.now();
			const spared = await findSparedSdkBrokerPidsBounded(
				[broker],
				{
					readDiscovery: () => new Promise(() => {}),
					...launchDeps,
					lineage: () => new Set([10]),
					incarnationOf: () => "b",
				},
				50,
			);
			expect(spared.size).toBe(0);
			expect(Date.now() - started).toBeLessThan(1_000);
		});
	});

	describe("signalOwnedProcessAlone", () => {
		const ownedRef = (signalRoot: () => boolean) => ({ pid: 10, incarnation: "b", signalRoot });

		it("uses the identity-bound native signal when the platform delivers it", () => {
			const kills: number[] = [];
			const delivered = signalOwnedProcessAlone(
				ownedRef(() => true),
				{
					incarnationOf: () => {
						throw new Error("must not re-read identity");
					},
					killPid: pid => kills.push(pid),
				},
			);
			expect(delivered).toBe(true);
			expect(kills).toEqual([]);
		});

		it("falls back to a raw kill only while the recorded incarnation still holds", () => {
			const kills: Array<[number, string]> = [];
			const deps = { killPid: (pid: number, signal: string) => kills.push([pid, signal]) };
			expect(
				signalOwnedProcessAlone(
					ownedRef(() => false),
					{ ...deps, incarnationOf: () => "b" },
				),
			).toBe(true);
			expect(kills).toEqual([[10, "SIGKILL"]]);

			expect(
				signalOwnedProcessAlone(
					ownedRef(() => false),
					{ ...deps, incarnationOf: () => "reused" },
				),
			).toBe(false);
			expect(
				signalOwnedProcessAlone(
					ownedRef(() => false),
					{ ...deps, incarnationOf: () => undefined },
				),
			).toBe(false);
			expect(kills).toHaveLength(1);
		});

		it("treats a throwing native signal as unsupported and a failed raw kill as undelivered", () => {
			const throwing = ownedRef(() => {
				throw new Error("unsupported");
			});
			let attempts = 0;
			const delivered = signalOwnedProcessAlone(throwing, {
				incarnationOf: () => "b",
				killPid: () => {
					attempts += 1;
					throw new Error("ESRCH");
				},
			});
			expect(delivered).toBe(false);
			expect(attempts).toBe(1);
		});

		it.skipIf(process.platform !== "darwin")(
			"kills a real owned process and spares one whose recorded incarnation no longer matches",
			async () => {
				const { Process } = await import("@gajae-code/natives");
				const deps = {
					incarnationOf: (pid: number) => Process.fromPid(pid)?.incarnation,
					killPid: (pid: number, signal: NodeJS.Signals) => process.kill(pid, signal),
				};
				const survivor = Bun.spawn(["sleep", "30"]);
				const victim = Bun.spawn(["sleep", "30"]);
				try {
					const survivorRef = Process.fromPid(survivor.pid);
					const victimRef = Process.fromPid(victim.pid);
					if (!survivorRef || !victimRef) throw new Error("process refs unavailable");
					const stale = {
						pid: survivorRef.pid,
						incarnation: "darwin:0:0",
						signalRoot: (signal: number) => survivorRef.signalRoot(signal),
					};
					expect(signalOwnedProcessAlone(stale, deps)).toBe(false);
					expect(signalOwnedProcessAlone(victimRef, deps)).toBe(true);
					expect(await victim.exited).not.toBe(0);
					expect(victim.signalCode).toBe("SIGKILL");
					expect(survivor.exitCode).toBeNull();
					expect(survivor.killed).toBe(false);
				} finally {
					survivor.kill("SIGKILL");
					victim.kill("SIGKILL");
				}
			},
		);
	});
});
