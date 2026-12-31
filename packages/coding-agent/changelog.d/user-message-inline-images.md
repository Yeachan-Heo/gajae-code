### Added

- User messages with attached images now render those images inline below the message text in the transcript. Previews follow `terminal.showImages`, terminal graphics fallback scopes, and inline image size limits, and are reused across session resume and transcript rebuilds. Kitty terminals convert non-PNG attachments asynchronously and fall back to the existing text-only display when conversion fails.
