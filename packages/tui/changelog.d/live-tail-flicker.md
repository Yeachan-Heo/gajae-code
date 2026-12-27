### Breaking Changes

- `Component.deferTranscriptResult(appendResult)` has been removed. Components that opt into relocation should implement `moveToTranscriptTail(): void` instead. Keep rendering the original card and report completion via `isTranscriptSettled()`. The container moves the card before calling the hook; remove any callback that appended a marker or a second result component.

### Fixed

- Live transcript redraws no longer alternate between blank spacer rows and the transcript tail after rewinding or when a running tool shrinks. The viewport stays stable across repeated frames while native scrollback rows remain unique.
- Folding completed tool output no longer leaves a large gap above the composer. Returning from older messages preserves output received while scrolling, and changes to the activity indicator no longer repeat the top rows of the conversation.
- Resizing while paging no longer duplicates the reviewed page in xterm.js. Direct Herdr sessions scroll the pane's existing history instead of drawing old rows over live output. Typing returns to the latest output.
- Parallel tool calls keep their own cards when another message finishes first, without leaving an extra “started” line in the conversation.
