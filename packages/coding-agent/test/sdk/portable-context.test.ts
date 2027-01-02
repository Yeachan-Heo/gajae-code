import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { safeRm } from "../../../../scripts/safe-cleanup";
import { capturePortableContext, importPortableContext, reservePortableSession } from "../../src/sdk/portable-context";
import { SessionManager } from "../../src/session/session-manager";

const redact = (text: string) => text.replaceAll("secret-fixture", "[masked]");

test("receiver can bind an id before the checkout exists but cannot replay or copy the reservation", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-portable-"));
	const source = SessionManager.inMemory(root);
	try {
		source.appendMessage({ role: "user", content: "review", timestamp: 1 });
		const packet = capturePortableContext(source, { redact });
		const reservation = reservePortableSession();
		const cwd = path.join(root, "fresh");
		expect(await fs.readdir(root)).toEqual([]);
		await fs.mkdir(cwd);
		const ids: string[] = [];
		const options = {
			cwd,
			directory: path.join(root, "sessions"),
			reservation,
			reviewedDigest: packet.digest,
			beforePublish: async (id: string) => {
				ids.push(id);
			},
		};
		await expect(importPortableContext(packet.json, { ...options, reservation: { ...reservation } })).rejects.toThrow(
			"reservation",
		);
		const manager = await importPortableContext(packet.json, options);
		try {
			expect(manager.getSessionId()).toBe(reservation.sessionId);
		} finally {
			await manager.close();
		}
		await expect(importPortableContext(packet.json, options)).rejects.toThrow("reservation");
		expect(ids).toEqual([reservation.sessionId]);
	} finally {
		await source.close();
		await safeRm(root, { recursive: true, force: true });
	}
});

test("active root summary survives without traversing sibling messages or parsing unrelated extension data", async () => {
	const source = SessionManager.inMemory();
	try {
		source.appendMessage({ role: "user", content: "abandoned sibling", timestamp: 1 });
		source.branchWithSummary(null, "checkpoint secret-fixture");
		const { json } = capturePortableContext(source, { redact });
		expect(JSON.parse(json).items).toEqual([{ kind: "summary", text: "checkpoint [masked]" }]);
		source.appendCustomMessageEntry("session-handoff", "unrelated extension prose", true);
		source.appendCustomMessageEntry(
			"session-handoff",
			JSON.stringify({ historicalConversation: [{ kind: "user", text: "unrelated" }] }),
			true,
		);
		expect(JSON.parse(capturePortableContext(source, { redact }).json).items).toEqual(JSON.parse(json).items);
	} finally {
		await source.close();
	}
});

test("only current branch history travels; import cannot dispatch tools or restore permissions", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-portable-"));
	const source = SessionManager.inMemory(root);
	try {
		const first = source.appendMessage({ role: "user", content: "continue secret-fixture", timestamp: 1 });
		source.appendMessage({ role: "user", content: "sibling", timestamp: 2 });
		source.branch(first);
		source.appendMessage({ role: "user", content: '{"authorization":"alpha,opaque-suffix"}', timestamp: 2 });
		source.appendCustomEntry("credentials", { token: "private" });
		source.appendMessage({
			role: "toolResult",
			toolCallId: "internal",
			toolName: "read",
			content: [{ type: "text", text: "read secret-fixture" }],
			details: { raw: "private" },
			isError: false,
			timestamp: 3,
		});
		const before = source.getLeafId();
		const packet = capturePortableContext(source, {
			redact,
			includeToolResults: true,
			progress: [{ name: "QA", tasks: [{ content: "verify", status: "pending" }] }],
		});
		expect(packet.json).not.toMatch(/sibling|private|secret-fixture|internal|opaque-suffix/);
		expect(packet.json).toContain("read: read [masked]");
		expect(packet.json).toContain("QA [pending] verify");
		expect(capturePortableContext(source, { redact }).json).not.toContain("read: read");
		let recorded = "";
		const imported = await importPortableContext(packet.json, {
			cwd: root,
			directory: path.join(root, "sessions"),
			reviewedDigest: packet.digest,
			beforePublish: async id => {
				recorded = id;
			},
		});
		const file = imported.getSessionFile();
		await imported.close();
		if (!file) throw new Error("Missing destination file");
		const destination = await SessionManager.open(file, path.join(root, "sessions"));
		try {
			const onward = capturePortableContext(destination, { redact });
			expect(onward.json).toContain("continue [masked]");
			expect(onward.json).not.toContain("read: read");
			expect(recorded).toBe(destination.getSessionId());
			expect(recorded).not.toBe(source.getSessionId());
			expect(source.getLeafId()).toBe(before);
			expect(destination.buildSessionContext().messages.map(m => m.role)).toEqual(["custom"]);
			expect(JSON.stringify(destination.buildSessionContext().messages)).toContain("continue [masked]");
		} finally {
			await destination.close();
		}
	} finally {
		await source.close();
		await safeRm(root, { recursive: true, force: true });
	}
});

test("strips legacy thinking labels from active branch and compaction summaries but keeps their public prefix", async () => {
	const source = SessionManager.inMemory();
	try {
		const branchId = source.branchWithSummary(
			null,
			"branch checkpoint secret-fixture\n[Assistant thinking]: private branch reasoning\nprivate branch tail",
		);
		source.appendCompaction(
			"compaction checkpoint secret-fixture\n[Assistant thinking]: private compaction reasoning\nprivate compaction tail",
			undefined,
			branchId,
			100,
		);
		const { json } = capturePortableContext(source, { redact });
		expect(JSON.parse(json).items).toEqual([
			{ kind: "summary", text: "branch checkpoint [masked]" },
			{ kind: "summary", text: "compaction checkpoint [masked]" },
		]);
		expect(json).not.toContain("[Assistant thinking]");
		expect(json).not.toContain("private");
	} finally {
		await source.close();
	}
});

test("does not strip user text that starts a line with the legacy thinking label", async () => {
	const source = SessionManager.inMemory();
	try {
		source.appendMessage({
			role: "user",
			content: "normal user prefix\n[Assistant thinking]: literal user text\nliteral user tail",
			timestamp: 1,
		});
		const { json } = capturePortableContext(source, { redact });
		expect(JSON.parse(json).items).toEqual([
			{
				kind: "user",
				text: "normal user prefix\n[Assistant thinking]: literal user text\nliteral user tail",
			},
		]);
	} finally {
		await source.close();
	}
});

test("rejects a re-digested packet whose summary has a legacy thinking label before publication", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-portable-"));
	const source = SessionManager.inMemory(cwd);
	try {
		source.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const packet = capturePortableContext(source, { redact });
		const forged = JSON.parse(packet.json) as { items: Array<{ kind: string; text: string }> };
		forged.items.push({ kind: "summary", text: "public prefix\n[Assistant thinking]: hidden reasoning" });
		const forgedJson = JSON.stringify(forged);
		const forgedDigest = new Bun.CryptoHasher("sha256").update(forgedJson).digest("hex");
		let attempted = 0;
		await expect(
			importPortableContext(forgedJson, {
				cwd,
				managed: true,
				agentDir: path.join(cwd, "agent"),
				reviewedDigest: forgedDigest,
				beforePublish: async () => {
					attempted++;
				},
			}),
		).rejects.toThrow("Invalid handoff item");
		expect(attempted).toBe(0);
	} finally {
		await source.close();
		await safeRm(cwd, { recursive: true, force: true });
	}
});

test("rejects tampering, executable roles, and refused journal writes before publication", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-portable-"));
	const source = SessionManager.inMemory(cwd);
	try {
		source.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const packet = capturePortableContext(source, { redact });
		let attempted = 0;
		const options = {
			cwd,
			managed: true as const,
			agentDir: path.join(cwd, "agent"),
			reviewedDigest: packet.digest,
			beforePublish: async () => {
				attempted++;
				throw new Error("journal unavailable");
			},
		};
		await expect(importPortableContext(`${packet.json} `, options)).rejects.toThrow("match review");
		const forged = packet.json.replace('"user"', '"developer"');
		await expect(
			importPortableContext(forged, {
				...options,
				reviewedDigest: new Bun.CryptoHasher("sha256").update(forged).digest("hex"),
			}),
		).rejects.toThrow("Invalid handoff item");
		expect(attempted).toBe(0);
		await expect(importPortableContext(packet.json, options)).rejects.toThrow("journal unavailable");
		expect(attempted).toBe(1);
		expect(await Array.fromAsync(new Bun.Glob("**/*.jsonl").scan({ cwd, dot: true }))).toEqual([]);
	} finally {
		await source.close();
		await safeRm(cwd, { recursive: true, force: true });
	}
});
