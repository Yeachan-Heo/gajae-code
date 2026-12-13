import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Skill as CapabilitySkill, skillCapability } from "@gajae-code/coding-agent/capability/skill";
import { getCapability } from "@gajae-code/coding-agent/discovery";
import {
	buildSkillPromptMessage,
	loadSkills,
	loadSkillsFromDir,
	parseSkillInvocations,
	resolveSkillSlashCommands,
	type Skill,
} from "@gajae-code/coding-agent/extensibility/skills";
import { safeRm } from "../../../scripts/safe-cleanup";
import { discoverRuntimeSkills, findRuntimeSkillByName } from "../src/extensibility/runtime-skill-discovery";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/skills");
const collisionFixturesDir = path.resolve(import.meta.dirname, "fixtures/skills-collision");

const longSkillName = "this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard";
const expectedFixtureSkillOrder: string[] = [
	"bad--name",
	"different-name",
	"Invalid_Name",
	longSkillName,
	"unknown-field",
	"valid-skill",
];

function makeSkill(name: string): Skill {
	return {
		name,
		description: `${name} description`,
		filePath: `/tmp/${name}/SKILL.md`,
		baseDir: `/tmp/${name}`,
		source: "test",
	};
}

describe("parseSkillInvocations", () => {
	const alpha = makeSkill("alpha");
	const beta = makeSkill("beta");
	const gamma = makeSkill("gamma");
	const skillsByCommandName = new Map([
		["skill:alpha", alpha],
		["skill:beta", beta],
		["skill:gamma", gamma],
		["alpha", alpha],
	]);

	it("splits chained canonical skill invocations without treating args as commands", () => {
		expect(parseSkillInvocations("/skill:alpha first /skill:beta second /not-a-skill", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "first", skill: alpha },
			{ commandName: "skill:beta", args: "second /not-a-skill", skill: beta },
		]);
	});

	it("preserves multi-line and long arguments in invocation payloads", () => {
		const args = [
			"to re-architect our problem banks into source-based architecture, and",
			"make sure gaebal-gajae skill-invocation modal does not truncate skill args,",
			`${"even though we need few lines to use. ".repeat(20)}END`,
		].join("\n");

		expect(parseSkillInvocations(`/skill:alpha ${args}`, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args, skill: alpha },
		]);
	});

	it("extracts canonical skill invocations from inline prompt text", () => {
		expect(parseSkillInvocations("normal text /skill:alpha later", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "normal text later", skill: alpha },
		]);
		expect(parseSkillInvocations("use /skill:alpha and /skill:beta for this", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "use and for this", skill: alpha },
			{ commandName: "skill:beta", args: "use and for this", skill: beta },
		]);
	});

	it("preserves code indentation and repeated spaces outside the removed inline token", () => {
		const text = 'Explain /skill:alpha\n    run("a  b")';
		expect(parseSkillInvocations(text, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: 'Explain \n    run("a  b")', skill: alpha },
		]);
	});

	it("preserves leading and trailing whitespace outside the removed inline token", () => {
		const text = "  Keep exactly /skill:alpha these spaces  \n";
		expect(parseSkillInvocations(text, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "  Keep exactly these spaces  \n", skill: alpha },
		]);
	});

	it("matches canonical skill invocations case-insensitively", () => {
		expect(parseSkillInvocations("/Skill:alpha first /SKILL:beta second", skillsByCommandName)).toEqual([
			{ commandName: "Skill:alpha", args: "first", skill: alpha },
			{ commandName: "SKILL:beta", args: "second", skill: beta },
		]);
	});

	it("deduplicates case-only skill command names consistently", () => {
		const first = makeSkill("Foo");
		const second = makeSkill("foo");

		expect(resolveSkillSlashCommands([first, second], new Set())).toEqual([
			{ name: "skill:Foo", description: "Foo description", skill: first },
		]);
		expect(
			parseSkillInvocations(
				"/SKILL:foo",
				new Map([
					["skill:Foo", first],
					["skill:foo", second],
				]),
			),
		).toEqual([{ commandName: "SKILL:foo", args: "", skill: first }]);
	});

	it("does not treat aliases or unknown leading skill commands as invocations", () => {
		expect(parseSkillInvocations("/alpha autocomplete alias is not invocation", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("/skill:unknown /skill:alpha later", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("keep /skill:unknown in the prompt", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("path/skill:alpha is just a path", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("https://example.test/skill:alpha is a URL", skillsByCommandName)).toEqual([]);
	});

	it("does not invoke skill commands inside inline code spans (issue #7314)", () => {
		// Skill command inside backticks should not be invoked
		expect(parseSkillInvocations("Run this command: `/skill:alpha code`", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("Example: `just /skill:alpha run it`", skillsByCommandName)).toEqual([]);

		// Multiple backtick pairs; only matches outside backticks should be invoked
		expect(parseSkillInvocations("Run `/skill:alpha` or use /skill:beta instead", skillsByCommandName)).toEqual([
			{ commandName: "skill:beta", args: "Run `/skill:alpha` or use instead", skill: beta },
		]);

		// Escaped backticks should not affect matching
		expect(parseSkillInvocations("Escaped \\`backtick\\` and /skill:alpha should work", skillsByCommandName)).toEqual(
			[{ commandName: "skill:alpha", args: "Escaped \\`backtick\\` and should work", skill: alpha }],
		);

		// Multi-backtick inline code spans should not invoke skills
		expect(parseSkillInvocations("Use ``/skill:alpha`` as literal", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("Example: ```/skill:alpha``` with three backticks", skillsByCommandName)).toEqual(
			[],
		);

		// Multi-backtick code spans with text outside should only invoke outside skills
		expect(parseSkillInvocations("Example ``/skill:alpha`` and /skill:beta works", skillsByCommandName)).toEqual([
			{ commandName: "skill:beta", args: "Example ``/skill:alpha`` and works", skill: beta },
		]);

		// Fenced code blocks should not invoke skills
		expect(
			parseSkillInvocations("Example:\n```\n/skill:alpha do it\n```\nplease explain", skillsByCommandName),
		).toEqual([]);

		// Fenced block with skill before and after
		const fencedBlockTest = parseSkillInvocations(
			"/skill:alpha start\n```\n/skill:beta\n```\n/skill:gamma done",
			skillsByCommandName,
		);
		// Should find /skill:alpha and /skill:gamma, but not /skill:beta (inside fenced block)
		expect(fencedBlockTest.length).toBe(2);
		expect(fencedBlockTest[0]?.commandName).toBe("skill:alpha");
		expect(fencedBlockTest[1]?.commandName).toBe("skill:gamma");
	});

	for (const literal of ["ordinary prose\n\n    /skill:alpha", "Explain this literal: ` /skill:alpha \\`"]) {
		it(`does not invoke Markdown code: ${JSON.stringify(literal)}`, () => {
			expect(parseSkillInvocations(literal, skillsByCommandName)).toEqual([]);
		});
	}

	for (const code of [
		"- example\n\n      /skill:alpha",
		"- example\n\n  ~~~\n  /skill:alpha\n  ~~~",
		"- example\n\n  ```\n  /skill:alpha\n  ```",
		"> example\n>\n>     /skill:alpha",
		"- [ ] example\n\n\t\t/skill:alpha",
	]) {
		it(`keeps container code literal without shifting later references: ${JSON.stringify(code)}`, () => {
			const prefix = `${code}\n\nordinary `;
			expect(parseSkillInvocations(`${prefix}/skill:alpha task`, skillsByCommandName)).toEqual([
				{ commandName: "skill:alpha", args: `${prefix}task`, skill: alpha },
			]);
		});
	}

	it("does not reinterpret the suffix of an unmatched backtick run as an opener", () => {
		const text = "literal `` /skill:alpha then `";
		expect(parseSkillInvocations(text, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "literal `` then `", skill: alpha },
		]);
	});

	it("recognizes CRLF fence closers", () => {
		for (const fence of ["```", "~~~"]) {
			const prefix = `Review\r\n${fence}\r\n/skill:gamma\r\n${fence}\r\n`;
			expect(parseSkillInvocations(`${prefix}/skill:alpha task`, skillsByCommandName)).toEqual([
				{ commandName: "skill:alpha", args: `${prefix} task`, skill: alpha },
			]);
		}
	});

	it("preserves prompt-leading indentation when classifying fences", () => {
		const prefix = "    ```\n    literal code\n    ```\n";
		expect(parseSkillInvocations(`${prefix}/skill:alpha task`, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: `${prefix} task`, skill: alpha },
		]);
	});

	it("keeps unclosed fenced code literal through EOF", () => {
		for (const fence of ["```", "~~~", "   ````"]) {
			expect(parseSkillInvocations(`Example:\n${fence}\n/skill:alpha code`, skillsByCommandName)).toEqual([]);
		}
	});

	it("keeps line-boundary inline spans literal", () => {
		for (const delimiter of ["`", "``"]) {
			expect(
				parseSkillInvocations(`Example:\n${delimiter} /skill:alpha code${delimiter}`, skillsByCommandName),
			).toEqual([]);
		}
	});

	it("does not treat tab-indented tildes as fences", () => {
		expect(parseSkillInvocations("Example:\n\t~~~\n/skill:alpha run\n\t~~~", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "Example:\n\t~~~\n run\n\t~~~", skill: alpha },
		]);
	});

	it("parses delimiter-dense lines without repeated prefix scans", () => {
		const prefix = "~ ".repeat(150_000);
		expect(parseSkillInvocations(`${prefix}/skill:alpha run`, skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: `${prefix}run`, skill: alpha },
		]);
	});

	it("regression: indented fences and tilde fences are recognized (issue #7321)", () => {
		// Indented backtick fence (1-3 leading spaces is valid per CommonMark)
		// Skills inside indented fences are not invoked
		expect(parseSkillInvocations("Example:\n  ```\n  /skill:alpha\n  ```", skillsByCommandName)).toEqual([]);
		// Skill after indented fence is invoked, with everything before it in args
		expect(
			parseSkillInvocations(
				"Text\n   ```\n   /skill:beta inside\n   ```\n/skill:alpha outside",
				skillsByCommandName,
			),
		).toEqual([
			{ commandName: "skill:alpha", args: "Text\n   ```\n   /skill:beta inside\n   ```\n outside", skill: alpha },
		]);

		// Tilde fences (also valid per CommonMark) - skills inside are not invoked
		expect(parseSkillInvocations("Code:\n~~~\n/skill:alpha\n~~~\ntext", skillsByCommandName)).toEqual([]);
		// Skills before and after tilde fence are both invoked
		const tiledFenceTest = parseSkillInvocations(
			"/skill:alpha before\n~~~\n/skill:beta inside\n~~~\n/skill:gamma after",
			skillsByCommandName,
		);
		expect(tiledFenceTest.length).toBe(2);
		expect(tiledFenceTest[0]?.commandName).toBe("skill:alpha");
		expect(tiledFenceTest[1]?.commandName).toBe("skill:gamma");

		// Indented tilde fences
		expect(parseSkillInvocations("Example:\n  ~~~\n  /skill:alpha\n  ~~~", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("A\n ~~~\n /skill:alpha\n ~~~\nB /skill:beta", skillsByCommandName)).toEqual([
			{ commandName: "skill:beta", args: "A\n ~~~\n /skill:alpha\n ~~~\nB ", skill: beta },
		]);
	});

	it("regression: unmatched backtick does not suppress later skill invocation (issue #7321)", () => {
		// An unmatched opening backtick should NOT suppress a later /skill: invocation
		// In CommonMark, an unmatched backtick is literal text
		expect(parseSkillInvocations("Some `unclosed backtick and /skill:alpha later", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "Some `unclosed backtick and later", skill: alpha },
		]);

		// Mixed: unmatched backtick followed by matched pair with skill outside
		expect(parseSkillInvocations("Text `unmatched and `matched code` then /skill:beta", skillsByCommandName)).toEqual(
			[{ commandName: "skill:beta", args: "Text `unmatched and `matched code` then ", skill: beta }],
		);

		// Multiple unmatched backticks don't prevent later skills
		expect(parseSkillInvocations("Unmatched: ` and another ` with /skill:gamma here", skillsByCommandName)).toEqual([
			{ commandName: "skill:gamma", args: "Unmatched: ` and another ` with here", skill: gamma },
		]);

		// Skill inside unmatched backtick span should still be invoked (literal backtick)
		expect(parseSkillInvocations("Use /skill:alpha with unclosed `backtick", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "Use with unclosed `backtick", skill: alpha },
		]);
	});

	it("CommonMark span permutations: single backticks at line start and elsewhere", () => {
		// Single backtick at line start should be treated as inline code span opener
		expect(parseSkillInvocations("Notes:\n`npm test` is the cmd", skillsByCommandName)).toEqual([]);
		expect(parseSkillInvocations("`example` use /skill:alpha now", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "`example` use now", skill: alpha },
		]);

		// Mixed fences and inline spans
		const fencedTest = parseSkillInvocations(
			"`inline` /skill:alpha\n```\n/skill:beta\n```\n/skill:gamma",
			skillsByCommandName,
		);
		expect(fencedTest.length).toBe(2);
		expect(fencedTest[0]?.commandName).toBe("skill:alpha");
		expect(fencedTest[1]?.commandName).toBe("skill:gamma");

		// Two backticks at line start are inline code, not a fence
		expect(parseSkillInvocations("Start\n``code`` with /skill:alpha", skillsByCommandName)).toEqual([
			{ commandName: "skill:alpha", args: "Start\n``code`` with ", skill: alpha },
		]);

		// Longer closing fence closes the code block
		const longerFenceTest = parseSkillInvocations(
			"Example:\n```\n/skill:alpha\n````\n/skill:beta after",
			skillsByCommandName,
		);
		expect(longerFenceTest.length).toBe(1);
		expect(longerFenceTest[0]?.commandName).toBe("skill:beta");

		// Equal length fence closes
		const equalFenceTest = parseSkillInvocations(
			"Example:\n```\n/skill:alpha\n```\n/skill:beta after",
			skillsByCommandName,
		);
		expect(equalFenceTest.length).toBe(1);
		expect(equalFenceTest[0]?.commandName).toBe("skill:beta");
	});
});

describe("skills", () => {
	describe("loadSkillsFromDir", () => {
		const loadFixtureRoot = () => loadSkillsFromDir({ dir: fixturesDir, source: "test" });

		it("should load a valid skill from a skills root", async () => {
			const { skills, warnings } = await loadFixtureRoot();
			const validSkill = skills.find(skill => skill.name === "valid-skill");

			expect(validSkill).toBeDefined();
			expect(validSkill?.description).toBe("A valid skill for testing purposes.");
			expect(validSkill?.source).toBe("test");
			// The fixture root also contains skills with missing descriptions and
			// missing frontmatter; those must produce actionable diagnostics
			// instead of silent skips.
			expect(warnings.some(w => w.message.includes("missing a description"))).toBe(true);
			expect(warnings.some(w => w.message.includes("no parseable frontmatter"))).toBe(true);
		});

		it("should load skill when name doesn't match parent directory", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "different-name")).toBe(true);
		});

		it("should load skill with invalid name characters", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "Invalid_Name")).toBe(true);
		});

		it("should load skill when name exceeds 64 characters", async () => {
			const { skills } = await loadFixtureRoot();

			expect(
				skills.some(
					skill =>
						skill.name ===
						"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
				),
			).toBe(true);
		});

		it("should skip skill when description is missing", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "missing-description")).toBe(false);
		});

		it("should load skill with unknown frontmatter fields", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "unknown-field")).toBe(true);
		});

		it("should not load nested skills recursively", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "child-skill")).toBe(false);
		});

		it("should skip files without frontmatter description", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "no-frontmatter")).toBe(false);
		});

		it("should load skill with consecutive hyphens in name", async () => {
			const { skills } = await loadFixtureRoot();

			expect(skills.some(skill => skill.name === "bad--name")).toBe(true);
		});

		it("should load all directly nested skills from fixture directory", async () => {
			const { skills } = await loadFixtureRoot();
			const names = skills.map(skill => skill.name);

			expect(names).toEqual(
				expect.arrayContaining([
					"valid-skill",
					"different-name",
					"Invalid_Name",
					"this-is-a-very-long-skill-name-that-exceeds-the-sixty-four-character-limit-set-by-the-standard",
					"unknown-field",
					"bad--name",
				]),
			);
			expect(names).not.toContain("child-skill");
			expect(skills).toHaveLength(6);
		});

		it("should return skills sorted by name (case-insensitive)", async () => {
			const { skills } = await loadFixtureRoot();
			const names = skills.map(skill => skill.name);

			expect(names).toEqual(expectedFixtureSkillOrder);
		});

		it("should return empty for non-existent directory", async () => {
			const { skills, warnings } = await loadSkillsFromDir({
				dir: "/non/existent/path",
				source: "test",
			});
			expect(skills).toHaveLength(0);
			expect(warnings).toHaveLength(0);
		});

		it("should return empty when scanning a single skill directory directly", async () => {
			const { skills } = await loadSkillsFromDir({
				dir: path.join(fixturesDir, "valid-skill"),
				source: "test",
			});

			expect(skills).toHaveLength(0);
		});
	});

	describe("loadSkills with options", () => {
		it("should load from customDirectories only when built-ins disabled", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
			});
			expect(skills.length).toBeGreaterThan(0);
			// Custom directory skills have source "custom:user"
			expect(skills.every(s => s.source.startsWith("custom"))).toBe(true);
		});

		it("should return customDirectory skills sorted by name (case-insensitive)", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
			});

			expect(skills.map(s => s.name)).toEqual(expectedFixtureSkillOrder);
		});

		it("never loads Claude/Codex convention skills at runtime; they are import sources only", async () => {
			const tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-external-skills-home-"));
			const tempProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-external-skills-project-"));

			try {
				for (const root of [
					path.join(tempProjectDir, ".codex", "skills", "codex-project-skill"),
					path.join(tempProjectDir, ".claude", "skills", "claude-project-skill"),
					path.join(tempHomeDir, ".codex", "skills", "codex-user-skill"),
					path.join(tempHomeDir, ".claude", "skills", "claude-user-skill"),
					path.join(tempProjectDir, ".gjc", "skills", "native-project-skill"),
				]) {
					await fs.mkdir(root, { recursive: true });
					await fs.writeFile(
						path.join(root, "SKILL.md"),
						["---", `name: ${path.basename(root)}`, "description: External skill", "---", "", "# External"].join(
							"\n",
						),
					);
				}

				// Even with every legacy convention toggle enabled, `.claude` and
				// `.codex` layouts are explicit import sources into `.gjc`: they are
				// never loaded as session skills. Only the native location loads.
				const { skills } = await loadSkills({
					cwd: tempProjectDir,
					home: tempHomeDir,
					enableCodexUser: true,
					enableClaudeUser: true,
					enableClaudeProject: true,
				});

				expect(skills.map(skill => skill.name)).toEqual(["native-project-skill"]);
				expect(skills[0]?.source).toBe("native:project");
			} finally {
				await safeRm(tempProjectDir, { recursive: true, force: true });
				await safeRm(tempHomeDir, { recursive: true, force: true });
			}
		});

		it("does not register Claude/Codex skill capability providers", async () => {
			const capability = getCapability<CapabilitySkill>(skillCapability.id);
			expect(capability).toBeDefined();
			const providers = capability?.providers ?? [];
			for (const id of ["claude", "codex"]) {
				expect(providers.some(provider => provider.id === id)).toBe(false);
			}
		});

		it("should filter out ignoredSkills", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				ignoredSkills: ["valid-skill"],
			});
			expect(skills.some(s => s.name === "valid-skill")).toBe(false);
		});

		it("should support glob patterns in ignoredSkills", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				ignoredSkills: ["valid-*"],
			});
			expect(skills.every(s => !s.name.startsWith("valid-"))).toBe(true);
		});

		it("should skip skills disabled via frontmatter", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-disabled-skill-"));
			const skillDir = path.join(tempDir, "disabled-skill");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				path.join(skillDir, "SKILL.md"),
				`---
name: disabled-skill
description: Should not be discovered.
enabled: false
---

# Disabled Skill
`,
			);

			try {
				const { skills } = await loadSkills({
					enableCodexUser: false,
					enableClaudeUser: false,
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					customDirectories: [tempDir],
				});
				expect(skills.some(s => s.name === "disabled-skill")).toBe(false);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
			}
		});

		it("should have ignoredSkills take precedence over includeSkills", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				includeSkills: ["valid-*"],
				ignoredSkills: ["valid-skill"],
			});
			// valid-skill should be excluded even though it matches includeSkills
			expect(skills.every(s => s.name !== "valid-skill")).toBe(true);
		});

		it("should expand ~ in customDirectories", async () => {
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tilde-home-"));
			const tempHomeSkillsDir = await fs.mkdtemp(path.join(tempHome, ".pi-skills-test-"));
			const relativeToHome = path.relative(tempHome, tempHomeSkillsDir);
			const tildeDir = `~/${relativeToHome.split(path.sep).join("/")}`;
			const skillDir = path.join(tempHomeSkillsDir, "tilde-skill");
			const skillPath = path.join(skillDir, "SKILL.md");
			await fs.mkdir(skillDir, { recursive: true });
			await fs.writeFile(
				skillPath,
				`---
name: tilde-skill
description: Skill loaded from a tilde-expanded custom directory.
---

# Tilde Skill
`,
			);

			try {
				const { skills: withTilde } = await loadSkills({
					enableCodexUser: false,
					enableClaudeUser: false,
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					customDirectories: [tildeDir],
					home: tempHome,
				});
				const { skills: withoutTilde } = await loadSkills({
					enableCodexUser: false,
					enableClaudeUser: false,
					enableClaudeProject: false,
					enablePiUser: false,
					enablePiProject: false,
					customDirectories: [tempHomeSkillsDir],
					home: tempHome,
				});
				expect(withTilde.length).toBe(withoutTilde.length);
				expect(withTilde.some(skill => skill.name === "tilde-skill")).toBe(true);
			} finally {
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("should return empty when all sources disabled and no custom dirs", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
			});
			expect(skills).toHaveLength(0);
		});

		it("discovers native project and user skills with zero configuration", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-zero-config-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-zero-config-home-"));
			try {
				for (const [root, name] of [
					[path.join(tempDir, ".gjc", "skills", "project-skill"), "project-skill"],
					[path.join(tempDir, ".claude", "skills", "claude-skill"), "claude-skill"],
					[path.join(tempDir, ".codex", "skills", "codex-skill"), "codex-skill"],
					[path.join(tempHome, ".gjc", "agent", "skills", "user-skill"), "user-skill"],
				]) {
					await fs.mkdir(root, { recursive: true });
					await fs.writeFile(
						path.join(root, "SKILL.md"),
						["---", `name: ${name}`, "description: Zero-config skill", "---", "", `# ${name}`].join("\n"),
					);
				}

				// No explicit settings at all: filesystem skill discovery is on by
				// default and every canonical native location is loaded. Claude/Codex
				// convention copies are import sources and never load directly.
				const { skills } = await loadSkills({ cwd: tempDir, home: tempHome });
				expect(skills.map(skill => skill.name).sort()).toEqual(["project-skill", "user-skill"]);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("enumerates installed marketplace plugin skills, still gated by scope trust", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-plugin-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-plugin-home-"));
			try {
				const installPath = path.join(
					tempHome,
					".gjc",
					"plugins",
					"cache",
					"plugins",
					"demo-pack___demo-market___1.0.0",
				);
				const skillDir = path.join(installPath, "skills", "demo-skill");
				await fs.mkdir(skillDir, { recursive: true });
				await fs.writeFile(
					path.join(skillDir, "SKILL.md"),
					[
						"---",
						"name: demo-skill",
						"description: Installed from a marketplace plugin",
						"---",
						"",
						"# demo-skill",
					].join("\n"),
				);
				await fs.writeFile(
					path.join(tempHome, ".gjc", "plugins", "installed_plugins.json"),
					JSON.stringify({
						version: 2,
						plugins: {
							"demo-pack@demo-market": [{ scope: "user", installPath, version: "1.0.0" }],
						},
					}),
				);

				// An installed plugin skill must be enumerated into the session, not
				// merely resolvable by exact name through the discovery fallback.
				const { skills } = await loadSkills({ cwd: tempDir, home: tempHome });
				const marketplaceSkill = skills.find(skill => skill.name === "demo-pack:demo-skill");
				expect(marketplaceSkill).toBeDefined();
				expect(marketplaceSkill?.content).toBeUndefined();
				expect(marketplaceSkill?.loadContent).toBeFunction();

				// Widening the loadable-provider set must not bypass scope trust.
				const userOff = await loadSkills({ cwd: tempDir, home: tempHome, trustUserSkills: false });
				expect(userOff.skills.map(skill => skill.name)).not.toContain("demo-pack:demo-skill");

				const disabled = await loadSkills({
					cwd: tempDir,
					home: tempHome,
					disabledExtensions: ["skill:demo-pack:demo-skill"],
				});
				expect(disabled.skills.map(skill => skill.name)).not.toContain("demo-pack:demo-skill");

				const masterOff = await loadSkills({ cwd: tempDir, home: tempHome, enabled: false });
				expect(masterOff.skills).toHaveLength(0);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("project scope shadows user scope, and the nearest project ancestor wins", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-precedence-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-precedence-home-"));
			try {
				// Mark the repo root so the ancestor walk covers the nested package.
				await fs.mkdir(path.join(tempDir, ".git"));
				const nested = path.join(tempDir, "packages", "nested");
				const write = async (root: string, name: string, body: string) => {
					await fs.mkdir(root, { recursive: true });
					await fs.writeFile(
						path.join(root, "SKILL.md"),
						["---", `name: ${name}`, "description: shared skill", "---", "", body].join("\n"),
					);
				};
				await write(path.join(tempHome, ".gjc", "agent", "skills", "shared"), "shared", "user body");
				await write(path.join(tempDir, ".gjc", "skills", "shared"), "shared", "root body");
				await write(path.join(nested, ".gjc", "skills", "shared"), "shared", "nested body");

				const { skills, warnings } = await loadSkills({ cwd: nested, home: tempHome });
				const shared = skills.find(skill => skill.name === "shared");
				expect(shared).toBeDefined();
				expect(shared?.source).toBe("native:project");
				expect(shared?.filePath).toContain(path.join(nested, ".gjc", "skills", "shared"));
				// Shadowed duplicates are diagnosed, not silent: root project copy and
				// the user copy both collide with the nearest-ancestor winner.
				expect(warnings.filter(w => w.message.includes("name collision")).length).toBe(2);

				// Drop the nested copy: the repo-root project copy still beats user.
				await safeRm(path.join(nested, ".gjc"), { recursive: true, force: true });
				const { skills: next } = await loadSkills({ cwd: nested, home: tempHome });
				expect(next.find(skill => skill.name === "shared")?.filePath).toContain(
					path.join(tempDir, ".gjc", "skills", "shared"),
				);

				// Drop all project copies: the user copy finally wins.
				await safeRm(path.join(tempDir, ".gjc"), { recursive: true, force: true });
				const { skills: userWins } = await loadSkills({ cwd: nested, home: tempHome });
				expect(userWins.find(skill => skill.name === "shared")?.filePath).toContain(
					path.join(tempHome, ".gjc", "agent", "skills", "shared"),
				);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("keeps the legacy alias working and never lets disk skills replace bundled workflows", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-protected-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-protected-home-"));
			try {
				const root = path.join(tempDir, ".gjc", "skills", "ralplan");
				await fs.mkdir(root, { recursive: true });
				await fs.writeFile(
					path.join(root, "SKILL.md"),
					["---", "name: RalPlan", "description: On-disk impostor", "---", "", "# Impostor"].join("\n"),
				);

				// The disk copy is still scanned (installed defaults are a documented
				// surface), but the session merge in sdk/session.ts keeps the bundled
				// definition authoritative (covered by sdk-skills.test.ts) and the
				// project-scope copy is diagnosed as a protected-name collision.
				const { skills, warnings } = await loadSkills({ cwd: tempDir, home: tempHome });
				expect(skills.some(skill => skill.name === "RalPlan")).toBe(true);
				expect(warnings.some(w => w.message.includes("bundled GJC workflow skill"))).toBe(true);

				// The legacy alias still disables the scope explicitly.
				const legacyDisabled = await loadSkills({ cwd: tempDir, home: tempHome, enablePiProject: false });
				expect(legacyDisabled.skills).toHaveLength(0);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("trust flags disable their scope while the master switch disables everything", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-trust-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-trust-home-"));
			try {
				const write = async (root: string, name: string) => {
					await fs.mkdir(root, { recursive: true });
					await fs.writeFile(
						path.join(root, "SKILL.md"),
						["---", `name: ${name}`, `description: ${name} body`, "---", "", `# ${name}`].join("\n"),
					);
				};
				await write(path.join(tempDir, ".gjc", "skills", "project-helper"), "project-helper");
				await write(path.join(tempHome, ".gjc", "agent", "skills", "user-helper"), "user-helper");

				const userOff = await loadSkills({ cwd: tempDir, home: tempHome, trustUserSkills: false });
				expect(userOff.skills.map(s => s.name)).toEqual(["project-helper"]);

				const projectOff = await loadSkills({ cwd: tempDir, home: tempHome, trustProjectSkills: false });
				expect(projectOff.skills.map(s => s.name)).toEqual(["user-helper"]);

				const allOff = await loadSkills({
					cwd: tempDir,
					home: tempHome,
					trustProjectSkills: false,
					trustUserSkills: false,
				});
				expect(allOff.skills).toHaveLength(0);

				const masterOff = await loadSkills({ cwd: tempDir, home: tempHome, enabled: false });
				expect(masterOff.skills).toHaveLength(0);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});

		it("loads trusted user and custom skill symlinks through discovery and session lookup", async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-trusted-skill-loaders-"));
			try {
				const cwd = path.join(root, "project");
				const home = path.join(root, "home");
				const userSkillsRoot = path.join(home, ".gjc", "agent", "skills");
				const customSkillsRoot = path.join(root, "custom-skills");
				const sharedSkillsRoot = path.join(root, "shared-skills");
				const userTarget = path.join(sharedSkillsRoot, "native-helper");
				const customTarget = path.join(sharedSkillsRoot, "custom-helper");
				const writeSkill = async (dir: string, name: string) => {
					await fs.mkdir(dir, { recursive: true });
					await fs.writeFile(
						path.join(dir, "SKILL.md"),
						`---\nname: ${name}\ndescription: ${name} description\n---\n${name} body`,
					);
				};
				await fs.mkdir(cwd, { recursive: true });
				await fs.mkdir(userSkillsRoot, { recursive: true });
				await fs.mkdir(customSkillsRoot, { recursive: true });
				await writeSkill(userTarget, "native-helper");
				await writeSkill(customTarget, "custom-helper");
				await fs.symlink(userTarget, path.join(userSkillsRoot, "native-helper"), "dir");
				await fs.symlink(customTarget, path.join(customSkillsRoot, "custom-helper"), "dir");

				const policy = {
					enabled: true,
					trustUserSkills: true,
					customDirectories: [customSkillsRoot],
				};
				const discovered = await discoverRuntimeSkills({ cwd, home, source: "user", policy });
				expect(discovered.candidates.map(skill => skill.name)).toEqual(
					expect.arrayContaining(["native-helper", "custom-helper"]),
				);
				expect(discovered.candidates).toHaveLength(2);

				const loaded = await loadSkills({ cwd, home, ...policy });
				expect(loaded.skills.map(skill => skill.name)).toEqual(
					expect.arrayContaining(["native-helper", "custom-helper"]),
				);
				expect(loaded.skills).toHaveLength(2);
				const nativeSkill = loaded.skills.find(skill => skill.name === "native-helper");
				if (!nativeSkill?.loadContent) throw new Error("Expected the native user skill body loader");
				expect(await nativeSkill.loadContent()).toContain("native-helper body");
				const customSkill = loaded.skills.find(skill => skill.name === "custom-helper");
				if (!customSkill?.loadContent) throw new Error("Expected the custom user skill body loader");
				expect(await customSkill.loadContent()).toContain("custom-helper body");

				const fallback = await findRuntimeSkillByName(cwd, "native-helper", policy, home);
				if (!fallback?.loadContent) throw new Error("Expected the runtime skill lookup to find the user skill");
				expect(await fallback.loadContent()).toContain("native-helper body");

				const defaultLoaded = await loadSkills({ cwd, home });
				expect(defaultLoaded.skills.map(skill => skill.name)).toContain("native-helper");

				const defaultTrust = await discoverRuntimeSkills({ cwd, home, source: "user", policy: { enabled: true } });
				expect(defaultTrust.candidates.map(skill => skill.name)).toContain("native-helper");

				const untrusted = await discoverRuntimeSkills({
					cwd,
					home,
					source: "user",
					policy: { ...policy, trustUserSkills: false },
				});
				expect(untrusted.candidates.map(skill => skill.name)).not.toContain("native-helper");
				expect(untrusted.candidates.map(skill => skill.name)).not.toContain("custom-helper");
			} finally {
				await safeRm(root, { recursive: true, force: true });
			}
		});

		it("should filter skills with includeSkills glob patterns", async () => {
			// Load all skills from fixtures
			const { skills: allSkills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
			});
			expect(allSkills.length).toBeGreaterThan(0);

			// Filter to only include "valid-skill"
			const { skills: filtered } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				includeSkills: ["valid-skill"],
			});
			expect(filtered).toHaveLength(1);
			expect(filtered[0].name).toBe("valid-skill");
		});

		it("should support glob patterns in includeSkills", async () => {
			const { skills } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				includeSkills: ["valid-*"],
			});
			expect(skills.length).toBeGreaterThan(0);
			expect(skills.every(s => s.name.startsWith("valid-"))).toBe(true);
		});

		it("should return all skills when includeSkills is empty", async () => {
			const { skills: withEmpty } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
				includeSkills: [],
			});
			const { skills: withoutOption } = await loadSkills({
				enableCodexUser: false,
				enableClaudeUser: false,
				enableClaudeProject: false,
				enablePiUser: false,
				enablePiProject: false,
				customDirectories: [fixturesDir],
			});
			expect(withEmpty.length).toBe(withoutOption.length);
		});
	});

	describe("collision handling", () => {
		it("should detect name collisions and keep first skill", async () => {
			// Load from first directory
			const first = await loadSkillsFromDir({
				dir: path.join(collisionFixturesDir, "first"),
				source: "first",
			});

			const second = await loadSkillsFromDir({
				dir: path.join(collisionFixturesDir, "second"),
				source: "second",
			});

			// Both directories should have loaded one skill each
			expect(first.skills).toHaveLength(1);
			expect(second.skills).toHaveLength(1);

			// Both have the same name "calendar"
			expect(first.skills[0].name).toBe("calendar");
			expect(second.skills[0].name).toBe("calendar");

			// Simulate the collision behavior from loadSkills()
			const skillMap = new Map<string, Skill>();
			const collisionWarnings: Array<{ skillPath: string; message: string }> = [];

			for (const skill of first.skills) {
				skillMap.set(skill.name, skill);
			}

			for (const skill of second.skills) {
				const existing = skillMap.get(skill.name);
				if (existing) {
					collisionWarnings.push({
						skillPath: skill.filePath,
						message: `name collision: "${skill.name}" already loaded from ${existing.filePath}`,
					});
				} else {
					skillMap.set(skill.name, skill);
				}
			}

			expect(skillMap.size).toBe(1);
			expect(skillMap.get("calendar")?.source).toBe("first");
			expect(collisionWarnings).toHaveLength(1);
			expect(collisionWarnings[0].message).toContain("name collision");
		});

		it("keeps project scope authoritative across case-variant names", async () => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-case-precedence-skills-"));
			const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-case-precedence-home-"));
			try {
				await fs.mkdir(path.join(tempDir, ".git"));
				const projectDir = path.join(tempDir, ".gjc", "skills", "foo");
				const userDir = path.join(tempHome, ".gjc", "agent", "skills", "Foo");
				await fs.mkdir(projectDir, { recursive: true });
				await fs.mkdir(userDir, { recursive: true });
				const skillFile = (name: string, body: string) =>
					["---", `name: ${name}`, "description: case variant", "---", "", body].join("\n");
				await fs.writeFile(path.join(projectDir, "SKILL.md"), skillFile("foo", "project body"));
				await fs.writeFile(path.join(userDir, "SKILL.md"), skillFile("Foo", "user body"));

				const { skills, warnings } = await loadSkills({ cwd: tempDir, home: tempHome });
				const matches = skills.filter(skill => skill.name.toLowerCase() === "foo");
				expect(matches).toHaveLength(1);
				expect(matches[0]?.source).toBe("native:project");
				expect(matches[0]?.filePath).toBe(path.join(projectDir, "SKILL.md"));
				expect(warnings.some(w => w.message.includes('name collision: "Foo"'))).toBe(true);
			} finally {
				await safeRm(tempDir, { recursive: true, force: true });
				await safeRm(tempHome, { recursive: true, force: true });
			}
		});
	});

	describe("buildSkillPromptMessage", () => {
		it("preserves multi-line and long args in the actual prompt payload and details", async () => {
			const args = [
				"to re-architect our problem banks into source-based architecture, and",
				"make sure gaebal-gajae skill-invocation modal does not truncate skill args,",
				`${"even though we need few lines to use. ".repeat(20)}END`,
			].join("\n");
			const skill = {
				...makeSkill("alpha"),
				content: "---\nname: alpha\ndescription: Alpha\n---\n\n# Alpha\nDo work.",
			};

			const built = await buildSkillPromptMessage(skill, args);

			expect(built.details.args).toBe(args);
			expect(built.message).toContain(`User: ${args}`);
			expect(built.message).toContain("END");
		});
	});
});
