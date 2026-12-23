import { decodeHTMLStrict } from "entities";
import { Check, CircleAlert, Copy } from "lucide-react";
import { Marked, type MarkedToken, type Token, type Tokens } from "marked";
import { createContext, Fragment, type MouseEvent, type ReactNode, useContext, useState } from "react";
import { openExternalUrl } from "./bridge";
import { t } from "./i18n";

const markdown = new Marked({ gfm: true, breaks: false });

/** Bidi formatting controls can visually disguise code from what copy/paste yields. */
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
export function sanitizeMarkdownCode(text: string): string {
	return text.replace(BIDI_CONTROLS, "");
}

const LINK_FORBIDDEN_CHARACTERS = /[\s\u0000-\u001f\u007f-\u009f\\\p{Cf}]/u;

function safeLink(href: string): boolean {
	// Reject control/format characters and whitespace rather than letting the browser normalize them
	// into a scheme, or a bidi/format control obfuscate a destination the opener would accept.
	if (LINK_FORBIDDEN_CHARACTERS.test(href)) return false;
	if (href.startsWith("#")) return true;
	// The desktop opener only opens HTTPS, so any other scheme stays plain text instead of a dead link.
	return /^https:\/\//iu.test(href);
}

/** Reports a failed external open to the enclosing Markdown block, which shows it. */
const LinkFailureContext = createContext<(message: string) => void>(() => {});

/**
 * A response link. The webview never navigates for it: an external link is opened only through
 * the validated HTTPS opener, and auxiliary, modified and context-menu clicks never reach
 * WebKit's own link handling (new window, Open Link), which would replace the app.
 */
function MarkdownLink({ href, title, children }: { href: string; title?: string; children: ReactNode }) {
	const reportFailure = useContext(LinkFailureContext);
	const fragment = href.startsWith("#");
	// Older WebKit reports a middle click as `click`, newer engines as `auxclick`; both open the same way.
	function activate(event: MouseEvent<HTMLAnchorElement>) {
		const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
		if (fragment && plain) return;
		event.preventDefault();
		if (fragment || event.button > 1) return;
		reportFailure("");
		openExternalUrl(href).catch((failure: unknown) =>
			reportFailure(failure instanceof Error ? failure.message : t("shell.requestFailed")),
		);
	}
	return (
		<a
			href={href}
			title={title}
			onClick={activate}
			onAuxClick={activate}
			onContextMenu={event => event.preventDefault()}
		>
			{children}
		</a>
	);
}

function CodeBlock({ token, code }: { token: Tokens.Code; code: string }) {
	const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
	const safeCode = sanitizeMarkdownCode(code);
	const language = sanitizeMarkdownCode(token.lang?.split(/\s+/u)[0] || t("support.markdownPlainText"));
	async function copy() {
		try {
			await navigator.clipboard.writeText(safeCode);
			setStatus("copied");
		} catch {
			setStatus("failed");
		}
	}
	return (
		<div className="markdown-code-block">
			<div className="markdown-code-header">
				<span className="markdown-code-language">{language}</span>
				<button
					type="button"
					className="markdown-code-copy"
					aria-label={t("support.markdownCopyCode")}
					title={t("support.markdownCopyCode")}
					onClick={copy}
				>
					{/* An icon keeps the header the height of its own line instead of a word-wide button. */}
					{status === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
				</button>
				<span className="markdown-code-status" role="status">
					{status === "copied"
						? t("support.markdownCopied")
						: status === "failed"
							? t("support.markdownCopyFailed")
							: ""}
				</span>
			</div>
			<pre className="markdown-code-content">
				<code>{safeCode}</code>
			</pre>
		</div>
	);
}

function renderTokens(tokens: Token[]): ReactNode {
	return tokens.map((token, index) => <Fragment key={index}>{renderToken(token)}</Fragment>);
}

function renderToken(input: Token): ReactNode {
	// This parser has no token extensions, so its output is the built-in token union.
	const token = input as MarkedToken;
	switch (token.type) {
		case "space":
		case "def":
			return null;
		case "paragraph":
			return <p>{renderTokens(token.tokens)}</p>;
		case "heading": {
			const content = renderTokens(token.tokens);
			switch (token.depth) {
				case 1:
					return <h1>{content}</h1>;
				case 2:
					return <h2>{content}</h2>;
				case 3:
					return <h3>{content}</h3>;
				case 4:
					return <h4>{content}</h4>;
				case 5:
					return <h5>{content}</h5>;
				default:
					return <h6>{content}</h6>;
			}
		}
		case "blockquote":
			return <blockquote>{renderTokens(token.tokens)}</blockquote>;
		case "list": {
			const items = token.items.map((item: Tokens.ListItem, index: number) => (
				<li key={index}>
					{item.task && (
						<input
							type="checkbox"
							checked={!!item.checked}
							disabled
							aria-label={item.checked ? t("support.markdownTaskDone") : t("support.markdownTaskOpen")}
						/>
					)}
					{renderTokens(item.tokens)}
				</li>
			));
			return token.ordered ? (
				<ol start={token.start === "" ? undefined : token.start}>{items}</ol>
			) : (
				<ul>{items}</ul>
			);
		}
		case "table":
			return (
				<div className="markdown-table-wrap" style={{ overflowX: "auto" }}>
					<table>
						<thead>
							<tr>
								{token.header.map((cell: Tokens.TableCell, index: number) => (
									<th key={index} scope="col" style={{ textAlign: cell.align ?? undefined }}>
										{renderTokens(cell.tokens)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{token.rows.map((row: Tokens.TableCell[], index: number) => (
								<tr key={index}>
									{row.map((cell, cellIndex) => (
										<td key={cellIndex} style={{ textAlign: cell.align ?? undefined }}>
											{renderTokens(cell.tokens)}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			);
		case "code":
			return <CodeBlock key={token.text} token={token} code={token.text} />;
		case "hr":
			return <hr />;
		case "strong":
			return <strong>{renderTokens(token.tokens)}</strong>;
		case "em":
			return <em>{renderTokens(token.tokens)}</em>;
		case "del":
			return <del>{renderTokens(token.tokens)}</del>;
		case "codespan":
			return <code>{sanitizeMarkdownCode(token.text)}</code>;
		case "br":
			return <br />;
		case "link":
			return safeLink(token.href) ? (
				<MarkdownLink href={token.href} title={token.title ?? undefined}>
					{renderTokens(token.tokens)}
				</MarkdownLink>
			) : (
				renderTokens(token.tokens)
			);
		case "image":
			return <span className="markdown-image-alt">{decodeHTMLStrict(token.text)}</span>;
		case "html":
			return token.raw;
		case "escape":
			return token.text;
		case "text":
			return token.tokens ? renderTokens(token.tokens) : decodeHTMLStrict(token.text);
		default:
			return token.raw;
	}
}

export function Markdown({ text }: { text: string }) {
	const [linkFailure, setLinkFailure] = useState("");
	// Copy the same logical code the parser renders, including nested containers.
	return (
		<div className="markdown">
			<LinkFailureContext.Provider value={setLinkFailure}>
				{renderTokens(markdown.lexer(text))}
			</LinkFailureContext.Provider>
			{linkFailure && (
				// The shared error banner's markup; `components.tsx` renders Markdown, so importing it here would cycle.
				<div className="error-banner" role="alert">
					<CircleAlert aria-hidden="true" />
					<div className="error-content">{linkFailure}</div>
				</div>
			)}
		</div>
	);
}
