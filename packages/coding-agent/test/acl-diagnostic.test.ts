import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InstallationAclPresentError } from "../src/cli/install-activation";

const STAGED = String.raw`C:\Users\Alice\.local\bin\gjc.new.0123.exe`;
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal PowerShell text; PowerShell expands `${me}`.
const OWNER_ONLY = "/inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' \"*${me}:(OI)(CI)F\"";
const SET_FILE_ACL =
	"if ($PSVersionTable.PSVersion.Major -ge 6) { [IO.FileSystemAclExtensions]::SetAccessControl([IO.FileInfo]$f, $acl) } else { [IO.File]::SetAccessControl($f, $acl) }";
const ME = "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value;";

describe("InstallationAclPresentError", () => {
	it("identifies an inherited unsafe principal and preserves the ACL error code", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Users\Alice\.local\bin\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
			aclFailureInherited: true,
		});

		expect(error.code).toBe("acl_present");
		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Users\Alice\.local\bin\gjc.exe: ACE for "BUILTIN\Users" is inherited from a parent directory. Run in PowerShell: ${ME} icacls 'C:\Users\Alice\.local\bin' ${OWNER_ONLY}; if ($?) { gjc update }`,
		);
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
		expect(error.message).toEndWith(String.raw`icacls 'C:\Users\Alice\.local\bin' ${OWNER_ONLY}`);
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

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Program Files\GJC\gjc.exe: ACE for "CONTOSO\Domain Users" is inherited from a parent directory. Run in PowerShell: ${ME} icacls 'C:\Program Files\GJC' ${OWNER_ONLY}; if ($?) { gjc update }`,
		);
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

		expect(error.message).toBe(
			String.raw`acl_present during exact replacement of C:\Tools\gjc.exe: ACE for "S-1-5-32-544" is inherited from a parent directory. Run in PowerShell: ${ME} icacls 'C:\Tools' ${OWNER_ONLY}; if ($?) { gjc update }`,
		);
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

		expect(error.message).toContain(String.raw`icacls 'D:\Staging' ${OWNER_ONLY}; if ($?) { gjc update }`);
		expect(error.message).not.toContain(String.raw`icacls 'C:\Program Files\GJC'`);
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

		let userSid = "";
		function ownerOnly(directory: string) {
			return {
				command: "icacls",
				arguments: [
					directory,
					"/inheritance:r",
					"/grant:r",
					"*S-1-5-18:(OI)(CI)F",
					"*S-1-5-32-544:(OI)(CI)F",
					`*${userSid}:(OI)(CI)F`,
				],
			};
		}
		beforeAll(async () => {
			const child = Bun.spawn(
				[
					powerShell!,
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			userSid = (await new Response(child.stdout).text()).trim();
			expect(userSid).toMatch(/^S-1-[0-9-]+$/);
		});

		const update = { command: "gjc", arguments: ["update"] };

		it("replaces the inherited DACL in one call and stops on either failure", async () => {
			const directory = String.raw`C:\Users\O'Neil $HOME %PATH% & (test) ‘x’`;
			const principal = String.raw`DOMAIN\O'Neil $HOME %PATH% & (test) ’x’`;
			const error = new InstallationAclPresentError(`${directory}\\gjc.exe`, STAGED, {
				aclFailurePrincipal: principal,
				aclFailureInherited: true,
			});
			expect(await execute(error, 0)).toEqual([ownerOnly(directory), update]);
			expect(await execute(error, 1)).toEqual([ownerOnly(directory)]);
		}, 30_000);

		it("removes an explicit unmapped SID that icacls cannot name, then updates", async () => {
			// Codex capability SIDs look like this and never map to an account (icacls exits 1332 on them).
			const sid = "S-1-5-21-1111111111-2222222222-3333333333-1234567890";
			const file = path.join(directory, "O'Neil target.exe");
			await Bun.write(file, "");
			const plant = `$f = '${file.replaceAll("'", "''")}'; $acl = [Security.AccessControl.FileSecurity]::new($f, 'Access'); $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]'${sid}', 'Modify', 'Allow')); ${SET_FILE_ACL}`;
			const present = `@([Security.AccessControl.FileSecurity]::new('${file.replaceAll("'", "''")}', 'Access').GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq '${sid}' }).Count`;
			const before = await run(`${plant}; ${present}`, 0);
			expect({ exitCode: before.exitCode, stderr: before.stderr }).toEqual({ exitCode: 0, stderr: "" });

			const error = new InstallationAclPresentError(file, STAGED, {
				aclFailurePrincipal: sid,
				aclFailureInherited: false,
			});
			const after = await run(`${remedy(error)}; if (${present} -ne 0) { exit 3 }`, 0);
			expect(after).toEqual({ exitCode: 0, stderr: "", calls: [update] });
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

		it("passes a space-containing UNC share root without a trailing backslash", async () => {
			const error = new InstallationAclPresentError(String.raw`\\server\Share Name\gjc.exe`, STAGED, {
				aclFailurePrincipal: "Everyone",
				aclFailureInherited: true,
			});
			expect(await execute(error, 0)).toEqual([ownerOnly(String.raw`\\server\Share Name\.`), update]);
		}, 30_000);

		it("preserves extended-length drive and UNC roots", async () => {
			for (const [file, directory] of [
				[String.raw`\\?\C:\gjc.exe`, `${String.raw`\\?\C:`}\\`],
				[String.raw`\\?\UNC\server\Share Name\gjc.exe`, String.raw`\\?\UNC\server\Share Name`],
			]) {
				const error = new InstallationAclPresentError(file, STAGED, {
					aclFailurePrincipal: "Everyone",
					aclFailureInherited: true,
				});
				expect(await execute(error, 0)).toEqual([ownerOnly(directory), update]);
			}
		}, 30_000);
	});
}
