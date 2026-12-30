import * as fs from "node:fs/promises";
import * as path from "node:path";
import { visibleWidth } from "@gajae-code/tui";
import {
	AGENT_HUB_SHOWCASE_ENTRIES,
	AGENT_HUB_SHOWCASE_STATE_IDS,
	type AgentHubShowcaseEntry,
	type AgentHubShowcaseStateId,
} from "../test/fixtures/tui/agent-hub-showcase";

const FIXTURE_PATH = "packages/coding-agent/test/fixtures/tui/agent-hub-showcase.ts";
const SOURCE_FILES = [
	"packages/coding-agent/src/modes/components/session-hub.ts",
	"packages/coding-agent/src/modes/components/session-observer-overlay.ts",
	"packages/coding-agent/src/modes/components/jobs-overlay.ts",
	"packages/coding-agent/src/modes/hosted-focus.ts",
	"packages/coding-agent/src/modes/attached-session-mode.ts",
	"packages/coding-agent/src/modes/attach-pending.ts",
	"packages/coding-agent/src/sdk/attached-session.ts",
];

function sha256(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function fail(message: string): never {
	throw new Error(`Agent Hub showcase verification failed: ${message}`);
}

function expect(condition: unknown, message: string): asserts condition {
	if (!condition) fail(message);
}

function entryKey(entry: AgentHubShowcaseEntry): string {
	return `${entry.stateId}/${entry.columns}x${entry.rows}/${entry.renderMode}${entry.scroll ? `/${entry.scroll}` : ""}`;
}

function plainLines(content: string): string[] {
	expect(content.endsWith("\n"), "capture must end with a newline");
	const lines = content.slice(0, -1).split("\n");
	return lines;
}

const REQUIRED_SNIPPETS: Partial<Record<AgentHubShowcaseStateId, string[]>> = {
	"sessions-empty": ["No child sessions"],
	"sessions-task-detail-running": ["Scout [Task] [Running]"],
	"sessions-gjc-detail-running": ["Review [GJC] [Running]", "FOLLOW"],
	"sessions-gjc-detail-scroll": ["Transcript line"],
	"sessions-gjc-steer-draft": ["Steer Review · GJC", "Keep the review read-only"],
	"sessions-gjc-idle-prompt": ["Prompt Docs · GJC · idle", "Summarize the findings."],
	"sessions-gjc-sending": ["Sending… Navigation locked"],
	"sessions-gjc-queued": ["Steer queued for review-2; takes effect at its next steering boundary."],
	"sessions-gjc-rejected": ["Steer rejected: run ended.", "keep"],
	"sessions-gjc-uncertain": ["Delivery unconfirmed", "retry"],
	"sessions-paused-task": ["Paused Task cannot be steered"],
	"sessions-completed-task": ["Finished Task is read-only"],
	"sessions-closed-gjc": ["Last recorded host state", "Host closed; transcript retained."],
	"sessions-follow-new-output": ["New output — G to follow"],
	"sessions-print-child": ["Review · print parent"],
	"sessions-acp-child": ["Review · ACP parent"],
	"sessions-nested-owner-closing": ["Nested review · depth 2"],
	"jobs-list": ["CI delivery", "Build watch"],
	"jobs-detail": ["Build watch", "latest output"],
	"jobs-confirm": ["No, keep it", "Yes, cancel this monitor"],
	"irc-unread": ["unread", "Message"],
	"irc-scroll": ["Message"],
	"irc-elision": ["elided"],
	"irc-empty": ["No IRC observations yet"],
	"return-main-draft": ["main draft preserved"],
	"attach-read-only-refusal": ["Mode: READ-ONLY", "Read-only attach · press c to enable controls."],
	"attach-control-composer": ["Mode: CONTROL", "Prompt Review · GJC · idle", "Keep the review read-only"],
	"attach-pending-gate": ["Pending interactions [3]", "[WORKFLOW GATE]"],
	"attach-close-confirm": ["Mode: CONTROL", "Close session review-2?", "Press y to confirm"],
	"attach-reconnecting": ["reconnecting", "Mode: READ-ONLY"],
	"attach-unavailable": ["unavailable", "Mode: READ-ONLY"],
	"attach-generation-replaced": ["Session host generation changed; live view refreshed.", "Generation 8"],
	"attach-roster": ["Sessions [1]", "detach"],
	"attach-read-only-scroll": ["Attach transcript line"],
	"attach-cjk-narrow": ["리뷰 세션", "한국어"],
	"attach-print-child": ["Review · print parent", "print parent"],
	"attach-acp-child": ["Review · ACP parent", "editor disconnect"],
	"attach-pending-permission": ["Pending interactions [3]", "PERMISSION", "Allow once"],
	"attach-capacity-refusal": ["capacity refused", "Hosted child cap 4 reached"],
};

function verifySourceHashes(key: string, recorded: unknown, expected: Record<string, string>): void {
	expect(recorded && typeof recorded === "object" && !Array.isArray(recorded), `${key} source hashes missing`);
	const source = recorded as Record<string, unknown>;
	const actualKeys = Object.keys(source).sort();
	const expectedKeys = Object.keys(expected).sort();
	expect(actualKeys.join("\u0000") === expectedKeys.join("\u0000"), `${key} source hash entries mismatch`);
	for (const name of expectedKeys) expect(source[name] === expected[name], `${key} stale source hash ${name}`);
}

async function verifyEntry(
	entry: AgentHubShowcaseEntry,
	index: Map<string, Record<string, unknown>>,
	root: string,
	sources: Record<string, string>,
): Promise<void> {
	const key = entryKey(entry);
	const manifestEntry = index.get(key);
	expect(manifestEntry, `missing manifest entry ${key}`);
	const columns = Number(manifestEntry.columns);
	const rows = Number(manifestEntry.rows);
	expect(columns === entry.columns && rows === entry.rows, `${key} viewport mismatch`);
	const metadataPath = path.join(root, String(manifestEntry.metadata_path));
	const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
	expect(metadata.key === key, `${key} metadata key mismatch`);
	expect(metadata.state_id === entry.stateId, `${key} metadata state mismatch`);
	expect(metadata.render_mode === entry.renderMode, `${key} metadata render mode mismatch`);
	expect(
		metadata.provenance?.capture_mode === "fixture" && metadata.provenance?.fixture === true,
		`${key} provenance`,
	);
	expect(
		metadata.provenance?.live_pty === false && metadata.provenance?.network === false,
		`${key} network/pty claim`,
	);
	verifySourceHashes(key, metadata.hashes?.source, sources);
	const terminalTxt = await fs.readFile(path.join(root, key, "terminal.txt"), "utf8");
	const terminalAnsi = await fs.readFile(path.join(root, key, "terminal-ansi.txt"), "utf8");
	const terminalHtml = await fs.readFile(path.join(root, key, "terminal.html"), "utf8");
	expect(terminalHtml.includes("<pre>"), `${key} missing HTML terminal surface`);
	if (entry.renderMode === "ascii-no-color") {
		expect(!terminalAnsi.includes("\x1b"), `${key} ascii-no-color must not contain escape sequences`);
		expect(terminalTxt === terminalAnsi, `${key} ascii-no-color text/ansi mismatch`);
		expect(!terminalTxt.includes("▶"), `${key} ascii-no-color must use ASCII transcript cursor`);
		if (entry.stateId.startsWith("attach-")) {
			expect(!terminalTxt.includes("…"), `${key} ascii-no-color must use ASCII ellipsis`);
		}
	} else {
		expect(terminalAnsi.includes("\x1b["), `${key} unicode-color must preserve SGR sequences`);
		expect(
			terminalTxt === Bun.stripANSI(terminalAnsi.replaceAll("\x1b_pi:c\x07", "")),
			`${key} terminal.txt must match stripped ANSI rows`,
		);
	}
	const textLines = plainLines(terminalTxt);
	expect(textLines.length === rows, `${key} expected ${rows} lines, got ${textLines.length}`);
	for (const line of textLines) {
		expect(visibleWidth(line) <= columns, `${key} line exceeds ${columns} columns: ${line}`);
	}
	const ansiLines = plainLines(terminalAnsi);
	expect(ansiLines.length === rows, `${key} ANSI row count mismatch`);
	for (const line of ansiLines) {
		expect(visibleWidth(line) <= columns, `${key} ANSI line exceeds ${columns} columns`);
	}
	const files = manifestEntry.files as Array<{ path: string; sha256: string; byte_length: number }>;
	expect(Array.isArray(files), `${key} files missing`);
	for (const file of files) {
		const content = await fs.readFile(path.join(root, file.path), "utf8");
		expect(sha256(content) === file.sha256, `${key} hash mismatch ${file.path}`);
		expect(Buffer.byteLength(content) === file.byte_length, `${key} byte length mismatch ${file.path}`);
	}
	for (const snippet of REQUIRED_SNIPPETS[entry.stateId] ?? []) {
		expect(terminalTxt.includes(snippet), `${key} missing required text: ${snippet}`);
	}
	if (entry.stateId === "jobs-list") {
		expect(!terminalTxt.includes("Hosted turn"), `${key} leaked session-backed task job into Jobs`);
	}
	if (entry.stateId === "jobs-failure-latch") {
		expect(/Jobs \d+ !\d+/.test(terminalTxt), `${key} missing Jobs failure attention badge`);
	}
	if (entry.stateId === "sessions-mixed-roster") {
		for (const state of ["Running", "Waiting", "Finished", "Error", "Paused", "Closed"])
			expect(terminalTxt.includes(state), `${key} missing state ${state}`);
	}
	if (entry.stateId === "sessions-cjk-narrow" || entry.stateId === "attach-cjk-narrow") {
		expect(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(terminalTxt), `${key} missing narrow CJK label`);
	}
	if (entry.stateId === "return-main-draft") {
		expect(metadata.returned_to_main === true, `${key} did not return to main`);
		expect(metadata.draft_preserved === true, `${key} did not preserve main draft`);
	}
}

async function readText(filePath: string): Promise<string> {
	return await fs.readFile(filePath, "utf8");
}

export async function verifyAgentHubShowcase(rootInput: string): Promise<{ entries: number; states: number }> {
	const root = path.resolve(rootInput);
	const manifestPath = path.join(root, "manifest.json");
	const manifest = JSON.parse(await readText(manifestPath));
	expect(manifest.version === "agent-hub-showcase-v1", "manifest version");
	expect(manifest.fixture === FIXTURE_PATH, "manifest fixture path");
	const fixtureHash = sha256(await readText(path.resolve(FIXTURE_PATH)));
	const sources: Record<string, string> = { fixture: fixtureHash };
	for (const file of SOURCE_FILES) sources[file] = sha256(await readText(path.resolve(file)));
	expect(manifest.provenance?.fixture === true, "manifest fixture provenance");
	expect(manifest.provenance?.live_pty === false, "manifest live-PTY provenance");
	expect(manifest.provenance?.network === false, "manifest network provenance");
	const entries = manifest.entries as Array<Record<string, unknown>>;
	expect(Array.isArray(entries), "manifest entries");
	expect(entries.length === AGENT_HUB_SHOWCASE_ENTRIES.length, "manifest entry count");
	const index = new Map(entries.map(entry => [String(entry.key), entry]));
	const expectedKeys = new Set(AGENT_HUB_SHOWCASE_ENTRIES.map(entryKey));
	for (const key of expectedKeys) expect(index.has(key), `missing entry ${key}`);
	for (const stateId of AGENT_HUB_SHOWCASE_STATE_IDS) {
		expect(
			entries.some(entry => entry.state_id === stateId),
			`manifest missing required state ${stateId}`,
		);
		if (stateId.startsWith("attach-")) {
			expect(
				entries.some(entry => entry.state_id === stateId && entry.render_mode === "ascii-no-color"),
				`manifest missing ascii-no-color coverage for ${stateId}`,
			);
		}
	}
	for (const entry of AGENT_HUB_SHOWCASE_ENTRIES) await verifyEntry(entry, index, root, sources);
	// Ensure scrolling states differ.
	for (const stateId of ["sessions-gjc-detail-scroll", "irc-scroll", "attach-read-only-scroll"] as const) {
		for (const viewport of [
			{ columns: 80, rows: 24 },
			{ columns: 120, rows: 36 },
			{ columns: 160, rows: 48 },
		]) {
			const contents = await Promise.all(
				(["top", "middle", "bottom"] as const).map(scroll => {
					const key = `${stateId}/${viewport.columns}x${viewport.rows}/unicode-color/${scroll}`;
					return readText(path.join(root, key, "terminal.txt"));
				}),
			);
			expect(
				new Set(contents).size > 1,
				`${stateId} ${viewport.columns}x${viewport.rows} scroll positions must differ`,
			);
		}
	}
	return { entries: entries.length, states: AGENT_HUB_SHOWCASE_STATE_IDS.length };
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length !== 2 || args[0] !== "--out" || !args[1])
		throw new Error("Usage: bun packages/coding-agent/scripts/verify-agent-hub-showcase.ts --out <dir>");
	const result = await verifyAgentHubShowcase(args[1]);
	process.stdout.write(`Verified ${result.entries} Agent Hub entries across ${result.states} states\n`);
}

if (import.meta.main) await main();
