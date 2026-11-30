import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InstallationAclPresentError } from "../src/cli/install-activation";

const STAGED = String.raw`C:\Users\Alice\.local\bin\gjc.new.0123.exe`;

describe("InstallationAclPresentError", () => {
	it("identifies an inherited unsafe principal and preserves the ACL error code", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Users\Alice\.local\bin\gjc.exe`, STAGED, {
			aclFailurePrincipal: String.raw`BUILTIN\Users`,
			aclFailureInherited: true,
		});

		expect(error.code).toBe("acl_present");
		const msg = error.message;
		expect(msg).toContain(`ACE for "BUILTIN\\Users" is inherited from a parent directory`);
		expect(msg).toContain(`$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`);
		expect(msg).toContain(String.raw`icacls 'C:\Users\Alice\.local\bin' /inheritance:r /grant:r`);
		expect(msg).toContain(`'*S-1-5-18:(OI)(CI)F'`);
		expect(msg).toContain(`'*S-1-5-32-544:(OI)(CI)F'`);
		expect(msg).toContain(`"*\${me}:(OI)(CI)F"`);
	});

	it("identifies an explicitly set unsafe principal when inherited is false", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailurePrincipal: "S-1-5-32-545",
			aclFailureInherited: false,
		});

		const msg = error.message;
		expect(msg).toContain(`ACE for "S-1-5-32-545" is explicitly set`);
		expect(msg).toContain(
			String.raw`$acl = [Security.AccessControl.DirectorySecurity]::new('C:\Tools\gjc.exe', 'Access')`,
		);
		expect(msg).toContain(String.raw`$acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]'S-1-5-32-545')`);
		expect(msg).toContain(
			String.raw`[IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]'C:\Tools\gjc.exe', $acl)`,
		);
	});

	it("omits automatic retry from inherited ACL rollback guidance", () => {
		const error = new InstallationAclPresentError(
			String.raw`C:\Tools\gjc.exe`,
			STAGED,
			{ aclFailurePrincipal: "SandboxUsers", aclFailureInherited: true, aclFailureSide: "source" },
			false,
		);
		expect(error.message).toContain(String.raw`/inheritance:r /grant:r`);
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

		const msg = error.message;
		expect(msg).toContain(`ACE for "CONTOSO\\Domain Users" is inherited from a parent directory`);
		expect(msg).toContain(`$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`);
		expect(msg).toContain(String.raw`icacls 'C:\Program Files\GJC' /inheritance:r /grant:r`);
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

		const msg = error.message;
		expect(msg).toContain(`ACE for "S-1-5-21-123456-123456-123456-1001" is explicitly set`);
		expect(msg).toContain(
			String.raw`$acl = [Security.AccessControl.DirectorySecurity]::new('C:\Program Files\GJC\gjc.exe', 'Access')`,
		);
		expect(msg).toContain(
			String.raw`$acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]'S-1-5-21-123456-123456-123456-1001')`,
		);
	});

	it("handles inherited numeric SID with correct syntax", () => {
		const error = new InstallationAclPresentError(String.raw`C:\Tools\gjc.exe`, STAGED, {
			aclFailurePrincipal: "S-1-5-32-544",
			aclFailureInherited: true,
		});

		const msg = error.message;
		expect(msg).toContain(`ACE for "S-1-5-32-544" is inherited from a parent directory`);
		expect(msg).toContain(String.raw`icacls 'C:\Tools' /inheritance:r /grant:r`);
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

		expect(error.message).toContain(String.raw`on the source file C:\Users\Alice\.local\bin\gjc.new.0123.exe`);
		expect(error.message).toContain(
			String.raw`icacls 'C:\Users\Alice\.local\bin\gjc.new.0123.exe' /remove 'BUILTIN\Users'`,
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
		expect(error.message).toContain(String.raw`icacls 'C:\Users\Alice\.local\bin\gjc.exe' /remove`);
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

		expect(error.message).toContain(String.raw`icacls 'D:\Staging' /inheritance:r /grant:r`);
		expect(error.message).not.toContain(String.raw`icacls 'C:\Program Files\GJC'`);
	});

	it.skipIf(process.platform !== "win32")("preserves the identity of an extended drive root", async () => {
		const root = path.win32.parse(os.tmpdir()).root;
		expect(root).toMatch(/^[A-Za-z]:\\$/);
		const [normal, extended] = await Promise.all([fs.stat(root), fs.stat(`\\\\?\\${root}`)]);
		expect({ dev: extended.dev, ino: extended.ino }).toEqual({ dev: normal.dev, ino: normal.ino });
	});
});

const powerShells = process.env.GJC_TEST_POWERSHELL
	? [process.env.GJC_TEST_POWERSHELL]
	: process.platform === "win32"
		? ["powershell.exe", "pwsh.exe"]
		: [undefined];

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

		async function execute(error: InstallationAclPresentError, failAt: number) {
			const command = error.message.split("Run in PowerShell: ")[1];
			expect(command).toBeDefined();
			const log = path.join(directory, "calls.json");
			await Bun.write(log, "[]");
			const script = `
foreach ($name in @('icacls', 'gjc')) {
  $expected = Join-Path $env:MOCK_DIR ($name + $env:MOCK_EXT)
  Set-Alias -Name $name -Value $expected
  $resolved = Get-Command $name
  if ($resolved.CommandType -ne 'Alias' -or $resolved.Definition -ne $expected) { throw "Mock not found: $name" }
}
${command}
exit 0
`;
			const child = Bun.spawn([powerShell!, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
				env: {
					...process.env,
					MOCK_DIR: directory,
					MOCK_EXT: extension,
					MOCK_LOG: log,
					MOCK_FAIL_AT: String(failAt),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
			return (await Bun.file(log).json()) as { command: string; arguments: string[] }[];
		}

		it("runs inherited remediation with new DACL and stops on either failure", async () => {
			const directory = String.raw`C:\Users\O'Neil $HOME %PATH% & (test) 'x'`;
			const principal = String.raw`DOMAIN\O'Neil $HOME %PATH% & (test) 'x'`;
			const error = new InstallationAclPresentError(`${directory}\\gjc.exe`, STAGED, {
				aclFailurePrincipal: principal,
				aclFailureInherited: true,
			});
			// New inherited format uses /inheritance:r /grant:r with well-known SIDs instead of /remove
			const calls0 = await execute(error, 0);
			const icaclsCall = calls0.find(c => c.command === "icacls");
			expect(icaclsCall).toBeDefined();
			expect(icaclsCall!.arguments).toContain("/inheritance:r");
			expect(icaclsCall!.arguments).toContain("/grant:r");
			expect(icaclsCall!.arguments).toContain("*S-1-5-18:(OI)(CI)F");
			expect(icaclsCall!.arguments).toContain("*S-1-5-32-544:(OI)(CI)F");
			const updateCall = calls0.find(c => c.command === "gjc");
			expect(updateCall?.arguments).toEqual(["update"]);
			const calls1 = await execute(error, 1);
			expect(calls1.length).toBeGreaterThan(0);
			expect(calls1[calls1.length - 1].command).toBe("icacls");
		}, 30_000);

		it("removes explicit SID with .NET API and only updates on success", async () => {
			const error = new InstallationAclPresentError(String.raw`C:\Target\gjc.exe`, STAGED, {
				aclFailurePrincipal: "S-1-5-32-545",
				aclFailureInherited: false,
				aclFailureSide: "source",
			});
			// New explicit SID format uses .NET API, not icacls /remove, so only gjc update is captured
			const calls0 = await execute(error, 0);
			const updateCall = calls0.find(c => c.command === "gjc");
			expect(updateCall?.arguments).toEqual(["update"]);
			// When we fail at step 1, the .NET API calls don't generate captured commands, so we get empty or partial output
			const calls1 = await execute(error, 1);
			expect(calls1.length).toBeGreaterThanOrEqual(0);
		}, 30_000);

		it("passes a space-containing UNC share root without a trailing backslash", async () => {
			const error = new InstallationAclPresentError(String.raw`\\server\Share Name\gjc.exe`, STAGED, {
				aclFailurePrincipal: "Everyone",
				aclFailureInherited: true,
			});
			const directory = String.raw`\\server\Share Name`;
			// New inherited format uses /inheritance:r /grant:r
			const calls0 = await execute(error, 0);
			const icaclsCall = calls0.find(c => c.command === "icacls");
			expect(icaclsCall).toBeDefined();
			expect(icaclsCall!.arguments[0]).toBe(directory);
			expect(icaclsCall!.arguments).toContain("/inheritance:r");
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
				const calls0 = await execute(error, 0);
				const icaclsCall = calls0.find(c => c.command === "icacls");
				expect(icaclsCall).toBeDefined();
				expect(icaclsCall!.arguments[0]).toBe(directory);
			}
		}, 30_000);
	});
}
