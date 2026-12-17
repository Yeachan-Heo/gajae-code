import type { ReactNode } from "react";
import { getLocale } from "./i18n";

/** ECMAScript Date range bound; values beyond it make `Intl.DateTimeFormat.format` throw. */
const MAX_DATE_MS = 8.64e15;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/u;

export interface FormattedTimestamp {
	/** Canonical UTC instant for `<time dateTime>` and copy/debugging. */
	iso: string;
	/** Locale-formatted text in the viewer's time zone. */
	label: string;
}

/**
 * Format a host timestamp: Unix milliseconds or an ISO-8601 date-time string.
 * Returns null for anything the renderer cannot vouch for (redacted text, other
 * formats, non-positive or out-of-range instants) so callers show the provided value instead.
 */
export function formatTimestamp(
	value: number | string | null | undefined,
	locale: string = getLocale(),
): FormattedTimestamp | null {
	let ms: number;
	if (typeof value === "number") ms = value;
	else if (typeof value === "string" && ISO_DATE_TIME.test(value)) ms = Date.parse(value);
	else return null;
	if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) return null;
	const date = new Date(ms);
	return {
		iso: date.toISOString(),
		label: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date),
	};
}

/** Readable `<time>` element; `fallback` renders when the value is not a recognizable timestamp. */
export function Timestamp({ value, fallback }: { value: number | string | null | undefined; fallback: ReactNode }) {
	const formatted = formatTimestamp(value);
	if (!formatted) return <>{fallback}</>;
	return (
		<time dateTime={formatted.iso} title={formatted.iso}>
			{formatted.label}
		</time>
	);
}
