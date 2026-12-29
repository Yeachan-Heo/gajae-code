import { isEmbeddedCompiledModule } from "@gajae-code/utils/cli-metadata";
import type { BrushWindowsSetup, RecursiveDeleteGuardOptions, RecursiveDeleteGuardResult } from "./bash-rm-guard";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

export interface BashPreflightRequest {
	command: string;
	options: Omit<RecursiveDeleteGuardOptions, "directoryId" | "windowsPathKind"> & {
		env: Record<string, string | undefined>;
	};
	overlay: Record<string, string>;
	/** Brush Windows discovery cached by the caller across workers. */
	windowsBrushSetup?: BrushWindowsSetup;
}

// The executor's timeout starts only after admission. Bound worker startup and
// synchronous filesystem probes separately, including for unbounded monitors.
const MAX_PREFLIGHT_MS = 5_000;
// A native filesystem call can outlive terminate(). Count workers until close,
// not just until their caller times out, even before job manager admission.
const MAX_LIVE_PREFLIGHTS = 32;
const livePreflights = new Set<Worker>();
let cachedWindowsBrushSetup: BrushWindowsSetup | undefined;

export async function runBashPreflightBatch(
	requests: readonly BashPreflightRequest[],
	signal?: AbortSignal,
	timeoutMs = MAX_PREFLIGHT_MS,
): Promise<RecursiveDeleteGuardResult[]> {
	throwIfAborted(signal);
	if (requests.length === 0) return [];
	if (livePreflights.size >= MAX_LIVE_PREFLIGHTS) {
		throw new ToolError("Bash preflight capacity reached; the command was not run. Retry after other checks finish.");
	}
	let worker: Worker;
	try {
		worker = isEmbeddedCompiledModule()
			? new Worker("./packages/coding-agent/src/tools/bash-rm-guard-worker.ts", { type: "module" })
			: new Worker(new URL("./bash-rm-guard-worker.ts", import.meta.url).href, { type: "module" });
	} catch {
		throw new ToolError("Bash preflight could not start; the command was not run.");
	}
	livePreflights.add(worker);
	worker.addEventListener("close", () => livePreflights.delete(worker), { once: true });
	const { promise, resolve, reject } = Promise.withResolvers<RecursiveDeleteGuardResult[]>();
	const results: RecursiveDeleteGuardResult[] = [];
	let settled = false;
	const settleResolve = (value: RecursiveDeleteGuardResult[]) => {
		if (settled) return;
		settled = true;
		resolve(value);
	};
	const settleReject = (error: Error) => {
		if (settled) return;
		settled = true;
		reject(error);
	};
	const fail = () => settleReject(new ToolError("Bash preflight failed; the command was not run."));
	const abort = () => settleReject(new ToolAbortError("Command aborted"));
	const postRequest = (request: BashPreflightRequest) => {
		try {
			worker.postMessage(
				cachedWindowsBrushSetup ? { ...request, windowsBrushSetup: cachedWindowsBrushSetup } : request,
			);
		} catch {
			fail();
		}
	};
	const receive: EventListener = event => {
		if (settled) return;
		const message = (
			event as MessageEvent<{ result?: RecursiveDeleteGuardResult; windowsBrushSetup?: BrushWindowsSetup }>
		).data;
		if (message?.windowsBrushSetup) cachedWindowsBrushSetup = message.windowsBrushSetup;
		const result = message?.result;
		if (result?.block === true || (result?.block === false && typeof result.requiresFreshShell === "boolean")) {
			results.push(result);
			if (results.length >= requests.length) {
				settleResolve(results);
			} else {
				const next = requests[results.length];
				if (next) postRequest(next);
				else fail();
			}
		} else {
			fail();
		}
	};
	const limit = Math.min(timeoutMs, MAX_PREFLIGHT_MS);
	const timer = setTimeout(() => {
		settleReject(new ToolError(`Bash preflight timed out after ${limit}ms; the command was not run.`));
	}, limit);
	try {
		worker.addEventListener("message", receive);
		worker.addEventListener("error", fail);
		worker.addEventListener("messageerror", fail);
		worker.addEventListener("close", fail);
		signal?.addEventListener("abort", abort, { once: true });
		postRequest(requests[0]!);
		return await promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		worker.removeEventListener("message", receive);
		worker.removeEventListener("error", fail);
		worker.removeEventListener("messageerror", fail);
		worker.removeEventListener("close", fail);
		worker.unref();
		worker.terminate();
	}
}

export async function runBashPreflight(
	request: BashPreflightRequest,
	signal?: AbortSignal,
	timeoutMs = MAX_PREFLIGHT_MS,
): Promise<RecursiveDeleteGuardResult> {
	const [result] = await runBashPreflightBatch([request], signal, timeoutMs);
	if (!result) throw new ToolError("Bash preflight failed; the command was not run.");
	return result;
}
