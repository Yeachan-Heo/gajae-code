import * as path from "node:path";
import { $which, logger } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { TempDir } from "@gajae-code/utils/temp";
import transcribeScript from "./transcribe.py" with { type: "text" };

export interface TranscribeOptions {
	modelName?: string;
	language?: string;
	signal?: AbortSignal;
}

const TRANSCRIBE_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 256 * 1024;

export function hasPythonWhisper(python: string): boolean {
	using cwd = TempDir.createSync("@gjc-whisper-check-");
	return (
		Bun.spawnSync([python, "-E", "-c", "import whisper"], {
			cwd: cwd.path(),
			env: projectSafeSpawnEnv(),
			stdout: "ignore",
			stderr: "ignore",
		}).exitCode === 0
	);
}

async function collectOutput(stream: ReadableStream<Uint8Array>, stop: () => void): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += chunk.length;
		if (size > OUTPUT_LIMIT) {
			stop();
			return "";
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, size).toString("utf-8");
}

/**
 * Find a usable Python command.
 */
export function resolvePython(): string | null {
	for (const cmd of ["python", "py", "python3"]) {
		if ($which(cmd)) return cmd;
	}
	return null;
}

/**
 * Transcribe a WAV file using Python openai-whisper.
 *
 * Reads the WAV via Python's built-in `wave` module (no ffmpeg needed),
 * resamples to 16 kHz mono, and passes the numpy array directly to whisper.
 */
export async function transcribe(audioPath: string, options?: TranscribeOptions): Promise<string> {
	const audioFile = Bun.file(audioPath);
	if (audioFile.size < 100) {
		throw new Error(`Audio file is empty or too small (${audioFile.size} bytes). Check microphone.`);
	}

	const pythonCmd = resolvePython();
	if (!pythonCmd) {
		throw new Error("Python not found. Install Python 3.8+ from https://python.org");
	}

	const modelName = options?.modelName ?? "base.en";
	const language = options?.language ?? "en";

	logger.debug("Transcribing with Python whisper", { pythonCmd, audioPath, modelName, language });

	using cwd = TempDir.createSync("@gjc-whisper-");
	options?.signal?.throwIfAborted();
	// Keep user-installed Whisper available, but exclude workspace modules and PYTHONPATH.
	const proc = Bun.spawn([pythonCmd, "-E", "-c", transcribeScript, path.resolve(audioPath), modelName, language], {
		cwd: cwd.path(),
		env: projectSafeSpawnEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});

	const onAbort = () => proc.kill("SIGKILL");
	options?.signal?.addEventListener("abort", onAbort, { once: true });

	let timedOut = false;
	let overflow = false;
	const stopOnOverflow = () => {
		overflow = true;
		onAbort();
	};

	const killTimer = setTimeout(() => {
		timedOut = true;
		logger.error("Python whisper transcription timed out, killing process", { timeoutMs: TRANSCRIBE_TIMEOUT_MS });
		onAbort();
	}, TRANSCRIBE_TIMEOUT_MS);

	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		collectOutput(proc.stdout, stopOnOverflow),
		collectOutput(proc.stderr, stopOnOverflow),
	]).finally(() => {
		clearTimeout(killTimer);
		options?.signal?.removeEventListener("abort", onAbort);
	});
	options?.signal?.throwIfAborted();

	if (timedOut) {
		throw new Error(`Transcription timed out after ${Math.round(TRANSCRIBE_TIMEOUT_MS / 1000)}s`);
	}

	if (overflow) throw new Error("Speech recognition output is too large. Use a shorter interval.");
	if (exitCode !== 0) {
		logger.error("Python whisper transcription failed", { exitCode, stderr: stderr.trim() });
		if (stderr.includes("No module named 'whisper'")) {
			throw new Error("openai-whisper not installed. Run: pip install openai-whisper");
		}
		// Show last line of stderr (the actual error, not the full traceback)
		const lastLine = stderr.trim().split("\n").pop() ?? "";
		throw new Error(`Transcription failed: ${lastLine}`);
	}

	const text = stdout.trim();
	logger.debug("Transcription complete", { length: text.length });
	return text;
}
