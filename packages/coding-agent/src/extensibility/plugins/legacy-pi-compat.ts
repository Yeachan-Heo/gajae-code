import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";
import {
	applyOwnerOnlyPathSecurity,
	verifyOwnerOnlyPathSecurity,
	verifyOwnerOnlyPathSecurityExpected,
} from "@gajae-code/natives";
import { isEnoent, postmortem } from "@gajae-code/utils";
import { ownedTempRootTemplate, resolveTempRoot } from "../../gjc-runtime/owned-temp-root";

// Canonical scope for in-process pi packages. Plugins published against any of
// the aliased scopes below (mariozechner's original publish, earendil-works'
// fork, or the canonical @gajae-code scope itself) are remapped to this scope and
// resolved against the bundled copy that ships inside the gjc binary. This
// keeps plugins running against the exact runtime state of the host (single
// module registry, single tool registry, etc.) regardless of which historical
// scope name they happened to declare in their peerDependencies.
const CANONICAL_PI_SCOPE = "@gajae-code";

// Scopes that have historically been used to publish (or alias) the same set
// of internal pi-* packages. `@gajae-code` is intentionally included so that
// direct imports of the canonical name still flow through `Bun.resolveSync`
// against the host binary, avoiding a duplicate copy being pulled in from a
// plugin's own node_modules tree at install time.
const PI_SCOPE_ALIASES = ["gajae-code", "mariozechner", "earendil-works"] as const;

// Internal package basenames historically used by Pi plugins plus the current
// Gajae package basenames bundled inside the gjc binary.
const PI_PACKAGE_NAME_REMAPS: ReadonlyMap<string, string> = new Map<string, string>([
	["agent-core", "agent-core"],
	["ai", "ai"],
	["coding-agent", "coding-agent"],
	["gajae-code", "coding-agent"],
	["natives", "natives"],
	["pi-agent-core", "agent-core"],
	["pi-ai", "ai"],
	["pi-natives", "natives"],
	["pi-tui", "tui"],
	["pi-utils", "utils"],
	["tui", "tui"],
	["utils", "utils"],
]);

const PI_PACKAGE_NAMES = [...PI_PACKAGE_NAME_REMAPS.keys()] as const;

const PI_SCOPE_ALTERNATION = PI_SCOPE_ALIASES.join("|");
const PI_PACKAGE_ALTERNATION = PI_PACKAGE_NAMES.join("|");

// Upstream `@mariozechner/*` packages exposed a few subpaths at the package
// root that we relocated under a different folder. Each entry rewrites
// `<pkg>/<from>` → `<pkg>/<to>` after the scope has been canonicalised, so
// plugins importing the upstream layout still resolve to a real file in our
// bundled copy. Add new entries as `pkg/from -> pkg/to` whenever a plugin
// surfaces another upstream-only subpath that breaks resolution.
const PI_SUBPATH_REMAPS: ReadonlyMap<string, string> = new Map<string, string>([
	// `@mariozechner/pi-ai/oauth` re-exported `./utils/oauth/index.js`.
	// Our pi-ai keeps the implementation under `utils/oauth` but never added a
	// root-level re-export, so map the upstream subpath onto it directly.
	["pi-ai/oauth", "ai/utils/oauth"],
]);

const LEGACY_PI_SPECIFIER_FILTER = new RegExp(`^@(?:${PI_SCOPE_ALTERNATION})/(?:${PI_PACKAGE_ALTERNATION})(?:/.*)?$`);
const LEGACY_PI_IMPORT_SPECIFIER_REGEX = new RegExp(
	`((?:from\\s+|import\\s*\\(\\s*)["'])(@(?:${PI_SCOPE_ALTERNATION})/(?:${PI_PACKAGE_ALTERNATION})(?:/[^"'()\\s]+)?)(["'])`,
	"g",
);
const LEGACY_PI_FILE_PREFIX = "gjc-legacy-pi-file:";
const LEGACY_PI_FILE_NAMESPACE = "gjc-legacy-pi-file";
const resolvedSpecifierFallbacks = new Map<string, string>();

// Extensions that imported `@sinclair/typebox` directly used to resolve against a
// real `@sinclair/typebox` install. The runtime dep was replaced with the Zod-backed
// shim under `extensibility/typebox.ts`; plugins still importing the public name
// are redirected to that shim so existing extensions keep working without code
// changes. Submodules like `@sinclair/typebox/compiler` are intentionally not
// remapped — those expose TypeBox-only APIs the shim does not provide and plugins
// relying on them must vendor `@sinclair/typebox` directly.
const TYPEBOX_SPECIFIER = "@sinclair/typebox";
const TYPEBOX_SPECIFIER_FILTER = /^@sinclair\/typebox$/;
const TYPEBOX_SHIM_PATH = path.resolve(import.meta.dir, "../typebox.ts");

let isLegacyPiSpecifierShimInstalled = false;

function remapLegacyPiSpecifier(specifier: string): string | null {
	if (!LEGACY_PI_SPECIFIER_FILTER.test(specifier)) {
		return null;
	}
	const slashIdx = specifier.indexOf("/", 1);
	// Filter guarantees a slash exists, but guard anyway to keep the type narrow.
	if (slashIdx === -1) {
		return null;
	}
	const rest = specifier.slice(slashIdx + 1);
	const [packageName, ...subpathParts] = rest.split("/");
	const canonicalPackageName = PI_PACKAGE_NAME_REMAPS.get(packageName);
	if (!canonicalPackageName) {
		return null;
	}
	const canonicalRest = [canonicalPackageName, ...subpathParts].join("/");
	const remappedSubpath = PI_SUBPATH_REMAPS.get(rest) ?? PI_SUBPATH_REMAPS.get(canonicalRest) ?? canonicalRest;
	return `${CANONICAL_PI_SCOPE}/${remappedSubpath}`;
}

function getResolvedSpecifier(specifier: string): string {
	const cached = resolvedSpecifierFallbacks.get(specifier);
	if (cached) {
		return cached;
	}

	const resolved = Bun.resolveSync(specifier, import.meta.dir);
	resolvedSpecifierFallbacks.set(specifier, resolved);
	return resolved;
}

function toImportSpecifier(resolvedPath: string): string {
	return url.pathToFileURL(resolvedPath).href;
}

function rewriteLegacyPiImports(source: string): string {
	return source.replace(
		LEGACY_PI_IMPORT_SPECIFIER_REGEX,
		(match, prefix: string, specifier: string, suffix: string) => {
			const remappedSpecifier = remapLegacyPiSpecifier(specifier);
			if (!remappedSpecifier) {
				return match;
			}

			try {
				return `${prefix}${toImportSpecifier(getResolvedSpecifier(remappedSpecifier))}${suffix}`;
			} catch {
				// Resolution failed — typically in compiled binary mode where
				// Bun.resolveSync cannot walk up from /$bunfs/root to find the
				// bundled node_modules. Return the original specifier unchanged so
				// rewriteBareImportsForLegacyExtension can resolve it against the
				// plugin's own installed peer deps instead.
				return match;
			}
		},
	);
}

// Match static `from "..."` / `from '...'` import specifiers.
const STATIC_IMPORT_SPECIFIER_REGEX = /(from\s+["'])([^"']+)(["'])/g;
// Match static imports plus dynamic `import("...")` / `import('...')` specifiers.
const ANY_IMPORT_SPECIFIER_REGEX = /((?:from\s+|import\s*\(\s*)["'])([^"']+)(["'])/g;

/** Resolve bare imports against the extension directory before loading mirrored legacy Pi files. */
function isUrlLikeSpecifier(specifier: string): boolean {
	// Windows drive-letter paths (e.g. `C:\foo` or `C:/foo`) also match the URL
	// scheme shape `[A-Za-z][A-Za-z\d+.-]*:`. Treat them as filesystem paths so
	// `toRewrittenImportSpecifier` converts them to `file://` URLs instead of
	// emitting raw paths whose `\n`, `\U`, ... get eaten by TS string-literal
	// escapes inside the mirrored extension file.
	if (/^[a-zA-Z]:[\\/]/.test(specifier)) return false;
	return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier);
}

function shouldPreserveImportSpecifier(specifier: string): boolean {
	return specifier.startsWith(".") || path.isAbsolute(specifier) || isUrlLikeSpecifier(specifier);
}

function toRewrittenImportSpecifier(resolvedPath: string): string {
	return isUrlLikeSpecifier(resolvedPath) ? resolvedPath : toImportSpecifier(resolvedPath);
}

function rewriteBareImportsForLegacyExtension(source: string, importerPath: string): string {
	const importerDir = path.dirname(importerPath);
	return source.replace(ANY_IMPORT_SPECIFIER_REGEX, (match, prefix: string, specifier: string, suffix: string) => {
		// Skip relative, absolute, URL-style, and already-resolved Node specifiers.
		if (shouldPreserveImportSpecifier(specifier)) {
			return match;
		}
		if (specifier === TYPEBOX_SPECIFIER) {
			return `${prefix}${toRewrittenImportSpecifier(TYPEBOX_SHIM_PATH)}${suffix}`;
		}
		try {
			const resolved = Bun.resolveSync(specifier, importerDir);
			return `${prefix}${toRewrittenImportSpecifier(resolved)}${suffix}`;
		} catch {
			return match;
		}
	});
}

interface PrivateMirrorRoot {
	path: string;
	dev: bigint;
	ino: bigint;
}

interface LegacyPiMirrorState {
	root: PrivateMirrorRoot;
	seen: Map<string, string>;
	sources: Map<string, string>;
}

interface LegacyPiLifecycleState {
	roots: Set<PrivateMirrorRoot>;
	released: boolean;
}

/** Lifecycle owner for the mirror roots and in-memory source snapshots retained by legacy module loads. */
export interface LegacyPiModuleLifecycle {
	/** Idempotently release every mirror root and source snapshot retained by this owner. */
	release(): Promise<void>;
}

const legacyPiLifecycleStates = new WeakMap<LegacyPiModuleLifecycle, LegacyPiLifecycleState>();

/** Create a lifecycle owner for one extension-loading scope, such as an SDK session. */
export function createLegacyPiModuleLifecycle(): LegacyPiModuleLifecycle {
	const state: LegacyPiLifecycleState = { roots: new Set(), released: false };
	const lifecycle: LegacyPiModuleLifecycle = {
		async release() {
			if (state.released) return;
			state.released = true;
			const roots = [...state.roots];
			state.roots.clear();
			await Promise.allSettled(roots.map(root => releaseMirrorRoot(root)));
		},
	};
	legacyPiLifecycleStates.set(lifecycle, state);
	return lifecycle;
}

function getMirrorPath(sourcePath: string, state: LegacyPiMirrorState): string {
	const extension = path.extname(sourcePath) || ".js";
	const digest = Bun.hash(sourcePath).toString(36);
	return path.join(state.root.path, `module-${digest}${extension}`);
}

async function rewriteRelativeImportsForLegacyExtension(
	source: string,
	importerPath: string,
	state: LegacyPiMirrorState,
): Promise<string> {
	const replacements = new Map<string, string>();

	for (const match of source.matchAll(STATIC_IMPORT_SPECIFIER_REGEX)) {
		const specifier = match[2];
		if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
			continue;
		}

		const resolved = Bun.resolveSync(specifier, path.dirname(importerPath));
		const mirrored = await mirrorLegacyPiFile(resolved, state);
		replacements.set(specifier, toImportSpecifier(mirrored));
	}

	if (replacements.size === 0) {
		return source;
	}

	return source.replace(STATIC_IMPORT_SPECIFIER_REGEX, (match, prefix: string, specifier: string, suffix: string) => {
		const replacement = replacements.get(specifier);
		return replacement ? `${prefix}${replacement}${suffix}` : match;
	});
}

async function rewriteLegacyPiImportsForRuntime(
	source: string,
	importerPath: string,
	state: LegacyPiMirrorState,
): Promise<string> {
	const withRelativeResolved = await rewriteRelativeImportsForLegacyExtension(source, importerPath, state);
	const withLegacyRemap = rewriteLegacyPiImports(withRelativeResolved);
	return rewriteBareImportsForLegacyExtension(withLegacyRemap, importerPath);
}

function isJsonSourcePath(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".json";
}

async function mirrorLegacyPiFile(sourcePath: string, state: LegacyPiMirrorState): Promise<string> {
	const resolvedPath = path.resolve(sourcePath);
	const cached = state.seen.get(resolvedPath);
	if (cached) {
		return cached;
	}

	const mirrorPath = getMirrorPath(resolvedPath, state);
	state.seen.set(resolvedPath, mirrorPath);

	const raw = await Bun.file(resolvedPath).text();
	// JSON is data, not code: keep it verbatim so import-like string values are not rewritten.
	const mirroredSource = isJsonSourcePath(resolvedPath)
		? raw
		: await rewriteLegacyPiImportsForRuntime(raw, resolvedPath, state);
	state.sources.set(path.resolve(mirrorPath), mirroredSource);
	await assertPrivateMirrorRoot(state.root);
	const handle = await fs.open(mirrorPath, "wx", 0o600);
	try {
		await assertPrivateMirrorRoot(state.root);
		await handle.writeFile(mirroredSource);
	} finally {
		await handle.close();
	}
	return mirrorPath;
}

function belongsToPrivateMirrorRoot(root: PrivateMirrorRoot, stat: fsSync.BigIntStats): boolean {
	return stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === root.dev && stat.ino === root.ino;
}

const retainedMirrorRoots = new Set<PrivateMirrorRoot>();
const mirrorSourcesByRoot = new Map<string, ReadonlyMap<string, string>>();
let mirrorCleanupRegistered = false;
let mirrorModuleDispatcherInstalled = false;

function retainMirrorRoot(root: PrivateMirrorRoot): void {
	retainedMirrorRoots.add(root);
	if (mirrorCleanupRegistered) return;
	mirrorCleanupRegistered = true;
	// The postmortem EXIT hook cannot await asynchronous cleanup, and direct process.exit()
	// paths (such as SDK shutdown) do not go through governed cleanup at all. Remove any root
	// that is still retained synchronously when the process exits so it cannot outlive us.
	process.once("exit", () => {
		for (const retained of retainedMirrorRoots) {
			try {
				if (!belongsToPrivateMirrorRoot(retained, fsSync.lstatSync(retained.path, { bigint: true }))) continue;
				fsSync.rmSync(retained.path, { recursive: true, force: true });
			} catch {}
		}
		retainedMirrorRoots.clear();
		mirrorSourcesByRoot.clear();
	});
	postmortem.register("legacy-pi-mirror-roots", async () => {
		const roots = [...retainedMirrorRoots];
		await Promise.allSettled(
			roots.map(async root => {
				if (await removePrivateMirrorRoot(root)) retainedMirrorRoots.delete(root);
			}),
		);
	});
}

function assertPrivateMirrorRootWindows(root: PrivateMirrorRoot): void {
	const verified = verifyOwnerOnlyPathSecurityExpected(root.path, "directory", root.dev, root.ino);
	if (verified?.ok !== true) throw new Error("Legacy extension mirror root changed or is no longer owner-private");
}

async function assertPrivateMirrorRoot(root: PrivateMirrorRoot): Promise<void> {
	if (process.platform === "win32") {
		assertPrivateMirrorRootWindows(root);
		return;
	}
	const stat = await fs.lstat(root.path, { bigint: true });
	const ownedByCurrentUser = typeof process.getuid !== "function" || stat.uid === BigInt(process.getuid());
	if (!ownedByCurrentUser || (stat.mode & 0o777n) !== 0o700n || !belongsToPrivateMirrorRoot(root, stat)) {
		throw new Error("Legacy extension mirror root changed or is no longer owner-private");
	}
	if (process.platform === "darwin") {
		const verified = verifyOwnerOnlyPathSecurity(root.path, "directory");
		if (verified?.ok !== true) {
			throw new Error("Legacy extension mirror root changed or is no longer owner-private");
		}
	}
}

/** Remove only the exact private root we created, never a replacement at the same path. */
async function removePrivateMirrorRoot(root: PrivateMirrorRoot): Promise<boolean> {
	try {
		const stat = await fs.lstat(root.path, { bigint: true });
		if (!belongsToPrivateMirrorRoot(root, stat)) return false;
	} catch (error) {
		return isEnoent(error);
	}
	try {
		await fs.rm(root.path, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}

/** Release one mirror root and its source snapshot, retaining exit cleanup only if removal failed. */
async function releaseMirrorRoot(root: PrivateMirrorRoot): Promise<boolean> {
	mirrorSourcesByRoot.delete(path.resolve(root.path));
	const removed = await removePrivateMirrorRoot(root);
	if (removed) retainedMirrorRoots.delete(root);
	return removed;
}

/**
 * Resolve the temp root and require every POSIX ancestor to be owner-protected against
 * cross-user replacement: owned by root or the current user, and group/other-writable
 * ancestors must carry the sticky bit (as `/tmp` does). A shared non-sticky parent would let
 * another user rename the unpredictable mirror root and substitute their own directory.
 */
async function assertSafePosixTempParent(tempRoot: string): Promise<string> {
	const canonical = await fs.realpath(tempRoot);
	const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
	let current = canonical;
	while (true) {
		const stat = await fs.lstat(current, { bigint: true });
		if (!stat.isDirectory() || stat.isSymbolicLink()) {
			throw new Error("Legacy extension mirror temp parent is not a directory");
		}
		if (uid !== undefined && stat.uid !== 0n && stat.uid !== uid) {
			throw new Error("Legacy extension mirror temp parent is not owner-protected");
		}
		const writable = (stat.mode & 0o022n) !== 0n;
		const sticky = (stat.mode & 0o1000n) !== 0n;
		if (writable && !sticky) {
			throw new Error("Legacy extension mirror temp parent is not owner-protected");
		}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return canonical;
}

/**
 * Register the authoritative rewritten source snapshot for one verified mirror root.
 * The shared dispatcher below serves every active root from this removable registry, so each
 * extension load does not register another permanent Bun plugin callback.
 */
function registerMirrorSources(root: PrivateMirrorRoot, sources: ReadonlyMap<string, string>): void {
	installMirrorModuleDispatcher();
	mirrorSourcesByRoot.set(path.resolve(root.path), sources);
}

/**
 * Bind module loading to the rewritten sources already written through each verified mirror root.
 * If a root path is replaced after final validation, Bun still receives those exact contents
 * instead of opening attacker-controlled bytes at the same path. The registry entry is removed
 * when the owning lifecycle releases the root, so repeated loads do not accumulate plugins or
 * source-map closures.
 */
function installMirrorModuleDispatcher(): void {
	if (mirrorModuleDispatcherInstalled) return;
	mirrorModuleDispatcherInstalled = true;
	Bun.plugin({
		name: "gjc:legacy-pi-mirror",
		setup(build) {
			build.onLoad({ filter: /[\\/]gjc-legacy-pi-mirror-[^\\/]+[\\/]/, namespace: "file" }, args => {
				const resolvedPath = path.resolve(args.path);
				const contents = mirrorSourcesByRoot.get(path.dirname(resolvedPath))?.get(resolvedPath);
				if (contents === undefined) {
					throw new Error("Legacy extension mirror module is not from the verified mirror");
				}
				if (isJsonSourcePath(args.path)) {
					// Bun's runtime JSON loader is selected by extension; an onLoad hook must preserve
					// its default export and top-level named exports through the object loader.
					const parsed: unknown = JSON.parse(contents);
					const exports: Record<string, unknown> = {};
					if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
						Object.assign(exports, parsed);
					}
					exports.default = parsed;
					return { exports, loader: "object" };
				}
				return { contents, loader: getLoader(args.path) };
			});
		},
	});
}

/**
 * A fresh owner-private directory for one extension load. The mirrored files are imported and run
 * as code, so the directory must not be one another local user can pre-create, link or write to:
 * `mkdtemp` picks an unpredictable name, and the result is verified before use. Windows has no
 * POSIX mode bits, so the directory's DACL is tightened and verified with the native owner-only
 * ACL check instead.
 *
 * POSIX parents are verified against cross-user replacement before the root is created, and the
 * directory identity (plus native ACL state on macOS) is re-validated before every mirror write
 * and before the import. Windows re-validates the exact native identity captured with
 * `{ bigint: true }`. All mirror files are
 * created with exclusive create so a replacement directory cannot redirect a write through a
 * pre-created symlink, and module loading is bound to the verified rewritten sources.
 */
async function createPrivateMirrorRoot(): Promise<PrivateMirrorRoot> {
	const configuredTempRoot = resolveTempRoot(process.env);
	const tempRoot =
		process.platform === "win32" ? configuredTempRoot : await assertSafePosixTempParent(configuredTempRoot);
	const rootPath = await fs.mkdtemp(ownedTempRootTemplate(tempRoot, "legacy_pi_mirrors"));
	try {
		if (process.platform === "win32") {
			const applied = applyOwnerOnlyPathSecurity(rootPath, "directory");
			if (applied?.ok !== true) throw new Error("Legacy extension mirror root is not owner-private");
			const stat = await fs.lstat(rootPath, { bigint: true });
			if (!stat.isDirectory() || stat.isSymbolicLink())
				throw new Error("Legacy extension mirror root is not owner-private");
			const root: PrivateMirrorRoot = { path: rootPath, dev: stat.dev, ino: stat.ino };
			assertPrivateMirrorRootWindows(root);
			return root;
		}
		if (process.platform === "darwin") {
			// Clear and verify any inherited extended ACLs before mirroring files under the root.
			const applied = applyOwnerOnlyPathSecurity(rootPath, "directory");
			if (applied?.ok !== true) throw new Error("Legacy extension mirror root is not owner-private");
		} else {
			await fs.chmod(rootPath, 0o700);
		}
		const stat = await fs.lstat(rootPath, { bigint: true });
		const ownedByCurrentUser = typeof process.getuid !== "function" || stat.uid === BigInt(process.getuid());
		if (!stat.isDirectory() || stat.isSymbolicLink() || !ownedByCurrentUser || (stat.mode & 0o777n) !== 0o700n)
			throw new Error("Legacy extension mirror root is not owner-private");
		if (process.platform === "darwin") {
			const verified = verifyOwnerOnlyPathSecurity(rootPath, "directory");
			if (verified?.ok !== true) throw new Error("Legacy extension mirror root is not owner-private");
		}
		return { path: rootPath, dev: stat.dev, ino: stat.ino };
	} catch (error) {
		await fs.rm(rootPath, { recursive: true, force: true }).catch(() => {});
		throw error;
	}
}

/** @internal Test-only seam invoked after mirroring and before import. */
export interface LoadLegacyPiModuleOptions {
	/** Lifecycle owner that releases this load's mirror root and source snapshot. */
	lifecycle?: LegacyPiModuleLifecycle;
	beforeImportForTest?: (rootPath: string) => void | Promise<void>;
	afterFinalValidationForTest?: (rootPath: string) => void | Promise<void>;
}

export async function loadLegacyPiModule(resolvedPath: string, options?: LoadLegacyPiModuleOptions): Promise<unknown> {
	const lifecycleState = options?.lifecycle ? legacyPiLifecycleStates.get(options.lifecycle) : undefined;
	if (options?.lifecycle && !lifecycleState) {
		throw new Error("Legacy extension module lifecycle was not created by createLegacyPiModuleLifecycle");
	}
	if (lifecycleState?.released) {
		throw new Error("Legacy extension module lifecycle has already been released");
	}
	const root = await createPrivateMirrorRoot();
	lifecycleState?.roots.add(root);
	// Register before mirroring/import: extension top-level code can call process.exit() before
	// import resolves, and only the synchronous exit hook can reclaim the root then.
	retainMirrorRoot(root);
	try {
		const state: LegacyPiMirrorState = { root, seen: new Map(), sources: new Map() };
		const mirroredEntry = await mirrorLegacyPiFile(resolvedPath, state);
		registerMirrorSources(root, state.sources);
		if (options?.beforeImportForTest) await options.beforeImportForTest(root.path);
		await assertPrivateMirrorRoot(root);
		if (options?.afterFinalValidationForTest) await options.afterFinalValidationForTest(root.path);
		const module = await import(`${toImportSpecifier(mirroredEntry)}?mtime=${Date.now()}`);
		// Extensions can retain import.meta paths and read them during factory invocation or later
		// callbacks, so keep the mirror for the owner's lifetime and let its lifecycle, postmortem,
		// or GC reclaim it. Without an explicit owner it stays retained until process exit.
		return module;
	} catch (error) {
		lifecycleState?.roots.delete(root);
		await releaseMirrorRoot(root);
		throw error;
	}
}

function getLoader(path: string): "js" | "jsx" | "ts" | "tsx" {
	if (path.endsWith(".tsx")) {
		return "tsx";
	}
	if (path.endsWith(".jsx")) {
		return "jsx";
	}
	if (path.endsWith(".ts") || path.endsWith(".mts") || path.endsWith(".cts")) {
		return "ts";
	}
	return "js";
}

function resolveLegacyPiSpecifier(args: { path: string; importer: string }): { path: string } | undefined {
	const remappedSpecifier = remapLegacyPiSpecifier(args.path);
	if (!remappedSpecifier) {
		return undefined;
	}

	// Primary: resolve the canonical @gajae-code/* specifier from the host binary
	// location. Works in dev mode and in source-link installs.
	try {
		return { path: getResolvedSpecifier(remappedSpecifier) };
	} catch {
		// Fallback for compiled binary mode: the bundled packages live inside
		// /$bunfs/root and aren't reachable by filesystem resolution. Try the
		// original (pre-remap) specifier against the importing file's directory,
		// which resolves to the plugin's installed peer dep.
		const importerDir = path.dirname(args.importer);
		try {
			return { path: Bun.resolveSync(args.path, importerDir) };
		} catch {
			return undefined;
		}
	}
}

function resolveTypeBoxSpecifier(): { path: string } {
	return { path: TYPEBOX_SHIM_PATH };
}

export function installLegacyPiSpecifierShim(): void {
	if (isLegacyPiSpecifierShimInstalled) {
		return;
	}
	isLegacyPiSpecifierShimInstalled = true;

	Bun.plugin({
		name: "gjc:legacy-pi-shim",
		setup(build) {
			build.onResolve({ filter: LEGACY_PI_SPECIFIER_FILTER, namespace: "file" }, resolveLegacyPiSpecifier);
			build.onResolve(
				{ filter: LEGACY_PI_SPECIFIER_FILTER, namespace: LEGACY_PI_FILE_NAMESPACE },
				resolveLegacyPiSpecifier,
			);

			build.onResolve({ filter: TYPEBOX_SPECIFIER_FILTER, namespace: "file" }, resolveTypeBoxSpecifier);
			build.onResolve(
				{ filter: TYPEBOX_SPECIFIER_FILTER, namespace: LEGACY_PI_FILE_NAMESPACE },
				resolveTypeBoxSpecifier,
			);

			build.onResolve({ filter: /^gjc-legacy-pi-file:/, namespace: "file" }, args => ({
				path: args.path.slice(LEGACY_PI_FILE_PREFIX.length),
				namespace: LEGACY_PI_FILE_NAMESPACE,
			}));

			build.onResolve({ filter: /^(?:\.{1,2}\/|\/)/, namespace: LEGACY_PI_FILE_NAMESPACE }, args => ({
				path: args.path.startsWith("/") ? args.path : Bun.resolveSync(args.path, path.dirname(args.importer)),
				namespace: LEGACY_PI_FILE_NAMESPACE,
			}));

			build.onLoad({ filter: /\.[cm]?[jt]sx?$/, namespace: LEGACY_PI_FILE_NAMESPACE }, async args => {
				const raw = await Bun.file(args.path).text();
				const withLegacyRemap = rewriteLegacyPiImports(raw);
				const withBareResolved = rewriteBareImportsForLegacyExtension(withLegacyRemap, args.path);
				return {
					contents: withBareResolved,
					loader: getLoader(args.path),
				};
			});
		},
	});
}
