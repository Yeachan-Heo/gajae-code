import type { DesktopActivitySnapshot } from "@gajae-code/desktop-host/activity-protocol";
import type { DesktopBtwConversation, DesktopBtwTurn } from "@gajae-code/desktop-host/btw-protocol";
import type { DesktopMcpServer, DesktopMcpSnapshot } from "@gajae-code/desktop-host/mcp-protocol";
import type { DesktopModelProfile, DesktopModelRolePreference } from "@gajae-code/desktop-host/preferences-protocol";
import type {
	DesktopHistory,
	DesktopModel,
	DesktopSession,
	DesktopThinking,
	DesktopThinkingLevel,
} from "@gajae-code/desktop-host/protocol";
import type { DesktopSessionInfo, DesktopSessionInfoUsage } from "@gajae-code/desktop-host/session-info-protocol";
import { CircleHelp, Command, LoaderCircle, MessageSquare, Plus, Settings2 } from "lucide-react";
import { type ComponentProps, useState } from "react";
import { AttachmentList, AttachmentPicker, type DesktopAttachmentDraft } from "./AttachmentPicker";
import gajaeMark from "./assets/gajae-mark.png";
import { BtwPanel, type BtwPanelProps } from "./BtwPanel";
import { Connections } from "./Connections";
import {
	Button,
	Composer,
	ErrorBanner,
	GoalStrip,
	Message,
	Modal,
	QuestionCard,
	SessionRow,
	SettingField,
	TodoPanel,
} from "./components";
import { ForkPanel, type ForkPanelProps } from "./ForkPanel";
import { useLocale } from "./i18n";
import { t } from "./i18n/showcase";
import { McpPanel, type McpPanelProps } from "./McpPanel";
import { ModelPicker, type PickerModelRole, type PickerSelectionScope } from "./ModelPicker";
import { ProvidersSummary } from "./ProvidersPanel";
import { ProvidersShowcase, ProvidersShowcaseNav } from "./ProvidersShowcase";
import { ReasoningSelect } from "./ReasoningSelect";
import type { RemoteStatus } from "./remote-types";
import { SessionHudPanel, type SessionHudPanelProps } from "./SessionHudPanel";
import { SessionWorkPanel } from "./SessionWorkPanel";
import { SettingsSection, type SettingsTab, SettingsTabs, settingsPanelId, settingsTabId } from "./SettingsTabs";
import { ShowcaseSession, ShowcaseSessionNav } from "./ShowcaseSession";
import { ShowcaseTodo, ShowcaseTodoNav } from "./ShowcaseTodo";
import { ShowcaseToolCalls, ShowcaseToolCallsNav } from "./ShowcaseToolCalls";
import { ShowcaseToolCatalog, ShowcaseToolCatalogNav } from "./ShowcaseToolCatalog";
import { ThemeOptions } from "./ThemeOptions";
import { applyTheme, type DesktopThemeId, readThemePreference } from "./themes";
import { UpdatesPanel } from "./UpdatesPanel";
import "./styles.css";
import "./showcase.css";

// Deterministic 768×192 PNG: real intrinsic size exercises responsive preview bounds.
const transcriptPreviewImage =
	"iVBORw0KGgoAAAANSUhEUgAAAwAAAADACAIAAAA845PwAAAEpUlEQVR42u3WwQnAIBREQXuxIOtIbTl6sKRcQmpIDYIhXx2YAkRwfSkfBQBgK8kVAAACCABAAAEACCAAAAEEACCAAAAEEACAAAIAEEAAAAIIAEAAAQAIIAAAAQQAIIAAAAQQAIAAAgAEEACAAAIAEEAAAAIIAEAAAQAIIAAAAQQAsEQA3c8FbGLUbtR2AnQRQIAAAgSQAAIEECCABBAggAABJIAAAQQIIAEECCBAAAkgQAABAkgAAQIIEEACCBBAgAASQCCABBAggAABJIAAAQQIIAEECCBAAAkgQAABAghAAAECCEAAAQIIQAABAggQQAIIEECAABJAgAACBJAAAgQQIIAEECCAAAEkgAABBAggAQQIIEAACSBAAAEC6IsAGnUeIP47NeWAABJAIIAABBAggAAEECCAAAEkgAABBAggAQQIIEAACSBAAAECSACBABJAgAASQCCABBAggAQQCCABBAggAQQCSAABAkgAgQASQIAAEkAggAQQIIAEEAggAQQIIAEEAkgAAQJIAIEAEkCAABJAIIAABBAggAAEECCAAAQQIIAAASSAAAEECCABBAggQAAJIBBAAggQQAIIBJAAAgSQAAIBJIAAASSAQAAJIEAACSAQQAIIEEACCASQAAIEkAACASSAAAEkgEAACSBAAAkgEEACCBBAAggEEIAAAgQQgAACBBCAAAIEECCABBAggAABJIAAAQQIIAEECCBAAAkgEEACCBBAAggEkAACBJAAAgEkgAABJIBAAAkgQAAJIBBAAggQQAIIBJAAAgSQAAIBJIAAASSAQAAJIEAACSAQQAACyC8FAghAAAECCEAAAQIIEEACCBBAgAASQIAAAgSQAAIEECCABBAIIAEECCABBAJIAAECSACBABJAgAASQCCABBAggAQQCCABBAggAQQCSAABAkgAgQASQIAAEkAggAQQIIAEEAggAAEkgEAAAQggQAABCCBAAAECSAABAggQQAIIEECAABJAgAACBJAAAgEkgAABJIBAAAkgQAAJIBBAAggQQAIIBJAAAgSQAAIBJIAAASSAQAAJIEAACSAQQAIIEEACCASQAAIEkAACAWTNAQEkgEAAAQggQAABCCBAAAECSAABAggQQAIIEECAABJAgAACBJAAAgEkgAABJIBAAAkgQAAJIBBAAggQQAIIBJAAAgSQAAIBJIAAASSAQAAJIEAACSAQQAIIEEACCASQAAIEkAACASSAAAEkgEAAAQggQAABCCBAAAECSAABAggQQGsEEBCfAAIEkAACASSAAAEECCABBAggQAAJIEAAAQJIAAECCBBAAAIIEEAAAggQQAACCBBAgAASQIAAAgSQAAIEECCABBAggAABJIAAAQQIIAEECCBAAAkgQAABAkgAAQIIEEACCASQAAIEECCABBAggAABJIAAAQQIIAEECCBAAAEIIEAAAQggQAABCCBAAAECKEIAAQDMQgABAAIIAEAAAQAIIAAAAQQAIIAAAAQQAIAAAgAQQAAAAggAQAABAAggAAABBAAggAAABBAAgAACAAQQAIAAAgAQQAAAAggAQAABAAggAAABBADwqxfwgRtym8TYiQAAAABJRU5ErkJggg==";

const fixtureModels: DesktopModel[] = Array.from(
	{ length: 84 },
	(_, index): DesktopModel => ({
		id: `design-fixture-${index % 2 === 0 ? "a" : "b"}/model-${index + 1}`,
		name:
			// Retained CJK width fixture: the only Hangul left in the showcase, kept so model-name
			// truncation and mixed-script layout stay covered.
			index === 0
				? "한국어와 TypeScript를 함께 검토하는 긴 이름의 디자인 예시 모델"
				: t("showcase.modelFixtureName", { index: index + 1 }),
		provider: index % 2 === 0 ? "design-fixture-a" : "design-fixture-b",
		contextWindow: 128000,
		reasoning: index !== 83,
		thinking:
			index === 83
				? { options: [] }
				: {
						mode: "effort",
						options: [
							{
								value: "medium",
								label: t("showcase.reasoningOptionMediumLabel"),
								description: t("showcase.reasoningOptionMediumDescription"),
							},
							{
								value: "high",
								label: t("showcase.reasoningOptionHighLabel"),
								description: t("showcase.reasoningOptionHighDescription"),
							},
						],
					},
	}),
);

function FixtureControls({
	disabled = false,
	running = false,
	pending = false,
	empty = false,
}: {
	disabled?: boolean;
	running?: boolean;
	pending?: boolean;
	empty?: boolean;
}) {
	const [selectedId, setSelectedId] = useState(fixtureModels[0].id);
	// The design reference opens on an applied preset so the active provider header and the star
	// beside it are visible without clicking first.
	const [appliedProfile, setAppliedProfile] = useState<string>("design-fixture-default");
	const [refreshes, setRefreshes] = useState(0);
	const [appliedScope, setAppliedScope] = useState<PickerSelectionScope | null>(null);
	const [assignments, setAssignments] = useState<Partial<Record<PickerModelRole, string>>>({
		executor: fixtureModels[2].id,
		planner: fixtureModels[1].id,
	});
	const roles: DesktopModelRolePreference[] = (["default", "executor", "planner", "critic", "architect"] as const).map(
		id => {
			const model = fixtureModels.find(model => model.id === (id === "default" ? selectedId : assignments[id]));
			return {
				id,
				name: id,
				configured: !!model,
				model: model
					? { provider: model.provider, id: model.id.slice(model.provider.length + 1), name: model.name }
					: null,
				thinkingLevel: null,
				configurationResolution: { origin: "runtime", layers: ["runtime"] },
				canApply: { available: true, reason: null },
				scope: id === "default" ? "default" : "session",
				canClear: { available: id !== "default" && !!model, reason: null },
			};
		},
	);
	const [level, setLevel] = useState<DesktopThinkingLevel>("medium");
	const profiles: DesktopModelProfile[] = [
		{
			id: "design-fixture-default",
			name: t("showcase.profileDefaultName"),
			description: null,
			group: "CODEX",
			groupRank: 0,
			available: true,
			source: "builtin",
			active: appliedProfile === "design-fixture-default",
			default: true,
			roles: [
				{ id: "default", model: fixtureModels[0].id },
				{ id: "executor", model: fixtureModels[2].id },
				{ id: "architect", model: null },
				{ id: "planner", model: fixtureModels[1].id },
				{ id: "critic", model: null },
				{ id: "image", model: null },
			],
			capabilities: {
				selectSession: { available: true, reason: null },
				persistDefault: { available: true, reason: null },
			},
		},
		{
			id: "design-fixture-review",
			name: t("showcase.profileReviewName"),
			description: null,
			group: "COMBOS",
			groupRank: 13,
			available: true,
			source: "configured",
			active: appliedProfile === "design-fixture-review",
			default: false,
			roles: [
				{ id: "default", model: fixtureModels[1].id },
				{ id: "executor", model: null },
				{ id: "architect", model: null },
				{ id: "planner", model: fixtureModels[2].id },
				{ id: "critic", model: fixtureModels[0].id },
				{ id: "image", model: null },
			],
			capabilities: {
				selectSession: { available: true, reason: null },
				persistDefault: { available: false, reason: t("showcase.profileDefaultUnavailable") },
			},
		},
		{
			id: "design-fixture-local",
			name: t("showcase.profileLocalName"),
			description: null,
			group: "macOS Local (oMLX)",
			groupRank: 3,
			// Shown dimmed: this example provider has no registered credential.
			available: false,
			source: "configured",
			active: false,
			default: false,
			roles: [
				{ id: "default", model: fixtureModels[2].id },
				{ id: "executor", model: fixtureModels[2].id },
				{ id: "architect", model: null },
				{ id: "planner", model: null },
				{ id: "critic", model: null },
				{ id: "image", model: null },
			],
			capabilities: {
				selectSession: { available: true, reason: null },
				persistDefault: { available: true, reason: null },
			},
		},
	];
	const appliedProfileName = profiles.find(profile => profile.id === appliedProfile)?.name;
	const models = empty ? [] : fixtureModels;
	const selectedModel = models.find(model => model.id === selectedId);
	const thinking: DesktopThinking = {
		level: selectedModel?.reasoning ? level : null,
		options: selectedModel?.thinking.options ?? [],
		scope: selectedModel ? "session" : null,
		available: selectedModel?.reasoning ?? false,
		mode: selectedModel?.thinking.mode,
		reason: selectedModel?.reasoning ? undefined : t("showcase.reasoningUnavailable"),
	};
	return (
		<div className="model-controls">
			<ModelPicker
				models={models}
				selectedId={empty ? undefined : selectedId}
				disabled={disabled}
				pending={pending}
				onSelect={setSelectedId}
				roles={roles}
				profiles={profiles}
				onApplyProfile={(profileId, scope) => {
					setAppliedProfile(profileId);
					setAppliedScope(scope);
				}}
				onRefresh={() => setRefreshes(value => value + 1)}
				onAssign={(role, modelId, scope) => {
					setAppliedScope(scope);
					if (role === "default" && modelId) setSelectedId(modelId);
					else
						setAssignments(previous => {
							const next = { ...previous };
							if (modelId) next[role] = modelId;
							else delete next[role];
							return next;
						});
				}}
			/>
			<ReasoningSelect thinking={thinking} disabled={disabled} pending={pending} onChange={setLevel} />
			<small className="model-control-status fixture-note">
				{running
					? t("showcase.modelControlsRunning")
					: `${t("showcase.modelControlsIdle")}${appliedProfileName ? t("showcase.modelControlsProfile", { name: appliedProfileName }) : ""}${refreshes > 0 ? t("showcase.modelControlsRefreshes", { count: refreshes }) : ""}`}
				{appliedScope && (
					<span> · {t(appliedScope === "session" ? "models.currentSession" : "models.setDefault")}</span>
				)}
			</small>
		</div>
	);
}

interface McpFixture extends Pick<McpPanelProps, "snapshot" | "pending" | "busy" | "error"> {
	label: string;
}

const fixtureMcpSnapshot: DesktopMcpSnapshot = {
	connectionGeneration: "DESIGN-ONLY-not-a-live-connection",
	sessionGeneration: 0,
	scope: "factory_manager_may_be_shared",
	available: true,
	truncated: false,
	servers: [
		{
			ref: {
				connectionGeneration: "DESIGN-ONLY-not-a-live-connection",
				sessionGeneration: 0,
				key: "DESIGN-ONLY-server",
			},
			label: t("showcase.mcpServerLabel"),
			state: "connected",
			transport: "stdio",
			sharing: "per-session",
			toolCount: 12,
			controls: ["suspend", "reconnect"],
		},
	],
};
const fixtureMcpConnected: McpFixture = { label: t("showcase.mcpStateConnected"), snapshot: fixtureMcpSnapshot };
const fixtureMcpStates: McpFixture[] = [
	fixtureMcpConnected,
	{
		label: t("showcase.mcpStateSuspended"),
		snapshot: {
			...fixtureMcpSnapshot,
			servers: fixtureMcpSnapshot.servers.map(
				(server): DesktopMcpServer => ({ ...server, state: "suspended", controls: ["resume", "reconnect"] }),
			),
		},
	},
	{
		label: t("showcase.mcpStateNoControls"),
		snapshot: {
			...fixtureMcpSnapshot,
			servers: fixtureMcpSnapshot.servers.map((server): DesktopMcpServer => ({ ...server, controls: [] })),
		},
	},
	{
		label: t("showcase.mcpStateShared"),
		snapshot: {
			...fixtureMcpSnapshot,
			servers: fixtureMcpSnapshot.servers.map((server): DesktopMcpServer => ({ ...server, sharing: "shared" })),
		},
	},
	{
		label: t("showcase.mcpStateUnknown"),
		snapshot: {
			...fixtureMcpSnapshot,
			servers: fixtureMcpSnapshot.servers.map(
				(server): DesktopMcpServer => ({
					...server,
					state: "unknown",
					transport: "unknown",
					sharing: "unknown",
					controls: [],
				}),
			),
		},
	},
	{
		label: t("showcase.mcpStateUnavailable"),
		snapshot: {
			...fixtureMcpSnapshot,
			available: false,
			servers: [],
			error: {
				code: "unavailable",
				message: t("showcase.mcpUnavailableMessage"),
			},
		},
	},
	{
		label: t("showcase.mcpStateUnknownEffect"),
		snapshot: {
			...fixtureMcpSnapshot,
			error: {
				code: "unknown_effect",
				message: t("showcase.mcpUnknownEffectMessage"),
			},
		},
		error: t("showcase.mcpTransportError"),
	},
	{ label: t("showcase.mcpStatePending"), snapshot: fixtureMcpSnapshot, pending: true },
	{ label: t("showcase.mcpStateBusy"), snapshot: fixtureMcpSnapshot, busy: true },
	{ label: t("showcase.mcpStateEmpty"), snapshot: null },
];

function FixtureMcpPanel() {
	const [fixture, setFixture] = useState(fixtureMcpConnected);
	const [notice, setNotice] = useState(t("showcase.mcpNoticeInitial"));
	return (
		<>
			<p className="fixture-note muted">{t("showcase.mcpNote")}</p>
			<div className="actions" role="group" aria-label={t("showcase.mcpStatesLabel")}>
				{fixtureMcpStates.map(state => (
					<Button
						key={state.label}
						aria-pressed={fixture === state}
						onClick={() => {
							setFixture(state);
							setNotice(t("showcase.mcpNoticeSelected", { label: state.label }));
						}}
					>
						{state.label}
					</Button>
				))}
			</div>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<McpPanel
				{...fixture}
				onRefresh={() => setNotice(t("showcase.mcpNoticeRefresh"))}
				onOperate={(_ref, action) => setNotice(t("showcase.mcpNoticeOperate", { action }))}
			/>
		</>
	);
}

type AvailableFixtureInfo = Extract<DesktopSessionInfo, { available: true }>;
interface SessionInfoFixture extends Pick<SessionHudPanelProps, "info" | "pending" | "error"> {
	label: string;
	/** Omitted states reuse the overlap example's pull request. */
	pullRequest?: SessionHudPanelProps["pullRequest"];
}
const fixtureRecordedUsage: DesktopSessionInfoUsage = {
	available: true,
	source: "transcript_aggregate",
	note: t("showcase.infoRecordedNote"),
	tokens: { input: 2400, output: 400, cacheRead: 600, cacheWrite: 0, total: 2800 },
	premiumRequests: null,
	cost: {
		amount: 0.012,
		source: "sdk_recorded_cost",
		reason: t("showcase.infoRecordedCostReason"),
	},
};
const fixtureActiveUsage: DesktopSessionInfoUsage = {
	...fixtureRecordedUsage,
	source: "active_messages",
	note: t("showcase.infoActiveNote"),
	tokens: { input: 1600, output: 200, cacheRead: 400, cacheWrite: 0, total: 1800 },
	cost: {
		amount: 0.008,
		source: "sdk_recorded_cost",
		reason: t("showcase.infoActiveCostReason"),
	},
};
const fixtureLiveUsage: DesktopSessionInfoUsage = {
	...fixtureRecordedUsage,
	source: "stream_partial",
	note: t("showcase.infoLiveNote"),
	tokens: { input: null, output: 70, cacheRead: null, cacheWrite: null, total: null },
	cost: {
		amount: 0.0003,
		source: "live_partial_cost",
		reason: t("showcase.infoLiveCostReason"),
	},
};
const fixtureSessionInfo: AvailableFixtureInfo = {
	available: true,
	metadata: {
		catalogSessionId: "DESIGN-ONLY-catalog-not-a-real-session",
		name: t("showcase.infoSessionName"),
		sessionFileDisplay: t("showcase.infoSessionFile"),
		cwd: t("showcase.infoSessionCwd"),
		createdAt: null,
		persisted: false,
	},
	model: {
		provider: "design-fixture",
		id: "DESIGN-ONLY/model",
		name: t("showcase.infoModelName"),
	},
	thinkingLevel: t("showcase.infoThinkingLevel"),
	run: {
		state: "running",
		streaming: true,
		bashRunning: false,
		pythonRunning: false,
		compacting: false,
		retrying: false,
		postPromptWork: false,
		queuedMessages: 0,
	},
	tools: { available: 12, pending: 0, calls: 4, results: 4 },
	recordedTotals: fixtureRecordedUsage,
	activeTotals: fixtureActiveUsage,
	liveProgress: fixtureLiveUsage,
	context: {
		tokens: 48000,
		contextWindow: 128000,
		percent: 37.5,
		source: "provider_anchor",
		note: t("showcase.infoContextNote"),
	},
	accountQuota: { available: false, reason: t("showcase.infoQuotaUnavailable") },
	actualBilledCost: { available: false, reason: t("showcase.infoBilledUnavailable") },
	hud: { branch: "design/example-branch", jobs: 2, tokensPerSecond: 42.5, version: "0.0.0-design" },
};
const fixtureZeroUsage: DesktopSessionInfoUsage = {
	...fixtureRecordedUsage,
	note: t("showcase.infoZeroNote"),
	tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	premiumRequests: 0,
	cost: {
		amount: 0,
		source: "sdk_recorded_cost",
		reason: t("showcase.infoZeroCostReason"),
	},
};
const fixtureUnknownUsage: DesktopSessionInfoUsage = {
	...fixtureRecordedUsage,
	note: t("showcase.infoUnknownNote"),
	tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, total: null },
	cost: {
		amount: null,
		source: "sdk_recorded_cost",
		reason: t("showcase.infoUnknownCostReason"),
	},
};
const fixtureInfoOverlap: SessionInfoFixture = {
	label: t("showcase.infoStateOverlap"),
	info: fixtureSessionInfo,
	pullRequest: { number: 7323, url: "https://github.com/design-example/DESIGN-ONLY/pull/7323" },
};
const fixtureSessionInfoStates: SessionInfoFixture[] = [
	fixtureInfoOverlap,
	{
		label: t("showcase.infoStateKnownZero"),
		info: {
			...fixtureSessionInfo,
			tools: { available: 0, pending: 0, calls: 0, results: 0 },
			recordedTotals: fixtureZeroUsage,
			activeTotals: { ...fixtureZeroUsage, source: "active_messages" },
			liveProgress: {
				...fixtureZeroUsage,
				source: "stream_partial",
				cost: {
					amount: 0,
					source: "live_partial_cost",
					reason: t("showcase.infoStateLiveZeroCostReason"),
				},
			},
			context: {
				tokens: 0,
				contextWindow: 128000,
				percent: 0,
				source: "heuristic",
				note: t("showcase.infoStateKnownZeroContextNote"),
			},
			hud: { ...fixtureSessionInfo.hud, jobs: 0, tokensPerSecond: null },
		},
		pullRequest: null,
	},
	{
		label: t("showcase.infoStateUnknownNotZero"),
		info: {
			...fixtureSessionInfo,
			model: null,
			thinkingLevel: null,
			run: { ...fixtureSessionInfo.run, queuedMessages: null },
			tools: { available: null, pending: null, calls: null, results: null },
			recordedTotals: fixtureUnknownUsage,
			activeTotals: { ...fixtureUnknownUsage, source: "active_messages" },
			liveProgress: {
				...fixtureUnknownUsage,
				source: "stream_partial",
				cost: { ...fixtureUnknownUsage.cost, source: "live_partial_cost" },
			},
			context: {
				tokens: null,
				contextWindow: null,
				percent: null,
				source: "unknown",
				note: t("showcase.infoStateUnknownContextNote"),
			},
			hud: { ...fixtureSessionInfo.hud, branch: null, jobs: null, tokensPerSecond: null },
		},
		pullRequest: null,
	},
	{
		label: t("showcase.infoStateHeuristicContext"),
		info: {
			...fixtureSessionInfo,
			context: {
				tokens: 32000,
				contextWindow: 128000,
				percent: 25,
				source: "heuristic",
				note: t("showcase.infoStateHeuristicNote"),
			},
		},
	},
	{
		label: t("showcase.infoStateTotalsUnavailable"),
		info: {
			...fixtureSessionInfo,
			recordedTotals: { available: false, reason: t("showcase.infoStateRecordedUnavailable") },
			activeTotals: { available: false, reason: t("showcase.infoStateActiveUnavailable") },
			liveProgress: { available: false, reason: t("showcase.infoStateLiveUnavailable") },
		},
	},
	{
		label: t("showcase.infoStateWorkingReads"),
		info: {
			...fixtureSessionInfo,
			run: {
				...fixtureSessionInfo.run,
				state: "running",
				streaming: true,
				bashRunning: true,
				pythonRunning: true,
				queuedMessages: 2,
			},
			tools: { available: 12, pending: 2, calls: 6, results: 4 },
		},
	},
	{
		label: t("showcase.infoStateSessionUnavailable"),
		info: {
			available: false,
			code: "backend_failure",
			reason: t("showcase.infoStateSessionUnavailableReason"),
		},
	},
	{ label: t("showcase.infoStatePending"), info: fixtureSessionInfo, pending: true },
	{
		label: t("showcase.infoStateError"),
		info: fixtureSessionInfo,
		error: t("showcase.infoStateErrorMessage"),
	},
	{ label: t("showcase.infoStateEmpty"), info: null },
];

function FixtureSessionInfoPanel() {
	const [fixture, setFixture] = useState(fixtureInfoOverlap);
	const [notice, setNotice] = useState(t("showcase.infoNoticeInitial"));
	return (
		<>
			<p className="fixture-note muted">{t("showcase.infoNote")}</p>
			<div className="actions" role="group" aria-label={t("showcase.infoStatesLabel")}>
				{fixtureSessionInfoStates.map(state => (
					<Button
						key={state.label}
						aria-pressed={fixture === state}
						onClick={() => {
							setFixture(state);
							setNotice(t("showcase.infoNoticeSelected", { label: state.label }));
						}}
					>
						{state.label}
					</Button>
				))}
			</div>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<SessionHudPanel
				{...fixture}
				pullRequest={"pullRequest" in fixture ? fixture.pullRequest : fixtureInfoOverlap.pullRequest}
				onOpenPullRequest={() => setNotice(t("showcase.infoNoticePullRequest"))}
			/>
		</>
	);
}

interface BtwFixture extends Pick<BtwPanelProps, "conversation" | "disabled" | "pending"> {
	label: string;
}

const fixtureBtwQuestion = t("showcase.btwQuestion");
const fixtureBtwAnswer = t("showcase.btwAnswer");
const fixtureBtwCompletedTurn: DesktopBtwTurn = {
	turnId: "DESIGN-ONLY-btw-turn-1",
	question: fixtureBtwQuestion,
	answer: fixtureBtwAnswer,
	status: "completed",
	answerTruncated: false,
};
const fixtureBtwConversation: DesktopBtwConversation = {
	conversationId: "DESIGN-ONLY-btw-conversation",
	sessionGeneration: 0,
	revision: 1,
	turns: [fixtureBtwCompletedTurn],
};
const fixtureBtwEmpty: BtwFixture = {
	label: t("showcase.btwStateEmpty"),
	conversation: null,
	disabled: false,
	pending: false,
};
const fixtureBtwStates: BtwFixture[] = [
	fixtureBtwEmpty,
	{
		label: t("showcase.btwStateRunning"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				{
					...fixtureBtwCompletedTurn,
					answer: t("showcase.btwRunningAnswer"),
					status: "running",
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{
		label: t("showcase.btwStateCancelRequested"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				{
					...fixtureBtwCompletedTurn,
					answer: t("showcase.btwCancelRequestedAnswer"),
					status: "cancel_requested",
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{
		label: t("showcase.btwStateCancelled"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				{
					...fixtureBtwCompletedTurn,
					answer: t("showcase.btwCancelledAnswer"),
					status: "cancelled",
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{
		label: t("showcase.btwStateDone"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				fixtureBtwCompletedTurn,
				{
					turnId: "DESIGN-ONLY-btw-turn-2",
					question: t("showcase.btwFollowUpQuestion"),
					answer: t("showcase.btwFollowUpAnswer"),
					status: "completed",
					answerTruncated: false,
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{
		label: t("showcase.btwStateFailed"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				{
					...fixtureBtwCompletedTurn,
					answer: t("showcase.btwFailedAnswer"),
					status: "failed",
					error: {
						code: "provider_failure",
						message: t("showcase.btwFailedMessage"),
					},
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{
		label: t("showcase.btwStateTruncated"),
		conversation: {
			...fixtureBtwConversation,
			turns: [
				{
					...fixtureBtwCompletedTurn,
					answer: `${fixtureBtwAnswer}\n\n${t("showcase.btwLongAnswerRepeat").repeat(18)}`,
					answerTruncated: true,
				},
			],
		},
		disabled: false,
		pending: false,
	},
	{ label: t("showcase.btwStateDisconnected"), conversation: fixtureBtwConversation, disabled: true, pending: false },
	{ label: t("showcase.btwStatePending"), conversation: fixtureBtwConversation, disabled: false, pending: true },
];

function FixtureBtwPanel() {
	const [fixture, setFixture] = useState(fixtureBtwEmpty);
	const [draft, setDraft] = useState(t("showcase.btwDraft"));
	const [notice, setNotice] = useState(t("showcase.btwNoticeInitial"));
	const active = fixture.conversation?.turns.find(
		turn => turn.status === "running" || turn.status === "cancel_requested",
	);
	return (
		<>
			<p className="fixture-note muted">{t("showcase.btwNote")}</p>
			<div className="actions" role="group" aria-label={t("showcase.btwStatesLabel")}>
				{fixtureBtwStates.map(state => (
					<Button
						key={state.label}
						aria-pressed={fixture.label === state.label}
						onClick={() => {
							setFixture(state);
							setNotice(t("showcase.btwNoticeSelected", { label: state.label }));
						}}
					>
						{state.label}
					</Button>
				))}
			</div>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<BtwPanel
				conversation={fixture.conversation}
				draft={draft}
				disabled={fixture.disabled}
				pending={fixture.pending}
				onDraftChange={setDraft}
				onSend={question => {
					const conversation = fixture.conversation ?? { ...fixtureBtwConversation, turns: [], revision: 0 };
					setFixture({
						label: t("showcase.btwLocalLabel"),
						disabled: false,
						pending: false,
						conversation: {
							...conversation,
							revision: conversation.revision + 1,
							turns: [
								...conversation.turns,
								{
									turnId: `DESIGN-ONLY-local-${conversation.revision + 1}`,
									question,
									answer: "",
									status: "running",
									answerTruncated: false,
								},
							],
						},
					});
					setDraft("");
					setNotice(t("showcase.btwNoticeSent"));
				}}
				onCancel={turnId => {
					setFixture(current => ({
						...current,
						conversation: current.conversation && {
							...current.conversation,
							revision: current.conversation.revision + 1,
							turns: current.conversation.turns.map(
								(turn): DesktopBtwTurn =>
									turn.turnId === turnId ? { ...turn, status: "cancel_requested" } : turn,
							),
						},
					}));
					setNotice(t("showcase.btwNoticeCancelRequested"));
				}}
			/>
			{active && (
				<div className="actions" role="group" aria-label={t("showcase.btwLocalControlsLabel")}>
					<Button
						disabled={active.status !== "running"}
						onClick={() => {
							setFixture(current => ({
								...current,
								conversation: current.conversation && {
									...current.conversation,
									revision: current.conversation.revision + 1,
									turns: current.conversation.turns.map(turn =>
										turn.turnId === active.turnId
											? {
													...turn,
													answer: `${turn.answer}\n${t("showcase.btwAppendedAnswer")}`,
												}
											: turn,
									),
								},
							}));
						}}
					>
						{t("showcase.btwAddPartial")}
					</Button>
					<Button
						onClick={() => {
							setFixture(current => ({
								...current,
								conversation: current.conversation && {
									...current.conversation,
									revision: current.conversation.revision + 1,
									turns: current.conversation.turns.map(
										(turn): DesktopBtwTurn =>
											turn.turnId === active.turnId
												? {
														...turn,
														status: active.status === "cancel_requested" ? "cancelled" : "completed",
														answer:
															active.status === "cancel_requested"
																? turn.answer
																: turn.answer || t("showcase.btwLocalDoneAnswer"),
													}
												: turn,
									),
								},
							}));
							setNotice(t("showcase.btwNoticeCompleted"));
						}}
					>
						{active.status === "cancel_requested"
							? t("showcase.btwCompleteCancelled")
							: t("showcase.btwCompleteDone")}
					</Button>
				</div>
			)}
		</>
	);
}

interface ForkFixture extends Pick<ForkPanelProps, "history" | "selectedEntryId" | "pending" | "disabled"> {
	label: string;
}

const fixtureForkLongText = `${t("showcase.forkLongTextLead")}${t("showcase.forkLongTextRepeat").repeat(18)}${t("showcase.forkLongTextTail")}`;
const fixtureForkHistory: DesktopHistory = {
	sessionId: "DESIGN-ONLY-fork-session",
	total: 4,
	offset: 0,
	truncated: false,
	messages: [
		{ id: "DESIGN-ONLY-display-1", entryId: "DESIGN-ONLY-entry-long", role: "user", text: fixtureForkLongText },
		{ id: "DESIGN-ONLY-display-2", role: "assistant", text: t("showcase.forkAssistantText") },
		{
			id: "DESIGN-ONLY-display-3",
			entryId: "DESIGN-ONLY-entry-duplicate-a",
			role: "user",
			text: t("showcase.forkDuplicateText"),
		},
		{
			id: "DESIGN-ONLY-display-4",
			entryId: "DESIGN-ONLY-entry-duplicate-b",
			role: "user",
			text: t("showcase.forkDuplicateText"),
		},
	],
};
const fixtureForkSelected: ForkFixture = {
	label: t("showcase.forkStateLongSource"),
	history: fixtureForkHistory,
	selectedEntryId: "DESIGN-ONLY-entry-long",
	pending: false,
	disabled: false,
};
const fixtureForkStates: ForkFixture[] = [
	{ ...fixtureForkSelected, label: t("showcase.forkStateLoading"), history: null, selectedEntryId: "" },
	{
		...fixtureForkSelected,
		label: t("showcase.forkStateEmpty"),
		history: { ...fixtureForkHistory, total: 0, messages: [] },
		selectedEntryId: "",
	},
	{ ...fixtureForkSelected, label: t("showcase.forkStateBeforeSelection"), selectedEntryId: "" },
	fixtureForkSelected,
	{
		...fixtureForkSelected,
		label: t("showcase.forkStateDuplicate"),
		selectedEntryId: "DESIGN-ONLY-entry-duplicate-b",
	},
	{
		...fixtureForkSelected,
		label: t("showcase.forkStateUnknownSelection"),
		selectedEntryId: "DESIGN-ONLY-no-longer-present",
	},
	{
		...fixtureForkSelected,
		label: t("showcase.forkStatePending"),
		pending: true,
		history: { ...fixtureForkHistory, total: 5, truncated: true },
	},
	{
		...fixtureForkSelected,
		label: t("showcase.forkStateDisconnected"),
		disabled: true,
		history: { ...fixtureForkHistory, total: 5, truncated: true },
	},
	{
		...fixtureForkSelected,
		label: t("showcase.forkStateTruncatedPreview"),
		history: {
			...fixtureForkHistory,
			total: 5,
			truncated: true,
			messages: fixtureForkHistory.messages.map(message =>
				message.entryId === "DESIGN-ONLY-entry-long" ? { ...message, truncated: true } : message,
			),
		},
	},
];

function FixtureForkPanel() {
	const [fixture, setFixture] = useState(fixtureForkSelected);
	const [notice, setNotice] = useState(t("showcase.forkNoticeInitial"));
	return (
		<>
			<p className="fixture-note muted">{t("showcase.forkNote")}</p>
			<div className="actions" role="group" aria-label={t("showcase.forkStatesLabel")}>
				{fixtureForkStates.map(state => (
					<Button
						key={state.label}
						aria-pressed={fixture.label === state.label}
						onClick={() => {
							setFixture(state);
							setNotice(t("showcase.forkNoticeSelected", { label: state.label }));
						}}
					>
						{state.label}
					</Button>
				))}
			</div>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<ForkPanel
				history={fixture.history}
				selectedEntryId={fixture.selectedEntryId}
				pending={fixture.pending}
				disabled={fixture.disabled}
				onSelect={entryId => {
					setFixture(current => ({ ...current, selectedEntryId: entryId }));
					setNotice(t("showcase.forkNoticeEntry", { entry: entryId || t("showcase.forkNoSelection") }));
				}}
				onFork={entryId =>
					setNotice(
						entryId === undefined
							? t("showcase.forkNoticeCopyAll")
							: t("showcase.forkNoticeForkEntry", { entry: entryId }),
					)
				}
				onLoadMore={() => {
					setFixture(current => ({
						...current,
						history: current.history && {
							...current.history,
							truncated: false,
							messages: [
								...current.history.messages,
								{
									id: "DESIGN-ONLY-display-next",
									entryId: "DESIGN-ONLY-entry-next",
									role: "user",
									text: t("showcase.forkAddedMessage"),
								},
							],
						},
					}));
					setNotice(t("showcase.forkNoticeLoadMore"));
				}}
			/>
			{fixture.history === null && <p>{t("showcase.forkLoading")}</p>}
		</>
	);
}

const fixtureUpdateStates = ["available", "unconfigured", "checking", "error", "installed"] as const;
type UpdateFixture = (typeof fixtureUpdateStates)[number];

function FixtureUpdatesPanel() {
	const [fixture, setFixture] = useState<UpdateFixture>("available");
	const [notice, setNotice] = useState(t("showcase.updatesNote"));
	const updates: ComponentProps<typeof UpdatesPanel>["updates"] = {
		native: true,
		result: {
			currentVersion: "1.0.0-design-example",
			bundledGjcVersion: "1.0.0-design-example",
			available: fixture !== "unconfigured" && fixture !== "error",
			...(fixture === "unconfigured"
				? { reason: t("showcase.updatesUnconfigured") }
				: { version: "1.1.0-design-example" }),
		},
		status: fixture === "available" || fixture === "unconfigured" ? "idle" : fixture,
		error: fixture === "error" ? t("showcase.updatesError") : null,
		notificationVisible: false,
		check: async () => {
			setFixture("available");
			setNotice(t("showcase.updatesChecked"));
		},
		install: async () => {
			setFixture("installed");
			setNotice(t("showcase.updatesInstalled"));
		},
		dismiss: () => setNotice(t("showcase.updatesNote")),
	};
	return (
		<>
			<p className="fixture-note muted">{t("showcase.updatesNote")}</p>
			<div className="actions" role="group" aria-label={t("showcase.updatesStatesLabel")}>
				{fixtureUpdateStates.map(state => (
					<Button
						key={state}
						aria-pressed={fixture === state}
						onClick={() => {
							setFixture(state);
							setNotice(t("showcase.updatesNote"));
						}}
					>
						{t(`showcase.updatesState.${state}`)}
					</Button>
				))}
			</div>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<UpdatesPanel updates={updates} />
		</>
	);
}

function FixtureSettingsPanels({
	active,
	onSaved,
	onThemeChange,
	prefix,
	saved,
	theme,
}: {
	active: SettingsTab;
	onSaved: () => void;
	onThemeChange: (id: DesktopThemeId) => void;
	prefix: string;
	saved: boolean;
	theme: DesktopThemeId;
}) {
	return (
		<div className="settings-panels">
			<div
				className="settings-panel"
				id={settingsPanelId(prefix, "general")}
				role="tabpanel"
				aria-labelledby={settingsTabId(prefix, "general")}
				hidden={active !== "general"}
			>
				<SettingsSection
					id={`${prefix}-theme`}
					title={t("showcase.settingsThemeTitle")}
					hint={t("showcase.settingsThemeHint")}
				>
					<ThemeOptions label={t("showcase.settingsThemeGroupLabel")} theme={theme} onChange={onThemeChange} />
				</SettingsSection>
			</div>
			<div
				className="settings-panel"
				id={settingsPanelId(prefix, "account")}
				role="tabpanel"
				aria-labelledby={settingsTabId(prefix, "account")}
				hidden={active !== "account"}
			>
				<SettingsSection
					id={`${prefix}-providers`}
					title={t("providers.summaryTitle")}
					hint={t("providers.summaryHint")}
				>
					<ProvidersSummary models={[]} onManage={onSaved} />
					{saved && (
						<p className="settings-hint" role="status">
							{t("providers.showcaseSummaryNotice")}
						</p>
					)}
				</SettingsSection>
			</div>
			<div
				className="settings-panel"
				id={settingsPanelId(prefix, "settings")}
				role="tabpanel"
				aria-labelledby={settingsTabId(prefix, "settings")}
				hidden={active !== "settings"}
			>
				<SettingsSection
					id={`${prefix}-runtime`}
					title={t("showcase.settingsRuntimeTitle")}
					hint={t("showcase.settingsRuntimeHint")}
				>
					<p className="muted">{t("showcase.settingsRuntimeBody")}</p>
				</SettingsSection>
			</div>
			<div
				className="settings-panel"
				id={settingsPanelId(prefix, "updates")}
				role="tabpanel"
				aria-labelledby={settingsTabId(prefix, "updates")}
				hidden={active !== "updates"}
			>
				<FixtureUpdatesPanel />
			</div>
			<div
				className="settings-panel"
				id={settingsPanelId(prefix, "capabilities")}
				role="tabpanel"
				aria-labelledby={settingsTabId(prefix, "capabilities")}
				hidden={active !== "capabilities"}
			>
				<SettingsSection
					id={`${prefix}-capabilities`}
					title={t("showcase.settingsCapabilitiesTitle")}
					hint={t("showcase.settingsCapabilitiesHint")}
				>
					<p className="muted">{t("showcase.settingsCapabilitiesBody")}</p>
				</SettingsSection>
			</div>
		</div>
	);
}

function FixtureSessionWorkPanel({ session }: { session: DesktopSession }) {
	const [notice, setNotice] = useState("");
	const [state, setState] = useState<"populated" | "loading" | "error" | "empty" | "unavailable">("populated");
	const [narrow, setNarrow] = useState(false);
	const states = [
		["populated", "panels.fixturePopulated"],
		["loading", "panels.fixtureLoading"],
		["error", "panels.fixtureError"],
		["empty", "panels.fixtureEmpty"],
		["unavailable", "panels.fixtureUnavailable"],
	] as const;
	const scope = { sessionGeneration: "design-session", connectionGeneration: "design-connection" };
	const snapshot: DesktopActivitySnapshot = {
		...scope,
		available: true,
		acknowledgement: "design-acknowledgement",
		jobs: [
			{
				type: "job",
				ref: { ...scope, key: "design-job" },
				id: "design-job",
				kind: "shell",
				label: "Preview background check",
				status: "running",
				controls: ["stop"],
				backgrounded: true,
				deliveryState: "pending",
				outputAvailable: true,
			},
		],
		tasks: [
			{
				type: "task",
				ref: { ...scope, key: "design-task" },
				id: "Review implementation",
				status: "paused",
				controls: ["resume"],
			},
		],
		crons: [],
		truncated: { jobs: false, tasks: false, crons: false },
		activeMonitorCount: 1,
		activeCronCount: 0,
		worstState: "running",
		failedUnacknowledged: false,
		sessionState: {
			goal: { enabled: true, status: "active", tokensUsed: 12, timeUsedSeconds: 3 },
			workflow: { skill: "ralplan" },
			gates: {
				available: true,
				pending: [
					{
						ref: { ...scope, key: "design-question" },
						kind: "question",
						stage: "Design review",
						createdAt: "2026-10-28T18:00:00Z",
						answerable: true,
					},
				],
				truncated: false,
			},
		},
	};
	const displayedSnapshot: DesktopActivitySnapshot =
		state === "unavailable"
			? {
					...scope,
					available: false,
					reason: t("panels.fixtureObservationUnavailable"),
					sessionState: snapshot.sessionState,
				}
			: state === "empty"
				? {
						...snapshot,
						jobs: [],
						tasks: [],
						crons: [],
						activeMonitorCount: 0,
						activeCronCount: 0,
						worstState: "none",
						sessionState: {
							goal: null,
							workflow: null,
							gates: { available: true, pending: [], truncated: false },
						},
					}
				: snapshot;
	const activity = {
		snapshot: displayedSnapshot,
		pending: state === "loading",
		error: state === "error" ? t("panels.fixtureActivityError") : undefined,
		onRefresh: () => setNotice("Mock refresh requested."),
		onOperate: () => setNotice("Mock activity operation requested; fixture unchanged."),
		onAcknowledge: () => setNotice("Mock acknowledgement requested."),
		onInspect: () => setNotice("Mock detail requested."),
		onOpenGate: () => setNotice("Mock input request opened."),
	};
	return (
		<>
			<p className="notice">{t("panels.sessionWorkMockNotice")}</p>
			<div className="actions" role="group" aria-label={t("panels.fixtureStates")}>
				{states.map(([value, label]) => (
					<Button
						key={value}
						aria-pressed={state === value}
						onClick={() => {
							setState(value);
							setNotice("");
						}}
					>
						{t(label)}
					</Button>
				))}
				<Button aria-pressed={narrow} onClick={() => setNarrow(value => !value)}>
					{t("panels.fixtureNarrow")}
				</Button>
			</div>
			{notice && <p role="status">{notice}</p>}
			<div className="session-work-card" style={{ width: narrow ? "min(100%, 320px)" : "min(100%, 380px)" }}>
				<SessionWorkPanel
					session={{
						...session,
						todos:
							state === "empty"
								? []
								: [
										{
											name: "Foundation",
											tasks: [
												{ content: "Read the shipped host projection", status: "completed" },
												{ content: "Project the live todo list", status: "in_progress" },
												{ content: "Render the checklist", status: "pending" },
											],
										},
									],
						goal:
							state === "empty"
								? undefined
								: {
										objective: "Ship the desktop parity work end to end",
										status: "active",
										tokensUsed: 12,
										timeUsedSeconds: 3,
									},
					}}
					activity={activity}
					goalPending={state === "loading"}
					goalError={state === "error" ? t("panels.fixtureGoalError") : undefined}
					onOperateGoal={() => setNotice("Mock goal operation requested; fixture unchanged.")}
				/>
			</div>
		</>
	);
}

interface ConnectionsFixture {
	enLabel: string;
	koLabel: string;
	hintEn: string;
	hintKo: string;
	state: RemoteStatus;
	browse?: boolean;
}

const fixtureRemoteAliases = ["buildbox", "작업용-빌드-서버-아주-긴-별칭", "gpu-worker"];
const fixtureRemoteHome = "/home/snowy/프로젝트/아주-긴-원격-작업-공간-경로";
const fixtureConnectedStatus: RemoteStatus = {
	target: "snowy@buildbox.internal",
	status: "connected",
	version: "0.1.0",
	home: fixtureRemoteHome,
	generation: "showcase",
	aliases: fixtureRemoteAliases,
	autoReconnect: true,
	unknown: [],
};

const fixtureRenderStatus: RemoteStatus = {
	target: "snowy@render-node.internal",
	status: "connected",
	version: "0.1.0",
	home: "/srv/render/작업-공간",
	generation: "showcase-render",
	aliases: fixtureRemoteAliases,
	autoReconnect: true,
	unknown: [],
};
const fixtureWorkerError: RemoteStatus = {
	target: "snowy@gpu-worker",
	status: "error",
	error: "ssh: connect to host gpu-worker port 22: Connection refused",
	generation: "showcase-worker",
	aliases: fixtureRemoteAliases,
	autoReconnect: false,
	unknown: [],
};
const fixtureLongOffline: RemoteStatus = {
	target: "snowy@한국어-호스트-이름이-아주-긴-원격-서버.internal",
	status: "offline",
	generation: "showcase-long",
	aliases: fixtureRemoteAliases,
	autoReconnect: false,
	unknown: [],
};

function withFixturePeers(selected: RemoteStatus, peers: RemoteStatus[]): RemoteStatus {
	return { ...selected, peers: peers.filter(peer => peer.target !== selected.target) };
}

function withoutFixturePeers(status: RemoteStatus): RemoteStatus {
	const copy = { ...status };
	delete copy.peers;
	return copy;
}

function fixtureStatuses(state: RemoteStatus): RemoteStatus[] {
	return [state, ...(state.peers ?? [])];
}

function fixtureAggregate(selected: RemoteStatus | null, statuses: RemoteStatus[], aliases: string[]): RemoteStatus {
	const peers = new Map<string, RemoteStatus>();
	for (const status of statuses) {
		if (!status.target || (selected && status.target === selected.target) || peers.has(status.target)) continue;
		peers.set(status.target, withoutFixturePeers(status));
	}
	const base: RemoteStatus = selected ?? {
		target: "",
		generation: "",
		status: "offline",
		autoReconnect: true,
		unknown: [],
		aliases,
	};
	return { ...withoutFixturePeers(base), aliases, peers: Array.from(peers.values()) };
}

const connectionsFixtures: ConnectionsFixture[] = [
	{
		enLabel: "Offline",
		koLabel: "오프라인",
		hintEn: "Disconnected workspaces stay stale, not failed.",
		hintKo: "연결이 끊긴 작업 공간은 실패가 아니라 오래된 상태로 표시합니다.",
		state: withFixturePeers(fixtureLongOffline, [fixtureConnectedStatus, fixtureRenderStatus, fixtureWorkerError]),
	},
	{
		enLabel: "Connecting",
		koLabel: "연결 중",
		hintEn: "A connection attempt is in progress.",
		hintKo: "연결 시도가 진행 중입니다.",
		state: withFixturePeers({ ...fixtureConnectedStatus, status: "connecting" }, [
			fixtureLongOffline,
			fixtureWorkerError,
		]),
	},
	{
		enLabel: "Connected",
		koLabel: "연결됨",
		hintEn: "Connected with version and home details.",
		hintKo: "버전과 홈 폴더 정보가 있는 연결 상태입니다.",
		state: withFixturePeers(fixtureConnectedStatus, [fixtureRenderStatus, fixtureWorkerError, fixtureLongOffline]),
	},
	{
		enLabel: "Folder browser",
		koLabel: "폴더 탐색",
		hintEn: "Initial browse screen with remote folders.",
		hintKo: "원격 폴더 탐색으로 시작하는 화면입니다.",
		state: withFixturePeers(fixtureConnectedStatus, [fixtureRenderStatus, fixtureWorkerError, fixtureLongOffline]),
		browse: true,
	},
	{
		enLabel: "Error",
		koLabel: "오류",
		hintEn: "The SSH connection failed and shows its diagnostic.",
		hintKo: "SSH 연결이 실패하고 진단 메시지를 표시합니다.",
		state: withFixturePeers(fixtureWorkerError, [fixtureConnectedStatus, fixtureRenderStatus, fixtureLongOffline]),
	},
	{
		enLabel: "Unknown outcomes",
		koLabel: "미확인 요청",
		hintEn: "Unknown outcomes are acknowledged separately and never rerun.",
		hintKo: "미확인 요청은 재실행 없이 각각 확인 처리합니다.",
		state: withFixturePeers(
			{
				...fixtureConnectedStatus,
				unknown: [
					{ id: "DESIGN-ONLY-request-7f3a", method: "session.send" },
					{ id: "DESIGN-ONLY-request-91bc", method: "workspace.open" },
				],
			},
			[fixtureRenderStatus, fixtureWorkerError],
		),
	},
	{
		enLabel: "Inspect while active",
		koLabel: "활성 유지",
		hintEn: "Two connected destinations; inspecting one keeps the other workspace live.",
		hintKo: "두 SSH 대상이 연결되어 있고, 하나를 살펴봐도 다른 작업 공간은 유지됩니다.",
		state: withFixturePeers(fixtureRenderStatus, [fixtureConnectedStatus, fixtureWorkerError]),
	},
];

function fixtureFolderListing(path?: string): { path: string; parent: string | null; folders: string[] } {
	if (!path || path === "/home/snowy") {
		return {
			path: "/home/snowy",
			parent: "/home",
			folders: ["/home/snowy/프로젝트", "/home/snowy/문서", "/home/snowy/긴-한국어-폴더-이름-예시"],
		};
	}
	if (path === "/home") return { path, parent: "/", folders: ["/home/snowy"] };
	if (path === "/") return { path, parent: null, folders: ["/home"] };
	if (path === "/home/snowy/프로젝트") {
		return {
			path,
			parent: "/home/snowy",
			folders: ["/home/snowy/프로젝트/gajae-code", "/home/snowy/프로젝트/desktop-app"],
		};
	}
	if (path === "/home/snowy/프로젝트/gajae-code") {
		return {
			path,
			parent: "/home/snowy/프로젝트",
			folders: [
				"/home/snowy/프로젝트/gajae-code/packages/desktop",
				"/home/snowy/프로젝트/gajae-code/docs/아주-긴-한국어-문서-폴더-이름",
			],
		};
	}
	const cut = path.lastIndexOf("/");
	return { path, parent: cut > 0 ? path.slice(0, cut) : "/", folders: [] };
}

function ConnectionsShowcase() {
	const korean = useLocale() === "ko";
	const [selected, setSelected] = useState(0);
	const [open, setOpen] = useState(false);
	const [live, setLive] = useState<RemoteStatus>(connectionsFixtures[0].state);
	const [browseInitial, setBrowseInitial] = useState(Boolean(connectionsFixtures[0].browse));
	const [notice, setNotice] = useState("");

	function choose(index: number) {
		const fixture = connectionsFixtures[index];
		setSelected(index);
		setLive(fixture.state);
		setBrowseInitial(Boolean(fixture.browse));
		setNotice(korean ? fixture.hintKo : fixture.hintEn);
	}

	async function act(action: string, params?: Record<string, unknown>): Promise<unknown> {
		const current = live;
		const statuses = fixtureStatuses(current);
		if (action === "inspect") {
			const target = typeof params?.target === "string" ? params.target : "";
			if (target && !statuses.some(status => status.target === target)) throw new Error("Unknown SSH destination");
			const selected = target ? (statuses.find(status => status.target === target) ?? null) : null;
			const next = fixtureAggregate(selected ? withoutFixturePeers(selected) : null, statuses, current.aliases);
			setLive(next);
			setNotice(korean ? `연결 선택: ${target || "새 연결"}` : `Inspecting: ${target || "new connection"}`);
			return next;
		}
		if (action === "connect") {
			const target = (typeof params?.target === "string" ? params.target : current.target).trim();
			if (!target) throw new Error("Invalid SSH target");
			const autoReconnect = params?.autoReconnect === true;
			const existing = statuses.find(status => status.target === target);
			const connected: RemoteStatus = {
				...(existing
					? withoutFixturePeers(existing)
					: { target, generation: "showcase", aliases: current.aliases, autoReconnect, unknown: [] }),
				target,
				status: "connected",
				autoReconnect,
				error: undefined,
				version: existing?.version ?? "0.1.0",
				home: existing?.home ?? fixtureRemoteHome,
			};
			const next = fixtureAggregate(connected, [connected, ...statuses], current.aliases);
			setLive(next);
			setNotice(korean ? `연결 요청: ${target}` : `Connect requested: ${target}`);
			return next;
		}
		if (action === "disconnect") {
			const target = typeof params?.target === "string" ? params.target : current.target;
			const generation = typeof params?.generation === "string" ? params.generation : current.generation;
			const targetStatus = statuses.find(status => status.target === target && status.target !== "");
			if (!targetStatus || targetStatus.generation !== generation) throw new Error("Remote connection unavailable");
			const disconnected: RemoteStatus = {
				...withoutFixturePeers(targetStatus),
				status: "offline",
				error: undefined,
				version: undefined,
				home: undefined,
			};
			const updated = statuses.map(status =>
				status.target === target && status.target !== "" ? disconnected : status,
			);
			const selected = current.target ? (updated.find(status => status.target === current.target) ?? null) : null;
			const next = fixtureAggregate(selected, updated, current.aliases);
			setLive(next);
			setNotice(korean ? "연결 해제 요청됨" : "Disconnect requested");
			return next;
		}
		if (action === "folders") {
			const path = typeof params?.path === "string" ? params.path : undefined;
			const listing = fixtureFolderListing(path);
			setNotice(korean ? `폴더 조회: ${listing.path}` : `Folders requested: ${listing.path}`);
			return listing;
		}
		if (action === "acknowledge") {
			const id = typeof params?.id === "string" ? params.id : "";
			const target = typeof params?.target === "string" ? params.target : current.target;
			const generation = typeof params?.generation === "string" ? params.generation : current.generation;
			const targetStatus = statuses.find(status => status.target === target && status.target !== "");
			if (!targetStatus || targetStatus.generation !== generation) throw new Error("Remote connection unavailable");
			const updated: RemoteStatus = {
				...withoutFixturePeers(targetStatus),
				unknown: targetStatus.unknown.filter(item => item.id !== id),
			};
			const statusList = statuses.map(status =>
				status.target === target && status.target !== "" ? updated : status,
			);
			const selected = current.target ? (statusList.find(status => status.target === current.target) ?? null) : null;
			const next = fixtureAggregate(selected, statusList, current.aliases);
			setLive(next);
			setNotice(korean ? `미확인 요청 확인: ${id}` : `Acknowledged: ${id}`);
			return next;
		}
		setNotice(korean ? `로컬 픽스처 동작: ${action}` : `Local fixture action: ${action}`);
		return { ok: true };
	}

	return (
		<section id="showcase-connections">
			<h2>{korean ? "연결" : "Connections"}</h2>
			<p className="muted">
				{korean
					? "디자인 예시일 뿐이며 SSH, 데몬, 호스트로 실제 요청을 보내지 않습니다."
					: "Design fixture only; nothing here connects to SSH, the daemon, or the Host."}
			</p>
			<div className="actions" role="group" aria-label={korean ? "연결 상태 예시" : "Connection state fixtures"}>
				{connectionsFixtures.map((fixture, index) => (
					<Button key={fixture.enLabel} aria-pressed={selected === index} onClick={() => choose(index)}>
						{korean ? fixture.koLabel : fixture.enLabel}
					</Button>
				))}
			</div>
			<div className="actions">
				<Button className="primary" onClick={() => setOpen(true)}>
					{korean ? "연결 대화상자 열기" : "Open Connections dialog"}
				</Button>
			</div>
			<p className="showcase-result" role="status">
				{notice ||
					(korean
						? "상태를 고른 뒤 연결 대화상자를 열어 확인하세요."
						: "Choose a state, then open the Connections dialog to inspect it.")}
			</p>
			{open && (
				<Connections
					key={`${live.target}:${live.generation}`}
					state={live}
					browse={browseInitial}
					onClose={() => setOpen(false)}
					onAction={act}
					onSwitch={target =>
						setNotice(
							target
								? korean
									? `원격으로 전환 요청: ${target}`
									: `Switch to remote requested: ${target}`
								: korean
									? "로컬로 전환 요청"
									: "Switch to local requested",
						)
					}
					onOpen={async path => {
						setNotice(korean ? `현재 폴더 열기 요청: ${path}` : `Open current folder requested: ${path}`);
					}}
				/>
			)}
		</section>
	);
}

export default function Showcase() {
	const locale = useLocale();
	const [draft, setDraft] = useState("");
	const [attachments, setAttachments] = useState<DesktopAttachmentDraft[]>([]);
	const [populatedDraft, setPopulatedDraft] = useState(t("showcase.draftPopulated"));
	const [runningDraft, setRunningDraft] = useState(t("showcase.draftRunning"));
	const [dialog, setDialog] = useState(false);
	const [answer, setAnswer] = useState("");
	const [selected, setSelected] = useState("running");
	const [fixtureTab, setFixtureTab] = useState<SettingsTab>("general");
	const [fixtureKeySaved, setFixtureKeySaved] = useState(false);
	const [fixtureTheme, setFixtureTheme] = useState<DesktopThemeId>(readThemePreference);
	function previewTheme(id: DesktopThemeId) {
		setFixtureTheme(id);
		applyTheme(id);
	}
	const session: DesktopSession = {
		id: "showcase",
		projectId: "fixture",
		title: t("showcase.sessionTitle"),
		starred: false,
		status: "idle",
		imageInput: null,
		operatorRunning: false,
		controlGeneration: null,
		messages: [],
	};
	return (
		<main className="showcase">
			<header className="showcase-heading">
				<img className="brand-mark showcase-brand" src={gajaeMark} alt="" aria-hidden="true" />
				<span className="showcase-eyebrow">{t("showcase.eyebrow")}</span>
				<h1>{t("showcase.title")}</h1>
				<p>{t("showcase.intro")}</p>
				<nav className="showcase-index" aria-label={t("showcase.navLabel")}>
					<a href="#showcase-sessions">{t("showcase.navSessions")}</a>
					<a href="#showcase-messages">{t("showcase.navMessages")}</a>
					<a href="#showcase-questions">{t("showcase.navQuestions")}</a>
					<a href="#showcase-models">{t("showcase.navModels")}</a>
					<a href="#showcase-mcp">{t("showcase.navMcp")}</a>
					<a href="#showcase-session-info">{t("showcase.navSessionInfo")}</a>
					<a href="#showcase-btw">{t("showcase.navBtw")}</a>
					<a href="#showcase-fork">{t("showcase.navFork")}</a>
					<a href="#showcase-session-work">{t("todo.showcaseNavSessionWork")}</a>
					<a href="#showcase-session-state">{t("showcase.navSessionState")}</a>
					<a href="#showcase-composers">{t("showcase.navComposers")}</a>
					<a href="#showcase-settings">{t("showcase.navSettings")}</a>
					<a href="#showcase-settings-tabs">{t("showcase.navSettingsTabs")}</a>
					<ShowcaseToolCallsNav />
					<ShowcaseTodoNav />
					<ShowcaseToolCatalogNav />
					<ProvidersShowcaseNav />
					<ShowcaseSessionNav />
					<a href="#showcase-connections">{locale === "ko" ? "연결" : "Connections"}</a>
				</nav>
			</header>
			<section id="showcase-sessions">
				<h2>{t("showcase.sessionsHeading")}</h2>
				<p className="muted">{t("showcase.sessionsNote")}</p>
				{(["idle", "done", "running", "waiting", "error"] as const).map(status => (
					<SessionRow
						key={status}
						session={{ ...session, id: status, status, starred: false }}
						selected={selected === status}
						onSelect={() => setSelected(status)}
					/>
				))}
			</section>
			<section id="showcase-toolbar">
				<h2>{t("showcase.toolbarHeading")}</h2>
				<div className="actions">
					<Button onClick={() => setDialog(true)}>
						<Settings2 aria-hidden="true" />
						{t("showcase.openSettings")}
					</Button>
					<Button disabled>
						<LoaderCircle aria-hidden="true" />
						{t("showcase.loading")}
					</Button>
					<Button className="primary" onClick={() => setAnswer(t("showcase.answerNewConversation"))}>
						<Plus aria-hidden="true" />
						{t("showcase.newConversation")}
					</Button>
					<Button disabled>
						<Command aria-hidden="true" />
						{t("showcase.unavailable")}
					</Button>
				</div>
				<p className="path">{t("showcase.longPath")}</p>
			</section>
			<section id="showcase-messages">
				<h2>{t("showcase.messagesHeading")}</h2>
				<Message
					message={{
						id: "1",
						role: "user",
						text: t("showcase.userMessage"),
						copy: { entryId: "DESIGN-ONLY-prompt", sessionGeneration: 1 },
					}}
					onCopy={async () => t("showcase.userMessage")}
				/>
				<Message
					message={{
						id: "2",
						role: "assistant",
						text: t("showcase.assistantMarkdown"),
						copy: { entryId: "DESIGN-ONLY-answer", sessionGeneration: 1 },
					}}
					onCopy={async () => t("showcase.assistantMarkdown")}
				/>
				<Message
					message={{
						id: "3",
						role: "tool",
						toolName: "read",
						text: Array.from({ length: 100 }, (_, index) =>
							t("showcase.toolLongOutputLine", { line: index + 1 }),
						).join("\n"),
						truncated: true,
					}}
				/>
				<Message
					message={{
						id: "4",
						role: "tool",
						toolName: "bash",
						isError: true,
						text: t("showcase.toolErrorOutput"),
					}}
				/>
				<Message
					message={{
						id: "wide-table",
						role: "assistant",
						text: [
							"| 작업 | 상태 | 담당자 | 변경 사항 | 배포 대상 | 다음 단계 |",
							"| --- | --- | --- | --- | --- | --- |",
							"| 세션 복원 | 대기 중 | Desktop | 마지막 대화 불러오기 | macOS | 모델 선택 후 다시 시도 |",
						].join("\n"),
					}}
				/>
				<div id="showcase-message-empty-assistant">
					<p className="muted">{t("showcase.emptyAssistantNote")}</p>
					<Message message={{ id: "5", role: "assistant", text: "" }} />
				</div>
				<div id="showcase-message-thinking">
					<p className="muted">{t("showcase.thinkingOnlyNote")}</p>
					<Message
						message={{
							id: "thinking",
							role: "assistant",
							text: "",
							blocks: [
								{
									type: "thinking",
									text: t("showcase.thinkingOnlyMarkdown"),
								},
							],
						}}
					/>
				</div>
				<div id="showcase-message-image-only">
					<p className="muted">{t("showcase.imageOnlyNote")}</p>
					<Message
						message={{
							id: "image",
							role: "user",
							text: "",
							blocks: [{ type: "image", mimeType: "image/png", data: transcriptPreviewImage }],
						}}
					/>
				</div>
				<div id="showcase-message-mixed">
					<p className="muted">{t("showcase.mixedNote")}</p>
					<Message
						message={{
							id: "mixed",
							role: "assistant",
							text: "",
							blocks: [
								{ type: "text", text: t("showcase.mixedBefore") },
								{ type: "thinking", text: t("showcase.mixedThinking") },
								{ type: "image", mimeType: "image/png", data: transcriptPreviewImage },
								{ type: "text", text: t("showcase.mixedAfter") },
							],
						}}
					/>
				</div>
				<div id="showcase-message-tool-image">
					<p className="muted">{t("showcase.toolImageNote")}</p>
					<Message
						message={{
							id: "tool-image",
							role: "tool",
							toolName: "read",
							text: "",
							blocks: [
								{ type: "text", text: t("showcase.toolImageText") },
								{ type: "image", mimeType: "image/png", data: transcriptPreviewImage },
							],
						}}
					/>
				</div>
				<div id="showcase-message-image-unavailable">
					<p className="muted">{t("showcase.imageUnavailableNote")}</p>
					<Message
						message={{
							id: "unavailable",
							role: "assistant",
							text: "",
							blocks: [
								{ type: "image-unavailable", reason: t("showcase.imageUnavailableReason") },
								{ type: "image", mimeType: "image/png", data: "AAAA" },
							],
						}}
					/>
				</div>
				<Message
					message={{
						id: "6",
						role: "system",
						text: t("showcase.systemMessage"),
					}}
				/>
			</section>
			<section id="showcase-questions">
				<h2>{t("showcase.questionsHeading")}</h2>
				{(["select", "confirm", "input", "editor"] as const).map(kind => (
					<QuestionCard
						key={kind}
						question={{
							id: kind,
							sessionId: "showcase",
							kind,
							title: t("showcase.questionTitle", { kind }),
							options: [
								t("showcase.questionOptionKeep"),
								t("showcase.questionOptionReview"),
								t("showcase.questionOptionLong"),
							],
							initialValue: kind === "editor" ? t("showcase.questionEditorValue") : "",
							message: t("showcase.questionMessage"),
						}}
						onAnswer={value => setAnswer(t("showcase.questionAnswerNotice", { value: String(value) }))}
					/>
				))}
				<QuestionCard
					question={{
						id: "pending",
						sessionId: "showcase",
						kind: "input",
						title: t("showcase.questionPendingTitle"),
						initialValue: t("showcase.questionPendingValue"),
						message: t("showcase.questionPendingMessage"),
					}}
					pending
					onAnswer={() => {}}
				/>
			</section>
			<section id="showcase-feedback">
				<h2>{t("showcase.feedbackHeading")}</h2>
				<ErrorBanner>{t("showcase.disconnectedBanner")}</ErrorBanner>
				<div className="empty">
					<MessageSquare aria-hidden="true" />
					<h2>{t("showcase.emptyTitle")}</h2>
					<p>{t("showcase.emptyBody")}</p>
				</div>
				<p className="notice">
					<CircleHelp aria-hidden="true" />
					{t("showcase.noticeUnsupported")}
				</p>
			</section>
			<section id="showcase-models">
				<h2>{t("showcase.modelsHeading")}</h2>
				<p className="muted">{t("showcase.modelsNote")}</p>
				<h3>{t("showcase.modelsActiveHeading")}</h3>
				<FixtureControls />
				<h3>{t("showcase.modelsDisabledHeading")}</h3>
				<FixtureControls disabled />
				<h3>{t("showcase.modelsPendingHeading")}</h3>
				<FixtureControls pending />
				<h3>{t("showcase.modelsEmptyHeading")}</h3>
				<FixtureControls empty />
				<h3>{t("showcase.reasoningAlwaysOnHeading")}</h3>
				<ReasoningSelect
					thinking={{
						level: null,
						options: [],
						scope: "session",
						available: false,
						mode: "always-on",
						reason: t("showcase.reasoningAlwaysOnReason"),
					}}
					onChange={() => {}}
				/>
			</section>
			<section id="showcase-mcp">
				<h2>{t("showcase.mcpHeading")}</h2>
				<FixtureMcpPanel />
			</section>
			<section id="showcase-session-info">
				<h2>{t("showcase.sessionInfoHeading")}</h2>
				<FixtureSessionInfoPanel />
			</section>
			<section id="showcase-btw">
				<h2>{t("showcase.btwHeading")}</h2>
				<FixtureBtwPanel />
			</section>
			<section id="showcase-fork">
				<h2>{t("showcase.forkHeading")}</h2>
				<FixtureForkPanel />
			</section>
			<section id="showcase-session-work">
				<h2>{t("todo.showcaseSessionWorkHeading")}</h2>
				<FixtureSessionWorkPanel session={session} />
			</section>
			<section id="showcase-session-state">
				<h2>{t("showcase.sessionStateHeading")}</h2>
				<p className="muted">{t("showcase.sessionStateNote")}</p>
				<h3>{t("showcase.sessionStateTodoHeading")}</h3>
				<TodoPanel
					phases={[
						{
							name: "Foundation",
							tasks: [
								{ content: "Read the shipped host projection", status: "completed" },
								{ content: "Project the live todo list", status: "in_progress" },
								{ content: "Render the checklist", status: "pending" },
							],
						},
						{ name: "Polish", tasks: [{ content: "Check the collapsed summary", status: "abandoned" }] },
					]}
				/>
				<h3>{t("showcase.sessionStateGoalHeading")}</h3>
				<GoalStrip
					goal={{
						objective: "Ship the desktop parity work end to end",
						status: "active",
						tokensUsed: 12,
						timeUsedSeconds: 3,
					}}
					onOperate={() => {}}
				/>
				<GoalStrip
					goal={{
						objective: "Paused example with its own actions",
						status: "paused",
						tokensUsed: 0,
						timeUsedSeconds: 0,
					}}
					onOperate={() => {}}
				/>
			</section>
			<section id="showcase-composers">
				<h2>{t("showcase.composersHeading")}</h2>
				<p className="muted">{t("showcase.composersNote")}</p>
				<h3>{t("showcase.composerEmptyHeading")}</h3>
				<Composer
					value={draft}
					onChange={setDraft}
					attachment={
						<AttachmentPicker
							sessionId="showcase"
							attachments={attachments}
							supportsImageInput
							mediaInput={{ video: true, audio: true }}
							onChange={(_session, update) => setAttachments(update)}
						/>
					}
					attachments={
						<AttachmentList
							sessionId="showcase"
							attachments={attachments}
							supportsImageInput
							mediaInput={{ video: true, audio: true }}
							onChange={(_session, update) => setAttachments(update)}
						/>
					}
					hasAttachments={attachments.length > 0}
					onSend={() => setAnswer(t("showcase.answerEmptySent"))}
					onStop={() => {}}
					autocomplete={{
						owner: "showcase-fixture",
						complete: async (text, cursor) => ({
							items: Array.from({ length: 24 }, (_, index) => {
								const file = text.slice(0, cursor).includes("@");
								const value = file ? `src/fixture-file-${index + 1}.ts` : `fixture-command-${index + 1}`;
								const replacement = `${file ? "@" : "/"}${value} `;
								return {
									value,
									label: `${file ? "@" : "/"}${value}`,
									description: "Local showcase fixture · changes the draft only",
									text: replacement,
									cursor: replacement.length,
								};
							}),
						}),
					}}
					busy={false}
					controls={<FixtureControls />}
				/>
				<h3>{t("showcase.composerPopulatedHeading")}</h3>
				<Composer
					value={populatedDraft}
					onChange={setPopulatedDraft}
					onSend={() => setAnswer(t("showcase.answerPopulatedSent"))}
					onStop={() => {}}
					busy={false}
					controls={<FixtureControls />}
				/>
				<h3>{t("showcase.composerRunningHeading")}</h3>
				<Composer
					value=""
					onChange={() => {}}
					onSend={() => {}}
					onStop={() => setAnswer(t("showcase.answerStopped"))}
					busy
					controls={<FixtureControls running />}
				/>
				<h3>{t("showcase.composerRunningDraftHeading")}</h3>
				<Composer
					value={runningDraft}
					onChange={setRunningDraft}
					onSend={() => setAnswer(t("showcase.answerQueued"))}
					onStop={() => setAnswer(t("showcase.answerStopped"))}
					busy
					controls={<FixtureControls running />}
				/>
				<h3>{t("showcase.composerDisconnectedHeading")}</h3>
				<Composer
					value={t("showcase.composerDisconnectedDraft")}
					onChange={() => {}}
					onSend={() => {}}
					onStop={() => {}}
					busy={false}
					disabled
					controls={<FixtureControls disabled />}
				/>
				<h3>{t("showcase.composerPlainHeading")}</h3>
				<Composer
					value={draft}
					onChange={setDraft}
					onSend={() => setAnswer(t("showcase.answerPlainSent"))}
					onStop={() => {}}
					busy={false}
				/>
			</section>
			<section id="showcase-settings">
				<h2>{t("showcase.settingsHeading")}</h2>
				<SettingField
					setting={{
						path: "example.mode",
						value: "safe",
						type: "string",
						writable: true,
						choices: ["safe", "review"],
						description: t("showcase.settingDescription"),
					}}
					onSave={value => setAnswer(t("showcase.answerSetting", { value: String(value) }))}
				/>
				<SettingField
					setting={{ path: "example.readonly", value: true, type: "boolean", writable: false }}
					onSave={() => {}}
				/>
				<SettingField
					setting={{
						path: "example.pending",
						value: t("showcase.settingPendingValue"),
						type: "string",
						writable: true,
					}}
					pending
					onSave={() => {}}
				/>
			</section>
			<section id="showcase-settings-tabs">
				<h2>{t("showcase.settingsTabsHeading")}</h2>
				<p className="muted">{t("showcase.settingsTabsNote")}</p>
				<h3>{t("showcase.settingsTabsFullHeading")}</h3>
				<div className="settings-dialog">
					<SettingsTabs prefix="showcase-settings" active={fixtureTab} onSelect={setFixtureTab} />
					<FixtureSettingsPanels
						prefix="showcase-settings"
						active={fixtureTab}
						theme={fixtureTheme}
						onThemeChange={previewTheme}
						saved={fixtureKeySaved}
						onSaved={() => setFixtureKeySaved(true)}
					/>
				</div>
				<h3>{t("showcase.settingsTabsNarrowHeading")}</h3>
				<div className="settings-dialog" style={{ maxWidth: 320 }}>
					<SettingsTabs prefix="showcase-narrow" active={fixtureTab} onSelect={setFixtureTab} />
					<FixtureSettingsPanels
						prefix="showcase-narrow"
						active={fixtureTab}
						theme={fixtureTheme}
						onThemeChange={previewTheme}
						saved={fixtureKeySaved}
						onSaved={() => setFixtureKeySaved(true)}
					/>
				</div>
			</section>
			<ShowcaseToolCalls />
			<ShowcaseTodo />
			<ShowcaseToolCatalog />
			<ProvidersShowcase />
			<ShowcaseSession />
			<ConnectionsShowcase />
			<p className="showcase-result" role="status">
				{answer || t("showcase.answerIdle")}
			</p>
			{dialog && (
				<Modal title={t("showcase.modalTitle")} onClose={() => setDialog(false)}>
					<p>{t("showcase.modalBody")}</p>
					<label>
						{t("showcase.modalFieldLabel")}
						<input type="password" autoComplete="off" />
					</label>
					<Button onClick={() => setDialog(false)}>{t("showcase.modalClose")}</Button>
				</Modal>
			)}
		</main>
	);
}
