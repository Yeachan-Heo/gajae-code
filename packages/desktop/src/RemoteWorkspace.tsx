import { isTauri } from "@tauri-apps/api/core";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
	request as localRequest,
	subscribe as localSubscribe,
	observeRemote,
	remoteAction,
	remoteClient,
} from "./bridge";
import { Connections } from "./Connections";
import type { RemoteStatus } from "./remote-types";

/** The request surface a workspace hands to its React tree. */
export interface WorkspaceBridge {
	request: typeof localRequest;
	subscribe: typeof localSubscribe;
}

/** Everything App needs to know about the selected execution location. */
export interface WorkspaceRuntime extends WorkspaceBridge {
	kind: "local" | "remote";
	target: string;
	generation: string;
	status: RemoteStatus | null;
	/** True only while this workspace's host is connected; local workspaces stay true. */
	connected: boolean;
	/** A remote workspace whose host is no longer connected keeps its last rendered view. */
	stale: boolean;
	openConnections?: (browse?: boolean) => void;
	switchLocal?: () => void;
}

type ActiveWorkspace = { kind: "local" } | { kind: "remote"; target: string; generation: string };

const defaultWorkspace: WorkspaceRuntime = {
	kind: "local",
	target: "",
	generation: "",
	status: null,
	connected: true,
	stale: false,
	request: localRequest,
	subscribe: localSubscribe,
};

const unavailableRemote: WorkspaceBridge = {
	request: () => Promise.reject(new Error("The remote workspace is not ready.")),
	subscribe: async () => {
		throw new Error("The remote workspace is not ready.");
	},
};

const emptyRemoteStatus: RemoteStatus = {
	target: "",
	generation: "",
	status: "offline",
	aliases: [],
	autoReconnect: false,
	unknown: [],
};

const WorkspaceContext = createContext<WorkspaceRuntime>(defaultWorkspace);

/** Remote-aware components use this; outside a provider it stays the local bridge. */
export function useWorkspaceBridge(): WorkspaceBridge {
	return useContext(WorkspaceContext);
}

/** True only under a remote workspace provider. */
export function useWorkspaceRemote(): boolean {
	return useContext(WorkspaceContext).kind === "remote";
}

export function useWorkspace(): WorkspaceRuntime {
	return useContext(WorkspaceContext);
}

function isRemoteStatus(value: unknown, allowPeers = true): value is RemoteStatus {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<RemoteStatus> & { peers?: unknown };
	if (
		typeof state.target !== "string" ||
		typeof state.generation !== "string" ||
		(state.status !== "offline" &&
			state.status !== "connecting" &&
			state.status !== "connected" &&
			state.status !== "error") ||
		!Array.isArray(state.aliases) ||
		typeof state.autoReconnect !== "boolean" ||
		!Array.isArray(state.unknown)
	)
		return false;
	if (state.peers !== undefined) {
		if (!allowPeers || !Array.isArray(state.peers)) return false;
		for (const peer of state.peers) if (!isRemoteStatus(peer, false)) return false;
	}
	return true;
}

function statusForTarget(state: RemoteStatus | null, target: string): RemoteStatus | null {
	if (!state || !target) return null;
	if (state.target === target) return state;
	return state.peers?.find(peer => peer.target === target) ?? null;
}

export function RemoteWorkspace({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<RemoteStatus | null>(null);
	const [active, setActive] = useState<ActiveWorkspace>({ kind: "local" });
	const dialogToken = useRef(0);
	const [connectionsOpen, setConnectionsOpen] = useState<number | null>(null);
	const closeConnections = useCallback(() => {
		dialogToken.current++;
		setConnectionsOpen(null);
	}, []);
	const [connectionsBrowse, setConnectionsBrowse] = useState(false);

	const statusRef = useRef<RemoteStatus | null>(status);
	const activeRef = useRef<ActiveWorkspace>(active);
	statusRef.current = status;
	activeRef.current = active;

	useEffect(() => {
		if (!isTauri()) return;
		let alive = true;
		let stop: (() => void) | undefined;
		try {
			void observeRemote(next => {
				if (alive && isRemoteStatus(next)) setStatus(next);
			})
				.then(unlisten => {
					if (alive) stop = unlisten;
					else unlisten();
				})
				.catch(() => {});
		} catch {
			// A host without remote support simply keeps the local workspace.
		}
		return () => {
			alive = false;
			stop?.();
		};
	}, []);

	useEffect(() => {
		setActive(current => {
			if (current.kind !== "remote") return current;
			const live = statusForTarget(status, current.target);
			return live?.status === "connected" && live.generation !== current.generation
				? { kind: "remote", target: current.target, generation: live.generation }
				: current;
		});
	}, [status]);

	const activeTarget = active.kind === "remote" ? active.target : "";
	const activeGeneration = active.kind === "remote" ? active.generation : "";
	const activeKind = active.kind;
	const remoteTransport = useMemo(() => {
		if (activeKind !== "remote") return null;
		const client = remoteClient(activeTarget, activeGeneration);
		const current = () => {
			const now = activeRef.current;
			const live = statusForTarget(statusRef.current, activeTarget);
			return (
				now.kind === "remote" &&
				now.target === activeTarget &&
				now.generation === activeGeneration &&
				live?.generation === activeGeneration &&
				live.status === "connected"
			);
		};
		const requireCurrent = () => {
			if (!current()) throw new Error("The workspace connection changed.");
		};
		const request: typeof localRequest = (method, params, id, options) => {
			try {
				requireCurrent();
			} catch (error) {
				return Promise.reject(error);
			}
			return client.request(method, params, id, options);
		};
		const subscribe: typeof localSubscribe = async listener => {
			requireCurrent();
			const stop = await client.subscribe(listener);
			if (!current()) {
				stop();
				throw new Error("The workspace connection changed.");
			}
			return stop;
		};
		return { request, subscribe };
	}, [activeKind, activeTarget, activeGeneration]);

	const openConnections = useCallback((browse = false) => {
		setConnectionsBrowse(browse);
		dialogToken.current++;
		setConnectionsOpen(dialogToken.current);
	}, []);

	const switchLocal = useCallback(() => {
		setActive({ kind: "local" });

		closeConnections();
	}, [closeConnections]);

	const switchWorkspace = useCallback(
		(target: string) => {
			if (!target) {
				setActive({ kind: "local" });

				closeConnections();
				return;
			}
			const live = statusForTarget(statusRef.current, target);
			if (live?.status !== "connected") return;
			setActive({ kind: "remote", target, generation: live.generation });

			closeConnections();
		},
		[closeConnections],
	);

	const handleAction = useCallback(async (action: string, params?: Record<string, unknown>) => {
		const origin = statusRef.current;
		const value = await remoteAction<unknown>(
			action,
			action === "folders" || action === "acknowledge"
				? { ...params, target: origin?.target, generation: origin?.generation }
				: params,
		);
		if (
			action === "folders" &&
			(origin?.target !== statusRef.current?.target || origin?.generation !== statusRef.current?.generation)
		)
			throw new Error("Remote workspace changed");
		return value;
	}, []);

	const handleOpen = useCallback(
		async (path: string) => {
			const current = () =>
				connectionsOpen === dialogToken.current &&
				status?.status === "connected" &&
				statusRef.current?.status === "connected" &&
				statusRef.current.target === status.target &&
				statusRef.current.generation === status.generation;
			if (!status || !current()) throw new Error("Remote workspace changed");
			await remoteClient(status.target, status.generation).request("project.open", { path });
			if (!current()) throw new Error("Remote workspace changed");
			setActive({ kind: "remote", target: status.target, generation: status.generation });
			closeConnections();
		},
		[status, connectionsOpen, closeConnections],
	);

	const activeStatus = activeKind === "remote" ? statusForTarget(status, activeTarget) : null;
	const linked =
		activeKind === "local"
			? true
			: activeStatus?.status === "connected" && activeStatus.generation === activeGeneration;
	const runtime: WorkspaceRuntime =
		activeKind === "local"
			? {
					...defaultWorkspace,
					openConnections,
					switchLocal,
				}
			: {
					...(remoteTransport ?? unavailableRemote),
					kind: "remote",
					target: activeTarget,
					generation: activeGeneration,
					status: activeStatus,
					connected: linked,
					stale: !linked,
					openConnections,
					switchLocal,
				};
	const workspaceKey = activeKind === "local" ? "local" : `remote:${activeTarget}:${activeGeneration}`;
	const dialogStatus = status ?? emptyRemoteStatus;

	return (
		<>
			<WorkspaceContext.Provider key={workspaceKey} value={runtime}>
				{children}
			</WorkspaceContext.Provider>
			{connectionsOpen && (
				<Connections
					key={JSON.stringify([dialogStatus.target, dialogStatus.generation])}
					state={dialogStatus}
					browse={connectionsBrowse}
					onClose={closeConnections}
					onAction={handleAction}
					onSwitch={switchWorkspace}
					onOpen={handleOpen}
				/>
			)}
		</>
	);
}
