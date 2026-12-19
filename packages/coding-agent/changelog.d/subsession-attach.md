### Added

- `gjc attach <sessionId>` opens an observer-only live terminal view of a running hosted child from another terminal. It starts read-only, reuses the Agent Hub transcript/roster renderers, switches to explicit control mode with `c`, answers pending asks, permissions, and workflow gates exactly once through the existing SDK controls, keeps reconnect/unavailable/generation-replacement states explicit, and never takes or transfers the child's writer claim when closing or detaching.
- Agent Hub hosted detail and `/tree` session graph rows show `gjc attach <sessionId>` hints and copy the command with `a`; the command also appears in root help and completion.
