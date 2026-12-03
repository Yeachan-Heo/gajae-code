### Fixed

- Compaction and branch summaries keep the provider-published reasoning summary of OpenAI Responses turns (thinking blocks marked with summary or mixed provenance, `summaryText` only), so a tool call whose only rationale was that summary no longer loses it. Raw, unmarked, and redacted reasoning stay out, and so does Anthropic thinking, including its summarized display (#8204).
- A compaction summary stored before the #8204 fix no longer resends a copied `[Assistant thinking]: ...` part: the part is dropped from the outbound copy used as the next compaction's previous summary and from the summary context of later turns. The stored summary is not rewritten.
