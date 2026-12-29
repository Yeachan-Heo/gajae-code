import { createHash } from "node:crypto";
import type {
	NativeDirectoryTreeSnapshot,
	SessionDerivedFileAuthorization,
	SessionDerivedFileIdentity,
	SessionStorageFileIdentity,
} from "../session-storage";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";

export interface ExplicitDeletePlan {
	readonly version: 1;
	readonly path: string;
	readonly sessionId: string;
	readonly parent: { dev: bigint; ino: bigint };
	readonly transcript?: { identity: SessionDerivedFileIdentity; quarantine: string };
	readonly tree?: NativeDirectoryTreeSnapshot;
	readonly spills: readonly SessionDerivedFileAuthorization[];
}

function encode(plan: ExplicitDeletePlan): Buffer {
	return Buffer.from(
		JSON.stringify(plan, (_key, value: unknown) =>
			typeof value === "bigint" ? { decimal: value.toString() } : value,
		),
	);
}

function decode(bytes: Uint8Array): ExplicitDeletePlan {
	const plan = JSON.parse(Buffer.from(bytes).toString("utf8"), (_key, value: unknown) => {
		if (value && typeof value === "object" && "decimal" in value) {
			if (Object.keys(value).length !== 1 || typeof value.decimal !== "string" || !/^-?[0-9]+$/.test(value.decimal))
				throw new Error("Invalid deletion identity");
			return BigInt(value.decimal);
		}
		return value;
	});
	if (plan?.version !== 1 || !encode(plan).equals(bytes)) throw new Error("Invalid deletion plan");
	return plan;
}

interface TreeRemovalProgress {
	readonly started: boolean;
	readonly completed: boolean;
	begin(): void;
	complete(): void;
}

/** Called only under the transcript lock. The journal is private to the runtime,
 * never loaded from files an explicit session directory supplies. A terminal
 * receipt prevents an absent-path retry from claiming a newer generation. */
export function runExplicitDelete(
	directory: string,
	pathname: string,
	sessionId: string,
	parent: { dev: bigint; ino: bigint },
	capture: () => ExplicitDeletePlan,
	apply: (plan: ExplicitDeletePlan, replay: boolean, tree: TreeRemovalProgress) => void,
	live: boolean,
	forkIdentity?: SessionStorageFileIdentity,
): void {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	try {
		const key = createHash("sha256")
			.update(JSON.stringify([pathname, sessionId]))
			.digest("hex");
		const name = `${key}.plan`;
		const receipt = `${key}.complete`;
		const previous = store.readExpected(name);
		const existing = previous ? decode(previous.bytes) : undefined;
		if (forkIdentity) {
			const identity = existing?.transcript?.identity;
			if (
				!identity ||
				identity.dev !== forkIdentity.dev ||
				identity.ino !== forkIdentity.ino ||
				identity.size !== forkIdentity.size ||
				identity.mtimeNs !== forkIdentity.mtimeNs ||
				identity.sha256 !== forkIdentity.sha256
			)
				throw new Error("Missing matching fork deletion plan");
		}
		const completed = store.readExpected(receipt);
		if (completed) {
			if (
				live ||
				!previous ||
				!Buffer.from(completed.bytes).equals(createHash("sha256").update(previous.bytes).digest())
			)
				throw new Error("Completed deletion conflicts with current session");
			return;
		}
		const treeName = `${key}.tree-complete`;
		const treeReceipt = store.readExpected(treeName);
		const startedName = `${key}.tree-started`;
		const started = process.platform === "win32" ? store.readExpected(startedName) : undefined;
		if ((started || treeReceipt) && !previous) throw new Error("Missing original deletion plan");
		const plan = existing ?? capture();
		if (
			plan.path !== pathname ||
			plan.sessionId !== sessionId ||
			plan.parent.dev !== parent.dev ||
			plan.parent.ino !== parent.ino
		)
			throw new Error("Deletion plan does not match session or parent");
		const bytes = encode(plan);
		if (!previous) {
			store.publishNoReplaceSync(name, bytes);
			const saved = store.readExpected(name);
			if (!saved || !bytes.equals(saved.bytes)) throw new Error("Deletion plan was not durably recorded");
		}
		// A successful Windows removal leaves no retained directory to inspect.
		// Bind that step to the original plan before starting spill cleanup;
		// missing paths by themselves are never proof of removal.
		const digest = createHash("sha256").update(bytes).digest();
		if (
			(started || treeReceipt) &&
			(!plan.tree ||
				live ||
				(started && !digest.equals(started.bytes)) ||
				(treeReceipt && !digest.equals(treeReceipt.bytes)))
		) {
			throw new Error("Artifact completion conflicts with the deletion plan");
		}
		apply(plan, !!previous, {
			started: !!started,
			completed: !!treeReceipt,
			begin() {
				if (process.platform === "win32" && !started) store.publishNoReplaceSync(startedName, digest);
			},
			complete() {
				store.publishNoReplaceSync(treeName, digest);
			},
		});
		store.publishNoReplaceSync(receipt, digest);
	} finally {
		store.close();
	}
}
