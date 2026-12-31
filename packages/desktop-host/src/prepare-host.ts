// This module must not depend on the SDK or utils: both can capture discovery roots at import time.
import { brokerLaunchEnvironment, prepareDesktopEnvironment, resolveDesktopDataDir } from "./environment-policy";

const dataDir = resolveDesktopDataDir(process.env);
const inherited = { ...process.env };
const agentDir = prepareDesktopEnvironment(process.env, dataDir);
export const brokerEnvironment = brokerLaunchEnvironment(inherited, process.env, agentDir);
