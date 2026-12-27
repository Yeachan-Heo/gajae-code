import { describe, expect, test } from "bun:test";
import { audioDurationSeconds } from "../src/utils/audio-duration";
import { finalizeVideoInput } from "../src/utils/openai-responses-video";

const ascii = (text: string) => Buffer.from(text, "ascii");
const concat = (...parts: Uint8Array[]) => Buffer.concat(parts);
const u16le = (value: number) => Uint8Array.of(value & 255, (value >>> 8) & 255);
const u32le = (value: number) =>
	Uint8Array.of(value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255);
const u32be = (value: number) =>
	Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

function wavChunk(id: string, body: Uint8Array, declaredSize = body.length): Uint8Array {
	return concat(ascii(id), u32le(declaredSize), body, body.length % 2 ? Uint8Array.of(0) : new Uint8Array());
}

type WavOptions = {
	format?: number;
	channels?: number;
	rate?: number;
	bits?: number;
	data?: Uint8Array;
	dataSize?: number;
	preceding?: Uint8Array[];
	blockAlign?: number;
	byteRate?: number;
	riffSize?: number;
};

function wavBytes(options: WavOptions = {}): Uint8Array {
	const format = options.format ?? 1;
	const channels = options.channels ?? 1;
	const rate = options.rate ?? 8000;
	const bits = options.bits ?? 16;
	const data = options.data ?? new Uint8Array();
	const blockAlign = options.blockAlign ?? channels * (bits / 8);
	const byteRate = options.byteRate ?? rate * blockAlign;
	const fmt = concat(u16le(format), u16le(channels), u32le(rate), u32le(byteRate), u16le(blockAlign), u16le(bits));
	const wave = concat(
		ascii("WAVE"),
		...(options.preceding ?? []),
		wavChunk("fmt ", fmt),
		wavChunk("data", data, options.dataSize ?? data.length),
	);
	return concat(ascii("RIFF"), u32le(options.riffSize ?? wave.length), wave);
}

function box(type: string, payload: Uint8Array, declaredSize = 8 + payload.length): Uint8Array {
	return concat(u32be(declaredSize), ascii(type), payload);
}

function mvhdBox(version: 0 | 1, timescale: number, duration: number | bigint): Uint8Array {
	const body = new Uint8Array(version === 0 ? 100 : 112);
	const view = new DataView(body.buffer);
	body[0] = version;
	if (version === 0) {
		view.setUint32(12, timescale);
		view.setUint32(16, duration as number);
	} else {
		view.setUint32(20, timescale);
		view.setBigUint64(24, BigInt(duration));
	}
	return box("mvhd", body);
}

function mp4(payload: Uint8Array[], mime = "audio/mp4"): string {
	const bytes = concat(box("ftyp", new Uint8Array(16)), box("moov", concat(...payload)));
	return dataUrl(mime, bytes);
}

describe("audioDurationSeconds", () => {
	test("replays raw M4A in stable steps, omitting oversized clips and keeping the newest", () => {
		const clip = (seconds: number) => ({ type: "input_audio", audio_url: mp4([mvhdBox(0, 1000, 1000 * seconds)]) });
		const clips = Array.from({ length: 14 }, () => clip(100));
		const source = { role: "user", content: [clip(1201), ...clips] };
		const first = finalizeVideoInput([source], false, { audio: true });
		const next = finalizeVideoInput([{ ...source, content: [...source.content, clip(10)] }], false, { audio: true });
		const parts = first[0]!.content;
		expect(parts.slice(0, 5).map(p => p.type)).toEqual(Array(5).fill("input_text"));
		expect(parts.slice(5)).toEqual(clips.slice(4));
		expect(next[0]!.content.slice(0, -1)).toEqual(parts);
		expect(next[0]!.content.at(-1)).toEqual(clip(10));
		expect(source.content[0]).toEqual(clip(1201));
	});
	test("derives PCM16 mono duration from the full data URL without decoding it all", () => {
		const pcm = new Uint8Array(6400);
		expect(audioDurationSeconds(dataUrl("audio/pcm", pcm))).toBeCloseTo(0.2, 10);
		expect(audioDurationSeconds(dataUrl("audio/pcm", pcm), 8000)).toBeCloseTo(0.4, 10);
		expect(audioDurationSeconds(dataUrl("audio/pcm", new Uint8Array(3)))).toBeUndefined();
		expect(audioDurationSeconds(dataUrl("audio/pcm", new Uint8Array(4)), 0)).toBeUndefined();
		expect(audioDurationSeconds(dataUrl("audio/pcm", new Uint8Array(4)), 8000.5)).toBeUndefined();
		expect(audioDurationSeconds("data:audio/pcm;base64,")).toBeUndefined();
	});

	test("parses RIFF WAV PCM and float, skipping leading chunks with odd padding", () => {
		const pcm = wavBytes({ rate: 16000, data: new Uint8Array(3200) });
		expect(audioDurationSeconds(dataUrl("audio/wav", pcm))).toBeCloseTo(0.1, 10);

		const list = wavChunk("LIST", ascii("INFO!"));
		const floatWav = wavBytes({
			format: 3,
			channels: 2,
			rate: 48000,
			bits: 32,
			preceding: [list],
			data: new Uint8Array(4800),
		});
		expect(audioDurationSeconds(dataUrl("audio/wav", floatWav))).toBeCloseTo(0.0125, 10);
	});

	test("handles streamed WAV data sizes using the full payload length", () => {
		for (const dataSize of [0, 0xffffffff]) {
			const wav = wavBytes({ rate: 16000, data: new Uint8Array(8000), dataSize });
			expect(audioDurationSeconds(dataUrl("audio/wav", wav))).toBeCloseTo(0.25, 10);
		}
		expect(audioDurationSeconds(dataUrl("audio/wav", wavBytes({ dataSize: 0 })))).toBeUndefined();
	});

	test("rejects malformed or unsupported WAV input", () => {
		const invalid = [
			wavBytes({ format: 2, data: new Uint8Array(16) }),
			wavBytes({ channels: 0, blockAlign: 2, data: new Uint8Array(16) }),
			wavBytes({ rate: 0, byteRate: 0, data: new Uint8Array(16) }),
			wavBytes({ bits: 12, blockAlign: 2, data: new Uint8Array(16) }),
			wavBytes({ format: 3, bits: 16, data: new Uint8Array(16) }),
			wavBytes({ data: new Uint8Array(16), blockAlign: 4 }),
			wavBytes({ data: new Uint8Array(16), byteRate: 123 }),
			wavBytes({ data: new Uint8Array(16), dataSize: 64 }),
			wavBytes({ data: new Uint8Array(16), riffSize: 0x1000 }),
			wavBytes({ preceding: [wavChunk("LIST", new Uint8Array(5000))], data: new Uint8Array(16) }),
			wavBytes({ data: new Uint8Array(16) }).slice(0, 20),
			ascii("not a wave file"),
		];
		for (const bytes of invalid) expect(audioDurationSeconds(dataUrl("audio/wav", bytes))).toBeUndefined();
	});

	test("reads fast-start MP4/M4A mvhd v0 and v1 durations", () => {
		const v0 = mp4([box("free", ascii("x")), mvhdBox(0, 1000, 2500)]);
		expect(audioDurationSeconds(v0)).toBeCloseTo(2.5, 10);

		const v1 = dataUrl(
			"audio/mp4",
			concat(
				box("ftyp", new Uint8Array(16)),
				box("moov", mvhdBox(1, 65536, 1n << 32n)),
				box("mdat", new Uint8Array(16)),
			),
		);
		expect(audioDurationSeconds(v1)).toBe(65536);
	});

	test("rejects non-fast-start, truncated, and invalid MP4 mvhd boxes", () => {
		const valid = mvhdBox(0, 1000, 2500);
		const version2 = new Uint8Array(100);
		version2[0] = 2;
		const invalid = [
			dataUrl("audio/mp4", concat(box("mdat", new Uint8Array(8)), box("moov", valid))),
			dataUrl("audio/mp4", box("moov", concat(box("free", new Uint8Array(5000)), valid))),
			mp4([box("mvhd", new Uint8Array(20))]),
			mp4([box("mvhd", new Uint8Array(100), 164)]),
			mp4([mvhdBox(0, 0, 2500)]),
			mp4([mvhdBox(0, 1000, 0)]),
			mp4([mvhdBox(0, 1000, 0xffffffff)]),
			mp4([box("mvhd", version2)]),
			dataUrl("audio/mp4", concat(box("ftyp", new Uint8Array(8)), box("moov", valid)).subarray(0, 30)),
		];
		for (const url of invalid) expect(audioDurationSeconds(url)).toBeUndefined();
		expect(audioDurationSeconds(dataUrl("audio/mp4", new Uint8Array(4)))).toBeUndefined();
	});

	test("rejects untrusted URLs, unsupported formats, and malformed base64", () => {
		const wav = wavBytes({ data: new Uint8Array(16) });
		const base64 = Buffer.from(wav).toString("base64");
		const invalid = [
			"https://example.com/audio.wav",
			`data:text/plain;base64,${base64}`,
			dataUrl("audio/mpeg", wav),
			`data:audio/wav,${base64}`,
			"data:audio/wav;base64,----",
			"data:audio/wav;base64,AAA",
			"data:audio/wav;base64,AAAA====",
			"data:image/png;base64,AAAA",
			"data:audio/wav;base64,AA=A",
		];
		for (const url of invalid) expect(audioDurationSeconds(url)).toBeUndefined();
	});
});
