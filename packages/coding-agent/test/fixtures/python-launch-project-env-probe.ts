/**
 * Runs one of GJC's own `python` launches from the current (project) directory
 * the way the app does: `@gajae-code/utils/env` loads first (copying the project
 * `.env` into the process environment). The launches fail on purpose, because the
 * `python` they find only records the environment it received.
 */
import "@gajae-code/utils/env";
import { runSetupCommand } from "../../src/cli/setup-cli";
import { initTheme } from "../../src/modes/theme/theme";
import { ensureSTTDependencies } from "../../src/stt/downloader";
import { hasPythonWhisper, transcribe } from "../../src/stt/transcriber";
import { probeInsaneDependencies } from "../../src/web/insane/bridge";

switch (process.argv[2]) {
	case "setup-python":
		await initTheme(false);
		await runSetupCommand({ component: "python", flags: { check: true } });
		break;
	case "setup-stt":
		await initTheme(false);
		await runSetupCommand({ component: "stt", flags: {} });
		break;
	case "stt-ensure":
		await ensureSTTDependencies().catch(() => undefined);
		break;
	case "stt-transcribe":
		await transcribe(process.argv[3] ?? "").catch(() => undefined);
		break;
	case "stt-has-whisper": {
		// argv: bun, probe, launch, audio, python
		const found = hasPythonWhisper(process.argv[4] ?? "python3");
		await new Promise<void>(resolve => process.stdout.write(found ? "found\n" : "missing\n", () => resolve()));
		break;
	}
	case "web-fetch-probe":
		await probeInsaneDependencies();
		break;
	default:
		throw new Error(`unknown launch: ${process.argv[2]}`);
}
process.exit(0);
