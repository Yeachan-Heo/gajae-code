import * as util from "node:util";
import { ThinkingLevel } from "@gajae-code/agent-core";
import {
	getMiniMaxThinkingMode,
	type Model,
	modelSupportsServiceTier,
	modelSupportsUltrafastTier,
	modelsAreEqual,
} from "@gajae-code/ai/core";
import {
	Container,
	Ellipsis,
	extractPrintableText,
	fuzzyFilter,
	fuzzyMatch,
	getKeybindings,
	Input,
	isBracketedPasteStart,
	matchesKey,
	Spacer,
	type Tab,
	TabBar,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import {
	type AutoroutingProviderOrderHint,
	type AutoroutingSetup,
	autoroutingProviderOrderHint,
	evaluateAutoroutingProvenanceState,
	normalizeTierMap,
	validateAutoroutingSetup,
} from "../../config/autorouting-contract";
import type { BillingPath } from "../../config/billing-path";
import { isImageRoleCapableModel } from "../../config/image-model-capability";
import {
	getProxyRoutableProviders,
	inspectProxyProviderId,
	isModelProfileProxyConfigured,
	requiresQualifiedModelProfileRoleResolution,
	resolveProxyMode,
	rewriteSelectorForProxy,
	tryResolveProxyProviderId,
} from "../../config/model-profile-activation";
import { isModelProfileProviderAvailable } from "../../config/model-profile-contract";
import { readDurableModelProfileOwnership } from "../../config/model-profile-ownership";
import {
	deriveModelProfileMappedProviders,
	getModelProfilePresentation,
	groupModelProfilesForPresetLanding,
	type ModelProfileDefinition,
	resolveProfileBindings,
} from "../../config/model-profiles";
import type { GjcModelAssignmentTargetId, ModelRegistry } from "../../config/model-registry";
import {
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	GJC_MODEL_ASSIGNMENT_TARGETS,
	getKnownRoleIds,
	isAuthenticated,
	kNoAuth,
	requiresExplicitThinkingChoice,
} from "../../config/model-registry";
import {
	formatModelSelectorValue,
	resolveConfiguredModelPatterns,
	resolveModelChainWithAuth,
	resolveModelRoleValue,
	type ScopedModelSelection,
} from "../../config/model-resolver";
import { type DefaultModelRoleView, resolveDefaultModelRoleView } from "../../config/model-role-view";
import { type ModelSelectorValue, normalizeModelSelectorValue, selectorHead } from "../../config/model-selector-value";
import type { ModelProfileConfig } from "../../config/models-config-schema";
import { getProviderAuthHealth } from "../../config/provider-auth-health";
import { compareRankedProviders, type ProviderAuthState } from "../../config/provider-ranking";
import {
	publishRoleOverrideMap,
	type RawSettings,
	type Settings,
	type SettingsAtomicPatch,
} from "../../config/settings";
import { type ThemeColor, theme } from "../../modes/theme/theme";
import type { RoutingSettingsPreview } from "../../sdk/routing-settings";
import { formatModelOnboardingInlineHint } from "../../setup/model-onboarding-guidance";
import {
	formatClampedModelSelector,
	getSelectableThinkingLevels,
	getThinkingLevelMetadata,
	parseThinkingLevel,
} from "../../thinking";
import { getTabBarTheme } from "../shared";
import { DynamicBorder } from "./dynamic-border";
import { modelCursor } from "./model-cursor";
import type { SmartRoutingIntent } from "./smart-routing-panel";
import { SmartRoutingPanelComponent } from "./smart-routing-panel";

function roleBadge(role: GjcModelAssignmentTargetId, padded = false): string {
	const info = GJC_MODEL_ASSIGNMENT_TARGETS[role];
	const tag = info.tag ?? role.toUpperCase();
	return makeInvertedBadge(padded ? tag.padEnd(9) : tag, role === "image" ? "mdLink" : (info.color ?? "muted"));
}

function makeInvertedBadge(label: string, color: ThemeColor): string {
	const fgAnsi = theme.getFgAnsi(color);
	const bgAnsi = fgAnsi.replace(/\x1b\[38;/g, "\x1b[48;");
	if (bgAnsi === fgAnsi) return theme.inverse(` ${label} `);
	const rgb = Bun.color(theme.getSvgPalette()[color], "{rgb}");
	const dark = rgb && 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b < 115;
	return `${bgAnsi}${dark ? "\x1b[97m" : "\x1b[30m"} ${label} \x1b[39m\x1b[49m`;
}

function normalizeSearchText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

function compactSearchText(value: string): string {
	return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function getAlphaSearchTokens(query: string): string[] {
	return [...normalizeSearchText(query).matchAll(/[a-z]+/g)].map(match => match[0]).filter(token => token.length > 0);
}

function computeModelRank(model: Model, roles: Record<string, RoleAssignment | undefined>): number {
	return roles.default && modelsAreEqual(roles.default.model, model) ? 0 : 1;
}

/**
 * Compute and assign fuzzy scores to model items based on a query.
 * Scores are based on fuzzy matching against the model's searchable text.
 */
function fuzzyTokensScore(query: string, text: string): number | undefined {
	const tokens = query
		.trim()
		.split(/\s+/)
		.filter(token => token.length > 0);
	if (tokens.length === 0) return undefined;
	let total = 0;
	for (const token of tokens) {
		const match = fuzzyMatch(token, text);
		if (!match.matches) return undefined;
		total += match.score;
	}
	return total;
}

function modelSearchText(item: ModelItem, qualified: boolean): string {
	const key = qualified ? item.selector : `${item.id} ${item.provider}`;
	return item.model.name === item.id ? key : `${key} ${item.model.name}`;
}

export function assignFuzzyScoresToModels(items: ModelItem[], query: string): void {
	if (!query.trim()) {
		for (const item of items) item.fuzzyScore = undefined;
		return;
	}
	for (const item of items) {
		// Overwrite every item so a raw-query miss cannot retain an earlier score.
		item.fuzzyScore = fuzzyTokensScore(query, modelSearchText(item, query.includes("/")));
	}
}

/**
 * Compute and assign fuzzy scores to canonical model items based on a query.
 */
export function assignFuzzyScoresToCanonicalModels(items: CanonicalModelItem[], query: string): void {
	if (!query.trim()) {
		for (const item of items) item.fuzzyScore = undefined;
		return;
	}
	for (const item of items) {
		item.fuzzyScore = fuzzyTokensScore(query, item.searchText);
	}
}

export interface RankedModelOrderContext {
	roles: RoleAssignments;
	mruIndex: ReadonlyMap<string, number>;
	providerAuthStateById: ReadonlyMap<string, ProviderAuthState>;
}

const MODEL_DATE_RE = /-(\d{8})$/;
const MODEL_LATEST_RE = /-latest$/;

/** Ranking shared by the provider view: fuzzy quality, default, MRU, provider, recency. */
export function compareModelItemsForRanking(a: ModelItem, b: ModelItem, context: RankedModelOrderContext): number {
	const { roles, mruIndex, providerAuthStateById } = context;
	const aHasFuzzyScore = a.fuzzyScore !== undefined;
	const bHasFuzzyScore = b.fuzzyScore !== undefined;
	if (aHasFuzzyScore || bHasFuzzyScore) {
		const aScore = a.fuzzyScore ?? Number.MAX_SAFE_INTEGER;
		const bScore = b.fuzzyScore ?? Number.MAX_SAFE_INTEGER;
		if (aScore !== bScore) return aScore - bScore;
		// Ties keep the established default-first, then MRU/provider ordering.
	}

	const aRank = computeModelRank(a.model, roles);
	const bRank = computeModelRank(b.model, roles);
	if (aRank !== bRank) return aRank - bRank;

	const aMru = mruIndex.get(a.selector) ?? Number.MAX_SAFE_INTEGER;
	const bMru = mruIndex.get(b.selector) ?? Number.MAX_SAFE_INTEGER;
	if (aMru !== bMru) return aMru - bMru;

	const providerCmp = compareRankedProviders(
		{ id: a.provider, label: a.provider, authState: providerAuthStateById.get(a.provider) ?? "none" },
		{ id: b.provider, label: b.provider, authState: providerAuthStateById.get(b.provider) ?? "none" },
	);
	if (providerCmp !== 0) return providerCmp;

	// Priority field (lower = better, e.g. OpenAI code backend priority values)
	const aPri = a.model.priority ?? Number.MAX_SAFE_INTEGER;
	const bPri = b.model.priority ?? Number.MAX_SAFE_INTEGER;
	if (aPri !== bPri) return aPri - bPri;

	// Version number descending (higher version = better model)
	const aVer = extractVersionNumber(a.id);
	const bVer = extractVersionNumber(b.id);
	if (aVer !== bVer) return bVer - aVer;

	const aIsLatest = MODEL_LATEST_RE.test(a.id);
	const bIsLatest = MODEL_LATEST_RE.test(b.id);
	const aDate = a.id.match(MODEL_DATE_RE)?.[1] ?? "";
	const bDate = b.id.match(MODEL_DATE_RE)?.[1] ?? "";

	const aHasRecency = aIsLatest || aDate !== "";
	const bHasRecency = bIsLatest || bDate !== "";
	if (aHasRecency !== bHasRecency) return aHasRecency ? -1 : 1;
	if (!aHasRecency) return a.id.localeCompare(b.id);
	if (aIsLatest !== bIsLatest) return aIsLatest ? -1 : 1;
	if (aDate && bDate) return bDate.localeCompare(aDate);
	return aIsLatest ? -1 : bIsLatest ? 1 : a.id.localeCompare(b.id);
}

/** Ranking shared by the canonical view: fuzzy quality, default, MRU, provider, then id. */
export function compareCanonicalModelItemsForRanking(
	a: CanonicalModelItem,
	b: CanonicalModelItem,
	context: RankedModelOrderContext,
): number {
	const { roles, mruIndex, providerAuthStateById } = context;
	const aHasFuzzyScore = a.fuzzyScore !== undefined;
	const bHasFuzzyScore = b.fuzzyScore !== undefined;
	if (aHasFuzzyScore || bHasFuzzyScore) {
		const aScore = a.fuzzyScore ?? Number.MAX_SAFE_INTEGER;
		const bScore = b.fuzzyScore ?? Number.MAX_SAFE_INTEGER;
		if (aScore !== bScore) return aScore - bScore;
		// Ties keep the established default-first, then MRU/provider ordering.
	}

	const aRank = computeModelRank(a.model, roles);
	const bRank = computeModelRank(b.model, roles);
	if (aRank !== bRank) return aRank - bRank;

	const aKey = `${a.model.provider}/${a.model.id}`;
	const bKey = `${b.model.provider}/${b.model.id}`;
	const aMru = mruIndex.get(aKey) ?? Number.MAX_SAFE_INTEGER;
	const bMru = mruIndex.get(bKey) ?? Number.MAX_SAFE_INTEGER;
	if (aMru !== bMru) return aMru - bMru;

	const providerCmp = compareRankedProviders(
		{
			id: a.model.provider,
			label: a.model.provider,
			authState: providerAuthStateById.get(a.model.provider) ?? "none",
		},
		{
			id: b.model.provider,
			label: b.model.provider,
			authState: providerAuthStateById.get(b.model.provider) ?? "none",
		},
	);
	if (providerCmp !== 0) return providerCmp;
	return a.id.localeCompare(b.id);
}

interface ModelItem {
	kind: "provider";
	provider: string;
	id: string;
	model: Model;
	selector: string;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel?: boolean;
	fuzzyScore?: number;
}

interface CanonicalModelItem {
	kind: "canonical";
	id: string;
	model: Model;
	selector: string;
	variantCount: number;
	searchText: string;
	normalizedSearchText: string;
	compactSearchText: string;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel?: boolean;
	fuzzyScore?: number;
}

type ScopedModelItem = ScopedModelSelection;

interface RoleAssignment {
	model: Model;
	thinkingLevel: ThinkingLevel;
}

type RoleAssignments = Record<string, RoleAssignment | undefined>;

interface MaterializedCatalog {
	models: ModelItem[];
	canonicalModels: CanonicalModelItem[];
	roles: RoleAssignments;
}

interface ModelSelectorViewSnapshot {
	roles: RoleAssignments;
	allModels: ModelItem[];
	filteredModels: ModelItem[];
	canonicalModels: CanonicalModelItem[];
	filteredCanonicalModels: CanonicalModelItem[];
	selectedIndex: number;
	providers: ProviderTabState[];
	activeTabIndex: number;
	tabBar: TabBar | null;
}

export type ModelSelectorSelection =
	| {
			kind: "assignment";
			model: Model;
			role: GjcModelAssignmentTargetId | null;
			roles?: readonly GjcModelAssignmentTargetId[];
			thinkingLevel?: ThinkingLevel;
			selector?: string;
	  }
	| {
			kind: "profile";
			profileName: string;
			setDefault: boolean;
	  }
	| {
			kind: "createProfile";
			profile: ModelProfileConfig;
	  }
	| {
			kind: "renameProfile";
			profileName: string;
	  }
	| {
			kind: "deleteProfile";
			profileName: string;
	  }
	| {
			kind: "smartRouting";
			intent: SmartRoutingIntent;
	  };

interface PendingThinkingChoice {
	item: ModelItem | CanonicalModelItem;
	role: GjcModelAssignmentTargetId | null;
	roles?: readonly GjcModelAssignmentTargetId[];
	levels: ThinkingLevel[];
}

type RoleSelectCallback =
	| ((selection: ModelSelectorSelection) => void)
	| ((selection: ModelSelectorSelection) => Promise<void>)
	| ((selection: ModelSelectorSelection) => Promise<RoutingSettingsPreview | undefined>);
type CancelCallback = () => void;

interface ProviderTabState {
	id: string;
	label: string;
	providerId?: string;
}
const ALL_TAB = "ALL";
const CANONICAL_TAB = "CANONICAL";
const RECENT_TAB = "RECENT";
const ROLES_TAB = "ROLES";
const PROVIDER_TAB_PREFIX = "provider:";
const MODEL_PAGE_SIZE = 10;

const STATIC_PROVIDER_TABS: ProviderTabState[] = [
	{ id: ALL_TAB, label: ALL_TAB },
	{ id: CANONICAL_TAB, label: CANONICAL_TAB },
];

function formatProviderTabLabel(providerId: string): string {
	return sanitizeDisplayLine(providerId.replace(/[-_]+/g, " ").toUpperCase());
}

function createProviderTab(providerId: string, label = formatProviderTabLabel(providerId)): ProviderTabState {
	return { id: `${PROVIDER_TAB_PREFIX}${providerId}`, label: sanitizeDisplayLine(label), providerId };
}

type ModelSelectorViewMode = "presets" | "models" | "smart-routing";

interface PresetGroupRow {
	kind: "group";
	groupId: string;
	profiles: ModelProfileDefinition[];
}

interface PresetProfileRow {
	kind: "profile";
	groupId: string;
	profile: ModelProfileDefinition;
}

interface PresetCreateRow {
	kind: "create";
}

interface PresetCreateUnavailableRow {
	kind: "createUnavailable";
	label: string;
}

interface PresetAlreadySavedRow {
	kind: "alreadySaved";
	profile: ModelProfileDefinition;
}

interface PresetBrowseRow {
	kind: "browse";
}

interface PresetImageRoleRow {
	kind: "imageRole";
}

interface PresetSmartRoutingRow {
	kind: "smartRouting";
}

type PresetLandingRow =
	| PresetGroupRow
	| PresetProfileRow
	| PresetCreateRow
	| PresetCreateUnavailableRow
	| PresetAlreadySavedRow
	| PresetBrowseRow
	| PresetImageRoleRow
	| PresetSmartRoutingRow;

// Stable logical identity for a preset landing row, independent of its current
// list position. Used to relocate the cursor after the expanded group changes so
// navigation does not silently overshoot the destination group header/profiles.
function presetRowIdentity(row: PresetLandingRow): string {
	switch (row.kind) {
		case "group":
			return `group:${row.groupId}`;
		case "profile":
			return `profile:${row.groupId}:${row.profile.name}`;
		case "browse":
			return "browse";
		case "create":
			return "create";
		case "createUnavailable":
			return "createUnavailable";
		case "alreadySaved":
			return `alreadySaved:${row.profile.name}`;
		case "imageRole":
			return "imageRole";
		case "smartRouting":
			return "smartRouting";
	}
}

const PROFILE_ROLE_PREVIEW_ORDER: GjcModelAssignmentTargetId[] = [
	"default",
	"executor",
	"planner",
	"critic",
	"architect",
];
const PRESET_SCOPE_LABELS = ["Apply for this session", "Set as default"];
const CUSTOM_PRESET_SCOPE_LABELS = ["Apply for this session", "Set as default", "Rename", "Delete"];

function profileRequiredProviders(profile: ModelProfileDefinition): string[] {
	return [...new Set(profile.requiredProviders)].sort((a, b) => a.localeCompare(b));
}

function isInheritedRoleSelector(value: string): boolean {
	return value === "default" || value === "pi/default";
}

/** Width bound for an unresolvable selector echoed back into the assignment menu. */
const ROLE_BINDING_MAX_WIDTH = 48;

const ROLE_SWITCH_LIMITS = [-1, 25000, 50000, 100000, 150000, 200000, 300000, 500000] as const;

export type ModelRoleSettingsPath = "modelRoles" | "task.agentModelOverrides";

interface ModelRoleTarget {
	name: string;
	path: ModelRoleSettingsPath;
}

interface ModelRoleRow {
	kind: "model";
	role: ModelRoleTarget;
	index: number;
}

interface ModelRoleAddRetryRow {
	kind: "addRetry";
	role: ModelRoleTarget;
}

interface ModelRoleNewRow {
	kind: "newRole";
}

interface ModelRoleCompactionRow {
	kind: "compaction";
}

type ModelRoleBrowserRow = ModelRoleRow | ModelRoleAddRetryRow | ModelRoleNewRow | ModelRoleCompactionRow;

const MODEL_ROLE_NEW_KEY = "newRole";
const MODEL_ROLE_COMPACTION_KEY = "compaction";
const MODEL_ROLE_CLEAR_CONFIRM_NOTICE = "Press Backspace again to clear role";

function roleSelectionIdentity(role: ModelRoleTarget): string {
	return JSON.stringify([role.path, role.name]);
}

function modelRoleSelectionKey(role: ModelRoleTarget, index: number): string {
	return `model:${roleSelectionIdentity(role)}:${index}`;
}

function addRetrySelectionKey(role: ModelRoleTarget): string {
	return `addRetry:${roleSelectionIdentity(role)}`;
}

function modelRoleSelectionIdentity(key: string): string | undefined {
	if (!key.startsWith("model:")) return undefined;
	const body = key.slice("model:".length);
	const separator = body.lastIndexOf(":");
	if (separator <= 0) return undefined;
	if (!/^(0|[1-9]\d*)$/.test(body.slice(separator + 1))) return undefined;
	return body.slice(0, separator);
}

function roleBrowserRowKey(row: ModelRoleBrowserRow): string {
	switch (row.kind) {
		case "model":
			return modelRoleSelectionKey(row.role, row.index);
		case "addRetry":
			return addRetrySelectionKey(row.role);
		case "newRole":
			return MODEL_ROLE_NEW_KEY;
		case "compaction":
			return MODEL_ROLE_COMPACTION_KEY;
	}
}

type ModelRoleRowAction = "clear" | "cycle" | "reorder-up" | "reorder-down" | "thinking-prev" | "thinking-next";

interface ModelRoleEditRequest {
	role: ModelRoleTarget;
	index: number;
	append: boolean;
	existing: string[];
	existingGlobal: string[];
	profileOwned: boolean;
	profileIdentity?: string;
}

export interface ModelRoleProfileChainChange {
	role: string;
	target: ModelRoleSettingsPath;
	chain: string[];
	expectedChain: string[];
	expectedGlobalChain: string[];
	profileOwned: boolean;
	profileIdentity?: string;
}

export interface ModelRoleDefaultsChange {
	role?: string;
	target?: ModelRoleSettingsPath;
	chain?: string[];
	cycleOrder?: string[];
	thresholdTokens?: number;
}

function modelIdentity(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function splitRoleSelector(
	value: string,
	models: readonly Model[],
): { base: string; effort: ThinkingLevel | undefined } {
	const colon = value.lastIndexOf(":");
	const effort =
		colon > 0 && !models.some(model => modelIdentity(model) === value)
			? parseThinkingLevel(value.slice(colon + 1))
			: undefined;
	return { base: effort ? value.slice(0, colon) : value, effort };
}

function cleanRoleText(value: string): string {
	return sanitizeDisplayLine(value).replaceAll("\t", " ");
}

function getDefaultAliasThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
	const normalized = value?.trim();
	if (!normalized?.startsWith("pi/default:")) return undefined;
	return parseThinkingLevel(normalized.slice("pi/default:".length));
}

function getSelectorProvider(selector: string): string | undefined {
	const slashIndex = selector.indexOf("/");
	return slashIndex > 0 ? selector.slice(0, slashIndex) : undefined;
}

function deriveRequiredProviders(modelMapping: ModelProfileConfig["model_mapping"]): string[] {
	const providers = new Set<string>();
	for (const selectorValue of Object.values(modelMapping)) {
		for (const selector of normalizeModelSelectorValue(selectorValue)) {
			const provider = getSelectorProvider(selector);
			if (provider) providers.add(provider);
		}
	}
	return [...providers].sort((a, b) => a.localeCompare(b));
}

function sameModelSelectorRecord(
	left: Readonly<Record<string, ModelSelectorValue | undefined>>,
	right: Readonly<Record<string, ModelSelectorValue | undefined>>,
): boolean {
	const leftEntries = Object.entries(left)
		.filter((entry): entry is [string, ModelSelectorValue] => entry[1] !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	const rightEntries = Object.entries(right)
		.filter((entry): entry is [string, ModelSelectorValue] => entry[1] !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	if (leftEntries.length !== rightEntries.length) return false;
	for (let i = 0; i < leftEntries.length; i++) {
		const leftEntry = leftEntries[i];
		const rightEntry = rightEntries[i];
		if (
			!leftEntry ||
			!rightEntry ||
			leftEntry[0] !== rightEntry[0] ||
			!sameStringArray(normalizeModelSelectorValue(leftEntry[1]), normalizeModelSelectorValue(rightEntry[1]))
		) {
			return false;
		}
	}
	return true;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

function hasPersistableProfileSnapshot(snapshot: ModelProfileConfig): boolean {
	return Object.keys(snapshot.model_mapping).length > 0 && snapshot.required_providers.length > 0;
}

function isCustomUserProfile(profile: ModelProfileDefinition): boolean {
	return profile.source === "user";
}
/**
 * Component that renders a canonical model selector with provider tabs.
 * - Preset landing Left/Right: Collapse/expand selected provider
 * - Model browser Tab/Arrow Left/Right: Switch between provider tabs
 * - Arrow Up/Down: Navigate rows
 * - Enter: Open assignment actions for default plus GJC role-agent models
 * - Escape: Close selector
 */
export class ModelSelectorComponent extends Container {
	#searchInput: Input;
	#headerContainer: Container;
	#tabBar: TabBar | null = null;
	#listContainer: Container;
	#allModels: ModelItem[] = [];
	#filteredModels: ModelItem[] = [];
	#canonicalModels: CanonicalModelItem[] = [];
	#filteredCanonicalModels: CanonicalModelItem[] = [];
	#selectedIndex: number = 0;
	#roles: RoleAssignments = {};
	#settings = null as unknown as Settings;
	#modelRegistry = null as unknown as ModelRegistry;
	#onSelectCallback = (() => {}) as RoleSelectCallback;
	#onCancelCallback = (() => {}) as CancelCallback;
	#errorMessage?: unknown;
	#tui: TUI;
	#renderScope: "full" | "layout";
	#scopedModels: ReadonlyArray<ScopedModelItem>;
	#temporaryOnly: boolean;
	#currentModel?: Model;
	#currentThinkingLevel?: ThinkingLevel;
	#activeModelProfile?: string;
	#configuredDefaultChain?: readonly string[];
	/** Saved session default chain shown and edited as the non-profile /model default. */
	#sessionDefaultChain?: readonly string[];
	/** Effective-vs-saved default-role view computed by the session owner. */
	#defaultRoleView?: DefaultModelRoleView;
	/** Session-merged task role overrides; keeps restored roles out of shared Settings. */
	#getAgentModelOverridesProvider?: () => Readonly<Record<string, ModelSelectorValue>> | undefined;
	/** Session-effective model role resolver, including session-owned overlays. */
	#getEffectiveModelRoleProvider?: (role: string) => ModelSelectorValue | undefined;
	#isFastForProvider: (provider?: string, supportsServiceTier?: boolean) => boolean = () => false;
	#isFastForSubagentProvider: (provider?: string, supportsServiceTier?: boolean) => boolean = () => false;
	#isCurrentModelFastModeActive: () => boolean = () => false;
	#isUltrafastForProvider: (provider?: string, supportsUltrafastTier?: boolean) => boolean = () => false;
	#isUltrafastForSubagentProvider: (provider?: string, supportsUltrafastTier?: boolean) => boolean = () => false;
	#isCurrentModelUltrafastActive: () => boolean = () => false;
	#pendingActionItem?: ModelItem | CanonicalModelItem;
	#selectedActionIndex: number = 0;
	#pendingThinkingChoice?: PendingThinkingChoice;
	#selectedThinkingIndex: number = 0;
	#assignmentState: "idle" | "assigning" = "idle";
	#closeAfterAssignment = false;
	#unsubscribeCatalogChanged: () => void = () => {};
	#unsubscribeProviderOrderChanged: () => void = () => {};
	#unsubscribeAuthGeneration: () => void = () => {};
	#disposed = false;
	#catalogLoaded = false;
	#catalogLoadPromise?: Promise<void>;
	#presetCatalogRefreshPending = false;
	#openSmartRoutingAfterPresetRefresh = false;
	/** Standalone smart-routing entry: cancel closes the selector instead of falling back to the preset landing. */
	#smartRoutingOnly = false;

	// Preset landing state
	#viewMode: ModelSelectorViewMode = "presets";
	/** True for the general roles-first model browser (not temporary pickers or scoped presets). */
	#rolesFirst = false;
	#browseFocused = false;
	/** Updated by render(width); true when the wide two-pane browser layout is active. */
	#wideBrowser = false;
	#browserMeasured = false;
	#selectedMenuChild = 0;
	#browserPageSize = MODEL_PAGE_SIZE;
	#railPageSize = 1;
	#selectionByTab = new Map<string, ModelItem | CanonicalModelItem>();
	#presetCursor: number = 0;
	#presetCursorMovedByUser = false;
	#presetAvailabilitySettled = false;
	#expandedPresetProviderId?: string;
	#previewProfileName?: string;
	#presetScopeMenuOpen: boolean = false;
	#presetScopeIndex: number = 0;
	#searchScopeOriginTabId?: string;
	#suppressTabBarChange = false;
	#providerAuthById = new Map<string, boolean>();
	#credentiallessProviders = new Set<string>();
	#bareProfileAuthByName = new Map<string, boolean>();
	// Rebuilt with the provider and bare-selector snapshots on every catalog or credential refresh.
	#profileAuthByName = new Map<string, boolean>();
	#providerAuthPending: boolean = false;
	#providerAuthRefreshGeneration = 0;
	#presetLoginHint?: string;
	#authSessionId?: string;
	#imageRoleFilter: boolean = false;
	#smartRoutingPanel?: SmartRoutingPanelComponent;
	#smartRoutingStateUnknown = false;
	#isSmartRoutingStateUnknown?: () => boolean;
	#smartRoutingPreviewBuilder?: (draft: AutoroutingSetup) => RoutingSettingsPreview;
	#smartRoutingDiscardPreview?: (preview: RoutingSettingsPreview) => void;
	#isBillingDismissed?: (key: string) => boolean;
	#markBillingDismissed?: (key: string) => void;
	#pendingBillingNoticeKey?: string;

	// Tab state
	#providers: ProviderTabState[] = STATIC_PROVIDER_TABS;
	#activeTabIndex: number = 0;
	#pickerEffort?: ThinkingLevel;
	#roleSelectionKey = modelRoleSelectionKey({ name: "default", path: "modelRoles" }, 0);
	#pendingRoleClear?: { selectionKey: string; notice: string };
	#assigningRole?: GjcModelAssignmentTargetId;
	#roleEditRequest?: ModelRoleEditRequest;
	/** Model identity a freshly opened role picker should land on after the catalog loads. */
	#preselectModelIdentity?: string;
	#newRoleName?: string;
	#roleNotice = "";
	#roleSaving = false;
	#imageInputFilter = false;
	#reasoningFilter = false;
	#pinnedCompare?: Model;
	#roleRate: (model: Model) => number | null = () => null;
	#onRoleDefaultsChanged?: (change: ModelRoleDefaultsChange) => void | Promise<void>;
	#onProfileRoleChainCommit?: (change: ModelRoleProfileChainChange) => boolean | Promise<boolean>;

	constructor(
		tui: TUI,
		_currentModel: Model | undefined,
		settings: Settings,
		modelRegistry: ModelRegistry,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: RoleSelectCallback,
		onCancel: () => void,
		options?: {
			/** Use layout only when mounted outside the viewport-anchor transcript subtree. */
			renderScope?: "full" | "layout";
			temporaryOnly?: boolean;
			rolesFirst?: boolean;
			initialSearchInput?: string;
			sessionId?: string;
			isFastForProvider?: (provider?: string, supportsServiceTier?: boolean) => boolean;
			isFastForSubagentProvider?: (provider?: string, supportsServiceTier?: boolean) => boolean;
			isCurrentModelFastModeActive?: () => boolean;
			isUltrafastForProvider?: (provider?: string, supportsUltrafastTier?: boolean) => boolean;
			isUltrafastForSubagentProvider?: (provider?: string, supportsUltrafastTier?: boolean) => boolean;
			isCurrentModelUltrafastActive?: () => boolean;
			currentThinkingLevel?: ThinkingLevel;
			activeModelProfile?: string;
			configuredDefaultChain?: readonly string[];
			/** Saved session default model chain shown by /model. */
			sessionDefaultChain?: readonly string[];
			/** Effective-vs-saved default-role view; takes precedence over raw chains. */
			defaultRoleView?: DefaultModelRoleView;
			/** Session-merged task role overrides, including restored session-owned roles. */
			getAgentModelOverrides?: () => Readonly<Record<string, ModelSelectorValue>> | undefined;
			/** Session-effective model role resolver, including session-owned overlays. */
			getModelRole?: (role: string) => ModelSelectorValue | undefined;
			smartRoutingPreview?: (draft: AutoroutingSetup) => RoutingSettingsPreview;
			smartRoutingDiscardPreview?: (preview: RoutingSettingsPreview) => void;
			smartRoutingStateUnknown?: () => boolean;
			/** Open the smart-routing panel directly instead of the preset landing. */
			smartRoutingOnly?: boolean;
			/** Test seam: synchronous persisted-dismissal check to avoid async render churn. */
			isBillingDismissed?: (key: string) => boolean;
			/** Test seam: record that a billing notice was shown/dismissed. */
			markBillingDismissed?: (key: string) => void;
			/** Per-model session output rate (tokens/sec) for picker comparison details. */
			roleRate?: (model: Model) => number | null;
			/** Called after this component atomically commits a role default edit. */
			onRoleDefaultsChanged?: (change: ModelRoleDefaultsChange) => void | Promise<void>;
			/** Persist an edit to a role chain through the session or active profile. Return true when handled. */
			onProfileRoleChainCommit?: (change: ModelRoleProfileChainChange) => boolean | Promise<boolean>;
		},
	) {
		super();

		this.#tui = tui;
		this.#renderScope = options?.renderScope ?? "full";
		this.#settings = settings;
		this.#modelRegistry = modelRegistry;
		this.#scopedModels = scopedModels;
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#temporaryOnly = options?.temporaryOnly ?? false;
		this.#rolesFirst =
			options?.rolesFirst === true &&
			options?.smartRoutingOnly !== true &&
			!this.#temporaryOnly &&
			!options?.initialSearchInput;
		// Route keys delivered before the first render using the current terminal width.
		if (this.#rolesFirst) this.#wideBrowser = (this.#tui.terminal?.columns ?? 0) >= 90;
		this.#authSessionId = options?.sessionId;
		this.#smartRoutingPreviewBuilder = options?.smartRoutingPreview;
		this.#smartRoutingDiscardPreview = options?.smartRoutingDiscardPreview;
		this.#isSmartRoutingStateUnknown = options?.smartRoutingStateUnknown;
		this.#isBillingDismissed = (options as any)?.isBillingDismissed;
		this.#markBillingDismissed = (options as any)?.markBillingDismissed;
		this.#roleRate = options?.roleRate ?? (() => null);
		this.#onRoleDefaultsChanged = options?.onRoleDefaultsChanged;
		this.#onProfileRoleChainCommit = options?.onProfileRoleChainCommit;
		this.#currentModel = _currentModel;
		this.#currentThinkingLevel = options?.currentThinkingLevel;
		this.#activeModelProfile = options?.activeModelProfile;
		this.#configuredDefaultChain = options?.configuredDefaultChain;
		this.#sessionDefaultChain = options?.sessionDefaultChain;
		this.#defaultRoleView = options?.defaultRoleView;
		this.#getAgentModelOverridesProvider = options?.getAgentModelOverrides;
		this.#getEffectiveModelRoleProvider = options?.getModelRole;
		this.#isFastForProvider = options?.isFastForProvider ?? (() => false);
		this.#isFastForSubagentProvider = options?.isFastForSubagentProvider ?? (() => false);
		this.#isUltrafastForProvider = options?.isUltrafastForProvider ?? (() => false);
		this.#isUltrafastForSubagentProvider = options?.isUltrafastForSubagentProvider ?? (() => false);
		this.#isCurrentModelUltrafastActive =
			options?.isCurrentModelUltrafastActive ??
			(() =>
				this.#currentModel
					? this.#isUltrafastForProvider(
							this.#currentModel.provider,
							modelSupportsUltrafastTier(this.#currentModel),
						)
					: false);
		// Current-model EFFECTIVE fast state. Defaults to intent for the current
		// model so existing callers/tests keep prior behavior; production wires the
		// session's effective predicate so an auto-disabled provider shows no glyph.
		this.#isCurrentModelFastModeActive =
			options?.isCurrentModelFastModeActive ??
			(() =>
				this.#currentModel
					? this.#isFastForProvider(this.#currentModel.provider, modelSupportsServiceTier(this.#currentModel))
					: false);
		const initialSearchInput = options?.initialSearchInput;
		if (this.#rolesFirst) {
			this.#providers = [
				{ id: ROLES_TAB, label: "Roles" },
				...STATIC_PROVIDER_TABS,
				{ id: RECENT_TAB, label: "Recent" },
			];
		}
		this.#smartRoutingOnly = options?.smartRoutingOnly === true;
		this.#viewMode = this.#smartRoutingOnly
			? "smart-routing"
			: options?.rolesFirst || this.#temporaryOnly || initialSearchInput || scopedModels.length > 0
				? "models"
				: "presets";

		// Load current role assignments from settings
		this.#rebuildRoleModels();

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add hint about model filtering
		const hintText =
			scopedModels.length > 0 ? "Showing models from --models scope" : formatModelOnboardingInlineHint();
		this.addChild(new Text(theme.fg("warning", hintText), 0, 0));
		this.addChild(new Spacer(1));

		// Create header container for tab bar
		this.#headerContainer = new Container();
		this.addChild(this.#headerContainer);

		this.addChild(new Spacer(1));

		// Create search input
		this.#searchInput = new Input();
		if (initialSearchInput) {
			this.#setSearchInputValue(initialSearchInput);
		}
		this.#searchInput.onSubmit = () => {
			const selectedItem = this.#getSelectedItem();
			if (selectedItem) this.#beginActionMenuOrSelect(selectedItem);
		};
		this.addChild(this.#searchInput);

		this.addChild(new Spacer(1));

		// Create list container
		this.#listContainer = new Container();
		this.addChild(this.#listContainer);

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());

		if (typeof this.#modelRegistry.onCatalogChanged === "function") {
			this.#unsubscribeCatalogChanged = this.#modelRegistry.onCatalogChanged(() => {
				if (this.#disposed) return;
				if (this.#viewMode === "presets") {
					if (this.#presetCatalogRefreshPending) return;
					this.#rebuildRoleModels();
					this.#clampPresetCursor();
					void this.#refreshProviderAuth();
					this.#renderPresetLanding();
					this.#requestRender();
					return;
				}
				if (this.#viewMode === "smart-routing" && this.#smartRoutingPanel) return;
				// The in-flight load already consumes the latest registry snapshot. Avoid
				// materializing the same catalog again from its own change notification.
				if (this.#catalogLoadPromise) return;
				if (!this.#catalogLoaded) {
					void this.#initializeCatalogView();
					return;
				}
				if (this.#refreshCatalogView()) this.#requestRender();
			});
		}

		// Proxy and provider-policy changes invalidate preset availability. Provider-order changes are
		// advisory only while smart routing is mounted and must not discard its draft.
		this.#unsubscribeProviderOrderChanged = this.#settings.onChanged?.(path => {
			if (this.#disposed) return;
			if (
				path === "modelProfile.proxyProvider" ||
				path === "modelProfile.proxyMode" ||
				path === "disabledProviders"
			) {
				if (this.#viewMode === "presets") void this.#refreshProviderAuth();
				return;
			}
			if (path !== "modelProviderOrder") return;
			if (this.#viewMode !== "smart-routing") return;
			const panel = this.#smartRoutingPanel;
			if (!panel) return;
			panel.updateProviderOrderHint(this.#providerOrderHintFor(panel.getProviderOrder()));
			this.#requestRender();
		});
		this.#unsubscribeAuthGeneration =
			this.#modelRegistry.authStorage?.onGenerationChanged?.(() => {
				if (this.#disposed || this.#viewMode !== "presets") return;
				void this.#refreshProviderAuth();
			}) ?? (() => {});

		if (this.#viewMode === "presets") {
			// The landing only needs profile definitions and provider authentication.
			// Refresh static configuration without enumerating and canonicalizing the
			// full browser catalog, then resolve preset authentication once.
			this.#presetCatalogRefreshPending = true;
			if ((this.#modelRegistry.getModelProfiles?.().size ?? 0) > 0) {
				this.#renderPresetLanding();
			} else {
				this.#listContainer.addChild(new Text(theme.fg("muted", "Loading model presets..."), 0, 0));
			}
			this.#requestRender();
			void this.#initializePresetLanding();
		} else {
			void this.#initializeCatalogView();
		}
	}

	#requestRender(): void {
		if (this.#renderScope === "layout") this.#tui.requestLayoutRender("model-selector");
		else this.#tui.requestRender();
	}

	override dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#providerAuthRefreshGeneration++;
		this.#unsubscribeCatalogChanged();
		this.#unsubscribeProviderOrderChanged();
		this.#unsubscribeAuthGeneration();
		super.dispose();
	}

	#isActiveDefaultFallback(): boolean {
		if (!this.#currentModel) return false;
		const configuredChain = normalizeModelSelectorValue(this.#settings.getGlobal("modelRoles")?.default);
		if (configuredChain.length < 2) return false;

		const allModels = this.#modelRegistry.getAll(this.#authSessionId);
		const matchPreferences = { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() };
		return configuredChain.slice(1).some(selector => {
			const resolved = resolveModelRoleValue(selector, allModels, {
				settings: this.#settings,
				matchPreferences,
				modelRegistry: this.#modelRegistry,
				credentialSessionId: this.#authSessionId,
			});
			return resolved.model !== undefined && modelsAreEqual(resolved.model, this.#currentModel);
		});
	}

	#roleDescriptors(): ModelRoleTarget[] {
		const roles: ModelRoleTarget[] = GJC_MODEL_ASSIGNMENT_TARGET_IDS.map(id => ({
			name: id,
			path: GJC_MODEL_ASSIGNMENT_TARGETS[id].settingsPath,
		}));
		const seen = new Set(roles.map(role => role.name));
		const add = (name: string): void => {
			if (!name || name in Object.prototype || seen.has(name)) return;
			seen.add(name);
			roles.push({ name, path: "modelRoles" });
		};
		for (const name of getKnownRoleIds(this.#settings)) add(name);
		for (const name of this.#settings.getGlobal("cycleOrder") ?? []) add(name);
		const modelRoles = this.#activeModelProfile
			? this.#settings.get("modelRoles")
			: this.#settings.getGlobal("modelRoles");
		for (const name of Object.keys(modelRoles ?? {})) add(name);
		return roles;
	}

	#taskAgentModelOverrides(): Readonly<Record<string, ModelSelectorValue>> {
		return this.#getAgentModelOverridesProvider?.() ?? this.#settings.get("task.agentModelOverrides");
	}

	#readModelRole(role: string): ModelSelectorValue | undefined {
		return this.#getEffectiveModelRoleProvider
			? this.#getEffectiveModelRoleProvider(role)
			: this.#settings.getModelRole(role);
	}

	#modelRoleSettings(): Pick<Settings, "getModelRole"> {
		return { getModelRole: role => this.#readModelRole(role) };
	}

	#effectiveRoleValue(role: ModelRoleTarget): ModelSelectorValue | undefined {
		if (this.#activeModelProfile) {
			return role.path === "modelRoles"
				? this.#readModelRole(role.name)
				: this.#taskAgentModelOverrides()[role.name];
		}
		return role.path === "modelRoles"
			? this.#settings.getGlobal("modelRoles")?.[role.name]
			: this.#settings.getGlobal("task.agentModelOverrides")?.[role.name];
	}

	#isProjectShadowedDefaultRole(role: ModelRoleTarget): boolean {
		if (role.path !== "modelRoles" || role.name !== "default") return false;
		if (this.#isProfileOwnedRole(role)) return false;
		if (!this.#settings.hasProjectModelRole("default")) return false;
		if (this.#activeModelProfile) {
			if ((this.#configuredDefaultChain?.length ?? 0) > 0) return true;
			return normalizeModelSelectorValue(this.#readModelRole("default")).length > 0;
		}
		return true;
	}

	#blockProjectShadowedDefaultEdit(role: ModelRoleTarget): boolean {
		if (!this.#isProjectShadowedDefaultRole(role)) return false;
		this.#roleNotice = "Project default is read-only in /model";
		if (this.#getActiveTabId() !== ROLES_TAB) this.#updateList();
		this.#requestRender();
		return true;
	}

	#savedDefaultChain(): readonly string[] | undefined {
		if (this.#defaultRoleView) {
			return this.#defaultRoleView.savedChain.length > 0 ? this.#defaultRoleView.savedChain : undefined;
		}
		const chain = this.#activeModelProfile ? this.#configuredDefaultChain : this.#sessionDefaultChain;
		return chain?.length ? chain : undefined;
	}

	#currentDefaultRoleView(): DefaultModelRoleView {
		if (this.#defaultRoleView) return this.#defaultRoleView;
		return resolveDefaultModelRoleView({
			savedChain: this.#savedDefaultChain(),
			settings: this.#settings,
			modelRegistry: this.#modelRegistry,
			credentialSessionId: this.#authSessionId,
			activeModelProfile: this.#activeModelProfile,
			liveModel: this.#currentModel,
			liveThinkingLevel: this.#currentThinkingLevel,
		});
	}

	/**
	 * Re-resolve the stored default-role view against the current model catalog.
	 * The view is a resolution snapshot too: a catalog change can make a saved
	 * default model available or unavailable, and keeping the old snapshot would
	 * leave the DEFAULT row stale while other role bindings refresh.
	 */
	#refreshDefaultRoleView(): void {
		const view = this.#defaultRoleView;
		if (!view) return;
		this.#defaultRoleView = resolveDefaultModelRoleView({
			savedChain: view.savedChain,
			savedCleared: view.relation === "cleared",
			settings: this.#settings,
			modelRegistry: this.#modelRegistry,
			credentialSessionId: this.#authSessionId,
			activeModelProfile: this.#activeModelProfile,
			liveModel: this.#currentModel,
			liveThinkingLevel: this.#currentThinkingLevel,
			fallbackActive: view.relation === "fallback",
		});
	}

	#effectiveRoleChain(role: ModelRoleTarget): string[] {
		if (role.path === "modelRoles" && role.name === "default") {
			const saved = this.#savedDefaultChain();
			if (saved) return [...saved];
		}
		return normalizeModelSelectorValue(this.#effectiveRoleValue(role));
	}

	#globalRoleChain(role: ModelRoleTarget): string[] {
		return normalizeModelSelectorValue(
			role.path === "modelRoles"
				? this.#settings.getGlobal("modelRoles")?.[role.name]
				: this.#settings.getGlobal("task.agentModelOverrides")?.[role.name],
		);
	}

	#activeProfileBindings() {
		const activeProfile = this.#activeModelProfile
			? this.#modelRegistry.getModelProfile(this.#activeModelProfile)
			: undefined;
		return activeProfile ? resolveProfileBindings(activeProfile) : undefined;
	}

	#isProfileOwnedRole(role: ModelRoleTarget): boolean {
		const bindings = this.#activeProfileBindings();
		if (!bindings) return false;
		return role.name === "default"
			? bindings.defaultSelector !== undefined
			: role.path === "modelRoles"
				? Object.hasOwn(bindings.modelRoles, role.name)
				: Object.hasOwn(bindings.agentModelOverrides, role.name);
	}

	#selectedRoleTarget(): ModelRoleTarget | undefined {
		const key = this.#roleSelectionKey;
		const modelIdentity = modelRoleSelectionIdentity(key);
		for (const role of this.#roleDescriptors()) {
			if (modelIdentity === roleSelectionIdentity(role) || key === addRetrySelectionKey(role)) return role;
		}
		return undefined;
	}

	#roleBrowserRows(): ModelRoleBrowserRow[] {
		const rows: ModelRoleBrowserRow[] = [];
		const selectedRole = this.#selectedRoleTarget();
		for (const role of this.#roleDescriptors()) {
			const count = Math.max(1, this.#effectiveRoleChain(role).length);
			for (let index = 0; index < count; index++) rows.push({ kind: "model", role, index });
			if (selectedRole && selectedRole.path === role.path && selectedRole.name === role.name) {
				rows.push({ kind: "addRetry", role });
			}
		}
		rows.push({ kind: "newRole" });
		rows.push({ kind: "compaction" });
		return rows;
	}

	#normalizeRoleSelection(rows: readonly ModelRoleBrowserRow[]): number {
		let index = rows.findIndex(row => roleBrowserRowKey(row) === this.#roleSelectionKey);
		if (index >= 0) return index;
		const selectedRole = this.#selectedRoleTarget();
		if (selectedRole) {
			index = rows.findIndex(
				row => row.kind === "model" && row.role.path === selectedRole.path && row.role.name === selectedRole.name,
			);
			if (index >= 0) {
				this.#roleSelectionKey = roleBrowserRowKey(rows[index]!);
				return index;
			}
		}
		index = rows.findIndex(row => row.kind === "model");
		if (index < 0) index = 0;
		const fallback = rows[index];
		if (fallback) this.#roleSelectionKey = roleBrowserRowKey(fallback);
		return index;
	}

	#roleAvailableModels(role: ModelRoleTarget): Model[] {
		const models =
			this.#scopedModels.length > 0
				? this.#scopedModels.map(scoped => scoped.model)
				: this.#modelRegistry.getAvailable(this.#authSessionId);
		return models.filter(model =>
			role.name === "image" ? isImageRoleCapableModel(model) : !model.output || model.output.includes("text"),
		);
	}

	#focusRoleSelection(key: string): void {
		this.#roleSelectionKey = key;
		this.#pendingRoleClear = undefined;
	}

	#cancelPendingRoleClear(): void {
		const pending = this.#pendingRoleClear;
		if (!pending) return;
		this.#pendingRoleClear = undefined;
		if (this.#roleNotice === pending.notice) this.#roleNotice = "";
	}

	#loadRoleModels(): RoleAssignments {
		this.#refreshDefaultRoleView();
		const roles: RoleAssignments = {};
		const allModels = this.#modelRegistry.getAll(this.#authSessionId);
		const matchPreferences = { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() };
		const agentModelOverrides = this.#taskAgentModelOverrides();
		const savedDefault = this.#savedDefaultChain();
		const activeProfile = this.#activeModelProfile
			? this.#modelRegistry.getModelProfile(this.#activeModelProfile)
			: undefined;
		const activeProfileBindings = activeProfile ? resolveProfileBindings(activeProfile) : undefined;
		for (const roleTarget of this.#roleDescriptors()) {
			const role = roleTarget.name;
			const roleValue =
				roleTarget.path === "modelRoles" && role === "default"
					? (savedDefault?.[0] ?? this.#effectiveRoleValue(roleTarget))
					: roleTarget.path === "modelRoles"
						? this.#readModelRole(role)
						: agentModelOverrides[role];
			if (!roleValue) continue;
			const profileOwnsRole =
				role === "default"
					? activeProfileBindings?.defaultSelector !== undefined
					: roleTarget.path === "modelRoles"
						? Object.hasOwn(activeProfileBindings?.modelRoles ?? {}, role)
						: Object.hasOwn(activeProfileBindings?.agentModelOverrides ?? {}, role);

			const resolved = resolveModelRoleValue(roleValue, allModels, {
				settings: this.#modelRoleSettings(),
				matchPreferences,
				modelRegistry: this.#modelRegistry,
				aliasIntent: profileOwnsRole ? "preset-equivalent" : undefined,
				credentialSessionId: this.#authSessionId,
			});
			if (resolved.model) {
				roles[role] = {
					model: resolved.model,
					thinkingLevel:
						resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined
							? resolved.thinkingLevel
							: ThinkingLevel.Inherit,
				};
			}
		}
		// Current can be a temporary model. Never replace the saved chain that row actions edit.
		if (
			!savedDefault &&
			this.#currentModel &&
			(this.#activeModelProfile || this.#configuredDefaultChain?.length || this.#isActiveDefaultFallback())
		) {
			roles.default = {
				model: this.#currentModel,
				thinkingLevel: this.#currentThinkingLevel ?? ThinkingLevel.Inherit,
			};
		}
		return roles;
	}

	/**
	 * Re-resolve every role binding against the CURRENT model catalog. Role bindings
	 * are resolved snapshots, so any catalog change (initial async load, provider
	 * refresh) must rebuild them or badges, ranking, and the assignment menu keep
	 * reporting models that the catalog has since gained or lost.
	 */
	#rebuildRoleModels(): void {
		this.#roles = this.#loadRoleModels();
	}

	refreshRoleAssignments(
		options: {
			currentModel?: Model;
			currentThinkingLevel?: ThinkingLevel;
			activeModelProfile?: string;
			configuredDefaultChain?: readonly string[];
			sessionDefaultChain?: readonly string[];
			defaultRoleView?: DefaultModelRoleView;
			getAgentModelOverrides?: () => Readonly<Record<string, ModelSelectorValue>> | undefined;
			getModelRole?: (role: string) => ModelSelectorValue | undefined;
		} = {},
	): void {
		if ("currentModel" in options) this.#currentModel = options.currentModel;
		if ("currentThinkingLevel" in options) this.#currentThinkingLevel = options.currentThinkingLevel;
		if ("activeModelProfile" in options) this.#activeModelProfile = options.activeModelProfile;
		if ("configuredDefaultChain" in options) this.#configuredDefaultChain = options.configuredDefaultChain;
		if ("sessionDefaultChain" in options) this.#sessionDefaultChain = options.sessionDefaultChain;
		if ("defaultRoleView" in options) this.#defaultRoleView = options.defaultRoleView;
		if ("getAgentModelOverrides" in options) this.#getAgentModelOverridesProvider = options.getAgentModelOverrides;
		if ("getModelRole" in options) this.#getEffectiveModelRoleProvider = options.getModelRole;
		this.#refreshCatalogView();
	}

	#resolveProviderAuthState(providerId: string): ProviderAuthState {
		const health = getProviderAuthHealth(this.#modelRegistry.authStorage, providerId);
		if (health) return health;
		return this.#modelRegistry.hasConfiguredProviderAuth(providerId) ? "configured" : "none";
	}

	#buildSortContext(): {
		mruIndex: ReadonlyMap<string, number>;
		providerAuthStateById: Map<string, ProviderAuthState>;
	} {
		const mruOrder = this.#settings.getStorage()?.getModelUsageOrder() ?? [];
		const mruIndex = new Map(mruOrder.map((key, i) => [key, i]));
		const providerAuthStateById = new Map<string, ProviderAuthState>();
		return { mruIndex, providerAuthStateById };
	}

	#sortModels(models: ModelItem[], roles: RoleAssignments = this.#roles): void {
		const { mruIndex, providerAuthStateById } = this.#buildSortContext();
		for (const item of models) {
			if (!providerAuthStateById.has(item.provider)) {
				providerAuthStateById.set(item.provider, this.#resolveProviderAuthState(item.provider));
			}
		}
		models.sort((a, b) => compareModelItemsForRanking(a, b, { roles, mruIndex, providerAuthStateById }));
	}

	#sortCanonicalModels(models: CanonicalModelItem[], roles: RoleAssignments = this.#roles): void {
		const { mruIndex, providerAuthStateById } = this.#buildSortContext();
		for (const item of models) {
			if (!providerAuthStateById.has(item.model.provider)) {
				providerAuthStateById.set(item.model.provider, this.#resolveProviderAuthState(item.model.provider));
			}
		}
		models.sort((a, b) => compareCanonicalModelItemsForRanking(a, b, { roles, mruIndex, providerAuthStateById }));
	}

	#buildScopedModelItems(): ModelItem[] {
		return this.#scopedModels.map(scoped => ({
			kind: "provider",
			provider: scoped.model.provider,
			id: scoped.model.id,
			model: scoped.model,
			selector: `${scoped.model.provider}/${scoped.model.id}`,
			thinkingLevel: scoped.thinkingLevel,
			explicitThinkingLevel: scoped.explicitThinkingLevel,
		}));
	}

	#buildAvailableModelItems(): ModelItem[] {
		return this.#modelRegistry.getAvailable(this.#authSessionId).map((model: Model) => ({
			kind: "provider",
			provider: model.provider,
			id: model.id,
			model,
			selector: `${model.provider}/${model.id}`,
		}));
	}
	async #loadModels(
		options: { refreshRegistry?: boolean; throwOnCatalogError?: boolean; commit?: boolean } = {},
	): Promise<MaterializedCatalog | undefined> {
		let models: ModelItem[];

		// Use scoped models if provided via --models flag
		if (this.#scopedModels.length > 0) {
			models = this.#buildScopedModelItems();
		} else {
			// Reload config and cached discovery state without blocking on live provider refresh
			if (options.refreshRegistry !== false) {
				await this.#modelRegistry.refresh("offline", this.#authSessionId);
			}

			// Check for models.json errors
			const loadError = this.#modelRegistry.getError();
			if (loadError) {
				this.#errorMessage = loadError;
			} else {
				this.#errorMessage = undefined;
			}

			// Load available models (built-in models still work even if models.json failed)
			try {
				models = this.#buildAvailableModelItems();
			} catch (error) {
				if (options.throwOnCatalogError) throw error;
				this.#allModels = [];
				this.#filteredModels = [];
				this.#canonicalModels = [];
				this.#filteredCanonicalModels = [];
				this.#errorMessage = error instanceof Error ? error.message : String(error);
				this.#rebuildRoleModels();
				return;
			}
		}

		const catalog = this.#materializeModels(models);
		if (options.commit !== false) this.#commitMaterializedCatalog(catalog);
		return catalog;
	}

	#materializeModels(models: ModelItem[]): MaterializedCatalog {
		const candidateModels = models.map(item => item.model);
		const canonicalSelections = this.#modelRegistry.getCanonicalModelSelections({
			availableOnly: this.#scopedModels.length === 0,
			candidates: candidateModels,
			credentialSessionId: this.#authSessionId,
		});
		const scopedThinkingBySelector = new Map(models.map(item => [item.selector, item.thinkingLevel]));
		const canonicalModels = canonicalSelections
			.map((selection): CanonicalModelItem | undefined => {
				const record = selection.record;
				const selectedModel = selection.model;
				if (!selectedModel) return undefined;
				const selectedSelector = `${selectedModel.provider}/${selectedModel.id}`;
				const searchText = [
					record.id,
					record.name,
					selectedModel.provider,
					selectedModel.id,
					selectedModel.name,
					...record.variants.flatMap(variant => [variant.selector, variant.model.name]),
				].join(" ");
				const item: CanonicalModelItem = {
					kind: "canonical",
					id: record.id,
					model: selectedModel,
					selector: record.id,
					variantCount: record.variants.length,
					searchText,
					normalizedSearchText: normalizeSearchText(searchText),
					compactSearchText: compactSearchText(searchText),
				};
				const scopedThinkingLevel = scopedThinkingBySelector.get(selectedSelector);
				if (scopedThinkingLevel !== undefined) {
					item.thinkingLevel = scopedThinkingLevel;
				}
				const scopedModel = models.find(model => `${model.model.provider}/${model.model.id}` === selectedSelector);
				if (scopedModel?.explicitThinkingLevel !== undefined) {
					item.explicitThinkingLevel = scopedModel.explicitThinkingLevel;
				}
				return item;
			})
			.filter((item): item is CanonicalModelItem => item !== undefined);
		const roles = this.#loadRoleModels();

		this.#sortModels(models, roles);
		this.#sortCanonicalModels(canonicalModels, roles);
		return { models, canonicalModels, roles };
	}

	#commitMaterializedCatalog(catalog: MaterializedCatalog): void {
		this.#roles = catalog.roles;
		this.#allModels = catalog.models;
		this.#filteredModels = catalog.models;
		this.#canonicalModels = catalog.canonicalModels;
		this.#filteredCanonicalModels = catalog.canonicalModels;
		this.#selectedIndex = Math.min(this.#selectedIndex, Math.max(0, catalog.models.length - 1));
	}

	#captureViewSnapshot(): ModelSelectorViewSnapshot {
		return {
			roles: this.#roles,
			allModels: this.#allModels,
			filteredModels: this.#filteredModels,
			canonicalModels: this.#canonicalModels,
			filteredCanonicalModels: this.#filteredCanonicalModels,
			selectedIndex: this.#selectedIndex,
			providers: this.#providers,
			activeTabIndex: this.#activeTabIndex,
			tabBar: this.#tabBar,
		};
	}

	#restoreViewSnapshot(snapshot: ModelSelectorViewSnapshot): void {
		this.#roles = snapshot.roles;
		this.#allModels = snapshot.allModels;
		this.#filteredModels = snapshot.filteredModels;
		this.#canonicalModels = snapshot.canonicalModels;
		this.#filteredCanonicalModels = snapshot.filteredCanonicalModels;
		this.#selectedIndex = snapshot.selectedIndex;
		this.#providers = snapshot.providers;
		this.#activeTabIndex = snapshot.activeTabIndex;
		this.#tabBar = snapshot.tabBar;
	}

	#replaceCatalog(catalog: MaterializedCatalog): void {
		this.#cancelPendingRoleClear();
		const selected = this.#getSelectedItem();
		this.#buildProviderTabs(catalog.models);
		this.#commitMaterializedCatalog(catalog);
		this.#updateTabBar();
		this.#filterModels(this.#searchInput.getValue(), selected);
	}

	#refreshSelectedProviderInBackground(): void {
		void this.#refreshSelectedProvider().catch(error => {
			this.#errorMessage = error instanceof Error ? error.message : String(error);
			this.#updateList();
			this.#requestRender();
		});
	}

	#refreshCatalogView(): boolean {
		this.#cancelPendingRoleClear();
		const previousView = this.#captureViewSnapshot();
		try {
			const models =
				this.#scopedModels.length > 0 ? this.#buildScopedModelItems() : this.#buildAvailableModelItems();
			const catalog = this.#materializeModels(models);
			this.#replaceCatalog(catalog);
			return true;
		} catch (error) {
			this.#errorMessage = error instanceof Error ? error.message : String(error);
			this.#restoreViewSnapshot(previousView);
			try {
				this.#updateTabBar();
				this.#applyTabFilter();
			} catch {
				// Keep the last-good component state even if the terminal view cannot be rebuilt.
			}
			return false;
		}
	}

	#providerTabLabel(providerId: string): string {
		const displayName = this.#modelRegistry.getProviderDisplayName?.(providerId);
		return sanitizeDisplayLine(displayName ?? formatProviderTabLabel(providerId));
	}

	#providerRowPrefix(providerId: string): string {
		const displayName = this.#modelRegistry.getProviderDisplayName?.(providerId);
		return sanitizeDisplayLine(displayName ?? providerId);
	}

	#buildProviderTabs(models: readonly ModelItem[] = this.#allModels): void {
		const activeTabId = this.#getActiveTab().id;
		const providerSet = new Set<string>();
		for (const item of models) {
			providerSet.add(item.provider);
		}
		const available = this.#rolesFirst ? this.#availableProviderIds(providerSet) : new Set<string>();
		for (const provider of this.#modelRegistry.getDiscoverableProviders()) {
			providerSet.add(provider);
		}
		const providerAuthStateById = new Map<string, ProviderAuthState>();
		for (const provider of providerSet) {
			providerAuthStateById.set(provider, this.#resolveProviderAuthState(provider));
		}
		const providerLabels = new Map(Array.from(providerSet, provider => [provider, this.#providerTabLabel(provider)]));
		const sortedProviderIds = Array.from(providerSet).sort(
			(left, right) =>
				Number(available.has(right)) - Number(available.has(left)) ||
				compareRankedProviders(
					{
						id: left,
						label: providerLabels.get(left) ?? formatProviderTabLabel(left),
						authState: providerAuthStateById.get(left) ?? "none",
					},
					{
						id: right,
						label: providerLabels.get(right) ?? formatProviderTabLabel(right),
						authState: providerAuthStateById.get(right) ?? "none",
					},
				),
		);
		this.#providers = [
			...STATIC_PROVIDER_TABS,
			...sortedProviderIds.map(provider => createProviderTab(provider, providerLabels.get(provider))),
		];
		if (!this.#temporaryOnly) {
			this.#providers[0] = { id: ALL_TAB, label: "All models" };
			this.#providers.unshift({ id: ROLES_TAB, label: "Roles" });
			if (this.#rolesFirst) this.#providers.splice(2, 0, { id: RECENT_TAB, label: "Recent" });
			else this.#providers.push({ id: RECENT_TAB, label: "Recent" });
		}
		const activeIndex = this.#providers.findIndex(tab => tab.id === activeTabId);
		this.#activeTabIndex =
			activeIndex >= 0 ? activeIndex : Math.min(this.#activeTabIndex, this.#providers.length - 1);
	}

	async #refreshSelectedProvider(): Promise<void> {
		const providerId = this.#getActiveProviderId();
		if (this.#scopedModels.length > 0 || !providerId) {
			return;
		}

		let refreshError: unknown;
		try {
			// Cache-aware: a fresh discovery cache answers instantly instead of
			// forcing a provider round-trip (hundreds of ms on remote gateways)
			// on every provider-tab visit. Stale/missing cache still fetches.
			await this.#modelRegistry.refreshProvider(providerId, "online-if-uncached", this.#authSessionId);
		} catch (error) {
			refreshError = error;
		}

		let catalog: MaterializedCatalog | undefined;
		try {
			catalog = await this.#loadModels({
				refreshRegistry: refreshError === undefined,
				throwOnCatalogError: true,
				commit: false,
			});
		} catch (catalogError) {
			if (refreshError !== undefined) {
				const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
				const recoveryMessage = catalogError instanceof Error ? catalogError.message : String(catalogError);
				throw new Error(`${refreshMessage}; catalog recovery failed: ${recoveryMessage}`, {
					cause: refreshError,
				});
			}
			throw catalogError;
		}
		if (!catalog) throw new Error("Model catalog could not be materialized.");

		const previousView = this.#captureViewSnapshot();
		try {
			this.#replaceCatalog(catalog);
			this.#requestRender();
		} catch (presentationError) {
			const finalError =
				refreshError !== undefined
					? new Error(
							`${refreshError instanceof Error ? refreshError.message : String(refreshError)}; catalog presentation failed: ${presentationError instanceof Error ? presentationError.message : String(presentationError)}`,
							{ cause: refreshError },
						)
					: presentationError;
			this.#restoreViewSnapshot(previousView);
			try {
				this.#updateTabBar();
				this.#applyTabFilter();
			} catch {
				// Preserve the original presentation failure and the last-good component state.
			}
			throw finalError;
		}
		if (refreshError !== undefined) throw refreshError;
	}

	#isScopedGlobalSearchTab(): boolean {
		const tab = this.#getActiveTab();
		return tab.id === RECENT_TAB || tab.providerId !== undefined;
	}

	#syncTabBarActiveIndex(index: number): void {
		if (this.#tabBar && this.#tabBar.getActiveIndex() !== index) {
			this.#suppressTabBarChange = true;
			this.#tabBar.setActiveIndex(index);
			this.#suppressTabBarChange = false;
		}
	}

	#activateTabIndex(index: number, options: { preserveSearchOrigin?: boolean } = {}): void {
		if (this.#providers.length === 0) return;
		const nextIndex = Math.max(0, Math.min(index, this.#providers.length - 1));
		if (!options.preserveSearchOrigin) {
			this.#searchScopeOriginTabId = undefined;
			this.#cancelPendingRoleClear();
		}
		this.#rememberModelSelection();
		this.#pickerEffort = undefined;
		this.#activeTabIndex = nextIndex;
		this.#syncTabBarActiveIndex(nextIndex);
		if (this.#getActiveTabId() === ROLES_TAB && (this.#assigningRole || this.#roleEditRequest)) {
			this.#returnToRoles();
			return;
		}
		this.#selectedIndex = 0;
		this.#filterModels(this.#searchInput.getValue(), this.#selectionByTab.get(this.#getActiveTabId()));
		this.#refreshSelectedProviderInBackground();
	}

	#beginScopedGlobalSearch(originTabId: string): void {
		const allIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
		if (allIndex < 0) return;
		this.#searchScopeOriginTabId = originTabId;
		this.#rememberModelSelection();
		this.#pickerEffort = undefined;
		this.#activeTabIndex = allIndex;
		this.#syncTabBarActiveIndex(allIndex);
		this.#selectedIndex = 0;
		this.#refreshSelectedProviderInBackground();
	}

	#restoreSearchScope(): void {
		const originTabId = this.#searchScopeOriginTabId;
		this.#searchScopeOriginTabId = undefined;
		if (!originTabId) return;
		const originIndex = this.#providers.findIndex(tab => tab.id === originTabId);
		if (originIndex < 0) return;
		this.#rememberModelSelection();
		this.#pickerEffort = undefined;
		this.#activeTabIndex = originIndex;
		this.#syncTabBarActiveIndex(originIndex);
		this.#selectedIndex = 0;
		this.#refreshSelectedProviderInBackground();
	}

	#updateTabBar(): void {
		this.#headerContainer.clear();

		const tabs: Tab[] = this.#providers.map(provider => ({ id: provider.id, label: provider.label }));
		const tabBar = new TabBar("Models", tabs, getTabBarTheme(), this.#activeTabIndex);
		tabBar.onTabChange = (_tab, index) => {
			if (this.#suppressTabBarChange) {
				this.#activeTabIndex = index;
				return;
			}
			this.#activateTabIndex(index);
		};
		this.#tabBar = tabBar;
		this.#headerContainer.addChild({
			invalidate() {},
			render: width => {
				const pickingRole =
					this.#viewMode === "models" && this.#getActiveTabId() === ROLES_TAB
						? undefined
						: (this.#assigningRole ?? this.#roleEditRequest?.role.name);
				const displayedPickingRole = pickingRole ? cleanRoleText(pickingRole) : undefined;
				const title = this.#temporaryOnly ? "Session model" : "Models";
				const presetLabel = this.#getActivePresetLabel();
				const preset = presetLabel ? ` · Preset: ${presetLabel}` : "";
				const categoryLabel = this.#headerCategoryLabel();
				const styledCategoryLabel =
					this.#rolesFirst && !this.#wideBrowser ? theme.bold(theme.fg("accent", categoryLabel)) : categoryLabel;
				if (displayedPickingRole) {
					const target = GJC_MODEL_ASSIGNMENT_TARGET_IDS.find(id => id === pickingRole);
					const badge = target ? roleBadge(target) : makeInvertedBadge(displayedPickingRole, "muted");
					const prefix = theme.fg("accent", "Assign");
					const assignment = `${this.#rolesFirst ? theme.bold(prefix) : prefix}${badge}· `;
					if (!this.#rolesFirst)
						return [
							truncateToWidth(`${assignment}${this.#getActiveTab().label}${theme.fg("dim", preset)}`, width),
						];
					const index = this.#roleEditRequest?.index ?? 0;
					const slot =
						index === 0 ? "primary model" : `${pickingRole === "image" ? "alternative" : "retry"} ${index}`;
					return [
						truncateToWidth(`${assignment}${slot}`, width),
						truncateToWidth(`${styledCategoryLabel}${theme.fg("dim", preset)}`, width),
					];
				}
				return [
					truncateToWidth(
						`${theme.fg("accent", title)} · ${styledCategoryLabel}${theme.fg("dim", preset)}`,
						width,
					),
				];
			},
		});
	}

	#browserFrameHeight(): number {
		const rows = this.#tui.terminal?.rows || 26;
		return Math.max(6, Math.min(22, rows - 4));
	}

	#padPaneLines(lines: string[], height: number, width: number, footer: string[] = []): string[] {
		const padded = lines.slice(0, height).map(line => truncateToWidth(line, width));
		const visibleFooter = footer.slice(0, height - padded.length);
		while (padded.length + visibleFooter.length < height) padded.push("");
		return padded.concat(visibleFooter.map(line => truncateToWidth(line, width)));
	}

	#renderBrowser(width: number): string[] {
		if (!this.#rolesFirst) return this.#renderLegacyBrowser(width);
		return this.#renderRolesFirstBrowser(width);
	}

	#renderLegacyBrowser(width: number): string[] {
		this.#wideBrowser = false;
		this.#browseFocused = false;
		this.#browserPageSize = MODEL_PAGE_SIZE;
		const rail = !this.#temporaryOnly && width >= 90 ? 21 : 0;
		const bodyWidth = width - rail;
		const border = new DynamicBorder().render(width);
		const roles = this.#getActiveTabId() === ROLES_TAB;
		const body = [
			...this.#headerContainer.render(bodyWidth),
			...(roles
				? this.#renderRoles(bodyWidth)
				: [...this.#searchInput.render(bodyWidth), ...this.#listContainer.render(bodyWidth)]),
		];
		if (this.#scopedModels.length)
			body.push(theme.fg("warning", truncateToWidth("Showing models from --models scope", bodyWidth)));
		if (!roles && !this.#pendingActionItem && !this.#pendingThinkingChoice) {
			const hint = this.#temporaryOnly ? "Enter switch · Alt+←/→ effort" : "Enter assign";
			const picking = this.#assigningRole || this.#roleEditRequest;
			const extra = this.#temporaryOnly ? "" : " · Ctrl+V image · Ctrl+R reasoning · Ctrl+P pin";
			for (const line of this.#wrapHintText(
				`${hint} · Esc ${picking ? "back" : "cancel"} · ↑↓ move · Tab next category · PgUp/PgDn page · @role filter${extra}`,
				bodyWidth,
			)) {
				body.push(theme.fg("dim", line));
			}
		}
		if (rail) {
			const count = Math.max(6, body.length - 1);
			const start = Math.max(
				0,
				Math.min(this.#activeTabIndex - Math.floor(count / 2), this.#providers.length - count),
			);
			const labels = [
				theme.fg("muted", "Scopes"),
				...this.#providers
					.slice(start, start + count)
					.map((tab, i) =>
						i + start === this.#activeTabIndex
							? theme.fg("accent", `${modelCursor()} ${tab.label}`)
							: theme.fg("dim", `  ${tab.label}`),
					),
			];
			for (let i = 0; i < Math.max(labels.length, body.length); i++) {
				const label = truncateToWidth(labels[i] ?? "", rail - 3);
				body[i] = `${label}${" ".repeat(rail - 2 - visibleWidth(label))}${theme.fg("dim", "│ ")}${body[i] ?? ""}`;
			}
		}
		return [...border, ...body, ...border];
	}

	#renderRolesFirstBrowser(width: number): string[] {
		this.#browserMeasured = true;
		const totalHeight = this.#browserFrameHeight();
		const bodyHeight = totalHeight - 2;
		const wide = width >= 90;
		this.#wideBrowser = wide;
		if (!wide) this.#browseFocused = false;
		const rail = wide ? 21 : 0;
		const bodyWidth = Math.max(1, width - rail);
		const border = new DynamicBorder().render(width);
		const scopeLines = this.#scopedModels.length
			? [theme.fg("warning", truncateToWidth("Showing models from --models scope", bodyWidth))]
			: [];
		const browseHintLines = this.#browseFocused
			? this.#wrapHintText("↑↓ preview · →/Enter open · Tab/Shift+Tab next/prev · F2 presets · Esc back", bodyWidth)
			: [];
		let body: string[];

		if (this.#viewMode === "presets") {
			const headerLines = wide
				? []
				: this.#headerContainer.render(bodyWidth).map(line => truncateToWidth(line, bodyWidth));
			if (!wide && headerLines.length === 0) headerLines.push("");
			const frameFooter = [...scopeLines, ...browseHintLines];
			const paneHeight = Math.max(0, bodyHeight - frameFooter.length - headerLines.length);
			const paneLines = this.#renderPresetPane(bodyWidth, paneHeight);
			body = [...headerLines, ...scopeLines, ...paneLines, ...browseHintLines];
		} else {
			const headerLines = this.#headerContainer.render(bodyWidth).map(line => truncateToWidth(line, bodyWidth));
			if (headerLines.length === 0) headerLines.push("");

			if (this.#getActiveTabId() === ROLES_TAB) {
				const rolesHeight = Math.max(
					1,
					bodyHeight - headerLines.length - scopeLines.length - browseHintLines.length,
				);
				const rolesLines = this.#renderRolesBounded(bodyWidth, rolesHeight);
				body = [...headerLines, ...scopeLines, ...rolesLines, ...browseHintLines];
			} else {
				const searchFocused = !this.#browseFocused && !this.#pendingActionItem && !this.#pendingThinkingChoice;
				const searchLines = this.#renderSearchLine(bodyWidth, searchFocused);
				const hints = this.#browseFocused
					? browseHintLines
					: this.#pendingActionItem || this.#pendingThinkingChoice
						? this.#wrapHintText("↑↓ move · Enter select · Esc back", bodyWidth)
						: this.#renderModelHintLines(bodyWidth);
				const minRows = this.#pinnedCompare && !this.#pendingActionItem && !this.#pendingThinkingChoice ? 2 : 1;
				const footerBudget = Math.max(0, bodyHeight - headerLines.length - searchLines.length - minRows);
				const footerLines =
					hints.length + scopeLines.length <= footerBudget
						? [...scopeLines, ...hints]
						: hints.slice(0, footerBudget);
				const contentHeight = Math.max(
					1,
					bodyHeight - headerLines.length - searchLines.length - footerLines.length,
				);
				const listLines = this.#renderModelListBounded(bodyWidth, contentHeight);
				body = [
					...headerLines,
					...searchLines,
					...this.#padPaneLines(listLines, contentHeight, bodyWidth),
					...footerLines,
				];
			}
		}

		const bodyLines = this.#padPaneLines(body, bodyHeight, bodyWidth);
		if (rail > 0) {
			const railLines = this.#renderBrowseRail(bodyHeight);
			for (let i = 0; i < bodyHeight; i++) {
				const railLine = truncateToWidth(railLines[i] ?? "", rail - 2);
				const separator = `${railLine}${" ".repeat(Math.max(0, rail - 2 - visibleWidth(railLine)))}${theme.fg("dim", "│ ")}`;
				bodyLines[i] = `${separator}${truncateToWidth(bodyLines[i] ?? "", bodyWidth)}`;
			}
		}
		return [...border, ...bodyLines, ...border];
	}

	#renderSearchLine(width: number, active: boolean): string[] {
		if (active) return this.#searchInput.render(width).map(line => truncateToWidth(line, width));
		const value = sanitizeDisplayLine(this.#searchInput.getValue()).replace(/\s+/g, " ");
		return [truncateToWidth(`${theme.fg("dim", "> ")}${value}`, width)];
	}

	#renderModelHintLines(width: number): string[] {
		const picking = this.#assigningRole || this.#roleEditRequest;
		const tokens = [
			...(this.#wideBrowser ? ["← Browse"] : ["←/→ category"]),
			"Tab/Shift+Tab next/prev",
			"↑↓ move",
			"Enter assign",
			`Esc ${picking ? "back" : "cancel"}`,
			"PgUp/PgDn page",
			"F2 presets",
			"@role filter",
			"Ctrl+V image",
			"Ctrl+R reasoning",
			"Ctrl+P pin",
		];
		return this.#wrapHintText(tokens.join(" · "), width);
	}

	#renderBrowseRail(height: number): string[] {
		const items = this.#browseItems();
		const activeIndex = this.#browseIndex(items);
		const categories = items
			.map((item, index) => ({ item, index }))
			.filter(({ item }) => !(typeof item.tab === "number" && this.#providers[item.tab]?.providerId));
		const providers = items
			.map((item, index) => ({ item, index }))
			.filter(({ item }) => typeof item.tab === "number" && Boolean(this.#providers[item.tab]?.providerId));
		const entries: Array<
			{ kind: "header"; label: string } | { kind: "item"; index: number; label: string; available: boolean }
		> = [
			{ kind: "header", label: "Scopes" },
			...categories.map(({ item, index }) => ({
				kind: "item" as const,
				index,
				label: item.label,
				available: item.available,
			})),
			{ kind: "header", label: "Providers" },
			...providers.map(({ item, index }) => ({
				kind: "item" as const,
				index,
				label: item.label,
				available: item.available,
			})),
		];
		const visibleHeight = Math.max(1, Math.floor(height));
		let start = 0;
		if (entries.length > visibleHeight) {
			const activeEntry = Math.max(
				0,
				entries.findIndex(entry => entry.kind === "item" && entry.index === activeIndex),
			);
			start = Math.max(0, Math.min(activeEntry - Math.floor(visibleHeight / 2), entries.length - visibleHeight));
		}
		const lines: string[] = [];
		const visibleEntries = entries.slice(start, start + visibleHeight);
		this.#railPageSize = Math.max(1, visibleEntries.filter(entry => entry.kind === "item").length);
		for (const entry of visibleEntries) {
			if (entry.kind === "header") {
				lines.push(theme.fg("muted", truncateToWidth(entry.label, 19)));
				continue;
			}
			const active = entry.index === activeIndex;
			const cursor = active && this.#browseFocused ? theme.fg("accent", `${modelCursor()} `) : "  ";
			const labelColor = !entry.available ? "dim" : active ? "accent" : "text";
			const label = theme.fg(labelColor, truncateToWidth(entry.label, 17));
			lines.push(`${cursor}${active ? theme.bold(label) : label}`);
		}
		while (lines.length < visibleHeight) lines.push("");
		return lines;
	}

	#renderModelListBounded(width: number, height: number): string[] {
		if (this.#pendingActionItem || this.#pendingThinkingChoice) {
			// Measure wrapped rows before the selection; a custom cursor can be empty or match a label.
			const lines: string[] = [];
			let selected = 0;
			for (const [index, child] of this.#listContainer.children.entries()) {
				if (index === this.#selectedMenuChild) selected = lines.length;
				lines.push(...child.render(width));
			}
			const start = Math.max(0, Math.min(selected - Math.floor(height / 2), lines.length - height));
			return lines.slice(start, start + height);
		}
		const visible = this.#isCanonicalTab() ? this.#filteredCanonicalModels : this.#filteredModels;
		const total = visible.length;
		const measure = (pageSize: number): string[] => {
			this.#browserPageSize = pageSize;
			this.#updateList();
			return this.#listContainer.render(width);
		};
		if (total === 0) {
			const lines = measure(Math.max(1, height));
			return lines;
		}
		let pageSize = 1;
		let lines = measure(pageSize);
		const overhead = Math.max(0, lines.length - 1);
		pageSize = Math.max(1, height - overhead);
		if (pageSize !== this.#browserPageSize) lines = measure(pageSize);
		while (lines.length > height && pageSize > 1) {
			pageSize--;
			lines = measure(pageSize);
		}
		// When only the selected row fits, prioritize the comparison over static details.
		if (lines.length > height && this.#pinnedCompare && !this.#errorMessage && height >= 2) {
			const selected = this.#getSelectedItem()?.model;
			if (selected) {
				const summary = (model: Model) =>
					`${model.contextWindow} ctx · ${model.maxTokens} out · $/1M ${model.cost?.input ?? "?"} in / ${model.cost?.output ?? "?"} out`;
				if (height < 4) {
					const compact = (model: Model, title: string) => {
						const name = truncateToWidth(
							sanitizeDisplayLine(modelIdentity(model)),
							Math.max(8, Math.floor(width / 3)),
						);
						return `${title}: ${name} · ${summary(model)}`;
					};
					const cursor = height === 2 && !this.#browseFocused ? theme.fg("accent", `${modelCursor()} `) : "";
					return [
						...(height === 3 ? [lines[0]] : []),
						compact(this.#pinnedCompare, "Pinned"),
						cursor + compact(selected, "Current"),
					];
				}
				return [
					lines[0],
					theme.fg("muted", `Pinned comparison: ${sanitizeDisplayLine(modelIdentity(this.#pinnedCompare))}`),
					`Pinned: ${summary(this.#pinnedCompare)}`,
					`Current: ${summary(selected)}`,
				];
			}
		}
		return lines;
	}

	#renderRolesBounded(width: number, height: number): string[] {
		const paneHeight = Math.max(0, Math.floor(height));
		if (paneHeight === 0) return [];
		const entries = this.#roleBrowserRows();
		const selectedIndex = this.#normalizeRoleSelection(entries);
		const selectedRow = entries[selectedIndex];
		const image =
			(selectedRow?.kind === "model" || selectedRow?.kind === "addRetry") && selectedRow.role.name === "image";
		const cycle = [...(this.#settings.getGlobal("cycleOrder") ?? ["default"])];
		const limit = this.#settings.getGlobal("compaction.thresholdTokens") ?? -1;
		const cycleLine = theme.fg("dim", truncateToWidth(`Cycle: ${cleanRoleText(cycle.join(" > ")) || "none"}`, width));
		const compactionLine = this.#renderCompactionRow(
			`Compaction: ${limit < 0 ? "default" : `${limit} tokens`}`,
			selectedRow?.kind === "compaction" && !this.#browseFocused,
			width,
		);
		const tail: string[] = [cycleLine, compactionLine];
		if (this.#newRoleName !== undefined) {
			return this.#padPaneLines(
				[
					theme.fg("accent", `New role: ${this.#newRoleName}_`),
					...(this.#roleNotice ? [theme.fg("warning", this.#roleNotice)] : []),
				],
				paneHeight,
				width,
				[theme.fg("dim", "Enter pick · Esc cancel")],
			);
		}
		if (this.#roleNotice) tail.push(theme.fg("warning", truncateToWidth(this.#roleNotice, width)));
		if (image) {
			tail.push(
				theme.fg("dim", truncateToWidth("Image: skip unavailable models only; no retry on request failure", width)),
			);
		}
		const hintSections = this.#browseFocused ? { advanced: [], primary: [] } : this.#renderRoleHintLines(width);
		const hintCount = hintSections.advanced.length + hintSections.primary.length;
		const maxHintLines = Math.max(0, paneHeight - 1 - tail.length - 1);
		const preferredHintReserve = Math.min(hintCount, Math.max(0, paneHeight - 1 - tail.length - 3));
		const hintReserve = Math.max(preferredHintReserve, Math.min(hintSections.primary.length, maxHintLines));
		const rowsBudget = Math.max(1, paneHeight - 1 - tail.length - hintReserve);
		const listEntries = entries.filter(
			(row): row is ModelRoleRow | ModelRoleAddRetryRow | ModelRoleNewRow => row.kind !== "compaction",
		);
		const compactionSelected = selectedRow?.kind === "compaction";
		let visibleRows = Math.min(listEntries.length, rowsBudget);
		let indicator = "";
		if (visibleRows < listEntries.length && rowsBudget > 1) {
			visibleRows = rowsBudget - 1;
			indicator = theme.fg("dim", truncateToWidth(`  (${selectedIndex + 1}/${entries.length})`, width));
		}
		this.#browserPageSize = Math.max(1, visibleRows);
		const start = compactionSelected
			? Math.max(0, listEntries.length - visibleRows)
			: Math.max(0, Math.min(selectedIndex - Math.floor(visibleRows / 2), listEntries.length - visibleRows));
		const end = Math.min(listEntries.length, start + visibleRows);
		const lines: string[] = [theme.fg("muted", truncateToWidth("   Role       Model / thinking", width))];
		let selectedLineIndex = -1;
		for (let i = start; i < end; i++) {
			const row = listEntries[i];
			if (!row) continue;
			const selected = i === selectedIndex && !this.#browseFocused;
			if (i === selectedIndex) selectedLineIndex = lines.length;
			lines.push(this.#renderRoleBrowserRow(row, selected, width));
		}
		if (indicator) lines.push(indicator);
		const tailStartIndex = lines.length;
		lines.push(...tail);
		if (compactionSelected) selectedLineIndex = tailStartIndex + 1;
		// When the pane cannot hold the header, the list row and the whole tail,
		// drop lower-priority lines instead of clipping the selected row away.
		if (selectedLineIndex >= paneHeight) {
			const priority = (index: number): number => {
				if (index === selectedLineIndex) return 0;
				if (index === tailStartIndex + 1) return 1;
				if (index === 0) return 2;
				if (index === tailStartIndex) return 3;
				if (index < tailStartIndex) return 4;
				return 5;
			};
			const kept = lines
				.map((line, index) => ({ line, index, rank: priority(index) }))
				.sort((a, b) => a.rank - b.rank || a.index - b.index)
				.slice(0, paneHeight)
				.sort((a, b) => a.index - b.index)
				.map(entry => entry.line);
			return this.#padPaneLines(kept, paneHeight, width);
		}
		// Keep the entire primary keymap visible before any advanced hints; only
		// clip it when the pane cannot even hold the primary keymap with one row.
		const availableHintLines = Math.max(0, paneHeight - lines.length);
		let visibleHintLines: string[];
		if (availableHintLines >= hintSections.primary.length) {
			const advancedBudget = availableHintLines - hintSections.primary.length;
			visibleHintLines = [
				...hintSections.advanced.slice(Math.max(0, hintSections.advanced.length - advancedBudget)),
				...hintSections.primary,
			];
		} else {
			visibleHintLines = hintSections.primary.slice(0, availableHintLines);
		}
		return this.#padPaneLines(lines, paneHeight, width, visibleHintLines);
	}

	#renderRoleBrowserRow(
		row: ModelRoleRow | ModelRoleAddRetryRow | ModelRoleNewRow,
		selected: boolean,
		width: number,
	): string {
		if (row.kind === "model") return this.#renderRoleRow(row, selected, width);
		const gutter = selected ? theme.fg("accent", truncateToWidth(modelCursor(), 2, Ellipsis.Omit, true)) : "  ";
		if (row.kind === "addRetry") {
			const label = row.role.name === "image" ? "+ alternative" : "+ retry model";
			const pad = " ".repeat(12);
			return truncateToWidth(`${gutter}${pad}${theme.fg(selected ? "accent" : "dim", label)}`, width);
		}
		return truncateToWidth(`${gutter}  ${theme.fg(selected ? "accent" : "dim", "+ new role")}`, width);
	}

	#renderCompactionRow(label: string, selected: boolean, width: number): string {
		if (selected)
			return truncateToWidth(`${theme.fg("accent", `${modelCursor()} `)}${theme.fg("accent", label)}`, width);
		return theme.fg("dim", truncateToWidth(label, width));
	}

	#renderRoleRow({ role, index }: ModelRoleRow, selected: boolean, width: number): string {
		const gutter = selected ? theme.fg("accent", truncateToWidth(modelCursor(), 2, Ellipsis.Omit, true)) : "  ";
		const target = GJC_MODEL_ASSIGNMENT_TARGET_IDS.find(id => id === role.name);
		const name = index > 0 ? `  ${role.name === "image" ? "alt" : "retry"} ${index}` : cleanRoleText(role.name);
		const badge = target && index === 0 ? roleBadge(target, true) : truncateToWidth(name, 11);
		const pad = " ".repeat(12 - visibleWidth(badge));
		const color = selected ? "accent" : "text";
		const binding =
			index === 0
				? this.#formatRoleBindingFor(role, width, color)
				: this.#formatRoleChainEntry(role, index, width, color);
		const label =
			index > 0
				? binding
				: binding === "unset"
					? "Unassigned"
					: /^inherits default(?: \([^)]+\))?$/.test(binding)
						? `Auto · ${binding}`
						: binding;
		return truncateToWidth(`${gutter}${badge}${pad}${label}`, width);
	}

	#renderRoleHintLines(width: number): { advanced: string[]; primary: string[] } {
		const advanced = [
			...(this.#wideBrowser ? ["← Browse"] : ["←/→ category"]),
			"Tab/Shift+Tab next/prev",
			"Alt+←/→ thinking/limit",
			"Shift+↑↓ reorder",
			"Space cycle",
			"Backspace clear",
		];
		const primary = ["Enter pick", "F2 presets", "Esc cancel", "↑↓ move", "Type to search all"];
		return {
			advanced: this.#wrapHintText(advanced.join(" · "), width),
			primary: this.#wrapHintText(primary.join(" · "), width),
		};
	}

	#wrapHintText(text: string, width: number): string[] {
		if (width <= 0) return [];
		const tokens = text
			.split(" · ")
			.map(token => token.trim())
			.filter(Boolean);
		const lines: string[] = [];
		let line = "";
		for (const token of tokens) {
			const candidate = line ? `${line} · ${token}` : token;
			if (line && visibleWidth(candidate) > width) {
				lines.push(theme.fg("dim", truncateToWidth(line, width)));
				line = token;
			} else {
				line = candidate;
			}
		}
		if (line) lines.push(theme.fg("dim", truncateToWidth(line, width)));
		return lines;
	}

	#renderRoles(width: number): string[] {
		const entries = this.#roleBrowserRows();
		const selectedIndex = this.#normalizeRoleSelection(entries);
		const selectedRow = entries[selectedIndex];
		const listEntries = entries.filter(
			(row): row is ModelRoleRow | ModelRoleAddRetryRow | ModelRoleNewRow => row.kind !== "compaction",
		);
		const compactionSelected = selectedRow?.kind === "compaction";
		const maxVisible = 12;
		const start = compactionSelected
			? Math.max(0, listEntries.length - maxVisible)
			: Math.max(0, Math.min(selectedIndex - Math.floor(maxVisible / 2), listEntries.length - maxVisible));
		const end = Math.min(listEntries.length, start + maxVisible);
		const lines: string[] = [theme.fg("muted", truncateToWidth("   Role       Model / thinking", width))];
		for (let i = start; i < end; i++) {
			const row = listEntries[i];
			if (!row) continue;
			lines.push(this.#renderRoleBrowserRow(row, i === selectedIndex, width));
		}
		if (listEntries.length > maxVisible) {
			lines.push(theme.fg("dim", truncateToWidth(`  (${selectedIndex + 1}/${entries.length})`, width)));
		}
		const cycle = [...(this.#settings.getGlobal("cycleOrder") ?? ["default"])];
		const limit = this.#settings.getGlobal("compaction.thresholdTokens") ?? -1;
		lines.push(
			theme.fg("dim", truncateToWidth(`Cycle: ${cleanRoleText(cycle.join(" > ")) || "none"}`, width)),
			this.#renderCompactionRow(
				`Compaction: ${limit < 0 ? "default" : `${limit} tokens`}`,
				compactionSelected,
				width,
			),
		);
		if (this.#newRoleName !== undefined) {
			lines.push(
				theme.fg("accent", truncateToWidth(`New role: ${this.#newRoleName}_`, width)),
				theme.fg("dim", truncateToWidth("Enter pick · Esc cancel", width)),
			);
		}
		if (this.#roleNotice) {
			lines.push(theme.fg("warning", truncateToWidth(this.#roleNotice, width)));
		}
		const image =
			(selectedRow?.kind === "model" || selectedRow?.kind === "addRetry") && selectedRow.role.name === "image";
		if (image) {
			lines.push(
				theme.fg("dim", truncateToWidth("Image: skip unavailable models only; no retry on request failure", width)),
			);
		}
		if (this.#newRoleName === undefined) {
			const hints = [
				"Enter pick",
				"Alt+←/→ thinking/limit",
				"Shift+↑↓ reorder",
				"Space cycle",
				"Backspace clear",
				"F2 presets",
				"Esc cancel",
				"Tab scope",
				"↑↓ move",
				"Type to search all",
			];
			lines.push(...this.#wrapHintText(hints.join(" · "), width));
		}
		return lines;
	}

	#clearRoleEditState(): void {
		this.#assigningRole = undefined;
		this.#roleEditRequest = undefined;
		this.#preselectModelIdentity = undefined;
		this.#newRoleName = undefined;
		this.#roleNotice = "";
		this.#pendingRoleClear = undefined;
		this.#imageRoleFilter = false;
	}

	#returnToRoles(): void {
		this.#browseFocused = false;
		this.#searchScopeOriginTabId = undefined;
		this.#clearRoleEditState();
		this.#imageInputFilter = false;
		this.#reasoningFilter = false;
		this.#pinnedCompare = undefined;
		const rolesIndex = this.#providers.findIndex(tab => tab.id === ROLES_TAB);
		this.#activeTabIndex = rolesIndex >= 0 ? rolesIndex : 0;
		this.#setSearchInputValue("");
		this.#updateTabBar();
		this.#applyTabFilter();
		this.#requestRender();
	}

	#openAllModels(role?: GjcModelAssignmentTargetId): void {
		if (role) {
			const roleTarget = { name: role, path: GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath };
			if (this.#blockProjectShadowedDefaultEdit(roleTarget)) return;
		}
		this.#browseFocused = false;
		this.#searchScopeOriginTabId = undefined;
		this.#pendingRoleClear = undefined;
		this.#assigningRole = role;
		this.#roleEditRequest = undefined;
		this.#newRoleName = undefined;
		this.#roleNotice = "";
		this.#preselectModelIdentity = undefined;
		this.#imageRoleFilter = role === "image";
		this.#imageInputFilter = false;
		this.#reasoningFilter = false;
		this.#pinnedCompare = undefined;
		this.#activeTabIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
		this.#selectedIndex = 0;
		this.#setSearchInputValue("");
		this.#updateTabBar();
		this.#applyTabFilter();
		const model = role && this.#roles[role]?.model;
		const roleChain = role
			? this.#effectiveRoleChain({ name: role, path: GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath })
			: [];
		this.#preselectModelIdentity = roleChain[0] ? splitRoleSelector(roleChain[0], []).base : undefined;
		if (model) {
			const index = this.#filteredModels.findIndex(item => modelsAreEqual(item.model, model));
			if (index >= 0) {
				this.#selectedIndex = index;
				this.#updateList();
			}
		}
	}

	#startRolesSearch(keyData: string): void {
		this.#openAllModels();
		this.#handleSearchInput(keyData);
	}

	#openRoleChainPicker(role: ModelRoleTarget, index: number, append: boolean): void {
		if (this.#blockProjectShadowedDefaultEdit(role)) return;
		this.#browseFocused = false;
		this.#searchScopeOriginTabId = undefined;
		this.#pendingRoleClear = undefined;
		this.#roleNotice = "";
		const existing = this.#effectiveRoleChain(role);
		const existingGlobal = this.#globalRoleChain(role);
		if (append && existing.length === 0) {
			this.#roleNotice = "Pick a primary first";
			this.#requestRender();
			return;
		}
		this.#roleEditRequest = {
			role,
			index: append ? existing.length : index,
			append,
			existing,
			existingGlobal,
			profileOwned: this.#isProfileOwnedRole(role),
			profileIdentity: this.#activeModelProfile,
		};
		this.#assigningRole = undefined;
		this.#imageRoleFilter = role.name === "image";
		this.#imageInputFilter = false;
		this.#reasoningFilter = false;
		this.#pinnedCompare = undefined;
		const allIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
		this.#activeTabIndex = allIndex >= 0 ? allIndex : 0;
		this.#selectedIndex = 0;
		this.#setSearchInputValue("");
		this.#updateTabBar();
		this.#applyTabFilter();
		const models = this.#roleAvailableModels(role);
		const current = append ? undefined : splitRoleSelector(existing[index] ?? "", models).base;
		this.#preselectModelIdentity = current;
		if (current) {
			const selected = this.#filteredModels.findIndex(item => modelIdentity(item.model) === current);
			if (selected >= 0) {
				this.#selectedIndex = selected;
				this.#updateList();
			}
		}
	}

	async #commitRoleDefaults(
		buildPatches: (current: Readonly<RawSettings>) => readonly SettingsAtomicPatch[],
		change: ModelRoleDefaultsChange,
		focusKey?: string,
		options?: {
			prepare?: () => boolean | Promise<boolean>;
			afterCommit?: () => void;
		},
	): Promise<void> {
		this.#roleNotice = "Saving…";
		this.#roleSaving = true;
		this.#requestRender();
		try {
			const handled = options?.prepare ? await options.prepare() : false;
			if (!handled) {
				await this.#settings.commitAtomicBatchWithCurrent(current => buildPatches(current));
				options?.afterCommit?.();
			}
		} catch {
			this.#roleSaving = false;
			this.#roleNotice = "Save failed; check config or reopen";
			// Keep the pre-save selection: a failed save leaves the row layout unchanged.
			this.#requestRender();
			return;
		}
		this.#rebuildRoleModels();
		if (focusKey) this.#focusRoleSelection(focusKey);
		this.#roleNotice = "";
		try {
			await this.#onRoleDefaultsChanged?.(change);
		} catch {
			// Settings are already durable; a runtime refresh failure must not show a failed save.
		} finally {
			this.#roleSaving = false;
		}
		this.#requestRender();
	}

	#syncRoleRuntimeOverride(role: ModelRoleTarget, value: ModelSelectorValue | undefined): void {
		const overrides = this.#settings.getOverride(role.path);
		if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return;
		if (value !== undefined && role.path === "modelRoles" && !Object.hasOwn(overrides, role.name)) return;
		const next: Record<string, ModelSelectorValue> = { ...(overrides as Record<string, ModelSelectorValue>) };
		if (value !== undefined) next[role.name] = value;
		else delete next[role.name];
		publishRoleOverrideMap(this.#settings, role.path, next, [role.name]);
	}

	#commitRoleChain(
		role: ModelRoleTarget,
		chain: string[],
		focusIndex: number,
		expectedChain: string[],
		expectedGlobalChain: string[],
		expectedProfile?: { owned: boolean; identity?: string },
	): void {
		if (this.#blockProjectShadowedDefaultEdit(role)) return;
		const value: ModelSelectorValue | undefined =
			chain.length === 0 ? undefined : chain.length === 1 ? chain[0]! : [...chain];
		const expectedOwned = expectedProfile?.owned ?? this.#isProfileOwnedRole(role);
		const expectedIdentity = expectedProfile ? expectedProfile.identity : this.#activeModelProfile;
		const profileStateMatches = () =>
			this.#isProfileOwnedRole(role) === expectedOwned && this.#activeModelProfile === expectedIdentity;
		const effectiveChainMatches = () => sameStringArray(this.#effectiveRoleChain(role), expectedChain);
		void this.#commitRoleDefaults(
			current => {
				if (!profileStateMatches()) throw new Error("role ownership changed");
				if (!effectiveChainMatches()) throw new Error("role chain changed");
				const raw =
					role.path === "modelRoles"
						? current.modelRoles
						: (current.task as Record<string, unknown> | undefined)?.agentModelOverrides;
				if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
					throw new Error("invalid role config");
				}
				const currentRoles = raw as Record<string, ModelSelectorValue> | undefined;
				if (!sameStringArray(normalizeModelSelectorValue(currentRoles?.[role.name]), expectedGlobalChain)) {
					throw new Error("role chain changed");
				}
				const next: Record<string, ModelSelectorValue> = { ...currentRoles };
				if (value !== undefined) next[role.name] = value;
				else delete next[role.name];
				return [{ path: role.path, op: "set", value: next }];
			},
			{ role: role.name, target: role.path, chain: [...chain] },
			modelRoleSelectionKey(role, focusIndex),
			{
				prepare: this.#onProfileRoleChainCommit
					? () => {
							if (!profileStateMatches()) throw new Error("role ownership changed");
							if (!effectiveChainMatches()) throw new Error("role chain changed");
							return this.#onProfileRoleChainCommit!({
								role: role.name,
								target: role.path,
								chain: [...chain],
								expectedChain: [...expectedChain],
								expectedGlobalChain: [...expectedGlobalChain],
								profileOwned: expectedOwned,
								profileIdentity: expectedIdentity,
							});
						}
					: undefined,
				afterCommit: () => this.#syncRoleRuntimeOverride(role, value),
			},
		);
	}

	#commitCycleOrder(cycleOrder: string[], expectedCycleOrder: readonly string[] | undefined, focusKey: string): void {
		const expected = expectedCycleOrder === undefined ? undefined : [...expectedCycleOrder];
		void this.#commitRoleDefaults(
			current => {
				if (!util.isDeepStrictEqual(current.cycleOrder, expected)) throw new Error("cycle order changed");
				return [{ path: "cycleOrder", op: "set", value: [...cycleOrder] }];
			},
			{ cycleOrder: [...cycleOrder] },
			focusKey,
		);
	}

	#commitThreshold(thresholdTokens: number, expectedThresholdTokens: number | undefined, focusKey: string): void {
		void this.#commitRoleDefaults(
			current => {
				const currentThreshold = (current.compaction as Record<string, unknown> | undefined)?.thresholdTokens;
				if (currentThreshold !== expectedThresholdTokens) throw new Error("compaction threshold changed");
				return [{ path: "compaction.thresholdTokens", op: "set", value: thresholdTokens }];
			},
			{ thresholdTokens },
			focusKey,
		);
	}

	#handleRoleChainPick(item: ModelItem | CanonicalModelItem): void {
		const request = this.#roleEditRequest;
		if (!request) return;
		const { role } = request;
		const models = this.#roleAvailableModels(role);
		const chosen = modelIdentity(item.model);
		const chain = [...request.existing];
		const target = request.append ? chain.length : request.index;
		this.#roleEditRequest = undefined;
		this.#returnToRoles();
		if (!models.some(model => modelIdentity(model) === chosen)) {
			this.#roleNotice = "Model no longer available";
			this.#requestRender();
			return;
		}
		if (chain.some((selector, i) => i !== target && splitRoleSelector(selector, models).base === chosen)) {
			this.#roleNotice = "Already in chain";
			this.#requestRender();
			return;
		}
		if (request.append) {
			chain.push(chosen);
		} else if (splitRoleSelector(chain[target] ?? "", models).base !== chosen) {
			chain[target] = chosen;
		}
		this.#commitRoleChain(role, chain, target, request.existing, request.existingGlobal, {
			owned: request.profileOwned,
			identity: request.profileIdentity,
		});
	}

	#handleRoleRowAction(
		action: ModelRoleRowAction,
		row: ModelRoleRow,
		confirmed = false,
		focusKeyOverride?: string,
	): void {
		const { role, index } = row;
		const mutatesRoleChain =
			action === "clear" ||
			action === "thinking-prev" ||
			action === "thinking-next" ||
			((action === "reorder-up" || action === "reorder-down") && index > 0);
		if (mutatesRoleChain && this.#blockProjectShadowedDefaultEdit(role)) return;
		const chain = this.#effectiveRoleChain(role);
		const expectedChain = [...chain];
		const expectedGlobalChain = [...this.#globalRoleChain(role)];
		const focusKey = focusKeyOverride ?? modelRoleSelectionKey(role, index);
		if (action === "clear") {
			if (chain.length === 0) return;
			if (index === 0 && !confirmed) {
				this.#pendingRoleClear = { selectionKey: focusKey, notice: MODEL_ROLE_CLEAR_CONFIRM_NOTICE };
				this.#roleNotice = MODEL_ROLE_CLEAR_CONFIRM_NOTICE;
				this.#requestRender();
				return;
			}
			let focusIndex: number;
			if (index === 0) {
				chain.length = 0;
				focusIndex = 0;
			} else {
				chain.splice(index, 1);
				focusIndex = Math.max(1, index - 1);
			}
			this.#pendingRoleClear = undefined;
			this.#commitRoleChain(role, chain, focusIndex, expectedChain, expectedGlobalChain);
			return;
		}
		if (action === "thinking-prev" || action === "thinking-next") {
			const direction = action === "thinking-next" ? 1 : -1;
			const raw = chain[index];
			if (raw === undefined) {
				this.#roleNotice = "No selectable effort";
				this.#requestRender();
				return;
			}
			const models = this.#roleAvailableModels(role);
			const { base, effort } = splitRoleSelector(raw, models);
			let model = models.find(candidate => modelIdentity(candidate) === base);
			if (!model) {
				const resolved = resolveModelRoleValue(base, models, {
					settings: this.#settings,
					matchPreferences: { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() },
					modelRegistry: this.#modelRegistry,
					credentialSessionId: this.#authSessionId,
				});
				model = resolved.model;
			}
			const levels = model ? [ThinkingLevel.Inherit, ...getSelectableThinkingLevels(model)] : [];
			if (levels.length < 2) {
				this.#roleNotice = "No selectable effort";
				this.#requestRender();
				return;
			}
			const current = Math.max(0, levels.indexOf(effort ?? ThinkingLevel.Inherit));
			const nextLevel = levels[Math.max(0, Math.min(levels.length - 1, current + direction))];
			if (!nextLevel || nextLevel === (levels[current] ?? ThinkingLevel.Inherit)) return;
			chain[index] = formatModelSelectorValue(base, nextLevel);
			this.#commitRoleChain(role, chain, index, expectedChain, expectedGlobalChain);
			return;
		}
		if (action === "cycle") {
			if (role.path !== "modelRoles" || role.name === "image") {
				this.#roleNotice = "Cycle uses text model roles only";
				this.#requestRender();
				return;
			}
			const originalCycle = this.#settings.getGlobal("cycleOrder");
			const cycle = [...(originalCycle ?? ["default"])];
			const next = cycle.includes(role.name) ? cycle.filter(name => name !== role.name) : [...cycle, role.name];
			this.#commitCycleOrder(next, originalCycle, focusKey);
			return;
		}
		const delta = action === "reorder-up" ? -1 : 1;
		if (index > 0) {
			const to = index + delta;
			if (to < 1 || to >= chain.length) return;
			[chain[index], chain[to]] = [chain[to]!, chain[index]!];
			this.#commitRoleChain(role, chain, to, expectedChain, expectedGlobalChain);
			return;
		}
		if (role.path !== "modelRoles" || role.name === "image") {
			this.#roleNotice = "Cycle uses text model roles only";
			this.#requestRender();
			return;
		}
		const originalCycle = this.#settings.getGlobal("cycleOrder");
		const cycle = [...(originalCycle ?? ["default"])];
		const from = cycle.indexOf(role.name);
		if (from < 0) {
			this.#roleNotice = "Add to cycle first (Space)";
			this.#requestRender();
			return;
		}
		const to = from + delta;
		if (to < 0 || to >= cycle.length) return;
		[cycle[from], cycle[to]] = [cycle[to]!, cycle[from]!];
		this.#commitCycleOrder(cycle, originalCycle, focusKey);
	}

	#stepCompactionLimit(direction: -1 | 1): void {
		const originalLimit = this.#settings.getGlobal("compaction.thresholdTokens");
		const current = originalLimit ?? -1;
		const limits = ROLE_SWITCH_LIMITS;
		const index = limits.indexOf(current as (typeof ROLE_SWITCH_LIMITS)[number]);
		let next: number;
		if (index >= 0) {
			next = limits[(index + direction + limits.length) % limits.length] ?? -1;
		} else if (direction > 0) {
			next = limits.find(limit => limit > current) ?? limits[0]!;
		} else {
			next = [...limits].reverse().find(limit => limit < current) ?? limits[limits.length - 1]!;
		}
		this.#commitThreshold(next, originalLimit, MODEL_ROLE_COMPACTION_KEY);
	}

	#getActiveTab(): ProviderTabState {
		return this.#providers[this.#activeTabIndex] ?? STATIC_PROVIDER_TABS[0]!;
	}

	#getActiveTabId(): string {
		return this.#getActiveTab().id;
	}

	#getActiveProviderId(): string | undefined {
		return this.#getActiveTab().providerId;
	}

	#isCanonicalTab(): boolean {
		return this.#getActiveTabId() === CANONICAL_TAB;
	}

	#hasRecentBrowseCandidates(): boolean {
		const { mruIndex } = this.#buildSortContext();
		return this.#allModels.some(item => mruIndex.has(item.selector));
	}

	#availableProviderIds(providersWithModels: Set<string>): Set<string> {
		const available = new Set<string>();
		for (const provider of providersWithModels) {
			if (this.#providerDisplayState(provider, true) === "valid") available.add(provider);
		}
		return available;
	}

	#providerDisplayState(
		providerId: string,
		hasModel = this.#allModels.some(item => item.provider === providerId),
	): ProviderAuthState {
		const auth = this.#resolveProviderAuthState(providerId);
		if (auth !== "valid" && auth !== "configured") return auth;
		const discovery = this.#modelRegistry.getProviderDiscoveryState?.(providerId);
		if (discovery?.status === "unavailable" || discovery?.status === "unauthenticated") return "invalid";
		// Keyless local providers count as configured even without a running service.
		return hasModel ? "valid" : "none";
	}

	#browseItems(): { label: string; tab: number | "presets"; available: boolean }[] {
		const items: { label: string; tab: number | "presets"; available: boolean }[] = [];
		const tabIndex = (id: string) => this.#providers.findIndex(tab => tab.id === id);
		const rolesIndex = tabIndex(ROLES_TAB);
		if (rolesIndex >= 0) items.push({ label: "Roles", tab: rolesIndex, available: true });
		items.push({ label: "Presets", tab: "presets", available: true });
		const allIndex = tabIndex(ALL_TAB);
		if (allIndex >= 0) items.push({ label: "All models", tab: allIndex, available: true });
		const recentIndex = tabIndex(RECENT_TAB);
		if (recentIndex >= 0) {
			items.push({ label: "Recent", tab: recentIndex, available: this.#hasRecentBrowseCandidates() });
		}
		const canonicalIndex = tabIndex(CANONICAL_TAB);
		if (canonicalIndex >= 0) {
			items.push({ label: "Canonical", tab: canonicalIndex, available: this.#canonicalModels.length > 0 });
		}
		for (let index = 0; index < this.#providers.length; index++) {
			const provider = this.#providers[index];
			if (!provider?.providerId) continue;
			const state = this.#providerDisplayState(provider.providerId);
			items.push({
				label: `${provider.label}${state === "checking" ? "…" : ""}`,
				tab: index,
				available: state === "valid",
			});
		}
		return items;
	}

	#browseIndex(items = this.#browseItems()): number {
		if (items.length === 0) return 0;
		if (this.#viewMode === "presets") {
			const presetsIndex = items.findIndex(item => item.tab === "presets");
			return presetsIndex >= 0 ? presetsIndex : 0;
		}
		const index = items.findIndex(item => typeof item.tab === "number" && item.tab === this.#activeTabIndex);
		return index >= 0 ? index : 0;
	}

	#rememberModelSelection(): void {
		if (this.#viewMode !== "models") return;
		const tabId = this.#getActiveTabId();
		if (tabId === ROLES_TAB) return;
		const item = this.#getSelectedItem();
		if (item) this.#selectionByTab.set(tabId, item);
	}

	#restoreModelSelection(tabId: string): void {
		const stored = this.#selectionByTab.get(tabId);
		const visible = tabId === CANONICAL_TAB ? this.#filteredCanonicalModels : this.#filteredModels;
		this.#selectedIndex = stored
			? Math.max(
					0,
					visible.findIndex(item => item.selector === stored.selector && modelsAreEqual(item.model, stored.model)),
				)
			: 0;
	}

	#filterModels(query: string, previous?: ModelItem | CanonicalModelItem): void {
		const activeTabId = this.#getActiveTabId();
		const activeProviderId = this.#getActiveProviderId();
		const isCanonicalTab = activeTabId === CANONICAL_TAB;
		const originTabId = this.#searchScopeOriginTabId;
		const globalScopeSearch = originTabId !== undefined && query.trim().length > 0;

		// Start with all models or filter by provider/canonical view
		let baseModels = this.#allModels;
		let baseCanonicalModels = this.#canonicalModels;
		if (this.#imageRoleFilter) {
			baseModels = baseModels.filter(m => isImageRoleCapableModel(m.model));
			baseCanonicalModels = baseCanonicalModels.filter(m => isImageRoleCapableModel(m.model));
		} else {
			// When not filtering for image role, exclude image-only models from chat selection.
			// Image-only models have output: ["image"] and should not appear in ordinary chat.
			// Models with undefined output default to text-only and are included.
			baseModels = baseModels.filter(m => !m.model.output || m.model.output.includes("text"));
			baseCanonicalModels = baseCanonicalModels.filter(m => !m.model.output || m.model.output.includes("text"));
		}
		if (this.#imageInputFilter) {
			baseModels = baseModels.filter(m => m.model.input.includes("image"));
			baseCanonicalModels = baseCanonicalModels.filter(m => m.model.input.includes("image"));
		}
		if (this.#reasoningFilter) {
			baseModels = baseModels.filter(m => m.model.reasoning);
			baseCanonicalModels = baseCanonicalModels.filter(m => m.model.reasoning);
		}
		if (!globalScopeSearch) {
			if (activeProviderId) {
				baseModels = baseModels.filter(m => m.provider === activeProviderId);
			}
			if (activeTabId === RECENT_TAB) {
				const { mruIndex } = this.#buildSortContext();
				baseModels = baseModels
					.filter(item => mruIndex.has(item.selector))
					.sort((a, b) => mruIndex.get(a.selector)! - mruIndex.get(b.selector)!);
			}
		}
		if (query.startsWith("@")) {
			const roleQuery = query.slice(1).trim().toLowerCase();
			const roles = this.#roleDescriptors()
				.map(role => role.name)
				.filter(role => role.includes(roleQuery));
			const assigned = (item: ModelItem | CanonicalModelItem) =>
				roles.some(role => {
					const assignment = this.#roles[role];
					return assignment && modelsAreEqual(assignment.model, item.model);
				});
			baseModels = baseModels.filter(assigned);
			baseCanonicalModels = baseCanonicalModels.filter(assigned);
			query = "";
		}

		// Apply fuzzy filter within the selected scope.
		if (query.trim()) {
			if (isCanonicalTab) {
				const alphaTokens = getAlphaSearchTokens(query);
				const alphaFiltered =
					alphaTokens.length === 0
						? baseCanonicalModels
						: baseCanonicalModels.filter(item =>
								alphaTokens.every(token => item.normalizedSearchText.includes(token)),
							);
				const compactQuery = compactSearchText(query);
				const substringFiltered =
					compactQuery.length === 0
						? alphaFiltered
						: alphaFiltered.filter(item => item.compactSearchText.includes(compactQuery));
				const fuzzySource =
					substringFiltered.length > 0
						? substringFiltered
						: alphaFiltered.length > 0
							? alphaFiltered
							: baseCanonicalModels;
				const fuzzyMatches = fuzzyFilter(fuzzySource, query, ({ searchText }) => searchText);
				assignFuzzyScoresToCanonicalModels(fuzzyMatches, query);
				this.#sortCanonicalModels(fuzzyMatches);
				this.#filteredCanonicalModels = fuzzyMatches;
			} else {
				const fuzzyMatches = fuzzyFilter(baseModels, query, item => modelSearchText(item, query.includes("/")));
				assignFuzzyScoresToModels(fuzzyMatches, query);
				this.#sortModels(fuzzyMatches);
				this.#filteredModels = fuzzyMatches;
			}
		} else {
			this.#filteredModels = baseModels;
			this.#filteredCanonicalModels = baseCanonicalModels;
		}

		if (this.#rolesFirst && activeTabId === ALL_TAB) {
			// Stable partition after search ranking; Recent keeps its usage order.
			const providers = new Set(this.#filteredModels.map(item => item.provider));
			const available = this.#availableProviderIds(providers);
			this.#filteredModels.sort((a, b) => Number(available.has(b.provider)) - Number(available.has(a.provider)));
		}
		if (globalScopeSearch) {
			if (originTabId === RECENT_TAB) {
				const { mruIndex } = this.#buildSortContext();
				const inScope = this.#filteredModels.filter(item => mruIndex.has(item.selector));
				const outside = this.#filteredModels.filter(item => !mruIndex.has(item.selector));
				this.#filteredModels = [...inScope, ...outside];
			} else {
				const originProviderId = this.#providers.find(tab => tab.id === originTabId)?.providerId ?? originTabId;
				const inScope = this.#filteredModels.filter(item => item.provider === originProviderId);
				const outside = this.#filteredModels.filter(item => item.provider !== originProviderId);
				this.#filteredModels = [...inScope, ...outside];
			}
		}
		const visible = isCanonicalTab ? this.#filteredCanonicalModels : this.#filteredModels;
		if (previous) {
			const index = visible.findIndex(
				item => item.selector === previous.selector && modelsAreEqual(item.model, previous.model),
			);
			if (index >= 0) this.#selectedIndex = index;
			if (
				index < 0 ||
				(this.#pickerEffort && !getSelectableThinkingLevels(visible[index].model).includes(this.#pickerEffort))
			) {
				this.#pickerEffort = undefined;
			}
		}
		this.#selectedIndex = Math.min(this.#selectedIndex, Math.max(0, visible.length - 1));
		this.#updateList();
	}

	#applyTabFilter(): void {
		const query = this.#searchInput.getValue();
		this.#filterModels(query);
	}

	#formatDiscoveryAge(fetchedAt: number | undefined): string | undefined {
		if (!fetchedAt) {
			return undefined;
		}
		const ageMs = Math.max(0, Date.now() - fetchedAt);
		if (ageMs < 60_000) {
			return "less than a minute ago";
		}
		const ageMinutes = Math.round(ageMs / 60_000);
		return `${ageMinutes}m ago`;
	}

	#getPresetGroups(): Map<string, ModelProfileDefinition[]> {
		return groupModelProfilesForPresetLanding(this.#modelRegistry.getModelProfiles?.() ?? new Map());
	}

	#formatCurrentModelSelector(
		thinkingLevel: ThinkingLevel | undefined = this.#currentThinkingLevel,
	): string | undefined {
		if (!this.#currentModel) return undefined;
		return formatModelSelectorValue(`${this.#currentModel.provider}/${this.#currentModel.id}`, thinkingLevel);
	}

	#resolveProfileModelSelector(
		value: ModelSelectorValue | undefined,
		scopedCatalog: () => Model[],
	): string | string[] | undefined {
		const resolvedSelectors: string[] = [];
		for (const configuredSelector of normalizeModelSelectorValue(value)) {
			if (isInheritedRoleSelector(configuredSelector)) continue;
			const selectors = resolveConfiguredModelPatterns(configuredSelector, this.#settings);
			for (const selector of selectors.length > 0 ? selectors : [configuredSelector]) {
				const resolved = resolveModelRoleValue(selector, scopedCatalog(), {
					settings: this.#settings,
					matchPreferences: { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() },
					modelRegistry: this.#modelRegistry,
					aliasIntent: this.#activeModelProfile ? "preset-equivalent" : undefined,
					credentialSessionId: this.#authSessionId,
				});
				if (resolved.model) {
					resolvedSelectors.push(
						formatModelSelectorValue(`${resolved.model.provider}/${resolved.model.id}`, resolved.thinkingLevel),
					);
					continue;
				}

				const inheritedDefaultThinkingLevel = getDefaultAliasThinkingLevel(selector);
				if (inheritedDefaultThinkingLevel) {
					const currentSelector = this.#formatCurrentModelSelector(inheritedDefaultThinkingLevel);
					if (currentSelector) resolvedSelectors.push(currentSelector);
					continue;
				}

				// Preserve unresolved chain members verbatim instead of silently
				// truncating configured fallback tails.
				resolvedSelectors.push(selector);
			}
		}
		if (resolvedSelectors.length === 0) return undefined;
		return resolvedSelectors.length === 1 ? resolvedSelectors[0] : resolvedSelectors;
	}

	#buildCustomModelProfileSnapshot(): ModelProfileConfig {
		const modelMapping: ModelProfileConfig["model_mapping"] = {};
		const scopedCatalog = this.#scopedCatalogReader();
		const savedDefaultChain = this.#sessionDefaultChain;
		const configuredDefaultChain = this.#configuredDefaultChain;
		// Prefer the saved session default chain so fallback tails are preserved
		// and a temporary live model cannot become the snapshot default.
		if (!this.#activeModelProfile && savedDefaultChain && savedDefaultChain.length > 0) {
			const resolvedDefault = this.#resolveProfileModelSelector(savedDefaultChain, scopedCatalog);
			if (resolvedDefault) modelMapping.default = resolvedDefault;
		} else if (configuredDefaultChain && configuredDefaultChain.length > 0) {
			const head = this.#formatCurrentModelSelector() ?? configuredDefaultChain[0]!;
			const tail = configuredDefaultChain.slice(1);
			modelMapping.default = tail.length > 0 ? [head, ...tail] : head;
		} else {
			const currentModelSelector = this.#formatCurrentModelSelector();
			if (currentModelSelector) {
				modelMapping.default = currentModelSelector;
			} else {
				const defaultRole = this.#activeModelProfile
					? this.#readModelRole("default")
					: this.#settings.getGlobal("modelRoles")?.default;
				const defaultSelector = this.#resolveProfileModelSelector(defaultRole, scopedCatalog);
				if (defaultSelector) modelMapping.default = defaultSelector;
			}
		}

		const agentOverrides = this.#taskAgentModelOverrides();
		for (const role of GJC_MODEL_ASSIGNMENT_TARGET_IDS) {
			if (role === "default") continue;
			const selector = this.#resolveProfileModelSelector(agentOverrides[role], scopedCatalog);
			if (selector) modelMapping[role] = selector;
		}

		return {
			required_providers: deriveRequiredProviders(modelMapping),
			model_mapping: modelMapping,
		};
	}

	/**
	 * `getAll(sessionId)` re-merges and re-finalizes the credential-scoped catalog
	 * on every call. A caller that resolves several selectors in one synchronous
	 * pass reads it at most once through this reader; the copy belongs to that
	 * pass alone and is never stored on the selector.
	 */
	#scopedCatalogReader(): () => Model[] {
		let models: Model[] | undefined;
		return () => {
			models ??= this.#modelRegistry.getAll(this.#authSessionId);
			return models;
		};
	}

	#findDuplicateGeneratedProfile(snapshot: ModelProfileConfig): ModelProfileDefinition | undefined {
		for (const profile of this.#modelRegistry.getModelProfiles?.().values() ?? []) {
			if (
				sameModelSelectorRecord(profile.modelMapping, snapshot.model_mapping) &&
				sameStringArray(profile.requiredProviders, snapshot.required_providers)
			) {
				return profile;
			}
		}
		return undefined;
	}

	#getPresetRows(): PresetLandingRow[] {
		const rows: PresetLandingRow[] = [];
		const groups = [...this.#getPresetGroups()];
		if (this.#rolesFirst) {
			groups.sort((a, b) => Number(this.#isPresetGroupUsable(b[1])) - Number(this.#isPresetGroupUsable(a[1])));
		}
		for (const [groupId, groupProfiles] of groups) {
			const profiles =
				this.#rolesFirst && this.#expandedPresetProviderId === groupId
					? [...groupProfiles].sort(
							(a, b) => Number(this.#isPresetAuthenticated(b)) - Number(this.#isPresetAuthenticated(a)),
						)
					: groupProfiles;
			rows.push({ kind: "group", groupId, profiles });
			if (this.#expandedPresetProviderId === groupId) {
				for (const profile of profiles) rows.push({ kind: "profile", groupId, profile });
			}
		}
		const snapshot = this.#buildCustomModelProfileSnapshot();
		if (hasPersistableProfileSnapshot(snapshot)) {
			const duplicateProfile = this.#findDuplicateGeneratedProfile(snapshot);
			rows.push(duplicateProfile ? { kind: "alreadySaved", profile: duplicateProfile } : { kind: "create" });
		} else {
			rows.push({ kind: "createUnavailable", label: "Select a model before creating a custom preset" });
		}
		rows.push({ kind: "imageRole" });
		rows.push({ kind: "smartRouting" });
		rows.push({ kind: "browse" });
		return rows;
	}

	#getSelectedPresetRow(): PresetLandingRow | undefined {
		return this.#getPresetRows()[this.#presetCursor];
	}

	#getProfileByName(name: string | undefined): ModelProfileDefinition | undefined {
		if (!name) return undefined;
		return this.#modelRegistry.getModelProfile?.(name) ?? this.#modelRegistry.getModelProfiles?.().get(name);
	}

	#isPresetAvailabilityPending(): boolean {
		return this.#presetCatalogRefreshPending || this.#providerAuthPending;
	}

	#isProviderAuthenticated(providerId: string): boolean | undefined {
		return this.#providerAuthById.get(providerId);
	}

	#getProfileAvailableModels(): Model[] {
		// Exclude image-only models from profile availability since they should not
		// be selectable as regular chat models. Image-only models have output: ["image"]
		// and are only accessible through the image tool.
		return this.#modelRegistry.getAvailable(this.#authSessionId).filter(m => !m.output || m.output.includes("text"));
	}

	#createProfileResolutionRegistry(availableModels: readonly Model[]) {
		return {
			getAvailable: () => availableModels as Model[],
			getApiKey: this.#modelRegistry.getApiKey?.bind(this.#modelRegistry) ?? (async () => undefined),
			resolveCanonicalModel: this.#modelRegistry.resolveCanonicalModel?.bind(this.#modelRegistry),
			getCanonicalVariants: this.#modelRegistry.getCanonicalVariants?.bind(this.#modelRegistry),
			getCanonicalId: this.#modelRegistry.getCanonicalId?.bind(this.#modelRegistry),
			resolveModelByLookupAlias: this.#modelRegistry.resolveModelByLookupAlias?.bind(this.#modelRegistry),
			lookupAliasExists: this.#modelRegistry.lookupAliasExists?.bind(this.#modelRegistry),
			clearCanonicalVariant: this.#modelRegistry.clearCanonicalVariant?.bind(this.#modelRegistry),
			isSelectorCircuitOpen: this.#modelRegistry.isSelectorCircuitOpen?.bind(this.#modelRegistry) ?? (() => false),
		};
	}

	#getProfileAuthenticatedProviders(profile: ModelProfileDefinition): Set<string> {
		if (profile.source !== "user" && inspectProxyProviderId(this.#settings).status === "invalid") return new Set();
		const authenticated = new Set(
			[...this.#providerAuthById]
				.filter(([, providerAuthenticated]) => providerAuthenticated)
				.map(([provider]) => provider),
		);
		const proxyProvider = profile.source === "user" ? undefined : tryResolveProxyProviderId(this.#settings);
		if (proxyProvider !== undefined && this.#isProviderAuthenticated(proxyProvider) === true) {
			for (const provider of getProxyRoutableProviders(profile)) authenticated.add(provider);
		}
		return authenticated;
	}

	#rewriteProfileSelectorForProxy(profile: ModelProfileDefinition, selector: string): string {
		if (profile.source === "user") return selector;
		const proxyProvider = tryResolveProxyProviderId(this.#settings);
		if (proxyProvider === undefined || this.#isProviderAuthenticated(proxyProvider) !== true) return selector;
		return rewriteSelectorForProxy(
			selector,
			proxyProvider,
			resolveProxyMode(this.#settings),
			this.#getProfileAvailableModels(),
			new Set(
				[...this.#providerAuthById].filter(([, authenticated]) => authenticated).map(([provider]) => provider),
			),
			getProxyRoutableProviders(profile),
		);
	}

	#getMissingProviders(profileOrProfiles: ModelProfileDefinition | ModelProfileDefinition[]): string[] {
		const profiles = Array.isArray(profileOrProfiles) ? profileOrProfiles : [profileOrProfiles];
		const missing = new Set<string>();
		for (const profile of profiles) {
			const authenticated = this.#getProfileAuthenticatedProviders(profile);
			if (isModelProfileProviderAvailable(profile, authenticated)) continue;
			const alternativeGroups = profile.alternativeProviderGroups ?? [];
			const alternativeProviders = new Set(alternativeGroups.flat());
			for (const provider of profileRequiredProviders(profile)) {
				if (!alternativeProviders.has(provider) && !authenticated.has(provider)) missing.add(provider);
			}
			for (const group of alternativeGroups) {
				if (!group.some(provider => authenticated.has(provider)))
					for (const provider of group) missing.add(provider);
			}
		}
		return [...missing].sort((a, b) => a.localeCompare(b));
	}

	#isPresetAuthenticated(
		profileOrProfiles: ModelProfileDefinition | ModelProfileDefinition[],
		computeCurrent = false,
	): boolean {
		const profiles = Array.isArray(profileOrProfiles) ? profileOrProfiles : [profileOrProfiles];
		return profiles.every(profile => {
			if (!computeCurrent) return this.#profileAuthByName.get(profile.name) === true;
			if (profile.source !== "user") {
				if (inspectProxyProviderId(this.#settings).status === "invalid") return false;
				const proxyProvider = tryResolveProxyProviderId(this.#settings);
				if (
					proxyProvider !== undefined &&
					!isModelProfileProxyConfigured(
						proxyProvider,
						this.#modelRegistry.getConfiguredProviderIds?.(),
						this.#credentiallessProviders.has(proxyProvider),
					)
				)
					return false;
				try {
					if (resolveProxyMode(this.#settings) === "always") {
						if (proxyProvider === undefined || this.#isProviderAuthenticated(proxyProvider) !== true)
							return false;
					}
				} catch {
					return false;
				}
			}
			if (this.#getMissingProviders(profile).length > 0) return false;
			const bindings = resolveProfileBindings(profile);
			const assignments = [
				...(bindings.defaultSelector !== undefined ? [{ value: bindings.defaultSelector, isDefault: true }] : []),
				...Object.values(bindings.modelRoles).map(value => ({ value, isDefault: false })),
				...Object.values(bindings.agentModelOverrides).map(value => ({ value, isDefault: false })),
			];
			const bareAssignmentsAvailable = this.#bareProfileAuthByName.get(profile.name) ?? true;
			const availableModels = this.#getProfileAvailableModels();
			return assignments.every(assignment => {
				let selectors: string[];
				try {
					selectors = normalizeModelSelectorValue(assignment.value).map(selector =>
						this.#rewriteProfileSelectorForProxy(profile, selector),
					);
				} catch {
					return false;
				}
				const hasBareSelector = selectors.some(selector => !selector.includes("/"));
				if (!assignment.isDefault && !requiresQualifiedModelProfileRoleResolution(profile) && !hasBareSelector)
					return true;
				return selectors.some(selector => {
					if (!selector.includes("/")) return bareAssignmentsAvailable;
					const resolved = resolveModelRoleValue(selector, availableModels, {
						settings: this.#settings,
						modelRegistry: this.#modelRegistry,
						aliasIntent: "preset-equivalent",
						credentialSessionId: this.#authSessionId,
					}).model;
					if (!resolved) return false;
					if (this.#providerAuthById.get(resolved.provider) === true) return true;
					const alternativeGroup = profile.alternativeProviderGroups?.find(group =>
						group.includes(resolved.provider),
					);
					return (
						alternativeGroup?.some(provider => {
							if (this.#providerAuthById.get(provider) !== true) return false;
							const providerPrefix = `${resolved.provider}/`;
							const replacementSelector = selector.startsWith(providerPrefix)
								? `${provider}/${selector.slice(providerPrefix.length)}`
								: selector;
							return (
								resolveModelRoleValue(
									replacementSelector,
									availableModels.filter(model => model.provider === provider),
									{
										settings: this.#settings,
										modelRegistry: this.#modelRegistry,
										aliasIntent: "preset-equivalent",
										credentialSessionId: this.#authSessionId,
									},
								).model !== undefined
							);
						}) ?? false
					);
				});
			});
		});
	}

	/**
	 * A preset group is a list of alternative presets, not an all-or-nothing
	 * bundle. Treat the group as usable when at least one member preset has all
	 * of its required providers authenticated.
	 */
	#isPresetGroupUsable(profiles: ModelProfileDefinition[]): boolean {
		return profiles.some(profile => this.#isPresetAuthenticated(profile));
	}

	async #refreshProviderAuth(): Promise<void> {
		const refreshGeneration = ++this.#providerAuthRefreshGeneration;
		// Credential and provider policy changes need not emit a catalog event.
		if (this.#rolesFirst && this.#catalogLoaded && this.#viewMode === "presets") this.#refreshCatalogView();
		const previousSelection = this.#rolesFirst ? this.#capturePresetSelectionIdentity() : undefined;
		this.#providerAuthById = new Map();
		this.#credentiallessProviders = new Set();
		this.#bareProfileAuthByName = new Map();
		this.#profileAuthByName = new Map();
		if (this.#rolesFirst) this.#restorePresetCursor(previousSelection);
		const availableModels = this.#getProfileAvailableModels();
		const resolutionRegistry = this.#createProfileResolutionRegistry(availableModels);
		const providers = new Set<string>();
		// Preset groups share selectors heavily (role assignments repeat across
		// profiles), and each `resolveModelRoleValue` call scans the candidate set
		// while validating lookup contexts and resolving aliases. Resolve identical
		// selectors once per refresh; the inputs are shared and only the provider is
		// needed here. This map is deliberately local to the synchronous, pre-await
		// snapshot below: catalog/config changes and credential-generation changes
		// start a new refresh with a new map.
		const resolvedProviderBySelector = new Map<string, string | undefined>();
		const resolveSelectorProvider = (selector: string): string | undefined => {
			if (resolvedProviderBySelector.has(selector)) return resolvedProviderBySelector.get(selector);
			const provider = resolveModelRoleValue(selector, availableModels, {
				settings: this.#settings,
				modelRegistry: this.#modelRegistry,
				aliasIntent: "preset-equivalent",
				credentialSessionId: this.#authSessionId,
			}).model?.provider;
			resolvedProviderBySelector.set(selector, provider);
			return provider;
		};
		for (const profiles of this.#getPresetGroups().values()) {
			for (const profile of profiles) {
				for (const provider of profileRequiredProviders(profile)) providers.add(provider);
				for (const group of profile.alternativeProviderGroups ?? []) {
					for (const provider of group) providers.add(provider);
				}
				for (const provider of deriveModelProfileMappedProviders(profile)) providers.add(provider);
				if (profile.source !== "user") {
					const proxyProvider = tryResolveProxyProviderId(this.#settings);
					if (proxyProvider !== undefined) providers.add(proxyProvider);
				}
				const bindings = resolveProfileBindings(profile);
				const values = [
					...(bindings.defaultSelector ? [bindings.defaultSelector] : []),
					...Object.values(bindings.modelRoles),
					...Object.values(bindings.agentModelOverrides),
				];
				for (const value of values) {
					for (const selector of normalizeModelSelectorValue(value)) {
						const resolvedProvider = resolveSelectorProvider(selector);
						if (resolvedProvider !== undefined) providers.add(resolvedProvider);
					}
				}
			}
		}
		this.#providerAuthPending = providers.size > 0;
		this.#renderPresetLanding();
		try {
			const entries = await Promise.all(
				[...providers].map(async provider => {
					try {
						const apiKey = await this.#modelRegistry.getApiKeyForProvider(provider, this.#authSessionId);
						return [provider, apiKey === kNoAuth || isAuthenticated(apiKey), apiKey === kNoAuth] as const;
					} catch {
						return [provider, false, false] as const;
					}
				}),
			);
			if (
				this.#disposed ||
				this.#viewMode !== "presets" ||
				refreshGeneration !== this.#providerAuthRefreshGeneration
			)
				return;
			this.#providerAuthById = new Map(entries.map(([provider, authenticated]) => [provider, authenticated]));
			this.#credentiallessProviders = new Set(
				entries.filter(([, , keyless]) => keyless).map(([provider]) => provider),
			);
			const profileAuthEntries = await Promise.all(
				[...this.#getPresetGroups().values()].flat().map(async profile => {
					const bindings = resolveProfileBindings(profile);
					const values = [
						...(bindings.defaultSelector ? [bindings.defaultSelector] : []),
						...Object.values(bindings.modelRoles),
						...Object.values(bindings.agentModelOverrides),
					];
					const bareValues = values.filter(value =>
						normalizeModelSelectorValue(value).some(selector => !selector.includes("/")),
					);
					const available = await Promise.all(
						bareValues.map(async value => {
							try {
								const resolution = await resolveModelChainWithAuth(
									normalizeModelSelectorValue(value),
									resolutionRegistry,
									this.#settings,
									this.#authSessionId,
									{
										managedFallback: true,
										aliasIntent: "preset-equivalent",
										canonicalSessionId: null,
										credentialSessionId: this.#authSessionId,
									},
								);
								return resolution.model !== undefined;
							} catch {
								return false;
							}
						}),
					);
					return [profile.name, available.every(Boolean)] as const;
				}),
			);
			if (
				this.#disposed ||
				this.#viewMode !== "presets" ||
				refreshGeneration !== this.#providerAuthRefreshGeneration
			)
				return;
			const profileSelection = this.#rolesFirst ? this.#capturePresetSelectionIdentity() : undefined;
			const settleAvailability = this.#rolesFirst && !this.#presetAvailabilitySettled;
			this.#bareProfileAuthByName = new Map(profileAuthEntries);
			this.#profileAuthByName = new Map(
				[...this.#getPresetGroups().values()]
					.flat()
					.map(profile => [profile.name, this.#isPresetAuthenticated(profile, true)]),
			);
			if (this.#rolesFirst) {
				if (settleAvailability && !this.#presetCursorMovedByUser) {
					this.#selectFirstAvailablePresetGroup();
				} else {
					this.#restorePresetCursor(profileSelection);
				}
				this.#presetAvailabilitySettled = true;
			}
		} finally {
			if (
				!this.#disposed &&
				this.#viewMode === "presets" &&
				refreshGeneration === this.#providerAuthRefreshGeneration
			) {
				this.#providerAuthPending = false;
				this.#renderPresetLanding();
				this.#requestRender();
			}
		}
	}

	#clampPresetCursor(): void {
		const rows = this.#getPresetRows();
		this.#presetCursor = Math.min(this.#presetCursor, Math.max(0, rows.length - 1));
	}

	#capturePresetSelectionIdentity(): string | undefined {
		const row = this.#getSelectedPresetRow();
		return row ? presetRowIdentity(row) : undefined;
	}

	#restorePresetCursor(targetIdentity: string | undefined): void {
		if (targetIdentity !== undefined && this.#relocatePresetCursor(targetIdentity)) return;
		this.#clampPresetCursor();
	}

	#selectFirstAvailablePresetGroup(): void {
		const rows = this.#getPresetRows();
		const index = rows.findIndex(row => row.kind === "group" && this.#isPresetGroupUsable(row.profiles));
		if (index >= 0) {
			this.#presetCursor = index;
			return;
		}
		this.#clampPresetCursor();
	}

	#relocatePresetCursor(targetIdentity: string): boolean {
		const relocated = this.#getPresetRows().findIndex(row => presetRowIdentity(row) === targetIdentity);
		if (relocated < 0) return false;
		this.#presetCursor = relocated;
		return true;
	}
	#relocatePresetCursorForProfile(profileName: string): boolean {
		for (const [groupId, profiles] of this.#getPresetGroups()) {
			if (!profiles.some(profile => profile.name === profileName)) continue;
			this.#expandedPresetProviderId = groupId;
			this.#presetCursorMovedByUser = true;
			return this.#relocatePresetCursor(`profile:${groupId}:${profileName}`);
		}
		return false;
	}
	#expandSelectedPresetProvider(): void {
		const selected = this.#getSelectedPresetRow();
		if (
			!selected ||
			selected.kind === "browse" ||
			selected.kind === "create" ||
			selected.kind === "createUnavailable" ||
			selected.kind === "alreadySaved" ||
			selected.kind === "imageRole" ||
			selected.kind === "smartRouting"
		)
			return;
		if (this.#expandedPresetProviderId === selected.groupId) return;
		this.#presetCursorMovedByUser = true;
		const targetIdentity = presetRowIdentity(selected);
		this.#expandedPresetProviderId = selected.groupId;
		if (!this.#relocatePresetCursor(targetIdentity)) this.#clampPresetCursor();
	}

	#collapseSelectedPresetProvider(): void {
		const selected = this.#getSelectedPresetRow();
		if (
			!selected ||
			selected.kind === "browse" ||
			selected.kind === "create" ||
			selected.kind === "createUnavailable" ||
			selected.kind === "alreadySaved" ||
			selected.kind === "imageRole" ||
			selected.kind === "smartRouting"
		)
			return;
		if (this.#expandedPresetProviderId !== selected.groupId) return;
		const targetIdentity = selected.kind === "profile" ? `group:${selected.groupId}` : presetRowIdentity(selected);
		this.#expandedPresetProviderId = undefined;
		if (!this.#relocatePresetCursor(targetIdentity)) this.#clampPresetCursor();
	}

	#setSearchInputValue(value: string): void {
		this.#searchInput.setValue(value);
	}

	async #initializePresetLanding(): Promise<void> {
		this.#presetCatalogRefreshPending = true;
		let refreshFailed = false;
		try {
			const refreshStatic = this.#modelRegistry.refreshStatic;
			if (typeof refreshStatic === "function") await refreshStatic.call(this.#modelRegistry);
			this.#errorMessage = this.#modelRegistry.getError();
		} catch (error) {
			refreshFailed = true;
			this.#errorMessage = error instanceof Error ? error.message : String(error);
		} finally {
			this.#presetCatalogRefreshPending = false;
		}
		if (this.#disposed || this.#viewMode !== "presets") return;
		if (!this.#rolesFirst && (this.#modelRegistry.getModelProfiles?.().size ?? 0) === 0) {
			this.#viewMode = "models";
			void this.#initializeCatalogView();
			return;
		}
		this.#rebuildRoleModels();
		this.#clampPresetCursor();
		if (this.#openSmartRoutingAfterPresetRefresh) {
			this.#openSmartRoutingAfterPresetRefresh = false;
			if (!refreshFailed) {
				this.#enterSmartRoutingMode();
				return;
			}
		}
		void this.#refreshProviderAuth();
		this.#renderPresetLanding();
		this.#requestRender();
	}

	#switchToModelMode(seed?: string, options?: { imageRoleFilter?: boolean; preserveRoleEdit?: boolean }): void {
		// Presets can stay open across catalog/auth changes; always re-materialize the
		// latest model list before rebuilding the models view so selections cannot
		// point into the previous catalog.
		if (this.#catalogLoaded) this.#refreshCatalogView();
		if (this.#viewMode === "presets" && !options?.preserveRoleEdit) this.#clearRoleEditState();
		this.#searchScopeOriginTabId = undefined;
		this.#viewMode = "models";
		this.#browseFocused = false;
		this.#expandedPresetProviderId = undefined;
		this.#resetPresetPreview();
		this.#activeTabIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
		this.#selectedIndex = 0;
		if (!options?.preserveRoleEdit || options.imageRoleFilter !== undefined) {
			this.#imageRoleFilter = options?.imageRoleFilter ?? false;
		}
		this.#setSearchInputValue(seed ?? this.#searchInput.getValue());
		void this.#initializeCatalogView();
		if (this.#catalogLoaded && !options?.imageRoleFilter && seed === undefined) {
			this.#restoreModelSelection(ALL_TAB);
			this.#updateList();
		}
	}

	async #initializeCatalogView(): Promise<void> {
		if (this.#catalogLoaded) {
			this.#presentCatalogView();
			return;
		}
		if (this.#catalogLoadPromise) return this.#catalogLoadPromise;

		this.#headerContainer.clear();
		this.#listContainer.clear();
		this.#listContainer.addChild(new Text(theme.fg("muted", "Loading models..."), 0, 0));
		this.#requestRender();

		const load = this.#loadModels().then(() => {
			this.#catalogLoaded = true;
			if (this.#disposed) return;
			if (this.#smartRoutingOnly) {
				this.#enterSmartRoutingMode();
				return;
			}
			if (this.#viewMode === "models") this.#presentCatalogView();
		});
		this.#catalogLoadPromise = load;
		try {
			await load;
		} catch (error) {
			if (!this.#disposed && (this.#viewMode === "models" || this.#viewMode === "smart-routing")) {
				this.#errorMessage = error instanceof Error ? error.message : String(error);
				this.#buildProviderTabs();
				this.#updateTabBar();
				this.#updateList();
				this.#requestRender();
			}
		} finally {
			if (this.#catalogLoadPromise === load) this.#catalogLoadPromise = undefined;
		}
	}

	#presentCatalogView(): void {
		this.#cancelPendingRoleClear();
		this.#buildProviderTabs();
		this.#updateTabBar();
		// Apply the latest query: input remains responsive while the catalog loads.
		this.#filterModels(this.#searchInput.getValue());
		const current = this.#currentModel;
		if (this.#temporaryOnly && !this.#searchInput.getValue() && current) {
			const index = this.#filteredModels.findIndex(item => modelsAreEqual(item.model, current));
			if (index >= 0) {
				this.#selectedIndex = index;
				this.#updateList();
			}
		}
		// A role picker can open before the asynchronous catalog refresh finishes:
		// the initial preselection search then sees an empty list. Restore the
		// role's assigned model here so Enter cannot confirm row 0 instead.
		const preselectIdentity = this.#preselectModelIdentity;
		if (preselectIdentity && !this.#searchInput.getValue()) {
			const index = this.#filteredModels.findIndex(item => modelIdentity(item.model) === preselectIdentity);
			if (index >= 0) {
				this.#selectedIndex = index;
				this.#updateList();
			}
		}
		this.#requestRender();
	}

	#headerCategoryLabel(): string {
		if (this.#rolesFirst && (this.#viewMode === "presets" || !this.#wideBrowser)) {
			const items = this.#browseItems();
			const active = items[this.#browseIndex(items)];
			if (active) return active.label;
			if (this.#viewMode === "presets") return "Presets";
		}
		return this.#getActiveTab().label;
	}

	#getActivePresetLabel(): string | undefined {
		if (this.#activeModelProfile) {
			const profile = this.#getProfileByName(this.#activeModelProfile);
			if (profile) return getModelProfilePresentation(profile).displayName;
			return sanitizeDisplayLine(this.#activeModelProfile).replace(/\s+/g, " ").trim() || "Unnamed profile";
		}
		try {
			if (readDurableModelProfileOwnership(this.#settings).marker.kind === "cleared") return "custom";
		} catch {
			// Invalid ownership is surfaced by settings diagnostics; keep the header neutral here.
		}
		return undefined;
	}

	/**
	 * "What is this session running right now" summary for the preset landing
	 * header: active preset (when one is applied), the effective current model
	 * and thinking level, and one line per assigned role (default, executor,
	 * planner, critic, architect).
	 */
	#formatCurrentSessionLines(): string[] {
		const lines: string[] = [];
		const parts: string[] = [];
		const presetLabel = this.#getActivePresetLabel();
		if (presetLabel) {
			parts.push(`preset ${theme.fg("accent", presetLabel)}`);
		}
		if (this.#currentModel) {
			parts.push(this.#formatAssignedModelLabel(this.#currentModel, this.#currentThinkingLevel));
		}
		if (parts.length > 0) lines.push(theme.fg("muted", `Current: ${parts.join(" · ")}`));
		for (const role of PROFILE_ROLE_PREVIEW_ORDER) {
			const label = GJC_MODEL_ASSIGNMENT_TARGETS[role].tag ?? role.toUpperCase();
			if (role === "default") {
				const view = this.#currentDefaultRoleView();
				if (view.savedHead !== undefined || view.relation === "cleared") {
					const formatted = this.#formatDefaultRoleLabel(view, 200);
					if (formatted) {
						lines.push(theme.fg("dim", `  ${label}: ${formatted}`));
						continue;
					}
					if (view.relation === "cleared") {
						lines.push(theme.fg("dim", `  ${label}: cleared`));
						continue;
					}
				}
			}
			const assigned = this.#roles[role];
			if (!assigned) continue;
			lines.push(
				theme.fg("dim", `  ${label}: ${this.#formatAssignedModelLabel(assigned.model, assigned.thinkingLevel)}`),
			);
		}
		return lines;
	}

	#billingPathForModel(model: Model): BillingPath | undefined {
		try {
			const fn = (
				this.#modelRegistry as unknown as { getBillingPath?: (m: Model, s?: string) => BillingPath | undefined }
			).getBillingPath;
			if (typeof fn === "function") return fn.call(this.#modelRegistry, model, this.#authSessionId);
		} catch {}
		return undefined;
	}

	#formatAssignedModelLabel(
		model: Model,
		thinkingLevel: ThinkingLevel | undefined,
		maxWidth = ROLE_BINDING_MAX_WIDTH,
		color?: ThemeColor,
	): string {
		const provider = sanitizeDisplayLine(model.provider).replace(/\s+/g, " ").trim();
		const id = sanitizeDisplayLine(model.id).replace(/\s+/g, " ").trim();
		let label = color ? theme.fg("dim", `${provider}/`) + theme.fg(color, id) : `${provider}/${id}`;
		if (thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit) {
			const effort = `(${getThinkingLevelMetadata(thinkingLevel, model).label})`;
			label += ` ${color ? theme.fg("dim", effort) : effort}`;
		}
		const billing = this.#billingPathForModel(model)?.label;
		if (billing) label += ` ${color ? theme.fg("warning", `[${billing}]`) : `[${billing}]`}`;
		return truncateToWidth(label, maxWidth);
	}

	#formatSavedDefaultValue(view: DefaultModelRoleView): string | undefined {
		const prefix = this.#activeModelProfile ? "preset" : "saved";
		if (view.savedModel) {
			if (view.relation === "thinking") {
				const savedLevel = view.savedThinkingLevel ?? ThinkingLevel.Inherit;
				return `${prefix}: ${getThinkingLevelMetadata(savedLevel, view.savedModel).label}`;
			}
			const savedSelector = `${sanitizeDisplayLine(view.savedModel.provider)}/${sanitizeDisplayLine(view.savedModel.id)}`;
			if (view.savedThinkingLevel !== undefined) {
				return `${prefix}: ${savedSelector} (${getThinkingLevelMetadata(view.savedThinkingLevel, view.savedModel).label})`;
			}
			return `${prefix}: ${savedSelector}`;
		}
		if (!view.savedHead) return undefined;
		const raw = cleanRoleText(view.savedHead).replace(/\s+/g, " ").trim();
		return `${prefix}: ${raw} (unavailable)`;
	}

	#formatDefaultRoleLabel(view: DefaultModelRoleView, maxWidth: number, color?: ThemeColor): string | undefined {
		const model = view.displayModel;
		if (!model) return undefined;
		const provider = sanitizeDisplayLine(model.provider).replace(/\s+/g, " ").trim();
		const id = sanitizeDisplayLine(model.id).replace(/\s+/g, " ").trim();
		let label = color ? theme.fg("dim", `${provider}/`) + theme.fg(color, id) : `${provider}/${id}`;
		const details: string[] = [];
		const thinkingLevel = view.displayThinkingLevel;
		if (thinkingLevel && thinkingLevel !== ThinkingLevel.Inherit) {
			details.push(getThinkingLevelMetadata(thinkingLevel, model).label);
		}
		if (view.relation === "fallback" || view.relation === "temporary" || view.relation === "cleared") {
			details.push(view.relation);
		}
		if (view.relation === "thinking" || view.relation === "fallback" || view.relation === "temporary") {
			const savedValue = this.#formatSavedDefaultValue(view);
			if (savedValue) details.push(savedValue);
		}
		if (details.length > 0) {
			const detail = `(${details.join(", ")})`;
			label += ` ${color ? theme.fg("dim", detail) : detail}`;
		}
		const billing = this.#billingPathForModel(model)?.label;
		if (billing) label += ` ${color ? theme.fg("warning", `[${billing}]`) : `[${billing}]`}`;
		return truncateToWidth(label, maxWidth);
	}

	/**
	 * A recorded declaration always wins; otherwise seed from the deterministic
	 * provider priority so the draft reflects the user's configured order instead of
	 * raw catalog iteration. No hardcoded provider fallback: an empty catalog means
	 * there is nothing to generate tiers from, and the caller refuses entry.
	 */
	#smartRoutingSetup(): AutoroutingSetup {
		const stored = this.#settings.get("task.autorouting.setup");
		if (validateAutoroutingSetup(stored).length === 0 && stored !== undefined) return structuredClone(stored);
		return { schema: 1, providers: [...this.#modelRegistry.autoroutingProviderOrder()] };
	}

	/**
	 * Advisory hint input is the panel's *current draft*, not the persisted setup, so
	 * a user mid-reorder sees drift for what they are actually editing.
	 */
	#providerOrderHintFor(declared: readonly string[]): AutoroutingProviderOrderHint {
		return autoroutingProviderOrderHint(declared, this.#modelRegistry.autoroutingProviderOrder());
	}

	#smartRoutingPreview(setup: AutoroutingSetup): RoutingSettingsPreview {
		if (!this.#smartRoutingPreviewBuilder) {
			throw new Error("Smart-routing preview is unavailable in this selector context.");
		}
		return this.#smartRoutingPreviewBuilder(setup);
	}

	#smartRoutingUnknown(): boolean {
		return this.#smartRoutingStateUnknown || this.#isSmartRoutingStateUnknown?.() === true;
	}

	#smartRoutingIsStale(committedPreview?: RoutingSettingsPreview): boolean {
		if (this.#smartRoutingUnknown()) return false;
		const provenance = this.#settings.get("task.autorouting.provenance");
		if (!provenance) return false;
		try {
			if (validateAutoroutingSetup(this.#smartRoutingSetup()).length > 0) return false;
			const preview = committedPreview ?? this.#smartRoutingPreview(this.#smartRoutingSetup());
			const state = evaluateAutoroutingProvenanceState(provenance, {
				catalogFingerprint: preview.sourceIdentity.catalogFingerprint,
				mapFingerprint: preview.sourceIdentity.mapFingerprint,
				tiers: this.#settings.get("task.autorouting.tiers") ?? {},
			});
			return state.staleMap || state.staleCatalog || state.handEdited;
		} catch {
			return true;
		}
	}

	#smartRoutingReadOnly(): boolean {
		return this.#temporaryOnly || this.#scopedModels.length > 0 || !this.#settings.canWriteDurableConfig();
	}

	#enterSmartRoutingMode(): void {
		if (this.#smartRoutingUnknown()) {
			this.#viewMode = "presets";
			this.#presetLoginHint = "Smart-routing settings are unknown; reload Settings before continuing.";
			this.#renderPresetLanding();
			return;
		}
		if (!this.#smartRoutingPreviewBuilder) {
			if (this.#smartRoutingOnly) {
				this.#onCancelCallback();
				return;
			}
			this.#presetLoginHint = "Smart-routing setup is unavailable in this selector context.";
			this.#renderPresetLanding();
			return;
		}

		const setup = this.#smartRoutingSetup();
		if (setup.providers.length === 0) {
			// Nothing to generate tiers from; refuse entry instead of seeding a guess.
			if (this.#smartRoutingOnly) {
				this.#onCancelCallback();
				return;
			}
			this.#presetLoginHint = "No providers are available to generate routing tiers.";
			this.#renderPresetLanding();
			return;
		}
		const preview = this.#smartRoutingPreview(setup);
		const tiers = normalizeTierMap(this.#settings.get("task.autorouting.tiers"));
		const provenance = this.#settings.get("task.autorouting.provenance");
		this.#viewMode = "smart-routing";
		this.#browseFocused = false;
		this.#smartRoutingPanel = new SmartRoutingPanelComponent({
			setup,
			tiers,
			provenance,
			enabled: this.#settings.get("task.autorouting.enabled") === true,
			effectiveGeneratedSetup: this.#hasEffectiveGeneratedSetup(),
			providerOrderHint: this.#providerOrderHintFor(setup.providers),
			readOnly: this.#smartRoutingReadOnly(),
			isStateUnknown: () => this.#smartRoutingUnknown(),
			stale: this.#smartRoutingIsStale(),
			preview,
			generatePreview: draft => this.#smartRoutingPreview(draft),
			discardPreview: preview => this.#smartRoutingDiscardPreview?.(preview),
			onSelect: async intent => {
				const result = await this.#onSelectCallback({ kind: "smartRouting", intent });
				return result || undefined;
			},
			onCancel: () => (this.#smartRoutingOnly ? this.#onCancelCallback() : this.#switchToPresetMode()),
		});
		this.#headerContainer.clear();
		this.#headerContainer.addChild(new Text(theme.fg("accent", "Smart routing"), 0, 0));
		this.#tabBar = null;
		this.#listContainer.clear();
		this.#listContainer.addChild(this.#smartRoutingPanel);
		this.#requestRender();
	}

	#switchToPresetMode(): void {
		this.#smartRoutingPanel = undefined;
		this.#viewMode = "presets";
		this.#browseFocused = false;
		this.#presetCursor = Math.min(this.#presetCursor, Math.max(0, this.#getPresetRows().length - 1));
		void this.#refreshProviderAuth();
		this.#renderPresetLanding();
		this.#requestRender();
	}

	#hasEffectiveGeneratedSetup(): boolean {
		return (
			this.#settings.get("task.autorouting.setup") !== undefined ||
			this.#settings.get("task.autorouting.provenance") !== undefined ||
			Object.keys(this.#settings.get("task.autorouting.tiers") ?? {}).length > 0
		);
	}

	/** The Settings snapshot cannot be trusted after an unresolved durable rollback. */
	invalidateSmartRoutingState(): void {
		this.#smartRoutingStateUnknown = true;
	}

	markSmartRoutingEffectiveStateUnknown(): void {
		this.#smartRoutingPanel?.markEffectiveStateUnknown();
	}

	refreshSmartRoutingState(committedPreview?: RoutingSettingsPreview): void {
		if (this.#smartRoutingUnknown()) return;
		const panel = this.#smartRoutingPanel;
		if (!panel || this.#viewMode !== "smart-routing") return;
		// Catalog and provider-order reads are advisory after publication. A failure must
		// invalidate the preview, not turn an already committed write into a failure.
		let setup = committedPreview?.setup ?? panel.getDraft();
		let preview = committedPreview;
		let providerOrderHint: AutoroutingProviderOrderHint | undefined;
		try {
			if (!committedPreview) {
				setup = this.#smartRoutingSetup();
				preview = this.#smartRoutingPreview(setup);
			}
			providerOrderHint = this.#providerOrderHintFor(setup.providers);
		} catch {
			if (!committedPreview) {
				if (preview) this.#smartRoutingDiscardPreview?.(preview);
				preview = undefined;
			}
		}
		const effectiveDiffersFromSaved =
			committedPreview !== undefined &&
			(!util.isDeepStrictEqual(this.#settings.get("task.autorouting.setup"), committedPreview.setup) ||
				!util.isDeepStrictEqual(this.#settings.get("task.autorouting.tiers"), committedPreview.tiers) ||
				!util.isDeepStrictEqual(this.#settings.get("task.autorouting.provenance"), committedPreview.provenance));
		panel.refreshState({
			setup,
			tiers: committedPreview?.tiers ?? normalizeTierMap(this.#settings.get("task.autorouting.tiers")),
			provenance: committedPreview?.provenance ?? this.#settings.get("task.autorouting.provenance"),
			effectiveDiffersFromSaved,
			enabled: this.#settings.get("task.autorouting.enabled") === true,
			effectiveGeneratedSetup: this.#hasEffectiveGeneratedSetup(),
			providerOrderHint,
			stale: committedPreview ? false : preview ? this.#smartRoutingIsStale(preview) : false,
			preview,
		});
		this.#requestRender();
	}

	#renderPresetLanding(): void {
		// The roles-first browser renders presets directly from state; rebuilding the
		// legacy containers on every navigation event is wasted work there.
		if (this.#rolesFirst) return;
		this.#headerContainer.clear();
		this.#tabBar = null;
		this.#listContainer.clear();
		for (const line of this.#renderPresetHeaderLines()) {
			this.#headerContainer.addChild(new Text(line, 0, 0));
		}
		for (const line of this.#renderPresetErrorLines()) {
			if (line === "") this.#listContainer.addChild(new Spacer(1));
			else this.#listContainer.addChild(new Text(line, 0, 0));
		}
		const rows = this.#getPresetRows();
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			if (!row) continue;
			this.#listContainer.addChild(new Text(this.#formatPresetRowLine(row, i), 0, 0));
		}
		for (const line of this.#renderPresetLoginHintLines()) {
			if (line === "") this.#listContainer.addChild(new Spacer(1));
			else this.#listContainer.addChild(new Text(line, 0, 0));
		}
		// One-time metered billing notice for the currently selected model (first bind per credential source)
		try {
			const sel = this.#getSelectedItem?.() as any;
			const m = sel?.model as any;
			if (m && this.#viewMode === "models") {
				const bp = this.#billingPathForModel(m);
				if (bp && !(this.#isBillingDismissed?.(bp.dismissKey) ?? false)) {
					this.#listContainer.addChild(new Spacer(1));
					this.#listContainer.addChild(
						new Text(
							theme.fg("warning", `  Billing: ${bp.label} — charges may apply. Press d to dismiss.`),
							0,
							0,
						),
					);
					this.#pendingBillingNoticeKey = bp.dismissKey;
				} else {
					this.#pendingBillingNoticeKey = undefined;
				}
			}
		} catch {}
		const previewProfile = this.#getProfileByName(this.#previewProfileName);
		if (previewProfile) this.#renderPresetPreview(previewProfile);
	}

	#renderPresetHeaderLines(width?: number): string[] {
		const title =
			theme.fg("accent", "Model presets") +
			(this.#rolesFirst ? "" : theme.fg("dim", " · Tab browse · Type to search"));
		const lines = [width === undefined ? title : truncateToWidth(title, width)];
		for (const line of this.#formatCurrentSessionLines()) {
			lines.push(width === undefined ? line : truncateToWidth(line, width));
		}
		return lines;
	}

	#renderPresetErrorLines(width?: number): string[] {
		if (!this.#errorMessage) return [];
		const lines = String(this.#errorMessage)
			.split("\n")
			.map(line => theme.fg("error", width === undefined ? line : truncateToWidth(line, width)));
		lines.push("");
		return lines;
	}

	#renderPresetLoginHintLines(width?: number): string[] {
		if (!this.#presetLoginHint) return [];
		const hint = `  ${this.#presetLoginHint}`;
		return ["", theme.fg("warning", width === undefined ? hint : truncateToWidth(hint, width))];
	}

	#formatPresetRowLine(row: PresetLandingRow, index: number): string {
		const selected = index === this.#presetCursor;
		const focusedSelected = selected && !this.#browseFocused;
		const prefix = focusedSelected ? theme.fg("accent", `${modelCursor()} `) : "  ";
		if (row.kind === "smartRouting") {
			const stale = this.#smartRoutingIsStale();
			const label = this.#smartRoutingUnknown()
				? "Smart routing (unknown)"
				: stale
					? "Smart routing (stale)"
					: "Smart routing setup";
			return `${prefix}${focusedSelected ? theme.fg("accent", label) : label}`;
		}
		if (row.kind === "create") {
			const label = "Create custom preset";
			return `${prefix}${focusedSelected ? theme.fg("accent", label) : label}`;
		}
		if (row.kind === "createUnavailable") {
			return `${prefix}${theme.fg("dim", row.label)}`;
		}
		if (row.kind === "alreadySaved") {
			const presentation = getModelProfilePresentation(row.profile);
			const label = `Already saved as ${presentation.displayName}`;
			return `${prefix}${theme.fg("dim", label)}`;
		}
		if (row.kind === "browse") {
			const label = "Browse all models";
			return `${prefix}${focusedSelected ? theme.fg("accent", label) : label}`;
		}
		if (row.kind === "imageRole") {
			const imageRoleValue = this.#readModelRole("image");
			const current = imageRoleValue
				? Array.isArray(imageRoleValue)
					? imageRoleValue[0]
					: imageRoleValue
				: "No image model set";
			const label = `Image Role: ${current}`;
			return `${prefix}${focusedSelected ? theme.fg("accent", label) : label}`;
		}
		if (row.kind === "group") {
			const authenticated = this.#isPresetGroupUsable(row.profiles);
			const mark = this.#isPresetAvailabilityPending() ? "…" : authenticated ? "✓" : "✗";
			const containsActive =
				this.#activeModelProfile !== undefined &&
				row.profiles.some(profile => profile.name === this.#activeModelProfile);
			const label = `${mark} ${row.groupId}`;
			const renderedLabel = authenticated ? label : theme.fg("dim", label);
			const activeSuffix = containsActive ? theme.fg("muted", " (current)") : "";
			return `${prefix}${renderedLabel}${activeSuffix}`;
		}
		const presentation = getModelProfilePresentation(row.profile);
		const authenticated = this.#isPresetAuthenticated(row.profile);
		const mark = this.#isPresetAvailabilityPending() ? "…" : authenticated ? "✓" : "✗";
		const isActive = row.profile.name === this.#activeModelProfile;
		const label = `  ${mark} ${presentation.displayName}`;
		const renderedLabel = authenticated ? label : theme.fg("dim", label);
		const activeSuffix = isActive ? theme.fg("muted", " (current)") : "";
		return `${prefix}${renderedLabel}${activeSuffix}`;
	}

	#renderPresetRowLines(width: number): string[] {
		return this.#getPresetRows().map((row, index) => truncateToWidth(this.#formatPresetRowLine(row, index), width));
	}

	#formatPresetPreviewRoleLines(profile: ModelProfileDefinition): string[] {
		const lines: string[] = [];
		const scopedCatalog = this.#scopedCatalogReader();
		for (const role of PROFILE_ROLE_PREVIEW_ORDER) {
			const selector = profile.modelMapping[role];
			if (!selector) continue;
			const resolved = resolveModelRoleValue(selector, scopedCatalog(), {
				settings: this.#settings,
				matchPreferences: { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() },
				modelRegistry: this.#modelRegistry,
				aliasIntent: "preset-equivalent",
				credentialSessionId: this.#authSessionId,
			});
			const label = GJC_MODEL_ASSIGNMENT_TARGETS[role].tag ?? role.toUpperCase();
			lines.push(`  ${label}: ${formatClampedModelSelector(selectorHead(selector) ?? "", resolved.model)}`);
		}
		return lines;
	}

	#renderPresetPreviewSections(
		profile: ModelProfileDefinition,
		width?: number,
	): { title: string; roles: string[]; actions: string[]; hintLines: string[] } {
		const fit = (line: string): string => (width === undefined ? line : truncateToWidth(line, width));
		const title = fit(theme.fg("muted", `  Preset preview: ${getModelProfilePresentation(profile).displayName}`));
		const roles = this.#formatPresetPreviewRoleLines(profile).map(fit);
		const actions: string[] = [];
		if (this.#presetScopeMenuOpen) {
			const actionLabels = this.#getPresetScopeLabels(profile);
			for (let i = 0; i < actionLabels.length; i++) {
				const label = actionLabels[i] ?? "";
				const selected = i === this.#presetScopeIndex;
				const focusedSelected = selected && !this.#browseFocused;
				const prefix = focusedSelected ? theme.fg("accent", `${modelCursor()} `) : "  ";
				actions.push(fit(`${prefix}${focusedSelected ? theme.fg("accent", label) : label}`));
			}
		}
		const hintTokens = this.#presetScopeMenuOpen
			? ["↑↓ move", "Enter select", "d set default", "Esc back"]
			: ["Enter choose scope", "d set default", "Esc back"];
		if (!this.#presetScopeMenuOpen && this.#rolesFirst && this.#wideBrowser) hintTokens.push("← Browse");
		const hintLines =
			width === undefined
				? [theme.fg("muted", `  ${hintTokens.join(" · ")}`)]
				: this.#wrapHintText(hintTokens.join(" · "), Math.max(1, width - 2)).map(line => `  ${line}`);
		return { title, roles, actions, hintLines };
	}

	#composePresetPreviewLines(sections: {
		title: string;
		roles: string[];
		actions: string[];
		hintLines: string[];
	}): string[] {
		const lines: string[] = ["", sections.title, ...sections.roles, ""];
		if (sections.actions.length > 0) lines.push(...sections.actions, "");
		lines.push(...sections.hintLines);
		return lines;
	}

	#renderPresetPreviewLines(profile: ModelProfileDefinition, width?: number): string[] {
		return this.#composePresetPreviewLines(this.#renderPresetPreviewSections(profile, width));
	}

	#renderPresetHintLines(width: number): string[] {
		const tokens: string[] = [];
		const row = this.#getSelectedPresetRow();
		if (row) {
			switch (row.kind) {
				case "group":
					tokens.push("Enter expand/collapse");
					if (this.#rolesFirst && this.#wideBrowser) tokens.push("← Browse");
					else tokens.push("→ expand · ← collapse");
					break;
				case "profile":
					tokens.push("Enter preview");
					break;
				case "browse":
					tokens.push("Enter browse all models");
					break;
				case "smartRouting":
					tokens.push("Enter smart routing");
					break;
				case "create":
					tokens.push("Enter create custom preset");
					break;
				case "imageRole":
					tokens.push("Enter image role");
					break;
				case "createUnavailable":
				case "alreadySaved":
					break;
			}
		}
		tokens.push("↑↓ move");
		if (this.#rolesFirst && this.#wideBrowser && row?.kind !== "group") tokens.push("← Browse");
		tokens.push("Tab/Shift+Tab next/prev", "Type to search", "Esc back");
		return this.#wrapHintText(tokens.join(" · "), width);
	}

	#padPresetPaneLines(lines: string[], height: number): string[] {
		if (lines.length >= height) return lines.slice(0, height);
		return [...lines, ...Array.from({ length: height - lines.length }, () => "")];
	}

	#renderPresetPane(width: number, height: number): string[] {
		const paneWidth = Math.max(1, width);
		const paneHeight = Math.max(0, Math.floor(height));
		if (paneHeight === 0) return [];
		const headerLines = this.#renderPresetHeaderLines(paneWidth);
		const errorLines = this.#renderPresetErrorLines(paneWidth);
		const profilesAvailable = (this.#modelRegistry.getModelProfiles?.().size ?? 0) > 0;
		if (!profilesAvailable && this.#isPresetAvailabilityPending()) {
			return this.#padPresetPaneLines(
				[...headerLines, ...errorLines, theme.fg("muted", truncateToWidth("Loading model presets...", paneWidth))],
				paneHeight,
			);
		}
		const loginHintLines = this.#renderPresetLoginHintLines(paneWidth);
		const previewProfile = this.#getProfileByName(this.#previewProfileName);
		let topLines = [...headerLines, ...errorLines];
		if (previewProfile) {
			const sections = this.#renderPresetPreviewSections(previewProfile, paneWidth);
			const fullLines = [...loginHintLines, ...this.#composePresetPreviewLines({ ...sections, hintLines: [] })];
			if (topLines.length + fullLines.length + sections.hintLines.length <= paneHeight) {
				return this.#padPaneLines([...topLines, ...fullLines], paneHeight, paneWidth, sections.hintLines);
			}
			// Prefer the proposed bindings over the current session in a compact preview.
			const loginLines = loginHintLines.filter(line => line.length > 0);
			const previewRows =
				1 + sections.roles.length + sections.actions.length + sections.hintLines.length + loginLines.length;
			const headerBudget = Math.max(0, paneHeight - previewRows - errorLines.length);
			topLines = [...headerLines.slice(0, headerBudget), ...errorLines].slice(0, paneHeight - 1);
			let remaining = paneHeight - topLines.length;
			let visibleActions: string[] = [];
			if (sections.actions.length > 0) {
				const actionCount = Math.min(sections.actions.length, remaining);
				if (actionCount < sections.actions.length) {
					const selected = Math.max(0, Math.min(this.#presetScopeIndex, sections.actions.length - 1));
					const start = Math.max(
						0,
						Math.min(selected - Math.floor(actionCount / 2), sections.actions.length - actionCount),
					);
					visibleActions = sections.actions.slice(start, start + actionCount);
				} else {
					visibleActions = sections.actions;
				}
				remaining -= visibleActions.length;
			}
			let showTitle = false;
			if (remaining > 0) {
				showTitle = true;
				remaining--;
			}
			const visibleLogin = loginLines.slice(0, Math.min(loginLines.length, remaining));
			remaining -= visibleLogin.length;
			const visibleHint = sections.hintLines.slice(0, Math.min(sections.hintLines.length, remaining));
			remaining -= visibleHint.length;
			const visibleRoles = sections.roles.slice(0, Math.min(sections.roles.length, remaining));
			const compactLines = [
				...visibleLogin,
				...(showTitle ? [sections.title] : []),
				...visibleRoles,
				...visibleActions,
			];
			return this.#padPaneLines([...topLines, ...compactLines], paneHeight, paneWidth, visibleHint);
		}
		const rowLines = this.#renderPresetRowLines(paneWidth);
		const hintLines = this.#browseFocused ? [] : this.#renderPresetHintLines(paneWidth);
		if (topLines.length >= paneHeight) {
			if (rowLines.length > 0 && paneHeight > 1) topLines = topLines.slice(0, paneHeight - 1);
			else return this.#padPresetPaneLines(topLines.slice(0, paneHeight), paneHeight);
		}
		const available = paneHeight - topLines.length;
		let bottomLines = [...loginHintLines, ...hintLines];
		if (rowLines.length === 0) {
			bottomLines = bottomLines.slice(0, available);
			return this.#padPaneLines(topLines, paneHeight, paneWidth, bottomLines);
		}
		const maxBottom = Math.max(0, available - 1);
		if (bottomLines.length > maxBottom) bottomLines = bottomLines.slice(0, maxBottom);
		const listHeight = Math.min(rowLines.length, available - bottomLines.length);
		const selectedIndex = Math.max(0, Math.min(this.#presetCursor, rowLines.length - 1));
		const start = Math.max(0, Math.min(selectedIndex - Math.floor(listHeight / 2), rowLines.length - listHeight));
		const visibleRows = rowLines.slice(start, start + listHeight);
		return this.#padPaneLines([...topLines, ...visibleRows], paneHeight, paneWidth, bottomLines);
	}

	#renderPresetPreview(profile: ModelProfileDefinition): void {
		for (const line of this.#renderPresetPreviewLines(profile)) {
			if (line === "") this.#listContainer.addChild(new Spacer(1));
			else this.#listContainer.addChild(new Text(line, 0, 0));
		}
	}

	#formatDiscoveryErrorHint(error: string | undefined): string | undefined {
		if (!error) {
			return undefined;
		}
		const httpMatch = error.match(/^HTTP (\d+) from (.+)$/);
		if (!httpMatch) {
			return undefined;
		}
		const [, statusCode, url] = httpMatch;
		if (statusCode === "404") {
			return `  Discovery endpoint ${url} returned 404. Point baseUrl at the host that serves /models (usually .../v1).`;
		}
		return `  Discovery failed: ${error}`;
	}

	#getProviderEmptyStateMessage(): string | undefined {
		const activeProviderId = this.#getActiveProviderId();
		if (!activeProviderId || this.#searchInput.getValue().trim()) {
			return undefined;
		}
		const state = this.#modelRegistry.getProviderDiscoveryState(activeProviderId);
		if (!state) {
			return undefined;
		}
		const age = this.#formatDiscoveryAge(state.fetchedAt);
		switch (state.status) {
			case "cached":
				return age
					? `  Using cached model list from ${age}. Live refresh is still pending.`
					: "  Using cached model list. Live refresh is still pending.";
			case "unavailable":
				return (
					this.#formatDiscoveryErrorHint(state.error) ??
					(age ? `  Provider unavailable. Using cached model list from ${age}.` : "  Provider unavailable.")
				);
			case "unauthenticated":
				return "  Provider requires authentication before discovery. Use /provider login or /login for OAuth/subscription providers, or /provider add for API-compatible providers.";
			case "idle":
				return "  Provider has not been refreshed yet.";
			case "empty":
				return "  Discovery succeeded but returned 0 models. Check that /models returns { data: [{ id }] }.";
			case "ok":
				return undefined;
		}
	}

	#updateList(): void {
		this.#listContainer.clear();
		if (this.#getActiveTabId() === ROLES_TAB) return;
		const isCanonicalTab = this.#isCanonicalTab();
		const modelSelectedIndex = this.#selectedIndex;
		const visibleItems = isCanonicalTab ? this.#filteredCanonicalModels : this.#filteredModels;

		if (this.#rolesFirst) {
			if (this.#pendingThinkingChoice) return this.#renderThinkingMenu(this.#pendingThinkingChoice);
			if (this.#pendingActionItem) return this.#renderActionMenu(this.#pendingActionItem);
		}
		const maxVisible = this.#browserPageSize;
		const startIndex = Math.max(
			0,
			Math.min(modelSelectedIndex - Math.floor(maxVisible / 2), visibleItems.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, visibleItems.length);

		const showProvider = !this.#getActiveProviderId();
		const providerDimState = new Map<string, { dimmed: boolean; checking: boolean }>();
		const getProviderDimState = (providerId: string): { dimmed: boolean; checking: boolean } => {
			const cached = providerDimState.get(providerId);
			if (cached) return cached;
			const auth = this.#providerDisplayState(providerId);
			const state = { dimmed: auth !== "valid", checking: auth === "checking" };
			providerDimState.set(providerId, state);
			return state;
		};

		// Show visible slice of filtered models
		for (let i = startIndex; i < endIndex; i++) {
			const item = visibleItems[i];
			if (!item) continue;
			const canonicalItem = isCanonicalTab ? (item as CanonicalModelItem) : undefined;
			const providerItem = isCanonicalTab ? undefined : (item as ModelItem);

			const isSelected = i === this.#selectedIndex && !this.#browseFocused;
			const providerDim = getProviderDimState(item.model.provider);

			// Keep role colors stable across selection changes.
			const roleBadgeTokens: string[] = [];
			// Whether a non-subagent (modelRoles) badge on the CURRENT model row already
			// rendered the current-model EFFECTIVE glyph. Only that case should suppress
			// the standalone current glyph below — a subagent-only match must NOT, since
			// subagent badges reflect the subagent tier, not the current model.
			let currentModelEffectiveGlyphRendered = false;
			for (const role of GJC_MODEL_ASSIGNMENT_TARGET_IDS) {
				const roleInfo = GJC_MODEL_ASSIGNMENT_TARGETS[role];
				const assigned = this.#roles[role];
				if (roleInfo.tag && assigned && modelsAreEqual(assigned.model, item.model)) {
					const badge = roleBadge(role);
					const thinkingLabel = getThinkingLevelMetadata(assigned.thinkingLevel, item.model).label;

					// Subagent roles (task.agentModelOverrides) run under task.serviceTier,
					// so their ⚡ uses the effective subagent tier. A non-subagent
					// (modelRoles) badge on the CURRENT model row uses the current-model
					// effective predicate so a provider auto-disable hides the glyph;
					// other modelRoles rows show pure intent.
					const isSubagentRole = roleInfo.settingsPath === "task.agentModelOverrides";
					const isCurrentRow = this.#currentModel !== undefined && modelsAreEqual(this.#currentModel, item.model);
					const supportsServiceTier = modelSupportsServiceTier(assigned.model);
					const supportsUltrafastTier = modelSupportsUltrafastTier(assigned.model);
					const roleUltrafast = isSubagentRole
						? this.#isUltrafastForSubagentProvider(assigned.model.provider, supportsUltrafastTier)
						: isCurrentRow
							? this.#isCurrentModelUltrafastActive()
							: this.#isUltrafastForProvider(assigned.model.provider, supportsUltrafastTier);
					const roleFast = isSubagentRole
						? this.#isFastForSubagentProvider(assigned.model.provider, supportsServiceTier)
						: isCurrentRow
							? this.#isCurrentModelFastModeActive()
							: this.#isFastForProvider(assigned.model.provider, supportsServiceTier);
					if ((roleUltrafast || roleFast) && isCurrentRow && !isSubagentRole) {
						currentModelEffectiveGlyphRendered = true;
					}
					const fastSuffix = roleUltrafast ? ` ${theme.icon.ultrafast}` : roleFast ? ` ${theme.icon.fast}` : "";
					roleBadgeTokens.push(`${badge} ${theme.fg("dim", `(${thinkingLabel})`)}${fastSuffix}`);
				}
			}
			// Active/current non-role row: show the fast glyph on the session's current
			// model row. Suppress only when a non-subagent current-row badge already
			// rendered the current-model effective glyph (duplicate-glyph guard) — a
			// subagent-only match must not hide the current model's own indicator.
			if (
				!currentModelEffectiveGlyphRendered &&
				this.#currentModel !== undefined &&
				modelsAreEqual(this.#currentModel, item.model)
			) {
				if (this.#isCurrentModelUltrafastActive()) {
					roleBadgeTokens.push(theme.icon.ultrafast);
				} else if (this.#isCurrentModelFastModeActive()) {
					roleBadgeTokens.push(theme.icon.fast);
				}
			}
			const billingLabel = this.#billingPathForModel(item.model)?.label;
			if (billingLabel) roleBadgeTokens.push(theme.fg("warning", `[${billingLabel}]`));
			const badgeText = roleBadgeTokens.length > 0 ? ` ${roleBadgeTokens.join(" ")}` : "";
			const displayId = sanitizeDisplayLine(item.id);
			const displayProvider = sanitizeDisplayLine(item.model.provider);
			const displayModelId = sanitizeDisplayLine(item.model.id);
			const displayProviderPrefix = sanitizeDisplayLine(this.#providerRowPrefix(providerItem?.provider ?? ""));
			const displayProviderItemId = sanitizeDisplayLine(providerItem?.id ?? item.id);

			let line = "";
			if (providerDim.dimmed) {
				const prefix = isSelected ? theme.fg("accent", `${modelCursor()} `) : "  ";
				let content = isCanonicalTab
					? `${displayId} [${canonicalItem?.variantCount ?? 0}] -> ${displayProvider}/${displayModelId}${badgeText}`
					: showProvider
						? `${displayProviderPrefix}/${displayProviderItemId}${badgeText}`
						: `${displayId}${badgeText}`;
				if (this.#currentModel && modelsAreEqual(this.#currentModel, item.model)) content += " · current";
				if (this.#pinnedCompare && modelsAreEqual(this.#pinnedCompare, item.model)) content += " · pinned";
				if (providerDim.checking) content += " …";
				line = `${prefix}${theme.fg("dim", content)}`;
			} else if (isSelected) {
				const prefix = theme.fg("accent", `${modelCursor()} `);
				if (isCanonicalTab) {
					const variants = theme.fg("dim", ` [${canonicalItem?.variantCount ?? 0}]`);
					const backing = theme.fg("dim", ` -> ${displayProvider}/${displayModelId}`);
					line = `${prefix}${theme.fg("accent", displayId)}${variants}${backing}${badgeText}`;
				} else if (showProvider) {
					const providerPrefix = theme.fg("dim", `${displayProviderPrefix}/`);
					line = `${prefix}${providerPrefix}${theme.fg("accent", displayProviderItemId)}${badgeText}`;
				} else {
					line = `${prefix}${theme.fg("accent", displayId)}${badgeText}`;
				}
			} else {
				const prefix = "  ";
				if (isCanonicalTab) {
					const variants = theme.fg("dim", ` [${canonicalItem?.variantCount ?? 0}]`);
					const backing = theme.fg("dim", ` -> ${displayProvider}/${displayModelId}`);
					line = `${prefix}${displayId}${variants}${backing}${badgeText}`;
				} else if (showProvider) {
					const providerPrefix = theme.fg("dim", `${displayProviderPrefix}/`);
					line = `${prefix}${providerPrefix}${displayProviderItemId}${badgeText}`;
				} else {
					line = `${prefix}${displayId}${badgeText}`;
				}
			}

			if (!providerDim.dimmed) {
				if (this.#currentModel && modelsAreEqual(this.#currentModel, item.model))
					line += theme.fg("success", " · current");
				if (this.#pinnedCompare && modelsAreEqual(this.#pinnedCompare, item.model)) {
					line += theme.fg("dim", " · pinned");
				}
			}
			this.#listContainer.addChild({ invalidate() {}, render: width => [truncateToWidth(line, width)] });
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < visibleItems.length) {
			const scrollInfo = theme.fg("muted", `  (${this.#selectedIndex + 1}/${visibleItems.length})`);
			this.#listContainer.addChild(
				this.#rolesFirst
					? { invalidate() {}, render: width => [truncateToWidth(scrollInfo, width)] }
					: new Text(scrollInfo, 0, 0),
			);
		}

		if (this.#roleNotice) {
			this.#listContainer.addChild(
				this.#rolesFirst
					? {
							invalidate() {},
							render: width => [theme.fg("warning", truncateToWidth(this.#roleNotice, width))],
						}
					: new Text(theme.fg("warning", this.#roleNotice), 0, 0),
			);
		}

		// Show error message or "no results" if empty
		if (this.#errorMessage) {
			const errorLines = String(this.#errorMessage).split("\n");
			for (const line of errorLines) {
				if (this.#rolesFirst) {
					this.#listContainer.addChild({
						invalidate() {},
						render: width => [theme.fg("error", truncateToWidth(line, width))],
					});
				} else {
					this.#listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
				}
			}
		} else if (visibleItems.length === 0) {
			const statusMessage = this.#getProviderEmptyStateMessage();
			const noResults = statusMessage ?? `  No matching models. ${formatModelOnboardingInlineHint()}`;
			if (this.#rolesFirst) {
				this.#listContainer.addChild({
					invalidate() {},
					render: width => [theme.fg("muted", truncateToWidth(noResults, width))],
				});
			} else {
				this.#listContainer.addChild(new Text(theme.fg("muted", noResults), 0, 0));
			}
		} else {
			const selected = visibleItems[modelSelectedIndex];
			if (!selected) {
				return;
			}
			this.#appendModelDetailLines(selected, isCanonicalTab);
			if (this.#pendingThinkingChoice) this.#renderThinkingMenu(this.#pendingThinkingChoice);
			else if (this.#pendingActionItem) this.#renderActionMenu(this.#pendingActionItem);
		}
	}

	#appendModelDetailLines(selected: ModelItem | CanonicalModelItem, isCanonicalTab: boolean): void {
		this.#listContainer.addChild(new Spacer(1));
		const suffix = isCanonicalTab
			? ` (${sanitizeDisplayLine(selected.model.provider)}/${sanitizeDisplayLine(selected.model.id)}, ${(selected as CanonicalModelItem).variantCount} variants)`
			: "";
		const detail = `  Model Name: ${sanitizeDisplayLine(selected.model.name)}${suffix}`;
		this.#listContainer.addChild({
			invalidate() {},
			render: width => [theme.fg("muted", truncateToWidth(detail, width))],
		});
		const levels = this.#temporaryOnly ? getSelectableThinkingLevels(selected.model) : [];
		const effort = levels.map(level => (level === this.#pickerEffort ? `[${level}]` : level)).join(" ");
		const contextLine = `  Context ${selected.model.contextWindow} · Output ${selected.model.maxTokens}${effort ? ` · ${effort}` : ""}`;
		this.#listContainer.addChild({
			invalidate() {},
			render: width => [theme.fg("dim", truncateToWidth(contextLine, width))],
		});
		const detailNumber = (value: number): string =>
			Number.isFinite(value) && value >= 0 ? String(value) : "unknown";
		const formatRate = (model: Model): string => {
			try {
				const rate = this.#roleRate(model);
				return rate !== null && Number.isFinite(rate) && rate >= 0 ? `${rate.toFixed(1)} tok/s` : "unknown";
			} catch {
				return "unknown";
			}
		};
		const costSummary = (model: Model): string => {
			if (!model.cost) return "unavailable";
			return `$/1M in ${detailNumber(model.cost.input)} out ${detailNumber(model.cost.output)} · Cache R ${detailNumber(model.cost.cacheRead)} W ${detailNumber(model.cost.cacheWrite)}`;
		};
		const addDetailLine = (text: string, color: "dim" | "muted" | "warning" = "dim"): void => {
			this.#listContainer.addChild({
				invalidate() {},
				render: width => [theme.fg(color, truncateToWidth(text, width))],
			});
		};
		addDetailLine(`  Catalog ${costSummary(selected.model)}`);
		addDetailLine(`  Session output: ${formatRate(selected.model)}`);
		if (this.#imageInputFilter || this.#reasoningFilter) {
			const filters = [
				this.#imageInputFilter ? "image input" : undefined,
				this.#reasoningFilter ? "reasoning" : undefined,
			].filter(Boolean);
			addDetailLine(`  Filters: ${filters.join(" · ")}`, "warning");
		}
		if (this.#pinnedCompare) {
			const pinned = this.#pinnedCompare;
			addDetailLine(
				`  Pinned comparison: ${sanitizeDisplayLine(modelIdentity(pinned)).replace(/\s+/g, " ").trim()}`,
			);
			addDetailLine(`  Pinned ${costSummary(pinned)}`);
			addDetailLine(
				`  Pinned context ${detailNumber(pinned.contextWindow)} · max output ${detailNumber(pinned.maxTokens)} · Session ${formatRate(pinned)}`,
			);
		}
	}

	#renderActionMenu(item: ModelItem | CanonicalModelItem): void {
		this.#listContainer.addChild(new Spacer(1));
		this.#listContainer.addChild(
			new Text(theme.fg("muted", `  Action for: ${sanitizeDisplayLine(item.model.id)}`), 0, 0),
		);
		if (getMiniMaxThinkingMode(item.model) === "always-on") {
			this.#listContainer.addChild(
				new Text(theme.fg("muted", "  Reasoning: always on; effort control is unsupported"), 0, 0),
			);
		}
		this.#listContainer.addChild(new Spacer(1));
		const actionCount = this.#getActionCount(item.model);
		this.#selectedMenuChild = this.#listContainer.children.length + this.#selectedActionIndex;
		for (let i = 0; i < actionCount; i++) {
			const prefix = i === this.#selectedActionIndex ? theme.fg("accent", `${modelCursor()} `) : "  ";
			const role = GJC_MODEL_ASSIGNMENT_TARGET_IDS[i];
			const label = role
				? `Set as ${GJC_MODEL_ASSIGNMENT_TARGETS[role].tag ?? role.toUpperCase()} (${GJC_MODEL_ASSIGNMENT_TARGETS[role].name}) — now: ${this.#formatRoleBinding(role)}`
				: i === GJC_MODEL_ASSIGNMENT_TARGET_IDS.length
					? "Set for all role agents"
					: "Set for all targets";
			this.#listContainer.addChild(
				new Text(`${prefix}${i === this.#selectedActionIndex ? theme.fg("accent", label) : label}`, 0, 0),
			);
		}
	}

	/**
	 * Describe what a role currently points at so the assignment menu can show the
	 * existing binding inline. Without it the role rows carry no binding and the
	 * only way to learn a role's model is to scan the whole (800+ entry) model list
	 * for role badges.
	 */
	#formatRoleBinding(role: GjcModelAssignmentTargetId): string {
		return this.#formatRoleBindingFor({
			name: role,
			path: GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath,
		});
	}

	#formatRoleBindingFor(role: ModelRoleTarget, maxWidth = ROLE_BINDING_MAX_WIDTH, color?: ThemeColor): string {
		if (role.path === "modelRoles" && role.name === "default") {
			const view = this.#currentDefaultRoleView();
			if (this.#defaultRoleView !== undefined || view.savedHead !== undefined || view.relation === "cleared") {
				if (view.displayModel !== undefined) {
					const formatted = this.#formatDefaultRoleLabel(view, maxWidth, color);
					if (formatted) return formatted;
				}
				if (view.relation === "cleared") return "cleared";
				if (view.savedHead !== undefined) {
					const displayed = truncateToWidth(cleanRoleText(view.savedHead).replace(/\s+/g, " ").trim(), maxWidth);
					return `${displayed} (unavailable)`;
				}
			}
		}
		const savedSessionDefault =
			role.path === "modelRoles" && role.name === "default" ? this.#savedDefaultChain() : undefined;
		const configured =
			savedSessionDefault ??
			(role.path === "modelRoles" && role.name === "default" && !this.#activeModelProfile
				? this.#settings.getGlobal("modelRoles")?.default
				: role.path === "modelRoles"
					? this.#readModelRole(role.name)
					: this.#taskAgentModelOverrides()[role.name]);
		const selectors = normalizeModelSelectorValue(configured);
		const head = selectors[0];
		const assigned = this.#roles[role.name];
		if (!head) {
			if (assigned) return this.#formatAssignedModelLabel(assigned.model, assigned.thinkingLevel, maxWidth, color);
			return role.name === "default" ? "unset" : "inherits default";
		}
		const inheritedThinkingLevel = getDefaultAliasThinkingLevel(head);
		const isInheritedAlias = head === "pi/default" || inheritedThinkingLevel !== undefined;
		// A role agent pinned to the `pi/default` alias inherits whatever the default
		// resolves to. Classify that before the resolved lookup: the alias itself resolves
		// to the default's model, which would otherwise render as a concrete id and hide the
		// inheritance. A fallback chain merely headed by the alias is NOT inherited —
		// resolution can advance to a tail entry — so it falls through to the resolved
		// binding below.
		if (role.name !== "default" && selectors.length === 1 && isInheritedAlias) {
			return inheritedThinkingLevel ? `inherits default (${inheritedThinkingLevel})` : "inherits default";
		}
		if (assigned) return this.#formatAssignedModelLabel(assigned.model, assigned.thinkingLevel, maxWidth, color);
		// Configured selectors are permissively validated, so bound and sanitize the raw
		// value before it reaches the terminal.
		const displayed = truncateToWidth(sanitizeDisplayLine(head).replace(/\s+/g, " ").trim(), maxWidth);
		return `${displayed} (unavailable)`;
	}

	#formatRoleChainEntry(role: ModelRoleTarget, index: number, maxWidth: number, color: ThemeColor): string {
		const raw = this.#effectiveRoleChain(role)[index];
		if (!raw) return role.name === "default" ? "unset" : "inherits default";
		const allModels = this.#modelRegistry.getAll(this.#authSessionId);
		const resolved = resolveModelRoleValue(raw, allModels, {
			settings: this.#modelRoleSettings(),
			matchPreferences: { usageOrder: this.#settings.getStorage()?.getModelUsageOrder() },
			modelRegistry: this.#modelRegistry,
			aliasIntent: this.#activeModelProfile ? "preset-equivalent" : undefined,
			credentialSessionId: this.#authSessionId,
		});
		if (resolved.model) {
			return this.#formatAssignedModelLabel(
				resolved.model,
				resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined
					? resolved.thinkingLevel
					: ThinkingLevel.Inherit,
				maxWidth,
				color,
			);
		}
		const displayed = truncateToWidth(cleanRoleText(raw).replace(/\s+/g, " ").trim(), maxWidth);
		return `${displayed} (unavailable)`;
	}

	#renderThinkingMenu(choice: PendingThinkingChoice): void {
		const targetLabel = choice.roles
			? choice.roles.includes("default")
				? "all targets"
				: "all role agents"
			: choice.role === null
				? "temporary model"
				: GJC_MODEL_ASSIGNMENT_TARGETS[choice.role].name;
		// Show the highlighted reasoning level — never the model id (that mislabel
		// made "Reasoning for Default: gpt-5.6-luna" look like a level).
		const selectedLevel = choice.levels[this.#selectedThinkingIndex];
		const selectedLevelLabel = selectedLevel ? getThinkingLevelMetadata(selectedLevel, choice.item.model).label : "—";
		this.#listContainer.addChild(new Spacer(1));
		this.#listContainer.addChild(
			new Text(theme.fg("muted", `  Reasoning for ${targetLabel}: ${selectedLevelLabel}`), 0, 0),
		);
		this.#listContainer.addChild(new Spacer(1));
		this.#selectedMenuChild = this.#listContainer.children.length + this.#selectedThinkingIndex;
		for (let i = 0; i < choice.levels.length; i++) {
			const level = choice.levels[i];
			const metadata = getThinkingLevelMetadata(level, choice.item.model);
			const prefix = i === this.#selectedThinkingIndex ? theme.fg("accent", `${modelCursor()} `) : "  ";
			const label = `${metadata.label} — ${metadata.description}`;
			this.#listContainer.addChild(
				new Text(`${prefix}${i === this.#selectedThinkingIndex ? theme.fg("accent", label) : label}`, 0, 0),
			);
		}
	}

	#getCurrentRoleThinkingLevel(role: string): ThinkingLevel {
		return this.#roles[role]?.thinkingLevel ?? ThinkingLevel.Inherit;
	}
	#getActionCount(_model: Model): number {
		return GJC_MODEL_ASSIGNMENT_TARGET_IDS.length + 2;
	}

	#getSelectedItem(): ModelItem | CanonicalModelItem | undefined {
		return this.#isCanonicalTab()
			? this.#filteredCanonicalModels[this.#selectedIndex]
			: this.#filteredModels[this.#selectedIndex];
	}

	render(width: number): string[] {
		// The service does not notify the TUI: observe shared invalidation on the next render.
		if (this.#viewMode === "presets" && this.#smartRoutingUnknown() && !this.#smartRoutingStateUnknown) {
			this.#smartRoutingStateUnknown = true;
			this.#renderPresetLanding();
		}
		if (this.#rolesFirst && this.#viewMode === "presets") return this.#renderBrowser(width);
		if (this.#viewMode === "models" && this.#tabBar) return this.#renderBrowser(width);
		return super.render(width);
	}

	#canFocusBrowseRail(): boolean {
		return this.#rolesFirst && this.#wideBrowser && !this.#temporaryOnly && !this.#smartRoutingOnly;
	}

	#resetPresetPreview(): void {
		this.#previewProfileName = undefined;
		this.#presetScopeMenuOpen = false;
		this.#presetScopeIndex = 0;
		this.#presetLoginHint = undefined;
	}

	#openPresetsFromBrowser(focusContent: boolean, preserveRoleEdit = false): void {
		if (!preserveRoleEdit) this.#clearRoleEditState();
		this.#searchScopeOriginTabId = undefined;
		this.#rememberModelSelection();
		this.#smartRoutingPanel = undefined;
		const wasPresets = this.#viewMode === "presets";
		this.#viewMode = "presets";
		if (this.#rolesFirst) this.#updateTabBar();
		this.#clampPresetCursor();
		if (focusContent) this.#browseFocused = false;
		this.#renderPresetLanding();
		this.#requestRender();
		if (wasPresets) {
			void this.#refreshProviderAuth();
		} else {
			void this.#initializePresetLanding();
		}
	}

	#previewBrowseItem(index: number): void {
		const items = this.#browseItems();
		if (items.length === 0) return;
		const target = items[((index % items.length) + items.length) % items.length];
		if (!target) return;
		this.#searchScopeOriginTabId = undefined;
		this.#cancelPendingRoleClear();
		if (target.tab === "presets") {
			if (this.#viewMode !== "presets") this.#openPresetsFromBrowser(false, true);
			else this.#requestRender();
			return;
		}
		const targetTab = this.#providers[target.tab];
		if (!targetTab) return;
		// Showing the Roles list ends any role picking flow, even when previewing it.
		if (targetTab.id === ROLES_TAB) this.#clearRoleEditState();
		if (this.#viewMode === "models" && this.#activeTabIndex === target.tab) {
			this.#requestRender();
			return;
		}
		const wasPresets = this.#viewMode === "presets";
		this.#rememberModelSelection();
		this.#viewMode = "models";
		this.#smartRoutingPanel = undefined;
		this.#activeTabIndex = target.tab;
		this.#pickerEffort = undefined;
		if (this.#catalogLoaded) {
			// Presets can sit open while provider auth/catalog changes; re-materialize
			// the latest model list before presenting the returned provider view.
			if (wasPresets && this.#refreshCatalogView()) {
				const refreshedIndex = this.#providers.findIndex(tab => tab.id === targetTab.id);
				const fallbackIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
				this.#activeTabIndex = refreshedIndex >= 0 ? refreshedIndex : fallbackIndex >= 0 ? fallbackIndex : 0;
				this.#applyTabFilter();
			}
			this.#presentCatalogView();
			this.#restoreModelSelection(this.#getActiveTabId());
			this.#updateList();
			this.#requestRender();
		} else {
			this.#selectedIndex = 0;
			void this.#initializeCatalogView();
			this.#requestRender();
		}
	}

	#focusBrowseContent(action: "open" | "back"): void {
		if (!this.#browseFocused) return;
		this.#browseFocused = false;
		if (this.#viewMode === "presets") {
			this.#clearRoleEditState();
			this.#requestRender();
			return;
		}
		if (action === "open" && this.#viewMode === "models" && this.#getActiveTabId() === ROLES_TAB) {
			this.#returnToRoles();
			return;
		}
		this.#requestRender();
		if (this.#viewMode === "models") this.#refreshSelectedProviderInBackground();
	}

	#handleBrowseRailInput(keyData: string): boolean {
		if (this.#isSearchPasteInput(keyData)) {
			this.#startSearchFromBrowseRail(keyData);
			return true;
		}
		const bindings = getKeybindings();
		if (matchesKey(keyData, "escape")) {
			this.#focusBrowseContent("back");
			return true;
		}
		if (bindings.matches(keyData, "tui.select.cancel")) {
			this.#onCancelCallback();
			return true;
		}
		if (matchesKey(keyData, "f2")) {
			this.#openPresetsFromBrowser(true);
			return true;
		}
		if (matchesKey(keyData, "left")) return true;
		if (
			matchesKey(keyData, "right") ||
			bindings.matches(keyData, "tui.select.confirm") ||
			keyData === "\n" ||
			keyData === "\r" ||
			matchesKey(keyData, "enter") ||
			matchesKey(keyData, "return")
		) {
			this.#focusBrowseContent("open");
			return true;
		}
		const items = this.#browseItems();
		if (items.length === 0) return true;
		const up = bindings.matches(keyData, "tui.select.up") || matchesKey(keyData, "up");
		const down = bindings.matches(keyData, "tui.select.down") || matchesKey(keyData, "down");
		const pageUp = bindings.matches(keyData, "tui.select.pageUp");
		const pageDown = bindings.matches(keyData, "tui.select.pageDown");
		if (up || down) {
			const current = this.#browseIndex(items);
			this.#previewBrowseItem(current + (up ? -1 : 1));
			return true;
		}
		if (pageUp || pageDown) {
			const current = this.#browseIndex(items);
			const next = Math.min(
				items.length - 1,
				Math.max(0, current + (pageUp ? -this.#railPageSize : this.#railPageSize)),
			);
			if (next !== current) this.#previewBrowseItem(next);
			return true;
		}
		const printableText = extractPrintableText(keyData);
		const isSpace = matchesKey(keyData, "space") || printableText === " ";
		if (printableText !== undefined && !isSpace) {
			// Typing always searches all models, even while the wide Browse rail has focus.
			this.#startSearchFromBrowseRail(keyData);
			return true;
		}
		return true;
	}

	#startSearchFromBrowseRail(keyData: string): void {
		this.#browseFocused = false;
		if (this.#viewMode === "presets") {
			// Presets preview from the rail preserves the role edit target; carry it into search.
			this.#switchToModelMode(undefined, { preserveRoleEdit: true });
		} else if (this.#viewMode !== "models") {
			return;
		} else if (!this.#isScopedGlobalSearchTab() && this.#getActiveTabId() !== ALL_TAB) {
			const allIndex = this.#providers.findIndex(tab => tab.id === ALL_TAB);
			if (allIndex >= 0) this.#activateTabIndex(allIndex);
		}
		this.#handleSearchInput(keyData);
	}

	#isSearchPasteInput(keyData: string): boolean {
		return this.#searchInput.hasPendingPasteFrame() || isBracketedPasteStart(keyData);
	}

	#handleSearchInput(keyData: string): void {
		const previous = this.#searchInput.getValue();
		this.#searchInput.handleInput(keyData);
		const value = this.#searchInput.getValue();
		if (previous === value) return;
		if (this.#searchScopeOriginTabId) {
			if (value.trim().length === 0) {
				this.#restoreSearchScope();
				this.#selectedIndex = 0;
				this.#pickerEffort = undefined;
				this.#filterModels(value, this.#selectionByTab.get(this.#getActiveTabId()));
				return;
			}
		} else if (value.trim().length > 0 && this.#isScopedGlobalSearchTab()) {
			this.#beginScopedGlobalSearch(this.#getActiveTabId());
		}
		this.#selectedIndex = 0;
		this.#pickerEffort = undefined;
		this.#filterModels(value);
	}

	handleInput(keyData: string): void {
		if (this.#roleSaving) return;
		if (this.#searchInput.hasPendingPasteFrame()) {
			this.#handleSearchInput(keyData);
			return;
		}
		if (this.#pendingRoleClear && !matchesKey(keyData, "backspace")) {
			this.#cancelPendingRoleClear();
			this.#requestRender();
		}
		if (
			this.#viewMode === "presets" &&
			this.#previewProfileName &&
			!this.#getProfileByName(this.#previewProfileName)
		) {
			this.#resetPresetPreview();
			this.#clampPresetCursor();
		}
		if (this.#viewMode === "smart-routing") {
			if (this.#smartRoutingPanel) {
				this.#smartRoutingPanel.handleInput(keyData);
			} else if (getKeybindings().matches(keyData, "tui.select.cancel")) {
				this.#onCancelCallback();
			}
			return;
		}
		if (this.#assignmentState === "assigning") {
			if (getKeybindings().matches(keyData, "tui.select.cancel")) {
				this.#closeAfterAssignment = true;
			}
			return;
		}
		if (this.#pendingThinkingChoice) {
			this.#handleThinkingMenuInput(keyData);
			return;
		}
		if (this.#pendingActionItem) {
			this.#handleActionMenuInput(keyData);
			return;
		}

		// Activation and PageDown can arrive together before the deferred first frame.
		if (this.#rolesFirst && !this.#browserMeasured && (this.#viewMode === "models" || this.#browseFocused)) {
			const keys = getKeybindings();
			if (keys.matches(keyData, "tui.select.pageUp") || keys.matches(keyData, "tui.select.pageDown")) {
				this.#renderRolesFirstBrowser(this.#tui.terminal?.columns || 80);
			}
		}
		const canBrowse = this.#canFocusBrowseRail();
		if (canBrowse && !this.#browseFocused && this.#viewMode === "models" && matchesKey(keyData, "right")) {
			if (this.#getActiveTabId() !== ROLES_TAB) this.#searchInput.handleInput(keyData);
			return;
		}
		if (!canBrowse) this.#browseFocused = false;
		if (
			this.#rolesFirst &&
			!this.#wideBrowser &&
			!this.#temporaryOnly &&
			!this.#smartRoutingOnly &&
			this.#newRoleName === undefined &&
			!this.#presetScopeMenuOpen
		) {
			const tabCycle = matchesKey(keyData, "tab") || matchesKey(keyData, "shift+tab");
			const arrowCycle =
				this.#viewMode === "models" && (matchesKey(keyData, "left") || matchesKey(keyData, "right"));
			if (tabCycle || arrowCycle) {
				const forward = matchesKey(keyData, "tab") || matchesKey(keyData, "right");
				this.#previewBrowseItem(this.#browseIndex() + (forward ? 1 : -1));
				if (this.#viewMode === "models" && this.#getActiveProviderId()) {
					this.#refreshSelectedProviderInBackground();
				}
				return;
			}
		}
		if (
			canBrowse &&
			this.#newRoleName === undefined &&
			!this.#presetScopeMenuOpen &&
			(matchesKey(keyData, "tab") || matchesKey(keyData, "shift+tab"))
		) {
			// Tab/Shift+Tab preview the next category; showing Roles ends any active role picker.
			this.#previewBrowseItem(this.#browseIndex() + (matchesKey(keyData, "tab") ? 1 : -1));
			if (!this.#browseFocused && this.#viewMode === "models" && this.#getActiveProviderId()) {
				this.#refreshSelectedProviderInBackground();
			}
			return;
		}
		if (canBrowse && this.#browseFocused) {
			if (this.#handleBrowseRailInput(keyData)) return;
		} else if (
			canBrowse &&
			this.#newRoleName === undefined &&
			!this.#presetScopeMenuOpen &&
			matchesKey(keyData, "left")
		) {
			this.#browseFocused = true;
			this.#requestRender();
			return;
		}
		if (
			this.#viewMode === "models" &&
			!this.#temporaryOnly &&
			this.#newRoleName === undefined &&
			!this.#presetScopeMenuOpen &&
			matchesKey(keyData, "f2")
		) {
			this.#openPresetsFromBrowser(true);
			return;
		}

		if (this.#viewMode === "presets") {
			this.#handlePresetLandingInput(keyData);
			return;
		}

		if (this.#temporaryOnly && (matchesKey(keyData, "alt+left") || matchesKey(keyData, "alt+right"))) {
			const item = this.#getSelectedItem();
			if (!item) return;
			const levels = getSelectableThinkingLevels(item.model);
			if (!levels.length) return;
			const index =
				this.#pickerEffort === undefined
					? this.#getInitialThinkingChoiceIndex(item, levels)
					: levels.indexOf(this.#pickerEffort);
			this.#pickerEffort =
				levels[Math.max(0, Math.min(levels.length - 1, index + (matchesKey(keyData, "alt+left") ? -1 : 1)))];
			this.#updateList();
			return;
		}

		if (this.#getActiveTabId() === ROLES_TAB) {
			const bindings = getKeybindings();
			const isUp = bindings.matches(keyData, "tui.select.up");
			const isDown = bindings.matches(keyData, "tui.select.down");
			const isPageUp = bindings.matches(keyData, "tui.select.pageUp");
			const isPageDown = bindings.matches(keyData, "tui.select.pageDown");
			const isConfirm = bindings.matches(keyData, "tui.select.confirm") || keyData === "\n" || keyData === "\r";
			const isCancel = bindings.matches(keyData, "tui.select.cancel") || matchesKey(keyData, "escape");
			const isBackspace = matchesKey(keyData, "backspace");
			const printableText = extractPrintableText(keyData);
			const isSpace = matchesKey(keyData, "space") || printableText === " ";
			const isShiftUp = matchesKey(keyData, "shift+up");
			const isShiftDown = matchesKey(keyData, "shift+down");
			const isAltLeft = matchesKey(keyData, "alt+left");
			const isAltRight = matchesKey(keyData, "alt+right");
			if (this.#newRoleName !== undefined) {
				if (isBackspace) {
					this.#newRoleName = this.#newRoleName.slice(0, -1);
					this.#requestRender();
				} else if (isCancel) {
					this.#newRoleName = undefined;
					this.#roleNotice = "";
					this.#requestRender();
				} else if (isConfirm) {
					const name = this.#newRoleName;
					if (
						!/^[a-z][a-z0-9_-]*$/.test(name) ||
						name in Object.prototype ||
						this.#roleDescriptors().some(role => role.name === name)
					) {
						this.#roleNotice = "Choose a unique lowercase name";
						this.#requestRender();
						return;
					}
					this.#newRoleName = undefined;
					this.#roleNotice = "";
					this.#openRoleChainPicker({ name, path: "modelRoles" }, 0, false);
				} else if (
					printableText !== undefined &&
					/^[a-z0-9_-]$/.test(printableText) &&
					this.#newRoleName.length < 32
				) {
					this.#newRoleName += printableText;
					this.#requestRender();
				}
				return;
			}
			if (this.#isSearchPasteInput(keyData)) {
				this.#startRolesSearch(keyData);
				return;
			}
			const entries = this.#roleBrowserRows();
			const selectedIndex = this.#normalizeRoleSelection(entries);
			const selectedRow = entries[selectedIndex];
			const pendingClear = this.#pendingRoleClear;
			if (pendingClear) {
				const selectedModelRow =
					selectedRow?.kind === "model" &&
					modelRoleSelectionKey(selectedRow.role, selectedRow.index) === pendingClear.selectionKey
						? selectedRow
						: undefined;
				if (isBackspace && selectedModelRow) {
					this.#cancelPendingRoleClear();
					this.#handleRoleRowAction("clear", selectedModelRow, true);
					return;
				}
				this.#cancelPendingRoleClear();
				this.#requestRender();
			}
			if (this.#tabBar?.handleInput(keyData)) {
				this.#roleNotice = "";
				return;
			}
			if (isAltLeft || isAltRight) {
				if (selectedRow?.kind === "compaction") {
					this.#stepCompactionLimit(isAltLeft ? -1 : 1);
					return;
				}
				if (selectedRow?.kind === "model") {
					this.#handleRoleRowAction(isAltLeft ? "thinking-prev" : "thinking-next", selectedRow);
				}
				return;
			}
			if (isShiftUp || isShiftDown) {
				if (selectedRow?.kind === "model") {
					this.#handleRoleRowAction(isShiftUp ? "reorder-up" : "reorder-down", selectedRow);
				}
				return;
			}
			if (isBackspace) {
				if (selectedRow?.kind === "model") {
					this.#handleRoleRowAction("clear", selectedRow, false);
				}
				return;
			}
			if (isSpace) {
				if (selectedRow?.kind === "model") {
					this.#handleRoleRowAction("cycle", selectedRow, false, this.#roleSelectionKey);
				} else if (selectedRow?.kind === "addRetry") {
					this.#handleRoleRowAction(
						"cycle",
						{ kind: "model", role: selectedRow.role, index: 0 },
						false,
						this.#roleSelectionKey,
					);
				}
				return;
			}
			if (isUp || isDown) {
				if (entries.length === 0) return;
				const nextIndex = (selectedIndex + (isUp ? -1 : 1) + entries.length) % entries.length;
				this.#roleSelectionKey = roleBrowserRowKey(entries[nextIndex]!);
				this.#requestRender();
				return;
			}
			if (isPageUp || isPageDown) {
				if (entries.length === 0) return;
				const nextIndex = Math.min(
					entries.length - 1,
					Math.max(0, selectedIndex + (isPageUp ? -this.#browserPageSize : this.#browserPageSize)),
				);
				this.#roleSelectionKey = roleBrowserRowKey(entries[nextIndex]!);
				this.#requestRender();
				return;
			}
			if (isCancel) {
				this.#onCancelCallback();
				return;
			}
			if (matchesKey(keyData, "f2")) {
				this.#openPresetsFromBrowser(true);
				return;
			}
			if (isConfirm) {
				if (!selectedRow) return;
				if (selectedRow.kind === "newRole") {
					this.#newRoleName = "";
					this.#roleNotice = "";
					this.#pendingRoleClear = undefined;
					this.#requestRender();
					return;
				}
				if (selectedRow.kind === "addRetry") {
					this.#openRoleChainPicker(selectedRow.role, this.#effectiveRoleChain(selectedRow.role).length, true);
					return;
				}
				if (selectedRow.kind === "compaction") return;
				if (selectedRow.index > 0) {
					this.#openRoleChainPicker(selectedRow.role, selectedRow.index, false);
					return;
				}
				if (
					!(selectedRow.role.name in GJC_MODEL_ASSIGNMENT_TARGETS) ||
					this.#effectiveRoleChain(selectedRow.role).length > 1
				) {
					this.#openRoleChainPicker(selectedRow.role, 0, false);
					return;
				}
				this.#openAllModels(selectedRow.role.name as GjcModelAssignmentTargetId);
				return;
			}
			if (printableText !== undefined) {
				this.#startRolesSearch(keyData);
			}
			return;
		}

		if (matchesKey(keyData, "ctrl+v") || matchesKey(keyData, "ctrl+r") || matchesKey(keyData, "ctrl+p")) {
			if (matchesKey(keyData, "ctrl+v")) {
				this.#imageInputFilter = !this.#imageInputFilter;
				this.#selectedIndex = 0;
				this.#filterModels(this.#searchInput.getValue());
			} else if (matchesKey(keyData, "ctrl+r")) {
				this.#reasoningFilter = !this.#reasoningFilter;
				this.#selectedIndex = 0;
				this.#filterModels(this.#searchInput.getValue());
			} else {
				const item = this.#getSelectedItem();
				if (item) {
					this.#pinnedCompare =
						this.#pinnedCompare && modelsAreEqual(this.#pinnedCompare, item.model) ? undefined : item.model;
					this.#updateList();
				}
			}
			return;
		}

		// Tab bar navigation
		if (this.#tabBar?.handleInput(keyData)) {
			return;
		}

		const bindings = getKeybindings();
		const up = bindings.matches(keyData, "tui.select.up");
		const down = bindings.matches(keyData, "tui.select.down");
		const pageUp = bindings.matches(keyData, "tui.select.pageUp");
		const pageDown = bindings.matches(keyData, "tui.select.pageDown");
		if (up || down || pageUp || pageDown) {
			const itemCount = this.#isCanonicalTab() ? this.#filteredCanonicalModels.length : this.#filteredModels.length;
			if (itemCount === 0) return;
			this.#selectedIndex =
				pageUp || pageDown
					? Math.min(
							itemCount - 1,
							Math.max(0, this.#selectedIndex + (pageUp ? -this.#browserPageSize : this.#browserPageSize)),
						)
					: (this.#selectedIndex + (up ? -1 : 1) + itemCount) % itemCount;
			this.#pickerEffort = undefined;
			this.#updateList();
			return;
		}

		// Enter opens the persistent assignment menu. Temporary-only mode keeps the
		// existing non-persistent quick-switch behavior.
		if (bindings.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selectedItem = this.#getSelectedItem();
			if (selectedItem) this.#beginActionMenuOrSelect(selectedItem);
			return;
		}

		// Escape or Ctrl+C - close selector
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			if (this.#assigningRole || this.#roleEditRequest) {
				this.#returnToRoles();
				return;
			}
			this.#onCancelCallback();
			return;
		}

		if (keyData === "d" || keyData === "D") {
			if (this.#pendingBillingNoticeKey) {
				try {
					this.#markBillingDismissed?.(this.#pendingBillingNoticeKey);
				} catch {}
				this.#pendingBillingNoticeKey = undefined;
				this.#updateList();
				return;
			}
		}
		// Pass everything else to search input
		this.#handleSearchInput(keyData);
	}

	#handlePresetLandingInput(keyData: string): void {
		if (this.#isSearchPasteInput(keyData)) {
			this.#switchToModelMode(undefined, { preserveRoleEdit: true });
			this.#handleSearchInput(keyData);
			return;
		}
		const printableText = extractPrintableText(keyData);
		if (matchesKey(keyData, "tab") && !this.#presetScopeMenuOpen) {
			this.#switchToModelMode();
			return;
		}
		if (printableText === "d" || printableText === "D") {
			if (this.#previewProfileName) {
				this.#presetScopeMenuOpen = true;
				this.#presetScopeIndex = 1;
				this.#handlePresetEnter();
				return;
			}
		}
		if (printableText !== undefined) {
			this.#switchToModelMode(printableText);
			return;
		}
		if (matchesKey(keyData, "up")) {
			const rows = this.#getPresetRows();
			if (rows.length === 0) return;
			if (this.#presetScopeMenuOpen) {
				const actionCount = this.#getPreviewPresetScopeLabels().length;
				this.#presetScopeIndex = this.#presetScopeIndex === 0 ? actionCount - 1 : this.#presetScopeIndex - 1;
			} else {
				this.#presetCursor = this.#presetCursor === 0 ? rows.length - 1 : this.#presetCursor - 1;
				this.#presetCursorMovedByUser = true;
				this.#previewProfileName = undefined;
				this.#presetLoginHint = undefined;
				this.#clampPresetCursor();
			}
			this.#renderPresetLanding();
			return;
		}
		if (matchesKey(keyData, "down")) {
			const rows = this.#getPresetRows();
			if (rows.length === 0) return;
			if (this.#presetScopeMenuOpen) {
				this.#presetScopeIndex = (this.#presetScopeIndex + 1) % this.#getPreviewPresetScopeLabels().length;
			} else {
				this.#presetCursor = (this.#presetCursor + 1) % rows.length;
				this.#presetCursorMovedByUser = true;
				this.#previewProfileName = undefined;
				this.#presetLoginHint = undefined;
				this.#clampPresetCursor();
			}
			this.#renderPresetLanding();
			return;
		}
		if (matchesKey(keyData, "right")) {
			if (!this.#presetScopeMenuOpen) {
				this.#expandSelectedPresetProvider();
				this.#previewProfileName = undefined;
				this.#presetLoginHint = undefined;
				this.#renderPresetLanding();
			}
			return;
		}
		if (matchesKey(keyData, "left")) {
			if (!this.#presetScopeMenuOpen) {
				this.#collapseSelectedPresetProvider();
				this.#previewProfileName = undefined;
				this.#presetLoginHint = undefined;
				this.#renderPresetLanding();
			}
			return;
		}
		if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
			this.#handlePresetEnter();
			return;
		}
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			if (this.#presetScopeMenuOpen) {
				this.#presetScopeMenuOpen = false;
				this.#renderPresetLanding();
				return;
			}
			if (this.#previewProfileName) {
				this.#previewProfileName = undefined;
				this.#renderPresetLanding();
				return;
			}
			if (this.#expandedPresetProviderId) {
				this.#expandedPresetProviderId = undefined;
				this.#clampPresetCursor();
				this.#renderPresetLanding();
				return;
			}
			this.#onCancelCallback();
		}
	}

	#handlePresetEnter(): void {
		if (this.#presetScopeMenuOpen && this.#previewProfileName) {
			const profile = this.#getProfileByName(this.#previewProfileName);
			if (!profile) return;
			if (this.#presetScopeIndex === 2 && isCustomUserProfile(profile)) {
				this.#onSelectCallback({ kind: "renameProfile", profileName: this.#previewProfileName });
				return;
			}
			if (this.#presetScopeIndex === 3 && isCustomUserProfile(profile)) {
				this.#onSelectCallback({ kind: "deleteProfile", profileName: this.#previewProfileName });
				return;
			}
			if (this.#isPresetAvailabilityPending()) {
				this.#presetLoginHint = "Refreshing preset availability...";
				this.#renderPresetLanding();
				return;
			}
			const missing = this.#getMissingProviders(profile);
			if (missing.length > 0) {
				this.#presetLoginHint = `Run ${missing.map(provider => `/login ${provider}`).join(", ")}`;
				this.#renderPresetLanding();
				return;
			}
			if (!this.#isPresetAuthenticated(profile)) {
				this.#presetLoginHint = "No available model matches this preset";
				this.#renderPresetLanding();
				return;
			}
			this.#onSelectCallback({
				kind: "profile",
				profileName: this.#previewProfileName,
				setDefault: this.#presetScopeIndex === 1,
			});
			return;
		}
		if (this.#previewProfileName) {
			this.#presetScopeMenuOpen = true;
			this.#presetScopeIndex = 0;
			this.#renderPresetLanding();
			return;
		}
		const row = this.#getSelectedPresetRow();
		if (!row) return;
		if (row.kind === "smartRouting") {
			if (this.#presetCatalogRefreshPending) {
				this.#openSmartRoutingAfterPresetRefresh = true;
				this.#presetLoginHint = "Refreshing model configuration...";
				this.#renderPresetLanding();
				return;
			}
			this.#enterSmartRoutingMode();
			return;
		}
		if (row.kind === "create") {
			this.#onSelectCallback({ kind: "createProfile", profile: this.#buildCustomModelProfileSnapshot() });
			return;
		}
		if (row.kind === "alreadySaved" || row.kind === "createUnavailable") {
			return;
		}
		if (row.kind === "browse") {
			this.#clearRoleEditState();
			this.#switchToModelMode();
			return;
		}
		if (row.kind === "imageRole") {
			this.#clearRoleEditState();
			this.#switchToModelMode(undefined, { imageRoleFilter: true });
			return;
		}
		if (row.kind === "group") {
			if (this.#isPresetAvailabilityPending()) {
				this.#presetLoginHint = "Refreshing preset availability...";
				this.#renderPresetLanding();
				return;
			}
			// A group is a list of alternative presets; only surface a login hint
			// when none of its members are usable. A partially-usable group stays
			// navigable so the user can drill in and pick a usable member.
			if (!this.#isPresetGroupUsable(row.profiles) && this.#expandedPresetProviderId !== row.groupId) {
				if (this.#rolesFirst) this.#expandSelectedPresetProvider();
				const missing = this.#getMissingProviders(row.profiles);
				this.#presetLoginHint =
					missing.length > 0
						? `Run ${missing.map(provider => `/login ${provider}`).join(", ")}`
						: "No available model matches this preset";
				this.#renderPresetLanding();
				return;
			}
			// Enter toggles a usable group's expansion so drilling into presets
			// works without reaching for the arrow keys (right/left still work).
			if (this.#expandedPresetProviderId === row.groupId) {
				this.#collapseSelectedPresetProvider();
			} else {
				this.#expandSelectedPresetProvider();
			}
			this.#presetLoginHint = undefined;
			this.#renderPresetLanding();
			return;
		}
		if (this.#isPresetAvailabilityPending() && !isCustomUserProfile(row.profile)) {
			this.#presetLoginHint = "Refreshing preset availability...";
			this.#renderPresetLanding();
			return;
		}
		const missing = this.#getMissingProviders(row.profile);
		if (missing.length > 0 && !isCustomUserProfile(row.profile)) {
			this.#presetLoginHint = `Run ${missing.map(provider => `/login ${provider}`).join(", ")}`;
			this.#renderPresetLanding();
			return;
		}
		if (!isCustomUserProfile(row.profile) && !this.#isPresetAuthenticated(row.profile)) {
			this.#presetLoginHint = "No available model matches this preset";
			this.#renderPresetLanding();
			return;
		}
		this.#previewProfileName = row.profile.name;
		this.#presetLoginHint = undefined;
		this.#renderPresetLanding();
	}

	#getPresetScopeLabels(profile: ModelProfileDefinition): string[] {
		return isCustomUserProfile(profile) ? CUSTOM_PRESET_SCOPE_LABELS : PRESET_SCOPE_LABELS;
	}

	#getPreviewPresetScopeLabels(): string[] {
		const profile = this.#getProfileByName(this.#previewProfileName);
		return profile ? this.#getPresetScopeLabels(profile) : PRESET_SCOPE_LABELS;
	}

	refreshPresetProfiles(profileName?: string): void {
		if (profileName) {
			this.#previewProfileName = profileName;
			this.#presetLoginHint = undefined;
			if (!this.#relocatePresetCursorForProfile(profileName)) this.#clampPresetCursor();
		} else {
			this.#resetPresetPreview();
			this.#clampPresetCursor();
		}
		void this.#refreshProviderAuth();
		this.#requestRender();
	}

	#beginActionMenuOrSelect(item: ModelItem | CanonicalModelItem): void {
		if (this.#roleEditRequest) {
			this.#handleRoleChainPick(item);
			return;
		}
		if (this.#assigningRole) {
			this.#handleSelect(item, this.#assigningRole);
			return;
		}
		if (this.#temporaryOnly) {
			this.#handleSelect(item, null, this.#pickerEffort);
			return;
		}
		this.#pendingActionItem = item;
		this.#selectedActionIndex = 0;
		this.#updateList();
	}

	#handleActionMenuInput(keyData: string): void {
		const item = this.#pendingActionItem;
		if (!item) return;
		const actionCount = this.#getActionCount(item.model);
		if (matchesKey(keyData, "up")) {
			this.#selectedActionIndex = this.#selectedActionIndex === 0 ? actionCount - 1 : this.#selectedActionIndex - 1;
			this.#updateList();
			return;
		}
		if (matchesKey(keyData, "down")) {
			this.#selectedActionIndex = (this.#selectedActionIndex + 1) % actionCount;
			this.#updateList();
			return;
		}
		if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
			this.#pendingActionItem = undefined;
			const role = GJC_MODEL_ASSIGNMENT_TARGET_IDS[this.#selectedActionIndex];
			if (role) {
				this.#handleSelect(item, role);
				return;
			}
			const roles =
				this.#selectedActionIndex === GJC_MODEL_ASSIGNMENT_TARGET_IDS.length
					? (["executor", "architect", "planner", "critic"] as const)
					: GJC_MODEL_ASSIGNMENT_TARGET_IDS;
			this.#handleSelect(item, "default", undefined, roles);
			return;
		}
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			this.#pendingActionItem = undefined;
			this.#updateList();
		}
	}

	#handleThinkingMenuInput(keyData: string): void {
		const choice = this.#pendingThinkingChoice;
		if (!choice) return;
		if (matchesKey(keyData, "up")) {
			this.#selectedThinkingIndex =
				this.#selectedThinkingIndex === 0 ? choice.levels.length - 1 : this.#selectedThinkingIndex - 1;
			this.#updateList();
			return;
		}
		if (matchesKey(keyData, "down")) {
			this.#selectedThinkingIndex = (this.#selectedThinkingIndex + 1) % choice.levels.length;
			this.#updateList();
			return;
		}
		if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
			const level = choice.levels[this.#selectedThinkingIndex];
			if (!level) return;
			this.#pendingThinkingChoice = undefined;
			this.#handleSelect(choice.item, choice.role, level, choice.roles);
			return;
		}
		if (getKeybindings().matches(keyData, "tui.select.cancel")) {
			this.#pendingThinkingChoice = undefined;
			if (choice.role !== null && !this.#assigningRole) {
				this.#pendingActionItem = choice.item;
				this.#selectedActionIndex = choice.roles
					? GJC_MODEL_ASSIGNMENT_TARGET_IDS.length + (choice.roles.includes("default") ? 1 : 0)
					: Math.max(0, GJC_MODEL_ASSIGNMENT_TARGET_IDS.indexOf(choice.role));
			}
			this.#updateList();
		}
	}
	#getInitialThinkingChoiceIndex(
		item: ModelItem | CanonicalModelItem,
		levels: ThinkingLevel[],
		role: GjcModelAssignmentTargetId | null = null,
		roles?: readonly GjcModelAssignmentTargetId[],
	): number {
		const preferred = this.#getPreferredThinkingLevel(item, role, roles);
		if (preferred && preferred !== ThinkingLevel.Inherit) {
			const index = levels.indexOf(preferred);
			if (index !== -1) return index;
		}
		return 0;
	}

	/**
	 * Prefer the role binding the user is editing when it already points at this
	 * model so the reasoning menu opens on the level role badges already show
	 * (e.g. EXECUTOR (xhigh) must not leave the cursor on "off").
	 */
	#getPreferredThinkingLevel(
		item: ModelItem | CanonicalModelItem,
		role: GjcModelAssignmentTargetId | null = null,
		roles?: readonly GjcModelAssignmentTargetId[],
	): ThinkingLevel | undefined {
		const roleThinking = this.#getAssignedThinkingLevelForModel(item.model, role, roles);
		if (roleThinking && roleThinking !== ThinkingLevel.Inherit) {
			return roleThinking;
		}
		if (
			role === null &&
			!roles &&
			this.#currentModel &&
			modelsAreEqual(item.model, this.#currentModel) &&
			this.#currentThinkingLevel &&
			this.#currentThinkingLevel !== ThinkingLevel.Inherit
		) {
			return this.#currentThinkingLevel;
		}
		if (item.thinkingLevel && item.thinkingLevel !== ThinkingLevel.Inherit) {
			return item.thinkingLevel;
		}
		return undefined;
	}

	#getAssignedThinkingLevelForModel(
		model: Model,
		role: GjcModelAssignmentTargetId | null,
		roles?: readonly GjcModelAssignmentTargetId[],
	): ThinkingLevel | undefined {
		if (roles && roles.length > 0) {
			const assignedLevels = roles
				.map(targetRole => this.#roles[targetRole])
				.filter(
					(assigned): assigned is RoleAssignment =>
						assigned !== undefined &&
						modelsAreEqual(assigned.model, model) &&
						assigned.thinkingLevel !== ThinkingLevel.Inherit,
				)
				.map(assigned => assigned.thinkingLevel);
			if (assignedLevels.length === 0) return undefined;
			const first = assignedLevels[0];
			return assignedLevels.every(level => level === first) ? first : undefined;
		}
		if (role === null) return undefined;
		const assigned = this.#roles[role];
		if (!assigned || !modelsAreEqual(assigned.model, model)) return undefined;
		return assigned.thinkingLevel;
	}

	#handleSelect(
		item: ModelItem | CanonicalModelItem,
		role: GjcModelAssignmentTargetId | null,
		thinkingLevel?: ThinkingLevel,
		roles?: readonly GjcModelAssignmentTargetId[],
	): void {
		const editsDefault = roles !== undefined ? roles.includes("default") : role === "default";
		if (editsDefault && this.#blockProjectShadowedDefaultEdit({ name: "default", path: "modelRoles" })) {
			return;
		}
		const itemThinkingLevel = thinkingLevel ?? item.thinkingLevel;
		const hasExplicitThinkingChoice = thinkingLevel !== undefined || item.explicitThinkingLevel === true;
		const needsExplicitThinkingChoice = roles
			? roles.some(targetRole => requiresExplicitThinkingChoice(item.model, targetRole))
			: requiresExplicitThinkingChoice(item.model, role);
		if (!hasExplicitThinkingChoice && needsExplicitThinkingChoice) {
			const levels = getSelectableThinkingLevels(item.model);
			this.#pendingThinkingChoice = { item, role, roles, levels };
			this.#selectedThinkingIndex = this.#getInitialThinkingChoiceIndex(item, levels, role, roles);
			this.#updateList();
			return;
		}

		// For temporary role, don't save to settings - just notify caller
		if (role === null) {
			this.#onSelectCallback({
				kind: "assignment",
				model: item.model,
				role: null,
				thinkingLevel: itemThinkingLevel,
				selector: item.selector,
			});
			return;
		}

		const currentThinkingLevel = this.#getCurrentRoleThinkingLevel(role);
		const selectedThinkingLevel =
			itemThinkingLevel ??
			(currentThinkingLevel === ThinkingLevel.Inherit ||
			getSelectableThinkingLevels(item.model).includes(currentThinkingLevel)
				? currentThinkingLevel
				: ThinkingLevel.Inherit);
		const selectorValue = roles
			? formatModelSelectorValue(item.selector, selectedThinkingLevel)
			: role === "default"
				? item.selector
				: formatModelSelectorValue(item.selector, selectedThinkingLevel);

		const selection: Extract<ModelSelectorSelection, { kind: "assignment" }> = {
			kind: "assignment",
			model: item.model,
			role,
			roles,
			thinkingLevel: selectedThinkingLevel,
			selector: selectorValue,
		};
		if (this.#isTrackedSingleAssignment(selection)) {
			void this.#handleTrackedAssignment(selection);
			return;
		}

		// Update local state for UI
		for (const targetRole of roles ?? [role]) {
			this.#roles[targetRole] = { model: item.model, thinkingLevel: selectedThinkingLevel };
		}

		// Notify caller (for updating agent state if needed)
		this.#onSelectCallback(selection);

		// Update list to show new badges
		this.#updateList();
	}
	#isTrackedSingleAssignment(selection: Extract<ModelSelectorSelection, { kind: "assignment" }>): boolean {
		return selection.role !== null && selection.roles === undefined;
	}

	async #handleTrackedAssignment(selection: Extract<ModelSelectorSelection, { kind: "assignment" }>): Promise<void> {
		if (this.#assignmentState !== "idle") return;
		this.#assignmentState = "assigning";
		this.#requestRender();
		try {
			await Promise.resolve(this.#onSelectCallback(selection));
		} catch {
			// The controller reports tracked assignment failures before rethrowing.
		} finally {
			this.#assignmentState = "idle";
			const shouldClose = this.#closeAfterAssignment;
			this.#closeAfterAssignment = false;
			if (shouldClose) this.#onCancelCallback();
			else this.#requestRender();
		}
	}

	getSearchInput(): Input {
		return this.#searchInput;
	}
	async __testSelectProfile(profileName: string, setDefault: boolean): Promise<void> {
		await this.#onSelectCallback({ kind: "profile", profileName, setDefault });
	}
	async __testSelectAssignment(
		selection: Omit<Extract<ModelSelectorSelection, { kind: "assignment" }>, "kind">,
	): Promise<void> {
		await this.#onSelectCallback({ kind: "assignment", ...selection });
	}
	async __testSelectPresetAction(profileName: string, action: "rename" | "delete"): Promise<void> {
		await this.#onSelectCallback({
			kind: action === "rename" ? "renameProfile" : "deleteProfile",
			profileName,
		});
	}
	__testSelectedPresetRowIdentity(): string | undefined {
		const row = this.#getSelectedPresetRow();
		return row ? presetRowIdentity(row) : undefined;
	}
	__testGetSmartRoutingPanel(): SmartRoutingPanelComponent | undefined {
		return this.#smartRoutingPanel;
	}

	__testViewMode(): ModelSelectorViewMode {
		return this.#viewMode;
	}
	__testOpenSmartRoutingPanel(): void {
		this.#enterSmartRoutingMode();
	}
}

/** Extract the first version number from a model ID (e.g. "gemini-2.5-pro" → 2.5, "Anthropic model-sonnet-4-6" → 4.6). */
function extractVersionNumber(id: string): number {
	// Dot-separated version: "gemini-2.5-pro" → 2.5
	const dotMatch = id.match(/(?:^|[-_])(\d+\.\d+)/);
	if (dotMatch) return Number.parseFloat(dotMatch[1]);
	// Dash-separated short segments: "Anthropic model-sonnet-4-6" → 4.6, "llama-3-1-8b" → 3.1
	const dashMatch = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
	if (dashMatch) return Number.parseFloat(`${dashMatch[1]}.${dashMatch[2]}`);
	// Single number after separator: "gpt-4o" → 4
	const singleMatch = id.match(/(?:^|[-_])(\d+)/);
	if (singleMatch) return Number.parseFloat(singleMatch[1]);
	return 0;
}
