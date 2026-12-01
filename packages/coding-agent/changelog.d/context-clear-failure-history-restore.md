### Fixed

- A context clear that fails before it takes effect no longer leaves messages in the live conversation that the transcript does not hold. The clear aborts the running turn without persisting what the abort delivers, such as a background IRC exchange admitted into that turn; after a failed clear those messages stayed in the live context and were lost on restart. The live conversation is now put back as it was before the clear began, so the next turn sends what a restart would.
