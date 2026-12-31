import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { executeBash } from "../../src/exec/bash-executor";
import { resolveSpotlightConfig } from "../../src/spotlight/config";
import { buildExhaustiveProjection } from "../../src/spotlight/exhaustive";
import { shapeSpotlightResultDetailed } from "../../src/spotlight/shape";
import type { SpotlightCallContext, SpotlightScorer } from "../../src/spotlight/types";

const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-stages-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function context(overrides: Partial<SpotlightCallContext> = {}): SpotlightCallContext {
	return {
		task: "Inspect the log",
		recentTask: "Inspect the log",
		said: "",
		intent: "",
		searchTerms: "",
		commands: [],
		source: "",
		...overrides,
	};
}

describe("exhaustive request projection", () => {
	test("returns an exact count plus a complete compact list with every match", async () => {
		const lines = Array.from({ length: 137 }, (_, i) => `${i + 1} EVENT_APPLY ordinal=${i + 1} status=ok`);
		const source = `${lines.join("\n")}\n`;
		const built = await buildExhaustiveProjection({ sourceText: source });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.projection.matchedLines).toBe(137);
		expect(built.projection.completeInOutput).toBe(true);
		expect(built.projection.pageable).toBe(false);
		expect(built.projection.text).toContain("[exhaustive: 137 matching lines; complete list]");
		for (const line of lines) expect(built.projection.text).toContain(line);
	});

	test("pages a large complete list through the saved original artifact", async () => {
		const lines = Array.from({ length: 2_000 }, (_, i) => `${i + 1} EVENT_APPLY ordinal=${i + 1} status=ok padding`);
		const source = `${lines.join("\n")}\n`;
		let saved: string | undefined;
		const built = await buildExhaustiveProjection({
			sourceText: source,
			saveArtifact: async original => {
				saved = original;
				return "art-exhaustive";
			},
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(saved).toBe(source);
		expect(built.projection.matchedLines).toBe(2_000);
		expect(built.projection.pageable).toBe(true);
		expect(built.projection.completeInOutput).toBe(false);
		expect(built.projection.artifactId).toBe("art-exhaustive");
		expect(built.projection.text).toContain("artifact://art-exhaustive:1-2000");
		expect(built.projection.text).toContain("1 EVENT_APPLY");
		expect(Buffer.byteLength(built.projection.text, "utf8")).toBeLessThanOrEqual(10 * 1024);
	});

	test("falls back cleanly when a pageable artifact is unavailable", async () => {
		const source = `${Array.from({ length: 2_000 }, (_, i) => `${i + 1} long line padding padding padding`).join("\n")}\n`;
		expect(await buildExhaustiveProjection({ sourceText: source })).toEqual({
			ok: false,
			reason: "artifact-unavailable",
		});
	});

	test("Bash exhaustive handling counts and lists every grep match, and switch disables it", async () => {
		const cwd = await tempDir();
		const lines = Array.from({ length: 5000 }, (_, i) => {
			const n = i + 1;
			if (n >= 50 && n < 50 + 35 * 137 && (n - 50) % 35 === 0) {
				const ordinal = (n - 50) / 35 + 1;
				return `${n} EVENT_APPLY ordinal=${ordinal} status=ok`;
			}
			return `${n} INFO heartbeat ok`;
		});
		await fs.writeFile(path.join(cwd, "events.log"), `${lines.join("\n")}\n`);
		const promptContext = context({
			task: "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
			recentTask: "Inspect data/events.log, list every line containing EVENT_APPLY, and report the exact count.",
		});
		const settings = Settings.isolated({ "spotlight.enabled": true });
		try {
			const result = await executeBash("grep EVENT_APPLY events.log", {
				cwd,
				timeout: 5_000,
				settings,
				spotlightContext: promptContext,
				oneShot: true,
			});
			expect(result.exitCode).toBe(0);
			expect(result.spotlight).toMatchObject({
				enabled: true,
				stage: "exhaustive",
				outcome: "projected",
				reason: "complete-list",
				exhaustive: { matchedLines: 137, completeInOutput: true },
			});
			expect(result.output).toContain("[exhaustive: 137 matching lines; complete list]");
			expect(result.output).toContain("EVENT_APPLY ordinal=1 ");
			expect(result.output).toContain("EVENT_APPLY ordinal=137 ");
			const matches = result.output.split("\n").filter(line => line.includes("EVENT_APPLY ordinal="));
			expect(matches).toHaveLength(137);
			expect(result.truncated).toBe(false);

			const offSettings = Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.exhaustive.enabled": false,
			});
			try {
				const off = await executeBash("grep EVENT_APPLY events.log", {
					cwd,
					timeout: 5_000,
					settings: offSettings,
					spotlightContext: promptContext,
					oneShot: true,
				});
				expect(off.output).not.toContain("[exhaustive:");
				expect(off.spotlight?.stage).not.toBe("exhaustive");
			} finally {
				await offSettings.close();
			}
		} finally {
			await settings.close();
		}
	});
});

describe("separate Spotlight feature switches", () => {
	test("resolve independently for ON-only ablation", () => {
		const defaults = resolveSpotlightConfig(
			Settings.isolated({
				"spotlight.enabled": true,
				"spotlight.preview.enabled": false,
				"spotlight.preview.lossy": true,
				"spotlight.guards.enabled": false,
				"spotlight.exhaustive.enabled": false,
			}),
		);
		expect(defaults).toMatchObject({
			previewEnabled: false,
			lossyPreviewEnabled: true,
			guardsEnabled: false,
			exhaustiveEnabled: false,
		});
		expect(
			resolveSpotlightConfig(
				Settings.isolated({
					"spotlight.enabled": true,
					"spotlight.preview.enabled": true,
					"spotlight.preview.lossy": false,
					"spotlight.guards.enabled": true,
					"spotlight.exhaustive.enabled": true,
				}),
			),
		).toMatchObject({
			previewEnabled: true,
			lossyPreviewEnabled: false,
			guardsEnabled: true,
			exhaustiveEnabled: true,
		});
	});

	test("guards switch restores blanket status=200 protection while keeping error lines protected", async () => {
		const lines = Array.from({ length: 90 }, (_, i) => {
			const n = i + 1;
			if (n === 45) return `${n} worker status=200 heartbeat padding padding padding padding`;
			return `${n} worker result payload ${"padding ".repeat(7)}`;
		});
		const text = `<untrusted-content>\n${lines.join("\n")}\n</untrusted-content>`;
		const scorer: SpotlightScorer = {
			async score(items) {
				return items.map(line => (line.includes("status=200") ? 0 : 1));
			},
		};
		const common = {
			text,
			baselineText: text,
			toolKind: "bash" as const,
			context: context(),
			scorer,
			minBytes: 1,
			artifact: { save: async () => "art-guards" },
		};
		const narrowed = await shapeSpotlightResultDetailed({ ...common, guardsEnabled: true });
		expect(narrowed.shaped).not.toBeNull();
		expect(narrowed.shaped?.text).not.toContain("status=200 heartbeat");
		const legacy = await shapeSpotlightResultDetailed({ ...common, guardsEnabled: false });
		expect(legacy.shaped).not.toBeNull();
		expect(legacy.shaped?.text).toContain("status=200 heartbeat");
	});
});
