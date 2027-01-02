/**
 * Check for and install updates.
 */
import { getProjectDir } from "@gajae-code/utils";
import { Args, Command, Flags } from "@gajae-code/utils/cli";
import { runManagedNotifyRecovery, runUpdateCommand } from "../cli/update-cli";
import { Settings } from "../config/settings";
import {
	isUpdateChannel,
	resolveMachineLocalUpdateChannel,
	UPDATE_CHANNELS,
	type UpdateChannel,
} from "../config/update-channel";
import { initTheme } from "../modes/theme/theme";

export interface UpdateRecoveryCommandOptions {
	retireOnly?: boolean;
	persistIntentOnly?: boolean;
	clearIntentOnly?: boolean;
	verbose?: boolean;
}

export async function runUpdateRecoveryCommand(
	recover?: (options: UpdateRecoveryCommandOptions) => Promise<void>,
	options: UpdateRecoveryCommandOptions = {},
): Promise<void> {
	const retireOnly = options.retireOnly === true;
	const clearIntentOnly = options.clearIntentOnly === true;
	const persistIntentOnly = !clearIntentOnly && options.persistIntentOnly === true;
	const verbose = options.verbose === true;
	try {
		await (
			recover ?? ((recoveryOptions: UpdateRecoveryCommandOptions) => runManagedNotifyRecovery({}, recoveryOptions))
		)({ retireOnly, persistIntentOnly, clearIntentOnly, verbose });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (persistIntentOnly || clearIntentOnly) {
			process.stderr.write(
				`${persistIntentOnly ? "Recovery intent persistence" : "Recovery intent cleanup"} failed: ${reason}.\n`,
			);
		} else {
			process.stderr.write(
				`${retireOnly ? "Pre-update daemon retirement" : "Post-update recovery"} failed: ${reason}. For each configured notification daemon (telegram, discord, or slack), manually run 'gjc daemon stop <kind> --force' and then 'gjc daemon reload <kind>', then run 'gjc notify recovery'.\n`,
			);
		}
		process.exitCode = 1;
	}
}

export default class Update extends Command {
	static description = "Check for and install updates";

	static flags = {
		force: Flags.boolean({ char: "f", description: "Force update", default: false }),
		check: Flags.boolean({ char: "c", description: "Check for updates without installing", default: false }),
		"retire-only": Flags.boolean({
			description: "Internal pre-update retirement only (update-recovery)",
			default: false,
		}),
		"persist-intent-only": Flags.boolean({
			description: "Internal pre-publication recovery intent only (update-recovery)",
			default: false,
		}),
		"clear-intent-only": Flags.boolean({
			description: "Internal rollback recovery intent cleanup only (update-recovery)",
			default: false,
		}),
		verbose: Flags.boolean({
			char: "v",
			description: "Show full update recovery detail and daemon output",
			default: false,
		}),
		channel: Flags.string({
			description: `Release channel to update from (${UPDATE_CHANNELS.join(" or ")}); defaults to the startup.updateChannel setting`,
		}),
	};

	static args = {
		action: Args.string({
			description: "Internal post-update recovery action (update-recovery)",
			required: false,
			options: ["update-recovery"],
		}),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Update);
		if (args.action === "update-recovery") {
			await runUpdateRecoveryCommand(undefined, {
				retireOnly: Boolean(flags["retire-only"]),
				persistIntentOnly: Boolean(flags["persist-intent-only"]),
				clearIntentOnly: Boolean(flags["clear-intent-only"]),
				verbose: Boolean(flags.verbose),
			});
			return;
		}
		let channel: UpdateChannel | undefined;
		if (flags.channel !== undefined) {
			if (!isUpdateChannel(flags.channel)) {
				process.stderr.write(
					`Invalid --channel "${flags.channel}". Expected one of: ${UPDATE_CHANNELS.join(", ")}.\n`,
				);
				process.exit(1);
			}
			channel = flags.channel;
		} else {
			const settings = await Settings.init({ cwd: getProjectDir() });
			// Update selection is machine-local: a project `.gjc/config.yml`
			// startup.updateChannel override must never silently pick the
			// global release channel, so read the user/global layer only and
			// fall back to the stable schema default when it is unset.
			channel = resolveMachineLocalUpdateChannel(settings);
		}
		await initTheme();
		await runUpdateCommand({ force: flags.force, check: flags.check, channel, verbose: Boolean(flags.verbose) });
	}
}
