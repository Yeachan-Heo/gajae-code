// Prints the coordinator gates resolved in this process. Spawned with a controlled
// cwd so that directory's dotenv is the project layer the serve command would see.
import "@gajae-code/utils";
import { buildCoordinatorMcpConfig } from "../../src/coordinator-mcp/policy";

const config = buildCoordinatorMcpConfig();
process.stdout.write(
	JSON.stringify({
		roots: config.allowedRoots,
		mutations: [...config.mutationClasses].sort(),
		forceStop: config.forceStopEnabled,
		requireWorktree: config.requireWorktree,
	}),
);
