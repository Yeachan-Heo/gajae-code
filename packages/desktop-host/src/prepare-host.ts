// This module must not depend on the SDK or utils: both can capture discovery roots at import time.
import {
	brokerLaunchEnvironment,
	filterDesktopLaunchRoots,
	filterLaunchPath,
	prepareDesktopEnvironment,
	resolveDesktopDataDir,
} from "./environment-policy";

// A source host can autoload dotenv again after the development launcher changes cwd.
filterDesktopLaunchRoots(process.env);
// Resolve GUI paths from the launcher's PATH, never from a project dotenv.
filterLaunchPath(process.env);
const dataDir = resolveDesktopDataDir(process.env);
const inherited = { ...process.env };
const agentDir = prepareDesktopEnvironment(process.env, dataDir);
export const brokerEnvironment = brokerLaunchEnvironment(inherited, process.env, agentDir);
