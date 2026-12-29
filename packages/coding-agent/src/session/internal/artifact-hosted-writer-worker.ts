import * as threads from "node:worker_threads";
import { publishHostedArtifactAttempt } from "./artifact-group-store";
import {
	captureHostedArtifactCreation,
	captureHostedArtifactState,
	createHostedArtifactSession,
	type HostedArtifactTarget,
} from "./artifact-host-checkpoint";
import type { WriterIssue, WriterReply, WriterRequest } from "./artifact-hosted-writer";
import { checkEmptyArtifactDirectory } from "./artifact-id-control";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

// Private single-owner channel, never a path-based API for opening existing
// sessions. The trusted issuer has just provisioned the four empty children.
const port = threads.parentPort;
if (!port) throw new Error("artifact_writer_requires_worker");
const stores: ManagedSessionDescendantStore[] = [];
function openTarget(issue: WriterIssue, access: "read-only" | "read-write"): HostedArtifactTarget {
	function open(root: ManagedDirectoryRoot) {
		const store = new ManagedSessionDescendantStore(
			root,
			root.canonicalPath,
			undefined,
			undefined,
			undefined,
			root,
			access,
		);
		stores.push(store);
		if (access === "read-write") store.assertArtifactNamespaceOwner();
		return store;
	}
	return {
		host: open(issue.host),
		parent: open(issue.parent),
		witness: open(issue.witness),
		transcripts: open(issue.transcripts),
		sessionId: issue.sessionId,
		name: issue.name,
	};
}
function release() {
	for (const store of stores.splice(0).reverse()) store.close();
}

async function issueWriter(issue: WriterIssue) {
	// A writable open can sweep an existing recovery domain. Veto even a single
	// hidden entry in any root before the first such open. No concurrent tree
	// changes are permitted by the provisioning contract.
	try {
		const view = captureHostedArtifactCreation(openTarget(issue, "read-only"), issue.cwd, issue.filesystemScope);
		for (const store of [view.host, view.parent, view.witness, view.transcripts]) checkEmptyArtifactDirectory(store);
	} catch {
		return null;
	} finally {
		release();
	}
	const target = openTarget(issue, "read-write");
	await createHostedArtifactSession(target, issue.cwd, issue.filesystemScope);
	let state = captureHostedArtifactState(target);
	const generation = state.generation;
	if (state.nextId !== 0n) throw new Error("artifact_writer_refused");
	return {
		generation,
		publish({ attemptId, slots }: Extract<WriterRequest, { kind: "publish" }>) {
			state.check();
			const tx = publishHostedArtifactAttempt({ ...target, generation, attemptId }, slots);
			if (tx.generation !== generation || BigInt(tx.start) !== state.nextId)
				throw new Error("artifact_host_changed");
			state = captureHostedArtifactState(target);
			if (state.generation !== generation || state.nextId !== BigInt(tx.start) + BigInt(tx.count))
				throw new Error("artifact_host_changed");
			return tx;
		},
	};
}

port.once("close", release);
port.once("message", async (issue: WriterRequest) => {
	const reply = (value: WriterReply) => port.postMessage(value);
	const stop = (value: WriterReply) => {
		release();
		reply(value);
	};
	try {
		if (issue.kind !== "issue") return stop({ kind: "refused" });
		const writer = await issueWriter(issue);
		if (!writer) return stop({ kind: "refused" });
		const receive = (request: WriterRequest) => {
			try {
				if (request.kind !== "publish") return stop(request.kind === "close" ? { kind: "closed" } : null);
				const transaction = writer.publish(request);
				port.once("message", receive);
				reply({ kind: "published", transaction });
			} catch {
				stop(null);
			}
		};
		port.once("message", receive);
		reply({ kind: "issued", generation: writer.generation });
	} catch {
		stop(null);
	}
});
