import * as path from "node:path";
import * as util from "node:util";
import { ThinkingLevel } from "@gajae-code/agent-core";
import {
	type Api,
	type AuthCredentialSelector,
	type CredentialRemovalTarget,
	getMiniMaxThinkingMode,
	isSqliteCorruptionError,
	isSqliteError,
	type Model,
	resolveOAuthStorageProvider,
	type ServiceTier,
} from "@gajae-code/ai/core";
import { checkOpenCodexStatus } from "@gajae-code/ai/providers/openai-opencodex-responses";
import { getOAuthProviders } from "@gajae-code/ai/utils/oauth";
import type { OAuthProvider } from "@gajae-code/ai/utils/oauth/types";
import type { Component, OverlayHandle, SlashCommand, TuiShellHost } from "@gajae-code/tui";
import { Input, Loader, resolvePetMode, Spacer, Text } from "@gajae-code/tui";
import { getAgentDbPath, getProjectDir, logger, postmortem, resolveEquivalentPath, VERSION } from "@gajae-code/utils";
import type { AutoroutingSetup } from "../../config/autorouting-contract";
import type { AppKeybinding } from "../../config/keybindings";
import {
	activateModelProfile,
	commitModelAssignments,
	materializeActiveModelProfileAssignments,
} from "../../config/model-profile-activation";
import {
	type DurableModelProfileOwnership,
	ModelProfileOwnershipConflictError,
	ModelProfileReplacementRequiredError,
	readDurableModelProfileOwnership,
	readDurableModelProfileOwnershipFromRaw,
} from "../../config/model-profile-ownership";
import { formatModelProfileDisplayLabel, recommendModelProfileForProvider } from "../../config/model-profiles";
import { GJC_MODEL_ASSIGNMENT_TARGETS, type GjcModelAssignmentTargetId } from "../../config/model-registry";
import { formatModelSelectorValue } from "../../config/model-resolver";
import {
	type DefaultModelRoleView,
	normalizeSavedDefaultModelChain,
	resolveDefaultModelRoleView,
} from "../../config/model-role-view";
import { type ModelSelectorValue, normalizeModelSelectorValue, selectorHead } from "../../config/model-selector-value";
import type { ModelProfileConfig } from "../../config/models-config-schema";
import { type Settings, settings } from "../../config/settings";
import type { SettingValue } from "../../config/settings-schema";
import { DebugSelectorComponent } from "../../debug";
import { disableProvider, enableProvider } from "../../discovery";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "../../extensibility/plugins/marketplace";
import { INTERACTIVE_SELECTOR_RESUME_ORIGIN } from "../../extensibility/shared-events";
import {
	getAvailableThemes,
	getCurrentThemeName,
	getDetectedThemeSettingsPath,
	getSymbolTheme,
	previewTheme,
	restoreThemePreview,
	setColorBlindMode,
	setSymbolPreset,
	setTheme,
	theme,
} from "../../modes/theme/theme";
import {
	clearInteractiveActivityLoaders,
	type InteractiveModeContext,
	type OAuthSelectorOptions,
	stopInteractiveActivityIndicator,
	suspendInteractiveActivityIndicator,
} from "../../modes/types";
import { configureSttFromSettings } from "../../runtime/stt-settings-setup";
import { createNotificationsEditorOperations } from "../../sdk/notification-setup";
import {
	createRoutingSettingsService,
	RoutingSettingsActivationError,
	type RoutingSettingsOutcome,
	type RoutingSettingsPreview,
	type RoutingSettingsService,
} from "../../sdk/routing-settings";
import { clearPersistentPinForRemovedRows } from "../../session/account-inventory";
import type {
	AgentSessionProfileInstalledOverrideState,
	DefaultFallbackRuntimeState,
} from "../../session/agent-session";
import { CREDENTIAL_STORE_UNREADABLE_MESSAGE } from "../../session/credential-store-errors";
import { probeHeldSessions, resolveSessionOwnership } from "../../session/internal/session-claim-set";
import { operatorErrorMessage } from "../../session/operator-error-message";
import { excludeMetadataOnlySessions } from "../../session/resume-picker-filter";
import { sessionMatchesConfinement } from "../../session/session-confinement";
import { checkSessionHandover, handOverSession, type SessionHandoverCheck } from "../../session/session-handover";
import { type SessionInfo, SessionManager } from "../../session/session-manager";
import { getTreeForInternalRead } from "../../session/session-manager-internal";
import {
	SessionHeldError,
	type SessionOwnerClaim,
	sessionHeldForkCommand,
	sessionHeldForkedNotice,
} from "../../session/session-ownership";
import { FileSessionStorage } from "../../session/session-storage";
import {
	type AnthropicCredentialBaseUrlResolver,
	CREDENTIAL_AUTO_IMPORT_DISCOVERY_WARNING,
	CREDENTIAL_AUTO_IMPORT_PERSISTENCE_WARNING,
	CREDENTIAL_AUTO_IMPORT_REFRESH_WARNING,
	CREDENTIAL_AUTO_IMPORT_RETRY_WARNING,
	CREDENTIAL_AUTO_IMPORT_ROTATION_WARNING,
	CREDENTIAL_AUTO_IMPORT_STATE_UNREADABLE_WARNING,
	type CredentialAutoImportStateReadResult,
	type CredentialAutoImportStateStore,
	createCredentialAutoImportStateStore,
	formatCredentialAutoImportCandidateLabel,
	formatCredentialAutoImportPrompt,
	isCredentialAutoImportStateResolvedForVersion,
	logCredentialAutoImportFailures,
	runExternalCredentialAutoImport,
} from "../../setup/credential-auto-import";
import { calculateTokensPerSecond } from "../components/status-line/token-rate";

function credentialStoreOperationError(action: "Login" | "Logout", error: unknown): string {
	const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
	return `${action} failed: credential store operation failed${typeof code === "string" ? ` (${code})` : ""}.`;
}

import { isCanonicalSessionId } from "../../sdk/session-id";
import { sessionSubsessions } from "../../sdk/subsession-bootstrap";
import { type RetainedSubsessionSummary, resolveRetainedTranscriptLinks } from "../../sdk/subsession-service";
import {
	filterAutoImportOAuthCredentials,
	formatDiscoverySummary,
	type ImportableCredential,
} from "../../setup/credential-import";
import {
	analyzeOnboardingEvidence,
	createManualOnboardingProfile,
	deriveOnboardingProfile,
	discoverOnboardingRootPresence,
	type OnboardingProfile,
	shouldPersistCompletion,
	writeOnboardingState,
} from "../../setup/frictionless-onboarding";
import {
	MODEL_ONBOARDING_API_PROVIDER_COMMAND,
	MODEL_ONBOARDING_PROVIDER_PRESET_COMMAND,
	MODEL_ONBOARDING_SETUP_COMMAND,
} from "../../setup/model-onboarding-guidance";
import {
	addLiveApiCompatibleProvider,
	formatProviderSetupResult,
	probeOpenAIModelsList,
} from "../../setup/provider-onboarding";
import { getThinkingLevelMetadata, modelSupportsThinkingOff } from "../../thinking";
import {
	isConfigurableSearchProviderId,
	isSearchProviderPreference,
	setPreferredSearchProvider,
	setSearchFallbackProviders,
	setSearchHardTimeoutMs,
} from "../../tools/implementations";
import { copyToClipboard } from "../../utils/clipboard";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import { formatAttachCommand } from "../attach-command";
import { AgentDashboard } from "../components/agent-dashboard";
import { AssistantMessageComponent } from "../components/assistant-message";
import {
	type CommandPaletteAction,
	CommandPaletteComponent,
	type CommandPaletteEntry,
} from "../components/command-palette";
import {
	CustomModelPresetWizardComponent,
	type CustomModelPresetWizardSubmit,
} from "../components/custom-model-preset-wizard";
import { CustomProviderWizardComponent, type CustomProviderWizardSubmit } from "../components/custom-provider-wizard";
import { CustomizationDashboard } from "../components/customization";
import { ExtensionDashboard } from "../components/extensions";
import {
	FrictionlessOnboardingSelectorComponent,
	type FrictionlessOnboardingStage,
	getFrictionlessOnboardingCopy,
	InterfaceLanguageSelectorComponent,
} from "../components/frictionless-onboarding-selector";
import type { PetMode } from "../components/gajae-pet-widget";
import { HistorySearchComponent } from "../components/history-search";
import { HookSelectorComponent } from "../components/hook-selector";
import { ModelSelectorComponent } from "../components/model-selector";
import { OAuthSelectorComponent } from "../components/oauth-selector";
import { isPetAvailable } from "../components/pet-capability";
import { PetSelectorComponent } from "../components/pet-selector";
import {
	type PlanPreviewOptions,
	PlanPreviewOverlay,
	type PlanPreviewResult,
} from "../components/plan-preview-overlay";
import { PluginSelectorComponent } from "../components/plugin-selector";
import {
	type ProviderOnboardingAction,
	ProviderOnboardingSelectorComponent,
} from "../components/provider-onboarding-selector";
import { ProviderOrderContext } from "../components/provider-order-context";
import { ProviderOrderEditorComponent } from "../components/provider-order-editor";
import {
	heldSessionChoice,
	heldSessionWarningDialog,
	SESSION_HOST_WAITING_MESSAGE,
} from "../components/session-held-warning";
import { type HubTab, SessionHub } from "../components/session-hub";
import { SessionObserverOverlayComponent, steerFocusedSubagent } from "../components/session-observer-overlay";
import { SessionSelectorComponent } from "../components/session-selector";
import { SettingsSelectorComponent } from "../components/settings-selector";
import { ThemeSelectorComponent } from "../components/theme-selector";
import { ThinkingSelectorComponent } from "../components/thinking-selector";
import { ToolExecutionComponent } from "../components/tool-execution";
import type { StatusLineSettings } from "../components/tool-status-header";
import { TranscriptViewerOverlay, transcriptViewerEntries } from "../components/transcript-viewer-overlay";
import { TreeSelectorComponent } from "../components/tree-selector";
import { UserMessageComponent } from "../components/user-message";
import { UserMessageSelectorComponent } from "../components/user-message-selector";
import type { JobsObserver } from "../jobs-observer";
import type { SessionObserverRegistry } from "../session-observer-registry";
import { buildOAuthLoginAnchor, createOAuthUrlCopyLease } from "../shared/oauth-url-copy";
import type { TranscriptItemRegistry } from "../transcript-item-registry";
import { resolveExplicitUiLanguage, type UiLanguage } from "../ui-language";
import { acquireResumeProgressLease, type ResumeProgressLease } from "../utils/ui-helpers";

const CALLBACK_SERVER_PROVIDERS = new Set<string>(["anthropic", "openai-codex", "gitlab-duo", "xai", "grok-build"]);

const MANUAL_LOGIN_TIP = "Tip: You can complete pairing with /login <redirect URL>.";

/** Providers whose authorization server can display a code for `/login <provider> --manual`. */
const MANUAL_CODE_PROVIDERS = new Set<string>(["anthropic"]);

const MANUAL_CODE_LOGIN_TIP = "Tip: You can complete pairing with /login <code>.";

function isThemePreviewSuperseded(result: { success: boolean; error?: string }): boolean {
	return !result.success && result.error?.includes("superseded by a newer request") === true;
}

/**
 * Snapshot the persisted status-line settings that the status-line component
 * cares about. Preview, cancel-restore, and commit paths all share this so the
 * previewed row count (and every other field) can never drift out of sync.
 */
export function buildStatusLineSettings(settingsInstance: Settings): StatusLineSettings {
	return {
		preset: settingsInstance.get("statusLine.preset"),
		leftSegments: settingsInstance.get("statusLine.leftSegments"),
		rightSegments: settingsInstance.get("statusLine.rightSegments"),
		separator: settingsInstance.get("statusLine.separator"),
		showHookStatus: settingsInstance.get("statusLine.showHookStatus"),
		sessionAccent: settingsInstance.get("statusLine.sessionAccent"),
		maxRows: settingsInstance.get("statusLine.maxRows"),
		segmentOptions: settingsInstance.get("statusLine.segmentOptions"),
	};
}

function formatProviderOnboardingCommandGuide(): string {
	return [
		"Provider preset setup:",
		MODEL_ONBOARDING_PROVIDER_PRESET_COMMAND,
		"Custom API-compatible provider setup:",
		MODEL_ONBOARDING_API_PROVIDER_COMMAND,
		MODEL_ONBOARDING_SETUP_COMMAND,
	].join("\n");
}

interface DefaultAssignmentRollbackSnapshot {
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	persistedModelRoles: SettingValue<"modelRoles"> | undefined;
	persistedAgentOverrides: SettingValue<"task.agentModelOverrides"> | undefined;
	durableOwnership: DurableModelProfileOwnership;
	modelRolesOverride: SettingValue<"modelRoles"> | undefined;
	agentOverridesOverride: SettingValue<"task.agentModelOverrides"> | undefined;
	modelRoleEntryRevisions: ReadonlyMap<string, symbol>;
	agentModelOverrideEntryRevisions: ReadonlyMap<string, symbol>;
	profileOverride: SettingValue<"modelProfile.default"> | undefined;
	chain:
		| {
				entries: readonly string[];
				origin: string;
				identity?: string;
				explicitHead?: boolean;
				preserveGlobalProfile?: true;
		  }
		| undefined;
	activeProfile: string | undefined;
	profileInstalledOverrideState: AgentSessionProfileInstalledOverrideState | undefined;
	canonicalVariant: string | undefined;
	resumeDefaultSelector: string | undefined;
	fallbackRuntimeState: DefaultFallbackRuntimeState;
}

export class SelectorController {
	#smartRouting: RoutingSettingsService;
	#modelSelector?: ModelSelectorComponent;
	/** Bumped per shown selector and on close; a stale `done` from a replaced selector is a no-op. */
	#selectorGeneration = 0;
	/** A DEFAULT pick is waiting for the running turn; a second pick would commit against a stale owner. */
	#defaultModelChangePending = false;
	#settingsSelector?: SettingsSelectorComponent;
	#statusLinePreview?: Partial<StatusLineSettings>;
	#statusLinePreviewActive = false;
	#transcriptViewerOpen = false;
	#transcriptViewer?: TranscriptViewerOverlay;
	#sessionObserverActive = false;
	#sessionObserverParent?: InteractiveModeContext["session"];
	#sessionObserverCleanup?: () => void;
	#sessionObserverGeneration = 0;
	#activeHubShell?: {
		close(options?: { sync?: boolean }): void;
		open(tab?: HubTab, id?: string): void;
	};

	#credentialAutoImportStateStore?: CredentialAutoImportStateStore;

	constructor(
		private ctx: InteractiveModeContext,
		credentialAutoImportStateStore?: CredentialAutoImportStateStore,
		private readonly clipboard: (text: string) => unknown = copyToClipboard,
	) {
		this.#credentialAutoImportStateStore = credentialAutoImportStateStore;
		this.#smartRouting = createRoutingSettingsService({
			settings: ctx.settings,
			getCatalog: () => ctx.session.modelRegistry.getAll(ctx.session.credentialSessionId),
			getProviderOrder: () => ctx.session.modelRegistry.autoroutingProviderOrder(),
			isScoped: () => (ctx.session.scopedModels?.length ?? 0) > 0,
			activate: ctx.notifyConfigChanged ? () => ctx.notifyConfigChanged!() : undefined,
		});
	}

	#captureDefaultAssignmentRollback(): DefaultAssignmentRollbackSnapshot {
		return {
			model: this.ctx.session.model,
			thinkingLevel: this.ctx.session.thinkingLevel,
			persistedModelRoles: this.ctx.settings.getGlobal("modelRoles"),
			persistedAgentOverrides: this.ctx.settings.getGlobal("task.agentModelOverrides"),
			durableOwnership: readDurableModelProfileOwnership(this.ctx.settings),
			modelRolesOverride: this.ctx.settings.getOverride("modelRoles"),
			agentOverridesOverride: this.ctx.settings.getOverride("task.agentModelOverrides"),
			modelRoleEntryRevisions: this.ctx.settings.getOverrideEntryRevisions("modelRoles"),
			agentModelOverrideEntryRevisions: this.ctx.settings.getOverrideEntryRevisions("task.agentModelOverrides"),
			profileOverride: this.ctx.settings.getOverride("modelProfile.default"),
			chain: this.ctx.session.getConfiguredModelChainState("default"),
			activeProfile: this.ctx.session.getActiveModelProfile?.(),
			profileInstalledOverrideState: this.ctx.session.getProfileInstalledOverrideState?.(),
			canonicalVariant: this.ctx.session.modelRegistry.getSessionCanonicalVariant?.(this.ctx.session.sessionId),
			resumeDefaultSelector: this.ctx.session.sessionManager.buildSessionContext().models.default,
			fallbackRuntimeState: this.ctx.session.getDefaultFallbackRuntimeState(),
		};
	}

	async #restoreDefaultAssignmentRollback(
		snapshot: DefaultAssignmentRollbackSnapshot,
		error: unknown,
		restoreLiveModel: boolean = true,
		restoreProfileState: boolean = true,
	): Promise<never> {
		if (!restoreLiveModel && !restoreProfileState) throw error;
		// A closed session is never compensated over.
		if (this.ctx.session.sessionLifecycle?.disposed) throw error;
		// Validate the durable owner under the same lock as compensation: the
		// in-memory settings may not have seen another process's winning commit.
		try {
			await this.ctx.settings.commitAtomicBatchWithCurrent(current => {
				const actual = readDurableModelProfileOwnershipFromRaw(current);
				if (!util.isDeepStrictEqual(actual, snapshot.durableOwnership)) {
					throw new ModelProfileOwnershipConflictError(
						snapshot.durableOwnership.version,
						actual.version,
						actual.marker,
					);
				}
				const task = current.task;
				const agentOverrides =
					current["task.agentModelOverrides"] ??
					(task && typeof task === "object" && !Array.isArray(task)
						? (task as Record<string, unknown>).agentModelOverrides
						: undefined);
				if (
					!util.isDeepStrictEqual(current.modelRoles, snapshot.persistedModelRoles) ||
					!util.isDeepStrictEqual(agentOverrides, snapshot.persistedAgentOverrides)
				) {
					throw new Error("Model assignments changed before runtime rollback");
				}
				// The session transaction owns durable recovery. This controller may
				// restore UI/runtime snapshots only after that recovery has succeeded.
				return [];
			});
		} catch (rollbackError) {
			void this.ctx.session.dispose().catch(disposalError => {
				logger.warn("Committed model assignment session teardown failed", { error: String(disposalError) });
			});
			throw new AggregateError(
				[error, rollbackError],
				`Model assignment failed and durable rollback was refused: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const rollbackErrors: unknown[] = [];
		const restore = (action: () => void): void => {
			try {
				action();
			} catch (rollbackError) {
				rollbackErrors.push(rollbackError);
			}
		};
		restore(() => {
			if (snapshot.modelRolesOverride === undefined) {
				this.ctx.settings.clearOverride("modelRoles", { preserveReplacement: true });
				return;
			}
			this.ctx.settings.override("modelRoles", snapshot.modelRolesOverride, undefined, {
				claimedKeys: Object.keys(snapshot.modelRolesOverride),
				...(snapshot.modelRoleEntryRevisions.size > 0 ? { entryRevisions: snapshot.modelRoleEntryRevisions } : {}),
			});
		});
		restore(() => {
			if (snapshot.agentOverridesOverride === undefined) {
				this.ctx.settings.clearOverride("task.agentModelOverrides", { preserveReplacement: true });
				return;
			}
			this.ctx.settings.override("task.agentModelOverrides", snapshot.agentOverridesOverride, undefined, {
				claimedKeys: Object.keys(snapshot.agentOverridesOverride),
				...(snapshot.agentModelOverrideEntryRevisions.size > 0
					? { entryRevisions: snapshot.agentModelOverrideEntryRevisions }
					: {}),
			});
		});
		restore(() =>
			snapshot.profileOverride === undefined
				? this.ctx.settings.clearOverride("modelProfile.default")
				: this.ctx.settings.override("modelProfile.default", snapshot.profileOverride),
		);
		if (restoreProfileState) {
			restore(() =>
				this.ctx.session.setConfiguredModelChain(
					"default",
					snapshot.chain?.entries ?? [],
					snapshot.chain?.origin ?? "rollback",
					snapshot.chain?.identity,
					snapshot.chain?.explicitHead ?? true,
					snapshot.chain?.preserveGlobalProfile,
				),
			);
			restore(() => this.ctx.session.restoreDefaultFallbackRuntimeState(snapshot.fallbackRuntimeState));
			restore(() => {
				if (snapshot.canonicalVariant) {
					this.ctx.session.modelRegistry.restoreSessionCanonicalVariant?.(
						this.ctx.session.sessionId,
						snapshot.canonicalVariant,
					);
				} else {
					this.ctx.session.modelRegistry.clearCanonicalVariant?.(this.ctx.session.sessionId);
				}
			});
		}
		if (restoreLiveModel) {
			restore(() => this.ctx.session.recordResumeDefaultModel(snapshot.resumeDefaultSelector));
		}
		restore(() => this.ctx.session.setActiveModelProfile?.(snapshot.activeProfile));
		if (snapshot.profileInstalledOverrideState) {
			restore(() =>
				this.ctx.session.restoreProfileInstalledOverrideState?.(snapshot.profileInstalledOverrideState!),
			);
		}
		try {
			await this.ctx.settings.flushOrThrow();
		} catch (rollbackError) {
			rollbackErrors.push(rollbackError);
		}
		if (restoreLiveModel) {
			try {
				await this.ctx.session.restoreModelSelectionForRollback(snapshot.model, snapshot.thinkingLevel);
			} catch (rollbackError) {
				rollbackErrors.push(rollbackError);
			}
		}
		if (rollbackErrors.length > 0) {
			throw new AggregateError([error, ...rollbackErrors], "Model assignment failed and rollback was incomplete");
		}
		throw error;
	}

	isTranscriptViewerOpen(): boolean {
		return this.#transcriptViewerOpen;
	}
	refreshTranscriptViewer(identityMap?: ReadonlyMap<string, string>): void {
		this.#transcriptViewer?.refresh(identityMap);
		this.ctx.ui.requestRender();
	}

	async #refreshOAuthProviderAuthState(): Promise<void> {
		const oauthProviders = getOAuthProviders();
		await Promise.all(
			oauthProviders.map(async provider => {
				try {
					await this.ctx.session.modelRegistry.getApiKeyForProvider(
						provider.id,
						this.ctx.session.credentialSessionId,
						this.ctx.session.modelRegistry.getCredentialBaseUrl(provider.id),
					);
				} catch (error) {
					if (isSqliteError(error)) throw error;
				}
			}),
		);
	}
	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	showSelector(create: (done: () => void) => { component: Component; focus: Component }): void {
		if (this.ctx.isStopped?.()) return;
		this.#modelSelector = undefined;
		this.#settingsSelector = undefined;
		this.#statusLinePreview = undefined;
		this.#statusLinePreviewActive = false;
		// A component may call done after a newer selector replaced it (e.g. a deferred
		// Escape on a closed /model menu); only the current selector may close itself.
		const generation = ++this.#selectorGeneration;
		const done = () => {
			if (generation !== this.#selectorGeneration) return;
			this.#selectorGeneration++;
			this.#modelSelector = undefined;
			this.#settingsSelector = undefined;
			this.#statusLinePreview = undefined;
			this.#statusLinePreviewActive = false;
			if (this.ctx.isStopped?.()) return;
			this.ctx.ui.setTemporaryBottomChrome?.(false);
			this.ctx.mainRoot.restoreComposer();
		};
		const { component, focus } = create(done);
		this.ctx.ui.setTemporaryBottomChrome?.(true);
		this.ctx.mainRoot.mountTransient(component, focus);
	}

	/** Refresh accepted disk configuration without discarding an open preview. */
	refreshConfiguration(): void {
		if (this.ctx.isStopped?.()) return;
		this.#applyStatusLineSettings();
		this.#modelSelector?.refreshRoleAssignments(this.#modelSelectorRoleState());
		this.#modelSelector?.refreshPresetProfiles();
		this.#settingsSelector?.refreshFromConfiguration([...this.ctx.session.modelRegistry.getModelProfiles().keys()]);
		this.ctx.updateEditorTopBorder();
		this.ctx.ui.requestRender();
	}

	#applyStatusLineSettings(): void {
		this.ctx.statusLine.updateSettings({
			...buildStatusLineSettings(this.ctx.session.settings),
			...(this.#statusLinePreviewActive ? this.#statusLinePreview : undefined),
		});
	}

	showCommandPalette(
		commands: SlashCommand[],
		actions: CommandPaletteAction[],
		executeSlashCommand: (name: string) => Promise<void>,
	): void {
		const seenCommands = new Set<string>();
		const entries: CommandPaletteEntry[] = [
			...actions.map(action => ({
				id: `action:${action.id}`,
				label: action.label,
				description: action.id,
				keybinding: this.ctx.keybindings.getDisplayString(action.id as AppKeybinding) || undefined,
				searchText: action.id,
				handler: action.handler,
			})),
			...commands
				.filter(command => {
					if (seenCommands.has(command.name)) return false;
					seenCommands.add(command.name);
					return true;
				})
				.map(command => ({
					id: `command:${command.name}`,
					label: `/${command.name}`,
					description: command.description ?? "Slash command",
					searchText: command.name,
					handler: () => executeSlashCommand(command.name),
				})),
		];

		this.showSelector(done => {
			const selector = new CommandPaletteComponent(
				entries,
				entry => {
					done();
					void Promise.resolve()
						.then(() => entry.handler?.())
						.catch(error => {
							this.ctx.showError(operatorErrorMessage(error, String(error)));
						});
				},
				done,
			);
			return { component: selector, focus: selector };
		});
	}
	showProviderOnboarding(): void {
		this.showSelector(done => {
			const selector = new ProviderOnboardingSelectorComponent(
				(action: ProviderOnboardingAction) => {
					done();
					if (action === "custom-provider-wizard") this.showCustomProviderWizard();
					else if (action === "oauth-login") void this.showOAuthSelector("login");
					else if (action === "import-credentials") void this.#handleCredentialImport();
					else this.ctx.showStatus(formatProviderOnboardingCommandGuide());
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	async showFrictionlessOnboarding(): Promise<void> {
		const agentDir = this.ctx.session.getSessionAgentDir();
		const languagePreference = resolveExplicitUiLanguage(
			this.ctx.settings.has("ui.language") ? this.ctx.settings.get("ui.language") : undefined,
			process.env.GJC_UI_LANGUAGE,
		);
		let selectedLanguage: UiLanguage = languagePreference.language;
		if (!languagePreference.hasPreference && this.ctx.settings.canPersistDurableConfig()) {
			const decision = Promise.withResolvers<UiLanguage | undefined>();
			let settled = false;
			let unregisterStop: (() => void) | undefined;
			const finish = (language: UiLanguage | undefined): void => {
				if (settled) return;
				settled = true;
				unregisterStop?.();
				decision.resolve(language);
			};
			this.showSelector(done => {
				unregisterStop = this.ctx.onStop(() => {
					done();
					finish(undefined);
				});
				const selector = new InterfaceLanguageSelectorComponent(
					language => {
						done();
						finish(language);
					},
					() => {
						done();
						finish(undefined);
					},
				);
				return { component: selector, focus: selector };
			});
			selectedLanguage = (await decision.promise) ?? "en";
			try {
				await this.ctx.settings.commitAtomicBatch([{ path: "ui.language", op: "set", value: selectedLanguage }]);
			} catch (error) {
				this.ctx.showError(
					error instanceof Error
						? `${error.message}; continuing in English.`
						: "Cannot save the interface language; continuing in English.",
				);
				selectedLanguage = "en";
			}
		} else if (!languagePreference.hasPreference) {
			this.ctx.showError("Cannot save the interface language; continuing in English.");
		}
		const presence = await discoverOnboardingRootPresence();
		// An explicit `/language` (or settings) selection outranks locale and transcript evidence.
		const profileOptions = {
			osLocale: Intl.DateTimeFormat().resolvedOptions().locale,
			preferredLanguage: selectedLanguage,
		};
		const initialProfile = deriveOnboardingProfile([], profileOptions);

		const open = (profile: OnboardingProfile, stage: FrictionlessOnboardingStage): void => {
			const text = getFrictionlessOnboardingCopy(profile.language);
			this.showSelector(done => {
				const selector = new FrictionlessOnboardingSelectorComponent(
					profile,
					async action => {
						if (action === "analyze") {
							const evidence = await analyzeOnboardingEvidence(presence);
							const analyzed = deriveOnboardingProfile(evidence, profileOptions);
							done();
							open(analyzed, analyzed.operations?.length ? "preview" : "manual");
							return;
						}
						if (action === "manual") {
							done();
							open(profile, "manual");
							return;
						}
						const manualIntent =
							action === "manual-migration" ? "migration" : action === "manual-learn" ? "commands" : undefined;
						if (manualIntent) {
							done();
							open(createManualOnboardingProfile(profile.language, manualIntent), "preview");
							return;
						}
						if (action === "apply") {
							const operation = profile.operations?.[0];
							const confirmed = await this.ctx.showHookConfirm(
								text.confirmTitle,
								profile.migrationMap.join("\n") || text.noChanges,
							);
							done();
							if (!shouldPersistCompletion(operation, confirmed)) {
								open(profile, "preview");
								return;
							}
							this.ctx.handleHelpCommand();
							const saved = await writeOnboardingState({ version: 1, decision: "completed", profile }, agentDir);
							if (!saved) {
								this.ctx.showError(text.persistFailed);
								return;
							}
							this.ctx.showStatus(text.completed);
							return;
						}
						if (action === "skip") {
							const saved = await writeOnboardingState({ version: 1, decision: "skipped" }, agentDir);
							if (saved) {
								done();
								this.ctx.showStatus(text.skipped);
							} else this.ctx.showError(text.persistFailed);
							return;
						}
						done();
					},
					done,
					profile.language,
					stage,
				);
				return { component: selector, focus: selector };
			});
		};

		open(initialProfile, "disclosure");
	}

	#anthropicCredentialDestinationResolver(): AnthropicCredentialBaseUrlResolver | undefined {
		const registry = this.ctx.session.modelRegistry;
		if (typeof registry.getCredentialBaseUrl !== "function") return undefined;
		return () => registry.getCredentialBaseUrl("anthropic");
	}

	async #handleCredentialImport(): Promise<void> {
		this.ctx.showStatus("Scanning for existing Claude Code / Codex CLI / Kiro CLI credentials…");
		const preview = await runExternalCredentialAutoImport({
			authStorage: {
				importCredentialIfAbsent: async () => ({
					inserted: false,
					reason: "skipped-existing",
					provider: "",
					entries: [],
				}),
			},
			trigger: "bare-login",
			resolveAnthropicCredentialBaseUrl: this.#anthropicCredentialDestinationResolver(),
		});
		const result = preview.discovery ?? { importable: [], skipped: [], environment: [] };
		const candidates = filterAutoImportOAuthCredentials(result.importable);
		const summaryLines = formatDiscoverySummary({ ...result, importable: candidates });

		if (candidates.length === 0) {
			this.ctx.chatContainer.addChild(new Spacer(1));
			for (const line of summaryLines) {
				this.ctx.chatContainer.addChild(new Text(theme.fg("dim", line), 1, 0));
			}
			this.ctx.chatContainer.addChild(
				new Text(
					theme.fg(
						"warning",
						"No importable Claude/Codex OAuth credentials found. Use /login or add a custom provider.",
					),
					1,
					0,
				),
			);
			this.ctx.ui.requestRender();
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(
			`Import ${candidates.length} credential(s)?`,
			summaryLines.join("\n"),
		);
		if (!confirmed) {
			this.ctx.showStatus("Credential import cancelled.");
			return;
		}

		const summary = await runExternalCredentialAutoImport({
			authStorage: this.ctx.session.modelRegistry.authStorage,
			trigger: "bare-login",
			resolveAnthropicCredentialBaseUrl: this.#anthropicCredentialDestinationResolver(),
		});
		await this.ctx.session.modelRegistry.refresh("online-if-uncached", this.ctx.session.credentialSessionId);

		this.ctx.chatContainer.addChild(new Spacer(1));
		for (const credential of summary.imported) {
			this.ctx.chatContainer.addChild(
				new Text(
					theme.fg("success", `${theme.status.success} Imported ${credential.provider} (${credential.source})`),
					1,
					0,
				),
			);
		}
		for (const skip of summary.skipped) {
			this.ctx.chatContainer.addChild(
				new Text(theme.fg("dim", `${theme.status.info} Skipped ${skip.credential.provider}: ${skip.reason}`), 1, 0),
			);
		}
		for (const failure of summary.failures) {
			const provider = failure.credential?.provider ?? failure.origin ?? "credential discovery";
			this.ctx.chatContainer.addChild(
				new Text(theme.fg("error", `${theme.status.error} Failed ${provider}: ${failure.failureClass}`), 1, 0),
			);
		}
		if (summary.imported.length > 0) {
			this.ctx.chatContainer.addChild(new Text(theme.fg("dim", `Credentials saved to ${getAgentDbPath()}`), 1, 0));
		}
		this.ctx.ui.requestRender();
	}

	showCustomModelPresetWizard(snapshot: ModelProfileConfig): void {
		this.showSelector(done => {
			let wizard: CustomModelPresetWizardComponent;
			const submit = async (input: CustomModelPresetWizardSubmit): Promise<void> => {
				try {
					const profile = await this.ctx.session.modelRegistry.saveCustomModelProfile(input.name, input.profile);
					await this.ctx.session.modelRegistry.refresh("offline", this.ctx.session.credentialSessionId);
					await this.ctx.notifyConfigChanged?.();
					this.ctx.showStatus(`Custom model preset created: ${formatModelProfileDisplayLabel(profile)}`);
					done();
					this.ctx.ui.requestRender();
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					wizard.setSubmitError(`Preset creation failed: ${message}`);
				}
			};
			wizard = new CustomModelPresetWizardComponent(
				snapshot,
				input => {
					void submit(input);
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				() => this.ctx.ui.requestRender(),
			);
			return { component: wizard, focus: wizard };
		});
	}

	async #renameCustomModelPreset(profileName: string, modelSelector: ModelSelectorComponent): Promise<void> {
		const profile = this.ctx.session.modelRegistry.getModelProfile(profileName);
		const currentName = profile ? formatModelProfileDisplayLabel(profile) : profileName;
		const input = await this.ctx.showHookInput(`Rename custom model preset: ${currentName}`, undefined, undefined, {
			initialValue: currentName,
		});
		if (input === undefined) {
			this.ctx.showStatus("Preset rename cancelled.");
			this.ctx.ui.requestRender();
			return;
		}
		try {
			const renamed = await this.ctx.session.modelRegistry.renameCustomModelProfile(profileName, input);
			await this.ctx.session.modelRegistry.refresh("offline", this.ctx.session.credentialSessionId);
			await this.ctx.notifyConfigChanged?.();
			modelSelector.refreshPresetProfiles(renamed.name);
			this.ctx.showStatus(`Custom model preset renamed: ${formatModelProfileDisplayLabel(renamed)}`);
			this.ctx.ui.requestRender();
		} catch (err) {
			this.ctx.showError(`Preset rename failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async #deleteCustomModelPreset(profileName: string, modelSelector: ModelSelectorComponent): Promise<void> {
		const profile = this.ctx.session.modelRegistry.getModelProfile(profileName);
		const profileLabel = profile ? formatModelProfileDisplayLabel(profile) : profileName;
		const confirmed = await this.ctx.showHookConfirm(
			`Delete custom model preset: ${profileLabel}`,
			"Saved sessions keep references to deleted presets and will fail closed until an explicit replacement is selected.",
		);
		if (!confirmed) {
			this.ctx.showStatus("Preset delete cancelled.");
			this.ctx.ui.requestRender();
			return;
		}

		const activeProfile = this.ctx.session.getActiveModelProfile?.();
		let deletedProfile: ModelProfileConfig | undefined;
		const refreshSelectorState = (refreshedProfileName?: string): void => {
			modelSelector.refreshRoleAssignments(this.#modelSelectorRoleState());
			modelSelector.refreshPresetProfiles(refreshedProfileName);
		};
		try {
			if (activeProfile === profileName) throw new ModelProfileReplacementRequiredError(profileName);
			deletedProfile = await this.ctx.session.modelRegistry.deleteCustomModelProfile(profileName);
			await this.ctx.session.modelRegistry.refresh("offline", this.ctx.session.credentialSessionId);
			await this.ctx.notifyConfigChanged?.();
			refreshSelectorState();
			this.ctx.showStatus(`Custom model preset deleted: ${profileLabel}`);
			this.ctx.ui.requestRender();
		} catch (err) {
			let presetRestoreError: unknown;
			if (deletedProfile) {
				try {
					await this.ctx.session.modelRegistry.saveCustomModelProfile(profileName, deletedProfile);
					await this.ctx.session.modelRegistry.refresh("offline", this.ctx.session.credentialSessionId);
				} catch (restoreErr) {
					presetRestoreError = restoreErr;
				}
			}
			if (deletedProfile) refreshSelectorState(profileName);
			if (presetRestoreError) {
				this.ctx.showError(
					`Preset delete failed and preset restore failed: ${presetRestoreError instanceof Error ? presetRestoreError.message : String(presetRestoreError)}`,
				);
				return;
			}
			this.ctx.showError(`Preset delete failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	showCustomProviderWizard(): void {
		this.showSelector(done => {
			let wizard: CustomProviderWizardComponent;
			const submit = async (input: CustomProviderWizardSubmit): Promise<void> => {
				// Component-owned generation: revision or cancel after submit
				// start invalidates this attempt. Both completion branches
				// check it so a stale refresh cannot report success or
				// rerender over inputs the user has since revised.
				const generation = wizard.currentSubmitGeneration();
				const isCurrentSubmission = (): boolean => wizard.isSubmitCurrent(generation);
				try {
					const { result, recoveryHint } = await addLiveApiCompatibleProvider(
						{
							...input,
							authStorage: this.ctx.session.modelRegistry.authStorage,
						},
						this.ctx.session.modelRegistry,
						this.ctx.session.credentialSessionId,
					);
					await this.ctx.notifyConfigChanged?.();
					// A late settle after Esc-cancel or a mid-submit revision
					// must not drive completion UI: done() restores the
					// composer and could close a selector the user opened
					// after dismissal, and a stale refresh must not report
					// success over revised inputs.
					if (!isCurrentSubmission()) return;
					this.ctx.showStatus(
						recoveryHint
							? `${formatProviderSetupResult(result)}\n${recoveryHint}`
							: formatProviderSetupResult(result),
					);
					wizard.complete();
					done();
					this.ctx.ui.requestRender();
				} catch (err) {
					if (!isCurrentSubmission()) return;
					const message = err instanceof Error ? err.message : String(err);
					wizard.setSubmitError(`Provider setup failed: ${message}`);
				}
			};
			wizard = new CustomProviderWizardComponent(
				input => {
					return submit(input);
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				() => this.ctx.ui.requestRender(),
				{
					discoverModels: async request => probeOpenAIModelsList(request),
				},
			);
			return { component: wizard, focus: wizard };
		});
	}

	showEffortSelector(): void {
		const model = this.ctx.session.model;
		if (model && getMiniMaxThinkingMode(model) === "always-on") {
			this.ctx.showStatus("Reasoning is always on for MiniMax M2.x; disabling and effort control are unsupported.");
			return;
		}
		const availableLevels = [
			ThinkingLevel.Inherit,
			...(modelSupportsThinkingOff(model) ? [ThinkingLevel.Off] : []),
			...this.ctx.session.getAvailableThinkingLevels(),
		];

		this.showSelector(done => {
			const selector = new ThinkingSelectorComponent(
				this.ctx.session.thinkingLevel,
				availableLevels,
				async selection => {
					const { level, persistDefault } = selection;
					const configuredDefault = this.ctx.settings.get("defaultThinkingLevel");
					const levelToApply = level === ThinkingLevel.Inherit ? configuredDefault : level;
					try {
						await this.ctx.session.setThinkingLevelForControl(level, persistDefault);
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
					done();

					const effectiveLevel = this.ctx.session.thinkingLevel ?? ThinkingLevel.Off;
					const requestedLabel =
						level === ThinkingLevel.Inherit
							? `${level} (configured default: ${configuredDefault})`
							: getThinkingLevelMetadata(level, model).label;
					const effectiveLabel = getThinkingLevelMetadata(effectiveLevel, model).label;
					const clampedSuffix =
						effectiveLevel === levelToApply
							? ""
							: ` Requested ${getThinkingLevelMetadata(levelToApply, model).label}; effective ${effectiveLabel}.`;

					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorBorderColor();
					this.ctx.updateEditorTopBorder();
					if (persistDefault) void this.ctx.notifyConfigChanged?.();
					this.ctx.ui.requestRender();
					const scopeLabel = persistDefault ? "Default reasoning effort" : "Reasoning effort";
					this.ctx.showStatus(
						`${scopeLabel} set to ${requestedLabel}. Effective effort: ${effectiveLabel}.${clampedSuffix}`,
					);
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				model,
			);
			return { component: selector, focus: selector };
		});
	}
	showSettingsSelector(): void {
		getAvailableThemes().then(availableThemes => {
			this.showSelector(done => {
				const notificationsOperations = createNotificationsEditorOperations(this.ctx);

				const selector = new SettingsSelectorComponent(
					{
						settings: this.ctx.session.settings,
						availableThinkingLevels: [...this.ctx.session.getAvailableThinkingLevels()],
						thinkingLevel: this.ctx.session.thinkingLevel,
						availableThemes,
						availableModelProfiles: [...this.ctx.session.modelRegistry.getModelProfiles().keys()],
						cwd: getProjectDir(),
						gjcRuntimeSnapshot: this.ctx.session.gjcRuntimeSnapshot,
						gjcActivationGeneration: this.ctx.session.gjcActivationGeneration,
					},
					{
						onChange: (id, value) => this.handleSettingChange(id, value),
						onError: message => this.ctx.showError(message),
						onThemePreview: themeName => {
							return previewTheme(themeName).then(result => {
								if (!result.success && result.error && !isThemePreviewSuperseded(result)) {
									this.ctx.showError(`Failed to preview theme: ${result.error}`);
								}
								this.#refreshThemeUi();
							});
						},
						onThemePreviewCancel: themeName => {
							return restoreThemePreview(themeName).then(result => {
								if (!result.success && result.error && !isThemePreviewSuperseded(result)) {
									this.ctx.showError(`Failed to restore theme preview: ${result.error}`);
								}
								this.#refreshThemeUi();
							});
						},
						onThemeCommit: async (path, themeName, previousTheme) => {
							if (!this.ctx.session.settings.canWriteDurableConfig()) {
								this.ctx.showError(
									"Cannot change settings while config.yml has invalid YAML syntax. Repair config.yml and reload settings.",
								);
								return false;
							}
							const applied = await restoreThemePreview(themeName);
							if (!applied.success) {
								if (applied.error && !isThemePreviewSuperseded(applied)) {
									this.ctx.showError(`Failed to apply theme "${themeName}": ${applied.error}`);
								}
								const restored = await restoreThemePreview(previousTheme);
								if (!restored.success && restored.error && !isThemePreviewSuperseded(restored)) {
									this.ctx.showError(`Failed to restore theme preview: ${restored.error}`);
								}
								this.#refreshThemeUi();
								return false;
							}
							try {
								this.ctx.session.settings.set(path, themeName);
							} catch (error) {
								await restoreThemePreview(previousTheme);
								this.ctx.showError(error instanceof Error ? error.message : String(error));
								this.#refreshThemeUi();
								return false;
							}
							this.#refreshThemeUi();
							return true;
						},
						onPetPreview: mode => {
							this.ctx.previewPetMode(mode as PetMode);
						},
						onPetCommit: mode => this.ctx.commitPetPreviewMode(mode as PetMode),
						onStatusLinePreview: previewSettings => {
							if (this.#statusLinePreviewActive) this.#statusLinePreview = previewSettings;
							this.#applyStatusLineSettings();
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
						onStatusLinePreviewStart: () => {
							this.#statusLinePreviewActive = true;
							this.#statusLinePreview = undefined;
						},
						onStatusLinePreviewEnd: () => {
							this.#statusLinePreviewActive = false;
							this.#statusLinePreview = undefined;
							this.#applyStatusLineSettings();
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
						getStatusLinePreview: (width?: number) => {
							// Return the rendered status line for inline preview
							const availableWidth =
								width ?? this.ctx.editor.getTopBorderAvailableWidth(this.ctx.ui.terminal.columns);
							return this.ctx.statusLine.getPreviewContent(availableWidth);
						},
						getStatusLinePreviewForSettings: (previewSettings, width?: number) => {
							const availableWidth =
								width ?? this.ctx.editor.getTopBorderAvailableWidth(this.ctx.ui.terminal.columns);
							return this.ctx.statusLine.getPreviewContentForSettings(availableWidth, {
								...buildStatusLineSettings(this.ctx.session.settings),
								...previewSettings,
							});
						},
						getStatusLinePreviewPartsForSettings: (previewSettings, width?: number) => {
							const availableWidth =
								width ?? this.ctx.editor.getTopBorderAvailableWidth(this.ctx.ui.terminal.columns);
							return this.ctx.statusLine.getPreviewPartsForSettings(availableWidth, {
								...buildStatusLineSettings(this.ctx.session.settings),
								...previewSettings,
							});
						},
						onPluginsChanged: () => {
							this.ctx.ui.requestRender();
						},
						onRenderRequested: () => this.ctx.ui.requestRender(),
						createProviderOrderEditor: closeEditor => {
							// The editor owns the context lifecycle: dispose() on
							// close or external teardown releases the subscriptions,
							// so the controller only wires change repaints here.
							let editor: ProviderOrderEditorComponent | undefined;
							const context = new ProviderOrderContext(
								this.ctx.session.modelRegistry,
								this.ctx.session.settings,
								() => {
									editor?.refresh();
									this.ctx.ui.requestRender();
								},
								this.ctx.session.credentialSessionId,
							);
							try {
								editor = new ProviderOrderEditorComponent(
									context,
									() => {
										closeEditor();
										this.ctx.ui.requestRender();
									},
									message => this.ctx.showError(message),
								);
							} catch (error) {
								// The context subscribed to settings/auth in its constructor.
								// If editor construction fails the editor disposes it before
								// rethrowing (initial rebuild failure); dispose again here so
								// failures before that point (e.g. UI setup) can't leak the
								// subscriptions this closure created.
								context.dispose();
								throw error;
							}
							return editor;
						},
						onCancel: () => {
							done();
							// Restore status line to saved settings
							this.ctx.statusLine.updateSettings(buildStatusLineSettings(this.ctx.session.settings));
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
					},
					notificationsOperations,
				);
				this.#settingsSelector = selector;
				return { component: selector, focus: selector };
			});
		});
	}

	#refreshThemeUi(): void {
		this.ctx.statusLine.invalidate();
		this.ctx.updateEditorTopBorder();
		this.ctx.ui.requestRender();
	}

	showThemeSelector(): void {
		getAvailableThemes().then(availableThemes => {
			const initialTheme = getCurrentThemeName() ?? "red-claw";
			const settingsPath = getDetectedThemeSettingsPath();
			const savedTheme = settings.get(settingsPath);
			this.showSelector(done => {
				const restoreAndClose = () => {
					void restoreThemePreview(initialTheme).then(result => {
						if (!result.success && result.error) {
							this.ctx.showError(`Failed to restore theme preview: ${result.error}`);
						}
						this.#refreshThemeUi();
					});
					done();
				};
				const selector = new ThemeSelectorComponent(
					initialTheme,
					availableThemes,
					themeName => {
						if (!settings.canWriteDurableConfig()) {
							this.ctx.showError(
								"Cannot change settings while config.yml has invalid YAML syntax. Repair config.yml and reload settings.",
							);
							restoreAndClose();
							return;
						}
						try {
							settings.set(settingsPath, themeName);
						} catch (error) {
							if (!settings.canWriteDurableConfig()) {
								this.ctx.showError(error instanceof Error ? error.message : String(error));
								restoreAndClose();
								return;
							}
							throw error;
						}
						void restoreThemePreview(themeName).then(result => {
							if (!result.success && result.error && !isThemePreviewSuperseded(result)) {
								this.ctx.showError(`Failed to apply theme: ${result.error}`);
								settings.set(settingsPath, savedTheme);
								void restoreThemePreview(initialTheme).then(recovery => {
									if (!recovery.success && recovery.error && !isThemePreviewSuperseded(recovery)) {
										this.ctx.showError(`Failed to restore theme preview: ${recovery.error}`);
									}
									this.#refreshThemeUi();
								});
								return;
							}
							this.#refreshThemeUi();
							done();
						});
					},
					restoreAndClose,
					themeName => {
						void previewTheme(themeName).then(result => {
							if (!result.success && result.error) {
								this.ctx.showError(`Failed to preview theme: ${result.error}`);
							}
							this.#refreshThemeUi();
						});
					},
				);
				return { component: selector, focus: selector.getSelectList() };
			});
		});
	}

	showPetSelector(): void {
		const stored = settings.get("pet.mode");
		const initial: PetMode = resolvePetMode(stored);
		this.showSelector(done => {
			// Live-preview via previewMode (no editor re-mount, so the overlay stays);
			// Enter commits + persists, Esc restores the initial skin.
			const selector = new PetSelectorComponent(
				initial,
				mode => {
					if (this.ctx.setPetMode(mode)) {
						done();
					}
				},
				() => {
					this.ctx.previewPetMode(initial);
					done();
				},
				mode => {
					this.ctx.previewPetMode(mode);
				},
				isPetAvailable(),
			);
			return { component: selector, focus: selector.getSelectList() };
		});
	}
	async showHistorySearch(): Promise<void> {
		const historyStorage = await this.ctx.ensureHistoryStorage();
		if (!historyStorage) return;

		this.showSelector(done => {
			const component = new HistorySearchComponent(
				historyStorage,
				prompt => {
					done();
					this.ctx.editor.setText(prompt);
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component, focus: component };
		});
	}

	/**
	 * Show the Extension Control Center dashboard.
	 * Replaces /status with a unified view of all providers and extensions.
	 */
	async showExtensionsDashboard(): Promise<void> {
		const dashboard = await ExtensionDashboard.create(getProjectDir(), this.ctx.settings, this.ctx.ui.terminal.rows);
		this.showSelector(done => {
			dashboard.onClose = () => {
				done();
				this.ctx.ui.requestRender();
			};
			dashboard.onRequestRender = () => {
				this.ctx.ui.requestRender();
			};
			return { component: dashboard, focus: dashboard };
		});
	}

	/**
	 * Show the `/extensions` umbrella local-customization dashboard (skills,
	 * hooks, MCPs, import) — a separate surface from the provider-focused
	 * Extension Control Center above (issue #4291).
	 */
	async showCustomizationDashboard(): Promise<void> {
		let dashboard: CustomizationDashboard;
		try {
			dashboard = await CustomizationDashboard.create(getProjectDir(), this.ctx.settings);
		} catch (error) {
			this.ctx.showError(`Failed to open /extensions: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		this.showSelector(done => {
			dashboard.onClose = () => {
				done();
				this.ctx.ui.requestRender();
			};
			dashboard.onRequestRender = () => {
				this.ctx.ui.requestRender();
			};
			return { component: dashboard, focus: dashboard };
		});
	}

	/**
	 * Show the Agent Control Center dashboard.
	 */
	async showAgentsDashboard(): Promise<void> {
		const activeModel = this.ctx.session.model;
		const activeModelPattern = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
		const defaultModelPattern = this.ctx.settings.getModelRole("default");
		const dashboard = await AgentDashboard.create(getProjectDir(), this.ctx.settings, this.ctx.ui.terminal.rows, {
			modelRegistry: this.ctx.session.modelRegistry,
			activeModelPattern,
			defaultModelPattern: selectorHead(defaultModelPattern),
			credentialSessionId: this.ctx.session.credentialSessionId,
		});
		this.showSelector(done => {
			dashboard.onClose = () => {
				done();
				this.ctx.ui.requestRender();
			};
			dashboard.onRequestRender = () => {
				this.ctx.ui.requestRender();
			};
			return { component: dashboard, focus: dashboard };
		});
	}

	/**
	 * Handle setting changes from the settings selector.
	 * Most settings are saved directly via SettingsManager in the definitions.
	 * This handles side effects and session-specific settings.
	 */
	handleSettingChange(id: string, value: unknown): void | Promise<void> {
		// Discovery provider toggles
		if (id.startsWith("discovery.")) {
			const providerId = id.replace("discovery.", "");
			if (value) {
				enableProvider(providerId);
			} else {
				disableProvider(providerId);
			}
			return;
		}

		switch (id) {
			// Session-managed settings (not in SettingsManager)
			case "autoCompact":
				this.ctx.session.setAutoCompactionEnabled(value as boolean);
				this.ctx.statusLine.setAutoCompactEnabled(value as boolean);
				break;
			case "steeringMode":
				this.ctx.session.setSteeringMode(value as "all" | "one-at-a-time");
				break;
			case "followUpMode":
				this.ctx.session.setFollowUpMode(value as "all" | "one-at-a-time");
				break;
			case "toolInterruptPolicy":
				this.ctx.session.setToolInterruptPolicy(value as "abort_tools" | "finish_tools");
				break;
			case "thinkingLevel":
			case "defaultThinkingLevel": {
				const session = this.ctx.session;
				return session.setThinkingLevelForControl(value as ThinkingLevel, true).then(() => {
					if (this.ctx.session !== session || this.ctx.isStopped?.()) return;
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorBorderColor();
					this.ctx.ui.requestRender();
				});
			}

			case "serviceTier": {
				const session = this.ctx.session;
				const serviceTier = value === "none" ? undefined : (value as ServiceTier);
				return session.setServiceTier(serviceTier).then(
					() => {
						if (this.ctx.session !== session || this.ctx.isStopped?.()) return;
						this.ctx.statusLine.invalidate();
						this.ctx.updateEditorBorderColor();
						this.ctx.updateEditorTopBorder();
						this.ctx.ui.requestRender();
					},
					error => {
						this.ctx.showError(
							`Failed to apply Service Tier: ${error instanceof Error ? error.message : String(error)}`,
						);
					},
				);
			}

			case "modelProfile.default": {
				// Applying the default profile live mirrors the /model preset flow so the
				// running session switches immediately, not only on next startup.
				const profileName = typeof value === "string" ? value : "";
				if (!profileName) break;
				this.#applyModelProfile(profileName, true)
					.then(() => this.ctx.ui.requestRender())
					.catch(error => {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					});
				break;
			}
			case "clearOnShrink":
				this.ctx.ui.setClearOnShrink(value as boolean);
				break;

			case "compaction.idleEnabled":
			case "compaction.idleThresholdTokens":
			case "compaction.idleTimeoutSeconds":
				this.ctx.eventController.refreshIdleCompactionTimer();
				break;

			case "autocompleteMaxVisible":
				this.ctx.editor.setAutocompleteMaxVisible(typeof value === "number" ? value : Number(value));
				break;

			case "stt.enabled":
				if (value === true) {
					void configureSttFromSettings({
						modelName: this.ctx.session.settings.get("stt.modelName"),
						setEnabled: enabled => this.ctx.session.settings.set("stt.enabled", enabled),
						flush: () => this.ctx.session.settings.flushOrThrow(),
						showStatus: message => this.ctx.showStatus(message),
						showError: message => this.ctx.showError(message),
					});
				}
				break;

			// Settings with UI side effects
			case "showImages":
				for (const child of this.ctx.chatContainer.children) {
					if (child instanceof ToolExecutionComponent) {
						child.setShowImages(value as boolean);
					} else if (child instanceof UserMessageComponent) {
						child.setShowImages(value as boolean);
					}
				}
				break;
			case "hideThinking":
				this.ctx.hideThinkingBlock = value as boolean;
				this.ctx.session.agent.hideThinkingSummary = value as boolean;
				for (const child of this.ctx.chatContainer.children) {
					if (child instanceof AssistantMessageComponent) {
						child.setHideThinkingBlock(value as boolean);
					}
				}
				this.ctx.rebuildChatFromMessages("reconcile-same-transcript");
				break;
			case "theme": {
				setTheme(value as string, true, { shouldApply: () => !this.ctx.isStopped?.() }).then(result => {
					if (this.ctx.isStopped?.()) return;
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
					if (!result.success) {
						this.ctx.showError(`Failed to load theme "${value}": ${result.error}\nFell back to dark theme.`);
					}
				});
				break;
			}
			case "theme.dark":
			case "theme.light": {
				restoreThemePreview(value as string).then(result => {
					if (this.ctx.isStopped?.()) return;
					this.#refreshThemeUi();
					if (!result.success && result.error && !isThemePreviewSuperseded(result)) {
						this.ctx.showError(`Failed to apply theme "${value}": ${result.error}`);
					}
				});
				break;
			}
			case "pet.mode":
				// The settings submenu already persisted the value; apply it to the live
				// widget via previewMode (the settings overlay is still open, so a full
				// re-mount would tear it down — restoreComposer re-mounts on close).
				this.ctx.previewPetMode(value as PetMode);
				break;
			case "symbolPreset": {
				setSymbolPreset(value as "unicode" | "nerd" | "ascii").then(() => {
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "colorBlindMode": {
				setColorBlindMode(value === "true" || value === true).then(() => {
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "statusLine.showActionHints": {
				this.ctx.updateEditorChrome();
				break;
			}
			case "statusLinePreset":
			case "statusLine.preset":
			case "statusLineSeparator":
			case "statusLine.separator":
			case "statusLineShowHooks":
			case "statusLine.showHookStatus":
			case "statusLine.sessionAccent":
			case "statusLine.maxRows":
			case "statusLine.leftSegments":
			case "statusLine.rightSegments":
			case "statusLine.segmentOptions":
			case "statusLineSegments":
			case "statusLineModelThinking":
			case "statusLinePathAbbreviate":
			case "statusLinePathMaxLength":
			case "statusLinePathStripWorkPrefix":
			case "statusLineGitShowBranch":
			case "statusLineGitShowStaged":
			case "statusLineGitShowUnstaged":
			case "statusLineGitShowUntracked":
			case "statusLineTimeFormat":
			case "statusLineTimeShowSeconds": {
				this.ctx.statusLine.updateSettings(buildStatusLineSettings(this.ctx.session.settings));
				this.ctx.updateEditorTopBorder();
				this.ctx.ui.requestRender();
				break;
			}
			// Provider settings - update runtime preferences
			case "providers.webSearch":
				if (typeof value === "string" && isSearchProviderPreference(value)) {
					setPreferredSearchProvider(value);
				}
				break;
			case "web_search.fallback":
				if (Array.isArray(value)) {
					setSearchFallbackProviders(
						value.filter(item => typeof item === "string" && isConfigurableSearchProviderId(item)),
					);
				}
				break;
			case "web_search.timeout":
				if (typeof value === "number" && Number.isFinite(value) && value > 0) {
					setSearchHardTimeoutMs(value * 1000);
				}
				break;
			// MCP update injection - live subscribe/unsubscribe
			case "mcp.notifications":
				this.ctx.mcpManager?.setNotificationsEnabled(value as boolean);
				break;

			// All other settings are handled by the definitions (get/set on SettingsManager)
			// No additional side effects needed
		}
	}

	/**
	 * Activate a model profile through the shared /model + /settings path: swap the
	 * live session model (and, when persistDefault, persist it as the startup
	 * default) then refresh the status surfaces. Rethrows so callers surface errors.
	 */
	async #applyModelProfile(profileName: string, persistDefault: boolean): Promise<void> {
		this.ctx.session.markUserModelSelection();
		const profileLabel = formatModelProfileDisplayLabel(
			this.ctx.session.modelRegistry.getModelProfile(profileName) ?? { name: profileName },
		);
		await this.ctx.session.withSdkControlMutation(() =>
			activateModelProfile(
				{
					session: this.ctx.session,
					modelRegistry: this.ctx.session.modelRegistry,
					settings: this.ctx.session.settings,
					profileName,
				},
				{ persistDefault },
			),
		);
		this.ctx.statusLine.invalidate();
		this.ctx.updateEditorBorderColor();
		this.ctx.showStatus(persistDefault ? `Default model profile: ${profileLabel}` : `Model profile: ${profileLabel}`);
	}

	previewSmartRouting(draft: AutoroutingSetup): RoutingSettingsPreview {
		return this.#smartRouting.previewSmartRouting(draft);
	}

	async #runSmartRoutingIntent<T extends RoutingSettingsOutcome>(
		label: string,
		operation: () => Promise<T>,
	): Promise<T> {
		this.ctx.showStatus(`${label} smart-routing settings…`);
		let result: T;
		try {
			result = await operation();
		} catch (error) {
			this.#updateSmartRoutingUi(() => this.ctx.showError(error instanceof Error ? error.message : String(error)));
			this.#updateSmartRoutingUi(() => this.ctx.ui.requestRender());
			throw error;
		}
		this.#updateSmartRoutingUi(() =>
			this.ctx.showStatus(
				`${label} smart-routing settings ${result.durability === "persisted" ? "saved" : "updated in memory"}.`,
			),
		);
		this.#updateSmartRoutingUi(() => this.ctx.ui.requestRender());
		return result;
	}

	#updateSmartRoutingUi(update: () => void): void {
		try {
			update();
		} catch {
			logger.warn("Smart-routing UI update failed", { classification: "smart-routing-ui-update-failed" });
		}
	}

	#refreshSmartRoutingUi(selector: ModelSelectorComponent, preview?: RoutingSettingsPreview): void {
		try {
			selector.refreshSmartRoutingState(preview);
		} catch {
			this.#updateSmartRoutingUi(() => selector.markSmartRoutingEffectiveStateUnknown());
		}
	}

	async applySmartRouting(
		draft: AutoroutingSetup,
		options?: { preview?: RoutingSettingsPreview; confirmHandEdit?: boolean },
	): Promise<RoutingSettingsPreview> {
		return (await this.#runSmartRoutingIntent("Apply", () => this.#smartRouting.applySmartRouting(draft, options)))
			.preview;
	}

	async refreshSmartRouting(options?: {
		preview?: RoutingSettingsPreview;
		confirmHandEdit?: boolean;
	}): Promise<RoutingSettingsPreview> {
		return (await this.#runSmartRoutingIntent("Refresh", () => this.#smartRouting.refreshSmartRouting(options)))
			.preview;
	}

	async clearGeneratedSetup(): Promise<void> {
		await this.#runSmartRoutingIntent("Clear", () => this.#smartRouting.clearGeneratedSetup());
	}

	async setAutoroutingEnabled(enabled: boolean): Promise<void> {
		await this.#runSmartRoutingIntent("Toggle", () => this.#smartRouting.setAutoroutingEnabled(enabled));
	}

	/**
	 * The default model saved in the session log, used as the /model default
	 * display and edit baseline when the session has no active profile. Bare
	 * legacy/startup-override heads are normalized with known thinking and
	 * fallback-tail metadata so the displayed saved model matches the session.
	 */
	#exactDefaultSelectors(): ReadonlySet<string> {
		const registry = this.ctx.session.modelRegistry;
		if (!registry || typeof registry.getAll !== "function") return new Set();
		const models = registry.getAll(this.ctx.session.credentialSessionId);
		return new Set(models.map(model => `${model.provider}/${model.id}`));
	}

	#defaultModelRoleView(): DefaultModelRoleView {
		const session = this.ctx.session;
		const configuredChain = session.getConfiguredModelChain?.("default");
		const savedSelector = session.getSessionDefaultModelSelector?.();
		const exactSelectors = this.#exactDefaultSelectors();
		const chainState = session.getConfiguredModelChainState?.("default");
		const hasSessionBase = (configuredChain?.length ?? 0) > 0 || savedSelector !== undefined;
		const settingsDefault = normalizeModelSelectorValue(
			hasSessionBase
				? this.ctx.settings.getGlobal("modelRoles")?.default
				: (this.ctx.settings.getModelRole?.("default") ?? this.ctx.settings.getGlobal("modelRoles")?.default),
		);
		const savedChain = normalizeSavedDefaultModelChain({
			configuredChain,
			sessionDefaultSelector: savedSelector,
			settingsDefaultChain: settingsDefault,
			chainState: chainState
				? {
						origin: chainState.origin,
						identity: chainState.identity,
						explicitHead: chainState.explicitHead,
						...(chainState.preserveGlobalProfile ? { preserveGlobalProfile: true as const } : {}),
					}
				: undefined,
			exactSelectors,
			liveModel: session.model,
			liveThinkingLevel: session.thinkingLevel,
		});
		const fallbackState = session.getDefaultFallbackRuntimeState?.();
		const fallbackEntries = fallbackState?.chain.entries;
		const fallbackIndex = fallbackState?.controller.activeIndex;
		const fallbackActive =
			fallbackEntries !== undefined &&
			fallbackEntries.length > 1 &&
			fallbackIndex !== undefined &&
			fallbackIndex > 0 &&
			fallbackIndex < fallbackEntries.length;
		const defaultRoleOverride = session.getSessionModelProfileState?.()?.roleOverrides.modelRoles.default;
		const savedCleared =
			savedChain === undefined &&
			(defaultRoleOverride === null || (Array.isArray(defaultRoleOverride) && defaultRoleOverride.length === 0));
		return resolveDefaultModelRoleView({
			savedChain,
			savedCleared,
			settings: this.ctx.settings,
			modelRegistry: session.modelRegistry,
			credentialSessionId: session.credentialSessionId,
			activeModelProfile: session.getActiveModelProfile?.(),
			liveModel: session.model,
			liveThinkingLevel: session.thinkingLevel,
			fallbackActive,
		});
	}

	#modelSelectorRoleState() {
		const session = this.ctx.session;
		const activeModelProfile = session.getActiveModelProfile?.();
		const defaultRoleView = this.#defaultModelRoleView();
		return {
			currentModel: session.model,
			currentThinkingLevel: session.thinkingLevel,
			activeModelProfile,
			configuredDefaultChain: activeModelProfile ? session.getConfiguredModelChain?.("default") : undefined,
			sessionDefaultChain: defaultRoleView.savedChain.length > 0 ? defaultRoleView.savedChain : undefined,
			defaultRoleView,
			getAgentModelOverrides: () => session.getAgentModelOverrides?.(),
			getModelRole: (role: string) =>
				session.getEffectiveModelRole ? session.getEffectiveModelRole(role) : this.ctx.settings.getModelRole(role),
		};
	}

	#shouldRefreshDefaultModelChain(chain: readonly string[]): boolean {
		const activeProfile = this.ctx.session.getActiveModelProfile?.();
		if (activeProfile !== undefined) return false;
		const effectiveDefault = normalizeModelSelectorValue(
			this.ctx.settings.hasProjectModelRole("default")
				? this.ctx.settings.getModelRole("default")
				: this.ctx.settings.getGlobal("modelRoles")?.default,
		);
		return util.isDeepStrictEqual(effectiveDefault, [...chain]);
	}

	showModelSelector(options?: { temporaryOnly?: boolean; smartRoutingOnly?: boolean }): void {
		this.showSelector(done => {
			let modelSelector: ModelSelectorComponent;
			const refreshRoleAssignments = () => {
				modelSelector.refreshRoleAssignments(this.#modelSelectorRoleState());
			};
			modelSelector = new ModelSelectorComponent(
				this.ctx.ui,
				this.ctx.session.model,
				this.ctx.settings,
				this.ctx.session.modelRegistry,
				this.ctx.session.scopedModels,
				async selection => {
					if (selection.kind === "smartRouting") {
						try {
							switch (selection.intent.kind) {
								case "apply": {
									const preview = await this.applySmartRouting(selection.intent.draft, {
										preview: selection.intent.preview,
										confirmHandEdit: selection.intent.confirmHandEdit,
									});
									this.#refreshSmartRoutingUi(modelSelector, preview);
									return preview;
								}
								case "refresh": {
									const preview = await this.refreshSmartRouting({
										preview: selection.intent.preview,
										confirmHandEdit: selection.intent.confirmHandEdit,
									});
									this.#refreshSmartRoutingUi(modelSelector, preview);
									return preview;
								}
								case "clear":
									await this.clearGeneratedSetup();
									break;
								case "toggle":
									await this.setAutoroutingEnabled(selection.intent.enabled);
									break;
							}
							this.#refreshSmartRoutingUi(modelSelector);
							return;
						} catch (error) {
							if (
								error instanceof RoutingSettingsActivationError &&
								(error.rollback === "conflict" ||
									error.rollback === "failed" ||
									error.rollback === "not-restorable")
							) {
								if (error.durability === "persisted") {
									this.#updateSmartRoutingUi(() => modelSelector.invalidateSmartRoutingState());
								} else {
									this.#refreshSmartRoutingUi(modelSelector);
								}
							}
							throw error;
						}
					}
					const isTrackedSingleAssignment =
						selection.kind === "assignment" && selection.role !== null && selection.roles === undefined;
					try {
						if (selection.kind === "createProfile") {
							done();
							this.showCustomModelPresetWizard(selection.profile);
							return;
						}
						if (selection.kind === "renameProfile") {
							await this.#renameCustomModelPreset(selection.profileName, modelSelector);
							return;
						}
						if (selection.kind === "deleteProfile") {
							await this.#deleteCustomModelPreset(selection.profileName, modelSelector);
							return;
						}
						if (selection.kind === "profile") {
							// Activation waits for the session to go idle before it takes the
							// selection admission. Close the selector first so Enter is not a
							// silent no-op that leaves the menu mounted until the session settles.
							done();
							if (this.ctx.session.isAwaitingIdle) {
								this.ctx.showStatus("Model profile change queued until the agent is idle.");
							}
							this.ctx.ui.requestRender();
							await this.#applyModelProfile(selection.profileName, selection.setDefault);
							this.ctx.ui.requestRender();
							return;
						}
						const { model, role, thinkingLevel, selector: selectedSelector } = selection;
						const observedOwnership =
							role === null ? undefined : readDurableModelProfileOwnership(this.ctx.settings);
						if (role === null) {
							// Temporary: update agent state but don't persist to settings
							await this.ctx.session.setModelTemporary(model, thinkingLevel, {
								cause: "temporary-operation",
								reason: "other",
								onMutationStarted: () => this.ctx.session.markUserModelSelection(),
							});
							this.ctx.session.setDefaultFallbackRuntimeModel(
								selectedSelector ?? formatModelSelectorValue(`${model.provider}/${model.id}`, thinkingLevel),
							);
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							this.ctx.showStatus(`Temporary model: ${selectedSelector ?? model.id}`);
							done();
							this.ctx.ui.requestRender();
						} else if (selection.roles !== undefined) {
							const rollbackSnapshot = this.#captureDefaultAssignmentRollback();
							const targetRoles: readonly GjcModelAssignmentTargetId[] = selection.roles;
							const includesDefault = targetRoles.includes("default");
							const includesRoleAgent = targetRoles.some(targetRole => targetRole !== "default");
							if (includesDefault) {
								if (this.#defaultModelChangePending) {
									done();
									this.ctx.showStatus(
										"A default model change is already queued until the agent is idle; pick again after it applies.",
									);
									this.ctx.ui.requestRender();
									return;
								}
								this.#defaultModelChangePending = true;
							}
							const value =
								selectedSelector ?? formatModelSelectorValue(`${model.provider}/${model.id}`, thinkingLevel);
							const assignments = new Map<GjcModelAssignmentTargetId, string>();
							for (const targetRole of targetRoles) assignments.set(targetRole, value);
							const defaultSelector =
								selectedSelector && thinkingLevel && selectedSelector.endsWith(`:${thinkingLevel}`)
									? selectedSelector.slice(0, -thinkingLevel.length - 1)
									: selectedSelector;
							let defaultMutationStarted = false;
							let defaultUsageSequence: number | undefined;
							let assignmentMutationStarted = false;
							try {
								if (includesRoleAgent) {
									const apiKey = await this.ctx.session.modelRegistry.getApiKey(
										model,
										this.ctx.session.credentialSessionId,
									);
									if (!apiKey) {
										throw new Error(`No API key for ${model.provider}/${model.id}`);
									}
								}
								if (includesDefault && !includesRoleAgent) {
									const apiKey = await this.ctx.session.modelRegistry.getApiKey(
										model,
										this.ctx.session.credentialSessionId,
									);
									if (!apiKey) throw new Error(`No API key for ${model.provider}/${model.id}`);
								}
								if (includesRoleAgent && !includesDefault) this.ctx.session.markUserModelSelection();
								try {
									if (includesDefault) {
										// setModel waits for the running turn before it takes the selection
										// admission. Close the selector first so a pick during a turn does not
										// leave an inert menu mounted until it ends.
										if (this.ctx.session.isAwaitingIdle) {
											done();
											this.ctx.showStatus("Default model change queued until the agent is idle.");
											this.ctx.ui.requestRender();
										}

										await this.ctx.session.setModel(model, "default", {
											observedOwnership,
											assignments,
											selector: defaultSelector,
											thinkingLevel,
											cause: "user-selection",
											// Recorded below once every assignment succeeded; a rollback leaves no usage.
											recordUsage: false,
											onMutationStarted: () => {
												defaultMutationStarted = true;
												defaultUsageSequence = this.ctx.session.beginModelSelectionUsage();
											},
										});
										if (thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit) {
											await this.ctx.session.setThinkingLevelForSession(thinkingLevel);
										}
									}
									if (!includesDefault) {
										assignmentMutationStarted = true;
										const materialized = await materializeActiveModelProfileAssignments({
											session: this.ctx.session,
											settings: this.ctx.settings,
											observedOwnership,
											assignments,
										});
										if (!materialized) {
											await commitModelAssignments(this.ctx.settings, assignments, observedOwnership);
											for (const targetRole of targetRoles) {
												const target = GJC_MODEL_ASSIGNMENT_TARGETS[targetRole];
												this.ctx.session.markProfileRoleOverrideManual?.(target.settingsPath, targetRole);
											}
										}
									}
								} catch (error) {
									await this.#restoreDefaultAssignmentRollback(
										rollbackSnapshot,
										error,
										defaultMutationStarted,
										defaultMutationStarted || assignmentMutationStarted,
									);
								}
							} finally {
								if (includesDefault) {
									this.#defaultModelChangePending = false;
								}
							}
							modelSelector.refreshRoleAssignments(this.#modelSelectorRoleState());
							// A DEFAULT pick awaited setModel: a newer recorded choice keeps the MRU head.
							if (defaultUsageSequence !== undefined)
								this.ctx.session.recordModelSelectionUsage(model, defaultUsageSequence);
							else if (!includesDefault)
								this.ctx.settings.getStorage()?.recordModelUsage(`${model.provider}/${model.id}`);
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							await this.ctx.notifyConfigChanged?.();
							const labels = targetRoles.map(
								targetRole => GJC_MODEL_ASSIGNMENT_TARGETS[targetRole].tag ?? targetRole.toUpperCase(),
							);
							this.ctx.showStatus(
								includesDefault
									? `All model targets set to ${value} for ${labels.join(", ")}.`
									: `Role-agent models set to ${value} for ${labels.join(", ")}.`,
							);
							done();
							this.ctx.ui.requestRender();
						} else if (role === "default") {
							const rollbackSnapshot = this.#captureDefaultAssignmentRollback();
							// Default: update agent state and persist as the active default model.
							// Claim the pending flag synchronously before any await, to prevent concurrent DEFAULT picks.
							if (this.#defaultModelChangePending) {
								done();
								this.ctx.showStatus(
									"A default model change is already queued until the agent is idle; pick again after it applies.",
								);
								this.ctx.ui.requestRender();
								return;
							}
							this.#defaultModelChangePending = true;
							let defaultMutationStarted = false;
							let defaultUsageSequence: number | undefined;
							try {
								const apiKey = await this.ctx.session.modelRegistry.getApiKey(
									model,
									this.ctx.session.credentialSessionId,
								);
								if (!apiKey) throw new Error(`No API key for ${model.provider}/${model.id}`);
								// setModel waits for the running turn before it takes the selection
								// admission. Close the selector first, as the profile branch does, so a
								// pick during a turn does not leave an inert menu mounted until it ends.
								if (this.ctx.session.isAwaitingIdle) {
									done();
									this.ctx.showStatus("Default model change queued until the agent is idle.");
									this.ctx.ui.requestRender();
								}

								await this.ctx.session.setModel(model, role, {
									observedOwnership,
									selector: selectedSelector,
									thinkingLevel,
									cause: "user-selection",
									// Recorded below once the assignment succeeded; a rollback leaves no usage.
									recordUsage: false,
									onMutationStarted: () => {
										defaultMutationStarted = true;
										defaultUsageSequence = this.ctx.session.beginModelSelectionUsage();
									},
								});

								if (thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit) {
									await this.ctx.session.setThinkingLevelForSession(thinkingLevel);
								}
							} catch (error) {
								await this.#restoreDefaultAssignmentRollback(
									rollbackSnapshot,
									error,
									defaultMutationStarted,
									defaultMutationStarted,
								);
							} finally {
								this.#defaultModelChangePending = false;
							}
							refreshRoleAssignments();
							// setModel awaited: a newer recorded choice keeps the MRU head.
							if (defaultUsageSequence !== undefined)
								this.ctx.session.recordModelSelectionUsage(model, defaultUsageSequence);
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							this.ctx.showStatus(`Default model: ${selectedSelector ?? model.id}`);
							this.ctx.ui.requestRender();
						} else {
							const apiKey = await this.ctx.session.modelRegistry.getApiKey(
								model,
								this.ctx.session.credentialSessionId,
							);
							if (!apiKey) {
								throw new Error(`No API key for ${model.provider}/${model.id}`);
							}
							const value =
								selectedSelector ?? formatModelSelectorValue(`${model.provider}/${model.id}`, thinkingLevel);
							this.ctx.session.markUserModelSelection();
							const assignments = new Map<GjcModelAssignmentTargetId, string>([[role, value]]);
							const materializedProfile = await materializeActiveModelProfileAssignments({
								session: this.ctx.session,
								settings: this.ctx.settings,
								observedOwnership,
								assignments,
							});
							if (!materializedProfile) {
								await commitModelAssignments(this.ctx.settings, assignments, observedOwnership);
								const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
								this.ctx.session.markProfileRoleOverrideManual?.(target.settingsPath, role);
							}
							refreshRoleAssignments();
							this.ctx.settings.getStorage()?.recordModelUsage(`${model.provider}/${model.id}`);
							this.ctx.statusLine.invalidate();
							this.ctx.updateEditorBorderColor();
							await this.ctx.notifyConfigChanged?.();
							this.ctx.showStatus(`${role} agent model: ${value}`);
							this.ctx.ui.requestRender();
						}
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						if (isTrackedSingleAssignment) {
							refreshRoleAssignments();
							this.ctx.ui.requestRender();
							throw error;
						}
					}
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				{
					...options,
					rolesFirst: true,
					// The selector replaces the composer, outside the anchored transcript.
					renderScope: "layout",
					sessionId: this.ctx.session.credentialSessionId,
					...this.#modelSelectorRoleState(),
					roleRate: model => {
						const last = this.ctx.session.messages.findLast(
							message =>
								message.role === "assistant" &&
								message.provider === model.provider &&
								message.model === model.id &&
								message.stopReason !== "error" &&
								message.stopReason !== "aborted",
						);
						return last?.role === "assistant" ? calculateTokensPerSecond([last], false) : null;
					},
					onRoleDefaultsChanged: async change => {
						let materialized = false;
						if (change.role && change.target && change.chain) {
							const targetId = change.role as GjcModelAssignmentTargetId;
							if (Object.hasOwn(GJC_MODEL_ASSIGNMENT_TARGETS, targetId)) {
								const value: ModelSelectorValue | null =
									change.chain.length === 0
										? null
										: change.chain.length === 1
											? change.chain[0]!
											: [...change.chain];
								materialized = await materializeActiveModelProfileAssignments({
									session: this.ctx.session,
									settings: this.ctx.settings,
									observedOwnership: readDurableModelProfileOwnership(this.ctx.settings),
									assignments: new Map([[targetId, value]]),
								});
							}
						}
						const clearingDefault =
							change.role === "default" &&
							change.target === "modelRoles" &&
							change.chain !== undefined &&
							change.chain.length === 0;
						let clearedConfiguredChain = false;
						if (
							!materialized &&
							change.role === "default" &&
							change.target === "modelRoles" &&
							change.chain &&
							this.#shouldRefreshDefaultModelChain(change.chain)
						) {
							this.ctx.session.setConfiguredModelChain?.("default", change.chain, "modelRoles");
							clearedConfiguredChain = change.chain.length === 0;
						}
						if (clearingDefault && (materialized || clearedConfiguredChain)) {
							this.ctx.session.recordResumeDefaultModel?.(undefined);
						}
						refreshRoleAssignments();
						this.ctx.statusLine.invalidate();
						this.ctx.updateEditorBorderColor();
						await this.ctx.notifyConfigChanged?.();
						this.ctx.ui.requestRender();
					},
					onProfileRoleChainCommit: async change => {
						const role = change.role as GjcModelAssignmentTargetId;
						const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
						if (!target || target.settingsPath !== change.target) return false;
						if (
							this.ctx.session.isSessionScopedModelProfileSelection?.() &&
							this.ctx.session.setSessionModelRoleAssignments?.(new Map([[role, change.chain]])) === true
						)
							return true;
						if (!change.profileOwned) return false;
						const observedOwnership = readDurableModelProfileOwnership(this.ctx.settings);
						const validateCurrent = (current?: Readonly<Record<string, unknown>>) => {
							if (this.ctx.session.getActiveModelProfile?.() !== change.profileIdentity) {
								throw new Error("Active model profile changed before save");
							}
							const activeProfile = this.ctx.session.getActiveModelProfile?.();
							const configuredDefaultChain = activeProfile
								? this.ctx.session.getConfiguredModelChain?.("default")
								: undefined;
							const effective =
								role === "default" && configuredDefaultChain && configuredDefaultChain.length > 0
									? configuredDefaultChain
									: target.settingsPath === "modelRoles"
										? this.ctx.settings.getModelRole(role)
										: this.ctx.settings.get("task.agentModelOverrides")[role];
							if (!util.isDeepStrictEqual(normalizeModelSelectorValue(effective), change.expectedChain))
								throw new Error("Role chain changed before save");
							if (!current) return;
							const rawTask = current.task;
							const rawRecord =
								target.settingsPath === "modelRoles"
									? current.modelRoles
									: (current["task.agentModelOverrides"] ??
										(rawTask && typeof rawTask === "object" && !Array.isArray(rawTask)
											? (rawTask as Record<string, unknown>).agentModelOverrides
											: undefined));
							const rawValue =
								rawRecord && typeof rawRecord === "object" && !Array.isArray(rawRecord)
									? (rawRecord as Record<string, unknown>)[role]
									: undefined;
							const normalizedRaw =
								typeof rawValue === "string" || Array.isArray(rawValue)
									? normalizeModelSelectorValue(rawValue as string | readonly string[])
									: [];
							if (!util.isDeepStrictEqual(normalizedRaw, change.expectedGlobalChain))
								throw new Error("Role chain changed before save");
						};
						const assignments = new Map<GjcModelAssignmentTargetId, string | string[]>();
						const clearRoles: GjcModelAssignmentTargetId[] = [];
						if (change.chain.length === 0) clearRoles.push(role);
						else assignments.set(role, change.chain.length === 1 ? change.chain[0]! : [...change.chain]);
						const materialized = await materializeActiveModelProfileAssignments({
							session: this.ctx.session,
							settings: this.ctx.settings,
							observedOwnership,
							assignments,
							clearRoles,
							validateCurrent,
						});
						if (!materialized) {
							await commitModelAssignments(
								this.ctx.settings,
								assignments,
								observedOwnership,
								validateCurrent,
								clearRoles,
							);
							this.ctx.session.markProfileRoleOverrideManual?.(target.settingsPath, role);
							if (role === "default" && target.settingsPath === "modelRoles") {
								// A resumed session-only profile restores its identity but not its runtime
								// activation, so materialization falls back to global settings. Keep the
								// session-configured fallback chain synchronized with the saved edit.
								const chainState = this.ctx.session.getConfiguredModelChainState?.("default");
								this.ctx.session.setConfiguredModelChain?.(
									"default",
									change.chain,
									chainState?.origin ?? "profile-activation",
									chainState?.identity ?? this.ctx.session.getActiveModelProfile?.(),
									chainState?.explicitHead ?? true,
									...(chainState?.preserveGlobalProfile ? [true as const] : []),
								);
							}
						}
						return true;
					},
					isFastForProvider: (provider, supportsServiceTier) =>
						this.ctx.session.isFastForProvider(provider, supportsServiceTier),
					isFastForSubagentProvider: (provider, supportsServiceTier) =>
						this.ctx.session.isFastForSubagentProvider(provider, supportsServiceTier),
					isCurrentModelFastModeActive: () => this.ctx.session.isFastModeActive(),
					isUltrafastForProvider: (provider, supportsUltrafastTier) =>
						this.ctx.session.isUltrafastForProvider(provider, supportsUltrafastTier),
					isUltrafastForSubagentProvider: (provider, supportsUltrafastTier) =>
						this.ctx.session.isUltrafastForSubagentProvider(provider, supportsUltrafastTier),
					isCurrentModelUltrafastActive: () => this.ctx.session.isUltrafastActive(),
					smartRoutingPreview: draft => this.previewSmartRouting(draft),
					smartRoutingDiscardPreview: preview => this.#smartRouting.discardPreview(preview),
					smartRoutingStateUnknown: () => this.#smartRouting.stateUnknown,
					smartRoutingOnly: options?.smartRoutingOnly,
				},
			);
			this.#modelSelector = modelSelector;
			return { component: modelSelector, focus: modelSelector };
		});
	}

	async showPluginSelector(mode: "install" | "uninstall" = "install"): Promise<void> {
		const mgr = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: (await resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: clearPluginRootsAndCaches,
		});

		const [marketplaces, installed] = await Promise.all([mgr.listMarketplaces(), mgr.listInstalledPlugins()]);
		const installedIds = new Set(installed.map(p => p.id));

		if (mode === "uninstall") {
			// Show only installed plugins for uninstall
			const items = installed.map(p => {
				const entry = p.entries[0];
				const atIdx = p.id.lastIndexOf("@");
				const pluginName = atIdx > 0 ? p.id.slice(0, atIdx) : p.id;
				const mkt = atIdx > 0 ? p.id.slice(atIdx + 1) : "unknown";
				return {
					plugin: { name: pluginName, version: entry?.version, description: undefined as string | undefined },
					marketplace: mkt,
					scope: p.scope,
				};
			});
			this.showSelector(done => {
				const selector = new PluginSelectorComponent(marketplaces.length, items, new Set(), {
					onSelect: async (name, marketplace, scope) => {
						done();
						const pluginId = `${name}@${marketplace}`;
						this.ctx.showStatus(`Uninstalling ${pluginId}...`);
						this.ctx.ui.requestRender();
						try {
							await mgr.uninstallPlugin(pluginId, scope);
							await this.ctx.session.reloadSkills();
							await this.ctx.refreshSlashCommandState();
							this.ctx.showStatus(`Uninstalled ${pluginId}`);
						} catch (err) {
							this.ctx.showStatus(`Uninstall failed: ${err}`);
						}
						this.ctx.ui.requestRender();
					},
					onCancel: () => {
						done();
						this.ctx.ui.requestRender();
					},
				});
				return { component: selector, focus: selector.getSelectList() };
			});
			return;
		}

		// Install mode: show all available plugins from all marketplaces
		const allPlugins: Array<{
			plugin: { name: string; version?: string; description?: string };
			marketplace: string;
		}> = [];
		for (const mkt of marketplaces) {
			const plugins = await mgr.listAvailablePlugins(mkt.name);
			for (const plugin of plugins) {
				allPlugins.push({ plugin, marketplace: mkt.name });
			}
		}

		this.showSelector(done => {
			const selector = new PluginSelectorComponent(marketplaces.length, allPlugins, installedIds, {
				onSelect: async (name, marketplace) => {
					done();
					this.ctx.showStatus(`Installing ${name} from ${marketplace}...`);
					this.ctx.ui.requestRender();
					try {
						const force = installedIds.has(`${name}@${marketplace}`);
						await mgr.installPlugin(name, marketplace, { force });
						await this.ctx.session.reloadSkills();
						await this.ctx.refreshSlashCommandState();
						this.ctx.showStatus(`Installed ${name} from ${marketplace}`);
					} catch (err) {
						this.ctx.showStatus(`Install failed: ${err}`);
					}
					this.ctx.ui.requestRender();
				},
				onCancel: () => {
					done();
					this.ctx.ui.requestRender();
				},
			});
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	#forkBusyReason(): string | undefined {
		if (this.ctx.session.isStreaming) {
			return "Wait for the current response to finish or abort it before forking.";
		}
		if (this.ctx.session.isCompacting) {
			return "Wait for compaction to finish or abort it before forking.";
		}
		if (this.ctx.hasPendingSubmission()) {
			return "Wait for the pending message to be submitted or cancel it before forking.";
		}
		if (this.ctx.bashComponent || this.ctx.pythonComponent) {
			return "Wait for the foreground command to finish or cancel it before forking.";
		}
		return undefined;
	}

	showUserMessageSelector(onCommitted?: () => void): void {
		const openedSessionId = this.ctx.sessionManager.getSessionId();
		const openedSessionFile = this.ctx.sessionManager.getSessionFile();
		if (!openedSessionFile) {
			this.ctx.showError("Fork requires a persisted session");
			return;
		}
		const busyReason = this.#forkBusyReason();
		if (busyReason) {
			this.ctx.showWarning(busyReason);
			return;
		}

		const userMessages = this.ctx.session.getUserMessagesForBranching();
		if (userMessages.length === 0) {
			this.ctx.showStatus("No messages to branch from");
			return;
		}

		this.ctx.goalModeController.cancelContinuation();
		// Close the side-chat composer before the picker takes ownership, including
		// paths that cancel, fail, or stop while branch() is pending.
		if (this.ctx.hasActiveBtw()) this.ctx.handleBtwEscape();

		this.showSelector(done => {
			let selectionInFlight = false;
			const closeWithoutBranch = (message: string, error = false): void => {
				done();
				if (error) {
					this.ctx.showError(message);
				} else {
					this.ctx.showStatus(message);
				}
				this.ctx.goalModeController.scheduleContinuation();
				this.ctx.ui.requestRender();
			};
			const selector = new UserMessageSelectorComponent(
				userMessages.map(m => ({ id: m.entryId, text: m.text })),
				async entryId => {
					if (selectionInFlight) return;
					selectionInFlight = true;

					if (
						this.ctx.sessionManager.getSessionId() !== openedSessionId ||
						this.ctx.sessionManager.getSessionFile() !== openedSessionFile
					) {
						closeWithoutBranch("Fork cancelled because the active session changed", true);
						return;
					}
					const busyReason = this.#forkBusyReason();
					if (busyReason) {
						closeWithoutBranch(busyReason);
						return;
					}

					let selectedText = userMessages.find(message => message.entryId === entryId)!.text;
					let branchFailure: unknown;
					try {
						const result = await this.ctx.session.branch(entryId);
						if (this.ctx.isStopped?.()) return;
						if (result.cancelled) {
							closeWithoutBranch("Fork cancelled");
							return;
						}
						selectedText = result.selectedText;
					} catch (error) {
						if (this.ctx.isStopped?.()) return;
						const committed =
							this.ctx.sessionManager.getSessionId() !== openedSessionId ||
							this.ctx.sessionManager.getSessionFile() !== openedSessionFile;
						if (!committed) {
							closeWithoutBranch(`Fork failed: ${error instanceof Error ? error.message : String(error)}`, true);
							return;
						}
						// The successor is already durable. Never describe this as a
						// cancelled transition or roll it back to the parent's UI.
						branchFailure = error;
					}
					if (
						this.ctx.sessionManager.getSessionId() !== openedSessionId ||
						this.ctx.sessionManager.getSessionFile() !== openedSessionFile
					) {
						try {
							await this.ctx.refreshSlashCommandState();
						} catch (error) {
							branchFailure ??= error;
						}
					}

					try {
						onCommitted?.();
					} catch (error) {
						branchFailure ??= error;
					}
					try {
						this.ctx.resetIrcSession();
						this.ctx.resetObserverRegistry();
						this.#refreshSessionTerminalTitle();
						this.ctx.statusLine.invalidate();
						this.ctx.statusLine.setSessionStartTime(Date.now());
						this.ctx.updateEditorTopBorder();
						this.ctx.updateEditorBorderColor();
						this.ctx.rebuildInitialMessages("replace-identity");
						await this.ctx.reloadTodos();
					} catch (error) {
						branchFailure ??= error;
					}
					if (this.ctx.isStopped?.()) return;
					this.ctx.editor.setText(selectedText);
					done();
					if (branchFailure !== undefined) {
						this.ctx.showError(
							`Fork created, but session setup failed: ${branchFailure instanceof Error ? branchFailure.message : String(branchFailure)}`,
						);
					} else {
						this.ctx.showStatus("Forked to a new session; edit the selected prompt to continue");
					}
					// Do not schedule goal continuation over the selected prompt draft.
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					this.ctx.goalModeController.scheduleContinuation();
					this.ctx.ui.requestRender();
				},
				() => this.ctx.ui.terminal.rows,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	async showTreeSelector(): Promise<void> {
		const parent = this.ctx.session;
		const service = sessionSubsessions(parent);
		if (service) {
			await service.loadRetainedChildren().catch(() => undefined);
			if (this.ctx.isStopped?.() || this.ctx.session !== parent || parent.isDisposed) return;
		}
		const tree = getTreeForInternalRead(this.ctx.sessionManager);
		const realLeafId = this.ctx.sessionManager.getLeafId();
		let children = service?.knownChildLinks() ?? [];
		const links = await resolveRetainedTranscriptLinks(
			this.ctx.sessionManager.getEntries(),
			this.ctx.settings.getAgentDir(),
		);
		if (this.ctx.isStopped?.() || this.ctx.session !== parent || parent.isDisposed) return;
		if (!service) {
			children = links;
		} else {
			const merged = new Map(children.map(child => [child.sessionId, child]));
			for (const link of links) {
				const existing = merged.get(link.sessionId);
				if (!existing) {
					merged.set(link.sessionId, link);
					continue;
				}
				if (!existing.sessionFile && existing.hostState !== "open") {
					merged.set(link.sessionId, {
						...existing,
						hostState: existing.hostState === "closed" ? existing.hostState : link.hostState,
						...(link.sessionFile === undefined ? {} : { sessionFile: link.sessionFile }),
					});
				}
			}
			children = [...merged.values()];
		}

		if (tree.length === 0 && children.length === 0) {
			this.ctx.showStatus("No entries in session");
			return;
		}

		this.showSelector(done => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ctx.ui.terminal.rows,
				async entryId => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.ctx.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					const branchSummariesEnabled = settings.get("branchSummary.enabled");

					while (branchSummariesEnabled) {
						const summaryChoice = await this.ctx.showHookSelector("Summarize branch?", [
							"No summary",
							"Summarize",
							"Summarize with custom prompt",
						]);

						if (summaryChoice === undefined) {
							// User pressed escape - re-show tree selector
							await this.showTreeSelector();
							return;
						}

						wantsSummary = summaryChoice !== "No summary";

						if (summaryChoice === "Summarize with custom prompt") {
							customInstructions = await this.ctx.showHookEditor("Custom summarization instructions");
							if (customInstructions === undefined) {
								// User cancelled - loop back to summary selector
								continue;
							}
						}

						// User made a complete choice
						break;
					}

					// Set up escape handler and loader if summarizing
					let summaryLoader: Loader | undefined;
					let releaseActivityIndicator: (() => void) | undefined;
					const originalOnEscape = this.ctx.editor.onEscape;

					if (wantsSummary) {
						this.ctx.editor.onEscape = () => {
							this.ctx.session.abortBranchSummary();
						};
						releaseActivityIndicator = suspendInteractiveActivityIndicator(this.ctx);
						this.ctx.chatContainer.addChild(new Spacer(1));
						summaryLoader = new Loader(
							this.ctx.ui,
							spinner => theme.fg("accent", spinner),
							text => theme.fg("muted", text),
							"Summarizing branch... (esc to cancel)",
							getSymbolTheme().spinnerFrames,
						);
						this.ctx.statusContainer.addChild(summaryLoader);
						this.ctx.ui.requestRender();
					}

					try {
						this.ctx.promptSuggestion?.clear();
						const result = await this.ctx.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});
						if (this.ctx.isStopped?.()) return;

						if (result.aborted) {
							// Summarization aborted - re-show tree selector
							this.ctx.showStatus("Branch summarization cancelled");
							await this.showTreeSelector();
							return;
						}
						if (result.cancelled) {
							this.ctx.showStatus("Navigation cancelled");
							return;
						}

						// Update UI — pass the context built by navigateTree to skip a second O(N) walk.
						this.ctx.rebuildInitialMessages("reconcile-same-transcript", result.sessionContext);
						await this.ctx.reloadTodos();
						if (this.ctx.isStopped?.()) return;
						if (result.editorText && !this.ctx.editor.getText().trim()) {
							this.ctx.editor.setText(result.editorText);
						}
						this.ctx.showStatus("Navigated to selected point");
					} catch (error) {
						if (this.ctx.isStopped?.()) return;
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							if (!this.ctx.isStopped?.()) this.ctx.statusContainer.clear();
						}
						if (!this.ctx.isStopped?.()) this.ctx.editor.onEscape = originalOnEscape;
						releaseActivityIndicator?.();
					}
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				(entryId, label) => {
					// The tree navigator's submit callback is synchronous, so the label goes
					// through the session's background append path.
					void this.ctx.session.appendLabelChangeInBackground(entryId, label);
					this.ctx.ui.requestRender();
				},
				settings.get("treeFilterMode"),
				{
					children,
					onSelect: sessionId => {
						done();
						this.ctx.showSessionObserver("Sessions", sessionId);
					},
					onAttach: sessionId => {
						if (!isCanonicalSessionId(sessionId)) return;
						return this.clipboard(formatAttachCommand(sessionId, this.ctx.session.getSessionAgentDir()));
					},
					attachAgentDir: this.ctx.session.getSessionAgentDir(),
					requestRender: () => this.ctx.ui.requestRender(),
				},
			);
			return { component: selector, focus: selector };
		});
	}

	async showSessionSelector(): Promise<void> {
		const confined = this.ctx.sessionManager.isFilesystemConfined();
		// A confined session resumes only transcripts confined to its own root (switchSession refuses others).
		const root = confined ? resolveEquivalentPath(this.ctx.sessionManager.getCwd()) : undefined;
		// Picker-only visibility rule (#8028): the manager's inventory stays complete.
		const sessions = await excludeMetadataOnlySessions(
			(await this.ctx.sessionManager.listForResumePickerReadOnly()).filter(
				session =>
					sessionMatchesConfinement(session, confined) &&
					(root === undefined || resolveEquivalentPath(session.cwd) === root),
			),
		);
		if (this.ctx.isStopped?.()) return;
		// Under enforce, rows other processes hold are marked; choosing one warns (design §1 row 3).
		const heldProbe = probeHeldSessions(
			resolveSessionOwnership(),
			sessions.map(session => session.id),
		);
		const held = heldProbe ? await heldProbe : undefined;
		if (this.ctx.isStopped?.()) return;
		this.showSelector(done => {
			const selector = new SessionSelectorComponent(
				sessions,
				sessionPath => {
					// `onSelect` is a void dispatch boundary: close the picker first, then
					// observe resume failures so a managed-candidate race (or any other
					// preparation/switch rejection) surfaces as UI error instead of an
					// unhandled rejection that can kill the process. Do not auto-retry.
					done();
					void this.handleResumeSession(sessionPath).catch(error => {
						// A refusal (a session open in another process, under enforce) carries operator text.
						// `/fork` here would fork the current session, so name the command that copies this one.
						const fork =
							error instanceof SessionHeldError
								? sessionHeldForkCommand(
										error.sessionId,
										this.ctx.sessionManager.isManagedDestination()
											? {}
											: { sessionDir: this.ctx.sessionManager.getSessionDir() },
									)
								: undefined;
						const message = operatorErrorMessage(error, String(error));
						this.ctx.showError(fork ? `${message} To continue it in a copy, quit and run: ${fork}` : message);
					});
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				() => {
					void this.ctx.shutdown();
				},
				async (session: SessionInfo) => {
					if (!(await this.#detachActiveSessionBeforeDeletion(session.path))) {
						return false;
					}
					try {
						await this.#deleteSession(session.path);

						return true;
					} catch (err) {
						throw new Error(`Failed to delete session: ${err instanceof Error ? err.message : String(err)}`, {
							cause: err,
						});
					}
				},
				undefined,
				undefined,
				(session, starred) => this.ctx.sessionManager.setSessionStarredForPicker(session, starred),
			);
			selector.setOnRequestRender(() => this.ctx.ui.requestRender());
			if (held) selector.setHeldSessions(held);
			const manager = this.ctx.sessionManager;
			if (manager.isManagedDestination()) {
				selector.setAllSessionsLoader(async () => {
					// Picker-only visibility rule (#8028) applies to every picker scope.
					const all = await excludeMetadataOnlySessions(await manager.listForResumePickerReadOnly("all"));
					const markers = await probeHeldSessions(
						resolveSessionOwnership(),
						all.map(session => session.id),
					);
					if (markers) selector.setHeldSessions(markers);
					return all;
				});
			}
			return { component: selector, focus: selector };
		});
	}

	#clearTransientSessionUi(options?: { restoreBackground?: boolean; clearSpecializedLoaders?: boolean }): void {
		this.ctx.resetAssistantTextPresentation();
		if (options?.clearSpecializedLoaders) clearInteractiveActivityLoaders(this.ctx);
		stopInteractiveActivityIndicator(this.ctx, {
			restoreBackground: options?.restoreBackground,
			foregroundSettled: true,
		});
		this.ctx.pendingMessagesContainer.clear();
		this.ctx.compactionQueuedMessages = [];
		this.ctx.streamingComponent = undefined;
		this.ctx.streamingMessage = undefined;
		this.ctx.pendingTools.clear();
	}

	#refreshSessionTerminalTitle(): void {
		const sessionManager = this.ctx.sessionManager as {
			getSessionName?: () => string | undefined;
			getCwd: () => string;
			titleSource?: "auto" | "user" | undefined;
		};
		setSessionTerminalTitle(sessionManager.getSessionName?.(), sessionManager.getCwd());
	}

	async #deleteSession(sessionPath: string): Promise<void> {
		const sessionManager = this.ctx.sessionManager as { dropSession?: (path: string) => Promise<void> };
		if (sessionManager.dropSession) {
			await sessionManager.dropSession(sessionPath);
			return;
		}
		await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath);
	}

	async #detachActiveSessionBeforeDeletion(sessionPath: string): Promise<boolean> {
		const currentSessionFile = this.ctx.sessionManager.getSessionFile();
		if (currentSessionFile !== sessionPath) {
			return true;
		}

		this.ctx.promptSuggestion?.clear();
		const detached = await this.ctx.session.newSession();
		if (this.ctx.isStopped?.()) return false;
		if (!detached) {
			return false;
		}
		this.ctx.resetIrcSession();

		this.#refreshSessionTerminalTitle();

		this.#clearTransientSessionUi({ clearSpecializedLoaders: true });
		this.ctx.statusLine.invalidate();
		this.ctx.statusLine.setSessionStartTime(Date.now());
		this.ctx.updateEditorTopBorder();
		this.ctx.updateEditorBorderColor();
		this.ctx.rebuildInitialMessages("replace-identity");
		await this.ctx.reloadTodos();
		if (this.ctx.isStopped?.()) return false;
		this.ctx.ui.requestRender();
		return true;
	}

	/**
	 * Guards `handleResumeSession` against overlapping resumes.
	 *
	 * `acquireResumeProgressLease` only owns the spinner, so it cannot serialize
	 * two resumes, and the session picker dispatches resume through a
	 * void-returning `onSelect` callback — a second selection would otherwise
	 * start a concurrent transition whose rejection nobody awaits.
	 */
	#resumeInFlight = false;

	/**
	 * `cancelledStatus`: what Cancel on the held-session warning says (default `Resume cancelled`);
	 * `continueHere: false` offers Fork and Cancel only.
	 */
	async handleResumeSession(
		sessionPath: string,
		options?: { readonly cancelledStatus?: string; readonly continueHere?: boolean },
	): Promise<void> {
		this.ctx.promptSuggestion?.clear();
		if (this.#resumeInFlight) {
			this.ctx.showStatus("Resume already in progress");
			return;
		}
		this.#resumeInFlight = true;
		const releaseActivityIndicator = suspendInteractiveActivityIndicator(this.ctx);
		// Everything below runs inside the try so a synchronous failure (a throwing
		// session-manager accessor, an unavailable status rail) can never strand the
		// guard and silently disable every later resume.
		let progressLease: ResumeProgressLease | undefined;
		let admission: SessionOwnerClaim | undefined;
		let finishRestartCleanupWarning: ((rebuilt: boolean) => void) | undefined;
		/** Only a copy the Fork branch created; deleted below unless the switch landed on it. */
		let forkCopy: string | undefined;
		let resumedStatus = "Resumed session";
		try {
			// Under enforce the target is claimed first (design §1 row 3), before the spinner and before
			// its preparation; the claim covers it until the switch's own claim lands. A session another
			// process holds gets the warning instead: Cancel stays here, Fork switches to a copy.
			const admitting = this.ctx.sessionManager.switchTargetAdmission(sessionPath);
			if (admitting) {
				try {
					admission = await admitting;
				} catch (error) {
					if (!(error instanceof SessionHeldError)) throw error;
					const forked = await this.#forkHeldSession(sessionPath, error, options);
					if (!forked) return;
					if (forked.kind === "continued") admission = forked.admission;
					else {
						({ sessionPath, admission } = forked);
						forkCopy = forked.discardIfUnused;
						resumedStatus = sessionHeldForkedNotice(error);
					}
				}
				if (this.ctx.isStopped?.()) return;
			}
			const previousSessionId = this.ctx.sessionManager.getSessionId();
			progressLease = acquireResumeProgressLease(this.ctx);
			await progressLease.committed;
			if (this.ctx.isStopped?.()) return;
			const migrationPolicy =
				this.ctx.settings?.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain";
			let writableSessionPath = sessionPath;
			if (this.ctx.sessionManager.isManagedDestination()) {
				const inspection = await SessionManager.inspectSessionTailReadOnly(sessionPath);
				if (this.ctx.isStopped?.()) return;
				if (inspection.kind === "error")
					throw new Error(`Could not inspect selected session: ${inspection.reason}`);
				writableSessionPath = await this.ctx.sessionManager.prepareManagedCandidateForStrictAdoption(
					sessionPath,
					migrationPolicy,
					inspection.identity,
				);
				if (this.ctx.isStopped?.()) return;
			}
			// Switch session via AgentSession (emits hook and tool session events)
			let switched: boolean;
			let transitionMutationStarted = false;
			try {
				switched = await this.ctx.session.switchSession(writableSessionPath, {
					transition: { origin: INTERACTIVE_SELECTOR_RESUME_ORIGIN },
					onTransitionMutationStarted: () => {
						transitionMutationStarted = true;
						finishRestartCleanupWarning =
							this.ctx.eventController?.deferRestartCleanupWarningForResume(writableSessionPath);
					},
				});
				if (this.ctx.isStopped?.()) return;
			} catch (error) {
				if (this.ctx.isStopped?.()) return;
				// `switchSession` opens with `#beginSessionTransition`, which throws
				// `{ code: "busy" }` while another transition (compaction, handoff, fork,
				// another switch, …) owns the session. Resume is a UI action dispatched
				// through a void callback, so report that as status instead of rejecting a
				// promise nobody awaits. Admission-busy never acquired the lease, so the
				// owner's transient state — including the `compactionQueuedMessages` that
				// hold input typed during compaction — must survive untouched.
				const typed = error as { code?: unknown } | undefined;
				if (typed?.code === "busy") {
					this.ctx.showStatus("Another session operation is already in progress");
					return;
				}
				// A rejection can occur either before the transition mutates the live session
				// (for example, a rejecting `session_before_switch` hook) or after disconnect/
				// abort has begun. Preserve the current session's transient UI in the former
				// case; reconcile only state invalidated by a transition that actually mutated.
				// Reconciliation stays best-effort so cleanup failure never replaces the
				// original switch failure.
				if (transitionMutationStarted) {
					try {
						progressLease.clear();
						this.#clearTransientSessionUi({ restoreBackground: false, clearSpecializedLoaders: true });
					} catch {
						logger.warn("Resume transient-UI reconciliation failed after a session switch error", {
							classification: "resume-cleanup-failed",
						});
					}
				}
				throw error;
			}
			// `#clearTransientSessionUi` drops `compactionQueuedMessages`, so it must stay
			// untouched on the paths that never acquired the session-transition lease:
			// admission-busy above and managed-candidate preparation before it.
			//
			// A pre-mutation hook cancellation preserves the current session and all of
			// its foreground/retry UI. A rollback after disconnect/abort must clear it.
			if (!switched) {
				if (transitionMutationStarted) {
					progressLease.clear();
					this.#clearTransientSessionUi({ restoreBackground: false, clearSpecializedLoaders: true });
				}
				return;
			}
			progressLease.clear();
			this.#clearTransientSessionUi({ restoreBackground: false, clearSpecializedLoaders: true });
			const switchingToDifferentSession = previousSessionId !== this.ctx.sessionManager.getSessionId();
			if (switchingToDifferentSession) this.ctx.resetIrcSession();
			this.#refreshSessionTerminalTitle();
			this.ctx.updateEditorBorderColor();

			this.ctx.rebuildInitialMessages(
				switchingToDifferentSession ? "replace-identity" : "reconcile-same-transcript",
			);
			finishRestartCleanupWarning?.(true);
			await this.ctx.reloadTodos();
			if (this.ctx.isStopped?.()) return;
			this.ctx.showStatus(resumedStatus);
			this.#maybePromptResumeModelChoice();
		} finally {
			finishRestartCleanupWarning?.(false);
			// A cancelled, busy, stopped or failed switch leaves the Fork's copy unused: delete it while
			// its admission claim still holds, so it never becomes the newest session.
			if (forkCopy) await this.#discardForkCopyIfUnused(forkCopy);
			admission?.release();
			progressLease?.clear();
			this.#resumeInFlight = false;
			releaseActivityIndicator();
		}
	}

	/**
	 * Delete a copy a Fork created unless the session landed on it, through the picker's delete path.
	 * Never throws, so the caller's claim release and in-flight reset always run after it.
	 */
	async #discardForkCopyIfUnused(sessionPath: string): Promise<void> {
		try {
			const current = this.ctx.sessionManager.getSessionFile();
			if (current !== undefined && path.resolve(current) === path.resolve(sessionPath)) return;
			await this.#deleteSession(sessionPath);
		} catch (error) {
			logger.warn("Could not delete an unused fork of a held session", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * The held-session warning for `/resume` (design §3.1). On Fork, copy the held session into this
	 * session's store, reading it in place, and return the copy to switch to, with an admission claim
	 * that covers it once the forking manager closes. On Continue here (a broker-launched holder,
	 * design §13 L1), close the holder and return the admission claim of the session itself, with no
	 * copy to delete. `undefined` on Cancel: the current session stays as it was, still claimed.
	 */
	async #forkHeldSession(
		sessionPath: string,
		probed: SessionHeldError,
		warning?: { readonly cancelledStatus?: string; readonly continueHere?: boolean },
	): Promise<
		| {
				readonly kind: "forked";
				readonly sessionPath: string;
				readonly admission: SessionOwnerClaim | undefined;
				/** The copy this Fork created, and only that: the one path the caller may delete. */
				readonly discardIfUnused: string;
		  }
		| { readonly kind: "continued"; readonly admission: SessionOwnerClaim | undefined }
		| undefined
	> {
		// The session's own agent dir and claim decision, as the launch and this switch's admission use.
		const agentDir = this.ctx.settings.getAgentDir();
		// A refused turn on the current session offers Fork and Cancel only, so it looks up no handover.
		let check: SessionHandoverCheck = { error: probed, target: undefined };
		if (warning?.continueHere !== false) {
			// Waiting for a launched host to publish shows in the status line; quitting ends the wait.
			const stop = new AbortController();
			const offStop = this.ctx.onStop?.(() => stop.abort());
			try {
				check = await checkSessionHandover(probed, agentDir, {
					signal: stop.signal,
					onWaiting: () => this.ctx.showStatus(SESSION_HOST_WAITING_MESSAGE),
				});
			} finally {
				offStop?.();
			}
			if (this.ctx.isStopped?.()) return undefined;
		}
		// The holder let go while the warning waited: take the switch's admission claim as for an unheld session.
		if (!check.error)
			return { kind: "continued", admission: await this.ctx.sessionManager.switchTargetAdmission(sessionPath) };
		const error = check.error;
		const handover = check.target;
		let note: string | undefined;
		for (;;) {
			const { title, options } = heldSessionWarningDialog(error, { continueHere: handover !== undefined, note });
			const choice = heldSessionChoice(await this.ctx.showHookSelector(title, options));
			switch (choice) {
				case "fork":
					break;
				case "continue": {
					if (!handover || this.ctx.isStopped?.()) return undefined;
					// Not cancellable: the selector is closed and the caller waits for the claim.
					this.ctx.showStatus("Handing the session over…");
					const outcome = await handOverSession(error, agentDir, this.ctx.sessionManager.ownershipDecision);
					if (outcome.kind === "closed") return { kind: "continued", admission: outcome.claim };
					note = outcome.message;
					continue;
				}
				case "cancel":
					this.ctx.showStatus(warning?.cancelledStatus ?? "Resume cancelled");
					return undefined;
				default: {
					const unknown: never = choice;
					throw new Error(`Unknown held-session choice: ${String(unknown)}`);
				}
			}
			break;
		}
		if (this.ctx.isStopped?.()) return undefined;
		const migrationPolicy =
			this.ctx.settings?.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain";
		const forked = await SessionManager.forkFrom(
			sessionPath,
			this.ctx.sessionManager.getCwd(),
			this.ctx.sessionManager.getDestinationForFork(),
			undefined,
			migrationPolicy,
			this.ctx.settings?.get("sessionMemory.mode"),
			undefined,
			// The switch moves the breadcrumb once it lands; an abandoned copy is deleted. A confined
			// session's copy is confined to its root, as the switch to it requires.
			{ writeBreadcrumb: false, confined: this.ctx.sessionManager.isFilesystemConfined() },
		);
		const forkPath = forked.getSessionFile();
		let admission: SessionOwnerClaim | undefined;
		try {
			if (!forkPath) throw new Error("Fork created no session file");
			admission = await this.ctx.sessionManager.switchTargetAdmission(forkPath);
			await forked.close();
			return { kind: "forked", sessionPath: forkPath, admission, discardIfUnused: forkPath };
		} catch (failure) {
			// The copy can't be switched to: close the forking manager, delete the copy (under the
			// admission claim when one was taken; an unclaimed fresh id is known to no one else), then
			// release the claim.
			await forked.close().catch(() => undefined);
			if (forkPath) await this.#discardForkCopyIfUnused(forkPath);
			admission?.release();
			throw failure;
		}
	}

	/**
	 * When `session.resumeModelBehavior` is "ask", offer a one-shot choice after
	 * resuming: keep the model the session was last using, or switch to whatever
	 * `modelRoles.default` currently resolves to. No-op if the setting is unset,
	 * the two models already match, or either model can't be resolved.
	 */
	#maybePromptResumeModelChoice(): void {
		if (this.ctx.settings?.get("session.resumeModelBehavior") !== "ask") return;
		const sessionModel = this.ctx.session.model;
		const currentDefault = this.ctx.session.resolveConfiguredDefaultModel?.();
		if (!sessionModel || !currentDefault) return;
		if (sessionModel.provider === currentDefault.provider && sessionModel.id === currentDefault.id) return;

		this.showSelector(done => {
			const selector = new HookSelectorComponent(
				`This session last used ${sessionModel.provider}/${sessionModel.id}.\n` +
					`Current default model is ${currentDefault.provider}/${currentDefault.id}.`,
				[`Keep ${sessionModel.id}`, `Use ${currentDefault.id}`],
				async (option: string) => {
					done();
					if (option === `Use ${currentDefault.id}`) {
						try {
							await this.ctx.session.setModel(currentDefault);
							this.ctx.updateEditorChrome();
							this.ctx.showStatus(`Switched to ${currentDefault.provider}/${currentDefault.id}`);
						} catch (err) {
							this.ctx.showError(err instanceof Error ? err.message : String(err));
						}
					}
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	async handleSessionDeleteCommand(): Promise<void> {
		const sessionFile = this.ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			this.ctx.showError("No session file to delete (in-memory session)");
			return;
		}

		// Check if session file exists (may not exist for brand new sessions)
		const storage = new FileSessionStorage();
		const fileExists = await storage.exists(sessionFile);
		if (!fileExists) {
			this.ctx.showError("Session has not been saved yet");
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(
			"Delete current session transcript and artifacts?",
			[
				"This permanently deletes only the current session transcript file and its artifacts directory.",
				"Other sessions and topic/history metadata are not deleted.",
				"You will be moved to a fresh session and returned to the session selector.",
			].join("\n"),
		);

		if (!confirmed) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		if (!(await this.#detachActiveSessionBeforeDeletion(sessionFile))) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		await this.#deleteSession(sessionFile);

		// Show session selector
		this.ctx.showStatus("Current session transcript and artifacts deleted");
		await this.showSessionSelector();
	}

	async #handlePostLoginModelProfileRecommendation(providerId: string): Promise<void> {
		const recommendedProfile = recommendModelProfileForProvider(
			providerId,
			this.ctx.session.modelRegistry.getModelProfiles(),
		);
		if (!recommendedProfile) {
			return;
		}

		const activeProfile = this.ctx.session.getActiveModelProfile?.() ?? this.ctx.settings.get("modelProfile.default");
		if (activeProfile) {
			this.ctx.showStatus(`Preset ${recommendedProfile.name} is available in /model.`);
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(`Apply ${recommendedProfile.name} now?`, "");
		if (!confirmed) {
			return;
		}

		this.ctx.session.markUserModelSelection();
		await this.ctx.session.withSdkControlMutation(() =>
			activateModelProfile({
				session: this.ctx.session,
				modelRegistry: this.ctx.session.modelRegistry,
				settings: this.ctx.settings,
				profileName: recommendedProfile.name,
			}),
		);
	}

	async #handleOAuthLogin(providerId: string, options?: OAuthSelectorOptions): Promise<void> {
		const manualCode = options?.manualCode === true;
		if (manualCode && !MANUAL_CODE_PROVIDERS.has(providerId)) {
			this.ctx.showError(
				`${providerId} has no paste-a-code login. Supported: ${[...MANUAL_CODE_PROVIDERS].join(", ")}.`,
			);
			return;
		}
		this.ctx.showStatus(`Logging in to ${providerId}…`);
		const manualInput = this.ctx.oauthManualInput;
		const useManualInput = CALLBACK_SERVER_PROVIDERS.has(providerId as OAuthProvider);
		const copyOAuthUrlKey = this.ctx.keybindings?.getDisplayString?.("app.clipboard.copyOAuthUrl") ?? "";
		const copyOAuthUrlHint = copyOAuthUrlKey
			? `${copyOAuthUrlKey} or command palette → Copy OAuth URL copies the URL exactly.`
			: "Command palette → Copy OAuth URL copies the URL exactly.";
		const oauthUrlCopyLease = createOAuthUrlCopyLease(this.ctx);
		try {
			if (providerId === "opencodex") {
				this.ctx.showStatus("Checking the local OpenCodex proxy…");
				await checkOpenCodexStatus(message => this.ctx.showStatus(message));
				await this.ctx.session.modelRegistry.refreshProvider(
					"opencodex",
					"online",
					this.ctx.session.credentialSessionId,
				);
				return;
			}
			const baseUrl = this.ctx.session.modelRegistry.getCredentialBaseUrl(providerId, { credentialType: "oauth" });
			if (!baseUrl) throw new Error("Login requires a single known provider origin");
			await this.ctx.session.modelRegistry.authStorage.login(
				providerId as OAuthProvider,
				{
					onAuth: (info: { url: string; instructions?: string }) => {
						oauthUrlCopyLease.replace(info.url);
						this.ctx.chatContainer.addChild(new Spacer(1));
						this.ctx.chatContainer.addChild(new Text(theme.fg("dim", buildOAuthLoginAnchor(info.url)), 1, 0));
						const hyperlink = buildOAuthLoginAnchor(info.url, "Click here to login");
						this.ctx.chatContainer.addChild(new Text(theme.fg("accent", hyperlink), 1, 0));
						this.ctx.chatContainer.addChild(new Text(theme.fg("muted", copyOAuthUrlHint), 1, 0));
						if (info.instructions) {
							this.ctx.chatContainer.addChild(new Spacer(1));
							this.ctx.chatContainer.addChild(new Text(theme.fg("warning", info.instructions), 1, 0));
						}
						if (useManualInput) {
							this.ctx.chatContainer.addChild(new Spacer(1));
							this.ctx.chatContainer.addChild(
								new Text(theme.fg("dim", manualCode ? MANUAL_CODE_LOGIN_TIP : MANUAL_LOGIN_TIP), 1, 0),
							);
						}
						this.ctx.ui.requestRender();
						this.ctx.openInBrowser(info.url);
					},
					onPrompt: async (prompt: { message: string; placeholder?: string }) => {
						this.ctx.chatContainer.addChild(new Spacer(1));
						this.ctx.chatContainer.addChild(new Text(theme.fg("warning", prompt.message), 1, 0));
						if (prompt.placeholder) {
							this.ctx.chatContainer.addChild(new Text(theme.fg("dim", prompt.placeholder), 1, 0));
						}
						this.ctx.ui.requestRender();
						const { promise, resolve } = Promise.withResolvers<string>();
						const codeInput = new Input();
						codeInput.onSubmit = () => {
							const code = codeInput.getValue();
							this.ctx.mainRoot.restoreEditorSlot();
							resolve(code);
						};
						this.ctx.mainRoot.mountTransient(codeInput, codeInput);
						return promise;
					},
					onProgress: (message: string) => {
						this.ctx.chatContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
						this.ctx.ui.requestRender();
					},
					onManualCodeInput: useManualInput ? () => manualInput.waitForInput(providerId) : undefined,
				},
				{ manualCode, baseUrl },
			);
			await this.ctx.session.modelRegistry.refresh("online-if-uncached", this.ctx.session.credentialSessionId);

			// Remove any disabled credentials after successful login (kept during re-login flow)
			if (options?.credentialsToRemoveAfterLogin?.length) {
				const authStorage = this.ctx.session.modelRegistry.authStorage;
				const removalResult = authStorage.removeAuthCredentialsHard(
					providerId,
					options.credentialsToRemoveAfterLogin,
				);
				// Treat both "removed" (successfully deleted) and "conflict" (already purged)
				// as successful cleanup. A conflict result means the disabled credentials were
				// already removed by upsertAuthCredentialForProvider's purgeSupersededDisabledRows
				// when re-logging into the same account identity, which is the desired state.
				if (removalResult.kind === "conflict") {
					// Already purged during upsert (same-account re-login); this is expected
				} else if (removalResult.kind !== "removed") {
					// This should never happen, but log it if it does
					this.ctx.showError(
						"Warning: Failed to remove old disabled credential after login. You may see duplicate accounts.",
					);
				}
			}

			this.ctx.chatContainer.addChild(new Spacer(1));
			const successMessage = `${theme.status.success} Successfully logged in to ${providerId}`;
			this.ctx.chatContainer.addChild(new Text(theme.fg("success", successMessage), 1, 0));
			this.ctx.chatContainer.addChild(new Text(theme.fg("dim", `Credentials saved to ${getAgentDbPath()}`), 1, 0));
			await this.#handlePostLoginModelProfileRecommendation(providerId);
			this.ctx.ui.requestRender();
		} catch (error: unknown) {
			if (isSqliteCorruptionError(error)) this.ctx.showError(CREDENTIAL_STORE_UNREADABLE_MESSAGE);
			else this.ctx.showError(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			oauthUrlCopyLease.release();
			if (useManualInput) {
				manualInput.clear(`Manual OAuth input cleared for ${providerId}`);
			}
		}
	}

	async #handleLogout(providerId: string, targets?: readonly CredentialRemovalTarget[]): Promise<void> {
		try {
			const authStorage = this.ctx.session.modelRegistry.authStorage;
			const inventory = authStorage.listCredentialInventory(providerId).filter(row => row.provider === providerId);
			const removalTargetsById = new Map(
				authStorage.listCredentialRemovalTargets(providerId).map(target => [target.id, target]),
			);
			const removable = inventory
				.map(row => removalTargetsById.get(row.id))
				.filter((target): target is CredentialRemovalTarget => target !== undefined);
			// Credentials stored locally but not removable locally are broker-managed.
			if (inventory.length > 0 && removable.length === 0) {
				this.ctx.showError(
					`Logout is broker-managed for ${providerId}; run \`gjc auth-broker logout ${providerId}\` on the broker host.`,
				);
				return;
			}
			const selected = targets ? targets : removable;
			if (selected.length === 0) {
				this.ctx.showError(`No stored credentials to remove for ${providerId}.`);
				return;
			}
			const result = authStorage.removeAuthCredentialsHard(providerId, selected);
			if (result.kind !== "removed") {
				this.ctx.showError("Logout failed: account inventory changed; no credentials were removed. Retry /logout.");
				return;
			}
			await clearPersistentPinForRemovedRows(this.ctx.settings, providerId, inventory, result.ids, {
				activeStoreIdentity: this.ctx.session.credentialStoreIdentity,
			});
			await this.ctx.session.modelRegistry.refresh("online-if-uncached", this.ctx.session.credentialSessionId);
			this.ctx.showStatus(
				`Successfully removed ${result.ids.length} stored credential${result.ids.length === 1 ? "" : "s"} from ${providerId}.`,
			);
		} catch (error: unknown) {
			if (isSqliteCorruptionError(error)) this.ctx.showError(CREDENTIAL_STORE_UNREADABLE_MESSAGE);
			else this.ctx.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async showOAuthSelector(
		mode: "login" | "logout",
		providerId?: string,
		options?: OAuthSelectorOptions,
	): Promise<void> {
		if (providerId) {
			const selectedProviderId = mode === "logout" ? resolveOAuthStorageProvider(providerId) : providerId;
			const oauthProvider = getOAuthProviders().find(provider => provider.id === selectedProviderId);
			if (!oauthProvider && !this.ctx.session.modelRegistry.getModelProfiles().has(selectedProviderId)) {
				this.ctx.showError(`Unknown OAuth provider: ${selectedProviderId}`);
				return;
			}
			const authStorage = this.ctx.session.modelRegistry.authStorage;
			try {
				const hasOAuthInventory = authStorage
					.listCredentialInventory(selectedProviderId)
					.some(row => row.provider === selectedProviderId && row.credentialKind === "oauth");
				const hasRemovableCredential = authStorage
					.listCredentialRemovalTargets(selectedProviderId)
					.some(target => target.provider === selectedProviderId);
				if (mode === "logout" && hasOAuthInventory && !hasRemovableCredential) {
					await this.#handleLogout(selectedProviderId);
					return;
				}
				if (hasOAuthInventory && !options?.manualCode) {
					this.showSelector(done => {
						let selector: OAuthSelectorComponent;
						selector = new OAuthSelectorComponent(
							mode,
							authStorage,
							() => undefined,
							() => {
								selector.stopValidation();
								done();
								this.ctx.ui.requestRender();
							},
							{
								accountProviderId: selectedProviderId,
								// The selector fires these callbacks with `void`, so a rejection here is an
								// unhandled rejection (a recorded GJC crash). A refused credential write
								// (#7824) is reported and the selector stays open so the user can retry or
								// pick another row.
								onAccountSelect: async (selectorValue: AuthCredentialSelector) => {
									try {
										await this.ctx.session.setCredentialPin(selectedProviderId, selectorValue);
									} catch (error: unknown) {
										this.ctx.showError(error instanceof Error ? error.message : String(error));
										return;
									}
									selector.stopValidation();
									done();
									this.ctx.showStatus(`Pinned OAuth account for ${selectedProviderId} to this session.`);
								},
								onAutoSelect: async () => {
									try {
										await this.ctx.session.setCredentialAuto(selectedProviderId);
									} catch (error: unknown) {
										this.ctx.showError(error instanceof Error ? error.message : String(error));
										return;
									}
									selector.stopValidation();
									done();
									this.ctx.showStatus(`Using AUTO (ranked) OAuth accounts for ${selectedProviderId}.`);
								},
								onAddAccount: async () => {
									selector.stopValidation();
									done();
									await this.#handleOAuthLogin(selectedProviderId, options);
								},
								onReloginAccount: async targetToRemove => {
									const reloginOptions = {
										...options,
										credentialsToRemoveAfterLogin: targetToRemove ? [targetToRemove] : undefined,
									};
									selector.stopValidation();
									done();
									await this.#handleOAuthLogin(selectedProviderId, reloginOptions);
								},
								onAccountRemove: async targets => {
									await this.#handleLogout(selectedProviderId, targets);
									selector.stopValidation();
									done();
								},
							},
						);
						return { component: selector, focus: selector };
					});
					return;
				}
				if (mode === "login") {
					await this.#handleOAuthLogin(selectedProviderId, options);
					return;
				}
				// mode === "logout" with no OAuth accounts: remove stored api-key credentials directly.
				await this.#handleLogout(selectedProviderId);
				return;
			} catch (error: unknown) {
				if (isSqliteCorruptionError(error)) this.ctx.showError(CREDENTIAL_STORE_UNREADABLE_MESSAGE);
				else if (isSqliteError(error))
					this.ctx.showError(credentialStoreOperationError(mode === "login" ? "Login" : "Logout", error));
				else throw error;
				return;
			}
		}

		if (mode === "logout") {
			try {
				await this.#refreshOAuthProviderAuthState();
				const oauthProviders = getOAuthProviders();
				const loggedInProviders = oauthProviders.filter(provider =>
					this.ctx.session.modelRegistry.authStorage.hasAuth(provider.id),
				);
				if (loggedInProviders.length === 0) {
					this.ctx.showStatus("No OAuth providers logged in. Use /login first.");
					return;
				}
			} catch (error: unknown) {
				if (isSqliteCorruptionError(error)) this.ctx.showError(CREDENTIAL_STORE_UNREADABLE_MESSAGE);
				else if (isSqliteError(error)) this.ctx.showError(credentialStoreOperationError("Logout", error));
				else throw error;
				return;
			}
		}

		let externalCredentialCandidates: ImportableCredential[] = [];
		if (
			mode === "login" &&
			providerId === undefined &&
			options?.allowExternalCredentialDiscovery === true &&
			options.trigger === "bare-login"
		) {
			const stateStore =
				this.#credentialAutoImportStateStore ??
				createCredentialAutoImportStateStore(this.ctx.settings.getAgentDir());
			let stateRead: CredentialAutoImportStateReadResult | undefined;
			try {
				stateRead = await stateStore.read();
			} catch {
				logger.warn("Credential auto-import state read failed", { classification: "state-read-failed" });
				stateRead = { state: {}, problems: [], unreadable: true };
			}
			if (stateRead?.unreadable === true) {
				logger.warn("Credential auto-import state unavailable", { classification: "state-unreadable" });
				this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_STATE_UNREADABLE_WARNING);
			} else if (stateRead && !isCredentialAutoImportStateResolvedForVersion(stateRead.state, VERSION)) {
				const preview = await runExternalCredentialAutoImport({
					authStorage: {
						importCredentialIfAbsent: async () => ({
							inserted: false,
							reason: "skipped-existing",
							provider: "",
							entries: [],
						}),
					},
					trigger: "bare-login",
					discover: options.externalCredentialDiscover,
					resolveAnthropicCredentialBaseUrl: this.#anthropicCredentialDestinationResolver(),
				});
				if (!preview.discovered) {
					this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_DISCOVERY_WARNING);
				} else {
					const result = preview.discovery ?? { importable: [], skipped: [], environment: [] };
					const candidates = filterAutoImportOAuthCredentials(result.importable);
					const previewSourceFailures = preview.failures.filter(failure => failure.credential === undefined);
					if (candidates.length === 0 && previewSourceFailures.length > 0) {
						this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_DISCOVERY_WARNING);
					} else if (candidates.length > 0) {
						const confirmed = await this.ctx.showHookConfirm(
							`Import ${candidates.length} external credential(s)?`,
							`${formatCredentialAutoImportPrompt(candidates)}\n\n${CREDENTIAL_AUTO_IMPORT_ROTATION_WARNING}`,
						);
						if (!confirmed) {
							let persisted = false;
							try {
								persisted = await stateStore.write({ initialImportResolution: "declined" });
							} catch {
								logger.warn("Credential auto-import state persistence failed", {
									classification: "state-write-failed",
								});
							}
							if (!persisted) this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_PERSISTENCE_WARNING);
						} else {
							const summary = await runExternalCredentialAutoImport({
								authStorage: this.ctx.session.modelRegistry.authStorage,
								trigger: "bare-login",
								discover: options.externalCredentialDiscover,
								resolveAnthropicCredentialBaseUrl: this.#anthropicCredentialDestinationResolver(),
							});
							if (!summary.discovered) {
								logCredentialAutoImportFailures("bare-login", summary.failures);
								this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_RETRY_WARNING);
							} else {
								const secondResult = summary.discovery ?? { importable: [], skipped: [], environment: [] };
								const secondCandidates = filterAutoImportOAuthCredentials(secondResult.importable);
								const secondSourceFailures = summary.failures.filter(
									failure => failure.credential === undefined,
								);
								const handledCandidates = summary.imported.length + summary.skipped.length > 0;
								if (handledCandidates || (secondCandidates.length === 0 && secondSourceFailures.length === 0)) {
									let persisted = false;
									try {
										persisted = await stateStore.write({
											initialImportResolution: "accepted",
											lastImportVersion: VERSION,
										});
									} catch {
										logger.warn("Credential auto-import state persistence failed", {
											classification: "state-write-failed",
										});
									}
									if (!persisted) this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_PERSISTENCE_WARNING);
									externalCredentialCandidates = summary.imported.map(credential => ({
										...credential,
										source: formatCredentialAutoImportCandidateLabel(credential),
									}));
									if (!handledCandidates) {
										this.ctx.showStatus("External credentials were no longer available to import.");
									}
									if (summary.imported.length > 0) {
										try {
											await this.ctx.session.modelRegistry.refresh(
												"offline",
												this.ctx.session.credentialSessionId,
											);
										} catch {
											logger.warn("Credential auto-import refresh failed", {
												classification: "refresh-failed",
											});
											this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_REFRESH_WARNING);
										}
									}
									if (handledCandidates && summary.failures.length > 0) {
										logCredentialAutoImportFailures("bare-login", summary.failures);
										this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_RETRY_WARNING);
									}
								} else if (secondCandidates.length > 0 && summary.failures.length > 0) {
									logCredentialAutoImportFailures("bare-login", summary.failures);
									this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_RETRY_WARNING);
								} else {
									this.ctx.showWarning(CREDENTIAL_AUTO_IMPORT_DISCOVERY_WARNING);
								}
							}
						}
					}
				}
			}
		}
		try {
			this.showSelector(done => {
				let selector: OAuthSelectorComponent;
				selector = new OAuthSelectorComponent(
					mode,
					this.ctx.session.modelRegistry.authStorage,
					async (selectedProviderId: string) => {
						selector.stopValidation();
						done();
						await this.showOAuthSelector(mode, selectedProviderId);
					},
					() => {
						selector.stopValidation();
						done();
						this.ctx.ui.requestLayoutRender("oauth-selector-close");
					},
					{
						validateAuth: async (selectedProviderId: string) => {
							const apiKey = await this.ctx.session.modelRegistry.getApiKeyForProvider(
								selectedProviderId,
								this.ctx.session.credentialSessionId,
								this.ctx.session.modelRegistry.getCredentialBaseUrl(selectedProviderId),
							);
							return !!apiKey;
						},
						onValidationError: error => {
							if (!isSqliteError(error)) return false;
							selector.stopValidation();
							done();
							this.ctx.showError(
								isSqliteCorruptionError(error)
									? CREDENTIAL_STORE_UNREADABLE_MESSAGE
									: credentialStoreOperationError("Login", error),
							);
							return true;
						},
						requestRender: () => {
							this.ctx.ui.requestLayoutRender("oauth-selector-spinner");
						},
						externalCredentialCandidates,
					},
				);
				return { component: selector, focus: selector };
			});
		} catch (error: unknown) {
			if (!isSqliteCorruptionError(error)) throw error;
			this.ctx.showError(CREDENTIAL_STORE_UNREADABLE_MESSAGE);
		}
	}

	showDebugSelector(): void {
		this.showSelector(done => {
			const selector = new DebugSelectorComponent(this.ctx, done);
			return { component: selector, focus: selector };
		});
	}

	async showSessionObserver(
		registry: SessionObserverRegistry,
		jobs?: JobsObserver,
		initial?: HubTab,
		id?: string,
	): Promise<void> {
		const parent = this.ctx.session;
		if (this.#activeHubShell) {
			if (this.#sessionObserverActive && this.#sessionObserverParent === parent) {
				this.#activeHubShell.open(initial, id);
				return;
			}
			this.#activeHubShell.close({ sync: true });
		}
		if (this.#sessionObserverActive) {
			if (this.#sessionObserverParent === parent) return;
			const previousCleanup = this.#sessionObserverCleanup;
			this.#sessionObserverCleanup = undefined;
			previousCleanup?.();
		}
		const runGeneration = ++this.#sessionObserverGeneration;
		this.#sessionObserverActive = true;
		this.#sessionObserverParent = parent;
		const service = sessionSubsessions(parent);
		const parentEntries = service ? [] : this.ctx.sessionManager.getEntries();
		const agentDir = this.ctx.settings.getAgentDir();
		const observeKeys = this.ctx.keybindings.getKeys("app.session.observe");
		const readSetting = <T>(read: () => T, fallback: T): T => {
			try {
				return read();
			} catch {
				return fallback;
			}
		};
		let offlineLinks: readonly RetainedSubsessionSummary[] = [];
		let hostedLoading = true;
		let hostedError: string | undefined;
		let cleaned = false;
		let loadTimer: NodeJS.Timeout | undefined;
		let offSession: (() => void) | undefined;
		let selector: SessionObserverOverlayComponent | undefined;
		let hub: SessionHub | undefined;
		let offTask: (() => void) | undefined;
		let offHosted: (() => void) | undefined;
		let postmortemUnsub: (() => void) | undefined;
		let closed = false;
		let cleanup = (): void => {};
		let close!: (options?: { sync?: boolean }) => void;

		const stillCurrent = (): boolean =>
			!cleaned &&
			runGeneration === this.#sessionObserverGeneration &&
			!this.ctx.isStopped?.() &&
			this.ctx.session === parent &&
			!parent.isDisposed &&
			service === sessionSubsessions(parent);

		const hosted = () => {
			if (this.ctx.session !== parent || parent.isDisposed || service !== sessionSubsessions(parent)) return [];
			return [...(service?.focusRoster() ?? []), ...(service?.retainedRoster() ?? []), ...offlineLinks];
		};

		cleanup = () => {
			if (cleaned) return;
			if (!closed && this.#activeHubShell?.close === close) {
				close();
				return;
			}
			cleaned = true;
			if (loadTimer !== undefined) {
				clearTimeout(loadTimer);
				loadTimer = undefined;
			}
			offSession?.();
			offSession = undefined;
			offTask?.();
			offTask = undefined;
			offHosted?.();
			offHosted = undefined;
			hub?.dispose();
			if (runGeneration === this.#sessionObserverGeneration) {
				this.#sessionObserverGeneration++;
				if (this.#sessionObserverParent === parent) {
					this.#sessionObserverActive = false;
					this.#sessionObserverParent = undefined;
					this.#sessionObserverCleanup = undefined;
				}
			}
		};

		close = (options?: { sync?: boolean }) => {
			if (closed || cleaned || runGeneration !== this.#sessionObserverGeneration) return;
			closed = true;
			if (this.#activeHubShell?.close === close) this.#activeHubShell = undefined;
			postmortemUnsub?.();
			postmortemUnsub = undefined;
			this.ctx.mainRoot.setTransientListener(undefined);
			try {
				if (this.ctx.ui.shellActive) this.ctx.ui.exitShell(options);
			} finally {
				cleanup();
			}
			// A transient mounted on Main (for example /model opened while the Hub
			// was open) owns input. Do not steal focus to the hidden composer.
			if (!this.ctx.mainRoot.transientActive) this.ctx.mainRoot.focusComposer();
			this.ctx.ui.requestRender();
		};

		const done = () => {
			if (closed || cleaned || runGeneration !== this.#sessionObserverGeneration) return;
			close();
		};

		selector = new SessionObserverOverlayComponent(registry, done, [], {
			startOnRoster: true,
			hosted,
			hostedStatus: () => ({ loading: hostedLoading, error: hostedError }),
			deferTranscriptLoad: true,
			service,
			toolExpandKeys: this.ctx.keybindings.getKeys("app.tools.expand"),
			onToggleToolExpand: () => this.ctx.toggleToolOutputExpansion(),
			requestRender: () => this.ctx.ui.requestRender(),
			attachAgentDir: this.ctx.session.getSessionAgentDir(),
			copyToClipboard: this.clipboard,
			render: {
				ui: this.ctx.ui,
				cwd: () => this.ctx.sessionManager.getCwd(),
				getLeafId: () => this.ctx.sessionManager.getLeafId(),
				getToolByName: name => this.ctx.session.getToolByName(name),
				getMessageRenderer: customType => this.ctx.session.extensionRunner?.getMessageRenderer(customType),
				hideThinkingBlock: () => this.ctx.hideThinkingBlock,
				toolOutputExpanded: () => this.ctx.toolOutputExpanded,
				showImages: () => readSetting(() => settings.get("terminal.showImages"), true),
				readToolResultPreview: () => readSetting(() => settings.get("read.toolResultPreview"), false),
				editFuzzyThreshold: () => readSetting(() => settings.get("edit.fuzzyThreshold"), 0.95),
				editAllowFuzzy: () => readSetting(() => settings.get("edit.fuzzyMatch"), true),
				observerShortcut: (
					this.ctx.keybindings as { getDisplayString?: (id: string) => string }
				).getDisplayString?.("app.session.observe"),
				parentAgentId: parent.getAgentId?.(),
			},
			intervene: async (id, text) => {
				if (this.ctx.session !== parent || parent.isDisposed) throw new Error("Parent session unavailable.");
				await steerFocusedSubagent(parent.getAsyncJobManager(), parent.getAgentId(), id, text);
			},
		});

		const refresh = () => {
			if (cleaned || runGeneration !== this.#sessionObserverGeneration) return;
			selector?.refreshFromRegistry();
			hub?.retryInitialTarget();
			this.ctx.ui.requestRender();
		};
		if (typeof parent.subscribe === "function") {
			offSession = parent.subscribe(event => {
				if (event.type === "message_end") refresh();
			});
		}
		offTask = registry.onChange(refresh);
		offHosted = service?.onRosterChange(refresh);

		hub = new SessionHub(
			selector,
			this.ctx.ircLedger,
			jobs,
			observeKeys,
			{
				close: done,
				requestRender: () => this.ctx.ui.requestRender(),
			},
			initial,
			id,
			{
				parentLabel: parent.getAgentId?.() ?? "Main",
				formatKey: key => this.ctx.keybindings.formatKeyHint(key),
			},
		);
		this.#sessionObserverCleanup = cleanup;
		const activeHub = hub;
		this.ctx.mainRoot.setTransientListener(active => {
			activeHub.setMainAttention(active);
		});
		const host: TuiShellHost & { component: SessionHub } = {
			component: activeHub,
			view: (width, height) => activeHub.shellView(width, height),
			handleInput: data => activeHub.handleInput(data),
			handleMouse: (event, hit) => activeHub.handleShellMouse(event, hit),
			ownsInput: () => activeHub.focus !== "main",
		};
		this.#activeHubShell = {
			close,
			open: (tab, targetId) => {
				if (tab) activeHub.open(tab, targetId);
				else if (targetId) activeHub.open("Sessions", targetId);
				else if (activeHub.focus === "main") activeHub.enterSidebar();
			},
		};
		postmortemUnsub = postmortem.register("agent-hub-shell", () => close({ sync: true }));
		try {
			this.ctx.ui.enterShell(host);
		} catch (error) {
			close();
			throw error;
		}
		this.ctx.ui.requestRender();

		const runLoad = async (): Promise<void> => {
			loadTimer = undefined;
			if (!stillCurrent()) return;
			try {
				if (service) {
					await service.loadRetainedChildren();
				} else {
					const links = await resolveRetainedTranscriptLinks(parentEntries, agentDir);
					if (!stillCurrent()) return;
					offlineLinks = links;
				}
			} catch (error) {
				if (stillCurrent()) {
					hostedError =
						error instanceof Error && error.message ? error.message : "Could not load retained sessions.";
				}
			}
			if (!stillCurrent()) return;
			hostedLoading = false;
			selector?.refreshFromRegistry();
			hub?.retryInitialTarget();
			this.ctx.ui.requestRender();
		};
		loadTimer = setTimeout(() => {
			void runLoad();
		}, 0);
	}

	/** Restore the shell, drain pending main rows, and dispose hub state before shutdown. */
	closeActiveSessionShell(options?: { sync?: boolean }): void {
		this.#activeHubShell?.close(options);
	}

	showTranscriptViewer(registry: TranscriptItemRegistry): void {
		if (this.#transcriptViewerOpen) return;
		this.#transcriptViewerOpen = true;
		let overlayHandle: OverlayHandle | undefined;
		const viewer = new TranscriptViewerOverlay({
			title: "Transcript",
			getEntries: () => transcriptViewerEntries(registry),
			onClose: () => {
				this.#transcriptViewerOpen = false;
				this.#transcriptViewer = undefined;
				overlayHandle?.hide();
				this.ctx.mainRoot.focusComposer();
				this.ctx.ui.requestRender(true);
			},
			requestRender: () => this.ctx.ui.requestRender(),
			copyToClipboard: this.clipboard,
		});
		this.#transcriptViewer = viewer;
		overlayHandle = this.ctx.ui.showOverlay(viewer, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.mainRoot.focus(viewer);
		this.ctx.ui.requestRender();
	}

	showPlanPreview(content: string | null, options?: PlanPreviewOptions): Promise<PlanPreviewResult> {
		return new Promise(resolve => {
			let overlayHandle: OverlayHandle | undefined;
			const overlay = new PlanPreviewOverlay(
				content,
				result => {
					overlayHandle?.hide();
					this.ctx.mainRoot.focusComposer();
					this.ctx.ui.requestRender(true);
					resolve(result);
				},
				() => this.ctx.ui.requestRender(),
				options,
			);
			overlayHandle = this.ctx.ui.showOverlay(overlay, {
				anchor: "bottom-center",
				width: "100%",
				maxHeight: "100%",
				margin: 0,
			});
			this.ctx.mainRoot.focus(overlay);
			this.ctx.ui.requestRender();
		});
	}
}
