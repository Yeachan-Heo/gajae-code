import { describe, expect, it } from "bun:test";
import type { Message } from "@gajae-code/ai";
import { AppendOnlyContextManager, type BuildOptions } from "../src/append-only-context";
import type { AgentContext } from "../src/types";

const BUILD_OPTS: BuildOptions = { intentTracing: false };

function makeContext(): AgentContext {
	return { systemPrompt: ["sys"], messages: [], tools: [] };
}
const msg = (content: string, role: Message["role"] = "user"): Message => ({ role, content }) as Message;
const blocks = (text: string) => [{ type: "text" as const, text }];
const nestedMsg = (text: string) => ({ role: "user" as const, content: blocks(text), timestamp: 1 });
const contents = (mgr: AppendOnlyContextManager): unknown[] =>
	mgr.build(makeContext(), BUILD_OPTS).messages.map(m => m.content);

describe("AppendOnlyContextManager seeded-fork rebase (W4 / F9)", () => {
	it("reads a matching accessor only once and detects later content changes", () => {
		const seed = { role: "user" as const, content: "initial", timestamp: 1 };
		const manager = AppendOnlyContextManager.forkFromSeed({ messages: [seed], options: BUILD_OPTS });
		let reads = 0;
		const source = {
			...seed,
			get content() {
				reads++;
				return seed.content;
			},
		};
		manager.syncMessages([source]);
		expect(reads).toBe(1);
		expect(contents(manager)).toEqual(["initial"]);
		seed.content = "changed";
		manager.syncMessages([source]);
		expect(contents(manager)).toEqual(["initial", "changed"]);
	});

	it("shares the immutable vector and isolates subsequent tail changes", () => {
		const parent = new AppendOnlyContextManager();
		parent.seedNormalizedMessages([msg("one"), msg("two")]);
		const base = parent.log.entries();
		const child = AppendOnlyContextManager.forkFromSeed({ messages: base, options: BUILD_OPTS });
		expect(child.log.entries()).toBe(base);
		parent.replaceTailMessage(msg("changed"));
		child.syncMessages([msg("child")]);
		expect(contents(parent)).toEqual(["one", "changed"]);
		expect(contents(child)).toEqual(["one", "two", "child"]);
	});

	it("shares immutable snapshots between generations without freezing caller data", () => {
		const source = nestedMsg("inherited");
		const parent = AppendOnlyContextManager.forkFromSeed({ messages: [source], options: BUILD_OPTS });
		const child = AppendOnlyContextManager.forkFromSeed({ messages: parent.log.entries(), options: BUILD_OPTS });
		const inherited = child.log.entries()[0]!;
		expect(inherited).toBe(parent.log.entries()[0]);
		expect(Object.isFrozen(inherited)).toBe(true);
		expect(Object.isFrozen(inherited.content)).toBe(true);
		expect(Object.isFrozen(inherited.content[0])).toBe(true);
		source.content[0]!.text = "changed";
		expect(contents(child)).toEqual([blocks("inherited")]);
	});

	it("preserves both forks' inherited messages when the shared seed is edited after forking", () => {
		const source = nestedMsg("original");
		const seed = { messages: [source], options: BUILD_OPTS };
		const left = AppendOnlyContextManager.forkFromSeed(seed);
		const right = AppendOnlyContextManager.forkFromSeed(seed);

		source.content[0]!.text = "edited at source";
		left.syncMessages([nestedMsg("original"), msg("left")]);
		right.syncMessages([msg("right")]);
		expect(contents(left)).toEqual([blocks("original"), "left"]);
		expect(contents(right)).toEqual([blocks("original"), "right"]);
	});

	it("applies in-place child edits only to the fork that resyncs the same message object", () => {
		const seed = { messages: [nestedMsg("seed")], options: BUILD_OPTS };
		const left = AppendOnlyContextManager.forkFromSeed(seed);
		const right = AppendOnlyContextManager.forkFromSeed(seed);
		const child = nestedMsg("draft");
		const history = [child];
		left.syncMessages(history);
		right.syncMessages(history);

		child.content[0]!.text = "revision";
		expect(contents(left)).toEqual([blocks("seed"), blocks("draft")]);
		left.syncMessages(history);
		expect(contents(left)).toEqual([blocks("seed"), blocks("revision")]);

		child.content[0]!.text = "final";
		expect(contents(left)).toEqual([blocks("seed"), blocks("revision")]);
		expect(contents(right)).toEqual([blocks("seed"), blocks("draft")]);
		right.syncMessages(history);
		expect(contents(right)).toEqual([blocks("seed"), blocks("final")]);
		expect(contents(left)).toEqual([blocks("seed"), blocks("revision")]);
	});

	it("rebases (not throws) when a seeded fork's provider context shrinks below the last sync", () => {
		const seed = [msg("s1"), msg("s2", "assistant")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		// Grow: seed + child turns (still starts with the seed prefix).
		mgr.syncMessages([...seed, msg("c1"), msg("c2", "assistant"), msg("c3")]);
		expect(contents(mgr)).toEqual(["s1", "s2", "c1", "c2", "c3"]);

		// Provider compacts to a SHORTER array that still begins with the seed prefix.
		expect(() => mgr.syncMessages([...seed, msg("c1")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "c1"]);

		// After rebase the inherited seed remains active, and explicit seed input is not duplicated.
		mgr.syncMessages([...seed, msg("c1"), msg("c4", "assistant")]);
		expect(contents(mgr)).toEqual(["s1", "s2", "c1", "c4"]);
	});

	it("rebases (not throws) when an already-synced message in a seeded fork is rewritten in place", () => {
		const seed = [msg("s1"), msg("s2", "assistant")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([...seed, msg("c1")]);
		expect(contents(mgr)).toEqual(["s1", "s2", "c1"]);

		// Same length, but the synced child message changed content (in-place rewrite).
		expect(() => mgr.syncMessages([seed[0]!, seed[1]!, msg("c1-rewritten")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "c1-rewritten"]);
	});

	it("still appends normally for a seeded fork that grows without rewriting the seed", () => {
		const seed = [msg("s1")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([...seed, msg("a", "assistant")]);
		mgr.syncMessages([...seed, msg("a", "assistant"), msg("b")]);
		expect(contents(mgr)).toEqual(["s1", "a", "b"]);
	});

	it("preserves inherited seed when compacted child context omits the seed prefix", () => {
		const seed = [msg("s1"), msg("s2", "assistant")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([...seed, msg("c1"), msg("c2", "assistant"), msg("c3")]);

		// Real forked task sessions can compact child-local entries without persisting
		// the inherited seed as session messages. The manager must rebase to the
		// synthetic seed + compacted child context, not the seedless normalized input.
		expect(() => mgr.syncMessages([msg("child-summary"), msg("c3")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "child-summary", "c3"]);
	});

	it("preserves inherited seed across successive seedless child compactions", () => {
		const seed = [msg("s1"), msg("s2", "assistant")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([...seed, msg("c1"), msg("c2", "assistant"), msg("c3")]);

		expect(() => mgr.syncMessages([msg("child-summary-1"), msg("c3")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "child-summary-1", "c3"]);

		expect(() => mgr.syncMessages([msg("child-summary-2")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "child-summary-2"]);
	});

	it("does not duplicate inherited seed when compacted child context includes the seed prefix", () => {
		const seed = [msg("s1"), msg("s2", "assistant")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([...seed, msg("c1"), msg("c2", "assistant")]);

		expect(() => mgr.syncMessages([...seed, msg("child-summary")])).not.toThrow();
		expect(contents(mgr)).toEqual(["s1", "s2", "child-summary"]);
	});

	it("alternates explicit and implicit prefixes across edits, truncation and release", () => {
		const seed = [msg("a"), msg("b")];
		const mgr = AppendOnlyContextManager.forkFromSeed({ messages: seed, options: BUILD_OPTS });
		mgr.syncMessages([msg("c"), msg("d")]);
		mgr.syncMessages([...seed, msg("c"), msg("d"), msg("e")]);
		expect(contents(mgr)).toEqual(["a", "b", "c", "d", "e"]);
		mgr.syncMessages([]);
		expect(contents(mgr)).toEqual(["a", "b"]);
		mgr.replaceTailMessage(msg("replacement"));
		mgr.syncMessages([msg("child")]);
		expect(contents(mgr)).toEqual(["a", "replacement", "child"]);
		mgr.releaseAfterHistoryRewrite({ preserveSeededPrefix: true });
		mgr.syncMessages([msg("updated")]);
		expect(contents(mgr)).toEqual(["a", "replacement", "updated"]);
	});

	it("keeps ordinary no-seed compaction behavior unchanged", () => {
		const mgr = new AppendOnlyContextManager();
		mgr.syncMessages([msg("a"), msg("b", "assistant"), msg("c")]);
		expect(contents(mgr)).toEqual(["a", "b", "c"]);

		expect(() => mgr.syncMessages([msg("summary")])).not.toThrow();
		expect(contents(mgr)).toEqual(["summary"]);
	});
});
