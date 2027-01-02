### Fixed
- Releasing a conversation in the moment after a background job its turn waited for has ended, and before that job's result starts its turn, asks first instead of releasing at once and dropping the result. The app also no longer lets go of or reloads such a conversation on its own in that moment.
