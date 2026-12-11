### Fixed

- Pull a long turn back to the user's language when the model drifts into English. When the user writes in Korean, Japanese or Chinese and a progress note before tool calls comes out in English, the agent appends one `response_language` system reminder to that call's tool result. The model then writes its next notes in the user's language, with no interrupt or retry. If the model stays in English after the reminder, the reminders stop, so a user who asked for English keeps it. Sub-sessions are not checked.
