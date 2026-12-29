import * as threads from "node:worker_threads";
import { readCommittedArtifactReadOnly } from "./artifact-group-store";
import type { ArtifactNamespaceBinding } from "./artifact-namespace";
import { ManagedSessionDescendantStore } from "./managed-session-storage";

const port = threads.parentPort;
if (!port) throw new Error("artifact_group_read_worker_requires_parent_port");

interface ArtifactGroupReadWorkerRequest {
	readonly binding: ArtifactNamespaceBinding;
	readonly id: number;
}

function read(binding: ArtifactNamespaceBinding, id: number) {
	if (process.platform !== "linux") throw new Error("artifact_group_read_worker_requires_linux");
	const owner = binding.owner;
	const parent = new ManagedSessionDescendantStore(
		owner,
		owner.canonicalPath,
		undefined,
		undefined,
		undefined,
		owner,
		"read-only",
	);
	try {
		return readCommittedArtifactReadOnly(parent, binding, id);
	} finally {
		parent.close();
	}
}

port.once("message", (request: ArtifactGroupReadWorkerRequest) => {
	try {
		const result = read(request.binding, request.id);
		if (result === null) {
			port.postMessage({ ok: true, result: null });
			return;
		}
		// Copy the exact returned bytes into a dedicated buffer. A pooled Buffer
		// would transfer unrelated slab bytes and expose bytes outside the item.
		const buffer = new ArrayBuffer(result.bytes.byteLength);
		const bytes = new Uint8Array(buffer);
		bytes.set(result.bytes);
		port.postMessage({ ok: true, result: { item: result.item, bytes } }, [buffer]);
	} catch {
		port.postMessage({ ok: false });
	}
});
