import type { AssistantMessage, Tool, ToolCall } from "../types";
import { INTENT_FIELD, LEGACY_INTENT_FIELD } from "./intent-field";
import {
	attachUnicodeEscapeEvidence,
	captureUnicodeEscapeEvidence,
	isCompleteJson,
	type UnicodeEscapeEvidence,
} from "./json-parse";
import { areJsonValuesEqual } from "./schema/equality";
import { toolWireSchema } from "./schema/wire";

/**
 * Name of the harness intent parameter injected into most tool schemas.
 * Legacy sessions and lower-model outputs still spell this `_i`; repair
 * accepts both spellings through the shared intent-field constants.
 */
export const INTENT_TOOL_PARAMETER = INTENT_FIELD;

function intentFieldCandidates(intentField: string): readonly string[] {
	const candidates = [intentField];
	for (const field of [INTENT_FIELD, LEGACY_INTENT_FIELD] as const) {
		if (!candidates.includes(field)) candidates.push(field);
	}
	return candidates;
}

function isIntentFieldName(name: string, intentField: string): boolean {
	return name === intentField || name === INTENT_FIELD || name === LEGACY_INTENT_FIELD;
}

function findIntentFieldInArgs(args: Record<string, unknown>, intentField: string): string | undefined {
	for (const field of intentFieldCandidates(intentField)) {
		if (Object.hasOwn(args, field)) return field;
	}
	return undefined;
}

const TOOL_NAMESPACE_PREFIX = "functions.";
const INTERNAL_ARGUMENT_METADATA_KEYS = new Set(["__raw"]);

function isInternalArgumentMetadataKey(key: string): boolean {
	return INTERNAL_ARGUMENT_METADATA_KEYS.has(key);
}

export interface ToolCallLike {
	id?: string;
	name: string;
	arguments: Record<string, unknown>;
	customWireName?: string;
	intent?: string;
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
	/**
	 * Whether repair may rename, merge into, or remove this call. Streaming
	 * providers freeze calls whose events were already published so terminal
	 * arguments cannot diverge from the emitted deltas.
	 */
	isCallMutable?: (call: ToolCallLike) => boolean;
	/**
	 * Whether offered schemas carry the injected `_i` intent parameter. When
	 * false, a merged intent stays on call metadata (`call.intent`) instead of
	 * becoming an undeclared executable tool argument.
	 */
	intentTracing?: boolean;
	/**
	 * Per-tool override for whether a merged intent belongs in the target
	 * tool's executable arguments. Returning false keeps the intent on call
	 * metadata so callback-based or omitted intent policies are not bypassed.
	 */
	shouldMergeIntentIntoArguments?: (tool: Tool | undefined) => boolean;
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
	return name.startsWith(TOOL_NAMESPACE_PREFIX) ? name.slice(TOOL_NAMESPACE_PREFIX.length) : name;
}

/** True when a call name is the intent parameter itself, not an offered tool identity. */
export function isIntentPseudoToolName(
	name: string,
	intentField = INTENT_TOOL_PARAMETER,
	offeredNames?: ReadonlySet<string>,
): boolean {
	const normalized = stripToolNamespace(name);
	if (!isIntentFieldName(normalized, intentField)) return false;
	return !(offeredNames?.has(name) || offeredNames?.has(normalized));
}

/** True when a call has no usable tool name (empty or an unoffered intent parameter name). */
export function isMissingToolName(
	name: string,
	intentField = INTENT_TOOL_PARAMETER,
	offeredNames?: ReadonlySet<string>,
): boolean {
	const normalized = stripToolNamespace(name);
	if (normalized.length === 0) return true;
	if (!isIntentFieldName(normalized, intentField)) return false;
	return !(offeredNames?.has(name) || offeredNames?.has(normalized));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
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

function schemaMatchesValue(schema: unknown, value: unknown, intentField: string, ignoreIntentField: boolean): boolean {
	if (schema === false) return false;
	const record = asRecord(schema);
	if (!record) return true;

	if (Array.isArray(record.allOf) && record.allOf.length > 0) {
		if (!record.allOf.every(branch => schemaMatchesValue(branch, value, intentField, ignoreIntentField))) {
			return false;
		}
	}
	if (Array.isArray(record.anyOf) && record.anyOf.length > 0) {
		if (!record.anyOf.some(branch => schemaMatchesValue(branch, value, intentField, ignoreIntentField))) {
			return false;
		}
	}
	if (Array.isArray(record.oneOf) && record.oneOf.length > 0) {
		let matchCount = 0;
		for (const branch of record.oneOf) {
			if (schemaMatchesValue(branch, value, intentField, ignoreIntentField)) {
				matchCount += 1;
				if (matchCount > 1) return false;
			}
		}
		if (matchCount !== 1) return false;
	}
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

	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const objectValue = value as Record<string, unknown>;
		const properties = asRecord(record.properties);
		const required = Array.isArray(record.required)
			? record.required.filter(
					(key): key is string =>
						typeof key === "string" && !(ignoreIntentField && isIntentFieldName(key, intentField)),
				)
			: [];
		for (const key of required) {
			if (!Object.hasOwn(objectValue, key)) return false;
		}
		const additionalSchema = asRecord(record.additionalProperties);
		for (const [key, propValue] of Object.entries(objectValue)) {
			if (ignoreIntentField && isIntentFieldName(key, intentField)) continue;
			if (properties && Object.hasOwn(properties, key)) {
				if (!schemaMatchesValue(properties[key], propValue, intentField, false)) return false;
			} else if (record.additionalProperties === false) {
				return false;
			} else if (additionalSchema && !schemaMatchesValue(additionalSchema, propValue, intentField, false)) {
				return false;
			}
		}
	}
	if (Array.isArray(value) && record.items !== undefined && !Array.isArray(record.items)) {
		for (const item of value) {
			if (!schemaMatchesValue(record.items, item, intentField, false)) return false;
		}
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
	"dependentRequired",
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
	if (Array.isArray(record.items)) return true;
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
	const argumentKeys = Object.keys(args).filter(key => !isIntentFieldName(key, intentField));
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
	if (!schemaMatchesValue(schema, args, intentField, true)) return false;
	return argumentKeys.some(key => Object.hasOwn(properties, key));
}

/**
 * Infer a tool name from an argument object only when exactly one offered tool's
 * input schema accepts it. Ambiguous or unknown shapes deliberately return
 * undefined so callers can report a missing tool name instead of guessing.
 */
function toolIsOffered(tool: Tool, offeredNames: ReadonlySet<string> | undefined, intentField: string): boolean {
	if (!tool?.name) return false;
	const identities = new Set<string>([tool.name]);
	if (tool.customWireName !== undefined) identities.add(tool.customWireName);
	if (isMissingToolName(tool.name, intentField, identities)) return false;
	if (!offeredNames) return true;
	return offeredNames.has(tool.name) || (tool.customWireName !== undefined && offeredNames.has(tool.customWireName));
}

function toolAcceptsArguments(tool: Tool, args: Record<string, unknown>, intentField: string): boolean {
	let schema: Record<string, unknown>;
	try {
		schema = toolWireSchema(tool);
	} catch {
		return false;
	}
	if (schemaHasUnsupportedConstraints(schema)) return false;
	return schemaMatchesArguments(schema, args, intentField);
}

function findOfferedToolByCallName(
	callName: string,
	tools: readonly Tool[] | undefined,
	offeredNames: ReadonlySet<string> | undefined,
	intentField: string,
): Tool | undefined {
	for (const tool of tools ?? []) {
		if (!toolIsOffered(tool, offeredNames, intentField)) continue;
		if (tool.name === callName || tool.customWireName === callName) return tool;
	}
	return undefined;
}

function applyInferredToolName(
	call: ToolCallLike,
	inferred: string,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions,
	intentField: string,
): void {
	call.name = inferred;
	if (call.customWireName === undefined) return;
	const tool = findOfferedToolByCallName(inferred, tools, options.offeredNames, intentField);
	if (tool?.customWireName !== undefined) {
		call.customWireName = tool.customWireName;
	} else {
		delete call.customWireName;
	}
}

export function inferToolNameFromArgumentShape(
	args: Record<string, unknown>,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions = {},
): string | undefined {
	if (!tools || tools.length === 0) return undefined;
	const intentField = options.intentField ?? INTENT_TOOL_PARAMETER;
	if (Object.keys(args).filter(key => !isIntentFieldName(key, intentField)).length === 0) return undefined;

	const matches: string[] = [];
	for (const tool of tools) {
		if (!toolIsOffered(tool, options.offeredNames, intentField)) continue;
		if (toolAcceptsArguments(tool, args, intentField)) matches.push(tool.name);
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

/** A submitted provider tool declaration, preserving how its wire name was spelled. */
export interface SubmittedToolDeclaration {
	kind: "exact" | "custom" | "function" | "generic";
	names: readonly string[];
	canonicalName?: string;
	customWireName?: string;
}

export interface ResolvedSubmittedTool<T extends { name: string; customWireName?: string }> {
	tool: T;
	acceptedNames: readonly string[];
}
export interface ResolvedSubmittedTools<T extends { name: string; customWireName?: string }> {
	matched: readonly ResolvedSubmittedTool<T>[];
	toolByCallName: ReadonlyMap<string, T>;
}

export interface ResolveSubmittedToolOptions {
	/**
	 * Undo a provider's wire-name encoding (for example the Claude `proxy_` tool
	 * prefix). Consulted only for a declaration that matches no configured tool
	 * as spelled, so a real tool whose name already carries the prefix keeps its
	 * exact identity.
	 */
	decodeWireName?: (name: string) => string | undefined;
}

function declaredCandidates<T extends { name: string; customWireName?: string }>(
	declaration: SubmittedToolDeclaration,
	tools: readonly T[],
	options: ResolveSubmittedToolOptions = {},
): T[] {
	const spelled = spelledCandidates(declaration, tools);
	const decode = options.decodeWireName;
	if (spelled.length > 0 || !decode || declaration.kind === "exact") return spelled;
	const decodedNames: string[] = [];
	for (const name of declaration.names) {
		const decoded = decode(name);
		if (decoded !== undefined && decoded.length > 0 && decoded !== name) decodedNames.push(decoded);
	}
	if (decodedNames.length === 0) return spelled;
	return spelledCandidates({ ...declaration, names: decodedNames }, tools);
}

function spelledCandidates<T extends { name: string; customWireName?: string }>(
	declaration: SubmittedToolDeclaration,
	tools: readonly T[],
): T[] {
	if (declaration.kind === "exact") {
		return tools.filter(
			tool =>
				(declaration.canonicalName === undefined || tool.name === declaration.canonicalName) &&
				(declaration.customWireName === undefined || tool.customWireName === declaration.customWireName),
		);
	}
	const candidates = new Set<T>();
	for (const name of declaration.names) {
		if (declaration.kind === "custom") {
			const customMatches = tools.filter(tool => tool.customWireName === name);
			for (const tool of customMatches.length > 0 ? customMatches : tools.filter(tool => tool.name === name)) {
				candidates.add(tool);
			}
			continue;
		}
		for (const tool of tools) {
			if (tool.name === name || tool.customWireName === name) candidates.add(tool);
		}
	}
	return [...candidates];
}

/**
 * Map submitted wire declarations to configured tools without letting a wire
 * alias stand in for a different tool's colliding canonical name. Ambiguous
 * declarations admit nothing rather than guessing which tool was submitted.
 */
export function resolveSubmittedToolDeclarations<T extends { name: string; customWireName?: string }>(
	declarations: readonly SubmittedToolDeclaration[],
	tools: readonly T[],
	options: ResolveSubmittedToolOptions = {},
): ResolvedSubmittedTools<T> {
	const acceptedByTool = new Map<T, Set<string>>();
	const toolByCallName = new Map<string, T>();
	const ambiguousCallNames = new Set<string>();
	for (const declaration of declarations) {
		if (declaration.names.length === 0) continue;
		const candidates = declaredCandidates(declaration, tools, options);
		if (candidates.length !== 1) continue;
		const tool = candidates[0];
		let accepted = acceptedByTool.get(tool);
		if (!accepted) {
			accepted = new Set<string>();
			acceptedByTool.set(tool, accepted);
		}
		for (const name of declaration.names) {
			accepted.add(name);
			if (ambiguousCallNames.has(name)) continue;
			const existing = toolByCallName.get(name);
			if (existing !== undefined && existing !== tool) {
				toolByCallName.delete(name);
				ambiguousCallNames.add(name);
			} else {
				toolByCallName.set(name, tool);
			}
		}
		if (!accepted.has(tool.name)) accepted.add(tool.name);
	}
	const toolByCallNameResolved = new Map<string, T>();
	for (const [name, tool] of toolByCallName) {
		if (!ambiguousCallNames.has(name)) toolByCallNameResolved.set(name, tool);
	}
	const matched: ResolvedSubmittedTool<T>[] = [];
	for (const [tool, accepted] of acceptedByTool) {
		matched.push({ tool, acceptedNames: [...accepted] });
	}
	return { matched, toolByCallName: toolByCallNameResolved };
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
	// Never rewrite an exact configured identity. A `functions.<name>` tool name
	// or custom wire alias is valid on its own, and dispatch resolves canonical
	// names before aliases.
	if (exactIdentities.has(original)) return false;
	// The intent parameter is a pseudo-call only when no offered tool owns
	// that identity.
	if (isIntentFieldName(stripped, intentField) && !exactIdentities.has(stripped)) {
		call.name = stripped;
		return true;
	}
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

function toolSchemaDeclaresIntentField(tool: Tool | undefined, intentField: string): boolean {
	if (!tool) return false;
	try {
		const schema = toolWireSchema(tool);
		const properties = asRecord(schema.properties);
		return (
			properties !== undefined && intentFieldCandidates(intentField).some(field => Object.hasOwn(properties, field))
		);
	} catch {
		return false;
	}
}

function resolveToolIntentField(tool: Tool | undefined, fallback: string): string {
	if (!tool) return fallback;
	try {
		const schema = toolWireSchema(tool);
		const properties = asRecord(schema.properties);
		if (properties) {
			for (const field of [INTENT_FIELD, LEGACY_INTENT_FIELD]) {
				if (Object.hasOwn(properties, field)) return field;
			}
		}
	} catch {
		// Fall back to the caller's preferred field when the schema cannot be resolved.
	}
	return fallback;
}

function mergeIntentIntoArgumentsFor(
	target: ToolCallLike,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions,
	intentField: string,
): boolean {
	const tool = findOfferedToolByCallName(target.name, tools, options.offeredNames, intentField);
	// A schema-owned intent parameter is the tool's own executable argument, not
	// harness trace metadata. Never strip it when tracing is disabled.
	if (tool && toolSchemaDeclaresIntentField(tool, intentField)) return true;
	if (options.shouldMergeIntentIntoArguments) return options.shouldMergeIntentIntoArguments(tool);
	if (options.intentTracing !== undefined) return options.intentTracing;
	return tool ? toolSchemaDeclaresIntentField(tool, intentField) : true;
}

function canonicalizeInferredIntentArguments(
	call: ToolCallLike,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions,
	intentField: string,
): void {
	if (!mergeIntentIntoArgumentsFor(call, tools, options, intentField)) {
		moveIntentToCallMetadata(call, intentField);
		return;
	}
	const args = asRecord(call.arguments);
	if (!args) return;
	const targetIntentField = resolveToolIntentField(
		findOfferedToolByCallName(call.name, tools, options.offeredNames, intentField),
		intentField,
	);
	for (const field of intentFieldCandidates(intentField)) {
		if (field === targetIntentField || !Object.hasOwn(args, field)) continue;
		const value = args[field];
		const existing = Object.hasOwn(args, targetIntentField) ? args[targetIntentField] : undefined;
		if (
			(typeof existing !== "string" || existing.trim().length === 0) &&
			typeof value === "string" &&
			value.trim().length > 0
		) {
			setOwnDataProperty(args, targetIntentField, value);
		}
		delete args[field];
	}
}

function moveIntentToCallMetadata(call: ToolCallLike, intentField: string): void {
	const args = asRecord(call.arguments);
	const field = args ? findIntentFieldInArgs(args, intentField) : undefined;
	if (!args || !field) return;
	const intent = args[field];
	if (
		typeof intent === "string" &&
		intent.trim().length > 0 &&
		(typeof call.intent !== "string" || call.intent.trim().length === 0)
	) {
		call.intent = intent.trim();
	}
	delete args[field];
}

function preservePseudoIntentAsMetadata(pseudo: ToolCallLike, target: ToolCallLike, intentField: string): void {
	const source = asRecord(pseudo.arguments);
	const sourceField = source ? findIntentFieldInArgs(source, intentField) : undefined;
	let intent: unknown = source && sourceField ? source[sourceField] : undefined;
	if ((typeof intent !== "string" || intent.trim().length === 0) && typeof pseudo.intent === "string") {
		intent = pseudo.intent;
	}
	if (typeof intent !== "string" || intent.trim().length === 0) return;
	if (typeof target.intent === "string" && target.intent.trim().length > 0) return;
	target.intent = intent.trim();
}

function mergePseudoIntoReal(
	pseudo: ToolCallLike,
	real: ToolCallLike,
	intentField: string,
	targetIntentField: string,
	mergeIntentIntoArguments: boolean,
): void {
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

	const sourceIntentField = findIntentFieldInArgs(source, intentField);
	const intent = sourceIntentField ? source[sourceIntentField] : undefined;
	if (typeof intent === "string" && intent.trim().length > 0) {
		if (mergeIntentIntoArguments) {
			const existing = Object.hasOwn(target, targetIntentField) ? target[targetIntentField] : undefined;
			if (typeof existing !== "string" || existing.trim().length === 0) {
				setOwnDataProperty(target, targetIntentField, intent);
			}
		} else if (typeof real.intent !== "string" || real.intent.trim().length === 0) {
			real.intent = intent.trim();
		}
	}
	// A split/garbled call can leave real arguments on the intent block. Move keys
	// the real call is missing without overwriting its own arguments.
	for (const [key, value] of Object.entries(source)) {
		if (isIntentFieldName(key, intentField) || isInternalArgumentMetadataKey(key)) continue;
		if (!Object.hasOwn(target, key)) setOwnDataProperty(target, key, value);
	}
}

function shouldDropSilently(
	call: ToolCallLike,
	args: Record<string, unknown>,
	intentField: string,
	offeredIdentities: ReadonlySet<string>,
): boolean {
	if (!isIntentPseudoToolName(call.name, intentField, offeredIdentities)) return false;
	const extraKeys = Object.keys(args).filter(
		key => !isIntentFieldName(key, intentField) && !isInternalArgumentMetadataKey(key),
	);
	if (extraKeys.length > 0) return false;
	const intentFieldInArgs = findIntentFieldInArgs(args, intentField);
	const intent = intentFieldInArgs ? args[intentFieldInArgs] : undefined;
	// A standalone intent value is just the intent parameter leaking as a call.
	// A truly empty intent call may be a lost real call and is left for the agent
	// loop's explanatory missing-name error.
	return typeof intent === "string" && intent.trim().length > 0;
}

function hasPseudoCallPayload(args: Record<string, unknown>, intentField: string): boolean {
	return Object.keys(args).some(key => !isIntentFieldName(key, intentField) && !isInternalArgumentMetadataKey(key));
}

function mergeCandidateAcceptsPayload(
	pseudo: ToolCallLike,
	target: ToolCallLike,
	tools: readonly Tool[] | undefined,
	options: IntentPseudoCallRepairOptions,
	intentField: string,
): boolean {
	const source = asRecord(pseudo.arguments);
	const targetArgs = asRecord(target.arguments);
	if (!source || !targetArgs) return false;
	const merged: Record<string, unknown> = { ...targetArgs };
	for (const [key, value] of Object.entries(source)) {
		if (isIntentFieldName(key, intentField) || isInternalArgumentMetadataKey(key)) continue;
		if (Object.hasOwn(merged, key)) {
			if (merged[key] !== value) return false;
			continue;
		}
		setOwnDataProperty(merged, key, value);
	}
	const tool = findOfferedToolByCallName(target.name, tools, options.offeredNames, intentField);
	const sourceIntentField = findIntentFieldInArgs(source, intentField);
	const intent = sourceIntentField ? source[sourceIntentField] : undefined;
	const targetIntentField = resolveToolIntentField(tool, intentField);
	if (
		mergeIntentIntoArgumentsFor(target, tools, options, intentField) &&
		typeof intent === "string" &&
		intent.trim().length > 0
	) {
		const existing = Object.hasOwn(merged, targetIntentField) ? merged[targetIntentField] : undefined;
		if (typeof existing !== "string" || existing.trim().length === 0) {
			setOwnDataProperty(merged, targetIntentField, intent);
		}
	}
	return tool ? toolAcceptsArguments(tool, merged, intentField) : false;
}

function pseudoPayloadEqualsReal(pseudo: ToolCallLike, real: ToolCallLike, intentField: string): boolean {
	const source = asRecord(pseudo.arguments);
	const target = asRecord(real.arguments);
	if (!source || !target) return false;
	const sourceKeys = Object.keys(source).filter(
		key => !isIntentFieldName(key, intentField) && !isInternalArgumentMetadataKey(key),
	);
	const targetKeys = Object.keys(target).filter(
		key => !isIntentFieldName(key, intentField) && !isInternalArgumentMetadataKey(key),
	);
	if (sourceKeys.length !== targetKeys.length) return false;
	return sourceKeys.every(key => Object.hasOwn(target, key) && areJsonValuesEqual(source[key], target[key]));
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
	const pairedTargets = new Set<number>();
	const exactIdentities = new Set<string>(options.offeredNames ?? []);
	for (const name of offeredToolIdentityNames(tools)) exactIdentities.add(name);

	for (const call of items) {
		if (options.isCallMutable && !options.isCallMutable(call)) continue;
		if (normalizeCallNameForRepair(call, options.offeredNames, exactIdentities, intentField)) stats.changed = true;
	}

	const isPseudoIndex = (index: number): boolean =>
		isIntentPseudoToolName(items[index].name, intentField, exactIdentities);
	const isMissingName = (name: string): boolean => isMissingToolName(name, intentField, exactIdentities);
	const canMutate = (call: ToolCallLike): boolean => options.isCallMutable?.(call) ?? true;
	const targetIntentFieldFor = (target: ToolCallLike): string =>
		resolveToolIntentField(
			findOfferedToolByCallName(target.name, tools, options.offeredNames, intentField),
			intentField,
		);

	for (let i = 0; i < items.length; i++) {
		const call = items[i];
		if (!isMissingName(call.name)) continue;

		let previousReal = -1;
		for (let j = i - 1; j >= 0; j--) {
			if (!pairedTargets.has(j) && !isMissingName(items[j].name)) {
				previousReal = j;
				break;
			}
		}
		let nextReal = -1;
		for (let j = i + 1; j < items.length; j++) {
			if (!pairedTargets.has(j) && !isMissingName(items[j].name)) {
				nextReal = j;
				break;
			}
		}
		const args = asRecord(call.arguments) ?? {};
		const payloadBearing = hasPseudoCallPayload(args, intentField);
		if (typeof call.partialArgs === "string" && !isCompleteJson(call.partialArgs)) {
			call.incompleteArguments = true;
			if (!call.incompleteArgumentsReason) call.incompleteArgumentsReason = "malformed";
		}
		const incomplete = call.incompleteArguments === true;
		if (incomplete && !isIntentPseudoToolName(call.name, intentField, exactIdentities)) {
			unresolved.push(call);
			stats.unresolved += 1;
			continue;
		}

		if (payloadBearing) {
			if (incomplete) {
				unresolved.push(call);
				stats.unresolved += 1;
				if (isPseudoIndex(i) && canMutate(call)) call.name = "";
				continue;
			}
			// Payload-bearing pseudo-calls must resolve by schema, never by
			// position alone: copying a payload into an equidistant neighbor can
			// retarget the intended tool. Before inference, correlate an
			// adjacent named call that already carries the same complete payload:
			// both describe one operation, so merging provenance and dropping the
			// pseudo-call prevents a duplicate execution.
			const candidateIndices = [previousReal, nextReal].filter(
				(index, position, all): index is number => index >= 0 && all.indexOf(index) === position,
			);
			const duplicateTargets = candidateIndices.filter(index =>
				pseudoPayloadEqualsReal(call, items[index], intentField),
			);
			// Equal payloads alone do not prove two provider calls are the same
			// invocation: separate side-effecting calls may share arguments. Require
			// an explicit matching call id before collapsing them.
			const idMatchedDuplicate = duplicateTargets.filter(
				index => call.id !== undefined && call.id.length > 0 && items[index].id === call.id,
			);
			const duplicateTarget = idMatchedDuplicate.length === 1 ? idMatchedDuplicate[0] : -1;
			if (duplicateTarget >= 0 && canMutate(call)) {
				const target = items[duplicateTarget];
				// A live-emitted real call already carries the same complete payload on
				// the wire; remove the duplicate pseudo-call without mutating the
				// frozen target, whose emitted deltas cannot change.
				if (canMutate(target)) {
					mergePseudoIntoReal(
						call,
						target,
						intentField,
						targetIntentFieldFor(target),
						mergeIntentIntoArgumentsFor(target, tools, options, intentField),
					);
				} else {
					preservePseudoIntentAsMetadata(call, target, intentField);
				}
				pairedTargets.add(duplicateTarget);
				removed.add(i);
				stats.merged += 1;
				stats.changed = true;
				continue;
			}

			// If the arguments uniquely fit an offered tool, materialize that
			// call; otherwise only merge into a neighbor whose own schema accepts
			// the combined arguments.
			const inferred = inferToolNameFromArgumentShape(args, tools, {
				intentField,
				offeredNames: options.offeredNames,
			});
			if (inferred && canMutate(call)) {
				applyInferredToolName(call, inferred, tools, options, intentField);
				canonicalizeInferredIntentArguments(call, tools, options, intentField);
				stats.inferred += 1;
				stats.changed = true;
				continue;
			}

			const explicitCorrelated = candidateIndices.filter(index => {
				const candidate = items[index];
				return (
					call.id !== undefined &&
					call.id.length > 0 &&
					candidate.id !== undefined &&
					call.id === candidate.id &&
					canMutate(candidate) &&
					mergeCandidateAcceptsPayload(call, candidate, tools, options, intentField)
				);
			});
			const schemaQualified = candidateIndices.filter(index => {
				const candidate = items[index];
				return canMutate(candidate) && mergeCandidateAcceptsPayload(call, candidate, tools, options, intentField);
			});
			const mergeTargets =
				explicitCorrelated.length > 0 ? explicitCorrelated : schemaQualified.length === 1 ? schemaQualified : [];

			if (mergeTargets.length === 1 && canMutate(call)) {
				const target = items[mergeTargets[0]];
				mergePseudoIntoReal(
					call,
					target,
					intentField,
					targetIntentFieldFor(target),
					mergeIntentIntoArgumentsFor(target, tools, options, intentField),
				);
				pairedTargets.add(mergeTargets[0]);
				removed.add(i);
				stats.merged += 1;
				stats.changed = true;
				continue;
			}
		} else {
			const adjacentIndex =
				previousReal >= 0 && (nextReal < 0 || i - previousReal <= nextReal - i) ? previousReal : nextReal;
			if (adjacentIndex >= 0 && canMutate(call)) {
				const target = items[adjacentIndex];
				if (canMutate(target)) {
					mergePseudoIntoReal(
						call,
						target,
						intentField,
						targetIntentFieldFor(target),
						mergeIntentIntoArgumentsFor(target, tools, options, intentField),
					);
				} else {
					preservePseudoIntentAsMetadata(call, target, intentField);
				}
				pairedTargets.add(adjacentIndex);
				removed.add(i);
				stats.merged += 1;
				stats.changed = true;
				continue;
			}
		}

		const inferred = inferToolNameFromArgumentShape(args, tools, {
			intentField,
			offeredNames: options.offeredNames,
		});
		if (inferred && !incomplete && canMutate(call)) {
			applyInferredToolName(call, inferred, tools, options, intentField);
			canonicalizeInferredIntentArguments(call, tools, options, intentField);
			stats.inferred += 1;
			stats.changed = true;
			continue;
		}

		if (!incomplete && shouldDropSilently(call, args, intentField, exactIdentities) && canMutate(call)) {
			removed.add(i);
			stats.dropped += 1;
			stats.changed = true;
			continue;
		}

		unresolved.push(call);
		stats.unresolved += 1;
		// `_i` is never a usable tool name; mark the name so downstream checks see
		// it as missing rather than a legitimate tool named after a parameter.
		if (isPseudoIndex(i) && canMutate(call)) call.name = "";
	}

	const kept = items.filter((_, index) => !removed.has(index));
	return { calls: kept, unresolved, stats };
}

function providerCallId(toolCallId: string | undefined): string | undefined {
	if (!toolCallId) return undefined;
	const separator = toolCallId.indexOf("|");
	return separator >= 0 ? toolCallId.slice(0, separator) : toolCallId;
}

/**
 * Keep a native Responses replay snapshot consistent with the repaired
 * canonical tool calls. A renamed `_i` function call must replay under its
 * inferred name, and a merged or dropped pseudo-call must not resurrect a
 * contradictory function_call item on the next request.
 */
function syncOpenAIResponsesHistoryPayload(message: AssistantMessage, tools: readonly Tool[] | undefined): void {
	const payload = message.providerPayload;
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return;
	const callByWireId = new Map<string, ToolCall>();
	if (Array.isArray(message.content)) {
		for (const block of message.content) {
			if (block?.type !== "toolCall") continue;
			const wireId = providerCallId(block.id);
			if (wireId && !callByWireId.has(wireId)) callByWireId.set(wireId, block);
		}
	}
	const items: Array<Record<string, unknown>> = [];
	for (const item of payload.items) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			items.push(item);
			continue;
		}
		if (item.type !== "function_call" && item.type !== "custom_tool_call") {
			items.push(item);
			continue;
		}
		const callId = typeof item.call_id === "string" ? item.call_id : undefined;
		const call = callId ? callByWireId.get(callId) : undefined;
		if (!call) continue;
		const requestedTool =
			tools?.find(tool => tool.name === call.name) ??
			tools?.find(tool => tool.customWireName !== undefined && tool.customWireName === call.name);
		const historyName = item.type === "custom_tool_call" ? (requestedTool?.customWireName ?? call.name) : call.name;
		const next: Record<string, unknown> = { ...item, name: historyName };
		if (item.type === "function_call") {
			if (!call.incompleteArguments) next.arguments = JSON.stringify(call.arguments ?? {});
		} else {
			const input = asRecord(call.arguments)?.input;
			if (!call.incompleteArguments) {
				next.input = typeof input === "string" ? input : JSON.stringify(call.arguments ?? {});
			}
		}
		items.push(next);
	}
	payload.items = items;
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
	if (!Array.isArray(message.content)) {
		return { changed: false, merged: 0, inferred: 0, dropped: 0, unresolved: 0 };
	}
	const toolCalls: ToolCall[] = [];
	for (const block of message.content) {
		if (block?.type === "toolCall") toolCalls.push(block);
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
	for (const call of repaired.calls) {
		const mutableCall = call as ToolCall & { partialArgs?: string };
		if (mutableCall.partialArgs !== undefined && mutableCall.incompleteArguments !== true) {
			mutableCall.partialArgs = JSON.stringify(call.arguments ?? {});
		}
	}
	syncOpenAIResponsesHistoryPayload(message, tools);
	return repaired.stats;
}
