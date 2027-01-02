import type {
	DesktopActivityAcknowledgement,
	DesktopActivityDetail,
	DesktopActivityGateAnswer,
	DesktopActivityOperation,
	DesktopActivityRef,
} from "@gajae-code/desktop-host/activity-protocol";
import type { DesktopGatePresentation } from "@gajae-code/desktop-host/gate-presentation-protocol";
import type {
	DesktopMcpAction,
	DesktopMcpOperationResult,
	DesktopMcpRef,
	DesktopMcpSnapshot,
} from "@gajae-code/desktop-host/mcp-protocol";
import type { DesktopOperatorFoldResult, DesktopOperatorOperation } from "@gajae-code/desktop-host/operator-protocol";
import type {
	DesktopModelProfile,
	DesktopModelRolePreference,
	DesktopPreferenceAction,
	DesktopPreferenceResult,
	DesktopPreferences,
} from "@gajae-code/desktop-host/preferences-protocol";
import type {
	DesktopActivityUpdate,
	DesktopCommandResult,
	DesktopCompletionResult,
	DesktopDeliveryReceipt,
	DesktopDiffResult,
	DesktopForkResult,
	DesktopFrame,
	DesktopHistory,
	DesktopMessage,
	DesktopMethod,
	DesktopModel,
	DesktopReleaseResult,
	DesktopSession,
	DesktopSetting,
	DesktopSnapshot,
	DesktopThinkingLevel,
} from "@gajae-code/desktop-host/protocol";
import type { DesktopSessionInfo, DesktopSessionPullRequest } from "@gajae-code/desktop-host/session-info-protocol";
import {
	ChevronRight,
	Command,
	FileDiff,
	FileOutput,
	FolderOpen,
	Gauge,
	GitFork,
	ListChecks,
	MoreHorizontal,
	Network,
	PanelLeftClose,
	PanelLeftOpen,
	Plus,
	RotateCcw,
	Settings2,
	Target,
	Trash2,
	Unplug,
	WifiOff,
	Wrench,
} from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { AssistantBody } from "./AssistantBody";
import {
	AttachmentDropOverlay,
	AttachmentList,
	AttachmentPicker,
	addDesktopAttachmentFiles,
	type DesktopAttachmentDraft,
	desktopTransferFiles,
	uploadDesktopAttachments,
} from "./AttachmentPicker";
import gajaeMark from "./assets/gajae-mark.png";
import { BtwDialog } from "./BtwDialog";
import {
	DesktopRequestError,
	type request as localRequest,
	type subscribe as localSubscribe,
	openExternalUrl,
	selectProject,
	validateDesktopRequest,
} from "./bridge";
import {
	Button,
	Composer,
	ErrorBanner,
	Message,
	Modal,
	type PromptControls,
	QuestionCard,
	SessionRow,
	SettingField,
	sessionStatusLabels,
} from "./components";
import {
	LOCAL_DRAFTS_KEY,
	nextDraftRevision,
	observeDraftRevision,
	readLocalDrafts,
	restoreAttachments,
	restoreDraft,
	restoreDraftInOrder,
} from "./composer-draft";
import {
	commitDraftAndDelivery,
	type DeliveryRecovery,
	type DurableDraft,
	deleteDelivery,
	draftStorageKey,
	loadDeliveries,
	loadDrafts,
	nextDeliverySequence,
	recoveriesDroppedWithConversation,
	recoveryNotice,
	saveDelivery,
	saveDrafts,
} from "./delivery-recovery";
import { ForkPanel } from "./ForkPanel";
import { GateDialog } from "./GateDialog";
import { t, useLocale } from "./i18n";
import { McpPanel } from "./McpPanel";
import { ModelDefaultsDialog } from "./ModelDefaultsDialog";
import { ModelPicker } from "./ModelPicker";
import { OperatorPanel } from "./OperatorPanel";
import { ProviderOnboardingNotice, useProviderOnboarding } from "./ProviderOnboardingNotice";
import { ProvidersDialog } from "./ProvidersDialog";
import { ProvidersSummary } from "./ProvidersPanel";
import { ReasoningSelect } from "./ReasoningSelect";
import { DeleteConversationConfirmation, RecoveryCard, recoveryDiscardLabel } from "./RecoveryConversation";
import { RemoteWorkspace, useWorkspace } from "./RemoteWorkspace";
import { Select } from "./Select";
import {
	HeldConversationNotice,
	ReleaseConfirmation,
	releaseConfirmTitle,
	SessionConnectionNotice,
} from "./SessionConnection";
import { connectionState, SessionConnectionBadge } from "./SessionConnectionMark";
import { SessionHudPanel } from "./SessionHudPanel";
import { hasSessionWorkContent, SessionWorkPanel } from "./SessionWorkPanel";
import { SessionWorkProgress, sessionWorkLabel } from "./SessionWorkProgress";
import { SettingsSection, type SettingsTab, SettingsTabs, settingsPanelId, settingsTabId } from "./SettingsTabs";
import { ThemeOptions } from "./ThemeOptions";
import { ToolCatalogDialog } from "./ToolCatalogDialog";
import {
	applyFontSize,
	applyTheme,
	clampFontSize,
	type DesktopThemeId,
	MAX_FONT_SIZE,
	MIN_FONT_SIZE,
	readFontSizePreference,
	readThemePreference,
	writeFontSizePreference,
	writeThemePreference,
} from "./themes";
import { groupTranscript, TranscriptEntry, transcriptAnchorIndex, useTranscriptRuns } from "./transcript-groups";
import { UpdatesNotification, UpdatesPanel, useDesktopUpdates } from "./UpdatesPanel";
import "./styles.css";

type Dialog =
	| "settings"
	| "fork"
	| "delete"
	| "tools"
	| "goal"
	| "result"
	| "activity-detail"
	| "session-actions"
	| "operator"
	| "mcp"
	| "session-info"
	| "btw"
	| "release"
	| null;
/** One conversation's model list and preferences; each lands when its own request answers. */
function modelOwnerKey(session: DesktopSession): string {
	return `${session.id}:${session.controlGeneration}:${session.writerId ?? ""}`;
}

interface ModelCatalog {
	defaults?: DesktopPreferences["defaults"];
	writerId?: string;
	sessionId: string;
	generation: number | null;
	models: DesktopModel[];
	roles?: DesktopModelRolePreference[];
	profiles?: DesktopModelProfile[];
	/** No settled list yet for this owner. */
	loading: boolean;
	/** A refresh keeps the last confirmed list visible. */
	refreshing?: boolean;
	/** Preferences (presets, roles) are still arriving; the model list does not wait for them. */
	preferencesLoading?: boolean;
	modelsError?: string;
	preferencesError?: string;
	/** Both errors, for display. */
	error?: string;
}

function withCatalogError(catalog: ModelCatalog): ModelCatalog {
	const errors = [catalog.modelsError, catalog.preferencesError].filter((error): error is string => !!error);
	const { error: _previous, ...rest } = catalog;
	return errors.length ? { ...rest, error: errors.join("\n") } : rest;
}

interface GateView {
	sessionId: string;
	presentation: DesktopGatePresentation;
	presented: boolean;
	retiring?: { nonce: string };
}
const textOf = (value: unknown) =>
	typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? t("shell.noResult"));
const isFinalDelivery = (disposition: DesktopDeliveryReceipt["disposition"]) =>
	["completed", "cancelled", "refused", "removed", "failed"].includes(disposition);
/** The host accepts a selection or preference write once the session is no longer live. */
const isSettled = (session: DesktopSession) =>
	!["running", "waiting"].includes(session.status) && !session.operatorRunning && (session.queued?.length ?? 0) === 0;
/** Ownership and generation of the view that renders a row's body; a change discards old responses. */
const sessionBodyView = (session: DesktopSession | undefined, connected: boolean) =>
	session
		? `${session.connection?.state ?? "connected"}\u0000${session.writerId ?? ""}\u0000${session.controlGeneration ?? "none"}\u0000${connected}`
		: "";
/** The session's explicit redaction generation, when the Host provides one. */
const sessionSecretEpoch = (session: DesktopSession): number => {
	const value = session.secretEpoch;
	return typeof value === "number" && Number.isSafeInteger(value) ? value : -1;
};
/** The history page's owner, view and redaction generation; a change refreshes the page. */
function historyPageView(session: DesktopSession | undefined, connected: boolean): string {
	if (!session) return "";
	let secretEpoch = sessionSecretEpoch(session);
	for (const message of session.messages) {
		const scope = message.bodyRef ?? message.bodyIdentity;
		if (scope && Number.isSafeInteger(scope.secretEpoch)) secretEpoch = Math.max(secretEpoch, scope.secretEpoch);
	}
	return `${session.id}\u0000${sessionBodyView(session, connected)}\u0000${secretEpoch}`;
}

type GoalOp = "create" | "get" | "resume" | "pause" | "complete" | "drop";
/**
 * The same rule the goal strip applies: a running or waiting turn owns the session, so no
 * operation is offered; otherwise only the operations the current goal state allows.
 */
function goalOperationAllowed(op: GoalOp, session: DesktopSession | undefined): boolean {
	if (session && (session.status === "running" || session.status === "waiting")) return false;
	const status = session?.goal?.status;
	switch (op) {
		case "get":
			return true;
		case "create":
			return status === undefined || status === "complete" || status === "dropped";
		case "resume":
			return status === "paused";
		case "pause":
		case "complete":
			return status === "active";
		case "drop":
			return status !== undefined;
	}
}

interface TranscriptPosition {
	historyLimit: number;
	follow: boolean;
	top: number;
	anchor: { id: string; offset: number } | null;
}
interface TranscriptView {
	sessionId: string;
	position: TranscriptPosition;
	onScroll(): void;
	loadEarlier(): void;
	refresh(): void;
}
/** Memory belongs to one mounted App, never the catalog or browser storage. */
const TRANSCRIPT_MEMORY_LIMIT = 100;
/** Conversations listed per workspace before "Show more" appends another page. */
const SESSION_PAGE = 5;
/** Before paging, a selected row this deep is revealed in place; deeper ones are pinned below the first page. */
const SESSION_REVEAL_LIMIT = SESSION_PAGE * 2;
/** Window focus asks the Host to re-list conversations at most this often. */
const LOOK_SPACING = 5_000;

/**
 * Display order of conversations, matching the terminal's /resume: starred first, then the most
 * recent activity. Rows with equal or missing activity keep reverse catalog order, so the newest
 * creation still leads. Returns a new array; the snapshot itself keeps the stored order.
 */
function displayOrder(sessions: readonly DesktopSession[]): DesktopSession[] {
	const activity = (session: DesktopSession) =>
		typeof session.lastActivityAt === "number" && Number.isFinite(session.lastActivityAt)
			? session.lastActivityAt
			: Number.NEGATIVE_INFINITY;
	// Array.prototype.sort is stable, so ties fall back to the reversed catalog position.
	return sessions.toReversed().sort((left, right) => {
		if (left.starred !== right.starred) return left.starred ? -1 : 1;
		const a = activity(left);
		const b = activity(right);
		return a === b ? 0 : a > b ? -1 : 1;
	});
}
function sidebarFocusTarget(control: HTMLElement) {
	return { control, group: control.closest<HTMLElement>(".project-group") };
}

function restoreSidebarFocus(target: { control: HTMLElement; group: HTMLElement | null } | null) {
	if (!target || (document.activeElement && document.activeElement !== document.body)) return;
	const { control, group } = target;
	if (control.isConnected) control.focus();
	// Activity may have displaced the unselected row beyond the current page.
	if (document.activeElement === document.body && group?.isConnected) {
		(group.querySelector<HTMLElement>(".show-more") ?? group.querySelector<HTMLElement>(".project-toggle"))?.focus();
	}
}

/** True when a floating card paints over the control the user just focused. */
function focusHiddenByCard(card: HTMLElement, target: HTMLElement) {
	const box = target.getBoundingClientRect();
	if (box.width <= 0 || box.height <= 0) return false;
	const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
	return !!hit && card.contains(hit);
}

/** An ack may commit before its response is lost. Retry only the idempotent ack, never the prompt. */
async function acknowledgeDelivery(deliveryId: string, requestFn: typeof localRequest): Promise<void> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const signal = AbortSignal.timeout(5000);
		try {
			await requestFn("delivery.ack", { deliveryId }, undefined, { signal });
			return;
		} catch (error) {
			if (!signal.aborted) throw error;
		}
	}
	throw new Error(t("shell.deliveryAckTimeout"));
}

/** Windows narrower than this start with the sidebar collapsed to their rail. */
const NARROW_LAYOUT = "(max-width: 719px)";
/** Cards dock beside the transcript until this width, then float over it. */
const OVERLAY_CARD_LAYOUT = "(max-width: 1099px)";
export default function App() {
	return (
		<RemoteWorkspace>
			<AppWorkspace />
		</RemoteWorkspace>
	);
}

function AppWorkspace() {
	const locale = useLocale();
	const workspace = useWorkspace();
	const request: typeof localRequest = workspace.request;
	const subscribe: typeof localSubscribe = workspace.subscribe;
	const isRemoteWorkspace = workspace.kind === "remote";
	const recoveryHost = isRemoteWorkspace ? workspace.target : undefined;
	const draftsKey = draftStorageKey(recoveryHost);
	const updates = useDesktopUpdates();
	const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
	const [selected, setSelected] = useState("");
	const selectedRef = useRef(selected);
	const selectionGeneration = useRef(0);
	if (selectedRef.current !== selected) selectionGeneration.current += 1;
	selectedRef.current = selected;
	/** The conversation shown before the current one, where Cancel on a held conversation returns. */
	const previousSelection = useRef("");
	/**
	 * Held conversations the user chose to view read-only, by the holder's pid at that time: a new
	 * holder asks again.
	 */
	const [readOnlyViews, setReadOnlyViews] = useState<Record<string, number>>({});
	/** A held conversation's Fork or Continue here in flight. */
	const [heldPending, setHeldPending] = useState<Record<string, "fork" | "continue">>({});
	const [activity, setActivity] = useState<DesktopActivityUpdate | null>(null);
	const [activityDetail, setActivityDetail] = useState<DesktopActivityDetail | null>(null);
	const [mcp, setMcp] = useState<{ sessionId: string; value: DesktopMcpSnapshot } | null>(null);
	const [sessionInfo, setSessionInfo] = useState<{ sessionId: string; value: DesktopSessionInfo } | null>(null);
	const [pullRequest, setPullRequest] = useState<{
		sessionId: string;
		branch: string | null;
		value: DesktopSessionPullRequest | null;
	} | null>(null);
	const [gateViews, setGateViews] = useState<Record<string, GateView>>({});
	const [operatorDrafts, setOperatorDrafts] = useState<Record<string, string>>({});
	const [operatorOperations, setOperatorOperations] = useState<Record<string, DesktopOperatorOperation>>({});
	const rememberOperator = useCallback(
		(sessionId: string, operation: DesktopOperatorOperation, expectedCurrentId?: string) => {
			setOperatorOperations(previous => {
				const old = previous[sessionId];
				if (expectedCurrentId && old && old.operationId !== expectedCurrentId) return previous;
				if (
					old?.operationId === operation.operationId &&
					old.status === "cancel_requested" &&
					operation.status === "running"
				)
					return previous;
				if (old && old.sessionGeneration > operation.sessionGeneration) return previous;
				if (
					old?.operationId === operation.operationId &&
					old.status !== "running" &&
					old.status !== "cancel_requested" &&
					(operation.status === "running" || operation.status === "cancel_requested")
				)
					return previous;
				return { ...previous, [sessionId]: operation };
			});
		},
		[],
	);
	const gateViewsRef = useRef(gateViews);
	gateViewsRef.current = gateViews;
	// Remote replay can deliver a retirement without its earlier presented event. Keep the owning
	// session/nonce and the retired identities so an absent or terminated approval stays absent.
	const gateRetiringOwners = useRef(new Map<string, { sessionId: string; nonce: string }>());
	const retiredGateIds = useRef(new Set<string>());
	const gateRetiredAckPairs = useRef(new Set<string>());
	const applyActivityUpdate = useCallback((update: DesktopActivityUpdate) => {
		if (update.sessionId !== selectedRef.current) return;
		setActivity(previous =>
			previous?.sessionId === update.sessionId && previous.revision >= update.revision ? previous : update,
		);
		setErrors(previous => {
			const scope = `activity-read:${update.sessionId}`;
			if (!previous[scope]) return previous;
			const next = { ...previous };
			delete next[scope];
			return next;
		});
	}, []);
	const [modelCatalog, setModelCatalog] = useState<ModelCatalog>({
		sessionId: "",
		generation: null,
		models: [],
		loading: false,
	});
	const [theme, setTheme] = useState<DesktopThemeId>(readThemePreference);
	/** Root size in pixels; every layout size in `styles.css` is expressed in rem. */
	const [fontSize, setFontSize] = useState<number>(readFontSizePreference);
	/** What the field shows while it is being typed in; it may hold a partial number. */
	const [fontSizeDraft, setFontSizeDraft] = useState(() => String(readFontSizePreference()));
	const [modelCatalogRevision, setModelCatalogRevision] = useState(0);
	const refreshModelCatalog = useRef(false);
	const [connection, setConnection] = useState(t("shell.connecting"));
	const [fatal, setFatal] = useState(false);
	/**
	 * The native shell supervises one engine for the app's lifetime and never starts another, so a
	 * fatal frame means only quitting and reopening the app brings a host back. A startup failure
	 * without one (listening or the bootstrap request failed) is retried in this window instead.
	 */
	const [hostStopped, setHostStopped] = useState(false);
	/** Bumped by Retry: re-runs the subscribe + bootstrap effect from a clean failed attempt. */
	const [connectionAttempt, setConnectionAttempt] = useState(0);
	const connectionRetryRequested = useRef(false);
	const [connectionCopy, setConnectionCopy] = useState<"idle" | "copied" | "failed">("idle");
	const [errors, setErrors] = useState<Record<string, string>>({});
	/**
	 * Scopes whose error is a refusal about who writes a conversation, by that conversation. The
	 * banner is stale once the conversation's connection changes, so it is cleared then.
	 */
	const connectionRefusals = useRef(new Map<string, string>());
	const [errorOwners, setErrorOwners] = useState<Record<string, { requestId: string; sessionId: string }>>({});
	const [recoveries, setRecoveries] = useState<DeliveryRecovery[]>([]);
	const [recoveryBootstrapSettled, setRecoveryBootstrapSettled] = useState(false);
	const recoveriesRef = useRef<DeliveryRecovery[]>([]);
	const recoveryWork = useRef<Promise<void>>(Promise.resolve());
	const ackFlights = useRef(new Set<string>());
	const [unsentBlocked, setUnsentBlocked] = useState<Record<string, boolean>>({});
	const unsentBlockedRef = useRef(new Set<string>());
	const repairedDeliveryBySession = useRef(new Map<string, string>());
	const unsentRepairs = useRef(new Map<string, string>());
	const restorationFailures = useRef(new Map<string, { sessionId: string; disposition: "refused" | "removed" }>());
	const [, setRestorationRevision] = useState(0);
	const finishUnsentRepair = (id: string, sessionId: string) => {
		unsentRepairs.current.delete(id);
		if (repairedDeliveryBySession.current.get(sessionId) === id) repairedDeliveryBySession.current.delete(sessionId);
		if ([...unsentRepairs.current.values()].includes(sessionId)) return;
		unsentBlockedRef.current.delete(sessionId);
		setUnsentBlocked(previous => ({ ...previous, [sessionId]: false }));
	};
	const [pending, setPending] = useState<Record<string, boolean>>({});
	const locks = useRef(new Set<string>());
	const [localDrafts] = useState(() => {
		try {
			if (!recoveryHost) return readLocalDrafts(localStorage.getItem(LOCAL_DRAFTS_KEY));
			return readLocalDrafts(localStorage.getItem(draftsKey));
		} catch {
			return { texts: {}, revisions: {}, repairs: new Map<string, string>() };
		}
	});
	const [drafts, setDrafts] = useState<Record<string, string>>(localDrafts.texts);
	const [attachmentDrafts, setAttachmentDrafts] = useState<Record<string, DesktopAttachmentDraft[]>>({});
	const [fileDragActive, setFileDragActive] = useState(false);
	const fileDragDepth = useRef(0);
	// These refs are the authoritative draft state during asynchronous durable
	// transactions. A render may still contain an older React snapshot and must
	// never overwrite a handoff that has not yet been published to React.
	const draftsRef = useRef(drafts);
	/** The revision of each text in `draftsRef`; both stores save it with the text it belongs to. */
	const draftRevisions = useRef(localDrafts.revisions);
	const attachmentsRef = useRef(attachmentDrafts);
	/** Every text change goes through here, so the text and its revision never drift apart. */
	const setDraftText = (sessionId: string, text: string, revision = nextDraftRevision()) => {
		draftsRef.current = { ...draftsRef.current, [sessionId]: text };
		draftRevisions.current[sessionId] = revision;
	};
	const durableDraft = (sessionId: string): DurableDraft => ({
		sessionId,
		text: draftsRef.current[sessionId] ?? "",
		revision: draftRevisions.current[sessionId] ?? 0,
		repairedDeliveryId: repairedDeliveryBySession.current.get(sessionId),
		attachments: (attachmentsRef.current[sessionId] ?? []).filter(item => item.status === "ready"),
	});
	const [recoveryReady, setRecoveryReady] = useState(false);
	const draftLocks = useRef(new Set<string>());
	const deferredAttachments = useRef(
		new Map<string, Array<(current: DesktopAttachmentDraft[]) => DesktopAttachmentDraft[]>>(),
	);
	const deferredText = useRef(new Map<string, Array<(current: string) => string>>());
	const [busyDrafts, setBusyDrafts] = useState<Record<string, boolean>>({});
	const lockDraft = (sessionId: string) => {
		draftLocks.current.add(sessionId);
		setBusyDrafts(previous => ({ ...previous, [sessionId]: true }));
	};
	const drainDraft = (sessionId: string) => {
		const textUpdates = deferredText.current.get(sessionId) ?? [];
		deferredText.current.delete(sessionId);
		for (const update of textUpdates) setDraftText(sessionId, update(draftsRef.current[sessionId] ?? ""));
		if (textUpdates.length) setDrafts(draftsRef.current);
		const updates = deferredAttachments.current.get(sessionId) ?? [];
		deferredAttachments.current.delete(sessionId);
		for (const update of updates) {
			const next = update(attachmentsRef.current[sessionId] ?? []);
			attachmentsRef.current = { ...attachmentsRef.current, [sessionId]: next };
		}
		if (updates.length) setAttachmentDrafts(attachmentsRef.current);
	};
	const unlockDraft = (sessionId: string) => {
		drainDraft(sessionId);
		draftLocks.current.delete(sessionId);
		setBusyDrafts(previous => ({ ...previous, [sessionId]: false }));
	};
	const flushDraft = async (sessionId: string) => {
		do {
			drainDraft(sessionId);
			await saveDrafts([durableDraft(sessionId)], recoveryHost);
		} while (deferredText.current.has(sessionId) || deferredAttachments.current.has(sessionId));
	};
	const changeText = (sessionId: string, update: (text: string) => string) => {
		if (draftLocks.current.has(sessionId)) {
			const updates = deferredText.current.get(sessionId) ?? [];
			updates.push(update);
			deferredText.current.set(sessionId, updates);
			return;
		}
		setDraftText(sessionId, update(draftsRef.current[sessionId] ?? ""));
		setDrafts(draftsRef.current);
	};
	const changeAttachments = useCallback(
		(sessionId: string, update: (current: DesktopAttachmentDraft[]) => DesktopAttachmentDraft[]) => {
			if (draftLocks.current.has(sessionId)) {
				const updates = deferredAttachments.current.get(sessionId) ?? [];
				updates.push(update);
				deferredAttachments.current.set(sessionId, updates);
				return;
			}
			const current = attachmentsRef.current[sessionId] ?? [];
			const next = update(current);
			if (next !== current) {
				attachmentsRef.current = { ...attachmentsRef.current, [sessionId]: next };
				setAttachmentDrafts(attachmentsRef.current);
			}
		},
		[],
	);
	const updateRecoveries = useCallback((entries: DeliveryRecovery[]) => {
		recoveriesRef.current = entries;
		setRecoveries(entries);
	}, []);
	const enqueueRecovery = useCallback((work: () => Promise<void>) => {
		recoveryWork.current = recoveryWork.current.then(work).catch(error => {
			setErrors(previous => ({
				...previous,
				global: t("shell.recoveryStorageError", {
					detail: error instanceof Error ? error.message : String(error),
				}),
			}));
		});
	}, []);
	const restoreRecovery = useCallback(
		async (entry: DeliveryRecovery) => {
			lockDraft(entry.sessionId);
			try {
				if (entry.restored) {
					await flushDraft(entry.sessionId);
					return;
				}
				// Recovery records are kept in submission order; texts sent earlier and already back in
				// this composer stay above this one.
				const position = recoveriesRef.current.findIndex(item => item.id === entry.id);
				const earlier = recoveriesRef.current
					.slice(0, position < 0 ? recoveriesRef.current.length : position)
					.filter(item => item.sessionId === entry.sessionId && item.restored)
					.map(item => item.text);
				const currentText = draftsRef.current[entry.sessionId] ?? "";
				const currentAttachments = attachmentsRef.current[entry.sessionId] ?? [];
				const text = restoreDraftInOrder(currentText, entry.text, earlier);
				const attachments = restoreAttachments(currentAttachments, entry.attachments);
				const next = { ...entry, restored: true };
				const revision = nextDraftRevision();
				await commitDraftAndDelivery(
					next,
					{
						sessionId: entry.sessionId,
						text,
						revision,
						repairedDeliveryId: repairedDeliveryBySession.current.get(entry.sessionId),
						attachments: attachments.filter(item => item.status === "ready"),
					},
					recoveryHost,
				);
				updateRecoveries(recoveriesRef.current.map(item => (item.id === entry.id ? next : item)));
				const latestText = draftsRef.current[entry.sessionId] ?? "";
				const latestAttachments = attachmentsRef.current[entry.sessionId] ?? [];
				const mergedText = latestText === currentText ? text : restoreDraftInOrder(latestText, entry.text, earlier);
				const mergedAttachments =
					latestAttachments === currentAttachments
						? attachments
						: restoreAttachments(latestAttachments, entry.attachments);
				// The committed text keeps its revision; a merge with a newer edit is a newer text.
				setDraftText(entry.sessionId, mergedText, latestText === currentText ? revision : undefined);
				attachmentsRef.current = { ...attachmentsRef.current, [entry.sessionId]: mergedAttachments };
				setDrafts(draftsRef.current);
				setAttachmentDrafts(attachmentsRef.current);
				await flushDraft(entry.sessionId);
			} finally {
				unlockDraft(entry.sessionId);
			}
		},
		[updateRecoveries, recoveryHost],
	);
	const finalizeRecovery = useCallback(
		async (entry: DeliveryRecovery) => {
			const finalized = { ...entry, finalizing: true };
			await saveDelivery(finalized, recoveryHost);
			updateRecoveries(recoveriesRef.current.map(item => (item.id === entry.id ? finalized : item)));
			if (ackFlights.current.has(entry.id)) return;
			ackFlights.current.add(entry.id);
			void acknowledgeDelivery(entry.id, request)
				.then(() => {
					enqueueRecovery(async () => {
						const current = recoveriesRef.current.find(item => item.id === entry.id);
						if (!current?.finalizing) return;
						await deleteDelivery(entry.id, recoveryHost);
						updateRecoveries(recoveriesRef.current.filter(item => item.id !== entry.id));
					});
				})
				.catch(error => {
					setErrors(previous => ({
						...previous,
						global: t("shell.deliveryAckError", {
							detail: error instanceof Error ? error.message : String(error),
						}),
					}));
				})
				.finally(() => {
					ackFlights.current.delete(entry.id);
				});
		},
		[updateRecoveries, enqueueRecovery, recoveryHost, request],
	);
	/** The Host already forgot a deleted conversation's receipts; its local records go with it. */
	const dropRecoveries = (sessionId: string) =>
		enqueueRecovery(async () => {
			for (const entry of recoveriesDroppedWithConversation(recoveriesRef.current, sessionId).dropped) {
				await deleteDelivery(entry.id, recoveryHost);
				restorationFailures.current.delete(entry.id);
				if (unsentRepairs.current.has(entry.id)) finishUnsentRepair(entry.id, sessionId);
				updateRecoveries(recoveriesRef.current.filter(item => item.id !== entry.id));
			}
		});
	const reconcileReceipt = useCallback(
		async (receipt: DesktopDeliveryReceipt) => {
			const entry = recoveriesRef.current.find(
				item => item.id === receipt.id && item.sessionId === receipt.sessionId,
			);
			if (!entry) return;
			if (entry.prepared) {
				if (repairedDeliveryBySession.current.get(entry.sessionId) === entry.id) {
					const restored = { ...entry, disposition: "refused" as const, prepared: false, restored: true };
					await commitDraftAndDelivery(restored, durableDraft(entry.sessionId), recoveryHost);
					updateRecoveries(recoveriesRef.current.map(item => (item.id === entry.id ? restored : item)));
				} else await restoreRecovery({ ...entry, disposition: "refused", prepared: false });
				const current = recoveriesRef.current.find(item => item.id === entry.id);
				if (current) await finalizeRecovery(current);
				finishUnsentRepair(entry.id, entry.sessionId);
				return;
			}
			if (unsentRepairs.current.has(entry.id) && entry.restored) await flushDraft(entry.sessionId);
			if (entry.finalizing) {
				await finalizeRecovery(entry);
				if (unsentRepairs.current.has(entry.id)) finishUnsentRepair(entry.id, entry.sessionId);
				return;
			}
			const next = isFinalDelivery(entry.disposition)
				? entry
				: { ...entry, disposition: receipt.disposition, error: receipt.error };
			try {
				await saveDelivery(next, recoveryHost);
				updateRecoveries(recoveriesRef.current.map(item => (item.id === next.id ? next : item)));
				if (next.disposition === "refused" || next.disposition === "removed") await restoreRecovery(next);
			} catch (error) {
				if (next.disposition === "unknown" && !isFinalDelivery(entry.disposition)) {
					updateRecoveries(recoveriesRef.current.map(item => (item.id === entry.id ? next : item)));
				}
				if (next.disposition === "refused" || next.disposition === "removed") {
					restorationFailures.current.set(entry.id, { sessionId: entry.sessionId, disposition: next.disposition });
					setRestorationRevision(revision => revision + 1);
				}
				throw error;
			}
			if (restorationFailures.current.delete(entry.id)) setRestorationRevision(revision => revision + 1);
			if (
				next.disposition === "completed" ||
				next.disposition === "cancelled" ||
				next.disposition === "refused" ||
				next.disposition === "removed"
			) {
				const current = recoveriesRef.current.find(item => item.id === entry.id);
				if (current) await finalizeRecovery(current);
				if (unsentRepairs.current.has(entry.id)) finishUnsentRepair(entry.id, entry.sessionId);
			}
		},
		[restoreRecovery, updateRecoveries, finalizeRecovery, recoveryHost],
	);
	useEffect(() => {
		enqueueRecovery(async () => {
			const [entries, storedDrafts] = await Promise.all([loadDeliveries(recoveryHost), loadDrafts(recoveryHost)]);
			for (const entry of entries)
				if (entry.prepared) {
					unsentBlockedRef.current.add(entry.sessionId);
					unsentRepairs.current.set(entry.id, entry.sessionId);
				}
			setUnsentBlocked(Object.fromEntries([...unsentBlockedRef.current].map(sessionId => [sessionId, true])));
			updateRecoveries(entries);
			const nextDrafts = { ...draftsRef.current };
			const nextAttachments = { ...attachmentsRef.current };
			// Attachments live only in IndexedDB. The text comes from whichever store holds the newer
			// revision: a localStorage edit whose IndexedDB save was cut short wins, while a send or
			// restore committed atomically with its delivery marker outranks the text it replaced.
			for (const draft of storedDrafts) {
				observeDraftRevision(draft.revision);
				const localWins = draft.revision < (draftRevisions.current[draft.sessionId] ?? -1);
				const repairedId = localWins ? localDrafts.repairs.get(draft.sessionId) : draft.repairedDeliveryId;
				nextAttachments[draft.sessionId] = draft.attachments;
				if (repairedId && unsentRepairs.current.get(repairedId) === draft.sessionId) {
					repairedDeliveryBySession.current.set(draft.sessionId, repairedId);
					// localStorage has only text. Recover the files from the prepared record if the
					// durable draft still predates the in-memory repair.
					if (draft.repairedDeliveryId !== repairedId) {
						const entry = entries.find(item => item.id === repairedId);
						if (entry)
							nextAttachments[draft.sessionId] = restoreAttachments(draft.attachments, entry.attachments);
					}
				}
				if (localWins) continue;
				nextDrafts[draft.sessionId] = draft.text;
				draftRevisions.current[draft.sessionId] = draft.revision;
			}
			draftsRef.current = nextDrafts;
			attachmentsRef.current = nextAttachments;
			setDrafts(nextDrafts);
			setAttachmentDrafts(nextAttachments);
			setRecoveryReady(true);
		});
	}, [enqueueRecovery, updateRecoveries, recoveryHost]);
	useEffect(() => {
		if (!recoveryReady) return;
		enqueueRecovery(async () => {
			const ids = new Set([...Object.keys(draftsRef.current), ...Object.keys(attachmentsRef.current)]);
			await saveDrafts([...ids].map(durableDraft), recoveryHost);
		});
	}, [drafts, attachmentDrafts, recoveryReady, enqueueRecovery, recoveryHost]);
	const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
	const [dialog, setDialogState] = useState<Dialog>(null);
	const dialogGeneration = useRef(0);
	const [dialogOwner, setDialogOwner] = useState("");
	/**
	 * Narrow windows hide the sidebar by default. Expanding it there is
	 * a transient choice: it lasts until the window narrows again, and never rewrites the saved
	 * preference that applies once the window is wide enough.
	 */
	const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_LAYOUT).matches);
	const [narrowExpanded, setNarrowExpanded] = useState(false);
	const [cardOverlay, setCardOverlay] = useState(() => window.matchMedia(OVERLAY_CARD_LAYOUT).matches);
	const [compactSidebar, setCompactSidebar] = useState(() => {
		try {
			return localStorage.getItem("gjc.desktop.sidebar-compact") === "true";
		} catch {
			return false;
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem("gjc.desktop.sidebar-compact", String(compactSidebar));
		} catch {
			/* A denied local preference must not disable navigation. */
		}
	}, [compactSidebar]);
	const sidebarCollapsed = narrow ? !narrowExpanded : compactSidebar;
	const [previewSidebar, setPreviewSidebar] = useState(false);
	const sidebarPointerDown = useRef(false);
	const sidebarId = useId();
	useEffect(() => {
		const release = () => {
			sidebarPointerDown.current = false;
		};
		window.addEventListener("pointerup", release, true);
		window.addEventListener("pointercancel", release, true);
		return () => {
			window.removeEventListener("pointerup", release, true);
			window.removeEventListener("pointercancel", release, true);
		};
	}, []);
	const toggleSidebar = () => {
		setPreviewSidebar(false);
		requestAnimationFrame(() =>
			document
				.querySelector<HTMLButtonElement>(
					sidebarCollapsed ? ".desktop-sidebar .sidebar-toggle" : ".toolbar .sidebar-toggle",
				)
				?.focus(),
		);
		if (narrow) setNarrowExpanded(value => !value);
		else setCompactSidebar(value => !value);
	};
	// Missing means automatic discovery; null is an explicit choice to close the shared card slot.
	const [cardSelection, setCardSelection] = useState<Record<string, "work" | "review" | null>>({});
	/** Narrow explicit opens move focus into the card so its actions precede covered transcript controls. */
	const cardFocusRequest = useRef<{ sessionId: string; card: "work" | "review" } | null>(null);
	const reviewCardId = useId();
	const reviewToggleId = useId();
	const workPanelId = useId();
	const workToggleId = useId();
	const [diff, setDiff] = useState<DesktopDiffResult | null>(null);
	// Rows are addressed by index: redacted paths are display labels and may repeat.
	const [diffIndex, setDiffIndex] = useState("0");
	const [diffLoading, setDiffLoading] = useState(false);
	const [settings, setSettings] = useState<DesktopSetting[] | null>(null);
	const [settingFilter, setSettingFilter] = useState("");
	const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
	const settingsPanelPrefix = useId();
	const settingsPanelsRef = useRef<HTMLDivElement>(null);
	/** The actual Settings trigger survives pointer activation even where WebKit does not focus buttons. */
	const settingsTrigger = useRef<HTMLButtonElement | null>(null);
	// Each workspace shows a bounded list; "Show more" grows it by a page and "Show less" resets it.
	const [sessionLimits, setSessionLimits] = useState<Record<string, number>>({});
	/** Workspace whose paging control was just used; if that control unmounts, focus stays in the workspace. */
	const pagingFocus = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		const group = pagingFocus.current;
		if (!group) return;
		pagingFocus.current = null;
		if (!group.isConnected || group.contains(document.activeElement)) return;
		const target =
			group.querySelector<HTMLElement>(".show-more") ??
			group.querySelector<HTMLElement>(".show-less") ??
			group.querySelector<HTMLElement>(".project-toggle");
		target?.focus();
	}, [sessionLimits]);
	/** Workspaces whose conversation list is folded away; every project starts expanded. */
	const [collapsedProjects, setCollapsedProjects] = useState<string[]>([]);
	/** Sidebar search text. Searching never writes the page limits or folded workspaces above. */
	const [sidebarFilter, setSidebarFilter] = useState("");
	const sidebarQuery = sidebarFilter.trim().toLocaleLowerCase();
	/** Every conversation in display order; filtering a workspace from it keeps that order. */
	const orderedSessions = useMemo(() => displayOrder(snapshot?.sessions ?? []), [snapshot?.sessions]);
	// Activity can move a row while it has keyboard focus. React re-inserts moved rows, which can
	// drop focus to the document body; read the focused row during render and put focus back.
	const activeControl = typeof document === "undefined" ? null : document.activeElement;
	const rowFocus =
		activeControl instanceof HTMLElement && activeControl.closest(".session-item")
			? sidebarFocusTarget(activeControl)
			: null;
	useLayoutEffect(() => restoreSidebarFocus(rowFocus), [orderedSessions]);
	const [menu, setMenu] = useState<
		| { kind: "project"; id: string; x: number; y: number }
		| { kind: "session"; id: string; projectId: string; x: number; y: number }
		| null
	>(null);
	const [dragProject, setDragProject] = useState<string | null>(null);
	const projectPointer = useRef<{
		id: string;
		pointerId: number;
		x: number;
		y: number;
		heading: HTMLElement;
		nav: HTMLElement;
		projects: DesktopSnapshot["projects"];
		active: boolean;
	} | null>(null);
	const suppressProjectClick = useRef<HTMLElement | null>(null);
	/** The conversation whose open is still outstanding; its transcript is unknown. */
	const [opening, setOpening] = useState<string | null>(null);
	/** The row under the pointer and which of its edges the dragged item will land on. */
	const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);
	const dropTargetRef = useRef<{ key: string; after: boolean } | null>(null);
	const clearProjectDrag = useCallback(() => {
		const pointer = projectPointer.current;
		projectPointer.current = null;
		dropTargetRef.current = null;
		setDropTarget(null);
		setDragProject(null);
		if (pointer?.heading.hasPointerCapture(pointer.pointerId))
			pointer.heading.releasePointerCapture(pointer.pointerId);
	}, []);
	useEffect(() => () => clearProjectDrag(), [clearProjectDrag]);
	const menuRef = useRef<HTMLDivElement | null>(null);
	/**
	 * The menu handles Escape itself, which clears the menu state before the window listener sees
	 * the same keypress. The event's own timestamp identifies that one keypress, so the listener
	 * stands down instead of also closing the review pane.
	 */
	const menuEscapeAt = useRef(-1);
	/** The control that opened the menu; focus returns to it when closing the menu leaves focus nowhere. */
	const menuTrigger = useRef<{ control: HTMLElement; group: HTMLElement | null } | null>(null);
	const menuWasOpen = useRef(false);
	/** Labels each workspace group by its heading. */
	const projectHeadingPrefix = useId();
	const openMenu = (next: NonNullable<typeof menu>, trigger: HTMLElement) => {
		// A menu never opens over a pending heading drag, so the captured pointer cannot reorder later.
		clearProjectDrag();
		menuTrigger.current = sidebarFocusTarget(trigger);
		setMenu(next);
	};
	const [noticeState, setNotice] = useState<string | { sessionId: string; output: string }>("");
	const notice = typeof noticeState === "string" ? noticeState : noticeState.output;
	const [editText, setEditText] = useState("");
	/** Sidebar rename target; independent of the selected conversation's dialogs. */
	const [renaming, setRenaming] = useState<{ sessionId: string; title: string } | null>(null);
	const [result, setResult] = useState("");
	/** What a confirmed Release would stop, for the conversation it was asked about. */
	const [releaseAsk, setReleaseAsk] = useState<{
		sessionId: string;
		running: boolean;
		queued: number;
		background?: number;
		awaitedResults?: true;
	} | null>(null);
	const transcriptPositions = useRef(new Map<string, TranscriptPosition>());
	const transcriptView = useRef<TranscriptView | null>(null);
	const [, setTranscriptRevision] = useState(0);
	const [history, setHistory] = useState<DesktopHistory | null>(null);
	const historyOwnerRef = useRef("");
	const historyOwnerLiveRef = useRef("");
	const [forkEntryId, setForkEntryId] = useState("");
	const [btwOwner, setBtwOwner] = useState<{
		sessionId: string;
		generation: number;
		question: string;
		composerText?: string;
	} | null>(null);
	const conversation = useRef<HTMLDivElement>(null);
	const session = snapshot?.sessions.find(item => item.id === selected);
	// The host tracks applied inputs through run completion for delivery recovery.
	const pendingInputs = session?.queued?.filter(item => item.execution === undefined) ?? [];
	/** The app writes the selected conversation itself; otherwise it is shown read-only. */
	const writable = connectionState(session) === "connected";
	/** The app cannot open this row at all: Delete only forgets it, and leaves its transcript alone. */
	const removeOnly = connectionState(session) === "unavailable";
	/**
	 * Whether the open Delete dialog is the remove-only one, fixed when it opened. A row placed in the
	 * store while it is open closes it rather than turning Remove into Delete under the pointer.
	 */
	const [deleteRemovesOnly, setDeleteRemovesOnly] = useState(false);
	const sessionConnection = session ? connectionState(session) : undefined;
	// A refusal about who writes this conversation goes stale when its connection changes: after
	// Release finishes, or Continue here taking it back.
	useEffect(() => {
		if (!selected) return;
		const stale = [...connectionRefusals.current].filter(([, sessionId]) => sessionId === selected);
		if (!stale.length) return;
		for (const [scope] of stale) connectionRefusals.current.delete(scope);
		setErrors(previous => {
			const next = { ...previous };
			for (const [scope] of stale) next[scope] = "";
			return next;
		});
	}, [selected, sessionConnection]);
	const rememberedTranscript = transcriptPositions.current.get(selected);
	const transcriptRuns = useTranscriptRuns(selected, session?.controlGeneration ?? null);
	const anchorIndex =
		rememberedTranscript?.anchor && session
			? transcriptAnchorIndex(session.messages, rememberedTranscript.anchor.id, transcriptRuns)
			: -1;
	// Appending a streamed message must not push the reader's anchor out of the rendered tail.
	const historyLimit = Math.max(
		rememberedTranscript?.historyLimit ?? 100,
		rememberedTranscript && !rememberedTranscript.follow && anchorIndex >= 0
			? (session?.messages.length ?? 0) - anchorIndex
			: 0,
	);
	const selectedCard = cardSelection[selected];
	const activeCard = !session
		? null
		: selectedCard !== undefined
			? selectedCard
			: hasSessionWorkContent(session, activity?.sessionId === selected ? activity.activity : null)
				? "work"
				: null;
	const review = activeCard === "review";
	const workOpen = activeCard === "work";
	useLayoutEffect(() => {
		const request = cardFocusRequest.current;
		if (!request) return;
		if (request.sessionId !== selected) {
			cardFocusRequest.current = null;
			return;
		}
		if (activeCard !== request.card) return;
		cardFocusRequest.current = null;
		if (!cardOverlay) return;
		const card = document.getElementById(request.card === "review" ? reviewCardId : workPanelId);
		if (!card) return;
		const target = [
			...card.querySelectorAll<HTMLElement>(
				"button:enabled, input:enabled, select:enabled, textarea:enabled, a[href], summary, [tabindex]",
			),
		].find(element => element.tabIndex >= 0 && element.getClientRects().length > 0);
		(target ?? card).focus();
	}, [cardOverlay, activeCard, selected, reviewCardId, workPanelId]);
	useLayoutEffect(() => {
		const cardName = activeCard;
		if (!cardOverlay || cardName === null) return;
		const card = document.getElementById(cardName === "review" ? reviewCardId : workPanelId);
		if (!card) return;
		const check = () => {
			const request = cardFocusRequest.current;
			if (request?.sessionId === selected && request.card === cardName) return;
			const active = document.activeElement;
			if (!(active instanceof HTMLElement) || active === document.body || card.contains(active)) return;
			if (focusHiddenByCard(card, active)) {
				setCardSelection(previous => ({ ...previous, [selected]: null }));
			}
		};
		check();
		const observer = new ResizeObserver(check);
		observer.observe(card);
		if (card.parentElement) observer.observe(card.parentElement);
		window.addEventListener("resize", check);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", check);
		};
	}, [cardOverlay, activeCard, selected, reviewCardId, workPanelId]);
	const scopeError = (scope: string) => {
		const owner = errorOwners[scope];
		return owner && owner.sessionId === session?.id && owner.requestId === session?.errorOwner
			? ""
			: (errors[scope] ?? "");
	};
	const project = snapshot?.projects.find(item => item.id === session?.projectId);
	const connected = snapshot !== null && !fatal && recoveryReady && workspace.connected;
	const bodyView = sessionBodyView(session, connected);
	const forkHistoryView =
		dialog === "fork" && session && dialogOwner === session.id ? historyPageView(session, connected) : "";
	const forkHistoryCurrent = dialog === "fork" && historyOwnerRef.current === forkHistoryView;
	const visibleHistory = forkHistoryCurrent ? history : null;
	historyOwnerLiveRef.current = forkHistoryView;
	/** The Providers dialog is its own native modal, so it stacks above Settings when opened there. */
	const [providersOpen, setProvidersOpen] = useState(false);
	const defaultsWriteEpoch = useRef(0);
	const [defaultsEditor, setDefaultsEditor] = useState<{
		owner: string;
		defaults: DesktopPreferences["defaults"];
	} | null>(null);
	/** Bumped by the Providers dialog's Choose a model; the open conversation's picker opens on it. */
	const [modelPickerRequest, setModelPickerRequest] = useState(0);
	/** Connected with no available model (and none in the open conversation's catalog): guide to providers. */
	const providerOnboarding = useProviderOnboarding({
		connected,
		models: snapshot?.models,
		session,
		catalog: modelCatalog,
	});
	const copyMounted = useRef(false);
	useLayoutEffect(() => {
		copyMounted.current = true;
		return () => {
			copyMounted.current = false;
		};
	}, []);
	// A navigation round trip must retire an old read, even when its owner returns.
	const copyViewKey = JSON.stringify([
		selected,
		session?.controlGeneration,
		connected,
		dialog,
		dialogGeneration.current,
	]);
	const copyView = useRef({ key: copyViewKey, token: Symbol(), session });
	if (copyView.current.key !== copyViewKey) copyView.current = { key: copyViewKey, token: Symbol(), session };
	else copyView.current.session = session;
	const readResponse = (owner: string, message: DesktopMessage) => {
		const descriptor = message.copy;
		if (
			!connected ||
			!descriptor ||
			owner !== selected ||
			descriptor.sessionGeneration !== session?.controlGeneration ||
			dialog !== null
		)
			return undefined;
		const token = copyView.current.token;
		const generation = descriptor.sessionGeneration;
		const entryId = descriptor.entryId;
		return async (): Promise<string> => {
			const checkOwner = () => {
				const current = copyView.current;
				const messages = current.session?.messages;
				if (
					!copyMounted.current ||
					current.token !== token ||
					selectedRef.current !== owner ||
					current.session?.id !== owner ||
					current.session.controlGeneration !== generation ||
					!messages?.some(
						item =>
							item.id === message.id &&
							item.role === message.role &&
							!item.isError &&
							!item.cancelled &&
							item.copy?.entryId === entryId &&
							item.copy.sessionGeneration === generation,
					)
				)
					throw new Error("Response owner changed");
			};
			checkOwner();
			const value = await request<{ text: string }>("message.copyText", {
				sessionId: owner,
				sessionGeneration: generation,
				entryId,
			});
			checkOwner();
			if (!value || typeof value.text !== "string" || !value.text.trim()) throw new Error("Incomplete response");
			return value.text;
		};
	};
	// A search hides workspaces, so a move would land relative to rows the user cannot see.
	const projectReorderAvailable =
		connected &&
		!sidebarQuery &&
		!pending.global &&
		!(snapshot?.projects ?? []).some(item => pending[`project:${item.id}`] || pending[`close-project:${item.id}`]);
	// A new authoritative catalog or a changed navigation surface retires the gesture.
	useEffect(() => {
		clearProjectDrag();
	}, [snapshot?.projects, projectReorderAvailable, sidebarCollapsed, clearProjectDrag]);
	const modelGeneration = session?.controlGeneration ?? null;
	const modelOwner = session ? modelOwnerKey(session) : "";
	useEffect(() => {
		if (!connected || defaultsEditor?.owner !== modelOwner) setDefaultsEditor(null);
	}, [connected, defaultsEditor?.owner, modelOwner]);
	const modelOwnerRef = useRef(modelOwner);
	modelOwnerRef.current = modelOwner;
	const setDialog = useCallback(
		(next: Dialog) => {
			dialogGeneration.current += 1;
			setDialogOwner(selected);
			setNotice("");
			setDialogState(next);
			return dialogGeneration.current;
		},
		[selected],
	);
	const closeDialog = useCallback(() => {
		setDialog(null);
	}, [setDialog]);
	// The row changed under an open Delete dialog (placed in the store, or no longer openable): close
	// it, so its wording and action never change in place.
	useEffect(() => {
		if (dialog === "delete" && deleteRemovesOnly !== removeOnly) closeDialog();
	}, [dialog, deleteRemovesOnly, removeOnly, closeDialog]);
	const filteredSettings = (settings ?? []).filter(setting =>
		`${setting.path} ${setting.description ?? ""}`.toLowerCase().includes(settingFilter.toLowerCase()),
	);
	const settingsScope = `settings:${dialogOwner}:${dialogGeneration.current}`;
	const historyScope = `history:${dialogOwner}:${dialogGeneration.current}`;
	const operatorScope = `operator:${dialogOwner}`;
	useEffect(() => {
		// A second interruption during startup must not strip the saved repair marker.
		if (!recoveryReady) return;
		try {
			// Written from the authoritative refs, so each text is saved with its own revision.
			localStorage.setItem(
				draftsKey,
				JSON.stringify(
					Object.fromEntries(
						Object.entries(draftsRef.current).map(([sessionId, text]) => [
							sessionId,
							{
								text,
								revision: draftRevisions.current[sessionId] ?? 0,
								repairedDeliveryId: repairedDeliveryBySession.current.get(sessionId),
							},
						]),
					),
				),
			);
		} catch {
			setErrors(previous => ({
				...previous,
				global: t("shell.draftSaveFailed"),
			}));
		}
	}, [drafts, recoveryReady, draftsKey]);
	const performGateRetiredAck = useCallback(
		async (sessionId: string, presentationId: string, nonce: string) => {
			const pair = JSON.stringify([presentationId, nonce]);
			if (gateRetiredAckPairs.current.has(pair)) return;
			gateRetiredAckPairs.current.add(pair);
			retiredGateIds.current.add(presentationId);
			try {
				await request("gate.retired", { sessionId, presentationId, nonce });
				gateRetiringOwners.current.delete(presentationId);
				setGateViews(previous => {
					if (!previous[presentationId]) return previous;
					const next = { ...previous };
					delete next[presentationId];
					return next;
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				if (/invalid_retirement|No matching pending retirement/i.test(detail)) {
					const latest =
						gateRetiringOwners.current.get(presentationId)?.nonce ??
						gateViewsRef.current[presentationId]?.retiring?.nonce;
					// A newer retirement owns this presentation; keep it so its own nonce can be acknowledged.
					if (latest !== undefined && latest !== nonce) return;
					// Already terminal: never resurrect a surface whose retirement was acknowledged earlier.
					gateRetiringOwners.current.delete(presentationId);
					setGateViews(previous => {
						if (!previous[presentationId]) return previous;
						const next = { ...previous };
						delete next[presentationId];
						return next;
					});
					return;
				}
				gateRetiredAckPairs.current.delete(pair);
				throw error;
			}
		},
		[request],
	);
	useEffect(() => {
		if (dialog && dialogOwner !== selected) closeDialog();
	}, [selected, dialogOwner, dialog, closeDialog]);
	useEffect(() => {
		if (renaming && snapshot && !snapshot.sessions.some(item => item.id === renaming.sessionId)) setRenaming(null);
	}, [renaming, snapshot]);

	useEffect(() => {
		let alive = true;
		let unsubscribe: (() => void) | undefined;
		let failed = false;
		let bootstrapped = false;
		const buffered: DesktopFrame[] = [];
		// Retry starts only from a settled failed attempt whose listener the cleanup already removed;
		// recovery records stay as that attempt left them and this bootstrap reconciles them again.
		// A rerun for any other reason never clears a failure.
		if (connectionAttempt > 0 && connectionRetryRequested.current) {
			connectionRetryRequested.current = false;
			setFatal(false);
			setConnection(t("shell.connecting"));
			setConnectionCopy("idle");
		}
		const reconcileIndividually = async (receipt: DesktopDeliveryReceipt) => {
			try {
				await reconcileReceipt(receipt);
			} catch (error) {
				setErrors(previous => ({
					...previous,
					global: t("shell.recoveryStorageError", {
						detail: error instanceof Error ? error.message : String(error),
					}),
				}));
			}
		};
		const settleFailedBootstrap = () => {
			const receipts: DesktopDeliveryReceipt[] = [];
			for (const event of buffered) {
				if (event.type === "snapshot") receipts.push(...event.snapshot.deliveries);
				if (event.type === "delivery") receipts.push(event.receipt);
			}
			enqueueRecovery(async () => {
				try {
					for (const entry of recoveriesRef.current) {
						const matched = receipts.filter(
							receipt => receipt.id === entry.id && receipt.sessionId === entry.sessionId,
						);
						if (matched.length) {
							for (const receipt of matched) await reconcileIndividually(receipt);
						} else if (
							!entry.prepared &&
							!entry.finalizing &&
							!unsentRepairs.current.has(entry.id) &&
							["pending", "accepted", "queued"].includes(entry.disposition)
						) {
							await reconcileIndividually({ id: entry.id, sessionId: entry.sessionId, disposition: "unknown" });
						}
					}
				} finally {
					if (alive) setRecoveryBootstrapSettled(true);
				}
			});
		};
		const frame = (event: DesktopFrame) => {
			if (!alive) return;
			// The bootstrap rejection can arrive before the fatal frame it caused: the engine still
			// stopped, so Retry must give way to the reopen hint.
			if (failed) {
				if (event.type === "fatal") setHostStopped(true);
				return;
			}
			if (!bootstrapped && event.type !== "fatal") {
				buffered.push(event);
				return;
			}
			if (event.type === "fatal") {
				if (!bootstrapped) settleFailedBootstrap();
				else
					enqueueRecovery(async () => {
						for (const entry of recoveriesRef.current) {
							if (
								!entry.prepared &&
								!entry.finalizing &&
								!unsentRepairs.current.has(entry.id) &&
								["pending", "accepted", "queued"].includes(entry.disposition)
							) {
								await reconcileIndividually({
									id: entry.id,
									sessionId: entry.sessionId,
									disposition: "unknown",
								});
							}
						}
					});
				failed = true;
				setHostStopped(!isRemoteWorkspace);
				setFatal(true);
				setConnection(event.error);
				dialogGeneration.current += 1;
				setDialogState(null);
				setCardSelection(previous => ({ ...previous, [selectedRef.current]: null }));
			}
			if (event.type === "snapshot") {
				setSnapshot(event.snapshot);
				enqueueRecovery(async () => {
					for (const receipt of event.snapshot.deliveries) await reconcileIndividually(receipt);
				});
			}
			if (event.type === "delivery") {
				const { sessionId, disposition } = event.receipt;
				// Retire transient command output on live admission, not on send, refusal or snapshot replay.
				if (disposition === "accepted") {
					setNotice(previous =>
						typeof previous !== "string" && previous.sessionId === sessionId ? "" : previous,
					);
				}
				enqueueRecovery(() => reconcileReceipt(event.receipt));
			}
			if (event.type === "activity") applyActivityUpdate(event.update);
			if (event.type === "operator") rememberOperator(event.sessionId, event.event.operation);
			if (event.type === "gate") {
				const gateEvent = event.event;
				if (gateEvent.type === "presented") {
					const id = gateEvent.presentation.id;
					if (!retiredGateIds.current.has(id)) {
						setGateViews(previous => {
							if (retiredGateIds.current.has(id) || previous[id]) return previous;
							return {
								...previous,
								[id]: { sessionId: event.sessionId, presentation: gateEvent.presentation, presented: false },
							};
						});
					}
				} else if (gateEvent.nonce) {
					const { presentationId, nonce } = gateEvent;
					gateRetiringOwners.current.set(presentationId, { sessionId: event.sessionId, nonce });
					retiredGateIds.current.add(presentationId);
					const view = gateViewsRef.current[presentationId];
					if (view && view.sessionId === event.sessionId) {
						if (view.retiring?.nonce === nonce) {
							void performGateRetiredAck(event.sessionId, presentationId, nonce).catch(() => {});
						} else {
							setGateViews(previous => {
								const current = previous[presentationId];
								if (!current || current.sessionId !== event.sessionId) return previous;
								return { ...previous, [presentationId]: { ...current, retiring: { nonce } } };
							});
						}
					} else {
						// Remote replay after remount can deliver a retirement without a mounted presentation;
						// answer its valid nonce directly without creating a view that would reactivate it.
						void performGateRetiredAck(event.sessionId, presentationId, nonce).catch(error => {
							setErrors(previous => ({
								...previous,
								global: error instanceof Error ? error.message : t("shell.requestFailed"),
							}));
						});
					}
				}
			}
			if (event.type === "session")
				setSnapshot(previous =>
					previous
						? {
								...previous,
								sessions: previous.sessions.some(item => item.id === event.session.id)
									? previous.sessions.map(item => (item.id === event.session.id ? event.session : item))
									: [...previous.sessions, event.session],
							}
						: previous,
				);
		};
		void (async () => {
			try {
				unsubscribe = await subscribe(frame);
				if (!alive) {
					unsubscribe();
					return;
				}
				const initial = await request<DesktopSnapshot>("bootstrap");
				if (alive && !failed) {
					setSnapshot(initial);
					const bootstrapDeliveries = [...initial.deliveries];
					for (const event of buffered) {
						if (event.type === "snapshot") bootstrapDeliveries.push(...event.snapshot.deliveries);
						if (event.type === "delivery") bootstrapDeliveries.push(event.receipt);
					}
					enqueueRecovery(async () => {
						try {
							for (const entry of recoveriesRef.current) {
								const receipts = bootstrapDeliveries.filter(
									item => item.id === entry.id && item.sessionId === entry.sessionId,
								);
								if (receipts.length) {
									for (const receipt of receipts) await reconcileIndividually(receipt);
								} else {
									await reconcileIndividually({
										id: entry.id,
										sessionId: entry.sessionId,
										disposition: "unknown",
									});
								}
							}
						} finally {
							if (alive) setRecoveryBootstrapSettled(true);
						}
					});
					bootstrapped = true;
					for (const event of buffered) frame(event);
					setConnection("");
				}
			} catch (error) {
				if (alive) {
					if (!failed && !bootstrapped) settleFailedBootstrap();
					failed = true;
					setFatal(true);
					setConnection(error instanceof Error ? error.message : t("shell.hostConnectionFailed"));
				}
			}
		})();
		return () => {
			alive = false;
			unsubscribe?.();
		};
	}, [applyActivityUpdate, rememberOperator, enqueueRecovery, reconcileReceipt, connectionAttempt]);
	const retryConnection = () => {
		if (hostStopped || connectionRetryRequested.current) return;
		connectionRetryRequested.current = true;
		setConnectionAttempt(attempt => attempt + 1);
	};
	// Runs inside the click so WebKit keeps the user gesture for the clipboard write.
	const copyConnectionDetails = () => {
		const details = t("support.hostFailureDetails", {
			state: t(hostStopped ? "support.hostFailureStateStopped" : "support.hostFailureStateStartup"),
			error: connection,
		});
		try {
			navigator.clipboard
				.write([new ClipboardItem({ "text/plain": new Blob([details], { type: "text/plain" }) })])
				.then(
					() => setConnectionCopy("copied"),
					() => setConnectionCopy("failed"),
				);
		} catch {
			setConnectionCopy("failed");
		}
	};
	// The terminal can create conversations while this window is in the background. On focus,
	// ask the Host to look again: bootstrap re-lists open workspaces and emits a snapshot frame,
	// which the frame handler above applies. One look at a time, started at least 5 s apart. A focus
	// that arrives too soon, or while a look is still out, is not dropped: it becomes one trailing
	// look once both have passed, so a quick return to the window still sees what the terminal did.
	// Nothing repeats on its own; only focus asks.
	useEffect(() => {
		if (!connected) return;
		let alive = true;
		let looking = false;
		let trailing = false;
		let timer: number | undefined;
		let lastLook = Date.now();
		const lookForConversations = () => {
			clearTimeout(timer);
			timer = undefined;
			if (looking) {
				trailing = true;
				return;
			}
			const wait = LOOK_SPACING - (Date.now() - lastLook);
			if (wait > 0) {
				timer = window.setTimeout(lookForConversations, wait);
				return;
			}
			trailing = false;
			looking = true;
			lastLook = Date.now();
			void request("bootstrap")
				.catch(() => {})
				.finally(() => {
					looking = false;
					if (alive && trailing) lookForConversations();
				});
		};
		window.addEventListener("focus", lookForConversations);
		return () => {
			alive = false;
			clearTimeout(timer);
			window.removeEventListener("focus", lookForConversations);
		};
	}, [connected]);
	// The Host checks at once whether a held conversation's holder let go when the window comes back.
	useEffect(() => {
		if (!connected) return;
		const tell = (focused: boolean) => () => void request("app.focus", { focused }).catch(() => {});
		const focus = tell(true);
		const blur = tell(false);
		window.addEventListener("focus", focus);
		window.addEventListener("blur", blur);
		return () => {
			window.removeEventListener("focus", focus);
			window.removeEventListener("blur", blur);
		};
	}, [connected]);
	useEffect(() => {
		setActivity(null);
		setActivityDetail(null);
		if (!selected || !connected) return;
		if (
			modelGeneration === null &&
			session?.connection?.state !== "held" &&
			session?.connection?.state !== "released" &&
			session?.connection?.state !== "unavailable"
		)
			return;
		let alive = true;
		void request<DesktopActivityUpdate>("activity.get", { sessionId: selected })
			.then(update => {
				if (alive) applyActivityUpdate(update);
			})
			.catch(error => {
				if (alive)
					setErrors(previous => ({
						...previous,
						[`activity-read:${selected}`]: error instanceof Error ? error.message : t("shell.activityLoadFailed"),
					}));
			});
		return () => {
			alive = false;
		};
	}, [selected, connected, modelGeneration, session?.writerId, session?.connection?.state, applyActivityUpdate]);
	useEffect(() => {
		if (!selected || !connected || modelGeneration === null) return;
		let alive = true;
		const owner = modelOwner;
		const writerId = session?.writerId;
		setModelCatalog(current => {
			// Focus snapshots also trigger these reads. Keep the current selection until
			// the same writer's replacement catalog arrives, including an empty list.
			if (
				current.sessionId === selected &&
				current.generation === modelGeneration &&
				current.writerId === writerId
			) {
				return { ...current, refreshing: true, preferencesLoading: true };
			}
			return {
				sessionId: selected,
				writerId,
				generation: modelGeneration,
				models: [],
				loading: true,
				preferencesLoading: true,
			};
		});
		const refresh = refreshModelCatalog.current;
		refreshModelCatalog.current = false;
		const failure = (error: unknown) => (error instanceof Error ? error.message : t("shell.modelsLoadFailed"));
		// Each answer lands on its own: the model list never waits for preferences, whose preset
		// availability can take credential checks.
		const land = (update: (current: ModelCatalog) => ModelCatalog) => {
			if (!alive || modelOwnerRef.current !== owner) return;
			setModelCatalog(current =>
				current.sessionId === selected && current.generation === modelGeneration && current.writerId === writerId
					? withCatalogError(update(current))
					: current,
			);
		};
		void request<DesktopModel[]>("models.list", { sessionId: selected, ...(refresh ? { refresh: true } : {}) }).then(
			models => land(current => ({ ...current, models, loading: false, refreshing: false, modelsError: undefined })),
			error => land(current => ({ ...current, loading: false, refreshing: false, modelsError: failure(error) })),
		);
		const readEpoch = defaultsWriteEpoch.current;
		void request<DesktopPreferences>("preferences.get", { sessionId: selected }).then(
			preferences => {
				if (!alive || modelOwnerRef.current !== owner || readEpoch !== defaultsWriteEpoch.current) return;
				setDefaultsEditor(editor =>
					editor?.owner === owner ? { ...editor, defaults: preferences.defaults } : editor,
				);
				land(current => ({
					...current,
					roles: preferences.roles,
					profiles: preferences.profiles,
					defaults: preferences.defaults,
					preferencesLoading: false,
					preferencesError: undefined,
				}));
			},
			// Unsupported preferences do not invalidate the owner's model registry.
			// Leave their capabilities absent and their error visible, not fabricated.
			error =>
				land(current => ({
					...current,
					roles: undefined,
					profiles: undefined,
					defaults: undefined,
					preferencesLoading: false,
					preferencesError: failure(error),
				})),
		);
		return () => {
			alive = false;
		};
	}, [selected, connected, modelGeneration, modelOwner, session?.writerId, snapshot?.models, modelCatalogRevision]);
	useEffect(() => {
		applyTheme(theme);
	}, [theme]);
	useEffect(() => {
		applyFontSize(fontSize);
	}, [fontSize]);
	useEffect(() => {
		const media = window.matchMedia(NARROW_LAYOUT);
		const update = () => {
			const active = document.activeElement;
			const hadSidebarFocus = active instanceof HTMLElement && active.closest(".desktop-sidebar") !== null;
			setNarrow(media.matches);
			setPreviewSidebar(false);
			// Every crossing into a narrow window starts collapsed again.
			setNarrowExpanded(false);
			// Collapsing the sidebar must never strand focus on an inert control.
			if (hadSidebarFocus)
				requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".toolbar .sidebar-toggle")?.focus());
		};
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	useEffect(() => {
		const media = window.matchMedia(OVERLAY_CARD_LAYOUT);
		const update = () => setCardOverlay(media.matches);
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	useEffect(() => {
		const listener = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				if (projectPointer.current) {
					event.preventDefault();
					clearProjectDrag();
					return;
				}
				if (menuEscapeAt.current === event.timeStamp) return;
				if (menu) {
					setMenu(null);
					return;
				}
				// A dialog owns its own Escape (its cancel request closes it); the work/review card stays
				// put so one press never dismisses two layers.
				if (dialog || document.querySelector("dialog[open]")) return;
				if (previewSidebar) {
					setPreviewSidebar(false);
					document.querySelector<HTMLButtonElement>(".toolbar .sidebar-toggle")?.focus();
					return;
				}
				if (activeCard !== null) {
					setCardSelection(previous => ({ ...previous, [selected]: null }));
					document.getElementById(activeCard === "review" ? reviewToggleId : workToggleId)?.focus();
				}
			}
		};
		window.addEventListener("keydown", listener);
		return () => window.removeEventListener("keydown", listener);
	}, [
		dialog,
		closeDialog,
		menu,
		setDialog,
		clearProjectDrag,
		previewSidebar,
		activeCard,
		selected,
		workToggleId,
		reviewToggleId,
	]);

	/**
	 * A dialog paints its own top layer, so a menu left underneath would be invisible while still
	 * owning the next Escape. Opening any dialog dismisses it instead.
	 */
	useEffect(() => {
		if (dialog) setMenu(null);
	}, [dialog]);

	useLayoutEffect(() => {
		if (!snapshot) return;
		// Full snapshots own catalog membership; message budgets and background session frames do not.
		const projects = new Set(snapshot.projects.filter(item => !item.closed).map(item => item.id));
		const sessions = new Set(snapshot.sessions.filter(item => projects.has(item.projectId)).map(item => item.id));
		for (const id of transcriptPositions.current.keys())
			if (!sessions.has(id)) transcriptPositions.current.delete(id);
	}, [snapshot?.projects, snapshot?.sessions]);
	useLayoutEffect(() => {
		const node = conversation.current;
		if (!node || !session) return;
		const sessionId = session.id;
		const generation = selectionGeneration.current;
		const positions = transcriptPositions.current;
		const position: TranscriptPosition = positions.get(sessionId) ?? {
			historyLimit: 100,
			follow: true,
			top: 0,
			anchor: null,
		};
		// A visit, not a background frame, promotes an entry in the bounded LRU.
		positions.delete(sessionId);
		positions.set(sessionId, position);
		while (positions.size > TRANSCRIPT_MEMORY_LIMIT) {
			const oldest = positions.keys().next().value;
			if (oldest !== undefined) positions.delete(oldest);
		}
		let frame: number | null = null;
		let appliedTop = node.scrollTop;
		let contentHeight = node.scrollHeight;
		let viewportHeight = node.clientHeight;
		let viewportWidth = node.clientWidth;
		const current = () =>
			transcriptView.current === view &&
			selectedRef.current === sessionId &&
			selectionGeneration.current === generation &&
			conversation.current === node &&
			positions.get(sessionId) === position;
		const capture = () => {
			position.top = Math.max(0, node.scrollTop);
			position.anchor = null;
			if (position.follow) return;
			const top = node.getBoundingClientRect().top + node.clientTop;
			for (const message of node.querySelectorAll<HTMLElement>("[data-transcript-message] > .message")) {
				const box = message.getBoundingClientRect();
				if (box.height > 0 && box.bottom > top) {
					position.anchor = { id: message.parentElement!.dataset.transcriptMessage!, offset: box.top - top };
					break;
				}
			}
		};
		const restore = () => {
			if (!current()) return;
			let top = position.follow ? node.scrollHeight : position.top;
			if (!position.follow && position.anchor) {
				const anchor = [...node.querySelectorAll<HTMLElement>("[data-transcript-message]")]
					.find(item => item.dataset.transcriptMessage === position.anchor?.id)
					?.querySelector<HTMLElement>(".message");
				if (anchor && anchor.getBoundingClientRect().height > 0)
					top =
						node.scrollTop +
						anchor.getBoundingClientRect().top -
						node.getBoundingClientRect().top -
						node.clientTop -
						position.anchor.offset;
			}
			if (Math.abs(node.scrollTop - top) > 0.5) node.scrollTop = top;
			appliedTop = node.scrollTop;
			contentHeight = node.scrollHeight;
			viewportHeight = node.clientHeight;
			viewportWidth = node.clientWidth;
			// Keep the saved anchor even if a smaller catalog projection temporarily omits it.
		};
		const schedule = () => {
			if (!current() || frame !== null) return;
			frame = requestAnimationFrame(() => {
				if (current()) {
					view.onScroll();
					restore();
				}
				frame = null;
			});
		};
		const observer = new ResizeObserver(schedule);
		const observeContent = () => {
			for (const child of node.querySelectorAll<HTMLElement>(":scope > *, [data-transcript-message] > .message"))
				observer.observe(child);
		};
		// A bodyRef message mounts its article only after its chunks arrive inside a display:contents
		// wrapper, which never resizes. Observe those insertions so follow and the saved anchor update.
		const mutations = new MutationObserver(records => {
			if (!current()) return;
			const structural = records.some(record =>
				[...record.addedNodes, ...record.removedNodes].some(
					entry =>
						entry instanceof HTMLElement &&
						(entry.matches(".message, [data-transcript-message]") || !!entry.querySelector(".message")),
				),
			);
			if (!structural) return;
			observeContent();
			schedule();
		});
		mutations.observe(node, { childList: true, subtree: true });
		const view: TranscriptView = {
			sessionId,
			position,
			onScroll() {
				if (!current() || Math.abs(node.scrollTop - appliedTop) < 0.5) return;
				// A shrink can clamp scrollTop before ResizeObserver runs. Growth cannot
				// clamp it upward, so retain a reader's upward movement even when streamed
				// content arrives before the browser delivers that scroll event.
				const upwardDuringGrowth =
					node.scrollTop < appliedTop &&
					node.scrollHeight > contentHeight &&
					node.clientHeight === viewportHeight &&
					node.clientWidth === viewportWidth;
				if (
					!upwardDuringGrowth &&
					(node.scrollHeight !== contentHeight ||
						node.clientHeight !== viewportHeight ||
						node.clientWidth !== viewportWidth)
				) {
					schedule();
					return;
				}
				position.follow = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
				capture();
				appliedTop = node.scrollTop;
			},
			loadEarlier() {
				if (!current()) return;
				position.follow = false;
				capture();
				position.historyLimit += 100;
				setTranscriptRevision(value => value + 1);
			},
			refresh() {
				if (!current()) return;
				// A background render can beat delivery of a real scroll event. Sample that
				// movement first when geometry is unchanged; never rewind the user's scroll.
				view.onScroll();
				restore();
				observer.disconnect();
				observer.observe(node);
				// Observe intrinsic content too: the pane's own size need not change when text,
				// images, disclosures, a question or font metrics change its scroll height.
				observeContent();
			},
		};
		transcriptView.current = view;
		window.addEventListener("pageshow", schedule);
		window.addEventListener("focus", schedule);
		document.addEventListener("visibilitychange", schedule);
		return () => {
			// Never sample outgoing DOM here: React may already have painted the next transcript.
			if (transcriptView.current === view) transcriptView.current = null;
			observer.disconnect();
			mutations.disconnect();
			if (frame !== null) cancelAnimationFrame(frame);
			window.removeEventListener("pageshow", schedule);
			window.removeEventListener("focus", schedule);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [selected, session?.id]);
	useLayoutEffect(() => {
		const view = transcriptView.current;
		if (view?.sessionId !== selected) return;
		view.position.historyLimit = historyLimit;
		view.refresh();
	});
	useEffect(() => {
		// A notice describes one action; it must not leak into another conversation.
		setNotice("");
	}, [selected]);
	useEffect(() => {
		if (snapshot && selected && !snapshot.sessions.some(item => item.id === selected)) setSelected("");
	}, [snapshot, selected]);

	// The SDK serializes model/reasoning selection behind its own fence, and issuing
	// one while a turn runs makes queued follow-ups wait behind a selection that in
	// turn waits for idle. Requesting it only once the session is settled keeps both
	// available without that deadlock.
	const [deferredSelection, setDeferredSelection] = useState<{
		ownerKey: string;
		/** A model for this conversation only: a default model goes through `preferences.apply`. */
		modelId?: string;
		thinkingLevel?: DesktopThinkingLevel;
		preference?: DesktopPreferenceAction;
	} | null>(null);
	const run = useCallback(async (scope: string, action: () => Promise<void>) => {
		if (locks.current.has(scope)) return;
		locks.current.add(scope);
		setPending(previous => ({ ...previous, [scope]: true }));
		setErrors(previous => ({ ...previous, [scope]: "" }));
		connectionRefusals.current.delete(scope);
		setErrorOwners(previous => {
			const next = { ...previous };
			delete next[scope];
			return next;
		});
		const errorSessionId = selectedRef.current;
		try {
			await action();
		} catch (error) {
			const refusal = error instanceof DesktopRequestError ? error.connectionRefusal : undefined;
			// In the conversation itself, its connection notice already says it is read-only (another
			// process has it, it is released, or the app cannot open it): a banner there repeating
			// that would only go stale. A dialog covers the notice, so its refusal is still shown there.
			const conversationScope = scope === errorSessionId || scope === `select:${errorSessionId}`;
			if (conversationScope && (refusal === "held" || refusal === "released" || refusal === "unavailable")) return;
			// "Being released" is not a connection state yet; it is shown until the state changes.
			if (refusal && errorSessionId) connectionRefusals.current.set(scope, errorSessionId);
			if (error instanceof DesktopRequestError)
				setErrorOwners(previous => ({
					...previous,
					[scope]: { requestId: error.requestId, sessionId: errorSessionId },
				}));
			setErrors(previous => ({
				...previous,
				[scope]: error instanceof Error ? error.message : t("shell.requestFailed"),
			}));
		} finally {
			locks.current.delete(scope);
			setPending(previous => ({ ...previous, [scope]: false }));
		}
	}, []);
	useEffect(() => {
		const target = deferredSelection;
		if (!target) return;
		// The intent applies only while its own session and control generation stay
		// selected. Any other owner — another conversation or a retired generation —
		// can never apply it, so retire it with a notice instead of dropping it silently.
		if (!session) return;
		if (modelOwnerKey(session) !== target.ownerKey) {
			setDeferredSelection(null);
			setNotice(t("shell.deferredOwnerChanged"));
			return;
		}
		if (!isSettled(session)) return;
		const scope = `selection:${target.ownerKey}`;
		// Another request owns the scope; keep the intent so it retries when the scope frees.
		if (locks.current.has(scope) || pending[scope]) return;
		const sessionId = session.id;
		const controlOwner = { sessionId, sessionGeneration: session.controlGeneration };
		const { modelId, thinkingLevel, preference } = target;
		// A level only merges into model.set when the target model declares it, so an
		// incompatible or inherited level cannot reject the model change wholesale.
		const targetModel = modelId === undefined ? undefined : modelCatalog.models.find(item => item.id === modelId);
		const declaresLevel =
			thinkingLevel !== undefined &&
			targetModel?.thinking.options.some(option => option.value === thinkingLevel) === true;
		const merged = modelId !== undefined && thinkingLevel !== undefined && declaresLevel ? thinkingLevel : undefined;
		const followUp =
			modelId !== undefined && thinkingLevel !== undefined && merged === undefined ? thinkingLevel : undefined;
		void run(scope, async () => {
			// A profile or role change lands first so an explicit model choice is not
			// overwritten by the mapping the profile reintroduces.
			if (preference !== undefined) {
				await request<DesktopPreferenceResult>("preferences.apply", { sessionId, action: preference });
				if (modelOwnerRef.current === target.ownerKey) setModelCatalogRevision(value => value + 1);
			}
			if (modelId !== undefined)
				await request("model.set", {
					...controlOwner,
					modelId,
					scope: "session",
					...(merged ? { thinkingLevel: merged } : {}),
				});
			else if (thinkingLevel !== undefined) {
				await request("thinking.set", { ...controlOwner, level: thinkingLevel });
				return;
			}
			// The model change is committed first; a level it does not declare is offered
			// to the host afterwards so the real reason surfaces instead of being dropped.
			if (followUp !== undefined) await request("thinking.set", { ...controlOwner, level: followUp });
		}).finally(() => {
			// The optimistic value stays visible until the host answers; then the host value
			// takes over, and a rejection leaves its error on this same scope.
			setDeferredSelection(current => (current === target ? null : current));
		});
	}, [deferredSelection, session, pending]);
	const call = (method: DesktopMethod, params: Record<string, unknown> = {}, scope = selected || "global") =>
		run(scope, async () => {
			await request(method, params);
		});
	const select = (item: DesktopSession) => {
		if (!connected) return;
		if (selectedRef.current && selectedRef.current !== item.id) previousSelection.current = selectedRef.current;
		setSelected(item.id);
		setOpening(item.id);
		void call("session.select", { sessionId: item.id }, `select:${item.id}`).finally(() => {
			setOpening(current => (current === item.id ? null : current));
		});
	};
	const openProject = () => {
		if (isRemoteWorkspace) {
			workspace.openConnections?.(true);
			return Promise.resolve();
		}
		return run("global", async () => {
			const path = await selectProject();
			if (path) await request("project.open", { path });
		});
	};
	useEffect(() => {
		if (!isRemoteWorkspace) return;
		const path = workspace.pendingOpenProject;
		if (!path || !connected) return;
		workspace.onPendingOpenProjectHandled?.(path);
		void run("global", async () => {
			await request("project.open", { path });
		});
	}, [
		isRemoteWorkspace,
		workspace.pendingOpenProject,
		workspace.onPendingOpenProjectHandled,
		connected,
		request,
		run,
	]);
	const openSettingsTab = (tab: SettingsTab) => {
		setSettingsTab(tab);
		if (settingsPanelsRef.current) settingsPanelsRef.current.scrollTop = 0;
		const sessionId = selected;
		const generation = setDialog("settings");
		setSettings(null);
		setSettingFilter("");
		void run(`settings:${sessionId}:${generation}`, async () => {
			const value = await request<DesktopSetting[]>("settings.get", sessionId ? { sessionId } : {});
			if (dialogGeneration.current === generation) setSettings(value);
		});
	};
	// Zero-argument so entry points can pass this by reference without a click
	// event leaking into the tab state.
	const openSettings = () => openSettingsTab("general");
	const settingsFallbackFocus = () =>
		document.querySelector<HTMLElement>(".toolbar .sidebar-toggle") ??
		document.querySelector<HTMLElement>(".desktop-sidebar .sidebar-toggle");
	const saveSetting = (path: string, value: unknown) => {
		const sessionId = dialogOwner;
		const generation = dialogGeneration.current;
		void run(settingsScope, async () => {
			await request("settings.set", { path, value, sessionId: sessionId || undefined });
			const values = await request<DesktopSetting[]>("settings.get", sessionId ? { sessionId } : {});
			if (dialogGeneration.current === generation) {
				setSettings(values);
				setNotice(t("shell.settingsSaved"));
			}
		});
	};
	const openBtw = (question = "", composerText?: string) => {
		if (!session || !connected || session.controlGeneration === null) return;
		setBtwOwner({ sessionId: session.id, generation: session.controlGeneration, question, composerText });
		setDialog("btw");
	};
	const send = () => {
		if (!session || !connected || unsentBlockedRef.current.has(session.id)) return;
		const sessionId = session.id;
		const sessionGeneration = session.controlGeneration;
		const text = drafts[sessionId] || "";
		const ownedAttachments = attachmentDrafts[sessionId] ?? [];
		if (!text.trim() && ownedAttachments.length === 0) return;
		if (/^\s*\/clear(?:\s|$)/i.test(text)) {
			if (ownedAttachments.length || text.trim().toLowerCase() !== "/clear") {
				setErrors(previous => ({ ...previous, [sessionId]: t("shell.clearNewConversationOnly") }));
				return;
			}
			const generation = selectionGeneration.current;
			void run(`project:${session.projectId}`, async () => {
				const created = await request<DesktopSession>("session.create", { projectId: session.projectId });
				changeText(sessionId, current => (current === text ? "" : current));
				if (selectedRef.current === sessionId && selectionGeneration.current === generation) {
					setSelected(created.id);
					await request("session.select", { sessionId: created.id });
				}
			});
			return;
		}
		const sideChat = /^\s*\/btw(?:\s+([\s\S]*))?$/i.exec(text);
		if (sideChat) {
			if (ownedAttachments.length) {
				setErrors(previous => ({
					...previous,
					[sessionId]: t("shell.sideChatTextOnly"),
				}));
				return;
			}
			openBtw(sideChat[1]?.trim() ?? "", text);
			return;
		}
		const queued = session.status === "running" || session.status === "waiting";
		void run(queued ? `enqueue:${sessionId}` : sessionId, async () => {
			const attachments = await uploadDesktopAttachments(
				ownedAttachments,
				{
					sessionId,
					sessionGeneration,
					writerId: session.writerId,
				},
				request,
			);
			const id = crypto.randomUUID();
			const params = {
				sessionId,
				sessionGeneration,
				text,
				...(attachments.length ? { attachments } : {}),
				// No explicit delivery override: the Host reads busyPromptMode at admission.
			};
			validateDesktopRequest("prompt", params, id);
			const entry: DeliveryRecovery = {
				id,
				sessionId,
				title: session.title,
				text,
				attachments: ownedAttachments,
				disposition: "pending",
				prepared: true,
				sequence: nextDeliverySequence(),
			};
			const sentIds = new Set(ownedAttachments.map(draft => draft.id));
			const commit = recoveryWork.current.then(async () => {
				lockDraft(sessionId);
				try {
					const currentText = draftsRef.current[sessionId] ?? "";
					const currentAttachments = attachmentsRef.current[sessionId] ?? [];
					// The cleared text outranks the sent text, so a localStorage copy of it that was
					// never overwritten cannot bring the sent message back on the next start.
					const revision = nextDraftRevision();
					await commitDraftAndDelivery(
						entry,
						{
							sessionId,
							text: currentText === text ? "" : currentText,
							revision,
							attachments: currentAttachments.filter(
								draft => !sentIds.has(draft.id) && draft.status === "ready",
							),
						},
						recoveryHost,
					);
					updateRecoveries([...recoveriesRef.current, entry]);
					const latestText = draftsRef.current[sessionId] ?? "";
					setDraftText(
						sessionId,
						latestText === text ? "" : latestText,
						latestText === currentText ? revision : undefined,
					);
					attachmentsRef.current = {
						...attachmentsRef.current,
						[sessionId]: (attachmentsRef.current[sessionId] ?? []).filter(draft => !sentIds.has(draft.id)),
					};
					try {
						await flushDraft(sessionId);
						const dispatching = { ...entry, prepared: false };
						await saveDelivery(dispatching, recoveryHost);
						updateRecoveries(recoveriesRef.current.map(item => (item.id === id ? dispatching : item)));
					} catch (error) {
						// Even if the atomic repair fails, edits to this restored text must not be
						// prefixed with the same prepared delivery a second time on restart.
						repairedDeliveryBySession.current.set(sessionId, id);
						setDraftText(sessionId, restoreDraft(draftsRef.current[sessionId] ?? "", text));
						attachmentsRef.current = {
							...attachmentsRef.current,
							[sessionId]: restoreAttachments(attachmentsRef.current[sessionId] ?? [], ownedAttachments),
						};
						setDrafts(draftsRef.current);
						setAttachmentDrafts(attachmentsRef.current);
						unsentRepairs.current.set(id, sessionId);
						unsentBlockedRef.current.add(sessionId);
						setUnsentBlocked(previous => ({ ...previous, [sessionId]: true }));
						try {
							const restored = { ...entry, disposition: "refused" as const, prepared: false, restored: true };
							await commitDraftAndDelivery(restored, durableDraft(sessionId), recoveryHost);
							updateRecoveries(recoveriesRef.current.map(item => (item.id === id ? restored : item)));
							await flushDraft(sessionId);
							await finalizeRecovery(restored);
							finishUnsentRepair(id, sessionId);
						} catch {
							// Keep the durable prepared record and block retry until reconciliation succeeds.
						}
						throw error;
					}
					setDrafts(draftsRef.current);
					setAttachmentDrafts(attachmentsRef.current);
				} finally {
					unlockDraft(sessionId);
				}
			});
			recoveryWork.current = commit.catch(() => {});
			await commit;
			try {
				const result = await request<({ queued?: boolean } & Partial<DesktopCommandResult>) | null>(
					"prompt",
					params,
					id,
				);
				if (selectedRef.current === sessionId && result?.output) setNotice({ sessionId, output: result.output });
			} catch (error) {
				enqueueRecovery(async () => {
					const current = recoveriesRef.current.find(item => item.id === id);
					if (!current) return;
					const disposition =
						error instanceof DesktopRequestError ? (error.deliveryDisposition ?? "unknown") : "unknown";
					await reconcileReceipt({
						id,
						sessionId,
						disposition,
						error: error instanceof Error ? error.message : undefined,
					});
				});
				throw error;
			}
		});
	};
	/**
	 * Sends a prompt that has no composer draft behind it. The text is journaled first so a
	 * refused delivery is restored into the composer instead of being lost.
	 */
	const deliverDraftlessPrompt = async (
		sessionId: string,
		text: string,
		params: Record<string, unknown>,
		afterJournal?: () => void,
	): Promise<{ queued?: boolean }> => {
		const id = crypto.randomUUID();
		validateDesktopRequest("prompt", params, id);
		const title = snapshot?.sessions.find(item => item.id === sessionId)?.title;
		const entry: DeliveryRecovery = {
			id,
			sessionId,
			title,
			text,
			attachments: [],
			disposition: "pending",
			sequence: nextDeliverySequence(),
		};
		const commit = recoveryWork.current.then(async () => {
			await saveDelivery(entry, recoveryHost);
			updateRecoveries([...recoveriesRef.current, entry]);
		});
		recoveryWork.current = commit.catch(() => {});
		await commit;
		afterJournal?.();
		try {
			return await request<{ queued?: boolean }>("prompt", params, id);
		} catch (error) {
			enqueueRecovery(async () => {
				const current = recoveriesRef.current.find(item => item.id === id);
				if (!current) return;
				const disposition =
					error instanceof DesktopRequestError ? (error.deliveryDisposition ?? "unknown") : "unknown";
				await reconcileReceipt({
					id,
					sessionId,
					disposition,
					error: error instanceof Error ? error.message : undefined,
				});
			});
			throw error;
		}
	};
	/** Rewinds to just before a prompt, as TUI /tree does, and sends the edited text as a new branch. */
	const editPrompt = (owner: DesktopSession, entryId: string, text: string): Promise<boolean> => {
		const sessionId = owner.id;
		const current = copyView.current.session;
		if (
			!copyMounted.current ||
			!connected ||
			selectedRef.current !== sessionId ||
			current?.id !== sessionId ||
			current.controlGeneration !== owner.controlGeneration ||
			!current.promptEditing ||
			current.status === "running" ||
			current.status === "waiting" ||
			current.question ||
			locks.current.has(sessionId) ||
			locks.current.has(`enqueue:${sessionId}`) ||
			!current.messages.some(message => message.role === "user" && message.entryId === entryId) ||
			!text.trim()
		)
			return Promise.resolve(false);
		setNotice("");
		const handoff = Promise.withResolvers<boolean>();
		void run(sessionId, async () => {
			try {
				await deliverDraftlessPrompt(
					sessionId,
					text,
					{
						sessionId,
						sessionGeneration: owner.controlGeneration ?? null,
						text,
						editEntryId: entryId,
					},
					() => handoff.resolve(true),
				);
			} finally {
				handoff.resolve(false);
			}
		});
		return handoff.promise;
	};
	const showPromptRevision = (sessionId: string, entryId: string) => {
		setNotice("");
		void run(sessionId, async () => {
			await request("session.revision", { sessionId, entryId });
		});
	};
	const promptControls = (owner: DesktopSession, message: DesktopMessage): PromptControls | undefined => {
		const entryId = message.entryId;
		if (!owner.promptEditing || message.role !== "user" || !entryId) return undefined;
		const token = copyView.current.token;
		return {
			disabled:
				!connected ||
				owner.status === "running" ||
				owner.status === "waiting" ||
				!!owner.question ||
				!!pending[owner.id] ||
				!!pending[`enqueue:${owner.id}`],
			onEdit: text => (copyView.current.token === token ? editPrompt(owner, entryId, text) : Promise.resolve(false)),
			onRevision: target => showPromptRevision(owner.id, target),
		};
	};
	// Release, Fork and Continue here have their own scope, like Stop's: a prompt in flight holds the
	// conversation's scope for the whole turn.
	const connectionScope = (sessionId: string) => `connection:${sessionId}`;
	/** A held conversation's Fork or Continue here, run in the conversation's connection scope. */
	const heldAction = (sessionId: string, kind: "fork" | "continue", action: () => Promise<void>) => {
		if (heldPending[sessionId]) return;
		setHeldPending(previous => ({ ...previous, [sessionId]: kind }));
		void run(connectionScope(sessionId), action).finally(() =>
			setHeldPending(previous => {
				const next = { ...previous };
				delete next[sessionId];
				return next;
			}),
		);
	};
	/** Fork into a new conversation: the held original is copied, and the copy opens here. */
	const forkHeld = (sessionId: string) =>
		heldAction(sessionId, "fork", async () => {
			const value = await request<DesktopForkResult>("session.fork", { sessionId });
			if (value.cancelled || selectedRef.current !== sessionId) return;
			await request<DesktopSession>("session.select", { sessionId: value.session.id });
			if (selectedRef.current === sessionId) setSelected(value.session.id);
		});
	/** Continue here: take the conversation into the app (closing a broker-launched host between turns). */
	const continueHere = (sessionId: string) =>
		heldAction(sessionId, "continue", async () => {
			await request<DesktopSession>("session.continue", { sessionId });
		});
	/** View read-only: fold the held notice to one line for as long as this holder has it. */
	const viewReadOnly = (item: DesktopSession) =>
		setReadOnlyViews(previous => ({
			...previous,
			[item.id]: item.connection?.state === "held" ? (item.connection.holder?.pid ?? 0) : 0,
		}));
	/** Cancel: back to the conversation shown before this one, or to none. */
	const leaveHeld = (sessionId: string) => {
		const previous = snapshot?.sessions.find(item => item.id === previousSelection.current && item.id !== sessionId);
		if (previous) select(previous);
		else setSelected("");
	};
	/** Release; without `confirm` the Host refuses to stop work and says what Release would stop. */
	const releaseSession = (sessionId: string, confirm = false) =>
		void run(connectionScope(sessionId), async () => {
			const result = await request<DesktopReleaseResult>("session.release", {
				sessionId,
				...(confirm ? { confirm: true } : {}),
			});
			if (!result.released) {
				setReleaseAsk({ sessionId, ...result.confirm });
				setDialog("release");
				return;
			}
			setReleaseAsk(null);
			if (selectedRef.current === sessionId) closeDialog();
		});
	const openFork = () => {
		const sessionId = selected;
		const owner = historyPageView(session, connected);
		historyOwnerRef.current = owner;
		historyOwnerLiveRef.current = owner;
		const generation = setDialog("fork");
		setHistory(null);
		setForkEntryId("");
		void run(`history:${sessionId}:${generation}`, async () => {
			const value = await request<DesktopHistory>("history.get", { sessionId, offset: 0, limit: 500 });
			if (
				dialogGeneration.current === generation &&
				historyOwnerRef.current === owner &&
				historyOwnerLiveRef.current === owner
			)
				setHistory(value);
		});
	};
	const forkSession = (entryId?: string) => {
		const sessionId = dialogOwner;
		const generation = dialogGeneration.current;
		void run(sessionId, async () => {
			const value = await request<DesktopForkResult>("session.fork", {
				sessionId,
				...(entryId === undefined ? {} : { entryId }),
			});
			if (value.cancelled) {
				if (dialogGeneration.current === generation && selectedRef.current === sessionId)
					setNotice(t("shell.forkCancelled"));
				return;
			}
			const childId = value.session.id;
			// Creation already succeeded: hand off its text even if this dialog retired or selection fails.
			// An existing (including deliberately emptied) child draft belongs to its newer editor.
			if (!Object.hasOwn(draftsRef.current, childId) && !deferredText.current.has(childId))
				changeText(childId, () => value.selectedText);
			if (dialogGeneration.current !== generation || selectedRef.current !== sessionId) return;
			await request<DesktopSession>("session.select", { sessionId: childId });
			if (dialogGeneration.current !== generation || selectedRef.current !== sessionId) return;
			closeDialog();
			setSelected(value.session.id);
		});
	};
	const loadMoreHistory = () => {
		const sessionId = dialogOwner;
		if (!history) return;
		const owner = historyOwnerRef.current;
		const generation = dialogGeneration.current;
		const offset = history.offset + history.messages.length;
		void run(`history:${sessionId}:${generation}`, async () => {
			const value = await request<DesktopHistory>("history.get", {
				sessionId,
				offset,
				limit: 500,
			});
			if (
				dialogGeneration.current !== generation ||
				historyOwnerRef.current !== owner ||
				historyOwnerLiveRef.current !== owner
			)
				return;
			setHistory(previous =>
				previous
					? { ...value, offset: previous.offset, messages: [...previous.messages, ...value.messages] }
					: value,
			);
		});
	};
	// Ownership or redaction generation changed while Fork is open: refresh its history page and
	// discard responses from the retired owner instead of keeping a reference the Host now rejects.
	useEffect(() => {
		if (dialog !== "fork" || !dialogOwner) {
			historyOwnerRef.current = "";
			return;
		}
		if (historyOwnerRef.current === forkHistoryView) return;
		historyOwnerRef.current = forkHistoryView;
		const sessionId = dialogOwner;
		const generation = ++dialogGeneration.current;
		setHistory(null);
		setForkEntryId("");
		void run(`history:${sessionId}:${generation}`, async () => {
			const value = await request<DesktopHistory>("history.get", { sessionId, offset: 0, limit: 500 });
			if (
				dialogGeneration.current === generation &&
				historyOwnerRef.current === forkHistoryView &&
				historyOwnerLiveRef.current === forkHistoryView
			)
				setHistory(value);
		});
	}, [dialog, dialogOwner, forkHistoryView, run]);
	useEffect(() => {
		setDiff(null);
		setDiffIndex("0");
		setErrors(previous => ({ ...previous, diff: "" }));
		if (!review || !selected || !connected) return;
		let alive = true;
		setDiffLoading(true);
		void request<DesktopDiffResult>("diff.get", { sessionId: selected })
			.then(value => {
				if (alive) setDiff(value);
			})
			.catch(error => {
				if (alive)
					setErrors(previous => ({
						...previous,
						diff: error instanceof Error ? error.message : t("shell.diffLoadFailed"),
					}));
			})
			.finally(() => {
				if (alive) setDiffLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [review, selected, connected, session?.status]);
	const activityScope = `activity:${selected}`;
	const activityReadScope = `activity-read:${selected}`;
	const activityDetailScope = `activity-detail:${dialogOwner}:${dialogGeneration.current}`;
	const mcpReadScope = `mcp-read:${dialogOwner}:${dialogGeneration.current}`;
	const mcpMutationScope = `mcp-mutation:${dialogOwner}:${dialogGeneration.current}`;
	const sessionInfoScope = `session-info:${dialogOwner}:${dialogGeneration.current}`;
	const refreshActivity = (sessionId = selected) => {
		void run(`activity-read:${sessionId}`, async () => {
			applyActivityUpdate(await request<DesktopActivityUpdate>("activity.get", { sessionId }));
		});
	};
	const operateActivity = (ref: DesktopActivityRef, operation: DesktopActivityOperation) => {
		const sessionId = selected;
		void run(`activity:${sessionId}`, async () => {
			applyActivityUpdate(await request<DesktopActivityUpdate>("activity.operate", { sessionId, ref, operation }));
		});
	};
	const acknowledgeActivity = (scope: DesktopActivityAcknowledgement) => {
		const sessionId = selected;
		void run(`activity:${sessionId}`, async () => {
			applyActivityUpdate(await request<DesktopActivityUpdate>("activity.acknowledge", { sessionId, scope }));
		});
	};
	const inspectActivity = (ref: DesktopActivityRef) => {
		const sessionId = selected;
		const generation = setDialog("activity-detail");
		setActivityDetail(null);
		void run(`activity-detail:${sessionId}:${generation}`, async () => {
			const detail = await request<DesktopActivityDetail>("activity.detail", { sessionId, ref });
			if (dialogGeneration.current === generation) setActivityDetail(detail);
		});
	};
	const loadMcp = (sessionId: string, generation: number) => {
		void run(`mcp-read:${sessionId}:${generation}`, async () => {
			const value = await request<DesktopMcpSnapshot>("mcp.get", { sessionId });
			if (dialogGeneration.current === generation) setMcp({ sessionId, value });
		});
	};
	const openMcp = () => {
		if (!selected) return;
		const generation = setDialog("mcp");
		setMcp(null);
		loadMcp(selected, generation);
	};
	const operateMcp = (ref: DesktopMcpRef, action: DesktopMcpAction) => {
		const sessionId = dialogOwner;
		const generation = dialogGeneration.current;
		void run(`mcp-mutation:${sessionId}:${generation}`, async () => {
			const outcome = await request<DesktopMcpOperationResult>("mcp.operate", { sessionId, ref, action });
			if (dialogGeneration.current === generation) {
				setMcp({ sessionId, value: outcome.snapshot });
				setNotice(t("shell.administratorChangeAcknowledged"));
			}
		});
	};
	const sessionInfoReload = useRef(new Set<string>());
	const loadSessionInfo = (sessionId: string, generation: number) => {
		const scope = `session-info:${sessionId}:${generation}`;
		// A read already in flight may predate the change that asked for this one; read again once it lands.
		if (locks.current.has(scope)) {
			sessionInfoReload.current.add(scope);
			return;
		}
		void run(scope, async () => {
			const value = await request<DesktopSessionInfo>("session.info", { sessionId });
			if (dialogGeneration.current === generation) setSessionInfo({ sessionId, value });
		}).finally(() => {
			if (!sessionInfoReload.current.delete(scope)) return;
			if (dialogGeneration.current === generation) loadSessionInfo(sessionId, generation);
		});
	};
	const openSessionInfo = () => {
		if (!selected) return;
		setDialog("session-info");
		setSessionInfo(null);
		setPullRequest(null);
	};
	const hudOwner = dialog === "session-info" && session && dialogOwner === session.id ? session : null;
	// The status panel follows the conversation while it is open: every settled change re-reads it,
	// and every visible state is sampled so idle jobs, context and cost also stay current.
	const hudRevision = hudOwner
		? [
				hudOwner.id,
				hudOwner.status,
				hudOwner.messages.length,
				hudOwner.model,
				hudOwner.thinking?.level,
				hudOwner.title,
			].join("\0")
		: null;
	useEffect(() => {
		if (!hudOwner) return;
		loadSessionInfo(hudOwner.id, dialogGeneration.current);
	}, [hudRevision]);
	const hudPollingOwner = connected ? hudOwner?.id : undefined;
	useEffect(() => {
		if (!hudPollingOwner) return;
		const generation = dialogGeneration.current;
		const timer = setInterval(() => loadSessionInfo(hudPollingOwner, generation), 1000);
		return () => clearInterval(timer);
	}, [hudPollingOwner]);
	const hudInfo = sessionInfo && sessionInfo.sessionId === dialogOwner ? sessionInfo.value : null;
	const hudBranch = hudInfo?.available ? hudInfo.hud.branch : undefined;
	useEffect(() => {
		if (dialog !== "session-info" || hudBranch === undefined) return;
		const sessionId = dialogOwner;
		const generation = dialogGeneration.current;
		if (hudBranch === null) {
			setPullRequest({ sessionId, branch: null, value: null });
			return;
		}
		let active = true;
		const scope = `session-pr:${sessionId}:${generation}:${hudBranch}`;
		setErrors(previous => ({ ...previous, [scope]: "" }));
		void request<DesktopSessionPullRequest | null>("session.pullRequest", { sessionId })
			.then(value => {
				if (active && dialogGeneration.current === generation)
					setPullRequest({ sessionId, branch: hudBranch, value });
			})
			.catch((error: unknown) => {
				if (active && dialogGeneration.current === generation) {
					setErrors(previous => ({
						...previous,
						[scope]: error instanceof Error ? error.message : t("shell.requestFailed"),
					}));
				}
			});
		return () => {
			active = false;
		};
	}, [dialog, dialogOwner, hudBranch]);
	const withdrawGate = useCallback(
		(presentationId: string) => {
			void run(`gate-withdraw:${presentationId}`, async () => {
				const view = gateViewsRef.current[presentationId];
				if (!view) throw new Error(t("shell.gateWithdrawOwnerUnknown"));
				await request("gate.withdraw", { sessionId: view.sessionId, presentationId });
			});
		},
		[run],
	);
	const openGate = (ref: DesktopActivityRef) => {
		const sessionId = selected;
		closeDialog();
		void run("gate-open", async () => {
			for (const view of Object.values(gateViewsRef.current)) {
				await request("gate.withdraw", { sessionId: view.sessionId, presentationId: view.presentation.id });
			}
			// Only ordered host events publish UI. The response must not resurrect a retired surface.
			await request("gate.present", { sessionId, ref });
		});
	};
	const acknowledgeGatePresented = (presentationId: string) => {
		void run(`gate-presented:${presentationId}`, async () => {
			const view = gateViewsRef.current[presentationId];
			if (!view) throw new Error(t("shell.gatePresentedOwnerUnknown"));
			await request("gate.presented", { sessionId: view.sessionId, presentationId });
			setGateViews(previous =>
				previous[presentationId]
					? { ...previous, [presentationId]: { ...previous[presentationId], presented: true } }
					: previous,
			);
		});
	};
	const acknowledgeGateRetired = (presentationId: string, nonce: string) => {
		// Answer/withdraw requests wait for this acknowledgement; it owns a distinct UI lock.
		void run(`gate-retired:${presentationId}`, async () => {
			const view = gateViewsRef.current[presentationId];
			const remembered = gateRetiringOwners.current.get(presentationId);
			const sessionId =
				view?.retiring?.nonce === nonce
					? view.sessionId
					: remembered?.nonce === nonce
						? remembered.sessionId
						: undefined;
			if (!sessionId) throw new Error(t("shell.gateRetiredNonceMismatch"));
			await performGateRetiredAck(sessionId, presentationId, nonce);
		});
	};
	const answerGate = (presentationId: string, answer: DesktopActivityGateAnswer) => {
		void run(`gate:${presentationId}`, async () => {
			const view = gateViewsRef.current[presentationId];
			if (!view) throw new Error(t("shell.gateAnswerOwnerUnknown"));
			await request("gate.answer", { sessionId: view.sessionId, presentationId, answer });
		});
	};
	useEffect(() => {
		if (!connected) return;
		for (const view of Object.values(gateViews)) {
			if (view.sessionId !== selected && !view.retiring) withdrawGate(view.presentation.id);
		}
	}, [selected, connected, gateViews, withdrawGate]);
	const executeOperator = (text: string) => {
		const sessionId = dialogOwner;
		void run(`operator:${sessionId}`, async () => {
			const operation = await request<DesktopOperatorOperation>("operator.execute", { sessionId, text });
			rememberOperator(sessionId, operation);
			setOperatorDrafts(previous => (previous[sessionId] === text ? { ...previous, [sessionId]: "" } : previous));
		});
	};
	const refreshOperator = (operationId: string) => {
		const sessionId = dialogOwner;
		void run(`operator-read:${sessionId}`, async () => {
			const operation = await request<DesktopOperatorOperation>("operator.get", { sessionId, operationId });
			rememberOperator(sessionId, operation, operationId);
		});
	};
	const abortOperator = (operationId: string) => {
		const sessionId = dialogOwner;
		void run(`operator-abort:${sessionId}`, async () => {
			rememberOperator(
				sessionId,
				await request<DesktopOperatorOperation>("operator.abort", { sessionId, operationId }),
			);
		});
	};
	const foldForegroundTool = () => {
		const sessionId = dialogOwner;
		void run(`operator-fold:${sessionId}`, async () => {
			const result = await request<DesktopOperatorFoldResult>("operator.fold", { sessionId });
			setNotice(
				result.status === "unsupported"
					? t("shell.foldUnsupported")
					: result.status === "already_backgrounded"
						? t("shell.foldAlreadyBackgrounded")
						: t("shell.foldMoved"),
			);
		});
	};
	const modelControls = (owner: DesktopSession) => {
		const ownerKey = modelOwnerKey(owner);
		const controlOwner = { sessionId: owner.id, sessionGeneration: owner.controlGeneration };
		const modelScope = `model:${ownerKey}`;
		const thinkingScope = `thinking:${ownerKey}`;
		const deferred = deferredSelection?.ownerKey === ownerKey ? deferredSelection : null;
		// The deferred dispatch is a real write: show it as applying and keep the chosen
		// value on screen until the host answers.
		const selectionScope = `selection:${ownerKey}`;
		const changing = !!(pending[modelScope] || pending[thinkingScope] || pending[selectionScope]);
		// Every write goes through one rule: settled now, dispatch now; otherwise hold it.
		const settled = isSettled(owner);
		const deferModel = (modelId: string) =>
			setDeferredSelection(previous =>
				previous?.ownerKey === ownerKey ? { ...previous, modelId } : { ownerKey, modelId },
			);
		const deferThinking = (thinkingLevel: DesktopThinkingLevel) =>
			setDeferredSelection(previous =>
				previous?.ownerKey === ownerKey ? { ...previous, thinkingLevel } : { ownerKey, thinkingLevel },
			);
		const deferPreference = (preference: DesktopPreferenceAction) =>
			setDeferredSelection(previous =>
				previous?.ownerKey === ownerKey ? { ...previous, preference } : { ownerKey, preference },
			);
		const route = (dispatch: () => void, defer: () => void) => {
			// A direct write retires any earlier intent so a stale choice cannot win later.
			if (settled) {
				setDeferredSelection(previous => (previous?.ownerKey === ownerKey ? null : previous));
				dispatch();
			} else defer();
		};
		const routePreference = (preference: DesktopPreferenceAction, runNow: () => void) =>
			route(runNow, () => deferPreference(preference));
		const catalog =
			modelCatalog.sessionId === owner.id &&
			modelCatalog.generation === owner.controlGeneration &&
			modelCatalog.writerId === owner.writerId
				? modelCatalog
				: null;
		const loadingModels = !catalog || catalog.loading;
		const currentModelAvailable = catalog?.models.some(model => model.id === owner.model) === true;
		return (
			<div className="model-controls" key={ownerKey} aria-busy={changing}>
				<ModelPicker
					key={ownerKey}
					models={catalog?.models ?? []}
					roles={catalog?.roles}
					profiles={catalog?.profiles}
					onConfigureProviders={() => setProvidersOpen(true)}
					onEditDefaults={
						catalog?.defaults && owner.writerId
							? () => {
									if (modelOwnerRef.current === ownerKey && catalog.defaults)
										setDefaultsEditor({ owner: ownerKey, defaults: catalog.defaults });
								}
							: undefined
					}
					openRequest={modelPickerRequest}
					selectedId={deferred?.modelId ?? owner.model}
					disabled={!connected || changing}
					onRefresh={() => {
						refreshModelCatalog.current = true;
						setModelCatalogRevision(value => value + 1);
					}}
					refreshing={catalog?.loading || catalog?.refreshing}
					loading={loadingModels}
					loadingProfiles={catalog?.preferencesLoading === true}
					onApplyProfile={
						catalog?.profiles
							? (profileId, scope) => {
									if (modelOwnerRef.current !== ownerKey) return;
									const action: DesktopPreferenceAction = { type: "profile.select", name: profileId, scope };
									routePreference(
										action,
										() =>
											void run(modelScope, async () => {
												await request<DesktopPreferenceResult>("preferences.apply", {
													sessionId: owner.id,
													action,
												});
												if (modelOwnerRef.current === ownerKey) setModelCatalogRevision(value => value + 1);
											}),
									);
								}
							: undefined
					}
					pending={pending[modelScope]}
					applying={changing}
					// The picker calls this only for "Current session only" when it cannot offer roles
					// (owner preferences unavailable): the choice is this conversation's alone.
					onSelect={modelId => {
						if (modelOwnerRef.current !== ownerKey) return;
						route(
							() => void call("model.set", { ...controlOwner, modelId, scope: "session" }, modelScope),
							() => deferModel(modelId),
						);
					}}
					onAssign={
						catalog?.roles
							? (role, modelId, scope) => {
									if (modelOwnerRef.current !== ownerKey) return;
									if (role !== "default" && scope !== "session") return;
									if (role === "default" && modelId !== null && scope === "session") {
										route(
											() =>
												void run(modelScope, async () => {
													await request("model.set", { ...controlOwner, modelId, scope: "session" });
													if (modelOwnerRef.current === ownerKey)
														setModelCatalogRevision(value => value + 1);
												}),
											() => deferModel(modelId),
										);
										return;
									}
									const action: DesktopPreferenceAction = { type: "role.set", role, modelId };
									routePreference(
										action,
										() =>
											void run(modelScope, async () => {
												await request<DesktopPreferenceResult>("preferences.apply", {
													sessionId: owner.id,
													action,
												});
												if (modelOwnerRef.current === ownerKey) setModelCatalogRevision(value => value + 1);
											}),
									);
								}
							: undefined
					}
				/>
				<ReasoningSelect
					thinking={
						deferred?.thinkingLevel !== undefined && owner.thinking
							? { ...owner.thinking, level: deferred.thinkingLevel }
							: owner.thinking
					}
					disabled={!connected || changing || !currentModelAvailable}
					pending={pending[thinkingScope]}
					onChange={level => {
						if (modelOwnerRef.current !== ownerKey) return;
						route(
							() => void call("thinking.set", { ...controlOwner, level }, thinkingScope),
							() => deferThinking(level),
						);
					}}
				/>
				{/* The onboarding notice above the composer already says what to do. */}
				{!providerOnboarding && !loadingModels && !changing && !currentModelAvailable && (
					<small className="model-control-status" role="status">
						{catalog?.models.length ? t("shell.chooseModel") : t("shell.noConversationModels")}
					</small>
				)}
				{!providerOnboarding && !loadingModels && !catalog?.error && catalog?.models.length === 0 && (
					<Button disabled={!connected} onClick={() => setProvidersOpen(true)}>
						{t("shell.manageProviders")}
					</Button>
				)}
				{catalog?.error && (
					<div className="model-control-status">
						<ErrorBanner>{catalog.error}</ErrorBanner>
					</div>
				)}
				{[modelScope, thinkingScope, selectionScope].map(
					scope =>
						errors[scope] && (
							<div className="model-control-status" key={scope}>
								<ErrorBanner>{errors[scope]}</ErrorBanner>
							</div>
						),
				)}
			</div>
		);
	};
	const sessionActionDisabled =
		!connected || !session || !!pending[selected] || session.status === "running" || session.status === "waiting";
	useLayoutEffect(() => {
		if (menu) {
			menuWasOpen.current = true;
			// The first enabled item takes focus; a menu with nothing enabled still owns the keyboard.
			const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)');
			(first ?? menuRef.current)?.focus();
			return;
		}
		if (!menuWasOpen.current) return;
		menuWasOpen.current = false;
		const trigger = menuTrigger.current;
		menuTrigger.current = null;
		// Escape, Tab, the scrim and an item that only closes the menu leave focus on the removed menu;
		// an item that moved focus on purpose (a dialog, the composer) keeps it.
		restoreSidebarFocus(trigger);
		// A pointer dismissal can retire the preview under a focused trigger; keep focus on a live control.
		if (document.activeElement === document.body && trigger?.control.closest(".desktop-sidebar")) {
			document.querySelector<HTMLButtonElement>(".toolbar .sidebar-toggle")?.focus();
		}
	}, [menu, sidebarCollapsed]);
	/** Roving focus over the enabled items: arrows wrap, Home/End jump, a letter finds the next match. */
	const moveMenuFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
		if (!items.length) return false;
		const current = items.indexOf(document.activeElement as HTMLElement);
		let next: number;
		if (event.key === "ArrowDown") next = (current + 1) % items.length;
		else if (event.key === "ArrowUp")
			next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = items.length - 1;
		else if (event.key.length === 1 && event.key.trim() && !event.altKey && !event.ctrlKey && !event.metaKey) {
			const key = event.key.toLocaleLowerCase();
			const order = [...items.slice(current + 1), ...items.slice(0, current + 1)];
			const match = order.find(item => item.textContent?.trim().toLocaleLowerCase().startsWith(key));
			if (!match) return false;
			next = items.indexOf(match);
		} else return false;
		items[next]?.focus();
		return true;
	};
	const updateProjectDrag = (event: ReactPointerEvent<HTMLElement>) => {
		const pointer = projectPointer.current;
		if (!pointer || pointer.pointerId !== event.pointerId) return;
		if (
			!projectReorderAvailable ||
			locks.current.has("global") ||
			pointer.projects !== snapshot?.projects ||
			!pointer.heading.isConnected
		) {
			clearProjectDrag();
			return;
		}
		if (!pointer.active) {
			if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 6) return;
			pointer.active = true;
			suppressProjectClick.current = pointer.nav;
			pointer.heading.setPointerCapture(event.pointerId);
			setDragProject(pointer.id);
		}
		event.preventDefault();
		const navBox = pointer.nav.getBoundingClientRect();
		let target: { key: string; after: boolean } | null = null;
		if (
			event.clientX >= navBox.left &&
			event.clientX <= navBox.right &&
			event.clientY >= navBox.top &&
			event.clientY <= navBox.bottom
		) {
			const groups = [...pointer.nav.querySelectorAll<HTMLElement>(".project-group")];
			// Choose a visible group's edge from the actual pointer position, not the source index.
			const group = groups.find(node => event.clientY <= node.getBoundingClientRect().bottom) ?? groups.at(-1);
			if (group && group.dataset.projectId !== pointer.id) {
				const box = group.getBoundingClientRect();
				target = { key: `project:${group.dataset.projectId}`, after: event.clientY >= (box.top + box.bottom) / 2 };
			}
		}
		dropTargetRef.current = target;
		setDropTarget(target);
	};
	const finishProjectDrag = (event: ReactPointerEvent<HTMLElement>) => {
		const pointer = projectPointer.current;
		if (!pointer || pointer.pointerId !== event.pointerId) return;
		// Re-evaluate the release coordinate so the dispatched permutation matches its line.
		if (pointer.active) updateProjectDrag(event);
		const target = dropTargetRef.current;
		const active = projectPointer.current?.active;
		clearProjectDrag();
		if (
			!active ||
			!target ||
			!projectReorderAvailable ||
			locks.current.has("global") ||
			pointer.projects !== snapshot?.projects
		)
			return;
		const ids = pointer.projects.map(project => project.id).filter(id => id !== pointer.id);
		const index = ids.indexOf(target.key.slice("project:".length));
		if (index < 0) return;
		ids.splice(index + Number(target.after), 0, pointer.id);
		if (ids.every((id, index) => id === pointer.projects[index]?.id)) return;
		// Keep the catalog authoritative. Failure leaves the original order intact.
		void call("project.reorder", { ids }, "global");
	};
	/** Move one item one slot up or down; the keyboard path for list reordering. */
	const moveProject = (id: string, direction: -1 | 1) => {
		if (!projectReorderAvailable || locks.current.has("global")) return;
		const ids = (snapshot?.projects ?? []).map(project => project.id);
		const from = ids.indexOf(id);
		const to = from + direction;
		if (from < 0 || to < 0 || to >= ids.length) return;
		ids.splice(to, 0, ...ids.splice(from, 1));
		setMenu(null);
		if (connected) void call("project.reorder", { ids }, "global");
	};
	const closeProject = (projectId: string) => {
		setMenu(null);
		if (!connected) return;
		const owned = (snapshot?.sessions ?? []).filter(session => session.projectId === projectId);
		if (owned.some(session => session.id === selected)) setSelected("");
		// Its own scope: closing must not be dropped because a conversation is being created.
		void call("project.close", { projectId }, `close-project:${projectId}`);
	};
	/** Create a conversation in a workspace and open it, unless the user selected something else meanwhile. */
	const createConversation = (projectId: string) => {
		const owner = selected;
		const generation = selectionGeneration.current;
		void run(`project:${projectId}`, async () => {
			const created = await request<DesktopSession>("session.create", { projectId });
			if (
				created &&
				typeof created.id === "string" &&
				selectedRef.current === owner &&
				selectionGeneration.current === generation
			) {
				setSelected(created.id);
				await request("session.select", { sessionId: created.id });
			}
		});
	};
	const sidebarPreview = sidebarCollapsed && (previewSidebar || !!menu || !!dragProject);
	const sidebarToggleLabel = sidebarPreview
		? "Pin sidebar"
		: t(sidebarCollapsed ? "shell.expandSidebar" : "shell.collapseSidebar");
	useLayoutEffect(() => {
		if (!sidebarCollapsed || sidebarPreview) return;
		const active = document.activeElement;
		if (active instanceof HTMLElement && active.closest(".desktop-sidebar")) {
			document.querySelector<HTMLButtonElement>(".toolbar .sidebar-toggle")?.focus();
		}
	}, [sidebarCollapsed, sidebarPreview]);
	const sidebarToggle = (
		<Button
			className="sidebar-toggle"
			aria-label={sidebarToggleLabel}
			title={sidebarToggleLabel}
			aria-controls={sidebarId}
			aria-expanded={!sidebarCollapsed || sidebarPreview}
			onClick={toggleSidebar}
		>
			{sidebarCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
		</Button>
	);
	const korean = locale === "ko";
	const remoteState = isRemoteWorkspace
		? workspace.stale && workspace.status?.generation !== workspace.generation
			? "offline"
			: (workspace.status?.status ?? "offline")
		: "connected";
	const remoteStatusText =
		remoteState === "connected"
			? korean
				? "연결됨"
				: "Connected"
			: remoteState === "connecting"
				? korean
					? "연결 중…"
					: "Connecting…"
				: remoteState === "error"
					? korean
						? "연결 오류"
						: "Connection error"
					: korean
						? "오프라인"
						: "Offline";
	const connectionsLabel = korean ? "연결" : "Connections";
	const switchLocalLabel = korean ? "로컬로 전환" : "Switch to local";
	const remoteLocationLabel = isRemoteWorkspace
		? korean
			? `원격 작업 공간: ${workspace.target} (${remoteStatusText})`
			: `Remote workspace: ${workspace.target} (${remoteStatusText})`
		: "";
	const openProjectLabel = isRemoteWorkspace
		? korean
			? "원격 프로젝트 열기"
			: "Open remote project"
		: t("shell.openProject");
	const sidebarContent = (
		<>
			<header className="sidebar-heading">
				<strong>
					<img className="brand-mark" src={gajaeMark} alt="" aria-hidden="true" />{" "}
					<span className="sidebar-label">Gajae Code</span>
				</strong>
				{sidebarToggle}
			</header>
			{isRemoteWorkspace && (
				<Button
					className="sidebar-location"
					aria-label={remoteLocationLabel}
					title={remoteLocationLabel}
					onClick={() => workspace.openConnections?.(false)}
				>
					<Network size={16} aria-hidden="true" />
					<span className="sidebar-location-text">
						<span className="sidebar-location-host">{workspace.target}</span>
						<span className="sidebar-location-status" data-status={remoteState}>
							{remoteStatusText}
						</span>
					</span>
				</Button>
			)}
			<Button
				className="sidebar-open-project"
				aria-label={openProjectLabel}
				title={openProjectLabel}
				disabled={!connected || pending.global}
				onClick={() => void openProject()}
			>
				<FolderOpen size={16} aria-hidden="true" /> <span className="sidebar-label">{openProjectLabel}</span>
			</Button>
			<input
				className="sidebar-search"
				type="search"
				value={sidebarFilter}
				aria-label={t("shell.sidebarFilter")}
				placeholder={t("shell.sidebarFilter")}
				autoComplete="off"
				spellCheck={false}
				onChange={event => setSidebarFilter(event.target.value)}
				onKeyDown={event => {
					// Escape clears a search first; an empty field lets it reach the window's own Escape.
					if (event.key !== "Escape" || !sidebarFilter) return;
					event.preventDefault();
					event.stopPropagation();
					setSidebarFilter("");
				}}
			/>
			{sidebarQuery &&
				!(snapshot?.projects ?? []).some(
					item =>
						item.name.toLocaleLowerCase().includes(sidebarQuery) ||
						orderedSessions.some(
							chat => chat.projectId === item.id && chat.title.toLocaleLowerCase().includes(sidebarQuery),
						),
				) && (
					<p className="sidebar-search-empty" role="status">
						{t("shell.sidebarFilterEmpty")}
					</p>
				)}
			<nav
				aria-label={t("shell.projectsAndConversations")}
				onPointerDownCapture={() => {
					if (!projectPointer.current) suppressProjectClick.current = null;
				}}
				onPointerMove={updateProjectDrag}
				onPointerUp={finishProjectDrag}
				onPointerCancel={clearProjectDrag}
				onLostPointerCapture={event => {
					if (event.target === projectPointer.current?.heading) clearProjectDrag();
				}}
				onPointerLeave={() => {
					if (!projectPointer.current?.active) clearProjectDrag();
				}}
				onClickCapture={event => {
					if (event.detail && suppressProjectClick.current === event.currentTarget) {
						event.preventDefault();
						event.stopPropagation();
						suppressProjectClick.current = null;
					}
				}}
			>
				{(snapshot?.projects ?? []).map(item => {
					// Display order only (`displayOrder`): starred, then recent activity, then newest
					// creation. A status-only update keeps the activity time, so it never moves a row.
					const owned = orderedSessions.filter(chat => chat.projectId === item.id);
					// A search lists every match without paging: all of a workspace whose name matches,
					// otherwise the conversations whose titles match. Other workspaces leave the list.
					const all =
						!sidebarQuery || item.name.toLocaleLowerCase().includes(sidebarQuery)
							? owned
							: owned.filter(chat => chat.title.toLocaleLowerCase().includes(sidebarQuery));
					if (sidebarQuery && !all.length && !item.name.toLocaleLowerCase().includes(sidebarQuery)) return null;
					const collapsed = !sidebarQuery && collapsedProjects.includes(item.id);
					const limit = sessionLimits[item.id];
					const selectedIndex = all.findIndex(chat => chat.id === selected);
					// Before paging, reveal through a selection within the next page. A deeper selection,
					// or any selection once paged, is pinned alone below the page so the list stays short
					// and even the oldest conversation can collapse.
					const pageSize = sidebarQuery
						? all.length
						: (limit ??
							(selectedIndex < SESSION_REVEAL_LIMIT ? Math.max(SESSION_PAGE, selectedIndex + 1) : SESSION_PAGE));
					const visible = all.slice(0, pageSize);
					if (selectedIndex >= pageSize) visible.push(all[selectedIndex]!);
					const remaining = all.length - visible.length;
					const expanded =
						!sidebarQuery && (limit !== undefined ? limit > SESSION_PAGE : pageSize > SESSION_PAGE + 1);
					return (
						<section
							className={`project-group ${dragProject === item.id ? "dragging" : ""} ${
								dropTarget?.key === `project:${item.id}`
									? `drop-target ${dropTarget.after ? "drop-after" : "drop-before"}`
									: ""
							}`}
							key={item.id}
							data-project-id={item.id}
							role="group"
							aria-labelledby={`${projectHeadingPrefix}-${encodeURIComponent(item.id)}`}
							onContextMenu={event => {
								event.preventDefault();
								const trigger =
									event.currentTarget.querySelector<HTMLElement>(".project-toggle") ?? event.currentTarget;
								openMenu({ kind: "project", id: item.id, x: event.clientX, y: event.clientY }, trigger);
							}}
						>
							{/* Not a tab stop itself: its buttons are. ContextMenu/Shift+F10 on any of them opens the menu. */}
							<div
								className="project-heading"
								onKeyDown={event => {
									if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
									event.preventDefault();
									const box = event.currentTarget.getBoundingClientRect();
									const trigger = event.target instanceof HTMLElement ? event.target : event.currentTarget;
									openMenu({ kind: "project", id: item.id, x: box.left, y: box.bottom }, trigger);
								}}
								onPointerDown={event => {
									if (
										!event.isPrimary ||
										event.button !== 0 ||
										!projectReorderAvailable ||
										locks.current.has("global") ||
										!snapshot
									)
										return;
									const control = (event.target as Element).closest("button");
									if (control && !control.classList.contains("project-toggle")) return;
									const nav = event.currentTarget.closest("nav");
									if (!nav) return;
									projectPointer.current = {
										id: item.id,
										pointerId: event.pointerId,
										x: event.clientX,
										y: event.clientY,
										heading: event.currentTarget,
										nav,
										projects: snapshot.projects,
										active: false,
									};
								}}
							>
								<Button
									className="project-toggle"
									title={item.name}
									aria-expanded={!collapsed}
									// A search shows every match, so folding waits until the search is cleared.
									aria-disabled={sidebarQuery ? true : undefined}
									aria-label={
										collapsed
											? t("shell.expandConversations", { project: item.name })
											: t("shell.collapseConversations", { project: item.name })
									}
									onClick={() => {
										if (sidebarQuery) return;
										setCollapsedProjects(previous =>
											previous.includes(item.id)
												? previous.filter(id => id !== item.id)
												: [...previous, item.id],
										);
									}}
								>
									<ChevronRight
										className="disclosure-chevron"
										aria-hidden="true"
										data-open={collapsed ? undefined : true}
									/>
								</Button>
								<h2
									id={`${projectHeadingPrefix}-${encodeURIComponent(item.id)}`}
									title={`${item.name} — ${item.path}`}
								>
									{item.name}
								</h2>
								<Button
									aria-label={t("shell.newConversationIn", { project: item.name })}
									disabled={!connected || pending[`project:${item.id}`]}
									onClick={() => createConversation(item.id)}
								>
									<Plus size={15} aria-hidden="true" />
								</Button>
								<Button
									className="project-menu-trigger"
									aria-label={t("shell.workspaceMenuFor", { project: item.name })}
									title={t("shell.workspaceMenuFor", { project: item.name })}
									aria-haspopup="menu"
									aria-expanded={menu?.kind === "project" && menu.id === item.id}
									onClick={event => {
										const box = event.currentTarget.getBoundingClientRect();
										openMenu(
											{ kind: "project", id: item.id, x: box.left, y: box.bottom },
											event.currentTarget,
										);
									}}
								>
									<MoreHorizontal size={15} aria-hidden="true" />
								</Button>
							</div>
							{!collapsed && (
								<>
									<small className="path">{item.path}</small>
									{errors[`project:${item.id}`] && <ErrorBanner>{errors[`project:${item.id}`]}</ErrorBanner>}
									{visible.map(chat => (
										<div
											key={chat.id}
											className="session-item"
											data-session-id={chat.id}
											onContextMenu={event => {
												event.preventDefault();
												event.stopPropagation();
												const trigger =
													event.currentTarget.querySelector<HTMLElement>(".session-select") ??
													event.currentTarget;
												openMenu(
													{
														kind: "session",
														id: chat.id,
														projectId: item.id,
														x: event.clientX,
														y: event.clientY,
													},
													trigger,
												);
											}}
										>
											<SessionRow
												session={chat}
												selected={chat.id === selected}
												onSelect={() => select(chat)}
												menuOpen={menu?.kind === "session" && menu.id === chat.id}
												onMenu={(x, y, trigger) =>
													openMenu({ kind: "session", id: chat.id, projectId: item.id, x, y }, trigger)
												}
											/>
										</div>
									))}
									{remaining > 0 && (
										<Button
											className="show-more"
											aria-label={t("shell.showMoreConversations", {
												count: Math.min(SESSION_PAGE, remaining),
											})}
											title={t("shell.showMoreConversations", { count: Math.min(SESSION_PAGE, remaining) })}
											onClick={event => {
												// The last page removes this button; focus then lands on "Show less".
												if (event.currentTarget === document.activeElement)
													pagingFocus.current = event.currentTarget.closest("section");
												setSessionLimits(previous => ({
													...previous,
													[item.id]:
														pageSize +
														SESSION_PAGE +
														Number(selectedIndex >= pageSize && selectedIndex < pageSize + SESSION_PAGE),
												}));
											}}
										>
											<span className="sidebar-label">
												{t("shell.showMoreConversations", { count: Math.min(SESSION_PAGE, remaining) })}
											</span>
										</Button>
									)}
									{expanded && (
										<Button
											className="show-less"
											aria-label={t("shell.showLessConversations")}
											title={t("shell.showLessConversations")}
											onClick={event => {
												// This button unmounts on reset; keep keyboard focus inside the same workspace.
												if (event.currentTarget === document.activeElement)
													pagingFocus.current = event.currentTarget.closest("section");
												setSessionLimits(previous => ({ ...previous, [item.id]: SESSION_PAGE }));
											}}
										>
											<span className="sidebar-label">{t("shell.showLessConversations")}</span>
										</Button>
									)}
								</>
							)}
						</section>
					);
				})}
			</nav>
			<footer>
				<Button
					className="sidebar-connections"
					onClick={() => workspace.openConnections?.(false)}
					aria-label={connectionsLabel}
					title={connectionsLabel}
				>
					<Network size={16} aria-hidden="true" /> <span className="sidebar-label">{connectionsLabel}</span>
				</Button>
				<Button
					className="sidebar-settings"
					onClick={event => {
						settingsTrigger.current = event.currentTarget;
						openSettings();
					}}
					disabled={!connected}
					aria-label={t("shell.settings")}
					title={t("shell.settings")}
				>
					<Settings2 size={16} aria-hidden="true" /> <span className="sidebar-label">{t("shell.settings")}</span>
				</Button>
			</footer>
		</>
	);
	const diffFile = diff?.files[Number(diffIndex)];
	const reviewContent = (
		<>
			<header className="review-card-header">
				<h2>{t("shell.reviewChanges")}</h2>
			</header>
			<div className="review-card-body">
				{errors.diff && <ErrorBanner>{errors.diff}</ErrorBanner>}
				{diffLoading ? (
					<p role="status">{t("shell.loadingChanges")}</p>
				) : diff?.files.length ? (
					<>
						<div className="select-field">
							<label id="diff-file">{t("shell.file")}</label>
							<Select
								value={diffIndex}
								options={diff.files.map((file, index) => ({
									value: String(index),
									label: `${file.status} · ${file.path}`,
								}))}
								ariaLabel={t("shell.file")}
								ariaLabelledby="diff-file"
								onChange={setDiffIndex}
							/>
						</div>
						{diffFile?.withheld ? (
							<p className="muted">{t("shell.diffWithheld")}</p>
						) : (
							<pre className="diff-output">{diffFile?.patch}</pre>
						)}
						{diffFile?.truncated && <p className="muted">{t("shell.diffTruncated")}</p>}
					</>
				) : (
					!diff?.omittedFiles && <p className="muted">{t("shell.noChanges")}</p>
				)}
				{!diffLoading && !!diff?.omittedFiles && (
					<p className="muted">
						{diff.omittedFiles === 1
							? t("shell.diffOmittedOne")
							: t("shell.diffOmitted", { count: diff.omittedFiles })}
					</p>
				)}
			</div>
		</>
	);
	const recoveryPanel = (item: DeliveryRecovery) => {
		if (!recoveryBootstrapSettled) return null;
		const restorationFailure = restorationFailures.current.get(item.id);
		const owner = snapshot?.sessions.find(entry => entry.id === item.sessionId);
		// Only a settled snapshot can say a conversation is gone (deleted, or its workspace closed).
		const orphan = snapshot !== null && !owner;
		const copy =
			restorationFailure?.sessionId === item.sessionId
				? t("shell.recoveryRestoreFailed")
				: recoveryNotice(item, unsentRepairs.current.get(item.id) === item.sessionId, orphan);
		return copy ? (
			<RecoveryCard
				key={item.id}
				notice={copy}
				error={item.error}
				orphan={orphan}
				title={owner?.title}
				rememberedTitle={item.title}
				current={owner?.id === session?.id}
				text={item.text}
				onOpen={() => owner && select(owner)}
				retry={
					unsentRepairs.current.get(item.id) === item.sessionId || restorationFailure?.sessionId === item.sessionId
						? {
								label: t("shell.retryRecovery"),
								onClick: () =>
									enqueueRecovery(async () => {
										const current = recoveriesRef.current.find(entry => entry.id === item.id);
										const failure = restorationFailures.current.get(item.id);
										if (
											current &&
											(unsentRepairs.current.get(current.id) === current.sessionId ||
												failure?.sessionId === current.sessionId)
										)
											await reconcileReceipt({
												id: current.id,
												sessionId: current.sessionId,
												disposition:
													failure?.sessionId === current.sessionId ? failure.disposition : "refused",
											});
									}),
							}
						: undefined
				}
				restore={
					orphan
						? undefined
						: {
								label: t("shell.restoreDraft"),
								disabled:
									item.restored ||
									unsentBlocked[item.sessionId] ||
									restorationFailure?.sessionId === item.sessionId,
								onClick: () =>
									enqueueRecovery(async () => {
										const current = recoveriesRef.current.find(entry => entry.id === item.id);
										if (current) await restoreRecovery(current);
									}),
							}
				}
				discard={{
					label: recoveryDiscardLabel(orphan, item.disposition),
					// Why Discard waits, only while Restore itself is available to unblock it.
					reason:
						!orphan &&
						item.disposition === "unknown" &&
						!item.restored &&
						!item.finalizing &&
						!unsentBlocked[item.sessionId] &&
						!unsentRepairs.current.has(item.id) &&
						restorationFailure?.sessionId !== item.sessionId
							? t("recovery.restoreFirst")
							: undefined,
					disabled:
						item.finalizing ||
						(!orphan &&
							((!isFinalDelivery(item.disposition) && !(item.disposition === "unknown" && item.restored)) ||
								unsentRepairs.current.has(item.id) ||
								restorationFailure?.sessionId === item.sessionId)),
					onClick: () =>
						enqueueRecovery(async () => {
							const current = recoveriesRef.current.find(entry => entry.id === item.id);
							if (!current || current.finalizing) return;
							// An orphan has no conversation to restore into; its text stays available to copy.
							if (orphan) {
								await finalizeRecovery(current);
								restorationFailures.current.delete(current.id);
								if (unsentRepairs.current.has(current.id)) finishUnsentRepair(current.id, current.sessionId);
								return;
							}
							if (
								unsentRepairs.current.has(current.id) ||
								restorationFailures.current.get(current.id)?.sessionId === current.sessionId
							)
								return;
							if (
								isFinalDelivery(current.disposition) ||
								(current.disposition === "unknown" && current.restored)
							)
								await finalizeRecovery(current);
						}),
				}}
			/>
		) : null;
	};
	const menuSession =
		menu?.kind === "session" ? (snapshot?.sessions ?? []).find(session => session.id === menu.id) : undefined;
	const menuProjectIndex = menu?.kind === "project" ? (snapshot?.projects ?? []).findIndex(p => p.id === menu.id) : -1;
	const menuProjectCount = (snapshot?.projects ?? []).length;
	/** True when the workspace being closed has a turn running, so the label can say it stops. */
	const menuProjectBusy =
		menu?.kind === "project" &&
		(snapshot?.sessions ?? []).some(
			session => session.projectId === menu.id && (session.status === "running" || session.status === "waiting"),
		);
	const menuProjectName = menuProjectIndex >= 0 ? snapshot?.projects[menuProjectIndex]?.name : undefined;
	const contextMenu = menu && (
		<>
			{/* Any click outside dismisses. Pointer-only: it is never a tab stop, and pressing it keeps focus
			    in the menu so closing returns focus to the trigger. Nothing under it sees the gesture. */}
			<button
				className="menu-scrim"
				tabIndex={-1}
				aria-label={t("shell.dismissMenu")}
				onMouseDown={event => event.preventDefault()}
				onContextMenu={event => {
					event.preventDefault();
					setMenu(null);
				}}
				onClick={() => setMenu(null)}
			/>
			<div
				className="context-menu"
				role="menu"
				aria-label={
					menu.kind === "project"
						? t("shell.workspaceMenuFor", { project: menuProjectName ?? "" })
						: t("shell.conversationMenuFor", { title: menuSession?.title ?? "" })
				}
				ref={menuRef}
				tabIndex={-1}
				onContextMenu={event => event.preventDefault()}
				onKeyDown={event => {
					if (event.key === "Escape" || event.key === "Tab") {
						// Tab leaves the menu the way Escape does: closed, with focus back on its trigger.
						event.preventDefault();
						if (event.key === "Escape") menuEscapeAt.current = event.timeStamp;
						if (sidebarCollapsed) setPreviewSidebar(true);
						setMenu(null);
						return;
					}
					if (moveMenuFocus(event)) event.preventDefault();
				}}
				style={{
					left: Math.max(8, Math.min(menu.x, window.innerWidth - 240)),
					top: Math.max(8, Math.min(menu.y, window.innerHeight - 168)),
				}}
			>
				{menu.kind === "project" ? (
					<>
						<Button
							role="menuitem"
							disabled={!projectReorderAvailable || menuProjectIndex <= 0}
							onClick={() => moveProject(menu.id, -1)}
						>
							{t("shell.moveWorkspace")}
						</Button>
						<Button
							role="menuitem"
							disabled={
								!projectReorderAvailable || menuProjectIndex < 0 || menuProjectIndex >= menuProjectCount - 1
							}
							onClick={() => moveProject(menu.id, 1)}
						>
							{t("shell.moveWorkspaceBack")}
						</Button>
						<Button
							role="menuitem"
							disabled={!!pending[`project:${menu.id}`]}
							onClick={() => closeProject(menu.id)}
						>
							{menuProjectBusy ? t("shell.closeWorkspaceBusy") : t("shell.closeWorkspace")}
						</Button>
					</>
				) : (
					menuSession && (
						<>
							<Button
								role="menuitem"
								onClick={() => {
									setMenu(null);
									select(menuSession);
								}}
							>
								{t("shell.openConversation")}
							</Button>
							{/* The Host refuses to rename a conversation the app does not write; offer it only when it can. */}
							{connectionState(menuSession) === "connected" && (
								<Button
									role="menuitem"
									disabled={!connected}
									onClick={() => {
										setMenu(null);
										setRenaming({ sessionId: menuSession.id, title: menuSession.title });
									}}
								>
									{t("shell.rename")}
								</Button>
							)}
						</>
					)
				)}
			</div>
		</>
	);
	const canAttachFiles =
		!!session && connected && !dialog && !busyDrafts[session.id] && !draftLocks.current.has(session.id);
	const addAttachmentFiles = (files: File[]) => {
		if (!session || !canAttachFiles || draftLocks.current.has(session.id)) return;
		addDesktopAttachmentFiles(
			{
				sessionId: session.id,
				attachments: attachmentsRef.current[session.id] ?? [],
				supportsImageInput: session.imageInput?.supported === true,
				imagesBlocked: session.imageInput?.blocked,
				mediaInput: session.mediaInput,
				onChange: changeAttachments,
			},
			files,
		);
	};
	const clearFileDrag = () => {
		fileDragDepth.current = 0;
		setFileDragActive(false);
	};
	const workContent = session && (
		<SessionWorkPanel
			session={session}
			activity={{
				snapshot: activity?.sessionId === selected ? activity.activity : null,
				pending: !connected || pending[activityScope] || pending[activityReadScope],
				error: errors[activityScope] || errors[activityReadScope],
				onRefresh: () => refreshActivity(selected),
				onOperate: operateActivity,
				onAcknowledge: acknowledgeActivity,
				onInspect: inspectActivity,
				onOpenGate: openGate,
			}}
			goalPending={!connected || !!pending[`goal:${session.id}`]}
			goalError={errors[`goal:${session.id}`]}
			onOperateGoal={op => void call("goal.operate", { sessionId: session.id, op }, `goal:${session.id}`)}
		/>
	);
	return (
		<div
			className="app-shell"
			data-file-dragging={(fileDragActive && canAttachFiles) || undefined}
			onDragEnter={event => {
				if (!event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				fileDragDepth.current++;
				setFileDragActive(canAttachFiles);
			}}
			onDragOver={event => {
				if (!event.dataTransfer.types.includes("Files")) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = canAttachFiles ? "copy" : "none";
			}}
			onDragLeave={() => {
				fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
				if (fileDragDepth.current === 0) setFileDragActive(false);
			}}
			onDragEnd={clearFileDrag}
			onDrop={event => {
				if (!event.dataTransfer.types.includes("Files") && !event.dataTransfer.files.length) return;
				event.preventDefault();
				clearFileDrag();
				if (!canAttachFiles) return;
				try {
					if ([...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory))
						throw new Error(t("support.attachmentFolderUnsupported"));
					addAttachmentFiles(desktopTransferFiles(event.dataTransfer));
				} catch (error) {
					setNotice(error instanceof Error ? error.message : t("support.attachmentReadFailed"));
				}
			}}
		>
			<div
				className="sidebar-slot"
				data-floating={sidebarCollapsed || undefined}
				data-preview={sidebarPreview || undefined}
				onPointerMove={event => {
					if (sidebarCollapsed && !previewSidebar && event.pointerType === "mouse" && !event.buttons)
						setPreviewSidebar(true);
				}}
				onPointerDownCapture={event => {
					if (event.isPrimary) sidebarPointerDown.current = true;
				}}
				onPointerLeave={event => {
					// Keep the preview live while keyboard focus is inside it or a dialog it opened owns focus.
					if (event.currentTarget.contains(document.activeElement)) return;
					if (dialog || document.querySelector("dialog[open]")) return;
					setPreviewSidebar(false);
				}}
				onBlur={event => {
					const next = event.relatedTarget;
					if (next instanceof Node && event.currentTarget.contains(next)) return;
					// WebKit can drop focus to the body before a click inside the preview finishes.
					if (sidebarPointerDown.current) return;
					// A dialog opened from the preview must not make its trigger inert before focus returns.
					if (dialog || document.querySelector("dialog[open]")) return;
					setPreviewSidebar(false);
				}}
			>
				<aside
					id={sidebarId}
					className="sidebar desktop-sidebar"
					data-floating={sidebarCollapsed || undefined}
					data-preview={sidebarPreview || undefined}
					inert={sidebarCollapsed && !sidebarPreview}
				>
					{sidebarContent}
				</aside>
			</div>
			{contextMenu}
			<main className="main-pane">
				<UpdatesNotification updates={updates} />
				<header className="toolbar">
					{sidebarCollapsed && sidebarToggle}
					<div className="toolbar-title">
						{project && (
							<small>
								{project.name}
								{session && ` · ${sessionStatusLabels[session.status]()}`}
							</small>
						)}
						<h1>{session?.title || t("shell.startInProject")}</h1>
						{session && <SessionConnectionBadge session={session} />}
					</div>
					{session && (
						<>
							<Button
								id={reviewToggleId}
								className="review-toggle"
								aria-controls={reviewCardId}
								aria-expanded={review}
								aria-label={t("shell.reviewChanges")}
								title={t("shell.reviewChanges")}
								aria-pressed={review}
								disabled={!connected || !writable}
								onClick={() => {
									const opening = !review;
									setCardSelection(previous => ({ ...previous, [selected]: opening ? "review" : null }));
									cardFocusRequest.current =
										opening && cardOverlay ? { sessionId: selected, card: "review" } : null;
									if (!opening) document.getElementById(reviewToggleId)?.focus();
								}}
							>
								<FileDiff size={15} aria-hidden="true" />
							</Button>
							<Button
								disabled={!connected || !writable}
								aria-label={t("shell.sessionStatus")}
								title={t("shell.sessionStatus")}
								onClick={openSessionInfo}
							>
								<Gauge size={16} aria-hidden="true" />
							</Button>
							<Button
								disabled={!connected}
								aria-label={t("shell.conversationActionsMenu")}
								title={t("shell.conversationActionsMenu")}
								onClick={() => setDialog("session-actions")}
							>
								<MoreHorizontal size={16} aria-hidden="true" />
							</Button>
							<Button
								id={workToggleId}
								aria-label={sessionWorkLabel(session)}
								title={sessionWorkLabel(session)}
								aria-expanded={workOpen}
								aria-pressed={workOpen}
								aria-controls={workPanelId}
								className="session-work-toggle"
								disabled={!connected}
								onClick={() => {
									const opening = !workOpen;
									setCardSelection(previous => ({ ...previous, [selected]: opening ? "work" : null }));
									cardFocusRequest.current =
										opening && cardOverlay ? { sessionId: selected, card: "work" } : null;
									if (!opening) document.getElementById(workToggleId)?.focus();
								}}
							>
								<ListChecks size={15} aria-hidden="true" />
								<SessionWorkProgress session={session} />
								{activity?.sessionId === selected &&
									activity.activity.sessionState?.gates.available &&
									activity.activity.sessionState.gates.pending.length > 0 && (
										<span
											className="activity-badge"
											role="status"
											aria-label={t("shell.needsInputCount", {
												count: activity.activity.sessionState.gates.pending.length,
											})}
										>
											{activity.activity.sessionState.gates.pending.length}
										</span>
									)}
							</Button>
						</>
					)}
				</header>
				<div
					className="workspace-body"
					onFocus={event => {
						if (!cardOverlay || activeCard === null) return;
						const target = event.target;
						if (!(target instanceof HTMLElement)) return;
						const card = document.getElementById(activeCard === "review" ? reviewCardId : workPanelId);
						if (card && !card.contains(target) && focusHiddenByCard(card, target)) {
							setCardSelection(previous => ({ ...previous, [selected]: null }));
						}
					}}
				>
					<div className="conversation-column">
						{isRemoteWorkspace && workspace.stale && (
							<div className="remote-stale-banner" role="status">
								<div className="remote-stale-banner-message">
									<WifiOff aria-hidden="true" />
									<span>
										{korean
											? `${workspace.target} 연결이 끊겨 마지막 화면을 유지하고 있습니다. (${remoteStatusText})`
											: `Disconnected from ${workspace.target}. Showing the last view (${remoteStatusText}).`}
									</span>
								</div>
								<div className="remote-stale-banner-actions">
									<Button onClick={() => workspace.openConnections?.(false)}>{connectionsLabel}</Button>
									<Button onClick={() => workspace.switchLocal?.()}>{switchLocalLabel}</Button>
								</div>
							</div>
						)}
						{connection && fatal && (
							<ErrorBanner>
								<div className="recovery-card-message">
									<div>{t("shell.disconnected", { connection })}</div>
									<div>
										{isRemoteWorkspace
											? korean
												? "원격 호스트에서 오류가 발생했습니다. 연결을 확인하거나 로컬로 전환하세요."
												: "The remote host reported an error. Check the connection or switch to local."
											: t(hostStopped ? "support.hostStoppedHint" : "support.hostStartupFailedHint")}
									</div>
									<div className="recovery-card-actions">
										{isRemoteWorkspace ? (
											<>
												<Button onClick={() => workspace.openConnections?.(false)}>
													{connectionsLabel}
												</Button>
												<Button onClick={() => workspace.switchLocal?.()}>{switchLocalLabel}</Button>
											</>
										) : (
											!hostStopped && <Button onClick={retryConnection}>{t("support.hostRetry")}</Button>
										)}
										<Button onClick={copyConnectionDetails}>{t("support.hostCopyDetails")}</Button>
										{connectionCopy === "copied" && (
											<span className="recovery-copy-status" role="status">
												{t("support.hostDetailsCopied")}
											</span>
										)}
										{connectionCopy === "failed" && (
											<span className="recovery-copy-error">{t("support.hostDetailsCopyFailed")}</span>
										)}
									</div>
								</div>
							</ErrorBanner>
						)}
						{errors.global && <ErrorBanner>{errors.global}</ErrorBanner>}
						{!session && recoveries.map(recoveryPanel)}
						{Object.entries(errors)
							.filter(([scope, error]) => scope.startsWith("gate") && error)
							.map(([scope, error]) => (
								<ErrorBanner key={scope}>{error}</ErrorBanner>
							))}
						{session ? (
							<>
								<div
									className="conversation"
									ref={conversation}
									onScroll={() => transcriptView.current?.onScroll()}
								>
									{session.historyTruncated && <p className="muted">{t("shell.historyTruncated")}</p>}
									{session.messages.length > historyLimit && (
										<Button onClick={() => transcriptView.current?.loadEarlier()}>
											{t("shell.showOlderMessages")}
										</Button>
									)}
									{session.messages.length === 0 &&
										(!session.connection || session.connection.state === "connected") &&
										(opening === session.id ? (
											<div className="empty" role="status">
												{t("shell.loadingConversation")}
											</div>
										) : (
											<div className="empty">{t("shell.emptyConversation")}</div>
										))}
									{groupTranscript(session.messages, historyLimit, transcriptRuns).map(item => (
										<div
											key={`${session.id}:${session.controlGeneration}:${item.key}`}
											data-transcript-message={item.key}
											style={{ display: "contents" }}
										>
											<TranscriptEntry
												item={item}
												session={session}
												directory={project?.path}
												connected={connected}
												renderMessage={message => (
													<AssistantBody message={message} view={bodyView}>
														{body => (
															<Message
																message={body}
																onCopy={readResponse(session.id, message)}
																prompt={promptControls(session, message)}
															/>
														)}
													</AssistantBody>
												)}
											/>
										</div>
									))}
									{session.question && (
										<QuestionCard
											key={JSON.stringify([selected, session.question.id])}
											question={session.question}
											value={
												questionDrafts[JSON.stringify([selected, session.question.id])] ??
												session.question.initialValue ??
												""
											}
											onChange={value => {
												const draftKey = JSON.stringify([selected, session.question?.id]);
												setQuestionDrafts(previous => ({ ...previous, [draftKey]: value }));
											}}
											pending={!connected || pending[`question:${selected}`]}
											onAnswer={value => {
												const sessionId = selected;
												const questionId = session.question?.id;
												const draftKey = JSON.stringify([sessionId, questionId]);
												void run(`question:${sessionId}`, async () => {
													await request("question.answer", { sessionId, questionId, value });
													setQuestionDrafts(previous => {
														const next = { ...previous };
														delete next[draftKey];
														return next;
													});
												});
											}}
										/>
									)}
									{session.error && <ErrorBanner>{session.error}</ErrorBanner>}
									{[
										selected,
										`select:${selected}`,
										`question:${selected}`,
										`abort:${selected}`,
										`queue:${selected}`,
										`enqueue:${selected}`,
										connectionScope(selected),
									].map(scope =>
										scopeError(scope) ? <ErrorBanner key={scope}>{scopeError(scope)}</ErrorBanner> : null,
									)}
									{!dialog && notice && (
										<p className="notice" role="status">
											{notice}
										</p>
									)}
								</div>
								{recoveries.filter(item => item.sessionId === session.id).map(recoveryPanel)}
								<div className="composer-area">
									{isRemoteWorkspace && (
										<div className="composer-location" role="note" title={remoteLocationLabel}>
											<Network aria-hidden="true" />
											<span>
												{korean ? "실행 위치" : "Runs on"} <strong>{workspace.target}</strong>
											</span>
											<span className="sidebar-location-status" data-status={remoteState}>
												{remoteStatusText}
											</span>
										</div>
									)}
									{pendingInputs.length > 0 && (
										<div className="queued-inputs">
											<strong role="status">
												{t("shell.queuedCount", { count: pendingInputs.length })}
											</strong>
											{pendingInputs.map(item => (
												<div className="queued-input" key={item.id}>
													<span title={item.text}>
														{item.deliverAs === "steer"
															? t("shell.queueSteer")
															: t("shell.queueFollowUp")}{" "}
														· {item.text}
													</span>
													{!item.cancelable && <small>{t("shell.queueProcessing")}</small>}
													{item.cancelable && (
														<Button
															disabled={!connected}
															onClick={() =>
																void run(`queue:${selected}`, async () => {
																	const outcome = await request<{ removed: boolean }>("queue.cancel", {
																		sessionId: selected,
																		queueId: item.id,
																	});
																	if (!outcome.removed) setNotice(t("shell.queueCancelTooLate"));
																})
															}
														>
															{t("support.cancel")}
														</Button>
													)}
												</div>
											))}
										</div>
									)}
									{session.connection &&
									(session.connection.state === "held" || session.connection.state === "released") ? (
										<HeldConversationNotice
											connection={session.connection}
											viewing={
												session.connection.state === "held" &&
												readOnlyViews[session.id] === (session.connection.holder?.pid ?? 0)
											}
											pending={heldPending[session.id]}
											onFork={() => forkHeld(session.id)}
											onContinue={() => continueHere(session.id)}
											onView={() => viewReadOnly(session)}
											onCancel={() => leaveHeld(session.id)}
										/>
									) : session.connection?.state === "unavailable" ? (
										<SessionConnectionNotice
											reason={session.connection.reason}
											onRemove={() => {
												setDeleteRemovesOnly(true);
												setDialog("delete");
											}}
										/>
									) : (
										<>
											{providerOnboarding && (
												<ProviderOnboardingNotice onConnect={() => setProvidersOpen(true)} />
											)}
											<Composer
												overlay={fileDragActive && canAttachFiles ? <AttachmentDropOverlay /> : undefined}
												controls={modelControls(session)}
												attachment={
													<AttachmentPicker
														sessionId={session.id}
														attachments={attachmentDrafts[session.id] ?? []}
														supportsImageInput={session.imageInput?.supported === true}
														imagesBlocked={session.imageInput?.blocked}
														mediaInput={session.mediaInput}
														disabled={!connected || busyDrafts[session.id]}
														onChange={changeAttachments}
													/>
												}
												attachments={
													<AttachmentList
														sessionId={session.id}
														attachments={attachmentDrafts[session.id] ?? []}
														supportsImageInput={session.imageInput?.supported === true}
														imagesBlocked={session.imageInput?.blocked}
														mediaInput={session.mediaInput}
														disabled={!connected || busyDrafts[session.id]}
														onChange={changeAttachments}
													/>
												}
												hasAttachments={(attachmentDrafts[session.id]?.length ?? 0) > 0}
												allowQueue={
													!session.operatorRunning &&
													(session.status === "running" || session.status === "waiting")
												}
												busyPromptMode={session.busyPromptMode}
												sendDisabled={
													session.operatorRunning ||
													unsentBlocked[session.id] ||
													attachmentDrafts[session.id]?.some(
														draft =>
															draft.status !== "ready" ||
															("file" in draft.attachment &&
																!session.mediaInput?.[draft.attachment.kind]) ||
															(draft.attachment.kind === "image" &&
																(session.imageInput?.supported !== true ||
																	session.imageInput?.blocked === true)),
													)
												}
												onPaste={event => {
													// A paste that carries text stays a text paste; a copied file from Finder
													// carries none and becomes an attachment.
													if (event.clipboardData.types.includes("text/plain")) return;
													const files = desktopTransferFiles(event.clipboardData);
													if (!files.length || !connected || draftLocks.current.has(session.id)) return;
													event.preventDefault();
													addAttachmentFiles(files);
												}}
												value={drafts[selected] || ""}
												onChange={value => changeText(selected, () => value)}
												onSend={send}
												onStop={() =>
													void call(
														"abort",
														{
															sessionId: session.id,
															sessionGeneration: session.controlGeneration,
															writerId: session.writerId,
															awaitedResultGeneration: session.awaitedResultGeneration,
														},
														`abort:${session.id}`,
													)
												}
												// A pending awaited result offers Stop only for an empty draft: a typed prompt
												// is sent as when idle, never steered.
												busy={
													session.status === "running" ||
													session.status === "waiting" ||
													(session.awaitedResultGeneration !== undefined &&
														!(drafts[selected] || "").trim() &&
														(attachmentDrafts[session.id]?.length ?? 0) === 0)
												}
												autocomplete={
													connected && session.controlGeneration !== null
														? {
																owner: `${session.id}:${session.controlGeneration}`,
																complete: (text, cursor) =>
																	request<DesktopCompletionResult>("composer.complete", {
																		sessionId: session.id,
																		sessionGeneration: session.controlGeneration,
																		text,
																		cursor,
																	}).then(result => ({
																		...result,
																		items: result.items.map(item =>
																			item.text.trim() === "/clear"
																				? {
																						...item,
																						description: t(
																							"shell.clearNewConversationDescription",
																						),
																					}
																				: item,
																		),
																	})),
															}
														: undefined
												}
												disabled={!connected || busyDrafts[session.id]}
											/>
										</>
									)}
								</div>
							</>
						) : connection && !fatal ? (
							<div className="empty connection-state" role="status">
								<img className="empty-brand" src={gajaeMark} alt="" aria-hidden="true" />
								<p>{connection}</p>
							</div>
						) : (
							<>
								<div className="empty">
									<img className="empty-brand" src={gajaeMark} alt="" aria-hidden="true" />
									<h2>
										{snapshot?.projects.length
											? t("shell.selectConversation")
											: t("shell.openProjectToStart")}
									</h2>
									{snapshot?.projects.length ? (
										// With workspaces open the action starts a conversation; with several, each
										// button names its workspace so the target is never a guess.
										<div className="empty-actions">
											{snapshot.projects.map(item => (
												<Button
													key={item.id}
													className="empty-new-conversation"
													aria-label={t("shell.newConversationIn", { project: item.name })}
													title={item.path}
													disabled={!connected || pending[`project:${item.id}`]}
													onClick={() => createConversation(item.id)}
												>
													<Plus size={15} aria-hidden="true" />{" "}
													{snapshot.projects.length === 1
														? t("shell.newConversation")
														: t("shell.newConversationIn", { project: item.name })}
												</Button>
											))}
										</div>
									) : (
										<Button disabled={!connected || pending.global} onClick={() => void openProject()}>
											{isRemoteWorkspace ? openProjectLabel : t("shell.chooseProjectFolder")}
										</Button>
									)}
								</div>
								{/* The empty state keeps its single action; the dock sits at the column's bottom. */}
								{providerOnboarding && (
									<div className="provider-notice-dock">
										<ProviderOnboardingNotice onConnect={() => setProvidersOpen(true)} />
									</div>
								)}
							</>
						)}
					</div>
					{activeCard !== null && (
						<aside
							id={review ? reviewCardId : workPanelId}
							className={review ? "review-card" : "session-work-card"}
							aria-label={t(review ? "shell.reviewChanges" : "shell.sessionWork")}
							tabIndex={-1}
						>
							{review ? <div className="review-card-panel">{reviewContent}</div> : workContent}
						</aside>
					)}
				</div>
			</main>
			{renaming && (
				<Modal title={t("shell.dialogRename")} onClose={() => setRenaming(null)}>
					{errors[`rename:${renaming.sessionId}`] && (
						<ErrorBanner>{errors[`rename:${renaming.sessionId}`]}</ErrorBanner>
					)}
					<form
						onSubmit={event => {
							event.preventDefault();
							const target = renaming;
							void run(`rename:${target.sessionId}`, async () => {
								await request("session.rename", { sessionId: target.sessionId, title: target.title });
								setRenaming(current => (current?.sessionId === target.sessionId ? null : current));
							});
						}}
					>
						<label htmlFor="session-title">{t("shell.conversationName")}</label>
						<input
							id="session-title"
							value={renaming.title}
							onChange={event => {
								const title = event.target.value;
								setRenaming(current => (current ? { ...current, title } : current));
							}}
						/>
						<Button
							type="submit"
							disabled={!connected || pending[`rename:${renaming.sessionId}`] || !renaming.title.trim()}
						>
							{t("support.save")}
						</Button>
					</form>
				</Modal>
			)}
			{dialog === "btw" && dialogOwner === selected && btwOwner?.sessionId === selected && (
				<BtwDialog
					key={dialogGeneration.current}
					sessionId={btwOwner.sessionId}
					sessionGeneration={btwOwner.generation}
					connected={connected}
					initialQuestion={btwOwner.question}
					onClose={closeDialog}
					onAdmitted={() => {
						const { sessionId, composerText } = btwOwner;
						if (composerText !== undefined)
							changeText(sessionId, current => (current === composerText ? "" : current));
					}}
				/>
			)}
			{dialog === "tools" && dialogOwner === selected && session && (
				<ToolCatalogDialog
					key={dialogGeneration.current}
					session={session}
					connected={connected}
					onClose={closeDialog}
				/>
			)}
			{defaultsEditor && defaultsEditor.owner === modelOwner && session && connected && (
				<ModelDefaultsDialog
					key={modelOwner}
					defaults={defaultsEditor.defaults}
					disabled={!isSettled(session) || !!pending[`selection:${modelOwner}`]}
					onClose={() => setDefaultsEditor(null)}
					onApply={async action => {
						if (modelOwnerRef.current !== modelOwner) throw new Error(t("shell.modelsLoadFailed"));
						let result: DesktopPreferenceResult | undefined;
						try {
							result = await request<DesktopPreferenceResult>("preferences.apply", {
								sessionId: session.id,
								writerId: session.writerId,
								sessionGeneration: session.controlGeneration,
								action,
							});
						} catch (error) {
							const receipt = error instanceof DesktopRequestError ? error.preferenceOutcome : undefined;
							if (!receipt?.applied || receipt.durability !== "persisted") throw error;
							if (modelOwnerRef.current === modelOwner && error instanceof Error) setNotice(error.message);
						}
						// A confirmed global change invalidates reads started before the commit, even
						// when a different conversation has since become the active owner.
						defaultsWriteEpoch.current++;
						setModelCatalogRevision(value => value + 1);
						return modelOwnerRef.current === modelOwner ? (result?.preferences?.defaults ?? null) : null;
					}}
				/>
			)}
			{providersOpen && (
				<ProvidersDialog
					connected={connected}
					models={snapshot?.models ?? []}
					onClose={() => setProvidersOpen(false)}
					// The picker lives in the open conversation's composer; with none open there is no
					// model to choose, so the action is not offered.
					onChooseModel={
						session && (!session.connection || session.connection.state === "connected")
							? () => {
									setProvidersOpen(false);
									setModelPickerRequest(value => value + 1);
								}
							: undefined
					}
				/>
			)}
			{dialog && dialog !== "btw" && dialog !== "tools" && dialogOwner === selected && (
				<Modal
					title={
						{
							settings: t("shell.settings"),
							fork: t("shell.dialogFork"),
							delete: t(deleteRemovesOnly ? "shell.dialogRemove" : "shell.dialogDelete"),
							goal: t("shell.dialogGoal"),
							result: t("shell.dialogResult"),
							"activity-detail": t("shell.dialogActivityDetail"),
							operator: t("shell.dialogOperator"),
							mcp: t("shell.dialogMcp"),
							"session-info": t("shell.sessionStatus"),
							"session-actions": t("shell.conversationActions"),
							release: releaseConfirmTitle((releaseAsk?.running ?? true) || (releaseAsk?.background ?? 0) > 0),
						}[dialog]
					}
					onClose={closeDialog}
					returnFocus={dialog === "settings" ? settingsTrigger.current : undefined}
					fallbackFocus={dialog === "settings" ? settingsFallbackFocus : undefined}
				>
					{[settingsScope, "goal", selected, connectionScope(selected)].map(scope =>
						scopeError(scope) ? <ErrorBanner key={scope}>{scopeError(scope)}</ErrorBanner> : null,
					)}
					{notice && <p role="status">{notice}</p>}
					{dialog === "session-actions" && (
						<nav className="command-list" aria-label={t("shell.conversationActions")}>
							{writable && (
								<Button
									disabled={!connected || !!pending[connectionScope(selected)]}
									onClick={() => releaseSession(selected)}
								>
									<Unplug aria-hidden="true" />
									{t("connection.release")}
								</Button>
							)}
							{writable && (
								<>
									<Button onClick={() => setDialog("operator")}>
										<Command aria-hidden="true" />
										{t("shell.dialogOperator")}
									</Button>
									<Button
										disabled={!connected || session?.controlGeneration === null}
										onClick={() => openBtw()}
									>
										<Command aria-hidden="true" />
										{t("shell.sideChatCommand")}
									</Button>
									<Button onClick={openMcp}>
										<Network aria-hidden="true" />
										{t("shell.dialogMcp")}
									</Button>
									<Button onClick={openFork}>
										<GitFork aria-hidden="true" />
										{t("shell.dialogFork")}
									</Button>
									<Button
										disabled={sessionActionDisabled}
										onClick={() => {
											closeDialog();
											void call("session.retry", { sessionId: selected });
										}}
									>
										<RotateCcw aria-hidden="true" />
										{t("shell.retryResponse")}
									</Button>
									<Button
										disabled={sessionActionDisabled}
										onClick={() => {
											const sessionId = selected;
											const generation = dialogGeneration.current;
											void run(sessionId, async () => {
												const value = await request<{ path: string }>("session.export", { sessionId });
												if (dialogGeneration.current !== generation || selectedRef.current !== sessionId)
													return;
												setResult(t("shell.exportedConversation", { path: value.path }));
												setDialog("result");
											});
										}}
									>
										<FileOutput aria-hidden="true" />
										{t("shell.exportConversation")}
									</Button>
									<Button disabled={!connected || !session} onClick={() => setDialog("tools")}>
										<Wrench aria-hidden="true" />
										{t("shell.manageActiveTools")}
									</Button>
									<Button
										disabled={sessionActionDisabled}
										onClick={() => {
											setEditText("");
											setResult("");
											setDialog("goal");
										}}
									>
										<Target aria-hidden="true" />
										{t("shell.manageGoal")}
									</Button>
								</>
							)}
							<Button
								className="danger"
								onClick={() => {
									setDeleteRemovesOnly(removeOnly);
									setDialog("delete");
								}}
							>
								<Trash2 aria-hidden="true" />
								{t("shell.dialogDelete")}
							</Button>
						</nav>
					)}

					{dialog === "operator" && (
						<OperatorPanel
							value={operatorDrafts[dialogOwner] ?? ""}
							operation={
								operatorOperations[dialogOwner]?.sessionGeneration ===
								snapshot?.sessions.find(item => item.id === dialogOwner)?.controlGeneration
									? operatorOperations[dialogOwner]!
									: null
							}
							pending={pending[operatorScope]}
							disabled={!connected}
							error={
								[
									operatorScope,
									`operator-read:${dialogOwner}`,
									`operator-abort:${dialogOwner}`,
									`operator-fold:${dialogOwner}`,
								]
									.map(scope => errors[scope])
									.filter(Boolean)
									.join(" · ") || undefined
							}
							onChange={value => setOperatorDrafts(previous => ({ ...previous, [dialogOwner]: value }))}
							onExecute={executeOperator}
							onAbort={abortOperator}
							onRefresh={refreshOperator}
							onFold={foldForegroundTool}
						/>
					)}
					{dialog === "mcp" && (
						<McpPanel
							snapshot={
								mcp?.sessionId === dialogOwner && mcp.value.sessionGeneration === session?.controlGeneration
									? mcp.value
									: null
							}
							pending={pending[mcpReadScope]}
							busy={
								!!pending[mcpMutationScope] || session?.status === "running" || session?.status === "waiting"
							}
							error={[errors[mcpReadScope], errors[mcpMutationScope]].filter(Boolean).join(" · ") || undefined}
							onRefresh={() => loadMcp(dialogOwner, dialogGeneration.current)}
							onOperate={operateMcp}
						/>
					)}
					{dialog === "session-info" && (
						<SessionHudPanel
							info={hudInfo}
							pullRequest={
								pullRequest?.sessionId === dialogOwner && pullRequest.branch === hudBranch
									? pullRequest.value
									: undefined
							}
							pending={pending[sessionInfoScope]}
							error={
								[
									errors[sessionInfoScope],
									errors[`session-pr:${dialogOwner}:${dialogGeneration.current}:${hudBranch}`],
								]
									.filter(Boolean)
									.join(" · ") || undefined
							}
							onOpenPullRequest={url => {
								openExternalUrl(url).catch((error: unknown) =>
									setNotice(error instanceof Error ? error.message : t("shell.requestFailed")),
								);
							}}
						/>
					)}
					{dialog === "activity-detail" &&
						(errors[activityDetailScope] ? (
							<ErrorBanner>{errors[activityDetailScope]}</ErrorBanner>
						) : activityDetail ? (
							<>
								<h3>
									{activityDetail.entry.type === "job"
										? activityDetail.entry.label || t("shell.backgroundJob")
										: activityDetail.entry.type === "task"
											? t("shell.backgroundTask")
											: t("shell.scheduledJob")}
								</h3>
								<details>
									<summary>{t("shell.technicalDetails")}</summary>
									<code>
										{activityDetail.entry.type}: {activityDetail.entry.id}
									</code>
								</details>
								{activityDetail.output ? (
									<pre className="bounded-output">
										{activityDetail.output.text}
										{activityDetail.output.truncated ? `\n${t("shell.outputOmitted")}` : ""}
									</pre>
								) : (
									<p className="muted">{t("shell.noActivityOutput")}</p>
								)}
							</>
						) : (
							<p role="status">{t("shell.activityLoading")}</p>
						))}
					{dialog === "settings" && (
						<div className="settings-dialog">
							<SettingsTabs
								prefix={settingsPanelPrefix}
								active={settingsTab}
								onSelect={tab => {
									setSettingsTab(tab);
									if (settingsPanelsRef.current) settingsPanelsRef.current.scrollTop = 0;
								}}
							/>
							{/* Every panel stays mounted and only the active one is visible, so each tab's
							    aria-controls always resolves and panel-local state survives a switch. */}
							<div className="settings-panels" ref={settingsPanelsRef}>
								<div
									className="settings-panel"
									id={settingsPanelId(settingsPanelPrefix, "general")}
									role="tabpanel"
									aria-labelledby={settingsTabId(settingsPanelPrefix, "general")}
									hidden={settingsTab !== "general"}
								>
									<SettingsSection
										id={`${settingsPanelPrefix}-theme`}
										title={t("shell.theme")}
										hint={t("shell.themeHint")}
									>
										<ThemeOptions
											label={t("shell.theme")}
											theme={theme}
											onChange={id => {
												setTheme(id);
												if (!writeThemePreference(id)) setNotice(t("shell.themeSaveFailed"));
											}}
										/>
									</SettingsSection>
									<SettingsSection id={`${settingsPanelPrefix}-font-size`} title={t("shell.fontSize")}>
										<div className="font-size-control" role="group" aria-label={t("shell.fontSize")}>
											<Button
												aria-label={t("shell.fontSizeSmaller")}
												disabled={fontSize <= MIN_FONT_SIZE}
												onClick={() => {
													const next = clampFontSize(fontSize - 1);
													setFontSize(next);
													setFontSizeDraft(String(next));
													if (!writeFontSizePreference(next)) setNotice(t("shell.fontSizeSaveFailed"));
												}}
											>
												−
											</Button>
											<input
												type="number"
												inputMode="numeric"
												className="font-size-input"
												min={MIN_FONT_SIZE}
												max={MAX_FONT_SIZE}
												step={1}
												value={fontSizeDraft}
												aria-label={t("shell.fontSizePixels")}
												onChange={event => {
													// Typing is free-form: a half-typed number stays in the field and only an
													// in-range value is applied, so "18" is never read as "1".
													const typed = event.target.value;
													setFontSizeDraft(typed);
													const parsed = Number(typed);
													if (typed.trim() && parsed >= MIN_FONT_SIZE && parsed <= MAX_FONT_SIZE)
														setFontSize(parsed);
												}}
												onBlur={() => {
													const settled = clampFontSize(Number(fontSizeDraft));
													setFontSize(settled);
													setFontSizeDraft(String(settled));
													if (!writeFontSizePreference(settled)) setNotice(t("shell.fontSizeSaveFailed"));
												}}
											/>
											<Button
												aria-label={t("shell.fontSizeLarger")}
												disabled={fontSize >= MAX_FONT_SIZE}
												onClick={() => {
													const next = clampFontSize(fontSize + 1);
													setFontSize(next);
													setFontSizeDraft(String(next));
													if (!writeFontSizePreference(next)) setNotice(t("shell.fontSizeSaveFailed"));
												}}
											>
												+
											</Button>
											<span className="font-size-unit">{t("shell.fontSizeUnit")}</span>
										</div>
									</SettingsSection>
								</div>
								<div
									className="settings-panel"
									id={settingsPanelId(settingsPanelPrefix, "account")}
									role="tabpanel"
									aria-labelledby={settingsTabId(settingsPanelPrefix, "account")}
									hidden={settingsTab !== "account"}
								>
									<SettingsSection
										id={`${settingsPanelPrefix}-providers`}
										title={t("providers.summaryTitle")}
										hint={t("providers.summaryHint")}
									>
										{/* The Providers dialog stacks above Settings, so Escape returns here. */}
										<ProvidersSummary
											models={snapshot?.models ?? []}
											disabled={!connected}
											onManage={() => setProvidersOpen(true)}
										/>
									</SettingsSection>
								</div>
								<div
									className="settings-panel"
									id={settingsPanelId(settingsPanelPrefix, "settings")}
									role="tabpanel"
									aria-labelledby={settingsTabId(settingsPanelPrefix, "settings")}
									hidden={settingsTab !== "settings"}
								>
									<SettingsSection
										id={`${settingsPanelPrefix}-runtime`}
										title={t("shell.settingsTabSettings")}
										hint={t("shell.settingsHint")}
									>
										{settings === null ? (
											<p>{t("shell.loadingSettings")}</p>
										) : settings.length === 0 ? (
											<p>{t("shell.noExposedSettings")}</p>
										) : (
											<>
												<label htmlFor="setting-search">{t("shell.searchSettings")}</label>
												<input
													id="setting-search"
													value={settingFilter}
													placeholder={t("shell.searchSettingsPlaceholder")}
													onChange={event => setSettingFilter(event.target.value)}
												/>
												<p className="muted">
													{t("shell.settingsMatchCount", {
														count: filteredSettings.length,
														total: settings.length,
													})}
													{filteredSettings.length > 200 && t("shell.settingsLimitNotice")}
												</p>
												{filteredSettings.length === 0 && <p>{t("shell.noMatchingSettings")}</p>}
												{filteredSettings.slice(0, 200).map(setting => (
													<SettingField
														key={`${setting.path}:${textOf(setting.value)}`}
														setting={setting}
														pending={!connected || pending[settingsScope]}
														onSave={value => saveSetting(setting.path, value)}
													/>
												))}
											</>
										)}
									</SettingsSection>
								</div>
								<div
									className="settings-panel"
									id={settingsPanelId(settingsPanelPrefix, "updates")}
									role="tabpanel"
									aria-labelledby={settingsTabId(settingsPanelPrefix, "updates")}
									hidden={settingsTab !== "updates"}
								>
									<UpdatesPanel updates={updates} />
								</div>
								<div
									className="settings-panel"
									id={settingsPanelId(settingsPanelPrefix, "capabilities")}
									role="tabpanel"
									aria-labelledby={settingsTabId(settingsPanelPrefix, "capabilities")}
									hidden={settingsTab !== "capabilities"}
								>
									<SettingsSection
										id={`${settingsPanelPrefix}-capabilities`}
										title={t("shell.capabilityStatus")}
										hint={t("shell.capabilitiesHint")}
									>
										{!snapshot ? (
											<p role="status">{t("shell.capabilitiesLoading")}</p>
										) : snapshot.capabilities.length === 0 ? (
											<p>{t("shell.capabilitiesEmpty")}</p>
										) : (
											snapshot.capabilities.map(capability => (
												<div className="capability" key={capability.id}>
													<strong>{capability.label}</strong>
													<span>
														{capability.available ? t("shell.supported") : t("shell.unavailable")}
													</span>
													{capability.reason && <small>{capability.reason}</small>}
												</div>
											))
										)}
									</SettingsSection>
								</div>
							</div>
						</div>
					)}
					{dialog === "fork" && (
						<ForkPanel
							history={visibleHistory}
							selectedEntryId={forkEntryId}
							pending={!!pending[dialogOwner] || !!pending[historyScope] || !forkHistoryCurrent}
							disabled={!connected}
							onSelect={setForkEntryId}
							onFork={forkSession}
							onLoadMore={loadMoreHistory}
						/>
					)}
					{dialog === "fork" &&
						visibleHistory === null &&
						(forkHistoryCurrent && errors[historyScope] ? (
							<ErrorBanner>{errors[historyScope]}</ErrorBanner>
						) : (
							<p>{t("shell.loadingFullHistory")}</p>
						))}
					{dialog === "release" && releaseAsk?.sessionId === dialogOwner && (
						<ReleaseConfirmation
							running={releaseAsk.running}
							queued={releaseAsk.queued}
							background={releaseAsk.background}
							awaitedResults={releaseAsk.awaitedResults === true}
							pending={!connected || !!pending[connectionScope(dialogOwner)]}
							onCancel={closeDialog}
							onConfirm={() => releaseSession(dialogOwner, true)}
						/>
					)}
					{dialog === "delete" && (
						<DeleteConversationConfirmation
							title={session?.title ?? ""}
							removeOnly={deleteRemovesOnly}
							// Deleting drops the conversation's recovery records too; name every text that goes with them.
							texts={recoveriesDroppedWithConversation(recoveries, selected).lost.map(item => item.text)}
							disabled={!connected || !!pending[selected]}
							onDelete={() => {
								const sessionId = selected;
								const generation = dialogGeneration.current;
								void run(sessionId, async () => {
									await request("session.delete", {
										sessionId,
										...(deleteRemovesOnly ? { removeOnly: true } : {}),
									});
									dropRecoveries(sessionId);
									if (dialogGeneration.current === generation && selectedRef.current === sessionId)
										closeDialog();
								});
							}}
						/>
					)}
					{dialog === "goal" && (
						<>
							<label htmlFor="objective">{t("shell.objective")}</label>
							<textarea
								id="objective"
								rows={4}
								value={editText}
								onChange={event => setEditText(event.target.value)}
							/>
							<div className="actions">
								{(
									[
										["create", t("shell.goalCreate")],
										["get", t("shell.goalGet")],
										["resume", t("shell.goalResume")],
										["pause", t("shell.goalPause")],
										["complete", t("shell.goalComplete")],
										["drop", t("shell.goalDrop")],
									] as const
								)
									// The dialog mirrors the strip: only the operations the current goal state
									// allows, and none while a turn owns the session.
									.filter(([op]) => goalOperationAllowed(op, session))
									.map(([op, label]) => (
										<Button
											key={op}
											disabled={!connected || pending.goal || (op === "create" && !editText.trim())}
											onClick={() =>
												void run("goal", async () => {
													const value = await request("goal.operate", {
														sessionId: selected,
														op,
														...(op === "create" ? { objective: editText } : {}),
													});
													setResult(textOf(value));
												})
											}
										>
											{label}
										</Button>
									))}
							</div>
							{result && <pre className="bounded-output">{result}</pre>}
						</>
					)}
					{dialog === "result" && <pre className="bounded-output">{result}</pre>}
				</Modal>
			)}
			{connected &&
				Object.values(gateViews).map(view => (
					<GateDialog
						key={view.presentation.id}
						presentation={view.presentation}
						presented={view.presented}
						retiring={view.retiring}
						pending={Boolean(
							pending[`gate:${view.presentation.id}`] || pending[`gate-withdraw:${view.presentation.id}`],
						)}
						error={errors[`gate:${view.presentation.id}`] || errors[`gate-withdraw:${view.presentation.id}`]}
						onPresented={acknowledgeGatePresented}
						onRetired={acknowledgeGateRetired}
						onAnswer={answerGate}
						onWithdraw={withdrawGate}
					/>
				))}
		</div>
	);
}
