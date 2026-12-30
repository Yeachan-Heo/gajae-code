### Changed

- Video attachments and workspace `read` now work on every image-capable, tool-calling model through timestamped sampled frames instead of being limited to GPT-6.3 Astra. `gpt-6.3-astra` keeps native `video_read` on the official OpenAI API and sampled frames with local `video_read` on Codex login.
- Model switches between native, sampled-frame, and text-only models rebind the `video_read` tool and preserve compatible history. Text-only models receive a clear explanation, `images.blockImages` continues to suppress frames, and soundtracks remain limited to the existing Astra routes.
- Updated `docs/models.md`, `docs/tools/read.md`, and the `read` / `video_read` tool prompts for generalized sampled video.
