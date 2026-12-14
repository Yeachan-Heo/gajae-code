import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";

/**
 * The value of `name` in the environment this process was started with, also where Bun loaded
 * a `.env` file that sets the same name: Bun keeps those values, and assignments to `process.env`,
 * to itself. `undefined` if it was not set, `null` if this system offers no way to tell.
 */
export function exportedEnvValue(name: string): string | undefined | null {
	try {
		if (process.platform === "linux") {
			const entries = fs.readFileSync("/proc/self/environ", "utf8").split("\0");
			return entries.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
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
	return null;
}
