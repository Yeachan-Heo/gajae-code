### Fixed
- Venice DeepSeek turns that leak a wrapperless `_i` invocation followed by a `path`, `code`, `input`, or other named parameter now end as `venice_deepseek_malformed_tool_call` and get the existing one-shot retry. Detection previously required the next parameter to be `command`, so edit/read/REPL calls leaked as plain text and the turn ended silently with no tool run.
