### Fixed

- A workspace-tree rescan that newly shows a file's size is embedded again. A file written within a second of a scan is listed by name only, because its age rounds to zero. The rescan that first shows its size was treated as unchanged and skipped, so the model never saw that size while the first tree stayed in context.
