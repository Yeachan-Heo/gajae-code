### Fixed

- A stream error with the code `invalid_tool_call` and no HTTP status now keeps that code in `transportFailure`, so the session can recognize it.
