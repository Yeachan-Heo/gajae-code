import { expect, test } from "bun:test";
import { fuzzyMatch, fuzzyMatches } from "../src/fuzzy";

test("unscored matching is equivalent to scored matching", () => {
	const texts = ["", "resume", "a1", "1a", "MODEL-2", "한글", "İstanbul", "éclair", "😀x", "alpha beta"];
	const queries = ["", "rsm", "a1", "1a", "2model", "한", "İ", "é", "😀", "ab", "zz", " "];
	for (const text of texts) {
		for (const query of queries) {
			expect(fuzzyMatches(query, text)).toBe(fuzzyMatch(query, text).matches);
		}
	}
});
