import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import {
	__sessionObserverPathCounters,
	__sessionObserverProjectionCounters,
	SessionObserverOverlayComponent,
} from "../src/modes/components/session-observer-overlay";
import {
	__transcriptViewerPerfCounters,
	type TranscriptViewerEntry,
	TranscriptViewerOverlay,
} from "../src/modes/components/transcript-viewer-overlay";
import type { ObservableSession, SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { getThemeByName, initTheme, setThemeInstance, theme } from "../src/modes/theme/theme";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});

function record(id: string, parentId: string | null, message: Record<string, unknown>): string {
	return `${JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: new Date().toISOString(),
		message,
	})}\n`;
}

function buildTranscript(): { content: string; lastId: string } {
	const header = `${JSON.stringify({
		type: "session",
		version: 3,
		id: "hot-path-session",
		timestamp: "2025-01-01T00:00:00.000Z",
		cwd: "/workspace",
	})}\n`;
	let content = header;
	let parentId: string | null = null;
	const push = (id: string, message: Record<string, unknown>) => {
		content += record(id, parentId, message);
		parentId = id;
	};
	for (let index = 0; index < 8; index++) {
		push(`user-${index}`, { role: "user", content: `history user ${index}`, timestamp: 10 + index });
		push(`assistant-${index}`, {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `thinking ${index}` },
				{ type: "text", text: `assistant body ${index}\n\`\`\`ts\nconst value = ${index};\n\`\`\`` },
				{ type: "toolCall", id: `call-${index}`, name: "bash", arguments: { command: `echo ${index}` } },
			],
			timestamp: 100 + index,
			model: "test-model",
		});
		push(`result-${index}`, {
			role: "toolResult",
			toolCallId: `call-${index}`,
			toolName: "bash",
			content: [{ type: "text", text: `result output ${index}` }],
			isError: false,
			timestamp: 200 + index,
		});
	}
	push("end-user", { role: "user", content: "END-MARKER", timestamp: 999 });
	return { content, lastId: parentId! };
}

function makeOverlay(session: ObservableSession): SessionObserverOverlayComponent {
	const registry = {
		getSessions: () => [session],
		onChange: () => () => {},
		setMainSession: () => {},
		getActiveSubagentCount: () => 1,
	} as unknown as SessionObserverRegistry;
	return new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
		deferTranscriptLoad: true,
		initialKey: "Task:observed",
		render: {
			cwd: "/repo",
			hideThinkingBlock: false,
			toolOutputExpanded: false,
			showImages: false,
			readToolResultPreview: false,
			editFuzzyThreshold: 0.95,
			editAllowFuzzy: true,
			ui: { requestRender: () => {}, requestLayoutRender: () => {}, getLiveTranscriptRowBudget: () => 2048 },
		},
	});
}

async function waitFor(predicate: () => boolean, attempts = 1_000): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	if (!predicate()) throw new Error("condition was not reached");
}

function enableCounters(): void {
	__sessionObserverProjectionCounters.reset();
	__sessionObserverProjectionCounters.enable();
	__sessionObserverPathCounters.reset();
	__sessionObserverPathCounters.enable();
	__transcriptViewerPerfCounters.reset();
	__transcriptViewerPerfCounters.enable();
}

function disableCounters(): void {
	__sessionObserverProjectionCounters.disable();
	__sessionObserverPathCounters.disable();
	__transcriptViewerPerfCounters.disable();
}

async function tempSession(): Promise<{ file: string; lastId: string; cleanup: () => Promise<void> }> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-hub-hot-path-"));
	const file = path.join(directory, "session.jsonl");
	const built = buildTranscript();
	await Bun.write(file, built.content);
	return {
		file,
		lastId: built.lastId,
		cleanup: () => fs.rm(directory, { recursive: true, force: true }),
	};
}

function observedSession(file: string): ObservableSession {
	return {
		id: "observed",
		kind: "subagent",
		label: "Observed",
		status: "active",
		sessionFile: file,
		order: 1,
		lastUpdate: 1,
	};
}

describe("Agent Hub transcript hot path counters", () => {
	test("deferred appends extend the rich prefix and keep historical layouts", async () => {
		const { file, lastId, cleanup } = await tempSession();
		const session = observedSession(file);
		const overlay = makeOverlay(session);
		try {
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("END-MARKER"));
			const entriesBefore = overlay.selectedEntryId;
			expect(entriesBefore).toBeDefined();

			enableCounters();
			let parent = lastId;
			for (let index = 0; index < 2; index++) {
				const id = `append-${index}`;
				await fs.appendFile(file, record(id, parent, { role: "user", content: `APPEND-${index}`, timestamp: 1 }));
				parent = id;
				overlay.refreshFromRegistry();
				await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes(`APPEND-${index}`));
			}

			const pathCounters = __sessionObserverPathCounters.snapshot();
			const projection = __sessionObserverProjectionCounters.snapshot();
			const viewer = __transcriptViewerPerfCounters.snapshot();
			expect(pathCounters.richPrefixBuilds).toBe(0);
			expect(pathCounters.richPrefixExtensions).toBe(2);
			expect(pathCounters.entriesRecomputes).toBe(2);
			expect(projection).toMatchObject({
				projectionFullRuns: 0,
				projectionIncrementalRuns: 2,
			});
			expect(viewer.layoutCacheMisses).toBe(2);
			expect(viewer.layoutCacheHits).toBeGreaterThan(0);
			const output = overlay.renderHubDetail(120, 40).join("\n");
			expect(output).toContain("APPEND-0");
			expect(output).toContain("APPEND-1");
		} finally {
			disableCounters();
			overlay.dispose();
			await cleanup();
		}
	});

	test("a no-change deferred refresh does not rebuild viewer layouts", async () => {
		const { file, cleanup } = await tempSession();
		const session = observedSession(file);
		const overlay = makeOverlay(session);
		try {
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("END-MARKER"));
			enableCounters();
			for (let index = 0; index < 4; index++) {
				overlay.refreshFromRegistry();
				overlay.renderHubDetail(120, 40);
			}
			await Bun.sleep(10);
			const viewer = __transcriptViewerPerfCounters.snapshot();
			const pathCounters = __sessionObserverPathCounters.snapshot();
			expect(viewer.refreshRuns).toBe(0);
			expect(viewer.rebuildRuns).toBe(0);
			expect(viewer.layoutCacheHits).toBe(0);
			expect(pathCounters.entriesRecomputes).toBe(0);
		} finally {
			disableCounters();
			overlay.dispose();
			await cleanup();
		}
	});

	test("streaming live assistant updates rebuild only the suffix", async () => {
		const { file, cleanup } = await tempSession();
		const session = observedSession(file);
		const overlay = makeOverlay(session);
		try {
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("END-MARKER"));
			enableCounters();
			for (let index = 0; index < 3; index++) {
				session.liveMessage = {
					role: "assistant",
					content: [{ type: "text", text: `STREAM-${index}` }],
					timestamp: 1_000 + index,
					model: "test-model",
				} as ObservableSession["liveMessage"];
				overlay.refreshFromRegistry();
				const output = overlay.renderHubDetail(120, 40).join("\n");
				expect(output).toContain(`STREAM-${index}`);
			}
			const pathCounters = __sessionObserverPathCounters.snapshot();
			const viewer = __transcriptViewerPerfCounters.snapshot();
			expect(pathCounters.richPrefixBuilds).toBe(0);
			expect(pathCounters.richSuffixBuilds).toBe(3);
			expect(pathCounters.entriesRecomputes).toBe(3);
			expect(viewer.layoutCacheMisses).toBe(3);
			expect(viewer.layoutCacheHits).toBeGreaterThan(0);

			// A deferred refresh with the same live message object must reuse the cached entries.
			const before = __transcriptViewerPerfCounters.snapshot();
			overlay.refreshFromRegistry();
			await Bun.sleep(5);
			const after = __transcriptViewerPerfCounters.snapshot();
			expect(after.rebuildRuns).toBe(before.rebuildRuns);
			expect(__sessionObserverPathCounters.snapshot().richSuffixBuilds).toBe(3);
		} finally {
			disableCounters();
			overlay.dispose();
			await cleanup();
		}
	});

	test("theme change during a preserving refresh rerenders the reused prefix", async () => {
		const original = theme;
		try {
			const historyEntry: TranscriptViewerEntry = {
				id: "history",
				kind: "notice",
				label: "history",
				payload: { text: "history", metadata: { kind: "notice" }, source: "history" },
				foldable: false,
				renderMainVersion: "v1",
				renderMainLines: () => [theme.fg("accent", "history")],
			};
			const appendedEntry: TranscriptViewerEntry = {
				id: "appended",
				kind: "notice",
				label: "appended",
				payload: { text: "appended", metadata: { kind: "notice" }, source: "appended" },
				foldable: false,
				renderMainVersion: "v1",
				renderMainLines: () => [theme.fg("accent", "appended")],
			};
			let entries = [historyEntry];
			const viewer = new TranscriptViewerOverlay({
				getEntries: () => entries,
				onClose: () => {},
			});
			viewer.render(80);
			const other = await getThemeByName("blue-crab");
			expect(other).toBeDefined();
			const oldAccent = theme.fg("accent", "history");
			enableCounters();
			setThemeInstance(other!);
			const newAccent = theme.fg("accent", "history");
			expect(newAccent).not.toBe(oldAccent);
			entries = [historyEntry, appendedEntry];
			viewer.refresh(undefined, true);
			const perf = __transcriptViewerPerfCounters.snapshot();
			expect(perf.rebuildRuns).toBe(1);
			expect(perf.layoutCacheHits).toBe(0);
			expect(perf.layoutCacheMisses).toBe(2);
			const output = viewer.render(80).join("\n");
			expect(output).toContain(newAccent);
			expect(output).not.toContain(oldAccent);
		} finally {
			setThemeInstance(original);
			disableCounters();
		}
	});

	test("settlement changes do not invalidate cached history layouts", async () => {
		const { file, cleanup } = await tempSession();
		const session = observedSession(file);
		const overlay = makeOverlay(session);
		try {
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("END-MARKER"));
			enableCounters();
			session.progress = {
				extractedToolData: { yield: [{ data: "settled result", status: "success" }] },
			} as unknown as ObservableSession["progress"];
			overlay.refreshFromRegistry();
			const output = overlay.renderHubDetail(120, 40).join("\n");
			expect(output).toContain("END-MARKER");
			const pathCounters = __sessionObserverPathCounters.snapshot();
			const viewer = __transcriptViewerPerfCounters.snapshot();
			expect(pathCounters.richPrefixBuilds).toBe(0);
			expect(viewer.layoutCacheHits).toBeGreaterThan(0);
			expect(viewer.layoutCacheMisses).toBeLessThanOrEqual(1);
		} finally {
			disableCounters();
			overlay.dispose();
			await cleanup();
		}
	});
});
