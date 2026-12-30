### Added
- Let SDK hosts list project and explicit-directory sessions without taking a writer claim and fork complete captured transcripts into an owned destination.
- Expose the original file identity from a captured fork's writer through `SessionManager.getForkPublication()` without rereading a possibly replaced destination.
