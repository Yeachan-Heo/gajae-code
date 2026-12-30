import type { GrepOptions, GrepResult, SearchResult } from "@gajae-code/natives";
import { isCompiledBinary } from "@gajae-code/utils/env";
import type { ArtifactGrepRequest } from "./artifact-grep-worker";

/** Run the synchronous regex engine off the tool event loop, once per captured target. */
export async function grepArtifactContent(
	content: Uint8Array,
	options: GrepOptions,
	signal: AbortSignal,
): Promise<GrepResult> {
	signal.throwIfAborted();
	const { pattern, ignoreCase, multiline, contextBefore, contextAfter, maxCount, maxColumns, mode } = options;
	const worker = isCompiledBinary()
		? new Worker("./packages/coding-agent/src/tools/artifact-grep-worker.ts", { type: "module" })
		: new Worker(new URL("./artifact-grep-worker.ts", import.meta.url).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<SearchResult>();
	const abort = () => reject(signal.reason);
	const fail = () => reject(new Error("Artifact search worker failed"));
	try {
		worker.onmessage = event => resolve(event.data);
		worker.onerror = fail;
		worker.onmessageerror = fail;
		worker.addEventListener("close", fail, { once: true });
		signal.addEventListener("abort", abort, { once: true });
		worker.postMessage({
			content,
			options: { pattern, ignoreCase, multiline, contextBefore, contextAfter, maxCount, maxColumns, mode },
		} satisfies ArtifactGrepRequest);
		const result = await promise;
		if (result.error) throw new Error(result.error);
		return {
			matches: result.matches.map(match => ({ ...match, path: "" })),
			totalMatches: result.matchCount,
			filesWithMatches: result.matchCount > 0 ? 1 : 0,
			filesSearched: 1,
			limitReached: result.limitReached,
		};
	} finally {
		signal.removeEventListener("abort", abort);
		worker.terminate();
	}
}
