import * as path from "node:path";
import type {
	AstFindOptions,
	AstFindResult,
	AstReplaceOptions,
	AstReplaceResult,
	GlobMatch,
	GlobOptions,
	GlobResult,
	GrepMatch,
	GrepResult,
	grep,
} from "@gajae-code/natives";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { helperArgv } from "../exec/bash-shell-worker-protocol";
import type { BuildDirectoryTreeOptions, DirectoryTree } from "../workspace-tree";
import { sandboxExecAvailable } from "./confine-sandbox";
import { confineSourceWorkerRefusal } from "./confine-source-worker";
import {
	CONFINE_WALK_WORKER_ARG,
	type ConfineWalkMatch,
	type ConfineWalkOperation,
	type ConfineWalkRequest,
	type ConfineWalkResponse,
	type ConfineWalkResult,
} from "./confine-walk-protocol";
import { WorkspaceConfinement } from "./workspace-confine";

const STDERR_LIMIT = 8 * 1024;

/** The walk worker's command line. The worker starts in the session root and then sandboxes itself. */
export function confineWalkWorkerArgv(): string[] {
	return helperArgv(CONFINE_WALK_WORKER_ARG, path.join(import.meta.dir, "confine-walk-worker-entry.ts"));
}

function abortError(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

async function runWalk(
	operation: ConfineWalkOperation,
	signal: AbortSignal | undefined,
	onMatch?: (match: ConfineWalkMatch) => void,
): Promise<ConfineWalkResult> {
	if (signal?.aborted) throw abortError(signal);
	// The worker sandboxes itself to the pinned root, never to a fresh resolution of its name,
	// and the worker-source check compares against that root too.
	const pinned = WorkspaceConfinement.forRoot(operation.root).verifiedRoot();
	const sourceRefusal = confineSourceWorkerRefusal(pinned.realPath);
	if (sourceRefusal) throw new Error(sourceRefusal);
	// A concurrent writer can swap a checked path even when the session has no shell.
	if (!sandboxExecAvailable()) {
		const name = operation.op === "directory" ? "directory listing" : operation.op;
		throw new Error(`Confined ${name} is unavailable on this platform: a process sandbox is required`);
	}
	const request: ConfineWalkRequest = { ...operation, root: pinned.realPath, rootId: pinned.id };
	const proc = Bun.spawn(confineWalkWorkerArgv(), {
		stdin: new Blob([JSON.stringify(request)]),
		stdout: "pipe",
		stderr: "pipe",
		env: projectSafeSpawnEnv(),
	});
	const kill = () => proc.kill("SIGKILL");
	signal?.addEventListener("abort", kill, { once: true });
	let stderr = "";
	const stderrDone = (async () => {
		for await (const chunk of proc.stderr) {
			stderr = `${stderr}${new TextDecoder().decode(chunk)}`.slice(-STDERR_LIMIT);
		}
	})();
	try {
		let outcome: ConfineWalkResponse | undefined;
		let pending = "";
		const decoder = new TextDecoder();
		const handle = (line: string) => {
			if (!line) return;
			const response = JSON.parse(line) as ConfineWalkResponse;
			if (response.type === "match") onMatch?.(response.match);
			else outcome = response;
		};
		for await (const chunk of proc.stdout) {
			pending += decoder.decode(chunk, { stream: true });
			let newline = pending.indexOf("\n");
			while (newline >= 0) {
				handle(pending.slice(0, newline));
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
			}
		}
		handle(pending + decoder.decode());
		await Promise.all([proc.exited, stderrDone]);
		if (signal?.aborted) throw abortError(signal);
		if (outcome?.type === "result") return outcome.result;
		if (outcome?.type === "error") throw new Error(outcome.message);
		const diagnostic = stderr.trim();
		throw new Error(
			`Confined walk worker exited with code ${proc.exitCode ?? "unknown"}${diagnostic ? `: ${diagnostic}` : ""}`,
		);
	} finally {
		signal?.removeEventListener("abort", kill);
	}
}

/**
 * Native `grep` run in a worker process sandboxed to `root`: the kernel refuses every
 * open outside it, so a path swapped for an outside symlink after the tool's check
 * yields nothing instead of its target's content.
 */
export function confinedGrep(root: string): typeof grep {
	return async (options, onMatch) => {
		const { signal, ...rest } = options;
		return (await runWalk(
			{ op: "grep", root, stream: Boolean(onMatch), options: rest },
			signal as AbortSignal | undefined,
			match => onMatch?.(null, match as GrepMatch),
		)) as GrepResult;
	};
}

/** Native `glob` in the same sandboxed worker; matches stream to `onMatch` as they arrive. */
export async function confinedGlob(
	root: string,
	options: GlobOptions,
	onMatch?: (error: Error | null, match: GlobMatch) => void,
): Promise<GlobResult> {
	const { signal, ...rest } = options;
	return (await runWalk({ op: "glob", root, options: rest }, signal as AbortSignal | undefined, match =>
		onMatch?.(null, match as GlobMatch),
	)) as GlobResult;
}

/** Directory receipts must never fall back to an unsandboxed pathname walk. */
export async function confinedDirectoryTree(
	root: string,
	directory: string,
	options: BuildDirectoryTreeOptions,
	signal?: AbortSignal,
): Promise<DirectoryTree> {
	return (await runWalk({ op: "directory", root, directory, options }, signal)) as DirectoryTree;
}

/** Native `astGrep` in the sandboxed worker: reads beneath `root` only. */
export async function confinedAstGrep(root: string, options: AstFindOptions): Promise<AstFindResult> {
	const { signal, ...rest } = options;
	return (await runWalk({ op: "astGrep", root, options: rest }, signal as AbortSignal | undefined)) as AstFindResult;
}

/**
 * Native `astEdit` in the sandboxed worker. A preview only reads; an apply may also write,
 * and only beneath `root`, so a file swapped for an outside symlink is not rewritten.
 */
export async function confinedAstEdit(root: string, options: AstReplaceOptions): Promise<AstReplaceResult> {
	const { signal, ...rest } = options;
	return (await runWalk(
		{ op: "astEdit", root, options: rest },
		signal as AbortSignal | undefined,
	)) as AstReplaceResult;
}
