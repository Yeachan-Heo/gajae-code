import type { AssistantMessage, Tool, ToolCall } from "../types";
import { attachUnicodeEscapeEvidence, captureUnicodeEscapeEvidence, type UnicodeEscapeEvidence } from "./json-parse";
import { toolWireSchema } from "./schema/wire";

/**
 * Name of the harness intent parameter injected into most tool schemas.
 * Kept as a literal here because `@gajae-code/ai` sits below the agent
 * package that exports `INTENT_FIELD`.
 */
export const INTENT_TOOL_PARAMETER = "_i";

const TOOL_NAMESPACE_PREFIX = "functions.";

export interface ToolCallLike {
	name: string;
	arguments: Record<string, unknown>;
	incompleteArguments?: boolean;
	incompleteArgumentsReason?: "truncated" | "malformed" | "conflicting" | "ambiguous";
	escapedNonAsciiArguments?: boolean;
	escapedUnicodeArgumentEvidence?: UnicodeEscapeEvidence;
	partialArgs?: string;
}

export interface IntentPseudoCallRepairOptions {
	intentField?: string;
	/** Restrict shape-based tool inference to names actually offered on this request. */
	offeredNames?: ReadonlySet<string>;
}

export interface IntentPseudoCallRepairStats {
	changed: boolean;
	merged: number;
	inferred: number;
	dropped: number;
	unresolved: number;
}

export interface IntentPseudoCallRepairResult<T extends ToolCallLike> {
	calls: T[];
	unresolved: T[];
	stats: IntentPseudoCallRepairStats;
}

/** Normalize a Harmony-style `functions.<name>` recipient to the bare tool name. */
export function stripToolNamespace(name: string): string {
	const trimmed = name.trim();
	return trimmed.startsWith(TOOL_NAMESPACE_PREFIX) ? trimmed.slice(TOOL_NAMESPACE_PREFIX.length) : trimmed;
}

/** True when a call name is the intent parameter `_i` itself. */
export function isIntentPseudoToolName(name: string, intentField = INTENT_TOOL_PARAMETER): boolean {
	return stripToolNamespace(name) === intentField;
}

/** True when a call has no usable tool name (empty or the `_i` parameter name). */
export function isMissingToolName(name: string, intentField = INTENT_TOOL_PARAMETER): boolean {
	const normalized = stripToolNamespace(name);
	return normalized.length === 0 || normalized === intentField;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function jsonTypeMatches(type: unknown, value: unknown): boolean | undefined {
	if (typeof type !== "string") return undefined;
	switch (type) {
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		case "array":
			return Array.isArray(value);
		case "null":
			return value === null;
		default:
			return undefined;
	}
}

function propertyValueMatches(schema: unknown, value: unknown): boolean {
	const record = asRecord(schema);
	if (!record) return true;
	if (Object.hasOwn(record, "const") && record.const !== value) return false;
	if (Array.isArray(record.enum) && !record.enum.some(candidate => candidate === value)) return false;
	if (record.type !== undefined) {
		const types = Array.isArray(record.type) ? record.type : [record.type];
		let known = false;
		let matched = false;
		for (const type of types) {
			const result = jsonTypeMatches(type, value);
			if (result === undefined) continue;
			known = true;
			if (result) matched = true;
		}
		if (known && !matched) return false;
	}
	return true;
}

/** Validation keywords this conservative matcher cannot evaluate reliably. */
const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
	"$ref",
	"$dynamicRef",
	"not",
	"if",
	"then",
	"else",
	"dependentSchemas",
	"dependencies",
	"patternProperties",
	"propertyNames",
	"unevaluatedProperties",
	"unevaluatedItems",
	"contains",
	"minContains",
	"maxContains",
	"minProperties",
	"maxProperties",
	"minLength",
	"maxLength",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minItems",
	"maxItems",
	"uniqueItems",
	"prefixItems",
	"pattern",
	"format",
]);

function schemaHasUnsupportedConstraints(schema: unknown): boolean {
	const record = asRecord(schema);
	if (!record) return false;
	for (const key of Object.keys(record)) {
		if (UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) return true;
	}
	const properties = asRecord(record.properties);
	if (properties && Object.values(properties).some(schemaHasUnsupportedConstraints)) return true;
	const defs = asRecord(record.$defs) ?? asRecord(record.definitions);
	if (defs && Object.values(defs).some(schemaHasUnsupportedConstraints)) return true;
	for (const key of ["anyOf", "oneOf", "allOf"] as const) {
		const branches = record[key];
		if (Array.isArray(branches) && branches.some(schemaHasUnsupportedConstraints)) return true;
	}
	if (schemaHasUnsupportedConstraints(record.items)) return true;
	if (schemaHasUnsupportedConstraints(record.additionalProperties)) return true;
	return false;
}

function schemaMatchesArguments(
	schema: Record<string, unknown>,
	args: Record<string, unknown>,
	intentField: string,
): boolean {
	const argumentKeys = Object.keys(args).filter(key => key !== intentField);
	if (argumentKeys.length === 0) return false;

	let unionMatched = false;
	if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
		const matched = schema.anyOf.some(branch => {
			const branchRecord = asRecord(branch);
			return branchRecord ? schemaMatchesArguments(branchRecord, args, intentField) : false;
		});
		if (!matched) return false;
		unionMatched = true;
	}
	if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
		let matchCount = 0;
		for (const branch of schema.oneOf) {
			const branchRecord = asRecord(branch);
			if (branchRecord && schemaMatchesArguments(branchRecord, args, intentField)) {
				matchCount += 1;
				if (matchCount > 1) return false;
			}
		}
		if (matchCount !== 1) return false;
		unionMatched = true;
	}
	if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
		const branches = schema.allOf.map(asRecord);
		if (!branches.every(branch => branch && schemaMatchesArguments(branch, args, intentField))) return false;
	}

	const properties = asRecord(schema.properties);
	if (!properties) return unionMatched;

	const required = Array.isArray(schema.required)
		? schema.required.filter((key): key is string => typeof key === "string" && key !== intentField)
		: [];
	for (const key of required) {
		if (!Object.hasOwn(args, key)) return false;
	}

	let matchedKnownKey = false;
	for (const key of argumentKeys) {
		if (Object.hasOwn(properties, key)) {
			matchedKnownKey = true;
			if (!propertyValueMatches(properties[key], args[key])) return false;
		} else if (schema.additionalProperties === false) {
			return false;
		}
	}
	return matchedKnownKey;
}

/**
 * Infer a tool name from an argument object only when exactly one offered tool's
 * input schema accepts it. Ambiguous or unknown shapes deliberately return
 * undefined so callers can report a missing tool name instead of guessing.
 */
export function inferToolNameFromArgumentShape(
	args: Record<string, unknown>,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions = {},
): string | undefined {
	if (!tools || tools.length === 0) return undefined;
	const intentField = options.intentField ?? INTENT_TOOL_PARAMETER;
	if (Object.keys(args).filter(key => key !== intentField).length === 0) return undefined;

	const matches: string[] = [];
	for (const tool of tools) {
		if (!tool?.name || isMissingToolName(tool.name, intentField)) continue;
		if (
			options.offeredNames &&
			!options.offeredNames.has(tool.name) &&
			!(tool.customWireName && options.offeredNames.has(tool.customWireName))
		) {
			continue;
		}
		let schema: Record<string, unknown>;
		try {
			schema = toolWireSchema(tool);
		} catch {
			continue;
		}
		if (schemaHasUnsupportedConstraints(schema)) continue;
		if (schemaMatchesArguments(schema, args, intentField)) matches.push(tool.name);
	}
	return matches.length === 1 ? matches[0] : undefined;
}

/** Every identity the dispatcher accepts for a tool: canonical name and wire alias. */
export function offeredToolIdentityNames(tools: readonly Tool[] | undefined): Set<string> {
	const names = new Set<string>();
	for (const tool of tools ?? []) {
		if (tool?.name) names.add(tool.name);
		if (tool?.customWireName) names.add(tool.customWireName);
	}
	return names;
}

function normalizeCallNameForRepair(
	call: ToolCallLike,
	offeredNames: ReadonlySet<string> | undefined,
	exactIdentities: ReadonlySet<string>,
	intentField: string,
): boolean {
	const original = call.name;
	const stripped = stripToolNamespace(original);
	if (stripped === original) return false;
	if (stripped.length === 0) return false;
	// `_i` is always the intent parameter pseudo-call, even when namespaced.
	if (stripped === intentField) {
		call.name = stripped;
		return true;
	}
	// Never rewrite an exact configured identity. A `functions.<name>` tool name
	// or custom wire alias is valid on its own, and dispatch resolves canonical
	// names before aliases.
	if (exactIdentities.has(original)) return false;
	// Without an offered-name set there is no safe way to know whether stripping
	// the namespace would retarget the call; leave the exact name alone.
	if (!offeredNames?.has(stripped)) return false;
	call.name = stripped;
	return true;
}

function transferMergedArgumentProvenance(pseudo: ToolCallLike, real: ToolCallLike): void {
	if (typeof pseudo.partialArgs === "string") {
		captureUnicodeEscapeEvidence(pseudo, pseudo.partialArgs);
	}
	const evidence = pseudo.escapedUnicodeArgumentEvidence;
	const guarded = pseudo.escapedNonAsciiArguments === true || evidence !== undefined;
	if (!guarded) return;
	const realAlreadyGuarded =
		real.escapedNonAsciiArguments === true || real.escapedUnicodeArgumentEvidence !== undefined;
	try {
		if (realAlreadyGuarded) {
			// Positional evidence from two separate raw payloads cannot describe the
			// merged arguments; fail closed rather than guess which evidence applies.
			real.escapedNonAsciiArguments = true;
			real.incompleteArguments = true;
			if (!real.incompleteArgumentsReason) real.incompleteArgumentsReason = "malformed";
			return;
		}
		if (pseudo.escapedNonAsciiArguments === true) real.escapedNonAsciiArguments = true;
		if (evidence !== undefined) attachUnicodeEscapeEvidence(real, evidence);
	} catch {
		// If the guard cannot be represented on the surviving call, fail closed.
		real.incompleteArguments = true;
		if (!real.incompleteArgumentsReason) real.incompleteArgumentsReason = "malformed";
	}
}

function mergePseudoIntoReal(pseudo: ToolCallLike, real: ToolCallLike, intentField: string): void {
	// The source call's truncation and Unicode provenance must survive onto the
	// call that inherits its parsed arguments; schema validation cannot
	// reconstruct either.
	if (pseudo.incompleteArguments) {
		real.incompleteArguments = true;
		if (!real.incompleteArgumentsReason) {
			real.incompleteArgumentsReason = pseudo.incompleteArgumentsReason;
		}
	}
	transferMergedArgumentProvenance(pseudo, real);
	const source = asRecord(pseudo.arguments);
	const target = asRecord(real.arguments);
	if (!source || !target) return;

	const intent = source[intentField];
	if (
		typeof intent === "string" &&
		intent.trim().length > 0 &&
		(typeof target[intentField] !== "string" || target[intentField].trim().length === 0)
	) {
		target[intentField] = intent;
	}
	// A split/garbled call can leave real arguments on the `_i` block. Move keys
	// the real call is missing without overwriting its own arguments.
	for (const [key, value] of Object.entries(source)) {
		if (key === intentField || key.startsWith("__")) continue;
		if (!Object.hasOwn(target, key)) target[key] = value;
	}
}

function shouldDropSilently(call: ToolCallLike, args: Record<string, unknown>, intentField: string): boolean {
	if (!isIntentPseudoToolName(call.name, intentField)) return false;
	const extraKeys = Object.keys(args).filter(key => key !== intentField && !key.startsWith("__"));
	if (extraKeys.length > 0) return false;
	const intent = args[intentField];
	// A standalone `_i` value is just the intent parameter leaking as a call.
	// A truly empty `_i` call may be a lost real call and is left for the agent
	// loop's explanatory missing-name error.
	return typeof intent === "string" && intent.trim().length > 0;
}

/**
 * Repair `_i` pseudo-calls in a tool-call sequence from one assistant message:
 * merge a standalone pseudo-call's intent into an adjacent real call, otherwise
 * infer the real tool from its argument shape when unambiguous, otherwise drop
 * an intent-only leak. Unresolved calls are left intact for the agent loop to
 * report as a missing tool name rather than a generic unknown tool.
 */
export function repairIntentPseudoToolCallList<T extends ToolCallLike>(
	calls: readonly T[],
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions = {},
): IntentPseudoCallRepairResult<T> {
	const intentField = options.intentField ?? INTENT_TOOL_PARAMETER;
	const items = [...calls];
	const stats: IntentPseudoCallRepairStats = {
		changed: false,
		merged: 0,
		inferred: 0,
		dropped: 0,
		unresolved: 0,
	};
	const unresolved: T[] = [];
	const removed = new Set<number>();
	const exactIdentities = new Set<string>(options.offeredNames ?? []);
	for (const name of offeredToolIdentityNames(tools)) exactIdentities.add(name);

	for (const call of items) {
		if (normalizeCallNameForRepair(call, options.offeredNames, exactIdentities, intentField)) stats.changed = true;
	}

	const isPseudoIndex = (index: number): boolean => isIntentPseudoToolName(items[index].name, intentField);

	for (let i = 0; i < items.length; i++) {
		const call = items[i];
		if (!isMissingToolName(call.name, intentField)) continue;

		let previousReal = -1;
		for (let j = i - 1; j >= 0; j--) {
			if (!isMissingToolName(items[j].name, intentField)) {
				previousReal = j;
				break;
			}
		}
		let nextReal = -1;
		for (let j = i + 1; j < items.length; j++) {
			if (!isMissingToolName(items[j].name, intentField)) {
				nextReal = j;
				break;
			}
		}
		const adjacentIndex =
			previousReal >= 0 && (nextReal < 0 || i - previousReal <= nextReal - i) ? previousReal : nextReal;

		if (adjacentIndex >= 0) {
			mergePseudoIntoReal(call, items[adjacentIndex], intentField);
			removed.add(i);
			stats.merged += 1;
			stats.changed = true;
			continue;
		}

		const args = asRecord(call.arguments) ?? {};
		const inferred = inferToolNameFromArgumentShape(args, tools, {
			intentField,
			offeredNames: options.offeredNames,
		});
		if (inferred) {
			call.name = inferred;
			stats.inferred += 1;
			stats.changed = true;
			continue;
		}

		if (shouldDropSilently(call, args, intentField)) {
			removed.add(i);
			stats.dropped += 1;
			stats.changed = true;
			continue;
		}

		unresolved.push(call);
		stats.unresolved += 1;
		// `_i` is never a usable tool name; mark the name so downstream checks see
		// it as missing rather than a legitimate tool named after a parameter.
		if (isPseudoIndex(i)) call.name = "";
	}

	const kept = items.filter((_, index) => !removed.has(index));
	return { calls: kept, unresolved, stats };
}

/**
 * Apply intent-pseudo-call repair in place to an assistant message's content.
 * Text and thinking blocks keep their positions; removed tool-call blocks are
 * spliced out. Returns repair statistics.
 */
export function repairAssistantMessageIntentPseudoToolCalls(
	message: AssistantMessage,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions = {},
): IntentPseudoCallRepairStats {
	const toolCalls: ToolCall[] = [];
	for (const block of message.content) {
		if (block.type === "toolCall") toolCalls.push(block);
	}
	if (toolCalls.length === 0) {
		return { changed: false, merged: 0, inferred: 0, dropped: 0, unresolved: 0 };
	}

	const repaired = repairIntentPseudoToolCallList(toolCalls, tools, options);
	if (!repaired.stats.changed) return repaired.stats;

	const keptSet = new Set<ToolCall>(repaired.calls);
	for (let i = message.content.length - 1; i >= 0; i--) {
		const block = message.content[i];
		if (block.type === "toolCall" && !keptSet.has(block)) {
			message.content.splice(i, 1);
		}
	}
	return repaired.stats;
}
