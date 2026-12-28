import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import {
	audioFilePathsFromList,
	formatPastedAudioMention,
	isPastedVideo,
	parsePastedAudioPaths,
	pastedMediaKind,
} from "../src/utils/pasted-audio-path";

const CWD = "/workspace";

describe("parsePastedAudioPaths", () => {
	it("parses a single pasted audio path without reading the filesystem", () => {
		expect(parsePastedAudioPaths("/workspace/missing.wav\n", { cwd: CWD })).toEqual({
			kind: "paths",
			paths: ["/workspace/missing.wav"],
			access: "literal",
		});
	});

	it("parses quoted drag paths with spaces and multiple audio files", () => {
		expect(parsePastedAudioPaths("'/workspace/recordings/first take.wav' /workspace/clip.mp3", { cwd: CWD })).toEqual(
			{
				kind: "paths",
				paths: ["/workspace/recordings/first take.wav", "/workspace/clip.mp3"],
				access: "confirm",
			},
		);
	});

	it("parses every supported video extension without reading the filesystem", () => {
		for (const extension of ["mp4", "mov", "mkv", "m4v", "avi", "wmv", "MP4"]) {
			const filePath = `/workspace/missing.${extension}`;
			expect(parsePastedAudioPaths(filePath, { cwd: CWD })).toEqual({
				kind: "paths",
				paths: [filePath],
				access: "literal",
			});
		}
	});

	it("only treats a single workspace clipboard temp file as automatic", () => {
		const cwd = path.join(os.tmpdir(), "gjc-paste-test");
		for (const ext of ["wav", "mp4", "webm"]) {
			const name = `clipboard-2026-12-29-123456-abc-123.${ext}`;
			const file = path.join(cwd, name);
			expect(parsePastedAudioPaths(`"${file}"`, { cwd })?.access).toBe("clipboard-temp");
			expect(parsePastedAudioPaths(`"${file}" "${file}"`, { cwd })?.access).toBe("confirm");
			expect(parsePastedAudioPaths(`"${file}"`, { cwd: path.join(cwd, "elsewhere") })?.access).toBe("literal");
			expect(parsePastedAudioPaths(`.ovis/mixed-20261228-154938-a90a57fd.${ext}`, { cwd })?.access).toBe("literal");
		}
	});

	it("parses quoted mixed audio and video paths with spaces", () => {
		expect(
			parsePastedAudioPaths("'/workspace/recordings/first take.mp4' /workspace/clip.mov", { cwd: CWD })?.paths,
		).toEqual(["/workspace/recordings/first take.mp4", "/workspace/clip.mov"]);
	});

	it("decodes file URLs and escaped spaces", () => {
		expect(parsePastedAudioPaths("file:///workspace/take.wav", { cwd: CWD })?.paths).toEqual(["/workspace/take.wav"]);
		expect(parsePastedAudioPaths("file:///workspace/take%20clip.mp4", { cwd: CWD })?.paths).toEqual([
			"/workspace/take clip.mp4",
		]);
		expect(parsePastedAudioPaths(String.raw`/workspace/a\ b.wav`, { cwd: CWD })?.paths).toEqual([
			"/workspace/a b.wav",
		]);
		expect(parsePastedAudioPaths(String.raw`/workspace/a\ b.mov`, { cwd: CWD })?.paths).toEqual([
			"/workspace/a b.mov",
		]);
	});

	it("leaves drive-letter and UNC Windows audio and video paths literal on POSIX", () => {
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
			String.raw`C:\Users\sam\clip.mp4`,
			"C:/Users/sam/clip.mp4",
			String.raw`\\server\share\clip.mp4`,
			"//server/share/clip.mp4",
			"/workspace/clip.mp4 C:\\Users\\sam\\clip.mp4",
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
		expect(parsePastedAudioPaths('"/mnt/My Videos/first take.mp4"', { cwd: CWD, platform: "linux" })?.paths).toEqual([
			"/mnt/My Videos/first take.mp4",
		]);
		expect(
			parsePastedAudioPaths(String.raw`C:\Work\clips\take.mp3`, { cwd: "C:\\Work", platform: "win32" })?.paths,
		).toEqual([String.raw`C:\Work\clips\take.mp3`]);
		expect(
			parsePastedAudioPaths(String.raw`C:\Work\clips\take.mp4`, { cwd: "C:\\Work", platform: "win32" })?.paths,
		).toEqual([String.raw`C:\Work\clips\take.mp4`]);
	});

	it("leaves non-media and mixed pastes to literal text", () => {
		expect(parsePastedAudioPaths("/workspace/photo.png", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("/workspace/notes.txt", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("https://example.com/voice.mp3", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("https://example.com/clip.mp4", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("plain words", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("/workspace/voice.mp3 /workspace/photo.png", { cwd: CWD })).toBeUndefined();
		expect(parsePastedAudioPaths("/workspace/clip.mp4 /workspace/photo.png", { cwd: CWD })).toBeUndefined();
	});

	it("rejects video paths beyond the existing pasted media count limit", () => {
		const paths = Array.from({ length: 17 }, (_, index) => `/workspace/clip-${index}.mp4`).join(" ");
		expect(parsePastedAudioPaths(paths, { cwd: CWD })).toBeUndefined();
	});
});

describe("formatPastedAudioMention", () => {
	it("converts a workspace-local exact audio or video path to an @relative token", () => {
		expect(formatPastedAudioMention("recordings/voice.mp3", { cwd: CWD })).toBe("@recordings/voice.mp3");
		expect(formatPastedAudioMention("/workspace/voice.wav", { cwd: CWD })).toBe("@voice.wav");
		expect(formatPastedAudioMention("clips/take.mp4", { cwd: CWD })).toBe("@clips/take.mp4");
		expect(formatPastedAudioMention("/workspace/take.mov", { cwd: CWD })).toBe("@take.mov");
	});

	it("quotes relative paths containing whitespace or mention-boundary punctuation", () => {
		expect(formatPastedAudioMention("/workspace/recordings/first take.wav", { cwd: CWD })).toBe(
			'@"recordings/first take.wav"',
		);
		expect(formatPastedAudioMention("/workspace/(take).mp3", { cwd: CWD })).toBe('@"(take).mp3"');
		expect(formatPastedAudioMention("/workspace/recordings/first take.mp4", { cwd: CWD })).toBe(
			'@"recordings/first take.mp4"',
		);
	});

	it("falls back for paths outside the workspace", () => {
		expect(formatPastedAudioMention("/outside/voice.mp3", { cwd: CWD })).toBeUndefined();
		expect(formatPastedAudioMention("../outside.wav", { cwd: CWD })).toBeUndefined();
		expect(formatPastedAudioMention("/outside/clip.mp4", { cwd: CWD })).toBeUndefined();
		expect(formatPastedAudioMention("../outside.mov", { cwd: CWD })).toBeUndefined();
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
			"clip@home.mp4",
			"clip\nline.mov",
			"clip\u001b[31mred.mp4",
		]) {
			expect(formatPastedAudioMention(`/workspace/${name}`, { cwd: CWD })).toBeUndefined();
		}
	});

	it("rejects non-media paths", () => {
		expect(formatPastedAudioMention("/workspace/photo.png", { cwd: CWD })).toBeUndefined();
	});

	it("rejects Windows drive and UNC paths on POSIX", () => {
		expect(formatPastedAudioMention("C:/Users/sam/voice.wav", { cwd: CWD, platform: "linux" })).toBeUndefined();
		expect(formatPastedAudioMention("C:voice.wav", { cwd: CWD, platform: "linux" })).toBeUndefined();
		expect(formatPastedAudioMention("C:/Users/sam/clip.mp4", { cwd: CWD, platform: "linux" })).toBeUndefined();
		expect(
			formatPastedAudioMention(String.raw`\\server\share\voice.wav`, { cwd: CWD, platform: "linux" }),
		).toBeUndefined();
		expect(
			formatPastedAudioMention(String.raw`\\server\share\clip.mp4`, { cwd: CWD, platform: "linux" }),
		).toBeUndefined();
	});

	it("normalizes Windows separators and rejects other drives", () => {
		expect(formatPastedAudioMention("C:\\Work\\clips\\take one.mp3", { cwd: "C:\\Work", platform: "win32" })).toBe(
			'@"clips/take one.mp3"',
		);
		expect(formatPastedAudioMention("C:\\Work\\clips\\take one.mp4", { cwd: "C:\\Work", platform: "win32" })).toBe(
			'@"clips/take one.mp4"',
		);
		expect(
			formatPastedAudioMention("D:\\elsewhere\\take.mp3", { cwd: "C:\\Work", platform: "win32" }),
		).toBeUndefined();
	});
});

describe("media path classification", () => {
	it("classifies audio, video, and ambiguous WebM extensions", () => {
		expect(pastedMediaKind("/workspace/voice.wav")).toBe("audio");
		expect(pastedMediaKind("/workspace/clip.mp4")).toBe("video");
		expect(pastedMediaKind("/workspace/clip.WMV")).toBe("video");
		expect(pastedMediaKind("/workspace/take.WEBM")).toBe("webm");
		expect(pastedMediaKind("/workspace/photo.png")).toBeUndefined();
		expect(isPastedVideo("/workspace/take.webm")).toBe(true);
		expect(isPastedVideo("/workspace/clip.mkv")).toBe(true);
		expect(isPastedVideo("/workspace/voice.wav")).toBe(false);
	});
});

describe("audioFilePathsFromList", () => {
	it("filters Finder file paths to absolute audio and video files only", () => {
		expect(
			audioFilePathsFromList([
				"/workspace/voice.mp3",
				"/outside/clip.wav",
				"relative.mp3",
				"/workspace/photo.png",
				"/workspace/song.flac",
				"/workspace/clip.mp4",
				"/outside/take.WEBM",
				"relative.mov",
				"/workspace/take.mkv",
				"/workspace/notes.txt",
			]),
		).toEqual([
			"/workspace/voice.mp3",
			"/outside/clip.wav",
			"/workspace/song.flac",
			"/workspace/clip.mp4",
			"/outside/take.WEBM",
			"/workspace/take.mkv",
		]);
	});
});
