import * as path from "node:path";
import type { AssistantMessage } from "@gajae-code/ai/core";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import { TASK_SUBAGENT_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { ansiToHtml } from "./capture-sticky-viewport-showcase";

const root = path.resolve(process.argv[2] ?? "artifacts/session-focus-showcase");
await initTheme();
Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true });
const message = (text: string): AssistantMessage =>
	({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 }) as AssistantMessage;
const captures: string[] = [];
for (const width of [48, 80, 120]) {
	const registry = new SessionObserverRegistry();
	const bus = new EventBus();
	registry.setMainSession();
	registry.subscribeToEventBus(bus);
	for (const [id, description] of [
		["a", "한국어 검토 · 日本語レビュー · 中文检查"],
		["b", "Independent test executor"],
	]) {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, description, status: "started", index: 0, agent: "executor" });
	}
	let returned = false;
	const overlay = new SessionObserverOverlayComponent(
		registry,
		() => {
			returned = true;
		},
		["ctrl+s"],
		{
			intervene: async () => {
				throw new Error("Child finished; steer was not sent.");
			},
		},
	);
	const capture = async (scenario: string) => {
		const key = `${width}x24/${scenario}`;
		const ansi = returned
			? "Main Session — editor focus restored by callback\n"
			: `${overlay.render(width).join("\n")}\n`;
		await Bun.write(path.join(root, key, "terminal-ansi.txt"), ansi);
		await Bun.write(path.join(root, key, "terminal.txt"), Bun.stripANSI(ansi));
		await Bun.write(path.join(root, key, "terminal.html"), ansiToHtml(ansi));
		await Bun.write(
			path.join(root, key, "metadata.json"),
			JSON.stringify(
				{
					scenario,
					width,
					rows: 24,
					source: "packages/coding-agent/scripts/capture-session-focus-showcase.ts",
					command: "bun packages/coding-agent/scripts/capture-session-focus-showcase.ts",
					captureMode: "fixture",
					toolVersion: "session-focus-v1",
					capturedAt: new Date().toISOString(),
					font: "monospace terminal fallback",
					wrapping: "shared cell-width truncation, shared grapheme-aware input",
					returnedToMain: returned,
				},
				null,
				2,
			),
		);
		captures.push(key);
	};
	overlay.handleInput("s");
	await capture("roster-main-two-children");
	overlay.handleInput("j");
	overlay.handleInput("\r");
	await capture("focused-empty");
	bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
		id: "a",
		event: { type: "message_start", message: message("Live response, not yet persisted.") },
	});
	overlay.refreshFromRegistry();
	await capture("live-delta");
	const file = path.join(root, `${width}x24/source.jsonl`);
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "" })}\n${JSON.stringify({ type: "message", id: "persisted-1", parentId: null, timestamp: "", message: message("Live response, not yet persisted.") })}\n`,
	);
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "a", status: "started", sessionFile: file });
	bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
		id: "a",
		event: { type: "message_end", message: message("Live response, not yet persisted.") },
	});
	overlay.refreshFromRegistry();
	await capture("persisted-one-row");
	overlay.handleInput("i");
	overlay.handleInput("Please check the boundary conditions.");
	await capture("steer-draft");
	overlay.handleInput("\r");
	await Promise.resolve();
	await capture("steer-finished-error");
	overlay.handleInput("\x1b");
	overlay.handleInput("s");
	overlay.handleInput("\r");
	await capture("return-main-callback");
	registry.dispose();
}
await Bun.write(
	path.join(root, "manifest.json"),
	JSON.stringify(
		{
			captures,
			limitation:
				"Renderer fixtures, not a live PTY/provider run. Main return records callback rather than a mounted main editor.",
		},
		null,
		2,
	),
);
process.stdout.write(`Captured ${captures.length} scenarios at ${root}\n`);
