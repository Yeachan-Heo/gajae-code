### Changed

- `/model` now opens a Roles-first landing with a `Models` sidebar (`Roles <assigned>/<total>`, `All models`, providers) and a `Model roles` pane; Enter opens the searchable picker preselected to the role's exact assignment, applies to that role's draft only, and Escape returns unchanged. The separate Shift+R role-editor entry point was removed so fallback, thinking, clear, cycle, compaction and atomic save live in one flow.
- Bare `/modelpreset` opens a `Switch to model preset` list of saved presets with up/down, single Enter session switch and Escape cancel; `/modelpreset <name>` and `/model <preset>` continue to work.

### Fixed

- Role picker selection and Escape handling preserve provider-qualified duplicate model ids, no-match input, narrow-terminal truncation, and session versus saved-default behavior.
