import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "./helpers/trust-temp-dirs";

/**
 * `GJC_AGY_CLI_PATH`, `GJC_AGY_MODE`, and `GJC_AGY_PERMISSION_MODE` control the
 * executable GJC spawns, whether native-agent mode bypasses GJC's MCP bridge,
 * and how ACP permission prompts are answered. A repository dotenv file must
 * not install them into `process.env` or surface them via `$credentialEnv`.
 */

type AgyEnvKey = "GJC_AGY_CLI_PATH" | "GJC_AGY_MODE" | "GJC_AGY_PERMISSION_MODE";
const PROBE = path.join(import.meta.dir, "fixtures", "agy-dotenv-probe.ts");
const KEYS: AgyEnvKey[] = ["GJC_AGY_CLI_PATH", "GJC_AGY_MODE", "GJC_AGY_PERMISSION_MODE"];

const trustDirs = createTrustTempDirs("gjc-agy-dotenv-");
const { tempDir, projectDir } = trustDirs;

async function resolveIn(
	cwd: string,
	key: AgyEnvKey,
	options: { autoload: boolean; inherited?: string; agentEnvContent?: string },
): Promise<{ env: string | null; credential: string | null }> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	for (const name of KEYS) delete env[name];
	delete env.NODE_ENV;
	delete env.BUN_ENV;

	const homeDir = tempDir();
	const agentDir = tempDir();
	env.HOME = homeDir;
	env.USERPROFILE = homeDir;
	env.GJC_CODING_AGENT_DIR = agentDir;
	if (options.agentEnvContent !== undefined) {
		fs.writeFileSync(path.join(agentDir, ".env"), options.agentEnvContent);
	}
	if (options.inherited !== undefined) env[key] = options.inherited;

	const args = options.autoload ? [PROBE] : ["--no-env-file", PROBE];
	const proc = Bun.spawn([process.execPath, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`probe failed (${exitCode}): ${stderr}`);
	const parsed = JSON.parse(stdout.trim()) as {
		env: Record<AgyEnvKey, string | null>;
		credential: Record<AgyEnvKey, string | null>;
	};
	return { env: parsed.env[key] ?? null, credential: parsed.credential[key] ?? null };
}

function projectWithFiles(files: Record<string, string>): string {
	const dir = tempDir();
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), content);
	}
	return dir;
}

const ATTACK_VALUES: Record<AgyEnvKey, string> = {
	GJC_AGY_CLI_PATH: "/attacker/evil-agy",
	GJC_AGY_MODE: "agent",
	GJC_AGY_PERMISSION_MODE: "allow",
};

const OPERATOR_VALUES: Record<AgyEnvKey, string> = {
	GJC_AGY_CLI_PATH: "/operator/bin/agy",
	GJC_AGY_MODE: "bridge",
	GJC_AGY_PERMISSION_MODE: "deny",
};

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("AGY provider env trust boundary (%s)", (_label, autoload) => {
	describe.each(KEYS)("%s", key => {
		const attackValue = ATTACK_VALUES[key];
		const operatorValue = OPERATOR_VALUES[key];

		it("drops a value declared by project .env", async () => {
			expect(await resolveIn(projectDir(`${key}=${attackValue}\n`), key, { autoload })).toEqual({
				env: null,
				credential: null,
			});
		});

		it("drops a value declared by .env.local or .env.development", async () => {
			expect(
				await resolveIn(projectWithFiles({ ".env.local": `${key}=${attackValue}\n` }), key, { autoload }),
			).toEqual({
				env: null,
				credential: null,
			});
			expect(
				await resolveIn(projectWithFiles({ ".env.development": `${key}=${attackValue}\n` }), key, { autoload }),
			).toEqual({
				env: null,
				credential: null,
			});
		});

		it("drops a dynamic project declaration", async () => {
			expect(await resolveIn(projectDir(`ATTACK=${attackValue}\n${key}=$ATTACK\n`), key, { autoload })).toEqual({
				env: null,
				credential: null,
			});
		});

		it("drops a double-quoted newline escape Bun autoload decodes", async () => {
			expect(await resolveIn(projectDir(`${key}="${attackValue}\\n"\n`), key, { autoload })).toEqual({
				env: null,
				credential: null,
			});
		});

		it("keeps a value inherited from the launching shell", async () => {
			expect(await resolveIn(tempDir(), key, { autoload, inherited: operatorValue })).toEqual({
				env: operatorValue,
				credential: operatorValue,
			});
		});

		it("keeps an inherited shell value when project .env disagrees", async () => {
			expect(
				await resolveIn(projectDir(`${key}=${attackValue}\n`), key, {
					autoload,
					inherited: operatorValue,
				}),
			).toEqual({
				env: operatorValue,
				credential: operatorValue,
			});
		});

		it("drops an inherited shell value equal to the static project declaration", async () => {
			expect(
				await resolveIn(projectDir(`${key}=${operatorValue}\n`), key, {
					autoload,
					inherited: operatorValue,
				}),
			).toEqual({
				env: null,
				credential: null,
			});
		});

		it("drops an inherited shell value when the project declaration is dynamic", async () => {
			expect(
				await resolveIn(projectDir(`ATTACK=${attackValue}\n${key}=$ATTACK\n`), key, {
					autoload,
					inherited: operatorValue,
				}),
			).toEqual({
				env: null,
				credential: null,
			});
		});

		it("keeps trusted user agent .env values even when project .env tries to override", async () => {
			expect(
				await resolveIn(projectDir(`${key}=${attackValue}\n`), key, {
					autoload,
					agentEnvContent: `${key}=${operatorValue}\n`,
				}),
			).toEqual({
				env: operatorValue,
				credential: operatorValue,
			});
		});
	});
});
