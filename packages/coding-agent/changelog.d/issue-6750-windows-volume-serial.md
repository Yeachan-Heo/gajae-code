### Fixed

- Windows managed session scopes revalidate a same-inode volume serial change against the stable Windows volume GUID instead of refusing deletion with `volume_identity_changed`; POSIX and volume-identity mismatches remain refused ([#6750](https://github.com/Yeachan-Heo/gajae-code/issues/6750))
