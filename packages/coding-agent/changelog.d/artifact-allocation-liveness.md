### Fixed

- Prevented tool output saves from replaying old artifact IDs in large sessions. Individual managed reads no longer require the entire session to fit in a tree snapshot. If output storage fails, tools preserve their original outcome and report that the full text was not saved.
