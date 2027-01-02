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
	pendingOpenProject?: string | null;
	onPendingOpenProjectHandled?: (path: string) => void;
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

function isRemoteStatus(value: unknown): value is RemoteStatus {
	if (!value || typeof value !== "object") return false;
	const state = value as Partial<RemoteStatus>;
	return (
		typeof state.target === "string" &&
		typeof state.generation === "string" &&
		(state.status === "offline" ||
			state.status === "connecting" ||
			state.status === "connected" ||
			state.status === "error") &&
		Array.isArray(state.aliases) &&
		typeof state.autoReconnect === "boolean" &&
		Array.isArray(state.unknown)
	);
}

export function RemoteWorkspace({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<RemoteStatus | null>(null);
	const [active, setActive] = useState<ActiveWorkspace>({ kind: "local" });
	const [connectionsOpen, setConnectionsOpen] = useState(false);
	const [connectionsBrowse, setConnectionsBrowse] = useState(false);
	const [pendingOpenProject, setPendingOpenProject] = useState<string | null>(null);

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
				if (alive) setStatus(next);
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
		if (status?.status !== "connected") return;
		setActive(current =>
			current.kind === "remote" && current.target === status.target && current.generation !== status.generation
				? { kind: "remote", target: current.target, generation: status.generation }
				: current,
		);
	}, [status]);

	const activeTarget = active.kind === "remote" ? active.target : "";
	const activeGeneration = active.kind === "remote" ? active.generation : "";
	const activeKind = active.kind;
	const remoteTransport = useMemo(() => {
		if (activeKind !== "remote") return null;
		const client = remoteClient(activeTarget, activeGeneration);
		const current = () => {
			const now = activeRef.current;
			const live = statusRef.current;
			return (
				now.kind === "remote" &&
				now.target === activeTarget &&
				now.generation === activeGeneration &&
				live?.target === activeTarget &&
				live.generation === activeGeneration &&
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
		setConnectionsOpen(true);
	}, []);

	const switchLocal = useCallback(() => {
		setActive({ kind: "local" });
		setPendingOpenProject(null);
		setConnectionsOpen(false);
	}, []);

	const switchWorkspace = useCallback((target: string) => {
		if (!target) {
			setActive({ kind: "local" });
			setPendingOpenProject(null);
			setConnectionsOpen(false);
			return;
		}
		const current = statusRef.current;
		if (!current || current.target !== target || current.status !== "connected") return;
		setActive({ kind: "remote", target, generation: current.generation });
		setPendingOpenProject(null);
		setConnectionsOpen(false);
	}, []);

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
		if (action === "status" || action === "connect" || action === "disconnect" || action === "acknowledge") {
			if (isRemoteStatus(value)) setStatus(value);
		}
		return value;
	}, []);

	const handleOpen = useCallback(async (path: string) => {
		const current = statusRef.current;
		if (current?.status !== "connected") throw new Error("Remote host is not connected.");
		const now = activeRef.current;
		if (now.kind === "remote" && now.target === current.target && now.generation === current.generation) {
			await remoteClient(current.target, current.generation).request("project.open", { path });
			setConnectionsOpen(false);
			return;
		}
		setActive({ kind: "remote", target: current.target, generation: current.generation });
		setPendingOpenProject(path);
		setConnectionsOpen(false);
	}, []);

	const markPendingOpenProjectHandled = useCallback((path: string) => {
		setPendingOpenProject(current => (current === path ? null : current));
	}, []);

	const activeStatus = active.kind === "remote" && status && status.target === active.target ? status : null;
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
					pendingOpenProject,
					onPendingOpenProjectHandled: markPendingOpenProjectHandled,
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
					state={dialogStatus}
					browse={connectionsBrowse}
					onClose={() => setConnectionsOpen(false)}
					onAction={handleAction}
					onSwitch={switchWorkspace}
					onOpen={handleOpen}
				/>
			)}
		</>
	);
}
