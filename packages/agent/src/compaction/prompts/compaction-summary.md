You MUST summarize the conversation above into a structured context checkpoint handoff summary for another LLM to resume task.

The whole summary MUST stay within {{summaryTokenBudget}} tokens. The Verified findings section MUST stay within {{verifiedFindingsTokenBudget}} tokens.

IMPORTANT: If conversation ends with unanswered question to user or imperative/request awaiting user response (e.g., "Please run command and paste output"), you MUST preserve that exact question/request.

You MUST use this format (sections can be omitted if not applicable):

## Goal
[User goals; list multiple if session covers different tasks.]

## Constraints & Preferences
- User language: [Language of the user's own messages, or the one they asked to be answered in, e.g. "Korean". Ignore system reminders and other injected text. NEVER omit this line.]
- [Constraints or requirements mentioned]

## Progress

### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Verified findings
- path:lines -> [What the source lines show; include "checked, no problem" only when the check found no issue]

Record an entry only when its source evidence appears in this conversation. Entries are unverified notes, not proof: re-check a listed line range before relying on a "checked, no problem" entry, and do not skip re-reading solely because an entry exists. Keep only findings that still matter for the remaining work: merge entries about the same file or conclusion, and drop entries that are superseded, whose lines were edited later in the conversation, or that belong to finished work. Order entries least useful first and most useful or newest last. Keep the section within {{verifiedFindingsTokenBudget}} tokens.

## Next Steps
1. [Ordered list of next actions]

## Critical Context
- [Important data, pending questions, references]

## Additional Notes
[Anything else important not covered above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve exact file paths, function names, error messages, and relevant tool outputs or command results. You MUST include repository state changes (branch, uncommitted changes) if mentioned.
