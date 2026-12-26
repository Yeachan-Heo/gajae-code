import * as fs from "node:fs";
import { FileSessionStorage } from "../../src/session/session-storage";

const marker = process.env.GJC_TEST_HOST_STORAGE_IMPORT_MARKER;
if (marker) fs.writeFileSync(marker, "imported");

export function createSessionStorage(): FileSessionStorage {
	return new FileSessionStorage();
}
