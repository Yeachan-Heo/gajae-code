import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { TempDir } from "@gajae-code/utils";
import {
	HOSTED_CHILDREN_MAX_DEPTH,
	HOSTED_CHILDREN_PER_ROOT,
	SpawnAuthorityStore,
} from "../src/sdk/broker/spawn-authority";

function binding(id: string): string {
	return createHash("sha256").update(id).digest("hex");
}

describe("nested hosted child budgets", () => {
	test("nested children share their root capacity and consume its slots", async () => {
		using temp = TempDir.createSync("@gjc-nested-budget-root-");
		const authority = new SpawnAuthorityStore(temp.path(), "a".repeat(64));
		await authority.open();
		const root = "root-session-nested-budget";
		const first = await authority.claimOrJoin("child-one", binding("one"), binding("one"), root, 0);
		expect(first.kind).toBe("owner");
		const second = await authority.claimOrJoin("child-two", binding("two"), binding("two"), root, 1);
		expect(second.kind).toBe("owner");
		const third = await authority.claimOrJoin("child-three", binding("three"), binding("three"), root, 1);
		expect(third.kind).toBe("owner");
		const fourth = await authority.claimOrJoin("child-four", binding("four"), binding("four"), root, 1);
		expect(fourth.kind).toBe("owner");
		const overflow = await authority.claimOrJoin("child-five", binding("five"), binding("five"), root, 1);
		expect(overflow).toEqual({ kind: "capacity", cap: HOSTED_CHILDREN_PER_ROOT });
		expect(authority.claims().map(claim => claim.lifecycleIdentity)).toEqual([
			"child-one",
			"child-two",
			"child-three",
			"child-four",
		]);
	});

	test("depth refusal prevents descendants beyond the inherited limit from reserving slots", async () => {
		using temp = TempDir.createSync("@gjc-nested-budget-depth-");
		const authority = new SpawnAuthorityStore(temp.path(), "a".repeat(64));
		await authority.open();
		const root = "root-session-depth-budget";
		expect((await authority.claimOrJoin("depth-one", binding("d1"), binding("d1"), root, 0)).kind).toBe("owner");
		expect((await authority.claimOrJoin("depth-two", binding("d2"), binding("d2"), root, 1)).kind).toBe("owner");
		expect(
			await authority.claimOrJoin("depth-three", binding("d3"), binding("d3"), root, HOSTED_CHILDREN_MAX_DEPTH),
		).toEqual({ kind: "depth", maxDepth: HOSTED_CHILDREN_MAX_DEPTH });
		expect(authority.claims().map(claim => claim.lifecycleIdentity)).toEqual(["depth-one", "depth-two"]);
	});

	test("separate roots retain independent budgets and reject root drift on replay", async () => {
		using temp = TempDir.createSync("@gjc-nested-budget-roots-");
		const authority = new SpawnAuthorityStore(temp.path(), "a".repeat(64));
		await authority.open();
		const first = await authority.claimOrJoin("root-one-child", binding("r1"), binding("r1"), "root-one", 1);
		expect(first.kind).toBe("owner");
		const drift = await authority.claimOrJoin("root-one-child", binding("r1"), binding("r1"), "root-two", 1);
		expect(drift.kind).toBe("idempotency_conflict");
		const other = await authority.claimOrJoin("root-two-child", binding("r2"), binding("r2"), "root-two", 0);
		expect(other.kind).toBe("owner");
	});
});
