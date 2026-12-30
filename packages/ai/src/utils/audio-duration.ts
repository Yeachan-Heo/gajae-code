interface WavFormat {
	codec: string;
	sampleRate: number;
	channels: number;
	audioFormat: number;
	bitsPerSample: number;
}

export interface WavInfo extends WavFormat {
	duration: number;
	dataOffset: number;
	dataSize: number;
}

/** A prefix suffices to estimate duration, but callers sending unprobed files must
 * validate the entire RIFF layout. Only replay accepts streamed size markers. */
export function parseWav(bytes: Uint8Array, fileSize = bytes.byteLength, replay = false): WavInfo | undefined {
	if (bytes.length < 12) return;
	const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") return;
	const riffSize = b.readUInt32LE(4);
	if (riffSize + 8 !== fileSize && !(replay && (riffSize === 0 || riffSize === 0xffffffff))) return;
	let format: WavFormat | undefined;
	let result: WavInfo | undefined;
	let offset = 12;
	while (offset + 8 <= b.length) {
		const tag = b.toString("latin1", offset, offset + 4);
		const body = offset + 8;
		let size = b.readUInt32LE(offset + 4);
		if (replay && tag === "data" && (size === 0 || size === 0xffffffff)) size = fileSize - body;
		offset = body + size + (size & 1);
		if (offset > fileSize) return;
		if (tag === "fmt ") {
			if (format || size < 16 || body + 16 > b.length) return;
			const audioFormat = b.readUInt16LE(body);
			const channels = b.readUInt16LE(body + 2);
			const sampleRate = b.readUInt32LE(body + 4);
			const bitsPerSample = b.readUInt16LE(body + 14);
			if (!channels || !sampleRate || ![8, 16, 24, 32].includes(bitsPerSample)) return;
			if (audioFormat !== 1 && !(audioFormat === 3 && bitsPerSample === 32)) return;
			const stride = channels * (bitsPerSample / 8);
			if (b.readUInt16LE(body + 12) !== stride || b.readUInt32LE(body + 8) !== sampleRate * stride) return;
			const codec = audioFormat === 3 ? "pcm_f32le" : bitsPerSample === 8 ? "pcm_u8" : `pcm_s${bitsPerSample}le`;
			format = { audioFormat, channels, sampleRate, bitsPerSample, codec };
		} else if (tag === "data") {
			if (!format || result || !size) return;
			const stride = format.channels * (format.bitsPerSample / 8);
			if (size % stride) return;
			result = { ...format, dataOffset: body, dataSize: size, duration: size / (stride * format.sampleRate) };
		}
	}
	if (b.length === fileSize && offset !== fileSize) return;
	return result;
}

/** Read a fast-start M4A movie header. Never scan media data for box-like strings. */
function movieDuration(b: Buffer, fileSize: number): number | undefined {
	let offset = 0;
	let limit = fileSize;
	let inMovie = false;
	while (offset + 8 <= Math.min(limit, b.length)) {
		const size = b.readUInt32BE(offset);
		const tag = b.toString("latin1", offset + 4, offset + 8);
		const end = offset + size;
		if (size < 8 || end > limit || tag === "mdat") return;
		if (!inMovie && tag === "moov") {
			inMovie = true;
			limit = end;
			offset += 8;
			continue;
		}
		if (inMovie && tag === "mvhd") {
			const version = b[offset + 8];
			if (version !== 0 && version !== 1) return;
			if (size < (version ? 120 : 108) || offset + (version ? 40 : 28) > b.length) return;
			const scale = b.readUInt32BE(offset + (version ? 28 : 20));
			const ticks = version ? Number(b.readBigUInt64BE(offset + 32)) : b.readUInt32BE(offset + 24);
			if (!scale || !ticks || !Number.isSafeInteger(ticks) || (!version && ticks === 0xffffffff)) return;
			return ticks / scale;
		}
		offset = end;
	}
}

/** Estimate raw replay duration without decoding the whole container. */
export function audioDurationSeconds(url: string, pcmRate = 16_000): number | undefined {
	const mime = /^data:audio\/(wav|mp4|pcm);base64,/.exec(url);
	if (!mime) return;
	const data = url.slice(mime[0].length);
	if (!data.length || data.length % 4) return;
	const total = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
	if (mime[1] === "pcm") {
		if (total % 2 || !Number.isSafeInteger(pcmRate) || pcmRate < 8000 || pcmRate > 48000) return;
		return total / (2 * pcmRate);
	}
	const prefix = Buffer.from(data.slice(0, 4096), "base64");
	return mime[1] === "wav" ? parseWav(prefix, total, true)?.duration : movieDuration(prefix, total);
}
