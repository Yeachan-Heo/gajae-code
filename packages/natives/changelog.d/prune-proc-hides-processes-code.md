### Changed

- `pruneFileLock` answers `in_use` with the new code `proc_hides_processes` for a `/proc` mounted with `hidepid=`/`subset=pid`, which it previously reported as `process_list_unreadable`. `process_list_unreadable` now means only that the process list could not be read.
