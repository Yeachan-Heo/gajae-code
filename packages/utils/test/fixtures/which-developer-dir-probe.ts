// Prints where `$which` finds the named command from the current (project)
// directory. The env module loads first, as in the app: it copies the project
// `.env` into the process environment when Bun did not.
import "../../src/env";
import { $which } from "../../src/which";

console.log(JSON.stringify({ found: $which(process.argv[2] ?? "") }));
