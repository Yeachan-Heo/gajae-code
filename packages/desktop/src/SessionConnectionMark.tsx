import type { DesktopSession, DesktopSessionConnection, DesktopSessionHolder } from "@gajae-code/desktop-host/protocol";
import { FileQuestionMark, SquareTerminal, Unplug } from "lucide-react";
import { type MessageKey, t } from "./i18n";

export type ReadOnlyConnection = Exclude<DesktopSessionConnection["state"], "connected">;

/**
 * The conversation's connection state. Every Host row carries one; a row an earlier build saved that
 * the shared store cannot place is `unavailable`. A row without one counts as connected.
 */
export function connectionState(session: Pick<DesktopSession, "connection"> | undefined) {
	return session?.connection?.state ?? "connected";
}

export const connectionIcons = {
	disconnected: Unplug,
	held: SquareTerminal,
	released: Unplug,
	unavailable: FileQuestionMark,
} as const;

const HOLDER_PHRASES: Record<string, MessageKey> = {
	app: "connection.holderApp",
	terminal: "connection.holderTerminal",
	print: "connection.holderPrint",
	"sdk-host": "connection.holderSdkHost",
	"acp-host": "connection.holderAcpHost",
	sdk: "connection.holderSdk",
};

/**
 * The process that holds a conversation, named as the terminal's held-session warning names it
 * (`another terminal (pid 4242)`). A holder the claim does not name reads as "another gjc process".
 */
export function holderPhrase(holder: DesktopSessionHolder | undefined): string {
	if (!holder || !Number.isSafeInteger(holder.pid) || holder.pid <= 0) return t("connection.holderUnknown");
	const subagent = holder.surface.endsWith(" (subagent)");
	const key = HOLDER_PHRASES[subagent ? holder.surface.slice(0, -" (subagent)".length) : holder.surface];
	if (!key) return t("connection.holderUnknown");
	const phrase = t(key, { pid: holder.pid });
	return subagent ? t("connection.holderSubagent", { holder: phrase }) : phrase;
}

/** A quiet header chip naming a read-only conversation's state; nothing for a connected one. */
export function SessionConnectionBadge({ session }: { session: Pick<DesktopSession, "connection"> }) {
	const state = connectionState(session);
	if (state === "connected") return null;
	const Icon = connectionIcons[state];
	return (
		<span className="connection-badge" data-state={state}>
			<Icon aria-hidden="true" />
			{t(
				state === "disconnected"
					? "connection.badgeDisconnected"
					: state === "unavailable"
						? "connection.badgeUnavailable"
						: state === "released"
							? "connection.badgeReleased"
							: "connection.badgeHeld",
			)}
		</span>
	);
}

/** Accessible text for a sidebar row's mark, joined into the row's name; empty when connected. */
export function connectionMarkLabel(session: Pick<DesktopSession, "connection">): string {
	const state = connectionState(session);
	if (state === "connected") return "";
	if (state === "disconnected") return t("connection.markDisconnected");
	if (state === "unavailable") return t("connection.markUnavailable");
	if (state === "released") return t("connection.markReleased");
	return t("connection.markHeld");
}

/** The sidebar row's small, non-alarming mark beside the title. */
export function SessionConnectionMark({ session }: { session: Pick<DesktopSession, "connection"> }) {
	const state = connectionState(session);
	if (state === "connected") return null;
	const Icon = connectionIcons[state];
	return (
		<span className="connection-mark" data-state={state} title={connectionMarkLabel(session)}>
			<Icon aria-hidden="true" />
		</span>
	);
}
