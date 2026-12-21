import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { mock } from "node:test";
import { TierConnection } from "../extension/runtime.mjs";

// The bundle exports TierConnection, but these probes own only the base
// transport behavior and must not exercise TierConnection's lease machinery.
const basePrototype = Object.getPrototypeOf(TierConnection.prototype);

async function probe(capability) {
  const closeCalls = [];
  const connection = Object.create(basePrototype);
  connection.protocolFailure = new Promise(() => {});
  connection.processFailure = new Promise(() => {});
  connection.initialize = async () => ({ agentCapabilities: { sessionCapabilities: { close: capability } } });
  connection.connection = {
    agent: { async request(method, params) {
      assert.equal(method, "session/close");
      closeCalls.push(params);
    } },
  };
  connection.sessions = new Map([["fixture-session", { sessionId: "fixture-session" }]]);
  const closed = await connection.closeSession("fixture-session");
  return { capability, closed, closeCalls, remainingSessions: connection.sessions.size };
}

const results = [];
for (const capability of [{}, true, false, undefined]) results.push(await probe(capability));
assert.deepEqual(results, [
  { capability: {}, closed: true, closeCalls: [{ sessionId: "fixture-session" }], remainingSessions: 0 },
  { capability: true, closed: true, closeCalls: [{ sessionId: "fixture-session" }], remainingSessions: 0 },
  { capability: false, closed: false, closeCalls: [], remainingSessions: 1 },
  { capability: undefined, closed: false, closeCalls: [], remainingSessions: 1 },
]);
console.log("ACP close capability object, boolean, false and missing fallback: PASS");

// The full teardown close may end the connection at its deadline. The close
// used during replacement must bound the wait without ending the connection.
for (const { replacement, timeoutMs, operationTimeoutMs, deadline } of [
  { replacement: false, operationTimeoutMs: 25, deadline: 25 },
  { replacement: true, timeoutMs: 1_000, operationTimeoutMs: 25, deadline: 25 },
  { replacement: true, operationTimeoutMs: 2_000, deadline: 1_500 },
]) {
  const timeoutConnection = Object.create(basePrototype);
  const timeoutCalls = [];
  const { promise: lateResponse, resolve: reply } = Promise.withResolvers();
  timeoutConnection.protocolFailure = Promise.withResolvers().promise;
  timeoutConnection.processFailure = Promise.withResolvers().promise;
  timeoutConnection.initialized = Promise.resolve({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
  timeoutConnection.initialize = () => timeoutConnection.initialized;
  timeoutConnection.operationTimeoutMs = operationTimeoutMs;
  timeoutConnection.connection = { agent: { request: () => lateResponse } };
  timeoutConnection.sessions = new Map([["fixture-session", {}]]);
  timeoutConnection.watchdogs = new Map();
  timeoutConnection.attaching = new Set();
  timeoutConnection.close = async () => { timeoutCalls.push("process-close"); };
  const useMockTimers = Boolean(mock?.timers?.enable);
  if (useMockTimers) mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const closing = replacement
      ? timeoutConnection.closeSupersededSession("fixture-session", timeoutMs)
      : timeoutConnection.closeSession("fixture-session");
    if (useMockTimers) {
      let timedOut = false;
      void closing.then(() => { timedOut = true; });
      await tick();
      mock.timers.tick(deadline - 1);
      await tick();
      assert.equal(timedOut, false, "close must allow the configured budget");
      mock.timers.tick(1);
    } else {
      await new Promise(resolve => setTimeout(resolve, deadline + 25));
    }
    assert.equal(await closing, false);
    assert.deepEqual(timeoutCalls, replacement ? [] : ["process-close"]);
    reply({});
    await tick();
    assert.equal(timeoutConnection.sessions.size, 1);
  } finally {
    if (useMockTimers) mock.timers.reset();
  }
}
console.log("ACP close deadlines preserve teardown fallback but never close the connection during replacement: PASS");
