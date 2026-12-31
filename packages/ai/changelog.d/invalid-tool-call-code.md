### Fixed

- A Chat Completions error with the code `invalid_tool_call` now sets that code as `errorCode` on the assistant message, so the session can recognize it.
