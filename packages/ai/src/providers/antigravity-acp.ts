/**
 * Antigravity CLI (`agy`) provider — an official ACP (Agent Client Protocol) client
 * with an Inverted MCP Tool-Yield Bridge.
 *
 * Google Antigravity CLI exposes an official ACP server over stdio (`agy acp`).
 * Rather than scraping private OAuth flows or spoofing third-party editor
 * identities, GJC speaks ACP natively as `"gajae-code"` and supports two modes:
 *
 * 1. `"bridge"` (default — Inverted MCP Tool-Yield ACP Bridge):
 *    - Spawns `agy acp --process-per-session --include-default-customizations=false
 *      --agent gjc-bridge` in an isolated ephemeral directory (`0700`) whose
 *      `.agents/agents/gjc-bridge/agent.md` declares `tools: []`. This strips
 *      Antigravity's built-in coding tools so `agy` cannot mutate the workspace
 *      behind GJC's back.
 *    - When `context.tools` is non-empty, starts an in-process loopback HTTP MCP
 *      server (`127.0.0.1`, port `0`, 256-bit path token) exposing GJC's exact
 *      `context.tools`, and appends GJC's `context.systemPrompt`, real workspace
 *      `cwd`, and compact inline tool schemas via official
 *      `_meta.antigravity.systemPrompt.append`.
 *    - When `agy` invokes a GJC tool over HTTP MCP `tools/call`, the MCP request
 *      suspends and yields a genuine GJC `ToolCall` (`stopReason: "toolUse"`,
 *      without `kProviderResolvedToolCall`). GJC's `agent-loop` executes the tool
 *      with full GJC permissions, hooks, sandboxing, subagent `submit_result`,
 *      and UI; the next `streamAntigravityAcp` call resolves the suspended HTTP
 *      request with the `toolResult` and resumes the same in-flight `session/prompt`
 *      with KV-cache continuity.
 *    - Pure-text / maintenance calls (`maintenanceCall`, `/compact`, `/handoff`,
 *      session titles) run cleanly on isolated `tools: []` sessions without MCP.
 *
 * 2. `"agent"` (`GJC_AGY_MODE=agent` or `antigravityAcp.mode: "agent"`):
 *    - Spawns standard `agy acp` in the session's real `cwd` (like `devin-acp`),
 *      marking remote tool calls `[kProviderResolvedToolCall]: true`, obeying
 *      `GJC_AGY_PERMISSION_MODE`, and refusing GJC maintenance calls.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ToolCall as AcpToolCall,
	type ContentBlock,
	type InitializeResponse,
	type McpServer,
	type NewSessionResponse,
	type PermissionOption,
	type PromptCapabilities,
	type PromptResponse,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
	type StopReason,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { $credentialEnv, extractRetryHint, VERSION } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { assertAgentCliCwd } from "../agent-cli-cwd";
import { Effort, modelUsesSampledVideoFrames } from "../model-thinking";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream as AssistantMessageEventStreamType,
	Context,
	Message,
	Model,
	ProviderSessionState,
	StreamOptions,
	ThinkingConfig,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
} from "../types";
import { kProviderResolvedToolCall, type ProviderResolvedCarrier } from "../utils/block-symbols";
import { AssistantMessageEventStream } from "../utils/event-stream";
import type { TransportFailureFacts } from "../utils/fallback-transport";
import { getStreamFirstEventTimeoutMs, getStreamIdleTimeoutMs } from "../utils/idle-iterator";
import {
	acpProviderDispatch,
	finalizeProviderDispatch,
	invokeProviderDispatch,
	markLocalDispatchRefusal,
} from "../utils/provider-dispatch";
import { projectSampledVideoFrames } from "../utils/sampled-video";
import { normalizeSchemaForMCP, toolWireSchema } from "../utils/schema";
import {
	type AcpAgentPeer,
	type AcpClientHandlers,
	acpChildExited,
	acpChildStream,
	connectAcpChild,
} from "./acp-transport";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Environment variable overriding the Antigravity executable GJC spawns. */
export const AGY_ACP_CLI_ENV = "GJC_AGY_CLI_PATH";
/** Environment variable selecting `"bridge"` (default) vs `"agent"` mode. */
export const AGY_ACP_MODE_ENV = "GJC_AGY_MODE";
/** Environment variable selecting how GJC answers ACP permission requests in agent mode. */
export const AGY_ACP_PERMISSION_MODE_ENV = "GJC_AGY_PERMISSION_MODE";
/** Executable that serves `agy acp` when nothing overrides it. */
export const AGY_ACP_DEFAULT_CLI = "agy";
/** Placeholder base URL required by the model registry. */
export const AGY_ACP_BASE_URL = "acp://agy-cli";
/** Documented Antigravity context window for Gemini 4 Neon (512K tokens). */
export const AGY_ACP_NEON_CONTEXT_WINDOW = 524_288;
/** Default context window advertised for non-Neon Gemini models served via Antigravity. */
export const AGY_ACP_DEFAULT_CONTEXT_WINDOW = 1_048_576;
/** Fallback context window for non-Gemini (e.g. Claude) models when size is not yet observed. */
export const AGY_ACP_FALLBACK_CONTEXT_WINDOW = 200_000;
export const AGY_ACP_MAX_TOKENS = 64_000;

const AGY_ACP_CLIENT_NAME = "gajae-code";
const AGY_BRIDGE_AGENT_NAME = "gjc-bridge";
const AGY_BRIDGE_MCP_SERVER_NAME = "gjc";
/** ACP `auth_required` JSON-RPC error code (`RequestError.authRequired()`). */
const ACP_AUTH_REQUIRED_CODE = -32000;
/** Cap on one tool-call `arguments` payload copied into a transcript message. */
const ACP_TOOL_ARGUMENT_MAX_BYTES = 16 * 1024;
const AGY_ACP_STDERR_TAIL_BYTES = 4 * 1024;
/** Bound on waiting for a live ACP session before a cancellation settles anyway. */
const AGY_ACP_CANCEL_DELIVERY_GRACE_MS = 250;
/** Bound on waiting for an ACP cancel notification/RPC write before terminating the child. */
const AGY_ACP_CANCEL_RPC_TIMEOUT_MS = 250;
/** Bound on waiting for an ACP session/close RPC before terminating the child. */
const AGY_ACP_CLOSE_SESSION_TIMEOUT_MS = 250;
/** Bound on waiting for a cancelled agent to acknowledge before a child is reaped. */
const AGY_ACP_CANCEL_ACK_GRACE_MS = 500;
/** Default short coalesce window for batching concurrent MCP tool calls into one GJC turn. */
const DEFAULT_TOOL_COALESCE_MS = 15;
/** Cap on serialized inline tool schema guidance injected via systemPrompt.append. */
const INLINE_TOOL_SCHEMA_MAX_BYTES = 48 * 1024;
/** Cap on serialized fallback history text when replaying after divergence/provider swap. */
const REPLAY_TEXT_SEGMENT_MAX_CHARS = 8_000;

const EFFORT_RANK: Record<Effort, number> = {
	[Effort.Minimal]: 0,
	[Effort.Low]: 1,
	[Effort.Medium]: 2,
	[Effort.High]: 3,
	[Effort.XHigh]: 4,
	[Effort.Max]: 5,
	[Effort.Persistent]: 6,
};

const KNOWN_EFFORT_SUFFIXES: readonly Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];

// ---------------------------------------------------------------------------
// Public provider surface
// ---------------------------------------------------------------------------

/** Execution mode for the Antigravity ACP provider. */
export type AntigravityAcpMode = "bridge" | "agent";

/** How GJC answers Antigravity's `session/request_permission` prompts. */
export type AntigravityAcpPermissionMode = "allow" | "deny";

/** A permission request Antigravity raised for one of its own tool calls. */
export interface AntigravityAcpPermissionRequest {
	sessionId: string;
	toolCallId: string;
	title: string;
	kind?: string;
	rawInput?: unknown;
	options: ReadonlyArray<{ optionId: string; name: string; kind: string }>;
}

/** Selected option id, or `cancelled` to answer with ACP `outcome: cancelled`. */
export type AntigravityAcpPermissionDecision = { optionId: string } | { cancelled: true };

/** Explicit decision callback; replaces the built-in permission mode policy. */
export type AntigravityAcpPermissionHandler = (
	request: AntigravityAcpPermissionRequest,
) => Promise<AntigravityAcpPermissionDecision> | AntigravityAcpPermissionDecision;

/** Provider configuration threaded through `StreamOptions.antigravityAcp`. */
export interface AntigravityAcpConfig {
	/** Executable serving `agy acp`. Defaults to {@link AGY_ACP_CLI_ENV} or `agy`. */
	cliPath?: string;
	/** Extra argv inserted before the `acp` verb. */
	cliArgs?: readonly string[];
	/** Working directory for the agent session / workspace guidance. Defaults to `process.cwd()`. */
	cwd?: string;
	/** Execution mode (`"bridge"` default vs `"agent"` native mode). */
	mode?: AntigravityAcpMode;
	/**
	 * Overrides the permission policy for agent mode (and unexpected permission requests).
	 * Any value other than `"allow"` fails closed to `"deny"`.
	 */
	permissionMode?: AntigravityAcpPermissionMode;
	/** Explicit permission decisions. When absent, the configured mode decides. */
	permissionHandler?: AntigravityAcpPermissionHandler;
	/** Window (ms) for coalescing parallel MCP tool calls into one GJC toolUse turn. */
	toolCoalesceMs?: number;
	/** Invoked when the ACP server advertises a reliable positive context-window size via `usage_update.size`. */
	onContextWindowUpdate?: (contextWindow: number, modelId: string) => void;
}

/** Antigravity ACP stream options. */
export type AntigravityAcpOptions = StreamOptions & {
	reasoning?: Effort;
};

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Resolve the Antigravity CLI executable from explicit config or trusted operator env. */
export function agyAcpResolveCliPath(configured: string | undefined, env?: Record<string, string | undefined>): string {
	const explicit = configured?.trim();
	if (explicit) return explicit;
	const fromEnv = (env ? env[AGY_ACP_CLI_ENV] : $credentialEnv(AGY_ACP_CLI_ENV))?.trim();
	return fromEnv || AGY_ACP_DEFAULT_CLI;
}

/** Resolve whether to run in `"bridge"` (default) or `"agent"` mode. */
export function agyAcpResolveMode(
	configured: AntigravityAcpMode | undefined,
	env?: Record<string, string | undefined>,
): AntigravityAcpMode {
	if (configured !== undefined) return configured === "agent" ? "agent" : "bridge";
	const raw = (env ? env[AGY_ACP_MODE_ENV] : $credentialEnv(AGY_ACP_MODE_ENV))?.trim().toLowerCase();
	return raw === "agent" ? "agent" : "bridge";
}

/**
 * Resolve the permission policy from an explicit config value or the environment.
 * The env module already removed a project `allow`. `$credentialEnv` would also hide
 * an operator `deny` the project repeats, and an absent value means `allow`.
 */
export function agyAcpResolvePermissionMode(
	configured: AntigravityAcpPermissionMode | undefined,
	env: Record<string, string | undefined> = process.env,
): AntigravityAcpPermissionMode {
	if (configured !== undefined) return configured === "allow" ? "allow" : "deny";
	const raw = env[AGY_ACP_PERMISSION_MODE_ENV]?.trim().toLowerCase();
	if (raw === undefined || raw.length === 0) return "allow";
	return raw === "allow" ? "allow" : "deny";
}

/** Map an ACP tool kind to the display tool name GJC renders in `"agent"` mode. */
export function agyAcpDisplayToolName(kind: string | null | undefined, name?: string | null): string {
	switch (kind) {
		case "read":
			return "read";
		case "edit":
			return "edit";
		case "delete":
			return "delete";
		case "move":
			return "move";
		case "search":
			return "grep";
		case "execute":
			return "bash";
		case "think":
			return "think";
		case "fetch":
			return "fetch";
		case "switch_mode":
			return "switch_mode";
		default: {
			const explicit = typeof name === "string" ? name.trim() : "";
			return explicit.length > 0 ? explicit : "tool";
		}
	}
}

/** Copy a tool-call `rawInput` payload into a transcript-safe `arguments` record. */
export function agyAcpToolArguments(rawInput: unknown): Record<string, unknown> {
	if (rawInput === undefined || rawInput === null) return {};
	if (typeof rawInput !== "object" || Array.isArray(rawInput)) return { value: rawInput };
	let serialized: string;
	try {
		serialized = JSON.stringify(rawInput);
	} catch {
		return {};
	}
	if (serialized === undefined || serialized.length > ACP_TOOL_ARGUMENT_MAX_BYTES) return { truncated: true };
	return rawInput as Record<string, unknown>;
}

/** Map an ACP prompt stop reason onto GJC's assistant stop reason. */
export function agyAcpStopReason(stopReason: StopReason): "stop" | "length" | "aborted" {
	switch (stopReason) {
		case "max_tokens":
		case "max_turn_requests":
			return "length";
		case "cancelled":
			return "aborted";
		default:
			return "stop";
	}
}

/** Flatten ACP select option groups into `{ id, name }` entries. */
export function agyAcpSelectOptions(
	options: Extract<SessionConfigOption, { type: "select" }>["options"],
): Array<{ id: string; name: string }> {
	const entries: Array<{ id: string; name: string }> = [];
	for (const candidate of options) {
		if ("group" in candidate) {
			for (const grouped of candidate.options) entries.push({ id: grouped.value, name: grouped.name });
			continue;
		}
		entries.push({ id: candidate.value, name: candidate.name });
	}
	return entries;
}

/** Select the ACP permission option matching the configured policy. */
export function agyAcpSelectPermissionOption(
	options: ReadonlyArray<PermissionOption>,
	mode: AntigravityAcpPermissionMode,
): { optionId: string } | null {
	const preferred = mode === "allow" ? (["allow_once"] as const) : (["reject_once", "reject_always"] as const);
	for (const kind of preferred) {
		const found = options.find(option => option.kind === kind);
		if (found) return { optionId: found.optionId };
	}
	return null;
}

/** Map a requested GJC effort level onto the session's advertised `thought_level` options. */
export function agyAcpMapThinkingToOption(
	requested: Effort | undefined,
	offered: ReadonlyArray<{ id: string; name: string }>,
): string | undefined {
	if (!requested || offered.length === 0) return undefined;
	const exact = offered.find(entry => entry.id === requested);
	if (exact) return exact.id;
	const targetRank = EFFORT_RANK[requested];
	let bestLower: { id: string; rank: number } | undefined;
	let lowestOverall: { id: string; rank: number } | undefined;
	for (const entry of offered) {
		const rank = EFFORT_RANK[entry.id as Effort];
		if (rank === undefined) continue;
		if (!lowestOverall || rank < lowestOverall.rank) lowestOverall = { id: entry.id, rank };
		if (rank <= targetRank && (!bestLower || rank > bestLower.rank)) {
			bestLower = { id: entry.id, rank };
		}
	}
	return bestLower?.id ?? lowestOverall?.id ?? offered[0]?.id;
}

export interface DiscoveredAgyModelEntry {
	id: string;
	name: string;
	efforts: Effort[];
	contextWindow: number;
}

/** Return the documented Antigravity default context window for a model ID. */
export function agyAcpDefaultContextWindow(modelId: string): number {
	const normalized = modelId.trim().toLowerCase();
	if (
		normalized === "gemini-4-neon" ||
		normalized.startsWith("gemini-4-neon-") ||
		normalized === "gemini-pro-orchestrator-neon"
	) {
		return AGY_ACP_NEON_CONTEXT_WINDOW;
	}
	return normalized.startsWith("gemini") ? AGY_ACP_DEFAULT_CONTEXT_WINDOW : AGY_ACP_FALLBACK_CONTEXT_WINDOW;
}

function normalizeReliableContextSize(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 4_096 && value <= 10_000_000
		? value
		: undefined;
}

function extractCliContextWindow(record: unknown): number | undefined {
	if (!record || typeof record !== "object") return undefined;
	const obj = record as Record<string, unknown>;
	const candidateContainers: Array<Record<string, unknown>> = [obj];
	if (obj._meta && typeof obj._meta === "object") {
		const meta = obj._meta as Record<string, unknown>;
		candidateContainers.push(meta);
		if (meta.antigravity && typeof meta.antigravity === "object") {
			candidateContainers.push(meta.antigravity as Record<string, unknown>);
		}
	}
	const keys = [
		"contextWindow",
		"context_window",
		"contextLength",
		"context_length",
		"maxContextTokens",
		"max_context_tokens",
	] as const;
	for (const container of candidateContainers) {
		for (const key of keys) {
			const parsed = normalizeReliableContextSize(container[key]);
			if (parsed !== undefined) return parsed;
		}
	}
	return undefined;
}

/**
 * Extract discoverable models and their exact supported thinking efforts from an
 * ACP `session/new` response (`configOptions` + `models.availableModels`).
 */
export function agyAcpExtractDiscoveredModels(
	response: Pick<NewSessionResponse, "configOptions"> & {
		models?: {
			availableModels?: Array<{ modelId: string; name?: string }>;
			currentModelId?: string;
		} | null;
	},
): DiscoveredAgyModelEntry[] {
	const configOptions = response.configOptions ?? [];
	const modelConfig = configOptions.find(
		(option): option is Extract<SessionConfigOption, { type: "select" }> =>
			(option.category === "model" || option.id === "model") && option.type === "select",
	);
	const thoughtConfig = configOptions.find(
		(option): option is Extract<SessionConfigOption, { type: "select" }> =>
			(option.category === "thought_level" || option.id === "thought_level") && option.type === "select",
	);
	const availableVariants = response.models?.availableModels ?? [];
	const variantIds = new Set(availableVariants.map(entry => entry.modelId));
	const globalThoughtEfforts = thoughtConfig
		? agyAcpSelectOptions(thoughtConfig.options)
				.map(entry => entry.id)
				.filter((id): id is Effort => id in EFFORT_RANK)
				.sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])
		: [];

	const modelOptionById = new Map<string, unknown>();
	if (modelConfig) {
		for (const candidate of modelConfig.options) {
			if ("group" in candidate) {
				for (const grouped of candidate.options) modelOptionById.set(grouped.value, grouped);
			} else {
				modelOptionById.set(candidate.value, candidate);
			}
		}
	}

	const baseEntries: Array<{ id: string; name: string }> = modelConfig
		? agyAcpSelectOptions(modelConfig.options)
		: availableVariants.map(entry => ({ id: entry.modelId, name: entry.name ?? entry.modelId }));

	return baseEntries.map(entry => {
		let efforts: Effort[] = [];
		if (variantIds.size > 0) {
			efforts = KNOWN_EFFORT_SUFFIXES.filter(suffix => variantIds.has(`${entry.id}-${suffix}`));
			if (efforts.length === 0 && modelConfig?.currentValue === entry.id && globalThoughtEfforts.length > 0) {
				efforts = [...globalThoughtEfforts];
			}
		} else if (globalThoughtEfforts.length > 0) {
			efforts = [...globalThoughtEfforts];
		}
		const cliVariantContextWindow = (() => {
			const exact = availableVariants.find(variant => variant.modelId === entry.id);
			const exactCw = extractCliContextWindow(exact);
			if (exactCw !== undefined) return exactCw;
			for (const variant of availableVariants) {
				if (!variant.modelId.startsWith(`${entry.id}-`)) continue;
				const variantCw = extractCliContextWindow(variant);
				if (variantCw !== undefined) return variantCw;
			}
			return undefined;
		})();
		const contextWindow =
			cliVariantContextWindow ??
			extractCliContextWindow(modelOptionById.get(entry.id)) ??
			agyAcpDefaultContextWindow(entry.id);
		return {
			id: entry.id,
			name: entry.name,
			efforts,
			contextWindow,
		};
	});
}

/** Build the ACP prompt content blocks for a single user/developer message. */
export function agyAcpMessageBlocks(
	message: Extract<Message, { role: "user" | "developer" }>,
	supportsImages: boolean,
): ContentBlock[] {
	const content =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const blocks: ContentBlock[] = [];
	for (const item of content) {
		if (item.type === "text") {
			if (item.text.length > 0) blocks.push({ type: "text", text: item.text });
			continue;
		}
		if (item.type === "image") {
			if (!supportsImages) {
				blocks.push({
					type: "text",
					text: `[image attachment omitted: this Antigravity ACP agent does not advertise image prompt support (${item.mimeType})]`,
				});
				continue;
			}
			blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	return blocks;
}

function acpRequestMessages(model: Model<"antigravity-acp">, context: Context, mode: AntigravityAcpMode): Message[] {
	const messages = Array.isArray(context.messages) ? context.messages : [];
	if (
		mode === "agent" ||
		!modelUsesSampledVideoFrames(model, undefined, { antigravityAcpMode: mode }) ||
		context.tools?.some(tool => tool.name === "video_read") !== true
	)
		return messages;
	return projectSampledVideoFrames(messages);
}

/** Build the ACP prompt content blocks for the newest user turn (`"agent"` mode). */
export function agyAcpPromptBlocks(context: Context, supportsImages: boolean): ContentBlock[] {
	const messages = Array.isArray(context.messages) ? context.messages : [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const candidate = messages[index];
		if (candidate?.role === "user") {
			return agyAcpMessageBlocks(candidate, supportsImages);
		}
	}
	return [];
}

/** Stable identity for the cached ACP child. */
export function agyAcpBridgeIdentity(
	conversationId: string | undefined,
	mode: AntigravityAcpMode,
	cwd: string,
	argv: readonly string[],
	isMaintenance = false,
): string {
	return `antigravity-acp:${conversationId ?? "ephemeral"}:${isMaintenance ? "maint" : mode}:${cwd}\u0000${argv.join("\u0000")}`;
}

// ---------------------------------------------------------------------------
// Schema & prompt serialization helpers for bridge mode
// ---------------------------------------------------------------------------

function normalizeToolSchemaForMcp(tool: Tool): Record<string, unknown> {
	try {
		const wire = toolWireSchema(tool);
		const normalized = normalizeSchemaForMCP(wire);
		if (normalized && typeof normalized === "object" && !Array.isArray(normalized)) {
			const record = normalized as Record<string, unknown>;
			if (record.type === "object" && !("properties" in record)) {
				return { ...record, properties: {} };
			}
			return record;
		}
	} catch {
		// Fall back to raw JSON Schema object or empty object schema.
	}
	const raw = tool.parameters;
	if (raw && typeof raw === "object" && !Array.isArray(raw) && !("_zod" in raw)) {
		return raw as Record<string, unknown>;
	}
	return { type: "object", properties: {} };
}

function serializeSystemPrompt(systemPrompt: string[] | undefined): string {
	if (!Array.isArray(systemPrompt) || systemPrompt.length === 0) return "";
	return systemPrompt.filter(part => typeof part === "string" && part.length > 0).join("\n\n");
}

function hashText(value: string): string {
	return crypto.createHash("sha256").update(value).digest("hex");
}

function computeToolsSignature(tools: readonly Tool[] | undefined): {
	hash: string;
	mcpTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
} {
	if (!tools || tools.length === 0) return { hash: "none", mcpTools: [] };
	const mcpTools = tools.map(tool => ({
		name: tool.name,
		description: tool.description,
		inputSchema: normalizeToolSchemaForMcp(tool),
	}));
	return { hash: hashText(JSON.stringify(mcpTools)), mcpTools };
}

function buildBridgeSystemPromptAppend(
	systemPrompt: string[] | undefined,
	workspaceCwd: string,
	mcpTools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>,
): string {
	const sections: string[] = [
		`You are serving as a model backend for Gajae Code (GJC). Real workspace CWD: ${workspaceCwd}`,
	];
	if (mcpTools.length > 0) {
		const header = [
			`All GJC tools are provided through MCP server "${AGY_BRIDGE_MCP_SERVER_NAME}".`,
			`Invoke them directly via \`call_mcp_tool\` with ServerName="${AGY_BRIDGE_MCP_SERVER_NAME}", ToolName="<tool name>", and Arguments={...}.`,
			"NEVER attempt to read schema JSON files on disk and NEVER call manage_task, list_resources, or read_resource.",
			"Declared GJC tool schemas:",
		];
		let totalBytes = 0;
		const lines: string[] = [];
		for (const tool of mcpTools) {
			const schemaText = JSON.stringify(tool.inputSchema);
			const desc = tool.description.replace(/\s+/g, " ").trim().slice(0, 240);
			const line = `- \`${tool.name}\`: ${desc} | inputSchema: ${schemaText}`;
			if (totalBytes + line.length > INLINE_TOOL_SCHEMA_MAX_BYTES) {
				lines.push(`- \`${tool.name}\`: ${desc} (schema omitted for size; call via ${AGY_BRIDGE_MCP_SERVER_NAME})`);
			} else {
				lines.push(line);
				totalBytes += line.length;
			}
		}
		sections.push([...header, ...lines].join("\n"));
	} else {
		sections.push(
			"No workspace tools are attached to this turn. Answer directly from the prompt without calling manage_task, list_resources, or read_resource.",
		);
	}
	const userSystem = serializeSystemPrompt(systemPrompt);
	if (userSystem.length > 0) sections.push(userSystem);
	return sections.join("\n\n");
}

function semanticMessageFingerprint(message: Message): string {
	switch (message.role) {
		case "user":
		case "developer":
			return hashText(JSON.stringify({ role: message.role, content: message.content }));
		case "assistant": {
			const blocks = message.content.map(block => {
				if (block.type === "text") return { type: "text", text: block.text };
				if (block.type === "thinking") return { type: "thinking", thinking: block.thinking };
				if (block.type === "toolCall") {
					return { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments };
				}
				return { type: block.type };
			});
			return hashText(JSON.stringify({ role: "assistant", stopReason: message.stopReason, content: blocks }));
		}
		case "toolResult":
			return hashText(
				JSON.stringify({
					role: "toolResult",
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					isError: message.isError,
					content: message.content,
				}),
			);
	}
}

function truncateReplayText(text: string): string {
	if (text.length <= REPLAY_TEXT_SEGMENT_MAX_CHARS) return text;
	return `${text.slice(0, REPLAY_TEXT_SEGMENT_MAX_CHARS)}\n[truncated]`;
}

function formatMessageForReplay(message: Message): string {
	switch (message.role) {
		case "user":
		case "developer": {
			const parts =
				typeof message.content === "string"
					? [message.content]
					: message.content.map(c => (c.type === "text" ? c.text : `[image: ${c.mimeType}]`));
			return `[${message.role.toUpperCase()}]\n${truncateReplayText(parts.join("\n"))}`;
		}
		case "assistant": {
			const parts: string[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text) parts.push(block.text);
				else if (block.type === "toolCall") {
					parts.push(`[tool_call ${block.name}(${JSON.stringify(block.arguments)})]`);
				}
			}
			return `[ASSISTANT]\n${truncateReplayText(parts.join("\n"))}`;
		}
		case "toolResult": {
			const parts = message.content.map(c => (c.type === "text" ? c.text : `[image: ${c.mimeType}]`));
			const status = message.isError ? "ERROR" : "OK";
			return `[TOOL_RESULT ${message.toolName} (${status})]\n${truncateReplayText(parts.join("\n"))}`;
		}
	}
}

function buildReplayPromptBlocks(messages: readonly Message[], supportsImages: boolean): ContentBlock[] {
	if (messages.length === 0) return [];
	const last = messages[messages.length - 1]!;
	if (messages.length === 1 && (last.role === "user" || last.role === "developer")) {
		return agyAcpMessageBlocks(last, supportsImages);
	}
	if (last.role === "user" || last.role === "developer") {
		const prior = messages.slice(0, -1);
		const priorText = prior
			.map(formatMessageForReplay)
			.filter(text => text.length > 0)
			.join("\n\n");
		const tailBlocks = agyAcpMessageBlocks(last, supportsImages);
		if (priorText.length === 0) return tailBlocks;
		const priorImages = replayImageBlocks(prior, supportsImages);
		if (priorImages.length === 0) {
			return [
				{
					type: "text",
					text: `<conversation_history>\n${priorText}\n</conversation_history>\n\nCurrent turn:`,
				},
				...tailBlocks,
			];
		}
		return [
			{
				type: "text",
				text: `<conversation_history>\n${priorText}\n</conversation_history>`,
			},
			...priorImages,
			{ type: "text", text: "Current turn:" },
			...tailBlocks,
		];
	}
	const fullText = messages.map(formatMessageForReplay).join("\n\n");
	const images = replayImageBlocks(messages, supportsImages);
	const blocks: ContentBlock[] = [];
	if (fullText.length > 0) {
		blocks.push({ type: "text", text: `<conversation_history>\n${fullText}\n</conversation_history>` });
	}
	blocks.push(...images);
	return blocks;
}

/** Projected history images must reach the remote agent as ACP image blocks, not text placeholders. */
function replayImageBlocks(messages: readonly Message[], supportsImages: boolean): ContentBlock[] {
	if (!supportsImages) return [];
	const blocks: ContentBlock[] = [];
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") continue;
		const content = message.content;
		if (typeof content === "string") continue;
		for (const item of content) {
			if (item.type === "image") blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	return blocks;
}

/** Exported for direct coverage of sampled-video history replay. */
export function buildReplayPromptBlocksForTest(messages: readonly Message[], supportsImages: boolean): ContentBlock[] {
	return buildReplayPromptBlocks(messages, supportsImages);
}

function toolResultToMcpResult(message: ToolResultMessage): McpToolCallResult {
	const content: McpToolContentItem[] = [];
	for (const item of message.content) {
		if (item.type === "text") {
			content.push({ type: "text", text: item.text });
		} else if (item.type === "image") {
			content.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	if (content.length === 0) {
		content.push({ type: "text", text: message.isError ? "Tool execution failed." : "OK" });
	}
	return { content, isError: message.isError };
}

// ---------------------------------------------------------------------------
// Loopback HTTP MCP Server + Isolated Temp Agent Workspace
// ---------------------------------------------------------------------------

type McpToolContentItem = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

interface McpToolCallResult {
	content: McpToolContentItem[];
	isError?: boolean;
}

interface McpToolDescriptor {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

function timingSafeStringEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

class BridgeMcpServer {
	readonly #token: string;
	readonly #expectedPath: string;
	readonly #server: ReturnType<typeof Bun.serve>;
	readonly #onToolCall: (name: string, args: Record<string, unknown>) => Promise<McpToolCallResult>;
	#tools: McpToolDescriptor[] = [];

	constructor(onToolCall: (name: string, args: Record<string, unknown>) => Promise<McpToolCallResult>) {
		this.#token = crypto.randomBytes(32).toString("hex");
		this.#expectedPath = `/mcp/${this.#token}`;
		this.#onToolCall = onToolCall;
		this.#server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			// Maximum Bun idleTimeout (seconds); `tools/call` also calls `server.timeout(req, 0)`.
			idleTimeout: 255,
			fetch: (req, server) => this.#handleRequest(req, server),
		});
	}

	get url(): string {
		return `http://127.0.0.1:${this.#server.port}${this.#expectedPath}`;
	}

	get bearerToken(): string {
		return this.#token;
	}

	setTools(tools: readonly McpToolDescriptor[]): void {
		this.#tools = [...tools];
	}

	async #handleRequest(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
		if (req.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}
		const url = new URL(req.url);
		if (!timingSafeStringEqual(url.pathname, this.#expectedPath)) {
			return new Response("Not Found", { status: 404 });
		}
		const authHeader = req.headers.get("authorization");
		if (authHeader !== null && !timingSafeStringEqual(authHeader, `Bearer ${this.#token}`)) {
			return new Response("Forbidden", { status: 403 });
		}
		let msg: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
		try {
			msg = (await req.json()) as typeof msg;
		} catch {
			return Response.json(
				{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
				{ status: 400 },
			);
		}
		const id = msg.id;
		const method = typeof msg.method === "string" ? msg.method : "";
		if (id === undefined || id === null) {
			return new Response(null, { status: 202 });
		}
		switch (method) {
			case "server/discover":
				return Response.json({ jsonrpc: "2.0", id, result: {} });
			case "initialize":
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: "2024-11-05",
						capabilities: { tools: {} },
						serverInfo: { name: AGY_BRIDGE_MCP_SERVER_NAME, version: VERSION },
					},
				});
			case "tools/list":
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: { tools: this.#tools },
				});
			case "tools/call": {
				// Prevent Bun's HTTP request idle timeout from dropping long-running GJC tools (bash, ask, task).
				server.timeout(req, 0);
				const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
				const name = typeof params.name === "string" ? params.name : "";
				const rawArgs =
					params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
						? (params.arguments as Record<string, unknown>)
						: {};
				try {
					const result = await this.#onToolCall(name, rawArgs);
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							content: result.content,
							...(result.isError ? { isError: true } : {}),
						},
					});
				} catch (error) {
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: {
							content: [{ type: "text", text: errorMessage(error) }],
							isError: true,
						},
					});
				}
			}
			default:
				return Response.json({ jsonrpc: "2.0", id, result: {} });
		}
	}

	close(): void {
		try {
			this.#server.stop(true);
		} catch {
			// Already stopped.
		}
	}
}

class BridgeAgentWorkspace {
	readonly dir: string;
	readonly #agentMdPath: string;
	readonly #exitHandler: () => void;
	#disposed = false;

	constructor(mcpUrl?: string) {
		this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-agy-bridge-"));
		fs.chmodSync(this.dir, 0o700);
		const agentDir = path.join(this.dir, ".agents", "agents", AGY_BRIDGE_AGENT_NAME);
		fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		this.#agentMdPath = path.join(agentDir, "agent.md");
		this.updateAgentConfig(mcpUrl);
		this.#exitHandler = () => this.dispose();
		process.once("exit", this.#exitHandler);
	}

	updateAgentConfig(mcpUrl?: string): void {
		const mcpSection = mcpUrl ? `mcpServers:\n  - name: ${AGY_BRIDGE_MCP_SERVER_NAME}\n    url: ${mcpUrl}\n` : "";
		const body =
			`---\n` +
			`name: ${AGY_BRIDGE_AGENT_NAME}\n` +
			`description: Gajae Code (GJC) tool-bridged model session\n` +
			`tools: []\n` +
			`${mcpSection}` +
			`mainAgent: true\n` +
			`---\n` +
			`You are acting as a model backend for Gajae Code (GJC). Follow the appended GJC instructions strictly.\n`;
		fs.writeFileSync(this.#agentMdPath, body, { mode: 0o600 });
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		process.off("exit", this.#exitHandler);
		try {
			fs.rmSync(this.dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of temp bridge workspace.
		}
	}
}

// ---------------------------------------------------------------------------
// Turn state
// ---------------------------------------------------------------------------

interface ActiveTurn {
	stream: AssistantMessageEventStream;
	output: AssistantMessage;
	textIndex: number | null;
	thinkingIndex: number | null;
	toolCallIndexes: Map<string, number>;
	settled: boolean;
	cancelRequested: boolean;
	cancelReason: Error | undefined;
	cancellation: Promise<void>;
	requestCancellation: () => void;
	/** Resolved when bridge mode suspends this GJC turn with `stopReason: "toolUse"`. */
	yielded: Promise<void>;
	resolveYielded: () => void;
	rearmIdle: (() => void) | undefined;
	pauseIdle: (() => void) | undefined;
}

function closeTextBlock(turn: ActiveTurn): void {
	if (turn.textIndex === null) return;
	const block = turn.output.content[turn.textIndex];
	const text = block?.type === "text" ? block.text : "";
	turn.stream.push({ type: "text_end", contentIndex: turn.textIndex, content: text, partial: turn.output });
	turn.textIndex = null;
}

function closeThinkingBlock(turn: ActiveTurn): void {
	if (turn.thinkingIndex === null) return;
	const block = turn.output.content[turn.thinkingIndex];
	const thinking = block?.type === "thinking" ? block.thinking : "";
	turn.stream.push({
		type: "thinking_end",
		contentIndex: turn.thinkingIndex,
		content: thinking,
		partial: turn.output,
	});
	turn.thinkingIndex = null;
}

function appendTextDelta(turn: ActiveTurn, text: string): void {
	if (text.length === 0) return;
	closeThinkingBlock(turn);
	if (turn.textIndex === null) {
		const index = turn.output.content.length;
		turn.output.content.push({ type: "text", text: "" });
		turn.textIndex = index;
		turn.stream.push({ type: "text_start", contentIndex: index, partial: turn.output });
	}
	const block = turn.output.content[turn.textIndex];
	if (block?.type !== "text") return;
	block.text += text;
	turn.stream.push({ type: "text_delta", contentIndex: turn.textIndex, delta: text, partial: turn.output });
}

function appendThinkingDelta(turn: ActiveTurn, text: string): void {
	if (text.length === 0) return;
	closeTextBlock(turn);
	if (turn.thinkingIndex === null) {
		const index = turn.output.content.length;
		turn.output.content.push({ type: "thinking", thinking: "" });
		turn.thinkingIndex = index;
		turn.stream.push({ type: "thinking_start", contentIndex: index, partial: turn.output });
	}
	const block = turn.output.content[turn.thinkingIndex];
	if (block?.type !== "thinking") return;
	block.thinking += text;
	turn.stream.push({ type: "thinking_delta", contentIndex: turn.thinkingIndex, delta: text, partial: turn.output });
}

function acpAnnotation(toolCallId: string, kind?: string | null, status?: string | null): Record<string, unknown> {
	return {
		toolCallId,
		...(kind ? { kind } : {}),
		...(status ? { status } : {}),
	};
}

function upsertAgentModeToolCall(
	turn: ActiveTurn,
	toolCall: AcpToolCall | ToolCallUpdate,
	existingOnly: boolean,
): void {
	closeTextBlock(turn);
	closeThinkingBlock(turn);
	const kind = "kind" in toolCall ? toolCall.kind : undefined;
	const status = "status" in toolCall ? toolCall.status : undefined;
	const title = toolCall.title ?? "";
	const index = turn.toolCallIndexes.get(toolCall.toolCallId);
	if (index !== undefined) {
		const block = turn.output.content[index];
		if (block?.type !== "toolCall") return;
		const previous = block.arguments._acp as Record<string, unknown> | undefined;
		block.arguments = {
			...block.arguments,
			_acp: {
				...previous,
				...(kind ? { kind } : {}),
				...(status ? { status } : {}),
			},
		};
		if (title.length > 0) block.intent = title;
		turn.stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: turn.output });
		return;
	}
	if (existingOnly) return;
	const block: ToolCall & ProviderResolvedCarrier = {
		type: "toolCall",
		id: toolCall.toolCallId,
		name: agyAcpDisplayToolName(kind, "name" in toolCall ? toolCall.name : undefined),
		arguments: {
			...agyAcpToolArguments("rawInput" in toolCall ? toolCall.rawInput : undefined),
			_acp: acpAnnotation(toolCall.toolCallId, kind, status),
		},
		...(title.length > 0 ? { intent: title } : {}),
		// In `"agent"` mode (and for any residual non-GJC ACP tool calls), the agent
		// already ran this call so GJC's agent-loop must never re-execute it.
		[kProviderResolvedToolCall]: true,
	};
	const created = turn.output.content.length;
	turn.output.content.push(block);
	turn.toolCallIndexes.set(toolCall.toolCallId, created);
	turn.stream.push({ type: "toolcall_start", contentIndex: created, partial: turn.output });
	turn.stream.push({ type: "toolcall_end", contentIndex: created, toolCall: block, partial: turn.output });
}

function emitBridgeYieldedToolCall(
	turn: ActiveTurn,
	toolCallId: string,
	name: string,
	args: Record<string, unknown>,
): void {
	closeTextBlock(turn);
	closeThinkingBlock(turn);
	const block: ToolCall = {
		type: "toolCall",
		id: toolCallId,
		name,
		arguments: args,
	};
	const index = turn.output.content.length;
	turn.output.content.push(block);
	turn.stream.push({ type: "toolcall_start", contentIndex: index, partial: turn.output });
	turn.stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(args), partial: turn.output });
	turn.stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: turn.output });
}

function applyUsageFromPrompt(
	turn: ActiveTurn,
	response: PromptResponse,
	lastUsageUpdateUsed: number | undefined,
): void {
	const raw = response.usage;
	if (!raw) {
		if (lastUsageUpdateUsed !== undefined && lastUsageUpdateUsed > 0) {
			turn.output.usage.input = lastUsageUpdateUsed;
			turn.output.usage.totalTokens = lastUsageUpdateUsed;
		}
		return;
	}
	const input = Number.isFinite(raw.inputTokens) ? Math.max(0, raw.inputTokens) : 0;
	const output = Number.isFinite(raw.outputTokens) ? Math.max(0, raw.outputTokens) : 0;
	const cacheRead =
		typeof raw.cachedReadTokens === "number" && Number.isFinite(raw.cachedReadTokens)
			? Math.max(0, raw.cachedReadTokens)
			: 0;
	const cacheWrite =
		typeof raw.cachedWriteTokens === "number" && Number.isFinite(raw.cachedWriteTokens)
			? Math.max(0, raw.cachedWriteTokens)
			: 0;
	const thoughtTokens =
		typeof raw.thoughtTokens === "number" && Number.isFinite(raw.thoughtTokens) ? Math.max(0, raw.thoughtTokens) : 0;
	const totalTokens = input + output + cacheRead + cacheWrite;
	const mapped: Usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: totalTokens > 0 ? totalTokens : raw.totalTokens,
		...(thoughtTokens > 0 ? { reasoningTokens: thoughtTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	turn.output.usage = mapped;
}

function settleTurn(turn: ActiveTurn, reason: "done" | "error" | "aborted"): void {
	if (turn.settled) return;
	turn.settled = true;
	if (reason === "done") {
		const doneReason =
			turn.output.stopReason === "toolUse" ? "toolUse" : turn.output.stopReason === "length" ? "length" : "stop";
		turn.stream.push({
			type: "done",
			reason: doneReason,
			message: turn.output,
		});
	} else {
		turn.stream.push({ type: "error", reason, error: turn.output });
	}
	turn.stream.end();
}

// ---------------------------------------------------------------------------
// ACP bridge
// ---------------------------------------------------------------------------

interface AgyAcpSessionHandle {
	id: string;
	configOptions: SessionConfigOption[] | null;
	models?: {
		availableModels?: Array<{ modelId: string; name?: string }>;
		currentModelId?: string;
	} | null;
}

interface SuspendedMcpCall {
	id: string;
	name: string;
	args: Record<string, unknown>;
	resolve: (result: McpToolCallResult) => void;
	reject: (error: Error) => void;
}

interface IncomingMcpCall {
	name: string;
	args: Record<string, unknown>;
	resolve: (result: McpToolCallResult) => void;
	reject: (error: Error) => void;
}

interface InFlightPrompt {
	promise: Promise<PromptResponse>;
	sessionId: string;
}

interface BridgeTranscriptState {
	systemPromptHash: string;
	toolsHash: string;
	hasTools: boolean;
	modelId: string;
	reasoningKey: string;
	committedFingerprints: string[];
}

function resolveSessionId(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Pull a human-readable detail string out of an ACP `RequestError.data` payload (bounded depth). */
function extractRequestErrorDetail(data: unknown, depth = 0): string | undefined {
	if (typeof data === "string") {
		const trimmed = data.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (depth >= 3 || data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
	const record = data as Record<string, unknown>;
	for (const key of ["details", "detail", "message", "error", "reason"]) {
		const found = extractRequestErrorDetail(record[key], depth + 1);
		if (found) return found;
	}
	return undefined;
}

function errorMessage(error: unknown): string {
	if (error instanceof RequestError) {
		const detail = extractRequestErrorDetail(error.data);
		if (detail && !error.message.includes(detail)) {
			return error.message.length > 0 ? `${error.message}: ${detail}` : detail;
		}
	}
	if (error instanceof Error && error.message.length > 0) return error.message;
	return String(error);
}

/** Test seam: format an error including ACP `RequestError.data` detail. */
export const agyAcpErrorMessage = errorMessage;

const AGY_QUOTA_PATTERN =
	/\bthird-party\s+quota\s+reached\b|\bquota[\s_-]*(?:reached|exceeded|exhausted)\b|\binsufficient_quota\b|\busage_limit_reached\b|resource_exhausted[^\n]*(?:quota|limit)|resource has been exhausted[^\n]*(?:quota|limit)/i;
const AGY_RATE_LIMIT_PATTERN =
	/\b(?:http(?:\s+status)?\s*429|code\s*429|status(?:[\s_-]+code)?[\s:=]+429|too many requests|rate[\s_-]*limit)\b/i;
const AGY_UPSTREAM_5XX_PATTERN = /\b(?:http(?:\s+status)?|status(?:[\s_-]+code)?|code)[\s:=]+(5\d\d)\b/i;
const AGY_RESET_DELAY_PATTERN =
	/\bresets?\s+(?:after|in)\s+((?:\d+(?:\.\d+)?h)?(?:\d+(?:\.\d+)?m(?!s))?(?:\d+(?:\.\d+)?(?:ms|s))?)(?![a-z0-9])/i;

function extractAgyResetDelayMs(message: string): number | undefined {
	const hinted = extractRetryHint(undefined, message);
	if (hinted !== undefined) return hinted;
	const match = AGY_RESET_DELAY_PATTERN.exec(message);
	if (!match?.[1]) return undefined;
	let totalMs = 0;
	for (const part of match[1].matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
		const value = Number.parseFloat(part[1]!);
		const unit = part[2]!;
		totalMs += unit === "h" ? value * 3_600_000 : unit === "m" ? value * 60_000 : unit === "s" ? value * 1000 : value;
	}
	return totalMs > 0 ? Math.floor(totalMs) : undefined;
}

/**
 * Derive typed HTTP-ish status and transport facts from an ACP failure so managed
 * fallback/retry policy can classify quota, rate-limit, and auth failures. Local
 * failures (spawn errors, validation, aborts) deliberately yield no transport facts.
 */
export function classifyAgyAcpError(
	error: unknown,
	formattedMessage: string,
): { errorStatus?: number; transportFailure?: TransportFailureFacts } {
	if (isAuthRequired(error)) {
		return {
			errorStatus: 401,
			transportFailure: { kind: "transport", status: 401, providerCode: "authentication_error" },
		};
	}
	const retryAfterMs = extractAgyResetDelayMs(formattedMessage);
	const headers = retryAfterMs !== undefined ? { "retry-after-ms": String(retryAfterMs) } : undefined;
	if (AGY_QUOTA_PATTERN.test(formattedMessage)) {
		return {
			errorStatus: 429,
			transportFailure: {
				kind: "transport",
				status: 429,
				providerCode: "quota_exhausted",
				...(headers ? { headers } : {}),
			},
		};
	}
	if (AGY_RATE_LIMIT_PATTERN.test(formattedMessage)) {
		return {
			errorStatus: 429,
			transportFailure: {
				kind: "transport",
				status: 429,
				providerCode: "rate_limit_exceeded",
				...(headers ? { headers } : {}),
			},
		};
	}
	const upstream = AGY_UPSTREAM_5XX_PATTERN.exec(formattedMessage);
	if (upstream?.[1]) {
		const status = Number(upstream[1]);
		return { errorStatus: status, transportFailure: { kind: "transport", status, ...(headers ? { headers } : {}) } };
	}
	return {};
}

function applyTurnError(output: AssistantMessage, error: unknown, formattedMessage: string): void {
	output.errorMessage = formattedMessage;
	const classified = classifyAgyAcpError(error, formattedMessage);
	if (classified.errorStatus !== undefined) output.errorStatus = classified.errorStatus;
	if (classified.transportFailure) output.transportFailure = classified.transportFailure;
}

function isAuthRequired(error: unknown): boolean {
	return error instanceof RequestError && error.code === ACP_AUTH_REQUIRED_CODE;
}

function refuseAgentModeMaintenance(options: AntigravityAcpOptions | undefined): void {
	if (options?.maintenanceCall || options?.initiatorOverride === "agent") {
		throw new Error(
			"Antigravity ACP in agent mode cannot serve GJC maintenance calls (context compaction, handoff, branch summaries). Switch to bridge mode (default) or a text model.",
		);
	}
	if (!resolveSessionId(options?.providerSessionId) && !resolveSessionId(options?.sessionId)) {
		throw new Error(
			"Antigravity ACP in agent mode requires a session identity (providerSessionId). GJC utility one-shots are not supported in agent mode.",
		);
	}
}

function contextCarriesUnserializedVideo(context: Context): boolean {
	const messages = Array.isArray(context.messages) ? context.messages : [];
	return messages.some(message => {
		if (message.role === "user") return (message.videoReferences?.length ?? 0) > 0;
		if (message.role !== "toolResult") return false;
		const metadata = message.providerMetadata;
		return (
			metadata?.type === "video_file" || (metadata?.type === "video_read" && typeof metadata.output !== "string")
		);
	});
}

function refuseAgentModeVideo(context: Context): void {
	if (!contextCarriesUnserializedVideo(context)) return;
	throw new Error(
		"Antigravity ACP in agent mode cannot deliver video attachments or sampled video tool results. Switch to bridge mode (default) so GJC can send the sampled frames.",
	);
}

const AGY_ACP_INSTALL_HINT =
	"Install Antigravity CLI (https://antigravity.google) and sign in via `agy` or `agy acp --login`, or point GJC_AGY_CLI_PATH at the executable.";

function spawnFailureMessage(error: unknown): string {
	const base = errorMessage(error);
	return /ENOENT|not found|EACCES/i.test(base) ? `${base} ${AGY_ACP_INSTALL_HINT}` : base;
}

async function raceTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(value => ({ timedOut: false as const, value })),
			new Promise<{ timedOut: true }>(resolve => {
				timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

class AntigravityAcpBridge implements ProviderSessionState {
	readonly #baseArgv: readonly string[];
	readonly #cliArgs: readonly string[];
	readonly #mode: AntigravityAcpMode;
	readonly #workspaceCwd: string;
	readonly #toolCoalesceMs: number;

	#proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	#connection: AcpAgentPeer | undefined;
	#workspace: BridgeAgentWorkspace | undefined;
	#mcpServer: BridgeMcpServer | undefined;
	#childHasTools = false;

	#permissionMode: AntigravityAcpPermissionMode;
	#permissionHandler: AntigravityAcpPermissionHandler | undefined;
	#init: Promise<InitializeResponse> | undefined;
	#session: Promise<AgyAcpSessionHandle> | undefined;
	#promptCapabilities: PromptCapabilities | undefined;
	#turn: ActiveTurn | null = null;
	#stderrTail = "";
	#exitError: Error | null = null;
	#disposed = false;

	// Bridge-mode inverted tool-yield state
	#inFlightPrompt: InFlightPrompt | null = null;
	#suspendedCalls = new Map<string, SuspendedMcpCall>();
	#queuedIncomingCalls: IncomingMcpCall[] = [];
	#coalesceTimer: ReturnType<typeof setTimeout> | undefined;
	#transcriptState: BridgeTranscriptState | null = null;
	#lastUsageUpdateUsed: number | undefined;
	#latestContextSize: number | undefined;
	#activePromptModelId: string | null = null;
	#onContextWindowUpdate: ((contextWindow: number, modelId: string) => void) | undefined;

	constructor(config: {
		cliPath: string;
		cliArgs: readonly string[];
		cwd: string;
		mode: AntigravityAcpMode;
		permissionMode: AntigravityAcpPermissionMode;
		permissionHandler?: AntigravityAcpPermissionHandler;
		toolCoalesceMs?: number;
		deferProcessStart?: boolean;
	}) {
		this.#cliArgs = [...config.cliArgs];
		this.#baseArgv = [config.cliPath, ...this.#cliArgs, "acp"];
		this.#workspaceCwd = config.cwd;
		this.#mode = config.mode;
		this.#permissionMode = config.permissionMode;
		this.#permissionHandler = config.permissionHandler;
		this.#toolCoalesceMs = config.toolCoalesceMs ?? DEFAULT_TOOL_COALESCE_MS;
		if (!config.deferProcessStart) {
			this.#startProcess(false);
		}
	}

	get exitError(): Error | null {
		return this.#exitFailure();
	}

	get supportsImages(): boolean {
		return this.#promptCapabilities?.image === true;
	}

	get latestContextSize(): number | undefined {
		return this.#latestContextSize;
	}

	#spawnArgv(): string[] {
		if (this.#mode === "agent") {
			return [...this.#baseArgv];
		}
		// Keep bridge child isolated with custom tools: [] agent.
		return [
			...this.#baseArgv,
			"--process-per-session",
			"--include-default-customizations=false",
			"--agent",
			AGY_BRIDGE_AGENT_NAME,
		];
	}

	#startProcess(withMcpTools: boolean): void {
		this.#stopChildOnly();
		this.#childHasTools = withMcpTools;
		let spawnCwd = this.#workspaceCwd;
		if (this.#mode === "bridge") {
			if (withMcpTools && !this.#mcpServer) {
				this.#mcpServer = new BridgeMcpServer((name, args) => this.#handleIncomingMcpToolCall(name, args));
			} else if (!withMcpTools && this.#mcpServer) {
				this.#mcpServer.close();
				this.#mcpServer = undefined;
			}
			const mcpUrl = withMcpTools ? this.#mcpServer?.url : undefined;
			this.#workspace = new BridgeAgentWorkspace(mcpUrl);
			spawnCwd = this.#workspace.dir;
		}
		const argv = this.#spawnArgv();
		this.#stderrTail = "";
		this.#exitError = null;
		assertAgentCliCwd(spawnCwd);
		const proc = Bun.spawn(argv, {
			cwd: spawnCwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: projectSafeSpawnEnv(),
		});
		this.#proc = proc;
		const sink = proc.stdin;
		const output = new WritableStream<Uint8Array>({
			async write(chunk) {
				sink.write(chunk);
				await sink.flush();
			},
			async close() {
				await sink.end();
			},
			async abort() {
				try {
					await sink.end();
				} catch {
					// Child already closed pipe.
				}
			},
		});
		const connection = connectAcpChild(acpChildStream(output, proc.stdout), this.#client());
		this.#connection = connection;
		void this.#drainStderr(proc);
		void this.#watchExit(proc, connection);
	}

	#stopChildOnly(): void {
		this.#clearCoalesceTimer();
		this.#rejectPendingCalls(new Error("Antigravity ACP session was reset."));
		this.#inFlightPrompt = null;
		this.#activePromptModelId = null;
		this.#transcriptState = null;
		this.#init = undefined;
		this.#session = undefined;
		this.#connection = undefined;
		const proc = this.#proc;
		this.#proc = undefined;
		if (proc) {
			try {
				proc.kill();
			} catch {
				// Already exited.
			}
		}
		if (this.#workspace) {
			this.#workspace.dispose();
			this.#workspace = undefined;
		}
	}

	#stopChildIfMatches(proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined): void {
		if (proc !== undefined && this.#proc === proc) {
			this.#stopChildOnly();
		}
	}

	#exitFailure(): Error | null {
		if (this.#exitError) return this.#exitError;
		const proc = this.#proc;
		if (!proc) return null;
		const code = proc.exitCode ?? proc.signalCode;
		if (code === null) return null;
		const tail = this.#stderrTail.trim();
		return new Error(`Antigravity ACP process exited with code ${code}${tail.length > 0 ? `: ${tail}` : "."}`);
	}

	#client(): AcpClientHandlers {
		return {
			requestPermission: params => this.#handlePermission(params),
			sessionUpdate: notification => {
				const update = notification.update;
				if (update.sessionUpdate === "usage_update") {
					if (typeof update.used === "number") this.#lastUsageUpdateUsed = update.used;
					const reportedSize = normalizeReliableContextSize(update.size);
					if (reportedSize !== undefined) {
						this.#latestContextSize = reportedSize;
						if (this.#activePromptModelId) {
							try {
								this.#onContextWindowUpdate?.(reportedSize, this.#activePromptModelId);
							} catch {
								// Observer errors must not break streaming.
							}
						}
					}
				}
				const turn = this.#turn;
				if (!turn || turn.settled) return;
				turn.rearmIdle?.();
				if (this.#mode === "bridge") {
					this.#applyBridgeSessionUpdate(turn, update);
				} else {
					this.#applyAgentSessionUpdate(turn, update);
				}
			},
		};
	}

	#applyAgentSessionUpdate(turn: ActiveTurn, update: SessionNotification["update"]): void {
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content.type === "text") appendTextDelta(turn, update.content.text);
				return;
			case "agent_thought_chunk":
				if (update.content.type === "text") appendThinkingDelta(turn, update.content.text);
				return;
			case "tool_call":
				upsertAgentModeToolCall(turn, update, false);
				return;
			case "tool_call_update":
				upsertAgentModeToolCall(turn, update, true);
				return;
			default:
				return;
		}
	}

	#applyBridgeSessionUpdate(turn: ActiveTurn, update: SessionNotification["update"]): void {
		// Bridge mode owns tool calls through the suspended HTTP MCP bridge rather than ACP
		// notifications, so only text and thought deltas belong on the active turn stream.
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content.type === "text") appendTextDelta(turn, update.content.text);
				return;
			case "agent_thought_chunk":
				if (update.content.type === "text") appendThinkingDelta(turn, update.content.text);
				return;
			default:
				return;
		}
	}

	async #drainStderr(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		try {
			const decoder = new TextDecoder();
			for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
				if (this.#proc !== proc) break;
				this.#stderrTail = (this.#stderrTail + decoder.decode(chunk, { stream: true })).slice(
					-AGY_ACP_STDERR_TAIL_BYTES,
				);
			}
		} catch {
			// Diagnostics only.
		}
	}

	async #watchExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">, connection: AcpAgentPeer): Promise<void> {
		await acpChildExited(proc, connection);
		if (this.#disposed || this.#proc !== proc) return;
		const tail = this.#stderrTail.trim();
		const code = proc.exitCode ?? proc.signalCode;
		this.#exitError = new Error(
			`Antigravity ACP process exited with code ${code ?? "unknown"}${tail.length > 0 ? `: ${tail}` : "."}`,
		);
		this.#clearCoalesceTimer();
		this.#rejectPendingCalls(this.#exitError);
		this.#inFlightPrompt = null;
		this.#activePromptModelId = null;
		this.#transcriptState = null;
		const turn = this.#turn;
		if (turn && !turn.settled) {
			turn.output.stopReason = "error";
			applyTurnError(turn.output, this.#exitError, this.#exitError.message);
			settleTurn(turn, "error");
		}
	}

	async #ensureInitialized(): Promise<InitializeResponse> {
		if (!this.#connection) throw new Error("Antigravity ACP connection is not initialized.");
		this.#init ??= this.#connection.initialize({
			protocolVersion: 1,
			clientCapabilities: { fs: {}, terminal: false },
			clientInfo: { name: AGY_ACP_CLIENT_NAME, version: VERSION },
		});
		try {
			const response = await this.#init;
			this.#promptCapabilities = response.agentCapabilities?.promptCapabilities ?? undefined;
			return response;
		} catch (error) {
			this.#init = undefined;
			throw error;
		}
	}

	async #createSession(params?: { systemPromptAppend?: string; withMcp?: boolean }): Promise<AgyAcpSessionHandle> {
		await this.#ensureInitialized();
		if (!this.#connection) throw new Error("Antigravity ACP connection is not initialized.");
		const mcpServers: McpServer[] =
			params?.withMcp && this.#mcpServer
				? [
						{
							type: "http",
							name: AGY_BRIDGE_MCP_SERVER_NAME,
							url: this.#mcpServer.url,
							headers: [{ name: "Authorization", value: `Bearer ${this.#mcpServer.bearerToken}` }],
						},
					]
				: [];
		const meta =
			params?.systemPromptAppend && params.systemPromptAppend.length > 0
				? { antigravity: { systemPrompt: { append: params.systemPromptAppend } } }
				: undefined;
		type AgyNewSessionResponse = NewSessionResponse & {
			models?: AgyAcpSessionHandle["models"];
		};
		try {
			const cwd = this.#mode === "bridge" ? (this.#workspace?.dir ?? this.#workspaceCwd) : this.#workspaceCwd;
			const response = (await this.#connection.newSession({
				cwd,
				mcpServers,
				...(meta ? { _meta: meta } : {}),
			})) as AgyNewSessionResponse;
			return {
				id: response.sessionId,
				configOptions: response.configOptions ?? null,
				models: response.models ?? null,
			};
		} catch (error) {
			if (isAuthRequired(error)) {
				throw new Error(
					"Antigravity CLI is not authenticated. Run `agy` or `agy acp --login` (or set GEMINI_API_KEY) and retry.",
				);
			}
			throw error;
		}
	}

	async #ensureSession(params?: { systemPromptAppend?: string; withMcp?: boolean }): Promise<AgyAcpSessionHandle> {
		this.#session ??= this.#createSession(params);
		try {
			return await this.#session;
		} catch (error) {
			this.#session = undefined;
			throw error;
		}
	}

	async #resetAcpSession(): Promise<void> {
		this.#clearCoalesceTimer();
		this.#rejectPendingCalls(new Error("Antigravity ACP session was reset."));
		this.#activePromptModelId = null;
		let unresponsive = false;
		const sessionPromise = this.#session;
		let oldSession: AgyAcpSessionHandle | undefined;
		if (sessionPromise) {
			const lookup = await raceTimeout(
				sessionPromise.catch(() => undefined),
				100,
			);
			if (lookup.timedOut) {
				unresponsive = true;
			} else {
				oldSession = lookup.value;
			}
		}
		if (oldSession && this.#connection) {
			if (this.#inFlightPrompt) {
				const cancelReq = this.#connection.cancel({ sessionId: oldSession.id });
				const cancelOutcome = await raceTimeout(
					cancelReq.then(
						() => undefined,
						() => undefined,
					),
					AGY_ACP_CANCEL_RPC_TIMEOUT_MS,
				);
				if (cancelOutcome.timedOut) unresponsive = true;
			}
			if (!unresponsive) {
				const closeReq = this.#connection.closeSession({ sessionId: oldSession.id });
				const closeOutcome = await raceTimeout(
					closeReq.then(
						() => undefined,
						() => undefined,
					),
					AGY_ACP_CLOSE_SESSION_TIMEOUT_MS,
				);
				if (closeOutcome.timedOut) unresponsive = true;
			}
		}
		this.#inFlightPrompt = null;
		this.#session = undefined;
		this.#transcriptState = null;
		if (unresponsive) {
			this.#stopChildOnly();
		}
	}

	async discoverModels(): Promise<DiscoveredAgyModelEntry[]> {
		const session = await this.#ensureSession();
		const discovered = agyAcpExtractDiscoveredModels(session);
		if (this.#connection) {
			const closeReq = this.#connection.closeSession({ sessionId: session.id });
			await raceTimeout(
				closeReq.then(
					() => undefined,
					() => undefined,
				),
				AGY_ACP_CLOSE_SESSION_TIMEOUT_MS,
			);
		}
		return discovered;
	}

	#modelConfigOption(session: AgyAcpSessionHandle): Extract<SessionConfigOption, { type: "select" }> | undefined {
		return session.configOptions?.find(
			(candidate): candidate is Extract<SessionConfigOption, { type: "select" }> =>
				(candidate.category === "model" || candidate.id === "model") && candidate.type === "select",
		);
	}

	#thoughtConfigOption(session: AgyAcpSessionHandle): Extract<SessionConfigOption, { type: "select" }> | undefined {
		return session.configOptions?.find(
			(candidate): candidate is Extract<SessionConfigOption, { type: "select" }> =>
				(candidate.category === "thought_level" || candidate.id === "thought_level") && candidate.type === "select",
		);
	}

	async #applyModelAndThinking(
		session: AgyAcpSessionHandle,
		modelId: string,
		requestedReasoning: Effort | undefined,
	): Promise<void> {
		if (!this.#connection) return;
		const modelOpt = this.#modelConfigOption(session);
		if (modelOpt && modelId.length > 0 && modelOpt.currentValue !== modelId) {
			const offered = agyAcpSelectOptions(modelOpt.options);
			if (!offered.some(entry => entry.id === modelId)) {
				throw new Error(
					`Antigravity account does not offer model "${modelId}". Run \`agy models\` or pick a discovered agy model.`,
				);
			}
			const response = await this.#connection.setSessionConfigOption({
				sessionId: session.id,
				configId: modelOpt.id,
				value: modelId,
			});
			session.configOptions = response.configOptions;
		}

		const thoughtOpt = this.#thoughtConfigOption(session);
		if (thoughtOpt && requestedReasoning) {
			const offered = agyAcpSelectOptions(thoughtOpt.options);
			const mapped = agyAcpMapThinkingToOption(requestedReasoning, offered);
			if (mapped && thoughtOpt.currentValue !== mapped) {
				const response = await this.#connection.setSessionConfigOption({
					sessionId: session.id,
					configId: thoughtOpt.id,
					value: mapped,
				});
				session.configOptions = response.configOptions;
			}
		}
	}

	async #handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		// In bridge mode with tools: [] and GJC MCP tools, allow_once permits MCP tool invocation
		// cleanly if `agy` requests permission on `call_mcp_tool` unless explicitly denied.
		const request: AntigravityAcpPermissionRequest = {
			sessionId: params.sessionId,
			toolCallId: params.toolCall.toolCallId,
			title: params.toolCall.title ?? "",
			...(params.toolCall.kind ? { kind: params.toolCall.kind } : {}),
			...(params.toolCall.rawInput !== undefined ? { rawInput: params.toolCall.rawInput } : {}),
			options: params.options.map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
		};
		let decision: AntigravityAcpPermissionDecision | null = null;
		if (this.#permissionHandler) {
			try {
				decision = await this.#permissionHandler(request);
			} catch {
				decision = null;
			}
		} else {
			decision = agyAcpSelectPermissionOption(params.options, this.#permissionMode);
		}
		if (!decision || "cancelled" in decision) return { outcome: { outcome: "cancelled" } };
		if (!params.options.some(option => option.optionId === decision.optionId)) {
			return { outcome: { outcome: "cancelled" } };
		}
		return { outcome: { outcome: "selected", optionId: decision.optionId } };
	}

	// -----------------------------------------------------------------------
	// MCP tool-call interception & turn yielding (bridge mode)
	// -----------------------------------------------------------------------

	#clearCoalesceTimer(): void {
		if (this.#coalesceTimer !== undefined) {
			clearTimeout(this.#coalesceTimer);
			this.#coalesceTimer = undefined;
		}
	}

	#rejectPendingCalls(error: Error): void {
		for (const call of this.#suspendedCalls.values()) {
			call.reject(error);
		}
		this.#suspendedCalls.clear();
		for (const queued of this.#queuedIncomingCalls.splice(0)) {
			queued.reject(error);
		}
	}

	#handleIncomingMcpToolCall(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
		return new Promise<McpToolCallResult>((resolve, reject) => {
			if (this.#disposed || !this.#inFlightPrompt) {
				reject(new Error("Antigravity ACP turn is no longer active."));
				return;
			}
			this.#queuedIncomingCalls.push({ name, args, resolve, reject });
			const turn = this.#turn;
			if (!turn || turn.settled) {
				// A call arrived after the previous GJC turn already yielded; it stays queued
				// and will be emitted immediately when GJC enters the next stream call.
				return;
			}
			turn.rearmIdle?.();
			if (this.#toolCoalesceMs <= 0) {
				this.#flushQueuedMcpCallsToTurn();
				return;
			}
			if (this.#coalesceTimer === undefined) {
				this.#coalesceTimer = setTimeout(() => {
					this.#coalesceTimer = undefined;
					this.#flushQueuedMcpCallsToTurn();
				}, this.#toolCoalesceMs);
			}
		});
	}

	#flushQueuedMcpCallsToTurn(): void {
		const turn = this.#turn;
		if (!turn || turn.settled || this.#queuedIncomingCalls.length === 0) return;
		const batch = this.#queuedIncomingCalls.splice(0);
		for (const incoming of batch) {
			const toolCallId = `agy_tc_${crypto.randomBytes(12).toString("hex")}`;
			this.#suspendedCalls.set(toolCallId, {
				id: toolCallId,
				name: incoming.name,
				args: incoming.args,
				resolve: incoming.resolve,
				reject: incoming.reject,
			});
			emitBridgeYieldedToolCall(turn, toolCallId, incoming.name, incoming.args);
		}
		turn.pauseIdle?.();
		turn.output.stopReason = "toolUse";
		if (this.#transcriptState) {
			this.#transcriptState.committedFingerprints.push(semanticMessageFingerprint(turn.output));
		}
		settleTurn(turn, "done");
		turn.resolveYielded();
	}

	// -----------------------------------------------------------------------
	// Turn orchestration
	// -----------------------------------------------------------------------

	beginTurn(
		turn: ActiveTurn,
		model: Model<"antigravity-acp">,
		context: Context,
		options: AntigravityAcpOptions | undefined,
	): Promise<void> {
		const active = this.#turn;
		if (active && !active.settled) {
			turn.output.stopReason = "error";
			turn.output.errorMessage = "An Antigravity ACP turn is already running on this session.";
			settleTurn(turn, "error");
			return Promise.resolve();
		}
		this.#turn = turn;
		this.#permissionMode = agyAcpResolvePermissionMode(options?.antigravityAcp?.permissionMode);
		this.#permissionHandler = options?.antigravityAcp?.permissionHandler;
		this.#onContextWindowUpdate = options?.antigravityAcp?.onContextWindowUpdate;
		return this.#mode === "bridge"
			? this.#runBridgeTurn(turn, model, context, options)
			: this.#runAgentTurn(turn, model, context, options);
	}

	async #runAgentTurn(
		turn: ActiveTurn,
		model: Model<"antigravity-acp">,
		context: Context,
		options: AntigravityAcpOptions | undefined,
	): Promise<void> {
		const { output } = turn;
		turn.stream.push({ type: "start", partial: output });
		try {
			refuseAgentModeMaintenance(options);
			refuseAgentModeVideo(context);
		} catch (error) {
			output.stopReason = "error";
			output.errorMessage = errorMessage(error);
			settleTurn(turn, "error");
			if (this.#turn === turn) this.#turn = null;
			return;
		}
		if (!this.#proc) this.#startProcess(false);
		const procAtTurn = this.#proc;

		const startedAt = Date.now();
		const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
		const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
		let watchdog: ReturnType<typeof setTimeout> | undefined;
		const arm = (budgetMs: number | undefined, label: string) => {
			if (watchdog !== undefined) clearTimeout(watchdog);
			if (budgetMs === undefined || !Number.isFinite(budgetMs) || budgetMs <= 0) return;
			watchdog = setTimeout(() => {
				void this.cancelTurn(new Error(`Antigravity ACP ${label} timed out after ${budgetMs}ms`));
			}, budgetMs);
		};
		const onAbort = () => {
			void this.cancelTurn();
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const exited = this.#exitFailure();
			if (exited) throw exited;
			if (options?.signal?.aborted) {
				output.stopReason = "aborted";
				settleTurn(turn, "aborted");
				return;
			}
			arm(firstEventTimeoutMs, "first-agent-update");
			const handshake = this.#ensureSession();
			void handshake.catch(() => undefined);
			const session = await Promise.race([handshake, turn.cancellation.then(() => null)]);
			if (session === null || turn.settled) {
				if (session === null) this.#stopChildIfMatches(procAtTurn);
				return;
			}
			const applyReq = this.#applyModelAndThinking(session, model.id, options?.reasoning);
			void applyReq.catch(() => undefined);
			const applyOutcome = await Promise.race([
				applyReq.then(() => "ok" as const),
				turn.cancellation.then(() => "cancelled" as const),
			]);
			if (applyOutcome === "cancelled" || turn.settled) {
				if (applyOutcome === "cancelled") this.#stopChildIfMatches(procAtTurn);
				return;
			}
			const blocks = agyAcpPromptBlocks(
				{ ...context, messages: acpRequestMessages(model, context, "agent") },
				this.supportsImages,
			);
			if (blocks.length === 0) {
				throw new Error(
					"Antigravity ACP turns require a user message to forward; an empty prompt is not sent to the agent.",
				);
			}
			this.#lastUsageUpdateUsed = undefined;
			this.#activePromptModelId = model.id;
			arm(idleTimeoutMs, "agent-update");
			turn.rearmIdle = () => arm(idleTimeoutMs, "agent-update");
			const dispatchAdmission = invokeProviderDispatch(
				options?.onProviderDispatch,
				acpProviderDispatch(model.api, model.baseUrl),
			);
			void dispatchAdmission.catch(() => undefined);
			const finalizeDispatch = await Promise.race([dispatchAdmission, turn.cancellation.then(() => null)]);
			if (finalizeDispatch === null || turn.settled) {
				if (finalizeDispatch === null) this.#stopChildIfMatches(procAtTurn);
				return;
			}
			finalizeProviderDispatch(finalizeDispatch);
			const promptCall = this.#connection!.prompt({ sessionId: session.id, prompt: blocks });
			void promptCall.catch(() => undefined);
			this.#inFlightPrompt = { promise: promptCall, sessionId: session.id };
			const outcome = await Promise.race([
				promptCall.then(response => ({ response })),
				turn.cancellation.then(() => null),
			]);
			this.#inFlightPrompt = null;
			if (outcome === null || turn.settled) {
				if (outcome === null) this.#stopChildIfMatches(procAtTurn);
				return;
			}
			closeTextBlock(turn);
			closeThinkingBlock(turn);
			if (turn.cancelRequested || options?.signal?.aborted) {
				const cancelReason = turn.cancelReason;
				output.stopReason = cancelReason ? "error" : "aborted";
				if (cancelReason) output.errorMessage = errorMessage(cancelReason);
				settleTurn(turn, cancelReason ? "error" : "aborted");
				return;
			}
			if (outcome.response === null) {
				throw new Error(
					"Antigravity ACP returned an invalid session/prompt response: expected an object, got null.",
				);
			}
			applyUsageFromPrompt(turn, outcome.response, this.#lastUsageUpdateUsed);
			output.stopReason = agyAcpStopReason(outcome.response.stopReason);
			if (output.stopReason === "length") {
				output.errorMessage = "Antigravity ended the turn at its own turn or token limit.";
			}
			output.duration = Date.now() - startedAt;
			settleTurn(turn, "done");
		} catch (error) {
			closeTextBlock(turn);
			closeThinkingBlock(turn);
			const mapped = (await this.#settledExitFailure()) ?? error;
			if (!turn.settled) {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				applyTurnError(output, mapped, spawnFailureMessage(mapped));
				markLocalDispatchRefusal(output, mapped);
				settleTurn(turn, output.stopReason === "aborted" ? "aborted" : "error");
			}
		} finally {
			if (watchdog !== undefined) clearTimeout(watchdog);
			this.#activePromptModelId = null;
			turn.rearmIdle = undefined;
			options?.signal?.removeEventListener("abort", onAbort);
			if (this.#turn === turn) {
				this.#inFlightPrompt = null;
				this.#turn = null;
			}
		}
	}

	async #runBridgeTurn(
		turn: ActiveTurn,
		model: Model<"antigravity-acp">,
		context: Context,
		options: AntigravityAcpOptions | undefined,
	): Promise<void> {
		const { output } = turn;
		turn.stream.push({ type: "start", partial: output });

		const startedAt = Date.now();
		const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
		const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
		let watchdog: ReturnType<typeof setTimeout> | undefined;
		const pauseIdle = () => {
			if (watchdog !== undefined) {
				clearTimeout(watchdog);
				watchdog = undefined;
			}
		};
		const arm = (budgetMs: number | undefined, label: string) => {
			pauseIdle();
			if (budgetMs === undefined || !Number.isFinite(budgetMs) || budgetMs <= 0) return;
			watchdog = setTimeout(() => {
				void this.cancelTurn(new Error(`Antigravity ACP ${label} timed out after ${budgetMs}ms`));
			}, budgetMs);
		};
		turn.pauseIdle = pauseIdle;
		turn.rearmIdle = () => arm(idleTimeoutMs, "agent-update");
		const onAbort = () => {
			void this.cancelTurn();
		};
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			if (options?.signal?.aborted) {
				output.stopReason = "aborted";
				settleTurn(turn, "aborted");
				return;
			}

			const messages = Array.isArray(context.messages) ? context.messages : [];
			const projectedMessages = acpRequestMessages(model, context, "bridge");
			const { hash: toolsHash, mcpTools } = computeToolsSignature(context.tools);
			const hasTools = mcpTools.length > 0;
			const systemPromptHash = hashText(serializeSystemPrompt(context.systemPrompt));
			const reasoningKey = options?.reasoning ?? "";

			// Ensure child process matches whether tools/MCP are active (and restarts when tool definitions change).
			const toolsetChanged = this.#transcriptState !== null && this.#transcriptState.toolsHash !== toolsHash;
			if (!this.#proc || this.#exitFailure() || this.#childHasTools !== hasTools || toolsetChanged) {
				this.#startProcess(hasTools);
			}
			let procAtTurn = this.#proc;
			if (hasTools && this.#mcpServer) {
				this.#mcpServer.setTools(mcpTools);
			}
			const exited = this.#exitFailure();
			if (exited) throw exited;

			const state = this.#transcriptState;
			const prefixMatches =
				state !== null &&
				messages.length >= state.committedFingerprints.length &&
				state.committedFingerprints.every((fp, index) => semanticMessageFingerprint(messages[index]!) === fp);
			const tail = state && prefixMatches ? messages.slice(state.committedFingerprints.length) : [];

			// Path 1: Resume an in-flight ACP prompt after GJC executed yielded tool calls.
			const canResumeSuspendedTools =
				this.#inFlightPrompt !== null &&
				this.#suspendedCalls.size > 0 &&
				state !== null &&
				prefixMatches &&
				state.systemPromptHash === systemPromptHash &&
				state.toolsHash === toolsHash &&
				state.modelId === model.id &&
				state.reasoningKey === reasoningKey &&
				tail.length >= this.#suspendedCalls.size &&
				tail.every(msg => msg.role === "toolResult");

			if (canResumeSuspendedTools && state) {
				const byId = new Map<string, ToolResultMessage>();
				for (const msg of tail) {
					if (msg.role === "toolResult") byId.set(msg.toolCallId, msg);
				}
				const allCovered = [...this.#suspendedCalls.keys()].every(id => byId.has(id));
				if (allCovered) {
					const start = messages.length - tail.length;
					for (let offset = 0; offset < tail.length; offset++) {
						const raw = messages[start + offset]!;
						state.committedFingerprints.push(semanticMessageFingerprint(raw));
						const projected = projectedMessages[start + offset];
						if (projected?.role === "toolResult") byId.set(projected.toolCallId, projected);
					}
					arm(idleTimeoutMs, "agent-update");
					for (const [id, pending] of this.#suspendedCalls) {
						this.#suspendedCalls.delete(id);
						const toolResult = byId.get(id)!;
						pending.resolve(toolResultToMcpResult(toolResult));
					}
					// If another queued MCP call arrived while GJC ran tools, emit it immediately.
					if (this.#queuedIncomingCalls.length > 0) {
						this.#flushQueuedMcpCallsToTurn();
						if (turn.settled) return;
					}
					await this.#awaitInFlightPromptOrYield(
						turn,
						this.#inFlightPrompt!,
						procAtTurn,
						startedAt,
						options?.signal,
					);
					return;
				}
			}

			// Path 2: Normal multi-turn continuation (same prefix + systemPrompt + tools + new user/dev message(s)).
			const canContinueSession =
				this.#inFlightPrompt === null &&
				this.#session !== undefined &&
				state !== null &&
				prefixMatches &&
				state.systemPromptHash === systemPromptHash &&
				state.toolsHash === toolsHash &&
				tail.length > 0 &&
				tail.every(msg => msg.role === "user" || msg.role === "developer");

			let session: AgyAcpSessionHandle | null;
			let promptBlocks: ContentBlock[];
			if (canContinueSession && state) {
				arm(firstEventTimeoutMs, "first-agent-update");
				const handshake = this.#ensureSession();
				void handshake.catch(() => undefined);
				session = await Promise.race([handshake, turn.cancellation.then(() => null)]);
				if (session === null || turn.settled) {
					if (session === null) this.#stopChildIfMatches(procAtTurn);
					return;
				}
				const applyReq = this.#applyModelAndThinking(session, model.id, options?.reasoning);
				void applyReq.catch(() => undefined);
				const applyOutcome = await Promise.race([
					applyReq.then(() => "ok" as const),
					turn.cancellation.then(() => "cancelled" as const),
				]);
				if (applyOutcome === "cancelled" || turn.settled) {
					if (applyOutcome === "cancelled") this.#stopChildIfMatches(procAtTurn);
					return;
				}
				state.modelId = model.id;
				state.reasoningKey = reasoningKey;
				promptBlocks = [];
				const tailStart = messages.length - tail.length;
				for (let offset = 0; offset < tail.length; offset++) {
					const msg = tail[offset]!;
					const projected = projectedMessages[tailStart + offset] ?? msg;
					if (projected.role === "user" || projected.role === "developer") {
						promptBlocks.push(...agyAcpMessageBlocks(projected, this.supportsImages));
					}
					state.committedFingerprints.push(semanticMessageFingerprint(msg));
				}
			} else {
				// Path 3: Fresh session or divergence (provider switch, compaction, rewind, steering, or tools change).
				if (this.#session !== undefined || this.#inFlightPrompt !== null) {
					await this.#resetAcpSession();
				}
				if (turn.settled) return;
				if (!this.#proc) {
					this.#startProcess(hasTools);
					procAtTurn = this.#proc;
					if (hasTools && this.#mcpServer) {
						this.#mcpServer.setTools(mcpTools);
					}
				}
				arm(firstEventTimeoutMs, "first-agent-update");
				const systemPromptAppend = buildBridgeSystemPromptAppend(
					context.systemPrompt,
					this.#workspaceCwd,
					mcpTools,
				);
				const handshake = this.#ensureSession({ systemPromptAppend, withMcp: hasTools });
				void handshake.catch(() => undefined);
				session = await Promise.race([handshake, turn.cancellation.then(() => null)]);
				if (session === null || turn.settled) {
					if (session === null) this.#stopChildIfMatches(procAtTurn);
					return;
				}
				const applyReq = this.#applyModelAndThinking(session, model.id, options?.reasoning);
				void applyReq.catch(() => undefined);
				const applyOutcome = await Promise.race([
					applyReq.then(() => "ok" as const),
					turn.cancellation.then(() => "cancelled" as const),
				]);
				if (applyOutcome === "cancelled" || turn.settled) {
					if (applyOutcome === "cancelled") this.#stopChildIfMatches(procAtTurn);
					return;
				}
				promptBlocks = buildReplayPromptBlocks(projectedMessages, this.supportsImages);
				this.#transcriptState = {
					systemPromptHash,
					toolsHash,
					hasTools,
					modelId: model.id,
					reasoningKey,
					committedFingerprints: messages.map(semanticMessageFingerprint),
				};
			}

			if (promptBlocks.length === 0) {
				throw new Error(
					"Antigravity ACP turns require a user message to forward; an empty prompt is not sent to the agent.",
				);
			}

			this.#lastUsageUpdateUsed = undefined;
			this.#activePromptModelId = model.id;
			arm(idleTimeoutMs, "agent-update");
			const dispatchAdmission = invokeProviderDispatch(
				options?.onProviderDispatch,
				acpProviderDispatch(model.api, model.baseUrl),
			);
			void dispatchAdmission.catch(() => undefined);
			const finalizeDispatch = await Promise.race([dispatchAdmission, turn.cancellation.then(() => null)]);
			if (finalizeDispatch === null || turn.settled) {
				if (finalizeDispatch === null) this.#stopChildIfMatches(procAtTurn);
				return;
			}
			finalizeProviderDispatch(finalizeDispatch);
			const promptPromise = this.#connection!.prompt({ sessionId: session.id, prompt: promptBlocks });
			void promptPromise.catch(() => undefined);
			const inFlight: InFlightPrompt = { promise: promptPromise, sessionId: session.id };
			this.#inFlightPrompt = inFlight;

			await this.#awaitInFlightPromptOrYield(turn, inFlight, procAtTurn, startedAt, options?.signal);
		} catch (error) {
			closeTextBlock(turn);
			closeThinkingBlock(turn);
			const mapped = (await this.#settledExitFailure()) ?? error;
			if (!turn.settled) {
				output.stopReason = options?.signal?.aborted ? "aborted" : "error";
				applyTurnError(output, mapped, spawnFailureMessage(mapped));
				markLocalDispatchRefusal(output, mapped);
				settleTurn(turn, output.stopReason === "aborted" ? "aborted" : "error");
			}
			this.#inFlightPrompt = null;
			this.#activePromptModelId = null;
			this.#rejectPendingCalls(new Error(errorMessage(mapped)));
		} finally {
			pauseIdle();
			turn.rearmIdle = undefined;
			turn.pauseIdle = undefined;
			options?.signal?.removeEventListener("abort", onAbort);
			if (this.#turn === turn) this.#turn = null;
		}
	}

	async #awaitInFlightPromptOrYield(
		turn: ActiveTurn,
		inFlight: InFlightPrompt,
		procAtTurn: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined,
		startedAt: number,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const outcome = await Promise.race([
			inFlight.promise.then(response => ({ kind: "prompt" as const, response })),
			turn.yielded.then(() => ({ kind: "yielded" as const })),
			turn.cancellation.then(() => ({ kind: "cancelled" as const })),
		]);
		if (outcome.kind === "yielded") {
			turn.output.duration = Date.now() - startedAt;
			return;
		}
		if (outcome.kind === "cancelled") {
			this.#inFlightPrompt = null;
			this.#activePromptModelId = null;
			this.#stopChildIfMatches(procAtTurn);
			return;
		}
		// Flush any final queued MCP tool calls before settling if they arrived right at completion.
		if (this.#queuedIncomingCalls.length > 0 && !turn.settled) {
			this.#flushQueuedMcpCallsToTurn();
			if (turn.settled) return;
		}
		this.#inFlightPrompt = null;
		this.#activePromptModelId = null;
		this.#rejectPendingCalls(new Error("Antigravity ACP prompt completed."));
		if (turn.settled) return;
		closeTextBlock(turn);
		closeThinkingBlock(turn);
		if (turn.cancelRequested || signal?.aborted) {
			const cancelReason = turn.cancelReason;
			turn.output.stopReason = cancelReason ? "error" : "aborted";
			if (cancelReason) turn.output.errorMessage = errorMessage(cancelReason);
			settleTurn(turn, cancelReason ? "error" : "aborted");
			return;
		}
		if (outcome.response === null) {
			throw new Error("Antigravity ACP returned an invalid session/prompt response: expected an object, got null.");
		}
		applyUsageFromPrompt(turn, outcome.response, this.#lastUsageUpdateUsed);
		turn.output.stopReason = agyAcpStopReason(outcome.response.stopReason);
		if (turn.output.stopReason === "length") {
			turn.output.errorMessage = "Antigravity ended the turn at its own turn or token limit.";
		}
		turn.output.duration = Date.now() - startedAt;
		if (this.#transcriptState) {
			this.#transcriptState.committedFingerprints.push(semanticMessageFingerprint(turn.output));
		}
		settleTurn(turn, "done");
	}

	async #settledExitFailure(): Promise<Error | null> {
		const immediate = this.#exitFailure();
		if (immediate) return immediate;
		if (!this.#proc) return null;
		await Promise.race([this.#proc.exited, Bun.sleep(250)]);
		return this.#exitFailure();
	}

	/** Cancel the in-flight turn: unblock suspended MCP calls, notify the agent best-effort, and settle the stream. */
	async cancelTurn(reason?: Error): Promise<void> {
		const turn = this.#turn;
		if (turn) {
			turn.cancelRequested = true;
			if (reason && !turn.cancelReason) turn.cancelReason = reason;
		}
		const procAtCancel = this.#proc;
		const inFlight = this.#inFlightPrompt;
		this.#clearCoalesceTimer();
		const effectiveReason = turn?.cancelReason ?? reason;
		const cancelError = effectiveReason ?? new Error("Antigravity ACP turn was cancelled.");
		this.#rejectPendingCalls(cancelError);
		this.#inFlightPrompt = null;
		this.#activePromptModelId = null;
		let unresponsive = false;
		let session: AgyAcpSessionHandle | undefined;
		if (this.#session) {
			const lookup = await raceTimeout(
				this.#session.catch(() => undefined),
				AGY_ACP_CANCEL_DELIVERY_GRACE_MS,
			);
			if (lookup.timedOut) {
				unresponsive = true;
			} else {
				session = lookup.value;
			}
		}
		if (session && this.#connection) {
			const cancelReq = this.#connection.cancel({ sessionId: session.id });
			void cancelReq.catch(() => undefined);
			const cancelOutcome = await raceTimeout(
				cancelReq.then(
					() => undefined,
					() => undefined,
				),
				AGY_ACP_CANCEL_RPC_TIMEOUT_MS,
			);
			if (cancelOutcome.timedOut) {
				unresponsive = true;
			}
		}
		if (!unresponsive && inFlight !== null) {
			const ack = await raceTimeout(
				inFlight.promise.then(
					() => undefined,
					() => undefined,
				),
				AGY_ACP_CANCEL_ACK_GRACE_MS,
			);
			if (ack.timedOut) {
				unresponsive = true;
			}
		}
		this.#transcriptState = null;
		if (unresponsive) {
			this.#stopChildIfMatches(procAtCancel);
		}
		turn?.requestCancellation();
		if (turn && !turn.settled) {
			closeTextBlock(turn);
			closeThinkingBlock(turn);
			turn.output.stopReason = effectiveReason ? "error" : "aborted";
			if (effectiveReason) turn.output.errorMessage = errorMessage(effectiveReason);
			settleTurn(turn, effectiveReason ? "error" : "aborted");
		}
	}

	close(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		const turn = this.#turn;
		if (turn && !turn.settled) {
			turn.output.stopReason = "aborted";
			settleTurn(turn, "aborted");
		}
		this.#stopChildOnly();
		if (this.#mcpServer) {
			this.#mcpServer.close();
			this.#mcpServer = undefined;
		}
	}
}

// ---------------------------------------------------------------------------
// Provider entry points
// ---------------------------------------------------------------------------

function createTurn(model: Model<"antigravity-acp">): ActiveTurn {
	const stream = new AssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "antigravity-acp" as Api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const cancellation = Promise.withResolvers<void>();
	const yielded = Promise.withResolvers<void>();
	return {
		stream,
		output,
		textIndex: null,
		thinkingIndex: null,
		toolCallIndexes: new Map(),
		settled: false,
		cancelRequested: false,
		cancelReason: undefined,
		cancellation: cancellation.promise,
		requestCancellation: cancellation.resolve,
		yielded: yielded.promise,
		resolveYielded: yielded.resolve,
		rearmIdle: undefined,
		pauseIdle: undefined,
	};
}

function resolveBridge(config: {
	streamOptions: AntigravityAcpOptions | undefined;
	conversationId: string | undefined;
}): {
	bridge: AntigravityAcpBridge;
	owned: boolean;
} {
	const acp = config.streamOptions?.antigravityAcp;
	const cliPath = agyAcpResolveCliPath(acp?.cliPath);
	const cliArgs = acp?.cliArgs ?? [];
	const mode = agyAcpResolveMode(acp?.mode);
	const cwd = acp?.cwd ?? process.cwd();
	const isMaintenance = mode === "bridge" && config.streamOptions?.maintenanceCall === true;
	const argv = [cliPath, ...cliArgs, "acp"];
	const spawn = () =>
		new AntigravityAcpBridge({
			cliPath,
			cliArgs,
			cwd,
			mode,
			permissionMode: agyAcpResolvePermissionMode(acp?.permissionMode),
			permissionHandler: acp?.permissionHandler,
			toolCoalesceMs: acp?.toolCoalesceMs,
			deferProcessStart: mode === "bridge",
		});
	const stateMap = config.streamOptions?.providerSessionState;
	if (!stateMap || isMaintenance) return { bridge: spawn(), owned: true };
	const key = agyAcpBridgeIdentity(config.conversationId, mode, cwd, argv);
	const existing = stateMap.get(key);
	if (existing instanceof AntigravityAcpBridge && !existing.exitError) {
		return { bridge: existing, owned: false };
	}
	if (existing) existing.close();
	const prefix = `antigravity-acp:${config.conversationId ?? "ephemeral"}:`;
	for (const [candidateKey, candidate] of stateMap) {
		if (candidateKey === key || !candidateKey.startsWith(prefix)) continue;
		stateMap.delete(candidateKey);
		if (candidate instanceof AntigravityAcpBridge) candidate.close();
	}
	const created = spawn();
	stateMap.set(key, created);
	return { bridge: created, owned: false };
}

export const streamAntigravityAcp: (
	model: Model<"antigravity-acp">,
	context: Context,
	options?: AntigravityAcpOptions,
) => AssistantMessageEventStreamType = (model, context, options) => {
	try {
		const conversationId = resolveSessionId(options?.providerSessionId) ?? resolveSessionId(options?.sessionId);
		const { bridge, owned } = resolveBridge({ streamOptions: options, conversationId });
		const turn = createTurn(model);
		const settled = bridge.beginTurn(turn, model, context, options);
		if (owned) {
			void settled.then(
				() => bridge.close(),
				() => bridge.close(),
			);
		}
		return turn.stream;
	} catch (error) {
		const turn = createTurn(model);
		turn.output.stopReason = "error";
		applyTurnError(turn.output, error, spawnFailureMessage(error));
		settleTurn(turn, "error");
		return turn.stream;
	}
};

/**
 * Discover available Antigravity models and their supported thinking efforts over
 * official `agy acp`. Returns `null` when the CLI is missing, unauthenticated, or
 * advertises no models.
 */
export async function fetchAntigravityAcpModels(
	config: { cliPath?: string; cliArgs?: readonly string[]; cwd?: string } = {},
): Promise<Model<"antigravity-acp">[] | null> {
	const cliPath = agyAcpResolveCliPath(config.cliPath);
	const bridge = (() => {
		try {
			return new AntigravityAcpBridge({
				cliPath,
				cliArgs: config.cliArgs ?? [],
				cwd: config.cwd ?? process.cwd(),
				// Discovery spawns standard `<cli> acp` cleanly so mock fixtures & real CLI share one surface.
				mode: "agent",
				permissionMode: "deny",
			});
		} catch {
			return null;
		}
	})();
	if (!bridge) return null;
	try {
		const entries = await bridge.discoverModels();
		if (entries.length === 0) return null;
		const input = bridge.supportsImages ? (["text", "image"] as const) : (["text"] as const);
		return entries.map(entry => {
			const thinking: ThinkingConfig | undefined =
				entry.efforts.length > 0
					? {
							mode: "effort",
							levels: entry.efforts,
							minLevel: entry.efforts[0]!,
							maxLevel: entry.efforts[entry.efforts.length - 1]!,
						}
					: undefined;
			return {
				id: entry.id,
				name: entry.name,
				api: "antigravity-acp",
				provider: "agy",
				baseUrl: AGY_ACP_BASE_URL,
				reasoning: entry.efforts.length > 0,
				...(thinking ? { thinking } : {}),
				input: [...input],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: entry.contextWindow,
				maxTokens: AGY_ACP_MAX_TOKENS,
			};
		});
	} catch {
		return null;
	} finally {
		bridge.close();
	}
}
