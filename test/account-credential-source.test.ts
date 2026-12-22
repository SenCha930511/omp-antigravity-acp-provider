import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AccountStore } from "../extension/account-store.ts";
import { createAccountCredentialSource } from "../extension/account-credential-source.ts";
import { keychain, secretService } from "../extension/auth-sync.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import {
  MANAGED_AUTH_MARKER,
  accountAuthMarker,
  isManagedAuthMarker,
  parseAccountAuthMarker,
  sharedDaemonCredentialFingerprint,
  usableApiKey,
  type TierConnection,
} from "../extension/runtime.mjs";
import { createLoginStub } from "./fixtures/login-stub.ts";

const MODEL_ID = "gemini-3.8-flash";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

function writeReadyToken(home: string, refresh: string, email?: string): void {
  const claims = email ? Buffer.from(JSON.stringify({ email })).toString("base64url") : undefined;
  writeJson(path.join(home, "antigravity-acp", "acp_token.json"), {
    ...(claims ? { id_token: `fixture.${claims}.signature` } : {}),
    access_token: "synthetic-access-token",
    refresh_token: refresh,
  });
}

function inferenceConnectionFactory(record?: (options: any) => void) {
  return (options: any): TierConnection => {
    record?.(options);
    const exit = Promise.withResolvers<any>();
    let currentMode = "default";
    const modes = () => ({ currentModeId: currentMode, availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "Yolo" }] });
    const models = { currentModelId: MODEL_ID, availableModels: [{ modelId: MODEL_ID, name: "Flash" }] };
    const connection: any = {
      process: { alive: true, pid: 1, generation: 1, exited: exit.promise },
      activePrompts: 0,
      async initialize() {
        return {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { embeddedContext: true }, sessionCapabilities: { resume: {} } },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        };
      },
      async authenticate() { return {}; },
      async newSession() { connection.id = "source-session"; return { sessionId: connection.id, modes: modes(), models }; },
      async resumeSession(id: string) { connection.id = id; return { modes: modes(), models }; },
      getSessionState: () => ({ modes: modes(), models }),
      async setMode(_id: string, mode: string) { currentMode = mode; },
      async setModel() {},
      async prompt() {
        options.handlers?.onUpdate?.({
          sessionId: connection.id,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
        });
        return { stopReason: "end_turn" };
      },
      async cancel() {},
      async discardSession() {},
      async closeSession() { return true; },
      async retireForReplacement() {},
      async confirmReplacement() {},
      setOmpContextWindow() {},
      setOmpSystemInstructions() {},
      setOmpSessionKind() {},
      muteSteerChunks() {},
      holdPromptWatchdog() { return () => {}; },
      takeCompactionNotices() { return []; },
      rebindHandlers() {},
      async waitForUsageCommand() { return false; },
      async close() { connection.process.alive = false; exit.resolve({ code: 0 }); },
    };
    return connection as TierConnection;
  };
}

async function withIsolatedEnv(run: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-credential-source-"));
  const saved = new Map<string, string | undefined>();
  const set = (key: string, value: string | undefined) => {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set("HOME", path.join(root, "home"));
  set("USERPROFILE", path.join(root, "home"));
  set("GEMINI_HOME", path.join(root, "legacy-gemini"));
  set("GEMINI_API_KEY", undefined);
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  fs.mkdirSync(path.join(root, "legacy-gemini"), { recursive: true });
  const previousKeychain = keychain.present;
  const previousSecret = secretService.present;
  keychain.present = async () => false;
  secretService.present = async () => false;
  try {
    await run(root);
  } finally {
    keychain.present = previousKeychain;
    secretService.present = previousSecret;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function isolatedStore(root: string, stateName = "state", env: Record<string, string> = {}): AccountStore {
  const home = path.join(root, "home");
  return new AccountStore(path.join(root, stateName), {
    legacyGeminiHome: path.join(root, "legacy-gemini"),
    legacyEnv: { HOME: home, USERPROFILE: home, ...env } as NodeJS.ProcessEnv,
  });
}

test("account markers encode safe ids and stay managed placeholders", () => {
  const marker = accountAuthMarker("acct-a");
  assert.notEqual(marker, MANAGED_AUTH_MARKER);
  assert.equal(parseAccountAuthMarker(marker), "acct-a");
  assert.equal(parseAccountAuthMarker(accountAuthMarker("primary")), "primary");
  assert.equal(parseAccountAuthMarker(` ${marker} `), "acct-a");
  assert.equal(parseAccountAuthMarker(MANAGED_AUTH_MARKER), undefined);
  assert.equal(parseAccountAuthMarker("AIza-real-key"), undefined);
  assert.equal(parseAccountAuthMarker(undefined), undefined);
  assert.equal(parseAccountAuthMarker("pi-antigravity-acp:account:"), undefined);
  assert.equal(parseAccountAuthMarker("pi-antigravity-acp:account:../evil"), undefined);
  assert.throws(() => accountAuthMarker("../evil"), /Invalid account id/);
  assert.throws(() => accountAuthMarker(""), /Invalid account id/);
  assert.throws(() => accountAuthMarker("a".repeat(65)), /Invalid account id/);

  assert.equal(isManagedAuthMarker(MANAGED_AUTH_MARKER), true);
  assert.equal(isManagedAuthMarker(marker), true);
  assert.equal(isManagedAuthMarker("pi-antigravity-acp:account:"), true);
  assert.equal(isManagedAuthMarker("AIza-real-key"), false);
  assert.equal(isManagedAuthMarker(undefined), false);

  assert.equal(usableApiKey(MANAGED_AUTH_MARKER), undefined);
  assert.equal(usableApiKey(marker), undefined);
  assert.equal(usableApiKey("  AIza-stored  "), "AIza-stored");
  assert.equal(
    usableApiKey("AIza-pi-antigravity-acp:managed-by-antigravity"),
    "AIza-pi-antigravity-acp:managed-by-antigravity",
    "real keys containing the marker text are unaffected",
  );

  assert.equal(sharedDaemonCredentialFingerprint(accountAuthMarker("acct-a")), "account:acct-a");
  assert.notEqual(
    sharedDaemonCredentialFingerprint(accountAuthMarker("acct-a")),
    sharedDaemonCredentialFingerprint(accountAuthMarker("acct-b")),
  );
  assert.equal(sharedDaemonCredentialFingerprint(MANAGED_AUTH_MARKER), "managed");
  assert.equal(sharedDaemonCredentialFingerprint(undefined), "managed");
  assert.match(sharedDaemonCredentialFingerprint("AIza-stored"), /^key:[0-9a-f]{64}$/);
  assert.equal(sharedDaemonCredentialFingerprint("AIza-stored"), sharedDaemonCredentialFingerprint("  AIza-stored  "));
});

test("credential source lends ready primary and registered accounts in stable order", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-credential-list-"));
  try {
    const store = isolatedStore(root);
    store.register("acct-a", "a@example.com");
    store.register("acct-b", "b@example.com");
    store.register("acct-off", "off@example.com");
    writeReadyToken(store.primaryProfileHome(), "primary-secret-refresh", "primary@example.com");
    writeReadyToken(store.homeOf("acct-a"), "account-secret-refresh");

    const source = createAccountCredentialSource(store);
    assert.equal(source.pollMs, 60_000);
    const entries = await source.list();
    assert.deepEqual(entries.map(entry => entry.key), ["primary", "acct-a"]);
    for (const entry of entries) {
      assert.equal(entry.credential.access, accountAuthMarker(entry.key));
      assert.equal(entry.credential.accountId, entry.key);
      assert.equal(Number.isFinite(entry.credential.expires), true);
      assert.ok(entry.credential.expires > Date.now() + 365 * 24 * 60 * 60_000);
      assert.equal("refresh" in entry.credential, false);
    }
    assert.equal(entries[0]?.credential.email, "primary@example.com");
    assert.equal(entries[1]?.credential.email, "a@example.com");
    const serialized = JSON.stringify(entries);
    for (const secret of ["primary-secret-refresh", "account-secret-refresh", "synthetic-access-token"]) {
      assert.equal(serialized.includes(secret), false, `lent credentials must not expose ${secret}`);
    }

    assert.deepEqual(await source.fetch("primary"), entries[0]?.credential);
    assert.deepEqual(await source.fetch("acct-a"), entries[1]?.credential);
    assert.equal(await source.fetch("acct-b"), null);
    assert.equal(await source.fetch("ghost"), null);
    assert.equal(await source.fetch("../evil"), null);

    // An account that loses its login disappears from list and fetch.
    fs.rmSync(path.join(store.homeOf("acct-a"), "antigravity-acp", "acp_token.json"));
    assert.equal(await source.fetch("acct-a"), null);
    assert.deepEqual((await source.list()).map(entry => entry.key), ["primary"]);

    // A ready file for a removed account cannot resurrect a lent row.
    writeReadyToken(store.homeOf("acct-a"), "account-secret-refresh");
    store.remove("acct-a");
    assert.equal(await source.fetch("acct-a"), null);
    assert.deepEqual((await source.list()).map(entry => entry.key), ["primary"]);

    store.register("acct-gone", "gone@example.com");
    writeReadyToken(store.homeOf("acct-gone"), "gone-secret-refresh");
    assert.deepEqual((await source.list()).map(entry => entry.key), ["primary", "acct-gone"]);
    store.remove("acct-gone");
    assert.equal(await source.fetch("acct-gone"), null);
    assert.deepEqual((await source.list()).map(entry => entry.key), ["primary"]);

    fs.rmSync(path.join(store.primaryProfileHome(), "antigravity-acp", "acp_token.json"));
    assert.equal(await source.fetch("primary"), null);
    assert.deepEqual(await source.list(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("credential source lists gcp-adc logins and skips api-key-env", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-credential-adc-"));
  try {
    const gcloud = path.join(root, "gcloud");
    const store = isolatedStore(root, "state", { CLOUDSDK_CONFIG: gcloud });
    store.register("acct-gcp", "gcp@example.com");
    writeJson(path.join(store.homeOf("acct-gcp"), "antigravity-acp", "settings.json"), { gcp: { project: "fixture-project" } });
    writeJson(path.join(gcloud, "application_default_credentials.json"), {});
    assert.equal(store.healthOf("acct-gcp").status, "gcp-adc");
    const source = createAccountCredentialSource(store);
    assert.deepEqual((await source.list()).map(entry => entry.key), ["acct-gcp"]);
    assert.equal((await source.fetch("acct-gcp"))?.accountId, "acct-gcp");

    const keyed = isolatedStore(root, "keyed-state", { GEMINI_API_KEY: "AIza-env-key" });
    writeReadyToken(keyed.primaryProfileHome(), "primary-secret-refresh");
    keyed.register("acct-env", "env@example.com");
    writeReadyToken(keyed.homeOf("acct-env"), "env-secret-refresh");
    assert.equal(keyed.primaryHealth().status, "api-key-env");
    assert.equal(keyed.healthOf("acct-env").status, "api-key-env");
    const keyedSource = createAccountCredentialSource(keyed);
    assert.deepEqual(await keyedSource.list(), []);
    assert.equal(await keyedSource.fetch("acct-env"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("provider config exposes the credential source, marker api keys and marker routing", () => withIsolatedEnv(async root => {
  const stateDir = path.join(root, "state");
  const store = isolatedStore(root);
  writeJson(path.join(stateDir, "config.json"), { runtimeSource: "cli", sharedDaemon: false });
  writeJson(path.join(stateDir, "models-cache.json"), {
    schemaVersion: 2,
    models: [{ modelId: MODEL_ID, name: "Gemini 3.8 Flash", selector: true }],
  });
  store.register("acct-a", "a@example.com");
  store.register("acct-b", "b@example.com");
  writeReadyToken(store.primaryProfileHome(), "primary-secret-refresh");
  writeReadyToken(store.homeOf("acct-a"), "a-secret-refresh");
  writeReadyToken(store.homeOf("acct-b"), "b-secret-refresh");
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previousBin = process.env.AGY_ACP_BIN;
  process.env.AGY_ACP_BIN = cli;
  const hooks = new Map<string, Function>();
  const created: any[] = [];
  let config: any;
  try {
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { config = value; },
    }, stateDir, inferenceConnectionFactory(options => created.push(options)));

    assert.ok(config.credentials, "provider config includes the CredentialSource");
    const listed = await config.credentials.list();
    assert.deepEqual(listed.map((entry: any) => entry.key), ["primary", "acct-a", "acct-b"]);
    assert.equal(config.oauth.getApiKey({ accountId: "acct-a" }), accountAuthMarker("acct-a"));
    assert.equal(config.oauth.getApiKey({ accountId: "  acct-b  " }), accountAuthMarker("acct-b"));
    assert.equal(config.oauth.getApiKey({}), MANAGED_AUTH_MARKER);
    assert.equal(config.oauth.getApiKey(undefined), MANAGED_AUTH_MARKER);
    assert.equal(config.oauth.getApiKey({ accountId: "" }), MANAGED_AUTH_MARKER);

    const stream = async (apiKey: string) => {
      const events: any[] = [];
      for await (const event of config.streamSimple(config.models[0],
        { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, { apiKey })) events.push(event);
      return events;
    };

    const selected = await stream(accountAuthMarker("acct-b"));
    assert.ok(selected.some(event => event.type === "text_delta"), JSON.stringify(selected));
    assert.equal(created.at(-1)?.accountGeminiHome, path.join(stateDir, "accounts", "acct-b"));

    const fallback = await stream(MANAGED_AUTH_MARKER);
    assert.ok(fallback.some(event => event.type === "text_delta"), JSON.stringify(fallback));
    assert.equal(created.at(-1)?.accountGeminiHome, path.join(stateDir, "accounts", "acct-a"));

    const spawned = created.length;
    const unknown = await stream(accountAuthMarker("ghost"));
    const failure = unknown.find(event => event.type === "error");
    assert.ok(failure, JSON.stringify(unknown));
    assert.match(failure.error.errorMessage, /not registered/i);
    assert.equal(created.length, spawned, "an unknown marker fails closed before spawning");
  } finally {
    await hooks.get("session_shutdown")?.({}, {});
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN;
    else process.env.AGY_ACP_BIN = previousBin;
  }
}));

test("adapter oauth.login returns the selected account identity", () => withIsolatedEnv(async root => {
  const stateDir = path.join(root, "state");
  writeJson(path.join(stateDir, "config.json"), { runtimeSource: "cli" });
  const store = isolatedStore(root);
  store.register("acct-a", "old@example.com");
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const token = JSON.stringify({
    auth_method: "consumer",
    id_token_email: "new@example.com",
    token: { access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer" },
  });
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 1,
    loginExit: 0,
    tokenPath: path.join(store.homeOf("acct-a"), ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    tokenContent: token,
  });
  const previous = { login: process.env.OMP_ACP_LOGIN_BIN, agy: process.env.AGY_ACP_BIN, mode: process.env.OMP_ACP_LOGIN_MODE };
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  process.env.AGY_ACP_BIN = cli;
  process.env.OMP_ACP_LOGIN_MODE = "browser";
  const hooks = new Map<string, Function>();
  let config: any;
  let spawns = 0;
  try {
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { config = value; },
    }, stateDir, () => {
      spawns++;
      const exit = Promise.withResolvers<any>();
      const connection: any = {
        process: { alive: true, exited: exit.promise },
        async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
        async newSession() { return { sessionId: "login-session", configOptions: [] }; },
        async discardSession() {},
        async close() { connection.process.alive = false; exit.resolve({ code: 0 }); },
      };
      return connection as TierConnection;
    });
    const result = await config.oauth.login({
      onAuth() {},
      onProgress() {},
      onPrompt: async () => "authorization-code",
    });
    assert.equal(result.type, "oauth");
    assert.equal(result.accountId, "acct-a");
    assert.equal(result.refresh, MANAGED_AUTH_MARKER);
    assert.equal(result.access, MANAGED_AUTH_MARKER);
    assert.equal(result.email, "new@example.com");
    assert.equal(spawns, 1, "login verifies through one ACP connection");
  } finally {
    await hooks.get("session_shutdown")?.({}, {});
    if (previous.login === undefined) delete process.env.OMP_ACP_LOGIN_BIN; else process.env.OMP_ACP_LOGIN_BIN = previous.login;
    if (previous.agy === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.agy;
    if (previous.mode === undefined) delete process.env.OMP_ACP_LOGIN_MODE; else process.env.OMP_ACP_LOGIN_MODE = previous.mode;
  }
}));

test("adapter oauth.login defaults to the primary account identity", () => withIsolatedEnv(async root => {
  const stateDir = path.join(root, "state");
  writeJson(path.join(stateDir, "config.json"), { runtimeSource: "cli" });
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const token = JSON.stringify({
    auth_method: "consumer",
    id_token_email: "primary@example.com",
    token: { access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer" },
  });
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 1,
    loginExit: 0,
    tokenPath: path.join(stateDir, "profiles", "primary", ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    tokenContent: token,
  });
  const previous = { login: process.env.OMP_ACP_LOGIN_BIN, agy: process.env.AGY_ACP_BIN, mode: process.env.OMP_ACP_LOGIN_MODE };
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  process.env.AGY_ACP_BIN = cli;
  process.env.OMP_ACP_LOGIN_MODE = "browser";
  const hooks = new Map<string, Function>();
  let config: any;
  try {
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { config = value; },
    }, stateDir, () => {
      const exit = Promise.withResolvers<any>();
      const connection: any = {
        process: { alive: true, exited: exit.promise },
        async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
        async newSession() { return { sessionId: "login-session", configOptions: [] }; },
        async discardSession() {},
        async close() { connection.process.alive = false; exit.resolve({ code: 0 }); },
      };
      return connection as TierConnection;
    });
    const result = await config.oauth.login({
      onAuth() {},
      onProgress() {},
      onPrompt: async () => "authorization-code",
    });
    assert.equal(result.accountId, "primary");
    assert.equal(result.email, "primary@example.com");
  } finally {
    await hooks.get("session_shutdown")?.({}, {});
    if (previous.login === undefined) delete process.env.OMP_ACP_LOGIN_BIN; else process.env.OMP_ACP_LOGIN_BIN = previous.login;
    if (previous.agy === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.agy;
    if (previous.mode === undefined) delete process.env.OMP_ACP_LOGIN_MODE; else process.env.OMP_ACP_LOGIN_MODE = previous.mode;
  }
}));
