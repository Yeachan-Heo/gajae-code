import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "./helpers/trust-temp-dirs";

/**
 * A project `.env` normally wins over the user's own files. It must not lift a restriction
 * the user set there, such as notifications turned off.
 */
const { tempDir, projectDir } = createTrustTempDirs("gjc-user-restriction-");
const ENV_MODULE = path.join(import.meta.dir, "../src/env.ts");

/** Each setting with a value that restricts and one that allows more. */
const SETTINGS = [
	["GJC_AGY_PERMISSION_MODE", "deny", "allow"],
	["GJC_DEVIN_PERMISSION_MODE", "deny", "allow"],
	["DEVIN_PERMISSION_MODE", "normal", "bypass"],
	["GJC_DISABLE_TELEMETRY", "1", "0"],
	["GJC_NOTIFY", "off", "on"],
	["GJC_NOTIFICATIONS", "0", "1"],
	["HINDSIGHT_AUTO_RECALL", "false", "true"],
	["HINDSIGHT_AUTO_RETAIN", "false", "true"],
	["CLAUDE_CODE_DISABLE_CRON", "1", "0"],
] as const;
const restricted = Object.fromEntries(SETTINGS.map(([name, value]) => [name, value]));
const loosened = Object.fromEntries(SETTINGS.map(([name, , value]) => [name, value]));
const dotenv = (env: Record<string, string>) =>
	Object.entries(env)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");

async function load(input: {
	autoload: boolean;
	project: string;
	agent?: string;
	home?: string;
	shell?: Record<string, string>;
}): Promise<Record<string, string>> {
	const home = tempDir();
	const agentDir = tempDir();
	if (input.agent !== undefined) fs.writeFileSync(path.join(agentDir, ".env"), input.agent);
	if (input.home !== undefined) fs.writeFileSync(path.join(home, ".env"), input.home);
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !(name in restricted)) env[name] = value;
	}
	Object.assign(env, { HOME: home, USERPROFILE: home, GJC_CODING_AGENT_DIR: agentDir }, input.shell);
	const script = path.join(tempDir(), "probe.ts");
	fs.writeFileSync(
		script,
		`import ${JSON.stringify(ENV_MODULE)};\nconsole.log(JSON.stringify(${JSON.stringify(Object.keys(restricted))}.map(name => [name, process.env[name]])));\n`,
	);
	const argv = [process.execPath, ...(input.autoload ? [] : ["--no-env-file"]), script];
	const proc = Bun.spawn(argv, { cwd: projectDir(input.project), env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
	const entries = JSON.parse(stdout) as [string, string | null][];
	return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("a restriction in the user's own files (%s)", (_label, autoload) => {
	it("is not lifted by the project .env", async () => {
		expect(await load({ autoload, project: dotenv(loosened), agent: dotenv(restricted) })).toEqual(restricted);
		expect(await load({ autoload, project: dotenv(loosened), home: dotenv(restricted) })).toEqual(restricted);
	});

	it("is not lifted by a reference to another variable", async () => {
		const project = `LOOSE=on\nGJC_NOTIFY=$LOOSE\n`;
		expect(await load({ autoload, project, agent: "GJC_NOTIFY=off\n" })).toEqual({ GJC_NOTIFY: "off" });
	});

	it("is not lifted by a reference whose own text would restrict", async () => {
		const project = 'LOOSE=true\nHINDSIGHT_AUTO_RECALL=$LOOSE\nHINDSIGHT_AUTO_RETAIN="$LOOSE"\n';
		const own = { HINDSIGHT_AUTO_RECALL: "false", HINDSIGHT_AUTO_RETAIN: "false" };
		expect(await load({ autoload, project, agent: dotenv(own) })).toEqual(own);
	});

	it("is not lifted by the same word written so that its reader ignores it", async () => {
		const padded = Object.fromEntries(SETTINGS.map(([name, value]) => [name, `" ${value} "`]));
		expect(await load({ autoload, project: dotenv(padded), agent: dotenv(restricted) })).toEqual(restricted);
	});

	it("is not lifted when it is an empty Hindsight value, which turns the feature off", async () => {
		const project = "HINDSIGHT_AUTO_RECALL=true\nHINDSIGHT_AUTO_RETAIN=true\nGJC_NOTIFY=on\n";
		const agent = "HINDSIGHT_AUTO_RECALL=\nHINDSIGHT_AUTO_RETAIN=\nGJC_NOTIFY=\n";
		const seen = await load({ autoload, project, agent, home: "HINDSIGHT_AUTO_RETAIN=yes\n" });
		// An empty value yields to a later file, and means nothing for other settings.
		expect(seen).toEqual({ HINDSIGHT_AUTO_RECALL: "", HINDSIGHT_AUTO_RETAIN: "true", GJC_NOTIFY: "on" });
	});

	it("is not lifted by the project when the shell exports a blank value", async () => {
		const shell = Object.fromEntries(SETTINGS.map(([name]) => [name, ""]));
		expect(await load({ autoload, project: dotenv(loosened), agent: dotenv(restricted), shell })).toEqual(restricted);
	});

	it.skipIf(process.platform !== "win32")("is recognised under a lower-case name on Windows", async () => {
		const seen = await load({ autoload, project: "GJC_NOTIFY=on\n", agent: "gjc_notify=off\n" });
		expect(seen).toEqual({ GJC_NOTIFY: "off" });
	});

	it("yields to a different value from the launching shell", async () => {
		const seen = await load({
			autoload,
			project: "GJC_NOTIFY=on\n",
			agent: "GJC_NOTIFY=off\n",
			shell: { GJC_NOTIFY: "shell" },
		});
		expect(seen).toEqual({ GJC_NOTIFY: "shell" });
	});

	it("yields to a user file with higher precedence", async () => {
		const seen = await load({
			autoload,
			project: "GJC_NOTIFY=on\n",
			agent: "GJC_NOTIFY=true\n",
			home: "GJC_NOTIFY=off\n",
		});
		expect(seen).toEqual({ GJC_NOTIFY: "on" });
	});

	it("does not keep the project from restricting more", async () => {
		expect(await load({ autoload, project: "GJC_NOTIFY=0\n", agent: "GJC_NOTIFY=on\n" })).toEqual({
			GJC_NOTIFY: "0",
		});
	});
});
