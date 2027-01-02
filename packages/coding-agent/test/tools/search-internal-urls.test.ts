import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { InternalUrlRouter, LocalProtocolHandler } from "@gajae-code/coding-agent/internal-urls";
import { ArtifactManager } from "@gajae-code/coding-agent/session/artifacts";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { AstGrepTool } from "@gajae-code/coding-agent/tools/ast-grep";
import { FindTool } from "@gajae-code/coding-agent/tools/find";
import { SearchTool } from "@gajae-code/coding-agent/tools/search";
import type { GrepOptions, GrepResult, grep as grepFn } from "@gajae-code/natives";
import { AgentRegistry } from "../../src/registry/agent-registry";

function getResultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");
}

function createRecordedGrep(respond: (options: GrepOptions) => GrepResult | Promise<GrepResult>): {
	grep: typeof grepFn;
	calls: GrepOptions[];
} {
	const calls: GrepOptions[] = [];
	const grep: typeof grepFn = async options => {
		calls.push(options);
		return await respond(options);
	};
	return { grep, calls };
}

function grepResultForMix(pattern: string): GrepResult {
	const matched = pattern === "needle";
	return {
		matches: matched ? [{ path: "", lineNumber: 1, line: "mixed needle line" }] : [],
		totalMatches: matched ? 1 : 0,
		filesWithMatches: matched ? 1 : 0,
		filesSearched: 1,
	};
}

describe("SearchTool internal URL resolution", () => {
	let tmpDir: string;
	let artifactsDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "grep-test-"));
		artifactsDir = path.join(tmpDir, "artifacts");
		await fs.mkdir(artifactsDir);

		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();

		// The registry entry must not grant access when session authority is missing.
		AgentRegistry.global().register({
			id: "test-main",
			displayName: "test",
			kind: "main",
			session: null,
			sessionFile: `${artifactsDir}.jsonl`,
		});
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
		AgentRegistry.resetGlobalForTests();
		LocalProtocolHandler.resetOverrideForTests();
		InternalUrlRouter.resetForTests();
	});

	function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
		return {
			cwd: tmpDir,
			hasUI: false,
			getSessionFile: () => null,
			getArtifactsDir: () => artifactsDir,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 }),
			...overrides,
		};
	}

	it("searches the captured artifact:// body", async () => {
		const content = "line one\nfound the needle here\nline three\n";
		await Bun.write(path.join(artifactsDir, "5.bash.log"), content);

		const session = createSession();
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["artifact://5"],
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
	});

	it("greps artifact:// with regex pattern", async () => {
		const content = "ERROR: connection refused\nWARN: timeout\nERROR: disk full\nINFO: ok\n";
		await Bun.write(path.join(artifactsDir, "3.python.log"), content);

		const session = createSession();
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "ERROR.*",
			paths: ["artifact://3"],
		});

		const text = getResultText(result);
		expect(text).toContain("connection refused");
		expect(text).toContain("disk full");
		expect(text).not.toContain("timeout");
		expect(text).not.toContain("INFO");
	});

	it("throws when internal URL has no sourcePath", async () => {
		const session = createSession();
		const tool = new SearchTool(session);

		expect(tool.execute("test-call", { pattern: "foo", paths: ["artifact://999"] })).rejects.toThrow(
			"artifact://999 not found",
		);
	});

	it("falls back to normal path resolution when no internalRouter", async () => {
		await Bun.write(path.join(tmpDir, "test.txt"), "hello world\n");

		const session = createSession();
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "hello",
			paths: ["test.txt"],
		});

		const text = getResultText(result);
		expect(text).toContain("hello");
	});

	it("falls back to normal resolution for non-internal URLs", async () => {
		await Bun.write(path.join(tmpDir, "data.log"), "some data here\n");

		const session = createSession();
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "data",
			paths: ["data.log"],
		});

		const text = getResultText(result);
		expect(text).toContain("data");
	});

	it("searches immutable artifact:// sources", async () => {
		const content = "alpha line\nbeta needle line\ngamma line\n";
		await Bun.write(path.join(artifactsDir, "9.bash.log"), content);

		const session = createSession({ hasEditTool: true });
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["artifact://9"],
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
	});

	it("resolves local:// URLs before file-name lookup", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "PLAN.md"), "# Plan\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession();
		const tool = new FindTool(session);

		const result = await tool.execute("test-call", {
			paths: ["local://PLAN.md"],
		});

		const text = getResultText(result);
		expect(text).toContain("PLAN.md");
	});

	it("searches mutable local:// sources", async () => {
		const localRoot = path.join(artifactsDir, "local");
		await fs.mkdir(localRoot, { recursive: true });
		await Bun.write(path.join(localRoot, "plan.md"), "alpha line\nbeta needle line\ngamma line\n");

		LocalProtocolHandler.setOverride({ getArtifactsDir: () => artifactsDir, getSessionId: () => "session" });

		const session = createSession({ hasEditTool: true });
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["local://plan.md"],
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
	});

	it("searches mutable files mixed with immutable artifact:// inputs", async () => {
		const content = "alpha line\nbeta needle line\ngamma line\n";
		await Bun.write(path.join(artifactsDir, "11.bash.log"), content);
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");

		const session = createSession({ hasEditTool: true });
		const tool = new SearchTool(session);

		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["artifact://11", "mixed.txt"],
		});

		const text = getResultText(result);
		expect(text).toContain("needle");
	});

	it("throws on nonexistent artifact ID", async () => {
		const session = createSession();
		const tool = new SearchTool(session);

		expect(tool.execute("test-call", { pattern: "foo", paths: ["artifact://999"] })).rejects.toThrow(
			"artifact://999 not found",
		);
	});

	it("keeps snapshot artifacts separate from disk globs and caps input at the native prefix", async () => {
		const snapshot = path.join(tmpDir, "[snapshot]");
		await fs.mkdir(snapshot);
		const prefix = Buffer.alloc(4 * 1024 * 1024, 32);
		prefix.write("Start Needle\n");
		await Bun.write(path.join(snapshot, "12.ssh.log"), Buffer.concat([prefix, Buffer.from("\nend needle\n")]));
		await Bun.write(path.join(tmpDir, "local.txt"), "mixed needle line\n");
		const { grep, calls } = createRecordedGrep(() => grepResultForMix("needle"));
		const tool = new SearchTool(
			createSession({
				getArtifactsDir: () => snapshot,
				getSnapshotArtifactsDir: () => snapshot,
				getArtifactManager: () => null,
			}),
			{ grep },
		);
		const result = await tool.execute("snapshot", { pattern: "needle", i: true, paths: ["artifact://12", "*.txt"] });
		const text = getResultText(result);
		expect(text).toContain("Start Needle");
		expect(text).not.toContain("end needle");
		expect(text).toContain("mixed needle line");
		expect(calls.map(call => call.glob)).toEqual(["*.txt"]);
	});

	it("deduplicates artifact, directory, and overlapping glob matches on disk", async () => {
		await Bun.write(path.join(artifactsDir, "5.bash.log"), "alpha needle five\nbeta needle five\n");
		await Bun.write(path.join(artifactsDir, "6.bash.log"), "gamma needle six\n");

		const tool = new SearchTool(createSession());
		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["artifact://5", "artifacts", "artifacts/*.log"],
		});
		const details = result.details as
			| { files?: string[]; matchCount?: number; fileMatches?: Array<{ path: string; count: number }> }
			| undefined;
		const text = getResultText(result);

		expect(details?.files?.map(file => path.basename(file)).sort()).toEqual(["5.bash.log", "6.bash.log"]);
		expect(details?.matchCount).toBe(3);
		const fileMatches = details?.fileMatches ?? [];
		expect(fileMatches).toHaveLength(2);
		expect(fileMatches.map(entry => path.basename(entry.path)).sort()).toEqual(["5.bash.log", "6.bash.log"]);
		expect(fileMatches.find(entry => entry.path.endsWith("5.bash.log"))?.count).toBe(2);
		expect(fileMatches.find(entry => entry.path.endsWith("6.bash.log"))?.count).toBe(1);
		for (const line of ["alpha needle five", "beta needle five", "gamma needle six"]) {
			expect(text.split(line)).toHaveLength(2);
		}
	});

	it("does not accept a disk-only match for a captured target in either input order", async () => {
		await Bun.write(path.join(artifactsDir, "5.bash.log"), "not in the result\n");
		for (const paths of [
			["artifact://5", "artifacts/*.log"],
			["artifacts/*.log", "artifact://5"],
		]) {
			const { grep, calls } = createRecordedGrep(() => ({
				...grepResultForMix("needle"),
				matches: [{ path: "5.bash.log", lineNumber: 1, line: "spurious needle" }],
			}));
			const result = await new SearchTool(createSession(), { grep }).execute("overlap", {
				pattern: "needle",
				paths,
			});
			expect(calls).toHaveLength(1);
			expect(getResultText(result)).toContain("No matches found");
			expect(getResultText(result)).not.toContain("spurious needle");
		}
	});

	it("does not decode a split UTF-8 character at the 4MiB prefix into a replacement character", async () => {
		const artifactPath = path.join(artifactsDir, "5.bash.log");
		const prefixBytes = 4 * 1024 * 1024;
		const lastLine = Buffer.from("boundary needle ", "utf8");
		const splitChar = Buffer.from("é", "utf8");
		const filler = Buffer.alloc(prefixBytes - lastLine.length - 2, 32);
		await Bun.write(
			artifactPath,
			Buffer.concat([filler, Buffer.from("\n"), lastLine, splitChar, Buffer.from("\nend needle\n")]),
		);

		const tool = new SearchTool(createSession());
		const replacementCharacter = "\uFFFD";
		const nativeResult = await tool.execute("native", {
			pattern: replacementCharacter,
			paths: [artifactPath],
		});
		const artifactResult = await tool.execute("artifact", {
			pattern: replacementCharacter,
			paths: ["artifact://5"],
		});
		const nativeDetails = nativeResult.details as { matchCount?: number } | undefined;
		const artifactDetails = artifactResult.details as { matchCount?: number } | undefined;

		expect(nativeDetails?.matchCount).toBe(0);
		expect(artifactDetails?.matchCount).toBe(nativeDetails?.matchCount);
		expect(getResultText(artifactResult)).not.toContain(replacementCharacter);
		expect(getResultText(artifactResult)).toBe(getResultText(nativeResult));
		await Bun.write(artifactPath, `real ${replacementCharacter} match`);
		const actual = await tool.execute("actual", { pattern: replacementCharacter, paths: ["artifact://5"] });
		expect(getResultText(actual)).toContain(`real ${replacementCharacter} match`);
	});

	it("searches verified artifact content directly without file grep", async () => {
		await Bun.write(path.join(artifactsDir, "5.bash.log"), "alpha line\nverified needle line\nomega line\n");
		const manager = new ArtifactManager(artifactsDir);
		const { grep, calls } = createRecordedGrep(() => grepResultForMix("absent"));
		const session = createSession({
			getArtifactManager: () => manager,
			isArtifactManagerAuthorized: candidate => candidate === manager,
			getSnapshotArtifactsDir: () => null,
			getAuthorizedArtifactsDirs: () => [artifactsDir],
		});
		const tool = new SearchTool(session, { grep });

		const result = await tool.execute("test-call", {
			pattern: "needle",
			paths: ["artifact://5"],
		});

		expect(getResultText(result)).toContain("verified needle line");
		expect(calls).toHaveLength(0);
	});

	for (const revoked of ["manager approval", "session generation"]) {
		it(`rejects mixed artifact search when ${revoked} changes during regular grep`, async () => {
			await Bun.write(path.join(artifactsDir, "4.bash.log"), "artifact needle line\n");
			await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");
			const mixedPath = path.resolve(tmpDir, "mixed.txt");

			for (const pattern of ["needle", "absent-token"]) {
				let changed = false;
				const manager = new ArtifactManager(artifactsDir);
				const session = createSession({
					getArtifactManager: () => manager,
					isArtifactManagerAuthorized: candidate =>
						candidate === manager && !(changed && revoked === "manager approval"),
					getSnapshotArtifactsDir: () => null,
					getAuthorizedArtifactsDirs: () => [artifactsDir],
					getSessionId: () => "same-session",
					getSessionIdentityGeneration: () => (changed && revoked === "session generation" ? 1 : 0),
				});
				const { grep, calls } = createRecordedGrep(options => {
					changed = true;
					return grepResultForMix(options.pattern);
				});
				const tool = new SearchTool(session, { grep });

				await expect(
					tool.execute("test-call", {
						pattern,
						paths: ["artifact://4", "mixed.txt"],
					}),
				).rejects.toThrow("not authorized");
				expect(calls.map(call => path.resolve(call.path))).toEqual([mixedPath]);
			}
		});
	}

	it("rejects mixed artifact search when the artifact file is replaced with same bytes during regular grep", async () => {
		const artifactContent = "artifact needle line\n";
		const artifactPath = path.join(artifactsDir, "6.bash.log");
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");
		const mixedPath = path.resolve(tmpDir, "mixed.txt");

		for (const [index, pattern] of ["needle", "absent-token"].entries()) {
			await Bun.write(artifactPath, artifactContent);
			const manager = new ArtifactManager(artifactsDir);
			const session = createSession({
				getArtifactManager: () => manager,
				isArtifactManagerAuthorized: candidate => candidate === manager,
				getSnapshotArtifactsDir: () => null,
				getAuthorizedArtifactsDirs: () => [artifactsDir],
			});
			const { grep, calls } = createRecordedGrep(async options => {
				const replacement = path.join(tmpDir, `same-byte-replacement-${index}`);
				await Bun.write(replacement, artifactContent);
				await fs.rename(artifactPath, path.join(tmpDir, `same-byte-displaced-${index}`));
				await fs.rename(replacement, artifactPath);
				return grepResultForMix(options.pattern);
			});
			const tool = new SearchTool(session, { grep });

			await expect(
				tool.execute("test-call", {
					pattern,
					paths: ["artifact://6", "mixed.txt"],
				}),
			).rejects.toThrow("source_changed");
			expect(calls.map(call => path.resolve(call.path))).toEqual([mixedPath]);
			expect(await Bun.file(artifactPath).text()).toBe(artifactContent);
		}
	});

	it("rejects artifact search when the manager is absent and the snapshot is not authorized", async () => {
		await Bun.write(path.join(artifactsDir, "7.bash.log"), "artifact needle line\n");

		for (const snapshot of [() => null, () => path.join(tmpDir, "snapshot-artifacts")]) {
			const { grep, calls } = createRecordedGrep(() => grepResultForMix("absent"));
			const session = createSession({
				getArtifactManager: () => null,
				getSnapshotArtifactsDir: snapshot,
				getAuthorizedArtifactsDirs: () => [artifactsDir],
			});
			const tool = new SearchTool(session, { grep });

			await expect(
				tool.execute("test-call", {
					pattern: "needle",
					paths: ["artifact://7"],
				}),
			).rejects.toThrow("not authorized");
			expect(calls).toHaveLength(0);
		}
	});

	it("rejects artifact search when explicit manager approval is false", async () => {
		await Bun.write(path.join(artifactsDir, "8.bash.log"), "artifact needle line\n");
		const manager = new ArtifactManager(artifactsDir);
		const { grep, calls } = createRecordedGrep(() => grepResultForMix("absent"));
		const session = createSession({
			getArtifactManager: () => manager,
			isArtifactManagerAuthorized: () => false,
			getSnapshotArtifactsDir: () => null,
			getAuthorizedArtifactsDirs: () => [artifactsDir],
		});
		const tool = new SearchTool(session, { grep });

		await expect(
			tool.execute("test-call", {
				pattern: "needle",
				paths: ["artifact://8"],
			}),
		).rejects.toThrow("not authorized");
		expect(calls).toHaveLength(0);
	});

	// Both sessions authorize the same store. Only the SDK manager token distinguishes them.
	function sharedArtifactSession() {
		const manager = new ArtifactManager(artifactsDir);
		const original = Symbol();
		let owner = original;
		let reads = 0;
		const session = createSession({
			getSessionId: () => "same-session",
			getSessionIdentityGeneration: () => 7,
			getArtifactOwnerToken: () => owner,
			getArtifactManager: () => {
				if (owner !== original) reads++;
				return manager;
			},
			isArtifactManagerAuthorized: candidate => candidate === manager,
			getAuthorizedArtifactsDirs: () => [artifactsDir],
		});
		return {
			session,
			switchOwner: () => {
				owner = Symbol();
			},
			successorReads: () => reads,
		};
	}

	it("rejects delayed artifact capture after an earlier await without touching the new manager", async () => {
		await Bun.write(path.join(artifactsDir, "4.bash.log"), "artifact needle line\n");
		const archivePath = path.join(tmpDir, "bundle.tar.gz");
		await Bun.write(
			archivePath,
			await new Bun.Archive({ "note.txt": "archive needle line\n" }, { compress: "gzip" }).bytes(),
		);

		const { session, switchOwner, successorReads } = sharedArtifactSession();
		const tool = new SearchTool(session);
		queueMicrotask(switchOwner);

		await expect(
			tool.execute("test-call", {
				pattern: "needle",
				paths: [`${archivePath}:note.txt`, "artifact://4"],
			}),
		).rejects.toThrow("Session artifact read is not authorized");
		expect(successorReads()).toBe(0);
	});

	it("rejects mixed artifact search when the session owner changes before result delivery", async () => {
		await Bun.write(path.join(artifactsDir, "4.bash.log"), "artifact needle line\n");
		await Bun.write(path.join(tmpDir, "mixed.txt"), "mixed needle line\n");

		const { session, switchOwner, successorReads } = sharedArtifactSession();
		const { grep, calls } = createRecordedGrep(options => {
			switchOwner();
			return grepResultForMix(options.pattern);
		});
		const tool = new SearchTool(session, { grep });

		await expect(
			tool.execute("test-call", {
				pattern: "needle",
				paths: ["artifact://4", "mixed.txt"],
			}),
		).rejects.toThrow("Session artifact read is not authorized");
		expect(calls.map(call => path.resolve(call.path))).toEqual([path.resolve(tmpDir, "mixed.txt")]);
		expect(successorReads()).toBe(0);
	});

	for (const toolName of ["search", "find", "ast_grep"] as const) {
		it(`prevents ${toolName} from using successor directories for delayed agent:// paths`, async () => {
			const content = "agent needle line\n";
			const bytes = Buffer.from(content);
			await Bun.write(path.join(artifactsDir, "0-task.md"), bytes);
			await Bun.write(
				path.join(artifactsDir, "0-task.md.meta.json"),
				JSON.stringify({
					id: "0-task",
					kind: "agent-output",
					sizeBytes: bytes.byteLength,
					lineCount: 1,
					sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
					createdAt: "2026-01-01T00:00:00.000Z",
				}),
			);
			await Bun.write(path.join(artifactsDir, "5.bash.log"), "second target\n");
			const original = Symbol();
			let owner = original;
			let successorDirReads = 0;
			const session = createSession({
				getSessionId: () => "same-session",
				getSessionIdentityGeneration: () => 7,
				getArtifactOwnerToken: () => owner,
				getArtifactsDir: () => {
					if (owner !== original) successorDirReads++;
					return artifactsDir;
				},
				getAuthorizedArtifactsDirs: () => {
					if (owner !== original) successorDirReads++;
					return [artifactsDir];
				},
			});
			const paths = ["agent://0-task", "artifact://5"];
			const pending =
				toolName === "find"
					? new FindTool(session).execute("test-call", { paths })
					: toolName === "ast_grep"
						? new AstGrepTool(session).execute("test-call", { paths, pat: "needle" })
						: new SearchTool(session).execute("test-call", { paths, pattern: "needle" });
			owner = Symbol();
			await expect(pending).rejects.toThrow("Session artifact read is not authorized");
			expect(successorDirReads).toBe(0);
		});
	}
});
