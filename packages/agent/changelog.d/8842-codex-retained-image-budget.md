### Fixed

- Codex inline compaction now charges a fixed image token estimate instead of counting base64 image data as text, shortens oversized retained user text with a truncation marker instead of dropping it, and keeps retained turns within the 64,000-token budget (#8842).
