import { afterEach, describe, expect, test, vi } from "bun:test";
import { logger, TempDir } from "@gajae-code/utils";
import type { AsyncJob } from "../../src/async/job-manager";
import { AsyncJobManager } from "../../src/async/job-manager";
import {
	buildFailedAsyncDeliveryText,
	formatAsyncResultForFollowUp,
	rememberAsyncOutputNotice,
	withoutOutputNotice,
} from "../../src/async/result-formatting";
import { gillGeneratedOutputNoticeDetails, shapeGillResult } from "../../src/gill/shape";
import { SessionManager } from "../../src/session/session-manager";
import { DEFAULT_ARTIFACT_MAX_BYTES } from "../../src/session/streaming-output";

describe("async completion result formatting", () => {
	let manager: SessionManager | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		await manager?.close();
		vi.restoreAllMocks();
		tempDir?.removeSync();
		manager = undefined;
		tempDir = undefined;
	});

	function createManager(): SessionManager {
		tempDir = TempDir.createSync("@gjc-async-format-");
		manager = SessionManager.inMemory(tempDir.path());
		return manager;
	}

	test("keeps the inline boundary and denied previews free of storage calls", async () => {
		const sessionManager = createManager();
		const capture = vi.spyOn(sessionManager, "captureArtifactPublication");
		const inline = "i".repeat(12_000);
		expect(await formatAsyncResultForFollowUp(sessionManager, inline)).toBe(inline);
		const denied = await formatAsyncResultForFollowUp(sessionManager, "d".repeat(12_001), false);
		expect(denied).toBe(
			`${"d".repeat(4_000)}\n\n[Output truncated. Showing first ${(4_000).toLocaleString()} characters.]`,
		);
		expect(capture).not.toHaveBeenCalled();
	});

	for (const refusal of ["unavailable", "refused"] as const) {
		test(`preserves a bounded truthful preview when storage is ${refusal}`, async () => {
			const sessionManager = createManager();
			const publish =
				refusal === "unavailable"
					? vi.fn(async (_content: string, _toolType: string) => undefined)
					: vi.fn(async (_content: string, _toolType: string) => {
							throw new Error("private storage failure /secret/path");
						});
			vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => publish);
			const result = "p".repeat(12_001);
			const formatted = await formatAsyncResultForFollowUp(sessionManager, result);
			expect(publish).toHaveBeenCalledWith(result, "async");
			expect(formatted).toStartWith("p".repeat(4_000));
			expect(formatted).toContain("storage unavailable");
			expect(formatted.length).toBeLessThan(4_300);
			expect(formatted).not.toContain("artifact://");
			expect(formatted).not.toContain("private storage failure");
			expect(formatted).not.toContain("/secret/path");
		});
	}

	test("keeps the completion preview when storage diagnostics also fail", async () => {
		const sessionManager = createManager();
		vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => async () => {
			throw new Error("storage refusal");
		});
		vi.spyOn(logger, "warn").mockImplementation(() => {
			throw new Error("diagnostic failure");
		});
		const formatted = await formatAsyncResultForFollowUp(sessionManager, "p".repeat(12_001));
		expect(formatted).toStartWith("p".repeat(4_000));
		expect(formatted).toContain("storage unavailable");
		expect(formatted).not.toContain("artifact://");
	});

	test("publishes completion output through secured storage", async () => {
		const sessionManager = createManager();
		const result = "secured completion\n".repeat(1_000);
		const formatted = await formatAsyncResultForFollowUp(sessionManager, result);
		const artifactId = formatted.match(/artifact:\/\/(\S+)/)?.[1];
		if (!artifactId) throw new Error("expected published artifact receipt");
		const artifactPath = await sessionManager.getArtifactPath(artifactId);
		if (!artifactPath) throw new Error("expected secured artifact path");
		expect(await Bun.file(artifactPath).text()).toBe(result);
		expect(formatted).toContain("Saved completion output:");
		expect(formatted).not.toContain("Full output");
	});

	test("reports exact omitted UTF-8 bytes when secured storage caps completion output", async () => {
		const sessionManager = createManager();
		// The cap falls inside a three-byte character: one byte of headroom is unused.
		const result = "€".repeat(Math.floor(DEFAULT_ARTIFACT_MAX_BYTES / 3) + 2);
		const formatted = await formatAsyncResultForFollowUp(sessionManager, result);
		expect(formatted).toContain("incomplete; omitted 6 UTF-8 bytes");
		const artifactId = formatted.match(/artifact:\/\/(\S+)/)?.[1];
		if (!artifactId) throw new Error("expected capped artifact receipt");
		const artifactPath = await sessionManager.getArtifactPath(artifactId);
		if (!artifactPath) throw new Error("expected capped artifact path");
		const saved = await Bun.file(artifactPath).text();
		expect(saved).toContain("omitted at least 6 bytes");
		expect(saved).not.toContain("�");
	});

	test("serializes manager completions and preserves fallback after delayed storage rejection", async () => {
		const sessionManager = createManager();
		const saveStarted = Promise.withResolvers<void>();
		const saveGate = Promise.withResolvers<string | undefined>();
		const secretError = "private delayed storage refusal /secret/path";
		const publish = vi.fn((_content: string, _toolType: string) => {
			saveStarted.resolve();
			return saveGate.promise;
		});
		vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => publish);
		const callbackOrder: string[] = [];
		const delivered: { jobId: string; formatted: string }[] = [];
		const longResult = "L".repeat(12_001);
		const shortResult = "short completion";
		const jobManager = new AsyncJobManager({
			onJobComplete: async (jobId, result) => {
				callbackOrder.push(jobId);
				delivered.push({ jobId, formatted: await formatAsyncResultForFollowUp(sessionManager, result) });
			},
		});
		try {
			const longJobId = jobManager.register("bash", "long output", async () => longResult);
			await saveStarted.promise;
			expect(publish).toHaveBeenCalledWith(longResult, "async");
			expect(callbackOrder).toEqual([longJobId]);
			expect(delivered).toEqual([]);

			const shortJobId = jobManager.register("bash", "short output", async () => shortResult);
			const shortJob = jobManager.getJob(shortJobId);
			if (!shortJob) throw new Error("expected short job");
			await shortJob.promise;
			expect(shortJob.status).toBe("completed");
			// The short runner ended while the first completion still held the serialized delivery loop.
			expect(callbackOrder).toEqual([longJobId]);
			expect(delivered).toEqual([]);

			// The pending save exceeds the one-second artifact finalization bound and the manager
			// still drains both serialized completions through the second short delivery.
			expect(await jobManager.drainDeliveries({ timeoutMs: 3_000 })).toBe(true);
			expect(callbackOrder).toEqual([longJobId, shortJobId]);
			expect(delivered).toHaveLength(2);
			const [longDelivery, shortDelivery] = delivered;
			if (!longDelivery || !shortDelivery) throw new Error("expected ordered deliveries");
			expect(longDelivery.jobId).toBe(longJobId);
			const preview = `${"L".repeat(4_000)}\n\n[Output truncated. Showing first ${(4_000).toLocaleString()} characters.]`;
			expect(longDelivery.formatted).toBe(
				`${preview}\n[Completion output storage unavailable; only the preview is available here.]`,
			);
			expect(longDelivery.formatted).not.toContain("artifact://");
			expect(longDelivery.formatted).not.toContain(secretError);
			expect(longDelivery.formatted).not.toContain("/secret/path");
			expect(shortDelivery).toEqual({ jobId: shortJobId, formatted: shortResult });
			expect(publish.mock.calls).toEqual([[longResult, "async"]]);

			// Reject only after both deliveries settled: no stale reference or retry may appear.
			saveGate.reject(new Error(secretError));
			await Bun.sleep(0);
			expect(callbackOrder).toEqual([longJobId, shortJobId]);
			expect(delivered).toEqual([longDelivery, shortDelivery]);
			expect(publish.mock.calls).toEqual([[longResult, "async"]]);
			expect(jobManager.getDeliveryState()).toMatchObject({ queued: 0, deadLettered: 0 });
		} finally {
			saveGate.resolve(undefined);
			await jobManager.dispose({ timeoutMs: 1_000 });
		}
	});

	test("delivery proof: replaces only Gill-generated marker positions and preserves command output", async () => {
		const lines = Array.from({ length: 160 }, (_, index) => {
			if (index === 0) return "HEAD first line";
			if (index === 159) return "TAIL last line";
			if (index === 79) return "fatal error: connection refused";
			if (index === 40) return "needle row with the answer";
			return `noise row ${String(index).padStart(3, "0")} padding padding padding`;
		});
		const source = `${lines.join("\n")}\n`;
		const shaped = await shapeGillResult({
			text: source,
			baselineText: source,
			toolKind: "bash",
			context: {
				task: "Find the failing test",
				recentTask: "Find the failing test",
				said: "I'll inspect the output",
				intent: "Locate the error",
				searchTerms: "",
				commands: ["npm test"],
				source: "npm test",
			},
			scorer: {
				score: async items => items.map(item => (item.includes("needle") ? 0.95 : 0.01)),
			},
			artifact: { existingId: "delivery-proof-artifact" },
		});
		expect(shaped).not.toBeNull();
		const generated = gillGeneratedOutputNoticeDetails(shaped!.meta)[0];
		if (!generated) throw new Error("Expected a generated Gill marker");
		const job = { id: "job-delivery-proof", generation: "1" } as unknown as AsyncJob;
		rememberAsyncOutputNotice(job, generated.text, "[Output saved in the previous session.]", generated.occurrence);
		const commandEcho = `COMMAND OUTPUT COPY: ${generated.text}`;
		const collision = `${shaped!.text}\n${commandEcho}`;
		const portable = withoutOutputNotice(job, collision);
		const [shapedPart, echoedPart] = portable.split("\nCOMMAND OUTPUT COPY: ");
		expect(echoedPart).toBe(generated.text);
		expect(shapedPart).not.toContain(generated.text);
		expect(shapedPart).toContain("[Output saved in the previous session.]");
	});

	test("delivery proof: formatter failure fallback strips generated refs before bounding and preview", () => {
		const job = { id: "job-format-failure", generation: "1" } as unknown as AsyncJob;
		const generated = "… [lines 4-9 omitted · full output: artifact://format-failure]";
		const originalCommand = "COMMAND ORIGINAL LINE KEPT";
		rememberAsyncOutputNotice(job, generated, "[Output saved in the previous session.]", 0);
		const outcome = `Job job-format-failure: completed\n${generated}\n${originalCommand}\n${"p".repeat(400)}`;
		const fallback = buildFailedAsyncDeliveryText(job, outcome, "formatter rejected storage", 160);
		expect(fallback.result).toContain("[Output saved in the previous session.]");
		expect(fallback.result).toContain(originalCommand);
		expect(fallback.result).not.toContain("artifact://format-failure");
		expect(fallback.result).toContain("[Outcome truncated because artifact formatting failed.]");
		expect(fallback.result).toContain("Outcome formatting failed for job-format-failure: formatter rejected storage");
		expect(fallback.preview).toBe(fallback.result);
	});
});
