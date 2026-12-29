import type * as BunFfi from "bun:ffi";
import { readFileSync } from "node:fs";

interface DarwinLibSystemHandle {
	readonly symbols: {
		getenv(name: Buffer): { toString(): string } | null | undefined;
	};
}

let bunFfiModule: typeof BunFfi | undefined;
let darwinLibSystem: DarwinLibSystemHandle | undefined;

function getBunFfi(): typeof BunFfi {
	bunFfiModule ??= require("bun:ffi") as typeof BunFfi;
	return bunFfiModule;
}

function getDarwinLibSystem(): DarwinLibSystemHandle {
	if (!darwinLibSystem) {
		const { dlopen, FFIType } = getBunFfi();
		darwinLibSystem = dlopen("/usr/lib/libSystem.B.dylib", {
			getenv: { args: [FFIType.cstring], returns: FFIType.cstring },
		}) as DarwinLibSystemHandle;
	}
	return darwinLibSystem;
}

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
			return getDarwinLibSystem()
				.symbols.getenv(Buffer.from(`${name}\0`))
				?.toString();
		}
		if (process.platform === "win32" && startupEnv === undefined) return windowsStartupEnvValue(name);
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

/**
 * Read a variable from the original OS environment block where the platform's
 * runtime snapshots do not cover it. On Windows, Bun's dotenv autoload fills its
 * JS environment map without calling `SetEnvironmentVariableW`, so kernel32 still
 * answers the launching shell's value. Null when the lookup is unavailable.
 */
function windowsStartupEnvValue(name: string): string | undefined | null {
	try {
		const { dlopen, ptr } = getBunFfi();
		const kernel32 = dlopen("kernel32.dll", {
			GetEnvironmentVariableW: { args: ["ptr", "ptr", "u32"], returns: "u32" },
			GetLastError: { args: [], returns: "u32" },
			SetLastError: { args: ["u32"], returns: "void" },
		});
		try {
			const key = new Uint16Array(name.length + 1);
			for (let index = 0; index < name.length; index++) key[index] = name.charCodeAt(index);
			kernel32.symbols.SetLastError(0);
			let capacity = 256;
			for (let attempt = 0; attempt < 4; attempt++) {
				const buffer = new Uint16Array(capacity);
				const length = kernel32.symbols.GetEnvironmentVariableW(ptr(key), ptr(buffer), capacity);
				if (length === 0) {
					const error = kernel32.symbols.GetLastError();
					if (error === 203) return undefined;
					if (error === 122) {
						capacity *= 2;
						continue;
					}
					return error === 0 ? "" : null;
				}
				if (length >= capacity) {
					capacity = length + 1;
					continue;
				}
				return Buffer.from(buffer.buffer, 0, length * 2).toString("utf16le");
			}
			return null;
		} finally {
			kernel32.close();
		}
	} catch {
		return null;
	}
}

/**
 * The launching environment's value for `name`, also where a test overrides
 * `process.platform` to exercise another platform's behavior. Unlike
 * `exportedEnvValue`, this keeps looking at the snapshot captured by the real
 * host platform and reads the original Windows environment block. Null when no
 * source can tell.
 */
export function startupEnvValue(name: string): string | undefined | null {
	if (linuxEntries !== undefined) {
		return linuxEntries.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
	}
	if (startupEnv !== undefined) {
		const key = name.toUpperCase();
		return Object.entries(startupEnv).find(([entry]) => entry.toUpperCase() === key)?.[1];
	}
	if (process.platform === "win32") return windowsStartupEnvValue(name);
	return null;
}
