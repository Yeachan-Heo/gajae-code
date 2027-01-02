import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DeliveryJournal } from "../src/delivery-journal";
import { writeDesktopState } from "../src/durable-state";

const directories: string[] = [];
async function directory(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-delivery-"));
	directories.push(dir);
	return dir;
}
afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

for (const stage of ["file", "directory"]) {
	test.if(stage === "file" || process.platform !== "win32")(
		`catalog ${stage} sync failure is not acknowledged`,
		async () => {
			const dir = await directory();
			const catalog = Bun.file(path.join(dir, "catalog.json"));
			await Bun.write(catalog, "old");
			const open = fs.open;
			vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
				const handle = await open(file, flags, mode);
				if (stage === "directory" ? file === dir : flags === "wx")
					handle.sync = async () => {
						throw new Error("sync failed");
					};
				return handle;
			});
			await expect(writeDesktopState(dir, "catalog", "new")).rejects.toThrow("sync failed");
			expect(await fs.readdir(dir)).toEqual(["catalog.json"]);
			expect(await catalog.text()).toBe(stage === "file" ? "old" : "new");
		},
	);
}

describe("delivery journal", () => {
	test("serializes duplicate admission and preserves metadata across restart", async () => {
		const dir = await directory();
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		const results = await Promise.allSettled([journal.begin("one", "session"), journal.begin("one", "session")]);
		expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
		await journal.update("one", { disposition: "queued", sdkSubmissionId: "sdk" });
		await journal.begin("two", "session");
		await journal.update("two", { disposition: "removed" });
		const restored = new DeliveryJournal(dir);
		await restored.initialize();
		expect(restored.list()).toEqual([
			{ id: "one", sessionId: "session", disposition: "unknown", sdkSubmissionId: "sdk" },
			{ id: "two", sessionId: "session", disposition: "removed" },
		]);
		await expect(restored.begin("one", "session")).rejects.toThrow("Duplicate delivery id");
		await restored.ack("one");
		await restored.ack("one");
		await restored.ack("two");
		expect(JSON.parse(await Bun.file(path.join(dir, "deliveries.json")).text())).toEqual({
			version: 1,
			receipts: [],
			acknowledged: ["one", "two"],
		});
		const afterAck = new DeliveryJournal(dir);
		await afterAck.initialize();
		await afterAck.ack("one");
		await afterAck.ack("missing");
		await afterAck.ack("missing");
		await expect(afterAck.begin("missing", "session")).rejects.toThrow("Duplicate delivery id");
		await expect(afterAck.begin("one", "session")).rejects.toThrow("Duplicate delivery id");
	});

	test("ack rejects active receipts and late observers cannot overwrite finals", async () => {
		const journal = new DeliveryJournal(await directory());
		await journal.initialize();
		await journal.begin("id", "session");
		for (const disposition of ["pending", "accepted", "queued"] as const) {
			await journal.update("id", { disposition });
			await expect(journal.ack("id")).rejects.toThrow("not final");
		}
		await journal.update("id", { disposition: "cancelled" });
		await journal.update("id", { disposition: "accepted" });
		expect(journal.list()[0]?.disposition).toBe("cancelled");
		await journal.ack("id");
		await journal.update("id", { disposition: "completed" });
		expect(journal.list()).toEqual([]);
	});

	test("failed persistence does not admit an in-memory delivery", async () => {
		const dir = await directory();
		const blocked = path.join(dir, "blocked");
		const journal = new DeliveryJournal(blocked);
		await journal.initialize();
		await fs.writeFile(blocked, "not a directory");
		await expect(journal.begin("id", "session")).rejects.toThrow();
		expect(journal.list()).toEqual([]);
		expect(await fs.readFile(blocked, "utf8")).toBe("not a directory");
	});

	test("a failed transition is unknown in memory and after restart", async () => {
		const dir = await directory();
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		await journal.begin("id", "session");
		const moved = `${dir}-moved`;
		directories.push(moved);
		await fs.rename(dir, moved);
		await fs.writeFile(dir, "not a directory");
		await expect(journal.update("id", { disposition: "accepted" })).rejects.toThrow();
		expect(journal.list()).toContainEqual(expect.objectContaining({ id: "id", disposition: "unknown" }));
		expect(JSON.parse(await fs.readFile(path.join(moved, "deliveries.json"), "utf8")).receipts).toEqual([
			{ id: "id", sessionId: "session", disposition: "pending" },
		]);
		const restored = new DeliveryJournal(moved);
		await restored.initialize();
		expect(restored.list()).toContainEqual(expect.objectContaining({ id: "id", disposition: "unknown" }));
	});

	test("sync failure never commits admission in memory", async () => {
		const dir = await directory();
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		const probe = await fs.open(path.join(dir, "probe"), "w");
		const prototype = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
		await probe.close();
		const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("sync failed"));
		await expect(journal.begin("id", "session")).rejects.toThrow("sync failed");
		expect(sync).toHaveBeenCalled();
		expect(journal.list()).toEqual([]);
		sync.mockRestore();
		const restored = new DeliveryJournal(dir);
		await restored.initialize();
		expect(restored.list()).toEqual([]);
	});

	test.skipIf(process.platform === "win32")(
		"directory sync failure after rename remains unknown across restart",
		async () => {
			const dir = await directory();
			const journal = new DeliveryJournal(dir);
			await journal.initialize();
			await journal.begin("id", "session");
			const probe = await fs.open(path.join(dir, "probe"), "w");
			const prototype = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
			await probe.close();
			const original = prototype.sync;
			let calls = 0;
			const sync = vi.spyOn(prototype, "sync").mockImplementation(function (this: typeof probe) {
				if (++calls === 2) return Promise.reject(new Error("directory sync failed"));
				return original.call(this);
			});
			await expect(journal.update("id", { disposition: "accepted" })).rejects.toThrow("directory sync failed");
			expect(journal.list()).toContainEqual(expect.objectContaining({ id: "id", disposition: "unknown" }));
			sync.mockRestore();
			const restored = new DeliveryJournal(dir);
			await restored.initialize();
			expect(restored.list()).toContainEqual(expect.objectContaining({ id: "id", disposition: "unknown" }));
		},
	);

	test("Windows keeps file sync and atomic rename but skips the unsupported directory fsync", async () => {
		const dir = await directory();
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			const probe = await fs.open(path.join(dir, "probe"), "w");
			const prototype = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
			await probe.close();
			const sync = vi.spyOn(prototype, "sync");
			await journal.begin("id", "session");
			expect(sync).toHaveBeenCalledTimes(1);
			sync.mockClear();
			const restored = new DeliveryJournal(dir);
			await restored.initialize();
			expect(sync).toHaveBeenCalledTimes(1);
			expect(restored.list()).toContainEqual({ id: "id", sessionId: "session", disposition: "unknown" });
			sync.mockRestore();
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	test("competing lifecycle transitions never regress a terminal outcome", async () => {
		const journal = new DeliveryJournal(await directory());
		await journal.initialize();
		await journal.begin("id", "session");
		await Promise.all([
			journal.update("id", { disposition: "removed" }),
			journal.update("id", { disposition: "accepted" }),
			journal.update("id", { disposition: "completed" }),
		]);
		expect(journal.list()).toEqual([{ id: "id", sessionId: "session", disposition: "removed" }]);
	});

	test("forgetting a conversation drops its receipts durably and still accepts late acknowledgements", async () => {
		const dir = await directory();
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		await journal.begin("gone-final", "deleted");
		await journal.update("gone-final", { disposition: "failed", error: "Prompt failed" });
		await journal.begin("gone-active", "deleted");
		await journal.begin("kept", "other");
		await journal.forget("deleted");
		expect(journal.list()).toEqual([{ id: "kept", sessionId: "other", disposition: "pending" }]);
		// A late acknowledgement and a late observer for a forgotten receipt are harmless.
		await journal.ack("gone-final");
		await journal.update("gone-active", { disposition: "completed" });
		await expect(journal.begin("gone-active", "deleted")).rejects.toThrow("Duplicate delivery id");
		const restored = new DeliveryJournal(dir);
		await restored.initialize();
		expect(restored.list()).toEqual([{ id: "kept", sessionId: "other", disposition: "unknown" }]);
	});

	test("bounds persisted acknowledgement tombstones", async () => {
		const dir = await directory();
		const acknowledged = Array.from({ length: 4098 }, (_, index) => `id-${index}`);
		await Bun.write(path.join(dir, "deliveries.json"), JSON.stringify({ version: 1, receipts: [], acknowledged }));
		const journal = new DeliveryJournal(dir);
		await journal.initialize();
		const saved = JSON.parse(await Bun.file(path.join(dir, "deliveries.json")).text()) as {
			acknowledged: string[];
		};
		expect(saved.acknowledged).toHaveLength(4096);
		expect(saved.acknowledged[0]).toBe("id-2");
		expect(saved.acknowledged.at(-1)).toBe("id-4097");
		expect(journal.hasAcknowledged("id-2")).toBe(true);
	});

	test("invalid persisted data fails closed", async () => {
		const dir = await directory();
		await Bun.write(
			path.join(dir, "deliveries.json"),
			JSON.stringify({
				version: 1,
				receipts: [{ id: "id", sessionId: "session", disposition: "invented" }],
				acknowledged: [],
			}),
		);
		await expect(new DeliveryJournal(dir).initialize()).rejects.toThrow("Invalid delivery journal");
	});
});
