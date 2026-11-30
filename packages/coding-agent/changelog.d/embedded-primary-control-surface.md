### Added
- `createEmbeddedAgentSession({ primaryControlSurface: "cli" })` lets an application's own UI stay the session's primary control surface. Remote clients such as ACP then attach beside it without becoming its permission provider, and their close only detaches. The default stays `"sdk"`.
