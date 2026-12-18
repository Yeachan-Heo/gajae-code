import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";

export interface DetachedSpawnOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	stdio?: SpawnOptions["stdio"];
	/**
	 * win32-only. Spawn the child so it owns a *hidden* console instead of no
	 * console at all, and drop `detached` to get it.
	 *
	 * Win32 `CreateProcess` treats `DETACHED_PROCESS` and `CREATE_NO_WINDOW` as
	 * mutually exclusive and `DETACHED_PROCESS` wins, so a detached child has no
	 * console whatsoever -- and every console-subsystem grandchild it later
	 * spawns must allocate a fresh **visible** one. That is the real source of
	 * the console windows: not the spawn itself (a console-less process shows
	 * nothing), but the shell children the session host runs afterwards through
	 * `@gajae-code/natives`, which is compiled and cannot pass its own flags.
	 *
	 * Setting this omits `detached` so `windowsHide` can take effect as
	 * `CREATE_NO_WINDOW`: the child gets a hidden console that its own console
	 * children inherit, and nothing is ever displayed.
	 *
	 * Only for children whose parent outlives them (the broker's session hosts).
	 * Do NOT set it for the broker itself, which must survive the CLI/Electron
	 * process that spawns it.
	 */
	hiddenConsole?: boolean;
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

/**
 * Spawns a child that never displays a console window.
 *
 * On Windows under Bun, `node:child_process` ignores `windowsHide: true` for
 * `detached: true` children, so these spawns route through `Bun.spawn` behind a
 * minimal ChildProcess-shaped facade exposing exactly the surface the callers
 * use: `pid`, `exitCode`, `signalCode`, `kill`, `unref`, and the
 * `spawn`/`error`/`exit`/`close` events.
 *
 * `Bun.spawn` does not rescue `windowsHide` for a *detached* child either --
 * `DETACHED_PROCESS` still wins. Suppressing the windows that shell tool calls
 * open requires `hiddenConsole`, which trades `detached` away for an
 * inheritable hidden console. See {@link DetachedSpawnOptions.hiddenConsole}.
 *
 * On other platforms this defers to `node:child_process.spawn` with
 * `detached: true` and `windowsHide: true`, preserving prior behavior: there is
 * no console to inherit off Windows, so `hiddenConsole` is ignored there and
 * process-group semantics stay unchanged.
 */
export function spawnDetachedChild(file: string, args: string[], options: DetachedSpawnOptions = {}): ChildProcess {
	const win32 = process.platform === "win32";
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
