import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ServerWebSocket } from "bun";
import {
	createParentCapabilityGrant,
	type ParentCapabilityAnswer,
	type ParentCapabilityChallenge,
	verifyParentCapability,
} from "../src/sdk/broker/parent-capability";
import { type IndexedSession, SessionIndex } from "../src/sdk/broker/session-index";
import { SessionSdkHost } from "../src/sdk/host/host";
import type { SdkFrame } from "../src/sdk/host/types";
import {
	credentialStoreFingerprint,
	INHERITED_CONTEXT_INSTALL_V2,
	INHERITED_PROJECT_PLUGIN_POLICY,
	type InheritedContextV2,
	isInheritedContextV1,
	isInheritedContextV2,
} from "../src/sdk/inherited-context";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();

async function fixture(
	parentFrameSupported: boolean | "legacy" = true,
	negotiatedCapabilities?: readonly string[],
	disableProjectPlugins = false,
) {
	const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-capability-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	const context: InheritedContextV2 = {
		version: 2,
		agentDir: cwd,
		auth: "persisted",
		authStore: credentialStoreFingerprint("fixture"),
		credentialRowId: 1,
		enableMcpAutoload: true,
		modelId: "fixture/model",
		tools: ["read"],
		mcpTools: {},
		readOnly: false,
		plan: false,
		processExecution: true,
		...(disableProjectPlugins ? { disableProjectPlugins: true as const } : {}),
	};
	const grant = await createParentCapabilityGrant(
		"parent-session",
		cwd,
		() => true,
		() => context,
	);
	const capability = grant.capability;
	const stateRoot = path.join(root, "state");
	const observed: SdkFrame[] = [];
	const clientHellos: SdkFrame[] = [];
	const responses: SdkFrame[] = [];
	let receive: ((connectionId: string, frame: SdkFrame) => void) | undefined;
	let challenge: (input: ParentCapabilityChallenge) => Promise<ParentCapabilityAnswer> = input => grant.verify(input);
	const sockets = new Map<string, ServerWebSocket<{ id: string }>>();
	let nextId = 0;
	const server = Bun.serve<{ id: string }>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).searchParams.get("token") !== "endpoint-secret")
				return new Response(null, { status: 401 });
			if (server.upgrade(request, { data: { id: String(++nextId) } })) return;
			return new Response(null, { status: 400 });
		},
		websocket: {
			open(socket) {
				sockets.set(socket.data.id, socket);
				socket.send(
					JSON.stringify({
						type: "hello",
						protocolVersion: 3,
						capabilities: parentFrameSupported
							? [
									"parent_capability_verify_v1",
									...(parentFrameSupported === "legacy" ? [] : [INHERITED_PROJECT_PLUGIN_POLICY]),
								]
							: [],
					}),
				);
			},
			message(socket, data) {
				const frame = JSON.parse(String(data)) as SdkFrame;
				if (frame.type === "hello") clientHellos.push(frame);
				else receive?.(socket.data.id, frame);
			},
			close(socket) {
				sockets.delete(socket.data.id);
			},
		},
	});
	const host = new SessionSdkHost({
		sessionId: "parent-session",
		stateRoot,
		token: "endpoint-secret",
		onFrame(handler) {
			receive = handler;
			return () => {
				receive = undefined;
			};
		},
		sendFrame(id, frame) {
			responses.push(frame);
			const socket = sockets.get(id);
			if (!socket) return "dropped";
			socket.send(JSON.stringify(frame));
			return "written";
		},
		onFrameAdmitted: (_id, frame) => observed.push(frame),
		onFrameAdmission: (_id, frame) => {
			observed.push(frame);
			return undefined;
		},
		onRequest: (_kind, _id, frame) => {
			observed.push(frame);
		},
		parentCapabilityVerify: input => challenge(input),
		...(negotiatedCapabilities === undefined
			? {}
			: { connectionCapabilities: () => new Set(negotiatedCapabilities) }),
	});
	await host.start();
	const endpointPath = path.join(stateRoot, "sdk", "parent-session.json");
	await Bun.write(
		endpointPath,
		JSON.stringify({
			sessionId: "parent-session",
			pid: process.pid,
			token: "endpoint-secret",
			url: `ws://127.0.0.1:${server.port}`,
		}),
	);
	const stat = await fs.stat(endpointPath);
	const row: IndexedSession = {
		sessionId: "parent-session",
		locator: { cwd, stateRoot, worktreeRoot: null },
		endpointGeneration: 7,
		pid: process.pid,
		processIncarnation: "parent-incarnation",
		endpointMtimeMs: stat.mtimeMs,
		endpointFileId: `${stat.dev}:${stat.ino}`,
		live: true,
		indexSeq: 1,
		identityProvenance: "composite",
		ambiguous: false,
		terminal: false,
	};
	const index = new SessionIndex(root);
	const rows = [row];
	const refresh = spyOn(index, "refresh").mockResolvedValue(undefined);
	const list = spyOn(index, "listSessionIdentities").mockImplementation(() => rows);
	return {
		root,
		cwd,
		grant,
		capability,
		index,
		row,
		rows,
		observed,
		clientHellos,
		responses,
		input: { ownerSessionId: "parent-session", epoch: grant.epoch, capability, cwd },
		setChallenge(next: typeof challenge) {
			challenge = next;
		},
		async dispose() {
			grant.revoke();
			await host.stop();
			server.stop(true);
			refresh.mockRestore();
			list.mockRestore();
		},
	};
}

describe("private live parent enrollment", () => {
	it("rechecks the bootstrap owner after asynchronous verification and permanently revokes retired enrollment", async () => {
		const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-retirement-"));
		let current = true;
		const grant = await createParentCapabilityGrant("parent", cwd, () => current);
		const frame = {
			ownerSessionId: "parent",
			cwd,
			nonce: "n".repeat(43),
			epoch: grant.epoch,
			capability: grant.capability,
		};
		const pending = grant.verify(frame);
		// verify has yielded to realpath; teardown occurs before its continuation.
		current = false;
		expect(await pending).toEqual({ ok: false, nonce: "", epoch: "" });
		current = true;
		expect(await grant.verify(frame)).toEqual({ ok: false, nonce: "", epoch: "" });
		expect(() => grant.capability).toThrow("Parent enrollment has been revoked.");
	});
	it("rechecks revocation after an awaited parent-context callback", async () => {
		const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-context-revoke-"));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let reads = 0;
		const grant = await createParentCapabilityGrant(
			"parent",
			cwd,
			() => true,
			async () => {
				reads += 1;
				entered.resolve();
				await release.promise;
				return {
					version: 1 as const,
					agentDir: cwd,
					auth: "persisted" as const,
					authStore: "a".repeat(64),
					enableMcpAutoload: false,
					modelId: "anthropic/claude-sonnet-4-5",
					tools: [],
					mcpTools: {},
					readOnly: false,
					plan: false,
				};
			},
		);
		const pending = grant.verify({
			ownerSessionId: "parent",
			cwd,
			nonce: "c".repeat(32),
			epoch: grant.epoch,
			capability: grant.capability,
			contextRequired: true,
		});
		await entered.promise;
		expect(reads).toBe(1);
		grant.revoke();
		release.resolve();
		expect(await pending).toEqual({ ok: false, nonce: "", epoch: "" });
		expect(() => grant.capability).toThrow("Parent enrollment has been revoked.");
	});
	it("synchronous revocation cancels a challenge already canonicalizing cwd", async () => {
		const cwd = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-revoke-flight-"));
		const grant = await createParentCapabilityGrant("parent", cwd);
		const pending = grant.verify({
			ownerSessionId: "parent",
			cwd,
			nonce: "n".repeat(43),
			epoch: grant.epoch,
			capability: grant.capability,
		});
		grant.revoke();
		expect(await pending).toEqual({ ok: false, nonce: "", epoch: "" });
	});
	it("rejects an unsupported host at hello without sending a challenge", async () => {
		const f = await fixture(false);
		try {
			await expect(verifyParentCapability(f.index, f.input)).rejects.toThrow(
				"parent capability unsupported by host",
			);
			expect(f.observed).toEqual([]);
			expect(f.responses).toEqual([]);
		} finally {
			await f.dispose();
		}
	});
	it("allows legacy enrollment but refuses context before challenging a policy-unaware parent", async () => {
		const f = await fixture("legacy");
		try {
			expect(await verifyParentCapability(f.index, f.input)).toBeDefined();
			const challenges = f.observed.length;
			await expect(verifyParentCapability(f.index, { ...f.input, contextRequired: true })).rejects.toThrow(
				"update the parent host",
			);
			expect(f.observed).toHaveLength(challenges);
		} finally {
			await f.dispose();
		}
	});
	it("verifies a non-master host and returns only its exact identity pin", async () => {
		const f = await fixture();
		try {
			expect(await verifyParentCapability(f.index, f.input)).toEqual({
				ownerSessionId: "parent-session",
				ownerKind: "parent",
				ownerEndpointGeneration: 7,
				ownerPid: process.pid,
				ownerIncarnation: "parent-incarnation",
				ownerCwd: f.cwd,
				ownerStateRoot: f.row.locator.stateRoot,
			});
			expect(f.observed).toHaveLength(1);
			expect(Object.keys(f.observed[0]!).sort()).toEqual(["id", "type"]);
			const visible = JSON.stringify({ observed: f.observed, responses: f.responses });
			expect(visible).not.toContain(f.capability);
			expect(visible).not.toContain("endpoint-secret");
		} finally {
			await f.dispose();
		}
	});

	for (const [name, changed] of [
		["wrong parent", { ownerSessionId: "other" }],
		["wrong epoch", { epoch: "a".repeat(43) }],
		["wrong capability", { capability: "a".repeat(43) }],
	] satisfies [string, Partial<{ ownerSessionId: string; epoch: string; capability: string }>][])
		it(`refuses ${name}`, async () => {
			const f = await fixture();
			try {
				expect(await verifyParentCapability(f.index, { ...f.input, ...changed })).toBeUndefined();
			} finally {
				await f.dispose();
			}
		});

	it("does not authorize a cwd escape through a symlink or sibling prefix", async () => {
		const f = await fixture();
		try {
			const sibling = `${f.cwd}-other`;
			await fs.mkdir(sibling);
			await fs.symlink(sibling, path.join(f.cwd, "escape"));
			for (const cwd of [sibling, path.join(f.cwd, "escape"), path.dirname(f.cwd)])
				expect(await verifyParentCapability(f.index, { ...f.input, cwd })).toBeUndefined();
			const child = path.join(f.cwd, "nested");
			await fs.mkdir(child);
			expect(await verifyParentCapability(f.index, { ...f.input, cwd: child })).toBeDefined();
		} finally {
			await f.dispose();
		}
	});

	it("negotiates the inherited-context version across the live parent handshake", async () => {
		const legacy = await fixture(true, []);
		try {
			const verified = await verifyParentCapability(legacy.index, {
				...legacy.input,
				contextRequired: true,
			});
			expect(verified?.context && isInheritedContextV1(verified.context)).toBe(true);
			expect("processExecution" in verified!.context!).toBe(false);
		} finally {
			await legacy.dispose();
		}

		const modern = await fixture(true, [INHERITED_CONTEXT_INSTALL_V2]);
		try {
			const verified = await verifyParentCapability(modern.index, {
				...modern.input,
				contextRequired: true,
			});
			expect(verified?.context && isInheritedContextV2(verified.context)).toBe(true);
			expect((verified!.context as InheritedContextV2).processExecution).toBe(true);
			expect(
				modern.clientHellos.some(
					frame => Array.isArray(frame.capabilities) && frame.capabilities.includes(INHERITED_CONTEXT_INSTALL_V2),
				),
			).toBe(true);
		} finally {
			await modern.dispose();
		}
	});

	it("rejects a project-plugin policy for peers that did not negotiate the extension", async () => {
		for (const negotiated of [[], [INHERITED_CONTEXT_INSTALL_V2]] as const) {
			const legacy = await fixture(true, negotiated, true);
			try {
				await expect(
					verifyParentCapability(legacy.index, {
						...legacy.input,
						contextRequired: true,
					}),
				).rejects.toThrow("unsupported_project_plugin_policy");
				const result = legacy.responses.find(frame => frame.type === "parent_capability_verify_result");
				expect(result).toMatchObject({ ok: false, error: "unsupported_project_plugin_policy" });
				expect("context" in result!).toBe(false);
				expect(JSON.stringify(legacy.responses)).not.toContain('"context"');
				expect(JSON.stringify(legacy.responses)).not.toContain("disableProjectPlugins");
			} finally {
				await legacy.dispose();
			}
		}
	});

	it("delivers a project-plugin policy to a peer that negotiated the extension", async () => {
		const modern = await fixture(true, [INHERITED_CONTEXT_INSTALL_V2, INHERITED_PROJECT_PLUGIN_POLICY], true);
		try {
			const verified = await verifyParentCapability(modern.index, {
				...modern.input,
				contextRequired: true,
			});
			expect(verified?.context && isInheritedContextV2(verified.context)).toBe(true);
			expect(verified?.context?.disableProjectPlugins).toBe(true);
			expect(
				modern.clientHellos.some(
					frame =>
						Array.isArray(frame.capabilities) && frame.capabilities.includes(INHERITED_PROJECT_PLUGIN_POLICY),
				),
			).toBe(true);
		} finally {
			await modern.dispose();
		}
	});

	it("refuses a revoked grant even while its endpoint remains live", async () => {
		const f = await fixture();
		try {
			f.grant.revoke();
			expect(await verifyParentCapability(f.index, f.input)).toBeUndefined();
			expect(() => f.grant.capability).toThrow("Parent enrollment has been revoked.");
		} finally {
			await f.dispose();
		}
	});

	for (const [name, changed] of [
		["generation", { endpointGeneration: 8 }],
		["incarnation", { processIncarnation: "replacement" }],
		["death", { live: false }],
		["ambiguity", { ambiguous: true }],
	] satisfies [string, Partial<IndexedSession>][])
		it(`refuses ${name} changing during the challenge`, async () => {
			const f = await fixture();
			try {
				f.setChallenge(async input => {
					const answer = await f.grant.verify(input);
					f.rows[0] = { ...f.row, ...changed };
					return answer;
				});
				expect(await verifyParentCapability(f.index, f.input)).toBeUndefined();
			} finally {
				await f.dispose();
			}
		});

	it("refuses duplicate effective hosts and does not disclose verifier exceptions", async () => {
		const f = await fixture();
		try {
			f.rows.push({ ...f.row });
			expect(await verifyParentCapability(f.index, f.input)).toBeUndefined();
			expect(f.observed).toHaveLength(0);
			f.rows.pop();
			f.setChallenge(async () => {
				throw new Error(f.capability);
			});
			expect(await verifyParentCapability(f.index, f.input)).toBeUndefined();
			expect(JSON.stringify(f.responses)).not.toContain(f.capability);
		} finally {
			await f.dispose();
		}
	});
});
