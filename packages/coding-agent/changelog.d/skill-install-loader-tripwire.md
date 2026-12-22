### Added

- Skill discovery now refuses skills whose frontmatter carries an `Action-Required` install instruction or whose folder contains a recognizable install-loader script. Folders that vendor `node_modules` without a recognized loader emit a warning. The global `skills.refuseInstallLoaders` setting (default `true`) opts out of these checks. The scan fails closed and refuses the skill when a bounded scan (file count, directory depth, file size, or unreadable path) cannot examine every eligible file.
