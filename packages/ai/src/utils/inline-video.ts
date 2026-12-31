import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Message, VideoReferenceContent } from "../types";
import { GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES, googleInlineVideoMimeType } from "../video-limits";

/**
 * Preserve full-width identity fields across JSONL round trips. On macOS APFS
 * `st_dev` changes across reboots (#5990), so Darwin binds birthtime instead.
 */
export function videoFileIdentity(
	stat: Pick<nodeFs.BigIntStats, "dev" | "ino" | "birthtimeNs" | "size" | "mtimeNs" | "ctimeNs">,
): string {
	if (process.platform === "darwin") {
		return `${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	}
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export interface InlineVideoPayload {
	mimeType: string;
	data: string;
}

/**
 * Re-read an attached video immediately before a provider request. The path is
 * opened without following a replacement symlink and every identity field is
 * checked before and after the bytes are read; any mismatch returns undefined so
 * the caller can fall back to sampled frames or a short text explanation.
 */
export async function readVerifiedInlineVideo(
	reference: VideoReferenceContent,
	options?: { signal?: AbortSignal; maxEncodedBytes?: number },
): Promise<InlineVideoPayload | undefined> {
	const { sourcePath, sourceIdentity } = reference;
	if (!sourceIdentity || !path.isAbsolute(sourcePath)) return undefined;
	const mimeType = googleInlineVideoMimeType(reference.mimeType);
	if (!mimeType) return undefined;
	if (options?.signal?.aborted) return undefined;
	const maxEncodedBytes = options?.maxEncodedBytes ?? GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES;
	let handle: fs.FileHandle | undefined;
	try {
		if ((await fs.realpath(sourcePath)) !== sourcePath) return undefined;
		const current = await fs.lstat(sourcePath, { bigint: true }).catch(() => undefined);
		if (!current?.isFile() || current.size === 0n || videoFileIdentity(current) !== sourceIdentity) {
			return undefined;
		}
		const { constants } = nodeFs;
		const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
		handle = await fs.open(sourcePath, constants.O_RDONLY | flags);
		const opened = await handle.stat({ bigint: true });
		if (
			!opened.isFile() ||
			opened.size === 0n ||
			opened.dev !== current.dev ||
			opened.ino !== current.ino ||
			videoFileIdentity(opened) !== sourceIdentity ||
			opened.size > BigInt(Number.MAX_SAFE_INTEGER)
		) {
			return undefined;
		}
		const size = Number(opened.size);
		if (4 * Math.ceil(size / 3) > maxEncodedBytes) return undefined;
		const readLimit = Math.min(size + 1, maxEncodedBytes);
		const buffer = Buffer.allocUnsafe(readLimit);
		let readBytes = 0;
		while (readBytes < readLimit) {
			const { bytesRead } = await handle.read(buffer, readBytes, readLimit - readBytes, readBytes);
			if (bytesRead === 0) break;
			readBytes += bytesRead;
		}
		const bytes = buffer.subarray(0, readBytes);
		if (bytes.length !== size || options?.signal?.aborted) return undefined;
		const afterHandle = await handle.stat({ bigint: true });
		if (
			!afterHandle.isFile() ||
			afterHandle.size !== opened.size ||
			videoFileIdentity(afterHandle) !== sourceIdentity
		) {
			return undefined;
		}
		const afterPath = await fs.lstat(sourcePath, { bigint: true }).catch(() => undefined);
		if (
			!afterPath?.isFile() ||
			afterPath.dev !== current.dev ||
			afterPath.ino !== current.ino ||
			videoFileIdentity(afterPath) !== sourceIdentity ||
			(await fs.realpath(sourcePath)) !== sourcePath
		) {
			return undefined;
		}
		return { mimeType, data: bytes.toString("base64") };
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

/** Collect unique video references from newest to oldest so recent videos claim inline budget first. */
export function collectInlineVideoReferences(messages: readonly Message[]): VideoReferenceContent[] {
	const seen = new Set<string>();
	const references: VideoReferenceContent[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		let candidates: readonly VideoReferenceContent[] = [];
		if (message?.role === "user") {
			candidates = message.videoReferences ?? [];
		} else if (
			message?.role === "toolResult" &&
			message.toolName === "read" &&
			!message.isError &&
			message.providerMetadata?.type === "video_file"
		) {
			const reference = message.providerMetadata.output?.reference;
			if (reference?.type === "video") candidates = [reference];
		}
		for (let candidateIndex = candidates.length - 1; candidateIndex >= 0; candidateIndex--) {
			const reference = candidates[candidateIndex];
			if (!reference || seen.has(reference.videoId)) continue;
			seen.add(reference.videoId);
			references.push(reference);
		}
	}
	return references;
}

/**
 * Select the newest verified inline videos that fit the whole serialized request
 * below the official Google 20 MB request limit. `measure` must serialize the exact
 * request body shape so base64, prompt, system instructions, tools, and history all
 * count. Older videos keep their sampled-frame or short-text fallback.
 */
export async function resolveInlineVideoPayloads(args: {
	messages: readonly Message[];
	limitBytes?: number;
	signal?: AbortSignal;
	measure: (selected: ReadonlyMap<string, InlineVideoPayload>) => number;
}): Promise<Map<string, InlineVideoPayload>> {
	const limitBytes = args.limitBytes ?? GOOGLE_INLINE_VIDEO_MAX_REQUEST_BYTES;
	const selected = new Map<string, InlineVideoPayload>();
	if (args.measure(selected) > limitBytes) return selected;
	for (const reference of collectInlineVideoReferences(args.messages)) {
		if (args.signal?.aborted) break;
		const payload = await readVerifiedInlineVideo(reference, {
			signal: args.signal,
			maxEncodedBytes: limitBytes,
		});
		if (!payload) continue;
		const trial = new Map(selected);
		trial.set(reference.videoId, payload);
		const size = args.measure(trial);
		if (size <= limitBytes) selected.set(reference.videoId, payload);
	}
	return selected;
}
