/**
 * Protocol handler for rule:// URLs.
 *
 * URL forms:
 * - rule://<name> - Reads rule content
 */
import { pathIsWithin } from "@gajae-code/utils";
import { getActiveRules, getActiveRulesConfinedRoot } from "../capability/rule";
import { getActiveWorkspaceConfinement } from "../tools/path-utils";
import type { InternalResource, InternalUrl, ProtocolHandler } from "./types";

export class RuleProtocolHandler implements ProtocolHandler {
	readonly scheme = "rule";
	readonly immutable = true;

	async resolve(url: InternalUrl): Promise<InternalResource> {
		// The snapshot is process-global; a confined call reads it only when a session
		// confined to this root, or to an ancestor of it (a task child confined to a
		// subdirectory of its parent's root), loaded it.
		const confinement = getActiveWorkspaceConfinement();
		const rulesRoot = getActiveRulesConfinedRoot();
		if (
			confinement &&
			(rulesRoot === undefined || (rulesRoot !== confinement.root && !pathIsWithin(rulesRoot, confinement.root)))
		) {
			throw new Error(
				"rule:// is unavailable in this confined session: the loaded rules belong to another session.",
			);
		}
		const rules = getActiveRules();

		const ruleName = url.rawHost || url.hostname;
		if (!ruleName) {
			throw new Error("rule:// URL requires a rule name: rule://<name>");
		}

		const rule = rules.find(r => r.name === ruleName);
		if (!rule) {
			const available = rules.map(r => r.name);
			const availableStr = available.length > 0 ? available.join(", ") : "none";
			throw new Error(`Unknown rule: ${ruleName}\nAvailable: ${availableStr}`);
		}

		return {
			url: url.href,
			content: rule.content,
			contentType: "text/markdown",
			size: Buffer.byteLength(rule.content, "utf-8"),
			sourcePath: rule.path,
			notes: [],
		};
	}
}
