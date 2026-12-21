import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  AcpForkSetupError,
  AntigravityAcpConnection,
  classifyRecoveryFailure,
  type TargetedForkInput,
  type TargetedForkMeta,
} from "../extension/runtime/acp/connection.ts";
import { AntigravityAcpError } from "../extension/runtime/acp/errors.ts";

// The external peer runs locally and speaks ACP over the actual SDK's stdio
// stream. It deliberately has no inference, credentials, or network access.
const peer = String.raw`
  import { createInterface } from "node:readline";
  const options = JSON.parse(process.argv[1]);
  const methods = [];
  let heldClose;
  let heldPrompt;
  function reply(id, result) { send({id, result}); }
  function send(frame) { process.stdout.write(JSON.stringify({jsonrpc: "2.0", ...frame}) + "\n"); }
  createInterface({input: process.stdin}).on("line", line => {
    const {id, method, params} = JSON.parse(line);
    methods.push(method);
    switch (method) {
      case "initialize":
        return reply(id, {protocolVersion: 1, authMethods: [],
          agentInfo: {name: "Antigravity ACP Server", version: options.version ?? "1.5.31"},
          agentCapabilities: {sessionCapabilities: {
            fork: {}, ...(options.close === "unsupported" ? {} : {close: {}}), list: {}, resume: {},
          }}});
      case "session/resume": return reply(id, params.sessionId === "conflict" ? {sessionId: "source"} : {});
      case "session/list": return reply(id, {sessions: [], _meta: {methods}});
      case "session/fork":
        if (options.rejectFork !== undefined) {
          return send({id, error: {code: options.rejectFork, message: "fork rejected by peer"}});
        }
        send({method: "session/update", params: {sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: {type: "text", text: "fork received"},
        }}});
        return reply(id, {sessionId: "child", models: {currentModelId: "child-model", availableModels: []},
          ...options.forkResult, _meta: {request: params}});
      case "session/close":
        if (options.close === "hold") { heldClose = id; return; }
        if (options.close === "exit") return process.exit(0);
        if (options.close === "reject") return send({id, error: {code: -32601, message: "close unavailable"}});
        return reply(id, {});
      case "session/prompt":
        if (params.prompt[0]?.text === "hold") { heldPrompt = id; return; }
        if (heldClose !== undefined) { reply(heldClose, {}); heldClose = undefined; }
        return reply(id, {stopReason: "end_turn"});
      case "session/cancel": return reply(heldPrompt, {stopReason: "cancelled"});
    }
  });
`;

class BaseConnection extends AntigravityAcpConnection {
  loaded(sessionId: string): boolean {
    return this.hasSessionState(sessionId);
  }
}

async function fixture(t: TestContext, options: Record<string, unknown> = {}, Connection = BaseConnection) {
  const connection = new Connection({ cwd: process.cwd(), command: process.execPath,
    args: ["--input-type=module", "-e", peer, JSON.stringify(options)], operationTimeoutMs: 2_000 });
  t.after(() => connection.close());
  await connection.resumeSession("source", process.cwd());
  return connection;
}

const input: TargetedForkInput = {
  sessionId: "source", cwd: process.cwd(),
  mcpServers: [{ type: "http", name: "fixture", url: "http://127.0.0.1:1", headers: [] }],
  messageId: "step-12", includeSystemPrompt: true,
};

async function rpcMethods(connection: BaseConnection): Promise<unknown> {
  return (await connection.listSessions(process.cwd()))._meta?.methods;
}

test("base fork sends a targeted wire request and keeps both sessions loaded", async t => {
  const connection = await fixture(t);
  const child = await connection.forkSession(input);
  assert.deepEqual(child._meta?.request, {
    sessionId: "source", cwd: process.cwd(), mcpServers: input.mcpServers,
    _meta: { jetbrains: { air: { fork: { messageId: "step-12" } } } },
  });
  assert.equal(child.sessionId, "child");
  assert.equal(connection.getSessionState("child").models?.currentModelId, "child-model");
  assert.equal(connection.loaded("source"), true, "the source's empty session state still counts as loaded");
  assert.equal(await connection.closeSupersededSession("source"), true);
  assert.equal(connection.loaded("source"), false);
  assert.equal(connection.loaded("child"), true);
  assert.equal((await connection.prompt({ sessionId: "child", prompt: [] })).stopReason, "end_turn");
});

test("base fork rejects unsupported peers, absent or busy sources, and invalid or aborted input before sending", async t => {
  const unsupported = await fixture(t, { version: "1.5.30" });
  await assert.rejects(unsupported.forkSession(input), AntigravityAcpError);
  assert.deepEqual(await rpcMethods(unsupported), ["initialize", "session/resume", "session/list"]);

  const connection = await fixture(t);
  await assert.rejects(connection.forkSession({ ...input, sessionId: "unloaded" }), AntigravityAcpError);
  await assert.rejects(connection.forkSession({ ...input, messageId: "step-01" }), AntigravityAcpError);
  await assert.rejects(connection.forkSession(input, AbortSignal.abort()), { code: "aborted" });
  const pending = connection.prompt({ sessionId: "source", prompt: [{ type: "text", text: "hold" }] });
  await assert.rejects(connection.forkSession(input), AntigravityAcpError);
  await connection.cancel("source");
  assert.equal((await pending).stopReason, "cancelled");
  assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/prompt", "session/cancel", "session/list"]);
});

test("base fork refuses metadata that loses or replaces the target during routing", async t => {
  class MisroutingConnection extends BaseConnection {
    protected override async forkSessionMeta(input: TargetedForkInput, _target: TargetedForkMeta) {
      return input.includeSystemPrompt ? {} : { jetbrains: { air: { fork: { messageId: "step-99" } } } };
    }
  }
  const connection = await fixture(t, {}, MisroutingConnection);
  await assert.rejects(connection.forkSession(input), { code: "protocol" });
  await assert.rejects(connection.forkSession({ ...input, includeSystemPrompt: false }), { code: "protocol" });
  assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/list"]);
});

test("a fork aborted while its routing metadata is pending does not reach the server", async t => {
  const routingStarted = Promise.withResolvers<void>();
  const finishRouting = Promise.withResolvers<void>();
  class DelayedRoutingConnection extends BaseConnection {
    protected override async forkSessionMeta(_input: TargetedForkInput, target: TargetedForkMeta) {
      routingStarted.resolve();
      await finishRouting.promise;
      return target;
    }
  }
  const connection = await fixture(t, {}, DelayedRoutingConnection);
  const controller = new AbortController();
  const pending = connection.forkSession(input, controller.signal);
  await routingStarted.promise;
  controller.abort();
  finishRouting.resolve();
  await assert.rejects(pending, { code: "aborted" });
  assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/list"]);
});

test("a fork aborted after dispatch still returns the child for caller cleanup", async t => {
  const connection = await fixture(t);
  const controller = new AbortController();
  connection.setHandlers({ onUpdate: () => { controller.abort(); } });
  const child = await connection.forkSession(input, controller.signal);
  assert.equal(controller.signal.aborted, true);
  assert.equal(await connection.closeSupersededSession(child.sessionId), true);
  assert.equal(connection.loaded("source"), true);
  assert.equal(connection.closing, false);
});

test("RPC rejection and invalid fork child IDs leave preexisting sessions intact", async t => {
  for (const options of [{ rejectFork: -32601 }, { rejectFork: -32602 }, { rejectFork: -32002 }, { rejectFork: -32603 },
    { forkResult: { sessionId: "" } }, { forkResult: { sessionId: "source" } }, { forkResult: { sessionId: "existing" } }]) {
    const connection = await fixture(t, options);
    await connection.resumeSession("existing", process.cwd());
    await assert.rejects(connection.forkSession(input), error => {
      assert.ok(error instanceof AntigravityAcpError);
      assert.equal(error.code, "protocol");
      assert.ok(!(error instanceof AcpForkSetupError), "a rejected or colliding ID is not owned by the fork");
      assert.equal(classifyRecoveryFailure(error), options.rejectFork === -32601 ? "unsupported"
        : options.rejectFork === -32602 || options.rejectFork === -32002 ? "rejected" : "uncertain");
      return true;
    });
    assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/resume", "session/fork", "session/list"]);
    assert.equal(connection.loaded("source"), true);
    assert.equal(connection.loaded("existing"), true);
    assert.equal(connection.closing, false);
  }
});

test("a restore that names another session is uncertain and cannot claim the requested identity", async t => {
  const connection = await fixture(t);
  await assert.rejects(connection.resumeSession("conflict", process.cwd()), error => {
    assert.equal(classifyRecoveryFailure(error), "uncertain");
    return true;
  });
  assert.equal(connection.loaded("conflict"), false);
  assert.equal(connection.loaded("source"), true);
});

test("invalid child state produces a closeable placeholder, not an orphan or a lost source", async t => {
  const connection = await fixture(t, { forkResult: { models: { currentModelId: null, availableModels: [] } } });
  let childId = "";
  await assert.rejects(connection.forkSession(input), error => {
    assert.ok(error instanceof AcpForkSetupError);
    assert.equal(error.code, "protocol");
    childId = error.childSessionId;
    return true;
  });
  assert.equal(childId, "child");
  assert.equal(connection.loaded(childId), true);
  assert.deepEqual(connection.getSessionState(childId), {});
  assert.equal(await connection.closeSupersededSession(childId), true);
  assert.equal(connection.loaded(childId), false);
  assert.equal(connection.loaded("source"), true);
});

test("superseded close times out locally without cancelling the request or unloading on a late reply", async t => {
  const connection = await fixture(t, { close: "hold" });
  const child = await connection.forkSession(input);
  assert.equal(await connection.closeSupersededSession("source", 25), false);
  assert.equal(connection.closing, false);
  assert.equal(connection.loaded("source"), true);
  // The peer releases the late close reply before responding to this prompt.
  assert.equal((await connection.prompt({ sessionId: child.sessionId, prompt: [] })).stopReason, "end_turn");
  assert.equal(connection.loaded("source"), true);
  assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/fork", "session/close", "session/prompt", "session/list"]);
});

test("safe close skips a peer with no advertised close capability", async t => {
  const connection = await fixture(t, { close: "unsupported" });
  assert.equal(await connection.closeSupersededSession("source"), false);
  assert.equal(connection.loaded("source"), true);
  assert.deepEqual(await rpcMethods(connection), ["initialize", "session/resume", "session/list"]);
});

test("safe close reports protocol failure or disconnect without deleting local session state", async t => {
  for (const close of ["reject", "exit"]) {
    const connection = await fixture(t, { close });
    assert.equal(await connection.closeSupersededSession("source"), false);
    assert.equal(connection.loaded("source"), true);
    if (close === "exit") await connection.process.exited;
    else assert.equal((await connection.prompt({ sessionId: "source", prompt: [] })).stopReason, "end_turn");
  }
});
