/**
 * Execute planned migration actions.
 *
 * Consumes the planner's actions unchanged and performs only `create`/`update`
 * operations. It never re-plans. Writes are not transactional: on a write error
 * the offending action flips to `failed_io`, already-written actions remain, and
 * remaining actions still run (no rollback). Dry-run never calls this.
 */
import * as nodeCrypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exactReplacePath, type NativeExactFileIdentity } from "@gajae-code/natives";
import { getTrustedHomeDir } from "@gajae-code/utils";
import { upsertMCPServer } from "../runtime-mcp/config-writer";
import {
	type AgentTransactionMarker,
	agentStagedFilePath,
	assertSafeAgentTransactionDirectory,
	cleanupRetainedAgentTransaction,
	cleanupUnmarkedAgentStages,
	flushAgentTransactionDirectory,
	publishStagedFileNoReplace,
	removeAgentTransactionMarker,
	restoreRetainedAgentPredecessor,
	withAgentStagingDirectoryLock,
	withAgentTransactionLock,
	writeAgentTransactionMarker,
} from "./agent-transaction";
import {
	applyRestrictiveWindowsStageAcl,
	copyExtendedAttributes,
	posixFileMetadataSha256,
	preflightWindowsEncryption,
	preflightWindowsSecurityDescriptor,
} from "./fs-metadata";
import type { MigrateAction } from "./types";

function trustedSkillDestinationBase(destination: string): string {
	const skillDir = path.dirname(path.resolve(destination));
	const skillsRoot = path.dirname(skillDir);
	const scopeRoot = path.dirname(skillsRoot);
	return path.basename(scopeRoot) === ".gjc" ? path.dirname(scopeRoot) : scopeRoot;
}

async function captureExactFileIdentity(file: string, label: string): Promise<NativeExactFileIdentity> {
	const [bytes, stat, parent] = await Promise.all([
		fs.readFile(file),
		fs.lstat(file, { bigint: true }),
		fs.stat(path.dirname(file), { bigint: true }),
	]);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
	return {
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		parentDev: parent.dev,
		parentIno: parent.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		sha256: nodeCrypto.createHash("sha256").update(bytes).digest("hex"),
	};
}

/** Publish agent repairs only after their complete contents have reached disk. */
async function atomicWriteFileNoFollow(destination: string, content: string, expectedContent?: string): Promise<void> {
	const original = await fs.lstat(destination);
	if (!original.isFile() || original.isSymbolicLink()) throw new Error("agent destination is not a regular file");
	if (expectedContent !== undefined && (await fs.readFile(destination, "utf-8")) !== expectedContent) {
		throw new Error("agent destination changed after planning; rerun migration");
	}
	const expectedHash =
		expectedContent === undefined ? undefined : nodeCrypto.createHash("sha256").update(expectedContent).digest("hex");
	const destinationSnapshot =
		expectedHash === undefined ? undefined : await captureExactFileIdentity(destination, "agent destination");
	if (destinationSnapshot && destinationSnapshot.sha256 !== expectedHash) {
		throw new Error("agent destination changed after planning; rerun migration");
	}
	if (expectedContent !== undefined) {
		// Transaction markers drive recovery cleanup; reject unsafe directories before
		// creating a marker or publishing a replacement.
		await assertSafeAgentTransactionDirectory(destination);
	}
	// Establish Windows EFS and descriptor access before creating any staging file.
	let windowsDescriptorReadable = true;
	if (process.platform === "win32") {
		preflightWindowsEncryption(destination);
		windowsDescriptorReadable = preflightWindowsSecurityDescriptor(destination);
	}
	return withAgentStagingDirectoryLock(path.dirname(destination), async () => {
		if (process.platform === "win32" && !windowsDescriptorReadable) {
			// Reading a SACL requires SeSecurityPrivilege. The in-place rewrite below
			// preserves the destination descriptor but cannot be journaled, so it is
			// valid only for an explicit forced rewrite. Automatic repairs must fail
			// closed instead of exposing an interrupted truncate that restart cannot
			// recognize as a recovery state.
			if (expectedContent !== undefined) {
				throw new Error(
					"refusing automatic agent repair without transaction recovery: the destination security descriptor cannot be read without SeSecurityPrivilege; rerun with sufficient privileges or use --force",
				);
			}
			// Preserve the existing destination descriptor exactly by updating its
			// inode in place instead of publishing a replacement without SACL-read
			// privilege.
			const currentContent = await fs.readFile(destination, "utf-8");
			if (expectedContent !== undefined && currentContent !== expectedContent) {
				throw new Error("agent destination changed after planning; rerun migration");
			}
			const handle = await fs.open(destination, fsSync.constants.O_WRONLY | fsSync.constants.O_NOFOLLOW);
			try {
				const stat = await handle.stat({ bigint: true });
				if (
					!stat.isFile() ||
					(destinationSnapshot && (stat.dev !== destinationSnapshot.dev || stat.ino !== destinationSnapshot.ino))
				) {
					throw new Error("agent destination changed after planning; rerun migration");
				}
				await handle.truncate(0);
				await handle.writeFile(content, "utf-8");
				await handle.sync();
			} finally {
				await handle.close();
			}
			await flushAgentTransactionDirectory(path.dirname(destination));
			return;
		}
		// Acquire the durability handle before publication, so access failures leave the original intact.
		const directory =
			process.platform === "win32" ? undefined : await fs.open(path.dirname(destination), fsSync.constants.O_RDONLY);
		const tempFile = agentStagedFilePath(destination);
		let preserveTemp = false;
		try {
			const handle = await fs.open(
				tempFile,
				fsSync.constants.O_WRONLY |
					fsSync.constants.O_CREAT |
					fsSync.constants.O_EXCL |
					fsSync.constants.O_NOFOLLOW,
				0o600,
			);
			try {
				if (process.platform === "win32") applyRestrictiveWindowsStageAcl(tempFile);
				await handle.writeFile(content, "utf-8");
				if (process.platform !== "win32") {
					const staged = await handle.stat();
					if (staged.uid !== original.uid || staged.gid !== original.gid) {
						try {
							await handle.chown(original.uid, original.gid);
						} catch (error) {
							throw new Error(`failed to preserve destination ownership: ${(error as Error).message}`);
						}
						const preserved = await handle.stat();
						if (preserved.uid !== original.uid || preserved.gid !== original.gid) {
							throw new Error(
								"failed to preserve destination ownership: staged inode ownership does not match destination",
							);
						}
					}
				}
				copyExtendedAttributes(destination, tempFile, handle.fd);
				// Re-read the destination mode at commit time. An external chmod after
				// the initial lstat must never be undone by restoring a broader staged
				// mode, so intersect: the staged file can narrow but never widen.
				const currentDestination = await fs.lstat(destination, { bigint: true });
				if (!currentDestination.isFile() || currentDestination.isSymbolicLink()) {
					throw new Error("agent destination is not a regular file");
				}
				const committedMode = original.mode & 0o777 & Number(currentDestination.mode & 0o777n);
				await handle.chmod(committedMode);
				await handle.sync();
			} finally {
				await handle.close();
			}
			if (expectedContent !== undefined && expectedHash !== undefined && destinationSnapshot) {
				await cleanupRetainedAgentTransaction(destination);
				const sourceIdentity = await captureExactFileIdentity(tempFile, "staged agent replacement");
				const destinationIdentity = destinationSnapshot;
				const marker: AgentTransactionMarker = {
					version: 1,
					destination: path.basename(destination),
					destinationDev: destinationIdentity.dev.toString(),
					destinationIno: destinationIdentity.ino.toString(),
					destinationSha256: expectedHash,
					sourceDev: sourceIdentity.dev.toString(),
					sourceIno: sourceIdentity.ino.toString(),
					sourceSha256: nodeCrypto.createHash("sha256").update(content, "utf8").digest("hex"),
					...(process.platform === "linux" || process.platform === "darwin"
						? { sourceMetadataSha256: posixFileMetadataSha256(tempFile) }
						: {}),
					stagedName: path.basename(tempFile),
				};
				let markerWritten = false;
				let keepMarker = false;
				let markerPath: string | undefined;
				try {
					markerPath = await writeAgentTransactionMarker(destination, marker);
					markerWritten = true;
					// Make the recovery marker durable before the replacement can strand a
					// retained predecessor without a marker after a Windows interruption.
					await flushAgentTransactionDirectory(path.dirname(destination), directory);
					// Identity-checked atomic exchange: an edit after the snapshot above makes
					// the native exchange reject instead of overwriting the newer document.
					const replaced = exactReplacePath(tempFile, destination, sourceIdentity, destinationIdentity);
					if (!replaced.ok) {
						if (
							replaced.detachedPath ||
							replaced.retainedSuccessorPath ||
							replaced.retainedPlaceholderPath ||
							replaced.retainedUnknownPath
						) {
							preserveTemp = true;
							keepMarker = true;
						}
						if (replaced.code === "identity_mismatch") {
							throw new Error("agent destination changed during repair; rerun migration");
						}
						if (replaced.code === "atomic_unavailable") {
							throw new Error(
								"conditional agent replacement is unavailable; restore the existing document or use --force",
							);
						}
						throw new Error(`conditional agent replacement failed: ${replaced.code ?? "unknown"}`);
					}
					// Make the destination publication durable before cleanup retires the
					// retained predecessor and transaction recovery state.
					keepMarker = true;
					await flushAgentTransactionDirectory(path.dirname(destination), directory);
					// Reconcile the scrubbed predecessor quarantine and other native residue
					// before retiring the marker. A cleanup failure keeps the marker so a retry
					// can finish reconciliation instead of orphaning the residue.
					await cleanupRetainedAgentTransaction(destination);
					keepMarker = false;
				} finally {
					if (markerWritten && !keepMarker && markerPath) await removeAgentTransactionMarker(markerPath);
				}
				return;
			}
			const current = await fs.lstat(destination);
			if (
				!current.isFile() ||
				current.isSymbolicLink() ||
				current.ino !== original.ino ||
				current.dev !== original.dev ||
				current.mtimeMs !== original.mtimeMs ||
				current.ctimeMs !== original.ctimeMs
			) {
				throw new Error("agent destination changed during repair");
			}
			await fs.rename(tempFile, destination);
			await flushAgentTransactionDirectory(path.dirname(destination), directory);
		} finally {
			try {
				if (!preserveTemp) await fs.rm(tempFile, { force: true });
			} finally {
				await directory?.close();
			}
		}
	});
}

/** Publish a new agent file atomically without overwriting a destination that appeared first. */
async function atomicCreateFileNoFollow(destination: string, content: string): Promise<void> {
	return withAgentStagingDirectoryLock(path.dirname(destination), async () => {
		// Acquire the durability handle before publication, so access failures leave no destination behind.
		const directory =
			process.platform === "win32" ? undefined : await fs.open(path.dirname(destination), fsSync.constants.O_RDONLY);
		const tempFile = agentStagedFilePath(destination);
		try {
			const handle = await fs.open(
				tempFile,
				fsSync.constants.O_WRONLY |
					fsSync.constants.O_CREAT |
					fsSync.constants.O_EXCL |
					fsSync.constants.O_NOFOLLOW,
				0o666,
			);
			try {
				await handle.writeFile(content, "utf-8");
				await handle.sync();
			} finally {
				await handle.close();
			}
			await publishStagedFileNoReplace(tempFile, destination);
			await fs.rm(tempFile, { force: true });
			await flushAgentTransactionDirectory(path.dirname(destination), directory);
		} finally {
			try {
				await fs.rm(tempFile, { force: true });
			} finally {
				await directory?.close();
			}
		}
	});
}

async function ensureRealDirectoryPathNoFollow(
	directory: string,
	trustedBase: string,
	label = "skill destination",
	createMissing = true,
	mode?: number,
): Promise<void> {
	const resolvedBase = path.resolve(trustedBase);
	const resolvedDirectory = path.resolve(directory);
	const relative = path.relative(resolvedBase, resolvedDirectory);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`${label} escapes trusted base: ${resolvedDirectory}`);
	}

	const baseStat = await fs.stat(resolvedBase);
	if (!baseStat.isDirectory()) {
		throw new Error(`${label} base is not a directory: ${resolvedBase}`);
	}

	let current = resolvedBase;
	for (const part of relative.split(path.sep).filter(part => part && part !== ".")) {
		current = path.join(current, part);
		try {
			const stat = await fs.lstat(current);
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				throw new Error(`${label} ancestor is not a real directory: ${current}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			// A missing project `.gjc` is created by the MCP writer (mode 0o700).
			// Do not mkdir here, or that mode is lost. An existing symlink still fails above.
			if (!createMissing) return;
			await fs.mkdir(current, mode === undefined ? undefined : { mode });
			const stat = await fs.lstat(current);
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				throw new Error(`${label} ancestor is not a real directory: ${current}`);
			}
		}
	}
}

async function writeSkillFileNoFollow(destination: string, content: string): Promise<void> {
	const skillDir = path.dirname(destination);
	await ensureRealDirectoryPathNoFollow(skillDir, trustedSkillDestinationBase(destination));
	const handle = await fs.open(
		destination,
		fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC | fsSync.constants.O_NOFOLLOW,
		0o666,
	);
	try {
		await handle.writeFile(content, "utf-8");
	} finally {
		await handle.close();
	}
}

async function ensureInstructionDirectory(
	directory: string,
	project: boolean,
	label = "instruction destination",
	createMissing = true,
): Promise<void> {
	let trustedBase = path.dirname(directory);
	if (!project) {
		const home = path.resolve(getTrustedHomeDir());
		const resolvedDirectory = path.resolve(directory);
		const relative = path.relative(home, resolvedDirectory);
		const isWithinHome =
			relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
		if (isWithinHome) {
			trustedBase = home;
		} else {
			let current = path.dirname(resolvedDirectory);
			while (true) {
				try {
					const stat = await fs.lstat(current);
					if (!stat.isDirectory() || stat.isSymbolicLink()) {
						throw new Error(`user ${label} ancestor is not a real directory: ${current}`);
					}
					trustedBase = current;
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					const parent = path.dirname(current);
					if (parent === current) throw error;
					current = parent;
				}
			}
		}
	}
	await ensureRealDirectoryPathNoFollow(directory, trustedBase, label, createMissing, 0o700);
}

async function writeInstructionFileNoFollow(destination: string, content: string, project: boolean): Promise<void> {
	await ensureInstructionDirectory(path.dirname(destination), project);
	const handle = await fs.open(
		destination,
		fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC | fsSync.constants.O_NOFOLLOW,
		0o666,
	);
	try {
		await handle.writeFile(content, "utf-8");
	} finally {
		await handle.close();
	}
}

async function ensureAgentDestinationDirectoryNoFollow(
	destination: string,
	project: boolean,
	createMissing = true,
): Promise<void> {
	await ensureAgentDirectoryNoFollow(path.dirname(destination), project, createMissing);
}

/**
 * Validate an agent directory chain without following links. Stage cleanup uses
 * this with `createMissing = false` so a project `.gjc` symlink fails before any
 * stage scan or deletion reaches the resolved target.
 */
async function ensureAgentDirectoryNoFollow(
	destinationDirectory: string,
	project: boolean,
	createMissing: boolean,
): Promise<void> {
	if (project) {
		const agentRoot = path.dirname(path.dirname(destinationDirectory));
		// Validate the whole chain in one pass: a missing ancestor must not let a
		// deeper symlink slip through, and stage cleanup must never create it.
		await ensureRealDirectoryPathNoFollow(
			destinationDirectory,
			path.dirname(agentRoot),
			"agent destination",
			createMissing,
			0o700,
		);
	} else {
		await ensureInstructionDirectory(destinationDirectory, false, "agent destination", createMissing);
	}
}

async function writeAgentFileNoFollow(
	destination: string,
	content: string,
	project: boolean,
	createOnly: boolean,
	expectedContent?: string,
): Promise<void> {
	await ensureAgentDestinationDirectoryNoFollow(destination, project);
	if (createOnly) {
		await atomicCreateFileNoFollow(destination, content);
	} else {
		// Update existing: use atomic rename for crash-safety
		await atomicWriteFileNoFollow(destination, content, expectedContent);
	}
}

/** Generated hook modules live beside the agent's own hooks, so they use the same no-follow rules. */
async function writeHookModuleNoFollow(destination: string, content: string, createOnly: boolean): Promise<void> {
	await ensureInstructionDirectory(path.dirname(destination), false, "hook destination");
	const handle = await fs.open(
		destination,
		createOnly
			? fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_NOFOLLOW
			: fsSync.constants.O_WRONLY |
					fsSync.constants.O_CREAT |
					fsSync.constants.O_TRUNC |
					fsSync.constants.O_NOFOLLOW,
		0o666,
	);
	try {
		await handle.writeFile(content, "utf-8");
	} finally {
		await handle.close();
	}
}

async function writeCommandFileNoFollow(
	destination: string,
	content: string,
	name: string,
	project: boolean,
	createOnly: boolean,
): Promise<void> {
	const destinationDirectory = path.dirname(destination);
	if (project) {
		const nameParts = name.split(":");
		let commandsRoot = destinationDirectory;
		for (let index = 1; index < nameParts.length; index++) commandsRoot = path.dirname(commandsRoot);
		const agentRoot = path.dirname(commandsRoot);
		await ensureRealDirectoryPathNoFollow(
			agentRoot,
			path.dirname(agentRoot),
			"slash command destination",
			true,
			0o700,
		);
		await ensureRealDirectoryPathNoFollow(commandsRoot, agentRoot, "slash command destination", true, 0o700);
		await ensureRealDirectoryPathNoFollow(
			destinationDirectory,
			commandsRoot,
			"slash command destination",
			true,
			0o700,
		);
	} else {
		await ensureInstructionDirectory(destinationDirectory, false, "slash command destination");
	}

	const handle = await fs.open(
		destination,
		fsSync.constants.O_WRONLY |
			fsSync.constants.O_CREAT |
			fsSync.constants.O_TRUNC |
			fsSync.constants.O_NOFOLLOW |
			(createOnly ? fsSync.constants.O_EXCL : 0),
		0o666,
	);
	try {
		await handle.writeFile(content, "utf-8");
	} finally {
		await handle.close();
	}
}

function agentActionRequiresStageCleanup(action: MigrateAction): boolean {
	if (action.type !== "agent" || !action.destination) return false;
	if (action.operation === "create" || action.operation === "update") return true;
	if (!action.agent) return false;
	const reconciles = Boolean(
		action.agent.syncDirectory || action.agent.recoverRetained || action.agent.cleanupRetained,
	);
	return (
		reconciles &&
		(action.operation === "skip" || (action.operation === "fail" && action.agent.recoverRetained !== undefined))
	);
}

export async function executeActions(
	actions: MigrateAction[],
	options?: { project?: boolean },
): Promise<MigrateAction[]> {
	const agentDirectories = new Set<string>();
	for (const action of actions) {
		if (!agentActionRequiresStageCleanup(action) || !action.destination) continue;
		agentDirectories.add(path.dirname(path.resolve(action.destination)));
	}
	const stageCleanupErrors = new Map<string, Error>();
	for (const directory of agentDirectories) {
		try {
			// Validate every destination ancestor without following links before
			// scanning stages. A project `.gjc` symlink must fail here, before the
			// stage deletion reaches the resolved target.
			await ensureAgentDirectoryNoFollow(directory, options?.project ?? false, false);
			await cleanupUnmarkedAgentStages(directory);
		} catch (error) {
			stageCleanupErrors.set(directory, error instanceof Error ? error : new Error(String(error)));
		}
	}
	const out: MigrateAction[] = [];
	for (const action of actions) {
		if (agentActionRequiresStageCleanup(action) && action.destination) {
			const cleanupError = stageCleanupErrors.get(path.dirname(path.resolve(action.destination)));
			if (cleanupError) {
				out.push({
					...action,
					operation: "fail",
					status: "failed_io",
					reason: `agent stage cleanup failed: ${cleanupError.message}`,
				});
				continue;
			}
		}
		const reconcileDirectory =
			action.type === "agent" &&
			action.destination &&
			action.agent &&
			(action.agent.syncDirectory || action.agent.recoverRetained || action.agent.cleanupRetained) &&
			(action.operation === "skip" || (action.operation === "fail" && action.agent.recoverRetained !== undefined));
		if (action.operation !== "create" && action.operation !== "update" && !reconcileDirectory) {
			out.push(action);
			continue;
		}
		try {
			if (reconcileDirectory) {
				const destination = action.destination;
				const agent = action.agent;
				if (action.type !== "agent" || !destination || !agent) {
					out.push(action);
					continue;
				}
				await ensureAgentDestinationDirectoryNoFollow(destination, options?.project ?? false);
				await withAgentTransactionLock(destination, async () => {
					if (agent.recoverRetained) {
						await restoreRetainedAgentPredecessor(
							destination,
							agent.expectedContent ?? agent.content,
							agent.recoverRetained,
						);
					}
					if (agent.cleanupRetained) {
						await cleanupRetainedAgentTransaction(destination);
					}
					if (agent.syncDirectory) {
						await flushAgentTransactionDirectory(path.dirname(destination));
					}
				});
				out.push(action);
				continue;
			}
			if (action.type === "mcp" && action.mcp && action.name && action.destination) {
				// `project` is the migrate scope, not a guess from the directory name.
				// A user agent dir may itself be named `.gjc`.
				if (options?.project) {
					const directory = path.dirname(action.destination);
					await ensureRealDirectoryPathNoFollow(
						directory,
						path.dirname(path.resolve(directory)),
						"mcp destination",
						false,
					);
				}
				await upsertMCPServer(action.destination, action.name, action.mcp.config, {
					force: action.operation === "update",
				});
				out.push(action);
			} else if (action.type === "skill" && action.skill && action.destination) {
				await writeSkillFileNoFollow(action.destination, action.skill.content);
				out.push(action);
			} else if (action.type === "instruction" && action.instruction && action.destination) {
				await writeInstructionFileNoFollow(
					action.destination,
					action.instruction.content,
					options?.project ?? false,
				);
				out.push(action);
			} else if (action.type === "hook" && action.hook && action.destination) {
				await writeHookModuleNoFollow(action.destination, action.hook.content, action.operation === "create");
				out.push(action);
			} else if (action.type === "agent" && action.agent && action.destination) {
				const destination = action.destination;
				const agent = action.agent;
				await ensureAgentDestinationDirectoryNoFollow(destination, options?.project ?? false);
				await withAgentTransactionLock(destination, async () => {
					if (agent.recoverRetained) {
						await restoreRetainedAgentPredecessor(
							destination,
							agent.expectedContent ?? agent.content,
							agent.recoverRetained,
						);
					}
					if (agent.cleanupRetained) {
						await cleanupRetainedAgentTransaction(destination);
					}
					await writeAgentFileNoFollow(
						destination,
						agent.content,
						options?.project ?? false,
						action.operation === "create",
						agent.expectedContent,
					);
				});
				out.push(action);
			} else if (action.type === "command" && action.command && action.destination && action.name) {
				await writeCommandFileNoFollow(
					action.destination,
					action.command.content,
					action.name,
					options?.project ?? false,
					action.operation === "create",
				);
				out.push(action);
			} else {
				out.push(action);
			}
		} catch (error) {
			if (
				(action.type === "command" || action.type === "agent") &&
				action.operation === "create" &&
				(error as NodeJS.ErrnoException).code === "EEXIST"
			) {
				out.push({
					...action,
					operation: "skip",
					status: "skipped_exists",
					reason: "destination appeared after planning; refusing to overwrite it",
				});
				continue;
			}
			out.push({
				...action,
				operation: "fail",
				status: "failed_io",
				reason: `write failed: ${(error as Error).message}`,
			});
		}
	}
	return out;
}
