### Changed

- System prompt now frames the intent argument as a parameter inside tool-call arguments rather than a tool-like field, hides it when `PI_NO_INTENT=1`, and omits it for DeepSeek models.
- JS/Python eval preludes and HTML exports read/write the renamed `intent` field.
