/**
 * Lightweight cleanup/GC registry so AgentSession teardown and ResourceGC can
 * release/sweep browser tabs without eagerly importing the browser/puppeteer
 * subsystem at CLI startup.
 */
import type { TabGcSnapshot } from "./tab-supervisor";

export type { TabGcSnapshot };

export interface BrowserReleaseTabOptions {
	kill?: boolean;
	deadlineAt?: number;
}

type ReleaseTabsFn = (ownerId: string | null | undefined, opts?: BrowserReleaseTabOptions) => Promise<number>;
type ExpireReleaseFn = (ownerId: string | null | undefined) => void;
type ListTabsForGcFn = () => TabGcSnapshot[];
type ReleaseTabIfGcEligibleFn = (name: string, policy: { now: () => number; idleMs: number }) => Promise<boolean>;

let releaseTabsHandler: ReleaseTabsFn | undefined;
let expireReleaseHandler: ExpireReleaseFn | undefined;
let listTabsForGcHandler: ListTabsForGcFn | undefined;
let releaseTabIfGcEligibleHandler: ReleaseTabIfGcEligibleFn | undefined;

export function registerBrowserTabOwnerCleanup(handlers: {
	releaseTabsForOwner: ReleaseTabsFn;
	expireBrowserReleaseForOwner: ExpireReleaseFn;
	listTabsForGc: ListTabsForGcFn;
	releaseTabIfGcEligible: ReleaseTabIfGcEligibleFn;
}): void {
	releaseTabsHandler = handlers.releaseTabsForOwner;
	expireReleaseHandler = handlers.expireBrowserReleaseForOwner;
	listTabsForGcHandler = handlers.listTabsForGc;
	releaseTabIfGcEligibleHandler = handlers.releaseTabIfGcEligible;
}

export async function releaseTabsForOwnerIfLoaded(
	ownerId: string | null | undefined,
	opts?: BrowserReleaseTabOptions,
): Promise<number> {
	if (!releaseTabsHandler) return 0;
	return await releaseTabsHandler(ownerId, opts);
}

export function expireBrowserReleaseForOwnerIfLoaded(ownerId: string | null | undefined): void {
	expireReleaseHandler?.(ownerId);
}

export function listTabsForGcIfLoaded(): TabGcSnapshot[] {
	return listTabsForGcHandler ? listTabsForGcHandler() : [];
}

export async function releaseTabIfGcEligibleIfLoaded(
	name: string,
	policy: { now: () => number; idleMs: number },
): Promise<boolean> {
	if (!releaseTabIfGcEligibleHandler) return false;
	return await releaseTabIfGcEligibleHandler(name, policy);
}
