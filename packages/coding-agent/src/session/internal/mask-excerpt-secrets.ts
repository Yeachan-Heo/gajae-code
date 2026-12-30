class ExcerptSecretNode {
	readonly next = new Map<string, ExcerptSecretNode>();
	failure: ExcerptSecretNode = this;
	longest = 0;

	advance(unit: string): ExcerptSecretNode {
		let node: ExcerptSecretNode = this;
		while (node.failure !== node && !node.next.has(unit)) node = node.failure;
		return node.next.get(unit) ?? node;
	}
}

export interface ExcerptSecretRange {
	start: number;
	end: number;
}

/** Find every literal secret occurrence as merged UTF-16 ranges. */
export function findExcerptSecretRanges(text: string, secrets: readonly string[]): ExcerptSecretRange[] {
	const root = new ExcerptSecretNode();
	for (const secret of secrets) {
		if (secret.length > text.length) continue;
		let node = root;
		// Use UTF-16 offsets throughout, matching string.slice even for non-BMP secrets.
		for (let i = 0; i < secret.length; i++) {
			let child = node.next.get(secret[i]);
			if (!child) {
				child = new ExcerptSecretNode();
				node.next.set(secret[i], child);
			}
			node = child;
		}
		node.longest = secret.length;
	}
	if (!root.next.size) return [];
	const queue = [...root.next.values()];
	for (const child of queue) child.failure = root;
	for (let i = 0; i < queue.length; i++) {
		const node = queue[i];
		for (const [unit, child] of node.next) {
			child.failure = node.failure.advance(unit);
			child.longest = Math.max(child.longest, child.failure.longest);
			queue.push(child);
		}
	}

	const ranges: ExcerptSecretRange[] = [];
	let state = root;
	for (let i = 0; i < text.length; i++) {
		state = state.advance(text[i]);
		if (!state.longest) continue;
		const start = i + 1 - state.longest;
		const last = ranges.at(-1);
		if (!last || last.end <= start) {
			ranges.push({ start, end: i + 1 });
			continue;
		}
		// A later, longer match may bridge several ranges. Keep adjacent matches separate.
		while (ranges.length > 1 && ranges[ranges.length - 2].end > start) ranges.pop();
		const merged = ranges[ranges.length - 1];
		merged.start = Math.min(merged.start, start);
		merged.end = i + 1;
	}
	return ranges;
}

/** Aho-Corasick: shorter matches ending at the same position are wholly covered by the longest. */
export function maskExcerptSecrets(text: string, secrets: readonly string[]): string {
	const ranges = findExcerptSecretRanges(text, secrets);
	if (ranges.length === 0) return text;
	let masked = "";
	let end = 0;
	for (const range of ranges) {
		masked += `${text.slice(end, range.start)}[REDACTED]`;
		end = range.end;
	}
	return masked + text.slice(end);
}
