/** Canonical MCP connection-pool identity (contract C5). */
import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { resolveMCPProtocolPreference } from "./protocol";
import type { MCPServerConfig } from "./types";

export type MCPPoolSharingMode = "per-session" | "shared";
export type MCPPoolTransport = "stdio" | "http" | "sse";
export type MCPPoolCapabilityProfile = "tools-only" | "roots";

export class MCPPoolConfigError extends Error {
	readonly code:
		| "MCP_USERINFO_NOT_ALLOWED"
		| "MCP_INVALID_ENDPOINT"
		| "MCP_SESSION_ID_REQUIRED"
		| "MCP_DUPLICATE_HEADER"
		| "MCP_AUTH_BINDING_REQUIRED"
		| "MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE";

	constructor(code: MCPPoolConfigError["code"], message: string) {
		super(message);
		this.name = "MCPPoolConfigError";
		this.code = code;
	}
}

/**
 * Per-launch/process lifecycle environment that the broker injects when it spawns
 * a hosted child. These values identify the host process and its bookkeeping, not
 * the MCP server implementation, so they must not split parent/child identities.
 */
const MCP_IDENTITY_LIFECYCLE_ENV_NAMES = new Set([
	"GJC_AGENT_DIR",
	"GJC_CODING_AGENT_DIR",
	"GJC_NOTIFY",
	"GJC_NOTIFICATIONS",
	"GJC_STATE_ROOT",
	"GJC_SPAWNED_BY_SESSION",
	"GJC_SPAWNED_BY_STATE_ROOT",
	"GJC_PARENT_SDK_ENDPOINT",
	"TMUX",
	"TMUX_PANE",
]);
const MCP_IDENTITY_LIFECYCLE_ENV_PREFIXES = [
	"GJC_COORDINATOR_",
	"GJC_LIFECYCLE_",
	"GJC_MANAGED_",
	"GJC_MASTER_",
	"GJC_PSMUX_",
	"GJC_SDK_LIFECYCLE_",
	"GJC_SESSION_",
	"GJC_TMUX_",
];

function isMCPIdentityLifecycleEnvironmentVariable(name: string): boolean {
	const key = name.toUpperCase();
	return (
		MCP_IDENTITY_LIFECYCLE_ENV_NAMES.has(key) ||
		MCP_IDENTITY_LIFECYCLE_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
	);
}

/** Canonical ambient environment used for implementation identity on both parent and child. */
function canonicalMCPIdentityEnvironment(environment: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(environment).filter(([name]) => !isMCPIdentityLifecycleEnvironmentVariable(name)),
	);
}

/**
 * Cross-process implementation identity for an MCP server configuration.
 * Excludes session/environment-specific pool fields so a hosted child can bind
 * its live connection to the server the parent actually authorized.
 */
function stdioSpawnEnvironment(config: MCPServerConfig): Record<string, string> {
	if (config.type === "stdio" && config.noInheritEnv === true) return effectiveEnvironment(config, {});
	const explicit = config.type === "http" || config.type === "sse" ? {} : (config.env ?? {});
	return { ...canonicalMCPIdentityEnvironment(projectSafeSpawnEnv()), ...explicit };
}

function environmentFingerprint(environment: Record<string, string>): string {
	const entries = Object.entries(environment)
		.map(([name, value]) => [name, sha256(value)] as const)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	return sha256(JSON.stringify(entries));
}

const LAUNCH_ARTIFACT_FRESH_HASH_LIMIT_BYTES = 4 * 1024 * 1024;
const LAUNCH_ARTIFACT_DIGEST_CACHE_LIMIT = 64;
const launchArtifactDigests = new Map<string, { stamp: string; digest: string }>();
const SCRIPT_ARTIFACT_EXTENSIONS = new Set([
	".js",
	".mjs",
	".cjs",
	".ts",
	".mts",
	".cts",
	".jsx",
	".tsx",
	".py",
	".sh",
	".bash",
	".zsh",
	".fish",
	".rb",
	".pl",
	".php",
	".lua",
	".ps1",
	".bat",
	".cmd",
	".jar",
]);

function environmentValue(environment: Record<string, string>, name: string): string | undefined {
	if (Object.hasOwn(environment, name)) return environment[name];
	const key = Object.keys(environment).find(candidate => candidate.toUpperCase() === name.toUpperCase());
	return key === undefined ? undefined : environment[key];
}

function realpathOrResolved(target: string): string {
	try {
		return realpathSync.native(target);
	} catch {
		return path.resolve(target);
	}
}

function isRegularFile(target: string): boolean {
	try {
		return statSync(target, { bigint: true }).isFile();
	} catch {
		return false;
	}
}

function launchCommandCandidates(command: string, cwd: string, environment: Record<string, string>): string[] {
	const hasPathSeparator = command.includes("/") || (process.platform === "win32" && command.includes("\\"));
	if (path.isAbsolute(command) || hasPathSeparator) return [path.resolve(cwd, command)];
	const pathValue = environmentValue(environment, "PATH") ?? "";
	if (pathValue.length === 0) return [];
	const extensions =
		process.platform === "win32" && path.extname(command).length === 0
			? (environmentValue(environment, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
			: [""];
	const candidates: string[] = [];
	for (const rawDir of pathValue.split(path.delimiter)) {
		const dir = rawDir.length === 0 ? cwd : path.resolve(cwd, rawDir);
		for (const extension of extensions) candidates.push(path.join(dir, `${command}${extension}`));
	}
	return candidates;
}

function resolveLaunchCommand(command: string, cwd: string, environment: Record<string, string>): string {
	for (const candidate of launchCommandCandidates(command, cwd, environment)) {
		if (isRegularFile(candidate)) return realpathOrResolved(candidate);
	}
	throw new MCPPoolConfigError(
		"MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
		`MCP launch command cannot be resolved to a readable file: ${command}`,
	);
}

function hashLaunchFile(target: string): string {
	let stat: BigIntStats;
	try {
		stat = statSync(target, { bigint: true });
	} catch {
		throw new MCPPoolConfigError(
			"MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			`MCP launch artifact is unavailable: ${target}`,
		);
	}
	if (!stat.isFile()) {
		throw new MCPPoolConfigError(
			"MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			`MCP launch artifact is not a regular file: ${target}`,
		);
	}
	const stamp = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${String(stat.mtimeNs)}:${String(stat.ctimeNs)}`;
	const cacheLargeFile = stat.size > BigInt(LAUNCH_ARTIFACT_FRESH_HASH_LIMIT_BYTES);
	if (cacheLargeFile) {
		const cached = launchArtifactDigests.get(target);
		if (cached?.stamp === stamp) return cached.digest;
	}
	const hash = createHash("sha256");
	let descriptor: number | undefined;
	try {
		descriptor = openSync(target, "r");
		const chunk = Buffer.allocUnsafe(1024 * 1024);
		for (;;) {
			const read = readSync(descriptor, chunk, 0, chunk.length, null);
			if (read <= 0) break;
			hash.update(chunk.subarray(0, read));
		}
	} catch {
		throw new MCPPoolConfigError(
			"MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
			`MCP launch artifact cannot be read: ${target}`,
		);
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
	const digest = hash.digest("hex");
	if (cacheLargeFile) {
		if (launchArtifactDigests.size >= LAUNCH_ARTIFACT_DIGEST_CACHE_LIMIT) launchArtifactDigests.clear();
		launchArtifactDigests.set(target, { stamp, digest });
	}
	return digest;
}

const SCRIPT_INTERPRETER_COMMANDS = new Set([
	"node",
	"nodejs",
	"bun",
	"deno",
	"python",
	"python3",
	"ruby",
	"perl",
	"php",
	"sh",
	"bash",
	"zsh",
	"dash",
	"fish",
	"pwsh",
	"powershell",
	"java",
	"dotnet",
]);

function isScriptInterpreterCommand(commandPath: string): boolean {
	const basename = path.basename(commandPath).toLowerCase();
	if (SCRIPT_INTERPRETER_COMMANDS.has(basename)) return true;
	return basename.startsWith("python") || basename.startsWith("pypy") || basename.startsWith("node");
}

function isScriptArtifactPath(target: string): boolean {
	if (SCRIPT_ARTIFACT_EXTENSIONS.has(path.extname(target).toLowerCase())) return true;
	try {
		const stat = statSync(target);
		if ((stat.mode & 0o111) !== 0) return true;
	} catch {
		return false;
	}
	try {
		const descriptor = openSync(target, "r");
		try {
			const header = Buffer.allocUnsafe(2);
			return readSync(descriptor, header, 0, 2, 0) === 2 && header[0] === 0x23 && header[1] === 0x21;
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return false;
	}
}

// Ordinary stdio launch identity must cover every module the script can load.
// Pin the complete static import closure and fail closed when code loading
// cannot be bounded to verified local files.
const JAVASCRIPT_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const JAVASCRIPT_INTERPRETER_NAMES = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node"]);
const JAVASCRIPT_MODULE_EXTENSIONS = [
	".js",
	".mjs",
	".cjs",
	".jsx",
	".ts",
	".mts",
	".cts",
	".tsx",
	".json",
	".node",
] as const;
const BUILTIN_MODULE_SPECIFIERS = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`), "bun"]);
const IMPORT_CLOSURE_MAX_FILES = 4096;
const IMPORT_CLOSURE_MAX_BYTES = 64 * 1024 * 1024;

function identityUnavailable(message: string): MCPPoolConfigError {
	return new MCPPoolConfigError("MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE", message);
}

function isJavascriptInterpreterName(name: string): boolean {
	return JAVASCRIPT_INTERPRETER_NAMES.has(name) || name.startsWith("node");
}

function isJavascriptInterpreterCommand(commandPath: string): boolean {
	return isJavascriptInterpreterName(normalizedCommandName(commandPath));
}

function isUnsupportedScriptInterpreter(commandPath: string): boolean {
	const name = normalizedCommandName(commandPath);
	if (isJavascriptInterpreterName(name)) return false;
	return name === "pypy" || name.startsWith("pypy") || SCRIPT_INTERPRETER_COMMANDS.has(name);
}

function readLaunchHeader(target: string): string {
	let descriptor: number | undefined;
	try {
		descriptor = openSync(target, "r");
		const header = Buffer.allocUnsafe(256);
		const read = readSync(descriptor, header, 0, header.length, 0);
		return header.subarray(0, read).toString("utf8");
	} catch {
		throw identityUnavailable(`MCP launch artifact cannot be read: ${target}`);
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
}

function shebangInterpreterName(header: string): string | undefined {
	if (!header.startsWith("#!")) return undefined;
	const line = header.slice(2).split(/\r?\n/, 1)[0]?.trim() ?? "";
	const tokens = line.length === 0 ? [] : line.split(/\s+/);
	const first = tokens[0];
	if (!first) return undefined;
	const name = path.posix.basename(first).toLowerCase();
	if (name === "env") {
		let index = 1;
		while (index < tokens.length) {
			const token = tokens[index]!;
			if (token === "-S" || token === "--split-string" || token.startsWith("-")) {
				index++;
				continue;
			}
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
				index++;
				continue;
			}
			return path.posix.basename(token).toLowerCase();
		}
		return undefined;
	}
	return name;
}

type LaunchScriptLanguage = "javascript" | "unsupported" | "opaque";

function classifyLaunchScript(target: string, interpreterHint: "javascript" | undefined): LaunchScriptLanguage {
	const extension = path.extname(target).toLowerCase();
	if (JAVASCRIPT_SCRIPT_EXTENSIONS.has(extension)) return "javascript";
	if (SCRIPT_ARTIFACT_EXTENSIONS.has(extension)) return "unsupported";
	const header = readLaunchHeader(target);
	if (header.startsWith("#!")) {
		const interpreter = shebangInterpreterName(header);
		return interpreter !== undefined && isJavascriptInterpreterName(interpreter) ? "javascript" : "unsupported";
	}
	return interpreterHint === "javascript" && extension.length === 0 ? "javascript" : "opaque";
}

function interpreterInlineCodeOption(commandPath: string, args: readonly string[]): string | undefined {
	const name = normalizedCommandName(commandPath);
	const pythonLike = name === "python" || name.startsWith("python") || name.startsWith("pypy");
	const nodeLike = isJavascriptInterpreterName(name);
	const rubyPerlLuaLike = name === "ruby" || name === "perl" || name.startsWith("lua");
	const shellLike = name === "sh" || name === "bash" || name === "zsh" || name === "dash" || name === "fish";
	const matches = (arg: string, flags: readonly string[]): boolean =>
		flags.some(flag => arg === flag || (flag.startsWith("--") && arg.startsWith(`${flag}=`)));
	for (const arg of args) {
		if (typeof arg !== "string" || arg.length === 0) continue;
		if (arg === "--") continue;
		if (arg === "-") return arg;
		if (!arg.startsWith("-")) continue;
		if (pythonLike && matches(arg, ["-c", "--command"])) return arg;
		if (nodeLike && matches(arg, ["-e", "--eval", "-p", "--print"])) return arg;
		if (rubyPerlLuaLike && matches(arg, ["-e"])) return arg;
		if (name === "php" && matches(arg, ["-r"])) return arg;
		if (shellLike && matches(arg, ["-c"])) return arg;
		if (
			(name === "pwsh" || name === "powershell") &&
			(arg.toLowerCase() === "-c" || arg.toLowerCase() === "-command")
		)
			return arg;
	}
	return undefined;
}

function isIdentifierStart(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z_$]/.test(char);
}

function isIdentifierPart(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z0-9_$]/.test(char);
}

function assertPinnableJavascriptSource(source: string, target: string): void {
	let index = 0;
	const length = source.length;
	const fail = (reason: string): never => {
		throw identityUnavailable(`MCP launch script cannot be pinned (${reason}): ${target}`);
	};
	const skipWhitespace = (cursor: number): number => {
		let next = cursor;
		while (next < length && /\s/.test(source[next]!)) next++;
		return next;
	};
	const readIdentifierAt = (cursor: number): { word: string; end: number } => {
		let end = cursor;
		while (end < length && isIdentifierPart(source[end])) end++;
		return { word: source.slice(cursor, end), end };
	};
	const skipStringLiteral = (quote: string): void => {
		index++;
		while (index < length) {
			const char = source[index]!;
			if (char === "\\") {
				index += 2;
				continue;
			}
			if (char === quote) {
				index++;
				return;
			}
			if ((char === "\n" || char === "\r") && quote !== "`") fail("unterminated string literal");
			index++;
		}
		fail("unterminated string literal");
	};
	const scanTemplateLiteral = (): void => {
		index++;
		while (index < length) {
			const char = source[index]!;
			if (char === "\\") {
				index += 2;
				continue;
			}
			if (char === "`") {
				index++;
				return;
			}
			if (char === "$" && source[index + 1] === "{") {
				index += 2;
				scanCode(true);
				continue;
			}
			index++;
		}
		fail("unterminated template literal");
	};
	const scanCode = (untilClosingBrace: boolean): void => {
		let braceDepth = 0;
		while (index < length) {
			const char = source[index]!;
			const nextChar = source[index + 1];
			if (char === "/" && nextChar === "/") {
				index += 2;
				while (index < length && source[index] !== "\n") index++;
				continue;
			}
			if (char === "/" && nextChar === "*") {
				index += 2;
				while (index < length && !(source[index] === "*" && source[index + 1] === "/")) index++;
				if (index >= length) fail("unterminated block comment");
				index += 2;
				continue;
			}
			if (char === '"' || char === "'" || char === "`") {
				if (char === "`") scanTemplateLiteral();
				else skipStringLiteral(char);
				continue;
			}
			if (untilClosingBrace && char === "{") {
				braceDepth++;
				index++;
				continue;
			}
			if (untilClosingBrace && char === "}") {
				if (braceDepth === 0) {
					index++;
					return;
				}
				braceDepth--;
				index++;
				continue;
			}
			if (isIdentifierStart(char)) {
				const start = index;
				const previous = start > 0 ? source[start - 1] : undefined;
				const { word, end } = readIdentifierAt(start);
				index = end;
				if (previous === ".") {
					if (word === "require" || word === "createRequire" || word === "_load") {
						fail(`${word} property code loading`);
					}
					continue;
				}
				if (word === "require" || word === "import") {
					const open = skipWhitespace(index);
					if (source[open] !== "(") {
						if (word === "require") fail("indirect require reference");
						continue;
					}
					const argumentStart = skipWhitespace(open + 1);
					const quote = source[argumentStart];
					if (quote !== '"' && quote !== "'") fail(`dynamic ${word}() call`);
					let cursor = argumentStart + 1;
					let escaped = false;
					let closed = false;
					while (cursor < length) {
						const current = source[cursor]!;
						if (current === "\\") {
							escaped = true;
							cursor += 2;
							continue;
						}
						if (current === quote) {
							closed = true;
							cursor++;
							break;
						}
						if (current === "\n" || current === "\r") fail(`dynamic ${word}() call`);
						cursor++;
					}
					if (!closed) fail(`dynamic ${word}() call`);
					if (escaped) fail(`escaped ${word}() specifier`);
					const after = skipWhitespace(cursor);
					if (word === "require" ? source[after] !== ")" : source[after] !== ")" && source[after] !== ",") {
						fail(`dynamic ${word}() call`);
					}
					continue;
				}
				if (
					word === "eval" ||
					word === "createRequire" ||
					word === "dlopen" ||
					word === "runInThisContext" ||
					word === "runInNewContext" ||
					word === "runInContext" ||
					word === "compileFunction"
				) {
					fail(`${word} code loading`);
				}
				if (word === "Function") {
					const open = skipWhitespace(index);
					if (source[open] === "(") fail("Function constructor code loading");
				} else if (word === "new") {
					const nextStart = skipWhitespace(index);
					if (isIdentifierStart(source[nextStart])) {
						const next = readIdentifierAt(nextStart).word;
						if (next === "Function" || next === "Worker") fail(`new ${next} code loading`);
					}
				}
			}
			index++;
		}
		if (untilClosingBrace) fail("unterminated template expression");
	};
	scanCode(false);
}

function javascriptTranspilerLoader(target: string): "js" | "jsx" | "ts" | "tsx" {
	const extension = path.extname(target).toLowerCase();
	if (extension === ".tsx") return "tsx";
	if (extension === ".jsx") return "jsx";
	if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
	return "js";
}

function isBuiltinModuleSpecifier(specifier: string): boolean {
	return specifier.startsWith("node:") || specifier.startsWith("bun:") || BUILTIN_MODULE_SPECIFIERS.has(specifier);
}

function isLocalModuleSpecifier(specifier: string): boolean {
	return (
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../") ||
		specifier.startsWith(".\\") ||
		specifier.startsWith("..\\") ||
		specifier.startsWith("file://") ||
		path.isAbsolute(specifier)
	);
}

function resolveLocalModuleSpecifier(fromFile: string, specifier: string): string {
	if (specifier.includes("?") || specifier.includes("#")) {
		throw identityUnavailable(`MCP stdio import specifier cannot be pinned: ${specifier} (${fromFile})`);
	}
	let raw = specifier;
	if (specifier.startsWith("file://")) {
		try {
			raw = fileURLToPath(specifier);
		} catch {
			throw identityUnavailable(`MCP stdio import specifier cannot be resolved: ${specifier} (${fromFile})`);
		}
	}
	const base = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(path.dirname(fromFile), raw);
	const candidates = [base];
	for (const extension of JAVASCRIPT_MODULE_EXTENSIONS) candidates.push(`${base}${extension}`);
	for (const extension of JAVASCRIPT_MODULE_EXTENSIONS) candidates.push(path.join(base, `index${extension}`));
	for (const candidate of candidates) {
		if (isRegularFile(candidate)) return realpathOrResolved(candidate);
	}
	throw identityUnavailable(`MCP stdio import cannot be resolved: ${specifier} (${fromFile})`);
}

function hasUnpinnableJavascriptPreloadEnvironment(environment: Record<string, string>): string | undefined {
	for (const [name, value] of Object.entries(environment)) {
		const normalized = name.toUpperCase();
		if (normalized !== "NODE_OPTIONS" && normalized !== "BUN_OPTIONS") continue;
		if (/(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|--preload)(?:\s|=|$)/i.test(value)) {
			return name;
		}
	}
	return undefined;
}

function collectImportClosureArtifacts(
	entryScripts: readonly { path: string; interpreterHint?: "javascript" }[],
	directArtifacts: readonly { role: string; path: string; digest: string }[],
	environment: Record<string, string>,
): Array<{ role: string; path: string; digest: string }> {
	const directPaths = new Set(directArtifacts.map(artifact => artifact.path));
	const visited = new Set<string>();
	const closure = new Map<string, { path: string; digest: string }>();
	const queue: Array<{ path: string; interpreterHint?: "javascript" }> = [];
	let hasJavascriptEntry = false;
	for (const entry of entryScripts) {
		const language = classifyLaunchScript(entry.path, entry.interpreterHint);
		if (language === "unsupported") {
			throw identityUnavailable(`MCP stdio launch script language cannot be pinned: ${entry.path}`);
		}
		if (language === "javascript") {
			hasJavascriptEntry = true;
			queue.push({ path: entry.path, interpreterHint: "javascript" });
		}
	}
	if (hasJavascriptEntry) {
		const preloadEnvironment = hasUnpinnableJavascriptPreloadEnvironment(environment);
		if (preloadEnvironment !== undefined) {
			throw identityUnavailable(
				`MCP stdio ${preloadEnvironment} module loading cannot be pinned: ${preloadEnvironment}`,
			);
		}
	}
	let totalBytes = 0;
	while (queue.length > 0) {
		const current = queue.pop()!;
		if (visited.has(current.path)) continue;
		visited.add(current.path);
		if (visited.size > IMPORT_CLOSURE_MAX_FILES) {
			throw identityUnavailable("MCP stdio import closure exceeds the supported file bound");
		}
		let source: string;
		try {
			totalBytes += statSync(current.path).size;
			if (totalBytes > IMPORT_CLOSURE_MAX_BYTES) {
				throw identityUnavailable("MCP stdio import closure exceeds the supported byte bound");
			}
			source = readFileSync(current.path, "utf8");
		} catch (error) {
			if (error instanceof MCPPoolConfigError) throw error;
			throw identityUnavailable(`MCP launch script cannot be read: ${current.path}`);
		}
		let scanSource = source;
		if (scanSource.startsWith("#!")) {
			const newline = scanSource.indexOf("\n");
			scanSource = newline < 0 ? "" : scanSource.slice(newline + 1);
		}
		assertPinnableJavascriptSource(scanSource, current.path);
		let imports: Array<{ kind?: string; path: string }>;
		try {
			imports = new Bun.Transpiler({ loader: javascriptTranspilerLoader(current.path) }).scanImports(
				scanSource,
			) as Array<{ kind?: string; path: string }>;
		} catch {
			throw identityUnavailable(`MCP launch script imports cannot be scanned: ${current.path}`);
		}
		for (const entryImport of imports) {
			const specifier = entryImport.path;
			if (typeof specifier !== "string" || specifier.length === 0) {
				throw identityUnavailable(`MCP launch script has an unpinnable import: ${current.path}`);
			}
			if (isBuiltinModuleSpecifier(specifier)) continue;
			if (!isLocalModuleSpecifier(specifier)) {
				throw identityUnavailable(
					`MCP stdio external module import cannot be pinned: ${specifier} (${current.path})`,
				);
			}
			const resolved = resolveLocalModuleSpecifier(current.path, specifier);
			if (!directPaths.has(resolved) && !closure.has(resolved)) {
				closure.set(resolved, { path: resolved, digest: hashLaunchFile(resolved) });
			}
			if (visited.has(resolved)) continue;
			const resolvedExtension = path.extname(resolved).toLowerCase();
			if (JAVASCRIPT_SCRIPT_EXTENSIONS.has(resolvedExtension)) {
				queue.push({ path: resolved, interpreterHint: "javascript" });
			} else if (resolvedExtension.length === 0) {
				const language = classifyLaunchScript(resolved, "javascript");
				if (language === "unsupported") {
					throw identityUnavailable(`MCP stdio imported script language cannot be pinned: ${resolved}`);
				}
				if (language === "javascript") queue.push({ path: resolved, interpreterHint: "javascript" });
			} else if (SCRIPT_ARTIFACT_EXTENSIONS.has(resolvedExtension)) {
				throw identityUnavailable(`MCP stdio imported script language cannot be pinned: ${resolved}`);
			}
		}
	}
	return [...closure.values()]
		.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
		.map(entry => ({ role: "import", path: entry.path, digest: entry.digest }));
}

const PACKAGE_RUNNER_COMMANDS = new Set(["bunx", "npx", "pnpx", "uvx"]);
const PACKAGE_MANAGER_RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly (readonly string[])[]>> = {
	bun: [["x"]],
	npm: [["exec"], ["x"]],
	pnpm: [["dlx"]],
	yarn: [["dlx"]],
	pipx: [["run"]],
	uv: [["run"], ["tool", "run"]],
};
const PACKAGE_MANAGER_GLOBAL_VALUE_FLAGS = new Set([
	"--cwd",
	"-C",
	"--dir",
	"--prefix",
	"--registry",
	"--userconfig",
	"--globalconfig",
	"--cache",
	"--cache-folder",
	"--config",
	"--filter",
	"-F",
	"--workspace",
	"-w",
	"--loglevel",
	"--location",
	"--shell",
	"--shell-mode",
	"--reporter",
	"--env-file",
	"--revision",
	"--mode",
	"--python",
]);
const PACKAGE_MANAGER_GLOBAL_BOOLEAN_FLAGS = new Set([
	"--silent",
	"-s",
	"--verbose",
	"-v",
	"--quiet",
	"-q",
	"--yes",
	"-y",
	"--no",
	"--json",
	"--offline",
	"--prefer-offline",
	"--global",
	"-g",
	"--workspace-root",
	"--no-color",
	"--bun",
	"--no-install",
	"--ignore-scripts",
	"--trust",
	"--recursive",
	"-r",
	"--if-present",
	"--dry-run",
]);

function normalizedCommandName(command: string): string {
	return path
		.basename(command)
		.toLowerCase()
		.replace(/\.(?:cmd|exe|bat|ps1)$/, "");
}

function packageManagerPositionals(
	args: readonly string[],
	maxTokens: number,
): { positionals: string[]; ambiguous: boolean } {
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--") break;
		if (arg.startsWith("-") && arg.length > 1) {
			if (arg.includes("=")) continue;
			if (PACKAGE_MANAGER_GLOBAL_VALUE_FLAGS.has(arg)) {
				index++;
				continue;
			}
			if (PACKAGE_MANAGER_GLOBAL_BOOLEAN_FLAGS.has(arg)) continue;
			return { positionals, ambiguous: true };
		}
		positionals.push(arg.toLowerCase());
		if (positionals.length >= maxTokens) break;
	}
	return { positionals, ambiguous: false };
}

function packageRunnerLauncherName(command: string, commandPath: string, args: readonly string[]): string | undefined {
	const names = [normalizedCommandName(command), normalizedCommandName(commandPath)];
	for (const name of names) {
		if (PACKAGE_RUNNER_COMMANDS.has(name)) return name;
	}
	for (const name of names) {
		const expectedRunners = PACKAGE_MANAGER_RUNNER_SUBCOMMANDS[name];
		if (expectedRunners === undefined) continue;
		const maxTokens = Math.max(...expectedRunners.map(tokens => tokens.length));
		const parsed = packageManagerPositionals(args, maxTokens);
		if (parsed.ambiguous) {
			if (expectedRunners.some(tokens => parsed.positionals.every((token, index) => tokens[index] === token)))
				return `${name} (unclassified invocation)`;
			return undefined;
		}
		for (const expected of expectedRunners) {
			if (expected.every((token, index) => parsed.positionals[index] === token)) {
				return `${name} ${expected.join(" ")}`;
			}
		}
		return undefined;
	}
	return undefined;
}

function interpreterModuleLaunchOption(commandPath: string, args: readonly string[]): string | undefined {
	const name = normalizedCommandName(commandPath);
	const pythonLike = name === "python" || name.startsWith("python") || name.startsWith("pypy");
	const nodeLike =
		name === "node" || name.startsWith("node") || name === "bun" || name === "deno" || name === "nodejs";
	const moduleFlag = (arg: string, flag: string, allowAttached: boolean): boolean =>
		arg === flag || (arg.startsWith(`${flag}=`) && flag.startsWith("--")) || (allowAttached && arg.startsWith(flag));
	for (const arg of args) {
		if (typeof arg !== "string" || !arg.startsWith("-")) continue;
		if (pythonLike && (moduleFlag(arg, "-m", true) || moduleFlag(arg, "--module", false))) return arg;
		if (
			nodeLike &&
			["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"].some(flag =>
				moduleFlag(arg, flag, flag === "-r"),
			)
		)
			return arg;
		if (name === "ruby" && (moduleFlag(arg, "-r", true) || moduleFlag(arg, "--require", false))) return arg;
		if (name === "perl" && (moduleFlag(arg, "-M", true) || moduleFlag(arg, "-m", true))) return arg;
		if (
			name === "java" &&
			(moduleFlag(arg, "-m", false) || moduleFlag(arg, "--module", false) || moduleFlag(arg, "--add-modules", false))
		)
			return arg;
	}
	return undefined;
}

function collectLaunchArtifacts(
	config: MCPServerConfig,
	commandPath: string,
	cwd: string,
	environment: Record<string, string>,
): Array<{ role: string; path: string; digest: string }> {
	if (config.type !== "http" && config.type !== "sse") {
		const args = config.args ?? [];
		const runner = packageRunnerLauncherName(config.command, commandPath, args);
		if (runner !== undefined) {
			throw new MCPPoolConfigError(
				"MCP_IMPLEMENTATION_IDENTITY_UNAVAILABLE",
				`MCP package-manager launcher cannot be bound as an immutable launch artifact: ${runner}`,
			);
		}
		const moduleLaunch = interpreterModuleLaunchOption(commandPath, args);
		if (moduleLaunch !== undefined) {
			throw identityUnavailable(
				`MCP interpreter module launch cannot be bound as an immutable launch artifact: ${moduleLaunch}`,
			);
		}
		const inlineCode = interpreterInlineCodeOption(commandPath, args);
		if (inlineCode !== undefined) {
			throw identityUnavailable(
				`MCP interpreter inline code launch cannot be bound as an immutable launch artifact: ${inlineCode}`,
			);
		}
	}
	const interpreterIsJavascript = isJavascriptInterpreterCommand(commandPath);
	if (isUnsupportedScriptInterpreter(commandPath)) {
		throw identityUnavailable(
			`MCP script interpreter launch cannot be bound as an immutable launch artifact: ${commandPath}`,
		);
	}
	const artifacts: Array<{ role: string; path: string; digest: string }> = [
		{ role: "command", path: commandPath, digest: hashLaunchFile(commandPath) },
	];
	if (config.type === "http" || config.type === "sse") return artifacts;
	const includeInterpreterFileArgs = isScriptInterpreterCommand(commandPath);
	const args = config.args ?? [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (typeof arg !== "string" || arg.length === 0) continue;
		const values = [arg];
		if (arg.startsWith("-")) {
			const assignment = arg.indexOf("=");
			if (assignment > 0) values.push(arg.slice(assignment + 1));
			else values.length = 0;
		}
		for (const value of values) {
			if (value.length === 0 || value.startsWith("-") || value.includes("://")) continue;
			const candidate = path.resolve(cwd, value);
			if (!isRegularFile(candidate) || (!includeInterpreterFileArgs && !isScriptArtifactPath(candidate))) continue;
			const resolved = realpathOrResolved(candidate);
			artifacts.push({ role: `arg:${index}`, path: resolved, digest: hashLaunchFile(resolved) });
			break;
		}
	}
	const entryScripts = interpreterIsJavascript
		? artifacts
				.filter(artifact => artifact.role.startsWith("arg:"))
				.map(artifact => ({ path: artifact.path, interpreterHint: "javascript" as const }))
		: artifacts.map(artifact => ({ path: artifact.path }));
	if (interpreterIsJavascript && entryScripts.length === 0) {
		throw identityUnavailable(`MCP script interpreter launch has no pinnable script artifact: ${commandPath}`);
	}
	const closureArtifacts = collectImportClosureArtifacts(entryScripts, artifacts, environment);
	artifacts.push(...closureArtifacts);
	return artifacts;
}

export function computeMCPImplementationIdentity(serverName: string, config: MCPServerConfig): string {
	if (config.type === "http" || config.type === "sse") {
		const headers = Object.entries(config.headers ?? {})
			.map(([name, value]) => [name.toLowerCase(), sha256(value)] as const)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return sha256(
			JSON.stringify({
				schemaVersion: 2,
				serverName,
				transport: config.type,
				endpoint: canonicalizeMCPEndpoint(config.url).identity,
				protocolPreference: resolveMCPProtocolPreference(config.protocol),
				publicNetwork: config.type === "http" && config.publicNetwork === true,
				headers,
				authKind: config.auth?.type ?? "none",
				authScope: config.auth?.credentialId ?? "",
				authTokenUrl: config.auth?.tokenUrl ?? "",
				authClientId: config.auth?.clientId ?? "",
				authClientSecretDigest: config.auth?.clientSecret ? sha256(config.auth.clientSecret) : "",
				oauthClientId: config.oauth?.clientId ?? "",
				oauthClientSecretDigest: config.oauth?.clientSecret ? sha256(config.oauth.clientSecret) : "",
				oauthRedirectUri: config.oauth?.redirectUri ?? "",
				oauthCallbackPort: config.oauth?.callbackPort ?? 0,
				oauthCallbackPath: config.oauth?.callbackPath ?? "",
			}),
		);
	}
	const env = Object.entries(config.env ?? {})
		.map(([name, value]) => [name, sha256(value)] as const)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	const spawnEnvironment = stdioSpawnEnvironment(config);
	const cwd = path.resolve(config.cwd ?? process.cwd());
	const commandPath = resolveLaunchCommand(config.command, cwd, spawnEnvironment);
	const launchArtifacts = collectLaunchArtifacts(config, commandPath, cwd, spawnEnvironment);
	return sha256(
		JSON.stringify({
			schemaVersion: 6,
			serverName,
			transport: "stdio",
			command: config.command,
			args: [...(config.args ?? [])],
			cwd: config.cwd ?? "",
			env,
			noInheritEnv: config.noInheritEnv === true,
			spawnEnvironmentFingerprint: environmentFingerprint(spawnEnvironment),
			launchArtifacts,
		}),
	);
}

export interface MCPEndpointIdentity {
	/** JSON-encoded canonical endpoint identity used in the pool key. */
	identity: string;
	/** Query text after only the permitted percent-hex case normalization. */
	queryIdentityInput?: string;
	/** SHA-256 of queryIdentityInput, when a query was configured. */
	queryHash?: string;
}

export interface MCPPoolKeyOptions {
	/** Original (unexpanded/uncredentialed) config used for stable identity. */
	keyConfig?: MCPServerConfig;
	/** Effective child environment after config substitutions. */
	effectiveEnv?: Record<string, string>;
	/** Effective current working directory. */
	effectiveCwd?: string;
	/** Session identity. W2 always supplies this for per-session leases. */
	sessionId?: string;
	sharingMode?: MCPPoolSharingMode;
	transport?: MCPPoolTransport;
	pluginNetworkPolicyId?: string;
	capabilityProfile?: MCPPoolCapabilityProfile;
	authBindingKind?: string;
	authScopeId?: string;
	/** Expanded HTTP/SSE headers. */
	effectiveHeaders?: Record<string, string>;
}

export interface MCPPoolKeyIdentity {
	schemaVersion: number;
	serverName: string;
	sharingMode: MCPPoolSharingMode;
	transport: MCPPoolTransport;
	command: string;
	argsNormalized: string[];
	effectiveCwdRealpath: string;
	endpointIdentity: string;
	envIdentity: string[];
	headerIdentity: string[];
	noInheritEnv: boolean;
	authBindingKind: string;
	authScopeId: string;
	pluginNetworkPolicyId: string;
	capabilityProfile: MCPPoolCapabilityProfile;
	/** Resolved protocol preference (auto | 2026-07-28 | legacy); partitions protocol generations. */
	protocolPreference: string;
	sessionId?: string;
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function upperCasePercentHex(value: string): string {
	return value.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) => `%${hex.toUpperCase()}`);
}

function hostEnvironment(): Record<string, string> {
	const source = typeof Bun !== "undefined" ? Bun.env : process.env;
	return Object.fromEntries(
		Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
}

const MINIMAL_ENV_KEYS = [
	"PATH",
	"HOME",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"SHELL",
	"USER",
	"SystemRoot",
	"SYSTEMROOT",
	"PATHEXT",
	"COMSPEC",
	"WINDIR",
];

function effectiveEnvironment(config: MCPServerConfig, options: MCPPoolKeyOptions): Record<string, string> {
	if (options.effectiveEnv) return { ...options.effectiveEnv };
	const inherited =
		config.type === "http" || config.type === "sse" || config.noInheritEnv !== true
			? hostEnvironment()
			: Object.fromEntries(
					MINIMAL_ENV_KEYS.flatMap(key => {
						const value = hostEnvironment()[key];
						return value === undefined ? [] : [[key, value] as const];
					}),
				);
	return config.type === "http" || config.type === "sse" ? inherited : { ...inherited, ...(config.env ?? {}) };
}

function effectiveCwd(config: MCPServerConfig, options: MCPPoolKeyOptions): string {
	const cwd = options.effectiveCwd ?? (config.type === "stdio" ? config.cwd : undefined) ?? process.cwd();
	const absolute = path.resolve(cwd);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

function identityEntries(values: Record<string, string>): string[] {
	return Object.keys(values)
		.sort()
		.map(name => `${name}:${sha256(values[name] ?? "")}`);
}

function headerIdentity(
	config: MCPServerConfig,
	options: MCPPoolKeyOptions,
	authBindingKind: string,
	authScopeId: string,
): string[] {
	const headers =
		options.effectiveHeaders ?? (config.type === "http" || config.type === "sse" ? config.headers : undefined) ?? {};
	const names = Object.keys(headers);
	const normalizedNames = new Set<string>();
	for (const name of names) {
		const normalized = name.toLowerCase();
		if (normalizedNames.has(normalized)) {
			throw new MCPPoolConfigError(
				"MCP_DUPLICATE_HEADER",
				`MCP headers contain duplicate case-insensitive name: ${normalized}`,
			);
		}
		normalizedNames.add(normalized);
	}
	return names
		.map(name => name.toLowerCase())
		.sort()
		.map(name => {
			const originalName = names.find(candidate => candidate.toLowerCase() === name) ?? name;
			if (name === "authorization") {
				const sharingMode = options.sharingMode ?? config.sharing ?? "per-session";
				if (
					sharingMode === "shared" &&
					(authBindingKind === "none" || authBindingKind.length === 0 || authScopeId.length === 0)
				) {
					throw new MCPPoolConfigError(
						"MCP_AUTH_BINDING_REQUIRED",
						"Shared MCP Authorization entries require non-secret auth binding kind and scope",
					);
				}
				// A shared API key is a caller-supplied label, not a stored credential.
				// The header value joins the identity so another token cannot reuse the connection.
				// OAuth keeps the label-only identity so a refresh reuses the open connection.
				if (sharingMode === "shared" && authBindingKind === "apikey") {
					return `${name}:${authBindingKind}:${authScopeId}:${sha256(headers[originalName] ?? "")}`;
				}
				return `${name}:${authBindingKind}:${authScopeId}`;
			}
			return `${name}:${sha256(headers[originalName] ?? "")}`;
		});
}

/**
 * Canonicalize an HTTP/SSE URL without serializing its path or query through URL.
 * The raw configured path/query are retained so duplicate/empty query parameters
 * and encoded reserved characters remain distinct identities.
 */
export function canonicalizeMCPEndpoint(raw: string): MCPEndpointIdentity {
	const schemeSeparator = raw.indexOf("://");
	if (schemeSeparator <= 0) {
		throw new MCPPoolConfigError("MCP_INVALID_ENDPOINT", "MCP endpoint must be an absolute URL");
	}
	const authorityStart = schemeSeparator + 3;
	const authorityEndRelative = raw.slice(authorityStart).search(/[/?#]/);
	const authorityEnd = authorityEndRelative < 0 ? raw.length : authorityStart + authorityEndRelative;
	const authority = raw.slice(authorityStart, authorityEnd);
	if (authority.includes("@")) {
		throw new MCPPoolConfigError("MCP_USERINFO_NOT_ALLOWED", "MCP endpoint userinfo is not allowed");
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch (error) {
		throw new MCPPoolConfigError(
			"MCP_INVALID_ENDPOINT",
			`MCP endpoint is invalid: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const scheme = parsed.protocol.slice(0, -1).toLowerCase();
	const host = parsed.hostname.toLowerCase();
	const defaultPort = scheme === "https" ? "443" : scheme === "http" ? "80" : "";
	const port = parsed.port || defaultPort;
	const rawWithoutFragment = raw.slice(0, raw.indexOf("#") >= 0 ? raw.indexOf("#") : raw.length);
	const pathStart = authorityEnd;
	const queryIndex = rawWithoutFragment.indexOf("?", pathStart);
	const pathEnd = queryIndex >= 0 ? queryIndex : rawWithoutFragment.length;
	const endpointPath = upperCasePercentHex(rawWithoutFragment.slice(pathStart, pathEnd));
	const queryPresent = queryIndex >= 0;
	const queryText = queryPresent ? upperCasePercentHex(rawWithoutFragment.slice(queryIndex + 1)) : undefined;
	const queryHash = queryText === undefined ? undefined : sha256(queryText);
	const identity = JSON.stringify({
		scheme,
		host,
		port,
		path: endpointPath,
		queryPresent,
		queryHash: queryHash ?? "",
	});
	return { identity, queryIdentityInput: queryText, queryHash };
}

function endpointIdentity(config: MCPServerConfig): MCPEndpointIdentity {
	return config.type === "http" || config.type === "sse" ? canonicalizeMCPEndpoint(config.url) : { identity: "" };
}

function authIdentity(config: MCPServerConfig, options: MCPPoolKeyOptions): { kind: string; scope: string } {
	return {
		kind: options.authBindingKind ?? config.auth?.type ?? "none",
		scope: options.authScopeId ?? config.auth?.credentialId ?? "",
	};
}

function requireSessionId(sharingMode: MCPPoolSharingMode, sessionId: string | undefined): void {
	if (sharingMode !== "per-session") return;
	if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
		throw new MCPPoolConfigError("MCP_SESSION_ID_REQUIRED", "MCP per-session pooling requires a non-empty sessionId");
	}
}

/** Build the ordered C5 identity object before hashing. */
export function buildMCPPoolKeyIdentity(
	serverName: string,
	config: MCPServerConfig,
	options: MCPPoolKeyOptions = {},
): MCPPoolKeyIdentity {
	const source = options.keyConfig ?? config;
	const sharingMode = options.sharingMode ?? source.sharing ?? "per-session";
	requireSessionId(sharingMode, options.sessionId);
	const transport = options.transport ?? config.type ?? "stdio";
	const auth = authIdentity(source, options);
	const env = effectiveEnvironment(config, options);
	const noInheritEnv = config.type === "stdio" && config.noInheritEnv === true;
	const envIdentity = identityEntries(env);
	if (!noInheritEnv) {
		const inherited = identityEntries(hostEnvironment());
		envIdentity.push(`inheritedEnvFingerprint:${sha256(inherited.join("\n"))}`);
	}
	const headers = headerIdentity(source, options, auth.kind, auth.scope);
	const identity: MCPPoolKeyIdentity = {
		schemaVersion: 2,
		serverName,
		sharingMode,
		transport,
		protocolPreference: resolveMCPProtocolPreference(source.protocol),
		command: source.type === "http" || source.type === "sse" ? "" : source.command,
		argsNormalized: source.type === "http" || source.type === "sse" ? [] : [...(source.args ?? [])],
		effectiveCwdRealpath: effectiveCwd(config, options),
		endpointIdentity: endpointIdentity(source).identity,
		envIdentity,
		headerIdentity: headers,
		noInheritEnv,
		authBindingKind: auth.kind,
		authScopeId: auth.scope,
		pluginNetworkPolicyId: options.pluginNetworkPolicyId ?? "default",
		capabilityProfile: options.capabilityProfile ?? "roots",
	};
	if (sharingMode === "per-session") identity.sessionId = options.sessionId ?? "";
	return identity;
}

/** Compute the SHA-256 key for a C5 identity. */
export function computeMCPPoolKey(
	serverName: string,
	config: MCPServerConfig,
	options: MCPPoolKeyOptions = {},
): string {
	return sha256(JSON.stringify(buildMCPPoolKeyIdentity(serverName, config, options)));
}
