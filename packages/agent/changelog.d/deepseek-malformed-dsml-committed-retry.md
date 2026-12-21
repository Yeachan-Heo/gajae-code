### Fixed

- A `deepseek_malformed_tool_call` completion now gets the one-shot retry for every provider, not only Venice. When the rejected attempt had already streamed prose or reasoning before the leaked markup, it is closed as an empty message marked `retried_attempt` before the retry, so the retry still runs instead of the turn ending silently. That marked message renders as a silent abort and is left out of later requests, so it adds no `<turn-aborted>` guidance to the next turn.
