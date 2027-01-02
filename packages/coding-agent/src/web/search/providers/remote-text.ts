/**
 * Helpers for text that comes back from a keyed search API: clean it, bound it,
 * and keep a reflected API key out of model-facing output.
 */
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;
/**
 * Whitespace and invisible characters that can split a reflected key. Wider than
 * `UNSAFE_TEXT_RUN`: it adds the default-ignorable marks (such as variation selectors).
 */
const KEY_SEPARATORS = "[\\s\\p{Cc}\\p{Cf}\\p{DI}]*";
const KEY_SEPARATOR_RUN = /[\s\p{Cc}\p{Cf}\p{DI}]+/gu;
const REDACTED_KEY = "[redacted]";
/** Generic suffix for error shapes that must not echo provider-supplied text. */
const GENERIC_ERROR_MESSAGE = "unexpected error response";
/** Bound decode passes used to detect percent- or JSON-encoded key reflections. */
const MAX_KEY_DECODE_DEPTH = 8;

export function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null) return null;
	return value as Record<string, unknown>;
}

/** Collapse whitespace, control, and format characters in remote text to single spaces. */
export function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(UNSAFE_TEXT_RUN, " ").trim() : "";
}

/**
 * Accept only absolute credential-free http(s) URLs without whitespace or control
 * characters, and return the parsed form, so a slashless `https:host/path` cannot
 * be read as a relative reference and embedded userinfo never reaches citations.
 */
export function usableUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || UNSAFE_URL_CHAR.test(value)) return null;
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password) return null;
	return parsed.href;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Match one UTF-8 percent-encoded byte with either hex digit case. */
function percentBytePattern(byte: number): string {
	const hex = byte.toString(16).padStart(2, "0");
	const digits = Array.from(hex, digit => (/[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit));
	return `%${digits.join("")}`;
}

/** Match one API key character either literally or percent-encoded as UTF-8 bytes. */
function encodedKeyCharPattern(char: string): string {
	const literal = escapeRegExp(char);
	const encoded = Array.from(new TextEncoder().encode(char), percentBytePattern).join("");
	const alternatives = [literal, encoded];
	if (char === " ") alternatives.push("\\+");
	return `(?:${alternatives.join("|")})`;
}

/** Match the key with each character literal or percent-encoded, and separators allowed in between. */
function encodedApiKeyPattern(apiKey: string): RegExp {
	return new RegExp(Array.from(apiKey, encodedKeyCharPattern).join(KEY_SEPARATORS), "gu");
}

/** Decode one pass of valid percent escapes without throwing on malformed input. */
function decodePercentEscapes(text: string): string {
	return text.replace(/(?:%[0-9a-fA-F]{2})+/g, sequence => {
		try {
			return decodeURIComponent(sequence);
		} catch {
			return sequence;
		}
	});
}

/** Decode one pass of valid JSON string escapes without throwing on malformed input. */
function decodeJsonEscapes(text: string): string {
	return text.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (match, hex: string, simple: string) => {
		if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
		switch (simple) {
			case "b":
				return "\b";
			case "f":
				return "\f";
			case "n":
				return "\n";
			case "r":
				return "\r";
			case "t":
				return "\t";
			case '"':
				return '"';
			case "\\":
				return "\\";
			case "/":
				return "/";
			default:
				return match;
		}
	});
}

/** True when the text, or any percent- or JSON-decoded form, contains the API key, separators ignored. */
function containsEncodedApiKey(text: string, apiKey: string): boolean {
	const key = apiKey.replace(KEY_SEPARATOR_RUN, "");
	const containsKey = (value: string) => value.replace(KEY_SEPARATOR_RUN, "").includes(key);
	let current = text;
	for (let pass = 0; pass < MAX_KEY_DECODE_DEPTH; pass++) {
		if (containsKey(current)) return true;
		const decoded = decodeJsonEscapes(decodePercentEscapes(current));
		if (decoded === current) return false;
		current = decoded;
	}
	// Fail closed if the decoding budget is exhausted with percent escapes remaining.
	return containsKey(current) || current.includes("%");
}

/**
 * Replace exact, percent-encoded, and JSON-escaped occurrences of the API key in
 * provider-controlled text, also when whitespace or invisible characters split the key.
 */
export function redactApiKey(text: string, apiKey: string): string {
	let redacted = text.split(apiKey).join(REDACTED_KEY);
	redacted = redacted.replace(encodedApiKeyPattern(apiKey), REDACTED_KEY);
	// Fail closed on deeper or partial encodings the per-character matcher misses.
	if (containsEncodedApiKey(redacted, apiKey)) return REDACTED_KEY;
	return redacted;
}

/** Read a response body as text, or return null once it passes `maxBytes`. Read errors propagate. */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
	if (!response.body) return "";
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		// Leaving the loop cancels the rest of the stream.
		if (bytes > maxBytes) return null;
		chunks.push(chunk);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

function getErrorMessage(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	if (Array.isArray(value)) {
		const messages: string[] = [];
		for (const entry of value) {
			const message = getErrorMessage(entry);
			if (message) messages.push(message);
		}
		return messages.length > 0 ? messages.join("; ") : null;
	}

	const record = asRecord(value);
	if (!record) return null;

	for (const key of ["detail", "message", "error", "title", "msg"]) {
		const message = getErrorMessage(record[key]);
		if (message) return message;
	}

	return null;
}

/** Cap text at `maxChars`, cutting on code points so a surrogate pair is never split. */
export function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const chars = Array.from(text);
	return chars.length <= maxChars ? text : `${chars.slice(0, maxChars - 1).join("")}…`;
}

/** Pick the readable part of a failed response body. The caller still redacts and bounds it. */
export function describeErrorBody(errorText: string, statusText: string): string {
	let message = errorText.trim();
	if (message.length === 0) {
		message = statusText || GENERIC_ERROR_MESSAGE;
	} else {
		let parsed: unknown;
		let isJson = true;
		try {
			parsed = JSON.parse(errorText);
		} catch {
			isJson = false;
		}
		if (isJson) {
			// Never echo an unrecognized JSON shape: escape sequences in the raw
			// body can hide a reflected credential from the redactor. Keep only a
			// parsed recognized error field, otherwise fall back to a generic status.
			message = getErrorMessage(parsed) || statusText || GENERIC_ERROR_MESSAGE;
		}
	}
	return message;
}
