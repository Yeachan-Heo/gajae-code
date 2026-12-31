import { describe, expect, test } from "bun:test";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..", "..");
const installPs1Path = path.join(repoRoot, "scripts", "install.ps1");
const pwsh = Bun.which("pwsh");

describe("install.ps1 Windows PowerShell 5.1 compatibility", () => {
	test("avoids parameters that only exist on PowerShell 6+", async () => {
		const installer = await Bun.file(installPs1Path).text();

		// The documented install path (`irm ... | iex`) runs under Windows
		// PowerShell 5.1. ConvertFrom-Json -AsHashtable was added in PowerShell
		// 6.0; on 5.1 it throws a parameter binding error, and the surrounding
		// catch used to reset $settings to @{} and silently drop every existing
		// settings.json key.
		expect(installer).not.toContain("-AsHashtable");
	});

	test("opts in to TLS 1.2 before any network call", async () => {
		const installer = await Bun.file(installPs1Path).text();

		// .NET Framework-based PowerShell 5.1 can default to TLS 1.0, which
		// GitHub rejects; every download then fails with "Could not create
		// SSL/TLS secure channel".
		const tlsIndex = installer.indexOf("[Net.SecurityProtocolType]::Tls12");
		expect(tlsIndex).toBeGreaterThan(-1);
		for (const networkCall of ["Invoke-RestMethod", "Invoke-WebRequest"]) {
			const callIndex = installer.indexOf(networkCall);
			expect(callIndex).toBeGreaterThan(-1);
			expect(tlsIndex).toBeLessThan(callIndex);
		}
	});

	test("default path is a GitHub binary install and never downloads Bun", async () => {
		const installer = await Bun.file(installPs1Path).text();
		expect(installer).not.toContain("irm bun.sh");
		expect(installer).not.toContain("Install-Bun");
		expect(installer).toContain("This installer never downloads Bun");
		expect(installer).toContain("Install-Binary");
		expect(installer).toContain("gajae-release-binaries.sha256");
		expect(installer).toContain("--smoke-test");
		expect(installer).toContain("Restored previous gjc binary");
		expect(installer).toContain("nightly");
		expect(installer).not.toContain("Default: use bun if available");
		expect(installer).toContain("Putting $InstallDir first on PATH");
		expect(installer).toContain("Failed to publish the downloaded binary");
		expect(installer).toContain('^v\\d+\\.\\d+\\.\\d+-nightly\\.\\d+\\.\\d+\\.g[0-9a-f]+$');
		expect(installer).toContain("Test-TrustedGithubUri");
		expect(installer).toContain("Assert-OfficialGithubOrigins");
		expect(installer).toContain("FileMode]::CreateNew");
		expect(installer).toContain("FileOptions]::DeleteOnClose");
		expect(installer).toContain("Refusing to replace symlink");
		expect(installer).toContain("FileAttributes]::ReparsePoint");
		expect(installer).toContain("-UseBasicParsing");
		expect(installer).not.toContain('No checksum asset on $Tag');
		expect(installer).toContain('$env:Path = "$InstallDir;"');
		expect(installer).toContain("[System.IO.File]::Move($Source, $Destination)");
		expect(installer).not.toContain("Move-Item -Force");
		expect(installer).toContain('throw "Unsupported architecture: x86');
		expect(installer).toContain("PROCESSOR_ARCHITEW6432");
		expect(installer).toContain("Test-StableReleaseTag");
		expect(installer).toContain("Refusing non-stable release tag");
	});

	test("retires daemons before publishing a verified binary and runs full recovery after", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const publishIndex = installer.indexOf("Publish-Binary -SourcePath $DownloadTmp");
		const retirementIndex = installer.indexOf(
			"Invoke-PrePublishRetirementWithRecovery -ExePath $DownloadTmp",
		);
		const recoveryIndex = installer.indexOf("Invoke-PostInstallRecovery -ExePath $OutPath");
		expect(installer).toContain("update update-recovery");
		expect(installer).toContain("retire-only");
		expect(installer).toContain("function Invoke-PrePublishRetirementWithRecovery");
		expect(installer).toContain(
			"Invoke-PrePublishRetirement -ExePath $ExePath -InstalledPath $InstalledPath",
		);
		expect(installer).toContain("Resolve-PrePublishRecoveryRuntime -InstalledPath $InstalledPath");
		expect(publishIndex).toBeGreaterThan(-1);
		expect(retirementIndex).toBeGreaterThan(-1);
		expect(retirementIndex).toBeLessThan(publishIndex);
		expect(recoveryIndex).toBeGreaterThan(publishIndex);
	});

	test("persists base-era recovery intent before publishing and clears it on rollback", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const publishIndex = installer.indexOf("Publish-Binary -SourcePath $DownloadTmp");
		const persistIndex = installer.indexOf("Invoke-PersistRecoveryIntent -ExePath $DownloadTmp");
		const helperIndex = installer.indexOf("function Invoke-PersistRecoveryIntent");
		const clearHelperIndex = installer.indexOf("function Invoke-ClearRecoveryIntent");
		expect(installer).toContain("function Test-PersistRecoveryIntentSupported");
		expect(installer).toContain("function Test-ClearRecoveryIntentSupported");
		expect(installer).toContain("update update-recovery --persist-intent-only");
		expect(installer).toContain("update update-recovery --clear-intent-only");
		expect(helperIndex).toBeGreaterThan(-1);
		expect(clearHelperIndex).toBeGreaterThan(-1);
		expect(persistIndex).toBeGreaterThan(helperIndex);
		expect(persistIndex).toBeLessThan(publishIndex);
		const publishStart = installer.indexOf("function Publish-Binary {");
		const publishEnd = installer.indexOf("function Resolve-InstalledGjc", publishStart);
		const publish = installer.slice(publishStart, publishEnd);
		expect(publish).toContain("& $RecoverRestoredRuntime $TargetPath $SourcePath");
		expect(publish).toContain("& $RecoverRestoredRuntime $TargetPath $rejectedCandidate");
		const installStart = installer.indexOf("function Install-Binary {");
		const installEnd = installer.indexOf("if ($Source -and $Binary)", installStart);
		const install = installer.slice(installStart, installEnd);
		expect(install).toContain("Invoke-ClearRecoveryIntent -ExePath $CandidatePath");
		const rollbackStart = install.indexOf("-RecoverRestoredRuntime {");
		const rollbackEnd = install.indexOf("if ($deferPrePublishRetirement)", rollbackStart);
		const rollback = install.slice(rollbackStart, rollbackEnd);
		expect(rollback).toContain("Invoke-PostInstallRecovery -ExePath $fallbackRuntime");
		expect(rollback).toContain("Invoke-PostInstallRecovery -ExePath $RestoredPath -ExpectedVersion $ExpectedVersion -RestoredPrevious -PreserveLegacyDaemons:$deferPrePublishRetirement");
		expect(rollback).toContain("Pre-update notification recovery intent retained");
		expect(installer).toContain("if ($PreserveLegacyDaemons) { return }");
	});

	test("legacy pre-publish retirement parses structured outcomes and recovers without a destination", async () => {
		const installer = await Bun.file(installPs1Path).text();
		expect(installer).toContain("function Test-LegacyDaemonStopOnlyUnconfigured");
		expect(installer).toContain("function Test-LegacyDaemonStopSuccess");
		expect(installer).toContain("function Test-LegacyStopSafeWithoutRecovery");
		expect(installer).toContain("daemon stop --all --force --json");
		expect(installer).toContain("ConvertFrom-Json");
		expect(installer).toContain("partialResults");
		expect(installer).toContain("not_configured");
		const prePublishStart = installer.indexOf("function Invoke-PrePublishRetirement {");
		const prePublishEnd = installer.indexOf("function Invoke-PrePublishRetirementWithRecovery", prePublishStart);
		const prePublish = installer.slice(prePublishStart, prePublishEnd);
		expect(prePublish).toContain("Test-LegacyDaemonStopOnlyUnconfigured -StopOutput $stopOutput");
		expect(prePublish).toContain("Test-LegacyDaemonStopSuccess -StopOutput $stopOutput");
		expect(prePublish).toContain("Test-LegacyStopSafeWithoutRecovery -ExePath $ExePath");
		const recoveryStart = installer.indexOf("function Invoke-PrePublishRetirementWithRecovery");
		const recoveryEnd = installer.indexOf("function Restore-PreviousBinary", recoveryStart);
		const recovery = installer.slice(recoveryStart, recoveryEnd);
		expect(recovery).not.toContain("if (Test-Path -LiteralPath $InstalledPath)");
		expect(recovery).toContain("Resolve-PrePublishRecoveryRuntime");
	});

	test("retires existing daemons before source package replacement", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const bunInstallIndex = installer.indexOf("function Install-ViaBun");
		expect(bunInstallIndex).toBeGreaterThan(-1);
		const block = installer.slice(bunInstallIndex, installer.indexOf("function Install-Binary", bunInstallIndex));
		const packageInstall = block.indexOf("bun install -g $packagePath");
		const packageInstallOther = block.indexOf("bun install -g $Package");
		expect(packageInstall).toBeGreaterThan(-1);
		expect(packageInstallOther).toBeGreaterThan(-1);
		expect(block.slice(0, packageInstall).lastIndexOf("Invoke-PreReplaceRecovery")).toBeGreaterThan(-1);
		expect(block.slice(0, packageInstallOther).lastIndexOf("Invoke-PreReplaceRecovery")).toBeGreaterThan(-1);
		const recoveryStart = installer.indexOf("function Invoke-PreReplaceRecovery");
		const recoveryEnd = installer.indexOf("function Invoke-FailedSourceInstallRecovery", recoveryStart);
		expect(recoveryStart).toBeGreaterThan(-1);
		expect(recoveryEnd).toBeGreaterThan(recoveryStart);
		const preReplace = installer.slice(recoveryStart, recoveryEnd);
		expect(preReplace).toContain("update update-recovery --retire-only");
		expect(preReplace).not.toContain("daemon stop --all --force");
	});

	test("source package failure recovery only restarts opt-out-aware runtimes", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const bunInstallIndex = installer.indexOf("function Install-ViaBun");
		const block = installer.slice(bunInstallIndex, installer.indexOf("function Install-Binary", bunInstallIndex));
		const packageInstall = block.indexOf("bun install -g $packagePath");
		const packageInstallOther = block.indexOf("bun install -g $Package");
		expect(block.slice(packageInstall, packageInstallOther)).toContain("Invoke-FailedSourceInstallRecovery");
		expect(block.slice(packageInstallOther)).toContain("Invoke-FailedSourceInstallRecovery");
		const helperStart = installer.indexOf("function Invoke-FailedSourceInstallRecovery");
		const helperEnd = installer.indexOf("function Install-ViaBun", helperStart);
		expect(helperStart).toBeGreaterThan(-1);
		const helper = installer.slice(helperStart, helperEnd);
		expect(helper).toContain("Test-OptOutAwareRuntime");
		expect(helper).toContain("Invoke-PostInstallRecovery");
		const preStart = installer.indexOf("function Invoke-PreReplaceRecovery");
		const preEnd = installer.indexOf("function Invoke-FailedSourceInstallRecovery", preStart);
		const pre = installer.slice(preStart, preEnd);
		expect(pre).toContain("if (-not (Test-OptOutAwareRuntime -ExePath $existingGjc)) {");
		expect(pre).toContain("Write-RecoveryIntentDirectly");
		expect(pre).toContain("update update-recovery --retire-only");
		expect(pre).not.toContain("daemon stop --all --force");
	});

	test("elevated installer trust-guards existing runtime probes and rollback recovery", async () => {
		const installer = await Bun.file(installPs1Path).text();
		expect(installer).toContain("function Test-InstallerElevated");
		expect(installer).toContain("function Test-TrustedExistingRuntimePath");
		expect(installer).toContain("function Assert-TrustedExistingRuntime");
		expect(installer).toContain("Refusing to execute existing gjc runtime");
		const optStart = installer.indexOf("function Test-OptOutAwareRuntime");
		const optEnd = installer.indexOf("function Test-InstalledRuntimeConsumesRecoveryIntent", optStart);
		expect(installer.slice(optStart, optEnd)).toContain("Assert-TrustedExistingRuntime -Path $ExePath");
		const updateStart = installer.indexOf("function Test-UpdateRecoverySupported");
		const updateEnd = installer.indexOf("function Resolve-PrePublishRecoveryRuntime", updateStart);
		expect(installer.slice(updateStart, updateEnd)).toContain("Assert-TrustedExistingRuntime -Path $ExePath");
	});

	test("elevated ACL trust guard includes inherited rules and every path component", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const aclStart = installer.indexOf("function Test-PathAclTrusted");
		const aclEnd = installer.indexOf("function Test-TrustedExistingRuntimePath", aclStart);
		const acl = installer.slice(aclStart, aclEnd);
		expect(acl).toContain("$acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])");
		const trustStart = installer.indexOf("function Test-TrustedExistingRuntimePath");
		const trustEnd = installer.indexOf("function Assert-TrustedExistingRuntime", trustStart);
		const trust = installer.slice(trustStart, trustEnd);
		expect(trust).toContain("[System.IO.Path]::GetDirectoryName($item.FullName)");
		expect(trust).toContain("while ($directory)");
		expect(trust).toContain("Test-PathAclTrusted -Path $directory -Directory $true");
	});

	test("binary install never executes PATH-resolved bun while source keeps using bun", async () => {
		const installer = await Bun.file(installPs1Path).text();
		const resolverStart = installer.indexOf("function Resolve-InstalledGjc");
		const resolverEnd = installer.indexOf("function Get-RecoveryIntentPath", resolverStart);
		const resolver = installer.slice(resolverStart, resolverEnd);
		expect(resolver).toContain("[switch]$AllowBun");
		const allowIndex = resolver.indexOf("if ($AllowBun)");
		const bunIndex = resolver.indexOf("bun pm bin -g");
		expect(allowIndex).toBeGreaterThan(-1);
		expect(bunIndex).toBeGreaterThan(allowIndex);

		const binaryStart = installer.indexOf("function Install-Binary");
		const binaryEnd = installer.indexOf("if ($Source -and $Binary)", binaryStart);
		expect(binaryStart).toBeGreaterThan(-1);
		expect(binaryEnd).toBeGreaterThan(binaryStart);
		expect(installer.slice(binaryStart, binaryEnd)).not.toContain("Resolve-InstalledGjc -AllowBun");

		const preStart = installer.indexOf("function Invoke-PreReplaceRecovery");
		const pre = installer.slice(preStart, installer.indexOf("function Invoke-FailedSourceInstallRecovery", preStart));
		expect(pre).toContain("Resolve-InstalledGjc -AllowBun");
		const failedStart = installer.indexOf("function Invoke-FailedSourceInstallRecovery");
		const failed = installer.slice(failedStart, installer.indexOf("function Install-ViaBun", failedStart));
		expect(failed).toContain("Resolve-InstalledGjc -AllowBun");
	});

	test("aligns recovery intent path provenance and legacy retirement routing with CLI rules", async () => {
		const installer = await Bun.file(installPs1Path).text();
		expect(installer).toContain("function Get-DotenvLayerPaths");
		expect(installer).toContain("function Test-ProjectDotenvBlocksKey");
		expect(installer).toContain("function Test-TrustedOverrideValue");
		expect(installer).toContain("function Get-SanitizedConfigName");
		const pathStart = installer.indexOf("function Get-RecoveryIntentPath");
		const pathEnd = installer.indexOf("function Write-RecoveryIntentDirectly", pathStart);
		const path = installer.slice(pathStart, pathEnd);
		expect(path).toContain('Test-TrustedOverrideValue -Name "GJC_CODING_AGENT_DIR"');
		expect(path).toContain('Test-TrustedOverrideValue -Name "PI_CODING_AGENT_DIR"');
		expect(path).toContain('Test-TrustedOverrideValue -Name "GJC_CONFIG_DIR"');
		expect(path).toContain('Test-TrustedOverrideValue -Name "PI_CONFIG_DIR"');
		expect(path).toContain("Get-TrustedHomeDirectory");
		const preStart = installer.indexOf("function Invoke-PrePublishRetirement {");
		const preEnd = installer.indexOf("function Invoke-PrePublishRetirementWithRecovery", preStart);
		const prePublish = installer.slice(preStart, preEnd);
		expect(prePublish).toContain("Test-OptOutAwareRuntime -ExePath $InstalledPath");
		expect(prePublish).toContain("Test-OptOutAwareRuntime -ExePath $installed");
		expect(prePublish).toContain("update update-recovery --retire-only");
		const safeStart = installer.indexOf("function Test-LegacyStopSafeWithoutRecovery");
		const safeEnd = installer.indexOf("function Invoke-PrePublishRetirement", safeStart);
		expect(installer.slice(safeStart, safeEnd)).toContain("Test-DaemonOwnerStateAbsent");
		expect(installer).toContain("function Test-DaemonOwnerStateAbsent");
	});

	test("legacy retirement fails closed when an older runtime may start", async () => {
		const installer = await Bun.file(installPs1Path).text();
		expect(installer).toContain("function Test-RetireOnlySupported");
		expect(installer).toContain("function Test-LegacyRetirementHasNoOlderRuntime");
		expect(installer).toContain("Install the latest gjc release, which supports --retire-only.");
		const installStart = installer.indexOf("function Install-Binary {");
		const installEnd = installer.indexOf("if ($Source -and $Binary)", installStart);
		const install = installer.slice(installStart, installEnd);
		expect(install).toContain("Test-RetireOnlySupported -ExePath $DownloadTmp");
		const preStart = installer.indexOf("function Invoke-PrePublishRetirement {");
		const preEnd = installer.indexOf("function Invoke-PrePublishRetirementWithRecovery", preStart);
		const prePublish = installer.slice(preStart, preEnd);
		expect(prePublish).toContain("Test-LegacyRetirementHasNoOlderRuntime -InstalledPath $InstalledPath");
	});

	test.skipIf(!pwsh)("parses without syntax errors under PowerShell", async () => {
		const script = [
			"$errors = $null",
			`[System.Management.Automation.Language.Parser]::ParseFile('${installPs1Path}', [ref]$null, [ref]$errors) | Out-Null`,
			"if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }",
			"exit 0",
		].join("; ");
		const proc = Bun.spawn([pwsh as string, "-NoProfile", "-Command", script], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
		expect(stdout.trim()).toBe("");
		expect(exitCode).toBe(0);
	});
});
