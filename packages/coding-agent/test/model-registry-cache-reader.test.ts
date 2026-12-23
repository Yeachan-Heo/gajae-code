import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, closeModelCache, SqliteAuthCredentialStore } from "@gajae-code/ai/core";
import { ModelRegistry, type ModelRegistryDependencies } from "../src/config/model-registry";
import { resolveCliModel } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";

test("an injected static cache reader avoids creating models.db while resolving bundled selectors", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "registry-cache-reader-"));
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	const reads: string[] = [];
	let registry: ModelRegistry | undefined;
	try {
		const settings = await Settings.loadReadonly({ agentDir: directory, cwd: directory });
		const before = await fs.readdir(directory);
		registry = new ModelRegistry(auth, path.join(directory, "models.yml"), settings, {
			agentDir: directory,
			automaticRefresh: false,
			readModelCache: (provider, _ttl, _now, cachePath) => {
				expect(cachePath).toBe(path.join(directory, "models.db"));
				reads.push(provider);
				return null;
			},
		});
		expect(reads.length).toBeGreaterThan(0);
		const result = resolveCliModel({ cliModel: "openai/gpt-4o", modelRegistry: registry });
		expect(result.model?.provider).toBe("openai");
		expect(result.model?.id).toBe("gpt-4o");
		await registry.dispose();
		expect(await fs.readdir(directory)).toEqual(before);
	} finally {
		await registry?.dispose();
		auth.close();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("an injected cache reader may return an entry without withdrawal evidence", () => {
	// Callers implementing this hook against the base CacheEntry shape omit withheldModelIds;
	// the optional field must keep their non-null returns assignable.
	const legacyReader: ModelRegistryDependencies["readModelCache"] = () => ({
		models: [],
		fresh: true,
		authoritative: false,
		updatedAt: 0,
		staticFingerprint: "",
		dynamicModelIds: undefined,
		dynamicModelProvenance: undefined,
		discoveryUserAgent: undefined,
	});
	expect(legacyReader("openai", 0, Date.now)?.withheldModelIds).toBeUndefined();
});

test("normal registry construction keeps its existing writable cache path", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "registry-default-reader-"));
	const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	let registry: ModelRegistry | undefined;
	try {
		const settings = await Settings.loadReadonly({ agentDir: directory, cwd: directory });
		registry = new ModelRegistry(auth, path.join(directory, "models.yml"), settings, {
			agentDir: directory,
			automaticRefresh: false,
		});
		expect(await Bun.file(path.join(directory, "models.db")).exists()).toBe(true);
		expect(resolveCliModel({ cliModel: "openai/gpt-4o", modelRegistry: registry }).model?.id).toBe("gpt-4o");
	} finally {
		await registry?.dispose();
		auth.close();
		closeModelCache(path.join(directory, "models.db"));
		await fs.rm(directory, { recursive: true, force: true });
	}
});
