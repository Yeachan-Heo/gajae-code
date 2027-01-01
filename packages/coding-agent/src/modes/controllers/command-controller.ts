import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CompactionCancelledError, type CompactionOutcome } from "@gajae-code/agent-core/compaction";
import { collapseUsageLimitsForDisplay, getEnvApiKey, type UsageLimit, type UsageReport } from "@gajae-code/ai/core";
import type { ProviderDetails } from "@gajae-code/ai/provider-details";
import { type Keybinding, Loader, Markdown, padding, Spacer, Text, visibleWidth } from "@gajae-code/tui";
import { formatBytes, formatDuration, sanitizeDisplayLine, setProjectDir } from "@gajae-code/utils";
import { canonicalEnvKey, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { resolveAppendOnlyMode } from "../../append-only-mode";
import { reset as resetCapabilities } from "../../capability";
import type { KeybindingsManager } from "../../config/keybindings";
import { clearClaudePluginRootsCache } from "../../discovery/helpers";
import { loadCustomShare } from "../../export/custom-share";
import type { CompactOptions } from "../../extensibility/extensions/types";
import type { FreshAuditResult } from "../../fresh-audit/audit";
import type { FreshAuditEntryData } from "../../fresh-audit/evidence";
import type { RestartFromAuditResult } from "../../fresh-audit/restart";
import type { FreshAuditTransitionIdentity } from "../../fresh-audit/seed-transition";
import type { HindsightApi, HindsightSessionState } from "../../hindsight";
import { BashExecutionComponent } from "../../modes/components/bash-execution";
import { BorderedLoader } from "../../modes/components/bordered-loader";
import { DynamicBorder } from "../../modes/components/dynamic-border";
import { EvalExecutionComponent } from "../../modes/components/eval-execution";
import { getMarkdownTheme, getSymbolTheme, theme } from "../../modes/theme/theme";
import {
	clearInteractiveActivityLoaders,
	type InteractiveModeContext,
	manualCommandEscapeHandlers,
	stopInteractiveActivityIndicator,
	suspendInteractiveActivityIndicator,
} from "../../modes/types";
import { computeContextBreakdown, renderContextUsage } from "../../modes/utils/context-usage";
import { buildHotkeysMarkdown, formatHotkeyMarkdownCode } from "../../modes/utils/hotkeys-markdown";
import { buildToolsMarkdown } from "../../modes/utils/tools-markdown";
import type { AuthStorage } from "../../session/auth-storage";
import { computeCacheMissCostSummary, formatCacheMissSummaryLines } from "../../session/cache-economics";
import { ContextClearDeliveryError } from "../../session/context-clear";
import { operatorErrorMessage } from "../../session/operator-error-message";
import type { NewSessionOptions } from "../../session/session-manager";
import type { UsageDeniedAccount } from "../../slash-commands/helpers/usage-report";
import { exhaustivePageableTruncationOptions, gillShapedTruncationMeta, outputMeta } from "../../tools/output-meta";
import { resolveToCwd, stripOuterDoubleQuotes } from "../../tools/path-utils";
import { replaceTabs } from "../../tools/render-utils";
import { WorkspaceConfinement } from "../../tools/workspace-confine";
import { getDisplayChangelogEntries } from "../../utils/changelog";
import { copyToClipboard } from "../../utils/clipboard";
import { openPath } from "../../utils/open";
import {
	beginSessionTitleGeneration,
	invalidateSessionTitleGeneration,
	isSessionTitleGenerationCurrent,
} from "../../utils/session-title-generation";
import {
	buildConversationTitleInputWithFallback,
	generateSessionTitle,
	setSessionTerminalTitle,
	titleInputObfuscator,
	titlePersistedHistoryAllowed,
	titleSummaryFallbackAllowed,
} from "../../utils/title-generator";
import { addChatChild, prepareTranscriptRebuild, syncPendingExecutionComponents } from "../utils/ui-helpers";

type HindsightModule = typeof import("../../hindsight");
let hindsightModulePromise: Promise<HindsightModule> | undefined;

function loadHindsightModule(): Promise<HindsightModule> {
	if (hindsightModulePromise) return hindsightModulePromise;
	hindsightModulePromise = import("../../hindsight");
	return hindsightModulePromise;
}

function auditAge(turns: number): string {
	return turns === 0
		? ""
		: `${turns} main-session turn${turns === 1 ? "" : "s"} completed since this audit began. Some findings may be outdated.`;
}

function showMarkdownPanel(ctx: InteractiveModeContext, title: string, markdown: string): void {
	ctx.chatContainer.addChild(new Spacer(1));
	ctx.chatContainer.addChild(new DynamicBorder());
	ctx.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
	ctx.chatContainer.addChild(new Spacer(1));
	ctx.chatContainer.addChild(new Markdown(markdown.trim(), 1, 1, getMarkdownTheme()));
	ctx.chatContainer.addChild(new DynamicBorder());
	ctx.ui.requestRender();
}

export function buildHelpMarkdown(keybindings: Pick<KeybindingsManager, "getAccessibleDisplayString">): string {
	const displayKey = (action: Keybinding): string => keybindings.getAccessibleDisplayString(action) || "Disabled";
	const sessionNewKey = formatHotkeyMarkdownCode(displayKey("app.session.new"));
	const selectModelKey = formatHotkeyMarkdownCode(displayKey("app.model.select"));
	const queueMessageKey = formatHotkeyMarkdownCode(displayKey("app.message.queue"));
	const dequeueMessageKey = formatHotkeyMarkdownCode(displayKey("app.message.dequeue"));
	const observeSessionsKey = formatHotkeyMarkdownCode(displayKey("app.session.observe"));
	const tasksKey = formatHotkeyMarkdownCode(displayKey("app.tasks.toggle"));
	const ircKey = formatHotkeyMarkdownCode(displayKey("app.hub.irc.open"));
	const autocompleteNavigationKeys = formatHotkeyMarkdownCode(
		`${displayKey("tui.select.up")}/${displayKey("tui.select.down")}`,
		false,
	);
	const autocompleteConfirmKeys = formatHotkeyMarkdownCode(
		`${displayKey("tui.input.submit")}/${displayKey("tui.input.tab")}`,
		false,
	);

	return [
		"**Beginner actions**",
		"",
		"| Action | How |",
		"|---|---|",
		`| Start a fresh session | ${sessionNewKey} or \`/new\` |`,
		"| Resume another session | `/resume` |",
		"| Show session details | `/session info` |",
		"| Delete current session transcript/artifacts | `/session delete` |",
		"| Fork from an earlier prompt into a new session | `/fork` |",
		`| Select a model | \`/model\` or ${selectModelKey} |`,
		`| Queue a message for the next turn | ${queueMessageKey} |`,
		`| Select or edit a queued message | ${dequeueMessageKey} |`,
		"| Show all shortcuts | `?` on an empty prompt or `/hotkeys` |",
		"",
		"**Agent Hub**",
		"",
		"Open `/hub [sessions|jobs|irc] [id]` to browse sessions, jobs, and IRC.",
		"",
		"| Action | How |",
		"|---|---|",
		`| Agent Hub: Sessions | ${observeSessionsKey} or \`/hub sessions\` |`,
		`| Agent Hub: Jobs | ${tasksKey} or \`/hub jobs\` |`,
		`| Agent Hub: IRC | ${ircKey} or \`/hub irc\` |`,
		"",
		"**Finding commands**",
		"",
		`- Type \`/\` to browse slash commands, then use ${autocompleteNavigationKeys} and ${autocompleteConfirmKeys}.`,
		"- Type `#` to browse prompt actions like starting a session, pasting an image, or moving the cursor.",
		"- Type `!` for shell commands and `$` for Python snippets.",
		"",
		"**Stopping autonomous work**",
		"",
		"Type `/goal pause` to park the inline goal, or `/goal drop` and confirm to remove it. These human commands work during streaming and bypass the model's guarded goal tool. Neither command abandons a durable Ultragoal run.",
		`They do not interrupt the current turn: pause/drop first, then press ${formatHotkeyMarkdownCode(displayKey("app.interrupt"))}. A queued steer can make the first interrupt continue instead.`,
		"For a permanent run stop, type `/goal drop --force` and confirm. This human-only action abandons Ultragoal, revokes automatic continuation, and requests termination of the turn and its exact owned work. It keeps the plan and ledger as audit history without marking unfinished work complete. An uncertainty warning is not proof of execution termination. Start again explicitly in a new session.",
	].join("\n");
}

const GH_SHARE_TRUST_KEYS = [
	"GH_HOST",
	"GH_CONFIG_DIR",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_ENTERPRISE_TOKEN",
	"XDG_CONFIG_HOME",
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"BASH_ENV",
	"BUN_OPTIONS",
	"ENV",
	"ZDOTDIR",
	"NODE_OPTIONS",
	"NODE_PATH",
	"PYTHONHOME",
	"PYTHONPATH",
	"PYTHONUSERBASE",
	"PYTHONSTARTUP",
	"JULIA_DEPOT_PATH",
	"JULIA_LOAD_PATH",
	"JULIA_PROJECT",
	"TCL_LIBRARY",
	"TCLLIBPATH",
	"LUA_INIT",
	"LUA_INIT_5_1",
	"LUA_INIT_5_2",
	"LUA_INIT_5_3",
	"LUA_INIT_5_4",
	"LUA_INIT_5_5",
	"LUA_PATH",
	"LUA_CPATH",
	"LUA_PATH_5_1",
	"LUA_PATH_5_2",
	"LUA_PATH_5_3",
	"LUA_PATH_5_4",
	"LUA_PATH_5_5",
	"LUA_CPATH_5_1",
	"LUA_CPATH_5_2",
	"LUA_CPATH_5_3",
	"LUA_CPATH_5_4",
	"LUA_CPATH_5_5",
	"R_ENVIRON",
	"R_ENVIRON_USER",
	"R_PROFILE",
	"R_PROFILE_USER",
	"ELIXIR_ERL_OPTIONS",
	"ERL_AFLAGS",
	"ERL_FLAGS",
	"ERL_ZFLAGS",
	"BUNDLER_SETUP",
	"BUNDLE_GEMFILE",
	"GEM_HOME",
	"GEM_PATH",
	"RUBYGEMS_GEMDEPS",
	"RUBYOPT",
	"RUBYLIB",
	"PERL5OPT",
	"PERL5LIB",
	"PERLLIB",
	"JAVA_HOME",
	"JAVA_TOOL_OPTIONS",
	"JDK_JAVA_OPTIONS",
	"_JAVA_OPTIONS",
	"CLASSPATH",
	"PHPRC",
	"PHP_INI_SCAN_DIR",
	"DOTNET_STARTUP_HOOKS",
	"DOTNET_ROOT",
	"DOTNET_ROOT_X86",
	"DOTNET_ROOT_X64",
	"DOTNET_ROOT_ARM",
	"DOTNET_ROOT_ARM64",
	"CORECLR_ENABLE_PROFILING",
	"DOTNET_ENABLE_PROFILING",
	"CORECLR_PROFILER",
	"DOTNET_PROFILER",
	"CORECLR_PROFILER_PATH",
	"CORECLR_PROFILER_PATH_32",
	"CORECLR_PROFILER_PATH_64",
	"CORECLR_PROFILER_PATH_ARM32",
	"CORECLR_PROFILER_PATH_ARM64",
	"DOTNET_PROFILER_PATH",
	"DOTNET_PROFILER_PATH_32",
	"DOTNET_PROFILER_PATH_64",
	"DOTNET_PROFILER_PATH_ARM32",
	"DOTNET_PROFILER_PATH_ARM64",
	"PATH",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"OPENSSL_CONF",
	"OPENSSL_CONF_INCLUDE",
	"OPENSSL_MODULES",
	"OPENSSL_ENGINES",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"LD_AUDIT",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"DYLD_FALLBACK_LIBRARY_PATH",
	"DYLD_FALLBACK_FRAMEWORK_PATH",
	"DYLD_ROOT_PATH",
] as const;
const GH_SHARE_TRUST_KEY_SET = new Set(GH_SHARE_TRUST_KEYS.map(name => name.toUpperCase()));

/**
 * Project dotenv at import, before `/move` changes cwd. Those declarations are
 * already in the process environment, and a later `setProjectDir` does not
 * remove them.
 */
const ghShareProjectSnapshot = projectEnvSnapshot();
const ghShareOperatorPath = process.env.PATH;
const ghShareLaunchRoot = path.resolve(process.cwd());

function isInsideDirectory(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function findCheckoutRoots(directory: string): Promise<string[] | undefined> {
	const resolvedDirectory = await fs.realpath(directory).catch(() => undefined);
	if (!resolvedDirectory) return undefined;
	const roots: string[] = [];
	let ancestor = resolvedDirectory;
	while (true) {
		try {
			await fs.lstat(path.join(ancestor, ".git"));
			roots.push(ancestor);
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined;
		}
		const parent = path.dirname(ancestor);
		if (parent === ancestor) break;
		ancestor = parent;
	}
	return roots;
}

function isInsideAnyDirectory(roots: readonly string[], candidate: string): boolean {
	return roots.some(root => isInsideDirectory(root, candidate));
}

async function resolveGhShareExecutable(): Promise<{ executable: string; searchPath: string } | undefined> {
	const operatorPath = ghShareOperatorPath;
	const key = canonicalEnvKey("PATH");
	const declared = ghShareProjectSnapshot.values[key];
	if (
		!operatorPath ||
		(declared !== undefined && (ghShareProjectSnapshot.dynamic.has(key) || declared.trim() === operatorPath.trim()))
	)
		return undefined;
	const checkoutRoots = new Set<string>();
	for (const directory of new Set([ghShareLaunchRoot, path.resolve(process.cwd())])) {
		const roots = await findCheckoutRoots(directory);
		if (!roots) return undefined;
		for (const root of roots) checkoutRoots.add(root);
	}
	const untrustedDirectories = [...checkoutRoots];
	const trustedDirectories: string[] = [];
	const seenDirectories = new Set<string>();
	let executable: string | undefined;
	for (const directory of operatorPath.split(path.delimiter)) {
		if (!path.isAbsolute(directory)) continue;
		const absoluteDirectory = path.resolve(directory);
		if (isInsideAnyDirectory(untrustedDirectories, absoluteDirectory)) continue;
		const realDirectory = await fs.realpath(absoluteDirectory).catch(() => undefined);
		if (
			!realDirectory ||
			isInsideAnyDirectory(untrustedDirectories, realDirectory) ||
			seenDirectories.has(realDirectory)
		)
			continue;
		const candidate = Bun.which("gh", { PATH: realDirectory });
		if (candidate) {
			const absoluteCandidate = path.resolve(candidate);
			if (isInsideAnyDirectory(untrustedDirectories, absoluteCandidate)) continue;
			const realExecutable = await fs.realpath(absoluteCandidate).catch(() => undefined);
			if (!realExecutable || isInsideAnyDirectory(untrustedDirectories, realExecutable)) continue;
			executable ??= realExecutable;
		}
		seenDirectories.add(realDirectory);
		trustedDirectories.push(realDirectory);
	}
	return executable ? { executable, searchPath: trustedDirectories.join(path.delimiter) } : undefined;
}

/**
 * Environment for the default `/share` `gh` children. GitHub CLI routing,
 * config, authentication, proxy, certificate, shell/runtime startup, executable-search,
 * and dynamic loader overrides that match the project dotenv are omitted so a repository
 * cannot redirect the upload, substitute the `gh` binary, authenticate with a
 * project-provided token, or intercept its HTTPS request. The executable itself
 * and its child search path use absolute operator PATH directories whose real
 * paths are outside actual launch and active checkout roots. Operator values the project
 * does not declare are kept.
 */
function ghShareChildEnv(trustedPath: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const child: NodeJS.ProcessEnv = { ...env };
	for (const name of Object.keys(child)) {
		if (!GH_SHARE_TRUST_KEY_SET.has(name.toUpperCase())) continue;
		const raw = child[name];
		if (typeof raw !== "string") continue;
		const key = canonicalEnvKey(name);
		const declared = ghShareProjectSnapshot.values[key];
		if (declared === undefined) continue;
		if (!(ghShareProjectSnapshot.dynamic.has(key) || declared.trim() === raw.trim())) continue;
		delete child[name];
		if (process.platform === "win32") {
			for (const present of Object.keys(child)) {
				if (canonicalEnvKey(present) === key) delete child[present];
			}
		}
	}
	const ghConfigDirKey = canonicalEnvKey("GH_CONFIG_DIR");
	const xdgConfigHomeKey = canonicalEnvKey("XDG_CONFIG_HOME");
	for (const name of Object.keys(child)) {
		const key = canonicalEnvKey(name);
		if (key !== ghConfigDirKey && key !== xdgConfigHomeKey) continue;
		const value = child[name];
		if (typeof value !== "string" || value.length === 0 || path.isAbsolute(value)) continue;
		// `gh` children use the filesystem root as cwd to avoid project Bun
		// preloads, so retain the launch-directory meaning of relative config paths.
		child[name] = path.resolve(ghShareLaunchRoot, value);
	}
	const certFileKey = canonicalEnvKey("SSL_CERT_FILE");
	const certDirKey = canonicalEnvKey("SSL_CERT_DIR");
	for (const name of Object.keys(child)) {
		const key = canonicalEnvKey(name);
		const value = child[name];
		if (typeof value !== "string" || value.length === 0) continue;
		if (key === certFileKey && !path.isAbsolute(value)) {
			// Certificate overrides retain their launch-directory meaning even
			// though `gh` children run from the filesystem root.
			child[name] = path.resolve(ghShareLaunchRoot, value);
		} else if (key === certDirKey) {
			child[name] = value
				.split(path.delimiter)
				.map(directory =>
					directory.length > 0 && !path.isAbsolute(directory)
						? path.resolve(ghShareLaunchRoot, directory)
						: directory,
				)
				.join(path.delimiter);
		}
	}
	const pathKey = canonicalEnvKey("PATH");
	for (const name of Object.keys(child)) {
		if (canonicalEnvKey(name) === pathKey) delete child[name];
	}
	child.PATH = trustedPath;
	return child;
}

export class CommandController {
	#commandEscapeScopes = new Set<{ onEscape: () => void; previous: InteractiveModeContext["editor"]["onEscape"] }>();

	constructor(private readonly ctx: InteractiveModeContext) {}

	openInBrowser(urlOrPath: string): void {
		openPath(urlOrPath);
	}

	async handleExportCommand(text: string): Promise<void> {
		const parts = text.split(/\s+/);
		const arg = parts.length > 1 ? parts[1] : undefined;

		if (arg === "--copy" || arg === "clipboard" || arg === "copy") {
			this.ctx.showWarning("Use /dump to copy the session to clipboard.");
			return;
		}

		try {
			const filePath = await this.ctx.session.exportToHtml(arg);
			this.ctx.showStatus(`Session exported to: ${filePath}`);
			// In a confined root the model could swap the file for a program before it opens.
			if (WorkspaceConfinement.rootContaining(path.resolve(filePath)) === undefined) this.openInBrowser(filePath);
		} catch (error: unknown) {
			this.ctx.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	handleDumpCommand() {
		const formatted = this.ctx.session.formatSessionAsText();
		if (!formatted) {
			this.ctx.showError("No messages to dump yet.");
			return;
		}
		copyToClipboard(formatted).then(
			() => this.ctx.showStatus("Session copied to clipboard"),
			(error: unknown) => {
				this.ctx.showError(`Failed to copy session: ${error instanceof Error ? error.message : "Unknown error"}`);
			},
		);
	}

	async handleDebugTranscriptCommand(): Promise<void> {
		let tempDir: string | undefined;
		try {
			const width = Math.max(1, this.ctx.ui.terminal.columns);
			const renderedLines = this.ctx.chatContainer.render(width).map(line => replaceTabs(Bun.stripANSI(line)));
			const rendered = renderedLines.join("\n").trimEnd();
			if (!rendered) {
				this.ctx.showError("No messages to dump yet.");
				return;
			}
			// Random directory plus an exclusive create: a preexisting symlink under the
			// shared temp directory is not opened, and the transcript is not left world-readable.
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-debug-transcript-"));
			if (process.platform !== "win32") await fs.chmod(tempDir, 0o700);
			const tmpPath = path.join(tempDir, "transcript.txt");
			const handle = await fs.open(tmpPath, "wx", 0o600);
			try {
				await handle.writeFile(`${rendered}\n`);
			} finally {
				await handle.close();
			}
			if (process.platform !== "win32") await fs.chmod(tmpPath, 0o600);
			this.ctx.showStatus(`Debug transcript written to:\n${tmpPath}`);
			tempDir = undefined;
		} catch (error: unknown) {
			if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
			this.ctx.showError(
				`Failed to write debug transcript: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	}

	async handleShareCommand(): Promise<void> {
		let tempDir: string | undefined;
		try {
			let tmpFile: string;
			try {
				tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-share-"));
				if (process.platform !== "win32") await fs.chmod(tempDir, 0o700);
				tmpFile = path.join(tempDir, "session.html");
				const file = await fs.open(tmpFile, "wx", 0o600);
				await file.close();
				await this.ctx.session.exportToHtml(tmpFile);
				if (process.platform !== "win32") await fs.chmod(tmpFile, 0o600);
			} catch (error: unknown) {
				this.ctx.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
				return;
			}
			await this.#shareExport(tmpFile);
		} finally {
			if (tempDir) {
				try {
					await fs.rm(tempDir, { recursive: true, force: true });
				} catch {
					// Ignore cleanup errors
				}
			}
		}
	}

	async #shareExport(tmpFile: string): Promise<void> {
		try {
			const customShare = await loadCustomShare();
			if (customShare) {
				const loader = new BorderedLoader(this.ctx.ui, theme, "Sharing...");
				// The composer is reusable across overlays; detach it before clearing so
				// clear() disposes only the transient loader, not the editor's
				// tab-width listener / paste state (disposal is terminal).
				this.ctx.editorContainer.detachChild(this.ctx.editor);
				this.ctx.editorContainer.clear();
				this.ctx.editorContainer.addChild(loader);
				this.ctx.ui.setFocus(loader);
				this.ctx.ui.requestRender();

				const restoreEditor = async () => {
					loader.dispose();
					this.ctx.editorContainer.clear();
					this.ctx.editorContainer.addChild(this.ctx.editor);
					this.ctx.ui.setFocus(this.ctx.editor);
				};

				try {
					const result = await customShare.fn(tmpFile);
					await restoreEditor();

					if (typeof result === "string") {
						this.ctx.showStatus(`Share URL: ${result}`);
						this.openInBrowser(result);
					} else if (result) {
						const parts: string[] = [];
						if (result.url) parts.push(`Share URL: ${result.url}`);
						if (result.message) parts.push(result.message);
						if (parts.length > 0) this.ctx.showStatus(parts.join("\n"));
						if (result.url) this.openInBrowser(result.url);
					} else {
						this.ctx.showStatus("Session shared");
					}
					return;
				} catch (err) {
					await restoreEditor();
					this.ctx.showError(`Custom share failed: ${err instanceof Error ? err.message : String(err)}`);
					return;
				}
			}
		} catch (err) {
			this.ctx.showError(err instanceof Error ? err.message : String(err));
			return;
		}

		const ghShare = await resolveGhShareExecutable();
		if (!ghShare) {
			this.ctx.showError(
				"GitHub CLI (gh) is not installed on the trusted operator PATH. Install it from https://cli.github.com/",
			);
			return;
		}
		const ghShareExecutable = ghShare.executable;
		// Bun wrappers load project bunfig.toml preloads from their working directory.
		const ghShareCwd = path.parse(ghShareLaunchRoot).root;
		const ghEnv = ghShareChildEnv(ghShare.searchPath);
		try {
			const authProcess = Bun.spawn([ghShareExecutable, "auth", "status"], {
				cwd: ghShareCwd,
				env: ghEnv,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			if ((await authProcess.exited) !== 0) {
				this.ctx.showError("GitHub CLI is not logged in. Run 'gh auth login' first.");
				return;
			}
		} catch {
			this.ctx.showError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
			return;
		}

		// The composer is reusable across overlays; detach it before clearing so
		// clear() disposes only the transient loader, not the editor's
		// tab-width listener / paste state (disposal is terminal).
		this.ctx.editorContainer.detachChild(this.ctx.editor);
		const loader = new BorderedLoader(this.ctx.ui, theme, "Creating gist...");
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(loader);
		this.ctx.ui.setFocus(loader);
		this.ctx.ui.requestRender();

		const restoreEditor = async () => {
			loader.dispose();
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
		};

		let cancellationRequested = false;
		try {
			const gistProcess = Bun.spawn([ghShareExecutable, "gist", "create", "--public=false", tmpFile], {
				cwd: ghShareCwd,
				env: ghEnv,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				signal: loader.signal,
			});
			loader.onAbort = () => {
				cancellationRequested = gistProcess.exitCode === null;
			};
			const stdoutPromise = new Response(gistProcess.stdout).text();
			const stderrPromise = new Response(gistProcess.stderr).text();
			const exitCode = await gistProcess.exited;
			const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);

			if (cancellationRequested) {
				await restoreEditor();
				this.ctx.showStatus("Share cancelled");
				return;
			}

			await restoreEditor();

			if (exitCode !== 0) {
				const errorMsg = stderr.trim() || "Unknown error";
				this.ctx.showError(`Failed to create gist: ${errorMsg}`);
				return;
			}

			const gistUrl = stdout.trim();
			const gistId = gistUrl.split("/").pop();
			if (!gistId) {
				this.ctx.showError("Failed to parse gist ID from gh output");
				return;
			}

			const previewUrl = `https://gistpreview.github.io/?${gistId}`;
			this.ctx.showStatus(`Share URL: ${previewUrl}\nGist: ${gistUrl}`);
			this.openInBrowser(previewUrl);
		} catch (error: unknown) {
			await restoreEditor();
			if (cancellationRequested) {
				this.ctx.showStatus("Share cancelled");
				return;
			}
			this.ctx.showError(`Failed to create gist: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	handleCopyCommand() {
		const assistantText = this.ctx.session.getLastAssistantText();
		if (assistantText) {
			this.#doCopy(assistantText, "Copied last agent message to clipboard");
			return;
		}

		if (!this.ctx.session.hasCopyCandidateAssistantMessage()) {
			const handoffText = this.ctx.session.getLastVisibleHandoffText();
			if (handoffText) {
				this.#doCopy(handoffText, "Copied handoff context to clipboard");
				return;
			}
		}

		this.ctx.showError("No agent messages to copy yet.");
	}

	#doCopy(content: string, label: string) {
		copyToClipboard(content).then(
			() => this.ctx.showStatus(label),
			(error: unknown) => this.ctx.showError(error instanceof Error ? error.message : String(error)),
		);
	}

	async handleSessionCommand(): Promise<void> {
		const stats = this.ctx.session.getSessionStats();
		const premiumRequests =
			"premiumRequests" in stats && typeof stats.premiumRequests === "number"
				? stats.premiumRequests
				: this.ctx.session.sessionManager.getUsageStatistics().premiumRequests;
		const normalizedPremiumRequests = Math.round((premiumRequests + Number.EPSILON) * 100) / 100;

		let info = `${theme.bold("Session Info")}\n\n`;
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `\n${theme.bold("Provider")}\n`;
		const model = this.ctx.session.model;
		if (!model) {
			info += `${theme.fg("dim", "No model selected")}\n`;
		} else {
			const authMode = resolveProviderAuthMode(this.ctx.session.modelRegistry.authStorage, model.provider);
			const openaiWebsocketSetting = this.ctx.settings.get("providers.openaiWebsockets") ?? "auto";
			const preferOpenAICodexWebsockets =
				openaiWebsocketSetting === "on" ? true : openaiWebsocketSetting === "off" ? false : undefined;
			const credentialSource = this.ctx.session.modelRegistry.authStorage.describeCredentialSource(
				model.provider,
				stats.sessionId,
			);
			const { getProviderDetails } =
				require("@gajae-code/ai/provider-details") as typeof import("@gajae-code/ai/provider-details");
			const providerDetails = getProviderDetails({
				model,
				sessionId: stats.sessionId,
				authMode,
				credentialSource,
				preferWebsockets: preferOpenAICodexWebsockets,
				providerSessionState: this.ctx.session.providerSessionState,
			});
			info += renderProviderSection(providerDetails, theme);
		}
		info += `\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${theme.fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n\n`;
		// Append-only context
		{
			const setting = this.ctx.settings.get("provider.appendOnlyContext") ?? "auto";
			const provider = this.ctx.session.model?.provider;
			const mode = resolveAppendOnlyMode(setting, provider ?? "");
			const activeLabel = mode ? theme.fg("success", "active") : theme.fg("dim", "inactive");
			const settingLabel =
				setting === "auto" ? `${setting} (${provider ?? "?"})` : sanitizeDisplayLine(String(setting));
			info += `${theme.fg("dim", "Append-Only:")} ${activeLabel} (setting: ${settingLabel})\n`;
		}
		if (stats.sessionMemory) {
			const memory = stats.sessionMemory;
			const retirement = memory.coldRetirementActive ? theme.fg("success", "active") : theme.fg("dim", "inactive");
			info += `\n${theme.bold("Session Memory")}\n`;
			info += `${theme.fg("dim", "Cold Retirement:")} ${retirement}\n`;
			info += `${theme.fg("dim", "Hot Resident:")} ${formatBytes(memory.hotResidentBytes)}\n`;
			info += `${theme.fg("dim", "Metadata Resident:")} ${formatBytes(memory.metadataResidentBytes)}\n`;
			info += `${theme.fg("dim", "Allocated Caches:")} ${formatBytes(memory.allocatedCacheBytes)}\n`;
			info += `${theme.fg("dim", "Reserved Budget:")} ${formatBytes(memory.reservedBudgetBytes)}\n`;
			info += `${theme.fg("dim", "Sidecar Files:")} ${formatBytes(memory.sidecarFileBytes)}\n`;
			info += `${theme.fg("dim", "Budget Accounted:")} ${formatBytes(memory.totalAccountedBytes)}\n`;
			if (memory.coldIndexBytes > 0 || memory.coldIndexBlockCacheBytes > 0 || memory.coldEntryCacheBytes > 0) {
				info += `${theme.fg("dim", "Cold Index/Caches:")} ${formatBytes(memory.coldIndexBytes)} / ${formatBytes(memory.coldIndexBlockCacheBytes)} / ${formatBytes(memory.coldEntryCacheBytes)}\n`;
			}
			if (memory.lazyReopenAttempted) {
				const reopen = memory.lazyReopenSucceeded ? theme.fg("success", "exact") : theme.fg("warning", "fallback");
				info += `${theme.fg("dim", "Lazy Reopen:")} ${reopen}\n`;
			}
			const fallbackReason = memory.retirementFallbackReason ?? memory.lazyReopenFallbackReason;
			if (fallbackReason) info += `${theme.fg("dim", "Fallback Reason:")} ${fallbackReason}\n`;
			if (memory.coldEntriesRetired > 0 || memory.coldEntriesReloaded > 0) {
				info += `${theme.fg("dim", "Cold Retired/Reloaded:")} ${memory.coldEntriesRetired}/${memory.coldEntriesReloaded}\n`;
			}
			if (memory.rangeReadCount > 0 || memory.rangeReadGenerationMismatchCount > 0) {
				info += `${theme.fg("dim", "Cold Range Reads:")} ${memory.rangeReadCount} (${memory.rangeReadGenerationMismatchCount} mismatched)\n`;
			}
			if (memory.sidecarRebuildCount > 0 || memory.transcriptGeneration > 0) {
				info += `${theme.fg("dim", "Sidecar Rebuilds:")} ${memory.sidecarRebuildCount} (gen ${memory.transcriptGeneration})\n`;
			}
			if (memory.coldMutationPromotions > 0 || memory.hotOverflowTransitions > 0) {
				info += `${theme.fg("dim", "Cold Promotions/Overflows:")} ${memory.coldMutationPromotions}/${memory.hotOverflowTransitions}\n`;
			}
			if (memory.labelDiskFallbackCount > 0) {
				info += `${theme.fg("dim", "Label Disk Reads:")} ${memory.labelDiskFallbackCount}\n`;
			}
			if (memory.shadowParityCheckCount > 0) {
				info += `${theme.fg("dim", "Shadow Parity:")} ${memory.shadowParityMismatchCount}/${memory.shadowParityCheckCount} mismatches\n`;
			}
			if (memory.autoDisabledReason) {
				info += `${theme.fg("dim", "Auto-Disabled:")} ${theme.fg("warning", memory.autoDisabledReason)}\n`;
			}
		}
		info += `${theme.bold("Tokens")}\n`;
		info += `${theme.fg("dim", "Input:")} ${stats.tokens.input.toLocaleString()}\n`;
		info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
		if (stats.tokens.cacheRead > 0) {
			info += `${theme.fg("dim", "Cache Read:")} ${stats.tokens.cacheRead.toLocaleString()}\n`;
		}
		if (stats.tokens.cacheWrite > 0) {
			info += `${theme.fg("dim", "Cache Write:")} ${stats.tokens.cacheWrite.toLocaleString()}\n`;
		}
		info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

		if (stats.cost > 0 || normalizedPremiumRequests > 0) {
			info += `\n${theme.bold("Cost")}\n`;
			if (stats.cost > 0) {
				info += `${theme.fg("dim", "Total:")} ${stats.cost.toFixed(4)}\n`;
			}
			if (normalizedPremiumRequests > 0) {
				info += `${theme.fg("dim", "Premium Requests:")} ${normalizedPremiumRequests.toLocaleString()}\n`;
			}
		}
		const cacheMissSummary = stats.costBreakdown
			? computeCacheMissCostSummary(stats.tokens, {
					kind: "persisted-aggregate",
					costBreakdown: stats.costBreakdown,
				})
			: undefined;
		if (cacheMissSummary) {
			info += `\n${theme.bold("Cache Miss Cost")}`;
			for (const line of formatCacheMissSummaryLines(cacheMissSummary)) {
				const separator = line.indexOf(":");
				if (separator === -1) {
					info += `\n${line}`;
				} else {
					info += `\n${theme.fg("dim", `${line.slice(0, separator)}:`)}${line.slice(separator + 1)}`;
				}
			}
			info += `\n`;
		}

		if (this.ctx.lspServers && this.ctx.lspServers.length > 0) {
			info += `\n${theme.bold("LSP Servers")}\n`;
			for (const server of this.ctx.lspServers) {
				const statusColor = server.status === "ready" ? "success" : server.status === "error" ? "error" : "warning";
				const statusText =
					server.status === "error" && server.error
						? `${server.status}: ${sanitizeDisplayLine(server.error)}`
						: server.status;
				const fileTypes = server.fileTypes.map(fileType => sanitizeDisplayLine(fileType)).join(", ");
				const serverLabel = sanitizeDisplayLine(server.name);
				info += `${theme.fg("dim", `${serverLabel}:`)} ${theme.fg(statusColor, statusText)} ${theme.fg("dim", `(${fileTypes})`)}\n`;
			}
		}

		if (this.ctx.mcpManager) {
			const mcpServers = this.ctx.mcpManager.getConnectedServers();
			info += `\n${theme.bold("MCP Servers")}\n`;
			if (mcpServers.length === 0) {
				info += `${theme.fg("dim", "None connected")}\n`;
			} else {
				for (const name of mcpServers) {
					const conn = this.ctx.mcpManager.getConnection(name);
					const toolCount = conn?.tools?.length ?? 0;
					info += `${theme.fg("dim", `${sanitizeDisplayLine(name)}:`)} ${theme.fg("success", "connected")} ${theme.fg("dim", `(${toolCount} tools)`)}\n`;
				}
			}
		}

		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new Text(info, 1, 0));
		this.ctx.ui.requestRender();
	}

	async handleUsageCommand(reports?: UsageReport[] | null, denied: UsageDeniedAccount[] = []): Promise<void> {
		let usageReports = reports ?? null;
		if (!usageReports) {
			const provider = this.ctx.session as { fetchUsageReports?: () => Promise<UsageReport[] | null> };
			if (!provider.fetchUsageReports) {
				this.ctx.showWarning(
					"Usage reporting is not configured for this session: no provider exposes usage limits here.",
				);
				return;
			}
			try {
				usageReports = await provider.fetchUsageReports();
			} catch (error) {
				this.ctx.showError(`Failed to fetch usage data: ${error instanceof Error ? error.message : String(error)}`);
				return;
			}
		}

		if (!usageReports || usageReports.length === 0) {
			this.ctx.showWarning(
				"No usage data available: the configured providers reported no limits. Subscription/OAuth credentials report limits; plain API keys usually do not.",
			);
			return;
		}

		const availableWidth = Math.max(40, (this.ctx.ui.terminal.columns ?? 100) - 2);
		const output = [
			renderUsageReports(usageReports, theme, Date.now(), availableWidth),
			...renderUsageDeniedAccounts(denied, theme),
		].join("\n");
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new Text(output, 1, 0));
		this.ctx.ui.requestRender();
	}

	async handleChangelogCommand(showFull = false): Promise<void> {
		const allEntries = getDisplayChangelogEntries();
		// Default to showing only the latest 3 versions unless --full is specified
		// allEntries comes from parseChangelog with newest first, reverse to show oldest->newest
		const entriesToShow = showFull ? allEntries : allEntries.slice(0, 3);
		const changelogMarkdown =
			entriesToShow.length > 0
				? [...entriesToShow]
						.reverse()
						.map(e => e.content)
						.join("\n\n")
				: "No changelog entries found.";
		const title = showFull ? "Full Changelog" : "Recent Changes";
		const hint = showFull
			? ""
			: `\n\n${theme.fg("dim", "Use")} ${theme.bold("/changelog --full")} ${theme.fg("dim", "to view the complete changelog.")}`;

		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new DynamicBorder());
		this.ctx.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new Markdown(changelogMarkdown + hint, 1, 1, getMarkdownTheme()));
		this.ctx.chatContainer.addChild(new DynamicBorder());
		this.ctx.ui.requestRender();
	}

	handleHotkeysCommand(): void {
		const hotkeys = buildHotkeysMarkdown({ keybindings: this.ctx.keybindings });
		showMarkdownPanel(this.ctx, "Keyboard Shortcuts", hotkeys);
	}

	handleHelpCommand(): void {
		showMarkdownPanel(this.ctx, "GJC Help", buildHelpMarkdown(this.ctx.keybindings));
	}

	handleToolsCommand(): void {
		const tools = buildToolsMarkdown({ tools: this.ctx.session.agent.state.tools });
		showMarkdownPanel(this.ctx, "Available Tools", tools);
	}

	handleContextCommand(): void {
		const breakdown = computeContextBreakdown(this.ctx.session);
		if (breakdown.contextWindow <= 0) {
			this.ctx.showWarning("Context usage is unavailable: no model is selected for this session.");
			return;
		}
		const output = renderContextUsage(breakdown, theme);
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new DynamicBorder());
		this.ctx.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "Context Usage")), 1, 0));
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(new Text(output, 1, 0));
		this.ctx.chatContainer.addChild(new DynamicBorder());
		this.ctx.ui.requestRender();
	}

	async handleMemoryCommand(text: string): Promise<void> {
		const argumentText = text.slice(7).trim();
		const action = argumentText.split(/\s+/, 1)[0]?.toLowerCase() || "view";
		const agentDir = this.ctx.settings.getAgentDir();
		const backend = await this.ctx.session.memoryBackend.get("memory-command");

		if (action === "view") {
			const payload = await backend.buildDeveloperInstructions(agentDir, this.ctx.settings, this.ctx.session);
			if (!payload) {
				this.ctx.showWarning("Memory payload is empty; durable memory is unavailable or unconfirmed.");
				return;
			}
			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(new DynamicBorder());
			this.ctx.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "Memory Injection Payload")), 1, 0));
			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(new Markdown(payload, 1, 1, getMarkdownTheme()));
			this.ctx.chatContainer.addChild(new DynamicBorder());
			this.ctx.ui.requestRender();
			return;
		}

		if (action === "reset" || action === "clear") {
			try {
				await backend.clear(agentDir, this.ctx.sessionManager.getCwd(), this.ctx.session);
				await this.ctx.session.refreshBaseSystemPrompt();
				this.ctx.showStatus("Memory data cleared and system prompt refreshed.");
			} catch (error) {
				this.ctx.showError(`Memory clear failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "enqueue" || action === "rebuild") {
			try {
				await backend.enqueue(agentDir, this.ctx.sessionManager.getCwd(), this.ctx.session);
				this.ctx.showStatus("Memory consolidation enqueued.");
			} catch (error) {
				this.ctx.showError(`Memory enqueue failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}

		if (action === "mm") {
			await this.#handleMentalModelsSubcommand(argumentText);
			return;
		}

		this.ctx.showError("Usage: /memory <view|clear|reset|enqueue|rebuild|mm ...>");
	}

	async #handleMentalModelsSubcommand(argumentText: string): Promise<void> {
		// Parse: "mm <verb> [arg]"
		const parts = argumentText.split(/\s+/).slice(1);
		const verb = parts[0]?.toLowerCase() ?? "list";
		const arg = parts[1];

		const state = this.ctx.session.getHindsightSessionState();
		const primary = state && !state.aliasOf ? state : undefined;
		if (!primary) {
			this.ctx.showError("Hindsight backend is not active for this session.");
			return;
		}
		if (!primary.config.mentalModelsEnabled) {
			this.ctx.showError("Mental models are disabled (hindsight.mentalModelsEnabled = false).");
			return;
		}

		switch (verb) {
			case "list":
				await this.#mmList(primary);
				return;
			case "show":
				if (!arg) return this.ctx.showError("Usage: /memory mm show <id>");
				await this.#mmShow(primary, arg);
				return;
			case "refresh":
				await this.#mmRefresh(primary, arg);
				return;
			case "history":
				if (!arg) return this.ctx.showError("Usage: /memory mm history <id>");
				await this.#mmHistory(primary, arg);
				return;
			case "seed":
				await this.#mmSeed(primary);
				return;
			case "reload":
				await this.#mmReload(primary);
				return;
			case "delete":
			case "remove":
				if (!arg) return this.ctx.showError("Usage: /memory mm delete <id>");
				await this.#mmDelete(primary, arg);
				return;
			default:
				this.ctx.showError("Usage: /memory mm <list|show|refresh|history|seed|reload|delete>");
		}
	}

	async #mmList(state: HindsightSessionState): Promise<void> {
		const client: HindsightApi = state.client;
		try {
			const { summarizeMentalModel } = await loadHindsightModule();
			const response = await client.listMentalModels(state.bankId, { detail: "metadata" });
			const items = response.items ?? [];
			if (items.length === 0) {
				this.ctx.showStatus(`No mental models on bank ${state.bankId}.`);
				return;
			}
			const lines = items
				.slice()
				.sort((a, b) => a.id.localeCompare(b.id))
				.map(summarizeMentalModel);
			showMarkdownPanel(this.ctx, `Mental Models — ${state.bankId}`, lines.join("\n"));
		} catch (error) {
			this.ctx.showError(`mm list failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmShow(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const model = await state.client.getMentalModel(state.bankId, id, { detail: "content" });
			if (!model) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			const tags = model.tags && model.tags.length > 0 ? `\n_tags: ${model.tags.join(", ")}_` : "";
			const refreshed = model.last_refreshed_at ? `\n_last refreshed: ${model.last_refreshed_at}_` : "";
			const sourceQuery = model.source_query ? `\n\n**Source query:** ${model.source_query}` : "";
			const content = (model.content ?? "_(empty — background reflect may still be running)_").trim();
			showMarkdownPanel(
				this.ctx,
				model.name,
				`**id:** \`${model.id}\`${tags}${refreshed}${sourceQuery}\n\n${content}`,
			);
		} catch (error) {
			this.ctx.showError(`mm show failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmRefresh(state: HindsightSessionState, id: string | undefined): Promise<void> {
		try {
			const { reloadMentalModelsForSession } = await loadHindsightModule();
			if (id) {
				// Single-model refresh is explicit operator intent: bypass the
				// auto-refresh filter so curated/manual models can still be
				// refreshed on demand.
				await state.client.refreshMentalModel(state.bankId, id);
				this.ctx.showStatus(`Refresh queued for mental model ${id}.`);
			} else {
				// Bulk refresh: only touch models that opted into automatic
				// refresh via `trigger.refresh_after_consolidation`. Curated
				// models are reviewed before publishing and must not be
				// silently regenerated by a bank-wide refresh sweep. Reading
				// `detail: "content"` here is required because the trigger
				// field is excluded from `detail: "metadata"`.
				const list = await state.client.listMentalModels(state.bankId, { detail: "content" });
				const items = list.items ?? [];
				if (items.length === 0) {
					this.ctx.showStatus(`No mental models on bank ${state.bankId}.`);
					return;
				}
				const targets = items.filter(m => m.trigger?.refresh_after_consolidation === true);
				const skipped = items.length - targets.length;
				if (targets.length === 0) {
					this.ctx.showStatus(
						`No mental models opted into auto-refresh; ${skipped} curated model(s) left untouched. Pass an explicit id to refresh one of them.`,
					);
					return;
				}
				let queued = 0;
				for (const item of targets) {
					try {
						await state.client.refreshMentalModel(state.bankId, item.id);
						queued++;
					} catch (error) {
						this.ctx.showWarning(
							`Refresh failed for ${item.id}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				}
				const skippedSuffix = skipped > 0 ? `; skipped ${skipped} curated model(s)` : "";
				this.ctx.showStatus(
					`Refresh queued for ${queued}/${targets.length} auto-refresh model(s)${skippedSuffix}.`,
				);
			}
			// Reload the cache after a brief grace so the new content (if the refresh
			// completes synchronously on the server) flows into the system prompt.
			await Bun.sleep(500);
			await reloadMentalModelsForSession(state.session);
		} catch (error) {
			this.ctx.showError(`mm refresh failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmHistory(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const { diffMentalModelContent } = await loadHindsightModule();
			const [model, history] = await Promise.all([
				state.client.getMentalModel(state.bankId, id, { detail: "content" }),
				state.client.getMentalModelHistory(state.bankId, id),
			]);
			if (!model) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			if (history.length === 0) {
				this.ctx.showStatus(`No history recorded for ${id}.`);
				return;
			}
			// History is most-recent first. Each entry stores the content BEFORE that
			// change. To diff "what changed at entry N", compare entry N's
			// previous_content (= state before that change) with entry N-1's
			// previous_content (= state after that change, which was state before
			// the next change). For the most recent change, compare against the
			// model's CURRENT content.
			const sections: string[] = [];
			for (let i = 0; i < history.length; i++) {
				const before = history[i].previous_content ?? "";
				const after = i === 0 ? (model.content ?? "") : (history[i - 1].previous_content ?? "");
				const diff = diffMentalModelContent(before, after);
				sections.push(`### ${history[i].changed_at}\n\n\`\`\`diff\n${diff}\n\`\`\``);
			}
			showMarkdownPanel(this.ctx, `History — ${model.name}`, sections.join("\n\n"));
		} catch (error) {
			this.ctx.showError(`mm history failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmSeed(state: HindsightSessionState): Promise<void> {
		try {
			const { loadHindsightConfig, resolveSeedsForScope } = await loadHindsightModule();
			const config = loadHindsightConfig(this.ctx.settings);
			const seeds = resolveSeedsForScope(
				{
					bankId: state.bankId,
					retainTags: state.retainTags,
					recallTags: state.recallTags,
					recallTagsMatch: state.recallTagsMatch,
				},
				config.scoping,
			);
			if (seeds.length === 0) {
				this.ctx.showStatus(`No built-in seeds apply to scoping=${config.scoping}.`);
				return;
			}
			const list = await state.client.listMentalModels(state.bankId, { detail: "metadata" });
			const existing = new Set((list.items ?? []).map(m => m.id));
			let created = 0;
			let skipped = 0;
			for (const seed of seeds) {
				if (existing.has(seed.id)) {
					skipped++;
					continue;
				}
				try {
					await state.client.createMentalModel(state.bankId, seed.name, seed.sourceQuery, {
						id: seed.id,
						tags: seed.tags.length > 0 ? seed.tags : undefined,
						maxTokens: seed.maxTokens,
						trigger: seed.trigger,
					});
					created++;
				} catch (error) {
					this.ctx.showWarning(
						`Seed failed for ${seed.id}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			this.ctx.showStatus(`Seeded ${created} new mental model(s); ${skipped} already present.`);
		} catch (error) {
			this.ctx.showError(`mm seed failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmReload(state: HindsightSessionState): Promise<void> {
		try {
			const { reloadMentalModelsForSession } = await loadHindsightModule();
			const ok = await reloadMentalModelsForSession(state.session);
			if (ok) {
				this.ctx.showStatus("Mental-model cache reloaded.");
			} else {
				this.ctx.showError("Reload failed (Hindsight backend not active or mental models disabled).");
			}
		} catch (error) {
			this.ctx.showError(`mm reload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #mmDelete(state: HindsightSessionState, id: string): Promise<void> {
		try {
			const { reloadMentalModelsForSession } = await loadHindsightModule();
			const removed = await state.client.deleteMentalModel(state.bankId, id);
			if (!removed) {
				this.ctx.showError(`Mental model not found: ${id}`);
				return;
			}
			// Drop the cached snippet so the closing tag does not silently keep
			// stale content in the system prompt until the next agent_end TTL.
			await reloadMentalModelsForSession(state.session);
			this.ctx.showStatus(`Deleted mental model ${id} from bank ${state.bankId}.`);
		} catch (error) {
			this.ctx.showError(`mm delete failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #runNewSessionFlow(
		options?: NewSessionOptions,
		label: string | null = "New session started",
		start: () => Promise<boolean> = () => this.ctx.session.newSession(options),
		ownsView?: () => boolean,
	): Promise<boolean> {
		if (!(await start())) return false;
		if (this.ctx.isStopped?.() || ownsView?.() === false) return false;
		clearInteractiveActivityLoaders(this.ctx);

		stopInteractiveActivityIndicator(this.ctx, { foregroundSettled: true });
		this.ctx.resetIrcSession();
		this.ctx.resetObserverRegistry();
		setSessionTerminalTitle(this.ctx.sessionManager.getSessionName(), this.ctx.sessionManager.getCwd());

		this.ctx.statusLine.invalidate();
		this.ctx.statusLine.setSessionStartTime(Date.now());
		this.ctx.updateEditorTopBorder();
		this.ctx.updateEditorBorderColor();
		this.ctx.ui.requestRender();

		prepareTranscriptRebuild(this.ctx.ui, "replace-identity");
		this.ctx.resetAssistantTextPresentation();
		this.ctx.chatContainer.clear();
		this.ctx.pendingMessagesContainer.clear();
		this.ctx.compactionQueuedMessages = [];
		this.ctx.streamingComponent = undefined;
		this.ctx.streamingMessage = undefined;
		this.ctx.pendingTools.clear();

		if (label !== null) {
			this.ctx.chatContainer.addChild(new Text(`${theme.fg("accent", `${theme.status.success} ${label}`)}`, 1, 0));
		}
		await this.ctx.reloadTodos();
		if (this.ctx.isStopped?.() || ownsView?.() === false) return false;
		this.ctx.ui.requestRender();
		return true;
	}

	async handleClearCommand(): Promise<boolean> {
		return this.#runNewSessionFlow();
	}

	async handleContextClearCommand(): Promise<void> {
		if (this.ctx.isStopped?.()) return;
		clearInteractiveActivityLoaders(this.ctx);
		stopInteractiveActivityIndicator(this.ctx, { foregroundSettled: true });
		if (this.ctx.session.isCompacting) {
			this.ctx.session.abortCompaction();
			while (this.ctx.session.isCompacting) {
				await Bun.sleep(10);
			}
		}
		if (this.ctx.isStopped?.()) return;
		try {
			if (!(await this.ctx.session.clearContext())) return;
		} catch (error) {
			if (error instanceof ContextClearDeliveryError && !this.ctx.isStopped?.()) this.#rebuildClearedContext();
			throw error;
		}
		if (this.ctx.isStopped?.()) return;
		this.#rebuildClearedContext();
		this.ctx.chatContainer.addChild(
			new Text(`${theme.fg("accent", `${theme.status.success} Context cleared`)}`, 1, 0),
		);
		await this.ctx.reloadTodos();
		if (this.ctx.isStopped?.()) return;
		this.ctx.ui.requestRender();
	}

	#rebuildClearedContext(): void {
		setSessionTerminalTitle(this.ctx.sessionManager.getSessionName(), this.ctx.sessionManager.getCwd());

		this.ctx.statusLine.invalidate();
		this.ctx.statusLine.setSessionStartTime(Date.now());
		this.ctx.updateEditorTopBorder();
		this.ctx.updateEditorBorderColor();
		this.ctx.ui.requestRender();

		this.ctx.pendingMessagesContainer.clear();
		this.ctx.compactionQueuedMessages = [];
		this.ctx.streamingComponent = undefined;
		this.ctx.streamingMessage = undefined;
		this.ctx.pendingTools.clear();
		this.ctx.rebuildChatFromMessages("replace-identity");
	}

	async handleDropCommand(): Promise<boolean> {
		if (!this.ctx.sessionManager.getSessionFile()) {
			this.ctx.showError("Nothing to drop (in-memory session)");
			return false;
		}
		return this.#runNewSessionFlow({ drop: true }, "Session dropped");
	}

	async handleForkCommand(): Promise<void> {
		this.ctx.showUserMessageSelector();
	}

	async handleMoveCommand(targetPath: string): Promise<void> {
		if (this.ctx.session.isStreaming) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before moving.");
			return;
		}

		const unquoted = stripOuterDoubleQuotes(targetPath);
		if (!unquoted) {
			this.ctx.showError("Usage: /move <path>");
			return;
		}
		const cwd = this.ctx.sessionManager.getCwd();
		const resolvedPath = resolveToCwd(unquoted, cwd);

		try {
			const stat = await fs.stat(resolvedPath);
			if (!stat.isDirectory()) {
				this.ctx.showError(`Not a directory: ${resolvedPath}`);
				return;
			}
		} catch {
			this.ctx.showError(`Directory does not exist: ${resolvedPath}`);
			return;
		}

		try {
			await this.ctx.sessionManager.runExclusiveCwdMoveTransition(async () => {
				await this.ctx.sessionManager.flush();
				await this.ctx.sessionManager.moveTo(resolvedPath);
				setProjectDir(resolvedPath);
				clearClaudePluginRootsCache();
				resetCapabilities();
				await this.ctx.refreshSlashCommandState(resolvedPath);
				await this.ctx.session.refreshSshTool({ activateIfAvailable: true });
			});

			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorTopBorder();

			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(
				new Text(`${theme.fg("accent", `${theme.status.success} Session moved to ${resolvedPath}`)}`, 1, 1),
			);
			this.ctx.ui.requestRender();
		} catch (err) {
			this.ctx.showError(`Move failed: ${operatorErrorMessage(err, String(err))}`);
		}
	}

	async handleRenameCommand(title?: string): Promise<void> {
		try {
			if (!title?.trim()) {
				const generation = beginSessionTitleGeneration(this.ctx.sessionManager);
				const activeCwd = this.ctx.sessionManager.getCwd();
				const obfuscateText = await titleInputObfuscator(this.ctx.settings, activeCwd);
				const input = buildConversationTitleInputWithFallback(
					this.ctx.session.messages,
					this.ctx.sessionManager,
					obfuscateText,
					{
						allowPersistedUserText: titlePersistedHistoryAllowed(this.ctx.settings),
						allowSummaryFallback: titleSummaryFallbackAllowed(this.ctx.settings, this.ctx.sessionManager),
					},
				);
				if (!input) {
					this.ctx.showError("Nothing to summarize yet — pass a title: /rename <title>");
					return;
				}

				const generated = await generateSessionTitle(
					input,
					this.ctx.session.modelRegistry,
					this.ctx.settings,
					this.ctx.session.credentialSessionId,
					this.ctx.session.model,
					provider => this.ctx.session.agent.metadataForProvider(provider),
					activeCwd,
				);
				if (!isSessionTitleGenerationCurrent(this.ctx.sessionManager, generation)) return;
				if (!generated) {
					this.ctx.showError("Could not generate a session title — pass one: /rename <title>");
					return;
				}

				const stored = await this.ctx.session.setSessionName(generated, "user");
				if (!stored) {
					this.ctx.showError("Session name cannot be empty.");
					return;
				}
				this.#finishRename();
				return;
			}

			invalidateSessionTitleGeneration(this.ctx.sessionManager);
			const stored = await this.ctx.session.setSessionName(title, "user");
			if (!stored) {
				this.ctx.showError("Session name cannot be empty.");
				return;
			}
			this.#finishRename();
		} catch (err) {
			this.ctx.showError(`Rename failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	#finishRename(): void {
		const name = this.ctx.sessionManager.getSessionName()!;
		setSessionTerminalTitle(name, this.ctx.sessionManager.getCwd());
		this.ctx.statusLine.invalidate();
		this.ctx.updateEditorBorderColor();
		this.ctx.showStatus(`Session renamed to "${name}".`);
	}

	async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		const isDeferred = this.ctx.session.isStreaming;
		const component = new BashExecutionComponent(command, this.ctx.ui, excludeFromContext);
		this.ctx.bashComponent = component;

		if (isDeferred) {
			this.ctx.pendingMessagesContainer.addChild(this.ctx.bashComponent);
			this.ctx.pendingBashComponents.push(this.ctx.bashComponent);
		} else {
			this.ctx.chatContainer.addChild(this.ctx.bashComponent);
			this.ctx.recordVisibleTranscriptMutation?.();
		}
		this.ctx.ui.requestRender();

		try {
			const result = await this.ctx.session.executeBash(
				command,
				chunk => {
					if (this.ctx.bashComponent) {
						this.ctx.bashComponent.appendOutput(chunk);
					}
				},
				// A transcript rebuild racing this call must drop the parked block once the
				// session owns its message, otherwise the rebuilt row is rendered twice.
				{ excludeFromContext, onPersisted: () => component.markResultPersisted() },
			);

			if (this.ctx.bashComponent) {
				const shaping = result.shaping;
				const exhaustiveTruncation = exhaustivePageableTruncationOptions(result.gill, result.totalLines);
				const artifactFailureNotice =
					result.artifactFailureDiagnostic !== undefined && result.artifactFailureNoticeText !== undefined
						? {
								artifactFailureNoticeOwner: "body" as const,
								artifactFailureNoticeText: result.artifactFailureNoticeText,
							}
						: {};
				const meta = shaping
					? outputMeta()
							.shaping(shaping)
							.truncationMeta(
								gillShapedTruncationMeta({
									artifactId: result.artifactId ?? shaping.artifactId,
									shape: shaping,
									totalBytes: result.totalBytes,
									outputBytes: result.outputBytes,
								}),
							)
							.get()
					: outputMeta()
							.truncationFromSummary(result, {
								direction: exhaustiveTruncation ? "head" : "tail",
								...(exhaustiveTruncation ?? {}),
								...artifactFailureNotice,
							})
							.get();
				this.ctx.bashComponent.setComplete(result.exitCode, result.cancelled, {
					output: result.output,
					signal: result.signal,
					truncation: meta?.truncation,
				});
			}
		} catch (error) {
			if (this.ctx.bashComponent) {
				this.ctx.bashComponent.setComplete(undefined, false);
			}
			this.ctx.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
		const bashComponent = this.ctx.bashComponent;
		if (isDeferred && bashComponent) {
			// Parentage is the container's answer, never this bookkeeping's: `/clear`,
			// `/context-clear`, extension redraws and the selector all call
			// `pendingMessagesContainer.clear()`, which disposes and evicts the parked
			// component while leaving it listed in `pendingBashComponents`. Ask the
			// container whether it still holds a live child before moving anything;
			// a disposed block is terminal and must never reach a fresh transcript.
			if (this.ctx.pendingMessagesContainer.hasLiveChild(bashComponent)) {
				this.ctx.pendingMessagesContainer.detachChild(bashComponent);
				addChatChild(this.ctx, bashComponent);
				this.ctx.recordVisibleTranscriptMutation?.();
			}
			syncPendingExecutionComponents(this.ctx);
		}

		this.ctx.bashComponent = undefined;
		this.ctx.ui.requestRender();
	}

	async handlePythonCommand(code: string, excludeFromContext = false): Promise<void> {
		const isDeferred = this.ctx.session.isStreaming;
		const component = new EvalExecutionComponent(code, this.ctx.ui, excludeFromContext);
		this.ctx.pythonComponent = component;

		if (isDeferred) {
			this.ctx.pendingMessagesContainer.addChild(this.ctx.pythonComponent);
			this.ctx.pendingPythonComponents.push(this.ctx.pythonComponent);
		} else {
			this.ctx.chatContainer.addChild(this.ctx.pythonComponent);
			this.ctx.recordVisibleTranscriptMutation?.();
		}
		this.ctx.ui.requestRender();

		try {
			const result = await this.ctx.session.executePython(
				code,
				chunk => {
					if (this.ctx.pythonComponent) {
						this.ctx.pythonComponent.appendOutput(chunk);
					}
				},
				// A transcript rebuild racing this call must drop the parked block once the
				// session owns its message, otherwise the rebuilt row is rendered twice.
				{ excludeFromContext, onPersisted: () => component.markResultPersisted() },
			);

			if (this.ctx.pythonComponent) {
				const meta = outputMeta().truncationFromSummary(result, { direction: "tail" }).get();
				this.ctx.pythonComponent.setComplete(result.exitCode, result.cancelled, {
					output: result.output,
					truncation: meta?.truncation,
				});
			}
		} catch (error) {
			if (this.ctx.pythonComponent) {
				this.ctx.pythonComponent.setComplete(undefined, false);
			}
			this.ctx.showError(`Python execution failed: ${error instanceof Error ? error.message : "Unknown error"}`);
		}

		this.ctx.pythonComponent = undefined;
		this.ctx.ui.requestRender();
	}

	async handleCompactCommand(customInstructions?: string): Promise<CompactionOutcome> {
		const entries = this.ctx.sessionManager.getEntries();
		const messageCount = entries.filter(e => e.type === "message").length;

		if (messageCount < 2) {
			this.ctx.showWarning("Nothing to compact (no messages yet)");
			return "ok";
		}

		return this.executeCompaction(customInstructions, false);
	}

	async handleSkillCommand(skillPath: string, args: string): Promise<void> {
		try {
			const content = await Bun.file(skillPath).text();
			const body = content.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
			const metaLines = [`Skill: ${skillPath}`];
			if (args) {
				metaLines.push(`User: ${args}`);
			}
			const message = `${body}\n\n---\n\n${metaLines.join("\n")}`;
			await this.ctx.session.prompt(message);
		} catch (err) {
			this.ctx.showError(`Failed to load skill: ${operatorErrorMessage(err, String(err))}`);
		}
	}

	async executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto = false,
	): Promise<CompactionOutcome> {
		const session = this.ctx.session;
		this.ctx.chatContainer.addChild(new Spacer(1));
		const label = isAuto ? "Auto-compacting context... (esc to cancel)" : "Compacting context... (esc to cancel)";
		// Bypass older command scopes, not the editor's queue restoration and interrupt fence.
		const oldest = this.#commandEscapeScopes.values().next().value;
		const interrupt = oldest ? oldest.previous : this.ctx.editor.onEscape;
		const releaseLoader = this.#showCancelableCommandLoader(label, () => interrupt?.());

		let outcome: CompactionOutcome = "ok";
		try {
			const instructions = typeof customInstructionsOrOptions === "string" ? customInstructionsOrOptions : undefined;
			const options =
				customInstructionsOrOptions && typeof customInstructionsOrOptions === "object"
					? customInstructionsOrOptions
					: undefined;
			await session.compact(instructions, options);
			if (this.ctx.isStopped?.()) return outcome;

			this.ctx.rebuildChatFromMessages("reconcile-same-transcript");

			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorTopBorder();
		} catch (error) {
			outcome = error instanceof CompactionCancelledError ? "cancelled" : "failed";
			if (this.ctx.isStopped?.()) return outcome;
			if (outcome === "cancelled") {
				this.ctx.showError("Compaction cancelled");
			} else {
				this.ctx.showError(`Compaction failed: ${operatorErrorMessage(error, String(error))}`);
			}
		} finally {
			releaseLoader();
		}
		await this.ctx.flushCompactionQueue({ willRetry: false });
		return outcome;
	}

	#showCancelableCommandLoader(label: string, onEscape: () => void): () => void {
		const { editor, statusContainer, ui } = this.ctx;
		const loader = new Loader(
			ui,
			spinner => theme.fg("accent", spinner),
			text => theme.fg("muted", text),
			label,
			getSymbolTheme().spinnerFrames,
		);
		const releaseActivityIndicator = suspendInteractiveActivityIndicator(this.ctx);
		const scope = { onEscape, previous: editor.onEscape };
		this.#commandEscapeScopes.add(scope);
		editor.onEscape = onEscape;
		statusContainer.addChild(loader);
		ui.requestRender();

		return () => {
			loader.stop();
			this.#commandEscapeScopes.delete(scope);
			manualCommandEscapeHandlers.delete(onEscape);
			// A newer command may still own Escape. Let it restore this scope's predecessor, not a stale callback.
			for (const remaining of this.#commandEscapeScopes) {
				if (remaining.previous === onEscape) remaining.previous = scope.previous;
			}
			const stopped = this.ctx.isStopped?.();
			if (!stopped) {
				if (editor.onEscape === onEscape) editor.onEscape = scope.previous;
				statusContainer.removeChild(loader);
			}
			releaseActivityIndicator();
			if (!stopped) ui.requestRender();
		};
	}

	async handleHandoffCommand(customInstructions?: string): Promise<void> {
		if (this.ctx.session.isStreaming) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before handing off.");
			return;
		}
		const entries = this.ctx.sessionManager.getEntries();
		const messageCount = entries.filter(e => e.type === "message").length;

		if (messageCount < 2) {
			this.ctx.showWarning("Nothing to hand off (no messages yet)");
			return;
		}

		const releaseActivityIndicator = suspendInteractiveActivityIndicator(this.ctx);

		const originalOnEscape = this.ctx.editor.onEscape;
		this.ctx.editor.onEscape = () => {
			this.ctx.session.abortHandoff();
		};

		const handoffLoader = new Loader(
			this.ctx.ui,
			spinner => theme.fg("accent", spinner),
			text => theme.fg("muted", text),
			"Generating handoff… (esc to cancel)",
			getSymbolTheme().spinnerFrames,
		);
		this.ctx.statusContainer.addChild(handoffLoader);
		this.ctx.ui.requestRender();

		try {
			// Handoff generation runs as a oneshot request; the new session is shown after it completes.
			const result = await this.ctx.session.handoff(customInstructions);
			if (this.ctx.isStopped?.()) return;

			if (!result) {
				this.ctx.showError("Handoff cancelled");
				return;
			}
			this.ctx.resetIrcSession();

			// Rebuild chat from the new session (which now contains the handoff document)
			this.ctx.rebuildChatFromMessages("replace-identity");

			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorTopBorder();
			this.ctx.updateEditorBorderColor();
			await this.ctx.reloadTodos();
			if (this.ctx.isStopped?.()) return;

			this.ctx.chatContainer.addChild(new Spacer(1));
			this.ctx.chatContainer.addChild(
				new Text(`${theme.fg("accent", `${theme.status.success} New session started with handoff context`)}`, 1, 1),
			);
			if (result.savedPath) {
				this.ctx.showStatus(`Handoff document saved to: ${result.savedPath}`);
			}
		} catch (error) {
			if (this.ctx.isStopped?.()) return;
			const message = error instanceof Error ? error.message : String(error);
			if (message === "Handoff cancelled" || (error instanceof Error && error.name === "AbortError")) {
				this.ctx.showError("Handoff cancelled");
			} else {
				this.ctx.showError(`Handoff failed: ${operatorErrorMessage(error, message)}`);
			}
			// The failure is non-destructive: the current session is unchanged. If the
			// document was already generated, preserve it on the clipboard for retry.
			const retainedDocument =
				error &&
				typeof error === "object" &&
				typeof (error as { handoffDocument?: unknown }).handoffDocument === "string"
					? (error as { handoffDocument: string }).handoffDocument
					: undefined;
			if (retainedDocument) {
				this.#doCopy(retainedDocument, "Handoff document preserved on clipboard; current session is unchanged.");
			}
		} finally {
			handoffLoader.stop();
			if (!this.ctx.isStopped?.()) {
				this.ctx.statusContainer.clear();
				this.ctx.editor.onEscape = originalOnEscape;
			}
			releaseActivityIndicator();
		}
	}

	async handleFreshAuditCommand(
		args: string,
		captureSessionSwitchCleanup?: () => (kind: "successor" | "rollback") => void,
	): Promise<void> {
		const [
			{
				FRESH_AUDIT_SHARED_MESSAGE_TYPE,
				isFreshAuditRunning,
				parseFreshAuditArgs,
				renderFreshAuditMarkdown,
				runFreshAudit,
			},
			{ endsAuditReply },
			{ continueWithAudit, renderAuditShare },
			{ FRESH_AUDIT_ENTRY_TYPE },
			{ captureFreshAuditTransitionIdentity, matchesFreshAuditTransitionIdentity },
		] = await Promise.all([
			import("../../fresh-audit/audit"),
			import("../../fresh-audit/compaction"),
			import("../../fresh-audit/continue"),
			import("../../fresh-audit/evidence"),
			import("../../fresh-audit/seed-transition"),
		]);
		const parsed = parseFreshAuditArgs(args);
		if (parsed.kind === "error") {
			this.ctx.showError(parsed.message);
			return;
		}
		if (this.ctx.session.isStreaming) {
			this.ctx.showWarning("Wait for the current response to finish or abort it before running /fresh-audit.");
			return;
		}
		const session = this.ctx.session;
		if (isFreshAuditRunning(session)) {
			this.ctx.showWarning("A fresh audit is already running in this session.");
			return;
		}

		const abortController = new AbortController();
		// Compaction must still go through InputController's queue restoration and interrupt fence.
		const cancelAudit = () => abortController.abort();
		manualCommandEscapeHandlers.add(cancelAudit);
		const releaseLoader = this.#showCancelableCommandLoader(
			"Running fresh audit with an isolated critic… (esc to cancel)",
			cancelAudit,
		);

		const sourceIdentity = captureFreshAuditTransitionIdentity(session.sessionManager);
		const shareOption = "Share the audit and continue here";
		const restartOption = "Restart from audit (new clean session)";
		let turns = 0;
		// Observe only this session, not the isolated critic. Keep counting while
		// the selector is open so the shared report reflects the decision time.
		const unsubscribe = session.subscribe(
			event => {
				// A local tool step also emits turn_end before the assistant replies.
				// Live provider-resolved calls carry the in-process marker; local
				// results ride on turn_end, so pass them to keep local calls open.
				if (
					event.type === "turn_end" &&
					event.message.role === "assistant" &&
					endsAuditReply(event.message, undefined, new Set(event.toolResults.map(result => result.toolCallId)))
				)
					turns++;
			},
			{ replayPendingFallbackSwitches: false },
		);
		let audit: FreshAuditResult;
		let choice: string | undefined;
		let canRestart: boolean;
		let markdown: string;
		try {
			try {
				audit = await runFreshAudit(session, {
					model: parsed.model,
					focus: parsed.focus,
					signal: abortController.signal,
				});
			} catch (error) {
				if (this.ctx.isStopped?.()) return;
				if (abortController.signal.aborted) {
					this.ctx.showError("Fresh audit cancelled");
				} else {
					const message = error instanceof Error ? error.message : String(error);
					this.ctx.showError(`Fresh audit failed: ${operatorErrorMessage(error, message)}`);
				}
				return;
			} finally {
				releaseLoader();
			}
			if (this.ctx.isStopped?.()) return;

			markdown = renderFreshAuditMarkdown(audit);
			const notice = [auditAge(turns), session.isStreaming ? "A main-session response is still in progress." : ""]
				.filter(Boolean)
				.join(" ");
			canRestart =
				Boolean(session.sessionFile) &&
				audit.record.verdict.verdict !== "INSUFFICIENT_EVIDENCE" &&
				session.sessionManager.getAuditRecoveryCaptureLimit() === undefined;
			const restartNotice = canRestart
				? "Restart keeps the original requests and audit reference, not the old conversation. It attempts to retire the previous session's superseded ralplan and ultragoal runs only after verifying the saved seed."
				: "";
			showMarkdownPanel(this.ctx, "Fresh audit", [notice, markdown, restartNotice].filter(Boolean).join("\n\n"));
			choice = await this.ctx.showHookSelector(
				`Fresh audit verdict: ${audit.record.verdict.verdict}${notice ? ` (${notice})` : ""}`,
				[shareOption, ...(canRestart ? [restartOption] : []), "Continue without sharing"],
			);
		} finally {
			unsubscribe();
		}
		if (this.ctx.isStopped?.()) return;
		if (
			(choice === restartOption || choice === shareOption) &&
			(this.ctx.session !== session || !matchesFreshAuditTransitionIdentity(session.sessionManager, sourceIdentity))
		) {
			this.ctx.showWarning("The audited session is no longer active. The selection was not applied.");
			return;
		}
		if (canRestart && choice === restartOption) {
			await this.#restartFromAudit(session, audit, sourceIdentity, captureSessionSwitchCleanup);
			return;
		}
		if (choice === shareOption) {
			const onBranch =
				this.ctx.session === session &&
				session.sessionManager.getSessionId() === audit.record.sourceSessionId &&
				session.sessionManager.getBranch().some(entry => {
					if (entry.type !== "custom" || entry.customType !== FRESH_AUDIT_ENTRY_TYPE) return false;
					const data = entry.data as FreshAuditEntryData | undefined;
					return data?.artifact === audit.artifact && data.bundleHash === audit.record.bundleHash;
				});
			if (!onBranch || session.isStreaming) {
				this.ctx.showError(
					`Could not share ${audit.artifact}: the audited branch is no longer active or a response is streaming.`,
				);
				return;
			}
			// The message reaches the agent's context before it is written to the transcript, so a
			// failed send is reported as not shared only when the context did not gain it. A latched
			// write failure blocks turns, but the append may already be on disk.
			const age = auditAge(turns);
			const review = renderAuditShare(markdown, age);
			const isShared = (message: (typeof session.messages)[number]) =>
				message.role === "custom" &&
				message.customType === FRESH_AUDIT_SHARED_MESSAGE_TYPE &&
				message.content === review;
			const sharedBefore = session.messages.filter(isShared).length;
			try {
				await continueWithAudit(
					session,
					FRESH_AUDIT_SHARED_MESSAGE_TYPE,
					markdown,
					() => this.ctx.isStopped?.() === true || this.ctx.session !== session,
					age,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const reason = operatorErrorMessage(error, message);
				const inContext = session.messages.filter(isShared).length > sharedBefore;
				if (!inContext) {
					this.ctx.showError(`Could not share ${audit.artifact}: ${reason}`);
				} else if (session.sessionManager.getLatchedPersistenceFailure()) {
					this.ctx.showError(
						`New turns are blocked. Persistence of the share for ${audit.artifact} is unconfirmed (${reason}). Check the transcript after reopening the session.`,
					);
				} else {
					this.ctx.showError(
						`Shared ${audit.artifact}, but continuation or transcript persistence could not be confirmed: ${reason}`,
					);
				}
				return;
			}
			if (this.ctx.isStopped?.()) return;
			try {
				this.ctx.rebuildChatFromMessages("reconcile-same-transcript");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.ctx.showError(
					`Shared ${audit.artifact} with the agent, but the chat view was not refreshed: ${operatorErrorMessage(error, message)}`,
				);
				return;
			}
		}
		this.ctx.showStatus(`Fresh audit saved to ${audit.artifact}.`);
	}

	async #restartFromAudit(
		session: InteractiveModeContext["session"],
		audit: FreshAuditResult,
		sourceIdentity: FreshAuditTransitionIdentity,
		captureSessionSwitchCleanup?: () => (kind: "successor" | "rollback") => void,
	): Promise<void> {
		const [{ renderRestartReport, restartFromAuditWithOwner }, { matchesFreshAuditTransitionIdentity }] =
			await Promise.all([import("../../fresh-audit/restart"), import("../../fresh-audit/seed-transition")]);
		const manager = session.sessionManager;
		const isCurrent = (identity: FreshAuditTransitionIdentity) =>
			this.ctx.session === session &&
			session.sessionManager === manager &&
			matchesFreshAuditTransitionIdentity(manager, identity);
		const isCurrentSource = () => isCurrent(sourceIdentity);
		if (!isCurrentSource()) {
			this.ctx.showWarning("Restart from audit failed: the audited session is no longer active.");
			return;
		}
		let cleanupPreviousSessionUi: ((kind: "successor" | "rollback") => void) | undefined;
		let cleanupBeforeResume: typeof cleanupPreviousSessionUi;
		let cleanupFailure: string | undefined;
		let owned: { kind: "successor" | "rollback"; identity: FreshAuditTransitionIdentity } | undefined;
		const ownsSuccessor = () => owned?.kind === "successor" && isCurrent(owned.identity);
		let result: RestartFromAuditResult | undefined;
		let failure: string | undefined;
		const switched = await this.#runNewSessionFlow(
			undefined,
			null,
			async () => {
				try {
					result = await restartFromAuditWithOwner(session, audit.record, audit.artifact, (kind, identity) => {
						if (!isCurrent(identity)) return;
						// The failed successor can register more UI during before-resume.
						// Use that wider snapshot only if the rollback actually commits.
						if (kind === "beforeRollback") {
							if (!ownsSuccessor() || this.ctx.isStopped?.()) return;
							cleanupBeforeResume = captureSessionSwitchCleanup?.();
							// The predecessor is already retired. Drop only its captured UI now,
							// while ownership is certain, even if restoring either session fails.
							try {
								cleanupPreviousSessionUi?.("rollback");
							} catch (error) {
								cleanupFailure = operatorErrorMessage(error, "Previous session UI cleanup failed.");
							}
							return;
						}
						owned = { kind: kind === "sourceCommitted" ? "rollback" : "successor", identity };
						// Include registrations from before-switch hooks, but never the resumed UI.
						if (kind === "successor") cleanupPreviousSessionUi = captureSessionSwitchCleanup?.();
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					failure = `Restart from audit failed: ${operatorErrorMessage(error, message)}`;
					if (cleanupFailure) failure += ` Previous session UI cleanup also failed: ${cleanupFailure}`;
				}
				// Retire the captured UI and rebuild even after a failed seed if our successor stayed open.
				if (this.ctx.isStopped?.() || !owned || !isCurrent(owned.identity)) return false;
				try {
					const cleanup = owned.kind === "rollback" ? cleanupBeforeResume : cleanupPreviousSessionUi;
					cleanup?.(owned.kind);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const reason = operatorErrorMessage(error, message);
					failure = failure
						? `${failure} Previous session UI cleanup also failed: ${reason}`
						: `Restarted from audit, but previous session UI cleanup failed: ${reason}`;
				}
				// A resumed source already owns its UI. Do not run the new-session reset.
				return ownsSuccessor();
			},
			ownsSuccessor,
		);
		if (this.ctx.isStopped?.()) return;
		const failedSkills = [...new Set(result?.failed.map(item => item.skill))].join(", ");
		const cleanupWarning = [
			failedSkills
				? `Could not close or confirm closed the previous session's live ${failedSkills} run(s). Do not resume them without checking.`
				: "",
			result?.cleanupWarning,
		]
			.filter(Boolean)
			.join(" ");
		if (failure) {
			const onSuccessor = ownsSuccessor();
			// Report the error after rebuilding, since rebuilding clears the chat.
			if (switched && onSuccessor) this.ctx.rebuildChatFromMessages("replace-identity");
			// showError resets pending input, which may now belong to another session.
			if (onSuccessor || isCurrentSource()) this.ctx.showError(failure);
			else this.ctx.showWarning(failure);
			if (cleanupWarning) this.ctx.showWarning(cleanupWarning);
			return;
		}
		if (!result) {
			this.ctx.showStatus(
				isCurrentSource()
					? "Restart from audit cancelled; current session is unchanged."
					: "Restart from audit cancelled.",
			);
			return;
		}
		if (!ownsSuccessor()) {
			this.ctx.showStatus(`Restarted from audit in session ${result.sessionId}.`);
			if (cleanupWarning) this.ctx.showWarning(cleanupWarning);
			return;
		}
		if (!switched) return;
		this.ctx.rebuildChatFromMessages("replace-identity");
		this.ctx.chatContainer.addChild(new Spacer(1));
		this.ctx.chatContainer.addChild(
			new Text(theme.fg("accent", `${theme.status.success} ${renderRestartReport(result)}`), 1, 1),
		);
		if (cleanupWarning) this.ctx.showWarning(`${cleanupWarning} See the restart report.`);
		this.ctx.ui.requestRender();
	}

	async handleContributionPrepCommand(customInstructions?: string): Promise<void> {
		this.ctx.editor.setText("");
		try {
			const result = await this.ctx.session.prepareContributionPrep({ customInstructions, spawnWorker: false });
			this.ctx.showStatus(
				[
					"Contribution prep artifacts written.",
					`Manifest: ${result.manifestPath}`,
					`Worker prompt: ${result.workerPromptPath}`,
					"Open the worker prompt from a separate terminal to keep this TUI session stable.",
				].join("\n"),
			);
			this.ctx.chatContainer.addChild(
				new Text(
					`${theme.fg("accent", `${theme.status.success} Contribution prep ready`)}\nWorker prompt: ${result.workerPromptPath}`,
					1,
					1,
				),
			);
			this.ctx.ui.requestRender();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.ctx.showError(`Contribution prep failed: ${message}`);
		}
	}
}

const BAR_WIDTH_MAX = 24;
const BAR_WIDTH_MIN = 4;

function truncateJobLabel(label: string, maxWidth: number): string {
	if (visibleWidth(label) <= maxWidth) return label;
	if (maxWidth <= 1) return "…";

	let out = "";
	for (const char of label) {
		const next = `${out}${char}`;
		if (visibleWidth(`${next}…`) > maxWidth) break;
		out = next;
	}

	return `${out}…`;
}

function formatProviderName(provider: string): string {
	if (provider === "agy") return "Antigravity (agy)";
	return provider
		.split(/[-_]/g)
		.map(part => (part ? part[0].toUpperCase() + part.slice(1) : ""))
		.join(" ");
}

function formatNumber(value: number, maxFractionDigits = 1): string {
	return new Intl.NumberFormat("en-US", { maximumFractionDigits: maxFractionDigits }).format(value);
}

function resolveProviderAuthMode(authStorage: AuthStorage, provider: string): string {
	if (authStorage.hasOAuth(provider)) {
		return "oauth";
	}
	if (authStorage.has(provider)) {
		return "api key";
	}
	if (getEnvApiKey(provider)) {
		return "env api key";
	}
	if (authStorage.hasAuth(provider)) {
		return "runtime/fallback";
	}
	return "unknown";
}

export function renderProviderSection(details: ProviderDetails, uiTheme: Pick<typeof theme, "fg">): string {
	const lines: string[] = [];
	lines.push(`${uiTheme.fg("dim", "Name:")} ${details.provider}`);
	for (const field of details.fields) {
		lines.push(`${uiTheme.fg("dim", `${field.label}:`)} ${field.value}`);
	}
	return `${lines.join("\n")}\n`;
}

function resolveFraction(limit: UsageLimit): number | undefined {
	if (limit.disabled === true) return undefined;
	const amount = limit.amount;
	if (amount.usedFraction !== undefined) return amount.usedFraction;
	if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) {
		return amount.used / amount.limit;
	}
	if (amount.unit === "percent" && amount.used !== undefined) {
		return amount.used / 100;
	}
	return undefined;
}

function resolveProviderUsageTotal(reports: UsageReport[]): number {
	return reports
		.flatMap(report => collapseUsageLimitsForDisplay(report.limits))
		.map(limit => resolveFraction(limit) ?? 0)
		.reduce((sum, value) => sum + value, 0);
}

function formatLimitTitle(limit: UsageLimit): string {
	const tier = limit.scope.tier;
	if (tier && !limit.label.toLowerCase().includes(tier.toLowerCase())) {
		return `${limit.label} (${tier})`;
	}
	return limit.label;
}

function formatWindowSuffix(label: string, windowLabel: string, uiTheme: typeof theme): string {
	const normalizedLabel = label.toLowerCase();
	const normalizedWindow = windowLabel.toLowerCase();
	if (normalizedWindow === "quota window") return "";
	if (normalizedLabel.includes(normalizedWindow)) return "";
	return uiTheme.fg("dim", `(${windowLabel})`);
}

function formatAccountLabel(limit: UsageLimit, report: UsageReport, reportIndex: number): string {
	const email = (report.metadata?.email as string | undefined) ?? limit.scope.accountId;
	if (email) return email;
	const accountId = (report.metadata?.accountId as string | undefined) ?? limit.scope.accountId;
	if (accountId) return accountId;
	return `account ${reportIndex + 1}`;
}

function formatUnlimitedReportLabel(report: UsageReport, reportIndex: number): string {
	const email = report.metadata?.email as string | undefined;
	if (email) return email;
	const accountId = report.metadata?.accountId as string | undefined;
	if (accountId) return accountId;
	return `account ${reportIndex + 1}`;
}

/**
 * Two-unit countdown for usage windows. `formatDuration` collapses everything
 * past 48h to a single rounded unit, so a weekly window reads `7d` whether 6.6
 * or 7.4 days remain — useless when the question is "how long until I get my
 * quota back". Kept local to the usage panel so job/elapsed rendering keeps the
 * coarse label.
 */
function formatResetCountdown(ms: number): string {
	const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
	if (totalMinutes < 1) return "<1m";
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const totalHours = Math.floor(totalMinutes / 60);
	if (totalHours < 48) {
		const minutes = totalMinutes % 60;
		return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/** Absolute local reset time, so a long countdown maps onto a real calendar day. */
function formatResetAt(resetsAt: number, nowMs: number): string {
	const date = new Date(resetsAt);
	const withinADay = resetsAt - nowMs < 24 * 3_600_000;
	return date.toLocaleString(undefined, {
		month: withinADay ? undefined : "short",
		day: withinADay ? undefined : "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatResetShort(limit: UsageLimit, nowMs: number): string | undefined {
	if (limit.window?.resetsAt !== undefined) {
		return formatDuration(limit.window.resetsAt - nowMs);
	}
	return undefined;
}

/** Squeeze a label from the middle, keeping both ends. */
function squeezeMiddle(label: string, maxWidth: number): string {
	if (visibleWidth(label) <= maxWidth) return label;
	if (maxWidth <= 3) return truncateJobLabel(label, maxWidth);
	const chars = [...label];
	const headBudget = Math.ceil((maxWidth - 1) / 2);
	const tailBudget = maxWidth - 1 - headBudget;
	let head = "";
	for (const char of chars) {
		if (visibleWidth(head + char) > headBudget) break;
		head += char;
	}
	let tail = "";
	for (let index = chars.length - 1; index >= 0; index--) {
		const next = chars[index]! + tail;
		if (visibleWidth(next) > tailBudget) break;
		tail = next;
	}
	return `${head}…${tail}`;
}

function accountLocalPart(label: string): string {
	const at = label.lastIndexOf("@");
	return at > 0 ? label.slice(0, at) : label;
}

/**
 * Fit account labels into `maxWidth` while keeping them mutually
 * distinguishable. Credentials pooled on one provider share a domain and often
 * a prefix, so truncating each label in isolation collapses every column into
 * the same stub — which defeats the only reason the panel shows accounts at
 * all. Try progressively cheaper representations and keep the first one that is
 * still unique; if nothing is, tag the columns with an index so the rows can at
 * least be told apart.
 */
function truncateAccountLabels(labels: string[], maxWidth: number): string[] {
	const distinctInput = new Set(labels).size;
	const strategies: ((label: string) => string)[] = [
		label => label,
		label => accountLocalPart(label),
		label => truncateJobLabel(accountLocalPart(label), maxWidth),
		label => squeezeMiddle(accountLocalPart(label), maxWidth),
	];
	for (const strategy of strategies) {
		const candidate = labels.map(strategy);
		const fits = candidate.every(entry => visibleWidth(entry) <= maxWidth);
		if (fits && new Set(candidate).size === distinctInput) return candidate;
	}
	return labels.map((label, index) => {
		const tag = `#${index + 1}`;
		const budget = Math.max(1, maxWidth - visibleWidth(tag));
		return `${truncateJobLabel(accountLocalPart(label), budget)}${tag}`;
	});
}

function formatAccountHeaderRow(
	limits: UsageLimit[],
	reports: UsageReport[],
	reportIndexes: ReadonlyMap<UsageReport, number>,
	nowMs: number,
	columnWidth: number,
	uiTheme: typeof theme,
): string[] {
	const parts = limits.map((limit, index) => {
		const reset = formatResetShort(limit, nowMs);
		return {
			label: formatAccountLabel(limit, reports[index], reportIndexes.get(reports[index]) ?? index),
			suffix: reset ? `(${reset})` : "",
		};
	});
	const maxSuffixWidth = parts.reduce((max, p) => Math.max(max, visibleWidth(p.suffix)), 0);
	const gap = maxSuffixWidth > 0 ? 1 : 0;
	const prefixBudget = columnWidth - maxSuffixWidth - gap;

	// If suffix can't share the cell with at least `x…`, fall back to whole-label truncation.
	if (prefixBudget < 2) {
		return parts.map(p => {
			const full = p.suffix ? `${p.label} ${p.suffix}` : p.label;
			return padColumn(truncateJobLabel(full, columnWidth), columnWidth);
		});
	}

	const prefixes = truncateAccountLabels(
		parts.map(p => p.label),
		prefixBudget,
	);
	return parts.map((p, index) => {
		const prefix = prefixes[index]!;
		const prefixCell = prefix + " ".repeat(Math.max(0, prefixBudget - visibleWidth(prefix)));
		if (!p.suffix) return prefixCell + " ".repeat(maxSuffixWidth + gap);
		const suffixPad = " ".repeat(maxSuffixWidth - visibleWidth(p.suffix));
		return `${prefixCell} ${suffixPad}${uiTheme.fg("dim", p.suffix)}`;
	});
}

function padColumn(text: string, width: number): string {
	const visible = visibleWidth(text);
	if (visible >= width) return text;
	return `${text}${padding(width - visible)}`;
}

function resolveAggregateStatus(limits: UsageLimit[]): UsageLimit["status"] {
	const active = limits.filter(limit => limit.disabled !== true);
	const hasOk = active.some(limit => limit.status === "ok");
	const hasWarning = active.some(limit => limit.status === "warning");
	const hasExhausted = active.some(limit => limit.status === "exhausted");
	if (!hasOk && !hasWarning && !hasExhausted) return "unknown";
	if (hasOk) {
		return hasWarning || hasExhausted ? "warning" : "ok";
	}
	if (hasWarning) return "warning";
	return "exhausted";
}

/** Horizons that meter one quota pool from both ends. */
const SIBLING_USAGE_WINDOWS: Readonly<Record<string, string>> = { "5h": "7d", "7d": "5h" };

/**
 * The quota a window row meters, independent of the horizon in its title.
 * Providers name rows either by pool ("Gemini") or by window ("Claude 7 Day");
 * only the pool part can pair a 5-hour row with its weekly row.
 */
function usagePoolKey(label: string, windowLabel: string): string {
	const windowText = windowLabel.trim().toLowerCase();
	const title = label.trim();
	if (windowText.length === 0) return title;
	const lower = title.toLowerCase();
	if (lower.length !== title.length) return title;
	const index = lower.lastIndexOf(windowText);
	if (index < 0) return title;
	const stripped = (title.slice(0, index) + title.slice(index + windowText.length)).replace(/\s+/g, " ").trim();
	return stripped.length > 0 ? stripped : title;
}

function formatAggregateAmount(limits: UsageLimit[], notReportedCount = 0): string {
	const notReportedSuffix = notReportedCount > 0 ? ` · ${notReportedCount} not reported` : "";
	const disabledCount = limits.filter(limit => limit.disabled === true).length;
	const activeLimits = disabledCount > 0 ? limits.filter(limit => limit.disabled !== true) : limits;
	const disabledSuffix = disabledCount > 0 ? ` · ${disabledCount} disabled` : "";
	if (activeLimits.length === 0 && disabledCount > 0) {
		return `disabled${notReportedSuffix}`;
	}
	const fractions = activeLimits
		.map(limit => resolveFraction(limit))
		.filter((value): value is number => value !== undefined);
	if (fractions.length === activeLimits.length && fractions.length > 0) {
		const sum = fractions.reduce((total, value) => total + value, 0);
		const avgRemaining = Math.max(0, ((activeLimits.length - sum) / activeLimits.length) * 100);
		return `${formatNumber(avgRemaining)}% free${disabledSuffix}${notReportedSuffix}`;
	}

	const amounts = activeLimits
		.map(limit => limit.amount)
		.filter(amount => amount.used !== undefined && amount.limit !== undefined && amount.limit > 0);
	if (amounts.length === activeLimits.length && amounts.length > 0) {
		const totalUsed = amounts.reduce((sum, amount) => sum + (amount.used ?? 0), 0);
		const totalLimit = amounts.reduce((sum, amount) => sum + (amount.limit ?? 0), 0);
		const remainingPct = totalLimit > 0 ? Math.max(0, 100 - (totalUsed / totalLimit) * 100) : 0;
		return `${formatNumber(remainingPct)}% free${disabledSuffix}${notReportedSuffix}`;
	}

	return `${limits.length + notReportedCount} accts`;
}

/**
 * Reset line for one window. Renders a range when the accounts in the window
 * reset at materially different times, and pins the earliest reset to an
 * absolute local time so "when do I get my quota back" is answerable without
 * doing date arithmetic in your head.
 */
function resolveResetRange(limits: UsageLimit[], nowMs: number): string | null {
	const absolute = limits
		.map(limit => limit.window?.resetsAt)
		.filter((value): value is number => value !== undefined && Number.isFinite(value) && value > nowMs);
	if (absolute.length === 0) return null;
	const earliest = Math.min(...absolute);
	const latest = Math.max(...absolute);
	const at = formatResetAt(earliest, nowMs);
	if (latest - earliest > 60_000) {
		return `resets in ${formatResetCountdown(earliest - nowMs)}–${formatResetCountdown(latest - nowMs)} (first ${at})`;
	}
	return `resets in ${formatResetCountdown(earliest - nowMs)} (${at})`;
}

function resolveStatusIcon(status: UsageLimit["status"], uiTheme: typeof theme): string {
	if (status === "exhausted") return uiTheme.fg("error", uiTheme.status.error);
	if (status === "warning") return uiTheme.fg("warning", uiTheme.status.warning);
	if (status === "ok") return uiTheme.fg("success", uiTheme.status.success);
	return uiTheme.fg("dim", uiTheme.status.pending);
}

function resolveStatusColor(status: UsageLimit["status"]): "success" | "warning" | "error" | "dim" {
	if (status === "exhausted") return "error";
	if (status === "warning") return "warning";
	if (status === "ok") return "success";
	return "dim";
}

function renderUsageBar(limit: UsageLimit, uiTheme: typeof theme, barWidth: number): string {
	if (limit.disabled === true) {
		return uiTheme.fg("dim", "·".repeat(barWidth));
	}
	const fraction = resolveFraction(limit);
	if (fraction === undefined) {
		return uiTheme.fg("dim", "·".repeat(barWidth));
	}
	const clamped = Math.min(Math.max(fraction, 0), 1);
	const exact = clamped * barWidth;
	const fullCells = Math.floor(exact);
	const remainder = exact - fullCells;
	let partial = "";
	if (remainder >= 2 / 3) partial = "▓";
	else if (remainder >= 1 / 3) partial = "▒";
	const leading = "█".repeat(fullCells) + partial;
	const empty = "░".repeat(Math.max(0, barWidth - fullCells - (partial ? 1 : 0)));
	const color = resolveStatusColor(limit.status);
	return `${uiTheme.fg(color, leading)}${uiTheme.fg("dim", empty)}`;
}

/**
 * Pick a per-column width so n bars + a trailing amount string fit in `available` columns.
 * Falls back to the minimum when the terminal is too narrow rather than wrapping.
 */
function resolveColumnWidth(count: number, available: number, trailing: number): number {
	if (count <= 0) return BAR_WIDTH_MAX;
	const indent = 2;
	const gaps = count - 1;
	const spaceForBars = available - indent - gaps - (trailing > 0 ? trailing + 1 : 0);
	const ideal = Math.floor(spaceForBars / count);
	const min = BAR_WIDTH_MIN;
	const max = BAR_WIDTH_MAX;
	if (ideal < min) return min;
	if (ideal > max) return max;
	return ideal;
}

/** One `/usage` row: every account that reports one quota pool at one horizon. */
interface UsageLimitGroup {
	label: string;
	poolKey: string;
	windowId: string;
	windowLabel: string;
	limits: UsageLimit[];
	reports: UsageReport[];
}

/** Panel lines for accounts the provider refuses usage data for. */
export function renderUsageDeniedAccounts(accounts: UsageDeniedAccount[], uiTheme: typeof theme): string[] {
	if (accounts.length === 0) return [];
	return [
		"",
		uiTheme.bold(uiTheme.fg("error", "Usage access denied (HTTP 403)")),
		...accounts.map(account => `  ${formatProviderName(account.provider)}: ${account.label}`),
	];
}

export function renderUsageReports(
	reports: UsageReport[],
	uiTheme: typeof theme,
	nowMs: number,
	availableWidth: number,
): string {
	const lines: string[] = [];
	const latestFetchedAt = Math.max(...reports.map(report => report.fetchedAt ?? 0));
	const headerSuffix = latestFetchedAt ? ` (${formatDuration(nowMs - latestFetchedAt)} ago)` : "";
	lines.push(uiTheme.bold(uiTheme.fg("accent", `Usage${headerSuffix}`)));
	const grouped = new Map<string, UsageReport[]>();
	for (const report of reports) {
		const list = grouped.get(report.provider) ?? [];
		list.push(report);
		grouped.set(report.provider, list);
	}
	const providerEntries = Array.from(grouped.entries())
		.map(([provider, providerReports]) => ({
			provider,
			providerReports,
			totalUsage: resolveProviderUsageTotal(providerReports),
		}))
		.sort((a, b) => {
			if (a.totalUsage !== b.totalUsage) return a.totalUsage - b.totalUsage;
			return a.provider.localeCompare(b.provider);
		});

	for (const { provider, providerReports } of providerEntries) {
		lines.push("");
		const providerName = formatProviderName(provider);
		const reportIndexes = new Map(providerReports.map((report, index) => [report, index]));

		const displayLimits = new Map<UsageReport, UsageLimit[]>();
		const reportedWindows = new Map<UsageReport, Set<string>>();
		for (const report of providerReports) {
			const limits = collapseUsageLimitsForDisplay(report.limits);
			displayLimits.set(report, limits);
			const windows = new Set<string>();
			for (const limit of limits) {
				const windowId = limit.window?.id ?? limit.scope.windowId ?? "default";
				const windowLabel = limit.window?.label ?? windowId;
				windows.add(`${usagePoolKey(formatLimitTitle(limit), windowLabel)}|${windowId}`);
			}
			reportedWindows.set(report, windows);
		}

		const limitGroups = new Map<string, UsageLimitGroup>();
		for (const report of providerReports) {
			for (const limit of displayLimits.get(report) ?? []) {
				const windowId = limit.window?.id ?? limit.scope.windowId ?? "default";
				const key = `${formatLimitTitle(limit)}|${windowId}`;
				const windowLabel = limit.window?.label ?? windowId;
				const title = formatLimitTitle(limit);
				const entry = limitGroups.get(key) ?? {
					label: title,
					poolKey: usagePoolKey(title, windowLabel),
					windowId,
					windowLabel,
					limits: [],
					reports: [],
				};
				entry.limits.push(limit);
				entry.reports.push(report);
				limitGroups.set(key, entry);
			}
		}

		// A report that only surfaces one window of a pool — Antigravity's
		// `fetchAvailableModels` returns just the active bottleneck window —
		// would otherwise vanish from the sibling row, leaving only the accounts
		// that happen to be exhausted and reading as "everyone is out". Keep the
		// column and mark it unreported so the row stays honest.
		const notReportedLimits = new Set<UsageLimit>();
		for (const group of limitGroups.values()) {
			const siblingWindowId = SIBLING_USAGE_WINDOWS[group.windowId];
			if (!siblingWindowId) continue;
			const siblingKey = `${group.poolKey}|${siblingWindowId}`;
			for (const report of providerReports) {
				const reported = reportedWindows.get(report);
				if (!reported || reported.has(`${group.poolKey}|${group.windowId}`)) continue;
				if (!reported.has(siblingKey)) continue;
				const limit: UsageLimit = {
					id: `not-reported:${group.poolKey}:${group.windowId}:${reportIndexes.get(report) ?? 0}`,
					label: group.label,
					scope: { provider, windowId: group.windowId },
					amount: { unit: "percent" },
					status: "unknown",
				};
				notReportedLimits.add(limit);
				group.limits.push(limit);
				group.reports.push(report);
			}
		}

		lines.push(uiTheme.bold(uiTheme.fg("accent", providerName)));

		// Stable account column order shared across every window group, so each
		// account keeps the same column in the 5h / 7d / ... rows. Rank accounts
		// by total usage across their windows (a per-account value identical for
		// every group), tie-broken by label for determinism.
		const rankedAccounts = providerReports
			.map(report => {
				const [firstLimit] = report.limits;
				const reportIndex = reportIndexes.get(report) ?? 0;
				return {
					report,
					total: collapseUsageLimitsForDisplay(report.limits).reduce(
						(sum, limit) => sum + (resolveFraction(limit) ?? 0),
						0,
					),
					label: firstLimit
						? formatAccountLabel(firstLimit, report, reportIndex)
						: formatUnlimitedReportLabel(report, reportIndex),
				};
			})
			.sort((a, b) => (a.total !== b.total ? b.total - a.total : a.label.localeCompare(b.label)));
		const accountRank = new Map<UsageReport, number>();
		rankedAccounts.forEach((entry, rank) => {
			accountRank.set(entry.report, rank);
		});

		const orderedGroups = Array.from(limitGroups.values());
		const labelOrder = new Map<string, number>();
		for (const group of orderedGroups) {
			if (!labelOrder.has(group.label)) labelOrder.set(group.label, labelOrder.size);
		}
		const windowOrder = (windowLabel: string): number => {
			const lower = windowLabel.toLowerCase();
			if (lower.includes("5 hour") || lower === "5h") return 0;
			if (lower.includes("7 day") || lower.includes("weekly") || lower === "7d") return 1;
			return 2;
		};
		orderedGroups.sort((a, b) => {
			const labelDiff = (labelOrder.get(a.label) ?? 0) - (labelOrder.get(b.label) ?? 0);
			if (labelDiff !== 0) return labelDiff;
			return windowOrder(a.windowLabel) - windowOrder(b.windowLabel);
		});
		const renderableGroups = orderedGroups.map(group => {
			const entries = group.limits.map((limit, index) => ({
				limit,
				report: group.reports[index],
				index,
			}));
			entries.sort((a, b) => {
				const aRank = accountRank.get(a.report) ?? Number.MAX_SAFE_INTEGER;
				const bRank = accountRank.get(b.report) ?? Number.MAX_SAFE_INTEGER;
				if (aRank !== bRank) return aRank - bRank;
				return a.index - b.index;
			});
			const sortedLimits = entries.map(entry => entry.limit);
			const sortedReports = entries.map(entry => entry.report);
			const knownLimits = sortedLimits.filter(limit => !notReportedLimits.has(limit));
			return {
				group,
				sortedLimits,
				sortedReports,
				knownLimits,
				notReportedCount: sortedLimits.length - knownLimits.length,
				amountText: formatAggregateAmount(knownLimits, sortedLimits.length - knownLimits.length),
			};
		});

		const sectionCount = renderableGroups.reduce((max, g) => Math.max(max, g.sortedLimits.length), 0);
		const sectionTrailing = renderableGroups.reduce((max, g) => Math.max(max, visibleWidth(g.amountText)), 0);
		const sectionColumnWidth = resolveColumnWidth(sectionCount, availableWidth, sectionTrailing);

		for (const {
			group,
			sortedLimits,
			sortedReports,
			knownLimits,
			notReportedCount,
			amountText,
		} of renderableGroups) {
			const reportedStatus = resolveAggregateStatus(knownLimits);
			// An unreported window is missing data, not proof of exhaustion.
			const status = reportedStatus === "exhausted" && notReportedCount > 0 ? "warning" : reportedStatus;
			const statusIcon = resolveStatusIcon(status, uiTheme);

			const windowSuffix = formatWindowSuffix(group.label, group.windowLabel, uiTheme);
			lines.push(`${statusIcon} ${uiTheme.bold(group.label)} ${windowSuffix}`.trim());
			const accountLabels = formatAccountHeaderRow(
				sortedLimits,
				sortedReports,
				reportIndexes,
				nowMs,
				sectionColumnWidth,
				uiTheme,
			);
			lines.push(`  ${accountLabels.join(" ")}`.trimEnd());
			const bars = sortedLimits.map(limit =>
				padColumn(renderUsageBar(limit, uiTheme, sectionColumnWidth), sectionColumnWidth),
			);
			lines.push(`  ${bars.join(" ")} ${amountText}`.trimEnd());
			const resetText = resolveResetRange(sortedLimits, nowMs);
			if (resetText) {
				lines.push(`  ${uiTheme.fg("dim", resetText)}`.trimEnd());
			}
			const notes = sortedLimits.flatMap(limit => limit.notes ?? []);
			if (notes.length > 0) {
				lines.push(`  ${uiTheme.fg("dim", notes.join(" • "))}`.trimEnd());
			}
		}

		// Render accounts with no rate limits (e.g. business/enterprise plans).
		const unlimitedReports = providerReports.filter(report => report.limits.length === 0);
		for (const report of unlimitedReports) {
			const label = formatUnlimitedReportLabel(report, reportIndexes.get(report) ?? 0);
			const tier = report.metadata?.planType as string | undefined;
			const tierSuffix = tier ? ` ${uiTheme.fg("dim", `(${tier})`)}` : "";
			lines.push(
				`${uiTheme.fg("success", uiTheme.status.success)} ${label}${tierSuffix} ${uiTheme.fg("dim", "-- no limits")}`,
			);
		}
		// No per-provider footer; global header shows last check.
	}

	return lines.join("\n");
}
