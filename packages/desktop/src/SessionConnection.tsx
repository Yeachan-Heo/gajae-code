import type { DesktopSessionConnection } from "@gajae-code/desktop-host/protocol";
import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "./components";
import { type MessageKey, t } from "./i18n";
import { connectionIcons, holderPhrase } from "./SessionConnectionMark";

/**
 * Replaces the composer for a conversation the app cannot open at all (`unavailable`: a row an
 * earlier build saved that the shared store cannot place): why, and the one action left, removing
 * it from the list. The draft stays in the app's draft store.
 */
export function SessionConnectionNotice({
	reason,
	onRemove,
}: {
	/** Why it cannot open, once a listing has said. */
	reason?: "outside" | "missing";
	/** Remove it from the list (through the Delete confirmation). */
	onRemove: () => void;
}) {
	const Icon = connectionIcons.unavailable;
	const bodyId = useId();
	const [expanded, setExpanded] = useState(false);
	const details = expanded ? t("connection.hideDetails") : t("connection.showDetails");
	const [title, body]: [MessageKey, MessageKey] =
		reason === "outside"
			? ["connection.outsideTitle", "connection.outsideBody"]
			: reason === "missing"
				? ["connection.missingTitle", "connection.missingBody"]
				: ["connection.unavailableTitle", "connection.unavailableBody"];
	return (
		<div
			className="connection-notice"
			role="status"
			data-state="unavailable"
			data-reason={reason}
			data-expanded={expanded || undefined}
		>
			{/* Icon and text wrap as one unit, so the icon never lands on a line of its own. */}
			<div className="connection-notice-main">
				<Icon className="connection-notice-icon" aria-hidden="true" />
				<div className="connection-notice-text">
					<strong>{t(title)}</strong>
					<span id={bodyId}>{t(body)}</span>
				</div>
				{/* Shown only in short windows, where the explanation is folded away to keep the action in view. */}
				<Button
					className="connection-notice-more"
					aria-expanded={expanded}
					aria-controls={bodyId}
					aria-label={details}
					title={details}
					onClick={() => setExpanded(value => !value)}
				>
					<ChevronDown aria-hidden="true" />
				</Button>
			</div>
			<Button className="primary connection-notice-action" onClick={onRemove}>
				{t("connection.remove")}
			</Button>
		</div>
	);
}

/** A holder phrase at the start of a sentence. */
function sentenceStart(text: string): string {
	return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/**
 * Replaces the composer while another process holds the conversation (`held`), or after its holder
 * let go and before the app takes it (`released`). Held, it asks what to do, as the terminal's
 * held-session warning does: Fork into a new conversation, Continue here (only when the holder is a
 * host the SDK broker launched), View read-only or Cancel. Viewing read-only folds it to one line.
 * After Release, ask before reconnecting. The draft stays in the draft store.
 */
export function HeldConversationNotice({
	connection,
	viewing,
	pending,
	onFork,
	onContinue,
	onView,
	onCancel,
}: {
	connection: Pick<DesktopSessionConnection, "state" | "holder" | "handover" | "closedBy">;
	/** The user chose View read-only for this holder: one line, still offering Fork and Continue here. */
	viewing: boolean;
	/** `fork` or `continue` while that request runs: its button shows progress and both ignore clicks. */
	pending?: "fork" | "continue";
	onFork: () => void;
	onContinue: () => void;
	onView: () => void;
	onCancel: () => void;
}) {
	const held = connection.state === "held";
	const reconnect = !held && !connection.closedBy;
	const Icon = connectionIcons[held ? "held" : "released"];
	const holder = holderPhrase(held ? connection.holder : connection.closedBy);
	const titleId = useId();
	const action = (kind: "fork" | "continue", primary: boolean) => {
		const busy = pending === kind;
		return (
			<Button
				key={kind}
				className={primary ? "primary connection-notice-action" : "connection-notice-action"}
				data-action={kind}
				aria-disabled={pending !== undefined || undefined}
				aria-busy={busy || undefined}
				onClick={() => {
					if (pending) return;
					if (kind === "fork") onFork();
					else onContinue();
				}}
			>
				{kind === "fork"
					? t(busy ? "connection.forking" : "connection.fork")
					: reconnect
						? t(busy ? "connection.reconnecting" : "connection.reconnect")
						: t(busy ? "connection.continuing" : "connection.continueHere")}
			</Button>
		);
	};
	if (!held)
		return (
			// Always expanded: in a short window the explanation is what the choice is about.
			<div
				className="connection-notice"
				role="status"
				data-state="released"
				data-expanded=""
				aria-labelledby={titleId}
			>
				<div className="connection-notice-main">
					<Icon className="connection-notice-icon" aria-hidden="true" />
					<div className="connection-notice-text">
						<strong id={titleId}>
							{connection.closedBy
								? t("connection.closedTitle", { holder: sentenceStart(holder) })
								: t("connection.releasedTitle")}
						</strong>
						<span>{t(connection.closedBy ? "connection.closedBody" : "connection.releasedBody")}</span>
					</div>
				</div>
				<div className="connection-notice-actions">
					{action("continue", true)}
					{reconnect && (
						<Button
							className="connection-notice-action"
							data-action="cancel"
							disabled={!!pending}
							onClick={onCancel}
						>
							{t("connection.keepReleased")}
						</Button>
					)}
				</div>
			</div>
		);
	if (viewing)
		return (
			<div className="connection-notice" role="status" data-state="held" data-viewing="" aria-labelledby={titleId}>
				<div className="connection-notice-main">
					<Icon className="connection-notice-icon" aria-hidden="true" />
					<div className="connection-notice-text">
						<strong id={titleId}>{t("connection.readOnlyBanner", { holder })}</strong>
					</div>
				</div>
				<div className="connection-notice-actions">
					{connection.handover ? action("continue", false) : action("fork", false)}
				</div>
			</div>
		);
	return (
		<div className="connection-notice" role="group" data-state="held" data-expanded="" aria-labelledby={titleId}>
			<div className="connection-notice-main">
				<Icon className="connection-notice-icon" aria-hidden="true" />
				<div className="connection-notice-text">
					<strong id={titleId}>{t("connection.heldTitle")}</strong>
					<span>{t("connection.heldBody", { holder })}</span>
				</div>
			</div>
			<div className="connection-notice-actions" aria-label={t("connection.heldActions")}>
				{/* A holder the app can take over (a host the broker launched for remote control) is not a
				    second writer of its own, so Continue here is the way on; Fork is for an independent one. */}
				{connection.handover ? action("continue", true) : action("fork", true)}
				<Button className="connection-notice-action" data-action="view" onClick={onView}>
					{t("connection.viewReadOnly")}
				</Button>
				<Button className="connection-notice-action" data-action="cancel" onClick={onCancel}>
					{t("connection.cancelHeld")}
				</Button>
			</div>
		</div>
	);
}

/**
 * The Release confirmation's dialog title. A running turn or background work is stopped
 * (`working`); with only queued messages nothing is working, and those messages simply go back
 * to the message box.
 */
export function releaseConfirmTitle(working: boolean): string {
	return working ? t("connection.confirmTitle") : t("connection.confirmTitleQueued");
}

/** What a confirmed Release stops; the conversation itself is always kept. */
export function ReleaseConfirmation({
	running,
	queued,
	background = 0,
	awaitedResults = false,
	pending,
	onConfirm,
	onCancel,
}: {
	running: boolean;
	queued: number;
	/** Background jobs or tasks the conversation is still running; a confirmed Release ends them. */
	background?: number;
	/** A turn waits for a background job's result; a confirmed Release discards it, beside any other work. */
	awaitedResults?: boolean;
	pending: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	// Stopping a turn or ending background work is the destructive case; queued messages just come back.
	const working = running || background > 0;
	return (
		<div className="release-confirmation">
			{running && <p>{t("connection.confirmRunning")}</p>}
			{background > 0 && (
				<p>
					{background === 1
						? t("connection.confirmBackgroundOne")
						: t("connection.confirmBackground", { count: background })}
				</p>
			)}
			{awaitedResults && <p>{t("connection.confirmAwaitedResults")}</p>}
			{queued > 0 && (
				<p>{queued === 1 ? t("connection.confirmQueuedOne") : t("connection.confirmQueued", { count: queued })}</p>
			)}
			<p className="muted">{t("connection.confirmKept")}</p>
			<div className="actions">
				<Button onClick={onCancel}>{t("support.cancel")}</Button>
				<Button
					className={working ? "danger" : "primary"}
					disabled={pending}
					aria-busy={pending}
					onClick={onConfirm}
				>
					{working ? t("connection.confirmAction") : t("connection.confirmActionQueued")}
				</Button>
			</div>
		</div>
	);
}
