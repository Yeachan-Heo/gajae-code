import { createHash } from "node:crypto";

export const MAX_ARTIFACT_REFERENCE_BYTES = 512;
export const MAX_ARTIFACT_GROUP_COMMIT_BYTES = 512 * 1024;

const MAX_ARTIFACT_GROUP_ITEMS = 4096;
const MAX_TOOL_BYTES = 64;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const TOOL_PATTERN = /^[A-Za-z0-9_-]+$/u;

const IDENTITY_KEYS = ["generation", "group", "start", "count"] as const;
const ITEM_KEYS = ["id", "tool", "size", "digest", "identity", "untrusted"] as const;
const REFERENCE_KEYS = ["version", "kind", "generation", "group", "start", "count", "item"] as const;
const COMMIT_KEYS = ["version", "kind", "generation", "group", "start", "count", "members"] as const;
const MEMBER_KEYS = ["id", "sha256"] as const;
const INTENT_SLOT_KEYS = ["tool", "size", "digest"] as const;

const UTF8_ENCODER = new TextEncoder();

export interface ArtifactGroupIdentity {
	readonly generation: string;
	readonly group: string;
	readonly start: number;
	readonly count: number;
}

export interface ArtifactGroupItem {
	readonly id: number;
	readonly tool: string;
	readonly size: number;
	readonly digest: string;
	readonly identity: string;
	readonly untrusted: boolean;
}

export interface ArtifactGroupIntentSlot {
	readonly tool: string;
	readonly size: number;
	readonly digest: string;
}

export interface ArtifactGroupReferenceRecord {
	readonly identity: ArtifactGroupIdentity;
	readonly item: ArtifactGroupItem;
}

interface CommitMember {
	readonly id: number;
	readonly sha256: string;
}

interface ParsedCommit {
	readonly identity: ArtifactGroupIdentity;
	readonly members: readonly CommitMember[];
}

function fail(code: string): never {
	throw new Error(code);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function requireExactRecord(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
	if (!isPlainRecord(value)) return fail(code);
	const names = Object.getOwnPropertyNames(value);
	if (names.length !== keys.length || Object.getOwnPropertySymbols(value).length !== 0) return fail(code);
	for (const key of keys) {
		if (!Object.hasOwn(value, key)) return fail(code);
	}
	return value;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_PATTERN.test(value);
}

function isSha256Hex(value: unknown): value is string {
	return typeof value === "string" && SHA256_PATTERN.test(value);
}

function validateIdentityValues(
	generation: unknown,
	group: unknown,
	start: unknown,
	count: unknown,
	code: string,
): ArtifactGroupIdentity {
	if (!isUuid(generation) || !isUuid(group)) return fail(code);
	if (!isSafeNonNegativeInteger(start)) return fail(code);
	if (!isSafeNonNegativeInteger(count) || count < 1 || count > MAX_ARTIFACT_GROUP_ITEMS) return fail(code);
	// Keep the inclusive end ID exactly representable: start + count - 1 <= MAX_SAFE_INTEGER.
	if (start > Number.MAX_SAFE_INTEGER - (count - 1)) return fail(code);
	return { generation, group, start, count };
}

function validateIdentity(value: unknown, code: string): ArtifactGroupIdentity {
	const record = requireExactRecord(value, IDENTITY_KEYS, code);
	const { generation, group, start, count } = record;
	return validateIdentityValues(generation, group, start, count, code);
}

export function validateArtifactGroupIdentity(value: unknown): ArtifactGroupIdentity {
	return freezeIdentity(validateIdentity(value, "artifact_group_identity_invalid"));
}

function endIdOf(identity: ArtifactGroupIdentity): number {
	return identity.start + identity.count - 1;
}

function parseItemRecord(value: unknown, start: number, end: number, code: string): ArtifactGroupItem {
	const record = requireExactRecord(value, ITEM_KEYS, code);
	const { id, tool, size, digest, identity, untrusted } = record;
	if (!isSafeNonNegativeInteger(id)) return fail(code);
	if (id < start || id > end) return fail("artifact_group_item_out_of_range");
	if (!isValidTool(tool)) return fail(code);
	if (!isSafeNonNegativeInteger(size)) return fail(code);
	if (!isSha256Hex(digest) || !isSha256Hex(identity)) return fail(code);
	if (typeof untrusted !== "boolean") return fail(code);
	// SSH output is untrusted regardless of how a caller spells the tool label.
	if (tool.toLowerCase() === "ssh" && !untrusted) return fail("artifact_group_ssh_must_be_untrusted");
	return { id, tool, size, digest, identity, untrusted };
}

function isValidTool(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_TOOL_BYTES && TOOL_PATTERN.test(value);
}

function parseIntentSlot(value: unknown): ArtifactGroupIntentSlot | null {
	if (value === null) return null;
	const record = requireExactRecord(value, INTENT_SLOT_KEYS, "artifact_group_intent_slot_invalid");
	const { tool, size, digest } = record;
	if (!isValidTool(tool)) return fail("artifact_group_intent_slot_invalid");
	if (!isSafeNonNegativeInteger(size)) return fail("artifact_group_intent_slot_invalid");
	if (!isSha256Hex(digest)) return fail("artifact_group_intent_slot_invalid");
	return { tool, size, digest };
}

function validateIntentSlots(slots: unknown, identity: ArtifactGroupIdentity): (ArtifactGroupIntentSlot | null)[] {
	if (!Array.isArray(slots) || slots.length !== identity.count) return fail("artifact_group_intent_slots_invalid");
	const parsed: (ArtifactGroupIntentSlot | null)[] = [];
	for (let offset = 0; offset < identity.count; offset += 1) {
		if (!Object.hasOwn(slots, offset)) return fail("artifact_group_intent_slots_invalid");
		parsed.push(parseIntentSlot(slots[offset]));
	}
	return parsed;
}

function validateEncodeItems(items: unknown, identity: ArtifactGroupIdentity): ArtifactGroupItem[] {
	if (!Array.isArray(items)) return fail("artifact_group_items_invalid");
	if (items.length > MAX_ARTIFACT_GROUP_ITEMS || items.length > identity.count)
		return fail("artifact_group_items_too_many");
	const end = endIdOf(identity);
	const parsed: ArtifactGroupItem[] = [];
	let previousId = -1;
	for (let index = 0; index < items.length; index += 1) {
		if (!Object.hasOwn(items, index)) return fail("artifact_group_items_invalid");
		const item = parseItemRecord(items[index], identity.start, end, "artifact_group_item_invalid");
		if (item.id === previousId) return fail("artifact_group_item_duplicate");
		if (item.id < previousId) return fail("artifact_group_items_unsorted");
		previousId = item.id;
		parsed.push(item);
	}
	return parsed;
}

function canonicalReferenceText(identity: ArtifactGroupIdentity, item: ArtifactGroupItem): string {
	return JSON.stringify({
		version: 1,
		kind: "artifact-reference",
		generation: identity.generation,
		group: identity.group,
		start: identity.start,
		count: identity.count,
		item: {
			id: item.id,
			tool: item.tool,
			size: item.size,
			digest: item.digest,
			identity: item.identity,
			untrusted: item.untrusted,
		},
	});
}

function canonicalCommitText(identity: ArtifactGroupIdentity, members: readonly CommitMember[]): string {
	return JSON.stringify({
		version: 1,
		kind: "artifact-group-commit",
		generation: identity.generation,
		group: identity.group,
		start: identity.start,
		count: identity.count,
		members: members.map(member => ({ id: member.id, sha256: member.sha256 })),
	});
}

function encodeUtf8(text: string): Uint8Array {
	return UTF8_ENCODER.encode(text);
}

function decodeBoundedCanonicalText(
	bytes: unknown,
	maxBytes: number,
	tooLargeCode: string,
	invalidCode: string,
): string {
	if (!(bytes instanceof Uint8Array)) return fail(invalidCode);
	if (bytes.byteLength === 0) return fail(invalidCode);
	if (bytes.byteLength > maxBytes) return fail(tooLargeCode);
	let text: string;
	try {
		// ignoreBOM keeps a leading BOM in the decoded text so the canonical round-trip rejects it.
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return fail(invalidCode);
	}
	if (text.length === 0) return fail(invalidCode);
	return text;
}

function parseJsonText(text: string, code: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return fail(code);
	}
}

function parseReferenceBytes(bytes: Uint8Array): ArtifactGroupReferenceRecord {
	const invalidCode = "artifact_group_reference_invalid";
	const text = decodeBoundedCanonicalText(
		bytes,
		MAX_ARTIFACT_REFERENCE_BYTES,
		"artifact_group_reference_too_large",
		invalidCode,
	);
	const value = parseJsonText(text, invalidCode);
	const record = requireExactRecord(value, REFERENCE_KEYS, invalidCode);
	const { version, kind, generation, group, start, count, item } = record;
	if (version !== 1 || kind !== "artifact-reference") return fail(invalidCode);
	const identity = validateIdentityValues(generation, group, start, count, invalidCode);
	const parsedItem = parseItemRecord(item, identity.start, endIdOf(identity), invalidCode);
	if (canonicalReferenceText(identity, parsedItem) !== text) return fail(invalidCode);
	return { identity, item: parsedItem };
}

function parseCommitBytes(bytes: Uint8Array): ParsedCommit {
	const invalidCode = "artifact_group_commit_invalid";
	const text = decodeBoundedCanonicalText(
		bytes,
		MAX_ARTIFACT_GROUP_COMMIT_BYTES,
		"artifact_group_commit_too_large",
		invalidCode,
	);
	const value = parseJsonText(text, invalidCode);
	const record = requireExactRecord(value, COMMIT_KEYS, invalidCode);
	const { version, kind, generation, group, start, count, members } = record;
	if (version !== 1 || kind !== "artifact-group-commit") return fail(invalidCode);
	const identity = validateIdentityValues(generation, group, start, count, invalidCode);
	if (!Array.isArray(members)) return fail(invalidCode);
	if (members.length > MAX_ARTIFACT_GROUP_ITEMS || members.length > identity.count) return fail(invalidCode);
	const end = endIdOf(identity);
	const parsed: CommitMember[] = [];
	let previousId = -1;
	for (let index = 0; index < members.length; index += 1) {
		if (!Object.hasOwn(members, index)) return fail(invalidCode);
		const memberRecord = requireExactRecord(members[index], MEMBER_KEYS, invalidCode);
		const { id, sha256 } = memberRecord;
		if (!isSafeNonNegativeInteger(id) || id < identity.start || id > end || !isSha256Hex(sha256))
			return fail(invalidCode);
		if (id <= previousId) return fail(invalidCode);
		previousId = id;
		parsed.push({ id, sha256 });
	}
	if (canonicalCommitText(identity, parsed) !== text) return fail(invalidCode);
	return { identity, members: parsed };
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function freezeIdentity(identity: ArtifactGroupIdentity): ArtifactGroupIdentity {
	return Object.freeze({
		generation: identity.generation,
		group: identity.group,
		start: identity.start,
		count: identity.count,
	});
}

function freezeItem(item: ArtifactGroupItem): ArtifactGroupItem {
	return Object.freeze({
		id: item.id,
		tool: item.tool,
		size: item.size,
		digest: item.digest,
		identity: item.identity,
		untrusted: item.untrusted,
	});
}

function validateReferenceArguments(generation: string, id: number): void {
	if (!isUuid(generation)) return fail("artifact_group_generation_invalid");
	if (!isSafeNonNegativeInteger(id)) return fail("artifact_group_id_invalid");
}

function validateReferenceSelection(parsed: ArtifactGroupReferenceRecord, generation: string, id: number): void {
	if (parsed.identity.generation !== generation) return fail("artifact_group_reference_generation_mismatch");
	if (parsed.item.id !== id) return fail("artifact_group_reference_id_mismatch");
}

/**
 * Encode the canonical durable intent for one reserved transaction and its per-slot
 * present body manifest. Writing and read-only resume verification share this function.
 * Null slots are gaps and are omitted from the manifest bodies list.
 */
export function encodeArtifactGroupIntent(
	identity: ArtifactGroupIdentity,
	slots: readonly (ArtifactGroupIntentSlot | null)[],
): { bytes: Buffer; slots: readonly (ArtifactGroupIntentSlot | null)[] } {
	const normalizedIdentity = validateIdentity(identity, "artifact_group_identity_invalid");
	const normalizedSlots = validateIntentSlots(slots, normalizedIdentity);
	const bodies: { offset: number; tool: string; digest: string; size: number }[] = [];
	for (let offset = 0; offset < normalizedSlots.length; offset += 1) {
		const slot = normalizedSlots[offset];
		if (!slot) continue;
		bodies.push({ offset, tool: slot.tool, digest: slot.digest, size: slot.size });
	}
	return { bytes: Buffer.from(JSON.stringify({ transaction: normalizedIdentity, bodies })), slots: normalizedSlots };
}

/**
 * Encode one reservation identity and its present rows into the single canonically
 * serialized reference format used for both single-item and multi-item groups.
 * Missing reservation slots remain gaps; rows must already be strictly increasing.
 */
export function encodeArtifactGroup(
	identity: ArtifactGroupIdentity,
	items: readonly ArtifactGroupItem[],
): { readonly references: ReadonlyMap<number, Uint8Array>; readonly commit: Uint8Array } {
	const normalizedIdentity = validateIdentity(identity, "artifact_group_identity_invalid");
	const normalizedItems = validateEncodeItems(items, normalizedIdentity);
	const references = new Map<number, Uint8Array>();
	const members: CommitMember[] = [];
	for (const item of normalizedItems) {
		const referenceBytes = encodeUtf8(canonicalReferenceText(normalizedIdentity, item));
		if (referenceBytes.byteLength > MAX_ARTIFACT_REFERENCE_BYTES) return fail("artifact_group_reference_too_large");
		references.set(item.id, referenceBytes);
		members.push({ id: item.id, sha256: sha256Hex(referenceBytes) });
	}
	const commitBytes = encodeUtf8(canonicalCommitText(normalizedIdentity, members));
	if (commitBytes.byteLength > MAX_ARTIFACT_GROUP_COMMIT_BYTES) return fail("artifact_group_commit_too_large");
	return { references, commit: commitBytes };
}

/**
 * Inspect one reference under an expected generation and ID. This establishes only
 * that the record is canonical and belongs to that generation/ID; group authority
 * is established separately by matching a commit in verifyArtifactMembership.
 */
export function inspectArtifactReferenceRecord(
	bytes: Uint8Array,
	generation: string,
	id: number,
): ArtifactGroupReferenceRecord {
	validateReferenceArguments(generation, id);
	const parsed = parseReferenceBytes(bytes);
	validateReferenceSelection(parsed, generation, id);
	return Object.freeze({ identity: freezeIdentity(parsed.identity), item: freezeItem(parsed.item) });
}

export function inspectArtifactReference(bytes: Uint8Array, generation: string, id: number): ArtifactGroupIdentity {
	return inspectArtifactReferenceRecord(bytes, generation, id).identity;
}

/**
 * Authorize one reference only when it matches the expected generation/ID, its
 * identity equals the commit identity, the commit lists that ID, and the commit's
 * recorded SHA-256 equals the exact reference bytes.
 */
export function verifyArtifactMembership(
	reference: Uint8Array,
	commit: Uint8Array,
	generation: string,
	id: number,
): ArtifactGroupItem {
	validateReferenceArguments(generation, id);
	const parsedReference = parseReferenceBytes(reference);
	validateReferenceSelection(parsedReference, generation, id);
	const parsedCommit = parseCommitBytes(commit);
	if (parsedCommit.identity.generation !== generation) return fail("artifact_group_commit_generation_mismatch");
	const referenceIdentity = parsedReference.identity;
	const commitIdentity = parsedCommit.identity;
	if (
		commitIdentity.generation !== referenceIdentity.generation ||
		commitIdentity.group !== referenceIdentity.group ||
		commitIdentity.start !== referenceIdentity.start ||
		commitIdentity.count !== referenceIdentity.count
	)
		return fail("artifact_group_identity_mismatch");
	let member: CommitMember | undefined;
	for (const candidate of parsedCommit.members) {
		if (candidate.id === id) {
			member = candidate;
			break;
		}
	}
	if (!member) return fail("artifact_group_membership_missing");
	if (member.sha256 !== sha256Hex(reference)) return fail("artifact_group_reference_digest_mismatch");
	return freezeItem(parsedReference.item);
}
