import { test } from "node:test";
import assert from "node:assert/strict";
import { TierConnection } from "../extension/tier-connection.ts";

interface UsageCapability {
  waitForUsageCommand: (sessionId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
}

test("quota waits for advertised usage and settles on timeout or close", async (context) => {
  const originalSetHandlers = TierConnection.prototype.setHandlers;
  let handler: Parameters<TierConnection["setHandlers"]>[0]["onUpdate"];
  TierConnection.prototype.setHandlers = function (handlers) {
    handler = handlers.onUpdate;
    return originalSetHandlers.call(this, handlers);
  };
  const connection = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: {},
  });
  const capability = connection as unknown as UsageCapability;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const advertise = (sessionId: string, command: string) => handler?.({
    sessionId,
    update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: command, description: "fixture" }] },
  });
  try {
    assert.equal(typeof capability.waitForUsageCommand, "function");
    assert.equal(await capability.waitForUsageCommand("unsupported", 0), false);
    const waiting = capability.waitForUsageCommand("supported");
    queueMicrotask(() => { void advertise("supported", "usage"); });
    assert.equal(await waiting, true);
    const negative = capability.waitForUsageCommand("negative");
    queueMicrotask(() => { void advertise("negative", "help"); });
    assert.equal(await negative, false, "a full list without /usage must resolve an existing waiter");
    void advertise("supported", "help");
    assert.equal(await capability.waitForUsageCommand("supported", 0), false, "a later full list must remove a previously advertised command");
    const controller = new AbortController();
    const cancelledWait = capability.waitForUsageCommand("cancel-wait", 5000, controller.signal);
    queueMicrotask(() => controller.abort());
    assert.equal(await cancelledWait, false, "aborting a subscriber must settle the advertisement wait");
    const registry = connection as unknown as { usageCommandWaiters: Map<string, Set<(available: boolean) => void>> };
    assert.equal(registry.usageCommandWaiters.has("cancel-wait"), false, "abort must remove the waiter and its listener");

    const expiring = capability.waitForUsageCommand("timeout");
    context.mock.timers.tick(5000);
    assert.equal(await expiring, false);
    const closing = capability.waitForUsageCommand("closing");
    await connection.close();
    assert.equal(await closing, false);
  } finally {
    TierConnection.prototype.setHandlers = originalSetHandlers;
    await connection.close();
    context.mock.timers.reset();
  }
});

test("initial session command lists seed usage support for new, resumed, and loaded sessions", async () => {
  // Keep the SDK and the base connection's session-state handling in the
  // path: the initial command list is part of the RPC response, not an update.
  const connection = new TierConnection({
    cwd: process.cwd(), command: process.execPath,
    args: ["-e", `
      let created = 0;
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { method, params, id } = JSON.parse(line);
        const usage = [{ name: "usage", description: "Official quota report" }];
        const result = method === "initialize" ? { protocolVersion: params.protocolVersion }
          : method === "session/new" ? (++created === 1
            ? { sessionId: "new-usage", availableCommands: usage }
            : { sessionId: "new-without-usage", availableCommands: [] })
          : { availableCommands: method === "session/resume" ? usage : [] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    `],
  });
  const capability: UsageCapability = connection;
  try {
    await connection.newSession(process.cwd());
    assert.equal(await capability.waitForUsageCommand("new-usage", 0), true);
    await connection.resumeSession("resumed-usage", process.cwd());
    assert.equal(await capability.waitForUsageCommand("resumed-usage", 0), true);
    await connection.loadSession("loaded-without-usage", process.cwd());
    assert.equal(await capability.waitForUsageCommand("loaded-without-usage", 0), false);

    await connection.newSession(process.cwd());
    assert.equal(await capability.waitForUsageCommand("new-without-usage", 0), false);
  } finally {
    await connection.close();
  }
});
