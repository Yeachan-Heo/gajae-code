import { isEmbeddedCompiledModule } from "@gajae-code/utils/env";
import type { RecursiveDeleteGuardOptions, RecursiveDeleteGuardResult } from "./bash-rm-guard";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

export interface BashPreflightRequest {
	command: string;
	options: Omit<RecursiveDeleteGuardOptions, "directoryId" | "windowsPathKind"> & {
		env: Record<string, string | undefined>;
	};
	overlay: Record<string, string>;
}

// The executor's timeout starts only after admission. Bound worker startup and
// synchronous filesystem probes separately, including for unbounded monitors.
const MAX_PREFLIGHT_MS = 5_000;

export async function runBashPreflight(
	request: BashPreflightRequest,
	signal?: AbortSignal,
	timeoutMs = MAX_PREFLIGHT_MS,
): Promise<RecursiveDeleteGuardResult> {
	throwIfAborted(signal);
	let worker: Worker;
	try {
		worker = isEmbeddedCompiledModule()
			? new Worker("./packages/coding-agent/src/tools/bash-rm-guard-worker.ts", { type: "module" })
			: new Worker(new URL("./bash-rm-guard-worker.ts", import.meta.url).href, { type: "module" });
	} catch {
		throw new ToolError("Bash preflight could not start; the command was not run.");
	}
	const { promise, resolve, reject } = Promise.withResolvers<RecursiveDeleteGuardResult>();
	const fail = () => reject(new ToolError("Bash preflight failed; the command was not run."));
	const abort = () => reject(new ToolAbortError("Command aborted"));
	const receive: EventListener = event => {
		const result = (event as MessageEvent<RecursiveDeleteGuardResult>).data;
		if (result?.block === true || (result?.block === false && typeof result.requiresFreshShell === "boolean")) {
			resolve(result);
		} else fail();
	};
	const limit = Math.min(timeoutMs, MAX_PREFLIGHT_MS);
	const timer = setTimeout(() => {
		reject(new ToolError(`Bash preflight timed out after ${limit}ms; the command was not run.`));
	}, limit);
	try {
		worker.addEventListener("message", receive);
		worker.addEventListener("error", fail);
		worker.addEventListener("messageerror", fail);
		worker.addEventListener("close", fail);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			worker.postMessage(request);
		} catch {
			fail();
		}
		return await promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		worker.removeEventListener("message", receive);
		worker.removeEventListener("error", fail);
		worker.removeEventListener("messageerror", fail);
		worker.removeEventListener("close", fail);
		worker.terminate();
	}
}
