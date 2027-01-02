import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
	replaceManagedFileSync,
} from "../../src/session/internal/managed-session-storage";

const [root, step, targetName = "session.jsonl"] = process.argv.slice(2);
if (!root || !step) throw new Error("Invalid fixture arguments");
const baseDir = path.join(root, "scope");
fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
const destination = path.join(baseDir, targetName);
await Bun.write(destination, "predecessor\n");
fs.chmodSync(destination, 0o600);
ManagedSessionStorageTestHooks.forcePathBacked = true;
if (
	step === "old-writer-post-exchange" ||
	step === "current-writer-post-exchange" ||
	step === "old-writer-receipt-pending" ||
	step === "old-writer-cleanup-receipt"
) {
	const before = fs.lstatSync(destination, { bigint: true });
	const destinationBytes = Buffer.from(await Bun.file(destination).arrayBuffer());
	const expected = {
		dev: before.dev,
		ino: before.ino,
		nlink: before.nlink,
		size: Number(before.size),
		mtimeNs: before.mtimeNs,
		ctimeNs: before.ctimeNs,
		sha256: createHash("sha256").update(destinationBytes).digest("hex"),
	};
	const exchangeStep = step === "old-writer-post-exchange" || step === "current-writer-post-exchange";
	let obstacle: string | undefined;

	ManagedSessionStorageTestHooks.afterReplaceStep = (current, target) => {
		if (target !== destination) return;
		if (!exchangeStep) {
			const killStep = step === "old-writer-receipt-pending" ? "receipt-pending" : "cleanup-receipt";
			if (current === killStep) process.kill(process.pid, "SIGKILL");
			return;
		}
		if (current !== "cleanup-receipt") return;
		// This hook runs synchronously between native cleanup steps and cannot await Bun.file/Bun.write.
		const receiptName = fs.readdirSync(baseDir).find(name => {
			if (!name.startsWith(".gjc-replace-cleanup-")) return false;
			try {
				const candidate = JSON.parse(fs.readFileSync(path.join(baseDir, name), "utf8")) as {
					destination?: unknown;
				};
				return candidate.destination === destination;
			} catch {
				return false;
			}
		});
		if (!receiptName) throw new Error("Old writer cleanup receipt is missing");
		const receipt = JSON.parse(fs.readFileSync(path.join(baseDir, receiptName), "utf8")) as { staging?: unknown };
		if (typeof receipt.staging !== "string") throw new Error("Old writer receipt staging is missing");
		const sourceIno = fs.lstatSync(receipt.staging, { bigint: true }).ino;
		obstacle = path.join(
			baseDir,
			`.gjc-exact-replace-source-cleanup-${sourceIno.toString(16)}-${process.pid.toString(16)}`,
		);
		// Synchronous crash step: the native exchange must see the obstacle before returning.
		fs.writeFileSync(obstacle, "obstacle\n", { mode: 0o600 });
	};
	try {
		replaceManagedFileSync(
			destination,
			Buffer.from("successor\n"),
			managedDirectoryRoot(root),
			"default",
			undefined,
			expected,
			undefined,
			step === "current-writer-post-exchange" ? { pendingWorkRoot: managedDirectoryRoot(root) } : {},
		);
		throw new Error("Old writer completed without interruption");
	} catch (error) {
		if (error instanceof Error && error.message === "Old writer completed without interruption") throw error;
		if (obstacle) {
			try {
				await fs.promises.unlink(obstacle);
			} catch {}
		}
		process.kill(process.pid, "SIGKILL");
	}
	throw new Error("Old writer did not stop after interruption");
}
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
