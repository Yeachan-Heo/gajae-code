import * as threads from "node:worker_threads";
import { type SearchOptions, search } from "@gajae-code/natives";

export interface ArtifactGrepRequest {
	content: Uint8Array;
	options: SearchOptions;
}

const port = threads.parentPort;
if (!port) throw new Error("Artifact search worker requires a parent port");
port.once("message", ({ content, options }: ArtifactGrepRequest) => {
	// Native search reports regex failures in SearchResult.error. Never receive a path or manager.
	port.postMessage(search(content, options));
});
