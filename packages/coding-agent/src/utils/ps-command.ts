/**
 * The `ps` gjc runs to read process identity. Opening a session runs it, before a confined
 * session can be refused, so on macOS it is never looked up in a `PATH` the model may
 * control. Other systems, which have no confined sessions, keep `ps` in different places.
 */
export const PS_COMMAND = process.platform === "darwin" ? "/bin/ps" : "ps";
