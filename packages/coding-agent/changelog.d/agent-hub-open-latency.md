### Fixed

- Opening Agent Hub with Ctrl+S now shows the roster frame immediately while retained-child inventory and transcript previews load asynchronously, instead of blocking on transcript scans.
- Retained-child reconciliation validates only bounded session headers, and large transcripts preview from a bounded tail window while full history loads in the background; stale reads, session switches, repeated opens, and closing during loading no longer steal focus or leak late UI updates.
