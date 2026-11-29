### Features

- **Chat approval support for ralplan and deep-interview**: Users can now approve execution by sending a direct chat message containing an approval phrase (e.g., "approve", "execute") while an execution approval gate is pending, in addition to the structured ask-based approval. Supports approval phrases in multiple languages including English, Korean, Chinese, and Japanese. Chat approval records the message entry ID and transcript hash to maintain the same security boundary as ask-based approval.

### Minor Changes

- Updated ralplan SKILL.md to document chat approval as an alternative to structured ask-based approval
- Updated deep-interview SKILL.md to document chat approval availability
- Added approval phrase detection module with multilingual support
- Added chat approval recording handler that integrates with existing approval state management
