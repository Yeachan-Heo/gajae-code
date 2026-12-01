import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	ACP_CORE_V1_CASE_IDS,
	ACPX_GIT_HEAD,
	ACPX_VERSION,
	AGENT_HOME_ENV,
	agentDirProcesses,
	type RunnerOptions,
	runAcpConformance,
	type UpstreamReport,
} from "../scripts/run-acp-conformance";

const successfulReport = (): UpstreamReport => ({
	profileId: "acp-core-v1",
	results: ACP_CORE_V1_CASE_IDS.map(id => ({ id, passed: true })),
});

function options(report: unknown): Parameters<typeof runAcpConformance>[0] {
	return {
		agentCommand: "bun agent.ts",
		reportPath: "/tmp/report.json",
		fetchMetadata: async () => ({ version: ACPX_VERSION, gitHead: ACPX_GIT_HEAD }),
		checkout: async () => ({ root: "/tmp/acpx", head: ACPX_GIT_HEAD }),
		runRunner: async () => {},
		readReport: async () => report,
		writeReport: async () => {},
		closeAgentDirs: async () => {},
	};
}

describe("runAcpConformance", () => {
	test("rejects a wrong acpx version", async () => {
		await expect(
			runAcpConformance({
				...options(successfulReport()),
				fetchMetadata: async () => ({ version: "0.0.0", gitHead: ACPX_GIT_HEAD }),
			}),
		).rejects.toThrow("acpx@0.13.0");
	});
	test("rejects a wrong acpx gitHead", async () => {
		await expect(
			runAcpConformance({
				...options(successfulReport()),
				fetchMetadata: async () => ({ version: ACPX_VERSION, gitHead: "wrong" }),
			}),
		).rejects.toThrow("gitHead");
	});
	test("rejects a source checkout at the wrong commit", async () => {
		await expect(
			runAcpConformance({
				...options(successfulReport()),
				checkout: async () => ({ root: "/tmp/acpx", head: "wrong" }),
			}),
		).rejects.toThrow("source checkout HEAD");
	});
	test("surfaces source checkout failures", async () => {
		await expect(
			runAcpConformance({
				...options(successfulReport()),
				checkout: async () => {
					throw new Error("checkout failed");
				},
			}),
		).rejects.toThrow("checkout failed");
	});
	test("rejects a malformed or missing report", async () => {
		await expect(runAcpConformance(options(undefined))).rejects.toThrow("missing or malformed");
	});
	test("rejects a missing required case ID", async () => {
		const report = successfulReport();
		report.results.pop();
		await expect(runAcpConformance(options(report))).rejects.toThrow("missing required case ID");
	});
	test("rejects duplicate case IDs", async () => {
		const report = successfulReport();
		report.results.push({ ...report.results[0]! });
		await expect(runAcpConformance(options(report))).rejects.toThrow("duplicate case ID");
	});
	test("rejects extra case IDs", async () => {
		const report = successfulReport();
		report.results.push({ id: "unexpected", passed: true });
		await expect(runAcpConformance(options(report))).rejects.toThrow("unexpected case ID");
	});
	test("rejects a failed case", async () => {
		const report = successfulReport();
		report.results[0] = { ...report.results[0]!, passed: false };
		await expect(runAcpConformance(options(report))).rejects.toThrow("Conformance case failed");
	});
	test("writes the successful machine-readable report", async () => {
		let written: unknown;
		const result = await runAcpConformance({
			...options(successfulReport()),
			cwd: "/workspace",
			writeReport: async (_path, report) => {
				written = report;
			},
		});
		expect(result).toEqual(
			expect.objectContaining({
				profile: "acp-core-v1",
				cwd: "/workspace",
				agentCommand: `bun ${path.resolve("agent.ts")}`,
				acpx: { version: ACPX_VERSION, gitHead: ACPX_GIT_HEAD },
				totals: { cases: ACP_CORE_V1_CASE_IDS.length, passed: ACP_CORE_V1_CASE_IDS.length, failed: 0 },
			}),
		);
		expect(written).toEqual(result);
	});
	test("runs the agent command under a temporary HOME, removed afterwards", async () => {
		let home = "";
		let existed = false;
		await runAcpConformance({
			...options(successfulReport()),
			runRunner: async runner => {
				home = runner.home;
				existed = (await fs.stat(home)).isDirectory();
			},
		});
		expect([existed, home === os.homedir(), path.dirname(home)]).toEqual([
			true,
			false,
			await fs.realpath(os.tmpdir()),
		]);
		await expect(fs.stat(home)).rejects.toThrow();
	});
	test(`runs the agent command under ${AGENT_HOME_ENV} when set, and keeps it`, async () => {
		const chosen = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-conformance-test-home-"));
		const previous = process.env[AGENT_HOME_ENV];
		process.env[AGENT_HOME_ENV] = chosen;
		try {
			let home = "";
			await runAcpConformance({
				...options(successfulReport()),
				runRunner: async runner => {
					home = runner.home;
				},
			});
			expect(home).toBe(chosen);
			expect((await fs.stat(chosen)).isDirectory()).toBe(true);
		} finally {
			if (previous === undefined) delete process.env[AGENT_HOME_ENV];
			else process.env[AGENT_HOME_ENV] = previous;
			await fs.rm(chosen, { recursive: true, force: true });
		}
	});
	test("closes the agent directories the agents recorded after the run, even when it fails", async () => {
		let given: RunnerOptions | undefined;
		let closed: { agentDirs: string; home: string; records: string[] } | undefined;
		await expect(
			runAcpConformance({
				...options(successfulReport()),
				runRunner: async runner => {
					given = runner;
					await Bun.write(path.join(runner.agentDirs, "gjc-acp-conformance-a"), "/tmp/a");
					throw new Error("runner failed");
				},
				closeAgentDirs: async (agentDirs, home) => {
					closed = { agentDirs, home, records: await fs.readdir(agentDirs) };
				},
			}),
		).rejects.toThrow("runner failed");
		if (!given) throw new Error("the runner never ran");
		expect(closed).toEqual({ agentDirs: given.agentDirs, home: given.home, records: ["gjc-acp-conformance-a"] });
		await expect(fs.stat(given.agentDirs)).rejects.toThrow();
	});
	test("stops only this user's broker and host drains of the agent directory", () => {
		const dir = "/tmp/gjc-acp-conformance-abc";
		const cli = "/usr/bin/bun --no-env-file /repo/packages/coding-agent/src/cli.ts";
		const listing = [
			`  101   501 ${cli} sdk broker-internal --agent-dir ${dir}`,
			`  102   501 ${cli} sdk stderr-drain-internal --path ${dir}/sdk/lifecycle-spawn.1.log --max-bytes 9`,
			`  103   501 ${cli} sdk broker-internal --agent-dir ${dir}-other`,
			`  104   502 ${cli} sdk broker-internal --agent-dir ${dir}`,
			`  105   501 tail -f ${dir}/sdk/lifecycle-spawn.1.log`,
			`  106   501 ${cli} sdk session-host-internal`,
			`  107   501 /usr/bin/vim ${dir}/sdk broker-internal --agent-dir ${dir}`,
			// The same directory, resolved (macOS /var is /private/var).
			`  108   501 ${cli} sdk broker-internal --agent-dir /private${dir}`,
		].join("\n");
		expect(agentDirProcesses(listing, [dir], 501)).toEqual([101, 102]);
		expect(agentDirProcesses(listing, [dir, `/private${dir}`], 501)).toEqual([101, 102, 108]);
	});
	test("removes a recorded agent directory with no broker, and ignores a record outside the temp directory", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-conformance-"));
		// Not directly under the temp directory, but still inside a test-cleanable root (CI's HOME is not).
		const outsideParent = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-conformance-test-parent-"));
		const outside = path.join(outsideParent, "nested");
		await fs.mkdir(outside);
		const { closeAgentDirs: _stub, ...real } = options(successfulReport());
		try {
			await runAcpConformance({
				...real,
				runRunner: async runner => {
					await Bun.write(path.join(runner.agentDirs, path.basename(agentDir)), agentDir);
					await Bun.write(path.join(runner.agentDirs, "outside"), outside);
				},
			});
			await expect(fs.stat(agentDir)).rejects.toThrow();
			expect((await fs.stat(outside)).isDirectory()).toBe(true);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
			await fs.rm(outsideParent, { recursive: true, force: true });
		}
	}, 60_000);
});
