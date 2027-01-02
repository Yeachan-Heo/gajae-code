import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Duplex, type Readable } from "node:stream";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";

export const SSH_EXECUTABLE = "/usr/bin/ssh";

const REMOTE_HELPER_NAME = "gjc-remote-linux-x64";
const REMOTE_HELPER_ARGUMENT = "--remote-connect";
const REMOTE_HELPER_CACHE = ".cache/gjc/desktop";
const MAX_TARGET_LENGTH = 512;
const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
const MAX_PREAMBLE_BYTES = 64 * 1024;
const MAX_PREAMBLE_SNIPPET_BYTES = 512;
const MAX_SSH_INCLUDE_DEPTH = 16;
const USERNAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const SSH_OPTIONS: readonly string[] = [
	"-T",
	"-a",
	"-x",
	"-o",
	"BatchMode=yes",
	"-o",
	"StrictHostKeyChecking=yes",
	"-o",
	"UpdateHostKeys=no",
	"-o",
	"ForwardAgent=no",
	"-o",
	"ForwardX11=no",
	"-o",
	"ForwardX11Trusted=no",
	"-o",
	"ClearAllForwardings=yes",
	"-o",
	"PermitLocalCommand=no",
	"-o",
	"Tunnel=no",
	"-o",
	"ConnectTimeout=15",
	"-o",
	"ServerAliveInterval=15",
	"-o",
	"ServerAliveCountMax=3",
];

interface LocalHelper {
	readonly bytes: Buffer;
	readonly sha256: string;
}

interface ChildExit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly error?: Error;
}

interface ChildWatch {
	readonly stderr: BoundedBuffer;
	readonly closed: Promise<ChildExit>;
}

interface MarkerReadResult {
	readonly tokenIndex: number;
	readonly remainder: Buffer;
}

interface ReadUntilTokenOptions {
	readonly stream: Readable;
	readonly tokens: readonly Buffer[];
	readonly maxPreambleBytes: number;
	readonly signal: AbortSignal;
	readonly child: ChildProcessWithoutNullStreams;
	readonly watch: ChildWatch;
	readonly failureLabel: string;
}

class BoundedBuffer {
	readonly #limit: number;
	readonly #chunks: Buffer[] = [];
	#length = 0;
	#truncated = false;

	constructor(limit: number) {
		this.#limit = limit;
	}

	append(chunk: Buffer): void {
		if (this.#length >= this.#limit) {
			if (chunk.length > 0) this.#truncated = true;
			return;
		}
		const remaining = this.#limit - this.#length;
		if (chunk.length > remaining) {
			this.#chunks.push(Buffer.from(chunk.subarray(0, remaining)));
			this.#length += remaining;
			this.#truncated = true;
			return;
		}
		this.#chunks.push(chunk);
		this.#length += chunk.length;
	}

	text(): string {
		if (this.#length === 0) return this.#truncated ? "[truncated]" : "";
		const text = Buffer.concat(this.#chunks, this.#length).toString("utf8").trim();
		return this.#truncated ? `${text} [truncated]` : text;
	}
}

function localHomeDirectory(): string {
	const home = process.env.HOME;
	if (home && home.length > 0) return home;
	return os.homedir();
}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	if (reason instanceof Error) return reason;
	const error = new Error("The remote SSH operation was aborted");
	error.name = "AbortError";
	return error;
}

function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) throw abortError(signal);
}

function toBufferChunk(chunk: unknown): Buffer | null {
	if (Buffer.isBuffer(chunk)) return chunk;
	if (typeof chunk === "string") return Buffer.from(chunk);
	if (chunk instanceof Uint8Array) return Buffer.from(chunk);
	return null;
}

function assertHex(value: string, length: number, label: string): string {
	if (value.length !== length || !/^[0-9a-f]+$/.test(value)) {
		throw new Error(`Invalid ${label}`);
	}
	return value;
}

function isConcreteAlias(value: string): boolean {
	return value.length > 0 && value.length <= MAX_TARGET_LENGTH && !/[!*?]/.test(value) && HOST_PATTERN.test(value);
}

function tokenizeSshConfigLine(line: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let escaped = false;
	for (const character of line) {
		if (escaped) {
			current += character;
			escaped = false;
			continue;
		}
		if (character === "\\") {
			escaped = true;
			continue;
		}
		if (quote !== null) {
			if (character === quote) quote = null;
			else current += character;
			continue;
		}
		if (character === '"') {
			quote = '"';
			continue;
		}
		if (character === "'") {
			quote = "'";
			continue;
		}
		if (character === "#") break;
		if (/\s/.test(character)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += character;
	}
	if (escaped) current += "\\";
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function expandSshInclude(pattern: string, home: string, sshDirectory: string): string[] {
	let resolved = pattern;
	if (resolved === "~") resolved = home;
	else if (resolved.startsWith("~/")) resolved = path.join(home, resolved.slice(2));
	else if (resolved.startsWith("~")) return [];
	if (!path.isAbsolute(resolved)) resolved = path.resolve(sshDirectory, resolved);

	const segments = resolved.split(path.sep);
	const magicIndex = segments.findIndex(segment => /[?*[\]{}]/.test(segment));
	if (magicIndex === -1) return [resolved];
	const baseDirectory = segments.slice(0, magicIndex).join(path.sep) || path.sep;
	const relativePattern = segments.slice(magicIndex).join(path.sep);
	const matches: string[] = [];
	try {
		for (const match of new Bun.Glob(relativePattern).scanSync({
			cwd: baseDirectory,
			absolute: true,
			onlyFiles: true,
			dot: true,
		})) {
			matches.push(path.resolve(baseDirectory, match));
		}
	} catch {
		return [];
	}
	matches.sort();
	return matches;
}

async function collectSshAliases(
	configPath: string,
	home: string,
	sshDirectory: string,
	depth: number,
	visited: Set<string>,
	aliases: string[],
	seen: Set<string>,
): Promise<void> {
	if (depth > MAX_SSH_INCLUDE_DEPTH) return;
	const resolvedPath = path.resolve(configPath);
	if (visited.has(resolvedPath)) return;
	visited.add(resolvedPath);

	let contents: string;
	try {
		contents = await fs.readFile(resolvedPath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}

	for (const line of contents.replace(/^\uFEFF/, "").split(/\r?\n/)) {
		let tokens = tokenizeSshConfigLine(line);
		const first = tokens[0];
		if (!first) continue;
		const equals = first.indexOf("=");
		if (equals > 0) {
			const keyword = first.slice(0, equals);
			const inline = first.slice(equals + 1);
			tokens = inline.length > 0 ? [keyword, inline, ...tokens.slice(1)] : [keyword, ...tokens.slice(1)];
		}
		const keyword = tokens[0]?.toLowerCase();
		const args = tokens.slice(1);
		if (keyword === "host") {
			for (const alias of args) {
				if (!isConcreteAlias(alias) || seen.has(alias)) continue;
				seen.add(alias);
				aliases.push(alias);
			}
		} else if (keyword === "include") {
			for (const pattern of args) {
				for (const includePath of expandSshInclude(pattern, home, sshDirectory)) {
					await collectSshAliases(includePath, home, sshDirectory, depth + 1, visited, aliases, seen);
				}
			}
		}
	}
}

/**
 * Validates an SSH destination (`user@host` or a concrete SSH config alias) and returns it.
 * Throws when the value could be parsed as an option or is not a strict destination.
 */
export function validateTarget(target: string): string {
	if (typeof target !== "string") throw new Error("Invalid SSH target: expected a string");
	if (target.length === 0 || target.length > MAX_TARGET_LENGTH) {
		throw new Error("Invalid SSH target: length is out of range");
	}
	if (/[\u0000-\u0020\u007f]/.test(target)) {
		throw new Error("Invalid SSH target: whitespace and control characters are not allowed");
	}
	if (target.startsWith("-")) {
		throw new Error("Invalid SSH target: options are not allowed");
	}
	const at = target.indexOf("@");
	if (at !== target.lastIndexOf("@")) {
		throw new Error("Invalid SSH target: expected at most one '@'");
	}
	if (at === -1) {
		if (!HOST_PATTERN.test(target)) throw new Error("Invalid SSH target host");
		return target;
	}
	const username = target.slice(0, at);
	const host = target.slice(at + 1);
	if (!USERNAME_PATTERN.test(username) || username.startsWith("-")) {
		throw new Error("Invalid SSH target username");
	}
	if (!HOST_PATTERN.test(host) || host.startsWith("-")) {
		throw new Error("Invalid SSH target host");
	}
	return target;
}

/** Concrete, non-wildcard Host aliases from the user's `~/.ssh/config` (following Include). */
export async function sshAliases(): Promise<string[]> {
	const home = localHomeDirectory();
	const sshDirectory = path.join(home, ".ssh");
	const aliases: string[] = [];
	const seen = new Set<string>();
	await collectSshAliases(path.join(sshDirectory, "config"), home, sshDirectory, 0, new Set<string>(), aliases, seen);
	return aliases;
}

/** Resolves the single local Linux x64 helper binary without consulting the project cwd. */
export function resolveRemoteHelperPath(compiled: boolean = isCompiledBinary()): string {
	if (compiled) return path.resolve(process.execPath, "../../Resources/gjc-remote-linux-x64");
	return path.resolve(import.meta.dir, "../../../desktop/src-tauri/binaries/gjc-remote-linux-x64");
}

export function buildSSHArguments(target: string, remoteCommand: string): string[] {
	const destination = validateTarget(target);
	return [...SSH_OPTIONS, destination, remoteCommand];
}

export function buildRemoteEnsureCommand(sha256: string, nonce: string): string {
	const digest = assertHex(sha256, 64, "helper digest");
	const token = assertHex(nonce, 32, "connection nonce");
	const presentMarker = `GJC_REMOTE_HELPER_PRESENT_${token}`;
	const uploadMarker = `GJC_REMOTE_HELPER_UPLOAD_${token}`;
	const script = [
		'cd "$HOME" || exit 1',
		"umask 077",
		'[ "$(uname -sm)" = "Linux x86_64" ] || { echo "Requires Linux x86_64" >&2; exit 1; }',
		`dir="$HOME/${REMOTE_HELPER_CACHE}/${digest}"`,
		`helper="$HOME/${REMOTE_HELPER_CACHE}/${digest}/${REMOTE_HELPER_NAME}"`,
		'if [ -e "$helper" ]; then',
		'  if [ -x "$helper" ]; then',
		'    actual="$(sha256sum < "$helper" | cut -d " " -f 1)" || actual=""',
		"  else",
		'    actual=""',
		"  fi",
		`  if [ "$actual" = "${digest}" ]; then`,
		`    printf "\\n%s\\n" "${presentMarker}"`,
		"    exit 0",
		"  fi",
		'  printf "GJC remote helper is not the expected executable\\n" >&2',
		"  exit 1",
		"fi",
		'mkdir -p -- "$dir" || exit 1',
		'chmod 700 -- "$dir" || exit 1',
		'tmp="$(mktemp "$dir/.gjc-remote-linux-x64.XXXXXX")" || exit 1',
		'cleanup() { rm -f -- "$tmp"; }',
		"trap cleanup EXIT",
		'trap "cleanup; exit 1" HUP INT TERM',
		'chmod 600 -- "$tmp" || exit 1',
		`printf "\\n%s\\n" "${uploadMarker}"`,
		'cat > "$tmp" || exit 1',
		'actual="$(sha256sum < "$tmp" | cut -d " " -f 1)" || exit 1',
		`if [ "$actual" != "${digest}" ]; then`,
		'  printf "GJC remote helper upload digest mismatch\\n" >&2',
		"  exit 1",
		"fi",
		'chmod 700 -- "$tmp" || exit 1',
		// An overlapping first connect may have already hard-linked its verified CLI.
		'mv -nT -- "$tmp" "$helper" || exit 1',
		'if [ -e "$tmp" ]; then cleanup; fi',
		"trap - EXIT HUP INT TERM",
		"exit 0",
	].join("\n");
	return `exec bash -lc '${script}'`;
}

export function buildRemoteConnectCommand(sha256: string, nonce: string): string {
	const digest = assertHex(sha256, 64, "helper digest");
	const token = assertHex(nonce, 32, "connection nonce");
	const readyMarker = `GJC_REMOTE_HELPER_READY_${token}`;
	const script = [
		'cd "$HOME" || exit 1',
		`helper="$HOME/${REMOTE_HELPER_CACHE}/${digest}/${REMOTE_HELPER_NAME}"`,
		'if [ ! -x "$helper" ]; then',
		'  printf "GJC remote helper is missing\\n" >&2',
		"  exit 1",
		"fi",
		'actual="$(sha256sum < "$helper" | cut -d " " -f 1)" || exit 1',
		`if [ "$actual" != "${digest}" ]; then`,
		'  printf "GJC remote helper digest mismatch\\n" >&2',
		"  exit 1",
		"fi",
		// Bun resolves symlinks before populating execPath. A private hard link preserves the CLI name.
		`dir="$HOME/${REMOTE_HELPER_CACHE}/${digest}"`,
		'[ ! -L "$dir/gjc" ] || exit 1',
		'[ "$dir/gjc" -ef "$helper" ] || ln -- "$helper" "$dir/gjc" || [ "$dir/gjc" -ef "$helper" ] || exit 1',
		'export PATH="$dir:$PATH"',
		// A desktop QA run must never attach to the user's live catalog or SDK home.
		...(process.env.GJC_DESKTOP_ISOLATED === "1"
			? ['export GJC_DESKTOP_ISOLATED=1 GJC_DESKTOP_DATA_DIR="$dir/isolated"', "export GJC_SDK_DISABLE=1"]
			: []),
		`printf "\\n%s\\n" "${readyMarker}"`,
		`exec "$helper" ${REMOTE_HELPER_ARGUMENT}`,
	].join("\n");
	return `exec bash -lc '${script}'`;
}

async function readLocalHelper(): Promise<LocalHelper> {
	const helperPath = resolveRemoteHelperPath();
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(helperPath);
	} catch (error) {
		throw new Error(`Remote helper binary is unavailable at ${helperPath}: ${errorMessage(error)}`);
	}
	if (bytes.length === 0) throw new Error(`Remote helper binary is empty at ${helperPath}`);
	const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
	return { bytes, sha256 };
}

function killChild(child: ChildProcessWithoutNullStreams): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		/* The process already exited. */
	}
}

function watchChild(child: ChildProcessWithoutNullStreams): ChildWatch {
	const stderr = new BoundedBuffer(MAX_DIAGNOSTIC_BYTES);
	child.stdin.on("error", () => {
		/* The transport and bootstrap wait paths inspect stdin failures themselves. */
	});
	child.stdout.on("error", () => {
		/* Marker readers and the Duplex attach their own error handling. */
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr.append(chunk);
	});
	child.stderr.on("error", () => {
		/* Diagnostics are best-effort; never fail the transport for stderr. */
	});
	const closed = Promise.withResolvers<ChildExit>();
	let settled = false;
	const settle = (value: ChildExit): void => {
		if (settled) return;
		settled = true;
		closed.resolve(value);
	};
	child.once("error", (error: Error) => settle({ code: null, signal: null, error }));
	child.once("close", (code: number | null, signal: NodeJS.Signals | null) => settle({ code, signal }));
	return { stderr, closed: closed.promise };
}

function boundedPreamble(bytes: Buffer): string {
	if (bytes.length === 0) return "";
	const slice = bytes.length > MAX_PREAMBLE_SNIPPET_BYTES ? bytes.subarray(0, MAX_PREAMBLE_SNIPPET_BYTES) : bytes;
	const text = slice.toString("utf8").trim();
	if (text.length === 0) return "";
	return bytes.length > MAX_PREAMBLE_SNIPPET_BYTES ? `${text} ... [truncated]` : text;
}

function connectionFailure(context: string, exit: ChildExit, stderr: BoundedBuffer, preamble?: Buffer): Error {
	const details: string[] = [];
	if (exit.error) details.push(exit.error.message);
	else if (exit.signal) details.push(`terminated by signal ${exit.signal}`);
	else if (exit.code !== null) details.push(`exited with code ${exit.code}`);
	const errorText = stderr.text();
	if (errorText) details.push(`stderr: ${errorText}`);
	if (preamble && preamble.length > 0) {
		const outText = boundedPreamble(preamble);
		if (outText) details.push(`stdout: ${outText}`);
	}
	return new Error(details.length > 0 ? `${context}: ${details.join("; ")}` : context);
}

function spawnSsh(destination: string, remoteCommand: string): ChildProcessWithoutNullStreams {
	const env = projectSafeSpawnEnv();
	delete env.PWD;
	delete env.OLDPWD;
	return spawn(SSH_EXECUTABLE, buildSSHArguments(destination, remoteCommand), {
		cwd: "/",
		env,
		stdio: "pipe",
	});
}

async function readUntilToken(options: ReadUntilTokenOptions): Promise<MarkerReadResult> {
	const { stream, tokens, maxPreambleBytes, signal, child, watch, failureLabel } = options;
	if (signal.aborted) throw abortError(signal);
	const { promise, resolve, reject } = Promise.withResolvers<MarkerReadResult>();
	let accumulated: Buffer = Buffer.alloc(0);
	let settled = false;
	let pumping = false;
	let closedResult: ChildExit | null = null;

	const cleanup = (): void => {
		stream.off("readable", onReadable);
		stream.off("end", onEnd);
		stream.off("error", onError);
		signal.removeEventListener("abort", onAbort);
	};
	const finish = (error: Error | null, value?: MarkerReadResult): void => {
		if (settled) return;
		settled = true;
		cleanup();
		if (error) reject(error);
		else if (value) resolve(value);
		else reject(new Error(failureLabel));
	};
	const inspect = (): boolean => {
		for (let index = 0; index < tokens.length; index++) {
			const token = tokens[index];
			if (!token) continue;
			const at = accumulated.indexOf(token);
			if (at === -1) continue;
			finish(null, { tokenIndex: index, remainder: accumulated.subarray(at + token.length) });
			return true;
		}
		return false;
	};
	const pump = (): void => {
		if (settled || pumping) return;
		pumping = true;
		try {
			for (;;) {
				const chunk: unknown = stream.read();
				if (chunk === null) break;
				const bytes = toBufferChunk(chunk);
				if (bytes === null || bytes.length === 0) continue;
				accumulated = accumulated.length === 0 ? Buffer.from(bytes) : Buffer.concat([accumulated, bytes]);
				if (inspect()) return;
				if (accumulated.length > maxPreambleBytes) {
					killChild(child);
					finish(
						new Error(
							`${failureLabel}: login shell output exceeded ${maxPreambleBytes} bytes before the remote helper handshake`,
						),
					);
					return;
				}
			}
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
			return;
		} finally {
			pumping = false;
		}
		if (closedResult !== null && !settled) {
			finish(connectionFailure(failureLabel, closedResult, watch.stderr, accumulated));
		}
	};
	const onReadable = (): void => pump();
	const onEnd = (): void => pump();
	const onError = (error: Error): void => {
		killChild(child);
		finish(error);
	};
	const onAbort = (): void => {
		killChild(child);
		finish(abortError(signal));
	};

	signal.addEventListener("abort", onAbort, { once: true });
	stream.on("readable", onReadable);
	stream.on("end", onEnd);
	stream.on("error", onError);
	void watch.closed.then(result => {
		closedResult = result;
		pump();
		if (!settled) finish(connectionFailure(failureLabel, result, watch.stderr, accumulated));
	});
	pump();
	return await promise;
}

async function waitForChild(
	child: ChildProcessWithoutNullStreams,
	watch: ChildWatch,
	signal: AbortSignal,
	context: string,
): Promise<void> {
	if (signal.aborted) {
		killChild(child);
		throw abortError(signal);
	}
	const { promise, resolve, reject } = Promise.withResolvers<ChildExit>();
	let settled = false;
	const cleanup = (): void => {
		signal.removeEventListener("abort", onAbort);
	};
	const finish = (error: Error | null, value?: ChildExit): void => {
		if (settled) return;
		settled = true;
		cleanup();
		if (error) reject(error);
		else if (value) resolve(value);
		else reject(new Error(context));
	};
	const onAbort = (): void => {
		killChild(child);
		finish(abortError(signal));
	};
	signal.addEventListener("abort", onAbort, { once: true });
	void watch.closed.then(value => finish(null, value));
	const result = await promise;
	if (result.error) throw new Error(`${context}: ${result.error.message}`);
	if (result.code !== 0) throw connectionFailure(context, result, watch.stderr);
}

async function ensureRemoteHelper(
	destination: string,
	helper: LocalHelper,
	nonce: string,
	signal: AbortSignal,
): Promise<void> {
	throwIfAborted(signal);
	const presentToken = Buffer.from(`\nGJC_REMOTE_HELPER_PRESENT_${nonce}\n`);
	const uploadToken = Buffer.from(`\nGJC_REMOTE_HELPER_UPLOAD_${nonce}\n`);
	const child = spawnSsh(destination, buildRemoteEnsureCommand(helper.sha256, nonce));
	const watch = watchChild(child);
	try {
		const result = await readUntilToken({
			stream: child.stdout,
			tokens: [presentToken, uploadToken],
			maxPreambleBytes: MAX_PREAMBLE_BYTES,
			signal,
			child,
			watch,
			failureLabel: "Remote helper setup failed",
		});
		throwIfAborted(signal);
		child.stdout.resume();
		child.stdin.on("error", () => {
			/* EPIPE is reported by the child exit and stderr diagnosis below. */
		});
		if (result.tokenIndex === 1) child.stdin.end(helper.bytes);
		else child.stdin.end();
		await waitForChild(child, watch, signal, "Remote helper setup failed");
	} catch (error) {
		killChild(child);
		child.stdin.destroy();
		child.stdout.destroy();
		throw error;
	}
}

class SshChildDuplex extends Duplex {
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #watcher: ChildWatch;
	readonly #signal: AbortSignal;
	#prefix: Buffer | null;
	#stdoutEnded = false;
	#readableFinished = false;
	#writableEnded = false;
	#pumping = false;
	#signalListenerAdded = false;

	readonly #onAbort = (): void => {
		killChild(this.#child);
		if (!this.destroyed) this.destroy(abortError(this.#signal));
	};

	readonly #onStdoutReadable = (): void => {
		this.#pumpStdout();
	};

	readonly #onStdoutEnd = (): void => {
		this.#stdoutEnded = true;
		this.#pumpStdout();
	};

	readonly #onStdoutError = (error: Error): void => {
		this.destroy(error);
	};

	readonly #onStdinError = (error: Error): void => {
		if ((error as NodeJS.ErrnoException).code === "EPIPE") return;
		this.destroy(error);
	};

	constructor(child: ChildProcessWithoutNullStreams, watcher: ChildWatch, prefix: Buffer, signal: AbortSignal) {
		super();
		this.#child = child;
		this.#watcher = watcher;
		this.#signal = signal;
		this.#prefix = prefix.length > 0 ? prefix : null;
		child.stdout.on("readable", this.#onStdoutReadable);
		child.stdout.on("end", this.#onStdoutEnd);
		child.stdout.on("error", this.#onStdoutError);
		child.stdin.on("error", this.#onStdinError);
		if (signal.aborted) {
			queueMicrotask(() => this.#onAbort());
		} else {
			signal.addEventListener("abort", this.#onAbort, { once: true });
			this.#signalListenerAdded = true;
		}
		void watcher.closed.then(result => this.#onChildClosed(result));
	}

	override _read(): void {
		this.#pumpStdout();
	}

	override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		const stdin = this.#child.stdin;
		if (this.#writableEnded || stdin.destroyed || stdin.writableEnded) {
			callback(new Error("SSH stdin is closed"));
			return;
		}
		if (Buffer.isBuffer(chunk)) {
			stdin.write(chunk, (error?: Error | null) => callback(error ?? null));
			return;
		}
		stdin.write(chunk, encoding, (error?: Error | null) => callback(error ?? null));
	}

	override _final(callback: (error?: Error | null) => void): void {
		this.#writableEnded = true;
		const stdin = this.#child.stdin;
		if (!stdin.destroyed && !stdin.writableEnded) stdin.end();
		callback();
	}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		if (this.#signalListenerAdded) {
			this.#signal.removeEventListener("abort", this.#onAbort);
			this.#signalListenerAdded = false;
		}
		this.#child.stdout.off("readable", this.#onStdoutReadable);
		this.#child.stdout.off("end", this.#onStdoutEnd);
		this.#child.stdout.off("error", this.#onStdoutError);
		this.#child.stdin.off("error", this.#onStdinError);
		killChild(this.#child);
		this.#child.stdin.destroy();
		this.#child.stdout.destroy();
		callback(error);
	}

	#pumpStdout(): void {
		if (this.destroyed || this.#pumping || this.#readableFinished) return;
		this.#pumping = true;
		try {
			if (this.#prefix !== null) {
				const prefix = this.#prefix;
				this.#prefix = null;
				if (!this.push(prefix)) return;
			}
			for (;;) {
				const chunk: unknown = this.#child.stdout.read();
				if (chunk === null) break;
				const bytes = toBufferChunk(chunk);
				if (bytes === null || bytes.length === 0) continue;
				if (!this.push(bytes)) return;
			}
			if (this.#stdoutEnded || this.#child.stdout.readableEnded) this.#finishReadable();
		} finally {
			this.#pumping = false;
		}
	}

	#finishReadable(): void {
		if (this.#readableFinished) return;
		this.#readableFinished = true;
		this.push(null);
	}

	#onChildClosed(result: ChildExit): void {
		if (this.destroyed) return;
		if (result.error) {
			this.destroy(connectionFailure("SSH remote helper failed", result, this.#watcher.stderr));
			return;
		}
		if (result.code !== 0) {
			this.destroy(connectionFailure("SSH remote helper exited", result, this.#watcher.stderr));
			return;
		}
		this.#pumpStdout();
		if (this.#stdoutEnded) this.#finishReadable();
		if (!this.#writableEnded && !this.writableEnded) this.end();
	}
}

async function openRemoteHelper(
	destination: string,
	helper: LocalHelper,
	nonce: string,
	signal: AbortSignal,
): Promise<Duplex> {
	throwIfAborted(signal);
	const readyToken = Buffer.from(`\nGJC_REMOTE_HELPER_READY_${nonce}\n`);
	const child = spawnSsh(destination, buildRemoteConnectCommand(helper.sha256, nonce));
	const watch = watchChild(child);
	try {
		const result = await readUntilToken({
			stream: child.stdout,
			tokens: [readyToken],
			maxPreambleBytes: MAX_PREAMBLE_BYTES,
			signal,
			child,
			watch,
			failureLabel: "Remote helper connection failed",
		});
		throwIfAborted(signal);
		return new SshChildDuplex(child, watch, result.remainder, signal);
	} catch (error) {
		killChild(child);
		child.stdin.destroy();
		child.stdout.destroy();
		throw error;
	}
}

/**
 * Installs the versioned Linux x64 helper when missing, then opens its `--remote-connect`
 * stdin/stdout transport as a Duplex. SSH options are fixed and the target is strictly validated.
 */
export async function connectSSH(target: string, signal: AbortSignal): Promise<Duplex> {
	const destination = validateTarget(target);
	throwIfAborted(signal);
	const helper = await readLocalHelper();
	throwIfAborted(signal);
	const nonce = crypto.randomBytes(16).toString("hex");
	await ensureRemoteHelper(destination, helper, nonce, signal);
	throwIfAborted(signal);
	return await openRemoteHelper(destination, helper, nonce, signal);
}
