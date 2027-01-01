import { vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { ArtifactManager } from "../../src/session/artifacts";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";

const [root, dir] = process.argv.slice(2);
if (!root || !dir || !process.send) throw new Error("Expected artifact lookup worker arguments");

const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), dir);
const manager = new ArtifactManager(store);
const target = path.resolve(dir);
let visits = 0;
let listings = 0;
let asyncListings = 0;
let syncListings = 0;
const originalAsync = fsp.opendir;
const originalSync = fsSync.opendirSync;
const matches = (value: unknown) => {
	try {
		return path.resolve(String(value)) === target;
	} catch {
		return false;
	}
};
const asyncSpy = vi.spyOn(fsp, "opendir").mockImplementation(((...args: Parameters<typeof fsp.opendir>) => {
	const pending = originalAsync(...args);
	if (!matches(args[0])) return pending;
	return pending.then(directory => {
		listings++;
		asyncListings++;
		const wrapped = {
			async *[Symbol.asyncIterator]() {
				for await (const entry of directory) {
					visits++;
					yield entry;
				}
			},
			close: () => directory.close(),
		};
		return wrapped as unknown as typeof directory;
	});
}) as typeof fsp.opendir);
const syncSpy = vi.spyOn(fsSync, "opendirSync").mockImplementation(((
	...args: Parameters<typeof fsSync.opendirSync>
) => {
	const directory = originalSync(...args);
	if (!matches(args[0])) return directory;
	listings++;
	syncListings++;
	const wrapped = {
		readSync: () => {
			const entry = directory.readSync();
			if (entry) visits++;
			return entry;
		},
		closeSync: () => directory.closeSync(),
	};
	return wrapped as unknown as typeof directory;
}) as typeof fsSync.opendirSync);

function takeCounts() {
	const counts = { visits, listings, asyncListings, syncListings };
	visits = listings = asyncListings = syncListings = 0;
	return counts;
}

const send = (message: Record<string, unknown>) => process.send!(message);

try {
	const warmId = await manager.save("warm", "read");
	takeCounts();
	send({ event: "ready", id: warmId });
	process.on("message", async raw => {
		const message = raw as { op?: string; command?: string; content?: string; id?: string };
		try {
			if (message.command === "close") {
				asyncSpy.mockRestore();
				syncSpy.mockRestore();
				store.close();
				send({ event: "closed", op: message.op });
				setTimeout(() => process.exit(0), 10);
				return;
			}
			if (message.command === "save") {
				const id = await manager.save(message.content ?? "", "read");
				send({ event: "result", op: message.op, id, text: message.content, ...takeCounts() });
				return;
			}
			if (message.command === "read") {
				const text = await manager.readRange(message.id ?? "");
				send({ event: "result", op: message.op, id: message.id, text, ...takeCounts() });
				return;
			}
			throw new Error("unknown_command");
		} catch (error) {
			send({ event: "error", op: message.op, message: error instanceof Error ? error.message : String(error) });
			process.exit(1);
		}
	});
} catch (error) {
	send({ event: "error", message: error instanceof Error ? error.message : String(error) });
	process.exit(1);
}
