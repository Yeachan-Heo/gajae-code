import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { registerOwnedDeletionRoot } from "../safe-cleanup";

// Runs the installer's real publish and recovery functions under Windows PowerShell 5.1.
// On NTFS a running gjc.exe cannot be deleted but can be renamed, so publishing must be a rename
// swap that keeps the old binary until the new one is verified, and every failure path must leave
// either a working gjc.exe or a printed path to the preserved one.
const installPs1Path = path.join(import.meta.dir, "..", "install.ps1");
const powershell = process.platform === "win32" ? Bun.which("powershell.exe") : null;
const roots: Array<{ root: string; forget: () => void }> = [];

afterEach(async () => {
	for (const { root, forget } of roots.splice(0)) {
		try {
			await fs.rm(root, { recursive: true, force: true });
		} finally {
			forget();
		}
	}
});

async function makeDir(): Promise<string> {
	const root = path.join(os.tmpdir(), `gjc-install-publish-${crypto.randomUUID()}`);
	const forget = registerOwnedDeletionRoot(root);
	try {
		await fs.mkdir(root, { mode: 0o700 });
	} catch (error) {
		forget();
		throw error;
	}
	roots.push({ root, forget });
	return root;
}

function prelude(installDir: string): string {
	return [
		`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
		"foreach ($name in 'Move-InstallFile', 'Restore-PreviousBinary', 'Remove-OwnedFile', 'Publish-Binary') {",
		"  $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)",
		"  Invoke-Expression $fn.Extent.Text",
		"}",
		`$InstallDir = '${installDir}'`,
		`$out = Join-Path $InstallDir 'gjc.exe'`,
		`$download = Join-Path $InstallDir '.gjc.download.test'`,
		`$backup = Join-Path $InstallDir '.gjc.bak.test'`,
		`$rejected = Join-Path $InstallDir '.gjc.rejected.test'`,
	].join("\n");
}

async function runPowershell(
	script: string,
	env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn([powershell as string, "-NoProfile", "-NonInteractive", "-Command", script], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...env },
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

function stoppedTelegramState(overrides: Record<string, unknown> = {}) {
	return {
		pid: 4242,
		incarnation: "linux:123456",
		ownerId: "owner-a",
		acquisitionId: "owner-a",
		ownershipPhase: "ready",
		tokenFingerprint: "fingerprint",
		chatId: "42",
		startedAt: 1_000,
		heartbeatAt: 1_500,
		stoppedAt: 2_000,
		stopCause: "stop",
		version: 1,
		generation: 248,
		servingEpoch: 88,
		...overrides,
	};
}

function stoppedChatState(kind: "discord" | "slack", overrides: Record<string, unknown> = {}) {
	return {
		version: 1,
		kind,
		pid: 4242,
		ownerId: "owner-a",
		identity: "old-identity",
		incarnation: "linux:123456",
		startedAt: 1_000,
		heartbeatAt: 1_500,
		transportHealthy: false,
		generation: kind === "discord" ? 97 : 104,
		stoppedAt: 2_000,
		...overrides,
	};
}

function legacyStopFunctionsScript(): string {
	return [
		`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
		"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-DaemonOwnerStateAbsent' }, $true); Invoke-Expression $fn.Extent.Text",
		"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopResultsRetired' }, $true); Invoke-Expression $fn.Extent.Text",
		"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopOnlyUnconfigured' }, $true); Invoke-Expression $fn.Extent.Text",
		"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopSuccess' }, $true); Invoke-Expression $fn.Extent.Text",
		"function Get-RecoveryAgentDir { return $env:GJC_TEST_AGENT_DIR }",
	].join("\n");
}

function legacyStopCheckScript(mode = "legacy"): string {
	return [
		legacyStopFunctionsScript(),
		"$json = Get-Content -Raw $env:GJC_TEST_STOP_JSON",
		`if ('${mode}' -eq 'success') {`,
		"  if (Test-LegacyDaemonStopSuccess -StopOutput $json) { 'ACCEPT' } else { 'REJECT' }",
		"} else {",
		"  if (Test-LegacyDaemonStopOnlyUnconfigured -StopOutput $json) { 'ACCEPT' } else { 'REJECT' }",
		"}",
	].join("\n");
}

const publishAndReport = [
	"$report = & {",
	"  try { Publish-Binary -SourcePath $download -TargetPath $out -BackupPath $backup -RejectedPath $rejected -ExpectedVersion '1.2.3'; 'PUBLISHED' }",
	"  catch { 'ERROR: ' + $_.Exception.Message }",
	// Out-String wraps at the host width by default, which splits long temp paths mid-word.
	"} 3>&1 | Out-String -Width 4096",
].join("\n");

describe.skipIf(!powershell)("install.ps1 binary publish", () => {
	test("replaces a gjc.exe that is running", async () => {
		const installDir = await makeDir();
		const exePath = path.join(installDir, "gjc.exe");
		await fs.copyFile(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), exePath);
		const running = Bun.spawn([exePath, "-n", "120", "127.0.0.1"], { stdout: "ignore", stderr: "ignore" });
		try {
			await Bun.sleep(500);
			expect(running.exitCode).toBeNull();
			await Bun.write(path.join(installDir, ".gjc.download.test"), "new-binary");

			const result = await runPowershell(
				`${prelude(installDir)}\nfunction Assert-InstalledBinary { param($ExePath, $ExpectedVersion) }\n${publishAndReport}\n$report`,
			);
			expect(result.stdout).toContain("PUBLISHED");
			expect(await Bun.file(exePath).text()).toBe("new-binary");
			expect(await fs.exists(path.join(installDir, ".gjc.download.test"))).toBe(false);
			expect(await fs.exists(path.join(installDir, ".gjc.rejected.test"))).toBe(false);
			// The running image cannot be deleted, so the old binary is left behind; its path must be printed
			// because the installer never deletes files by name pattern.
			const backupPath = path.join(installDir, ".gjc.bak.test");
			expect(await fs.exists(backupPath)).toBe(true);
			expect(result.stdout).toContain(`kept at ${backupPath}`);
		} finally {
			running.kill("SIGKILL");
			await running.exited;
		}
	}, 60_000);

	test("failed source install recovery skips opt-out-blind runtimes and restores aware runtimes", async () => {
		const preludeFn = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-FailedSourceInstallRecovery' }, $true)",
			"Invoke-Expression $fn.Extent.Text",
			"function Resolve-InstalledGjc { param([switch]$AllowBun) return 'C:\\fake\\gjc.exe' }",
			"function Invoke-PostInstallRecovery { param($ExePath, $ExpectedVersion, [switch]$RestoredPrevious) Add-Content -LiteralPath $env:GJC_TEST_RECOVERY_LOG -Value \"$ExePath|$ExpectedVersion|$RestoredPrevious\" }",
		].join("\n");
		const scriptFor = (aware: boolean) =>
			[
				preludeFn,
				`function Test-OptOutAwareRuntime { param($ExePath) return $${aware ? "true" : "false"} }`,
				"try { Invoke-FailedSourceInstallRecovery 'Failed to install source' } catch { Write-Output ('ERROR: ' + $_.Exception.Message) }",
			].join("\n");
		const blindDir = await makeDir();
		const blindLog = path.join(blindDir, "recovery.log");
		const blind = await runPowershell(scriptFor(false), { GJC_TEST_RECOVERY_LOG: blindLog });
		expect(blind.stdout).toContain("ERROR: Failed to install source");
		expect(await fs.exists(blindLog)).toBe(false);

		const awareDir = await makeDir();
		const awareLog = path.join(awareDir, "recovery.log");
		const aware = await runPowershell(scriptFor(true), { GJC_TEST_RECOVERY_LOG: awareLog });
		expect(aware.stdout).toContain("ERROR: Failed to install source");
		expect((await Bun.file(awareLog).text()).trim()).toBe("C:\\fake\\gjc.exe|source|True");
	}, 60_000);

	test("a failed verification restores the previous binary and leaves no backup", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");

		const result = await runPowershell(
			`${prelude(installDir)}\nfunction Assert-InstalledBinary { param($ExePath, $ExpectedVersion) throw 'smoke failed' }\n${publishAndReport}\n$report`,
		);
		expect(result.stdout).toContain("ERROR: Verification failed; existing install was preserved if one existed. smoke failed");
		expect(await Bun.file(path.join(installDir, "gjc.exe")).text()).toBe("old-binary");
		expect(await fs.readdir(installDir)).toEqual(["gjc.exe"]);
	}, 60_000);

	test("a failed verification restores the previous binary and recovers with the restored runtime", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");
		const recoveryLog = path.join(installDir, "recovery.log");

		const result = await runPowershell(
			[
				prelude(installDir),
				"function Assert-InstalledBinary { param($ExePath, $ExpectedVersion) throw 'smoke failed' }",
				"$report = & {",
				"  try { Publish-Binary -SourcePath $download -TargetPath $out -BackupPath $backup -RejectedPath $rejected -ExpectedVersion '1.2.3' -RecoverRestoredRuntime { param($RestoredPath) Set-Content -LiteralPath $env:GJC_TEST_RECOVERY_LOG -Value $RestoredPath }; 'PUBLISHED' }",
				"  catch { 'ERROR: ' + $_.Exception.Message }",
				"} 3>&1 | Out-String -Width 4096",
				"$report",
			].join("\n"),
			{ GJC_TEST_RECOVERY_LOG: recoveryLog },
		);
		expect(result.stdout).toContain("ERROR: Verification failed");
		expect(await Bun.file(path.join(installDir, "gjc.exe")).text()).toBe("old-binary");
		expect((await Bun.file(recoveryLog).text()).trim()).toBe(path.join(installDir, "gjc.exe"));
	}, 60_000);

	test("a failed move of the new binary recovers with the restored runtime", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");
		const recoveryLog = path.join(installDir, "recovery.log");

		const result = await runPowershell(
			[
				prelude(installDir),
				"function Assert-InstalledBinary { param($ExePath, $ExpectedVersion) }",
				"$report = & {",
				"  try { Publish-Binary -SourcePath $download -TargetPath $out -BackupPath $backup -RejectedPath $rejected -ExpectedVersion '1.2.3' -RecoverRestoredRuntime { param($RestoredPath) Set-Content -LiteralPath $env:GJC_TEST_RECOVERY_LOG -Value $RestoredPath }; 'PUBLISHED' }",
				"  catch { 'ERROR: ' + $_.Exception.Message }",
				"} 3>&1 | Out-String -Width 4096",
				"$report",
			].join("\n"),
			{ GJC_TEST_RECOVERY_LOG: recoveryLog },
		);
		expect(result.stdout).toContain("ERROR: Failed to publish the downloaded binary.");
		expect(await Bun.file(path.join(installDir, "gjc.exe")).text()).toBe("old-binary");
		expect((await Bun.file(recoveryLog).text()).trim()).toBe(path.join(installDir, "gjc.exe"));
	}, 60_000);

	test("a failed restored-runtime recovery is reported alongside the original failure", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");

		const result = await runPowershell(
			[
				prelude(installDir),
				"function Assert-InstalledBinary { param($ExePath, $ExpectedVersion) throw 'smoke failed' }",
				"$report = & {",
				"  try { Publish-Binary -SourcePath $download -TargetPath $out -BackupPath $backup -RejectedPath $rejected -ExpectedVersion '1.2.3' -RecoverRestoredRuntime { param($RestoredPath) throw 'restored recovery failed' }; 'PUBLISHED' }",
				"  catch { 'ERROR: ' + $_.Exception.Message }",
				"} 3>&1 | Out-String -Width 4096",
				"$report",
			].join("\n"),
		);
		expect(result.stdout).toContain("Verification failed");
		expect(result.stdout).toContain("Post-update daemon recovery failed after restoring the previous binary");
		expect(result.stdout).toContain("restored recovery failed");
		expect(await Bun.file(path.join(installDir, "gjc.exe")).text()).toBe("old-binary");
	}, 60_000);

	test("a failed move of the new binary restores the previous one", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");

		const result = await runPowershell(
			`${prelude(installDir)}\nfunction Assert-InstalledBinary { param($ExePath, $ExpectedVersion) }\n${publishAndReport}\n$report`,
		);
		expect(result.stdout).toContain("ERROR: Failed to publish the downloaded binary.");
		expect(await Bun.file(path.join(installDir, "gjc.exe")).text()).toBe("old-binary");
		expect(await fs.readdir(installDir)).toEqual(["gjc.exe"]);
	}, 60_000);

	test("a failed restore keeps the backup, prints its path, and reports the original error", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, "gjc.exe"), "old-binary");
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");

		// Holding the new binary open with no sharing blocks both the rename-aside and the delete,
		// so the previous binary cannot be put back.
		const result = await runPowershell(
			[
				prelude(installDir),
				"function Assert-InstalledBinary { param($ExePath, $ExpectedVersion) $script:held = New-Object System.IO.FileStream($ExePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None); throw 'smoke failed' }",
				publishAndReport,
				"$script:held.Dispose()",
				"$report",
			].join("\n"),
		);
		expect(result.stdout).toContain("ERROR: Verification failed; existing install was preserved if one existed. smoke failed");
		expect(result.stdout).toContain(`preserved at ${path.join(installDir, ".gjc.bak.test")}`);
		expect(await Bun.file(path.join(installDir, ".gjc.bak.test")).text()).toBe("old-binary");
	}, 60_000);

	test("a first install whose rejected binary cannot be retired says it is still at gjc.exe", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");

		// Holding the published binary open with no sharing blocks both the rename and the delete.
		const result = await runPowershell(
			[
				prelude(installDir),
				"function Assert-InstalledBinary { param($ExePath, $ExpectedVersion) $script:held = New-Object System.IO.FileStream($ExePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None); throw 'smoke failed' }",
				publishAndReport,
				"$script:held.Dispose()",
				"$report",
			].join("\n"),
		);
		expect(result.stdout).toContain("ERROR: Verification failed");
		expect(result.stdout).toContain(`The binary that failed verification is still at ${path.join(installDir, "gjc.exe")}`);
	}, 60_000);

	test("a first install with a failed verification leaves nothing behind", async () => {
		const installDir = await makeDir();
		await Bun.write(path.join(installDir, ".gjc.download.test"), "bad-binary");

		const result = await runPowershell(
			`${prelude(installDir)}\nfunction Assert-InstalledBinary { param($ExePath, $ExpectedVersion) throw 'smoke failed' }\n${publishAndReport}\n$report`,
		);
		expect(result.stdout).toContain("ERROR: Verification failed");
		expect(await fs.readdir(installDir)).toEqual([]);
	}, 60_000);

	test("a failed pre-publish retirement recovers the existing runtime", async () => {
		const installDir = await makeDir();
		const installedPath = path.join(installDir, "gjc.exe");
		await Bun.write(installedPath, "old-binary");
		const recoveryLog = path.join(installDir, "recovery.log");
		const script = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PrePublishRetirementWithRecovery' }, $true)",
			"Invoke-Expression $fn.Extent.Text",
			"function Invoke-PrePublishRetirement { param($ExePath, $InstalledPath) throw 'Pre-publish daemon retirement failed after stopping telegram' }",
			"function Resolve-PrePublishRecoveryRuntime { param([string]$InstalledPath) if ($InstalledPath -and (Test-Path -LiteralPath $InstalledPath)) { return $InstalledPath } if ($env:GJC_TEST_RESOLVED_RECOVERY) { return $env:GJC_TEST_RESOLVED_RECOVERY } return $null }",
			"function Invoke-PostInstallRecovery { param($ExePath, $ExpectedVersion, [switch]$RestoredPrevious) Add-Content -LiteralPath $env:GJC_TEST_RECOVERY_LOG -Value \"$ExePath|$ExpectedVersion|$RestoredPrevious\" }",
			`try { Invoke-PrePublishRetirementWithRecovery -ExePath 'C:\\fake\\candidate.exe' -InstalledPath '${installedPath}' -ExpectedVersion '9.9.9'; 'OK' } catch { 'ERROR: ' + $_.Exception.Message }`,
		].join("\n");
		const result = await runPowershell(script, { GJC_TEST_RECOVERY_LOG: recoveryLog });
		expect(result.stdout).toContain("ERROR: Pre-publish daemon retirement failed after stopping telegram");
		expect((await Bun.file(recoveryLog).text()).trim()).toBe(`${installedPath}|9.9.9|True`);
	}, 60_000);

	test("a failed pre-publish retirement recovers a resolved runtime when the destination is absent", async () => {
		const installDir = await makeDir();
		const missingPath = path.join(installDir, "gjc.exe");
		const recoveryLog = path.join(installDir, "recovery.log");
		const script = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PrePublishRetirementWithRecovery' }, $true)",
			"Invoke-Expression $fn.Extent.Text",
			"function Invoke-PrePublishRetirement { param($ExePath, $InstalledPath) throw 'Pre-publish daemon retirement failed after stopping telegram' }",
			"function Resolve-PrePublishRecoveryRuntime { param([string]$InstalledPath) if ($InstalledPath -and (Test-Path -LiteralPath $InstalledPath)) { return $InstalledPath } if ($env:GJC_TEST_RESOLVED_RECOVERY) { return $env:GJC_TEST_RESOLVED_RECOVERY } return $null }",
			"function Invoke-PostInstallRecovery { param($ExePath, $ExpectedVersion, [switch]$RestoredPrevious) Add-Content -LiteralPath $env:GJC_TEST_RECOVERY_LOG -Value \"$ExePath|$ExpectedVersion|$RestoredPrevious\" }",
			`try { Invoke-PrePublishRetirementWithRecovery -ExePath 'C:\\fake\\candidate.exe' -InstalledPath '${missingPath}' -ExpectedVersion '9.9.9'; 'OK' } catch { 'ERROR: ' + $_.Exception.Message }`,
		].join("\n");
		const result = await runPowershell(script, {
			GJC_TEST_RECOVERY_LOG: recoveryLog,
			GJC_TEST_RESOLVED_RECOVERY: "C:\\fake\\resolved.exe",
		});
		expect(result.stdout).toContain("ERROR: Pre-publish daemon retirement failed after stopping telegram");
		expect((await Bun.file(recoveryLog).text()).trim()).toBe("C:\\fake\\resolved.exe|9.9.9|True");
	}, 60_000);

	test("legacy pre-publish stop accepts only structured unconfigured-provider failures", async () => {
		const dir = await makeDir();
		const agentDir = path.join(dir, "agent");
		const script = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-DaemonOwnerStateAbsent' }, $true); Invoke-Expression $fn.Extent.Text",
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopResultsRetired' }, $true); Invoke-Expression $fn.Extent.Text",
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopOnlyUnconfigured' }, $true); Invoke-Expression $fn.Extent.Text",
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyDaemonStopSuccess' }, $true); Invoke-Expression $fn.Extent.Text",
			"function Get-RecoveryAgentDir { return $env:GJC_TEST_AGENT_DIR }",
			"$json = Get-Content -Raw $env:GJC_TEST_STOP_JSON",
			"if ($env:GJC_TEST_STOP_MODE -eq 'success') {",
			"  if (Test-LegacyDaemonStopSuccess -StopOutput $json) { 'ACCEPT' } else { 'REJECT' }",
			"} else {",
			"  if (Test-LegacyDaemonStopOnlyUnconfigured -StopOutput $json) { 'ACCEPT' } else { 'REJECT' }",
			"}",
		].join("\n");
		const runtime = {
			mode: "compiled",
			execPath: "C:\\Program Files\\gjc\\gjc.exe",
			reloadPicksUpSourceEdits: false,
		};
		const status = (kind: string, configured: boolean, health: string) => ({
			kind,
			configured,
			health,
			runtime,
		});
		const result = (kind: string, ok: boolean, before: object, after: object) => ({
			kind,
			action: "stop",
			ok,
			before,
			after,
		});
		const envelope = (partialResults: object[], errorCode = "daemon_mixed") => ({
			schema: "gjc.command-error",
			version: 1,
			ok: false,
			command: ["daemon", "stop"],
			error: {
				code: errorCode,
				category: "operation",
				message: "Some daemon targets failed. Do not repeat mutations that already succeeded.",
				retryability: "unknown",
				outcomeCertainty: "unknown",
				references: [],
				nextSteps: [],
				partialResults,
			},
			omittedOptional: [],
			complete: true,
			evidence: { status: "inline" },
			continuation: null,
		});
		const unconfiguredResults = [
			result("telegram", false, status("telegram", false, "not_configured"), status("telegram", false, "not_configured")),
			result("discord", false, status("discord", false, "not_configured"), status("discord", false, "not_configured")),
			result("slack", false, status("slack", false, "not_configured"), status("slack", false, "not_configured")),
		];
		const unconfiguredJson = path.join(dir, "unconfigured.json");
		await Bun.write(unconfiguredJson, JSON.stringify(envelope(unconfiguredResults)));
		const unconfigured = await runPowershell(script, { GJC_TEST_STOP_JSON: unconfiguredJson, GJC_TEST_AGENT_DIR: agentDir });
		expect(unconfigured.stdout).toContain("ACCEPT");

		const configuredJson = path.join(dir, "configured.json");
		await Bun.write(
			configuredJson,
			JSON.stringify(
				envelope([
					result("telegram", false, status("telegram", false, "not_configured"), status("telegram", false, "not_configured")),
					result("discord", false, status("discord", true, "running"), status("discord", true, "running")),
					result("slack", false, status("slack", false, "not_configured"), status("slack", false, "not_configured")),
				]),
			),
		);
		const configured = await runPowershell(script, { GJC_TEST_STOP_JSON: configuredJson, GJC_TEST_AGENT_DIR: agentDir });
		expect(configured.stdout).toContain("REJECT");

		const missingJson = path.join(dir, "missing.json");
		await Bun.write(missingJson, JSON.stringify(envelope(unconfiguredResults.slice(0, 2))));
		const missing = await runPowershell(script, { GJC_TEST_STOP_JSON: missingJson, GJC_TEST_AGENT_DIR: agentDir });
		expect(missing.stdout).toContain("REJECT");

		const unknownCodeJson = path.join(dir, "unknown-code.json");
		await Bun.write(unknownCodeJson, JSON.stringify(envelope(unconfiguredResults, "operation_failed")));
		const unknownCode = await runPowershell(script, { GJC_TEST_STOP_JSON: unknownCodeJson, GJC_TEST_AGENT_DIR: agentDir });
		expect(unknownCode.stdout).toContain("REJECT");

		const ownersDir = path.join(agentDir, "notifications", "telegram-daemon-owners");
		await fs.mkdir(ownersDir, { recursive: true });
		await Bun.write(path.join(ownersDir, "old-owner.json"), "{}");
		const ownerMarker = await runPowershell(script, {
			GJC_TEST_STOP_JSON: unconfiguredJson,
			GJC_TEST_AGENT_DIR: agentDir,
		});
		expect(ownerMarker.stdout).toContain("REJECT");
		await fs.rm(ownersDir, { recursive: true });

		const statePath = path.join(agentDir, "sdk", "daemons", "discord", "state.json");
		await fs.mkdir(path.dirname(statePath), { recursive: true });
		await Bun.write(
			statePath,
			JSON.stringify({
				version: 1,
				kind: "discord",
				pid: process.pid,
				ownerId: "old-owner",
				identity: "old-identity",
				incarnation: "unavailable",
				startedAt: 1,
				heartbeatAt: 1,
				transportHealthy: false,
			}),
		);
		const ambiguous = await runPowershell(script, {
			GJC_TEST_STOP_JSON: unconfiguredJson,
			GJC_TEST_AGENT_DIR: agentDir,
		});
		expect(ambiguous.stdout).toContain("REJECT");

		await Bun.write(statePath, "{not-json");
		const malformed = await runPowershell(script, {
			GJC_TEST_STOP_JSON: unconfiguredJson,
			GJC_TEST_AGENT_DIR: agentDir,
		});
		expect(malformed.stdout).toContain("REJECT");

		const successResults = [
			result("telegram", true, status("telegram", true, "stopped"), status("telegram", true, "stopped")),
			result("discord", true, status("discord", false, "not_configured"), status("discord", false, "not_configured")),
			result("slack", true, status("slack", false, "not_configured"), status("slack", false, "not_configured")),
		];
		const successJson = path.join(dir, "success.json");
		await Bun.write(successJson, JSON.stringify(successResults));
		const successWithState = await runPowershell(script, {
			GJC_TEST_STOP_JSON: successJson,
			GJC_TEST_AGENT_DIR: agentDir,
			GJC_TEST_STOP_MODE: "success",
		});
		expect(successWithState.stdout).toContain("REJECT");

		const cleanAgentDir = path.join(dir, "clean-agent");
		const cleanSuccess = await runPowershell(script, {
			GJC_TEST_STOP_JSON: successJson,
			GJC_TEST_AGENT_DIR: cleanAgentDir,
			GJC_TEST_STOP_MODE: "success",
		});
		expect(cleanSuccess.stdout).toContain("ACCEPT");
	}, 60_000);

	test("legacy pre-publish stop accepts stopped tombstones and tolerates an empty owner registry", async () => {
		const dir = await makeDir();
		const agentDir = path.join(dir, "agent");
		const notificationsDir = path.join(agentDir, "notifications");
		const telegramState = path.join(notificationsDir, "telegram-daemon.state.json");
		const ownersDir = path.join(notificationsDir, "telegram-daemon-owners");
		const stopPath = path.join(dir, "unconfigured.json");
		const phase = (kind: string) => ({ kind, configured: false, health: "not_configured" });
		const result = (kind: string) => ({ kind, action: "stop", ok: false, before: phase(kind), after: phase(kind) });
		await Bun.write(
			stopPath,
			JSON.stringify({
				schema: "gjc.command-error",
				version: 1,
				ok: false,
				command: ["daemon", "stop"],
				error: {
					code: "daemon_mixed",
					category: "operation",
					message: "Some daemon targets failed.",
					partialResults: [result("telegram"), result("discord"), result("slack")],
				},
				omittedOptional: [],
				complete: true,
				evidence: { status: "inline" },
				continuation: null,
			}),
		);
		const run = () =>
			runPowershell(legacyStopCheckScript(), {
				GJC_TEST_STOP_JSON: stopPath,
				GJC_TEST_AGENT_DIR: agentDir,
			});

		await fs.mkdir(notificationsDir, { recursive: true });
		await Bun.write(telegramState, `${JSON.stringify(stoppedTelegramState(), null, 2)}\n`);
		expect((await run()).stdout).toContain("ACCEPT");

		await fs.mkdir(ownersDir, { recursive: true });
		expect((await run()).stdout).toContain("ACCEPT");

		await Bun.write(path.join(notificationsDir, "telegram-daemon.lock"), "{}\n");
		expect((await run()).stdout).toContain("REJECT");
		await fs.rm(path.join(notificationsDir, "telegram-daemon.lock"));

		await Bun.write(path.join(notificationsDir, "telegram-daemon.ownership"), "{}\n");
		expect((await run()).stdout).toContain("REJECT");
		await fs.rm(path.join(notificationsDir, "telegram-daemon.ownership"));

		await Bun.write(path.join(ownersDir, "old-owner.json"), "{}\n");
		expect((await run()).stdout).toContain("REJECT");
		await fs.rm(ownersDir, { recursive: true });

		await fs.rm(telegramState);
		await fs.mkdir(ownersDir, { recursive: true });
		expect((await run()).stdout).toContain("ACCEPT");
		await fs.rm(ownersDir, { recursive: true });

		for (const kind of ["discord", "slack"] as const) {
			const kindDir = path.join(agentDir, "sdk", "daemons", kind);
			await fs.mkdir(kindDir, { recursive: true });
			await Bun.write(path.join(kindDir, "state.json"), `${JSON.stringify(stoppedChatState(kind))}\n`);
			expect((await run()).stdout).toContain("ACCEPT");
			await Bun.write(path.join(kindDir, "owner.lock"), "{}\n");
			expect((await run()).stdout).toContain("REJECT");
			await fs.rm(kindDir, { recursive: true });
		}
	}, 60_000);

	test("legacy pre-publish stop refuses malformed or ambiguous stopped tombstones", async () => {
		const dir = await makeDir();
		const agentDir = path.join(dir, "agent");
		const notificationsDir = path.join(agentDir, "notifications");
		const telegramState = path.join(notificationsDir, "telegram-daemon.state.json");
		const ownersDir = path.join(notificationsDir, "telegram-daemon-owners");
		const stopPath = path.join(dir, "unconfigured.json");
		const phase = (kind: string) => ({ kind, configured: false, health: "not_configured" });
		const result = (kind: string) => ({ kind, action: "stop", ok: false, before: phase(kind), after: phase(kind) });
		await Bun.write(
			stopPath,
			JSON.stringify({
				schema: "gjc.command-error",
				version: 1,
				ok: false,
				command: ["daemon", "stop"],
				error: {
					code: "daemon_mixed",
					category: "operation",
					message: "Some daemon targets failed.",
					partialResults: [result("telegram"), result("discord"), result("slack")],
				},
				omittedOptional: [],
				complete: true,
				evidence: { status: "inline" },
				continuation: null,
			}),
		);
		const run = () =>
			runPowershell(legacyStopCheckScript(), {
				GJC_TEST_STOP_JSON: stopPath,
				GJC_TEST_AGENT_DIR: agentDir,
			});
		await fs.mkdir(notificationsDir, { recursive: true });

		const validJson = JSON.stringify(stoppedTelegramState(), null, 2);
		const live = { ...stoppedTelegramState() };
		delete (live as Record<string, unknown>).stoppedAt;
		const variants: Array<[string, string]> = [
			["null stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: null }))],
			["string stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: "2000" }))],
			["boolean stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: true }))],
			["object stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: { value: 2000 } }))],
			["array stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: [2000] }))],
			["negative stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: -1 }))],
			["fractional stoppedAt", JSON.stringify(stoppedTelegramState({ stoppedAt: 1.5 }))],
			[
				"nested stoppedAt only",
				JSON.stringify({ version: 1, pid: 4242, ownerId: "owner-a", nested: { stoppedAt: 2000 } }),
			],
			["missing ownerId", JSON.stringify(stoppedTelegramState({ ownerId: undefined }))],
			["live state", JSON.stringify(live)],
			["truncated JSON", validJson.slice(0, -8)],
			["trailing data", `${validJson} trailing`],
			["top-level array", JSON.stringify([stoppedTelegramState()])],
			[
				"duplicate stoppedAt",
				'{"version":1,"pid":4242,"ownerId":"owner-a","tokenFingerprint":"f","chatId":"42","startedAt":1,"heartbeatAt":1,"stoppedAt":2000,"stoppedAt":3000}',
			],
		];
		for (const [label, content] of variants) {
			await Bun.write(telegramState, content);
			expect((await run()).stdout, label).toContain("REJECT");
		}

		await Bun.write(telegramState, `${JSON.stringify(stoppedTelegramState())}\n`);
		await fs.mkdir(ownersDir, { recursive: true });
		const ownersTarget = path.join(dir, "empty-owners-target");
		await fs.mkdir(ownersTarget, { recursive: true });
		await fs.rm(ownersDir, { recursive: true });
		let ownersSymlinkOk = true;
		try {
			await fs.symlink(ownersTarget, ownersDir, "dir");
		} catch {
			ownersSymlinkOk = false;
		}
		if (ownersSymlinkOk) {
			expect((await run()).stdout).toContain("REJECT");
			await fs.rm(ownersDir, { recursive: true, force: true });
		}

		const targetPath = path.join(dir, "stopped-target.json");
		await Bun.write(targetPath, `${JSON.stringify(stoppedTelegramState())}\n`);
		await fs.rm(telegramState);
		let stateSymlinkOk = true;
		try {
			await fs.symlink(targetPath, telegramState);
		} catch {
			stateSymlinkOk = false;
		}
		if (stateSymlinkOk) {
			expect((await run()).stdout).toContain("REJECT");
			await fs.rm(telegramState, { force: true });
		}

		await fs.mkdir(telegramState, { recursive: true });
		expect((await run()).stdout).toContain("REJECT");
		await fs.rm(telegramState, { recursive: true, force: true });

		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			await Bun.write(telegramState, `${JSON.stringify(stoppedTelegramState())}\n`);
			await fs.chmod(telegramState, 0o000);
			try {
				expect((await run()).stdout).toContain("REJECT");
			} finally {
				await fs.chmod(telegramState, 0o600);
			}
		}
	}, 60_000);

	test("legacy retirement requires no installed runtime and refuses an existing one", async () => {
		const dir = await makeDir();
		const existing = path.join(dir, "gjc.exe");
		const missing = path.join(dir, "missing.exe");
		await Bun.write(existing, "old-binary");
		const helperPrelude = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-LegacyRetirementHasNoOlderRuntime' }, $true); Invoke-Expression $fn.Extent.Text",
		];
		const accepted = await runPowershell(
			[
				...helperPrelude,
				"function Resolve-InstalledGjc { param([switch]$AllowBun) return $null }",
				`"ACCEPT=" + (Test-LegacyRetirementHasNoOlderRuntime -InstalledPath '${missing}')`,
			].join("\n"),
		);
		expect(accepted.stdout).toContain("ACCEPT=True");

		const refusedDestination = await runPowershell(
			[
				...helperPrelude,
				"function Resolve-InstalledGjc { param([switch]$AllowBun) return $null }",
				`"REFUSED=" + (Test-LegacyRetirementHasNoOlderRuntime -InstalledPath '${existing}')`,
			].join("\n"),
		);
		expect(refusedDestination.stdout).toContain("REFUSED=False");

		const refusedResolved = await runPowershell(
			[
				...helperPrelude,
				"function Resolve-InstalledGjc { param([switch]$AllowBun) return 'C:\\fake\\gjc.exe' }",
				`"REFUSED=" + (Test-LegacyRetirementHasNoOlderRuntime -InstalledPath '${missing}')`,
			].join("\n"),
		);
		expect(refusedResolved.stdout).toContain("REFUSED=False");

		const fallbackRefusal = await runPowershell(
			[
				...helperPrelude,
				`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
				"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PrePublishRetirement' }, $true); Invoke-Expression $fn.Extent.Text",
				"function Test-OptOutAwareRuntime { param($ExePath) return $false }",
				"function Resolve-InstalledGjc { param([switch]$AllowBun) return $null }",
				`try { Invoke-PrePublishRetirement -ExePath 'C:\\candidate.exe' -InstalledPath '${existing}'; 'UNEXPECTED' } catch { 'ERROR: ' + $_.Exception.Message }`,
			].join("\n"),
		);
		expect(fallbackRefusal.stdout).toContain("Install the latest gjc release, which supports --retire-only.");
	}, 60_000);

	test("legacy config-name sanitizer normalizes contained names and rejects escaping ones", async () => {
		const script = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-SanitizedConfigName' }, $true); Invoke-Expression $fn.Extent.Text",
			"$backslash = Get-SanitizedConfigName -Value 'foo\\..\\bar'",
			"'BACKSLASH:' + $backslash",
			"$normalized = Get-SanitizedConfigName -Value 'foo/../bar'",
			"'NORMALIZED:' + $normalized",
			"$escape = Get-SanitizedConfigName -Value '../foo'",
			"if ($null -eq $escape -or $escape -eq '') { 'ESCAPE-REJECT' } else { 'ESCAPE-ACCEPT:' + $escape }",
			"$legacy = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-EscapingLegacyConfigName' }, $true); Invoke-Expression $legacy.Extent.Text",
			"foreach ($name in '/../cfg', '../foo', '/etc/gjc', '.gjc') { 'LEGACY:' + $name + '=' + (Get-EscapingLegacyConfigName -Value $name) + ';' }",
			"$rooted = Get-SanitizedConfigName -Value '/../cfg'",
			"if ($null -eq $rooted -or $rooted -eq '') { 'ROOTED-REJECT' } else { 'ROOTED-ACCEPT:' + $rooted }",
		].join("\n");
		const result = await runPowershell(script);
		expect(result.stdout).toContain("BACKSLASH:bar");
		expect(result.stdout).toContain("NORMALIZED:bar");
		expect(result.stdout).toContain("ESCAPE-REJECT");
		expect(result.stdout).toContain("ROOTED-REJECT");
		expect(result.stdout).toContain("LEGACY:/../cfg=/../cfg;");
		for (const name of ["../foo", "/etc/gjc", ".gjc"]) expect(result.stdout).toContain(`LEGACY:${name}=;`);
	}, 60_000);

	test("legacy config root is checked before the installed runtime retires daemons", async () => {
		const script = [
			`$ast = [System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$null)`,
			"$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PreReplaceRecovery' }, $true); Invoke-Expression $fn.Extent.Text",
			"function Resolve-InstalledGjc { param([switch]$AllowBun) return 'Invoke-FakeGjc' }",
			"function Test-OptOutAwareRuntime { param($ExePath) return $true }",
			"function Invoke-FakeGjc { Write-Output ('RETIRED:' + ($args -join ' ')); $global:LASTEXITCODE = 0 }",
			"function Get-RecoveryIntentPath { throw 'ESCAPING-ROOT' }",
			"try { Invoke-PreReplaceRecovery } catch { 'REFUSED:' + $_.Exception.Message }",
			"'---'",
			"function Get-RecoveryIntentPath { return 'INTENT-PATH' }",
			"Invoke-PreReplaceRecovery",
		].join("\n");
		const [refused, accepted] = (await runPowershell(script)).stdout.split("---");
		expect(refused).toContain("REFUSED:ESCAPING-ROOT");
		expect(refused).not.toContain("RETIRED:");
		expect(accepted).toContain("RETIRED:update update-recovery --retire-only");
		expect(accepted).not.toContain("INTENT-PATH");
	}, 60_000);
});
