process.env.OMP_ACP_STEER_MODE = "steer";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AntigravityRuntime } from "../extension/runtime.mjs";
import { AccountStore } from "../extension/account-store.ts";

const model = { id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };

async function scenario(exhausted: Set<string>, accountIds: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rotation-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rotation-home-"));
  const store = new AccountStore(dir, { legacyGeminiHome: home, legacyEnv: { HOME: home } as NodeJS.ProcessEnv });
  for (const id of accountIds) store.register(id, id + "@example.com");
  const spawnedHomes: string[] = [];
  const factory = (options: any) => {
    const exit = Promise.withResolvers<any>();
    const used = path.basename(options.accountGeminiHome ?? "");
    spawnedHomes.push(used);
    const c: any = { process: { alive: true, exited: exit.promise },
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true }, sessionCapabilities: { resume: {} } } }),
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
    return c;
  };
  const runtime: any = new AntigravityRuntime(factory, "yolo", { get: () => undefined, save: () => undefined, remove: () => undefined } as any);
  runtime.setAccountStore(store);
  return { runtime, store, spawnedHomes };
}

async function run(runtime: any, sessionId: string) {
  const events: any[] = [];
  try {
    for await (const event of runtime.stream(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] }, { sessionId }).stream) events.push(event);
  } catch (error) { events.push({ type: "thrown", error }); }
  return events;
}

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

console.log("Account quota rotation, cooldown and exhaustion: PASS");
