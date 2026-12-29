### Fixed

- A Claude account whose usage request is refused with HTTP 403, for example after its organization's plan lapsed, no longer keeps showing and ranking on its last known quota. The refusal is remembered for up to 24 hours, until a usage check succeeds or the account gets a new token, and automatic account selection tries that account after the others. The credential stays enabled. Auth-broker clients receive the refusal too, once both sides run this version.
