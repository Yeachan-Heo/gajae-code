// Older writers hash the JS-lowercased spelling, not the Windows ordinal
// identity. Every possible legacy key must be held before any write starts.
const MAX_LOCKS = 64;
let windowsNames: ((name: string) => string[]) | undefined;

export function appendLockBasenames(name: string, fold: (value: string) => string): string[] {
	if (process.platform !== "win32") return [name.toLowerCase()];
	windowsNames ??= createWindowsAppendLockNames(fold);
	return windowsNames(name);
}

/** Build once per Windows process, using the same OS table as path comparison. */
export function createWindowsAppendLockNames(fold: (value: string) => string): (name: string) => string[] {
	const alternatives = new Map<string, Set<string>>();
	// RtlUpcaseUnicodeChar maps individual UTF-16 units. Surrogates stay
	// unchanged; lowercase supplementary characters as whole code points below.
	for (let start = 0; start < 0x10000; start += 0x800) {
		if (start === 0xd800) continue;
		const units = String.fromCharCode(...Array.from({ length: 0x800 }, (_, i) => start + i));
		const ordinal = fold(units);
		if (ordinal.length !== units.length) throw new Error("invalid_windows_ordinal_fold");
		for (let i = 0; i < units.length; i++) {
			const key = ordinal[i]!;
			const lower = units[i]!.toLowerCase();
			// Final sigma is the only contextual default JS lowercase mapping.
			if (lower === key.toLowerCase() && units[i] !== "Σ") continue;
			const values = alternatives.get(key) ?? new Set([key.toLowerCase()]);
			values.add(lower);
			if (units[i] === "Σ") values.add("ς");
			alternatives.set(key, values);
		}
	}

	return name => {
		let prefixes = new Set([""]);
		let suffix = "";
		for (const unit of fold(name)) {
			const options = alternatives.get(unit);
			if (!options) {
				suffix += unit.toLowerCase();
				continue;
			}
			const next = new Set<string>();
			for (const prefix of prefixes) {
				for (const option of options) {
					next.add(prefix + suffix + option);
					// A name with many independent aliases needs exponentially many
					// lock files. Refuse it rather than acquiring an incomplete set.
					if (next.size > MAX_LOCKS) throw new Error("too_many_windows_append_lock_aliases");
				}
			}
			prefixes = next;
			suffix = "";
		}
		return Array.from(prefixes, prefix => prefix + suffix);
	};
}
