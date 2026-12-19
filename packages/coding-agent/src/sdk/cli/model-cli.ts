import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AuthStorage,
	IMAGE_ONLY_CHAT_MESSAGE,
	openModelCacheSnapshot,
	readDisabledProvidersSnapshot,
	SqliteAuthCredentialStore,
} from "@gajae-code/ai/core";
import { getAgentDbPath, getAgentDir, logger } from "@gajae-code/utils";
import { scanPublicCommand } from "../../cli/public-command-entry";
import { PublicCommandFailure, renderPublicCommandFailure } from "../../cli/public-command-errors";
import { PublicHelpError, renderPublicCommandHelp } from "../../cli/public-command-help";
import { resolveModelProfileName } from "../../config/model-profile-contract";
import { unknownProfileProviders } from "../../config/model-profile-prerequisites";
import { resolveProfileBindings } from "../../config/model-profiles";
import { ModelRegistry } from "../../config/model-registry";
import {
	cliModelAvailability,
	cliModelMatchEvidence,
	cliProfileMayRewriteProvider,
	resolveCliModel,
} from "../../config/model-resolver";
import { normalizeModelSelectorValue } from "../../config/model-selector-value";
import { Settings } from "../../config/settings";

async function hasUnobservedAuthSource(agentDir: string, settings: Settings): Promise<boolean> {
	if (process.env.GJC_AUTH_BROKER_URL !== undefined || settings.get("auth.broker.url") !== undefined) return true;
	return hasAgentDatabase(agentDir);
}

async function hasAgentDatabase(agentDir: string): Promise<boolean> {
	try {
		await fs.lstat(getAgentDbPath(agentDir));
		return true;
	} catch (error) {
		// Inaccessible auth state cannot establish credential-independent ranking.
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/** Dedicated inert-entry route: never discover credentials or enter ordinary CLI startup. */
export async function runSdkModelCli(argv: readonly string[]): Promise<void> {
	// Config loaders log rejected input. This dedicated process must not open log files.
	logger.setTransports({ file: false, console: false });
	const scan = scanPublicCommand("sdk", argv);
	const json = scan.mode === "json";
	let cacheStatus: "available" | "unavailable" = "unavailable";
	const emit = (result: Record<string, unknown>) => {
		process.stdout.write(
			`${JSON.stringify({ schema: "gjc.sdk.model-resolve", version: 1, ok: true, cache_status: cacheStatus, ...result })}\n`,
		);
	};
	const unverified = (reason: string, message: string) => emit({ status: "unverified", reason, message });
	const cancellation = new AbortController();
	const abort = () => cancellation.abort();
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	try {
		if (scan.kind === "help") {
			process.stdout.write(renderPublicCommandHelp(scan.descriptor.command, { ...scan.help, json }).output);
			return;
		}
		const explicit = typeof scan.args.selector === "string" ? scan.args.selector : undefined;
		const profile = typeof scan.flags.profile === "string" ? scan.flags.profile : undefined;
		if (scan.kind !== "operation" || (!explicit?.trim() && !profile) || scan.descriptor.command[2] !== "resolve")
			throw new PublicCommandFailure({ kind: "usage", proof: "pre-effect" });
		const agentDir =
			typeof scan.flags["agent-dir"] === "string" ? path.resolve(scan.flags["agent-dir"]) : getAgentDir();
		const cwd = typeof scan.flags.cwd === "string" ? path.resolve(scan.flags.cwd) : process.cwd();
		const snapshot = await openModelCacheSnapshot(path.join(agentDir, "models.db"), cancellation.signal);
		cacheStatus = snapshot.status;
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		let registry: ModelRegistry | undefined;
		try {
			const settings = await Settings.loadReadonly({
				agentDir,
				cwd,
				readLegacyDisabledProviders: () =>
					readDisabledProvidersSnapshot(getAgentDbPath(agentDir), cancellation.signal),
			});
			cancellation.signal.throwIfAborted();
			registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings, {
				agentDir,
				automaticRefresh: false,
				readonlyModelsConfig: true,
				readModelCache: snapshot.status === "available" ? snapshot.read : () => null,
			});
			if (registry.getError()) {
				unverified(
					"registry_error",
					"Model/profile registry is unavailable or invalid. Repair models.yml or the accepted preset registry and retry.",
				);
				return;
			}
			let selector = explicit;
			let profileName: string | undefined;
			if (profile) {
				const profiles = registry.getModelProfiles();
				profileName = resolveModelProfileName(profile, profiles);
				const definition = profiles.get(profileName);
				if (!definition) {
					if (snapshot.status === "unavailable") {
						unverified(
							"model_cache_unavailable",
							"Profile catalog may be incomplete because the model cache is unavailable. Check the profile name and refresh the cache through normal startup.",
						);
						return;
					}
					throw new PublicCommandFailure({ kind: "unknown_profile", proof: "pre-effect" });
				}
				if (unknownProfileProviders(definition, registry).length > 0) {
					unverified(
						"unknown_profile_provider",
						"Profile requires an unknown provider. Check required_providers and the provider configuration.",
					);
					return;
				}
				if (!selector) {
					const selectors = normalizeModelSelectorValue(resolveProfileBindings(definition).defaultSelector);
					if (selectors.length !== 1) {
						unverified(
							selectors.length ? "profile_default_chain" : "missing_profile_default",
							"Profile default selection requires credential-dependent fallback or has no default. Supply an explicit model selector, or validate credentials through session startup.",
						);
						return;
					}
					selector = selectors[0]!;
					if (cliProfileMayRewriteProvider(definition, selector, settings)) {
						emit({
							status: "unverified",
							reason: "profile_depends_on_credential_eligibility",
							availability: "auth_unknown",
							message:
								"Profile provider routing depends on credentials. Supply an explicit provider/model selector or validate through session startup.",
						});
						return;
					}
				}
			}
			cancellation.signal.throwIfAborted();
			const aliasIntent = profileName && !explicit ? "preset-equivalent" : undefined;
			const result = resolveCliModel({ cliModel: selector, modelRegistry: registry, aliasIntent });
			if (!result.model) {
				if (result.error === IMAGE_ONLY_CHAT_MESSAGE) {
					unverified("image_only_model", IMAGE_ONLY_CHAT_MESSAGE);
					return;
				}
				if (snapshot.status === "unavailable") {
					unverified(
						"model_cache_unavailable",
						"Selector could not be verified because the model cache is unavailable. Check the selector or refresh the cache through normal startup, then retry.",
					);
					return;
				}
				// A readable snapshot can still exclude dynamic models discovered with
				// credentials unavailable to the empty preflight auth store.
				const provider = selector!.includes("/") ? selector!.split("/", 1)[0] : undefined;
				if (registry.mayDiscoverModels(provider) || (await hasUnobservedAuthSource(agentDir, settings))) {
					unverified(
						"incomplete_model_catalog",
						"Dynamic discovery or credentials may expose models missing from the cache. Verify the selector through session startup.",
					);
					return;
				}
				throw new PublicCommandFailure({ kind: "unknown_selector", proof: "pre-effect" });
			}
			const { pin, ...evidence } = cliModelMatchEvidence(selector!, registry, aliasIntent);
			// Startup ranks raw route IDs as well as fuzzy matches by stored usage.
			if ((evidence.fuzzy || pin === "mismatch") && evidence.multiple && (await hasAgentDatabase(agentDir))) {
				emit({
					status: "unverified",
					reason: "ranking_depends_on_usage_history",
					availability: "auth_unknown",
					message: "Stored usage history may affect ranking. Supply an exact provider/model selector.",
					...evidence,
				});
				return;
			}
			if (explicit && pin === "mismatch") {
				emit({
					status: "unverified",
					reason: "startup_pin_mismatch",
					availability: "auth_unknown",
					message:
						"The matched model does not satisfy the session startup pin. Prefix the full model ID with its provider.",
					...evidence,
				});
				return;
			}
			const soleMatch = evidence.candidates.length === 1 ? evidence.candidates[0] : undefined;
			// Startup can discover eligible alternatives before matching a profile.
			// Even a single loaded alias cannot rule out credential-backed routes.
			const opaque =
				pin !== "qualified" &&
				((aliasIntent &&
					(soleMatch?.provider !== result.model.provider ||
						soleMatch?.model !== result.model.id ||
						registry.mayDiscoverModels())) ||
					registry.getConfiguredProviderIds().some(registry.mayDiscoverModels, registry) ||
					(await hasUnobservedAuthSource(agentDir, settings)));
			cancellation.signal.throwIfAborted();
			if (opaque) {
				emit({
					status: "unverified",
					reason: aliasIntent
						? "profile_depends_on_credential_eligibility"
						: "ranking_depends_on_credential_provenance",
					availability: "auth_unknown",
					message: aliasIntent
						? "Profile selection depends on credential eligibility. Supply an explicit provider/model selector or validate through session startup."
						: "Discovery or credential provenance may change provider ranking. Supply an explicit provider/model selector or validate through session startup.",
					...evidence,
				});
				return;
			}
			emit({
				status: "resolved",
				provider: result.model.provider,
				model: result.model.id,
				canonical: registry.getCanonicalId(result.model) ?? result.selector,
				thinking_level: result.thinkingLevel,
				profile: profileName,
				...evidence,
				availability: cliModelAvailability(result.model.provider, registry, settings),
			});
		} finally {
			await registry?.dispose();
			auth.close();
			if (snapshot.status === "available") snapshot.close();
		}
	} catch (error) {
		const publicError =
			error instanceof PublicHelpError ? new PublicCommandFailure({ kind: "usage", proof: "pre-effect" }) : error;
		if (!(publicError instanceof PublicCommandFailure)) {
			unverified(
				cancellation.signal.aborted ? "cancelled" : "prerequisites_unavailable",
				cancellation.signal.aborted
					? "Resolution cancelled; retry the read-only command."
					: "Model prerequisites could not be read. Check agent directory permissions and configuration, then retry.",
			);
			return;
		}
		const failure = await renderPublicCommandFailure(publicError, { command: scan.descriptor.command, json });
		if (json) process.stdout.write(`${JSON.stringify({ ...failure.envelope, cache_status: cacheStatus })}\n`);
		else process.stderr.write(failure.stderr);
		process.exitCode = failure.exitCode;
	} finally {
		process.removeListener("SIGINT", abort);
		process.removeListener("SIGTERM", abort);
	}
}
