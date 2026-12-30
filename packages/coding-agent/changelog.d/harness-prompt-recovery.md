### Fixes
- Keep detached harness sessions usable after a missing model or provider key is configured. Recover verified completed turns without resending prompts, including older sessions where validation overwrote completion or the acknowledgement was logged late. Running turns still cannot receive completion receipts.
- Detached owners require SDK hosts that include `commandId` on live `agent_start` events. A timeout on an older host does not mean the prompt was refused; check the session before retrying.
