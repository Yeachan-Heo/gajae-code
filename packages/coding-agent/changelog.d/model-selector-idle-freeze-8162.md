**8162**: TUI: `/model` selector no longer freezes when a default-model assignment waits for the agent to become idle. The selector now closes immediately with a "queued" status message, matching the behavior of model-profile changes. Keys and Escape are responsive during the wait. 

Audited similar paths: `roles` multi-target branch is unaffected (not a tracked assignment); `thinking-selector` does not gate on idle; `extension-ui-controller` exposes `waitForIdle()` only for SDK usage, not selector UI.
