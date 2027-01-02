/**
 * Benchmark: Agent Hub transcript path (session-observer-overlay + TranscriptViewerOverlay).
 *
 * Generates deterministic synthetic session JSONL files (many tool results, long
 * code blocks, compaction) and measures the Hub hot-path scenarios:
 * first open, roster Main -> other -> Main, one append while open, streaming
 * live message, paint-only spinner tick, and scrolling.
 *
 * Usage:
 *   bun run packages/coding-agent/bench/agent-hub-transcript-path.bench.ts --sizes 1,20,100
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import {
	__sessionObserverPathCounters,
	__sessionObserverProjectionCounters,
	SessionObserverOverlayComponent,
	type SessionObserverPathCountersSnapshot,
	type SessionObserverProjectionCountersSnapshot,
} from "../src/modes/components/session-observer-overlay";
import {
	__transcriptViewerPerfCounters,
	type TranscriptViewerPerfCountersSnapshot,
} from "../src/modes/components/transcript-viewer-overlay";
import { initTheme } from "../src/modes/theme/theme";
import type { ObservableSession } from "../src/modes/session-observer-registry";
import type { RetainedSubsessionSummary } from "../src/sdk/subsession-service";
import { SPAWN_RELATION_VERSION } from "../src/sdk/subsession-relation";

type ScenarioResult = {
	wallMs: number;
	cpuMs: number;
	peakBlockMs: number;
	rssBytes: number;
	peakRssBytes: number;
	counters: {
		projection: SessionObserverProjectionCountersSnapshot;
		viewer: TranscriptViewerPerfCountersSnapshot;
		path: SessionObserverPathCountersSnapshot;
	};
};

type SizeResult = {
	sizeMb: number;
	fileBytes: number;
	entries: number;
	scenarios: Record<string, ScenarioResult>;
};

const CYCLES_MARKER_END = "BENCH-END-MARKER";

function seedOf(index: number): string {
	return `bench-${index}`;
}

function line(payload: Record<string, unknown>): string {
	return `${JSON.stringify(payload)}\n`;
}

function generateSession(filePath: string, targetBytes: number): { entries: number; lastId: string; endMarker: string } {
	const writer = Bun.file(filePath).writer();
	let written = 0;
	let parentId: string | null = null;
	let entryIndex = 0;
	let lastId = "root";
	const pending: string[] = [];
	const write = (text: string): void => {
		pending.push(text);
		written += Buffer.byteLength(text);
	};
	const flush = (): void => {
		if (!pending.length) return;
		writer.write(pending.join(""));
		writer.flush();
		pending.length = 0;
	};
	const nextId = (prefix: string): string => {
		entryIndex++;
		return `${prefix}-${entryIndex.toString().padStart(6, "0")}`;
	};
	const writeEntry = (id: string, payload: Record<string, unknown>): void => {
		write(line({ type: "message", id, parentId, timestamp: "2025-01-01T00:00:01.000Z", ...payload }));
		parentId = id;
		lastId = id;
	};

	write(
		line({
			type: "session",
			version: 3,
			id: path.basename(filePath, ".jsonl"),
			timestamp: "2025-01-01T00:00:00.000Z",
			cwd: "/workspace/bench",
		}),
	);

	// One compaction near the start so the summary render path is exercised while
	// the retained history remains almost the whole file.
	writeEntry(nextId("user"), {
		message: { role: "user", content: "BOOT-MARKER initial task context", timestamp: 1 },
	});
	const keptId = lastId;
	writeEntry(nextId("user"), {
		message: { role: "user", content: "kept history before compaction marker", timestamp: 2 },
	});
	const keptMarkerId = lastId;
	const compactionId = entryIndex + 1;
	write(
		line({
			type: "compaction",
			id: "compact-1",
			parentId,
			timestamp: "2025-01-01T00:00:03.000Z",
			summary: "Summary of the earlier conversation history",
			shortSummary: "COMPACTION_SUMMARY_MARKER",
			firstKeptEntryId: keptMarkerId,
			tokensBefore: 500,
		}),
	);
	flush();
	parentId = "compact-1";
	entryIndex = compactionId;
	lastId = "compact-1";
	// The first two messages are before the compaction and dropped from context.
	void keptId;

	const userTemplate = (index: number): string =>
		`User follow-up ${index}: please inspect the module and report the failing line.\n${"context ".repeat(30)}`;
	const thinkingTemplate = (index: number): string =>
		`Thinking ${index}: examine the call graph, compare the cache keys, and verify the incremental projection path. ${"reason ".repeat(20)}`;
	const textTemplate = (index: number): string =>
		`Assistant response ${index} with a code block:\n\`\`\`typescript\nexport function compute${index}(input: number): number {\n${Array.from(
			{ length: 12 },
			(_, row) => `  const value${row} = input + ${row};`,
		).join("\n")}\n  return value0;\n}\n\`\`\`\n${"detail ".repeat(40)}`;
	const toolResultText = (index: number): string => {
		const lines = Array.from(
			{ length: 44 },
			(_, row) => `  line-${index}-${row}: ${"payload ".repeat(6)}`,
		);
		return `\`\`\`text\n${lines.join("\n")}\n\`\`\`\n${"trailer ".repeat(10)}`;
	};

	let cycle = 0;
	while (written < targetBytes) {
		cycle++;
		const assistantId = nextId("assistant");
		const callId = `call-${cycle}`;
		const callId2 = `call2-${cycle}`;
		writeEntry(assistantId, {
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: thinkingTemplate(cycle) },
					{ type: "text", text: textTemplate(cycle) },
					{ type: "toolCall", id: callId, name: "bash", arguments: { command: `echo ${cycle}` } },
					{ type: "toolCall", id: callId2, name: "read", arguments: { path: `src/file-${cycle}.ts` } },
				],
				timestamp: 1000 + cycle,
				model: "bench-model",
			},
		});
		// bash result then read result, both paired with the assistant's calls.
		writeEntry(nextId("result"), {
			message: {
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: toolResultText(cycle) }],
				isError: false,
				timestamp: 2000 + cycle,
			},
		});
		writeEntry(nextId("result"), {
			message: {
				role: "toolResult",
				toolCallId: callId2,
				toolName: "read",
				content: [{ type: "text", text: toolResultText(cycle + 1) }],
				isError: false,
				timestamp: 3000 + cycle,
			},
		});
		writeEntry(nextId("user"), {
			message: { role: "user", content: userTemplate(cycle), timestamp: 4000 + cycle },
		});
		flush();
	}

	const endId = nextId("user");
	writeEntry(endId, {
		message: { role: "user", content: `${CYCLES_MARKER_END} end of transcript`, timestamp: 999_999 },
	});
	flush();
	writer.end();
	return { entries: entryIndex, lastId: endId, endMarker: CYCLES_MARKER_END };
}

function registryFor(session: ObservableSession, mainFile?: string) {
	const sessions: ObservableSession[] = [];
	if (mainFile) {
		sessions.push({
			id: "main",
			kind: "main",
			label: "Main Session",
			status: "active",
			sessionFile: mainFile,
			order: 0,
			lastUpdate: 1,
		});
	}
	sessions.push(session);
	return {
		getSessions: () => sessions,
		onChange: () => () => {},
		setMainSession: () => {},
		getActiveSubagentCount: () => 1,
	} as never;
}

function hostedRow(childSessionId: string, sessionFile: string): RetainedSubsessionSummary {
	return {
		sessionId: childSessionId,
		label: `Child ${childSessionId}`,
		cwd: "/workspace/child",
		hostState: "offline",
		relation: {
			version: SPAWN_RELATION_VERSION,
			relationId: `relation-${childSessionId}`,
			parentSessionId: "parent",
			rootSessionId: "parent",
			childSessionId,
			label: `Child ${childSessionId}`,
			createdAt: 1_000,
			workspace: { cwd: "/workspace/child", worktreeRoot: null },
		},
		sessionFile,
	};
}

function makeOverlay(
	sessionFile: string,
	options: {
		startOnRoster?: boolean;
		hostedRows?: () => RetainedSubsessionSummary[];
		initialKey?: string;
		mainFile?: string;
	} = {},
): SessionObserverOverlayComponent {
	const session: ObservableSession = {
		id: "observed",
		kind: "subagent",
		label: "Observed",
		status: "active",
		sessionFile,
		order: 1,
		lastUpdate: 1,
	};
	return new SessionObserverOverlayComponent(registryFor(session, options.mainFile), () => {}, ["ctrl+s"], {
		startOnRoster: options.startOnRoster === true,
		deferTranscriptLoad: true,
		hosted: options.hostedRows,
		initialKey: options.initialKey,
		requestRender: () => {},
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


async function lastEntryId(filePath: string, fallback: string): Promise<string> {
	const size = (await fs.stat(filePath)).size;
	const length = Math.min(size, 16 * 1024);
	const text = await Bun.file(filePath)
		.slice(size - length, size)
		.text();
	let complete = text;
	if (size > length) {
		const firstNewline = text.indexOf("\n");
		if (firstNewline < 0) return fallback;
		complete = text.slice(firstNewline + 1);
	}
	try {
		const records = Bun.JSONL.parse(complete) as Array<{ id?: unknown }>;
		for (let index = records.length - 1; index >= 0; index--) {
			const id = records[index]?.id;
			if (typeof id === "string") return id;
		}
	} catch {
		return fallback;
	}
	return fallback;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const started = performance.now();
	for (;;) {
		if (predicate()) return;
		if (performance.now() - started > timeoutMs) throw new Error("benchmark waitFor timed out");
		await Bun.sleep(1);
	}
}

async function measure(fn: () => Promise<void> | void, label: string): Promise<ScenarioResult> {
	const cpuBefore = process.cpuUsage();
	const rssBefore = process.memoryUsage().rss;
	let peakRssBytes = rssBefore;
	const countersProjection = __sessionObserverProjectionCounters;
	const countersViewer = __transcriptViewerPerfCounters;
	__sessionObserverProjectionCounters.reset();
	__transcriptViewerPerfCounters.reset();
	__sessionObserverPathCounters.reset();
	let last = performance.now();
	let peakBlockMs = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		const gap = now - last;
		if (gap > peakBlockMs) peakBlockMs = gap;
		last = now;
		const rss = process.memoryUsage().rss;
		if (rss > peakRssBytes) peakRssBytes = rss;
	}, 2);
	const started = performance.now();
	try {
		await fn();
	} finally {
		clearInterval(timer);
	}
	const wallMs = performance.now() - started;
	const now = performance.now();
	peakBlockMs = Math.max(peakBlockMs, now - last);
	const cpu = process.cpuUsage(cpuBefore);
	const cpuMs = (cpu.user + cpu.system) / 1000;
	const rssBytes = process.memoryUsage().rss;
	if (rssBytes > peakRssBytes) peakRssBytes = rssBytes;
	void label;
	const projection = countersProjection.snapshot();
	const viewer = countersViewer.snapshot();
	const pathCounters = __sessionObserverPathCounters.snapshot();
	return {
		wallMs,
		cpuMs,
		peakBlockMs,
		rssBytes,
		peakRssBytes,
		counters: { projection, viewer, path: pathCounters },
	};
}

async function runSize(sizeMb: number, scenariosToRun: Set<string>): Promise<SizeResult> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), `gjc-hub-bench-${sizeMb}mb-`));
	try {
		const file = path.join(directory, "session.jsonl");
		const targetBytes = Math.round(sizeMb * 1024 * 1024);
		const built = generateSession(file, targetBytes);
		const fileBytes = (await fs.stat(file)).size;
		const results: Record<string, ScenarioResult> = {};
		const log = (name: string) => process.stderr.write(`[bench ${sizeMb}MB] ${name}\n`);
		__sessionObserverProjectionCounters.enable();
		__transcriptViewerPerfCounters.enable();
		__sessionObserverPathCounters.enable();
		try {
			if (scenariosToRun.has("first-open")) {
				log("first-open");
				results["first-open"] = await measure(async () => {
					const overlay = makeOverlay(file, { initialKey: "Task:observed" });
					try {
						await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes(built.endMarker), 120_000);
						overlay.renderHubDetail(120, 40);
					} finally {
						overlay.dispose();
					}
				}, "first-open");
			}

			if (scenariosToRun.has("main-other-main")) {
				log("main-other-main");
				results["main-other-main"] = await measure(async () => {
					const rows = [hostedRow("child", file)];
					const overlay = makeOverlay(file, {
						startOnRoster: true,
						hostedRows: () => rows,
						initialKey: "main",
						mainFile: file,
					});
					try {
						const detail = (previewKey: string) =>
							overlay.renderHubDetail(120, 40, { previewKey }).join("\n");
						await waitFor(() => detail("GJC:child").includes(built.endMarker), 120_000);
						await waitFor(() => detail("main").includes(built.endMarker), 120_000);
						await waitFor(() => detail("GJC:child").includes(built.endMarker), 120_000);
					} finally {
						overlay.dispose();
					}
				}, "main-other-main");
			}

			if (scenariosToRun.has("append-open")) {
				log("append-open");
				const overlay = makeOverlay(file, { initialKey: "Task:observed" });
				try {
					await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes(built.endMarker), 120_000);
					results["append-open"] = await measure(async () => {
						await fs.appendFile(
							file,
							line({
								type: "message",
								id: "bench-appended",
								parentId: await lastEntryId(file, built.lastId),
								timestamp: "2025-01-01T00:00:05.000Z",
								message: { role: "user", content: "BENCH-APPENDED-MARKER", timestamp: 1_000_001 },
							}),
						);
						overlay.refreshFromRegistry();
						await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes("BENCH-APPENDED-MARKER"), 60_000);
					}, "append-open");
				} finally {
					overlay.dispose();
				}
			}

			if (scenariosToRun.has("append-repeated")) {
				log("append-repeated");
				const overlay = makeOverlay(file, { initialKey: "Task:observed" });
				try {
					await waitFor(() => overlay.renderHubDetail(120, 40).join("\n").includes(built.endMarker), 120_000);
					results["append-repeated"] = await measure(async () => {
						let parent = await lastEntryId(file, built.lastId);
						for (let index = 0; index < 5; index++) {
							const id = `bench-append-${index}`;
							await fs.appendFile(
								file,
								line({
									type: "message",
									id,
									parentId: parent,
									timestamp: "2025-01-01T00:00:05.000Z",
									message: { role: "user", content: `BENCH-REPEAT-APPEND-${index}`, timestamp: 1_000_000 + index },
								}),
							);
							parent = id;
							overlay.refreshFromRegistry();
							await waitFor(
								() => overlay.renderHubDetail(120, 40).join("\n").includes(`BENCH-REPEAT-APPEND-${index}`),
								60_000,
							);
						}
					}, "append-repeated");
				} finally {
					overlay.dispose();
				}
			}

			if (scenariosToRun.has("stream") || scenariosToRun.has("spinner-tick") || scenariosToRun.has("progress-refresh") || scenariosToRun.has("scroll")) {
				log("live-group");
				const session: ObservableSession = {
					id: "observed",
					kind: "subagent",
					label: "Observed",
					status: "active",
					sessionFile: file,
					order: 1,
					lastUpdate: 1,
				};
				const overlay = new SessionObserverOverlayComponent(registryFor(session), () => {}, ["ctrl+s"], {
					deferTranscriptLoad: true,
					initialKey: "Task:observed",
					requestRender: () => {},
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
				try {
					await waitFor(() => overlay.selectedEntryId !== undefined, 120_000);
					overlay.renderHubDetail(120, 40);

					if (scenariosToRun.has("stream")) {
						results["stream"] = await measure(async () => {
							for (let index = 0; index < 20; index++) {
								session.liveMessage = {
									role: "assistant",
									content: [
										{
											type: "text",
											text: `STREAM-${index} ${"streaming token ".repeat(120)}`,
										},
									],
									timestamp: 10_000 + index,
									model: "bench-model",
								} as ObservableSession["liveMessage"];
								overlay.refreshFromRegistry();
								overlay.renderHubDetail(120, 40);
							}
						}, "stream");
					}

					if (scenariosToRun.has("spinner-tick")) {
						session.liveMessage = undefined;
						overlay.refreshFromRegistry();
						overlay.renderHubDetail(120, 40);
						results["spinner-tick"] = await measure(async () => {
							for (let index = 0; index < 50; index++) {
								overlay.renderHubDetail(120, 40);
							}
						}, "spinner-tick");
					}

					if (scenariosToRun.has("progress-refresh")) {
						results["progress-refresh"] = await measure(async () => {
							for (let index = 0; index < 20; index++) {
								overlay.refreshFromRegistry();
								overlay.renderHubDetail(120, 40);
							}
						}, "progress-refresh");
					}

					if (scenariosToRun.has("scroll")) {
						results["scroll"] = await measure(async () => {
							overlay.scrollByLines(-1_000_000);
							for (let index = 0; index < 200; index++) {
								overlay.scrollByLines(index % 2 === 0 ? -5 : 5);
								overlay.renderHubDetail(120, 40);
							}
						}, "scroll");
					}
				} finally {
					overlay.dispose();
				}
			}
		} finally {
			__sessionObserverProjectionCounters.disable();
			__transcriptViewerPerfCounters.disable();
			__sessionObserverPathCounters.disable();
		}
		return { sizeMb, fileBytes, entries: built.entries, scenarios: results };
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
}

function parseArgs(argv: string[]): { sizes: number[]; scenarios: Set<string> } {
	const sizesArg = argv.find(arg => arg.startsWith("--sizes="))?.slice("--sizes=".length);
	const sizes = (sizesArg ?? "1,5")
		.split(",")
		.map(value => Number(value))
		.filter(value => Number.isFinite(value) && value > 0);
	const scenariosArg = argv.find(arg => arg.startsWith("--scenarios="))?.slice("--scenarios=".length);
	const all = [
		"first-open",
		"main-other-main",
		"append-open",
		"append-repeated",
		"stream",
		"spinner-tick",
		"progress-refresh",
		"scroll",
	];
	const scenarios = new Set(scenariosArg ? scenariosArg.split(",") : all);
	return { sizes: sizes.length ? sizes : [1, 5], scenarios };
}

initTheme();
await Settings.init({ inMemory: true });
const { sizes, scenarios } = parseArgs(Bun.argv);
const output: SizeResult[] = [];
for (const size of sizes) {
	output.push(await runSize(size, scenarios));
}
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
