import * as path from "node:path";
import { getAgentDir, logger } from "@gajae-code/utils";
import { scanPublicCommand } from "../../cli/public-command-entry";
import { PublicCommandFailure, renderPublicCommandFailure } from "../../cli/public-command-errors";
import { PublicHelpError, renderPublicCommandHelp } from "../../cli/public-command-help";
import { type ModelSelectorPreflightResult, resolveModelSelectorPreflight } from "../model-selector-preflight";

function writeModelResolveResult(result: ModelSelectorPreflightResult): void {
	const base = {
		schema: "gjc.sdk.model-resolve",
		version: 1,
		ok: true,
		cache_status: result.cacheStatus,
		status: result.status,
	};
	if (result.status === "rejected") {
		throw new PublicCommandFailure({
			kind:
				result.error.code === "unknown_selector"
					? "unknown_selector"
					: result.error.code === "unknown_profile"
						? "unknown_profile"
						: "usage",
			proof: "pre-effect",
		});
	}
	const optional = {
		...(result.availability !== undefined ? { availability: result.availability } : {}),
		...(result.provider !== undefined ? { provider: result.provider } : {}),
		...(result.model !== undefined ? { model: result.model } : {}),
		...(result.canonical !== undefined ? { canonical: result.canonical } : {}),
		...(result.thinkingLevel !== undefined ? { thinking_level: result.thinkingLevel } : {}),
		...(result.profile !== undefined ? { profile: result.profile } : {}),
		...(result.fuzzy !== undefined ? { fuzzy: result.fuzzy } : {}),
		...(result.multiple !== undefined ? { multiple: result.multiple } : {}),
		...(result.candidates !== undefined ? { candidates: result.candidates } : {}),
	};
	if (result.status === "resolved") {
		process.stdout.write(`${JSON.stringify({ ...base, ...optional })}\n`);
		return;
	}
	process.stdout.write(
		`${JSON.stringify({ ...base, reason: result.reason, message: result.message, ...optional })}\n`,
	);
}

/** Dedicated inert-entry route: never discover credentials or enter ordinary CLI startup. */
export async function runSdkModelCli(argv: readonly string[]): Promise<void> {
	// Config loaders log rejected input. This dedicated process must not open log files.
	logger.setTransports({ file: false, console: false });
	const scan = scanPublicCommand("sdk", argv);
	const json = scan.mode === "json";
	let cacheStatus: "available" | "unavailable" = "unavailable";
	const cancellation = new AbortController();
	const abort = () => cancellation.abort();
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	try {
		if (scan.kind === "help") {
			process.stdout.write(renderPublicCommandHelp(scan.descriptor.command, { ...scan.help, json }).output);
			return;
		}
		const explicit = typeof scan.args.selector === "string" ? scan.args.selector : undefined;
		const profile = typeof scan.flags.profile === "string" ? scan.flags.profile : undefined;
		if (scan.kind !== "operation" || (!explicit?.trim() && !profile) || scan.descriptor.command[2] !== "resolve")
			throw new PublicCommandFailure({ kind: "usage", proof: "pre-effect" });
		const agentDir =
			typeof scan.flags["agent-dir"] === "string" ? path.resolve(scan.flags["agent-dir"]) : getAgentDir();
		const cwd = typeof scan.flags.cwd === "string" ? path.resolve(scan.flags.cwd) : process.cwd();
		const result = await resolveModelSelectorPreflight({
			selector: explicit,
			profile,
			agentDir,
			cwd,
			signal: cancellation.signal,
		});
		cacheStatus = result.cacheStatus;
		writeModelResolveResult(result);
	} catch (error) {
		const publicError =
			error instanceof PublicHelpError ? new PublicCommandFailure({ kind: "usage", proof: "pre-effect" }) : error;
		if (!(publicError instanceof PublicCommandFailure)) {
			process.stdout.write(
				`${JSON.stringify({
					schema: "gjc.sdk.model-resolve",
					version: 1,
					ok: true,
					cache_status: cacheStatus,
					status: "unverified",
					reason: cancellation.signal.aborted ? "cancelled" : "prerequisites_unavailable",
					message: cancellation.signal.aborted
						? "Resolution cancelled; retry the read-only command."
						: "Model prerequisites could not be read. Check agent directory permissions and configuration, then retry.",
				})}\n`,
			);
			return;
		}
		const failure = await renderPublicCommandFailure(publicError, { command: scan.descriptor.command, json });
		if (json) process.stdout.write(`${JSON.stringify({ ...failure.envelope, cache_status: cacheStatus })}\n`);
		else process.stderr.write(failure.stderr);
		process.exitCode = failure.exitCode;
	} finally {
		process.removeListener("SIGINT", abort);
		process.removeListener("SIGTERM", abort);
	}
}
