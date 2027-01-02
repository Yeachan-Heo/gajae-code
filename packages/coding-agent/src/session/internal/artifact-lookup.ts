import * as fsSync from "node:fs";
import { artifactFileId } from "../artifact-filename";

/** Claim content is a single payload filename; larger content is malformed. */
export const MAX_ARTIFACT_CLAIM_BYTES = 4096;

/** A payload filename longer than NAME_MAX cannot exist on mainstream filesystems. */
export const MAX_ARTIFACT_FILENAME_BYTES = 255;

export type ParsedArtifactClaim = { kind: "empty" } | { kind: "named"; filename: string } | { kind: "invalid" };

export function parseArtifactClaimBytes(bytes: Uint8Array, id: string): ParsedArtifactClaim {
	if (bytes.byteLength === 0) return { kind: "empty" };
	if (bytes.byteLength > MAX_ARTIFACT_CLAIM_BYTES) return { kind: "invalid" };
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { kind: "invalid" };
	}
	if (!/^[a-zA-Z0-9_.-]+$/.test(text)) return { kind: "invalid" };
	if (Buffer.byteLength(text, "utf8") > MAX_ARTIFACT_FILENAME_BYTES) return { kind: "invalid" };
	if (artifactFileId(text) !== id) return { kind: "invalid" };
	return { kind: "named", filename: text };
}

export interface LookupClaimIdentity {
	readonly ino: bigint;
	readonly ctimeNs: bigint;
}

export type LegacyArtifactEntry =
	| { kind: "file"; filename: string; claimed: boolean; claim?: LookupClaimIdentity }
	| { kind: "ambiguous" }
	| { kind: "claimOnly" };

export type LegacyArtifactBuildEntry =
	| { kind: "file"; id: string; filename: string; claimed: boolean; claim?: LookupClaimIdentity }
	| { kind: "ambiguous"; id: string }
	| { kind: "claimOnly"; id: string };

const ENTRY_CLAIMED_FILE = 1;
const ENTRY_UNCLAIMED_FILE = 2;
const ENTRY_AMBIGUOUS = 3;
const ENTRY_CLAIM_ONLY = 4;

/**
 * Compact immutable per-ID legacy view built from one root listing. Records are
 * packed as [kind][idLen u16][id][nameLen u16][name], sorted by exact ID
 * spelling, with a uint32 offset table. This keeps 50k short legacy names near
 * 1.5 MB instead of retaining a JS Map of 50k strings/pairs.
 */
export class LegacyArtifactMap {
	readonly #blob: Buffer;
	readonly #offsets: Uint32Array;
	readonly #count: number;

	constructor(blob: Buffer, offsets: Uint32Array, count: number) {
		this.#blob = blob;
		this.#offsets = offsets;
		this.#count = count;
	}

	static build(entries: readonly LegacyArtifactBuildEntry[]): LegacyArtifactMap {
		const sorted = entries.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		const chunks: Buffer[] = [];
		const offsets = new Uint32Array(sorted.length + 1);
		let total = 0;
		for (let index = 0; index < sorted.length; index++) {
			const entry = sorted[index]!;
			const idBytes = Buffer.from(entry.id, "utf8");
			const nameBytes = entry.kind === "file" ? Buffer.from(entry.filename, "utf8") : undefined;
			const claimedClaim = entry.kind === "file" && entry.claimed ? entry.claim : undefined;
			const length =
				1 + 2 + idBytes.byteLength + (nameBytes ? 2 + nameBytes.byteLength : 0) + (claimedClaim ? 16 : 0);
			const record = Buffer.allocUnsafe(length);
			offsets[index] = total;
			record[0] =
				entry.kind === "ambiguous"
					? ENTRY_AMBIGUOUS
					: entry.kind === "claimOnly"
						? ENTRY_CLAIM_ONLY
						: claimedClaim
							? ENTRY_CLAIMED_FILE
							: ENTRY_UNCLAIMED_FILE;
			record.writeUInt16BE(idBytes.byteLength, 1);
			idBytes.copy(record, 3);
			if (nameBytes) {
				const nameLengthOffset = 3 + idBytes.byteLength;
				record.writeUInt16BE(nameBytes.byteLength, nameLengthOffset);
				nameBytes.copy(record, nameLengthOffset + 2);
				if (claimedClaim) {
					const identityOffset = nameLengthOffset + 2 + nameBytes.byteLength;
					record.writeBigUInt64BE(BigInt.asUintN(64, claimedClaim.ino), identityOffset);
					record.writeBigUInt64BE(BigInt.asUintN(64, claimedClaim.ctimeNs), identityOffset + 8);
				}
			}
			chunks.push(record);
			total += length;
		}
		offsets[sorted.length] = total;
		return new LegacyArtifactMap(Buffer.concat(chunks, total), offsets, sorted.length);
	}

	get(id: string): LegacyArtifactEntry | undefined {
		if (this.#count === 0 || Buffer.byteLength(id, "utf8") > MAX_ARTIFACT_FILENAME_BYTES - 1) return undefined;
		const target = Buffer.from(id, "utf8");
		let low = 0;
		let high = this.#count - 1;
		while (low <= high) {
			const mid = (low + high) >>> 1;
			const start = this.#offsets[mid]!;
			const idLength = this.#blob.readUInt16BE(start + 1);
			const recordId = this.#blob.subarray(start + 3, start + 3 + idLength);
			const comparison = Buffer.compare(recordId, target);
			if (comparison === 0) {
				const kind = this.#blob[start]!;
				if (kind === ENTRY_AMBIGUOUS) return { kind: "ambiguous" };
				if (kind === ENTRY_CLAIM_ONLY) return { kind: "claimOnly" };
				const nameLengthOffset = start + 3 + idLength;
				const nameLength = this.#blob.readUInt16BE(nameLengthOffset);
				const nameStart = nameLengthOffset + 2;
				const filename = this.#blob.toString("utf8", nameStart, nameStart + nameLength);
				if (kind === ENTRY_CLAIMED_FILE) {
					const identityOffset = nameStart + nameLength;
					return {
						kind: "file",
						filename,
						claimed: true,
						claim: {
							ino: this.#blob.readBigUInt64BE(identityOffset),
							ctimeNs: this.#blob.readBigUInt64BE(identityOffset + 8),
						},
					};
				}
				return { kind: "file", filename, claimed: false };
			}
			if (comparison < 0) low = mid + 1;
			else high = mid - 1;
		}
		return undefined;
	}
}

export interface LookupRootStamp {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

export function captureLookupRootStamp(rootPath: string): LookupRootStamp | null {
	const stat = fsSync.lstatSync(rootPath, { bigint: true, throwIfNoEntry: false });
	if (!stat) return null;
	return { dev: stat.dev, ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

export function sameLookupRootStamp(a: LookupRootStamp, b: LookupRootStamp): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export type LookupClaimRead =
	| { kind: "absent" }
	| { kind: "empty"; identity: LookupClaimIdentity }
	| { kind: "named"; filename: string }
	| { kind: "invalid" };

export interface ArtifactLookupAccess<T> {
	readClaim(id: string): LookupClaimRead;
	verifyLeaf(filename: string): T | null;
	listDirect(id: string): Promise<T | null>;
	ensureLegacyState(refresh: boolean): Promise<boolean>;
	legacyEntry(id: string): LegacyArtifactEntry | undefined;
	rootStampChanged(): boolean;
	listingStampChanged(): boolean;
}

const AMBIGUOUS = (id: string) => new Error(`artifact://${id} ambiguous id`);

function needsCachedRefresh(
	entry: LegacyArtifactEntry | undefined,
	claim: LookupClaimRead,
	access: ArtifactLookupAccess<unknown>,
): boolean {
	if (claim.kind === "absent" && entry === undefined) return access.listingStampChanged();
	if (access.rootStampChanged()) return true;
	if (claim.kind === "empty") {
		if (entry === undefined) return true;
		if (entry.kind === "claimOnly") return true;
		if (entry.kind === "file" && entry.claimed && entry.claim) {
			return entry.claim.ino !== claim.identity.ino || entry.claim.ctimeNs !== claim.identity.ctimeNs;
		}
		return false;
	}
	return entry?.kind === "claimOnly";
}

/**
 * Resolve one numeric artifact ID against its claim and the shared legacy map.
 * A named claim names its payload directly with no root listing. Other lookups
 * use the map from a completed listing and refresh at most once when evidence
 * shows it may be stale.
 */
export async function resolveArtifactById<T>(id: string, access: ArtifactLookupAccess<T>): Promise<T | null> {
	if (Buffer.byteLength(id, "utf8") > MAX_ARTIFACT_FILENAME_BYTES - 1) return null;
	const claim = access.readClaim(id);
	if (claim.kind === "named") {
		try {
			return access.verifyLeaf(claim.filename) ?? access.listDirect(id);
		} catch (error) {
			// A directory deep enough to push the joined path past PATH_MAX still lists on dev when
			// the named payload is missing; an existing payload keeps the same path error below.
			if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENAMETOOLONG") throw error;
			return access.listDirect(id);
		}
	}
	if (claim.kind === "invalid") return access.listDirect(id);

	let fresh = await access.ensureLegacyState(false);
	let entry = access.legacyEntry(id);

	// A payload without a claim can be removed by GC or gain a late duplicate
	// without changing its claim, so list directly on every later lookup.
	if (claim.kind === "absent" && entry?.kind === "file") {
		return fresh ? access.verifyLeaf(entry.filename) : access.listDirect(id);
	}

	if (!fresh && needsCachedRefresh(entry, claim, access)) {
		await access.ensureLegacyState(true);
		fresh = true;
		entry = access.legacyEntry(id);
	}

	if (entry?.kind === "ambiguous") throw AMBIGUOUS(id);
	if (entry?.kind !== "file") return null;
	if (fresh) return access.verifyLeaf(entry.filename);
	if (claim.kind === "empty" && (!entry.claimed || !entry.claim)) return access.listDirect(id);
	return access.verifyLeaf(entry.filename) ?? access.listDirect(id);
}
