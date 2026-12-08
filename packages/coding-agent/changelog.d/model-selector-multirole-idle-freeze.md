### Fixed

- `/model` selector now closes before awaiting idle when a multi-role pick including DEFAULT is made while the agent is awaiting idle between turns. Previously the selector would remain mounted and inert until the turn completed (#8162).
