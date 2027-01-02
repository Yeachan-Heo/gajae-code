import * as fs from "node:fs";
import * as path from "node:path";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";

const [root, step] = process.argv.slice(2);
if (!root || !step) throw new Error("Invalid fixture arguments");
const scope = path.join(root, "scope");
const nestedRelative = ".gjc-task-artifact-owners/owner-nested/manifest.json";
const nestedParent = path.join(scope, ".gjc-task-artifact-owners", "owner-nested");
fs.mkdirSync(nestedParent, { recursive: true, mode: 0o700 });
const destination = path.join(scope, nestedRelative);
await Bun.write(destination, "predecessor\n");
fs.chmodSync(destination, 0o600);
ManagedSessionStorageTestHooks.forcePathBacked = true;
const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), scope);
try {
	const expected = store.readExpected(nestedRelative);
	if (!expected) throw new Error("nested destination missing");
	ManagedSessionStorageTestHooks.afterReplaceStep = (current, target) => {
		if (current === step && target === destination) process.kill(process.pid, "SIGKILL");
	};
	store.replaceExpectedIdentitySync(nestedRelative, Buffer.from("successor\n"), expected.identity);
} finally {
	store.close();
}
throw new Error(`Fixture completed without killing at ${step}`);
