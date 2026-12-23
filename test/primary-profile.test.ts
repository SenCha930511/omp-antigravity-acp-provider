import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AccountStore } from "../extension/account-store.ts";
import { authReady, keychain, secretService } from "../extension/auth-sync.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import { AntigravityRuntime, clearAntigravityAccountCredentials, clearAntigravityLegacyGlobalCredentials, syncAntigravityAccountCliToken, type TierConnection } from "../extension/runtime.mjs";
import { createLoginStub } from "./fixtures/login-stub.ts";

const MODEL_ID = "gemini-3.8-flash";

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

function cliToken(refresh = "synthetic-refresh", email?: string): string {
  return JSON.stringify({
    auth_method: "consumer",
    ...(email ? { id_token_email: email } : {}),
    token: { access_token: "synthetic-access", refresh_token: refresh, token_type: "Bearer" },
  });
}

function acpToken(refresh = "synthetic-refresh", email?: string): string {
  const claims = email ? Buffer.from(JSON.stringify({ email })).toString("base64url") : undefined;
  return JSON.stringify({
    ...(claims ? { id_token: `fixture.${claims}.signature` } : {}),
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
      async newSession() { connection.id = "primary-session"; return { sessionId: connection.id, modes: modes(), models }; },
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-primary-profile-"));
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

test("migrates a legacy CLI token into the profile without touching legacy files", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const token = cliToken("legacy-cli-refresh", "legacy@example.com");
  const legacyFile = path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token");
  writeJson(legacyFile, JSON.parse(token));

  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  const profileHome = store.primaryProfileHome();
  assert.equal(profileHome, path.join(stateDir, "profiles", "primary"));
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), token, "the legacy file must stay intact");
  assert.equal(store.primaryHealth().status, "oauth-refreshable");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(profileHome, "antigravity-acp")).mode & 0o777, 0o700);
  }

  // A profile login is never overwritten by a later legacy token change.
  writeJson(legacyFile, JSON.parse(cliToken("changed-legacy-refresh")));
  assert.equal(store.migrateLegacyPrimaryLogin(), "profile-present");
  assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
}));

test("migrates legacy acp_token.json into both profile ACP directories", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const token = acpToken("legacy-acp-refresh", "acp@example.com");
  const legacyFile = path.join(legacyHome, "antigravity-acp", "acp_token.json");
  writeJson(legacyFile, JSON.parse(token));

  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  const profileHome = store.primaryProfileHome();
  assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "acp_token.json"), "utf8"), token);
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "acp_token.json"), "utf8"), token);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), token);
  assert.equal(store.primaryHealth().status, "oauth-refreshable");
}));

test("migrates GCP ADC settings into the profile without overriding the real HOME", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const adcFile = path.join(root, "adc.json");
  writeJson(adcFile, { type: "authorized_user" });
  const legacyEnv = { HOME: path.join(root, "home"), GOOGLE_APPLICATION_CREDENTIALS: adcFile };
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv });
  const settings = JSON.stringify({ auth: { type: "agent-platform" }, gcp: { project: "proj-1" } });
  writeJson(path.join(legacyHome, "antigravity-acp", "settings.json"), JSON.parse(settings));

  assert.equal(store.legacyFileLoginPresent(), true);
  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  const profileHome = store.primaryProfileHome();
  assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "settings.json"), "utf8"), settings);
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "settings.json"), "utf8"), settings);
  assert.equal(store.primaryHealth().status, "gcp-adc");

  const env = store.primaryProfileEnv({ HOME: "/real/home", USERPROFILE: "/real/home" });
  assert.equal(env.HOME, "/real/home", "health env must keep the real HOME for gcloud ADC");
  assert.equal(env.USERPROFILE, "/real/home");
  assert.equal(env.GEMINI_HOME, profileHome);
  assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, "1");
}));

test("a logout marker in either profile ACP directory prevents migration", () => withIsolatedEnv(async root => {
  for (const markerDir of ["antigravity-acp", path.join(".gemini", "antigravity-acp")]) {
    const legacyHome = path.join(root, "legacy-" + markerDir.length);
    const stateDir = path.join(root, "state-" + markerDir.length);
    const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
    writeJson(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), JSON.parse(cliToken()));
    const marker = path.join(store.primaryProfileHome(), markerDir, "logged-out");
    writeJson(marker, { loggedOutAt: new Date().toISOString() });

    assert.equal(store.migrateLegacyPrimaryLogin(), "logged-out");
    assert.equal(fs.existsSync(path.join(store.primaryProfileHome(), "antigravity-acp", "antigravity-oauth-token")), false);
    assert.equal(store.primaryHealth().status, "missing");
  }
}));

test("an already-present profile login skips migration", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const profileToken = acpToken("profile-refresh", "profile@example.com");
  writeJson(path.join(store.primaryProfileHome(), "antigravity-acp", "acp_token.json"), JSON.parse(profileToken));
  const legacyToken = cliToken("legacy-refresh");
  writeJson(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), JSON.parse(legacyToken));

  assert.equal(store.migrateLegacyPrimaryLogin(), "profile-present");
  assert.equal(fs.readFileSync(path.join(store.primaryProfileHome(), "antigravity-acp", "acp_token.json"), "utf8"), profileToken);
  assert.equal(fs.existsSync(path.join(store.primaryProfileHome(), ".gemini", "antigravity-cli", "antigravity-oauth-token")), false);
  assert.equal(fs.readFileSync(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), "utf8"), legacyToken);
}));

test("a partially completed primary migration resumes and fills missing targets", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const legacyToken = cliToken("legacy-refresh", "legacy@example.com");
  writeJson(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), JSON.parse(legacyToken));
  const profileHome = store.primaryProfileHome();
  const newerProfileToken = cliToken("newer-profile-refresh", "profile@example.com");
  writeJson(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), JSON.parse(newerProfileToken));
  writeJson(path.join(profileHome, ".legacy-primary-migration.json"), { status: "in-progress" });

  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  assert.equal(
    fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"),
    newerProfileToken,
    "resume must not overwrite a newer profile credential",
  );
  assert.equal(
    fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"),
    legacyToken,
  );
  assert.equal(
    fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
    legacyToken,
  );
  assert.equal(store.primaryHealth().status, "oauth-refreshable");
  assert.equal(store.migrateLegacyPrimaryLogin(), "profile-present");
}));

test("a logout marker written during migration removes the files that migration installed", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  writeJson(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), JSON.parse(cliToken("legacy-refresh")));
  const profileHome = store.primaryProfileHome();
  const marker = path.join(profileHome, "antigravity-acp", "logged-out");
  const originalRename = fs.renameSync;
  let injected = false;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (!injected && String(to).endsWith("antigravity-oauth-token")) {
      writeJson(marker, { loggedOutAt: new Date().toISOString() });
      injected = true;
    }
    return originalRename(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.equal(store.migrateLegacyPrimaryLogin(), "logged-out");
    assert.equal(injected, true);
    assert.equal(fs.existsSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token")), false);
    assert.equal(fs.existsSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token")), false);
    assert.equal(store.primaryHealth().status, "missing");
  } finally {
    fs.renameSync = originalRename;
  }
}));

test("account token sync removes copied files when a logout marker lands during rename", () => withIsolatedEnv(async root => {
  const home = path.join(root, "profile");
  const source = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  writeJson(source, JSON.parse(cliToken("profile-refresh")));
  const acpDir = path.join(home, "antigravity-acp");
  const target = path.join(acpDir, "antigravity-oauth-token");
  const marker = path.join(acpDir, "logged-out");
  const originalRename = fs.renameSync;
  let injected = false;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (!injected && String(to).endsWith("antigravity-oauth-token")) {
      fs.mkdirSync(acpDir, { recursive: true });
      fs.writeFileSync(marker, "{}\n");
      injected = true;
    }
    return originalRename(from, to);
  }) as typeof fs.renameSync;
  try {
    assert.equal(syncAntigravityAccountCliToken(home, { respectLogoutMarker: true }), false);
    assert.equal(injected, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(home, ".gemini", "antigravity-acp", "antigravity-oauth-token")), false);
  } finally {
    fs.renameSync = originalRename;
  }
}));

test("primary login isolates HOME, USERPROFILE and GEMINI_HOME and writes only under the profile", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(legacyHome, { recursive: true });
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const profileHome = store.primaryProfileHome();
  const token = cliToken("primary-refresh", "primary@example.com");
  const envLogPath = path.join(root, "login-env.json");
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 1,
    loginExit: 0,
    tokenPath: path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    tokenContent: token,
    envLogPath,
  });
  const previousBin = process.env.OMP_ACP_LOGIN_BIN;
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  const connections: Array<{ accountGeminiHome?: string; env?: NodeJS.ProcessEnv }> = [];
  const runtime = new AntigravityRuntime(inferenceConnectionFactory(options => connections.push(options)), "yolo", {
    get: () => undefined, save: () => undefined, remove: () => undefined,
  } as never);
  runtime.setAccountStore(store);
  try {
    await runtime.loginGoogle(undefined, undefined, undefined, "primary");
    const env = JSON.parse(fs.readFileSync(envLogPath, "utf8")) as Record<string, string | undefined>;
    assert.equal(env.HOME, profileHome);
    assert.equal(env.USERPROFILE, profileHome);
    assert.equal(env.GEMINI_HOME, profileHome);
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, "1");
    assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(fs.existsSync(path.join(legacyHome, "antigravity-acp")), false, "legacy global storage must stay untouched");
    assert.equal(fs.existsSync(path.join(legacyHome, ".gemini")), false);
    assert.equal(connections.at(-1)?.accountGeminiHome, profileHome);
    assert.equal(connections.at(-1)?.env?.HOME, profileHome);
    assert.equal(connections.at(-1)?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(connections.at(-1)?.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
  } finally {
    await runtime.close().catch(() => undefined);
    if (previousBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
    else process.env.OMP_ACP_LOGIN_BIN = previousBin;
  }
}));

test("primary login syncs an agy 1.6 unified CLI token into the ACP profile", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(legacyHome, { recursive: true });
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const profileHome = store.primaryProfileHome();
  const token = cliToken("unified-refresh", "unified@example.com");
  const cliDir = path.join(profileHome, ".gemini", "antigravity-cli");
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 1,
    loginExit: 0,
    tokenPath: path.join(cliDir, "antigravity-oauth-token-unified"),
    tokenContent: token,
    extraFiles: [{ path: path.join(cliDir, "antigravity-oauth-token-unified-session"), content: "" }],
  });
  const previousBin = process.env.OMP_ACP_LOGIN_BIN;
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  const connections: Array<{ accountGeminiHome?: string }> = [];
  const runtime = new AntigravityRuntime(inferenceConnectionFactory(options => connections.push(options)), "yolo", {
    get: () => undefined, save: () => undefined, remove: () => undefined,
  } as never);
  runtime.setAccountStore(store);
  try {
    await runtime.loginGoogle(undefined, undefined, undefined, "primary");
    assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(connections.at(-1)?.accountGeminiHome, profileHome);
  } finally {
    await runtime.close().catch(() => undefined);
    if (previousBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
    else process.env.OMP_ACP_LOGIN_BIN = previousBin;
  }
}));

test("local logout removes an agy 1.6 unified CLI token and session marker", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-unified-logout-"));
  try {
    const home = path.join(root, "profile");
    const cliDir = path.join(home, ".gemini", "antigravity-cli");
    writeJson(path.join(cliDir, "antigravity-oauth-token-unified"), JSON.parse(cliToken("unified-refresh")));
    writeJson(path.join(cliDir, "antigravity-oauth-token-unified-session"), {});
    writeJson(path.join(home, ".gemini", "antigravity-acp", "antigravity-oauth-token"), JSON.parse(cliToken("unified-refresh")));

    clearAntigravityAccountCredentials(home);

    assert.equal(fs.existsSync(path.join(cliDir, "antigravity-oauth-token-unified")), false);
    assert.equal(fs.existsSync(path.join(cliDir, "antigravity-oauth-token-unified-session")), false);
    assert.equal(fs.existsSync(path.join(home, ".gemini", "antigravity-acp", "antigravity-oauth-token")), false);
    assert.equal(fs.existsSync(path.join(home, "antigravity-acp", "logged-out")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("detects and migrates an agy 1.6 unified legacy CLI login", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const token = cliToken("unified-legacy-refresh", "unified@example.com");
  const legacyCliDir = path.join(legacyHome, "antigravity-cli");
  writeJson(path.join(legacyCliDir, "antigravity-oauth-token-unified"), JSON.parse(token));
  writeJson(path.join(legacyCliDir, "antigravity-oauth-token-unified-session"), {});

  assert.equal(store.legacyFileLoginPresent(), true);
  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  const profileHome = store.primaryProfileHome();
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(fs.readFileSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(fs.readFileSync(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
  assert.equal(store.primaryHealth().status, "oauth-refreshable");
}));

test("inference spawns with the primary profile home", () => withIsolatedEnv(async root => {
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: path.join(root, "legacy"), legacyEnv: { HOME: path.join(root, "home") } });
  const spawned: Array<{ accountGeminiHome?: string }> = [];
  const runtime = new AntigravityRuntime(inferenceConnectionFactory(options => spawned.push(options)), "yolo", {
    get: () => undefined, save: () => undefined, remove: () => undefined,
  } as never);
  runtime.setAccountStore(store);
  try {
    const events: any[] = [];
    for await (const event of runtime.stream(
      { id: MODEL_ID, name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
        contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
      { sessionId: "primary-inference" },
    ).stream) events.push(event);
    assert.ok(events.some(event => event.type === "text_delta"), JSON.stringify(events));
    assert.equal(spawned.at(-1)?.accountGeminiHome, store.primaryProfileHome());
  } finally {
    await runtime.close();
  }
}));

test("anyAccountReady reads the primary profile and ignores the legacy global login", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const runtime = new AntigravityRuntime(() => { throw new Error("no spawn"); }, "yolo");
  runtime.setAccountStore(store);
  writeJson(path.join(legacyHome, "antigravity-acp", "acp_token.json"), JSON.parse(acpToken()));
  assert.equal(runtime.anyAccountReady(), false, "a legacy global login must not count as account readiness");
  writeJson(path.join(store.primaryProfileHome(), "antigravity-acp", "acp_token.json"), JSON.parse(acpToken()));
  assert.equal(runtime.anyAccountReady(), true);
  await runtime.close().catch(() => undefined);
}));

test("store-less runtime anyAccountReady reads the legacy global login", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy-gemini");
  writeJson(path.join(legacyHome, "antigravity-acp", "acp_token.json"), JSON.parse(acpToken()));
  const runtime = new AntigravityRuntime(() => { throw new Error("no spawn"); }, "yolo");
  assert.equal(runtime.anyAccountReady(), true);
  await runtime.close().catch(() => undefined);
}));

test("keychain-only legacy login does not make the profile ready and guidance mentions /login", () => withIsolatedEnv(async root => {
  const stateDir = path.join(root, "state");
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previousBin = process.env.AGY_ACP_BIN;
  process.env.AGY_ACP_BIN = cli;
  keychain.present = async () => true;
  secretService.present = async () => false;
  const hooks = new Map<string, Function>();
  let provider: any;
  let spawns = 0;
  try {
    const profileHome = path.join(stateDir, "profiles", "primary");
    assert.equal(await authReady(undefined, {
      primaryHome: profileHome,
      env: { ...process.env, GEMINI_HOME: profileHome, AGY_ACP_FORCE_FILE_STORAGE: "1" },
    }), false, "a global keychain entry must not satisfy the isolated profile");
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value; },
    }, stateDir, () => { spawns++; throw new Error("ACP must not spawn without a profile login"); });
    const events: any[] = [];
    for await (const event of provider.streamSimple(provider.models[0],
      { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) events.push(event);
    const message = events.find(event => event.type === "error")?.error?.errorMessage ?? "";
    assert.match(message, /not signed in/i);
    assert.match(message, /legacy global Antigravity login was found/i);
    assert.match(message, /\/login/i);
    assert.equal(spawns, 0);
    assert.equal(fs.existsSync(path.join(profileHome, "antigravity-acp", "acp_token.json")), false);
  } finally {
    await hooks.get("session_shutdown")?.({}, {});
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN;
    else process.env.AGY_ACP_BIN = previousBin;
  }
}));

test("shared daemon remains available for the primary profile and stays disabled for account homes", () => withIsolatedEnv(async root => {
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previousBin = process.env.AGY_ACP_BIN;
  process.env.AGY_ACP_BIN = cli;

  async function runScenario(config: unknown, stateDir: string, readyHome: string) {
    writeJson(path.join(stateDir, "config.json"), config);
    writeJson(path.join(stateDir, "models-cache.json"), {
      schemaVersion: 2,
      models: [{ modelId: MODEL_ID, name: "Gemini 3.8 Flash", selector: true }],
    });
    writeJson(path.join(readyHome, "antigravity-acp", "acp_token.json"), JSON.parse(acpToken()));
    const hooks = new Map<string, Function>();
    const created: any[] = [];
    let provider: any;
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value; },
    }, stateDir, inferenceConnectionFactory(options => created.push(options)));
    try {
      const events: any[] = [];
      for await (const event of provider.streamSimple(provider.models[0],
        { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) events.push(event);
      assert.ok(events.some(event => event.type === "text_delta"), JSON.stringify(events));
      return { created, stateDir };
    } finally {
      await hooks.get("session_shutdown")?.({}, {});
    }
  }

  try {
    const primaryState = fs.mkdtempSync(path.join(root, "primary-state-"));
    const profileHome = path.join(primaryState, "profiles", "primary");
    const primary = await runScenario({ runtimeSource: "cli", sharedDaemon: true }, primaryState, profileHome);
    const primaryOptions = primary.created.at(-1);
    assert.equal(primaryOptions?.accountGeminiHome, profileHome);
    assert.equal(primaryOptions?.sharedDaemon?.stateDir, primaryState);
    assert.equal(primaryOptions?.env?.GEMINI_HOME, profileHome);
    assert.equal(primaryOptions?.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
    assert.equal(primaryOptions?.env?.HOME, process.env.HOME, "shared-daemon env must keep the real HOME");

    const accountState = fs.mkdtempSync(path.join(root, "account-state-"));
    const accountHome = path.join(accountState, "accounts", "acct-a");
    const account = await runScenario({ runtimeSource: "cli", sharedDaemon: true, accounts: [{ id: "acct-a" }] }, accountState, accountHome);
    const accountOptions = account.created.at(-1);
    assert.equal(accountOptions?.accountGeminiHome, accountHome);
    assert.equal(accountOptions?.sharedDaemon, undefined, "non-primary account homes keep the daemon disabled");
    assert.equal(accountOptions?.env?.GEMINI_HOME, accountHome);
    assert.equal(accountOptions?.env?.AGY_ACP_FORCE_FILE_STORAGE, "1");
  } finally {
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN;
    else process.env.AGY_ACP_BIN = previousBin;
  }
}));

test("primary profile prepare does not create or modify legacy global ACP files", () => withIsolatedEnv(async root => {
  const legacyHome = process.env.GEMINI_HOME!;
  const cli = path.join(root, "agy-fixture");
  fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previousBin = process.env.AGY_ACP_BIN;
  process.env.AGY_ACP_BIN = cli;
  const legacyCliToken = cliToken("legacy-cli-refresh", "legacy@example.com");
  writeJson(path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token"), JSON.parse(legacyCliToken));

  async function prepareAndStream(stateDir: string) {
    writeJson(path.join(stateDir, "config.json"), { runtimeSource: "cli" });
    writeJson(path.join(stateDir, "models-cache.json"), {
      schemaVersion: 2,
      models: [{ modelId: MODEL_ID, name: "Gemini 3.8 Flash", selector: true }],
    });
    const hooks = new Map<string, Function>();
    let provider: any;
    await registerOmpAdapter({
      on: (name, handler) => hooks.set(name, handler as Function),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value; },
    }, stateDir, inferenceConnectionFactory());
    try {
      const events: any[] = [];
      for await (const event of provider.streamSimple(provider.models[0],
        { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) events.push(event);
      assert.ok(events.some(event => event.type === "text_delta"), JSON.stringify(events));
    } finally {
      await hooks.get("session_shutdown")?.({}, {});
    }
  }

  try {
    const stateA = fs.mkdtempSync(path.join(root, "state-a-"));
    await prepareAndStream(stateA);
    assert.equal(fs.existsSync(path.join(legacyHome, "antigravity-acp")), false,
      "prepareRuntime must not create the legacy global ACP tree");
    assert.equal(fs.readFileSync(path.join(stateA, "profiles", "primary", "antigravity-acp", "antigravity-oauth-token"), "utf8"), legacyCliToken);

    const legacyAcpToken = path.join(legacyHome, "antigravity-acp", "antigravity-oauth-token");
    const oldToken = cliToken("older-acp-refresh", "older@example.com");
    writeJson(legacyAcpToken, JSON.parse(oldToken));
    const oldTime = new Date(1_000_000);
    fs.utimesSync(legacyAcpToken, oldTime, oldTime);
    const before = fs.statSync(legacyAcpToken);
    const stateB = fs.mkdtempSync(path.join(root, "state-b-"));
    await prepareAndStream(stateB);
    assert.equal(fs.readFileSync(legacyAcpToken, "utf8"), oldToken, "prepareRuntime must not overwrite the legacy ACP token");
    assert.equal(fs.statSync(legacyAcpToken).mtimeMs, before.mtimeMs);
    assert.equal(fs.readFileSync(path.join(stateB, "profiles", "primary", "antigravity-acp", "antigravity-oauth-token"), "utf8"), legacyCliToken,
      "migration keeps using the newer legacy CLI token for the profile");
  } finally {
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN;
    else process.env.AGY_ACP_BIN = previousBin;
  }
}));

test("profile logout clears profile files without touching legacy global files", () => withIsolatedEnv(async root => {
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: path.join(root, "home") } });
  const legacyAcpToken = path.join(legacyHome, "antigravity-acp", "acp_token.json");
  const legacyCliToken = path.join(legacyHome, "antigravity-cli", "antigravity-oauth-token");
  writeJson(legacyAcpToken, JSON.parse(acpToken("legacy-acp", "legacy@example.com")));
  writeJson(legacyCliToken, JSON.parse(cliToken("legacy-cli")));
  assert.equal(store.migrateLegacyPrimaryLogin(), "migrated");
  const profileHome = store.primaryProfileHome();

  const runtime = new AntigravityRuntime(() => { throw new Error("no spawn"); }, "yolo", {
    get: () => undefined, save: () => undefined, remove: () => undefined, clear: async () => {},
  } as never);
  runtime.setAccountStore(store);
  await runtime.logout();

  assert.equal(fs.existsSync(path.join(profileHome, "antigravity-acp", "acp_token.json")), false);
  assert.equal(fs.existsSync(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token")), false);
  assert.equal(fs.existsSync(path.join(profileHome, ".gemini", "antigravity-acp", "acp_token.json")), false);
  assert.equal(fs.existsSync(path.join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token")), false);
  assert.equal(fs.existsSync(path.join(profileHome, "antigravity-acp", "logged-out")), true);
  assert.equal(fs.existsSync(legacyAcpToken), true, "legacy global files must stay untouched");
  assert.equal(fs.existsSync(legacyCliToken), true);
  assert.equal(fs.existsSync(path.join(legacyHome, "antigravity-acp", "logged-out")), false);
}));

test("legacy global cleanup removes only the legacy ACP tree and CLI token", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-legacy-global-"));
  try {
    const legacyHome = path.join(root, "legacy");
    const profileHome = path.join(root, "state", "profiles", "primary");
    const accountHome = path.join(root, "state", "accounts", "acct-a");
    const legacyAcp = path.join(legacyHome, "antigravity-acp");
    const legacyCliDir = path.join(legacyHome, "antigravity-cli");
    const legacyCli = path.join(legacyCliDir, "antigravity-oauth-token");
    const legacyUnified = path.join(legacyCliDir, "antigravity-oauth-token-unified");
    const legacyUnifiedSession = path.join(legacyCliDir, "antigravity-oauth-token-unified-session");
    writeJson(path.join(legacyAcp, "acp_token.json"), JSON.parse(acpToken("legacy-acp", "legacy@example.com")));
    writeJson(path.join(legacyAcp, "antigravity-oauth-token"), JSON.parse(cliToken("legacy-acp-cli")));
    writeJson(path.join(legacyAcp, "settings.json"), { auth: { type: "oauth-personal" }, gcp: { project: "p" } });
    writeJson(legacyCli, JSON.parse(cliToken("legacy-cli")));
    writeJson(legacyUnified, JSON.parse(cliToken("legacy-unified")));
    writeJson(legacyUnifiedSession, {});
    const profileToken = path.join(profileHome, "antigravity-acp", "acp_token.json");
    const accountToken = path.join(accountHome, "antigravity-acp", "acp_token.json");
    writeJson(profileToken, JSON.parse(acpToken("profile-refresh")));
    writeJson(accountToken, JSON.parse(acpToken("account-refresh")));

    clearAntigravityLegacyGlobalCredentials({ GEMINI_HOME: legacyHome, HOME: path.join(root, "home") });

    assert.equal(fs.existsSync(path.join(legacyAcp, "acp_token.json")), false);
    assert.equal(fs.existsSync(path.join(legacyAcp, "antigravity-oauth-token")), false);
    assert.equal(fs.existsSync(legacyCli), false);
    assert.equal(fs.existsSync(legacyUnified), false);
    assert.equal(fs.existsSync(legacyUnifiedSession), false);
    assert.equal(fs.existsSync(path.join(legacyAcp, "logged-out")), true);
    const settings = JSON.parse(fs.readFileSync(path.join(legacyAcp, "settings.json"), "utf8"));
    assert.equal(settings.auth, undefined);
    assert.deepEqual(settings.gcp, { project: "p" });
    assert.equal(fs.existsSync(profileToken), true, "the primary profile home stays intact");
    assert.equal(fs.existsSync(accountToken), true, "account homes stay intact");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
