import { AudioLines, Image as ImageIcon, Video, X } from "lucide-react";
import { useState } from "react";

const kindIcons = {
	image: ImageIcon,
	video: Video,
	audio: AudioLines,
} as const;

/**
 * Square attachment thumbnail. `src` is parent-owned (data: URL for images, blob: URL for media);
 * this component only renders it and never creates or revokes the object URL.
 */
export function AttachmentPreview({
	kind,
	name,
	src,
	onRemove,
	disabled,
	removeLabel,
}: {
	kind: "image" | "video" | "audio";
	name: string;
	src: string;
	onRemove: () => void;
	disabled?: boolean;
	removeLabel: string;
}) {
	// Track successful/failed loads by src so a replaced source starts clean without an effect.
	const [loadedVideoSrc, setLoadedVideoSrc] = useState<string | null>(null);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const failed = failedSrc === src;
	const videoReady = loadedVideoSrc === src && !failed;
	const KindIcon = kindIcons[kind];
	const showFallback = kind === "audio" || failed || (kind === "video" && !videoReady);

	return (
		<li className="attachment-preview attachment-ready" data-kind={kind}>
			<div className="attachment-preview-media">
				{kind === "image" && !failed && (
					<img
						src={src}
						alt=""
						draggable={false}
						onLoad={() => setFailedSrc(null)}
						onError={() => setFailedSrc(src)}
					/>
				)}
				{kind === "video" && !failed && (
					// Native first frame only: muted, inline, never played. Reveal it once loadeddata lands.
					<video
						src={src}
						muted
						playsInline
						preload="auto"
						aria-hidden="true"
						tabIndex={-1}
						className={videoReady ? "attachment-preview-video" : "attachment-preview-video pending"}
						onLoadedData={() => {
							setFailedSrc(null);
							setLoadedVideoSrc(src);
						}}
						onError={() => setFailedSrc(src)}
					/>
				)}
				{showFallback && (
					<span className="attachment-preview-glyph" aria-hidden="true">
						<KindIcon />
					</span>
				)}
			</div>
			<span className="attachment-preview-footer">
				<KindIcon aria-hidden="true" />
				<span className="attachment-preview-name" title={name}>
					{name}
				</span>
			</span>
			<button
				type="button"
				className="attachment-preview-remove"
				aria-label={removeLabel}
				title={removeLabel}
				disabled={disabled}
				onClick={onRemove}
			>
				<X aria-hidden="true" />
			</button>
		</li>
	);
}
