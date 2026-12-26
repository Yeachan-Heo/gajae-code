/**
 * Best-effort credential scrubbing for durable crash records.
 *
 * This is a *persistence-time* scrub: it keeps obvious credential shapes out of
 * a file GJC keeps indefinitely. It is explicitly NOT a privacy guarantee and
 * must never be treated as one for data that leaves the machine — outbound
 * text goes through `sanitizeExternalCrashV1` instead.
 */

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
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const GOOGLE_API_KEY_PATTERN = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g;
const URL_CREDENTIAL_PATTERN = /(^|[^A-Za-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi;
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
	readonly authValuePattern: RegExp;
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
		assignmentCandidatePattern: new RegExp(String.raw`(?:${keyLabels})(?:\\*["'\x60]?\s*[=:]\s*)`, "i"),
		containerCandidatePattern: new RegExp(String.raw`(?:${keyLabels})(?:\\*["'\x60]?\s*[=:]\s*[\[{])`, "i"),
		containerAssignmentPattern: new RegExp(String.raw`${assignmentPrefix}(?=[\[{])`, "gi"),
		camelContainerAssignmentPattern: new RegExp(String.raw`${camelAssignmentPrefix}(?=[\[{])`, "g"),
		camelAssignmentCandidatePattern: new RegExp(
			String.raw`(?:${CREDENTIAL_CAMEL_COMPOUND_SUFFIXES}|${camelSimpleSuffixes})(?:\\*["'\x60]?\s*[=:]\s*)`,
		),
		authValuePattern: new RegExp(
			String.raw`${assignmentPrefix}(?:Bearer|Basic|Token)\s+${unquotedValuePatternBody}`,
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

function redactYamlBlockScalars(text: string, rules: CredentialRedactionRules): string {
	const output: string[] = [];
	let copiedUntil = 0;
	let lineStart = 0;

	while (lineStart < text.length) {
		const { contentEnd, nextLineStart } = lineBounds(text, lineStart);
		const header = parseCredentialYamlBlockScalarHeader(text.slice(lineStart, contentEnd), rules);
		if (header === undefined) {
			lineStart = nextLineStart;
			continue;
		}

		output.push(text.slice(copiedUntil, nextLineStart));
		let bodyLineStart = nextLineStart;
		let copiedBodyUntil = bodyLineStart;
		while (bodyLineStart < text.length) {
			const bodyLine = lineBounds(text, bodyLineStart);
			let indentation = 0;
			while (
				bodyLineStart + indentation < bodyLine.contentEnd &&
				(text[bodyLineStart + indentation] === " " || text[bodyLineStart + indentation] === "\t")
			) {
				indentation++;
			}

			if (bodyLineStart + indentation === bodyLine.contentEnd) {
				bodyLineStart = bodyLine.nextLineStart;
				continue;
			}
			if (indentation <= header.indentation) break;

			output.push(text.slice(copiedBodyUntil, bodyLineStart));
			let bodyTextEnd = bodyLine.contentEnd;
			while (
				bodyTextEnd > bodyLineStart + indentation &&
				(text[bodyTextEnd - 1] === " " || text[bodyTextEnd - 1] === "\t")
			) {
				bodyTextEnd--;
			}
			output.push(
				text.slice(bodyLineStart, bodyLineStart + indentation),
				"«redacted»",
				text.slice(bodyTextEnd, bodyLine.nextLineStart),
			);
			copiedBodyUntil = bodyLine.nextLineStart;
			bodyLineStart = bodyLine.nextLineStart;
		}

		output.push(text.slice(copiedBodyUntil, bodyLineStart));
		copiedUntil = bodyLineStart;
		lineStart = bodyLineStart;
	}

	return copiedUntil === 0 ? text : output.join("") + text.slice(copiedUntil);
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

/**
 * Scrub credential material from crash text before it is persisted.
 * Covers bearer/basic-style headers, key=value or JSON key forms of common
 * credential names, and well-known vendor token shapes. Normal messages and
 * stack frames are untouched; matches are replaced in place so surrounding
 * diagnostic context survives.
 */
export function redactCrashSecrets(text: string): string {
	return redactCrashSecretsWithRules(text, getCurrentCredentialRedactionRules());
}

/** Historical redaction rules used only to validate v1 crash fingerprints. */
export function redactCrashSecretsV1(text: string): string {
	return redactCrashSecretsWithRules(text, getV1CredentialRedactionRules());
}

function redactCrashSecretsWithRules(text: string, rules: CredentialRedactionRules): string {
	// Every rule requires at least 4 characters (shortest: `pw:x` / `pw:[`).
	if (text.length < 4) return text;
	const hasColon = text.indexOf(":") !== -1;
	const hasKeyValueSeparator = hasColon || text.indexOf("=") !== -1;
	// Every rule that can match without `:` or `=` requires at least 11 characters (`sk-` + 8).
	if (!hasKeyValueSeparator && text.length < 11) return text;

	const hasCredentialKeyWord = hasKeyValueSeparator && CREDENTIAL_KEY_WORD_PATTERN.test(text);
	let redacted =
		hasCredentialKeyWord && (text.indexOf("[") !== -1 || text.indexOf("{") !== -1)
			? redactCredentialContainers(text, rules)
			: text;
	// Block scalar bodies span lines and must be masked before line-bounded rules handle the header.
	if (
		hasCredentialKeyWord &&
		hasColon &&
		redacted.length >= 7 &&
		redacted.indexOf("\n") !== -1 &&
		(redacted.indexOf("|") !== -1 || redacted.indexOf(">") !== -1)
	) {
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
	if (redacted.length >= 52 && redacted.indexOf("-----BEGIN ") !== -1) {
		redacted = redacted.replace(PEM_PRIVATE_KEY_PATTERN, "«redacted-private-key»");
	}
	// Google API keys are a fixed 39-character shape that carries no label of its
	// own, so the labeled-value rule below never sees one.
	if (redacted.length >= 39 && redacted.indexOf("AIza") !== -1) {
		redacted = redacted.replace(GOOGLE_API_KEY_PATTERN, "«redacted-google-api-key»");
	}
	// Basic-auth credentials embedded in a URL. Scheme and host stay readable
	// because they are the diagnostic value; only the userinfo is dropped. The
	// boundary is consumed so the unbounded scheme scan starts only at the start
	// of a scheme-character run, avoiding quadratic retries while accepting long
	// standards-compliant schemes. The greedy authority scan consumes raw `@`
	// characters in userinfo through its delimiter.
	if (hasColon && redacted.indexOf("@") !== -1 && redacted.indexOf("://") !== -1) {
		redacted = redacted.replace(URL_CREDENTIAL_PATTERN, "$1$2«redacted-url-credential»@");
	}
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

/** Scan credential values independently in each projected side before line-bounded rules. */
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
	return end > start && (end >= text.length || text[end] === "\n" || text[end] === "\r");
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

function redactMultilineQuotedCredentials(text: string, rules: CredentialRedactionRules): string {
	const assignmentPrefixes = [
		new RegExp(`^\\s*${rules.assignmentPrefix}`, "i"),
		new RegExp(`^\\s*${rules.camelAssignmentPrefix}`),
	];
	const credentialAssignmentLinePatterns = [
		new RegExp(`^\\s*${rules.assignmentPrefix}(["'\x60])`, "i"),
		new RegExp(`^\\s*${rules.camelAssignmentPrefix}(["'\x60])`),
	];
	for (const prefix of [rules.assignmentPrefix, rules.camelAssignmentPrefix]) {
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
				CREDENTIAL_VALUE_QUOTED_BOUNDARY_PATTERN.test(text.slice(candidate + 1, candidate + 3))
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
		let output = "";
		let copied = 0;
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
					output += text.slice(copied, start) + redactMultilineQuotedValueLines(value);
					copied = end;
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
					output += text.slice(copied, start) + redactMultilineQuotedValueLines(value);
					copied = sameLineClose;
				}
				pattern.lastIndex = Math.min(sameLineClose + 1, text.length);
				continue;
			}
			const closingLine = findNextClosingLine(startLine + 1, quote);
			if (closingLine !== -1) {
				const end = closingPositionOnLine(closingLine, quote);
				const value = text.slice(start, end);
				if (value.includes("\n") || value.includes(quote)) {
					output += text.slice(copied, start) + redactMultilineQuotedValueLines(value);
					copied = end;
				}
				pattern.lastIndex = Math.min(end + 1, text.length);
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
			output += text.slice(copied, start) + redactMultilineQuotedValueLines(text.slice(start, end));
			copied = end;
			pattern.lastIndex = end;
		}
		if (copied > 0) text = output + text.slice(copied);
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

function redactCredentialContainers(
	text: string,
	rules: CredentialRedactionRules,
	placeholderHook: PlaceholderHook = defaultPlaceholderHook,
): string {
	if (!rules.containerCandidatePattern.test(text)) return text;
	return redactCredentialContainersWithPattern(
		redactCredentialContainersWithPattern(text, rules.containerAssignmentPattern, placeholderHook),
		rules.camelContainerAssignmentPattern,
		placeholderHook,
	);
}

function redactCredentialContainersWithPattern(
	text: string,
	assignment: RegExp,
	placeholderHook: PlaceholderHook = defaultPlaceholderHook,
): string {
	let output = "";
	let copiedUntil = 0;
	assignment.lastIndex = 0;
	try {
		for (let match = assignment.exec(text); match !== null; match = assignment.exec(text)) {
			const containerStart = assignment.lastIndex;
			if (containerStart < copiedUntil) continue;
			const containerEnd = findCredentialContainerEnd(text, containerStart);
			// `[REDACTED_TOKEN]` from an earlier pass is bracketed but is a placeholder, not a
			// container — only when a field boundary follows, so nothing can trail it unscrubbed.
			const container = text.slice(containerStart, containerEnd);
			if (
				container.endsWith("]") &&
				REDACTION_PLACEHOLDER_PATTERN.test(container) &&
				REDACTION_PLACEHOLDER_BOUNDARY_PATTERN.test(text.slice(containerEnd))
			) {
				assignment.lastIndex = containerEnd;
				continue;
			}
			output += `${text.slice(copiedUntil, containerStart)}${placeholderHook(container, "«redacted»")}`;
			copiedUntil = containerEnd;
			assignment.lastIndex = containerEnd;
		}
		return copiedUntil === 0 ? text : output + text.slice(copiedUntil);
	} finally {
		assignment.lastIndex = 0;
	}
}

type EscapedQuoteDelimiter = { delimiter: "'" | '"' | "`"; backslashCount: number };

function findCredentialContainerEnd(text: string, start: number, unclosedFallback?: number): number {
	const closing = [text[start] === "[" ? "]" : "}"];
	const escapedQuoteDelimiter = findEscapedQuoteDelimiter(text, start);
	const lineFeedIndex = text.indexOf("\n", start);
	const carriageReturnIndex = text.indexOf("\r", start);
	const unclosedEnd =
		lineFeedIndex < 0
			? carriageReturnIndex < 0
				? text.length
				: carriageReturnIndex
			: carriageReturnIndex < 0
				? lineFeedIndex
				: Math.min(lineFeedIndex, carriageReturnIndex);
	let quote: "'" | '"' | "`" | undefined;
	for (let index = start + 1; index < text.length; index++) {
		const character = text[index] ?? "";
		if (character === "\\") {
			let backslashEnd = index;
			while (text[backslashEnd + 1] === "\\") backslashEnd++;
			const backslashCount = backslashEnd - index + 1;
			const nextCharacter = text[backslashEnd + 1];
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
		if (quote) {
			if (character === quote) quote = undefined;
			continue;
		}
		// Recognize common prose contractions only in folded values. Require
		// a word before the suffix, leaving b'...', rb'...' and unterminated
		// quoted literals protected regardless of punctuation on later lines.
		if (unclosedFallback !== undefined && character === "'") {
			const before = text.slice(Math.max(start, index - 3), index);
			const after = text.slice(index + 1, index + 4);
			if (/\p{L}{3}$/u.test(before) && /^(?:s|t|d|m|re|ve|ll)\b/i.test(after)) continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			quote = character;
			continue;
		}
		if (character === "[") closing.push("]");
		else if (character === "{") closing.push("}");
		else if (character === closing[closing.length - 1]) {
			closing.pop();
			if (closing.length === 0) return index + 1;
		}
	}
	return unclosedFallback ?? unclosedEnd;
}

function findEscapedQuoteDelimiter(text: string, start: number): EscapedQuoteDelimiter | undefined {
	const closing = [text[start] === "[" ? "]" : "}"];
	for (let index = start + 1; index < text.length; index++) {
		const character = text[index] ?? "";
		if (character === "\\") {
			let backslashEnd = index;
			while (text[backslashEnd + 1] === "\\") backslashEnd++;
			const backslashCount = backslashEnd - index + 1;
			const nextCharacter = text[backslashEnd + 1];
			if ((nextCharacter === '"' || nextCharacter === "'" || nextCharacter === "`") && backslashCount % 2 === 1) {
				return { delimiter: nextCharacter, backslashCount };
			}
			index = nextCharacter !== undefined && backslashCount % 2 === 1 ? backslashEnd + 1 : backslashEnd;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") return undefined;
		if (character === "[") closing.push("]");
		else if (character === "{") closing.push("}");
		else if (character === closing[closing.length - 1]) {
			closing.pop();
			if (closing.length === 0) return undefined;
		}
	}
	return undefined;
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
 * Hook for handling placeholder generation with awareness of multi-line content.
 * Returns the placeholder for matched text, potentially with line structure preservation.
 */
type PlaceholderHook = (matchedText: string, placeholder: string) => string;

/**
 * Default placeholder hook: returns the placeholder unchanged (byte-identical for single-line).
 */
function defaultPlaceholderHook(_matchedText: string, placeholder: string): string {
	return placeholder;
}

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

/**
 * Internal version of redactCrashSecretsWithRules that preserves line counts.
 */
function redactCrashSecretsWithRulesPreservingLines(text: string, rules: CredentialRedactionRules): string {
	// Redact folded headers first (already works line-by-line)
	let redacted = redactFoldedHeaders(redactMultilineQuotedCredentials(text, rules), rules);
	// Then container redaction with line-preserving hook
	redacted = redactCredentialContainers(redacted, rules, linePreservingPlaceholderHook);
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
	const isEmptyAssignment = (header: string): boolean => {
		if (!header.endsWith("=") && !header.endsWith(":")) return false;
		const assignment = header.replace(/^[+-]?[ \t]*/, "");
		return (
			/^(?:set-)?cookies?[ \t]*[=:]$/i.test(assignment) ||
			rules.emptyAssignment.test(assignment) ||
			rules.emptyCamelAssignment.test(assignment)
		);
	};
	const output: string[] = [];
	const lines = text.split("\n");
	let offsetLine = 0;
	let lineOffset = 0;
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		// Trim once and inspect the terminal delimiter: overlapping whitespace
		// regex groups backtrack quadratically on `x: <many spaces> z`.
		const headerLine = line.trimEnd();
		if (headerLine.endsWith(":") || headerLine.endsWith("=")) {
			const trimmedHeader = headerLine.slice(/^[+-]/.test(headerLine) ? 1 : 0, -1).trim();
			const cookie = /cookies?$/i.test(trimmedHeader);

			// Check if header content ends with a credential keyword
			if (
				cookie ||
				isEmptyAssignment(headerLine) ||
				(headerLine.endsWith(":") &&
					(isCredentialKeyWithRules(trimmedHeader, rules) ||
						/(?:auth|authorization|cookie|token|password|secret)(?:\s+(?:Bearer|Basic|Token))?$/i.test(
							trimmedHeader,
						)))
			) {
				// This is a credential header with no value on the same line
				// Emit the header line as-is
				output.push(line);
				i += 1;

				// Redact all following indented lines until we hit a non-indented line
				let sourceLabel = false;
				let awaitingCookie = cookie;
				while (i < lines.length) {
					const continuationLine = lines[i];
					if (awaitingCookie && /^[+-]?\s*$/.test(continuationLine)) {
						output.push(continuationLine);
						i += 1;
						continue;
					}

					// Leave an empty credential assignment for its own continuation scan. Masking
					// the key as part of this value would orphan the next line of secret text.
					if (isEmptyAssignment(continuationLine.trimEnd())) break;

					// Check if this line is indented or is an opening bracket (which starts a container)
					const continuationMatch = continuationLine.match(/^([+-]?)([ \t]+)(.*)\r?$/);
					if (continuationMatch) {
						awaitingCookie = false;
						const [, diffPrefix, indent, content] = continuationMatch;
						// A JavaScript/TypeScript label is not a serialized credential header.
						// Preserve recognizable statements while retaining opaque folded values.
						if (/^authorization$/i.test(trimmedHeader) && (sourceLabel || isSourceStatement(content))) {
							sourceLabel = true;
							output.push(`${diffPrefix}${indent}${redactSourceCredentials(content)}`);
							i += 1;
							continue;
						}
						// Check if this line opens a container (bracket)
						if (content.trim() === "[" || content.trim() === "{") {
							// This line opens a container; preserve the line and redact contents
							const openBracket = content.trim()[0];
							const closeBracket = openBracket === "[" ? "]" : "}";
							// Reuse the quote-aware scanner. A diff prefix can prevent the later
							// assignment pass from seeing this container, so mask the closing row too.
							while (offsetLine < i) lineOffset += lines[offsetLine++].length + 1;
							const start = lineOffset + continuationLine.indexOf(openBracket);
							const end = findCredentialContainerEnd(text, start, text.length + 1);
							output.push(continuationLine);
							i += 1;
							let offset = lineOffset + continuationLine.length + 1;
							while (i < lines.length && offset < end) {
								const row = lines[i++];
								const prefix = /^[+-]?[ \t]*/.exec(row)?.[0] ?? "";
								const closing = end <= offset + row.length;
								const emptyClose = closing && row.slice(prefix.length).trim() === closeBracket;
								const value = emptyClose ? "" : "«redacted»";
								output.push(`${prefix}${value}${closing ? closeBracket : ""}${row.endsWith("\r") ? "\r" : ""}`);
								offset += row.length + 1;
							}
							continue;
						}

						// Not a bracket: redact the continuation line content, preserving diff prefix and indent
						if (indent.length >= 1 || !content.trim()) {
							// Any non-zero indentation or empty: redact it
							output.push(`${diffPrefix}${indent}«redacted»${continuationLine.endsWith("\r") ? "\r" : ""}`);
							i += 1;
						} else {
							// Only 1 space indentation and not empty: stop folded header processing
							break;
						}
					} else {
						// Not indented: check if it's an unindented continuation value or a new header
						const nonIndentedMatch = continuationLine.match(/^([+-]?)(.*)\r?$/);
						if (nonIndentedMatch) {
							const [, diffPrefix, content] = nonIndentedMatch;
							// Check if this looks like a header (contains ':' after some non-whitespace)
							// or if it's empty. If not, it might be a continuation value - redact it.
							const newHeader = awaitingCookie
								? /^[A-Za-z0-9][A-Za-z0-9_-]*[ \t]*:/.test(content)
								: /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\s|:)/.test(content);
							if (content.trim() && !newHeader) {
								awaitingCookie = false;
								// Looks like a continuation value, not a header: redact it
								output.push(`${diffPrefix}«redacted»${continuationLine.endsWith("\r") ? "\r" : ""}`);
								i += 1;
								continue;
							}
						}
						// Either empty, a header, or end of input: stop folded header processing
						break;
					}
				}
				continue;
			}
		}

		// Not a credential header with no value: pass through unchanged
		output.push(line);
		i += 1;
	}

	return output.join("\n");
}
