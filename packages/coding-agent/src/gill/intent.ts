import type { GillCallContext } from "./types";

const VERIFICATION_REQUEST_PATTERNS: readonly RegExp[] = [
	/\b(?:verify|verification|validate|confirm|double[- ]?check|re-?check|check\s+(?:again|it|this))\b/i,
	/(?:확인|검증|재확인|다시\s*확인)/u,
	/(?:確認|検証|再確認|確かめ)/u,
];

const ENUMERATIVE_REQUEST_PATTERNS: readonly RegExp[] = [
	/\b(?:count|counts|counting)\s+(?:the\s+)?(?:all|every|each|matches|match|lines?|results?|entries|items?|occurrences?)\b/i,
	/\b(?:count|counts|counting)\s+of\s+(?:the\s+)?(?:matches|lines?|results?|entries|items?|occurrences?)\b/i,
	/\b(?:tally|tallies|enumerate|enumerating)\b/i,
	/\b(?:how\s+many|number\s+of|total\s+number|exact\s+count)\b/i,
	/\b(?:list|show|give|report)\s+(?:all|every|each)\b/i,
	/\b(?:all|every|each)\s+(?:matches|match|results?|lines?|files?|entries|items?)\b/i,
	/\b(?:read|show|output|return|print|include|display|dump)\s+(?:the\s+)?(?:full|entire|whole|complete)\s+(?:file|log|contents?|output|text|list)\b/i,
	/\b(?:full|entire|whole|complete)\s+(?:file|log|contents?|output|text|list)\b/i,
	/\bin\s+full\b/i,
	/\blist\s+(?:the\s+)?(?:matches|results|lines|files|entries|items)\b/i,
	/(?:몇\s*개|개수|총\s*개수|전부|모두|모든|나열|목록|세어|카운트)/u,
	/(?:いくつ|件数|すべて|全て|全部|列挙|一覧|数えて)/u,
];

const EXHAUSTIVE_REQUEST_PATTERNS: readonly RegExp[] = [
	/\b(?:count|counts|counting)\s+(?:the\s+)?(?:all|every|each|matches|match|lines?|results?|entries|items?|occurrences?)\b/i,
	/\b(?:count|counts|counting)\s+of\s+(?:the\s+)?(?:matches|lines?|results?|entries|items?|occurrences?)\b/i,
	/\b(?:tally|tallies|enumerate|enumerating)\b/i,
	/\b(?:complete|full)\s+list\b/i,
	/\b(?:how\s+many|number\s+of|total\s+number|exact\s+count)\b/i,
	/\b(?:list|show|give|report)\s+(?:all|every|each)\b/i,
	/\b(?:all|every|each)\s+(?:matches|match|results?|lines?|files?|entries|items?)\b/i,
	/\blist\s+(?:the\s+)?(?:matches|results|lines|files|entries|items)\b/i,
	/(?:몇\s*개|개수|총\s*개수|전부|모두|모든|나열|목록|세어|카운트)/u,
	/(?:いくつ|件数|すべて|全て|全部|列挙|一覧|数えて)/u,
];

/** True when the request explicitly asks to verify or re-check the evidence. */
export function isVerificationRequest(context: GillCallContext): boolean {
	const currentRequest = context.recentTask.trim() || context.task.trim();
	const text = [currentRequest, context.intent]
		.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
		.join("\n");
	return text.length > 0 && VERIFICATION_REQUEST_PATTERNS.some(pattern => pattern.test(text));
}

/** True when the request asks for every match or an exact count, where dropping lines is harmful. */
export function isEnumerativeRequest(context: GillCallContext): boolean {
	const currentRequest = context.recentTask.trim() || context.task.trim();
	const text = [currentRequest, context.intent]
		.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
		.join("\n");
	if (text.length === 0) return false;
	return ENUMERATIVE_REQUEST_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Conservative predicate for transformative exhaustive projection. Uses only the
 * current request (latest real user task, or the initial task if no later one)
 * and explicit tool-call intent; broad "full file"/"entire output" phrasings stay
 * on the safe shaping-skip path instead of rewriting output.
 */
export function isExhaustiveRequest(context: GillCallContext): boolean {
	const currentRequest = context.recentTask.trim() || context.task.trim();
	const text = [currentRequest, context.intent].filter((part): part is string => part.trim().length > 0).join("\n");
	if (text.length === 0) return false;
	return EXHAUSTIVE_REQUEST_PATTERNS.some(pattern => pattern.test(text));
}
