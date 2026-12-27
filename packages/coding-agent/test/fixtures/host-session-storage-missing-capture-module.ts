import { MemorySessionStorage } from "../../src/session/session-storage";

/**
 * A store that omits the artifact-authority capture method required for verified host-store deletion.
 */
export function createSessionStorage() {
	const store = new MemorySessionStorage();
	return new Proxy(store, {
		get(target, property) {
			if (property === "captureVerifiedDeleteArtifactsSync") return undefined;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
