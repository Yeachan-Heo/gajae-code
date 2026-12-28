import { createHash } from "node:crypto";
import type {
	NativeDirectoryTreeSnapshot,
	SessionDerivedFileAuthorization,
	SessionDerivedFileIdentity,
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

/** Called only under the transcript lock. The journal is private to the runtime,
 * never loaded from files an explicit session directory supplies. A terminal
 * receipt prevents an absent-path retry from claiming a newer generation. */
export function runExplicitDelete(
	directory: string,
	pathname: string,
	sessionId: string,
	parent: { dev: bigint; ino: bigint },
	capture: () => ExplicitDeletePlan,
	apply: (plan: ExplicitDeletePlan, replay: boolean) => void,
	live: boolean,
): void {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	try {
		const key = createHash("sha256")
			.update(JSON.stringify([pathname, sessionId]))
			.digest("hex");
		const name = `${key}.plan`;
		const receipt = `${key}.complete`;
		const previous = store.readExpected(name);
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
		const plan = previous ? decode(previous.bytes) : capture();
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
		apply(plan, !!previous);
		store.publishNoReplaceSync(receipt, createHash("sha256").update(bytes).digest());
	} finally {
		store.close();
	}
}
