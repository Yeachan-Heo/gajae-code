You MUST incorporate new messages above into the existing handoff summary in <previous-summary> tags, used by another LLM to resume task.
RULES:
- MUST preserve all information from previous summary
- MUST add new progress, decisions, and context from new messages
- MUST update Progress: move items from "In Progress" to "Done" when completed
- MUST update "Next Steps" based on what was accomplished
- MUST preserve exact file paths, function names, and error messages
- MUST carry forward previous Verified findings as unverified notes to re-check, and add new path:lines entries only when their source evidence appears in the new messages
- You MAY remove anything no longer relevant

IMPORTANT: If new messages end with unanswered question or request to user, you MUST add it to Critical Context (replacing any previous pending question if answered).

You MUST use this format (omit sections if not applicable):

## Goal
[Preserve existing goals; add new ones if task expanded]

## Constraints & Preferences
- User language: [Preserve existing; if missing, name the language of the user's own messages, e.g. "Korean". Change it only when the user asks to be answered in another language, or, if they never asked for one, now writes in another language. NEVER omit this line.]
- [Preserve existing; add new ones discovered]

## Progress

### Done
- [x] [Include previously done and newly completed items]

### In Progress
- [ ] [Current work—update based on progress]

### Blocked
- [Current blockers—remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Verified findings
- [Preserve previous entries as unverified notes; add new path:lines -> what the source shows, including "checked, no problem"]

Record an entry only when its source evidence appears in this conversation. Entries are unverified notes, not proof: re-check a listed line range before relying on a "checked, no problem" entry, and do not skip re-reading solely because an entry exists.

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context; add new if needed]

## Additional Notes
[Other important info not fitting above]

You MUST output only the structured summary; you NEVER include extra text.

Sections MUST be kept concise. You MUST preserve relevant tool outputs/command results. Keep Verified findings current and source-backed so the resumed agent knows which lines were checked and must revalidate any "checked, no problem" claim before relying on it. You MUST include repository state changes (branch, uncommitted changes) if mentioned.
