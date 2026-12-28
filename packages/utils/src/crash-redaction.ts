/**
 * Best-effort credential scrubbing for durable crash records.
 *
 * This is a *persistence-time* scrub: it keeps obvious credential shapes out of
 * a file GJC keeps indefinitely. It is explicitly NOT a privacy guarantee and
 * must never be treated as one for data that leaves the machine — outbound
 * text goes through `sanitizeExternalCrashV1` instead.
 */

declare const originalTextBrand: unique symbol;
declare const redactedTextBrand: unique symbol;

/**
 * Text no detection rule has edited yet. Every rule reads only this type, so output of a previous
 * redaction cannot be fed back into detection: `RedactedText` is a different brand.
 */
export type OriginalText = string & { readonly [originalTextBrand]: "original" };

/** Text produced by the single application pass; never accepted by a detector. */
export type RedactedText = string & { readonly [redactedTextBrand]: "redacted" };

/** One range of original text replaced by `label`; an empty label deletes the range. */
export interface RedactionRange {
	readonly start: number;
	readonly end: number;
	readonly label: string;
}

export type RedactionRanges = readonly RedactionRange[];

/** The only conversion from caller input to text a detector may read. */
export function asOriginalText(value: string): OriginalText {
	return value as OriginalText;
}

/**
 * Merge overlapping or touching ranges in application order. The range that starts first (the
 * longer one on a tie) keeps its label, so a container's mask owns the line rules inside it.
 */
export function mergeRedactionRanges(ranges: RedactionRanges): RedactionRange[] {
	if (ranges.length === 0) return [];
	const sorted = [...ranges].sort((left, right) => left.start - right.start || right.end - left.end);
	const merged: RedactionRange[] = [];
	for (const range of sorted) {
		if (range.end <= range.start) continue;
		const last = merged[merged.length - 1];
		if (last !== undefined && range.start < last.end) {
			if (range.end > last.end) {
				merged[merged.length - 1] = { start: last.start, end: range.end, label: last.label };
			}
			continue;
		}
		merged.push(range);
	}
	return merged;
}

/**
 * Replace every detection range in one pass over the original text. This is the only function that
 * turns `OriginalText` into `RedactedText`; overlapping ranges merge, and the range that starts
 * first (the longer one on a tie) keeps its label. A label may be a marker or empty to delete.
 */
export function applyRedactions(original: OriginalText, ranges: RedactionRanges): RedactedText {
	const merged = mergeRedactionRanges(ranges);
	if (merged.length === 0) return original as unknown as RedactedText;
	const parts: string[] = [];
	let cursor = 0;
	for (const range of merged) {
		parts.push(original.slice(cursor, range.start), range.label);
		cursor = range.end;
	}
	parts.push(original.slice(cursor));
	return parts.join("") as RedactedText;
}

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_LABEL = "PRIVATE KEY-----";

/** Marker substituted for a complete private-key block. */
export const PRIVATE_KEY_REDACTION_MARKER = "«redacted-private-key»";

/** Half-open range of one private-key block inside the scanned text. */
export interface PrivateKeySpan {
	readonly start: number;
	readonly end: number;
}

/** Header or footer end, or -1. The type prefix is only A-Z, digits, and spaces, then the label. */
function privateKeyMarkerEnd(text: string, at: number, token: string): number {
	let j = at + token.length;
	const n = text.length;
	while (j < n) {
		if (text.startsWith(PEM_LABEL, j)) return j + PEM_LABEL.length;
		const c = text.charCodeAt(j);
		if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 32) {
			j++;
			continue;
		}
		return -1;
	}
	return -1;
}

/**
 * Find complete private-key blocks and bounded bodies of unmatched outer openers.
 * Nested banners must not leave an outer key body exposed when only the inner block closes.
 */
function findPrivateKeySpansIn(text: string): PrivateKeySpan[] {
	// Without any footer nothing can pair, so a long run of unclosed banners stays linear.
	if (!text.includes(PEM_END)) return [];
	const spans: PrivateKeySpan[] = [];
	// Openers pair with the nearest opener before a footer (LIFO). An opener that is itself inside
	// a YAML scalar or a credential container is therefore left unmatched when a real block opens
	// after it, instead of pairing forward and swallowing the diagnostics in between.
	const openers: number[] = [];
	let lastPairedFooter = -1;
	// Advance only the consumed cursor; many openers can share the same distant footer.
	let begin = text.indexOf(PEM_BEGIN);
	let end = text.indexOf(PEM_END);
	while (end >= 0) {
		if (begin >= 0 && begin < end) {
			const headerEnd = privateKeyMarkerEnd(text, begin, PEM_BEGIN);
			if (headerEnd >= 0) openers.push(begin);
			begin = text.indexOf(PEM_BEGIN, begin + PEM_BEGIN.length);
			continue;
		}
		const footerEnd = privateKeyMarkerEnd(text, end, PEM_END);
		if (footerEnd >= 0 && openers.length > 0) {
			spans.push({ start: openers.pop() as number, end: footerEnd });
			lastPairedFooter = end;
		}
		end = text.indexOf(PEM_END, end + PEM_END.length);
	}
	const quoteScan = createSerializedLineQuoteScan();
	for (const begin of openers) {
		// Only an enclosing opener needs body masking. A certificate footer cannot close a key.
		if (begin > lastPairedFooter) break;
		const headerEnd = privateKeyMarkerEnd(text, begin, PEM_BEGIN);
		const bodyEnd = unpairedPrivateKeyBodyEnd(text, headerEnd, serializedValueQuoteAt(text, headerEnd, quoteScan));
		if (bodyEnd > headerEnd) spans.push({ start: begin, end: bodyEnd });
	}
	spans.sort((left, right) => left.start - right.start);
	return spans;
}

/** Locate the private-key blocks of one original text. */
export function findPrivateKeySpans(text: OriginalText): PrivateKeySpan[] {
	return findPrivateKeySpansIn(text);
}

/** Whether `character` can appear in a printed PEM body value. */
function isPemBodyCharacter(character: string | undefined): boolean {
	if (character === undefined) return false;
	const code = character.charCodeAt(0);
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		character === "+" ||
		character === "/" ||
		character === "_" ||
		character === "-"
	);
}

/** Length of a physical or serialized line break at `at`, or 0. */
function lineBreakLengthAt(text: string, at: number): number {
	if (text[at] === "\n") return 1;
	if (text[at] === "\r") return text[at + 1] === "\n" ? 2 : 1;
	const serialized = serializedLineBreakEnd(text, at);
	return serialized < 0 ? 0 : serialized - at;
}

/**
 * Characters that can close a serialized value holding a PEM body. Inside a quoted serialized
 * value only that value's own quote ends it: a comma there is string content, not a delimiter.
 */
function isSerializedValueEnd(character: string | undefined, quote: string | undefined): boolean {
	if (character === undefined) return false;
	if (quote !== undefined) return character === quote;
	return (
		character === '"' ||
		character === "'" ||
		character === "," ||
		character === "}" ||
		character === "]" ||
		character === ")"
	);
}

/**
 * Forward-only quote state for one physical line across ascending opener positions. The state
 * advances once over the text, resetting at each line break, so many unmatched openers sharing a
 * line cannot rescan the prefix before each one.
 */
interface SerializedLineQuoteScan {
	at: number;
	lineStart: number;
	quote: string | undefined;
}

function createSerializedLineQuoteScan(): SerializedLineQuoteScan {
	return { at: 0, lineStart: 0, quote: undefined };
}

/**
 * The quote that opened the serialized string still containing `target`, if any. A serialized
 * string cannot hold a raw line break, so its opening quote is on the same physical line. Text
 * inside that string is bounded by the quote alone; spaces and commas are content, not delimiters.
 */
function serializedValueQuoteAt(text: string, target: number, scan: SerializedLineQuoteScan): string | undefined {
	while (scan.at < target) {
		const character = text[scan.at] as string;
		if (character === "\n") {
			scan.at++;
			scan.lineStart = scan.at;
			scan.quote = undefined;
			continue;
		}
		if (character === "\\" && text[scan.at + 1] !== "\n" && text[scan.at + 1] !== "\r") {
			scan.at += 2;
			continue;
		}
		if (scan.quote !== undefined) {
			if (character === scan.quote) scan.quote = undefined;
			scan.at++;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			if (opensQuotedValue(text, scan.at, scan.lineStart)) scan.quote = character;
		}
		scan.at++;
	}
	return scan.quote;
}

/**
 * End of the body an unpaired opener still owns. The banner's own line is never body: the body
 * starts after the first break, and trailing spaces before that break belong to the banner, so a
 * banner padded with any run of spaces still owns the base64 line under it. The body is then the
 * maximal run of key-shaped lines: each line holds only base64 characters (plus optional padding
 * and indentation) and ends at a line break or at the delimiter that closes the serialized value.
 * Anything else ends the body, so a sibling field (`Note: keep`) or a prose suffix is not body and
 * a replacement bounded here never deletes it.
 */
function unpairedPrivateKeyBodyEnd(text: string, headerEnd: number, valueQuote: string | undefined): number {
	// A banner inside a quoted serialized value is ended by that value's quote, never by a comma
	// or brace that is string content.
	let bannerEnd = headerEnd;
	while (text[bannerEnd] === " " || text[bannerEnd] === "\t") bannerEnd++;
	const firstBreak = lineBreakLengthAt(text, bannerEnd);
	if (firstBreak === 0) return headerEnd;
	let cursor = bannerEnd + firstBreak;
	let end = headerEnd;
	while (cursor < text.length) {
		let bodyStart = cursor;
		while (text[bodyStart] === " " || text[bodyStart] === "\t") bodyStart++;
		let bodyEnd = bodyStart;
		while (isPemBodyCharacter(text[bodyEnd])) bodyEnd++;
		if (bodyEnd === bodyStart) break;
		if (text[bodyEnd] === "=") {
			let padded = bodyEnd;
			while (text[padded] === "=" && padded - bodyEnd < 2) padded++;
			// `=` inside the value is not padding; this is an assignment, not a body line.
			if (isPemBodyCharacter(text[padded])) break;
			bodyEnd = padded;
		}
		let trailing = bodyEnd;
		while (text[trailing] === " " || text[trailing] === "\t") trailing++;
		const nextBreak = lineBreakLengthAt(text, trailing);
		// A break or the delimiter that actually closes this serialized value ends the body line;
		// any other text after the base64 run (a colon, another word, a comma inside the still-open
		// string) means this line is not body at all.
		if (nextBreak === 0 && trailing < text.length && !isSerializedValueEnd(text[trailing], valueQuote)) break;
		end = bodyEnd;
		if (nextBreak === 0) break;
		cursor = trailing + nextBreak;
	}
	return end;
}

/** Locate every private-key opener that no footer closes, bounded to the body it owns. */
export function findUnpairedPrivateKeySpans(text: string): PrivateKeySpan[] {
	const paired = findPrivateKeySpansIn(text);
	const spans: PrivateKeySpan[] = [];
	const quoteScan = createSerializedLineQuoteScan();
	let at = 0;
	let pairedIndex = 0;
	while (at < text.length) {
		const begin = text.indexOf(PEM_BEGIN, at);
		if (begin < 0) break;
		const headerEnd = privateKeyMarkerEnd(text, begin, PEM_BEGIN);
		if (headerEnd < 0) {
			at = begin + PEM_BEGIN.length;
			continue;
		}
		// `paired` is sorted by start and openers are visited in ascending order, so the
		// active interval only moves forward. Overlapping nested spans still cover every
		// opener inside them because the outer span ends last.
		while (pairedIndex < paired.length && (paired[pairedIndex] as PrivateKeySpan).end <= begin) pairedIndex++;
		const enclosing = paired[pairedIndex];
		if (enclosing !== undefined && begin >= enclosing.start && begin < enclosing.end) {
			at = headerEnd;
			continue;
		}
		spans.push({
			start: begin,
			end: unpairedPrivateKeyBodyEnd(text, headerEnd, serializedValueQuoteAt(text, headerEnd, quoteScan)),
		});
		at = headerEnd;
	}
	return spans;
}

/** Historical v1 pairing: first opener with the first footer after it, stopping when unmatched. */
function findPrivateKeySpansLegacy(text: string): PrivateKeySpan[] {
	const spans: PrivateKeySpan[] = [];
	let i = 0;
	while (i < text.length) {
		const start = text.indexOf(PEM_BEGIN, i);
		if (start < 0) break;
		const headerEnd = privateKeyMarkerEnd(text, start, PEM_BEGIN);
		if (headerEnd < 0) {
			i = start + PEM_BEGIN.length;
			continue;
		}
		let footerEnd = -1;
		let j = headerEnd;
		while (j < text.length) {
			const endAt = text.indexOf(PEM_END, j);
			if (endAt < 0) break;
			const candidate = privateKeyMarkerEnd(text, endAt, PEM_END);
			if (candidate >= 0) {
				footerEnd = candidate;
				break;
			}
			j = endAt + PEM_END.length;
		}
		if (footerEnd < 0) break;
		spans.push({ start, end: footerEnd });
		i = footerEnd;
	}
	return spans;
}

/** Replace each complete private-key block in one forward pass (v1 rules only). */
function redactPemPrivateKeys(text: string): string {
	const spans = findPrivateKeySpansLegacy(text);
	if (spans.length === 0) return text;
	const parts: string[] = [];
	let cursor = 0;
	for (const span of spans) {
		parts.push(text.slice(cursor, span.start), PRIVATE_KEY_REDACTION_MARKER);
		cursor = span.end;
	}
	parts.push(text.slice(cursor));
	return parts.join("");
}

const CREDENTIAL_KEY_SEPARATOR = "[._\\t -]*";
const CREDENTIAL_KEY_LABELS = `api${CREDENTIAL_KEY_SEPARATOR}key|apikey|account${CREDENTIAL_KEY_SEPARATOR}key|shared${CREDENTIAL_KEY_SEPARATOR}access${CREDENTIAL_KEY_SEPARATOR}key|shared${CREDENTIAL_KEY_SEPARATOR}access${CREDENTIAL_KEY_SEPARATOR}signature|access${CREDENTIAL_KEY_SEPARATOR}token|refresh${CREDENTIAL_KEY_SEPARATOR}token|id${CREDENTIAL_KEY_SEPARATOR}token|session${CREDENTIAL_KEY_SEPARATOR}key|session${CREDENTIAL_KEY_SEPARATOR}token|client${CREDENTIAL_KEY_SEPARATOR}secret|aws${CREDENTIAL_KEY_SEPARATOR}secret${CREDENTIAL_KEY_SEPARATOR}access${CREDENTIAL_KEY_SEPARATOR}key|secret${CREDENTIAL_KEY_SEPARATOR}key${CREDENTIAL_KEY_SEPARATOR}base|secret${CREDENTIAL_KEY_SEPARATOR}key|secret${CREDENTIAL_KEY_SEPARATOR}access${CREDENTIAL_KEY_SEPARATOR}key|encryption${CREDENTIAL_KEY_SEPARATOR}key|signing${CREDENTIAL_KEY_SEPARATOR}key|password${CREDENTIAL_KEY_SEPARATOR}(?:confirmation|confirm)|password|passwd|pwd|pw|passphrase|auth|authorization|bearer|private${CREDENTIAL_KEY_SEPARATOR}token|token|secrets?|credentials?|private${CREDENTIAL_KEY_SEPARATOR}key|cookies?`;
const CREDENTIAL_KEY_LABELS_V1 = CREDENTIAL_KEY_LABELS.replace("|pw|", "|");
/**
 * A complete value that an earlier redaction pass (this module or a caller's) already
 * replaced. The closing `]` is optional because unquoted values stop before `]`; the
 * container rule only leaves a bracketed placeholder in place when a field boundary
 * follows it, so the unbracketed form never hides a trailing secret.
 */
const REDACTION_PLACEHOLDER_PATTERN = /^(?:«redacted(?:-[a-z]+(?:-[a-z]+)*)?»|\[REDACTED_[A-Z]+(?:_[A-Z]+)*\]?)$/;
const REDACTION_PLACEHOLDER_BOUNDARY_PATTERN = /^(?:$|[\s,;})"'`\\])/;
const UNQUOTED_VALUE_DELIMITER_PATTERN = /[\s,;"'`}\]]/;
const CREDENTIAL_CAMEL_COMPOUND_SUFFIXES =
	"AccessToken|RefreshToken|IdToken|SessionToken|ClientSecret|EncryptionKey|SigningKey";
const CREDENTIAL_CAMEL_SIMPLE_SUFFIXES =
	"SecretAccessKey|Authorization|Credentials|Credential|AccountKey|ApiKey|SecretKey|PrivateKey|SessionKey|Passphrase|Password|Passwd|Pwd|Pw|Secrets|Secret|Bearer|Cookies|Cookie|Token|Auth";
const CREDENTIAL_CAMEL_SIMPLE_SUFFIXES_V1 = CREDENTIAL_CAMEL_SIMPLE_SUFFIXES.replace("|Pw|", "|");
const CREDENTIAL_CAMEL_PREFIX = "(?:[a-z0-9]+(?:[A-Z]{2,})?|[A-Z][a-z0-9]+(?:[A-Z]{2,})?|[A-Z]{2,})";
const CREDENTIAL_CAMEL_COMPOUND_PREFIX = "(?:[a-z0-9]{2,}(?:[A-Z]{2,})?|[A-Z][a-z0-9]+(?:[A-Z]{2,})?|[A-Z]{2,})";
const CREDENTIAL_CAMEL_MULTI_PREFIX_SEGMENT = "(?:[A-Z][a-z0-9]+|[A-Z]{2,}(?=[A-Z][a-z0-9]))";
const CREDENTIAL_CAMEL_MULTI_PREFIX = `(?:[a-z0-9]{2,}|[A-Z][a-z0-9]+|[A-Z]{2,})(?:${CREDENTIAL_CAMEL_MULTI_PREFIX_SEGMENT})+(?:[A-Z]{2,})?`;
const AUTHORIZATION_HEADER_PREFIX = String.raw`(?<![A-Za-z0-9_-])((?:\\*["'\x60]?-*)(?:[A-Za-z0-9][A-Za-z0-9_-]*[_-])?(?:auth|authorization)(?:\\*["'\x60]?\s*:\s*))`;
// Avoid splitting recognized multiword labels at their final component (e.g. `API Key`).
const CREDENTIAL_COMPOUND_FIELD_PREFIX =
	"(?:api|account|access|refresh|id|session|client|aws|secret|private|encryption|signing|key)";
const CREDENTIAL_VALUE_QUOTED_BOUNDARY = String.raw`(?=$|[\s,;}):.\]]|/?>)`;
const CREDENTIAL_VALUE_QUOTED_BOUNDARY_PATTERN = new RegExp(`^${CREDENTIAL_VALUE_QUOTED_BOUNDARY}`);
const CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN = String.raw`[^\s,;}\]]*`;
const CREDENTIAL_AUTHORIZATION_VALUE_PATTERN = new RegExp(
	String.raw`${AUTHORIZATION_HEADER_PREFIX}(?!\s*(?:["'«\x60]|\\+["'\x60]))(?:(?!\\+n|\\+r\\+n)[^\r\n])+`,
	"gi",
);
const CREDENTIAL_KEY_WORD_PATTERN = /key|token|secret|pass|pw|auth|bearer|credential|cookie|signature/i;
const AUTH_SCHEME_CANDIDATE_PATTERN = /(?:bearer|basic|token)\s/i;
const AUTH_HEADER_SCHEME_PATTERN = /(?<![A-Za-z0-9_-])(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const OPENAI_STYLE_API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const GITHUB_CLASSIC_TOKEN_PATTERN = /\bgh[opsur]_[A-Za-z0-9]{16,}\b/g;
const GITHUB_FINE_GRAINED_TOKEN_PATTERN = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const SLACK_TOKEN_PATTERN = /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g;
const NPM_TOKEN_PATTERN = /\bnpm_[A-Za-z0-9]{20,}\b/g;
const GITLAB_TOKEN_PATTERN = /\bglpat-[A-Za-z0-9_-]{20,}\b/g;
const STRIPE_KEY_PATTERN = /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const HUGGINGFACE_TOKEN_PATTERN = /\bhf_[A-Za-z0-9]{20,}\b/g;
const AWS_ACCESS_KEY_ID_PATTERN = /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g;
const COOKIE_CANDIDATE_PATTERN = /cookie/i;
const AUTH_LABEL_CANDIDATE_PATTERN = /auth/i;
const SESSION_ID_CANDIDATE_PATTERN = /session[_-]?id/i;
const SESSION_ID_ASSIGNMENT_PATTERN =
	/(?<![A-Za-z0-9_])(["']?session(?:id|[_-]id)["']?\s*[=:]\s*["']?)[^\s"',;}\]]{8,}/gi;
const SESSION_ID_ENCODED_PATTERN = /(?<![A-Za-z0-9_%])(session(?:id|[_-]id)%3[Dd])[A-Za-z0-9._~%-]{8,}/gi;

const AWS_SECRET_KEY_CHAR_TABLE = new Uint8Array(128);
for (let code = 48; code <= 57; code++) AWS_SECRET_KEY_CHAR_TABLE[code] = 1; // 0-9
for (let code = 65; code <= 90; code++) AWS_SECRET_KEY_CHAR_TABLE[code] = 1; // A-Z
for (let code = 97; code <= 122; code++) AWS_SECRET_KEY_CHAR_TABLE[code] = 1; // a-z
AWS_SECRET_KEY_CHAR_TABLE[43] = 1; // +
AWS_SECRET_KEY_CHAR_TABLE[47] = 1; // /

function isAwsSecretKeyChar(code: number): boolean {
	return code < 128 && AWS_SECRET_KEY_CHAR_TABLE[code] === 1;
}

/**
 * Exact equivalent of
 * `/(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]{0,39}[/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g`:
 * jump directly to `/` or `+` characters and check whether the enclosing maximal
 * `[A-Za-z0-9/+]` run has length 40.
 */
function redactBareAwsSecretKeys(text: string): string {
	const len = text.length;
	if (len < 40) return text;
	let slash = text.indexOf("/");
	let plus = text.indexOf("+");
	if (slash === -1 && plus === -1) return text;

	let output = "";
	let copiedUntil = 0;
	let cursor = 0;
	while (slash !== -1 || plus !== -1) {
		const hit = slash === -1 ? plus : plus === -1 ? slash : slash < plus ? slash : plus;
		let start = hit;
		while (start > cursor && isAwsSecretKeyChar(text.charCodeAt(start - 1))) start--;
		let end = hit + 1;
		while (end < len && isAwsSecretKeyChar(text.charCodeAt(end))) end++;
		if (end - start === 40) {
			output += `${text.slice(copiedUntil, start)}«redacted-aws-key»`;
			copiedUntil = end;
		}
		cursor = end;
		if (slash !== -1 && slash < cursor) slash = text.indexOf("/", cursor);
		if (plus !== -1 && plus < cursor) plus = text.indexOf("+", cursor);
	}
	return copiedUntil === 0 ? text : output + text.slice(copiedUntil);
}

interface CredentialRedactionRules {
	readonly isV1: boolean;
	readonly keySuffix: RegExp;
	readonly camelKeySuffix: RegExp;
	readonly assignmentPrefix: string;
	readonly camelAssignmentPrefix: string;
	readonly emptyAssignment: RegExp;
	readonly emptyCamelAssignment: RegExp;
	readonly assignmentCandidatePattern: RegExp;
	readonly containerCandidatePattern: RegExp;
	readonly containerAssignmentPattern: RegExp;
	readonly camelContainerAssignmentPattern: RegExp;
	readonly camelAssignmentCandidatePattern: RegExp;
	readonly camelContainerCandidatePattern: RegExp;
	readonly authValuePattern: RegExp;
	/** Current policy: one line, and never the scheme word of the URL that follows it. */
	readonly authValueLinePattern: RegExp;
	readonly valuePattern: RegExp;
	readonly camelValuePattern: RegExp;
	readonly escapedBacktickValuePattern: RegExp;
	readonly camelEscapedBacktickValuePattern: RegExp;
	readonly evenBacktickValuePattern: RegExp;
	readonly camelEvenBacktickValuePattern: RegExp;
	readonly evenBacktickUnclosedPattern: RegExp;
	readonly camelEvenBacktickUnclosedPattern: RegExp;
	readonly escapedBacktickUnclosedPattern: RegExp;
	readonly camelEscapedBacktickUnclosedPattern: RegExp;
}

function createCredentialRedactionRules(
	keyLabels: string,
	camelSimpleSuffixes: string,
	isV1: boolean,
): CredentialRedactionRules {
	const keyPattern = `(?:[A-Za-z0-9][A-Za-z0-9_.-]*[_.-])?(?:${keyLabels})`;
	const camelKeyPattern = `(?:(?:${CREDENTIAL_CAMEL_COMPOUND_PREFIX}|${CREDENTIAL_CAMEL_MULTI_PREFIX})(?:${CREDENTIAL_CAMEL_COMPOUND_SUFFIXES})|(?:${CREDENTIAL_CAMEL_PREFIX}|${CREDENTIAL_CAMEL_MULTI_PREFIX})(?:${camelSimpleSuffixes}))`;
	const assignmentPrefix = String.raw`(?<![A-Za-z0-9_.-])((?:\\*["'\x60]?-*)(?:${keyPattern})(?:\\*["'\x60]?\s*[=:]\s*))`;
	const camelAssignmentPrefix = String.raw`(?<![A-Za-z0-9_-])((?:\\*["'\x60]?-*)(?:${camelKeyPattern})(?:\\*["'\x60]?\s*[=:]\s*))`;
	const whitespaceFollowingFieldPattern = String.raw`[ \t]+(?:${keyLabels}|(?<!(?:^|[^A-Za-z0-9_.=:-])${CREDENTIAL_COMPOUND_FIELD_PREFIX}[ \t])[A-Za-z][A-Za-z0-9_.-]{0,127})[ \t]*[=:]`;
	const followingFieldPattern = String.raw`(?:[,;][ \t]*[A-Za-z][A-Za-z0-9_. \t-]{0,127}[ \t]*[=:]|${whitespaceFollowingFieldPattern})`;
	const unquotedValuePatternBody = String.raw`(?:(?!\\+n|\\+r\\+n|${followingFieldPattern})(?:\\[^\r\n]|[^\s"'\x60}\]]))(?:(?!\\+n|\\+r\\+n|${followingFieldPattern})(?:\\[^\r\n]|[^\r\n"'}\]]))*`;
	const evenDoubleBranch = isV1
		? ""
		: String.raw`((?<!\\)(?:\\\\)+")((?:\\[^\r\n]|[^"\\\r\n])*)(")${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|`;
	const evenSingleBranch = isV1
		? ""
		: String.raw`((?<!\\)(?:\\\\)+')((?:\\[^\r\n]|[^'\\\r\n])*)(')${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|`;
	const valuePatternBody = String.raw`(?:(\\+")((?:\\[^\r\n]|[^"\\\r\n])*?)(\\+")${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|${evenDoubleBranch}(")((?:\\[^\r\n]|[^"\\\r\n])*)(")${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|(\\+')((?:\\[^\r\n]|[^'\\\r\n])*?)(\\+')${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|${evenSingleBranch}(')((?:\\[^\r\n]|[^'\\\r\n])*)(')${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|(\x60)((?:\\[^\r\n]|[^\x60\\\r\n])*)(\x60)${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}|(\\+")([^\r\n]*)(?=\r?\n|$)|(")([^\r\n]*)(?=\r?\n|$)|(\\+')([^\r\n]*)(?=\r?\n|$)|(')([^\r\n]*)(?=\r?\n|$)|(\x60)([^\r\n]*)(?=\r?\n|$)|(${unquotedValuePatternBody}))`;
	return {
		isV1,
		keySuffix: new RegExp(`^${keyPattern}$`, "i"),
		camelKeySuffix: new RegExp(`^${camelKeyPattern}$`),
		assignmentPrefix,
		camelAssignmentPrefix,
		emptyAssignment: new RegExp(`^${assignmentPrefix}$`, "i"),
		emptyCamelAssignment: new RegExp(`^${camelAssignmentPrefix}$`),
		// Verification must match the historical v1 candidate checks in the frozen v3/v4 modules.
		assignmentCandidatePattern: new RegExp(
			isV1 ? String.raw`(?:${keyLabels})(?:\\*["'\x60]?\s*[=:]\s*)` : assignmentPrefix,
			"i",
		),
		containerCandidatePattern: new RegExp(
			isV1 ? String.raw`(?:${keyLabels})(?:\\*["'\x60]?\s*[=:]\s*[\[{])` : String.raw`${assignmentPrefix}(?=[\[{])`,
			"i",
		),
		containerAssignmentPattern: new RegExp(String.raw`${assignmentPrefix}(?=[\[{])`, "gi"),
		camelContainerAssignmentPattern: new RegExp(String.raw`${camelAssignmentPrefix}(?=[\[{])`, "g"),
		camelAssignmentCandidatePattern: new RegExp(
			String.raw`(?:${CREDENTIAL_CAMEL_COMPOUND_SUFFIXES}|${camelSimpleSuffixes})(?:\\*["'\x60]?\s*[=:]\s*)`,
		),
		camelContainerCandidatePattern: new RegExp(
			String.raw`(?:${CREDENTIAL_CAMEL_COMPOUND_SUFFIXES}|${camelSimpleSuffixes})(?:\\*["'\x60]?\s*[=:]\s*[\[{])`,
		),
		authValuePattern: new RegExp(
			String.raw`${assignmentPrefix}(?:Bearer|Basic|Token)\s+${unquotedValuePatternBody}`,
			"gi",
		),
		authValueLinePattern: new RegExp(
			String.raw`${assignmentPrefix}(?:Bearer|Basic|Token)[ \t]+(?![A-Za-z0-9._~+/=-]*:\/\/)${unquotedValuePatternBody}`,
			"gi",
		),
		valuePattern: new RegExp(String.raw`${assignmentPrefix}(?!\\+\x60)${valuePatternBody}`, "gi"),
		camelValuePattern: new RegExp(String.raw`${camelAssignmentPrefix}(?!\\+\x60)${valuePatternBody}`, "g"),
		escapedBacktickValuePattern: new RegExp(
			String.raw`${assignmentPrefix}(\\+\x60)((?:\\[^\r\n]|[^\x60\\\r\n])*?)(\\+\x60)${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}`,
			"gi",
		),
		camelEscapedBacktickValuePattern: new RegExp(
			String.raw`${camelAssignmentPrefix}(\\+\x60)((?:\\[^\r\n]|[^\x60\\\r\n])*?)(\\+\x60)${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}`,
			"g",
		),
		evenBacktickValuePattern: isV1
			? /(?!)/gi
			: new RegExp(
					String.raw`${assignmentPrefix}((?<!\\)(?:\\\\)+\x60)((?:\\[^\r\n]|[^\x60\\\r\n])*)((?<!\\)\x60)${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}`,
					"gi",
				),
		camelEvenBacktickValuePattern: isV1
			? /(?!)/g
			: new RegExp(
					String.raw`${camelAssignmentPrefix}((?<!\\)(?:\\\\)+\x60)((?:\\[^\r\n]|[^\x60\\\r\n])*)((?<!\\)\x60)${CREDENTIAL_QUOTED_ADJACENT_SUFFIX_PATTERN}${CREDENTIAL_VALUE_QUOTED_BOUNDARY}`,
					"g",
				),
		evenBacktickUnclosedPattern: isV1
			? /(?!)/gi
			: new RegExp(
					String.raw`${assignmentPrefix}((?<!\\)(?:\\\\)+\x60)((?:\\[^\r\n]|[^\x60\\\r\n]|\\(?=\r?\n|$))*)(?=\r?\n|$)`,
					"gi",
				),
		camelEvenBacktickUnclosedPattern: isV1
			? /(?!)/g
			: new RegExp(
					String.raw`${camelAssignmentPrefix}((?<!\\)(?:\\\\)+\x60)((?:\\[^\r\n]|[^\x60\\\r\n]|\\(?=\r?\n|$))*)(?=\r?\n|$)`,
					"g",
				),
		escapedBacktickUnclosedPattern: new RegExp(
			isV1
				? String.raw`${assignmentPrefix}(\\+\x60)((?:(?!\\+\x60)[^\r\n])*)(?=\r?\n|$)`
				: String.raw`${assignmentPrefix}((?:\\\\)*\\\x60)((?:(?!\\+\x60)[^\r\n])*)(?=\r?\n|$)`,
			"gi",
		),
		camelEscapedBacktickUnclosedPattern: new RegExp(
			isV1
				? String.raw`${camelAssignmentPrefix}(\\+\x60)((?:(?!\\+\x60)[^\r\n])*)(?=\r?\n|$)`
				: String.raw`${camelAssignmentPrefix}((?:\\\\)*\\\x60)((?:(?!\\+\x60)[^\r\n])*)(?=\r?\n|$)`,
			"g",
		),
	};
}

let currentCredentialRedactionRules: CredentialRedactionRules | undefined;
let v1CredentialRedactionRules: CredentialRedactionRules | undefined;

function getCurrentCredentialRedactionRules(): CredentialRedactionRules {
	currentCredentialRedactionRules ??= createCredentialRedactionRules(
		CREDENTIAL_KEY_LABELS,
		CREDENTIAL_CAMEL_SIMPLE_SUFFIXES,
		false,
	);
	return currentCredentialRedactionRules;
}

// Historical v1 fingerprints were computed before these two short aliases and
// the even-backslash quoting rules were recognized.
function getV1CredentialRedactionRules(): CredentialRedactionRules {
	v1CredentialRedactionRules ??= createCredentialRedactionRules(
		CREDENTIAL_KEY_LABELS_V1,
		CREDENTIAL_CAMEL_SIMPLE_SUFFIXES_V1,
		true,
	);
	return v1CredentialRedactionRules;
}
// Match Cookie headers preceded by non-credential-char OR literal escaped newline (serialized form).
// Historical whitespace behavior is immutable for v1 crash fingerprints.
const COOKIE_VALUE_PATTERN_V1 =
	/(?:(?<![A-Za-z0-9_-])|(?<=\\n))((?:[A-Za-z0-9][A-Za-z0-9_-]*[_-])?cookies?\s*[:=]\s*)((?:(?!\\+n|\\+r\\+n)[^\r\n])*)/gi;
// Basic-auth credentials embedded in a URL. Scheme and host stay readable because they are the
// diagnostic value; only the userinfo is dropped. The left boundary is consumed so the unbounded
// scheme scan starts only at the start of a scheme-character run, avoiding quadratic retries while
// accepting long standards-compliant schemes. The greedy authority scan consumes raw `@`
// characters in userinfo through its delimiter.
const URL_CREDENTIAL_SOURCE = String.raw`(^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@`;
const COOKIE_VALUE_PATTERN =
	/(?:(?<![A-Za-z0-9_-])|(?<=\\n))((?:[A-Za-z0-9][A-Za-z0-9_-]*[_-])?cookies?[ \t]*[:=][ \t]*)((?:(?!\\+n|\\+r\\+n)[^\r\n])*)/gi;
// Also match physical newlines for line-preserving mode (where text has actual newline chars)
const COOKIE_VALUE_PATTERN_PHYSICAL_NEWLINE =
	/(?:(?<![A-Za-z0-9_-])|(?<=\n))((?:[A-Za-z0-9][A-Za-z0-9_-]*[_-])?cookies?[ \t]*[:=][ \t]*)((?:(?!\\+n|\\+r\\+n)[^\r\n])*)/gi;
// Cap key inspection; YAML permits the chomping and indentation indicators in either order.
const YAML_BLOCK_SCALAR_HEADER_PATTERN =
	/^([ \t]*(?:-[ \t]+)?)(?:"([^"\r\n]{1,128})"|'([^'\r\n]{1,128})'|([A-Za-z0-9][A-Za-z0-9_. \t-]{0,127}?))[ \t]*:[ \t]*(?:[ \t]+(?:&[^ \t\r\n]{1,128}|![^ \t\r\n]{1,128}))*[ \t]*([|>](?:[1-9][+-]?|[+-][1-9]?)?)(?:[ \t]+#.*|[ \t]*)$/;

type YamlBlockScalarHeader = { indentation: number };

function isCredentialKeyWithRules(key: string, rules: CredentialRedactionRules): boolean {
	return rules.keySuffix.test(key) || rules.camelKeySuffix.test(key);
}

function parseCredentialYamlBlockScalarHeader(
	line: string,
	rules: CredentialRedactionRules = getCurrentCredentialRedactionRules(),
): YamlBlockScalarHeader | undefined {
	if ((!line.includes("|") && !line.includes(">")) || !CREDENTIAL_KEY_WORD_PATTERN.test(line)) return undefined;
	const match = YAML_BLOCK_SCALAR_HEADER_PATTERN.exec(line);
	const key = (match?.[2] ?? match?.[3] ?? match?.[4] ?? "").trim();
	if (match === null || !isCredentialKeyWithRules(key, rules)) return undefined;
	return { indentation: (match[1] ?? "").length };
}

function lineBounds(text: string, start: number): { contentEnd: number; nextLineStart: number } {
	const newline = text.indexOf("\n", start);
	const nextLineStart = newline < 0 ? text.length : newline + 1;
	let contentEnd = newline < 0 ? text.length : newline;
	if (newline > start && text[newline - 1] === "\r") contentEnd--;
	return { contentEnd, nextLineStart };
}

export type CrashMaskStructure = "structured" | "blind";

/**
 * Locate the printed body text of every credential-named block scalar, one span per non-empty
 * body line. The spans exclude the line's indentation and trailing whitespace, exactly the text
 * the YAML rule replaces, so a caller can mask them alongside its own structural ranges instead
 * of letting a later pass re-read structure this one already classified.
 *
 * A structure-blind scan accepts a header at any indentation and ignores the containers and quoted
 * values around it. It therefore still finds an indented body whose structure-aware scan was
 * wrongly suppressed, which is what lets the containment property catch that defect.
 */
function findYamlBlockScalarSpansWithRules(
	text: string,
	rules: CredentialRedactionRules,
	structure: CrashMaskStructure = "structured",
): PrivateKeySpan[] {
	const spans: PrivateKeySpan[] = [];
	// A header line inside a credential container is data the container owns, not YAML structure:
	// the container's close bounds the scalar, so the body scan cannot walk past it into unrelated
	// text that merely looks indented. The blind scan still accepts an indented header there, but
	// it must stop at the same container close or it would delete text no structure-aware mask owns.
	const containers = findCredentialContainerSpansIn(text, rules, rules.isV1 ? "historical" : "current");
	let quotedContainers: PrivateKeySpan[] | undefined;
	let lineStart = 0;

	while (lineStart < text.length) {
		const { contentEnd, nextLineStart } = lineBounds(text, lineStart);
		const header = parseCredentialYamlBlockScalarHeader(text.slice(lineStart, contentEnd), rules);
		if (header === undefined) {
			lineStart = nextLineStart;
			continue;
		}
		if (structure !== "blind") {
			// A "header" inside a quoted container value is data, not a block scalar.
			quotedContainers ??= findQuotedContainerDataSpansIn(text, rules.isV1 ? "historical" : "current");
			if (
				positionInsideSpans(quotedContainers, lineStart) ||
				positionInsideSpans(quotedContainers, lineStart + header.indentation)
			) {
				lineStart = nextLineStart;
				continue;
			}
		}

		const bodyLimit = containingContainerEnd(containers, lineStart) ?? text.length;
		let bodyLineStart = nextLineStart;
		while (bodyLineStart < bodyLimit) {
			const bodyLine = lineBounds(text, bodyLineStart);
			const bodyContentEnd = Math.min(bodyLine.contentEnd, bodyLimit);
			let indentation = 0;
			while (
				bodyLineStart + indentation < bodyContentEnd &&
				(text[bodyLineStart + indentation] === " " || text[bodyLineStart + indentation] === "\t")
			) {
				indentation++;
			}

			if (bodyLineStart + indentation === bodyContentEnd) {
				bodyLineStart = bodyLine.nextLineStart;
				continue;
			}
			if (indentation <= header.indentation) break;

			let bodyTextEnd = bodyContentEnd;
			while (
				bodyTextEnd > bodyLineStart + indentation &&
				(text[bodyTextEnd - 1] === " " || text[bodyTextEnd - 1] === "\t")
			) {
				bodyTextEnd--;
			}
			spans.push({ start: bodyLineStart + indentation, end: bodyTextEnd });
			bodyLineStart = bodyLine.nextLineStart;
		}

		lineStart = bodyLineStart;
	}

	return spans;
}

/**
 * A container assignment under any key, not only a credential-named one. A quoted mapping key
 * (`"wrapper": [...]`) heads the same container as a bare one, so the bound must accept it.
 */
const ANY_CONTAINER_ASSIGNMENT =
	/(?<![A-Za-z0-9_.-])(?:"[^"\r\n]{0,127}"|'[^'\r\n]{0,127}'|[A-Za-z_][A-Za-z0-9_.-]{0,127})[ \t]*[:=][ \t]*(?=[[{])/g;

/**
 * A quote opens a bracketed value only after the delimiter that introduces it (`[`, `{`, `,`,
 * `:` or `=`). An apostrophe inside a plain scalar (`don't`) is data, and treating it as an
 * opening quote hides the container's real close.
 */
function opensQuotedValue(text: string, index: number, start: number): boolean {
	let previous = index - 1;
	while (
		previous >= start &&
		(text[previous] === " " || text[previous] === "\t" || text[previous] === "\n" || text[previous] === "\r")
	)
		previous--;
	if (previous < start) return false;
	const character = text[previous];
	return character === "[" || character === "{" || character === "," || character === ":" || character === "=";
}

/**
 * Whether `position` sits in a YAML comment. A comment starts at `#` in the first column or after
 * whitespace, and only outside a quoted scalar. An inline comment ends the structural line just
 * as a leading one does, so a container assignment written after it is prose, not structure.
 */
function positionOnCommentLine(text: string, position: number): boolean {
	const lineStart = text.lastIndexOf("\n", position - 1) + 1;
	let quote: string | undefined;
	for (let index = lineStart; index < position; index++) {
		const character = text[index] ?? "";
		if (character === "\\") {
			index++;
			continue;
		}
		if (quote !== undefined) {
			if (character === quote) quote = undefined;
			continue;
		}
		if (
			(character === '"' || character === "'" || character === "`") &&
			(index === lineStart || opensQuotedValue(text, index, lineStart))
		) {
			quote = character;
			continue;
		}
		if (character !== "#") continue;
		if (index === lineStart || text[index - 1] === " " || text[index - 1] === "\t") return true;
	}
	return false;
}

/**
 * Quoted regions that belong to a bracketed container value. A YAML block-scalar header found
 * inside one of these is ordinary string data, not document structure, so the block scan must not
 * start there and eat the rest of the enclosing document.
 */
function findQuotedContainerDataSpansIn(text: string, mode: "current" | "historical" = "current"): PrivateKeySpan[] {
	const spans: PrivateKeySpan[] = [];
	const lineScan = createLineEndScan();
	const scanCache = createContainerScanCache();
	ANY_CONTAINER_ASSIGNMENT.lastIndex = 0;
	for (let match = ANY_CONTAINER_ASSIGNMENT.exec(text); match !== null; ) {
		// A comment line is not YAML structure, so it cannot open a container that would
		// suppress the header scan for the real document below it.
		if (positionOnCommentLine(text, match.index)) {
			ANY_CONTAINER_ASSIGNMENT.lastIndex = match.index + match[0].length;
			match = ANY_CONTAINER_ASSIGNMENT.exec(text);
			continue;
		}
		const containerStart = ANY_CONTAINER_ASSIGNMENT.lastIndex;
		const declinedQuotes = new Set<number>();
		const containerEnd = findCredentialContainerEnd(
			text,
			containerStart,
			text.length - containerStart,
			lineScan,
			mode,
			-1,
			false,
			-1,
			scanCache,
			declinedQuotes,
		).value;
		let quote: string | undefined;
		let quoteStart = -1;
		for (let index = containerStart + 1; index < containerEnd; index++) {
			const character = text[index] ?? "";
			if (character === "\\") {
				index++;
				continue;
			}
			if (quote !== undefined) {
				if (character === quote) {
					spans.push({ start: quoteStart, end: index + 1 });
					quote = undefined;
				}
				continue;
			}
			if (
				(character === '"' || character === "'" || character === "`") &&
				opensQuotedValue(text, index, containerStart)
			) {
				if (character === "'" && declinedQuotes.has(index)) continue;
				quote = character;
				quoteStart = index;
			}
		}
		// An unterminated quote still owns every line up to the container's end.
		if (quote !== undefined) spans.push({ start: quoteStart, end: containerEnd });
		ANY_CONTAINER_ASSIGNMENT.lastIndex = containerEnd;
		match = ANY_CONTAINER_ASSIGNMENT.exec(text);
	}
	spans.sort((left, right) => left.start - right.start);
	return spans;
}

function positionInsideSpans(spans: readonly PrivateKeySpan[], position: number): boolean {
	let low = 0;
	let high = spans.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const span = spans[middle];
		if (position < span.start) high = middle - 1;
		else if (position >= span.end) low = middle + 1;
		else return true;
	}
	return false;
}

/** End of the innermost container that contains `position`, or undefined. */
function containingContainerEnd(containers: readonly PrivateKeySpan[], position: number): number | undefined {
	let low = 0;
	let high = containers.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const container = containers[middle];
		if (position < container.start) high = middle - 1;
		else if (position >= container.end) low = middle + 1;
		else return container.end;
	}
	return undefined;
}

/** Locate the credential-named YAML block-scalar bodies of one original text. */
export function findYamlBlockScalarSpans(text: OriginalText): PrivateKeySpan[] {
	return findYamlBlockScalarSpansWithRules(text, getCurrentCredentialRedactionRules());
}

function redactYamlBlockScalars(text: string, rules: CredentialRedactionRules): string {
	return applyContainerSpans(text, findYamlBlockScalarSpansWithRules(text, rules));
}

function isCookieFieldWhitespace(character: string | undefined): boolean {
	return character === " " || character === "\t";
}

function isCookieFieldNameStart(character: string | undefined): boolean {
	if (character === undefined) return false;
	const code = character.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isCookieFieldNameCharacter(character: string | undefined): boolean {
	if (character === undefined) return false;
	const code = character.charCodeAt(0);
	return (
		character === "_" ||
		character === "-" ||
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122)
	);
}

function cookieDiagnosticSuffix(value: string): string {
	let quote: string | undefined;
	for (let index = 0; index < value.length; index++) {
		const character = value[index];
		if (character === "\\") {
			index++;
			continue;
		}
		if (quote !== undefined) {
			if (character === quote) quote = undefined;
			continue;
		}
		if (character === "'" || character === '"' || character === "`") {
			quote = character;
			continue;
		}
		if (!isCookieFieldWhitespace(character)) continue;

		const boundary = index;
		while (isCookieFieldWhitespace(value[index])) index++;
		if (!isCookieFieldNameStart(value[index])) continue;
		while (isCookieFieldNameCharacter(value[index])) index++;
		while (isCookieFieldWhitespace(value[index])) index++;
		if (value[index] !== "=" && value[index] !== ":") continue;

		let previous = boundary - 1;
		while (previous >= 0 && isCookieFieldWhitespace(value[previous])) previous--;
		if (value[previous] !== ";" && value[previous] !== ",") return value.slice(boundary);
	}
	return "";
}

/** Whether a field name ends in a credential label recognized by the redactor. */
export function isCredentialKey(key: string): boolean {
	return isCredentialKeyWithRules(key, getCurrentCredentialRedactionRules());
}

/** Whether a field name holds a collection of header or cookie name-value pairs. */
export function isHeaderCollectionKey(key: string | undefined): boolean {
	return key !== undefined && HEADER_COLLECTION_KEYS.has(key.toLowerCase());
}

/** Field names whose value is a collection of header or cookie name-value pairs. */
const HEADER_COLLECTION_KEYS = new Set([
	"header",
	"headers",
	"headerrecords",
	"header_records",
	"cookies",
	"cookie",
	"setcookie",
	"set_cookie",
]);

/** Context the caller established for a value tree. */
export interface StructuredRedactionOptions {
	/**
	 * Whether the value under `key` is a header collection: a flat `[name, value, ...]`
	 * string array, or records carrying a `name`/`key` and a `value`/`values` field.
	 * `true` treats every such shape as header pairs; a predicate keeps the heuristic
	 * to the field names that really hold header collections, so ordinary data such as
	 * `paths: ["auth", "src"]` or `{ name: "token", value: "identifier" }` keeps its values.
	 */
	readonly headerPairs?: boolean | ((key: string | undefined) => boolean);
	/**
	 * How a stored field name is resolved before it is classified. Defaults to the name as given,
	 * which is what a caller that already decodes names before serializing wants; a caller whose
	 * names can still carry an encoded spelling resolves them here instead, so the credential
	 * test, the header-collection test and the header-record member names all read one spelling.
	 */
	readonly resolveKey?: (key: string) => string;
}

function allowsHeaderPairs(options: StructuredRedactionOptions | undefined, key: string | undefined): boolean {
	const headerPairs = options?.headerPairs;
	if (typeof headerPairs !== "function") return headerPairs === true;
	return headerPairs(key === undefined ? undefined : resolvedField(options, key));
}

function resolvedField(options: StructuredRedactionOptions | undefined, key: string): string {
	return options?.resolveKey ? options.resolveKey(key) : key;
}

function isCredentialField(options: StructuredRedactionOptions | undefined, key: string): boolean {
	return isCredentialKey(resolvedField(options, key));
}

/**
 * Redact credential values in JSON-like data before serialization.
 * `key` lets callers preserve credential-field context when formatting one value.
 */
export function redactStructuredSecrets(value: unknown, key?: string, options?: StructuredRedactionOptions): unknown {
	if (key !== undefined && isCredentialField(options, key)) return "«redacted»";
	if (typeof value === "string") return redactCrashSecretsPreservingLines(value);
	if (Array.isArray(value)) {
		const headerPairs = allowsHeaderPairs(options, key);
		const isFlatKeyValueArray =
			headerPairs &&
			value.length > 0 &&
			value.length % 2 === 0 &&
			value.every((item, index) => index % 2 === 1 || typeof item === "string");
		if (isFlatKeyValueArray) {
			return value.map((item, index) => {
				if (index % 2 === 1) {
					const field = value[index - 1];
					if (typeof field === "string" && isCredentialField(options, field)) return "«redacted»";
				}
				return redactStructuredSecrets(item, undefined, options);
			});
		}
		return value.map(item => redactStructuredSecrets(item, key, options));
	}
	if (value === null || typeof value !== "object") return value;

	const source = value as Record<string, unknown>;
	const sourceKeys = Object.keys(source);
	let hasCredentialHeaderName = false;
	let hasHeaderValue = false;
	for (const field of sourceKeys) {
		const normalized = resolvedField(options, field).toLowerCase();
		if (normalized === "value" || normalized === "values") hasHeaderValue = true;
		if (normalized !== "name" && normalized !== "key") continue;
		const headerName = source[field];
		if (typeof headerName === "string" && isCredentialField(options, headerName)) hasCredentialHeaderName = true;
	}
	const redactHeaderValue = allowsHeaderPairs(options, key) && hasCredentialHeaderName && hasHeaderValue;
	const redacted = Object.create(null) as Record<string, unknown>;
	const nextSuffixByKey = new Map<string, number>();
	for (const field of sourceKeys) {
		const redactedKey = uniqueStructuredKey(redacted, redactCrashSecrets(field), nextSuffixByKey);
		const normalized = resolvedField(options, field).toLowerCase();
		if (redactHeaderValue && (normalized === "value" || normalized === "values")) {
			const headerValue = source[field];
			redacted[redactedKey] =
				normalized === "values" && Array.isArray(headerValue) ? headerValue.map(() => "«redacted»") : "«redacted»";
		} else {
			redacted[redactedKey] = redactStructuredSecrets(source[field], field, options);
		}
	}
	return redacted;
}

function uniqueStructuredKey(
	target: Record<string, unknown>,
	key: string,
	nextSuffixByKey: Map<string, number>,
): string {
	if (!Object.hasOwn(target, key)) return key;
	let suffix = nextSuffixByKey.get(key) ?? 2;
	let candidate = `${key}#${suffix}`;
	while (Object.hasOwn(target, candidate)) {
		suffix += 1;
		candidate = `${key}#${suffix}`;
	}
	nextSuffixByKey.set(key, suffix + 1);
	return candidate;
}

interface ValueOffsets {
	readonly markerStart: number;
	readonly markerEnd: number;
	readonly deleteStart?: number;
	readonly deleteEnd?: number;
}

/** Offsets of the secret inside one `valuePattern` match, mirroring the old replacement exactly. */
function credentialValueOffsets(match: RegExpExecArray): ValueOffsets | undefined {
	const whole = match[0];
	if (parseCredentialYamlBlockScalarHeader(whole) !== undefined) return undefined;
	const prefix = match[1] ?? "";
	// Each closed branch captures open/value/close; unterminated branches capture open/value.
	let open = "";
	let value = whole.slice(prefix.length);
	let close = "";
	for (let index = 2; index < 33; index += index < 23 ? 3 : 2) {
		if (match[index] === undefined) continue;
		open = match[index];
		value = match[index + 1];
		if (index < 23) close = match[index + 2];
		break;
	}
	const suffix = whole.slice(prefix.length + open.length + value.length + close.length);
	if (REDACTION_PLACEHOLDER_PATTERN.test(value.trim()) && /^(?:[):.]|\/?>)*$/.test(suffix)) return undefined;
	const markerStart = prefix.length + open.length;
	const markerEnd = markerStart + value.length;
	if (close.length > 0) {
		return { markerStart, markerEnd, deleteStart: markerEnd + close.length, deleteEnd: whole.length };
	}
	if (open.length > 0) return { markerStart, markerEnd: whole.length };
	return { markerStart: prefix.length, markerEnd: whole.length };
}

function collectValueRanges(pattern: RegExp, line: string, base: number, out: RedactionRange[]): void {
	pattern.lastIndex = 0;
	for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		const offsets = credentialValueOffsets(match);
		if (offsets === undefined) continue;
		if (offsets.markerEnd > offsets.markerStart) {
			out.push({
				start: base + match.index + offsets.markerStart,
				end: base + match.index + offsets.markerEnd,
				label: "«redacted»",
			});
		}
		if (offsets.deleteEnd !== undefined && offsets.deleteEnd > offsets.deleteStart!) {
			out.push({
				start: base + match.index + offsets.deleteStart!,
				end: base + match.index + offsets.deleteEnd,
				label: "",
			});
		}
	}
}

function collectWholeMatchRanges(
	pattern: RegExp,
	line: string,
	base: number,
	label: string,
	out: RedactionRange[],
): void {
	pattern.lastIndex = 0;
	for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		out.push({ start: base + match.index, end: base + match.index + match[0].length, label });
	}
}

function collectPrefixedRanges(
	pattern: RegExp,
	line: string,
	base: number,
	label: string,
	out: RedactionRange[],
	skipYamlHeader: boolean,
): void {
	pattern.lastIndex = 0;
	for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		if (skipYamlHeader && parseCredentialYamlBlockScalarHeader(match[0]) !== undefined) continue;
		const start = match.index + (match[1]?.length ?? 0);
		if (match.index + match[0].length > start) {
			out.push({ start: base + start, end: base + match.index + match[0].length, label });
		}
	}
}

function collectCookieRanges(line: string, base: number, out: RedactionRange[]): void {
	COOKIE_VALUE_PATTERN.lastIndex = 0;
	for (let match = COOKIE_VALUE_PATTERN.exec(line); match !== null; match = COOKIE_VALUE_PATTERN.exec(line)) {
		if (match[0].length === 0) {
			COOKIE_VALUE_PATTERN.lastIndex += 1;
			continue;
		}
		if (parseCredentialYamlBlockScalarHeader(match[0]) !== undefined) continue;
		const [, prefix, value] = match;
		const start = match.index + prefix.length;
		const end = match.index + match[0].length - cookieDiagnosticSuffix(value).length;
		if (end > start) out.push({ start: base + start, end: base + end, label: "«redacted»" });
		else if (value.length === 0) {
			// Preserve dev's marker for an empty cookie value without introducing zero-width masks.
			out.push({ start: base + start - 1, end: base + start, label: `${prefix.at(-1)}«redacted»` });
		}
	}
}

function collectClosedEscapedBacktickRanges(pattern: RegExp, line: string, base: number, out: RedactionRange[]): void {
	pattern.lastIndex = 0;
	for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		const [, prefix, open, value, close] = match;
		const markerStart = match.index + prefix.length + open.length;
		const markerEnd = markerStart + value.length;
		if (markerEnd > markerStart) out.push({ start: base + markerStart, end: base + markerEnd, label: "«redacted»" });
		const deleteStart = markerEnd + close.length;
		const deleteEnd = match.index + match[0].length;
		if (deleteEnd > deleteStart) out.push({ start: base + deleteStart, end: base + deleteEnd, label: "" });
	}
}

function collectUnclosedEscapedBacktickRanges(
	pattern: RegExp,
	line: string,
	base: number,
	out: RedactionRange[],
): void {
	pattern.lastIndex = 0;
	for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		const start = match.index + match[1].length + match[2].length;
		if (match.index + match[0].length > start) {
			out.push({ start: base + start, end: base + match.index + match[0].length, label: "«redacted»" });
		}
	}
}

const AUTH_TOKEN_PATTERN =
	/(?<![A-Za-z0-9_-])(?:Bearer|Basic|Token)[^\S\r\n]+(?![A-Za-z0-9._~+/=-]*:\/\/)[A-Za-z0-9._~+/=-]{8,}/gi;

const RESIDUAL_WHOLE_MATCH_RULES: readonly { readonly pattern: RegExp; readonly label: string }[] = [
	{ pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, label: "«redacted-jwt»" },
	{ pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, label: "«redacted-api-key»" },
	{ pattern: /\bgh[opsur]_[A-Za-z0-9]{16,}\b/g, label: "«redacted-github-token»" },
	{ pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, label: "«redacted-github-token»" },
	{ pattern: /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, label: "«redacted-slack-token»" },
	{ pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g, label: "«redacted-npm-token»" },
	{ pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, label: "«redacted-gitlab-token»" },
	{ pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, label: "«redacted-api-key»" },
	{ pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, label: "«redacted-api-key»" },
	{ pattern: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g, label: "«redacted-google-api-key»" },
	{ pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, label: "«redacted-aws-key»" },
];

const RESIDUAL_TRAILING_PREFIX_RULES: readonly { readonly pattern: RegExp; readonly label: string }[] = [
	{
		pattern: /(?<![A-Za-z0-9_])(["']?session(?:id|[_-]id)["']?\s*[=:]\s*["']?)[^\s"',;}\]]{8,}/gi,
		label: "«redacted»",
	},
	{
		pattern: /(?<![A-Za-z0-9_%])(session(?:id|[_-]id)%3[Dd])[A-Za-z0-9._~%-]{8,}/gi,
		label: "«redacted»",
	},
];

const RESIDUAL_TRAILING_WHOLE_MATCH_RULES: readonly { readonly pattern: RegExp; readonly label: string }[] = [
	{
		pattern: /(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]{0,39}[/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g,
		label: "«redacted-aws-key»",
	},
];

/**
 * Line-bounded rules of one original text. Every pattern is attempted on one physical line only,
 * so no rule can consume a line terminator or reinterpret text produced by another rule.
 */
const AUTH_SCHEME_AT_LINE_END = /(?:^|[:=])[ \t]*"?[ \t]*(?:Bearer|Basic|Token)[ \t]*$/i;
/** A URI may follow the cue after any run of wrapper characters, as in `**https://…**`. */
const URI_AT_LINE_START = /^[ \t]*[^A-Za-z0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const DIAGNOSTIC_ASSIGNMENT_AT_LINE_START = /^[ \t]*[A-Za-z][A-Za-z0-9_.-]{0,127}[ \t]*[=:]/;
/** token68/base64: the trailing `=` is padding, not an assignment separator. */
const BASE64_CONTINUATION_LINE = /^[ \t]*([A-Za-z0-9+/]{8,})(={0,2})[ \t]*$/;
/**
 * A padded token at the start of a line: base64 characters, then one or two `=` and the field
 * separator. The padding must complete a group of four. A complete padded token immediately
 * after an auth cue is a credential even for an all-lower-case single-pad payload followed by
 * prose; the cue makes the padding meaningful, so the generic assignment exception must not
 * preserve the token.
 */
const PADDED_TOKEN_AT_LINE_START = /^[ \t]*([A-Za-z0-9+/]{8,})(={1,2})(?=[ \t]|$)/;
const CONTINUATION_DELIMITER = /[\s,;"'`}\]]/;

/** Whether `line` starts with a base64 token whose `=` padding completes its final group. */
function startsWithPaddedToken(line: string): boolean {
	const match = PADDED_TOKEN_AT_LINE_START.exec(line);
	if (match === null) return false;
	const payload = match[1] as string;
	const padding = match[2] as string;
	return (payload.length + padding.length) % 4 === 0;
}

/** Whether `line` is one base64 token68 value whose group of four is complete. */
function startsWithBase64Continuation(line: string): boolean {
	const match = BASE64_CONTINUATION_LINE.exec(line);
	if (match === null) return false;
	return ((match[1] as string).length + (match[2] as string).length) % 4 === 0;
}

/**
 * Whether a continuation line names a diagnostic field. Base64 is the exception: its padding is
 * not `key=value`, so `Basic\nZml4dHVyZTpwYXNzd29yZA==` stays a credential continuation. A
 * padded token followed by whitespace is the same exception with a diagnostic after it.
 */
function startsDiagnosticAssignment(line: string): boolean {
	return (
		!startsWithBase64Continuation(line) &&
		!startsWithPaddedToken(line) &&
		DIAGNOSTIC_ASSIGNMENT_AT_LINE_START.test(line)
	);
}

/** Whether a line already carries a URL whose userinfo rule masks its own credential. */
function carriesUrlCredential(line: string): boolean {
	return findUrlCredentialSpansIn(line).length > 0;
}

/** An auth cue followed by an escaped line break (`\\n`), as a JSON-serialized value prints it. */
const ESCAPED_AUTH_CUE = /(?:^|[^A-Za-z0-9_-])(?:Bearer|Basic|Token)[ \t]*(?:\\+r)?\\+n[ \t]*/gi;

/**
 * End of a serialized line break (`\\n` or `\\r\\n`) at `at`, or -1. An even backslash run is a
 * literal backslash, not an escape, so it does not separate fields.
 */
function serializedLineBreakEnd(text: string, at: number): number {
	if (text[at] !== "\\") return -1;
	let run = at;
	while (text[run] === "\\") run++;
	if ((run - at) % 2 === 0) return -1;
	if (text[run] === "n") return run + 1;
	if (text[run] === "r" && text[run + 1] === "\\" && text[run + 2] === "n") return run + 3;
	return -1;
}

/**
 * The logical line a continuation token belongs to, for classification only. Inside a quoted
 * serialized value a space or comma after a token is string content, so the guards must read the
 * whole value line; the token-sized replacement range stays `token`. The line ends at the quote
 * that closes the value or at the next escaped break, and a trailing run of value delimiters is
 * not part of the line the guards read.
 */
function serializedContinuationLine(line: string, start: number, token: string, quote: string | undefined): string {
	if (quote === undefined) return token;
	let end = start;
	while (end < line.length && line[end] !== quote && serializedLineBreakEnd(line, end) < 0) end++;
	// A comma, brace or bracket right before the closing quote is content that would also end an
	// unquoted value, so it is not part of the line the guards read.
	while (end > start) {
		const character = line[end - 1];
		if (character !== "," && character !== "}" && character !== "]" && character !== ")") break;
		end--;
	}
	return line.slice(start, end).trimEnd();
}

/** Forward-only quote state for one physical line, so each character is scanned once per pass. */
interface SerializedQuoteScan {
	at: number;
	quote: string | undefined;
}

/** The quote still open at `target`, advancing the scan forward to it. */
function quoteAt(text: string, scan: SerializedQuoteScan, target: number, start: number): string | undefined {
	while (scan.at < target) {
		const character = text[scan.at] as string;
		if (character === "\\") {
			scan.at += 2;
			continue;
		}
		if (scan.quote !== undefined) {
			if (character === scan.quote) scan.quote = undefined;
			scan.at++;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			if (opensQuotedValue(text, scan.at, start)) scan.quote = character;
		}
		scan.at++;
	}
	return scan.quote;
}

/**
 * Mask the credential a serialized value carries after an escaped line break. The escaped form
 * prints on one physical line, so the continuation rules would never see the value; the guards
 * are the same ones the physical continuation uses.
 */
function collectEscapedContinuations(
	line: string,
	base: number,
	structure: CrashMaskStructure,
	out: RedactionRange[],
): void {
	ESCAPED_AUTH_CUE.lastIndex = 0;
	const quoteScan: SerializedQuoteScan = { at: 0, quote: undefined };
	for (let match = ESCAPED_AUTH_CUE.exec(line); match !== null; ) {
		const start = match.index + match[0].length;
		let end = start;
		// A serialized value prints each of its lines on one physical line. The next escaped break
		// ends this continuation, so the field after it keeps its own text and its own rules.
		while (
			end < line.length &&
			!CONTINUATION_DELIMITER.test(line[end] as string) &&
			serializedLineBreakEnd(line, end) < 0
		)
			end++;
		const token = line.slice(start, end);
		const logical = serializedContinuationLine(line, start, token, quoteAt(line, quoteScan, start, 0));
		const hasUriValue = structure === "blind" ? carriesUrlCredential(token) : URI_AT_LINE_START.test(token);
		if (end - start >= 8 && !startsDiagnosticAssignment(logical) && !hasUriValue) {
			out.push({ start: base + start, end: base + end, label: "«redacted-auth»" });
		}
		ESCAPED_AUTH_CUE.lastIndex = Math.max(ESCAPED_AUTH_CUE.lastIndex, end);
		match = ESCAPED_AUTH_CUE.exec(line);
	}
}

function collectResidualRanges(text: OriginalText, structure: CrashMaskStructure = "structured"): RedactionRange[] {
	const ranges: RedactionRange[] = [];
	let lineStart = 0;
	while (lineStart <= text.length) {
		let lineEnd = text.indexOf("\n", lineStart);
		if (lineEnd < 0) lineEnd = text.length;
		const contentEnd = lineEnd > lineStart && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
		const line = text.slice(lineStart, contentEnd);
		collectLineRanges(line, getCurrentCredentialRedactionRules(), lineStart, ranges);
		collectEscapedContinuations(line, lineStart, structure, ranges);
		// A scheme marker alone at the end of a line carries its value on the next physical line.
		// The continuation is explicit and bounded: it is skipped when the next line is a field
		// assignment, so `Token\ndiagnostics: keep-me` keeps its newline and its key.
		if (AUTH_SCHEME_AT_LINE_END.test(line) && lineEnd < text.length) {
			const nextStart = lineEnd + 1;
			let nextEnd = text.indexOf("\n", nextStart);
			if (nextEnd < 0) nextEnd = text.length;
			const nextContentEnd = nextEnd > nextStart && text[nextEnd - 1] === "\r" ? nextEnd - 1 : nextEnd;
			const nextLine = text.slice(nextStart, nextContentEnd);
			// A URI supplies its own credentials; the scheme word is not the value of the cue above,
			// so a continuation must not swallow the whole adjacent URL.
			const hasUriValue = structure === "blind" ? carriesUrlCredential(nextLine) : URI_AT_LINE_START.test(nextLine);
			if (!startsDiagnosticAssignment(nextLine) && !hasUriValue) {
				let start = 0;
				while (start < nextLine.length && (nextLine[start] === " " || nextLine[start] === "\t")) start++;
				let end = start;
				while (end < nextLine.length && !CONTINUATION_DELIMITER.test(nextLine[end])) end++;
				if (end - start >= 8)
					ranges.push({ start: nextStart + start, end: nextStart + end, label: "«redacted-auth»" });
			}
		}
		if (lineEnd === text.length) break;
		lineStart = lineEnd + 1;
	}
	return ranges;
}

function collectLineRanges(line: string, rules: CredentialRedactionRules, base: number, out: RedactionRange[]): void {
	collectWholeMatchRanges(AUTH_TOKEN_PATTERN, line, base, "«redacted-auth»", out);
	for (const rule of RESIDUAL_WHOLE_MATCH_RULES) collectWholeMatchRanges(rule.pattern, line, base, rule.label, out);
	collectCookieRanges(line, base, out);
	collectPrefixedRanges(rules.authValueLinePattern, line, base, "«redacted»", out, false);
	collectAuthorizationRanges(line, base, out);
	if (rules.assignmentCandidatePattern.test(line)) {
		collectClosedEscapedBacktickRanges(rules.escapedBacktickValuePattern, line, base, out);
		collectClosedEscapedBacktickRanges(rules.evenBacktickValuePattern, line, base, out);
		collectUnclosedEscapedBacktickRanges(rules.evenBacktickUnclosedPattern, line, base, out);
		collectUnclosedEscapedBacktickRanges(rules.escapedBacktickUnclosedPattern, line, base, out);
		collectValueRanges(rules.valuePattern, line, base, out);
	}
	if (rules.camelAssignmentCandidatePattern.test(line)) {
		collectClosedEscapedBacktickRanges(rules.camelEscapedBacktickValuePattern, line, base, out);
		collectClosedEscapedBacktickRanges(rules.camelEvenBacktickValuePattern, line, base, out);
		collectUnclosedEscapedBacktickRanges(rules.camelEvenBacktickUnclosedPattern, line, base, out);
		collectUnclosedEscapedBacktickRanges(rules.camelEscapedBacktickUnclosedPattern, line, base, out);
		collectValueRanges(rules.camelValuePattern, line, base, out);
	}
	for (const rule of RESIDUAL_TRAILING_PREFIX_RULES) {
		collectPrefixedRanges(rule.pattern, line, base, rule.label, out, false);
	}
	for (const rule of RESIDUAL_TRAILING_WHOLE_MATCH_RULES) {
		collectWholeMatchRanges(rule.pattern, line, base, rule.label, out);
	}
}

/** `Authorization: Bearer …` is owned by the auth-token rule so a later diagnostic survives. */
function collectAuthorizationRanges(line: string, base: number, out: RedactionRange[]): void {
	CREDENTIAL_AUTHORIZATION_VALUE_PATTERN.lastIndex = 0;
	for (let match = CREDENTIAL_AUTHORIZATION_VALUE_PATTERN.exec(line); match !== null; ) {
		if (match[0].length === 0) {
			CREDENTIAL_AUTHORIZATION_VALUE_PATTERN.lastIndex += 1;
			match = CREDENTIAL_AUTHORIZATION_VALUE_PATTERN.exec(line);
			continue;
		}
		const prefix = match[1] ?? "";
		const valueStart = match.index + prefix.length;
		const value = line.slice(valueStart, match.index + match[0].length);
		if (
			!/^(?:Bearer|Basic|Token)[ \t]/i.test(value) &&
			parseCredentialYamlBlockScalarHeader(match[0]) === undefined &&
			match[0].length > prefix.length
		) {
			out.push({ start: base + valueStart, end: base + match.index + match[0].length, label: "«redacted»" });
		}
		match = CREDENTIAL_AUTHORIZATION_VALUE_PATTERN.exec(line);
	}
}

/** Whether two half-open spans share at least one character. */
function spansOverlap(left: PrivateKeySpan, right: PrivateKeySpan): boolean {
	return left.start < right.end && right.start < left.end;
}

/**
 * Collect every structural mask of one original text: caller-supplied private-key ranges, then
 * credential containers, URL userinfo and YAML block-scalar bodies. Detection reads only
 * `original`; no range here is derived from another range's output.
 */
function collectStructuralRanges(
	original: OriginalText,
	privateKeySpans: readonly PrivateKeySpan[],
	structure: CrashMaskStructure,
): RedactionRange[] {
	return [
		...privateKeySpans.map(span => ({ start: span.start, end: span.end, label: PRIVATE_KEY_REDACTION_MARKER })),
		...findCredentialContainerSpans(original).map(span => ({ ...span, label: "«redacted»" })),
		// A private-key block is masked as its own diagnostic value. When one sits between the
		// scheme and the `@` of a URL, the greedy userinfo scan sees the whole host as userinfo and
		// would delete the host too; the block rule owns that text, so the URL rule stands down.
		...findUrlCredentialSpans(original)
			.filter(span => !privateKeySpans.some(key => spansOverlap(span, key)))
			.map(span =>
				span.start === span.end
					? { start: span.start, end: span.end + 1, label: "«redacted-url-credential»@" }
					: { ...span, label: "«redacted-url-credential»" },
			),
		...findYamlBlockScalarSpansFor(original, structure).map(span => ({ ...span, label: "«redacted»" })),
	];
}

function findYamlBlockScalarSpansFor(original: OriginalText, structure: CrashMaskStructure): PrivateKeySpan[] {
	return structure === "blind"
		? findYamlBlockScalarSpansWithRules(original, getCurrentCredentialRedactionRules(), "blind")
		: findYamlBlockScalarSpans(original);
}

function collectSourceCredentialRanges(content: string, base: number, out: RedactionRange[]): void {
	let plainStart = 0;
	const flushPlain = (end: number) => {
		if (end <= plainStart) return;
		const segment = content.slice(plainStart, end);
		const pattern = /[A-Za-z0-9+/_=-]{24,}/g;
		let match = pattern.exec(segment);
		while (match !== null) {
			out.push({
				start: base + plainStart + match.index,
				end: base + plainStart + match.index + match[0].length,
				label: "«redacted»",
			});
			match = pattern.exec(segment);
		}
	};
	for (let i = 0; i < content.length; i += 1) {
		const quote = content[i];
		if (quote !== '"' && quote !== "'" && quote !== "`") continue;
		let end = i + 1;
		let closed = false;
		while (end < content.length) {
			if (content[end] === "\\") {
				end += 2;
				continue;
			}
			if (content[end] === quote) {
				closed = true;
				break;
			}
			end += 1;
		}
		if (!closed) continue;
		flushPlain(i);
		const value = content.slice(i + 1, end);
		if (value.length > 0 && value.trim() !== "«redacted»") {
			out.push({ start: base + i + 1, end: base + end, label: "«redacted»" });
		}
		i = end;
		plainStart = end + 1;
	}
	flushPlain(content.length);
}

interface FoldedHeaderLine {
	readonly content: string;
	readonly start: number;
	readonly end: number;
}

/**
 * Collect the ranges `redactFoldedHeaders` would rewrite: credential headers with no value on
 * the header line own their indented continuation lines, and Cookie headers also own a
 * following unindented continuation until the next header.
 */
function collectFoldedHeaderRanges(text: string, rules: CredentialRedactionRules, out: RedactionRange[]): void {
	const isEmptyAssignment = (header: string): boolean => {
		if (!header.endsWith("=") && !header.endsWith(":")) return false;
		const assignment = header.replace(/^[+-]?[ \t]*/, "");
		return (
			/^(?:set-)?cookies?[ \t]*[=:]$/i.test(assignment) ||
			rules.emptyAssignment.test(assignment) ||
			rules.emptyCamelAssignment.test(assignment)
		);
	};
	const lastApostrophe = text.lastIndexOf("'");
	const lastCloser = Math.max(text.lastIndexOf("]"), text.lastIndexOf("}"));
	const isHeader = (header: string, key: string) =>
		/cookies?$/i.test(key) ||
		isEmptyAssignment(header) ||
		(header.endsWith(":") &&
			(isCredentialKeyWithRules(key, rules) ||
				/(?:auth|authorization|cookie|token|password|secret)(?:\s+(?:Bearer|Basic|Token))?$/i.test(key)));
	const headerKey = (header: string) => header.slice(/^[+-]/.test(header) ? 1 : 0, -1).trim();
	const lines: FoldedHeaderLine[] = [];
	let position = 0;
	while (position <= text.length) {
		const newline = text.indexOf("\n", position);
		const next = newline < 0 ? text.length : newline + 1;
		let contentEnd = newline < 0 ? text.length : newline;
		if (newline > position && text[newline - 1] === "\r") contentEnd--;
		lines.push({ content: text.slice(position, contentEnd), start: position, end: contentEnd });
		if (newline < 0) break;
		position = next;
	}
	// Each header owns its own quote interpretation. A prior quoted value can
	// span another credential header, so do not skip that header during discovery.
	const lineScan = createLineEndScan();
	const scanCache = createContainerScanCache();
	let remaining = 6 * text.length;
	for (let header = 0; header < lines.length; header++) {
		const line = lines[header].content;
		const headerLine = line.trimEnd();
		if (headerLine.endsWith(":") || headerLine.endsWith("=")) {
			const trimmedHeader = headerKey(headerLine);
			if (isHeader(headerLine, trimmedHeader)) {
				const cookie = /cookies?$/i.test(trimmedHeader);
				let i = header + 1;
				let sourceLabel = false;
				let awaitingValue = cookie || headerLine.endsWith("=");
				while (i < lines.length) {
					const current = lines[i];
					const continuationLine = current.content;
					remaining -= continuationLine.length + 1;
					if (remaining < 0) {
						for (let j = header + 1; j < lines.length; j++) {
							const row = lines[j];
							if (row.end > row.start) out.push({ start: row.start, end: row.end, label: "«redacted»" });
						}
						return;
					}
					if (awaitingValue && /^[+-]?\s*$/.test(continuationLine)) {
						i += 1;
						continue;
					}
					if (isEmptyAssignment(continuationLine.trimEnd())) break;
					const continuationMatch = continuationLine.match(/^([+-]?)([ \t]+|(?=[[{]))(.*)\r?$/);
					if (continuationMatch) {
						awaitingValue = false;
						const [, diffPrefix, indent, content] = continuationMatch;
						if (
							indent.length > 0 &&
							/^authorization$/i.test(trimmedHeader) &&
							(sourceLabel || isSourceStatement(content))
						) {
							sourceLabel = true;
							collectSourceCredentialRanges(content, current.start + diffPrefix.length + indent.length, out);
							i += 1;
							continue;
						}
						const openBracket = content.trimStart()[0];
						if (openBracket === "[" || openBracket === "{") {
							const closeBracket = openBracket === "[" ? "]" : "}";
							const unindentedBrace = indent.length === 0 && openBracket === "{";
							const start = current.start + continuationLine.indexOf(openBracket);
							// Overlapping headers can be adversarial. Charge each scan against
							// a linear work budget and mask the remaining lines on exhaustion.
							const scan = (elisions: boolean) => {
								const result = findCredentialContainerEnd(
									text,
									start,
									Math.min(remaining, text.length - start),
									lineScan,
									"folded",
									lastApostrophe,
									elisions,
									lastCloser,
									scanCache,
								);
								remaining = Math.max(0, remaining - result.scanned);
								return result.value > start + result.scanned ? text.length + 1 : result.value;
							};
							const quoted = scan(false);
							const end =
								lastApostrophe > start && quoted <= text.length ? Math.max(quoted, scan(true)) : quoted;
							if (content.trim() !== openBracket) {
								out.push({ start, end: current.end, label: "«redacted»" });
							} else if (unindentedBrace) {
								out.push({ start: current.start + diffPrefix.length, end: current.end, label: "«redacted»" });
							}
							i++;
							while (i < lines.length && lines[i].start < end) {
								const row = lines[i++];
								const prefix = /^[+-]?[ \t]*/.exec(row.content)?.[0] ?? "";
								const closing = end <= row.end;
								if (closing && row.content.slice(prefix.length).trim() === closeBracket && !unindentedBrace)
									continue;
								out.push({
									start: row.start + prefix.length,
									end: row.end,
									label: closing && !unindentedBrace ? "«redacted»" + closeBracket : "«redacted»",
								});
							}
							if (end > text.length) break;
							continue;
						}
						if (indent.length >= 1 || !content.trim()) {
							out.push({
								start: current.start + diffPrefix.length,
								end: current.end,
								label: `${indent}«redacted»`,
							});
							i += 1;
						} else {
							break;
						}
					} else {
						const nonIndentedMatch = continuationLine.match(/^([+-]?)(.*)\r?$/);
						if (nonIndentedMatch) {
							const [, diffPrefix, content] = nonIndentedMatch;
							const newHeader = awaitingValue
								? /^[A-Za-z0-9][A-Za-z0-9_-]*[ \t]*:/.test(content)
								: /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\s|:)/.test(content);
							if (content.trim() && !newHeader) {
								awaitingValue = false;
								out.push({
									start: current.start + diffPrefix.length,
									end: current.end,
									label: "«redacted»",
								});
								i += 1;
								continue;
							}
						}
						break;
					}
				}
			}
		}
	}
}

function collectMultilineAuthorizationRanges(text: string, out: RedactionRange[]): void {
	const pattern = CREDENTIAL_AUTHORIZATION_VALUE_PATTERN;
	pattern.lastIndex = 0;
	for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
		if (match[0].length === 0) {
			pattern.lastIndex += 1;
			continue;
		}
		if (!match[0].includes("\n")) continue;
		if (parseCredentialYamlBlockScalarHeader(match[0]) !== undefined) continue;
		const prefix = match[1] ?? "";
		const valueStart = match.index + prefix.length;
		const valueEnd = match.index + match[0].length;
		if (valueEnd <= valueStart) continue;
		const value = text.slice(valueStart, valueEnd);
		if (isSourceLabelValue(match[0], prefix)) {
			collectSourceCredentialRanges(value, valueStart, out);
		} else {
			out.push({ start: valueStart, end: valueEnd, label: "«redacted»" });
		}
	}
}

interface MultilineQuotedCredentialSpan {
	readonly start: number;
	readonly end: number;
	readonly suffixEnd?: number;
}

const MULTILINE_DIAGNOSTIC_BOUNDARY_PATTERN =
	/^\s*(?:[A-Za-z_][A-Za-z0-9_.-]*\s*(?::|=(?!=)(?=[ \t]*\S))|(?:at|stack)\s|[A-Za-z_$][\w$]*Error:)/u;
const MULTILINE_STACK_DIAGNOSTIC_PATTERN = /^\s*(?:at|stack)\s/u;
interface MultilineScanLine {
	readonly start: number;
	readonly end: number;
	readonly stackDiagnostic: boolean;
	readonly diagnosticLine: boolean;
	readonly credentialAssignment: boolean;
}

interface MultilineQuoteScan {
	readonly first: number;
	readonly last: number;
	readonly count: number;
}

interface MultilineQuotedValueEnd {
	readonly end: number;
	readonly resume: number;
}

function hasLineContinuation(text: string, start: number): boolean {
	let end = start;
	while (text[end] === "\\") end++;
	if (end === text.length) return end > start;
	return (end - start) % 2 === 1 && (text[end] === "\n" || text[end] === "\r");
}

/** Mask each logical line of an ambiguous multiline value, preserving LF/CRLF endings. */
function redactMultilineQuotedValueLines(value: string): string {
	const lines = value.split("\n");
	let output = "";
	for (let index = 0; index < lines.length; index++) {
		if (index > 0) output += "\n";
		const line = lines[index]!;
		const hasCarriageReturn = line.endsWith("\r");
		if (index === lines.length - 1 && line === "") continue;
		output += hasCarriageReturn ? "«redacted»\r" : "«redacted»";
	}
	return output;
}

/** Find the close of an escaped-delimiter quoted value with continuation and boundary handling. */
function findMultilineQuotedValueEnd(
	text: string,
	start: number,
	quote: string,
	openingBackslashCount: number,
	assignmentPrefixes: readonly RegExp[],
): MultilineQuotedValueEnd {
	let index = start;
	let onOpeningLine = true;
	let contextualLine = false;
	let delimiterCount = 0;
	let candidate: MultilineQuotedValueEnd | undefined;
	// A nested assignment line's first value delimiter opens that assignment's
	// quoted value; it cannot close the enclosing credential on its own.
	let nestedValueStart = -1;
	while (index < text.length) {
		const character = text[index];
		if (character === "\\") {
			let runEnd = index;
			while (text[runEnd + 1] === "\\") runEnd++;
			const backslashCount = runEnd - index + 1;
			const next = text[runEnd + 1];
			if (next === quote) {
				const quoteIndex = runEnd + 1;
				const escaped = backslashCount % 2 === 1;
				const matchesOpening = backslashCount === openingBackslashCount;
				const lineContinuation = onOpeningLine && hasLineContinuation(text, quoteIndex + 1);
				const closed = onOpeningLine
					? !lineContinuation
					: CREDENTIAL_VALUE_QUOTED_BOUNDARY_PATTERN.test(text.slice(quoteIndex + 1, quoteIndex + 3));
				if (!escaped || matchesOpening) {
					delimiterCount++;
					if (index === nestedValueStart) {
						candidate = undefined;
					} else {
						candidate =
							closed && !hasLineContinuation(text, quoteIndex + 1)
								? { end: index, resume: quoteIndex + 1 }
								: undefined;
						if (candidate && !contextualLine) return candidate;
					}
				}
				index = quoteIndex + 1;
				continue;
			}
			index = runEnd + 1;
			continue;
		}
		if (character === "\n") {
			if (candidate && delimiterCount % 2 === 1) return candidate;
			onOpeningLine = false;
			candidate = undefined;
			delimiterCount = 0;
			nestedValueStart = -1;
			// Balanced literals on a nested assignment or stack line belong to that line.
			const next = text.indexOf("\n", index + 1);
			const line = text.slice(index + 1, next === -1 ? text.length : next);
			contextualLine = MULTILINE_DIAGNOSTIC_BOUNDARY_PATTERN.test(line);
			for (const prefix of assignmentPrefixes) {
				const assignment = prefix.exec(line);
				if (!assignment) continue;
				// Count delimiters in the nested value, never those enclosing its key.
				nestedValueStart = index + 1 + assignment[0].length;
				index += assignment[0].length;
				contextualLine = true;
				break;
			}
		}
		index++;
	}
	if (candidate && delimiterCount % 2 === 1) return candidate;
	return { end: text.length, resume: text.length };
}

function scanMultilineQuotedCredentialsForPrefix(
	text: string,
	rules: CredentialRedactionRules,
	prefix: string,
): MultilineQuotedCredentialSpan[] {
	const assignmentPrefixes = [
		new RegExp(`^\\s*${rules.assignmentPrefix}`, "i"),
		new RegExp(`^\\s*${rules.camelAssignmentPrefix}`),
	];
	const credentialAssignmentLinePatterns = [
		new RegExp(`^\\s*${rules.assignmentPrefix}(["'\x60])`, "i"),
		new RegExp(`^\\s*${rules.camelAssignmentPrefix}(["'\x60])`),
	];
	// String.raw keeps the delimiter backslash run as a regex quantifier.
	const pattern = new RegExp(
		`${prefix}${String.raw`(\\*)(["'\x60])`}`,
		prefix === rules.assignmentPrefix ? "gi" : "g",
	);
	const lineStarts: number[] = [0];
	for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", newline + 1)) {
		lineStarts.push(newline + 1);
	}
	const lineInfoCache: (MultilineScanLine | undefined)[] = new Array(lineStarts.length);
	const getLine = (index: number): MultilineScanLine => {
		const cached = lineInfoCache[index];
		if (cached) return cached;
		const start = lineStarts[index]!;
		const nextStart = lineStarts[index + 1];
		const end = nextStart === undefined ? text.length : nextStart - 1;
		const lineText = text.slice(start, end);
		const stackDiagnostic = MULTILINE_STACK_DIAGNOSTIC_PATTERN.test(lineText);
		const credentialAssignment = credentialAssignmentLinePatterns.some(pattern => pattern.test(lineText));
		const info: MultilineScanLine = {
			start,
			end,
			stackDiagnostic,
			diagnosticLine: stackDiagnostic || MULTILINE_DIAGNOSTIC_BOUNDARY_PATTERN.test(lineText),
			credentialAssignment,
		};
		lineInfoCache[index] = info;
		return info;
	};
	const quoteScansByChar = new Map<string, (MultilineQuoteScan | undefined)[]>();
	const getQuoteScan = (lineIndex: number, quote: string): MultilineQuoteScan => {
		let scans = quoteScansByChar.get(quote);
		if (!scans) {
			scans = new Array(lineStarts.length);
			quoteScansByChar.set(quote, scans);
		}
		const cached = scans[lineIndex];
		if (cached) return cached;
		const line = getLine(lineIndex);
		let first = -1;
		let last = -1;
		let count = 0;
		for (let index = line.start; index < line.end; index += 1) {
			if (text[index] === "\\") {
				index += 1;
				continue;
			}
			if (text[index] === quote) {
				if (first === -1) first = index;
				last = index;
				count += 1;
			}
		}
		const scan: MultilineQuoteScan = { first, last, count };
		scans[lineIndex] = scan;
		return scan;
	};
	const findUnescapedQuote = (source: string, quote: string, from: number): number => {
		for (let index = from; index < source.length; index += 1) {
			if (source[index] === "\\") {
				index += 1;
				continue;
			}
			if (source[index] === quote && !hasLineContinuation(source, index + 1)) return index;
		}
		return -1;
	};
	const closingPositionOnAssignmentLine = (line: MultilineScanLine, quote: string): number => {
		const lineText = text.slice(line.start, line.end);
		let nestedOpen = -1;
		for (const assignmentPattern of credentialAssignmentLinePatterns) {
			const match = assignmentPattern.exec(lineText);
			if (match) {
				nestedOpen = match[0].length - 1;
				break;
			}
		}
		if (nestedOpen === -1) return -1;
		const nestedClose = findUnescapedQuote(lineText, lineText[nestedOpen]!, nestedOpen + 1);
		if (nestedClose === -1) return -1;
		// Skip the nested assignment's own quoted value before looking for an
		// unpaired outer quote in the remainder of the line.
		const outerClose = findUnescapedQuote(lineText, quote, nestedClose + 1);
		return outerClose === -1 ? -1 : line.start + outerClose;
	};
	const closingCandidateOnLine = (lineIndex: number, quote: string): number => {
		const line = getLine(lineIndex);
		if (line.credentialAssignment) return closingPositionOnAssignmentLine(line, quote);
		const scan = getQuoteScan(lineIndex, quote);
		if (line.stackDiagnostic) {
			// A balanced quoted literal on a stack/at line is unrelated diagnostic text;
			// an unmatched quote closes a credential ending on that line.
			if (scan.count >= 2 && scan.count % 2 === 0) return -1;
			return scan.count > 0 ? scan.first : -1;
		}
		if (line.diagnosticLine) {
			// Earlier quotes on a field-like line may be interior quotes in the
			// credential; the last unescaped quote on the line closes it.
			return scan.last;
		}
		return scan.first;
	};
	const closingPositionOnLine = (lineIndex: number, quote: string): number => {
		const candidate = closingCandidateOnLine(lineIndex, quote);
		// A delimiter followed by a credential suffix cannot safely end the value.
		return candidate >= 0 &&
			!hasLineContinuation(text, candidate + 1) &&
			(/[ \t]/.test(text[candidate - 1]) ||
				CREDENTIAL_VALUE_QUOTED_BOUNDARY_PATTERN.test(text.slice(candidate + 1, candidate + 3)))
			? candidate
			: -1;
	};
	const nextClosingByQuote = new Map<string, number[]>();
	const findNextClosingLine = (fromLine: number, quote: string): number => {
		if (fromLine >= lineStarts.length) return -1;
		let nextLines = nextClosingByQuote.get(quote);
		if (!nextLines) {
			nextLines = new Array<number>(lineStarts.length);
			let next = -1;
			for (let index = lineStarts.length - 1; index >= 0; index -= 1) {
				if (closingPositionOnLine(index, quote) !== -1) next = index;
				nextLines[index] = next;
			}
			nextClosingByQuote.set(quote, nextLines);
		}
		return nextLines[fromLine] ?? -1;
	};
	const findLineIndex = (position: number): number => {
		let low = 0;
		let high = lineStarts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (lineStarts[mid]! <= position) low = mid;
			else high = mid - 1;
		}
		return low;
	};
	const spans: MultilineQuotedCredentialSpan[] = [];
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const start = pattern.lastIndex;
		const openingBackslashCount = match[2]?.length ?? 0;
		const quote = match[3]!;
		if (openingBackslashCount % 2 === 1) {
			const { end, resume } = findMultilineQuotedValueEnd(
				text,
				start,
				quote,
				openingBackslashCount,
				assignmentPrefixes,
			);
			const value = text.slice(start, end);
			if (value.includes("\n") || value.includes(quote)) {
				spans.push({ start, end });
			}
			pattern.lastIndex = Math.min(resume, text.length);
			continue;
		}
		const startLine = findLineIndex(start);
		const startLineInfo = getLine(startLine);
		let sameLineClose = -1;
		for (let index = start; index < startLineInfo.end; index += 1) {
			if (text[index] === "\\") {
				index += 1;
				continue;
			}
			if (text[index] === quote) {
				if (hasLineContinuation(text, index + 1)) continue;
				sameLineClose = index;
				break;
			}
		}
		if (sameLineClose !== -1) {
			const value = text.slice(start, sameLineClose);
			if (value.includes("\n") || value.includes(quote)) {
				spans.push({ start, end: sameLineClose });
			}
			pattern.lastIndex = Math.min(sameLineClose + 1, text.length);
			continue;
		}
		const closingLine = findNextClosingLine(startLine + 1, quote);
		if (closingLine !== -1) {
			const end = closingPositionOnLine(closingLine, quote);
			const value = text.slice(start, end);
			if (value.includes("\n") || value.includes(quote)) {
				spans.push({ start, end });
			}
			pattern.lastIndex = Math.min(end + 1, text.length);
			continue;
		}
		// Only when no stronger close exists, accept a single delimiter with an adjacent
		// identifier before a stack trace. Drop the suffix but keep the quote so a second
		// scrub still sees a closed value. A frame alone never terminates a credential.
		let suffixEnd = -1;
		for (let lineIndex = startLine + 1; lineIndex + 1 < lineStarts.length; lineIndex++) {
			const line = getLine(lineIndex);
			const next = getLine(lineIndex + 1);
			if (line.diagnosticLine || !next.stackDiagnostic) continue;
			if (!/^\s*at\s+.+:\d+:\d+\)?\s*$/.test(text.slice(next.start, next.end))) continue;
			const { first, count } = getQuoteScan(lineIndex, quote);
			if (count !== 1 || first <= line.start) continue;
			const end = text[line.end - 1] === "\r" ? line.end - 1 : line.end;
			if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(text.slice(first + 1, end))) continue;
			suffixEnd = end;
			spans.push({ start, end: first, suffixEnd });
			break;
		}
		if (suffixEnd !== -1) {
			pattern.lastIndex = suffixEnd;
			continue;
		}
		// No closing quote on a later line. An unterminated value with no physical
		// newline stays with the line-bounded rules.
		if (text.indexOf("\n", start) === -1 && !(openingBackslashCount > 0 && text.includes(quote, start))) {
			pattern.lastIndex = start;
			continue;
		}
		// There is no closing delimiter in the remaining text. Diagnostic-looking
		// lines are still attacker-controlled content inside the quoted value, so
		// keep the ambiguous tail masked through EOF.
		const end = text.length;
		spans.push({ start, end });
		pattern.lastIndex = end;
	}
	return spans;
}

/** Mask multiline quoted credential values line-by-line so continuation content is not left readable. */
function collectMultilineQuotedCredentialRanges(
	text: string,
	rules: CredentialRedactionRules,
	out: RedactionRange[],
): void {
	for (const prefix of [rules.assignmentPrefix, rules.camelAssignmentPrefix]) {
		for (const span of scanMultilineQuotedCredentialsForPrefix(text, rules, prefix)) {
			if (span.suffixEnd !== undefined) {
				out.push({ start: span.end + 1, end: span.suffixEnd, label: "" });
			}
			// Escaped interior quotes can make the line rule stop before the real close.
			// In that case its adjacent suffix belongs to the secret as well.
			if (text[span.end] === text[span.start - 1] && !text.slice(span.start, span.end).includes("\n")) {
				let suffixEnd = span.end + 1;
				while (suffixEnd < text.length && !/[\s,;}\]]/.test(text[suffixEnd])) suffixEnd++;
				if (suffixEnd > span.end + 1) out.push({ start: span.end + 1, end: suffixEnd, label: "" });
			}
			let segmentStart = span.start;
			for (const segment of text.slice(span.start, span.end).split("\n")) {
				const segmentEnd = segmentStart + segment.length;
				const contentEnd = segment.endsWith("\r") ? segmentEnd - 1 : segmentEnd;
				if (contentEnd > segmentStart) {
					out.push({ start: segmentStart, end: contentEnd, label: "«redacted»" });
				} else if (segmentEnd < span.end) {
					// An empty continuation owns the newline so the mask is never zero-width.
					out.push({ start: segmentStart, end: segmentEnd + 1, label: `«redacted»${segment}\n` });
				}
				segmentStart = segmentEnd + 1;
			}
		}
	}
}

/**
 * Every mask of one original text, in one classification pass: the structural ranges above plus
 * the line-bounded rules, which return their own ranges instead of editing text. Callers pass
 * private-key ranges they mapped from a wider original source; otherwise the text itself is read.
 * `structure` selects the structure-aware pass or the blind baseline the containment property
 * compares it against; the blind pass only removes suppression gates, never a detector.
 */
export function collectCrashRedactionRanges(
	original: OriginalText,
	privateKeySpans: readonly PrivateKeySpan[] = findPrivateKeySpans(original),
	structure: CrashMaskStructure = "structured",
): RedactionRanges {
	const rules = getCurrentCredentialRedactionRules();
	const folded: RedactionRange[] = [];
	if (
		!rules.isV1 &&
		(original.includes(":") || original.includes("=")) &&
		(original.includes("\n") || original.includes("\\\\")) &&
		CREDENTIAL_KEY_WORD_PATTERN.test(original)
	) {
		collectMultilineQuotedCredentialRanges(original, rules, folded);
	}
	collectFoldedHeaderRanges(original, rules, folded);
	collectMultilineAuthorizationRanges(original, folded);
	return [
		...collectStructuralRanges(original, privateKeySpans, structure),
		...folded,
		...collectResidualRanges(original, structure),
	];
}

/** One masked text and the ranges of its input that were replaced. */
export interface MaskedCrashText {
	readonly text: RedactedText;
	readonly masks: readonly RedactionRange[];
}

/**
 * Structure-aware masking, the output `redactCrashSecrets` produces: credential containers, URL
 * userinfo, paired private-key blocks and YAML block-scalar bodies all suppress or bound the
 * line rules, so this is the path where a wrong gate can hide a secret.
 */
export function maskStructured(text: string): MaskedCrashText {
	return maskCrashText(text, "structured");
}

/**
 * Structure-blind baseline over the same collectors: no credential-container suppression, no
 * quoted-value gate and no indentation-dependent header. A block-scalar body still stops at the
 * container close that holds it, because a blind mask must not own text no structure-aware mask
 * covers. Its masks are the ones any correct structure-aware pass must still cover, so a gate
 * that suppresses one of them is a bug.
 */
export function maskStructureBlind(text: string): MaskedCrashText {
	return maskCrashText(text, "blind");
}

function maskCrashText(text: string, structure: CrashMaskStructure): MaskedCrashText {
	const original = asOriginalText(text);
	const masks = mergeRedactionRanges(collectCrashRedactionRanges(original, findPrivateKeySpans(original), structure));
	return { text: applyRedactions(original, masks), masks };
}

/**
 * Preview masking for one captured field. Unlike the general record pass, a field preview must
 * remove a private-key opener whose footer fell outside the captured text, or the body would
 * print unmasked. The unpaired opener and the body it owns are detected on this original text
 * and applied in the same single pass; nothing rescans masked output.
 */
export function maskFieldPreview(text: string, structure: CrashMaskStructure = "structured"): MaskedCrashText {
	const original = asOriginalText(text);
	const masks = mergeRedactionRanges([
		...collectCrashRedactionRanges(original, findPrivateKeySpans(original), structure),
		...findUnpairedPrivateKeySpans(original).map(span => ({ ...span, label: PRIVATE_KEY_REDACTION_MARKER })),
	]);
	return { text: applyRedactions(original, masks), masks };
}

/** Structure-aware field-preview masking; see `maskFieldPreview`. */
export function redactCrashSecretsForPreview(text: string): string {
	return maskFieldPreview(text).text;
}

/**
 * Scrub credential material from crash text before it is persisted.
 * Covers bearer/basic-style headers, key=value or JSON key forms of common
 * credential names, and well-known vendor token shapes. Normal messages and
 * stack frames are untouched; matches are replaced in place so surrounding
 * diagnostic context survives.
 */
export function redactCrashSecrets(text: string): string {
	return maskStructured(text).text;
}

/** Historical redaction rules used only to validate v1 crash fingerprints. */
export function redactCrashSecretsV1(text: string): string {
	return redactHistoricalCrashSecrets(asOriginalText(text), getV1CredentialRedactionRules());
}

/** Sequential v1 rules, frozen for fingerprint validation only; current output never uses them. */
function redactHistoricalCrashSecrets(text: OriginalText, rules: CredentialRedactionRules): string {
	const hasColon = text.includes(":");
	const hasKeyValueSeparator = hasColon || text.includes("=");
	const hasCredentialKeyWord =
		hasKeyValueSeparator && /key|token|secret|pass|pw|auth|bearer|credential|cookie|signature/i.test(text);
	const structures = true;
	let redacted = structures ? redactCredentialContainers(text, rules, !rules.isV1) : text;
	if (structures) {
		// Block scalar bodies span lines and must be masked before line-bounded rules handle the
		// header. A residual caller detected and masked those bodies itself, so this pass may not
		// reinterpret the indentation its output left behind.
		redacted = redactYamlBlockScalars(redacted, rules);
	}
	if (
		!rules.isV1 &&
		hasCredentialKeyWord &&
		hasKeyValueSeparator &&
		(redacted.includes("\n") || redacted.includes("\\"))
	) {
		redacted = redactMultilineQuotedCredentials(redacted, rules);
		if (redacted.includes("\n")) redacted = redactFoldedHeaders(redacted, rules);
	}
	// URL userinfo runs before the auth-token rule: `Token postgres://user:secret@host` would
	// otherwise lose its scheme word to the token rule and leave the authority unrecognizable.
	redacted = redacted.replace(new RegExp(URL_CREDENTIAL_SOURCE, "gi"), "$1$2«redacted-url-credential»@");
	if (redacted.length >= 14 && AUTH_SCHEME_CANDIDATE_PATTERN.test(redacted)) {
		redacted = redacted.replace(AUTH_HEADER_SCHEME_PATTERN, "«redacted-auth»");
	}
	if (redacted.length >= 29 && redacted.indexOf("eyJ") !== -1) {
		redacted = redacted.replace(JWT_PATTERN, "«redacted-jwt»");
	}
	if (redacted.length >= 11 && redacted.indexOf("sk-") !== -1) {
		redacted = redacted.replace(OPENAI_STYLE_API_KEY_PATTERN, "«redacted-api-key»");
	}
	// `gh[opsur]_` covers the classic PAT/OAuth/server/user/refresh prefixes;
	// fine-grained PATs use an entirely different `github_pat_` prefix and would
	// otherwise survive into a log the module keeps indefinitely.
	if (redacted.length >= 20 && redacted.indexOf("_") !== -1) {
		if (redacted.indexOf("gh") !== -1) {
			redacted = redacted.replace(GITHUB_CLASSIC_TOKEN_PATTERN, "«redacted-github-token»");
		}
		if (redacted.length >= 31 && redacted.indexOf("github_pat_") !== -1) {
			redacted = redacted.replace(GITHUB_FINE_GRAINED_TOKEN_PATTERN, "«redacted-github-token»");
		}
	}
	if (redacted.length >= 13 && redacted.indexOf("xox") !== -1) {
		redacted = redacted.replace(SLACK_TOKEN_PATTERN, "«redacted-slack-token»");
	}
	// The five shapes below are the ones `crash/upstream/envelope.ts` already
	// classifies as credential-like and refuses to transmit. That refusal only
	// guards the Sentry frame fields; the persisted crash log and the
	// `gjc crash report` body — which the user files as a public issue — reach
	// egress through this function alone, so the same shapes have to be named here.
	if (redacted.length >= 23 && redacted.indexOf("_") !== -1) {
		if (redacted.length >= 24 && redacted.indexOf("npm_") !== -1) {
			redacted = redacted.replace(NPM_TOKEN_PATTERN, "«redacted-npm-token»");
		}
		// Stripe separates with `_`, so the `sk-` rule above never matched one.
		if (redacted.length >= 24 && (redacted.indexOf("sk_") !== -1 || redacted.indexOf("rk_") !== -1)) {
			redacted = redacted.replace(STRIPE_KEY_PATTERN, "«redacted-api-key»");
		}
		if (redacted.indexOf("hf_") !== -1) {
			redacted = redacted.replace(HUGGINGFACE_TOKEN_PATTERN, "«redacted-api-key»");
		}
	}
	if (redacted.length >= 26 && redacted.indexOf("glpat-") !== -1) {
		redacted = redacted.replace(GITLAB_TOKEN_PATTERN, "«redacted-gitlab-token»");
	}
	// A PEM block carries the key material itself, so it is redacted whole rather
	// than line by line. It runs before the narrower rules because they would
	// otherwise chew on the base64 body and leave a truncated key behind.
	if (structures) redacted = redactPemPrivateKeys(redacted);
	// Google API keys are a fixed 39-character shape that carries no label of its
	// own, so the labeled-value rule below never sees one.
	redacted = redacted.replace(
		/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
		"«redacted-google-api-key»",
	);
	// AKIA is the long-term access key id; ASIA is the temporary/STS one, which is
	// the shape that actually shows up in a crashed request. ABIA (bearer) and
	// ACCA (context) complete the set the session-import scrubber already lists.
	// The id alone is not
	// the credential: an STS payload carries `SecretAccessKey` and `SessionToken`
	// alongside it, so the labeled-value rule below must name both. `secret_key`
	// does not match `SecretAccessKey` (the canonical field has `Access` in the
	// middle), and `access_token` does not match `SessionToken`.
	if (
		redacted.length >= 20 &&
		(redacted.indexOf("AKIA") !== -1 ||
			redacted.indexOf("ASIA") !== -1 ||
			redacted.indexOf("ABIA") !== -1 ||
			redacted.indexOf("ACCA") !== -1)
	) {
		redacted = redacted.replace(AWS_ACCESS_KEY_ID_PATTERN, "«redacted-aws-key»");
	}
	if (hasCredentialKeyWord) {
		// Cookie values may contain semicolon- or comma-separated pairs. Preserve a later,
		// whitespace-separated diagnostic assignment so the narrower rules can scrub
		// it independently without losing useful context after the cookie.
		if (redacted.length >= 7 && COOKIE_CANDIDATE_PATTERN.test(redacted)) {
			redacted = redacted.replace(
				rules.isV1 ? COOKIE_VALUE_PATTERN_V1 : COOKIE_VALUE_PATTERN,
				(_match: string, prefix: string, value: string) =>
					parseCredentialYamlBlockScalarHeader(_match) === undefined
						? `${prefix}«redacted»${cookieDiagnosticSuffix(value)}`
						: _match,
			);
		}
		if (
			redacted.length >= 10 &&
			AUTH_SCHEME_CANDIDATE_PATTERN.test(redacted) &&
			rules.assignmentCandidatePattern.test(redacted)
		) {
			redacted = redacted.replace(rules.authValuePattern, (_match, prefix: string) => `${prefix}«redacted»`);
		}
		if (hasColon && redacted.length >= 6 && AUTH_LABEL_CANDIDATE_PATTERN.test(redacted)) {
			redacted = redacted.replace(CREDENTIAL_AUTHORIZATION_VALUE_PATTERN, (_match: string, prefix: string) => {
				if (parseCredentialYamlBlockScalarHeader(_match) !== undefined) return _match;
				if (!rules.isV1 && isSourceLabelValue(_match, prefix)) {
					return redactSourceLabelValue(_match, prefix);
				}
				return `${prefix}«redacted»`;
			});
		}
		// Escaped delimiters support JSON nested in diagnostic strings. Quoted scalar
		// values stay within one physical line; closed values also require a field
		// boundary after the closing delimiter, while unterminated values redact
		// through the end of their line. Capture each complete key once and inspect
		// its suffix; repeated compound-prefix groups backtrack quadratically on long
		// attacker-controlled identifiers.
		if (rules.assignmentCandidatePattern.test(redacted)) {
			if (redacted.indexOf("\\`") !== -1) {
				redacted = redacted.replace(
					rules.escapedBacktickValuePattern,
					(_match: string, prefix: string, open: string, _value: string, close: string) =>
						`${prefix}${open}«redacted»${close}`,
				);
				redacted = redacted.replace(
					rules.evenBacktickValuePattern,
					(_match: string, prefix: string, open: string, _value: string, close: string) =>
						`${prefix}${open}«redacted»${close}`,
				);
				redacted = redacted.replace(
					rules.evenBacktickUnclosedPattern,
					(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
				);
				redacted = redacted.replace(
					rules.escapedBacktickUnclosedPattern,
					(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
				);
			}
			redacted = redacted.replace(
				rules.valuePattern,
				rules.isV1 ? redactCredentialValueV1 : redactCredentialValuePreservingSource,
			);
		}
		if (rules.camelAssignmentCandidatePattern.test(redacted)) {
			if (redacted.indexOf("\\`") !== -1) {
				redacted = redacted.replace(
					rules.camelEscapedBacktickValuePattern,
					(_match: string, prefix: string, open: string, _value: string, close: string) =>
						`${prefix}${open}«redacted»${close}`,
				);
				redacted = redacted.replace(
					rules.camelEvenBacktickValuePattern,
					(_match: string, prefix: string, open: string, _value: string, close: string) =>
						`${prefix}${open}«redacted»${close}`,
				);
				redacted = redacted.replace(
					rules.camelEvenBacktickUnclosedPattern,
					(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
				);
				redacted = redacted.replace(
					rules.camelEscapedBacktickUnclosedPattern,
					(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
				);
			}
			redacted = redacted.replace(
				rules.camelValuePattern,
				rules.isV1 ? redactCredentialValueV1 : redactCredentialValuePreservingSource,
			);
		}
	}
	// Keep dev's literal session-id cookie variants, which are not credential labels.
	if (hasKeyValueSeparator && redacted.length >= 18 && SESSION_ID_CANDIDATE_PATTERN.test(redacted)) {
		redacted = redacted.replace(SESSION_ID_ASSIGNMENT_PATTERN, "$1«redacted»");
	}
	if (redacted.length >= 20 && redacted.indexOf("%3") !== -1) {
		redacted = redacted.replace(SESSION_ID_ENCODED_PATTERN, "$1«redacted»");
	}
	// Bare AWS secret access keys have no label; require `/` or `+` to avoid
	// masking a 40-character alphanumeric diagnostic token.
	return redactBareAwsSecretKeys(redacted);
}

function redactSourceCredentials(content: string): string {
	// Source syntax is not a trust boundary: opaque literal values can be credentials.
	let redacted = "";
	let plainStart = 0;
	const flushPlain = (end: number) => {
		if (end <= plainStart) return;
		redacted += content.slice(plainStart, end).replace(/[A-Za-z0-9+/_=-]{24,}/g, "«redacted»");
	};
	for (let i = 0; i < content.length; i += 1) {
		const quote = content[i];
		if (quote !== '"' && quote !== "'" && quote !== "`") continue;
		let end = i + 1;
		let closed = false;
		while (end < content.length) {
			if (content[end] === "\\") {
				end += 2;
				continue;
			}
			if (content[end] === quote) {
				closed = true;
				break;
			}
			end += 1;
		}
		if (!closed) continue;
		flushPlain(i);
		const value = content.slice(i + 1, end);
		redacted += value.length === 0 || value.trim() === "«redacted»" ? content.slice(i, end) : `${quote}«redacted»`;
		redacted += quote;
		i = end;
		plainStart = end + 1;
	}
	flushPlain(content.length);
	return redacted;
}

function redactMultilineQuotedCredentials(text: string, rules: CredentialRedactionRules): string {
	for (const prefix of [rules.assignmentPrefix, rules.camelAssignmentPrefix]) {
		const spans = scanMultilineQuotedCredentialsForPrefix(text, rules, prefix);
		if (spans.length === 0) continue;
		let output = "";
		let copied = 0;
		for (const span of spans) {
			output += text.slice(copied, span.start) + redactMultilineQuotedValueLines(text.slice(span.start, span.end));
			if (span.suffixEnd !== undefined) output += text[span.end];
			copied = span.suffixEnd ?? span.end;
		}
		text = output + text.slice(copied);
	}
	return text;
}

function isSourceStatement(content: string): boolean {
	return /^(?:const|let|var|return|throw|if|for|while|import|export)(?:\s|$)|^[\w.$]+\s*\(/.test(content.trim());
}

function isSourceLabelValue(match: string, prefix: string): boolean {
	return /^\s*Authorization:[ \t]*\n/i.test(prefix) && isSourceStatement(match.slice(prefix.length));
}

function redactSourceLabelValue(match: string, prefix: string): string {
	// Source syntax is not a trust boundary: still redact credential-bearing literals.
	return `${prefix}${redactSourceCredentials(match.slice(prefix.length))}`;
}

function redactCredentialValuePreservingSource(...args: Parameters<typeof redactCredentialValue>): string {
	const [match, prefix] = args;
	if (isSourceLabelValue(match, prefix)) return redactSourceLabelValue(match, prefix);
	if (/^[[{]\s*$/.test(match.slice(prefix.length))) return match;
	return redactCredentialValue(...args);
}

function redactCredentialValue(
	_match: string,
	prefix: string,
	escapedDoubleOpen: string | undefined,
	escapedDoubleQuoted: string | undefined,
	escapedDoubleClose: string | undefined,
	evenDoubleOpen: string | undefined,
	evenDoubleQuoted: string | undefined,
	evenDoubleClose: string | undefined,
	doubleOpen: string | undefined,
	doubleQuoted: string | undefined,
	doubleClose: string | undefined,
	escapedSingleOpen: string | undefined,
	escapedSingleQuoted: string | undefined,
	escapedSingleClose: string | undefined,
	evenSingleOpen: string | undefined,
	evenSingleQuoted: string | undefined,
	evenSingleClose: string | undefined,
	singleOpen: string | undefined,
	singleQuoted: string | undefined,
	singleClose: string | undefined,
	backtickOpen: string | undefined,
	backtickQuoted: string | undefined,
	backtickClose: string | undefined,
	unclosedEscapedDoubleOpen: string | undefined,
	unclosedEscapedDoubleQuoted: string | undefined,
	unclosedDoubleOpen: string | undefined,
	unclosedDoubleQuoted: string | undefined,
	unclosedEscapedSingleOpen: string | undefined,
	unclosedEscapedSingleQuoted: string | undefined,
	unclosedSingleOpen: string | undefined,
	unclosedSingleQuoted: string | undefined,
	unclosedBacktickOpen: string | undefined,
	unclosedBacktickQuoted: string | undefined,
): string {
	if (parseCredentialYamlBlockScalarHeader(_match) !== undefined) return _match;
	const value =
		escapedDoubleQuoted ??
		evenDoubleQuoted ??
		doubleQuoted ??
		escapedSingleQuoted ??
		evenSingleQuoted ??
		singleQuoted ??
		backtickQuoted ??
		unclosedEscapedDoubleQuoted ??
		unclosedDoubleQuoted ??
		unclosedEscapedSingleQuoted ??
		unclosedSingleQuoted ??
		unclosedBacktickQuoted ??
		_match.slice(prefix.length);
	const open =
		escapedDoubleOpen ??
		evenDoubleOpen ??
		doubleOpen ??
		escapedSingleOpen ??
		evenSingleOpen ??
		singleOpen ??
		backtickOpen ??
		unclosedEscapedDoubleOpen ??
		unclosedDoubleOpen ??
		unclosedEscapedSingleOpen ??
		unclosedSingleOpen ??
		unclosedBacktickOpen ??
		"";
	const close =
		escapedDoubleClose ??
		evenDoubleClose ??
		doubleClose ??
		escapedSingleClose ??
		evenSingleClose ??
		singleClose ??
		backtickClose ??
		"";
	const suffix = _match.slice(prefix.length + open.length + value.length + close.length);
	// Only quoted-value boundary punctuation may follow a complete placeholder, never a credential suffix.
	if (REDACTION_PLACEHOLDER_PATTERN.test(value.trim()) && /^(?:[):.]|\/?>)*$/.test(suffix)) {
		return _match;
	}
	if (escapedDoubleQuoted !== undefined && escapedDoubleOpen !== undefined && escapedDoubleClose !== undefined) {
		return `${prefix}${escapedDoubleOpen}«redacted»${escapedDoubleClose}`;
	}
	if (evenDoubleQuoted !== undefined && evenDoubleOpen !== undefined && evenDoubleClose !== undefined) {
		return `${prefix}${evenDoubleOpen}«redacted»${evenDoubleClose}`;
	}
	if (doubleQuoted !== undefined && doubleOpen !== undefined && doubleClose !== undefined) {
		return `${prefix}${doubleOpen}«redacted»${doubleClose}`;
	}
	if (escapedSingleQuoted !== undefined && escapedSingleOpen !== undefined && escapedSingleClose !== undefined) {
		return `${prefix}${escapedSingleOpen}«redacted»${escapedSingleClose}`;
	}
	if (evenSingleQuoted !== undefined && evenSingleOpen !== undefined && evenSingleClose !== undefined) {
		return `${prefix}${evenSingleOpen}«redacted»${evenSingleClose}`;
	}
	if (singleQuoted !== undefined && singleOpen !== undefined && singleClose !== undefined) {
		return `${prefix}${singleOpen}«redacted»${singleClose}`;
	}
	if (backtickQuoted !== undefined && backtickOpen !== undefined && backtickClose !== undefined) {
		return `${prefix}${backtickOpen}«redacted»${backtickClose}`;
	}
	if (unclosedEscapedDoubleQuoted !== undefined && unclosedEscapedDoubleOpen !== undefined) {
		return `${prefix}${unclosedEscapedDoubleOpen}«redacted»`;
	}
	if (unclosedDoubleQuoted !== undefined && unclosedDoubleOpen !== undefined) {
		return `${prefix}${unclosedDoubleOpen}«redacted»`;
	}
	if (unclosedEscapedSingleQuoted !== undefined && unclosedEscapedSingleOpen !== undefined) {
		return `${prefix}${unclosedEscapedSingleOpen}«redacted»`;
	}
	if (unclosedSingleQuoted !== undefined && unclosedSingleOpen !== undefined) {
		return `${prefix}${unclosedSingleOpen}«redacted»`;
	}
	if (unclosedBacktickQuoted !== undefined && unclosedBacktickOpen !== undefined) {
		return `${prefix}${unclosedBacktickOpen}«redacted»`;
	}
	return `${prefix}«redacted»`;
}

function redactCredentialValueV1(
	_match: string,
	prefix: string,
	escapedDoubleOpen: string | undefined,
	escapedDoubleQuoted: string | undefined,
	escapedDoubleClose: string | undefined,
	doubleOpen: string | undefined,
	doubleQuoted: string | undefined,
	doubleClose: string | undefined,
	escapedSingleOpen: string | undefined,
	escapedSingleQuoted: string | undefined,
	escapedSingleClose: string | undefined,
	singleOpen: string | undefined,
	singleQuoted: string | undefined,
	singleClose: string | undefined,
	backtickOpen: string | undefined,
	backtickQuoted: string | undefined,
	backtickClose: string | undefined,
	unclosedEscapedDoubleOpen: string | undefined,
	unclosedEscapedDoubleQuoted: string | undefined,
	unclosedDoubleOpen: string | undefined,
	unclosedDoubleQuoted: string | undefined,
	unclosedEscapedSingleOpen: string | undefined,
	unclosedEscapedSingleQuoted: string | undefined,
	unclosedSingleOpen: string | undefined,
	unclosedSingleQuoted: string | undefined,
	unclosedBacktickOpen: string | undefined,
	unclosedBacktickQuoted: string | undefined,
): string {
	return redactCredentialValue(
		_match,
		prefix,
		escapedDoubleOpen,
		escapedDoubleQuoted,
		escapedDoubleClose,
		undefined,
		undefined,
		undefined,
		doubleOpen,
		doubleQuoted,
		doubleClose,
		escapedSingleOpen,
		escapedSingleQuoted,
		escapedSingleClose,
		undefined,
		undefined,
		undefined,
		singleOpen,
		singleQuoted,
		singleClose,
		backtickOpen,
		backtickQuoted,
		backtickClose,
		unclosedEscapedDoubleOpen,
		unclosedEscapedDoubleQuoted,
		unclosedDoubleOpen,
		unclosedDoubleQuoted,
		unclosedEscapedSingleOpen,
		unclosedEscapedSingleQuoted,
		unclosedSingleOpen,
		unclosedSingleQuoted,
		unclosedBacktickOpen,
		unclosedBacktickQuoted,
	);
}

/**
 * Lookahead the nested-container scan may spend on one scrub call, in characters.
 * Proportional to the input so ordinary text always receives a complete scan while
 * repeated unterminated containers cannot force a quadratic rescan.
 */
const CONTAINER_SCAN_BUDGET_FACTOR = 16;

interface ContainerScanBudget {
	/**
	 * Lookahead left for container scans. A container is only examined when the whole remaining
	 * text fits in the budget, so a scan is never cut short and a later complete container can
	 * never expose its contents. When it does not fit, the rest of the text is redacted: the
	 * give-up point is reachable only by text already dominated by unclosed containers.
	 */
	remaining: number;
}

function createContainerScanBudget(length: number, bounded: boolean): ContainerScanBudget {
	// The historical rules only ever see already-persisted crash text, and their output feeds
	// fingerprint validation, so they keep the unbounded scan they were written against.
	return { remaining: bounded ? length * CONTAINER_SCAN_BUDGET_FACTOR + 1024 : Number.POSITIVE_INFINITY };
}

function redactCredentialContainers(text: string, rules: CredentialRedactionRules, bounded: boolean): string {
	if (!rules.containerCandidatePattern.test(text) && !rules.camelContainerCandidatePattern.test(text)) return text;
	const { assignment, camel } = containerAssignmentPatterns(rules);
	const state: ContainerScanState = { exhausted: false };
	const generic = redactCredentialContainersWithPattern(text, assignment, bounded, state);
	if (state.exhausted) {
		// The cutoff cannot prove that what it kept is safe for the rules that read this text next:
		// it removes the footer a block pairs with and the `@` that ends a URL's userinfo. One
		// marker for the whole text is the only cut that holds for every later rule.
		return "«redacted»";
	}
	const camelMasked = redactCredentialContainersWithPattern(generic, camel, bounded, state);
	return state.exhausted ? "«redacted»" : camelMasked;
}

/**
 * Locate the userinfo of every URL that carries one, without mutating the text.
 * Only the userinfo is a range: the scheme and host stay readable because they say which remote
 * failed. Detection has to read the original text, because an auth-token rule that runs first can
 * consume the scheme word and leave `://user:secret@host` without an authority the URL rule
 * recognizes.
 */
export function findUrlCredentialSpans(text: OriginalText): PrivateKeySpan[] {
	return findUrlCredentialSpansIn(text);
}

function findUrlCredentialSpansIn(text: string): PrivateKeySpan[] {
	if (!text.includes("://")) return [];
	const spans: PrivateKeySpan[] = [];
	const pattern = new RegExp(URL_CREDENTIAL_SOURCE, "gi");
	for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
		const userinfoStart = match.index + match[1].length + match[2].length;
		// The match ends with the `@` that closes the userinfo; it stays printed.
		const userinfoEnd = match.index + match[0].length - 1;
		spans.push({ start: userinfoStart, end: userinfoEnd });
	}
	return spans;
}

/**
 * Locate every credential container in `text` without mutating it.
 * Ranges are the value the scrubber replaces: the opening bracket through its closing bracket, so
 * a caller can keep the assignment that names the container in place. Both passes read `text`
 * itself, so a container is classified from what the source says rather than from output a
 * previous replacement produced. A scan that runs out of lookahead reports the whole text,
 * because a cutoff cannot prove what it kept is safe for a later rule.
 */
export function findCredentialContainerSpans(text: OriginalText): PrivateKeySpan[] {
	return findCredentialContainerSpansIn(text, getCurrentCredentialRedactionRules());
}

function findCredentialContainerSpansIn(
	text: string,
	rules: CredentialRedactionRules,
	mode: "current" | "historical" = "current",
): PrivateKeySpan[] {
	if (!rules.containerCandidatePattern.test(text) && !rules.camelContainerCandidatePattern.test(text)) return [];
	const { assignment, camel } = containerAssignmentPatterns(rules);
	const spans: PrivateKeySpan[] = [];
	const state: ContainerScanState = { exhausted: false };
	collectCredentialContainerSpans(text, assignment, true, state, spans, mode);
	// The camel pass scans the same original text instead of the generic pass's output. Its key
	// pattern is expensive on a long run of one letter, so it only runs when a camel-shaped key is
	// actually followed by an assignment; without one the container pattern cannot match.
	if (!state.exhausted && rules.camelContainerCandidatePattern.test(text)) {
		collectCredentialContainerSpans(text, camel, true, state, spans, mode);
	}
	if (state.exhausted) return [{ start: 0, end: text.length }];
	spans.sort((left, right) => left.start - right.start || right.end - left.end);
	const merged: PrivateKeySpan[] = [];
	for (const span of spans) {
		const last = merged[merged.length - 1];
		if (last !== undefined && span.start < last.end) {
			if (span.end > last.end) merged[merged.length - 1] = { start: last.start, end: span.end };
			continue;
		}
		merged.push(span);
	}
	return merged;
}

function containerAssignmentPatterns(rules: CredentialRedactionRules): { assignment: RegExp; camel: RegExp } {
	return {
		assignment: new RegExp(String.raw`${rules.assignmentPrefix}(?=[\[{])`, "gi"),
		camel: new RegExp(String.raw`${rules.camelAssignmentPrefix}(?=[\[{])`, "g"),
	};
}

function redactCredentialContainersWithPattern(
	text: string,
	assignment: RegExp,
	bounded: boolean,
	state: ContainerScanState,
): string {
	const spans: PrivateKeySpan[] = [];
	collectCredentialContainerSpans(text, assignment, bounded, state, spans);
	return applyContainerSpans(text, spans);
}

/**
 * Collect the value range of every credential container in one forward pass, without mutating the
 * text. `maskedUntil` mirrors the replacement cursor: a match that starts inside a container already
 * found is part of that container and is not scanned again.
 */
function collectCredentialContainerSpans(
	text: string,
	assignment: RegExp,
	bounded: boolean,
	state: ContainerScanState,
	spans: PrivateKeySpan[],
	mode: "current" | "historical" = bounded ? "current" : "historical",
): void {
	const budget = createContainerScanBudget(text.length, bounded);
	const lineScan = createLineEndScan();
	const scanCache = createContainerScanCache();
	let maskedUntil = 0;
	for (let match = assignment.exec(text); match !== null; match = assignment.exec(text)) {
		const containerStart = assignment.lastIndex;
		if (containerStart < maskedUntil) continue;
		const suffixLength = text.length - containerStart;
		if (budget.remaining < suffixLength) {
			// The remaining lookahead cannot prove where this container ends, and a partial scan
			// could leave a later closed container's contents behind.
			state.exhausted = true;
			return;
		}
		const scan = findCredentialContainerEnd(
			text,
			containerStart,
			suffixLength,
			lineScan,
			mode,
			-1,
			false,
			-1,
			scanCache,
		);
		budget.remaining -= scan.scanned;
		const containerEnd = scan.value;
		// `[REDACTED_TOKEN]` from an earlier pass is bracketed but is a placeholder, not a
		// container — only when a field boundary follows, so nothing can trail it unscrubbed.
		const container = text.slice(containerStart, containerEnd);
		if (container.endsWith("]") && REDACTION_PLACEHOLDER_PATTERN.test(container)) {
			if (REDACTION_PLACEHOLDER_BOUNDARY_PATTERN.test(text.slice(containerEnd))) {
				assignment.lastIndex = containerEnd;
				continue;
			}
			// A placeholder followed immediately by more value text is only the first fragment of
			// the assigned value. Mask the whole value up to the same delimiter the unquoted rule
			// uses, so the fragment after `]` cannot survive the one application pass.
			let end = containerEnd;
			while (end < text.length && !UNQUOTED_VALUE_DELIMITER_PATTERN.test(text[end])) end++;
			spans.push({ start: containerStart, end });
			maskedUntil = end;
			assignment.lastIndex = end;
			continue;
		}
		spans.push({ start: containerStart, end: containerEnd });
		maskedUntil = containerEnd;
		assignment.lastIndex = containerEnd;
	}
}

/** Replace each credential-container range with the container marker. */
function applyContainerSpans(text: string, spans: readonly PrivateKeySpan[]): string {
	if (spans.length === 0) return text;
	const parts: string[] = [];
	let cursor = 0;
	for (const span of spans) {
		parts.push(text.slice(cursor, span.start), "«redacted»");
		cursor = span.end;
	}
	parts.push(text.slice(cursor));
	return parts.join("");
}

/** Whether a container pass gave up and masked a suffix it could not delimit. */
interface ContainerScanState {
	exhausted: boolean;
}

/** Per-redactor caches shared by every container scan of the same text. */
interface ContainerScanCache {
	standaloneClosers: Map<string, number[]>;
	lineStarts?: number[];
	lineEnds?: number[];
	lineLastClosing: Map<string, number>;
	/** Unescaped apostrophes that can close an elision pairing in the untruncated text. */
	closingSingleQuotes?: number[];
	/** Unescaped container bracket positions in the scanned text. */
	containerBrackets?: { openers: number[]; closers: Map<string, number[]> };
}

function createContainerScanCache(): ContainerScanCache {
	return {
		standaloneClosers: new Map<string, number[]>(),
		lineLastClosing: new Map<string, number>(),
	};
}

type EscapedQuoteDelimiter = { delimiter: "'" | '"' | "`"; backslashCount: number };

interface BoundedScan<T> {
	readonly value: T;
	/** Characters this call examined; charged against the caller's scan budget. */
	readonly scanned: number;
}

/** One terminator's cached search state, advanced forward within a pass. */
interface TerminatorSearch {
	/** Next occurrence found by the last search, or -1 for none at or after `searchedFrom`. */
	next: number;
	/** Position the last search started from, or -1 before the first search. */
	searchedFrom: number;
}

/**
 * Forward-only line-end lookup shared by one container pass.
 * Each terminator search resumes where the previous one stopped, so every character is
 * examined at most once per pass no matter how many containers ask for their line.
 */
interface LineEndScan {
	readonly lineFeed: TerminatorSearch;
	readonly carriageReturn: TerminatorSearch;
	/** Position the next lookup starts from. */
	from: number;
	/** Line end found for the last request, or -1 before the first request. */
	end: number;
}

function createLineEndScan(): LineEndScan {
	return {
		lineFeed: { next: -1, searchedFrom: -1 },
		carriageReturn: { next: -1, searchedFrom: -1 },
		from: 0,
		end: -1,
	};
}

function nextTerminator(text: string, terminator: string, search: TerminatorSearch, from: number): number {
	if (search.searchedFrom >= 0) {
		if (search.next >= from) return search.next;
		if (search.next < 0) return -1;
	}
	search.searchedFrom = from;
	search.next = text.indexOf(terminator, from);
	return search.next;
}

function currentLineEnd(text: string, start: number, scan: LineEndScan): number {
	if (scan.end >= start) return scan.end;
	const from = Math.max(scan.from, start);
	// Both terminators count, as they always have.
	const lineFeed = nextTerminator(text, "\n", scan.lineFeed, from);
	const carriageReturn = nextTerminator(text, "\r", scan.carriageReturn, from);
	const terminator =
		lineFeed < 0 ? carriageReturn : carriageReturn < 0 ? lineFeed : Math.min(lineFeed, carriageReturn);
	scan.end = terminator >= 0 ? terminator : text.length;
	scan.from = scan.end + 1;
	return scan.end;
}

/**
 * End of the container that opens at `start`.
 * The scan never looks past `start + lookahead`; a container that has not closed
 * there ends at its line, which is also where an unterminated container ends.
 */
function findCredentialContainerEnd(
	text: string,
	start: number,
	lookahead: number,
	lineScan: LineEndScan,
	mode: "current" | "folded" | "historical" = "current",
	lastApostrophe = -1,
	elisions = false,
	lastCloser = -1,
	sharedScanCache?: ContainerScanCache,
	declinedQuotes?: Set<number>,
): BoundedScan<number> {
	const limit = Math.min(text.length, start + lookahead);
	// An unterminated container always consumes at least its opening character so the
	// caller's scan position strictly advances.
	// Folded values span physical lines. Searching for a missing CR from each
	// independent header would repeatedly scan the remaining document.
	const unclosedEnd =
		mode === "folded" ? limit + 1 : Math.max(Math.min(currentLineEnd(text, start, lineScan), limit), start + 1);
	// Folded input may mix raw and serialized literals. Track each opening delimiter
	// independently rather than inferring a serialization layer for the whole value.
	const delimiterScan = mode === "folded" ? undefined : findEscapedQuoteDelimiter(text, start, limit);
	const escapedQuoteDelimiter = delimiterScan?.value;
	const preScanned = delimiterScan?.scanned ?? 0;
	let quoteEscapeDepth = 0;
	let lastContraction = -1;
	// A word-internal apostrophe may turn out to be prose. Preserve any nesting
	// after it, but never let an ambiguous closer end its enclosing container.
	let ambiguousDepth = 0;
	const closing = [text[start] === "[" ? "]" : "}"];
	let quote: "'" | '"' | "`" | undefined;
	const scanCache = sharedScanCache ?? createContainerScanCache();
	const lineBoundsFor = (index: number): { start: number; end: number; lineIndex: number } => {
		if (scanCache.lineStarts === undefined || scanCache.lineEnds === undefined) {
			const starts: number[] = [0];
			const ends: number[] = [];
			let position = 0;
			while (position <= text.length) {
				const newline = text.indexOf("\n", position);
				if (newline < 0) {
					ends.push(text.length);
					break;
				}
				ends.push(newline);
				starts.push(newline + 1);
				position = newline + 1;
			}
			scanCache.lineStarts = starts;
			scanCache.lineEnds = ends;
		}
		const starts = scanCache.lineStarts;
		const ends = scanCache.lineEnds;
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (starts[middle] <= index) low = middle;
			else high = middle - 1;
		}
		return { start: starts[low], end: ends[low], lineIndex: low };
	};
	const apostropheOpensAggressiveFoldedValue = (index: number, closingChar: string): boolean => {
		const bounds = lineBoundsFor(index);
		const currentEnd = Math.min(bounds.end, limit);
		const lastClosingKey = `${bounds.lineIndex}:${closingChar}`;
		let lastClosing = scanCache.lineLastClosing.get(lastClosingKey);
		if (lastClosing === undefined) {
			const lineLast = text.slice(bounds.start, bounds.end).lastIndexOf(closingChar);
			lastClosing = lineLast < 0 ? -1 : bounds.start + lineLast;
			scanCache.lineLastClosing.set(lastClosingKey, lastClosing);
		}
		if (lastClosing >= index && lastClosing < limit) return true;
		let starts = scanCache.standaloneClosers.get(closingChar);
		if (starts === undefined) {
			starts = standaloneCloserLineStarts(text, closingChar, text.length);
			scanCache.standaloneClosers.set(closingChar, starts);
		}
		let low = 0;
		let high = starts.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (starts[middle] <= currentEnd) low = middle + 1;
			else high = middle;
		}
		const afterCurrent = low;
		low = 0;
		high = starts.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (starts[middle] < limit) low = middle + 1;
			else high = middle;
		}
		return low - afterCurrent >= 2;
	};
	for (let index = start + 1; index < limit; index++) {
		const character = text[index] ?? "";
		if (character === "\\") {
			let backslashEnd = index;
			while (backslashEnd + 1 < limit && text[backslashEnd + 1] === "\\") backslashEnd++;
			const backslashCount = backslashEnd - index + 1;
			const nextCharacter = text[backslashEnd + 1];
			if (
				mode === "folded" &&
				backslashCount % 2 === 1 &&
				(nextCharacter === '"' || nextCharacter === "'" || nextCharacter === "`")
			) {
				if (quote === undefined || (ambiguousDepth > 0 && startsFoldedLiteral(text, index))) {
					const delimiter = backslashEnd + 1;
					if (
						nextCharacter === "'" &&
						isFoldedContraction(text, start, index, lastContraction, lastApostrophe, lastCloser, delimiter)
					) {
						lastContraction = delimiter;
					} else {
						quote = nextCharacter;
						ambiguousDepth =
							quote === "'" &&
							(isWordApostrophe(text, index, delimiter) ||
								(elisions && ambiguousDepth > 0 && followsFoldedWord(text, index)))
								? closing.length
								: 0;
						quoteEscapeDepth = backslashCount;
					}
				} else if (
					quote === nextCharacter &&
					quoteEscapeDepth === backslashCount &&
					!(ambiguousDepth > 0 && isWordApostrophe(text, index, backslashEnd + 1))
				) {
					quote = undefined;
					ambiguousDepth = 0;
					quoteEscapeDepth = 0;
				}
				index = backslashEnd + 1;
				continue;
			}
			// The opening escape run identifies this serialization layer; matching runs delimit strings.
			if (
				escapedQuoteDelimiter !== undefined &&
				nextCharacter === escapedQuoteDelimiter.delimiter &&
				backslashCount === escapedQuoteDelimiter.backslashCount
			) {
				if (quote === undefined) quote = escapedQuoteDelimiter.delimiter;
				else if (quote === escapedQuoteDelimiter.delimiter) quote = undefined;
				index = backslashEnd + 1;
				continue;
			}
			index = nextCharacter !== undefined && backslashCount % 2 === 1 ? backslashEnd + 1 : backslashEnd;
			continue;
		}
		if (
			ambiguousDepth > 0 &&
			(character === "'" || character === '"' || character === "`") &&
			startsFoldedLiteral(text, index)
		) {
			quote = character;
			quoteEscapeDepth = 0;
			// A bare apostrophe after ambiguous prose can still be an elision.
			// Protect this depth until a definite literal takes over or closes.
			ambiguousDepth =
				(elisions && character === "'" && followsFoldedWord(text, index)) ||
				(character === "'" && isAfterPossessive(text, index, start))
					? closing.length
					: 0;
			continue;
		}
		if (!quote || ambiguousDepth > 0) {
			if (character === "[") closing.push("]");
			else if (character === "{") closing.push("}");
			else if (closing.length > ambiguousDepth && character === closing[closing.length - 1]) {
				closing.pop();
				if (closing.length === 0) {
					return { value: index + 1, scanned: preScanned + (index + 1 - start) };
				}
			}
		}
		if (quote) {
			if (
				character === quote &&
				quoteEscapeDepth === 0 &&
				!(ambiguousDepth > 0 && isWordApostrophe(text, index, index))
			) {
				quote = undefined;
				ambiguousDepth = 0;
			}
			continue;
		}
		if (
			mode === "folded" &&
			character === "'" &&
			isFoldedContraction(text, start, index, lastContraction, lastApostrophe, lastCloser)
		) {
			lastContraction = index;
			continue;
		}
		if (
			(character === '"' || character === "'" || character === "`") &&
			(mode !== "current" ||
				opensQuotedValue(text, index, start) ||
				isAfterPossessive(text, index, start) ||
				/(?:^|\W)(?:rb|br|b)$/i.test(text.slice(Math.max(start, index - 3), index)))
		) {
			const literalPrefix = hasLiteralPrefix(text, index);
			// Classify the full preceding code point so a supplementary-plane letter counts as a word character.
			const precededByWord = index > start && /[\p{L}\p{N}_]$/u.test(text.slice(Math.max(start, index - 2), index));
			let allowOpen = true;
			if (allowOpen && mode !== "historical" && character === "'" && !literalPrefix) {
				const closeChar = closing[closing.length - 1] ?? "";
				const possessive = isAfterPossessive(text, index, start);
				if (!possessive) {
					// The aggressive same-line/repeated-closer shortcut must not bypass ambiguity for a
					// word-internal apostrophe inside or before a nested container.
					const aggressive =
						apostropheOpensAggressiveFoldedValue(index, closeChar) &&
						!(
							precededByWord &&
							(closing.length > 1 ||
								hasNestedContainerOpenerBeforeClose(text, index, closeChar, limit, scanCache))
						);
					if (!aggressive) {
						if (precededByWord) {
							// A word-internal apostrophe is data unless its pairing closes before the container.
							allowOpen = ambiguousApostropheOpensQuote(
								text,
								index,
								closeChar,
								limit,
								escapedQuoteDelimiter,
								lineBoundsFor(index),
							);
						} else if (opensQuotedValue(text, index, start)) {
							allowOpen =
								!apostropheStartsElisionWord(text, index) ||
								pairedSingleQuoteBeforeContainerClose(text, index, limit, scanCache);
						}
					}
				}
			}
			if (!allowOpen) declinedQuotes?.add(index);
			if (allowOpen) {
				quote = character;
				ambiguousDepth =
					character === "'" &&
					((mode === "folded" && isWordApostrophe(text, index, index)) || isAfterPossessive(text, index, start))
						? closing.length
						: 0;
			}
		}
	}
	return { value: unclosedEnd, scanned: preScanned + (limit - start) };
}

function hasLiteralPrefix(text: string, index: number): boolean {
	return /\b(?:b|r|rb|br|f|fr|rf|u|ur|ru|t|rt|tr|e|n|x)$/i.test(text.slice(Math.max(0, index - 3), index));
}

/** Whether an apostrophe opens a contraction or decade word rather than a quoted scalar. */
function apostropheStartsElisionWord(text: string, index: number): boolean {
	return (
		/^(?:tis|twas|cause|cos|em|til)\b/i.test(text.slice(index + 1, index + 7)) ||
		/^\d{2}s\b/i.test(text.slice(index + 1, index + 4))
	);
}

// A word-internal apostrophe or possessive before prose is ambiguous. A later
// literal must open its own quote instead of closing the possessive.
function isWordApostrophe(text: string, index: number, apostrophe: number): boolean {
	if (/\p{L}s$/iu.test(text.slice(Math.max(0, index - 3), index))) {
		let next = apostrophe + 1;
		while (text[next] === " " || text[next] === "\t") next++;
		if (next > apostrophe + 1 && /^[\p{L}'"`]/u.test(text.slice(next, next + 1))) return true;
	}
	return (
		/\p{L}$/u.test(text.slice(Math.max(0, index - 2), index)) &&
		/^\p{L}/u.test(text.slice(apostrophe + 1, apostrophe + 3)) &&
		!hasLiteralPrefix(text, index)
	);
}

/** A quote after a possessive (`users' 'alpha`) opens its own literal. */
function isAfterPossessive(text: string, index: number, start: number): boolean {
	let previous = index - 1;
	while (previous >= start && (text[previous] === " " || text[previous] === "\t")) previous--;
	if (previous < start || text[previous] !== "'") return false;
	return /\p{L}s$/iu.test(text.slice(Math.max(start, previous - 3), previous));
}

function followsFoldedWord(text: string, index: number): boolean {
	let end = index;
	while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
	return end < index && /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, end - 2), end));
}

// A new token after ambiguous prose owns its own opening delimiter. In
// particular the last character of its content cannot become a prefix.
function startsFoldedLiteral(text: string, index: number): boolean {
	return hasLiteralPrefix(text, index) || !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, index - 2), index));
}

// Byte prefixes like b's and rb'd still open literals, even after a contraction.
function isFoldedContraction(
	text: string,
	start: number,
	index: number,
	lastContraction: number,
	lastApostrophe: number,
	lastCloser: number,
	apostrophe = index,
): boolean {
	const before = text.slice(Math.max(start, index - 3), index);
	const after = text.slice(apostrophe + 1, apostrophe + 7);
	// Only extend an already recognized 'd, never a closing quote followed by d.
	if (lastContraction === index - 2 && /'d$/i.test(before) && /^ve\b/i.test(after)) return true;
	// Preserve punctuation (including diff prefixes) as a word boundary, but
	// never interpret a prefix attached to a closing quote as a short word.
	if (/['"`][a-z]{1,2}$/i.test(before)) return false;
	// A possessive before a nested value must not consume that value's opener.
	const possessive = /\p{L}s$/iu.test(before);
	if (possessive) {
		let next = apostrophe + 1;
		while (text[next] === " " || text[next] === "\t") next++;
		if (text[next] === "[" || text[next] === "{") return true;
	}
	// A name or elision on the final prose line may precede a standalone closer.
	// Never infer this from a bracket attached to the word, or across a later quote.
	if (
		apostrophe === lastApostrophe &&
		(possessive || isWordApostrophe(text, index, apostrophe) || (/\s$/.test(before) && /^tis\b/i.test(after)))
	) {
		const tail = text.slice(apostrophe + 1);
		const closer = /^[\p{L} \t]*\r?\n[+-]?[ \t]*[\]}](?=[ \t]*\r?\n)/u.exec(tail);
		// A later closer could be the real end of an unterminated value.
		if (closer && apostrophe + closer[0].length === lastCloser) return true;
	}
	return isContractionApostrophe(before, after);
}

/** Whether the text around an apostrophe matches a known contraction or fixed apostrophe word. */
function isContractionApostrophe(before: string, after: string): boolean {
	if (/\bo$/i.test(before) && /^clock\b/i.test(after)) return true;
	if (/\bma$/i.test(before) && /^am\b/i.test(after)) return true;
	if (/\by$/i.test(before) && /^all\b/i.test(after)) return true;
	if (/\p{L}{3}$/u.test(before) && /^(?:s|t|d|m|re|ve|ll)\b/i.test(after)) return true;
	if (/\bi$/i.test(before) && /^(?:m|d|ve|ll)\b/i.test(after)) return true;
	if (/\bwe$/i.test(before) && /^(?:re|d|ve|ll)\b/i.test(after)) return true;
	return /\b(?:it|he)$/i.test(before) && /^(?:s|d|ll)\b/i.test(after);
}

/**
 * Whether an apostrophe continues a word instead of terminating a quote. Only recognized contractions
 * and elision words are data; other letter-followed apostrophes can close a quoted value before a
 * concatenated suffix, matching how the container scanner closes an open quote.
 */
function apostropheContinuesWordData(text: string, index: number, limit: number): boolean {
	const after = text.slice(index + 1, Math.min(limit, index + 7));
	if (/^(?:tis|twas|cause|cos|em|til)\b/i.test(after)) return true;
	if (/^\d{2}s\b/i.test(text.slice(index + 1, Math.min(limit, index + 4)))) return true;
	return isContractionApostrophe(text.slice(Math.max(0, index - 3), index), after);
}

interface EscapedQuoteStep {
	/** A serialized single-quoted delimiter closes an apostrophe pairing. */
	readonly closes: boolean;
	/** The escaped delimiter opens a serialized quoted element of this kind, when not `'`. */
	readonly serializedDelimiter?: '"' | "`";
	readonly next: number;
}

function escapedQuoteDelimiterClosesApostrophe(
	text: string,
	index: number,
	limit: number,
	escapedQuoteDelimiter: EscapedQuoteDelimiter | undefined,
): EscapedQuoteStep {
	let backslashEnd = index;
	while (backslashEnd + 1 < limit && text[backslashEnd + 1] === "\\") backslashEnd++;
	const backslashCount = backslashEnd - index + 1;
	const nextCharacter = text[backslashEnd + 1];
	if (
		escapedQuoteDelimiter !== undefined &&
		nextCharacter === escapedQuoteDelimiter.delimiter &&
		backslashCount === escapedQuoteDelimiter.backslashCount
	) {
		const delimiter = escapedQuoteDelimiter.delimiter;
		return {
			closes: delimiter === "'",
			serializedDelimiter: delimiter === "'" ? undefined : delimiter,
			next: backslashEnd + 2,
		};
	}
	return { closes: false, next: backslashEnd + (backslashCount % 2 === 1 ? 2 : 1) };
}

/**
 * End of a serialized quoted element opened by an escaped delimiter (`\\"...\\"` or ``\\`...\\```),
 * or -1 when the element is unterminated or contains an apostrophe that would close a paired
 * ambiguous apostrophe early.
 */
function serializedQuotedElementEnd(
	text: string,
	from: number,
	limit: number,
	escapedQuoteDelimiter: EscapedQuoteDelimiter,
): number {
	const { delimiter, backslashCount } = escapedQuoteDelimiter;
	let cursor = from;
	while (cursor < limit) {
		const character = text[cursor];
		if (character === "\\") {
			let backslashEnd = cursor;
			while (backslashEnd + 1 < limit && text[backslashEnd + 1] === "\\") backslashEnd++;
			const count = backslashEnd - cursor + 1;
			const nextCharacter = text[backslashEnd + 1];
			if (nextCharacter === delimiter && count === backslashCount) return backslashEnd + 2;
			cursor = nextCharacter !== undefined && count % 2 === 1 ? backslashEnd + 2 : backslashEnd + 1;
			continue;
		}
		if (character === "'") return -1;
		if (character === delimiter) return cursor + 1;
		cursor++;
	}
	return -1;
}

/**
 * A word-internal apostrophe (`O'Brien`, `users'`) is normally data, but it may also open a
 * string that ends at the closing quote right before a bracket, such as the `'}` in
 * `Note: FAKECANARY'}`. Treat it as an opening quote when the next matching apostrophe is followed
 * by the container's closing bracket, even across a standalone bracket line; a following
 * diagnostic without that paired `'}` (for example `can't load usefulDiagnostic`) does not reopen
 * the value. A bracket sharing a line with prose stays ambiguous and masks through the paired
 * quote and final closer.
 */
function ambiguousApostropheOpensQuote(
	text: string,
	index: number,
	closing: string,
	limit: number,
	escapedQuoteDelimiter: EscapedQuoteDelimiter | undefined,
	lineBounds: { start: number; end: number },
): boolean {
	const nestedClosers: string[] = [];
	let outerClosedAtStandalone = false;
	let cursor = index + 1;
	let lineStart = lineBounds.start;
	let lineEnd = Math.min(lineBounds.end, limit);
	let lineStandalone: boolean | undefined;
	while (cursor < limit) {
		while (cursor > lineEnd) {
			lineStart = lineEnd + 1;
			const newline = text.indexOf("\n", lineStart);
			lineEnd = newline < 0 || newline > limit ? limit : newline;
			lineStandalone = undefined;
		}
		const character = text[cursor];
		if (character === "\\") {
			const escaped = escapedQuoteDelimiterClosesApostrophe(text, cursor, limit, escapedQuoteDelimiter);
			if (escaped.closes) return false;
			if (escaped.serializedDelimiter !== undefined && escapedQuoteDelimiter !== undefined) {
				const elementEnd = serializedQuotedElementEnd(text, escaped.next, limit, escapedQuoteDelimiter);
				if (elementEnd < 0) return false;
				cursor = elementEnd;
				continue;
			}
			cursor = escaped.next;
			continue;
		}
		if ((character === '"' || character === "`") && opensQuotedValue(text, cursor, index)) {
			let quotedCursor = cursor + 1;
			while (quotedCursor < limit) {
				const inner = text[quotedCursor];
				if (inner === "\\") {
					const escaped = escapedQuoteDelimiterClosesApostrophe(text, quotedCursor, limit, escapedQuoteDelimiter);
					if (escaped.closes) return false;
					quotedCursor = escaped.next;
					continue;
				}
				if (inner === "'") return false;
				if (inner === character) break;
				quotedCursor++;
			}
			if (quotedCursor >= limit) return false;
			cursor = quotedCursor + 1;
			continue;
		}
		if (character === "'") {
			if (!outerClosedAtStandalone && nestedClosers.length > 0) return false;
			let after = cursor + 1;
			while (after < limit && (text[after] === " " || text[after] === "\t")) after++;
			return text[after] === closing;
		}
		if (character === "[") nestedClosers.push("]");
		else if (character === "{") nestedClosers.push("}");
		else if (character === "]" || character === "}") {
			if (nestedClosers.length > 0 && nestedClosers[nestedClosers.length - 1] === character) {
				nestedClosers.pop();
			} else if (nestedClosers.length === 0 && character === closing) {
				if (lineStandalone === undefined) {
					const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
					lineStandalone = /^[+-]?[ \t]*[\]}][ \t]*$/.test(line);
				}
				if (lineStandalone) {
					// Accept the standalone boundary only if no later matching apostrophe pairs
					// with a container closer; that pairing marks an ambiguous credential tail.
					outerClosedAtStandalone = true;
				}
			}
		}
		cursor++;
	}
	return false;
}

function firstPositionAfter(positions: readonly number[], index: number): number {
	let low = 0;
	let high = positions.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (positions[middle] > index) high = middle;
		else low = middle + 1;
	}
	return low < positions.length ? positions[low] : -1;
}

/** Unescaped container bracket positions, cached once per container pass. */
function containerBracketPositions(
	text: string,
	cache: ContainerScanCache,
): { openers: number[]; closers: Map<string, number[]> } {
	let positions = cache.containerBrackets;
	if (positions === undefined) {
		const openers: number[] = [];
		const closers = new Map<string, number[]>([
			["]", []],
			["}", []],
		]);
		for (let cursor = 0; cursor < text.length; cursor++) {
			const character = text[cursor];
			if (character === "\\") {
				cursor++;
				continue;
			}
			if (character === "[" || character === "{") openers.push(cursor);
			else if (character === "]" || character === "}") closers.get(character)?.push(cursor);
		}
		positions = { openers, closers };
		cache.containerBrackets = positions;
	}
	return positions;
}

/** Whether an unclosed nested container opens before the candidate closing bracket. */
function hasNestedContainerOpenerBeforeClose(
	text: string,
	index: number,
	closing: string,
	limit: number,
	cache: ContainerScanCache,
): boolean {
	const { openers, closers } = containerBracketPositions(text, cache);
	const opener = firstPositionAfter(openers, index);
	if (opener < 0 || opener >= limit) return false;
	const closer = firstPositionAfter(closers.get(closing) ?? [], index);
	return closer < 0 || closer >= limit || opener < closer;
}

/**
 * Unescaped apostrophes in `text` that terminate a quoted value rather than continuing a contraction
 * or elision word. Built once per container pass so repeated elision lookaheads stay logarithmic.
 */
function eligibleClosingSingleQuotes(text: string, cache: ContainerScanCache): number[] {
	let positions = cache.closingSingleQuotes;
	if (positions === undefined) {
		positions = [];
		for (let cursor = 0; cursor < text.length; cursor++) {
			const character = text[cursor];
			if (character === "\\") {
				cursor++;
				continue;
			}
			if (character === "'" && !apostropheContinuesWordData(text, cursor, text.length)) positions.push(cursor);
		}
		cache.closingSingleQuotes = positions;
	}
	return positions;
}

/**
 * Whether an elision apostrophe introducing a quoted value has a matching closing quote.
 * A contraction or elision apostrophe inside a following word is data, not that closing quote.
 * A matched quote never fails open: when no closing bracket follows it, the container is truncated
 * or multiline and stays masked through the quote and scan limit.
 */
function pairedSingleQuoteBeforeContainerClose(
	text: string,
	index: number,
	limit: number,
	cache: ContainerScanCache,
): boolean {
	const closingQuotes = eligibleClosingSingleQuotes(text, cache);
	const closingQuote = firstPositionAfter(closingQuotes, index);
	if (closingQuote >= 0 && closingQuote < limit) return true;
	// The cached list filters against the untruncated suffix. Near the scan limit the following
	// word is truncated, so recheck those positions against the bounded suffix.
	for (let cursor = Math.max(index + 1, limit - 6); cursor < limit; cursor++) {
		if (text[cursor] !== "'") continue;
		let backslashes = 0;
		for (let previous = cursor - 1; previous >= 0 && text[previous] === "\\"; previous--) backslashes++;
		if (backslashes % 2 === 1) continue;
		if (!apostropheContinuesWordData(text, cursor, limit)) return true;
	}
	return false;
}

/** Collect line starts that are a standalone closing bracket line. */
function standaloneCloserLineStarts(text: string, closing: string, limit: number): number[] {
	const starts: number[] = [];
	let position = 0;
	while (position < limit) {
		const next = text.indexOf("\n", position);
		const end = next < 0 || next > limit ? limit : next;
		const line = text.slice(position, end).replace(/\r$/, "");
		if (/^[+-]?[ \t]*([\]}])$/.test(line) && line.endsWith(closing)) starts.push(position);
		if (next < 0 || next >= limit) break;
		position = next + 1;
	}
	return starts;
}

function findEscapedQuoteDelimiter(
	text: string,
	start: number,
	limit: number,
): BoundedScan<EscapedQuoteDelimiter | undefined> {
	const closing = [text[start] === "[" ? "]" : "}"];
	for (let index = start + 1; index < limit; index++) {
		const character = text[index] ?? "";
		if (character === "\\") {
			let backslashEnd = index;
			while (backslashEnd + 1 < limit && text[backslashEnd + 1] === "\\") backslashEnd++;
			const backslashCount = backslashEnd - index + 1;
			const nextCharacter = text[backslashEnd + 1];
			if ((nextCharacter === '"' || nextCharacter === "'" || nextCharacter === "`") && backslashCount % 2 === 1) {
				return { value: { delimiter: nextCharacter, backslashCount }, scanned: index + 1 - start };
			}
			index = nextCharacter !== undefined && backslashCount % 2 === 1 ? backslashEnd + 1 : backslashEnd;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			return { value: undefined, scanned: index + 1 - start };
		}
		if (character === "[") closing.push("]");
		else if (character === "{") closing.push("}");
		else if (character === closing[closing.length - 1]) {
			closing.pop();
			if (closing.length === 0) return { value: undefined, scanned: index + 1 - start };
		}
	}
	return { value: undefined, scanned: limit - start };
}

/** Every placeholder `redactCrashSecrets` can emit. Used by downstream normalizers. */
export const CRASH_REDACTION_MARKERS: readonly string[] = [
	"«redacted-auth»",
	"«redacted-jwt»",
	"«redacted-api-key»",
	"«redacted-github-token»",
	"«redacted-slack-token»",
	"«redacted-npm-token»",
	"«redacted-gitlab-token»",
	"«redacted-aws-key»",
	"«redacted-private-key»",
	"«redacted-google-api-key»",
	"«redacted-url-credential»",
	"«redacted»",
];

/**
 * Line-preserving placeholder hook.
 * For multi-line matches, preserves line structure by:
 * 1. Keeping first line verbatim if it's only brackets/whitespace, else use placeholder
 * 2. For continuation lines: leading whitespace + placeholder + trailing [\ s\]\}\),;]*
 *    or keep verbatim if only brackets/whitespace/commas
 *
 * This ensures line count and structure are preserved for diff scrubbing.
 */
function linePreservingPlaceholderHook(matchedText: string, placeholder: string): string {
	const lines = matchedText.split("\n");
	if (lines.length === 1) {
		// Single line: use placeholder
		return placeholder;
	}

	// Multi-line: preserve structure
	const result: string[] = [];

	// First line: keep verbatim only if it is purely structural; any other content is
	// credential material and must be masked even when the line ends with an opening
	// bracket. Retaining arbitrary first-line bytes to preserve bracket shape leaks
	// values such as `{ note: "opaque-value", nested: {`.
	const firstLine = lines[0];
	if (/^[\s[\]{},]*$/.test(firstLine)) {
		// Only brackets/whitespace/commas: keep as-is
		result.push(firstLine);
	} else {
		// Has content: use placeholder
		result.push(placeholder);
	}

	// Continuation lines: leading whitespace + placeholder + trailing bracket/punct, or keep verbatim
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (/^[\s[\]{},;)]*$/.test(line)) {
			// Only brackets/whitespace/commas/semicolons/parens: keep as-is
			result.push(line);
		} else {
			// Extract leading whitespace and trailing punctuation
			const leadingMatch = line.match(/^(\s*)/);
			const leadingWs = leadingMatch ? leadingMatch[1] : "";

			// Extract trailing run of \s\]\}\),;
			const trailingMatch = line.match(/([\s\]}),;]*)$/);
			const trailingPunct = trailingMatch ? trailingMatch[1] : "";

			result.push(leadingWs + placeholder + trailingPunct);
		}
	}

	// Verify line count matches
	if (result.length !== lines.length) {
		throw new Error(
			`Line count mismatch in linePreservingPlaceholderHook: original ${lines.length}, result ${result.length}`,
		);
	}

	const returnValue = result.join("\n");
	return returnValue;
}

/**
 * Wrapper around replaceAll that preserves newline counts in matched text.
 * When a match containing N newlines is replaced, adds (N - replacedNewlines) extra newlines.
 * This ensures line count is preserved when redacting multi-line content.
 *
 * For multi-line matches, redacts each line in the match separately to ensure each line
 * of a multi-line credential is redacted (not just the first line + blank lines).
 */
function replacePreservingLines(
	text: string,
	pattern: RegExp,
	replacement: string | ((...args: any[]) => string),
): string {
	if (typeof replacement === "string") {
		// String replacement with capture group expansion
		return text.replace(pattern, (...args) => {
			const match = args[0];
			const originalNewlines = (match.match(/\n/g) || []).length;
			// Expand capture groups in the replacement string
			const expanded = match.replace(new RegExp(pattern.source, pattern.flags.replace(/g/g, "")), replacement);
			const replacedNewlines = (expanded.match(/\n/g) || []).length;
			const extraNewlines = "\n".repeat(Math.max(0, originalNewlines - replacedNewlines));
			return expanded + extraNewlines;
		});
	}

	// Function replacement: need to track the matched text and count its newlines
	return text.replace(pattern, (...args) => {
		const match = args[0];
		const originalNewlines = (match.match(/\n/g) || []).length;
		const replacedText = replacement(...args);
		const replacedNewlines = (replacedText.match(/\n/g) || []).length;
		const extraNewlines = "\n".repeat(Math.max(0, originalNewlines - replacedNewlines));
		return replacedText + extraNewlines;
	});
}

/**
 * Like redactCrashSecrets, but preserves line count using line-aware placeholder hooks.
 * This is essential for diff scrubbing where projections rely on exact line counts.
 *
 * Uses the same redaction rules as redactCrashSecrets, but applies a line-preserving
 * placeholder hook to multi-line credential containers.
 */
export function redactCrashSecretsPreservingLines(text: string): string {
	// Use the current rules (not V1)
	return redactCrashSecretsWithRulesPreservingLines(text, getCurrentCredentialRedactionRules());
}

/** Mask serialized auth continuations without changing the line count. */
function redactEscapedAuthorizationContinuations(text: string): string {
	const original = asOriginalText(text);
	const ranges: RedactionRange[] = [];
	let lineStart = 0;
	while (lineStart <= original.length) {
		let lineEnd = original.indexOf("\n", lineStart);
		if (lineEnd < 0) lineEnd = original.length;
		const contentEnd = lineEnd > lineStart && original[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
		collectEscapedContinuations(original.slice(lineStart, contentEnd), lineStart, "structured", ranges);
		lineStart = lineEnd + 1;
	}
	return applyRedactions(original, ranges);
}

/**
 * Internal version of redactCrashSecretsWithRules that preserves line counts.
 */
function redactCrashSecretsWithRulesPreservingLines(text: string, rules: CredentialRedactionRules): string {
	let redacted: string = redactEscapedAuthorizationContinuations(text);
	// Redact folded headers first (already works line-by-line)
	redacted = redactFoldedHeaders(redactMultilineQuotedCredentials(redacted, rules), rules);
	// Then container redaction with line-preserving hook
	redacted = redactCredentialContainersPreservingLines(redacted, rules);
	// Block scalar bodies (already works line-by-line, preserving structure)
	redacted = redactYamlBlockScalars(redacted, rules);

	// All remaining replaces use the line-preserving wrapper
	redacted = replacePreservingLines(
		redacted,
		/(?<![A-Za-z0-9_-])(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
		"«redacted-auth»",
	);
	redacted = replacePreservingLines(
		redacted,
		/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
		"«redacted-jwt»",
	);
	redacted = replacePreservingLines(redacted, /\bsk-[A-Za-z0-9_-]{8,}\b/g, "«redacted-api-key»");
	redacted = replacePreservingLines(redacted, /\bgh[opsur]_[A-Za-z0-9]{16,}\b/g, "«redacted-github-token»");
	redacted = replacePreservingLines(redacted, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "«redacted-github-token»");
	redacted = replacePreservingLines(redacted, /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "«redacted-slack-token»");
	redacted = replacePreservingLines(redacted, /\bnpm_[A-Za-z0-9]{20,}\b/g, "«redacted-npm-token»");
	redacted = replacePreservingLines(redacted, /\bglpat-[A-Za-z0-9_-]{20,}\b/g, "«redacted-gitlab-token»");
	redacted = replacePreservingLines(redacted, /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "«redacted-api-key»");
	redacted = replacePreservingLines(redacted, /\bhf_[A-Za-z0-9]{20,}\b/g, "«redacted-api-key»");
	redacted = replacePreservingLines(
		redacted,
		/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		"«redacted-private-key»",
	);
	redacted = replacePreservingLines(
		redacted,
		/(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g,
		"«redacted-google-api-key»",
	);
	redacted = replacePreservingLines(
		redacted,
		/(^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi,
		"$1$2«redacted-url-credential»@",
	);
	redacted = replacePreservingLines(redacted, /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, "«redacted-aws-key»");
	// Apply cookie pattern for both escaped newlines (from serialization) and physical newlines
	redacted = replacePreservingLines(redacted, COOKIE_VALUE_PATTERN, (_match: string, prefix: string, value: string) =>
		parseCredentialYamlBlockScalarHeader(_match) === undefined
			? `${prefix}«redacted»${cookieDiagnosticSuffix(value)}`
			: _match,
	);
	redacted = replacePreservingLines(
		redacted,
		COOKIE_VALUE_PATTERN_PHYSICAL_NEWLINE,
		(_match: string, prefix: string, value: string) =>
			parseCredentialYamlBlockScalarHeader(_match) === undefined
				? `${prefix}«redacted»${cookieDiagnosticSuffix(value)}`
				: _match,
	);
	redacted = replacePreservingLines(
		redacted,
		rules.authValuePattern,
		(_match, prefix: string) => `${prefix}«redacted»`,
	);
	redacted = replacePreservingLines(
		redacted,
		CREDENTIAL_AUTHORIZATION_VALUE_PATTERN,
		(_match: string, prefix: string) => {
			if (parseCredentialYamlBlockScalarHeader(_match) !== undefined) return _match;
			if (isSourceLabelValue(_match, prefix)) return redactSourceLabelValue(_match, prefix);
			return `${prefix}«redacted»`;
		},
	);

	if (rules.assignmentCandidatePattern.test(redacted)) {
		redacted = replacePreservingLines(
			redacted,
			rules.escapedBacktickValuePattern,
			(_match: string, prefix: string, open: string, _value: string, close: string) =>
				`${prefix}${open}«redacted»${close}`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.evenBacktickValuePattern,
			(_match: string, prefix: string, open: string, _value: string, close: string) =>
				`${prefix}${open}«redacted»${close}`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.evenBacktickUnclosedPattern,
			(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.escapedBacktickUnclosedPattern,
			(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
		);
		redacted = replacePreservingLines(redacted, rules.valuePattern, redactCredentialValuePreservingSource);
	}
	if (rules.camelAssignmentCandidatePattern.test(redacted)) {
		redacted = replacePreservingLines(
			redacted,
			rules.camelEscapedBacktickValuePattern,
			(_match: string, prefix: string, open: string, _value: string, close: string) =>
				`${prefix}${open}«redacted»${close}`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.camelEvenBacktickValuePattern,
			(_match: string, prefix: string, open: string, _value: string, close: string) =>
				`${prefix}${open}«redacted»${close}`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.camelEvenBacktickUnclosedPattern,
			(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
		);
		redacted = replacePreservingLines(
			redacted,
			rules.camelEscapedBacktickUnclosedPattern,
			(_match: string, prefix: string, open: string) => `${prefix}${open}«redacted»`,
		);
		redacted = replacePreservingLines(redacted, rules.camelValuePattern, redactCredentialValuePreservingSource);
	}
	redacted = replacePreservingLines(
		redacted,
		/(?<![A-Za-z0-9_])(["']?session(?:id|[_-]id)["']?\s*[=:]\s*["']?)[^\s"',;}\]]{8,}/gi,
		"$1«redacted»",
	);
	redacted = replacePreservingLines(
		redacted,
		/(?<![A-Za-z0-9_%])(session(?:id|[_-]id)%3[Dd])[A-Za-z0-9._~%-]{8,}/gi,
		"$1«redacted»",
	);
	redacted = replacePreservingLines(
		redacted,
		/(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]{0,39}[/+])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g,
		"«redacted-aws-key»",
	);
	return redacted;
}

function redactCredentialContainersPreservingLines(text: string, rules: CredentialRedactionRules): string {
	const spans = findCredentialContainerSpansIn(text, rules);
	if (spans.length === 0) return text;
	const parts: string[] = [];
	let cursor = 0;
	for (const span of spans) {
		parts.push(
			text.slice(cursor, span.start),
			linePreservingPlaceholderHook(text.slice(span.start, span.end), "«redacted»"),
		);
		cursor = span.end;
	}
	parts.push(text.slice(cursor));
	return parts.join("");
}

/**
 * Redact indented continuation lines following credential headers.
 * Handles folded headers like:
 *   Authorization: Bearer
 *     token-value-here
 *   next-line
 *
 * Headers that end with a credential keyword followed by optional whitespace
 * but no value should have their indented continuation lines redacted.
 */
function redactFoldedHeaders(text: string, rules: CredentialRedactionRules): string {
	const ranges: RedactionRange[] = [];
	collectFoldedHeaderRanges(text, rules, ranges);
	return applyRedactions(asOriginalText(text), ranges);
}
