export type PrimaryControlSurface = "cli" | "sdk";
export type TrustedParentSurface = "cli" | "print" | "acp" | "hosted";

const primaryControlSurfaceByOptions = new WeakMap<object, PrimaryControlSurface>();
const trustedParentInputs = new WeakMap<
	object,
	{ surface: "cli" | "print"; storage: object; registry: object; registration: object }
>();
const lifecycleParentOptions = new WeakSet<object>();
const hostedParentOptions = new WeakSet<object>();

/** @internal Only the CLI's exact store pair and identity-sync extension are transferable. */
export function markInteractiveParent(options: object, storage: object, registry: object, registration: object): void {
	trustedParentInputs.set(options, { surface: "cli", storage, registry, registration });
}

/** @internal Trusted print runtime bootstrap; ordinary SDK callers remain SDK-owned. */
export function markPrintParent(options: object, storage: object, registry: object, registration: object): void {
	trustedParentInputs.set(options, { surface: "print", storage, registry, registration });
}

/** @internal Called by the broker lifecycle host only when the broker-issued launch request names ACP provenance. */
export function markLifecycleParent(options: object): void {
	lifecycleParentOptions.add(options);
}

/** @internal Called by the broker lifecycle host for an authenticated inherited-context child. */
export function markHostedParent(options: object): void {
	hostedParentOptions.add(options);
}

export function trustedParentSurfaceFor(options: object): TrustedParentSurface | undefined {
	if (lifecycleParentOptions.has(options)) return "acp";
	if (hostedParentOptions.has(options) && (options as { inheritedContext?: object }).inheritedContext) return "hosted";
	const inputs = trustedParentInputs.get(options);
	const candidate = options as {
		authStorage?: object;
		modelRegistry?: object;
		extensions?: object[];
	};
	if (
		!inputs ||
		primaryControlSurfaceFor(options) !== "cli" ||
		inputs.storage !== candidate.authStorage ||
		inputs.registry !== candidate.modelRegistry ||
		candidate.extensions?.length !== 1 ||
		candidate.extensions[0] !== inputs.registration
	)
		return undefined;
	return inputs.surface;
}

export function isInteractiveParent(options: {
	authStorage?: object;
	modelRegistry?: object;
	extensions?: object[];
}): boolean {
	return trustedParentSurfaceFor(options) === "cli";
}

/** @internal Trusted CLI bootstrap hook; ordinary SDK callers remain SDK-owned. */
export function setPrimaryControlSurface(options: object, surface: PrimaryControlSurface): void {
	primaryControlSurfaceByOptions.set(options, surface);
}

export function primaryControlSurfaceFor(options: object): PrimaryControlSurface {
	return primaryControlSurfaceByOptions.get(options) ?? "sdk";
}
