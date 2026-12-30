import { MemorySessionStorage } from "../../src/session/session-storage";

/**
 * A store that omits the verified-deletion method required by host session storage.
 */
export function createSessionStorage() {
	const store = new MemorySessionStorage();
	return new Proxy(store, {
		get(target, property) {
			if (property === "deleteSessionVerified") return undefined;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
