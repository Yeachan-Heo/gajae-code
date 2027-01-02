import * as fs from "node:fs";
import * as path from "node:path";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";

const [root, step] = process.argv.slice(2);
if (!root || !step) throw new Error("Invalid fixture arguments");
const components = Array.from({ length: 6 }, (_, index) => `${index}${"d".repeat(199)}`);
const baseDir = path.join(root, ...components);
fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
const destination = path.join(baseDir, "session.jsonl");
await Bun.write(destination, "predecessor\n");
fs.chmodSync(destination, 0o600);
ManagedSessionStorageTestHooks.forcePathBacked = true;
const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), baseDir);
try {
	ManagedSessionStorageTestHooks.afterReplaceStep = (current, target) => {
		if (current === step && target === destination) process.kill(process.pid, "SIGKILL");
	};
	store.replaceSync("session.jsonl", Buffer.from("successor\n"));
} finally {
	store.close();
}
throw new Error(`Fixture completed without killing at ${step}`);
