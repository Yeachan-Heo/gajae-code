import { MemorySessionStorage } from "../../src/session/session-storage";

/**
 * A store that omits the inherited reader method `readTextPrefix`. Host session storage
 * requires the complete non-optional SessionStorage contract, so loading must fail closed.
 */
export function createSessionStorage() {
	const store = new MemorySessionStorage();
	return new Proxy(store, {
		get(target, property) {
			if (property === "readTextPrefix") return undefined;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
