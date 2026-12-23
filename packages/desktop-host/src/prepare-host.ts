// This module must not depend on the SDK or utils: both can capture discovery roots at import time.
import * as os from "node:os";
import * as path from "node:path";
import { brokerLaunchEnvironment, prepareDesktopEnvironment } from "./environment-policy";

const dataDir = path.resolve(
	process.env.GJC_DESKTOP_DATA_DIR || path.join(os.homedir(), "Library", "Application Support", "Gajae Code Desktop"),
);
const inherited = { ...process.env };
const agentDir = prepareDesktopEnvironment(process.env, dataDir);
export const brokerEnvironment = brokerLaunchEnvironment(inherited, process.env, agentDir);
