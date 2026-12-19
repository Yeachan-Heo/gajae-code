import { MemorySessionStorage } from "../../src/session/session-storage";

/**
 * A store that satisfies the general SessionStorage contract but omits the optional
 * readSnapshotSync capability. Host session storage requires it, so loading must fail closed.
 */
export function createSessionStorage() {
	const store = new MemorySessionStorage();
	return new Proxy(store, {
		get(target, property) {
			if (property === "readSnapshotSync") return undefined;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
