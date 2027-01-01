### Fixed

- Restrict `/goal drop --force` to human confirmation in a trusted local interactive session. It durably cancels Ultragoal, prevents continuation and requests termination of only the owned execution while preserving audit history without marking the goal complete. SDK clients cannot force a stop.
- Keep the Ultragoal stop fence effective when a session reopens under another config root: host evidence carries a key identifier and unverifiable stop markers fail closed instead of being treated as absent.
- Remove the public model-reachable Ultragoal cancellation helper and require a live human-stop session authority to publish a durable cancellation.
- Preserve newer same-goal resume or pause transitions when stale goal restoration cleanup finishes, instead of disabling or clearing the live controller state.
- Fence queued follow-up and queued-delivery turn admission behind the same human-stop publication and owned-work settlement check as direct prompts, so an unsettled force-drop cannot start another turn beside surviving goal-owned work.
- Serialize stopped-history resumption with stop publication and bind it to the stopped marker it observed, so an older message-publication handler cannot overwrite a newer force-drop marker with resumed.
- Authenticate every stop marker with one canonical workspace path so reopening the session through an equivalent symlink alias still honors the force-drop fence.
- Reject cwd rescope while the previous workspace carries an authenticated stopped-history fence, and retire pending inline-stop markers only when a later committed publication generation proves they predate it.
- Bind stopped-history resumption to the human-stop generation captured when a message is admitted, so a pre-stop message completing behind a contended canonical publication cannot clear a newer force-drop marker.
- Recheck scheduled cancellation and prompt generation after awaited continuation predicates, so an ordinary abort during overflow-retry admission cannot start a new model request.
