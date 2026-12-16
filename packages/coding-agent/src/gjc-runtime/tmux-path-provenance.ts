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
 * never executable-search authority.
 */
export function trustedExportedPath(): string | undefined | null {
	const marked = markedTrustedExportedPath();
	if (marked !== undefined) return marked;
	return exportedEnvValue("PATH");
}

/**
 * PATH provenance for a pane process: its exec-time PATH may carry the project's PATH so the
 * pane starts, while tmux executable resolution must keep using only the launching shell's.
 */
export function tmuxPanePathProvenanceEnvironment(): Record<string, string> {
	const trusted = trustedExportedPath();
	return { [GJC_TMUX_TRUSTED_PATH_ENV]: trusted ?? "" };
}
