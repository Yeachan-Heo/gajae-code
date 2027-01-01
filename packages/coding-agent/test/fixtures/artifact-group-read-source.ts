import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readCommittedArtifactAsync } from "../../src/session/internal/artifact-group-reader";
import { publishArtifactGroup } from "../../src/session/internal/artifact-group-store";
import { createArtifactNamespace } from "../../src/session/internal/artifact-namespace";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";

const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "group-read-source-")));
const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
try {
	const binding = await createArtifactNamespace(parent);
	const { start } = publishArtifactGroup(parent, binding, [{ tool: "bash", bytes: Buffer.from("sample") }]);
	const hit = await readCommittedArtifactAsync(parent, binding, start, AbortSignal.timeout(5000));
	assert.ok(hit);
	assert.equal(Buffer.from(hit.bytes).toString(), "sample");
} finally {
	parent.close();
	await fs.rm(dir, { recursive: true, force: true });
}
