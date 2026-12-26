/**
 * Protocol handler for artifact:// URLs.
 *
 * Resolves artifact IDs only against artifacts directories explicitly authorized
 * by the caller's ResolveContext. SSH output artifacts are marked untrusted so
 * ReadTool wraps the selected text after applying selectors and truncation.
 *
 * URL form:
 * - artifact://<id> - Full artifact content
 *
 * Pagination is handled by the read tool via offset/limit parameters.
 */
import type { Dir } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@gajae-code/utils";
import { findArtifactFilename } from "../session/artifact-filename";
import { authorizedArtifactsDirsFromContext } from "./registry-helpers";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext } from "./types";

export class ArtifactProtocolHandler implements ProtocolHandler {
	readonly scheme = "artifact";
	readonly immutable = true;

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const id = url.rawHost || url.hostname;
		if (!id) {
			throw new Error("artifact:// URL requires a numeric ID: artifact://0");
		}
		if (!/^\d+$/.test(id)) {
			throw new Error(`artifact:// ID must be numeric, got: ${id}`);
		}

		const dirs = authorizedArtifactsDirsFromContext(context);

		if (dirs.length === 0) {
			throw new Error("No session - artifacts unavailable");
		}

		const manager = context?.getArtifactManager?.();
		if (context?.getArtifactManager && !manager) throw new Error("Session artifact read is not authorized");
		const managed = manager?.getManagedStore() ? manager : undefined;
		const root = managed && path.resolve(managed.dir);
		const assertAuthority = () => {
			if (
				!managed ||
				!root ||
				!dirs.includes(root) ||
				context?.getArtifactManager?.() !== managed ||
				!context?.isArtifactManagerAuthorized?.(managed) ||
				!authorizedArtifactsDirsFromContext(context).includes(root)
			) {
				throw new Error("Session artifact read is not authorized");
			}
		};
		if (managed) assertAuthority();
		const captured = managed ? await managed.captureManagedRead(id) : null;
		if (managed && !captured) throw new Error(`artifact://${id} not found`);
		let foundPath = captured && root ? path.join(root, captured.filename) : undefined;
		let anyDirExists = !!captured;

		// Other roots can make a managed ID ambiguous, never supply its bytes.
		for (const dir of dirs) {
			if (dir === root) continue;
			let directory: Dir;
			try {
				directory = await fs.opendir(dir);
				anyDirExists = true;
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			const filename = await findArtifactFilename(directory, id, { alreadyFound: foundPath !== undefined });
			if (filename) foundPath = path.join(dir, filename);
		}

		if (!anyDirExists) {
			throw new Error("No artifacts directory found");
		}

		if (!foundPath) {
			throw new Error(`artifact://${id} not found`);
		}

		const source = captured ?? Bun.file(foundPath);
		const fullSize = source.size;
		const range = url.searchParams.get("range");
		let start = 0;
		let end = fullSize;
		if (range !== null) {
			const match = range.match(/^(\d+)(?:-(\d*))?$/);
			if (!match) throw new Error(`Invalid artifact range: ${range}`);
			start = Number(match[1]);
			end = match[2] ? Number(match[2]) + 1 : fullSize;
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end)
				throw new Error(`Invalid artifact range: ${range}`);
		}

		// Explicit ranges are applied before materialization and are not widened by
		// the default ceiling. Bare reads remain bounded so a large artifact cannot
		// unexpectedly allocate an unbounded string in the protocol handler.
		const boundedEnd = Math.min(fullSize, end);
		const MAX_ARTIFACT_READ_BYTES = 16 * 1024 * 1024;
		const truncated = range === null && fullSize > MAX_ARTIFACT_READ_BYTES;
		const endExclusive = truncated ? MAX_ARTIFACT_READ_BYTES : boundedEnd;
		let content: string;
		if ("readRange" in source) {
			assertAuthority();
			content = source.readRange({ start, endExclusive });
			assertAuthority();
		} else {
			content = await source.slice(start, endExclusive).text();
		}
		if (truncated) {
			content += `\n\n[Artifact truncated: first ${MAX_ARTIFACT_READ_BYTES} of ${fullSize} bytes shown; use ?range=start-end for a bounded slice.]`;
		}
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: foundPath,
			untrusted: path.basename(foundPath).endsWith(".ssh.log"),
		};
	}
}
