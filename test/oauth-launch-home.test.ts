import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerOmpAdapter } from "../extension/index.ts";
import { keychain, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import type { TierConnection } from "../extension/runtime.mjs";

const MODEL_ID = "gemini-3.8-flash";
const REFRESH_TOKEN = JSON.stringify({ auth_method: "consumer", token: { refresh_token: "fixture-refresh" } });
type ConnectionOptions = ConstructorParameters<typeof TierConnection>[0];
interface AuthRequest { methodId: string; _meta?: Record<string, unknown> }

function writeJson(file: string, value: unknown): Promise<void> {
  return fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).then(() =>
    fs.writeFile(file, JSON.stringify(value), { mode: 0o600 }));
}

function discoveryFactory(captured: ConnectionOptions[], authRequests: AuthRequest[]) {
  return (options: ConnectionOptions): TierConnection => {
    captured.push(options);
    const connection = {
      async initialize() {
        return {
          protocolVersion: 1,
          authMethods: [{ id: "api-key", name: "Gemini API key", _meta: { "api-key": {} } }],
          agentCapabilities: {},
        };
      },
      async authenticate(request: AuthRequest) { authRequests.push(request); },
      async newSession() {
        return { sessionId: "discovery", models: { availableModels: [{ modelId: MODEL_ID, name: "Gemini 3.8 Flash" }] } };
      },
      async discardSession() { return undefined; },
      async close() { return undefined; },
      getSessionState() { return {}; },
    };
    return connection as unknown as TierConnection;
  };
}

interface RefreshFixture {
  version: string;
  apiKey?: string;
  setupProfile?: (profileHome: string, realHome: string) => Promise<void>;
}

interface CapturedRefresh {
  captured: ConnectionOptions[];
  authRequests: AuthRequest[];
  realHome: string;
  profileHome: string;
}

async function withRefreshFixture(
  fixture: RefreshFixture,
  run: (result: CapturedRefresh) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-oauth-launch-home-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const realHome = path.join(root, "real-home");
  const legacyGemini = path.join(root, "legacy-gemini");
  const profileHome = path.join(state, "profiles", "primary");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(realHome, { recursive: true });
  await fs.mkdir(legacyGemini, { recursive: true });
  await fs.mkdir(state, { recursive: true });
  await fs.writeFile(path.join(state, "config.json"), JSON.stringify({ runtimeSource: "cli" }));
  await fixture.setupProfile?.(profileHome, realHome);
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    `if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp ${fixture.version}"; exit 0; fi`,
    "exit 1",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "agy.cmd"), [
    "@echo off",
    `if "%~1"=="acp" if "%~2"=="--version" echo agy acp ${fixture.version}`,
    `if "%~1"=="acp" if "%~2"=="--version" exit /b 0`,
    "exit /b 1",
    "",
  ].join("\r\n"));
  await fs.chmod(path.join(bin, "agy"), 0o755);

  const saved = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
  setEnv("HOME", realHome);
  setEnv("USERPROFILE", realHome);
  setEnv("APPDATA", path.join(realHome, "AppData", "Roaming"));
  setEnv("GEMINI_HOME", legacyGemini);
  setEnv("GEMINI_API_KEY", undefined);
  setEnv("AGY_ACP_BIN", undefined);
  setEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
  setEnv("CLOUDSDK_CONFIG", undefined);
  setEnv("GOOGLE_CLOUD_PROJECT", undefined);
  setEnv("GOOGLE_CLOUD_PROJECT_ID", undefined);
  setEnv("GCLOUD_PROJECT", undefined);
  setEnv("CLOUDSDK_CORE_PROJECT", undefined);
  setEnv("OMP_ACP_WARMUP", "off");
  const previousKeychain = keychain.present;
  const previousSecretPresent = secretService.present;
  const previousSecretRemove = secretService.remove;
  keychain.present = async () => false;
  secretService.present = async () => false;
  secretService.remove = async () => undefined;

  const captured: ConnectionOptions[] = [];
  const authRequests: AuthRequest[] = [];
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: OmpCommandContext) => Promise<void> }>();
  try {
    await registerOmpAdapter({
      on: (name, handler) => { hooks.set(name, handler); },
      registerTool() {},
      registerCommand: (name, command) => { commands.set(name, command); },
      registerProvider() {},
    }, state, discoveryFactory(captured, authRequests));
    const command = commands.get("antigravity-acp");
    if (!command) throw new Error("antigravity-acp command was not registered");
    const ctx: OmpCommandContext = {
      ui: { notify() {} },
      ...(fixture.apiKey !== undefined
        ? { modelRegistry: { authStorage: { getApiKey: async () => fixture.apiKey } } }
        : {}),
    };
    await command.handler("refresh", ctx);
    await run({ captured, authRequests, realHome, profileHome });
  } finally {
    await hooks.get("session_shutdown")?.({}, {} as OmpCommandContext);
    keychain.present = previousKeychain;
    secretService.present = previousSecretPresent;
    secretService.remove = previousSecretRemove;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

function seedProfileOAuth(profileHome: string): Promise<void> {
  return Promise.all([
    writeJson(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), JSON.parse(REFRESH_TOKEN)),
    writeJson(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), JSON.parse(REFRESH_TOKEN)),
  ]).then(() => undefined);
}

function geminiDirArg(options: ConnectionOptions): string | undefined {
  const args = options.launch?.args ?? [];
  const index = args.indexOf("--gemini-dir");
  return index === -1 ? undefined : args[index + 1];
}

test("CLI 1.6+ refresh pins HOME to an isolated OAuth profile", async () => {
  await withRefreshFixture({ version: "1.6.4", setupProfile: seedProfileOAuth }, async ({ captured, realHome, profileHome }) => {
    assert.equal(captured.length, 1, "refresh spawns exactly one discovery connection");
    const options = captured[0]!;
    assert.equal(options.accountGeminiHome, profileHome);
    assert.equal(options.env?.HOME, profileHome);
    assert.equal(options.env?.USERPROFILE, profileHome);
    assert.equal(options.env?.GEMINI_HOME, profileHome);
    assert.equal(options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(options.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
    assert.equal(geminiDirArg(options), profileHome);
    assert.notEqual(realHome, profileHome);
  });
});

test("GCP ADC refresh keeps the real HOME so gcloud credentials resolve", async () => {
  await withRefreshFixture({
    version: "1.6.4",
    setupProfile: async (profileHome, realHome) => {
      await writeJson(path.join(profileHome, "antigravity-acp", "settings.json"), { gcp: { project: "fixture-project" } });
      const adc = { type: "authorized_user" };
      await writeJson(path.join(realHome, ".config", "gcloud", "application_default_credentials.json"), adc);
      await writeJson(path.join(realHome, "AppData", "Roaming", "gcloud", "application_default_credentials.json"), adc);
    },
  }, async ({ captured, realHome, profileHome }) => {
    assert.equal(captured.length, 1, "refresh spawns exactly one discovery connection");
    const options = captured[0]!;
    assert.equal(options.env?.HOME, realHome);
    assert.equal(options.env?.USERPROFILE, realHome);
    assert.equal(options.env?.GEMINI_HOME, profileHome);
    assert.equal(options.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
    assert.notEqual(options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  });
});

test("OMP-stored API key refresh keeps the real HOME even with profile OAuth", async () => {
  await withRefreshFixture({
    version: "1.6.4",
    apiKey: "fixture-omp-key",
    setupProfile: seedProfileOAuth,
  }, async ({ captured, authRequests, realHome, profileHome }) => {
    assert.equal(captured.length, 1, "refresh spawns exactly one discovery connection");
    const options = captured[0]!;
    assert.ok(options.sharedDaemonCredential?.startsWith("key:"), "the OMP-stored key must be fingerprinted as a key credential");
    assert.equal(authRequests.length, 1, "discovery authenticates with the OMP-stored key");
    assert.equal(authRequests[0]?._meta?.["api-key"], "fixture-omp-key");
    assert.equal(options.env?.HOME, realHome);
    assert.equal(options.env?.USERPROFILE, realHome);
    assert.equal(options.env?.GEMINI_HOME, profileHome);
    assert.notEqual(options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  });
});

test("older CLI 1.5.3 refresh keeps the real HOME for a profile OAuth login", async () => {
  await withRefreshFixture({ version: "1.5.3", setupProfile: seedProfileOAuth }, async ({ captured, realHome, profileHome }) => {
    assert.equal(captured.length, 1, "refresh spawns exactly one discovery connection");
    const options = captured[0]!;
    assert.equal(options.env?.HOME, realHome);
    assert.equal(options.env?.USERPROFILE, realHome);
    assert.equal(options.env?.GEMINI_HOME, profileHome);
    assert.equal(options.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
    assert.notEqual(options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  });
});
