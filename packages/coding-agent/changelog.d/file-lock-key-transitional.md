### Fixed
- File-lock local keys now resolve only the parent directory and join the lock basename, so a lock entry renamed to a `.removing` transition by another holder cannot change the key used for acquisition, release, or retained staging cleanup (#8472).
