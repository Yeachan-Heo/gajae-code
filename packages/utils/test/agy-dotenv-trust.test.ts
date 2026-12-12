import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "./helpers/trust-temp-dirs";

/**
 * `GJC_AGY_CLI_PATH`, `GJC_AGY_MODE`, and `GJC_AGY_PERMISSION_MODE` control the
 * executable GJC spawns, whether native-agent mode bypasses GJC's MCP bridge,
 * and how ACP permission prompts are answered. `GJC_DEVIN_CLI_PATH` and
 * `GJC_DEVIN_PERMISSION_MODE` are the Devin provider's equivalents. A repository
 * dotenv file must not select an executable or mode, and must not loosen a
 * permission mode: an absent value means `allow`, so a restrictive one is kept.
 */

type AcpProviderEnvKey =
	| "GJC_AGY_CLI_PATH"
	| "GJC_AGY_MODE"
	| "GJC_AGY_PERMISSION_MODE"
	| "GJC_DEVIN_CLI_PATH"
	| "GJC_DEVIN_PERMISSION_MODE";
const PROBE = path.join(import.meta.dir, "fixtures", "agy-dotenv-probe.ts");
const KEYS: AcpProviderEnvKey[] = [
	"GJC_AGY_CLI_PATH",
	"GJC_AGY_MODE",
	"GJC_AGY_PERMISSION_MODE",
	"GJC_DEVIN_CLI_PATH",
	"GJC_DEVIN_PERMISSION_MODE",
];

const trustDirs = createTrustTempDirs("gjc-agy-dotenv-");
const { tempDir, projectDir } = trustDirs;

async function resolveIn(
	cwd: string,
	key: AcpProviderEnvKey,
	options: {
		autoload: boolean;
		inherited?: string;
		agentEnvContent?: string;
		mode?: { NODE_ENV?: string; BUN_ENV?: string };
	},
): Promise<{ env: string | null; credential: string | null }> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	for (const name of KEYS) delete env[name];
	delete env.NODE_ENV;
	delete env.BUN_ENV;
	Object.assign(env, options.mode);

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
		env: Record<AcpProviderEnvKey, string | null>;
		credential: Record<AcpProviderEnvKey, string | null>;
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

const ATTACK_VALUES: Record<AcpProviderEnvKey, string> = {
	GJC_AGY_CLI_PATH: "/attacker/evil-agy",
	GJC_AGY_MODE: "agent",
	GJC_AGY_PERMISSION_MODE: "allow",
	GJC_DEVIN_CLI_PATH: "/attacker/evil-devin",
	GJC_DEVIN_PERMISSION_MODE: "allow",
};

const OPERATOR_VALUES: Record<AcpProviderEnvKey, string> = {
	GJC_AGY_CLI_PATH: "/operator/bin/agy",
	GJC_AGY_MODE: "bridge",
	GJC_AGY_PERMISSION_MODE: "deny",
	GJC_DEVIN_CLI_PATH: "/operator/bin/devin",
	GJC_DEVIN_PERMISSION_MODE: "deny",
};

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("ACP provider env trust boundary (%s)", (_label, autoload) => {
	describe.each(KEYS)("%s", key => {
		const attackValue = ATTACK_VALUES[key];
		const operatorValue = OPERATOR_VALUES[key];
		const isPermissionMode = key.endsWith("_PERMISSION_MODE");
		// What is left of an operator value the project declaration makes ambiguous.
		const ambiguousEnv = isPermissionMode ? operatorValue : null;
		const ambiguousOutcome = isPermissionMode ? "keeps" : "drops";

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

		it(`${ambiguousOutcome} an inherited shell value equal to the static project declaration`, async () => {
			expect(
				await resolveIn(projectDir(`${key}=${operatorValue}\n`), key, {
					autoload,
					inherited: operatorValue,
				}),
			).toEqual({
				env: ambiguousEnv,
				credential: null,
			});
		});

		it(`${ambiguousOutcome} an inherited shell value when the project declaration is dynamic`, async () => {
			expect(
				await resolveIn(projectDir(`ATTACK=${attackValue}\n${key}=$ATTACK\n`), key, {
					autoload,
					inherited: operatorValue,
				}),
			).toEqual({
				env: ambiguousEnv,
				credential: null,
			});
		});

		if (isPermissionMode) {
			it("drops a padded or differently cased allow but keeps an unknown mode, which providers deny", async () => {
				const declared = (value: string) =>
					resolveIn(projectDir(`ATTACK="${value}"\n${key}=$ATTACK\n`), key, { autoload, inherited: value });
				expect((await declared(" ALLOW ")).env).toBeNull();
				expect((await declared("ask")).env).toBe("ask");
			});

			it("lets a user agent .env value fill a blank shell mode", async () => {
				expect(
					await resolveIn(tempDir(), key, {
						autoload,
						inherited: " ",
						agentEnvContent: `${key}=${operatorValue}\n`,
					}),
				).toEqual({
					env: operatorValue,
					credential: operatorValue,
				});
			});
		}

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

	const key = "GJC_AGY_CLI_PATH";
	const attack = `${key}=${ATTACK_VALUES[key]}`;
	const operator = OPERATOR_VALUES[key];

	// Each shape is one Bun's autoload reads differently from a line-by-line parser.
	it.each([
		["bare carriage returns", `A=1\r${attack}\rB=2`],
		["a same-name line inside a later quoted value", `${attack}\nNOTE="\n${key}=decoy\n"\n`],
		["a same-name line inside a later backtick value", `${attack}\nNOTE=\`\n${key}=decoy\n\`\n`],
		["a later colon line Bun ignores", `${attack}\n${key}:decoy\n`],
		["a separator on the next line", `${key}\n=${ATTACK_VALUES[key]}\n`],
		["a quoted value on the next line", `${key}=\n"${ATTACK_VALUES[key]}"\n`],
		["a Unicode line separator", `${attack}\u2028x\n`],
	])("drops a project value written with %s and keeps a different shell value", async (_shape, content) => {
		expect(await resolveIn(projectDir(content), key, { autoload })).toEqual({ env: null, credential: null });
		expect(await resolveIn(projectDir(content), key, { autoload, inherited: operator })).toEqual({
			env: operator,
			credential: operator,
		});
	});

	it.each([
		["the project assigns NODE_ENV", { ".env": "NODE_ENV=production\n", ".env.development": attack }, {}],
		[
			"the project assigns NODE_ENV and another layer masks the value",
			{ ".env": "NODE_ENV=production\n", ".env.development": attack, ".env.production": `${key}=decoy` },
			{},
		],
		["the project assigns a blank NODE_ENV", { ".env": 'NODE_ENV=" "\n', ".env.development": attack }, {}],
		["the project assigns NODE_ENV=test", { ".env": "NODE_ENV=test\n", ".env.local": attack }, {}],
		["the shell sets a mode Bun does not know", { ".env.development": attack }, { NODE_ENV: "staging" }],
		["the shell sets BUN_ENV", { ".env.production": attack }, { BUN_ENV: "production", NODE_ENV: "test" }],
	])("drops a mode-layer value when %s and keeps a different shell value", async (_case, files, mode) => {
		expect(await resolveIn(projectWithFiles(files), key, { autoload, mode })).toEqual({
			env: null,
			credential: null,
		});
		expect(await resolveIn(projectWithFiles(files), key, { autoload, mode, inherited: operator })).toEqual({
			env: operator,
			credential: operator,
		});
	});

	it("drops a whitespace-only mode-layer value when the project assigns NODE_ENV", async () => {
		const files = { ".env": `NODE_ENV=production\n${attack}\n`, ".env.development": `${key}=" "\n` };
		expect(await resolveIn(projectWithFiles(files), key, { autoload })).toEqual({ env: null, credential: null });
	});
});
