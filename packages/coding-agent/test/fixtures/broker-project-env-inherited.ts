/** The environment this process was started with, before `@gajae-code/utils/env` fills it from `.env` files. */
export const inherited = { ...process.env };
