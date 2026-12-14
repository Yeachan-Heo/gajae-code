### Fixed

- Preserve background IRC exchanges that finish while a context clear waits for abort. The question and reply are saved together in the cleared history if the clear takes effect, or in the previous history if it fails before taking effect, even when `/new` follows immediately (#8183).
- Keep retained IRC exchanges visible after `/clear`. Exchanges delivered across a clear root stay readable in the transcript and are excluded from model context. Returning to the original branch before delivery lets the exchange enter that branch's model context.
- Refresh the chat from saved history when `/clear` takes effect but an IRC write fails. The write error remains visible.
- When reopening cleared history, keep older IRC questions and replies without delivery metadata readable in chat and out of model input.
