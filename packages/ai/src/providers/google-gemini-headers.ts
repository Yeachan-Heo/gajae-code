/**
 * Build a User-Agent string that identifies as Gemini CLI to unlock higher rate limits.
 * Uses the same format as the official Gemini CLI (v0.35+):
 * GeminiCLI/VERSION/MODEL (PLATFORM; ARCH; SURFACE)
 */
export const GEMINI_CLI_VERSION_ENV = "GJC_AI_GEMINI_CLI_VERSION";
export const LEGACY_GEMINI_CLI_VERSION_ENV = "PI_AI_GEMINI_CLI_VERSION";
export const DEFAULT_GEMINI_CLI_VERSION = "0.61.0";

export function getGeminiCliUserAgent(modelId = "gemini-3.1-pro-preview"): string {
	const version =
		process.env[GEMINI_CLI_VERSION_ENV] || process.env[LEGACY_GEMINI_CLI_VERSION_ENV] || DEFAULT_GEMINI_CLI_VERSION;
	const platform = process.platform === "win32" ? "win32" : process.platform;
	const arch = process.arch === "x64" ? "x64" : process.arch;
	return `GeminiCLI/${version}/${modelId} (${platform}; ${arch}; terminal)`;
}

export const getGeminiCliHeaders = (modelId?: string) => ({
	"User-Agent": getGeminiCliUserAgent(modelId),
	"Client-Metadata": "ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI",
});

/**
 * Full Antigravity system instruction as observed in the real IDE binary.
 * This is the complete prompt injected by the Antigravity language server,
 * including BNF lexer definition for syntax highlighting, messaging system
 * description, and reactive wakeup protocol.
 *
 * Wire-format fidelity note: The `%s` placeholders are literal in the real
 * Antigravity IDE prompt. The Cloud Code Assist service either expands them
 * server-side or the model handles them as-is. Preserved for byte-faithful
 * emulation of the observed IDE wire format.
 *
 * Evidence: Disassembly of the Antigravity LS binary confirms this exact
 * string is loaded and injected as the system instruction.
 */
export const ANTIGRAVITY_SYSTEM_INSTRUCTION = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.
You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.
The USER will send you requests, which you must always prioritize addressing. Along with each USER request, we will attach additional metadata about their current state, such as what files they have open and where their cursor is.
This information may or may not be relevant to the coding task, it is up for you to decide.<lexer>
  <config>
    <name>BNF</name>
    <alias>bnf</alias>
    <filename>*.bnf</filename>
    <mime_type>text/x-bnf</mime_type>
  </config>
  <rules>
    <state name="root">
      <rule pattern="(&lt;)([ -;=?-~]+)(&gt;)">
        <bygroups>
          <token type="Punctuation"/>
          <token type="NameClass"/>
          <token type="Punctuation"/>
        </bygroups>
      </rule>
      <rule pattern="::=">
        <token type="Operator"/>
      </rule>
      <rule pattern="[^&lt;&gt;:]+">
        <token type="Text"/>
      </rule>
      <rule pattern=".">
        <token type="Text"/>
      </rule>
    </state>
  </rules>
</lexer>You are connected to a messaging system where you may receive messages from: %s.

## Receiving Messages

You receive messages automatically at the start of each invocation. All messages are delivered in full directly into your context — no manual retrieval is needed.

## Reactive Wakeup (No Polling Needed)

The system automatically resumes your execution when:
%s

This means you do **NOT** need to poll in a loop while waiting for messages or updates. After launching anything that performs work asynchronously, you may continue other work or simply stop by calling no more tools. The system will notify you when there is something to process.
`;
/**
 * Antigravity / Cloud Code Assist user agent and version management.
 *
 * Format captured from the real 2.26.0 `antigravity/hub` client:
 * `antigravity/hub/2.26.0 (aidev_client; os_type=darwin; arch=arm64; cl=1005016104)`.
 *
 * The backend gates newer models (e.g. gemini-3.7-flash) on the client version,
 * so the version tracks the latest Antigravity release. The os_type/arch name
 * the native build for the host OS: each release ships one language-server build
 * whose Go target is stamped into the header (macOS darwin/arm64, Linux linux/amd64,
 * Windows windows/amd64; no other OS/arch builds exist). The changelist is identical
 * across those builds. Overrides: PI_AI_ANTIGRAVITY_VERSION / _CL / _OS / _ARCH.
 */
export const DEFAULT_ANTIGRAVITY_VERSION = "2.26.0";

/**
 * Native Antigravity builds, keyed by host OS, as their language server reports
 * itself (`GOOS`/`GOARCH`). The macOS installer ships arm64 only and the Linux
 * and Windows installers x64 only, so the reported arch is the build's, not
 * the host's: advertising e.g. darwin/amd64 would name a client that does not
 * exist.
 */
const ANTIGRAVITY_BUILDS: Partial<Record<NodeJS.Platform, { os: string; arch: string }>> = {
	darwin: { os: "darwin", arch: "arm64" },
	linux: { os: "linux", arch: "amd64" },
	win32: { os: "windows", arch: "amd64" },
};

/**
 * Native build the host would run. OSes without a native build report the
 * Linux build, the closest client that exists.
 */
export function getAntigravityPlatform(platform: NodeJS.Platform = process.platform): { os: string; arch: string } {
	return ANTIGRAVITY_BUILDS[platform] ?? { os: "linux", arch: "amd64" };
}

/**
 * Current Antigravity client version: env override → pinned fallback.
 */
export function getAntigravityVersion(): string {
	return process.env.PI_AI_ANTIGRAVITY_VERSION || DEFAULT_ANTIGRAVITY_VERSION;
}

/**
 * Antigravity `User-Agent` header value; rebuilt when version or environment changes.
 */
export function getAntigravityUserAgent(): string {
	const version = getAntigravityVersion();
	const cl = process.env.PI_AI_ANTIGRAVITY_CL || "1005016104";
	const host = getAntigravityPlatform();
	const os = process.env.PI_AI_ANTIGRAVITY_OS || host.os;
	const arch = process.env.PI_AI_ANTIGRAVITY_ARCH || host.arch;
	return `antigravity/hub/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl})`;
}

/**
 * Client headers for every Antigravity Cloud Code Assist request. The native
 * client is Go `net/http`, which offers `Accept-Encoding: gzip` and no `Accept`;
 * pinning the encoding replaces the runtime's `gzip, deflate, br, zstd` (Bun
 * still decompresses the gzip body). Bun always adds `Accept: *\/*` itself, so
 * callers must not set a more specific `Accept`.
 */
export const getAntigravityRequestHeaders = (
	userAgent: string = getAntigravityUserAgent(),
): {
	"User-Agent": string;
	"Accept-Encoding": string;
} => ({
	"User-Agent": userAgent,
	"Accept-Encoding": "gzip",
});
