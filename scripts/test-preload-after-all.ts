// Bun test disposes per-file isolates without emitting process exit events.
// Run the same process-owned cleanup at the file's lifecycle boundary.
import { afterAll } from "bun:test";
import { close as closeLogger, setTransports } from "../packages/utils/src/logger";
import { cleanupIsolatedTempDirs } from "./test-preload";

afterAll(async () => {
	// A test that logged leaves the lazily initialized log file opening in the
	// background; finish it first, or it recreates the removed log directory.
	await closeLogger();
	// Work a test left running can still log after this point, often because the
	// removal below makes it fail (a session claim reports its owners directory
	// changed). A file transport would reopen and recreate the removed log
	// directory, so stop writing log files for the rest of this file's isolate.
	setTransports({ console: false, file: false });
	cleanupIsolatedTempDirs();
});
