/**
 * Verified local media input plumbing shared by video and audio decoders.
 *
 * Every ffprobe/ffmpeg child receives a verified inherited file descriptor (never the
 * attachment pathname) with protocol/format whitelists, cancellation, timeouts and
 * file identity checks before and after the decode.
 */
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { $which } from "@gajae-code/utils/which";
import { videoFileIdentity } from "./video";

// Extracted intervals must not inherit source tags such as a full transcript or location.
export const STRIP_METADATA_ARGS = ["-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1"] as const;

export class MediaDiagnostic extends Error {}

export interface VerifiedMediaSource {
	sourcePath: string;
	sourceIdentity?: string;
}

export interface MediaInput {
	arg: string;
	fd: number;
	size: number;
	windowsSource?: { file: string; sourceIdentity: string };
	signal?: AbortSignal;
}

export interface MediaDiagnosticMessages {
	cancelled: string;
	reattach: string;
	probeFailed: string;
	readFailed: string;
	timeout: string;
}

export interface MediaDecoderConfig {
	label: string;
	formats: { ffprobe: string; ffmpeg: string };
	messages: MediaDiagnosticMessages;
}

export async function verifiedMediaFileSize(
	file: string,
	sourceIdentity: string,
	handle: fs.FileHandle,
	allowEmpty = false,
): Promise<number | undefined> {
	if ((await fs.realpath(file)) !== file) return undefined;
	const current = await fs.lstat(file, { bigint: true }).catch(() => undefined);
	if (!current?.isFile() || (!allowEmpty && current.size === 0n) || videoFileIdentity(current) !== sourceIdentity) {
		return undefined;
	}
	// Compare devices only within this live snapshot, never across APFS boots.
	const opened = await handle.stat({ bigint: true });
	if (
		!opened.isFile() ||
		(!allowEmpty && opened.size === 0n) ||
		opened.dev !== current.dev ||
		opened.ino !== current.ino ||
		videoFileIdentity(opened) !== sourceIdentity ||
		opened.size > BigInt(Number.MAX_SAFE_INTEGER)
	) {
		return undefined;
	}
	return Number(opened.size);
}

/** Open a canonical attachment without following a replacement symlink and run `run`
 * only while the file identity matches the attachment captured before. */
export async function withVerifiedMediaFile<T>(
	source: VerifiedMediaSource,
	signal: AbortSignal | undefined,
	messages: MediaDiagnosticMessages,
	run: (input: MediaInput, handle: fs.FileHandle) => Promise<T>,
	settings?: { allowEmpty?: boolean },
): Promise<T> {
	if (signal?.aborted) throw new MediaDiagnostic(messages.cancelled);
	const file = source.sourcePath;
	const sourceIdentity = source.sourceIdentity;
	const allowEmpty = settings?.allowEmpty ?? false;
	let opened = false;
	try {
		// Attachments already store canonical paths. Do not follow a replacement symlink.
		if (!sourceIdentity || !path.isAbsolute(file) || (await fs.realpath(file)) !== file) {
			throw new MediaDiagnostic(messages.reattach);
		}
		const { constants } = nodeFs;
		const flags = process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
		await using handle = await fs.open(file, constants.O_RDONLY | flags);
		opened = true;
		const size = await verifiedMediaFileSize(file, sourceIdentity, handle, allowEmpty).catch(() => undefined);
		if (size === undefined) throw new MediaDiagnostic(messages.reattach);
		const windowsSource = process.platform === "win32" ? { file, sourceIdentity } : undefined;
		const arg = windowsSource ? "fd:" : process.platform === "linux" ? "/proc/self/fd/0" : "/dev/fd/0";
		const input: MediaInput = { arg, fd: handle.fd, size, windowsSource, signal };
		const output = await run(input, handle);
		// Discard media if a writer modified the file during the decode.
		const after = await verifiedMediaFileSize(file, sourceIdentity, handle, allowEmpty).catch(() => undefined);
		if (after === undefined) throw new MediaDiagnostic(messages.reattach);
		if (signal?.aborted) throw new MediaDiagnostic(messages.cancelled);
		return output;
	} catch (error) {
		if (signal?.aborted) throw new MediaDiagnostic(messages.cancelled);
		if (error instanceof MediaDiagnostic) throw error;
		throw new MediaDiagnostic(opened ? messages.probeFailed : messages.reattach);
	}
}

/** Consume stdout with backpressure. On cancellation, timeout or overflow, reap the
 * decoder before closing its file descriptor or removing temporary output. */
export async function decodeMedia(
	input: MediaInput,
	name: "ffprobe" | "ffmpeg",
	args: string[],
	consume: (chunk: Uint8Array) => void,
	config: MediaDecoderConfig,
): Promise<void> {
	const { signal } = input;
	const { messages, formats, label } = config;
	if (signal?.aborted) throw new MediaDiagnostic(messages.cancelled);
	const binary = $which(name);
	if (!binary) throw new MediaDiagnostic(`${label} reading requires ${name} on PATH.`);
	const failure = name === "ffprobe" ? messages.probeFailed : messages.readFailed;
	// Windows has no /dev/fd. FFmpeg's seekable fd: consumes the inherited file
	// offset, so give each process its own verified handle, never the pathname.
	const source = input.windowsSource;
	await using handle = source ? await fs.open(source.file, "r") : undefined;
	if (source && handle) {
		const size = await verifiedMediaFileSize(source.file, source.sourceIdentity, handle, false).catch(
			() => undefined,
		);
		if (size === undefined) throw new MediaDiagnostic(messages.reattach);
	}
	if (signal?.aborted) throw new MediaDiagnostic(messages.cancelled);
	const formatWhitelist = name === "ffprobe" ? formats.ffprobe : formats.ffmpeg;
	const options = ["-protocol_whitelist", source ? "fd" : "file", "-format_whitelist", formatWhitelist];
	const child = Bun.spawn([binary, "-v", "error", ...options, ...args], {
		env: projectSafeSpawnEnv(),
		stdin: handle?.fd ?? input.fd,
		stdout: "pipe",
		stderr: "ignore",
	});
	const stop = () => {
		if (child.exitCode === null) child.kill("SIGKILL");
	};
	let timedOut = false;
	const timer = setTimeout(
		() => {
			timedOut = true;
			stop();
		},
		name === "ffprobe" ? 15_000 : 120_000,
	);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		for await (const chunk of child.stdout) consume(chunk);
		if ((await child.exited) !== 0) throw new MediaDiagnostic(failure);
	} catch (error) {
		stop();
		await child.exited;
		if (timedOut) throw new MediaDiagnostic(messages.timeout);
		throw error instanceof MediaDiagnostic ? error : new MediaDiagnostic(failure);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}
