// First, before anything imports the SDK: it prepares the Host's environment.
import "./environment";
import { setBrokerLaunchEnvironment } from "@gajae-code/coding-agent/sdk";
import { postmortem } from "@gajae-code/utils";
import {
	acquireCatalogInstance,
	CATALOG_INSTANCE_BUSY_MESSAGE,
	CatalogInstanceBusyError,
	type CatalogInstanceLock,
} from "./catalog-instance";
import { desktopBrokerEnvironment } from "./environment";
import { createFrameWriter, createWritableFrameSink } from "./frame-writer";
import { DesktopHost, desktopDataDir, UnsavedSessionShutdownError } from "./host";
import { registerDesktopProcessShutdown } from "./process-lifecycle";
import type { DesktopFrame, DesktopRequest } from "./protocol";
import { RemoteManager } from "./remote/manager";
import { serveProtocol } from "./transport";

export { runRemoteConnect, runRemoteDaemon } from "./remote/daemon";

export async function main(): Promise<void> {
	// Capture the frame channel before redirecting diagnostics away from stdout.
	const writeFrame = createWritableFrameSink(process.stdout);
	process.stdout.write = process.stderr.write.bind(process.stderr);
	const frames = createFrameWriter({
		write: writeFrame,
		onError: error => {
			// The frame channel is gone; report it and stop pretending to serve.
			process.stderr.write(`desktop host frame channel failed: ${String(error)}\n`);
			process.exitCode = 1;
			// Wake the protocol iterator even if the parent keeps its input pipe open.
			// Its finally block closes the SDK host and joins in-flight handlers.
			process.stdin.destroy();
		},
	});
	const emit = (frame: DesktopFrame) => frames.write(frame);
	// Hold the desktop-only catalog/delivery instance lock before the Host can initialize them.
	// This must not block CLI or SDK sessions: the database lives only in the desktop data directory.
	let instance: CatalogInstanceLock;
	try {
		instance = await acquireCatalogInstance(desktopDataDir());
	} catch (error) {
		emit({
			type: "fatal",
			error:
				error instanceof CatalogInstanceBusyError
					? CATALOG_INSTANCE_BUSY_MESSAGE
					: "Desktop host storage is unavailable",
		});
		process.exitCode = 1;
		try {
			await frames.flush();
		} catch {
			// The frame writer's onError already reported a broken channel and set the exit code.
		}
		return;
	}
	const drained = Promise.withResolvers<void>();
	let stopping = false;
	let unregisterShutdown: (() => void) | undefined;
	try {
		// Remote control: held conversations publish SDK endpoints the broker routes to, as a terminal's do.
		// A broker the Host starts gets the user's environment, not the Host's sanitized one.
		setBrokerLaunchEnvironment(desktopBrokerEnvironment);
		const host = new DesktopHost({ emit, remoteControl: true, dataDir: instance.dataDir });
		const remote = new RemoteManager(instance.dataDir, emit);
		const close = async () => {
			await remote.close();
			await host.close();
		};
		// Opt-in request trace for diagnosing a desktop connection. Method names only:
		// parameters can carry user text or credentials.
		const traced = {
			async handle(request: DesktopRequest) {
				// A synchronous backlog failure can occur while dispatching one chunk.
				// Do not admit any remaining requests buffered in that same chunk.
				if (frames.failed) return;
				if (process.env.GJC_DESKTOP_TRACE === "1") {
					process.stderr.write(`desktop host request: ${request.method}\n`);
				}
				if (request.method === "remote") return remote.handle(request);
				await host.handle(request);
			},
			close,
		};
		unregisterShutdown = registerDesktopProcessShutdown({
			close: () => {
				stopping = true;
				return close();
			},
			flush: () => drained.promise,
			onError: error => {
				process.stderr.write(
					error instanceof UnsavedSessionShutdownError ? `${error.message}\n` : "desktop host shutdown failed\n",
				);
				process.exitCode = 1;
			},
		});
		try {
			await serveProtocol(process.stdin, traced, emit);
		} catch (error) {
			if (!stopping) {
				emit({
					type: "fatal",
					error: error instanceof UnsavedSessionShutdownError ? error.message : "Desktop host transport failed",
				});
				process.exitCode = 1;
			}
		}
	} finally {
		try {
			// Frames queued behind a slow parent must reach it before exit.
			await frames.flush();
		} finally {
			drained.resolve();
			unregisterShutdown?.();
			instance.close();
		}
	}
}

/** Process entrypoints also retire SDK-global workers after session/frame teardown. */
export async function runDesktopHostProcess(): Promise<void> {
	await main();
	await postmortem.quit(Number(process.exitCode ?? 0));
}

if (import.meta.main) await runDesktopHostProcess();
