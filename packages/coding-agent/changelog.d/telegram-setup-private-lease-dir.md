### Fixed

- Telegram setup now keeps its pairing lease locks in a per-user temp directory it verifies is a real directory, owned by the current user, with no group or other access. It refuses a pre-created symlink or foreign directory at that path instead of writing lock files through it.
