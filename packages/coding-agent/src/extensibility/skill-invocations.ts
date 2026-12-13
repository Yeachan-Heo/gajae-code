import { Lexer, type Token, Tokenizer, type Tokens } from "marked";

export interface ParsedSkillInvocation<TSkill extends { name: string }> {
	commandName: string;
	args: string;
	skill: TSkill;
}

interface SkillTokenMatch<TSkill extends { name: string }> {
	index: number;
	end: number;
	commandName: string;
	skill: TSkill;
}

function buildInlineSkillInvocationArgs<TSkill extends { name: string }>(
	text: string,
	matches: readonly SkillTokenMatch<TSkill>[],
): string {
	const pieces: string[] = [];
	let cursor = 0;
	for (const match of matches) {
		let prefix = text.slice(cursor, match.index);
		// Removing the token joins the whitespace on each side. Drop only one
		// adjacent ASCII space when that join would otherwise double a separator;
		// preserve all other spacing, including indentation and repeated spaces.
		if (prefix.endsWith(" ") && text[match.end] === " ") prefix = prefix.slice(0, -1);
		pieces.push(prefix);
		cursor = match.end;
	}
	pieces.push(text.slice(cursor));
	return pieces.join("");
}

/** Classify code with the same CommonMark tokenizer used by our Markdown surfaces. */
function buildCodeSpanChecker(text: string): (position: number) => boolean {
	// Block tokenization changes CRLF, tabs and container indentation, but keeps
	// every /skill: prefix in source order. Match those occurrences by ordinal,
	// rather than treating deindented token offsets as original prompt offsets.
	const prefixPattern = /\/skill:/gi;
	const sourcePositions = Array.from(text.matchAll(prefixPattern), match => match.index);
	const tokenizer = new Tokenizer();
	const lexer = new Lexer({ tokenizer });
	const insideCodePositions = new Set<number>();
	let occurrence = 0;
	const classify = (raw: string, code: boolean) => {
		for (const _match of raw.matchAll(prefixPattern)) {
			const position = sourcePositions[occurrence++];
			if (code && position !== undefined) insideCodePositions.add(position);
		}
	};
	const visit = (blocks: Token[]) => {
		for (const block of blocks) {
			if (block.type === "list") {
				for (const item of (block as Tokens.List).items) visit(item.tokens);
				continue;
			}
			if (block.type === "blockquote") {
				visit((block as Tokens.Blockquote).tokens);
				continue;
			}
			if (block.type === "code") {
				classify(block.raw, true);
				continue;
			}
			// Scan the original block spelling, not rendered text: formatting and
			// escape tokens must not shift a slash command's source position.
			let plainStart = 0;
			for (let i = 0; i < block.raw.length; ) {
				const ch = block.raw[i];
				const token =
					ch === "`"
						? tokenizer.codespan(block.raw.slice(i))
						: ch === "\\"
							? tokenizer.escape(block.raw.slice(i))
							: undefined;
				if (token?.type === "codespan") {
					classify(block.raw.slice(plainStart, i), false);
					classify(token.raw, true);
					plainStart = i + token.raw.length;
				}
				i += token?.raw.length ?? 1;
				// A failed multi-backtick opener is one literal run; its suffix
				// must not be retried as a shorter opening delimiter.
				if (!token && ch === "`") while (block.raw[i] === "`") i++;
			}
			classify(block.raw.slice(plainStart), false);
		}
	};
	visit(lexer.lex(text));
	return (position: number) => insideCodePositions.has(position);
}

export function parseSkillInvocations<TSkill extends { name: string }>(
	text: string,
	skillsByCommandName: ReadonlyMap<string, TSkill>,
): ParsedSkillInvocation<TSkill>[] {
	const leadingWhitespaceLength = text.length - text.trimStart().length;
	const trimmedText = text.trim();
	if (!trimmedText) return [];
	const normalizedSkillsByCommandName = new Map<string, TSkill>();
	for (const [commandName, skill] of skillsByCommandName) {
		const normalizedCommandName = commandName.toLowerCase();
		if (!normalizedSkillsByCommandName.has(normalizedCommandName)) {
			normalizedSkillsByCommandName.set(normalizedCommandName, skill);
		}
	}

	// Classify Markdown code before recognizing executable skill references.
	const isInsideCode = buildCodeSpanChecker(text);

	const canonicalSkillCommandPattern = /(^|\s)\/(skill:[^\s]+)/gi;
	const matches: SkillTokenMatch<TSkill>[] = [];
	for (const match of trimmedText.matchAll(canonicalSkillCommandPattern)) {
		const commandName = match[2];
		if (!commandName) continue;
		const skill = normalizedSkillsByCommandName.get(commandName.toLowerCase());
		if (!skill) continue;
		const leading = match[1] ?? "";
		const index = (match.index ?? 0) + leading.length;
		// Skip matches inside inline code spans (O(1) set lookup instead of O(N) scan)
		if (isInsideCode(index + leadingWhitespaceLength)) continue;
		matches.push({
			index,
			end: index + commandName.length + 1,
			commandName,
			skill,
		});
	}
	if (matches.length === 0) return [];
	if (matches[0]?.index !== 0) {
		// Preserve leading slash-command semantics: `/skill:unknown /skill:alpha`
		// should remain plain text rather than silently skipping the unknown
		// leading command and invoking the later known one.
		if (trimmedText.startsWith("/")) return [];
		const rawMatches = matches.map(match => ({
			...match,
			index: match.index + leadingWhitespaceLength,
			end: match.end + leadingWhitespaceLength,
		}));
		const args = buildInlineSkillInvocationArgs(text, rawMatches);
		return matches.map(match => ({
			commandName: match.commandName,
			args,
			skill: match.skill,
		}));
	}
	return matches.map((match, index) => {
		const next = matches[index + 1];
		return {
			commandName: match.commandName,
			args: trimmedText.slice(match.end, next?.index).trim(),
			skill: match.skill,
		};
	});
}
