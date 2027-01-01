import * as crypto from "node:crypto";
import { isEmbeddedCompiledModule } from "@gajae-code/utils/env";
import { sameIdentity } from "../../sdk/session-readonly/inspection";
import { type ArtifactGroupIdentity, validateArtifactGroupIdentity } from "./artifact-group-record";
import type { ArtifactGroupBody } from "./artifact-group-store";
import {
	captureHostedArtifactCreation,
	captureHostedArtifactState,
	type HostedArtifactTarget,
} from "./artifact-host-checkpoint";
import { assertEmptyControl } from "./artifact-id-control";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

export interface HostedArtifactWriter {
	readonly generation: string;
	publish(
		attemptId: string,
		slots: readonly (ArtifactGroupBody | null)[],
		signal: AbortSignal,
	): Promise<ArtifactGroupIdentity>;
	close(): Promise<void>;
}

export interface PreparedHostedArtifactWriter {
	readonly target: HostedArtifactTarget;
	start(signal: AbortSignal): Promise<HostedArtifactWriter>;
}

export interface WriterIssue {
	kind: "issue";
	host: ManagedDirectoryRoot;
	parent: ManagedDirectoryRoot;
	witness: ManagedDirectoryRoot;
	transcripts: ManagedDirectoryRoot;
	sessionId: string;
	name: string;
	cwd: string;
	filesystemScope?: "cwd";
}

export type WriterRequest =
	| WriterIssue
	| { kind: "publish"; attemptId: string; slots: (ArtifactGroupBody | null)[] }
	| { kind: "close" };
export type WriterReply =
	| { kind: "issued"; generation: string }
	| { kind: "published"; transaction: ArtifactGroupIdentity }
	| { kind: "closed" }
	| { kind: "refused" }
	| null;

// Bound both the synchronous snapshot and the structured clone. Never transfer
// a caller's backing buffer or queue a second publication behind a native write.
function snapshot(slots: readonly (ArtifactGroupBody | null)[]): (ArtifactGroupBody | null)[] {
	if (!Array.isArray(slots)) throw new RangeError("invalid_artifact_id_count");
	const count = slots.length;
	if (!Number.isSafeInteger(count) || count < 1 || count > 64) throw new RangeError("invalid_artifact_id_count");
	const result: (ArtifactGroupBody | null)[] = [];
	let remaining = 1024 * 1024;
	for (let i = 0; i < count; i++) {
		const slot = slots[i];
		if (slot === null) {
			result.push(null);
			continue;
		}
		const { tool, bytes } = slot;
		if (typeof tool !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool) || !(bytes instanceof Uint8Array))
			throw new Error("invalid_artifact_group_body");
		// Use the intrinsic length even for Buffer subclasses with shadowed fields.
		const prototype = Object.getPrototypeOf(Uint8Array.prototype);
		const size: number = Reflect.get(prototype, "byteLength", bytes);
		if (!(Reflect.get(prototype, "buffer", bytes) instanceof ArrayBuffer) || size > remaining)
			throw new RangeError("artifact_group_capacity_exceeded");
		remaining -= size;
		result.push({ tool, bytes: new Uint8Array(bytes) });
	}
	return result;
}

let active = false;

/** Offline provisioning only. The four inputs are fresh, exclusive containers,
 * not the session stores. Keep them open and exclude other writers and GC until
 * close settles. Retain target identities before start, and UUIDs before publish.
 * Never repeat provisioning or retry a dispatched operation after any failure. */
export function prepareHostedArtifactWriter(
	containers: HostedArtifactTarget,
	cwd: string,
	filesystemScope?: "cwd",
): PreparedHostedArtifactWriter {
	const source = captureHostedArtifactCreation(containers, cwd, filesystemScope);
	const owners = [source.host, source.parent, source.witness, source.transcripts];
	for (const store of owners) store.assertArtifactNamespaceOwner();
	for (const store of owners) assertEmptyControl(store);
	// Claim each empty envelope before creating any children. An incomplete
	// provisioning remains fenced; its marker is not a namespace receipt.
	const marker = Buffer.from(`writer:v1:${crypto.randomUUID()}`);
	const claims = owners.map(store => {
		store.publishNoReplaceSync("artifact-generation", marker, "artifact-id-control");
		const claim = store.readExpectedBounded("artifact-generation", marker.length);
		if (!claim || !marker.equals(claim.bytes)) throw new Error("artifact_writer_refused");
		return { store, identity: claim.identity };
	});
	const checkOwners = () => {
		for (const { store, identity } of claims) {
			store.assertArtifactNamespaceOwner();
			const claim = store.readExpectedBounded("artifact-generation", marker.length);
			if (!claim || !sameIdentity(claim.identity, identity) || !marker.equals(claim.bytes))
				throw new Error("artifact_writer_refused");
		}
	};
	function provision(store: ManagedSessionDescendantStore) {
		const root = store.ensureDirectory("writer");
		return new ManagedSessionDescendantStore(
			root,
			root.canonicalPath,
			undefined,
			undefined,
			undefined,
			root,
			"read-only",
		);
	}
	const { sessionId, name } = source;
	const target = Object.freeze({
		sessionId,
		name,
		host: provision(source.host),
		parent: provision(source.parent),
		witness: provision(source.witness),
		transcripts: provision(source.transcripts),
	});
	const issue: WriterIssue = {
		kind: "issue",
		sessionId,
		name,
		cwd,
		filesystemScope,
		host: target.host.subtreeRootAuthority,
		parent: target.parent.subtreeRootAuthority,
		witness: target.witness.subtreeRootAuthority,
		transcripts: target.transcripts.subtreeRootAuthority,
	};
	let consumed = false;
	return Object.freeze({
		target,
		async start(signal: AbortSignal): Promise<HostedArtifactWriter> {
			if (consumed) throw new Error("artifact_writer_closed");
			consumed = true;
			signal.throwIfAborted();
			checkOwners();
			signal.throwIfAborted();
			if (active) throw new Error("artifact_writer_busy");
			const worker = isEmbeddedCompiledModule()
				? new Worker("./packages/coding-agent/src/session/internal/artifact-hosted-writer-worker.ts", {
						type: "module",
					})
				: new Worker(new URL("./artifact-hosted-writer-worker.ts", import.meta.url).href, { type: "module" });
			active = true;
			return launch(worker, issue, target, checkOwners, signal);
		},
	});
}

async function launch(
	worker: Worker,
	issue: WriterIssue,
	target: HostedArtifactTarget,
	checkOwners: () => void,
	lifetime: AbortSignal,
): Promise<HostedArtifactWriter> {
	const stopped = Promise.withResolvers<void>();
	let pending: ((reply: WriterReply) => void) | undefined;
	let closing = false;
	let busy = false;
	const fail = () => {
		closing = true;
		worker.terminate();
	};
	const send = (message: WriterRequest) => {
		try {
			worker.postMessage(message);
		} catch {
			fail();
		}
	};
	const close = () => {
		if (!closing) {
			closing = true;
			if (!pending) send({ kind: "close" });
		}
		return stopped.promise;
	};
	worker.addEventListener(
		"close",
		() => {
			closing = true;
			active = false;
			lifetime.removeEventListener("abort", close);
			pending?.(null);
			pending = undefined;
			stopped.resolve();
		},
		{ once: true },
	);
	worker.onerror = fail;
	worker.onmessageerror = fail;
	worker.onmessage = (event: MessageEvent<WriterReply>) => {
		const reply = event.data;
		if (!reply || reply.kind === "closed" || !pending) {
			fail();
			return;
		}
		const resolve = pending;
		pending = undefined;
		resolve(reply);
		if (reply.kind === "refused") {
			fail();
			return;
		}
		if (closing) send({ kind: "close" });
	};
	const exchange = (request: WriterRequest) => {
		const result = Promise.withResolvers<WriterReply>();
		pending = result.resolve;
		send(request);
		return result.promise;
	};
	const stopWithError = async (reason = "artifact_writer_unknown"): Promise<never> => {
		await close();
		throw new Error(reason);
	};
	let generation: string;
	try {
		lifetime.addEventListener("abort", close, { once: true });
		if (lifetime.aborted) return stopWithError("artifact_writer_refused");
		const reply = await exchange(issue);
		if (reply?.kind === "refused") return stopWithError("artifact_writer_refused");
		if (reply?.kind !== "issued" || closing || lifetime.aborted) return stopWithError();
		checkOwners();
		const state = captureHostedArtifactState(target);
		if (state.generation !== reply.generation || state.nextId !== 0n) return stopWithError();
		generation = state.generation;
	} catch {
		return stopWithError();
	}
	let nextId = 0n;
	const writer: HostedArtifactWriter = {
		generation,
		close,
		async publish(attemptId, slots, signal) {
			if (closing) throw new Error("artifact_writer_closed");
			if (busy) throw new Error("artifact_writer_busy");
			busy = true;
			try {
				signal.throwIfAborted();
				if (
					typeof attemptId !== "string" ||
					!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attemptId)
				)
					throw new Error("invalid_private_artifact_attempt");
				const copy = snapshot(slots);
				try {
					checkOwners();
				} catch {
					return stopWithError("artifact_writer_refused");
				}
				signal.throwIfAborted();
				if (closing || lifetime.aborted) throw new Error("artifact_writer_closed");
				// After dispatch cancellation cannot establish non-publication. Drain
				// before releasing custody; do not race the writer with a retry.
				try {
					const reply = await exchange({ kind: "publish", attemptId, slots: copy });
					if (reply?.kind !== "published" || signal.aborted || lifetime.aborted) return stopWithError();
					checkOwners();
					const tx = validateArtifactGroupIdentity(reply.transaction);
					if (tx.generation !== generation || BigInt(tx.start) !== nextId || tx.count !== copy.length)
						return stopWithError();
					nextId += BigInt(tx.count);
					const after = captureHostedArtifactState(target);
					if (after.generation !== generation || after.nextId !== nextId || signal.aborted || lifetime.aborted)
						return stopWithError();
					return tx;
				} catch {
					return stopWithError();
				}
			} finally {
				busy = false;
			}
		},
	};
	return Object.freeze(writer);
}
