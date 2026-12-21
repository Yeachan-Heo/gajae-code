### Fixed

- Role cycling now republishes a session-scope role selector with the configured durable spelling only when both resolve to the same model chain. Equivalent provider-qualified and canonical coalescing selectors no longer shadow each other, and a cycle no longer invents a provider pin or a comma-split fallback chain.