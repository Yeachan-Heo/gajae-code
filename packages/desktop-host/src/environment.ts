// Prepare discovery roots before gui-path imports the shared directory resolver.
import "./prepare-host";
import { resolveGuiPath } from "./gui-path";
import { brokerEnvironment } from "./prepare-host";

/** The environment an SDK broker this Host launches starts from. */
export const desktopBrokerEnvironment = brokerEnvironment;
if (process.env.GJC_DESKTOP_ISOLATED !== "1") {
	const guiPath = resolveGuiPath({ inheritedPath: process.env.PATH });
	if (guiPath !== undefined) {
		process.env.PATH = guiPath;
		desktopBrokerEnvironment.PATH = guiPath;
	}
}
