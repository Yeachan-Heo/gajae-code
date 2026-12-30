import { type Component, replaceTabs, Text, truncateToWidth, wrapTextWithAnsi } from "@gajae-code/tui";
import { theme } from "../theme/theme";
import { formatIrcMessageBlock, type ParsedIrcMessage, projectIrcText } from "../utils/irc-message";

const IRC_INLINE_BODY_MAX_RENDER_ROWS = 2_048;
const IRC_INLINE_BODY_MAX_SOURCE_UTF8_BYTES = 64 * 1_024;
const IRC_INLINE_ELISION = "  … message elided …";

/**
 * Render a bounded IRC observation body in the same block style the main
 * transcript used before Agent Hub moved bodies into its history tab.
 */
class BoundedIrcTextComponent implements Component {
	#lines: readonly string[];
	#sourceTruncated: boolean;

	constructor(lines: readonly string[], sourceTruncated: boolean) {
		this.#lines = lines;
		this.#sourceTruncated = sourceTruncated;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const rows: string[] = [];
		let elided = this.#sourceTruncated;
		outer: for (const line of this.#lines) {
			for (const wrapped of wrapTextWithAnsi(replaceTabs(line), safeWidth)) {
				if (rows.length >= IRC_INLINE_BODY_MAX_RENDER_ROWS) {
					elided = true;
					break outer;
				}
				rows.push(wrapped);
			}
		}
		if (!elided) return rows;
		const visible = rows.slice(0, IRC_INLINE_BODY_MAX_RENDER_ROWS - 1);
		return [...visible, truncateToWidth(theme.fg("dim", IRC_INLINE_ELISION), width)];
	}

	invalidate(): void {}
}

export function buildIrcObservationComponents(message: ParsedIrcMessage, hint?: string): Component[] {
	const projectedBody = projectIrcText(message.text, IRC_INLINE_BODY_MAX_SOURCE_UTF8_BYTES);
	const block = formatIrcMessageBlock(projectedBody.truncated ? { ...message, text: projectedBody.text } : message);
	const header = `${theme.fg("accent", `[IRC] ${block.sender} → ${block.recipient} · ${block.time}`)}${hint ? theme.fg("dim", hint) : ""}`;
	const components: Component[] = [new Text(header, 1, 0)];
	if (block.bodyLines.length > 0) {
		const body = new BoundedIrcTextComponent(
			block.bodyLines.map(line => theme.fg("muted", `  ${line}`)),
			projectedBody.truncated,
		);
		components.push(body);
	} else if (projectedBody.truncated) {
		components.push(new Text(theme.fg("muted", IRC_INLINE_ELISION), 0, 0));
	}
	return components;
}

export const IRC_INLINE_RENDER_LIMITS = {
	maxRows: IRC_INLINE_BODY_MAX_RENDER_ROWS,
	maxSourceUtf8Bytes: IRC_INLINE_BODY_MAX_SOURCE_UTF8_BYTES,
} as const;
