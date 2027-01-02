import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fsNode from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { logger, VERSION } from "@gajae-code/utils";
import { lcgUnit } from "../../utils/test/helpers/prng";
import * as daemonCli from "../src/cli/daemon-cli";
import * as installActivation from "../src/cli/install-activation";
import {
	buildActivationRecord,
	createActivationRecordFile,
	readActivationRecord,
	snapshotDirectory,
	snapshotRegularFile,
} from "../src/cli/install-activation";
import { classifyDaemonOperationResult, classifyNotificationRecoveryReport } from "../src/cli/managed-notify-recovery";
import type { BinaryReplacementOptions, BinaryUpdateFlow } from "../src/cli/update-cli";
import {
	ActivationRetryCandidateRepointError,
	assertSupportedLinuxLibcForTest,
	buildReleaseBinaryUrlForTest,
	clearDaemonRecoveryIntent,
	compareVersionsForTest,
	daemonRecoveryIntentPath,
	defaultUserBinaryPathForTest,
	formatBinaryDownloadFailureMessageForTest,
	formatInstallationRollbackAclError,
	formatManualUpdateInstructionsForTest,
	formatVerificationFailureForTest,
	formatVerifiedBinaryInvocation,
	fsyncFileForTest,
	getLatestReleaseForTest,
	hasDaemonRecoveryIntent,
	hasManagedNotifySetup,
	InstallationAccessDeniedError,
	InstallationRollbackAclPresentError,
	inspectLiveLegacyNotificationHosts,
	isProtectedSourcePathForTest,
	isUpdateBackupNameForTest,
	isUpdateStagingNameForTest,
	parseReportedVersionForTest,
	parseUpdateArgs,
	recoverPendingDaemonRetirement,
	recoverWindowsUpdateJournal,
	replaceBinaryForUpdate,
	resolveGjcPathForTest,
	resolveNpmManagedTargetForTest,
	resolveProjectLocalPackageInstallForTest,
	resolveUpdateDecision,
	resolveUpdateMethodForTest,
	runBinaryUpdateFlow,
	runManagedNotifyRecovery,
	runPackageManagerUpdateForTest,
	runPostUpdateRecoveryForTest,
	runPreReplaceRetirementForTest,
	runUpdateCommand,
	sanitizeVerificationOutputForTest,
	smokeTestPinnedCandidate,
	verifyInstalledVersionForTest,
	verifyMigrationTargetAdapterForTest,
	verifyMigrationTargetForTest,
	writeDaemonRecoveryIntent,
} from "../src/cli/update-cli";
import { runUpdateRecoveryCommand } from "../src/commands/update";
import { Settings } from "../src/config/settings";
import { distTagForChannel, isUpdateChannel } from "../src/config/update-channel";
import type { DaemonHealth, DaemonKind, DaemonOperationResult, DaemonStatus } from "../src/daemon/control-types";
import { initTheme } from "../src/modes/theme/theme";
import { resolveSessionLocator, SessionIndex } from "../src/sdk/broker/session-index";
import { DAEMON_RECOVERY_RESTART_ENV } from "../src/sdk/bus/daemon-recovery-fence";
import * as notificationService from "../src/sdk/bus/notification-service";
import { DEFAULT_NPM_REGISTRY } from "../src/utils/npm-registry";

type NotificationRecoveryReport = notificationService.NotificationRecoveryReport;

const tempDirs: string[] = [];
const repoRoot = path.resolve(import.meta.dir, "../../..");

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-update-test-"));
	tempDirs.push(dir);
	return dir;
}

async function writeFixtureFile(filePath: string, content: string | Uint8Array, mode = 0o755): Promise<void> {
	await fs.writeFile(filePath, content, { mode });
	await fs.chmod(filePath, mode);
}

function generatedHex(random: () => number, length: number): string {
	const digits = "0123456789abcdef";
	return Array.from({ length }, () => digits.charAt(Math.floor(random() * digits.length))).join("");
}

function generatedUpdateId(random: () => number): string {
	return `${generatedHex(random, 8)}-${generatedHex(random, 4)}-${generatedHex(random, 4)}-${generatedHex(random, 4)}-${generatedHex(random, 12)}`;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("verified binary invocation formatting", () => {
	it("quotes Windows paths with spaces and ASCII single quotes", () => {
		expect(formatVerifiedBinaryInvocation("C:\\Users\\O'Brien\\my bin\\gjc.exe", "win32")).toBe(
			"& 'C:\\Users\\O''Brien\\my bin\\gjc.exe'",
		);
	});

	it.each(["'", "‘", "’", "‚", "‛"])("doubles PowerShell quote %s without changing the path", quote => {
		const runtimePath = `C:\\bin\\gjc${quote}; Write-Output $env:PATH; ${quote}.exe`;
		expect(formatVerifiedBinaryInvocation(runtimePath, "win32")).toBe(
			`& 'C:\\bin\\gjc${quote}${quote}; Write-Output $env:PATH; ${quote}${quote}.exe'`,
		);
	});

	it.each(["linux", "darwin"] as const)("uses POSIX quoting on %s and preserves smart quotes", platform => {
		expect(formatVerifiedBinaryInvocation("/my bin/O'Brien/‘’‚‛;$HOME`id`/gjc", platform)).toBe(
			"'/my bin/O'\\''Brien/‘’‚‛;$HOME`id`/gjc'",
		);
	});
});

describe("update-cli recovery command surface", () => {
	it("advertises update-recovery so verified runtimes can feature-probe it", async () => {
		const result = Bun.spawnSync([process.execPath, "src/cli.ts", "update", "--help"], {
			cwd: path.join(repoRoot, "packages", "coding-agent"),
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toContain("update-recovery");
		expect(result.stdout.toString()).toContain("retire-only");
		expect(result.stdout.toString()).toContain("persist-intent-only");
		expect(result.stdout.toString()).toContain("clear-intent-only");
		expect(result.stdout.toString()).toContain("--verbose");
	});
});

describe("update-cli release lookup", () => {
	const isolated = {
		lookupEnv: () => undefined,
	};

	it("asks GitHub releases/latest for the stable channel", async () => {
		const requested: string[] = [];

		const release = await getLatestReleaseForTest({
			...isolated,
			fetchImpl: async url => {
				requested.push(String(url));
				return new Response(JSON.stringify({ tag_name: "v9.9.9", draft: false, prerelease: false }), {
					status: 200,
				});
			},
		});

		expect(requested).toEqual(["https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest"]);
		expect(release).toEqual({
			tag: "v9.9.9",
			version: "9.9.9",
			registry: "https://github.com/Yeachan-Heo/gajae-code",
			warnings: [],
		});
	});

	it("surfaces the failing url and status so blocked GitHub APIs are diagnosable", async () => {
		const failing = getLatestReleaseForTest({
			...isolated,
			fetchImpl: async () => new Response("nope", { status: 503, statusText: "Service Unavailable" }),
		});

		await expect(failing).rejects.toThrow(
			"https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest responded 503",
		);
	});

	it.each([
		403, 429,
	])("resolves the stable tag through the github.com redirect when the API is rate limited (%i)", async status => {
		const requested: string[] = [];

		const release = await getLatestReleaseForTest({
			...isolated,
			fetchImpl: async url => {
				requested.push(String(url));
				if (String(url).startsWith("https://api.github.com/")) return new Response("limited", { status });
				return new Response(null, {
					status: 302,
					headers: { location: "https://github.com/Yeachan-Heo/gajae-code/releases/tag/v9.9.9" },
				});
			},
		});

		expect(requested).toEqual([
			"https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest",
			"https://github.com/Yeachan-Heo/gajae-code/releases/latest",
		]);
		expect(release.tag).toBe("v9.9.9");
		expect(release.version).toBe("9.9.9");
		expect(release.warnings.join("\n")).toContain(`responded ${status}`);
		expect(release.warnings.join("\n")).toContain("GITHUB_TOKEN");
	});

	it("never reaches the web fallback for a non-rate-limit API failure", async () => {
		const requested: string[] = [];

		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url => {
					requested.push(String(url));
					return new Response("nope", { status: 500 });
				},
			}),
		).rejects.toThrow("responded 500");

		expect(requested).toEqual(["https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest"]);
	});

	it("refuses a redirect target that is not a stable release tag", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url =>
					String(url).startsWith("https://api.github.com/")
						? new Response("limited", { status: 403 })
						: new Response(null, {
								status: 302,
								headers: {
									location: "https://github.com/Yeachan-Heo/gajae-code/releases/tag/v9.9.9-nightly.1.1.gabc",
								},
							}),
			}),
		).rejects.toThrow("is not a stable vX.Y.Z release");
	});

	it("refuses a redirect that points outside the release-tag route", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url =>
					String(url).startsWith("https://api.github.com/")
						? new Response("limited", { status: 403 })
						: new Response(null, { status: 302, headers: { location: "https://evil.test/releases/tag/v9.9.9" } }),
			}),
		).rejects.toThrow("Refusing a GitHub release redirect outside");
	});

	it("refuses a same-origin redirect that escapes the release-tag route", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url =>
					String(url).startsWith("https://api.github.com/")
						? new Response("limited", { status: 403 })
						: new Response(null, {
								status: 302,
								headers: { location: "https://github.com/attacker/repo/releases/tag/v9.9.9" },
							}),
			}),
		).rejects.toThrow("Refusing a GitHub release redirect outside");
	});

	it("refuses a release-tag redirect whose tag is unsafe", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url =>
					String(url).startsWith("https://api.github.com/")
						? new Response("limited", { status: 403 })
						: new Response(null, {
								status: 302,
								headers: {
									location: "https://github.com/Yeachan-Heo/gajae-code/releases/tag/v9.9.9%2F..%2Fevil",
								},
							}),
			}),
		).rejects.toThrow("Refusing unsafe GitHub release tag");
	});

	it("reports both failures when the API is rate limited and the web route is unusable", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				fetchImpl: async url =>
					String(url).startsWith("https://api.github.com/")
						? new Response("limited", { status: 403 })
						: new Response("nope", { status: 500 }),
			}),
		).rejects.toThrow("and the github.com fallback failed");
	});

	it("points a rate-limited nightly lookup at the token workaround", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				channel: "nightly",
				fetchImpl: async () => new Response("limited", { status: 403 }),
			}),
		).rejects.toThrow("GITHUB_TOKEN");
	});

	it("skips stable releases without the binary asset for the current platform", async () => {
		const requested: string[] = [];
		const skipped: Array<{ tag: string; version: string }> = [];

		const release = await getLatestReleaseForTest({
			...isolated,
			channel: "stable",
			requiredBinaryAsset: "gjc-linux-x64",
			onSkippedRelease: (tag, version) => skipped.push({ tag, version }),
			fetchImpl: async url => {
				requested.push(String(url));
				// Return multiple releases: v9.9.9 without the asset, v9.9.8 with it
				return new Response(
					JSON.stringify([
						{
							tag_name: "v9.9.9",
							draft: false,
							prerelease: false,
							assets: [{ name: "gjc-darwin-arm64" }, { name: "gjc-windows-x64.exe" }],
						},
						{
							tag_name: "v9.9.8",
							draft: false,
							prerelease: false,
							assets: [{ name: "gjc-linux-x64" }, { name: "gjc-darwin-arm64" }],
						},
					]),
					{ status: 200, headers: new Headers() },
				);
			},
		});

		expect(requested).toContain("https://api.github.com/repos/Yeachan-Heo/gajae-code/releases?per_page=50&page=1");
		expect(skipped).toEqual([{ tag: "v9.9.9", version: "9.9.9" }]);
		expect(release.tag).toBe("v9.9.8");
		expect(release.version).toBe("9.9.8");
		expect(release.warnings).toEqual(["release v9.9.9 has no asset for gjc-linux-x64 yet"]);
	});

	it("throws when no stable releases have the required binary asset", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				channel: "stable",
				requiredBinaryAsset: "gjc-linux-x64",
				fetchImpl: async () =>
					new Response(
						JSON.stringify([
							{
								tag_name: "v9.9.9",
								draft: false,
								prerelease: false,
								assets: [{ name: "gjc-darwin-arm64" }],
							},
							{
								tag_name: "v9.9.8",
								draft: false,
								prerelease: false,
								assets: [{ name: "gjc-windows-x64.exe" }],
							},
						]),
						{ status: 200 },
					),
			}),
		).rejects.toThrow("no published release with the gjc-linux-x64 asset yet");
	});

	it("paginates through releases to find stable release with required asset", async () => {
		const requested: string[] = [];
		const skipped: Array<{ tag: string; version: string }> = [];

		const release = await getLatestReleaseForTest({
			...isolated,
			channel: "stable",
			requiredBinaryAsset: "gjc-linux-x64",
			onSkippedRelease: (tag, version) => skipped.push({ tag, version }),
			fetchImpl: async url => {
				requested.push(String(url));
				const urlStr = String(url);
				// First page: only nightly releases
				if (urlStr.includes("page=1")) {
					return new Response(
						JSON.stringify([
							{
								tag_name: "v9.9.10-nightly.1.0.g123abc",
								draft: false,
								prerelease: true,
								assets: [],
							},
							{
								tag_name: "v9.9.9-nightly.2.0.g456def",
								draft: false,
								prerelease: true,
								assets: [],
							},
						]),
						{
							status: 200,
							headers: new Headers({
								link: '<https://api.github.com/repos/Yeachan-Heo/gajae-code/releases?page=2&per_page=50>; rel="next"',
							}),
						},
					);
				}
				// Second page: stable releases, v9.9.8 without asset, v9.9.7 with it
				if (urlStr.includes("page=2")) {
					return new Response(
						JSON.stringify([
							{
								tag_name: "v9.9.8",
								draft: false,
								prerelease: false,
								assets: [{ name: "gjc-darwin-arm64" }],
							},
							{
								tag_name: "v9.9.7",
								draft: false,
								prerelease: false,
								assets: [{ name: "gjc-linux-x64" }, { name: "gjc-darwin-arm64" }],
							},
						]),
						{ status: 200, headers: new Headers() },
					);
				}
				return new Response("Unexpected URL", { status: 404 });
			},
		});

		expect(requested).toContain("https://api.github.com/repos/Yeachan-Heo/gajae-code/releases?per_page=50&page=1");
		expect(requested).toContain("https://api.github.com/repos/Yeachan-Heo/gajae-code/releases?per_page=50&page=2");
		expect(skipped).toEqual([{ tag: "v9.9.8", version: "9.9.8" }]);
		expect(release.tag).toBe("v9.9.7");
		expect(release.version).toBe("9.9.7");
	});

	it("throws explicit error when rate limited during asset-aware release lookup", async () => {
		await expect(
			getLatestReleaseForTest({
				...isolated,
				channel: "stable",
				requiredBinaryAsset: "gjc-linux-x64",
				fetchImpl: async () => new Response("Rate limited", { status: 429 }),
			}),
		).rejects.toThrow(/responded 429.*binary asset verification.*GITHUB_TOKEN.*bun install -g gajae-code@latest/);
	});
});

describe("update-cli install target detection", () => {
	it("uses bun update when prioritized gjc is inside bun global bin", () => {
		const method = resolveUpdateMethodForTest("/Users/test/.bun/bin/gjc", "/Users/test/.bun/bin");

		expect(method).toBe("bun");
	});

	it("uses binary update when prioritized gjc is outside bun global bin", () => {
		const method = resolveUpdateMethodForTest("/Users/test/.local/bin/gjc", "/Users/test/.bun/bin");

		expect(method).toBe("binary");
	});

	it("uses binary update when bun global bin cannot be resolved", () => {
		const method = resolveUpdateMethodForTest("/Users/test/.local/bin/gjc", undefined);

		expect(method).toBe("binary");
	});

	it("detects a Windows npm wrapper shim and avoids one-file binary replacement", () => {
		const seenRoots: Array<{ packageName: string; packageRoot: string }> = [];
		const target = resolveNpmManagedTargetForTest(
			"C:\\Users\\alice\\AppData\\Roaming\\npm\\gjc.cmd",
			"win32",
			(packageName, packageRoot) => {
				seenRoots.push({ packageName, packageRoot });
				return packageName === "gajae-code";
			},
		);

		expect(target).toEqual({ manager: "npm", packageName: "gajae-code" });
		expect(seenRoots[0]).toEqual({
			packageName: "gajae-code",
			packageRoot: "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\gajae-code",
		});
	});

	it("detects PowerShell npm wrapper shims so gjc.ps1 is updated through npm too", () => {
		const target = resolveNpmManagedTargetForTest(
			"C:\\Users\\alice\\AppData\\Roaming\\npm\\gjc.ps1",
			"win32",
			packageName => packageName === "gajae-code",
		);

		expect(target).toEqual({ manager: "npm", packageName: "gajae-code" });
	});

	it("does not classify missing Windows node_modules roots as npm-managed", () => {
		const target = resolveNpmManagedTargetForTest(
			"C:\\Users\\alice\\AppData\\Roaming\\npm\\gjc.cmd",
			"win32",
			() => false,
		);

		expect(target).toBeUndefined();
	});

	it("recognizes a project-local node_modules/.bin install on every platform", () => {
		// #6842: on Windows the dependency-installed CLI is a real .exe, so the
		// .cmd/.ps1 shim rules never matched it and `gjc update` tried to replace a
		// package-manager-owned file.
		expect(resolveProjectLocalPackageInstallForTest("C:\\proj\\node_modules\\.bin\\gjc.exe", "win32")).toEqual({
			packageRoot: "C:\\proj\\node_modules",
		});
		expect(resolveProjectLocalPackageInstallForTest("/proj/node_modules/.bin/gjc", "linux")).toEqual({
			packageRoot: "/proj/node_modules",
		});
	});

	it("does not treat a global or standalone install as project-local", () => {
		for (const candidate of [
			"/usr/local/bin/gjc",
			"/home/me/.gjc/bin/gjc",
			"C:\\Users\\me\\AppData\\Local\\gjc\\gjc.exe",
			"/proj/node_modules/.bin/other",
			"/proj/node_modules/gjc",
		]) {
			expect(resolveProjectLocalPackageInstallForTest(candidate, "linux")).toBeUndefined();
		}
	});

	it("keeps non-Windows package-manager-like shims on the existing bun/binary classifier", () => {
		const target = resolveNpmManagedTargetForTest("/usr/local/bin/gjc", "linux", () => true);

		expect(target).toBeUndefined();
	});
});

describe("update-cli binary release assets", () => {
	it("does not mistake an installed musl loader for the active libc", () => {
		expect(() => assertSupportedLinuxLibcForTest("2.35", true)).not.toThrow();
	});

	it("detects a genuine musl host when no glibc runtime is active", () => {
		expect(() => assertSupportedLinuxLibcForTest(undefined, true)).toThrow("Unsupported libc: musl");
	});

	it("fails closed when neither an active glibc runtime nor a musl loader can be detected", () => {
		expect(() => assertSupportedLinuxLibcForTest(undefined, false)).toThrow(
			"Unable to verify an active glibc runtime",
		);
	});

	it("does not accept an empty glibc runtime report", () => {
		expect(() => assertSupportedLinuxLibcForTest("   ", true)).toThrow("Unsupported libc: musl");
	});

	it("does not accept an unparseable glibc runtime report", () => {
		expect(() => assertSupportedLinuxLibcForTest("not-a-version", true)).toThrow("Unsupported libc: musl");
		expect(() => assertSupportedLinuxLibcForTest("not-a-version", false)).toThrow(
			"Unable to verify an active glibc runtime",
		);
		expect(() => assertSupportedLinuxLibcForTest("2.x", false)).toThrow("Unable to verify an active glibc runtime");
	});

	it("accepts a trimmed major-minor glibc runtime report", () => {
		expect(() => assertSupportedLinuxLibcForTest(" 2.35 ", true)).not.toThrow();
	});

	it("downloads fallback binaries from the current owner release repository", () => {
		expect(buildReleaseBinaryUrlForTest("0.2.3", "linux", "x64")).toBe(
			"https://github.com/Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-linux-x64",
		);
	});

	it("uses the existing Windows .exe release asset name", () => {
		expect(buildReleaseBinaryUrlForTest("0.2.3", "win32", "x64")).toBe(
			"https://github.com/Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-windows-x64.exe",
		);
	});
	it("rejects Windows ARM64 because no release asset exists", () => {
		expect(() => buildReleaseBinaryUrlForTest("0.2.3", "win32", "arm64")).toThrow("Unsupported architecture: arm64");
	});

	it("reports actionable Unix manual update commands for unsupported fallback paths", () => {
		const instructions = formatManualUpdateInstructionsForTest("linux");

		expect(instructions).toContain(
			"curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh",
		);
		expect(instructions).toContain("Bun is only required for source development/build");
		expect(instructions).not.toContain("bun install -g");
	});

	it("reports actionable Windows manual update commands for unsupported fallback paths", () => {
		const instructions = formatManualUpdateInstructionsForTest("win32");

		expect(instructions).toContain(
			"irm https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1 | iex",
		);
		expect(instructions).toContain("Bun is only required for source development/build");
		expect(instructions).not.toContain("bun install -g");
	});

	it("keeps manual reinstall guidance aligned with bundled installer repositories", async () => {
		const instructions = formatManualUpdateInstructionsForTest("linux");
		const shellInstaller = await Bun.file(path.join(repoRoot, "scripts/install.sh")).text();
		const windowsInstaller = await Bun.file(path.join(repoRoot, "scripts/install.ps1")).text();

		expect(instructions).toContain("raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh");
		expect(shellInstaller).toContain('REPO="Yeachan-Heo/gajae-code"');
		expect(windowsInstaller).toContain('$Repo = "Yeachan-Heo/gajae-code"');
		expect(formatManualUpdateInstructionsForTest("win32")).toContain(
			"raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.ps1",
		);
	});

	it("reports smoke-test failures as stale or partial update risk", () => {
		const message = formatVerificationFailureForTest(
			{
				ok: false,
				actual: "0.6.1",
				smokeTestFailed: true,
				smokeTestOutput: "native addon\nrelease\tmismatch",
			},
			"0.6.1",
		);

		expect(message).toContain("--smoke-test failed");
		expect(message).toContain("stale or partial update");
		expect(message).toContain("native addon release mismatch");
		expect(message).not.toContain("undefined");
	});

	it("preserves Bun version guard stderr when installed version verification fails", async () => {
		const verification = await verifyInstalledVersionForTest({
			expectedVersion: "0.15.6",
			runtimePath: "/Users/test/.bun/bin/gjc",
			runVersion: async () => ({
				exitCode: 1,
				stderr:
					"error: gjc requires Bun >= 1.4.0, but the running Bun is v1.3.14.\n  detected Bun runtime: /Users/test/.bun/bin/bun\n",
				stdout: "",
			}),
		});
		const message = formatVerificationFailureForTest(verification, "0.15.6");

		expect(message).toContain("requires Bun >= 1.4.0");
		expect(message).toContain("running Bun is v1.3.14");
		expect(message).toContain("at /Users/test/.bun/bin/gjc");
	});

	it("uses stdout when failed installed version verification has no stderr", async () => {
		const verification = await verifyInstalledVersionForTest({
			expectedVersion: "0.15.6",
			runtimePath: "/opt/gjc",
			runVersion: async () => ({ exitCode: 1, stderr: "", stdout: "runtime bootstrap failed on stdout\n" }),
		});

		expect(formatVerificationFailureForTest(verification, "0.15.6")).toContain("runtime bootstrap failed on stdout");
	});

	it("still parses successful installed version output", async () => {
		const verification = await verifyInstalledVersionForTest({
			expectedVersion: "0.15.6",
			runtimePath: "C:\\Tools\\gjc.exe",
			runVersion: async runtimePath => {
				expect(runtimePath).toBe("C:\\Tools\\gjc.exe");
				return { exitCode: 0, stderr: "", stdout: "gjc/0.15.6\n" };
			},
		});

		expect(verification).toEqual({
			ok: true,
			actual: "0.15.6",
			path: "C:\\Tools\\gjc.exe",
		});
	});

	it("keeps the generic fallback when failed installed version verification has no output", () => {
		const output = sanitizeVerificationOutputForTest("  \n\t", "");

		expect(
			formatVerificationFailureForTest({ ok: false, path: "C:\\Tools\\gjc.exe", versionOutput: output }, "0.15.6"),
		).toBe("could not verify updated version at C:\\Tools\\gjc.exe");
	});

	it("bounds failed installed version verification output", () => {
		const output = sanitizeVerificationOutputForTest("x".repeat(1_000), undefined);

		expect(output).toHaveLength(512);
		expect(output).toEndWith("...");
	});

	it("redacts secrets before reporting failed installed version verification output", () => {
		const output = sanitizeVerificationOutputForTest(
			"Authorization: Bearer abcdefghijklmnopqrstuvwxyz api_key=sk-abcdefghijklmnopqrstuvwxyz012345",
			undefined,
		);

		expect(output).not.toContain("abcdefghijklmnopqrstuvwxyz");
		expect(output).toContain("redacted");
	});

	it("includes actionable guidance when a release asset download fails", () => {
		const message = formatBinaryDownloadFailureMessageForTest(
			"gjc-linux-x64",
			"https://github.com/Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-linux-x64",
			"Not Found",
			"linux",
		);

		expect(message).toContain("Download failed for gjc-linux-x64");
		expect(message).toContain("Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-linux-x64");
		expect(message).toContain(
			"curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh",
		);
	});

	it("points at the mirror that named the version when the GitHub asset is missing", () => {
		const message = formatBinaryDownloadFailureMessageForTest(
			"gjc-linux-x64",
			"https://github.com/Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-linux-x64",
			"Not Found",
			"linux",
			"Version 0.2.3 was resolved from https://nexus.example.com/npm, not https://registry.npmjs.org; a version published only to that registry has no matching GitHub release asset.",
		);

		expect(message).toContain("Download failed for gjc-linux-x64");
		expect(message).toContain("was resolved from https://nexus.example.com/npm");
		expect(message).toContain(
			"curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh",
		);
	});

	it("says nothing about provenance when the public registry named the version", () => {
		const message = formatBinaryDownloadFailureMessageForTest(
			"gjc-linux-x64",
			"https://github.com/Yeachan-Heo/gajae-code/releases/download/v0.2.3/gjc-linux-x64",
			"Not Found",
			"linux",
		);

		expect(message).not.toContain("was resolved from");
	});

	it("includes actionable guidance when the platform has no release asset", () => {
		expect(() => buildReleaseBinaryUrlForTest("0.2.3", "freebsd", "x64")).toThrow(
			"curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh",
		);
	});
});

describe("update-cli package-manager verification", () => {
	it("treats a nonzero bun install as successful when the installed runtime verifies", async () => {
		const warnings: string[] = [];
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(message => {
			warnings.push(String(message));
		});
		try {
			const result = await runPackageManagerUpdateForTest({
				managerName: "bun",
				expectedVersion: "0.7.8",
				runInstall: async () => ({
					exitCode: 1,
					text: () => 'Fail extracting tarball for "@gajae-code/natives"',
				}),
				verifyInstalledRuntime: async expectedVersion => ({
					ok: true,
					actual: expectedVersion,
					path: "/Users/test/.bun/bin/gjc",
				}),
				printRecoveredVerification: () => {},
			});

			expect(result.ok).toBe(true);
			expect(result.actual).toBe("0.7.8");
			expect(warnings.join("\n")).toContain("bun exited with 1");
			expect(warnings.join("\n")).toContain("Treating the update as installed");
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("verifies a zero-exit install once and prints success and restart guidance once", async () => {
		await initTheme();
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		let verificationCalls = 0;
		try {
			const result = await runPackageManagerUpdateForTest({
				managerName: "bun",
				expectedVersion: "0.7.8",
				runInstall: async () => ({ exitCode: 0, text: () => "installed" }),
				verifyInstalledRuntime: async expectedVersion => {
					verificationCalls += 1;
					return { ok: true, actual: expectedVersion, path: "/Users/test/.bun/bin/gjc" };
				},
			});

			expect(result.ok).toBe(true);
			expect(verificationCalls).toBe(1);
			expect(output.filter(line => line.includes("Updated to 0.7.8"))).toHaveLength(1);
			expect(output.filter(line => line.includes("Restart gjc to use the new version"))).toHaveLength(1);
			expect(output.join("\n")).toContain("Other open gjc sessions also need a restart");
		} finally {
			logSpy.mockRestore();
		}
	});

	it("rejects a zero-exit stale install with verification-specific diagnostics and no success output", async () => {
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		let verificationCalls = 0;
		try {
			await expect(
				runPackageManagerUpdateForTest({
					managerName: "bun",
					expectedVersion: "0.7.8",
					runInstall: async () => ({ exitCode: 0, text: () => "installed" }),
					verifyInstalledRuntime: async () => {
						verificationCalls += 1;
						return { ok: false, actual: "0.7.7", path: "/Users/test/.bun/bin/gjc" };
					},
				}),
			).rejects.toThrow("bun install exited successfully, but the selected gjc runtime failed verification");
			expect(verificationCalls).toBe(1);
			expect(output.join("\n")).not.toContain("install failed with exit code 0");
			expect(output.filter(line => line.includes("Updated to"))).toHaveLength(0);
			expect(output.filter(line => line.includes("Restart gjc"))).toHaveLength(0);
		} finally {
			logSpy.mockRestore();
		}
	});

	it("keeps package-manager nonzero failures hard when runtime verification does not prove the update landed", async () => {
		await expect(
			runPackageManagerUpdateForTest({
				managerName: "bun",
				expectedVersion: "0.7.8",
				runInstall: async () => ({
					exitCode: 1,
					text: () => 'Fail extracting tarball for "@gajae-code/natives"',
				}),
				verifyInstalledRuntime: async () => ({
					ok: false,
					actual: "0.7.7",
					path: "/Users/test/.bun/bin/gjc",
				}),
			}),
		).rejects.toThrow("Fail extracting tarball");
	});
});

describe("update-cli command verification failures", () => {
	it("exits without refreshing defaults when a zero-exit install leaves a stale runtime", async () => {
		const output: string[] = [];
		const errors: string[] = [];
		const exitCodes: number[] = [];
		const sentinel = new Error("exit");
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => {
			errors.push(String(message));
		});
		let verificationCalls = 0;
		let refreshCalls = 0;
		try {
			await expect(
				runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "bun" }),
						performUpdate: async (_target, expectedVersion) => {
							await runPackageManagerUpdateForTest({
								managerName: "bun",
								expectedVersion,
								runInstall: async () => ({ exitCode: 0, text: () => "installed" }),
								verifyInstalledRuntime: async () => {
									verificationCalls += 1;
									return { ok: false, actual: "0.0.1", path: "/test/gjc" };
								},
							});
						},
						refreshInstalledDefaultSkills: async () => {
							refreshCalls += 1;
						},
						exit: code => {
							exitCodes.push(code);
							throw sentinel;
						},
					},
				),
			).rejects.toBe(sentinel);
			expect(verificationCalls).toBe(1);
			expect(exitCodes).toEqual([1]);
			expect(refreshCalls).toBe(0);
			expect(errors.join("\n")).toContain(
				"install exited successfully, but the selected gjc runtime failed verification",
			);
			expect(errors.join("\n")).toContain("still reports 0.0.1 (expected 999.0.0)");
			expect(errors.join("\n")).not.toContain("install failed with exit code 0");
			expect(output.filter(line => line.includes("Updated to") || line.includes("Restart gjc"))).toHaveLength(0);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("exits without refreshing defaults when a zero-exit install fails its smoke test", async () => {
		const output: string[] = [];
		const errors: string[] = [];
		const exitCodes: number[] = [];
		const sentinel = new Error("exit");
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => {
			errors.push(String(message));
		});
		let verificationCalls = 0;
		let refreshCalls = 0;
		try {
			await expect(
				runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "bun" }),
						performUpdate: async (_target, expectedVersion) => {
							await runPackageManagerUpdateForTest({
								managerName: "bun",
								expectedVersion,
								runInstall: async () => ({ exitCode: 0, text: () => "installed" }),
								verifyInstalledRuntime: async () => {
									verificationCalls += 1;
									return {
										ok: false,
										actual: "999.0.0",
										path: "/test/gjc",
										smokeTestFailed: true,
										smokeTestOutput: "native addon mismatch",
									};
								},
							});
						},
						refreshInstalledDefaultSkills: async () => {
							refreshCalls += 1;
						},
						exit: code => {
							exitCodes.push(code);
							throw sentinel;
						},
					},
				),
			).rejects.toBe(sentinel);
			expect(verificationCalls).toBe(1);
			expect(exitCodes).toEqual([1]);
			expect(refreshCalls).toBe(0);
			expect(errors.join("\n")).toContain("--smoke-test failed");
			expect(errors.join("\n")).toContain("native addon mismatch");
			expect(errors.join("\n")).toContain(
				"install exited successfully, but the selected gjc runtime failed verification",
			);
			expect(errors.join("\n")).not.toContain("install failed with exit code 0");
			expect(output.filter(line => line.includes("Updated to") || line.includes("Restart gjc"))).toHaveLength(0);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});

describe("update-cli managed notification recovery", () => {
	it("reports injected stop failures without throwing and gives manual recovery guidance", async () => {
		const stderr: string[] = [];
		const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		try {
			await runUpdateRecoveryCommand(async () =>
				runManagedNotifyRecovery({
					settings: async () => configuredSettings(),
					stopDaemon: async () => {
						throw new Error("stop failed");
					},
				}),
			);
			expect(process.exitCode).toBe(1);
			expect(stderr.join("")).toContain("Post-update recovery failed");
			expect(stderr.join("")).toContain("Post-update daemon stop --force failed: stop failed");
			expect(stderr.join("")).toContain("gjc daemon stop <kind> --force");
			expect(stderr.join("")).toContain("gjc daemon reload <kind>");
			expect(stderr.join("")).toContain("gjc notify recovery");
			expect(stderr.join("")).not.toContain("gjc daemon stop telegram");
		} finally {
			write.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
	});

	it("gives provider-neutral recovery guidance when a non-Telegram stage fails", async () => {
		const stderr: string[] = [];
		const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		try {
			await runUpdateRecoveryCommand(async () => {
				throw new Error("Post-update notify recovery failed: slack socket refused");
			});
			expect(process.exitCode).toBe(1);
			const out = stderr.join("");
			expect(out).toContain("slack socket refused");
			expect(out).toContain("gjc notify recovery");
			expect(out).not.toContain("gjc daemon stop telegram");
			expect(out).not.toContain("gjc daemon reload telegram");
		} finally {
			write.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
	});

	it("forwards update-recovery intent-only modes to the managed recovery runner", async () => {
		const received: Array<{
			retireOnly?: boolean;
			persistIntentOnly?: boolean;
			clearIntentOnly?: boolean;
			verbose?: boolean;
		}> = [];
		const record = async (options: {
			retireOnly?: boolean;
			persistIntentOnly?: boolean;
			clearIntentOnly?: boolean;
			verbose?: boolean;
		}): Promise<void> => {
			received.push(options);
		};
		await runUpdateRecoveryCommand(record, { persistIntentOnly: true });
		await runUpdateRecoveryCommand(record, { clearIntentOnly: true });
		await runUpdateRecoveryCommand(record);
		expect(received).toEqual([
			{ retireOnly: false, persistIntentOnly: true, clearIntentOnly: false, verbose: false },
			{ retireOnly: false, persistIntentOnly: false, clearIntentOnly: true, verbose: false },
			{ retireOnly: false, persistIntentOnly: false, clearIntentOnly: false, verbose: false },
		]);
	});

	const release = {
		tag: "v999.0.0",
		version: "999.0.0",
		registry: DEFAULT_NPM_REGISTRY,
		warnings: [],
	};

	describe("standalone migration preflight", () => {
		// The migration target lives in a real temporary install directory: the
		// preflight lock is acquired in that directory and must never create it.
		const standaloneRoot = fsNode.mkdtempSync(path.join(os.tmpdir(), "gjc-standalone-"));
		const target = {
			method: "migrate" as const,
			path: path.join(standaloneRoot, "gjc"),
			previousPath: path.join(standaloneRoot, "shim-gjc"),
		};

		it("verifies the release checksum before executing the migration target", async () => {
			const calls: string[] = [];
			const result = await verifyMigrationTargetForTest({
				runtimePath: target.path,
				verifyChecksum: async () => {
					calls.push("checksum");
				},
				verifyRuntime: async () => {
					calls.push("runtime");
					return { ok: true, actual: release.version, path: target.path };
				},
			});
			expect(calls).toEqual(["checksum", "runtime"]);
			expect(result).toEqual({ ok: true, actual: release.version, path: target.path });
		});

		it("holds the binary update lock across migration preflight", async () => {
			const root = await makeTempDir();
			const runtimePath = path.join(root, "gjc");
			const lockPath = path.join(root, ".gjc-install.lock");
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async () => release,
					resolveUpdateTarget: async () => ({ method: "migrate", path: runtimePath }),
					verifyMigrationTarget: async () => {
						expect(fsNode.existsSync(lockPath)).toBe(true);
						return { ok: true, actual: release.version, path: runtimePath };
					},
				},
			);
			expect(fsNode.existsSync(lockPath)).toBe(false);
		});

		it("does not execute a missing or tampered migration target when checksum verification fails", async () => {
			const calls: string[] = [];
			const result = await verifyMigrationTargetForTest({
				runtimePath: target.path,
				verifyChecksum: async () => {
					calls.push("checksum");
					throw new Error("checksum mismatch");
				},
				verifyRuntime: async () => {
					calls.push("runtime");
					return { ok: true, actual: release.version, path: target.path };
				},
			});
			expect(calls).toEqual(["checksum"]);
			expect(result).toEqual({ ok: false, path: target.path });
		});

		it("passes the release tag, binary asset, and target path to checksum verification", async () => {
			const checksumCalls: Array<{ tag: string; assetName: string; filePath: string }> = [];
			const result = await verifyMigrationTargetAdapterForTest({
				release,
				runtimePath: target.path,
				verifyChecksum: async options => {
					checksumCalls.push(options);
				},
				verifyRuntime: async (expectedVersion, runtimePath) => ({
					ok: true,
					actual: expectedVersion,
					path: runtimePath,
				}),
			});
			// Derive the expected asset from the production platform mapping so the
			// assertion stays host-faithful (including the Windows `.exe` name) and
			// fails loudly through the same unsupported-platform errors.
			const assetName = path.posix.basename(
				buildReleaseBinaryUrlForTest(release.version, process.platform, process.arch),
			);
			expect(checksumCalls).toEqual([{ tag: release.tag, assetName, filePath: target.path }]);
			expect(result).toEqual({ ok: true, actual: release.version, path: target.path });
		});

		it("keeps a checksum-valid but stale or smoke-failing target on the migration path", async () => {
			const calls: string[] = [];
			const result = await verifyMigrationTargetForTest({
				runtimePath: target.path,
				verifyChecksum: async () => {
					calls.push("checksum");
				},
				verifyRuntime: async () => {
					calls.push("runtime");
					return {
						ok: false,
						actual: release.version,
						path: target.path,
						smokeTestFailed: true,
					};
				},
			});
			expect(calls).toEqual(["checksum", "runtime"]);
			expect(result).toEqual({
				ok: false,
				actual: release.version,
				path: target.path,
				smokeTestFailed: true,
			});
		});

		it("skips update recovery and defaults refresh when the standalone target already verifies", async () => {
			const calls: string[] = [];
			const output: string[] = [];
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
				output.push(String(chunk));
				return true;
			});
			try {
				await runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => target,
						verifyMigrationTarget: async (expectedRelease, runtimePath) => {
							expect(expectedRelease).toEqual(release);
							expect(runtimePath).toBe(target.path);
							return { ok: true, actual: expectedRelease.version, path: runtimePath };
						},
						performUpdate: async () => {
							calls.push("update");
							return { ok: true, path: target.path };
						},
						runPostUpdateRecovery: async () => {
							calls.push("recovery");
						},
						refreshInstalledDefaultSkills: async () => {
							calls.push("refresh");
						},
					},
				);
				expect(calls).toEqual([]);
				expect(output.join("\n")).toContain(
					`Standalone gjc ${release.version} is already installed and verified at ${target.path}`,
				);
				expect(output.join("\n")).toContain("Shell activation is not verified");
				expect(output.join("\n")).toContain(`'${target.path}' --version`);
				expect(output.join("\n")).toContain("Only if resolution still selects another install");
				expect(output.join("\n")).not.toContain("shadows it on PATH");
				expect(output.join("\n")).not.toContain("Updated to");
				expect(stdoutSpy).toHaveBeenCalledTimes(2);
				expect(output.every(block => block.endsWith("\n"))).toBe(true);
				// Only the pre-existing version banner uses console; migration guidance must not.
				expect(logSpy).toHaveBeenCalledTimes(1);
				expect(String(logSpy.mock.calls[0]?.[0])).toContain("Current version:");
				expect(warnSpy).not.toHaveBeenCalled();
				expect(errorSpy).not.toHaveBeenCalled();
			} finally {
				logSpy.mockRestore();
				warnSpy.mockRestore();
				errorSpy.mockRestore();
				stdoutSpy.mockRestore();
			}
		});

		it.each([false, true])("distinguishes same-version migration from activation (existing=%s)", async existing => {
			const root = await makeTempDir();
			const runtimePath = path.join(root, "standalone space", "gjc");
			const shimPath = path.join(root, "shim-gjc");
			await fs.writeFile(shimPath, "package-manager shim");
			const output: string[] = [];
			const calls: string[] = [];
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				await runUpdateCommand(
					{ force: false, check: false },
					{
						writeStdout: text => output.push(text),
						getLatestRelease: async () => ({ ...release, tag: `v${VERSION}`, version: VERSION }),
						resolveUpdateTarget: async () => ({ method: "migrate", path: runtimePath, previousPath: shimPath }),
						verifyMigrationTarget: async () => ({ ok: existing, actual: VERSION, path: runtimePath }),
						performUpdate: async (selected, version) => {
							expect(selected).toEqual({ method: "migrate", path: runtimePath, previousPath: shimPath });
							expect(version).toBe(VERSION);
							calls.push("install");
							return { ok: true, actual: version, path: runtimePath };
						},
						runPostUpdateRecovery: async verifiedPath => {
							expect(verifiedPath).toBe(runtimePath);
							calls.push("recovery");
						},
						refreshInstalledDefaultSkills: async () => {
							calls.push("refresh");
						},
					},
				);
				expect(calls).toEqual(existing ? [] : ["install", "recovery", "refresh"]);
				expect(await fs.readFile(shimPath, "utf8")).toBe("package-manager shim");
				const text = output.join("\n");
				expect(text).toContain(existing ? "already installed and verified" : "is installed and verified");
				expect(text).toContain("Version unchanged");
				expect(text).toContain(`'${runtimePath}' --version`);
				expect(text).toContain("Shell activation is not verified");
				expect(text).toContain("Only if resolution still selects another install");
				if (process.platform !== "win32") {
					for (const command of ["type -a gjc", "command -v gjc", "hash -r (Bash)", "rehash (zsh)"]) {
						expect(text).toContain(command);
					}
				}
				expect(text).not.toContain("Updated to");
				expect(text).not.toContain("Restart gjc");
				expect(logSpy.mock.calls.flat().join("\n")).not.toContain("Standalone gjc");
				expect(logSpy.mock.calls.flat().join("\n")).not.toContain("Shell activation");
			} finally {
				logSpy.mockRestore();
			}
		});

		it("sanitizes migration paths without presenting altered paths as executable commands", async () => {
			const root = await makeTempDir();
			const runtimePath = path.join(root, "gjc\nunsafe\x1b[31m");
			const output: string[] = [];
			const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				await runUpdateCommand(
					{ force: false, check: false },
					{
						writeStdout: text => output.push(text),
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => ({ method: "migrate", path: runtimePath }),
						verifyMigrationTarget: async () => ({ ok: true, path: runtimePath }),
					},
				);
				expect(output.join("\n")).not.toContain(runtimePath);
				expect(output.join("\n")).toContain("displayed path was sanitized");
			} finally {
				logSpy.mockRestore();
			}
		});

		it.each([false, true])("keeps normal binary update/check behavior (check=%s)", async check => {
			const calls: string[] = [];
			const output: string[] = [];
			const logSpy = vi.spyOn(console, "log").mockImplementation(message => output.push(String(message)));
			try {
				await runUpdateCommand(
					{ force: false, check },
					{
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => ({ method: "binary", path: "/binary/gjc" }),
						verifyMigrationTarget: async () => {
							throw new Error("unexpected migration preflight");
						},
						performUpdate: async () => {
							calls.push("install");
							return { ok: true, path: "/binary/gjc" };
						},
						runPostUpdateRecovery: async () => {
							calls.push("recovery");
						},
						refreshInstalledDefaultSkills: async () => {
							calls.push("refresh");
						},
					},
				);
				expect(calls).toEqual(check ? [] : ["install", "recovery", "refresh"]);
				expect(output.join("\n")).toContain(`New version available: ${release.version}`);
				expect(output.filter(line => line.includes("Updated to"))).toHaveLength(check ? 0 : 1);
				expect(output.filter(line => line.includes("Restart gjc"))).toHaveLength(check ? 0 : 1);
				expect(output.join("\n")).not.toContain("Shell activation");
			} finally {
				logSpy.mockRestore();
			}
		});

		it("leaves a shim-first repeated invocation non-mutating after standalone verification", async () => {
			const calls: string[] = [];
			for (let attempt = 0; attempt < 2; attempt++) {
				await runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => target,
						verifyMigrationTarget: async () => {
							calls.push("verify standalone");
							return { ok: true, actual: release.version, path: target.path };
						},
						performUpdate: async () => {
							calls.push("update");
							return { ok: true, path: target.path };
						},
						runPostUpdateRecovery: async () => {
							calls.push("recovery");
						},
						refreshInstalledDefaultSkills: async () => {
							calls.push("refresh");
						},
					},
				);
			}
			expect(calls).toEqual(["verify standalone", "verify standalone"]);
		});

		it("reports a verified shadowed target in check mode without performing an update", async () => {
			const calls: string[] = [];
			await runUpdateCommand(
				{ force: false, check: true },
				{
					getLatestRelease: async () => release,
					resolveUpdateTarget: async () => target,
					verifyMigrationTarget: async () => {
						calls.push("verify");
						return { ok: true, actual: release.version, path: target.path };
					},
					performUpdate: async () => {
						calls.push("update");
						return { ok: true, path: target.path };
					},
				},
			);
			expect(calls).toEqual(["verify"]);
		});

		it("skips an already verified nightly migration target", async () => {
			const calls: string[] = [];
			const nightlyRelease = {
				...release,
				tag: "v999.0.0-nightly.20260828000000.1.gabcdef123456",
				version: "999.0.0-nightly.20260828000000.1.gabcdef123456",
			};
			await runUpdateCommand(
				{ force: false, check: false, channel: "nightly" },
				{
					getLatestRelease: async options => {
						expect(options?.channel).toBe("nightly");
						return nightlyRelease;
					},
					resolveUpdateTarget: async () => target,
					verifyMigrationTarget: async expectedRelease => {
						calls.push("verify");
						expect(expectedRelease).toEqual(nightlyRelease);
						return { ok: true, actual: nightlyRelease.version, path: target.path };
					},
					performUpdate: async () => {
						calls.push("update");
						return { ok: true, path: target.path };
					},
				},
			);
			expect(calls).toEqual(["verify"]);
		});

		it("migrates when the standalone target is stale or fails its smoke test", async () => {
			const calls: string[] = [];
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async () => release,
					resolveUpdateTarget: async () => target,
					verifyMigrationTarget: async () => ({
						ok: false,
						actual: release.version,
						path: target.path,
						smokeTestFailed: true,
					}),
					performUpdate: async () => {
						calls.push("update");
						return { ok: true, path: target.path };
					},
					runPostUpdateRecovery: async () => {
						calls.push("recovery");
					},
					refreshInstalledDefaultSkills: async () => {
						calls.push("refresh");
					},
				},
			);
			expect(calls).toEqual(["update", "recovery", "refresh"]);
		});

		it("does not preflight a migration target when the release decision is already up to date", async () => {
			const calls: string[] = [];
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async () => ({ ...release, version: "0.0.1" }),
					resolveUpdateTarget: async () => target,
					verifyMigrationTarget: async () => {
						calls.push("verify");
						return { ok: true, path: target.path };
					},
					performUpdate: async () => {
						calls.push("update");
						return { ok: true, path: target.path };
					},
				},
			);
			expect(calls).toEqual([]);
		});

		it("bypasses migration preflight when force is set", async () => {
			const calls: string[] = [];
			await runUpdateCommand(
				{ force: true, check: false },
				{
					getLatestRelease: async () => release,
					resolveUpdateTarget: async () => target,
					verifyMigrationTarget: async () => {
						calls.push("verify");
						return { ok: true, path: target.path };
					},
					performUpdate: async () => {
						calls.push("update");
						return { ok: true, path: target.path };
					},
					runPostUpdateRecovery: async () => {
						calls.push("recovery");
					},
					refreshInstalledDefaultSkills: async () => {
						calls.push("refresh");
					},
				},
			);
			expect(calls).toEqual(["update", "recovery", "refresh"]);
		});
	});

	function configuredSettings(overrides: Record<string, unknown> = {}): Settings {
		return Settings.isolated({
			"notifications.enabled": true,
			"notifications.telegram.enabled": true,
			"notifications.telegram.botToken": "telegram-secret",
			"notifications.telegram.chatId": "42",
			...overrides,
		} as never);
	}

	function settingsWithAgentDir(agentDir: string, overrides: Record<string, unknown> = {}): Settings {
		return new Proxy(configuredSettings(overrides), {
			get(target, property) {
				if (property === "getAgentDir") return () => agentDir;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as Settings;
	}

	it("executes recovery through the verified runtime with an argv array and propagates nonzero exits", async () => {
		const argv: Array<readonly string[]> = [];
		await runPostUpdateRecoveryForTest(
			"/verified path/gjc;not-a-shell",
			async args => {
				argv.push(args);
				return 0;
			},
			async () => true,
		);
		expect(argv).toEqual([["/verified path/gjc;not-a-shell", "update", "update-recovery"]]);
		await expect(
			runPostUpdateRecoveryForTest(
				"/verified/gjc",
				async () => 23,
				async () => true,
			),
		).rejects.toThrow("the verified installed runtime exited 23");
	});

	it("uses the bounded legacy handoff only when the verified target lacks update-recovery", async () => {
		const argv: string[][] = [];
		await runPostUpdateRecoveryForTest(
			"/older stable/gjc",
			async args => {
				argv.push(args);
				return 0;
			},
			async () => false,
			async () => ["discord"],
		);
		expect(argv).toEqual([
			["/older stable/gjc", "daemon", "stop", "--all", "--force"],
			["/older stable/gjc", "daemon", "reload", "discord"],
			["/older stable/gjc", "notify", "recovery"],
		]);
	});

	it("targets a Slack-only durable provider during legacy recovery", async () => {
		const argv: string[][] = [];
		await runPostUpdateRecoveryForTest(
			"/older stable/gjc",
			async args => {
				argv.push(args);
				return 0;
			},
			async () => false,
			async () => ["slack"],
		);
		expect(argv).toEqual([
			["/older stable/gjc", "daemon", "stop", "--all", "--force"],
			["/older stable/gjc", "daemon", "reload", "slack"],
			["/older stable/gjc", "notify", "recovery"],
		]);
	});

	it("keeps daemons retired and does not reload a consent-unaware legacy target while opted-out or unknown-consent hosts are live", async () => {
		const argv: string[][] = [];
		await expect(
			runPostUpdateRecoveryForTest(
				"/older stable/gjc",
				async args => {
					argv.push(args);
					return 0;
				},
				async () => false,
				async () => ["telegram", "discord"],
				async () => true,
			),
		).rejects.toThrow("legacy post-update daemon reload deferred");
		expect(argv).toEqual([["/older stable/gjc", "daemon", "stop", "--all", "--force"]]);
	});

	it("fails fast when a legacy recovery stage fails", async () => {
		const argv: string[][] = [];
		await expect(
			runPostUpdateRecoveryForTest(
				"/older/gjc",
				async args => {
					argv.push(args);
					return args[2] === "reload" ? 17 : 0;
				},
				async () => false,
				async () => ["slack"],
			),
		).rejects.toThrow("legacy post-update daemon reload exited 17");
		expect(argv).toEqual([
			["/older/gjc", "daemon", "stop", "--all", "--force"],
			["/older/gjc", "daemon", "reload", "slack"],
		]);
	});

	it("retires daemons only with the staged candidate and starts daemons only after the replacement verifies", async () => {
		const argv: string[][] = [];
		await runPreReplaceRetirementForTest(
			"/staged/candidate",
			async args => {
				argv.push(args);
				return 0;
			},
			async () => true,
		);
		expect(argv).toEqual([["/staged/candidate", "update", "update-recovery", "--retire-only"]]);
		await expect(
			runPreReplaceRetirementForTest(
				"/verified/gjc",
				async () => 29,
				async () => true,
			),
		).rejects.toThrow("pre-update daemon retirement exited 29");
	});

	it("falls back to a retirement-only daemon stop when the candidate predates --retire-only", async () => {
		const argv: string[][] = [];
		const results = (["telegram", "discord", "slack"] as const).map(kind => ({
			kind,
			action: "stop",
			ok: true,
			before: legacyStopStatus(kind),
			after: legacyStopStatus(kind),
		}));
		await runPreReplaceRetirementForTest(
			"/older/gjc",
			async args => {
				argv.push(args);
				return { exitCode: 0, stdout: JSON.stringify(results), stderr: "" };
			},
			async () => false,
		);
		expect(argv).toEqual([["/older/gjc", "daemon", "stop", "--all", "--force", "--json"]]);
	});

	it("serializes recovery intent publication and legacy retirement with startup recovery", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const stopEntered = Promise.withResolvers<void>();
		const releaseStop = Promise.withResolvers<void>();
		const calls: string[] = [];
		const results = (["telegram", "discord", "slack"] as const).map(kind => ({
			kind,
			action: "stop",
			ok: false,
			before: legacyStopStatus(kind),
			after: legacyStopStatus(kind),
		}));
		const retirement = runPreReplaceRetirementForTest(
			"/older/gjc",
			async args => {
				if (args[1] === "daemon") {
					calls.push("legacy-stop-start");
					stopEntered.resolve();
					await releaseStop.promise;
					calls.push("legacy-stop-end");
					return legacyStopFailureEnvelope(results);
				}
				return 0;
			},
			async () => false,
			settings,
		);
		try {
			await stopEntered.promise;
			expect(await hasDaemonRecoveryIntent(settings)).toBe(true);
			const recovery = recoverPendingDaemonRetirement(settings, {
				stopDaemon: async () => {
					calls.push("recovery-stop");
				},
				restartDaemon: async () => {
					calls.push("recovery-restart");
				},
				recoverNotifications: async () => {
					calls.push("recovery-recovery");
				},
			});
			await Bun.sleep(200);
			expect(calls).toEqual(["legacy-stop-start"]);
			releaseStop.resolve();
			await retirement;
			await recovery;
			expect(calls).toEqual([
				"legacy-stop-start",
				"legacy-stop-end",
				"recovery-stop",
				"recovery-restart",
				"recovery-recovery",
			]);
			expect(await hasDaemonRecoveryIntent(settings)).toBe(false);
		} finally {
			releaseStop.resolve();
			await retirement.catch(() => undefined);
		}
	});

	it("rejects a zero-exit legacy stop without verified stopped final health", async () => {
		const results = [
			{
				kind: "telegram",
				action: "stop",
				ok: true,
				before: legacyStopStatus("telegram", { configured: true, health: "running" }),
				after: legacyStopStatus("telegram", { configured: true, health: "running" }),
			},
			...(["discord", "slack"] as const).map(kind => ({
				kind,
				action: "stop",
				ok: true,
				before: legacyStopStatus(kind),
				after: legacyStopStatus(kind),
			})),
		];
		await expect(
			runPreReplaceRetirementForTest(
				"/older/gjc",
				async () => ({ exitCode: 0, stdout: JSON.stringify(results), stderr: "" }),
				async () => false,
			),
		).rejects.toThrow("exited 0 without verified stopped final state");
		await expect(
			runPreReplaceRetirementForTest(
				"/older/gjc",
				async () => 0,
				async () => false,
			),
		).rejects.toThrow("exited 0 without verified stopped final state");
	});

	it("accepts a zero-exit legacy stop only when every result proves a stopped or unconfigured final state", async () => {
		const results = [
			{
				kind: "telegram",
				action: "stop",
				ok: true,
				before: legacyStopStatus("telegram", { configured: true, health: "running", pid: 4242 }),
				after: legacyStopStatus("telegram", { configured: true, health: "stopped", pid: 4242 }),
			},
			...(["discord", "slack"] as const).map(kind => ({
				kind,
				action: "stop",
				ok: true,
				before: legacyStopStatus(kind),
				after: legacyStopStatus(kind),
			})),
		];
		await runPreReplaceRetirementForTest(
			"/older/gjc",
			async () => ({ exitCode: 0, stdout: JSON.stringify(results), stderr: "" }),
			async () => false,
		);
	});

	function legacyStopStatus(kind: "telegram" | "discord" | "slack", overrides: Record<string, unknown> = {}) {
		return {
			kind,
			configured: false,
			health: "not_configured",
			runtime: { mode: "compiled", execPath: "/older/gjc", reloadPicksUpSourceEdits: false },
			...overrides,
		};
	}

	function legacyStopFailureEnvelope(results: Array<Record<string, unknown>>): {
		exitCode: number;
		stdout: string;
		stderr: string;
	} {
		return {
			exitCode: 1,
			stdout: JSON.stringify({
				schema: "gjc.command-error",
				version: 1,
				ok: false,
				command: ["daemon", "stop"],
				error: { code: "daemon_mixed", partialResults: results },
				omittedOptional: [],
				complete: true,
				evidence: { status: "inline" },
				continuation: null,
			}),
			stderr: "",
		};
	}

	it("accepts a verified legacy all-unconfigured stop no-op when retiring before replacement", async () => {
		const argv: string[][] = [];
		const results = (["telegram", "discord", "slack"] as const).map(kind => ({
			kind,
			action: "stop",
			ok: false,
			before: legacyStopStatus(kind),
			after: legacyStopStatus(kind),
		}));
		await runPreReplaceRetirementForTest(
			"/older/gjc",
			async args => {
				argv.push(args);
				return legacyStopFailureEnvelope(results);
			},
			async () => false,
		);
		expect(argv).toEqual([["/older/gjc", "daemon", "stop", "--all", "--force", "--json"]]);
	});

	it("accepts a mixed legacy retirement when the configured target stopped and unconfigured targets have no owner", async () => {
		const argv: string[][] = [];
		const results = [
			{
				kind: "telegram",
				action: "stop",
				ok: true,
				before: legacyStopStatus("telegram", {
					configured: true,
					health: "running",
					pid: 4242,
					ownerId: "owner-1",
				}),
				after: legacyStopStatus("telegram", { configured: true, health: "stopped", pid: 4242, ownerId: "owner-1" }),
			},
			...(["discord", "slack"] as const).map(kind => ({
				kind,
				action: "stop",
				ok: false,
				before: legacyStopStatus(kind),
				after: legacyStopStatus(kind),
			})),
		];
		await runPreReplaceRetirementForTest(
			"/older/gjc",
			async args => {
				argv.push(args);
				return legacyStopFailureEnvelope(results);
			},
			async () => false,
		);
		expect(argv).toEqual([["/older/gjc", "daemon", "stop", "--all", "--force", "--json"]]);
	});

	it("rejects a mixed legacy retirement when a successful stop still reports a live owner", async () => {
		const results = [
			{
				kind: "telegram",
				action: "stop",
				ok: true,
				before: legacyStopStatus("telegram", {
					configured: true,
					health: "running",
					pid: 4242,
					ownerId: "owner-1",
				}),
				after: legacyStopStatus("telegram", { configured: true, health: "running", pid: 4242, ownerId: "owner-1" }),
			},
			...(["discord", "slack"] as const).map(kind => ({
				kind,
				action: "stop",
				ok: false,
				before: legacyStopStatus(kind),
				after: legacyStopStatus(kind),
			})),
		];
		await expect(
			runPreReplaceRetirementForTest(
				"/older/gjc",
				async () => legacyStopFailureEnvelope(results),
				async () => false,
			),
		).rejects.toThrow("pre-update daemon stop exited 1");
	});

	it("rejects a legacy stop failure when a live daemon owner cannot be retired", async () => {
		const results = [
			{
				kind: "telegram",
				action: "stop",
				ok: false,
				before: legacyStopStatus("telegram", {
					configured: true,
					health: "running",
					pid: 4242,
					ownerId: "owner-1",
				}),
				after: legacyStopStatus("telegram", {
					configured: true,
					health: "running",
					pid: 4242,
					ownerId: "owner-1",
				}),
			},
			...(["discord", "slack"] as const).map(kind => ({
				kind,
				action: "stop",
				ok: false,
				before: legacyStopStatus(kind),
				after: legacyStopStatus(kind),
			})),
		];
		await expect(
			runPreReplaceRetirementForTest(
				"/older/gjc",
				async () => legacyStopFailureEnvelope(results),
				async () => false,
			),
		).rejects.toThrow("pre-update daemon stop exited 1");
	});

	it("rejects a legacy stop failure with unverifiable output", async () => {
		await expect(
			runPreReplaceRetirementForTest(
				"/older/gjc",
				async () => ({ exitCode: 1, stdout: "old daemon did not exit after SIGKILL\n", stderr: "" }),
				async () => false,
			),
		).rejects.toThrow("pre-update daemon stop exited 1");
	});

	it("uses canonical global provider completeness, including globally disabled configured credentials", () => {
		expect(hasManagedNotifySetup(Settings.isolated())).toBe(false);
		expect(hasManagedNotifySetup(configuredSettings({ "notifications.enabled": false }))).toBe(true);
		expect(hasManagedNotifySetup(configuredSettings({ "notifications.telegram.enabled": false }))).toBe(false);
		expect(
			hasManagedNotifySetup(
				configuredSettings({
					"notifications.telegram.botToken": " ",
					"notifications.discord.enabled": true,
				}),
			),
		).toBe(false);
		expect(
			hasManagedNotifySetup(
				configuredSettings({
					"notifications.discord.enabled": true,
					"notifications.discord.botToken": "discord-secret",
					"notifications.discord.applicationId": "app",
					"notifications.discord.guildId": "guild",
					"notifications.discord.parentChannelId": "channel",
					"notifications.telegram.enabled": "malformed",
				}),
			),
		).toBe(true);
	});

	it.each(["binary", "bun", "npm"] as const)("runs the verified %s lifecycle in exact order", async method => {
		const calls: string[] = [];
		const target =
			method === "binary"
				? { method, path: "/verified/gjc" }
				: method === "npm"
					? { method, packageName: "gajae-code" }
					: { method };
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => target,
				performUpdate: async () => {
					calls.push("verified install");
					return { ok: true, path: "/verified/gjc" };
				},
				runPostUpdateRecovery: async runtimePath => {
					expect(runtimePath).toBe("/verified/gjc");
					await runManagedNotifyRecovery({
						settings: async () => configuredSettings({ "notifications.enabled": false }),
						stopDaemon: async settings => {
							expect(settings).toBeDefined();
							calls.push("stop --force");
						},
						restartDaemon: async () => {
							calls.push("restart");
						},
						recoverNotifications: async () => {
							calls.push("notify recovery");
						},
					});
				},
				refreshInstalledDefaultSkills: async () => {
					calls.push("refresh defaults");
				},
			},
		);
		expect(calls).toEqual(["verified install", "stop --force", "restart", "notify recovery", "refresh defaults"]);
	});

	it.each([
		["stop", ["verified install", "stop --force"]],
		["restart", ["verified install", "stop --force", "restart"]],
		["recovery", ["verified install", "stop --force", "restart", "notify recovery"]],
	] as [string, string[]][])("fails closed after %s lifecycle failure", async (failure, expectedCalls) => {
		const calls: string[] = [];
		const errors: string[] = [];
		const exits: number[] = [];
		const sentinel = new Error("exit");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => errors.push(String(message)));
		try {
			await expect(
				runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => ({ method: "bun" }),
						performUpdate: async () => {
							calls.push("verified install");
							return { ok: true, path: "/verified/gjc" };
						},
						runPostUpdateRecovery: async () =>
							await runManagedNotifyRecovery({
								settings: async () => configuredSettings(),
								stopDaemon: async () => {
									calls.push("stop --force");
									if (failure === "stop") throw new Error("stop failed");
								},
								restartDaemon: async () => {
									calls.push("restart");
									if (failure === "restart") throw new Error("restart failed");
								},
								recoverNotifications: async () => {
									calls.push("notify recovery");
									if (failure === "recovery") throw new Error("recovery failed");
								},
							}),
						refreshInstalledDefaultSkills: async () => {
							calls.push("refresh defaults");
						},
						exit: code => {
							exits.push(code);
							throw sentinel;
						},
					},
				),
			).rejects.toBe(sentinel);
			expect(calls).toEqual(expectedCalls);
			expect(exits).toEqual([1]);
			const stage =
				failure === "stop" ? "daemon stop --force" : failure === "restart" ? "daemon restart" : "notify recovery";
			expect(errors.join("\n")).toContain(`Post-update ${stage} failed`);
			expect(errors.join("\n")).not.toContain("telegram-secret");
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("reports recovery failure as partial success after the installed runtime verifies", async () => {
		const errors: string[] = [];
		const sentinel = new Error("exit");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => errors.push(String(message)));
		try {
			await expect(
				runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => release,
						resolveUpdateTarget: async () => ({ method: "bun" }),
						performUpdate: async () => ({ ok: true, path: "/verified/gjc" }),
						runPostUpdateRecovery: async () => {
							throw new Error("restart failed");
						},
						exit: () => {
							throw sentinel;
						},
					},
				),
			).rejects.toBe(sentinel);
			expect(errors.join("\n")).toContain(
				"Updated to 999.0.0, but post-update recovery failed: Error: restart failed",
			);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("does not initialize notification recovery for checks, up-to-date responses, failed installs, or missing verified runtime identity", async () => {
		let settingsCalls = 0;
		const lifecycle = {
			runPostUpdateRecovery: async () => {
				settingsCalls += 1;
			},
		};
		await runUpdateCommand(
			{ force: false, check: true },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
				...lifecycle,
			},
		);
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => ({ ...release, version: "0.0.1" }),
				resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
				...lifecycle,
			},
		);
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "bun" }),
				performUpdate: async () => {
					throw new Error("rollback verified");
				},
				...lifecycle,
				exit: () => undefined as never,
			},
		);
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "bun" }),
				performUpdate: async () => {},
				...lifecycle,
			},
		);
		expect(settingsCalls).toBe(0);
	});

	it("retires stale daemons and recovers state even when no managed notification setup exists", async () => {
		const calls: string[] = [];
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "bun" }),
				performUpdate: async () => ({ ok: true, path: "/verified/gjc" }),
				runPostUpdateRecovery: async runtimePath => {
					expect(runtimePath).toBe("/verified/gjc");
					await runManagedNotifyRecovery({
						settings: async () => Settings.isolated(),
						stopDaemon: async () => {
							calls.push("stop");
						},
						restartDaemon: async () => {
							calls.push("restart");
						},
						recoverNotifications: async () => {
							calls.push("recovery");
						},
					});
				},
			},
		);
		expect(calls).toEqual(["stop", "recovery"]);
	});

	it("clears the observed recovery intent but preserves a newer generation written during post-update recovery", async () => {
		const clearRoot = await makeTempDir();
		const clearSettings = settingsWithAgentDir(clearRoot);
		await writeDaemonRecoveryIntent(clearSettings);
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "bun" }),
				performUpdate: async () => ({ ok: true, path: "/verified/gjc" }),
				settings: async () => clearSettings,
				runPostUpdateRecovery: async () => {},
				refreshInstalledDefaultSkills: async () => {},
			},
		);
		expect(await hasDaemonRecoveryIntent(clearSettings)).toBe(false);

		const replacedRoot = await makeTempDir();
		const replacedSettings = settingsWithAgentDir(replacedRoot);
		await writeDaemonRecoveryIntent(replacedSettings);
		const initialIntent = await fs.readFile(daemonRecoveryIntentPath(replacedSettings), "utf8");
		await runUpdateCommand(
			{ force: false, check: false },
			{
				getLatestRelease: async () => release,
				resolveUpdateTarget: async () => ({ method: "bun" }),
				performUpdate: async () => ({ ok: true, path: "/verified/gjc" }),
				settings: async () => replacedSettings,
				runPostUpdateRecovery: async () => {
					await writeDaemonRecoveryIntent(replacedSettings);
				},
				refreshInstalledDefaultSkills: async () => {},
			},
		);
		expect(await hasDaemonRecoveryIntent(replacedSettings)).toBe(true);
		expect(await fs.readFile(daemonRecoveryIntentPath(replacedSettings), "utf8")).not.toBe(initialIntent);
	});

	it("production stop targets every daemon kind independently of provider configuration", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async cmd => {
			calls.push(cmd as unknown as Record<string, unknown>);
		});
		try {
			await runManagedNotifyRecovery({
				settings: async () => Settings.isolated(),
				recoverNotifications: async () => {},
			});
		} finally {
			stopSpy.mockRestore();
		}
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ action: "stop", all: true, force: true });
	});

	it("warns about live legacy session hosts whose notification consent is unknown", async () => {
		const root = await makeTempDir();
		const agentDir = path.join(root, ".gjc", "agent");
		const locator = await resolveSessionLocator(root, path.join(root, ".gjc", "state"));
		const index = await new SessionIndex(agentDir).open();
		for (const [sessionId, notificationsOptOut] of [
			["legacy-eligible", undefined],
			["legacy-opted-out", undefined],
			["current-eligible", false],
			["current-opted-out", true],
		] as const) {
			await index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 1,
				pid: process.pid,
				...(notificationsOptOut === undefined ? {} : { notificationsOptOut }),
			});
		}
		const settings = new Proxy(
			Settings.isolated({
				"notifications.enabled": true,
				"notifications.telegram.enabled": true,
				"notifications.telegram.botToken": "telegram-secret",
				"notifications.telegram.chatId": "42",
			} as never),
			{
				get(target, property) {
					if (property === "getAgentDir") return () => agentDir;
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			},
		) as Settings;
		expect(await inspectLiveLegacyNotificationHosts(settings)).toEqual([
			{ sessionId: "legacy-eligible", pid: process.pid },
			{ sessionId: "legacy-opted-out", pid: process.pid },
		]);
		expect(await index.listLiveNotificationConsentUnsafeHosts()).toEqual([
			{ sessionId: "current-opted-out", pid: process.pid, notificationsOptOut: true },
			{ sessionId: "legacy-eligible", pid: process.pid },
			{ sessionId: "legacy-opted-out", pid: process.pid },
		]);

		const warnings: string[] = [];
		const calls: string[] = [];
		await runManagedNotifyRecovery({
			settings: async () => settings,
			stopDaemon: async () => {
				calls.push("stop");
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
			writeRecoveryWarning: message => {
				warnings.push(message);
			},
		});
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("legacy-eligible");
		expect(warnings[0]).toContain("legacy-opted-out");
		expect(warnings[0]).toContain("Restart those session hosts");
		expect(warnings[0]).not.toContain("current-eligible");
		expect(warnings[0]).not.toContain("current-opted-out");

		const retireOnlyWarnings: string[] = [];
		await runManagedNotifyRecovery(
			{
				settings: async () => settings,
				stopDaemon: async () => {},
				writeRecoveryWarning: message => {
					retireOnlyWarnings.push(message);
				},
			},
			{ retireOnly: true },
		);
		expect(retireOnlyWarnings).toEqual([]);
	});

	it("retire-only recovery stops daemons without restarting or running notify recovery", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const calls: string[] = [];
		let intentPresentDuringStop = false;
		await runManagedNotifyRecovery(
			{
				settings: async () => settings,
				stopDaemon: async () => {
					calls.push("stop");
					intentPresentDuringStop = await hasDaemonRecoveryIntent(settings);
				},
				restartDaemon: async () => {
					calls.push("restart");
				},
				recoverNotifications: async () => {
					calls.push("recovery");
				},
			},
			{ retireOnly: true },
		);
		expect(calls).toEqual(["stop"]);
		expect(intentPresentDuringStop).toBe(true);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(true);
	});

	it("authorizes the durable startup fence only during full recovery restart", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		await writeDaemonRecoveryIntent(settings);
		const previous = process.env[DAEMON_RECOVERY_RESTART_ENV];
		delete process.env[DAEMON_RECOVERY_RESTART_ENV];
		let restartGrant: string | undefined;
		try {
			await runManagedNotifyRecovery({
				settings: async () => settings,
				stopDaemon: async () => {},
				restartDaemon: async () => {
					restartGrant = process.env[DAEMON_RECOVERY_RESTART_ENV];
				},
				recoverNotifications: async () => {},
			});
		} finally {
			if (previous === undefined) delete process.env[DAEMON_RECOVERY_RESTART_ENV];
			else process.env[DAEMON_RECOVERY_RESTART_ENV] = previous;
		}
		expect(restartGrant).toBe("1");
		expect(process.env[DAEMON_RECOVERY_RESTART_ENV]).toBe(previous);
	});

	it("full recovery consumes a pending retirement intent and failure preserves it for the next start", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		await writeDaemonRecoveryIntent(settings);
		const calls: string[] = [];
		await runManagedNotifyRecovery({
			settings: async () => settings,
			stopDaemon: async () => {
				calls.push("stop");
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
		});
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);

		await writeDaemonRecoveryIntent(settings);
		await expect(
			runManagedNotifyRecovery({
				settings: async () => settings,
				stopDaemon: async () => {
					throw new Error("stop failed");
				},
			}),
		).rejects.toThrow("stop failed");
		expect(await hasDaemonRecoveryIntent(settings)).toBe(true);
		await clearDaemonRecoveryIntent(settings);
	});

	it("consumes a pending retirement intent idempotently on normal startup recovery", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const calls: string[] = [];
		const deps = {
			stopDaemon: async () => {
				calls.push("stop");
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
		};
		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(false);
		expect(calls).toEqual([]);

		await writeDaemonRecoveryIntent(settings);
		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(true);
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);

		calls.length = 0;
		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(false);
		expect(calls).toEqual([]);
	});

	it("stale startup recovery preserves a newer updater intent written during recovery", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const calls: string[] = [];
		let replaced = false;
		let newerGenerationPresent = false;
		const deps = {
			stopDaemon: async () => {
				calls.push("stop");
				if (!replaced) {
					replaced = true;
					await writeDaemonRecoveryIntent(settings);
					newerGenerationPresent = true;
				}
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
		};
		await writeDaemonRecoveryIntent(settings);
		const initialIntent = await fs.readFile(daemonRecoveryIntentPath(settings), "utf8");

		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(true);
		expect(newerGenerationPresent).toBe(true);
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		// The updater interrupted before its own post-update recovery must still
		// leave the newer marker for the next startup to consume.
		expect(await hasDaemonRecoveryIntent(settings)).toBe(true);
		expect(await fs.readFile(daemonRecoveryIntentPath(settings), "utf8")).not.toBe(initialIntent);

		calls.length = 0;
		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(true);
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);
	});

	it("persists and clears intent without touching daemons, and startup recovery consumes a persisted intent", async () => {
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const calls: string[] = [];
		const deps = {
			settings: async () => settings,
			stopDaemon: async () => {
				calls.push("stop");
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
		};
		await runManagedNotifyRecovery(deps, { persistIntentOnly: true });
		expect(calls).toEqual([]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(true);

		await runManagedNotifyRecovery(deps, { clearIntentOnly: true });
		expect(calls).toEqual([]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);

		await runManagedNotifyRecovery(deps, { persistIntentOnly: true });
		expect(await recoverPendingDaemonRetirement(settings, deps)).toBe(true);
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);
	});

	it("stops quarantined or disabled configured daemons without restarting them", async () => {
		const calls: string[] = [];
		await runManagedNotifyRecovery({
			settings: async () => configuredSettings({ "notifications.telegram.enabled": false }),
			stopDaemon: async () => {
				calls.push("stop");
			},
			restartDaemon: async () => {
				calls.push("restart");
			},
			recoverNotifications: async () => {
				calls.push("recovery");
			},
		});
		expect(calls).toEqual(["stop", "recovery"]);
	});

	it("retires daemons with the staged candidate before replacing and starts them only after installed verification", async () => {
		const root = await makeTempDir();
		const targetPath = path.join(root, "gjc");
		const oldBinary = "#!/bin/sh\nexit 0\n";
		const newBinary = '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'gjc/999.0.0\\n\'; exit 0; fi\nexit 0\n';
		await writeFixtureFile(targetPath, oldBinary);
		const binaryUrl = buildReleaseBinaryUrlForTest("999.0.0");
		const binaryName = path.basename(new URL(binaryUrl).pathname);
		const digest = createHash("sha256").update(newBinary).digest("hex");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | Request | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === binaryUrl) return new Response(newBinary, { status: 200 });
			if (url.endsWith("/gajae-release-binaries.sha256"))
				return new Response(`${digest}  ${binaryName}\n`, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const retirement: Array<{ path: string; target: string; candidate: string }> = [];
		const recovery: Array<{ path: string; target: string }> = [];
		try {
			await runUpdateCommand(
				{ force: true, check: false },
				{
					getLatestRelease: async () => ({
						tag: "v999.0.0",
						version: "999.0.0",
						registry: DEFAULT_NPM_REGISTRY,
						warnings: [],
					}),
					resolveUpdateTarget: async () => ({ method: "binary", path: targetPath }),
					runPreReplaceRetirement: async runtimePath => {
						retirement.push({
							path: runtimePath,
							target: await fs.readFile(targetPath, "utf8"),
							candidate: await fs.readFile(runtimePath, "utf8"),
						});
					},
					runPostUpdateRecovery: async runtimePath => {
						recovery.push({ path: runtimePath, target: await fs.readFile(targetPath, "utf8") });
					},
					refreshInstalledDefaultSkills: async () => {},
				},
			);
		} finally {
			fetchSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}

		expect(retirement).toHaveLength(1);
		expect(retirement[0]!.path).not.toBe(targetPath);
		expect(retirement[0]!.path).toMatch(/\.new\./u);
		expect(retirement[0]!.target).toBe(oldBinary);
		expect(retirement[0]!.candidate).toBe(newBinary);
		expect(recovery).toEqual([{ path: targetPath, target: newBinary }]);
		expect(await fs.readFile(targetPath, "utf8")).toBe(newBinary);
	});

	it("keeps the existing binary when pre-replace retirement fails", async () => {
		const root = await makeTempDir();
		const targetPath = path.join(root, "gjc");
		const oldBinary = "#!/bin/sh\nexit 0\n";
		const newBinary = '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'gjc/999.0.0\\n\'; exit 0; fi\nexit 0\n';
		await writeFixtureFile(targetPath, oldBinary);
		const binaryUrl = buildReleaseBinaryUrlForTest("999.0.0");
		const binaryName = path.basename(new URL(binaryUrl).pathname);
		const digest = createHash("sha256").update(newBinary).digest("hex");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | Request | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === binaryUrl) return new Response(newBinary, { status: 200 });
			if (url.endsWith("/gajae-release-binaries.sha256"))
				return new Response(`${digest}  ${binaryName}\n`, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		const recoveryPaths: string[] = [];
		const retirementSteps: string[] = [];
		const settings = settingsWithAgentDir(root);
		let intentDuringRetirement = false;
		try {
			await expect(
				runUpdateCommand(
					{ force: true, check: false },
					{
						settings: async () => settings,
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "binary", path: targetPath }),
						runPreReplaceRetirement: async () => {
							intentDuringRetirement = await hasDaemonRecoveryIntent(settings);
							retirementSteps.push("stopped:telegram");
							throw new Error("daemon retirement blocked");
						},
						runPostUpdateRecovery: async runtimePath => {
							recoveryPaths.push(runtimePath);
						},
						refreshInstalledDefaultSkills: async () => {},
						recordTelemetryEvent: () => {},
						exit: () => {
							throw new Error("exit called");
						},
					},
				),
			).rejects.toThrow("exit called");
			expect(errorSpy.mock.calls.flat().join("\n")).toContain("daemon retirement blocked");
			expect(intentDuringRetirement).toBe(true);
			expect(retirementSteps).toEqual(["stopped:telegram"]);
			expect(recoveryPaths).toEqual([targetPath]);
			expect(await hasDaemonRecoveryIntent(settings)).toBe(false);
		} finally {
			fetchSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
		expect(await fs.readFile(targetPath, "utf8")).toBe(oldBinary);
	});

	it("preserves the daemon recovery intent across an interrupted retirement and consumes it on the next start", async () => {
		const root = await makeTempDir();
		const targetPath = path.join(root, "gjc");
		const oldBinary = "#!/bin/sh\nexit 0\n";
		const newBinary = '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'gjc/999.0.0\\n\'; exit 0; fi\nexit 0\n';
		await writeFixtureFile(targetPath, oldBinary);
		const binaryUrl = buildReleaseBinaryUrlForTest("999.0.0");
		const binaryName = path.basename(new URL(binaryUrl).pathname);
		const digest = createHash("sha256").update(newBinary).digest("hex");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | Request | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === binaryUrl) return new Response(newBinary, { status: 200 });
			if (url.endsWith("/gajae-release-binaries.sha256"))
				return new Response(`${digest}  ${binaryName}\n`, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		const settings = settingsWithAgentDir(root);
		let intentDuringRetirement = false;
		try {
			await expect(
				runUpdateCommand(
					{ force: true, check: false },
					{
						settings: async () => settings,
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "binary", path: targetPath }),
						runPreReplaceRetirement: async () => {
							intentDuringRetirement = await hasDaemonRecoveryIntent(settings);
							throw new Error("simulated interruption after retirement");
						},
						runPostUpdateRecovery: async () => {
							throw new Error("simulated process interruption before recovery");
						},
						refreshInstalledDefaultSkills: async () => {},
						recordTelemetryEvent: () => {},
						exit: () => {
							throw new Error("exit called");
						},
					},
				),
			).rejects.toThrow("exit called");
			expect(intentDuringRetirement).toBe(true);
			expect(await hasDaemonRecoveryIntent(settings)).toBe(true);
		} finally {
			fetchSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
		expect(await fs.readFile(targetPath, "utf8")).toBe(oldBinary);

		const calls: string[] = [];
		expect(
			await recoverPendingDaemonRetirement(settings, {
				stopDaemon: async () => {
					calls.push("stop");
				},
				restartDaemon: async () => {
					calls.push("restart");
				},
				recoverNotifications: async () => {
					calls.push("recovery");
				},
			}),
		).toBe(true);
		expect(calls).toEqual(["stop", "restart", "recovery"]);
		expect(await hasDaemonRecoveryIntent(settings)).toBe(false);
	});

	it("restores old-runtime notification service when replacement verification rolls back", async () => {
		const root = await makeTempDir();
		const targetPath = path.join(root, "gjc");
		const oldBinary = "#!/bin/sh\nexit 0\n";
		const newBinary = '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'gjc/1.0.0\\n\'; exit 0; fi\nexit 0\n';
		await writeFixtureFile(targetPath, oldBinary);
		const binaryUrl = buildReleaseBinaryUrlForTest("999.0.0");
		const binaryName = path.basename(new URL(binaryUrl).pathname);
		const digest = createHash("sha256").update(newBinary).digest("hex");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | Request | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === binaryUrl) return new Response(newBinary, { status: 200 });
			if (url.endsWith("/gajae-release-binaries.sha256"))
				return new Response(`${digest}  ${binaryName}\n`, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		let retirementCalls = 0;
		const recoveryPaths: string[] = [];
		try {
			await expect(
				runUpdateCommand(
					{ force: true, check: false },
					{
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "binary", path: targetPath }),
						runPreReplaceRetirement: async () => {
							retirementCalls += 1;
						},
						runPostUpdateRecovery: async runtimePath => {
							recoveryPaths.push(runtimePath);
						},
						refreshInstalledDefaultSkills: async () => {},
						recordTelemetryEvent: () => {},
						exit: () => {
							throw new Error("exit called");
						},
					},
				),
			).rejects.toThrow("exit called");
			expect(retirementCalls).toBe(1);
			expect(recoveryPaths).toEqual([targetPath]);
		} finally {
			fetchSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
		expect(await fs.readFile(targetPath, "utf8")).toBe(oldBinary);
	});

	it("recovers notification service through the package-manager runtime when a fresh migration fails", async () => {
		const root = await makeTempDir();
		const targetPath = path.join(root, "standalone", "gjc");
		const previousPath = path.join(root, "bin", "gjc");
		const oldBinary = "#!/bin/sh\nexit 0\n";
		const newBinary = '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'gjc/1.0.0\\n\'; exit 0; fi\nexit 0\n';
		await fs.mkdir(path.dirname(previousPath), { recursive: true });
		await writeFixtureFile(previousPath, oldBinary);
		const binaryUrl = buildReleaseBinaryUrlForTest("999.0.0");
		const binaryName = path.basename(new URL(binaryUrl).pathname);
		const digest = createHash("sha256").update(newBinary).digest("hex");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | Request | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === binaryUrl) return new Response(newBinary, { status: 200 });
			if (url.endsWith("/gajae-release-binaries.sha256"))
				return new Response(`${digest}  ${binaryName}\n`, { status: 200 });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		let retirementCalls = 0;
		const recoveryPaths: string[] = [];
		try {
			await expect(
				runUpdateCommand(
					{ force: true, check: false },
					{
						getLatestRelease: async () => ({
							tag: "v999.0.0",
							version: "999.0.0",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "migrate", path: targetPath, previousPath }),
						runPreReplaceRetirement: async () => {
							retirementCalls += 1;
						},
						runPostUpdateRecovery: async runtimePath => {
							recoveryPaths.push(runtimePath);
						},
						refreshInstalledDefaultSkills: async () => {},
						recordTelemetryEvent: () => {},
						exit: () => {
							throw new Error("exit called");
						},
					},
				),
			).rejects.toThrow("exit called");
			expect(retirementCalls).toBe(1);
			expect(recoveryPaths).toEqual([previousPath]);
		} finally {
			fetchSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
			process.exitCode = priorExitCode ?? 0;
		}
		expect(await Bun.file(targetPath).exists()).toBe(false);
		expect(await fs.readFile(previousPath, "utf8")).toBe(oldBinary);
	});

	function recoveryReport(overrides: Partial<NotificationRecoveryReport> = {}): NotificationRecoveryReport {
		return {
			endpointsScanned: 0,
			endpointsRemoved: [],
			endpointsKept: 0,
			endpointsCleanupFailures: 0,
			endpointsUnreadable: 0,
			debrisRemoved: [],
			debrisKept: 0,
			debrisFailures: 0,
			daemon: { action: "none", detail: "no daemon ownership record", ownerId: undefined, pid: undefined },
			...overrides,
		};
	}

	function daemonStatus(kind: DaemonKind, health: DaemonHealth, pid?: number): DaemonStatus {
		return {
			kind,
			configured: health !== "not_configured",
			health,
			...(pid !== undefined ? { pid, ownerId: `owner-${pid}`, startedAt: pid } : {}),
			runtime: { mode: "source", execPath: "/usr/bin/bun", reloadPicksUpSourceEdits: true },
		};
	}

	function noRunningStopResults(): DaemonOperationResult[] {
		return (["telegram", "discord", "slack"] as const).map(kind => {
			const status = daemonStatus(kind, "stopped");
			return {
				kind,
				action: "stop",
				ok: true,
				message: `no running ${kind} daemon`,
				stoppedOwner: false,
				before: status,
				after: status,
				warnings: [],
			};
		});
	}

	function stopResult(kind: DaemonKind, stopped: boolean): DaemonOperationResult {
		return {
			kind,
			action: "stop",
			ok: true,
			message: stopped ? `stopped ${kind} daemon` : `no running ${kind} daemon`,
			stoppedOwner: stopped,
			before: daemonStatus(kind, stopped ? "running" : "stopped", stopped ? 111 : undefined),
			after: daemonStatus(kind, "stopped"),
			warnings: [],
		};
	}

	function reloadResult(
		kind: DaemonKind,
		message: string,
		before: DaemonStatus,
		after: DaemonStatus,
	): DaemonOperationResult {
		return { kind, action: "reload", ok: true, message, before, after, warnings: [] };
	}

	it("keeps a successful no-op recovery quiet by default and shows full detail with verbose", async () => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (_cmd, deps) => {
			const results = noRunningStopResults();
			deps?.onResults?.(results);
			deps?.writeStdout?.(`${results.map(r => `${r.kind} stop: ok — ${r.message}`).join("\n")}\n`);
		});
		const reportSpy = vi.spyOn(notificationService, "recoverNotifications").mockResolvedValue(recoveryReport());
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings });
			expect(stdout.join("")).toBe("");
			await runManagedNotifyRecovery({ settings: async () => settings }, { verbose: true });
			const verbose = stdout.join("");
			expect(verbose).toContain("telegram stop: ok — no running telegram daemon");
			expect(verbose).toContain("Notification recovery");
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it("prints one short line for a stopped daemon and never duplicates it across phases", async () => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		let call = 0;
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (cmd, deps) => {
			call += 1;
			const results =
				cmd.action === "stop" && call === 1
					? [stopResult("telegram", true), ...noRunningStopResults().slice(1)]
					: cmd.action === "restart"
						? [
								reloadResult(
									"telegram",
									"spawned fresh telegram daemon (owner_spawned)",
									daemonStatus("telegram", "stopped"),
									daemonStatus("telegram", "running", 222),
								),
							]
						: noRunningStopResults();
			deps?.onResults?.(results);
			deps?.writeStdout?.(`${results.map(r => `${r.kind} ${r.action}: ok — ${r.message}`).join("\n")}\n`);
		});
		const reportSpy = vi.spyOn(notificationService, "recoverNotifications").mockResolvedValue(recoveryReport());
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings }, { retireOnly: true });
			await runManagedNotifyRecovery({ settings: async () => settings });
			expect(stdout.join("")).toBe("Stopped telegram daemon.\nRestarted telegram daemon.\n");
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it.each([
		{
			name: "stopped running daemon",
			kind: "telegram" as const,
			message: "stopped telegram daemon",
			stoppedOwner: true,
			before: daemonStatus("telegram", "running", 111),
			after: daemonStatus("telegram", "stopped"),
			expected: "Stopped telegram daemon.\n",
		},
		{
			name: "stale live stop",
			kind: "telegram" as const,
			message: "stopped telegram daemon",
			stoppedOwner: true,
			before: daemonStatus("telegram", "stale", 111),
			after: daemonStatus("telegram", "stopped"),
			expected: "Stopped telegram daemon.\n",
		},
		{
			name: "no-op stop",
			kind: "telegram" as const,
			message: "no running telegram daemon",
			stoppedOwner: false,
			before: daemonStatus("telegram", "stopped"),
			after: daemonStatus("telegram", "stopped"),
			expected: "",
		},
		...(["telegram", "discord", "slack"] as const).flatMap(kind => [
			{
				name: `${kind} config-removed live stop`,
				kind,
				message: `stopped ${kind} daemon`,
				stoppedOwner: true,
				before: daemonStatus(kind, "not_configured"),
				after: daemonStatus(kind, "not_configured"),
				expected: `Stopped ${kind} daemon.\n`,
			},
			{
				name: `${kind} config-removed no-op stop`,
				kind,
				message: `no running ${kind} daemon`,
				stoppedOwner: false,
				before: daemonStatus(kind, "not_configured"),
				after: daemonStatus(kind, "not_configured"),
				expected: "",
			},
		]),
	])("summarizes a $name from structured stop status", async ({
		kind,
		message,
		stoppedOwner,
		before,
		after,
		expected,
	}) => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (_cmd, deps) => {
			const results: DaemonOperationResult[] = [
				{ kind, action: "stop", ok: true, message, stoppedOwner, before, after, warnings: [] },
			];
			deps?.onResults?.(results);
			deps?.writeStdout?.("captured stop output\n");
		});
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings }, { retireOnly: true });
			expect(stdout.join("")).toBe(expected);
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
		}
	});

	it.each([
		{
			name: "telegram fresh owner_spawned",
			kind: "telegram" as const,
			message: "spawned fresh telegram daemon (owner_spawned)",
			before: daemonStatus("telegram", "stopped"),
			after: daemonStatus("telegram", "running", 222),
			overrides: {},
			expected: "Restarted telegram daemon.\n",
		},
		{
			name: "telegram attached reload",
			kind: "telegram" as const,
			message: "reloaded telegram daemon (attached)",
			before: daemonStatus("telegram", "running", 111),
			after: daemonStatus("telegram", "running", 222),
			overrides: {},
			expected: "Restarted telegram daemon.\n",
		},
		{
			name: "telegram no-op attach",
			kind: "telegram" as const,
			message: "a compatible telegram daemon already owns this session; attached",
			before: daemonStatus("telegram", "running", 111),
			after: daemonStatus("telegram", "running", 111),
			overrides: {},
			expected: "",
		},
		{
			name: "discord fresh spawn",
			kind: "discord" as const,
			message: "spawned fresh discord daemon",
			before: daemonStatus("discord", "stopped"),
			after: daemonStatus("discord", "running", 333),
			overrides: {
				"notifications.telegram.enabled": false,
				"notifications.discord.enabled": true,
				"notifications.discord.botToken": "discord-secret",
				"notifications.discord.applicationId": "app",
				"notifications.discord.guildId": "guild",
				"notifications.discord.parentChannelId": "channel",
			},
			expected: "Restarted discord daemon.\n",
		},
		{
			name: "discord disabled no-op",
			kind: "discord" as const,
			message: "discord notifications are disabled; leaving daemon stopped",
			before: daemonStatus("discord", "stopped"),
			after: daemonStatus("discord", "stopped"),
			overrides: {
				"notifications.telegram.enabled": false,
				"notifications.discord.enabled": true,
				"notifications.discord.botToken": "discord-secret",
				"notifications.discord.applicationId": "app",
				"notifications.discord.guildId": "guild",
				"notifications.discord.parentChannelId": "channel",
			},
			expected: "",
		},
	])("prints exactly one restart line for $name using structured reload status", async ({
		kind,
		message,
		before,
		after,
		overrides,
		expected,
	}) => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (cmd, deps) => {
			const results =
				cmd.action === "restart"
					? [{ kind, action: "reload" as const, ok: true, message, before, after, warnings: [] }]
					: noRunningStopResults();
			deps?.onResults?.(results);
			deps?.writeStdout?.("captured daemon output\n");
		});
		const reportSpy = vi.spyOn(notificationService, "recoverNotifications").mockResolvedValue(recoveryReport());
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root, overrides);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings });
			expect(stdout.join("")).toBe(expected);
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it.each([
		"stop",
		"restart",
	] as const)("keeps %s failure output, stderr, and exit code visible by default", async failure => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (cmd, deps) => {
			if (cmd.action === "restart" && failure === "restart") {
				const results = [
					{
						kind: "telegram" as const,
						action: "reload" as const,
						ok: false,
						message: "old daemon did not exit",
						warnings: [],
					},
				];
				deps?.onResults?.(results);
				deps?.writeStdout?.("telegram reload: failed — old daemon did not exit\n");
				deps?.setExitCode?.(1);
				return;
			}
			if (cmd.action === "stop" && failure === "stop") {
				const results = [
					{
						kind: "telegram" as const,
						action: "stop" as const,
						ok: false,
						message: "old daemon did not exit",
						warnings: [],
					},
				];
				deps?.onResults?.(results);
				deps?.writeStdout?.("telegram stop: failed — old daemon did not exit\n");
				deps?.setExitCode?.(1);
				return;
			}
			const results = noRunningStopResults();
			deps?.onResults?.(results);
			deps?.writeStdout?.("");
		});
		const reportSpy = vi.spyOn(notificationService, "recoverNotifications").mockResolvedValue(recoveryReport());
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		const priorExitCode = process.exitCode;
		process.exitCode = 0;
		try {
			await runUpdateRecoveryCommand(async options =>
				runManagedNotifyRecovery({ settings: async () => settings }, options),
			);
			expect(process.exitCode).toBe(1);
			expect(stdout.join("")).toContain(`telegram ${failure === "stop" ? "stop" : "reload"}: failed`);
			expect(stderr.join("")).toContain("Post-update recovery failed");
		} finally {
			process.exitCode = priorExitCode ?? 0;
			writeSpy.mockRestore();
			errSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it("keeps unreadable endpoints verbose-only but shows a contended daemon lock without a flag", async () => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async () => {});
		const reportSpy = vi
			.spyOn(notificationService, "recoverNotifications")
			.mockResolvedValue(recoveryReport({ endpointsUnreadable: 40 }));
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings, stopDaemon: async () => {} });
			expect(stdout.join("")).toBe("");
			await runManagedNotifyRecovery(
				{ settings: async () => settings, stopDaemon: async () => {} },
				{ verbose: true },
			);
			expect(stdout.join("")).toContain("unreadable 40");

			stdout.length = 0;
			reportSpy.mockResolvedValue(
				recoveryReport({
					daemon: {
						action: "left-contended",
						detail: "recovery blocked by transition marker; lock left untouched",
						ownerId: undefined,
						pid: 555,
						blockingReason: "transition-marker-unavailable-or-contended",
						forceCommand: "gjc notify recovery --force-daemon-lock",
					},
				}),
			);
			await runManagedNotifyRecovery({ settings: async () => settings, stopDaemon: async () => {} });
			expect(stdout.join("")).toContain("safe escape: gjc notify recovery --force-daemon-lock");
			expect(stdout.join("")).toContain("blocking reason: transition-marker-unavailable-or-contended");

			stdout.length = 0;
			reportSpy.mockResolvedValue(recoveryReport({ debrisScanFailed: true }));
			await runManagedNotifyRecovery({ settings: async () => settings, stopDaemon: async () => {} });
			expect(stdout.join("")).toContain("Notification recovery");
			expect(stdout.join("")).toContain("scan failed");

			stdout.length = 0;
			reportSpy.mockResolvedValue(recoveryReport({ debrisScanFailed: false }));
			await runManagedNotifyRecovery({ settings: async () => settings, stopDaemon: async () => {} });
			expect(stdout.join("")).toBe("");

			stdout.length = 0;
			reportSpy.mockResolvedValue(
				recoveryReport({
					endpointsScanned: 2,
					endpointsRemoved: [{ sessionId: "ok", pid: 1, reason: "dead-pid" }],
					endpointsCleanupFailures: 1,
					endpointsDetached: ["/detached/failed.json"],
				}),
			);
			await runManagedNotifyRecovery({ settings: async () => settings, stopDaemon: async () => {} });
			expect(stdout.join("")).toContain("cleanup failed 1");
			expect(stdout.join("")).toContain("retained detached endpoint /detached/failed.json");
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it.each([
		{ name: "clean recovery", report: recoveryReport(), expected: "routine" },
		{
			name: "successful endpoint removal",
			report: recoveryReport({
				endpointsScanned: 1,
				endpointsRemoved: [{ sessionId: "dead", pid: 1, reason: "dead-pid" }],
			}),
			expected: "routine",
		},
		{
			name: "policy-kept live and unknown endpoints",
			report: recoveryReport({ endpointsScanned: 2, endpointsKept: 2 }),
			expected: "routine",
		},
		{
			name: "unreadable endpoints",
			report: recoveryReport({ endpointsScanned: 40, endpointsUnreadable: 40 }),
			expected: "verbose-only",
		},
		{
			name: "successful retained-detached cleanup",
			report: recoveryReport({
				endpointsScanned: 1,
				endpointsRemoved: [{ sessionId: "pending", pid: 1, reason: "stale-flag" }],
				endpointsDetached: ["/detached/pending.json"],
			}),
			expected: "routine",
		},
		{
			name: "debris policy kept and removed",
			report: recoveryReport({ debrisRemoved: ["/debris/old"], debrisKept: 2 }),
			expected: "routine",
		},
		{
			name: "endpoint cleanup failure",
			report: recoveryReport({ endpointsScanned: 1, endpointsCleanupFailures: 1 }),
			expected: "failure",
		},
		{
			name: "successful removal alongside failed cleanup",
			report: recoveryReport({
				endpointsScanned: 2,
				endpointsRemoved: [{ sessionId: "ok", pid: 1, reason: "dead-pid" }],
				endpointsCleanupFailures: 1,
				endpointsDetached: ["/detached/failed.json"],
			}),
			expected: "failure",
		},
		{
			name: "retained successor path",
			report: recoveryReport({ endpointsRetainedSuccessors: ["/successor"] }),
			expected: "failure",
		},
		{
			name: "retained placeholder path",
			report: recoveryReport({ endpointsRetainedPlaceholders: ["/placeholder"] }),
			expected: "failure",
		},
		{
			name: "retained unknown path",
			report: recoveryReport({ endpointsRetainedUnknown: ["/unknown"] }),
			expected: "failure",
		},
		{
			name: "debris failure counter",
			report: recoveryReport({ debrisFailures: 1 }),
			expected: "failure",
		},
		{
			name: "debris scan failure",
			report: recoveryReport({ debrisScanFailed: true }),
			expected: "failure",
		},
		{
			name: "cleared dead-owner lock",
			report: recoveryReport({
				daemon: {
					action: "cleared-dead-owner-lock",
					detail: "cleared lock of dead owner pid 7",
					ownerId: "o",
					pid: 7,
				},
			}),
			expected: "routine",
		},
		{
			name: "live daemon left active",
			report: recoveryReport({
				daemon: { action: "left-active", detail: "live daemon left untouched", ownerId: "o", pid: 7 },
			}),
			expected: "routine",
		},
		{
			name: "owner superseded during recovery",
			report: recoveryReport({
				daemon: { action: "owner-superseded", detail: "new owner took over", ownerId: "o", pid: 7 },
			}),
			expected: "routine",
		},
		{
			name: "contended daemon lock",
			report: recoveryReport({
				daemon: {
					action: "left-contended",
					detail: "recovery blocked",
					ownerId: "o",
					pid: 7,
					blockingReason: "transition-marker-unavailable-or-contended",
					markerAgeMs: 1000,
					forceCommand: "gjc notify recovery --force-daemon-lock",
				},
			}),
			expected: "failure",
		},
		{
			name: "orphan daemon lock",
			report: recoveryReport({
				daemon: {
					action: "orphan-lock-left",
					detail: "daemon lock present without an ownership record",
					ownerId: undefined,
					pid: undefined,
				},
			}),
			expected: "failure",
		},
		{
			name: "unlink-failed daemon lock",
			report: recoveryReport({
				daemon: {
					action: "orphan-lock-left",
					detail: "could not remove lock of dead owner pid 7",
					ownerId: "o",
					pid: 7,
				},
			}),
			expected: "failure",
		},
		{
			name: "blocking reason on benign action",
			report: recoveryReport({
				daemon: {
					action: "none",
					detail: "no daemon",
					ownerId: undefined,
					pid: undefined,
					blockingReason: "unexpected",
				},
			}),
			expected: "failure",
		},
		{
			name: "force command on benign action",
			report: recoveryReport({
				daemon: {
					action: "none",
					detail: "no daemon",
					ownerId: undefined,
					pid: undefined,
					forceCommand: "gjc notify recovery --force-daemon-lock",
				},
			}),
			expected: "failure",
		},
		{
			name: "marker age on benign action",
			report: recoveryReport({
				daemon: { action: "none", detail: "no daemon", ownerId: undefined, pid: undefined, markerAgeMs: 5 },
			}),
			expected: "failure",
		},
		{
			name: "unknown daemon action",
			report: recoveryReport({
				daemon: { action: "future-action" as never, detail: "unknown", ownerId: undefined, pid: undefined },
			}),
			expected: "failure",
		},
		{
			name: "unknown report field",
			report: { ...recoveryReport(), futureOutcome: true } as NotificationRecoveryReport,
			expected: "failure",
		},
		{
			name: "unknown daemon field",
			report: recoveryReport({
				daemon: {
					action: "none",
					detail: "no daemon",
					ownerId: undefined,
					pid: undefined,
					futureOutcome: true,
				} as never,
			}),
			expected: "failure",
		},
		{
			name: "malformed missing cleanup counter",
			report: { ...recoveryReport(), endpointsCleanupFailures: undefined as never },
			expected: "failure",
		},
		{
			name: "malformed missing daemon",
			report: { ...recoveryReport(), daemon: undefined as never },
			expected: "failure",
		},
	])("classifies notification recovery outcome: $name", ({ report, expected }) => {
		expect(classifyNotificationRecoveryReport(report)).toBe(expected);
	});

	it.each([
		{
			name: "failed stop",
			result: { kind: "telegram", action: "stop", ok: false, message: "failed" },
			expected: "failure",
		},
		{
			name: "running stop",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "stopped telegram daemon",
				stoppedOwner: true,
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "stopped",
		},
		{
			name: "stale live stop",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "stopped telegram daemon",
				stoppedOwner: true,
				before: daemonStatus("telegram", "stale", 111),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "stopped",
		},
		{
			name: "config-removed live stop",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "stopped telegram daemon",
				stoppedOwner: true,
				before: daemonStatus("telegram", "not_configured"),
				after: daemonStatus("telegram", "not_configured"),
			},
			expected: "stopped",
		},
		{
			name: "no-op stop",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "no running telegram daemon",
				stoppedOwner: false,
				before: daemonStatus("telegram", "stopped"),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "noop",
		},
		{
			name: "not-configured stop no-op",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "no running telegram daemon",
				stoppedOwner: false,
				before: daemonStatus("telegram", "not_configured"),
				after: daemonStatus("telegram", "not_configured"),
			},
			expected: "noop",
		},
		{
			name: "stop missing statuses",
			result: { kind: "telegram", action: "stop", ok: true, message: "stopped telegram daemon" },
			expected: "unclassified",
		},
		{
			name: "stop missing retired-owner provenance",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "stopped telegram daemon",
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "unclassified",
		},
		{
			name: "stop unexpected transition",
			result: {
				kind: "telegram",
				action: "stop",
				ok: true,
				message: "stopped telegram daemon",
				stoppedOwner: false,
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "not_configured"),
			},
			expected: "unclassified",
		},
		{
			name: "failed reload",
			result: { kind: "telegram", action: "reload", ok: false, message: "failed" },
			expected: "failure",
		},
		{
			name: "fresh telegram spawn",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "spawned fresh telegram daemon (owner_spawned)",
				before: daemonStatus("telegram", "stopped"),
				after: daemonStatus("telegram", "running", 222),
			},
			expected: "restarted",
		},
		{
			name: "fresh not-configured spawn",
			result: {
				kind: "discord",
				action: "reload",
				ok: true,
				message: "spawned fresh discord daemon",
				before: daemonStatus("discord", "not_configured"),
				after: daemonStatus("discord", "running", 222),
			},
			expected: "restarted",
		},
		{
			name: "running replacement reload",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "reloaded telegram daemon (owner_spawned)",
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "running", 222),
			},
			expected: "restarted",
		},
		{
			name: "attached replacement reload",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "reloaded telegram daemon (attached)",
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "running", 222),
			},
			expected: "restarted",
		},
		{
			name: "attached no-op reload",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "a compatible telegram daemon already owns this session; attached",
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "running", 111),
			},
			expected: "noop",
		},
		{
			name: "unverifiable attached reload",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "a compatible telegram daemon already owns this session; attached",
				before: daemonStatus("telegram", "running"),
				after: daemonStatus("telegram", "running"),
			},
			expected: "unclassified",
		},
		{
			name: "disabled reload no-op",
			result: {
				kind: "discord",
				action: "reload",
				ok: true,
				message: "discord notifications are disabled; leaving daemon stopped",
				before: daemonStatus("discord", "stopped"),
				after: daemonStatus("discord", "stopped"),
			},
			expected: "noop",
		},
		{
			name: "reload stops daemon unexpectedly",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "reloaded telegram daemon (attached)",
				before: daemonStatus("telegram", "running", 111),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "unclassified",
		},
		{
			name: "reload ends in error",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "reloaded telegram daemon (attached)",
				before: daemonStatus("telegram", "stopped"),
				after: daemonStatus("telegram", "error"),
			},
			expected: "unclassified",
		},
		{
			name: "reload from error state",
			result: {
				kind: "telegram",
				action: "reload",
				ok: true,
				message: "reloaded telegram daemon (attached)",
				before: daemonStatus("telegram", "error"),
				after: daemonStatus("telegram", "running", 222),
			},
			expected: "unclassified",
		},
		{
			name: "reload missing statuses",
			result: { kind: "telegram", action: "reload", ok: true, message: "reloaded telegram daemon (attached)" },
			expected: "unclassified",
		},
		{
			name: "unknown action",
			result: {
				kind: "telegram",
				action: "status" as never,
				ok: true,
				message: "done",
				before: daemonStatus("telegram", "stopped"),
				after: daemonStatus("telegram", "stopped"),
			},
			expected: "unclassified",
		},
	])("classifies daemon result outcome: $name", ({ result, expected }) => {
		expect(classifyDaemonOperationResult(result as DaemonOperationResult)).toBe(expected);
	});

	it.each([
		"stop",
		"restart",
	] as const)("prints captured output instead of silence for an unclassified successful %s", async action => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const stopSpy = vi.spyOn(daemonCli, "runDaemonCommand").mockImplementation(async (cmd, deps) => {
			const results =
				cmd.action === "restart" && action === "restart"
					? [
							{
								kind: "telegram" as const,
								action: "reload" as const,
								ok: true,
								message: "reloaded telegram daemon (attached)",
								before: daemonStatus("telegram", "running", 111),
								after: daemonStatus("telegram", "stopped"),
								warnings: [],
							},
						]
					: cmd.action === "stop" && action === "stop"
						? [
								{
									kind: "telegram" as const,
									action: "stop" as const,
									ok: true,
									message: "stopped telegram daemon",
									before: daemonStatus("telegram", "running", 111),
									after: daemonStatus("telegram", "not_configured"),
									warnings: [],
								},
							]
						: noRunningStopResults();
			deps?.onResults?.(results);
			deps?.writeStdout?.("captured unclassified output\n");
		});
		const reportSpy = vi.spyOn(notificationService, "recoverNotifications").mockResolvedValue(recoveryReport());
		const root = await makeTempDir();
		const settings = settingsWithAgentDir(root);
		try {
			await runManagedNotifyRecovery({ settings: async () => settings });
			expect(stdout.join("")).toBe("captured unclassified output\n");
		} finally {
			writeSpy.mockRestore();
			stopSpy.mockRestore();
			reportSpy.mockRestore();
		}
	});

	it("keeps child probes working and forwards old-child output while avoiding unsupported verbose flags", async () => {
		const stdout: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		try {
			const retiredArgv: string[][] = [];
			await runPreReplaceRetirementForTest(
				"/new/gjc",
				async args => {
					retiredArgv.push(args);
					return { exitCode: 0, stdout: "Stopped telegram daemon.\n", stderr: "" };
				},
				async () => true,
			);
			expect(retiredArgv).toEqual([["/new/gjc", "update", "update-recovery", "--retire-only"]]);
			expect(stdout.join("")).toContain("Stopped telegram daemon.");

			stdout.length = 0;
			retiredArgv.length = 0;
			await runPreReplaceRetirementForTest(
				"/old/gjc",
				async args => {
					retiredArgv.push(args);
					return { exitCode: 0, stdout: "telegram stop: ok — no running telegram daemon\n", stderr: "" };
				},
				async () => true,
				undefined,
				true,
				async () => false,
			);
			expect(retiredArgv).toEqual([["/old/gjc", "update", "update-recovery", "--retire-only"]]);
			expect(stdout.join("")).toContain("telegram stop: ok");

			stdout.length = 0;
			retiredArgv.length = 0;
			await runPreReplaceRetirementForTest(
				"/new/gjc",
				async args => {
					retiredArgv.push(args);
					return { exitCode: 0, stdout: "", stderr: "" };
				},
				async () => true,
				undefined,
				true,
				async () => true,
			);
			expect(retiredArgv).toEqual([["/new/gjc", "update", "update-recovery", "--retire-only", "--verbose"]]);

			const postArgv: string[][] = [];
			await runPostUpdateRecoveryForTest(
				"/old/gjc",
				async args => {
					postArgv.push(args);
					return 0;
				},
				async () => true,
				async () => [],
				async () => false,
				true,
				async () => false,
			);
			expect(postArgv).toEqual([["/old/gjc", "update", "update-recovery"]]);

			postArgv.length = 0;
			await runPostUpdateRecoveryForTest(
				"/new/gjc",
				async args => {
					postArgv.push(args);
					return 0;
				},
				async () => true,
				async () => [],
				async () => false,
				true,
				async () => true,
			);
			expect(postArgv).toEqual([["/new/gjc", "update", "update-recovery", "--verbose"]]);
		} finally {
			writeSpy.mockRestore();
		}
	});

	it("shows pre-replacement child output and exit code when retirement fails", async () => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			return true;
		});
		try {
			await expect(
				runPreReplaceRetirementForTest(
					"/new/gjc",
					async () => ({ exitCode: 29, stdout: "child stdout failure\n", stderr: "child stderr failure\n" }),
					async () => true,
				),
			).rejects.toThrow("pre-update daemon retirement exited 29");
			expect(stdout.join("")).toContain("child stdout failure");
			expect(stderr.join("")).toContain("child stderr failure");
		} finally {
			writeSpy.mockRestore();
			errSpy.mockRestore();
		}
	});

	it("keeps legacy old-runtime recovery on supported commands and preserves nonzero exits", async () => {
		const argv: string[][] = [];
		await expect(
			runPostUpdateRecoveryForTest(
				"/older/gjc",
				async args => {
					argv.push(args);
					return args[2] === "reload" ? 17 : 0;
				},
				async () => false,
				async () => ["slack"],
			),
		).rejects.toThrow("legacy post-update daemon reload exited 17");
		expect(argv).toEqual([
			["/older/gjc", "daemon", "stop", "--all", "--force"],
			["/older/gjc", "daemon", "reload", "slack"],
		]);
	});
});

describe("update-cli install lock", () => {
	it("locks the same file the POSIX installer uses", async () => {
		const source = await Bun.file(path.resolve(import.meta.dir, "../src/cli/update-cli.ts")).text();
		expect(source).toContain('".gjc-install"');
		expect(source).not.toContain("No checksum asset on");
		expect(source).not.toContain(".update-lock");
	});
});

describe("update-cli windows journal recovery", () => {
	it("refuses path-only legacy journals without mutating them", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const backupPath = `${targetPath}.bak`;
		const nextPath = `${targetPath}.next`;
		const journalPath = `${targetPath}.update-journal`;
		await Bun.write(targetPath, "old");
		await Bun.write(nextPath, "new");
		await Bun.write(journalPath, JSON.stringify({ target: targetPath, backup: backupPath, next: nextPath }));
		await expect(recoverWindowsUpdateJournal(journalPath)).rejects.toThrow(
			"legacy_update_journal_requires_manual_review",
		);
		expect(await Bun.file(targetPath).text()).toBe("old");
		expect(await Bun.file(nextPath).exists()).toBe(true);
		expect(await Bun.file(journalPath).exists()).toBe(true);
	});
	it("preserves a legacy journal even when its backup path already exists", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const backupPath = `${targetPath}.bak`;
		const nextPath = `${targetPath}.next`;
		const journalPath = `${targetPath}.update-journal`;
		await Bun.write(targetPath, "old");
		await Bun.write(nextPath, "new");
		await Bun.write(backupPath, "stale-backup");
		await Bun.write(journalPath, JSON.stringify({ target: targetPath, backup: backupPath, next: nextPath }));
		await expect(recoverWindowsUpdateJournal(journalPath)).rejects.toThrow(
			"legacy_update_journal_requires_manual_review",
		);
		expect(await Bun.file(targetPath).text()).toBe("old");
		expect(await Bun.file(backupPath).text()).toBe("stale-backup");
		expect(await Bun.file(nextPath).exists()).toBe(true);
		expect(await Bun.file(journalPath).exists()).toBe(true);
	});
});

async function replaceBinaryFixture(options: Omit<BinaryReplacementOptions, "originalTarget" | "originalParent">) {
	const originalTarget = await snapshotRegularFile(options.targetPath);
	const originalParent = await snapshotDirectory(path.dirname(options.targetPath));
	if (!originalParent) throw new Error("fixture parent missing");
	return await replaceBinaryForUpdate({
		...options,
		originalTarget: originalTarget?.identity,
		originalParent,
		// These fixtures exercise filesystem publication; runtime verification is injected separately.
		verifyStagedVersion: options.verifyStagedVersion ?? (async () => {}),
	});
}

describe("update-cli binary replacement", () => {
	it("reports a postcheck identity conflict without disclosing unknown primary errors", () => {
		const rollback = new InstallationRollbackAclPresentError(
			"binary",
			"backup  two",
			{
				aclFailurePrincipal: "S-1-5-32-545",
				aclFailureInherited: false,
			},
			false,
		);
		const conflict = new AggregateError(
			[new Error("installation_postcheck_identity_changed"), rollback],
			"installation_rollback_unverified",
		);
		const unknown = new AggregateError(
			[new Error("private-primary-sentinel"), rollback],
			"installation_rollback_unverified",
		);
		expect(formatInstallationRollbackAclError(conflict)).toContain(
			"installed target identity changed after verification",
		);
		expect(formatInstallationRollbackAclError(unknown)).toContain("unclassified installation failure");
		expect(formatInstallationRollbackAclError(unknown)).not.toContain("private-primary-sentinel");
		expect(formatInstallationRollbackAclError(unknown)).toContain("backup  two");
		expect(formatInstallationRollbackAclError(unknown)).not.toContain("icacls");
	});

	it("supersedes a pre-promotion record for an older candidate instead of refusing the newer release (#6096)", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const staleStage = path.join(dir, "gjc.new.stale.exe");
		const nextStage = path.join(dir, "gjc.new.next.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(staleStage, "stale binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stale = (await snapshotRegularFile(staleStage))!;
		const parent = (await snapshotDirectory(dir))!;
		// A failed promotion toward 15.1.7 left a staged record; the live target is
		// still the exact recorded baseline.
		await createActivationRecordFile(
			buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: staleStage,
				stagingIdentity: stale.identity,
				candidate: { digest: stale.identity.sha256, version: "15.1.7" },
			}),
		);
		await writeFixtureFile(nextStage, "new binary");

		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: nextStage,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});

		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		const record = await readActivationRecord(targetPath);
		expect(record.status).toBe("valid");
		if (record.status === "valid") {
			expect(record.record.phase).toBe("verified");
			expect(record.record.candidate.version).toBe("15.1.8");
		}
	});

	async function driftedRecordFixture(): Promise<{
		dir: string;
		targetPath: string;
		staleStage: string;
		nextStage: string;
		backupName: string;
	}> {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const staleStage = path.join(dir, "gjc.new.stale.exe");
		const nextStage = path.join(dir, "gjc.new.next.exe");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(staleStage, "stale binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stale = (await snapshotRegularFile(staleStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile(
			buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: staleStage,
				stagingIdentity: stale.identity,
				candidate: { digest: stale.identity.sha256, version: "15.1.7" },
			}),
		);
		const record = await readActivationRecord(targetPath);
		if (record.status !== "valid") throw new Error("fixture record must be valid");
		// The installed bytes no longer match the recorded baseline.
		await writeFixtureFile(targetPath, "changed binary");
		await writeFixtureFile(nextStage, "new binary");
		return { dir, targetPath, staleStage, nextStage, backupName: record.record.backupName };
	}

	it("keeps refusing a drifted record once its promotion retired the old target to the backup name", async () => {
		const { dir, targetPath, nextStage, backupName } = await driftedRecordFixture();
		// Retained replacement retires the old target to backupName first: a promotion may have reached the target.
		await writeFixtureFile(path.join(dir, backupName), "old binary");

		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath: nextStage,
				backupPath: path.join(dir, "gjc.exe.bak"),
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("activation_transaction_requires_reconciliation");
		expect(await Bun.file(targetPath).text()).toBe("changed binary");
	});

	it("keeps refusing a drifted record whose staged candidate has left its recorded path", async () => {
		const { dir, targetPath, staleStage, nextStage } = await driftedRecordFixture();
		await fs.rm(staleStage);

		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath: nextStage,
				backupPath: path.join(dir, "gjc.exe.bak"),
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("activation_transaction_requires_reconciliation");
		expect(await Bun.file(targetPath).text()).toBe("changed binary");
	});

	it("keeps refusing a drifted record whose staged candidate at the recorded path was changed", async () => {
		const { dir, targetPath, staleStage, nextStage } = await driftedRecordFixture();
		await writeFixtureFile(staleStage, "tampered");

		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath: nextStage,
				backupPath: path.join(dir, "gjc.exe.bak"),
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("activation_transaction_requires_reconciliation");
		expect(await Bun.file(targetPath).text()).toBe("changed binary");
	});

	// The no-baseline guard is enforced twice: `!record.baseline.exists` and
	// `!record.targetIdentity` (buildActivationRecord rejects a record with both).
	// Removing either guard alone leaves the other holding, so this test fails only
	// when both are removed.
	it("keeps refusing a first-install record after a binary appeared outside the transaction", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const staleStage = path.join(dir, "gjc.new.stale.exe");
		const nextStage = path.join(dir, "gjc.new.next.exe");
		await writeFixtureFile(staleStage, "stale binary");
		const stale = (await snapshotRegularFile(staleStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile(
			buildActivationRecord({
				targetPath,
				originalTargetAbsent: true,
				parentIdentity: parent,
				stagingPath: staleStage,
				stagingIdentity: stale.identity,
				candidate: { digest: stale.identity.sha256, version: "15.1.7" },
			}),
		);
		await writeFixtureFile(targetPath, "reinstalled binary");
		await writeFixtureFile(nextStage, "new binary");

		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath: nextStage,
				backupPath: path.join(dir, "gjc.exe.bak"),
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("activation_transaction_requires_reconciliation");
		expect(await Bun.file(targetPath).text()).toBe("reinstalled binary");
	});

	it("recovers an update interrupted before promotion after the installer replaced the target", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const firstStage = path.join(dir, `gjc.new.${crypto.randomUUID()}.exe`);
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(firstStage, "new binary");

		// A real update whose promotion is denied leaves a pending_activation record.
		const replaceSpy = vi
			.spyOn(native, "exactReplaceRetained")
			.mockReturnValueOnce({ ok: false, code: "access_denied", windowsErrorCode: "0xC0000022" });
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: firstStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("access_denied");
		} finally {
			replaceSpy.mockRestore();
		}
		const pending = await readActivationRecord(targetPath);
		expect(pending.status === "valid" && pending.record.phase).toBe("pending_activation");

		// install.ps1 swaps the target by rename, then the user updates to a newer release.
		const installed = path.join(dir, `gjc.install.${crypto.randomUUID()}.exe`);
		await writeFixtureFile(installed, "reinstalled binary");
		await fs.rename(targetPath, path.join(dir, "gjc.exe.previous"));
		await fs.rename(installed, targetPath);
		const nextStage = path.join(dir, `gjc.new.${crypto.randomUUID()}.exe`);
		await writeFixtureFile(nextStage, "newer binary");

		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: nextStage,
			backupPath: path.join(dir, "gjc.exe.bak.next"),
			expectedVersion: "15.1.9",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.9", path: targetPath }),
		});

		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("newer binary");
		expect(await Bun.file(path.join(dir, "gjc.exe.bak.next")).text()).toBe("reinstalled binary");
		const record = await readActivationRecord(targetPath);
		expect(record.status === "valid" && record.record.phase).toBe("verified");
	});

	it("supersedes a never-promoted record after the target was reinstalled from outside", async () => {
		const { dir, targetPath, nextStage } = await driftedRecordFixture();

		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: nextStage,
			backupPath: path.join(dir, "gjc.exe.bak"),
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});

		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		const record = await readActivationRecord(targetPath);
		expect(record.status).toBe("valid");
		if (record.status === "valid") {
			expect(record.record.phase).toBe("verified");
			expect(record.record.candidate.version).toBe("15.1.8");
		}
	});

	it.each(["15.1.7", "15.1.8"])("recovers after a rename-based reinstall for candidate %s", async version => {
		const { dir, targetPath, nextStage } = await driftedRecordFixture();
		const retryStage = path.join(dir, `gjc.new.${crypto.randomUUID()}.exe`);
		await writeFixtureFile(retryStage, "stale binary");
		const before = (await snapshotRegularFile(targetPath))!;
		const replacement = path.join(dir, "reinstalled.exe");
		await writeFixtureFile(replacement, "reinstalled binary");
		await fs.rename(targetPath, path.join(dir, "external-original.exe"));
		await fs.rename(replacement, targetPath);
		expect((await snapshotRegularFile(targetPath))!.identity.ino).not.toBe(before.identity.ino);

		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: version === "15.1.7" ? retryStage : nextStage,
			backupPath: path.join(dir, "gjc.exe.bak.next"),
			expectedVersion: version,
			verifyInstalledVersion: async () => ({ ok: true, actual: version, path: targetPath }),
		});
		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe(version === "15.1.7" ? "stale binary" : "new binary");
		expect(await Bun.file(path.join(dir, "gjc.exe.bak.next")).text()).toBe("reinstalled binary");
		const record = await readActivationRecord(targetPath);
		expect(record.status).toBe("valid");
		if (record.status === "valid") {
			expect(record.record.phase).toBe("verified");
			expect(record.record.candidate.version).toBe(version);
		}
	});

	it("reports a denied promotion and reuses its pending stage without leaving a duplicate", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const firstStage = path.join(dir, "gjc.new.first.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(firstStage, "new binary");

		const replaceNative = native.exactReplaceRetained;
		let attempts = 0;
		const replaceSpy = vi.spyOn(native, "exactReplaceRetained").mockImplementation((...args) => {
			if (attempts++ === 0) return { ok: false, code: "access_denied", windowsErrorCode: "0xC0000022" };
			return replaceNative(...args);
		});
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: firstStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow(`access_denied during exact replacement of ${targetPath} (0xC0000022)`);

			expect(await Bun.file(targetPath).text()).toBe("old binary");
			expect(await Bun.file(firstStage).text()).toBe("new binary");
			const pending = await readActivationRecord(targetPath);
			expect(pending.status).toBe("valid");
			if (pending.status === "valid") {
				expect(pending.record.phase).toBe("pending_activation");
				expect(pending.record.stagingPath).toBe(firstStage);
			}

			await writeFixtureFile(retryStage, "new binary");
			const retried = await replaceBinaryFixture({
				targetPath,
				tempPath: retryStage,
				backupPath,
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			});

			expect(retried.ok).toBe(true);
			expect(await Bun.file(targetPath).text()).toBe("new binary");
			expect(await Bun.file(firstStage).exists()).toBe(false);
			expect(await Bun.file(retryStage).exists()).toBe(false);
			const verified = await readActivationRecord(targetPath);
			expect(verified.status).toBe("valid");
			if (verified.status === "valid") expect(verified.record.phase).toBe("verified");
			expect(replaceSpy).toHaveBeenCalledTimes(2);
		} finally {
			replaceSpy.mockRestore();
		}
	});

	it("includes retained native paths when denied publication cannot restore the predecessor", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const stagingPath = path.join(dir, "gjc.new.exe");
		const detachedPath = path.join(dir, "gjc.exe.detached");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(stagingPath, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(stagingPath))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const replaceSpy = vi.spyOn(native, "exactReplaceRetained").mockReturnValue({
			ok: false,
			code: "access_denied",
			windowsErrorCode: "0xC0000022",
			detachedPath,
			retainedUnknownPath: targetPath,
		});
		try {
			let caught: unknown;
			try {
				await replaceBinaryFixture({
					targetPath,
					tempPath: stagingPath,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				});
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(InstallationAccessDeniedError);
			if (!(caught instanceof InstallationAccessDeniedError)) throw new Error("expected access-denied error");
			expect(caught.retainedPaths).toMatchObject({ detachedPath, retainedUnknownPath: targetPath });
			expect(caught.message).toContain(`retained paths: detached=${detachedPath}|unknown=${targetPath}`);
			expect(await Bun.file(targetPath).text()).toBe("old binary");
		} finally {
			replaceSpy.mockRestore();
		}
	});

	it("preserves retained paths without blocking activation when redundant-stage cleanup fails", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const detachedPath = path.join(dir, "gjc.new.retry.exe.cleanup");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const exactUnlink = native.exactUnlink;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((filePath, identity) => {
			if (path.resolve(filePath) === retryStage) {
				fsNode.renameSync(retryStage, detachedPath);
				fsNode.mkdirSync(retryStage);
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath,
					retainedPlaceholderPath: retryStage,
				};
			}
			return exactUnlink(filePath, identity);
		});
		try {
			const result = await replaceBinaryFixture({
				targetPath,
				tempPath: retryStage,
				backupPath,
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			});

			expect(result.ok).toBe(true);
			expect(result.cleanupWarning).toContain("activation_retry_staging_cleanup_failed");
			expect(result.cleanupWarning).toContain(`detached=${detachedPath}`);
			expect(result.cleanupWarning).toContain(`placeholder=${retryStage}`);
			expect(result.cleanupWarning).toContain("snapshot=target_not_regular");
			expect(await Bun.file(targetPath).text()).toBe("new binary");
			expect(await Bun.file(detachedPath).text()).toBe("new binary");
			expect(fsNode.statSync(retryStage).isDirectory()).toBe(true);
		} finally {
			unlinkSpy.mockRestore();
		}
	});

	it("logs redundant-stage cleanup failure when activation remains pending", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		const activationRecord = {
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation" as const,
		};
		const recordIdentity = await createActivationRecordFile(activationRecord);

		const exactUnlink = native.exactUnlink;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((filePath, identity) => {
			if (path.resolve(filePath) === retryStage) return { ok: false, code: "sharing_violation" };
			return exactUnlink(filePath, identity);
		});
		const reconcile = installActivation.reconcileActivationRecord;
		const reconcileSpy = vi
			.spyOn(installActivation, "reconcileActivationRecord")
			.mockImplementation(async filePath => {
				if (filePath === targetPath)
					return {
						status: "pending_activation",
						record: activationRecord,
						recordIdentity,
						reason: "sharing_violation",
					};
				return reconcile(filePath, { allowPromotion: true });
			});
		const warnSpy = vi.spyOn(logger, "warn");
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("installation_pending_activation");

			expect(warnSpy).toHaveBeenCalledWith("Update staging cleanup failed while activation is pending", {
				warning: expect.stringContaining("activation_retry_staging_cleanup_failed"),
			});
			expect(await Bun.file(targetPath).text()).toBe("old binary");
			expect(await Bun.file(retryStage).text()).toBe("new binary");
		} finally {
			warnSpy.mockRestore();
			reconcileSpy.mockRestore();
			unlinkSpy.mockRestore();
		}
	});

	it("reports and preserves the retry candidate when the initial record repoint fails", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});
		await fs.unlink(recordedStage);
		await writeFixtureFile(retryStage, "new binary");

		const recordSpy = vi.spyOn(installActivation, "updateActivationRecordFile").mockImplementation(async () => {
			throw new Error("activation_record_compare_and_swap_failed");
		});
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow(`activation_record_compare_and_swap_failed; retained retry candidate: ${retryStage}`);
			expect(await Bun.file(retryStage).text()).toBe("new binary");
			const pending = await readActivationRecord(targetPath);
			expect(pending.status).toBe("valid");
			if (pending.status === "valid") expect(pending.record.stagingPath).toBe(recordedStage);
		} finally {
			recordSpy.mockRestore();
		}
	});

	it("repoints a missing activation candidate and reuses it with a new staging path", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const nextStage = path.join(dir, "gjc.new.next.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const reconcile = installActivation.reconcileActivationRecord;
		const reconcileSpy = vi
			.spyOn(installActivation, "reconcileActivationRecord")
			.mockImplementation(async (filePath, options) => {
				if (filePath === targetPath) await fs.unlink(recordedStage);
				return reconcile(filePath, options);
			});
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("installation_pending_activation");
			expect(await Bun.file(retryStage).text()).toBe("new binary");
		} finally {
			reconcileSpy.mockRestore();
		}

		const pending = await readActivationRecord(targetPath);
		expect(pending.status).toBe("valid");
		if (pending.status === "valid") {
			expect(pending.record.phase).toBe("pending_activation");
			expect(pending.record.stagingPath).toBe(retryStage);
		}

		await writeFixtureFile(nextStage, "new binary");
		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: nextStage,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});
		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(retryStage).exists()).toBe(false);
		expect(await Bun.file(nextStage).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});

	it("repoints a changed activation candidate and reuses the retry stage", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const nextStage = path.join(dir, "gjc.new.next.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const reconcile = installActivation.reconcileActivationRecord;
		const reconcileSpy = vi
			.spyOn(installActivation, "reconcileActivationRecord")
			.mockImplementation(async (filePath, options) => {
				if (filePath === targetPath) {
					await fs.unlink(recordedStage);
					await writeFixtureFile(recordedStage, "changed binary");
				}
				return reconcile(filePath, options);
			});
		const warnSpy = vi.spyOn(logger, "warn");
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("installation_pending_activation");
			expect(warnSpy).toHaveBeenCalledWith(
				"Activation staging path changed during reconciliation; leaving it untouched",
				{ changedStagingPath: recordedStage, retryCandidatePath: retryStage },
			);
		} finally {
			reconcileSpy.mockRestore();
			warnSpy.mockRestore();
		}

		const pending = await readActivationRecord(targetPath);
		expect(pending.status).toBe("valid");
		if (pending.status === "valid") {
			expect(pending.record.phase).toBe("pending_activation");
			expect(pending.record.stagingPath).toBe(retryStage);
		}
		expect(await Bun.file(recordedStage).text()).toBe("changed binary");
		expect(await Bun.file(retryStage).text()).toBe("new binary");

		await writeFixtureFile(nextStage, "new binary");
		const result = await replaceBinaryFixture({
			targetPath,
			tempPath: nextStage,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});
		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(retryStage).exists()).toBe(false);
		expect(await Bun.file(nextStage).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});

	it("reports and preserves the retry candidate when candidate-missing reconciliation cannot repoint", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const reconcile = installActivation.reconcileActivationRecord;
		const reconcileSpy = vi
			.spyOn(installActivation, "reconcileActivationRecord")
			.mockImplementation(async (filePath, options) => {
				if (filePath === targetPath) await fs.unlink(recordedStage);
				return reconcile(filePath, options);
			});
		const updateRecord = installActivation.updateActivationRecordFile;
		const recordSpy = vi
			.spyOn(installActivation, "updateActivationRecordFile")
			.mockImplementation(async (record, expectedIdentity) => {
				if (record.stagingPath === retryStage) throw new Error("activation_record_compare_and_swap_failed");
				return updateRecord(record, expectedIdentity);
			});
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow(`activation_record_compare_and_swap_failed; retained retry candidate: ${retryStage}`);
			expect(await Bun.file(retryStage).text()).toBe("new binary");
			const pending = await readActivationRecord(targetPath);
			expect(pending.status).toBe("valid");
			if (pending.status === "valid") expect(pending.record.stagingPath).toBe(recordedStage);
		} finally {
			recordSpy.mockRestore();
			reconcileSpy.mockRestore();
		}
	});

	it("logs redundant-stage cleanup paths after a reconciliation conflict", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const detachedPath = path.join(dir, "gjc.new.retry.exe.cleanup");
		const placeholderPath = path.join(dir, "gjc.new.retry.exe.placeholder");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const exactUnlink = native.exactUnlink;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((filePath, identity) => {
			if (path.resolve(filePath) === retryStage)
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath,
					retainedPlaceholderPath: placeholderPath,
				};
			return exactUnlink(filePath, identity);
		});
		const reconcileSpy = vi
			.spyOn(installActivation, "reconcileActivationRecord")
			.mockImplementation(async () => ({ status: "conflict", reason: "backup_collision" }));
		const warnSpy = vi.spyOn(logger, "warn");
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("backup_collision");
			expect(warnSpy).toHaveBeenCalledWith("Update staging cleanup failed after activation reconciliation failed", {
				reason: "backup_collision",
				warning: expect.stringContaining(`detached=${detachedPath}|placeholder=${placeholderPath}`),
			});
			expect(await Bun.file(targetPath).text()).toBe("old binary");
			expect(await Bun.file(retryStage).text()).toBe("new binary");
		} finally {
			warnSpy.mockRestore();
			reconcileSpy.mockRestore();
			unlinkSpy.mockRestore();
		}
	});

	it("consumes the shared verified activation record rather than creating a competing journal", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "new binary");
		const old = (await snapshotRegularFile(targetPath))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: old.identity,
				parentIdentity: parent,
				baselineDigest: old.identity.sha256,
				candidate: { digest: old.identity.sha256, version: "15.1.7" },
				stagingPath: path.join(dir, "previous-stage"),
				stagingIdentity: old.identity,
			}),
			phase: "verified",
		});
		await replaceBinaryFixture({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(`${targetPath}.update-journal`).exists()).toBe(false);
	});

	it("restores the previous binary when the replacement fails verification", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "broken binary");

		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath,
				backupPath,
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: false, path: targetPath }),
			}),
		).rejects.toThrow("could not verify updated version");

		expect(await Bun.file(targetPath).text()).toBe("old binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});
	it("logs redundant-stage cleanup paths when verification failure triggers rollback", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const detachedPath = path.join(dir, "gjc.new.retry.exe.cleanup");
		const placeholderPath = path.join(dir, "gjc.new.retry.exe.placeholder");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const exactUnlink = native.exactUnlink;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((filePath, identity) => {
			if (path.resolve(filePath) === retryStage) {
				return {
					ok: false,
					code: "cleanup_pending",
					detachedPath,
					retainedPlaceholderPath: placeholderPath,
				};
			}
			return exactUnlink(filePath, identity);
		});
		const warnSpy = vi.spyOn(logger, "warn");
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: false, path: targetPath }),
				}),
			).rejects.toThrow("could not verify updated version");

			expect(warnSpy).toHaveBeenCalledWith("Update staging cleanup failed before activation rollback", {
				warning: expect.stringContaining(`detached=${detachedPath}|placeholder=${placeholderPath}`),
			});
			expect(await Bun.file(targetPath).text()).toBe("old binary");
			expect(await Bun.file(retryStage).text()).toBe("new binary");
			expect(await Bun.file(recordedStage).exists()).toBe(false);
			expect(await Bun.file(backupPath).exists()).toBe(false);
		} finally {
			warnSpy.mockRestore();
			unlinkSpy.mockRestore();
		}
	});
	it("keeps the first cleanup recovery paths when the activation-record write fails", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		const retryStage = path.join(dir, "gjc.new.retry.exe");
		const detachedPath = path.join(dir, "gjc.new.retry.exe.cleanup");
		const placeholderPath = path.join(dir, "gjc.new.retry.exe.placeholder");
		const backupPath = path.join(dir, "gjc.exe.bak");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		await writeFixtureFile(retryStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});

		const exactUnlink = native.exactUnlink;
		let retryCleanupAttempts = 0;
		const unlinkSpy = vi.spyOn(native, "exactUnlink").mockImplementation((filePath, identity) => {
			if (path.resolve(filePath) === retryStage) {
				retryCleanupAttempts++;
				return retryCleanupAttempts === 1
					? {
							ok: false,
							code: "cleanup_pending",
							detachedPath,
							retainedPlaceholderPath: placeholderPath,
						}
					: { ok: false, code: "sharing_violation" };
			}
			return exactUnlink(filePath, identity);
		});
		const updateActivationRecord = installActivation.updateActivationRecordFile;
		const recordSpy = vi
			.spyOn(installActivation, "updateActivationRecordFile")
			.mockImplementation(async (record, expectedIdentity) => {
				if (record.phase === "verified") throw new Error("activation_record_compare_and_swap_failed");
				return updateActivationRecord(record, expectedIdentity);
			});
		const warnSpy = vi.spyOn(logger, "warn");
		try {
			await expect(
				replaceBinaryFixture({
					targetPath,
					tempPath: retryStage,
					backupPath,
					expectedVersion: "15.1.8",
					verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
				}),
			).rejects.toThrow("activation_record_compare_and_swap_failed");

			const cleanupWarning = warnSpy.mock.calls.find(
				([message]) => message === "Update staging cleanup failed before activation rollback",
			)?.[1]?.warning;
			expect(cleanupWarning).toContain(`detached=${detachedPath}`);
			expect(cleanupWarning).toContain(`placeholder=${placeholderPath}`);
			expect(cleanupWarning).toContain("sharing_violation");
			expect(retryCleanupAttempts).toBe(2);
			expect(await Bun.file(targetPath).text()).toBe("old binary");
		} finally {
			warnSpy.mockRestore();
			recordSpy.mockRestore();
			unlinkSpy.mockRestore();
		}
	});
	it("installs a fresh binary when the migration target does not exist yet", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(tempPath, "new binary");

		const result = await replaceBinaryFixture({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});

		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});
	it("refuses to replace a destination symlink", async () => {
		const dir = await makeTempDir();
		const realPath = path.join(dir, "real");
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(realPath, "managed");
		await fs.symlink(realPath, targetPath);
		await writeFixtureFile(tempPath, "new binary");
		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath,
				backupPath,
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("target_not_regular");
		expect(fsNode.lstatSync(targetPath).isSymbolicLink()).toBe(true);
		expect(await Bun.file(realPath).text()).toBe("managed");
	});
	it("refuses an occupied backup without changing the live binary or foreign file", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "new binary");
		await writeFixtureFile(backupPath, "foreign-backup", 0o644);
		await expect(
			replaceBinaryFixture({
				targetPath,
				tempPath,
				backupPath,
				expectedVersion: "15.1.8",
				verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
			}),
		).rejects.toThrow("quarantine_collision");
		expect(await Bun.file(targetPath).text()).toBe("old binary");
		expect(await Bun.file(backupPath).text()).toBe("foreign-backup");
		expect(await Bun.file(tempPath).text()).toBe("new binary");
	});

	it("keeps a verified replacement with its retained rollback closure", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.cmd");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "new binary");
		const result = await replaceBinaryFixture({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});

		expect(result.ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).text()).toBe("old binary");
	});

	it("reports the verification failure and rollback ACL diagnostic to the update user", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "new binary");
		const replaceNative = native.exactReplaceRetained;
		const snapshot = installActivation.snapshotRegularFile;
		let rollbackRefused = false;
		const snapshotSpy = vi.spyOn(installActivation, "snapshotRegularFile").mockImplementation(async file => {
			if (rollbackRefused && file === targetPath) throw new Error("post-rollback snapshot failed");
			return snapshot(file);
		});
		let calls = 0;
		const replaceSpy = vi.spyOn(native, "exactReplaceRetained").mockImplementation((...args) => {
			if (calls++ === 0) return replaceNative(...args);
			rollbackRefused = true;
			return {
				ok: false,
				code: "acl_present",
				aclFailurePrincipal: "SandboxUsers",
				aclFailureInherited: false,
				aclFailureSide: "source",
			};
		});
		const errors: string[] = [];
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => errors.push(String(message)));
		try {
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async () => ({
						tag: "v999.0.0",
						version: "999.0.0",
						registry: DEFAULT_NPM_REGISTRY,
						warnings: [],
					}),
					resolveUpdateTarget: async () => ({ method: "binary", path: targetPath }),
					performUpdate: async () =>
						replaceBinaryFixture({
							targetPath,
							tempPath,
							backupPath,
							expectedVersion: "999.0.0",
							verifyInstalledVersion: async () => ({
								ok: false,
								actual: "999.0.0",
								path: targetPath,
								smokeTestFailed: true,
								smokeTestOutput: `customer-private-sentinel \u001b[31m Authorization: Bearer abcdefghijklmnopqrstuvwxyz ${"x".repeat(1200)}`,
							}),
						}),
					exit: () => undefined as never,
				},
			);
			expect(calls).toBe(2);
			expect(errors.join("\n")).toContain("installation_rollback_unverified");
			expect(errors.join("\n")).toContain("installed runtime smoke-test failed");
			expect(errors.join("\n")).toContain("SandboxUsers");
			expect(errors.join("\n")).toContain(backupPath);
			expect(errors.join("\n")).not.toContain("abcdefghijklmnopqrstuvwxyz");
			expect(errors.join("\n")).not.toContain("customer-private-sentinel");
			expect(errors.join("\n")).not.toContain("\u001b");
			expect(errors.join("\n")).not.toContain("x".repeat(600));
			expect(errors.join("\n")).toContain("Inspect the uncertain activation before retrying");
			expect(errors.join("\n")).not.toContain("gjc update }");
			expect(errors.join("\n")).not.toContain("reinstall");
		} finally {
			errorSpy.mockRestore();
			replaceSpy.mockRestore();
			snapshotSpy.mockRestore();
		}
	});

	it("keeps the replacement only after it reports the expected version", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc");
		const tempPath = `${targetPath}.new`;
		const backupPath = `${targetPath}.bak`;
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(tempPath, "new binary");

		await replaceBinaryFixture({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => ({ ok: true, actual: "15.1.8", path: targetPath }),
		});

		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(true);
	});
});

describe("update-cli download durability", () => {
	it("fsyncs a written file without altering its contents", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "gjc.new");
		await Bun.write(filePath, "downloaded binary bytes");

		await fsyncFileForTest(filePath);

		expect(await Bun.file(filePath).text()).toBe("downloaded binary bytes");
	});

	it("rejects when the target file does not exist", async () => {
		const dir = await makeTempDir();
		await expect(fsyncFileForTest(path.join(dir, "missing.new"))).rejects.toThrow();
	});

	it("closes the fsync file descriptor on success", async () => {
		const close = vi.fn(async () => {});
		const open = vi.spyOn(fsNode.promises, "open").mockResolvedValue({
			sync: async () => {},
			close,
		} as unknown as Awaited<ReturnType<typeof fsNode.promises.open>>);
		try {
			await fsyncFileForTest("/irrelevant/path");
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			open.mockRestore();
		}
	});

	it("closes the fsync file descriptor even when sync fails", async () => {
		const close = vi.fn(async () => {});
		const open = vi.spyOn(fsNode.promises, "open").mockResolvedValue({
			sync: async () => {
				throw new Error("EIO: sync failed");
			},
			close,
		} as unknown as Awaited<ReturnType<typeof fsNode.promises.open>>);
		try {
			await expect(fsyncFileForTest("/irrelevant/path")).rejects.toThrow("sync failed");
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			open.mockRestore();
		}
	});
});

describe("update artifact filename recognition", () => {
	it("recognizes generated names only for their target and exact extension", () => {
		const targetPath = path.join("/install", "gjc");
		const extendedTargetPath = path.join("/install", "gjc.exe");
		const random = lcgUnit(0x6866cafe);

		for (let index = 0; index < 64; index++) {
			const id = generatedUpdateId(random);
			const version = `${1 + Math.floor(random() * 9)}.${Math.floor(random() * 100)}.${Math.floor(random() * 100)}-rc.${index}+build.${generatedHex(random, 4)}`;
			const timestamp = `${generatedHex(random, 8)}_${index}Z`;

			expect(isUpdateStagingNameForTest(targetPath, `gjc.new.${id}`)).toBe(true);
			expect(isUpdateStagingNameForTest(targetPath, `other.new.${id}`)).toBe(false);
			expect(isUpdateStagingNameForTest(targetPath, `gjc.new.${id}.exe`)).toBe(false);
			expect(isUpdateStagingNameForTest(extendedTargetPath, `gjc.new.${id}.exe`)).toBe(true);
			expect(isUpdateStagingNameForTest(extendedTargetPath, `gjc.new.${id}`)).toBe(false);
			expect(isUpdateStagingNameForTest(extendedTargetPath, `other.new.${id}.exe`)).toBe(false);

			expect(isUpdateBackupNameForTest(targetPath, `gjc.bak.${id}`)).toBe(true);
			expect(isUpdateBackupNameForTest(extendedTargetPath, `gjc.exe.bak.${id}`)).toBe(true);
			expect(isUpdateBackupNameForTest(targetPath, `other.bak.${id}`)).toBe(false);
			expect(isUpdateBackupNameForTest(extendedTargetPath, `other.exe.bak.${id}`)).toBe(false);
			expect(isUpdateBackupNameForTest(targetPath, `gjc.bak.${id}.exe`)).toBe(false);
			expect(isUpdateBackupNameForTest(extendedTargetPath, `gjc.bak.${id}`)).toBe(false);

			expect(isUpdateBackupNameForTest(targetPath, `gjc-${version}.bak.${timestamp}`)).toBe(true);
			expect(isUpdateBackupNameForTest(extendedTargetPath, `gjc.exe-${version}.bak.${timestamp}`)).toBe(true);
			expect(isUpdateBackupNameForTest(targetPath, `other-${version}.bak.${timestamp}`)).toBe(false);
			expect(isUpdateBackupNameForTest(targetPath, `gjc-${version}.old.${timestamp}`)).toBe(false);
			expect(isUpdateBackupNameForTest(targetPath, `gjc.backup.${id}`)).toBe(false);
			expect(isUpdateBackupNameForTest(targetPath, `gjc-not-a-version.bak.${timestamp}`)).toBe(false);
			expect(isUpdateBackupNameForTest(targetPath, `gjc-${version}.bak.${timestamp}!`)).toBe(false);

			const malformedIds = [id.slice(1), id.replaceAll("-", ""), `${id.slice(0, -1)}g`, id.toUpperCase()];
			for (const malformedId of malformedIds) {
				expect(isUpdateStagingNameForTest(targetPath, `gjc.new.${malformedId}`)).toBe(false);
				expect(isUpdateBackupNameForTest(targetPath, `gjc.bak.${malformedId}`)).toBe(false);
			}
		}
	});
});

describe("update-cli binary update flow", () => {
	it("keeps the executable extension on a Windows staging path", async () => {
		const targetPath = path.join(await makeTempDir(), "gjc.exe");
		let downloadedPath: string | undefined;
		const flow: BinaryUpdateFlow = {
			download: async (_url, tempPath) => {
				downloadedPath = tempPath;
			},
			fsync: async () => {},
			replace: async options => options.verifyInstalledVersion(options.expectedVersion),
			verifyInstalledVersion: async expected => ({ ok: true, actual: expected, path: targetPath }),
		};

		await runBinaryUpdateFlow(targetPath, "https://example.test/gjc.exe", "1.2.3", flow);

		expect(downloadedPath).toMatch(/gjc\.new\.[0-9a-f-]+\.exe$/u);
	});

	it("downloads, fsyncs, then replaces and verifies in that order", async () => {
		const calls: string[] = [];
		const targetPath = path.join(await makeTempDir(), "gjc");
		const flow: BinaryUpdateFlow = {
			download: async (url, tempPath) => {
				calls.push(`download ${url} -> ${tempPath}`);
			},
			fsync: async filePath => {
				calls.push(`fsync ${filePath}`);
			},
			replace: async options => {
				calls.push(`replace ${options.tempPath} -> ${options.targetPath}`);
				return options.verifyInstalledVersion(options.expectedVersion);
			},
			verifyInstalledVersion: async expected => {
				calls.push(`verify ${expected}`);
				return { ok: true, actual: expected, path: targetPath };
			},
			beforeReplace: () => {
				calls.push("beforeReplace");
			},
		};

		const result = await runBinaryUpdateFlow(targetPath, "https://example.test/gjc", "1.2.3", flow);

		expect(result.ok).toBe(true);
		expect(calls[0]).toMatch(new RegExp(`^download https://example.test/gjc -> ${targetPath}\\.new\\.`));
		expect(calls[1]).toMatch(new RegExp(`^fsync ${targetPath}\\.new\\.`));
		expect(calls[2]).toBe("beforeReplace");
		expect(calls[3]).toMatch(new RegExp(`^replace ${targetPath}\\.new\\..* -> ${targetPath}$`));
		expect(calls[4]).toBe("verify 1.2.3");
		expect(calls.some(call => call.startsWith("removeTemp "))).toBe(false);
	});

	it("reclaims staging and exact-replace placeholders while retaining only the verified rollback baseline", async () => {
		const home = await makeTempDir();
		const bin = path.join(home, ".local", "bin");
		await fs.mkdir(bin, { recursive: true });
		const targetPath = path.join(bin, "gjc");
		const fixture = (version: string) =>
			`#!/bin/sh\nif [ "$1" = "--version" ]; then printf 'gjc/${version}\\n'; exit 0; fi\nexit 0\n`;
		await writeFixtureFile(targetPath, fixture("1.0.0"));
		const oldStagingPath = path.join(bin, "gjc.new.00000000-0000-4000-8000-000000000001");
		const oldBackupPath = path.join(bin, "gjc.bak.00000000-0000-4000-8000-000000000002");
		const oldVersionedBackupPath = path.join(bin, "gjc-0.17.1.bak.20260929T123456Z");
		await writeFixtureFile(oldStagingPath, "partial stage");
		await writeFixtureFile(oldBackupPath, "unreferenced backup");
		await writeFixtureFile(oldVersionedBackupPath, "legacy unreferenced backup");
		const placeholderSeed = path.join(bin, "placeholder-seed");
		await writeFixtureFile(placeholderSeed, "", 0o600);
		const placeholderInode = (await fs.stat(placeholderSeed, { bigint: true })).ino.toString(16);
		const oldPlaceholderPath = path.join(bin, `.gjc-exact-replace-destination-${placeholderInode}-0`);
		await fs.rename(placeholderSeed, oldPlaceholderPath);
		const oldTime = new Date(Date.now() - 60 * 60 * 1000);
		await fs.utimes(oldPlaceholderPath, oldTime, oldTime);

		for (const version of ["1.0.1", "1.0.2"]) {
			await runBinaryUpdateFlow(targetPath, "unused", version, {
				download: async (_url, tempPath) => writeFixtureFile(tempPath, fixture(version)),
				fsync: fsyncFileForTest,
				replace: replaceBinaryForUpdate,
				verifyInstalledVersion: async expected => {
					await smokeTestPinnedCandidate({ version: expected }, targetPath);
					return { ok: true, actual: expected, path: targetPath };
				},
			});

			const activation = await readActivationRecord(targetPath);
			expect(activation.status).toBe("valid");
			if (activation.status !== "valid") throw new Error("expected verified activation record");
			expect(activation.record.phase).toBe("verified");
			const names = await fs.readdir(bin);
			expect(names.filter(name => name.startsWith("gjc.new."))).toEqual([]);
			expect(names.filter(name => name.startsWith(".gjc-exact-replace-destination-"))).toEqual([]);
			expect(names).not.toContain(path.basename(oldBackupPath));
			expect(names).not.toContain(path.basename(oldVersionedBackupPath));
			const backups = names.filter(name => /^gjc\.bak\./u.test(name));
			expect(backups).toEqual([activation.record.backupName]);
			expect(await Bun.file(path.join(bin, activation.record.backupName)).exists()).toBe(true);
		}
	});

	it("preserves a journal-owned stage when a denied promotion remains pending", async () => {
		const home = await makeTempDir();
		const bin = path.join(home, ".local", "bin");
		await fs.mkdir(bin, { recursive: true });
		const targetPath = path.join(bin, "gjc.exe");
		const fixture = (version: string) =>
			`#!/bin/sh\nif [ "$1" = "--version" ]; then printf 'gjc/${version}\\n'; exit 0; fi\nexit 0\n`;
		await writeFixtureFile(targetPath, fixture("1.0.0"));
		await writeFixtureFile(path.join(bin, "gjc.exe.bak.00000000-0000-4000-8000-000000000003"), "old backup");
		const replaceSpy = vi.spyOn(native, "exactReplaceRetained").mockImplementation(() => {
			return { ok: false, code: "access_denied", windowsErrorCode: "0xC0000022" };
		});
		try {
			await expect(
				runBinaryUpdateFlow(targetPath, "unused", "1.0.1", {
					download: async (_url, tempPath) => writeFixtureFile(tempPath, fixture("1.0.1")),
					fsync: fsyncFileForTest,
					replace: replaceBinaryForUpdate,
					verifyInstalledVersion: async expected => ({ ok: true, actual: expected, path: targetPath }),
				}),
			).rejects.toThrow("access_denied");

			const activation = await readActivationRecord(targetPath);
			expect(activation.status).toBe("valid");
			if (activation.status !== "valid") throw new Error("expected pending activation record");
			expect(activation.record.phase).toBe("pending_activation");
			expect(await Bun.file(activation.record.stagingPath).exists()).toBe(true);
			expect((await fs.readdir(bin)).filter(name => name.startsWith("gjc.exe.bak."))).toEqual([]);
			expect(replaceSpy).toHaveBeenCalled();
		} finally {
			replaceSpy.mockRestore();
		}
	});

	it("preserves a retry candidate when activation-record repointing fails", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "gjc.exe");
		const recordedStage = path.join(dir, "gjc.new.recorded.exe");
		await writeFixtureFile(targetPath, "old binary");
		await writeFixtureFile(recordedStage, "new binary");
		const target = (await snapshotRegularFile(targetPath))!;
		const stage = (await snapshotRegularFile(recordedStage))!;
		const parent = (await snapshotDirectory(dir))!;
		await createActivationRecordFile({
			...buildActivationRecord({
				targetPath,
				targetIdentity: target.identity,
				parentIdentity: parent,
				baselineDigest: target.identity.sha256,
				stagingPath: recordedStage,
				stagingIdentity: stage.identity,
				candidate: { digest: stage.identity.sha256, version: "15.1.8" },
			}),
			phase: "pending_activation",
		});
		await fs.unlink(recordedStage);

		const recordSpy = vi.spyOn(installActivation, "updateActivationRecordFile").mockImplementation(async () => {
			throw new Error("activation_record_compare_and_swap_failed");
		});
		try {
			let failure: unknown;
			let downloadedStage: string | undefined;
			try {
				await runBinaryUpdateFlow(targetPath, "unused", "15.1.8", {
					download: async (_url, tempPath) => {
						downloadedStage = tempPath;
						await writeFixtureFile(tempPath, "new binary");
					},
					fsync: fsyncFileForTest,
					replace: options => replaceBinaryForUpdate({ ...options, verifyStagedVersion: async () => {} }),
					verifyInstalledVersion: async expected => ({ ok: true, actual: expected, path: targetPath }),
				});
			} catch (error) {
				failure = error;
			}

			expect(failure).toBeInstanceOf(ActivationRetryCandidateRepointError);
			if (!(failure instanceof ActivationRetryCandidateRepointError)) {
				throw new Error("expected activation retry candidate repoint error");
			}
			if (!downloadedStage) throw new Error("expected a downloaded retry candidate");
			expect(failure.candidatePath).toBe(downloadedStage);
			expect(await Bun.file(failure.candidatePath).text()).toBe("new binary");
			expect(await Bun.file(targetPath).text()).toBe("old binary");
			const pending = await readActivationRecord(targetPath);
			expect(pending.status).toBe("valid");
			if (pending.status === "valid") {
				expect(pending.record.phase).toBe("pending_activation");
				expect(pending.record.stagingPath).toBe(recordedStage);
			}
		} finally {
			recordSpy.mockRestore();
		}
	});

	it("aborts before replacement/verification when fsync fails", async () => {
		const calls: string[] = [];
		const targetPath = path.join(await makeTempDir(), "gjc");
		let stagingPath: string | undefined;
		const flow: BinaryUpdateFlow = {
			download: async (_url, tempPath) => {
				stagingPath = tempPath;
				calls.push(`download ${tempPath}`);
				await writeFixtureFile(tempPath, "partial candidate");
			},
			fsync: async () => {
				calls.push("fsync");
				throw new Error("EIO: fsync failed");
			},
			replace: async () => {
				calls.push("replace");
				return { ok: true };
			},
			verifyInstalledVersion: async () => {
				calls.push("verify");
				return { ok: true };
			},
		};

		await expect(runBinaryUpdateFlow(targetPath, "https://example.test/gjc", "1.2.3", flow)).rejects.toThrow(
			"fsync failed",
		);

		expect(calls[0]).toMatch(new RegExp(`^download ${targetPath}\\.new\\.`));
		expect(calls[1]).toBe("fsync");
		expect(calls).toHaveLength(2);
		expect(calls).not.toContain("replace");
		expect(calls).not.toContain("verify");
		expect(stagingPath).toBeDefined();
		expect(await Bun.file(stagingPath!).exists()).toBe(false);
	});
});

describe("update-cli release channels", () => {
	it("maps channels to npm dist-tags without ever pointing nightly at latest", () => {
		expect(distTagForChannel("stable")).toBe("latest");
		expect(distTagForChannel("nightly")).toBe("nightly");
	});

	it("accepts only known channel names", () => {
		expect(isUpdateChannel("stable")).toBe(true);
		expect(isUpdateChannel("nightly")).toBe(true);
		expect(isUpdateChannel("beta")).toBe(false);
		expect(isUpdateChannel("")).toBe(false);
	});

	it("parses --channel from spaced and equals forms", () => {
		expect(parseUpdateArgs(["update", "--channel", "nightly"])).toEqual({
			force: false,
			check: false,
			channel: "nightly",
		});
		expect(parseUpdateArgs(["update", "--channel=stable", "--check"])).toEqual({
			force: false,
			check: true,
			channel: "stable",
		});
	});

	it("omits channel when the flag is absent and rejects unknown channels", () => {
		expect(parseUpdateArgs(["update", "--force"])).toEqual({ force: true, check: false });
		expect(parseUpdateArgs(["other"])).toBeUndefined();
		expect(() => parseUpdateArgs(["update", "--channel", "beta"])).toThrow('Invalid --channel "beta"');
		expect(() => parseUpdateArgs(["update", "--channel=nightlyy"])).toThrow("Invalid --channel");
	});

	it("orders nightly prereleases with real semver semantics", () => {
		// A prerelease is older than the stable release with the same core version.
		expect(compareVersionsForTest("0.12.12", "0.12.12-nightly.20260805044024.123.gabcdef123456")).toBeGreaterThan(0);
		// A nightly of a newer core beats the previous stable.
		expect(compareVersionsForTest("0.12.12-nightly.20260805044024.123.gabcdef123456", "0.12.11")).toBeGreaterThan(0);
		// Later nightly timestamps sort after earlier ones.
		expect(
			compareVersionsForTest(
				"0.12.12-nightly.20260806044024.123.gabcdef123456",
				"0.12.12-nightly.20260805044024.123.gabcdef123456",
			),
		).toBeGreaterThan(0);
		expect(compareVersionsForTest("0.12.11", "0.12.11")).toBe(0);
	});

	it("passes the requested channel to the release lookup and prints it for non-stable channels", async () => {
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		const seenChannels: string[] = [];
		try {
			await runUpdateCommand(
				{ force: false, check: true, channel: "nightly" },
				{
					getLatestRelease: async options => {
						seenChannels.push(options?.channel ?? "stable");
						return {
							tag: "v999.0.0-nightly.1.1.gabc",
							version: "999.0.0-nightly.1.1.gabc",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						};
					},
					resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
				},
			);
			expect(seenChannels).toEqual(["nightly"]);
			expect(output.join("\n")).toContain("Update channel: nightly (GitHub prerelease)");
			expect(output.join("\n")).toContain("New version available: 999.0.0-nightly.1.1.gabc");
		} finally {
			logSpy.mockRestore();
		}
	});

	it("defaults to the stable channel and stays silent about it", async () => {
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		const seenChannels: string[] = [];
		try {
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async options => {
						seenChannels.push(options?.channel ?? "stable");
						return { tag: "v0.0.1", version: "0.0.1", registry: DEFAULT_NPM_REGISTRY, warnings: [] };
					},
					resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
				},
			);
			expect(seenChannels).toEqual(["stable"]);
			expect(output.join("\n")).toContain("Already up to date");
			expect(output.join("\n")).not.toContain("Update channel:");
		} finally {
			logSpy.mockRestore();
		}
	});

	it("treats a same-version nightly as up to date instead of NaN-forcing a reinstall", async () => {
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		try {
			// VERSION is the current stable core; a nightly of the same core must not
			// produce the misleading "Forcing reinstall" path without --force.
			await runUpdateCommand(
				{ force: false, check: false, channel: "nightly" },
				{
					getLatestRelease: async () => ({
						tag: "v0.0.0-nightly.1.1.gabc",
						version: "0.0.0-nightly.1.1.gabc",
						registry: DEFAULT_NPM_REGISTRY,
						warnings: [],
					}),
					resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
				},
			);
			expect(output.join("\n")).toContain("Already up to date");
			expect(output.join("\n")).not.toContain("Forcing reinstall");
		} finally {
			logSpy.mockRestore();
		}
	});

	it("prefers the compiled executable over PATH lookup", () => {
		expect(
			resolveGjcPathForTest({
				compiled: true,
				execPath: "/opt/gjc/gjc",
				whichPath: "/usr/bin/gjc",
			}),
		).toBe(path.resolve("/opt/gjc/gjc"));
		expect(
			resolveGjcPathForTest({
				compiled: false,
				execPath: "/opt/gjc/gjc",
				whichPath: "/usr/bin/gjc",
			}),
		).toBe("/usr/bin/gjc");
	});
	it("resolves compiled execPath through a symlink", async () => {
		const dir = await makeTempDir();
		const realFile = path.join(dir, "gjc-real");
		const link = path.join(dir, "gjc-link");
		await Bun.write(realFile, "binary");
		await fs.symlink(realFile, link);
		expect(
			resolveGjcPathForTest({
				compiled: true,
				execPath: link,
				whichPath: "/usr/bin/gjc",
			}),
		).toBe(await fs.realpath(link));
	});

	it("fails closed when the install target cannot be resolved", async () => {
		const output: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation(message => {
			output.push(String(message));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => {
			output.push(String(message));
		});
		try {
			await runUpdateCommand(
				{ force: false, check: false },
				{
					getLatestRelease: async () => ({
						tag: "v0.15.0",
						version: "0.15.0",
						registry: DEFAULT_NPM_REGISTRY,
						warnings: [],
					}),
					resolveUpdateTarget: async () => {
						throw new Error(
							"Current install at /home/alice/.local/bin/gjc is a package-manager shim in the default binary directory",
						);
					},
					exit: ((code?: number) => {
						throw new Error(`exit ${code ?? 0}`);
					}) as typeof process.exit,
				},
			);
			throw new Error("expected exit");
		} catch (err) {
			expect(String(err)).toContain("exit 1");
			expect(output.join("\n")).toContain("package-manager shim in the default binary directory");
			expect(output.join("\n")).not.toContain("Already up to date");
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});

describe("update-cli channel robustness", () => {
	it("rejects a trailing value-less --channel instead of silently ignoring it", () => {
		expect(() => parseUpdateArgs(["update", "--channel"])).toThrow("Missing value for --channel");
	});

	it("requests the GitHub prerelease list for nightly lookups", async () => {
		const requested: string[] = [];
		const release = await getLatestReleaseForTest({
			lookupEnv: () => undefined,
			channel: "nightly",
			fetchImpl: async url => {
				requested.push(String(url));
				return new Response(
					JSON.stringify([
						{ tag_name: "v1.2.3", draft: false, prerelease: false },
						{ tag_name: "v1.2.3-nightly.1.1.gabc", draft: false, prerelease: true },
					]),
					{ status: 200 },
				);
			},
		});

		expect(requested).toEqual(["https://api.github.com/repos/Yeachan-Heo/gajae-code/releases?per_page=40"]);
		expect(release.version).toBe("1.2.3-nightly.1.1.gabc");
	});

	it("fails closed with workflow guidance when no nightly has ever been published", async () => {
		const failing = getLatestReleaseForTest({
			lookupEnv: () => undefined,
			channel: "nightly",
			fetchImpl: async () => new Response("[]", { status: 200 }),
		});

		await expect(failing).rejects.toThrow("nightly channel has no published GitHub prerelease yet");
	});

	it("exits cleanly instead of crashing when the channel reports an unparseable version", async () => {
		const errors: string[] = [];
		const exitCodes: number[] = [];
		const sentinel = new Error("exit");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(message => {
			errors.push(String(message));
		});
		try {
			await expect(
				runUpdateCommand(
					{ force: false, check: false },
					{
						getLatestRelease: async () => ({
							tag: "vnot-a-semver",
							version: "not-a-semver",
							registry: DEFAULT_NPM_REGISTRY,
							warnings: [],
						}),
						resolveUpdateTarget: async () => ({ method: "binary", path: "/tmp/gjc" }),
						exit: code => {
							exitCodes.push(code);
							throw sentinel;
						},
					},
				),
			).rejects.toBe(sentinel);
			expect(exitCodes).toEqual([1]);
			expect(errors.join("\n")).toContain('unparseable version "not-a-semver"');
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("resolves update decisions across the channel matrix", () => {
		// Nightly build switching back to stable installs the semver-lower target.
		expect(
			resolveUpdateDecision({
				comparison: -1,
				force: false,
				channel: "stable",
				currentVersion: "0.12.12-nightly.20260805044024.123.gabcdef123456",
			}),
		).toEqual({ install: true, kind: "switch-back" });
		// The reverse direction never downgrades silently: a same-core nightly
		// behind the installed stable still requires --force.
		expect(
			resolveUpdateDecision({ comparison: -1, force: false, channel: "nightly", currentVersion: "0.12.12" }),
		).toEqual({ install: false, kind: "up-to-date" });
		expect(
			resolveUpdateDecision({ comparison: -1, force: true, channel: "nightly", currentVersion: "0.12.12" }),
		).toEqual({ install: true, kind: "force" });
		// A stable build on the stable channel never treats an older release as a switch-back.
		expect(
			resolveUpdateDecision({ comparison: -1, force: false, channel: "stable", currentVersion: "0.12.12" }),
		).toEqual({ install: false, kind: "up-to-date" });
		// Ordinary newer-version and equal-version behavior is unchanged.
		expect(
			resolveUpdateDecision({ comparison: 1, force: false, channel: "stable", currentVersion: "0.12.11" }),
		).toEqual({ install: true, kind: "new-version" });
		expect(
			resolveUpdateDecision({ comparison: 0, force: false, channel: "stable", currentVersion: "0.12.11" }),
		).toEqual({ install: false, kind: "up-to-date" });
		expect(
			resolveUpdateDecision({
				comparison: 0,
				force: false,
				channel: "stable",
				currentVersion: "0.12.11",
				migrate: true,
			}),
		).toEqual({ install: true, kind: "migrate" });
		expect(
			resolveUpdateDecision({
				comparison: -1,
				force: false,
				channel: "stable",
				currentVersion: "0.12.11",
				migrate: true,
			}),
		).toEqual({ install: false, kind: "up-to-date" });
	});
});

describe("update-cli reported version parsing", () => {
	it("parses stable and nightly prerelease version output", () => {
		expect(parseReportedVersionForTest("gjc/0.12.11")).toBe("0.12.11");
		expect(parseReportedVersionForTest("gjc/0.12.12-nightly.20260805044024.123456789.g6dd873fd26b8\n")).toBe(
			"0.12.12-nightly.20260805044024.123456789.g6dd873fd26b8",
		);
		expect(parseReportedVersionForTest("gjc: no version")).toBeUndefined();
	});
});
describe("update-cli binary-first target policy", () => {
	it("installs standalone binaries under the user install dir, not Bun's global bin", () => {
		expect(defaultUserBinaryPathForTest("linux", { GJC_INSTALL_DIR: "/tmp/gjc-bin", HOME: "/home/alice" })).toBe(
			"/tmp/gjc-bin/gjc",
		);
		expect(
			defaultUserBinaryPathForTest("win32", { GJC_INSTALL_DIR: "D:\\tools", USERPROFILE: "C:\\Users\\alice" }),
		).toBe("D:\\tools\\gjc.exe");
		expect(defaultUserBinaryPathForTest("linux", { HOME: "/home/alice" })).toBe("/home/alice/.local/bin/gjc");
	});

	it("protects this repository checkout from self-overwrite", () => {
		expect(isProtectedSourcePathForTest(path.join(repoRoot, "packages/coding-agent/src/cli.ts"))).toBe(true);
		expect(isProtectedSourcePathForTest("/tmp/unrelated/gjc")).toBe(false);
	});

	it("keeps bun-global path detection as a shim classifier, not an install method", () => {
		expect(resolveUpdateMethodForTest("/Users/test/.bun/bin/gjc", "/Users/test/.bun/bin")).toBe("bun");
		expect(resolveUpdateMethodForTest("/Users/test/.local/bin/gjc", "/Users/test/.bun/bin")).toBe("binary");
	});
});
