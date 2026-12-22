import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AccountStore } from "../extension/account-store.ts";
import { AntigravityRuntime, type TierConnection } from "../extension/runtime.mjs";
import { createLoginStub } from "./fixtures/login-stub.ts";

test("fresh legacy login runs agy login even when status reports signed in and syncs the CLI token", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-legacy-login-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedGeminiHome = process.env.GEMINI_HOME;
  const savedLoginBin = process.env.OMP_ACP_LOGIN_BIN;
  const savedLoginMode = process.env.OMP_ACP_LOGIN_MODE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMP_ACP_LOGIN_MODE = "browser";
  delete process.env.GEMINI_HOME;
  const token = JSON.stringify({ token: { refresh_token: "synthetic-refresh" } });
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 0,
    loginExit: 0,
    tokenPath: path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    tokenContent: token,
  });
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  const runtime = new AntigravityRuntime(() => {
    const exit = Promise.withResolvers<void>();
    const connection = {
      process: { alive: true, exited: exit.promise },
      async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
      async newSession() { return { sessionId: "login-session", configOptions: [] }; },
      async discardSession() {},
      async close() {
        connection.process.alive = false;
        exit.resolve();
      },
    };
    return connection as unknown as TierConnection;
  }, "yolo", { get: () => undefined, save: () => undefined, remove: () => undefined } as never);
  try {
    await runtime.loginGoogle(undefined, undefined, {
      showAuthorizationUrl() {},
      promptForCallback: async () => "authorization-code",
    });
    assert.deepEqual(fs.readFileSync(stub.log, "utf8").replace(/\r\n?/g, "\n").trim().split("\n"), ["login --status", "login"]);
    assert.equal(fs.readFileSync(path.join(home, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
  } finally {
    await runtime.close().catch(() => undefined);
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    if (savedGeminiHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedGeminiHome;
    if (savedLoginBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN; else process.env.OMP_ACP_LOGIN_BIN = savedLoginBin;
    if (savedLoginMode === undefined) delete process.env.OMP_ACP_LOGIN_MODE; else process.env.OMP_ACP_LOGIN_MODE = savedLoginMode;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("account login isolates HOME, forces CLI file storage, and copies the token into the ACP profile", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-account-login-"));
  const legacyHome = path.join(root, "legacy");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(legacyHome, { recursive: true });
  const store = new AccountStore(stateDir, { legacyGeminiHome: legacyHome, legacyEnv: { HOME: legacyHome } });
  store.register("acct-a", "old@example.com");
  const accountHome = store.homeOf("acct-a");
  fs.mkdirSync(path.join(accountHome, "antigravity-acp"), { recursive: true });

  const token = JSON.stringify({
    auth_method: "consumer",
    id_token_email: "new@example.com",
    token: { access_token: "synthetic-access", refresh_token: "synthetic-refresh", token_type: "Bearer" },
  });
  const envLogPath = path.join(root, "login-env.json");
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 1,
    loginExit: 0,
    tokenPath: path.join(accountHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    tokenContent: token,
    envLogPath,
  });
  const previousBin = process.env.OMP_ACP_LOGIN_BIN;
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  const connections: Array<{ accountGeminiHome?: string; env?: NodeJS.ProcessEnv }> = [];
  const runtime = new AntigravityRuntime((options) => {
    connections.push(options);
    const exit = Promise.withResolvers<void>();
    const connection = {
      process: { alive: true, exited: exit.promise },
      async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
      async newSession() { return { sessionId: "login-session", configOptions: [] }; },
      async discardSession() {},
      async close() {
        connection.process.alive = false;
        exit.resolve();
      },
    };
    return connection as unknown as TierConnection;
  }, "yolo", { get: () => undefined, save: () => undefined, remove: () => undefined } as never);
  runtime.setAccountStore(store);
  try {
    await runtime.loginGoogle(undefined, undefined, undefined, "acct-a");
    const env = JSON.parse(fs.readFileSync(envLogPath, "utf8")) as Record<string, string | undefined>;
    assert.equal(env.HOME, accountHome);
    assert.equal(env.USERPROFILE, accountHome);
    assert.equal(env.GEMINI_HOME, accountHome);
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(fs.readFileSync(path.join(accountHome, "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(fs.readFileSync(path.join(accountHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"), token);
    assert.equal(connections.at(-1)?.accountGeminiHome, accountHome);
  } finally {
    await runtime.close().catch(() => undefined);
    if (previousBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
    else process.env.OMP_ACP_LOGIN_BIN = previousBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
