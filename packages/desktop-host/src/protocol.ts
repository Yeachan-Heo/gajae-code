import type { DesktopActivitySnapshot } from "./activity-protocol";
import type { DesktopBtwEvent } from "./btw-protocol";
import type { DesktopGatePresentationEvent } from "./gate-presentation-protocol";
import type { DesktopOperatorEvent } from "./operator-protocol";
import type { DesktopPreferenceOutcome } from "./preferences-protocol";
import type { DesktopToolCall } from "./tool-protocol";

export const PROTOCOL_VERSION = 1;

export const DESKTOP_METHODS = [
	"bootstrap",
	"remote",
	"project.open",
	"project.close",
	"project.reorder",
	"session.reorder",
	"session.create",
	"session.select",
	"session.rename",
	"session.delete",
	"session.star",
	"session.fork",
	"session.revision",
	"session.compact",
	"session.retry",
	"session.export",
	"session.release",
	"session.continue",
	"app.focus",
	"prompt",
	"abort",
	"models.list",
	"model.set",
	"thinking.set",
	"settings.get",
	"settings.set",
	"auth.setKey",
	"auth.providers",
	"auth.keyProviders",
	"auth.login",
	"auth.state",
	"auth.answer",
	"auth.cancel",
	"auth.accounts.list",
	"auth.accounts.remove",
	"auth.import.discover",
	"auth.import.apply",
	"provider.presets.list",
	"provider.preset.add",
	"provider.custom.add",
	"provider.endpoint.get",
	"provider.endpoint.set",
	"question.answer",
	"command.list",
	"command.run",
	"composer.complete",
	"history.get",
	"message.copyText",
	"message.body",
	"activity.get",
	"activity.detail",
	"activity.operate",
	"activity.acknowledge",
	"preferences.get",
	"preferences.apply",
	"gate.present",
	"gate.presented",
	"gate.answer",
	"gate.withdraw",
	"gate.retired",
	"operator.execute",
	"operator.get",
	"operator.abort",
	"operator.fold",
	"btw.open",
	"btw.get",
	"btw.submit",
	"btw.cancel",
	"btw.close",
	"mcp.get",
	"mcp.operate",
	"session.info",
	"session.pullRequest",
	"queue.cancel",
	"delivery.ack",
	"diff.get",
	"tools.list",
	"tools.set",
	"tool.detail",
	"media.upload",
	"goal.operate",
	"shutdown",
] as const;
export type DesktopMethod = (typeof DESKTOP_METHODS)[number];

export interface DesktopRequest {
	id: string;
	method: DesktopMethod;
	params: Record<string, unknown>;
}

export type DesktopMessageBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| { type: "image"; mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }
	| { type: "image-unavailable"; reason: string };

export interface DesktopMessageBodyIdentity {
	/** Conversation whose projection produced this body. */
	sessionId: string;
	/** Redaction generation; a body from another generation must not be shown or reused. */
	secretEpoch: number;
}

export interface DesktopMessageBodyRef extends DesktopMessageBodyIdentity {
	/** Ordered hashes of the already-redacted JSON {text, blocks} slices, bound to the issuing view. */
	chunks: string[];
}

export interface DesktopMessage {
	id: string;
	/** Identity of the projection that produced this row's body, inline or referenced. */
	bodyIdentity?: DesktopMessageBodyIdentity;
	/** Ordered hashes of the already-redacted JSON {text, blocks} slices for large answers. */
	bodyRef?: DesktopMessageBodyRef;
	/** Canonical persisted user-entry identity; display IDs never authorize branching. */
	entryId?: string;
	/** Exact persisted prompt or finished answer; never authorizes copying a bounded preview. */
	copy?: { entryId: string; sessionGeneration: number };
	/** Sibling user prompts sharing this prompt's parent; present only when another revision exists. */
	revision?: DesktopMessageRevision;
	blocks?: DesktopMessageBlock[];
	role: "user" | "assistant" | "tool" | "system";
	text: string;
	toolName?: string;
	/** User execution remains visible but is omitted from model context. */
	excludeFromContext?: boolean;
	cancelled?: boolean;
	isError?: boolean;
	truncated?: boolean;
	/** Call metadata on a `role: "tool"` row; a row without it renders from `toolName` and `text`. */
	tool?: DesktopToolCall;
}

export interface DesktopMessageRevision {
	/** Zero-based position among the answered sibling prompts, oldest first. */
	index: number;
	count: number;
	/** Persisted user-entry IDs accepted by `session.revision`. */
	previous?: string;
	next?: string;
}

export interface DesktopQuestion {
	id: string;
	sessionId: string;
	kind: "select" | "confirm" | "input" | "editor";
	title: string;
	message?: string;
	options?: string[];
	initialValue?: string;
}

export interface DesktopDeliveryReceipt {
	id: string;
	sessionId: string;
	disposition:
		| "pending"
		| "accepted"
		| "queued"
		| "completed"
		| "failed"
		| "removed"
		| "cancelled"
		| "refused"
		| "unknown";
	sdkSubmissionId?: string;
	error?: string;
}

export interface DesktopQueuedInput {
	id: string;
	text: string;
	deliverAs: "steer" | "followUp";
	/** False once the SDK has already admitted the input into the run. */
	cancelable: boolean;
	execution?: "joined-current-run" | "promoted-to-run" | "completed" | "removed";
}
/** Detached JSON wire values; the host mapper checks them against public SDK capabilities. */
export type DesktopThinkingLevel =
	| "inherit"
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max"
	| "persistent";
/**
 * Wire vocabulary for thinking control: the SDK's canonical transports plus the
 * native toggle/always-on modes. Declared here rather than imported from the SDK
 * so the renderer program never pulls the provider graph in; the parity guard in
 * `model-controls.ts` keeps it aligned with `THINKING_CONTROL_MODES`.
 */
export type DesktopThinkingMode =
	| "effort"
	| "budget"
	| "google-level"
	| "anthropic-adaptive"
	| "anthropic-budget-effort"
	| "toggle"
	| "always-on";
export interface DesktopThinkingOption {
	value: DesktopThinkingLevel;
	label: string;
	description?: string;
}
export interface DesktopThinking {
	/** Live effective SDK level, not a guessed default or provider reasoning text. */
	level: DesktopThinkingLevel | null;
	options: DesktopThinkingOption[];
	scope: "session" | "global config" | null;
	available: boolean;
	mode?: DesktopThinkingMode;
	reason?: string;
}
export interface DesktopTodoItem {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned";
	/** The task's notes, oldest first: at most 5, each redacted and cut to 300 characters. */
	notes?: string[];
}
export interface DesktopTodoPhase {
	name: string;
	tasks: DesktopTodoItem[];
}
export interface DesktopGoal {
	objective: string;
	status: "active" | "paused" | "complete" | "dropped";
	/** Present only when the SDK reported a value; never zero-filled by the host. */
	tokensUsed?: number;
	timeUsedSeconds?: number;
}
export interface DesktopSession {
	id: string;
	projectId: string;
	title: string;
	/**
	 * `done` means a turn of this conversation ended while the app was running and the session is
	 * otherwise settled (not busy, waiting on an answer/gate, or failed). Everything else is `idle`,
	 * including a conversation with history from an earlier run: loading, opening, selecting or
	 * renaming a conversation never changes its status, and notices never count as a turn.
	 */
	status: "idle" | "done" | "running" | "waiting" | "error";
	/**
	 * The result of a job a turn waited for is over and has not started its turn yet; Stop discards
	 * it. Status is unchanged: a prompt sent now starts its own turn, as when idle.
	 */
	awaitedResultGeneration?: number;
	/**
	 * The live session's `busyPromptMode` setting: how a prompt sent without `deliverAs` while a
	 * turn runs is delivered (`steer` into the run, or `queue` as a follow-up after it). Omitted
	 * until the session is open. Display only: the Host reads the setting again at admission.
	 */
	busyPromptMode?: "steer" | "queue";
	queued?: DesktopQueuedInput[];
	starred: boolean;
	/** Sidebar rank in epoch milliseconds. Absent for older, not yet discovered rows. */
	lastActivityAt?: number;
	model?: string;
	/** Null until the actual session is opened; display metadata grants no image authority. */
	imageInput: { supported: boolean; blocked: boolean } | null;
	/** Active-model native video/audio input support; absent reads as both unsupported. */
	mediaInput?: { video: boolean; audio: boolean };
	/** True while a canonical SDK operator execution promise remains unsettled. */
	operatorRunning: boolean;
	/** Display sequencing only; never authorizes an SDK control. */
	controlGeneration: number | null;
	/**
	 * Redaction generation for body projections of this session. The Host always sets it;
	 * a client treats a missing value as the initial epoch.
	 */
	secretEpoch?: number;
	/** Identifies this open instance, not the durable conversation or a permission. */
	writerId?: string;
	/** The host can rewind this conversation's tree to edit a prompt or show another revision. */
	promptEditing?: true;
	/** Present on host projections, including unavailable unopened/no-model sessions. */
	thinking?: DesktopThinking;
	/** Live `todo_write` state for the session; omitted when the list is empty. */
	todos?: DesktopTodoPhase[];
	/** Active or retained goal state from the `goal` tool; omitted when there is none. */
	goal?: DesktopGoal;
	messages: DesktopMessage[];
	historyTruncated?: boolean;
	question?: DesktopQuestion;
	/** Last failed prompt turn for this conversation; administrative refusals answer their request instead. */
	error?: string;
	errorOwner?: string;
	/**
	 * Whether the app writes this conversation itself. The Host always sets it; a client treats a
	 * missing value as `connected`.
	 */
	connection?: DesktopSessionConnection;
}

/**
 * A request refused because the app does not write the conversation right now: it is released
 * (`released`), being released (`releasing`), or another gjc process holds it (`held`).
 * `unavailable`: a row an earlier build saved that the shared store cannot place. `placed`: a
 * remove-only `session.delete` for a row the store has placed since, which opens now; nothing was
 * removed. The session's `connection` state already says `held`, `released` and `unavailable`.
 */
export type DesktopConnectionRefusal = "held" | "released" | "releasing" | "unavailable" | "placed";

/** The process that holds a conversation's claim, as that claim names it. */
export interface DesktopSessionHolder {
	/** `app`, `terminal`, `print` (`gjc -p`), `sdk-host`, `acp-host` or `sdk`, possibly with ` (subagent)`. */
	surface: string;
	pid: number;
}

/**
 * Who writes a conversation, whichever surface created it. `connected`: the app holds it, or claims
 * it when it is used. `held`: another gjc process holds its claim, so the app shows it read-only;
 * while it is the selected conversation the Host checks again every few seconds and on window focus.
 * `released`: shown read-only. An explicit `session.release` persists across app restarts until
 * the user reconnects with `session.continue`; selecting the row does not reclaim it. When another
 * holder lets go, the release is process-local and selection can reconnect automatically.
 */
export interface DesktopSessionConnection {
	/**
	 * `unavailable`: a row an earlier build saved without a transcript path that the shared store
	 * cannot place, so nothing can open it; it can only be removed from the list.
	 */
	state: "connected" | "held" | "released" | "unavailable";
	/**
	 * Only with `unavailable`, once a listing has said why: the transcript is kept in the project's
	 * `.gjc` folder, outside the store (`outside`), or was not found (`missing`).
	 */
	reason?: "outside" | "missing";
	/** Only with `held`, when its claim names it: the process that holds the conversation. */
	holder?: DesktopSessionHolder;
	/**
	 * Only with `held`: the holder is a host the SDK broker launched (for a phone, a chat or an
	 * editor), so `session.continue` can close it between turns and continue here.
	 */
	handover?: true;
	/** Only with `released`: the process that held it, when it let go while the app showed it. */
	closedBy?: DesktopSessionHolder;
}

/**
 * `session.release` answer. Without `confirm`, a conversation with a running turn, queued input
 * or background work is left untouched and the answer says what Release would stop. With
 * `confirm: true` the turn and queue are stopped exactly as Stop does, and the background work
 * ends with the session, before its claim is released. `background` (present only when above
 * zero) counts running jobs and live tasks. `awaitedResults` is present while a turn waits for a
 * background job, whether that job still runs or its result has not started its turn: Release
 * discards that result, even beside other background work.
 */
export type DesktopReleaseResult =
	| { released: true; session: DesktopSession }
	| {
			released: false;
			confirm: { running: boolean; queued: number; background?: number; awaitedResults?: true };
	  };

export type DesktopForkResult =
	| { cancelled: true }
	| { cancelled: false; session: DesktopSession; selectedText: string };

export interface DesktopProject {
	id: string;
	name: string;
	path: string;
	/**
	 * A closed workspace is hidden with its conversations but keeps its identity, so reopening
	 * the same directory restores the same project and its sessions. Closing never deletes.
	 */
	closed?: boolean;
}
export interface DesktopModel {
	id: string;
	name: string;
	provider: string;
	contextWindow: number;
	reasoning: boolean;
	/** Concrete levels only: the resolved level already reflects any profile default. */
	thinking: { options: DesktopThinkingOption[]; mode?: DesktopThinkingMode };
}
export interface DesktopCapability {
	id: string;
	label: string;
	available: boolean;
	reason?: string;
}
export interface DesktopSnapshot {
	protocolVersion: number;
	projects: DesktopProject[];
	sessions: DesktopSession[];
	models: DesktopModel[];
	capabilities: DesktopCapability[];
	deliveries: DesktopDeliveryReceipt[];
}
export interface DesktopSetting {
	path: string;
	value: unknown;
	type: string;
	description?: string;
	choices?: string[];
	writable: boolean;
}
export interface DesktopDiff {
	/** Redacted display label; not unique, so rows are addressed by their index in `files`. */
	path: string;
	status: string;
	/** Empty when `withheld`; never carries a truncation marker (see `truncated`). */
	patch: string;
	/** The patch was withheld because the path or content is sensitive or unrepresentable. */
	withheld: boolean;
	/** `patch` holds only the start of the file's changes. */
	truncated: boolean;
}
export interface DesktopDiffResult {
	files: DesktopDiff[];
	/** Changed files left out of `files` by the SDK's file-count or response-size limits. */
	omittedFiles: number;
}
export interface DesktopCompletionItem {
	value: string;
	label: string;
	description?: string;
	/** Exact whole-draft replacement from the public SDK composer observation. */
	text: string;
	/** UTF-16 offset in text. */
	cursor: number;
}
export interface DesktopCompletionResult {
	items: DesktopCompletionItem[];
	reason?: string;
}
export interface DesktopCommand {
	name: string;
	description: string;
	hint?: string;
}
export interface DesktopCommandResult {
	/**
	 * True when a builtin handled the text. False means nothing was executed: see
	 * `prompt` for text forwarded to the model and `refused` for declined text.
	 */
	consumed: boolean;
	/** The host declined to run this text; `output` explains why and nothing happened. */
	refused?: boolean;
	/** Text the command emitted for the operator. */
	output: string;
	/** Residual prompt that the command asked to forward to the model. */
	prompt?: string;
	outputTruncated?: boolean;
}
export interface DesktopHistory {
	sessionId: string;
	/** Total visible messages, independent of the snapshot projection cap. */
	total: number;
	offset: number;
	messages: DesktopMessage[];
	truncated: boolean;
}
/** How the provider list groups a provider (the SDK's provider auth catalog). */
export type DesktopProviderCategory = "subscription" | "api-key" | "cloud" | "local" | "gateway" | "search-tool";
/** One value a provider needs besides a credential, such as its server address. */
export interface DesktopProviderEndpointField {
	id: string;
	label: string;
	required: boolean;
	placeholder?: string;
	/** The environment variable the runtime already reads for this value. */
	envVar?: string;
	kind: "url" | "text";
}
/** The ways a provider can be set up. A method that is absent is not offered. */
export interface DesktopProviderAuthMethods {
	signIn?: {
		kind: "browser" | "device" | "key-page" | "email-code";
		manualCodeFallback?: boolean;
		/** The sign-in finishes only once the code the provider's page shows is pasted here. */
		manualCodeOnly?: true;
	};
	apiKey?: {
		required: boolean;
		/** The key is checked with the provider before it is stored. */
		validates: boolean;
		envVars: string[];
		/** Saving a key replaces this provider's signed-in accounts (here and in the terminal). */
		replacesSignIn?: boolean;
	};
	/** `hint`: advanced settings the form does not take, such as an API version set in the environment. */
	endpoint?: { fields: DesktopProviderEndpointField[]; hint?: string };
	/** Credentials come only from outside the app (a cloud profile, environment variables). */
	external?: { hint: string };
	/** A local server that works without any credential. */
	keyless?: true;
}
/**
 * One provider the app can set up. `canSignIn`/`canStoreKey` stay for older renderers; `methods`
 * is the full description, and a renderer that finds it absent derives it from the two flags.
 */
export interface DesktopAuthProvider {
	id: string;
	/** The catalog's display name ("Amazon Bedrock"), or the id verbatim when there is none. */
	name: string;
	category?: DesktopProviderCategory;
	methods?: DesktopProviderAuthMethods;
	/** Effective authentication now: a stored credential, models.yml or a runtime key. */
	configured: boolean;
	/**
	 * Current presence of a credential in the shared SDK store (shared with the terminal app).
	 * Presence, not history: it never says which flow or key save put the credential there.
	 */
	stored: boolean;
	credentialKinds: ("api_key" | "oauth")[];
	/** `auth.login` is admitted for this provider. */
	canSignIn: boolean;
	/** `auth.setKey` is admitted for this provider. */
	canStoreKey: boolean;
	/** The provider's own page for issuing a key or setting it up: HTTPS, without credentials. */
	docsUrl?: string;
	/**
	 * The provider offers no method: it is listed only because something is stored for it, which
	 * `auth.accounts.list` and `auth.accounts.remove` still reach (a provider gjc no longer signs in to).
	 */
	removalOnly?: true;
}
export interface DesktopCredentialSaveResult {
	provider: string;
	saved: true;
	/** False means credentials are stored but at least one catalog needs a retry. */
	catalogRefreshed: boolean;
}
/**
 * Why a provider request or sign-in failed. Each code has fixed renderer text; provider and
 * exception text never crosses as the reason.
 */
export type DesktopAuthErrorCode =
	| "invalid_key"
	| "network"
	| "timeout"
	| "provider_rejected"
	| "cancelled"
	| "unsafe_url"
	/** This build cannot do it at all; retrying would only repeat the refusal. */
	| "unavailable"
	/** A server's model list could not be read with the address and key given; nothing was saved. */
	| "discovery_failed"
	/** A provider with that id is already set up; adding it again needs `replace`. */
	| "already_exists"
	/** Another change to providers is still being saved. */
	| "busy"
	/** The provider settings file is locked by a process that did not finish; retrying cannot clear it. */
	| "settings_locked"
	/** The provider could not check a key right now (rate limit, server error, an unexpected reply). */
	| "provider_unavailable"
	/** A key would replace signed-in accounts here; they must be removed first. */
	| "signed_in_accounts"
	/** An auth broker holds the account; it is removed on the broker host, not here. */
	| "broker_managed"
	/**
	 * An add with a pasted key while credentials come from an auth broker: the key can't be stored
	 * with the add there. Nothing was written.
	 */
	| "broker_key_unsupported"
	/**
	 * The provider's settings name a key that does not resolve, or list their own models at an
	 * address off this computer with no key. A missing key alone is not refused: a remote vLLM or
	 * SGLang address is saved needing one. Nothing was written.
	 */
	| "credential_required"
	/**
	 * The provider has no single known address yet (Azure before its resource is saved), so a key
	 * cannot be bound to one. Nothing was stored.
	 */
	| "credential_origin_required"
	/**
	 * The change saves the provider at another origin while it has a key for the current one (a stored
	 * or environment key, a runtime key, or a key or header in its settings). Repeating the same request
	 * with `keepStoredKey: true` confirms it; this applies to `provider.endpoint.set`,
	 * `provider.preset.add` and `provider.custom.add`. Nothing was written. Confirmation binds legacy
	 * stored keys to the previous origin; it does not move them to the new one. Runtime, environment
	 * and settings credentials may apply at the new address. A pasted key replaces the saved one.
	 */
	| "credential_rebind_required"
	/** The saved endpoint has a form the app can't change (a URL with a query); models.yml is edited by hand. */
	| "unsupported_endpoint"
	/** Provider setup stopped (the app's setup session closed) before the change finished. */
	| "resource_gone"
	/** The change could not be confirmed; the provider settings may or may not have been written. */
	| "provider_setup_failed"
	| "unknown";
/** One stored credential of a provider. `label` is an email, an organization or `…last4`, never a secret. */
export interface DesktopAuthAccount {
	id: string;
	kind: "api_key" | "oauth";
	label: string;
	/** The credential new requests use now. */
	active: boolean;
	/** False for an account an auth broker holds: it is removed on the broker host, so no Remove is offered. */
	removable: boolean;
}
/** `auth.accounts.remove` deleted the account from the shared store. */
export interface DesktopAccountRemoveResult {
	provider: string;
	accountId: string;
	removed: true;
	catalogRefreshed: boolean;
}
/** A sign-in another tool on this computer already holds, found only on an explicit request. */
export interface DesktopImportCandidate {
	id: string;
	provider: string;
	/**
	 * Where it was found, as `<tool>-<place>` (`claude-code-file`, `claude-code-keychain`,
	 * `codex-file`, `kiro-cli-social`); the renderer names the tool from the prefix.
	 */
	origin: string;
	/** Names the account (email, account id or a redacted token), never a secret. */
	label: string;
	kind?: "api_key" | "oauth";
	/** The credential has expired; importing it is allowed but unlikely to work. */
	expired?: true;
}
export interface DesktopImportResult {
	results: {
		id: string;
		provider: string;
		/**
		 * Import only adds: `skipped-existing` means the provider already has a credential (any key or
		 * sign-in, even one out of use), which is kept unchanged. `invalid`: the found credential could
		 * not be used. `unsupported`: the credential store is an auth broker too old to import safely.
		 */
		outcome: "imported" | "skipped-existing" | "invalid" | "unsupported" | "failed";
	}[];
	catalogRefreshed: boolean;
}
/** A ready-made provider definition the app can add in one step. */
export interface DesktopProviderPreset {
	id: string;
	name: string;
	description: string;
	compatibility: "openai" | "anthropic";
	/** Fixed address, or null when the preset needs one (`requiresBaseUrl`). */
	baseUrl: string | null;
	requiresBaseUrl: boolean;
	/** No key resolves for it yet, so adding it needs one. */
	needsKey: boolean;
	/** A key is stored, not necessarily usable at a different address. A pasted key replaces it. */
	keyStored: boolean;
	/** The provider id the preset adds. */
	provider: string;
	/** Already added: adding it again replaces it (`replace: true`). */
	configured: boolean;
	/** The address it is saved with now, for a preset that takes one; null when it has none. */
	configuredBaseUrl: string | null;
}
/** `provider.preset.add` parameters. */
export interface DesktopPresetAddInput {
	presetId: string;
	apiKey?: string;
	/** Only, and then required, for a preset with `requiresBaseUrl`. */
	baseUrl?: string;
	replace?: boolean;
	/** The user confirmed the add at another address than the one the provider has a key for. */
	keepStoredKey?: boolean;
}
export interface DesktopCustomProviderInput {
	/** `^[a-z0-9][a-z0-9._-]{0,63}$`, not a built-in provider id. */
	id: string;
	compatibility: "openai" | "anthropic";
	/**
	 * The API the server speaks. OpenAI-compatible: `openai-responses` (the default) or
	 * `openai-completions` for servers with only Chat Completions; Anthropic-compatible:
	 * `anthropic-messages` only.
	 */
	api?: "openai-responses" | "openai-completions" | "anthropic-messages";
	baseUrl: string;
	apiKey: string;
	/** Required unless `discover` asks an OpenAI-compatible server for them. */
	models?: string[];
	/** Ask an OpenAI-compatible server for its models with the key before saving. */
	discover?: boolean;
	/** Replace a custom provider with the same id. */
	replace?: boolean;
	/** The user confirmed the add at another address than the one the provider has a key for. */
	keepStoredKey?: boolean;
}
/** `provider.endpoint.set` parameters. */
export interface DesktopEndpointSetInput {
	provider: string;
	values: Record<string, string>;
	/** The user confirmed the change to another origin than the one the provider has a key for. */
	keepStoredKey?: boolean;
}
/**
 * Why a saved provider's models could not be listed; the save itself stands. `unreachable`: its
 * address did not answer; `unauthenticated`: it refused the key; `empty`: it lists no models;
 * `stale`: the fetch failed and an earlier list is shown; `config_error`: the saved settings don't load;
 * `key_required`: nothing was requested, because the address takes a key and none is in effect for it.
 */
export type DesktopCatalogStatus =
	| "unreachable"
	| "unauthenticated"
	| "empty"
	| "stale"
	| "config_error"
	| "key_required";
export interface DesktopProviderSetupResult {
	provider: string;
	/**
	 * False when the provider's models could not be listed (with `catalogStatus`), or when the
	 * app's own model lists could not refresh afterwards (without it).
	 */
	catalogRefreshed: boolean;
	catalogStatus?: DesktopCatalogStatus;
	/**
	 * Adds only: where the provider's key resolves now. `unverified` means the source could not
	 * be confirmed; `unavailable` means no retained key can serve the saved address.
	 */
	credential?: "stored" | "environment" | "unverified" | "unavailable";
	/** An endpoint save the environment still overrides (Azure's AZURE_OPENAI_* variables). */
	shadowedBy?: "env";
}
/** A provider's current endpoint values and where each one comes from. */
export interface DesktopProviderEndpoint {
	provider: string;
	/** The catalog's fields for the provider; the renderer uses the provider row's own. */
	fields?: DesktopProviderEndpointField[];
	values: Record<string, string>;
	source: Record<string, "models.yml" | "env" | "default">;
	/** A local server set up to send no key (a stored key is not used until the address is saved again). */
	keyless?: boolean;
}
export interface DesktopAuthState {
	id: string;
	provider: string;
	status: "authorizing" | "waiting" | "complete" | "cancelled" | "error";
	url?: string;
	/** The provider's own instructions (redacted, bounded), or `Verification code: <code>` beside a device code. */
	instructions?: string;
	/** One-time device code to enter on the provider's page. */
	verificationCode?: string;
	/**
	 * A provider risk notice the user must accept before the flow continues. Present only while
	 * the flow is `waiting` on that acknowledgement, never alongside `prompt`. Confirm with
	 * `auth.answer {promptId: warning.id, value: "confirm"}`; decline with `auth.cancel`.
	 */
	warning?: { id: string; message: string };
	prompt?: {
		id: string;
		message: string;
		placeholder?: string;
		allowEmpty?: boolean;
		/** What the answer is; absent reads as `secret`, so an unknown answer is never shown. */
		kind?: "secret" | "text" | "email" | "url" | "code";
		/**
		 * An optional manual-code answer beside a browser sign-in: the browser normally returns on
		 * its own, and this is the way in when it cannot.
		 */
		fallback?: true;
	};
	/** The provider's latest progress line, redacted and bounded. */
	progress?: string;
	error?: string;
	/** Present on an `error` state; the renderer shows its fixed text instead of `error`. */
	errorCode?: DesktopAuthErrorCode;
	/**
	 * Present only as `false`, on an `error` state whose credentials were saved but whose model
	 * catalog refresh failed (mirrors `DesktopCredentialSaveResult.catalogRefreshed`). Every other
	 * error, including a re-sign-in that fails while older credentials remain stored, omits it.
	 */
	catalogRefreshed?: false;
}
export interface DesktopActivityUpdate {
	sessionId: string;
	/** Monotonic within the host's live catalog binding, not an SDK atomicity receipt. */
	revision: number;
	activity: DesktopActivitySnapshot;
}
/** Ephemeral proof of one successful actual run; never part of a snapshot or receipt. */
export interface DesktopTaskCompletion {
	id: string;
	sessionId: string;
}

export interface RemoteStatus {
	/** Other destinations, not recursively expanded. The top level is the inspected profile. */
	peers?: RemoteStatus[];
	target: string;
	generation: string;
	status: "offline" | "connecting" | "connected" | "error";
	version?: string;
	home?: string;
	error?: string;
	aliases: string[];
	autoReconnect: boolean;
	unknown: Array<{ id: string; method: string }>;
}

export type DesktopFrame =
	| { type: "remote-status"; state: RemoteStatus }
	| { type: "remote-frame"; target: string; generation: string; frame: DesktopFrame }
	| { type: "response"; id: string; ok: true; result: unknown }
	| {
			type: "response";
			id: string;
			ok: false;
			error: string;
			deliveryDisposition?: "refused" | "failed" | "unknown";
			preferenceOutcome?: DesktopPreferenceOutcome;
			/** Set when the request was refused only because of who writes the conversation. */
			connectionRefusal?: DesktopConnectionRefusal;
			/** Set by provider requests: the reason as a code with fixed renderer text. */
			errorCode?: DesktopAuthErrorCode;
	  }
	| { type: "snapshot"; snapshot: DesktopSnapshot }
	| { type: "session"; session: DesktopSession }
	| { type: "delivery"; receipt: DesktopDeliveryReceipt }
	| ({ type: "task-completed" } & DesktopTaskCompletion)
	| { type: "auth"; auth: DesktopAuthState }
	| { type: "activity"; update: DesktopActivityUpdate }
	| { type: "gate"; sessionId: string; event: DesktopGatePresentationEvent }
	| { type: "operator"; sessionId: string; event: DesktopOperatorEvent }
	| { type: "btw"; sessionId: string; sessionGeneration: number; event: DesktopBtwEvent }
	| { type: "fatal"; error: string };

export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export function parseRequest(line: string): DesktopRequest {
	if (new TextEncoder().encode(line).byteLength > MAX_FRAME_BYTES) throw new Error("Request exceeds frame limit");
	const value: unknown = JSON.parse(line);
	if (!value || typeof value !== "object") throw new Error("Invalid request");
	const request = value as Record<string, unknown>;
	if (
		typeof request.id !== "string" ||
		!request.id.length ||
		request.id.length > 128 ||
		typeof request.method !== "string" ||
		!DESKTOP_METHODS.includes(request.method as DesktopMethod) ||
		!request.params ||
		typeof request.params !== "object" ||
		Array.isArray(request.params)
	)
		throw new Error("Invalid request envelope");
	return request as unknown as DesktopRequest;
}
