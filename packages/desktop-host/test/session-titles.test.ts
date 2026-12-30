import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { deflateSync } from "node:zlib";
import { registerCustomApi } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { setModelPresetRegistryDisabled } from "@gajae-code/coding-agent/config/model-preset-registry";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { type CreateAgentSessionResult, createAgentSession } from "@gajae-code/coding-agent/sdk";
import * as titleGenerator from "@gajae-code/coding-agent/utils/title-generator";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { DesktopHost } from "../src/host";
import { IMAGE_PREVIEW_BYTES } from "../src/message-projection";
import type { DesktopFrame, DesktopProject, DesktopRequest, DesktopSession, DesktopSnapshot } from "../src/protocol";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, data = Buffer.alloc(0)): Buffer {
	const name = Buffer.from(type, "ascii");
	let crc = 0xffffffff;
	for (const byte of Buffer.concat([name, data])) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
	}
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
	return Buffer.concat([length, name, data, checksum]);
}

/** A decodable 1x1 PNG with the exact requested source byte length. */
function paddedPng(byteLength: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(1, 0);
	header.writeUInt32BE(1, 4);
	header[8] = 8;
	header[9] = 2;
	const source = Buffer.concat([
		PNG_SIGNATURE,
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.alloc(4))),
		chunk("IEND"),
	]);
	return Buffer.concat([
		source.subarray(0, -12),
		chunk("ruSt", Buffer.alloc(byteLength - source.length - 12)),
		source.subarray(-12),
	]);
}

/** A decodable 0.1s mono 16-bit PCM WAV with deterministic non-trivial bytes. */
function wavBytes(): Buffer {
	const sampleRate = 8_000;
	const samples = 800;
	const data = Buffer.alloc(samples * 2);
	for (let index = 0; index < samples; index++) {
		data.writeInt16LE(Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 4_000), index * 2);
	}
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(data.length, 40);
	return Buffer.concat([header, data]);
}

describe("desktop automatic session titles", () => {
	let environment: NodeJS.ProcessEnv;
	let agentDir: string;
	const cleanups: Array<() => Promise<void>> = [];
	const spies: Array<{ mockRestore(): void }> = [];
	const releases: Array<() => void> = [];

	beforeEach(() => {
		environment = { ...process.env };
		agentDir = getAgentDir();
		process.env.GJC_DESKTOP_ISOLATED = "1";
		spies.push(vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined));
	});
	afterEach(async () => {
		try {
			for (const release of releases.splice(0)) release();
			for (const cleanup of cleanups.splice(0)) await cleanup();
		} finally {
			for (const spy of spies.splice(0)) spy.mockRestore();
			for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
			Object.assign(process.env, environment);
			setAgentDir(agentDir);
		}
	});

	async function fixture(
		inputHandler?: (text: string) => { handled?: boolean; text?: string },
		setup?: { model?: ReturnType<typeof createMockModel>; autoResize?: boolean; toolNames?: string[] },
	) {
		const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-title-")));
		const dataDir = path.join(directory, "app");
		const projectDir = path.join(directory, "project");
		await fs.mkdir(projectDir);
		await setModelPresetRegistryDisabled({ agentDir: path.join(dataDir, "agent"), disabled: true });
		const frames: DesktopFrame[] = [];
		const titlePublished = Promise.withResolvers<void>();
		const sessions: CreateAgentSessionResult[] = [];
		const extensionStarted = Promise.withResolvers<void>();
		let extensionStarts = 0;
		let host: DesktopHost;
		const createHost = () =>
			new DesktopHost({
				dataDir,
				emit: frame => {
					frames.push(frame);
					if (frame.type === "session" && frame.session.title === "Generated title") titlePublished.resolve();
				},
				createSession: async options => {
					const overrides: Partial<typeof options> = {
						extensions: [
							extension => {
								extension.on("session_start", () => {
									extensionStarts++;
									extensionStarted.resolve();
								});
								if (inputHandler) extension.on("input", event => inputHandler(event.text));
							},
						],
					};
					if (setup?.model) {
						Object.assign(overrides, {
							model: setup.model,
							systemPrompt: ["Test"],
							toolNames: setup.toolNames ?? [],
							skills: [],
							rules: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableMcpAutoload: false,
							enableLsp: false,
							skipPythonPreflight: true,
							deferOptionalModelRefresh: true,
						} satisfies Partial<typeof options>);
					}
					const result = await createAgentSession(Object.assign(options, overrides));
					if (setup?.model)
						result.session.modelRegistry.authStorage.setRuntimeApiKey(setup.model.provider, "fixture-only");
					if (setup?.autoResize === false) result.session.settings.set("images.autoResize", false);
					sessions.push(result);
					return result;
				},
			});
		host = createHost();
		cleanups.push(async () => {
			await host.close();
			await Promise.all(sessions.map(result => result.session.awaitDisposeCompletion()));
			await fs.rm(directory, { recursive: true, force: true });
		});
		const call = async <T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}) => {
			const id = crypto.randomUUID();
			await host.handle({ id, method, params } as DesktopRequest);
			const response = frames.find(frame => frame.type === "response" && frame.id === id);
			if (response?.type !== "response") throw new Error("Missing response");
			if (!response.ok) throw new Error(response.error);
			return response.result as T;
		};
		const project = await call<DesktopProject>("project.open", { path: projectDir });
		const session = await call<DesktopSession>("session.create", { projectId: project.id });
		const sdk = sessions[0]!.session;
		const restart = async () => {
			await host.close();
			await Promise.all(sessions.map(result => result.session.awaitDisposeCompletion()));
			host = createHost();
			await call("session.select", { sessionId: session.id });
		};
		return {
			call,
			project,
			session,
			sdk,
			sessions,
			extensionStarted: extensionStarted.promise,
			extensionStarts: () => extensionStarts,
			frames,
			dataDir,
			restart,
			titlePublished: titlePublished.promise,
			snapshot: () => host.snapshot(),
		};
	}

	function mockPrompt(sdk: CreateAgentSessionResult["session"], refused = false) {
		const spy = vi.spyOn(sdk, "prompt").mockImplementation(async (_text, options) => {
			if (refused) throw new Error("refused");
			await options?.onPreflightAcceptCommit?.();
		});
		spies.push(spy);
	}

	test("keeps placeholder out of transcript and persists and reopens the committed auto title", async () => {
		const h = await fixture();
		await h.extensionStarted;
		await h.call("session.select", { sessionId: h.session.id });
		expect(h.extensionStarts()).toBe(1);
		expect(h.sdk.sessionManager.getSessionName()).toBeUndefined();
		const published = Promise.withResolvers<void>();
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockImplementation(async (text, options) => {
			expect(text).toBe("first text");
			expect(options?.signal?.aborted).toBe(false);
			await h.sdk.setSessionName("Generated title", "auto");
			published.resolve();
			return { kind: "applied", title: "Generated title" };
		});
		spies.push(title);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		await published.promise;
		await h.titlePublished;
		await h.call("session.star", { sessionId: h.session.id, starred: true });
		expect(title).toHaveBeenCalledTimes(1);
		expect(h.snapshot().sessions[0]?.title).toBe("Generated title");
		expect(h.frames.some(frame => frame.type === "session" && frame.session.title === "Generated title")).toBe(true);
		expect(
			h.frames.some(frame => frame.type === "snapshot" && frame.snapshot.sessions[0]?.title === "Generated title"),
		).toBe(true);
		expect(await Bun.file(h.sdk.sessionFile!).text()).toContain('"titleSource":"auto"');
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("Generated title");
		expect(h.extensionStarts()).toBe(2);
	});

	test("real SDK generation is consumed before prompt recording and commits an auto title", async () => {
		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const h = await fixture();
		const pending = Promise.withResolvers<string | null>();
		releases.push(() => pending.resolve(null));
		const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockReturnValue(pending.promise);
		const operation = vi.spyOn(h.sdk, "generateAutoSessionTitle");
		spies.push(generator, operation);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		expect(operation).toHaveBeenCalledTimes(1);
		expect(generator).toHaveBeenCalledTimes(1);
		expect(generator.mock.calls[0]?.[0]).toBe("first text");
		expect(h.sdk.sessionManager.getSessionName()).toBeUndefined();
		pending.resolve("Generated title");
		await h.titlePublished;
		expect(h.sdk.sessionManager.getSessionName()).toBe("Generated title");
		expect(h.sdk.sessionManager.titleSource).toBe("auto");
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("Generated title");
	});

	test("old real SDK generation after host replacement cannot rename the reopened owner", async () => {
		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const h = await fixture();
		const pending = Promise.withResolvers<string | null>();
		releases.push(() => pending.resolve(null));
		const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockReturnValue(pending.promise);
		const operation = vi.spyOn(h.sdk, "generateAutoSessionTitle");
		spies.push(generator, operation);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		const signal = operation.mock.calls[0]?.[1]?.signal;
		const completion = operation.mock.results[0]!.value;
		await h.restart();
		expect(signal?.aborted).toBe(true);
		const framesBefore = h.frames.length;
		pending.resolve("Late old title");
		expect(await completion).toEqual({ kind: "skipped", reason: "stale" });
		await Promise.resolve();
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
		expect(JSON.stringify(h.frames.slice(framesBefore))).not.toContain("Late old title");
		const catalog = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
		expect(catalog.sessions[0].title).toBe("New session");
	});

	test("reopening reconciles a committed transcript title even when the catalog was never updated", async () => {
		const h = await fixture();
		await h.sdk.setSessionName("Recovered title", "auto");
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("Recovered title");
		const catalog = await Bun.file(path.join(h.dataDir, "catalog.json")).json();
		expect(catalog.sessions[0].title).toBe("Recovered title");
	});

	test("title completion while a prompt is held does not enqueue catalog I/O or affect delivery", async () => {
		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const h = await fixture();
		const generated = Promise.withResolvers<string | null>();
		const admitted = Promise.withResolvers<void>();
		const releasePrompt = Promise.withResolvers<void>();
		releases.push(
			() => generated.resolve(null),
			() => releasePrompt.resolve(),
		);
		const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockReturnValue(generated.promise);
		const prompt = vi.spyOn(h.sdk, "prompt").mockImplementation(async (_text, options) => {
			await options?.onPreflightAcceptCommit?.();
			admitted.resolve();
			await releasePrompt.promise;
		});
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const originalRename = fs.rename;
		let allowMainSave = false;
		let unexpectedWrites = 0;
		let mainWrites = 0;
		const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath) {
				if (!allowMainSave) {
					unexpectedWrites++;
					throw new Error("unexpected optional title catalog write");
				}
				mainWrites++;
			}
			return originalRename(from, to);
		});
		spies.push(generator, prompt, rename);
		const handling = h.call("prompt", { sessionId: h.session.id, text: "first text" });
		await admitted.promise;
		const before = h.snapshot();
		expect(before.sessions[0]?.status).toBe("running");
		expect(before.sessions[0]?.title).toBe("New session");
		generated.resolve("Generated title");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				h.titlePublished,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("Title publication blocked by catalog I/O")), 2_000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
		expect(h.sdk.sessionManager.getSessionName()).toBe("Generated title");
		expect(h.sdk.sessionManager.titleSource).toBe("auto");
		expect(h.snapshot().sessions[0]?.status).toBe("running");
		expect(h.snapshot().deliveries).toEqual(before.deliveries);
		expect(unexpectedWrites).toBe(0);
		allowMainSave = true;
		releasePrompt.resolve();
		await handling;
		expect(mainWrites).toBe(1);
		expect(h.snapshot().sessions[0]?.status).toBe("idle");
		expect(h.snapshot().deliveries.at(-1)?.disposition).toBe("unknown");
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("Generated title");
	});

	test("title completed after the prompt leaves a stale catalog that immediate reopen reconciles", async () => {
		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const h = await fixture();
		const generated = Promise.withResolvers<string | null>();
		releases.push(() => generated.resolve(null));
		const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockReturnValue(generated.promise);
		spies.push(generator);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		const deliveries = h.snapshot().deliveries;
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const before = await Bun.file(catalogPath).text();
		const originalRename = fs.rename;
		let unexpectedWrites = 0;
		const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(to) === catalogPath) {
				unexpectedWrites++;
				throw new Error("unexpected optional title catalog write");
			}
			return originalRename(from, to);
		});
		spies.push(rename);
		generated.resolve("Generated title");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				h.titlePublished,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("Title publication blocked by catalog I/O")), 2_000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
		expect(unexpectedWrites).toBe(0);
		expect(h.sdk.sessionManager.titleSource).toBe("auto");
		expect(await Bun.file(h.sdk.sessionFile!).text()).toContain('"titleSource":"auto"');
		expect(h.snapshot().deliveries).toEqual(deliveries);
		expect(await Bun.file(catalogPath).text()).toBe(before);
		expect(JSON.parse(before).sessions[0].title).toBe("New session");
		rename.mockRestore();
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("Generated title");
		const reconciled = await Bun.file(catalogPath).json();
		expect(reconciled.sessions[0].title).toBe("Generated title");
	});

	test("command title synchronization cannot stall forwarded or unrelated delivery", async () => {
		process.env.GJC_NO_TITLE = "1";
		const h = await fixture();
		const second = await h.call<DesktopSession>("session.create", { projectId: h.project.id });
		const secondSdk = h.sessions[1]!.session;
		await h.sdk.setSessionName("Manual SDK title", "user");
		expect(h.sdk.sessionManager.titleSource).toBe("user");
		const catalogPath = path.join(h.dataDir, "catalog.json");
		const stale = await Bun.file(catalogPath).json();
		expect(stale.sessions.find((item: { id: string }) => item.id === h.session.id).title).toBe("New session");
		const forwarded = Promise.withResolvers<void>();
		const releasePrompt = Promise.withResolvers<void>();
		const forbiddenWrite = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		releases.push(
			() => releasePrompt.resolve(),
			() => releaseWrite.resolve(),
		);
		const prompt = vi.spyOn(h.sdk, "prompt").mockImplementation(async (_text, options) => {
			await options?.onPreflightAcceptCommit?.();
			forwarded.resolve();
			await releasePrompt.promise;
		});
		mockPrompt(secondSdk);
		const originalRename = fs.rename;
		let armed = true;
		let optionalWrites = 0;
		const rename = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (armed && String(to) === catalogPath) {
				optionalWrites++;
				forbiddenWrite.resolve();
				await releaseWrite.promise;
			}
			return originalRename(from, to);
		});
		spies.push(prompt, rename);
		const command = h.call("command.run", { sessionId: h.session.id, text: "forward this text" });
		void command.catch(() => {});
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const outcome = await Promise.race([
				forwarded.promise.then(() => "forwarded"),
				forbiddenWrite.promise.then(() => "optional write"),
				command.then(
					() => "command completed",
					() => "command failed",
				),
				new Promise<string>(resolve => {
					timer = setTimeout(() => resolve("timeout"), 2_000);
				}),
			]);
			expect(outcome).toBe("forwarded");
			expect(optionalWrites).toBe(0);
			expect(h.snapshot().sessions.find(item => item.id === h.session.id)?.title).toBe("Manual SDK title");
		} finally {
			if (timer) clearTimeout(timer);
			armed = false;
			releaseWrite.resolve();
			releasePrompt.resolve();
		}
		await command;
		await h.call("prompt", { sessionId: second.id, text: "unrelated prompt" });
		expect(h.snapshot().deliveries.at(-1)?.disposition).toBe("unknown");
		expect(optionalWrites).toBe(0);
		await h.sdk.setSessionName("Reopened SDK title", "user");
		const beforeRestart = await Bun.file(catalogPath).json();
		expect(beforeRestart.sessions.find((item: { id: string }) => item.id === h.session.id).title).toBe(
			"Manual SDK title",
		);
		await h.restart();
		expect(h.snapshot().sessions.find(item => item.id === h.session.id)?.title).toBe("Reopened SDK title");
	});

	test("manual title wins when auto completion returns stale data, including literal placeholder", async () => {
		const h = await fixture();
		const gate = Promise.withResolvers<void>();
		releases.push(() => gate.resolve());
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockImplementation(async () => {
			await gate.promise;
			return { kind: "applied", title: "Old generated title" };
		});
		spies.push(title);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		await h.call("session.rename", { sessionId: h.session.id, title: "New session" });
		gate.resolve();
		await Promise.resolve();
		await h.restart();
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
	});

	test("deletion aborts the pending title synchronously and late completion cannot resurrect it", async () => {
		const h = await fixture();
		const gate = Promise.withResolvers<void>();
		releases.push(() => gate.resolve());
		let signal: AbortSignal | undefined;
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockImplementation(async (_text, options) => {
			signal = options?.signal;
			await gate.promise;
			return { kind: "applied", title: "Late title" };
		});
		spies.push(title);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		await h.call("session.delete", { sessionId: h.session.id });
		expect(signal?.aborted).toBe(true);
		gate.resolve();
		await Promise.resolve();
		expect(h.snapshot().sessions).toHaveLength(0);
	});

	test("handled input and refused preflight do not start generation", async () => {
		const h = await fixture(text => (text === "handled" ? { handled: true } : { text }));
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockResolvedValue({ kind: "failed" });
		spies.push(title);
		mockPrompt(h.sdk, true);
		await h.call("prompt", { sessionId: h.session.id, text: "handled" });
		await expect(h.call("prompt", { sessionId: h.session.id, text: "refused" })).rejects.toThrow();
		expect(title).not.toHaveBeenCalled();
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
	});

	test("local slash input does not start automatic naming", async () => {
		const h = await fixture();
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockResolvedValue({ kind: "failed" });
		const local = vi.spyOn(h.sdk, "isLocallyHandledSlashCommand").mockReturnValue(true);
		spies.push(title, local);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "/help" });
		expect(title).not.toHaveBeenCalled();
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
	});

	test("a local slash does not consume the first genuinely eligible text", async () => {
		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const h = await fixture();
		const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockResolvedValue("Generated title");
		const operation = vi.spyOn(h.sdk, "generateAutoSessionTitle");
		const local = vi.spyOn(h.sdk, "isLocallyHandledSlashCommand").mockImplementation(text => text === "/help");
		spies.push(generator, operation, local);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "/help" });
		expect(operation).not.toHaveBeenCalled();
		await h.call("prompt", { sessionId: h.session.id, text: "first real text" });
		await h.titlePublished;
		expect(operation).toHaveBeenCalledTimes(1);
		expect(generator.mock.calls[0]?.[0]).toBe("first real text");
	});

	test("a disabled or already named first admission never triggers a later generator flight", async () => {
		for (const reason of ["disabled", "named"] as const) {
			const h = await fixture();
			if (reason === "disabled") process.env.GJC_NO_TITLE = "1";
			else {
				delete process.env.GJC_NO_TITLE;
				await h.sdk.setSessionName("Manual", "user");
			}
			const generator = vi.spyOn(titleGenerator, "generateSessionTitle").mockResolvedValue("Unexpected");
			const operation = vi.spyOn(h.sdk, "generateAutoSessionTitle");
			spies.push(generator, operation);
			mockPrompt(h.sdk);
			await h.call("prompt", { sessionId: h.session.id, text: "first" });
			expect(await operation.mock.results[0]!.value).toEqual({ kind: "skipped", reason });
			delete process.env.GJC_NO_TITLE;
			await h.call("prompt", { sessionId: h.session.id, text: "second" });
			expect(operation).toHaveBeenCalledTimes(1);
			expect(generator).not.toHaveBeenCalled();
			generator.mockRestore();
			operation.mockRestore();
		}
	});

	test("title exceptions are isolated and do not expose their raw text", async () => {
		const h = await fixture();
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockRejectedValue(new Error("secret-provider-token"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		spies.push(title, error);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "first text" });
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
		expect(JSON.stringify(error.mock.calls)).not.toContain("secret-provider-token");
		expect(h.snapshot().deliveries.at(-1)?.disposition).toBe("unknown");
	});

	test("transformed input reaches the SDK and a failed title leaves delivery unchanged", async () => {
		const h = await fixture(() => ({ text: "transformed" }));
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockResolvedValue({ kind: "failed" });
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		spies.push(title, error);
		mockPrompt(h.sdk);
		await h.call("prompt", { sessionId: h.session.id, text: "original" });
		expect(title).toHaveBeenCalledTimes(1);
		expect(title.mock.calls[0]?.[0]).toBe("transformed");
		expect(h.snapshot().sessions[0]?.title).toBe("New session");
		expect(h.snapshot().deliveries.at(-1)?.disposition).toBe("unknown");
		expect(error).toHaveBeenCalledWith("Desktop automatic session title generation failed");
	});

	test("selected session keeps its inline image preview across title and snapshot frames under a shared budget", async () => {
		const promptStarted = Promise.withResolvers<void>();
		const api = "session-titles-image-test";
		const model = createMockModel({
			id: "image-model",
			provider: api,
			handler: async () => {
				promptStarted.resolve();
				return { content: ["done"] };
			},
		});
		Object.defineProperty(model, "api", { value: api });
		Object.defineProperty(model, "input", { value: ["text", "image"] });
		registerCustomApi(api, model.stream, api);
		const valid = paddedPng(135_000).toString("base64");
		const oversized = paddedPng(200_000).toString("base64");
		expect(valid.length).toBe(180_000);
		expect(valid.length).toBeLessThanOrEqual(IMAGE_PREVIEW_BYTES);
		expect(oversized.length).toBeGreaterThan(IMAGE_PREVIEW_BYTES);

		const h = await fixture(undefined, { model, autoResize: false });
		await h.extensionStarted;
		await h.call("session.create", { projectId: h.project.id });
		await h.call("session.create", { projectId: h.project.id });
		await h.call("session.select", { sessionId: h.session.id });
		const rows = h.snapshot().sessions;
		expect(rows).toHaveLength(3);
		expect(valid.length).toBeGreaterThan(Math.floor(500_000 / rows.length));

		delete process.env.GJC_NO_TITLE;
		delete process.env.PI_NO_TITLE;
		const published = Promise.withResolvers<void>();
		const title = vi.spyOn(h.sdk, "generateAutoSessionTitle").mockImplementation(async () => {
			await promptStarted.promise;
			await h.sdk.setSessionName("Generated title", "auto");
			published.resolve();
			return { kind: "applied", title: "Generated title" };
		});
		spies.push(title);

		const promptText = "describe these captures";
		const frameStart = h.frames.length;
		await h.call("prompt", {
			sessionId: h.session.id,
			text: promptText,
			attachments: [
				{ kind: "image", name: "valid.png", mimeType: "image/png", data: valid },
				{ kind: "image", name: "oversized.png", mimeType: "image/png", data: oversized },
			],
		});
		await published.promise;
		await h.titlePublished;
		const bootstrapped = await h.call<DesktopSnapshot>("bootstrap");

		const transcriptUser = h.sdk.messages.find(message => message.role === "user");
		if (!transcriptUser || !Array.isArray(transcriptUser.content)) throw new Error("Missing image prompt message");
		expect(transcriptUser.content.flatMap(part => (part.type === "image" ? [part.data] : []))).toEqual([
			valid,
			oversized,
		]);

		const hasPrompt = (session: DesktopSession) =>
			session.messages.some(message => message.role === "user" && message.text.includes(promptText));
		const expectSourcePreview = (session: DesktopSession) => {
			const message = session.messages.find(item => item.role === "user" && item.text.includes(promptText));
			if (!message) throw new Error("Expected the image prompt in this frame");
			const blocks = message.blocks ?? [];
			expect(blocks.filter(block => block.type === "image")).toEqual([
				{ type: "image", mimeType: "image/png", data: valid },
			]);
			expect(blocks.flatMap(block => (block.type === "image-unavailable" ? [block.reason] : []))).toEqual([
				"Image is too large to preview.",
			]);
			expect(JSON.stringify(session)).not.toContain(oversized);
		};

		const frames = h.frames.slice(frameStart);
		const sessionFrames = frames.filter(
			(frame): frame is Extract<DesktopFrame, { type: "session" }> =>
				frame.type === "session" && frame.session.id === h.session.id && hasPrompt(frame.session),
		);
		const snapshotFrames = frames.filter(
			(frame): frame is Extract<DesktopFrame, { type: "snapshot" }> => frame.type === "snapshot",
		);
		expect(sessionFrames.length).toBeGreaterThan(0);
		expect(
			snapshotFrames.some(frame => frame.snapshot.sessions.some(row => row.id === h.session.id && hasPrompt(row))),
		).toBe(true);

		for (const frame of sessionFrames) expectSourcePreview(frame.session);
		for (const frame of snapshotFrames) {
			const row = frame.snapshot.sessions.find(session => session.id === h.session.id && hasPrompt(session));
			if (row) expectSourcePreview(row);
		}
		const titled = sessionFrames.filter(frame => frame.session.title === "Generated title");
		expect(titled.length).toBeGreaterThan(0);
		for (const frame of titled) expectSourcePreview(frame.session);
		const titledSnapshot = snapshotFrames.find(frame =>
			frame.snapshot.sessions.some(
				row => row.id === h.session.id && row.title === "Generated title" && hasPrompt(row),
			),
		);
		if (!titledSnapshot) throw new Error("Expected a title snapshot containing the image prompt");
		expectSourcePreview(titledSnapshot.snapshot.sessions.find(row => row.id === h.session.id)!);
		const bootstrappedRow = bootstrapped.sessions.find(row => row.id === h.session.id);
		if (!bootstrappedRow) throw new Error("Expected the selected session in the bootstrap snapshot");
		expectSourcePreview(bootstrappedRow);
	});

	test("media upload binds the live owner and generation and refuses renderer paths", async () => {
		const h = await fixture();
		spies.push(
			vi.spyOn(h.sdk, "canReadVideo").mockReturnValue(true),
			vi.spyOn(h.sdk, "canReadAudio").mockReturnValue(true),
		);
		const row = h.snapshot().sessions.find(item => item.id === h.session.id);
		const writerId = row?.writerId;
		const generation = row?.controlGeneration;
		if (!writerId || generation === null || generation === undefined) throw new Error("Missing live session owner");
		const bytes = Buffer.from(Array.from({ length: 96 }, (_, index) => (index * 37 + 11) & 0xff));
		const upload = await h.call<{ uploadId: string }>("media.upload", {
			sessionId: h.session.id,
			sessionGeneration: generation,
			writerId,
			kind: "video",
			name: "clip.mp4",
			size: bytes.length,
			offset: 0,
			data: bytes.toString("base64"),
		});
		expect(Object.keys(upload)).toEqual(["uploadId"]);
		expect(upload.uploadId).toMatch(/^[0-9a-f-]{36}$/);

		await expect(
			h.call("media.upload", {
				sessionId: h.session.id,
				sessionGeneration: generation,
				writerId: "stale-writer",
				kind: "audio",
				name: "voice.wav",
				size: 1,
				offset: 0,
				data: "AA==",
			}),
		).rejects.toThrow("The session changed. Select the attachment again.");
		await expect(
			h.call("media.upload", {
				sessionId: h.session.id,
				sessionGeneration: generation + 1,
				writerId,
				kind: "audio",
				name: "voice.wav",
				size: 1,
				offset: 0,
				data: "AA==",
			}),
		).rejects.toThrow("The session changed. Select the attachment again.");
		await expect(
			h.call("media.upload", {
				sessionId: h.session.id,
				sessionGeneration: generation,
				writerId,
				kind: "video",
				name: "clip.mp4",
				size: bytes.length,
				offset: 0,
				data: bytes.toString("base64"),
				path: "/renderer-only/clip.mp4",
			}),
		).rejects.toThrow("Unknown upload field");
	});

	test("uploaded video and audio reach the real SDK as verified references with exact bytes and mixed images", async () => {
		process.env.GJC_NO_TITLE = "1";
		const model = createMockModel({
			id: "gpt-6.3-astra",
			provider: "openai",
			handler: async () => ({ content: ["done"] }),
		});
		Object.defineProperty(model, "api", { value: "openai-responses" });
		Object.defineProperty(model, "baseUrl", { value: "https://api.openai.com/v1" });
		Object.defineProperty(model, "input", { value: ["text", "image", "audio"] });
		Object.defineProperty(model, "compat", { value: { supportsVideoRead: true } });
		const h = await fixture(undefined, { model, autoResize: false, toolNames: ["read", "video_read"] });
		h.sdk.agent.streamFn = model.stream;
		spies.push(
			vi.spyOn(h.sdk, "canReadVideo").mockReturnValue(true),
			vi.spyOn(h.sdk, "canReadAudio").mockReturnValue(true),
		);
		const row = h.snapshot().sessions.find(item => item.id === h.session.id);
		const writerId = row?.writerId;
		const generation = row?.controlGeneration;
		if (!writerId || generation === null || generation === undefined) throw new Error("Missing live session owner");
		const videoBytes = Buffer.from(Array.from({ length: 137 }, (_, index) => (index * 29 + 7) & 0xff));
		const audioBytes = wavBytes();
		const imageBytes = paddedPng(4_000);
		const imageBase64 = imageBytes.toString("base64");
		const rendererPath = "/renderer-private/clip.mp4";

		const uploadVideo = await h.call<{ uploadId: string }>("media.upload", {
			sessionId: h.session.id,
			sessionGeneration: generation,
			writerId,
			kind: "video",
			name: "clip.mp4",
			size: videoBytes.length,
			offset: 0,
			data: videoBytes.toString("base64"),
		});
		const uploadAudio = await h.call<{ uploadId: string }>("media.upload", {
			sessionId: h.session.id,
			sessionGeneration: generation,
			writerId,
			kind: "audio",
			name: "voice.wav",
			size: audioBytes.length,
			offset: 0,
			data: audioBytes.toString("base64"),
		});
		expect(Object.keys(uploadVideo)).toEqual(["uploadId"]);
		expect(Object.keys(uploadAudio)).toEqual(["uploadId"]);
		expect(uploadVideo.uploadId).toMatch(/^[0-9a-f-]{36}$/);
		expect(uploadAudio.uploadId).toMatch(/^[0-9a-f-]{36}$/);

		await expect(
			h.call("prompt", {
				sessionId: h.session.id,
				text: "must not accept a renderer path",
				attachments: [{ kind: "video", name: "clip.mp4", uploadId: uploadVideo.uploadId, path: rendererPath }],
			}),
		).rejects.toThrow("Unknown attachment input field");

		const promptSpy = vi.spyOn(h.sdk, "prompt");
		spies.push(promptSpy);
		const promptText = "inspect the attached media";
		await h.call("prompt", {
			sessionId: h.session.id,
			text: promptText,
			attachments: [
				{ kind: "video", name: "clip.mp4", uploadId: uploadVideo.uploadId },
				{ kind: "audio", name: "voice.wav", uploadId: uploadAudio.uploadId },
				{ kind: "image", name: "capture.png", mimeType: "image/png", data: imageBase64 },
			],
		});

		expect(promptSpy).toHaveBeenCalledTimes(1);
		const [sdkText, rawOptions] = promptSpy.mock.calls[0] ?? [];
		expect(sdkText).toBe(promptText);
		const promptOptions = rawOptions as unknown as {
			images?: Array<{ type: string; mimeType: string; data: string }>;
			videoReferences?: Array<{
				type: string;
				videoId: string;
				mimeType: string;
				sourcePath: string;
				sourceIdentity: string;
			}>;
			audioAttachments?: Array<{ sourcePath: string; sourceIdentity: string; mimeType: string }>;
		};
		const mediaRoot = await fs.realpath(path.join(h.dataDir, "media"));
		const videoRef = promptOptions.videoReferences?.[0];
		const audioRef = promptOptions.audioAttachments?.[0];
		if (!videoRef || !audioRef) throw new Error("Prompt options did not carry media references");
		expect(promptOptions.videoReferences).toHaveLength(1);
		expect(promptOptions.audioAttachments).toHaveLength(1);
		expect(promptOptions.images?.map(({ type, mimeType, data }) => ({ type, mimeType, data }))).toEqual([
			{ type: "image", mimeType: "image/png", data: imageBase64 },
		]);

		expect(videoRef).toMatchObject({ type: "video", mimeType: "video/mp4" });
		expect(typeof videoRef.videoId).toBe("string");
		expect(typeof videoRef.sourceIdentity).toBe("string");
		expect(videoRef.sourcePath).toBe(path.join(mediaRoot, uploadVideo.uploadId, "clip.mp4"));
		expect(videoRef.sourcePath.startsWith(mediaRoot + path.sep)).toBe(true);
		expect(videoRef.sourcePath).not.toContain(rendererPath);
		expect(await fs.readFile(videoRef.sourcePath)).toEqual(videoBytes);

		expect(audioRef).toMatchObject({ mimeType: "audio/wav" });
		expect(typeof audioRef.sourceIdentity).toBe("string");
		expect(audioRef.sourcePath).toBe(path.join(mediaRoot, uploadAudio.uploadId, "voice.wav"));
		expect(audioRef.sourcePath.startsWith(mediaRoot + path.sep)).toBe(true);
		expect(audioRef.sourcePath).not.toContain(rendererPath);
		expect((await fs.readFile(audioRef.sourcePath)).equals(audioBytes)).toBe(true);

		const transcriptUser = h.sdk.messages.find(message => message.role === "user");
		if (transcriptUser?.role !== "user" || !Array.isArray(transcriptUser.content))
			throw new Error("Missing real SDK user message");
		expect(transcriptUser.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n")).toContain(
			promptText,
		);
		expect(
			transcriptUser.content.flatMap(part =>
				part.type === "image" ? [{ type: part.type, mimeType: part.mimeType, data: part.data }] : [],
			),
		).toEqual([{ type: "image", mimeType: "image/png", data: imageBase64 }]);
		expect(transcriptUser.videoReferences).toHaveLength(1);
		expect(transcriptUser.videoReferences?.[0]).toMatchObject({
			type: "video",
			videoId: videoRef.videoId,
			mimeType: "video/mp4",
			sourcePath: videoRef.sourcePath,
			sourceIdentity: videoRef.sourceIdentity,
		});
		const preparedAudio = transcriptUser.audioAttachments?.[0];
		if (!preparedAudio) throw new Error("Missing prepared audio attachment");
		expect(preparedAudio.audio_url).toBe(`data:audio/wav;base64,${audioBytes.toString("base64")}`);
		expect(preparedAudio.durationSeconds ?? 0).toBeGreaterThan(0);
		expect(JSON.stringify(transcriptUser)).not.toContain(rendererPath);
	});
});
