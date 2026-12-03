### Fixed
- The write tool's streaming preview no longer leaves a blank gap in the middle of the screen when the call finishes. It showed up to 12 lines plus an extra "earlier lines" row while streaming and then shrank to the 6-line result preview. Both now use the same 6-line budget, and the earlier-line count moved into the `… (N earlier lines, streaming)` footer.
