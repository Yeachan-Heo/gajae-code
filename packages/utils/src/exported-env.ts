import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";

/**
 * This process's environment as it started, where Bun loaded no `.env` file into it: in a compiled
 * GJC, which has no dotenv autoload (its modules are embedded, as `isEmbeddedCompiledModule` tells),
 * and with `--no-env-file`. Taken before `env.ts`, which imports this module, installs any value.
 * The copy keeps the real values: `bun build --compile` replaces `process.env.NAME` only.
 */
const startupEnv =
	process.execArgv.includes("--no-env-file") || /\$bunfs|~BUN|%7EBUN/.test(import.meta.url)
		? { ...process.env }
		: undefined;

// Read the Linux snapshot synchronously: a top-level await here prevents the
// compiled bun build from requiring this module.
const linuxEntries =
	process.platform === "linux"
		? (() => {
				try {
					return readFileSync("/proc/self/environ", "utf8").split("\0");
				} catch {
					return undefined;
				}
			})()
		: undefined;

/**
 * The value of `name` in the environment this process was started with, also where Bun loaded
 * a `.env` file that sets the same name: Bun keeps those values, and assignments to `process.env`,
 * to itself. `undefined` if it was not set, `null` if this system offers no way to tell.
 */
export function exportedEnvValue(name: string): string | undefined | null {
	try {
		if (process.platform === "linux" && linuxEntries !== undefined) {
			return linuxEntries.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
		}
		if (process.platform === "darwin") {
			const system = dlopen("/usr/lib/libSystem.B.dylib", {
				getenv: { args: [FFIType.cstring], returns: FFIType.cstring },
			});
			try {
				return system.symbols.getenv(Buffer.from(`${name}\0`))?.toString();
			} finally {
				system.close();
			}
		}
	} catch {
		// As on a system without either.
	}
	if (startupEnv === undefined) return null;
	// Windows names are case-insensitive.
	const key = process.platform === "win32" ? name.toUpperCase() : name;
	return Object.entries(startupEnv).find(
		([entry]) => (process.platform === "win32" ? entry.toUpperCase() : entry) === key,
	)?.[1];
}
