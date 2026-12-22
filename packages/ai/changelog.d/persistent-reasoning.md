### Added

- OpenAI Responses and OpenAI Codex requests support the opt-in `persistent` thinking level on `gpt-6.3-astra`: the request omits `reasoning.effort`, sends `reasoning.experimental.persistent.deadline: "24h"`, appends the hosted `{"type":"clock"}` tool, and relaxes the stream watchdog to the 24-hour deadline for persistent mode only.
