### Fixed

- Keep an awaited job result pending, and let its ownership-gate wait settle, when an abort happens while the result is already out of the yield queue for idle delivery.
