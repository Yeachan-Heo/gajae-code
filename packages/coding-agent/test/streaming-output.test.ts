import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES } from "../src/secrets/plain-secrets";
import {
	activePlainSecretContextBytes,
	formatHeadTruncationNotice,
	formatMiddleElisionMarker,
	formatTailTruncationNotice,
	MAX_PENDING_ARTIFACT_OPERATIONS,
	OutputSink,
	runWithOutputRedaction,
	TailBuffer,
	truncateContent,
	truncateHead,
	truncateHeadBytes,
	truncateHeadBytesWithSecretAwareness,
	truncateLine,
	truncateMiddle,
	truncateMiddleWindows,
	truncateTail,
	truncateTailBytes,
	truncateTailBytesWithSecretAwareness,
} from "../src/session/streaming-output";
import { formatOutputNotice, outputMeta } from "../src/tools/output-meta";

const createdTempDirs: string[] = [];
const originalForceProtocol = Bun.env.PI_FORCE_IMAGE_PROTOCOL;
const originalAllowPassthrough = Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;

async function createTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "streaming-output-test-"));
	createdTempDirs.push(dir);
	return dir;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

afterEach(async () => {
	for (const dir of createdTempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
	if (originalForceProtocol === undefined) delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
	else Bun.env.PI_FORCE_IMAGE_PROTOCOL = originalForceProtocol;
	if (originalAllowPassthrough === undefined) delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
	else Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = originalAllowPassthrough;
});

describe("OutputSink lossless chunk throttling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	test("coalesces every fragment in order and delivers on the deadline while the producer stays open", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 50,
			onChunk: chunk => chunks.push(chunk),
		});
		sink.push("first-");
		vi.advanceTimersByTime(10);
		sink.push("second-");
		vi.advanceTimersByTime(10);
		sink.push("😀third");
		expect(chunks).toEqual(["first-"]);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(29);
		expect(chunks).toEqual(["first-"]);
		vi.advanceTimersByTime(1);
		expect(chunks).toEqual(["first-", "second-😀third"]);
		expect(vi.getTimerCount()).toBe(0);

		// Output arrived before dump, and the same producer can keep writing.
		sink.push("-fourth");
		vi.advanceTimersByTime(50);
		expect(chunks).toEqual(["first-", "second-😀third", "-fourth"]);
		expect((await sink.dump()).output).toBe(chunks.join(""));
	});

	test("dump flushes pending output once, cancels its timer, and preserves cumulative pushes", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 50,
			onChunk: chunk => chunks.push(chunk),
		});
		sink.push("first");
		sink.push("second");
		expect(vi.getTimerCount()).toBe(1);
		expect((await sink.dump()).output).toBe("firstsecond");
		expect(chunks).toEqual(["first", "second"]);
		expect(vi.getTimerCount()).toBe(0);
		await sink.dump();
		vi.advanceTimersByTime(100);
		expect(chunks).toEqual(["first", "second"]);

		sink.push("third");
		expect((await sink.dump()).output).toBe("firstsecondthird");
		expect(chunks).toEqual(["first", "second", "third"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("an overdue producer push flushes older pending fragments before the new fragment", async () => {
		let now = 0;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			const chunks: string[] = [];
			const sink = new OutputSink({
				coalesceSanitize: false,
				chunkThrottleMs: 50,
				onChunk: chunk => chunks.push(chunk),
			});
			sink.push("first");
			now = 10;
			sink.push("second");
			expect(chunks).toEqual(["first"]);
			expect(vi.getTimerCount()).toBe(1);
			// Simulate synchronous producer work holding the event loop past the deadline.
			now = 55;
			sink.push("third");
			expect(chunks).toEqual(["first", "secondthird"]);
			expect(vi.getTimerCount()).toBe(0);
			expect((await sink.dump()).output).toBe("firstsecondthird");
		} finally {
			clock.mockRestore();
		}
	});

	test("replace changes only retention, not the already accepted live stream", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 50,
			onChunk: chunk => chunks.push(chunk),
		});
		sink.push("first");
		sink.push("second");
		sink.replace("minimized");
		expect((await sink.dump()).output).toBe("minimized");
		expect(chunks).toEqual(["first", "second"]);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(100);
		expect(chunks).toEqual(["first", "second"]);
	});

	test("zero throttle delivers each sanitized chunk immediately without a timer", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 0,
			onChunk: chunk => chunks.push(chunk),
		});
		sink.push("\x1b[31mred\x1b[0m");
		expect(chunks).toEqual(["red"]);
		sink.push("\x00");
		sink.push("blue");
		expect(chunks).toEqual(["red", "", "blue"]);
		expect(vi.getTimerCount()).toBe(0);
		expect((await sink.dump()).output).toBe("redblue");
		expect(chunks).toEqual(["red", "", "blue"]);
	});

	test("pressure flushes a bounded batch without dropping or reordering high-volume output", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 50,
			spillThreshold: 32,
			onChunk: chunk => chunks.push(chunk),
		});
		sink.push("start");
		const fragment = "0123456789abcdef";
		for (let i = 0; i < 8192; i++) sink.push(fragment);
		const batch = fragment.repeat(4096);
		expect(chunks).toEqual(["start", batch, batch]);
		expect(vi.getTimerCount()).toBe(0);
		sink.push("tail");
		expect(vi.getTimerCount()).toBe(1);
		const summary = await sink.dump();
		expect(chunks.join("")).toBe(`start${batch}${batch}tail`);
		expect(summary.output).toBe(`${fragment.repeat(2).slice(4)}tail`);
		expect(summary.totalBytes).toBe(5 + batch.length * 2 + 4);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("throttling leaves raw callbacks, retention, column caps, and raw artifacts unchanged", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "throttled.log");
		const referencePath = path.join(dir, "reference.log");
		const chunks: string[] = [];
		const rawChunks: string[] = [];
		const options = { coalesceSanitize: false, spillThreshold: 7, headBytes: 6, maxColumns: 8 };
		const reference = new OutputSink({ ...options, artifactPath: referencePath, artifactId: "raw" });
		const sink = new OutputSink({
			...options,
			artifactPath,
			artifactId: "raw",
			chunkThrottleMs: 50,
			onChunk: chunk => chunks.push(chunk),
			onRawChunk: chunk => rawChunks.push(chunk),
		});
		const source = ["head\n", "\x1b[31mABCDEFGHIJKLMN\x1b[0m\x00\n", "tail"];
		for (const chunk of source) {
			await reference.push(chunk);
			await sink.push(chunk);
		}
		expect(rawChunks).toEqual(["head\n", "ABCDEFGHIJKLMN\n", "tail"]);
		expect(chunks).toEqual(["head\n"]);
		const summary = await sink.dump();
		expect(summary).toEqual(await reference.dump());
		expect(chunks.join("")).toBe(rawChunks.join(""));
		expect(await Bun.file(artifactPath).text()).toBe(source.join(""));
		expect(await Bun.file(referencePath).text()).toBe(source.join(""));
		expect(vi.getTimerCount()).toBe(0);
	});

	test("timer callback failures are sticky, reject later operations, and still finalize artifacts", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "callback-failed.log");
		const failure = new Error("live transport failed");
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			artifactPath,
			spillThreshold: 2,
			chunkThrottleMs: 50,
			onChunk: chunk => {
				chunks.push(chunk);
				if (chunks.length === 2) throw failure;
			},
		});
		await sink.push("first");
		await sink.push("second");
		vi.advanceTimersByTime(50);
		expect(chunks).toEqual(["first", "second"]);
		expect(vi.getTimerCount()).toBe(0);
		expect(() => sink.push("rejected")).toThrow(failure);
		expect(() => sink.replace("replacement")).toThrow(failure);
		await expect(sink.dump()).rejects.toBe(failure);
		expect(await Bun.file(artifactPath).text()).toBe("firstsecond");
		await expect(sink.dump()).rejects.toBe(failure);
		vi.advanceTimersByTime(100);
		expect(chunks).toEqual(["first", "second"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("dump-time callback failure rejects only after managed artifact publication", async () => {
		const failure = new Error("final live delivery failed");
		const published: string[] = [];
		const chunks: string[] = [];
		const sink = new OutputSink({
			coalesceSanitize: false,
			spillThreshold: 2,
			chunkThrottleMs: 50,
			onChunk: chunk => {
				chunks.push(chunk);
				if (chunks.length === 2) throw failure;
			},
			artifactPublisher: async content => {
				published.push(content);
				return { status: "published", artifactId: "failed-live-output" };
			},
		});
		sink.push("first");
		sink.push("second");
		await expect(sink.dump()).rejects.toBe(failure);
		expect(published).toEqual(["firstsecond"]);
		expect(chunks).toEqual(["first", "second"]);
		expect(vi.getTimerCount()).toBe(0);
		await expect(sink.dump()).rejects.toBe(failure);
		expect(published).toEqual(["firstsecond"]);
	});

	test("immediate callback failures still propagate and cannot turn into a successful dump", async () => {
		const failure = new Error("immediate delivery failed");
		const sink = new OutputSink({
			coalesceSanitize: false,
			chunkThrottleMs: 0,
			onChunk: () => {
				throw failure;
			},
		});
		expect(() => sink.push("accepted")).toThrow(failure);
		await expect(sink.dump()).rejects.toBe(failure);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("truncateTailBytes", () => {
	test("returns source when already under limit", () => {
		const text = "hello";
		expect(truncateTailBytes(text, 10)).toEqual({ text: "hello", bytes: 5 });
	});

	test("truncates from end without breaking UTF-8 boundaries", () => {
		const text = "a😀b";
		const result = truncateTailBytes(text, 4);
		expect(result).toEqual({ text: "b", bytes: 1 });
		expect(result.text).not.toContain("\uFFFD");
	});

	test("accepts Uint8Array input", () => {
		const bytes = new TextEncoder().encode("abc😀");
		const result = truncateTailBytes(bytes, 4);
		expect(result.text).toBe("😀");
		expect(result.bytes).toBe(4);
	});
});

describe("truncateHeadBytes", () => {
	test("returns source when already under limit", () => {
		const text = "hello";
		expect(truncateHeadBytes(text, 10)).toEqual({ text: "hello", bytes: 5 });
	});

	test("truncates from start without breaking UTF-8 boundaries", () => {
		const text = "a😀b";
		const result = truncateHeadBytes(text, 2);
		expect(result).toEqual({ text: "a", bytes: 1 });
		expect(result.text).not.toContain("\uFFFD");
	});

	test("returns empty when maxBytes is zero", () => {
		const result = truncateHeadBytes("abc", 0);
		expect(result).toEqual({ text: "", bytes: 0 });
	});
});

describe("truncateHead", () => {
	test("returns unmodified content when within limits", () => {
		const content = "a\nb";
		const result = truncateHead(content, { maxLines: 10, maxBytes: 20 });
		expect(result.truncated).toBeUndefined();
		expect(result.content).toBe(content);
		expect(result.truncatedBy).toBeUndefined();
	});

	test("handles first line exceeding byte limit", () => {
		const result = truncateHead("abcdef\nnext", { maxBytes: 3, maxLines: 10 });
		expect(result.content).toBe("");
		expect(result.truncated).toBe(true);
		expect(result.truncatedBy).toBe("bytes");
		expect(result.firstLineExceedsLimit).toBe(true);
	});

	test("includes first line when text fits exact byte budget", () => {
		const result = truncateHead("abc\nx", { maxBytes: 3, maxLines: 10 });
		expect(result.content).toBe("abc");
		expect(result.truncated).toBe(true);
		expect(result.truncatedBy).toBe("bytes");
		expect(result.firstLineExceedsLimit).toBe(false);
		expect(result.outputBytes).toBe(byteLength("abc"));
	});
	test("truncates by line count", () => {
		const result = truncateHead("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 });
		expect(result.content).toBe("l1\nl2");
		expect(result.truncatedBy).toBe("lines");
		expect(result.outputLines).toBe(2);
	});

	test("truncates by byte budget using complete lines", () => {
		const result = truncateHead("12345\nabc\nz", { maxLines: 10, maxBytes: 7 });
		expect(result.content).toBe("12345");
		expect(result.truncatedBy).toBe("bytes");
		expect(result.lastLinePartial).toBe(false);
		expect(result.outputBytes).toBe(byteLength("12345"));
	});
});

describe("truncateTail", () => {
	test("returns unmodified content when within limits", () => {
		const content = "a\nb";
		const result = truncateTail(content, { maxLines: 10, maxBytes: 20 });
		expect(result.truncated).toBeUndefined();
		expect(result.content).toBe(content);
		expect(result.truncatedBy).toBeUndefined();
	});

	test("truncates by line count", () => {
		const result = truncateTail("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 });
		expect(result.content).toBe("l2\nl3");
		expect(result.truncatedBy).toBe("lines");
		expect(result.outputLines).toBe(2);
	});

	test("truncates by byte budget while preserving line boundaries", () => {
		const result = truncateTail("aaa\nbbbb\ncc", { maxLines: 10, maxBytes: 6 });
		expect(result.content).toBe("cc");
		expect(result.truncatedBy).toBe("bytes");
		expect(result.lastLinePartial).toBe(false);
	});

	test("returns partial single line when last line exceeds byte limit", () => {
		const result = truncateTail("abcdefghij", { maxLines: 10, maxBytes: 4 });
		expect(result.content).toBe("ghij");
		expect(result.truncatedBy).toBe("bytes");
		expect(result.lastLinePartial).toBe(true);
	});
});

describe("truncateLine", () => {
	test("does not truncate short lines", () => {
		expect(truncateLine("hello", 10)).toEqual({ text: "hello", wasTruncated: false });
	});

	test("truncates long lines with ellipsis", () => {
		expect(truncateLine("abcdefgh", 5)).toEqual({ text: "abcde…", wasTruncated: true });
	});
});

describe("TailBuffer", () => {
	test("keeps trailing bytes under budget", () => {
		const tail = new TailBuffer(5);
		tail.append("abc");
		tail.append("def");
		expect(tail.text()).toBe("bcdef");
		expect(tail.bytes()).toBe(5);
	});

	test("handles multibyte data and empty appends", () => {
		const tail = new TailBuffer(4);
		tail.append("");
		tail.append("😀");
		tail.append("x");
		expect(tail.text()).toBe("x");
		expect(tail.bytes()).toBe(1);
	});
});

describe("OutputSink", () => {
	test("tracks totals and adds notice in dump", async () => {
		const sink = new OutputSink();
		await sink.push("hello\nworld");
		const dumped = await sink.dump("notice");

		expect(dumped.output).toBe("[notice]\nhello\nworld");
		expect(dumped.truncated).toBe(false);
		expect(dumped.totalLines).toBe(2);
		expect(dumped.totalBytes).toBe(byteLength("hello\nworld"));
		expect(dumped.outputLines).toBe(2);
		expect(dumped.outputBytes).toBe(byteLength("hello\nworld"));
	});

	test("counts lines correctly when chunks contain no newlines", async () => {
		const sink = new OutputSink();
		await sink.push("abc");
		await sink.push("def");
		const dumped = await sink.dump();

		expect(dumped.totalLines).toBe(1);
		expect(dumped.outputLines).toBe(1);
	});

	test("counts all newline boundaries across chunk splits", async () => {
		const sink = new OutputSink();
		await sink.push("a\n");
		await sink.push("b\n\n");
		await sink.push("c");
		const dumped = await sink.dump();

		expect(dumped.output).toBe("a\nb\n\nc");
		expect(dumped.totalLines).toBe(4);
		expect(dumped.outputLines).toBe(4);
	});
	test("invokes onChunk callback with sanitized text", async () => {
		const chunks: string[] = [];
		const sink = new OutputSink({ onChunk: chunk => chunks.push(chunk) });
		await sink.push("abc");
		await sink.push("def");
		expect(chunks).toEqual(["abc", "def"]);
	});

	test("preserves SIXEL chunks when passthrough gates are enabled", async () => {
		const sixel = "\x1bPqabc\x1b\\";
		Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
		Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";
		const chunks: string[] = [];
		const sink = new OutputSink({ onChunk: chunk => chunks.push(chunk) });
		await sink.push(`before\n${sixel}\nafter`);
		const dumped = await sink.dump();
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toContain(sixel);
		expect(dumped.output).toContain(sixel);
	});

	test("strips SIXEL chunks when passthrough gates are disabled", async () => {
		const sixel = "\x1bPqabc\x1b\\";
		delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
		delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
		const sink = new OutputSink();
		await sink.push(sixel);
		const dumped = await sink.dump();
		expect(dumped.output).not.toContain("\x1bPq");
		expect(dumped.output).toBe("");
	});

	test("truncates in-memory output when spill threshold is exceeded", async () => {
		const sink = new OutputSink({ spillThreshold: 5 });
		await sink.push("abc");
		await sink.push("def");

		const dumped = await sink.dump();
		expect(dumped.truncated).toBe(true);
		expect(dumped.output).toBe("bcdef");
		expect(dumped.totalBytes).toBe(6);
		expect(dumped.outputBytes).toBe(5);
	});

	test("spills full output to artifact file when artifact path is provided", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "output.log");
		const sink = new OutputSink({
			artifactPath,
			artifactId: "artifact-1",
			spillThreshold: 5,
		});

		await sink.push("abc");
		await sink.push("def");
		const dumped = await sink.dump();
		const artifactText = await Bun.file(artifactPath).text();

		expect(dumped.truncated).toBe(true);
		expect(dumped.artifactId).toBe("artifact-1");
		expect(artifactText).toBe("abcdef");
		expect(dumped.output).toBe("bcdef");
	});

	test("propagates hard-capped artifact omissions into metadata and notices", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "partial.log");
		const sink = new OutputSink({
			artifactPath,
			artifactId: "partial-artifact",
			spillThreshold: 4,
			artifactMaxBytes: 8,
		});
		await sink.push("abcdefghij");
		const dumped = await sink.dump();
		const artifactText = await Bun.file(artifactPath).text();
		expect(artifactText).toBe("abcdefgh\n[artifact truncated after 8 bytes; omitted at least 2 bytes]\n");

		expect(dumped.artifactId).toBe("partial-artifact");
		expect(dumped.artifactTruncatedBytes).toBe(2);
		const meta = outputMeta().truncationFromSummary(dumped, { direction: "tail" }).get();
		expect(meta?.truncation?.artifactTruncatedBytes).toBe(2);
		const notice = formatOutputNotice(meta);
		expect(notice).toContain("at least 2B omitted");
		expect(notice).toContain("retained output");
		expect(notice).not.toContain("full output");
	});

	test("a capped artifact stays a prefix when a later chunk fits the UTF-8 remainder", async () => {
		const artifactPath = path.join(await createTempDir(), "prefix.log");
		const sink = new OutputSink({ artifactPath, artifactMaxBytes: 4, spillThreshold: 2 });
		sink.push("界界");
		sink.push("A");
		expect((await sink.dump()).artifactTruncatedBytes).toBe(4);
		expect(await Bun.file(artifactPath).text()).toBe(
			"界\n[artifact truncated after 3 bytes; omitted at least 4 bytes]\n",
		);
	});

	test("artifact mirror keeps raw ANSI controls and sixel bytes while metadata stays stable", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "raw-output.log");
		const sixel = '\x1bPq"1;1;1;1#0;2;0;0;0#0!4~\x1b\\';
		const input = `head\n\x1b[31mred\x1b[0m\x00\x07${sixel}\n${"M".repeat(200)}\ntail`;
		const sink = new OutputSink({
			artifactPath,
			artifactId: "artifact-raw",
			spillThreshold: 24,
			headBytes: 12,
			maxColumns: 8,
		});

		for (let offset = 0; offset < input.length; offset += 17) {
			sink.push(input.slice(offset, offset + 17));
		}
		const dumped = await sink.dump();
		const artifactText = await Bun.file(artifactPath).text();

		expect(artifactText).toBe(input);
		expect(dumped.artifactId).toBe("artifact-raw");
		expect(dumped.truncated).toBe(true);
		expect(dumped.totalBytes).toBe(byteLength(input));
		expect(dumped.totalLines).toBe(4);
		expect(dumped.outputBytes).toBe(byteLength(dumped.output));
		expect(dumped.elidedBytes).toBeUndefined();
		expect(dumped.elidedLines).toBeUndefined();
		expect(dumped.columnDroppedBytes).toBe(204);
		expect(dumped.columnTruncatedLines).toBe(2);
		expect(dumped.output).not.toContain("\x1bPq");
		expect(dumped.output).not.toContain("\x00");
	});

	test("column-capped streams force raw artifact persistence before tail overflow", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "column-capped.log");
		const input = `${"x".repeat(64)}\n${"y".repeat(64)}\n`;
		const sink = new OutputSink({
			artifactPath,
			artifactId: "column-capped",
			maxColumns: 4,
			spillThreshold: 1024,
		});

		for (let offset = 0; offset < input.length; offset += 8) sink.push(input.slice(offset, offset + 8));
		const dumped = await sink.dump();

		expect(dumped.truncated).toBe(true);
		expect(dumped.artifactId).toBe("column-capped");
		expect(dumped.columnTruncatedLines).toBe(2);
		expect(await Bun.file(artifactPath).text()).toBe(input);
	});

	test("post-dump push cannot reopen or overwrite a finalized artifact", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "finalized.log");
		const sink = new OutputSink({ artifactPath, artifactId: "finalized", spillThreshold: 4 });

		sink.push("abcdef");
		const first = await sink.dump();
		const before = await Bun.file(artifactPath).text();
		sink.push("LATE");
		const second = await sink.dump();
		const after = await Bun.file(artifactPath).text();

		expect(first.artifactId).toBe("finalized");
		expect(second.artifactId).toBe("finalized");
		expect(before).toBe("abcdef");
		expect(after).toBe(before);
	});

	test("post-dump dump remains cumulative like the HEAD lifecycle oracle", async () => {
		const sink = new OutputSink({ spillThreshold: 5, headBytes: 4 });
		sink.push("abcdef");
		const first = await sink.dump();
		sink.push("ghi");
		const second = await sink.dump();

		expect(first.output).toBe("abcdef");
		expect(second.output).toBe("abcdefghi");
		expect(second.totalBytes).toBe(byteLength("abcdefghi"));
		expect(second.truncated).toBe(false);
	});

	test("raw replay survives a non-finalized dump so a later spill yields a cumulative artifact", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "cumulative.log");
		// spillThreshold large enough that the first small push never opens the sink.
		const sink = new OutputSink({ artifactPath, artifactId: "cumulative", spillThreshold: 32 });

		sink.push("small-");
		const first = await sink.dump(); // no artifact yet: sink never opened
		expect(first.artifactId).toBeUndefined();

		const large = "X".repeat(64); // crosses the spill threshold post-dump
		sink.push(large);
		const second = await sink.dump();

		expect(second.artifactId).toBe("cumulative");
		// The artifact must contain the CUMULATIVE raw stream, including the
		// chunk pushed before the non-finalized dump.
		expect(await Bun.file(artifactPath).text()).toBe(`small-${large}`);
	});

	test("terminal publisher persists pathless managed spill output", async () => {
		let publishedContent = "";
		let publishedInfo: { totalBytes: number; omittedBytes: number } | undefined;
		const sink = new OutputSink({
			spillThreshold: 4,
			artifactPublisher: async (content, info) => {
				publishedContent = content;
				publishedInfo = info;
				return { status: "published", artifactId: "managed-output" };
			},
		});
		sink.push("HEAD-TAIL");

		const summary = await sink.dump();

		expect(summary.output).toBe("TAIL");
		expect(summary.artifactId).toBe("managed-output");
		expect(summary.artifactFailureDiagnostic).toBeUndefined();
		expect(publishedContent).toBe("HEAD-TAIL");
		expect(publishedInfo).toEqual({ totalBytes: 9, omittedBytes: 0 });
	});

	test("terminal publisher combines UTF-8-safe source and downstream omissions", async () => {
		let publishedContent = "";
		let publishedInfo: { totalBytes: number; omittedBytes: number } | undefined;
		const sink = new OutputSink({
			spillThreshold: 2,
			artifactMaxBytes: 4,
			artifactPublisher: async (content, info) => {
				publishedContent = content;
				publishedInfo = info;
				return { status: "published", artifactId: "managed-capped", omittedBytes: 2 };
			},
		});
		sink.push("界界");

		const summary = await sink.dump();

		expect(publishedContent).toBe("界");
		expect(Buffer.byteLength(publishedContent, "utf-8")).toBe(3);
		expect(publishedInfo).toEqual({ totalBytes: 6, omittedBytes: 3 });
		expect(summary.artifactId).toBe("managed-capped");
		expect(summary.artifactTruncatedBytes).toBe(5);
	});

	test("terminal publisher failure never exposes an artifact id", async () => {
		const sink = new OutputSink({
			spillThreshold: 4,
			artifactPublisher: async () => ({ status: "failed", diagnostic: "managed store offline" }),
		});
		sink.push("HEAD-TAIL");

		const summary = await sink.dump();

		expect(summary.artifactId).toBeUndefined();
		expect(summary.artifactFailureDiagnostic).toBe("failed: managed store offline");
	});

	test("does not adopt an overdue publication even if its microtask beats the timer", async () => {
		const clock = vi.spyOn(performance, "now");
		try {
			clock.mockReturnValue(100);
			const sink = new OutputSink({
				spillThreshold: 4,
				artifactPublisher: async () => {
					clock.mockReturnValue(1101);
					return { status: "published", artifactId: "late" };
				},
			});
			sink.push("HEAD-TAIL");
			const output = await sink.dump();
			expect(output.artifactId).toBeUndefined();
			expect(output.artifactFailureDiagnostic).toContain("timed out");
		} finally {
			clock.mockRestore();
		}
	});

	test("only a capacity refusal before dispatch permits a later terminal publication", async () => {
		const deferred = Promise.withResolvers<{ status: "published"; artifactId: string }>();
		let publishes = 0;
		let settled = false;
		const settleWithRejection = (error: Error) => {
			if (settled) return;
			settled = true;
			deferred.reject(error);
		};
		const remaining = Array.from(
			{ length: MAX_PENDING_ARTIFACT_OPERATIONS - 1 },
			() =>
				new OutputSink({
					spillThreshold: 4,
					artifactPublisher: () => deferred.promise,
				}),
		);
		for (const sink of remaining) sink.push("HEAD-TAIL");
		try {
			const sink = new OutputSink({
				spillThreshold: 4,
				artifactPublisher: () => {
					publishes++;
					return deferred.promise;
				},
			});
			sink.push("HEAD-TAIL");

			const [first] = await Promise.all([sink.dump(), ...remaining.map(item => item.dump())]);
			expect(publishes).toBe(1);
			expect(first.artifactId).toBeUndefined();
			expect(first.output).toBe("TAIL");
			expect(first.artifactFailureDiagnostic).toBe("failed: terminal publication timed out after 1000ms");

			const second = await sink.dump();
			expect(publishes).toBe(1);
			expect(second.artifactId).toBeUndefined();
			expect(second.artifactFailureDiagnostic).toBe(first.artifactFailureDiagnostic);

			const accepted: { content: string; totalBytes: number; omittedBytes: number }[] = [];
			const createSink = (artifactId: string, artifactMaxBytes?: number) =>
				new OutputSink({
					spillThreshold: 4,
					artifactMaxBytes,
					artifactPublisher: async (content, info) => {
						accepted.push({ content, ...info });
						return { status: "published", artifactId };
					},
				});
			const next = createSink("42");
			const capped = createSink("43", 4);
			capped.push("界界");
			expect((await capped.dump()).artifactFailureDiagnostic).toContain("pending artifact operation limit");
			capped.push("A");
			next.push("HEAD-원문-TAIL");
			const busy = await next.dump();
			expect(busy.artifactFailureDiagnostic).toContain("pending artifact operation limit");
			expect(busy.artifactId).toBeUndefined();
			expect(busy.output).toBe("TAIL");
			next.push("-MORE");
			expect((await next.dump()).artifactFailureDiagnostic).toBe(busy.artifactFailureDiagnostic);
			expect(accepted).toHaveLength(0);
			settleWithRejection(new Error("late publication rejected"));
			await Bun.sleep(0);
			const retried = await next.dump();
			expect(retried.artifactId).toBe("42");
			expect(retried.artifactFailureDiagnostic).toBeUndefined();
			expect((await next.dump()).artifactId).toBe("42");
			const prefix = await capped.dump();
			expect(prefix.artifactId).toBe("43");
			expect(prefix.artifactTruncatedBytes).toBe(4);
			expect(accepted).toEqual([
				{ content: "HEAD-원문-TAIL-MORE", totalBytes: 21, omittedBytes: 0 },
				{ content: "界", totalBytes: 7, omittedBytes: 4 },
			]);

			const third = await sink.dump();
			expect(publishes).toBe(1);
			expect(third.artifactId).toBeUndefined();
			expect(third.artifactFailureDiagnostic).toBe(first.artifactFailureDiagnostic);
		} finally {
			if (!settled) {
				settleWithRejection(new Error("late publication rejected after test"));
				await Bun.sleep(0);
			}
		}
	}, 5_000);

	test("artifact late-open replay remains byte-correct after tail trimming", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "late-open.log");
		const sink = new OutputSink({ artifactPath, artifactId: "late-open", spillThreshold: 10, headBytes: 4 });
		const input = `HEAD-${"m".repeat(64)}-TAIL`;

		for (let offset = 0; offset < input.length; offset += 7) sink.push(input.slice(offset, offset + 7));
		await sink.dump();

		expect(await Bun.file(artifactPath).text()).toBe(input);
	});

	test("artifact write failure after partial replay permanently disables publication", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "partial-write.log");
		const originalFile = Bun.file;
		const originalWrite = nodeFs.write;
		let writes = 0;
		let failed = false;
		let insideBunWriter = false;
		const noteWrite = (text: string) => {
			if (!text.includes("abcde") && !text.includes("fghij") && !text.includes("klmno")) return;
			writes++;
			if (!failed && text.includes("klmno")) {
				failed = true;
				throw new Error("simulated write failure");
			}
		};
		const writeSpy = spyOn(nodeFs, "write").mockImplementation(((...args: unknown[]) => {
			if (!insideBunWriter) {
				const buffer = args[1];
				const text = typeof buffer === "string" ? buffer : Buffer.from(buffer as Uint8Array).toString("utf8");
				noteWrite(text);
			}
			return Reflect.apply(originalWrite, nodeFs, args);
		}) as typeof nodeFs.write);
		try {
			Bun.file = ((filePath: string | URL, ...args: unknown[]) => {
				const file = originalFile(filePath, ...(args as []));
				const target = String(filePath);
				if (target !== artifactPath && !target.includes(`${path.basename(artifactPath)}.`)) return file;
				return new Proxy(file, {
					get(targetObj, prop, _receiver) {
						if (prop !== "writer") return Reflect.get(targetObj, prop, targetObj);
						return () => {
							const sink = targetObj.writer();
							return new Proxy(sink, {
								get(sinkTarget, sinkProp, _sinkReceiver) {
									if (sinkProp === "end") return sinkTarget.end.bind(sinkTarget);
									if (sinkProp !== "write") return Reflect.get(sinkTarget, sinkProp, sinkTarget);
									return (chunk: string | Uint8Array) => {
										const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
										noteWrite(text);
										insideBunWriter = true;
										try {
											return sinkTarget.write.call(sinkTarget, chunk as string);
										} finally {
											insideBunWriter = false;
										}
									};
								},
							});
						};
					},
				});
			}) as typeof Bun.file;

			const sink = new OutputSink({ artifactPath, artifactId: "partial-write", spillThreshold: 5 });
			const input = "abcde" + "fghij" + "klmno";
			for (let offset = 0; offset < input.length; offset += 5) sink.push(input.slice(offset, offset + 5));
			const summary = await sink.dump();

			expect(writes).toBe(1);
			expect(summary.artifactId).toBeUndefined();
			expect(summary.output).not.toContain("artifact://partial-write");
			expect(summary.artifactFailureDiagnostic).toBe("write: simulated write failure");
		} finally {
			writeSpy.mockRestore();
			Bun.file = originalFile;
		}
	});

	test("path-backed push does not write before it returns", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "async.log");
		let writes = 0;
		const originalWrite = nodeFs.write;
		const writeSpy = spyOn(nodeFs, "write").mockImplementation(((...args: unknown[]) => {
			writes++;
			return Reflect.apply(originalWrite, nodeFs, args);
		}) as typeof nodeFs.write);
		try {
			const sink = new OutputSink({ artifactPath, artifactId: "async-push", spillThreshold: 4 });
			sink.push("hello-async");
			expect(writes).toBe(0);
			const dumped = await sink.dump();
			expect(writes).toBeGreaterThan(0);
			expect(dumped.artifactId).toBe("async-push");
			expect(dumped.artifactFailureDiagnostic).toBeUndefined();
			expect(await fs.readFile(artifactPath, "utf8")).toBe("hello-async");
		} finally {
			writeSpy.mockRestore();
		}
	});

	test("path-backed push waits once queued bytes pass the high water mark", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "pressure.log");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalWrite = nodeFs.write;
		const writeSpy = spyOn(nodeFs, "write").mockImplementation(((...args: unknown[]) => {
			started.resolve();
			void release.promise.then(() => {
				Reflect.apply(originalWrite, nodeFs, args);
			});
		}) as typeof nodeFs.write);
		try {
			const sink = new OutputSink({ artifactPath, artifactId: "pressure", spillThreshold: 4 });
			const chunk = "x".repeat(64 * 1024 + 1);
			const pending = sink.push(chunk);
			expect(pending).toBeInstanceOf(Promise);
			await started.promise;
			const winner = await Promise.race([
				Promise.resolve(pending).then(() => "settled"),
				Promise.resolve().then(() => "open"),
			]);
			expect(winner).toBe("open");
			release.resolve();
			await pending;
			const dumped = await sink.dump();
			expect(dumped.artifactId).toBe("pressure");
			expect(dumped.artifactFailureDiagnostic).toBeUndefined();
			expect(await fs.readFile(artifactPath, "utf8")).toBe(chunk);
		} finally {
			release.resolve();
			writeSpy.mockRestore();
		}
	});

	test("synchronous one-byte pushes share one queued artifact write", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "coalesce.log");
		const originalWrite = nodeFs.write;
		const release = Promise.withResolvers<void>();
		let started = 0;
		let firstLength = 0;
		const writeSpy = spyOn(nodeFs, "write").mockImplementation(((...args: unknown[]) => {
			if (started === 0 && typeof args[3] === "number") firstLength = args[3];
			started++;
			void release.promise.then(() => {
				Reflect.apply(originalWrite, nodeFs, args);
			});
		}) as typeof nodeFs.write);
		try {
			const sink = new OutputSink({ artifactPath, artifactId: "coalesce-sync", spillThreshold: 4 });
			const count = 8_192;
			for (let i = 0; i < count; i++) sink.push("a");
			expect(started).toBe(0);
			for (let i = 0; i < 5 && started === 0; i++) await Promise.resolve();
			expect(started).toBe(1);
			expect(firstLength).toBe(count);
			for (let i = 0; i < 100; i++) sink.push("b");
			expect(started).toBe(1);
			release.resolve();
			const dumped = await sink.dump();
			expect(dumped.artifactId).toBe("coalesce-sync");
			expect(dumped.artifactFailureDiagnostic).toBeUndefined();
			expect(await fs.readFile(artifactPath, "utf8")).toBe(`${"a".repeat(count)}${"b".repeat(100)}`);
		} finally {
			release.resolve();
			writeSpy.mockRestore();
		}
	});

	test("artifact abort writes a clean raw prefix", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "abort.log");
		const input = `prefix-${"x".repeat(128)}-suffix`;
		const sink = new OutputSink({ artifactPath, artifactId: "abort", spillThreshold: 12 });

		for (let offset = 0; offset < 73; offset += 11)
			sink.push(input.slice(offset, Math.min(input.length, offset + 11)));
		await sink.dump();

		const artifactText = await Bun.file(artifactPath).text();
		expect(input.startsWith(artifactText)).toBe(true);
		expect(artifactText).toBe(input.slice(0, 77));
	});

	test.skipIf(process.platform === "win32")("does not follow a symlink planted at the artifact path", async () => {
		const dir = await createTempDir();
		const victim = path.join(dir, "victim");
		await fs.writeFile(victim, "VICTIM-ORIGINAL", { mode: 0o600 });
		const artifactPath = path.join(dir, "artifact.log");
		await fs.symlink(victim, artifactPath);
		const sink = new OutputSink({ artifactPath, artifactId: "symlink", spillThreshold: 4 });
		sink.push("SECRET-BYTES");
		const dumped = await sink.dump();

		expect(await fs.readFile(victim, "utf8")).toBe("VICTIM-ORIGINAL");
		expect((await fs.lstat(victim)).mode & 0o777).toBe(0o600);
		expect(dumped.artifactId).toBe("symlink");
		const published = await fs.lstat(artifactPath);
		expect(published.isSymbolicLink()).toBe(false);
		expect(published.isFile()).toBe(true);
		expect(published.mode & 0o777).toBe(0o600);
		expect(await fs.readFile(artifactPath, "utf8")).toBe("SECRET-BYTES");
	});

	test.skipIf(process.platform === "win32")("corrects an existing mode 0644 artifact file to mode 0600", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "exist.log");
		await fs.writeFile(artifactPath, "OLD", { mode: 0o644 });
		const sink = new OutputSink({ artifactPath, artifactId: "mode", spillThreshold: 4 });
		sink.push("NEWCONTENT");
		const dumped = await sink.dump();

		expect(dumped.artifactId).toBe("mode");
		expect(await fs.readFile(artifactPath, "utf8")).toBe("NEWCONTENT");
		expect((await fs.lstat(artifactPath)).isSymbolicLink()).toBe(false);
		expect((await fs.lstat(artifactPath)).mode & 0o777).toBe(0o600);
	});

	test.skipIf(process.platform === "win32")(
		"still allows writing an existing mode 0600 artifact when the parent directory is mode 0500",
		async () => {
			const dir = await createTempDir();
			const parent = path.join(dir, "parent-ro");
			await fs.mkdir(parent, { mode: 0o700 });
			const artifactPath = path.join(parent, "exist.log");
			await fs.writeFile(artifactPath, "OLD", { mode: 0o600 });
			await fs.chmod(artifactPath, 0o600);
			await fs.chmod(parent, 0o500);
			try {
				const sink = new OutputSink({ artifactPath, artifactId: "parent-ro", spillThreshold: 4 });
				sink.push("NEWCONTENT");
				const dumped = await sink.dump();

				expect(dumped.artifactId).toBe("parent-ro");
				expect(dumped.artifactFailureDiagnostic).toBeUndefined();
				expect(await fs.readFile(artifactPath, "utf8")).toBe("NEWCONTENT");
				const published = await fs.lstat(artifactPath);
				expect(published.isSymbolicLink()).toBe(false);
				expect(published.isFile()).toBe(true);
				expect(published.mode & 0o777).toBe(0o600);
				expect(await fs.readdir(parent)).toEqual(["exist.log"]);
			} finally {
				await fs.chmod(parent, 0o700);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"does not truncate an existing artifact when applying mode 0600 fails",
		async () => {
			const dir = await createTempDir();
			const parent = path.join(dir, "parent-chmod");
			await fs.mkdir(parent, { mode: 0o700 });
			const artifactPath = path.join(parent, "exist.log");
			await fs.writeFile(artifactPath, "KEEP-OLD", { mode: 0o644 });
			await fs.chmod(artifactPath, 0o644);
			await fs.chmod(parent, 0o500);
			let truncated = false;
			const chmodError = Object.assign(new Error("EPERM"), { code: "EPERM" });
			const originalTruncate = nodeFs.ftruncateSync;
			const chmodSpy = spyOn(nodeFs, "fchmodSync").mockImplementation(() => {
				throw chmodError;
			});
			const truncateSpy = spyOn(nodeFs, "ftruncateSync").mockImplementation((...args: unknown[]) => {
				truncated = true;
				return Reflect.apply(originalTruncate, nodeFs, args) as ReturnType<typeof nodeFs.ftruncateSync>;
			});
			try {
				const sink = new OutputSink({ artifactPath, artifactId: "chmod-eperm", spillThreshold: 4 });
				sink.push("NEWCONTENT");
				const dumped = await sink.dump();
				expect(dumped.artifactId).toBeUndefined();
				expect(dumped.artifactFailureDiagnostic).toContain("EPERM");
				expect(truncated).toBe(false);
				expect(await fs.readFile(artifactPath, "utf8")).toBe("KEEP-OLD");
				expect((await fs.lstat(artifactPath)).mode & 0o777).toBe(0o644);
			} finally {
				chmodSpy.mockRestore();
				truncateSpy.mockRestore();
				await fs.chmod(parent, 0o700);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"does not follow a symlink when the parent directory is mode 0500",
		async () => {
			const dir = await createTempDir();
			const parent = path.join(dir, "parent-ro-link");
			await fs.mkdir(parent, { mode: 0o700 });
			const victim = path.join(parent, "victim");
			await fs.writeFile(victim, "VICTIM-ORIGINAL", { mode: 0o600 });
			const artifactPath = path.join(parent, "artifact.log");
			await fs.symlink(victim, artifactPath);
			await fs.chmod(parent, 0o500);
			try {
				const sink = new OutputSink({ artifactPath, artifactId: "symlink-ro", spillThreshold: 4 });
				sink.push("SECRET-BYTES");
				const dumped = await sink.dump();

				expect(dumped.artifactId).toBeUndefined();
				expect(dumped.artifactFailureDiagnostic).toContain("not a regular file");
				expect(await fs.readFile(victim, "utf8")).toBe("VICTIM-ORIGINAL");
				expect((await fs.lstat(victim)).mode & 0o777).toBe(0o600);
				expect((await fs.lstat(artifactPath)).isSymbolicLink()).toBe(true);
			} finally {
				await fs.chmod(parent, 0o700);
			}
		},
	);

	test("still allows a long regular artifact basename", async () => {
		const dir = await createTempDir();
		const payload = "NEW-CONTENT";
		const fresh = path.join(dir, "a".repeat(220));
		const freshSink = new OutputSink({ artifactPath: fresh, artifactId: "long-fresh", spillThreshold: 4 });
		freshSink.push(payload);
		const freshDump = await freshSink.dump();
		expect(freshDump.artifactId).toBe("long-fresh");
		expect(freshDump.artifactFailureDiagnostic).toBeUndefined();
		expect(await fs.readFile(fresh, "utf8")).toBe(payload);

		const existing = path.join(dir, "b".repeat(220));
		await fs.writeFile(existing, "OLD");
		const existingSink = new OutputSink({
			artifactPath: existing,
			artifactId: "long-existing",
			spillThreshold: 4,
		});
		existingSink.push(payload);
		const existingDump = await existingSink.dump();
		expect(existingDump.artifactId).toBe("long-existing");
		expect(existingDump.artifactFailureDiagnostic).toBeUndefined();
		expect(await fs.readFile(existing, "utf8")).toBe(payload);
	});

	test("still allows a fresh regular artifact path to receive the full stream", async () => {
		const dir = await createTempDir();
		const artifactPath = path.join(dir, "fresh.log");
		const sink = new OutputSink({ artifactPath, artifactId: "fresh", spillThreshold: 4 });
		sink.push("hello-fresh");
		const dumped = await sink.dump();

		expect(dumped.artifactId).toBe("fresh");
		expect(dumped.artifactFailureDiagnostic).toBeUndefined();
		const published = await fs.lstat(artifactPath);
		expect(published.isSymbolicLink()).toBe(false);
		expect(published.isFile()).toBe(true);
		expect(await fs.readFile(artifactPath, "utf8")).toBe("hello-fresh");
	});

	test("createInput decodes streamed UTF-8 chunks correctly", async () => {
		const sink = new OutputSink();
		const writer = sink.createInput().getWriter();
		const bytes = new TextEncoder().encode("😀X");

		await writer.write(bytes.subarray(0, 2));
		await writer.write(bytes.subarray(2));
		await writer.close();

		const dumped = await sink.dump();
		expect(dumped.output).toBe("😀X");
		expect(dumped.totalBytes).toBe(byteLength("😀X"));
	});
});

describe("truncation notice formatting", () => {
	test("formatTailTruncationNotice returns empty string for non-truncated results", () => {
		const truncation = truncateTail("a\nb", { maxLines: 10, maxBytes: 50 });
		expect(formatTailTruncationNotice(truncation)).toBe("");
	});

	test("formatTailTruncationNotice supports partial-line and complete-line notices", () => {
		const partialLineTruncation = truncateTail("abcdefghij", { maxLines: 10, maxBytes: 4 });
		const partialLineNotice = formatTailTruncationNotice(partialLineTruncation, {
			fullOutputPath: "/tmp/full.log",
			originalContent: "abcdefghij",
			suffix: " [suffix]",
		});
		expect(partialLineNotice).toBe(
			"\n\n[Showing last 4B of line 1 (line is 10B). Full output: /tmp/full.log [suffix]]",
		);

		const lineTruncation = truncateTail("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 });
		expect(formatTailTruncationNotice(lineTruncation)).toBe("\n\n[Showing lines 2-3 of 3]");

		const byteTruncation = truncateTail("aaa\nbbbb\ncc", { maxLines: 10, maxBytes: 6 });
		expect(formatTailTruncationNotice(byteTruncation)).toBe("\n\n[Showing lines 3-3 of 3]");
	});

	test("formatHeadTruncationNotice returns empty string for non-truncated results", () => {
		const truncation = truncateHead("a\nb", { maxLines: 10, maxBytes: 50 });
		expect(formatHeadTruncationNotice(truncation)).toBe("");
	});

	test("formatHeadTruncationNotice formats head truncation range", () => {
		const lineTruncation = truncateHead("l1\nl2\nl3", { maxLines: 2, maxBytes: 100 });
		expect(formatHeadTruncationNotice(lineTruncation)).toBe("\n\n[Showing lines 1-2 of 3. Use :3 to continue]");

		const byteTruncation = truncateHead("12345\nabc\nz", { maxLines: 10, maxBytes: 7 });
		expect(
			formatHeadTruncationNotice(byteTruncation, {
				startLine: 100,
				totalFileLines: 500,
			}),
		).toBe("\n\n[Showing lines 100-100 of 500. Use :101 to continue]");
	});
});

describe("truncateMiddle", () => {
	test("returns content unchanged when within budget", () => {
		const result = truncateMiddle("a\nb\nc", { maxBytes: 100, maxLines: 10 });
		expect(result.truncated).toBeFalsy();
		expect(result.content).toBe("a\nb\nc");
	});

	test("keeps head and tail with marker for byte-overflow content", () => {
		const lines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n");
		const result = truncateMiddle(lines, {
			maxBytes: 24, // 12 bytes head + 12 bytes tail
			maxLines: 12,
			maxHeadBytes: 12,
			maxHeadLines: 3,
		});
		expect(result.truncated).toBe(true);
		expect(result.truncatedBy).toBe("middle");
		// Must contain first line and last line, plus the elision marker.
		expect(result.content.startsWith("line-1\n")).toBe(true);
		expect(result.content.endsWith("line-12")).toBe(true);
		expect(result.content).toContain("elided");
		expect(result.content).not.toContain("line-7"); // a middle line
		expect(result.elidedLines).toBeGreaterThan(0);
		expect(result.elidedBytes).toBeGreaterThan(0);
	});

	test("falls back to tail-only when head budget cannot accept the first line", () => {
		const giantFirstLine = `${"x".repeat(200)}\nshort-2\nshort-3`;
		const result = truncateMiddle(giantFirstLine, {
			maxBytes: 40,
			maxLines: 10,
			maxHeadBytes: 8, // first line is 200 bytes — exceeds head budget
			maxHeadLines: 1,
		});
		expect(result.truncated).toBe(true);
		// Should not contain the elision marker; it's a regular tail truncation.
		expect(result.content).not.toContain("elided");
	});

	test("formatMiddleElisionMarker pluralises and formats bytes", () => {
		expect(formatMiddleElisionMarker(1, 100)).toBe("[… 1 line elided (100B) …]");
		expect(formatMiddleElisionMarker(123, 4096)).toBe("[… 123 lines elided (4.0KB) …]");
	});
});

describe("truncateContent", () => {
	test("defaults to head and preserves the head dispatcher result", () => {
		const content = "first\nsecond\nthird";
		const options = { maxLines: 2, maxBytes: 100 };
		expect(truncateContent(content, options)).toEqual(truncateHead(content, options));
		expect(truncateContent(content, { ...options, direction: "head" })).toEqual(truncateHead(content, options));
	});

	test("maps last and both to the existing tail and middle implementations", () => {
		const content = "first\nsecond\nthird\nfourth";
		const options = { maxLines: 3, maxBytes: 100, maxHeadLines: 1, maxHeadBytes: 20 };
		expect(truncateContent(content, { ...options, direction: "last" })).toEqual(truncateTail(content, options));
		expect(truncateContent(content, { ...options, direction: "both" })).toEqual(truncateMiddle(content, options));
	});
});

describe("truncateMiddleWindows", () => {
	test("classifies all four window kinds and reports actual ranges", () => {
		expect(truncateMiddleWindows("a\nb", { maxLines: 10, maxBytes: 100 })).toEqual({
			kind: "full",
			head: {
				kind: "lines",
				content: "a\nb",
				lines: 2,
				bytes: 3,
				origin: { startLine: 1, endLine: 2 },
				lastLinePartial: false,
			},
			overlap: "disjoint",
			elidedLines: 0,
			elidedBytes: 0,
			totalLines: 2,
			totalBytes: 3,
		});

		const headOnly = truncateMiddleWindows("a\nb\nc\nd", {
			maxLines: 2,
			maxBytes: 100,
			maxHeadLines: 2,
		});
		expect(headOnly.kind).toBe("head-only");
		expect(headOnly.truncatedBy).toBe("lines");
		expect(headOnly.head).toMatchObject({ content: "a\nb", lines: 2, origin: { startLine: 1, endLine: 2 } });

		const tailOnly = truncateMiddleWindows("abcdef\nb\nc", {
			maxLines: 10,
			maxBytes: 5,
			maxHeadBytes: 0,
		});
		expect(tailOnly.kind).toBe("tail-only");
		expect(tailOnly.truncatedBy).toBe("bytes");

		const giantFirstLine = truncateMiddleWindows(`${"x".repeat(200)}\nshort-2\nshort-3`, {
			maxBytes: 40,
			maxLines: 10,
			maxHeadBytes: 8,
			maxHeadLines: 1,
		});
		expect(giantFirstLine.kind).toBe("tail-only");
		expect(giantFirstLine.truncatedBy).toBe("bytes");
		expect(tailOnly.tail).toMatchObject({ content: "b\nc", lines: 2, origin: { startLine: 2, endLine: 3 } });

		const middle = truncateMiddleWindows(`${"a".repeat(5)}\nb\nc\nd\ne\nf\ng`, {
			maxLines: 10,
			maxBytes: 12,
		});
		expect(middle.kind).toBe("middle");
		expect(middle.truncatedBy).toBe("middle");
		expect(middle.head).toMatchObject({ lines: 1, origin: { startLine: 1, endLine: 1 } });
		expect(middle.tail).toMatchObject({ lines: 3, origin: { startLine: 5, endLine: 7 } });

		expect(middle.head?.lines).not.toBe(Math.ceil(((middle.head?.lines ?? 0) + (middle.tail?.lines ?? 0)) / 2));

		const overlap = truncateMiddleWindows("a\nb\nc\nd", { maxLines: 4, maxBytes: 6 });
		expect(overlap.kind).toBe("full");
		expect(overlap.overlap).toBe("adjacent");
	});

	test("preserves a zero total line budget while a one-line budget keeps a partial tail", () => {
		const source = "x".repeat(200);
		const zeroBudget = truncateMiddleWindows(source, { maxLines: 0, maxBytes: 40 });
		expect(zeroBudget.kind).toBe("head-only");
		expect(zeroBudget.head).toBeUndefined();
		expect(zeroBudget.tail).toBeUndefined();

		const oneLineBudget = truncateMiddleWindows(source, { maxLines: 1, maxBytes: 40 });
		expect(oneLineBudget.kind).toBe("tail-only");
		expect(oneLineBudget.tail).toMatchObject({
			kind: "partial-line",
			bytes: 20,
			sourceLineBytes: 200,
			lastLinePartial: true,
		});
	});

	test("reports line 1 for an oversized LF-terminated tail-only partial line", () => {
		const source = `${"x".repeat(200)}\n`;
		const windows = truncateMiddleWindows(source, {
			maxLines: 1,
			maxBytes: 40,
			maxHeadBytes: 0,
			maxHeadLines: 0,
		});
		expect(windows.kind).toBe("tail-only");
		expect(windows.tail).toMatchObject({
			kind: "partial-line",
			origin: { startLine: 1, endLine: 1 },
			lastLinePartial: true,
		});
	});

	test("classifies disjoint and overlapping retained candidates", () => {
		const disjoint = truncateMiddleWindows("a\nb\nc\nd\ne\nf", { maxLines: 4, maxBytes: 100 });
		expect(disjoint.kind).toBe("middle");
		expect(disjoint.overlap).toBe("disjoint");
	});

	test("records the full source line byte count for partial-line segments", () => {
		const source = `short\n${"x".repeat(100)}`;
		const window = truncateMiddleWindows(source, {
			maxLines: 10,
			maxBytes: 20,
			maxHeadLines: 5,
			maxHeadBytes: 10,
		});
		expect(window.kind).toBe("middle");
		expect(window.tail).toMatchObject({
			kind: "partial-line",
			bytes: 10,
			sourceLineBytes: 100,
			origin: { startLine: 2, endLine: 2 },
		});
	});

	test("keeps the historical truncateMiddle result shape and bytes", () => {
		const content = "aa\nbb\ncc\ndd";
		const options = { maxLines: 4, maxBytes: 7, maxHeadLines: 2, maxHeadBytes: 3 };
		const result = truncateMiddle(content, options);
		expect(result).toEqual({
			content: "aa\n[… 2 lines elided (7B) …]\ndd",
			truncated: true,
			truncatedBy: "middle",
			totalLines: 4,
			totalBytes: 11,
			outputLines: 3,
			outputBytes: 35,
			elidedLines: 2,
			elidedBytes: 7,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
		});
		expect(Object.keys(result)).toEqual([
			"content",
			"truncated",
			"truncatedBy",
			"totalLines",
			"totalBytes",
			"outputLines",
			"outputBytes",
			"elidedLines",
			"elidedBytes",
			"lastLinePartial",
			"firstLineExceedsLimit",
		]);
	});
});

describe("OutputSink head-retain mode", () => {
	test("middle elision splices head, marker, and tail", async () => {
		const sink = new OutputSink({ spillThreshold: 6, headBytes: 6 });
		// Total 36 bytes: head ~6, tail ~6, middle ~24 elided.
		const lines = Array.from({ length: 12 }, (_, i) => `L${i}`).join("\n");
		await sink.push(lines);

		const dumped = await sink.dump();
		expect(dumped.truncated).toBe(true);
		expect(dumped.elidedBytes ?? 0).toBeGreaterThan(0);
		expect(dumped.elidedLines ?? 0).toBeGreaterThan(0);
		expect(dumped.output.startsWith("L0\n")).toBe(true);
		expect(dumped.output.endsWith("L11")).toBe(true);
		expect(dumped.output).toContain("elided");
		expect(dumped.totalBytes).toBe(byteLength(lines));
	});

	test("disabled (headBytes=0) preserves tail-only behavior", async () => {
		const sink = new OutputSink({ spillThreshold: 5, headBytes: 0 });
		await sink.push("abc");
		await sink.push("def");

		const dumped = await sink.dump();
		expect(dumped.truncated).toBe(true);
		expect(dumped.output).toBe("bcdef");
		expect(dumped.elidedBytes).toBeUndefined();
	});

	test("head fills cleanly across chunks without elision when total fits", async () => {
		const sink = new OutputSink({ spillThreshold: 50, headBytes: 4 });
		await sink.push("abcdefgh");
		const dumped = await sink.dump();
		expect(dumped.output).toBe("abcdefgh");
		expect(dumped.truncated).toBe(false);
		expect(dumped.elidedBytes).toBeUndefined();
	});

	test("replace + push appends to tail and emits no elision marker", async () => {
		// Simulates the bash-minimizer flow: large raw stream is replaced with a
		// short minimized text, then an artifact-link line is pushed. The push
		// must land at the END of the buffer (after the minimized text), and the
		// stale pre-replace totals must NOT trigger the middle-elision branch in
		// dump().
		const sink = new OutputSink({ spillThreshold: 1024, headBytes: 64 });
		// Feed a long original stream so #totalBytes/#totalLines climb high.
		const noisy = Array.from({ length: 50 }, (_, i) => `noise line ${i}`).join("\n");
		await sink.push(noisy);

		sink.replace("OK\n");
		await sink.push("[raw output: artifact://8]\n");

		const dumped = await sink.dump();
		expect(dumped.output).toBe("OK\n[raw output: artifact://8]\n");
		expect(dumped.output).not.toContain("elided");
		expect(dumped.elidedBytes).toBeUndefined();
		expect(dumped.elidedLines).toBeUndefined();
		expect(dumped.truncated).toBe(false);
		// Counters realign to the authoritative buffer + the subsequent push.
		expect(dumped.totalBytes).toBe(byteLength("OK\n[raw output: artifact://8]\n"));
	});

	test("replace keeps both explicit UTF-8-safe head and tail windows for one long line", async () => {
		const sink = new OutputSink({ spillThreshold: 16, headBytes: 8 });
		const replacement = `😀HEAD-${"x".repeat(80)}-TAIL🚀`;
		sink.replace(replacement);
		const dumped = await sink.dump();

		expect(dumped.output).toContain("😀HEAD");
		expect(dumped.output).toContain("TAIL🚀");
		expect(dumped.output).not.toContain(replacement);
		expect(dumped.output).not.toContain("�");
		expect(dumped.outputBytes).toBeGreaterThan(16);
		expect(dumped.totalBytes).toBe(byteLength(replacement));
		expect(dumped.elidedBytes).toBeGreaterThan(0);
		expect(dumped.truncated).toBe(true);

		const meta = outputMeta().truncationFromSummary(dumped, { direction: "tail" }).get();
		const notice = formatOutputNotice(meta);
		expect(notice).toContain("head and tail");
		expect(notice).toContain("middle bytes");
		expect(notice).not.toContain("full output");
	});

	test("replace preserves explicit head retention and the artifact footer", async () => {
		const sink = new OutputSink({ spillThreshold: 64, headBytes: 8 });
		const replacement = ["HEAD", ...Array.from({ length: 30 }, (_, index) => `middle-${index}`), "TAIL"].join("\n");
		sink.replace(replacement);
		sink.push("\n[raw output: artifact://9]\n");
		const dumped = await sink.dump();

		expect(dumped.output).toContain("HEAD");
		expect(dumped.output).toContain("TAIL");
		expect(dumped.output).toContain("[raw output: artifact://9]");
		expect(dumped.output).toContain("elided");
		expect(dumped.truncated).toBe(true);
	});
});

describe("OutputSink maxColumns (per-line cap)", () => {
	test("truncates a single overlong line with an ellipsis and drops the rest", async () => {
		const sink = new OutputSink({ maxColumns: 8, spillThreshold: 1000 });
		await sink.push(`short\n${"x".repeat(50)}\nfooter`);

		const dumped = await sink.dump();
		expect(dumped.truncated).toBe(true);
		expect(dumped.output).toContain("short\n");
		expect(dumped.output).toContain("\nfooter");
		expect(dumped.output).toContain("…");
		// The wide line shouldn't appear verbatim.
		expect(dumped.output).not.toContain("x".repeat(50));
		expect(dumped.columnTruncatedLines).toBe(1);
		expect(dumped.columnDroppedBytes ?? 0).toBeGreaterThan(0);
		// totalBytes still reflects the raw stream, not the post-cap view.
		expect(dumped.totalBytes).toBe(byteLength(`short\n${"x".repeat(50)}\nfooter`));
	});

	test("persists per-line state across chunk boundaries", async () => {
		const sink = new OutputSink({ maxColumns: 4, spillThreshold: 1000 });
		await sink.push("ab"); // 2 bytes into the current line
		await sink.push("cd"); // 4 bytes total — still within cap
		await sink.push("efgh"); // tips over → ellipsis once, then drop rest
		await sink.push("ijkl\n");
		await sink.push("next");

		const dumped = await sink.dump();
		const lines = dumped.output.split("\n");
		expect(lines[0]).toMatch(/^(abcd)?…$|^abcd…$/);
		expect(lines[1]).toBe("next");
		expect(dumped.columnTruncatedLines).toBe(1);
	});

	test("bounds large cap batches without splitting UTF-8 accounting across a surrogate pair", async () => {
		const input = `${"x".repeat(64 * 1024 - 1)}😀${"y".repeat(4)}\nshort\n`;
		const sink = new OutputSink({ maxColumns: 64 * 1024 - 1 + 5, headBytes: 100_000 });
		await sink.push(input);

		const dumped = await sink.dump();
		expect(dumped.output).toBe(`${"x".repeat(64 * 1024 - 1)}…\nshort\n`);
		expect(dumped.columnDroppedBytes).toBe(8);
		expect(dumped.columnTruncatedLines).toBe(1);
		expect(dumped.totalBytes).toBe(byteLength(input));
		expect(dumped.outputBytes).toBe(byteLength(`${"x".repeat(64 * 1024 - 1)}…\nshort\n`));
	});

	test("keeps later cap batches after head overflow in stream order", async () => {
		const input = `é${"x".repeat(64 * 1024 - 1)}Z`;
		const sink = new OutputSink({ headBytes: 1, maxColumns: 70_000, spillThreshold: 200_000 });
		await sink.push(input);

		const dumped = await sink.dump();
		expect(dumped.output).toBe(input);
		expect(dumped.totalBytes).toBe(byteLength(input));
		expect(dumped.outputBytes).toBe(byteLength(input));
		expect(dumped.truncated).toBe(false);
	});

	test("limits each cap transformation batch for a single large callback", async () => {
		const input = "x\n".repeat(64 * 1024);
		const originalSubstring = String.prototype.substring;
		let largestTransformInputChars = 0;
		const substringSpy = spyOn(String.prototype, "substring").mockImplementation(function (
			this: string,
			start: number,
			end?: number,
		) {
			largestTransformInputChars = Math.max(largestTransformInputChars, this.length);
			return originalSubstring.call(this, start, end);
		});

		try {
			const sink = new OutputSink({ maxColumns: 4, headBytes: 200_000 });
			await sink.push(input);
			const dumped = await sink.dump();

			expect(dumped.output).toBe(input);
			expect(dumped.totalLines).toBe(64 * 1024 + 1);
			expect(dumped.outputBytes).toBe(byteLength(input));
		} finally {
			substringSpy.mockRestore();
		}

		expect(largestTransformInputChars).toBeGreaterThan(0);
		expect(largestTransformInputChars).toBeLessThanOrEqual(64 * 1024);
	});

	test("disabled by default — maxColumns: 0 is a passthrough", async () => {
		const sink = new OutputSink({ spillThreshold: 4000 });
		const wide = "y".repeat(2000);
		await sink.push(wide);
		const dumped = await sink.dump();
		expect(dumped.output).toBe(wide);
		expect(dumped.columnTruncatedLines).toBeUndefined();
		expect(dumped.columnDroppedBytes).toBeUndefined();
	});

	test("middle elision math subtracts column-dropped bytes", async () => {
		// Head + tail buffers are tiny; the wide middle line gets column-capped,
		// so its dropped bytes shouldn't be double-counted as "elided from middle".
		const sink = new OutputSink({
			maxColumns: 4,
			spillThreshold: 6,
			headBytes: 6,
		});
		const wideMiddle = "M".repeat(200);
		const input = `head\n${wideMiddle}\ntail`;
		await sink.push(input);
		const dumped = await sink.dump();
		const elided = dumped.elidedBytes ?? 0;
		const dropped = dumped.columnDroppedBytes ?? 0;
		expect(dropped).toBeGreaterThan(0);
		// elided + dropped + kept ≤ totalBytes (with a small slack for the marker/newlines).
		expect(elided + dropped).toBeLessThan(dumped.totalBytes);
	});

	test("middle-elided single overlong line matches HEAD column-cap oracle", async () => {
		const input = `0123456789${"x".repeat(80)}TAIL`;
		const sink = new OutputSink({ maxColumns: 8, spillThreshold: 12, headBytes: 10 });
		await sink.push(input);
		const dumped = await sink.dump();

		expect(dumped.output).toBe("01234…");
		expect(dumped.columnDroppedBytes).toBe(89);
		expect(dumped.columnTruncatedLines).toBe(1);
		expect(dumped.elidedBytes).toBeUndefined();
		expect(dumped.totalBytes).toBe(byteLength(input));
	});
});

describe("secret-aware byte preview bounds", () => {
	test("clamps malformed UTF-8 preview output to its allocated byte budget", () => {
		const malformed = new Uint8Array(5_120).fill(0xff);
		for (const preview of [truncateTailBytes(malformed, 5_120), truncateHeadBytes(malformed, 5_120)]) {
			expect(preview.bytes).toBeGreaterThan(0);
			expect(preview.bytes).toBeLessThanOrEqual(5_120);
			expect(byteLength(preview.text)).toBe(preview.bytes);
			expect(Buffer.from(preview.text, "utf8").toString("utf8")).toBe(preview.text);
		}
	});

	test("suppresses partial previews when plain-secret lookbehind exceeds the finite cap", () => {
		const longSecret = "s".repeat(MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES + 1);
		runWithOutputRedaction([longSecret], () => {
			expect(activePlainSecretContextBytes()).toBe(MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES);
			expect(truncateHeadBytesWithSecretAwareness("x".repeat(20_000), 1_024)).toEqual({ text: "", bytes: 0 });
			expect(truncateTailBytesWithSecretAwareness("x".repeat(20_000), 1_024)).toEqual({ text: "", bytes: 0 });
		});
	});
});
