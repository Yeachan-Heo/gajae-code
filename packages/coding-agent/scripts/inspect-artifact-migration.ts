import * as path from "node:path";
import * as util from "node:util";
import { canonicalFileId } from "../src/sdk/session-readonly/inspection";
import { bindManagedCandidateDigest, listManagedCandidates } from "../src/sdk/session-readonly/scope";
import { inspectLegacyArtifactMigration } from "../src/session/internal/artifact-migration-preflight";
import {
	managedDirectoryIdentityForScope,
	managedRootForScope,
	resolveManagedGcScopeForRead,
} from "../src/session/internal/managed-session-scope";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";

// An offline operator diagnostic, not a lock, migration receipt or writer gate.
// Stop writers and GC before running. Never accept an artifact directory as input.
function resolveSource(agentDir: string, cwd: string, sessionId: string) {
	const resolved = resolveManagedGcScopeForRead({ agentDir, cwd, sessionsRoot: path.join(agentDir, "sessions") });
	if (resolved.kind !== "resolved") throw new Error("invalid_scope");
	const { scope } = resolved;
	const listing = listManagedCandidates(scope);
	if (listing.kind !== "complete" || listing.invalid.length) throw new Error("incomplete_listing");
	const matches = listing.owned.filter(candidate => candidate.sessionId === sessionId);
	const candidate = matches[0];
	// A v2 managed *scope* may still use the legacy flat artifact layout.
	if (matches.length !== 1 || candidate.provenance !== "v2" || path.dirname(candidate.path) !== scope.directoryPath)
		throw new Error("ambiguous_or_missing_session");
	const bound = bindManagedCandidateDigest(candidate, scope);
	if (bound?.identity.nlink !== 1n || bound.identity.ctimeNs === undefined) throw new Error("source_changed");
	const directory = managedDirectoryIdentityForScope(scope);
	return {
		root: managedRootForScope(scope),
		directory: {
			canonicalPath: scope.directoryPath,
			dev: canonicalFileId(directory.dev),
			ino: canonicalFileId(directory.ino),
		},
		identity: { ...bound.identity, nlink: bound.identity.nlink, ctimeNs: bound.identity.ctimeNs },
	};
}

async function inspect(agentDir: string, cwd: string, sessionId: string) {
	const source = resolveSource(agentDir, cwd, sessionId);
	const { root, directory, identity } = source;
	const store = new ManagedSessionDescendantStore(
		root,
		directory.canonicalPath,
		undefined,
		"default",
		agentDir,
		directory,
		"read-only",
	);
	try {
		const name = path.basename(identity.canonicalPath);
		store.readRangeExpectedSync(name, 0, 0, identity);
		const report = await inspectLegacyArtifactMigration(store, name, sessionId);
		store.readRangeExpectedSync(name, 0, 0, identity);
		if (!util.isDeepStrictEqual(source, resolveSource(agentDir, cwd, sessionId))) throw new Error("source_changed");
		store.verifyRootSecurity();
		return report;
	} finally {
		store.close();
	}
}

const [mode, agentDir, cwd, sessionId, ...extra] = Bun.argv.slice(2);
if (mode !== "--offline" || !agentDir || !cwd || !sessionId || extra.length) {
	process.stderr.write(
		"Stop writers and GC, then use: bun scripts/inspect-artifact-migration.ts --offline <agent-dir> <cwd> <session-id>\n",
	);
	process.exitCode = 2;
} else {
	try {
		const report = await inspect(path.resolve(agentDir), path.resolve(cwd), sessionId);
		process.stdout.write(
			`${JSON.stringify(report, (_, value) => (typeof value === "bigint" ? value.toString() : value))}\n`,
		);
	} catch {
		// Native and filesystem exceptions may contain user paths or transcript fragments.
		process.stderr.write("Artifact preflight refused: session or artifact evidence could not be verified.\n");
		process.exitCode = 1;
	}
}
