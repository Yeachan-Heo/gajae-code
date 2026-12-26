import { dlopen, FFIType } from "bun:ffi";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeCrypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "../src/config/file-lock";
import { planMigration } from "../src/migrate/action-planner";
import {
	AgentTransactionTestHooks,
	agentTransactionMarkerPath,
	cleanupRetainedAgentTransaction,
	MalformedAgentTransactionMarkerError,
	readAgentTransactionMarker,
	writeAgentTransactionMarker,
} from "../src/migrate/agent-transaction";
import { executeActions } from "../src/migrate/executor";
import {
	copyExtendedAttributes,
	copyWindowsNamedDataStreams,
	copyWindowsSecurityDescriptor,
	FsMetadataTestHooks,
	posixFileMetadataSha256,
	preflightWindowsEncryption,
	preflightWindowsSecurityDescriptor,
	type WindowsAclOps,
	type WindowsStreamOps,
	type XattrOps,
} from "../src/migrate/fs-metadata";
import type {
	AdapterResult,
	AgentCandidate,
	HookCandidate,
	McpCandidate,
	MigrateDestinations,
	SkillCandidate,
	SlashCommandCandidate,
} from "../src/migrate/types";

let tmp: string;
let dest: MigrateDestinations;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-planner-"));
	dest = {
		mcpConfigPath: path.join(tmp, "mcp.json"),
		skillsDir: path.join(tmp, "skills"),
		commandsDir: path.join(tmp, ".gjc", "commands"),
		agentsDir: path.join(tmp, ".gjc", "agents"),
		hooksDir: path.join(tmp, ".gjc", "hooks"),
		instructionsPath: path.join(tmp, "AGENTS.md"),
	};
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

function mcp(name: string, raw: unknown): McpCandidate {
	return { source: "claude-code", name, raw };
}
function skill(slug: string, content = `---\ndescription: d\n---\nbody`): SkillCandidate {
	return { source: "claude-code", slug, content, warnings: [] };
}
function slashCommand(name: string, content = "Review $ARGUMENTS."): SlashCommandCandidate {
	return { source: "claude-code", name, content };
}
function agent(
	name: string,
	content = `---
name: ${name}
description: Test agent
---
Test prompt`,
): AgentCandidate {
	return { source: "claude-code", name, content, warnings: [] };
}
function hook(event: string, command: string, matcher?: string): HookCandidate {
	return { source: "claude-code", event, command, matcher };
}
function instruction(content: string, source: "claude-code" | "codex" = "claude-code") {
	return { source, name: source === "codex" ? "AGENTS.md" : "CLAUDE.md", content };
}
function result(partial: Partial<AdapterResult>): AdapterResult {
	return {
		mcpCandidates: [],
		skillCandidates: [],
		slashCommandCandidates: [],
		agentCandidates: [],
		instructionCandidates: [],
		hookCandidates: [],
		manualActions: [],
		diagnostics: [],
		...partial,
	};
}

async function writeMcpConfig(servers: Record<string, unknown>): Promise<void> {
	await fs.writeFile(dest.mcpConfigPath, JSON.stringify({ mcpServers: servers }), "utf-8");
}
async function writeDestSkill(slug: string, frontmatter: string): Promise<void> {
	const dir = path.join(dest.skillsDir, slug);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\nbody`, "utf-8");
}
async function writeDestAgentContent(name: string, content: string): Promise<void> {
	await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
	await fs.writeFile(path.join(dest.agentsDir, `${name}.md`), content, "utf-8");
}
async function writeDestAgent(name: string, frontmatter: string): Promise<void> {
	await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
	await fs.writeFile(path.join(dest.agentsDir, `${name}.md`), `---\n${frontmatter}\n---\nbody`, "utf-8");
}

/**
 * Switch the mocked process.platform to win32 after the staged file's metadata
 * copy completes, so repair durability uses the native Windows barrier hook
 * without routing xattr copy through Windows DLL loading on Linux.
 */
async function withWindowsDurabilityAfterStageSync<T>(fn: () => Promise<T>): Promise<T> {
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	let platform = process.platform;
	const open = fs.open;
	const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		const handle = await open(...args);
		if (platform !== "win32" && String(args[0]).includes(".gjc-migrate-agent-stage-")) {
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				await sync();
				platform = "win32";
			};
		}
		return handle;
	});
	Object.defineProperty(process, "platform", { get: () => platform, configurable: true });
	try {
		return await fn();
	} finally {
		injected.mockRestore();
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
	}
}

const linuxXattr =
	process.platform === "linux"
		? (dlopen("libc.so.6", {
				setxattr: {
					args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64, FFIType.i32],
					returns: FFIType.i32,
				},
				getxattr: {
					args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64],
					returns: FFIType.i64,
				},
			}).symbols as unknown as {
				setxattr: (path: string, name: string, value: Buffer, size: number, flags: number) => number;
				getxattr: (path: string, name: string, value: Buffer | null, size: number) => number | bigint;
			})
		: undefined;

function setTestXattr(filePath: string, name: string, value: Buffer): boolean {
	return linuxXattr?.setxattr(filePath, name, value, value.byteLength, 0) === 0;
}

function getTestXattr(filePath: string, name: string): Buffer | null {
	if (!linuxXattr) return null;
	const size = Number(linuxXattr.getxattr(filePath, name, null, 0));
	if (size < 0) return null;
	const value = Buffer.alloc(size);
	const actual = Number(linuxXattr.getxattr(filePath, name, value, size));
	return actual < 0 ? null : value.subarray(0, actual);
}

function hexU64(value: bigint): string {
	return BigInt.asUintN(64, value).toString(16);
}

function testSha256(content: string): string {
	return nodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function testPublicationMetadataField(destination: string): { sourceMetadataSha256?: string } {
	if (process.platform !== "linux" && process.platform !== "darwin") return {};
	return { sourceMetadataSha256: posixFileMetadataSha256(destination) };
}

async function moveDestinationToRetainedPredecessor(destination: string): Promise<{
	predecessorPath: string;
	oldStat: { dev: bigint; ino: bigint };
	oldContent: string;
}> {
	const oldStat = await fs.lstat(destination, { bigint: true });
	const oldContent = await fs.readFile(destination, "utf-8");
	const predecessorPath = path.join(
		path.dirname(destination),
		`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
	);
	await fs.rename(destination, predecessorPath);
	return { predecessorPath, oldStat, oldContent };
}

const TEST_STAGED_UUID = "00000000-0000-4000-8000-000000000001";

async function writeRetainedTransactionMarker(
	destination: string,
	oldStat: { dev: bigint; ino: bigint },
	oldContent: string,
	newContent: string,
): Promise<string> {
	let metadataPath = destination;
	if (process.platform === "linux" || process.platform === "darwin") {
		const destinationExists = await fs.access(destination).then(
			() => true,
			() => false,
		);
		if (!destinationExists) {
			metadataPath = path.join(
				path.dirname(destination),
				`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
			);
		}
	}
	return writeAgentTransactionMarker(destination, {
		version: 1,
		destination: path.basename(destination),
		destinationDev: oldStat.dev.toString(),
		destinationIno: oldStat.ino.toString(),
		destinationSha256: testSha256(oldContent),
		sourceDev: "111",
		sourceIno: "222",
		sourceSha256: testSha256(newContent),
		...testPublicationMetadataField(metadataPath),
		stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
	});
}

function posixAclValue(): Buffer {
	const entries: [number, number, number][] = [
		[0x01, 0o6, 0xffffffff],
		[0x02, 0o4, 0],
		[0x04, 0o0, 0xffffffff],
		[0x10, 0o4, 0xffffffff],
		[0x20, 0o0, 0xffffffff],
	];
	return posixAclBuffer(entries);
}

function posixAclBuffer(entries: [number, number, number][]): Buffer {
	const header = Buffer.alloc(4);
	header.writeUInt32LE(2, 0);
	return Buffer.concat([
		header,
		...entries.map(([tag, perm, id]) => {
			const entry = Buffer.alloc(8);
			entry.writeUInt16LE(tag, 0);
			entry.writeUInt16LE(perm, 2);
			entry.writeUInt32LE(id, 4);
			return entry;
		}),
	]);
}

/** ACL with a named-user entry whose grant stays inside an unchanged mask and mode. */
function posixAclValueWithNamedUser(namedUserPerm: number): Buffer {
	return posixAclBuffer([
		[0x01, 0o6, 0xffffffff],
		[0x02, namedUserPerm, 1000],
		[0x04, 0o0, 0xffffffff],
		[0x10, 0o4, 0xffffffff],
		[0x20, 0o0, 0xffffffff],
	]);
}

const POSIX_ACL_SUPPORTED = (() => {
	if (!linuxXattr) return false;
	const probe = path.join(os.tmpdir(), `gjc-migrate-acl-probe-${process.pid}-${Date.now()}`);
	try {
		fsSync.writeFileSync(probe, "");
		return setTestXattr(probe, "system.posix_acl_access", posixAclValue());
	} catch {
		return false;
	} finally {
		try {
			fsSync.unlinkSync(probe);
		} catch {}
	}
})();

describe("planMigration — MCP", () => {
	test("fresh import is `imported`", async () => {
		const { actions } = await planMigration({
			results: [result({ mcpCandidates: [mcp("srv", { command: "bin" })] })],
			destinations: dest,
			force: false,
		});
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({ type: "mcp", name: "srv", operation: "create", status: "imported" });
	});

	test("existing server: skip without force, update with force", async () => {
		await writeMcpConfig({ srv: { command: "old" } });
		const candidate = result({ mcpCandidates: [mcp("srv", { command: "new" })] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ status: "skipped_exists", operation: "skip" });
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ status: "updated", operation: "update" });
	});

	test("invalid server name -> failed_invalid_source", async () => {
		const { actions } = await planMigration({
			results: [result({ mcpCandidates: [mcp("bad name", { command: "bin" })] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({ status: "failed_invalid_source", operation: "fail" });
	});

	test("unmappable entry -> skipped_unmappable", async () => {
		const { actions } = await planMigration({
			results: [result({ mcpCandidates: [mcp("srv", { foo: "bar" })] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({ status: "skipped_unmappable" });
	});

	test("malformed destination mcp.json -> failed_invalid_destination", async () => {
		await fs.writeFile(dest.mcpConfigPath, "{ not json", "utf-8");
		const { actions } = await planMigration({
			results: [result({ mcpCandidates: [mcp("srv", { command: "bin" })] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({ status: "failed_invalid_destination" });
	});

	test("force update of a disabled server preserves state and warns", async () => {
		await fs.writeFile(
			dest.mcpConfigPath,
			JSON.stringify({ mcpServers: { srv: { command: "old" } }, disabledServers: ["srv"] }),
			"utf-8",
		);
		const { actions, warnings } = await planMigration({
			results: [result({ mcpCandidates: [mcp("srv", { command: "new" })] })],
			destinations: dest,
			force: true,
		});
		expect(actions[0]).toMatchObject({ status: "updated" });
		expect(actions[0].warnings?.some(w => w.includes("disabled MCP state preserved"))).toBe(true);
		expect(warnings.some(w => w.message.includes("disabled MCP state preserved"))).toBe(true);
	});
});

describe("planMigration — skills", () => {
	test("fresh import is `imported`", async () => {
		const { actions } = await planMigration({
			results: [result({ skillCandidates: [skill("alpha")] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({
			type: "skill",
			name: "alpha",
			effectiveName: "alpha",
			operation: "create",
			status: "imported",
		});
	});

	test("existing skill: skip without force, update with force", async () => {
		await writeDestSkill("alpha", "description: existing");
		const cand = result({ skillCandidates: [skill("alpha")] });
		const skipped = await planMigration({ results: [cand], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ status: "skipped_exists" });
		const forced = await planMigration({ results: [cand], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ status: "updated", operation: "update" });
	});

	test("stale dir (no SKILL.md): force reuses with warning reason", async () => {
		await fs.mkdir(path.join(dest.skillsDir, "alpha"), { recursive: true });
		const forced = await planMigration({
			results: [result({ skillCandidates: [skill("alpha")] })],
			destinations: dest,
			force: true,
		});
		expect(forced.actions[0]).toMatchObject({ status: "updated", reason: "stale skill directory reused" });
	});

	test("file at destination path: skip default, fail on force (no delete)", async () => {
		await fs.mkdir(dest.skillsDir, { recursive: true });
		await fs.writeFile(path.join(dest.skillsDir, "alpha"), "x", "utf-8");
		const skipped = await planMigration({
			results: [result({ skillCandidates: [skill("alpha")] })],
			destinations: dest,
			force: false,
		});
		expect(skipped.actions[0]).toMatchObject({ status: "skipped_exists" });
		const forced = await planMigration({
			results: [result({ skillCandidates: [skill("alpha")] })],
			destinations: dest,
			force: true,
		});
		expect(forced.actions[0]).toMatchObject({ status: "failed_invalid_destination" });
	});

	test("skills root symlink: skip default, fail on force", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-planner-root-outside-"));
		try {
			await fs.symlink(outside, dest.skillsDir, "dir");
			const skipped = await planMigration({
				results: [result({ skillCandidates: [skill("alpha")] })],
				destinations: dest,
				force: false,
			});
			expect(skipped.actions[0]).toMatchObject({
				operation: "skip",
				status: "skipped_exists",
			});
			const forced = await planMigration({
				results: [result({ skillCandidates: [skill("alpha")] })],
				destinations: dest,
				force: true,
			});
			expect(forced.actions[0]).toMatchObject({
				operation: "fail",
				status: "failed_invalid_destination",
			});
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("symlink at destination path: skip default, fail on force (no follow)", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-planner-outside-"));
		try {
			await fs.mkdir(dest.skillsDir, { recursive: true });
			await fs.symlink(outside, path.join(dest.skillsDir, "alpha"), "dir");
			const skipped = await planMigration({
				results: [result({ skillCandidates: [skill("alpha")] })],
				destinations: dest,
				force: false,
			});
			expect(skipped.actions[0]).toMatchObject({
				operation: "skip",
				status: "skipped_exists",
			});
			const forced = await planMigration({
				results: [result({ skillCandidates: [skill("alpha")] })],
				destinations: dest,
				force: true,
			});
			expect(forced.actions[0]).toMatchObject({
				operation: "fail",
				status: "failed_invalid_destination",
			});
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("effective-name collision across dirs: fail on force", async () => {
		// Existing dir "other" whose frontmatter name slugifies to "target".
		await writeDestSkill("other", "name: Target\ndescription: d");
		const forced = await planMigration({
			results: [result({ skillCandidates: [skill("target")] })],
			destinations: dest,
			force: true,
		});
		expect(forced.actions[0]).toMatchObject({ status: "failed_invalid_destination" });
	});

	test("intra-run duplicate slug -> second skipped_exists", async () => {
		const { actions } = await planMigration({
			results: [result({ skillCandidates: [skill("alpha"), skill("alpha")] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({ status: "imported" });
		expect(actions[1]).toMatchObject({ status: "skipped_exists", reason: "duplicate within this run" });
	});

	test("intra-run duplicate slug with --force: second overwrites same destination", async () => {
		const { actions } = await planMigration({
			results: [result({ skillCandidates: [skill("alpha"), skill("alpha")] })],
			destinations: dest,
			force: true,
		});
		expect(actions[0]).toMatchObject({ status: "imported" });
		expect(actions[1]).toMatchObject({ status: "updated", operation: "update" });
	});
});

describe("planMigration — instructions", () => {
	test("fresh instructions are imported and included in the scoped destination", async () => {
		const { actions } = await planMigration({
			results: [result({ instructionCandidates: [instruction("Follow the project rules.")] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({
			type: "instruction",
			name: "CLAUDE.md",
			destination: dest.instructionsPath,
			operation: "create",
			status: "imported",
			instruction: { content: "Follow the project rules." },
		});
	});

	test("existing instructions are skipped unless force is explicit", async () => {
		await fs.writeFile(dest.instructionsPath, "Existing instructions.", "utf-8");
		const candidate = result({ instructionCandidates: [instruction("Imported instructions.")] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
	});

	test("multiple selected sources never silently overwrite the shared instructions file", async () => {
		const results = [
			result({ instructionCandidates: [instruction("Claude instructions.")] }),
			result({ instructionCandidates: [instruction("Codex instructions.", "codex")] }),
		];
		for (const force of [false, true]) {
			const { actions } = await planMigration({ results, destinations: dest, force });
			expect(actions[0]).toMatchObject({ status: "imported" });
			expect(actions[1]).toMatchObject({
				operation: "skip",
				status: "skipped_exists",
				reason: "another selected source already targets this file; import one source at a time",
			});
		}
	});

	test("a destination symlink is skipped by default and rejected with force", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-instructions-outside-"));
		try {
			await fs.symlink(path.join(outside, "AGENTS.md"), dest.instructionsPath, "file");
			const candidate = result({ instructionCandidates: [instruction("Imported instructions.")] });
			const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
			expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
			const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
			expect(forced.actions[0]).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("planMigration — slash commands", () => {
	test("fresh and nested commands map to scoped Markdown files", async () => {
		const { actions } = await planMigration({
			results: [result({ slashCommandCandidates: [slashCommand("review:security")] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({
			type: "command",
			name: "claude-code:review:security",
			destination: path.join(dest.commandsDir, "claude-code", "review", "security.md"),
			operation: "create",
			status: "imported",
			command: { content: "Review $ARGUMENTS." },
		});
	});

	test("built-in command names and aliases are namespaced by source", async () => {
		const candidate = result({ slashCommandCandidates: [slashCommand("help"), slashCommand("quit")] });
		const { actions } = await planMigration({ results: [candidate], destinations: dest, force: false });

		expect(actions).toMatchObject([
			{
				name: "claude-code:help",
				destination: path.join(dest.commandsDir, "claude-code", "help.md"),
				status: "imported",
			},
			{
				name: "claude-code:quit",
				destination: path.join(dest.commandsDir, "claude-code", "quit.md"),
				status: "imported",
			},
		]);
	});

	test("skill invocation command names are namespaced by source", async () => {
		const candidate = result({ slashCommandCandidates: [slashCommand("skill:foo")] });
		const { actions } = await planMigration({ results: [candidate], destinations: dest, force: false });

		expect(actions[0]).toMatchObject({
			name: "claude-code:skill:foo",
			destination: path.join(dest.commandsDir, "claude-code", "skill", "foo.md"),
			operation: "create",
			status: "imported",
		});
	});

	test("every imported command takes the source prefix", async () => {
		const candidate = result({
			slashCommandCandidates: [slashCommand("provider:login"), slashCommand("help:topic")],
		});
		const { actions } = await planMigration({ results: [candidate], destinations: dest, force: false });

		expect(actions).toMatchObject([
			{
				name: "claude-code:provider:login",
				destination: path.join(dest.commandsDir, "claude-code", "provider", "login.md"),
				operation: "create",
				status: "imported",
			},
			{
				name: "claude-code:help:topic",
				destination: path.join(dest.commandsDir, "claude-code", "help", "topic.md"),
				operation: "create",
				status: "imported",
			},
		]);
	});

	test("existing commands are skipped by default and updated only with force", async () => {
		await fs.mkdir(path.join(dest.commandsDir, "claude-code"), { recursive: true });
		const destination = path.join(dest.commandsDir, "claude-code", "review.md");
		await fs.writeFile(destination, "Keep this command.", "utf-8");
		const candidate = result({ slashCommandCandidates: [slashCommand("review", "Replace this command.")] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
	});

	test("case-equivalent names collide before execution and force updates the planned path", async () => {
		const results = [
			result({
				slashCommandCandidates: [
					slashCommand("Review", "Claude command."),
					slashCommand("review", "Codex prompt."),
				],
			}),
		];
		const skipped = await planMigration({ results, destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ name: "claude-code:Review", status: "imported" });
		expect(skipped.actions[1]).toMatchObject({
			name: "claude-code:review",
			operation: "skip",
			status: "skipped_exists",
			reason: 'case-insensitive destination collision with "claude-code:Review"',
		});

		const forced = await planMigration({ results, destinations: dest, force: true });
		expect(forced.actions[1]).toMatchObject({
			name: "claude-code:Review",
			destination: path.join(dest.commandsDir, "claude-code", "Review.md"),
			operation: "update",
			status: "updated",
			command: { content: "Codex prompt." },
		});
		const executed = await executeActions(forced.actions, { project: true });
		expect(executed.map(action => action.status)).toEqual(["imported", "updated"]);
		expect(await fs.readFile(path.join(dest.commandsDir, "claude-code", "Review.md"), "utf-8")).toBe("Codex prompt.");
	});

	test("case-equivalent existing files are treated as the same command destination", async () => {
		await fs.mkdir(path.join(dest.commandsDir, "claude-code"), { recursive: true });
		const existingDestination = path.join(dest.commandsDir, "claude-code", "Review.md");
		await fs.writeFile(existingDestination, "Existing command.", "utf-8");
		const candidate = result({ slashCommandCandidates: [slashCommand("review", "Imported prompt.")] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({
			destination: existingDestination,
			operation: "skip",
			status: "skipped_exists",
		});
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({
			name: "claude-code:Review",
			destination: existingDestination,
			operation: "update",
			status: "updated",
		});
	});

	test("case-equivalent extension aliases are not treated as discoverable commands", async () => {
		await fs.mkdir(path.join(dest.commandsDir, "claude-code"), { recursive: true });
		const existingDestination = path.join(dest.commandsDir, "claude-code", "Review.MD");
		await fs.writeFile(existingDestination, "Existing command.", "utf-8");
		const candidate = result({ slashCommandCandidates: [slashCommand("review", "Imported prompt.")] });

		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({
			operation: "fail",
			status: "failed_invalid_destination",
			reason: "destination filename must end in lowercase .md for native slash-command discovery",
		});
	});

	test.skipIf(process.platform === "win32")("flat colon filenames collide with nested command names", async () => {
		await fs.mkdir(path.join(dest.commandsDir, "claude-code"), { recursive: true });
		const existingDestination = path.join(dest.commandsDir, "claude-code", "review:security.md");
		await fs.writeFile(existingDestination, "Existing flat command.", "utf-8");
		const candidate = result({
			slashCommandCandidates: [slashCommand("review:security", "Imported nested command.")],
		});

		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({
			name: "claude-code:review:security",
			destination: existingDestination,
			operation: "skip",
			status: "skipped_exists",
		});
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({
			name: "claude-code:review:security",
			destination: existingDestination,
			operation: "update",
			status: "updated",
		});
		const executed = await executeActions(forced.actions, { project: true });
		expect(executed[0]).toMatchObject({ name: "claude-code:review:security", status: "updated" });
		expect(await fs.readFile(existingDestination, "utf-8")).toBe("Imported nested command.");
		expect(
			await fs.access(path.join(dest.commandsDir, "claude-code", "review", "security.md")).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	test.skipIf(process.platform === "win32")("multiple existing files with one loaded name fail closed", async () => {
		await fs.mkdir(path.join(dest.commandsDir, "claude-code", "review"), { recursive: true });
		const flatDestination = path.join(dest.commandsDir, "claude-code", "review:security.md");
		const nestedDestination = path.join(dest.commandsDir, "claude-code", "review", "security.md");
		await fs.writeFile(flatDestination, "Flat command.", "utf-8");
		await fs.writeFile(nestedDestination, "Nested command.", "utf-8");
		const candidate = result({ slashCommandCandidates: [slashCommand("review:security", "Imported command.")] });

		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(skipped.actions[0]?.reason).toContain("multiple existing files resolve to /claude-code:review:security");
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		expect(await fs.readFile(flatDestination, "utf-8")).toBe("Flat command.");
		expect(await fs.readFile(nestedDestination, "utf-8")).toBe("Nested command.");
	});

	test("file-versus-directory command collisions are reported before execution", async () => {
		const candidate = result({
			slashCommandCandidates: [slashCommand("foo.md:bar", "Nested command."), slashCommand("foo", "Flat prompt.")],
		});
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ name: "claude-code:foo.md:bar", status: "imported" });
		expect(skipped.actions[1]).toMatchObject({
			name: "claude-code:foo",
			operation: "skip",
			status: "skipped_exists",
			reason:
				'structural destination collision with "claude-code:foo.md:bar"; a command file cannot also be a directory',
		});

		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[1]).toMatchObject({
			name: "claude-code:foo",
			operation: "fail",
			status: "failed_invalid_destination",
			reason:
				'structural destination collision with "claude-code:foo.md:bar"; a command file cannot also be a directory',
		});
	});

	test("unsafe names and symlinked command destinations are not writable", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-command-outside-"));
		try {
			await fs.mkdir(path.join(dest.commandsDir, "claude-code"), { recursive: true });
			await fs.symlink(
				path.join(outside, "claude-code.md"),
				path.join(dest.commandsDir, "claude-code", "review.md"),
				"file",
			);
			const results = [result({ slashCommandCandidates: [slashCommand("../escape")] })];
			const invalid = await planMigration({ results, destinations: dest, force: false });
			expect(invalid.actions[0]).toMatchObject({ type: "command", status: "failed_invalid_source" });

			const unsafe = await planMigration({
				results: [result({ slashCommandCandidates: [slashCommand("review")] })],
				destinations: dest,
				force: true,
			});
			expect(unsafe.actions[0]).toMatchObject({ status: "failed_invalid_destination", operation: "fail" });
			expect(
				await fs.access(path.join(outside, "claude-code.md")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("planMigration — diagnostics", () => {
	test("source diagnostics become source actions", async () => {
		const { actions } = await planMigration({
			results: [
				result({
					diagnostics: [{ source: "codex", type: "mcp", status: "failed_invalid_source", message: "bad toml" }],
				}),
			],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({ type: "source", status: "failed_invalid_source", operation: "fail" });
	});
});

describe("planMigration — hooks", () => {
	test("fresh import is `imported`", async () => {
		const { actions } = await planMigration({
			results: [result({ hookCandidates: [hook("PreToolUse", "echo hook", "read")] })],
			destinations: dest,
			force: false,
		});
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			type: "hook",
			name: "migrated-claude-code.ts",
			operation: "create",
			status: "imported",
		});
	});

	test("existing hook: skip without force, update with force", async () => {
		await fs.mkdir(dest.hooksDir, { recursive: true });
		const destination = path.join(dest.hooksDir, "migrated-claude-code.ts");
		await fs.writeFile(destination, "// existing hook", "utf-8");
		const candidate = result({ hookCandidates: [hook("PreToolUse", "echo new hook")] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
	});

	test("unsupported hook event is skipped", async () => {
		const { actions } = await planMigration({
			results: [result({ hookCandidates: [hook("UnsupportedEvent", "echo hook")] })],
			destinations: dest,
			force: false,
		});
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			type: "hook",
			name: "UnsupportedEvent",
			operation: "skip",
			status: "skipped_unmappable",
		});
	});
});

describe("planMigration — agents", () => {
	test("fresh agent import is `imported`", async () => {
		const { actions } = await planMigration({
			results: [result({ agentCandidates: [agent("custom-executor")] })],
			destinations: dest,
			force: false,
		});
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			type: "agent",
			name: "custom-executor",
			operation: "create",
			status: "imported",
		});
	});

	test("existing agent: skip without force, update with force", async () => {
		await writeDestAgentContent("custom-executor", "---\nname: custom-executor\n---\nOld content");
		const candidate = result({
			agentCandidates: [agent("custom-executor", "---\nname: custom-executor\n---\nNew content")],
		});
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
	});

	test("[P2] protected agent name is renamed; ambiguous legacy repair fails closed and preserves existing content", async () => {
		// A base-version file whose source has since changed cannot be proven complete:
		// an interrupted partial write and a user-customized legacy file are
		// indistinguishable without durable provenance.
		const existingContent = `---
name: executor
description: Original executor
---
Customized prompt body with user edits`;
		await writeDestAgentContent("claude-code-executor", existingContent);

		// New import with same protected name but different content
		const newContent = `---
name: executor
description: New executor
---
New default prompt`;
		const candidate = result({ agentCandidates: [agent("executor", newContent)] });

		const planned = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(planned.actions).toHaveLength(1);
		const action = planned.actions[0];
		expect(action).toMatchObject({
			type: "agent",
			name: "claude-code-executor",
			operation: "fail",
			status: "failed_invalid_destination",
		});
		expect(action.reason).toContain("complete");
		expect(action.reason).toContain("--force");

		const executed = await executeActions(planned.actions, { project: true });
		expect(executed[0].status).toBe("failed_invalid_destination");
		const destination = action.destination as string;
		expect(await fs.readFile(destination, "utf-8")).toBe(existingContent);
	});

	test("[P2] protected agent names are renamed with source prefix", async () => {
		// Verify that protected names (executor, architect, planner, critic) are renamed
		for (const protectedName of ["executor", "architect", "planner", "critic"]) {
			const { actions } = await planMigration({
				results: [
					result({
						agentCandidates: [agent(protectedName, `---\nname: ${protectedName}\n---\nContent`)],
					}),
				],
				destinations: dest,
				force: false,
			});
			expect(actions[0]).toMatchObject({
				name: `claude-code-${protectedName}`,
				operation: "create",
			});
			expect(actions[0].warnings?.some(w => w.includes("renamed agent"))).toBe(true);
		}
	});
});

describe("planMigration — agents", () => {
	test("fresh import is `imported` with prefixed name when protected-role collision", async () => {
		const { actions } = await planMigration({
			results: [
				result({
					agentCandidates: [agent("executor", `---\nname: executor\ndescription: An executor agent\n---\nbody`)],
				}),
			],
			destinations: dest,
			force: false,
		});
		expect(actions).toHaveLength(1);
		// Should create with prefixed name to avoid shadowing bundled executor
		expect(actions[0]).toMatchObject({
			type: "agent",
			name: "claude-code-executor",
			operation: "create",
			status: "imported",
		});
	});

	test("existing agent with stale protected-role frontmatter is repaired on normal rerun", async () => {
		// Simulate an unmodified base-version migration that created an agent file
		// with protected-role name and matching source content.
		const content = `---\nname: executor\ndescription: Old executor agent\n---\nbody`;
		await writeDestAgentContent("claude-code-executor", content);

		// Run a normal (non-force) migration
		const { actions } = await planMigration({
			results: [
				result({
					agentCandidates: [agent("executor", content)],
				}),
			],
			destinations: dest,
			force: false,
		});

		expect(actions).toHaveLength(1);
		// Should update the file to fix the protected-role frontmatter
		expect(actions[0]).toMatchObject({
			type: "agent",
			name: "claude-code-executor",
			operation: "update",
			status: "updated",
			reason: "repaired legacy protected-role frontmatter",
		});

		// Verify that the frontmatter is rewritten
		const updateAction = actions[0];
		if (updateAction.type === "agent" && updateAction.agent) {
			const content = updateAction.agent.content;
			const fm = content.split("---")[1]; // Extract frontmatter
			// Should have the new name, not the old protected role name
			expect(fm).toContain("name: claude-code-executor");
			expect(fm).not.toContain("name: executor");
		}
	});

	test("legacy repair preserves YAML tags and comments on the name scalar", async () => {
		const content = `---\nname: !!str executor # keep\ndescription: Old executor agent\n---\nbody`;
		await writeDestAgentContent("claude-code-executor", content);
		const { actions } = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		expect(actions[0]).toMatchObject({
			operation: "update",
			status: "updated",
			reason: "repaired legacy protected-role frontmatter",
		});
		expect(actions[0].agent?.content).toContain("name: !!str claude-code-executor # keep");
		expect(actions[0].agent?.content).not.toContain("name: executor");
	});

	test("existing agent without protected-role frontmatter is skipped on normal rerun", async () => {
		// Write an existing agent file with a non-protected name
		await writeDestAgent("my-agent", "name: my-agent\ndescription: Custom agent\n");

		// Run a normal migration
		const { actions } = await planMigration({
			results: [
				result({
					agentCandidates: [agent("my-agent", `---\nname: my-agent\ndescription: Custom agent\n---\nbody`)],
				}),
			],
			destinations: dest,
			force: false,
		});

		expect(actions).toHaveLength(1);
		// Should skip the existing file
		expect(actions[0]).toMatchObject({
			type: "agent",
			name: "my-agent",
			operation: "skip",
			status: "skipped_exists",
		});
	});
});

describe("legacy agent repair regressions", () => {
	test("duplicate destinations repair persisted protected identity regardless of candidate order", async () => {
		const body = "\r\n  Customized prompt  \r\n<!-- keep this -->\r\n";
		const content = `---\r\nname: executor\r\ndescription: custom\r\n---\r\n${body}`;
		const candidateFor = (name: string) =>
			agent(name, `---\r\nname: ${name}\r\ndescription: custom\r\n---\r\n${body}`);
		for (const names of [
			["claude-code-executor", "executor"],
			["executor", "claude-code-executor"],
		]) {
			await writeDestAgentContent("claude-code-executor", content);
			const planned = await planMigration({
				results: [result({ agentCandidates: names.map(candidateFor) })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions.map(action => action.operation)).toEqual(["update", "skip"]);
			expect(planned.actions[0].agent?.expectedContent).toBe(content);
			expect(planned.actions[0].agent?.content.endsWith(`---\r\n${body}`)).toBe(true);
			const executed = await executeActions(planned.actions, { project: true });
			expect(executed.map(action => action.status)).toEqual(["updated", "skipped_exists"]);
			const persisted = await fs.readFile(path.join(dest.agentsDir, "claude-code-executor.md"), "utf-8");
			expect(persisted).toContain("name: claude-code-executor");
			expect(persisted).toContain("description: custom");
			expect(persisted.endsWith(`---\r\n${body}`)).toBe(true);
		}
	});

	test("interrupted protected-agent create with an empty prompt is rejected on retry", async () => {
		const partial = "---\nname: claude-code-executor\ndescription: interrupted\n---\n";
		await writeDestAgentContent("claude-code-executor", partial);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		expect(planned.actions[0].reason).toContain("empty prompt");
		expect(planned.actions[0].reason).toContain("restore");
		await executeActions(planned.actions, { project: true });
		expect(await fs.readFile(path.join(dest.agentsDir, "claude-code-executor.md"), "utf-8")).toBe(partial);
	});

	test("protected-agent create publishes atomically and leaves no partial destination", async () => {
		const input = { results: [result({ agentCandidates: [agent("executor")] })], destinations: dest, force: false };
		const planned = await planMigration(input);
		const open = fs.open;
		const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await open(...args);
			if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
				const write = handle.writeFile.bind(handle);
				handle.writeFile = async () => {
					await write("partial");
					throw new Error("injected create failure");
				};
			}
			return handle;
		});
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
		} finally {
			injected.mockRestore();
		}
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		expect(
			await fs.access(destination).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(await fs.readdir(dest.agentsDir)).toEqual([]);
		const retried = await planMigration(input);
		expect((await executeActions(retried.actions, { project: true }))[0].status).toBe("imported");
		expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
	});

	test("protected-agent create does not overwrite a destination created after planning", async () => {
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		await fs.writeFile(destination, "Created after planning.", "utf-8");
		const [executed] = await executeActions(planned.actions, { project: true });
		expect(executed).toMatchObject({
			operation: "skip",
			status: "skipped_exists",
			reason: "destination appeared after planning; refusing to overwrite it",
		});
		expect(await fs.readFile(destination, "utf-8")).toBe("Created after planning.");
	});

	test("agent create publishes without hard links and still refuses an existing destination", async () => {
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("custom-agent")] })],
			destinations: dest,
			force: false,
		});
		const link = spyOn(fs, "link").mockImplementation(async () => {
			throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
		});
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("imported");
			const destination = path.join(dest.agentsDir, "custom-agent.md");
			expect(await fs.readFile(destination, "utf-8")).toContain("name: custom-agent");
			expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);

			await fs.rm(dest.agentsDir, { recursive: true, force: true });
			const collisionPlan = await planMigration({
				results: [result({ agentCandidates: [agent("custom-agent")] })],
				destinations: dest,
				force: false,
			});
			await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
			await fs.writeFile(destination, "Created after planning.", "utf-8");
			const [collision] = await executeActions(collisionPlan.actions, { project: true });
			expect(collision).toMatchObject({
				operation: "skip",
				status: "skipped_exists",
				reason: "destination appeared after planning; refusing to overwrite it",
			});
			expect(await fs.readFile(destination, "utf-8")).toBe("Created after planning.");
			expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
		} finally {
			link.mockRestore();
		}
	});

	test("protected-agent repair publishes its transaction marker without hard links", async () => {
		const content = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const link = spyOn(fs, "link").mockImplementation(async () => {
			throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
		});
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		} finally {
			link.mockRestore();
		}
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("User customized protected prompt");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("long agent names stage under a short sibling basename", async () => {
		const longName = "a".repeat(212);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent(longName)] })],
			destinations: dest,
			force: false,
		});
		expect(path.basename(planned.actions[0].destination ?? "")).toBe(`${longName}.md`);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("imported");
		const destination = path.join(dest.agentsDir, `${longName}.md`);
		expect(await fs.readFile(destination, "utf-8")).toContain(`name: ${longName}`);
		expect(await fs.readdir(dest.agentsDir)).toEqual([`${longName}.md`]);
	});

	test("legacy repair accepts tab-indented frontmatter metadata", async () => {
		const body = "\r\n  Customized prompt  \r\n";
		const content = `---\r\nname: executor\r\ndescription: custom\r\nmetadata:\r\n\towner: user\r\n---\r\n${body}`;
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({
			operation: "update",
			status: "updated",
			reason: "repaired legacy protected-role frontmatter",
		});
		expect(planned.actions[0].agent?.content).toContain("name: claude-code-executor");
		expect(planned.actions[0].agent?.content).toContain("owner: user");
		expect(planned.actions[0].agent?.content.endsWith(`---\r\n${body}`)).toBe(true);
		const executed = await executeActions(planned.actions, { project: true });
		expect(executed[0].status).toBe("updated");
	});

	test.skipIf(!POSIX_ACL_SUPPORTED)("legacy repair preserves POSIX ACLs on the replacement inode", async () => {
		const content = "---\nname: executor\ndescription: customized\n---\nUser body";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const acl = posixAclValue();
		expect(setTestXattr(destination, "system.posix_acl_access", acl)).toBe(true);
		expect((await fs.stat(destination)).mode & 0o777).toBe(0o640);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		const persistedAcl = getTestXattr(destination, "system.posix_acl_access");
		expect(persistedAcl?.equals(acl)).toBe(true);
		expect((await fs.stat(destination)).mode & 0o777).toBe(0o640);
	});

	test.skipIf(!POSIX_ACL_SUPPORTED)(
		"legacy repair removes a destination-inherited POSIX ACL absent from the source",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const beforeMode = (await fs.stat(destination)).mode & 0o777;
			expect(getTestXattr(destination, "system.posix_acl_access")).toBeNull();
			expect(setTestXattr(dest.agentsDir, "system.posix_acl_default", posixAclValue())).toBe(true);
			const probe = path.join(dest.agentsDir, "probe.md");
			await fs.writeFile(probe, "probe", "utf-8");
			expect(getTestXattr(probe, "system.posix_acl_access")).not.toBeNull();
			await fs.rm(probe);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			expect(getTestXattr(destination, "system.posix_acl_access")).toBeNull();
			expect((await fs.stat(destination)).mode & 0o777).toBe(beforeMode);
		},
	);

	test.skipIf(!POSIX_ACL_SUPPORTED)(
		"interrupted-update recovery with a destination default ACL leaves no inherited ACL",
		async () => {
			const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const beforeMode = (await fs.stat(destination)).mode & 0o777;
			const moved = await moveDestinationToRetainedPredecessor(destination);
			const candidate = agent("executor", oldContent);
			await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, candidate.content);
			expect(setTestXattr(dest.agentsDir, "system.posix_acl_default", posixAclValue())).toBe(true);
			const planned = await planMigration({
				results: [result({ agentCandidates: [candidate] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			expect(getTestXattr(destination, "system.posix_acl_access")).toBeNull();
			expect((await fs.stat(destination)).mode & 0o777).toBe(beforeMode);
			expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"retry cleanup reconciles POSIX metadata changed on the retained predecessor",
		async () => {
			const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const oldStat = await fs.lstat(destination, { bigint: true });
			const predecessorPath = path.join(
				dest.agentsDir,
				`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
			);
			await fs.rename(destination, predecessorPath);
			const newContent = "---\nname: claude-code-executor\n---\nRepaired prompt";
			await fs.writeFile(destination, newContent, "utf-8");
			expect(setTestXattr(predecessorPath, "user.gjc-race", Buffer.from("concurrent"))).toBe(true);
			await writeRetainedTransactionMarker(destination, oldStat, oldContent, newContent);
			expect(await cleanupRetainedAgentTransaction(destination)).toBe(true);
			expect(getTestXattr(destination, "user.gjc-race")).toEqual(Buffer.from("concurrent"));
			expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test.skipIf(!POSIX_ACL_SUPPORTED)(
		"retry cleanup refuses to replay a predecessor ACL that widens the live successor",
		async () => {
			const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const moved = await moveDestinationToRetainedPredecessor(destination);
			const newContent = "---\nname: claude-code-executor\n---\nRepaired prompt";
			await fs.writeFile(destination, newContent, "utf-8");
			const successorAcl = posixAclValueWithNamedUser(0o0);
			expect(setTestXattr(destination, "system.posix_acl_access", successorAcl)).toBe(true);
			// Same mode and mask, but the predecessor grants a named user read access.
			expect(setTestXattr(moved.predecessorPath, "system.posix_acl_access", posixAclValueWithNamedUser(0o4))).toBe(
				true,
			);
			expect(setTestXattr(moved.predecessorPath, "user.gjc-race", Buffer.from("concurrent"))).toBe(true);
			await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, newContent);

			expect(await cleanupRetainedAgentTransaction(destination)).toBe(true);
			expect(getTestXattr(destination, "system.posix_acl_access")?.equals(successorAcl)).toBe(true);
			// Non-ACL attributes are still reconciled when the ACL is refused.
			expect(getTestXattr(destination, "user.gjc-race")).toEqual(Buffer.from("concurrent"));
			expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"retry cleanup preserves successor xattrs changed after publication and retains unresolved residue",
		async () => {
			const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const oldStat = await fs.lstat(destination, { bigint: true });
			const predecessorPath = path.join(
				dest.agentsDir,
				`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
			);
			await fs.rename(destination, predecessorPath);
			const newContent = "---\nname: claude-code-executor\n---\nRepaired prompt";
			await fs.writeFile(destination, newContent, "utf-8");
			expect(setTestXattr(predecessorPath, "user.gjc-stale", Buffer.from("stale"))).toBe(true);
			await writeRetainedTransactionMarker(destination, oldStat, oldContent, newContent);
			expect(setTestXattr(destination, "user.gjc-later", Buffer.from("later"))).toBe(true);

			await expect(cleanupRetainedAgentTransaction(destination)).rejects.toThrow(/metadata changed/);
			expect(getTestXattr(destination, "user.gjc-later")).toEqual(Buffer.from("later"));
			expect(getTestXattr(destination, "user.gjc-stale")).toBeNull();
			expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
			expect(
				await fs.access(predecessorPath).then(
					() => true,
					() => false,
				),
			).toBe(true);
			expect(
				await fs.access(agentTransactionMarkerPath(destination)).then(
					() => true,
					() => false,
				),
			).toBe(true);
		},
	);

	test.skipIf(!POSIX_ACL_SUPPORTED)("retry cleanup preserves successor ACL changed after publication", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const predecessorPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
		);
		await fs.rename(destination, predecessorPath);
		const newContent = "---\nname: claude-code-executor\n---\nRepaired prompt";
		await fs.writeFile(destination, newContent, "utf-8");
		await writeRetainedTransactionMarker(destination, oldStat, oldContent, newContent);
		const successorAcl = posixAclValue();
		expect(setTestXattr(destination, "system.posix_acl_access", successorAcl)).toBe(true);

		await expect(cleanupRetainedAgentTransaction(destination)).rejects.toThrow(/metadata changed/);
		expect(getTestXattr(destination, "system.posix_acl_access")?.equals(successorAcl)).toBe(true);
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(
			await fs.access(predecessorPath).then(
				() => true,
				() => false,
			),
		).toBe(true);
	});

	test("Windows staged agent replacement applies a restrictive stage DACL before writing content", async () => {
		const content = "---\nname: executor\ndescription: customized\n---\nUser body";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalAcl = FsMetadataTestHooks.windowsAclOps;
		const originalFile = FsMetadataTestHooks.windowsFileOps;
		const originalStream = FsMetadataTestHooks.windowsStreamOps;
		const originalFlush = AgentTransactionTestHooks.flushWindowsDirectory;
		const events: string[] = [];
		Object.defineProperty(process, "platform", { get: () => "win32", configurable: true });
		FsMetadataTestHooks.windowsFileOps = {
			getFileAttributesW: () => 0x80,
			setFileAttributesW: () => 1,
			lastError: () => 0,
		};
		FsMetadataTestHooks.windowsStreamOps = {
			findFirstStreamW: () => null,
			lastError: () => 38,
		} as unknown as WindowsStreamOps;
		FsMetadataTestHooks.windowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, _securityInfo, owner, group, dacl, sacl, descriptor) {
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				sacl[0] = 404n;
				descriptor[0] = 505n;
				return 0;
			},
			setNamedSecurityInfoW: () => 0,
			getSecurityDescriptorControl: (_descriptor, control) => {
				control[0] = 0;
				return 1;
			},
			setRestrictiveDacl(target) {
				events.push(`acl:${target}`);
			},
			localFree: () => 0,
			lastError: () => 0,
		};
		AgentTransactionTestHooks.flushWindowsDirectory = () => {};
		const open = fs.open;
		const openSpy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await open(...args);
			if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
				const write = handle.writeFile.bind(handle);
				handle.writeFile = (async (...writeArgs: Parameters<typeof handle.writeFile>) => {
					events.push("write");
					return write(...writeArgs);
				}) as typeof handle.writeFile;
			}
			return handle;
		});
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		} finally {
			openSpy.mockRestore();
			AgentTransactionTestHooks.flushWindowsDirectory = originalFlush;
			FsMetadataTestHooks.windowsAclOps = originalAcl;
			FsMetadataTestHooks.windowsFileOps = originalFile;
			FsMetadataTestHooks.windowsStreamOps = originalStream;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
		const aclIndex = events.findIndex(event => event.startsWith("acl:"));
		const writeIndex = events.indexOf("write");
		expect(aclIndex).toBeGreaterThanOrEqual(0);
		expect(events[aclIndex]).toContain(".gjc-migrate-agent-stage-");
		expect(writeIndex).toBeGreaterThan(aclIndex);
		expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
	});

	test("Windows staged agent replacement preserves HIDDEN and SYSTEM attributes", async () => {
		const content = "---\nname: executor\ndescription: customized\n---\nUser body";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const FILE_ATTRIBUTE_HIDDEN = 0x2;
		const FILE_ATTRIBUTE_SYSTEM = 0x4;
		const FILE_ATTRIBUTE_ARCHIVE = 0x20;
		const sourceAttributes = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalAcl = FsMetadataTestHooks.windowsAclOps;
		const originalFile = FsMetadataTestHooks.windowsFileOps;
		const originalStream = FsMetadataTestHooks.windowsStreamOps;
		const originalFlush = AgentTransactionTestHooks.flushWindowsDirectory;
		const stagedAttributes = new Map<string, number>();
		const setAttributeCalls: Array<{ path: string; attributes: number }> = [];
		Object.defineProperty(process, "platform", { get: () => "win32", configurable: true });
		FsMetadataTestHooks.windowsFileOps = {
			getFileAttributesW: file => (file === destination ? sourceAttributes : (stagedAttributes.get(file) ?? 0x80)),
			setFileAttributesW: (file, attributes) => {
				stagedAttributes.set(file, attributes);
				setAttributeCalls.push({ path: file, attributes });
				return 1;
			},
			lastError: () => 0,
		};
		FsMetadataTestHooks.windowsStreamOps = {
			findFirstStreamW: () => null,
			lastError: () => 38,
		} as unknown as WindowsStreamOps;
		FsMetadataTestHooks.windowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, _securityInfo, owner, group, dacl, sacl, descriptor) {
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				sacl[0] = 404n;
				descriptor[0] = 505n;
				return 0;
			},
			setNamedSecurityInfoW: () => 0,
			getSecurityDescriptorControl: (_descriptor, control) => {
				control[0] = 0;
				return 1;
			},
			setRestrictiveDacl: () => {},
			localFree: () => 0,
			lastError: () => 0,
		};
		AgentTransactionTestHooks.flushWindowsDirectory = () => {};
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		} finally {
			AgentTransactionTestHooks.flushWindowsDirectory = originalFlush;
			FsMetadataTestHooks.windowsAclOps = originalAcl;
			FsMetadataTestHooks.windowsFileOps = originalFile;
			FsMetadataTestHooks.windowsStreamOps = originalStream;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
		expect(setAttributeCalls).toHaveLength(1);
		expect(setAttributeCalls[0].path).toContain(".gjc-migrate-agent-stage-");
		expect(setAttributeCalls[0].attributes & FILE_ATTRIBUTE_HIDDEN).not.toBe(0);
		expect(setAttributeCalls[0].attributes & FILE_ATTRIBUTE_SYSTEM).not.toBe(0);
		expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
	});

	test.skipIf(process.platform === "win32")(
		"preserves a differently owned destination's UID and GID across staged replacement",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			const currentUid = typeof process.getuid === "function" ? process.getuid() : 0;
			const currentGid = typeof process.getgid === "function" ? process.getgid() : 0;
			const destinationUid = currentUid + 111;
			const destinationGid = currentGid + 222;
			let stagedUid = currentUid;
			let stagedGid = currentGid;
			const chownCalls: Array<{ uid: number; gid: number }> = [];
			const realLstat = fs.lstat;
			const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (
				file: string,
				options?: { bigint?: boolean },
			) => {
				const stats = await (realLstat as (path: string, opts?: { bigint?: boolean }) => Promise<fsSync.Stats>)(
					file,
					options,
				);
				if (!options?.bigint && file === destination) {
					return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
						uid: destinationUid,
						gid: destinationGid,
					}) as fsSync.Stats;
				}
				return stats;
			}) as typeof fs.lstat);
			const open = fs.open;
			const openSpy = spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
					const stat = handle.stat.bind(handle);
					handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
						const stats = await stat(...statArgs);
						return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
							uid: stagedUid,
							gid: stagedGid,
						}) as fsSync.Stats;
					}) as typeof handle.stat;
					handle.chown = (async (uid, gid) => {
						chownCalls.push({ uid: Number(uid), gid: Number(gid) });
						stagedUid = Number(uid);
						stagedGid = Number(gid);
					}) as typeof handle.chown;
				}
				return handle;
			}) as typeof fs.open);
			try {
				expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			} finally {
				openSpy.mockRestore();
				lstatSpy.mockRestore();
			}
			expect(chownCalls).toEqual([{ uid: destinationUid, gid: destinationGid }]);
			expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
		},
	);

	test.skipIf(process.platform === "win32")(
		"fails closed when different destination ownership cannot be preserved",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			const currentUid = typeof process.getuid === "function" ? process.getuid() : 0;
			const destinationUid = currentUid + 111;
			const realLstat = fs.lstat;
			const lstatSpy = spyOn(fs, "lstat").mockImplementation((async (
				file: string,
				options?: { bigint?: boolean },
			) => {
				const stats = await (realLstat as (path: string, opts?: { bigint?: boolean }) => Promise<fsSync.Stats>)(
					file,
					options,
				);
				if (!options?.bigint && file === destination) {
					return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
						uid: destinationUid,
						gid: destinationUid,
					}) as fsSync.Stats;
				}
				return stats;
			}) as typeof fs.lstat);
			const open = fs.open;
			const openSpy = spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
					handle.chown = (async () => {
						throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
					}) as typeof handle.chown;
				}
				return handle;
			}) as typeof fs.open);
			try {
				const [failed] = await executeActions(planned.actions, { project: true });
				expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(failed.reason).toContain("failed to preserve destination ownership");
			} finally {
				openSpy.mockRestore();
				lstatSpy.mockRestore();
			}
			expect(await fs.readFile(destination, "utf-8")).toBe(content);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test.skipIf(process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() !== 0)(
		"preserves ownership of a differently owned shared agent destination",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const sharedUid = 12345;
			const sharedGid = 12345;
			await fs.chown(destination, sharedUid, sharedGid);
			await fs.chmod(destination, 0o640);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			const persisted = await fs.stat(destination);
			expect({ uid: persisted.uid, gid: persisted.gid, mode: persisted.mode & 0o777 }).toEqual({
				uid: sharedUid,
				gid: sharedGid,
				mode: 0o640,
			});
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"legacy repair preserves custom Darwin ACLs differing from parent defaults",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const sibling = path.join(dest.agentsDir, "sibling.md");
			await fs.writeFile(sibling, "sibling", "utf-8");
			const installed = Bun.spawnSync(["/bin/chmod", "+a", "everyone deny delete", destination], {
				stdout: "pipe",
				stderr: "pipe",
			});
			if (installed.exitCode !== 0) {
				throw new Error(`failed to install Darwin ACL fixture: ${new TextDecoder().decode(installed.stderr)}`);
			}
			const aclLines = (file: string): string[] => {
				const result = Bun.spawnSync(["/bin/ls", "-le", file], { stdout: "pipe", stderr: "pipe" });
				if (result.exitCode !== 0) {
					throw new Error(`failed to inspect Darwin ACL: ${new TextDecoder().decode(result.stderr)}`);
				}
				return new TextDecoder()
					.decode(result.stdout)
					.split(/\r?\n/)
					.filter(line => /^\s+\d+:/.test(line))
					.map(line => line.trim());
			};
			expect(aclLines(sibling)).toEqual([]);
			const before = aclLines(destination);
			expect(before.length).toBeGreaterThan(0);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			expect(aclLines(destination)).toEqual(before);
		},
	);

	test.skipIf(process.platform !== "win32")(
		"legacy repair preserves custom Windows DACLs differing from parent defaults",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser body";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const sibling = path.join(dest.agentsDir, "sibling.md");
			await fs.writeFile(sibling, "sibling", "utf-8");
			const user = process.env.USERNAME;
			if (!user) throw new Error("Missing Windows username");
			const runIcacls = (args: string[]): string => {
				const result = Bun.spawnSync(["icacls", ...args], { stdout: "pipe", stderr: "pipe" });
				if (result.exitCode !== 0) {
					throw new Error(`icacls failed (${result.exitCode}): ${new TextDecoder().decode(result.stderr)}`);
				}
				return new TextDecoder().decode(result.stdout);
			};
			runIcacls([destination, "/inheritance:r", "/grant:r", `${user}:(F)`]);
			const normalize = (output: string, file: string): string => output.split(file).join("<file>");
			const before = normalize(runIcacls([destination]), destination);
			const siblingAcl = normalize(runIcacls([sibling]), sibling);
			expect(before).not.toBe(siblingAcl);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			expect(normalize(runIcacls([destination]), destination)).toBe(before);
		},
	);

	test.skipIf(process.platform !== "win32")("legacy repair preserves Windows named data streams", async () => {
		const candidate = agent("executor");
		await writeDestAgentContent("claude-code-executor", candidate.content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const psPath = `'${destination.replaceAll("'", "''")}'`;
		const runPowerShell = (command: string): string => {
			const result = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], {
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) {
				throw new Error(`PowerShell failed (${result.exitCode}): ${new TextDecoder().decode(result.stderr)}`);
			}
			return new TextDecoder().decode(result.stdout);
		};
		runPowerShell(`Set-Content -LiteralPath ${psPath} -Stream gjc-test -Value 'stream payload'`);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		expect(runPowerShell(`Get-Content -LiteralPath ${psPath} -Stream gjc-test -Raw`).trim()).toBe("stream payload");
	});

	test("complete legacy header with an empty prompt is rejected", async () => {
		for (const body of ["", " \n\t"]) {
			const content = `---\nname: executor\ndescription: interrupted\n---\n${body}`;
			await writeDestAgentContent("claude-code-executor", content);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor")] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0].status).toBe("failed_invalid_destination");
			expect(planned.actions[0].reason).toContain("restore");
			await executeActions(planned.actions, { project: true });
			expect(await fs.readFile(path.join(dest.agentsDir, "claude-code-executor.md"), "utf-8")).toBe(content);
		}
	});

	test("non-force legacy repair refuses the unjournaled Windows truncate when the SACL cannot be read", async () => {
		const content = "---\nname: executor\n---\nOriginal";
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalAclOps = FsMetadataTestHooks.windowsAclOps;
		const originalStreamOps = FsMetadataTestHooks.windowsStreamOps;
		const originalFileOps = FsMetadataTestHooks.windowsFileOps;
		const originalFlush = AgentTransactionTestHooks.flushWindowsDirectory;
		const setSecurityInfo: number[] = [];
		const restrictiveCalls: string[] = [];
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		AgentTransactionTestHooks.flushWindowsDirectory = () => {};
		FsMetadataTestHooks.windowsFileOps = {
			getFileAttributesW: () => 0x80,
			setFileAttributesW: () => 1,
			lastError: () => 0,
		};
		FsMetadataTestHooks.windowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, securityInfo, owner, group, dacl, _sacl, descriptor) {
				if ((securityInfo & 0x8) !== 0) return 1314;
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				descriptor[0] = 505n;
				return 0;
			},
			setNamedSecurityInfoW(_path, _objectType, securityInfo) {
				setSecurityInfo.push(securityInfo);
				return 0;
			},
			getSecurityDescriptorControl: () => 1,
			setRestrictiveDacl(target) {
				restrictiveCalls.push(target);
			},
			localFree: () => 0,
			lastError: () => 0,
		};
		FsMetadataTestHooks.windowsStreamOps = {
			findFirstStreamW: () => null,
			lastError: () => 87,
		} as unknown as WindowsStreamOps;
		try {
			const [executed] = await executeActions(planned.actions, { project: true });
			expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(executed.reason).toContain("SeSecurityPrivilege");
			expect(setSecurityInfo).toEqual([]);
			expect(restrictiveCalls).toEqual([]);
		} finally {
			FsMetadataTestHooks.windowsAclOps = originalAclOps;
			FsMetadataTestHooks.windowsStreamOps = originalStreamOps;
			FsMetadataTestHooks.windowsFileOps = originalFileOps;
			AgentTransactionTestHooks.flushWindowsDirectory = originalFlush;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
		// The automatic repair must not truncate the live file or leave recovery residue.
		expect(await fs.readFile(destination, "utf-8")).toBe(content);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("repair refuses in-place edits made after planning", async () => {
		const content = "---\nname: executor\n---\nOriginal";
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const before = await fs.stat(destination);
		const edited = "---\nname: executor\n---\nUser edit";
		await fs.writeFile(destination, edited);
		expect((await fs.stat(destination)).ino).toBe(before.ino);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
		expect(await fs.readFile(destination, "utf-8")).toBe(edited);
	});

	test.skipIf(process.platform === "win32")(
		"repair opens its directory before publication and retries durability on skip",
		async () => {
			const content = "---\nname: executor\n---\nOriginal";
			await writeDestAgentContent("claude-code-executor", content);
			const input = {
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			};
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration(input);
			const open = fs.open;
			let failOpen = true;
			let syncs = 0;
			const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				if (String(args[0]) === dest.agentsDir && failOpen) throw new Error("directory inaccessible");
				const handle = await open(...args);
				if (String(args[0]) === dest.agentsDir) {
					const sync = handle.sync.bind(handle);
					handle.sync = async () => {
						syncs++;
						if (syncs === 4 || syncs === 5) throw new Error("directory sync failure");
						await sync();
					};
				}
				return handle;
			});
			try {
				expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
				expect(await fs.readFile(destination, "utf-8")).toBe(content);
				failOpen = false;
				expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
				expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
				const retry = await planMigration(input);
				expect((await executeActions(retry.actions, { project: true }))[0].status).toBe("failed_io");
				expect((await executeActions((await planMigration(input)).actions, { project: true }))[0].status).toBe(
					"skipped_exists",
				);
				expect(syncs).toBe(6);
			} finally {
				injected.mockRestore();
			}
		},
	);

	test("identity repair preserves frontmatter comments and layout", async () => {
		const content =
			"---\n# keep role note\nname: executor # legacy role\ndescription: custom # keep desc\n---\nPrompt";
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update" });
		const repaired = planned.actions[0].agent?.content ?? "";
		expect(repaired).toContain("# keep role note");
		expect(repaired).toContain("name: claude-code-executor # legacy role");
		expect(repaired).toContain("description: custom # keep desc");
	});

	test("identity repair preserves CRLF body whitespace and comments", async () => {
		const body = "\r\n  Customized prompt  \r\n<!-- keep this -->\r\n\r\n";
		const content = `\uFEFF---\r\nname: executor\r\ndescription: custom\r\n---\r\n${body}`;
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update" });
		expect(planned.actions[0].agent?.content.endsWith(`---\r\n${body}`)).toBe(true);
		expect(planned.actions[0].agent?.content).toContain("description: custom");
	});

	test.skipIf(process.platform === "win32")(
		"rejects a metadata-only destination change after ACL staging",
		async () => {
			const content = "---\nname: executor\n---\nOriginal";
			await writeDestAgentContent("claude-code-executor", content);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const original = await fs.lstat(destination);
			const open = fs.open;
			const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
					const sync = handle.sync.bind(handle);
					handle.sync = async () => {
						await sync();
						await Bun.sleep(5);
						await fs.chmod(destination, original.mode ^ 0o040);
					};
				}
				return handle;
			});
			try {
				const [failed] = await executeActions(planned.actions, { project: true });
				expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(failed.reason).toContain("changed during repair");
				expect(await fs.readFile(destination, "utf-8")).toBe(content);
			} finally {
				injected.mockRestore();
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"staged repair narrows to a destination mode tightened after the initial lstat",
		async () => {
			const content = "---\nname: executor\n---\nOriginal";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			await fs.chmod(destination, 0o644);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			const lstat = fs.lstat;
			let tightened = false;
			const injected = spyOn(fs, "lstat").mockImplementation((async (
				filePath: fsSync.PathLike,
				options?: fsSync.StatOptions,
			) => {
				const stat = options === undefined ? await lstat(filePath) : await lstat(filePath, options);
				if (!tightened && String(filePath) === destination && options === undefined) {
					tightened = true;
					await fs.chmod(destination, 0o600);
				}
				return stat;
			}) as unknown as typeof fs.lstat);
			try {
				const [executed] = await executeActions(planned.actions, { project: true });
				expect(tightened).toBe(true);
				expect(executed.status).toBe("updated");
				expect((await fs.lstat(destination)).mode & 0o777).toBe(0o600);
				expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
			} finally {
				injected.mockRestore();
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"staged repair preserves the intended destination mode on the ordinary path",
		async () => {
			const content = "---\nname: executor\n---\nOriginal";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			await fs.chmod(destination, 0o640);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
			expect((await fs.lstat(destination)).mode & 0o777).toBe(0o640);
		},
	);

	test("repair refuses destination symlinks introduced after planning", async () => {
		const content = "---\nname: executor\n---\nOriginal";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const outside = path.join(tmp, "outside.md");
		await fs.writeFile(outside, "Outside content");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		await fs.unlink(destination);
		await fs.symlink(outside, destination);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
		expect((await fs.lstat(destination)).isSymbolicLink()).toBe(true);
		expect(await fs.readFile(outside, "utf-8")).toBe("Outside content");
	});

	test("reports persisted overrides even when unsupported-only source produces no candidate", async () => {
		const content = "---\nname: executor\ntools: [unsupported]\n---\nUser edits";
		await writeDestAgentContent("codex-executor", content);
		const planned = await planMigration({
			results: [
				result({
					diagnostics: [
						{
							source: "codex",
							type: "agent",
							status: "failed_invalid_source",
							message: "unsupported-only tools",
						},
					],
				}),
			],
			destinations: dest,
			force: false,
		});
		expect(planned.warnings).toContainEqual(
			expect.objectContaining({
				source: "codex",
				type: "agent",
				message: expect.stringContaining('change its frontmatter name to "codex-executor"'),
			}),
		);
		expect(await fs.readFile(path.join(dest.agentsDir, "codex-executor.md"), "utf-8")).toBe(content);
	});

	test("already repaired destination is untouched on rerun", async () => {
		const content = "---\nname: claude-code-executor\n---\nCustomized";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const before = await fs.stat(destination);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		await executeActions(planned.actions, { project: true });
		expect(await fs.readFile(destination, "utf-8")).toBe(content);
		expect((await fs.stat(destination)).mtimeMs).toBe(before.mtimeMs);
	});

	test("unprefixed user roles are not copied or reported as migration leftovers", async () => {
		await writeDestAgentContent("executor", "---\nname: executor\n---\nUser role");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "create" });
		expect(planned.actions[0].agent?.content).not.toContain("User role");
		expect(planned.warnings).toEqual([]);
	});

	test("invalid partial repair destination is reported instead of silently skipped", async () => {
		await writeDestAgentContent("claude-code-executor", "---\nname:");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		expect(planned.actions[0].reason).toContain("restore");
	});

	test("failed repair write preserves original contents and can be retried", async () => {
		const content = "---\nname: executor\ndescription: customized\n---\nUser body";
		await writeDestAgentContent("claude-code-executor", content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const input = {
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		};
		const planned = await planMigration(input);
		let injectionReached = false;
		const open = fs.open;
		const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await open(...args);
			if (String(args[0]).includes(".gjc-migrate-agent-stage-")) {
				const write = handle.writeFile.bind(handle);
				handle.writeFile = async () => {
					injectionReached = true;
					await write("partial");
					throw new Error("injected write failure");
				};
			}
			return handle;
		});
		try {
			const executed = await executeActions(planned.actions, { project: true });
			expect(executed[0].status).toBe("failed_io");
		} finally {
			injected.mockRestore();
		}
		expect(injectionReached).toBe(true);
		expect(await fs.readFile(destination, "utf-8")).toBe(content);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		const retried = await planMigration(input);
		expect((await executeActions(retried.actions, { project: true }))[0].status).toBe("updated");
		expect(await fs.readFile(destination, "utf-8")).toContain("User body");
	});

	test("non-force repair skips an unrelated protected identity at the destination", async () => {
		const existing = "---\nname: critic\ndescription: Custom critic\n---\nCustom critic prompt";
		await writeDestAgentContent("claude-code-executor", existing);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		await executeActions(planned.actions, { project: true });
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		expect(await fs.readFile(destination, "utf-8")).toBe(existing);
	});

	test("strict-prefix legacy prompt edit is preserved unless --force is requested", async () => {
		const complete =
			"---\nname: executor\ndescription: Full legacy agent\n---\nComplete prompt body that must survive recovery.\n";
		// A user can intentionally shorten only the prompt while leaving legacy
		// protected-role frontmatter intact. This is byte-identical to an
		// interrupted base-version write, so non-force migration must not overwrite it.
		const shortened = complete.slice(0, complete.length - 20);
		await writeDestAgentContent("claude-code-executor", shortened);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", complete)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({
			operation: "fail",
			status: "failed_invalid_destination",
		});
		expect(planned.actions[0].reason).toContain("strict prefix");
		expect(planned.actions[0].reason).toContain("--force");
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_invalid_destination");
		expect(await fs.readFile(destination, "utf-8")).toBe(shortened);

		const forced = await planMigration({
			results: [result({ agentCandidates: [agent("executor", complete)] })],
			destinations: dest,
			force: true,
		});
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect((await executeActions(forced.actions, { project: true }))[0].status).toBe("updated");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("Complete prompt body that must survive recovery.");
	});

	test("changed source cannot certify a truncated base-version write as complete", async () => {
		const oldComplete =
			"---\nname: executor\ndescription: Old source description\n---\nOld prompt body that was interrupted mid-write.";
		const partial = oldComplete.slice(0, oldComplete.length - 15);
		await writeDestAgentContent("claude-code-executor", partial);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const changed = agent(
			"executor",
			"---\nname: executor\ndescription: New source description\n---\nNew prompt body from the changed source.",
		);
		const planned = await planMigration({
			results: [result({ agentCandidates: [changed] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({
			operation: "fail",
			status: "failed_invalid_destination",
		});
		expect(planned.actions[0].reason).toContain("complete");
		expect(planned.actions[0].reason).toContain("--force");
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_invalid_destination");
		expect(await fs.readFile(destination, "utf-8")).toBe(partial);

		const forced = await planMigration({
			results: [result({ agentCandidates: [changed] })],
			destinations: dest,
			force: true,
		});
		expect(forced.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect((await executeActions(forced.actions, { project: true }))[0].status).toBe("updated");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("New prompt body from the changed source.");
	});

	test("retained transaction predecessor restores customized protected agent before repair", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("executor", oldContent);
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, candidate.content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("User customized protected prompt");
		const entries = await fs.readdir(dest.agentsDir);
		expect(entries).toContain("claude-code-executor.md");
		expect(entries).not.toContain(path.basename(moved.predecessorPath));
		expect(entries.some(name => name.startsWith(".gjc-migrate-agent-transaction-"))).toBe(false);
	});

	test("divergent retry candidate still restores a verified retained predecessor before reporting failure", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nOld customized prompt";
		const candidate = agent("executor", "---\nname: executor\ndescription: custom\n---\nDifferent candidate prompt");
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, candidate.content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		const [executed] = await executeActions(planned.actions, { project: true });
		expect(executed).toMatchObject({ operation: "fail", status: "failed_invalid_destination" });
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("forced recovery restores a retained predecessor before replacing it with the forced candidate", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nOld customized prompt";
		const candidate = agent("executor", "---\nname: executor\ndescription: custom\n---\nForced replacement prompt");
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const markerPath = await writeRetainedTransactionMarker(
			destination,
			moved.oldStat,
			oldContent,
			candidate.content,
		);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: true,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		expect(planned.actions[0].agent?.expectedContent).toBe(oldContent);
		expect(planned.actions[0].agent?.content).toContain("Forced replacement prompt");
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("Forced replacement prompt");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		expect(
			await fs.access(markerPath).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	test("retained predecessor restore publishes without hard links", async () => {
		const oldContent = "---\nname: custom-agent\ndescription: mine\n---\nMy customized prompt";
		await writeDestAgentContent("custom-agent", oldContent);
		const destination = path.join(dest.agentsDir, "custom-agent.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("custom-agent", "---\nname: custom-agent\ndescription: source\n---\nSource prompt");
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, candidate.content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		const link = spyOn(fs, "link").mockImplementation(async () => {
			throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
		});
		try {
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		} finally {
			link.mockRestore();
		}
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
	});

	test("retained transaction predecessor restores customized agent instead of creating source candidate", async () => {
		const oldContent = "---\nname: custom-agent\ndescription: mine\n---\nMy customized prompt";
		await writeDestAgentContent("custom-agent", oldContent);
		const destination = path.join(dest.agentsDir, "custom-agent.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("custom-agent", "---\nname: custom-agent\ndescription: source\n---\nSource prompt");
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, candidate.content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
	});

	test("markerless retained predecessor restores customized agent instead of creating source candidate", async () => {
		const oldContent = "---\nname: custom-agent\ndescription: mine\n---\nMy customized prompt";
		await writeDestAgentContent("custom-agent", oldContent);
		const destination = path.join(dest.agentsDir, "custom-agent.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("custom-agent", "---\nname: custom-agent\ndescription: source\n---\nSource prompt");
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
	});

	test("markerless recovery rejects another source's ambiguous bare protected-role predecessor", async () => {
		const codexContent = "---\nname: executor\ndescription: Codex\n---\nCodex customized prompt";
		await writeDestAgentContent("codex-executor", codexContent);
		const codexDestination = path.join(dest.agentsDir, "codex-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(codexDestination);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({
			operation: "fail",
			status: "failed_invalid_destination",
		});
		expect(planned.actions[0].reason).toContain("ambiguous");
		expect(await fs.readdir(dest.agentsDir)).toEqual([path.basename(moved.predecessorPath)]);
	});

	test("completed retained transaction marker is cleaned on retry", async () => {
		const oldContent = "---\nname: executor\n---\nOld prompt";
		const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, newContent);
		await fs.writeFile(destination, newContent, "utf-8");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test.skipIf(process.platform === "win32")(
		"forged marker in a shared sticky directory cannot unlink a sibling agent",
		async () => {
			const targetContent = "---\nname: executor\n---\nTarget prompt";
			const victimContent = "---\nname: victim\n---\nVictim prompt";
			await writeDestAgentContent("claude-code-executor", targetContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const victimName = `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`;
			const victimPath = path.join(dest.agentsDir, victimName);
			await fs.writeFile(victimPath, victimContent, "utf-8");
			const [destinationStat, victimStat] = await Promise.all([
				fs.lstat(destination, { bigint: true }),
				fs.lstat(victimPath, { bigint: true }),
			]);
			await writeAgentTransactionMarker(destination, {
				version: 1,
				destination: path.basename(destination),
				destinationDev: destinationStat.dev.toString(),
				destinationIno: destinationStat.ino.toString(),
				destinationSha256: testSha256(targetContent),
				sourceDev: victimStat.dev.toString(),
				sourceIno: victimStat.ino.toString(),
				sourceSha256: testSha256(victimContent),
				...testPublicationMetadataField(destination),
				stagedName: victimName,
			});
			await fs.chmod(dest.agentsDir, 0o1777);
			try {
				const [executed] = await executeActions(
					[
						{
							source: "claude-code",
							type: "agent",
							operation: "skip",
							status: "skipped_exists",
							destination,
							agent: { content: targetContent, cleanupRetained: true },
						},
					],
					{ project: true },
				);
				expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(await fs.readFile(victimPath, "utf-8")).toBe(victimContent);
				expect(await fs.readFile(destination, "utf-8")).toBe(targetContent);
				expect(
					await fs.access(agentTransactionMarkerPath(destination)).then(
						() => true,
						() => false,
					),
				).toBe(true);
			} finally {
				await fs.chmod(dest.agentsDir, 0o700);
			}
		},
	);

	test("marker stagedName outside the agent staging namespace cannot target a sibling agent", async () => {
		const targetContent = "---\nname: executor\n---\nTarget prompt";
		const victimContent = "---\nname: victim\n---\nVictim prompt";
		await writeDestAgentContent("claude-code-executor", targetContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const victimPath = path.join(dest.agentsDir, "victim.md");
		await fs.writeFile(victimPath, victimContent, "utf-8");
		const [destinationStat, victimStat] = await Promise.all([
			fs.lstat(destination, { bigint: true }),
			fs.lstat(victimPath, { bigint: true }),
		]);
		await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: destinationStat.dev.toString(),
			destinationIno: destinationStat.ino.toString(),
			destinationSha256: testSha256(targetContent),
			sourceDev: victimStat.dev.toString(),
			sourceIno: victimStat.ino.toString(),
			sourceSha256: testSha256(victimContent),
			...testPublicationMetadataField(destination),
			stagedName: "victim.md",
		});
		const [executed] = await executeActions(
			[
				{
					source: "claude-code",
					type: "agent",
					operation: "skip",
					status: "skipped_exists",
					destination,
					agent: { content: targetContent, cleanupRetained: true },
				},
			],
			{ project: true },
		);
		expect(executed.status).toBe("skipped_exists");
		expect(await fs.readFile(victimPath, "utf-8")).toBe(victimContent);
		expect((await fs.readdir(dest.agentsDir)).sort()).toEqual(["claude-code-executor.md", "victim.md"]);
	});

	test("retry reconciles the POSIX PID-bearing retained predecessor before deleting the marker", async () => {
		const oldContent = "---\nname: executor\n---\nOld prompt";
		const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const stagedName = `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`;
		const stagedPath = path.join(dest.agentsDir, stagedName);
		await fs.writeFile(stagedPath, newContent, "utf-8");
		const sourceStat = await fs.lstat(stagedPath, { bigint: true });
		await fs.rm(stagedPath);
		const pidAlias = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-${hexU64(sourceStat.dev)}-${hexU64(sourceStat.ino)}-${process.pid}`,
		);
		await fs.rename(destination, pidAlias);
		await fs.writeFile(destination, newContent, "utf-8");
		await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: oldStat.dev.toString(),
			destinationIno: oldStat.ino.toString(),
			destinationSha256: testSha256(oldContent),
			sourceDev: sourceStat.dev.toString(),
			sourceIno: sourceStat.ino.toString(),
			sourceSha256: testSha256(newContent),
			...testPublicationMetadataField(destination),
			stagedName,
		});
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test.skipIf(process.platform === "win32")(
		"retry reconciles metadata mutated on the PID-bearing retained predecessor before removing it",
		async () => {
			const oldContent = "---\nname: executor\n---\nOld prompt";
			const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const oldStat = await fs.lstat(destination, { bigint: true });
			const stagedName = `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`;
			const stagedPath = path.join(dest.agentsDir, stagedName);
			await fs.writeFile(stagedPath, newContent, "utf-8");
			const sourceStat = await fs.lstat(stagedPath, { bigint: true });
			await fs.rm(stagedPath);
			const pidAlias = path.join(
				dest.agentsDir,
				`.gjc-exact-replace-source-${hexU64(sourceStat.dev)}-${hexU64(sourceStat.ino)}-${process.pid}`,
			);
			await fs.rename(destination, pidAlias);
			await fs.writeFile(destination, newContent, "utf-8");
			// A concurrent POSIX metadata change after the exchange survives only on
			// the retained predecessor, never on the published successor.
			await fs.chmod(pidAlias, 0o640);
			await writeAgentTransactionMarker(destination, {
				version: 1,
				destination: path.basename(destination),
				destinationDev: oldStat.dev.toString(),
				destinationIno: oldStat.ino.toString(),
				destinationSha256: testSha256(oldContent),
				sourceDev: sourceStat.dev.toString(),
				sourceIno: sourceStat.ino.toString(),
				sourceSha256: testSha256(newContent),
				...testPublicationMetadataField(destination),
				stagedName,
			});
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor")] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
			expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
			expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
			expect((await fs.lstat(destination)).mode & 0o777).toBe(0o640);
			expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test("retry reconciles a pre-exchange source-cleanup placeholder before retiring the marker", async () => {
		const oldContent = "---\nname: executor\n---\nOld prompt";
		const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const stagedName = `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`;
		const stagedPath = path.join(dest.agentsDir, stagedName);
		await fs.writeFile(stagedPath, newContent, "utf-8");
		const sourceStat = await fs.lstat(stagedPath, { bigint: true });
		const aliasPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-${hexU64(sourceStat.dev)}-${hexU64(sourceStat.ino)}-${process.pid}`,
		);
		await fs.rename(destination, aliasPath);
		await fs.link(stagedPath, destination);
		const placeholderPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-cleanup-${hexU64(sourceStat.ino)}-${process.pid}`,
		);
		await fs.writeFile(placeholderPath, "", { mode: 0o600 });
		await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: oldStat.dev.toString(),
			destinationIno: oldStat.ino.toString(),
			destinationSha256: testSha256(oldContent),
			sourceDev: sourceStat.dev.toString(),
			sourceIno: sourceStat.ino.toString(),
			sourceSha256: testSha256(newContent),
			...testPublicationMetadataField(destination),
			stagedName,
		});
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		expect(
			await fs.access(agentTransactionMarkerPath(destination)).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	test("retry reconciles an exchanged source-cleanup placeholder at the staged path", async () => {
		const oldContent = "---\nname: executor\n---\nOld prompt";
		const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const stagedName = `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`;
		const stagedPath = path.join(dest.agentsDir, stagedName);
		await fs.writeFile(stagedPath, newContent, "utf-8");
		const sourceStat = await fs.lstat(stagedPath, { bigint: true });
		const aliasPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-${hexU64(sourceStat.dev)}-${hexU64(sourceStat.ino)}-${process.pid}`,
		);
		await fs.rename(destination, aliasPath);
		await fs.link(stagedPath, destination);
		const quarantinePath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-cleanup-${hexU64(sourceStat.ino)}-${process.pid}`,
		);
		await fs.rename(stagedPath, quarantinePath);
		await fs.writeFile(stagedPath, "", { mode: 0o600 });
		const generated = await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: oldStat.dev.toString(),
			destinationIno: oldStat.ino.toString(),
			destinationSha256: testSha256(oldContent),
			sourceDev: sourceStat.dev.toString(),
			sourceIno: sourceStat.ino.toString(),
			sourceSha256: testSha256(newContent),
			...testPublicationMetadataField(destination),
			stagedName,
		});
		expect(generated).toBeTruthy();
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("retry rejects an unauthenticated empty source-cleanup placeholder", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const destinationStat = await fs.lstat(destination, { bigint: true });
		const placeholderPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-source-cleanup-${hexU64(222n)}-${process.pid}`,
		);
		await fs.writeFile(placeholderPath, "", { mode: 0o600 });
		const markerPath = await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: destinationStat.dev.toString(),
			destinationIno: destinationStat.ino.toString(),
			destinationSha256: testSha256(oldContent),
			sourceDev: "111",
			sourceIno: "222",
			sourceSha256: testSha256(oldContent),
			...testPublicationMetadataField(destination),
			stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
		});
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", oldContent)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		const [executed] = await executeActions(planned.actions, { project: true });
		expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
		expect(await fs.readFile(placeholderPath, "utf-8")).toBe("");
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(
			await fs.access(markerPath).then(
				() => true,
				() => false,
			),
		).toBe(true);
	});

	test("successful legacy repair removes its replacement quarantine residue", async () => {
		const candidate = agent("executor");
		await writeDestAgentContent("claude-code-executor", candidate.content);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("retry reconciles a hex-PID scrubbed destination quarantine before removing the marker", async () => {
		const oldContent = "---\nname: executor\ndescription: Test agent\n---\nTest prompt";
		const newContent = "---\nname: claude-code-executor\ndescription: Test agent\n---\nTest prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const quarantinePath = path.join(dest.agentsDir, `.gjc-exact-replace-destination-${hexU64(oldStat.ino)}-a1b`);
		await fs.rename(destination, quarantinePath);
		await fs.truncate(quarantinePath, 0);
		await fs.writeFile(destination, newContent, "utf-8");
		await writeAgentTransactionMarker(destination, {
			version: 1,
			destination: path.basename(destination),
			destinationDev: oldStat.dev.toString(),
			destinationIno: oldStat.ino.toString(),
			destinationSha256: testSha256(oldContent),
			sourceDev: "111",
			sourceIno: "222",
			sourceSha256: testSha256(newContent),
			...testPublicationMetadataField(destination),
			stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
		});
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("skipped_exists");
		expect(await fs.readFile(destination, "utf-8")).toBe(newContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		expect(
			await fs.access(agentTransactionMarkerPath(destination)).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	test("completed marker cleanup waits for a live destination transaction lock", async () => {
		const oldContent = "---\nname: executor\n---\nOld prompt";
		const newContent = "---\nname: claude-code-executor\n---\nOld prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		await writeRetainedTransactionMarker(destination, moved.oldStat, oldContent, newContent);
		await fs.writeFile(destination, newContent, "utf-8");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		const acquired = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const holder = withFileLock(destination, async () => {
			acquired.resolve();
			await release.promise;
		});
		await acquired.promise;
		const execution = executeActions(planned.actions, { project: true });
		let settled = false;
		const completed = execution.then(result => {
			settled = true;
			return result;
		});
		await Bun.sleep(150);
		expect(settled).toBe(false);
		expect(await fs.readdir(dest.agentsDir)).toContain(path.basename(moved.predecessorPath));
		release.resolve();
		await holder;
		expect((await completed)[0].status).toBe("skipped_exists");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
	});

	test("interrupted marker write leaves no invalid marker and retry succeeds", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const input = {
			results: [result({ agentCandidates: [agent("executor", oldContent)] })],
			destinations: dest,
			force: false,
		};
		const planned = await planMigration(input);
		const markerPath = agentTransactionMarkerPath(destination);
		const open = fs.open;
		const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await open(...args);
			if (String(args[0]).startsWith(markerPath)) {
				const write = handle.writeFile.bind(handle);
				handle.writeFile = async () => {
					await write("{");
					throw new Error("injected marker write failure");
				};
			}
			return handle;
		});
		try {
			const executed = await executeActions(planned.actions, { project: true });
			expect(executed[0]).toMatchObject({ operation: "fail", status: "failed_io" });
		} finally {
			injected.mockRestore();
		}
		expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		const retried = await planMigration(input);
		expect(retried.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect((await executeActions(retried.actions, { project: true }))[0].status).toBe("updated");
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("User customized protected prompt");
	});

	test("malformed leftover marker is safely cleaned and retried", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const markerPath = agentTransactionMarkerPath(destination);
		await fs.writeFile(markerPath, "{", "utf-8");
		const input = {
			results: [result({ agentCandidates: [agent("executor", oldContent)] })],
			destinations: dest,
			force: false,
		};
		const planned = await planMigration(input);
		expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("updated");
		const entries = await fs.readdir(dest.agentsDir);
		expect(entries).toContain("claude-code-executor.md");
		expect(entries.some(name => name.startsWith(".gjc-migrate-agent-transaction-"))).toBe(false);
		expect(
			await fs.access(markerPath).then(
				() => true,
				() => false,
			),
		).toBe(false);
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("User customized protected prompt");
	});

	test("malformed marker with an absent destination does not block create", async () => {
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const destination = path.join(dest.agentsDir, "custom-agent.md");
		const markerPath = agentTransactionMarkerPath(destination);
		await fs.writeFile(markerPath, "{", "utf-8");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("custom-agent")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "create", status: "imported" });
		expect(planned.actions[0].agent?.cleanupRetained).toBe(true);
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("imported");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
		expect(await fs.readFile(destination, "utf-8")).toContain("name: custom-agent");
	});

	test.skipIf(process.platform === "win32")(
		"transaction marker reader rejects a FIFO marker without blocking",
		async () => {
			await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
			const markerPath = agentTransactionMarkerPath(path.join(dest.agentsDir, "custom-agent.md"));
			expect(Bun.spawnSync(["mkfifo", markerPath]).exitCode).toBe(0);
			await expect(readAgentTransactionMarker(markerPath)).rejects.toThrow(/not a regular file/);
		},
	);

	test("case-sensitive Windows destinations keep distinct marker identity and ownership", async () => {
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const upperDestination = path.join(dest.agentsDir, "Foo.md");
		const lowerDestination = path.join(dest.agentsDir, "foo.md");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalHook = AgentTransactionTestHooks.directoryCaseSensitive;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		AgentTransactionTestHooks.directoryCaseSensitive = () => true;
		try {
			expect(agentTransactionMarkerPath(upperDestination)).not.toBe(agentTransactionMarkerPath(lowerDestination));
			await fs.writeFile(
				agentTransactionMarkerPath(lowerDestination),
				JSON.stringify({
					version: 1,
					destination: "Foo.md",
					destinationDev: "1",
					destinationIno: "2",
					destinationSha256: testSha256("old"),
					sourceDev: "3",
					sourceIno: "4",
					sourceSha256: testSha256("new"),
					stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
				}),
				"utf-8",
			);
			await expect(cleanupRetainedAgentTransaction(lowerDestination)).rejects.toThrow(/different destination/);
		} finally {
			AgentTransactionTestHooks.directoryCaseSensitive = originalHook;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});

	test("oversized transaction marker is rejected before parsing", async () => {
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const markerPath = agentTransactionMarkerPath(path.join(dest.agentsDir, "custom-agent.md"));
		await fs.writeFile(markerPath, "x".repeat(4097), "utf-8");
		await expect(readAgentTransactionMarker(markerPath)).rejects.toBeInstanceOf(MalformedAgentTransactionMarkerError);
	});

	test("transaction marker identity decimals outside u64 are rejected", async () => {
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const markerPath = agentTransactionMarkerPath(path.join(dest.agentsDir, "custom-agent.md"));
		const marker = {
			version: 1,
			destination: "custom-agent.md",
			destinationDev: "1",
			destinationIno: "2",
			destinationSha256: testSha256("old"),
			sourceDev: "3",
			sourceIno: "4",
			sourceSha256: testSha256("new"),
			stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
		};
		await fs.writeFile(markerPath, JSON.stringify({ ...marker, destinationDev: "18446744073709551616" }), "utf-8");
		await expect(readAgentTransactionMarker(markerPath)).rejects.toThrow(/invalid destinationDev/);
		await fs.writeFile(markerPath, JSON.stringify({ ...marker, sourceIno: "9".repeat(100) }), "utf-8");
		await expect(readAgentTransactionMarker(markerPath)).rejects.toThrow(/invalid sourceIno/);
	});

	test("interrupted markerless restore reconciles a hard-linked retained alias on retry", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const oldStat = await fs.lstat(destination, { bigint: true });
		const predecessorPath = path.join(
			dest.agentsDir,
			`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
		);
		await fs.link(destination, predecessorPath);
		expect((await fs.lstat(destination, { bigint: true })).nlink).toBe(2n);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", oldContent)] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(predecessorPath);
		const [executed] = await executeActions(planned.actions, { project: true });
		expect(executed.status).toBe("updated");
		const entries = await fs.readdir(dest.agentsDir);
		expect(entries).toContain("claude-code-executor.md");
		expect(entries).not.toContain(path.basename(predecessorPath));
		expect(entries.some(name => name.startsWith(".gjc-migrate-agent-transaction-"))).toBe(false);
		expect((await fs.lstat(destination, { bigint: true })).nlink).toBe(1n);
		const persisted = await fs.readFile(destination, "utf-8");
		expect(persisted).toContain("name: claude-code-executor");
		expect(persisted).toContain("User customized protected prompt");
	});

	test("restore retains recovery state when the restored destination directory barrier fails", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("executor", oldContent);
		const markerPath = await writeRetainedTransactionMarker(
			destination,
			moved.oldStat,
			oldContent,
			candidate.content,
		);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(moved.predecessorPath);

		const open = fs.open;
		let failSync = true;
		let directorySyncs = 0;
		const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await open(...args);
			if (String(args[0]) === dest.agentsDir) {
				const sync = handle.sync.bind(handle);
				handle.sync = async () => {
					directorySyncs++;
					if (failSync) throw new Error("injected directory sync failure");
					await sync();
				};
			}
			return handle;
		});
		try {
			const [failed] = await executeActions(planned.actions, { project: true });
			expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(failed.reason).toContain("injected directory sync failure");
			expect(directorySyncs).toBe(1);
			expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
			expect(await fs.readdir(dest.agentsDir)).toEqual(
				expect.arrayContaining([
					"claude-code-executor.md",
					path.basename(moved.predecessorPath),
					path.basename(markerPath),
				]),
			);
			failSync = false;
			const retried = await planMigration({
				results: [result({ agentCandidates: [candidate] })],
				destinations: dest,
				force: false,
			});
			expect((await executeActions(retried.actions, { project: true }))[0].status).toBe("updated");
			expect(directorySyncs).toBeGreaterThanOrEqual(3);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		} finally {
			injected.mockRestore();
		}
	});

	test.skipIf(process.platform === "win32")(
		"already-linked restore retains the retained alias when the destination barrier fails",
		async () => {
			const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", oldContent);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const oldStat = await fs.lstat(destination, { bigint: true });
			const predecessorPath = path.join(
				dest.agentsDir,
				`.gjc-exact-replace-destination-${hexU64(oldStat.dev)}-${hexU64(oldStat.ino)}`,
			);
			await fs.link(destination, predecessorPath);
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", oldContent)] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(predecessorPath);
			const open = fs.open;
			const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]) === dest.agentsDir) {
					handle.sync = async () => {
						throw new Error("injected alias barrier failure");
					};
				}
				return handle;
			});
			try {
				const [failed] = await executeActions(planned.actions, { project: true });
				expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(failed.reason).toContain("injected alias barrier failure");
				expect(await fs.readdir(dest.agentsDir)).toEqual(
					expect.arrayContaining(["claude-code-executor.md", path.basename(predecessorPath)]),
				);
			} finally {
				injected.mockRestore();
			}
		},
	);

	test("windows restore uses the native directory barrier before removing recovery state", async () => {
		const oldContent = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
		await writeDestAgentContent("claude-code-executor", oldContent);
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const moved = await moveDestinationToRetainedPredecessor(destination);
		const candidate = agent("executor", oldContent);
		const markerPath = await writeRetainedTransactionMarker(
			destination,
			moved.oldStat,
			oldContent,
			candidate.content,
		);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		const flushed: string[] = [];
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalHook = AgentTransactionTestHooks.flushWindowsDirectory;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		AgentTransactionTestHooks.flushWindowsDirectory = directory => {
			flushed.push(directory);
			throw new Error("injected windows barrier failure");
		};
		try {
			const [failed] = await executeActions(planned.actions, { project: true });
			expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(failed.reason).toContain("injected windows barrier failure");
			expect(flushed).toEqual([dest.agentsDir]);
			expect(await fs.readdir(dest.agentsDir)).toEqual(
				expect.arrayContaining([
					"claude-code-executor.md",
					path.basename(moved.predecessorPath),
					path.basename(markerPath),
				]),
			);
		} finally {
			AgentTransactionTestHooks.flushWindowsDirectory = originalHook;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});

	test.skipIf(process.platform === "win32")(
		"windows repair flushes marker publication and cleanup before retiring recovery state",
		async () => {
			const content = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const candidate = agent("executor", content);
			const planned = await planMigration({
				results: [result({ agentCandidates: [candidate] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
			const markerPath = agentTransactionMarkerPath(destination);
			const snapshots: Array<{ markerExists: boolean; destination: string; residue: string[] }> = [];
			const originalHook = AgentTransactionTestHooks.flushWindowsDirectory;
			AgentTransactionTestHooks.flushWindowsDirectory = directory => {
				snapshots.push({
					markerExists: fsSync.existsSync(markerPath),
					destination: fsSync.readFileSync(destination, "utf-8"),
					residue: fsSync
						.readdirSync(directory)
						.filter(
							name => name.startsWith(".gjc-exact-replace-") || name.startsWith(".gjc-migrate-agent-stage-"),
						),
				});
			};
			try {
				const [executed] = await withWindowsDurabilityAfterStageSync(() =>
					executeActions(planned.actions, { project: true }),
				);
				expect(executed.status).toBe("updated");
			} finally {
				AgentTransactionTestHooks.flushWindowsDirectory = originalHook;
			}
			expect(snapshots).toHaveLength(4);
			expect(snapshots[0]).toMatchObject({ markerExists: true, destination: content });
			expect(snapshots[1].markerExists).toBe(true);
			expect(snapshots[1].destination).toContain("name: claude-code-executor");
			expect(snapshots[2]).toMatchObject({ markerExists: true, residue: [] });
			expect(snapshots[3]).toMatchObject({ markerExists: false, residue: [] });
			const persisted = await fs.readFile(destination, "utf-8");
			expect(persisted).toContain("name: claude-code-executor");
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test.skipIf(process.platform === "win32")(
		"windows repair keeps its marker when destination publication durability fails",
		async () => {
			const content = "---\nname: executor\ndescription: custom\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const candidate = agent("executor", content);
			const planned = await planMigration({
				results: [result({ agentCandidates: [candidate] })],
				destinations: dest,
				force: false,
			});
			const markerPath = agentTransactionMarkerPath(destination);
			let flushes = 0;
			const originalHook = AgentTransactionTestHooks.flushWindowsDirectory;
			AgentTransactionTestHooks.flushWindowsDirectory = () => {
				flushes++;
				if (flushes === 2) throw new Error("injected destination barrier failure");
			};
			let failed: Awaited<ReturnType<typeof executeActions>>[number];
			try {
				[failed] = await withWindowsDurabilityAfterStageSync(() =>
					executeActions(planned.actions, { project: true }),
				);
			} finally {
				AgentTransactionTestHooks.flushWindowsDirectory = originalHook;
			}
			expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(failed.reason).toContain("injected destination barrier failure");
			expect(await fs.readFile(destination, "utf-8")).toContain("name: claude-code-executor");
			expect(await fs.readdir(dest.agentsDir)).toEqual(
				expect.arrayContaining(["claude-code-executor.md", path.basename(markerPath)]),
			);
		},
	);

	test("repair refuses an edit made after the final destination snapshot", async () => {
		const content = "---\nname: executor\n---\nOriginal";
		await writeDestAgentContent("claude-code-executor", content);
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("executor", content)] })],
			destinations: dest,
			force: false,
		});
		const destination = path.join(dest.agentsDir, "claude-code-executor.md");
		const edited = "---\nname: executor\n---\nConcurrent edit";
		const readFile = fs.readFile;
		let destinationReads = 0;
		const injected = spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
			const result = await readFile(...args);
			if (String(args[0]) === destination && ++destinationReads === 2) {
				await fs.writeFile(destination, edited);
			}
			return result;
		}) as typeof fs.readFile);
		try {
			const [executed] = await executeActions(planned.actions, { project: true });
			expect(executed.status).toBe("failed_io");
			expect(executed.reason).toContain("changed during repair");
			expect(await fs.readFile(destination, "utf-8")).toBe(edited);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		} finally {
			injected.mockRestore();
		}
	});

	test.skipIf(process.platform === "win32")(
		"windows create retry retries the directory durability barrier before reporting reconciliation",
		async () => {
			const input = {
				results: [result({ agentCandidates: [agent("custom-agent")] })],
				destinations: dest,
				force: false,
			};
			const planned = await planMigration(input);
			const destination = path.join(dest.agentsDir, "custom-agent.md");
			const originalHook = AgentTransactionTestHooks.flushWindowsDirectory;
			const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			let flushes = 0;
			AgentTransactionTestHooks.flushWindowsDirectory = () => {
				flushes++;
				if (flushes === 1) throw new Error("initial barrier failure");
			};
			try {
				const [failed] = await withWindowsDurabilityAfterStageSync(() =>
					executeActions(planned.actions, { project: true }),
				);
				expect(failed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(failed.reason).toContain("initial barrier failure");
				expect(await fs.readFile(destination, "utf-8")).toContain("name: custom-agent");

				const retried = await planMigration(input);
				expect(retried.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
				expect(retried.actions[0].agent?.syncDirectory).toBe(true);

				Object.defineProperty(process, "platform", { value: "win32", configurable: true });
				AgentTransactionTestHooks.flushWindowsDirectory = () => {
					flushes++;
					throw new Error("retry barrier failure");
				};
				const [stillFailed] = await executeActions(retried.actions, { project: true });
				expect(stillFailed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(stillFailed.reason).toContain("retry barrier failure");
				expect(flushes).toBe(2);

				const flushedRetry: string[] = [];
				AgentTransactionTestHooks.flushWindowsDirectory = directory => {
					flushes++;
					flushedRetry.push(directory);
				};
				const [reconciled] = await executeActions(retried.actions, { project: true });
				expect(reconciled).toMatchObject({ operation: "skip", status: "skipped_exists" });
				expect(flushedRetry).toEqual([dest.agentsDir]);
				expect(flushes).toBe(3);
				expect(await fs.readFile(destination, "utf-8")).toContain("name: custom-agent");
			} finally {
				AgentTransactionTestHooks.flushWindowsDirectory = originalHook;
				if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"retry after a failed non-protected create durability barrier re-syncs the directory",
		async () => {
			const input = {
				results: [result({ agentCandidates: [agent("custom-agent")] })],
				destinations: dest,
				force: false,
			};
			const planned = await planMigration(input);
			const destination = path.join(dest.agentsDir, "custom-agent.md");
			const open = fs.open;
			let syncs = 0;
			let failFirstSync = true;
			const injected = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
				const handle = await open(...args);
				if (String(args[0]) === dest.agentsDir) {
					const sync = handle.sync.bind(handle);
					handle.sync = async () => {
						syncs++;
						if (failFirstSync && syncs === 1) throw new Error("directory sync failure");
						await sync();
					};
				}
				return handle;
			});
			try {
				expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("failed_io");
				expect(await fs.readFile(destination, "utf-8")).toContain("name: custom-agent");
				failFirstSync = false;
				const retried = await planMigration(input);
				expect(retried.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
				expect(retried.actions[0].agent?.syncDirectory).toBe(true);
				expect((await executeActions(retried.actions, { project: true }))[0].status).toBe("skipped_exists");
				expect(syncs).toBe(2);
			} finally {
				injected.mockRestore();
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"legacy repair rejects a shared sticky directory before publishing",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
			await fs.chmod(dest.agentsDir, 0o1777);
			try {
				const [executed] = await executeActions(planned.actions, { project: true });
				expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(executed.reason).toContain("shared writable");
				expect(await fs.readFile(destination, "utf-8")).toBe(content);
				expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
				expect(
					await fs.access(agentTransactionMarkerPath(destination)).then(
						() => true,
						() => false,
					),
				).toBe(false);
			} finally {
				await fs.chmod(dest.agentsDir, 0o700);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"legacy repair rejects a group-writable transaction directory before staging",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "update", status: "updated" });
			await fs.chmod(dest.agentsDir, 0o2770);
			try {
				const [executed] = await executeActions(planned.actions, { project: true });
				expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(executed.reason).toContain("shared writable");
				expect(await fs.readFile(destination, "utf-8")).toBe(content);
				expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
				expect(
					await fs.access(agentTransactionMarkerPath(destination)).then(
						() => true,
						() => false,
					),
				).toBe(false);
			} finally {
				await fs.chmod(dest.agentsDir, 0o700);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"legacy repair rejects an EFS-encrypted Windows destination before staging",
		async () => {
			const content = "---\nname: executor\ndescription: customized\n---\nUser customized protected prompt";
			await writeDestAgentContent("claude-code-executor", content);
			const destination = path.join(dest.agentsDir, "claude-code-executor.md");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("executor", content)] })],
				destinations: dest,
				force: false,
			});
			const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
			const originalHook = FsMetadataTestHooks.windowsFileOps;
			let platform = process.platform;
			let destinationReads = 0;
			const readFile = fs.readFile;
			const injected = spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
				const result = await readFile(...args);
				if (String(args[0]) === destination && ++destinationReads === 2) platform = "win32";
				return result;
			}) as typeof fs.readFile);
			Object.defineProperty(process, "platform", { get: () => platform, configurable: true });
			FsMetadataTestHooks.windowsFileOps = {
				getFileAttributesW: () => 0x4000 | 0x80,
				setFileAttributesW: () => 1,
				lastError: () => 0,
			};
			try {
				const [executed] = await executeActions(planned.actions, { project: true });
				expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
				expect(executed.reason).toContain("EFS-encrypted");
			} finally {
				injected.mockRestore();
				FsMetadataTestHooks.windowsFileOps = originalHook;
				if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			}
			expect(await fs.readFile(destination, "utf-8")).toBe(content);
			expect(await fs.readdir(dest.agentsDir)).toEqual(["claude-code-executor.md"]);
		},
	);

	test("interrupted staging residue is cleaned before retrying an agent create", async () => {
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		const staleStage = path.join(dest.agentsDir, `.gjc-migrate-agent-stage-${nodeCrypto.randomUUID()}`);
		await fs.writeFile(staleStage, "partial", "utf-8");
		const planned = await planMigration({
			results: [result({ agentCandidates: [agent("custom-agent")] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "create", status: "imported" });
		expect((await executeActions(planned.actions, { project: true }))[0].status).toBe("imported");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
	});

	test("post-publication agent stage hard link is cleaned while preserving the destination", async () => {
		const candidate = agent("custom-agent");
		await writeDestAgentContent("custom-agent", candidate.content);
		const destination = path.join(dest.agentsDir, "custom-agent.md");
		const staleStage = path.join(dest.agentsDir, `.gjc-migrate-agent-stage-${nodeCrypto.randomUUID()}`);
		await fs.link(destination, staleStage);
		expect((await fs.lstat(staleStage, { bigint: true })).nlink).toBe(2n);
		const planned = await planMigration({
			results: [result({ agentCandidates: [candidate] })],
			destinations: dest,
			force: false,
		});
		expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
		const [executed] = await executeActions(planned.actions, { project: true });
		expect(executed.status).toBe("skipped_exists");
		expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
		expect(await fs.readFile(destination, "utf-8")).toBe(candidate.content);
	});
});

describe("copyExtendedAttributes", () => {
	function createXattrTestOps(
		source: string,
		target: string,
		sourceAttrs: Map<string, Buffer>,
		targetAttrs: Map<string, Buffer>,
		denySet: boolean,
		denyRemove = false,
	) {
		let lastErrno = 0;
		const setCalls: Array<{ path: string; name: string; size: number }> = [];
		const removeCalls: Array<{ path: string; name: string }> = [];
		const ops: XattrOps = {
			listXattr(path, buffer, size) {
				if (path !== source) return -1;
				const data = Buffer.from(`${[...sourceAttrs.keys()].join("\0")}\0`);
				if (buffer === null) return data.length;
				if (size < data.length) {
					lastErrno = 34;
					return -1;
				}
				data.copy(buffer);
				return data.length;
			},
			getXattr(path, name, buffer, size) {
				const attrs = path === source ? sourceAttrs : path === target ? targetAttrs : undefined;
				const value = attrs?.get(name);
				if (attrs === undefined || value === undefined) {
					lastErrno = os.constants.errno.ENODATA ?? 61;
					return -1;
				}
				if (buffer === null) return value.length;
				if (size < value.length) {
					lastErrno = 34;
					return -1;
				}
				value.copy(buffer);
				return value.length;
			},
			setXattr(path, name, buffer, size) {
				setCalls.push({ path, name, size });
				if (denySet) {
					lastErrno = 13;
					return -1;
				}
				targetAttrs.set(name, buffer === null ? Buffer.alloc(0) : Buffer.from(buffer.subarray(0, size)));
				return 0;
			},
			removeXattr(path, name) {
				removeCalls.push({ path, name });
				if (denyRemove) {
					lastErrno = 13;
					return -1;
				}
				if (path !== target || !targetAttrs.delete(name)) {
					lastErrno = os.constants.errno.ENODATA ?? 61;
					return -1;
				}
				return 0;
			},
			errno: () => lastErrno,
		};
		return { ops, setCalls, removeCalls };
	}

	test.skipIf(process.platform !== "linux")(
		"skips setxattr when the replacement inode already has the identical value",
		() => {
			const source = "/migrate-source";
			const target = "/migrate-target";
			const label = Buffer.from("system_u:object_r:agent_t:s0");
			const sourceAttrs = new Map([["security.selinux", label]]);
			const targetAttrs = new Map([["security.selinux", Buffer.from(label)]]);
			const { ops, setCalls } = createXattrTestOps(source, target, sourceAttrs, targetAttrs, true);
			const original = FsMetadataTestHooks.xattrOps;
			FsMetadataTestHooks.xattrOps = ops;
			try {
				expect(() => copyExtendedAttributes(source, target)).not.toThrow();
				expect(setCalls).toEqual([]);
			} finally {
				FsMetadataTestHooks.xattrOps = original;
			}
		},
	);

	test.skipIf(process.platform !== "linux")("fails closed when a differing xattr cannot be applied", () => {
		const source = "/migrate-source";
		const target = "/migrate-target";
		const sourceAttrs = new Map([["security.selinux", Buffer.from("system_u:object_r:agent_t:s0")]]);
		const targetAttrs = new Map([["security.selinux", Buffer.from("system_u:object_r:other_t:s0")]]);
		const { ops, setCalls } = createXattrTestOps(source, target, sourceAttrs, targetAttrs, true);
		const original = FsMetadataTestHooks.xattrOps;
		FsMetadataTestHooks.xattrOps = ops;
		try {
			expect(() => copyExtendedAttributes(source, target)).toThrow(
				/failed to preserve destination extended attribute "security\.selinux"/,
			);
			expect(setCalls).toEqual([
				{ path: target, name: "security.selinux", size: sourceAttrs.get("security.selinux")!.length },
			]);
		} finally {
			FsMetadataTestHooks.xattrOps = original;
		}
	});

	test.skipIf(process.platform !== "linux")("removes an inherited access ACL when the source has none", () => {
		const source = "/migrate-source";
		const target = "/migrate-target";
		const sourceAttrs = new Map<string, Buffer>();
		const targetAttrs = new Map([["system.posix_acl_access", posixAclValue()]]);
		const { ops, removeCalls } = createXattrTestOps(source, target, sourceAttrs, targetAttrs, false);
		const original = FsMetadataTestHooks.xattrOps;
		FsMetadataTestHooks.xattrOps = ops;
		try {
			expect(() => copyExtendedAttributes(source, target)).not.toThrow();
		} finally {
			FsMetadataTestHooks.xattrOps = original;
		}
		expect(targetAttrs.has("system.posix_acl_access")).toBe(false);
		expect(removeCalls).toEqual([{ path: target, name: "system.posix_acl_access" }]);
	});

	test.skipIf(process.platform !== "linux")("fails closed when an inherited access ACL cannot be removed", () => {
		const source = "/migrate-source";
		const target = "/migrate-target";
		const sourceAttrs = new Map<string, Buffer>();
		const targetAttrs = new Map([["system.posix_acl_access", posixAclValue()]]);
		const { ops, removeCalls } = createXattrTestOps(source, target, sourceAttrs, targetAttrs, false, true);
		const original = FsMetadataTestHooks.xattrOps;
		FsMetadataTestHooks.xattrOps = ops;
		try {
			expect(() => copyExtendedAttributes(source, target)).toThrow(
				/failed to remove inherited access control list: errno 13/,
			);
		} finally {
			FsMetadataTestHooks.xattrOps = original;
		}
		expect(removeCalls).toEqual([{ path: target, name: "system.posix_acl_access" }]);
		expect(targetAttrs.has("system.posix_acl_access")).toBe(true);
	});

	test.skipIf(process.platform !== "linux")(
		"binds extended-attribute writes to the supplied target descriptor rather than the target pathname",
		async () => {
			const source = path.join(tmp, "source.txt");
			const target = path.join(tmp, "target.txt");
			const renamed = path.join(tmp, "renamed-target.txt");
			const victim = path.join(tmp, "victim.txt");
			await fs.writeFile(source, "source", "utf-8");
			await fs.writeFile(target, "target", "utf-8");
			await fs.writeFile(victim, "victim", "utf-8");
			expect(setTestXattr(source, "user.gjc-test", Buffer.from("copied"))).toBe(true);
			const handle = await fs.open(target, fsSync.constants.O_RDWR | fsSync.constants.O_NOFOLLOW);
			try {
				await fs.rename(target, renamed);
				await fs.symlink(victim, target);
				copyExtendedAttributes(source, target, handle.fd);
			} finally {
				await handle.close();
			}
			expect(getTestXattr(victim, "user.gjc-test")).toBeNull();
			expect(getTestXattr(renamed, "user.gjc-test")).toEqual(Buffer.from("copied"));
		},
	);

	test("treats Windows no-named-stream support as an empty stream set but fails other enumeration errors", () => {
		const original = FsMetadataTestHooks.windowsStreamOps;
		const unsupported: WindowsStreamOps = {
			findFirstStreamW: () => null,
			lastError: () => 87,
		} as unknown as WindowsStreamOps;
		FsMetadataTestHooks.windowsStreamOps = unsupported;
		try {
			expect(() => copyWindowsNamedDataStreams("C:\\source.md", "C:\\target.md")).not.toThrow();
		} finally {
			FsMetadataTestHooks.windowsStreamOps = original;
		}
		FsMetadataTestHooks.windowsStreamOps = {
			findFirstStreamW: () => null,
			lastError: () => 5,
		} as unknown as WindowsStreamOps;
		try {
			expect(() => copyWindowsNamedDataStreams("C:\\source.md", "C:\\target.md")).toThrow(
				/failed to enumerate destination named streams: Windows error 5/,
			);
		} finally {
			FsMetadataTestHooks.windowsStreamOps = original;
		}
	});

	test("preflightWindowsEncryption refuses EFS-encrypted destinations and attribute read failures", () => {
		const original = FsMetadataTestHooks.windowsFileOps;
		try {
			FsMetadataTestHooks.windowsFileOps = {
				getFileAttributesW: () => 0x4000 | 0x80,
				setFileAttributesW: () => 1,
				lastError: () => 0,
			};
			expect(() => preflightWindowsEncryption("C:\\source.md")).toThrow(/EFS-encrypted/);
			FsMetadataTestHooks.windowsFileOps = {
				getFileAttributesW: () => 0x80,
				setFileAttributesW: () => 1,
				lastError: () => 0,
			};
			expect(() => preflightWindowsEncryption("C:\\source.md")).not.toThrow();
			FsMetadataTestHooks.windowsFileOps = {
				getFileAttributesW: () => 0xffffffff,
				setFileAttributesW: () => 1,
				lastError: () => 5,
			};
			expect(() => preflightWindowsEncryption("C:\\source.md")).toThrow(
				/failed to read destination file attributes: Windows error 5/,
			);
		} finally {
			FsMetadataTestHooks.windowsFileOps = original;
		}
	});

	test("preserves Windows owner, group, DACL, and SACL including protected states", () => {
		const source = "C:\\migrate\\source.md";
		const target = "C:\\migrate\\target.md";
		const setCalls: Array<{
			path: string;
			objectType: number;
			securityInfo: number;
			owner: number | bigint | null;
			group: number | bigint | null;
			dacl: number | bigint | null;
			sacl: number | bigint | null;
		}> = [];
		let descriptorControl: number | undefined;
		let freed: number | undefined;
		const ops: WindowsAclOps = {
			getNamedSecurityInfoW(path, objectType, securityInfo, owner, group, dacl, sacl, descriptor) {
				expect(path).toBe(source);
				expect(objectType).toBe(1);
				expect(securityInfo).toBe(0x1 | 0x2 | 0x4 | 0x8);
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				sacl[0] = 404n;
				descriptor[0] = 505n;
				return 0;
			},
			getSecurityDescriptorControl(descriptor, control, revision) {
				descriptorControl = descriptor;
				control[0] = 0x1000 | 0x2000;
				revision[0] = 1;
				return 1;
			},
			setNamedSecurityInfoW(path, objectType, securityInfo, owner, group, dacl, sacl) {
				setCalls.push({ path, objectType, securityInfo, owner, group, dacl, sacl });
				return 0;
			},
			setRestrictiveDacl: () => {},
			localFree(pointer) {
				freed = pointer;
				return 0;
			},
			lastError: () => 999,
		};
		const original = FsMetadataTestHooks.windowsAclOps;
		FsMetadataTestHooks.windowsAclOps = ops;
		try {
			copyWindowsSecurityDescriptor(source, target);
		} finally {
			FsMetadataTestHooks.windowsAclOps = original;
		}
		expect(descriptorControl).toBe(505);
		expect(freed).toBe(505);
		expect(setCalls).toEqual([
			{
				path: target,
				objectType: 1,
				securityInfo: 0x1 | 0x2 | 0x4 | 0x8 | 0x80000000 | 0x40000000,
				owner: 101,
				group: 202,
				dacl: 303,
				sacl: 404,
			},
		]);
	});

	test("Windows descriptor copy fails closed when SACL read returns 1314", () => {
		const setCalls: Array<{ securityInfo: number; sacl: number | bigint | null }> = [];
		let readCalls = 0;
		const ops: WindowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, _securityInfo, owner, group, dacl, _sacl, descriptor) {
				readCalls++;
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				descriptor[0] = 505n;
				return 1314;
			},
			setNamedSecurityInfoW(_path, _objectType, securityInfo, _owner, _group, _dacl, sacl) {
				setCalls.push({ securityInfo, sacl });
				return 0;
			},
			getSecurityDescriptorControl(_descriptor, control) {
				control[0] = 0;
				return 1;
			},
			setRestrictiveDacl: () => {},
			localFree: () => 0,
			lastError: () => 0,
		};
		const original = FsMetadataTestHooks.windowsAclOps;
		FsMetadataTestHooks.windowsAclOps = ops;
		try {
			expect(() => copyWindowsSecurityDescriptor("C:\\source.md", "C:\\target.md")).toThrow(/SeSecurityPrivilege/);
		} finally {
			FsMetadataTestHooks.windowsAclOps = original;
		}
		expect(readCalls).toBe(1);
		expect(setCalls).toEqual([]);
	});

	test("Windows descriptor preflight falls back to the base descriptor without SACL privilege", () => {
		const securityInfoReads: number[] = [];
		let freed: number | undefined;
		const ops: WindowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, securityInfo, owner, group, dacl, _sacl, descriptor) {
				securityInfoReads.push(securityInfo);
				if ((securityInfo & 0x8) !== 0) return 1314;
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				descriptor[0] = 505n;
				return 0;
			},
			setNamedSecurityInfoW: () => 0,
			getSecurityDescriptorControl: () => 1,
			setRestrictiveDacl: () => {},
			localFree(pointer) {
				freed = pointer;
				return 0;
			},
			lastError: () => 0,
		};
		const original = FsMetadataTestHooks.windowsAclOps;
		FsMetadataTestHooks.windowsAclOps = ops;
		try {
			expect(preflightWindowsSecurityDescriptor("C:\\source.md")).toBe(false);
		} finally {
			FsMetadataTestHooks.windowsAclOps = original;
		}
		expect(securityInfoReads).toEqual([0x1 | 0x2 | 0x4 | 0x8, 0x1 | 0x2 | 0x4]);
		expect(freed).toBe(505);
	});

	test("preflight fails closed when both SACL and base descriptor reads return 1314", () => {
		let freed: number | undefined;
		const ops: WindowsAclOps = {
			getNamedSecurityInfoW: () => 1314,
			setNamedSecurityInfoW: () => 0,
			getSecurityDescriptorControl: () => 1,
			setRestrictiveDacl: () => {},
			localFree(pointer) {
				freed = pointer;
				return 0;
			},
			lastError: () => 0,
		};
		const original = FsMetadataTestHooks.windowsAclOps;
		FsMetadataTestHooks.windowsAclOps = ops;
		try {
			expect(() => preflightWindowsSecurityDescriptor("C:\\source.md")).toThrow(/SeSecurityPrivilege/);
		} finally {
			FsMetadataTestHooks.windowsAclOps = original;
		}
		expect(freed).toBeUndefined();
	});

	test("fails closed when a Windows security descriptor cannot be applied", () => {
		let freed: number | undefined;
		const ops: WindowsAclOps = {
			getNamedSecurityInfoW(_path, _objectType, _securityInfo, owner, group, dacl, sacl, descriptor) {
				owner[0] = 101n;
				group[0] = 202n;
				dacl[0] = 303n;
				sacl[0] = 404n;
				descriptor[0] = 505n;
				return 0;
			},
			getSecurityDescriptorControl(_descriptor, control, _revision) {
				control[0] = 0;
				return 1;
			},
			setNamedSecurityInfoW: () => 5,
			setRestrictiveDacl: () => {},
			localFree(pointer) {
				freed = pointer;
				return 0;
			},
			lastError: () => 0,
		};
		const original = FsMetadataTestHooks.windowsAclOps;
		FsMetadataTestHooks.windowsAclOps = ops;
		try {
			expect(() => copyWindowsSecurityDescriptor("C:\\source.md", "C:\\target.md")).toThrow(
				/failed to preserve destination security descriptor: Windows error 5/,
			);
		} finally {
			FsMetadataTestHooks.windowsAclOps = original;
		}
		expect(freed).toBe(505);
	});
});

describe("executeActions — project agent recovery safety", () => {
	test("does not restore a retained predecessor through a symlinked project agents directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-agent-recovery-outside-"));
		try {
			await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
			await fs.symlink(outside, dest.agentsDir, "dir");
			const oldContent = "---\nname: custom-agent\ndescription: mine\n---\nMy customized prompt";
			const seedPath = path.join(outside, "seed.md");
			await fs.writeFile(seedPath, oldContent, "utf-8");
			const seedStat = await fs.lstat(seedPath, { bigint: true });
			const predecessorPath = path.join(
				outside,
				`.gjc-exact-replace-destination-${hexU64(seedStat.dev)}-${hexU64(seedStat.ino)}`,
			);
			await fs.rename(seedPath, predecessorPath);

			const planned = await planMigration({
				results: [
					result({
						agentCandidates: [agent("custom-agent", "---\nname: custom-agent\n---\nSource prompt")],
					}),
				],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
			expect(planned.actions[0].agent?.recoverRetained?.predecessorPath).toBe(
				path.join(dest.agentsDir, path.basename(predecessorPath)),
			);

			const [executed] = await executeActions(planned.actions, { project: true });
			expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(await fs.readdir(outside)).toEqual([path.basename(predecessorPath)]);
			expect(await fs.readFile(predecessorPath, "utf-8")).toBe(oldContent);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("does not clean a retained marker through a symlinked project agents directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-agent-cleanup-outside-"));
		try {
			await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
			await fs.symlink(outside, dest.agentsDir, "dir");
			const oldContent = "---\nname: custom-agent\ndescription: mine\n---\nMy customized prompt";
			const newContent = "---\nname: custom-agent\n---\nSource prompt";
			const destination = path.join(outside, "custom-agent.md");
			await fs.writeFile(destination, oldContent, "utf-8");
			const stat = await fs.lstat(destination, { bigint: true });
			await writeAgentTransactionMarker(destination, {
				version: 1,
				destination: path.basename(destination),
				destinationDev: stat.dev.toString(),
				destinationIno: stat.ino.toString(),
				destinationSha256: testSha256(oldContent),
				sourceDev: "111",
				sourceIno: "222",
				sourceSha256: testSha256(newContent),
				...testPublicationMetadataField(destination),
				stagedName: `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`,
			});
			const markerPath = agentTransactionMarkerPath(destination);

			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("custom-agent", newContent)] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "skip", status: "skipped_exists" });
			expect(planned.actions[0].agent?.cleanupRetained).toBe(true);

			const [executed] = await executeActions(planned.actions, { project: true });
			expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect((await fs.readdir(outside)).sort()).toEqual(
				[path.basename(markerPath), path.basename(destination)].sort(),
			);
			expect(await fs.readFile(destination, "utf-8")).toBe(oldContent);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("stage cleanup failure fails only affected agent actions and continues the batch", async () => {
		const otherDest: MigrateDestinations = {
			...dest,
			agentsDir: path.join(tmp, "other-agents"),
		};
		await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(otherDest.agentsDir, { recursive: true, mode: 0o700 });
		const affected = await planMigration({
			results: [result({ agentCandidates: [agent("affected-agent")] })],
			destinations: dest,
			force: false,
		});
		const unaffected = await planMigration({
			results: [result({ agentCandidates: [agent("unaffected-agent")] })],
			destinations: otherDest,
			force: false,
		});
		const originalReaddir = fs.readdir;
		const injected = spyOn(fs, "readdir").mockImplementation((async (
			target: fsSync.PathLike,
			options?: fsSync.ObjectEncodingOptions | BufferEncoding | null,
		) => {
			if (path.resolve(String(target)) === path.resolve(dest.agentsDir)) {
				throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			}
			return await (originalReaddir as unknown as (target: fsSync.PathLike, options?: unknown) => Promise<unknown>)(
				target,
				options,
			);
		}) as unknown as typeof fs.readdir);
		try {
			const executed = await executeActions([...affected.actions, ...unaffected.actions], { project: true });
			expect(executed[0]).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(executed[0].reason).toContain("agent stage cleanup failed: permission denied");
			expect(executed[1]).toMatchObject({ operation: "create", status: "imported" });
		} finally {
			injected.mockRestore();
		}
		expect(await fs.readdir(dest.agentsDir)).toEqual([]);
		expect(await fs.readdir(otherDest.agentsDir)).toEqual(["unaffected-agent.md"]);
	});

	test.skipIf(process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0)(
		"read-only non-mutating agent skip remains skipped without acquiring a staging lock",
		async () => {
			await fs.mkdir(dest.agentsDir, { recursive: true, mode: 0o700 });
			const destination = path.join(dest.agentsDir, "custom-agent.md");
			const content = "---\nname: custom-agent\ndescription: existing\n---\nExisting prompt";
			await fs.writeFile(destination, content, "utf-8");
			await fs.chmod(dest.agentsDir, 0o555);
			try {
				const [executed] = await executeActions(
					[
						{
							source: "claude-code",
							type: "agent",
							operation: "skip",
							status: "skipped_exists",
							destination,
							agent: { content },
						},
					],
					{ project: true },
				);
				expect(executed).toMatchObject({ operation: "skip", status: "skipped_exists" });
				expect(await fs.readFile(destination, "utf-8")).toBe(content);
				expect(await fs.readdir(dest.agentsDir)).toEqual(["custom-agent.md"]);
			} finally {
				await fs.chmod(dest.agentsDir, 0o700);
			}
		},
	);
	test("does not delete a stage file through a symlinked project agents directory before destination validation", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-agent-stage-outside-"));
		try {
			await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
			await fs.symlink(outside, dest.agentsDir, "dir");
			const stage = path.join(outside, `.gjc-migrate-agent-stage-${TEST_STAGED_UUID}`);
			await fs.writeFile(stage, "partial", "utf-8");
			const planned = await planMigration({
				results: [result({ agentCandidates: [agent("custom-agent")] })],
				destinations: dest,
				force: false,
			});
			expect(planned.actions[0]).toMatchObject({ operation: "create", status: "imported" });

			const [executed] = await executeActions(planned.actions, { project: true });
			expect(executed).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(await fs.readFile(stage, "utf-8")).toBe("partial");
			expect(await fs.readdir(outside)).toEqual([path.basename(stage)]);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("executeActions — instruction destination safety", () => {
	test("does not follow a symlinked project .gjc directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-instructions-executor-outside-"));
		try {
			const agentRoot = path.join(tmp, ".gjc");
			await fs.symlink(outside, agentRoot, "dir");
			const [action] = await executeActions(
				[
					{
						source: "claude-code",
						type: "instruction",
						name: "CLAUDE.md",
						destination: path.join(agentRoot, "AGENTS.md"),
						operation: "create",
						status: "imported",
						instruction: { content: "Imported instructions." },
					},
				],
				{ project: true },
			);
			expect(action).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(
				await fs.access(path.join(outside, "AGENTS.md")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("executeActions — slash command destination safety", () => {
	test("does not follow a symlinked project .gjc directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-command-executor-outside-"));
		try {
			const agentRoot = path.join(tmp, ".gjc");
			await fs.symlink(outside, agentRoot, "dir");
			const [action] = await executeActions(
				[
					{
						source: "claude-code",
						type: "command",
						name: "review:security",
						destination: path.join(agentRoot, "commands", "review", "security.md"),
						operation: "create",
						status: "imported",
						command: { content: "Review safely." },
					},
				],
				{ project: true },
			);
			expect(action).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(
				await fs.access(path.join(outside, "commands", "review", "security.md")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("does not truncate a command destination created after planning", async () => {
		const planned = await planMigration({
			results: [result({ slashCommandCandidates: [slashCommand("review", "Imported command.")] })],
			destinations: dest,
			force: false,
		});
		const action = planned.actions[0];
		expect(action).toMatchObject({ operation: "create", status: "imported" });
		if (!action?.destination) throw new Error("expected command destination");

		await fs.mkdir(path.dirname(action.destination), { recursive: true });
		await fs.writeFile(action.destination, "Created after the plan.", "utf-8");
		const [executed] = await executeActions(planned.actions, { project: true });

		expect(executed).toMatchObject({
			operation: "skip",
			status: "skipped_exists",
			reason: "destination appeared after planning; refusing to overwrite it",
		});
		expect(await fs.readFile(action.destination, "utf-8")).toBe("Created after the plan.");
	});
});

describe("executeActions — skill destination safety", () => {
	test("does not follow a symlinked ancestor while creating a skill", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-executor-outside-"));
		try {
			const agentRoot = path.join(tmp, ".gjc");
			await fs.symlink(outside, agentRoot, "dir");
			const [action] = await executeActions([
				{
					source: "claude-code",
					type: "skill",
					name: "alpha",
					effectiveName: "alpha",
					destination: path.join(agentRoot, "skills", "alpha", "SKILL.md"),
					operation: "create",
					status: "imported",
					skill: { content: "---\ndescription: a\n---\nbody" },
				},
			]);

			expect(action).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(
				await fs.access(path.join(outside, "skills", "alpha", "SKILL.md")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});

describe("executeActions — mcp destination safety", () => {
	test("does not follow a symlinked .gjc while writing mcp config", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-executor-mcp-outside-"));
		try {
			const agentRoot = path.join(tmp, ".gjc");
			await fs.symlink(outside, agentRoot, "dir");
			const [action] = await executeActions(
				[
					{
						source: "claude-code",
						type: "mcp",
						name: "alpha",
						destination: path.join(agentRoot, "mcp.json"),
						operation: "create",
						status: "imported",
						mcp: { config: { command: "alpha-bin" }, force: false },
					},
				],
				{ project: true },
			);

			expect(action).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(
				await fs.access(path.join(outside, "mcp.json")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("still allows an update when .gjc is a real directory", async () => {
		const agentRoot = path.join(tmp, ".gjc");
		await fs.mkdir(agentRoot);
		const destination = path.join(agentRoot, "mcp.json");
		await fs.writeFile(destination, JSON.stringify({ mcpServers: { alpha: { command: "old-bin" } } }), "utf-8");
		const [action] = await executeActions(
			[
				{
					source: "claude-code",
					type: "mcp",
					name: "alpha",
					destination,
					operation: "update",
					status: "updated",
					mcp: { config: { command: "new-bin" }, force: true },
				},
			],
			{ project: true },
		);

		expect(action).toMatchObject({ operation: "update", status: "updated" });
		const written = JSON.parse(await fs.readFile(destination, "utf-8")) as {
			mcpServers: { alpha: { command: string } };
		};
		expect(written.mcpServers.alpha.command).toBe("new-bin");
	});
});

describe("planMigration — hook destination safety during planning", () => {
	test("hook root is not safe (symlink): skip without force, fail with force", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-hook-planner-outside-"));
		try {
			const hooksSymlink = path.join(tmp, ".gjc", "hooks");
			await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
			await fs.symlink(outside, hooksSymlink, "dir");

			const candidate = result({ hookCandidates: [hook("PreToolUse", "echo hook")] });
			const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
			expect(skipped.actions[0]).toMatchObject({
				operation: "skip",
				status: "skipped_exists",
				reason: "hook destination root is not a real directory",
			});

			const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
			expect(forced.actions[0]).toMatchObject({
				operation: "fail",
				status: "failed_invalid_destination",
				reason: "hook destination root is not a real directory; refusing to write",
			});
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("hook destination ancestor is a file, not a directory: skip without force, fail with force", async () => {
		await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
		// Create a file where the hooks directory should be
		await fs.writeFile(path.join(tmp, ".gjc", "hooks"), "not a directory", "utf-8");

		const candidate = result({ hookCandidates: [hook("PreToolUse", "echo hook")] });
		const skipped = await planMigration({ results: [candidate], destinations: dest, force: false });
		expect(skipped.actions[0]).toMatchObject({
			operation: "skip",
			status: "skipped_exists",
			reason: "hook destination root is not a real directory",
		});

		const forced = await planMigration({ results: [candidate], destinations: dest, force: true });
		expect(forced.actions[0]).toMatchObject({
			operation: "fail",
			status: "failed_invalid_destination",
			reason: "hook destination root is not a real directory; refusing to write",
		});
	});
});

describe("executeActions — hook destination safety", () => {
	test("does not follow a symlinked hooks directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "migrate-executor-hooks-outside-"));
		try {
			const hooksSymlink = path.join(tmp, ".gjc", "hooks");
			await fs.mkdir(path.join(tmp, ".gjc"), { recursive: true });
			await fs.symlink(outside, hooksSymlink, "dir");

			const [action] = await executeActions(
				[
					{
						source: "claude-code",
						type: "hook",
						name: "migrated-claude-code.ts",
						destination: path.join(hooksSymlink, "migrated-claude-code.ts"),
						operation: "create",
						status: "imported",
						hook: { content: "export default () => {};" },
					},
				],
				{ project: true },
			);

			expect(action).toMatchObject({ operation: "fail", status: "failed_io" });
			expect(
				await fs.access(path.join(outside, "migrated-claude-code.ts")).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});
});
