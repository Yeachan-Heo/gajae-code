import * as z from "zod/v4";
import { GILL_SEARCH_TERMS_FIELD, gillSearchTermsSchema } from "../gill/schema";

interface GillSettingsSession {
	readonly settings?: {
		get(key: "gill.enabled"): unknown;
	};
}

function gillEnabled(session?: GillSettingsSession): boolean {
	return session?.settings?.get("gill.enabled") === true;
}

export const searchSchema = z
	.object({
		pattern: z.string().describe("regex pattern"),
		paths: z
			.array(z.string().describe("file, directory, glob, or internal URL to search"))
			.min(1)
			.optional()
			.describe(
				"files, directories, globs, or internal URLs to search (defaults to the working directory when omitted)",
			),
		i: z.boolean().optional().describe("case-insensitive search"),
		gitignore: z.boolean().optional().describe("respect gitignore"),
		skip: z
			.number()
			.optional()
			.describe("files to skip before collecting results — use to paginate when the prior call hit the file limit"),
		timeout: z.number().min(0.5).max(60).default(5).describe("timeout in seconds (0.5–60)").optional(),
	})
	.strict();

export const searchSchemaWithGill = searchSchema.extend({
	[GILL_SEARCH_TERMS_FIELD]: gillSearchTermsSchema,
});

export type SearchToolSchema = typeof searchSchema | typeof searchSchemaWithGill;

export function searchToolSchemaForSession(session?: GillSettingsSession): SearchToolSchema {
	return gillEnabled(session) ? searchSchemaWithGill : searchSchema;
}

export const findSchema = z
	.object({
		paths: z.array(z.string().describe("glob including search path")).min(1).describe("globs including search paths"),
		hidden: z.boolean().default(true).describe("include hidden files").optional(),
		gitignore: z.boolean().default(true).describe("respect gitignore").optional(),
		limit: z.number().default(1000).describe("max results").optional(),
		timeout: z.number().min(0.5).max(60).default(5).describe("timeout in seconds (0.5–60)").optional(),
	})
	.strict();

export const findSchemaWithGill = findSchema.extend({
	[GILL_SEARCH_TERMS_FIELD]: gillSearchTermsSchema,
});

export type FindToolSchema = typeof findSchema | typeof findSchemaWithGill;

export function findToolSchemaForSession(session?: GillSettingsSession): FindToolSchema {
	return gillEnabled(session) ? findSchemaWithGill : findSchema;
}

export const astGrepSchema = z.object({
	pat: z.string().describe("ast pattern"),
	paths: z
		.array(z.string().describe("file, directory, glob, or internal URL to search"))
		.min(1)
		.describe("files, directories, globs, or internal URLs to search"),
	skip: z.number().default(0).describe("matches to skip").optional(),
});

export const astGrepSchemaWithGill = astGrepSchema.extend({
	[GILL_SEARCH_TERMS_FIELD]: gillSearchTermsSchema,
});

export type AstGrepToolSchema = typeof astGrepSchema | typeof astGrepSchemaWithGill;

export function astGrepToolSchemaForSession(session?: GillSettingsSession): AstGrepToolSchema {
	return gillEnabled(session) ? astGrepSchemaWithGill : astGrepSchema;
}
