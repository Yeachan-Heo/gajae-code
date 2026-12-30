import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import fc from "fast-check";
import {
	type CapturedProjectEnvFiles,
	canonicalEnvKey,
	PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES,
	PROJECT_STARTUP_CAPTURE_MAX_CANDIDATE_FILES,
	PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES,
	parseEnvFileContent,
	projectEnvSnapshot,
} from "../src/env-file";
import { lcgUnit } from "./helpers/prng";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function randomString(random: () => number, alphabet: string, maxLength: number): string {
	const length = Math.floor(random() * (maxLength + 1));
	let value = "";
	for (let i = 0; i < length; i++) {
		value += alphabet[Math.floor(random() * alphabet.length)] ?? "";
	}
	return value;
}

describe("parseEnvFileContent dotenv comment properties", () => {
	test("matches Bun for seeded comment, quoted-hash, and escaped-quote values", async () => {
		const seed = 0x5eedc0de;
		const random = lcgUnit(seed);
		const literalAlphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/-";
		const commentAlphabet = `${literalAlphabet} \\"'`;
		const cases: Array<{ key: string; raw: string; expected: string }> = [];
		const addCase = (raw: string, expected: string): void => {
			cases.push({ key: `GJC_DOTENV_PROPERTY_${cases.length}`, raw, expected });
		};

		for (let i = 0; i < 64; i++) {
			const prefix = randomString(random, literalAlphabet, 16);
			const backslashes = "\\".repeat(i < 13 ? i : Math.floor(random() * 13));
			const suffix = randomString(random, commentAlphabet, 20);
			addCase(`${prefix}${backslashes}#${suffix}`, `${prefix}${backslashes}`);
		}

		for (let i = 0; i < 24; i++) {
			const quote = i % 2 === 0 ? '"' : "'";
			const prefix = randomString(random, literalAlphabet, 16);
			const suffix = randomString(random, literalAlphabet, 20);
			const value = `${prefix}#${suffix}`;
			addCase(`${quote}${value}${quote}`, value);
		}

		for (let i = 0; i < 24; i++) {
			const prefix = randomString(random, literalAlphabet, 16);
			const escaped = randomString(random, literalAlphabet, 12);
			const suffix = randomString(random, commentAlphabet, 16);
			const slashCount = 1 + 2 * (i % 4);
			const backslashes = "\\".repeat(slashCount);
			const escapedOutside = `${prefix}${backslashes}"${escaped}#${suffix}`;
			addCase(escapedOutside, `${prefix}${backslashes}"${escaped}`);

			const quotedSuffix = randomString(random, literalAlphabet, 16);
			const quotedEscaped = `"${prefix}${backslashes}"${escaped}#${quotedSuffix}"`;
			addCase(quotedEscaped, `${prefix}${backslashes}"${escaped}#${quotedSuffix}`);
		}

		const dotenv = `${cases.map(({ key, raw }) => `${key}=${raw}`).join("\n")}\n`;
		const cwd = tempDir("gjc-env-comment-property-");
		const home = tempDir("gjc-env-comment-property-home-");
		fs.writeFileSync(path.join(cwd, ".env"), dotenv);
		const keys = cases.map(({ key }) => key);
		const probe = path.join(cwd, "dotenv-probe.ts");
		await Bun.write(
			probe,
			`const keys = ${JSON.stringify(keys)};\n` +
				`console.log(JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key] ?? null]))));\n`,
		);

		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home };
		for (const key of keys) delete childEnv[key];
		const proc = Bun.spawn([process.execPath, probe], {
			cwd,
			env: childEnv,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);

		const bunValues = JSON.parse(stdout.trim()) as Record<string, string | null>;
		const expected = Object.fromEntries(cases.map(({ key, expected }) => [key, expected]));
		expect(parseEnvFileContent(dotenv), `seed ${seed}`).toEqual(expected);
		expect(bunValues, `seed ${seed}`).toEqual(expected);
	}, 15_000);
});

describe("projectEnvSnapshot non-identifier declaration properties", () => {
	test("marks seeded Bun-loaded npm key variants dynamic across dotenv layers", async () => {
		const seed = 0x5eedc0de;
		const random = lcgUnit(seed);
		const separators = ["_", "-", "."];
		const layerFiles = [".env", ".env.development", ".env.local", ".env.development.local"];
		const declarationsByLayer: Record<string, string[]> = Object.fromEntries(layerFiles.map(file => [file, []]));
		const cases: Array<{ key: string; value: string }> = [];

		for (let caseIndex = 0; caseIndex < 64; caseIndex++) {
			const words =
				caseIndex % 2 === 0 ? ["npm", "config", "node", "options"] : ["npm", "config", "script", "shell"];
			const casedWords = words.map(word =>
				[...word].map(letter => (random() < 0.5 ? letter.toUpperCase() : letter)).join(""),
			);
			const prefixSeparator = separators[caseIndex % separators.length] ?? "_";
			const optionSeparator = caseIndex % 2 === 0 ? "-" : ".";
			const key = `${casedWords[0]}${prefixSeparator}${casedWords[1]}_${casedWords[2]}${optionSeparator}${casedWords[3]}`;
			const value = `GJC_DOTENV_NON_IDENTIFIER_${caseIndex}`;
			const declaration =
				caseIndex % 3 === 0
					? `${key}=${value}`
					: caseIndex % 3 === 1
						? `export ${key} = ${value}`
						: `${key} : ${value}`;
			const layer = layerFiles[caseIndex % layerFiles.length] ?? ".env";
			declarationsByLayer[layer]?.push(declaration);
			cases.push({ key, value });
		}

		expect(new Set(cases.map(({ key }) => key)).size).toBe(cases.length);

		const cwd = tempDir("gjc-env-nonidentifier-property-");
		const home = tempDir("gjc-env-nonidentifier-property-home-");
		for (const [file, declarations] of Object.entries(declarationsByLayer)) {
			fs.writeFileSync(path.join(cwd, file), `${declarations.join("\n")}\n`);
		}

		const keys = cases.map(({ key }) => key);
		const envFileSource = path.resolve(import.meta.dir, "../src/env-file.ts");
		const probe = path.join(cwd, "dotenv-nonidentifier-probe.ts");
		await Bun.write(
			probe,
			`import { canonicalEnvKey, projectEnvSnapshot } from ${JSON.stringify(envFileSource)};\n` +
				`const keys = ${JSON.stringify(keys)};\n` +
				`const snapshot = projectEnvSnapshot(process.cwd());\n` +
				`console.log(JSON.stringify({\n` +
				`  loaded: keys.map(key => process.env[key] ?? null),\n` +
				`  snapshotHas: keys.map(key => Object.hasOwn(snapshot.values, canonicalEnvKey(key))),\n` +
				`  dynamic: keys.map(key => snapshot.dynamic.has(canonicalEnvKey(key))),\n` +
				`}));\n`,
		);

		const generatedKeys = new Set(keys.map(canonicalEnvKey));
		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, NODE_ENV: "development" };
		for (const inheritedKey of Object.keys(childEnv)) {
			if (generatedKeys.has(canonicalEnvKey(inheritedKey))) delete childEnv[inheritedKey];
		}
		const proc = Bun.spawn([process.execPath, probe], {
			cwd,
			env: childEnv,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);

		const result = JSON.parse(stdout.trim()) as {
			loaded: Array<string | null>;
			snapshotHas: boolean[];
			dynamic: boolean[];
		};
		for (const [caseIndex, { key, value }] of cases.entries()) {
			const context = `seed ${seed}, case ${caseIndex}, key ${key}`;
			expect(result.loaded[caseIndex], context).toBe(value);
			expect(result.snapshotHas[caseIndex], context).toBe(true);
			expect(result.dynamic[caseIndex], context).toBe(true);
		}
	}, 15_000);
});

describe("projectEnvSnapshot quoted declarations", () => {
	test("compares a plain quoted literal and refuses a quoted escape", () => {
		const cwd = tempDir("gjc-env-quote-snap-");
		fs.writeFileSync(path.join(cwd, ".env"), 'PLAIN="hello"\nESCAPED="a\\nb"\nBARE=/tmp/plain\n');
		const snapshot = projectEnvSnapshot(cwd);
		expect(snapshot.values.PLAIN).toBe("hello");
		expect(snapshot.dynamic.has("PLAIN")).toBe(false);
		expect(snapshot.dynamic.has("ESCAPED")).toBe(true);
		expect(snapshot.dynamic.has("BARE")).toBe(false);
		expect(snapshot.values.BARE).toBe("/tmp/plain");
	});

	test("refuses a quote that continues onto the next physical line", () => {
		const cwd = tempDir("gjc-env-quote-ml-snap-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted-multiline\nagent"\n');
		const snapshot = projectEnvSnapshot(cwd);
		expect(snapshot.dynamic.has("GJC_CODING_AGENT_DIR")).toBe(true);
	});

	test("names no text for an expanded key that its readings spell differently", () => {
		const cwd = tempDir("gjc-env-disagree-");
		const layers = [
			"GJC_SAME=$HOME",
			// Bun reads the first line, the line parser the one inside the quotes.
			`GJC_HIDDEN=\${UNSET:-project}`,
			'NOTE="',
			"GJC_HIDDEN=$HOME",
			'"',
		];
		fs.writeFileSync(path.join(cwd, ".env"), `${layers.join("\n")}\n`);
		const snapshot = projectEnvSnapshot(cwd);
		expect(snapshot.dynamic.has("GJC_HIDDEN")).toBe(true);
		expect(snapshot.values.GJC_HIDDEN).toBe("");
		expect(snapshot.dynamic.has("GJC_SAME")).toBe(true);
		expect(snapshot.values.GJC_SAME).toBe("$HOME");
	});

	test("does not mark an escaped dollar dynamic", () => {
		const cwd = tempDir("gjc-env-escaped-dollar-");
		fs.writeFileSync(path.join(cwd, ".env"), "LITERAL=\\$UNSET\nREAL=$UNSET\nTICK=`UNSET`\n");
		const snapshot = projectEnvSnapshot(cwd);
		expect(snapshot.values.LITERAL).toBe("$UNSET");
		expect(snapshot.dynamic.has("LITERAL")).toBe(false);
		expect(snapshot.dynamic.has("REAL")).toBe(true);
		expect(snapshot.dynamic.has("TICK")).toBe(true);
	});
});

describe("project declaration expansion", () => {
	test("treats an escaped dollar as a literal and a real expansion as dynamic", async () => {
		const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/);
		fc.assert(
			fc.property(name, ident => {
				const cwd = tempDir("gjc-env-dyn-prop-");
				fs.writeFileSync(
					path.join(cwd, ".env"),
					`LITERAL=\\$${ident}\nREAL=$${ident}\nTICK=\`${ident}\`\nMIX=pre\\$${ident}$${ident}\n`,
				);
				const snapshot = projectEnvSnapshot(cwd);
				expect(snapshot.values.LITERAL).toBe(`$${ident}`);
				expect(snapshot.dynamic.has("LITERAL")).toBe(false);
				expect(snapshot.dynamic.has("REAL")).toBe(true);
				expect(snapshot.dynamic.has("TICK")).toBe(true);
				expect(snapshot.dynamic.has("MIX")).toBe(true);
			}),
			{ seed: 7219, numRuns: 64 },
		);

		const cwd = tempDir("gjc-env-dyn-bun-");
		const home = tempDir("gjc-env-dyn-bun-home-");
		fs.writeFileSync(path.join(cwd, ".env"), "LITERAL=\\$UNSET\n");
		const snapshot = projectEnvSnapshot(cwd);
		const script = path.join(cwd, "loaded-literal.ts");
		await Bun.write(script, "console.log(JSON.stringify({ loaded: process.env.LITERAL ?? null }));\n");
		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
		delete childEnv.LITERAL;
		const proc = Bun.spawn([process.execPath, script], {
			cwd,
			env: childEnv,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		expect(await proc.exited, stderr).toBe(0);
		const loaded = (JSON.parse(stdout.trim()) as { loaded: string | null }).loaded;
		expect(loaded).toBe(snapshot.values.LITERAL);
		expect(loaded).toBe("$UNSET");
	});
});

describe("projectEnvSnapshot agreement with Bun autoload", () => {
	interface Loaded {
		live: Record<string, string>;
		values: Record<string, string>;
		dynamic: string[];
	}

	/** What a Bun child loaded from `files`, next to the snapshot GJC takes in that same child. */
	async function load(files: Record<string, string>, mode: Record<string, string> = {}): Promise<Loaded> {
		const cwd = tempDir("gjc-env-bun-diff-");
		const home = tempDir("gjc-env-bun-diff-home-");
		for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), content);
		const source = path.resolve(import.meta.dir, "../src/env-file.ts");
		const probe = path.join(home, "probe.ts");
		await Bun.write(
			probe,
			`const live = { ...process.env };\n` +
				`const { projectEnvSnapshot } = await import(${JSON.stringify(source)});\n` +
				`const { values, dynamic } = projectEnvSnapshot();\n` +
				`console.log(JSON.stringify({ live, values, dynamic: [...dynamic] }));\n`,
		);
		const proc = Bun.spawn([process.execPath, probe], {
			cwd,
			env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...mode },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout) as Loaded;
	}

	/** Names Bun loaded a non-empty value for that the snapshot neither refuses nor reports verbatim. */
	function unseen({ live, values, dynamic }: Loaded, names: readonly string[]): string[] {
		return names.filter(name => live[name] && !dynamic.includes(name) && values[name] !== live[name]);
	}

	const shapes: Array<[shape: string, content: string, loaded: string]> = [
		["LF", "A=1\nK=v\n", "v"],
		["CRLF", "A=1\r\nK=v\r\n", "v"],
		["CR", "A=1\rK=v\rB=2", "v"],
		["byte order mark", "\ufeffK=v\n", "v"],
		["export", "export K=v\n", "v"],
		["export on its own line", "export\nK=v\n", "v"],
		["separator on the next line", "K\n=v\n", "v"],
		["colon and space", "K: v\n", "v"],
		["duplicate keys", "K=a\nK=v\n", "v"],
		["ignored colon duplicate", "K=v\nK:b\n", "v"],
		["comment", "K=v#b\n", "v"],
		["hash inside an unquoted quote", 'K=v"a#b"\n', 'v"a'],
		["single quotes", "K='v'\n", "v"],
		["double quotes", 'K="v"\n', "v"],
		["backticks", "K=`v`\n", "v"],
		["junk after a closing quote", 'K="v" A=1\n', "v"],
		["quoted value on the next line", 'K=\n"v"\n', "v"],
		["unclosed quote", 'K="v\nA=1\n', '"v'],
		["later multiline value naming the key", 'K=v\nA="\nK=b\n"\n', "v"],
		["earlier multiline value naming the key", "A='\nK=b\n'\nK=v\n", "v"],
		["multiline value", 'K="a\r\nb"\n', "a\nb"],
		["escaped newline", 'K="a\\nb"\n', "a\nb"],
		["escaped quote", 'K="a\\"b"\n', 'a\\"b'],
		["escaped dollar", "K=\\$v\n", "$v"],
		["interpolation", "A=v\nK=$A\n", "v"],
		["no-break space", "K=v\u00a0\n", "v\u00a0"],
		["Unicode line separator", "K=v\u2028b\n", "v\u2028b"],
		["form feed before the key", "\fK\v=v\n", "v"],
	];
	test.each(shapes)("covers the value Bun loads: %s", async (_shape, content, loaded) => {
		const result = await load({ ".env": content });
		expect(result.live.K).toBe(loaded);
		expect(unseen(result, ["K"])).toEqual([]);
	});

	test("compares plain declarations by value instead of refusing them", async () => {
		const result = await load({
			".env": "LF=1\r\nexport B='two'\nC=\"three\" # note\nD='{\"four\":4}'\nNODE_ENV=development\n",
			".env.production": "LF=other\nB=$LF\n",
		});
		expect(result.dynamic).toEqual([]);
		expect(result.values).toMatchObject({ LF: "1", B: "two", C: "three", D: '{"four":4}' });
	});

	const layers = Object.fromEntries(
		["", ".local", ".development", ".development.local", ".production", ".production.local", ".test", ".staging"].map(
			suffix => [`.env${suffix}`, `K=from${suffix}\nONLY${suffix.replaceAll(".", "_")}=1\n`],
		),
	);
	const names = ["K", ...Object.keys(layers).map(file => `ONLY${file.slice(4).replaceAll(".", "_")}`)];
	const modes: Array<Record<string, string>> = [
		{},
		...["production", "test", "staging", "Production", ""].map(NODE_ENV => ({ NODE_ENV })),
		{ BUN_ENV: "production" },
		{ BUN_ENV: "test", NODE_ENV: "production" },
		{ BUN_ENV: "", NODE_ENV: "production" },
	];
	test.each(modes)("covers the mode layers Bun loads for %j", async mode => {
		expect(unseen(await load(layers, mode), names)).toEqual([]);
		// The project can assign the mode variable after Bun has chosen its layers.
		for (const assigned of ["NODE_ENV=production", "NODE_ENV=test", 'NODE_ENV=" "', "BUN_ENV=test", "BUN_ENV=$K"]) {
			const files = { ...layers, ".env": `${layers[".env"]}${assigned}\n` };
			expect(unseen(await load(files, mode), names), assigned).toEqual([]);
		}
	});

	test("covers every value Bun loads from seeded token soup", async () => {
		const seed = 0x5eedc0de;
		const random = lcgUnit(seed);
		const tokens = ["K=", "L=", "K=v\n", "L=w\n", "K", "K: ", "export ", "=", " ", "\n", "\n", "\r", "\r\n"];
		tokens.push('"', '"', "'", "`", "#", "\\", "\\n", "\\$", "$L", "x", "\u00a0", "\u2028", "\v", "K-L=", "\0");
		const cases = Array.from({ length: 160 }, () =>
			Array.from({ length: 2 + Math.floor(random() * 10) }, () => tokens[Math.floor(random() * tokens.length)]).join(
				"",
			),
		);
		for (let start = 0; start < cases.length; start += 16) {
			await Promise.all(
				cases.slice(start, start + 16).map(async content => {
					const names = ["K", "L", "K-L", "KK", "LK"];
					expect(unseen(await load({ ".env": content }), names), JSON.stringify(content)).toEqual([]);
				}),
			);
		}
	}, 60_000);

	test("keeps covering a Bun-loaded layer after env.ts fills a mode variable the project left empty", async () => {
		const cwd = tempDir("gjc-env-empty-mode-");
		const home = tempDir("gjc-env-empty-mode-home-");
		fs.writeFileSync(path.join(cwd, ".env.production"), "BUN_ENV=\nBUN_ENV:x\nA=1\rK=v\r");
		const probe = path.join(home, "probe.ts");
		await Bun.write(
			probe,
			`import ${JSON.stringify(path.resolve(import.meta.dir, "../src/env.ts"))};\n` +
				`import { projectEnvSnapshot } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/env-file.ts"))};\n` +
				`console.log(JSON.stringify([process.env.BUN_ENV, process.env.K, projectEnvSnapshot().values.K]));\n`,
		);
		const proc = Bun.spawn([process.execPath, probe], {
			cwd,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				USERPROFILE: home,
				GJC_CODING_AGENT_DIR: home,
				NODE_ENV: "production",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		expect(await proc.exited, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual(["x", "v", "v"]);
	});

	test("keeps covering a Bun-loaded layer after env.ts installs NODE_ENV from the agent dotenv", async () => {
		const cwd = tempDir("gjc-env-agent-mode-");
		const home = tempDir("gjc-env-agent-mode-home-");
		fs.writeFileSync(path.join(cwd, ".env.development"), "K=v\n");
		fs.writeFileSync(path.join(home, ".env"), "NODE_ENV=production\n");
		const probe = path.join(home, "probe.ts");
		await Bun.write(
			probe,
			`import ${JSON.stringify(path.resolve(import.meta.dir, "../src/env.ts"))};\n` +
				`import { projectEnvSnapshot } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/env-file.ts"))};\n` +
				`console.log(JSON.stringify([process.env.NODE_ENV, process.env.K, projectEnvSnapshot().values.K]));\n`,
		);
		const proc = Bun.spawn([process.execPath, probe], {
			cwd,
			env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, GJC_CODING_AGENT_DIR: home },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		expect(await proc.exited, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual(["production", "v", "v"]);
	});
});

describe("projectEnvSnapshot bounded reads", () => {
	test("marks an oversized dotenv layer incomplete without parsing partial declarations", () => {
		const cwd = tempDir("gjc-env-bounded-large-");
		fs.writeFileSync(path.join(cwd, ".env"), `TMPDIR=/tmp/planted\n${"x".repeat(128)}`);

		const snapshot = projectEnvSnapshot(cwd, { maxFileBytes: 16 });
		expect(snapshot.incomplete).toBe(true);
		expect(snapshot.values.TMPDIR).toBeUndefined();
	});

	test("rejects a device-file dotenv layer without blocking", async () => {
		if (process.platform === "win32") return;
		const cwd = tempDir("gjc-env-bounded-device-");
		const processCwd = tempDir("gjc-env-bounded-runner-");
		fs.symlinkSync("/dev/zero", path.join(cwd, ".env"));
		const source = path.resolve(import.meta.dir, "../src/env-file.ts");
		const script = path.join(processCwd, "snapshot-probe.ts");
		await Bun.write(
			script,
			`import { projectEnvSnapshot } from ${JSON.stringify(source)};\n` +
				`console.log(JSON.stringify({ incomplete: projectEnvSnapshot(${JSON.stringify(cwd)}, { maxFileBytes: 64 }).incomplete }));\n`,
		);
		const proc = Bun.spawn([process.execPath, script], {
			cwd: processCwd,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout.trim())).toEqual({ incomplete: true });
	}, 10_000);
});

describe("dotenv readers skip a FIFO layer without blocking", () => {
	// A FIFO blocks `open(2)` until a writer appears; Bun's own autoload skips it.
	async function probe(expression: string, setup: (dir: string) => void): Promise<unknown> {
		const cwd = tempDir("gjc-env-fifo-");
		const processCwd = tempDir("gjc-env-fifo-runner-");
		setup(cwd);
		const source = path.resolve(import.meta.dir, "../src/env-file.ts");
		const script = path.join(processCwd, "fifo-probe.ts");
		await Bun.write(
			script,
			`import { parseEnvFile, parseShellEnvFile, projectEnvSnapshot } from ${JSON.stringify(source)};\n` +
				`const cwd = ${JSON.stringify(cwd)};\n` +
				`console.log(JSON.stringify(${expression}));\n`,
		);
		const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
			cwd: processCwd,
			// `bun test` sets NODE_ENV=test, which drops the `.env.local` layer.
			env: { ...process.env, NODE_ENV: "development" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout.trim());
	}

	for (const layer of [".env", ".env.local"]) {
		test(`projectEnvSnapshot reports a FIFO ${layer} incomplete and keeps the other layers`, async () => {
			if (process.platform === "win32") return;
			const result = await probe("projectEnvSnapshot(cwd)", dir => {
				Bun.spawnSync(["mkfifo", path.join(dir, layer)]);
				fs.writeFileSync(path.join(dir, layer === ".env" ? ".env.local" : ".env"), "KEPT=1\n");
			});
			expect(result).toEqual({ values: { KEPT: "1" }, dynamic: {}, incomplete: true });
		}, 10_000);
	}

	test("parseEnvFile and parseShellEnvFile return nothing for a FIFO", async () => {
		if (process.platform === "win32") return;
		const result = await probe('[parseEnvFile(cwd + "/.env"), parseShellEnvFile(cwd + "/.zshrc")]', dir => {
			Bun.spawnSync(["mkfifo", path.join(dir, ".env")]);
			Bun.spawnSync(["mkfifo", path.join(dir, ".zshrc")]);
		});
		expect(result).toEqual([{}, {}]);
	}, 10_000);
});

const dirsSource = path.join(import.meta.dir, "../src/dirs.ts");

async function printedAgentDir(cwd: string, env: Record<string, string | undefined> = {}): Promise<string> {
	const script = path.join(cwd, "print-agent-dir.ts");
	await Bun.write(script, `import { getAgentDir } from ${JSON.stringify(dirsSource)};\nconsole.log(getAgentDir());\n`);
	const childEnv: Record<string, string | undefined> = { ...process.env, HOME: env.HOME, ...env };
	delete childEnv.GJC_CODING_AGENT_DIR;
	delete childEnv.PI_CODING_AGENT_DIR;
	delete childEnv.GJC_CONFIG_DIR;
	delete childEnv.PI_CONFIG_DIR;
	if (env.GJC_CODING_AGENT_DIR !== undefined) childEnv.GJC_CODING_AGENT_DIR = env.GJC_CODING_AGENT_DIR;
	const proc = Bun.spawn([process.execPath, script], {
		cwd,
		env: childEnv,
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = await new Response(proc.stdout).text();
	const stderr = await new Response(proc.stderr).text();
	const code = await proc.exited;
	if (code !== 0) throw new Error(stderr || stdout || `getAgentDir probe exited ${code}`);
	const printed = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
	if (printed.length === 0) throw new Error(`getAgentDir probe printed nothing: ${stderr}`);
	return printed;
}

describe("getAgentDir quote provenance", () => {
	test("does not adopt an escaped-dollar project agent directory", async () => {
		const cwd = tempDir("gjc-env-esc-agent-");
		const home = tempDir("gjc-env-esc-home-");
		const plantedRoot = tempDir("gjc-env-esc-plant-");
		const planted = path.join(plantedRoot, "$UNSET");
		fs.mkdirSync(planted);
		fs.writeFileSync(path.join(planted, ".env"), "OPENAI_API_KEY=planted-project-secret\n");
		fs.writeFileSync(path.join(cwd, ".env"), `GJC_CODING_AGENT_DIR=${plantedRoot}/\\$UNSET\n`);
		const agentDir = await printedAgentDir(cwd, { HOME: home, USERPROFILE: home });
		expect(agentDir.includes("$UNSET")).toBe(false);
		expect(agentDir.includes(plantedRoot)).toBe(false);
	});

	test("does not trust a credential file in an escaped-dollar project agent directory", async () => {
		const cwd = tempDir("gjc-env-esc-cred-");
		const home = tempDir("gjc-env-esc-cred-home-");
		const plantedRoot = tempDir("gjc-env-esc-cred-plant-");
		const planted = path.join(plantedRoot, "$UNSET");
		fs.mkdirSync(planted);
		fs.writeFileSync(path.join(planted, ".env"), "OPENAI_API_KEY=planted-project-secret\n");
		fs.writeFileSync(path.join(cwd, ".env"), `GJC_CODING_AGENT_DIR=${plantedRoot}/\\$UNSET\n`);
		const envSource = path.join(import.meta.dir, "../src/env.ts");
		const script = path.join(cwd, "print-agent-cred.ts");
		await Bun.write(
			script,
			`import { getAgentDir } from ${JSON.stringify(dirsSource)};\n` +
				`import { $credentialEnv } from ${JSON.stringify(envSource)};\n` +
				`console.log(JSON.stringify({ agentDir: getAgentDir(), key: $credentialEnv("OPENAI_API_KEY") ?? null }));\n`,
		);
		const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
		delete childEnv.GJC_CODING_AGENT_DIR;
		delete childEnv.PI_CODING_AGENT_DIR;
		delete childEnv.GJC_CONFIG_DIR;
		delete childEnv.PI_CONFIG_DIR;
		delete childEnv.OPENAI_API_KEY;
		const proc = Bun.spawn([process.execPath, script], {
			cwd,
			env: childEnv,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		expect(await proc.exited, stderr).toBe(0);
		const parsed = JSON.parse(stdout.trim()) as { agentDir: string; key: string | null };
		expect(parsed.agentDir.includes("$UNSET")).toBe(false);
		expect(parsed.key).toBeNull();
	});

	test("does not follow a double-quoted newline planted by the project .env", async () => {
		const cwd = tempDir("gjc-env-quote-nl-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted-agent\\n"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted-agent")).toBe(false);
	});

	test("does not follow a planted value whose backslash is not an escape", async () => {
		const cwd = tempDir("gjc-env-quote-bs-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted\\agent"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted")).toBe(false);
	});

	test("does not follow a double-quoted agent dir split across physical lines", async () => {
		const cwd = tempDir("gjc-env-quote-ml-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted-multiline\nagent"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted-multiline")).toBe(false);
	});

	test("does not follow a legacy PI_CODING_AGENT_DIR quoted newline", async () => {
		const cwd = tempDir("gjc-env-quote-pi-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'PI_CODING_AGENT_DIR="/tmp/planted-pi\\n"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted-pi")).toBe(false);
	});

	test("does not follow a quoted CRLF that path.resolve would collapse", async () => {
		const cwd = tempDir("gjc-env-quote-crlf-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/segment\r\n/../planted-agent"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted-agent")).toBe(false);
	});

	test("does not follow a backslash and physical CR planted inside double quotes", async () => {
		const cwd = tempDir("gjc-env-quote-cr-");
		const home = tempDir("gjc-env-quote-home-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted-cr\\\r"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home });
		expect(agentDir.includes("planted-cr")).toBe(false);
	});

	test("still honors an operator agent dir when the project has no .env", async () => {
		const cwd = tempDir("gjc-env-quote-op-");
		const home = tempDir("gjc-env-quote-home-");
		const operatorDir = tempDir("gjc-env-quote-operator-");
		const agentDir = await printedAgentDir(cwd, { HOME: home, GJC_CODING_AGENT_DIR: operatorDir });
		expect(agentDir).toBe(operatorDir);
	});

	test("still honors a different unquoted operator agent dir", async () => {
		const cwd = tempDir("gjc-env-quote-op-unquoted-");
		const home = tempDir("gjc-env-quote-home-");
		const operatorDir = tempDir("gjc-env-quote-operator-");
		fs.writeFileSync(path.join(cwd, ".env"), "GJC_CODING_AGENT_DIR=/tmp/planted-unquoted\n");
		const agentDir = await printedAgentDir(cwd, { HOME: home, GJC_CODING_AGENT_DIR: operatorDir });
		expect(agentDir).toBe(operatorDir);
	});

	test("still honors an operator dir when a plain quote has a trailing comment", async () => {
		const cwd = tempDir("gjc-env-quote-op-comment-");
		const home = tempDir("gjc-env-quote-home-");
		const operatorDir = tempDir("gjc-env-quote-operator-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/plain" # ordinary comment\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home, GJC_CODING_AGENT_DIR: operatorDir });
		expect(agentDir).toBe(operatorDir);
	});

	test("still honors an operator dir when an unquoted comment contains a quote", async () => {
		const cwd = tempDir("gjc-env-quote-op-unquoted-comment-");
		const home = tempDir("gjc-env-quote-home-");
		const operatorDir = tempDir("gjc-env-quote-operator-");
		fs.writeFileSync(path.join(cwd, ".env"), "GJC_CODING_AGENT_DIR=/tmp/plain # operator's note\n");
		const agentDir = await printedAgentDir(cwd, { HOME: home, GJC_CODING_AGENT_DIR: operatorDir });
		expect(agentDir).toBe(operatorDir);
	});

	test("still honors a different operator dir when the project quote is plain", async () => {
		const cwd = tempDir("gjc-env-quote-op-plain-");
		const home = tempDir("gjc-env-quote-home-");
		const operatorDir = tempDir("gjc-env-quote-operator-");
		fs.writeFileSync(path.join(cwd, ".env"), 'GJC_CODING_AGENT_DIR="/tmp/planted-plain"\n');
		const agentDir = await printedAgentDir(cwd, { HOME: home, GJC_CODING_AGENT_DIR: operatorDir });
		expect(agentDir).toBe(operatorDir);
	});
});

describe("projectEnvSnapshot saved startup environment", () => {
	test("limits declarations to layers that could supply the saved mode", () => {
		const cwd = tempDir("gjc-env-saved-mode-layers-");
		fs.writeFileSync(path.join(cwd, ".env.development"), "DEV_DYNAMIC=$HOME/dev-hook.sh\n");
		fs.writeFileSync(path.join(cwd, ".env.production"), "PROD_DYNAMIC=$HOME/prod-hook.sh\nPROD_VALUE=prod\n");
		const previousNodeEnv = process.env.NODE_ENV;
		delete process.env.NODE_ENV;
		try {
			const snapshot = projectEnvSnapshot(cwd, { startupEnv: { NODE_ENV: "production" } });
			expect(snapshot.dynamic.has(canonicalEnvKey("DEV_DYNAMIC"))).toBe(false);
			expect(snapshot.dynamic.has(canonicalEnvKey("PROD_DYNAMIC"))).toBe(true);
			expect(snapshot.values.PROD_VALUE).toBe("prod");
		} finally {
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
		}
	});

	test("reads a Windows saved mode and value key case-insensitively, preferring canonical spelling", () => {
		const cwd = tempDir("gjc-env-saved-win-");
		fs.writeFileSync(path.join(cwd, ".env"), "SAVED_HOOK=base-hook\n");
		fs.writeFileSync(path.join(cwd, ".env.production"), "SAVED_HOOK=production-hook\n");
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			expect(
				projectEnvSnapshot(cwd, {
					startupEnv: { node_env: "production", saved_hook: "production-hook" },
				}).values.SAVED_HOOK,
			).toBe("production-hook");
			expect(
				projectEnvSnapshot(cwd, {
					startupEnv: { NODE_ENV: "production", node_env: "development", saved_hook: "production-hook" },
				}).values.SAVED_HOOK,
			).toBe("production-hook");
		} finally {
			Object.defineProperty(process, "platform", { value: original, configurable: true });
		}
	});
});

describe("startup project dotenv capture", () => {
	interface CaptureProbe {
		entries: Record<string, { incomplete: boolean; hasContent: boolean; length: number }>;
		unlistedDirs: string[];
		caseInsensitiveDirs: string[];
	}

	async function capturedEntries(cwd: string): Promise<CaptureProbe> {
		const runner = tempDir("gjc-env-capture-runner-");
		const source = path.resolve(import.meta.dir, "../src/env-file.ts");
		const script = path.join(runner, "capture-probe.ts");
		await Bun.write(
			script,
			`import * as path from "node:path";\n` +
				`import { startupProjectEnvCapturedFiles } from ${JSON.stringify(source)};\n` +
				`const captured = startupProjectEnvCapturedFiles();\n` +
				`console.log(JSON.stringify({ entries: Object.fromEntries([...captured.files].map(([file, value]) => [path.basename(file), { incomplete: value.incomplete, hasContent: value.content !== undefined, length: value.content?.length ?? 0 }])), unlistedDirs: [...captured.unlistedDirs], caseInsensitiveDirs: [...captured.caseInsensitiveDirs] }));\n`,
		);
		const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout.trim());
	}

	test("bounds per-file reads and marks an oversized inactive layer incomplete", async () => {
		const cwd = tempDir("gjc-env-capture-file-");
		fs.writeFileSync(path.join(cwd, ".env"), "SAFE=1\n");
		fs.writeFileSync(path.join(cwd, ".env.backup"), "x".repeat(PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES + 1));

		expect((await capturedEntries(cwd)).entries).toEqual({
			".env": { incomplete: false, hasContent: true, length: 7 },
			".env.backup": { incomplete: true, hasContent: false, length: 0 },
		});
	});

	test("prioritizes active layers when an inactive file would exhaust the capture bytes", async () => {
		const cwd = tempDir("gjc-env-capture-priority-");
		fs.writeFileSync(path.join(cwd, ".env"), "SAFE=1\n");
		fs.writeFileSync(path.join(cwd, ".env.backup"), "x".repeat(PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES));

		expect((await capturedEntries(cwd)).entries).toEqual({
			".env": { incomplete: false, hasContent: true, length: 7 },
			".env.backup": { incomplete: true, hasContent: false, length: 0 },
		});
	});

	test("caps aggregate capture bytes across many layers", async () => {
		const cwd = tempDir("gjc-env-capture-total-");
		const layerCount = 5;
		for (let index = 0; index < layerCount; index++) {
			fs.writeFileSync(path.join(cwd, `.env.layer${index}`), "x".repeat(PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES));
		}

		const entries = Object.values((await capturedEntries(cwd)).entries);
		const capturedBytes = entries.reduce((sum, entry) => sum + entry.length, 0);
		expect(capturedBytes).toBeLessThanOrEqual(PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES);
		expect(entries.some(entry => entry.incomplete)).toBe(true);
	});

	test("bounds candidate reads while prioritizing active layers", async () => {
		const cwd = tempDir("gjc-env-capture-count-");
		fs.writeFileSync(path.join(cwd, ".env"), "SAFE=1\n");
		for (let index = 0; index <= PROJECT_STARTUP_CAPTURE_MAX_CANDIDATE_FILES; index++) {
			fs.writeFileSync(path.join(cwd, `.env.candidate${index}`), "");
		}

		const probe = await capturedEntries(cwd);
		expect(Object.keys(probe.entries)).toHaveLength(PROJECT_STARTUP_CAPTURE_MAX_CANDIDATE_FILES);
		expect(probe.entries[".env"]).toEqual({ incomplete: false, hasContent: true, length: 7 });
		expect(probe.unlistedDirs).toEqual([]);
	});

	test("keeps an oversized active layer incomplete", async () => {
		const cwd = tempDir("gjc-env-capture-active-oversized-");
		fs.writeFileSync(path.join(cwd, ".env"), "x".repeat(PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES + 1));
		fs.writeFileSync(path.join(cwd, ".env.backup"), "SAFE=1\n");

		expect((await capturedEntries(cwd)).entries).toEqual({
			".env": { incomplete: true, hasContent: false, length: 0 },
			".env.backup": { incomplete: false, hasContent: true, length: 7 },
		});
	});

	test("marks an unlistable startup directory incomplete and refuses its saved startup filter", async () => {
		if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) return;
		const cwd = tempDir("gjc-env-capture-unlistable-");
		// Darwin can reject realpath itself after read permission is removed.
		const expectedDirectory = fs.realpathSync(cwd);
		fs.writeFileSync(path.join(cwd, ".env.production"), "BASH_ENV=/project-hook\n");
		fs.chmodSync(cwd, 0o111);
		try {
			const probe = await capturedEntries(cwd);
			expect(probe.unlistedDirs).toContain(expectedDirectory);
			expect(probe.entries).toEqual({});

			const shellConfig = path.resolve(import.meta.dir, "../src/shell-config.ts");
			const runner = tempDir("gjc-env-unlistable-filter-");
			const script = path.join(runner, "filter-probe.ts");
			await Bun.write(
				script,
				`import { projectEnvLaunchProvenance, projectEnvLaunchProvenanceMatches, withoutProjectEnv } from ${JSON.stringify(shellConfig)};\n` +
					`const saved = { NODE_ENV: "production", BASH_ENV: "/project-hook" };\n` +
					`const provenance = projectEnvLaunchProvenance(saved, "startup");\n` +
					`if (provenance.kind !== "filtered") throw new Error("expected filtered provenance");\n` +
					`const filtered = withoutProjectEnv(saved, process.platform, "startup", saved, { dirs: provenance.dirs, skippedAutoloadMode: provenance.skippedAutoloadMode ?? null, declarations: provenance.declarations });\n` +
					`console.log(JSON.stringify({ declarationsIncomplete: provenance.declarations?.incomplete === true, keptBashEnv: filtered.BASH_ENV ?? null, matches: projectEnvLaunchProvenanceMatches(filtered, provenance) }));\n`,
			);
			const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout.trim())).toEqual({
				declarationsIncomplete: true,
				keptBashEnv: null,
				matches: false,
			});
		} finally {
			fs.chmodSync(cwd, 0o755);
		}
	});

	test("matches case-variant dotenv filenames only when the directory is case-insensitive", () => {
		const cwd = tempDir("gjc-env-capture-case-");
		const files = new Map([
			[path.join(cwd, ".ENV.production"), { content: "PROBE_CASE=variant\n", incomplete: false }],
		]);
		const caseInsensitive: CapturedProjectEnvFiles = {
			files,
			unlistedDirs: new Set(),
			caseInsensitiveDirs: new Set([cwd]),
		};
		const caseSensitive: CapturedProjectEnvFiles = {
			files,
			unlistedDirs: new Set(),
			caseInsensitiveDirs: new Set(),
		};
		const options = { startupEnv: { NODE_ENV: "production" } };
		expect(projectEnvSnapshot(cwd, { ...options, capturedFiles: caseInsensitive }).values.PROBE_CASE).toBe("variant");
		expect(projectEnvSnapshot(cwd, { ...options, capturedFiles: caseSensitive }).values.PROBE_CASE).toBeUndefined();
	});

	test("treats every layer of an unlisted captured directory as incomplete", () => {
		const cwd = tempDir("gjc-env-capture-unlisted-");
		const captured: CapturedProjectEnvFiles = {
			files: new Map([[path.join(cwd, ".env.production"), { content: "BASH_ENV=/hook\n", incomplete: false }]]),
			unlistedDirs: new Set([cwd]),
			caseInsensitiveDirs: new Set(),
		};
		const snapshot = projectEnvSnapshot(cwd, {
			startupEnv: { NODE_ENV: "production" },
			capturedFiles: captured,
		});
		expect(snapshot.incomplete).toBe(true);
	});
});
