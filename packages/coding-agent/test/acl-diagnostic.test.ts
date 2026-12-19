import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InstallationAclPresentError } from "../src/cli/install-activation";

const STAGED = String.raw`C:\Users\Alice\.local\bin\gjc.new.0123.exe`;
const SET_FILE_ACL =
	"if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]$f, $acl) } else { [IO.File]::SetAccessControl($f, $acl) }";
const SET_DIR_ACL =
	"if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]$d, $acl) } else { [IO.Directory]::SetAccessControl($d, $acl) }";

/** The PowerShell literal form of `value`, as the remedy quotes it. */
function literal(value: string): string {
	return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/**
 * The inherited remedy is checked for behavior by the Windows suites below; here only its target
 * directory, quoting and the update that follows it are pinned.
 */
function inheritedRemedy(directory: string): string {
	return `try { $d = ${literal(directory)}; `;
}

function inheritedRemedyEnd(update = true): string {
	return `${update ? "; gjc update" : ""} } catch { Write-Error $_ }`;
}

describe("InstallationAclPresentError", () => {
	it("identifies an inherited unsafe principal and preserves the ACL error code", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Users\Alice\.local\bin\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
			aclFailureInherited: true,
		});

		expect(error.code).toBe("acl_present");
		expect(error.message).toStartWith(
			String.raw`acl_present during exact replacement of C:\Users\Alice\.local\bin\gjc.exe: ACE for "BUILTIN\Users" is inherited from a parent directory. Run in PowerShell: ` +
				inheritedRemedy(String.raw`C:\Users\Alice\.local\bin`),
		);
		expect(error.message).toEndWith(inheritedRemedyEnd());
	});

	it("identifies an explicitly set unsafe principal when inherited is false", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailurePrincipal: "S-1-5-32-545",
			aclFailureInherited: false,
		});

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Tools\gjc.exe: ACE for "S-1-5-32-545" is explicitly set. Run in PowerShell: try { $f = 'C:\Tools\gjc.exe'; $acl = [Security.AccessControl.FileSecurity]::new($f, 'Access'); $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]'S-1-5-32-545'); ${SET_FILE_ACL}; gjc update } catch { Write-Error $_ }`,
		);
	});

	it("omits automatic retry from inherited ACL rollback guidance", () => {
		const error = new InstallationAclPresentError(
			String.raw`C:\Tools\gjc.exe`,
			STAGED,
			{ aclFailurePrincipal: "SandboxUsers", aclFailureInherited: true, aclFailureSide: "source" },
			false,
		);
		expect(error.message).toContain(inheritedRemedy(String.raw`C:\Users\Alice\.local\bin`));
		expect(error.message).toEndWith(inheritedRemedyEnd(false));
		expect(error.message).not.toContain("gjc update");
	});

	it("falls back to the bare error when both diagnostic fields are absent", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {});

		expect(error.message).toBe("acl_present");
	});

	it("omits the remedy when the principal is absent", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailureInherited: true,
		});

		expect(error.message).toBe("acl_present");
	});

	it("omits the remedy when the inherited flag is absent", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
		});

		expect(error.message).toBe("acl_present");
	});

	it("quotes directory and principal names containing spaces in the ordered remedy commands", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Program Files\GJC\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`CONTOSO\Domain Users`,
			aclFailureInherited: true,
		});

		expect(error.message).toStartWith(
			String.raw`acl_present during exact replacement of C:\Program Files\GJC\gjc.exe: ACE for "CONTOSO\Domain Users" is inherited from a parent directory. Run in PowerShell: ` +
				inheritedRemedy(String.raw`C:\Program Files\GJC`),
		);
		expect(error.message).toEndWith(inheritedRemedyEnd());
	});

	it("includes the exact target file path while directing the remedy to its UNC parent directory", () => {
		const error = new InstallationAclPresentError(String.raw`\\server\share\GJC Tools\gjc-custom.exe`, STAGED, {
			aclFailurePrincipal: "Everyone",
			aclFailureInherited: false,
		});

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of \\server\share\GJC Tools\gjc-custom.exe: ACE for "Everyone" is explicitly set. Run in PowerShell: icacls '\\server\share\GJC Tools\gjc-custom.exe' /remove 'Everyone'; if ($?) { gjc update }`,
		);
	});

	it("targets the file for explicit ACE removal and uses SID syntax with asterisk prefix", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Program Files\GJC\gjc.exe`, STAGED, {
			aclFailurePrincipal: "S-1-5-21-123456-123456-123456-1001",
			aclFailureInherited: false,
		});

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Program Files\GJC\gjc.exe: ACE for "S-1-5-21-123456-123456-123456-1001" is explicitly set. Run in PowerShell: try { $f = 'C:\Program Files\GJC\gjc.exe'; $acl = [Security.AccessControl.FileSecurity]::new($f, 'Access'); $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]'S-1-5-21-123456-123456-123456-1001'); ${SET_FILE_ACL}; gjc update } catch { Write-Error $_ }`,
		);
	});

	it("handles inherited numeric SID with correct syntax", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailurePrincipal: "S-1-5-32-544",
			aclFailureInherited: true,
		});

		expect(error.message).toStartWith(
			String.raw`acl_present during exact replacement of C:\Tools\gjc.exe: ACE for "S-1-5-32-544" is inherited from a parent directory. Run in PowerShell: ` +
				inheritedRemedy(String.raw`C:\Tools`),
		);
		expect(error.message).toEndWith(inheritedRemedyEnd());
	});

	it("targets the file for explicit ACE with account name and spaces", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Program Files\GJC\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`CONTOSO\Domain Users`,
			aclFailureInherited: false,
		});

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Program Files\GJC\gjc.exe: ACE for "CONTOSO\Domain Users" is explicitly set. Run in PowerShell: icacls 'C:\Program Files\GJC\gjc.exe' /remove 'CONTOSO\Domain Users'; if ($?) { gjc update }`,
		);
	});

	it("identifies source-side ACL failure with source indicator", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Users\Alice\.local\bin\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
			aclFailureInherited: false,
			aclFailureSide: "source",
		});

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Users\Alice\.local\bin\gjc.exe: ACE for "BUILTIN\Users" is explicitly set on the source file C:\Users\Alice\.local\bin\gjc.new.0123.exe. Run in PowerShell: icacls 'C:\Users\Alice\.local\bin\gjc.new.0123.exe' /remove 'BUILTIN\Users'; if ($?) { gjc update }`,
		);
		expect(error.code).toBe("acl_present");
	});

	it("identifies destination-side ACL failure with destination indicator", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Users\Alice\.local\bin\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
			aclFailureInherited: false,
			aclFailureSide: "destination",
		});

		expect(error.message).toContain("on the destination file");
		expect(error.code).toBe("acl_present");
	});

	it("removes inheritance on the staged source directory when the source ACE is inherited", () => {
		const error = new InstallationAclPresentError(
			String.raw`C:\Program Files\GJC\gjc.exe`,
			String.raw`D:\Staging\gjc.new.9.exe`,
			{
				aclFailurePrincipal: "S-1-5-21-1-2-3-1001",
				aclFailureInherited: true,
				aclFailureSide: "source",
			},
		);

		expect(error.message).toContain(inheritedRemedy(String.raw`D:\Staging`));
		expect(error.message).toEndWith(inheritedRemedyEnd());
		expect(error.message).not.toContain("Program Files\\GJC'");
	});

	it.skipIf(process.platform !== "win32")("preserves the identity of an extended drive root", async () => {
		const root = path.win32.parse(os.tmpdir()).root;
		expect(root).toMatch(/^[A-Za-z]:\\$/);
		const [normal, extended] = await Promise.all([fs.stat(root), fs.stat(`\\\\?\\${root}`)]);
		expect({ dev: extended.dev, ino: extended.ino }).toEqual({ dev: normal.dev, ino: normal.ino });
	});
});

// The remedies call Windows identity and ACL APIs, so they only run on Windows.
const powerShells =
	process.platform !== "win32"
		? [undefined]
		: process.env.GJC_TEST_POWERSHELL
			? [process.env.GJC_TEST_POWERSHELL]
			: ["powershell.exe", "pwsh.exe"];

for (const powerShell of powerShells) {
	describe.skipIf(!powerShell)(`PowerShell ACL remediation (${powerShell})`, () => {
		let directory = "";
		const extension = process.platform === "win32" ? ".exe" : "";

		beforeAll(async () => {
			directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acl-mock-"));
			const mock = path.join(directory, "mock.ts");
			await Bun.write(
				mock,
				`
import * as path from "node:path";
const log = process.env.MOCK_LOG!;
const calls = await Bun.file(log).json();
calls.push({ command: path.basename(process.execPath).replace(/\\.exe$/i, ""), arguments: process.argv.slice(2) });
await Bun.write(log, JSON.stringify(calls));
if (calls.length === Number(process.env.MOCK_FAIL_AT)) process.exit(1);
`,
			);
			const icacls = path.join(directory, `icacls${extension}`);
			const build = Bun.spawn([process.execPath, "build", "--compile", mock, "--outfile", icacls], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				build.exited,
				new Response(build.stdout).text(),
				new Response(build.stderr).text(),
			]);
			expect({ exitCode, output: exitCode === 0 ? "" : stdout + stderr }).toEqual({ exitCode: 0, output: "" });
			await fs.copyFile(icacls, path.join(directory, `gjc${extension}`));
		}, 120_000);

		afterAll(async () => {
			if (directory) await fs.rm(directory, { recursive: true, force: true });
		});

		async function run(script: string, failAt: number) {
			const log = path.join(directory, "calls.json");
			await Bun.write(log, "[]");
			const child = Bun.spawn(
				[
					powerShell!,
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`
foreach ($name in @('icacls', 'gjc')) {
  $expected = Join-Path $env:MOCK_DIR ($name + $env:MOCK_EXT)
  Set-Alias -Name $name -Value $expected
  $resolved = Get-Command $name
  if ($resolved.CommandType -ne 'Alias' -or $resolved.Definition -ne $expected) { throw "Mock not found: $name" }
}
${script}
exit 0
`,
				],
				{
					env: {
						...process.env,
						MOCK_DIR: directory,
						MOCK_EXT: extension,
						MOCK_LOG: log,
						MOCK_FAIL_AT: String(failAt),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			const calls = (await Bun.file(log).json()) as { command: string; arguments: string[] }[];
			return { exitCode, stderr, calls };
		}

		function remedy(error: InstallationAclPresentError): string {
			const command = error.message.split("Run in PowerShell: ")[1];
			expect(command).toBeDefined();
			return command!;
		}

		async function execute(error: InstallationAclPresentError, failAt: number) {
			const { exitCode, stderr, calls } = await run(remedy(error), failAt);
			expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
			return calls;
		}

		const update = { command: "gjc", arguments: ["update"] };
		// Codex capability SIDs look like this and never map to an account (icacls exits 1332 on them).
		const sid = "S-1-5-21-1111111111-2222222222-3333333333-1234567890";
		const rules = (target: string, kind: "File" | "Directory" = "File") =>
			`(@([Security.AccessControl.${kind}Security]::new(${literal(target)}, 'Access').GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | Sort-Object -Unique) -join ','`;

		async function stdout(script: string): Promise<string> {
			const child = Bun.spawn([powerShell!, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, out, err] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect({ exitCode, err }).toEqual({ exitCode: 0, err: "" });
			return out.trim();
		}

		/** A directory carrying explicit inheritable ACEs (an unsafe write grant and a safe read grant), with a file that inherited them. */
		async function plantInherited(name: string): Promise<{ parent: string; file: string }> {
			const parent = path.join(directory, name);
			await fs.mkdir(parent);
			await stdout(
				`$d = ${literal(parent)}; $acl = [Security.AccessControl.DirectorySecurity]::new($d, 'Access'); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]'${sid}', 'Modify', 'ContainerInherit, ObjectInherit', 'None', 'Allow')); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]'S-1-1-0', 'ReadAndExecute', 'ContainerInherit, ObjectInherit', 'None', 'Allow')); ${SET_DIR_ACL}`,
			);
			const file = path.join(parent, "gjc.exe");
			await Bun.write(file, "");
			expect((await stdout(rules(file))).split(",")).toContain(sid);
			return { parent, file };
		}

		it("removes only the unsafe ACE set explicitly on the parent directory, then updates", async () => {
			const { parent, file } = await plantInherited("O'Neil $HOME %PATH% & (test) ‘x’");
			const before = (await stdout(rules(file))).split(",");
			const error = new InstallationAclPresentError(file, STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: true,
			});
			expect(await execute(error, 0)).toEqual([update]);
			// Everything else, including the read-only grant for Everyone and what the temp directory passed
			// down, is still in force on both the directory and the file inside it.
			const expected = before.filter(entry => entry !== sid).sort();
			expect((await stdout(rules(parent, "Directory"))).split(",").sort()).toEqual(expected);
			expect((await stdout(rules(file))).split(",").sort()).toEqual(expected);
			expect(expected).toContain("S-1-1-0");
		}, 30_000);

		it("cleans the parent through an extended-length path", async () => {
			const { parent, file } = await plantInherited("extended");
			const error = new InstallationAclPresentError(`\\\\?\\${parent}\\gjc.exe`, STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: true,
			});
			expect(await execute(error, 0)).toEqual([update]);
			expect((await stdout(rules(file))).split(",")).not.toContain(sid);
		}, 30_000);

		it("refuses to change a volume root and does not update", async () => {
			const root = path.win32.parse(os.tmpdir()).root;
			const sddl = `[Security.AccessControl.DirectorySecurity]::new(${literal(root)}, 'Access').GetSecurityDescriptorSddlForm('Access')`;
			const before = await stdout(sddl);
			const error = new InstallationAclPresentError(`${root}gjc.exe`, STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: true,
			});
			const result = await run(remedy(error), 0);
			expect(result.stderr).toContain("volume root");
			expect(result.calls).toEqual([]);
			expect(await stdout(sddl)).toBe(before);
		}, 30_000);

		it("does not update when the inherited remedy fails", async () => {
			const error = new InstallationAclPresentError(path.join(directory, "missing", "gjc.exe"), STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: true,
			});
			const result = await run(remedy(error), 0);
			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toBe("");
			expect(result.calls).toEqual([]);
		}, 30_000);

		it("removes an explicit unmapped SID that icacls cannot name, then updates", async () => {
			const file = path.join(directory, "O'Neil target.exe");
			await Bun.write(file, "");
			await stdout(
				`$f = ${literal(file)}; $acl = [Security.AccessControl.FileSecurity]::new($f, 'Access'); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]'${sid}', 'Modify', 'Allow')); ${SET_FILE_ACL}`,
			);
			expect((await stdout(rules(file))).split(",")).toContain(sid);
			const error = new InstallationAclPresentError(file, STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: false,
			});
			expect(await execute(error, 0)).toEqual([update]);
			expect((await stdout(rules(file))).split(",")).not.toContain(sid);
		}, 30_000);

		it("does not update when the explicit SID removal fails", async () => {
			const error = new InstallationAclPresentError(path.join(directory, "missing", "gjc.exe"), STAGED, {
				aclFailurePrincipal: "S-1-5-32-545",
				aclFailureInherited: false,
			});
			const result = await run(remedy(error), 0);
			expect(result.exitCode).toBe(0);
			expect(result.stderr).not.toBe("");
			expect(result.calls).toEqual([]);
		}, 30_000);

		it("removes an explicit named principal with icacls and only updates on success", async () => {
			const error = new InstallationAclPresentError(String.raw`C:\Program Files\GJC\gjc.exe`, STAGED, {
				aclFailurePrincipal: String.raw`DOMAIN\O'Neil $HOME %PATH% & (test) ’x’`,
				aclFailureInherited: false,
			});
			const remove = {
				command: "icacls",
				arguments: [
					String.raw`C:\Program Files\GJC\gjc.exe`,
					"/remove",
					String.raw`DOMAIN\O'Neil $HOME %PATH% & (test) ’x’`,
				],
			};
			expect(await execute(error, 0)).toEqual([remove, update]);
			expect(await execute(error, 1)).toEqual([remove]);
		}, 30_000);
	});
}
