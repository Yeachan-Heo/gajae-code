### Fixed

- gjc no longer keeps replacing its SDK broker when the project's `.env` repeats a value from your own env files, as it always does when gjc starts in your home directory and `~/.env` exists. The broker took values it had read from those files itself for project values passed on by the launcher, so it was stopped about 30 seconds after it started and sessions logged `sdk broker registration unavailable`. A value that the launcher did pass on is still refused.
