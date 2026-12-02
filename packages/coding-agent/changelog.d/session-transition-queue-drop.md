### Fixed

- A context clear or `/new` that fails before it takes effect no longer leaves queued steering, follow-up or hidden next-turn messages in place after reporting them to SDK clients as removed. Those messages used to run on the next turn without their SDK owner; they are now dropped at the moment they are reported removed.
