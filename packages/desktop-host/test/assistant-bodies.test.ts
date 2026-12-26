import { describe, expect, test } from "bun:test";
import { AssistantBodies } from "../src/assistant-bodies";
import type { DesktopMessage } from "../src/protocol";

const CHANGED = "This answer has changed. Reload the conversation.";
const SLICE = 64 * 1024;

function answer(id: string, text: string, blocks?: DesktopMessage["blocks"]): DesktopMessage {
	return { id, role: "assistant", text, ...(blocks === undefined ? {} : { blocks }) };
}

function readAll(bodies: AssistantBodies, sessionId: string, messageId: string, chunks: string[]): string {
	let serialized = "";
	for (const [index, hash] of chunks.entries()) serialized += bodies.read({ sessionId, messageId, index, hash }).text;
	return serialized;
}

function expectChanged(bodies: AssistantBodies, params: Record<string, unknown>): void {
	expect(() => bodies.read(params)).toThrow(CHANGED);
}

describe("AssistantBodies", () => {
	test("projects small messages unchanged and references large bodies by ordered hashes", () => {
		const bodies = new AssistantBodies("session-a", 3);
		const small = answer("m-small", "short");
		expect(bodies.project(small)).toBe(small);
		const smallBlocks = answer("m-small-blocks", "short", [{ type: "text", text: "short" }]);
		expect(bodies.project(smallBlocks)).toBe(smallBlocks);

		const text = "긴 답변 ".repeat(50_000);
		const blocks: NonNullable<DesktopMessage["blocks"]> = [
			{ type: "text", text },
			{ type: "thinking", text: "reasoning" },
		];
		const original = answer("m-large", text, blocks);
		const projected = bodies.project(original);
		expect(projected).not.toBe(original);
		expect(projected.text).toBe("");
		expect(projected.blocks).toBeUndefined();
		expect(projected.bodyRef?.sessionId).toBe("session-a");
		expect(projected.bodyRef?.secretEpoch).toBe(3);
		const chunks = projected.bodyRef!.chunks;
		expect(chunks.length).toBeGreaterThan(2);
		expect(JSON.parse(readAll(bodies, "session-a", "m-large", chunks))).toEqual({ text, blocks });
		expect(bodies.project(original).bodyRef?.chunks).toBe(chunks);

		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: 0, hash: "stale" });
		expectChanged(bodies, { sessionId: "session-a", messageId: "missing", index: 0, hash: chunks[0] });
		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: chunks.length, hash: chunks[0] });
		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: -1, hash: chunks[0] });
		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: 0.5, hash: chunks[0] });
		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: Number.NaN, hash: chunks[0] });
		expectChanged(bodies, { sessionId: "session-a", messageId: "m-large", index: 0, hash: 1 });
		expectChanged(bodies, { sessionId: "other", messageId: "m-large", index: 0, hash: chunks[0] });
		expect(bodies.read({ messageId: "m-large", index: 0, hash: chunks[0] }).text.length).toBeGreaterThan(0);
	});

	test("fit references unprefixed messages and leaves an existing bodyRef untouched", () => {
		const bodies = new AssistantBodies("s", 0);
		const raw = answer("m-fit", "small");
		const fitted = bodies.fit(raw);
		expect(fitted.bodyRef?.sessionId).toBe("s");
		expect(fitted.bodyRef?.secretEpoch).toBe(0);
		expect(fitted.text).toBe("");
		expect(fitted.blocks).toBeUndefined();
		expect(JSON.parse(readAll(bodies, "s", "m-fit", fitted.bodyRef!.chunks))).toEqual({ text: "small" });
		expect(bodies.fit(fitted)).toBe(fitted);
	});

	test("keeps surrogate pairs intact at slice boundaries", () => {
		const bodies = new AssistantBodies("s", 0);
		const text = `${"a".repeat(SLICE - 10)}😀${"b".repeat(SLICE)}`;
		const projected = bodies.project(answer("m-surrogate", text));
		const chunks = projected.bodyRef!.chunks;
		expect(chunks.length).toBeGreaterThan(1);
		expect(readAll(bodies, "s", "m-surrogate", chunks)).toBe(JSON.stringify({ text, blocks: undefined }));
		for (const [index, hash] of chunks.entries()) {
			const part = bodies.read({ sessionId: "s", messageId: "m-surrogate", index, hash }).text;
			const last = part.charCodeAt(part.length - 1);
			expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
		}
	});

	test("reuses unchanged prefix hashes and serves replaced chunks only from the bounded fallback", () => {
		let now = 1_000;
		const bodies = new AssistantBodies("s", 1, {
			now: () => now,
			fallbackBytes: 20_000,
			fallbackTtlMs: 100,
		});
		const base = "a".repeat(150_000);
		const first = bodies.project(answer("m", base)).bodyRef!.chunks;
		expect(first.length).toBe(3);
		const second = bodies.project(answer("m", `${base}tail`)).bodyRef!.chunks;
		expect(second.slice(0, 2)).toEqual(first.slice(0, 2));
		expect(second[2]).not.toBe(first[2]);

		// The old full body is larger than the fallback budget, so only its replaced tail can fit.
		expect(JSON.parse(readAll(bodies, "s", "m", first))).toEqual({ text: base });
		expect(JSON.parse(readAll(bodies, "s", "m", second))).toEqual({ text: `${base}tail` });

		now += 99;
		expect(JSON.parse(readAll(bodies, "s", "m", first))).toEqual({ text: base });
		now += 1;
		expectChanged(bodies, { sessionId: "s", messageId: "m", index: 2, hash: first[2] });
		expect(bodies.read({ sessionId: "s", messageId: "m", index: 0, hash: first[0] }).text.length).toBeGreaterThan(0);
		expect(JSON.parse(readAll(bodies, "s", "m", second))).toEqual({ text: `${base}tail` });
	});

	test("evicts older replaced chunks within the byte bound", () => {
		const bodies = new AssistantBodies("s", 1, { fallbackBytes: 20_000, fallbackTtlMs: 10_000 });
		const base = "a".repeat(150_000);
		const first = bodies.project(answer("m", base)).bodyRef!.chunks;
		const second = bodies.project(answer("m", `${base}!`)).bodyRef!.chunks;
		const third = bodies.project(answer("m", `${base}!!`)).bodyRef!.chunks;

		expectChanged(bodies, { sessionId: "s", messageId: "m", index: 2, hash: first[2] });
		expect(bodies.read({ sessionId: "s", messageId: "m", index: 2, hash: second[2] }).text).toContain("!");
		expect(bodies.read({ sessionId: "s", messageId: "m", index: 0, hash: first[0] }).text.length).toBeGreaterThan(0);
		expect(JSON.parse(readAll(bodies, "s", "m", third))).toEqual({ text: `${base}!!` });
	});

	test("drops replaced chunks larger than the fallback budget while keeping the prefix readable", () => {
		const bodies = new AssistantBodies("s", 0, { fallbackBytes: 100 });
		const base = "a".repeat(150_000);
		const first = bodies.project(answer("m", base)).bodyRef!.chunks;
		bodies.project(answer("m", `${base}!`));
		expectChanged(bodies, { sessionId: "s", messageId: "m", index: 2, hash: first[2] });
		expect(bodies.read({ sessionId: "s", messageId: "m", index: 0, hash: first[0] }).text.length).toBeGreaterThan(0);
	});

	test("scopes fallback to its owner, session and secret epoch", () => {
		const options = { fallbackTtlMs: 10_000 };
		const owner = new AssistantBodies("session-a", 1, options);
		const other = new AssistantBodies("session-b", 1, options);
		const nextEpoch = new AssistantBodies("session-a", 2, options);
		const base = "a".repeat(150_000);
		const first = owner.project(answer("m", base)).bodyRef!.chunks;
		owner.project(answer("m", `${base}!`));

		expect(
			owner.read({ sessionId: "session-a", messageId: "m", index: 2, hash: first[2] }).text.length,
		).toBeGreaterThan(0);
		expectChanged(owner, { sessionId: "session-b", messageId: "m", index: 2, hash: first[2] });
		expectChanged(other, { sessionId: "session-b", messageId: "m", index: 2, hash: first[2] });
		expectChanged(nextEpoch, { sessionId: "session-a", messageId: "m", index: 2, hash: first[2] });
	});

	test("binds chunk digests to the secret epoch so an old reference never matches a new epoch", () => {
		const oldEpoch = new AssistantBodies("s", 1);
		const newEpoch = new AssistantBodies("s", 2);
		const text = "x".repeat(70_000);
		const oldRef = oldEpoch.project(answer("m", text)).bodyRef!;
		const newRef = newEpoch.project(answer("m", text)).bodyRef!;
		expect(newRef.secretEpoch).toBe(2);
		expect(newRef.chunks).not.toEqual(oldRef.chunks);
		expectChanged(newEpoch, { sessionId: "s", messageId: "m", index: 0, hash: oldRef.chunks[0] });
		expect(readAll(newEpoch, "s", "m", newRef.chunks)).toBe(JSON.stringify({ text, blocks: undefined }));
	});

	test("does not let a budget-excluded projection candidate evict the previous page on a repeat fetch", () => {
		const bodies = new AssistantBodies("s", 1);
		const page1 = [bodies.project(answer("p1-a", "a".repeat(70_000)))];
		bodies.retain(page1);
		const page1Chunks = page1[0]!.bodyRef!.chunks;

		const returned = bodies.project(answer("p2-a", "b".repeat(70_000)));
		const excluded = bodies.project(answer("p2-b", "c".repeat(70_000)));
		bodies.retain([returned]);
		expect(readAll(bodies, "s", "p1-a", page1Chunks).length).toBeGreaterThan(0);

		// Re-fetching the same returned page must keep the previous page readable, and the
		// candidate that was never returned must not be retained as a previous page.
		const returnedAgain = bodies.project(answer("p2-a", "b".repeat(70_000)));
		const excludedAgain = bodies.project(answer("p2-b", "c".repeat(70_000)));
		bodies.retain([returnedAgain]);
		expect(readAll(bodies, "s", "p1-a", page1Chunks).length).toBeGreaterThan(0);
		expectChanged(bodies, {
			sessionId: "s",
			messageId: "p2-b",
			index: 0,
			hash: excluded.bodyRef!.chunks[0],
		});
		expectChanged(bodies, {
			sessionId: "s",
			messageId: "p2-b",
			index: 0,
			hash: excludedAgain.bodyRef!.chunks[0],
		});
	});

	test("keeps one previous history page readable and drops older pages", () => {
		const bodies = new AssistantBodies("s", 1);
		const page = (fill: string, ids: string[]) => ids.map(id => bodies.project(answer(id, fill.repeat(70_000))));
		const page1 = page("a", ["p1-a", "p1-b"]);
		bodies.retain(page1);
		const page1Refs = page1.map(message => [message.id, message.bodyRef!.chunks] as const);

		const page2 = page("b", ["p2-a"]);
		bodies.retain(page2);
		const page2Refs = page2.map(message => [message.id, message.bodyRef!.chunks] as const);
		for (const [id, chunks] of page1Refs) expect(readAll(bodies, "s", id, chunks).length).toBeGreaterThan(0);

		bodies.retain(page2);
		for (const [id, chunks] of page1Refs) expect(readAll(bodies, "s", id, chunks).length).toBeGreaterThan(0);

		const page3 = page("c", ["p3-a"]);
		bodies.retain(page3);
		for (const [id, chunks] of page1Refs)
			expectChanged(bodies, { sessionId: "s", messageId: id, index: 0, hash: chunks[0] });
		for (const [id, chunks] of page2Refs) expect(readAll(bodies, "s", id, chunks).length).toBeGreaterThan(0);
		expect(readAll(bodies, "s", "p3-a", page3[0]!.bodyRef!.chunks).length).toBeGreaterThan(0);
	});

	test("bounds the retained previous page by bytes", () => {
		const bodies = new AssistantBodies("s", 1, { previousPageBytes: 100_000 });
		const page1 = [
			bodies.project(answer("p1-a", "a".repeat(70_000))),
			bodies.project(answer("p1-b", "b".repeat(70_000))),
		];
		bodies.retain(page1);
		const page2 = [bodies.project(answer("p2-a", "c".repeat(70_000)))];
		bodies.retain(page2);

		expectChanged(bodies, {
			sessionId: "s",
			messageId: "p1-a",
			index: 0,
			hash: page1[0]!.bodyRef!.chunks[0],
		});
		expect(readAll(bodies, "s", "p1-b", page1[1]!.bodyRef!.chunks)).toBe(
			JSON.stringify({ text: "b".repeat(70_000), blocks: undefined }),
		);
		expect(JSON.parse(readAll(bodies, "s", "p2-a", page2[0]!.bodyRef!.chunks))).toEqual({
			text: "c".repeat(70_000),
		});
	});
});
