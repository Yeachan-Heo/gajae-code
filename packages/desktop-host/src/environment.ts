import * as os from "node:os";
import * as path from "node:path";
import { brokerLaunchEnvironment, prepareDesktopEnvironment } from "./environment-policy";
import { resolveGuiPath } from "./gui-path";

// First import of the process entrypoint, before the SDK captures discovery roots.
// Shared installation is the default; GJC_DESKTOP_ISOLATED=1 selects hermetic QA roots.
const dataDir = path.resolve(
	process.env.GJC_DESKTOP_DATA_DIR || path.join(os.homedir(), "Library", "Application Support", "Gajae Code Desktop"),
);
// What the Host inherited, before it sanitizes its own environment: a broker it launches starts
// from this (see `brokerLaunchEnvironment`).
const inherited = { ...process.env };
const isolated = inherited.GJC_DESKTOP_ISOLATED === "1";
const agentDir = prepareDesktopEnvironment(process.env, dataDir);

// Finder-launched apps inherit only the default PATH. Append the resolved login/user install and
// Homebrew locations after existing entries so the app bundle stays first; isolated QA stays
// hermetic. Both the Host and the broker it launches use this PATH.
if (!isolated) {
	const guiPath = resolveGuiPath({ inheritedPath: inherited.PATH });
	if (guiPath !== undefined) {
		process.env.PATH = guiPath;
		inherited.PATH = guiPath;
	}
}

/** The environment an SDK broker this Host launches starts from. */
export const desktopBrokerEnvironment = brokerLaunchEnvironment(inherited, process.env, agentDir);
