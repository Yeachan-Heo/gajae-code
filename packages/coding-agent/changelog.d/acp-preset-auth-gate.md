### Fixed

- A prompt sent over ACP is no longer refused with "Model preset has no usable provider credentials" while the host would run it. The profile list now judges non-default roles the way preset activation does (a qualified role only has to exist in the catalog), reports a credential state it could not read as unknown instead of unavailable, and the ACP gate asks the host again before refusing a prompt instead of replaying the answer recorded at load time. A preset with no usable credentials is still refused.
