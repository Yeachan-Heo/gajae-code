{{system}}

You MUST NOT call tools. You MUST respond with the summary text only.
{{#if previousSummary}}

The conversation begins with the existing handoff summary message; treat it as the <previous-summary> content referenced below.
{{/if}}
{{#if splitTurn}}

The conversation ends partway through the latest turn. The rest of that turn is kept verbatim after this summary, so the summary MUST record what that turn asked for and the work already done in it.
{{/if}}

{{additionalContext}}{{instructions}}
