import { isDeepStrictEqual } from "node:util";
import * as threads from "node:worker_threads";
import type { AcceptedSearchRequest, AcceptedSearchResult } from "./accepted-artifact-search";
import { ApprovedArtifactSearch } from "./approved-artifact-search";
import { type ArtifactAcceptanceTarget, inspectAcceptedArtifactGroup } from "./artifact-acceptance";
import { readCommittedArtifactReadOnly } from "./artifact-group-store";
import { readArtifactSessionReceipt } from "./artifact-issuance-receipt";
import { ARTIFACT_SEARCH_MAX_BODY_BYTES } from "./artifact-search-index";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

const port = threads.parentPort;
if (!port) throw new Error("artifact_search_requires_worker");

async function search(
	request: AcceptedSearchRequest,
	target: ArtifactAcceptanceTarget,
): Promise<AcceptedSearchResult | null> {
	const { parent, witness, sessionId, generation } = target;
	const group = await inspectAcceptedArtifactGroup(target);
	if (!group || !isDeepStrictEqual(group.transaction, request.transaction)) return null;
	const binding = readArtifactSessionReceipt(parent, witness, sessionId);
	if (binding.generation !== generation) return null;
	const approved = new Set(request.approvedIds);
	const members = new Map(
		group.items
			.filter(item => approved.has(item.id) && item.size <= ARTIFACT_SEARCH_MAX_BODY_BYTES)
			.map(item => [String(item.id), item]),
	);
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	// This worker owns one frozen approval snapshot. The caller checks its live
	// lease again before returning; no partial results cross that boundary.
	const index = new ApprovedArtifactSearch({
		sessionId,
		plainSecrets: request.plainSecrets,
		isCurrent: () => {
			parent.assertBound();
			witness.assertBound();
			target.transcripts.assertBound();
			return true;
		},
		readApproved: (owner, id) => {
			const member = members.get(id);
			if (owner !== sessionId || !member) return null;
			const current = readCommittedArtifactReadOnly(parent, binding, member.id);
			if (!current || !isDeepStrictEqual(current.item, member)) return null;
			const body = decoder.decode(current.bytes);
			if (body.includes("\0")) return null;
			return { id, generation, digest: member.digest, body };
		},
	});
	try {
		const query = request.query.trim();
		if (!/^(?:\d+$|artifact:)/i.test(query)) {
			for (const id of members.keys()) index.enqueue(id);
			await index.drain();
		}
		const result = index.search(request.query);
		return isDeepStrictEqual(group, await inspectAcceptedArtifactGroup(target)) ? result : null;
	} finally {
		index.close();
	}
}

port.once("message", async (request: AcceptedSearchRequest) => {
	const handles: ManagedSessionDescendantStore[] = [];
	function open(root: ManagedDirectoryRoot) {
		const handle = new ManagedSessionDescendantStore(
			root,
			root.canonicalPath,
			undefined,
			undefined,
			undefined,
			root,
			"read-only",
		);
		handles.push(handle);
		return handle;
	}
	try {
		const { sessionId, generation, attemptId, name, transcriptId } = request;
		const target = {
			parent: open(request.parent),
			witness: open(request.witness),
			transcripts: open(request.transcripts),
			sessionId,
			generation,
			attemptId,
			name,
			transcriptId,
		};
		port.postMessage(await search(request, target));
	} catch {
		// Never forward private file names, transcript details, or raw reader errors.
		port.postMessage(null);
	} finally {
		for (const handle of handles) handle.close();
	}
});
