import { ChevronLeft, ChevronRight, Circle, CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button, ErrorBanner, Modal } from "./components";
import { useLocale } from "./i18n";
import type { RemoteStatus } from "./remote-types";

interface ConnectionsCopy {
	title: string;
	statusOffline: string;
	statusConnecting: string;
	statusConnected: string;
	statusError: string;
	targetFallback: string;
	connectionDetails: string;
	version: string;
	home: string;
	unknownHeading: string;
	unknownNote: string;
	acknowledge: string;
	acknowledging: string;
	connectHeading: string;
	existingConnections: string;
	newConnection: string;
	addressLabel: string;
	addressPlaceholder: string;
	aliasesLabel: string;
	autoReconnect: string;
	connect: string;
	disconnect: string;
	disconnecting: string;
	switchHeading: string;
	switchLocal: string;
	switchRemote: string;
	switchRemoteHint: string;
	foldersHeading: string;
	foldersShow: string;
	foldersHide: string;
	foldersParent: string;
	foldersOpen: string;
	foldersOpening: string;
	foldersLoading: string;
	foldersEmpty: string;
	foldersRetry: string;
	foldersInvalid: string;
	foldersFailed: string;
	openFailed: string;
	actionFailed: string;
}

const englishCopy: ConnectionsCopy = {
	title: "Connections",
	statusOffline: "Offline",
	statusConnecting: "Connecting…",
	statusConnected: "Connected",
	statusError: "Connection error",
	targetFallback: "No remote target",
	connectionDetails: "Connection details",
	version: "Version",
	home: "Home",
	unknownHeading: "Unconfirmed requests",
	unknownNote: "Acknowledging marks the request as handled; it does not run it again.",
	acknowledge: "Acknowledge",
	acknowledging: "Acknowledging…",
	connectHeading: "Remote connection",
	existingConnections: "Existing connections",
	newConnection: "New connection",
	addressLabel: "Address or SSH alias",
	addressPlaceholder: "user@host",
	aliasesLabel: "Saved SSH aliases",
	autoReconnect: "Reconnect automatically",
	connect: "Connect",
	disconnect: "Disconnect",
	disconnecting: "Disconnecting…",
	switchHeading: "Workspace location",
	switchLocal: "Switch to local",
	switchRemote: "Switch to remote",
	switchRemoteHint: "Connect to the remote host before switching.",
	foldersHeading: "Remote folders",
	foldersShow: "Browse folders",
	foldersHide: "Hide folders",
	foldersParent: "Parent folder",
	foldersOpen: "Open current folder",
	foldersOpening: "Opening…",
	foldersLoading: "Loading folders…",
	foldersEmpty: "No subfolders here.",
	foldersRetry: "Retry",
	foldersInvalid: "The folder response was not valid.",
	foldersFailed: "Could not load folders.",
	openFailed: "Could not open the folder.",
	actionFailed: "The request failed.",
};

const koreanCopy: ConnectionsCopy = {
	title: "연결",
	statusOffline: "오프라인",
	statusConnecting: "연결 중…",
	statusConnected: "연결됨",
	statusError: "연결 오류",
	targetFallback: "원격 대상 없음",
	connectionDetails: "연결 정보",
	version: "버전",
	home: "홈 폴더",
	unknownHeading: "미확인 요청",
	unknownNote: "확인은 요청을 처리된 것으로 표시할 뿐, 다시 실행하지 않습니다.",
	acknowledge: "확인",
	acknowledging: "확인 중…",
	connectHeading: "원격 연결",
	existingConnections: "기존 연결",
	newConnection: "새 연결",
	addressLabel: "주소 또는 SSH 별칭",
	addressPlaceholder: "user@host",
	aliasesLabel: "저장된 SSH 별칭",
	autoReconnect: "자동으로 다시 연결",
	connect: "연결",
	disconnect: "연결 해제",
	disconnecting: "연결 해제 중…",
	switchHeading: "작업 공간 위치",
	switchLocal: "로컬로 전환",
	switchRemote: "원격으로 전환",
	switchRemoteHint: "원격 호스트에 연결한 뒤 전환할 수 있습니다.",
	foldersHeading: "원격 폴더",
	foldersShow: "폴더 탐색",
	foldersHide: "폴더 숨기기",
	foldersParent: "상위 폴더",
	foldersOpen: "현재 폴더 열기",
	foldersOpening: "여는 중…",
	foldersLoading: "폴더를 불러오는 중…",
	foldersEmpty: "하위 폴더가 없습니다.",
	foldersRetry: "다시 시도",
	foldersInvalid: "폴더 응답이 올바르지 않습니다.",
	foldersFailed: "폴더를 불러오지 못했습니다.",
	openFailed: "폴더를 열지 못했습니다.",
	actionFailed: "요청에 실패했습니다.",
};

interface FolderListing {
	path: string;
	parent: string | null;
	folders: string[];
}

type FolderView =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; path: string; parent: string | null; folders: string[] }
	| { status: "error"; message: string };

type ActionResult = { ok: true; value: unknown } | { ok: false };

function absolutePath(value: unknown): string | null {
	if (typeof value !== "string" || !value.startsWith("/")) return null;
	return value;
}

function parseFolderListing(value: unknown): FolderListing | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as { path?: unknown; parent?: unknown; folders?: unknown };
	const path = absolutePath(record.path);
	if (!path || !Array.isArray(record.folders)) return null;
	const folders: string[] = [];
	for (const entry of record.folders) {
		const folder = absolutePath(entry);
		if (!folder) return null;
		folders.push(folder);
	}
	let parent: string | null = null;
	if (record.parent !== null && record.parent !== undefined) {
		if (typeof record.parent !== "string") return null;
		if (record.parent.length > 0) {
			parent = absolutePath(record.parent);
			if (!parent) return null;
		}
	}
	return { path, parent, folders };
}

function connectionStatusLabel(status: RemoteStatus["status"], text: ConnectionsCopy): string {
	return status === "connected"
		? text.statusConnected
		: status === "connecting"
			? text.statusConnecting
			: status === "error"
				? text.statusError
				: text.statusOffline;
}

function failureText(caught: unknown, fallback: string): string {
	if (caught instanceof Error && caught.message.trim()) return caught.message.trim();
	if (typeof caught === "string" && caught.trim()) return caught.trim();
	if (typeof caught === "object" && caught !== null && "message" in caught) {
		const message = (caught as { message?: unknown }).message;
		if (typeof message === "string" && message.trim()) return message.trim();
	}
	return fallback;
}

export interface ConnectionsProps {
	state: RemoteStatus;
	onClose: () => void;
	onAction: (action: string, params?: Record<string, unknown>) => Promise<unknown>;
	onSwitch: (target: string) => void;
	onOpen: (path: string) => Promise<void>;
	browse?: boolean;
}

export function Connections({ state, onClose, onAction, onSwitch, onOpen, browse = false }: ConnectionsProps) {
	const locale = useLocale();
	const text = locale === "ko" ? koreanCopy : englishCopy;
	const addressId = useId();
	const destinationId = useId();
	const folderPanelId = useId();
	const folderHeadingId = useId();
	const mounted = useRef(true);
	const locked = useRef(false);
	const actionRef = useRef(onAction);
	actionRef.current = onAction;
	const [address, setAddress] = useState(state.target);
	const [autoReconnect, setAutoReconnect] = useState(state.autoReconnect);
	const [pending, setPending] = useState<string | null>(null);
	const [actionError, setActionError] = useState("");
	const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(() => new Set<string>());
	const [browserOpen, setBrowserOpen] = useState(browse);
	const [editingPath, setEditingPath] = useState<string>();
	const [folderTarget, setFolderTarget] = useState<{
		target: string;
		path: string | undefined;
		revision: number;
	}>(() => ({
		target: state.target,
		path: undefined,
		revision: 0,
	}));
	const [folderView, setFolderView] = useState<FolderView>({ status: "idle" });
	const connected = state.status === "connected";
	const busy = pending !== null;
	const connecting = state.status === "connecting" || pending === "connect";
	const visibleUnknown = state.unknown.filter(item => !acknowledged.has(item.id));
	const connectionOptions: RemoteStatus[] = [];
	const seenTargets = new Set<string>();
	if (state.target) {
		seenTargets.add(state.target);
		connectionOptions.push(state);
	}
	for (const peer of state.peers ?? []) {
		if (!peer.target || seenTargets.has(peer.target)) continue;
		seenTargets.add(peer.target);
		connectionOptions.push(peer);
	}
	const statusLabel = connectionStatusLabel(state.status, text);
	const StatusIcon =
		state.status === "connected"
			? CircleCheck
			: state.status === "connecting"
				? LoaderCircle
				: state.status === "error"
					? CircleAlert
					: Circle;

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		if (folderTarget.target === state.target) return;
		setFolderTarget(current => ({
			target: state.target,
			path: undefined,
			revision: current.revision + 1,
		}));
	}, [folderTarget.target, state.target]);

	useEffect(() => {
		setAcknowledged(previous => {
			if (previous.size === 0) return previous;
			const current = new Set(state.unknown.map(item => item.id));
			let changed = false;
			const next = new Set<string>();
			for (const id of previous) {
				if (current.has(id)) next.add(id);
				else changed = true;
			}
			return changed ? next : previous;
		});
	}, [state.unknown]);

	useEffect(() => {
		if (!connected || !browserOpen || folderTarget.target !== state.target) return;
		let active = true;
		setEditingPath(undefined);
		setFolderView({ status: "loading" });
		const path = folderTarget.path;
		const params: Record<string, unknown> = path === undefined ? {} : { path };
		void actionRef.current("folders", params).then(
			value => {
				if (!active) return;
				const listing = parseFolderListing(value);
				if (!listing) {
					setFolderView({ status: "error", message: text.foldersInvalid });
					return;
				}
				setFolderView({ status: "ready", ...listing });
			},
			caught => {
				if (!active) return;
				setFolderView({ status: "error", message: failureText(caught, text.foldersFailed) });
			},
		);
		return () => {
			active = false;
		};
	}, [connected, browserOpen, folderTarget, state.target, state.generation, text]);

	async function perform(
		key: string,
		action: string,
		params: Record<string, unknown>,
		fallback: string,
	): Promise<ActionResult> {
		if (locked.current) return { ok: false };
		locked.current = true;
		setPending(key);
		setActionError("");
		try {
			const value = await actionRef.current(action, params);
			return { ok: true, value };
		} catch (caught) {
			if (mounted.current) setActionError(failureText(caught, fallback));
			return { ok: false };
		} finally {
			locked.current = false;
			if (mounted.current) setPending(null);
		}
	}

	async function connectRemote() {
		const target = address.trim();
		if (!target || connecting || locked.current) return;
		await perform("connect", "connect", { target, autoReconnect }, text.actionFailed);
	}

	async function inspectRemote(target: string) {
		if (target === state.target) return;
		await perform("inspect", "inspect", { target }, text.actionFailed);
	}

	async function disconnectRemote() {
		await perform(
			"disconnect",
			"disconnect",
			{ target: state.target, generation: state.generation },
			text.actionFailed,
		);
	}

	async function acknowledge(id: string) {
		const outcome = await perform(`ack:${id}`, "acknowledge", { id }, text.actionFailed);
		if (!outcome.ok || !mounted.current) return;
		setAcknowledged(previous => {
			const next = new Set(previous);
			next.add(id);
			return next;
		});
	}

	async function openCurrentFolder() {
		if (folderView.status !== "ready" || locked.current) return;
		locked.current = true;
		setPending("open");
		setActionError("");
		try {
			if (editingPath !== undefined && editingPath !== folderView.path) {
				const listing = parseFolderListing(await actionRef.current("folders", { path: editingPath }));
				if (!listing) throw new Error(text.foldersInvalid);
				await onOpen(listing.path);
			} else await onOpen(folderView.path);
		} catch (caught) {
			if (mounted.current) setActionError(failureText(caught, text.openFailed));
		} finally {
			locked.current = false;
			if (mounted.current) setPending(null);
		}
	}

	function navigateFolder(path: string) {
		setFolderTarget(current => ({ target: state.target, path, revision: current.revision + 1 }));
	}

	return (
		<Modal title={text.title} className="connections-dialog" onClose={onClose}>
			<div className="connections-panel">
				{connectionOptions.length > 0 && (
					<div className="connections-destination">
						<label htmlFor={destinationId}>{text.existingConnections}</label>
						<select
							id={destinationId}
							value={state.target}
							disabled={busy}
							onChange={event => void inspectRemote(event.target.value)}
						>
							<option value="">{text.newConnection}</option>
							{connectionOptions.map(option => (
								<option key={option.target} value={option.target}>
									{option.target} · {connectionStatusLabel(option.status, text)}
								</option>
							))}
						</select>
					</div>
				)}
				<section className="connections-summary" aria-label={text.connectionDetails}>
					<div className="connections-summary-main">
						<span
							className={state.target ? "connections-target" : "connections-target muted"}
							title={state.target || undefined}
						>
							{state.target || text.targetFallback}
						</span>
						<span className="connections-status" data-status={state.status} role="status">
							<StatusIcon aria-hidden="true" />
							{statusLabel}
						</span>
					</div>
					{(state.version || state.home) && (
						<dl className="connections-details">
							{state.version && (
								<div>
									<dt>{text.version}</dt>
									<dd>{state.version}</dd>
								</div>
							)}
							{state.home && (
								<div>
									<dt>{text.home}</dt>
									<dd className="connections-path">{state.home}</dd>
								</div>
							)}
						</dl>
					)}
					{state.error && <ErrorBanner>{state.error}</ErrorBanner>}
					{state.target && state.status !== "offline" && (
						<div className="connections-summary-actions">
							<Button onClick={() => void disconnectRemote()} disabled={busy}>
								{pending === "disconnect" && <LoaderCircle aria-hidden="true" />}
								{pending === "disconnect" ? text.disconnecting : text.disconnect}
							</Button>
						</div>
					)}
				</section>

				{actionError && <ErrorBanner>{actionError}</ErrorBanner>}

				{visibleUnknown.length > 0 && (
					<section className="connections-section" aria-label={text.unknownHeading}>
						<h3>
							{text.unknownHeading} ({visibleUnknown.length})
						</h3>
						<p className="connections-unknown-note">{text.unknownNote}</p>
						<ul className="connections-unknown-list">
							{visibleUnknown.map(item => {
								const key = `ack:${item.id}`;
								return (
									<li key={item.id} className="connections-unknown-item">
										<div className="connections-unknown-id">
											<span className="connections-unknown-method">{item.method}</span>
											<small className="connections-unknown-request">{item.id}</small>
										</div>
										<Button onClick={() => void acknowledge(item.id)} disabled={busy}>
											{pending === key && <LoaderCircle aria-hidden="true" />}
											{pending === key ? text.acknowledging : text.acknowledge}
										</Button>
									</li>
								);
							})}
						</ul>
					</section>
				)}

				{!connected && (
					<section className="connections-section" aria-label={text.connectHeading}>
						<h3>{text.connectHeading}</h3>
						<form
							className="connections-connect"
							aria-busy={connecting}
							onSubmit={event => {
								event.preventDefault();
								void connectRemote();
							}}
						>
							<div className="connections-field">
								<label htmlFor={addressId}>{text.addressLabel}</label>
								<input
									id={addressId}
									type="text"
									value={address}
									placeholder={text.addressPlaceholder}
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									onChange={event => setAddress(event.target.value)}
								/>
							</div>
							{state.aliases.length > 0 && (
								<div className="connections-alias-group" role="group" aria-label={text.aliasesLabel}>
									<span className="connections-group-label">{text.aliasesLabel}</span>
									<div className="connections-aliases">
										{state.aliases.map(alias => (
											<Button
												key={alias}
												className="connections-alias"
												aria-pressed={address.trim() === alias}
												disabled={busy}
												onClick={() => setAddress(alias)}
											>
												{alias}
											</Button>
										))}
									</div>
								</div>
							)}
							<label className="checkbox-label connections-reconnect">
								<input
									type="checkbox"
									checked={autoReconnect}
									disabled={busy}
									onChange={event => setAutoReconnect(event.target.checked)}
								/>
								<span>{text.autoReconnect}</span>
							</label>
							<div className="connections-connect-actions">
								<Button
									type="submit"
									className="primary"
									disabled={!address.trim() || busy || state.status === "connecting"}
								>
									{connecting && <LoaderCircle aria-hidden="true" />}
									{connecting ? text.statusConnecting : text.connect}
								</Button>
							</div>
						</form>
					</section>
				)}

				{connected && (
					<section className="connections-section" aria-labelledby={folderHeadingId}>
						<div className="connections-section-head">
							<h3 id={folderHeadingId}>{text.foldersHeading}</h3>
							<Button
								aria-expanded={browserOpen}
								aria-controls={browserOpen ? folderPanelId : undefined}
								disabled={busy}
								onClick={() => setBrowserOpen(open => !open)}
							>
								{browserOpen ? text.foldersHide : text.foldersShow}
							</Button>
						</div>
						{browserOpen && (
							<div id={folderPanelId} className="connections-folders">
								{folderView.status === "idle" || folderView.status === "loading" ? (
									<p className="connections-folder-status" role="status">
										<LoaderCircle aria-hidden="true" />
										{text.foldersLoading}
									</p>
								) : folderView.status === "error" ? (
									<>
										<ErrorBanner>{folderView.message}</ErrorBanner>
										<div className="connections-folder-actions">
											<Button
												disabled={busy}
												onClick={() =>
													setFolderTarget(current => ({
														target: state.target,
														path: current.path,
														revision: current.revision + 1,
													}))
												}
											>
												{text.foldersRetry}
											</Button>
										</div>
									</>
								) : (
									<>
										<div className="connections-folder-current">
											<input
												key={folderView.path}
												aria-label={text.foldersHeading}
												className="connections-folder-path"
												defaultValue={folderView.path}
												spellCheck={false}
												onKeyDown={event => {
													if (event.key === "Enter" && !event.nativeEvent.isComposing)
														navigateFolder(event.currentTarget.value);
												}}
												onChange={event => setEditingPath(event.currentTarget.value)}
											/>
											<div className="connections-folder-actions">
												{folderView.parent && (
													<Button
														disabled={busy}
														onClick={() => {
															if (folderView.parent) navigateFolder(folderView.parent);
														}}
													>
														<ChevronLeft aria-hidden="true" />
														{text.foldersParent}
													</Button>
												)}
												<Button disabled={busy} onClick={() => void openCurrentFolder()}>
													{pending === "open" && <LoaderCircle aria-hidden="true" />}
													{pending === "open" ? text.foldersOpening : text.foldersOpen}
												</Button>
											</div>
										</div>
										{folderView.folders.length === 0 ? (
											<p className="connections-folder-empty">{text.foldersEmpty}</p>
										) : (
											<ul className="connections-folder-list">
												{folderView.folders.map(folder => (
													<li key={folder}>
														<Button
															className="connections-folder-item"
															disabled={busy}
															onClick={() => navigateFolder(folder)}
														>
															<ChevronRight aria-hidden="true" />
															<span className="connections-folder-path">{folder}</span>
														</Button>
													</li>
												))}
											</ul>
										)}
									</>
								)}
							</div>
						)}
					</section>
				)}

				<div className="connections-switch" role="group" aria-label={text.switchHeading}>
					<Button disabled={busy} onClick={() => onSwitch("")}>
						{text.switchLocal}
					</Button>
					<Button
						className={connected ? "primary" : ""}
						disabled={busy || !connected || !state.target}
						title={!connected ? text.switchRemoteHint : undefined}
						onClick={() => onSwitch(state.target)}
					>
						{text.switchRemote}
					</Button>
				</div>
			</div>
		</Modal>
	);
}
