### Fixed

- A stalled artifact save no longer holds up tool results or later background completions. The result shows an excerpt instead of linking to an unconfirmed save. Tool-result and async saves leave the last two storage slots available for original command output.
- Interactive Bash now reports the command's actual result even when the terminal overlay closes early or stops responding.
