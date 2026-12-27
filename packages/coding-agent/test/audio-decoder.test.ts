import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils/temp";
import {
	AUDIO_DURATION_DIAGNOSTIC,
	AUDIO_LIMIT_DIAGNOSTIC,
	createAudioReference,
	prepareAudio,
} from "../src/utils/audio";

const decode = test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"));

async function attach(file: string) {
	const ref = await createAudioReference(file);
	if (!ref) throw new Error("Missing audio fixture");
	return ref;
}

function fixture(file: string, seconds = 1) {
	const child = Bun.spawnSync([
		"ffmpeg",
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		`sine=duration=${seconds}:sample_rate=16000`,
		file,
	]);
	if (child.exitCode !== 0) throw new Error(child.stderr.toString());
}

decode("preserves verified native audio bytes and transcodes only requested clips", async () => {
	using dir = TempDir.createSync("gjc-audio-");
	const file = path.join(dir.path(), "voice.wav");
	fixture(file);
	const ref = await attach(file);
	const whole = await prepareAudio(ref);
	if (typeof whole === "string") throw new Error(whole);
	expect(whole.audio_url === `data:audio/wav;base64,${(await Bun.file(file).bytes()).toBase64()}`).toBe(true);
	expect(whole.durationSeconds).toBeCloseTo(1);
	expect(whole.waveform?.length).toBe(32);
	const clip = await prepareAudio(ref, { startSeconds: 0.25, endSeconds: 0.75 });
	if (typeof clip === "string") throw new Error(clip);
	expect(clip.audio_url).toStartWith("data:audio/mpeg;base64,");
	expect(clip.durationSeconds).toBeCloseTo(0.5);
	expect(clip.audio_url.length).toBeLessThan(whole.audio_url.length);
	for (const options of [{ remainingInlineBytes: 60 }, { remainingAudioBytes: 60 }])
		expect(await prepareAudio(ref, options)).toBe(AUDIO_LIMIT_DIAGNOSTIC);
	expect(await prepareAudio(ref, { endSeconds: 0 })).toContain("nonempty");
});

decode("rejects a recording over 20 minutes but admits a short interval", async () => {
	using dir = TempDir.createSync("gjc-long-audio-");
	const file = path.join(dir.path(), "long.flac");
	const child = Bun.spawnSync([
		"ffmpeg",
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"anullsrc=r=8000:cl=mono",
		"-t",
		"1201",
		file,
	]);
	if (child.exitCode !== 0) throw new Error(child.stderr.toString());
	const ref = await attach(file);
	expect(await prepareAudio(ref)).toBe(AUDIO_DURATION_DIAGNOSTIC);
	const clip = await prepareAudio(ref, { startSeconds: 1200, endSeconds: 1202 });
	if (typeof clip === "string") throw new Error(clip);
	expect(clip.durationSeconds).toBeCloseTo(1);
});

test("does not follow replaced files or expose decoder errors and paths", async () => {
	using dir = TempDir.createSync("gjc-changed-audio-");
	const file = path.join(dir.path(), "private.wav");
	await Bun.write(file, "not an audio file");
	const ref = await attach(file);
	const failed = await prepareAudio(ref);
	expect(typeof failed).toBe("string");
	expect(failed).not.toContain(dir.path());
	expect(await prepareAudio(ref, { signal: AbortSignal.abort() })).toContain("cancelled");
	await Bun.write(file, "different content");
	expect(await prepareAudio(ref)).toContain("changed or is unavailable");
});
