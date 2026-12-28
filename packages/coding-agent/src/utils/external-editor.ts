/**
 * Utilities for launching an external text editor ($VISUAL / $EDITOR).
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as timers from "node:timers/promises";
import type { TUI } from "@gajae-code/tui";
import { $pickCredentialEnv, logger } from "@gajae-code/utils";
import { hostCommandCwd, WorkspaceConfinement } from "../tools/workspace-confine";

/** Returns the user's preferred editor command, or undefined if not configured. */
export function getEditorCommand(): string | undefined {
	// The editor is executed, so a repository `.env` must not be able to choose it.
	return $pickCredentialEnv("VISUAL", "EDITOR");
}

export interface OpenInEditorOptions {
	/** File extension for the temp file (default: ".md"). */
	extension?: string;
	/** Custom stdio configuration (default: all "inherit"). */
	stdio?: [number | "inherit", number | "inherit", number | "inherit"];
	/** Keep the file's trailing newline instead of trimming it from the returned text. */
	trimTrailingNewline?: boolean;
}

/** Read and apply the draft inside `run`: input can still arrive until suspension. */
export async function withExternalEditor(
	ui: Pick<TUI, "suspend" | "start" | "requestRender">,
	run: (stdio: NonNullable<OpenInEditorOptions["stdio"]>) => Promise<void>,
	options: { useTty?: boolean; forceRender?: boolean; onError?: (error: unknown) => void },
): Promise<void> {
	let tty: fs.FileHandle | undefined;
	// Let the read that carried Ctrl-G finish first. Later keys in it still belong to the
	// draft, and on Windows pausing stdin during delivery can stop input after resume().
	await timers.setImmediate();
	if (options.useTty && process.platform !== "win32") {
		try {
			tty = await fs.open("/dev/tty", "r+");
		} catch {
			// No controlling terminal: inherit the parent streams instead.
		}
	}

	let suspended = false;
	const failures: unknown[] = [];
	try {
		ui.suspend();
		suspended = true;
		await run(tty ? [tty.fd, tty.fd, tty.fd] : ["inherit", "inherit", "inherit"]);
	} catch (error) {
		failures.push(error);
	}
	try {
		if (tty) await tty.close();
	} catch (error) {
		failures.push(error);
	}
	// Terminal recovery failures are fatal, not editor warnings. Never try
	// to report a recoverable editor error through a still-stopped UI.
	if (suspended) {
		try {
			ui.start();
			ui.requestRender(options.forceRender);
		} catch (error) {
			if (!failures.length) throw error;
			throw new AggregateError([...failures, error], "Failed to resume after external editing");
		}
	}
	for (const error of failures) {
		if (options.onError) options.onError(error);
		else logger.warn("External editor handoff failed", { error: String(error) });
	}
}

/** Remove one platform-standard trailing line terminator from editor content. */
export function trimEditorTrailingNewline(text: string): string {
	return text.replace(/\r?\n$/, "");
}

/**
 * Native Windows editor executables must bypass cmd.exe. The shell wrapper
 * reclaims the shared console input buffer while it waits for the editor,
 * reopening the cooked-mode window that loses the first keystroke. Batch
 * files still require a shell on Windows; ordinary executables do not.
 */
export function shouldUseExternalEditorShell(editor: string, platform: NodeJS.Platform = process.platform): boolean {
	return platform === "win32" && /\.(?:cmd|bat)$/iu.test(editor);
}

/**
 * On Windows the console input buffer is shared between the parent and the
 * child. When the parent TUI stops it restores the console to cooked mode
 * (ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT) and disables
 * ENABLE_VIRTUAL_TERMINAL_INPUT. A child TUI such as Neovim then inherits
 * that cooked state: the very next keystroke is line-buffered until an
 * Enter flushes it — exactly the "first i is swallowed, Enter fixes it"
 * symptom reported in #5224.
 *
 * Neovim (via libuv's uv_tty) re-enables raw VT input on startup, but the
 * race window between the parent's restore and the child's init is enough
 * to deterministically line-buffer the first typed keystroke when the child
 * is spawned through `cmd.exe` (`shell: true`), because `cmd` itself keeps
 * the console in cooked mode while it waits for the child.
 *
 * To make the handover symmetric:
 *  - flush any pending console input left over from the parent (e.g. probe
 *    reply fragments that were already read into the kernel buffer), and
 *  - leave the console in raw VT mode (VT on, LINE/ECHO off) so the child
 *    inherits an immediately-usable mode; the caller's `ui.start()` will
 *    reconcile the mode again when the editor exits.
 */
const STD_INPUT_HANDLE = -10;
const ENABLE_LINE_INPUT = 0x0002;
const ENABLE_ECHO_INPUT = 0x0004;
const ENABLE_WINDOW_INPUT = 0x0008;
const ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;

interface RawModeInput {
	setRawMode?: (mode: boolean) => unknown;
}

export function prepareWindowsConsoleForExternalEditor(
	platform: NodeJS.Platform = process.platform,
	input: RawModeInput = process.stdin,
): void {
	if (platform !== "win32") return;
	// Native Windows terminals can expose stdin through a ConPTY pipe rather than
	// a console input handle. In that case GetConsoleMode/SetConsoleMode below
	// cannot re-arm the input stream, but the runtime's TTY implementation can.
	try {
		input.setRawMode?.(true);
	} catch {}

	try {
		const kernel32 = dlopen("kernel32.dll", {
			GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
			GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
			SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.bool },
			FlushConsoleInputBuffer: { args: [FFIType.ptr], returns: FFIType.bool },
		});
		const handle = kernel32.symbols.GetStdHandle(STD_INPUT_HANDLE);
		try {
			kernel32.symbols.FlushConsoleInputBuffer(handle);
		} catch {}
		const mode = new Uint32Array(1);
		const modePtr = ptr(mode);
		if (modePtr && kernel32.symbols.GetConsoleMode(handle, modePtr)) {
			const cur = mode[0]!;
			const next =
				(cur | ENABLE_VIRTUAL_TERMINAL_INPUT | ENABLE_WINDOW_INPUT) & ~(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT);
			if (next !== cur) {
				kernel32.symbols.SetConsoleMode(handle, next);
			}
		}
		kernel32.close();
	} catch {}
}

/**
 * Opens `content` in the user's external editor and returns the edited text.
 * Returns `null` if the editor exits with a non-zero code.
 *
 * The caller is responsible for stopping/starting the TUI around this call.
 */
export async function openInEditor(
	editorCmd: string,
	content: string,
	options?: OpenInEditorOptions,
): Promise<string | null> {
	const confinedRoot = WorkspaceConfinement.rootContaining(process.cwd());
	if (confinedRoot !== undefined) {
		throw new Error(
			`--confine refused: the external editor runs a program by name on the host, and PATH may resolve it to a file the model controls in the confined directory ${confinedRoot}. Edit without the external editor in a confined session.`,
		);
	}
	const ext = options?.extension ?? ".md";
	// Random directory plus an exclusive create: a preexisting symlink under the
	// temp directory is not opened, and the draft is not left world-readable.
	let tempDir: string | undefined;
	let tmpFile = "";

	try {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-editor-"));
		if (process.platform !== "win32") await fs.chmod(tempDir, 0o700);
		tmpFile = path.join(tempDir, `draft${ext}`);
		const handle = await fs.open(tmpFile, "wx", 0o600);
		try {
			await handle.writeFile(content);
		} finally {
			await handle.close();
		}
		if (process.platform !== "win32") await fs.chmod(tmpFile, 0o600);

		const [editor, ...editorArgs] = editorCmd.split(" ");
		const stdio = options?.stdio ?? ["inherit", "inherit", "inherit"];

		prepareWindowsConsoleForExternalEditor();

		const child = spawn(editor, [...editorArgs, tmpFile], {
			stdio,
			shell: shouldUseExternalEditorShell(editor),
			// Editors such as Vim with `exrc` run a configuration file from their directory.
			cwd: hostCommandCwd(),
		});
		const { promise, reject, resolve } = Promise.withResolvers<number>();
		child.once("exit", (code, signal) => resolve(code ?? (signal ? -1 : 0)));
		child.once("error", error => reject(error));
		const exitCode = await promise;

		if (exitCode === 0) {
			const text = await Bun.file(tmpFile).text();
			if (options?.trimTrailingNewline === false) {
				return text;
			}
			return trimEditorTrailingNewline(text);
		}
		return null;
	} finally {
		if (tempDir) {
			try {
				await fs.rm(tempDir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors
			}
		}
	}
}
