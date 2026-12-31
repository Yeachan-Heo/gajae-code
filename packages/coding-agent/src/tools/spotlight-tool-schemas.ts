import * as z from "zod/v4";
import { SPOTLIGHT_SEARCH_TERMS_FIELD, spotlightSearchTermsSchema } from "../spotlight/schema";

interface SpotlightSettingsSession {
	readonly settings?: {
		get(key: "spotlight.enabled"): unknown;
	};
}

function spotlightEnabled(session?: SpotlightSettingsSession): boolean {
	return session?.settings?.get("spotlight.enabled") === true;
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

export const searchSchemaWithSpotlight = searchSchema.extend({
	[SPOTLIGHT_SEARCH_TERMS_FIELD]: spotlightSearchTermsSchema,
});

export type SearchToolSchema = typeof searchSchema | typeof searchSchemaWithSpotlight;

export function searchToolSchemaForSession(session?: SpotlightSettingsSession): SearchToolSchema {
	return spotlightEnabled(session) ? searchSchemaWithSpotlight : searchSchema;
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

export const findSchemaWithSpotlight = findSchema.extend({
	[SPOTLIGHT_SEARCH_TERMS_FIELD]: spotlightSearchTermsSchema,
});

export type FindToolSchema = typeof findSchema | typeof findSchemaWithSpotlight;

export function findToolSchemaForSession(session?: SpotlightSettingsSession): FindToolSchema {
	return spotlightEnabled(session) ? findSchemaWithSpotlight : findSchema;
}

export const astGrepSchema = z.object({
	pat: z.string().describe("ast pattern"),
	paths: z
		.array(z.string().describe("file, directory, glob, or internal URL to search"))
		.min(1)
		.describe("files, directories, globs, or internal URLs to search"),
	skip: z.number().default(0).describe("matches to skip").optional(),
});

export const astGrepSchemaWithSpotlight = astGrepSchema.extend({
	[SPOTLIGHT_SEARCH_TERMS_FIELD]: spotlightSearchTermsSchema,
});

export type AstGrepToolSchema = typeof astGrepSchema | typeof astGrepSchemaWithSpotlight;

export function astGrepToolSchemaForSession(session?: SpotlightSettingsSession): AstGrepToolSchema {
	return spotlightEnabled(session) ? astGrepSchemaWithSpotlight : astGrepSchema;
}
