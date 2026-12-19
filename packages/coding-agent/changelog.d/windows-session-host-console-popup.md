### Fixed

- On Windows, SDK session hosts now spawn with a hidden console outside Bun's kill-on-close job, so shell children they run inherit the hidden console rather than opening visible console popups while the host still survives broker crashes (#8567).
