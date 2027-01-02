import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..", "..");
const installScript = path.join(repoRoot, "scripts", "install.sh");
const rootInstallScript = path.join(repoRoot, "install.sh");

const EXISTING_BINARY = '#!/bin/sh\necho "gjc 0.8.1 (existing install)"\n';
const VERSION = "0.9.0";
const TAG = `v${VERSION}`;

function hostBinaryName(): string {
	const osName = process.platform === "darwin" ? "darwin" : "linux";
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	return `gjc-${osName}-${arch}`;
}

function sha256(content: string | Buffer): string {
	return crypto.createHash("sha256").update(content).digest("hex");
}

function fakeGjcScript(options: {
	version: string;
	smokeFails?: boolean;
	truncated?: boolean;
	recoveryFails?: boolean;
	retireFails?: boolean;
	persistFails?: boolean;
	clearFails?: boolean;
	supportsRecovery?: boolean;
	supportsRetireOnly?: boolean;
	logPrefix?: string;
}): string {
	if (options.truncated) return "truncated";
	const smoke = options.smokeFails ? "exit 1" : "exit 0";
	const recovery = options.recoveryFails ? "exit 1" : "exit 0";
	const retirement = options.retireFails ? "exit 1" : "exit 0";
	const persist = options.persistFails ? "exit 1" : "exit 0";
	const clear = options.clearFails ? "exit 1" : "exit 0";
	const baseHelp = options.supportsRecovery === false ? "usage" : "update-recovery";
	const help =
		options.supportsRetireOnly === false
			? baseHelp
			: `${baseHelp} retire-only persist-intent-only clear-intent-only`;
	const logPrefix = options.logPrefix ?? "";
	return [
		"#!/bin/sh",
		`if [ -n "\${GJC_FAKE_GJC_LOG:-}" ]; then printf '%s\\n' "${logPrefix}$*" >> "$GJC_FAKE_GJC_LOG"; fi`,
		`if [ "$1" = "--version" ]; then echo "gjc/${options.version}"; exit 0; fi`,
		`if [ "$1" = "--smoke-test" ]; then ${smoke}; fi`,
		`if [ "$1" = "update" ] && [ "$2" = "--help" ]; then echo "${help}"; exit 0; fi`,
		`if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--retire-only" ]; then`,
		`  if [ -n "\${GJC_INTENT_FILE:-}" ]; then : > "$GJC_INTENT_FILE"; fi`,
		`  ${retirement}`,
		`fi`,
		`if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--persist-intent-only" ]; then`,
		`  if [ -n "\${GJC_INTENT_FILE:-}" ]; then : > "$GJC_INTENT_FILE"; fi`,
		`  ${persist}`,
		`fi`,
		`if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--clear-intent-only" ]; then`,
		`  if [ -n "\${GJC_INTENT_FILE:-}" ]; then rm -f "$GJC_INTENT_FILE"; fi`,
		`  ${clear}`,
		`fi`,
		`if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" != "--retire-only" ] && [ "$3" != "--persist-intent-only" ] && [ "$3" != "--clear-intent-only" ]; then`,
		`  if [ -n "\${GJC_INTENT_FILE:-}" ]; then rm -f "$GJC_INTENT_FILE"; fi`,
		`  ${recovery}`,
		`fi`,
		"echo new-binary",
		"exit 0",
		"",
	].join("\n");
}

const DAEMON_RUNTIME = {
	mode: "compiled",
	execPath: "/usr/local/bin/gjc",
	reloadPicksUpSourceEdits: false,
} as const;

function daemonStatus(kind: string, configured: boolean, health: string) {
	return {
		kind,
		configured,
		health,
		runtime: { ...DAEMON_RUNTIME },
	};
}

function daemonResult(kind: string, ok: boolean, configured: boolean, beforeHealth: string, afterHealth: string) {
	return {
		kind,
		action: "stop",
		ok,
		before: daemonStatus(kind, configured, beforeHealth),
		after: daemonStatus(kind, configured, afterHealth),
	};
}

// v0.24.1 daemon stop --json success output is the raw DaemonOperationResult array.
function daemonStopOutputResult(
	kind: string,
	ok: boolean,
	configured: boolean,
	beforeHealth: string,
	afterHealth: string,
) {
	return {
		...daemonResult(kind, ok, configured, beforeHealth, afterHealth),
		message: ok ? `stopped ${kind} daemon` : `${kind} notifications are not configured`,
		warnings: [],
	};
}

// Legacy candidate without retire-only: it supports update-recovery and emits
// the v0.24.1 public daemon error envelope that the installer must parse per provider.
function legacyCandidateScript(options: {
	version: string;
	logPrefix?: string;
	statusJson?: string;
	statusExit?: number;
	stopJson: string;
	stopExit?: number;
	recoveryFails?: boolean;
	createStateOnStop?: string;
}): string {
	const logPrefix = options.logPrefix ?? "";
	const createStateOnStop = options.createStateOnStop
		? `  mkdir -p "$(dirname '${options.createStateOnStop.replace(/'/g, "'\\''")}')"\n  printf '%s\\n' '{"pid":1}' > '${options.createStateOnStop.replace(/'/g, "'\\''")}'`
		: "";
	const statusJson =
		options.statusJson ??
		JSON.stringify(
			[
				daemonStatus("telegram", false, "not_configured"),
				daemonStatus("discord", false, "not_configured"),
				daemonStatus("slack", false, "not_configured"),
			],
			null,
			2,
		);
	const statusExit = options.statusExit ?? 0;
	const stopExit = options.stopExit ?? 1;
	const recovery = options.recoveryFails ? "exit 1" : "exit 0";
	return [
		"#!/bin/sh",
		`if [ -n "\${GJC_FAKE_GJC_LOG:-}" ]; then printf '%s\\n' "${logPrefix}$*" >> "$GJC_FAKE_GJC_LOG"; fi`,
		`if [ "$1" = "--version" ]; then echo "gjc/${options.version}"; exit 0; fi`,
		`if [ "$1" = "--smoke-test" ]; then exit 0; fi`,
		`if [ "$1" = "update" ] && [ "$2" = "--help" ]; then echo "update-recovery"; exit 0; fi`,
		`if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" != "--retire-only" ]; then ${recovery}; fi`,
		`if [ "$1" = "daemon" ] && [ "$2" = "status" ]; then`,
		"  cat <<'JSON'",
		statusJson,
		"JSON",
		`  exit ${statusExit}`,
		"fi",
		`if [ "$1" = "daemon" ] && [ "$2" = "stop" ]; then`,
		...(createStateOnStop ? [createStateOnStop] : []),
		"  cat <<'JSON'",
		options.stopJson,
		"JSON",
		`  exit ${stopExit}`,
		"fi",
		"exit 0",
		"",
	].join("\n");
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

function unconfiguredStopJson(): string {
	return daemonMixedErrorEnvelope([
		daemonResult("telegram", false, false, "not_configured", "not_configured"),
		daemonResult("discord", false, false, "not_configured", "not_configured"),
		daemonResult("slack", false, false, "not_configured", "not_configured"),
	]);
}

function writeLegacyStopInstallFixture(stopJson = unconfiguredStopJson()): void {
	const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
	writeCurlShim(sandbox.shimDir, {
		assets: {
			[hostBinaryName()]: payload,
			"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
		},
	});
}

function daemonMixedErrorEnvelope(
	partialResults: Array<Record<string, unknown>>,
	errorCode = "daemon_mixed",
): string {
	const targets = partialResults.map(result => ({
		kind: result.kind,
		outcome: result.ok === true ? "applied" : "unknown",
	}));
	const outcomeCertainty = targets.every(target => target.outcome === "applied")
		? "applied"
		: targets.every(target => target.outcome === "not-applied")
			? "not-applied"
			: "unknown";
	const nextSteps: Array<{
		description: string;
		disruption: string;
		requiresConfirmation: boolean;
		executable?: string;
		argv?: string[];
	}> = (["telegram", "discord", "slack"] as const).flatMap(kind => {
		const matches = targets.filter(target => target.kind === kind);
		if (matches.length === 0) return [];
		const outcome = matches.every(target => target.outcome === "applied")
			? "applied"
			: matches.every(target => target.outcome === "not-applied")
				? "not-applied"
				: "unknown";
		return [
			{
				description: `${kind}: outcome ${outcome}. Inspect this target; do not replay a successful mutation.`,
				disruption: "none",
				requiresConfirmation: false,
				executable: "gjc",
				argv: ["daemon", "status", kind],
			},
		];
	});
	if (outcomeCertainty === "unknown") {
		nextSteps.push({
			description: "The operation outcome is unknown. Reconcile available evidence and do not blindly retry.",
			disruption: "none",
			requiresConfirmation: false,
		});
	}
	return JSON.stringify({
		schema: "gjc.command-error",
		version: 1,
		ok: false,
		command: ["daemon", "stop"],
		error: {
			code: errorCode,
			category: "operation",
			message: "Some daemon targets failed. Do not repeat mutations that already succeeded.",
			retryability: "unknown",
			outcomeCertainty,
			references: [],
			nextSteps,
			partialResults,
		},
		omittedOptional: [],
		complete: true,
		evidence: { status: "inline" },
		continuation: null,
	});
}

interface Sandbox {
	root: string;
	shimDir: string;
	installDir: string;
}

let sandbox: Sandbox;

interface CurlFixture {
	latestJson?: string;
	latestStatus?: number;
	latestTransportFailure?: boolean;
	tagJson?: Record<string, string>;
	releasesJson?: string;
	webRedirect?: string;
	webInitialStatus?: number;
	webFinalStatus?: number;
	callsFile?: string;
	assets: Record<string, string | Buffer>;
	missingAssets?: string[];
	failDownload?: boolean;
	emptyDownload?: boolean;
}

function writeCurlShim(dir: string, fixture: CurlFixture): void {
	const fixturePath = path.join(dir, "fixture.json");
	fs.writeFileSync(
		fixturePath,
		JSON.stringify({
			latestJson: fixture.latestJson ?? JSON.stringify({ tag_name: TAG, draft: false, prerelease: false }),
			latestStatus: fixture.latestStatus ?? 200,
			latestTransportFailure: fixture.latestTransportFailure === true,
			tagJson: fixture.tagJson ?? {},
			releasesJson:
				fixture.releasesJson ??
				JSON.stringify(
					[
						{ tag_name: "v0.9.1-nightly.1.1.gabc", draft: false, prerelease: true },
						{ tag_name: TAG, draft: false, prerelease: false },
					],
					null,
					2,
				),
			assets: Object.fromEntries(
				Object.entries(fixture.assets).map(([name, body]) => [
					name,
					Buffer.isBuffer(body) ? body.toString("base64") : Buffer.from(body).toString("base64"),
				]),
			),
			webRedirect: fixture.webRedirect ?? `https://github.com/Yeachan-Heo/gajae-code/releases/tag/${TAG}`,
			webInitialStatus: fixture.webInitialStatus ?? 302,
			webFinalStatus: fixture.webFinalStatus ?? 200,
			callsFile: fixture.callsFile ?? "",
			missingAssets: fixture.missingAssets ?? [],
			failDownload: fixture.failDownload === true,
			emptyDownload: fixture.emptyDownload === true,
		}),
	);
	const shim = `#!/bin/sh
FIXTURE="${fixturePath}"
out=""
url=""
prev=""
follow="0"
fail="0"
write_fmt=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  if [ "$prev" = "-w" ]; then write_fmt="$arg"; fi
  case "$arg" in
    -*L*) follow="1" ;;
    -*f*) fail="1" ;;
    -w*) write_fmt="\${arg#-w}" ;;
  esac
  case "$arg" in
    https://*|http://*) url="$arg" ;;
  esac
  prev="$arg"
done
python3 - "$FIXTURE" "$url" "$out" "$follow" "$fail" "$write_fmt" <<'PY'
import json, os, sys
fixture = json.load(open(sys.argv[1]))
url = sys.argv[2]
out = sys.argv[3] if len(sys.argv) > 3 else ""
follow = sys.argv[4] == "1" if len(sys.argv) > 4 else False
fail = sys.argv[5] == "1" if len(sys.argv) > 5 else False
write_fmt = sys.argv[6] if len(sys.argv) > 6 else ""
calls_file = fixture.get("callsFile")
if calls_file:
    with open(calls_file, "a") as calls:
        calls.write(url + "\\n")
def write(data: bytes, code: int = 0, http: str = "200", stdout = None):
    if out:
        open(out, "wb").write(data)
    sys.stdout.write(http if stdout is None else stdout)
    sys.exit(code)
if "api.github.com" in url and "/releases/latest" in url:
    if fixture.get("latestTransportFailure"):
        sys.exit(6)
    status = int(fixture.get("latestStatus", 200))
    code = 22 if fail and status >= 400 else 0
    write(fixture["latestJson"].encode(), code, str(status))
if "github.com" in url and "/releases/latest" in url:
    initial_status = int(fixture.get("webInitialStatus", 302))
    final_status = int(fixture.get("webFinalStatus", 200))
    status = final_status if follow else initial_status
    location = fixture["webRedirect"]
    effective = location
    if write_fmt == "%{url_effective}":
        output = effective if follow else url
    elif write_fmt == "%{redirect_url}":
        output = location if not follow else ""
    else:
        output = None
    code = 22 if fail and status >= 400 else 0
    write(b"", code, str(status), output)
if "api.github.com" in url and "/releases?per_page" in url:
    write(fixture["releasesJson"].encode())
if "api.github.com" in url and "/releases/tags/" in url:
    tag = url.rsplit("/", 1)[-1]
    payload = fixture.get("tagJson", {}).get(tag) or json.dumps({"tag_name": tag})
    write(payload.encode())
if fixture.get("failDownload"):
    sys.exit(22)
name = url.rsplit("/", 1)[-1]
if name in fixture.get("missingAssets", []):
    if name.endswith(".sha256") or name.endswith(".json"):
        write(b"", 0, "404")
    sys.exit(22)
if fixture.get("emptyDownload") and not name.endswith(".sha256") and not name.endswith(".json"):
    write(b"", 0)
assets = fixture.get("assets", {})
if name in assets:
    write(__import__("base64").b64decode(assets[name]))
if name.endswith(".sha256") or name.endswith("gajae-release-binaries-v1.json"):
    write(b"", 0, "404")
sys.exit(22)
PY
`;
	const shimPath = path.join(dir, "curl");
	fs.writeFileSync(shimPath, shim);
	fs.chmodSync(shimPath, 0o755);
}

function writeFailingBun(dir: string): void {
	const bunPath = path.join(dir, "bun");
	const markerPath = path.join(dir, "bun-invoked");
	const quotedMarker = `'${markerPath.replace(/'/g, "'\\''")}'`;
	fs.writeFileSync(
		bunPath,
		`#!/bin/sh\n: > ${quotedMarker}\necho 'bun should not run' >&2\nexit 99\n`,
	);
	fs.chmodSync(bunPath, 0o755);
}

function writeRecordingBun(dir: string): void {
	const bunPath = path.join(dir, "bun");
	const shim = `#!/bin/sh
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then exit 1; fi
printf '%s\\n' "$*" >> "\${GJC_DEV_COMMAND_LOG:?}"
printf '%s\\n' "$(pwd)" >> "\${GJC_DEV_CWD_LOG:?}"
case "$*" in
  "install"|"run build"|"run install:dev:bin") exit 0 ;;
  *) echo "unexpected bun command: $*" >&2; exit 98 ;;
esac
`;
	fs.writeFileSync(bunPath, shim);
	fs.chmodSync(bunPath, 0o755);
	const gjcPath = path.join(dir, "gjc");
	fs.writeFileSync(
		gjcPath,
		fakeGjcScript({ version: "0.9.0" }).replace(
			'if [ -n "${GJC_FAKE_GJC_LOG:-}" ]; then printf \'%s\\n\' "$*" >> "$GJC_FAKE_GJC_LOG"; fi',
			'if [ -n "${GJC_FAKE_GJC_LOG:-}" ]; then printf \'%s\\n\' "$*" >> "$GJC_FAKE_GJC_LOG"; fi',
		),
	);
	fs.chmodSync(gjcPath, 0o755);
}

function writeSourceBun(dir: string, binDir: string): void {
	const bunPath = path.join(dir, "bun");
	const shim = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\\n' "${binDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then exit 0; fi
echo "unexpected source bun command: $*" >&2
exit 98
`;
	fs.writeFileSync(bunPath, shim);
	fs.chmodSync(bunPath, 0o755);
}

function writeLockRaceShims(dir: string): void {
	const binDir = process.platform === "darwin" ? "/bin" : "/usr/bin";
	const psShim = `#!/bin/sh
barrier="$GJC_LOCK_RACE_DIR"
if [ "\${1:-}" = "-p" ] && [ -n "$barrier" ]; then
  if mkdir "$barrier/ps-first" 2>/dev/null; then
    while [ ! -f "$barrier/ps-release" ]; do sleep 0.01; done
  else
    : > "$barrier/ps-release"
  fi
fi
exit 1
`;
	const catShim = `#!/bin/sh
barrier="$GJC_LOCK_RACE_DIR"
lock="$GJC_INSTALL_DIR/.gjc-install.lock"
if [ "\${1:-}" = "$lock" ] && [ -n "$barrier" ]; then
  if mkdir "$barrier/cat-first" 2>/dev/null; then
    while [ ! -f "$barrier/cat-release" ]; do sleep 0.01; done
  else
    : > "$barrier/cat-release"
  fi
fi
exec "${binDir}/cat" "$@"
`;
	const mvShim = `#!/bin/sh
barrier="$GJC_LOCK_RACE_DIR"
lock="$GJC_INSTALL_DIR/.gjc-install.lock"
source="$1"
destination="$2"
if [ "$source" = "$lock" ]; then
  case "$destination" in
    "$source.stale."*)
      if [ -n "$barrier" ] && mkdir "$barrier/mv-first" 2>/dev/null; then
        "${binDir}/mv" "$@"
        exit $?
      fi
      if [ -n "$barrier" ]; then
        while [ ! -f "$source" ]; do sleep 0.01; done
      fi
      ;;
  esac
fi
exec "${binDir}/mv" "$@"
`;
	for (const [name, content] of [
		["ps", psShim],
		["cat", catShim],
		["mv", mvShim],
	] as const) {
		const shimPath = path.join(dir, name);
		fs.writeFileSync(shimPath, content);
		fs.chmodSync(shimPath, 0o755);
	}
}

interface InstallerOptions {
	cwd?: string;
	script?: string;
	shell?: string;
}

async function runInstaller(
	args: string[],
	env: Record<string, string> = {},
	options: InstallerOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn([options.shell ?? "sh", options.script ?? installScript, ...args], {
		cwd: options.cwd ?? repoRoot,
		env: {
			...process.env,
			PATH: `${sandbox.shimDir}:/usr/bin:/bin`,
			GJC_INSTALL_DIR: sandbox.installDir,
			HOME: sandbox.root,
			GITHUB_TOKEN: "",
			GH_TOKEN: "",
			GJC_CONFIG_DIR: "",
			PI_CONFIG_DIR: "",
			GJC_CODING_AGENT_DIR: "",
			PI_CODING_AGENT_DIR: "",
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

async function runPipedInstaller(
	args: string[],
	env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(["sh", "-s", "--", ...args], {
		cwd: repoRoot,
		stdin: "pipe",
		env: {
			...process.env,
			PATH: `${sandbox.shimDir}:/usr/bin:/bin`,
			GJC_INSTALL_DIR: sandbox.installDir,
			HOME: sandbox.root,
			GITHUB_TOKEN: "",
			GH_TOKEN: "",
			GJC_CONFIG_DIR: "",
			PI_CONFIG_DIR: "",
			GJC_CODING_AGENT_DIR: "",
			PI_CODING_AGENT_DIR: "",
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	proc.stdin.write(await Bun.file(installScript).text());
	proc.stdin.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

function writeFailingBunForSourceInstall(dir: string, sourceBinDir: string): void {
	const bunPath = path.join(dir, "bun");
	fs.writeFileSync(
		bunPath,
		`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then exit 1; fi
exit 98
`,
	);
	fs.chmodSync(bunPath, 0o755);
}

function setupSourceFallbackProject(dotenvLine: string): string {
	const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
	fs.mkdirSync(sourceBinDir, { recursive: true });
	const gjcPath = path.join(sourceBinDir, "gjc");
	fs.writeFileSync(gjcPath, fakeGjcScript({ version: VERSION, supportsRetireOnly: false }));
	fs.chmodSync(gjcPath, 0o755);
	writeFailingBunForSourceInstall(sandbox.shimDir, sourceBinDir);
	const projectDir = fs.mkdtempSync(path.join(sandbox.root, "project-"));
	if (dotenvLine) fs.writeFileSync(path.join(projectDir, ".env"), `${dotenvLine}\n`);
	return projectDir;
}

beforeEach(() => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-install-sh-"));
	const shimDir = path.join(root, "shim-bin");
	const installDir = path.join(root, "install");
	fs.mkdirSync(shimDir, { recursive: true });
	fs.mkdirSync(installDir, { recursive: true });
	sandbox = { root, shimDir, installDir };
	writeFailingBun(shimDir);
});

afterEach(() => {
	fs.rmSync(sandbox.root, { recursive: true, force: true });
});

describe("install.sh binary-first contract", () => {
	test("never installs or invokes bun on the default path, even when bun is present", async () => {
		const installer = await Bun.file(installScript).text();
		expect(installer).not.toContain("bun.sh/install");
		expect(installer).toContain("never downloads Bun");
		expect(installer).toContain('MODE="binary"');
		expect(installer).not.toContain("Default: use bun if available");

		const binaryName = hostBinaryName();
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[binaryName]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${binaryName}\n`,
			},
		});
		const result = await runInstaller([]);
		expect(result.stderr).not.toContain("bun should not run");
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
		// A fresh binary install has no installed destination runtime to probe;
		// it must not execute a PATH-resolved bun shim while resolving one.
		expect(fs.existsSync(path.join(sandbox.shimDir, "bun-invoked"))).toBe(false);
	});

	test("fresh binary install never executes a PATH-resolved bun shim before validating it", async () => {
		const binaryName = hostBinaryName();
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[binaryName]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${binaryName}\n`,
			},
		});
		const markerPath = path.join(sandbox.shimDir, "bun-invoked");
		fs.rmSync(markerPath, { force: true });

		const result = await runInstaller(["--binary"]);

		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(markerPath)).toBe(false);
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
	});

	test("documents --dev in installer help", async () => {
		const result = await runInstaller(["--help"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("--dev");
		expect(result.stdout).toContain("current checkout");
	});

	test("--dev runs the build and install shortcuts from the checkout root", async () => {
		const commandLog = path.join(sandbox.root, "bun-commands.log");
		const cwdLog = path.join(sandbox.root, "bun-cwds.log");
		writeRecordingBun(sandbox.shimDir);

		const result = await runInstaller(
			["--dev"],
			{
				GJC_DEV_COMMAND_LOG: commandLog,
				GJC_DEV_CWD_LOG: cwdLog,
			},
			{ cwd: sandbox.root },
		);

		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(commandLog, "utf8").trim().split("\n")).toEqual([
			"install",
			"run build",
			"run install:dev:bin",
		]);
		expect(fs.readFileSync(cwdLog, "utf8").trim().split("\n")).toEqual([repoRoot, repoRoot, repoRoot]);
	});

	test("--dev rejects a non-checkout script without invoking Bun", async () => {
		const script = path.join(sandbox.root, "not-a-checkout", "scripts", "install.sh");
		fs.mkdirSync(path.dirname(script), { recursive: true });
		fs.copyFileSync(installScript, script);
		const commandLog = path.join(sandbox.root, "bun-commands.log");
		writeRecordingBun(sandbox.shimDir);

		const result = await runInstaller(
			["--dev"],
			{
				GJC_DEV_COMMAND_LOG: commandLog,
				GJC_DEV_CWD_LOG: path.join(sandbox.root, "bun-cwds.log"),
			},
			{ cwd: sandbox.root, script },
		);

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("GJC checkout");
		expect(fs.existsSync(commandLog)).toBe(false);
	});

	test("--dev rejects piped installers without invoking Bun", async () => {
		const commandLog = path.join(sandbox.root, "bun-commands.log");
		writeRecordingBun(sandbox.shimDir);

		const result = await runPipedInstaller(["--dev"], {
			GJC_DEV_COMMAND_LOG: commandLog,
			GJC_DEV_CWD_LOG: path.join(sandbox.root, "bun-cwds.log"),
		});

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("piped");
		expect(fs.existsSync(commandLog)).toBe(false);
	});

	test("--dev requires Bun without falling back to a release download", async () => {
		const result = await runInstaller(["--dev"], { PATH: "/usr/bin:/bin" });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toMatch(/requires an existing Bun/i);
		expect(fs.readdirSync(sandbox.installDir)).toEqual([]);
	});

	test("--dev rejects release options that would be ignored", async () => {
		for (const args of [
			["--dev", "--ref", "v0.15.0"],
			["--dev", "--channel", "nightly"],
		]) {
			const result = await runInstaller(args);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr + result.stdout).toContain("--dev cannot be combined");
		}
	});

	test("root install.sh execs the canonical scripts/install.sh from a clone", async () => {
		const root = await Bun.file(rootInstallScript).text();
		expect(root).toContain("scripts/install.sh");
		expect(root).toContain("https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh");
		expect(root).not.toContain("exec sh \"$TMP\"");
		const binaryName = hostBinaryName();
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[binaryName]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${binaryName}\n`,
			},
		});
		const proc = Bun.spawn(["sh", rootInstallScript], {
			env: {
				...process.env,
				PATH: `${sandbox.shimDir}:/usr/bin:/bin`,
				GJC_INSTALL_DIR: sandbox.installDir,
				HOME: sandbox.root,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const exitCode = await proc.exited;
		expect(exitCode).toBe(0);
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
	});

	test("a failed download leaves the existing gjc binary untouched", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		writeCurlShim(sandbox.shimDir, { assets: {}, failDownload: true });

		const result = await runInstaller(["--binary"]);

		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(EXISTING_BINARY);
	});

	test("an empty download leaves the existing gjc binary untouched", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		writeCurlShim(sandbox.shimDir, { assets: { [hostBinaryName()]: "" }, emptyDownload: true });

		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(EXISTING_BINARY);
	});

	test("checksum mismatch leaves the existing binary untouched", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${"a".repeat(64)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Checksum mismatch");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(EXISTING_BINARY);
	});

	test("version/smoke failure restores the previous binary", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: "9.9.9", smokeFails: true });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(EXISTING_BINARY);
	});

	test("failed verification restores the previous binary and recovers with the restored runtime", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: "9.9.9", smokeFails: true, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Verification failed");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:update update-recovery --retire-only");
		expect(calls).toContain("old:update update-recovery");
	});

	test("failed verification rollback reports restored-runtime recovery failure", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", recoveryFails: true, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: "9.9.9", smokeFails: true, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).not.toBe(0);
		const output = result.stderr + result.stdout;
		expect(output).toContain("Verification failed");
		expect(output).toContain("post-update daemon recovery failed");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
	});

	test("failed publication restores the previous binary and recovers with the restored runtime", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then src="$2"; dest="$3"; else src="$1"; dest="$2"; fi
case "$src" in
  *"/gjc.download."*) [ "$dest" = "${existingPath}" ] && exit 1 ;;
esac
exec "${realMv}" "$@"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to publish the downloaded binary");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("old:update update-recovery");
	});

	test("a successful download replaces the binary, verifies, and leaves no temp files", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(payload);
		expect(fs.statSync(existingPath).mode & 0o100).toBe(0o100);
		const leftover = fs.readdirSync(sandbox.installDir).filter(name => name !== "gjc");
		expect(leftover).toEqual([]);
	});

	test("a successful binary replacement retires before publishing and recovers after verification", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		const retirementIndex = calls.indexOf("update update-recovery --retire-only");
		const recoveryIndex = calls.lastIndexOf("update update-recovery");
		expect(retirementIndex).toBeGreaterThan(-1);
		expect(recoveryIndex).toBeGreaterThan(retirementIndex);
	});

	test("persists base-era intent before publication without stopping the legacy daemon", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", supportsRetireOnly: false, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const retirePathLog = path.join(sandbox.root, "retire-paths.log");
		const persistPathLog = path.join(sandbox.root, "persist-paths.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = [
			"#!/bin/sh",
			`if [ -n "\${GJC_FAKE_GJC_LOG:-}" ]; then printf '%s\\n' "new:$*" >> "$GJC_FAKE_GJC_LOG"; fi`,
			`if [ "$1" = "--version" ]; then echo "gjc/${VERSION}"; exit 0; fi`,
			`if [ "$1" = "--smoke-test" ]; then exit 0; fi`,
			'if [ "$1" = "update" ] && [ "$2" = "--help" ]; then echo "update-recovery retire-only persist-intent-only clear-intent-only"; exit 0; fi',
			'if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--persist-intent-only" ]; then printf \'%s\\n\' "$0" >> "$GJC_PERSIST_PATH_LOG"; : > "$GJC_INTENT_FILE"; exit 0; fi',
			'if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--retire-only" ]; then printf \'%s\\n\' "$0" >> "$GJC_RETIRE_PATH_LOG"; : > "$GJC_INTENT_FILE"; exit 0; fi',
			'if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--clear-intent-only" ]; then rm -f "$GJC_INTENT_FILE"; exit 0; fi',
			'if [ "$1" = "update" ] && [ "$2" = "update-recovery" ]; then rm -f "$GJC_INTENT_FILE"; exit 0; fi',
			"exit 0",
			"",
		].join("\n");
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(
			["--binary"],
			{
				GJC_FAKE_GJC_LOG: invocationLog,
				GJC_RETIRE_PATH_LOG: retirePathLog,
				GJC_PERSIST_PATH_LOG: persistPathLog,
				GJC_INTENT_FILE: intentFile,
			},
		);
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(retirePathLog, "utf8").trim()).toBe(existingPath);
		const persistPath = fs.readFileSync(persistPathLog, "utf8").trim();
		expect(path.dirname(persistPath)).toBe(sandbox.installDir);
		expect(path.basename(persistPath)).toStartWith("gjc.download.");
		expect(fs.existsSync(intentFile)).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		const persistIndex = calls.indexOf("new:update update-recovery --persist-intent-only");
		const retirementIndex = calls.indexOf("new:update update-recovery --retire-only");
		const recoveryIndex = calls.lastIndexOf("new:update update-recovery");
		expect(persistIndex).toBeGreaterThan(-1);
		expect(retirementIndex).toBeGreaterThan(persistIndex);
		expect(recoveryIndex).toBeGreaterThan(retirementIndex);
		expect(calls).not.toContain("old:update update-recovery");
		expect(calls).not.toContain("old:daemon stop --all --force");
	});

	test("an interruption after base-era publication leaves the persisted intent for startup recovery", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", supportsRetireOnly: false, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then source="$2"; dest="$3"; else source="$1"; dest="$2"; fi
"${realMv}" "$@"
status=$?
if [ "$status" -eq 0 ] && [ "$dest" = "${existingPath}" ]; then
  case "$source" in
    *"/gjc.download."*) kill -TERM "$PPID" ;;
  esac
fi
exit "$status"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(payload);
		expect(fs.existsSync(intentFile)).toBe(true);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:update update-recovery --persist-intent-only");
		expect(calls).not.toContain("new:update update-recovery --retire-only");
		expect(calls).not.toContain("new:update update-recovery --clear-intent-only");
	});

	test("verification failure for a base-era install restores service and consumes pre-published intent", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", supportsRetireOnly: false, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: "9.9.9", smokeFails: true, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		expect(fs.existsSync(intentFile)).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		const persistIndex = calls.indexOf("new:update update-recovery --persist-intent-only");
		const recoveryIndex = calls.indexOf("old:update update-recovery");
		const clearIndex = calls.indexOf("new:update update-recovery --clear-intent-only");
		expect(persistIndex).toBeGreaterThan(-1);
		expect(recoveryIndex).toBeGreaterThan(persistIndex);
		expect(clearIndex).toBeGreaterThan(recoveryIndex);
		expect(calls).not.toContain("new:update update-recovery --retire-only");
	});

	test("failed publication for a base-era install restores service and consumes pre-published intent", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", supportsRetireOnly: false, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then source="$2"; dest="$3"; else source="$1"; dest="$2"; fi
case "$source" in
  *"/gjc.download."*) [ "$dest" = "${existingPath}" ] && exit 1 ;;
esac
exec "${realMv}" "$@"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to publish the downloaded binary");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		expect(fs.existsSync(intentFile)).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		const persistIndex = calls.indexOf("new:update update-recovery --persist-intent-only");
		const recoveryIndex = calls.indexOf("old:update update-recovery");
		const clearIndex = calls.indexOf("new:update update-recovery --clear-intent-only");
		expect(persistIndex).toBeGreaterThan(-1);
		expect(recoveryIndex).toBeGreaterThan(persistIndex);
		expect(clearIndex).toBeGreaterThan(recoveryIndex);
	});

	test("failed publication after deferred retirement preserves base-era live daemons", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({
			version: "0.8.1",
			supportsRecovery: false,
			supportsRetireOnly: false,
			logPrefix: "old:",
		});
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then source="$2"; dest="$3"; else source="$1"; dest="$2"; fi
case "$source" in
  *"/gjc.download."*) [ "$dest" = "${existingPath}" ] && exit 1 ;;
esac
exec "${realMv}" "$@"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		expect(fs.existsSync(intentFile)).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:update update-recovery --persist-intent-only");
		expect(calls).toContain("new:update update-recovery --clear-intent-only");
		expect(calls).not.toContain("old:update update-recovery");
		expect(calls).not.toContain("old:daemon stop --all --force");
		expect(calls).not.toContain("old:notify recovery");
	});

	test("failed publication without a restorable destination recovers through a compatible installed runtime", async () => {
		const fallbackPath = path.join(sandbox.root, ".bun", "bin", "gjc");
		fs.mkdirSync(path.dirname(fallbackPath), { recursive: true });
		fs.writeFileSync(fallbackPath, fakeGjcScript({ version: VERSION, logPrefix: "fallback:" }));
		fs.chmodSync(fallbackPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then src="$2"; dest="$3"; else src="$1"; dest="$2"; fi
case "$src" in
  *"/gjc.download."*) [ "$dest" = "${sandbox.installDir}/gjc" ] && exit 1 ;;
esac
exec "${realMv}" "$@"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to publish the downloaded binary");
		expect(fs.existsSync(intentFile)).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("fallback:update update-recovery");
	});

	test("failed publication without any compatible runtime retains the recovery intent", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const payload = fakeGjcScript({ version: VERSION, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const realMv = process.platform === "darwin" ? "/bin/mv" : "/usr/bin/mv";
		const mvShim = path.join(sandbox.shimDir, "mv");
		fs.writeFileSync(
			mvShim,
			`#!/bin/sh
if [ "$1" = "-f" ]; then src="$2"; dest="$3"; else src="$1"; dest="$2"; fi
case "$src" in
  *"/gjc.download."*) [ "$dest" = "${sandbox.installDir}/gjc" ] && exit 1 ;;
esac
exec "${realMv}" "$@"
`,
		);
		fs.chmodSync(mvShim, 0o755);

		const result = await runInstaller(
			["--binary"],
			{ GJC_FAKE_GJC_LOG: invocationLog, GJC_INTENT_FILE: intentFile },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Pre-update notification recovery intent retained");
		expect(fs.existsSync(intentFile)).toBe(true);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).not.toContain("fallback:update update-recovery");
	});

	test("failed pre-publication intent persistence aborts before changing a base-era install", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", supportsRetireOnly: false, logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: VERSION, persistFails: true, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to persist the pre-update notification recovery intent");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:update update-recovery --persist-intent-only");
		expect(calls).not.toContain("new:update update-recovery --retire-only");
		expect(calls).not.toContain("new:update update-recovery --clear-intent-only");
	});

	test("a failed pre-publish daemon retirement fails closed and recovers the existing runtime", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({ version: "0.8.1", logPrefix: "old:" });
		fs.writeFileSync(existingPath, existing);
		fs.chmodSync(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: VERSION, retireFails: true, logPrefix: "new:" });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(existing);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:update update-recovery --retire-only");
		expect(calls).toContain("old:update update-recovery");
	});

	test("legacy pre-publish stop accepts structured unconfigured-provider failures without a destination runtime", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", true, true, "running", "stopped"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).toContain("new:update update-recovery");
		expect(calls).not.toContain("old:update update-recovery");
	});

	test("legacy candidate upgrade fails closed when the existing destination runtime may be mid-startup", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const existing = fakeGjcScript({
			version: "0.24.1",
			supportsRetireOnly: false,
			logPrefix: "old:",
		});
		await Bun.write(existingPath, existing);
		await fsp.chmod(existingPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson: unconfiguredStopJson() });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect((await Bun.file(existingPath).text())).toBe(existing);
		expect(result.stderr + result.stdout).toContain("an older installed gjc runtime may be starting");
		expect(result.stderr + result.stdout).toContain("Install the latest gjc release, which supports --retire-only.");
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).not.toContain("new:daemon stop --all --force --json");
	});

	test("legacy candidate upgrade fails closed when an installed runtime is resolvable outside the destination", async () => {
		const installedPath = path.join(sandbox.root, ".bun", "bin", "gjc");
		await Bun.write(installedPath, fakeGjcScript({ version: "0.24.1", supportsRetireOnly: false }));
		await fsp.chmod(installedPath, 0o755);
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson: unconfiguredStopJson() });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		expect(result.stderr + result.stdout).toContain("an older installed gjc runtime may be starting");
		expect(result.stderr + result.stdout).toContain("Install the latest gjc release, which supports --retire-only.");
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).not.toContain("new:daemon stop --all --force --json");
	});

	test("fresh install accepts the real v0.24.1 daemon_mixed envelope when all providers are unconfigured", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).toContain("new:update update-recovery");
	});

	test("fresh install refuses an ambiguous live daemon owner reported as unconfigured", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const statePath = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "discord", "state.json");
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
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon status --all --json");
		expect(calls).not.toContain("new:daemon stop --all --force --json");
	});

	test("legacy pre-publish stop refuses malformed and unreadable daemon owner state", async () => {
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const malformedPath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"telegram-daemon.state.json",
		);
		await Bun.write(malformedPath, "{not-json");
		const malformed = await runInstaller(["--binary"]);
		expect(malformed.exitCode).not.toBe(0);
		expect(malformed.stderr + malformed.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);

		const unreadablePath = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "slack", "state.json");
		await Bun.write(unreadablePath, "{}");
		await fsp.chmod(unreadablePath, 0o000);
		try {
			const unreadable = await runInstaller(["--binary"]);
			expect(unreadable.exitCode).not.toBe(0);
			expect(unreadable.stderr + unreadable.stdout).toContain("pre-update daemon retirement failed");
			expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		} finally {
			await fsp.chmod(unreadablePath, 0o600);
		}
	}, 30_000);

	test.skipIf(process.getuid?.() === 0)(
		"legacy pre-publish stop needs only search permission on parents to prove owner state absent",
		async () => {
			const parent = path.join(sandbox.root, "search-only");
			const agentDir = path.join(parent, "agent");
			await fsp.mkdir(agentDir, { recursive: true });
			const stopJson = daemonMixedErrorEnvelope([
				daemonResult("telegram", false, false, "not_configured", "not_configured"),
				daemonResult("discord", false, false, "not_configured", "not_configured"),
				daemonResult("slack", false, false, "not_configured", "not_configured"),
			]);
			const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
			writeCurlShim(sandbox.shimDir, {
				assets: {
					[hostBinaryName()]: payload,
					"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
				},
			});

			await fsp.chmod(parent, 0o311);
			try {
				const result = await runInstaller(["--binary"], { GJC_CODING_AGENT_DIR: agentDir });
				expect(result.exitCode).toBe(0);
				expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
			} finally {
				await fsp.chmod(parent, 0o700);
			}
		},
	);

	test("legacy pre-publish stop refuses a Telegram owner marker left without canonical state files", async () => {
		const markerPath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"telegram-daemon-owners",
			"old-owner.json",
		);
		await Bun.write(markerPath, "{}");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
	});

	test("legacy pre-publish stop resolves the CLI agent directory for a backslash-delimited config name", async () => {
		writeLegacyStopInstallFixture();

		const result = await runInstaller(["--binary"], { GJC_CONFIG_DIR: "foo\\..\\bar" });
		expect(result.exitCode).toBe(0);
		const intentPath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"notification-recovery-intent.json",
		);
		expect(fs.existsSync(intentPath)).toBe(true);
		expect(
			fs.existsSync(
				path.join(
					sandbox.root,
					"foo\\..\\bar",
					"agent",
					"notifications",
					"notification-recovery-intent.json",
				),
			),
		).toBe(false);
	});

	test("legacy pre-publish stop refuses daemon owner state under the CLI-selected directory for a backslash-delimited config name", async () => {
		writeLegacyStopInstallFixture();
		const statePath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"telegram-daemon.state.json",
		);
		await Bun.write(statePath, JSON.stringify(stoppedTelegramState({ stoppedAt: undefined })));

		const result = await runInstaller(["--binary"], { GJC_CONFIG_DIR: "foo\\..\\bar" });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
	});

	test("legacy pre-publish stop falls back past a backslash-delimited GJC config name to PI_CONFIG_DIR", async () => {
		writeLegacyStopInstallFixture();
		const statePath = path.join(
			sandbox.root,
			"custom",
			"agent",
			"notifications",
			"telegram-daemon.state.json",
		);
		await Bun.write(statePath, JSON.stringify(stoppedTelegramState({ stoppedAt: undefined })));

		const result = await runInstaller(["--binary"], {
			GJC_CONFIG_DIR: "foo\\..\\bar",
			PI_CONFIG_DIR: "custom",
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
	});

	test.each(["/../cfg", "//../cfg", "/foo/../../cfg"])("legacy pre-publish stop refuses rooted parent name %p that older versions resolved outside HOME", async configDir => {
		writeLegacyStopInstallFixture();
		const nestedHome = path.join(sandbox.root, "home", "user");
		await fsp.mkdir(nestedHome, { recursive: true });

		const result = await runInstaller(["--binary"], {
			HOME: nestedHome,
			GJC_CONFIG_DIR: configDir,
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain(
			`Set GJC_CODING_AGENT_DIR to ${path.join(sandbox.root, "home", "cfg", "agent")} `,
		);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		expect(fs.existsSync(path.join(sandbox.root, "home", "cfg"))).toBe(false);

		const retried = await runInstaller(["--binary"], {
			HOME: nestedHome,
			GJC_CONFIG_DIR: configDir,
			GJC_CODING_AGENT_DIR: path.join(sandbox.root, "home", "cfg", "agent"),
		});
		expect(retried.exitCode).toBe(0);
	}, 30_000);

	test.each([
		["custom", "custom"],
		["", ".gjc"],
	])("legacy pre-publish stop skips a rooted name no version accepted (PI_CONFIG_DIR=%p)", async (piConfigDir, expected) => {
		writeLegacyStopInstallFixture();
		const result = await runInstaller(["--binary"], {
			GJC_CONFIG_DIR: "/safe\\..\\cfg",
			PI_CONFIG_DIR: piConfigDir,
		});
		expect(result.stderr + result.stdout).not.toContain("points outside the home directory");
		expect(result.exitCode).toBe(0);
		expect(
			await Bun.file(
				path.join(sandbox.root, expected, "agent", "notifications", "notification-recovery-intent.json"),
			).exists(),
		).toBe(true);
	}, 30_000);

	test("source install refuses an escaping config root before the installed runtime retires daemons", async () => {
		const home = path.join(sandbox.root, "home", "user");
		const installedPath = path.join(home, ".bun", "bin", "gjc");
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const bunLog = path.join(sandbox.root, "bun-commands.log");
		await Bun.write(installedPath, fakeGjcScript({ version: "0.24.3" }));
		await fsp.chmod(installedPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		await Bun.write(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.4.2"; exit 0; fi
if [ "$1" = "pm" ]; then echo "$HOME/.bun/bin"; exit 0; fi
if [ "$1" = "install" ]; then echo "$*" >> "$GJC_BUN_LOG"; exit 0; fi
exit 98
`,
		);
		await fsp.chmod(bunPath, 0o755);
		const env = {
			HOME: home,
			GJC_CONFIG_DIR: "/../cfg",
			GJC_FAKE_GJC_LOG: invocationLog,
			GJC_BUN_LOG: bunLog,
		};
		const oldAgentDir = path.join(sandbox.root, "home", "cfg", "agent");

		const refused = await runInstaller(["--source"], env);
		expect(refused.exitCode).not.toBe(0);
		expect(refused.stderr).toContain(`Set GJC_CODING_AGENT_DIR to ${oldAgentDir} `);
		expect(await Bun.file(bunLog).exists()).toBe(false);
		const calls = (await Bun.file(invocationLog).exists()) ? await Bun.file(invocationLog).text() : "";
		expect(calls).not.toContain("--retire-only");

		const retried = await runInstaller(["--source"], { ...env, GJC_CODING_AGENT_DIR: oldAgentDir });
		expect(retried.exitCode).toBe(0);
		expect(await Bun.file(invocationLog).text()).toContain("update update-recovery --retire-only");
		expect(await Bun.file(bunLog).text()).toContain("install -g");
	}, 30_000);

	test("legacy pre-publish stop accepts a cleanly stopped Telegram tombstone", async () => {
		writeLegacyStopInstallFixture();
		const statePath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"telegram-daemon.state.json",
		);
		await Bun.write(statePath, `${JSON.stringify(stoppedTelegramState(), null, 2)}\n`);

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
	});

	test("legacy pre-publish stop tolerates an empty Telegram owner-registry directory", async () => {
		writeLegacyStopInstallFixture();
		const notificationsDir = path.join(sandbox.root, ".gjc", "agent", "notifications");
		await fsp.mkdir(path.join(notificationsDir, "telegram-daemon-owners"), { recursive: true });
		await Bun.write(
			path.join(notificationsDir, "telegram-daemon.state.json"),
			`${JSON.stringify(stoppedTelegramState(), null, 2)}\n`,
		);

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
	});

	test("legacy pre-publish stop accepts an empty Telegram owner-registry directory without state", async () => {
		writeLegacyStopInstallFixture();
		const ownersDir = path.join(sandbox.root, ".gjc", "agent", "notifications", "telegram-daemon-owners");
		await fsp.mkdir(ownersDir, { recursive: true });

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
	});

	test("legacy pre-publish stop accepts cleanly stopped Discord and Slack tombstones", async () => {
		writeLegacyStopInstallFixture();
		const discordState = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "discord", "state.json");
		await Bun.write(discordState, `${JSON.stringify(stoppedChatState("discord"))}\n`);

		const discord = await runInstaller(["--binary"]);
		expect(discord.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
		await fsp.rm(path.join(sandbox.installDir, "gjc"));
		await fsp.rm(discordState);

		const slackState = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "slack", "state.json");
		await Bun.write(slackState, `${JSON.stringify(stoppedChatState("slack"))}\n`);

		const slack = await runInstaller(["--binary"]);
		expect(slack.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
	}, 30_000);

	test("legacy pre-publish stop refuses Telegram tombstones with remaining ownership artifacts", async () => {
		writeLegacyStopInstallFixture();
		const notificationsDir = path.join(sandbox.root, ".gjc", "agent", "notifications");
		await fsp.mkdir(notificationsDir, { recursive: true });
		const statePath = path.join(notificationsDir, "telegram-daemon.state.json");
		await Bun.write(statePath, `${JSON.stringify(stoppedTelegramState(), null, 2)}\n`);

		const artifacts = [
			path.join(notificationsDir, "telegram-daemon.lock"),
			path.join(notificationsDir, "telegram-daemon.ownership"),
			path.join(notificationsDir, "telegram-daemon-owners", "old-owner.json"),
		];
		for (const artifact of artifacts) {
			await Bun.write(artifact, "{}\n");
			try {
				const result = await runInstaller(["--binary"]);
				expect(result.exitCode).not.toBe(0);
				expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
				expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
			} finally {
				await fsp.rm(artifact, { force: true });
			}
		}
		await fsp.rm(path.join(notificationsDir, "telegram-daemon-owners"), { recursive: true, force: true });

		await fsp.mkdir(path.join(notificationsDir, "telegram-daemon-owners"), { recursive: true });
		await Bun.write(path.join(notificationsDir, "telegram-daemon-owners", ".hidden"), "x");
		const hidden = await runInstaller(["--binary"]);
		expect(hidden.exitCode).not.toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
	}, 30_000);

	test("legacy pre-publish stop refuses Discord and Slack tombstones with owner locks", async () => {
		writeLegacyStopInstallFixture();
		for (const kind of ["discord", "slack"] as const) {
			const dir = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", kind);
			await fsp.mkdir(dir, { recursive: true });
			await Bun.write(path.join(dir, "state.json"), `${JSON.stringify(stoppedChatState(kind))}\n`);
			await Bun.write(path.join(dir, "owner.lock"), "{}\n");
			const result = await runInstaller(["--binary"]);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
			expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
			await fsp.rm(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("legacy pre-publish stop refuses malformed or partial stopped tombstones", async () => {
		writeLegacyStopInstallFixture();
		const statePath = path.join(
			sandbox.root,
			".gjc",
			"agent",
			"notifications",
			"telegram-daemon.state.json",
		);
		await fsp.mkdir(path.dirname(statePath), { recursive: true });
		const validJson = JSON.stringify(stoppedTelegramState(), null, 2);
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
				JSON.stringify({
					version: 1,
					pid: 4242,
					ownerId: "owner-a",
					nested: { stoppedAt: 2000 },
				}),
			],
			["missing ownerId", JSON.stringify(stoppedTelegramState({ ownerId: undefined }))],
			["live state", JSON.stringify(stoppedTelegramState({ stoppedAt: undefined }))],
			["truncated JSON", validJson.slice(0, -8)],
			["trailing data", `${validJson} trailing`],
			["top-level array", JSON.stringify([stoppedTelegramState()])],
			[
				"duplicate stoppedAt",
				'{"version":1,"pid":4242,"ownerId":"owner-a","tokenFingerprint":"f","chatId":"42","startedAt":1,"heartbeatAt":1,"stoppedAt":2000,"stoppedAt":3000}',
			],
		];
		for (const [label, content] of variants) {
			await Bun.write(statePath, content);
			const result = await runInstaller(["--binary"]);
			expect(result.exitCode, label).not.toBe(0);
			expect(result.stderr + result.stdout, label).toContain("pre-update daemon retirement failed");
			expect(fs.existsSync(path.join(sandbox.installDir, "gjc")), label).toBe(false);
		}
	}, 30_000);

	test("legacy pre-publish stop refuses a symlinked or unreadable Telegram tombstone", async () => {
		writeLegacyStopInstallFixture();
		const notificationsDir = path.join(sandbox.root, ".gjc", "agent", "notifications");
		await fsp.mkdir(notificationsDir, { recursive: true });
		const targetPath = path.join(sandbox.root, "stopped-target.json");
		await Bun.write(targetPath, `${JSON.stringify(stoppedTelegramState(), null, 2)}\n`);
		const statePath = path.join(notificationsDir, "telegram-daemon.state.json");
		await fsp.symlink(targetPath, statePath);
		const symlinked = await runInstaller(["--binary"]);
		expect(symlinked.exitCode).not.toBe(0);
		expect(symlinked.stderr + symlinked.stdout).toContain("pre-update daemon retirement failed");
		await fsp.rm(statePath, { force: true });

		if (process.getuid?.() !== 0) {
			await Bun.write(statePath, `${JSON.stringify(stoppedTelegramState(), null, 2)}\n`);
			await fsp.chmod(statePath, 0o000);
			try {
				const unreadable = await runInstaller(["--binary"]);
				expect(unreadable.exitCode).not.toBe(0);
				expect(unreadable.stderr + unreadable.stdout).toContain("pre-update daemon retirement failed");
			} finally {
				await fsp.chmod(statePath, 0o600);
			}
		}

		const ownersTarget = path.join(sandbox.root, "empty-owners-target");
		await fsp.mkdir(ownersTarget, { recursive: true });
		await fsp.symlink(ownersTarget, path.join(notificationsDir, "telegram-daemon-owners"));
		const linkedOwners = await runInstaller(["--binary"]);
		expect(linkedOwners.exitCode).not.toBe(0);
	}, 30_000);

	test("legacy pre-publish stop honors a custom agent dir when refusing daemon owner state", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const agentDir = path.join(sandbox.root, "custom-agent");
		const statePath = path.join(agentDir, "sdk", "daemons", "discord", "state.json");
		await Bun.write(statePath, "{}");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], {
			GJC_FAKE_GJC_LOG: invocationLog,
			GJC_CODING_AGENT_DIR: agentDir,
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		expect(fs.existsSync(path.join(sandbox.root, ".gjc", "agent"))).toBe(false);
	});

	test("legacy pre-publish stop refuses an unconfigured failure when owner state appears during stop", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const statePath = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "discord", "state.json");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson,
			createStateOnStop: statePath,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
	});

	test("legacy pre-publish zero-exit success accepts a stopped provider that keeps its state file", async () => {
		const statePath = path.join(sandbox.root, ".gjc", "agent", "notifications", "telegram-daemon.state.json");
		const stopped = JSON.stringify([
			daemonStopOutputResult("telegram", true, true, "running", "stopped"),
			daemonStopOutputResult("discord", true, false, "not_configured", "not_configured"),
			daemonStopOutputResult("slack", true, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson: stopped,
			stopExit: 0,
			createStateOnStop: statePath,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"]);
		expect(fs.existsSync(statePath)).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(true);
	});

	test("legacy pre-publish zero-exit success refuses unconfigured owner state", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const statePath = path.join(sandbox.root, ".gjc", "agent", "sdk", "daemons", "slack", "state.json");
		const stopped = JSON.stringify([
			daemonStopOutputResult("telegram", true, true, "running", "stopped"),
			daemonStopOutputResult("discord", true, false, "not_configured", "not_configured"),
			daemonStopOutputResult("slack", true, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson: stopped,
			stopExit: 0,
			createStateOnStop: statePath,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
	});

	test("legacy pre-publish stop refuses a missing provider in the daemon_mixed envelope", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", false, false, "not_configured", "not_configured"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).not.toContain("new:update update-recovery");
	});

	test("legacy pre-publish stop refuses an unknown error code in the command-error envelope", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope(
			[
				daemonResult("telegram", false, false, "not_configured", "not_configured"),
				daemonResult("discord", false, false, "not_configured", "not_configured"),
				daemonResult("slack", false, false, "not_configured", "not_configured"),
			],
			"operation_failed",
		);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = (await Bun.file(invocationLog).text()).trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).not.toContain("new:update update-recovery");
	});

	test("legacy pre-publish zero-exit success must prove stopped final health before publication", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopped = JSON.stringify([
			daemonStopOutputResult("telegram", true, true, "running", "stopped"),
			daemonStopOutputResult("discord", true, false, "not_configured", "not_configured"),
			daemonStopOutputResult("slack", true, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson: stopped,
			stopExit: 0,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).toContain("new:update update-recovery");
	});

	test("legacy pre-publish zero-exit stop rejects a final running daemon state", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stillLive = JSON.stringify([
			daemonStopOutputResult("telegram", true, true, "running", "running"),
			daemonStopOutputResult("discord", true, false, "not_configured", "not_configured"),
			daemonStopOutputResult("slack", true, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson: stillLive,
			stopExit: 0,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).not.toContain("new:update update-recovery");
	});

	test("elevated install refuses to probe an existing destination modifiable by a less-privileged principal", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		fs.writeFileSync(existingPath, fakeGjcScript({ version: "0.8.1", logPrefix: "old:" }));
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const idShim = path.join(sandbox.shimDir, "id");
		fs.writeFileSync(idShim, "#!/bin/sh\necho 0\n");
		fs.chmodSync(idShim, 0o755);

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Refusing to execute existing gjc runtime");
		expect(fs.readFileSync(existingPath, "utf8")).toContain("0.8.1");
		const calls = fs.existsSync(invocationLog) ? fs.readFileSync(invocationLog, "utf8").trim().split("\n") : [];
		expect(calls).not.toContain("old:update --help");
	});

	test("legacy pre-publish partial failure fails closed before publication without a recovery runtime", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", true, true, "running", "stopped"),
			daemonResult("discord", false, true, "running", "running"),
			daemonResult("slack", true, false, "stopped", "stopped"),
		]);
		const payload = legacyCandidateScript({ version: VERSION, logPrefix: "new:", stopJson });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("pre-update daemon retirement failed");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:daemon stop --all --force --json");
		expect(calls).not.toContain("new:update update-recovery");
	});

	test("legacy pre-publish retirement routes through an installed opt-out-aware runtime", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const oldRuntimeDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(oldRuntimeDir, { recursive: true });
		const oldRuntime = path.join(oldRuntimeDir, "gjc");
		fs.writeFileSync(oldRuntime, fakeGjcScript({ version: "0.8.1", logPrefix: "old:" }));
		fs.chmodSync(oldRuntime, 0o755);
		const stopped = JSON.stringify([
			daemonStopOutputResult("telegram", true, true, "running", "stopped"),
			daemonStopOutputResult("discord", true, false, "not_configured", "not_configured"),
			daemonStopOutputResult("slack", true, false, "not_configured", "not_configured"),
		]);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			stopJson: stopped,
			stopExit: 0,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("old:update update-recovery --retire-only");
		expect(calls).toContain("new:update update-recovery");
		expect(calls).not.toContain("new:daemon stop --all --force --json");
	});

	test("source fallback ignores an inherited config dir declared by the project .env", async () => {
		const projectDir = setupSourceFallbackProject("GJC_CONFIG_DIR=custom-gjc");
		const result = await runInstaller(["--source"], { GJC_CONFIG_DIR: "custom-gjc", GJC_CODING_AGENT_DIR: "", PI_CODING_AGENT_DIR: "" }, { cwd: projectDir });
		expect(result.exitCode).not.toBe(0);
		expect(
			fs.existsSync(path.join(sandbox.root, ".gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(true);
		expect(
			fs.existsSync(path.join(sandbox.root, "custom-gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(false);
	});

	test("source fallback ignores a dynamic project .env config dir declaration", async () => {
		const projectDir = setupSourceFallbackProject("GJC_CONFIG_DIR=$GJC_PROJECT_CONFIG");
		const result = await runInstaller(["--source"], { GJC_CONFIG_DIR: "custom-gjc", GJC_CODING_AGENT_DIR: "", PI_CODING_AGENT_DIR: "" }, { cwd: projectDir });
		expect(result.exitCode).not.toBe(0);
		expect(
			fs.existsSync(path.join(sandbox.root, ".gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(true);
		expect(
			fs.existsSync(path.join(sandbox.root, "custom-gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(false);
	});

	test("source fallback honors an inherited config dir distinct from the project declaration", async () => {
		const projectDir = setupSourceFallbackProject("GJC_CONFIG_DIR=project-other");
		const result = await runInstaller(["--source"], { GJC_CONFIG_DIR: "custom-gjc", GJC_CODING_AGENT_DIR: "", PI_CODING_AGENT_DIR: "" }, { cwd: projectDir });
		expect(result.exitCode).not.toBe(0);
		expect(
			fs.existsSync(path.join(sandbox.root, "custom-gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(true);
	});

	test("source fallback ignores an inherited agent dir declared by the project .env", async () => {
		const inheritedAgentDir = path.join(sandbox.root, "inherited-agent");
		const projectDir = setupSourceFallbackProject(`GJC_CODING_AGENT_DIR=${inheritedAgentDir}`);
		const result = await runInstaller(
			["--source"],
			{
				GJC_CONFIG_DIR: "",
				GJC_CODING_AGENT_DIR: inheritedAgentDir,
				PI_CODING_AGENT_DIR: "",
			},
			{ cwd: projectDir },
		);
		expect(result.exitCode).not.toBe(0);
		expect(
			fs.existsSync(path.join(sandbox.root, ".gjc", "agent", "notifications", "notification-recovery-intent.json")),
		).toBe(true);
		expect(
			fs.existsSync(path.join(inheritedAgentDir, "notifications", "notification-recovery-intent.json")),
		).toBe(false);
	});

	test("source fallback keeps an inherited isolated-profile agent dir even when the project declares it", async () => {
		const inheritedAgentDir = path.join(sandbox.root, "isolated-agent");
		const projectDir = setupSourceFallbackProject(`GJC_CODING_AGENT_DIR=${inheritedAgentDir}`);
		const result = await runInstaller(
			["--source"],
			{
				GJC_CONFIG_DIR: "",
				GJC_CODING_AGENT_DIR: inheritedAgentDir,
				PI_CODING_AGENT_DIR: "",
				GJC_SKIP_PROJECT_SETTINGS: "1",
			},
			{ cwd: projectDir },
		);
		expect(result.exitCode).not.toBe(0);
		expect(
			fs.existsSync(path.join(inheritedAgentDir, "notifications", "notification-recovery-intent.json")),
		).toBe(true);
	});

	test("legacy pre-publish stop refuses to stop an active daemon without a recovery runtime", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const stopJson = daemonMixedErrorEnvelope([
			daemonResult("telegram", true, true, "running", "stopped"),
			daemonResult("discord", false, false, "not_configured", "not_configured"),
			daemonResult("slack", false, false, "not_configured", "not_configured"),
		]);
		const activeStatus = JSON.stringify(
			[
				daemonStatus("telegram", true, "running"),
				daemonStatus("discord", false, "not_configured"),
				daemonStatus("slack", false, "not_configured"),
			],
			null,
			2,
		);
		const payload = legacyCandidateScript({
			version: VERSION,
			logPrefix: "new:",
			statusJson: activeStatus,
			stopJson,
		});
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("no installed gjc runtime supports update-recovery");
		expect(result.stderr + result.stdout).toContain("Install the latest gjc release, which supports --retire-only.");
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(calls).toContain("new:daemon status --all --json");
		expect(calls).not.toContain("new:daemon stop --all --force --json");
		expect(fs.existsSync(path.join(sandbox.installDir, "gjc"))).toBe(false);
	});

	test("a failed post-install daemon recovery reports failure after verified replacement", async () => {
		const existingPath = path.join(sandbox.installDir, "gjc");
		fs.writeFileSync(existingPath, EXISTING_BINARY);
		fs.chmodSync(existingPath, 0o755);
		const payload = fakeGjcScript({ version: VERSION, recoveryFails: true });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("post-update daemon recovery failed");
		expect(fs.readFileSync(existingPath, "utf8")).toBe(payload);
	});

	test("installed runtimes without update-recovery retire old daemon owners without running update", async () => {
		const invocationLog = path.join(sandbox.root, "gjc-invocations.log");
		const payload = fakeGjcScript({ version: VERSION, supportsRecovery: false });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});

		const result = await runInstaller(["--binary"], { GJC_FAKE_GJC_LOG: invocationLog });
		const calls = fs.readFileSync(invocationLog, "utf8").trim().split("\n");
		expect(result.exitCode).toBe(0);
		expect(calls).not.toContain("update update-recovery");
		expect(calls).toContain("daemon stop --all --force");
		expect(calls).toContain("notify recovery");
	});

	test("installs an explicit release tag as a binary without switching to source", async () => {
		const payload = fakeGjcScript({ version: "0.15.0" });
		writeCurlShim(sandbox.shimDir, {
			tagJson: { "v0.15.0": JSON.stringify({ tag_name: "v0.15.0" }) },
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller(["--ref", "v0.15.0"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("Using version: v0.15.0");
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
	});

	test("rejects path-traversal tags", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const result = await runInstaller(["--ref", "v1.0.0/../../evil"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Invalid --ref");
	});

	test("selects a nightly GitHub prerelease", async () => {
		const nightly = "0.9.1-nightly.1.1.gabc";
		const payload = fakeGjcScript({ version: nightly });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller(["--channel", "nightly"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(`Using version: v${nightly}`);
	});

	test("--source installs the package and runs post-install daemon recovery", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const invocationLog = path.join(sandbox.root, "source-gjc-invocations.log");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(gjcPath, fakeGjcScript({ version: VERSION }));
		fs.chmodSync(gjcPath, 0o755);
		writeSourceBun(sandbox.shimDir, sourceBinDir);

		const result = await runInstaller(["--source"], { GJC_FAKE_GJC_LOG: invocationLog });
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(invocationLog, "utf8").trim().split("\n")).toContain("update update-recovery");
	});

	test("--source retires an existing daemon before replacing the package", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const orderLog = path.join(sandbox.root, "source-order.log");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(gjcPath, fakeGjcScript({ version: VERSION }));
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then printf '%s\\n' "bun install -g" >> "$GJC_ORDER_LOG"; exit 0; fi
exit 98
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(
			["--source"],
			{ GJC_FAKE_GJC_LOG: orderLog, GJC_ORDER_LOG: orderLog },
		);
		expect(result.exitCode).toBe(0);
		const lines = fs.readFileSync(orderLog, "utf8").trim().split("\n");
		const installIndex = lines.indexOf("bun install -g");
		expect(installIndex).toBeGreaterThan(0);
		const before = lines.slice(0, installIndex);
		expect(before).toContain("update update-recovery --retire-only");
		expect(before).not.toContain("daemon stop --all --force");
		expect(before).not.toContain("update update-recovery");
		expect(lines.slice(installIndex + 1)).toContain("update update-recovery");
	});

	test("--source failure with an opt-out-aware runtime pre-stops then recovers the daemon", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const orderLog = path.join(sandbox.root, "source-failure-order.log");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(gjcPath, fakeGjcScript({ version: VERSION }));
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then printf '%s\n' "bun install -g FAILED" >> "$GJC_ORDER_LOG"; exit 1; fi
exit 98
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(["--source"], {
			GJC_FAKE_GJC_LOG: orderLog,
			GJC_ORDER_LOG: orderLog,
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to install @gajae-code/coding-agent");
		const lines = fs.readFileSync(orderLog, "utf8").trim().split("\n");
		const installIndex = lines.indexOf("bun install -g FAILED");
		expect(installIndex).toBeGreaterThan(0);
		expect(lines.slice(0, installIndex)).toContain("update update-recovery --retire-only");
		expect(lines.slice(0, installIndex)).not.toContain("daemon stop --all --force");
		expect(lines.slice(installIndex + 1)).toContain("update update-recovery");
		expect(lines.slice(0, installIndex)).not.toContain("update update-recovery");
	});

	test("--source failure with an opt-out-blind runtime persists intent directly and leaves its running daemon untouched", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const orderLog = path.join(sandbox.root, "source-blind-failure.log");
		const agentDir = path.join(sandbox.root, "agent");
		const intentFile = path.join(agentDir, "notifications", "notification-recovery-intent.json");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(
			gjcPath,
			fakeGjcScript({ version: VERSION, supportsRetireOnly: false }),
		);
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then
  if [ -f "${intentFile}" ]; then printf '%s\n' "intent-before-replace" >> "$GJC_ORDER_LOG"; else printf '%s\n' "missing-intent-before-replace" >> "$GJC_ORDER_LOG"; fi
  printf '%s\n' "bun install -g FAILED" >> "$GJC_ORDER_LOG"
  exit 1
fi
exit 98
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(["--source"], {
			GJC_FAKE_GJC_LOG: orderLog,
			GJC_ORDER_LOG: orderLog,
			GJC_CODING_AGENT_DIR: agentDir,
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to install @gajae-code/coding-agent");
		const lines = fs.readFileSync(orderLog, "utf8").trim().split("\n");
		expect(lines).toContain("intent-before-replace");
		expect(lines).toContain("bun install -g FAILED");
		expect(lines).not.toContain("missing-intent-before-replace");
		expect(lines).not.toContain("daemon stop --all --force");
		expect(lines).not.toContain("notify recovery");
		expect(lines).not.toContain("update update-recovery");
		expect(fs.existsSync(intentFile)).toBe(true);
		const intent = JSON.parse(fs.readFileSync(intentFile, "utf8"));
		expect(intent.schema).toBe("gjc.notification-recovery-intent.v1");
	});

	test("--dev failure with a pre-stopped opt-out-aware runtime restores the daemon", async () => {
		const commandLog = path.join(sandbox.root, "dev-failure-bun.log");
		const cwdLog = path.join(sandbox.root, "dev-failure-cwd.log");
		const gjcLog = path.join(sandbox.root, "dev-failure-gjc.log");
		const gjcPath = path.join(sandbox.shimDir, "gjc");
		fs.writeFileSync(gjcPath, fakeGjcScript({ version: VERSION }));
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then exit 1; fi
printf '%s\n' "$*" >> "$GJC_DEV_COMMAND_LOG"
printf '%s\n' "$(pwd)" >> "$GJC_DEV_CWD_LOG"
case "$*" in
  "install"|"run build") exit 0 ;;
  "run install:dev:bin") exit 1 ;;
  *) echo "unexpected bun command: $*" >&2; exit 98 ;;
esac
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(
			["--dev"],
			{
				GJC_DEV_COMMAND_LOG: commandLog,
				GJC_DEV_CWD_LOG: cwdLog,
				GJC_FAKE_GJC_LOG: gjcLog,
			},
			{ cwd: sandbox.root },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("--dev install failed.");
		expect(fs.readFileSync(commandLog, "utf8").trim().split("\n")).toEqual([
			"install",
			"run build",
			"run install:dev:bin",
		]);
		const calls = fs.readFileSync(gjcLog, "utf8").trim().split("\n");
		const stopIndex = calls.indexOf("update update-recovery --retire-only");
		expect(stopIndex).toBeGreaterThan(-1);
		expect(calls.slice(stopIndex + 1)).toContain("update update-recovery");
		expect(calls).not.toContain("daemon stop --all --force");
	});

	test("--source persists recovery intent with retire-only before replacing the package", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const orderLog = path.join(sandbox.root, "source-intent-order.log");
		const intentFile = path.join(sandbox.root, "notification-recovery-intent.json");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(
			gjcPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "gjc/${VERSION}"; exit 0; fi
if [ "$1" = "--smoke-test" ]; then exit 0; fi
if [ "$1" = "update" ] && [ "$2" = "--help" ]; then echo "update-recovery retire-only"; exit 0; fi
if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--retire-only" ]; then
  printf '%s\\n' "retire-only" >> "$GJC_ORDER_LOG"
  : > "$GJC_INTENT_FILE"
  exit 0
fi
if [ "$1" = "update" ] && [ "$2" = "update-recovery" ]; then
  if [ -f "$GJC_INTENT_FILE" ]; then printf '%s\\n' "recovery-with-intent" >> "$GJC_ORDER_LOG"; else printf '%s\\n' "recovery-without-intent" >> "$GJC_ORDER_LOG"; fi
  rm -f "$GJC_INTENT_FILE"
  exit 0
fi
if [ "$1" = "daemon" ]; then printf '%s\\n' "unexpected-daemon-command" >> "$GJC_ORDER_LOG"; exit 1; fi
exit 0
`,
		);
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then
  if [ -f "$GJC_INTENT_FILE" ]; then printf '%s\\n' "intent-before-replace" >> "$GJC_ORDER_LOG"; else printf '%s\\n' "missing-intent-before-replace" >> "$GJC_ORDER_LOG"; fi
  exit 0
fi
exit 98
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(["--source"], {
			GJC_ORDER_LOG: orderLog,
			GJC_INTENT_FILE: intentFile,
		});
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(orderLog, "utf8").trim().split("\n")).toEqual([
			"retire-only",
			"intent-before-replace",
			"recovery-with-intent",
		]);
		expect(fs.existsSync(intentFile)).toBe(false);
	}, 20_000);

	test("--source aborts before package replacement when retire-only retirement fails", async () => {
		const sourceBinDir = path.join(sandbox.root, ".bun", "bin");
		fs.mkdirSync(sourceBinDir, { recursive: true });
		const orderLog = path.join(sandbox.root, "source-retire-failure.log");
		const gjcPath = path.join(sourceBinDir, "gjc");
		fs.writeFileSync(
			gjcPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "gjc/${VERSION}"; exit 0; fi
if [ "$1" = "--smoke-test" ]; then exit 0; fi
if [ "$1" = "update" ] && [ "$2" = "--help" ]; then echo "update-recovery retire-only"; exit 0; fi
if [ "$1" = "update" ] && [ "$2" = "update-recovery" ] && [ "$3" = "--retire-only" ]; then exit 1; fi
exit 0
`,
		);
		fs.chmodSync(gjcPath, 0o755);
		const bunPath = path.join(sandbox.shimDir, "bun");
		fs.writeFileSync(
			bunPath,
			`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.3.14"; exit 0; fi
if [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then printf '%s\\n' "${sourceBinDir}"; exit 0; fi
if [ "$1" = "install" ] && [ "$2" = "-g" ]; then printf '%s\\n' "bun-install-should-not-run" >> "$GJC_ORDER_LOG"; exit 0; fi
exit 98
`,
		);
		fs.chmodSync(bunPath, 0o755);

		const result = await runInstaller(["--source"], { GJC_ORDER_LOG: orderLog });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Pre-install daemon retirement failed");
		expect(fs.existsSync(orderLog)).toBe(false);
	}, 20_000);

	test("--source without bun fails and never downloads bun", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const result = await runInstaller(["--source"], {
			PATH: "/usr/bin:/bin",
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).not.toContain("Installing bun");
		expect(result.stderr + result.stdout).toMatch(/requires an existing Bun/i);
	});

	test("supported platform names are the published release assets", async () => {
		const installer = await Bun.file(installScript).text();
		expect(installer).toContain("gjc-${PLATFORM}-${ARCH}");
		expect(installer).toContain('PLATFORM="linux"');
		expect(installer).toContain('PLATFORM="darwin"');
		expect(installer).toContain('ARCH="x64"');
		expect(installer).toContain('ARCH="arm64"');
	});


	// pty.fork establishes a private controlling terminal on macOS/Linux; redirect
	test("follows redirects and fail-closes checksum fetch except HTTP 404", async () => {
		const installer = await Bun.file(installScript).text();
		expect(installer).toContain("curl -sSL");
		expect(installer).toContain('if [ "$http_code" != "404" ]');
		expect(installer).toContain("tag ~ /-nightly\\.[0-9]+\\.[0-9]+\\.g[0-9a-f]+$/");
		expect(installer).toContain("trusted_github_url");
		expect(installer).toContain("require_official_github_origins");
		expect(installer).toContain("try_publish_lock_file");
		expect(installer).toContain("set -C");
		expect(installer).toContain("exclusive_tmp");
		expect(installer).toContain("could not identify glibc");
		expect(installer).toContain("leftover lock file");
		expect(installer).toContain('cp -p "$DEST_PATH" "$BACKUP_PATH"');
		expect(installer).not.toContain("No checksum asset on");
		expect(installer).toContain("has no checksum assets");
		expect(installer).toContain("mktemp");
		expect(installer).not.toContain('Authorization: Bearer ${token}');
		expect(installer).toContain('-H "@${AUTH_HDR}"');
		expect(installer).toContain("prepare_github_auth_header");
		expect(installer).toContain("Refusing to replace symlink");
		expect(installer).not.toContain('rm -rf "$lock"');
		expect(installer).toContain("is_stable_release_tag");
		expect(installer).toContain("Failed to publish the downloaded binary");
		expect(installer).toContain("exit 130");
		expect(installer).toContain("Unsupported libc: musl");
		expect(installer).toContain("SOURCE_CLONE_DIR");
	});

	for (const status of [403, 429]) {
		test(`falls back through a followed 302 to 200 for API rate limit ${status}`, async () => {
			const callsFile = path.join(sandbox.root, "curl-calls.log");
			const payload = fakeGjcScript({ version: VERSION });
			const redirect = `https://github.com/Yeachan-Heo/gajae-code/releases/tag/${TAG}`;
			writeCurlShim(sandbox.shimDir, {
				latestStatus: status,
				webRedirect: redirect,
				webInitialStatus: 302,
				webFinalStatus: 200,
				callsFile,
				assets: {
					[hostBinaryName()]: payload,
					"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
				},
			});

			const result = await runInstaller([]);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain(`resolved ${TAG} through github.com instead`);
			expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
			const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n");
			expect(calls.filter((url) => url === "https://github.com/Yeachan-Heo/gajae-code/releases/latest")).toHaveLength(1);
		}, 20_000);
	}

	test.each([
		["HTTP 500", { latestStatus: 500 }],
		["transport failure", { latestTransportFailure: true }],
	] as const)("does not use the web fallback after an API %s", async (_label, fixture) => {
		const callsFile = path.join(sandbox.root, "curl-calls.log");
		writeCurlShim(sandbox.shimDir, { ...fixture, callsFile, assets: {} });

		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Failed to fetch the latest GitHub release");
		const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n");
		expect(calls).toEqual(["https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest"]);
	});

	test("rejects unofficial GitHub origin overrides", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const result = await runInstaller([], {
			GJC_GITHUB_API: "https://evil.example/api",
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("GJC_GITHUB_API must be https://api.github.com");
	});

	test("selects a compact JSON nightly list without a pretty-printed layout", async () => {
		const nightly = "0.9.1-nightly.1.1.gabc";
		const payload = fakeGjcScript({ version: nightly });
		writeCurlShim(sandbox.shimDir, {
			releasesJson: JSON.stringify([
				{ tag_name: "v0.9.0-rc.1", draft: false, prerelease: true },
				{ tag_name: `v${nightly}`, draft: false, prerelease: true },
			]),
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller(["--channel", "nightly"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(`Using version: v${nightly}`);
	});
	test("selects a nightly tag when prerelease appears before tag_name", async () => {
		const nightly = "0.9.2-nightly.1.1.gdef";
		const payload = fakeGjcScript({ version: nightly });
		writeCurlShim(sandbox.shimDir, {
			releasesJson: `[{"prerelease":true,"draft":false,"tag_name":"v${nightly}"}]`,
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const result = await runInstaller(["--channel", "nightly"]);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(`Using version: v${nightly}`);
	});

	test("rejects a non-semver stable tag such as vpreview", async () => {
		writeCurlShim(sandbox.shimDir, {
			latestJson: JSON.stringify({ tag_name: "vpreview", draft: false, prerelease: false }),
			assets: {},
		});
		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Refusing non-stable release tag");
	});

	test("rejects --ref vpreview before downloading", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const result = await runInstaller(["--ref", "vpreview"]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Invalid --ref");
	});

	test("does not delete a live foreign installer lock", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const lockFile = path.join(sandbox.installDir, ".gjc-install.lock");
		const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
		const claim = `${sleeper.pid} foreign-nonce\n`;
		fs.writeFileSync(lockFile, claim);
		try {
			const result = await runInstaller([]);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr + result.stdout).toContain("Another GJC installer is already running");
			expect(fs.readFileSync(lockFile, "utf8")).toBe(claim);
		} finally {
			sleeper.kill();
			await sleeper.exited;
		}
	});

	test("reclaims a lock whose recorded owner is no longer running", async () => {
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const lockFile = path.join(sandbox.installDir, ".gjc-install.lock");
		fs.writeFileSync(lockFile, "999999 stale-nonce\n");
		const result = await runInstaller([]);
		expect(result.exitCode).toBe(0);
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
		expect(fs.existsSync(lockFile)).toBe(false);
	});

	test("allows only one concurrent installer to reclaim the same stale lock", async () => {
		const payload = fakeGjcScript({ version: VERSION });
		writeCurlShim(sandbox.shimDir, {
			assets: {
				[hostBinaryName()]: payload,
				"gajae-release-binaries.sha256": `${sha256(payload)}  ${hostBinaryName()}\n`,
			},
		});
		const lockFile = path.join(sandbox.installDir, ".gjc-install.lock");
		const raceDir = path.join(sandbox.root, "lock-race");
		fs.mkdirSync(raceDir);
		fs.writeFileSync(lockFile, "999999 stale-nonce\n");
		writeLockRaceShims(sandbox.shimDir);

		const env = { GJC_LOCK_RACE_DIR: raceDir };
		const results = await Promise.all([runInstaller([], env), runInstaller([], env)]);
		const successful = results.filter(result => result.exitCode === 0);
		expect(successful).toHaveLength(1);
		expect(results.some(result => (result.stderr + result.stdout).includes("Another GJC installer is already running"))).toBe(true);
		expect(fs.readFileSync(path.join(sandbox.installDir, "gjc"), "utf8")).toBe(payload);
		expect(fs.existsSync(lockFile)).toBe(false);
		expect(fs.existsSync(`${lockFile}.reclaim`)).toBe(false);
	});

	test("fails closed when an installer lock owner cannot be proven stale", async () => {
		writeCurlShim(sandbox.shimDir, { assets: {} });
		const lockFile = path.join(sandbox.installDir, ".gjc-install.lock");
		const claim = "not-a-pid malformed-lock\n";
		fs.writeFileSync(lockFile, claim);
		const result = await runInstaller([]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Another GJC installer is already running");
		expect(fs.readFileSync(lockFile, "utf8")).toBe(claim);
	});

	test.each([false, true])("refuses a destination symlink before network access (dangling=%s)", async dangling => {
		const networkMarker = path.join(sandbox.root, "network-called");
		const curlPath = path.join(sandbox.shimDir, "curl");
		await Bun.write(curlPath, '#!/bin/sh\nprintf called > "$GJC_TEST_NETWORK_MARKER"\nexit 91\n');
		fs.chmodSync(curlPath, 0o755);
		const dest = path.join(sandbox.installDir, "gjc");
		const real = path.join(sandbox.installDir, "real-gjc");
		if (!dangling) await Bun.write(real, "managed\n");
		fs.symlinkSync(real, dest);
		const result = await runInstaller([], { GJC_TEST_NETWORK_MARKER: networkMarker });
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr + result.stdout).toContain("Refusing to replace symlink");
		expect(await Bun.file(networkMarker).exists()).toBe(false);
		if (dangling) expect(await Bun.file(real).exists()).toBe(false);
		else expect(await Bun.file(real).text()).toBe("managed\n");
		expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(path.join(sandbox.installDir, ".gjc-install.lock"))).toBe(false);
	});
});
