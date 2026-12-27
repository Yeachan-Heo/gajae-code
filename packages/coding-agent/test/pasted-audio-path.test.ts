import { describe, expect, it } from "bun:test";
import {
	audioFilePathsFromList,
	formatPastedAudioMention,
	parsePastedAudioPaths,
} from "../src/utils/pasted-audio-path";

const CWD = "/workspace";

describe("parsePastedAudioPaths", () => {
	it("parses a single pasted audio path without reading the filesystem", () => {
		expect(parsePastedAudioPaths("/workspace/missing.wav\n", { cwd: CWD })).toEqual({
			kind: "paths",
			paths: ["/workspace/missing.wav"],
			requiresConfirmation: true,
		});
	});

	it("parses quoted drag paths with spaces and multiple audio files", () => {
		expect(parsePastedAudioPaths("'/workspace/recordings/first take.wav' /workspace/clip.mp3", { cwd: CWD })).toEqual(
			{
				kind: "paths",
				paths: ["/workspace/recordings/first take.wav", "/workspace/clip.mp3"],
				requiresConfirmation: true,
			},
		);
	});

	it("decodes file URLs and escaped spaces", () => {
		expect(parsePastedAudioPaths("file:///workspace/take.wav", { cwd: CWD })?.paths).toEqual(["/workspace/take.wav"]);
		expect(parsePastedAudioPaths(String.raw`/workspace/a\ b.wav`, { cwd: CWD })?.paths).toEqual([
			"/workspace/a b.wav",
		]);
	});

	it("leaves drive-letter and UNC Windows audio paths literal on POSIX", () => {
		for (const text of [
			String.raw`C:\Users\sam\voice.wav`,
			String.raw`"C:\Users\Sam\My Music\voice.wav"`,
			String.raw`'C:\Users\sam\voice.wav'`,
			String.raw`C:\Users\sam/voice.wav`,
			"C:/Users/sam/voice.wav",
			"C:voice.wav",
			'"C:/Users/Sam/My Music/voice.wav"',
			String.raw`\\server\share\voice.wav`,
			String.raw`"\\server\share\voice.wav"`,
			"//server/share/voice.wav",
			String.raw`/workspace/voice.wav C:\Users\sam\clip.mp3`,
		]) {
			expect(parsePastedAudioPaths(text, { cwd: CWD, platform: "linux" })).toBeUndefined();
		}
	});

	it("keeps quoted /mnt paths and native Windows paths parseable", () => {
		expect(parsePastedAudioPaths('"/mnt/My Music/voice.wav"', { cwd: CWD, platform: "linux" })?.paths).toEqual([
			"/mnt/My Music/voice.wav",
		]);
		expect(parsePastedAudioPaths("'/mnt/recordings/first take.wav'", { cwd: CWD, platform: "linux" })?.paths).toEqual(
			["/mnt/recordings/first take.wav"],
		);
		expect(
			parsePastedAudioPaths(String.raw`C:\Work\clips\take.mp3`, { cwd: "C:\\Work", platform: "win32" })?.paths,
		).toEqual([String.raw`C:\Work\clips\take.mp3`]);
	});

	it("leaves non-audio and mixed pastes to literal text", () => {
		expect(parsePastedAudioPaths("/workspace/photo.png", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("/workspace/notes.txt", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("https://example.com/voice.mp3", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("plain words", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("/workspace/voice.mp3 /workspace/photo.png", { cwd: CWD })).toBeUndefined();
	});
});

describe("formatPastedAudioMention", () => {
	it("converts a workspace-local exact audio path to an @relative token", () => {
		expect(formatPastedAudioMention("recordings/voice.mp3", { cwd: CWD })).toBe("@recordings/voice.mp3");
		expect(formatPastedAudioMention("/workspace/voice.wav", { cwd: CWD })).toBe("@voice.wav");
	});

	it("quotes relative paths containing whitespace or mention-boundary punctuation", () => {
		expect(formatPastedAudioMention("/workspace/recordings/first take.wav", { cwd: CWD })).toBe(
			'@"recordings/first take.wav"',
		);
		expect(formatPastedAudioMention("/workspace/(take).mp3", { cwd: CWD })).toBe('@"(take).mp3"');
	});

	it("falls back for paths outside the workspace", () => {
		expect(formatPastedAudioMention("/outside/voice.mp3", { cwd: CWD })).toBeUndefined();
		expect(formatPastedAudioMention("../outside.wav", { cwd: CWD })).toBeUndefined();
	});

	it("falls back for filenames that would be reinterpreted as mention syntax", () => {
		for (const name of [
			"voice@home.mp3",
			'voice"quote.mp3',
			"voice'single.mp3",
			"voice`tick.mp3",
			"voice\nline.wav",
			"voice\ttab.wav",
			"voice\\slash.mp3",
			"voice\u001b[31mred.mp3",
		]) {
			expect(formatPastedAudioMention(`/workspace/${name}`, { cwd: CWD })).toBeUndefined();
		}
	});

	it("rejects non-audio paths", () => {
		expect(formatPastedAudioMention("/workspace/photo.png", { cwd: CWD })).toBeUndefined();
	});

	it("rejects Windows drive and UNC paths on POSIX", () => {
		expect(formatPastedAudioMention("C:/Users/sam/voice.wav", { cwd: CWD, platform: "linux" })).toBeUndefined();
		expect(formatPastedAudioMention("C:voice.wav", { cwd: CWD, platform: "linux" })).toBeUndefined();
		expect(
			formatPastedAudioMention(String.raw`\\server\share\voice.wav`, { cwd: CWD, platform: "linux" }),
		).toBeUndefined();
	});

	it("normalizes Windows separators and rejects other drives", () => {
		expect(formatPastedAudioMention("C:\\Work\\clips\\take one.mp3", { cwd: "C:\\Work", platform: "win32" })).toBe(
			'@"clips/take one.mp3"',
		);
		expect(
			formatPastedAudioMention("D:\\elsewhere\\take.mp3", { cwd: "C:\\Work", platform: "win32" }),
		).toBeUndefined();
	});
});

describe("audioFilePathsFromList", () => {
	it("filters Finder file paths to absolute audio files only", () => {
		expect(
			audioFilePathsFromList([
				"/workspace/voice.mp3",
				"/outside/clip.wav",
				"relative.mp3",
				"/workspace/photo.png",
				"/workspace/song.flac",
			]),
		).toEqual(["/workspace/voice.mp3", "/outside/clip.wav", "/workspace/song.flac"]);
	});
});
