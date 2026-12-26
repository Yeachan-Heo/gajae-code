import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import {
	type Keybinding,
	type KeybindingDefinitions,
	type KeybindingsConfig,
	type KeyId,
	parseKeyId,
	setKeybindings,
	TUI_KEYBINDINGS,
	KeybindingsManager as TuiKeybindingsManager,
} from "@gajae-code/tui";
import { getAgentDir, isEnoent, logger } from "@gajae-code/utils";

/**
 * Application-level keybindings (coding agent specific).
 * Values are always `true` — used for declaration merging.
 */
interface AppKeybindings {
	"app.interrupt": true;
	"app.clear": true;
	"app.exit": true;
	"app.suspend": true;
	"app.thinking.cycle": true;
	"app.thinking.toggle": true;
	"app.commandPalette.open": true;
	"app.model.cycleForward": true;
	"app.model.cycleBackward": true;
	"app.model.select": true;
	"app.model.selectTemporary": true;
	"app.tools.expand": true;
	"app.tool.backgroundFold": true;
	"app.editor.external": true;
	"app.message.followUp": true;
	"app.message.queue": true;
	"app.message.dequeue": true;
	"app.clipboard.pasteImage": true;
	"app.clipboard.pasteText": true;
	"app.clipboard.copyLine": true;
	"app.clipboard.copyPrompt": true;
	"app.clipboard.copyOAuthUrl": true;
	"app.session.new": true;
	"app.session.tree": true;
	"app.session.fork": true;
	"app.session.resume": true;
	"app.session.observe": true;
	"app.session.dashboard": true;
	"app.session.togglePath": true;
	"app.session.toggleSort": true;
	"app.session.rename": true;
	"app.session.delete": true;
	"app.session.deleteNoninvasive": true;
	"app.tree.foldOrUp": true;
	"app.tree.unfoldOrDown": true;
	"app.plan.toggle": true;
	"app.history.search": true;
	"app.stt.toggle": true;
	"app.hub.irc.open": true;
	"app.transcript.browse": true;
	"app.transcript.prevTurn": true;
	"app.transcript.nextTurn": true;
	"app.mode.cycle": true;
	"app.tasks.toggle": true;
	"app.todo.toggle": true;
	"app.queue.togglePane": true;
	"app.message.sendNow": true;
}

export type AppKeybinding = keyof AppKeybindings;

declare module "@gajae-code/tui" {
	interface Keybindings extends AppKeybindings {}
}

export function defaultMessageQueueKeysForPlatform(platform: NodeJS.Platform = process.platform): KeyId {
	return platform === "win32" || platform === "darwin" ? "alt+q" : "alt+enter";
}

export function defaultClipboardPasteImageKeysForPlatform(platform: NodeJS.Platform = process.platform): KeyId[] {
	if (platform === "darwin") return ["ctrl+v", "super+v"];
	if (platform === "win32") return ["ctrl+v", "alt+v"];
	return ["ctrl+v"];
}

export function defaultForegroundFoldKeysForPlatform(platform: NodeJS.Platform = process.platform): KeyId[] {
	return platform === "darwin" ? ["alt+shift+b", "super+b"] : ["alt+shift+b"];
}

/**
 * All keybindings definitions: TUI + app-specific.
 */
export const KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"app.interrupt": {
		defaultKeys: "escape",
		description: "Interrupt current operation",
	},
	"app.clear": {
		defaultKeys: "ctrl+c",
		description: "Clear screen or cancel",
	},
	"app.exit": {
		defaultKeys: "ctrl+d",
		description: "Exit application",
	},
	"app.suspend": {
		defaultKeys: "ctrl+z",
		description: "Suspend application",
	},
	"app.thinking.cycle": {
		defaultKeys: "shift+tab",
		description: "Cycle thinking level",
	},
	"app.thinking.toggle": {
		defaultKeys: "ctrl+t",
		description: "Toggle thinking mode",
	},
	"app.commandPalette.open": {
		defaultKeys: "ctrl+p",
		description: "Open command palette",
	},
	"app.model.cycleForward": {
		defaultKeys: "alt+n",
		description: "Cycle to next model",
	},
	"app.model.cycleBackward": {
		defaultKeys: "alt+shift+n",
		description: "Cycle to previous model",
	},
	"app.model.select": {
		defaultKeys: "ctrl+l",
		description: "Select model",
	},
	"app.model.selectTemporary": {
		defaultKeys: "alt+p",
		description: "Select temporary model for current session",
	},
	"app.tools.expand": {
		defaultKeys: "ctrl+o",
		description: "Expand tools",
	},
	"app.tool.backgroundFold": {
		defaultKeys: defaultForegroundFoldKeysForPlatform(),
		description: "Fold supported foreground tool into a background job",
	},
	"app.editor.external": {
		defaultKeys: "ctrl+g",
		description: "Open external editor",
	},
	"app.message.followUp": {
		defaultKeys: [],
		description: "Send follow-up message (no default; Ctrl+Enter submits)",
	},
	"app.message.queue": {
		defaultKeys: defaultMessageQueueKeysForPlatform(),
		description: "Queue message for next turn",
	},
	"app.message.dequeue": {
		defaultKeys: ["alt+up", "alt+down"],
		description: "Select queued message to edit",
	},
	"app.clipboard.pasteImage": {
		defaultKeys: defaultClipboardPasteImageKeysForPlatform(),
		description: "Paste image or text from clipboard",
	},
	"app.clipboard.pasteText": {
		defaultKeys: [],
		description:
			"Paste text from configured clipboard transport (command palette only; no default key to avoid colliding with image paste)",
	},
	"app.clipboard.copyLine": {
		defaultKeys: "alt+shift+l",
		description: "Copy current line",
	},
	"app.clipboard.copyPrompt": {
		defaultKeys: "alt+shift+c",
		description: "Copy prompt",
	},
	"app.clipboard.copyOAuthUrl": {
		defaultKeys: "alt+shift+u",
		description: "Copy OAuth URL",
	},
	"app.session.new": {
		defaultKeys: "ctrl+n",
		description: "Start a new session",
	},
	"app.session.tree": {
		defaultKeys: "alt+shift+s",
		description: "Show session tree",
	},
	"app.session.fork": {
		defaultKeys: "alt+shift+f",
		description: "Branch from message",
	},
	"app.session.resume": {
		defaultKeys: "alt+shift+r",
		description: "Resume session",
	},
	"app.session.observe": {
		defaultKeys: "ctrl+s",
		description: "Open Agent Hub: Sessions",
	},
	"app.session.dashboard": {
		defaultKeys: [],
		description: "Show all persisted sessions dashboard",
	},

	"app.session.togglePath": {
		defaultKeys: "ctrl+p",
		description: "Toggle session path display",
	},
	"app.session.toggleSort": {
		defaultKeys: "ctrl+s",
		description: "Toggle session sort order",
	},
	"app.session.rename": {
		defaultKeys: "ctrl+r",
		description: "Rename session",
	},
	"app.session.delete": {
		defaultKeys: "ctrl+d",
		description: "Delete current session transcript/artifacts",
	},
	"app.session.deleteNoninvasive": {
		defaultKeys: "ctrl+backspace",
		description: "Delete selected session transcript/artifacts (non-invasive)",
	},
	"app.tree.foldOrUp": {
		defaultKeys: ["ctrl+left", "alt+left"],
		description: "Fold or move up",
	},
	"app.tree.unfoldOrDown": {
		defaultKeys: ["ctrl+right", "alt+right"],
		description: "Unfold or move down",
	},
	"app.plan.toggle": {
		defaultKeys: "alt+shift+p",
		description: "Toggle plan mode",
	},
	"app.history.search": {
		defaultKeys: "ctrl+r",
		description: "Search history",
	},
	"app.stt.toggle": {
		defaultKeys: "alt+h",
		description: "Toggle speech-to-text",
	},
	"app.hub.irc.open": {
		defaultKeys: "alt+i",
		description: "Open Agent Hub: IRC",
	},
	"app.transcript.browse": {
		defaultKeys: [],
		description: "Browse the transcript",
	},
	"app.transcript.prevTurn": {
		defaultKeys: [],
		description: "Jump to previous user turn",
	},
	"app.transcript.nextTurn": {
		defaultKeys: [],
		description: "Jump to next user turn",
	},
	"app.mode.cycle": {
		defaultKeys: [],
		description: "Cycle interaction mode",
	},
	"app.tasks.toggle": {
		defaultKeys: "alt+t",
		description: "Open Agent Hub: Jobs",
	},
	"app.todo.toggle": {
		defaultKeys: "alt+shift+t",
		description: "Toggle todo list expansion",
	},
	"app.queue.togglePane": {
		defaultKeys: [],
		description: "Toggle message queue pane",
	},
	"app.message.sendNow": {
		defaultKeys: [],
		description: "Send message immediately",
	},
} as const satisfies KeybindingDefinitions;

/**
 * Migration map from old keybinding names to new namespaced IDs.
 */
const REMOVED_KEYBINDING_ID_MIGRATIONS = {
	"app.jobs.open": "app.tasks.toggle",
	"app.irc.sidebar.toggle": "app.hub.irc.open",
} as const satisfies Record<string, Keybinding>;

const KEYBINDING_NAME_MIGRATIONS = {
	// App-specific (old names)
	interrupt: "app.interrupt",
	clear: "app.clear",
	exit: "app.exit",
	suspend: "app.suspend",
	cycleThinkingLevel: "app.thinking.cycle",
	cycleModelForward: "app.model.cycleForward",
	cycleModelBackward: "app.model.cycleBackward",
	selectModel: "app.model.select",
	selectModelTemporary: "app.model.selectTemporary",
	togglePlanMode: "app.plan.toggle",
	historySearch: "app.history.search",
	expandTools: "app.tools.expand",
	toggleThinking: "app.thinking.toggle",
	externalEditor: "app.editor.external",
	followUp: "app.message.followUp",
	queue: "app.message.queue",
	dequeue: "app.message.dequeue",
	pasteImage: "app.clipboard.pasteImage",
	pasteText: "app.clipboard.pasteText",
	copyLine: "app.clipboard.copyLine",
	copyPrompt: "app.clipboard.copyPrompt",
	newSession: "app.session.new",
	tree: "app.session.tree",
	fork: "app.session.fork",
	resume: "app.session.resume",
	observeSessions: "app.session.observe",
	toggleSTT: "app.stt.toggle",
	// TUI editor (old names for backward compatibility)
	cursorUp: "tui.editor.cursorUp",
	cursorDown: "tui.editor.cursorDown",
	cursorLeft: "tui.editor.cursorLeft",
	cursorRight: "tui.editor.cursorRight",
	cursorWordLeft: "tui.editor.cursorWordLeft",
	cursorWordRight: "tui.editor.cursorWordRight",
	cursorLineStart: "tui.editor.cursorLineStart",
	cursorLineEnd: "tui.editor.cursorLineEnd",
	jumpForward: "tui.editor.jumpForward",
	jumpBackward: "tui.editor.jumpBackward",
	pageUp: "tui.editor.pageUp",
	pageDown: "tui.editor.pageDown",
	deleteCharBackward: "tui.editor.deleteCharBackward",
	deleteCharForward: "tui.editor.deleteCharForward",
	deleteWordBackward: "tui.editor.deleteWordBackward",
	deleteWordForward: "tui.editor.deleteWordForward",
	deleteToLineStart: "tui.editor.deleteToLineStart",
	deleteToLineEnd: "tui.editor.deleteToLineEnd",
	yank: "tui.editor.yank",
	yankPop: "tui.editor.yankPop",
	undo: "tui.editor.undo",
	// TUI input (old names for backward compatibility)
	newLine: "tui.input.newLine",
	submit: "tui.input.submit",
	tab: "tui.input.tab",
	// TUI select (old names for backward compatibility)
	selectUp: "tui.select.up",
	selectDown: "tui.select.down",
	selectPageUp: "tui.select.pageUp",
	selectPageDown: "tui.select.pageDown",
	selectConfirm: "tui.select.confirm",
	selectCancel: "tui.select.cancel",
	// Upstream additional migrations
	toggleSessionNamedFilter: "app.session.togglePath",
} as const satisfies Record<string, Keybinding>;

/**
 * Check if a key is a legacy keybinding name.
 */
function isLegacyKeybindingName(key: string): key is keyof typeof KEYBINDING_NAME_MIGRATIONS {
	return key in KEYBINDING_NAME_MIGRATIONS;
}

function isRemovedKeybindingId(key: string): key is keyof typeof REMOVED_KEYBINDING_ID_MIGRATIONS {
	return key in REMOVED_KEYBINDING_ID_MIGRATIONS;
}

function toKeybindingsConfig(value: unknown): KeybindingsConfig {
	if (typeof value !== "object" || value === null) {
		return {};
	}

	const config: KeybindingsConfig = {};
	for (const [key, val] of Object.entries(value)) {
		if (!(key in KEYBINDINGS) && !isLegacyKeybindingName(key) && !isRemovedKeybindingId(key)) {
			logger.info("Ignoring unknown keybinding entry", { key });
			continue;
		}
		if (val === undefined) {
			config[key] = undefined;
			continue;
		}

		const keys = typeof val === "string" ? [val] : Array.isArray(val) ? val : undefined;
		if (!keys?.every(keyValue => typeof keyValue === "string")) {
			logger.info("Ignoring malformed keybinding entry", { key });
			continue;
		}

		const normalizedKeys: KeyId[] = [];
		for (const keyValue of keys) {
			const parsedKey = parseKeyId(keyValue);
			if (!parsedKey) {
				logger.info("Ignoring invalid keybinding entry", { key, category: "invalid-keybinding" });
				normalizedKeys.length = 0;
				break;
			}
			normalizedKeys.push(parsedKey.keyId);
		}
		if (normalizedKeys.length !== keys.length) continue;
		config[key] = typeof val === "string" ? normalizedKeys[0] : normalizedKeys;
	}
	return config;
}

/**
 * Migrate old keybinding names to new namespaced IDs.
 * Returns both the migrated config and a flag indicating if migration occurred.
 */
function migrateKeybindingNames(rawConfig: unknown): {
	config: KeybindingsConfig;
	migrated: boolean;
} {
	const config = toKeybindingsConfig(rawConfig);
	const aliases: KeybindingsConfig = {};
	const direct: KeybindingsConfig = {};
	let didMigrate = false;

	for (const [key, value] of Object.entries(config)) {
		if (isLegacyKeybindingName(key)) {
			aliases[KEYBINDING_NAME_MIGRATIONS[key]] = value;
			didMigrate = true;
		} else if (isRemovedKeybindingId(key)) {
			aliases[REMOVED_KEYBINDING_ID_MIGRATIONS[key]] = value;
			didMigrate = true;
		} else {
			// Explicit current IDs always win over migrated aliases.
			direct[key] = value;
		}
	}

	return { config: { ...aliases, ...direct }, migrated: didMigrate };
}

/**
 * Order keybindings config to match KEYBINDINGS key order.
 */
function orderKeybindingsConfig(config: KeybindingsConfig): KeybindingsConfig {
	const ordered: KeybindingsConfig = {};
	for (const key of Object.keys(KEYBINDINGS)) {
		const value = config[key];
		if (value !== undefined) {
			ordered[key] = value;
		}
	}
	// Add any remaining keys that aren't in KEYBINDINGS
	for (const key of Object.keys(config)) {
		if (!(key in ordered)) {
			ordered[key] = config[key];
		}
	}
	return ordered;
}

/**
 * Load raw config from a file synchronously.
 * Returns parsed JSON or null if file doesn't exist or is invalid.
 */
function loadRawConfig(filePath: string): unknown {
	try {
		if (!existsSync(filePath)) {
			return null;
		}
		const content = readFileSync(filePath, "utf-8");
		return JSON.parse(content);
	} catch (error) {
		if (isEnoent(error)) {
			return null;
		}
		logger.warn("Failed to parse keybindings config", { path: filePath, error: String(error) });
		return null;
	}
}

const KEYBINDINGS_MARKER_MODE = 0o600;

type KeybindingsLeaf = "absent" | "file" | "symlink" | "other";

function keybindingsLeaf(filePath: string): KeybindingsLeaf {
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink()) return "symlink";
		if (stat.isFile()) return "file";
		return "other";
	} catch (error) {
		if (isEnoent(error)) return "absent";
		throw error;
	}
}

function writeAllSync(fd: number, content: string | Buffer): void {
	const buffer = typeof content === "string" ? Buffer.from(content) : content;
	let offset = 0;
	while (offset < buffer.length) {
		const wrote = writeSync(fd, buffer, offset, buffer.length - offset);
		if (wrote <= 0) throw new Error("keybindings migration write was incomplete");
		offset += wrote;
	}
}

/** Create a new file. O_NOFOLLOW refuses a final symlink. A set mode is fchmod'd. */
function writeExclusiveNoFollow(filePath: string, content: string | Buffer, mode: number | undefined): void {
	const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, mode ?? 0o666);
	try {
		writeAllSync(fd, content);
		if (mode !== undefined && process.platform !== "win32") fchmodSync(fd, mode);
	} finally {
		closeSync(fd);
	}
}

/** Copy bytes to the backup. A final symlink at either path is not opened for write. */
function copyKeybindingsBackup(
	source: string,
	dest: string,
	sourceKind: KeybindingsLeaf,
	destKind: KeybindingsLeaf,
): void {
	const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
	// A symlinked config is still backed up from its target. The backup path itself stays no-follow.
	const sourceFlags = constants.O_RDONLY | (sourceKind === "file" ? noFollow : 0);
	const srcFd = openSync(source, sourceFlags);
	try {
		const stat = fstatSync(srcFd);
		if (!stat.isFile()) throw new Error("keybindings migration target is not a regular file");
		const bytes = readFileSync(srcFd);
		const mode = stat.mode & 0o777;
		if (destKind === "absent") {
			writeExclusiveNoFollow(dest, bytes, mode);
			return;
		}
		const fd = openSync(dest, constants.O_WRONLY | noFollow);
		try {
			const destStat = fstatSync(fd);
			if (!destStat.isFile()) throw new Error("keybindings migration target is not a regular file");
			if (destStat.dev === stat.dev && destStat.ino === stat.ino) return;
			ftruncateSync(fd, 0);
			writeAllSync(fd, bytes);
			if (process.platform !== "win32") fchmodSync(fd, mode);
		} finally {
			closeSync(fd);
		}
	} finally {
		closeSync(srcFd);
	}
}

function migrationMarkerState(markerPath: string): { present: boolean; kind: KeybindingsLeaf } {
	const kind = keybindingsLeaf(markerPath);
	// A symlink is not a completed marker. existsSync only preserves the historical
	// skip when that link already names a real target. The write path never opens it.
	const present = kind === "file" || kind === "other" || (kind === "symlink" && existsSync(markerPath));
	return { present, kind };
}

function writeMigratedKeybindings(
	filePath: string,
	markerPath: string,
	markerKind: KeybindingsLeaf,
	body: string,
): void {
	const tempPath = `${filePath}.${process.pid}.tmp`;
	const bakPath = `${filePath}.bak`;
	const bakKind = keybindingsLeaf(bakPath);
	const tempKind = keybindingsLeaf(tempPath);
	const sourceKind = keybindingsLeaf(filePath);
	if (
		bakKind === "symlink" ||
		bakKind === "other" ||
		tempKind === "symlink" ||
		tempKind === "other" ||
		(sourceKind !== "file" && sourceKind !== "symlink")
	) {
		throw new Error("keybindings migration target is not a regular file");
	}
	if (tempKind === "file") unlinkSync(tempPath);
	if (keybindingsLeaf(filePath) !== sourceKind) {
		throw new Error("keybindings migration target is not a regular file");
	}
	const mode = sourceKind === "file" ? lstatSync(filePath).mode & 0o777 : undefined;
	try {
		copyKeybindingsBackup(filePath, bakPath, sourceKind, bakKind);
		writeExclusiveNoFollow(tempPath, body, mode);
		const current = lstatSync(filePath);
		if (sourceKind === "file" && (current.isSymbolicLink() || !current.isFile())) {
			throw new Error("keybindings migration target is not a regular file");
		}
		renameSync(tempPath, filePath);
		if (markerKind === "absent") writeExclusiveNoFollow(markerPath, "v1\n", KEYBINDINGS_MARKER_MODE);
	} catch (error) {
		if (keybindingsLeaf(tempPath) === "file") {
			try {
				unlinkSync(tempPath);
			} catch {
				// Best-effort removal of the unreplaced temp file.
			}
		}
		throw error;
	}
}

/** Migrate legacy keybindings once, preserving the original file as .bak. */
function loadKeybindingsConfig(filePath: string, writeBack: boolean): KeybindingsConfig {
	const rawConfig = loadRawConfig(filePath);
	if (rawConfig === null) return {};
	const markerPath = `${filePath}.migration-v1`;
	let markerKind: KeybindingsLeaf = "absent";
	let markerPresent = false;
	try {
		const marker = migrationMarkerState(markerPath);
		markerKind = marker.kind;
		markerPresent = marker.present;
	} catch (error) {
		logger.warn("Failed to read keybindings migration marker", { path: markerPath, error: String(error) });
		// Keep migrated bindings working in memory even when marker lookup fails.
		return migrateKeybindingNames(rawConfig).config;
	}
	const { config: migratedConfig, migrated: didMigrate } = migrateKeybindingNames(rawConfig);
	const migrated = didMigrate && !markerPresent;
	if (writeBack && migrated) {
		const ordered = orderKeybindingsConfig(migratedConfig);
		try {
			writeMigratedKeybindings(filePath, markerPath, markerKind, `${JSON.stringify(ordered, null, 2)}\n`);
			logger.debug("Migrated keybindings config", { path: filePath });
		} catch (error) {
			logger.warn("Failed to write migrated keybindings config", { path: filePath, error: String(error) });
		}
	}
	return migratedConfig;
}

function migrateKeybindingsConfigFile(agentDir: string): void {
	const configPath = path.join(agentDir, "keybindings.json");
	loadKeybindingsConfig(configPath, true);
}

/**
 * Manages all keybindings (app + TUI).
 * Extends the TUI KeybindingsManager with app-specific functionality.
 */
export class KeybindingsManager extends TuiKeybindingsManager {
	#configPath: string | undefined;
	#displayContext: KeyDisplayContext = runtimeKeyDisplayContext;

	constructor(userBindings: KeybindingsConfig = {}, configPath?: string) {
		super(KEYBINDINGS, toKeybindingsConfig(userBindings));
		this.#configPath = configPath;
	}
	/**
	 * Replace user bindings only after canonical grammar validation.
	 */
	override setUserBindings(userBindings: KeybindingsConfig): void {
		super.setUserBindings(toKeybindingsConfig(userBindings));
	}

	/**
	 * Create from config file at agentDir/keybindings.json.
	 */
	static create(agentDir: string = getAgentDir()): KeybindingsManager {
		const configPath = path.join(agentDir, "keybindings.json");
		const userBindings = KeybindingsManager.#loadFromFile(configPath);
		const manager = new KeybindingsManager(userBindings, configPath);
		// Set globally so getKeybindings() returns this manager
		setKeybindings(manager);
		return manager;
	}

	/**
	 * Create an in-memory keybindings manager without file persistence.
	 */
	static inMemory(userBindings: KeybindingsConfig = {}): KeybindingsManager {
		return new KeybindingsManager(userBindings);
	}
	/**
	 * Set the default display context used by composed surfaces that do not
	 * supply an explicit context.
	 */
	setDisplayContext(context: KeyDisplayContext): void {
		this.#displayContext = context;
	}

	/**
	 * Reload keybindings from the config file.
	 */
	reload(): void {
		if (!this.#configPath) return;
		this.setUserBindings(KeybindingsManager.#loadFromFile(this.#configPath));
	}

	/**
	 * Get the effective resolved bindings (defaults + user overrides).
	 */
	getEffectiveConfig(): KeybindingsConfig {
		return this.getResolvedBindings();
	}

	/**
	 * Get display string for a keybinding (e.g., "ctrl+c/escape").
	 */
	getDisplayString(keybinding: Keybinding, context: KeyDisplayContext = this.#displayContext): string {
		const keys = this.getKeys(keybinding);
		return formatKeyHints(keys, context);
	}
	/**
	 * Get an accessibility-oriented display string for help surfaces.
	 * Darwin chords include both the concise glyphs and expanded key names.
	 */
	getAccessibleDisplayString(keybinding: Keybinding, context: KeyDisplayContext = this.#displayContext): string {
		const keys = this.getKeys(keybinding);
		return formatAccessibleKeyHints(keys, context);
	}
	/**
	 * Format a fixed key chord using this manager's display context.
	 */
	formatKeyHint(key: string): string {
		return formatKeyHint(key, this.#displayContext);
	}
	/**
	 * Format a fixed key chord for accessibility-oriented help surfaces.
	 */
	formatAccessibleKeyHint(key: string): string {
		return formatAccessibleKeyHint(key, this.#displayContext);
	}

	/**
	 * Load user bindings from a file, migrating old names if needed.
	 */
	static #loadFromFile(filePath: string): KeybindingsConfig {
		return loadKeybindingsConfig(filePath, true);
	}
}

/**
 * Key hint formatting utilities for UI labels.
 */
export interface KeyDisplayContext {
	platform: NodeJS.Platform;
}

const runtimeKeyDisplayContext: KeyDisplayContext = { platform: process.platform };

const TEXTUAL_MODIFIER_LABELS: Record<string, string> = {
	ctrl: "Ctrl",
	alt: "Alt",
	shift: "Shift",
	super: "Super",
};

const TEXTUAL_KEY_LABELS: Record<string, string> = {
	esc: "Esc",
	escape: "Esc",
	enter: "Enter",
	return: "Enter",
	space: "Space",
	tab: "Tab",
	backspace: "Backspace",
	delete: "Delete",
	insert: "Insert",
	clear: "Clear",
	home: "Home",
	end: "End",
	pageUp: "PgUp",
	pageDown: "PgDn",
	up: "Up",
	down: "Down",
	left: "Left",
	right: "Right",
};

const DARWIN_MODIFIER_LABELS: Record<string, string> = {
	ctrl: "⌃",
	alt: "⌥",
	shift: "⇧",
	super: "⌘",
};

const DARWIN_KEY_LABELS: Record<string, string> = {
	...TEXTUAL_KEY_LABELS,
	esc: "⎋",
	escape: "⎋",
	enter: "↩",
	return: "↩",
	tab: "⇥",
	backspace: "⌫",
	delete: "⌦",
	up: "↑",
	down: "↓",
	left: "←",
	right: "→",
};
const DARWIN_ACCESSIBLE_MODIFIER_LABELS: Record<string, string> = {
	ctrl: "Control",
	alt: "Option",
	shift: "Shift",
	super: "Command",
};

const DARWIN_ACCESSIBLE_KEY_LABELS: Record<string, string> = {
	...TEXTUAL_KEY_LABELS,
	esc: "Escape",
	escape: "Escape",
	pageUp: "Page Up",
	pageDown: "Page Down",
};

const DISPLAY_MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;
const INVALID_KEYBINDING_DISPLAY = "Invalid keybinding";

function formatBaseKey(baseKey: string, labels: Record<string, string>): string {
	const label = labels[baseKey];
	if (label) return label;
	if (baseKey.length === 1) return baseKey.toUpperCase();
	return `${baseKey.charAt(0).toUpperCase()}${baseKey.slice(1)}`;
}

export function formatKeyHint(key: string, context: KeyDisplayContext = runtimeKeyDisplayContext): string {
	const parsed = parseKeyId(key);
	if (!parsed) return INVALID_KEYBINDING_DISPLAY;

	const darwin = context.platform === "darwin";
	const modifierLabels = darwin ? DARWIN_MODIFIER_LABELS : TEXTUAL_MODIFIER_LABELS;
	const baseLabels = darwin ? DARWIN_KEY_LABELS : TEXTUAL_KEY_LABELS;
	const modifiers = DISPLAY_MODIFIER_ORDER.filter(modifier => parsed.modifiers.includes(modifier)).map(
		modifier => modifierLabels[modifier],
	);
	const parts = [...modifiers, formatBaseKey(parsed.baseKey, baseLabels)];
	return parts.join(darwin ? "" : "+");
}

export function formatAccessibleKeyHint(key: string, context: KeyDisplayContext = runtimeKeyDisplayContext): string {
	const concise = formatKeyHint(key, context);
	if (context.platform !== "darwin" || concise === INVALID_KEYBINDING_DISPLAY) return concise;

	const parsed = parseKeyId(key);
	if (!parsed) return INVALID_KEYBINDING_DISPLAY;
	const modifiers = DISPLAY_MODIFIER_ORDER.filter(modifier => parsed.modifiers.includes(modifier)).map(
		modifier => DARWIN_ACCESSIBLE_MODIFIER_LABELS[modifier],
	);
	const expanded = [...modifiers, formatBaseKey(parsed.baseKey, DARWIN_ACCESSIBLE_KEY_LABELS)].join("+");
	return concise === expanded ? concise : `${concise} (${expanded})`;
}

export function formatKeyHints(
	keys: string | readonly string[],
	context: KeyDisplayContext = runtimeKeyDisplayContext,
): string {
	const list: readonly string[] = typeof keys === "string" ? [keys] : keys;
	return list.map(key => formatKeyHint(key, context)).join("/");
}

export function formatAccessibleKeyHints(
	keys: string | readonly string[],
	context: KeyDisplayContext = runtimeKeyDisplayContext,
): string {
	const list: readonly string[] = typeof keys === "string" ? [keys] : keys;
	return list.map(key => formatAccessibleKeyHint(key, context)).join("/");
}

export type { Keybinding, KeybindingsConfig, KeyId };
export { migrateKeybindingsConfigFile };
