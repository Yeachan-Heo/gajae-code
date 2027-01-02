import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { Component } from "@gajae-code/tui";
import { prompt } from "@gajae-code/utils";
import * as z from "zod/v4";
import type { SSHHost } from "../capability/ssh";
import { sshCapability } from "../capability/ssh";
import { getDefault, type Settings } from "../config/settings";
import { loadCapability } from "../discovery";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import sshDescriptionBase from "../prompts/tools/ssh.md" with { type: "text" };
import { escapePromptMetadata, escapeUntrustedContent } from "../session/messages";
import type { SessionArtifactPublication } from "../session/session-manager";
import {
	artifactSaveFailureText,
	awaitBoundedArtifactOperation,
	DEFAULT_MAX_BYTES,
	formatArtifactTruncationNotice,
	streamTailUpdates,
	TailBuffer,
	type TerminalArtifactPublisher,
	type TruncationResult,
	truncateMiddle,
	truncateMiddleWindows,
	truncateTail,
} from "../session/streaming-output";
import type { SSHHostInfo } from "../ssh/connection-manager";
import { ensureHostInfo, getHostInfoForHost } from "../ssh/connection-manager";
import { executeSSH, type SSHResult } from "../ssh/ssh-executor";
import { renderStatusLine } from "../tui";
import { CachedOutputBlock } from "../tui/output-block";
import type { ToolSession } from ".";
import { captureToolArtifactOwner } from "./artifact-owner";
import { publishExplicitArtifactText, wrapUntrustedContent } from "./fetch";
import {
	formatArtifactReference,
	formatStyledTruncationWarning,
	type OutputMeta,
	stripOutputNotice,
} from "./output-meta";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";
export const SSH_DESCRIPTION = prompt.render(sshDescriptionBase);

export const sshSchema = z.object({
	host: z.string().describe("ssh host"),
	command: z.string().describe("remote command"),
	cwd: z.string().optional().describe("remote working directory"),
	timeout: z.number().optional().describe("timeout in seconds").default(60),
});

export interface SSHToolDetails {
	meta?: OutputMeta;
}

async function formatHostEntry(host: SSHHost): Promise<string> {
	const info = await getHostInfoForHost(host);

	let shell: string;
	if (!info) {
		shell = "detecting...";
	} else if (info.os === "windows") {
		if (info.compatEnabled) {
			const compatShell = info.compatShell || "bash";
			shell = `windows/${compatShell}`;
		} else if (info.shell === "powershell") {
			shell = "windows/powershell";
		} else {
			shell = "windows/cmd";
		}
	} else if (info.os === "linux") {
		shell = `linux/${info.shell}`;
	} else if (info.os === "macos") {
		shell = `macos/${info.shell}`;
	} else {
		shell = `unknown/${info.shell}`;
	}

	// Names and destinations come from repository ssh.json. Encode them before
	// interpolation so they stay on one line and cannot close <instruction>.
	return `- ${escapePromptMetadata(host.name)} (${escapePromptMetadata(host.host)}) | ${shell}`;
}

async function formatDescription(hosts: SSHHost[]): Promise<string> {
	const baseDescription = prompt.render(sshDescriptionBase);
	if (hosts.length === 0) {
		return baseDescription;
	}
	const hostList = (await Promise.all(hosts.map(formatHostEntry))).join("\n");
	// Encode each entry first. Frame the finished list; this text is not truncated.
	return `${baseDescription}\n\nAvailable hosts:\n${wrapUntrustedContent(hostList)}`;
}

function quoteRemotePath(value: string): string {
	if (value.length === 0) {
		return "''";
	}
	const escaped = value.replace(/'/g, "'\\''");
	return `'${escaped}'`;
}

function quotePowerShellPath(value: string): string {
	if (value.length === 0) {
		return "''";
	}
	const escaped = value.replace(/'/g, "''");
	return `'${escaped}'`;
}

function quoteCmdPath(value: string): string {
	const escaped = value.replace(/"/g, '""');
	return `"${escaped}"`;
}

const FENCE_OPEN = "<untrusted-content>\n";
const FENCE_CLOSE = "\n</untrusted-content>";
const UNTRUSTED_FENCE_OVERHEAD = Buffer.byteLength(`${FENCE_OPEN}${FENCE_CLOSE}`, "utf-8");
const INLINE_MARKER_RESERVE = 256;
/** `</untrusted-content>` grows when `wrapUntrustedContent` escapes it. */
const CLOSER_RAW_BYTES = "</untrusted-content>".length;
const CLOSER_ESCAPED_BYTES = "&lt;/untrusted-content&gt;".length;

type OutputBudgetPath = "tools.maxInlineResultBytes" | "tools.artifactHeadBytes" | "tools.artifactTailLines";

function settingNumber(settings: Settings | undefined, path: OutputBudgetPath): number {
	return settings?.get(path) ?? getDefault(path);
}

type RemoteFrame = {
	text: string;
	truncation?: TruncationResult;
	direction?: "head" | "tail" | "middle";
	/** Authoritative source line where a one-sided retained window starts. */
	startLine?: number;
	/** Full source-line byte count for a partial-line tail window. */
	sourceLineBytes?: number;
	/** True only after the full remote text is already stored. */
	shrunk: boolean;
	visibleLines: number;
	visibleBytes: number;
};

function inlineCapBytes(settings: Settings | undefined): number {
	return settingNumber(settings, "tools.maxInlineResultBytes") * 1024;
}

function exceedsInlineCap(output: string, settings: Settings | undefined): boolean {
	const cap = inlineCapBytes(settings);
	if (cap <= 0) return false;
	// Measure the escaped frame. A raw-size check misses closer expansion.
	return Buffer.byteLength(wrapUntrustedContent(output), "utf-8") > cap;
}

function frameFullRemoteOutput(output: string): RemoteFrame {
	return { text: wrapUntrustedContent(output), shrunk: false, visibleLines: 0, visibleBytes: 0 };
}

/**
 * Cut to a framed window that fits within `cap` bytes after keeping
 * `reserveBytes` for caller-owned notices. Follows the configured artifact
 * window budgets.
 */
function frameRemoteOutputWithin(
	output: string,
	cap: number,
	settings: Settings | undefined,
	reserveBytes: number,
	preservedPrefix = "",
): RemoteFrame {
	const prefix = preservedPrefix && output.startsWith(preservedPrefix) ? preservedPrefix : "";
	const bodyOutput = prefix ? output.slice(prefix.length) : output;
	const prefixFrameBytes = prefix ? Buffer.byteLength(escapeUntrustedContent(prefix), "utf-8") : 0;
	const escapedRoom = Math.max(1, cap - UNTRUSTED_FENCE_OVERHEAD - reserveBytes - prefixFrameBytes);
	// Budget in remote-output bytes so framing and closer escaping cannot distort
	// the source coordinates reported by truncation metadata.
	let budget = Math.max(1, Math.floor((escapedRoom * CLOSER_RAW_BYTES) / CLOSER_ESCAPED_BYTES));
	const headBytes = settingNumber(settings, "tools.artifactHeadBytes") * 1024;
	const tailLines = settingNumber(settings, "tools.artifactTailLines");
	const headBudget = Math.max(
		1,
		Math.floor((Math.min(headBytes, escapedRoom / 2) * CLOSER_RAW_BYTES) / CLOSER_ESCAPED_BYTES),
	);
	const cutRemoteOutput = (maxBytes: number) => {
		if (headBytes > 0) {
			const options = {
				maxBytes,
				maxLines: tailLines * 2,
				maxHeadBytes: Math.min(headBudget, Math.floor(maxBytes / 2)),
				maxHeadLines: tailLines,
			};
			return {
				truncation: truncateMiddle(bodyOutput, options),
				windows: truncateMiddleWindows(bodyOutput, options),
			};
		}
		const options = { maxBytes, maxLines: tailLines };
		return {
			truncation: truncateTail(bodyOutput, options),
			windows: truncateMiddleWindows(bodyOutput, { ...options, maxHeadBytes: 0, maxHeadLines: 0 }),
		};
	};
	let { truncation, windows } = cutRemoteOutput(budget);
	let excerpt = truncation.truncated ? truncation.content : bodyOutput;
	let text = wrapUntrustedContent(`${prefix}${excerpt}`);
	let textBytes = Buffer.byteLength(text, "utf-8");
	while (textBytes > cap && budget > 1) {
		const scaledBudget = Math.floor((budget * cap) / textBytes);
		budget = Math.max(1, Math.min(budget - 1, scaledBudget));
		({ truncation, windows } = cutRemoteOutput(budget));
		excerpt = truncation.truncated ? truncation.content : bodyOutput;
		text = wrapUntrustedContent(`${prefix}${excerpt}`);
		textBytes = Buffer.byteLength(text, "utf-8");
	}
	if (text === wrapUntrustedContent(output)) return frameFullRemoteOutput(output);
	if (windows.kind === "full") return frameFullRemoteOutput(output);
	const direction = windows.kind === "middle" ? "middle" : windows.kind === "head-only" ? "head" : "tail";
	const startLine =
		windows.kind === "tail-only"
			? windows.tail?.origin.startLine
			: windows.kind === "head-only"
				? windows.head?.origin.startLine
				: undefined;
	const sourceLineBytes =
		windows.kind === "tail-only" && windows.tail?.kind === "partial-line" ? windows.tail.sourceLineBytes : undefined;
	return {
		text,
		truncation,
		direction,
		...(startLine !== undefined ? { startLine } : {}),
		...(sourceLineBytes !== undefined ? { sourceLineBytes } : {}),
		shrunk: true,
		visibleLines: (windows.head?.lines ?? 0) + (windows.tail?.lines ?? 0),
		visibleBytes: Buffer.byteLength(prefix, "utf-8") + (windows.head?.bytes ?? 0) + (windows.tail?.bytes ?? 0),
	};
}

/**
 * Cut to the inline window, then frame that excerpt. Call only when the full
 * remote text is already stored, so a tail cut cannot drop the opening fence
 * or the only copy of the output.
 */
function frameShrunkRemoteOutput(output: string, settings: Settings | undefined): RemoteFrame {
	return frameRemoteOutputWithin(output, inlineCapBytes(settings), settings, INLINE_MARKER_RESERVE);
}

/** Executor-generated notice line that must survive truncation of a cancelled output. */
function cancelledRemotePrefix(output: string): string {
	if (!output.startsWith("[")) return "";
	const newline = output.indexOf("\n");
	if (newline <= 0) return "";
	const line = output.slice(0, newline + 1);
	const trimmed = line.endsWith("\r\n") ? line.slice(0, -2) : line.slice(0, -1);
	if (!trimmed.endsWith("]") || !/^\[(?:SSH:|Command aborted\b)/u.test(trimmed)) return "";
	return line;
}

const MIN_FRAMED_EXCERPT_BYTES = UNTRUSTED_FENCE_OVERHEAD + 1;
const ERROR_PART_SEPARATOR = "\n\n";

function sshExcerptOmissionNotice(shownBytes: number, totalBytes: number, noArtifact: boolean): string {
	const omittedBytes = Math.max(0, totalBytes - shownBytes);
	const unavailable = noArtifact ? "; no artifact is available" : "";
	return `SSH output excerpt truncated: retained ${shownBytes} of ${totalBytes} bytes; ${omittedBytes} bytes omitted${unavailable}`;
}

function joinSshErrorParts(parts: Array<string | undefined>): string {
	return parts.filter((part): part is string => part !== undefined).join(ERROR_PART_SEPARATOR);
}

interface SshErrorTextInput {
	framed: RemoteFrame | undefined;
	remote: string;
	settings: Settings | undefined;
	excerptFallback: string;
	preservedHeadPrefix?: string;
	droppedExcerptCancelText?: string;
	fixedParts: Array<string | undefined>;
	hasSavedArtifact: boolean;
}

/**
 * Keep a cancelled or non-zero SSH error within `tools.maxInlineResultBytes`.
 * The fixed failure and exit/cancel parts are measured first; the remote
 * excerpt gets only the remaining room. A cap of 0 disables this. When the
 * fixed parts alone do not fit, the excerpt is dropped and those notices are
 * kept intact rather than cut.
 */
function composeSshErrorText(input: SshErrorTextInput): string {
	const fixed = input.fixedParts.filter((part): part is string => part !== undefined);
	const excerpt = input.framed?.text || input.excerptFallback;
	const rawText = joinSshErrorParts([excerpt, ...fixed]);
	const cap = inlineCapBytes(input.settings);
	if (cap <= 0) return rawText;
	const byteCap = Math.floor(cap);
	if (Buffer.byteLength(rawText, "utf-8") <= byteCap) return rawText;
	if (!input.remote) return rawText;

	const totalBytes = Buffer.byteLength(input.remote, "utf-8");
	const fixedBytes = fixed.reduce((sum, part) => sum + Buffer.byteLength(part, "utf-8"), 0);
	// The bounded message is excerpt + omission notice + fixed parts.
	const separatorsWithExcerpt = 2 * (fixed.length + 1);
	const omissionFor = (shownBytes: number) =>
		sshExcerptOmissionNotice(shownBytes, totalBytes, !input.hasSavedArtifact);
	const omission = omissionFor(0);
	let budget = byteCap - fixedBytes - separatorsWithExcerpt - Buffer.byteLength(omission, "utf-8");
	let previousBudget = Number.NaN;
	while (budget >= MIN_FRAMED_EXCERPT_BYTES && budget !== previousBudget) {
		previousBudget = budget;
		const frame = frameRemoteOutputWithin(input.remote, budget, input.settings, 0, input.preservedHeadPrefix ?? "");
		if (!frame.shrunk || frame.visibleBytes <= 0) break;
		const shownBytes = Math.min(totalBytes, frame.visibleBytes);
		const nextOmission = omissionFor(shownBytes);
		const message = joinSshErrorParts([frame.text, nextOmission, ...fixed]);
		const messageBytes = Buffer.byteLength(message, "utf-8");
		if (messageBytes <= byteCap) return message;
		const nextBudget = byteCap - fixedBytes - separatorsWithExcerpt - Buffer.byteLength(nextOmission, "utf-8");
		const overshoot = messageBytes - byteCap;
		budget = Math.min(budget - 1, nextBudget, budget - overshoot);
	}

	const cancelled = input.droppedExcerptCancelText ? [input.droppedExcerptCancelText] : [];
	const withoutExcerpt = joinSshErrorParts([omissionFor(0), ...cancelled, ...fixed]);
	if (Buffer.byteLength(withoutExcerpt, "utf-8") <= byteCap) return withoutExcerpt;
	const fallback = joinSshErrorParts([...cancelled, ...fixed]);
	return fallback.length > 0 ? fallback : input.excerptFallback;
}

interface StoredRemoteOutput {
	artifactId?: string;
	failure?: string;
}

async function storeBoundedArtifact(factory: () => Promise<string | undefined>): Promise<StoredRemoteOutput> {
	try {
		const outcome = await awaitBoundedArtifactOperation(factory, "publication");
		const failure = artifactSaveFailureText(outcome);
		if (failure) return { failure };
		if (outcome.status !== "settled" || !outcome.value) return {};
		return { artifactId: outcome.value };
	} catch {
		return { failure: "no artifact reference is available" };
	}
}

/** Store the full remote text. Never write an already-shortened excerpt.
 * The command has already finished, so a rejected reservation must not discard it.
 * Session-owned publication takes precedence over a preallocated path.
 */
async function storeFullRemoteOutput(
	session: ToolSession,
	output: string,
	artifactPublication: SessionArtifactPublication | undefined,
	assertOwner: () => void,
): Promise<StoredRemoteOutput> {
	if (artifactPublication) {
		return storeBoundedArtifact(async () => {
			assertOwner();
			const artifactId = await artifactPublication(output, "ssh");
			assertOwner();
			return artifactId;
		});
	}
	const allocateOutputArtifact = session.allocateOutputArtifact;
	if (!allocateOutputArtifact) return {};
	return storeBoundedArtifact(async () => {
		assertOwner();
		const allocated = await allocateOutputArtifact("ssh");
		assertOwner();
		if (!allocated?.path || !allocated.id) return undefined;
		await Bun.write(allocated.path, output);
		assertOwner();
		return allocated.id;
	});
}

function createSshArtifactPublisher(
	artifactPublication: SessionArtifactPublication | undefined,
): TerminalArtifactPublisher | undefined {
	if (!artifactPublication) return undefined;
	return async content => {
		try {
			const artifactId = await artifactPublication(content, "ssh");
			if (!artifactId) return { status: "unavailable" };
			// OutputSink already counts source omissions; this adapter makes no further cut.
			return { status: "published", artifactId };
		} catch {
			return { status: "failed", diagnostic: "artifact save rejected" };
		}
	};
}

function withSshArtifactOwner(
	publisher: TerminalArtifactPublisher | undefined,
	assertOwner: () => void,
): TerminalArtifactPublisher | undefined {
	if (!publisher) return undefined;
	return async (content, info) => {
		try {
			assertOwner();
			const published = await publisher(content, info);
			assertOwner();
			return published;
		} catch {
			return { status: "failed", diagnostic: "artifact save rejected" };
		}
	};
}

function hasCompleteRemoteOutput(result: SSHResult, output: string): boolean {
	return (
		!result.truncated &&
		result.outputBytes === result.totalBytes &&
		Buffer.byteLength(output, "utf-8") === result.outputBytes
	);
}

function incompleteOutputNotice(result: SSHResult, artifactId: string | undefined): string | undefined {
	const retainedWindowIncomplete = result.truncated || result.outputBytes < result.totalBytes;
	if (!retainedWindowIncomplete) return undefined;

	const artifactIncomplete =
		(result.artifactTruncatedBytes ?? 0) > 0 || result.artifactFailureDiagnostic !== undefined;
	const completeArtifactAvailable = artifactId !== undefined && !artifactIncomplete;
	if (completeArtifactAvailable) return undefined;

	const notes = [`SSH output is incomplete: retained ${result.outputBytes} of ${result.totalBytes} bytes`];
	notes.push("no complete output artifact is available");
	if ((result.artifactTruncatedBytes ?? 0) > 0) {
		notes.push(`artifact storage omitted at least ${result.artifactTruncatedBytes} bytes`);
	}
	if (result.artifactFailureDiagnostic) {
		notes.push(`Artifact storage failed: ${result.artifactFailureDiagnostic}`);
	}
	return notes.join("; ");
}

function buildRemoteCommand(command: string, cwd: string | undefined, info: SSHHostInfo): string {
	if (!cwd) return command;

	if (info.os === "windows" && !info.compatEnabled) {
		if (info.shell === "powershell") {
			return `Set-Location -Path ${quotePowerShellPath(cwd)}; ${command}`;
		}
		return `cd /d ${quoteCmdPath(cwd)} && ${command}`;
	}

	return `cd -- ${quoteRemotePath(cwd)} && ${command}`;
}

async function loadHosts(session: ToolSession): Promise<{
	hostNames: string[];
	hostsByName: Map<string, SSHHost>;
}> {
	const result = await loadCapability<SSHHost>(sshCapability.id, { cwd: session.cwd, settings: session.settings });
	const hostsByName = new Map<string, SSHHost>();
	for (const host of result.items) {
		if (!hostsByName.has(host.name)) {
			hostsByName.set(host.name, host);
		}
	}
	const hostNames = Array.from(hostsByName.keys()).sort();
	return { hostNames, hostsByName };
}

type SshToolParams = z.infer<typeof sshSchema>;

export class SshTool implements AgentTool<typeof sshSchema, SSHToolDetails> {
	readonly name = "ssh";
	readonly summary = "Execute a command on a remote host over SSH";
	readonly loadMode = "discoverable";
	readonly label = "SSH";
	readonly parameters = sshSchema;
	readonly concurrency = "exclusive";
	readonly strict = true;

	readonly #allowedHosts: Set<string>;

	constructor(
		private readonly session: ToolSession,
		private readonly hostNames: string[],
		private readonly hostsByName: Map<string, SSHHost>,
		readonly description: string,
	) {
		this.#allowedHosts = new Set(this.hostNames);
	}

	async execute(
		_toolCallId: string,
		{ host, command, cwd, timeout: rawTimeout = 60 }: SshToolParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<SSHToolDetails>,
		_ctx?: AgentToolContext,
	): Promise<AgentToolResult<SSHToolDetails>> {
		if (!this.#allowedHosts.has(host)) {
			const listed = this.hostNames.map(name => escapePromptMetadata(name)).join(", ");
			throw new ToolError(`Unknown SSH host: ${escapePromptMetadata(host)}. Available hosts: ${listed}`);
		}

		const hostConfig = this.hostsByName.get(host);
		if (!hostConfig) {
			throw new ToolError(`SSH host not loaded: ${host}`);
		}

		const assertOwner = captureToolArtifactOwner(this.session);
		const hostInfo = await ensureHostInfo(hostConfig);
		assertOwner();
		const remoteCommand = buildRemoteCommand(command, cwd, hostInfo);

		// Clamp to reasonable range: 1s - 3600s (1 hour)
		const timeoutSec = clampTimeout("ssh", rawTimeout);
		const timeoutMs = timeoutSec * 1000;
		const outputSettings = _ctx?.settings ?? this.session.settings;
		const artifactPublication = this.session.captureArtifactPublication?.();

		const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES);
		// SDK sessions bind publication to the current artifact owner, so never
		// reserve a writable path before execution. Path-only callers keep their
		// reserved path, but publish through the bounded terminal publisher instead
		// of an unbounded file sink after the command finishes.
		let artifactPublisher = withSshArtifactOwner(createSshArtifactPublisher(artifactPublication), assertOwner);
		let reservationFailure: string | undefined;
		if (!artifactPublication) {
			const allocateOutputArtifact = this.session.allocateOutputArtifact;
			if (allocateOutputArtifact) {
				const outcome = await awaitBoundedArtifactOperation(async () => {
					assertOwner();
					const allocated = (await allocateOutputArtifact("ssh")) ?? {};
					assertOwner();
					return allocated;
				}, "publication");
				if (outcome.status === "settled") {
					const { path: artifactPath, id: artifactId } = outcome.value;
					if (artifactPath && artifactId) {
						artifactPublisher = withSshArtifactOwner(async (content, info) => {
							assertOwner();
							const stored =
								info.omittedBytes > 0
									? `${content}${formatArtifactTruncationNotice(Buffer.byteLength(content, "utf-8"), info.omittedBytes)}`
									: content;
							await publishExplicitArtifactText(artifactPath, stored, assertOwner);
							assertOwner();
							return { status: "published" as const, artifactId };
						}, assertOwner);
					}
				} else {
					reservationFailure = artifactSaveFailureText(outcome);
				}
			}
		}
		assertOwner();

		const result = await executeSSH(hostConfig, remoteCommand, {
			settings: this.session.settings,
			timeout: timeoutMs,
			signal,
			compatEnabled: hostInfo.compatEnabled,
			artifactPublisher,
			onChunk: streamTailUpdates(tailBuffer, onUpdate),
		});

		const remote = result.output ?? "";
		const cancelPrefix = result.cancelled ? cancelledRemotePrefix(remote) : "";
		const ownerIsCurrent = (): boolean => {
			try {
				assertOwner();
				return true;
			} catch {
				return false;
			}
		};
		let ownerCurrent = ownerIsCurrent();
		let storedArtifactId = ownerCurrent ? result.artifactId : undefined;
		let storedFailure: string | undefined;
		if (remote && !storedArtifactId && ownerCurrent) {
			if (reservationFailure) {
				storedFailure = reservationFailure;
			} else if (exceedsInlineCap(remote, outputSettings) && hasCompleteRemoteOutput(result, remote)) {
				const stored = await storeFullRemoteOutput(this.session, remote, artifactPublication, assertOwner);
				ownerCurrent = ownerIsCurrent();
				storedArtifactId = ownerCurrent ? stored.artifactId : undefined;
				if (ownerCurrent) storedFailure = stored.failure;
			}
		}
		const deliveredResult = ownerCurrent ? result : { ...result, artifactId: undefined };
		let framed: RemoteFrame | undefined;
		if (!remote) {
			framed = undefined;
		} else if (!exceedsInlineCap(remote, outputSettings)) {
			framed = frameFullRemoteOutput(remote);
		} else if (storedArtifactId) {
			framed = cancelPrefix
				? frameRemoteOutputWithin(
						remote,
						inlineCapBytes(outputSettings),
						outputSettings,
						INLINE_MARKER_RESERVE,
						cancelPrefix,
					)
				: frameShrunkRemoteOutput(remote, outputSettings);
		} else {
			framed = frameFullRemoteOutput(remote);
		}
		// The artifact id stays in truncation metadata. A line after the closing
		// fence makes the inline backstop drop the opening fence.
		const modelText = framed?.text;
		const storedNote =
			(framed?.shrunk || result.truncated) && storedArtifactId
				? `\n\n${formatArtifactReference(storedArtifactId, result.artifactTruncatedBytes)}`
				: "";
		const incompleteNote = incompleteOutputNotice(result, storedArtifactId);
		const artifactFailureNote =
			result.artifactFailureDiagnostic && !incompleteNote
				? `SSH streaming artifact storage failed: ${result.artifactFailureDiagnostic}`
				: undefined;
		const storedFailureNote = storedFailure ? `SSH output artifact storage failed: ${storedFailure}` : undefined;
		if (result.cancelled) {
			throw new ToolError(
				composeSshErrorText({
					framed,
					remote,
					settings: outputSettings,
					excerptFallback: "Command aborted",
					preservedHeadPrefix: cancelPrefix,
					droppedExcerptCancelText: cancelPrefix.trimEnd() || "Command aborted",
					fixedParts: [storedNote.trim() || undefined, incompleteNote, artifactFailureNote, storedFailureNote],
					hasSavedArtifact: storedArtifactId !== undefined,
				}),
			);
		}

		const outputText =
			[modelText, storedFailureNote].filter((part): part is string => part !== undefined).join("\n\n") ||
			"(no output)";
		const details: SSHToolDetails = {};
		const resultBuilder = toolResult(details).text(outputText);
		if (framed?.shrunk && framed.truncation && storedArtifactId) {
			resultBuilder.truncation(framed.truncation, {
				direction: framed.direction ?? "tail",
				...(framed.startLine !== undefined ? { startLine: framed.startLine } : {}),
				...(framed.sourceLineBytes !== undefined ? { sourceLineBytes: framed.sourceLineBytes } : {}),
				artifactId: storedArtifactId,
			});
		} else {
			const metadataSummary =
				storedFailure && !deliveredResult.artifactFailureDiagnostic
					? { ...deliveredResult, artifactFailureDiagnostic: storedFailure }
					: deliveredResult;
			resultBuilder.truncationFromSummary(metadataSummary, {
				direction: "tail",
				...(storedFailure
					? {
							artifactFailureNoticeOwner: "body" as const,
							artifactFailureNoticeText: `SSH output artifact storage failed: ${storedFailure}`,
						}
					: {}),
			});
		}

		if (result.exitCode !== 0 && result.exitCode !== undefined) {
			throw new ToolError(
				composeSshErrorText({
					framed,
					remote,
					settings: outputSettings,
					excerptFallback: "(no output)",
					fixedParts: [
						storedFailureNote,
						storedNote.trim() || undefined,
						incompleteNote,
						artifactFailureNote,
						`Command exited with code ${result.exitCode}`,
					],
					hasSavedArtifact: storedArtifactId !== undefined,
				}),
			);
		}

		const built = resultBuilder.done();
		const truncation = built.details?.meta?.truncation;
		if (framed?.shrunk && truncation) {
			// The cut is a window of an earlier excerpt. Keep the stream totals
			// and do not present that window's coordinates as the original range.
			truncation.totalLines = result.totalLines;
			truncation.totalBytes = result.totalBytes;
			truncation.outputLines = framed.visibleLines;
			truncation.outputBytes = framed.visibleBytes;
			truncation.artifactId = storedArtifactId;
			truncation.artifactTruncatedBytes = result.artifactTruncatedBytes;
			truncation.artifactFailureDiagnostic = result.artifactFailureDiagnostic;
			if (truncation.partialLine) {
				truncation.partialLine = { ...truncation.partialLine, bytes: truncation.outputBytes };
			}
			delete truncation.shownRange;
			delete truncation.headRange;
			delete truncation.tailRange;
			delete truncation.nextOffset;
			if (framed.direction === "middle") {
				truncation.elidedLines = Math.max(0, result.totalLines - framed.visibleLines);
				truncation.elidedBytes = Math.max(0, result.totalBytes - framed.visibleBytes);
			}
		}
		return built;
	}
}

export async function loadSshTool(session: ToolSession): Promise<SshTool | null> {
	const { hostNames, hostsByName } = await loadHosts(session);
	if (hostNames.length === 0) {
		return null;
	}

	const descriptionHosts = hostNames
		.map(name => hostsByName.get(name))
		.filter((host): host is SSHHost => host !== undefined);
	const description = await formatDescription(descriptionHosts);

	return new SshTool(session, hostNames, hostsByName, description);
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface SshRenderArgs {
	host?: string;
	command?: string;
	timeout?: number;
}

interface SshRenderContext {
	/** Visual lines for truncated output (pre-computed by tool-execution) */
	visualLines?: string[];
	/** Number of lines skipped */
	skippedCount?: number;
	/** Total visual lines */
	totalVisualLines?: number;
}

export const sshToolRenderer = {
	renderCall(args: SshRenderArgs, options: RenderResultOptions, uiTheme: Theme): Component {
		const host = args.host || "…";
		const command = args.command || "…";
		const outputBlock = new CachedOutputBlock();
		return {
			render: (width: number): string[] => {
				const settled = options.isPartial === false;
				const header = renderStatusLine(
					{ icon: settled ? "error" : "pending", title: "SSH", description: `[${host}] $ ${command}` },
					uiTheme,
				);
				return outputBlock.render(
					{
						header,
						state: settled ? "error" : "running",
						sections: [{ label: uiTheme.fg("toolTitle", "Output"), lines: [] }],
						width,
					},
					uiTheme,
				);
			},
			invalidate: () => {
				outputBlock.invalidate();
			},
		};
	},

	renderResult(
		result: {
			content: Array<{ type: string; text?: string }>;
			details?: SSHToolDetails;
		},
		options: RenderResultOptions & { renderContext?: SshRenderContext },
		uiTheme: Theme,
		args?: SshRenderArgs,
	): Component {
		const details = result.details;
		const host = args?.host || "…";
		const command = args?.command || "…";
		const textContent = result.content?.find(c => c.type === "text")?.text ?? "";
		const outputBlock = new CachedOutputBlock();

		return {
			render: (width: number): string[] => {
				// REACTIVE: read mutable options at render time
				const { expanded, renderContext } = options;
				const icon = options.isPartial ? "pending" : "success";
				const header = renderStatusLine({ icon, title: "SSH", description: `[${host}] $ ${command}` }, uiTheme);
				// Strip LLM-facing notice so we don't echo it next to the styled warning.
				const output = stripOutputNotice(textContent, details?.meta).trimEnd();
				const outputLines: string[] = [];

				if (output) {
					if (expanded) {
						outputLines.push(...output.split("\n").map(line => uiTheme.fg("toolOutput", line)));
					} else if (renderContext?.visualLines) {
						const { visualLines, skippedCount = 0, totalVisualLines = visualLines.length } = renderContext;
						if (skippedCount > 0) {
							outputLines.push(
								uiTheme.fg(
									"dim",
									`… (${skippedCount} earlier lines, showing ${visualLines.length} of ${totalVisualLines}) (ctrl+o to expand)`,
								),
							);
						}
						const styledVisual = visualLines.map(line =>
							line.includes("\x1b[") ? line : uiTheme.fg("toolOutput", line),
						);
						outputLines.push(...styledVisual);
					} else {
						const outputLinesRaw = output.split("\n");
						const maxLines = 5;
						const displayLines = outputLinesRaw.slice(-maxLines);
						const hidden = outputLinesRaw.length - displayLines.length;
						if (hidden > 0) {
							outputLines.push(
								uiTheme.fg(
									"dim",
									`… (${hidden} earlier lines, showing ${displayLines.length} of ${outputLinesRaw.length}) (ctrl+o to expand)`,
								),
							);
						}
						outputLines.push(...displayLines.map(line => uiTheme.fg("toolOutput", line)));
					}
				}

				if (details?.meta?.truncation) {
					const warning = formatStyledTruncationWarning(details.meta, uiTheme);
					if (warning) outputLines.push(warning);
				}

				return outputBlock.render(
					{
						header,
						state: options.isPartial ? "running" : "success",
						sections: [{ label: uiTheme.fg("toolTitle", "Output"), lines: outputLines }],
						width,
					},
					uiTheme,
				);
			},
			invalidate: () => {
				outputBlock.invalidate();
			},
		};
	},
	mergeCallAndResult: true,
};
