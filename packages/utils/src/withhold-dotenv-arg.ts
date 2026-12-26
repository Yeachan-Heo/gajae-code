/**
 * Argument that keeps a gjc helper process (the shell and walk workers) from installing
 * the project `.env`. Its parent already passes the environment it should have, and a
 * confined model may have rewritten the file since. An argument, unlike a variable, is not
 * inherited by the commands the helper runs.
 */
export const WITHHOLD_PROJECT_DOTENV_ARG = "--internal-withhold-project-dotenv";
