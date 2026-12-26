### Removed

- Removed the read-only Sessions dashboard and its `app.session.dashboard` command-palette action. Use `/resume` to browse and resume sessions; `/session` is unchanged.

### Breaking Changes

- Removed the `@gajae-code/coding-agent/modes/components/sessions-dashboard` package subpath and its `SessionsDashboardComponent` export; the subpath is now explicitly blocked in the package export map
