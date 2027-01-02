### Added
- Close a workspace from its right-click menu, or from the keyboard (ContextMenu / Shift+F10). Closing hides the workspace and its conversations without deleting the directory or any session, and it stops a turn that is still running; opening the same folder again restores the same workspace and conversations.
- Reorder workspaces by dragging them, or with the same menu's move items. The order is stored by the host, so it survives a restart, and the insertion line shows the edge the item will land on.
- Show the builtin `todo_write` list above the composer as a collapsed progress line that expands into the reported phases and tasks.
- Show the `goal` tool's objective and status with only the actions that state allows, instead of reading raw goal output.
- Search the sidebar by workspace name or conversation title. A search lists every match without paging, and clearing it brings back the earlier pages and folded workspaces.
- With a workspace open and no conversation selected, the empty view offers `New conversation`. With several workspaces open, it offers one button per workspace, each naming its workspace.

### Changed
- Each workspace lists five conversations, with a `Show more` button that appends up to five at a time and a `Show less` button that returns an expanded list to its first page. The conversation you are reading is always listed. A workspace that is being closed leaves the list immediately, and reopening the same folder restores it once the close has finished.
- Conversations are listed in the order the terminal's `/resume` uses: starred first, then by most recent activity, keeping the previous reverse catalog order on ties. A status change never moves a row, and a row that has keyboard focus keeps it when activity moves the row. Selecting a conversation more than two pages down no longer stretches the list down to it; the row is pinned below the first page instead.
- Returning to the window within five seconds of the last check now checks again once the five seconds are up, instead of missing conversations the terminal just created. There is still no periodic polling.
- Keep titles and the new conversation button visible at the minimum window size. Workspace and conversation actions are reachable from visible menus and the keyboard.
- Use numbered agent task headings and readable local times and status labels, with technical identifiers behind details. Route HTTPS links through the desktop opener and keep native editing menus available.

### Fixed
- Exclude the design showcase's example strings and styles from the production bundle as well as its components.
- Retry a failed connection without resending prompts. A stopped host instead explains how to reopen the app.
- Keep approval and question gates open on Escape and backdrop clicks; withdrawing an answerable gate requires confirmation. Show one negative action for confirmation questions.
- Label settings inputs, improve field and text contrast, show model search focus, and keep dropdowns inside the window.
