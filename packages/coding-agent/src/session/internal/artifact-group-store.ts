import * as crypto from "node:crypto";
import { MANAGED_SESSION_READ_RANGE_MAX_BYTES, type ManagedFileIdentity } from "../../sdk/session-readonly/inspection";
import type { SessionStorageStat } from "../../sdk/session-readonly/storage";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupItem,
	encodeArtifactGroup,
	inspectArtifactReference,
	MAX_ARTIFACT_GROUP_COMMIT_BYTES,
	MAX_ARTIFACT_REFERENCE_BYTES,
	verifyArtifactMembership,
} from "./artifact-group-record";
import { type ArtifactNamespaceBinding, openArtifactNamespace } from "./artifact-namespace";
import type { ManagedSessionDescendantStore } from "./managed-session-storage";

/** Offline, retained Linux only. A null slot consumes an ID without publishing a body. */
export interface ArtifactGroupBody {
	readonly tool: string;
	readonly bytes: Uint8Array;
}

export class ArtifactGroupPublicationError extends Error {
	constructor(
		readonly transaction: ArtifactGroupIdentity,
		readonly visibility: "unpublished" | "unknown",
		cause: unknown,
	) {
		super(`artifact_group_${visibility}`, { cause });
	}
}

function hash(bytes: Uint8Array | string): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function fingerprint(stat: ManagedFileIdentity | SessionStorageStat): string {
	if (stat.nlink !== 1n) throw new Error("artifact_group_identity_changed");
	return hash([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
}

/** Six radix-256 directories above a bucket of at most 64 IDs. */
function bucketPath(id: number): string {
	if (!Number.isSafeInteger(id) || id < 0) throw new RangeError("invalid_artifact_id");
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return `shards/${hex.match(/../g)!.join("/")}`;
}

function readLeaf(store: ManagedSessionDescendantStore, name: string, limit: number, expected?: string): Buffer | null {
	const descriptor = store.captureArtifactDescriptor(name);
	if (!descriptor) return null;
	if (descriptor.size > limit || (expected && fingerprint(descriptor) !== expected))
		throw new Error("artifact_group_identity_changed");
	return Buffer.from(store.readRangeExpectedSync(name, 0, descriptor.size, descriptor).bytes);
}

/** Exact reads only retain existing buckets. Never create paths or fall back to legacy files. */
export function readCommittedArtifact(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	id: number,
): { item: ArtifactGroupItem; bytes: Uint8Array } | null {
	openArtifactNamespace(parent, binding).close();
	const payload = parent.retainExistingSubtree("artifacts-v2/payload", binding.payload);
	try {
		const shard = payload.retainSubtreeIfPresent(bucketPath(id));
		if (!shard) return null;
		try {
			const reference = readLeaf(shard, `${id}.ref`, MAX_ARTIFACT_REFERENCE_BYTES);
			if (!reference) return null;
			const group = inspectArtifactReference(reference, binding.generation, id);
			const anchor = payload.retainSubtreeIfPresent(bucketPath(group.start));
			if (!anchor) throw new Error("artifact_group_anchor_missing");
			try {
				const name = `${group.start}.commit`;
				const commit = readLeaf(anchor, name, MAX_ARTIFACT_GROUP_COMMIT_BYTES);
				if (!commit) return null;
				const item = verifyArtifactMembership(reference, commit, binding.generation, id);
				const bytes = readLeaf(
					shard,
					`${id}.body`,
					Math.min(item.size, MANAGED_SESSION_READ_RANGE_MAX_BYTES),
					item.identity,
				);
				if (!bytes || bytes.length !== item.size || hash(bytes) !== item.digest)
					throw new Error("artifact_group_body_changed");
				if (
					!readLeaf(shard, `${id}.ref`, reference.length)?.equals(reference) ||
					!readLeaf(anchor, name, commit.length)?.equals(commit)
				)
					throw new Error("artifact_group_changed");
				return { item, bytes };
			} finally {
				anchor.close();
			}
		} finally {
			shard.close();
		}
	} finally {
		payload.close();
		openArtifactNamespace(parent, binding).close();
	}
}

/** Publish one bounded, already validated attempt. No automatic retry or cleanup on any error. */
export function publishArtifactGroup(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	slots: readonly (ArtifactGroupBody | null)[],
): ArtifactGroupIdentity {
	const count = slots.length;
	if (!Number.isSafeInteger(count) || count < 1 || count > 4096) throw new RangeError("invalid_artifact_id_count");
	let total = 0;
	const bodies: { offset: number; tool: string; bytes: Buffer; digest: string }[] = [];
	for (let offset = 0; offset < count; offset++) {
		const slot = slots[offset];
		if (slot === null) continue;
		const { tool, bytes } = slot;
		if (typeof tool !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool) || !(bytes instanceof Uint8Array))
			throw new Error("invalid_artifact_group_body");
		total += bytes.byteLength;
		if (total > MANAGED_SESSION_READ_RANGE_MAX_BYTES) throw new RangeError("artifact_group_capacity_exceeded");
		const captured = Buffer.from(bytes);
		bodies.push({ offset, tool, bytes: captured, digest: hash(captured) });
	}
	const group = crypto.randomUUID();
	const namespace = openArtifactNamespace(parent, binding);
	const payload = parent.retainExistingSubtree("artifacts-v2/payload", binding.payload);
	try {
		const start = namespace.reserve(count);
		const transaction = Object.freeze({ generation: binding.generation, group, start, count });
		let committing = false;
		try {
			const shards = new Map<string, ManagedSessionDescendantStore>();
			function shard(id: number): ManagedSessionDescendantStore {
				const key = bucketPath(id);
				let result = shards.get(key);
				if (!result) {
					result = payload.retainSubtreeIfPresent(key) ?? payload.deriveSubtree(key);
					shards.set(key, result);
				}
				return result;
			}
			try {
				const anchor = shard(start);
				const intent = Buffer.from(
					JSON.stringify({
						transaction,
						bodies: bodies.map(({ offset, tool, digest, bytes }) => ({
							offset,
							tool,
							digest,
							size: bytes.length,
						})),
					}),
				);
				const journal = anchor.publishImmutableArtifact(`${start}.intent`, intent);
				const members = bodies.map(({ offset, tool, bytes, digest }) => {
					const id = start + offset;
					const published = shard(id).publishImmutableArtifact(`${id}.body`, bytes);
					return {
						id,
						tool,
						size: bytes.length,
						digest,
						identity: fingerprint(published),
						untrusted: tool.toLowerCase() === "ssh",
					};
				});
				const { references, commit } = encodeArtifactGroup(transaction, members);
				const proofs = new Map<number, string>();
				for (const [id, bytes] of references) {
					proofs.set(id, fingerprint(shard(id).publishImmutableArtifact(`${id}.ref`, bytes)));
				}
				function verifyWriteSet(): void {
					for (const item of members) {
						const store = shard(item.id);
						const stat = store.captureArtifactDescriptor(`${item.id}.body`);
						const reference = store.captureArtifactDescriptor(`${item.id}.ref`);
						if (
							!stat ||
							fingerprint(stat) !== item.identity ||
							!reference ||
							fingerprint(reference) !== proofs.get(item.id)
						)
							throw new Error("artifact_group_changed");
					}
					if (!readLeaf(anchor, `${start}.intent`, intent.length, fingerprint(journal))?.equals(intent))
						throw new Error("artifact_group_intent_changed");
					openArtifactNamespace(parent, binding).close();
				}
				verifyWriteSet();
				committing = true;
				const marker = anchor.publishImmutableArtifact(`${start}.commit`, commit);
				verifyWriteSet();
				if (
					!readLeaf(anchor, `${start}.commit`, MAX_ARTIFACT_GROUP_COMMIT_BYTES, fingerprint(marker))?.equals(
						commit,
					)
				)
					throw new Error("artifact_group_commit_changed");
				return transaction;
			} finally {
				for (const store of shards.values()) store.close();
			}
		} catch (error) {
			throw new ArtifactGroupPublicationError(transaction, committing ? "unknown" : "unpublished", error);
		}
	} finally {
		payload.close();
		namespace.close();
	}
}
