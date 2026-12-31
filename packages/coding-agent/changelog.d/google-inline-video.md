### Changed

- Video attachments and workspace `read` now send the file inline to Gemini models on verified official Google APIs, while switching to sampled-frame models and back keeps working through prepared previews. The `video_read` tool remains available for short intervals, `images.blockImages` suppresses inline video, and saved history, logs, and exports never contain the inline video bytes or local path.
- Updated `docs/models.md`, `docs/tools/read.md`, and the `read` / `video_read` tool prompts for Google inline video.
