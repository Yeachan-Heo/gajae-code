import { isDeepStrictEqual } from "node:util";
import * as threads from "node:worker_threads";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import type { AcceptedSearchRequest, AcceptedSearchResult } from "./accepted-artifact-search";
import { ApprovedArtifactSearch } from "./approved-artifact-search";
import {
	type ArtifactAcceptanceTarget,
	type HostedArtifactAcceptanceTarget,
	inspectAcceptedArtifactGroup,
	inspectAcceptedHostedArtifactGroup,
} from "./artifact-acceptance";
import { readCommittedArtifactReadOnly } from "./artifact-group-store";
import { readArtifactSessionReceipt } from "./artifact-issuance-receipt";
import { ARTIFACT_SEARCH_MAX_BODY_BYTES } from "./artifact-search-index";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

const port = threads.parentPort;
if (!port) throw new Error("artifact_search_requires_worker");

async function search(
	request: AcceptedSearchRequest,
	target: ArtifactAcceptanceTarget | HostedArtifactAcceptanceTarget,
): Promise<AcceptedSearchResult | null> {
	const { parent, witness, sessionId, generation } = "owner" in target ? target.owner : target;
	// The caller terminates this disposable worker on revocation. The owner's
	// local AbortSignal is not a transferable capability.
	const lifetime = new AbortController();
	port?.once("close", () => lifetime.abort());
	const inspect =
		"owner" in target
			? () => inspectAcceptedHostedArtifactGroup(target, lifetime.signal)
			: () => inspectAcceptedArtifactGroup(target);
	const group = await inspect();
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
		secretEntries: request.secretEntries,
		isCurrent: () => {
			parent.assertBound();
			witness.assertBound();
			target.transcripts.assertBound();
			if ("owner" in target) {
				target.owner.host.assertBound();
				target.owner.transcripts.assertBound();
			}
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
		const delivered: AcceptedSearchResult = {
			kind: result.kind,
			hits: result.hits.map(({ id, snippet }) => ({
				id,
				snippet: index.redact(sanitizeDisplayLine(snippet.replace(/[\t\u2028\u2029]+/gu, " "))),
			})),
		};
		return isDeepStrictEqual(group, await inspect()) ? delivered : null;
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
		const owner = { parent: open(request.parent), witness: open(request.witness), sessionId, generation, attemptId };
		const child = { transcripts: open(request.transcripts), name, transcriptId };
		const { hosted } = request;
		const target =
			hosted === null
				? { ...owner, ...child }
				: {
						...child,
						owner: {
							...owner,
							host: open(hosted.host),
							transcripts: open(hosted.transcripts),
							name: hosted.name,
						},
					};
		port.postMessage(await search(request, target));
	} catch {
		// Never forward private file names, transcript details, or raw reader errors.
		port.postMessage(null);
	} finally {
		for (const handle of handles) handle.close();
	}
});
