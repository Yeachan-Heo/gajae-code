import * as fs from "node:fs/promises";
import * as util from "node:util";
import { isEexist } from "@gajae-code/utils";
import { applyEdits, type Edit, findNodeAtLocation, type Node, parseTree } from "jsonc-parser";
import {
	type CatalogRow,
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	type ModelsDevModel,
	type ModelsDevProviderDescriptor,
	UNK_CONTEXT_WINDOW,
	UNK_MAX_TOKENS,
} from "../src/provider-models/openai-compat";
import type { Model, ModelCost } from "../src/types";
import { toNumber } from "../src/utils";
import { isSafeCatalogModelId } from "../src/utils/discovery/openai-compatible";

export type Catalog = Record<string, Record<string, Model>>;
export type EndpointRow = CatalogRow & { key: string };

export function keyOf(model: Model): string {
	return `${model.provider}/${model.id}`;
}

export function parseModelSelection(args: string[]): Set<string> | undefined {
	if (!args.length) return undefined;
	const { values } = util.parseArgs({ args, options: { only: { type: "string", multiple: true } } });
	const keys = new Set(values.only);
	if (!keys.size) throw new Error("Expected --only provider/model");
	for (const key of keys) {
		const slash = key.indexOf("/");
		const provider = key.slice(0, slash);
		const id = key.slice(slash + 1);
		if (slash < 1 || /[\s*?[\]]/u.test(provider) || !isSafeCatalogModelId(id) || /[\s*?]/u.test(id)) {
			throw new Error(`Expected --only provider/model, got ${JSON.stringify(key)}`);
		}
	}
	return keys;
}

// Keep raw metadata alongside the exact IDs emitted by provider transforms (e.g. Bedrock regions).
// Static appendModels rows have no current source and must never satisfy --only.
export function selectionDescriptors(raw: Map<Model, ModelsDevModel>): ModelsDevProviderDescriptor[] {
	return MODELS_DEV_PROVIDER_DESCRIPTORS.map(desc => ({
		...desc,
		transformModel(model, id, source) {
			const result = desc.transformModel ? desc.transformModel(model, id, source) : model;
			if (result) {
				for (const row of Array.isArray(result) ? result : [result]) raw.set(row, source);
			}
			return result;
		},
	}));
}

function validPrice(value: number | undefined): boolean {
	return value !== undefined && Number.isFinite(value) && value >= 0;
}

function validLimit(value: unknown, unknownLimit: number): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value !== unknownLimit;
}

// Check the winning input before seed fallback, normalization and injections can mask missing data.
export function validateSelection(
	keys: Set<string>,
	raw: Map<Model, ModelsDevModel>,
	modelsDev: Model[],
	discovered: Model[],
	endpointRows: EndpointRow[],
): void {
	for (const key of keys) {
		const mapped = modelsDev.filter(row => keyOf(row) === key);
		const matches = mapped.length ? mapped.filter(row => raw.has(row)) : discovered.filter(row => keyOf(row) === key);
		// The model manager returns one model per ID even when the endpoint returned several eligible rows.
		const rows = mapped.length ? [] : endpointRows.filter(row => row.key === key);
		if (rows.length > 1) throw new Error(`${key}: expected one fresh source, found ${rows.length}`);
		if (matches.length !== 1) throw new Error(`${key}: expected one fresh source, found ${matches.length}`);
		const model = matches[0];
		const source = raw.get(model);
		const input = source ? source.cost?.input : toNumber(rows[0]?.input);
		const output = source ? source.cost?.output : toNumber(rows[0]?.output);
		if (!validPrice(input) || !validPrice(output)) {
			throw new Error(`${key}: missing or invalid input/output pricing`);
		}
		if (
			!validLimit(source ? source.limit?.context : rows[0]?.contextWindow, UNK_CONTEXT_WINDOW) ||
			!validLimit(source ? source.limit?.output : rows[0]?.maxTokens, UNK_MAX_TOKENS) ||
			!validLimit(model.contextWindow, UNK_CONTEXT_WINDOW) ||
			!validLimit(model.maxTokens, UNK_MAX_TOKENS)
		) {
			const refs = modelsDev.filter(row => row.id === model.id && row.provider !== model.provider).map(keyOf);
			throw new Error(
				`${key}: missing or unknown limits${refs.length ? `, check references: ${refs.join(", ")}` : ""}`,
			);
		}
	}
}

function reportChanges(seed: Catalog, generated: Catalog, endpointRows: EndpointRow[]): void {
	const sources = Map.groupBy(endpointRows, row => row.key);
	for (const [provider, models] of Object.entries(seed)) {
		for (const [id, before] of Object.entries(models)) {
			let after = generated[provider]?.[id];
			if (!after) continue;
			// Runtime discovery can keep a bundled price when a provider explicitly reports zero.
			// Compare against that zero without changing the generated row or runtime policy.
			const rows = sources.get(`${provider}/${id}`);
			if (rows?.length === 1) {
				const cost = { ...after.cost };
				if (toNumber(rows[0].input) === 0) cost.input = 0;
				if (toNumber(rows[0].output) === 0) cost.output = 0;
				after = { ...after, cost };
			}
			const fields = Object.keys({ ...before, ...after }) as (keyof Model)[];
			const changes = fields.flatMap(field => {
				if (Bun.deepEquals(before[field], after[field])) return [];
				if (field !== "cost") return [field];
				return (Object.keys(after.cost) as (keyof ModelCost)[])
					.filter(rate => before.cost[rate] !== after.cost[rate])
					.map(rate => `cost.${rate} ${before.cost[rate]} -> ${after.cost[rate]}`);
			});
			if (changes.length) console.log(`Kept ${provider}/${id} (would change: ${changes.join(", ")})`);
		}
	}
}

// Insert only new members. Re-serializing the seed changes unrelated numeric literals (3.0 -> 3).
function insertMembers(node: Node, members: object, prefix: string, indent: string, eol: string): Edit {
	const json = JSON.stringify(members, null, indent);
	const rows = json.slice(1, -2).replaceAll("\n", eol + prefix);
	return { offset: node.offset + 1, length: 0, content: rows + (node.children?.length ? "," : eol + prefix) };
}

export function renderSelection(
	text: string,
	generated: Catalog,
	keys: Set<string>,
	endpointRows: EndpointRow[] = [],
): string {
	const seed: Catalog = JSON.parse(text);
	const additions = new Map<string, Record<string, Model>>();
	for (const key of [...keys].sort()) {
		const index = key.indexOf("/");
		const provider = key.slice(0, index);
		const id = key.slice(index + 1);
		const model = generated[provider]?.[id];
		if (!model || model.provider !== provider || model.id !== id)
			throw new Error(`${key}: excluded by catalog policy`);
		if (seed[provider] && Object.hasOwn(seed[provider], id)) continue;
		const target = model.contextPromotionTarget;
		if (target) {
			const dependency = target.includes("/") ? target : `${provider}/${target}`;
			const slash = dependency.indexOf("/");
			const existing = seed[dependency.slice(0, slash)];
			if (!keys.has(dependency) && !Object.hasOwn(existing ?? {}, dependency.slice(slash + 1))) {
				throw new Error(`${key}: missing promotion target ${dependency}, select it explicitly`);
			}
		}
		const rows: Record<string, Model> = additions.get(provider) ?? Object.create(null);
		rows[id] = model;
		additions.set(provider, rows);
	}

	reportChanges(seed, generated, endpointRows);
	if (!additions.size) return text;
	const root = parseTree(text);
	if (root?.type !== "object") throw new Error("Expected a catalog object");
	const indent = text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const edits: Edit[] = [];
	const newProviders: Catalog = Object.create(null);
	for (const [provider, rows] of additions) {
		const node = findNodeAtLocation(root, [provider]);
		if (!node) newProviders[provider] = rows;
		else if (node.type === "object") edits.push(insertMembers(node, rows, indent, indent, eol));
		else throw new Error(`Invalid catalog entry for ${provider}`);
	}
	if (Object.keys(newProviders).length) edits.push(insertMembers(root, newProviders, "", indent, eol));
	return applyEdits(text, edits);
}

// Reserve the destination only during publication. Renaming the staged file releases
// the reservation and publishes the complete catalog in the same operation.
export async function commitCatalog(catalogPath: string, seed: string, output: string): Promise<void> {
	const pending = `${catalogPath}.lock`;
	const file = await fs.open(pending, "wx").catch(error => {
		if (!isEexist(error)) throw error;
		throw new Error(`Catalog write in progress (${pending}). Retry after it finishes.`);
	});
	try {
		try {
			await Bun.write(Bun.file(file.fd), output);
		} finally {
			await file.close();
		}
		if ((await Bun.file(catalogPath).text()) !== seed) {
			throw new Error("Catalog changed during discovery. Rerun with the updated seed.");
		}
		await fs.rename(pending, catalogPath);
	} catch (error) {
		await fs.unlink(pending);
		throw error;
	}
}
