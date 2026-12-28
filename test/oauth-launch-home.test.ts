import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { keychain, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import type { TierConnection } from "../extension/runtime.mjs";

const ENV_KEYS = [
  "HOME", "USERPROFILE", "GEMINI_HOME", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "PATH", "AGY_ACP_BIN", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "OMP_ACP_WARMUP",
] as const;

interface FixtureOptions {
  auth: "oauth" | "adc" | "key";
  cliVersion?: string;
}

interface Observed {
  env: NodeJS.ProcessEnv;
  profileHome: string;
  realHome: string;
}

async function refreshFixture(options: FixtureOptions): Promise<Observed> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-oauth-home-"));
  const state = path.join(root, "state");
  const profileHome = path.join(state, "profiles", "primary");
  const realHome = path.join(root, "real-home");
  const bin = path.join(root, "bin");
  const saved = new Map<string, string | undefined>();
  const set = (key: typeof ENV_KEYS[number], value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const previousKeychain = keychain.present;
  const previousSecret = secretService.present;
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  try {
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(realHome, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\nprintf "${options.cliVersion ?? "1.6.4"}\\n"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(state, "config.json"), '{"runtimeSource":"cli"}\n');
    set("HOME", realHome);
    set("USERPROFILE", realHome);
    set("GEMINI_HOME", path.join(root, "legacy-gemini"));
    set("GEMINI_API_KEY", undefined);
    set("GOOGLE_APPLICATION_CREDENTIALS", undefined);
    set("PATH", `${bin}:${process.env.PATH}`);
    set("AGY_ACP_BIN", undefined);
    set("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", undefined);
    set("OMP_ACP_WARMUP", "off");
    keychain.present = async () => false;
    secretService.present = async () => false;

    if (options.auth !== "adc") {
      const token = JSON.stringify({ token: { refresh_token: "fixture-refresh" } });
      for (const directory of [path.join(profileHome, "antigravity-acp"), path.join(profileHome, ".gemini", "antigravity-acp")]) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, "antigravity-oauth-token"), token, { mode: 0o600 });
      }
    }
    if (options.auth === "adc") {
      const acp = path.join(profileHome, "antigravity-acp");
      fs.mkdirSync(acp, { recursive: true });
      fs.writeFileSync(path.join(acp, "settings.json"), JSON.stringify({ gcp: { project: "fixture-project" } }));
      const adc = path.join(root, "adc.json");
      fs.writeFileSync(adc, "{}");
      set("GOOGLE_APPLICATION_CREDENTIALS", adc);
    }

    let observedEnv: NodeJS.ProcessEnv | undefined;
    let handler: ((command: string, ctx: OmpCommandContext) => Promise<void>) | undefined;
    const notes: string[] = [];
    await registerOmpAdapter({
      on: (name, callback) => { hooks.set(name, callback as (event: unknown, ctx: OmpCommandContext) => unknown); },
      registerTool() {},
      registerProvider() {},
      registerCommand(name, command) {
        if (name === "antigravity-acp") handler = command.handler as unknown as typeof handler;
      },
    }, state, (connectionOptions: ConstructorParameters<typeof TierConnection>[0]) => {
      observedEnv = connectionOptions.env;
      const connection = {
        async initialize() {
          return {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: {} },
            authMethods: [{ id: "api-key", name: "API key", _meta: { "api-key": {} } }],
          };
        },
        async authenticate() {},
        async newSession() {
          return {
            sessionId: "oauth-launch",
            models: { availableModels: [{ modelId: "gemini-test", name: "Gemini Test" }] },
          };
        },
        async discardSession() {},
        async close() {},
      };
      return connection as unknown as TierConnection;
    });

    assert.ok(handler, "antigravity-acp command handler must be registered");
    const ctx = {
      ui: { notify: (message: string) => notes.push(message) },
      ...(options.auth === "key" ? { modelRegistry: { authStorage: { getApiKey: async () => "fixture-key" } } } : {}),
    } as unknown as OmpCommandContext;
    await handler!("refresh", ctx);
    assert.ok(notes.some(note => note.includes("gemini-test")), `refresh must advertise the fixture model: ${notes.join("\n")}`);
    assert.ok(observedEnv, "refresh must create an ACP connection");
    return { env: observedEnv, profileHome, realHome };
  } finally {
    await hooks.get("session_shutdown")?.({}, {} as OmpCommandContext);
    keychain.present = previousKeychain;
    secretService.present = previousSecret;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("CLI OAuth refresh pins agy 1.6+ to the profile HOME", async () => {
  const { env, profileHome } = await refreshFixture({ auth: "oauth" });
  assert.equal(env.HOME, profileHome);
  assert.equal(env.USERPROFILE, profileHome);
  assert.equal(env.GEMINI_HOME, profileHome);
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
});

test("CLI GCP ADC refresh keeps the real HOME", async () => {
  const { env, profileHome, realHome } = await refreshFixture({ auth: "adc" });
  assert.equal(env.HOME, realHome);
  assert.equal(env.USERPROFILE, realHome);
  assert.equal(env.GEMINI_HOME, profileHome);
});

test("API-key refresh keeps the real HOME even when the profile also holds OAuth", async () => {
  const { env, realHome } = await refreshFixture({ auth: "key" });
  assert.equal(env.HOME, realHome);
  assert.equal(env.USERPROFILE, realHome);
});

test("CLI OAuth refresh keeps the real HOME before agy 1.6", async () => {
  const { env, realHome } = await refreshFixture({ auth: "oauth", cliVersion: "1.5.3" });
  assert.equal(env.HOME, realHome);
  assert.equal(env.USERPROFILE, realHome);
});
