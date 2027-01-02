/**
 * Generate session titles with the `default` model role.
 */
import * as path from "node:path";

import type { AgentMessage } from "@gajae-code/agent-core";
import { type Api, type AssistantMessage, completeSimple, type Model, type Tool } from "@gajae-code/ai/core";
import { logger, prompt, redactCrashSecrets } from "@gajae-code/utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import titleSystemPrompt from "../prompts/system/title-system.md" with { type: "text" };
import { collectEnvSecrets, createSecretObfuscator, loadSecretsWithStatus } from "../secrets";
import type { SessionManager } from "../session/session-manager";
import { syncCmuxWorkspaceTitle } from "./cmux-workspace";
import { syncHerdrPaneTitle } from "./herdr-pane";

const TITLE_SYSTEM_PROMPT = prompt.render(titleSystemPrompt);

const DEFAULT_TERMINAL_TITLE = "GJC";
const TERMINAL_TITLE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

const MAX_TITLE_CONVERSATION_MESSAGES = 6;
const MAX_TITLE_MESSAGE_CHARS = 400;

const MAX_INPUT_CHARS = 2000;
const TITLE_MAX_TOKENS = 30;
const REASONING_SAFE_MAX_TOKENS = 1024;
const SET_TITLE_TOOL_NAME = "set_title";

// Some models (notably cursor/composer-*) ignore the forced set_title tool call
// and instead emit a long free-text narrative. Without the tool call we fall back
// to the plain text, so cap its length: a real 3-6 word title never exceeds these.
// Beyond the cap we treat the response as a non-title hallucination and reject it.
const MAX_TITLE_CHARS = 80;
const MAX_TITLE_WORDS = 12;

/** Text of one user message's content: the string itself, or its text blocks joined by newlines. */
function userMessageText(content: string | readonly { type: string; text?: unknown }[]): string {
	if (typeof content === "string") return content;
	return content
		.filter(block => block.type === "text" && typeof block.text === "string")
		.map(block => block.text as string)
		.join("\n");
}

/** Non-blank user message texts, oldest first, untrimmed so the obfuscator sees edge whitespace. */
function liveUserMessageTexts(messages: readonly AgentMessage[]): string[] {
	const texts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		const text = userMessageText(message.content);
		if (text.trim()) texts.push(text);
	}
	return texts;
}

/**
 * Format user message texts into a bounded conversation digest. Messages are selected first
 * (the first plus the latest ones), and only the kept messages are obfuscated, each on its full
 * text before the per-message character cut so a secret cannot be split by that cut.
 */
function formatUserMessagesForTitle(
	userMessages: readonly string[],
	obfuscateText?: (text: string) => string,
): string | undefined {
	if (userMessages.length === 0) return undefined;
	// Select retained messages first, then obfuscate only the selected messages.
	const keptMessages =
		userMessages.length > MAX_TITLE_CONVERSATION_MESSAGES
			? [userMessages[0]!, ...userMessages.slice(-(MAX_TITLE_CONVERSATION_MESSAGES - 1))]
			: userMessages;
	const preparedMessages = keptMessages
		.map(message => (obfuscateText ? obfuscateText(message) : message).trim())
		.filter(message => message.length > 0);
	if (preparedMessages.length === 0) return undefined;
	// Reserve separator and ellipsis room so the digest is already within the
	// generator's MAX_INPUT_CHARS bound; its existing truncation is a no-op here.
	const maxMessageChars = Math.min(
		MAX_TITLE_MESSAGE_CHARS,
		Math.floor((MAX_INPUT_CHARS - (preparedMessages.length - 1) - preparedMessages.length) / preparedMessages.length),
	);
	return preparedMessages
		.map(message => (message.length > maxMessageChars ? `${message.slice(0, maxMessageChars)}…` : message))
		.join("\n");
}

/**
 * Build a bounded conversation digest for title regeneration. Regeneration
 * reads several messages so a throwaway first prompt can be corrected, while
 * the automatic first-message path intentionally uses only its initial input.
 */
export function buildConversationTitleInput(
	messages: readonly AgentMessage[],
	obfuscateText?: (text: string) => string,
): string | undefined {
	return formatUserMessagesForTitle(liveUserMessageTexts(messages), obfuscateText);
}

/**
 * Whether persisted history can be used as title input under current settings. When secret
 * obfuscation is enabled, the source project's secret policy for old persisted entries cannot
 * be recovered after a session move, so only live user messages are eligible.
 */
export function titlePersistedHistoryAllowed(settings: Settings): boolean {
	const reader = settings as Partial<Pick<Settings, "get">>;
	return typeof reader.get !== "function" || reader.get("secrets.enabled") !== true;
}

/**
 * Whether a compaction or branch summary can be used as title input. Persisted summaries carry no
 * verifiable origin secret-policy or secret-inventory provenance: a fresh session can still hold a
 * summary written before protection was enabled or before a secret was rotated/removed, and current
 * inventory redaction cannot recover a removed value. Reject summary fallback whenever secret
 * protection is enabled; live and persisted user text rules still apply while secrets are disabled.
 */
export function titleSummaryFallbackAllowed(
	settings: Settings,
	_sessionManager?: { isTitleHistoryPolicyCurrent?: () => boolean },
): boolean {
	return titlePersistedHistoryAllowed(settings);
}

/**
 * Title input for `/rename` without an argument. After compaction the live context may hold no
 * user message, so this falls back, in order, to the user text persisted on the active branch
 * (cold-spilled entries skipped, only text payloads resolved) and then to the newest compaction or branch
 * summary in the live context.
 */
export function buildConversationTitleInputWithFallback(
	messages: readonly AgentMessage[],
	sessionManager: Pick<SessionManager, "getActiveBranchUserTexts"> | undefined,
	obfuscateText?: (text: string) => string,
	options: { allowPersistedUserText?: boolean; allowSummaryFallback?: boolean } = {},
): string | undefined {
	const live = buildConversationTitleInput(messages, obfuscateText);
	if (live) return live;

	// Read only the bounded eligible active-branch user text, filtering evicted entries
	// before resolving any payloads, while preserving persisted-user-before-summary precedence.
	const persisted =
		options.allowPersistedUserText !== false && sessionManager
			? formatUserMessagesForTitle(sessionManager.getActiveBranchUserTexts(), obfuscateText)
			: undefined;
	if (persisted) return persisted;
	if (options.allowSummaryFallback === false) return undefined;

	// Select the latest eligible active-path summary so the generated title reflects
	// the current context. Active-path summaries are oldest first, so iterate backwards
	// and select the first (newest) match found.
	let newestSummary: string | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "compactionSummary" && message.role !== "branchSummary") continue;
		const summary = (obfuscateText ? obfuscateText(message.summary) : message.summary).trim();
		if (!summary) continue;
		newestSummary = summary;
		break;
	}
	return newestSummary
		? newestSummary.length > MAX_INPUT_CHARS
			? `${newestSummary.slice(0, MAX_INPUT_CHARS)}…`
			: newestSummary
		: undefined;
}

const setTitleTool: Tool = {
	name: SET_TITLE_TOOL_NAME,
	description: "Set the generated session title.",
	parameters: {
		type: "object",
		properties: {
			title: {
				type: "string",
				description: "A concise 3-6 word title for the session.",
			},
		},
		required: ["title"],
		additionalProperties: false,
	},
};

function getTitleModel(
	registry: ModelRegistry,
	settings: Settings,
	currentModel?: Model<Api>,
	credentialSessionId?: string,
): Model<Api> | undefined {
	const availableModels = registry.getAvailable(credentialSessionId);
	if (availableModels.length === 0) return undefined;

	const titleModel = resolveRoleSelection(
		["default"],
		settings,
		availableModels,
		registry,
		credentialSessionId,
	)?.model;
	if (titleModel) return titleModel;

	if (currentModel) return currentModel;

	return undefined;
}

/**
 * Obfuscate the full title input, then truncate, then wrap.
 * A secret that crosses the character cap is replaced before the cut, and the
 * `<user-message>` fence stays outside the truncated body.
 */
export function prepareTitleOutboundText(firstMessage: string, obfuscateText?: (text: string) => string): string {
	const source = obfuscateText ? obfuscateText(firstMessage) : firstMessage;
	const truncated = source.length > MAX_INPUT_CHARS ? `${source.slice(0, MAX_INPUT_CHARS)}…` : source;
	return `<user-message>\n${truncated}\n</user-message>`;
}

export interface TitleInputObfuscatorResult {
	obfuscate?: (text: string) => string;
	/** True when configured secret loading failed, so provider input must be withheld. */
	failed: boolean;
}

export async function titleInputObfuscatorWithStatus(
	settings: Settings,
	activeCwd?: string,
): Promise<TitleInputObfuscatorResult> {
	const reader = settings as Partial<Pick<Settings, "get" | "getCwd" | "getAgentDir">>;
	if (typeof reader.get !== "function" || reader.get("secrets.enabled") !== true) return { failed: false };
	const cwd = activeCwd ?? (typeof reader.getCwd === "function" ? reader.getCwd() : process.cwd());
	const agentDir = typeof reader.getAgentDir === "function" ? reader.getAgentDir() : cwd;
	const loaded = await loadSecretsWithStatus(cwd, agentDir);
	if (loaded.failed) return { failed: true };
	const entries = [...collectEnvSecrets(), ...loaded.entries];
	if (entries.length === 0) return { failed: false };
	const obfuscator = createSecretObfuscator(entries);
	if (!obfuscator.hasSecrets()) return { failed: false };
	return { obfuscate: text => obfuscator.obfuscate(text), failed: false };
}

export async function titleInputObfuscator(
	settings: Settings,
	activeCwd?: string,
): Promise<((text: string) => string) | undefined> {
	return (await titleInputObfuscatorWithStatus(settings, activeCwd)).obfuscate;
}

/**
 * Generate a title for a session based on the provided user-message input.
 * Automatic titles pass the first user message; regeneration passes a bounded
 * conversation digest.
 *
 * @param firstMessage The first user message or bounded conversation digest
 * @param registry Model registry
 * @param settings Settings used to resolve the `default` model role
 * @param sessionId Optional session id for sticky API key selection
 * @param currentModel Current model (used to derive title model)
 * @param metadataResolver Optional resolver evaluated after credential selection
 *   to produce request metadata (e.g. user_id for session attribution). Using a
 *   resolver instead of a pre-evaluated value ensures the metadata's account_uuid
 *   reflects the credential actually selected for this request.
 * @param activeCwd Active session cwd for project-scoped secret lookup.
 */
export async function generateSessionTitle(
	firstMessage: string,
	registry: ModelRegistry,
	settings: Settings,
	sessionId?: string,
	currentModel?: Model<Api>,
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined,
	activeCwd?: string,
): Promise<string | null> {
	const model = getTitleModel(registry, settings, currentModel, sessionId);
	if (!model) {
		logger.debug("title-generator: no title model found");
		return null;
	}
	const titleObfuscator = await titleInputObfuscatorWithStatus(settings, activeCwd);
	if (titleObfuscator.failed) {
		logger.warn(
			"title-generator: provider request withheld because configured secrets could not be loaded completely",
		);
		return null;
	}

	const apiKey = await registry.getApiKey(model, sessionId);
	if (!apiKey) {
		logger.debug("title-generator: no API key for title model", {
			provider: model.provider,
			id: model.id,
		});
		return null;
	}
	// Resolve metadata after getApiKey so the session-sticky credential for this
	// request is already recorded; metadataResolver can then return the correct
	// account_uuid rather than the snapshot-at-call-site value.
	const metadata = metadataResolver?.(model.provider);
	const userMessage = prepareTitleOutboundText(firstMessage, titleObfuscator.obfuscate);

	// Title generation is a 3-6 word task, but some reasoning backends ignore
	// disableReasoning. Keep the normal cheap budget for non-reasoning models
	// while reserving enough output room for reasoning models to still emit
	// the forced tool call after any unavoidable thinking tokens.
	const maxTokens = model.reasoning ? Math.max(TITLE_MAX_TOKENS, REASONING_SAFE_MAX_TOKENS) : TITLE_MAX_TOKENS;
	const request = {
		model: `${model.provider}/${model.id}`,
		systemPrompt: TITLE_SYSTEM_PROMPT,
		userMessage,
		maxTokens,
	};
	logger.debug("title-generator: request", {
		model: request.model,
		systemPrompt: request.systemPrompt,
		userMessage: redactCrashSecrets(request.userMessage),
		maxTokens: request.maxTokens,
	});

	try {
		const response = await completeSimple(
			model,
			{
				systemPrompt: [request.systemPrompt],
				messages: [{ role: "user", content: request.userMessage, timestamp: Date.now() }],
				tools: [setTitleTool],
			},
			{
				apiKey,
				maxTokens: request.maxTokens,
				disableReasoning: true,
				toolChoice: { type: "tool", name: SET_TITLE_TOOL_NAME },
				metadata,
			},
		);

		if (response.stopReason === "error") {
			logger.debug("title-generator: response error", {
				model: request.model,
				stopReason: response.stopReason,
				errorMessage:
					typeof response.errorMessage === "string"
						? redactCrashSecrets(response.errorMessage)
						: response.errorMessage,
			});
			return null;
		}

		const title = extractGeneratedTitle(response.content);

		logger.debug("title-generator: response", {
			model: request.model,
			title: redactCrashSecrets(title),
			usage: response.usage,
			stopReason: response.stopReason,
		});

		if (!title) {
			return null;
		}

		return title.replace(/^["']|["']$/g, "").replace(/[.!?]$/, "");
	} catch (err) {
		logger.debug("title-generator: error", {
			model: request.model,
			error: redactCrashSecrets(err instanceof Error ? err.message : String(err)),
		});
		return null;
	}
}

function extractGeneratedTitle(contentBlocks: AssistantMessage["content"]): string {
	let textTitle = "";
	for (const content of contentBlocks) {
		if (content.type === "toolCall" && content.name === SET_TITLE_TOOL_NAME) {
			const args = content.arguments as Record<string, unknown>;
			const title = args.title;
			return typeof title === "string" ? title.trim() : "";
		}
		if (content.type === "text") {
			textTitle += content.text;
		}
	}
	// Plain-text fallback (no set_title tool call): only accept it if it actually
	// looks like a title. A model that ignored the tool and rambled produces a long
	// blob — reject it so the caller falls back rather than persisting the narrative.
	const trimmed = textTitle.trim();
	if (trimmed.length > MAX_TITLE_CHARS || trimmed.split(/\s+/).length > MAX_TITLE_WORDS) {
		return "";
	}
	return trimmed;
}

/**
 * Remove control characters so model-generated titles cannot inject terminal escapes.
 */
function sanitizeTerminalTitlePart(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const sanitized = value.replace(TERMINAL_TITLE_CONTROL_CHARS, "").trim();
	return sanitized || undefined;
}

function getFallbackTerminalTitle(cwd: string | undefined): string | undefined {
	if (!cwd) return undefined;
	const resolvedCwd = path.resolve(cwd);
	const baseName = path.basename(resolvedCwd);
	if (!baseName || baseName === path.parse(resolvedCwd).root) return undefined;
	return sanitizeTerminalTitlePart(baseName);
}

export function formatSessionTerminalTitle(sessionName: string | undefined, cwd?: string): string {
	const label = sanitizeTerminalTitlePart(sessionName) ?? getFallbackTerminalTitle(cwd);
	return label ? `${DEFAULT_TERMINAL_TITLE}: ${label}` : DEFAULT_TERMINAL_TITLE;
}

/**
 * Set the terminal title using OSC 0 (sets both tab and window title). Unsupported terminals ignore it.
 */
export function setTerminalTitle(title: string): void {
	if (!process.stdout.isTTY) return;
	process.stdout.write(`\x1b]0;${sanitizeTerminalTitlePart(title) ?? DEFAULT_TERMINAL_TITLE}\x07`);
}

export function setSessionTerminalTitle(sessionName: string | undefined, cwd?: string): void {
	setTerminalTitle(formatSessionTerminalTitle(sessionName, cwd));
	void syncCmuxWorkspaceTitle(sessionName);
	syncHerdrPaneTitle(sessionName);
}

/**
 * Save the current terminal title on terminals that support xterm window ops.
 */
export function pushTerminalTitle(): void {
	if (!process.stdout.isTTY) return;
	process.stdout.write("\x1b[22;2t");
}

/**
 * Restore the previously saved terminal title on terminals that support xterm window ops.
 */
export function popTerminalTitle(): void {
	if (!process.stdout.isTTY) return;
	process.stdout.write("\x1b[23;2t");
}
