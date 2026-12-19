import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "../../utils/test/helpers/trust-temp-dirs";

/**
 * The coordinator's access gates come from the MCP host's `env` block or a
 * user-owned dotenv. A repository dotenv is merged into the same environment,
 * so the difference is only visible from a process started in that project.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "coordinator-gate-trust-probe.ts");
const { tempDir, projectDir } = createTrustTempDirs("gjc-coordinator-gate-");

interface Gates {
	roots: string[];
	mutations: string[];
	forceStop: boolean;
	requireWorktree: boolean;
}

describe.each([
	["GJC", ["--no-env-file"]],
	["Bun", []],
])("coordinator gates when %s loads the project dotenv", (_loader, flags) => {
	async function gatesIn(
		project: string,
		sources: { host?: Record<string, string>; agent?: string } = {},
	): Promise<Gates> {
		const agentDir = tempDir();
		if (sources.agent !== undefined) fs.writeFileSync(path.join(agentDir, ".env"), sources.agent);
		const proc = Bun.spawn([process.execPath, ...flags, PROBE], {
			cwd: projectDir(project),
			env: {
				PATH: process.env.PATH ?? "",
				HOME: tempDir(),
				GJC_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_DIR: agentDir,
				...sources.host,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
		return JSON.parse(stdout) as Gates;
	}

	const granted = {
		GJC_COORDINATOR_MCP_WORKDIR_ROOTS: "/srv/one",
		GJC_COORDINATOR_MCP_MUTATIONS: "sessions,reports",
		GJC_COORDINATOR_MCP_FORCE_STOP: "1",
	};
	const grantedDotenv = Object.entries(granted)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");
	const open = {
		roots: [path.resolve("/srv/one")],
		mutations: ["reports", "sessions"],
		forceStop: true,
	};
	const closed = {
		roots: [],
		mutations: [],
		forceStop: false,
	};
	const declare = (value: string): string =>
		Object.keys(granted)
			.map(name => `${name}=${value}\n`)
			.join("");

	it("keeps every gate closed when only the project declares it", async () => {
		expect(await gatesIn(grantedDotenv)).toMatchObject(closed);
	}, 60_000);

	it("keeps the gates closed for an expanded declaration and for the older mutation name", async () => {
		const gates = await gatesIn(
			`GRANT=all\nGJC_COORDINATOR_MCP_ENABLE_MUTATION_CLASSES=$GRANT\nGJC_COORDINATOR_MCP_WORKDIR_ROOTS=\${GRANT_ROOT:-/srv/one}\n`,
		);
		expect(gates).toMatchObject({ roots: [], mutations: [] });
	}, 60_000);

	it("ignores a host value that the project declares identically or through a reference", async () => {
		expect(await gatesIn(grantedDotenv, { host: granted })).toMatchObject(closed);
		const references = Object.entries(granted)
			.map(([name, value], index) => `GRANT_${index}=${value}\n${name}=$GRANT_${index}\n`)
			.join("");
		expect(await gatesIn(references, { host: granted })).toMatchObject(closed);
	}, 60_000);

	it("honors the host env block over different project values", async () => {
		const gates = await gatesIn("GJC_COORDINATOR_MCP_WORKDIR_ROOTS=/\nGJC_COORDINATOR_MCP_MUTATIONS=all\n", {
			host: granted,
		});
		expect(gates).toMatchObject(open);
	}, 60_000);

	it("honors a host env block or an agent dotenv that the project does not touch", async () => {
		expect(await gatesIn("OTHER=1\n", { agent: grantedDotenv })).toMatchObject(open);
		const padded = Object.fromEntries(Object.entries(granted).map(([name, value]) => [name, `\n ${value}\n`]));
		expect(await gatesIn("OTHER=1\n", { host: padded })).toMatchObject(open);
	}, 60_000);

	it("does not fall back to a wider agent dotenv when a host value is refused", async () => {
		const narrow = {
			GJC_COORDINATOR_MCP_WORKDIR_ROOTS: "/srv/one",
			GJC_COORDINATOR_MCP_MUTATIONS: "questions",
			GJC_COORDINATOR_MCP_FORCE_STOP: "0",
		};
		const agent =
			"GJC_COORDINATOR_MCP_WORKDIR_ROOTS=/\nGJC_COORDINATOR_MCP_MUTATIONS=all\nGJC_COORDINATOR_MCP_FORCE_STOP=1\n";
		const repeated = Object.entries(narrow)
			.map(([name, value]) => `${name}=${value}\n`)
			.join("");
		for (const project of [declare("$UNSET_GRANT"), repeated]) {
			expect(await gatesIn(project, { host: narrow, agent })).toMatchObject(closed);
		}
		expect(await gatesIn(declare("other"), { host: narrow, agent })).toMatchObject({
			...open,
			mutations: ["questions"],
			forceStop: false,
		});
	}, 60_000);

	it("does not replace a project declaration with a different agent value", async () => {
		expect(await gatesIn(declare("other"), { agent: grantedDotenv })).toMatchObject(closed);
	}, 60_000);

	it("does not widen to the older mutation name when the current one is refused", async () => {
		const gates = await gatesIn("GJC_COORDINATOR_MCP_MUTATIONS=questions\n", {
			host: { GJC_COORDINATOR_MCP_ENABLE_MUTATION_CLASSES: "all" },
		});
		expect(gates.mutations).toEqual([]);
	}, 60_000);

	it("keeps a required worktree that the project tries to switch off, and one it repeats", async () => {
		const agent = "GJC_COORDINATOR_MCP_REQUIRE_WORKTREE=true\n";
		const off = await gatesIn("GJC_COORDINATOR_MCP_REQUIRE_WORKTREE=false\n", { agent });
		expect(off.requireWorktree).toBe(true);
		const repeated = await gatesIn(agent, { host: { GJC_COORDINATOR_MCP_REQUIRE_WORKTREE: "true" } });
		expect(repeated.requireWorktree).toBe(true);
	}, 60_000);
});
