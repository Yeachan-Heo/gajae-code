import * as fs from "node:fs";
import * as path from "node:path";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";

const [root, step, readyPath, targetName = "session.jsonl"] = process.argv.slice(2);
if (!root || !step || !readyPath) throw new Error("Invalid fixture arguments");
const baseDir = path.join(root, "scope");
fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
const destination = path.join(baseDir, targetName);
await Bun.write(destination, "predecessor\n");
fs.chmodSync(destination, 0o600);
ManagedSessionStorageTestHooks.forcePathBacked = true;
const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), baseDir);
try {
	ManagedSessionStorageTestHooks.afterReplaceStep = (current, target) => {
		if (current !== step || target !== destination) return;
		fs.writeFileSync(readyPath, "ready\n", { mode: 0o600 });
		process.kill(process.pid, "SIGSTOP");
	};
	store.replaceSync("session.jsonl", Buffer.from("successor\n"));
} finally {
	store.close();
}
