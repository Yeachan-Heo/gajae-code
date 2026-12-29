/** Resolve numeric artifact IDs only within the current, explicitly authorized roots. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findArtifactFilename } from "../session/artifact-filename";
import { bindArtifactRoot, type ExplicitArtifactRead, openVerifiedArtifact } from "../session/internal/artifact-reader";
import { assertManagedDirectoryRoot } from "../session/internal/managed-session-storage";
import { authorizedArtifactsDirsFromContext } from "./registry-helpers";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext } from "./types";

const MAX_ARTIFACT_READ_BYTES = 16 * 1024 * 1024;

export class ArtifactProtocolHandler implements ProtocolHandler {
	readonly scheme = "artifact";
	readonly immutable = true;

	/** Keep the exact generation available to consumers that must not reopen sourcePath. */
	async capture(url: InternalUrl, context?: ResolveContext) {
		const id = url.rawHost || url.hostname;
		if (!id) throw new Error("artifact:// URL requires a numeric ID: artifact://0");
		if (!/^\d+$/.test(id)) throw new Error(`artifact:// ID must be numeric, got: ${id}`);
		const dirs = authorizedArtifactsDirsFromContext(context);
		if (dirs.length === 0) throw new Error("No session - artifacts unavailable");
		const managed = context?.managedArtifactReader;
		const root = managed && path.resolve(managed.root);
		const bindings = dirs.filter(dir => dir !== root).map(dir => ({ dir, binding: bindArtifactRoot(dir) }));
		const assertAuthority = () => {
			const current = authorizedArtifactsDirsFromContext(context);
			if (
				(root && !dirs.includes(root)) ||
				current.length !== dirs.length ||
				!dirs.every(dir => current.includes(dir))
			)
				throw new Error("Session artifact read is not authorized");
			managed?.assertAuthorized();
			for (const { dir, binding } of bindings) {
				if (binding) assertManagedDirectoryRoot(binding);
				else if (bindArtifactRoot(dir)) throw new Error("artifact_root_changed");
			}
		};
		assertAuthority();
		const captured = managed ? await managed.capture(id) : null;
		let explicit: ExplicitArtifactRead | undefined;
		let foundPath = captured && root ? path.join(root, captured.filename) : undefined;
		// A secondary root can make a managed result ambiguous but never supply its bytes.
		for (const { dir, binding } of bindings) {
			if (!binding) continue;
			let filename: string | undefined;
			try {
				filename = await findArtifactFilename(await fs.opendir(dir), id, {
					alreadyFound: foundPath !== undefined,
				});
			} catch (error) {
				// A rename can race opendir itself. Prefer the authority failure
				// over a transient lookup error from the displaced directory.
				assertAuthority();
				throw error;
			}
			assertManagedDirectoryRoot(binding);
			if (!filename) continue;
			foundPath = path.join(dir, filename);
			if (!managed) {
				assertAuthority();
				explicit = openVerifiedArtifact(binding, filename);
			}
		}
		if (!managed && !bindings.some(entry => entry.binding)) throw new Error("No artifacts directory found");
		if (!foundPath || (!captured && !explicit)) throw new Error(`artifact://${id} not found`);
		const size = captured?.size ?? explicit!.size;
		assertAuthority();
		const readBytes = (start: number, endExclusive: number) => {
			assertAuthority();
			const content = captured
				? captured.readBytes({ start, endExclusive })
				: explicit!.readRange(start, endExclusive - start);
			assertAuthority();
			return content;
		};
		return {
			sourcePath: foundPath,
			size,
			readBytes,
			validate() {
				readBytes(0, 0);
			},
			close() {
				explicit?.close();
			},
		};
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const artifact = await this.capture(url, context);
		const { size, sourcePath: foundPath } = artifact;
		const range = url.searchParams.get("range");
		let start = 0;
		let end = size;
		if (range !== null) {
			const match = range.match(/^(\d+)(?:-(\d*))?$/);
			if (!match) throw new Error(`Invalid artifact range: ${range}`);
			start = Number(match[1]);
			end = match[2] ? Number(match[2]) + 1 : size;
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end)
				throw new Error(`Invalid artifact range: ${range}`);
		}
		const truncated = range === null && size > MAX_ARTIFACT_READ_BYTES;
		const endExclusive = truncated ? MAX_ARTIFACT_READ_BYTES : Math.min(size, end);
		start = Math.min(start, size);
		let content = new TextDecoder().decode(artifact.readBytes(start, endExclusive));
		if (context?.bindArtifactDelivery) context.bindArtifactDelivery(artifact.validate);
		else artifact.close();
		if (truncated)
			content += `\n\n[Artifact truncated: first ${MAX_ARTIFACT_READ_BYTES} of ${size} bytes shown; use ?range=start-end for a bounded slice.]`;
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
