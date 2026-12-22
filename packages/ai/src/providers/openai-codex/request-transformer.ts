import { Effort, modelSupportsPersistentReasoning, requireSupportedEffort } from "../../model-thinking";
import type { Api, Model } from "../../types";
import { sanitizeJsonStrings } from "../../utils";
import { formatOrphanToolResultNote } from "../openai-responses-shared";

export interface ReasoningConfig {
	effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	summary?: "auto" | "concise" | "detailed";
	experimental?: {
		persistent: {
			deadline: "24h";
		};
	};
}

export interface CodexRequestOptions {
	reasoningEffort?: ReasoningConfig["effort"] | "persistent";
	reasoningSummary?: ReasoningConfig["summary"] | null;
	textVerbosity?: "low" | "medium" | "high";
	include?: string[];
}

export interface InputItem {
	id?: string | null;
	type?: string | null;
	role?: string;
	content?: unknown;
	call_id?: string | null;
	name?: string;
	output?: unknown;
	arguments?: unknown;
	encrypted_content?: unknown;
	internal_chat_message_metadata_passthrough?: { content_item_kinds?: string[] };
}

export interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	instructions?: string;
	input?: InputItem[];
	tools?: unknown;
	tool_choice?: unknown;
	temperature?: number;
	top_p?: number;
	top_k?: number;
	min_p?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
	reasoning?: Partial<ReasoningConfig>;
	text?: {
		verbosity?: "low" | "medium" | "high";
	};
	include?: string[];
	prompt_cache_key?: string;
	prompt_cache_retention?: "in_memory" | "24h";
	max_output_tokens?: number;
	max_completion_tokens?: number;
	[key: string]: unknown;
}

function getReasoningConfig(model: Model<Api>, options: CodexRequestOptions): ReasoningConfig {
	const summary = options.reasoningSummary !== null ? (options.reasoningSummary ?? "detailed") : undefined;
	if (options.reasoningEffort === "persistent") {
		requireSupportedEffort(model, Effort.Persistent);
		if (!modelSupportsPersistentReasoning(model)) {
			throw new Error(`Persistent reasoning is not supported by ${model.provider}/${model.id}`);
		}
		return {
			experimental: { persistent: { deadline: "24h" } },
			...(summary === undefined ? {} : { summary }),
		};
	}
	const config: ReasoningConfig = {
		effort:
			options.reasoningEffort === "none"
				? "none"
				: (requireSupportedEffort(model, options.reasoningEffort as Effort) as ReasoningConfig["effort"]),
	};
	if (summary !== undefined) {
		config.summary = summary;
	}
	return config;
}

function appendPersistentClockTool(body: RequestBody): void {
	const tools = Array.isArray(body.tools) ? [...body.tools] : [];
	const hasClock = tools.some(
		tool =>
			tool !== null && typeof tool === "object" && "type" in tool && (tool as { type?: unknown }).type === "clock",
	);
	if (!hasClock) {
		tools.push({ type: "clock" });
	}
	body.tools = tools;
}

function describeTextPartValue(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function normalizeTextPartValue(value: unknown, path: string): string {
	if (typeof value === "string") return value.toWellFormed();
	try {
		const encoded = JSON.stringify(value);
		if (typeof encoded === "string") return encoded.toWellFormed();
	} catch {
		// Fall through to the actionable local error below.
	}
	throw new Error(
		`Invalid Codex request text part at ${path}: expected a string or JSON-serializable value, received ${describeTextPartValue(value)}. Normalize compacted continuation content before sending to Codex.`,
	);
}

function normalizeTextPartFields(content: unknown, path: string): unknown {
	if (typeof content === "string") return content.toWellFormed();
	if (!Array.isArray(content)) return content;
	return content.map((part, index) => {
		if (!part || typeof part !== "object") return part;
		const normalizedPart = { ...(part as Record<string, unknown>) };
		if ("text" in normalizedPart) {
			normalizedPart.text = normalizeTextPartValue(normalizedPart.text, `${path}[${index}].text`);
		}
		return normalizedPart;
	});
}

function normalizeInputTextPartFields(input: InputItem[] | undefined): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;
	return input.map((item, itemIndex) => {
		const normalizedItem = { ...item };
		const itemRecord = normalizedItem as Record<string, unknown>;
		if ("encrypted_content" in itemRecord) {
			if (typeof itemRecord.encrypted_content === "string") {
				itemRecord.encrypted_content = itemRecord.encrypted_content.toWellFormed();
			} else {
				delete itemRecord.encrypted_content;
			}
		}
		if (normalizedItem.type === "message") {
			normalizedItem.content = normalizeTextPartFields(normalizedItem.content, `input[${itemIndex}].content`);
		} else if (normalizedItem.type === "function_call" && "arguments" in itemRecord) {
			itemRecord.arguments = sanitizeJsonStrings(itemRecord.arguments);
		} else if (normalizedItem.type === "custom_tool_call" && typeof itemRecord.input === "string") {
			itemRecord.input = itemRecord.input.toWellFormed();
		}
		return normalizedItem;
	});
}

function filterInput(input: InputItem[] | undefined): InputItem[] | undefined {
	if (!Array.isArray(input)) return input;

	return input
		.filter(item => item.type !== "item_reference")
		.map(item => {
			if (item.id != null) {
				const { id: _id, ...rest } = item;
				return rest as InputItem;
			}
			return item;
		});
}

/** Content-item kind codex-rs tags its base-instructions developer message with. */
const CODEX_BASE_INSTRUCTIONS_KIND = "model.base_instructions";

/**
 * Moves top-level `instructions` into a leading developer message in place, as
 * codex-rs has done for every Responses and `/responses/compact` request since
 * 0.162 (openai/codex#51156): `BaseInstructionsFragment`, tagged
 * `model.base_instructions`, with id `msg_<uuidv5(uuidv5(prompt_cache_key, 'oid'), text)>`.
 * The prompt cache key is the thread, so the id stays stable across retries and
 * resumed sessions; without one the id is omitted. Empty instructions are
 * dropped, matching codex-rs.
 */
export interface CodexInstructionsCarrier {
	instructions?: unknown;
	prompt_cache_key?: unknown;
	input?: unknown;
}

export function moveCodexInstructionsToInput(body: CodexInstructionsCarrier): void {
	const text = body.instructions;
	delete body.instructions;
	if (typeof text !== "string" || text.length === 0) return;
	const thread = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "";
	const item: InputItem = {
		...(thread ? { id: `msg_${Bun.randomUUIDv5(text, Bun.randomUUIDv5(thread, "oid"))}` } : {}),
		type: "message",
		role: "developer",
		content: [{ type: "input_text", text }],
		internal_chat_message_metadata_passthrough: { content_item_kinds: [CODEX_BASE_INSTRUCTIONS_KIND] },
	};
	body.input = [item, ...(Array.isArray(body.input) ? body.input : [])];
}

export async function transformRequestBody(
	body: RequestBody,
	model: Model<Api>,
	options: CodexRequestOptions = {},
	prompt?: { developerMessages: string[] },
): Promise<RequestBody> {
	body.store = false;
	body.stream = true;

	if (body.input && Array.isArray(body.input)) {
		body.input = filterInput(body.input);

		if (body.input) {
			const functionCallIds = new Set(
				body.input
					.filter(item => item.type === "function_call" && typeof item.call_id === "string")
					.map(item => item.call_id as string),
			);

			body.input = body.input.map(item => {
				if (item.type === "function_call_output" && typeof item.call_id === "string") {
					const callId = item.call_id as string;
					if (!functionCallIds.has(callId)) {
						const itemRecord = item as unknown as Record<string, unknown>;
						const toolName = typeof itemRecord.name === "string" ? itemRecord.name : "tool";
						let text = "";
						try {
							const output = itemRecord.output;
							text = typeof output === "string" ? output : JSON.stringify(output);
						} catch {
							text = String(itemRecord.output ?? "");
						}
						return {
							type: "message",
							role: "user",
							content: formatOrphanToolResultNote(toolName, callId, text),
						} as InputItem;
					}
				}
				return item;
			});
		}
		body.input = normalizeInputTextPartFields(body.input);
	}

	if (prompt?.developerMessages && prompt.developerMessages.length > 0 && Array.isArray(body.input)) {
		const developerMessages = prompt.developerMessages.map(
			text =>
				({
					type: "message",
					role: "developer",
					content: [{ type: "input_text", text }],
				}) as InputItem,
		);
		body.input = [...developerMessages, ...body.input];
	}

	// Move top-level instructions to a leading developer message for prompt caching.
	// codex-rs has done this for Responses and /responses/compact since v0.162.
	// This must happen after prepending developerMessages to ensure instructions
	// (the base instructions) ends up first in the input array.
	moveCodexInstructionsToInput(body);

	if (options.reasoningEffort !== undefined) {
		const reasoningConfig = getReasoningConfig(model, options);
		if (options.reasoningEffort === "persistent") {
			const { effort: _effort, ...rest } = body.reasoning ?? {};
			body.reasoning = { ...rest, ...reasoningConfig };
			appendPersistentClockTool(body);
		} else {
			body.reasoning = {
				...body.reasoning,
				...reasoningConfig,
			};
		}
	} else {
		delete body.reasoning;
	}

	body.text = {
		...body.text,
		verbosity: options.textVerbosity || "low",
	};

	const include = Array.isArray(options.include) ? [...options.include] : [];
	include.push("reasoning.encrypted_content");
	body.include = Array.from(new Set(include));

	delete body.max_output_tokens;
	delete body.max_completion_tokens;

	return body;
}

/** Request fields codex-rs serializes ahead of `input` (`ResponsesApiRequest`, `ResponseCreateWsRequest`). */
const CODEX_ROUTING_FIELDS = ["type", "model", "stream", "service_tier", "previous_response_id"] as const;

/**
 * Returns a shallow copy whose routing fields lead in codex-rs order; every
 * other field trails. This is a no-op when no routing fields are present.
 */
export function withCodexRoutingFieldsFirst<T extends object>(body: T): T {
	const ordered: Record<string, unknown> = {};
	for (const key of CODEX_ROUTING_FIELDS) {
		if (Object.hasOwn(body, key)) ordered[key] = (body as Record<string, unknown>)[key];
	}
	for (const [key, value] of Object.entries(body)) {
		if (!Object.hasOwn(ordered, key)) ordered[key] = value;
	}
	return ordered as T;
}
