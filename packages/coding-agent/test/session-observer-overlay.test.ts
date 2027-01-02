import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@gajae-code/tui";
import { Settings } from "../src/config/settings";
import {
	__sessionObserverProjectionCounters,
	SessionObserverOverlayComponent,
} from "../src/modes/components/session-observer-overlay";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { __transcriptViewerPerfCounters } from "../src/modes/components/transcript-viewer-overlay";
import { type ObservableSession, SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme, theme } from "../src/modes/theme/theme";
import { SessionManager } from "../src/session/session-manager";
import {
	type AgentProgress,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});

function registry(session: ObservableSession): SessionObserverRegistry {
	return {
		getSessions: () => [session],
		onChange: () => () => {},
		setMainSession: () => {},
		getActiveSubagentCount: () => 1,
	} as unknown as SessionObserverRegistry;
}

function record(id: string, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: { role: "user", content: text, timestamp: Date.now() },
	});
}

function messageRecord(id: string, message: unknown, parentId: string | null = null): string {
	return JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message });
}

function rendered(overlay: SessionObserverOverlayComponent): string {
	return overlay.render(100).join("\n");
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

function source(id: string, records: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString() })}\n${records}`;
}

function observer(file: string): SessionObserverOverlayComponent {
	return new SessionObserverOverlayComponent(registry({
		id: "observed",
		kind: "subagent",
		label: "Observed",
		status: "active",
		sessionFile: file,
		order: 1,
		lastUpdate: 1,
	}), () => {}, ["ctrl+s"]);
}

function assistantRecord(id: string, content: unknown[]): string {
	return messageRecord(id, {
		role: "assistant",
		content,
		timestamp: Date.now(),
		model: "test-model",
	});
}

function toolResultRecord(id: string, toolCallId: string, text: string): string {
	return messageRecord(id, {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	});
}

function modelChangeRecord(model: string): string {
	return JSON.stringify({
		type: "model_change",
		id: `model-${model}`,
		parentId: null,
		model,
		role: "default",
		timestamp: new Date().toISOString(),
	});
}

describe("SessionObserverOverlayComponent source snapshots", () => {
	test("incremental digest matches SHA-256 of the complete concatenated prefix", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-digest-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const prefix = Buffer.from(source("observed", `${record("one", "one €")}\n`));
			await Bun.write(file, prefix);
			const overlay = observer(file);
			const suffix = Buffer.from(`${record("two", "two 한글")}\n`);
			const expected = crypto
				.createHash("sha256")
				.update(Buffer.concat([prefix, suffix]))
				.digest("hex");
			await fsAsync.appendFile(file, suffix);
			const digestSpy = spyOn(crypto.Hash.prototype, "digest");
			try {
				overlay.refreshFromRegistry();
				expect(rendered(overlay)).toContain("two 한글");
				expect(digestSpy.mock.results.map(result => result.value)).toContain(expected);
			} finally {
				digestSpy.mockRestore();
			}
			await fsAsync.appendFile(file, `${record("three", "three")}\n`);
			overlay.refreshFromRegistry();
			expect(occurrences(rendered(overlay), "two 한글")).toBe(1);
			expect(rendered(overlay)).toContain("three");
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});
	test("publishes a direct-tail record once when its € bytes are split between writes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-utf8-tail-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("one", "one")}\n`));
			const overlay = observer(file);
			expect(rendered(overlay)).toContain("one");
			const append = Buffer.from(`${record("two", "two €")}\n`);
			const euroOffset = append.indexOf(Buffer.from("€"));
			expect(euroOffset).toBeGreaterThanOrEqual(0);
			fs.appendFileSync(file, append.subarray(0, euroOffset + 1));
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("two €");
			fs.appendFileSync(file, append.subarray(euroOffset + 1));
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).toContain("two €");
			overlay.refreshFromRegistry();
			expect(occurrences(rendered(overlay), "two €")).toBe(1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("retains valid incomplete JSON syntax while its tail has no newline", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-json-tail-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("one", "one")}\n`));
			const overlay = observer(file);
			fs.appendFileSync(file, '{"type":"message"');
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).toContain("one");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rebuilds a replacement atomically and never retains prior transcript, model, or tool output", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-replacement-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			expect(rendered(overlay)).toContain("old transcript");
			const replacement = path.join(dir, "replacement.jsonl");
			fs.writeFileSync(replacement, source("observed", `${record("new", "new transcript")}\n`));
			fs.renameSync(replacement, file);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("new transcript");
			expect(output).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed when a replacement contains a malformed complete JSONL record", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-malformed-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			fs.writeFileSync(file, `${source("observed", "{not json}\n")}`);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
	test("rebuilds an in-place same-size middle rewrite even when its tail is unchanged", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-middle-rewrite-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const original = source(
				"observed",
				`${record("one", "first")}\n${record("two", "middle old")}\n${record("three", "tail")}\n`,
			);
			const replacement = original.replace("middle old", "middle new");
			expect(Buffer.byteLength(replacement)).toBe(Buffer.byteLength(original));
			fs.writeFileSync(file, original);
			const overlay = observer(file);
			fs.writeFileSync(file, replacement);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("middle new");
			expect(output).toContain("tail");
			expect(output).not.toContain("middle old");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("recovers a strictly shorter valid in-place replacement from a cached larger offset", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-shorter-valid-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const original = source(
				"observed",
				`${record("alpha", "alpha record content")}\n${record("beta", "beta record content longer")}\n`,
			);
			fs.writeFileSync(file, original);
			const overlay = observer(file);
			expect(rendered(overlay)).toContain("alpha record content");
			expect(rendered(overlay)).toContain("beta record content longer");
			const replacement = source("observed", `${record("new", "new")}\n`);
			expect(Buffer.byteLength(replacement)).toBeLessThan(Buffer.byteLength(original));
			fs.writeFileSync(file, replacement);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("new");
			expect(output).not.toContain("alpha record content");
			expect(output).not.toContain("beta record content longer");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed for a strictly shorter invalid UTF-8 in-place replacement", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-shorter-invalid-utf8-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const original = source("observed", `${record("old", "old transcript")}\n`);
			fs.writeFileSync(file, original);
			const overlay = observer(file);
			expect(rendered(overlay)).toContain("old transcript");
			const invalid = Buffer.from([0xc3, 0x0a]);
			expect(invalid.length).toBeLessThan(Buffer.byteLength(original));
			fs.writeFileSync(file, invalid);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clears a truncated source at zero and rebuilds when it regrows beyond the old offset", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-truncate-regrow-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			fs.truncateSync(file, 0);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
			fs.writeFileSync(
				file,
				source("observed", `${record("new", "new transcript that regrows beyond the old offset")}\n`),
			);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("new transcript that regrows beyond the old offset");
			expect(output).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clears a deleted source before accepting a recreated path", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-recreate-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "deleted transcript")}\n`));
			const overlay = observer(file);
			fs.unlinkSync(file);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("deleted transcript");
			fs.writeFileSync(file, source("observed", `${record("new", "recreated transcript")}\n`));
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("recreated transcript");
			expect(output).not.toContain("deleted transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed for a malformed complete append and accepts its repaired replacement", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-repaired-append-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			fs.appendFileSync(file, "{not json}\n");
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
			fs.writeFileSync(file, source("observed", `${record("new", "repaired transcript")}\n`));
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("repaired transcript");
			expect(output).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed for invalid complete UTF-8 rather than preserving prior entries", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-invalid-utf8-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			fs.appendFileSync(file, Buffer.from([0xc3, 0x0a]));
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clears an invalid no-newline tail and recovers from a repaired replacement", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-invalid-tail-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("old", "old transcript")}\n`));
			const overlay = observer(file);
			fs.appendFileSync(file, Buffer.from([0xff]));
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).not.toContain("old transcript");
			fs.writeFileSync(file, source("observed", `${record("new", "repaired transcript")}\n`));
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("repaired transcript");
			expect(output).not.toContain("old transcript");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rebuilds atomic renames at both equal and unequal sizes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-rename-"));
		try {
			for (const [oldText, newText] of [
				["same old", "same new"],
				["short old", "a replacement with a different size"],
			]) {
				const file = path.join(dir, `session-${oldText.length}.jsonl`);
				fs.writeFileSync(file, source("observed", `${record("old", oldText)}\n`));
				const overlay = observer(file);
				const replacement = `${file}.replacement`;
				fs.writeFileSync(replacement, source("observed", `${record("new", newText)}\n`));
				fs.renameSync(replacement, file);
				overlay.refreshFromRegistry();
				const output = rendered(overlay);
				expect(output).toContain(newText);
				expect(output).not.toContain(oldText);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("removes stale model and tool-result markers after a replacement", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-stale-markers-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const oldAssistant = messageRecord("assistant", {
				role: "assistant",
				content: [{ type: "toolCall", id: "old-call", name: "read", arguments: {} }],
				timestamp: Date.now(),
				model: "old-model",
			});
			const oldResult = messageRecord("result", {
				role: "toolResult",
				toolCallId: "old-call",
				toolName: "read",
				content: [{ type: "text", text: "stale tool result" }],
				isError: false,
				timestamp: Date.now(),
			});
			fs.writeFileSync(
				file,
				source(
					"observed",
					`${JSON.stringify({ type: "model_change", id: "model", parentId: null, model: "old-model", role: "default", timestamp: new Date().toISOString() })}\n${oldAssistant}\n${oldResult}\n`,
				),
			);
			const overlay = observer(file);
			expect(rendered(overlay)).toContain("old-model");
			expect(rendered(overlay)).toContain("stale tool result");
			const replacement = `${file}.replacement`;
			fs.writeFileSync(replacement, source("observed", `${record("new", "replacement transcript")}\n`));
			fs.renameSync(replacement, file);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("replacement transcript");
			expect(output).not.toContain("old-model");
			expect(output).not.toContain("stale tool result");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

test("preserves viewer state across a transient unstable append snapshot", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-transient-snapshot-"));
	try {
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, source("observed", `${record("seed", "one\ntwo\nthree\nfour\nfive")}\n`));
		const overlay = observer(file);
		overlay.handleInput("\r");
		expect(rendered(overlay)).toContain("five");

		const originalFstat = fs.fstatSync;
		let calls = 0;
		const mockFstat = ((fd: number, options?: fs.StatOptions) => {
			calls++;
			if (calls === 2) fs.appendFileSync(file, " ");
			return originalFstat(fd, options);
		}) as typeof fs.fstatSync;
		const fstatSpy = spyOn(fs, "fstatSync").mockImplementation(mockFstat);
		try {
			overlay.refreshFromRegistry();
		} finally {
			fstatSpy.mockRestore();
		}

		expect(rendered(overlay)).toContain("five");
		overlay.refreshFromRegistry();
		expect(rendered(overlay)).toContain("five");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("clears cached output when the selected registry session disappears", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-missing-session-"));
	try {
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, source("observed", `${record("seed", "stale transcript")}\n`));
		let sessions: ObservableSession[] = [
			{
				id: "observed",
				kind: "subagent",
				label: "Observed",
				status: "active",
				sessionFile: file,
				order: 1,
				lastUpdate: 1,
			},
		];
		const mutableRegistry = { getSessions: () => sessions } as SessionObserverRegistry;
		const overlay = new SessionObserverOverlayComponent(mutableRegistry, () => {}, ["ctrl+s"]);
		expect(rendered(overlay)).toContain("stale transcript");
		sessions = [];
		overlay.refreshFromRegistry();
		const output = rendered(overlay);
		expect(output).not.toContain("stale transcript");
		expect(output).toContain("No transcript entries yet.");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("treats a concurrent short read as unstable and preserves viewer state", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-short-read-"));
	try {
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, source("observed", `${record("seed", "one\ntwo\nthree\nfour\nfive")}\n`));
		const overlay = observer(file);
		overlay.handleInput("\r");
		const originalRead = fs.readSync;
		let reads = 0;
		const mockRead = ((...args: unknown[]) => {
			reads++;
			if (reads === 1) return 0;
			return Reflect.apply(originalRead, fs, args) as number;
		}) as typeof fs.readSync;
		const readSpy = spyOn(fs, "readSync").mockImplementation(mockRead);
		try {
			overlay.refreshFromRegistry();
		} finally {
			readSpy.mockRestore();
		}
		expect(rendered(overlay)).toContain("five");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("SessionObserverOverlayComponent incremental projection", () => {
	test("reuses a no-change projection and incrementally appends multi-output messages", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-append-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("seed", "seed")}\n`));
			const overlay = observer(file);
			__sessionObserverProjectionCounters.reset();
			__sessionObserverProjectionCounters.enable();
			__transcriptViewerPerfCounters.reset();
			__transcriptViewerPerfCounters.enable();
			overlay.render(80);
			__transcriptViewerPerfCounters.reset();
			overlay.refreshFromRegistry();
			expect(__sessionObserverProjectionCounters.snapshot()).toEqual({
				projectionFullRuns: 0,
				projectionIncrementalRuns: 0,
				sourceMessagesProjected: 0,
				projectedEntriesAppended: 0,
				resultPatchCount: 0,
			});
			expect(__transcriptViewerPerfCounters.snapshot()).toMatchObject({
				layoutCacheHits: 1,
				layoutCacheMisses: 0,
			});

			fs.appendFileSync(
				file,
				`${assistantRecord("assistant", [
					{ type: "thinking", thinking: "considering" },
					{ type: "text", text: "answer" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "one" } },
				])}\n`,
			);
			overlay.refreshFromRegistry();
			const output = rendered(overlay);
			expect(output).toContain("considering");
			expect(output).toContain("answer");
			expect(output).not.toContain("[read]");
			expect(__sessionObserverProjectionCounters.snapshot()).toMatchObject({
				projectionFullRuns: 0,
				projectionIncrementalRuns: 1,
				sourceMessagesProjected: 1,
				projectedEntriesAppended: 3,
			});
		} finally {
			__sessionObserverProjectionCounters.disable();
			__transcriptViewerPerfCounters.disable();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("patches out-of-order tool results with eager byte parity and narrow layout invalidation", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-results-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const initial = `${record("seed", "seed")}\n${assistantRecord("assistant", [
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "one" } },
				{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "two" } },
			])}\n`;
			fs.writeFileSync(file, source("observed", initial));
			const overlay = observer(file);
			overlay.render(80);
			__sessionObserverProjectionCounters.reset();
			__sessionObserverProjectionCounters.enable();
			__transcriptViewerPerfCounters.reset();
			__transcriptViewerPerfCounters.enable();

			const results = `${toolResultRecord("result-2", "call-2", "second result")}\n${toolResultRecord("result-1", "call-1", "first result")}\n`;
			fs.appendFileSync(file, results);
			overlay.refreshFromRegistry();
			const actual = overlay.render(80).join("\n");
			const layout = __transcriptViewerPerfCounters.snapshot();
			const projection = __sessionObserverProjectionCounters.snapshot();
			const eager = observer(file).render(80).join("\n");
			expect(actual).toBe(eager);
			expect(Bun.stripANSI(actual)).toContain("Read (2)");
			expect(Bun.stripANSI(actual)).toContain("one");
			expect(Bun.stripANSI(actual)).toContain("two");
			expect(projection).toMatchObject({
				projectionFullRuns: 0,
				projectionIncrementalRuns: 1,
				resultPatchCount: 2,
			});
			expect(layout.layoutCacheHits).toBeGreaterThan(0);
			expect(layout.layoutCacheMisses).toBe(1);
		} finally {
			__sessionObserverProjectionCounters.disable();
			__transcriptViewerPerfCounters.disable();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("invalidates rich rows when an assistant component repaints after async image conversion", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-rich-repaint-"));
		const originalImageProtocol = TERMINAL.imageProtocol;
		try {
			const webpBase64 = Buffer.from(
				await Bun.file(path.join(import.meta.dir, "../../../assets/tool-image-fixture.webp")).arrayBuffer(),
			).toBase64();
			setTerminalImageProtocol(ImageProtocol.Kitty);
			const file = path.join(dir, "session.jsonl");
			const records = [
				assistantRecord("assistant-image", [
					{ type: "text", text: "Attached image" },
					{ type: "toolCall", id: "read-image", name: "read", arguments: { path: "fixture.webp" } },
				]),
				messageRecord("result-image", {
					role: "toolResult",
					toolCallId: "read-image",
					toolName: "read",
					content: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
					isError: false,
					timestamp: Date.now(),
				}),
			];
			await Bun.write(file, source("observed", `${records.join("\n")}\n`));

			const repainted = Promise.withResolvers<"repainted">();
			const timeout = Promise.withResolvers<"timeout">();
			const timer = setTimeout(() => timeout.resolve("timeout"), 1_000);
			timer.unref?.();
			const overlay = new SessionObserverOverlayComponent(
				registry({
					id: "observed",
					kind: "subagent",
					label: "Observed",
					status: "active",
					sessionFile: file,
					order: 1,
					lastUpdate: 1,
				}),
				() => {},
				["ctrl+s"],
				{
					requestRender: () => repainted.resolve("repainted"),
					render: {
						cwd: "/repo",
						showImages: true,
						ui: { requestRender: () => {}, requestLayoutRender: () => {} },
					},
				},
			);
			try {
				const before = overlay.renderEmbedded(100, 1_000).lines.join("\n");
				expect(Bun.stripANSI(before)).toContain("Attached image");
				expect(Bun.stripANSI(before)).toContain("[Image: image/webp]");
				expect(await Promise.race([repainted.promise, timeout.promise])).toBe("repainted");
				const after = overlay.renderEmbedded(100, 1_000).lines.join("\n");
				expect(after).toContain("\x1b_G");
				expect(Bun.stripANSI(after)).not.toContain("[Image: image/webp]");
				expect(Bun.stripANSI(after)).toContain("Attached image");
			} finally {
				clearTimeout(timer);
				overlay.dispose();
			}
		} finally {
			setTerminalImageProtocol(originalImageProtocol);
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("invalidates assistant layouts when PNG read images are appended incrementally", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-png-append-"));
		const originalImageProtocol = TERMINAL.imageProtocol;
		try {
			const pngBase64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
			setTerminalImageProtocol(null);
			const file = path.join(dir, "session.jsonl");
			await Bun.write(
				file,
				source(
					"observed",
					`${assistantRecord("assistant-png", [
						{ type: "text", text: "Attached PNG" },
						{ type: "toolCall", id: "read-png", name: "read", arguments: { path: "image.png" } },
					])}\n`,
				),
			);
			const overlay = new SessionObserverOverlayComponent(
				registry({
					id: "observed",
					kind: "subagent",
					label: "Observed",
					status: "active",
					sessionFile: file,
					order: 1,
					lastUpdate: 1,
				}),
				() => {},
				["ctrl+s"],
				{
					render: {
						cwd: "/repo",
						showImages: true,
						ui: { requestRender: () => {}, requestLayoutRender: () => {} },
					},
				},
			);
			try {
				const before = overlay.renderEmbedded(100, 1_000).lines.join("\n");
				expect(Bun.stripANSI(before)).toContain("Attached PNG");
				expect(Bun.stripANSI(before)).not.toContain("[Image: image/png]");
				await fsAsync.appendFile(
					file,
					`${messageRecord("result-png", {
						role: "toolResult",
						toolCallId: "read-png",
						toolName: "read",
						content: [{ type: "image", data: pngBase64, mimeType: "image/png" }],
						isError: false,
						timestamp: Date.now(),
					})}\n`,
				);
				overlay.refreshFromRegistry();
				const after = overlay.renderEmbedded(100, 1_000).lines.join("\n");
				expect(Bun.stripANSI(after)).toContain("[Image: image/png]");
				expect(Bun.stripANSI(after)).toContain("Attached PNG");
				expect(after).toContain(theme.status.success);
				expect(after).not.toContain(theme.status.pending);
			} finally {
				overlay.dispose();
			}
		} finally {
			setTerminalImageProtocol(originalImageProtocol);
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("includes result details in the live-tool signature", () => {
		const assignment = (text: string) => ({
			index: 0,
			id: "child-1",
			agent: "executor",
			status: "running",
			task: text,
			assignment: text,
			description: text,
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		});
		const liveTools: NonNullable<ObservableSession["liveTools"]> = new Map();
		const setDetails = (text: string) => {
			liveTools.set("task-live", {
				call: {
					type: "toolCall",
					id: "task-live",
					name: "task",
					arguments: { tasks: [{ assignment: text }] },
				} as never,
				result: {
					role: "toolResult",
					toolCallId: "task-live",
					toolName: "task",
					content: [{ type: "text", text: "Running 1 agents..." }],
					details: { projectAgentsDir: null, results: [], totalDurationMs: 0, progress: [assignment(text)] },
					isError: false,
					timestamp: 0,
				} as never,
			});
		};
		setDetails("Inspect alpha");
		const session: ObservableSession = {
			id: "live-details",
			kind: "subagent",
			label: "Live Details",
			status: "active",
			order: 1,
			lastUpdate: 1,
			liveTools,
		};
		const overlay = new SessionObserverOverlayComponent(registry(session), () => {}, ["ctrl+s"], {
			render: { cwd: "/repo" },
		});
		overlay.focusSession(session.id);
		try {
			const before = Bun.stripANSI(overlay.renderEmbedded(120, 1_000).lines.join("\n"));
			expect(before).toContain("Inspect alpha");
			setDetails("Inspect beta");
			overlay.refreshFromRegistry();
			const after = Bun.stripANSI(overlay.renderEmbedded(120, 1_000).lines.join("\n"));
			expect(after).toContain("Inspect beta");
			expect(after).not.toContain("Inspect alpha");
		} finally {
			overlay.dispose();
		}
	});

	test("rebuilds assistant children when thinking visibility is toggled", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-thinking-toggle-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await Bun.write(
				file,
				source(
					"observed",
					`${assistantRecord("assistant-thinking", [
						{ type: "thinking", thinking: "Secret reasoning block" },
						{ type: "text", text: "Answer paragraph" },
					])}\n`,
				),
			);
			const overlay = observer(file);
			try {
				const initial = Bun.stripANSI(overlay.renderEmbedded(100, 1_000).lines.join("\n"));
				expect(initial).toContain("Secret reasoning block");
				overlay.handleInput(" ");
				const collapsed = Bun.stripANSI(overlay.renderEmbedded(100, 1_000).lines.join("\n"));
				expect(collapsed).toContain("Thinking...");
				expect(collapsed).not.toContain("Secret reasoning block");
				overlay.handleInput(" ");
				const expanded = Bun.stripANSI(overlay.renderEmbedded(100, 1_000).lines.join("\n"));
				expect(expanded).toContain("Secret reasoning block");
			} finally {
				overlay.dispose();
			}
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("global tool expansion key updates the Hub transcript like normal chat", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-tool-expand-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const lines = Array.from({ length: 40 }, (_, index) => `TOOL-LINE-${String(index).padStart(3, "0")}`).join(
				"\n",
			);
			await Bun.write(
				file,
				source(
					"observed",
					`${assistantRecord("assistant-tool", [{ type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "print.lines" } }])}\n` +
						`${toolResultRecord("result-tool", "tool-1", lines)}\n`,
				),
			);
			let expanded = false;
			let toggles = 0;
			const overlay = new SessionObserverOverlayComponent(
				registry({
					id: "observed",
					kind: "subagent",
					label: "Observed",
					status: "active",
					sessionFile: file,
					order: 1,
					lastUpdate: 1,
				}),
				() => {},
				["ctrl+s"],
				{
					toolExpandKeys: ["ctrl+o"],
					onToggleToolExpand: () => {
						expanded = !expanded;
						toggles++;
					},
					render: { cwd: "/repo", toolOutputExpanded: () => expanded },
				},
			);
			overlay.focusSession("observed");
			try {
				const collapsed = Bun.stripANSI(overlay.renderEmbedded(100, 2_000).lines.join("\n"));
				expect(collapsed).not.toContain("TOOL-LINE-020");
				overlay.handleInput("\x0f");
				expect(toggles).toBe(1);
				const expandedView = Bun.stripANSI(overlay.renderEmbedded(100, 2_000).lines.join("\n"));
				expect(expandedView).toContain("TOOL-LINE-020");
				overlay.handleInput("\x0f");
				expect(toggles).toBe(2);
				const collapsedAgain = Bun.stripANSI(overlay.renderEmbedded(100, 2_000).lines.join("\n"));
				expect(collapsedAgain).not.toContain("TOOL-LINE-020");
			} finally {
				overlay.dispose();
			}
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("renders pending read calls before their results arrive", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-pending-read-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await Bun.write(
				file,
				source(
					"observed",
					`${assistantRecord("assistant-read", [
						{ type: "text", text: "Reading..." },
						{ type: "toolCall", id: "read-pending", name: "read", arguments: { path: "src/pending-read.ts" } },
					])}\n`,
				),
			);
			const overlay = observer(file);
			try {
				const text = overlay.renderEmbedded(100, 1_000).lines.join("\n");
				expect(Bun.stripANSI(text)).toContain("src/pending-read.ts");
				expect(text).toContain(theme.status.pending);
			} finally {
				overlay.dispose();
			}
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("preserves explicit collapsed state across component rebuilds", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-collapsed-rebuild-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await Bun.write(
				file,
				source(
					"observed",
					`${assistantRecord("assistant-thinking", [
						{ type: "thinking", thinking: "Secret reasoning block" },
						{ type: "text", text: "Answer paragraph" },
					])}\n`,
				),
			);
			const overlay = observer(file);
			try {
				overlay.renderEmbedded(100, 1_000);
				overlay.handleInput(" ");
				const collapsed = Bun.stripANSI(overlay.renderEmbedded(100, 1_000).lines.join("\n"));
				expect(collapsed).toContain("Thinking...");
				expect(collapsed).not.toContain("Secret reasoning block");
				await fsAsync.appendFile(file, `${record("follow-up", "new message")}\n`);
				overlay.refreshFromRegistry();
				const rebuilt = Bun.stripANSI(overlay.renderEmbedded(100, 1_000).lines.join("\n"));
				expect(rebuilt).toContain("Thinking...");
				expect(rebuilt).not.toContain("Secret reasoning block");
				expect(rebuilt).toContain("new message");
			} finally {
				overlay.dispose();
			}
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("keeps live tool progress partial during observed tool execution", () => {
		const liveTools: NonNullable<ObservableSession["liveTools"]> = new Map([
			[
				"custom-live",
				{
					call: {
						type: "toolCall",
						id: "custom-live",
						name: "custom_live",
						arguments: {},
					} as never,
					result: {
						role: "toolResult",
						toolCallId: "custom-live",
						toolName: "custom_live",
						content: [{ type: "text", text: "partial output" }],
						isError: false,
						timestamp: 0,
					} as never,
				},
			],
		]);
		const session: ObservableSession = {
			id: "live-partial",
			kind: "subagent",
			label: "Live Partial",
			status: "active",
			order: 1,
			lastUpdate: 1,
			liveTools,
		};
		const overlay = new SessionObserverOverlayComponent(registry(session), () => {}, ["ctrl+s"], {
			render: { cwd: "/repo" },
		});
		overlay.focusSession(session.id);
		try {
			const text = overlay.renderEmbedded(120, 1_000).lines.join("\n");
			expect(text).toContain(theme.status.pending);
			expect(text).not.toContain(theme.status.success);
			expect(Bun.stripANSI(text)).toContain("partial output");
		} finally {
			overlay.dispose();
		}
	});

	test("keeps orphan results on the eager path until resolved and rejects duplicate call ids", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-fallback-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("seed", "seed")}\n`));
			const overlay = observer(file);
			__sessionObserverProjectionCounters.reset();
			__sessionObserverProjectionCounters.enable();
			fs.appendFileSync(file, `${toolResultRecord("orphan", "missing", "orphan result")}\n`);
			overlay.refreshFromRegistry();
			expect(__sessionObserverProjectionCounters.snapshot().projectionFullRuns).toBe(1);

			fs.appendFileSync(
				file,
				`${assistantRecord("resolved", [{ type: "toolCall", id: "missing", name: "read", arguments: {} }])}\n`,
			);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).toContain("Read");
			expect(__sessionObserverProjectionCounters.snapshot().projectionFullRuns).toBe(2);

			fs.appendFileSync(
				file,
				`${assistantRecord("a1", [{ type: "toolCall", id: "duplicate", name: "read", arguments: {} }])}\n${assistantRecord("a2", [{ type: "toolCall", id: "duplicate", name: "read", arguments: {} }])}\n`,
			);
			overlay.refreshFromRegistry();
			expect(__sessionObserverProjectionCounters.snapshot().projectionFullRuns).toBe(3);
		} finally {
			__sessionObserverProjectionCounters.disable();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("resets projection state when cycling between observed sessions", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-cycle-"));
		try {
			const fileA = path.join(dir, "a.jsonl");
			const fileB = path.join(dir, "b.jsonl");
			const callA = assistantRecord("call-a", [
				{ type: "toolCall", id: "shared-call", name: "read", arguments: { path: "a" } },
			]);
			const callB = assistantRecord("call-b", [
				{ type: "toolCall", id: "shared-call", name: "read", arguments: { path: "b" } },
			]);
			fs.writeFileSync(
				fileA,
				source(
					"a",
					`${record("user-a", "session A only")}\n${callA}\n${toolResultRecord("result-a", "shared-call", "result A")}\n`,
				),
			);
			fs.writeFileSync(
				fileB,
				source(
					"b",
					`${record("user-b", "session B only")}\n${callB}\n${toolResultRecord("result-b", "shared-call", "result B")}\n`,
				),
			);
			const sessions: ObservableSession[] = [
				{
					id: "a",
					kind: "subagent",
					label: "Session A",
					status: "active",
					sessionFile: fileA,
					order: 1,
					lastUpdate: 2,
				},
				{
					id: "b",
					kind: "subagent",
					label: "Session B",
					status: "active",
					sessionFile: fileB,
					order: 2,
					lastUpdate: 1,
				},
			];
			const cycleRegistry = { getSessions: () => sessions } as unknown as SessionObserverRegistry;
			const overlay = new SessionObserverOverlayComponent(cycleRegistry, () => {}, ["ctrl+s"]);
			expect(rendered(overlay)).toContain("session A only");
			fs.appendFileSync(fileA, `${record("append-a", "A appended")}\n`);
			overlay.refreshFromRegistry();
			expect(rendered(overlay)).toContain("A appended");

			__sessionObserverProjectionCounters.reset();
			__sessionObserverProjectionCounters.enable();
			overlay.handleInput("]");
			const cycled = rendered(overlay);
			expect(cycled).toContain("session B only");
			expect(Bun.stripANSI(cycled)).toContain("Read b");
			expect(cycled).not.toContain("session A only");
			expect(Bun.stripANSI(cycled)).not.toContain("Read a");
			expect(__sessionObserverProjectionCounters.snapshot()).toMatchObject({
				projectionFullRuns: 1,
				projectionIncrementalRuns: 0,
			});

			fs.appendFileSync(fileB, `${record("append-b", "B appended once")}\n`);
			overlay.refreshFromRegistry();
			expect(occurrences(rendered(overlay), "B appended once")).toBe(1);
			expect(__sessionObserverProjectionCounters.snapshot().projectionIncrementalRuns).toBe(1);
		} finally {
			__sessionObserverProjectionCounters.disable();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

test("falls back to full projection for an appended v5 entry patch, then resumes incremental appends", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-entry-patch-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const header = JSON.stringify({
			type: "session",
			version: 5,
			id: "observed",
			timestamp: new Date().toISOString(),
		});
		fs.writeFileSync(file, `${header}\n${record("patched", "before patch")}\n`);
		const overlay = observer(file);
		expect(rendered(overlay)).toContain("before patch");
		__sessionObserverProjectionCounters.reset();
		__sessionObserverProjectionCounters.enable();

		const patchedMessage = { role: "user", content: "after patch", timestamp: Date.now() };
		fs.appendFileSync(
			file,
			`${JSON.stringify({ type: "entry_patch", entryId: "patched", patch: { message: patchedMessage } })}\n`,
		);
		overlay.refreshFromRegistry();
		const patchedOutput = rendered(overlay);
		expect(patchedOutput).toContain("after patch");
		expect(patchedOutput).not.toContain("before patch");
		expect(__sessionObserverProjectionCounters.snapshot()).toMatchObject({
			projectionFullRuns: 1,
			projectionIncrementalRuns: 0,
		});

		fs.appendFileSync(file, `${record("after-patch", "incremental after patch")}\n`);
		overlay.refreshFromRegistry();
		const finalOutput = rendered(overlay);
		expect(finalOutput).toContain("after patch");
		expect(occurrences(finalOutput, "incremental after patch")).toBe(1);
		expect(__sessionObserverProjectionCounters.snapshot()).toMatchObject({
			projectionFullRuns: 1,
			projectionIncrementalRuns: 1,
			sourceMessagesProjected: 2,
		});
	} finally {
		__sessionObserverProjectionCounters.disable();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("commits a standalone model change once and continues suffix projection", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-projection-model-change-"));
	try {
		const file = path.join(dir, "session.jsonl");
		fs.writeFileSync(file, source("observed", `${record("seed", "seed")}\n`));
		const overlay = observer(file);
		__sessionObserverProjectionCounters.reset();
		__sessionObserverProjectionCounters.enable();

		fs.appendFileSync(file, `${modelChangeRecord("new-model")}\n`);
		overlay.refreshFromRegistry();
		expect(rendered(overlay)).toContain("new-model");
		expect(__sessionObserverProjectionCounters.snapshot()).toEqual({
			projectionFullRuns: 0,
			projectionIncrementalRuns: 0,
			sourceMessagesProjected: 0,
			projectedEntriesAppended: 0,
			resultPatchCount: 0,
		});

		fs.appendFileSync(file, `${record("after-model", "after model change")}\n`);
		overlay.refreshFromRegistry();
		const output = rendered(overlay);
		expect(output).toContain("new-model");
		expect(occurrences(output, "after model change")).toBe(1);
		expect(__sessionObserverProjectionCounters.snapshot()).toMatchObject({
			projectionFullRuns: 0,
			projectionIncrementalRuns: 1,
			sourceMessagesProjected: 1,
			projectedEntriesAppended: 1,
		});
		overlay.refreshFromRegistry();
		expect(__sessionObserverProjectionCounters.snapshot().projectionIncrementalRuns).toBe(1);
	} finally {
		__sessionObserverProjectionCounters.disable();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("SessionObserverOverlayComponent stable position", () => {
	test("header position stays fixed while the selected subagent streams updates", () => {
		const eventBus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		registry.subscribeToEventBus(eventBus);

		const lifecycle: SubagentLifecyclePayload = {
			id: "a",
			agent: "executor",
			agentSource: "bundled",
			description: "Alpha",
			status: "started",
			index: 0,
		};
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle);
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, id: "b", description: "Beta", index: 1 });

		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
		overlay.focusSession("a");
		expect(rendered(overlay)).toContain("Alpha");
		expect(rendered(overlay)).toContain("(2/2)");

		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now + 10_000);
		try {
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				index: 0,
				agent: "executor",
				agentSource: "bundled",
				task: "test task",
				progress: {
					index: 0,
					id: "a",
					agent: "executor",
					agentSource: "bundled",
					status: "running",
					task: "test task",
					recentTools: [],
					recentOutput: [],
					toolCount: 1,
					tokens: 1,
					cost: 0,
					durationMs: 1,
				},
			});
		} finally {
			clock.mockRestore();
		}
		overlay.refreshFromRegistry();
		expect(rendered(overlay)).toContain("Alpha");
		expect(rendered(overlay)).toContain("(2/2)");
		expect(
			registry
				.getSessions()
				.filter(session => session.kind === "subagent")
				.map(session => session.id),
		).toEqual(["a", "b"]);

		// Recency is still used to pick the initial focus target.
		const fresh = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
		expect(rendered(fresh)).toContain("Alpha");
		expect(rendered(fresh)).toContain("(2/2)");
		registry.dispose();
	});
});
describe("SessionObserverOverlayComponent explicit refresh ownership", () => {
	test("surfaces an appended record through the registry onChange -> refreshFromRegistry wiring", () => {
		// Integration of the production source-refresh chain: a real EventBus drives a
		// real SessionObserverRegistry, and registry.onChange is wired to
		// overlay.refreshFromRegistry exactly as SelectorController.showSessionObserver
		// does. Because render() no longer refreshes unconditionally, this listener is
		// the sole thing that pulls appended records into view.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "observer-refresh-ownership-"));
		try {
			const file = path.join(dir, "session.jsonl");
			fs.writeFileSync(file, source("observed", `${record("one", "seed record")}\n`));

			const eventBus = new EventBus();
			const registry = new SessionObserverRegistry();
			registry.subscribeToEventBus(eventBus);

			const lifecycle: SubagentLifecyclePayload = {
				id: "observed",
				agent: "executor",
				agentSource: "bundled",
				description: "Observed",
				status: "started",
				sessionFile: file,
				index: 0,
			};
			// Seed the session via the lifecycle channel so the registry tracks it.
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, lifecycle);

			const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
			expect(rendered(overlay)).toContain("seed record");

			// Mirror SelectorController.showSessionObserver's wiring verbatim.
			const unsubscribe = registry.onChange(() => overlay.refreshFromRegistry());

			fs.appendFileSync(file, `${record("two", "appended via ownership")}\n`);

			const progress: AgentProgress = {
				index: 0,
				id: "observed",
				agent: "executor",
				agentSource: "bundled",
				status: "running",
				task: "test task",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			};
			const progressPayload: SubagentProgressPayload = {
				index: 0,
				agent: "executor",
				agentSource: "bundled",
				task: "test task",
				progress,
				sessionFile: file,
			};
			// Emitting an event (NOT a direct refreshFromRegistry call) must surface the
			// freshly appended record through the onChange wiring alone.
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressPayload);
			expect(rendered(overlay)).toContain("appended via ownership");

			// Listener cleanup: once unsubscribed a further event must not refresh, so a
			// third appended record stays invisible without any direct refresh call.
			unsubscribe();
			fs.appendFileSync(file, `${record("three", "post cleanup record")}\n`);
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, progressPayload);
			expect(rendered(overlay)).not.toContain("post cleanup record");

			registry.dispose();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("SessionObserverOverlayComponent hosted roster polling", () => {
	test("retries failed and running hosted state queries until terminal", async () => {
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		const turn = { clientRef: "turn", commandId: "command", turnId: "turn" };
		const child = {
			sessionId: "child",
			label: "Child",
			cwd: "/repo",
			hostState: "open" as const,
			handle: "handle",
			turn,
		};
		const outcomes = ["fail", "running", "terminal"] as const;
		let calls = 0;
		const service = {
			assertFocus() {},
			subscribeFocus() {
				return () => {};
			},
			async read() {
				return { entries: [], truncated: false, retentionGap: false };
			},
			async result() {
				const outcome = outcomes[calls++] ?? "terminal";
				if (outcome === "fail") throw new Error("query failed");
				return outcome === "running" ? { status: "in_flight" } : { status: "terminal_ok" };
			},
			async steer() {
				return "queued";
			},
			async prompt() {
				return turn;
			},
		};
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			startOnRoster: true,
			hosted: () => [child],
			service: service as never,
			requestRender: () => {},
		});
		const roster = () => overlay.renderHubRoster(80, 24, { focused: true }).join("\n");
		expect(roster()).toContain("Waiting");
		await Bun.sleep(0);
		expect(roster()).not.toContain("Finished");
		expect(roster()).toContain("Unavailable");
		expect(calls).toBe(1);
		overlay.refreshFromRegistry();
		await Bun.sleep(0);
		expect(calls).toBe(2);
		expect(roster()).toContain("Running");
		overlay.refreshFromRegistry();
		await Bun.sleep(0);
		expect(calls).toBe(3);
		expect(roster()).toContain("Finished");
		overlay.refreshFromRegistry();
		await Bun.sleep(0);
		expect(calls).toBe(3);
		overlay.dispose();
	});

	test("renders retained offline relations as nonterminal Offline", () => {
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		const child = {
			sessionId: "retained",
			label: "Retained",
			cwd: "/repo",
			hostState: "offline" as const,
		};
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			hosted: () => [child],
			requestRender: () => {},
		});
		const roster = overlay.renderHubRoster(80, 24, { focused: true }).join("\n");
		expect(roster).toContain("Offline");
		expect(roster).not.toContain("Closed");
	});

	test("derives closing, closed, and uncertain roster state from hostState instead of cached turn state", async () => {
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		const turn = { clientRef: "turn", commandId: "command", turnId: "turn" };
		const child = {
			sessionId: "child",
			label: "Child",
			cwd: "/repo",
			hostState: "open" as "open" | "closing" | "closed" | "uncertain",
			handle: "handle",
			turn,
		};
		const service = {
			assertFocus() {},
			subscribeFocus() {
				return () => {};
			},
			async read() {
				return { entries: [], truncated: false, retentionGap: false };
			},
			async result() {
				return { status: "terminal_ok" };
			},
			async steer() {
				return "queued";
			},
			async prompt() {
				return turn;
			},
		};
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			startOnRoster: true,
			hosted: () => [child],
			service: service as never,
			requestRender: () => {},
		});
		const roster = () => overlay.renderHubRoster(80, 24, { focused: true }).join("\n");
		await Bun.sleep(0);
		expect(roster()).toContain("Finished");
		child.hostState = "closing";
		overlay.refreshFromRegistry();
		expect(roster()).toContain("Waiting");
		expect(roster()).not.toContain("Finished");
		child.hostState = "closed";
		overlay.refreshFromRegistry();
		expect(roster()).toContain("Closed");
		expect(roster()).not.toContain("Finished");
		child.hostState = "uncertain";
		overlay.refreshFromRegistry();
		expect(roster()).toContain("Unavailable");
		expect(roster()).not.toContain("Finished");
		overlay.dispose();
	});
});

test("renders only the active branch of a forked session file", async () => {
	const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-branch-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const records = [
			messageRecord("root", { role: "user", content: "root shared message", timestamp: 1 }, null),
			messageRecord("abandoned", { role: "user", content: "abandoned branch marker", timestamp: 2 }, "root"),
			messageRecord("active", { role: "user", content: "active branch marker", timestamp: 3 }, "root"),
		];
		await Bun.write(file, source("observed", `${records.join("\n")}\n`));
		const overlay = observer(file);
		try {
			const output = Bun.stripANSI(rendered(overlay));
			expect(output).toContain("root shared message");
			expect(output).toContain("active branch marker");
			expect(output).not.toContain("abandoned branch marker");
		} finally {
			overlay.dispose();
		}
	} finally {
		await fsAsync.rm(dir, { recursive: true, force: true });
	}
});

test("renders the active compaction summary and excludes dropped history", async () => {
	const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-compaction-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const records = [
			messageRecord("old", { role: "user", content: "dropped history marker", timestamp: 1 }, null),
			messageRecord("kept", { role: "user", content: "kept history marker", timestamp: 2 }, "old"),
			JSON.stringify({
				type: "compaction",
				id: "compact",
				parentId: "kept",
				timestamp: new Date(3000).toISOString(),
				summary: "Detailed compaction summary body",
				shortSummary: "COMPACTION_SUMMARY_MARKER",
				firstKeptEntryId: "kept",
				tokensBefore: 500,
			}),
			messageRecord("after", { role: "user", content: "after compaction marker", timestamp: 4 }, "compact"),
		];
		await Bun.write(file, source("observed", `${records.join("\n")}\n`));
		const overlay = observer(file);
		try {
			const output = Bun.stripANSI(rendered(overlay));
			expect(output).toContain("COMPACTION_SUMMARY_MARKER");
			expect(output).toContain("kept history marker");
			expect(output).toContain("after compaction marker");
			expect(output).not.toContain("dropped history marker");
		} finally {
			overlay.dispose();
		}
	} finally {
		await fsAsync.rm(dir, { recursive: true, force: true });
	}
});

test("migrates legacy session entries before rendering the Hub transcript", () => {
	const fixture = path.resolve(import.meta.dirname, "fixtures/before-compaction.jsonl");
	const overlay = observer(fixture);
	try {
		const output = Bun.stripANSI(overlay.renderEmbedded(120, 10_000).lines.join("\n"));
		expect(output).not.toContain("No transcript entries yet.");
		expect(output).toContain("can leave it");
	} finally {
		overlay.dispose();
	}
});

test("renders the main session active leaf after tree navigation without a new entry", async () => {
	const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-leaf-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const records = [
			messageRecord("root", { role: "user", content: "root shared message", timestamp: 1 }, null),
			messageRecord("earlier", { role: "user", content: "selected earlier marker", timestamp: 2 }, "root"),
			messageRecord("tail", { role: "user", content: "abandoned tail marker", timestamp: 3 }, "earlier"),
		];
		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "main-session",
			cwd: "/repo",
			timestamp: new Date().toISOString(),
		});
		await Bun.write(file, `${header}\n${records.join("\n")}\n`);
		const manager = await SessionManager.open(file);
		try {
			const mainRegistry = registry({
				id: "main",
				kind: "main",
				label: "Main Session",
				status: "active",
				sessionFile: file,
				order: 0,
				lastUpdate: 1,
			});
			const overlay = new SessionObserverOverlayComponent(mainRegistry, () => {}, [], {
				startOnRoster: true,
				render: { cwd: "/repo", getLeafId: () => manager.getLeafId() },
			});
			try {
				const view = () => Bun.stripANSI(overlay.renderHubDetail(120, 60, { previewKey: "main" }).join("\n"));
				manager.branch("earlier");
				expect(manager.getLeafId()).toBe("earlier");
				const before = view();
				expect(before).toContain("root shared message");
				expect(before).toContain("selected earlier marker");
				expect(before).not.toContain("abandoned tail marker");
				manager.branch("tail");
				expect(manager.getLeafId()).toBe("tail");
				overlay.refreshFromRegistry();
				const after = view();
				expect(after).toContain("abandoned tail marker");
			} finally {
				overlay.dispose();
			}
		} finally {
			await manager.close();
		}
	} finally {
		await fsAsync.rm(dir, { recursive: true, force: true });
	}
});

test("reuses historical tool components across live assistant updates", async () => {
	const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-rich-reuse-"));
	try {
		const file = path.join(dir, "session.jsonl");
		await Bun.write(
			file,
			source(
				"observed",
				`${assistantRecord("assistant", [
					{ type: "text", text: "historical assistant" },
					{ type: "toolCall", id: "tool-history", name: "bash", arguments: { command: "echo history" } },
				])}\n${messageRecord("result", {
					role: "toolResult",
					toolCallId: "tool-history",
					toolName: "bash",
					content: [{ type: "text", text: "history output" }],
					isError: false,
					timestamp: Date.now(),
				})}\n`,
			),
		);
		const session: ObservableSession = {
			id: "observed",
			kind: "subagent",
			label: "Observed",
			status: "active",
			sessionFile: file,
			order: 1,
			lastUpdate: 1,
		};
		const overlay = new SessionObserverOverlayComponent(registry(session), () => {}, ["ctrl+s"], {
			render: { cwd: "/repo", ui: { requestRender: () => {}, requestLayoutRender: () => {} } },
		});
		const disposeSpy = spyOn(ToolExecutionComponent.prototype, "dispose");
		try {
			expect(Bun.stripANSI(rendered(overlay))).toContain("history output");
			session.liveMessage = {
				role: "assistant",
				content: [{ type: "text", text: "live delta one" }],
				timestamp: Date.now(),
				model: "test-model",
			} as ObservableSession["liveMessage"];
			overlay.refreshFromRegistry();
			expect(Bun.stripANSI(rendered(overlay))).toContain("live delta one");
			expect(disposeSpy).not.toHaveBeenCalled();

			session.liveMessage = {
				role: "assistant",
				content: [{ type: "text", text: "live delta two" }],
				timestamp: Date.now(),
				model: "test-model",
			} as ObservableSession["liveMessage"];
			overlay.refreshFromRegistry();
			expect(Bun.stripANSI(rendered(overlay))).toContain("live delta two");
			expect(disposeSpy).not.toHaveBeenCalled();
		} finally {
			disposeSpy.mockRestore();
			overlay.dispose();
		}
	} finally {
		await fsAsync.rm(dir, { recursive: true, force: true });
	}
});

test("applies live updates to a persisted running background task", async () => {
	const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "observer-background-live-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const call = {
			type: "toolCall" as const,
			id: "tool-bg",
			name: "task",
			arguments: { agent: "executor", tasks: [{ id: "task-1", description: "background task" }] },
		};
		const taskDetails = (state: "running" | "completed", marker: string) => ({
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: [
				{
					index: 0,
					id: "child-1",
					agent: "executor",
					status: state === "completed" ? "completed" : "running",
					task: marker,
					assignment: marker,
					description: marker,
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					tokens: 0,
					cost: 0,
					durationMs: 0,
				},
			],
			async: { state, jobId: "job-bg", type: "task" },
		});
		await Bun.write(
			file,
			source(
				"observed",
				`${assistantRecord("assistant", [call])}\n${messageRecord("result", {
					role: "toolResult",
					toolCallId: "tool-bg",
					toolName: "task",
					content: [{ type: "text", text: "Initial background result" }],
					details: taskDetails("running", "INITIAL_BG_PROGRESS"),
					isError: false,
					timestamp: Date.now(),
				})}\n`,
			),
		);
		const session: ObservableSession = {
			id: "observed",
			kind: "subagent",
			label: "Observed",
			status: "active",
			sessionFile: file,
			order: 1,
			lastUpdate: 1,
		};
		const overlay = new SessionObserverOverlayComponent(registry(session), () => {}, ["ctrl+s"], {
			render: { cwd: "/repo", ui: { requestRender: () => {}, requestLayoutRender: () => {} } },
		});
		try {
			expect(Bun.stripANSI(rendered(overlay))).toContain("INITIAL_BG_PROGRESS");
			session.liveTools = new Map([
				[
					"tool-bg",
					{
						call,
						result: {
							role: "toolResult",
							toolCallId: "tool-bg",
							toolName: "task",
							content: [{ type: "text", text: "Running progress" }],
							details: taskDetails("running", "UPDATED_BG_PROGRESS"),
							isError: false,
							timestamp: 2,
						},
					},
				],
			]);
			overlay.refreshFromRegistry();
			let view = Bun.stripANSI(rendered(overlay));
			expect(view).toContain("UPDATED_BG_PROGRESS");
			expect(view).not.toContain("INITIAL_BG_PROGRESS");

			session.liveTools.set("tool-bg", {
				call,
				result: {
					role: "toolResult",
					toolCallId: "tool-bg",
					toolName: "task",
					content: [{ type: "text", text: "Background task completed" }],
					details: taskDetails("completed", "COMPLETED_BG_PROGRESS"),
					isError: false,
					timestamp: 3,
				},
			});
			overlay.refreshFromRegistry();
			view = Bun.stripANSI(rendered(overlay));
			expect(view).toContain("COMPLETED_BG_PROGRESS");
			expect(view).not.toContain("UPDATED_BG_PROGRESS");
		} finally {
			overlay.dispose();
		}
	} finally {
		await fsAsync.rm(dir, { recursive: true, force: true });
	}
});

describe("SessionObserverOverlayComponent hosted close settlement", () => {
	for (const scenario of [
		{ name: "unfinished turn", resultStatus: "in_flight" as const, expected: "Subagent failed" },
		{ name: "terminal turn", resultStatus: "terminal_ok" as const, expected: "Result submitted." },
	]) {
		test(`settles a pending yield when the hosted session closes (${scenario.name})`, async () => {
			const registry = new SessionObserverRegistry();
			registry.setMainSession();
			const turn = { clientRef: "turn", commandId: "command", turnId: "turn" };
			let hostState: "open" | "closed" = "open";
			const service = {
				assertFocus() {},
				subscribeFocus() {
					return () => {};
				},
				async read() {
					return {
						entries: [
							{
								id: "entry-yield",
								text: JSON.stringify({
									role: "assistant",
									body: "",
									content: [
										{
											type: "toolCall",
											id: "yield-pending",
											name: "yield",
											arguments: { result: { data: { key: "RAW_PENDING" } } },
										},
									],
									api: "openai-completions",
									provider: "openai",
									model: "test-model",
									stopReason: "toolUse",
									timestamp: 1,
								}),
							},
						],
						truncated: false,
						retentionGap: false,
					};
				},
				async result() {
					return { status: scenario.resultStatus };
				},
				async steer() {
					return "queued";
				},
				async prompt() {
					return turn;
				},
			};
			const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
				hosted: () => [{ sessionId: "child", label: "Child", cwd: "/repo", hostState, handle: "handle", turn }],
				service: service as never,
				requestRender: () => {},
			});
			for (let i = 0; i < 3; i++) await Bun.sleep(0);
			const view = () => Bun.stripANSI(overlay.render(100).join("\n"));
			try {
				if (scenario.resultStatus === "in_flight") expect(view()).not.toContain(scenario.expected);
				else expect(view()).toContain(scenario.expected);
				hostState = "closed";
				overlay.refreshFromRegistry();
				const closed = view();
				expect(closed).toContain(scenario.expected);
				expect(closed).not.toContain("RAW_PENDING");
			} finally {
				overlay.dispose();
			}
		});
	}

	test("renders a loading placeholder instead of a blank transcript while a hosted focus loads", async () => {
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		const turn = { clientRef: "loading-turn", commandId: "command", turnId: "loading-turn" };
		const service = {
			assertFocus() {},
			subscribeFocus() {
				return () => {};
			},
			read() {
				return new Promise(() => {});
			},
			async result() {
				return { status: "terminal_ok" as const };
			},
			async steer() {
				return "queued";
			},
			async prompt() {
				return turn;
			},
		};
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			hosted: () => [
				{
					sessionId: "loading-child",
					label: "Loading child",
					cwd: "/repo",
					hostState: "open",
					handle: "loading-handle",
					turn,
				},
			],
			service: service as never,
			requestRender: () => {},
		});
		try {
			expect(overlay.focusChild("loading-handle")).toBe(true);
			for (let i = 0; i < 3; i++) await Bun.sleep(0);
			const view = Bun.stripANSI(overlay.render(100).join("\n"));
			expect(view).toContain("Loading transcript…");
		} finally {
			overlay.dispose();
		}
	});
});

test("hosted attach copy refuses non-canonical child session ids", () => {
	const copied: string[] = [];
	const realRegistry = new SessionObserverRegistry();
	realRegistry.setMainSession();
	const turn = { clientRef: "ref", commandId: "cmd", turnId: "turn" };
	const overlay = new SessionObserverOverlayComponent(realRegistry, () => {}, [], {
		startOnRoster: true,
		hosted: () => [
			{
				sessionId: "crafted;touch /tmp/pwn",
				label: "Crafted child",
				cwd: "/repo",
				hostState: "offline" as const,
				handle: "crafted-handle",
				turn,
			},
		],
		requestRender: () => {},
		copyToClipboard: text => {
			copied.push(text);
		},
	});
	try {
		expect(overlay.focusChild("crafted-handle")).toBe(true);
		expect(overlay.attachActionHint()).toBe("");
		const view = Bun.stripANSI(overlay.render(120).join("\n"));
		expect(view).not.toContain("gjc attach");
		overlay.handleInput("a");
		expect(copied).toEqual([]);
	} finally {
		overlay.dispose();
	}
});

test("hosted attach copy hides the command for closed children", () => {
	const copied: string[] = [];
	const realRegistry = new SessionObserverRegistry();
	realRegistry.setMainSession();
	const turn = { clientRef: "ref", commandId: "cmd", turnId: "turn" };
	const overlay = new SessionObserverOverlayComponent(realRegistry, () => {}, [], {
		startOnRoster: true,
		hosted: () => [
			{
				sessionId: "closed-child",
				label: "Closed child",
				cwd: "/repo",
				hostState: "closed" as const,
				handle: "closed-handle",
				turn,
			},
		],
		requestRender: () => {},
		copyToClipboard: text => {
			copied.push(text);
		},
	});
	try {
		expect(overlay.focusChild("closed-handle")).toBe(true);
		expect(overlay.attachActionHint()).toBe("");
		const view = Bun.stripANSI(overlay.render(120).join("\n"));
		expect(view).not.toContain("gjc attach");
		overlay.handleInput("a");
		expect(copied).toEqual([]);
		expect(Bun.stripANSI(overlay.render(120).join("\n"))).toContain(
			"Attach command unavailable for a closed child session.",
		);
	} finally {
		overlay.dispose();
	}
});
