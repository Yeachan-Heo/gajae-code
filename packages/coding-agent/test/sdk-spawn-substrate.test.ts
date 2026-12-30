import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { nativeProcessBindings } from "@gajae-code/utils/native-process";
import { __setBinaryResolverForTests, __setExecutableIdentityResolverForTests } from "../src/gjc-runtime/psmux-detect";
import type { ManagedTmuxLaunchProof } from "../src/gjc-runtime/tmux-sessions";
import type { SpawnSubstrateLaunchSpec, SpawnSubstrateProof } from "../src/sdk/broker/spawn-authority";
import {
	createSpawnSubstrateProvider,
	type SpawnLifecycleProcess,
	type SpawnSubstrateProviderDependencies,
	signalExactHeadless,
} from "../src/sdk/broker/spawn-substrate";

const temporaryDirectories: string[] = [];

const launchSpec = (cwd = "/repo"): SpawnSubstrateLaunchSpec => ({
	childSessionId: "child-session",
	cwd,
	argv: ["child-command", "--safe"],
	env: { CHILD_SETTING: "enabled" },
});

const managedProof = (overrides: Partial<ManagedTmuxLaunchProof> = {}): ManagedTmuxLaunchProof => ({
	name: "managed-child",
	nativeSessionId: "$42",
	serverPid: 700,
	serverStartTime: "darwin:100",
	ownerGeneration: "owner-generation",
	sessionId: "child-session",
	sessionStateFile: "/repo/.gjc/_session-child-session/runtime/tmux-sessions/managed-child.json",
	pid: 701,
	providerIdentity: '["native-tmux","tmux",null,null]',
	...overrides,
});

const substrateProof = (managed = managedProof()): SpawnSubstrateProof => ({
	substrateKind: "tmux",
	providerIdentity: managed.providerIdentity,
	nativeSessionId: managed.nativeSessionId,
	pid: managed.pid,
	processIncarnation: "darwin:701",
	stateFileProof: {
		sessionName: managed.name,
		sessionId: managed.sessionId,
		sessionStateFile: managed.sessionStateFile,
		ownerGeneration: managed.ownerGeneration,
		serverPid: managed.serverPid,
		serverStartTime: managed.serverStartTime,
	},
});

function managedDependencies(
	overrides: Partial<SpawnSubstrateProviderDependencies> = {},
): SpawnSubstrateProviderDependencies {
	return {
		platform: "darwin",
		selectMultiplexer: () => "tmux",
		launchManaged: () => managedProof(),
		verifyManaged: () => "verified",
		closeManaged: async () => {},
		processIncarnation: () => "darwin:701",
		...overrides,
	};
}

afterEach(async () => {
	await Promise.all(
		temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })),
	);
});

describe("lifecycle owner resolution", () => {
	function fixture() {
		let clock = 0;
		let childrenReads = 0;
		let verifies = 0;
		const incarnations = new Map([
			[701, "darwin:701"],
			[702, "darwin:702"],
		]);
		const child: SpawnLifecycleProcess = {
			pid: 702,
			incarnation: "darwin:702",
			ppid: 701,
			status: () => "running",
			children: () => [],
		};
		const parent: SpawnLifecycleProcess = {
			pid: 701,
			incarnation: "darwin:701",
			ppid: 700,
			status: () => "running",
			children: () => [child],
		};
		const state = {
			child,
			parent,
			incarnations,
			open: (pid: number): SpawnLifecycleProcess | null => (pid === 701 ? parent : pid === 702 ? child : null),
			children: (_read: number): SpawnLifecycleProcess[] => [child],
			onVerify: (_read: number) => {},
			verdict: "verified" as "verified" | "mismatch" | "gone",
			advance: (ms: number) => {
				clock += ms;
			},
			sleeps: [] as number[],
		};
		parent.children = () => state.children(++childrenReads);
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				now: () => clock,
				sleep: async ms => {
					state.sleeps.push(ms);
					clock += ms;
				},
				processIncarnation: pid => incarnations.get(pid),
				openLifecycleProcess: pid => state.open(pid),
				verifyManaged: () => {
					state.onVerify(++verifies);
					return state.verdict;
				},
			}),
		);
		return { state, provider };
	}

	it("waits for positive direct-child evidence and keeps supervisor cleanup proof", async () => {
		const { state, provider } = fixture();
		state.children = read => (read < 3 ? [] : [state.child]);
		const proof = substrateProof();
		expect(await provider.resolveLifecycleOwner(proof, 125)).toEqual({
			ok: true,
			owner: { pid: 702, incarnation: "darwin:702" },
		});
		expect(state.sleeps).toEqual([50, 50]);
		expect(proof.pid).toBe(701);
		expect(proof.processIncarnation).toBe("darwin:701");
	});

	it("treats empty enumeration as inconclusive until the original deadline", async () => {
		const { state, provider } = fixture();
		state.children = () => [];
		expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
			ok: false,
			code: "owner_deadline",
		});
		expect(state.sleeps).toEqual([50, 50, 25]);
	});

	it("rejects ambiguity without filtering an unverifiable second child", async () => {
		const { state, provider } = fixture();
		state.children = () => [state.child, { ...state.child, pid: 703, incarnation: "", status: () => "exited" }];
		expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
			ok: false,
			code: "owner_ambiguous",
		});
	});

	for (const failure of [
		"parent-exit",
		"child-exit",
		"parent-reuse",
		"child-reuse",
		"missing-identity",
		"reparent",
		"provider-drift",
		"disappearance",
		"replacement",
		"late-ambiguity",
		"throw",
	] as const) {
		it(`rejects ${failure} after pinning instead of adopting another child`, async () => {
			const { state, provider } = fixture();
			state.onVerify = read => {
				if (read !== 2) return;
				switch (failure) {
					case "parent-exit":
						state.parent.status = () => "exited";
						break;
					case "child-exit":
						state.child.status = () => "exited";
						break;
					case "parent-reuse":
						state.incarnations.set(701, "replacement");
						break;
					case "child-reuse":
						state.incarnations.set(702, "replacement");
						break;
					case "missing-identity":
						state.incarnations.delete(702);
						break;
					case "reparent":
						Object.defineProperty(state.child, "ppid", { value: 999 });
						break;
					case "provider-drift":
						state.verdict = "mismatch";
						break;
					case "disappearance":
						state.children = () => [];
						break;
					case "replacement":
						state.children = () => [{ ...state.child, pid: 703 }];
						break;
					case "late-ambiguity":
						state.children = () => [state.child, { ...state.child, pid: 703 }];
						break;
					case "throw":
						throw new Error("unavailable process evidence");
				}
			};
			expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
				ok: false,
				code: failure === "late-ambiguity" ? "owner_ambiguous" : "owner_proof_failed",
			});
			expect(state.sleeps).toEqual([]);
		});
	}

	for (const check of [1, 2]) {
		it(`checks the original deadline after awaited provider verification ${check}`, async () => {
			const { state, provider } = fixture();
			state.onVerify = read => {
				if (read === check) state.advance(125);
			};
			expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
				ok: false,
				code: "owner_deadline",
			});
		});
	}

	it("checks expiry after synchronous process observations too", async () => {
		const { state, provider } = fixture();
		state.children = read => {
			if (read === 2) state.advance(125);
			return [state.child];
		};
		expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
			ok: false,
			code: "owner_deadline",
		});
	});

	it("rejects unsupported managed topology", async () => {
		const { provider } = fixture();
		expect(await provider.resolveLifecycleOwner({ ...substrateProof(), substrateKind: "psmux" }, 125)).toEqual({
			ok: false,
			code: "owner_unsupported",
		});
	});

	for (const evidence of ["missing", "reused", "exited", "reparented"] as const) {
		it(`rejects ${evidence} fresh child evidence even when retained getters still match`, async () => {
			const { state, provider } = fixture();
			state.open = pid => {
				if (pid === 701) return state.parent;
				if (evidence === "missing") return null;
				return {
					...state.child,
					incarnation: evidence === "reused" ? "replacement" : state.child.incarnation,
					ppid: evidence === "reparented" ? 999 : 701,
					status: () => (evidence === "exited" ? "exited" : "running"),
				};
			};
			expect(await provider.resolveLifecycleOwner(substrateProof(), 125)).toEqual({
				ok: false,
				code: "owner_proof_failed",
			});
		});
	}

	it("does not begin observation with an expired or invalid deadline", async () => {
		const { state, provider } = fixture();
		state.onVerify = () => {
			throw new Error("must not verify");
		};
		for (const deadline of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(await provider.resolveLifecycleOwner(substrateProof(), deadline)).toEqual({
				ok: false,
				code: "owner_deadline",
			});
		}
	});

	it("reproves headless state and live identity instead of returning a stored tuple", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "spawn-owner-"));
		temporaryDirectories.push(directory);
		let status = "running";
		const reference: SpawnLifecycleProcess = {
			pid: 701,
			incarnation: "linux:701",
			ppid: 1,
			status: () => status,
			children: () => [],
		};
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				platform: "linux",
				selectMultiplexer: () => "none",
				startHeadless: () => ({ pid: 701, terminate() {} }),
				processIncarnation: () => "linux:701",
				now: () => 0,
				openLifecycleProcess: () => reference,
			}),
		);
		const launched = await provider.launch(launchSpec(directory));
		if (!launched.ok) throw new Error("fixture launch failed");
		expect(await provider.resolveLifecycleOwner(launched.proof, 125)).toEqual({
			ok: true,
			owner: { pid: 701, incarnation: "linux:701" },
		});
		status = "exited";
		expect(await provider.resolveLifecycleOwner(launched.proof, 125)).toEqual({
			ok: false,
			code: "owner_proof_failed",
		});
	});
});

describe("Broker spawn substrate provider", () => {
	it("captures the managed provider, native session, server, pid, and owner proof inputs", async () => {
		const provider = createSpawnSubstrateProvider(managedDependencies());
		const result = await provider.launch(launchSpec());
		expect(result).toEqual({
			ok: true,
			proof: substrateProof(),
		});
	});

	it("validates child-specific environment entries while permitting empty values", async () => {
		const provider = createSpawnSubstrateProvider(managedDependencies());
		const accepted = await provider.launch({
			...launchSpec(),
			env: { CHILD_SETTING: "enabled", AWS_PAGER: "", EMPTY_TOO: "" },
		});
		expect(accepted).toEqual({ ok: true, proof: substrateProof() });
		const badName = await provider.launch({ ...launchSpec(), env: { "BAD-NAME": "x" } });
		expect(badName).toMatchObject({ ok: false, code: "substrate_proof_failed" });
		const nulValue = await provider.launch({ ...launchSpec(), env: { OK_NAME: "a\u0000b" } });
		expect(nulValue).toMatchObject({ ok: false, code: "substrate_proof_failed" });
		const atBound = await provider.launch({ ...launchSpec(), env: { OK_NAME: "x".repeat(4096) } });
		expect(atBound).toMatchObject({ ok: true });
		const oversized = await provider.launch({ ...launchSpec(), env: { OK_NAME: "x".repeat(4097) } });
		expect(oversized).toMatchObject({ ok: false, code: "substrate_proof_failed" });
	});

	it("drops unsupported inherited environment entries without weakening child-specific validation", async () => {
		let receivedEnvironment: NodeJS.ProcessEnv | undefined;
		const drops: string[][] = [];
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: (_spec, environment) => {
					receivedEnvironment = environment;
					return managedProof();
				},
				onInheritedEnvironmentDrop: names => drops.push([...names]),
			}),
		);
		const result = await provider.launch({
			...launchSpec(),
			inheritedEnv: {
				FOO_BAR: "retained",
				"FOO-BAR": "dropped",
				"ProgramFiles(x86)": "windows-only",
				TOO_LARGE: "x".repeat(4097),
			},
			env: { CHILD_SETTING: "enabled" },
		});
		expect(result).toEqual({ ok: true, proof: substrateProof() });
		expect(receivedEnvironment).toMatchObject({ FOO_BAR: "retained", CHILD_SETTING: "enabled" });
		expect(receivedEnvironment?.["FOO-BAR"]).toBeUndefined();
		expect(receivedEnvironment?.TOO_LARGE).toBeUndefined();
		expect(receivedEnvironment?.["ProgramFiles(x86)"]).toBeUndefined();
		expect(drops).toEqual([["FOO-BAR", "ProgramFiles(x86)", "TOO_LARGE"]]);
	});

	it("passes filtered inherited values, including PATH, into the managed pane launch with child precedence", async () => {
		const specs: SpawnSubstrateLaunchSpec[] = [];
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: spec => {
					specs.push(spec);
					return managedProof();
				},
				onInheritedEnvironmentDrop: () => {},
			}),
		);
		expect(
			await provider.launch({
				...launchSpec(),
				inheritedEnv: { PATH: "/inherited/bin", HOME: "/home/fixture", "BAD-NAME": "dropped" },
				env: { CHILD_SETTING: "enabled" },
			}),
		).toEqual({ ok: true, proof: substrateProof() });
		expect(specs[0]?.env).toEqual({
			PATH: "/inherited/bin",
			HOME: "/home/fixture",
			CHILD_SETTING: "enabled",
		});
		expect(
			await provider.launch({
				...launchSpec(),
				inheritedEnv: { PATH: "/inherited/bin", HOME: "/home/fixture" },
				env: { PATH: "/child/bin" },
			}),
		).toMatchObject({ ok: true });
		expect(specs[1]?.env).toEqual({ PATH: "/child/bin", HOME: "/home/fixture" });
	});

	it("allows ProgramFiles(x86) only as a bounded inherited Windows entry", async () => {
		const key = "ProgramFiles(x86)";
		const directory = "C:\\Program Files (x86)";
		const environments: NodeJS.ProcessEnv[] = [];
		const drops: string[][] = [];
		const provider = createSpawnSubstrateProvider({
			platform: "win32",
			env: { [key]: directory, "ProgramFiles(x64)": "unsupported" },
			onInheritedEnvironmentDrop: names => drops.push([...names]),
			startHeadless: (_spec, environment) => {
				environments.push(environment);
				throw new Error("stop after capturing the launch environment");
			},
		});
		const spec = { ...launchSpec("C:\\workspace"), env: { CHILD_SETTING: "enabled" } };
		await provider.launch(spec);
		for (const value of ["bad\0value", "x".repeat(4097)]) {
			await provider.launch({ ...spec, inheritedEnv: { [key]: value } });
		}
		expect(await provider.launch({ ...spec, env: { [key]: directory } })).toMatchObject({
			ok: false,
			code: "substrate_proof_failed",
		});
		expect(environments).toEqual([
			{ [key]: directory, CHILD_SETTING: "enabled" },
			{ CHILD_SETTING: "enabled" },
			{ CHILD_SETTING: "enabled" },
		]);
		expect(drops).toEqual([["ProgramFiles(x64)"], [key], [key]]);
	});

	it("launches tmux with the settings that verify and close use, and keeps them out of a headless session", async () => {
		const settings = {
			GJC_TMUX_COMMAND: "/opt/tools/tmux",
			GJC_TMUX_PROFILE: "0",
			GJC_MOUSE: "0",
			TMUX_TMPDIR: "/run/own-tmux",
		};
		const seen: Record<string, NodeJS.ProcessEnv> = {};
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-tmux-settings-"));
		temporaryDirectories.push(cwd);
		let failLaunch = false;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				platform: "linux",
				// The broker read these from the user's own files, so a session does not inherit them.
				env: { ...settings, OWN_FILE_VALUE: "not-inherited" },
				launchManaged: (_spec, environment) => {
					seen.launch = environment;
					if (failLaunch) throw new Error("planned_spawn_failed");
					return managedProof();
				},
				verifyManaged: (_proof, environment) => {
					seen.verify = environment;
					return "verified";
				},
				startHeadless: (_spec, environment) => {
					seen.headless = environment;
					return { pid: 701, terminate: () => {} };
				},
			}),
		);
		const spec = { ...launchSpec(cwd), inheritedEnv: { EXPORTED: "kept" } };
		expect(await provider.launch(spec)).toMatchObject({ ok: true });
		expect(seen.launch).toEqual({ ...settings, EXPORTED: "kept", CHILD_SETTING: "enabled" });
		expect(seen.verify).toEqual(seen.launch!);
		expect(await provider.verify(substrateProof())).toBe("verified");
		expect(seen.verify).toMatchObject(settings);

		failLaunch = true;
		expect(await provider.launch(spec)).toMatchObject({ ok: true, proof: { substrateKind: "headless" } });
		expect(seen.headless).toEqual({ EXPORTED: "kept", CHILD_SETTING: "enabled" });
	});

	it("finds a session on the tmux server it runs in when the settings name another one", async () => {
		let alive = true;
		let own = ["/run/first", "/run/first/default,700,0"];
		const closedOn: Array<string | undefined> = [];
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				env: { TMUX_TMPDIR: "/run/second" },
				verifyManaged: (_proof, environment) =>
					alive && environment.TMUX === "/run/first/default,700,0" ? "verified" : "gone",
				closeManaged: async (_proof, environment) => {
					closedOn.push(environment.TMUX);
					alive = false;
				},
				processIncarnation: () => (alive ? "darwin:701" : undefined),
				isProcessGone: () => !alive,
				paneTmux: () => own,
			}),
		);
		expect(await provider.verify(substrateProof())).toBe("verified");
		expect(await provider.close(substrateProof())).toEqual({ ok: true });
		expect(closedOn).toEqual(["/run/first/default,700,0"]);
		expect(await provider.verify(substrateProof())).toBe("gone");

		// Without that server, a live process still shows that the session has not ended.
		alive = true;
		own = [];
		expect(await provider.verify(substrateProof())).toBe("mismatch");
		expect(await provider.close(substrateProof())).toEqual({ ok: false, code: "substrate_mismatch" });
	});

	it("selects headless on Windows before any multiplexer probe or managed launch so the host stays resolvable", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-windows-"));
		temporaryDirectories.push(cwd);
		let selections = 0;
		let managedLaunches = 0;
		let headlessLaunches = 0;
		let terminated = false;
		const reference: SpawnLifecycleProcess = {
			pid: 701,
			incarnation: "windows:701",
			ppid: 1,
			status: () => "running",
			children: () => [],
		};
		const provider = createSpawnSubstrateProvider({
			platform: "win32",
			selectMultiplexer: () => {
				selections += 1;
				return "tmux";
			},
			launchManaged: () => {
				managedLaunches += 1;
				throw new Error("managed launch must not be attempted on Windows");
			},
			startHeadless: () => {
				headlessLaunches += 1;
				return { pid: 701, terminate: () => (terminated = true) };
			},
			processIncarnation: () => "windows:701",
			isProcessGone: () => false,
			openLifecycleProcess: () => reference,
			now: () => 0,
		});
		const result = await provider.launch({ ...launchSpec(cwd), argv: ["custom-trusted-host", "--serve"] });
		if (!result.ok) throw new Error(`headless launch failed: ${result.message}`);
		expect(result.proof).toMatchObject({ substrateKind: "headless", pid: 701, processIncarnation: "windows:701" });
		expect({ selections, managedLaunches, headlessLaunches, terminated }).toEqual({
			selections: 0,
			managedLaunches: 0,
			headlessLaunches: 1,
			terminated: false,
		});
		expect(await provider.verify(result.proof)).toBe("verified");
		expect(await provider.resolveLifecycleOwner(result.proof, 125)).toEqual({
			ok: true,
			owner: { pid: 701, incarnation: "windows:701" },
		});
	});

	it("never probes a configured psmux through the default Windows selector", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-windows-default-"));
		temporaryDirectories.push(cwd);
		let managedLaunches = 0;
		// An installed, identifiable psmux that the pre-admission selector would pick.
		__setBinaryResolverForTests(candidate => (candidate === "psmux" ? "C:\\psmux\\psmux.exe" : null));
		__setExecutableIdentityResolverForTests(() => "volume:42");
		const which = spyOn(Bun, "which").mockImplementation(command => command);
		const provider = createSpawnSubstrateProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "psmux" },
			launchManaged: () => {
				managedLaunches += 1;
				throw new Error("managed launch must not be attempted on Windows");
			},
			startHeadless: () => ({ pid: 702, terminate() {} }),
			processIncarnation: () => "windows:702",
		});
		let result: Awaited<ReturnType<typeof provider.launch>>;
		try {
			result = await provider.launch(launchSpec(cwd));
		} finally {
			which.mockRestore();
			__setBinaryResolverForTests(null);
			__setExecutableIdentityResolverForTests(null);
		}
		expect(result).toMatchObject({ ok: true, proof: { substrateKind: "headless", pid: 702 } });
		expect(managedLaunches).toBe(0);
	});

	it.each([
		["win32", true],
		["linux", false],
	] as const)("%s headless publication tolerates an unflushable directory handle: %p", async (platform, published) => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `gjc-spawn-${platform}-dirsync-`));
		temporaryDirectories.push(cwd);
		const realOpen = fs.open;
		const directoryOpens: string[] = [];
		const open = spyOn(fs, "open").mockImplementation((async (file, flags, mode) => {
			if (flags === "r") {
				directoryOpens.push(String(file));
				throw Object.assign(new Error("EPERM: directory flush unsupported"), { code: "EPERM" });
			}
			return realOpen(file, flags, mode);
		}) as typeof fs.open);
		let terminated = false;
		let result: Awaited<ReturnType<ReturnType<typeof createSpawnSubstrateProvider>["launch"]>>;
		try {
			const provider = createSpawnSubstrateProvider({
				platform,
				selectMultiplexer: () => "none",
				startHeadless: () => ({ pid: 704, terminate: () => (terminated = true) }),
				processIncarnation: () => `${platform}:704`,
			});
			result = await provider.launch(launchSpec(cwd));
		} finally {
			open.mockRestore();
		}
		if (published) {
			if (!result.ok) throw new Error(`headless publication failed: ${result.message}`);
			const stateFile = result.proof.stateFileProof?.stateFile as string;
			expect(JSON.parse(await Bun.file(stateFile).text())).toMatchObject({
				pid: 704,
				processIncarnation: "win32:704",
			});
			expect({ directoryOpens, terminated }).toEqual({ directoryOpens: [], terminated: false });
		} else {
			expect(result).toEqual({
				ok: false,
				code: "substrate_proof_failed",
				message: "The selected spawn substrate could not be proven exactly.",
				cleanupUnproven: true,
			});
			expect(directoryOpens).toHaveLength(1);
			expect(terminated).toBeTrue();
		}
	});

	it("terminates the Windows headless child when its proof cannot be published", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-windows-unpublished-"));
		temporaryDirectories.push(cwd);
		await Bun.write(path.join(cwd, ".gjc"), "not a directory");
		let terminated = false;
		const provider = createSpawnSubstrateProvider({
			platform: "win32",
			startHeadless: () => ({ pid: 703, terminate: () => (terminated = true) }),
			processIncarnation: () => "windows:703",
		});
		await expect(provider.launch(launchSpec(cwd))).resolves.toEqual({
			ok: false,
			code: "substrate_proof_failed",
			message: "The selected spawn substrate could not be proven exactly.",
			cleanupUnproven: true,
		});
		expect(terminated).toBeTrue();
	});

	it("does not fall back after a managed proof failure without cleanup evidence", async () => {
		let headlessStarted = false;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: () => {
					throw new Error("tag round-trip failed");
				},
				startHeadless: () => {
					headlessStarted = true;
					return { pid: 999, terminate() {} };
				},
			}),
		);
		await expect(provider.launch(launchSpec())).resolves.toEqual({
			ok: false,
			code: "substrate_proof_failed",
			message: "tmux substrate launch failed: tag round-trip failed; tmux substrate cleanup could not be verified",
			cleanupUnproven: true,
		});
		expect(headlessStarted).toBeFalse();
	});

	it("does not fall back after aggregate managed cleanup failure", async () => {
		let headlessStarted = false;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: () => {
					throw new AggregateError(
						[new Error("proof failed"), new Error("cleanup target changed")],
						"gjc_tmux_managed_launch_proof_failed_cleanup_failed",
					);
				},
				startHeadless: () => {
					headlessStarted = true;
					return { pid: 999, terminate() {} };
				},
			}),
		);
		await expect(provider.launch(launchSpec())).resolves.toEqual({
			ok: false,
			code: "substrate_proof_failed",
			message:
				"tmux substrate launch failed: gjc_tmux_managed_launch_proof_failed_cleanup_failed; tmux substrate cleanup failed: gjc_tmux_managed_launch_proof_failed_cleanup_failed",
			cleanupUnproven: true,
		});
		expect(headlessStarted).toBeFalse();
	});

	it("falls back after a managed proof failure only when managed cleanup succeeds", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		temporaryDirectories.push(cwd);
		let headlessStarted = false;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				platform: "linux",
				processIncarnation: pid => (pid === 701 ? undefined : `linux:${pid}`),
				startHeadless: () => {
					headlessStarted = true;
					return { pid: 999, terminate() {} };
				},
			}),
		);
		await expect(provider.launch(launchSpec(cwd))).resolves.toMatchObject({
			ok: true,
			proof: { substrateKind: "headless", pid: 999 },
		});
		expect(headlessStarted).toBeTrue();
	});

	it("does not fall back when managed proof cleanup cannot be verified", async () => {
		let headlessStarted = false;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				processIncarnation: () => undefined,
				closeManaged: async () => {
					throw new Error("managed child remained live");
				},
				startHeadless: () => {
					headlessStarted = true;
					return { pid: 999, terminate() {} };
				},
			}),
		);
		await expect(provider.launch(launchSpec())).resolves.toEqual({
			ok: false,
			code: "substrate_proof_failed",
			message:
				"tmux substrate launch failed: exact substrate proof failed; tmux substrate cleanup failed: managed child remained live",
			cleanupUnproven: true,
		});
		expect(headlessStarted).toBeFalse();
	});

	it("preserves both substrate diagnostics when every substrate fails", async () => {
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: () => {
					throw new Error("planned_spawn_failed: fork failed");
				},
				startHeadless: () => {
					throw new Error("headless unavailable");
				},
			}),
		);
		await expect(provider.launch(launchSpec())).resolves.toEqual({
			ok: false,
			code: "substrate_unavailable",
			message:
				"tmux substrate launch failed: planned_spawn_failed: fork failed; headless substrate failed: No safe spawn substrate is available.",
		});
	});

	it("reports a reused pane PID with a different OS incarnation as a mismatch", async () => {
		const provider = createSpawnSubstrateProvider(
			managedDependencies({ processIncarnation: () => "darwin:replacement" }),
		);
		expect(await provider.verify(substrateProof())).toBe("mismatch");
	});

	it("refuses a close when the exact managed proof no longer matches", async () => {
		let closeCalls = 0;
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				verifyManaged: () => "mismatch",
				closeManaged: async () => {
					closeCalls++;
				},
			}),
		);
		expect(await provider.close(substrateProof())).toEqual({ ok: false, code: "substrate_mismatch" });
		expect(closeCalls).toBe(0);
	});

	it("uses identity-fenced headless only when no safe multiplexer provider exists", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		temporaryDirectories.push(cwd);
		let terminated = false;
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 991, terminate: () => (terminated = true) }),
			processIncarnation: () => "linux:991",
		});
		const result = await provider.launch({
			...launchSpec(cwd),
			argv: ["known-low-entropy-task"],
			env: { SPAWN_CAPABILITY: "transient-capability" },
		});
		expect(result.ok).toBeTrue();
		if (!result.ok) throw new Error("headless provider was not selected");
		expect(result.proof).toMatchObject({
			substrateKind: "headless",
			pid: 991,
			processIncarnation: "linux:991",
		});
		const stateFile = result.proof.stateFileProof?.stateFile;
		expect(typeof stateFile).toBe("string");
		const stateText = await Bun.file(stateFile as string).text();
		expect(stateText).not.toContain("known-low-entropy-task");
		expect(stateText).not.toContain("transient-capability");
		expect(terminated).toBeFalse();
	});

	it("proves an unproved launch absent and returns the exact persisted launch proof", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-cwd-"));
		const launchStateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-launch-state-"));
		temporaryDirectories.push(cwd, launchStateRoot);
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 995, terminate() {} }),
			processIncarnation: () => "linux:995",
			launchStateRoot,
		});
		expect(await provider.recoverLaunch!({ childSessionId: "absent-child", cwd })).toEqual({ kind: "absent" });
		const launched = await provider.launch({ ...launchSpec(cwd), childSessionId: "launched-child" });
		expect(launched.ok).toBeTrue();
		if (!launched.ok) throw new Error("headless substrate did not launch");
		expect(await provider.recoverLaunch!({ childSessionId: "launched-child", cwd })).toEqual({
			kind: "found",
			proof: launched.proof,
		});

		const interrupted = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => {
				throw new Error("launch interrupted before process start");
			},
			processIncarnation: () => "linux:996",
			launchStateRoot,
		});
		const failed = await interrupted.launch({ ...launchSpec(cwd), childSessionId: "pending-child" });
		expect(failed.ok).toBeFalse();
		expect(await interrupted.recoverLaunch!({ childSessionId: "pending-child", cwd })).toEqual({ kind: "absent" });
		const pendingRecoveryDirectory = path.join(
			launchStateRoot,
			"sdk",
			"spawn-launches",
			createHash("sha256").update("pending-child", "utf8").digest("hex"),
		);
		await expect(fs.stat(pendingRecoveryDirectory)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("reclaims only proven pre-dispatch launch markers and keeps ambiguous markers uncertain", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-cwd-"));
		const launchStateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-launch-state-"));
		temporaryDirectories.push(cwd, launchStateRoot);
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			launchStateRoot,
		});
		const writeMarker = async (childSessionId: string, name: string, value: unknown) => {
			const directory = path.join(
				launchStateRoot,
				"sdk",
				"spawn-launches",
				createHash("sha256").update(childSessionId, "utf8").digest("hex"),
			);
			await fs.mkdir(directory, { recursive: true });
			await fs.writeFile(path.join(directory, name), `${JSON.stringify(value)}\n`);
		};

		await writeMarker("pre-dispatch-child", "pending.json", {
			version: 2,
			phase: "pre_dispatch",
			childSessionId: "pre-dispatch-child",
		});
		expect(await provider.recoverLaunch!({ childSessionId: "pre-dispatch-child", cwd })).toEqual({
			kind: "absent",
		});

		await writeMarker("legacy-pending-child", "pending.json", {
			version: 1,
			childSessionId: "legacy-pending-child",
		});
		expect(await provider.recoverLaunch!({ childSessionId: "legacy-pending-child", cwd })).toEqual({
			kind: "uncertain",
		});

		await writeMarker("dispatched-child", "pending.json", {
			version: 2,
			phase: "pre_dispatch",
			childSessionId: "dispatched-child",
		});
		await writeMarker("dispatched-child", "dispatched.json", {
			version: 1,
			childSessionId: "dispatched-child",
		});
		expect(await provider.recoverLaunch!({ childSessionId: "dispatched-child", cwd })).toEqual({
			kind: "uncertain",
		});
	});

	it("recovers a pre-proof headless launch from the child's exact lifecycle identity", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-lifecycle-identity-"));
		const launchStateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-lifecycle-state-"));
		temporaryDirectories.push(cwd, launchStateRoot);
		const childSessionId = "recovered-child";
		let incarnation: string | undefined = "linux:1201";
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			launchStateRoot,
			processIncarnation: pid => (pid === 1201 ? incarnation : undefined),
			isProcessGone: pid => pid === 1201 && incarnation === undefined,
			signalHeadless: () => {
				incarnation = undefined;
				return true;
			},
			sleep: async () => {},
		});
		const recoveryDirectory = path.join(
			launchStateRoot,
			"sdk",
			"spawn-launches",
			createHash("sha256").update(childSessionId, "utf8").digest("hex"),
		);
		await fs.mkdir(recoveryDirectory, { recursive: true });
		await fs.writeFile(
			path.join(recoveryDirectory, "pending.json"),
			`${JSON.stringify({ version: 2, phase: "pre_dispatch", childSessionId })}\n`,
		);
		await fs.writeFile(
			path.join(recoveryDirectory, "dispatched.json"),
			`${JSON.stringify({ version: 1, childSessionId })}\n`,
		);
		expect(await provider.recoverLaunch!({ childSessionId, cwd })).toEqual({ kind: "uncertain" });

		const lifecycleDirectory = path.join(cwd, ".gjc", "state", "sdk");
		await fs.mkdir(lifecycleDirectory, { recursive: true });
		const readyPath = path.join(lifecycleDirectory, `${childSessionId}.lifecycle.ready.json`);
		await fs.writeFile(
			readyPath,
			`${JSON.stringify({ pid: 1201, effectMarker: "effect-identity", incarnation: "linux:1201" })}\n`,
		);
		const recovered = await provider.recoverLaunch!({ childSessionId, cwd });
		expect(recovered).toEqual({
			kind: "found",
			proof: {
				substrateKind: "headless",
				providerIdentity: "lifecycle:1201:linux:1201",
				pid: 1201,
				processIncarnation: "linux:1201",
				stateFileProof: { stateFile: readyPath, childSessionId },
			},
		});
		if (recovered.kind !== "found") throw new Error("expected lifecycle launch proof");
		expect(await provider.verify(recovered.proof)).toBe("verified");
		expect(await provider.close(recovered.proof)).toEqual({ ok: true });
		expect(await provider.verify(recovered.proof)).toBe("gone");
	});

	it("requires a viable managed substrate on Darwin and allows headless elsewhere", () => {
		const unavailable = createSpawnSubstrateProvider({
			platform: "darwin",
			selectMultiplexer: () => "none",
		});
		expect(unavailable.availability?.()).toMatchObject({ ok: false, code: "substrate_unavailable" });
		const available = createSpawnSubstrateProvider({
			platform: "darwin",
			selectMultiplexer: () => "tmux",
		});
		expect(available.availability?.()).toEqual({ ok: true });
		const linux = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
		});
		expect(linux.availability?.()).toEqual({ ok: true });
	});

	it("returns gone only after the durable headless proof matches an absent process", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		temporaryDirectories.push(cwd);
		let live = true;
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 992, terminate() {} }),
			processIncarnation: () => (live ? "linux:992" : undefined),
			isProcessGone: () => true,
		});
		const launched = await provider.launch(launchSpec(cwd));
		expect(launched.ok).toBeTrue();
		if (!launched.ok) throw new Error("headless substrate did not launch");
		live = false;
		expect(await provider.verify(launched.proof)).toBe("gone");
		expect(await provider.close(launched.proof)).toEqual({ ok: false, code: "substrate_gone" });
	});

	it("rejects a Darwin headless launch before dispatch and clears the pending marker", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		const launchStateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-launch-state-"));
		temporaryDirectories.push(cwd, launchStateRoot);
		let starts = 0;
		const provider = createSpawnSubstrateProvider({
			platform: "darwin",
			selectMultiplexer: () => "none",
			startHeadless: () => {
				starts++;
				return { pid: 997, terminate() {} };
			},
			processIncarnation: () => "darwin:997",
			launchStateRoot,
		});
		const result = await provider.launch({ ...launchSpec(cwd), childSessionId: "darwin-headless" });
		expect(result).toMatchObject({ ok: false, code: "substrate_unavailable" });
		expect(starts).toBe(0);
		expect(await provider.recoverLaunch!({ childSessionId: "darwin-headless", cwd })).toEqual({ kind: "absent" });

		const fallback = createSpawnSubstrateProvider({
			platform: "darwin",
			selectMultiplexer: () => "tmux",
			launchManaged: () => {
				throw new Error("planned_spawn_failed");
			},
			startHeadless: () => {
				starts++;
				return { pid: 998, terminate() {} };
			},
			processIncarnation: () => "darwin:998",
		});
		const fallbackResult = await fallback.launch(launchSpec(cwd));
		expect(fallbackResult.ok).toBeFalse();
		expect(starts).toBe(0);
	});

	it("fails closed for a Darwin headless process with no atomic identity-bound signal", async () => {
		const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			const reference = nativeProcessBindings().Process.fromPid(child.pid);
			expect(reference).not.toBeNull();
			expect(signalExactHeadless(child.pid, reference!.incarnation, "darwin", "SIGTERM")).toBe(false);
		} finally {
			child.kill();
			await child.exited;
		}
	});

	it("leaves a SIGTERM-trapping headless incarnation pending until its exit is observed", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		temporaryDirectories.push(cwd);
		let live = true;
		let killTerminates = false;
		const signals: Array<"SIGTERM" | "SIGKILL"> = [];
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 993, terminate() {} }),
			processIncarnation: () => (live ? "linux:993" : undefined),
			isProcessGone: () => !live,
			signalHeadless: (_pid, _incarnation, _platform, signal) => {
				signals.push(signal);
				if (signal === "SIGKILL" && killTerminates) live = false;
				return true;
			},
			sleep: async () => {},
		});
		const launched = await provider.launch(launchSpec(cwd));
		expect(launched.ok).toBeTrue();
		if (!launched.ok) throw new Error("headless substrate did not launch");
		expect(await provider.close(launched.proof)).toEqual({ ok: false, code: "substrate_close_pending" });
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(await provider.verify(launched.proof)).toBe("verified");

		killTerminates = true;
		expect(await provider.close(launched.proof)).toEqual({ ok: true });
		expect(signals).toEqual(["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);
		expect(await provider.verify(launched.proof)).toBe("gone");
	});

	it("accepts a gone headless process when teardown unlinks its proof first", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-substrate-"));
		temporaryDirectories.push(cwd);
		let live = true;
		let stateFile: string | undefined;
		const provider = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 994, terminate() {} }),
			processIncarnation: () => (live ? "linux:994" : undefined),
			isProcessGone: () => !live,
			signalHeadless: () => {
				live = false;
				return true;
			},
			sleep: async () => {
				if (stateFile) await fs.rm(stateFile, { force: true });
			},
		});
		const launched = await provider.launch(launchSpec(cwd));
		expect(launched.ok).toBeTrue();
		if (!launched.ok) throw new Error("headless substrate did not launch");
		const candidateStateFile = launched.proof.stateFileProof?.stateFile;
		stateFile = typeof candidateStateFile === "string" ? candidateStateFile : undefined;
		expect(await provider.close(launched.proof)).toEqual({ ok: true });
	});

	it("closes only the requested exact sibling proof", async () => {
		const first = managedProof();
		const sibling = managedProof({
			name: "managed-sibling",
			nativeSessionId: "$43",
			pid: 702,
			sessionId: "sibling-session",
			ownerGeneration: "sibling-generation",
		});
		const closed: string[] = [];
		const provider = createSpawnSubstrateProvider(
			managedDependencies({
				launchManaged: () => first,
				verifyManaged: proof =>
					proof.name === first.name || proof.name === sibling.name ? "verified" : "mismatch",
				closeManaged: async proof => {
					closed.push(proof.name);
				},
			}),
		);
		expect(await provider.close(substrateProof(first))).toEqual({ ok: true });
		expect(closed).toEqual([first.name]);
		expect(closed).not.toContain(sibling.name);
	});
});
