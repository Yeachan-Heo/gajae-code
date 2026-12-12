### Fixed

- Suppress notification daemon attachment and identity-header publication for sessions opted out via `GJC_NOTIFICATIONS=0`, `GJC_NOTIFY=off`, or non-eligible host scopes across ordinary and SDK lifecycle sessions (#8383). Restart older SDK processes after upgrading: the v5 session index prevents older daemons from reading new registrations.
