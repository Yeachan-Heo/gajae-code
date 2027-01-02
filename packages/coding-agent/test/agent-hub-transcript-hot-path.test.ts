import { beforeAll, describe, expect, spyOn, test } from "bun:test";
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

function rawRecord(recordBody: Record<string, unknown>): string {
	return `${JSON.stringify(recordBody)}\n`;
}

function ircRecords(parentId: string): { content: string; lastId: string; marker: string } {
	const records = [
		rawRecord({
			type: "message",
			id: "irc-call",
			parentId,
			timestamp: "2025-01-01T00:00:02.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "irc-1", name: "irc", arguments: { op: "send", to: "peer", message: "hi" } },
				],
				timestamp: 2,
			},
		}),
		rawRecord({
			type: "message",
			id: "irc-result",
			parentId: "irc-call",
			timestamp: "2025-01-01T00:00:03.000Z",
			message: {
				role: "toolResult",
				toolCallId: "irc-1",
				toolName: "irc",
				content: [{ type: "text", text: "sent" }],
				isError: false,
				timestamp: 3,
			},
		}),
		rawRecord({
			type: "custom_message",
			id: "irc-incoming",
			parentId: "irc-result",
			timestamp: "2025-01-01T00:00:04.000Z",
			customType: "irc:incoming",
			content: "hello",
			display: true,
			attribution: "agent",
			details: { observationId: "obs-1", from: "peer", message: "hello", toolCallId: "irc-1" },
		}),
		rawRecord({
			type: "message",
			id: "irc-end",
			parentId: "irc-incoming",
			timestamp: "2025-01-01T00:00:05.000Z",
			message: { role: "user", content: "IRC-END-MARKER", timestamp: 5 },
		}),
	].join("");
	return { content: records, lastId: "irc-end", marker: "IRC-END-MARKER" };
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

function makeOverlay(
	session: ObservableSession,
	options: { deferTranscriptLoad?: boolean; requestRender?: () => void } = {},
): SessionObserverOverlayComponent {
	const registry = {
		getSessions: () => [session],
		onChange: () => () => {},
		setMainSession: () => {},
		getActiveSubagentCount: () => 1,
	} as unknown as SessionObserverRegistry;
	return new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
		deferTranscriptLoad: options.deferTranscriptLoad ?? true,
		initialKey: "Task:observed",
		requestRender: options.requestRender ?? (() => {}),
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

	test("IRC observation presence is retained across incremental prefix extensions", async () => {
		const { file, lastId, cleanup } = await tempSession();
		const session = observedSession(file);
		const sendRecords =
			rawRecord({
				type: "message",
				id: "split-irc-call",
				parentId: lastId,
				timestamp: "2025-01-01T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "split-irc",
							name: "irc",
							arguments: { op: "send", to: "peer", message: "hi" },
						},
					],
					timestamp: 2,
				},
			}) +
			rawRecord({
				type: "message",
				id: "split-irc-result",
				parentId: "split-irc-call",
				timestamp: "2025-01-01T00:00:03.000Z",
				message: {
					role: "toolResult",
					toolCallId: "split-irc",
					toolName: "irc",
					content: [{ type: "text", text: "sent" }],
					isError: false,
					timestamp: 3,
				},
			});
		await fs.appendFile(file, sendRecords);
		const overlay = makeOverlay(session);
		let fresh: SessionObserverOverlayComponent | undefined;
		try {
			await waitFor(() => overlay.selectedEntryId !== undefined);
			enableCounters();
			const incomingRecords =
				rawRecord({
					type: "custom_message",
					id: "split-irc-incoming",
					parentId: "split-irc-result",
					timestamp: "2025-01-01T00:00:04.000Z",
					customType: "irc:incoming",
					content: "hello",
					display: true,
					attribution: "agent",
					details: { observationId: "obs-split", from: "peer", message: "hello", toolCallId: "split-irc" },
				}) +
				rawRecord({
					type: "message",
					id: "split-irc-end",
					parentId: "split-irc-incoming",
					timestamp: "2025-01-01T00:00:05.000Z",
					message: { role: "user", content: "PARITY-IRC-SPLIT-END", timestamp: 5 },
				});
			await fs.appendFile(file, incomingRecords);
			overlay.refreshFromRegistry();
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("PARITY-IRC-SPLIT-END"));
			expect(__sessionObserverPathCounters.snapshot().richPrefixExtensions).toBe(1);
			const incrementalLines = overlay.renderEmbedded(120, 10_000, 0).lines;
			fresh = makeOverlay(session);
			await waitFor(() => fresh!.renderHubDetail(120, 40).join("\n").includes("PARITY-IRC-SPLIT-END"));
			const freshLines = fresh.renderEmbedded(120, 10_000, 0).lines;
			expect(incrementalLines).toEqual(freshLines);
		} finally {
			disableCounters();
			fresh?.dispose();
			overlay.dispose();
			await cleanup();
		}
	});

	test("repaint requested during an incremental prefix extension is deferred and not lost", async () => {
		const { file, lastId, cleanup } = await tempSession();
		const session = observedSession(file);
		let renderRequests = 0;
		const overlay = makeOverlay(session, {
			deferTranscriptLoad: false,
			requestRender: () => {
				renderRequests++;
			},
		});
		const originalRefresh = SessionObserverOverlayComponent.prototype.refresh;
		let refreshDepth = 0;
		let maxRefreshDepth = 0;
		let refreshCalls = 0;
		const refreshSpy = spyOn(SessionObserverOverlayComponent.prototype, "refresh").mockImplementation(function (
			this: SessionObserverOverlayComponent,
			...args: Parameters<typeof originalRefresh>
		) {
			refreshDepth++;
			refreshCalls++;
			maxRefreshDepth = Math.max(maxRefreshDepth, refreshDepth);
			try {
				return originalRefresh.apply(this, args);
			} finally {
				refreshDepth--;
			}
		});
		try {
			overlay.refreshFromRegistry();
			await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("END-MARKER"));
			enableCounters();
			const appended = ircRecords(lastId);
			await fs.appendFile(file, appended.content);
			const renderRequestsBefore = renderRequests;
			const refreshCallsBefore = refreshCalls;
			overlay.refreshFromRegistry();
			const renderRequestsDuringRefresh = renderRequests;
			await waitFor(() => renderRequests > renderRequestsBefore);
			const output = overlay.renderHubDetail(120, 40).join("\n");
			const pathCounters = __sessionObserverPathCounters.snapshot();
			expect(pathCounters.richPrefixExtensions).toBe(1);
			expect(pathCounters.richPrefixBuilds).toBe(0);
			expect(maxRefreshDepth).toBe(1);
			expect(refreshCalls).toBe(refreshCallsBefore + 1);
			expect(renderRequestsDuringRefresh).toBe(renderRequestsBefore);
			expect(renderRequests).toBe(renderRequestsBefore + 1);
			expect(output).toContain(appended.marker);
		} finally {
			refreshSpy.mockRestore();
			disableCounters();
			overlay.dispose();
			await cleanup();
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
