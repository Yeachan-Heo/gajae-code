import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import telegramDaemonGenerationManifest from "./telegram-daemon-generation-manifest.json" with { type: "json" };
import { BATCH_OVERHEAD_MINUTES, batchTaskShards, describeTasks, estimateTaskCost, expandWithDependents, isDarwinArm64TabWorkerSmokePath, isDesktopTauriPath, isPackageTestPath, isSchemaContractPath, isTelegramDaemonGenerationGuardFile, isWindowsSessionPathRegressionPath, loadBuildInventory, matrixBatchIdentity, needsDarwinArm64TabWorkerSmoke, needsTelegramDaemonGenerationGuard, needsWindowsSessionPathRegression, normalizeChangedPaths, omittedPackageTestPaths, packageScriptCommand, planFullTasks, planTargetedTasks, planTasks, requiresCargoWorkspaceEmergency, resolvePackageCwd, runCommand, runCommandWithTimeout, taskTimeoutMinutes, validateAffectedAggregate, type AffectedAggregateResults, type CargoInventoryUnit, type TaskMatrixEntry, type WorkspacePackage } from "./ci-dev-affected";
import fc from "fast-check";
import { enumerateTestFiles, selectShard } from "./run-bun-test-files";
import {
	runSdkProductionHostIsolated,
	sdkProductionHostIsolatedSuites,
} from "./run-sdk-production-host-isolated";

// Matrix planning validates live workspace and Cargo manifests in subprocesses.
// Hosted runners can need more than Bun's 5s default during their first cold scan.
setDefaultTimeout(30_000);

const packages: WorkspacePackage[] = [
	{
		name: "@gajae-code/example",
		dir: "packages/example",
		manifest: { name: "@gajae-code/example", scripts: { check: "true", test: "true" } },
	},
];

const EMBEDDED_DOCS_GATE_KEY = "test:packages/coding-agent/test/docs-index-lazy.test.ts";

test("the production SDK host suites run sequentially and stop after a failure", async () => {
	const started: string[] = [];
	let active = 0;
	let maxActive = 0;
	const exitCode = await runSdkProductionHostIsolated(async suite => {
		active += 1;
		maxActive = Math.max(maxActive, active);
		started.push(suite.file);
		await Bun.sleep(1);
		active -= 1;
		return suite.file === sdkProductionHostIsolatedSuites[0].file ? 0 : 17;
	});
	expect(sdkProductionHostIsolatedSuites.length).toBeGreaterThan(2);
	expect(started).toEqual(sdkProductionHostIsolatedSuites.slice(0, 2).map(suite => suite.file));
	expect(maxActive).toBe(1);
	expect(exitCode).toBe(17);
});

async function planForPaths(paths: readonly string[]) {
	return await planTasks(paths, packages);
}

test("derives Telegram daemon guard coverage from the manifest inventory", async () => {
	const claimed = Object.values(telegramDaemonGenerationManifest.inventory).flatMap(inventory => Object.keys(inventory));
	expect(claimed.length).toBeGreaterThan(0);
	expect(claimed.every(isTelegramDaemonGenerationGuardFile)).toBe(true);
	expect(needsTelegramDaemonGenerationGuard(claimed)).toBe(true);
	expect(needsTelegramDaemonGenerationGuard(["packages/coding-agent/src/sdk/bus/unrelated.ts"])).toBe(false);
	expect(needsTelegramDaemonGenerationGuard(["packages/coding-agent/src/sdk/bus/new-telegram-daemon.ts"])).toBe(true);
	expect(needsTelegramDaemonGenerationGuard(["packages/coding-agent/src/sdk/bus/daemon-paths-v2.ts"])).toBe(true);

	const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
	const guardStart = workflow.indexOf("  telegram-daemon-generation:\n");
	const guardEnd = workflow.indexOf("\n  windows-dev-doctor:", guardStart);
	const guard = workflow.slice(guardStart, guardEnd);
	expect(workflow).toContain("has_protected_daemon_decl: ${{ steps.plan.outputs.has_protected_daemon_decl }}");
	expect(guard).toContain("needs.affected-plan.outputs.has_protected_daemon_decl == 'true'");
	expect(guard).not.toContain("needs.affected-plan.outputs.changed_paths");
});

describe("planTasks command shape (issue #622)", () => {
	test("no scheduled command uses the false-green standalone `bun --cwd <dir>` form", async () => {
		const tasks = await planForPaths(["packages/example/src/index.ts"]);
		expect(tasks.length).toBeGreaterThan(0);
		for (const task of tasks) {
			expect(task.command).not.toContain("--cwd");
			expect(task.command.some(arg => arg.startsWith("--cwd"))).toBe(false);
		}
	});


	test("package check/test tasks run `bun run <script>` in the package cwd", async () => {
		const tasks = await planForPaths(["packages/example/src/index.ts"]);
		const check = tasks.find(task => task.key === "check:@gajae-code/example");
		const runTest = tasks.find(task => task.key === "test:@gajae-code/example");
		expect(check).toBeDefined();
		expect(runTest).toBeDefined();
		expect(check?.command).toEqual(["bun", "run", "check"]);
		expect(runTest?.command).toEqual(["bun", "run", "test"]);
		expect(check?.cwd).toBe(resolvePackageCwd("packages/example"));
		expect(runTest?.cwd).toBe(resolvePackageCwd("packages/example"));
	});

});

describe("desktop standalone Tauri crate coverage", () => {
	test("PR and push plans select standalone Tauri check and test tasks for crate changes", async () => {
		const paths = ["packages/desktop/src-tauri/src/main.rs"];
		for (const tasks of [await planTargetedTasks(paths, [], []), await planTasks(paths, packages)]) {
			const check = tasks.find(task => task.key === "desktop-tauri-check");
			const runTest = tasks.find(task => task.key === "desktop-tauri-test");
			expect(check).toBeDefined();
			expect(runTest).toBeDefined();
			expect(check?.command).toEqual(packageScriptCommand("check:tauri"));
			expect(runTest?.command).toEqual(packageScriptCommand("test:tauri"));
			expect(check?.cwd).toBe(resolvePackageCwd("packages/desktop"));
			expect(runTest?.cwd).toBe(resolvePackageCwd("packages/desktop"));
			const capabilities = { rust: true, nextest: false, nativeConsumer: false, nativeProducer: false };
			expect(check?.capabilities).toEqual(capabilities);
			expect(runTest?.capabilities).toEqual(capabilities);
		}
	});

	test("Tauri manifest and lockfile changes select the standalone crate checks", async () => {
		for (const changedPath of ["packages/desktop/src-tauri/Cargo.toml", "packages/desktop/src-tauri/Cargo.lock"]) {
			expect(isDesktopTauriPath(changedPath)).toBe(true);
			const tasks = await planTargetedTasks([changedPath], [], []);
			expect(tasks.some(task => task.key === "desktop-tauri-check")).toBe(true);
			expect(tasks.some(task => task.key === "desktop-tauri-test")).toBe(true);
		}
	});

	test("desktop app icon changes select standalone Tauri checks and the icon asset regression", async () => {
		const changedPath = "packages/desktop/icon.png";
		const iconTest = "packages/desktop/test/icon.test.ts";
		expect(await Bun.file(path.join(import.meta.dir, "..", iconTest)).exists()).toBe(true);
		expect(isDesktopTauriPath(changedPath)).toBe(true);

		const targeted = await planTargetedTasks([changedPath], [], []);
		const keys = targeted.map(task => task.key);
		expect(keys).toContain("desktop-tauri-check");
		expect(keys).toContain("desktop-tauri-test");
		expect(keys).toContain(`test:${iconTest}`);
		expect(targeted.find(task => task.key === `test:${iconTest}`)?.command).toEqual(["bun", "test", iconTest]);
		expect(targeted.find(task => task.key === `test:${iconTest}`)?.cwd).toBeUndefined();

		const pushed = await planTasks([changedPath], packages);
		expect(pushed.some(task => task.key === "desktop-tauri-check")).toBe(true);
		expect(pushed.some(task => task.key === "desktop-tauri-test")).toBe(true);
	});

	test("non-app changes do not select standalone Tauri tasks", async () => {
		for (const paths of [["packages/desktop/src/index.ts"], ["packages/coding-agent/src/cli.ts"]]) {
			const pr = await planTargetedTasks(paths, [], []);
			const push = await planTasks(paths, packages);
			expect(pr.some(task => task.key.startsWith("desktop-tauri-"))).toBe(false);
			expect(push.some(task => task.key.startsWith("desktop-tauri-"))).toBe(false);
		}
	});

	test("Tauri tasks are rust fast-lane shards and do not require native addon builds", async () => {
		const tasks = await planTargetedTasks(["packages/desktop/src-tauri/src/main.rs"], [], []);
		const entries = await describeTasks(tasks);
		const tauri = entries.filter(entry => entry.key.startsWith("desktop-tauri-"));
		expect(tauri.map(entry => entry.key).sort()).toEqual(["desktop-tauri-check", "desktop-tauri-test"]);
		expect(tauri.every(entry => entry.rust && !entry.nextest && !entry.native && !entry.nativeBuild && entry.cwd === "packages/desktop")).toBe(true);
		const batches = batchTaskShards(tauri.map((entry, slot) => ({ ...entry, slot })));
		expect(batches.fast.flatMap(batch => JSON.parse(batch.keys) as string[]).sort()).toEqual(["desktop-tauri-check", "desktop-tauri-test"]);
		expect(batches.native).toEqual([]);
	});

	test("desktop package scripts target the standalone manifest and CI installs Linux Tauri deps only for Tauri shards", async () => {
		const manifest = await Bun.file(path.join(import.meta.dir, "..", "packages", "desktop", "package.json")).json() as { scripts?: Record<string, string> };
		expect(manifest.scripts?.["check:tauri"]).toBe("cargo check --manifest-path src-tauri/Cargo.toml --locked");
		expect(manifest.scripts?.["test:tauri"]).toBe("cargo test --manifest-path src-tauri/Cargo.toml --locked");
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		const fastStart = workflow.indexOf("\n  affected-fast-shards:\n");
		const fastEnd = workflow.indexOf("\n  pr-preflight:\n", fastStart);
		expect(fastStart).toBeGreaterThan(0);
		expect(fastEnd).toBeGreaterThan(fastStart);
		const fastJob = workflow.slice(fastStart, fastEnd);
		const installStart = fastJob.indexOf("- name: Install Tauri native build dependencies");
		expect(installStart).toBeGreaterThan(0);
		const installStep = fastJob.slice(installStart, fastJob.indexOf("- name: Generate Tauri crate icons", installStart));
		for (const token of [
			"if: ${{ contains(matrix.keys, 'desktop-tauri-') }}",
			"sudo apt-get update",
			"libwebkit2gtk-4.1-dev",
			"libgtk-3-dev",
			"libsoup-3.0-dev",
			"libayatana-appindicator3-dev",
			"librsvg2-dev",
		]) {
			expect(installStep).toContain(token);
		}
		expect(installStep).not.toContain("||");
		const iconStep = fastJob.slice(installStart, fastJob.indexOf("- name: Run affected task shard", installStart));
		expect(iconStep).toContain("- name: Generate Tauri crate icons");
		expect(iconStep).toContain("working-directory: packages/desktop");
		expect(iconStep).toContain("run: bun run icons");
		expect(workflow.indexOf("Install Tauri native build dependencies", fastEnd)).toBe(-1);
		expect(workflow.indexOf("Generate Tauri crate icons", fastEnd)).toBe(-1);
	});

	test("Main CI full plan and matrix prepare the standalone Tauri crate tasks", async () => {
		const tasks = planFullTasks(packages);
		const tauri = tasks.filter(task => task.key.startsWith("desktop-tauri-"));
		expect(tauri.map(task => task.key).sort()).toEqual(["desktop-tauri-check", "desktop-tauri-test"]);
		for (const task of tauri) {
			expect(task.cwd).toBe(resolvePackageCwd("packages/desktop"));
			expect(task.capabilities).toEqual({ rust: true, nextest: false, nativeConsumer: false, nativeProducer: false });
		}
		expect(tauri.find(task => task.key === "desktop-tauri-check")?.command).toEqual(packageScriptCommand("check:tauri"));
		expect(tauri.find(task => task.key === "desktop-tauri-test")?.command).toEqual(packageScriptCommand("test:tauri"));
		const entries = await describeTasks(tauri);
		expect(entries.every(entry => entry.rust && !entry.nextest && !entry.native && !entry.nativeBuild && entry.cwd === "packages/desktop")).toBe(true);

		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "ci.yml")).text();
		const shardsStart = workflow.indexOf("\n   main_shards:\n");
		const shardsEnd = workflow.indexOf("\n   acp_conformance:\n", shardsStart);
		expect(shardsStart).toBeGreaterThan(0);
		expect(shardsEnd).toBeGreaterThan(shardsStart);
		const shardsJob = workflow.slice(shardsStart, shardsEnd);
		const installStart = shardsJob.indexOf("- name: Install Tauri native build dependencies");
		const iconStart = shardsJob.indexOf("- name: Generate Tauri crate icons", installStart);
		const runStart = shardsJob.indexOf("- name: Run task shard", iconStart);
		expect(installStart).toBeGreaterThan(0);
		expect(iconStart).toBeGreaterThan(installStart);
		expect(runStart).toBeGreaterThan(iconStart);
		const installStep = shardsJob.slice(installStart, iconStart);
		expect(installStep).toContain("if: ${{ contains(matrix.key, 'desktop-tauri-') }}");
		expect(installStep).not.toContain("matrix.keys");
		for (const token of [
			"sudo apt-get update",
			"build-essential",
			"libwebkit2gtk-4.1-dev",
			"libgtk-3-dev",
			"libsoup-3.0-dev",
			"libayatana-appindicator3-dev",
			"librsvg2-dev",
			"libxdo-dev",
			"libssl-dev",
			"pkg-config",
		]) {
			expect(installStep).toContain(token);
		}
		expect(installStep).not.toContain("||");
		const iconStep = shardsJob.slice(iconStart, runStart);
		expect(iconStep).toContain("if: ${{ contains(matrix.key, 'desktop-tauri-') }}");
		expect(iconStep).toContain("working-directory: packages/desktop");
		expect(iconStep).toContain("run: bun run icons");
		expect(workflow.indexOf("Install Tauri native build dependencies", shardsEnd)).toBe(-1);
		expect(workflow.indexOf("Generate Tauri crate icons", shardsEnd)).toBe(-1);
	});
});

describe("dev-ci canonical-plan workflow contract", () => {
	test("pins independent no-shard and multi-shard detached-document byte oracles", async () => {
		const noShardManifest = "{\"schemaVersion\":1,\"subject\":\"ci-dev-affected-evidence\",\"sourceSha\":\"0123456789abcdef0123456789abcdef01234567\",\"planDigest\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"planMode\":\"pr\",\"replayScope\":{\"repository\":\"owner/repo\",\"workflow\":\"Dev CI\",\"runId\":\"42\"},\"aggregateResults\":{\"plan\":\"success\",\"native\":\"skipped\",\"shards\":\"skipped\",\"windowsDoctor\":\"skipped\",\"windowsDoctorRequired\":\"false\",\"windowsNativeToolchain\":\"skipped\",\"windowsNativeToolchainRequired\":\"false\",\"telegramGuard\":\"skipped\",\"telegramGuardRequired\":\"false\",\"telegramWindows\":\"skipped\",\"telegramWindowsRequired\":\"false\",\"hasNative\":\"false\",\"hasTasks\":\"false\",\"darwinArm64TabWorkerSmoke\":\"skipped\",\"darwinArm64TabWorkerSmokeRequired\":\"false\"},\"taskIdentities\":[],\"childEvidence\":[{\"name\":\".ci-dev-affected-plan.json\",\"sha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\"}]}\n";
		const multiShardManifest = "{\"schemaVersion\":1,\"subject\":\"ci-dev-affected-evidence\",\"sourceSha\":\"0123456789abcdef0123456789abcdef01234567\",\"planDigest\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"planMode\":\"push\",\"replayScope\":{\"repository\":\"owner/repo\",\"workflow\":\"Dev CI\",\"runId\":\"42\"},\"aggregateResults\":{\"plan\":\"success\",\"native\":\"success\",\"shards\":\"success\",\"windowsDoctor\":\"success\",\"windowsDoctorRequired\":\"true\",\"windowsNativeToolchain\":\"success\",\"windowsNativeToolchainRequired\":\"true\",\"telegramGuard\":\"success\",\"telegramGuardRequired\":\"true\",\"telegramWindows\":\"success\",\"telegramWindowsRequired\":\"true\",\"hasNative\":\"true\",\"hasTasks\":\"true\",\"darwinArm64TabWorkerSmoke\":\"skipped\",\"darwinArm64TabWorkerSmokeRequired\":\"false\"},\"taskIdentities\":[{\"key\":\"one\",\"identity\":\"id-one\"},{\"key\":\"two\",\"identity\":\"id-two\"}],\"childEvidence\":[{\"name\":\".ci-dev-affected-plan.json\",\"sha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\"},{\"name\":\".ci-dev-shard-receipts/0.json\",\"sha256\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\"},{\"name\":\".ci-dev-shard-receipts/1.json\",\"sha256\":\"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd\"}]}\n";
		const noShardReceipt = "{\"schemaVersion\":1,\"subject\":\"ci-dev-affected-evidence\",\"manifestSha256\":\"a4069f49c385d008aebe32436bb4cbde309cae51d28c4236bb0e33f0be186094\",\"sourceSha\":\"0123456789abcdef0123456789abcdef01234567\",\"planDigest\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"replayScope\":{\"repository\":\"owner/repo\",\"workflow\":\"Dev CI\",\"runId\":\"42\"}}\n";
		const multiShardReceipt = "{\"schemaVersion\":1,\"subject\":\"ci-dev-affected-evidence\",\"manifestSha256\":\"760601ea59164b84d93bc4bf192085447ea86c90e969b080aeea48828f1b5320\",\"sourceSha\":\"0123456789abcdef0123456789abcdef01234567\",\"planDigest\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"replayScope\":{\"repository\":\"owner/repo\",\"workflow\":\"Dev CI\",\"runId\":\"42\"}}\n";
		const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
		expect(hash(noShardManifest)).toBe("a4069f49c385d008aebe32436bb4cbde309cae51d28c4236bb0e33f0be186094");
		expect(hash(multiShardManifest)).toBe("760601ea59164b84d93bc4bf192085447ea86c90e969b080aeea48828f1b5320");
		expect(hash(noShardReceipt)).toBe("7f3cb1ebf7ca106b8030dd79353dabbc57ed22137ac41e169cc5700d29493091");
		expect(hash(multiShardReceipt)).toBe("2c298faf1d92681cef1499a7526d1df0e8aee947694804d50aa47e015b222e26");
	});
	test("requires a pull request exact head to contain the event base before planning", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		const guardStart = workflow.indexOf("      - name: Verify PR head contains exact base");
		const guardEnd = workflow.indexOf("\n      - ", guardStart + 1);
		const guard = workflow.slice(guardStart, guardEnd);
		expect(guardStart).toBeGreaterThan(0);
		expect(guard).toContain("if: ${{ github.event_name == 'pull_request' }}");
		expect(guard).toContain('if ! git fetch --no-tags origin "${GITHUB_BASE_SHA}"; then');
		expect(guard).toContain("Could not fetch immutable event base ${GITHUB_BASE_SHA}");
		expect(guard).toContain('if git merge-base --is-ancestor "${GITHUB_BASE_SHA}" HEAD; then');
		expect(guard).toContain("merge-base exit ${status}");
		expect(guard).toContain("rebase onto current ${GITHUB_BASE_REF}");
	});

	test("a metadata-only edited run cannot cancel the validation run for the same ref", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		const concurrency = workflow.slice(workflow.indexOf("\nconcurrency:"), workflow.indexOf("\njobs:"));
		// Job-level `if:` runs far too late to matter here: a run that joins the
		// shared group cancels the in-progress validation before any condition is
		// evaluated, which would leave the SHA with no completed validation while
		// skipped required jobs still report success. Metadata-only edits therefore
		// need their own group AND must not cancel.
		expect(concurrency).toContain("metadata-edit");
		expect(concurrency).toContain("github.event.changes.body != null");
		const cancel = concurrency.slice(concurrency.indexOf("cancel-in-progress:"));
		expect(cancel).toContain("github.event.changes.body != null");
		expect(cancel).toContain("github.event.changes.title != null");
		expect(cancel).toContain("github.event.changes.base == null");
	});

	test("base-change edits keep every validation root enabled even with metadata", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		// Retargeting a PR can be the first validation for its head/base pair.
		// Metadata may skip only when there is no simultaneous base change.
		expect(workflow).not.toContain("github.event.action != 'edited'");
		for (const root of ["affected-plan", "affected-evidence-producer", "affected", "gjc-state-gates", "gjc-state-gates-relevance"]) {
			const start = workflow.indexOf(`\n  ${root}:\n`);
			expect(start).toBeGreaterThan(0);
			const guard = workflow.slice(start, workflow.indexOf("\n    runs-on:", start));
			expect(guard).toContain("(github.event.changes.body != null || github.event.changes.title != null)");
			expect(guard).toContain("github.event.changes.base == null");
		}
	});

	test("skips code-validation roots for metadata-only edits", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		// `edited` stays in the trigger list because retargeting a PR to another base
		// is an `edited` event that must re-validate; body/title-only edits are skipped below.
		expect(workflow).toContain("types: [opened, edited, synchronize, reopened, ready_for_review]");
		expect(workflow).not.toContain("pr-contract-bootstrap:");

		// Every job that validates code must opt out of a metadata-only edit.
		// Metadata changes no tree, so running them re-queues an identical matrix and
		// cancel-in-progress kills the run that was already doing the work.
		// Roots need an explicit guard; the rest inherit it by depending on a
		// skipped `affected-plan` (their conditions read its outputs) or on a
		// skipped `affected` result.
		for (const root of ["affected-plan", "affected-evidence-producer", "affected", "gjc-state-gates", "gjc-state-gates-relevance"]) {
			const start = workflow.indexOf(`\n  ${root}:\n`);
			expect(start).toBeGreaterThan(0);
			const guard = workflow.slice(start, workflow.indexOf("\n    runs-on:", start));
			expect(guard).toContain("github.event.changes.body != null");
			expect(guard).toContain("github.event.changes.title != null");
			expect(guard).toContain("github.event.changes.base == null");
		}
	});

	test("uses a detached finalized evidence producer and artifact-ID consumer", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		expect(workflow).toContain("affected-evidence-producer:");
		expect(workflow).toContain("name: Affected path validation / evidence producer");
		expect(workflow).toContain(
			"    name: ${{ ((github.event_name == 'workflow_dispatch' && inputs.head_sha != '') || (github.event_name == 'pull_request' && github.event.action == 'edited' && (github.event.changes.body != null || github.event.changes.title != null) && github.event.changes.base == null)) && 'Not code evidence - affected validation skipped' || 'Affected path validation' }}",
		);
		expect(workflow).toContain("needs: [affected-evidence-producer, affected-plan, native-build, affected-shards, affected-fast-shards, ci-meta-tests, telegram-daemon-generation, windows-dev-doctor, windows-native-build-toolchain, windows-telegram-daemon-safety, affected-darwin-arm64-tab-worker-smoke]");
		expect(workflow).toContain("artifact_id: ${{ steps.upload-evidence.outputs.artifact-id }}");
		expect(workflow).toContain("artifact_digest: ${{ steps.upload-evidence.outputs.artifact-digest }}");
		expect(workflow).toContain("artifact-ids: ${{ needs.affected-evidence-producer.outputs.artifact_id }}");
		const finalizedDownloadStart = workflow.indexOf("      - name: Download finalized affected evidence");
		const finalizedDownloadEnd = workflow.indexOf("\n      - ", finalizedDownloadStart + 1);
		expect(workflow.slice(finalizedDownloadStart, finalizedDownloadEnd)).toContain("merge-multiple: true");
		const uploadStart = workflow.indexOf("      - name: Upload affected evidence");
		const uploadEnd = workflow.indexOf("\n\n  affected:", uploadStart);
		expect(workflow.slice(uploadStart, uploadEnd)).toContain("overwrite: true");
		expect(workflow).toContain("CI_DEV_EVIDENCE_ROOT: ${{ runner.temp }}/ci-dev-affected-evidence");
		expect(workflow).toContain("rm -rf \"$CI_DEV_EVIDENCE_ROOT\"");
		expect(workflow).toContain("--write-affected-evidence");
		expect(workflow).toContain("--validate-affected-evidence");
		expect(workflow).toContain(".ci-dev-affected-evidence.json");
		expect(workflow).toContain(".ci-dev-affected-evidence.receipt.json");
		expect(workflow).not.toContain("evidencePath");
		expect(workflow).toContain("CI_DEV_TELEGRAM_GUARD_RESULT: ${{ needs.telegram-daemon-generation.result }}");
		expect(workflow).toContain(
			"CI_DEV_TELEGRAM_GUARD_REQUIRED: ${{ needs.affected-plan.outputs.has_protected_daemon_decl }}",
		);
		expect(workflow).toContain("CI_DEV_TELEGRAM_WINDOWS_RESULT: ${{ needs.windows-telegram-daemon-safety.result }}");
		expect(workflow).toContain("CI_DEV_TELEGRAM_WINDOWS_REQUIRED:");
		expect(workflow).toContain("bun test ./packages/natives/test/path-identity-windows.test.ts");
		expect(workflow).toContain("contains(needs.affected-plan.outputs.changed_paths, 'packages/natives/test/path-identity-windows.test.ts')");
		expect(workflow).toContain("contains(needs.affected-plan.outputs.changed_paths, 'packages/natives/native/index.js')");
		expect(workflow).not.toContain("pull_request_target");
		const evidenceProducerBlock = workflow.slice(workflow.indexOf("  affected-evidence-producer:\n"), workflow.indexOf("\n  affected:\n"));
		expect(evidenceProducerBlock).not.toContain("github.run_attempt");
		expect(workflow).toContain("github.run_attempt");
		expect(workflow).toContain("artifact_digest");
		expect(workflow).toContain("remains a required producer audit binding");
		expect(workflow).not.toContain("continue-on-error");
		const protectedJobStart = workflow.indexOf("  affected:\n");
		const protectedJobEnd = workflow.indexOf("\n  gjc-state-gates-relevance:", protectedJobStart);
		expect(protectedJobStart).toBeGreaterThan(-1);
		expect(protectedJobEnd).toBeGreaterThan(protectedJobStart);
		const protectedJob = workflow.slice(protectedJobStart, protectedJobEnd);
		expect(protectedJob).toContain(
			"if: ${{ always() && !(github.event_name == 'workflow_dispatch' && inputs.head_sha != '') && !(github.event_name == 'pull_request' && github.event.action == 'edited' && (github.event.changes.body != null || github.event.changes.title != null) && github.event.changes.base == null) }}",
		);
		expect(protectedJob).toContain("name: Validate finalized affected evidence");
		expect(protectedJob).not.toContain("continue-on-error");
		const validationStart = protectedJob.indexOf("name: Validate finalized affected evidence");
		expect(protectedJob.slice(validationStart)).not.toContain("\n        if:");
		const protectedJobEnv = protectedJob.slice(0, protectedJob.indexOf("    steps:"));
		expect(protectedJobEnv).not.toContain("runner.temp");
		const preparationStart = protectedJob.indexOf("name: Fail closed on producer and live dependency results");
		const preparationEnd = protectedJob.indexOf("\n      - name:", preparationStart + 1);
		expect(protectedJob.slice(preparationStart, preparationEnd)).toContain("CI_DEV_EVIDENCE_ROOT: ${{ runner.temp }}/ci-dev-affected-evidence");
		expect(protectedJob.slice(validationStart)).toContain("CI_DEV_EVIDENCE_ROOT: ${{ runner.temp }}/ci-dev-affected-evidence");
	});
	test("gates exact-head Darwin tab-worker evidence through detached affected evidence", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		expect(workflow).toContain("has_darwin_arm64_tab_worker_smoke: ${{ steps.plan.outputs.has_darwin_arm64_tab_worker_smoke }}");
		expect(workflow).toContain("affected-darwin-arm64-tab-worker-smoke:");
		expect(workflow).toContain("runs-on: macos-15");
		expect(workflow).toContain("pattern: dev-native-${{ github.run_id }}-darwin-arm64");
		expect(workflow).not.toContain("pattern: dev-native-${{ github.run_id }}-darwin-arm64-*");
		expect(workflow).toContain("TARGET_PLATFORM: ${{ matrix.platform }}");
		expect(workflow).toContain("TARGET_ARCH: ${{ matrix.arch }}");
		expect(workflow).toContain("process.platform");
		expect(workflow).toContain("process.arch");
		expect(workflow).toContain(
			'bun test ./packages/natives/test/diagnostic-loader.test.ts --test-name-pattern "verifies a local source addon"',
		);
		expect(workflow).toContain(
			'bun test ./packages/natives/test/diagnostic-loader.test.ts --test-name-pattern "uses the verified local build digest carried by a compiled binary"',
		);
		expect(workflow).toContain("Write immutable Darwin smoke receipt");
		expect(workflow).toContain("dev-affected-darwin-receipt-${{ github.run_id }}");
		const darwinReceiptUploadStart = workflow.indexOf("      - name: Upload Darwin smoke receipt");
		const darwinReceiptUploadEnd = workflow.indexOf("\n\n  # Same-class batches", darwinReceiptUploadStart);
		expect(darwinReceiptUploadStart).toBeGreaterThan(-1);
		expect(darwinReceiptUploadEnd).toBeGreaterThan(darwinReceiptUploadStart);
		expect(workflow.slice(darwinReceiptUploadStart, darwinReceiptUploadEnd)).toContain("overwrite: true");
		expect(workflow).toContain("Download Darwin smoke receipt");
		expect(workflow).toContain("Validate Darwin smoke receipt");
		expect(workflow).toContain(".ci-dev-darwin-arm64-receipt.json");
		expect(workflow).toContain("Validate finalized Darwin smoke receipt");
		expect(workflow).toContain("CI_DEV_DARWIN_ARM64_TAB_WORKER_SMOKE_RESULT");
		expect(workflow).toContain("CI_DEV_DARWIN_ARM64_TAB_WORKER_SMOKE_REQUIRED");
	});

	test("routes the Windows session-path regression suite onto windows-latest and requires it", async () => {
		const workflow = await Bun.file(path.join(import.meta.dir, "..", ".github", "workflows", "dev-ci.yml")).text();
		expect(workflow).toContain("has_windows_session_path: ${{ steps.plan.outputs.has_windows_session_path }}");
		const windowsJob = workflow.slice(workflow.indexOf("  windows-dev-doctor:"), workflow.indexOf("\n  windows-native-build-toolchain:"));
		expect(windowsJob).toContain("runs-on: windows-latest");
		expect(windowsJob).toContain("needs.affected-plan.outputs.has_windows_session_path == 'true'");
		expect(windowsJob).toContain("Windows session-path canonicalization regression\n        shell: pwsh\n        run: |");
		// The `./` prefix is load-bearing on Windows: without it Bun treats the argument
		// as a name filter rather than a path, matches nothing, and exits 1. Pinned here
		// and enforced workflow-wide by dev-ci-guard-topology.test.ts.
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/session-manager/windows-canonical-path.test.ts");
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/session/managed-lock-lease.windows.test.ts");
		expect(windowsJob).toContain(
			"bun test ./packages/coding-agent/test/session/session-ownership.windows.test.ts\n          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
		);
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/sdk-session-index-fsync.windows.test.ts");
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/sdk-session-index-lock-contention.test.ts");
		const authorityRegressionCommand = "bun test ./packages/coding-agent/test/sdk-secure-local-authority.windows.test.ts";
		expect(windowsJob).toContain(`${authorityRegressionCommand}\n          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`);
		expect(windowsJob).toContain("pattern: dev-native-${{ github.run_id }}-win32-x64-*");
		const nativeVerifyCommand = "bun scripts/verify-diagnostic-artifact-provenance.ts --verify packages/natives/native";
		expect(windowsJob).toContain(nativeVerifyCommand);
		expect(windowsJob.indexOf(authorityRegressionCommand)).toBeGreaterThan(windowsJob.indexOf(nativeVerifyCommand));
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/file-lock-empty-dir.test.ts");
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/doctor-plugin-restore.test.ts");
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/file-lock-signed-identity.test.ts");
		expect(windowsJob).toContain(
			"cargo test -p pi-natives generic_removal_does_not_reserve_the_lock_retirement_name",
		);
		expect(windowsJob).toContain("crates/pi-natives/src/path_identity.rs");
		expect(windowsJob).toContain("bun test ./packages/natives/test/path-identity-windows.test.ts");
		expect(windowsJob).toContain("bun test ./packages/coding-agent/test/session-state-lock.test.ts");
		expect(windowsJob).toContain("bun test ./packages/natives/test/windows-runtime-install.windows.test.ts");
		// The required predicate must textually match the job gate so the aggregate
		// invariant (windowsDoctor === required ? success : skipped) never fails closed.
		expect(windowsJob).toContain("bun test ./packages/natives/test/walker-pool-unavailable.windows.test.ts");
		const requiredLines = workflow.split("\n").filter(line => line.includes("CI_DEV_WINDOWS_DOCTOR_REQUIRED:"));
		expect(requiredLines.length).toBe(2);
		for (const line of requiredLines) {
			expect(line).toContain("|| needs.affected-plan.outputs.has_windows_session_path == 'true'");
			expect(line).toContain("packages/coding-agent/test/file-lock-empty-dir.test.ts");
			expect(line).toContain("crates/pi-natives/src/path_identity.rs");
		}
	});

	describe("detached evidence subprocess contract", () => {
		const scriptPath = path.join(import.meta.dir, "ci-dev-affected.ts");
		const repoRoot = path.join(import.meta.dir, "..");
		const sourceSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
		const baseAggregate = {
			plan: "success",
			native: "skipped",
			shards: "skipped",
			python: "skipped",
			windowsDoctor: "skipped",
			windowsDoctorRequired: "false",
			windowsNativeToolchain: "skipped",
			windowsNativeToolchainRequired: "false",
			telegramGuard: "skipped",
			telegramGuardRequired: "false",
			telegramWindows: "skipped",
			telegramWindowsRequired: "false",
			hasNative: "false",
			hasTasks: "false",
			hasPython: "false",
			darwinArm64TabWorkerSmoke: "skipped",
			darwinArm64TabWorkerSmokeRequired: "false",
		};
		type EvidenceFixture = { root: string; env: Record<string, string>; plan: string; digest: string };

		async function fixture(tasks: unknown[] = []): Promise<EvidenceFixture> {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-evidence-"));
			const plan = JSON.stringify({ schemaVersion: 1, sourceSha, mode: "pr", paths: [], tasks });
			const digest = new Bun.CryptoHasher("sha256").update(plan).digest("hex");
			await fs.writeFile(path.join(root, ".ci-dev-affected-plan.json"), plan);
			const env: Record<string, string> = {
				CI_DEV_EVIDENCE_ROOT: root, CI_DEV_AFFECTED_PLAN: path.join(root, ".ci-dev-affected-plan.json"), CI_DEV_PLAN_SOURCE_SHA: sourceSha,
				CI_DEV_SOURCE_SHA: sourceSha, CI_DEV_PLAN_DIGEST: digest, CI_DEV_PLAN_MODE: "pr", GITHUB_REPOSITORY: "owner/repo", GITHUB_WORKFLOW: "Dev CI", GITHUB_RUN_ID: "42",
				CI_DEV_PLAN_RESULT: baseAggregate.plan, CI_DEV_NATIVE_RESULT: baseAggregate.native, CI_DEV_SHARDS_RESULT: baseAggregate.shards, CI_DEV_WINDOWS_DOCTOR_RESULT: baseAggregate.windowsDoctor,
				CI_DEV_WINDOWS_DOCTOR_REQUIRED: baseAggregate.windowsDoctorRequired, CI_DEV_WINDOWS_NATIVE_TOOLCHAIN_RESULT: baseAggregate.windowsNativeToolchain,
				CI_DEV_WINDOWS_NATIVE_TOOLCHAIN_REQUIRED: baseAggregate.windowsNativeToolchainRequired, CI_DEV_HAS_NATIVE: baseAggregate.hasNative, CI_DEV_HAS_TASKS: baseAggregate.hasTasks,
				CI_DEV_PYTHON_RESULT: baseAggregate.python, CI_DEV_HAS_PYTHON: baseAggregate.hasPython,
				CI_DEV_DARWIN_ARM64_TAB_WORKER_SMOKE_RESULT: baseAggregate.darwinArm64TabWorkerSmoke,
				CI_DEV_DARWIN_ARM64_TAB_WORKER_SMOKE_REQUIRED: baseAggregate.darwinArm64TabWorkerSmokeRequired,
				CI_DEV_TELEGRAM_GUARD_RESULT: baseAggregate.telegramGuard,
				CI_DEV_TELEGRAM_GUARD_REQUIRED: baseAggregate.telegramGuardRequired,
				CI_DEV_TELEGRAM_WINDOWS_RESULT: baseAggregate.telegramWindows,
				CI_DEV_TELEGRAM_WINDOWS_REQUIRED: baseAggregate.telegramWindowsRequired,
			};
			return { root, env, plan, digest };
		}
		async function invoke(env: Record<string, string>, command: string) {
			const proc = Bun.spawn(["bun", scriptPath, command], {
				cwd: repoRoot,
				env: {
					...process.env,
					CI_DEV_MATRIX_KEY: undefined,
					CI_DEV_MATRIX_TASKS: undefined,
					CI_DEV_MATRIX_RUST: undefined,
					CI_DEV_MATRIX_NEXTEST: undefined,
					CI_DEV_MATRIX_NATIVE: undefined,
					CI_DEV_MATRIX_IDENTITY: undefined,
					CI_DEV_SHARD_INDEX: undefined,
					AFFECTED_TASK_KEY: undefined,
					...env,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			return { exitCode: await proc.exited, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
		}
		async function withFixture(body: (value: EvidenceFixture) => Promise<void>, tasks: unknown[] = []) {
			const value = await fixture(tasks); try { await body(value); } finally { await fs.rm(value.root, { recursive: true, force: true }); }
		}

		test("produces deterministic no-shard evidence and validates it", async () => {
			await withFixture(async ({ root, env, digest }) => {
				const first = await invoke(env, "--write-affected-evidence");
				expect(first.exitCode).toBe(0); expect(first.stdout).toContain("affected evidence produced: 1 child evidence file(s)");
				const manifest = await fs.readFile(path.join(root, ".ci-dev-affected-evidence.json"), "utf8");
				const receipt = await fs.readFile(path.join(root, ".ci-dev-affected-evidence.receipt.json"), "utf8");
				const expectedManifest = `${JSON.stringify({ schemaVersion: 1, subject: "ci-dev-affected-evidence", sourceSha, planDigest: digest, planMode: "pr", replayScope: { repository: "owner/repo", workflow: "Dev CI", runId: "42" }, aggregateResults: baseAggregate, taskIdentities: [], childEvidence: [{ name: ".ci-dev-affected-plan.json", sha256: digest }] })}\n`;
				expect(manifest).toBe(expectedManifest);
				const expectedReceipt = `${JSON.stringify({ schemaVersion: 1, subject: "ci-dev-affected-evidence", manifestSha256: new Bun.CryptoHasher("sha256").update(expectedManifest).digest("hex"), sourceSha, planDigest: digest, replayScope: { repository: "owner/repo", workflow: "Dev CI", runId: "42" } })}\n`;
				expect(receipt).toBe(expectedReceipt);
				const validated = await invoke(env, "--validate-affected-evidence");
				expect(validated.exitCode).toBe(0); expect(validated.stdout).toContain("affected evidence validated: 1 child evidence file(s)");
				await fs.rm(path.join(root, ".ci-dev-affected-evidence.json")); await fs.rm(path.join(root, ".ci-dev-affected-evidence.receipt.json"));
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(0);
				expect(await fs.readFile(path.join(root, ".ci-dev-affected-evidence.json"), "utf8")).toBe(manifest);
				expect(await fs.readFile(path.join(root, ".ci-dev-affected-evidence.receipt.json"), "utf8")).toBe(receipt);
			});
		});

		test("produces and consumes a complete multi-shard bundle", async () => {
			const task = { key: "fixture-task", identity: "fixture:task", description: "fixture", command: ["true"], cwd: ".", capabilities: { rust: false, nextest: false, nativeConsumer: false, nativeProducer: false }, phase: "legacy" };
			await withFixture(async ({ root, env, digest }) => {
				const multiAggregate = { ...baseAggregate, hasTasks: "true", shards: "success" };
				const multiEnv = { ...env, CI_DEV_HAS_TASKS: multiAggregate.hasTasks, CI_DEV_SHARDS_RESULT: multiAggregate.shards };
				await fs.mkdir(path.join(root, ".ci-dev-shard-receipts"));
				const shardRaw = JSON.stringify({ key: task.key, identity: task.identity });
				await fs.writeFile(path.join(root, ".ci-dev-shard-receipts", "0.json"), shardRaw);
				expect((await invoke(multiEnv, "--write-affected-evidence")).stdout).toContain("affected evidence produced: 2 child evidence file(s)");
				const manifest = await fs.readFile(path.join(root, ".ci-dev-affected-evidence.json"), "utf8");
				const receipt = await fs.readFile(path.join(root, ".ci-dev-affected-evidence.receipt.json"), "utf8");
				const expectedManifest = `${JSON.stringify({ schemaVersion: 1, subject: "ci-dev-affected-evidence", sourceSha, planDigest: digest, planMode: "pr", replayScope: { repository: "owner/repo", workflow: "Dev CI", runId: "42" }, aggregateResults: multiAggregate, taskIdentities: [{ key: task.key, identity: task.identity }], childEvidence: [{ name: ".ci-dev-affected-plan.json", sha256: digest }, { name: ".ci-dev-shard-receipts/0.json", sha256: new Bun.CryptoHasher("sha256").update(shardRaw).digest("hex") }] })}\n`;
				expect(manifest).toBe(expectedManifest);
				const expectedReceipt = `${JSON.stringify({ schemaVersion: 1, subject: "ci-dev-affected-evidence", manifestSha256: new Bun.CryptoHasher("sha256").update(expectedManifest).digest("hex"), sourceSha, planDigest: digest, replayScope: { repository: "owner/repo", workflow: "Dev CI", runId: "42" } })}\n`;
				expect(receipt).toBe(expectedReceipt);
				const consumed = await invoke(multiEnv, "--validate-affected-evidence");
				expect(consumed.exitCode).toBe(0); expect(consumed.stdout).toContain("affected evidence validated: 2 child evidence file(s)");
				await fs.writeFile(path.join(root, ".ci-dev-shard-receipts", "1.json"), "{}");
				expect((await invoke(multiEnv, "--validate-affected-evidence")).exitCode).toBe(1);
			}, [task]);
		});

		test("fails closed for canonical, replay, child, layout, and pair failures", async () => {
			await withFixture(async ({ root, env }) => {
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(0);
				const manifest = path.join(root, ".ci-dev-affected-evidence.json"); const receipt = path.join(root, ".ci-dev-affected-evidence.receipt.json");
				for (const mutate of [
					async () => fs.writeFile(manifest, `${await fs.readFile(manifest, "utf8")}\n`),
					async () => fs.writeFile(receipt, "{}\n"),
					async () => fs.mkdir(path.join(root, ".ci-dev-shard-receipts")),
					async () => fs.writeFile(manifest, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(await fs.readFile(manifest))])),
					async () => fs.writeFile(receipt, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(await fs.readFile(receipt))])),
				]) {
					const originalManifest = await fs.readFile(manifest, "utf8"); const originalReceipt = await fs.readFile(receipt, "utf8"); await mutate();
					expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
					await fs.rm(path.join(root, ".ci-dev-shard-receipts"), { recursive: true, force: true }); await fs.writeFile(manifest, originalManifest); await fs.writeFile(receipt, originalReceipt);
				}
				await fs.writeFile(path.join(root, ".ci-dev-affected-plan.json"), "{}");
				expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
			}, []);
		});

		test("rejects pre-existing targets and removes its owned manifest after injected receipt failure", async () => {
			await withFixture(async ({ root, env }) => {
				await fs.writeFile(path.join(root, ".ci-dev-affected-evidence.json"), "occupied");
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(1);
				await fs.rm(path.join(root, ".ci-dev-affected-evidence.json"));
				expect((await invoke({ ...env, CI_DEV_INJECT_EVIDENCE_POST_MANIFEST_FAILURE: "true" }, "--write-affected-evidence")).exitCode).toBe(1);
				expect(await Bun.file(path.join(root, ".ci-dev-affected-evidence.json")).exists()).toBe(false);
				expect(await Bun.file(path.join(root, ".ci-dev-affected-evidence.receipt.json")).exists()).toBe(false);
			});
		});

		test("rejects replay, source, aggregate, task, child, and filesystem substitutions", async () => {
			await withFixture(async ({ root, env }) => {
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(0);
				const manifestPath = path.join(root, ".ci-dev-affected-evidence.json"); const receiptPath = path.join(root, ".ci-dev-affected-evidence.receipt.json");
				const originalManifest = await fs.readFile(manifestPath, "utf8"); const originalReceipt = await fs.readFile(receiptPath, "utf8");
				async function resign(mutator: (manifest: Record<string, unknown>) => void) {
					const manifest = JSON.parse(originalManifest) as Record<string, unknown>; mutator(manifest);
					const raw = `${JSON.stringify(manifest)}\n`; const digest = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
					const receipt = JSON.parse(originalReceipt) as Record<string, unknown>; receipt.manifestSha256 = digest;
					await fs.writeFile(manifestPath, raw); await fs.writeFile(receiptPath, `${JSON.stringify(receipt)}\n`);
					expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
					await fs.writeFile(manifestPath, originalManifest); await fs.writeFile(receiptPath, originalReceipt);
				}
				await resign(manifest => { delete (manifest.aggregateResults as Record<string, string>).hasPython; });
				await resign(manifest => { delete (manifest.aggregateResults as Record<string, string>).python; });
				await resign(manifest => { (manifest.replayScope as Record<string, string>).runId = "stale"; });
				await resign(manifest => { manifest.sourceSha = "abcdefabcdefabcdefabcdefabcdefabcdefabcd"; });
				await resign(manifest => { (manifest.aggregateResults as Record<string, string>).plan = "failure"; });
				await resign(manifest => { manifest.taskIdentities = [{ key: "extra", identity: "extra" }]; });
				await resign(manifest => { (manifest.childEvidence as Array<Record<string, string>>)[0]!.sha256 = "a".repeat(64); });
				await fs.rm(manifestPath); await fs.symlink(receiptPath, manifestPath);
				expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
				await fs.rm(manifestPath); await fs.mkdir(manifestPath);
				expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
			});
		});

		test("requires an explicit existing evidence root and rejects plan mode and capability drift", async () => {
			const absent = path.join(os.tmpdir(), `ci-dev-evidence-absent-${Date.now()}`);
			expect((await invoke({ CI_DEV_EVIDENCE_ROOT: absent }, "--validate-affected-evidence")).exitCode).toBe(1);
			await withFixture(async ({ root, env }) => {
				expect((await invoke({ ...env, CI_DEV_PLAN_MODE: "push" }, "--write-affected-evidence")).exitCode).toBe(1);
			}, []);
			const nativeTask = { key: "native-only", identity: "native-only", description: "native", command: ["true"], cwd: ".", capabilities: { rust: false, nextest: false, nativeConsumer: false, nativeProducer: true }, phase: "native-producer" };
			await withFixture(async ({ root, env }) => {
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(1);
				expect((await invoke({ ...env, CI_DEV_HAS_NATIVE: "true", CI_DEV_NATIVE_RESULT: "success" }, "--write-affected-evidence")).exitCode).toBe(0);
			}, [nativeTask]);
			const regularTask = { key: "regular", identity: "regular", description: "regular", command: ["true"], cwd: ".", capabilities: { rust: false, nextest: false, nativeConsumer: false, nativeProducer: false }, phase: "legacy" };
			await withFixture(async ({ root, env }) => {
				expect((await invoke({ ...env, CI_DEV_HAS_TASKS: "false", CI_DEV_SHARDS_RESULT: "skipped" }, "--write-affected-evidence")).exitCode).toBe(1);
			}, [regularTask]);
		});

		test("rejects unknown nested schemas, pair swaps, and receipt-side disagreement", async () => {
			await withFixture(async ({ root, env }) => {
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(0);
				const manifestPath = path.join(root, ".ci-dev-affected-evidence.json"); const receiptPath = path.join(root, ".ci-dev-affected-evidence.receipt.json");
				const manifest = await fs.readFile(manifestPath, "utf8"); const receipt = await fs.readFile(receiptPath, "utf8");
				for (const mutate of [
					async () => fs.writeFile(manifestPath, `${JSON.stringify({ ...JSON.parse(manifest), unknown: true })}\n`),
					async () => {
						const decoded = JSON.parse(manifest) as Record<string, unknown>;
						decoded.replayScope = { ...(decoded.replayScope as Record<string, unknown>), unknown: true };
						await fs.writeFile(manifestPath, `${JSON.stringify(decoded)}\n`);
					},
					async () => {
						const decoded = JSON.parse(manifest) as Record<string, unknown>;
						decoded.aggregateResults = { ...(decoded.aggregateResults as Record<string, unknown>), unknown: true };
						await fs.writeFile(manifestPath, `${JSON.stringify(decoded)}\n`);
					},
					async () => fs.writeFile(receiptPath, `${JSON.stringify({ ...JSON.parse(receipt), sourceSha: "abcdefabcdefabcdefabcdefabcdefabcdefabcd" })}\n`),
					async () => { await fs.writeFile(manifestPath, receipt); await fs.writeFile(receiptPath, manifest); },
				]) {
					await mutate(); expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
					await fs.writeFile(manifestPath, manifest); await fs.writeFile(receiptPath, receipt);
				}
			});
		});

		test("rejects malformed UTF-8 evidence bytes", async () => {
			await withFixture(async ({ root, env }) => {
				expect((await invoke(env, "--write-affected-evidence")).exitCode).toBe(0);
				await fs.writeFile(path.join(root, ".ci-dev-affected-evidence.json"), Uint8Array.from([0xff]));
				expect((await invoke(env, "--validate-affected-evidence")).exitCode).toBe(1);
			});
		});
	});

	test("aggregate result truth table rejects every missing, failed, cancelled, and unplanned dependency", async () => {
		const valid: AffectedAggregateResults[] = [
			{ plan: "success", native: "success", shards: "success", python: "success", windowsDoctor: "success", windowsDoctorRequired: "true", windowsNativeToolchain: "success", windowsNativeToolchainRequired: "true", telegramGuard: "success", telegramGuardRequired: "true", telegramWindows: "success", telegramWindowsRequired: "true", hasNative: "true", hasTasks: "true", hasPython: "true", darwinArm64TabWorkerSmoke: "success", darwinArm64TabWorkerSmokeRequired: "true" },
			{ plan: "success", native: "skipped", shards: "skipped", python: "skipped", windowsDoctor: "skipped", windowsDoctorRequired: "false", windowsNativeToolchain: "skipped", windowsNativeToolchainRequired: "false", telegramGuard: "skipped", telegramGuardRequired: "false", telegramWindows: "skipped", telegramWindowsRequired: "false", hasNative: "false", hasTasks: "false", hasPython: "false", darwinArm64TabWorkerSmoke: "skipped", darwinArm64TabWorkerSmokeRequired: "false" },
			{ plan: "success", native: "success", shards: "skipped", python: "skipped", windowsDoctor: "skipped", windowsDoctorRequired: "false", windowsNativeToolchain: "skipped", windowsNativeToolchainRequired: "false", telegramGuard: "success", telegramGuardRequired: "true", telegramWindows: "success", telegramWindowsRequired: "true", hasNative: "true", hasTasks: "false", hasPython: "false", darwinArm64TabWorkerSmoke: "skipped", darwinArm64TabWorkerSmokeRequired: "false" },
			{ plan: "success", native: "skipped", shards: "success", python: "skipped", windowsDoctor: "success", windowsDoctorRequired: "true", windowsNativeToolchain: "success", windowsNativeToolchainRequired: "true", telegramGuard: "success", telegramGuardRequired: "true", telegramWindows: "success", telegramWindowsRequired: "true", hasNative: "false", hasTasks: "true", hasPython: "false", darwinArm64TabWorkerSmoke: "skipped", darwinArm64TabWorkerSmokeRequired: "false" },
		];
		for (const results of valid) expect(() => validateAffectedAggregate(results)).not.toThrow();

		for (const results of [
			{ ...valid[0]!, plan: "failure" },
			{ ...valid[0]!, plan: "cancelled" },
			{ ...valid[0]!, native: "failure" },
			{ ...valid[0]!, native: "cancelled" },
			{ ...valid[0]!, shards: "failure" },
			{ ...valid[0]!, shards: "cancelled" },
			{ ...valid[0]!, shards: "skipped" },
			{ ...valid[0]!, windowsDoctor: "failure" },
			{ ...valid[0]!, windowsDoctor: "cancelled" },
			{ ...valid[0]!, windowsDoctor: "skipped" },
			{ ...valid[0]!, windowsNativeToolchain: "failure" },
			{ ...valid[0]!, windowsNativeToolchain: "cancelled" },
			{ ...valid[0]!, windowsNativeToolchain: "skipped" },
			{ ...valid[0]!, darwinArm64TabWorkerSmoke: "failure" },
			{ ...valid[0]!, darwinArm64TabWorkerSmoke: "cancelled" },
			{ ...valid[0]!, darwinArm64TabWorkerSmoke: "skipped" },
			{ ...valid[1]!, darwinArm64TabWorkerSmoke: "success" },
			{ ...valid[1]!, darwinArm64TabWorkerSmokeRequired: "" },
			{ ...valid[1]!, darwinArm64TabWorkerSmokeRequired: "maybe" },
			{ ...valid[0]!, telegramGuard: "failure" },
			{ ...valid[0]!, telegramGuard: "cancelled" },
			{ ...valid[0]!, telegramGuard: "skipped" },
			{ ...valid[0]!, telegramWindows: "failure" },
			{ ...valid[0]!, telegramWindows: "cancelled" },
			{ ...valid[0]!, telegramWindows: "skipped" },
			{ ...valid[1]!, telegramGuardRequired: "" },
			{ ...valid[1]!, telegramGuardRequired: "maybe" },
			{ ...valid[1]!, telegramWindowsRequired: "" },
			{ ...valid[1]!, telegramWindowsRequired: "maybe" },
			{ ...valid[1]!, windowsDoctor: "success" },
			{ ...valid[1]!, windowsNativeToolchain: "success" },
			{ ...valid[1]!, telegramGuard: "success" },
			{ ...valid[1]!, telegramWindows: "success" },
			{ ...valid[1]!, windowsDoctorRequired: "" },
			{ ...valid[1]!, windowsDoctorRequired: "maybe" },
			{ ...valid[1]!, windowsNativeToolchainRequired: "" },
			{ ...valid[1]!, windowsNativeToolchainRequired: "maybe" },
			{ ...valid[1]!, hasNative: "" },
			{ ...valid[1]!, hasTasks: "maybe" },
			{ ...valid[1]!, hasPython: "maybe" },
			{ ...valid[0]!, python: "skipped" },
			{ ...valid[1]!, python: "success" },
			{ ...valid[1]!, native: "success" },
			{ ...valid[1]!, shards: "success" },
		])
			expect(() => validateAffectedAggregate(results)).toThrow();
	});
});

	describe("deep-interview selector narrowing", () => {
		test("deep-interview-only changes avoid full workspace validation but still provide native artifacts", async () => {
			const tasks = await planForPaths([
				"packages/coding-agent/src/defaults/gjc/skills/deep-interview/SKILL.md",
				"packages/coding-agent/src/gjc-runtime/deep-interview-runtime.ts",
				"packages/coding-agent/test/default-gjc-definitions.test.ts",
				"packages/coding-agent/test/gjc-runtime/deep-interview-runtime.test.ts",
			]);
			expect(tasks.map(task => task.key)).toEqual([
				"native-linux-x64",
				"deep-interview-definitions",
				"deep-interview-runtime",
			]);
			const entries = await describeTasks(tasks);
			expect(entries.find(entry => entry.key === "native-linux-x64")?.nativeBuild).toBe(true);
			expect(entries.find(entry => entry.key === "deep-interview-definitions")?.native).toBe(true);
			expect(entries.find(entry => entry.key === "deep-interview-runtime")?.native).toBe(true);
			expect(tasks.some(task => task.key === "root-test")).toBe(false);
		});
	});

describe("runCommand executes package scripts in the target cwd (issue #622)", () => {
	const tempDirs: string[] = [];

	afterAll(async () => {
		await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	async function makePackage(): Promise<{ pkgDir: string; markerPath: string }> {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-"));
		tempDirs.push(tempDir);
		const pkgDir = path.join(tempDir, "pkg");
		await fs.mkdir(pkgDir, { recursive: true });
		const marker = "ran.marker";
		await fs.writeFile(
			path.join(pkgDir, "package.json"),
			JSON.stringify({
				name: "marker-pkg",
				scripts: {
					check: `node -e "require('node:fs').writeFileSync('${marker}','ran')"`,
					fail: "node -e \"process.exit(3)\"",
				},
			}),
		);
		return { pkgDir, markerPath: path.join(pkgDir, marker) };
	}

	test("the produced command actually runs the package script", async () => {
		const { pkgDir, markerPath } = await makePackage();
		const exitCode = await runCommand(packageScriptCommand("check"), pkgDir);
		expect(exitCode).toBe(0);
		expect(await Bun.file(markerPath).exists()).toBe(true);
	});

	test("a failing package script propagates its non-zero exit code", async () => {
		const { pkgDir } = await makePackage();
		const exitCode = await runCommand(packageScriptCommand("fail"), pkgDir);
		expect(exitCode).toBe(3);
	});

	test("runCommandWithTimeout kills the task process group and reports timeout", async () => {
		if (process.platform === "win32") return;
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-command-timeout-"));
		tempDirs.push(tempDir);
		const childPidFile = path.join(tempDir, "child.pid");
		const script = `const fs = require("node:fs"); const child = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] }); fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid)); await Bun.sleep(60000);`;
		const result = await runCommandWithTimeout([process.execPath, "-e", script], tempDir, 250);
		expect(result.timedOut).toBe(true);
		const childPid = Number((await Bun.file(childPidFile).text()).trim());
		expect(Number.isInteger(childPid)).toBe(true);
		const deadline = Date.now() + 2_000;
		let alive = true;
		while (Date.now() < deadline) {
			try {
				process.kill(childPid, 0);
			} catch {
				alive = false;
				break;
			}
			await Bun.sleep(20);
		}
		expect(alive).toBe(false);
	});

	test("the legacy `bun --cwd <dir>` form is a false green: exits 0 without running the script", async () => {
		const { pkgDir, markerPath } = await makePackage();
		// Spawn the buggy shape directly (captured, so the usage banner does not
		// flood test output) from a cwd that is NOT the package directory.
		const proc = Bun.spawn(["bun", "--cwd", pkgDir, "run", "check"], {
			cwd: os.tmpdir(),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		const output = stdout + stderr;
		expect(exitCode).toBe(0); // false green
		expect(await Bun.file(markerPath).exists()).toBe(false); // script never ran
		expect(output).toContain("Usage: bun run"); // it only printed help
	});
});

describe("describeTasks matrix emission", () => {
	test("package test task needs native, native build task is flagged, check does not", async () => {
		const entries = await describeTasks(await planForPaths(["packages/example/src/index.ts"]));
		const nativeBuild = entries.find(entry => entry.key === "native-linux-x64");
		const pkgTest = entries.find(entry => entry.key === "test:@gajae-code/example");
		const pkgCheck = entries.find(entry => entry.key === "check:@gajae-code/example");

		expect(nativeBuild?.nativeBuild).toBe(true);
		expect(nativeBuild?.native).toBe(false);
		expect(pkgTest?.native).toBe(true);
		expect(pkgTest?.nativeBuild).toBe(false);
		expect(pkgCheck?.native).toBe(false);
		expect(pkgCheck?.nativeBuild).toBe(false);

		// Every descriptor carries the serialized command plus boolean setup flags.
		for (const entry of entries) {
			expect(Array.isArray(entry.command)).toBe(true);
			expect(typeof entry.native).toBe("boolean");
			expect(typeof entry.rust).toBe("boolean");
			expect(typeof entry.nativeBuild).toBe("boolean");
		}
	});

	test("full-workspace root-check downloads the native artifact used by generated checks", async () => {
		const entries = await describeTasks(await planTasks(["tsconfig.json"], packages));
		const nativeBuild = entries.find(entry => entry.key === "native-linux-x64");
		const rootCheck = entries.find(entry => entry.key === "root-check");

		expect(nativeBuild?.nativeBuild).toBe(true);
		expect(rootCheck).toMatchObject({ command: ["bun", "run", "ci:check:full"], native: true, nativeBuild: false });
	});

	test("rust tasks are flagged rust and need no native addon", async () => {
		const entries = await describeTasks(await planTasks(["crates/pi-natives/src/lib.rs"], packages));
		const check = entries.find(entry => entry.key === "rust-check");
		const runTest = entries.find(entry => entry.key === "rust-test");

		expect(check?.rust).toBe(true);
		expect(check?.native).toBe(false);
		expect(runTest?.rust).toBe(true);
		expect(entries.every(entry => !entry.nativeBuild)).toBe(true);
	});

	test("selector self-check shards provision Rust without nextest in PR and push plans", async () => {
		const entries = [
			...await describeTasks(await planTargetedTasks(["scripts/ci-dev-affected.ts"], packages, [])),
			...await describeTasks(await planTasks(["scripts/ci-dev-affected.ts"], packages)),
		];
		for (const key of ["ci-selftest", "ci-dry-run", "affected-selftest", "affected-dry-run"]) {
			expect(entries.find(entry => entry.key === key)).toMatchObject({ rust: true, nextest: false });
		}
	});

	test("push affected selftest and risk canary selection cover CI changes", async () => {
		for (const changedPath of [".github/workflows/dev-ci.yml", "scripts/dev-ci-guard-topology.test.ts", "scripts/ci-virtual-integration.ts"]) {
			const tasks = await planTasks([changedPath], packages);
			const task = tasks.find(candidate => candidate.key === "affected-selftest");
			expect(task?.command).toEqual([
				"bun",
				"test",
				"scripts/ci-dev-affected.test.ts",
				"scripts/run-bun-test-files.test.ts",
				"scripts/dev-ci-guard-topology.test.ts",
				"scripts/ci-risk-canary-manifest.test.ts",
				"scripts/ci-virtual-integration.test.ts",
				"scripts/ci-gjc-state-gates.test.ts",
			]);
		}
		const riskTasks = await planTasks(["packages/coding-agent/src/session/session-manager.ts"], packages);
		expect(riskTasks.some(task => task.key === "test:packages/coding-agent/test/notifications-live-stream.test.ts")).toBe(true);
	});

	test("full plan includes the fresh-process harness regression", async () => {
		const task = planFullTasks(packages).find(candidate => candidate.key === "test:scripts/run-bun-test-files.test.ts");
		expect(task?.command).toEqual(["bun", "test", "scripts/run-bun-test-files.test.ts"]);
	});

	test("cwd is emitted repo-relative for package-scoped tasks", async () => {
		const entries = await describeTasks(await planForPaths(["packages/example/src/index.ts"]));
		const pkgCheck = entries.find(entry => entry.key === "check:@gajae-code/example");
		expect(pkgCheck?.cwd).toBe("packages/example");
	});
});

describe("--matrix-json and --task CLI fan-out", () => {
	const scriptPath = path.join(import.meta.dir, "ci-dev-affected.ts");
	const repoRoot = path.join(import.meta.dir, "..");
	const tempDirs: string[] = [];
	const sourceSha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
	const checkoutPlanPath = path.join(repoRoot, ".ci-dev-affected-plan.json");
	let preSuitePlanExists = false;
	let preSuitePlan: string | null = null;

	const assertCheckoutPlanPreserved = async (phase: string) => {
		const exists = await Bun.file(checkoutPlanPath).exists();
		if (preSuitePlanExists) {
			if (!exists) throw new Error(`${phase} deleted the checkout canonical plan`);
			if ((await Bun.file(checkoutPlanPath).text()) !== preSuitePlan) throw new Error(`${phase} modified the checkout canonical plan`);
		} else if (exists) {
			throw new Error(`${phase} created a checkout canonical plan`);
		}
	};

	beforeAll(async () => {
		preSuitePlanExists = await Bun.file(checkoutPlanPath).exists();
		preSuitePlan = preSuitePlanExists ? await Bun.file(checkoutPlanPath).text() : null;
	});

	afterAll(async () => {
		try {
			await assertCheckoutPlanPreserved("planner test suite");
		} finally {
			await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
		}
	});

	async function runScript(
		args: readonly string[],
		changedPaths: string,
		extraEnv: Record<string, string | undefined> = {},
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const planDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-plan-run-"));
		tempDirs.push(planDir);
		const planOutputFile = path.join(planDir, "plan.json");
		const proc = Bun.spawn(["bun", scriptPath, ...args], {
			cwd: repoRoot,
			// Default to push (broad) mode so these CLI cases stay deterministic
			// regardless of the GITHUB_EVENT_NAME/CI_DEV_PLAN_MODE of the CI run
			// executing them; PR-mode behavior is asserted via planTargetedTasks unit
			// tests and explicit shard-mode cases.
			env: {
				...process.env,
				CI_DEV_AFFECTED_PLAN: undefined,
				CI_DEV_AFFECTED_PLAN_OUTPUT: planOutputFile,
				CI_DEV_PLAN_DIGEST: undefined,
				CI_DEV_PLAN_SOURCE_SHA: undefined,
				GITHUB_SHA: undefined,
				CI_DEV_SOURCE_SHA: sourceSha,
				CI_DEV_MATRIX_IDENTITY: undefined,
				CI_DEV_MATRIX_KEY: undefined,
				CI_DEV_MATRIX_TASKS: undefined,
				CI_DEV_MATRIX_NATIVE: undefined,
				CI_DEV_MATRIX_NEXTEST: undefined,
				CI_DEV_MATRIX_RUST: undefined,
				CI_DEV_SHARD_INDEX: undefined,
				CI_DEV_SHARD_RECEIPTS: undefined,
				AFFECTED_TASK_KEY: undefined,
				GITHUB_EVENT_NAME: "push",
				CI_DEV_PLAN_MODE: "push",
				CI_DEV_CHANGED_PATHS: changedPaths,
				...extraEnv,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, exitCode };
	}

	test("--matrix-json emits JSON descriptors and GitHub planner outputs", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-matrix-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");

		const { stdout, exitCode } = await runScript(["--matrix-json"], "crates/pi-natives/src/lib.rs", {
			GITHUB_OUTPUT: outputFile,
		});
		expect(exitCode).toBe(0);

		const entries = JSON.parse(stdout.trim());
		expect(entries.some((entry: { key: string; rust: boolean; native: boolean }) => entry.key === "rust-check" && entry.rust === true && entry.native === false)).toBe(true);
		expect(entries.some((entry: { key: string; rust: boolean; nativeBuild: boolean }) => entry.key.startsWith("cargo-build:") && entry.rust === true && entry.nativeBuild === false)).toBe(true);
		expect(entries.filter((entry: { key: string }) => entry.key === "native-linux-x64")).toHaveLength(1);

		const output = await Bun.file(outputFile).text();
		expect(output).toContain("has_tasks=true");
		expect(output).toContain("has_python=false");
		expect(output).toContain("has_native=true");
		expect(output).toContain("changed_paths<<");

		const matrixLine = output.split("\n").find(line => line.startsWith("matrix="));
		expect(matrixLine).toBeDefined();
		const matrix = JSON.parse((matrixLine as string).slice("matrix=".length));
		expect(matrix.include.some((shard: { key: string }) => shard.key === "rust-check")).toBe(true);
		expect(matrix.include.some((shard: { key: string }) => shard.key.startsWith("cargo-build:"))).toBe(true);
		// Native build tasks never appear as shards.
		expect(matrix.include.every((shard: { key: string }) => shard.key !== "native-linux-x64")).toBe(true);
	});

	test("--matrix-json emits split fast/native shard and native build matrices", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-native-matrix-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const { stdout, exitCode } = await runScript(["--matrix-json"], "crates/pi-natives/src/lib.rs", {
			GITHUB_OUTPUT: outputFile,
		});
		expect(exitCode).toBe(0);
		const entries = JSON.parse(stdout.trim()) as Array<{ key: string; native: boolean; nativeBuild: boolean }>;
		expect(entries.some(entry => entry.key === "rust-check" && entry.native === false)).toBe(true);
		const output = await Bun.file(outputFile).text();
		const line = (name: string) => output.split("\n").find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
		expect(line("has_native_build")).toBe("true");
		expect(line("has_fast_tasks")).toBe("true");
		expect(line("has_native_tasks")).toBe("true");
		type Batch = { key: string; slot: number; tasks: string; keys: string; task_count: number; timeout_minutes: number; native: boolean; rust: boolean; nextest: boolean; identity: string };
		const fast = JSON.parse(line("matrix_fast") ?? "{}") as { include: Batch[] };
		const native = JSON.parse(line("matrix_native_shards") ?? "{}") as { include: Batch[] };
		const batchTasks = (batch: Batch) => JSON.parse(batch.tasks) as Array<{ key: string; identity: string; slot: number }>;
		expect(fast.include.some(batch => batchTasks(batch).some(task => task.key === "rust-check"))).toBe(true);
		expect(native.include.every(batch => typeof batch.slot === "number" && batchTasks(batch).every(task => task.key !== "rust-check"))).toBe(true);
		const build = JSON.parse(line("native_build_matrix") ?? "{}") as { include: Array<{ target: string; addon: string }> };
		expect(build.include.map(entry => entry.target)).toEqual(["linux-x64-baseline", "linux-x64-modern"]);
		expect(build.include.map(entry => entry.addon)).toEqual([
			"pi_natives.linux-x64-baseline.node",
			"pi_natives.linux-x64-modern.node",
		]);
	});

	test("--matrix-json excludes the legacy native producer from docs-only shards", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-docs-matrix-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const planFile = path.join(tempDir, "plan.json");

		const { stdout, exitCode } = await runScript(["--matrix-json"], "docs/acp-local-development.md", {
			GITHUB_EVENT_NAME: "pull_request",
			CI_DEV_PLAN_MODE: "pr",
			GITHUB_OUTPUT: outputFile,
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});
		expect(exitCode).toBe(0);
		expect((JSON.parse(stdout.trim()) as Array<{ key: string }>).map(entry => entry.key)).toEqual([
			"test:packages/coding-agent/test/docs-index-lazy.test.ts",
			"native-linux-x64",
		]);

		const output = await Bun.file(outputFile).text();
		expect(output).toContain("has_tasks=true");
		expect(output).toContain("has_native=true");
		const planDigest = output.split("\n").find(line => line.startsWith("plan_digest="))?.slice("plan_digest=".length);
		const planSourceSha = output.split("\n").find(line => line.startsWith("plan_source_sha="))?.slice("plan_source_sha=".length);
		expect(planDigest).toBeDefined();
		expect(planSourceSha).toBe(sourceSha);
		const matrix = JSON.parse((output.split("\n").find(line => line.startsWith("matrix=")) ?? "matrix={}").slice("matrix=".length)) as {
			include: Array<{ key: string; identity: string }>;
		};
		expect(matrix.include.map(entry => entry.key)).toEqual(["test:packages/coding-agent/test/docs-index-lazy.test.ts"]);

		const receiptDir = path.join(tempDir, "receipts");
		await fs.mkdir(receiptDir);
		for (const [index, entry] of matrix.include.entries()) {
			await Bun.write(path.join(receiptDir, `${index}.json`), JSON.stringify({ key: entry.key, identity: entry.identity }));
		}
		const validation = await runScript(["--validate-shard-receipts"], "", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
			CI_DEV_PLAN_DIGEST: planDigest,
			CI_DEV_PLAN_SOURCE_SHA: planSourceSha,
		});
		expect(validation.exitCode).toBe(0);
	});

	test("changed-path ranges use the canonical source head instead of ambient PR merge SHA", async () => {
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
		// The affected-shard checkout intentionally contains only the canonical source
		// commit. Reusing it as the base proves source-head authority without assuming
		// that unrelated parent or remote refs exist in the shallow checkout.
		const base = head;
		const missingMergeSha = "1".repeat(40);
		const pr = await runScript(["--matrix-json"], "", {
			GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "", GITHUB_BASE_SHA: base,
			GITHUB_SHA: missingMergeSha, CI_DEV_SOURCE_SHA: head,
		});
		expect(pr.exitCode).toBe(0);

		const push = await runScript(["--matrix-json"], "", {
			GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: base, GITHUB_BASE_SHA: "",
			GITHUB_SHA: missingMergeSha, CI_DEV_SOURCE_SHA: head,
		});
		expect(push.exitCode).toBe(0);

		const missingHead = await runScript(["--matrix-json"], "", {
			GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "", GITHUB_BASE_SHA: base,
			GITHUB_SHA: head, CI_DEV_SOURCE_SHA: "2".repeat(40),
		});
		expect(missingHead.exitCode).toBe(1);
		expect(missingHead.stderr).toContain("source head");
		expect(missingHead.stderr).toContain("is not available");
	});

	test("PR planning uses the event base SHA when the mutable base ref has moved", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-pr-base-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const planFile = path.join(tempDir, "plan.json");
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
		// Shard checkouts are depth-one, so use the canonical head as an available
		// event-base commit while the mutable base ref deliberately does not exist.
		const base = head;
		const result = await runScript(["--matrix-json"], "", {
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_BASE_REF: "ci-dev-affected-base-ref-moved",
			GITHUB_BASE_SHA: base,
			GITHUB_SHA: "f".repeat(40),
			CI_DEV_SOURCE_SHA: head,
			GITHUB_OUTPUT: outputFile,
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout.trim())).toBeInstanceOf(Array);
		const output = await Bun.file(outputFile).text();
		expect(output).toContain(`plan_source_sha=${head}`);
		expect(output).toContain("plan_digest=");
		expect(await Bun.file(planFile).exists()).toBe(true);
	});
	test("Cargo selection includes transitive dependents and never emits vendored shards", async () => {
		const sdk = await runScript(["--matrix-json"], "crates/gjc-sdk/src/lib.rs");
		expect(sdk.exitCode).toBe(0);
		const sdkKeys = (JSON.parse(sdk.stdout.trim()) as Array<{ key: string }>).map(entry => entry.key);
		expect(sdkKeys.filter(key => key.startsWith("cargo-build:"))).toEqual([
			"cargo-build:cargo:Z2pjLXNkaw:Y3JhdGVzL2dqYy1zZGsvQ2FyZ28udG9tbA",
			"cargo-build:cargo:cGktbmF0aXZlcw:Y3JhdGVzL3BpLW5hdGl2ZXMvQ2FyZ28udG9tbA",
		]);
		expect(sdkKeys.filter(key => key === "native-linux-x64")).toHaveLength(1);

		const vendored = await runScript(["--matrix-json"], "crates/brush-core-vendored/src/lib.rs");
		expect(vendored.exitCode).toBe(0);
		const vendoredKeys = (JSON.parse(vendored.stdout.trim()) as Array<{ key: string }>).map(entry => entry.key);
		expect(vendoredKeys.filter(key => key.startsWith("cargo-build:"))).toHaveLength(9);
		expect(vendoredKeys.some(key => key.includes("brush"))).toBe(false);
	});

	test("root/shared build inputs select every inventory TypeScript build in stable order", async () => {
		const { stdout, exitCode } = await runScript(["--matrix-json"], "bun.lock");
		expect(exitCode).toBe(0);
		const entries = JSON.parse(stdout.trim()) as Array<{ key: string }>;
		expect(entries.filter(entry => entry.key.startsWith("ts-build:")).map(entry => entry.key)).toEqual([
			"ts-build:ts:Y29kaW5nLWFnZW50:cGFja2FnZXMvY29kaW5nLWFnZW50",
			"ts-build:ts:c3RhdHM:cGFja2FnZXMvc3RhdHM",
		]);
	});

	test("package documentation changes do not schedule build shards", async () => {
		const { stdout, exitCode } = await runScript(["--matrix-json"], "packages/coding-agent/README.md", {
			CI_DEV_PLAN_MODE: "pr",
			PATH: `${path.dirname(Bun.which("bun") ?? process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
		});
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout.trim())).toEqual([]);
	});

	test("unknown unowned inputs fail open to every TypeScript and Cargo build family", async () => {
		for (const changedPath of ["Makefile", "packages/new-workspace/src/index.ts"]) {
			const { stdout, exitCode } = await runScript(["--matrix-json"], changedPath);
			expect(exitCode).toBe(0);
			const entries = JSON.parse(stdout.trim()) as Array<{ key: string }>;
			expect(entries.filter(entry => entry.key.startsWith("ts-build:")).map(entry => entry.key)).toHaveLength(2);
			expect(entries.filter(entry => entry.key.startsWith("cargo-build:")).map(entry => entry.key)).toHaveLength(9);
			expect(entries.filter(entry => entry.key === "native-linux-x64")).toHaveLength(1);
		}
	});

	test("native workspace changes have exact PR and push plans", async () => {
		const pr = await runScript(["--matrix-json"], "packages/natives/src/index.ts", { CI_DEV_PLAN_MODE: "pr" });
		expect(pr.exitCode).toBe(0);
		expect((JSON.parse(pr.stdout.trim()) as Array<{ key: string }>).map(entry => entry.key)).toEqual([
			"check:@gajae-code/natives",
			"install-methods",
			"native-linux-x64",
			"ts-build:ts:Y29kaW5nLWFnZW50:cGFja2FnZXMvY29kaW5nLWFnZW50",
			"ts-build:ts:c3RhdHM:cGFja2FnZXMvc3RhdHM",
		]);

		const push = await runScript(["--matrix-json"], "packages/natives/src/index.ts", { CI_DEV_PLAN_MODE: "push" });
		expect(push.exitCode).toBe(0);
		expect((JSON.parse(push.stdout.trim()) as Array<{ key: string }>).map(entry => entry.key)).toEqual([
			"check:@gajae-code/agent-core", "test:@gajae-code/agent-core",
			"check:@gajae-code/ai", "test:@gajae-code/ai",
			"check:@gajae-code/coding-agent",
			"test:packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts",
			...Array.from({ length: 8 }, (_, index) => `test:@gajae-code/coding-agent:shard-${index + 1}-of-8`),
			"test:@gajae-code/coding-agent:sdk-production-host-isolated",
			"check:@gajae-code/desktop", "test:@gajae-code/desktop",
			"check:@gajae-code/desktop-host", "test:@gajae-code/desktop-host",
			"check:@gajae-code/natives", "test:@gajae-code/natives",
			"test:packages/natives/test/task-panic-to-rejection.test.ts",
			"check:@gajae-code/orchestration-token-benchmark", "test:@gajae-code/orchestration-token-benchmark",
			"check:@gajae-code/stats", "test:@gajae-code/stats",
			"check:@gajae-code/tui", "test:@gajae-code/tui",
			"check:@gajae-code/typescript-edit-benchmark", "test:@gajae-code/typescript-edit-benchmark",
			"check:@gajae-code/utils", "test:@gajae-code/utils",
			"install-methods",
			"native-linux-x64",
			"ts-build:ts:Y29kaW5nLWFnZW50:cGFja2FnZXMvY29kaW5nLWFnZW50",
			"ts-build:ts:c3RhdHM:cGFja2FnZXMvc3RhdHM",
		]);
	});

	test("canonical plan validation binds exact bytes and source head", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-plan-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const planFile = path.join(tempDir, "plan.json");
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
		const generated = await runScript(["--matrix-json"], "packages/stats/src/index.ts", {
			GITHUB_OUTPUT: outputFile,
			CI_DEV_SOURCE_SHA: head,
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});
		expect(generated.exitCode).toBe(0);
		const output = await Bun.file(outputFile).text();
		const digest = output.split("\n").find(line => line.startsWith("plan_digest="))?.slice("plan_digest=".length);
		expect(digest).toBeDefined();
		const valid = await runScript(["--validate-plan"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
		});
		expect(valid.exitCode).toBe(0);
		const receiptDir = path.join(tempDir, "receipts");
		await fs.mkdir(receiptDir);
		const plan = JSON.parse(await Bun.file(planFile).text()) as { tasks: Array<{ key: string; identity: string; capabilities: { nativeProducer: boolean } }> };
		const expectedShards = plan.tasks.filter(task => !task.capabilities.nativeProducer);
		for (const [index, task] of expectedShards.entries()) {
			await Bun.write(path.join(receiptDir, `${index}.json`), JSON.stringify({ key: task.key, identity: task.identity }));
		}
		const receiptsValid = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptsValid.exitCode).toBe(0);
		await fs.rm(path.join(receiptDir, "0.json"));
		const receiptMissing = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptMissing.exitCode).toBe(1);
		expect(receiptMissing.stderr).toContain("shard receipt set does not match canonical plan");
		await Bun.write(path.join(receiptDir, "0.json"), JSON.stringify({ key: expectedShards[0]!.key, identity: expectedShards[0]!.identity }));
		await Bun.write(path.join(receiptDir, "stale-extra.json"), JSON.stringify({ key: "stale", identity: "stale" }));
		const receiptExtra = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptExtra.exitCode).toBe(1);
		expect(receiptExtra.stderr).toContain("shard receipt set does not match canonical plan");
		await fs.rm(path.join(receiptDir, "stale-extra.json"));
		await Bun.write(path.join(receiptDir, "duplicate.json"), JSON.stringify({ key: expectedShards[0]!.key, identity: expectedShards[0]!.identity }));
		const receiptDuplicate = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptDuplicate.exitCode).toBe(1);
		expect(receiptDuplicate.stderr).toContain("shard receipt set does not match canonical plan");
		await fs.rm(path.join(receiptDir, "duplicate.json"));
		await Bun.write(path.join(receiptDir, "0.json"), JSON.stringify({ key: expectedShards[0]!.key, identity: "wrong" }));
		const receiptWrongIdentity = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptWrongIdentity.exitCode).toBe(1);
		expect(receiptWrongIdentity.stderr).toContain("shard receipt set does not match canonical plan");
		await Bun.write(path.join(receiptDir, "0.json"), "{");
		const receiptMalformedJson = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptMalformedJson.exitCode).toBe(1);
		await Bun.write(path.join(receiptDir, "0.json"), JSON.stringify({ key: expectedShards[0]!.key, identity: expectedShards[0]!.identity, extra: true }));
		const receiptMalformedObject = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(receiptMalformedObject.exitCode).toBe(1);
		expect(receiptMalformedObject.stderr).toContain("malformed shard receipt");
		const wrongSource = await runScript(["--validate-plan"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: "0".repeat(40),
		});
		expect(wrongSource.exitCode).toBe(1);
		expect(wrongSource.stderr).toContain("source SHA mismatch");

		const matrixEntry = (JSON.parse(generated.stdout.trim()) as Array<{ key: string; rust: boolean; nextest: boolean; native: boolean }>).find(entry => !entry.key.startsWith("native-linux-x64"));
		expect(matrixEntry).toBeDefined();
		const wrongCapabilities = await runScript(["--validate-plan"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_MATRIX_KEY: matrixEntry?.key as string,
			CI_DEV_MATRIX_RUST: String(!(matrixEntry?.rust ?? false)),
			CI_DEV_MATRIX_NEXTEST: String(matrixEntry?.nextest ?? false),
			CI_DEV_MATRIX_NATIVE: String(matrixEntry?.native ?? false),
		});
		expect(wrongCapabilities.exitCode).toBe(1);
		expect(wrongCapabilities.stderr).toContain("matrix capabilities mismatch");
		await Bun.write(planFile, `${await Bun.file(planFile).text()}\n`);
		const tampered = await runScript(["--validate-plan"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
		});
		expect(tampered.exitCode).toBe(1);
		expect(tampered.stderr).toContain("digest mismatch");
	});

	test("shard receipt validation treats an absent receipt directory as an empty plan", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-receipts-"));
		tempDirs.push(tempDir);
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot }).stdout.toString().trim();
		const emptyPlanFile = path.join(tempDir, "empty-plan.json");
		const emptyPlan = `${JSON.stringify({ schemaVersion: 1, sourceSha: head, mode: "push", paths: ["CHANGELOG.md"], tasks: [] })}\n`;
		await Bun.write(emptyPlanFile, emptyPlan);
		const emptyDigest = new Bun.CryptoHasher("sha256").update(emptyPlan).digest("hex");
		const absentReceiptDir = path.join(tempDir, "absent-receipts");

		const noShards = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: emptyPlanFile,
			CI_DEV_PLAN_DIGEST: emptyDigest,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: absentReceiptDir,
		});
		expect(noShards.exitCode).toBe(0);
		expect(noShards.stdout).toContain("no shard receipts to validate (no affected shards planned)");

		const outputFile = path.join(tempDir, "github-output.txt");
		const plannedPlanFile = path.join(tempDir, "planned-plan.json");
		const generated = await runScript(["--matrix-json"], "packages/stats/src/index.ts", {
			GITHUB_OUTPUT: outputFile,
			CI_DEV_AFFECTED_PLAN_OUTPUT: plannedPlanFile,
		});
		expect(generated.exitCode).toBe(0);
		const output = await Bun.file(outputFile).text();
		const plannedDigest = output.split("\n").find(line => line.startsWith("plan_digest="))?.slice("plan_digest=".length);
		expect(plannedDigest).toBeDefined();

		const missingReceipts = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: plannedPlanFile,
			CI_DEV_PLAN_DIGEST: plannedDigest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: absentReceiptDir,
		});
		expect(missingReceipts.exitCode).toBe(1);
		expect(missingReceipts.stderr).toContain("shard receipt directory is missing");

		const receiptDir = path.join(tempDir, "receipts");
		await fs.mkdir(receiptDir);
		const plan = JSON.parse(await Bun.file(plannedPlanFile).text()) as { tasks: Array<{ key: string; identity: string; capabilities: { nativeProducer: boolean } }> };
		const expectedShards = plan.tasks.filter(task => !task.capabilities.nativeProducer);
		expect(expectedShards.length).toBeGreaterThan(0);
		for (const [index, task] of expectedShards.entries()) {
			await Bun.write(path.join(receiptDir, `${index}.json`), JSON.stringify({ key: task.key, identity: task.identity }));
		}
		const happy = await runScript(["--validate-shard-receipts"], "packages/stats/src/index.ts", {
			CI_DEV_AFFECTED_PLAN: plannedPlanFile,
			CI_DEV_PLAN_DIGEST: plannedDigest as string,
			CI_DEV_PLAN_SOURCE_SHA: head,
			CI_DEV_SHARD_RECEIPTS: receiptDir,
		});
		expect(happy.exitCode).toBe(0);
	});

	test("--matrix-json emits deterministic cost-balanced batches covering every shard exactly once", async () => {
		const changed = [
			"packages/coding-agent/test/core/apply-patch.test.ts",
			"packages/coding-agent/src/cli.ts",
			"scripts/ci-dev-affected.ts",
		].join("\n");
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-batches-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const secondOutputFile = path.join(tempDir, "github-output-second.txt");
		const planFile = path.join(tempDir, "plan.json");
		const first = await runScript(["--matrix-json"], changed, {
			GITHUB_OUTPUT: outputFile,
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});
		expect(first.exitCode).toBe(0);
		const second = await runScript(["--matrix-json"], changed, { GITHUB_OUTPUT: secondOutputFile });
		expect(second.exitCode).toBe(0);
		const firstOutput = await Bun.file(outputFile).text();
		const secondOutput = await Bun.file(secondOutputFile).text();
		const outputLine = (source: string, name: string) => source.split("\n").find(line => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
		expect(outputLine(secondOutput, "matrix_fast")).toBe(outputLine(firstOutput, "matrix_fast"));
		expect(outputLine(secondOutput, "matrix_native_shards")).toBe(outputLine(firstOutput, "matrix_native_shards"));

		type Batch = {
			key: string; identity: string; slot: number; description: string; tasks: string; keys: string;
			task_count: number; native: boolean; rust: boolean; nextest: boolean; timeout_minutes: number;
		};
		type BatchTask = { key: string; identity: string; slot: number };
		const fast = (JSON.parse(outputLine(firstOutput, "matrix_fast")) as { include: Batch[] }).include;
		const native = (JSON.parse(outputLine(firstOutput, "matrix_native_shards")) as { include: Batch[] }).include;
		const plan = JSON.parse(await Bun.file(planFile).text()) as {
			tasks: Array<{ key: string; identity: string; capabilities: { rust: boolean; nextest: boolean; nativeConsumer: boolean; nativeProducer: boolean }; phase: string }>;
		};
		const expected = plan.tasks.filter(task => !task.capabilities.nativeProducer && task.phase !== "python");
		const expectedByKey = new Map(expected.map((task, slot) => [task.key, { task, slot }]));
		expect(fast.length + native.length).toBeGreaterThan(0);
		const seenKeys = new Set<string>();
		const seenBatchSlots = new Set<number>();
		const seenBatchKeys = new Set<string>();
		for (const [classNative, batches] of [[false, fast], [true, native]] as const) {
			for (const batch of batches) {
				expect(batch.native).toBe(classNative);
				expect(seenBatchSlots.has(batch.slot)).toBe(false); seenBatchSlots.add(batch.slot);
				expect(seenBatchKeys.has(batch.key)).toBe(false); seenBatchKeys.add(batch.key);
				const tasks = JSON.parse(batch.tasks) as BatchTask[];
				expect(tasks.length).toBe(batch.task_count);
				expect(tasks.length).toBeGreaterThan(0);
				expect(tasks.length).toBeLessThanOrEqual(4);
				expect(JSON.parse(batch.keys)).toEqual(tasks.map(task => task.key));
				expect(matrixBatchIdentity(tasks)).toBe(batch.identity);
				expect(new Set(tasks.map(task => task.key)).size).toBe(tasks.length);
				for (const task of tasks) {
					expect(seenKeys.has(task.key)).toBe(false); seenKeys.add(task.key);
					const planned = expectedByKey.get(task.key);
					expect(planned).toBeDefined();
					expect(task.identity).toBe(planned!.task.identity);
					expect(task.slot).toBe(planned!.slot);
					expect(planned!.task.capabilities.nativeConsumer).toBe(classNative);
				}
				const plannedTasks = tasks.map(task => expectedByKey.get(task.key)!.task);
				expect(batch.rust).toBe(plannedTasks.some(task => task.capabilities.rust));
				expect(batch.nextest).toBe(plannedTasks.some(task => task.capabilities.nextest));
				const taskBudget = plannedTasks.reduce((sum, task) => sum + taskTimeoutMinutes(task.key), 0);
				expect(taskBudget + BATCH_OVERHEAD_MINUTES).toBeLessThanOrEqual(360);
				expect(batch.timeout_minutes).toBe(taskBudget + BATCH_OVERHEAD_MINUTES);
			}
		}
		expect(seenKeys.size).toBe(expected.length);
		expect(seenKeys).toEqual(new Set(expected.map(task => task.key)));
		expect(native.every(batch => batch.task_count <= 3)).toBe(true);
	});

	test("batchTaskShards balances deterministic per-class batches and preserves root-check timeout", () => {
		const entry = (key: string, slot: number, native: boolean): TaskMatrixEntry & { slot: number } => ({
			key, identity: `identity:${key}`, description: key, command: ["true"],
			native, rust: false, nextest: false, nativeBuild: false, slot,
		});
		const entries = [
			entry("root-check", 0, false),
			entry("test:@gajae-code/coding-agent:shard-1-of-8", 1, true),
			entry("test:@gajae-code/coding-agent:shard-2-of-8", 2, true),
			entry("test:packages/coding-agent/test/a.test.ts", 3, false),
			entry("test:packages/coding-agent/test/b.test.ts", 4, false),
			entry("test:packages/coding-agent/test/c.test.ts", 5, false),
			entry("test:packages/coding-agent/test/d.test.ts", 6, false),
			entry("test:packages/coding-agent/test/e.test.ts", 7, false),
			entry("test:packages/coding-agent/test/f.test.ts", 8, false),
		];
		const batches = batchTaskShards(entries);
		const reversed = batchTaskShards([...entries].reverse());
		expect(batches).toEqual(reversed);
		const fastTasks = batches.fast.flatMap(batch => JSON.parse(batch.tasks) as Array<{ key: string }>);
		const nativeTasks = batches.native.flatMap(batch => JSON.parse(batch.tasks) as Array<{ key: string }>);
		expect(new Set(fastTasks.map(task => task.key))).toEqual(new Set(entries.filter(item => !item.native).map(item => item.key)));
		expect(new Set(nativeTasks.map(task => task.key))).toEqual(new Set(entries.filter(item => item.native).map(item => item.key)));
		expect(batches.fast.concat(batches.native).every(batch => {
			const tasks = JSON.parse(batch.tasks) as Array<{ key: string }>;
			return tasks.length >= 1 && tasks.length <= 4 && batch.task_count === tasks.length;
		})).toBe(true);
		const rootCheckBatch = batches.fast.find(batch => (JSON.parse(batch.keys) as string[]).includes("root-check"));
		expect(rootCheckBatch?.task_count).toBe(1);
		expect(rootCheckBatch?.timeout_minutes).toBe(30 + BATCH_OVERHEAD_MINUTES);
		expect(taskTimeoutMinutes("root-check")).toBe(30);
		expect(taskTimeoutMinutes("rust-test")).toBe(90);
		// Equal-cost tasks fill the minimum number of batches evenly while respecting
		// the task budget left after runner overhead (3 x 90 + 20 <= 360).
		const equalCost = Array.from({ length: 8 }, (_, index) => entry(`test:packages/equal/t${index}.test.ts`, index, false));
		const balanced = batchTaskShards(equalCost).fast;
		expect(balanced.map(batch => batch.task_count)).toEqual([3, 3, 2]);
		for (const batch of balanced) {
			const budget = (JSON.parse(batch.tasks) as Array<{ key: string }>).reduce(
				(sum, task) => sum + taskTimeoutMinutes(task.key),
				0,
			);
			expect(budget + BATCH_OVERHEAD_MINUTES).toBeLessThanOrEqual(360);
			expect(batch.timeout_minutes).toBe(budget + BATCH_OVERHEAD_MINUTES);
		}
		const batchCosts = balanced.map(batch => (JSON.parse(batch.tasks) as Array<{ key: string }>).reduce((sum, task) => sum + estimateTaskCost({ key: task.key, description: task.key }), 0));
		expect(batchCosts[0]).toBe(batchCosts[1]);
		// Four maximum-length tasks cannot share one job: their sum plus overhead
		// would exceed the 360-minute job ceiling.
		const heavy = Array.from({ length: 4 }, (_, index) => entry(`test:@gajae-code/coding-agent:shard-${index + 1}-of-4`, index, true));
		const splitHeavy = batchTaskShards(heavy).native;
		expect(splitHeavy.map(batch => batch.task_count)).toEqual([2, 2]);
		expect(splitHeavy.every(batch => batch.timeout_minutes === 2 * 90 + BATCH_OVERHEAD_MINUTES)).toBe(true);
	});

	test("--validate-plan validates batched matrix descriptors and rejects tampering", async () => {
		const changedPath = "packages/coding-agent/test/core/apply-patch.test.ts";
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-batch-validate-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const planFile = path.join(tempDir, "plan.json");
		const generated = await runScript(["--matrix-json"], changedPath, {
			GITHUB_OUTPUT: outputFile,
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});
		expect(generated.exitCode).toBe(0);
		const output = await Bun.file(outputFile).text();
		const outputLine = (name: string) => output.split("\n").find(line => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
		const digest = outputLine("plan_digest");
		type Batch = { key: string; identity: string; tasks: string; rust: boolean; nextest: boolean; native: boolean };
		const fast = (JSON.parse(outputLine("matrix_fast")) as { include: Batch[] }).include;
		const native = (JSON.parse(outputLine("matrix_native_shards")) as { include: Batch[] }).include;
		const baseBatch = fast.find(batch => JSON.parse(batch.tasks).length > 1) ?? fast[0] ?? native[0]!;
		const baseIsNative = native.includes(baseBatch);
		const baseEnv = {
			CI_DEV_AFFECTED_PLAN: planFile, CI_DEV_PLAN_DIGEST: digest, CI_DEV_PLAN_SOURCE_SHA: sourceSha,
			CI_DEV_PLAN_MODE: "push", CI_DEV_MATRIX_KEY: baseBatch.key, CI_DEV_MATRIX_IDENTITY: baseBatch.identity,
			CI_DEV_MATRIX_TASKS: baseBatch.tasks, CI_DEV_MATRIX_NATIVE: String(baseIsNative),
			CI_DEV_MATRIX_RUST: String(baseBatch.rust), CI_DEV_MATRIX_NEXTEST: String(baseBatch.nextest),
		};
		expect((await runScript(["--validate-plan"], changedPath, baseEnv)).exitCode).toBe(0);
		const parsed = JSON.parse(baseBatch.tasks) as Array<{ key: string; identity: string; slot: number }>;
		const rejected = async (env: Record<string, string>, reason: string) => {
			const result = await runScript(["--validate-plan"], changedPath, env);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain(reason);
		};
		await rejected({ ...baseEnv, CI_DEV_MATRIX_TASKS: JSON.stringify([...parsed, parsed[0]]) }, "matrix batch");
		const plan = JSON.parse(await Bun.file(planFile).text()) as {
			tasks: Array<{ key: string; identity: string; capabilities: { nativeConsumer: boolean; nativeProducer?: boolean } }>;
		};
		const shardingTasks = plan.tasks.filter(task => !task.capabilities.nativeProducer);
		const five = [0, 1, 2, 3, 4].map(slot => ({ key: shardingTasks[slot]!.key, identity: shardingTasks[slot]!.identity, slot }));
		await rejected({ ...baseEnv, CI_DEV_MATRIX_TASKS: JSON.stringify(five) }, "matrix batch");
		await rejected({ ...baseEnv, CI_DEV_MATRIX_TASKS: JSON.stringify([{ ...parsed[0]!, slot: parsed[0]!.slot + 1 }]) }, "matrix batch");
		await rejected({ ...baseEnv, CI_DEV_MATRIX_TASKS: JSON.stringify([{ ...parsed[0]!, identity: "wrong" }]) }, "matrix batch");
		await rejected({ ...baseEnv, CI_DEV_MATRIX_IDENTITY: "0".repeat(64) }, "matrix batch");
		await rejected({ ...baseEnv, CI_DEV_MATRIX_RUST: String(!baseBatch.rust) }, "matrix capabilities mismatch");
		if (fast.length > 0 && native.length > 0) {
			const fastTask = JSON.parse(fast[0]!.tasks)[0] as { key: string; identity: string; slot: number };
			const nativeTask = JSON.parse(native[0]!.tasks)[0] as { key: string; identity: string; slot: number };
			await rejected({ ...baseEnv, CI_DEV_MATRIX_TASKS: JSON.stringify([fastTask, nativeTask]), CI_DEV_MATRIX_NATIVE: "false" }, "matrix batch");
		}
	});

	test("--batch executes every task, reports individual failures, and writes exact key receipts", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-batch-run-"));
		tempDirs.push(tempDir);
		const markerA = path.join(tempDir, "a.marker");
		const markerB = path.join(tempDir, "b.marker");
		const task = (key: string, description: string, command: string[], native = false) => ({
			key, identity: `fixture:${key}`, description, command, cwd: ".",
			capabilities: { rust: false, nextest: false, nativeConsumer: native, nativeProducer: false }, phase: "legacy",
		});
		const tasks = [
			task("batch-pass-a", "Batch pass A", [process.execPath, "-e", `await Bun.write(${JSON.stringify(markerA)}, "a")`]),
			task("batch-fail", "Batch fail", [process.execPath, "-e", "process.exit(3)"]),
			task("batch-pass-b", "Batch pass B", [process.execPath, "-e", `await Bun.write(${JSON.stringify(markerB)}, "b")`]),
		];
		const planRaw = JSON.stringify({ schemaVersion: 1, sourceSha, mode: "pr", paths: [], tasks });
		const planDigest = new Bun.CryptoHasher("sha256").update(planRaw).digest("hex");
		const planFile = path.join(tempDir, "plan.json");
		await Bun.write(planFile, planRaw);
		const receiptDir = path.join(tempDir, "receipts");
		const env = {
			CI_DEV_AFFECTED_PLAN: planFile, CI_DEV_PLAN_DIGEST: planDigest, CI_DEV_PLAN_SOURCE_SHA: sourceSha,
			CI_DEV_PLAN_MODE: "pr", CI_DEV_CHANGED_PATHS: "CHANGELOG.md", CI_DEV_SHARD_RECEIPTS: receiptDir,
		};
		const runBatch = (keys: string[]) => runScript([`--batch=${JSON.stringify(keys)}`], "CHANGELOG.md", env);
		const failed = await runBatch(["batch-pass-a", "batch-fail", "batch-pass-b"]);
		expect(failed.exitCode).toBe(3);
		expect(failed.stderr).toContain("affected task 'batch-fail' failed with exit code 3");
		expect(failed.stderr).toContain("Affected task batch failed");
		expect(await Bun.file(markerA).exists()).toBe(true);
		expect(await Bun.file(markerB).exists()).toBe(true);

		const duplicate = await runBatch(["batch-pass-a", "batch-pass-a"]);
		expect(duplicate.exitCode).toBe(1);
		expect(duplicate.stderr).toContain("duplicate");
		const unknown = await runBatch(["missing-task"]);
		expect(unknown.exitCode).toBe(1);
		expect(unknown.stderr).toContain("not in the current plan");
		const oversized = await runBatch(["batch-pass-a", "batch-fail", "batch-pass-b", "batch-pass-a", "batch-fail"]);
		expect(oversized.exitCode).toBe(1);
		expect(oversized.stderr).toContain("at most");

		const descriptors = tasks.map((entry, slot) => ({ key: entry.key, identity: entry.identity, slot }));
		const mismatchedEnv = {
			...env,
			CI_DEV_MATRIX_TASKS: JSON.stringify([descriptors[1], descriptors[0], descriptors[2]]),
			CI_DEV_MATRIX_IDENTITY: matrixBatchIdentity([descriptors[1]!, descriptors[0]!, descriptors[2]!]),
			CI_DEV_MATRIX_NATIVE: "false", CI_DEV_MATRIX_RUST: "false", CI_DEV_MATRIX_NEXTEST: "false",
		};
		const mismatched = await runScript([`--batch=${JSON.stringify(["batch-pass-a", "batch-fail", "batch-pass-b"])}`], "CHANGELOG.md", mismatchedEnv);
		expect(mismatched.exitCode).toBe(1);
		expect(mismatched.stderr.replace(/\u001b\[[0-9;]*m/g, "")).toContain("do not match CI_DEV_MATRIX_TASKS");
		const receiptEnv = {
			...env,
			CI_DEV_MATRIX_TASKS: JSON.stringify(descriptors),
			CI_DEV_MATRIX_IDENTITY: matrixBatchIdentity(descriptors),
			CI_DEV_MATRIX_KEY: "batch-0",
			CI_DEV_MATRIX_NATIVE: "false",
			CI_DEV_MATRIX_RUST: "false",
			CI_DEV_MATRIX_NEXTEST: "false",
		};
		const missingIdentity = await runScript(["--write-shard-receipts"], "CHANGELOG.md", { ...receiptEnv, CI_DEV_MATRIX_IDENTITY: undefined });
		expect(missingIdentity.exitCode).toBe(1);
		expect(missingIdentity.stderr).toContain("matrix batch identity is required");
		const wrote = await runScript(["--write-shard-receipts"], "CHANGELOG.md", receiptEnv);
		expect(wrote.exitCode).toBe(0);
		for (const [slot, entry] of descriptors.entries()) {
			expect(await Bun.file(path.join(receiptDir, `${slot}.json`)).text()).toBe(JSON.stringify({ key: entry.key, identity: entry.identity }));
		}
		const validated = await runScript(["--validate-shard-receipts"], "CHANGELOG.md", receiptEnv);
		expect(validated.exitCode).toBe(0);
		await fs.rm(path.join(receiptDir, "1.json"));
		expect((await runScript(["--validate-shard-receipts"], "CHANGELOG.md", receiptEnv)).exitCode).toBe(1);
		await Bun.write(path.join(receiptDir, "1.json"), JSON.stringify({ key: tasks[1]!.key, identity: tasks[1]!.identity }));
		await Bun.write(path.join(receiptDir, "duplicate.json"), JSON.stringify({ key: tasks[0]!.key, identity: tasks[0]!.identity }));
		expect((await runScript(["--validate-shard-receipts"], "CHANGELOG.md", receiptEnv)).exitCode).toBe(1);
	});

	test("a PR plan that drops an existing package test fails validation", async () => {
		const testFile = "packages/ai/test/openai-codex.test.ts";
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-omit-"));
		tempDirs.push(tempDir);
		const outputFile = path.join(tempDir, "github-output.txt");
		const planFile = path.join(tempDir, "plan.json");
		const generated = await runScript(["--matrix-json"], testFile, {
			GITHUB_OUTPUT: outputFile,
			CI_DEV_PLAN_MODE: "pr",
			GITHUB_EVENT_NAME: "pull_request",
			CI_DEV_AFFECTED_PLAN_OUTPUT: planFile,
		});
		expect(generated.exitCode).toBe(0);
		const generatedKeys = (JSON.parse(generated.stdout.trim()) as Array<{ key: string }>).map(entry => entry.key);
		expect(generatedKeys).toContain(`test:${testFile}`);
		const original = await Bun.file(planFile).text();
		const output = await Bun.file(outputFile).text();
		const digest = output.split("\n").find(line => line.startsWith("plan_digest="))?.slice("plan_digest=".length);
		expect(digest).toBeDefined();
		const kept = await runScript(["--validate-plan"], testFile, {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: digest as string,
			CI_DEV_PLAN_SOURCE_SHA: sourceSha,
			CI_DEV_PLAN_MODE: "pr",
			GITHUB_EVENT_NAME: "pull_request",
		});
		expect(kept.exitCode).toBe(0);
		const parsed = JSON.parse(original) as { tasks: Array<{ key: string }> };
		const stripped = JSON.stringify({ ...parsed, tasks: parsed.tasks.filter(task => task.key !== `test:${testFile}`) });
		await Bun.write(planFile, stripped);
		const strippedDigest = new Bun.CryptoHasher("sha256").update(stripped).digest("hex");
		const omitted = await runScript(["--validate-plan"], testFile, {
			CI_DEV_AFFECTED_PLAN: planFile,
			CI_DEV_PLAN_DIGEST: strippedDigest,
			CI_DEV_PLAN_SOURCE_SHA: sourceSha,
			CI_DEV_PLAN_MODE: "pr",
			GITHUB_EVENT_NAME: "pull_request",
		});
		expect(omitted.exitCode).toBe(1);
		expect(omitted.stderr).toContain(`affected-plan-invalid: changed package test omitted from canonical plan: ${testFile}`);
	}, 120_000);

	test("planner output stays isolated from a preexisting plan fixture and receipts still generate", async () => {
		await assertCheckoutPlanPreserved("earlier planner tests");
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-affected-plan-preserve-"));
		tempDirs.push(tempDir);
		const fixturePlanPath = path.join(tempDir, "fixture-plan.json");
		const generatedPlanPath = path.join(tempDir, "generated-plan.json");
		const outputFile = path.join(tempDir, "github-output.txt");
		const fixtureTask = {
			key: "preserve-plan-task",
			identity: "fixture:preserve-plan-task",
			description: "Preserve plan fixture",
			command: [process.execPath, "-e", "process.exit(0)"],
			capabilities: { rust: false, nextest: false, nativeConsumer: false, nativeProducer: false },
			phase: "legacy",
		};
		const fixtureRaw = JSON.stringify({ schemaVersion: 1, sourceSha, mode: "push", paths: ["CHANGELOG.md"], tasks: [fixtureTask] });
		const fixtureDigest = new Bun.CryptoHasher("sha256").update(fixtureRaw).digest("hex");
		const descriptor = { key: fixtureTask.key, identity: fixtureTask.identity, slot: 0 };
		await Bun.write(fixturePlanPath, fixtureRaw);
		const generated = await runScript(["--matrix-json"], "CHANGELOG.md", {
			CI_DEV_AFFECTED_PLAN_OUTPUT: generatedPlanPath,
			GITHUB_OUTPUT: outputFile,
		});
		if (generated.exitCode !== 0) throw new Error(`isolated planner run failed (${generated.exitCode}):\n${generated.stdout}\n${generated.stderr}`);
		expect(await Bun.file(generatedPlanPath).exists()).toBe(true);
		expect(await Bun.file(fixturePlanPath).text()).toBe(fixtureRaw);
		await assertCheckoutPlanPreserved("isolated planner run");
		const receiptDir = path.join(tempDir, "receipts");
		const wrote = await runScript(["--write-shard-receipts"], "CHANGELOG.md", {
			CI_DEV_AFFECTED_PLAN: fixturePlanPath,
			CI_DEV_PLAN_DIGEST: fixtureDigest,
			CI_DEV_PLAN_SOURCE_SHA: sourceSha,
			CI_DEV_PLAN_MODE: "push",
			CI_DEV_SHARD_RECEIPTS: receiptDir,
			CI_DEV_MATRIX_TASKS: JSON.stringify([descriptor]),
			CI_DEV_MATRIX_IDENTITY: matrixBatchIdentity([descriptor]),
			CI_DEV_MATRIX_NATIVE: "false",
			CI_DEV_MATRIX_RUST: "false",
			CI_DEV_MATRIX_NEXTEST: "false",
		});
		if (wrote.exitCode !== 0) throw new Error(`receipt write failed (${wrote.exitCode}):\n${wrote.stdout}\n${wrote.stderr}`);
		expect(await Bun.file(path.join(receiptDir, "0.json")).text()).toBe(JSON.stringify({ key: fixtureTask.key, identity: fixtureTask.identity }));
		await assertCheckoutPlanPreserved("isolated receipt generation");
	}, 120_000);

	test("--task runs exactly the selected planned task", async () => {
		const { stdout, exitCode } = await runScript(["--task=affected-dry-run"], "scripts/ci-dev-affected.ts");
		expect(exitCode).toBe(0);
		// The selected task's group header proves the right single task was chosen,
		// and the nested --dry-run output proves it actually executed.
		expect(stdout).toContain("Affected CI selector self-check");
		expect(stdout).toContain("Dev affected-path CI");
	});

	test("--task fails loudly on a key absent from the current plan", async () => {
		const { stderr, exitCode } = await runScript(["--task=does-not-exist"], "docs/readme.md");
		expect(exitCode).toBe(1);
		expect(stderr).toContain("not in the current plan");
	});

	// CHANGELOG.md, not a docs/ path: docs/**/*.md selects the embedded-docs gate,
	// which is a native consumer and therefore now carries a native producer.
	test("--native-build is a no-op when the plan has no native build task", async () => {
		const { stdout, exitCode } = await runScript(["--native-build"], "CHANGELOG.md");
		expect(exitCode).toBe(0);
		expect(stdout).toContain("no native build tasks in plan");
	});
});

describe("planTargetedTasks PR-mode targeting", () => {
	const codingAgent: WorkspacePackage = {
		name: "@gajae-code/coding-agent",
		dir: "packages/coding-agent",
		manifest: { name: "@gajae-code/coding-agent", scripts: { check: "biome check .", test: "bun test" } },
	};
	const agentCore: WorkspacePackage = {
		name: "@gajae-code/agent-core",
		dir: "packages/agent",
		manifest: { name: "@gajae-code/agent-core", scripts: { check: "biome check .", test: "bun test" } },
	};
	const aiPackage: WorkspacePackage = {
		name: "@gajae-code/ai",
		dir: "packages/ai",
		manifest: { name: "@gajae-code/ai", scripts: { check: "biome check .", test: "bun test" } },
	};
	const targetingPackages: WorkspacePackage[] = [agentCore, codingAgent];
	const testFiles = [
		"packages/coding-agent/test/provider-safety-stop-hint.e2e.test.ts",
		"packages/coding-agent/test/edit/foo.test.ts",
		"packages/coding-agent/test/edit/bar.test.ts",
		"packages/coding-agent/test/cli.test.ts",
		"packages/coding-agent/test/rlm-live-model-e2e.test.ts",
		"packages/coding-agent/test/startup-update-contract.test.ts",
		"packages/coding-agent/test/sdk-host-wiring.test.ts",
		"packages/coding-agent/test/sdk-prompt-terminal-diagnostics.test.ts",
		"packages/coding-agent/test/sdk-mcp-discovery.test.ts",
		"packages/coding-agent/test/sdk/index.test.ts",
		"packages/coding-agent/test/other/index.test.ts",
		"packages/coding-agent/test/sdk-client.test.ts",
		"packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts",
		"packages/coding-agent/test/tools/tool-catalog.test.ts",
		"packages/coding-agent/test/tools/discoverable-description-stable.test.ts",
		"packages/coding-agent/test/session/session-memory-integration.test.ts",
	];

	async function targeted(paths: readonly string[]) {
		return await planTargetedTasks(paths, targetingPackages, testFiles);
	}

	async function targetedWithAiPackage(paths: readonly string[]) {
		return await planTargetedTasks(paths, [...targetingPackages, aiPackage], testFiles);
	}

	test("provider envelope changes select the safety-stop regression once without broad shards", async () => {
		const tasks = await targeted(["packages/agent/src/agent-loop.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys.filter(key => key === "test:packages/coding-agent/test/provider-safety-stop-hint.e2e.test.ts")).toHaveLength(1);
		expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
		expect(keys).toContain("check:@gajae-code/agent-core");
	});

	test("push routing keeps the regression inside the normal eight-shard suite", async () => {
		const pushCodingAgent: WorkspacePackage = {
			...codingAgent,
			manifest: {
				...codingAgent.manifest,
				dependencies: { "@gajae-code/agent-core": "workspace:*" },
			},
		};
		const tasks = await planTasks(["packages/agent/src/agent-loop.ts"], [agentCore, pushCodingAgent]);
		const shardKeys = tasks
			.map(task => task.key)
			.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(shardKeys).toHaveLength(8);
		expect(tasks.filter(task => task.key === "test:packages/coding-agent/test/provider-safety-stop-hint.e2e.test.ts")).toHaveLength(0);
	});

	test("a single coding-agent test change runs only that test, not the whole package suite", async () => {
		const tasks = await targeted(["packages/coding-agent/test/edit/foo.test.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/edit/foo.test.ts");
		// No broad package-wide test, and no other coding-agent test file.
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys).not.toContain("test:packages/coding-agent/test/edit/bar.test.ts");
		const testTask = tasks.find(task => task.key === "test:packages/coding-agent/test/edit/foo.test.ts");
		expect(testTask?.command).toEqual(["bun", "test", "packages/coding-agent/test/edit/foo.test.ts"]);
	});

	test("the Cargo owner-session regression's direct PR task requires Rust", async () => {
		const testFile = "packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts";
		const tasks = await targeted([testFile]);
		expect(testFiles).toContain(testFile);
		const directTask = ((await describeTasks(tasks))).find(entry => entry.key === `test:${testFile}`);
		const unrelatedTask = ((await describeTasks(await targeted(["packages/coding-agent/test/edit/foo.test.ts"])))).find(
			entry => entry.key === "test:packages/coding-agent/test/edit/foo.test.ts",
		);
		expect(directTask?.rust).toBe(true);
		expect(unrelatedTask?.rust).toBe(false);
	});

	test("the native task-panic regression's direct PR task requires Rust", async () => {
		const testFile = "packages/natives/test/task-panic-to-rejection.test.ts";
		const [directTask] = await describeTasks([
			{ key: `test:${testFile}`, description: testFile, command: ["bun", "packages/natives/scripts/run-task-panic-test.ts"], capabilities: { rust: true, nextest: false, nativeConsumer: false, nativeProducer: false } },
		]);
		expect(directTask?.rust).toBe(true);
	});

	test("SDK host and coordinator prompt-control changes include shard 1 and the isolated production host", async () => {
		const shardOne = "test:@gajae-code/coding-agent:shard-1-of-8";
		const isolated = "test:@gajae-code/coding-agent:sdk-production-host-isolated";
		for (const changedPath of [
			"packages/coding-agent/src/sdk/bus/index.ts",
			"packages/coding-agent/src/sdk/host/reverse-leases.ts",
			"packages/coding-agent/src/coordinator-mcp/server.ts",
			"packages/coding-agent/test/sdk-host-wiring.test.ts",
			"packages/coding-agent/test/coordinator-mcp/send-prompt-concurrency.test.ts",
		]) {
			const tasks = await targeted([changedPath]);
			const keys = tasks.map(task => task.key);
		expect(keys).toContain(shardOne);
		expect(tasks.find(task => task.key === shardOne)?.command).toEqual([
			"bun",
			"scripts/run-bun-test-files.ts",
			"--root=packages/coding-agent",
			"--shard=1/8",
			"--timeout=30000",
			"--file-timeout=900000",
			"--concurrency=1",
		]);
			expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([shardOne]);
			expect(keys).toContain(isolated);
			expect(tasks.find(task => task.key === isolated)?.command).toEqual([
				"bun",
				"../../scripts/run-sdk-production-host-isolated.ts",
			]);
		}
	});

	test("prompt terminal diagnostics changes run directly and on the isolated SDK host", async () => {
		const testFile = "packages/coding-agent/test/sdk-prompt-terminal-diagnostics.test.ts";
		const tasks = await targeted([testFile]);
		expect(tasks.find(task => task.key === `test:${testFile}`)?.command).toEqual(["bun", "test", testFile]);
		expect(tasks.find(task => task.key === "test:@gajae-code/coding-agent:shard-1-of-8")?.command).toEqual([
			"bun",
			"scripts/run-bun-test-files.ts",
			"--root=packages/coding-agent",
			"--shard=1/8",
			"--timeout=30000",
			"--file-timeout=900000",
			"--concurrency=1",
		]);
		expect(tasks.find(task => task.key === "test:@gajae-code/coding-agent:sdk-production-host-isolated")?.command).toEqual([
			"bun",
			"../../scripts/run-sdk-production-host-isolated.ts",
		]);
	});

	test("basename collisions fall back to package checks instead of arbitrary tests", async () => {
		const tasks = await targeted(["packages/coding-agent/src/sdk/bus/index.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("check:@gajae-code/coding-agent");
		expect(keys).toContain("test:@gajae-code/coding-agent:shard-1-of-8");
		expect(keys).toContain("test:@gajae-code/coding-agent:sdk-production-host-isolated");
		expect(keys).not.toContain("test:packages/coding-agent/test/sdk/index.test.ts");
		expect(keys).not.toContain("test:packages/coding-agent/test/other/index.test.ts");
		expect(((await describeTasks(tasks))).find(entry => entry.key === "check:@gajae-code/coding-agent")).toMatchObject({
			native: false,
			nativeBuild: false,
		});
	});

test("tab-worker graph changes always include install-methods and are Darwin relevant", async () => {
		for (const changedPath of [
			"packages/coding-agent/src/tools/browser/tab-worker-entry.ts",
			"packages/coding-agent/src/tools/browser/new-worker-helper.ts",
			"packages/coding-agent/src/tools/browser/launch.ts",
			"packages/coding-agent/src/tools/browser/readable.ts",
			"packages/coding-agent/src/tools/browser/screenshot-format.ts",
			"packages/coding-agent/src/eval/js/shared/runtime.ts",
			"packages/coding-agent/src/eval/js/new-eval-helper.ts",
			"packages/coding-agent/src/web/scrapers/html-to-markdown.ts",
			"packages/coding-agent/src/web/scrapers/new-scraper-helper.ts",
			"packages/coding-agent/src/utils/linkedom.ts",
			"packages/coding-agent/src/utils/new-browser-safe-helper.ts",
			"packages/utils/src/new-worker-safe-helper.ts",
			"packages/coding-agent/src/tools/tool-errors.ts",
			"packages/coding-agent/src/tools/path-utils.ts",
			"packages/coding-agent/src/cli.ts",
			"packages/coding-agent/scripts/compile-args.ts",
			"packages/coding-agent/scripts/build-binary.ts",
			"packages/natives/native/index.js",
			"scripts/ci-build-native.ts",
			"packages/coding-agent/src/tools/puppeteer/00_stealth_tampering.txt",
			"packages/coding-agent/src/tools/puppeteer/15_stealth_webrtc.txt",
		]) {
			expect(isDarwinArm64TabWorkerSmokePath(changedPath)).toBe(true);
			expect(needsDarwinArm64TabWorkerSmoke([changedPath])).toBe(true);
			expect((await targeted([changedPath])).map(task => task.key)).toContain("install-methods");
			expect((await planTasks([changedPath], targetingPackages)).map(task => task.key)).toContain("install-methods");
		}
	});

	test("irrelevant changes skip the Darwin smoke and install-methods", async () => {
		const paths = ["packages/coding-agent/src/edit/foo.ts"];
		expect(needsDarwinArm64TabWorkerSmoke(paths)).toBe(false);
		expect((await targeted(paths)).map(task => task.key)).not.toContain("install-methods");
		expect((await planTasks(paths, targetingPackages)).map(task => task.key)).not.toContain("install-methods");
	});

	test("routes the Windows session-path regression for session I/O sources and its regression test", async () => {
		for (const changedPath of [
			"packages/coding-agent/src/session/internal/managed-session-scope.ts",
			"packages/coding-agent/src/session/internal/managed-session-storage.ts",
			"packages/coding-agent/src/session/blob-store.ts",
			"packages/coding-agent/src/sdk/session-directory.ts",
			"packages/coding-agent/src/sdk/secure-local-authority.ts",
			"packages/coding-agent/test/sdk-secure-local-controls.test.ts",
			"packages/coding-agent/test/sdk-secure-local-authority.windows.test.ts",
			"packages/coding-agent/src/session/session-manager.ts",
			"packages/coding-agent/src/sdk/broker/session-index.ts",
			"packages/coding-agent/test/session-manager/windows-canonical-path.test.ts",
			"packages/coding-agent/test/session/managed-lock-lease.windows.test.ts",
			"packages/coding-agent/test/sdk-session-directory.windows.test.ts",
			"packages/coding-agent/test/sdk-session-index-fsync.windows.test.ts",
			"packages/coding-agent/test/sdk-session-index-lock-contention.test.ts",
			"packages/coding-agent/test/file-lock-signed-identity.test.ts",
			"packages/coding-agent/src/sdk/broker/process-incarnation.ts",
			"packages/coding-agent/src/config/file-lock.ts",
			// Session-state lock / empty-delete receipt GC bind the native identity
			// primitives whose win32 semantics (handle-bound delete, no quarantine)
			// an Ubuntu shard cannot exercise.
			"packages/coding-agent/src/gjc-runtime/session-state-lock.ts",
			"packages/coding-agent/src/gjc-runtime/empty-delete-gc.ts",
			"packages/coding-agent/src/gjc-runtime/gc-runtime.ts",
			"packages/coding-agent/test/empty-delete-receipt-latch.test.ts",
			"packages/coding-agent/test/helpers/exact-identity-natives.ts",
			// canonicalEnvKey() folds project-dotenv provenance keys on win32 only,
			// so a Linux shard exercises an identity function and proves nothing.
			"packages/utils/src/dirs.ts",
			"packages/utils/src/env.ts",
			"packages/utils/test/env-provenance.windows.test.ts",
			// #4712: the ready-then-exit tolerance is win32-only, so the lifecycle
			// classification and its regression test must execute on Windows.
			"packages/coding-agent/src/sdk/broker/lifecycle.ts",
			"packages/coding-agent/src/commands/sdk.ts",
			"packages/coding-agent/test/sdk-lifecycle-ready-then-exit.test.ts",
			// #4883: the hidden-console creation-flag contract is Windows-only
			// (CREATE_NO_WINDOW), so the rust shell-spawn surfaces route to the
			// windows-latest job instead of a Linux shard.
			"crates/brush-core-vendored/src/commands.rs",
			"crates/brush-core-vendored/src/sys/windows/commands.rs",
			"crates/brush-core-vendored/src/sys/unix/commands.rs",
			"crates/brush-core-vendored/src/sys/stubs/commands.rs",
			"crates/pi-shell/src/shell.rs",
			"crates/pi-shell/src/lib.rs",
			"crates/pi-shell/src/windows.rs",
			"Cargo.toml",
			"Cargo.lock",
			"crates/brush-core-vendored/Cargo.toml",
			"crates/pi-shell/Cargo.toml",
			// 2.3: native walker pool failure requires the Windows Job Object live test.
			"crates/pi-vfs/Cargo.toml",
			"crates/pi-vfs/src/native/windows.rs",
			"crates/pi-walker/Cargo.toml",
			"crates/pi-walker/src/cache.rs",
			"crates/pi-natives/src/iofs.rs",
			"crates/pi-natives/src/glob.rs",
			"packages/natives/test/walker-pool-unavailable.test.ts",
			"packages/natives/test/walker-pool-unavailable.windows.test.ts",
			"packages/natives/test/windows-hidden-shell.windows.test.ts",
			"packages/natives/test/windows-shell-path.windows.test.ts",
			"packages/natives/test/windows-runtime-install.windows.test.ts",
			// Session ownership fails open on Windows (no native lock); only windows-latest runs it.
			"packages/coding-agent/src/session/session-ownership.ts",
			"packages/coding-agent/src/session/session-ownership-mode.ts",
			"packages/coding-agent/src/session/internal/session-claim-set.ts",
			"packages/coding-agent/test/session/session-ownership.windows.test.ts",
		]) {
			expect(isWindowsSessionPathRegressionPath(changedPath)).toBe(true);
			expect(needsWindowsSessionPathRegression([changedPath])).toBe(true);
		}
		// Neighbouring utils paths must not drag the windows-latest job in.
		expect(isWindowsSessionPathRegressionPath("packages/utils/src/logger.ts")).toBe(false);
		expect(isWindowsSessionPathRegressionPath("packages/utils/test/env.test.ts")).toBe(false);
		expect(isWindowsSessionPathRegressionPath("packages/coding-agent/src/session/session-store.ts")).toBe(false);
		expect(isWindowsSessionPathRegressionPath("packages/coding-agent/src/session/session-owners-layout.json")).toBe(false);
		expect(needsWindowsSessionPathRegression(["packages/coding-agent/src/edit/foo.ts"])).toBe(false);
	});

	test("routes Windows lock retirement and marketplace restore changes to Windows", async () => {
		for (const changedPath of [
			"packages/coding-agent/test/file-lock-empty-dir.test.ts",
			"packages/coding-agent/src/extensibility/plugins/marketplace/manager.ts",
			"packages/coding-agent/test/doctor-plugin-restore.test.ts",
			"crates/pi-natives/src/path_identity.rs",
		]) {
			expect(isWindowsSessionPathRegressionPath(changedPath)).toBe(true);
			expect(needsWindowsSessionPathRegression([changedPath])).toBe(true);
		}
	});

	test("a deleted test path is not scheduled as a runnable test shard", async () => {
		const tasks = await targeted(["packages/coding-agent/test/edit/deleted.test.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).not.toContain("test:packages/coding-agent/test/edit/deleted.test.ts");
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys).toContain("check:@gajae-code/coding-agent");
		expect(keys).toContain("cli-smoke");
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual(["native-linux-x64"]);
	});

	test("a deleted test in a non-runtime package does not schedule CLI smoke or native build", async () => {
		const tasks = await planTargetedTasks(
			["packages/example/test/deleted.test.ts"],
			[...targetingPackages, ...packages],
			testFiles,
		);
		const keys = tasks.map(task => task.key);
		expect(keys).toEqual(["check:@gajae-code/example"]);
		expect(keys).not.toContain("cli-smoke");
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual([]);
	});

	test("the live RLM e2e test gets native artifacts for skipped import-time setup", async () => {
		const tasks = await targeted(["packages/coding-agent/test/rlm-live-model-e2e.test.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/rlm-live-model-e2e.test.ts");
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual(["native-linux-x64"]);
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys).toContain("check:@gajae-code/coding-agent");

		const entries = await describeTasks(tasks);
		const liveShard = entries.find(entry => entry.key === "test:packages/coding-agent/test/rlm-live-model-e2e.test.ts");
		expect(liveShard).toEqual({
			key: "test:packages/coding-agent/test/rlm-live-model-e2e.test.ts",
			identity: "legacy:dGVzdDpwYWNrYWdlcy9jb2RpbmctYWdlbnQvdGVzdC9ybG0tbGl2ZS1tb2RlbC1lMmUudGVzdC50cw:Lg",
			description: "Test packages/coding-agent/test/rlm-live-model-e2e.test.ts",
			command: ["bun", "test", "packages/coding-agent/test/rlm-live-model-e2e.test.ts"],
			cwd: undefined,
			native: true,
			rust: false,
			nextest: false,
			nativeBuild: false,
		});
		expect(entries.find(entry => entry.key === "native-linux-x64")?.nativeBuild).toBe(true);
	});

	test("a source file with a directly-named test maps to that test plus the owning package check", async () => {
		const tasks = await targeted(["packages/coding-agent/src/edit/foo.ts"]);
		expect(tasks.map(task => task.key)).toEqual([
			"test:packages/coding-agent/test/edit/foo.test.ts",
			"check:@gajae-code/coding-agent",
			"native-linux-x64",
		]);
	});

	test("a source file with no mapped test runs the owning package check, not its test suite", async () => {
		const tasks = await targeted(["packages/coding-agent/src/edit/unmapped.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("check:@gajae-code/coding-agent");
		expect(keys).toContain("cli-smoke"); // coding-agent runtime smoke
		expect(keys.some(key => key.startsWith("test:"))).toBe(false);
	});

	test("main entrypoint adds its behavioral contract test without replacing owner fallback coverage", async () => {
		const tasks = await targeted(["packages/coding-agent/src/main.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toEqual([
			"test:packages/coding-agent/test/startup-update-contract.test.ts",
			"test:packages/coding-agent/test/session-owner-remote-attach.test.ts",
			"check:@gajae-code/coding-agent",
			"cli-smoke",
			"native-linux-x64",
		]);
		expect(tasks[0]?.command).toEqual(["bun", "test", "packages/coding-agent/test/startup-update-contract.test.ts"]);
		expect(tasks[2]).toMatchObject({
			command: ["bun", "run", "check"],
			cwd: resolvePackageCwd("packages/coding-agent"),
		});
		expect(tasks[3]?.command).toEqual(["bun", "run", "ci:test:smoke"]);
		expect(keys.filter(key => key === "native-linux-x64")).toHaveLength(1);
	});
	test("model selector changes schedule adjacent preset and smart-routing regressions", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/modes/components/model-selector.ts"]))).map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/model-selector-profiles-redteam.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/model-preset-landing-redteam-qa.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/model-selector-smart-routing.integration.test.ts");
	});
	test("file-tool sources schedule their ACP and publication regression suites", async () => {
		const expected: Record<string, string> = {
			"packages/coding-agent/src/tools/atomic-file-write.ts": "packages/coding-agent/test/file-tools-atomicity.test.ts",
			"packages/coding-agent/src/tools/read.ts": "packages/coding-agent/test/read-acp-fs.test.ts",
			"packages/coding-agent/src/tools/write.ts": "packages/coding-agent/test/write-acp-fs.test.ts",
			"packages/coding-agent/src/lsp/index.ts": "packages/coding-agent/test/tools/lsp-batching.test.ts",
			"packages/coding-agent/src/config/model-registry.ts": "packages/coding-agent/test/model-registry-runtime-provider.test.ts",
		};
		for (const [source, testFile] of Object.entries(expected)) {
			const tasks = await targeted([source]);
			expect(tasks.map(task => task.key)).toContain(`test:${testFile}`);
		}
	});
	test("tool catalog changes schedule freshness and discoverable-description regressions", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/tools/tool-catalog.generated.ts"]))).map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/tools/tool-catalog.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/tools/discoverable-description-stable.test.ts");
	});

	test("model-registry changes schedule the availability-split regression suite", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/config/model-registry.ts"]))).map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/model-registry-runtime-provider.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/model-profile-activation.test.ts");
	});
	test("managed-session-scope changes schedule the owner-only self-heal budget regression", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/session/internal/managed-session-scope.ts"]))).map(
			task => task.key,
		);
		expect(keys).toContain("test:packages/coding-agent/test/managed-scope-self-heal-budget.test.ts");
	});
	test("session-manager changes select session-memory integration exactly once without broad shards", async () => {
		const testKey = "test:packages/coding-agent/test/session/session-memory-integration.test.ts";
		const tasks = await targeted(["packages/coding-agent/src/session/session-manager.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/session-manager/lifecycle-contracts-regression.test.ts");
		expect(keys.filter(key => key === testKey)).toHaveLength(1);
		expect(tasks.find(task => task.key === testKey)?.command).toEqual([
			"bun",
			"test",
			"packages/coding-agent/test/session/session-memory-integration.test.ts",
		]);
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
	});
	test("unrelated session sources do not select the session-memory integration test", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/session/session-storage.ts"]))).map(task => task.key);
		expect(keys).not.toContain("test:packages/coding-agent/test/session/session-memory-integration.test.ts");
	});
	test("duplicate session-manager changes still select the integration test once", async () => {
		const keys = (await targeted([
			"packages/coding-agent/src/session/session-manager.ts",
			"packages/coding-agent/src/session/session-manager.ts",
		])).map(task => task.key);
		expect(
			keys.filter(key => key === "test:packages/coding-agent/test/session/session-memory-integration.test.ts"),
		).toHaveLength(1);
	});
	const extensibilityOwnerTests = [
		"packages/coding-agent/test/function-hooks.test.ts",
		"packages/coding-agent/test/extensions-discovery.test.ts",
		"packages/coding-agent/test/extensions-runner.test.ts",
		"packages/coding-agent/test/extensions-wrapper.test.ts",
		"packages/coding-agent/test/hook-event-normalization.test.ts",
		"packages/coding-agent/test/gjc-plugin-schema.test.ts",
		"packages/coding-agent/test/gjc-plugin-aliases.test.ts",
		"packages/coding-agent/test/gjc-plugin-compiler.test.ts",
		"packages/coding-agent/test/gjc-plugin-registry.test.ts",
		"packages/coding-agent/test/gjc-plugin-registry-v2.test.ts",
		"packages/coding-agent/test/gjc-plugin-loader.test.ts",
		"packages/coding-agent/test/gjc-plugin-constrained-hooks.test.ts",
		"packages/coding-agent/test/gjc-plugin-hook-extension.test.ts",
		"packages/coding-agent/test/gjc-plugin-activation-dispatch.test.ts",
		"packages/coding-agent/test/gjc-plugin-observability.test.ts",
		"packages/coding-agent/test/gjc-plugin-runtime-adapters.test.ts",
	];
	test("extensibility sources select the bounded Function Hooks/plugin owner shard", async () => {
		const changedSources = [
			"packages/coding-agent/src/extensibility/extensions/function-hooks.ts",
			"packages/coding-agent/src/extensibility/extensions/function-hooks-internal.ts",
			"packages/coding-agent/src/extensibility/extensions/runner.ts",
			"packages/coding-agent/src/extensibility/extensions/loader.ts",
			"packages/coding-agent/src/extensibility/extensions/wrapper.ts",
			"packages/coding-agent/src/extensibility/extensions/types.ts",
			"packages/coding-agent/src/extensibility/hooks/loader.ts",
			"packages/coding-agent/src/extensibility/hooks/types.ts",
			"packages/coding-agent/src/extensibility/gjc-plugins/compiler.ts",
			"packages/coding-agent/src/extensibility/gjc-plugins/schema.ts",
			"packages/coding-agent/src/extensibility/gjc-plugins/registry.ts",
			"packages/coding-agent/src/extensibility/gjc-plugins/constrained-hooks.ts",
			"packages/coding-agent/src/extensibility/gjc-plugins/runtime-quarantine.ts",
		];
		for (const changedSource of changedSources) {
			const keys = ((await targeted([changedSource]))).map(task => task.key);
			for (const ownerTest of extensibilityOwnerTests) expect(keys).toContain(`test:${ownerTest}`);
			expect(keys).not.toContain("test:packages/coding-agent/test/sdk-mcp-discovery.test.ts");
			expect(keys).not.toContain("test:@gajae-code/coding-agent");
			expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
		}
	});
	test("SDK session changes select MCP discovery cleanup without widening extension owners", async () => {
		const keys = ((await targeted(["packages/coding-agent/src/sdk/session.ts"]))).map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/sdk-mcp-discovery.test.ts");
		for (const ownerTest of extensibilityOwnerTests) expect(keys).toContain(`test:${ownerTest}`);
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
	});
	test("never emits a runnable task for a nonexistent test path", async () => {
		const missing = "packages/coding-agent/test/write-acp-fs-missing.test.ts";
		const tasks = await planTargetedTasks([missing], targetingPackages, [...testFiles, missing], true);
		expect(tasks.map(task => task.key)).not.toContain(`test:${missing}`);
	});
	test("an existing package test omitted from discovery still emits its focused task", async () => {
		const testFile = "packages/ai/test/openai-codex.test.ts";
		const tasks = await planTargetedTasks([testFile], [...targetingPackages, aiPackage], []);
		expect(tasks.map(task => task.key)).toContain(`test:${testFile}`);
		expect(tasks.find(task => task.key === `test:${testFile}`)?.command).toEqual(["bun", "test", testFile]);
	});
	test("an added package test omitted from discovery still emits its focused task", async () => {
		const added = "packages/ai/test/orphan-tool-result-note.test.ts";
		const indexed = [
			"packages/ai/test/openai-codex.test.ts",
			"packages/ai/test/openai-responses-history-payload.test.ts",
		];
		const tasks = await planTargetedTasks(
			[
				"packages/ai/src/providers/openai-responses-shared.ts",
				"packages/ai/src/providers/openai-codex/request-transformer.ts",
				...indexed,
				added,
			],
			[...targetingPackages, aiPackage],
			indexed,
		);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain(`test:${added}`);
		expect(keys).toContain(`test:${indexed[0]}`);
		expect(keys).toContain(`test:${indexed[1]}`);
		expect(omittedPackageTestPaths(
			[added, ...indexed, "packages/ai/src/providers/openai-responses-shared.ts"],
			keys,
		)).toEqual([]);
	});
	test("complete coding-agent shards cover only tests actually included by the harness", async () => {
		const changed = "packages/coding-agent/test/sdk-session-view-controls.test.ts";
		const excluded = "packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts";
		const other = "packages/tui/test/bottom-pinned-layout.test.ts";
		const files = await enumerateTestFiles("packages/coding-agent");
		expect(files).toContain(changed);
		expect(files).not.toContain(excluded);
		const total = Number(Bun.env.CI_CODING_AGENT_TEST_SHARDS ?? 8);
		const keys = Array.from({ length: total }, (_, i) => `test:@gajae-code/coding-agent:shard-${i + 1}-of-${total}`);
		expect(omittedPackageTestPaths([changed, excluded, other], keys)).toEqual([excluded, other]);
		expect(omittedPackageTestPaths([changed], keys.slice(1))).toEqual([changed]);
	});
	test("a missing package test and a source file stay off the focused-task contract", async () => {
		const missing = "packages/ai/test/not-a-real-selection-gap.test.ts";
		const source = "packages/ai/src/providers/openai-responses-shared.ts";
		const tasks = await planTargetedTasks([missing, source], [...targetingPackages, aiPackage], []);
		const keys = tasks.map(task => task.key);
		expect(keys).not.toContain(`test:${missing}`);
		expect(keys).not.toContain(`test:${source}`);
		expect(keys).toContain("check:@gajae-code/ai");
		expect(omittedPackageTestPaths([missing, source], keys)).toEqual([]);
		expect(isPackageTestPath(source)).toBe(false);
		expect(isPackageTestPath(missing)).toBe(true);
	});
	test("property: package test omission is exactly an existing file without its focused task", async () => {
		const packageTest = fc.stringMatching(/^packages\/[a-z]{1,8}\/test\/[a-z]{1,8}\.test\.ts$/);
		const sourceFile = fc.stringMatching(/^packages\/[a-z]{1,8}\/src\/[a-z]{1,8}\.ts$/);
		fc.assert(
			fc.property(
				fc.uniqueArray(packageTest, { minLength: 1, maxLength: 6 }),
				fc.uniqueArray(sourceFile, { minLength: 0, maxLength: 4 }),
				fc.boolean(),
				(tests, sources, onDisk) => {
					const present = new Set(onDisk ? tests : []);
					const keys = tests.filter(testFile => present.has(testFile)).map(testFile => `test:${testFile}`);
					const paths = [...tests, ...sources, "scripts/ci-dev-affected.test.ts"];
					const exists = (changedPath: string) => present.has(changedPath);
					expect(omittedPackageTestPaths(paths, keys, exists)).toEqual([]);
					const dropped = tests.find(testFile => present.has(testFile));
					if (dropped) {
						const without = keys.filter(key => key !== `test:${dropped}`);
						expect(omittedPackageTestPaths(paths, without, exists)).toEqual([dropped]);
					}
					expect(omittedPackageTestPaths(["packages/ai/src/note.ts"], [], exists)).toEqual([]);
				},
			),
			{ seed: 7277, numRuns: 64 },
		);
	});
	test("native path identity changes select the POSIX regression suite", async () => {
		const tasks = await targeted(["crates/pi-natives/src/path_identity.rs"]);
		expect(tasks.map(task => task.key)).toContain("test:packages/natives/test/path-identity-posix.test.ts");
	});
	test("pi-edit matcher changes select the differential and edit behavior suites", async () => {
		const keys = (await targeted([
			"crates/pi-edit/src/fuzzy.rs",
			"crates/pi-natives/src/edit.rs",
			"packages/coding-agent/src/edit/modes/replace.ts",
			"packages/coding-agent/src/edit/modes/patch.ts",
		])).map(task => task.key);
		expect(keys).toContain("test:packages/natives/test/differential/edit-fuzzy.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/edit-diff.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/core/apply-patch.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/core/edit-hotspots-golden.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/tools.test.ts");
	});
	test("native generation and declaration changes select the generated-install regression", async () => {
		const testKey = "test:packages/natives/test/native-generated-install.test.ts";
		for (const changedPath of [
			"packages/natives/scripts/gen-enums.ts",
			"packages/natives/scripts/build-native.ts",
			"packages/natives/native/index.d.ts",
		]) {
			const keys = (await targeted([changedPath])).map(task => task.key);
			expect(keys.filter(key => key === testKey)).toHaveLength(1);
		}
	});
	test("fd, iofs, and workspace walker changes select their behavioral suites", async () => {
		const fd = ((await targeted(["crates/pi-natives/src/fd.rs"]))).map(task => task.key);
		expect(fd).toContain("test:packages/natives/test/fd-workspace-golden.test.ts");

		const iofs = ((await targeted(["crates/pi-natives/src/iofs.rs"]))).map(task => task.key);
		expect(iofs).toContain("test:packages/natives/test/native.test.ts");

		const workspace = ((await targeted(["crates/pi-natives/src/workspace.rs"]))).map(task => task.key);
		expect(workspace).toContain("test:packages/natives/test/fd-workspace-golden.test.ts");
		expect(workspace).toContain("test:packages/coding-agent/test/workspace-tree.test.ts");
	});
	test("prompt-deadline-lease changes select the production deadline manager suite", async () => {
		const tasks = await targeted(["packages/coding-agent/src/sdk/prompt-deadline-lease.ts"]);
		expect(tasks.map(task => task.key)).toContain("test:packages/coding-agent/test/sdk-prompt-deadline-manager.test.ts");
	});
	test("ownership, SDK host, broker, Router, ACP and SDK CLI changes select the owner-attach e2e test", async () => {
		const testKey = "test:packages/coding-agent/test/session-owner-remote-attach.test.ts";
		for (const source of [
			"packages/coding-agent/src/main.ts",
			"packages/coding-agent/src/session/session-ownership.ts",
			"packages/coding-agent/src/session/session-ownership-mode.ts",
			"packages/coding-agent/src/session/session-owners-layout.ts",
			"packages/coding-agent/src/session/internal/session-claim-set.ts",
			"packages/coding-agent/src/session/session-manager.ts",
			"packages/coding-agent/src/cli/session-owners-cli.ts",
			"packages/coding-agent/src/commands/session.ts",
			"packages/coding-agent/src/commands/acp.ts",
			"packages/coding-agent/src/commands/sdk.ts",
			"packages/coding-agent/src/session/agent-session.ts",
			"packages/coding-agent/src/sdk/startup-capability.ts",
			"packages/coding-agent/src/sdk/session-activation.ts",
			"packages/coding-agent/src/modes/interactive-mode.ts",
			"packages/coding-agent/src/sdk/lifecycle/client.ts",
			"packages/coding-agent/src/sdk/lifecycle/broker-client.ts",
			"crates/pi-natives/src/file_lock/mod.rs",
			"crates/pi-natives/src/file_lock/unix.rs",
			"packages/stats/src/session-ownership.ts",
			"packages/coding-agent/src/sdk/session.ts",
			"packages/coding-agent/src/sdk/host/host.ts",
			"packages/coding-agent/src/sdk/host/control/dispatch.ts",
			"packages/coding-agent/src/sdk/bus/index.ts",
			"packages/coding-agent/src/sdk/broker/broker.ts",
			"packages/coding-agent/src/sdk/broker/discovery.ts",
			"packages/coding-agent/src/sdk/broker/lifecycle.ts",
			"packages/coding-agent/src/sdk/router/session-router.ts",
			"packages/coding-agent/src/sdk/client/client.ts",
			"packages/coding-agent/src/sdk/transport/index.ts",
			"packages/coding-agent/src/sdk/acp/adapter.ts",
			"packages/coding-agent/src/sdk/cli/session-cli.ts",
			"packages/coding-agent/src/modes/acp/acp-agent.ts",
			"packages/coding-agent/src/modes/acp/acp-mode.ts",
		]) {
			const tasks = await targeted([source]);
			expect(tasks.filter(task => task.key === testKey).map(task => task.command)).toEqual([
				["bun", "test", "packages/coding-agent/test/session-owner-remote-attach.test.ts"],
			]);
		}
		for (const unrelated of [
			"packages/coding-agent/src/session/session-storage.ts",
			"packages/coding-agent/src/tools/read.ts",
			"packages/coding-agent/src/modes/components/model-selector.ts",
		])
			expect((await targeted([unrelated])).map(task => task.key)).not.toContain(testKey);
	});
	test("broker lifecycle changes select the lifecycle e2e suite", async () => {
		const tasks = await targeted(["packages/coding-agent/src/sdk/broker/lifecycle.ts"]);
		expect(tasks.map(task => task.key)).toContain("test:packages/coding-agent/test/sdk-broker-lifecycle-e2e.test.ts");
	});
	test("SDK inventory inputs select the committed matrix check before merge", async () => {
		const inputs = [
			"packages/coding-agent/src/session/agent-session.ts",
			"packages/coding-agent/src/slash-commands/builtin-registry.ts",
			"packages/coding-agent/src/modes/acp/acp-agent.ts",
			"packages/coding-agent/src/sdk/protocol/operation-registry.ts",
			"packages/coding-agent/scripts/generate-sdk-operation-inventory.ts",
			"packages/coding-agent/src/sdk/protocol/operation-inventory.generated.json",
		];
		const key = "test:packages/coding-agent/test/sdk-operation-inventory.test.ts";
		for (const files of [...inputs.map(file => [file]), inputs]) {
			expect((await targeted(files)).filter(task => task.key === key), files.join(", ")).toHaveLength(1);
		}
	});
	test("agent-session source changes select the promotion and concurrency suites", async () => {
		const tasks = await targeted(["packages/coding-agent/src/session/agent-session.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/agent-session-concurrent.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/agent-session-before-agent-start-attribution.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/agent-session-promotion-identity.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/agent-session-terminal-abort-chain.test.ts");
	});
	test("session regressions select startup credential handoff and awaited-job host suites independently and together", async () => {
		const sdkSession = "packages/coding-agent/src/sdk/session.ts";
		const agentSession = "packages/coding-agent/src/session/agent-session.ts";
		const startupFile = "packages/coding-agent/test/startup-credential-pin-handoff.test.ts";
		const awaitedFile = "packages/coding-agent/test/awaited-jobs-held-host.test.ts";
		const startupTest = `test:${startupFile}`;
		const awaitedTest = `test:${awaitedFile}`;
		const sdkKeys = (await targeted([sdkSession])).map(task => task.key);
		expect(sdkKeys.filter(key => key === startupTest)).toHaveLength(1);
		expect(sdkKeys).toContain("test:packages/coding-agent/test/sdk-mcp-discovery.test.ts");
		expect(sdkKeys).not.toContain("test:@gajae-code/coding-agent");
		expect(sdkKeys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
		const agentKeys = (await targeted([agentSession])).map(task => task.key);
		expect(agentKeys.filter(key => key === awaitedTest)).toHaveLength(1);
		expect(agentKeys).toContain("test:packages/coding-agent/test/agent-session-concurrent.test.ts");
		expect(agentKeys).not.toContain("test:@gajae-code/coding-agent");
		expect(agentKeys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
		const combinedKeys = (await targeted([sdkSession, agentSession])).map(task => task.key);
		expect(combinedKeys.filter(key => key === startupTest)).toHaveLength(1);
		expect(combinedKeys.filter(key => key === awaitedTest)).toHaveLength(1);
		expect(combinedKeys).toHaveLength(new Set(combinedKeys).size);
		expect(new Set(combinedKeys)).toEqual(new Set([...sdkKeys, ...agentKeys]));
		expect(combinedKeys).not.toContain("test:@gajae-code/coding-agent");
		expect(combinedKeys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toEqual([]);
		const fullShardKeys = (await targeted(["tsconfig.json", sdkSession, agentSession])).map(task => task.key);
		const fullShardTaskKeys = fullShardKeys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(fullShardTaskKeys).toHaveLength(8);
		const shardFiles = await enumerateTestFiles("packages/coding-agent");
		for (const file of [startupFile, awaitedFile]) {
			const coveringShards = Array.from({ length: 8 }, (_, index) => index + 1).filter(shard =>
				selectShard(shardFiles, { index: shard, total: 8 }).includes(file),
			);
			expect(coveringShards).toHaveLength(1);
			expect(fullShardTaskKeys).toContain(`test:@gajae-code/coding-agent:shard-${coveringShards[0]}-of-8`);
		}
		expect(fullShardKeys).not.toContain(startupTest);
		expect(fullShardKeys).not.toContain(awaitedTest);
		expect(fullShardKeys.filter(key => key.startsWith("test:packages/coding-agent/"))).toEqual([
			"test:packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts",
		]);
	});
	test("agent lifecycle source changes select force-abort and managed-attempt regressions", async () => {
		const keys = ((await targeted(["packages/agent/src/agent.ts"]))).map(task => task.key);
		expect(keys).toContain("test:packages/agent/test/agent-force-abort.test.ts");
		expect(keys).toContain("test:packages/agent/test/managed-attempt-transaction.test.ts");
	});
	test("lifecycle coverage stays targeted instead of selecting unrelated coding-agent shards", async () => {
		const tasks = await targeted([
			"packages/agent/src/agent.ts",
			"packages/coding-agent/src/session/agent-session.ts",
			"packages/coding-agent/src/sdk/host/session-runtime.ts",
			"scripts/ci-dev-affected.ts",
		]);
		const codingAgentShards = tasks.map(task => task.key).filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(codingAgentShards).toEqual(["test:@gajae-code/coding-agent:shard-1-of-8"]);
		expect(tasks.map(task => task.key)).toContain("test:packages/coding-agent/test/agent-session-concurrent.test.ts");
		expect(tasks.map(task => task.key)).toContain(
			"test:packages/coding-agent/test/agent-session-promotion-identity.test.ts",
		);
	});
	test("sdk-prefixed bus suites stay selected for their owning sources", async () => {
		const store = await targeted(["packages/coding-agent/src/sdk/bus/reconciliation-store.ts"]);
		expect(store.map(task => task.key)).toContain("test:packages/coding-agent/test/sdk-reconciliation-store.test.ts");
		const kindAware = await targeted(["packages/coding-agent/src/sdk/bus/kind-aware-reconciliation.ts"]);
		expect(kindAware.map(task => task.key)).toContain(
			"test:packages/coding-agent/test/sdk-kind-aware-reconciliation.test.ts",
		);
	});
	test("adapter disposition helper changes select every disposition consumer suite", async () => {
		const tasks = await targeted(["packages/coding-agent/test/helpers/sdk-adapter-dispositions-shared.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/sdk-adapter-dispositions.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/sdk-adapter-dispositions-acp.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/sdk-adapter-dispositions-mcp.test.ts");
		expect(keys).toContain("test:packages/coding-agent/test/sdk-adapter-dispositions-daemon-cli.test.ts");
	});
	test("clean core changes select the clean script test alongside root tooling fallback", async () => {
		const keys = ((await targeted(["scripts/clean-core.ts"]))).map(task => task.key);
		expect(keys).toContain("test:scripts/clean.test.ts");
		expect(keys).toContain("root-check");
	});
	// The deleted path alone must select the guard, even with test existence validation.
	test("deleted release-simplified entrypoint selects its anti-resurrection guard", async () => {
		const tasks = await planTargetedTasks(
			["scripts/release-simplified.ts"],
			targetingPackages,
			["scripts/release-policy.test.ts"],
			true,
		);
		const guardTasks = tasks.filter(task => task.key === "test:scripts/release-policy.test.ts");
		expect(guardTasks).toHaveLength(1);
		expect(guardTasks[0]?.command).toEqual(["bun", "test", "scripts/release-policy.test.ts"]);
		expect(tasks.map(task => task.key)).toContain("root-check");
	});

	test("cache-eval fixture adds its focused AI test without bypassing root fallback coverage", async () => {
		const tasks = await targeted(["packages/ai/test/fixtures/issue-3670-anthropic-cache-eval.json"]);
		expect(tasks.map(task => task.key)).toEqual([
			"test:packages/ai/test/anthropic-cache-eval.integration.test.ts",
			"root-check",
			"native-linux-x64",
		]);
		expect(tasks[0]?.command).toEqual(["bun", "test", "packages/ai/test/anthropic-cache-eval.integration.test.ts"]);
		expect(tasks[1]?.command).toEqual(["bun", "run", "ci:check:full"]);
		expect(tasks[2]?.command).toEqual(["bash", "-lc", 'TARGET_VARIANTS="baseline modern" bun scripts/ci-build-native.ts']);
	});

	test("Anthropic provider changes add their stream regressions without bypassing owner fallback coverage", async () => {
		const tasks = await targeted(["packages/ai/src/providers/anthropic.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/ai/test/anthropic-truncated-toolcall.test.ts");
		expect(keys).toContain("test:packages/ai/test/anthropic-stream-envelope.test.ts");
		// The cache eval pins anthropic.ts by blob and hash, so editing the provider must run it.
		expect(keys).toContain("test:packages/ai/test/anthropic-cache-eval.integration.test.ts");
		expect(keys).toContain("root-check");
		expect(keys).toContain("native-linux-x64");
	});

	test("AI catalog data and generation inputs schedule the full package test task", async () => {
		const sources = [
			"packages/ai/src/models.json",
			"packages/ai/src/models.json.d.ts",
			"packages/ai/src/models.ts",
			"packages/ai/scripts/generate-models.ts",
			"packages/ai/src/model-manager.ts",
			"packages/ai/src/model-retirements.ts",
			"packages/ai/src/model-thinking.ts",
			"packages/ai/src/context-cap-policy.ts",
			"packages/ai/src/model-pricing.ts",
			"packages/ai/src/openai-completions-compat.ts",
			"packages/ai/src/bedrock-claude-cache-policy.ts",
			"packages/ai/src/provider-models/new-provider-catalog.ts",
			"packages/ai/src/providers/gitlab-duo.ts",
			"packages/ai/src/providers/kiro-api-key.ts",
			"packages/ai/src/providers/openai-codex/constants.ts",
			"packages/ai/src/utils/discovery/antigravity.ts",
			"packages/ai/src/utils/discovery/codex.ts",
			"packages/ai/src/utils/tool-choice-capability.ts",
		];
		for (const source of sources) {
			const task = ((await targetedWithAiPackage([source]))).find(candidate => candidate.key === "test:@gajae-code/ai");
			expect(task, source).toBeDefined();
			expect(task?.command, source).toEqual([
				"bun",
				"scripts/run-bun-test-files.ts",
				"--root=packages/ai",
				"--timeout=30000",
				"--file-timeout=300000",
				"--concurrency=1",
			]);
		}
	});

	test("ordinary AI provider changes do not select the full package test task", async () => {
		const keys = ((await targetedWithAiPackage(["packages/ai/src/providers/anthropic.ts"]))).map(task => task.key);
		expect(keys).not.toContain("test:@gajae-code/ai");
		expect(keys).toContain("test:packages/ai/test/anthropic-truncated-toolcall.test.ts");
		expect(keys).toContain("test:packages/ai/test/anthropic-stream-envelope.test.ts");
	});

	test("a CI workflow change plans yaml-parse + ci-selftest + ci-dry-run + workflow-permissions", async () => {
		const tasks = await targeted([".github/workflows/dev-ci.yml"]);
		expect(tasks.map(task => task.key).sort()).toEqual(["ci-dry-run", "ci-selftest", "workflow-permissions", "yaml-parse"]);
	});

	test("broad planner schedules workflow permission regression for workflow and checker changes", async () => {
		for (const changedPath of [".github/workflows/dev-ci.yml", "scripts/check-workflow-permissions.ts"]) {
			const task = ((await planTasks([changedPath], targetingPackages))).find(candidate => candidate.key === "workflow-permissions");
			expect(task).toBeDefined();
			expect(task?.command).toEqual(["bun", "test", "scripts/check-workflow-permissions.test.ts", "scripts/release-policy.test.ts"]);
		}
	});

	test("the PR supersession guard is scheduled and executed as a CI harness change", async () => {
		const tasks = await targeted(["scripts/ci-pr-supersession-guard.ts"]);
		expect(tasks.map(task => task.key).sort()).toEqual(["ci-dry-run", "ci-selftest", "workflow-permissions"]);
	});

	test("a CI planner change includes the virtual integration canary", async () => {
		const tasks = await targeted(["scripts/ci-dev-affected.ts"]);
		expect(tasks.map(task => task.key).sort()).toEqual(["ci-dry-run", "ci-selftest", "native-linux-x64", "test:scripts/ci-virtual-integration.test.ts", "workflow-permissions"]);
	});

	test("a workflow permission checker change plans its own regression", async () => {
		const tasks = await targeted(["scripts/check-workflow-permissions.ts"]);
		expect(tasks.map(task => task.key).sort()).toEqual(["ci-dry-run", "ci-selftest", "workflow-permissions"]);
	});

	test("the dev CI guard topology test is scheduled and executed as a CI harness change", async () => {
		const tasks = await targeted(["scripts/dev-ci-guard-topology.test.ts"]);
		expect(tasks.map(task => task.key).sort()).toEqual(["ci-dry-run", "ci-selftest", "workflow-permissions"]);
		expect(tasks.find(task => task.key === "ci-selftest")?.command).toEqual([
			"bun",
			"test",
			"scripts/ci-dev-affected.test.ts",
			"scripts/run-bun-test-files.test.ts",
			"scripts/dev-ci-guard-topology.test.ts",
			"scripts/ci-risk-canary-manifest.test.ts",
			"scripts/ci-virtual-integration.test.ts",
			"scripts/ci-gjc-state-gates.test.ts",
		]);
	});

	test("the fresh-process runner is a first-class CI harness path", async () => {
		for (const changedPath of ["scripts/run-bun-test-files.ts", "scripts/run-bun-test-files.test.ts"]) {
			const keys = ((await targeted([changedPath]))).map(task => task.key);
			expect(keys).toContain("ci-selftest");
			expect(keys).toContain("ci-dry-run");
		}
	});

	test("native platform package changes plan release publish validation", async () => {
		const tasks = await targeted(["packages/natives-linux-x64/package.json"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("release-publish-contract");
		expect(keys).toContain("release-publish-dry-run");
	});

	test("SDK client implementation changes add native chat reconnect coverage without widening it to siblings", async () => {
		const reconnect = "packages/coding-agent/test/chat-daemon-session-reconnect.test.ts";
		const tasks = await targeted(["packages/coding-agent/src/sdk/client/client.ts"]);
		const matches = tasks.filter(task => task.key === `test:${reconnect}`);
		expect(matches.map(task => task.command)).toEqual([["bun", "test", reconnect]]);
		expect((await describeTasks(matches))[0]?.native).toBe(true);
		expect(tasks.map(task => task.key)).toContain("cli-smoke");

		const sibling = await targeted(["packages/coding-agent/src/sdk/client/discovery.ts"]);
		expect(sibling.map(task => task.key)).not.toContain(`test:${reconnect}`);
	});

	test("internal SDK client changes retain package validation and packed-surface coverage", async () => {
		const tasks = await targeted(["packages/coding-agent/src/sdk/client/client.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys.filter(key => key === "check:@gajae-code/coding-agent")).toHaveLength(1);
		expect(keys.filter(key => key === "sdk-package-smoke")).toHaveLength(1);
		expect(tasks.find(task => task.key === "sdk-package-smoke")?.command).toEqual([
			"bun",
			"packages/coding-agent/scripts/build-sdk-package-smoke.ts",
		]);
		expect(((await describeTasks(tasks))).find(task => task.key === "sdk-package-smoke")?.native).toBe(true);
		expect(keys.filter(key => key === "native-linux-x64")).toHaveLength(1);
	});

	test("release evidence source changes select contract, dry-run, and focused evidence coverage once", async () => {
		const tasks = await targeted(["scripts/release-evidence.ts", "scripts/ci-release-publish.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys.filter(key => key === "release-publish-contract")).toHaveLength(1);
		expect(keys.filter(key => key === "release-publish-dry-run")).toHaveLength(1);
		expect(keys.filter(key => key === "test:scripts/release-evidence.test.ts")).toHaveLength(1);
		expect(tasks.find(task => task.key === "test:scripts/release-evidence.test.ts")?.command).toEqual(["bun", "test", "scripts/release-evidence.test.ts"]);
	});

	test("unscoped wrapper package changes keep wrapper-version smoke with release validation", async () => {
		const tasks = await targeted(["packages/gajae-code/bin/gjc.js"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("release-publish-contract");
		expect(keys).toContain("release-publish-dry-run");
		expect(keys).toContain("wrapper-version");
	});

	test("root-level codeish fallback plans the native artifact required by the bounded check", async () => {
		const tasks = await targeted(["scripts/unmapped-tool.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("root-check");
		expect(keys).toContain("native-linux-x64");

		const rootCheck = ((await describeTasks(tasks))).find(entry => entry.key === "root-check");
		expect(rootCheck).toMatchObject({ command: ["bun", "run", "ci:check:full"], native: true, nativeBuild: false });
	});

	test("changelog and package-readme-only changes plan nothing", async () => {
		expect(await targeted(["CHANGELOG.md", "packages/coding-agent/README.md"])).toEqual([]);
	});

	// A fragment is how a user-facing change records its release note (#5491), so it
	// must stay as cheap as the single changelog line it replaced rather than pulling
	// package or root work in by its path.
	test("changelog fragments plan nothing on their own", async () => {
		expect(await targeted(["packages/coding-agent/changelog.d/5491-rebase-free-release-notes.md"])).toEqual([]);
	});

	test("runtime Markdown keeps direct consumer tests in PR plans without broad suites", async () => {
		for (const changed of [
			"packages/coding-agent/src/prompts/agents/planner.md",
			"packages/coding-agent/src/defaults/gjc/skills/ralplan/SKILL.md",
			"packages/coding-agent/src/defaults/gjc/skills/deep-interview/SKILL.md",
		]) {
			const keys = ((await targeted([changed]))).map(task => task.key);
			expect(keys).toContain("test:packages/coding-agent/test/default-gjc-definitions.test.ts");
			expect(keys).toContain("native-linux-x64");
			expect(keys).toContain("check:@gajae-code/coding-agent");
			expect(keys.some(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toBe(false);
		}
	});

	test("prompt fragments select their actual consumers before skipping CLI smoke", async () => {
		for (const [fragment, consumer] of [
			["browser-aside", "sdk-browser-aside-backend.test.ts"],
			["ralplan-persistence", "gjc-runtime/ralplan-worktree-root.test.ts"],
		]) {
			const keys = ((await targeted([`packages/coding-agent/src/prompts/agent-fragments/${fragment}.md`]))).map(task => task.key);
			expect(keys).toContain(`test:packages/coding-agent/test/${consumer}`);
			expect(keys).toContain("check:@gajae-code/coding-agent");
			expect(keys).toContain("native-linux-x64");
			expect(keys).not.toContain("test:packages/coding-agent/test/default-gjc-definitions.test.ts");
			expect(keys).not.toContain("cli-smoke");
		}
	});

	test("unmapped prompt fragments keep CLI smoke rather than an unrelated definitions test", async () => {
		for (const fragment of ["restricted-bash", "future-fragment"]) {
			const keys = ((await targeted([`packages/coding-agent/src/prompts/agent-fragments/${fragment}.md`]))).map(task => task.key);
			expect(keys).toContain("cli-smoke");
			expect(keys).toContain("check:@gajae-code/coding-agent");
			expect(keys).toContain("native-linux-x64");
			expect(keys).not.toContain("test:packages/coding-agent/test/default-gjc-definitions.test.ts");
		}
	});

	test("push plans retain runtime Markdown coverage and root README stays cheap", async () => {
		const roleKeys = ((await planTasks(["packages/coding-agent/src/prompts/agents/planner.md"], targetingPackages))).map(task => task.key);
		expect(roleKeys).toContain("check:@gajae-code/coding-agent");
		expect(roleKeys.some(key => key.startsWith("test:@gajae-code/coding-agent:shard-"))).toBe(true);
		const deepInterviewKeys = ((await planTasks(["packages/coding-agent/src/defaults/gjc/skills/deep-interview/SKILL.md"], targetingPackages))).map(task => task.key);
		expect(deepInterviewKeys).toContain("deep-interview-definitions");
		expect(deepInterviewKeys).toContain("deep-interview-runtime");
		expect(await planTasks(["README.md"], targetingPackages)).toEqual([]);
		expect(await targeted(["README.md", "packages/coding-agent/CHANGELOG.md"])).toEqual([]);
	});

	test("mixed prose and runtime Markdown plans retain both bounded gates exactly once", async () => {
		const keys = ((await targeted(["docs/guide.md", "packages/coding-agent/src/prompts/agents/planner.md", "packages/coding-agent/src/prompts/agents/critic.md"]))).map(task => task.key);
		expect(keys.filter(key => key === "test:packages/coding-agent/test/default-gjc-definitions.test.ts")).toHaveLength(1);
		expect(keys).toContain(EMBEDDED_DOCS_GATE_KEY);
		expect(keys.filter(key => key === "native-linux-x64")).toHaveLength(1);
	});

	test("other bundled source Markdown retains owning package checks and smoke", async () => {
		const keys = ((await targeted(["packages/agent/src/compaction/prompts/compaction-summary-context.md"]))).map(task => task.key);
		expect(keys).toContain("check:@gajae-code/agent-core");
		expect(keys).toContain("cli-smoke");
	});

	test("custom provider recipes select runtime loader validation in both planning modes", async () => {
		for (const tasks of [await targeted(["docs/custom-providers-and-multi-account.md"]), await planTasks(["docs/custom-providers-and-multi-account.md"], packages)]) {
			const keys = tasks.map(task => task.key);
			expect(keys).toContain("test:packages/coding-agent/test/custom-provider-docs.test.ts");
			expect(keys).toContain(EMBEDDED_DOCS_GATE_KEY);
			expect(keys).toContain("native-linux-x64");
		}
	});

	// docs/ is the source the embedded docs index is generated from, so shipping a
	// docs edit without regenerating that index is the one drift class a docs-only
	// change can introduce. Both planners must select that gate, because dev CI runs
	// on push as well as pull_request. The gate reads the generated corpus through the
	// package barrel, so it is a native consumer: it has to bring its own producer, or
	// the shard's `if: matrix.native` download step asks for an artifact that the
	// skipped `affected-native` job never uploaded.
	test("docs-only changes select the embedded-docs gate and its native producer", async () => {
		const changed = ["docs/guide.md", "docs/nested/other.md"];
		for (const keys of [await targeted(changed), await planTasks(changed, packages)].map(tasks =>
			tasks.map(task => task.key),
		)) {
			expect(keys).toEqual([EMBEDDED_DOCS_GATE_KEY, "native-linux-x64"]);
		}
	});

	// The producer invariant stated as the matrix sees it: any plan with a native
	// consumer must also carry a native producer, or has_native gates it off.
	test("a docs-only plan never ships a native consumer without a producer", async () => {
		for (const changed of [["docs/guide.md"], ["docs/tools/read.md", "docs/guide.md"]]) {
			for (const tasks of [await targeted(changed), await planTasks(changed, packages)]) {
				const entries = await describeTasks(tasks);
				expect(entries.some(entry => entry.native)).toBe(true);
				expect(entries.some(entry => entry.nativeBuild)).toBe(true);
			}
		}
	});

	// The generated index is a real source file, so it also pulls its owning-package
	// tasks. The gate must still be selected -- that is the half a docs-only plan
	// cannot cover on its own.
	test("a generated-docs-index change also selects the embedded-docs gate", async () => {
		for (const changed of [
			["packages/coding-agent/src/internal-urls/docs-index.generated.ts"],
			["docs/guide.md", "packages/coding-agent/src/internal-urls/docs-index.generated.ts"],
		]) {
			for (const tasks of [await targeted(changed), await planTasks(changed, packages)]) {
				expect(tasks.map(task => task.key)).toContain(EMBEDDED_DOCS_GATE_KEY);
			}
		}
	});

	// Markdown outside docs/ is not embedded, so it must not drag the gate in.
	test("the embedded-docs gate stays out of unrelated plans", async () => {
		for (const changed of [
			["CHANGELOG.md"],
			["packages/coding-agent/README.md"],
			["README.md"],
			[".gjc/skills/example/SKILL.md"],
			["packages/coding-agent/changelog.d/5491-rebase-free-release-notes.md"],
			["packages/example/src/index.ts"],
		]) {
			for (const tasks of [await targeted(changed), await planTasks(changed, packages)]) {
				expect(tasks.map(task => task.key)).not.toContain(EMBEDDED_DOCS_GATE_KEY);
			}
		}
	});



	test("native-consuming test files pull in a single native build task", async () => {
		const tasks = await targeted(["packages/coding-agent/test/cli.test.ts"]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("test:packages/coding-agent/test/cli.test.ts");
		// ensureNativeBuild adds exactly one native build task (built once, shared).
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual(["native-linux-x64"]);

		const entries = await describeTasks(tasks);
		const cliShard = entries.find(entry => entry.key === "test:packages/coding-agent/test/cli.test.ts");
		expect(cliShard?.native).toBe(true);
	});

	test("subprocess-launching tests stay on the native lane even when their import closure is native-free", async () => {
		const testFile = "packages/coding-agent/test/session-state-lock-debris-subprocess.test.ts";
		const tasks = await planTargetedTasks([testFile], targetingPackages, [testFile]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain(`test:${testFile}`);
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual(["native-linux-x64"]);
		expect(((await describeTasks(tasks))).find(entry => entry.key === `test:${testFile}`)?.native).toBe(true);
	});
});

describe("push-mode broad planning still runs the fuller suite", () => {
	const codingAgent: WorkspacePackage = {
		name: "@gajae-code/coding-agent",
		dir: "packages/coding-agent",
		manifest: { name: "@gajae-code/coding-agent", scripts: { check: "biome check .", test: "bun test" } },
	};

	test("push mode splits the package-wide coding-agent test across bounded shards", async () => {
		const tasks = await planTasks(["packages/coding-agent/src/edit/foo.ts"], [codingAgent]);
		const keys = tasks.map(task => task.key);
		const testShards = tasks.filter(task => task.key.startsWith("test:@gajae-code/coding-agent:shard-"));
		// Broad planner keeps the post-merge fuller suite, but not as one 30m shard.
		expect(testShards.map(task => task.key)).toEqual([
			"test:@gajae-code/coding-agent:shard-1-of-8",
			"test:@gajae-code/coding-agent:shard-2-of-8",
			"test:@gajae-code/coding-agent:shard-3-of-8",
			"test:@gajae-code/coding-agent:shard-4-of-8",
			"test:@gajae-code/coding-agent:shard-5-of-8",
			"test:@gajae-code/coding-agent:shard-6-of-8",
			"test:@gajae-code/coding-agent:shard-7-of-8",
			"test:@gajae-code/coding-agent:shard-8-of-8",
		]);
		expect(testShards[0]?.command).toEqual([
			"bun",
			"scripts/run-bun-test-files.ts",
			"--root=packages/coding-agent",
			"--shard=1/8",
			"--timeout=30000",
			"--file-timeout=900000",
			"--concurrency=1",
		]);
		expect(testShards[0]?.cwd).toBeUndefined();
		expect(keys).not.toContain("test:@gajae-code/coding-agent");
		expect(keys).toContain("check:@gajae-code/coding-agent");

		const entries = await describeTasks(tasks);
		expect(entries.find(entry => entry.key === "test:@gajae-code/coding-agent:shard-1-of-8")?.native).toBe(true);
	});

	test("push mode runs the Cargo owner-session regression directly with Rust, outside general shards", async () => {
		const testFile = "packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts";
		const files = await enumerateTestFiles("packages/coding-agent");
		expect(files).not.toContain(testFile);

		const tasks = await planTasks(["packages/coding-agent/src/edit/foo.ts"], [codingAgent]);
		const entries = await describeTasks(tasks);
		const directTask = entries.find(entry => entry.key === `test:${testFile}`);
		expect(directTask).toMatchObject({
			command: ["bun", "test", testFile],
			rust: true,
		});
		const generalShards = entries.filter(entry => entry.key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(generalShards).toHaveLength(8);
		expect(generalShards.every(entry => !entry.rust)).toBe(true);
	});

	test("push mode runs the native task-panic regression only as its own Rust task", async () => {
		const natives: WorkspacePackage = {
			name: "@gajae-code/natives",
			dir: "packages/natives",
			manifest: { name: "@gajae-code/natives", scripts: { check: "biome check .", test: "bun test" } },
		};
		const testFile = "packages/natives/test/task-panic-to-rejection.test.ts";
		const entries = await describeTasks(await planTasks(["packages/natives/src/index.ts"], [natives]));
		const packageTask = entries.find(entry => entry.key === "test:@gajae-code/natives");
		expect(packageTask).toMatchObject({
			command: ["bun", "test", "--path-ignore-patterns=test/task-panic-to-rejection.test.ts"],
			rust: false,
		});
		expect(entries.find(entry => entry.key === `test:${testFile}`)).toMatchObject({
			command: ["bun", "packages/natives/scripts/run-task-panic-test.ts"],
			rust: true,
			// It compiles its own addon, but it is a test shard, not the shared native
			// producer: producer tasks are filtered out of the shard matrix.
			nativeBuild: false,
		});
		expect(entries.filter(entry => entry.nativeBuild).map(entry => entry.key)).not.toContain(`test:${testFile}`);
	});

	test("push mode runs the AI suite with the same fresh-process boundary", async () => {
		const ai: WorkspacePackage = {
			name: "@gajae-code/ai",
			dir: "packages/ai",
			manifest: { name: "@gajae-code/ai", scripts: { check: "biome check .", test: "bun test" } },
		};
		const task = ((await planTasks(["packages/ai/src/index.ts"], [ai]))).find(candidate => candidate.key === "test:@gajae-code/ai");
		expect(task?.command).toEqual([
			"bun",
			"scripts/run-bun-test-files.ts",
			"--root=packages/ai",
			"--timeout=30000",
			"--file-timeout=300000",
			"--concurrency=1",
		]);
		expect(task?.cwd).toBeUndefined();
	});

	test("push mode schedules release evidence contract, dry-run, and focused coverage once", async () => {
		const tasks = await planTasks(["scripts/release-evidence.ts", "scripts/ci-release-publish.ts"], [codingAgent]);
		const keys = tasks.map(task => task.key);
		expect(keys.filter(key => key === "release-publish-contract")).toHaveLength(1);
		expect(keys.filter(key => key === "release-publish-dry-run")).toHaveLength(1);
		expect(keys.filter(key => key === "test:scripts/release-evidence.test.ts")).toHaveLength(1);
		expect(tasks.find(task => task.key === "test:scripts/release-evidence.test.ts")?.command).toEqual(["bun", "test", "scripts/release-evidence.test.ts"]);
	});

	test("tooling-script root-check marks the bounded check as a native consumer", async () => {
		const tasks = await planTasks(["scripts/unmapped-tool.ts"], [codingAgent]);
		const keys = tasks.map(task => task.key);
		expect(keys).toContain("root-check");
		expect(keys.filter(key => key === "native-linux-x64" || key === "native-build")).toEqual([]);

		const rootCheck = ((await describeTasks(tasks))).find(entry => entry.key === "root-check");
		expect(rootCheck).toMatchObject({ command: ["bun", "run", "ci:check:full"], native: true, nativeBuild: false });
	});

	test("push mode selects the SDK package smoke for internal client changes", async () => {
		const tasks = await planTasks(["packages/coding-agent/src/sdk/client/client.ts"], [codingAgent]);
		const keys = tasks.map(task => task.key);
		expect(keys.filter(key => key === "sdk-package-smoke")).toHaveLength(1);
		expect(tasks.find(task => task.key === "sdk-package-smoke")?.command).toEqual([
			"bun",
			"packages/coding-agent/scripts/build-sdk-package-smoke.ts",
		]);
		expect(((await describeTasks(tasks))).find(task => task.key === "sdk-package-smoke")?.native).toBe(true);
		expect(keys.filter(key => key === "native-linux-x64")).toHaveLength(1);
	});

	test("full-workspace changes partition root tests into matrix shards", async () => {
		const tasks = await planTasks(["tsconfig.json"], [codingAgent]);
		const keys = tasks.map(task => task.key);

		expect(keys).toContain("root-check");
		expect(keys).toContain("root-test:release");
		expect(keys).not.toContain("root-test");
		expect(tasks.filter(task => task.key.startsWith("test:@gajae-code/coding-agent:shard-")).map(task => task.key)).toEqual([
			"test:@gajae-code/coding-agent:shard-1-of-8",
			"test:@gajae-code/coding-agent:shard-2-of-8",
			"test:@gajae-code/coding-agent:shard-3-of-8",
			"test:@gajae-code/coding-agent:shard-4-of-8",
			"test:@gajae-code/coding-agent:shard-5-of-8",
			"test:@gajae-code/coding-agent:shard-6-of-8",
			"test:@gajae-code/coding-agent:shard-7-of-8",
			"test:@gajae-code/coding-agent:shard-8-of-8",
		]);
	});
});

describe("normalizeChangedPaths", () => {
	test("normalizes, deduplicates, and orders safe repository-relative paths", async () => {
		expect(normalizeChangedPaths(["packages\\stats/src/index.ts", "./packages/stats/src/index.ts"])).toEqual(["packages/stats/src/index.ts"]);
	});

	test("rejects absolute and escaping paths", async () => {
		for (const unsafe of ["/etc/passwd", "../package.json", "packages/../package.json", "C:/workspace/package.json"]) {
			expect(() => normalizeChangedPaths([unsafe])).toThrow("affected-path-invalid");
		}
	});

	test("rejects newline/control characters and the GITHUB_OUTPUT delimiter", async () => {
		for (const unsafe of ["bad\nname", "bad\rname", "bad\tname", "__GJC_PATHS_EOF__"]) {
			expect(() => normalizeChangedPaths([unsafe])).toThrow("affected-path-invalid");
		}
	});
});

describe("changed path diff semantics", () => {
	test("planner diff disables rename detection to match the state-gate producer", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "ci-dev-affected.ts")).text();
		expect(source).toContain("git diff --name-only -z --no-renames");
	});
});

describe("build inventory validation", () => {
	test("rejects unknown fields and duplicate Cargo names without the typed emergency", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "ci-dev-inventory-"));
		try {
			const source = JSON.parse(await Bun.file(path.join(import.meta.dir, "ci-dev-affected-build-inventory.json")).text()) as {
				schemaVersion: number;
				typescript: Array<Record<string, unknown>>;
				cargo: Array<Record<string, unknown>>;
				emergency: Record<string, unknown>;
			};
			const unknownPath = path.join(root, "unknown.json");
			await Bun.write(unknownPath, JSON.stringify({ ...source, unexpected: true }));
			await expect(loadBuildInventory(unknownPath)).rejects.toThrow("unexpected build inventory field");

			const duplicatePath = path.join(root, "duplicate.json");
			const duplicateCargo = source.cargo.map((unit, index) => index === 1 ? { ...unit, name: source.cargo[0]?.name } : unit);
			await Bun.write(duplicatePath, JSON.stringify({ ...source, cargo: duplicateCargo, emergency: {} }));
			await expect(loadBuildInventory(duplicatePath)).rejects.toThrow("duplicate Cargo names require workspace emergency");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("workspace dependent closure", () => {
	const leaf: WorkspacePackage = { name: "leaf", dir: "packages/leaf", manifest: { name: "leaf", dependencies: { top: "workspace:*" } } };
	const middle: WorkspacePackage = { name: "middle", dir: "packages/middle", manifest: { name: "middle", dependencies: { leaf: "workspace:*" } } };
	const top: WorkspacePackage = { name: "top", dir: "packages/top", manifest: { name: "top", dependencies: { middle: "workspace:*" } } };
	const graph = [leaf, middle, top];

	test("selects direct and transitive dependents through a cycle without duplicates", async () => {
		expect(expandWithDependents([leaf], graph).map(unit => unit.name)).toEqual(["leaf", "middle", "top"]);
		expect(expandWithDependents([middle], graph).map(unit => unit.name)).toEqual(["leaf", "middle", "top"]);
	});
});

describe("Cargo workspace ambiguity", () => {
	const first: CargoInventoryUnit = { id: "first", name: "duplicate", manifestPath: "crates/first/Cargo.toml", supported: true, nativeAddonSource: false };
	const second: CargoInventoryUnit = { id: "second", name: "duplicate", manifestPath: "crates/second/Cargo.toml", supported: true, nativeAddonSource: false };
	const unique: CargoInventoryUnit = { id: "unique", name: "unique", manifestPath: "crates/unique/Cargo.toml", supported: true, nativeAddonSource: false };
	const supported = [first, second, unique];

	test("uses the workspace emergency when any selected name is globally duplicated", async () => {
		expect(requiresCargoWorkspaceEmergency([first], supported)).toBe(true);
		expect(requiresCargoWorkspaceEmergency([first, second], supported)).toBe(true);
		expect(requiresCargoWorkspaceEmergency([unique], supported)).toBe(false);
	});
});

describe("planFullTasks — Main CI full mode (issue: shard main CI)", () => {
	const fullModePackages: WorkspacePackage[] = [
		{
			name: "@gajae-code/coding-agent",
			dir: "packages/coding-agent",
			manifest: { name: "@gajae-code/coding-agent", scripts: { test: "true" } },
		},
		{
			name: "@gajae-code/example",
			dir: "packages/example",
			manifest: { name: "@gajae-code/example", scripts: { check: "true", test: "true" } },
		},
	];

	function withEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
		const previous = new Map<string, string | undefined>();
		for (const [key, value] of Object.entries(env)) {
			previous.set(key, process.env[key]);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			return run();
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	test("default env emits the complete task union and omits root-check", async () => {
		const tasks = withEnv(
			{ CI_CODING_AGENT_TEST_SHARDS: undefined, CI_RUST_TEST_PARTITIONS: undefined },
			() => planFullTasks(fullModePackages),
		);
		const keys = tasks.map(task => task.key);
		// root-check is covered by the dedicated native-free `check` job.
		expect(keys).not.toContain("root-check");
		expect(keys).toContain("native-linux-x64");
		expect(keys).toContain("root-test:release");
		expect(keys).toContain("rust-check");
		expect(keys).toContain("cli-smoke");
		expect(keys).toContain("runtime-check");
		expect(keys).toContain("test:@gajae-code/example");
		// Default coding-agent shard count stays 8 (dev parity).
		expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-")).length).toBe(8);
		expect(keys).toContain("test:@gajae-code/coding-agent:shard-1-of-8");
		expect(keys).toContain("test:@gajae-code/coding-agent:sdk-production-host-isolated");
		const entries = await describeTasks(tasks);
		const cargoTask = entries.find(
			entry => entry.key === "test:packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts",
		);
		expect(cargoTask).toMatchObject({
			command: ["bun", "test", "packages/coding-agent/test/tools/bash-master-owner-session-id.test.ts"],
			rust: true,
		});
		const codingAgentShards = entries.filter(entry => entry.key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(codingAgentShards.every(entry => !entry.rust)).toBe(true);
		// Default rust-test stays a single unpartitioned task.
		expect(keys).toContain("rust-test");
		expect(keys.some(key => key.startsWith("rust-test:partition-"))).toBe(false);
	});

	test("no full-mode task uses the false-green standalone `bun --cwd` form (issue #622)", async () => {
		const tasks = withEnv({ CI_CODING_AGENT_TEST_SHARDS: "16", CI_RUST_TEST_PARTITIONS: "4" }, () =>
			planFullTasks(fullModePackages),
		);
		for (const task of tasks) {
			expect(task.command.some(arg => arg.startsWith("--cwd"))).toBe(false);
		}
		const runtimeCheck = tasks.find(task => task.key === "runtime-check");
		expect(runtimeCheck?.command).toEqual(["bun", "run", "check:runtime"]);
		expect(runtimeCheck?.cwd).toBe(resolvePackageCwd("packages/coding-agent"));
		const isolatedSdkHost = tasks.find(
			task => task.key === "test:@gajae-code/coding-agent:sdk-production-host-isolated",
		);
		expect(isolatedSdkHost?.command).toEqual(["bun", "../../scripts/run-sdk-production-host-isolated.ts"]);
		expect(isolatedSdkHost?.cwd).toBe(resolvePackageCwd("packages/coding-agent"));
	});

	test("CI_CODING_AGENT_TEST_SHARDS overrides the coding-agent shard count", async () => {
		const keys = withEnv({ CI_CODING_AGENT_TEST_SHARDS: "16" }, () =>
			planFullTasks(fullModePackages).map(task => task.key),
		);
		const shards = keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-"));
		expect(shards.length).toBe(16);
		expect(shards).toContain("test:@gajae-code/coding-agent:shard-1-of-16");
		expect(shards).toContain("test:@gajae-code/coding-agent:shard-16-of-16");
	});

	test("CI_RUST_TEST_PARTITIONS splits rust-test into nextest partitions", async () => {
		const tasks = withEnv({ CI_RUST_TEST_PARTITIONS: "4" }, () => planFullTasks(fullModePackages));
		const partitions = tasks.filter(task => task.key.startsWith("rust-test:partition-"));
		expect(partitions.length).toBe(4);
		expect(tasks.some(task => task.key === "rust-test")).toBe(false);
		expect(partitions[0]?.command).toEqual(["bun", "scripts/run-rs-task.ts", "test:rs", "count:1/4"]);
		expect(partitions[3]?.command).toEqual(["bun", "scripts/run-rs-task.ts", "test:rs", "count:4/4"]);
		const described = await describeTasks(partitions);
		for (const entry of described) {
			expect(entry.rust).toBe(true);
			expect(entry.nextest).toBe(true);
			expect(entry.native).toBe(false);
		}
	});

	test("invalid env values fall back to safe defaults", async () => {
		const keys = withEnv(
			{ CI_CODING_AGENT_TEST_SHARDS: "0", CI_RUST_TEST_PARTITIONS: "abc" },
			() => planFullTasks(fullModePackages).map(task => task.key),
		);
		expect(keys.filter(key => key.startsWith("test:@gajae-code/coding-agent:shard-")).length).toBe(8);
		expect(keys).toContain("rust-test");
		expect(keys.some(key => key.startsWith("rust-test:partition-"))).toBe(false);
	});

	test("the native build task is the only nativeBuild entry and runtime consumers download it", async () => {
		const entries = await withEnv({ CI_CODING_AGENT_TEST_SHARDS: "16", CI_RUST_TEST_PARTITIONS: "4" }, () =>
			describeTasks(planFullTasks(fullModePackages)),
		);
		expect(entries.filter(entry => entry.nativeBuild).map(entry => entry.key)).toEqual(["native-linux-x64"]);
		expect(entries.find(entry => entry.key === "cli-smoke")?.native).toBe(true);
		expect(entries.find(entry => entry.key === "runtime-check")?.native).toBe(true);
		expect(entries.find(entry => entry.key === "test:@gajae-code/coding-agent:shard-1-of-16")?.native).toBe(true);
	});
});

/**
 * #5583/#5623 review round 4: `schemas/*.json` is generated from
 * `settings-schema.ts`, and the `--check` gate that catches drift between them
 * lives only inside `ci:check:full`. Neither planner selected that for a change
 * confined to those two files, so a settings change could ship with a stale
 * generated schema and a green affected run.
 */
describe("generated JSON schema sync selection", () => {
	const codingAgent: WorkspacePackage = {
		name: "@gajae-code/coding-agent",
		dir: "packages/coding-agent",
		manifest: { name: "@gajae-code/coding-agent", scripts: { check: "biome check .", test: "bun test" } },
	};
	const schemaPackages = [codingAgent];
	const SETTINGS_SCHEMA = "packages/coding-agent/src/config/settings-schema.ts";
	const CHECK_SCHEMAS = ["bun", "run", "check:schemas"];

	async function plans(paths: readonly string[]) {
		return [await planTasks(paths, schemaPackages), await planTargetedTasks(paths, schemaPackages, [])];
	}

	test("isSchemaContractPath matches both sides of the generated contract", async () => {
		expect(isSchemaContractPath("schemas/config.schema.json")).toBe(true);
		expect(isSchemaContractPath(SETTINGS_SCHEMA)).toBe(true);
		expect(isSchemaContractPath("packages/coding-agent/src/config/settings.ts")).toBe(false);
		expect(isSchemaContractPath("packages/coding-agent/schemas/other.json")).toBe(false);
	});

	test("changing the generated schema alone selects the sync check in both planners", async () => {
		for (const tasks of await plans(["schemas/config.schema.json"])) {
			const task = tasks.find(candidate => candidate.key === "check-schemas");
			expect(task).toBeDefined();
			expect(task?.command).toEqual(CHECK_SCHEMAS);
			expect(task?.cwd).toBeUndefined();
			const described = (await describeTasks(tasks)).find(entry => entry.key === "check-schemas");
			expect(described?.native).toBe(true);
		}
		const targeted = await planTargetedTasks(["schemas/config.schema.json"], schemaPackages, []);
		expect(targeted.some(candidate => candidate.key === "native-linux-x64")).toBe(true);
	});

	test("changing the settings schema alone selects the sync check in both planners", async () => {
		for (const tasks of await plans([SETTINGS_SCHEMA])) {
			expect(tasks.find(candidate => candidate.key === "check-schemas")?.command).toEqual(CHECK_SCHEMAS);
		}
		const targeted = await planTargetedTasks([SETTINGS_SCHEMA], schemaPackages, []);
		expect(targeted.some(candidate => candidate.key === "native-linux-x64")).toBe(true);
	});

	test("an unrelated path never selects the sync check", async () => {
		for (const tasks of await plans(["packages/coding-agent/src/edit/foo.ts"])) {
			expect(tasks.map(task => task.key)).not.toContain("check-schemas");
		}
	});

	test("the sync check is a single planned task, so it flows into the normal shard aggregate", async () => {
		for (const tasks of await plans(["schemas/config.schema.json", SETTINGS_SCHEMA])) {
			expect(tasks.filter(task => task.key === "check-schemas")).toHaveLength(1);
			const entry = (await describeTasks(tasks)).find(entry => entry.key === "check-schemas");
			expect(entry).toBeDefined();
			expect(entry?.native).toBe(true);
		}
	});
});
