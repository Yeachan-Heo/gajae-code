/**
 * Remote desktop entrypoints.
 *
 * runRemoteConnect is a byte proxy between a helper process's stdin/stdout and the
 * remote daemon's private Unix socket. runRemoteDaemon owns the desktop catalog lock
 * and DesktopHost for one data directory, serving a single active link at a time.
 */
// First, before anything imports the SDK: prepare the Host's environment.
import "../environment";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setBrokerLaunchEnvironment } from "@gajae-code/coding-agent/sdk";
import { isCompiledBinary, postmortem, VERSION } from "@gajae-code/utils";
import {
	acquireCatalogInstance,
	CATALOG_INSTANCE_BUSY_MESSAGE,
	CatalogInstanceBusyError,
	type CatalogInstanceLock,
} from "../catalog-instance";
import { desktopBrokerEnvironment } from "../environment";
import { resolveDesktopDataDir } from "../environment-policy";
import { DesktopHost, UnsavedSessionShutdownError } from "../host";
import { registerDesktopProcessShutdown } from "../process-lifecycle";
import { RemoteServer } from "./server";

const SOCKET_DIRECTORY_NAME = "remote";
const SOCKET_FILE_NAME = "daemon.sock";
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const DAEMON_START_TIMEOUT_MS = 10_000;
const DAEMON_CONNECT_RETRY_MS = 50;

/** Deterministic socket location shared by connect and daemon for the same data directory. */
export function remoteSocketPath(dataDir: string = resolveDesktopDataDir(process.env)): string {
	const resolved = path.resolve(dataDir);
	const preferred = path.join(resolved, SOCKET_DIRECTORY_NAME, SOCKET_FILE_NAME);
	if (Buffer.byteLength(preferred) <= MAX_UNIX_SOCKET_PATH_BYTES) return preferred;
	const digest = crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16);
	const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
	return path.join(os.tmpdir(), `gjc-remote-${uid}-${digest}`, SOCKET_FILE_NAME);
}

function tryConnect(socketPath: string): Promise<net.Socket | undefined> {
	const { promise, resolve, reject } = Promise.withResolvers<net.Socket | undefined>();
	try {
		const socket = net.createConnection(socketPath);
		const cleanup = () => {
			socket.removeListener("connect", onConnect);
			socket.removeListener("error", onError);
		};
		const onConnect = () => {
			cleanup();
			resolve(socket);
		};
		const onError = (error: NodeJS.ErrnoException) => {
			cleanup();
			socket.destroy();
			if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
			else reject(error);
		};
		socket.once("connect", onConnect);
		socket.once("error", onError);
	} catch (error) {
		reject(error);
	}
	return promise;
}

function daemonSpawnArguments(): string[] {
	// Bun's synthetic compiled script path is not an argument to the executable.
	return isCompiledBinary() ? ["--remote-daemon"] : [process.argv[1], "--remote-daemon"];
}

function spawnDetachedDaemon(): void {
	const child = spawn(process.execPath, daemonSpawnArguments(), {
		cwd: process.cwd(),
		detached: true,
		env: process.env,
		stdio: "ignore",
	});
	// The connection retry loop reports startup failure with one stable diagnostic.
	child.once("error", () => {});
	child.unref();
}

async function openRemoteSocket(socketPath: string): Promise<net.Socket> {
	await prepareSocketDirectory(socketPath);
	const existing = await tryConnect(socketPath);
	if (existing) return existing;
	spawnDetachedDaemon();
	const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await Bun.sleep(DAEMON_CONNECT_RETRY_MS);
		const socket = await tryConnect(socketPath);
		if (socket) return socket;
	}
	throw new Error("Remote desktop daemon did not start");
}

function proxyStreams(socket: net.Socket, input: Readable, output: Writable): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	try {
		let settled = false;
		const cleanup = () => {
			input.unpipe(socket);
			socket.unpipe(output);
			input.removeListener("error", onInputError);
			input.removeListener("end", onInputEnd);
			output.removeListener("error", onOutputError);
			socket.removeListener("error", onSocketError);
			socket.removeListener("close", onSocketClose);
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			socket.destroy();
			reject(error);
		};
		const finish = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};
		const onSocketError = (error: unknown) => fail(error);
		const onInputError = (error: unknown) => fail(error);
		const onOutputError = (error: unknown) => fail(error);
		const onInputEnd = () => {
			if (!socket.destroyed) socket.end();
		};
		const onSocketClose = () => {
			try {
				output.write("", () => finish());
			} catch {
				finish();
			}
		};
		socket.on("error", onSocketError);
		socket.on("close", onSocketClose);
		input.on("error", onInputError);
		input.on("end", onInputEnd);
		output.on("error", onOutputError);
		input.pipe(socket);
		socket.pipe(output, { end: false });
		if (socket.destroyed) finish();
	} catch (error) {
		reject(error);
	}
	return promise;
}

/** Stdio entrypoint: connect or auto-start the remote daemon and relay bytes. */
export async function runRemoteConnect(): Promise<void> {
	try {
		const socketPath = remoteSocketPath();
		const socket = await openRemoteSocket(socketPath);
		await proxyStreams(socket, process.stdin, process.stdout);
	} catch (error) {
		process.stderr.write(
			`${error instanceof Error && error.message ? error.message : "Remote desktop connection failed"}\n`,
		);
		process.exitCode = 1;
	} finally {
		if (!process.stdin.destroyed) process.stdin.destroy();
	}
	await postmortem.quit(Number(process.exitCode ?? 0));
}

async function prepareSocketDirectory(socketPath: string): Promise<void> {
	const directory = path.dirname(socketPath);
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const stat = await fs.lstat(directory);
	if (!stat.isDirectory()) throw new Error("Remote socket directory is not a private directory");
	if ((stat.mode & 0o777) !== 0o700) throw new Error("Remote socket directory must be private");
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined && stat.uid !== uid) throw new Error("Remote socket directory is not owned by this user");
}

async function removeStaleSocket(socketPath: string): Promise<void> {
	try {
		const stat = await fs.lstat(socketPath);
		if (!stat.isSocket()) throw new Error("Remote socket path is not a socket");
		await fs.unlink(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
}

async function removeSocketFile(socketPath: string): Promise<void> {
	try {
		await fs.unlink(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

async function listenOnSocket(server: net.Server, socketPath: string): Promise<void> {
	const listening = Promise.withResolvers<void>();
	const onError = (error: Error) => {
		server.removeListener("listening", onListening);
		listening.reject(error);
	};
	const onListening = () => {
		server.removeListener("error", onError);
		listening.resolve();
	};
	server.once("error", onError);
	server.once("listening", onListening);
	server.listen(socketPath);
	await listening.promise;
}

function reportBusyOrStorageError(error: unknown): void {
	process.stderr.write(
		error instanceof CatalogInstanceBusyError
			? `${CATALOG_INSTANCE_BUSY_MESSAGE}\n`
			: "Remote desktop storage is unavailable\n",
	);
	process.exitCode = 1;
}

function reportShutdownError(error: unknown): void {
	process.stderr.write(
		error instanceof UnsavedSessionShutdownError ? `${error.message}\n` : "Remote desktop host shutdown failed\n",
	);
	process.exitCode = 1;
}

/** Detached daemon entrypoint: own the catalog lock and serve DesktopHost over one Unix socket. */
export async function runRemoteDaemon(): Promise<void> {
	const requestedDataDir = resolveDesktopDataDir(process.env);
	const socketPath = remoteSocketPath(requestedDataDir);
	let instance: CatalogInstanceLock | undefined;
	let listenServer: net.Server | undefined;
	let remote: RemoteServer | undefined;
	let listening = false;
	let socketOwned = false;
	let unregisterShutdown: (() => void) | undefined;
	let shutdownRequested = false;
	let runtimeClose: Promise<void> | undefined;
	let shutdownErrorReported = false;
	const drained = Promise.withResolvers<void>();
	const stop = Promise.withResolvers<void>();

	const reportOnce = (error: unknown) => {
		if (shutdownErrorReported) return;
		shutdownErrorReported = true;
		reportShutdownError(error);
	};

	const closeRuntime = (): Promise<void> => {
		runtimeClose ??= (async () => {
			try {
				let closed: Promise<void> | undefined;
				if (listenServer && listening) {
					const serverToClose = listenServer;
					const closing = Promise.withResolvers<void>();
					closed = closing.promise;
					try {
						serverToClose.close(() => closing.resolve());
					} catch (error) {
						closing.reject(error);
					}
				}
				try {
					await remote?.close();
				} finally {
					await closed;
					if (socketOwned) await removeSocketFile(socketPath).catch(() => {});
					instance?.close();
					drained.resolve();
				}
			} finally {
				drained.resolve();
			}
		})();
		return runtimeClose;
	};

	const requestStop = () => {
		if (shutdownRequested) return;
		shutdownRequested = true;
		stop.resolve();
	};

	try {
		try {
			instance = await acquireCatalogInstance(requestedDataDir);
		} catch (error) {
			reportBusyOrStorageError(error);
			return;
		}
		setBrokerLaunchEnvironment(desktopBrokerEnvironment);
		remote = new RemoteServer({
			hostFactory: emit => new DesktopHost({ emit, remoteControl: true, dataDir: instance!.dataDir }),
			version: VERSION,
			home: os.homedir(),
			onIdleShutdown: requestStop,
		});
		await prepareSocketDirectory(socketPath);
		await removeStaleSocket(socketPath);
		const socketServer = net.createServer({ allowHalfOpen: false }, socket => remote?.accept(socket));
		socketServer.on("error", error => {
			if (!listening) return;
			process.stderr.write(`Remote desktop socket failed: ${error.message}\n`);
			process.exitCode = 1;
			requestStop();
		});
		listenServer = socketServer;
		await listenOnSocket(socketServer, socketPath);
		listening = true;
		socketOwned = true;
		await fs.chmod(socketPath, 0o600);
		unregisterShutdown = registerDesktopProcessShutdown({
			close: async () => {
				requestStop();
				await closeRuntime();
			},
			flush: () => drained.promise,
			onError: reportOnce,
		});
		await stop.promise;
	} catch (error) {
		if (error instanceof CatalogInstanceBusyError) reportBusyOrStorageError(error);
		else {
			process.stderr.write("Remote desktop host could not start\n");
			process.exitCode = 1;
		}
	} finally {
		requestStop();
		try {
			await closeRuntime();
		} catch (error) {
			reportOnce(error);
		} finally {
			unregisterShutdown?.();
		}
	}
	await postmortem.quit(Number(process.exitCode ?? 0));
}
