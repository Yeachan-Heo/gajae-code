import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@gajae-code/ai";
import { getAgentDbPath, resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { runAccountsCommand } from "../src/cli/accounts-cli";
import { resetSettingsForTest } from "../src/config/settings";
import { persistentPinRemovalPatches } from "../src/session/account-inventory";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";

function organizationCredential(suffix: string, organizationId: string, organizationName: string) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: "shared-account",
		email: "shared@example.com",
		organizationId,
		organizationName,
	};
}

type AccountsJson = { ok: boolean; removedIds?: number[]; selector?: string; error?: { message: string } };

async function accountsJson(args: Parameters<typeof runAccountsCommand>[0]): Promise<AccountsJson> {
	const chunks: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: Uint8Array | string): boolean => {
		chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
		return true;
	}) as typeof process.stdout.write;
	const priorExitCode = process.exitCode;
	try {
		await runAccountsCommand(args);
	} finally {
		process.stdout.write = original as typeof process.stdout.write;
		process.exitCode = priorExitCode ?? 0;
	}
	return JSON.parse(chunks.join(""));
}

function logoutJson(account: string): Promise<AccountsJson> {
	return accountsJson({ action: "logout", provider: "anthropic", flags: { account, json: true } });
}

function pinFirstOrganization(): Promise<AccountsJson> {
	return accountsJson({
		action: "pin",
		provider: "anthropic",
		selectors: ["org:org-first"],
		flags: { persistent: true, json: true },
	});
}

describe("gjc accounts with org:<organization> selectors", () => {
	let root = "";
	let agentDir = "";
	let originalAgentDir: string | undefined;
	let ids: number[] = [];

	beforeEach(async () => {
		originalAgentDir = process.env.GJC_CODING_AGENT_DIR;
		root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-accounts-logout-org-"));
		agentDir = path.join(root, "profile");
		await fs.mkdir(agentDir);
		setAgentDir(agentDir);
		resetSettingsForTest();
		const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			// Two organizations share a display name; a third has a name equal to the first one's id.
			for (const credential of [
				organizationCredential("first", "org-first", "Acme"),
				organizationCredential("second", "org-second", "Acme"),
				organizationCredential("impostor", "org-impostor", "org-first"),
			]) {
				store.upsertAuthCredentialForProvider("anthropic", credential);
			}
			ids = store.listAuthCredentials("anthropic").map(entry => entry.id);
			expect(ids).toHaveLength(3);
		} finally {
			store.close();
		}
	});

	afterEach(async () => {
		if (originalAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
		else process.env.GJC_CODING_AGENT_DIR = originalAgentDir;
		resetAgentDirFromEnvironment();
		resetSettingsForTest();
		await fs.rm(root, { recursive: true, force: true });
	});

	async function linkProfile(): Promise<string> {
		const alias = path.join(root, "alias");
		await fs.symlink(agentDir, alias, process.platform === "win32" ? "junction" : "dir");
		return alias;
	}

	async function remainingIds(): Promise<number[]> {
		const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			return store.listAuthCredentials("anthropic").map(entry => entry.id);
		} finally {
			store.close();
		}
	}

	it("refuses a display name shared by two organizations and removes nothing", async () => {
		const result = await logoutJson("org:Acme");

		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain("was missing or ambiguous");
		expect(await remainingIds()).toEqual(ids);
	});

	it("removes only the organization whose id matches exactly, not one named after that id", async () => {
		const pin = await pinFirstOrganization();
		const selector = `id:${ids[0]}`;
		expect(pin).toMatchObject({ ok: true, selector });
		expect((await resolveStartupAuthConfig(agentDir)).credentialPins).toEqual({ anthropic: selector });
		const result = await logoutJson("org:org-first");

		expect(result).toEqual({ ok: true, provider: "anthropic", removedIds: [ids[0]!] } as never);
		expect(await remainingIds()).toEqual([ids[1]!, ids[2]!]);
		expect((await resolveStartupAuthConfig(agentDir)).credentialPins).toEqual({});
	}, 30_000);

	it("clears the real profile's pin when logging out through a directory alias", async () => {
		expect(await pinFirstOrganization()).toMatchObject({ ok: true, selector: `id:${ids[0]}` });
		resetSettingsForTest();
		setAgentDir(await linkProfile());
		expect(await logoutJson("org:org-first")).toMatchObject({ ok: true, removedIds: [ids[0]] });
		expect(await remainingIds()).toEqual(ids.slice(1));
		expect((await resolveStartupAuthConfig(agentDir)).credentialPins).toEqual({});
	});

	it("does not rebind a legacy numeric pin after its alias is retargeted", async () => {
		const original = path.join(root, "original");
		const other = await SqliteAuthCredentialStore.open(getAgentDbPath(original));
		try {
			other.upsertAuthCredentialForProvider("anthropic", organizationCredential("other", "org-other", "Other"));
			expect(other.listAuthCredentials("anthropic")[0]?.id).toBe(ids[0]);
		} finally {
			other.close();
		}
		const alias = path.join(root, "alias");
		await fs.symlink(original, alias, process.platform === "win32" ? "junction" : "dir");
		const auth = {
			credentialPins: { anthropic: `id:${ids[0]}` },
			credentialPinStoreIdentity: `local:${path.join(alias, "agent.db")}`,
		};
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ auth }));
		await fs.unlink(alias);
		await linkProfile();
		const startup = await resolveStartupAuthConfig(agentDir);
		expect(startup.credentialPinStoreIdentity).not.toBe(startup.credentialStoreIdentity);
		expect(await logoutJson("org:org-first")).toMatchObject({ ok: true, removedIds: [ids[0]] });
		expect((await resolveStartupAuthConfig(agentDir)).credentialPins).toEqual(auth.credentialPins);
	});

	it("keeps other numeric pins when pinning through an alias of the same database", async () => {
		const alias = await linkProfile();
		const config = path.join(agentDir, "config.yml");
		const auth = {
			credentialPins: { openai: "id:42" },
			credentialPinStoreIdentity: (await resolveStartupAuthConfig(agentDir)).credentialStoreIdentity,
		};
		await Bun.write(config, YAML.stringify({ auth }));
		setAgentDir(alias);
		expect(await pinFirstOrganization()).toMatchObject({ ok: true, selector: `id:${ids[0]}` });
		expect(YAML.parse(await Bun.file(config).text())).toMatchObject({
			auth: {
				credentialPins: { ...auth.credentialPins, anthropic: `id:${ids[0]}` },
				credentialPinStoreIdentity: `local:${await fs.realpath(getAgentDbPath(agentDir))}`,
			},
		});
	});

	it("keeps a numeric pin belonging to a different store with the same row id", async () => {
		const otherDir = path.join(agentDir, "other");
		const other = await SqliteAuthCredentialStore.open(getAgentDbPath(otherDir));
		try {
			other.upsertAuthCredentialForProvider("anthropic", organizationCredential("other", "org-other", "Other"));
			expect(other.listAuthCredentials("anthropic")[0]?.id).toBe(ids[0]);
			const { credentialStoreIdentity } = await resolveStartupAuthConfig(otherDir);
			const auth = {
				credentialPins: { anthropic: `id:${ids[0]}` },
				credentialPinStoreIdentity: credentialStoreIdentity,
			};
			await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ auth }));

			expect(await logoutJson("org:org-first")).toMatchObject({ ok: true, removedIds: [ids[0]] });
			expect(await remainingIds()).toEqual(ids.slice(1));
			expect(await resolveStartupAuthConfig(agentDir)).toMatchObject(auth);
		} finally {
			other.close();
		}
	});

	it("refuses to pin a shared display name and names the candidate rows", async () => {
		const result = await accountsJson({
			action: "pin",
			provider: "anthropic",
			selectors: ["org:Acme"],
			flags: { persistent: true, json: true },
		});

		expect(result.ok).toBe(false);
		expect(result.error?.message).toContain(`ids: ${ids[0]}, ${ids[1]}`);
	});

	it("keeps an exact-ID org pin when a different row's display name matches the selector", () => {
		const current = {
			auth: {
				credentialPins: { anthropic: "org:org-shared" },
				credentialPinStoreIdentity: "/tmp/gjc-local/7b2b539e-b01d-4a26-932c-b1b15062f93b/tmp/agent.db",
			},
		} as Parameters<typeof persistentPinRemovalPatches>[0];
		const base = {
			provider: "anthropic",
			credentialKind: "oauth" as const,
			identityLabel: null,
			disabled: false,
			disabledCause: null,
		};
		const inventory = [
			{ ...base, id: 1, organizationId: "org-shared", organizationName: "Other" },
			{ ...base, id: 2, organizationId: "org-target", organizationName: "org-shared" },
		];
		expect(
			persistentPinRemovalPatches(
				current,
				"anthropic",
				inventory,
				new Set([2]),
				"/tmp/gjc-local/7b2b539e-b01d-4a26-932c-b1b15062f93b/tmp/agent.db",
			),
		).toEqual([]);
		expect(
			persistentPinRemovalPatches(
				current,
				"anthropic",
				inventory,
				new Set([1]),
				"/tmp/gjc-local/7b2b539e-b01d-4a26-932c-b1b15062f93b/tmp/agent.db",
			),
		).not.toEqual([]);
	});
});
