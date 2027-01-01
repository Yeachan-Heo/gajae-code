### Added

- Gemini models on the official Google Generative AI and Google AI Ultra Interactions routes now send verified local videos inline as base64 instead of only sampled frames. The accepted MIME types and complete-request 20 MB budget follow the official Gemini video-understanding guide; oversized, unsupported-MIME, changed, deleted, or unverified-route videos fall back to sampled frames or a short note. Inline bytes are re-read with source-identity checks and redacted from HTTP request dumps.
- Model input modality accepts `video` in the generated catalog and model configuration/preset schemas.
