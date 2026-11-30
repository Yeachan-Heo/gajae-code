### Fixed

- A session append that is refused before it writes (for example by the managed transcript's expected-identity fence, or because another process owns the session) no longer leaves side effects behind. The message no longer reports an entry id that never reached the transcript, a pending session-title regeneration is no longer cancelled, and the session's revision counters return to their values before the attempt. An append whose write may have landed still keeps its entry, entry id and side effects.
