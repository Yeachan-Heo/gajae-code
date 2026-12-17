import * as path from "node:path";
import { FileSessionStorage, type SessionStorage } from "../../src/session/session-storage";

/**
 * A host store that keeps every transcript under a vault directory instead of the managed
 * sessions directory, so no transcript exists at the path the session manager reports and the
 * filesystem inventory cannot find it. It is shared by processes through the two env vars.
 */
export function createSessionStorage(): SessionStorage {
	const vaultEnv = () => {
		const logicalRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		const vault = process.env.GJC_TEST_VAULT_DIR;
		if (!logicalRoot || !vault) throw new Error("vault env is not set");
		return { logicalRoot, vault };
	};
	vaultEnv();
	const inner = new FileSessionStorage();
	const toPhysical = (value: string) => {
		const { logicalRoot, vault } = vaultEnv();
		const relative = path.relative(logicalRoot, value);
		return relative.startsWith("..") || path.isAbsolute(relative) ? value : path.join(vault, relative);
	};
	const toLogical = (value: string) => {
		const { logicalRoot, vault } = vaultEnv();
		const relative = path.relative(vault, value);
		return relative.startsWith("..") || path.isAbsolute(relative) ? value : path.join(logicalRoot, relative);
	};
	return new Proxy(inner, {
		get(target, property) {
			const member = Reflect.get(target, property, target) as unknown;
			if (typeof member !== "function") return member;
			return (...args: unknown[]) => {
				const mapped = args.map((arg, index) =>
					typeof arg === "string" && (index === 0 || /rename|copy|link|move/i.test(String(property)))
						? toPhysical(arg)
						: arg,
				);
				const result = (member as (...a: unknown[]) => unknown).apply(target, mapped);
				return property === "listFilesSync" && Array.isArray(result)
					? result.map(entry => toLogical(String(entry)))
					: result;
			};
		},
	}) as SessionStorage;
}
