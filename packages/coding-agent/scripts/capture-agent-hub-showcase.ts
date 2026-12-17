import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AGENT_HUB_FIXED_NOW_MS,
	AGENT_HUB_SHOWCASE_ENTRIES,
	AGENT_HUB_SHOWCASE_STATE_IDS,
	AGENT_HUB_SHOWCASE_VIEWPORTS,
	type AgentHubShowcaseEntry,
	renderAgentHubShowcase,
} from "../test/fixtures/tui/agent-hub-showcase";
import { ansiToHtml } from "./capture-sticky-viewport-showcase";

const FIXTURE_PATH = "packages/coding-agent/test/fixtures/tui/agent-hub-showcase.ts";
const CANONICAL_COMMAND = "bun packages/coding-agent/scripts/capture-agent-hub-showcase.ts --out <dir>";

function sha256(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function entryKey(entry: AgentHubShowcaseEntry): string {
	return `${entry.stateId}/${entry.columns}x${entry.rows}/${entry.renderMode}${entry.scroll ? `/${entry.scroll}` : ""}`;
}

function htmlDocument(body: string): string {
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Agent Hub showcase</title>
<style>body{margin:0;background:#111;color:#ddd;font:14px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;padding:12px;white-space:pre-wrap}</style>
</head>
<body><pre>${body}</pre></body>
</html>
`;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length !== 2 || args[0] !== "--out" || !args[1]) throw new Error(`Usage: ${CANONICAL_COMMAND}`);
	const root = path.resolve(args[1]);
	await fs.rm(root, { recursive: true, force: true });
	await fs.mkdir(root, { recursive: true });
	const fixtureSource = await fs.readFile(path.resolve(FIXTURE_PATH), "utf8");
	const sourceHashes: Record<string, string> = {
		fixture: sha256(fixtureSource),
	};
	for (const file of [
		"packages/coding-agent/src/modes/components/session-hub.ts",
		"packages/coding-agent/src/modes/components/session-observer-overlay.ts",
		"packages/coding-agent/src/modes/components/jobs-overlay.ts",
		"packages/coding-agent/src/modes/hosted-focus.ts",
		"packages/coding-agent/src/modes/attached-session-mode.ts",
		"packages/coding-agent/src/modes/attach-pending.ts",
		"packages/coding-agent/src/sdk/attached-session.ts",
	]) {
		sourceHashes[file] = sha256(await fs.readFile(path.resolve(file), "utf8"));
	}
	const entries: Array<Record<string, unknown>> = [];
	for (const entry of AGENT_HUB_SHOWCASE_ENTRIES) {
		const rendered = await renderAgentHubShowcase(entry);
		const key = entryKey(entry);
		const directory = path.join(root, key);
		await fs.mkdir(directory, { recursive: true });
		const files = [
			{ name: "terminal.txt", content: rendered.text },
			{ name: "terminal-ansi.txt", content: rendered.ansi },
			{ name: "terminal.html", content: htmlDocument(ansiToHtml(rendered.ansi)) },
		];
		const fileEntries: Array<{ path: string; sha256: string; byte_length: number }> = [];
		for (const file of files) {
			await Bun.write(path.join(directory, file.name), file.content);
			fileEntries.push({
				path: `${key}/${file.name}`,
				sha256: sha256(file.content),
				byte_length: Buffer.byteLength(file.content),
			});
		}
		const metadata = {
			key,
			state_id: entry.stateId,
			scroll: entry.scroll ?? null,
			viewport: { id: `${entry.columns}x${entry.rows}`, columns: entry.columns, rows: entry.rows },
			render_mode: entry.renderMode,
			source_command: CANONICAL_COMMAND,
			fixture: FIXTURE_PATH,
			assumptions: [
				"Deterministic in-memory controller events and fixed clock.",
				"No live provider, broker, network, or filesystem-backed session is claimed.",
				"Fixture captures remain labeled fixtures; no live-PTY capture is claimed.",
			],
			provenance: {
				capture_mode: "fixture",
				fixture: true,
				replay: false,
				live_pty: false,
				network: false,
				fixed_clock: true,
				fixed_now_ms: AGENT_HUB_FIXED_NOW_MS,
				author_identity: "capture-agent-hub-showcase",
				executor_identity: "capture-agent-hub-showcase",
			},
			returned_to_main: rendered.returnedToMain ?? false,
			draft_preserved: rendered.draftPreserved ?? false,
			hashes: {
				terminal_txt_sha256: sha256(rendered.text),
				terminal_ansi_sha256: sha256(rendered.ansi),
				terminal_html_sha256: sha256(htmlDocument(ansiToHtml(rendered.ansi))),
				source: sourceHashes,
			},
			files: fileEntries,
		};
		const metadataContent = `${JSON.stringify(metadata, null, 2)}\n`;
		await Bun.write(path.join(directory, "metadata.json"), metadataContent);
		fileEntries.push({
			path: `${key}/metadata.json`,
			sha256: sha256(metadataContent),
			byte_length: Buffer.byteLength(metadataContent),
		});
		entries.push({
			key,
			state_id: entry.stateId,
			scroll: entry.scroll ?? null,
			columns: entry.columns,
			rows: entry.rows,
			render_mode: entry.renderMode,
			metadata_path: `${key}/metadata.json`,
			files: fileEntries,
		});
	}
	const manifest = {
		version: "agent-hub-showcase-v1",
		title: "Agent Hub unified subsession hub visual matrix",
		source_command: CANONICAL_COMMAND,
		fixture: FIXTURE_PATH,
		generated_at_ms: AGENT_HUB_FIXED_NOW_MS,
		viewports: AGENT_HUB_SHOWCASE_VIEWPORTS,
		required_states: AGENT_HUB_SHOWCASE_STATE_IDS,
		provenance: {
			capture_mode: "fixture",
			fixture: true,
			replay: false,
			live_pty: false,
			network: false,
			fixed_clock: true,
		},
		assumptions: [
			"Production SessionHub, SessionObserverOverlayComponent, HostedFocus, JobsOverlayComponent and IRC projection render every state.",
			"ASCII/no-color variants strip styling and render ASCII box symbols.",
			"Generated captures are untracked verification artifacts; deterministic fixtures are tracked.",
		],
		entries,
	};
	await Bun.write(path.join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	process.stdout.write(`Captured ${entries.length} Agent Hub fixture entries to ${root}\n`);
}

if (import.meta.main) await main();
