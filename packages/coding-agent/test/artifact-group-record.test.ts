import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupItem,
	encodeArtifactGroup,
	inspectArtifactReference,
	MAX_ARTIFACT_GROUP_COMMIT_BYTES,
	MAX_ARTIFACT_REFERENCE_BYTES,
	verifyArtifactMembership,
} from "../src/session/internal/artifact-group-record";

const GENERATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_GENERATION = "cccccccc-ccc4-4ccc-8ccc-cccccccccccc";
const GROUP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_GROUP = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const BODY_DIGEST = "a".repeat(64);
const FINGERPRINT = "b".repeat(64);
const OTHER_FINGERPRINT = "c".repeat(64);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeIdentity(overrides: Partial<ArtifactGroupIdentity> = {}): ArtifactGroupIdentity {
	return {
		generation: GENERATION,
		group: GROUP,
		start: 10,
		count: 4,
		...overrides,
	};
}

function makeItem(id: number, overrides: Partial<ArtifactGroupItem> = {}): ArtifactGroupItem {
	return {
		id,
		tool: "read",
		size: 12,
		digest: BODY_DIGEST,
		identity: FINGERPRINT,
		untrusted: false,
		...overrides,
	};
}

function encodeUtf8(text: string): Uint8Array {
	return encoder.encode(text);
}

function decodeUtf8(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected record");
	return value as Record<string, unknown>;
}

function decodeJson(bytes: Uint8Array): Record<string, unknown> {
	return asRecord(JSON.parse(decodeUtf8(bytes)) as unknown);
}

function encodeJson(value: unknown): Uint8Array {
	return encodeUtf8(JSON.stringify(value));
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

describe("artifact group record", () => {
	it("round-trips single-item and multi-item groups through the same reference format", () => {
		const identity = makeIdentity({ start: 10, count: 5 });
		const first = makeItem(10);
		const middle = makeItem(12, { tool: "bash" });
		const last = makeItem(14, { tool: "tool-result", size: 0, identity: OTHER_FINGERPRINT });

		const single = encodeArtifactGroup(identity, [first]);
		const group = encodeArtifactGroup(identity, [first, middle, last]);

		expect(single.references.size).toBe(1);
		expect(group.references.size).toBe(3);
		expect([...group.references.keys()]).toEqual([10, 12, 14]);
		expect(group.references.get(10)).toEqual(single.references.get(10));

		const ref10 = group.references.get(10)!;
		expect(inspectArtifactReference(ref10, GENERATION, 10)).toEqual(identity);
		expect(verifyArtifactMembership(ref10, group.commit, GENERATION, 10)).toEqual(first);
		expect(verifyArtifactMembership(group.references.get(12)!, group.commit, GENERATION, 12)).toEqual(middle);
		expect(verifyArtifactMembership(group.references.get(14)!, group.commit, GENERATION, 14)).toEqual(last);

		expect(decodeJson(ref10)).toEqual({
			version: 1,
			kind: "artifact-reference",
			generation: GENERATION,
			group: GROUP,
			start: 10,
			count: 5,
			item: {
				id: 10,
				tool: "read",
				size: 12,
				digest: BODY_DIGEST,
				identity: FINGERPRINT,
				untrusted: false,
			},
		});

		const commitObject = decodeJson(group.commit);
		expect(commitObject.version).toBe(1);
		expect(commitObject.kind).toBe("artifact-group-commit");
		expect(commitObject.generation).toBe(GENERATION);
		expect(commitObject.group).toBe(GROUP);
		expect(commitObject.start).toBe(10);
		expect(commitObject.count).toBe(5);
		const members = commitObject.members as Array<{ id: number; sha256: string }>;
		expect(members.map(member => member.id)).toEqual([10, 12, 14]);
		for (const member of members) {
			expect(member.sha256).toBe(sha256Hex(group.references.get(member.id)!));
		}
	});

	it("allows an empty reservation and an empty commit without authorizing any ID", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		const empty = encodeArtifactGroup(identity, []);
		expect(empty.references.size).toBe(0);
		expect(decodeJson(empty.commit).members).toEqual([]);

		const present = encodeArtifactGroup(identity, [makeItem(12)]);
		expect(() => verifyArtifactMembership(present.references.get(12)!, empty.commit, GENERATION, 12)).toThrow(
			"artifact_group_membership_missing",
		);
	});

	it("rejects malformed arguments, other-generation references, and other-group substitutions", () => {
		const baseIdentity = makeIdentity({ start: 10, count: 4 });
		const base = encodeArtifactGroup(baseIdentity, [makeItem(10)]);
		const baseReference = base.references.get(10)!;

		const otherGroup = encodeArtifactGroup(makeIdentity({ group: OTHER_GROUP }), [makeItem(10)]);
		const otherGeneration = encodeArtifactGroup(makeIdentity({ generation: OTHER_GENERATION }), [makeItem(10)]);
		const shifted = encodeArtifactGroup(makeIdentity({ start: 11, count: 4 }), [makeItem(11)]);
		const resized = encodeArtifactGroup(makeIdentity({ count: 5 }), [makeItem(10)]);

		expect(() => inspectArtifactReference(baseReference, "not-a-uuid", 10)).toThrow(
			"artifact_group_generation_invalid",
		);
		expect(() => inspectArtifactReference(baseReference, GENERATION, Number.MAX_SAFE_INTEGER + 1)).toThrow(
			"artifact_group_id_invalid",
		);
		expect(() => inspectArtifactReference(baseReference, GENERATION, -1)).toThrow("artifact_group_id_invalid");
		expect(() => inspectArtifactReference(otherGeneration.references.get(10)!, GENERATION, 10)).toThrow(
			"artifact_group_reference_generation_mismatch",
		);
		expect(() => inspectArtifactReference(baseReference, GENERATION, 11)).toThrow(
			"artifact_group_reference_id_mismatch",
		);

		expect(() => verifyArtifactMembership(baseReference, otherGroup.commit, GENERATION, 10)).toThrow(
			"artifact_group_identity_mismatch",
		);
		expect(() => verifyArtifactMembership(otherGeneration.references.get(10)!, base.commit, GENERATION, 10)).toThrow(
			"artifact_group_reference_generation_mismatch",
		);
		expect(() => verifyArtifactMembership(baseReference, otherGeneration.commit, GENERATION, 10)).toThrow(
			"artifact_group_commit_generation_mismatch",
		);
		expect(() => verifyArtifactMembership(shifted.references.get(11)!, base.commit, GENERATION, 11)).toThrow(
			"artifact_group_identity_mismatch",
		);
		expect(() => verifyArtifactMembership(baseReference, resized.commit, GENERATION, 10)).toThrow(
			"artifact_group_identity_mismatch",
		);
	});

	it("requires exact membership and rejects structurally valid tampering through the commit digest", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		const ten = encodeArtifactGroup(identity, [makeItem(10)]);
		const twelve = encodeArtifactGroup(identity, [makeItem(12)]);
		const reference = ten.references.get(10)!;

		expect(() => verifyArtifactMembership(reference, twelve.commit, GENERATION, 10)).toThrow(
			"artifact_group_membership_missing",
		);

		const referenceObject = decodeJson(reference);
		const itemObject = asRecord(referenceObject.item);
		const tamperedReference = encodeJson({
			...referenceObject,
			item: { ...itemObject, tool: "bash" },
		});
		expect(() => verifyArtifactMembership(tamperedReference, ten.commit, GENERATION, 10)).toThrow(
			"artifact_group_reference_digest_mismatch",
		);

		const commitObject = decodeJson(ten.commit);
		const members = commitObject.members as Array<{ id: number; sha256: string }>;
		const tamperedCommit = encodeJson({
			...commitObject,
			members: members.map(member => ({ id: member.id, sha256: "0".repeat(64) })),
		});
		expect(() => verifyArtifactMembership(reference, tamperedCommit, GENERATION, 10)).toThrow(
			"artifact_group_reference_digest_mismatch",
		);

		const omittedCommit = encodeJson({ ...commitObject, members: [] });
		expect(() => verifyArtifactMembership(reference, omittedCommit, GENERATION, 10)).toThrow(
			"artifact_group_membership_missing",
		);

		const two = encodeArtifactGroup(identity, [makeItem(10), makeItem(12)]);
		const twoCommit = decodeJson(two.commit);
		const twoMembers = twoCommit.members as Array<{ id: number; sha256: string }>;
		for (const reordered of [
			[twoMembers[1]!, twoMembers[0]!],
			[twoMembers[0]!, twoMembers[0]!],
		]) {
			const invalidCommit = encodeJson({ ...twoCommit, members: reordered });
			expect(() => verifyArtifactMembership(two.references.get(10)!, invalidCommit, GENERATION, 10)).toThrow(
				"artifact_group_commit_invalid",
			);
		}
	});

	it("enforces strictly increasing, unique, in-range rows and the group size cap", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		expect(() => encodeArtifactGroup(identity, [makeItem(12), makeItem(10)])).toThrow(
			"artifact_group_items_unsorted",
		);
		expect(() => encodeArtifactGroup(identity, [makeItem(10), makeItem(10)])).toThrow(
			"artifact_group_item_duplicate",
		);
		expect(() => encodeArtifactGroup(identity, [makeItem(10), makeItem(11), makeItem(11), makeItem(12)])).toThrow(
			"artifact_group_item_duplicate",
		);
		expect(() => encodeArtifactGroup(identity, [makeItem(9)])).toThrow("artifact_group_item_out_of_range");
		expect(() => encodeArtifactGroup(identity, [makeItem(14)])).toThrow("artifact_group_item_out_of_range");
		expect(() => encodeArtifactGroup(identity, null as unknown as readonly ArtifactGroupItem[])).toThrow(
			"artifact_group_items_invalid",
		);
		expect(() => encodeArtifactGroup(identity, {} as unknown as readonly ArtifactGroupItem[])).toThrow(
			"artifact_group_items_invalid",
		);

		const sparse = new Array<ArtifactGroupItem>(2);
		sparse[0] = makeItem(10);
		expect(() => encodeArtifactGroup(identity, sparse)).toThrow("artifact_group_items_invalid");

		const maxRange = makeIdentity({ start: 0, count: 4096 });
		const overCount = Array.from({ length: 4097 }, () => makeItem(0));
		expect(() => encodeArtifactGroup(maxRange, overCount)).toThrow("artifact_group_items_too_many");
	});

	it("validates UUID format, nonnegative safe integers, and reservation end bounds", () => {
		const invalidUuids = [
			"not-a-uuid",
			GENERATION.toUpperCase(),
			GENERATION.replace("-4aaa-", "-1aaa-"),
			GENERATION.replace("-8aaa-", "-7aaa-"),
			GENERATION.slice(0, -1),
			`${GENERATION.slice(0, -1)}g`,
		];
		for (const invalidUuid of invalidUuids) {
			expect(() => encodeArtifactGroup(makeIdentity({ generation: invalidUuid }), [])).toThrow(
				"artifact_group_identity_invalid",
			);
			expect(() => encodeArtifactGroup(makeIdentity({ group: invalidUuid }), [])).toThrow(
				"artifact_group_identity_invalid",
			);
		}

		expect(() =>
			encodeArtifactGroup({ ...makeIdentity(), extra: true } as unknown as ArtifactGroupIdentity, []),
		).toThrow("artifact_group_identity_invalid");
		expect(() =>
			encodeArtifactGroup(
				{ generation: GENERATION, group: GROUP, start: 10 } as unknown as ArtifactGroupIdentity,
				[],
			),
		).toThrow("artifact_group_identity_invalid");

		const invalidStarts = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, -0];
		for (const start of invalidStarts) {
			expect(() => encodeArtifactGroup(makeIdentity({ start }), [])).toThrow("artifact_group_identity_invalid");
		}
		const invalidCounts = [0, -1, 1.5, 4097, Number.NaN, Number.POSITIVE_INFINITY, -0];
		for (const count of invalidCounts) {
			expect(() => encodeArtifactGroup(makeIdentity({ count }), [])).toThrow("artifact_group_identity_invalid");
		}

		expect(() => encodeArtifactGroup(makeIdentity({ start: Number.MAX_SAFE_INTEGER, count: 2 }), [])).toThrow(
			"artifact_group_identity_invalid",
		);
		expect(() => encodeArtifactGroup(makeIdentity({ start: Number.MAX_SAFE_INTEGER - 1, count: 3 }), [])).toThrow(
			"artifact_group_identity_invalid",
		);

		const maxStart = encodeArtifactGroup(makeIdentity({ start: Number.MAX_SAFE_INTEGER, count: 1 }), []);
		expect(maxStart.references.size).toBe(0);
		const maxEnd = encodeArtifactGroup(makeIdentity({ start: Number.MAX_SAFE_INTEGER - 1, count: 2 }), []);
		expect(maxEnd.references.size).toBe(0);
		const maxCount = encodeArtifactGroup(makeIdentity({ start: 0, count: 4096 }), []);
		expect(maxCount.references.size).toBe(0);
	});

	it("rejects path-injecting tools, invalid digests and fingerprints, and non-untrusted SSH", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		const invalidTools = [
			"",
			"..",
			"../evil",
			"a/b",
			"a\\b",
			"a b",
			"a.b",
			".ssh.log",
			"tool\0name",
			"törl",
			"x".repeat(65),
		];
		for (const tool of invalidTools) {
			expect(() => encodeArtifactGroup(identity, [makeItem(10, { tool })])).toThrow("artifact_group_item_invalid");
		}

		for (const tool of ["read", "tool-result", "handoff", "render_mermaid", "bash"]) {
			const encoded = encodeArtifactGroup(identity, [makeItem(10, { tool })]);
			expect(inspectArtifactReference(encoded.references.get(10)!, GENERATION, 10)).toEqual(identity);
		}

		const sshItem = makeItem(10, { tool: "ssh", untrusted: true });
		const sshGroup = encodeArtifactGroup(identity, [sshItem]);
		expect(verifyArtifactMembership(sshGroup.references.get(10)!, sshGroup.commit, GENERATION, 10)).toEqual(sshItem);
		for (const tool of ["ssh", "SSH"]) {
			expect(() => encodeArtifactGroup(identity, [makeItem(10, { tool, untrusted: false })])).toThrow(
				"artifact_group_ssh_must_be_untrusted",
			);
		}

		const invalidHashes = ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), ""];
		for (const value of invalidHashes) {
			expect(() => encodeArtifactGroup(identity, [makeItem(10, { digest: value })])).toThrow(
				"artifact_group_item_invalid",
			);
			expect(() => encodeArtifactGroup(identity, [makeItem(10, { identity: value })])).toThrow(
				"artifact_group_item_invalid",
			);
		}

		const invalidSizes = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0, Number.MAX_SAFE_INTEGER + 1];
		for (const size of invalidSizes) {
			expect(() => encodeArtifactGroup(identity, [makeItem(10, { size })])).toThrow("artifact_group_item_invalid");
		}
		for (const untrusted of ["false", 0, 1, null]) {
			expect(() =>
				encodeArtifactGroup(identity, [makeItem(10, { untrusted: untrusted as unknown as boolean })]),
			).toThrow("artifact_group_item_invalid");
		}
		for (const id of [-1, 1.5, Number.NaN, -0, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => encodeArtifactGroup(identity, [makeItem(id)])).toThrow("artifact_group_item_invalid");
		}

		expect(() =>
			encodeArtifactGroup(identity, [{ ...makeItem(10), extra: true } as unknown as ArtifactGroupItem]),
		).toThrow("artifact_group_item_invalid");
		expect(() =>
			encodeArtifactGroup(identity, [
				{
					id: 10,
					tool: "read",
					size: 12,
					digest: BODY_DIGEST,
					untrusted: false,
				} as unknown as ArtifactGroupItem,
			]),
		).toThrow("artifact_group_item_invalid");
	});

	it("strictly rejects noncanonical, mutated, extra-property, rounded, and oversized references", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		const encoded = encodeArtifactGroup(identity, [makeItem(10)]);
		const reference = encoded.references.get(10)!;
		const referenceText = decodeUtf8(reference);
		const referenceObject = decodeJson(reference);
		const itemObject = asRecord(referenceObject.item);

		expect(reference.byteLength).toBeLessThanOrEqual(MAX_ARTIFACT_REFERENCE_BYTES);
		expect(encoded.commit.byteLength).toBeLessThanOrEqual(MAX_ARTIFACT_GROUP_COMMIT_BYTES);

		expect(() => inspectArtifactReference(new Uint8Array(), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() => inspectArtifactReference(reference.slice(0, reference.byteLength - 1), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		const invalidUtf8 = new Uint8Array(reference);
		invalidUtf8[0] = 0xff;
		expect(() => inspectArtifactReference(invalidUtf8, GENERATION, 10)).toThrow("artifact_group_reference_invalid");
		expect(() => inspectArtifactReference(encodeUtf8(`\uFEFF${referenceText}`), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() => inspectArtifactReference(encodeUtf8(`${referenceText}\n`), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() => inspectArtifactReference(encodeUtf8(` ${referenceText}`), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() =>
			inspectArtifactReference(encodeUtf8(JSON.stringify(referenceObject, null, 2)), GENERATION, 10),
		).toThrow("artifact_group_reference_invalid");

		expect(() => inspectArtifactReference(encodeJson({ ...referenceObject, extra: true }), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() =>
			inspectArtifactReference(
				encodeJson({ ...referenceObject, item: { ...itemObject, extra: true } }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeJson({
					...referenceObject,
					item: {
						id: itemObject.id,
						tool: itemObject.tool,
						size: itemObject.size,
						digest: itemObject.digest,
						identity: itemObject.identity,
					},
				}),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeJson({
					kind: referenceObject.kind,
					version: referenceObject.version,
					generation: referenceObject.generation,
					group: referenceObject.group,
					start: referenceObject.start,
					count: referenceObject.count,
					item: itemObject,
				}),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeUtf8(referenceText.replace('"version":1,', '"version":1,"version":1,')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");

		expect(() =>
			inspectArtifactReference(encodeUtf8(referenceText.replace('"start":10', '"start":010')), GENERATION, 10),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeUtf8(referenceText.replace('"start":10', '"start":9007199254740993')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeUtf8(referenceText.replace('"size":12', '"size":9007199254740993')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(encodeUtf8(referenceText.replace('"start":10', '"start":1e1')), GENERATION, 10),
		).toThrow("artifact_group_reference_invalid");

		expect(() =>
			inspectArtifactReference(
				encodeJson({ ...referenceObject, item: { ...itemObject, tool: "../evil" } }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeJson({ ...referenceObject, item: { ...itemObject, digest: "A".repeat(64) } }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_reference_invalid");
		expect(() =>
			inspectArtifactReference(
				encodeJson({ ...referenceObject, item: { ...itemObject, tool: "ssh", untrusted: false } }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_ssh_must_be_untrusted");
		expect(() =>
			inspectArtifactReference(encodeJson({ ...referenceObject, item: { ...itemObject, id: 14 } }), GENERATION, 10),
		).toThrow("artifact_group_item_out_of_range");
		expect(() => inspectArtifactReference(encodeJson({ ...referenceObject, version: 2 }), GENERATION, 10)).toThrow(
			"artifact_group_reference_invalid",
		);
		expect(() =>
			inspectArtifactReference(encodeJson({ ...referenceObject, kind: "artifact-group-commit" }), GENERATION, 10),
		).toThrow("artifact_group_reference_invalid");

		expect(() => inspectArtifactReference(new Uint8Array(MAX_ARTIFACT_REFERENCE_BYTES + 1), GENERATION, 10)).toThrow(
			"artifact_group_reference_too_large",
		);
		expect(() =>
			verifyArtifactMembership(new Uint8Array(MAX_ARTIFACT_REFERENCE_BYTES + 1), encoded.commit, GENERATION, 10),
		).toThrow("artifact_group_reference_too_large");
		expect(() =>
			verifyArtifactMembership(reference, new Uint8Array(MAX_ARTIFACT_GROUP_COMMIT_BYTES + 1), GENERATION, 10),
		).toThrow("artifact_group_commit_too_large");
	});

	it("accepts maximum safe numeric values and a maximum-length tool within the reference cap", () => {
		const maxIdentity = makeIdentity({ start: Number.MAX_SAFE_INTEGER, count: 1 });
		const maxItem = makeItem(Number.MAX_SAFE_INTEGER, {
			tool: "x".repeat(64),
			size: Number.MAX_SAFE_INTEGER,
			digest: "f".repeat(64),
			identity: "e".repeat(64),
		});
		const encoded = encodeArtifactGroup(maxIdentity, [maxItem]);
		const reference = encoded.references.get(Number.MAX_SAFE_INTEGER)!;
		expect(reference.byteLength).toBeLessThanOrEqual(MAX_ARTIFACT_REFERENCE_BYTES);
		expect(inspectArtifactReference(reference, GENERATION, Number.MAX_SAFE_INTEGER)).toEqual(maxIdentity);
		expect(verifyArtifactMembership(reference, encoded.commit, GENERATION, Number.MAX_SAFE_INTEGER)).toEqual(maxItem);
	});

	it("strictly validates canonical commit records and member integrity", () => {
		const identity = makeIdentity({ start: 10, count: 4 });
		const two = encodeArtifactGroup(identity, [makeItem(10), makeItem(12)]);
		const reference = two.references.get(10)!;
		const commit = two.commit;
		const commitText = decodeUtf8(commit);
		const commitObject = decodeJson(commit);
		const members = commitObject.members as Array<{ id: number; sha256: string }>;

		expect(() => verifyArtifactMembership(reference, new Uint8Array(), GENERATION, 10)).toThrow(
			"artifact_group_commit_invalid",
		);
		expect(() => verifyArtifactMembership(reference, commit.slice(0, commit.byteLength - 1), GENERATION, 10)).toThrow(
			"artifact_group_commit_invalid",
		);
		const invalidUtf8 = new Uint8Array(commit);
		invalidUtf8[0] = 0xff;
		expect(() => verifyArtifactMembership(reference, invalidUtf8, GENERATION, 10)).toThrow(
			"artifact_group_commit_invalid",
		);
		expect(() => verifyArtifactMembership(reference, encodeUtf8(`${commitText}\n`), GENERATION, 10)).toThrow(
			"artifact_group_commit_invalid",
		);
		expect(() =>
			verifyArtifactMembership(reference, encodeUtf8(JSON.stringify(commitObject, null, 2)), GENERATION, 10),
		).toThrow("artifact_group_commit_invalid");

		expect(() =>
			verifyArtifactMembership(reference, encodeJson({ ...commitObject, extra: true }), GENERATION, 10),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeJson({ ...commitObject, members: members.map(member => ({ ...member, extra: true })) }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeJson({
					version: commitObject.version,
					kind: commitObject.kind,
					generation: commitObject.generation,
					group: commitObject.group,
					count: commitObject.count,
					members: commitObject.members,
				}),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(reference, encodeJson({ ...commitObject, version: 2 }), GENERATION, 10),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeJson({ ...commitObject, kind: "artifact-reference" }),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(reference, encodeJson({ ...commitObject, members: {} }), GENERATION, 10),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeJson({
					kind: commitObject.kind,
					version: commitObject.version,
					generation: commitObject.generation,
					group: commitObject.group,
					start: commitObject.start,
					count: commitObject.count,
					members: commitObject.members,
				}),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");

		for (const sha256 of ["A".repeat(64), "a".repeat(63), "g".repeat(64)]) {
			const badMember = encodeJson({
				...commitObject,
				members: members.map((member, index) => (index === 0 ? { ...member, sha256 } : member)),
			});
			expect(() => verifyArtifactMembership(reference, badMember, GENERATION, 10)).toThrow(
				"artifact_group_commit_invalid",
			);
		}
		for (const badMembers of [
			[{ id: 9, sha256: "a".repeat(64) }],
			[{ id: 14, sha256: "a".repeat(64) }],
			[{ id: Number.MAX_SAFE_INTEGER + 1, sha256: "a".repeat(64) }],
			[{ id: 1.5, sha256: "a".repeat(64) }],
		]) {
			const badCommit = encodeJson({ ...commitObject, members: badMembers });
			expect(() => verifyArtifactMembership(reference, badCommit, GENERATION, 10)).toThrow(
				"artifact_group_commit_invalid",
			);
		}

		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeUtf8(commitText.replace('"start":10', '"start":010')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeUtf8(commitText.replace('"start":10', '"start":9007199254740993')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
		expect(() =>
			verifyArtifactMembership(
				reference,
				encodeUtf8(commitText.replace('"start":10', '"start":1e1')),
				GENERATION,
				10,
			),
		).toThrow("artifact_group_commit_invalid");
	});

	it("encodes and verifies the maximum 4096-member group within the commit cap", () => {
		const identity = makeIdentity({ start: 0, count: 4096 });
		const items = Array.from({ length: identity.count }, (_, index) =>
			makeItem(index, index === 0 ? { tool: "ssh", untrusted: true, identity: OTHER_FINGERPRINT } : {}),
		);
		const encoded = encodeArtifactGroup(identity, items);

		expect(encoded.references.size).toBe(4096);
		expect(encoded.commit.byteLength).toBeLessThanOrEqual(MAX_ARTIFACT_GROUP_COMMIT_BYTES);
		expect(inspectArtifactReference(encoded.references.get(0)!, GENERATION, 0)).toEqual(identity);
		expect(verifyArtifactMembership(encoded.references.get(4095)!, encoded.commit, GENERATION, 4095)).toEqual(
			items[4095]!,
		);
	});
});
