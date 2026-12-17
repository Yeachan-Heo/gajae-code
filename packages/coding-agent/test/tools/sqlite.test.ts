import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "../../src/tools/renderers";
import * as Utils from "@gajae-code/utils";
import { Settings } from "../../src/config/settings";
import { ReadTool } from "../../src/tools/read";
import { formatBytes, replaceTabs } from "../../src/tools/render-utils";
import {
	enforceSqliteQueryOnly,
	executeReadQuery,
	parseSqlitePathCandidates,
	parseSqliteSelector,
	renderRow,
	renderTable,
} from "../../src/tools/sqlite-reader";
import { WriteTool } from "../../src/tools/write";

const hostileSqliteSchemaName = "SqlItE_hostile_fixture";
const ordinaryHostileTableName = "ordinary_hostile_table";
const hostileSchemaNameOccurrences = 3;

type ToolTextResult = {
	content: Array<{ type: string; text?: string }>;
};

type SessionLike = ConstructorParameters<typeof ReadTool>[0];

function getText(result: ToolTextResult): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

function createSession(cwd: string, overrides: Partial<SessionLike> = {}): SessionLike {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	} as SessionLike;
}

function createFixtureDatabase(dbPath: string): void {
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE users (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				email TEXT NOT NULL,
				status TEXT NOT NULL,
				created INTEGER NOT NULL
			);
			CREATE TABLE slugs (
				slug TEXT PRIMARY KEY,
				title TEXT NOT NULL
			);
			CREATE TABLE notes (
				body TEXT NOT NULL
			);
			CREATE TABLE composite (
				team_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				value TEXT NOT NULL,
				PRIMARY KEY (team_id, user_id)
			);
			CREATE TABLE wide_rows (
				id INTEGER PRIMARY KEY,
				payload TEXT NOT NULL
			);
			CREATE TABLE sqlitefoo (
				id INTEGER PRIMARY KEY,
				label TEXT NOT NULL
			);
			CREATE TABLE sqliteXtable (
				id INTEGER PRIMARY KEY,
				label TEXT NOT NULL
			);
		`);

		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Alice",
			"alice@example.com",
			"active",
			1,
		);
		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Bob",
			"bob@example.com",
			"inactive",
			2,
		);
		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Carol",
			"carol@example.com",
			"active",
			3,
		);
		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Dave",
			"dave@example.com",
			"inactive",
			4,
		);
		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Eve",
			"eve@example.com",
			"active",
			5,
		);
		db.prepare("INSERT INTO users (name, email, status, created) VALUES (?, ?, ?, ?)").run(
			"Frank",
			"frank@example.com",
			"active",
			6,
		);

		db.prepare("INSERT INTO slugs (slug, title) VALUES (?, ?)").run("welcome", "Welcome");
		db.prepare("INSERT INTO slugs (slug, title) VALUES (?, ?)").run("about", "About");

		db.prepare("INSERT INTO notes (body) VALUES (?)").run("First note");
		db.prepare("INSERT INTO notes (body) VALUES (?)").run("Second note");
		db.prepare("INSERT INTO notes (body) VALUES (?)").run("Third; note");

		db.prepare("INSERT INTO composite (team_id, user_id, value) VALUES (?, ?, ?)").run(1, 2, "pair");
		db.prepare("INSERT INTO wide_rows (id, payload) VALUES (?, ?)").run(1, "x".repeat(320));
		db.prepare("INSERT INTO sqlitefoo (id, label) VALUES (?, ?)").run(1, "legal foo");
		db.prepare("INSERT INTO sqliteXtable (id, label) VALUES (?, ?)").run(1, "legal X table");
	} finally {
		db.close();
	}
}

async function createHostileSqliteSchemaRow(dbPath: string): Promise<void> {
	if (ordinaryHostileTableName.length !== hostileSqliteSchemaName.length) {
		throw new Error("Hostile SQLite schema names must have equal byte lengths");
	}

	const db = new Database(dbPath);
	try {
		db.run(`CREATE TABLE ${ordinaryHostileTableName} (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`);
		db.prepare(`INSERT INTO ${ordinaryHostileTableName} (id, label) VALUES (?, ?)`).run(1, "hostile");
	} finally {
		db.close();
	}

	const sourceBytes = new TextEncoder().encode(ordinaryHostileTableName);
	const targetBytes = new TextEncoder().encode(hostileSqliteSchemaName);
	if (sourceBytes.length !== 22 || targetBytes.length !== 22) {
		throw new Error("Hostile SQLite schema names must be 22 ASCII bytes");
	}

	const databaseBytes = new Uint8Array(await Bun.file(dbPath).arrayBuffer());
	let replacementCount = 0;
	for (let offset = 0; offset <= databaseBytes.length - sourceBytes.length; offset += 1) {
		if (sourceBytes.every((byte, index) => databaseBytes[offset + index] === byte)) {
			databaseBytes.set(targetBytes, offset);
			replacementCount += 1;
			offset += sourceBytes.length - 1;
		}
	}

	if (replacementCount !== hostileSchemaNameOccurrences) {
		throw new Error(
			`Expected exactly ${hostileSchemaNameOccurrences} hostile SQLite schema name replacements; found ${replacementCount}`,
		);
	}
	await Bun.write(dbPath, databaseBytes);
}
function readUserEmail(dbPath: string, id: number): string | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.prepare<{ email: string }, [number]>("SELECT email FROM users WHERE id = ?").get(id);
		return row?.email ?? null;
	} finally {
		db.close();
	}
}

function readUserCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.prepare<{ count: number }, []>("SELECT COUNT(*) AS count FROM users").get()?.count ?? 0;
	} finally {
		db.close();
	}
}

function readUserByEmail(dbPath: string, email: string): { name: string; email: string } | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.prepare<{ name: string; email: string }, [string]>("SELECT name, email FROM users WHERE email = ?")
			.get(email);
	} finally {
		db.close();
	}
}

describe("SQLite tool support", () => {
	let tmpDir: string;
	let sqlitePath: string;
	let sqliteDbPath: string;
	let invalidDbPath: string;
	let readTool: ReadTool;
	let writeTool: WriteTool;
	let originalEditVariant: string | undefined;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sqlite-tool-test-"));
		sqlitePath = path.join(tmpDir, "app.sqlite");
		sqliteDbPath = path.join(tmpDir, "app.db");
		invalidDbPath = path.join(tmpDir, "thumbs.db");
		originalEditVariant = Bun.env.PI_EDIT_VARIANT;
		Bun.env.PI_EDIT_VARIANT = "replace";

		createFixtureDatabase(sqlitePath);
		await fs.copyFile(sqlitePath, sqliteDbPath);
		await Bun.write(invalidDbPath, "not sqlite\nstill text\n");

		const session = createSession(tmpDir);
		readTool = new ReadTool(session);
		writeTool = new WriteTool(session);
	});

	afterEach(async () => {
		if (originalEditVariant === undefined) {
			delete Bun.env.PI_EDIT_VARIANT;
		} else {
			Bun.env.PI_EDIT_VARIANT = originalEditVariant;
		}
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses SQLite path candidates at the extension boundary", () => {
		expect(parseSqlitePathCandidates("data/app.db:users?limit=5")).toEqual([
			{
				sqlitePath: "data/app.db",
				subPath: "users",
				queryString: "limit=5",
			},
		]);
		expect(parseSqlitePathCandidates("data/app.sqlite")).toEqual([
			{
				sqlitePath: "data/app.sqlite",
				subPath: "",
				queryString: "",
			},
		]);
	});

	it("parses SQLite selectors for row, query, and raw modes", () => {
		expect(parseSqliteSelector("users:42", "")).toEqual({ kind: "row", table: "users", key: "42" });
		expect(parseSqliteSelector("users", "limit=2&offset=3&order=created:desc")).toEqual({
			kind: "query",
			table: "users",
			limit: 2,
			offset: 3,
			order: "created:desc",
			where: undefined,
		});
		expect(parseSqliteSelector("", "q=SELECT+1")).toEqual({ kind: "raw", sql: "SELECT 1" });
	});

	it("accepts exactly one explicit SELECT statement for raw reads", async () => {
		const result = await readTool.execute("sqlite-raw-select", {
			path: `${sqlitePath}?${new URLSearchParams({ q: "SELECT name FROM users WHERE id = 1;" })}`,
		});
		expect(getText(result)).toContain("Alice");
		expect(parseSqliteSelector("", new URLSearchParams({ q: "SELECT ';' AS value" }).toString())).toEqual({
			kind: "raw",
			sql: "SELECT ';' AS value",
		});
	});

	it("rejects non-SELECT and compound raw statements before execution", async () => {
		const escapedPath = path.join(tmpDir, "escaped.sqlite");
		for (const sql of [
			"WITH rows AS (SELECT 1) SELECT * FROM rows",
			"VALUES (1)",
			"PRAGMA table_info(users)",
			`ATTACH DATABASE '${escapedPath}' AS escaped`,
			"VACUUM",
			"CREATE TABLE escaped(value TEXT)",
			"INSERT INTO users (name, email, status, created) VALUES ('X', 'x@example.com', 'active', 7)",
			"UPDATE users SET name = 'X'",
			"DELETE FROM users",
			"SELECT 1; DELETE FROM users",
			"SELECT 1\0; DELETE FROM users",
			"-- comment\nSELECT 1",
			"SELECT 1 /* comment */",
		]) {
			await expect(
				readTool.execute("sqlite-raw-rejected", {
					path: `${sqlitePath}?${new URLSearchParams({ q: sql })}`,
				}),
			).rejects.toThrow(/exactly one explicit SELECT/i);
		}
		expect(await fs.exists(escapedPath)).toBe(false);
		expect(readUserCount(sqlitePath)).toBe(6);
	});

	it("rechecks raw query invariants at execution and enables query-only defense", () => {
		const db = new Database(sqlitePath, { strict: true });
		try {
			expect(() => executeReadQuery(db, "DELETE FROM users")).toThrow(/exactly one explicit SELECT/i);
			enforceSqliteQueryOnly(db);
			expect(() => db.run("DELETE FROM users")).toThrow(/read.?only/i);
		} finally {
			db.close();
		}
		expect(readUserCount(sqlitePath)).toBe(6);
	});
	it("requires complete decimal integers for SQLite pagination", () => {
		for (const value of ["2.5", "2rows", "2e1", "0x10"]) {
			expect(() => parseSqliteSelector("users", `limit=${value}`)).toThrow(
				`SQLite limit must be a positive integer; got '${value}'`,
			);
			expect(() => parseSqliteSelector("users", `offset=${value}`)).toThrow(
				`SQLite offset must be a non-negative integer; got '${value}'`,
			);
		}

		expect(parseSqliteSelector("users", "limit=1&offset=0")).toEqual({
			kind: "query",
			table: "users",
			limit: 1,
			offset: 0,
			order: undefined,
			where: undefined,
		});
		expect(parseSqliteSelector("users", "limit=500&offset=0")).toEqual({
			kind: "query",
			table: "users",
			limit: 500,
			offset: 0,
			order: undefined,
			where: undefined,
		});
	});

	it("lists tables for a .sqlite database and excludes sqlite internal tables", async () => {
		const result = await readTool.execute("sqlite-list", { path: sqlitePath });
		const text = getText(result);

		expect(text).toContain("users (6 rows)");
		expect(text).toContain("slugs (2 rows)");
		expect(text).toContain("notes (3 rows)");
		expect(text).not.toContain("sqlite_sequence");
	});

	it("lists and reads legal tables whose names start with sqlite", async () => {
		const list = getText(await readTool.execute("sqlite-legal-list", { path: sqlitePath }));
		expect(list).toContain("sqlitefoo (1 rows)");
		expect(list).toContain("sqliteXtable (1 rows)");

		const schema = getText(await readTool.execute("sqlite-legal-schema", { path: `${sqlitePath}:sqlitefoo` }));
		expect(schema).toContain("CREATE TABLE sqlitefoo");
		expect(schema).toContain("Sample rows:");
		expect(schema).toContain("legal foo");

		const page = getText(
			await readTool.execute("sqlite-legal-page", { path: `${sqlitePath}:sqlitefoo?limit=1&offset=0` }),
		);
		expect(page).toContain("legal foo");
		expect(page).toMatch(/\|\s*1\s*\|/);

		const query = getText(
			await readTool.execute("sqlite-legal-query", {
				path: `${sqlitePath}:sqlitefoo?where=label='legal foo'&limit=1`,
			}),
		);
		expect(query).toContain("legal foo");
		expect(query).toMatch(/\|\s*1\s*\|/);

		expect(getText(await readTool.execute("sqlite-legal-foo", { path: `${sqlitePath}:sqlitefoo:1` }))).toContain(
			"label: legal foo",
		);
		expect(getText(await readTool.execute("sqlite-legal-X", { path: `${sqlitePath}:sqliteXtable:1` }))).toContain(
			"label: legal X table",
		);
	});

	it("allows planned and executed writes to legal sqlite-prefixed tables", async () => {
		const planWriteTool = new WriteTool(
			createSession(tmpDir, {
				getPlanModeState: () => ({ enabled: true, planFilePath: path.join(tmpDir, "plan.md") }),
			}),
		);
		await expect(
			planWriteTool.execute("sqlite-legal-plan", {
				path: `${sqlitePath}:sqlitefoo:1`,
				content: "{ label: 'blocked by plan' }",
			}),
		).rejects.toThrow(/Plan mode/i);

		await writeTool.execute("sqlite-legal-execute", {
			path: `${sqlitePath}:sqlitefoo:1`,
			content: "{ label: 'updated legal foo' }",
		});
		expect(
			getText(await readTool.execute("sqlite-legal-write-proof", { path: `${sqlitePath}:sqlitefoo:1` })),
		).toContain("label: updated legal foo");
	});

	it("denies sqlite_sequence reads and every write operation before mutation", async () => {
		const db = new Database(sqlitePath, { readonly: true });
		const sequenceBefore = db
			.prepare<{ name: string; seq: number }, []>("SELECT name, seq FROM sqlite_sequence")
			.get();
		db.close();
		expect(sequenceBefore).toEqual({ name: "users", seq: 6 });

		await expect(readTool.execute("sqlite-sequence-read", { path: `${sqlitePath}:sqlite_sequence` })).rejects.toThrow(
			/not found/i,
		);
		for (const [operation, pathSuffix, content] of [
			["insert", "", "{ name: 'users', seq: 7 }"],
			["update", ":1", "{ seq: 7 }"],
			["delete", ":1", ""],
		] as const) {
			await expect(
				writeTool.execute(`sqlite-sequence-${operation}`, {
					path: `${sqlitePath}:sqlite_sequence${pathSuffix}`,
					content,
				}),
			).rejects.toThrow(/not found/i);
		}

		const verificationDb = new Database(sqlitePath, { readonly: true });
		const sequenceAfter = verificationDb
			.prepare<{ name: string; seq: number }, []>("SELECT name, seq FROM sqlite_sequence")
			.get();
		verificationDb.close();
		expect(sequenceAfter).toEqual(sequenceBefore);
	});

	it("denies mixed-case sqlite schema rows after reopening the hostile fixture", async () => {
		await createHostileSqliteSchemaRow(sqlitePath);

		const db = new Database(sqlitePath, { readonly: true });
		const hostileRow = db
			.prepare<{ name: string; sql: string }, [string]>(
				"SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
			)
			.get(hostileSqliteSchemaName);
		db.close();
		expect(hostileRow).toEqual({
			name: hostileSqliteSchemaName,
			sql: `CREATE TABLE ${hostileSqliteSchemaName} (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`,
		});

		expect(getText(await readTool.execute("sqlite-hostile-list", { path: sqlitePath }))).not.toContain(
			hostileSqliteSchemaName,
		);
		await expect(
			readTool.execute("sqlite-hostile-read", { path: `${sqlitePath}:${hostileSqliteSchemaName}:1` }),
		).rejects.toThrow(/not found/i);
		await expect(
			writeTool.execute("sqlite-hostile-write", {
				path: `${sqlitePath}:${hostileSqliteSchemaName}:1`,
				content: "{ label: 'blocked' }",
			}),
		).rejects.toThrow(/not found/i);
	});

	it("lists tables for a .db database when the magic bytes match SQLite", async () => {
		const result = await readTool.execute("sqlite-db-list", { path: sqliteDbPath });
		expect(getText(result)).toContain("users (6 rows)");
	});

	it("falls through to plain file reading for non-SQLite .db files", async () => {
		const result = await readTool.execute("sqlite-invalid-db", { path: invalidDbPath });
		expect(getText(result)).toContain("not sqlite");
	});

	it("shows table schema and sample rows", async () => {
		const result = await readTool.execute("sqlite-schema", { path: `${sqlitePath}:users` });
		const text = getText(result);

		expect(text).toContain("CREATE TABLE users");
		expect(text).toContain("Sample rows:");
		expect(text).toContain("Alice");
	});

	it("returns a row by integer primary key", async () => {
		const result = await readTool.execute("sqlite-row-int", { path: `${sqlitePath}:users:2` });
		const text = getText(result);

		expect(text).toContain("id: 2");
		expect(text).toContain("name: Bob");
		expect(text).toContain("email: bob@example.com");
	});

	it("returns a row by text primary key", async () => {
		const result = await readTool.execute("sqlite-row-text", { path: `${sqlitePath}:slugs:welcome` });
		const text = getText(result);

		expect(text).toContain("slug: welcome");
		expect(text).toContain("title: Welcome");
	});

	it("falls back to ROWID lookups for tables without a declared primary key", async () => {
		const result = await readTool.execute("sqlite-row-rowid", { path: `${sqlitePath}:notes:1` });
		expect(getText(result)).toContain("body: First note");
	});

	it("errors on composite primary key row lookups", async () => {
		await expect(readTool.execute("sqlite-row-composite", { path: `${sqlitePath}:composite:1` })).rejects.toThrow(
			/composite primary key/i,
		);
	});

	it("supports pagination and includes a continuation hint", async () => {
		const result = await readTool.execute("sqlite-page", { path: `${sqlitePath}:users?limit=2&offset=1` });
		const text = getText(result);

		expect(text).toContain("Bob");
		expect(text).toContain("Carol");
		expect(text).not.toContain("Alice");
		expect(text).toContain("append :users?limit=2&offset=3 to the database path to continue");
	});

	it("supports where and order via the path selector", async () => {
		const result = await readTool.execute("sqlite-sel-query", {
			path: `${sqlitePath}:users?where=status='active'&order=created:desc&limit=2`,
		});
		const text = getText(result);

		expect(text).toContain("Frank");
		expect(text).toContain("Eve");
		expect(text).not.toContain("Bob");
	});

	it("rejects where= clauses that try to bypass pagination", () => {
		expect(() => parseSqliteSelector("users", "where=1=1 LIMIT 1000000 --&limit=2&offset=0")).toThrow(
			/comments or statement terminators/i,
		);
		expect(() => parseSqliteSelector("users", "where=status='active' LIMIT 1")).toThrow(/LIMIT\/OFFSET\/UNION/i);
		expect(() => parseSqliteSelector("users", "where=1=1; DROP TABLE users")).toThrow(
			/comments or statement terminators/i,
		);
	});

	it("allows semicolons inside quoted SQLite where string literals", async () => {
		const result = await readTool.execute("sqlite-sel-semicolon-literal", {
			path: `${sqlitePath}:notes?where=body LIKE '%;%'&limit=5`,
		});
		const text = getText(result);

		expect(text).toContain("Third; note");
	});

	it("rejects SQLite where clauses that try to override pagination control syntax", async () => {
		await expect(
			readTool.execute("sqlite-where-pagination-bypass", {
				path: `${sqlitePath}:users?where=1=1 LIMIT 1000000 --&limit=2&offset=0`,
			}),
		).rejects.toThrow(/comments or statement terminators/i);
	});

	it("rejects mutating raw queries at the selector boundary", async () => {
		await expect(
			readTool.execute("sqlite-raw-write", {
				path: `${sqlitePath}?q=INSERT+INTO+users+(name,email,status,created)+VALUES+('X','x@example.com','active',7)`,
			}),
		).rejects.toThrow(/exactly one explicit SELECT/i);
	});

	it("rejects table names that do not exist instead of interpolating them", async () => {
		await expect(
			readTool.execute("sqlite-injection-table", { path: `${sqlitePath}:users;DROP TABLE users;` }),
		).rejects.toThrow(/not found/i);
	});

	it("truncates wide rows to the configured table width and says how to see full values", () => {
		const meta = { totalCount: 2, offset: 0, limit: 20, table: "wide_rows", dbPath: sqlitePath };
		const rendered = renderTable(
			["id", "payload"],
			[
				{ id: 1, payload: "x".repeat(320) },
				{ id: 2, payload: "y".repeat(320) },
			],
			meta,
		);

		for (const line of rendered.split("\n")) {
			expect(Bun.stringWidth(line)).toBeLessThanOrEqual(120);
		}
		expect(rendered.split("\n").at(-1)).toBe(
			"[Some cells were truncated; narrow the query to one row for full values (:table:key needs a one-column key or rowid)]",
		);

		const fitting = renderTable(
			["id", "payload"],
			[
				{ id: 1, payload: "short" },
				{ id: 2, payload: "also short" },
			],
			meta,
		);
		expect(fitting).not.toContain("truncated");
	});

	it("shows a single row whose cells do not fit as a record with full values", async () => {
		const result = await readTool.execute("sqlite-raw-single-wide-row", {
			path: `${sqlitePath}?q=SELECT id, payload FROM wide_rows WHERE id = 1`,
		});

		expect(getText(result)).toBe(`id: 1\npayload: ${"x".repeat(320)}`);
	});

	it("keeps multi-line wide text intact in a single-row result", () => {
		const body = `[결제 완료]\n예약번호: 1470\n${"예약 구분 상세 안내 ".repeat(20)}끝`;
		const rendered = renderTable(["message_id", "body"], [{ message_id: 7, body }], {
			totalCount: 1,
			offset: 0,
			limit: 1,
			table: "query",
			dbPath: sqlitePath,
		});

		expect(rendered).toBe(`message_id: 7\nbody: ${body}`);
	});

	it("returns full column values for a row lookup", async () => {
		const result = await readTool.execute("sqlite-row-wide", { path: `${sqlitePath}:wide_rows:1` });

		expect(getText(result)).toBe(`id: 1\npayload: ${"x".repeat(320)}`);
	});

	it("bounds a single-row record to the read output budget", () => {
		const rendered = renderRow({ id: 1, payload: "가".repeat(30_000) });
		const [, notice] = rendered.split("…\n");

		expect(rendered.startsWith("id: 1\npayload: 가가가")).toBe(true);
		expect(notice).toMatch(/^\[Row output truncated at .* select fewer columns or read long values in parts/);
		expect(Buffer.byteLength(rendered, "utf-8")).toBeLessThanOrEqual(50 * 1024 + Buffer.byteLength(`…\n${notice}`));
	});

	it("bounds a record of several large cells while reporting the full row size", () => {
		const row = { a: "a".repeat(40_000), b: "b\t".repeat(20_000), c: "가".repeat(40_000) };
		const rendered = renderRow(row);
		const [head, notice] = rendered.split("…\n");
		const fullBytes = Buffer.byteLength(
			Object.entries(row)
				.map(([column, value]) => `${column}: ${replaceTabs(value)}`)
				.join("\n"),
			"utf-8",
		);

		expect(head).toBe(
			Buffer.from(`a: ${row.a}\nb: ${replaceTabs(row.b)}`)
				.subarray(0, 50 * 1024)
				.toString("utf-8"),
		);
		expect(notice).toContain(`truncated at ${formatBytes(50 * 1024)} of ${formatBytes(fullBytes)};`);
		expect(rendered).not.toContain("\nc: ");
	});

	it("measures tabs with the tab width current at render time", () => {
		const originalWidth = Utils.getDefaultTabWidth();
		try {
			Utils.setDefaultTabWidth(3);
			renderRow({ id: 1, body: "\t" });
			Utils.setDefaultTabWidth(16);

			const rendered = renderRow({ id: 1, body: "\t".repeat(10_000) });
			const [head, notice] = rendered.split("…\n");
			const fullBytes = Buffer.byteLength(`id: 1\nbody: ${" ".repeat(16 * 10_000)}`, "utf-8");

			expect(Buffer.byteLength(head!, "utf-8")).toBe(50 * 1024);
			expect(head).toBe(`id: 1\nbody: ${" ".repeat(50 * 1024 - "id: 1\nbody: ".length)}`);
			expect(notice).toContain(`truncated at ${formatBytes(50 * 1024)} of ${formatBytes(fullBytes)};`);
		} finally {
			Utils.setDefaultTabWidth(originalWidth);
		}
	});

	it("inserts rows through the write tool with JSON5 content", async () => {
		await writeTool.execute("sqlite-write-insert", {
			path: `${sqlitePath}:users`,
			content: "{ name: 'Grace', email: 'grace@example.com', status: 'active', created: 7 }",
		});

		expect(readUserByEmail(sqlitePath, "grace@example.com")).toEqual({
			name: "Grace",
			email: "grace@example.com",
		});
	});

	it("updates rows through the write tool by primary key", async () => {
		await writeTool.execute("sqlite-write-update", {
			path: `${sqlitePath}:users:2`,
			content: "{ email: 'bob+new@example.com' }",
		});

		expect(readUserEmail(sqlitePath, 2)).toBe("bob+new@example.com");
	});

	it("updates an in-workspace database", async () => {
		await writeTool.execute("sqlite-write-inside-workspace", {
			path: `${sqlitePath}:users:1`,
			content: "{ email: 'alice+inside@example.com' }",
		});
		expect(readUserEmail(sqlitePath, 1)).toBe("alice+inside@example.com");
	});

	it.skipIf(process.platform === "win32")("refuses a symlink to an outside database", async () => {
		const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "sqlite-outside-"));
		try {
			const outsideDb = path.join(outsideDir, "secret.sqlite");
			createFixtureDatabase(outsideDb);
			const link = path.join(tmpDir, "linked.sqlite");
			await fs.symlink(outsideDb, link);
			await expect(
				writeTool.execute("sqlite-write-symlink-escape", {
					path: `${link}:users:2`,
					content: "{ email: 'escaped@example.com' }",
				}),
			).rejects.toThrow(/outside the workspace/);
			expect(readUserEmail(outsideDb, 2)).toBe("bob@example.com");
		} finally {
			await fs.rm(outsideDir, { recursive: true, force: true });
		}
	});

	it("refuses a database path given directly outside the workspace", async () => {
		const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "sqlite-direct-"));
		try {
			const outsideDb = path.join(outsideDir, "secret.sqlite");
			createFixtureDatabase(outsideDb);
			await expect(
				writeTool.execute("sqlite-write-direct-outside", {
					path: `${outsideDb}:users:2`,
					content: "{ email: 'escaped@example.com' }",
				}),
			).rejects.toThrow(/outside the workspace/);
			const relative = path.relative(tmpDir, outsideDb);
			await expect(
				writeTool.execute("sqlite-write-relative-outside", {
					path: `${relative}:users:2`,
					content: "{ email: 'escaped@example.com' }",
				}),
			).rejects.toThrow(/outside the workspace/);
			expect(readUserEmail(outsideDb, 2)).toBe("bob@example.com");
		} finally {
			await fs.rm(outsideDir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"updates a database when the workspace path is a symlink to the real directory",
		async () => {
			const link = path.join(os.tmpdir(), `sqlite-ws-${process.pid}`);
			await fs.symlink(tmpDir, link);
			try {
				const tool = new WriteTool(createSession(link));
				const linkedDb = path.join(link, "app.sqlite");
				await tool.execute("sqlite-write-symlinked-workspace", {
					path: `${linkedDb}:users:1`,
					content: "{ email: 'alice+linked@example.com' }",
				});
				expect(readUserEmail(sqlitePath, 1)).toBe("alice+linked@example.com");
			} finally {
				await fs.unlink(link);
			}
		},
	);

	it("does not open the database when aborted during path resolution", async () => {
		const originalRealpath = fs.realpath;
		let release: () => void = () => {};
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let entered: () => void = () => {};
		const started = new Promise<void>(resolve => {
			entered = resolve;
		});
		const realpathSpy = spyOn(fs, "realpath").mockImplementation((async (target: string) => {
			entered();
			await gate;
			return originalRealpath(target);
		}) as typeof fs.realpath);
		let opens = 0;
		const originalRun = Database.prototype.run;
		const countedRun = spyOn(Database.prototype, "run").mockImplementation(function (
			this: Database,
			sql: string,
			...params: unknown[]
		) {
			opens += 1;
			return originalRun.call(this, sql, ...(params as never[]));
		});
		let inner: Promise<unknown> | undefined;
		const originalUntil = Utils.untilAborted;
		const abortSpy = spyOn(Utils, "untilAborted").mockImplementation((signal, task) => {
			return originalUntil(signal, () => {
				const work = typeof task === "function" ? task() : task;
				inner = work;
				return work;
			});
		});
		const controller = new AbortController();
		const pending = writeTool.execute(
			"sqlite-write-abort",
			{ path: `${sqlitePath}:users:1`, content: "{ email: 'aborted@example.com' }" },
			controller.signal,
		);
		try {
			await started;
			controller.abort();
			release();
			await expect(pending).rejects.toThrow();
			expect(inner).toBeDefined();
			await inner?.catch(() => undefined);
			expect(opens).toBe(0);
			expect(readUserEmail(sqlitePath, 1)).toBe("alice@example.com");
		} finally {
			realpathSpy.mockRestore();
			countedRun.mockRestore();
			abortSpy.mockRestore();
			release();
		}
	});

	it("deletes rows through the write tool with empty content", async () => {
		await writeTool.execute("sqlite-write-delete", {
			path: `${sqlitePath}:users:2`,
			content: "   ",
		});

		expect(readUserCount(sqlitePath)).toBe(5);
		expect(readUserEmail(sqlitePath, 2)).toBeNull();
	});

	it("enforces plan mode for SQLite writes", async () => {
		const planSession = createSession(tmpDir, {
			getPlanModeState: () => ({
				enabled: true,
				planFilePath: path.join(tmpDir, "plan.md"),
			}),
		});
		const planWriteTool = new WriteTool(planSession);

		await expect(
			planWriteTool.execute("sqlite-plan-mode", {
				path: `${sqlitePath}:users:1`,
				content: "{ email: 'blocked@example.com' }",
			}),
		).rejects.toThrow(/Plan mode/i);
	});

	it("rejects writes to non-existent tables", async () => {
		await expect(
			writeTool.execute("sqlite-write-missing-table", {
				path: `${sqlitePath}:missing`,
				content: "{ value: 1 }",
			}),
		).rejects.toThrow(/not found/i);
	});

	it("rejects writes to non-existent databases", async () => {
		await expect(
			writeTool.execute("sqlite-write-missing-db", {
				path: path.join(tmpDir, "missing.sqlite:users"),
				content: "{ name: 'Nope' }",
			}),
		).rejects.toThrow(/not found/i);
	});

	it("rejects unknown columns in write content", async () => {
		await expect(
			writeTool.execute("sqlite-write-bad-column", {
				path: `${sqlitePath}:users`,
				content: "{ bogus: 1 }",
			}),
		).rejects.toThrow(/no column named 'bogus'/i);
	});
});
