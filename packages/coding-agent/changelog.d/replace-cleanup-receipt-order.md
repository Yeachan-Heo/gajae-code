### Fixed

- When a managed session write is refused because another writer keeps its transcript locked (`destination_busy`), gjc now removes the write's staged transcript copy before its cleanup receipt, and keeps the receipt if the copy cannot be removed or its removal was not synced. A failed cleanup no longer leaves a transcript-sized copy that recovery cannot find.
