#!/usr/bin/env bun

// Fail a stale pull_request workflow run before it can spend runner time on the
// same head that a newer PR update already superseded. This is a defense in
// depth beside workflow concurrency: forks and stacked PRs resolve through the
// base repository's refs/pull/<number>/head, and reruns of an old attempt are
// refused because they cannot prove they validate the current PR head.

const SHA = /^[a-f0-9]{40}$/;
const PR_NUMBER = /^[1-9][0-9]*$/;
const DEFAULT_LOOKUP_TIMEOUT_MS = 60_000;

function lookupTimeoutMs(): number {
	const raw = Bun.env.GUARD_LOOKUP_TIMEOUT_MS?.trim();
	if (!raw) return DEFAULT_LOOKUP_TIMEOUT_MS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LOOKUP_TIMEOUT_MS;
}

function killLookupProcess(proc: ReturnType<typeof Bun.spawn>): void {
	if (process.platform !== "win32") {
		try {
			process.kill(-proc.pid, "SIGKILL");
			return;
		} catch {
			// Fall back to the direct child if the process group is already gone.
		}
	}
	try {
		proc.kill("SIGKILL");
	} catch {
		// The process may have exited between the timeout firing and the kill.
	}
}

function fail(message: string): never {
	console.error(`::error::${message}`);
	process.exit(1);
}

async function resolvePullRequestHead(remote: string, pullNumber: string): Promise<string> {
	const timeoutMs = lookupTimeoutMs();
	const proc = Bun.spawn(["git", "ls-remote", "--refs", remote, `refs/pull/${pullNumber}/head`], {
		cwd: Bun.env.GUARD_CWD || process.cwd(),
		env: process.env,
		stdout: "pipe",
		stderr: "pipe",
		detached: process.platform !== "win32",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killLookupProcess(proc);
	}, timeoutMs);
	let stdout: string;
	let stderr: string;
	let exitCode: number;
	try {
		[stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
	} finally {
		clearTimeout(timer);
	}
	if (timedOut) {
		throw new Error(`timed out resolving refs/pull/${pullNumber}/head from ${remote} after ${timeoutMs}ms`);
	}
	if (exitCode !== 0) {
		throw new Error(`could not resolve refs/pull/${pullNumber}/head from ${remote}: ${stderr.trim() || `git exit ${exitCode}`}`);
	}
	const lines = stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	if (lines.length !== 1) {
		throw new Error(`could not resolve a unique refs/pull/${pullNumber}/head from ${remote}`);
	}
	const fields = lines[0]!.split(/\s+/);
	if (fields.length !== 2 || fields[1] !== `refs/pull/${pullNumber}/head` || !SHA.test(fields[0]!)) {
		throw new Error(`could not parse refs/pull/${pullNumber}/head from ${remote}`);
	}
	return fields[0]!;
}

async function main(): Promise<void> {
	const eventName = Bun.env.GITHUB_EVENT_NAME?.trim();
	if (eventName && eventName !== "pull_request") {
		console.log(`Pull request supersession guard skipped for ${eventName} event.`);
		return;
	}
	const pullNumber = Bun.env.PR_NUMBER?.trim() ?? "";
	if (!PR_NUMBER.test(pullNumber)) {
		fail(`Pull request supersession guard requires a positive numeric PR_NUMBER, got '${pullNumber}'.`);
	}
	const expectedHead = Bun.env.CI_DEV_SOURCE_SHA?.trim() || Bun.env.GITHUB_HEAD_SHA?.trim() || "";
	if (!SHA.test(expectedHead)) {
		fail(`Pull request supersession guard requires an exact 40-hex source head SHA, got '${expectedHead}'.`);
	}
	const remote = Bun.env.GUARD_REMOTE?.trim() || "origin";
	let currentHead: string;
	try {
		currentHead = await resolvePullRequestHead(remote, pullNumber);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
	if (currentHead !== expectedHead) {
		fail(
			`Pull request #${pullNumber} head is now ${currentHead}; this run's head ${expectedHead} is superseded. Refusing stale validation.`,
		);
	}
	console.log(`Pull request #${pullNumber} head ${expectedHead} is current; validation continues.`);
}

if (import.meta.main) {
	await main();
}
