import type { BashPreflightRequest } from "./bash-preflight";
import { applyBrushWindowsPath, checkRecursiveDeletion, discoverBrushWindowsSetup } from "./bash-rm-guard";

interface BashPreflightWorkerScope {
	onmessage: ((event: MessageEvent<BashPreflightRequest>) => void) | null;
	postMessage(message: unknown): void;
}

// Keep both sides on the Web Worker protocol used by the global `Worker`
// constructor. Node's `parentPort` is not available in every Bun worker host.
const scope = globalThis as unknown as BashPreflightWorkerScope;

scope.onmessage = ({ data: { command, options, overlay, windowsBrushSetup } }) => {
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
	scope.postMessage({ result: checkRecursiveDeletion(command, options), windowsBrushSetup: discoveredSetup });
};
