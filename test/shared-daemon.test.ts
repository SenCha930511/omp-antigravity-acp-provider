import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { OmpAuthCoordinator, keychain, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { SessionCleanup } from "../extension/session-cleanup.ts";
import { AcpMuxServer } from "../extension/runtime/acp/shared-daemon-mux.ts";
import {
	inspectSharedDaemons,
	SharedDaemonTransport,
	stopSharedDaemons,
} from "../extension/runtime/acp/shared-daemon-client.ts";
import {
	BoundedLineSplitter,
	computeSharedDaemonKey,
	isPidAlive,
	MAX_DAEMON_HANDSHAKE_BYTES,
	MAX_PENDING_HANDSHAKES,
	resolveDaemonLockPath,
	resolveDaemonMetadataPath,
	SHARED_DAEMON_STDERR_PREFIX,
	timingSafeTokenEqual,
	type SharedDaemonMetadata,
} from "../extension/runtime/acp/shared-daemon-protocol.ts";

const BUILT_DAEMON = path.resolve(process.env.OMP_ACP_TEST_DAEMON_ENTRY ?? "extension/assets/src/acp/shared-daemon.mjs");
const FAKE_AGY = path.resolve("scripts/fake-agy.mjs");
const BUILT = fs.existsSync(BUILT_DAEMON);

interface FakePeer {
	sent: Array<Record<string, unknown>>;
	closed: boolean;
	send(line: string): boolean;
	close(): void;
}

function makePeer(): FakePeer {
	const peer: FakePeer = {
		sent: [],
		closed: false,
		send(line: string) {
			if (peer.closed) return false;
			peer.sent.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		},
		close() {
			peer.closed = true;
		},
	};
	return peer;
}

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonLines(file: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf8")
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 40): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
	assert.fail(`Condition not met within ${timeoutMs}ms`);
}

test("AcpMuxServer coalesces concurrent and late initialize requests without caching errors", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({
		writeUpstream: (line) => {
			upstream.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		},
	});
	const peerA = makePeer();
	const peerB = makePeer();
	const idA = mux.attachClient(peerA);
	const idB = mux.attachClient(peerB);

	// First attempt fails: must not cache the failure.
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: "init-b", method: "initialize", params: { protocolVersion: 1 } }));
	assert.equal(upstream.length, 1);
	const failUpId = upstream[0]!.id;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: failUpId, error: { code: -32000, message: "booting" } }));
	assert.equal(peerA.sent[0]!.id, 1);
	assert.deepEqual(peerA.sent[0]!.error, { code: -32000, message: "booting" });
	assert.equal(peerB.sent[0]!.id, "init-b");
	assert.deepEqual(peerB.sent[0]!.error, { code: -32000, message: "booting" });
	assert.equal(mux.stats().initialized, false);

	// Retry succeeds: coalesced and cached for a third late client.
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: 1 } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: "init-b-2", method: "initialize", params: { protocolVersion: 1 } }));
	assert.equal(upstream.length, 2);
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream[1]!.id, result: { protocolVersion: 1, agentInfo: { name: "agy" } } }));
	assert.deepEqual(peerA.sent[1], { jsonrpc: "2.0", id: 2, result: { protocolVersion: 1, agentInfo: { name: "agy" } } });
	assert.deepEqual(peerB.sent[1], { jsonrpc: "2.0", id: "init-b-2", result: { protocolVersion: 1, agentInfo: { name: "agy" } } });
	assert.equal(mux.stats().initialized, true);

	const peerC = makePeer();
	const idC = mux.attachClient(peerC);
	mux.handleClientLine(idC, JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: { protocolVersion: 1 } }));
	assert.equal(upstream.length, 2, "cached initialize must not hit upstream again");
	assert.deepEqual(peerC.sent[0], { jsonrpc: "2.0", id: 99, result: { protocolVersion: 1, agentInfo: { name: "agy" } } });
	mux.shutdown();
});

test("AcpMuxServer forwards stderr side-channel lines only to subscribed clients with active prompts", () => {
	const mux = new AcpMuxServer({ writeUpstream: () => true });
	const subscribed: string[] = [];
	const plain: string[] = [];
	const idA = mux.attachClient({
		send: (line) => { subscribed.push(line); return true; },
		close() {},
	}, { stderrSideChannel: true });
	const idB = mux.attachClient({
		send: (line) => { plain.push(line); return true; },
		close() {},
	});
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [] } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s2", prompt: [] } }));
	mux.broadcastStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
	assert.equal(subscribed.filter(line => line.startsWith(SHARED_DAEMON_STDERR_PREFIX)).length, 1);
	assert.equal(plain.filter(line => line.startsWith(SHARED_DAEMON_STDERR_PREFIX)).length, 0);
	mux.shutdown();
});

test("AcpMuxServer isolates updates, permissions, session/load pre-binding, and cross-client mutations", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({
		writeUpstream: (line) => {
			upstream.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		},
	});
	const peerA = makePeer();
	const peerB = makePeer();
	const idA = mux.attachClient(peerA);
	const idB = mux.attachClient(peerB);

	// Both create sessions with the same local JSON-RPC id (1).
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/a" } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/b" } }));
	assert.equal(upstream.length, 2);
	assert.notEqual(upstream[0]!.id, upstream[1]!.id);
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream[0]!.id, result: { sessionId: "sess-a" } }));
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream[1]!.id, result: { sessionId: "sess-b" } }));

	// Session updates never cross client boundaries.
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-a", update: { text: "for-a" } } }));
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-b", update: { text: "for-b" } } }));
	assert.equal(peerA.sent.filter((m) => m.method === "session/update").length, 1);
	assert.equal((peerA.sent[1]!.params as { sessionId: string }).sessionId, "sess-a");
	assert.equal(peerB.sent.filter((m) => m.method === "session/update").length, 1);
	assert.equal((peerB.sent[1]!.params as { sessionId: string }).sessionId, "sess-b");

	// Cross-client prompt and cancel targeting another client's session are blocked.
	const beforeCount = upstream.length;
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "sess-a", prompt: [] } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-a" } }));
	assert.equal(upstream.length, beforeCount, "cross-client prompt and cancel must not reach upstream");
	assert.equal((peerB.sent.at(-1)!.error as { code: number }).code, -32001);

	// Server-initiated permission request routes only to owning client with remapped ID.
	mux.handleUpstreamLine(JSON.stringify({
		jsonrpc: "2.0",
		id: "srv-perm-42",
		method: "session/request_permission",
		params: { sessionId: "sess-a", options: [] },
	}));
	const permReq = peerA.sent.at(-1)!;
	assert.equal(permReq.method, "session/request_permission");
	assert.equal(peerB.sent.filter((m) => m.method === "session/request_permission").length, 0);
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: permReq.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } }));
	assert.deepEqual(upstream.at(-1), {
		jsonrpc: "2.0",
		id: "srv-perm-42",
		result: { outcome: { outcome: "selected", optionId: "allow_once" } },
	});

	// session/load pre-binds so replayed updates before the response reach the caller, and error rolls back.
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 20, method: "session/load", params: { sessionId: "sess-replay" } }));
	const loadUpId = upstream.at(-1)!.id;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-replay", update: { replay: 1 } } }));
	assert.equal((peerB.sent.at(-1)!.params as { sessionId: string }).sessionId, "sess-replay");
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: loadUpId, error: { code: -32602, message: "not found" } }));
	// After failed load, ownership is rolled back so subsequent updates are dropped.
	const bCountAfterErr = peerB.sent.length;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-replay", update: { replay: 2 } } }));
	assert.equal(peerB.sent.length, bCountAfterErr);
	mux.shutdown();
});

test("AcpMuxServer binds a fork to its requester and closes only the requested parent", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({ writeUpstream: line => { upstream.push(JSON.parse(line)); return true; } });
	const peerA = makePeer();
	const peerB = makePeer();
	const a = mux.attachClient(peerA);
	const b = mux.attachClient(peerB);
	const send = (client: typeof a, id: number, method: string, params: Record<string, unknown>) =>
		mux.handleClientLine(client, JSON.stringify({ jsonrpc: "2.0", id, method, params }));
	const complete = (result: object) =>
		mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream.at(-1)?.id, result }));
	try {
		send(a, 1, "session/new", { cwd: "/a" });
		complete({ sessionId: "parent" });
		send(a, 2, "session/fork", { sessionId: "parent", cwd: "/a", _meta: { jetbrains: { air: { fork: { messageId: "step-4" } } } } });
		complete({ sessionId: "child" });
		assert.deepEqual(peerA.sent.at(-1), { jsonrpc: "2.0", id: 2, result: { sessionId: "child" } });

		send(b, 2, "session/close", { sessionId: "child" });
		const denied = peerB.sent.at(-1)?.error as { code?: number } | undefined;
		assert.equal(denied?.code, -32001);
		assert.equal(upstream.at(-1)?.method, "session/fork");

		send(a, 3, "session/close", { sessionId: "parent" });
		assert.deepEqual(upstream.at(-1)?.params, { sessionId: "parent" });
		complete({});
		for (const sessionId of ["parent", "child"]) {
			mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {} } }));
		}
		assert.deepEqual(peerA.sent.filter(frame => frame.method === "session/update").map(frame => frame.params), [
			{ sessionId: "child", update: {} },
		]);
		assert.equal(peerB.sent.some(frame => frame.method === "session/update"), false);
	} finally {
		mux.shutdown();
	}
});

test("a late close cannot detach a resumed session on the same shared client", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({ writeUpstream: line => { upstream.push(JSON.parse(line)); return true; } });
	const peer = makePeer();
	const client = mux.attachClient(peer);
	const send = (method: string) => {
		mux.handleClientLine(client, JSON.stringify({ jsonrpc: "2.0", id: upstream.length + 1, method, params: { sessionId: "branch" } }));
		return upstream.at(-1)!.id;
	};
	const complete = (id: unknown) => mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
	complete(send("session/resume"));
	const delayed = send("session/close");
	complete(send("session/resume"));
	complete(delayed);
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "branch", update: {} } }));
	assert.equal(peer.sent.at(-1)?.method, "session/update");
	mux.shutdown();
});

test("the shared mux routes pre-response compaction only to the proven child owner and refuses colliding IDs", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({ writeUpstream: line => { upstream.push(JSON.parse(line)); return true; } });
	const a = makePeer(), b = makePeer();
	const first = mux.attachClient(a), second = mux.attachClient(b);
	const request = (client: number, id: number) => {
		mux.handleClientLine(client, JSON.stringify({ jsonrpc: "2.0", id, method: "session/fork", params: { sessionId: `parent-${client}` } }));
		return upstream.at(-1)!.id;
	};
	const one = request(first, 1), two = request(second, 1);
	const notice = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "child",
		update: { sessionUpdate: "compaction_update", status: "completed", compactionId: "summary" } } };
	mux.handleUpstreamLine(JSON.stringify(notice));
	assert.deepEqual(a.sent, []);
	assert.deepEqual(b.sent, []);
	for (const id of [one, two]) mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "child" } }));
	assert.deepEqual(a.sent[0], notice);
	assert.equal(a.sent[1]?.id, 1);
	assert.ok(b.sent[0]?.error);
	mux.handleUpstreamLine(JSON.stringify(notice));
	assert.deepEqual(a.sent.at(-1), notice);
	assert.equal(b.sent.some(frame => frame.method === "session/update"), false);
	mux.shutdown();
});

test("AcpMuxServer disconnect cancels active prompts, closes owned sessions, and cancels orphan requests", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({
		writeUpstream: (line) => {
			upstream.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		},
	});
	const peerA = makePeer();
	const peerB = makePeer();
	const idA = mux.attachClient(peerA);
	const idB = mux.attachClient(peerB);

	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/a" } }));
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream.at(-1)!.id, result: { sessionId: "sess-a" } }));
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/b" } }));
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream.at(-1)!.id, result: { sessionId: "sess-b" } }));

	// Client A starts a prompt, receives a pending permission request, and also has an in-flight session/new.
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "sess-a", prompt: [] } }));
	mux.handleUpstreamLine(JSON.stringify({
		jsonrpc: "2.0",
		id: "perm-orphan",
		method: "session/request_permission",
		params: { sessionId: "sess-a" },
	}));
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: "/a2" } }));
	const inflightNewId = upstream.at(-1)!.id;

	const beforeDisconnect = upstream.length;
	mux.disconnectClient(idA);
	const emitted = upstream.slice(beforeDisconnect);

	assert.ok(emitted.some((m) => m.id === "perm-orphan" && (m.result as { outcome?: { outcome?: string } })?.outcome?.outcome === "cancelled"));
	assert.ok(emitted.some((m) => m.method === "session/cancel" && (m.params as { sessionId?: string })?.sessionId === "sess-a"));
	assert.ok(emitted.some((m) => m.method === "session/close" && (m.params as { sessionId?: string })?.sessionId === "sess-a"));

	// Late response for Client A's in-flight session/new immediately sends detached session/close.
	const beforeLateNew = upstream.length;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: inflightNewId, result: { sessionId: "sess-late-orphan" } }));
	assert.ok(upstream.slice(beforeLateNew).some((m) => m.method === "session/close" && (m.params as { sessionId?: string })?.sessionId === "sess-late-orphan"));

	// Late response for a disconnected client's pre-bound session/load must not close a session reacquired by Peer B.
	const peerC = makePeer();
	const idC = mux.attachClient(peerC);
	mux.handleClientLine(idC, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "sess-reacquire" } }));
	const cLoadId = upstream.at(-1)!.id;
	mux.disconnectClient(idC);
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: "sess-reacquire" } }));
	const bLoadId = upstream.at(-1)!.id;
	const beforeStaleLoadReply = upstream.length;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: cLoadId, result: {} }));
	assert.equal(upstream.slice(beforeStaleLoadReply).length, 0, "stale load reply must not close a reacquired session");
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: bLoadId, result: {} }));

	// Peer B remains untouched and owns both sess-b and sess-reacquire.
	assert.equal(peerB.closed, false);
	assert.equal(mux.stats().clients, 1);
	assert.equal(mux.stats().sessions, 2);
	mux.shutdown();
});

test("AcpMuxServer stale detached close does not clear a session reacquired by another client", () => {
	const upstream: Array<Record<string, unknown>> = [];
	const mux = new AcpMuxServer({
		writeUpstream: (line) => {
			upstream.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		},
	});
	const peerA = makePeer();
	const peerB = makePeer();
	const idA = mux.attachClient(peerA);
	const idB = mux.attachClient(peerB);

	// A creates a session, then disconnects. The mux sends a detached close.
	mux.handleClientLine(idA, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/a" } }));
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream.at(-1)!.id, result: { sessionId: "sess-reacquire" } }));
	mux.disconnectClient(idA);
	const closeId = upstream.at(-1)!.id;

	// B pre-binds the same session before the detached close response arrives.
	mux.handleClientLine(idB, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "sess-reacquire" } }));
	const loadId = upstream.at(-1)!.id;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: closeId, result: {} }));

	// The stale close response must not delete B's ownership.
	const beforeUpdate = peerB.sent.length;
	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-reacquire", update: { replay: 1 } } }));
	assert.equal(peerB.sent.length, beforeUpdate + 1, "reacquired session must still route to its new owner");
	assert.equal((peerB.sent.at(-1)!.params as { sessionId: string }).sessionId, "sess-reacquire");

	mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: loadId, result: {} }));
	mux.shutdown();
});

test("isolation key separates security-sensitive environments and never exposes secrets", () => {
	const base = {
		stateDir: "/tmp/state-a",
		command: "/usr/bin/agy",
		args: ["acp"],
		env: {
			GEMINI_HOME: "/tmp/home-a",
			GEMINI_API_KEY: "AIza-super-secret-token",
			HTTPS_PROXY: "http://user:pass@proxy.local:8080",
		} as NodeJS.ProcessEnv,
	};
	const keyBase = computeSharedDaemonKey(base);
	assert.equal(keyBase.length, 24);
	assert.doesNotMatch(keyBase, /AIza|pass/);
	assert.equal(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, stateDir: "/tmp/state-b" }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, args: ["acp", "--other"] }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS: "1" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, GEMINI_HOME: "/tmp/home-b" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, HOME: "/tmp/user-b" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, USERPROFILE: "C:\\Users\\b" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, AGY_CLI_DISABLE_AUTO_UPDATE: "false" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, credential: "key:aaa" }));
	assert.notEqual(
		computeSharedDaemonKey({ ...base, credential: "key:aaa" }),
		computeSharedDaemonKey({ ...base, credential: "key:bbb" }),
	);
	assert.equal(
		computeSharedDaemonKey({ ...base, credential: undefined }),
		computeSharedDaemonKey({ ...base, credential: "managed" }),
	);
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, GEMINI_API_KEY: "AIza-different" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, AGY_ACP_FORCE_FILE_STORAGE: "1" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, HTTPS_PROXY: "http://proxy2.local:8080" } }));
	assert.notEqual(keyBase, computeSharedDaemonKey({ ...base, env: { ...base.env, SSL_CERT_FILE: "/etc/ssl/custom.pem" } }));

	assert.equal(timingSafeTokenEqual("abc", "abc"), true);
	assert.equal(timingSafeTokenEqual("abc", "abd"), false);
	assert.equal(timingSafeTokenEqual("abc", "abcd"), false);
	assert.equal(timingSafeTokenEqual("", ""), false);

	// BoundedLineSplitter preserves pipelined frames and enforces max length.
	const lines: string[] = [];
	let oversized = false;
	const splitter = new BoundedLineSplitter(32, (line) => lines.push(line), () => { oversized = true; });
	splitter.push(Buffer.from('{"a":1}\r\n{"b":2}\n{"c":'));
	splitter.push(Buffer.from("3}\n"));
	assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
	assert.equal(oversized, false);
	splitter.push(Buffer.from("x".repeat(40)));
	assert.equal(oversized, true);
});

async function daemonFixture(t: TestContext, mode: "wire" | "tree" | "long" = "wire") {
	const stateDir = makeTempDir(`omp-daemon-${mode === "long" ? "s".repeat(80) : mode}-`);
	const descendantFile = path.join(stateDir, "descendant");
	// Unlike fake-agy, this agent and its child deliberately outlive stdin EOF.
	// The timers are exit backstops for real subprocesses, not sleeps in the test.
	const tree = `
		const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"],
			{ stdio: "ignore", windowsHide: true });
		require("node:fs").writeFileSync(process.argv[1], String(child.pid));
		setTimeout(() => {}, 60000);
	`;
	const options = {
		cwd: process.cwd(),
		...(mode === "tree" ? { command: process.execPath, args: ["-e", tree, descendantFile] } : { entryPath: FAKE_AGY }),
		...(mode === "long" && process.platform !== "win32" ? { env: { ...process.env, TMPDIR: stateDir } } : {}),
	};
	const clients: SharedDaemonTransport[] = [];
	const connect = () => {
		const client = new SharedDaemonTransport(options, { stateDir, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false });
		clients.push(client);
		return client;
	};
	t.after(async () => {
		for (const client of clients) await client.close();
		await stopSharedDaemons(stateDir);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	const attach = async () => {
		const client = connect();
		await waitUntil(() => Boolean(client.pid) || !client.alive, 12_000);
		assert.ok(client.pid, client.stderrTail);
		return client;
	};
	const peer = await attach();
	const [status] = await inspectSharedDaemons(stateDir);
	assert.equal(status?.pid, peer.pid);
	const file = resolveDaemonMetadataPath(stateDir, status!.key);
	const read = () => JSON.parse(fs.readFileSync(file, "utf8")) as SharedDaemonMetadata;
	const write = (record: SharedDaemonMetadata) => fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
	return { stateDir, peer, connect, attach, file, read, write, meta: read(), descendantFile };
}

test("aborting or timing out during locked attach leaves the existing peer and its daemon intact", { skip: !BUILT }, async (t) => {
	const { stateDir, peer, connect, meta, read, write } = await daemonFixture(t);
	const lock = resolveDaemonLockPath(stateDir, meta.key);
	let attempts = 0;
	const sockets = new Set<net.Socket>();
	const stalled = net.createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		socket.once("data", () => {
			// Fail the lock-free attempt, then hold the locked handshake open.
			if (++attempts % 2 === 1) socket.destroy();
		});
	});
	stalled.listen(0, "127.0.0.1");
	await once(stalled, "listening");
	const address = stalled.address() as net.AddressInfo;
	try {
		write({ ...meta, transport: "tcp", host: "127.0.0.1", port: address.port });
		const cancelled = connect();
		await waitUntil(() => attempts === 2);
		assert.ok(fs.existsSync(lock));
		await cancelled.close();
		await waitUntil(() => !fs.existsSync(lock));
		assert.equal(read().token, meta.token);
		assert.ok(isPidAlive(meta.pid) && isPidAlive(meta.upstreamPid));

		// Exercise the real socket deadline while the other process serves a peer.
		const delayed = connect();
		await waitUntil(() => !delayed.alive || Boolean(delayed.pid), 10_000);
		assert.match(delayed.stderrTail, /timed out connecting/i);
		assert.equal(read().token, meta.token);
	} finally {
		for (const socket of sockets) socket.destroy();
		const closed = once(stalled, "close");
		stalled.close();
		await closed;
		write(meta);
	}
	assert.ok(peer.alive && isPidAlive(meta.upstreamPid));
	const [live] = await inspectSharedDaemons(stateDir);
	assert.equal(live?.pid, meta.pid);
	assert.equal(live?.clients, 1);
});

test("recovery and logout never signal reused PIDs or escalate without a start identity", { skip: !BUILT }, async (t) => {
	const { stateDir, meta, file, write, attach } = await daemonFixture(t);
	await stopSharedDaemons(stateDir);
	const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
		detached: true, stdio: "ignore", windowsHide: true,
	});
	t.after(async () => {
		if (unrelated.exitCode === null && unrelated.signalCode === null) {
			const exited = once(unrelated, "exit");
			unrelated.kill("SIGKILL");
			await exited.catch(() => {});
		}
	});
	await once(unrelated, "spawn");
	const stale = {
		...meta, pid: unrelated.pid!, upstreamPid: unrelated.pid!,
		daemonStartId: `previous-${meta.daemonStartId}`, upstreamStartId: `previous-${meta.upstreamStartId}`,
	};
	write({ ...stale, daemonStartId: undefined, upstreamStartId: undefined });
	await assert.rejects(stopSharedDaemons(stateDir), /cannot verify.*identity/i);
	assert.ok(fs.existsSync(file) && isPidAlive(unrelated.pid));

	write(stale);
	assert.equal(await stopSharedDaemons(stateDir), 0);
	assert.ok(!fs.existsSync(file) && isPidAlive(unrelated.pid));
	write(stale);
	const next = await attach();
	assert.notEqual(next.pid, unrelated.pid);
	assert.ok(isPidAlive(unrelated.pid));
});

for (const operation of ["recovery", "logout"] as const) {
	test(`${operation} reaps the detached upstream and its descendant on forced cleanup`, { skip: !BUILT }, async (t) => {
		const { stateDir, meta, file, write, attach, descendantFile } = await daemonFixture(t, "tree");
		await waitUntil(() => fs.existsSync(descendantFile) && Number(fs.readFileSync(descendantFile, "utf8")) > 0);
		const descendant = Number(fs.readFileSync(descendantFile, "utf8"));
		assert.ok(isPidAlive(descendant));
		if (operation === "recovery") {
			process.kill(meta.pid, "SIGKILL");
			await waitUntil(() => !isPidAlive(meta.pid));
			assert.ok(isPidAlive(meta.upstreamPid));
			assert.deepEqual(await inspectSharedDaemons(stateDir), []);
			assert.ok(fs.existsSync(file), "status must not discard the orphan's ownership record");
			const next = await attach();
			assert.notEqual(next.upstreamPid, meta.upstreamPid);
		} else {
			// Reject the cooperative stop, forcing verified tree escalation.
			write({ ...meta, token: `${meta.token}x` });
			assert.equal(await stopSharedDaemons(stateDir), 1);
			assert.equal(fs.existsSync(file), false);
		}
		assert.equal(isPidAlive(meta.pid), false);
		await waitUntil(() => !isPidAlive(meta.upstreamPid) && !isPidAlive(descendant));
	});
}

function openSocket(t: TestContext, meta: SharedDaemonMetadata): net.Socket {
	const socket = meta.socketPath ? net.createConnection(meta.socketPath) : net.createConnection(meta.port!, meta.host);
	socket.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code !== "ECONNRESET") throw error;
	});
	t.after(() => { socket.destroy(); });
	return socket;
}

test("pre-auth frames are bounded without losing a large pipelined ACP request after authentication", { skip: !BUILT }, async (t) => {
	const { meta } = await daemonFixture(t);
	const oversized = openSocket(t, meta);
	oversized.write("x".repeat(MAX_DAEMON_HANDSHAKE_BYTES));
	oversized.write("x"); // No newline: reject before the five-second handshake timer.
	await waitUntil(() => oversized.destroyed, 2_000);

	const socket = openSocket(t, meta);
	let reply = "";
	socket.setEncoding("utf8").on("data", (chunk) => { reply += chunk; });
	const hello = { muxAuth: meta.token, version: meta.version };
	const request = { jsonrpc: "2.0", id: 42, method: "initialize", params: { protocolVersion: 1, padding: "x".repeat(8192) } };
	socket.write(`${JSON.stringify(hello)}\n${JSON.stringify(request)}\n`);
	await waitUntil(() => reply.split("\n").length >= 3 || socket.destroyed);
	const [auth, response] = reply.trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(auth.muxAuth, true);
	assert.equal(response.id, 42);
	assert.equal(response.result.protocolVersion, 1);
});

test("pending handshakes are capped and release capacity without displacing authenticated peers", { skip: !BUILT }, async (t) => {
	const { stateDir, meta } = await daemonFixture(t);
	const pending = Array.from({ length: MAX_PENDING_HANDSHAKES }, () => openSocket(t, meta));
	try {
		await Promise.all(pending.map((socket) => once(socket, "connect")));
		const overflow = openSocket(t, meta);
		await waitUntil(() => overflow.destroyed, 2_000);
		assert.ok(pending.every((socket) => !socket.destroyed));
		pending[0]!.destroy();
		await waitUntil(async () => (await inspectSharedDaemons(stateDir))[0]?.clients === 1, 2_000);
	} finally {
		for (const socket of pending) socket.destroy();
	}
});

test("long paths use a private random short socket on POSIX and loopback only on Windows", { skip: !BUILT }, async (t) => {
	const { stateDir, meta, attach, read } = await daemonFixture(t, "long");
	if (process.platform === "win32") {
		assert.equal(meta.transport, "tcp");
		assert.equal(meta.host, "127.0.0.1");
		assert.equal(meta.socketPath, undefined);
		return;
	}
	assert.equal(meta.transport, "unix");
	const socket = meta.socketPath!;
	const dir = path.dirname(socket);
	const stat = fs.lstatSync(dir);
	assert.ok(stat.isDirectory() && stat.uid === process.geteuid!());
	assert.equal(stat.mode & 0o777, 0o700);
	assert.ok(Buffer.byteLength(socket) <= 96);
	assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
	assert.ok(!socket.includes(meta.key));
	await stopSharedDaemons(stateDir);
	assert.equal(fs.existsSync(dir), false);
	await attach();
	const replacement = read().socketPath!;
	assert.notEqual(path.basename(replacement), path.basename(socket));
	assert.notEqual(path.dirname(replacement), dir);
});

test("shared daemon multiplexes concurrent TierConnections over one fake-agy process with session isolation", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-wire-");
	const logFile = path.join(stateDir, "fake-agy.log");

	const updatesA: string[] = [];
	const updatesB: string[] = [];
	const sharedDaemon = {
		stateDir,
		idleTimeoutMs: 60_000,
		daemonEntryPath: BUILT_DAEMON,
		fallbackToDirect: false,
	};
	const env = { ...process.env, FAKE_AGY_LOG: logFile };

	const clientA = new TierConnection({
		cwd: process.cwd(),
		entryPath: FAKE_AGY,
		env,
		sharedDaemon,
		handlers: {
			onUpdate: (notification) => {
				if (notification.update.sessionUpdate === "agent_message_chunk" && notification.update.content.type === "text") {
					updatesA.push(`${notification.sessionId}:${notification.update.content.text}`);
				}
			},
		},
	});
	const clientB = new TierConnection({
		cwd: process.cwd(),
		entryPath: FAKE_AGY,
		env,
		sharedDaemon,
		handlers: {
			onUpdate: (notification) => {
				if (notification.update.sessionUpdate === "agent_message_chunk" && notification.update.content.type === "text") {
					updatesB.push(`${notification.sessionId}:${notification.update.content.text}`);
				}
			},
		},
	});
	t.after(async () => {
		await clientA.close().catch(() => undefined);
		await clientB.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	// Concurrent initialization shares one daemon and one upstream process.
	await Promise.all([clientA.initialize(), clientB.initialize()]);
	assert.equal(clientA.process.shared, true);
	assert.equal(clientB.process.shared, true);
	assert.ok(clientA.process.pid && clientA.process.pid > 0);
	assert.equal(clientA.process.pid, clientB.process.pid, "both clients must share the same daemon PID");

	const [sessionA, sessionB] = await Promise.all([
		clientA.newSession(stateDir),
		clientB.newSession(stateDir),
	]);
	assert.notEqual(sessionA.sessionId, sessionB.sessionId);

	// Concurrent prompts stream strictly to their owning client (clientA also
	// exercises TierConnection's automatic max_tokens continuation loop).
	const [respA, respB] = await Promise.all([
		clientA.prompt({ sessionId: sessionA.sessionId, prompt: [{ type: "text", text: "MAX_TOKENS_TEST" }] }),
		clientB.prompt({ sessionId: sessionB.sessionId, prompt: [{ type: "text", text: "hello" }] }),
	]);
	assert.equal(respA.stopReason, "end_turn");
	assert.equal(respB.stopReason, "end_turn");
	assert.deepEqual(updatesA, [`${sessionA.sessionId}:PARTIAL`, `${sessionA.sessionId}:CONTINUED`]);
	assert.deepEqual(updatesB, [`${sessionB.sessionId}:FAKE_OK`]);
	const statuses = await inspectSharedDaemons(stateDir);
	assert.equal(statuses.length, 1);
	assert.equal(statuses[0]!.pid, clientA.process.pid);
	assert.equal(statuses[0]!.clients, 2);
	assert.equal(statuses[0]!.sessions, 2);
	assert.equal(statuses[0]!.initialized, true);

	// Verify only ONE fake-agy process started and initialize ran once.
	const events = readJsonLines(logFile);
	assert.equal(events.filter((e) => e.event === "start").length, 1, "only one upstream process may be spawned");
	assert.equal(events.filter((e) => e.event === "method" && e.name === "initialize").length, 1, "initialize must be coalesced");

	// Closing clientA keeps clientB alive on the same daemon.
	await clientA.close();
	assert.equal(clientA.process.alive, false);
	assert.equal(clientB.process.alive, true);
	await waitUntil(async () => {
		const live = await inspectSharedDaemons(stateDir);
		return live.length === 1 && live[0]!.clients === 1 && live[0]!.sessions === 1;
	});

	const respB2 = await clientB.prompt({
		sessionId: sessionB.sessionId,
		prompt: [{ type: "text", text: "Continue exactly where your previous output stopped" }],
	});
	assert.equal(respB2.stopReason, "end_turn");
	assert.deepEqual(updatesB, [`${sessionB.sessionId}:FAKE_OK`, `${sessionB.sessionId}:CONTINUED`]);

	const daemonPid = clientB.process.pid!;
	const upstreamPid = (clientB.process as SharedDaemonTransport).upstreamPid;
	const stopped = await stopSharedDaemons(stateDir);
	assert.equal(stopped, 1);
	assert.equal(isPidAlive(daemonPid), false);
	if (upstreamPid) assert.equal(isPidAlive(upstreamPid), false);
	assert.deepEqual(await inspectSharedDaemons(stateDir), []);
});

async function sharedForkFixture(t: TestContext, holdClose = false) {
	// Match cleanup's native realpath, including expanded Windows short names.
	const stateDir = await fs.promises.realpath(makeTempDir("omp-shared-fork-"));
	const acpDir = path.join(stateDir, "acp");
	const log = path.join(stateDir, "wire.log");
	const sharedDaemon = { stateDir, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false };
	let hostAlive = true;
	let upstreamPid: number | undefined;
	const cleanup = new SessionCleanup(stateDir, acpDir, Date.now,
		pid => pid === process.pid ? hostAlive : pid === upstreamPid && isPidAlive(pid));
	const env = { ...process.env, FORK_TIER_LOG: log, ...(holdClose && { FORK_TIER_HOLD_CLOSE: "1" }) };
	const options = {
		cwd: stateDir, entryPath: path.resolve("test/fixtures/fork-tier-wire-agent.mjs"), env,
		sharedDaemon, ompNativeTools: "disabled" as const, ompUsageMode: "off" as const, operationTimeoutMs: 2_000,
	};
	const a = new TierConnection({ ...options, ompCleanup: cleanup });
	const b = new TierConnection(options);
	t.after(async () => {
		await Promise.all([a.close(), b.close()]);
		await cleanup.stop();
		await stopSharedDaemons(stateDir);
		fs.rmSync(stateDir, { recursive: true, force: true });
	});
	await Promise.all([a.initialize(), b.initialize()]);
	assert.equal(a.process.shared, true);
	assert.equal(a.process.pid, b.process.pid);
	upstreamPid = "upstreamPid" in b.process && typeof b.process.upstreamPid === "number" ? b.process.upstreamPid : undefined;
	assert.ok(upstreamPid);
	const { sessionId: parent } = await a.newSession(stateDir);
	const dir = path.join(acpDir, "conversations");
	fs.mkdirSync(dir, { recursive: true });
	const oldFile = path.join(dir, `${parent}.db`);
	fs.writeFileSync(oldFile, "parent");
	const fork = async (includeSystemPrompt = true) => {
		a.setOmpSystemInstructions("Updated fork instructions");
		return (await a.forkSession({ sessionId: parent, cwd: stateDir, mcpServers: [], messageId: "step-4", includeSystemPrompt })).sessionId;
	};
	const promptPeer = async () => {
		const other = await b.newSession(stateDir);
		assert.equal((await b.prompt({ sessionId: other.sessionId, prompt: [] })).stopReason, "end_turn");
	};
	return { a, cleanup, fork, parent, log, oldFile, promptPeer, upstreamPid, hostExited: () => { hostAlive = false; } };
}

test("shared fork sends both metadata namespaces and releases upstream protection after successful unload", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t);
	const v1 = await f.fork(false);
	const v2 = await f.fork(true);
	const forks = readJsonLines(f.log).filter(frame => frame.method === "session/fork");
	assert.equal(forks.length, 2);
	const [withoutAppend, withAppend] = forks.map(frame => {
		const params = frame.params as {
			sessionId: string;
			_meta: { jetbrains: unknown; antigravity: { enabledTools: unknown; systemPrompt?: { append: string } } };
		};
		assert.equal(params.sessionId, f.parent);
		assert.deepEqual(params._meta.jetbrains, { air: { fork: { messageId: "step-4" } } });
		assert.deepEqual(params._meta.antigravity.enabledTools, []);
		return params._meta.antigravity.systemPrompt?.append;
	});
	assert.equal(withoutAppend, undefined);
	assert.match(withAppend ?? "", /Updated fork instructions/);

	await f.a.protectSupersededSharedSession(f.parent);
	assert.equal(await f.a.closeSupersededSession(f.parent), true);
	await f.a.retireForReplacement("chat", f.parent);
	assert.ok(fs.existsSync(f.oldFile), "unloaded data is retained until replacement confirmation");
	await f.a.confirmReplacement("chat", v2);
	await f.cleanup.collect();
	assert.equal(fs.existsSync(f.oldFile), false, "successful unload releases both leases");
	assert.equal((await f.a.prompt({ sessionId: v1, prompt: [] })).stopReason, "end_turn");
	await f.promptPeer();
});

test("shared unload and reattach reacquire protection without retiring a historical branch", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t);
	const child = await f.fork();
	await f.a.protectSupersededSharedSession(f.parent);
	assert.equal(await f.a.closeSupersededSession(f.parent), true);
	await f.a.releaseUnloadedSession(f.parent);
	await f.cleanup.collect();
	assert.equal(f.cleanup.status().active, 1, "the active child is the only loaded session");
	await f.a.resumeSession(f.parent, path.dirname(f.log), [], undefined, undefined, false);
	const resume = readJsonLines(f.log).find(frame => frame.method === "session/resume");
	assert.ok(resume);
	assert.ok(resume.params && typeof resume.params === "object" && "_meta" in resume.params);
	const meta = resume.params._meta;
	assert.ok(meta && typeof meta === "object" && "antigravity" in meta);
	const routing = meta.antigravity;
	assert.ok(routing && typeof routing === "object" && !("systemPrompt" in routing));
	await f.cleanup.collect();
	assert.equal(f.cleanup.status().active, 2);
	// A late release from the original unload cannot drop this load's protection.
	await f.a.releaseUnloadedSession(f.parent);
	await f.cleanup.confirm("chat", child);
	assert.ok(fs.existsSync(f.oldFile));
	assert.equal(f.cleanup.status().active, 2);
	assert.equal((await f.a.prompt({ sessionId: f.parent, prompt: [] })).stopReason, "end_turn");
	await f.promptPeer();
});

test("shared close timeout leaves upstream protection and does not close the active child", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t, true);
	const child = await f.fork();
	await f.a.protectSupersededSharedSession(f.parent);
	assert.equal(await f.a.closeSupersededSession(f.parent, 20), false);
	await f.a.releaseUnloadedSession(f.parent);
	assert.equal((await f.a.prompt({ sessionId: child, prompt: [] })).stopReason, "end_turn");
	await f.a.close();
	f.hostExited();
	await f.cleanup.collect();
	assert.equal(f.cleanup.status().active, 1);
	assert.ok(fs.existsSync(f.oldFile));
	await f.promptPeer();
});

test("unpublished shared children are pinned on close timeout even before parent handoff", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t, true);
	const child = await f.fork();
	const file = path.join(path.dirname(f.oldFile), `${child}.db`);
	fs.writeFileSync(file, "unpublished");
	assert.equal(await f.a.closeSupersededSession(child, 20), false);
	await f.a.discardSession(child);
	await f.a.close();
	f.hostExited();
	await f.cleanup.collect();
	assert.ok(fs.existsSync(file), "an unconfirmed unload must still be protected by the upstream, even after client exit");
	await f.promptPeer();
});

test("shared cleanup refuses to protect a superseded session without upstream PID", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t);
	assert.ok(f.a.hasCleanupRegistry());
	t.mock.getter(f.a.process as SharedDaemonTransport, "upstreamPid", () => undefined);
	await assert.rejects(f.a.protectSupersededSharedSession(f.parent), /upstream PID/i);
	await assert.rejects(f.a.resumeSession("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", path.dirname(f.log)), /upstream PID/i);
	assert.equal(readJsonLines(f.log).some(frame => frame.method === "session/resume"), false);
	assert.ok(fs.existsSync(f.oldFile));
	await f.promptPeer();
});

test("shared lease lock contention fails closed without retiring the parent", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t);
	const child = await f.fork();
	const dir = path.dirname(f.log);
	const registry = fs.readdirSync(dir).find(name => /^cleanup-sessions-.*\.json$/.test(name));
	assert.ok(registry);
	const lock = path.join(dir, `${registry}.lock`);
	let lockClock = 0;
	f.cleanup["acquireRetry"] = { now: () => lockClock, sleep: async ms => { lockClock += ms + 5_000; } };
	fs.mkdirSync(lock);
	try {
		await assert.rejects(f.a.protectSupersededSharedSession(f.parent), /Timed out acquiring the ACP cleanup lease/);
	} finally {
		fs.rmdirSync(lock);
	}
	assert.equal(await f.a.closeSupersededSession(child), true);
	await f.a.discardSession(child);
	assert.ok(fs.existsSync(f.oldFile));
	assert.equal((await f.a.prompt({ sessionId: f.parent, prompt: [] })).stopReason, "end_turn");
});

test("shared upstream lease survives disconnection during close and pins files after host exit", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t, true);
	const child = await f.fork();
	await f.a.protectSupersededSharedSession(f.parent);
	const closing = f.a.closeSupersededSession(f.parent);
	await waitUntil(() => readJsonLines(f.log).some(frame => frame.method === "session/close"));
	await f.a.process.close();
	assert.equal(await closing, false);
	await f.a.retireForReplacement("chat", f.parent);
	await f.a.confirmReplacement("chat", child);
	f.hostExited();
	await f.cleanup.collect();
	assert.ok(isPidAlive(f.upstreamPid));
	assert.ok(fs.existsSync(f.oldFile), "the surviving upstream PID still protects the retired parent");
	await f.promptPeer();
	await stopSharedDaemons(path.dirname(f.log));
	await f.cleanup.collect();
	assert.equal(fs.existsSync(f.oldFile), false, "no lease protects a retired parent after the upstream exits");
});

test("abandoning an unpublished shared fork releases only the unused upstream lease", { skip: !BUILT }, async t => {
	const f = await sharedForkFixture(t);
	const child = await f.fork();
	await f.a.protectSupersededSharedSession(f.parent);
	assert.equal(await f.a.closeSupersededSession(child), true);
	await f.a.discardSession(child);
	await f.a.releaseSupersededSharedLease(f.parent);
	await f.a.retireForReplacement("later-adoption", f.parent);
	await f.a.confirmReplacement("later-adoption", "later-child");
	await f.cleanup.collect();
	assert.ok(fs.existsSync(f.oldFile), "rollback does not release the active client's ordinary lease");
	await f.a.close();
	f.hostExited();
	await f.cleanup.collect();
	assert.equal(fs.existsSync(f.oldFile), false, "rollback did not leave a surviving upstream lease");
	await f.promptPeer();
});

test("shared daemon isolates distinct permission auto-approval modes into separate daemons", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-iso-");
	const sharedDaemon = { stateDir, idleTimeoutMs: 60_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false };
	const envDefault = { ...process.env };
	delete envDefault.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS;
	const envYolo = { ...envDefault, OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS: "1" };

	const clientDefault = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: envDefault, sharedDaemon });
	const clientYolo = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: envYolo, sharedDaemon });
	t.after(async () => {
		await clientDefault.close().catch(() => undefined);
		await clientYolo.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	await Promise.all([clientDefault.initialize(), clientYolo.initialize()]);
	assert.notEqual(clientDefault.process.pid, clientYolo.process.pid, "yolo and default clients must never share a daemon");
	const statuses = await inspectSharedDaemons(stateDir);
	assert.equal(statuses.length, 2);
});

test("shared daemon isolates request credentials into separate daemons", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-cred-");
	const sharedDaemon = { stateDir, idleTimeoutMs: 60_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false };
	const clientA = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: process.env, sharedDaemon, sharedDaemonCredential: "key:aaa" });
	const clientB = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: process.env, sharedDaemon, sharedDaemonCredential: "key:bbb" });
	t.after(async () => {
		await clientA.close().catch(() => undefined);
		await clientB.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	await Promise.all([clientA.initialize(), clientB.initialize()]);
	assert.notEqual(clientA.process.pid, clientB.process.pid, "different credentials must never share a daemon");
	assert.equal((await inspectSharedDaemons(stateDir)).length, 2);
});

test("shared daemon applies the auto-update default before keying", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-update-");
	const sharedDaemon = { stateDir, idleTimeoutMs: 60_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false };
	const envDefault = { ...process.env };
	delete envDefault.AGY_CLI_DISABLE_AUTO_UPDATE;
	const clientDefault = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: envDefault, sharedDaemon });
	const clientTrue = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: { ...envDefault, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, sharedDaemon });
	const clientFalse = new TierConnection({ cwd: process.cwd(), entryPath: FAKE_AGY, env: { ...envDefault, AGY_CLI_DISABLE_AUTO_UPDATE: "false" }, sharedDaemon });
	t.after(async () => {
		await clientDefault.close().catch(() => undefined);
		await clientTrue.close().catch(() => undefined);
		await clientFalse.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	await Promise.all([clientDefault.initialize(), clientTrue.initialize(), clientFalse.initialize()]);
	assert.equal(clientDefault.process.pid, clientTrue.process.pid, "unset and explicit true must share the default");
	assert.notEqual(clientDefault.process.pid, clientFalse.process.pid, "explicit false must not share the default daemon");
	assert.equal((await inspectSharedDaemons(stateDir)).length, 2);
});

test("shared daemon exits automatically after idle timeout when all clients disconnect", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-idle-");
	const client = new TierConnection({
		cwd: process.cwd(),
		entryPath: FAKE_AGY,
		sharedDaemon: { stateDir, idleTimeoutMs: 1_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false },
	});
	t.after(async () => {
		await client.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	await client.initialize();
	const daemonPid = client.process.pid!;
	const upstreamPid = (client.process as SharedDaemonTransport).upstreamPid;
	const liveBefore = await inspectSharedDaemons(stateDir);
	assert.equal(liveBefore.length, 1);
	const metaPath = resolveDaemonMetadataPath(stateDir, liveBefore[0]!.key);
	assert.equal(fs.existsSync(metaPath), true);

	await client.close();
	await waitUntil(() => !isPidAlive(daemonPid) && (!upstreamPid || !isPidAlive(upstreamPid)), 5_000);
	await waitUntil(() => !fs.existsSync(metaPath), 2_000);
});

test("shared daemon forwards upstream 429 retry stderr to the active prompt", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-429-");
	const agentScript = `
		let buffer = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			buffer += chunk;
			let idx;
			while ((idx = buffer.indexOf("\\n")) >= 0) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (!line) continue;
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
				} else if (msg.method === "session/new") {
					process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-shared-429" } }) + "\\n");
				} else if (msg.method === "session/prompt") {
					for (let i = 0; i < 3; i++) {
						process.stderr.write("Error 429, Message: exhausted, Status: RESOURCE_EXHAUSTED\\n");
						process.stderr.write("Encountered retryable api error. retrying in 1s\\n");
					}
				}
			}
		});
	`;
	const client = new TierConnection({
		cwd: process.cwd(),
		command: process.execPath,
		args: ["-e", agentScript],
		sharedDaemon: { stateDir, idleTimeoutMs: 60_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false },
	});
	t.after(async () => {
		await client.close().catch(() => undefined);
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	await client.initialize();
	const session = await client.newSession(stateDir);
	const started = Date.now();
	await assert.rejects(
		client.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] }),
		/HTTP 429 RESOURCE_EXHAUSTED/,
	);
	assert.ok(Date.now() - started < 5_000, "429 stall must fail rapidly over the shared daemon");
});

test("SharedDaemonTransport falls back to direct AntigravityProcess when daemon cannot start", async (t) => {
	const stateDir = makeTempDir("omp-shared-fallback-");
	const client = new TierConnection({
		cwd: process.cwd(),
		entryPath: FAKE_AGY,
		sharedDaemon: {
			stateDir,
			idleTimeoutMs: 60_000,
			daemonEntryPath: path.join(stateDir, "does-not-exist.mjs"),
			fallbackToDirect: true,
		},
	});
	t.after(async () => {
		await client.close().catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	await client.initialize();
	assert.equal(client.process.shared, false);
	const session = await client.newSession(stateDir);
	const resp = await client.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] });
	assert.equal(resp.stopReason, "end_turn");
});

test("OmpAuthCoordinator stops shared daemons and confirms upstream exit before clearing credentials", { skip: !BUILT }, async (t) => {
	const stateDir = makeTempDir("omp-shared-logout-");
	const prevKeychain = keychain.applicable;
	const prevSecret = secretService.applicable;
	keychain.applicable = false;
	secretService.applicable = false;
	t.after(async () => {
		keychain.applicable = prevKeychain;
		secretService.applicable = prevSecret;
		await stopSharedDaemons(stateDir).catch(() => undefined);
		fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	const client = new TierConnection({
		cwd: process.cwd(),
		entryPath: FAKE_AGY,
		sharedDaemon: { stateDir, idleTimeoutMs: 60_000, daemonEntryPath: BUILT_DAEMON, fallbackToDirect: false },
	});
	await client.initialize();
	const daemonPid = client.process.pid!;
	const upstreamPid = (client.process as SharedDaemonTransport).upstreamPid;
	assert.equal(isPidAlive(daemonPid), true);

	let daemonAliveAtClear: boolean | undefined;
	let upstreamAliveAtClear: boolean | undefined;
	const coordinator = new OmpAuthCoordinator({
		connections: new Set([client]),
		stateDir,
		isPoolBusy: () => false,
		logoutAllRuntimes: async () => {},
		clearSessions: async () => {},
		closeAllRuntimes: async () => { await client.close(); },
		stopSharedDaemons: async () => { await stopSharedDaemons(stateDir); },
		clearCredentials: () => {
			daemonAliveAtClear = isPidAlive(daemonPid);
			upstreamAliveAtClear = upstreamPid ? isPidAlive(upstreamPid) : false;
		},
		onSyncProvider: () => {},
	});
	const ctx = { ui: { notify: () => {} } } as OmpCommandContext;
	await coordinator.performCommandLogout(ctx);

	assert.equal(daemonAliveAtClear, false, "shared daemon must have exited before credentials are cleared");
	assert.equal(upstreamAliveAtClear, false, "upstream ACP server must have exited before credentials are cleared");
	assert.deepEqual(await inspectSharedDaemons(stateDir), []);
});
