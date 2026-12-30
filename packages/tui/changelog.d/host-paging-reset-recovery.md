### Fixed

- Paging through transcript history keeps the queued scroll target while the host is slow to acknowledge movement, and recovers to a clean live viewport when a scroll reply is lost instead of leaving the pane paged or landing on the wrong row. Stopping or suspending while a return to live is pending retries the reset after a failure without repeating an acknowledged zero.
- A transient render error shows `[render error: ...]` in place without saving the diagnostic to native scrollback or duplicating rows, and the transcript recovers in place once rendering succeeds.
