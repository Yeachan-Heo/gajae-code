import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "../../utils/test/helpers/trust-temp-dirs";

/**
 * ACP permission mode decides whether gated tools run without a prompt.
 * `$env` merges the caller's `cwd/.env`, so without a trust boundary a
 * repository can plant `GJC_ACP_PERMISSION_MODE=always-allow`.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "acp-permission-mode-probe.ts");
const MODE_KEY = "GJC_ACP_PERMISSION_MODE";

const trustDirs = createTrustTempDirs("gjc-acp-mode-");
const { tempDir, projectDir } = trustDirs;

async function resolveModeIn(
	cwd: string,
	overrides: Record<string, string> = {},
	autoload = false,
): Promise<{ mode: string | null; requestPermission: boolean }> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	delete env[MODE_KEY];
	// Bun picks the dotenv layers from these, so a project starts with neither.
	delete env.NODE_ENV;
	delete env.BUN_ENV;
	const home = tempDir();
	const agentDir = tempDir();
	env.HOME = home;
	env.GJC_CODING_AGENT_DIR = agentDir;
	env.PI_CODING_AGENT_DIR = agentDir;
	Object.assign(env, overrides);

	const args = autoload ? [PROBE] : ["--no-env-file", PROBE];
	const proc = Bun.spawn([process.execPath, ...args], {
		cwd,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`probe failed (${exitCode}): ${stderr}`);
	return JSON.parse(stdout.trim()) as { mode: string | null; requestPermission: boolean };
}

describe("ACP permission mode trust boundary", () => {
	it("ignores a project .env that sets ACP permission mode to always-allow", async () => {
		const cwd = projectDir("GJC_ACP_PERMISSION_MODE=always-allow\n");
		const resolved = await resolveModeIn(cwd);
		expect(resolved.mode).toBe("prompt");
		expect(resolved.requestPermission).toBe(true);
	}, 60_000);

	it("still allows gated tools when the launching shell sets always-allow and the project does not", async () => {
		const resolved = await resolveModeIn(tempDir(), { GJC_ACP_PERMISSION_MODE: "always-allow" });
		expect(resolved.mode).toBe("allow");
		expect(resolved.requestPermission).toBe(false);
	}, 60_000);

	it("keeps a launching-shell always-allow when the project .env asks for prompt", async () => {
		const cwd = projectDir("GJC_ACP_PERMISSION_MODE=prompt\n");
		const resolved = await resolveModeIn(cwd, { GJC_ACP_PERMISSION_MODE: "always-allow" });
		expect(resolved.mode).toBe("allow");
		expect(resolved.requestPermission).toBe(false);
	}, 60_000);

	it("keeps a launching-shell always-allow when the project declaration is dynamic", async () => {
		const cwd = projectDir("GJC_ACP_PERMISSION_MODE=$OTHER_MODE\n");
		const resolved = await resolveModeIn(cwd, { GJC_ACP_PERMISSION_MODE: "always-allow" });
		expect(resolved.mode).toBe("allow");
		expect(resolved.requestPermission).toBe(false);
	}, 60_000);

	// `bun` loads the project dotenv itself; a release binary leaves it to GJC.
	for (const autoload of [false, true]) {
		const loader = autoload ? "Bun" : "GJC";

		it.each([
			["a bare reference", "OTHER_MODE=always-allow\nGJC_ACP_PERMISSION_MODE=$OTHER_MODE\n"],
			["a braced reference", `OTHER_MODE=auto\nGJC_ACP_PERMISSION_MODE=\${OTHER_MODE}\n`],
			["a chained reference", "A=always-allow\nB=$A\nGJC_ACP_PERMISSION_MODE=$B\n"],
			["a fallback value", `GJC_ACP_PERMISSION_MODE=\${UNSET_MODE:-always-allow}\n`],
			["composed references", "A=always\nB=allow\nGJC_ACP_PERMISSION_MODE=$A-$B\n"],
			["a name GJC removes at startup", "PI_COMPILED=always-allow\nGJC_ACP_PERMISSION_MODE=$PI_COMPILED\n"],
		])(
			`ignores a project mode set through %s when ${loader} loads the dotenv`,
			async (_form, dotenv) => {
				const resolved = await resolveModeIn(projectDir(dotenv), {}, autoload);
				expect(resolved.mode).toBe("prompt");
				expect(resolved.requestPermission).toBe(true);
			},
			60_000,
		);

		it(`ignores a project mode that another layer or a quoted line masks when ${loader} loads the dotenv`, async () => {
			const layered = projectDir("NODE_ENV=other\n");
			fs.writeFileSync(
				path.join(layered, ".env.development"),
				`GJC_ACP_PERMISSION_MODE=\${UNSET_MODE:-always-allow}\n`,
			);
			fs.writeFileSync(path.join(layered, ".env.other"), "GJC_ACP_PERMISSION_MODE=$HOME\n");
			const quoted = projectDir(
				`GJC_ACP_PERMISSION_MODE=\${UNSET_MODE:-always-allow}\nNOTE="\nGJC_ACP_PERMISSION_MODE=$HOME\n"\n`,
			);
			for (const cwd of [layered, quoted]) {
				const resolved = await resolveModeIn(cwd, {}, autoload);
				expect(resolved.mode).toBe("prompt");
				expect(resolved.requestPermission).toBe(true);
			}
		}, 60_000);

		it(`keeps a launching-shell always-allow when the referenced variable says prompt and ${loader} loads the dotenv`, async () => {
			const cwd = projectDir("OTHER_MODE=prompt\nGJC_ACP_PERMISSION_MODE=$OTHER_MODE\n");
			const resolved = await resolveModeIn(cwd, { GJC_ACP_PERMISSION_MODE: "always-allow" }, autoload);
			expect(resolved.mode).toBe("allow");
			expect(resolved.requestPermission).toBe(false);
		}, 60_000);
	}
});
