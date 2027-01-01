### Added

- Read speech from a workspace video as text with `:transcript` or `:1:30-2:30:transcript`. Transcription runs locally using the existing Whisper setup and does not attach audio or frames. Set `transcriptLanguage` for one call (e.g. `ko`, `ja`, `auto`); otherwise the explicitly configured speech language or automatic detection is used.
