/**
 * Runs in a directory with a project `.env`, like a gjc process there. Records the environment it
 * gives a broker it launches, and, after running a broker in this process (`gjc sdk broker run`),
 * what that broker gives a session in the directory named by the first argument. The stand-in
 * session host loads `@gajae-code/utils/env` as gjc does, and reports its environment before
 * and after.
 */
import * as path from "node:path";
import { getAgentDir } from "@gajae-code/utils/dirs";
import "@gajae-code/utils/env";
import { Broker } from "../../src/sdk/broker/broker";
import { brokerSpawnEnvironmentForTest } from "../../src/sdk/broker/ensure";
import { prepareSpawnChildHostLaunch, setLifecycleCommandResolverForTest } from "../../src/sdk/broker/lifecycle";
import { resolveSdkInternalSpawnCommand } from "../../src/sdk/broker/runtime";
import { createSpawnSubstrateProvider } from "../../src/sdk/broker/spawn-substrate";

const [sessionCwd, host, output, brokerAgentDir = getAgentDir()] = process.argv.slice(2);
if (!sessionCwd || !host || !output) throw new Error("usage: broker-project-env-probe <cwd> <host> <output>");
const launched = brokerSpawnEnvironmentForTest(resolveSdkInternalSpawnCommand("broker-internal"));

const broker = new Broker({ agentDir: brokerAgentDir });
let spawned: Record<string, string> = {};
let spawnError: string | undefined;
try {
	spawned = prepareSpawnChildHostLaunch(broker, { cwd: sessionCwd }).inheritedEnv;
} catch (error) {
	spawnError = error instanceof Error ? error.message : String(error);
}
// What the tmux command gets when this broker starts a session in tmux.
let multiplexer: NodeJS.ProcessEnv = {};
await createSpawnSubstrateProvider({
	platform: "linux",
	selectMultiplexer: () => "tmux",
	launchManaged: (_spec, env) => {
		multiplexer = env;
		throw new Error("env probe done");
	},
}).launch({ childSessionId: "probe", cwd: path.resolve(sessionCwd), argv: ["probe"], inheritedEnv: spawned });
setLifecycleCommandResolverForTest(broker, () => ({ file: process.execPath, args: ["--no-env-file", host, output] }));
await broker.start();
let sessionResponse: unknown;
try {
	sessionResponse = await broker.handleRequest(
		"session.create",
		{ cwd: path.resolve(sessionCwd), readinessTimeoutMs: 10_000 },
		"probe",
	);
} finally {
	await broker.stop();
}
// Finish writing the complete report before exiting; stdout can still have buffered bytes.
const session = await Bun.file(output)
	.json()
	.catch(() => ({ inherited: {}, loaded: {} }));
await Bun.write(output, JSON.stringify({ launched, spawned, multiplexer, spawnError, sessionResponse, ...session }));
process.exit(0);
