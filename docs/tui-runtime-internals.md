# TUI runtime internals

This document maps the non-theme runtime path from terminal input to rendered output in interactive mode. It focuses on behavior in `packages/tui` and its integration from `packages/coding-agent` controllers.

## Runtime layers and ownership

- **`packages/tui` engine**: terminal lifecycle, stdin normalization, focus routing, render scheduling, differential painting, overlay composition, hardware cursor placement.
- **`packages/coding-agent` interactive mode**: builds component tree, binds editor callbacks and keymaps, reacts to agent/session events, and translates domain state (streaming, tool execution, retries, plan mode) into UI components.

Boundary rule: the TUI engine is message-agnostic. In addition to rendering, input, focus, overlays, and viewport anchors, it consumes optional transcript lifecycle hooks. `isTranscriptSettled()` identifies stable content, `renderTranscriptStatus(width, rendered)` supplies component-owned preview rows (a string or row array, never TUI-synthesized status text), and `moveToTranscriptTail()` opts a component into moving its own live card after intervening settled output. Coding-agent components and controllers own message and tool semantics, including when a call completes.

## Implementation files

- [`../src/modes/interactive-mode.ts`](../packages/coding-agent/src/modes/interactive-mode.ts)
- [`../src/modes/controllers/event-controller.ts`](../packages/coding-agent/src/modes/controllers/event-controller.ts)
- [`../src/modes/controllers/input-controller.ts`](../packages/coding-agent/src/modes/controllers/input-controller.ts)
- [`../src/modes/components/custom-editor.ts`](../packages/coding-agent/src/modes/components/custom-editor.ts)
- [`../../tui/src/tui.ts`](../packages/tui/src/tui.ts)
- [`../../tui/src/terminal.ts`](../packages/tui/src/terminal.ts)
- [`../../tui/src/editor-component.ts`](../packages/tui/src/editor-component.ts)
- [`../../tui/src/stdin-buffer.ts`](../packages/tui/src/stdin-buffer.ts)
- [`../../tui/src/components/loader.ts`](../packages/tui/src/components/loader.ts)

## Boot and component tree assembly

`InteractiveMode` constructs `TUI(new ProcessTerminal(), settings.get("showHardwareCursor"))`, applies `settings.get("clearOnShrink")`, and creates persistent containers. A trailing tool preview stays screen-local. Pending call cards keep their normal rows; partial output is bounded to the renderer's settled-safe card height so displaced conversation rows can enter native history without contraction gaps. Combined preview runs are clipped to the unpinned viewport. Neighboring previews without a compact status preserve their live rows. A run containing a synthesized preview (`backed: false`) cannot mask earlier rows or admit its own content. When settled body rows remain visible above it, the preceding settled prefix enters history before a terminal resize can displace those visible rows out of order. A full-screen synthesized preview cannot advance history on its own.

A shorter tool card stays next to the composer or the intervening progress rows. If the content no longer fills the screen, unused space goes above the transcript. Already-committed rows can remain visible during a live contraction without entering native history twice. After a rewind past committed history, only the shared prefix counts toward the old boundary; new settled output can enter scrollback independently of the visible tail.

`InteractiveMode` registers the full-width `chatContainer` directly as the viewport anchor. IRC history is available in Agent Hub rather than in a transcript sidebar. When later conversation or a completed sibling follows an unfinished tool, the transcript container keeps the original pending card at the live tail. Completion updates that card in place; there is no separate start marker in history. A background tool whose call already returned is a durable transcript entry even while its async job remains partial, so it keeps its transcript position instead of moving to the live tail. Settled rows above a live preview still enter native history when a later status sibling clears the combined preview. A same-transcript rebuild matches cards by call and job ID. It reconnects pending cards and preserves observed terminal results without reopening subscriptions. A fresh session replay shows a stored launch receipt as informational, not proof that a worker is still running or succeeded. Rows already in terminal scrollback are snapshots; later completion notifications do not rewrite them. `isTranscriptSettled()` propagates through nested containers. `clearOnShrink` remains the explicit opt-in for settlement compaction of remaining contractions: a contraction replay may erase native terminal scrollback, including pre-TUI/shell history the application cannot reconstruct. When it is off (the default), settled contractions retain the committed frontier.

- `chatContainer`
- `pendingMessagesContainer`
- `statusContainer`
- `todoContainer`
- `btwContainer`
- `statusLine`
- `hookWidgetContainerAbove`
- `editorContainer` (holds `CustomEditor`)
- `hookWidgetContainerBelow`

`init()` wires the tree in that order, focuses the editor, registers input handlers via `InputController`, subscribes terminal appearance changes into theme auto-detection, starts TUI, and requests a forced render.
A forced render (`requestRender(true)`) resets previous-line caches and cursor bookkeeping before repainting.

## Terminal lifecycle and stdin normalization

`ProcessTerminal.start()`:

1. Enables raw mode and bracketed paste.
2. Attaches resize handler.
3. Creates a `StdinBuffer` to split partial escape chunks into complete sequences.
4. Queries Kitty keyboard protocol support (`CSI ? u`), then enables protocol flags if supported; otherwise enables the modifyOtherKeys fallback after a short timeout, except on Windows and Apple Terminal where that fallback breaks CJK/Hangul IME composition.
5. Queries OSC 11 background color and enables Mode 2031 appearance notifications for dark/light theme detection. Without Mode 2031 it re-queries every 2 seconds while the app keeps `setAppearancePolling(true)` (the default) and `GJC_TUI_DISABLE_OSC11_POLL` is unset.
6. On Windows, attempts VT input enablement via `kernel32` mode flags.
   `StdinBuffer` behavior:

- Buffers fragmented escape sequences (CSI/OSC/DCS/APC/SS3).
- Emits `data` only when a sequence is complete or timeout-flushed.
- Detects bracketed paste and emits a `paste` event with raw pasted text.

This prevents partial escape chunks from being misinterpreted as normal keypresses.

## Input routing and focus model

Input path:

`stdin -> ProcessTerminal -> StdinBuffer -> TUI.#handleInput -> focusedComponent.handleInput`

Routing details:

1. TUI runs registered input listeners first (`addInputListener`), allowing consume/transform behavior.
2. TUI handles global debug shortcut (`shift+ctrl+d`) before component dispatch.
3. If focused component belongs to an overlay that is now hidden/invisible, TUI reassigns focus to next visible overlay or saved pre-overlay focus.
4. Key release events are filtered unless focused component sets `wantsKeyRelease = true`.
5. After dispatch, TUI schedules render.

`setFocus()` also toggles `Focusable.focused`, which controls whether components emit `CURSOR_MARKER` for hardware cursor placement.

## Key handling split: editor vs controller

`CustomEditor` intercepts high-priority combos first (escape, ctrl-c/d/z, ctrl-v, ctrl-p variants, ctrl-t, alt-up, extension custom keys) and delegates the rest to base `Editor` behavior (text editing, history, autocomplete, cursor movement).

`InputController.setupKeyHandlers()` then binds editor callbacks to mode actions:

- cancellation / mode exits on `Escape`
- shutdown on double `Ctrl+C` or empty-editor `Ctrl+D`
- suspend/resume on `Ctrl+Z`
- slash-command and selector hotkeys
- follow-up/dequeue toggles and expansion toggles

This keeps key parsing/editor mechanics in `packages/tui` and mode semantics in coding-agent controllers.

## Render loop and diffing strategy

`TUI.requestRender()` is debounced to one render per tick using `process.nextTick`. Multiple state changes in the same turn coalesce.

`#doRender()` pipeline:

1. Render root component tree to `newLines`.
2. Composite visible overlays (if any).
3. Extract and strip `CURSOR_MARKER` from visible viewport lines.
4. Append segment reset suffixes for non-image lines.
5. Choose a viewport repaint, full repaint, or differential patch:
   - real process terminals repaint the visible viewport for width/height changes, forced renders, and edits above the live viewport so native scrollback is not cleared/replayed;
   - terminal multiplexer markers (`TMUX`/`STY`) also select viewport-only repaint, including for virtual terminals that inherit those markers; set `PI_TUI_LEGACY_MULTIPLEXER_FULL_RENDER` to opt into the legacy clear/replay behavior;
   - markerless virtual/headless terminals retain full clear/replay for ordinary redraws; forced renders deliberately use a viewport repaint because they synthesize a width change to invalidate layout state.
   - steady-state visible changes use differential patches, including viewport repaint when a contraction exposes earlier transcript rows.
6. For differential updates, patch only changed line ranges and clear stale trailing lines when needed.
7. Reposition hardware cursor for IME support.

Render writes use synchronized output mode (`CSI ? 2026 h/l`) to reduce flicker/tearing.

## Render safety constraints

Critical safety checks in `TUI`:

- Non-image rendered lines are expected to fit terminal width; the differential path truncates overwide lines as a last-resort guard and can write debug diagnostics when redraw debugging is enabled.
- Overlay compositing includes defensive truncation and post-composite width guarding.
- Width changes re-render wrapped content; real process terminals limit emission to the visible viewport because their native scrollback position is not observable.
- Cursor position is clamped before movement.

These constraints are runtime guards plus component conventions; renderers should still return width-safe lines rather than rely on truncation.

## Virtual viewport (default-on, `PI_TUI_VIRTUAL_VIEWPORT`)

By default `#doRender` reuses the previous normalized off-screen prefix and only normalizes/diffs the visible window (terminal rows + a small overscan) when the terminal width is unchanged and the off-screen raw prefix is unchanged from the previous frame. This bounds steady-state append/edit work on very long sessions / weak hardware while preserving byte-identical output.

Set `PI_TUI_VIRTUAL_VIEWPORT=0` (or `false`) to opt out and restore the legacy path that normalizes/truncates and diffs the full rendered transcript every frame (`O(total lines)`). The fast path compares the off-screen raw prefix by raw value equality per line, which short-circuits to a fast reference check when components return stable string instances for unchanged lines; reused entries are deterministic normalizations of identical raw lines. Any width change, off-screen edit, forced render (`requestRender(true)`), or first frame transparently falls back to the full path. `PI_TUI_METRICS` exposes `lineCounts` gauges (`rendered`, `normalized`, `measured`, `diffed`, and `offscreenScan`) to observe the bound.

### Manual transcript scrolling and sticky composer

`CustomEditor` routes `PageUp` and `PageDown` to `TUI.scrollViewportPages()` when autocomplete is not active. Page keys move by the visible transcript lane height minus one; SGR mouse-wheel input moves by `DEFAULT_WHEEL_LINES` (three rows). The TUI records semantic anchors for eligible transcript rows so a manually selected viewport can survive streaming updates, content contraction, and width-dependent reflow.

A directly attached Herdr pane with an available local `pane.scroll` API uses the host's native viewport for already archived history. The live transcript continues updating behind the viewport. The editor and new-output notice are not pinned over native scrollback. Typing, reaching the bottom, switching conversations or leaving the TUI restores the bottom. Requests are serialized and coalesced. Apply queued movement to the acknowledged offset at the current live edge, not the edge before streaming. If the host reports zero history for an upward request, the inline pager handles that movement until follow. If a page reply is lost while more movement is queued, repeat the absolute request once to recover the host's clamped position. A failed recovery hands navigation back to the inline pager and requests the bottom. Stopping, suspending and following share an outstanding return request. Ctrl-C interrupts immediately and discards undelivered input, including Enter. A request known not to have left a live pane can fail over locally; after possible host movement, ordinary typing stays queued until the host confirms the bottom. Nested multiplexers do not control the enclosing pane.

While the inline pager owns the viewport, `statusLine` and every following direct child (hooks, editor, pet floor) remain fixed at the bottom. The transcript scrolls only in the remaining rows. If semantic output changes while the user is reviewing history, the TUI shows `New output — type to follow`; reflow and transient chrome changes do not trigger it. Ordinary composer input and paste preserve the existing policy: focus stays on the editor, then `followLiveViewport()` returns to current output before processing the input.

Mouse selection is opt-in (`mouse.enabled`). SGR mouse reports carry no click counter, so the TUI times repeats itself: presses on the same cell within `DEFAULT_MULTI_CLICK_INTERVAL_MS` escalate `char -> word -> line` and clamp at line, while a wheel notch, a different cell, or an expired window resets to char. A word or line press is already a complete selection, so it paints and copies on release; a plain click stays collapsed and copies nothing. Drags snap both ends through `#snapSelectionPoint`, pivoting on the stored anchor so a backward drag anchors on the far edge of the anchor span. Word bounds are computed in grapheme-aligned columns, never string indexes, so wide cells are never split.

Copy is source-aware for `Markdown` rows. While a TUI with `enableMouse` and `copySelection` is running it holds `retainCopyAnnotations()`, a process-wide switch: while any such TUI runs, every `Markdown` render in the process (including non-TUI consumers) appends a zero-width APC to each row carrying a per-process nonce, a per-instance source id, and the row's original source slice, continuation gap, presentation prefix width, fence/quote/table-cell data, the row's index within its token, and (on the token's last row) the token's row count and whole source. `TUI.#emit` strips every copy APC at the terminal write boundary. `#extractMouseSelection` reads that annotation from the exact selected physical row, so a token whose every rendered row is selected copies its original Markdown (code with original tabs, quotes as `>`, tables as pipe Markdown), a selection inside one code block drops fences and presentation indent, a fully covered code row restores its original tabs even inside a quote, a partial table selection copies tab-separated cells without cell padding, and a partial selection joins soft wraps (prose, code, and wrapped table cells) by their recorded gap instead of a newline. A selection of only decoration (quote margins, table borders, fences) copies nothing. Code inside a list item copies as rendered, because marked expands list-item tabs before lexing the item. A container that shows only some of a token's rows, such as a clipped tool preview, therefore copies just the visible rows. Rows without a valid annotation — tool output, forged APCs whose nonce does not match — copy literally. Every terminal write passes `stripCopyApcs()`, so annotations never reach the terminal, and `Markdown` keys annotated renders separately from stock renders so other `render()` consumers stay byte-identical. A held drag survives wheel scrolling and auto-scrolls every `MOUSE_AUTO_SCROLL_INTERVAL_MS` while the pointer rests on the first or last transcript row after leaving the press row; it stops when the viewport can no longer move.

Some rendered pages contain no semantic rows—for example, a page made entirely of tool output or transient panels. Paging into such a page switches manual viewport ownership to the numeric transcript offset instead of rejecting the keypress. Paging back to eligible transcript content establishes a fresh semantic anchor. Pinned chrome and the notice are outside transcript selection/copy coordinates. Under constrained height, the notice and decorative pet/low-priority rows are dropped before the focused editor and status content.

Inline paging is a viewport-only operation. On return to live output, the default pinned conversation commits the previously unseen settled rows that have already moved above the live viewport. This excludes the manual notice, pinned UI, and unsettled previews. With synchronized output enabled, all scroll chunks and the final viewport repaint share one frame, so the user never sees the intermediate cleared rows. An explicit clear-on-shrink session still uses its replay policy.

For a revisioned, anchored conversation, the admission boundary follows the body, not the top of the changing welcome header. Expanding tools with Ctrl+O or opening an editor popup changes the view of the current revision without committing the expanded view as a second copy. New output, including a manual shell or Python command added to chat, advances the revision. The renderer then admits the missing portion of the conversation and keeps already recorded rows above the visible tail.

When a downward movement (wheel or `PageDown`) in `scrollViewportBy` clamps to the true maximum transcript top for the current effective manual capacity, the TUI transitions through the existing `followLiveViewport()` transaction instead of painting another manual frame. This makes the bottom reachable through both discrete wheel steps and full-page jumps: a partial downward movement that does not reach the bottom retains manual ownership and the new-output notice, and upward movement never follows. The transition reuses the same live-follow path that ordinary composer input triggers, so focus, pinned chrome, manual-anchor clearing, notice clearing, and fatal terminal transaction semantics remain consistent.

### PR1 semantic revision and observer safety

When closing a split, a taller viewport can pull archived rows back above the editor. A masked row is blank on screen but already belongs to history. Restore the physical rows relative to the old cursor before repainting; the number pulled can exceed the mask, and a clipping host may pull none. Keep unconsumed blank ranges at their respective transcript boundaries across repeated contractions. On growth, account for the intervening text and consume the newest blanks first; only text moves the transcript boundary. When a split narrows and grows in the same frame, account for wrapping at the new width before returning pulled rows. `resizeAnchor` separates vertical retention from wrapping. A direct Herdr pane can retain the border under the caret; psmux keeps the top fixed, adding or clipping rows at the bottom without moving history. The latter can temporarily hide the right side of archived rows until the pane widens. The width-settle callback must not skip admission when it coincides with the first resize frame.

The main transcript owns the full-width viewport. IRC history is rendered in Agent Hub, not alongside the transcript. Re-submitting an equal output source is a no-render operation. When the pinned suffix is constrained, the renderer selects its suffix rows without copying the full transcript-length prefix.

`Session Observer` reads only stable source snapshots. It retains an incomplete append until a complete JSONL line is available, validates replacement candidates before publishing them, and clears cached transcript/model/tool content when the source is replaced, truncated, deleted, unreadable, or malformed. This is source-acquisition safety only: the observer still eagerly rebuilds full-history transcript projections, so its memory and refresh work remain `O(total observed history)`. PR1 does not add projection virtualization or bounded full-history memory.

`PI_TUI_METRICS` structural counters are opt-in deterministic evidence. Timing and RSS samples are advisory observations, not release thresholds.

## Resize handling

Resize events are event-driven from `ProcessTerminal` to `TUI.requestResizeRender()`.

Effects:

- The default anchored CLI repaints the viewport at settled width rather than clearing native history and replaying all turns. The renderer remaps the committed prefix across wrapped rows. On a reflowing host the renderer accounts for cells displaced by a narrower pane before admitting newly hidden content. An inline manual text page is painted as one soft-wrapped logical line with the hidden cursor at the top. The default xterm.js engine excludes that line from reflow. On engines that also wrap the cursor line, the renderer preserves the original page's final cell position across width round trips. If the last fragment cannot fit a full border, the composer stays together immediately above that fragment. Normal output keeps independent rows. No alternate buffer is used.
- The CLI cannot selectively remove rows from native history. Unknown hosts may preserve wide rows without reflowing them. The visible page uses the cursor line there too; committed rows are written independently and old cells beyond a narrower margin are removed before admitting newly wrapped rows. This avoids guessing whether visible rows moved into history on an unidentified xterm.js or a clipping backend. Known tmux panes have their own reflow policy. The shared `GJC_TMUX_LAUNCHED` flag alone does not imply reflow: Windows psmux also uses it and exports tmux compatibility variables. A psmux session or default psmux socket selects the unknown policy. Adapters that explicitly clip instead of reflowing can declare `resizeReflow: "clip"`. On hosts that rewrap even the cursor line, the inline pager cannot guarantee protection if there is no native viewport API. In particular, running through an intermediary or without Herdr's pane environment and socket is different from direct Herdr paging.
- Terminal multiplexer markers (`TMUX`/`STY`) also select viewport repaint for virtual terminals that inherit them; `PI_TUI_LEGACY_MULTIPLEXER_FULL_RENDER` explicitly restores legacy clear/replay.
- Virtual/headless terminals without a multiplexer marker retain full redraw for ordinary changes; forced renders use a viewport repaint because they invalidate the prior width.
- Viewport/top tracking avoids invalid relative cursor math when content or terminal size changes.
- Overlay visibility can depend on terminal dimensions (`OverlayOptions.visible`); focus is corrected when overlays become non-visible after resize.

## Streaming and incremental UI updates

`EventController` subscribes to `AgentSessionEvent` and updates UI incrementally:

- `agent_start`: starts loader in `statusContainer`.
- `message_start` assistant: creates `streamingComponent` and mounts it.
- `message_update`: updates streaming assistant content; creates/updates tool execution components as tool calls appear.
- `tool_execution_update/end`: updates tool result components and completion state.
- `message_end`: finalizes assistant stream, handles aborted/error annotations, marks pending tool args complete on normal stop.
- `agent_end`: stops loaders, clears transient stream state, flushes deferred model switch, issues terminal completion notification if backgrounded, and runs the user-level completion command hook when configured.

Read-tool grouping is intentionally stateful (`#lastReadGroup`) to coalesce consecutive read tool calls into one visual block until a non-read break occurs.

## Status and loader orchestration

Status lane ownership:

- `statusContainer` holds transient loaders (`loadingAnimation`, `autoCompactionLoader`, `retryLoader`).
- `statusLine` renders persistent status/hooks/plan indicators and drives editor top border updates.

Loader behavior:

- `Loader` updates every 80ms via interval and requests render each frame.
- Auto-compaction temporarily overrides the editor Escape handler. Automatic retry leaves it in place and uses the central interrupt handler.
- On end/cancel paths, controllers restore prior escape handlers and stop/clear loader components.

## Mode transitions and backgrounding

### Bash/Python input modes

Input text prefixes toggle editor border mode flags:

- `!` -> bash mode
- `$` (non-template literal prefix) -> python mode

Escape exits inactive mode by clearing editor text and restoring border color; when execution is active, escape aborts the running task instead.

### Plan mode

`InteractiveMode` tracks plan mode flags, status-line state, active tools, and model switching. Enter/exit updates session mode entries and status/UI state, including deferred model switch if streaming is active.

### Suspend/resume (`Ctrl+Z`)

`InputController.handleCtrlZ()`:

1. Registers one-shot `SIGCONT` handler to restart TUI and force render.
2. Suspends the TUI without tearing down its history. A full anchored conversation releases the terminal without scrolling. For a settled conversation the TUI saves the last frame and its history boundary, then maps that boundary into the resized transcript on resume. If a change in editor height exposed archived rows or hid rows not yet archived, the TUI aligns the physical viewport with that boundary before handing over control. It clears the prompt row so a short shell prompt cannot inherit the editor text, and counts that empty row only once when the width changes. An inline page is temporary, not another range of committed history. If a tool is pending while reading, preserve the prior width and committed prefix until follow, even when the tool settles during handoff. After growth, rows already in history may leave space **above** the live tail rather than being printed twice; no spacer is inserted below a tool. The TUI can reconcile the observed size change, not intermediate sizes or independent writes to the primary buffer by another program.
3. Sends `SIGTSTP` to process group.

The composer, hook editor and hook selector’s inline input use the same temporary handoff for `Ctrl+G`. On Windows they yield to the next event-loop turn before pausing inherited stdin. Hook dialogs reserve the handoff immediately. Printable input can still update the draft during that turn, but another editor request is ignored and the first submit or cancel action waits until the UI resumes. The composer may open `/dev/tty` on POSIX; even a failed close must not prevent restarting the UI or discard an edited draft. On return, `ProcessTerminal` refreshes Bun's cached console dimensions before the first repaint; waiting for the next resize event can paint an old-width frame into the new pane.

### Background mode (`/background` or `/bg`)

`handleBackgroundCommand()`:

- Rejects when idle.
- Switches tool UI context to non-interactive (`hasUI=false`) so interactive UI tools fail fast.
- Stops loaders/status line and unsubscribes foreground event handler.
- Subscribes background event handler (primarily waits for `agent_end`).
- Stops TUI and sends `SIGTSTP` (POSIX job control path).

On `agent_end` in background with no queued work, controller sends the terminal completion notification and shuts down. The configured `completion.notifyCommand` hook is not limited to background mode; it runs on completed agent turns so local tools such as cmux can receive foreground and background completion events.

## Cancellation paths

Primary cancellation inputs:

- `Escape` during active stream loader: restores queued messages to editor and aborts agent.
- `Escape` during bash/python execution: aborts running command.
- `Escape` cancels auto-compaction or automatic retry on the first press, including a retry already waiting for a response.
- `Ctrl+C` with a focused composer draft while work runs: clear the draft (closing autocomplete and discarding pending completion results) only; empty composer while work runs: abort work; idle single press: clear editor; double press within 500ms: shutdown. Legacy input without Kitty repeat metadata (including Windows Terminal) treats follow-up events within 700ms of a draft-clearing press, then 150ms continuation gaps, as the same hold; a longer gap is a new press and aborts. Typing or another key ends the hold.

Cancellation is state-conditional; same key can mean abort, mode-exit, selector trigger, or no-op depending on runtime state.

## Event-driven vs throttled behavior

Event-driven updates:

- Agent session events (`EventController`)
- Key input callbacks (`InputController`)
- terminal resize callback
- terminal appearance callbacks, SIGWINCH theme reevaluation, and git branch watchers in `InteractiveMode`

Throttled/debounced paths:

- TUI rendering is tick-debounced (`requestRender` coalescing).
- Loader animation is fixed-interval (80ms), each frame requesting render.
- Editor autocomplete updates (inside `Editor`) use debounce timers, reducing recompute churn during typing. External `setText()`/`clear()` cancels the timer and invalidates in-flight completion requests so stale results cannot reopen the popup.

The runtime therefore mixes event-driven state transitions with bounded render cadence to keep interactivity responsive without repaint storms.
