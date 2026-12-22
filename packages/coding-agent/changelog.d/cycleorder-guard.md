### Fixed

- Treat absent `cycleOrder`, `modelRoles`, and `modelTags` settings collections as empty when enumerating known roles, so legacy or partial settings no longer crash the model selector before it renders (#8711).