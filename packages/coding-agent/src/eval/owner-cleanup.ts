/**
 * Lightweight cleanup registry so session teardown can dispose active JS VM
 * contexts and Python kernel sessions without eagerly importing the QuickJS /
 * Babel / Python runtimes at CLI startup.
 */
type OwnerCleanupFn = (ownerId: string) => Promise<void>;

let vmContextOwnerDisposer: OwnerCleanupFn | undefined;
let pythonKernelOwnerDisposer: OwnerCleanupFn | undefined;

export function registerVmContextOwnerDisposer(fn: OwnerCleanupFn): void {
	vmContextOwnerDisposer = fn;
}

export function registerPythonKernelOwnerDisposer(fn: OwnerCleanupFn): void {
	pythonKernelOwnerDisposer = fn;
}

export async function disposeVmContextsByOwnerIfLoaded(ownerId: string): Promise<void> {
	if (vmContextOwnerDisposer) {
		await vmContextOwnerDisposer(ownerId);
	}
}

export async function disposeKernelSessionsByOwnerIfLoaded(ownerId: string): Promise<void> {
	if (pythonKernelOwnerDisposer) {
		await pythonKernelOwnerDisposer(ownerId);
	}
}
