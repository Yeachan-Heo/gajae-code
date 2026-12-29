import * as fs from "node:fs";
import * as path from "node:path";
import { MemorySessionStorage, type SessionStorage } from "../../src/session/session-storage";

/**
 * A host-supplied memory store whose effective-store identity marker cannot be created while
 * `GJC_TEST_HOST_IDENTITY_FAIL_MARKER` points at an existing file. Removing the marker lets the
 * same store establish its identity later, simulating a transient identity-path setup failure.
 */
export function createSessionStorage(): SessionStorage {
	const inner = new MemorySessionStorage();
	return new Proxy(inner, {
		get(target, property) {
			const member = Reflect.get(target, property, target) as unknown;
			if (typeof member !== "function") return member;
			return (...args: unknown[]) => {
				if (
					property === "writeTextSync" &&
					typeof args[0] === "string" &&
					path.basename(args[0]) === ".gjc-host-store-identity"
				) {
					const marker = process.env.GJC_TEST_HOST_IDENTITY_FAIL_MARKER;
					if (marker && fs.existsSync(marker)) throw new Error("simulated transient host identity write failure");
				}
				return (member as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	}) as SessionStorage;
}
