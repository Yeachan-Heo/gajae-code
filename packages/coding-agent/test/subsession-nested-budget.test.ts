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

function claim(
	authority: SpawnAuthorityStore,
	id: string,
	root: string,
	depth: number,
): ReturnType<SpawnAuthorityStore["claimOrJoin"]> {
	const mac = binding(id);
	return authority.claimOrJoin(id, mac, mac, root, undefined, depth);
}

describe("nested hosted child budgets", () => {
	test("nested children share their root capacity and consume its slots", async () => {
		using temp = TempDir.createSync("@gjc-nested-budget-root-");
		const authority = new SpawnAuthorityStore(temp.path(), "a".repeat(64));
		await authority.open();
		const root = "root-session-nested-budget";
		expect((await claim(authority, "child-one", root, 0)).kind).toBe("owner");
		expect((await claim(authority, "child-two", root, 1)).kind).toBe("owner");
		expect((await claim(authority, "child-three", root, 1)).kind).toBe("owner");
		expect((await claim(authority, "child-four", root, 1)).kind).toBe("owner");
		const overflow = await claim(authority, "child-five", root, 1);
		expect(overflow).toEqual({ kind: "capacity", cap: HOSTED_CHILDREN_PER_ROOT });
		expect(authority.claims().map(item => item.lifecycleIdentity)).toEqual([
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
		expect((await claim(authority, "depth-one", root, 0)).kind).toBe("owner");
		expect((await claim(authority, "depth-two", root, 1)).kind).toBe("owner");
		expect(await claim(authority, "depth-three", root, HOSTED_CHILDREN_MAX_DEPTH)).toEqual({
			kind: "depth",
			maxDepth: HOSTED_CHILDREN_MAX_DEPTH,
		});
		expect(authority.claims().map(item => item.lifecycleIdentity)).toEqual(["depth-one", "depth-two"]);
	});

	test("separate roots retain independent budgets and reject root drift on replay", async () => {
		using temp = TempDir.createSync("@gjc-nested-budget-roots-");
		const authority = new SpawnAuthorityStore(temp.path(), "a".repeat(64));
		await authority.open();
		expect((await claim(authority, "root-one-child", "root-one", 1)).kind).toBe("owner");
		const drift = await claim(authority, "root-one-child", "root-two", 1);
		expect(drift.kind).toBe("idempotency_conflict");
		expect((await claim(authority, "root-two-child", "root-two", 0)).kind).toBe("owner");
	});
});
