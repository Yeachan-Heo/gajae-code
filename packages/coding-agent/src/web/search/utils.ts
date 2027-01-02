/** Calculate age in seconds from an ISO date string. Returns undefined on invalid input. */
export function dateToAgeSeconds(dateStr: string | null | undefined): number | undefined {
	if (!dateStr) return undefined;
	try {
		const date = new Date(dateStr);
		if (Number.isNaN(date.getTime())) return undefined;
		return Math.floor((Date.now() - date.getTime()) / 1000);
	} catch {
		return undefined;
	}
}

const RELATIVE_DATE = /^(\d+) (second|minute|hour|day|week|month|year)s? ago$/;

const UNIT_SECONDS: Record<string, number> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_592_000,
	year: 31_536_000,
};

/** Search engine dates are either absolute ("Sep 8, 2023") or relative ("3 days ago"). */
export function toAgeSeconds(date: string): number | undefined {
	const relative = RELATIVE_DATE.exec(date);
	return relative ? Number(relative[1]) * UNIT_SECONDS[relative[2]] : dateToAgeSeconds(date);
}

/** Clamp a result count to [1, maxVal], returning defaultVal when value is absent or NaN. */
export function clampNumResults(value: number | undefined, defaultVal: number, maxVal: number): number {
	if (!value || Number.isNaN(value)) return defaultVal;
	return Math.min(maxVal, Math.max(1, value));
}
