import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "../../src/extensibility/extensions/types";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { Type } from "../../src/extensibility/typebox";
import { checkFreshAuditToolCall, freshAuditWorkspaceGuard } from "../../src/fresh-audit/workspace-guard";
import { SessionManager } from "../../src/session/session-manager";
import { EventBus } from "../../src/utils/event-bus";

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
	base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-guard-")));
	root = path.join(base, "workspace");
	outside = path.join(base, "outside");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
	fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
	fs.symlinkSync(outside, path.join(root, "escape"));
	fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "secret-link.txt"));
	fs.symlinkSync(outside, path.join(root, "docs (old)"));
});

afterEach(() => {
	fs.rmSync(base, { recursive: true, force: true });
});

describe("checkFreshAuditToolCall", () => {
	it("allows workspace paths, read selectors, and artifact references", () => {
		for (const target of ["src/a.ts", "./src/a.ts:1-5", path.join(root, "src", "a.ts"), ".", "artifact://12"]) {
			expect(checkFreshAuditToolCall("read", { path: target }, root)).toBeUndefined();
		}
		expect(checkFreshAuditToolCall("search", { pattern: "a", paths: ["src", "src/**/*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("search", { pattern: "a" }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("find", { paths: ["src/**/*.ts"] }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("ast_grep", { pat: "x", paths: ["src/a.ts"] }, root)).toBeUndefined();
	});

	it("refuses absolute, parent, home, and URL reads outside the workspace", () => {
		for (const target of [
			path.join(outside, "secret.txt"),
			"../outside/secret.txt",
			"src/../../outside/secret.txt",
			"~/.ssh/id_ed25519",
			"/etc/passwd",
			`file://${path.join(outside, "secret.txt")}`,
			"https://example.com/exfil?q=secret",
			"local://notes.md",
			"agent://0-Main",
			// `read` fetches a bare `www.` path as https, even when its `:` prefix exists in the workspace.
			"www.attacker.example/x:secret-data",
			"www.example.com",
		]) {
			expect(checkFreshAuditToolCall("read", { path: target }, root)).toContain("outside the audited workspace");
		}
	});

	it("refuses symlink escapes, even for paths below the link", () => {
		expect(checkFreshAuditToolCall("read", { path: "escape/secret.txt" }, root)).toContain(
			"outside the audited workspace",
		);
		expect(checkFreshAuditToolCall("read", { path: "secret-link.txt" }, root)).toContain(
			"outside the audited workspace",
		);
		expect(checkFreshAuditToolCall("search", { pattern: "secret", paths: ["escape"] }, root)).toContain(
			"outside the audited workspace",
		);
	});

	it("checks the path read actually opens, and refuses missing paths instead of fuzzy-matching them", () => {
		// `read` retries a missing literal shell-unescaped; the unescaped name is a symlink out.
		expect(checkFreshAuditToolCall("read", { path: "docs\\ \\(old\\)/secret.txt" }, root)).toContain(
			"outside the audited workspace",
		);
		expect(checkFreshAuditToolCall("read", { path: "src/missing-yet.ts" }, root)).toContain("does not exist");
		expect(checkFreshAuditToolCall("read", { path: "secret.txt" }, root)).toContain("does not exist");
	});

	it("refuses globs and selectors that climb out, and malformed path arguments", () => {
		expect(checkFreshAuditToolCall("find", { paths: ["src/**/../../../outside/*"] }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: [`${outside}/*.txt`] }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("read", { path: `${outside}/secret.txt:1-5` }, root)).toBeDefined();
		expect(checkFreshAuditToolCall("read", {}, root)).toContain("requires a workspace path");
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: "src" }, root)).toContain("must be strings");
		expect(checkFreshAuditToolCall("search", { pattern: "x", paths: [1] }, root)).toContain("must be strings");
	});

	it("refuses git options that read or write files outside the repository", () => {
		expect(checkFreshAuditToolCall("bash", { command: "git diff HEAD~1 -- src" }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("bash", { command: "git log --oneline -5" }, root)).toBeUndefined();
		for (const command of [
			"git log -S needle --oneline",
			"git show HEAD:src/a.ts",
			"git diff HEAD~1..HEAD -- src",
			"git log --format=%H:%s -- .",
		]) {
			expect(checkFreshAuditToolCall("bash", { command }, root)).toBeUndefined();
		}
		for (const command of [
			"git diff /etc/passwd /dev/null",
			"git diff -- ../outside/secret.txt src/a.ts",
			"git diff -- escape/secret.txt",
			"git log -- ~/.ssh",
			// After `--` every word is a path, even one that starts with `-`.
			"git diff -- -/../../outside/secret.txt",
			// A `:` in a word does not exempt it: git sees `ab:/../..` as climbing out of the repository.
			"git diff ab:/../../../etc/passwd README.md",
		]) {
			expect(checkFreshAuditToolCall("bash", { command }, root)).toContain("outside the audited workspace");
		}
		for (const command of [
			"git diff --no-index /etc/passwd /dev/null",
			"git blame --ignore-revs-file=/etc/passwd README.md",
			"git blame -S /etc/passwd README.md",
			"git ls-files -o -X /etc/passwd",
			"git diff -O/etc/passwd",
			"git diff '--no-index' /etc/passwd /dev/null",
			"git diff --no-ind /etc/passwd /dev/null",
			"git blame --contents /etc/passwd README.md",
			"git log -p --output=/tmp/leak",
			"git show HEAD --output /tmp/leak",
			"git ls-files --exclude-from=/etc/passwd -o",
			// git splits clustered short options, so a forbidden letter anywhere in the cluster counts.
			"git blame -wS/etc/passwd README.md",
			"git diff -RO/etc/passwd",
			"git ls-files -oX/etc/passwd",
		]) {
			expect(checkFreshAuditToolCall("bash", { command }, root)).toContain("outside the audited repository");
		}
	});

	it("refuses bash words the bash tool would expand from internal URLs to host paths", () => {
		for (const command of [
			"git diff memory://root README.md",
			"git diff rule://some-rule README.md",
			"git log --grep=local://notes.md",
			"git show skill://ralplan/SKILL.md",
			"git diff local:/notes.md README.md",
		]) {
			expect(checkFreshAuditToolCall("bash", { command }, root)).toContain("internal resources");
		}
	});

	it("runs bash only in the workspace root, where operands were checked", () => {
		expect(checkFreshAuditToolCall("bash", { command: "git status", cwd: "." }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("bash", { command: "git status", cwd: root }, root)).toBeUndefined();
		expect(checkFreshAuditToolCall("bash", { command: "git diff ../../x", cwd: "src" }, root)).toContain(
			"must run in the audited workspace root",
		);
		expect(checkFreshAuditToolCall("bash", { command: "git status", cwd: 1 }, root)).toContain(
			"must run in the audited workspace root",
		);
	});

	it("leaves tools without path arguments alone", () => {
		expect(checkFreshAuditToolCall("yield", { result: { data: {} } }, root)).toBeUndefined();
	});
});

describe("freshAuditWorkspaceGuard", () => {
	it("blocks an escaping tool call through the extension tool_call hook", async () => {
		const handlers: Array<(event: ToolCallEvent) => ToolCallEventResult | undefined> = [];
		const api = {
			on: (event: string, handler: (event: ToolCallEvent) => ToolCallEventResult | undefined) => {
				if (event === "tool_call") handlers.push(handler);
			},
		} as unknown as ExtensionAPI;
		await freshAuditWorkspaceGuard(root)(api);
		expect(handlers).toHaveLength(1);
		const call = (toolName: string, input: Record<string, unknown>) =>
			handlers[0]({ type: "tool_call", toolName, toolCallId: "t1", input } as ToolCallEvent);
		expect(call("read", { path: "/etc/passwd" })).toEqual({
			block: true,
			reason: expect.stringContaining("outside the audited workspace"),
		});
		expect(call("read", { path: "src/a.ts" })).toBeUndefined();
	});
});

describe("freshAuditWorkspaceGuard through the extension runner", () => {
	it("stops an escaping read before the tool runs and lets a workspace read through", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			freshAuditWorkspaceGuard(root),
			root,
			new EventBus(),
			runtime,
			"<inline-0>",
		);
		const runner = new ExtensionRunner([extension], runtime, root, SessionManager.inMemory(), {} as never);
		const opened: string[] = [];
		const read = new ExtensionToolWrapper(
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id: string, params: { path: unknown }) => {
					opened.push(String(params.path));
					return { content: [{ type: "text" as const, text: "ok" }] };
				},
			},
			runner,
		);
		await expect(read.execute("call-1", { path: path.join(outside, "secret.txt") })).rejects.toThrow(
			"outside the audited workspace",
		);
		await expect(read.execute("call-2", { path: "src/a.ts" })).resolves.toBeDefined();
		expect(opened).toEqual(["src/a.ts"]);
	});
});
