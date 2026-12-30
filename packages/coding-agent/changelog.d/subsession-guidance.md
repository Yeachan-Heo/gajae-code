### Changed

- Default agent guidance now prefers the `subsession` tool over shell-launched `gjc`/`gjc -p` for persistent or externally attachable delegated work, while keeping Task/subagent for lightweight in-process delegation. Updated the system prompt, bash/task/subsession tool prompts, master-mode guidance, `docs/extragoal-skill-template.md`, and the tool/attach documentation so there is one Agent Hub entry model and no stale parallel-UI instructions.
