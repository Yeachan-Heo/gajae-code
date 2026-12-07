### Fixed

- Preserve background IRC exchanges that finish while a context clear waits for abort. The question and reply are saved together in the cleared history if the clear takes effect, or in the previous history if it fails before taking effect, even when `/new` follows immediately (#8183).
- Keep retained IRC exchanges visible after `/clear`. When a reply used the previous history, the original exchange stays readable in the transcript and is excluded from new model context.
