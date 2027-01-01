/**
 * Model-facing Gill argument: an optional list of search terms for line
 * ranking. Added to Bash/search tool schemas only while Gill is enabled so
 * sessions with Gill off keep byte-identical tool schemas and prompt cache.
 */
import * as z from "zod/v4";

export const GILL_SEARCH_TERMS_FIELD = "searchTerms";

export const gillSearchTermsSchema = z
	.string()
	.optional()
	.describe(
		"Optional Gill ranking terms. When a result is large and you already know words likely to appear in the lines you need, put those words here in the language of the output (for example: login, auth, JWT, expired, 401). Used only to rank lines and never changes what the tool executes.",
	);
