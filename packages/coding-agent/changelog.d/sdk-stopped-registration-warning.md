### Fixed

- Stopping an SDK session while its optional broker registration is still in flight no longer logs a spurious "sdk broker registration unavailable" warning when that attempt then fails during teardown
