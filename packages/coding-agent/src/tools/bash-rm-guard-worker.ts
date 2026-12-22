import * as threads from "node:worker_threads";
import type { BashPreflightRequest } from "./bash-preflight";
import { applyBrushWindowsPath, checkRecursiveDeletion, discoverBrushWindowsSetup } from "./bash-rm-guard";

const port = threads.parentPort;
if (!port) throw new Error("Bash preflight requires a worker port");

port.once("message", ({ command, options, overlay, windowsBrushSetup }: BashPreflightRequest) => {
	const { env } = options;
	let discoveredSetup = windowsBrushSetup;
	// Brush discovers Git directories before applying command-level overrides.
	// These probes can block, so keep them off the caller's event loop too.
	if (process.platform === "win32" && options.brushBash) {
		let basePath: string | undefined;
		for (const [key, value] of Object.entries(env)) {
			if (key.toUpperCase() === "PATH" && value !== undefined) basePath = value;
		}
		discoveredSetup ??= discoverBrushWindowsSetup();
		const setupPath = applyBrushWindowsPath(basePath ?? "", discoveredSetup);
		if (setupPath !== (basePath ?? "")) {
			for (const key of Object.keys(env)) {
				if (key.toUpperCase() === "PATH") delete env[key];
			}
			env.PATH = setupPath;
		}
	}
	Object.assign(env, overlay);
	port.postMessage({ result: checkRecursiveDeletion(command, options), windowsBrushSetup: discoveredSetup });
});
