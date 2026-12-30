### Fixed

- Windows managed session scopes revalidate a same-inode volume serial change against the stable Windows volume GUID instead of refusing deletion with `volume_identity_changed`; POSIX and volume-identity mismatches remain refused ([#6750](https://github.com/Yeachan-Heo/gajae-code/issues/6750))
- Windows managed-scope identity checks capture, persist, and compare the full `FILE_ID_INFO.FileId`; ReFS fails closed when that full identifier is unavailable, including for legacy persisted identities
- Task-artifact owner restoration accepts a legacy sign-extended Windows serial only when it decodes to the current volume serial, and rewrites the persisted locator canonically without weakening volume-GUID checks for real serial changes ([#6750](https://github.com/Yeachan-Heo/gajae-code/issues/6750))
- Managed tombstone replay refuses Windows targets whose persisted volume GUID does not match the live scope or transcript directory, even when the numeric serial and file identity match ([#6750](https://github.com/Yeachan-Heo/gajae-code/issues/6750))
- Legacy base-format task-artifact owner deletion evidence without a volume GUID reconciles with freshly captured same-volume evidence so prepared and artifacts-removed retirements can continue after restart ([#6750](https://github.com/Yeachan-Heo/gajae-code/issues/6750))
