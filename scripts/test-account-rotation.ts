process.env.OMP_ACP_STEER_MODE = "steer";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AntigravityRuntime, MANAGED_AUTH_MARKER, accountAuthMarker } from "../extension/runtime.mjs";
import { AccountStore } from "../extension/account-store.ts";

const model = { id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };

const tempDirs: string[] = [];
async function scenario(exhausted: Set<string>, accountIds: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rotation-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rotation-home-"));
  tempDirs.push(dir, home);
  const store = new AccountStore(dir, { legacyGeminiHome: home, legacyEnv: { HOME: home } as NodeJS.ProcessEnv });
  for (const id of accountIds) store.register(id, id + "@example.com");
  const spawnedHomes: string[] = [];
  const spawned: Array<{ home: string; connection: any }> = [];
  const factory = (options: any) => {
    const exit = Promise.withResolvers<any>();
    const used = path.basename(options.accountGeminiHome ?? "");
    spawnedHomes.push(used);
    const c: any = { process: { alive: true, exited: exit.promise },
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true }, sessionCapabilities: { resume: {} } },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }, { id: "api-key", name: "API key", _meta: { "api-key": true } }] }),
      authenticate: async () => ({}),
      async newSession() { c.id = randomUUID(); return { sessionId: c.id, modes, models }; },
      async resumeSession(id: string) { c.id = id; return { modes, models }; },
      getSessionState: () => ({ modes, models }),
      async prompt() {
        if (exhausted.has(used)) {
          const { AntigravityAcpError } = await import("../extension/runtime/acp/errors.ts");
          throw new AntigravityAcpError("quota", "Antigravity quota exceeded for " + model.id + ".");
        }
        options.handlers.onUpdate({ sessionId: c.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK from " + used } } });
        return { stopReason: "end_turn" };
      },
      async cancel() {}, async close() { c.process.alive = false; exit.resolve({ code: 0 }); },
    };
    spawned.push({ home: used, connection: c });
    return c;
  };
  const runtime: any = new AntigravityRuntime(factory, "yolo", { get: () => undefined, save: () => undefined, remove: () => undefined } as any);
  runtime.setAccountStore(store);
  return { runtime, store, spawnedHomes, spawned };
}

async function run(runtime: any, sessionId: string, options: Record<string, unknown> = {}) {
  const events: any[] = [];
  try {
    for await (const event of runtime.stream(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] }, { sessionId, ...options }).stream) events.push(event);
  } catch (error) { events.push({ type: "thrown", error }); }
  return events;
}

try {
{
  const { runtime, store, spawnedHomes } = await scenario(new Set(["acct-a"]), ["acct-a", "acct-b"]);
  const events = await run(runtime, "rotate-1");
  const text = JSON.stringify(events);
  assert.match(text, /OK from acct-b/, "a quota failure on the first account rotates to the next one");
  assert.ok(spawnedHomes.includes("acct-a") && spawnedHomes.includes("acct-b"), "both accounts were tried in order");
  assert.equal(store.isCoolingDown("acct-a"), true, "the exhausted account is put on cooldown");
  assert.equal(store.isCoolingDown("acct-b"), false, "the serving account is not cooled down");
  await runtime.close();
}

{
  const { runtime, store } = await scenario(new Set(["acct-a", "acct-b"]), ["acct-a", "acct-b"]);
  const events = await run(runtime, "rotate-2");
  const text = JSON.stringify(events);
  assert.doesNotMatch(text, /OK from/, "no account serves when every account is exhausted");
  assert.match(text, /quota/i, "the failure surfaces as a quota error instead of hanging");
  assert.equal(store.isCoolingDown("acct-a") && store.isCoolingDown("acct-b"), true, "every tried account is cooled down");
  await runtime.close();
}

{
  const { runtime, spawned } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const firstEvents = await run(runtime, "switch-1");
  assert.match(JSON.stringify(firstEvents), /OK from acct-a/, "the first turn uses the active account");
  const first = spawned.find(entry => entry.home === "acct-a");
  assert.ok(first?.connection.process.alive, "the first account connection is live after its turn");
  runtime.setCurrentAccount("acct-b");
  await first!.connection.process.exited;
  assert.equal(first!.connection.process.alive, false, "switching accounts closes the old account connection");
  const secondEvents = await run(runtime, "switch-1");
  const secondText = JSON.stringify(secondEvents);
  assert.match(secondText, /OK from acct-b/, "the same conversation continues on the newly active account");
  assert.doesNotMatch(secondText, /OK from acct-a/, "the cached binding for the old account is not reused");
  assert.ok(spawned.some(entry => entry.home === "acct-b"), "a fresh connection was spawned for the new account");
  await runtime.close();
}

{
  const { runtime, spawned } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  await run(runtime, "close-1");
  const first = spawned.find(entry => entry.home === "acct-a");
  assert.ok(first?.connection.process.alive, "the binding process is live before logout");
  await runtime.closeAccount("acct-a");
  assert.equal(first!.connection.process.alive, false, "closeAccount closes the account's live process");
  assert.equal((await runtime.snapshot()).bindings, 0, "closeAccount drops the account's bindings");
  await runtime.close();
}

{
  const { runtime, store, spawnedHomes } = await scenario(new Set(), ["acct-a", "acct-b"]);
  store.markQuotaExhausted("acct-a");
  store.markQuotaExhausted("acct-b");
  runtime.setCurrentAccount("acct-b");
  const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-rot-stub-"));
  const stub = path.join(stubDir, "agy");
  await fs.writeFile(stub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prevBin = process.env.OMP_ACP_LOGIN_BIN;
  process.env.OMP_ACP_LOGIN_BIN = stub;
  try {
    await runtime.loginGoogle(undefined, undefined, undefined, "acct-a");
  } finally {
    if (prevBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
    else process.env.OMP_ACP_LOGIN_BIN = prevBin;
    await fs.rm(stubDir, { recursive: true, force: true });
  }
  assert.equal(spawnedHomes.at(-1), "acct-a", "explicit login uses the requested account even when every account is cooling");
  await runtime.close();
}

{
  const { runtime, spawnedHomes } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-1", { apiKey: accountAuthMarker("acct-b") });
  assert.match(JSON.stringify(events), /OK from acct-b/, "an account marker routes to the marked account");
  assert.equal(spawnedHomes.at(-1), "acct-b", "the marked account's home is spawned instead of the current account");
  await runtime.close();
}

{
  const { runtime, spawnedHomes } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-generic", { apiKey: MANAGED_AUTH_MARKER });
  assert.match(JSON.stringify(events), /OK from acct-a/, "the generic managed marker keeps using the current account");
  assert.equal(spawnedHomes.at(-1), "acct-a");
  await runtime.close();
}

{
  const { runtime, spawnedHomes } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-real-key", { apiKey: "AIza-synthetic-real-key" });
  assert.match(JSON.stringify(events), /OK from acct-a/, "a real API key keeps the current-account fallback");
  assert.equal(spawnedHomes.at(-1), "acct-a");
  await runtime.close();
}

{
  const { runtime, spawnedHomes } = await scenario(new Set(), ["acct-a"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-primary", { apiKey: accountAuthMarker("primary") });
  assert.match(JSON.stringify(events), /OK from primary/, "the primary marker routes to the primary profile");
  assert.equal(spawnedHomes.at(-1), "primary");
  await runtime.close();
}

{
  const { runtime, spawnedHomes } = await scenario(new Set(), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-unknown", { apiKey: accountAuthMarker("ghost") });
  const failure = events.find(event => event.type === "error");
  assert.ok(failure, "an unknown account marker fails closed");
  assert.match(failure.error.errorMessage, /not registered/i);
  assert.equal(spawnedHomes.length, 0, "an unknown marker never spawns a connection");
  await runtime.close();
}

{
  const { runtime, store, spawnedHomes } = await scenario(new Set(["acct-b"]), ["acct-a", "acct-b"]);
  runtime.setCurrentAccount("acct-a");
  const events = await run(runtime, "marker-rotate", { apiKey: accountAuthMarker("acct-b") });
  assert.match(JSON.stringify(events), /OK from acct-a/, "quota rotation from a marker-selected account uses the next account home");
  assert.deepEqual(spawnedHomes, ["acct-b", "acct-a"]);
  assert.equal(store.isCoolingDown("acct-b"), true);
  assert.equal(store.isCoolingDown("acct-a"), false);
  await runtime.close();
}

console.log("Account quota rotation, cooldown, account switching, marker routing and logout close: PASS");
} finally {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
}
