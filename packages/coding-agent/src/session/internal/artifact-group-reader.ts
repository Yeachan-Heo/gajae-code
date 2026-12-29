import { isEmbeddedCompiledModule } from "@gajae-code/utils/env";
import type { ArtifactGroupItem } from "./artifact-group-record";
import { type ArtifactNamespaceBinding, openArtifactNamespace } from "./artifact-namespace";
import type { ManagedSessionDescendantStore } from "./managed-session-storage";

type GroupRead = { item: ArtifactGroupItem; bytes: Uint8Array } | null;
type Reply = { ok: true; result: GroupRead } | { ok: false };

// A group body may be 64 MiB. Do not queue readers or admit another large
// allocation until the old thread has exited, even if its caller cancelled.
const MAX_READERS = 2;
let active = 0;

/**
 * Offload a committed body read, not a grant of authority. The trusted owner
 * supplies its private issuance receipt. Revalidate that retained capability
 * on both sides of the handoff; the worker never opens a recovery domain.
 */
export async function readCommittedArtifactAsync(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	id: number,
	signal: AbortSignal,
): Promise<GroupRead> {
	signal.throwIfAborted();
	if (!Number.isSafeInteger(id) || id < 0 || Object.is(id, -0)) throw new RangeError("invalid_artifact_id");
	if (active >= MAX_READERS) throw new Error("artifact_read_busy");
	const receipt = structuredClone(binding);
	openArtifactNamespace(parent, receipt).close();
	signal.throwIfAborted();
	// Snapshotting a receipt may invoke getters that re-enter this reader.
	if (active >= MAX_READERS) throw new Error("artifact_read_busy");
	const worker = isEmbeddedCompiledModule()
		? new Worker("./packages/coding-agent/src/session/internal/artifact-group-read-worker.ts", { type: "module" })
		: new Worker(new URL("./artifact-group-read-worker.ts", import.meta.url).href, { type: "module" });
	active++;
	const { promise, resolve, reject } = Promise.withResolvers<Reply>();
	let response: Reply | undefined;
	const abort = () => reject(signal.reason);
	const fail = () => reject(new Error("artifact_read_worker_failed"));
	worker.addEventListener(
		"close",
		() => {
			active--;
			if (response) resolve(response);
			else fail();
		},
		{ once: true },
	);
	try {
		worker.onerror = fail;
		worker.onmessageerror = fail;
		// A successful await must free its slot for the caller's next read.
		// Abort still rejects immediately, even if native work outlives terminate().
		worker.onmessage = event => {
			response = event.data;
			worker.terminate();
		};
		signal.addEventListener("abort", abort, { once: true });
		worker.postMessage({ binding: receipt, id });
		const reply = await promise;
		signal.throwIfAborted();
		if (!reply.ok) throw new Error("artifact_group_read_refused");
		try {
			openArtifactNamespace(parent, receipt).close();
		} catch (cause) {
			throw new Error("artifact_read_authority_changed", { cause });
		}
		return reply.result;
	} finally {
		signal.removeEventListener("abort", abort);
		if (!response) worker.terminate();
	}
}
