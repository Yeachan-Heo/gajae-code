/**
 * Protocol handler for rule:// URLs.
 *
 * URL forms:
 * - rule://<name> - Reads rule content
 */
import { pathIsWithin } from "@gajae-code/utils";
import { getActiveRules, getActiveRulesConfinedRoot, type Rule } from "../capability/rule";
import { getActiveWorkspaceConfinement } from "../tools/workspace-confine-context";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext } from "./types";

export class RuleProtocolHandler implements ProtocolHandler {
	readonly scheme = "rule";
	readonly immutable = true;

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		// A caller that supplies a rule scope owns it: an empty list means no rule
		// is visible, not "read another session's registry". Callers that omit the
		// property (the reader route) keep the process-global snapshot.
		let rules: readonly Rule[];
		if (context?.rules) {
			rules = context.rules;
		} else {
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
			rules = getActiveRules();
		}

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
