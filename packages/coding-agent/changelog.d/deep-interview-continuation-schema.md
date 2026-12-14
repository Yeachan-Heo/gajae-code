### Fixed

- Keep Deep Interview question metadata available during automatic continuation while prompt cleanup refreshes workflow state. Reject `gjc deep-interview` seeds that would erase recorded answers, reset a later phase, overwrite corrupt state, or reactivate an inactive interview.
