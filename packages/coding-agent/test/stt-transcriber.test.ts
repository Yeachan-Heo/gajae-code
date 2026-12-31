import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as transcriber from "../src/stt/transcriber";

const PROBE = path.join(import.meta.dir, "fixtures", "stt-transcribe-probe.ts");
const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-stt-transcribe-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function audioFile(dir = tempDir(), size = 200): string {
	const file = path.join(dir, "audio.wav");
	fs.writeFileSync(file, Buffer.alloc(size, 1));
	return file;
}

function fakePython(body: string): string {
	const bin = tempDir();
	fs.writeFileSync(path.join(bin, "python"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return bin;
}

interface ProbeResult {
	ok: boolean;
	text?: string;
	name?: string;
	message?: string;
	code?: string | null;
	elapsedMs: number;
}

async function runProbe(
	audioPath: string,
	options: { pathPrefix?: string; duration?: number; abortAfterFile?: string } = {},
): Promise<ProbeResult> {
	const args = [process.execPath, PROBE, audioPath];
	if (options.duration !== undefined) args.push("--duration", String(options.duration));
	if (options.abortAfterFile !== undefined) args.push("--abort-after-file", options.abortAfterFile);
	const env = {
		...process.env,
		...(options.pathPrefix === undefined
			? {}
			: { PATH: `${options.pathPrefix}${path.delimiter}${process.env.PATH ?? ""}` }),
	};
	const proc = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`probe exited ${exitCode}: ${stderr}`);
	const line = stdout.trim().split("\n").pop() ?? "";
	return JSON.parse(line) as ProbeResult;
}

describe("Whisper transcription timeout policy", () => {
	it("keeps microphone timeout unchanged and scales video durations with headroom and a ceiling", () => {
		expect(transcriber.transcriptionTimeoutMs(undefined)).toBe(120_000);

		const short = transcriber.transcriptionTimeoutMs(1);
		const long = transcriber.transcriptionTimeoutMs(1200);
		expect(short).toBeGreaterThan(120_000);
		expect(long).toBeGreaterThan(short);

		const capped = transcriber.transcriptionTimeoutMs(1_000_000);
		expect(capped).toBe(transcriber.transcriptionTimeoutMs(2_000_000));
		expect(Number.isFinite(capped)).toBe(true);
	});
});

describe.skipIf(process.platform === "win32")("Whisper transcription errors and abort", () => {
	it("classifies missing whisper, unsupported audio, and output overflow with safe messages", async () => {
		const missing = await runProbe(audioFile(), {
			pathPrefix: fakePython("echo \"ModuleNotFoundError: No module named 'whisper'\" >&2; exit 1"),
		});
		expect(missing).toMatchObject({
			ok: false,
			name: "TranscriptionError",
			code: "whisper-missing",
			message: "openai-whisper not installed. Run: pip install openai-whisper",
		});

		const unsupported = await runProbe(audioFile(), {
			pathPrefix: fakePython("echo 'ValueError: Unsupported sample width: 3' >&2; exit 1"),
		});
		expect(unsupported).toMatchObject({
			ok: false,
			name: "TranscriptionError",
			code: "unsupported-audio",
		});

		const overflow = await runProbe(audioFile(), {
			pathPrefix: fakePython("yes a | head -c 300000"),
		});
		expect(overflow).toMatchObject({
			ok: false,
			name: "TranscriptionError",
			code: "output-too-large",
			message: "Speech recognition output is too large. Use a shorter interval.",
		});
	});

	it("classifies an empty audio file as unsupported audio", async () => {
		const error = await transcriber.transcribe(audioFile(tempDir(), 20)).catch(err => err);
		expect(error).toBeInstanceOf(transcriber.TranscriptionError);
		expect((error as InstanceType<typeof transcriber.TranscriptionError>).code).toBe("unsupported-audio");
	});

	it("does not expose raw stderr or file system paths in generic failures", async () => {
		const failed = await runProbe(audioFile(), {
			pathPrefix: fakePython(
				"echo 'Traceback (most recent call last):' >&2\n" +
					"echo 'File \"/var/tmp/secret-path/transcribe.py\", line 1, in <module>' >&2\n" +
					"echo 'RuntimeError: boom' >&2\n" +
					"exit 1",
			),
		});
		expect(failed).toMatchObject({
			ok: false,
			name: "TranscriptionError",
			code: "failed",
			message: "Transcription failed.",
		});
		expect(failed.message).not.toContain("secret-path");
		expect(failed.message).not.toContain("Traceback");
		expect(failed.message).not.toContain("RuntimeError");
	});

	it("kills the child immediately when aborted", async () => {
		const dir = tempDir();
		const pidFile = path.join(dir, "child.pid");
		const bin = fakePython(`echo $$ > '${pidFile}'; exec sleep 20`);
		const result = await runProbe(audioFile(dir), {
			pathPrefix: bin,
			duration: 600,
			abortAfterFile: pidFile,
		});
		expect(result.ok).toBe(false);
		expect(result.name).toBe("AbortError");
		expect(result.elapsedMs).toBeLessThan(3000);

		const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		let alive = true;
		for (let attempt = 0; attempt < 20 && alive; attempt++) {
			try {
				process.kill(pid, 0);
				await Bun.sleep(50);
			} catch {
				alive = false;
			}
		}
		expect(alive).toBe(false);
	});
});
