import { exportedEnvValue, startupEnvValue } from "@gajae-code/utils/exported-env";

/** Exec-time PATH provenance a GJC pane process inherited from its launching shell. */
export const GJC_TMUX_TRUSTED_PATH_ENV = "GJC_TMUX_TRUSTED_PATH";

/**
 * The PATH recorded as provenance on a GJC pane environment, `""` when the launching
 * shell had none, or `undefined` when this process carries no explicit provenance.
 */
export function markedTrustedExportedPath(): string | undefined {
	const marked = exportedEnvValue(GJC_TMUX_TRUSTED_PATH_ENV);
	if (typeof marked === "string") return marked;
	if (marked === null) {
		const startupMarked = startupEnvValue(GJC_TMUX_TRUSTED_PATH_ENV);
		if (typeof startupMarked === "string") return startupMarked;
	}
	return undefined;
}

/**
 * The PATH the launching shell exported, also when this process is a GJC pane whose exec-time
 * PATH was filled from the project's `.env` only for the pane to start. Project-loaded PATH is
 * never executable-search authority. Where the runtime snapshot cannot tell, Windows source
 * mode still asks the original OS environment block before reporting the value as unknown.
 */
export function trustedExportedPath(): string | undefined | null {
	const marked = markedTrustedExportedPath();
	if (marked !== undefined) return marked;
	const exported = exportedEnvValue("PATH");
	if (exported !== null) return exported;
	return startupEnvValue("PATH");
}

/**
 * PATH provenance for a pane process: its exec-time PATH may carry the project's PATH so the
 * pane starts, while tmux executable resolution must keep using only the launching shell's.
 * An unknown launching PATH stays unmarked rather than claiming an explicitly empty PATH.
 */
export function tmuxPanePathProvenanceEnvironment(): Record<string, string> {
	const trusted = trustedExportedPath();
	if (trusted === null) return {};
	return { [GJC_TMUX_TRUSTED_PATH_ENV]: trusted ?? "" };
}

/**
 * `env` with PATH replaced by the launching shell's verified exported PATH, or removed when no
 * verified PATH exists. Probe subprocesses use this so a project-loaded PATH cannot select an
 * executable or reach a probe's own child processes.
 */
export function tmuxTrustedPathEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const next = { ...env };
	let key = platform === "win32" ? "Path" : "PATH";
	for (const name of Object.keys(next)) {
		if ((platform === "win32" ? name.toUpperCase() : name) !== "PATH") continue;
		key = name;
		delete next[name];
	}
	const trusted = trustedExportedPath();
	if (typeof trusted === "string" && trusted.trim()) next[key] = trusted;
	return next;
}
