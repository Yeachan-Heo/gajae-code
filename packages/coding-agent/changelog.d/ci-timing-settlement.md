### Fixed

- Preserve an exact-launch startup failure already validated by the spawn recheck when receipt promotion temporarily makes it unreadable again. This affects refusal diagnostics only; substrate release still requires its existing proof.
- Wait for the acknowledged frame's cursor settlement before disconnecting in the live/replay ordering regression test, retaining exact replay-cursor and ordered-once assertions.
