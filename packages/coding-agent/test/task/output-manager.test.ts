import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentOutputManager } from "../../src/task/output-manager";

const tempDirs: string[] = [];

async function makeArtifactsDir(existing: string[]): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-output-manager-"));
	tempDirs.push(dir);
	for (const file of existing) await fs.writeFile(path.join(dir, file), "x");
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("AgentOutputManager", () => {
	it("continues past existing outputs so resume does not overwrite", async () => {
		const dir = await makeArtifactsDir(["0-Foo.md", "1-Bar.md", "2-Baz.md"]);
		const mgr = new AgentOutputManager(() => dir);
		expect(await mgr.allocateBatch(["Alpha", "Beta"])).toEqual(["3-Alpha", "4-Beta"]);
	});

	it("reserves ids from session sidecar artifacts without markdown outputs", async () => {
		const dir = await makeArtifactsDir(["0-Foo.jsonl", "1-Bar.patch"]);
		const mgr = new AgentOutputManager(() => dir);

		expect(await mgr.allocate("Alpha")).toBe("2-Alpha");
	});

	it("reserves nested child ids from sidecar artifacts under the parent prefix", async () => {
		const dir = await makeArtifactsDir([
			"0-Parent.0-Child.jsonl",
			"0-Parent.1-Review.patch",
			"1-Other.9-Ignored.jsonl",
		]);
		const mgr = new AgentOutputManager(() => dir, { parentPrefix: "0-Parent" });

		expect(await mgr.allocate("Next")).toBe("0-Parent.2-Next");
	});

	it("does not reuse or duplicate ids when allocations race on a shared instance", async () => {
		// Regression: an initialized flag previously flipped BEFORE the awaited
		// readdir, so a second concurrent allocate short-circuited init and
		// allocated at #nextId === 0 while the first scan was still in flight —
		// colliding with existing 0-/1-/2- outputs and duplicating indices across
		// the two batches. Sharing the in-flight scan makes both awaits observe
		// the scanned cursor, so #nextId is derived before either allocates.
		const dir = await makeArtifactsDir(["0-Foo.md", "1-Bar.md", "2-Baz.md"]);
		const mgr = new AgentOutputManager(() => dir);

		const [first, second] = await Promise.all([mgr.allocateBatch(["Alpha"]), mgr.allocateBatch(["Beta"])]);
		const indices = [...first, ...second].map(id => Number.parseInt(id.split("-")[0] ?? "", 10));

		// Every id continues past the existing 0/1/2 outputs...
		expect(indices.every(index => index >= 3)).toBe(true);
		// ...and no two allocations collide.
		expect(new Set(indices).size).toBe(indices.length);
	});

	it("keeps peekNextIndex consistent with concurrent allocation", async () => {
		const dir = await makeArtifactsDir(["0-Foo.md", "1-Bar.md", "2-Baz.md"]);
		const mgr = new AgentOutputManager(() => dir);

		const [peeked, allocated] = await Promise.all([mgr.peekNextIndex(), mgr.allocate("Alpha")]);
		// peek observes the scanned cursor, not the pre-scan default of 0.
		expect(peeked).toBeGreaterThanOrEqual(3);
		expect(Number.parseInt(allocated.split("-")[0] ?? "", 10)).toBeGreaterThanOrEqual(3);
	});

	it("rescans when getArtifactsDir switches to another artifact root", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir(["1-Review.md"]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);

		expect(await mgr.allocate("Prime")).toBe("0-Prime");
		currentDir = dirB;

		expect(await mgr.allocate("Review")).toBe("2-Review");
	});

	it("rescans a root when its owner token changes even after only visiting another root", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir([]);
		let currentDir = dirA;
		let ownerToken = Symbol("repo-A");
		const mgr = new AgentOutputManager(() => currentDir, { getArtifactOwnerToken: () => ownerToken });

		expect(await mgr.allocate("Prime")).toBe("0-Prime");
		// Adopt B briefly without allocating there, then write a new output in A.
		currentDir = dirB;
		ownerToken = Symbol("repo-B");
		await fs.writeFile(path.join(dirA, "1-Review.md"), "x");
		currentDir = dirA;
		ownerToken = Symbol("repo-A-return");

		// Returning to A with a fresh owner token must rescan A and see 1-Review.md.
		expect(await mgr.allocate("Review")).toBe("2-Review");
	});

	it("compares owner tokens by symbol identity rather than description", async () => {
		const dir = await makeArtifactsDir([]);
		let ownerToken = Symbol("owner");
		const mgr = new AgentOutputManager(() => dir, { getArtifactOwnerToken: () => ownerToken });

		expect(await mgr.allocate("Prime")).toBe("0-Prime");
		await fs.writeFile(path.join(dir, "1-Review.md"), "x");
		ownerToken = Symbol("owner");

		expect(await mgr.allocate("Review")).toBe("2-Review");
	});

	it("shares a token-changed rescan across concurrent allocateBatch calls", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir([]);
		let currentDir = dirA;
		let ownerToken = Symbol("repo-A");
		const mgr = new AgentOutputManager(() => currentDir, { getArtifactOwnerToken: () => ownerToken });

		expect(await mgr.allocate("Prime")).toBe("0-Prime");
		currentDir = dirB;
		ownerToken = Symbol("repo-B");
		await fs.writeFile(path.join(dirA, "1-Review.jsonl"), "x");
		currentDir = dirA;
		ownerToken = Symbol("repo-A-return");

		const [first, second] = await Promise.all([mgr.allocateBatch(["Alpha", "Beta"]), mgr.allocateBatch(["Gamma"])]);
		const indices = [...first, ...second].map(id => Number.parseInt(id.split("-")[0] ?? "", 10));
		expect(indices.every(index => index >= 2)).toBe(true);
		expect(new Set(indices).size).toBe(indices.length);
	});

	it("shares a rescan across concurrent allocateBatch calls on a changed artifact root", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir(["1-Review.jsonl"]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);
		expect(await mgr.allocate("Prime")).toBe("0-Prime");
		currentDir = dirB;

		const [first, second] = await Promise.all([mgr.allocateBatch(["Alpha", "Beta"]), mgr.allocateBatch(["Gamma"])]);
		const indices = [...first, ...second].map(id => Number.parseInt(id.split("-")[0] ?? "", 10));
		expect(indices.every(index => index >= 2)).toBe(true);
		expect(new Set(indices).size).toBe(indices.length);
	});

	it("keeps the parent prefix when rescanning a changed artifact root", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir(["0-Parent.1-Review.md"]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir, { parentPrefix: "0-Parent" });

		expect(await mgr.allocate("Child")).toBe("0-Parent.0-Child");
		currentDir = dirB;

		expect(await mgr.allocate("Review")).toBe("0-Parent.2-Review");
	});

	it("rescans when an artifact root changes while the first scan is still in flight", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir(["1-Review.md"]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);

		const pending = mgr.allocate("Review");
		currentDir = dirB;

		expect(await pending).toBe("2-Review");
	});

	it("rescans an artifact root when re-entering it after another root", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir([]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);

		expect(await mgr.allocate("Alpha")).toBe("0-Alpha");
		currentDir = dirB;
		expect(await mgr.allocate("Beta")).toBe("1-Beta");
		await fs.writeFile(path.join(dirA, "4-Late.md"), "x");
		currentDir = dirA;

		expect(await mgr.allocate("Gamma")).toBe("5-Gamma");
	});

	it("treats a missing artifact root as empty and rescans when another artifact root appears", async () => {
		const parent = await makeArtifactsDir([]);
		const missingDir = path.join(parent, "missing");
		const dirB = await makeArtifactsDir(["1-Review.md"]);
		let currentDir = missingDir;
		const mgr = new AgentOutputManager(() => currentDir);

		expect(await mgr.allocate("Alpha")).toBe("0-Alpha");
		currentDir = dirB;

		expect(await mgr.allocate("Review")).toBe("2-Review");
	});

	it("continues allocating after a cwd move to a fresh artifact root", async () => {
		const dirA = await makeArtifactsDir([]);
		const parent = await makeArtifactsDir([]);
		const movedRoot = path.join(parent, "moved");
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);

		expect(await mgr.allocate("Before")).toBe("0-Before");
		currentDir = movedRoot;

		expect(await mgr.allocate("After")).toBe("1-After");
	});

	it("preserves reservations when a changed artifact root scan fails", async () => {
		const dirA = await makeArtifactsDir([]);
		const dirB = await makeArtifactsDir(["0-Existing.md"]);
		let currentDir = dirA;
		const mgr = new AgentOutputManager(() => currentDir);

		expect(await mgr.allocateBatch(["Alpha", "Beta"])).toEqual(["0-Alpha", "1-Beta"]);
		currentDir = path.join(dirB, "0-Existing.md");
		await expect(mgr.allocate("Gamma")).rejects.toMatchObject({ code: "ENOTDIR" });
		currentDir = dirB;

		// The failed scan rejected instead of reusing 0, and the next scan keeps
		// both the existing 0-Existing output and the two earlier reservations.
		expect(await mgr.allocate("Gamma")).toBe("2-Gamma");
	});
});
