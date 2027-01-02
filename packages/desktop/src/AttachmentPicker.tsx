import {
	DESKTOP_ATTACHMENT_MAX_COUNT,
	DESKTOP_ATTACHMENT_REQUEST_BYTES,
	DESKTOP_MEDIA_MAX_BYTES,
	type DesktopAttachment,
	desktopAttachmentJsonBytes,
	desktopMediaKind,
	isDesktopAttachmentImageMime,
	validateDesktopAttachmentName,
	validateDesktopAttachmentText,
} from "@gajae-code/desktop-host/attachment-protocol";
import { FileUp, Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AttachmentPreview } from "./AttachmentPreview";
import { request as localRequest } from "./bridge";
import { Button } from "./components";
import { t } from "./i18n";
import type { WorkspaceBridge } from "./RemoteWorkspace";

type LocalMedia = { kind: "video" | "audio"; name: string; file: File };
type DraftAttachment = Exclude<DesktopAttachment, { uploadId: string }> | LocalMedia;
type DraftIdentity = { id: string; name: string; size: number };
export type DesktopAttachmentDraft = DraftIdentity &
	(
		| { status: "reading"; attachment?: never; error?: never }
		| { status: "ready"; attachment: DraftAttachment; error?: never }
		| { status: "error"; attachment?: never; error: string }
	);

export interface AttachmentPickerProps {
	sessionId: string;
	attachments: DesktopAttachmentDraft[];
	supportsImageInput: boolean;
	mediaInput?: { video: boolean; audio: boolean };
	imagesBlocked?: boolean;
	disabled?: boolean;
	/** Apply to the named session, not whichever session happens to be selected on completion. */
	onChange: (sessionId: string, update: (current: DesktopAttachmentDraft[]) => DesktopAttachmentDraft[]) => void;
}

const TEXT_APPLICATION_MIMES = new Set([
	"application/json",
	"application/ld+json",
	"application/javascript",
	"application/typescript",
	"application/xml",
	"application/xhtml+xml",
	"application/yaml",
	"application/x-yaml",
	"application/toml",
	"application/sql",
	"application/x-sh",
	"application/x-httpd-php",
]);
const IMAGE_EXTENSIONS: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 32_768)
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
	return btoa(binary);
}

/** File comes from the operator's picker, paste or drop; no path strings or host filesystem access. */
export async function readDesktopAttachmentFile(
	file: File,
	options: Pick<AttachmentPickerProps, "supportsImageInput" | "imagesBlocked" | "mediaInput">,
): Promise<DraftAttachment> {
	validateDesktopAttachmentName(file.name);
	const kind = desktopMediaKind(file.name, file.type);
	if (kind) {
		if (!file.size || file.size > DESKTOP_MEDIA_MAX_BYTES) throw new Error(t("support.attachmentMediaSize"));
		if (!options.mediaInput?.[kind]) throw new Error(t("support.attachmentMediaUnavailable", { kind }));
		return { kind, name: file.name, file };
	}
	if (file.size > DESKTOP_ATTACHMENT_REQUEST_BYTES) throw new Error(t("support.attachmentFileTooLarge"));
	const declaredMime = file.type.toLowerCase();
	const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
	const mimeType =
		!declaredMime || declaredMime === "application/octet-stream"
			? (IMAGE_EXTENSIONS[extension] ?? declaredMime)
			: declaredMime;
	const image = mimeType.startsWith("image/");
	if (image) {
		if (!file.size) throw new Error(t("support.attachmentEmptyImage"));
		if (!isDesktopAttachmentImageMime(mimeType)) throw new Error(t("support.attachmentUnsupportedImage"));
		if (!options.supportsImageInput) throw new Error(t("support.attachmentModelNoImage"));
		if (options.imagesBlocked) throw new Error(t("support.attachmentImagesBlocked"));
		if (Math.ceil(file.size / 3) * 4 > DESKTOP_ATTACHMENT_REQUEST_BYTES)
			throw new Error(t("support.attachmentImageTooLarge"));
	} else if (
		mimeType &&
		mimeType !== "application/octet-stream" &&
		!mimeType.startsWith("text/") &&
		!TEXT_APPLICATION_MIMES.has(mimeType)
	) {
		throw new Error(t("support.attachmentUnsupportedType"));
	}
	const bytes = new Uint8Array(await file.arrayBuffer());
	if (bytes.byteLength !== file.size) throw new Error(t("support.attachmentReadIncomplete"));
	if (image && isDesktopAttachmentImageMime(mimeType))
		return { kind: "image", name: file.name, mimeType, data: encodeBase64(bytes) };
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error(t("support.attachmentInvalidUtf8"));
	}
	validateDesktopAttachmentText(text);
	return { kind: "text", name: file.name, text };
}

/** Parent must call before sending: pending/error chips cannot become silent attachment drops. */
export function readyDesktopAttachments(drafts: DesktopAttachmentDraft[]): DraftAttachment[] {
	if (drafts.some(draft => draft.status === "reading")) throw new Error(t("support.attachmentWaitForRead"));
	if (drafts.some(draft => draft.status === "error")) throw new Error(t("support.attachmentRemoveErrors"));
	if (drafts.length > DESKTOP_ATTACHMENT_MAX_COUNT) throw new Error(t("support.attachmentTooMany"));
	const attachments = drafts.flatMap(draft => (draft.status === "ready" ? [draft.attachment] : []));
	if (desktopAttachmentJsonBytes(attachments) > DESKTOP_ATTACHMENT_REQUEST_BYTES)
		throw new Error(t("support.attachmentTotalTooLarge"));
	return attachments;
}

/** Keep the user's File in IndexedDB; only host-issued IDs cross the prompt boundary. */
export async function uploadDesktopAttachments(
	drafts: DesktopAttachmentDraft[],
	owner: { sessionId: string; sessionGeneration: number | null; writerId?: string },
	requester: WorkspaceBridge["request"] = localRequest,
): Promise<DesktopAttachment[]> {
	const result: DesktopAttachment[] = [];
	for (const item of readyDesktopAttachments(drafts)) {
		if (!("file" in item)) {
			result.push(item);
			continue;
		}
		const { file, name, kind } = item;
		if (!owner.writerId || !(file instanceof Blob) || !file.size) throw new Error(t("support.attachmentReadFailed"));
		let uploadId: string | undefined;
		const chunk = 512 * 1024;
		for (let offset = 0; offset < file.size; offset += chunk) {
			const data = encodeBase64(new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer()));
			const response = await requester<{ uploadId: string }>("media.upload", {
				...owner,
				kind,
				name,
				size: file.size,
				offset,
				data,
				uploadId,
			});
			uploadId = response.uploadId;
		}
		if (!uploadId) throw new Error(t("support.attachmentReadFailed"));
		result.push({ kind, name, uploadId });
	}
	return result;
}

/** Replaces only a still-owned draft: removing/resetting a pending read cannot resurrect it. */
export function settleDesktopAttachmentDraft(
	current: DesktopAttachmentDraft[],
	result: DesktopAttachmentDraft,
): DesktopAttachmentDraft[] {
	if (!current.some(draft => draft.id === result.id && draft.status === "reading")) return current;
	const next = current.map(draft => (draft.id === result.id ? result : draft));
	if (result.status === "ready") {
		const ready = next.flatMap(draft => (draft.status === "ready" ? [draft.attachment] : []));
		if (desktopAttachmentJsonBytes(ready) > DESKTOP_ATTACHMENT_REQUEST_BYTES)
			return next.map(draft =>
				draft.id === result.id
					? {
							id: draft.id,
							name: draft.name,
							size: draft.size,
							status: "error",
							error: t("support.attachmentTotalTooLarge"),
						}
					: draft,
			);
	}
	return next;
}

/**
 * Actual image/document Files carried by a paste or drop. WebKit can supply only `files`,
 * so retain that fallback when `items` has no readable Files.
 */
export function desktopTransferFiles(transfer: {
	items?: Iterable<Pick<DataTransferItem, "kind" | "type" | "getAsFile">>;
	files?: ArrayLike<File>;
}): File[] {
	const fromItems = [...(transfer.items ?? [])]
		.filter(item => item.kind === "file")
		.flatMap(item => {
			const file = item.getAsFile();
			return file ? [file] : [];
		});
	if (fromItems.length > 0) return fromItems;
	return Array.from(transfer.files ?? []);
}

function formatSize(size: number): string {
	return size < 1024
		? `${size} B`
		: size < 1024 * 1024
			? `${(size / 1024).toFixed(1)} KiB`
			: `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

export function addDesktopAttachmentFiles(
	{ sessionId, attachments, supportsImageInput, mediaInput, imagesBlocked, disabled, onChange }: AttachmentPickerProps,
	files: File[],
): void {
	if (disabled || !files.length) return;
	const owner = sessionId;
	// A bounded batch is inserted before starting reads; functional updates preserve concurrent selection/removal.
	const selected = files.slice(0, DESKTOP_ATTACHMENT_MAX_COUNT);
	const drafts: Extract<DesktopAttachmentDraft, { status: "reading" }>[] = selected.map(file => ({
		id: crypto.randomUUID(),
		name: file.name,
		size: file.size,
		status: "reading",
	}));
	const exceedsSelectionLimit = (current: DesktopAttachmentDraft[]) =>
		files.length > DESKTOP_ATTACHMENT_MAX_COUNT ||
		current.length + drafts.length > DESKTOP_ATTACHMENT_MAX_COUNT ||
		current.reduce((bytes, draft) => bytes + (desktopMediaKind(draft.name) ? 0 : draft.size), 0) +
			selected.reduce((bytes, file) => bytes + (desktopMediaKind(file.name) ? 0 : file.size), 0) >
			DESKTOP_ATTACHMENT_REQUEST_BYTES ||
		current.reduce((bytes, draft) => bytes + draft.size, 0) + selected.reduce((bytes, file) => bytes + file.size, 0) >
			2 * DESKTOP_MEDIA_MAX_BYTES;
	const selectionError: DesktopAttachmentDraft = {
		id: `selection-error-${crypto.randomUUID()}`,
		name: t("support.attachmentSelectionName"),
		size: 0,
		status: "error",
		error: t("support.attachmentSelectionLimit"),
	};
	const showSelectionError = (current: DesktopAttachmentDraft[]) => [
		...current.filter(draft => !draft.id.startsWith("selection-error-")),
		selectionError,
	];
	if (exceedsSelectionLimit(attachments)) {
		onChange(owner, showSelectionError);
		return;
	}
	onChange(owner, current => (exceedsSelectionLimit(current) ? showSelectionError(current) : [...current, ...drafts]));
	// Keep each callback tied to its original session and ID. Parent state is the ownership authority.
	void (async () => {
		for (const [index, file] of selected.entries()) {
			const draft = drafts[index];
			let result: DesktopAttachmentDraft;
			try {
				const attachment = await readDesktopAttachmentFile(file, { supportsImageInput, imagesBlocked, mediaInput });
				result = { id: draft.id, name: draft.name, size: draft.size, status: "ready", attachment };
			} catch (error) {
				result = {
					id: draft.id,
					name: draft.name,
					size: draft.size,
					status: "error",
					error: error instanceof Error ? error.message : t("support.attachmentReadFailed"),
				};
			}
			onChange(owner, current => settleDesktopAttachmentDraft(current, result));
		}
	})();
}

export function AttachmentPicker({
	sessionId,
	attachments,
	supportsImageInput,
	mediaInput,
	imagesBlocked,
	disabled,
	onChange,
}: AttachmentPickerProps) {
	const input = useRef<HTMLInputElement>(null);
	const pending = attachments.some(draft => draft.status === "reading");
	const addFiles = (files: File[]) =>
		addDesktopAttachmentFiles(
			{ sessionId, attachments, supportsImageInput, mediaInput, imagesBlocked, disabled, onChange },
			files,
		);
	return (
		<div className="attachment-picker" role="group" aria-label={t("support.attachments")} aria-busy={pending}>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				tabIndex={-1}
				aria-label={t("support.attachmentChooseFile")}
				disabled={disabled}
				onChange={event => {
					addFiles([...(event.currentTarget.files ?? [])]);
					event.currentTarget.value = "";
				}}
			/>
			<Button
				className="attachment-trigger"
				disabled={disabled}
				aria-label={t("support.attachmentAttachFile")}
				onClick={() => input.current?.click()}
			>
				<Paperclip size={15} aria-hidden="true" />
			</Button>
		</div>
	);
}

/** Shown inside the prompt while files are dragged over the window; the shell owns the drop. */
export function AttachmentDropOverlay() {
	return (
		<div className="attachment-drop-overlay" role="status">
			<FileUp aria-hidden="true" />
			<span>
				<strong>{t("support.attachmentDrop")}</strong>
				<small>
					{t("support.attachmentDropLimits", {
						count: DESKTOP_ATTACHMENT_MAX_COUNT,
						size: `${DESKTOP_ATTACHMENT_REQUEST_BYTES / (1024 * 1024)} MiB`,
					})}
				</small>
			</span>
		</div>
	);
}

function MediaPreview({
	attachment,
	...props
}: {
	attachment: LocalMedia;
	onRemove: () => void;
	removeLabel: string;
	disabled?: boolean;
}) {
	const [src, setSrc] = useState<string>();
	useEffect(() => {
		const url = URL.createObjectURL(attachment.file);
		setSrc(url);
		return () => URL.revokeObjectURL(url);
	}, [attachment.file]);
	return src ? <AttachmentPreview {...props} kind={attachment.kind} name={attachment.name} src={src} /> : null;
}

export function AttachmentList({
	sessionId,
	attachments,
	supportsImageInput,
	mediaInput,
	imagesBlocked,
	disabled,
	onChange,
}: AttachmentPickerProps) {
	if (!attachments.length) return null;
	const imagesAvailable = supportsImageInput && !imagesBlocked;
	return (
		<ul
			className="attachment-list"
			aria-label={t("support.attachmentSelected")}
			aria-busy={attachments.some(draft => draft.status === "reading")}
		>
			{attachments.map(draft => {
				const remove = {
					onRemove: () => onChange(sessionId, current => current.filter(item => item.id !== draft.id)),
					removeLabel: t("support.attachmentRemove", { name: draft.name }),
					disabled,
				};
				const item = draft.attachment;
				if (item?.kind === "image" && imagesAvailable)
					return (
						<AttachmentPreview
							key={draft.id}
							{...remove}
							kind="image"
							name={draft.name}
							src={`data:${item.mimeType};base64,${item.data}`}
						/>
					);
				if (item && "file" in item && mediaInput?.[item.kind])
					return <MediaPreview key={draft.id} {...remove} attachment={item} />;
				const unavailable = item && item.kind !== "text";
				return (
					<li key={draft.id} className={`attachment-chip attachment-${unavailable ? "error" : draft.status}`}>
						<span className="attachment-name">{draft.name}</span>
						<small>{formatSize(draft.size)}</small>
						{draft.status === "reading" && <small>{t("support.attachmentReadingShort")}</small>}
						{draft.status === "error" && <small role="alert">{draft.error}</small>}
						{unavailable && (
							<small role="alert">
								{item.kind === "image"
									? t("support.attachmentImageUnavailable")
									: t("support.attachmentMediaUnavailable", { kind: item.kind })}
							</small>
						)}
						<Button
							aria-label={t("support.attachmentRemove", { name: draft.name })}
							title={t("support.attachmentRemove", { name: draft.name })}
							disabled={disabled}
							onClick={() => onChange(sessionId, current => current.filter(item => item.id !== draft.id))}
						>
							<X size={13} aria-hidden="true" />
						</Button>
					</li>
				);
			})}
		</ul>
	);
}
