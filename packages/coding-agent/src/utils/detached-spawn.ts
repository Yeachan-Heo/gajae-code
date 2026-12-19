import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type {
	HiddenProcessExit,
	killHiddenProcess as KillHiddenProcess,
	spawnHiddenProcess as SpawnHiddenProcess,
} from "@gajae-code/natives";

export interface DetachedSpawnOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	stdio?: SpawnOptions["stdio"];
	/**
	 * win32-only. Spawn the child so it owns a *hidden* console instead of no
	 * console at all, while still outliving this process.
	 *
	 * Win32 `CreateProcess` treats `DETACHED_PROCESS` and `CREATE_NO_WINDOW` as
	 * mutually exclusive and `DETACHED_PROCESS` wins, so a detached child has no
	 * console whatsoever -- and every console-subsystem grandchild it later
	 * spawns must allocate a fresh **visible** one. That is the real source of
	 * the console windows: not the spawn itself (a console-less process shows
	 * nothing), but the shell children the session host runs afterwards through
	 * `@gajae-code/natives`, which is compiled and cannot pass its own flags.
	 *
	 * On Windows this route spawns through the native helper with
	 * `CREATE_NEW_CONSOLE` and `STARTF_USESHOWWINDOW`/`SW_HIDE`, outside Bun's
	 * kill-on-close job. Unlike `CREATE_NO_WINDOW` (whose console handle is
	 * documented as unset, letting a default-flags console grandchild allocate a
	 * visible window), this gives the child a real hidden console that every
	 * console descendant inherits, nothing is ever displayed, and a broker crash
	 * cannot take the host down with it. Standard input/output/error must all be
	 * `"ignore"` (the Windows lifecycle host has no stderr drainer).
	 *
	 * Only for children whose parent outlives them (the broker's session hosts).
	 * Do NOT set it for the broker itself, which must survive the CLI/Electron
	 * process that spawns it.
	 */
	hiddenConsole?: boolean;
}

type NativeHiddenProcessBindings = {
	spawnHiddenProcess: typeof SpawnHiddenProcess;
	killHiddenProcess: typeof KillHiddenProcess;
};

let nativeHiddenProcessBindings: NativeHiddenProcessBindings | undefined;

function hiddenProcessBindings(): NativeHiddenProcessBindings {
	if (!nativeHiddenProcessBindings) {
		nativeHiddenProcessBindings = require("@gajae-code/natives") as NativeHiddenProcessBindings;
	}
	return nativeHiddenProcessBindings;
}

function bunStdio(stdio: SpawnOptions["stdio"]): [Bun.Spawn.Writable, Bun.Spawn.Readable, Bun.Spawn.Readable] {
	const normalized = typeof stdio === "string" ? [stdio, stdio, stdio] : (stdio ?? ["ignore", "ignore", "ignore"]);
	const convert = (entry: unknown): unknown => {
		if (entry === undefined || entry === null) return "ignore";
		if (typeof entry === "object" && "fd" in entry && typeof (entry as { fd?: unknown }).fd === "number")
			return (entry as { fd: number }).fd;
		return entry;
	};
	return [convert(normalized[0]), convert(normalized[1]), convert(normalized[2])] as [
		Bun.Spawn.Writable,
		Bun.Spawn.Readable,
		Bun.Spawn.Readable,
	];
}

function isIgnoredStdio(stdio: SpawnOptions["stdio"]): boolean {
	if (stdio === undefined || stdio === null) return true;
	if (typeof stdio === "string") return stdio === "ignore";
	return [0, 1, 2].every(index => {
		const entry = stdio[index];
		return entry === undefined || entry === null || entry === "ignore";
	});
}

function nativeEnvEntries(env: NodeJS.ProcessEnv | undefined): Array<{ key: string; value: string }> | null {
	if (!env) return null;
	const entries: Array<{ key: string; value: string }> = [];
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) entries.push({ key, value });
	}
	return entries;
}

function createFailedChild(error: Error): ChildProcess {
	const emitter = new EventEmitter();
	Object.defineProperties(emitter, {
		pid: { get: () => undefined, enumerable: true },
		exitCode: { get: () => null, enumerable: true },
		signalCode: { get: () => null, enumerable: true },
	});
	const facade = emitter as unknown as ChildProcess;
	facade.kill = () => false;
	facade.unref = () => undefined;
	queueMicrotask(() => {
		emitter.emit("error", error);
		emitter.emit("close", null, null);
	});
	return facade;
}

function createBunChild(proc: Bun.Subprocess): ChildProcess {
	const emitter = new EventEmitter();
	let spawned = false;
	const running = proc as unknown as {
		readonly pid: number;
		readonly exitCode: number | null;
		readonly signalCode: NodeJS.Signals | null;
		readonly exited: Promise<number>;
		kill(signal?: NodeJS.Signals | number): void;
		unref(): void;
	};
	Object.defineProperties(emitter, {
		// waitForChildSpawn() gates marker publication on this event when pid is
		// not yet available; surface the pid only once the spawn has settled.
		pid: { get: () => (spawned ? running.pid : undefined), enumerable: true },
		exitCode: { get: () => running.exitCode, enumerable: true },
		signalCode: { get: () => running.signalCode, enumerable: true },
	});
	const facade = emitter as unknown as ChildProcess;
	facade.kill = (signal?: NodeJS.Signals | number): boolean => {
		if (running.exitCode !== null || running.signalCode !== null) return false;
		try {
			running.kill(signal ?? "SIGTERM");
			return true;
		} catch {
			return false;
		}
	};
	facade.unref = () => {
		running.unref();
	};
	queueMicrotask(() => {
		spawned = true;
		emitter.emit("spawn");
	});
	void running.exited.then(
		() => {
			const code = running.exitCode;
			const signal = running.signalCode;
			emitter.emit("exit", code, signal);
			emitter.emit("close", code, signal);
		},
		(error: unknown) => {
			emitter.emit("error", error instanceof Error ? error : new Error(String(error)));
		},
	);
	return facade;
}

function createNativeHiddenChild(file: string, args: string[], options: DetachedSpawnOptions): ChildProcess {
	const emitter = new EventEmitter();
	let spawned = false;
	let pid: number | undefined;
	let exitCode: number | null = null;
	let signalCode: NodeJS.Signals | null = null;
	let exitEmitted = false;
	let pendingExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
	Object.defineProperties(emitter, {
		// waitForChildSpawn() gates marker publication on this event when pid is
		// not yet available; surface the pid only once the spawn has settled.
		pid: { get: () => (spawned ? pid : undefined), enumerable: true },
		exitCode: { get: () => exitCode, enumerable: true },
		signalCode: { get: () => signalCode, enumerable: true },
	});
	const emitExit = (code: number | null, signal: NodeJS.Signals | null): void => {
		if (exitEmitted) return;
		exitEmitted = true;
		exitCode = code;
		signalCode = signal;
		emitter.emit("exit", code, signal);
		emitter.emit("close", code, signal);
	};
	const facade = emitter as unknown as ChildProcess;
	facade.kill = (): boolean => {
		if (pid === undefined || exitEmitted) return false;
		try {
			return hiddenProcessBindings().killHiddenProcess(pid);
		} catch {
			return false;
		}
	};
	facade.unref = () => undefined;
	let bindings: NativeHiddenProcessBindings;
	try {
		bindings = hiddenProcessBindings();
		pid = bindings.spawnHiddenProcess(
			file,
			args,
			options.cwd ?? null,
			nativeEnvEntries(options.env),
			(error: Error | null, exit: HiddenProcessExit) => {
				if (error) {
					emitter.emit("error", error);
					return;
				}
				const code = exit.code ?? null;
				const signal = (exit.signal as NodeJS.Signals | null | undefined) ?? null;
				if (spawned) emitExit(code, signal);
				else pendingExit = { code, signal };
			},
		);
	} catch (error) {
		return createFailedChild(error instanceof Error ? error : new Error(String(error)));
	}
	queueMicrotask(() => {
		spawned = true;
		emitter.emit("spawn");
		if (pendingExit) {
			const { code, signal } = pendingExit;
			pendingExit = undefined;
			emitExit(code, signal);
		}
	});
	return facade;
}

/**
 * Spawns a detached child that never displays a console window.
 *
 * On Windows, `hiddenConsole` routes through the native helper behind a
 * minimal ChildProcess-shaped facade exposing exactly the surface the callers
 * use: `pid`, `exitCode`, `signalCode`, `kill`, `unref`, and the
 * `spawn`/`error`/`exit`/`close` events. The helper passes `CREATE_NEW_CONSOLE`
 * with `STARTF_USESHOWWINDOW`/`SW_HIDE` and creates the child outside Bun's
 * kill-on-close job, so the child both owns an inheritable hidden console and
 * survives a parent crash. See {@link DetachedSpawnOptions.hiddenConsole}.
 *
 * Other Windows spawns stay on `Bun.spawn` with `detached: true` and
 * `windowsHide: true`; they cannot inherit a hidden console because
 * `DETACHED_PROCESS` wins, but they must outlive the process that started them.
 *
 * On other platforms this defers to `node:child_process.spawn` with
 * `detached: true` and `windowsHide: true`, preserving prior behavior: there is
 * no console to inherit off Windows, so `hiddenConsole` is ignored there and
 * process-group semantics stay unchanged.
 */
export function spawnDetachedChild(file: string, args: string[], options: DetachedSpawnOptions = {}): ChildProcess {
	const win32 = process.platform === "win32";
	if (win32 && typeof Bun !== "undefined" && options.hiddenConsole) {
		if (!isIgnoredStdio(options.stdio)) {
			return createFailedChild(new Error("hiddenConsole on Windows requires ignored stdio"));
		}
		return createNativeHiddenChild(file, args, options);
	}
	if (!win32 || typeof Bun === "undefined") {
		return spawn(file, args, {
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			env: options.env,
			stdio: options.stdio ?? ["ignore", "ignore", "ignore"],
			// Mutually exclusive on Win32: detached wins and costs the hidden console.
			detached: !(win32 && options.hiddenConsole),
			windowsHide: true,
		});
	}

	let proc: Bun.Subprocess;
	try {
		proc = Bun.spawn([file, ...args], {
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			env: options.env,
			stdio: bunStdio(options.stdio),
			// Mutually exclusive on Win32: detached wins and costs the hidden console.
			...(options.hiddenConsole ? {} : { detached: true }),
			windowsHide: true,
		});
	} catch (error) {
		return createFailedChild(error instanceof Error ? error : new Error(String(error)));
	}
	return createBunChild(proc);
}
