### Changed

- Add internal persistent parent-to-Broker connection ownership for subsession groundwork. Socket loss or replacement revokes the parent lease, fences unfinished context installation, signals cancellation, and leaves bound children to the orphan reaper without reconnect adoption. Router attachment and existing master spawn behavior remain unchanged; ordinary-parent spawn admission is not enabled by this change.
