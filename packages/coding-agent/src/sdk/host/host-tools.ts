import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@gajae-code/agent-core";
import type { Static, TSchema } from "@gajae-code/ai/core";

export interface HostToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: TSchema;
	hidden: boolean;
}

export interface HostToolInvokeRequest {
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
}

function invalidHostTools(message: string): never {
	throw Object.assign(new Error(message), { code: "invalid_input" });
}

export function normalizeHostToolDefinitions(definitions: unknown): HostToolDefinition[] {
	if (!Array.isArray(definitions)) invalidHostTools("host_tools definitions must be an array.");
	const normalized: HostToolDefinition[] = [];
	const names = new Set<string>();
	for (const definition of definitions as unknown[]) {
		if (!definition || typeof definition !== "object" || Array.isArray(definition))
			invalidHostTools("host_tools definitions must contain objects.");
		const entry = definition as Record<string, unknown>;
		if (typeof entry.name !== "string" || entry.name.trim() === "")
			invalidHostTools("host_tools definitions require a non-empty string name.");
		if (entry.name !== entry.name.toLowerCase())
			invalidHostTools(`host_tools definition names must be lowercase: ${entry.name}`);
		if (typeof entry.description !== "string")
			invalidHostTools("host_tools definitions require a string description.");
		if (!entry.parameters || typeof entry.parameters !== "object" || Array.isArray(entry.parameters))
			invalidHostTools("host_tools definitions require an object parameters.");
		if (names.has(entry.name)) invalidHostTools(`host_tools definitions require unique names: ${entry.name}`);
		names.add(entry.name);
		normalized.push({
			name: entry.name,
			label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : entry.name,
			description: entry.description,
			parameters: entry.parameters as TSchema,
			hidden: entry.hidden === true,
		});
	}
	return normalized;
}

function isAgentToolResult(value: unknown): value is AgentToolResult<unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Array.isArray((value as { content?: unknown }).content);
}

class HostToolAdapter implements AgentTool {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: TSchema;
	readonly hidden: boolean;
	readonly strict = true;
	readonly concurrency = "shared" as const;
	readonly #invoke: (request: HostToolInvokeRequest, signal?: AbortSignal) => Promise<unknown>;

	constructor(
		definition: HostToolDefinition,
		invoke: (request: HostToolInvokeRequest, signal?: AbortSignal) => Promise<unknown>,
	) {
		this.name = definition.name;
		this.label = definition.label;
		this.description = definition.description;
		this.parameters = definition.parameters;
		this.hidden = definition.hidden;
		this.#invoke = invoke;
	}

	async execute(
		toolCallId: string,
		params: Static<TSchema>,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<unknown>,
	): Promise<AgentToolResult<unknown>> {
		const args =
			params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
		const result = await this.#invoke({ toolCallId, toolName: this.name, arguments: args }, signal);
		if (!isAgentToolResult(result)) {
			throw new Error(`Host tool "${this.name}" returned an invalid result.`);
		}
		return result;
	}
}

export function createHostToolAdapters(
	definitions: readonly HostToolDefinition[],
	invoke: (request: HostToolInvokeRequest, signal?: AbortSignal) => Promise<unknown>,
): AgentTool[] {
	return definitions.map(definition => new HostToolAdapter(definition, invoke));
}
