import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as utils from "@gajae-code/utils";
import { getMemoriesDir } from "@gajae-code/utils";
import fc from "fast-check";
import { registerOwnedDeletionRoot, safeRm } from "../../../../scripts/safe-cleanup";
import { getActiveRules, type Rule, resetActiveRulesForTests, setActiveRules } from "../../src/capability/rule";
import { disposeAllShellSessions } from "../../src/exec/bash-executor";
import type { Skill } from "../../src/extensibility/skills";
import { InternalUrlRouter, resolveLocalUrlToPath } from "../../src/internal-urls";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import * as bashSkillUrls from "../../src/tools/bash-skill-urls";
import {
	expandInternalUrls,
	expandSkillUrls,
	refuseShellBearingRulePath,
	resolveSkillUrl,
	windowsDataValueSpelling,
	windowsPathIsInside,
} from "../../src/tools/bash-skill-urls";
import { ToolError } from "../../src/tools/tool-errors";
import { stubBashExecutorSettings } from "../helpers/tool-session-settings";

/** Match bash skill expansion: real ancestor plus the components that do not exist yet. */
async function canonicalExistingPath(target: string): Promise<string> {
	const missing: string[] = [];
	let cursor = target;
	for (;;) {
		try {
			await lstat(cursor);
			return path.join(await realpath(cursor), ...missing);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) return target;
		missing.unshift(path.basename(cursor));
		cursor = parent;
	}
}

function shellEscape(p: string): string {
	return `'${p.replace(/'/g, "'\\''")}'`;
}

function createSkill(name: string, baseDir: string): Skill {
	const resolvedBaseDir = path.resolve(baseDir);
	return {
		name,
		description: `${name} description`,
		filePath: path.join(resolvedBaseDir, "SKILL.md"),
		baseDir: resolvedBaseDir,
		source: "test",
	};
}

function createInternalRouter(resources: Record<string, { sourcePath?: string; error?: string }>): {
	canHandle: (input: string) => boolean;
	resolve: (
		input: string,
	) => Promise<{ url: string; content: string; contentType: "text/plain"; sourcePath?: string; immutable: boolean }>;
} {
	return {
		canHandle: input => /^(agent|artifact|plan|memory|rule):\/\//.test(input),
		resolve: async input => {
			const entry = resources[input];
			if (!entry) {
				throw new Error(`No mapping for ${input}`);
			}
			if (entry.error) {
				throw new Error(entry.error);
			}
			return {
				url: input,
				content: "",
				contentType: "text/plain",
				sourcePath: entry.sourcePath,
				immutable: true,
			};
		},
	};
}

describe("expandSkillUrls", () => {
	it("expands a basic skill:// URI to an absolute path", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "python skill://valid-skill/scripts/init.py";
		const expectedPath = path.join(skills[0].baseDir, "scripts/init.py");

		expect(expandSkillUrls(command, skills)).toBe(`python ${shellEscape(expectedPath)}`);
	});

	it("expands multiple skill:// URIs in one command", () => {
		const skills = [
			createSkill("first-skill", "/tmp/skills/first-skill"),
			createSkill("second-skill", "/tmp/skills/second-skill"),
		];
		const command = "cp skill://first-skill/a.txt skill://second-skill/b.txt";
		const firstPath = path.join(skills[0].baseDir, "a.txt");
		const secondPath = path.join(skills[1].baseDir, "b.txt");

		expect(expandSkillUrls(command, skills)).toBe(`cp ${shellEscape(firstPath)} ${shellEscape(secondPath)}`);
	});

	it("throws ToolError for unknown skills with available names", () => {
		const skills = [
			createSkill("first-skill", "/tmp/skills/first-skill"),
			createSkill("second-skill", "/tmp/skills/second-skill"),
		];

		expect(() => expandSkillUrls("python skill://missing/run.py", skills)).toThrow(
			"Unknown skill: missing. Available: first-skill, second-skill",
		);
	});

	it("throws ToolError for path traversal attempts", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];

		expect(() => expandSkillUrls("cat skill://valid-skill/../../../etc/passwd", skills)).toThrow(
			"Path traversal (..) is not allowed in skill:// URLs",
		);
	});

	it("returns command unchanged when there are no skill:// tokens", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "git status";

		expect(expandSkillUrls(command, skills)).toBe(command);
	});

	it("does not expand non-skill internal URIs", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "echo agent://1 artifact://abc rule://security";

		expect(expandSkillUrls(command, skills)).toBe(command);
	});

	it("expands URI in double quotes", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = 'python "skill://valid-skill/scripts/init.py"';
		const expectedPath = path.join(skills[0].baseDir, "scripts/init.py");

		expect(expandSkillUrls(command, skills)).toBe(`python ${shellEscape(expectedPath)}`);
	});

	it("expands URI in single quotes", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "python 'skill://valid-skill/scripts/init.py'";
		const expectedPath = path.join(skills[0].baseDir, "scripts/init.py");

		expect(expandSkillUrls(command, skills)).toBe(`python ${shellEscape(expectedPath)}`);
	});

	it("shell-escapes paths with spaces", () => {
		const skills = [createSkill("space-skill", "/tmp/skills/with space")];
		const command = "python skill://space-skill/scripts/my%20file.py";
		const expectedPath = path.join(skills[0].baseDir, "scripts/my file.py");

		expect(expandSkillUrls(command, skills)).toBe(`python ${shellEscape(expectedPath)}`);
	});

	it("shell-escapes paths containing single quotes", () => {
		const skills = [createSkill("quote-skill", "/tmp/skills/with'quote")];
		const command = "python skill://quote-skill/scripts/init.py";
		const expectedPath = path.join(skills[0].baseDir, "scripts/init.py");

		expect(expandSkillUrls(command, skills)).toBe(`python ${shellEscape(expectedPath)}`);
	});

	it("resolves skill://name with no relative path to SKILL.md", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "cat skill://valid-skill";

		expect(expandSkillUrls(command, skills)).toBe(`cat ${shellEscape(skills[0].filePath)}`);
	});

	it("returns command unchanged when no skills are loaded", () => {
		const command = "python skill://valid-skill/scripts/init.py";
		expect(expandSkillUrls(command, [])).toBe(command);
	});

	it("throws ToolError when traversal is attempted with encoded segments", () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		expect(() => expandSkillUrls("cat skill://valid-skill/%2E%2E/%2E%2E/etc/passwd", skills)).toThrow(ToolError);
	});
});

describe("resolveSkillUrl skill selection", () => {
	it("keeps generated nested and prefix-similar roots from changing the named skill", () => {
		for (let seed = 0; seed < 64; seed++) {
			const baseDir = path.resolve(`/tmp/skill-url-property-${seed}/skills/outer-${seed}`);
			const selected = createSkill(`outer-${seed}`, baseDir);
			const nestedDir = path.join(baseDir, `inner-${seed}`);
			const nestedChildDir = path.join(nestedDir, `child-${seed}`);
			const unrelated = [
				createSkill(`inner-${seed}`, nestedDir),
				createSkill(`child-${seed}`, nestedChildDir),
				createSkill(`sibling-${seed}`, `${baseDir}-inner-${seed}`),
				createSkill(`other-${seed}`, path.resolve(`/tmp/other-skill-${seed}`)),
			];
			for (let index = unrelated.length - 1; index > 0; index--) {
				const swapWith = (seed * 7 + index * 3) % (index + 1);
				[unrelated[index], unrelated[swapWith]] = [unrelated[swapWith]!, unrelated[index]!];
			}
			const insertionIndex = seed % (unrelated.length + 1);
			unrelated.splice(insertionIndex, 0, selected);

			const url = `skill://${selected.name}/inner-${seed}/child-${seed}/file-${seed}.txt`;
			const resolved = resolveSkillUrl(url, unrelated);

			expect(resolved.skill).toBe(selected);
			expect(resolved.lexicalPath).toBe(path.join(baseDir, `inner-${seed}`, `child-${seed}`, `file-${seed}.txt`));
		}
	});
});

describe("expandInternalUrls", () => {
	it("expands context-free internal URLs in one command", async () => {
		const skills = [createSkill("valid-skill", "/tmp/skills/valid-skill")];
		const command = "cat skill://valid-skill/scripts/init.py";
		const expectedSkillPath = await canonicalExistingPath(path.join(skills[0].baseDir, "scripts/init.py"));

		await expect(expandInternalUrls(command, { skills })).resolves.toBe(`cat ${shellEscape(expectedSkillPath)}`);
	});

	it("rejects managed artifact and agent authority in subprocess commands", async () => {
		const router = createInternalRouter({
			"artifact://7": { sourcePath: "/tmp/artifacts/with'quote.log" },
			"agent://abc": { sourcePath: "/tmp/session/abc.md" },
		});
		await expect(expandInternalUrls('cat "artifact://7"', { skills: [], internalRouter: router })).rejects.toThrow(
			"artifact:// URLs cannot be expanded",
		);
		await expect(expandInternalUrls("echo agent://abc", { skills: [], internalRouter: router })).rejects.toThrow(
			"agent:// URLs cannot be expanded",
		);
	});

	it("expands local:// URLs to filesystem paths without requiring preexisting files", async () => {
		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		const command = "mv /tmp/source.json local://handoffs/new-file.json";
		const expectedPath = await canonicalExistingPath(
			resolveLocalUrlToPath("local://handoffs/new-file.json", localOptions),
		);

		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(
			`mv /tmp/source.json ${shellEscape(expectedPath)}`,
		);
	});

	it("expands local:/ (single-slash) URL in double quotes", async () => {
		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		const command = 'cat "local:/PLAN.md"';
		const expectedPath = await canonicalExistingPath(resolveLocalUrlToPath("local:///PLAN.md", localOptions));

		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(
			`cat ${shellEscape(expectedPath)}`,
		);
	});

	it("expands local:/ (single-slash) URL in single quotes", async () => {
		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		const command = "cat 'local:/PLAN.md'";
		const expectedPath = await canonicalExistingPath(resolveLocalUrlToPath("local:///PLAN.md", localOptions));

		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(
			`cat ${shellEscape(expectedPath)}`,
		);
	});

	it("expands local:/ (single-slash) URL without quotes", async () => {
		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		const command = "cat local:/PLAN.md";
		const expectedPath = await canonicalExistingPath(resolveLocalUrlToPath("local:///PLAN.md", localOptions));

		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(
			`cat ${shellEscape(expectedPath)}`,
		);
	});

	it("throws when local:// URL is used without local protocol options", async () => {
		await expect(expandInternalUrls("mv foo local://bar", { skills: [] })).rejects.toThrow(
			"Cannot resolve local:// URL in bash command: local protocol options are unavailable for this session.",
		);
	});

	it("rejects managed artifact URLs before router resolution", async () => {
		await expect(expandInternalUrls("cat artifact://1", { skills: [] })).rejects.toThrow(
			"artifact:// URLs cannot be expanded",
		);
	});

	it("throws when internal router resolves URL without sourcePath", async () => {
		const router = createInternalRouter({
			"rule://my-rule": {},
		});
		await expect(
			expandInternalUrls("cat rule://my-rule", {
				skills: [],
				internalRouter: router,
				sessionCwd: path.join(tmpdir(), "bash-url-session"),
			}),
		).rejects.toThrow("rule:// URL resolved without a filesystem path");
	});

	it("surfaces resolver errors with actionable context", async () => {
		const router = createInternalRouter({
			"rule://missing": { error: "Rule not found" },
		});
		await expect(
			expandInternalUrls("cat rule://missing", {
				skills: [],
				internalRouter: router,
				sessionCwd: path.join(tmpdir(), "bash-url-session"),
			}),
		).rejects.toThrow("Failed to resolve rule:// URL in bash command");
	});

	it("does not match local:/ inside filesystem paths (e.g. /repo/local:/PLAN.md)", async () => {
		const command = "cat /repo/local:/PLAN.md";
		await expect(expandInternalUrls(command, { skills: [] })).resolves.toBe(command);
	});

	it("does not match local:/ after ./ or ../ prefixes", async () => {
		const command = "cat ./local:/PLAN.md ../local:/other.md";
		await expect(expandInternalUrls(command, { skills: [] })).resolves.toBe(command);
	});

	it("still matches standalone local:/ at a real token boundary", async () => {
		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		const command = "cat local:/PLAN.md";
		const expectedPath = await canonicalExistingPath(resolveLocalUrlToPath("local://PLAN.md", localOptions));
		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(
			`cat ${shellEscape(expectedPath)}`,
		);
	});

	it("does not match local:/ when embedded in words (e.g., notlocal:/, mylocal:/)", async () => {
		const command1 = "cat notlocal:/PLAN.md";
		await expect(expandInternalUrls(command1, { skills: [] })).resolves.toBe(command1);

		const command2 = "cat mylocal:/data.json";
		await expect(expandInternalUrls(command2, { skills: [] })).resolves.toBe(command2);

		const command3 = "cat getlocal:/file.txt";
		await expect(expandInternalUrls(command3, { skills: [] })).resolves.toBe(command3);

		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		await expect(expandInternalUrls(command1, { skills: [], localOptions })).resolves.toBe(command1);
	});

	it("does not match local:/ after a hyphen (e.g. not-local:/PLAN.md)", async () => {
		const command = "cat not-local:/PLAN.md";
		await expect(expandInternalUrls(command, { skills: [] })).resolves.toBe(command);

		const localOptions = {
			getArtifactsDir: () => "/tmp/session-artifacts",
			getSessionId: () => "session-1",
		};
		await expect(expandInternalUrls(command, { skills: [], localOptions })).resolves.toBe(command);
	});
});

const execFileAsync = promisify(execFile);
const PROPERTY_SEED = 481703;

async function symlinkCreationSupported(): Promise<boolean> {
	const windows = process.platform === "win32";
	if (windows) {
		return false;
	}
	const dir = await mkdtemp(path.join(tmpdir(), "bash-symlink-probe-"));
	try {
		const target = path.join(dir, "target");
		await writeFile(target, "t");
		await symlink(target, path.join(dir, "link"));
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		const denied = code === "EPERM" || code === "EACCES";
		if (denied) return false;
		throw error;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const symlinkSupported = await symlinkCreationSupported();

async function withGrantedHomeRoot(body: (root: string) => Promise<void>): Promise<void> {
	const name = `.gjc-bash-ancestor-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	let canonicalBase = homedir();
	try {
		canonicalBase = await realpath(homedir());
	} catch {
		canonicalBase = homedir();
	}
	const root = path.join(canonicalBase, name);
	const forget = registerOwnedDeletionRoot(root);
	await mkdir(root);
	try {
		await body(path.join(homedir(), name));
	} finally {
		await safeRm(root, { recursive: true, force: true });
		forget();
	}
}

async function homeChildWritable(): Promise<boolean> {
	try {
		await withGrantedHomeRoot(async () => {});
		return true;
	} catch {
		return false;
	}
}

const canWriteUnderHome = await homeChildWritable();

function memoryRootFor(agentDir: string, cwd: string): string {
	const encoded = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return path.join(getMemoriesDir(agentDir), encoded);
}

/**
 * The shell reads a drive-qualified path with `/` separators, so a rule path on
 * Windows is handed over in that spelling rather than the native one.
 */
function shellSpelling(filePath: string): string {
	return /^[A-Za-z]:[\\/]/.test(filePath) ? filePath.replaceAll("\\", "/") : filePath;
}

async function expectExpandsToSource(
	command: string,
	options: Parameters<typeof expandInternalUrls>[1],
	sourcePath: string,
): Promise<void> {
	const expanded = await expandInternalUrls(command, options);
	const quoted = expanded.slice(expanded.indexOf(" ") + 1);
	expect(quoted.startsWith("'") && quoted.endsWith("'")).toBe(true);
	const got = quoted.slice(1, -1).replaceAll("'\\''", "'");
	const lexical = path.resolve(sourcePath);
	let real = lexical;
	try {
		real = await realpath(sourcePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	expect([shellSpelling(lexical), shellSpelling(real)]).toContain(got);
}

describe("expandInternalUrls session scope", () => {
	it("still allows a rule file inside the session directory", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-rule-in-"));
		try {
			const sourcePath = path.join(cwd, "deploy.md");
			await writeFile(sourcePath, "own-rule");
			const router = createInternalRouter({ "rule://deploy": { sourcePath } });
			await expectExpandsToSource(
				"cat rule://deploy",
				{
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(cwd, "agent"),
				},
				sourcePath,
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("rejects memory:// before router resolution, with or without a session directory", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-mem-own-"));
		const agentDir = await mkdtemp(path.join(tmpdir(), "bash-mem-own-agent-"));
		try {
			const sourcePath = path.join(memoryRootFor(agentDir, cwd), "memory_summary.md");
			await mkdir(path.dirname(sourcePath), { recursive: true });
			await writeFile(sourcePath, "own-memory");
			const router = createInternalRouter({
				"memory://root": { sourcePath },
				"memory://root/": { sourcePath },
				"memory://root/memory_summary.md": { sourcePath },
			});
			const resolveSpy = spyOn(router, "resolve");
			const options = { skills: [], internalRouter: router, sessionCwd: cwd, sessionAgentDir: agentDir };
			for (const command of [
				"cat memory://root",
				"cat memory://root/",
				"while sh -c cat\\ memory://root ; do break; done",
				"printf x >> memory://root/memory_summary.md",
			]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(
					/memory:\/\/ URLs cannot be expanded in bash commands/,
				);
			}
			await expect(expandInternalUrls("cat memory://root", { skills: [], internalRouter: router })).rejects.toThrow(
				/memory:\/\/ URLs cannot be expanded in bash commands/,
			);
			expect(resolveSpy).not.toHaveBeenCalled();
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"does not let two project paths that fold to one memory root share a bash expansion",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-shared-root-"));
			const agentDir = path.join(parent, "agent");
			const firstCwd = path.join(parent, "work", "acme-api", "server");
			const secondCwd = path.join(parent, "work", "acme", "api-server");
			const colonCwd = path.join(parent, "work", "acme:api", "server");
			try {
				const sharedRoot = memoryRootFor(agentDir, firstCwd);
				expect(memoryRootFor(agentDir, secondCwd)).toBe(sharedRoot);
				expect(memoryRootFor(agentDir, colonCwd)).toBe(sharedRoot);
				const sourcePath = path.join(sharedRoot, "memory_summary.md");
				await mkdir(sharedRoot, { recursive: true });
				for (const cwd of [firstCwd, secondCwd, colonCwd]) await mkdir(cwd, { recursive: true });
				await writeFile(sourcePath, "first-project-memory");
				const router = createInternalRouter({ "memory://root/memory_summary.md": { sourcePath } });
				const shared = { skills: [] as Skill[], internalRouter: router, sessionAgentDir: agentDir };
				for (const sessionCwd of [firstCwd, secondCwd, colonCwd]) {
					await expect(
						expandInternalUrls("cat memory://root/memory_summary.md", { ...shared, sessionCwd }),
					).rejects.toThrow(/memory root is not unique per project/);
					await expect(
						expandInternalUrls("printf x >> memory://root/memory_summary.md", { ...shared, sessionCwd }),
					).rejects.toThrow(/memory root is not unique per project/);
				}
				const ruleSource = path.join(secondCwd, "deploy.md");
				await writeFile(ruleSource, "own-rule");
				const ruleRouter = createInternalRouter({ "rule://deploy": { sourcePath: ruleSource } });
				await expectExpandsToSource(
					"cat rule://deploy",
					{ ...shared, internalRouter: ruleRouter, sessionCwd: secondCwd },
					ruleSource,
				);
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it("still allows a user rule file inside the session agent directory", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-rule-proj-"));
		const agentDir = await mkdtemp(path.join(tmpdir(), "bash-rule-agent-"));
		try {
			const sourcePath = path.join(agentDir, "RULES.md");
			await writeFile(sourcePath, "user-rule");
			const router = createInternalRouter({ "rule://RULES": { sourcePath } });
			await expectExpandsToSource(
				"cat rule://RULES",
				{
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: agentDir,
				},
				sourcePath,
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	function activeUserRule(name: string, filePath: string, provider = "agents") {
		return {
			name,
			path: filePath,
			content: name,
			_source: {
				provider,
				providerName: provider,
				path: filePath,
				level: "user" as const,
			},
		};
	}

	it("expands an active user rule under .agent/rules and .agents/rules", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-user-rule-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const repo = path.join(trusted, "work", "repo");
			const cwd = path.join(repo, "subdir");
			const agentsRule = path.join(trusted, ".agents", "rules", "name.md");
			const agentRule = path.join(trusted, ".agent", "rules", "check.md");
			const dotted = path.join(trusted, ".agents", "rules", ".", "name.md");
			await mkdir(path.dirname(agentsRule), { recursive: true });
			await mkdir(path.dirname(agentRule), { recursive: true });
			await mkdir(cwd, { recursive: true });
			await writeFile(agentsRule, "agents-user-rule");
			await writeFile(agentRule, "agent-user-rule");
			await execFileAsync("git", ["init", "-q", repo]);
			const userRules = [activeUserRule("name", agentsRule), activeUserRule("check", agentRule)];
			setActiveRules(userRules);
			const router = createInternalRouter({
				"rule://name": { sourcePath: agentsRule },
				"rule://dotted": { sourcePath: dotted },
				"rule://check": { sourcePath: agentRule },
			});
			const options = {
				skills: [] as Skill[],
				rules: userRules,
				internalRouter: router,
				sessionCwd: cwd,
				sessionAgentDir: path.join(trusted, "agent"),
			};
			await expectExpandsToSource("cat rule://name", options, agentsRule);
			await expectExpandsToSource("cat rule://dotted", options, agentsRule);
			await expectExpandsToSource("cat rule://check", options, agentRule);
		} finally {
			spy.mockRestore();
			resetActiveRulesForTests();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it("rejects an undiscovered home file, a Cursor user rule, and a Windsurf global rule", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-user-limit-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const repo = path.join(trusted, "work", "repo");
			const cwd = path.join(repo, "subdir");
			const undiscovered = path.join(trusted, ".agents", "rules", "other.md");
			const homeNotes = path.join(trusted, "notes.md");
			const cursorRule = path.join(trusted, ".cursor", "rules", "style.md");
			const windsurfRule = path.join(trusted, ".codeium", "windsurf", "memories", "global_rules.md");
			await mkdir(path.dirname(undiscovered), { recursive: true });
			await mkdir(path.dirname(cursorRule), { recursive: true });
			await mkdir(path.dirname(windsurfRule), { recursive: true });
			await mkdir(cwd, { recursive: true });
			await writeFile(undiscovered, "undiscovered");
			await writeFile(homeNotes, "home-notes");
			await writeFile(cursorRule, "cursor-rule");
			await writeFile(windsurfRule, "windsurf-rule");
			await execFileAsync("git", ["init", "-q", repo]);
			const userRules = [
				activeUserRule("notes", homeNotes),
				activeUserRule("style", cursorRule, "cursor"),
				activeUserRule("global_rules", windsurfRule, "windsurf"),
			];
			setActiveRules(userRules);
			const router = createInternalRouter({
				"rule://other": { sourcePath: undiscovered },
				"rule://notes": { sourcePath: homeNotes },
				"rule://style": { sourcePath: cursorRule },
				"rule://global_rules": { sourcePath: windsurfRule },
			});
			const options = {
				skills: [] as Skill[],
				rules: userRules,
				internalRouter: router,
				sessionCwd: cwd,
				sessionAgentDir: path.join(trusted, "agent"),
			};
			await expect(expandInternalUrls("cat rule://other", options)).rejects.toThrow(/outside this session/);
			await expect(expandInternalUrls("cat rule://notes", options)).rejects.toThrow(/outside this session/);
			await expect(expandInternalUrls("cat rule://style", options)).rejects.toThrow(/outside this session/);
			await expect(expandInternalUrls("cat rule://global_rules", options)).rejects.toThrow(/outside this session/);
		} finally {
			spy.mockRestore();
			resetActiveRulesForTests();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"rejects a discovered user rule whose real path leaves .agents/rules",
		async () => {
			const trusted = await mkdtemp(path.join(tmpdir(), "bash-user-link-"));
			const outside = await mkdtemp(path.join(tmpdir(), "bash-user-link-out-"));
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
			try {
				const cwd = path.join(trusted, "work", "repo");
				const link = path.join(trusted, ".agents", "rules", "name.md");
				const secret = path.join(outside, "secret.md");
				await mkdir(path.dirname(link), { recursive: true });
				await mkdir(cwd, { recursive: true });
				await writeFile(secret, "secret");
				await symlink(secret, link);
				await execFileAsync("git", ["init", "-q", cwd]);
				const userRules = [activeUserRule("name", link)];
				setActiveRules(userRules);
				const router = createInternalRouter({ "rule://name": { sourcePath: link } });
				await expect(
					expandInternalUrls("cat rule://name", {
						skills: [],
						rules: userRules,
						internalRouter: router,
						sessionCwd: cwd,
						sessionAgentDir: path.join(trusted, "agent"),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(trusted, { recursive: true, force: true });
				await rm(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)(
		"expands an unlinked user rule when the trusted home is reached through a link",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-user-home-link-"));
			const realHome = path.join(parent, "real-home");
			const linkHome = path.join(parent, "home-link");
			await mkdir(realHome);
			await symlink(realHome, linkHome);
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(linkHome);
			try {
				const rule = path.join(realHome, ".agents", "rules", "check.md");
				await mkdir(path.dirname(rule), { recursive: true });
				await writeFile(rule, "linked-home-rule");
				// Discovery stores the configured home spelling, which reaches the same
				// directory through the link the trusted home is.
				const linkSpelledRule = path.join(linkHome, ".agents", "rules", "check.md");
				const userRules = [activeUserRule("check", linkSpelledRule)];
				setActiveRules(userRules);
				const cwd = path.join(realHome, "work", "project");
				await mkdir(cwd, { recursive: true });
				await expectExpandsToSource(
					"cat rule://check",
					{
						skills: [],
						rules: userRules,
						internalRouter: createInternalRouter({ "rule://check": { sourcePath: linkSpelledRule } }),
						sessionCwd: cwd,
						sessionAgentDir: path.join(realHome, "agent"),
					},
					rule,
				);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)(
		"expands an unlinked user rule when discovery stored the canonical home spelling",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-user-home-canonical-"));
			const realHome = path.join(parent, "real-home");
			const linkHome = path.join(parent, "home-link");
			await mkdir(realHome);
			await symlink(realHome, linkHome);
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(linkHome);
			try {
				const rule = path.join(realHome, ".agents", "rules", "check.md");
				await mkdir(path.dirname(rule), { recursive: true });
				await writeFile(rule, "canonical-home-rule");
				// Discovery run with a canonical home stores that spelling, and the
				// router hands it back unchanged.
				const userRules = [activeUserRule("check", rule)];
				setActiveRules(userRules);
				const cwd = path.join(realHome, "work", "project");
				await mkdir(cwd, { recursive: true });
				await expectExpandsToSource(
					"cat rule://check",
					{
						skills: [],
						rules: userRules,
						internalRouter: createInternalRouter({ "rule://check": { sourcePath: rule } }),
						sessionCwd: cwd,
						sessionAgentDir: path.join(realHome, "agent"),
					},
					rule,
				);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)(
		"expands a canonical-home rule through a linked rules directory and refuses its target spelling",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-user-home-link-both-"));
			const realHome = path.join(parent, "real-home");
			const linkHome = path.join(parent, "home-link");
			const target = path.join(parent, "rules-target");
			await mkdir(realHome);
			await mkdir(target);
			await symlink(realHome, linkHome);
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(linkHome);
			try {
				await mkdir(path.join(realHome, ".agents"), { recursive: true });
				await symlink(target, path.join(realHome, ".agents", "rules"));
				await writeFile(path.join(target, "check.md"), "both-links-rule");
				// Discovery stored the canonical home; the `rules` component stays the
				// configured link name, so provenance holds and the target contains.
				const canonicalSpelled = path.join(realHome, ".agents", "rules", "check.md");
				const userRules = [activeUserRule("check", canonicalSpelled)];
				setActiveRules(userRules);
				const cwd = path.join(realHome, "work", "project");
				await mkdir(cwd, { recursive: true });
				const options = {
					skills: [] as Skill[],
					rules: userRules,
					sessionCwd: cwd,
					sessionAgentDir: path.join(realHome, "agent"),
				};
				await expectExpandsToSource(
					"cat rule://check",
					{
						...options,
						internalRouter: createInternalRouter({ "rule://check": { sourcePath: canonicalSpelled } }),
					},
					path.join(target, "check.md"),
				);
				// The link target itself is not the configured rule root.
				await expect(
					expandInternalUrls("cat rule://check", {
						...options,
						internalRouter: createInternalRouter({
							"rule://check": { sourcePath: path.join(target, "check.md") },
						}),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)(
		"refuses a user rule spelled at a case-variant spelling of the configured rules link",
		async () => {
			const home = await mkdtemp(path.join(tmpdir(), "bash-user-link-case-"));
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(home);
			try {
				await mkdir(path.join(home, ".agents", "RULES"), { recursive: true });
				await writeFile(path.join(home, ".agents", "RULES", "shared.md"), "case-link-rule");
				// On a case-folded volume `.rules` and `RULES` name one entry and the
				// question does not exist.
				const foldsCase = await lstat(path.join(home, ".agents", "rules")).then(
					() => true,
					() => false,
				);
				if (foldsCase) return;
				await symlink(path.join(home, ".agents", "RULES"), path.join(home, ".agents", "rules"));
				const targetSpelled = path.join(home, ".agents", "RULES", "shared.md");
				const linkSpelled = path.join(home, ".agents", "rules", "shared.md");
				const userRules = [activeUserRule("shared", linkSpelled)];
				setActiveRules(userRules);
				const cwd = path.join(home, "work", "project");
				await mkdir(cwd, { recursive: true });
				const options = {
					skills: [] as Skill[],
					rules: userRules,
					sessionCwd: cwd,
					sessionAgentDir: path.join(home, "agent"),
				};
				// The configured spelling is the link, and it still expands.
				await expectExpandsToSource(
					"cat rule://shared",
					{ ...options, internalRouter: createInternalRouter({ "rule://shared": { sourcePath: linkSpelled } }) },
					targetSpelled,
				);
				await expect(
					expandInternalUrls("cat rule://shared", {
						...options,
						internalRouter: createInternalRouter({ "rule://shared": { sourcePath: targetSpelled } }),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(home, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)(
		"expands a user rule spelled through a linked rules directory and refuses the same file at its target",
		async () => {
			const home = await mkdtemp(path.join(tmpdir(), "bash-user-link-root-"));
			const outside = await mkdtemp(path.join(tmpdir(), "bash-user-link-target-"));
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(home);
			try {
				const rulesLink = path.join(home, ".agents", "rules");
				await mkdir(path.dirname(rulesLink), { recursive: true });
				await writeFile(path.join(outside, "shared.md"), "linked-user-rule");
				await symlink(outside, rulesLink);
				const linkSpelled = path.join(rulesLink, "shared.md");
				const userRules = [activeUserRule("shared", linkSpelled)];
				setActiveRules(userRules);
				const cwd = path.join(home, "work", "project");
				await mkdir(cwd, { recursive: true });
				const options = {
					skills: [] as Skill[],
					rules: userRules,
					sessionCwd: cwd,
					sessionAgentDir: path.join(home, "agent"),
				};
				// A linked rules directory is the documented case: the link root is the
				// request's trust anchor, its target the containment boundary.
				await expectExpandsToSource(
					"cat rule://shared",
					{ ...options, internalRouter: createInternalRouter({ "rule://shared": { sourcePath: linkSpelled } }) },
					path.join(outside, "shared.md"),
				);
				// The same file spelled at the target is not the configured rule root.
				await expect(
					expandInternalUrls("cat rule://shared", {
						...options,
						internalRouter: createInternalRouter({
							"rule://shared": { sourcePath: path.join(outside, "shared.md") },
						}),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(home, { recursive: true, force: true });
				await rm(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!canWriteUnderHome)(
		"expands a project rule discovered from an ancestor directory in a non-Git session",
		async () => {
			await withGrantedHomeRoot(async root => {
				const project = path.join(root, "work", "project");
				const cwd = path.join(project, "subdir");
				const agentRule = path.join(project, ".agent", "rules", "check.md");
				const agentsRule = path.join(project, ".agents", "rules", "check.md");
				await mkdir(path.dirname(agentRule), { recursive: true });
				await mkdir(path.dirname(agentsRule), { recursive: true });
				await mkdir(cwd);
				await writeFile(agentRule, "ancestor-rule");
				await writeFile(agentsRule, "ancestor-rules");
				const router = createInternalRouter({
					"rule://check": { sourcePath: agentRule },
					"rule://checks": { sourcePath: agentsRule },
				});
				const options = {
					skills: [] as Skill[],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(root, "agent"),
				};
				await expectExpandsToSource("cat rule://check", options, agentRule);
				await expectExpandsToSource("cat rule://checks", options, agentsRule);
			});
		},
	);

	it("expands an ancestor project rule under the trusted home when that home is not the runtime home", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-trusted-home-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const project = path.join(trusted, "work", "project");
			const cwd = path.join(project, "subdir");
			const rule = path.join(project, ".agent", "rules", "check.md");
			await mkdir(path.dirname(rule), { recursive: true });
			await mkdir(cwd);
			await writeFile(rule, "trusted-ancestor");
			const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
			await expectExpandsToSource(
				"cat rule://check",
				{
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(trusted, "agent"),
				},
				rule,
			);
		} finally {
			spy.mockRestore();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it("expands an ancestor rule whose rule directory is spelled with different case", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-ancestor-case-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const project = path.join(trusted, "work", "project");
			const cwd = path.join(project, "subdir");
			// A case-insensitive volume reports the spelling the user created.
			const rule = path.join(project, ".AGENT", "RULES", "check.md");
			await mkdir(path.dirname(rule), { recursive: true });
			await mkdir(cwd);
			await writeFile(rule, "mixed-case-ancestor");
			// Only a volume that folds the configured `.agent` onto this directory
			// can report this spelling; elsewhere the two names are distinct.
			const resolvesConfiguredName = await lstat(path.join(project, ".agent")).then(
				() => true,
				() => false,
			);
			if (!resolvesConfiguredName) return;
			const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
			await expectExpandsToSource(
				"cat rule://check",
				{
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(trusted, "agent"),
				},
				rule,
			);
		} finally {
			spy.mockRestore();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"refuses an ancestor rule from a case-variant directory the project does not have",
		async () => {
			const trusted = await mkdtemp(path.join(tmpdir(), "bash-ancestor-alias-"));
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
			try {
				const project = path.join(trusted, "work", "project");
				const cwd = path.join(project, "subdir");
				const rule = path.join(project, ".AGENT", "rules", "check.md");
				await mkdir(path.dirname(rule), { recursive: true });
				await mkdir(cwd);
				await writeFile(rule, "alias-ancestor");
				// `.agent` is a different directory here, so discovery never loaded
				// this rule and the expansion must not promote its directory.
				const resolvesConfiguredName = await lstat(path.join(project, ".agent")).then(
					() => true,
					() => false,
				);
				if (resolvesConfiguredName) return;
				const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
				await expect(
					expandInternalUrls("cat rule://check", {
						skills: [],
						internalRouter: router,
						sessionCwd: cwd,
						sessionAgentDir: path.join(trusted, "agent"),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				spy.mockRestore();
				await rm(trusted, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!symlinkSupported)("refuses an ancestor rule directory that is a link", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-ancestor-link-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const project = path.join(trusted, "work", "project");
			const cwd = path.join(project, "subdir");
			const target = path.join(project, "actual-rules");
			await mkdir(path.join(target, "rules"), { recursive: true });
			await mkdir(cwd);
			await writeFile(path.join(target, "rules", "check.md"), "linked-ancestor");
			// The project's rule directory is reached through a link. The request
			// is spelled through the link, as discovery would spell it, and the
			// link target must not become the ancestor boundary.
			await symlink(target, path.join(project, ".agent"));
			const rule = path.join(project, ".agent", "rules", "check.md");
			const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
			await expect(
				expandInternalUrls("cat rule://check", {
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(trusted, "agent"),
				}),
			).rejects.toThrow(/outside this session/);
		} finally {
			spy.mockRestore();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it.skipIf(!canWriteUnderHome)(
		"refuses an ancestor rule that is inside the runtime home but outside the trusted home",
		async () => {
			await withGrantedHomeRoot(async root => {
				const trusted = await mkdtemp(path.join(tmpdir(), "bash-trusted-other-"));
				const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
				try {
					const project = path.join(root, "work", "project");
					const cwd = path.join(project, "subdir");
					const rule = path.join(project, ".agent", "rules", "check.md");
					await mkdir(path.dirname(rule), { recursive: true });
					await mkdir(cwd);
					await writeFile(rule, "runtime-home");
					const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
					await expect(
						expandInternalUrls("cat rule://check", {
							skills: [],
							internalRouter: router,
							sessionCwd: cwd,
							sessionAgentDir: path.join(root, "agent"),
						}),
					).rejects.toThrow(/outside this session/);
				} finally {
					spy.mockRestore();
					await rm(trusted, { recursive: true, force: true });
				}
			});
		},
	);

	it.skipIf(!canWriteUnderHome)(
		"refuses a non-rule ancestor file, a sibling project rule, and a home rule in a non-Git session",
		async () => {
			await withGrantedHomeRoot(async root => {
				const project = path.join(root, "work", "project");
				const cwd = path.join(project, "subdir");
				const notes = path.join(project, "notes.md");
				const sibling = path.join(root, "work", "other", ".agent", "rules", "check.md");
				const homeRule = path.join(homedir(), ".agent", "rules", "gjc-bash-home-boundary.md");
				await mkdir(cwd, { recursive: true });
				await mkdir(path.dirname(sibling), { recursive: true });
				await writeFile(notes, "notes");
				await writeFile(sibling, "sibling");
				const router = createInternalRouter({
					"rule://notes": { sourcePath: notes },
					"rule://sibling": { sourcePath: sibling },
					"rule://home": { sourcePath: homeRule },
				});
				const options = {
					skills: [] as Skill[],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(root, "agent"),
				};
				await expect(expandInternalUrls("cat rule://notes", options)).rejects.toThrow(/outside this session/);
				await expect(expandInternalUrls("cat rule://sibling", options)).rejects.toThrow(/outside this session/);
				await expect(expandInternalUrls("cat rule://home", options)).rejects.toThrow(/outside this session/);
			});
		},
	);

	it.skipIf(!canWriteUnderHome)("refuses a rule above the Git root when the session is below home", async () => {
		await withGrantedHomeRoot(async root => {
			const repo = path.join(root, "repo");
			const cwd = path.join(repo, "subdir");
			const above = path.join(root, ".agent", "rules", "check.md");
			await mkdir(cwd, { recursive: true });
			await mkdir(path.dirname(above), { recursive: true });
			await writeFile(above, "above");
			await execFileAsync("git", ["init", "-q", repo]);
			const router = createInternalRouter({ "rule://check": { sourcePath: above } });
			await expect(
				expandInternalUrls("cat rule://check", {
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(root, "agent"),
				}),
			).rejects.toThrow(/outside this session/);
		});
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported || !canWriteUnderHome)(
		"refuses an ancestor rule symlink that leaves the ancestor directory",
		async () => {
			const outside = await mkdtemp(path.join(tmpdir(), "bash-ancestor-out-"));
			try {
				await withGrantedHomeRoot(async root => {
					const project = path.join(root, "project");
					const cwd = path.join(project, "subdir");
					const link = path.join(project, ".agent", "rules", "check.md");
					const secret = path.join(outside, "secret.md");
					await mkdir(path.dirname(link), { recursive: true });
					await mkdir(cwd);
					await writeFile(secret, "secret");
					await symlink(secret, link);
					const router = createInternalRouter({ "rule://check": { sourcePath: link } });
					await expect(
						expandInternalUrls("cat rule://check", {
							skills: [],
							internalRouter: router,
							sessionCwd: cwd,
							sessionAgentDir: path.join(root, "agent"),
						}),
					).rejects.toThrow(/outside this session/);
				});
			} finally {
				await rm(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !symlinkSupported || !canWriteUnderHome)(
		"refuses an ancestor rule symlink that stays inside the ancestor but leaves the rule directory",
		async () => {
			await withGrantedHomeRoot(async root => {
				const project = path.join(root, "project");
				const cwd = path.join(project, "subdir");
				const sibling = path.join(project, "other-session", "secret.md");
				const notes = path.join(project, "notes.md");
				await mkdir(path.dirname(sibling), { recursive: true });
				await mkdir(cwd);
				await writeFile(sibling, "secret");
				await writeFile(notes, "notes");
				for (const dirName of [".agent", ".agents"]) {
					const rules = path.join(project, dirName, "rules");
					await mkdir(rules, { recursive: true });
					const toSibling = path.join(rules, "check.md");
					const toNotes = path.join(rules, "notes.md");
					await symlink(sibling, toSibling);
					await symlink(notes, toNotes);
					const router = createInternalRouter({
						"rule://check": { sourcePath: toSibling },
						"rule://notes": { sourcePath: toNotes },
					});
					const options = {
						skills: [] as Skill[],
						internalRouter: router,
						sessionCwd: cwd,
						sessionAgentDir: path.join(root, "agent"),
					};
					await expect(expandInternalUrls("cat rule://check", options)).rejects.toThrow(/outside this session/);
					await expect(expandInternalUrls("cat rule://notes", options)).rejects.toThrow(/outside this session/);
					await rm(toSibling);
					await rm(toNotes);
				}
				const widened = path.join(project, "widened");
				await mkdir(widened);
				await writeFile(path.join(widened, "secret.md"), "widened");
				const linkedRoot = path.join(project, ".agent", "rules");
				await rm(linkedRoot, { recursive: true, force: true });
				await symlink(widened, linkedRoot);
				const widenedRule = path.join(linkedRoot, "secret.md");
				const widenedRouter = createInternalRouter({ "rule://secret": { sourcePath: widenedRule } });
				await expect(
					expandInternalUrls("cat rule://secret", {
						skills: [],
						internalRouter: widenedRouter,
						sessionCwd: cwd,
						sessionAgentDir: path.join(root, "agent"),
					}),
				).rejects.toThrow(/outside this session/);
			});
		},
	);

	it("still allows a rule file at the repo root above the session directory", async () => {
		const repo = await mkdtemp(path.join(tmpdir(), "bash-rule-repo-"));
		try {
			await execFileAsync("git", ["init", "-q", repo]);
			const cwd = path.join(repo, "pkg");
			await mkdir(cwd);
			const sourcePath = path.join(repo, "deploy.md");
			await writeFile(sourcePath, "repo-rule");
			const router = createInternalRouter({ "rule://deploy": { sourcePath } });
			await expectExpandsToSource(
				"cat rule://deploy",
				{
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(repo, "agent"),
				},
				sourcePath,
			);
		} finally {
			await rm(repo, { recursive: true, force: true });
		}
	});

	it("still allows generated rule files inside the session directory", async () => {
		const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
		await fc.assert(
			fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 3 }), async segments => {
				const cwd = await mkdtemp(path.join(tmpdir(), "bash-rule-prop-"));
				try {
					const sourcePath = path.join(cwd, ...segments, "rule.md");
					await mkdir(path.dirname(sourcePath), { recursive: true });
					await writeFile(sourcePath, "generated");
					const router = createInternalRouter({ "rule://generated": { sourcePath } });
					await expectExpandsToSource(
						"cat rule://generated",
						{
							skills: [],
							internalRouter: router,
							sessionCwd: cwd,
							sessionAgentDir: path.join(cwd, "agent"),
						},
						sourcePath,
					);
				} finally {
					await rm(cwd, { recursive: true, force: true });
				}
			}),
			{ seed: PROPERTY_SEED, numRuns: 64 },
		);
	});

	it("refuses a rule file from another project", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-rule-a-"));
		const other = await mkdtemp(path.join(tmpdir(), "bash-rule-b-"));
		try {
			const sourcePath = path.join(other, "deploy.md");
			await writeFile(sourcePath, "other-rule");
			const router = createInternalRouter({ "rule://deploy": { sourcePath } });
			let message = "";
			try {
				await expandInternalUrls("printf x >> rule://deploy", {
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(cwd, "agent"),
				});
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain("outside this session");
			expect(message).not.toContain(path.basename(other));
			expect(message).not.toContain(sourcePath);
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(other, { recursive: true, force: true });
		}
	});

	it("rejects memory:// in bash even when the router names a foreign session file", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-mem-a-"));
		const otherCwd = await mkdtemp(path.join(tmpdir(), "bash-mem-b-"));
		const agentDir = await mkdtemp(path.join(tmpdir(), "bash-mem-agent-"));
		try {
			const foreign = path.join(memoryRootFor(agentDir, otherCwd), "memory_summary.md");
			await mkdir(path.dirname(foreign), { recursive: true });
			await writeFile(foreign, "other-memory");
			const urls = [
				"memory://root/memory_summary.md",
				"memory://%72oot/",
				"memory://root/#section",
				"memory://root/?q=1",
			];
			const router = createInternalRouter(Object.fromEntries(urls.map(url => [url, { sourcePath: foreign }])));
			const options = { skills: [], internalRouter: router, sessionCwd: cwd, sessionAgentDir: agentDir };
			for (const url of urls) {
				await expect(expandInternalUrls(`printf x >> ${url}`, options)).rejects.toThrow(
					/memory:\/\/ URLs cannot be expanded/,
				);
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
			await rm(otherCwd, { recursive: true, force: true });
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("refuses a rule in another session's root while keeping the caller's own root", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-two-sessions-"));
		try {
			const callerCwd = path.join(parent, "caller-project");
			const callerAgent = path.join(parent, "caller-agent");
			const otherCwd = path.join(parent, "other-project");
			const otherAgent = path.join(parent, "other-agent");
			await mkdir(callerCwd);
			await mkdir(callerAgent);
			await mkdir(otherCwd);
			await mkdir(otherAgent);
			const ownRule = path.join(callerAgent, "own.md");
			const foreignAgentRule = path.join(otherAgent, "secret.md");
			const otherSessionOnly = path.join(otherCwd, "only-there.md");
			const foreignMemory = path.join(memoryRootFor(otherAgent, otherCwd), "memory_summary.md");
			await writeFile(ownRule, "own-rule");
			await writeFile(foreignAgentRule, "other-agent-rule");
			await writeFile(otherSessionOnly, "other-session-only");
			await mkdir(path.dirname(foreignMemory), { recursive: true });
			await writeFile(foreignMemory, "other-memory");
			const router = createInternalRouter({
				"rule://own": { sourcePath: ownRule },
				"rule://secret": { sourcePath: foreignAgentRule },
				"rule://only-there": { sourcePath: otherSessionOnly },
				"memory://root/memory_summary.md": { sourcePath: foreignMemory },
			});
			const options = {
				skills: [] as Skill[],
				internalRouter: router,
				sessionCwd: callerCwd,
				sessionAgentDir: callerAgent,
			};
			await expectExpandsToSource("cat rule://own", options, ownRule);
			for (const url of ["rule://secret", "rule://only-there"]) {
				let message = "";
				try {
					await expandInternalUrls(`cat ${url}`, options);
				} catch (error) {
					message = error instanceof Error ? error.message : String(error);
				}
				expect(message).toContain("outside this session");
				expect(message).not.toContain(path.basename(otherCwd));
				expect(message).not.toContain(path.basename(otherAgent));
				expect(message).not.toContain(path.basename(otherSessionOnly));
			}
			await expect(expandInternalUrls("cat memory://root/memory_summary.md", options)).rejects.toThrow(
				/memory:\/\/ URLs cannot be expanded/,
			);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses a rule URL quoted inside a larger argument instead of splicing a canonical path",
		async () => {
			const repo = await mkdtemp(path.join(tmpdir(), "bash-rule-quote-"));
			try {
				await execFileAsync("git", ["init", "-q", repo]);
				const dangerous = path.join(repo, "$(touch pwned).md");
				await writeFile(dangerous, "dangerous-rule");
				const alias = path.join(repo, "alias.md");
				await symlink(dangerous, alias);
				const benign = path.join(repo, "deploy.md");
				await writeFile(benign, "benign-rule");
				const router = createInternalRouter({
					"rule://alias": { sourcePath: alias },
					"rule://deploy": { sourcePath: benign },
				});
				const options = {
					skills: [] as Skill[],
					internalRouter: router,
					sessionCwd: repo,
					sessionAgentDir: path.join(repo, "agent"),
				};
				// An unquoted embedded URL keeps working: the replacement starts its own
				// shell word segment.
				const expanded = await expandInternalUrls("grep --file=rule://deploy /dev/null", options);
				expect(expanded).toContain(shellEscape(await realpath(benign)));
				// Inside an argument the caller already quoted, the same replacement would
				// end that quote early, so it is refused before expansion. A leading `$`
				// would also reinterpret the replacement's quoting.
				for (const command of [
					"grep '--file=rule://alias' /dev/null",
					'grep "--file=rule://alias" /dev/null',
					"grep $'x\\' rule://alias' /dev/null",
					"cat $'rule://alias'",
					'cat $"rule://alias"',
					"cat $rule://alias",
					"cat \\'rule://alias'",
					'printf "%s\\n" "$(cat "prefix rule://alias")"',
					"cat <<EOF\nrule://alias\nEOF",
					'echo ok # "\ncat "prefix rule://alias"',
					"printf '%s\\n' $[ rule://alias ]",
					"(( rule://alias ))",
					"let rule://alias",
					"echo $" + "{x:-rule://alias}",
					"printf '%s\\n' $" + "{a[rule://alias]}",
					"a[0+'rule://alias'+0]=x",
					"a['rule://alias']=x",
				]) {
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/standalone shell argument/);
				}
				const realBenign = await realpath(benign);
				for (const command of ["cat 'rule://deploy'", 'cat "rule://deploy"']) {
					expect(await expandInternalUrls(command, options)).toContain(shellEscape(realBenign));
				}
			} finally {
				await rm(repo, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses a rule whose canonical path carries shell expansion syntax",
		async () => {
			const repo = await mkdtemp(path.join(tmpdir(), "bash-rule-path-syntax-"));
			try {
				await execFileAsync("git", ["init", "-q", repo]);
				const dangerous = path.join(repo, "$(touch pwned).md");
				await writeFile(dangerous, "dangerous-rule");
				const semicolon = path.join(repo, "x; touch pwned;#.md");
				await writeFile(semicolon, "semicolon-rule");
				const alias = path.join(repo, "alias.md");
				await symlink(dangerous, alias);
				const benign = path.join(repo, "deploy.md");
				await writeFile(benign, "benign-rule");
				const router = createInternalRouter({
					"rule://alias": { sourcePath: alias },
					"rule://semicolon": { sourcePath: semicolon },
					"rule://deploy": { sourcePath: benign },
				});
				const options = {
					skills: [] as Skill[],
					internalRouter: router,
					sessionCwd: repo,
					sessionAgentDir: path.join(repo, "agent"),
				};
				for (const command of [
					"cat rule://alias",
					'l""et rule://alias',
					"\\let rule://alias",
					"eval rule://semicolon",
				]) {
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/shell syntax/);
				}
				expect(await expandInternalUrls("cat rule://deploy", options)).toContain(
					shellEscape(await realpath(benign)),
				);
				await expect(Bun.file(path.join(repo, "pwned")).exists()).resolves.toBe(false);
			} finally {
				await rm(repo, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "win32")(
		"expands an in-root rule whose canonical path carries Windows separators",
		async () => {
			const repo = await mkdtemp(path.join(tmpdir(), "bash-rule-win-path-"));
			try {
				const sourcePath = path.join(repo, ".agent", "rules", "deploy.md");
				await mkdir(path.dirname(sourcePath), { recursive: true });
				await writeFile(sourcePath, "windows-rule");
				const router = createInternalRouter({ "rule://deploy": { sourcePath } });
				const expanded = await expandInternalUrls("cat rule://deploy", {
					skills: [],
					internalRouter: router,
					sessionCwd: repo,
					sessionAgentDir: path.join(repo, "agent"),
				});
				// The resolved path is drive-qualified and backslash-separated on
				// Windows; the shell reads the forward-slash spelling of the same file.
				const real = await realpath(sourcePath);
				expect(real).toContain("\\");
				expect(expanded).toBe(`cat '${real.replaceAll("\\", "/")}'`);
				// The emitted spelling has to name the same file, not merely look right.
				const emitted = expanded.slice("cat '".length, -1);
				expect(await Bun.file(emitted).text()).toBe("windows-rule");
				// And the real tool has to reach it through the shell it actually starts.
				setActiveRules([
					{
						name: "deploy",
						path: sourcePath,
						content: "windows-rule",
						_source: { provider: "test", providerName: "test", path: sourcePath, level: "user" },
					},
				]);
				const tool = createAgentDirBashTool(repo, path.join(repo, "agent"), path.join(repo, "settings-agent"));
				const result = await tool.execute("call-win-path", { command: "cat rule://deploy" });
				expect(textOf(result)).toContain("windows-rule");
			} finally {
				resetActiveRulesForTests();
				await disposeAllShellSessions();
				await rm(repo, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform !== "win32")(
		"refuses a rule in a case-variant sibling directory when the volume is case-sensitive",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-case-"));
			try {
				const callerCwd = path.join(parent, "Repo");
				const variantCwd = path.join(parent, "repo");
				const agentDir = path.join(parent, "agent");
				await mkdir(callerCwd);
				await mkdir(agentDir);
				try {
					await mkdir(variantCwd);
				} catch (error) {
					// A case-insensitive directory folds the two names onto one; the
					// containment question only exists where they stay distinct.
					if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
					throw error;
				}
				if ((await realpath(callerCwd)) === (await realpath(variantCwd))) return;
				const sourcePath = path.join(variantCwd, "secret.md");
				await writeFile(sourcePath, "foreign-rule");
				const router = createInternalRouter({ "rule://secret": { sourcePath } });
				await expect(
					expandInternalUrls("cat rule://secret", {
						skills: [],
						internalRouter: router,
						sessionCwd: callerCwd,
						sessionAgentDir: agentDir,
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"does not leak a foreign session path when its rule link cannot be resolved",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-foreign-loop-"));
			try {
				const callerCwd = path.join(parent, "caller-project");
				const callerAgent = path.join(parent, "caller-agent");
				const otherAgent = path.join(parent, "other-agent");
				await mkdir(callerCwd);
				await mkdir(callerAgent);
				await mkdir(otherAgent);
				const loop = path.join(otherAgent, "loop.md");
				await symlink(loop, loop);
				const router = createInternalRouter({ "rule://loop": { sourcePath: loop } });
				let message = "";
				try {
					await expandInternalUrls("cat rule://loop", {
						skills: [],
						internalRouter: router,
						sessionCwd: callerCwd,
						sessionAgentDir: callerAgent,
					});
				} catch (error) {
					message = error instanceof Error ? error.message : String(error);
				}
				expect(message).toContain("outside this session");
				expect(message).not.toContain(path.basename(otherAgent));
				expect(message).not.toContain(loop);
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it("refuses a rule file that only shares a directory prefix", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-prefix-"));
		try {
			const cwd = path.join(parent, "proj");
			const sibling = path.join(parent, "proj-extra");
			await mkdir(cwd);
			await mkdir(sibling);
			const sourcePath = path.join(sibling, "deploy.md");
			await writeFile(sourcePath, "prefix");
			const router = createInternalRouter({ "rule://deploy": { sourcePath } });
			await expect(
				expandInternalUrls("cat rule://deploy", {
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
					sessionAgentDir: path.join(cwd, "agent"),
				}),
			).rejects.toThrow(/outside this session/);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("still allows a rule file in a session directory that ends with a space", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-space-ok-"));
		try {
			const cwd = path.join(parent, "proj ");
			const agentDir = path.join(parent, "agent");
			const rulePath = path.join(cwd, "own.md");
			await mkdir(cwd);
			await writeFile(rulePath, "own-rule");
			const router = createInternalRouter({ "rule://own": { sourcePath: rulePath } });
			const options = { skills: [], internalRouter: router, sessionCwd: cwd, sessionAgentDir: agentDir };
			await expectExpandsToSource("cat rule://own", options, rulePath);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses a rule file in the directory named by trimming the session directory", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-space-no-"));
		try {
			const cwd = path.join(parent, "proj ");
			const trimmed = cwd.trim();
			const agentDir = path.join(parent, "agent");
			const rulePath = path.join(trimmed, "secret.md");
			await mkdir(cwd);
			await mkdir(trimmed);
			await writeFile(rulePath, "foreign-rule");
			const router = createInternalRouter({ "rule://secret": { sourcePath: rulePath } });
			const options = { skills: [], internalRouter: router, sessionCwd: cwd, sessionAgentDir: agentDir };
			await expect(expandInternalUrls("cat rule://secret", options)).rejects.toThrow(/outside this session/);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses a rule symlink that leaves the session",
		async () => {
			const cwd = await mkdtemp(path.join(tmpdir(), "bash-link-in-"));
			const outside = await mkdtemp(path.join(tmpdir(), "bash-link-out-"));
			try {
				const secret = path.join(outside, "secret.md");
				const link = path.join(cwd, "deploy.md");
				await writeFile(secret, "secret");
				await symlink(secret, link);
				const router = createInternalRouter({ "rule://deploy": { sourcePath: link } });
				await expect(
					expandInternalUrls("cat rule://deploy", {
						skills: [],
						internalRouter: router,
						sessionCwd: cwd,
						sessionAgentDir: path.join(cwd, "agent"),
					}),
				).rejects.toThrow(/outside this session/);
			} finally {
				await rm(cwd, { recursive: true, force: true });
				await rm(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"expands an ancestor rule when the trusted home is reached through a symlink",
		async () => {
			const physical = await mkdtemp(path.join(tmpdir(), "bash-home-real-"));
			const holder = await mkdtemp(path.join(tmpdir(), "bash-home-link-"));
			const linkedHome = path.join(holder, "home");
			await symlink(physical, linkedHome);
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(linkedHome);
			try {
				const project = path.join(physical, "project");
				const rule = path.join(project, ".agent", "rules", "check.md");
				await mkdir(path.dirname(rule), { recursive: true });
				await writeFile(rule, "symlinked-home-rule");
				const physicalCwd = path.join(project, "subdir");
				await mkdir(physicalCwd);
				const router = createInternalRouter({ "rule://check": { sourcePath: rule } });
				const options = {
					skills: [] as Skill[],
					internalRouter: router,
					sessionAgentDir: path.join(physical, "agent"),
				};
				await expectExpandsToSource("cat rule://check", { ...options, sessionCwd: physicalCwd }, rule);
				const lexicalCwd = path.join(linkedHome, "project", "subdir");
				await expectExpandsToSource("cat rule://check", { ...options, sessionCwd: lexicalCwd }, rule);
			} finally {
				spy.mockRestore();
				await rm(holder, { recursive: true, force: true });
				await rm(physical, { recursive: true, force: true });
			}
		},
	);

	it("refuses bash expansion of a rule URL when the session directory is omitted", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-omit-"));
		try {
			const sourcePath = path.join(cwd, "deploy.md");
			await writeFile(sourcePath, "own");
			const router = createInternalRouter({ "rule://deploy": { sourcePath } });
			await expect(expandInternalUrls("cat rule://deploy", { skills: [], internalRouter: router })).rejects.toThrow(
				/without a session directory/,
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("hides foreign rule names when a bash rule URL cannot be resolved", async () => {
		const cwd = await mkdtemp(path.join(tmpdir(), "bash-names-"));
		try {
			const router = {
				canHandle: () => true,
				resolve: async () => {
					throw new Error("Unknown rule: missing\nAvailable: private-deploy\nprivate-deploy\ncontinued-fragment");
				},
			};
			let message = "";
			try {
				await expandInternalUrls("cat rule://missing", {
					skills: [],
					internalRouter: router,
					sessionCwd: cwd,
				});
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain("Unknown rule: missing");
			expect(message).not.toContain("Available:");
			expect(message).not.toContain("private-deploy");
			expect(message).not.toContain("continued-fragment");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("property: rule files beside the session directory are not expanded", async () => {
		const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
		await fc.assert(
			fc.asyncProperty(segment, async name => {
				const parent = await mkdtemp(path.join(tmpdir(), "bash-beside-"));
				try {
					const cwd = path.join(parent, "proj");
					const beside = path.join(parent, `other-${name}`);
					await mkdir(cwd);
					await mkdir(beside);
					const sourcePath = path.join(beside, "rule.md");
					await writeFile(sourcePath, "beside");
					const router = createInternalRouter({ "rule://beside": { sourcePath } });
					await expect(
						expandInternalUrls("cat rule://beside", {
							skills: [],
							internalRouter: router,
							sessionCwd: cwd,
							sessionAgentDir: path.join(cwd, "agent"),
						}),
					).rejects.toThrow(/outside this session/);
				} finally {
					await rm(parent, { recursive: true, force: true });
				}
			}),
			{ seed: PROPERTY_SEED, numRuns: 64 },
		);
	});
});

/**
 * A Windows rule path reached this guard with backslashes and was refused, so
 * every approved `rule://` expansion failed on Windows. A backslash is a
 * separator there and an escape in the shell, so the guard has to translate
 * rather than refuse, and still refuse when a backslash can be an escape.
 */
describe("refuseShellBearingRulePath", () => {
	it("expresses a Windows drive path in the separator form the shell reads", () => {
		expect(refuseShellBearingRulePath("C:\\Users\\me\\work\\repo\\.agent\\rules\\deploy.md")).toBe(
			"C:/Users/me/work/repo/.agent/rules/deploy.md",
		);
		expect(refuseShellBearingRulePath("d:\\rules\\deploy.md")).toBe("d:/rules/deploy.md");
	});

	it("keeps the POSIX path it is given", () => {
		expect(refuseShellBearingRulePath("/home/me/work/repo/.agents/rules/deploy.md")).toBe(
			"/home/me/work/repo/.agents/rules/deploy.md",
		);
	});

	it("still refuses a backslash that the shell would read as an escape", () => {
		// Not Windows-shaped, so a backslash is a literal name character that an
		// unquoted or doubly-quoted context would consume as an escape.
		expect(() => refuseShellBearingRulePath("/home/me/rules/odd\\name.md")).toThrow(/shell syntax/);
		// A UNC path has no forward-slash spelling every Windows shell accepts.
		expect(() => refuseShellBearingRulePath("\\\\server\\share\\rules\\deploy.md")).toThrow(/shell syntax/);
	});

	it("still refuses shell syntax that survives separator translation", () => {
		for (const resolvedPath of [
			"C:\\repo\\$(touch pwned)\\rule.md",
			"C:\\repo\\x; touch pwned;#\\rule.md",
			"C:\\repo\\`whoami`\\rule.md",
			"C:\\repo\\a&b\\rule.md",
			"C:\\repo\\a|b\\rule.md",
			"C:\\repo\\a<b\\rule.md",
			"C:\\repo\\a>b\\rule.md",
			"C:\\repo\\a(b)\\rule.md",
			"C:\\repo\\a'b\\rule.md",
			'C:\\repo\\a"b\\rule.md',
			"C:\\repo\\a\nb\\rule.md",
			"C:\\repo\\a\rb\\rule.md",
		]) {
			expect(() => refuseShellBearingRulePath(resolvedPath)).toThrow(/shell syntax/);
		}
	});
});

/**
 * The platform branch a POSIX host cannot reach. `path.win32.relative` folds
 * case, so it reports a case-variant spelling of the root as the root itself;
 * this comparison is what keeps a case-variant sibling directory out.
 */
describe("windowsPathIsInside", () => {
	it("accepts the root and its descendants", () => {
		expect(windowsPathIsInside("C:\\work\\Repo", "C:\\work\\Repo")).toBe(true);
		expect(windowsPathIsInside("C:\\work\\Repo", "C:\\work\\Repo\\.agent\\rules\\x.md")).toBe(true);
		expect(windowsPathIsInside("C:\\", "C:\\work\\x")).toBe(true);
	});

	it("rejects a case-variant spelling of the root or of a parent", () => {
		// `path.win32.relative` answers "" for all three of these.
		expect(windowsPathIsInside("C:\\work\\Repo", "C:\\work\\repo")).toBe(false);
		expect(windowsPathIsInside("C:\\work\\Repo", "C:\\work\\repo\\rule.md")).toBe(false);
		expect(windowsPathIsInside("C:\\work\\Repo", "c:\\work\\Repo\\rule.md")).toBe(false);
	});

	it("rejects a path outside the root", () => {
		expect(windowsPathIsInside("C:\\work\\Repo", "C:\\work\\Repo2\\rule.md")).toBe(false);
		expect(windowsPathIsInside("C:\\work\\Repo", "D:\\work\\Repo\\rule.md")).toBe(false);
	});
});

/**
 * A data value cannot carry the shell spelling of a Windows path: a quoted value
 * has no shell escaping, and a raw `\` would break it.
 */
describe("windowsDataValueSpelling", () => {
	it("uses the separator that needs no escaping", () => {
		expect(windowsDataValueSpelling("C:\\repo\\.agent\\rules\\x.md")).toBe("C:/repo/.agent/rules/x.md");
		expect(windowsDataValueSpelling("c:/repo/x.md")).toBe("c:/repo/x.md");
	});

	it("leaves a POSIX and a UNC path alone", () => {
		expect(windowsDataValueSpelling("/repo/.agent/rules/x.md")).toBe("/repo/.agent/rules/x.md");
		expect(windowsDataValueSpelling("\\\\server\\share\\x.md")).toBe("\\\\server\\share\\x.md");
	});
});

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(part => part.type === "text")?.text ?? "";
}

function createAgentDirBashTool(
	cwd: string,
	requestedAgentDir: string,
	settingsAgentDir: string,
	readOnlyPrefixes?: readonly string[],
): BashTool {
	const session = {
		cwd,
		getSessionFile: () => null,
		getSessionId: () => "bash-agent-dir-scope",
		getSessionAgentDir: () => requestedAgentDir,
		bashRestrictionProfile: readOnlyPrefixes ? ("read-only" as const) : undefined,
		bashAllowedPrefixes: readOnlyPrefixes ? [...readOnlyPrefixes] : undefined,
		skills: [],
		// A production session hands the bash tool its own rule snapshot; the
		// process-global registry is no longer the bash lookup source.
		rules: getActiveRules(),
		settings: {
			has(key: string) {
				return this.get(key) !== undefined;
			},
			get(key: string) {
				if (key === "bashInterceptor.enabled") return false;
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				if (key === "bash.stripTrailingHeadTail") return false;
				return undefined;
			},
			getBashInterceptorRules() {
				return [];
			},
			getAgentDir: () => settingsAgentDir,
			...stubBashExecutorSettings,
		},
	} as unknown as ToolSession;
	return new BashTool(session);
}

describe("bash session agent directory", () => {
	afterEach(async () => {
		resetActiveRulesForTests();
		await disposeAllShellSessions();
	});

	it.skipIf(process.platform === "win32")(
		"refuses a settings agent directory rule and accepts the requested agent directory in bash command, env, and cwd",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-agent-dir-"));
			try {
				const project = path.join(parent, "project");
				const settingsAgentDir = path.join(parent, "agent-a");
				const requestedAgentDir = path.join(parent, "agent-b");
				await mkdir(project);
				await mkdir(settingsAgentDir);
				await mkdir(requestedAgentDir);
				const requestedReal = await realpath(requestedAgentDir);
				const ruleSource = (filePath: string) => ({
					provider: "test",
					providerName: "test",
					path: filePath,
					level: "user" as const,
				});
				setActiveRules([
					{
						name: "profile-a",
						path: settingsAgentDir,
						content: "settings-profile",
						_source: ruleSource(settingsAgentDir),
					},
					{
						name: "profile-b",
						path: requestedAgentDir,
						content: "requested-profile",
						_source: ruleSource(requestedAgentDir),
					},
				]);
				const tool = createAgentDirBashTool(project, requestedAgentDir, settingsAgentDir);
				await expect(tool.execute("call-command-a", { command: "printf '%s' rule://profile-a" })).rejects.toThrow(
					/outside this session/,
				);
				await expect(
					tool.execute("call-env-a", { command: "printf '%s' \"$FOO\"", env: { FOO: "rule://profile-a" } }),
				).rejects.toThrow(/outside this session/);
				await expect(tool.execute("call-cwd-a", { command: "pwd -P", cwd: "rule://profile-a" })).rejects.toThrow(
					/outside this session/,
				);
				const commandResult = await tool.execute("call-command-b", { command: "printf '%s' rule://profile-b" });
				expect(textOf(commandResult)).toContain(requestedReal);
				const envResult = await tool.execute("call-env-b", {
					command: "printf '%s' \"$FOO\"",
					env: { FOO: "rule://profile-b" },
				});
				expect(textOf(envResult)).toContain(requestedReal);
				const cwdResult = await tool.execute("call-cwd-b", { command: "pwd -P", cwd: "rule://profile-b" });
				expect(textOf(cwdResult)).toContain(requestedReal);
			} finally {
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects memory:// in bash command, env, and cwd for two projects that share a folded memory root",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-tool-mem-"));
			try {
				const agentDir = path.join(parent, "agent");
				const firstCwd = path.join(parent, "work", "acme-api", "server");
				const secondCwd = path.join(parent, "work", "acme", "api-server");
				const sharedRoot = memoryRootFor(agentDir, firstCwd);
				expect(memoryRootFor(agentDir, secondCwd)).toBe(sharedRoot);
				await mkdir(sharedRoot, { recursive: true });
				await writeFile(path.join(sharedRoot, "memory_summary.md"), "first-project-memory");
				for (const cwd of [firstCwd, secondCwd]) {
					await mkdir(cwd, { recursive: true });
					const tool = createAgentDirBashTool(cwd, agentDir, path.join(parent, "settings-agent"));
					await expect(
						tool.execute("call-mem-command", { command: "cat memory://root/memory_summary.md" }),
					).rejects.toThrow(/memory:\/\/ URLs cannot be expanded/);
					await expect(
						tool.execute("call-mem-env", { command: "printf '%s' \"$FOO\"", env: { FOO: "memory://root" } }),
					).rejects.toThrow(/memory:\/\/ URLs cannot be expanded/);
					await expect(tool.execute("call-mem-cwd", { command: "pwd", cwd: "memory://root" })).rejects.toThrow(
						/memory:\/\/ URLs cannot be expanded/,
					);
				}
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"expands a rule URL inside a multiline env value while refusing a foreign session rule there",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-env-multiline-"));
			try {
				const project = path.join(parent, "project");
				const agentDir = path.join(parent, "agent");
				const foreign = path.join(parent, "foreign");
				await mkdir(project);
				await mkdir(agentDir);
				await mkdir(foreign);
				const ownRule = path.join(project, "own.md");
				const foreignRule = path.join(foreign, "foreign.md");
				await writeFile(ownRule, "own-rule");
				await writeFile(foreignRule, "foreign-rule");
				const ruleSource = (filePath: string) => ({
					provider: "test",
					providerName: "test",
					path: filePath,
					level: "user" as const,
				});
				setActiveRules([
					{ name: "own", path: ownRule, content: "own-rule", _source: ruleSource(ownRule) },
					{ name: "foreign", path: foreignRule, content: "foreign-rule", _source: ruleSource(foreignRule) },
				]);
				const tool = createAgentDirBashTool(project, agentDir, path.join(parent, "settings-agent"));
				// Env values are data: the prompt tells the model to hand multiline and
				// untrusted content to the tool through them, so a rule URL there is
				// expanded like any other value instead of being read as shell text.
				const multiline = (url: string) => `line one\n${url}\nline three`;
				const ownResult = await tool.execute("call-env-multiline-own", {
					command: 'printf "%s" "$PAYLOAD"',
					env: { PAYLOAD: multiline("rule://own") },
				});
				expect(textOf(ownResult)).toContain(await realpath(ownRule));
				// A structured value keeps the delimiters it was written with, so the
				// expanded value is still the JSON the caller built.
				const ownReal = await realpath(ownRule);
				const structuredResult = await tool.execute("call-env-json", {
					command: 'printf "%s" "$PAYLOAD"',
					env: { PAYLOAD: '{"rule":"rule://own"}' },
				});
				expect(textOf(structuredResult)).toBe(`{"rule":"${ownReal}"}`);
				// The same position still refuses a rule that is not this session's.
				await expect(
					tool.execute("call-env-multiline-foreign", {
						command: 'printf "%s" "$PAYLOAD"',
						env: { PAYLOAD: multiline("rule://foreign") },
					}),
				).rejects.toThrow(/outside this session/);
				// Command text keeps the shell-context guard that env values do not need.
				await expect(
					tool.execute("call-command-heredoc", { command: "cat <<EOF\nrule://own\nEOF" }),
				).rejects.toThrow(/standalone shell argument/);
			} finally {
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"expands an env value only when the resolved rule path needs no escaping",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-env-data-"));
			try {
				const project = path.join(parent, "project");
				const agentDir = path.join(parent, "agent");
				await mkdir(project);
				await mkdir(agentDir);
				// A tab is whitespace a shell can split on and a control character is
				// one the env channel cannot know how to spell.
				const plainRule = path.join(project, "plain.md");
				const tabRule = path.join(project, "tabbed\tname.md");
				const controlRule = path.join(project, "ctrl\u0001.md");
				await writeFile(plainRule, "plain-rule");
				await writeFile(tabRule, "tabbed-rule");
				await writeFile(controlRule, "control-rule");
				const ruleSource = (filePath: string) => ({
					provider: "test",
					providerName: "test",
					path: filePath,
					level: "user" as const,
				});
				setActiveRules([
					{ name: "plain", path: plainRule, content: "plain", _source: ruleSource(plainRule) },
					{ name: "tabbed", path: tabRule, content: "tabbed", _source: ruleSource(tabRule) },
					{ name: "ctrl", path: controlRule, content: "control", _source: ruleSource(controlRule) },
				]);
				const tool = createAgentDirBashTool(project, agentDir, path.join(parent, "settings-agent"));
				const run = (id: string, payload: string) =>
					tool.execute(id, { command: 'printf "%s" "$PAYLOAD"', env: { PAYLOAD: payload } });
				const plainReal = await realpath(plainRule);

				// Embedded in a value, the URL may only be replaced by a path that needs
				// no escaping, whatever format the caller wrote.
				for (const [id, payload] of [
					["json", '{"rule":"rule://tabbed"}'],
					["quoted", '"prefix rule://tabbed"'],
					["word-adjacent", 'x"prefix rule://tabbed"'],
					["escaped-quote-after", '{"message":"prefix rule://tabbed suffix","note":"a \\"quote"}'],
					["yaml-single-quoted", "key: 'prefix rule://tabbed suffix'"],
					["multiline", "before\nrule://tabbed\nafter"],
				] as const) {
					await expect(run(`call-env-${id}`, payload)).rejects.toThrow(/whitespace.*env value/);
				}
				await expect(
					run("call-env-yaml-control", '# \'tis a comment\r\nfile: "prefix rule://ctrl suffix"'),
				).rejects.toThrow(/cannot carry/);

				// A plain path is spliced into every one of those shapes.
				for (const [id, payload] of [
					["json", '{"rule":"rule://plain"}'],
					["multiline", "before\nrule://plain\nafter"],
					["prose", "it's rule://plain but we're ready"],
					["possessive", "owners' rule://plain and reviewers' notes"],
					["decomposed", "cafe\u0301's rule://plain and owners' notes"],
					["astral", "\u{1d736}' rule://plain and \u{1d737}' notes"],
					["elision", "'Twas rule://plain and the owners' choice"],
					["yaml-single-quoted", "key: 'prefix rule://plain suffix'"],
				] as const) {
					const result = await run(`call-env-${id}-plain`, payload);
					expect(textOf(result)).toContain(plainReal);
				}

				// The caller's own delimiters survive, so structured values stay parsed.
				const structured = await run("call-env-structured", '{"rule":"rule://plain"}');
				expect(textOf(structured)).toBe(`{"rule":"${plainReal}"}`);

				// A value that is only the URL is still unquoted shell data when the
				// caller expands it, so whitespace-bearing paths are refused there too.
				await expect(run("call-env-bare-tab", "rule://tabbed")).rejects.toThrow(/whitespace.*env value/);
				await expect(run("call-env-whole-quoted-tab", '"rule://tabbed"')).rejects.toThrow(/whitespace.*env value/);

				// An escaped quote is data around the URL, not a delimiter, so the escaped
				// opener keeps its backslash and only the URL is replaced.
				const escapedOpener = await run("call-env-escaped-opener", '{"m":"prefix \\"rule://plain"}');
				expect(textOf(escapedOpener)).toContain(plainReal);
				expect(textOf(escapedOpener)).toContain('\\"');
				// A genuine ambiguity: a backslash before the scheme itself.
				await expect(run("call-env-escaped", '{"message":"prefix \\rule://tabbed"}')).rejects.toThrow(
					/may read as an escape/,
				);
				await expect(run("call-env-yaml-literal", "note: |\n  Rule marker: \\rule://tabbed")).rejects.toThrow(
					/may read as an escape/,
				);
			} finally {
				resetActiveRulesForTests();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !canWriteUnderHome)(
		"expands an ancestor project rule through bash command execution in a non-Git session",
		async () => {
			await withGrantedHomeRoot(async root => {
				const project = path.join(root, "work", "project");
				const cwd = path.join(project, "subdir");
				const rulePath = path.join(project, ".agent", "rules", "check.md");
				const agentDir = path.join(root, "agent");
				await mkdir(path.dirname(rulePath), { recursive: true });
				await mkdir(cwd);
				await mkdir(agentDir);
				await writeFile(rulePath, "ancestor-rule");
				setActiveRules([
					{
						name: "check",
						path: rulePath,
						content: "ancestor-rule",
						_source: {
							provider: "test",
							providerName: "test",
							path: rulePath,
							level: "project",
						},
					},
				]);
				try {
					const tool = createAgentDirBashTool(cwd, agentDir, path.join(root, "settings-agent"));
					const ruleReal = await realpath(rulePath);
					const result = await tool.execute("call-ancestor", { command: "printf '%s' rule://check" });
					expect(textOf(result)).toContain(ruleReal);
					const envResult = await tool.execute("call-ancestor-env", {
						command: "printf '%s' \"$FOO\"",
						env: { FOO: "rule://check" },
					});
					expect(textOf(envResult)).toContain(ruleReal);
					await expect(
						tool.execute("call-ancestor-cwd", { command: "pwd -P", cwd: "rule://check" }),
					).rejects.toThrow(/not a directory/);
				} finally {
					resetActiveRulesForTests();
				}
			});
		},
	);

	it.skipIf(process.platform === "win32")(
		"expands an active user rule under .agents/rules in bash command and env",
		async () => {
			const trusted = await mkdtemp(path.join(tmpdir(), "bash-user-cat-"));
			const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
			try {
				const repo = path.join(trusted, "work", "repo");
				const cwd = path.join(repo, "subdir");
				const rulePath = path.join(trusted, ".agents", "rules", "name.md");
				const agentDir = path.join(trusted, "agent");
				await mkdir(path.dirname(rulePath), { recursive: true });
				await mkdir(cwd, { recursive: true });
				await mkdir(agentDir);
				await writeFile(rulePath, "active-user-rule");
				await execFileAsync("git", ["init", "-q", repo]);
				setActiveRules([
					{
						name: "name",
						path: rulePath,
						content: "name",
						_source: {
							provider: "agents",
							providerName: "agents",
							path: rulePath,
							level: "user" as const,
						},
					},
				]);
				const tool = createAgentDirBashTool(cwd, agentDir, path.join(trusted, "settings-agent"));
				const commandResult = await tool.execute("call-user-rule", { command: "cat rule://name" });
				expect(textOf(commandResult)).toContain("active-user-rule");
				const envResult = await tool.execute("call-user-env", {
					command: 'cat "$FOO"',
					env: { FOO: "rule://name" },
				});
				expect(textOf(envResult)).toContain("active-user-rule");
			} finally {
				spy.mockRestore();
				resetActiveRulesForTests();
				await rm(trusted, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("rejects a Cursor user rule in bash command and env", async () => {
		const trusted = await mkdtemp(path.join(tmpdir(), "bash-cursor-rule-"));
		const spy = spyOn(utils, "getTrustedHomeDir").mockReturnValue(trusted);
		try {
			const repo = path.join(trusted, "work", "repo");
			const cwd = path.join(repo, "subdir");
			const cursorPath = path.join(trusted, ".cursor", "rules", "style.md");
			const agentDir = path.join(trusted, "agent");
			await mkdir(path.dirname(cursorPath), { recursive: true });
			await mkdir(cwd, { recursive: true });
			await mkdir(agentDir);
			await writeFile(cursorPath, "cursor-rule");
			await execFileAsync("git", ["init", "-q", repo]);
			setActiveRules([
				{
					name: "style",
					path: cursorPath,
					content: "style",
					_source: {
						provider: "cursor",
						providerName: "cursor",
						path: cursorPath,
						level: "user" as const,
					},
				},
			]);
			const tool = createAgentDirBashTool(cwd, agentDir, path.join(trusted, "settings-agent"));
			await expect(tool.execute("call-cursor", { command: "cat rule://style" })).rejects.toThrow(
				/outside this session/,
			);
			await expect(
				tool.execute("call-cursor-env", { command: 'cat "$FOO"', env: { FOO: "rule://style" } }),
			).rejects.toThrow(/outside this session/);
		} finally {
			spy.mockRestore();
			resetActiveRulesForTests();
			await rm(trusted, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses a quoted rule URL in read-only bash before the canonical path can reach the shell",
		async () => {
			const repo = await mkdtemp(path.join(tmpdir(), "bash-rule-readonly-"));
			try {
				await execFileAsync("git", ["init", "-q", repo]);
				const dangerous = path.join(repo, "$(touch pwned).md");
				await writeFile(dangerous, "dangerous-rule");
				const alias = path.join(repo, "alias.md");
				await symlink(dangerous, alias);
				setActiveRules([
					{
						name: "alias",
						path: alias,
						content: "dangerous-rule",
						_source: { provider: "test", providerName: "test", path: alias, level: "project" },
					},
				]);
				const tool = createAgentDirBashTool(repo, path.join(repo, "agent"), path.join(repo, "settings-agent"), [
					"grep",
				]);
				await expect(
					tool.execute("call-readonly-splice", { command: "grep --file=rule://alias /dev/null" }),
				).rejects.toThrow(/standalone shell argument/);
				await expect(Bun.file(path.join(repo, "pwned")).exists()).resolves.toBe(false);
			} finally {
				resetActiveRulesForTests();
				await rm(repo, { recursive: true, force: true });
			}
		},
	);
});

function ruleFor(name: string, rulePath: string, level: "project" | "user" = "project"): Rule {
	return {
		name,
		path: rulePath,
		content: name,
		_source: { provider: "test", providerName: "test", path: rulePath, level },
	};
}

/**
 * `eval` re-parses its argument list as command text, so a single-quoted
 * substitution protects a path from the shell that reads the command but not
 * from that second parse: a canonical path carrying a glob, brace, tilde, or
 * whitespace metacharacter can then select a matching sibling directory's file
 * outside the authorized root. `source`/`.` take an already-parsed filename
 * operand and are refused only as a conservative margin. The refusal is
 * value-located, so the same characters stay usable in a command the shell
 * parses once.
 */
describe("rule:// paths a second shell parse would expand", () => {
	it("refuses a metacharacter-bearing rule path through eval, source, and the dot builtin", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-reparse-"));
		try {
			// A space is portable across hosts; the pure-string test below covers
			// `*`, `?`, brackets, and braces for every platform.
			const authorized = path.join(parent, "proj name");
			const rulePath = path.join(authorized, ".agent", "rules", "deploy.md");
			const cwd = authorized;
			await mkdir(path.dirname(rulePath), { recursive: true });
			await writeFile(rulePath, "deploy-rule");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: rulePath } }),
				sessionCwd: cwd,
			};
			for (const command of ["eval cat rule://deploy", "source rule://deploy", ". rule://deploy"]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/re-read the substituted text/);
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses every metacharacter a second parse expands, and only in that context", () => {
		for (const name of ["*", "?", "[", "]", "{", "}", "~", " "]) {
			const resolved = `/work/proj${name}/.agent/rules/deploy.md`;
			expect(() => refuseShellBearingRulePath(resolved, true)).toThrow(/re-read the substituted text/);
			expect(() => refuseShellBearingRulePath(resolved, true)).toThrow(/read <rule-url>/);
			// A command parsed once keeps them literal, so a legitimate project
			// directory spelling must keep working there.
			expect(refuseShellBearingRulePath(resolved)).toBe(resolved);
		}
	});

	it("keeps a rule under an authorized root containing glob characters expandable", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-glob-root-"));
		try {
			// POSIX filenames may legitimately contain `[` and `{`. Widening the
			// unconditional refusal set would make this authorized rule unusable.
			const authorized = path.join(parent, "proj[1]{x}");
			const rulePath = path.join(authorized, ".agent", "rules", "plain.md");
			const cwd = authorized;
			await mkdir(path.dirname(rulePath), { recursive: true });
			await writeFile(rulePath, "plain-rule");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://plain": { sourcePath: rulePath } }),
				sessionCwd: cwd,
			};
			await expectExpandsToSource("cat rule://plain", options, rulePath);
			for (const command of [
				"while sh -c cat\\ rule://plain ; do break; done",
				"until ! sh -c cat\\ rule://plain ; do break; done",
				"if false; then :; elif bash -c cat\\ rule://plain ; then :; fi",
				"{ sh -c cat\\ rule://plain ; }",
				"time sh -c cat\\ rule://plain",
			]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/-c script word/);
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("keeps a normal rule path expandable through the same re-parsing builtins", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-reparse-ok-"));
		try {
			const authorized = path.join(parent, "project");
			const rulePath = path.join(authorized, ".agent", "rules", "plain.md");
			const cwd = authorized;
			await mkdir(path.dirname(rulePath), { recursive: true });
			await writeFile(rulePath, "plain-rule");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://plain": { sourcePath: rulePath } }),
				sessionCwd: cwd,
			};
			const expected = shellEscape(await realpath(rulePath));
			for (const command of ["eval cat rule://plain", "source rule://plain", ". rule://plain"]) {
				await expect(expandInternalUrls(command, options)).resolves.toContain(expected);
			}
			// The refusal needs both clauses: the builtin match AND a metacharacter in
			// the path. Naming eval as data next to a benign path must stay usable.
			await expect(expandInternalUrls("printf '%s' eval; cat rule://plain", options)).resolves.toContain(expected);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"executes a normal rule path through eval, source, and the dot builtin",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-reparse-run-"));
			try {
				const cwd = path.join(parent, "repo");
				const rulePath = path.join(cwd, ".agent", "rules", "script.md");
				await mkdir(path.dirname(rulePath), { recursive: true });
				await writeFile(rulePath, "printf 'sourced-rule\\n'\n");
				setActiveRules([ruleFor("script", rulePath)]);
				const tool = createAgentDirBashTool(cwd, path.join(parent, "agent"), path.join(parent, "settings-agent"));
				for (const command of ["eval sh rule://script", "source rule://script", ". rule://script"]) {
					expect(textOf(await tool.execute(`call-${command}`, { command }))).toContain("sourced-rule");
				}
			} finally {
				resetActiveRulesForTests();
				await disposeAllShellSessions();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);
});

/**
 * A string this module emits can change meaning under a second parse. The
 * product keeps the cheap emission rule: the substituted operand is always
 * single-quoted. Refusal is context-specific: a `rule://` URL inside a shell's
 * `-c` script word is refused unconditionally, while `eval` re-parses the
 * substituted text and is refused only when the canonical path carries a
 * metacharacter a second parse expands; `source`/`.` are refused the same way
 * as a conservative policy margin even though they parse the file's contents.
 * Spawning a shell per expansion is too expensive for the hot path (a
 * `bash -n` spawn measures in milliseconds), so these tests are the remaining
 * defence: a new form in this list must fail CI rather than the product.
 */
describe("rule:// emitted command keeps its operand under a second parse", () => {
	const SPECIAL_ROOTS = ["proj[e]po", "proj{a,b}", "proj name", "proj~x"] as const;
	const SECOND_PARSE_COMMANDS = [
		"eval cat <url>",
		"eval>out cat <url>",
		"eval>x cat <url>",
		"command eval cat <url>",
		"builtin eval cat <url>",
		"source <url>",
		". <url>",
		"x=eval; $x cat <url>",
		"x='eval'; command $x cat <url>",
		"bash -c 'eval cat <url>'",
		"sh -c 'eval cat <url>'",
		"sh -c 'cat <url>'",
		'sh -c "cat "<url>',
		'bash -c "cat "<url>',
		'/bin/sh -c "cat "<url>',
		'dash -c "cat "<url>',
		'busybox sh -c "cat "<url>',
		'sh -ec "cat "<url>',
		"sh -c'cat '<url>",
		'bash -c"cat "<url>',
		"f(){ eval $1; }; f cat <url>",
		"cat <url> >out",
		"cat <> <url>",
	] as const;

	async function runShell(command: string, cwd: string): Promise<{ stdout: string; stderr: string; code: number }> {
		const subprocess = Bun.spawn(["bash", "-c", command], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(subprocess.stdout).text(),
			new Response(subprocess.stderr).text(),
			subprocess.exited,
		]);
		return { stdout, stderr, code };
	}

	async function writeFixture(
		parent: string,
		rootName: string,
	): Promise<{
		authorized: string;
		rulePath: string;
		canonical: string;
		sibling: string;
	}> {
		const authorized = path.join(parent, rootName);
		const rulePath = path.join(authorized, ".agent", "rules", "deploy.md");
		await mkdir(path.dirname(rulePath), { recursive: true });
		await writeFile(rulePath, "echo AUTHORIZED-RULE\n");
		// The glob/brace target a second parse would select. Its content is a
		// sentinel: observing it means the operand left the authorized root.
		const sibling = path.join(
			parent,
			rootName === "proj[e]po"
				? "projepo"
				: rootName === "proj{a,b}"
					? "proja"
					: rootName === "proj name"
						? "projname"
						: "projx",
		);
		const secret = path.join(sibling, ".agent", "rules", "deploy.md");
		await mkdir(path.dirname(secret), { recursive: true });
		await writeFile(secret, "echo SECRET-OUTSIDE\n");
		// Split-path decoys inside the run cwd: a whitespace re-parse reads these.
		await writeFile(path.join(authorized, "rules"), "echo DECOY-RULES\n");
		await writeFile(path.join(authorized, "deploy.md"), "echo DECOY-DEPLOY\n");
		return { authorized, rulePath, canonical: await realpath(rulePath), sibling };
	}

	it.skipIf(!symlinkSupported)("refuses a glob introduced by canonicalization in a rule env value", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-env-glob-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const cwd = path.join(parent, "current");
			await symlink(fixture.authorized, cwd);
			const sourcePath = path.join(cwd, ".agent", "rules", "deploy.md");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath } }),
				sessionCwd: cwd,
				sessionAgentDir: path.join(parent, "agent"),
			};
			await expect(expandInternalUrls("rule://deploy", { ...options, context: "data" })).rejects.toThrow(
				/glob metacharacter.*env value/,
			);
			expect(await expandInternalUrls("cat rule://deploy", options)).toBe(`cat '${fixture.canonical}'`);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(!symlinkSupported)("refuses braces in a canonical rule env path before Bash execution", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-env-braces-"));
		try {
			const fixture = await writeFixture(parent, "proj{a,b}");
			const cwd = path.join(parent, "current");
			await symlink(fixture.authorized, cwd);
			setActiveRules([ruleFor("deploy", path.join(cwd, ".agent", "rules", "deploy.md"))]);
			const tool = createAgentDirBashTool(cwd, path.join(parent, "agent"), path.join(parent, "settings-agent"));
			await expect(
				tool.execute("rule-env-braces", { command: 'eval printf "%s" "$RULE"', env: { RULE: "rule://deploy" } }),
			).rejects.toThrow(/brace.*env value/);
		} finally {
			resetActiveRulesForTests();
			await disposeAllShellSessions();
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(!symlinkSupported)("refuses whitespace in a canonical rule env path before Bash execution", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-env-whitespace-"));
		try {
			const fixture = await writeFixture(parent, "proj name");
			const cwd = path.join(parent, "current");
			await symlink(fixture.authorized, cwd);
			const sourcePath = path.join(cwd, ".agent", "rules", "deploy.md");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath } }),
				sessionCwd: cwd,
				sessionAgentDir: path.join(parent, "agent"),
			};
			for (const value of ["rule://deploy", '{"rule":"rule://deploy"}']) {
				await expect(expandInternalUrls(value, { ...options, context: "data" })).rejects.toThrow(
					/whitespace.*env value/,
				);
			}
			expect(await expandInternalUrls("cat rule://deploy", options)).toBe(`cat '${fixture.canonical}'`);
			setActiveRules([ruleFor("deploy", sourcePath)]);
			const tool = createAgentDirBashTool(cwd, path.join(parent, "agent"), path.join(parent, "settings-agent"));
			await expect(
				tool.execute("rule-env-whitespace", { command: "cat $RULE", env: { RULE: "rule://deploy" } }),
			).rejects.toThrow(/whitespace.*env value/);
		} finally {
			resetActiveRulesForTests();
			await disposeAllShellSessions();
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses rule URLs inside env-wrapped child shell scripts",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-env-shell-"));
			try {
				const fixture = await writeFixture(parent, "proj[e]po");
				const cwd = path.join(parent, "current");
				await symlink(fixture.authorized, cwd);
				const sourcePath = path.join(cwd, ".agent", "rules", "deploy.md");
				const options = {
					skills: [],
					internalRouter: createInternalRouter({ "rule://deploy": { sourcePath } }),
					sessionCwd: cwd,
					sessionAgentDir: path.join(parent, "agent"),
				};
				for (const command of [
					'env bash -c "cat "rule://deploy',
					'env bash -c "cat rule://deploy"',
					"env bash -c cat\\ rule://deploy",
					'env /bin/sh -c "cat "rule://deploy',
					'env bash -ec "cat "rule://deploy',
					'/usr/bin/env bash -c "cat "rule://deploy',
					'env -i bash -c "cat "rule://deploy',
					'env FOO=bar bash -c "cat "rule://deploy',
					'env -- bash -c "cat "rule://deploy',
					'env -u HOME bash -c "cat "rule://deploy',
					'env -S bash -c "cat "rule://deploy',
					"env --split-string='bash -c cat rule://deploy'",
					'command env bash -c "cat "rule://deploy',
				]) {
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/-c script word/);
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
				}
				for (const command of ["env FOO=bar cat rule://deploy", "env -i cat rule://deploy"]) {
					expect(await expandInternalUrls(command, options)).toContain(`'${fixture.canonical}'`);
				}
				setActiveRules([ruleFor("deploy", sourcePath)]);
				const tool = createAgentDirBashTool(cwd, path.join(parent, "agent"), path.join(parent, "settings-agent"));
				await expect(
					tool.execute("rule-env-shell", { command: 'env bash -c "cat "rule://deploy' }),
				).rejects.toThrow(/-c script word/);
			} finally {
				resetActiveRulesForTests();
				await disposeAllShellSessions();
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32" || !symlinkSupported)(
		"refuses rule URLs inside nice- and time-wrapped child shell scripts",
		async () => {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-modifier-shell-"));
			try {
				const fixture = await writeFixture(parent, "proj[e]po");
				const cwd = path.join(parent, "current");
				await symlink(fixture.authorized, cwd);
				const sourcePath = path.join(cwd, ".agent", "rules", "deploy.md");
				const options = {
					skills: [],
					internalRouter: createInternalRouter({ "rule://deploy": { sourcePath } }),
					sessionCwd: cwd,
					sessionAgentDir: path.join(parent, "agent"),
				};
				for (const command of [
					'nice sh -c "cat "rule://deploy',
					'nice -n 5 sh -c "cat "rule://deploy',
					'nice -n5 sh -c "cat "rule://deploy',
					'nice --adjustment=5 sh -c "cat "rule://deploy',
					'nice --adjustment 5 sh -c "cat "rule://deploy',
					'nice -- sh -c "cat "rule://deploy',
					'/usr/bin/nice -n 5 sh -c "cat "rule://deploy',
					'time sh -c "cat "rule://deploy',
					'time -p sh -c "cat "rule://deploy',
					'time -- sh -c "cat "rule://deploy',
					'/usr/bin/time -p sh -c "cat "rule://deploy',
					'/usr/bin/time -o out sh -c "cat "rule://deploy',
					'command nice sh -c "cat "rule://deploy',
					'env nice sh -c "cat "rule://deploy',
					'nice time -p sh -c "cat "rule://deploy',
					'time -p nice -n 5 sh -c "cat "rule://deploy',
				]) {
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/-c script word/);
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
				}
				for (const command of [
					"nice cat rule://deploy",
					"nice -n 5 cat rule://deploy",
					"time cat rule://deploy",
					"time -p cat rule://deploy",
					"nice printf '%s' sh -c rule://deploy",
					"time -p printf '%s' sh -c rule://deploy",
				]) {
					expect(await expandInternalUrls(command, options)).toContain(`'${fixture.canonical}'`);
				}
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		},
	);

	it("refuses every second-parse form, in every special root", async () => {
		let cases = 0;
		for (const rootName of SPECIAL_ROOTS) {
			const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-emit-"));
			try {
				const fixture = await writeFixture(parent, rootName);
				const options = {
					skills: [],
					internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
					sessionCwd: fixture.authorized,
					sessionAgentDir: path.join(parent, "agent"),
				};
				for (const template of SECOND_PARSE_COMMANDS) {
					cases++;
					const command = template.replaceAll("<url>", "rule://deploy");
					let emitted: string;
					try {
						emitted = await expandInternalUrls(command, options);
					} catch (error) {
						// A refusal has to name the way forward.
						expect((error as Error).message).toContain("read <rule-url>");
						continue;
					}
					// Clause (a): the emitted operand is the single-quoted canonical path.
					expect(emitted).toContain(`'${fixture.canonical}'`);
					// The emitted command must be syntactically valid for the shell.
					const syntax = await runShell(`bash -n -c ${shellEscape(emitted)}`, fixture.authorized);
					expect(syntax.stderr).toBe("");
					// Clause (b): executing it must succeed and read exactly the
					// authorized rule file, so the operand canonicalizes there rather
					// than reaching a sibling or decoy path. Clear both destinations
					// first: a stale file from an earlier case must not satisfy this
					// case's positive assertion.
					await rm(path.join(fixture.authorized, "out"), { force: true });
					await rm(path.join(fixture.authorized, "x"), { force: true });
					const result = await runShell(emitted, fixture.authorized);
					const redirected = await Bun.file(path.join(fixture.authorized, "out"))
						.text()
						.catch(() => "");
					const redirectedX = await Bun.file(path.join(fixture.authorized, "x"))
						.text()
						.catch(() => "");
					const observed = `${result.stdout}${result.stderr}${redirected}${redirectedX}`;
					expect(result.code).toBe(0);
					expect(observed).toContain("AUTHORIZED-RULE");
					expect(observed).not.toContain("SECRET-OUTSIDE");
					expect(observed).not.toContain("DECOY-");
				}
			} finally {
				await rm(parent, { recursive: true, force: true });
			}
		}
		expect(cases).toBe(SPECIAL_ROOTS.length * SECOND_PARSE_COMMANDS.length);
	});

	it("distinguishes command-wrapped shell scripts from ordinary rule path arguments", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-wrapper-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			for (const command of [
				"command bash -c cat\\ rule://deploy",
				'command -p -- /bin/sh -c "cat "rule://deploy',
				'while command >out -p bash -c "cat "rule://deploy; do :; done',
			]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
			}
			for (const command of [
				"command -v bash -c rule://deploy",
				"printf command bash -c rule://deploy",
				"command bash -c true rule://deploy",
			]) {
				expect(await expandInternalUrls(command, options)).toContain(`'${fixture.canonical}'`);
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses a rule URL joined into a -c script word", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-cscript-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			for (const command of [
				'sh -c "cat "rule://deploy',
				'bash -c "cat "rule://deploy',
				'/bin/sh -c "cat "rule://deploy',
				'dash -c "cat "rule://deploy',
				'busybox sh -c "cat "rule://deploy',
				'sh -ec "cat "rule://deploy',
				// `c` first in a cluster still leaves a separate script operand.
				'sh -ce "cat "rule://deploy',
				'sh -c -e "cat "rule://deploy',
				// `--` after `-c` ends options before the script operand. Control:
				// the parent scanner also refuses this one, so it is not evidence of
				// the redirection fix.
				'sh -c -- "cat "rule://deploy',
				// Redirection targets are not argv, so they cannot hide the script,
				// and a redirection before the command still leaves `sh` in position.
				'sh -c >out "cat "rule://deploy',
				'sh >out -c "cat "rule://deploy',
				'>out sh -c "cat "rule://deploy',
			]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/-c script word/);
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses a script operand across every redirection operator form", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-redirect-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			for (const command of [
				// One operator run has one target and never separates commands, so
				// the operand scan still reaches the `-c` script word.
				'sh -c >|out "cat "rule://deploy',
				'sh -c &>out "cat "rule://deploy',
				'sh -c &>>out "cat "rule://deploy',
				'sh -c <>out "cat "rule://deploy',
				'sh -c <&0 "cat "rule://deploy',
				'sh -c >&2 "cat "rule://deploy',
				// A redirection before the command still leaves the shell word in
				// command position after the operator run.
				'&>out sh -c "cat "rule://deploy',
				'>|out sh -c "cat "rule://deploy',
				// `&` after a completed target is the background separator, so the
				// next word starts a command again.
				"cat >out& sh -c rule://deploy",
				"cat >out & sh -c rule://deploy",
				// `-o` consumes an operand inside its own simple command only. `errexit`
				// is an option name a real shell accepts, so this refuses a valid
				// invocation rather than a nonsense one. Control: the parent scanner
				// also refuses it, so it is not regression evidence.
				'sh -o errexit -c "cat "rule://deploy',
				// A real invocation sharing the command line stays refused.
				"printf x &>out; sh -c 'cat rule://deploy'",
				"sh -c 'cat rule://deploy' &>out",
			]) {
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/-c script word/);
				await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("runs the command a combined redirection leaves in argument position", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-redirect-ok-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			const outPath = path.join(fixture.authorized, "out");
			// `&>` and `&>>` between `printf` and a shell name leave `sh` as
			// ordinary argument data; each case writes a fresh destination.
			// Regression detectors: the parent scanner read the `&` as a command
			// separator, put `sh` in command position, and refused both commands.
			for (const command of ["printf '%s' &>out sh -c rule://deploy", "printf '%s' &>>out sh -c rule://deploy"]) {
				await rm(outPath, { force: true });
				const emitted = await expandInternalUrls(command, options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				// `printf` reuses `%s`, so the target holds the three operands in
				// order: both data words and the authorized path.
				expect(await Bun.file(outPath).text()).toBe(`sh-c${fixture.canonical}`);
			}
			// `&>` and `&>>` after the operand redirect the printed path to their
			// target word and keep the authorized path as the operand.
			for (const operator of ["&>", "&>>"]) {
				await rm(outPath, { force: true });
				const emitted = await expandInternalUrls(`printf '%s' rule://deploy ${operator}out`, options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				expect(await Bun.file(outPath).text()).toBe(fixture.canonical);
			}
			// `>|` with the operator between the command word and the later
			// argument. The parent scanner ended the redirection at `|`, so `out`
			// became a command word there; this placement, not a trailing operator,
			// is what the operator/target boundary has to classify correctly.
			// Control: the parent scanner expands this one too.
			{
				await rm(outPath, { force: true });
				const emitted = await expandInternalUrls("printf '%s' >|out rule://deploy", options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				expect(await Bun.file(outPath).text()).toBe(fixture.canonical);
			}
			// `<>` opens its target read-write on stdin, so the path stays on stdout
			// and the target word is still not argv.
			{
				await rm(outPath, { force: true });
				const emitted = await expandInternalUrls("printf '%s' rule://deploy <>out", options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				expect(result.stdout).toBe(fixture.canonical);
				expect(await Bun.file(outPath).exists()).toBe(true);
			}
			// A descriptor-duplication target is not argv either.
			for (const operator of ["<&0", ">&1"]) {
				const emitted = await expandInternalUrls(`printf '%s' rule://deploy ${operator}`, options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				expect(result.stdout).toBe(fixture.canonical);
			}
			// A plain `>file` ends at the background separator, and `wait` makes
			// the write observable before the shell exits.
			await rm(outPath, { force: true });
			const background = await expandInternalUrls("printf '%s' rule://deploy >out& wait", options);
			const backgroundRun = await runShell(background, fixture.authorized);
			expect(backgroundRun.code).toBe(0);
			expect(await Bun.file(outPath).text()).toBe(fixture.canonical);
			// `-o` is bounded to its own command: the separator ends `sh -o`, and
			// `echo` starts a new command that prints the expanded operand. Regression
			// detector: the parent scanner consumed `echo` as the `-o` operand across
			// the separator and refused this command.
			const separate = await expandInternalUrls("sh -o; echo -c rule://deploy", options);
			expect(separate).toContain(`'${fixture.canonical}'`);
			const echoRun = await runShell(separate, fixture.authorized);
			expect(echoRun.code).toBe(0);
			// `sh -o` with no option name prints its option table first, so this
			// asserts the operand `echo` prints rather than the whole stdout.
			expect(echoRun.stdout).toContain(`-c ${fixture.canonical}`);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("reads the authorized rule through the emitted pathname with a boundary operator in play", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-redirect-read-"));
		try {
			const fixture = await writeFixture(parent, "proj[e]po");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			const outPath = path.join(fixture.authorized, "out");
			// A reader, not a printer: `cat` has to open the emitted pathname, so a
			// pathname that is merely printable fails here, and the destination holds
			// the rule file's own expected text instead of the absence of a sentinel.
			// Fresh destination per case. Controls: the parent scanner expands these
			// too, so they are not regression evidence.
			for (const command of ["cat >|out rule://deploy", "cat &>out rule://deploy"]) {
				await rm(outPath, { force: true });
				const emitted = await expandInternalUrls(command, options);
				expect(emitted).toContain(`'${fixture.canonical}'`);
				const result = await runShell(emitted, fixture.authorized);
				expect(result.code).toBe(0);
				expect(result.stderr).toBe("");
				expect(await Bun.file(outPath).text()).toBe("echo AUTHORIZED-RULE\n");
			}
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("keeps legitimate -c scripts, eval mentions, and reader paths working", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-emit-ok-"));
		try {
			// A project root whose name carries `[` must keep expanding: the refusal
			// is value- and context-located, not a ban on glob characters.
			const fixture = await writeFixture(parent, "proj[1]");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			// No rule URL: a `-c` script passes through untouched and runs.
			const plainScript = "sh -c 'cat plain-rules.md'";
			await writeFile(path.join(fixture.authorized, "plain-rules.md"), "PLAIN-RULES\n");
			expect(await expandInternalUrls(plainScript, options)).toBe(plainScript);
			expect((await runShell(plainScript, fixture.authorized)).stdout).toContain("PLAIN-RULES");
			// `eval` as data plus a path with no metacharacter still expands; refusal
			// needs both the builtin match and the metacharacter match.
			const benign = await mkdtemp(path.join(tmpdir(), "bash-rule-emit-benign-"));
			try {
				const benignFixture = await writeFixture(benign, "project");
				const benignOptions = {
					skills: [],
					internalRouter: createInternalRouter({
						"rule://deploy": { sourcePath: benignFixture.rulePath },
					}),
					sessionCwd: benignFixture.authorized,
				};
				const evalMentions = [
					"printf '%s' eval; cat rule://deploy",
					"x=eval; $x cat rule://deploy",
					"x='eval'; command $x cat rule://deploy",
				];
				for (const command of evalMentions) {
					expect(await expandInternalUrls(command, benignOptions)).toContain(`'${benignFixture.canonical}'`);
					// The same spellings with a metacharacter-bearing path are refused.
					await expect(expandInternalUrls(command, options)).rejects.toThrow(/read <rule-url>/);
				}
			} finally {
				await rm(benign, { recursive: true, force: true });
			}
			// The reader path for an authorized rule survives: the emitted command
			// reads the intended file, proving canonical equality, not just quoting.
			const emitted = await expandInternalUrls("cat rule://deploy", options);
			expect((await runShell(emitted, fixture.authorized)).stdout).toContain("AUTHORIZED-RULE");
			// A URL in a separate word after the -c script is not inside the script.
			expect(await expandInternalUrls('sh -c "cat " rule://deploy', options)).toContain(`'${fixture.canonical}'`);
			// A shell name in ordinary argument position is data, not an
			// interpreter: printf receives `sh`, `-c`, and the expanded rule path
			// as three operands and never starts a child shell.
			const shellNameAsData = "printf '%s' sh -c rule://deploy";
			const dataEmitted = await expandInternalUrls(shellNameAsData, options);
			expect(dataEmitted).toContain(`'${fixture.canonical}'`);
			const dataRun = await runShell(dataEmitted, fixture.authorized);
			expect(dataRun.code).toBe(0);
			expect(dataRun.stdout).toBe(`sh-c${fixture.canonical}`);
			// `--` before any `-c` makes `-c` an operand, not an option: the URL is
			// data and expands, and sh reads no script from it. Control: the parent
			// scanner allows this too, so it is not pre-fix failure evidence.
			expect(await expandInternalUrls("sh -- -c cat rule://deploy", options)).toContain(`'${fixture.canonical}'`);
			// A redirection target is not argv: `sh` after one is still ordinary
			// argument data for `cat`.
			expect(await expandInternalUrls("cat >out sh -c rule://deploy", options)).toContain(`'${fixture.canonical}'`);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("keeps an authorized root containing glob characters expandable through the reader", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-emit-glob-root-"));
		try {
			const fixture = await writeFixture(parent, "proj[1]{x}");
			const options = {
				skills: [],
				internalRouter: createInternalRouter({ "rule://deploy": { sourcePath: fixture.rulePath } }),
				sessionCwd: fixture.authorized,
			};
			const emitted = await expandInternalUrls("cat rule://deploy", options);
			expect(emitted).toContain(`'${fixture.canonical}'`);
			expect((await runShell(emitted, fixture.authorized)).stdout).toContain("AUTHORIZED-RULE");
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});
});

/**
 * `rule://` name lookup used to read the process-global snapshot, which the
 * last top-level session overwrites. Two sessions with different rule sets must
 * each resolve only their own rules, and a caller with no session rule list
 * must fail closed instead of borrowing whichever session loaded last.
 */
describe("rule:// session-scoped rule lookup", () => {
	it("resolves each session's rule and reports the other session's rule unknown", async () => {
		const parent = await mkdtemp(path.join(tmpdir(), "bash-rule-two-sessions-"));
		try {
			const firstCwd = path.join(parent, "first");
			const secondCwd = path.join(parent, "second");
			const firstRule = path.join(firstCwd, ".agent", "rules", "shared.md");
			const firstOnly = path.join(firstCwd, ".agent", "rules", "only-first.md");
			const secondRule = path.join(secondCwd, ".agent", "rules", "shared.md");
			await mkdir(path.dirname(firstRule), { recursive: true });
			await mkdir(path.dirname(secondRule), { recursive: true });
			await writeFile(firstRule, "first-rule");
			await writeFile(firstOnly, "first-only-rule");
			await writeFile(secondRule, "second-rule");
			const firstRules = [ruleFor("shared", firstRule), ruleFor("only-first", firstOnly)];
			const secondRules = [ruleFor("shared", secondRule)];
			// The process-global snapshot belongs to `first`. If session `second`
			// reads it, the same URL resolves first's file (or is judged foreign)
			// instead of second's own rule.
			setActiveRules(firstRules);
			const router = InternalUrlRouter.instance();
			const firstOptions = { skills: [], rules: firstRules, internalRouter: router, sessionCwd: firstCwd };
			const secondOptions = { skills: [], rules: secondRules, internalRouter: router, sessionCwd: secondCwd };

			await expectExpandsToSource("cat rule://shared", firstOptions, firstRule);
			await expectExpandsToSource("cat rule://shared", secondOptions, secondRule);
			await expectExpandsToSource("cat rule://only-first", firstOptions, firstOnly);
			await expect(expandInternalUrls("cat rule://only-first", secondOptions)).rejects.toThrow(
				/Unknown rule: only-first/,
			);
			// No session rule list: fail closed rather than fall back to `first`'s
			// process-global snapshot.
			const withoutRules = { skills: [], internalRouter: router, sessionCwd: secondCwd };
			await expect(expandInternalUrls("cat rule://shared", withoutRules)).rejects.toThrow(/Unknown rule: shared/);
		} finally {
			resetActiveRulesForTests();
			await rm(parent, { recursive: true, force: true });
		}
	});
});

/**
 * Bash prepares command and env URLs from one call's session authority. A cold
 * fork while command expansion is pending must not let env local:// resolution
 * read the successor session's root or create directories there.
 */
function createOwnedBashTool(options: {
	cwd: string;
	agentDir: string;
	ownerToken: () => symbol;
	identityGeneration: () => number;
	sessionId: () => string;
	localOptions: () => {
		getAgentDir: () => string;
		getArtifactsDir: () => string | null;
		isManagedDestination: () => boolean;
		getSessionId: () => string;
	};
}): BashTool {
	const session = {
		cwd: options.cwd,
		getSessionFile: () => null,
		getSessionId: options.sessionId,
		getSessionAgentDir: () => options.agentDir,
		getArtifactOwnerToken: options.ownerToken,
		getSessionIdentityGeneration: options.identityGeneration,
		getLocalProtocolOptions: options.localOptions,
		skills: [],
		rules: [],
		settings: {
			has(key: string) {
				return this.get(key) !== undefined;
			},
			get(key: string) {
				if (key === "bashInterceptor.enabled") return false;
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				if (key === "bash.stripTrailingHeadTail") return false;
				return undefined;
			},
			getBashInterceptorRules() {
				return [];
			},
			getAgentDir: () => options.agentDir,
			...stubBashExecutorSettings,
		},
	} as unknown as ToolSession;
	return new BashTool(session);
}

describe("bash local:// expansion ownership", () => {
	const ownedRoots: string[] = [];

	async function pathExists(target: string): Promise<boolean> {
		try {
			await lstat(target);
			return true;
		} catch {
			return false;
		}
	}

	async function makeRoot(label: string): Promise<string> {
		const root = await mkdtemp(path.join(tmpdir(), `bash-local-owner-${label}-`));
		ownedRoots.push(root);
		return root;
	}

	afterEach(async () => {
		resetActiveRulesForTests();
		await disposeAllShellSessions();
		for (const root of ownedRoots.splice(0)) await rm(root, { recursive: true, force: true });
	});

	it("rejects env local:// after a cold fork during command URL expansion", async () => {
		const root = await makeRoot("command");
		const agentDir = path.join(root, "agent");
		const originalArtifacts = path.join(root, "original-artifacts");
		const successorArtifacts = path.join(root, "successor-artifacts");
		let ownerToken = Symbol("origin-owner");
		let artifactsDir = originalArtifacts;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tool = createOwnedBashTool({
			cwd: root,
			agentDir,
			ownerToken: () => ownerToken,
			identityGeneration: () => 1,
			sessionId: () => "owned-session",
			localOptions: () => ({
				getAgentDir: () => agentDir,
				getArtifactsDir: () => artifactsDir,
				isManagedDestination: () => false,
				getSessionId: () => "owned-session",
			}),
		});
		const expand = spyOn(bashSkillUrls, "expandInternalUrls").mockImplementationOnce(async command => {
			started.resolve();
			await release.promise;
			return command;
		});
		try {
			const pending = tool.execute("fork-during-command-expansion", {
				command: "printf test",
				env: { PAYLOAD: "local://handoffs/result.txt" },
			});
			await started.promise;
			ownerToken = Symbol("successor-owner");
			artifactsDir = successorArtifacts;
			release.resolve();
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(await pathExists(successorArtifacts)).toBe(false);
		} finally {
			release.resolve();
			expand.mockRestore();
		}
	});

	it("rejects env local:// after a microtask cold fork between command and env expansion", async () => {
		const root = await makeRoot("microtask");
		const agentDir = path.join(root, "agent");
		const originalArtifacts = path.join(root, "original-artifacts");
		const successorArtifacts = path.join(root, "successor-artifacts");
		let ownerToken = Symbol("origin-owner");
		let artifactsDir = originalArtifacts;
		const tool = createOwnedBashTool({
			cwd: root,
			agentDir,
			ownerToken: () => ownerToken,
			identityGeneration: () => 1,
			sessionId: () => "owned-session",
			localOptions: () => ({
				getAgentDir: () => agentDir,
				getArtifactsDir: () => artifactsDir,
				isManagedDestination: () => false,
				getSessionId: () => "owned-session",
			}),
		});
		queueMicrotask(() => {
			ownerToken = Symbol("successor-owner");
			artifactsDir = successorArtifacts;
		});
		await expect(
			tool.execute("fork-between-expansions", {
				command: "true",
				env: { PAYLOAD: "local://handoffs/result.txt" },
			}),
		).rejects.toThrow("Tool session owner changed");
		expect(await pathExists(successorArtifacts)).toBe(false);
	});

	it("rechecks ownership before creating env local:// directories after an async fork", async () => {
		const root = await makeRoot("dirent");
		const agentDir = path.join(root, "agent");
		const originalArtifacts = path.join(root, "original-artifacts");
		const successorArtifacts = path.join(root, "successor-artifacts");
		let ownerToken = Symbol("origin-owner");
		let artifactsDir = originalArtifacts;
		let artifactsDirCalls = 0;
		const tool = createOwnedBashTool({
			cwd: root,
			agentDir,
			ownerToken: () => ownerToken,
			identityGeneration: () => 1,
			sessionId: () => "owned-session",
			localOptions: () => ({
				getAgentDir: () => agentDir,
				getArtifactsDir: () => {
					artifactsDirCalls += 1;
					if (artifactsDirCalls === 2) {
						queueMicrotask(() => {
							ownerToken = Symbol("successor-owner");
							artifactsDir = successorArtifacts;
						});
					}
					return artifactsDir;
				},
				isManagedDestination: () => false,
				getSessionId: () => "owned-session",
			}),
		});
		await expect(
			tool.execute("fork-before-local-mkdir", {
				command: "true",
				env: { PAYLOAD: "local://handoffs/result.txt" },
			}),
		).rejects.toThrow("Tool session owner changed");
		expect(await pathExists(path.join(originalArtifacts, "local", "handoffs"))).toBe(false);
		expect(await pathExists(successorArtifacts)).toBe(false);
	});
});
