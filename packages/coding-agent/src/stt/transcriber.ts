import * as path from "node:path";
import { $which, logger } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { TempDir } from "@gajae-code/utils/temp";
import transcribeScript from "./transcribe.py" with { type: "text" };

export interface TranscribeOptions {
	modelName?: string;
	language?: string;
	audioDurationSeconds?: number;
	signal?: AbortSignal;
}

export type TranscriptionErrorCode =
	| "python-missing"
	| "whisper-missing"
	| "timeout"
	| "output-too-large"
	| "unsupported-language"
	| "unsupported-audio"
	| "failed";

export class TranscriptionError extends Error {
	readonly code: TranscriptionErrorCode;

	constructor(code: TranscriptionErrorCode, message: string) {
		super(message);
		this.name = "TranscriptionError";
		this.code = code;
	}
}

const TRANSCRIBE_TIMEOUT_MS = 120_000;
const TRANSCRIBE_HEADROOM_MS = 120_000;
const TRANSCRIBE_PER_AUDIO_SECOND_MS = 2_000;
const TRANSCRIBE_MAX_TIMEOUT_MS = 60 * 60_000;
const OUTPUT_LIMIT = 256 * 1024;

/**
 * Compute the process timeout for one transcription run. Microphone recordings pass
 * no duration and keep the fixed default; video transcript reads pass the extracted
 * duration so long intervals get model-load headroom plus a proportional budget,
 * capped at a finite ceiling.
 */
export function transcriptionTimeoutMs(audioDurationSeconds?: number): number {
	if (audioDurationSeconds === undefined) return TRANSCRIBE_TIMEOUT_MS;
	const duration = Number.isFinite(audioDurationSeconds) && audioDurationSeconds > 0 ? audioDurationSeconds : 0;
	const scaled = TRANSCRIBE_HEADROOM_MS + Math.ceil(duration * TRANSCRIBE_PER_AUDIO_SECOND_MS);
	return Math.min(TRANSCRIBE_MAX_TIMEOUT_MS, scaled);
}

export function hasPythonWhisper(python: string): boolean {
	using cwd = TempDir.createSync("@gjc-whisper-check-");
	return (
		Bun.spawnSync([python, "-c", "import whisper"], {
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
		throw new TranscriptionError(
			"unsupported-audio",
			`Audio file is empty or too small (${audioFile.size} bytes). Check microphone.`,
		);
	}

	const pythonCmd = resolvePython();
	if (!pythonCmd) {
		throw new TranscriptionError("python-missing", "Python not found. Install Python 3.8+ from https://python.org");
	}

	const modelName = options?.modelName ?? "base.en";
	const language = options?.language ?? "en";

	logger.debug("Transcribing with Python whisper", { pythonCmd, audioPath, modelName, language });

	using cwd = TempDir.createSync("@gjc-whisper-");
	options?.signal?.throwIfAborted();
	// Keep operator-installed Whisper and operator Python environment variables. The
	// private cwd and projectSafeSpawnEnv exclude workspace modules and project `.env`
	// overrides (including the project's PYTHONPATH/PYTHONHOME/PYTHONUSERBASE).
	const args = [pythonCmd, "-c", transcribeScript, path.resolve(audioPath), modelName, language];
	if (options?.audioDurationSeconds !== undefined) args.push("--video");
	const proc = Bun.spawn(args, {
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

	const timeoutMs = transcriptionTimeoutMs(options?.audioDurationSeconds);
	const killTimer = setTimeout(() => {
		timedOut = true;
		logger.error("Python whisper transcription timed out, killing process", { timeoutMs });
		onAbort();
	}, timeoutMs);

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
		throw new TranscriptionError("timeout", `Transcription timed out after ${Math.round(timeoutMs / 1000)}s`);
	}

	if (overflow) {
		throw new TranscriptionError(
			"output-too-large",
			"Speech recognition output is too large. Use a shorter interval.",
		);
	}
	if (exitCode !== 0) {
		logger.error("Python whisper transcription failed", { exitCode, stderr: stderr.trim() });
		if (stderr.trimEnd().endsWith("Unsupported Whisper language code")) {
			throw new TranscriptionError("unsupported-language", "Unsupported Whisper language code");
		}
		if (stderr.includes("No module named 'whisper'")) {
			throw new TranscriptionError(
				"whisper-missing",
				"openai-whisper not installed. Run: pip install openai-whisper",
			);
		}
		if (
			stderr.includes("Unsupported sample width") ||
			stderr.includes("wave.Error") ||
			stderr.includes("does not start with RIFF")
		) {
			throw new TranscriptionError("unsupported-audio", "The extracted audio is not a supported WAV input.");
		}
		// Show last line of stderr (the actual error, not the full traceback)
		const lastLine = stderr.trim().split("\n").pop() ?? "";
		throw new TranscriptionError("failed", `Transcription failed: ${lastLine}`);
	}

	const text = stdout.trim();
	logger.debug("Transcription complete", { length: text.length });
	return text;
}
