import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils/temp";
import * as whichModule from "@gajae-code/utils/which";
import {
	AUDIO_DURATION_DIAGNOSTIC,
	AUDIO_LIMIT_DIAGNOSTIC,
	AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC,
	type AudioFileReference,
	createAudioReference,
	prepareAudio,
} from "../src/utils/audio";

const decode = test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"));

async function attach(file: string) {
	const ref = await createAudioReference(file);
	if (!ref) throw new Error("Missing audio fixture");
	return ref;
}

function fixture(file: string, seconds = 1, args: string[] = []) {
	const child = Bun.spawnSync([
		"ffmpeg",
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		`sine=duration=${seconds}:sample_rate=16000`,
		...args,
		file,
	]);
	if (child.exitCode !== 0) throw new Error(child.stderr.toString());
}

async function withoutFfprobe(run: () => Promise<void>): Promise<void> {
	const realWhich = whichModule.$which;
	const probe = spyOn(whichModule, "$which").mockImplementation(command =>
		command === "ffprobe" ? null : realWhich(command),
	);
	try {
		await run();
	} finally {
		probe.mockRestore();
	}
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

decode("transcodes clips without copying source tags", async () => {
	using dir = TempDir.createSync("gjc-audio-tags-");
	const file = path.join(dir.path(), "tagged.mp3");
	fixture(file, 1, [
		"-metadata",
		"title=PRIVATE_TITLE",
		"-metadata",
		"artist=PRIVATE_ARTIST",
		"-metadata",
		"comment=PRIVATE_COMMENT",
	]);
	const original = Buffer.from(await Bun.file(file).arrayBuffer());
	expect(original.toString("latin1")).toContain("PRIVATE_TITLE");
	const ref = await attach(file);
	const whole = await prepareAudio(ref);
	if (typeof whole === "string") throw new Error(whole);
	expect(whole.audio_url).toBe(`data:audio/mpeg;base64,${original.toBase64()}`);
	const clip = await prepareAudio(ref, { startSeconds: 0.25, endSeconds: 0.75 });
	if (typeof clip === "string") throw new Error(clip);
	expect(clip.audio_url).toStartWith("data:audio/mpeg;base64,");
	const text = Buffer.from(clip.audio_url.slice("data:audio/mpeg;base64,".length), "base64").toString("latin1");
	for (const tag of ["PRIVATE_TITLE", "PRIVATE_ARTIST", "PRIVATE_COMMENT"]) expect(text).not.toContain(tag);
});

decode("accepts only complete locally verified WAV layouts when ffprobe is unavailable", async () => {
	using dir = TempDir.createSync("gjc-wav-noprobe-");
	const good = path.join(dir.path(), "good.wav");
	// Extend beyond the prefix probe so duplicate chunks are caught by the full scan.
	fixture(good, 3);
	const valid = Buffer.from(await Bun.file(good).arrayBuffer());
	const wrongByteRate = Buffer.from(valid);
	wrongByteRate.writeUInt32LE(1, 28);
	const truncated = valid.subarray(0, valid.byteLength - 2);
	const multiData = Buffer.concat([valid, valid.subarray(valid.indexOf("data"))]);
	multiData.writeUInt32LE(multiData.length - 8, 4);
	const multiFormat = Buffer.concat([valid, valid.subarray(12, 36)]);
	multiFormat.writeUInt32LE(multiFormat.length - 8, 4);
	const goodRef = await attach(good);
	const malformedRefs: AudioFileReference[] = [];
	for (const [name, bytes] of Object.entries({ wrongByteRate, truncated, multiData, multiFormat })) {
		const file = path.join(dir.path(), `${name}.wav`);
		await Bun.write(file, bytes);
		malformedRefs.push(await attach(file));
	}
	await withoutFfprobe(async () => {
		const whole = await prepareAudio(goodRef);
		if (typeof whole === "string") throw new Error(whole);
		expect(whole.audio_url).toBe(`data:audio/wav;base64,${valid.toBase64()}`);
		expect(whole.durationSeconds).toBeCloseTo(3);
		for (const ref of malformedRefs) {
			await expect(prepareAudio(ref)).resolves.toBe(AUDIO_UNVERIFIED_DURATION_DIAGNOSTIC);
		}
	});
});

decode("rejects an empty transcode range past an unverified end of file", async () => {
	using dir = TempDir.createSync("gjc-audio-empty-range-");
	const file = path.join(dir.path(), "short.mp3");
	fixture(file);
	const ref = await attach(file);
	await withoutFfprobe(async () => {
		await expect(prepareAudio(ref, { startSeconds: 5, endSeconds: 6 })).resolves.toBe(
			"The decoder could not read this audio.",
		);
	});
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
	// A same-length overwrite can share the original timestamp on coarse filesystems.
	// Replace the file while both inodes exist, so this tests identity, not clock resolution.
	const replacement = path.join(dir.path(), "replacement.wav");
	await Bun.write(replacement, "different content");
	await fs.rename(replacement, file);
	expect(await prepareAudio(ref)).toContain("changed or is unavailable");
	const rewritten = await attach(file);
	await Bun.write(file, "not an audio file");
	await fs.utimes(file, 1_700_000_000, 1_700_000_000);
	expect(await prepareAudio(rewritten)).toContain("changed or is unavailable");
});
