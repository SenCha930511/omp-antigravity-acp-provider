import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAntigravityCommandHandler } from "../extension/commands.ts";
import { AccountStore } from "../extension/account-store.ts";
import { AntigravityRuntime } from "../extension/runtime.mjs";
import { registerOmpAdapter } from "../extension/index.ts";
import { keychain, secretService } from "../extension/auth-sync.ts";

// Keep diagnostics probes away from the developer's real platform stores.
keychain.present = async () => false;
keychain.remove = async () => false;
secretService.present = async () => undefined;

const tempDirs: string[] = [];
async function makeTemp(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

try {
const stateDir = await makeTemp("omp-account-cmd-");
const geminiHome = await makeTemp("omp-account-cmd-gemini-");
const store = new AccountStore(stateDir, { legacyGeminiHome: geminiHome, legacyEnv: { HOME: geminiHome } as NodeJS.ProcessEnv });
store.register("acct-a", "a@example.com");
store.register("acct-b", "b@example.com");

let current: string | undefined;
const notices: string[] = [];
const logoutCalls: Array<{ global?: boolean } | undefined> = [];
const auth = {
  watchOmpCredentials() {},
  async beginFreshGoogleLogin() { return {} as never; },
  noteLoginSucceeded() {},
  cancelFreshGoogleLogin() {},
  async performCommandLogout(_ctx: unknown, options?: { global?: boolean }) {
    logoutCalls.push(options);
    return options?.global
      ? { keychainRemoved: true, keyringRemoved: true, ompMarker: "absent" as const }
      : { keychainRemoved: undefined, keyringRemoved: undefined, ompMarker: "absent" as const };
  },
};
const deps: any = {
  configPath: path.join(stateDir, "config.json"),
  contextPath: path.join(stateDir, "context.json"),
  toolPolicyPath: path.join(stateDir, "tools.json"),
  cleanup: { start() {}, status: () => ({}), collect: async () => 0 },
  connections: new Set(),
  auth,
  catalog: { currentModels: [] },
  prepareRuntime: async () => {},
  accountStore: store,
  setCurrentAccount: (id: string | undefined) => { current = id; },
  getCurrentAccount: () => current,
  getRuntimeForSession: () => ({ runtime: { setCurrentAccount() {} }, provider: { auth: { oauth: { login: async () => ({}) } } } }),
  peekRuntimeForSession: () => undefined,
  getSavedSessionCount: () => 0,
  getPermissionMode: () => "default",
  getAllRuntimes: () => [],
  closeAllRuntimes: async () => {},
  getContextSettings: () => ({ defaults: {}, models: {} }),
  getToolPolicy: () => ({}),
};
const ctx: any = { ui: { notify: (text: string) => notices.push(text), input: async () => "x" }, sessionManager: { getSessionId: () => "s" } };
const run = createAntigravityCommandHandler(deps);

await run("use acct-b", ctx);
assert.equal(current, "acct-b", "use selects the registered account");
await assert.rejects(run("use ghost", ctx), /Unknown account/);
await assert.rejects(run("use", ctx), /Usage:/);

await run("accounts", ctx);
const listing = notices.pop() ?? "";
assert.match(listing, /acct-a/);
assert.match(listing, /acct-b/);

await assert.rejects(run("logout", ctx), /Usage:.*multiple accounts/, "bare logout with several accounts needs an id");
await assert.rejects(run("logout ghost", ctx), /Usage:.*unknown account/);
for (const bad of ["logout --global acct-a", "logout acct-a --global", "logout --global extra"]) {
  await assert.rejects(run(bad, ctx), /Usage: \/antigravity-acp logout \[account-id\|--global\]/,
    "--global rejects an account id and extra arguments");
}
await run("logout --global", ctx);
assert.deepEqual(logoutCalls.at(-1), { global: true }, "--global works with multiple accounts registered");
assert.match(notices.pop() ?? "", /system keyring entry cleared/, "global logout reports platform cleanup");
assert.ok(store.get("acct-a") && store.get("acct-b"), "the coordinator stub leaves the registry to the real adapter");
await run("logout acct-a", ctx);
assert.equal(store.get("acct-a"), undefined, "logout <id> removes only that account");
assert.ok(store.get("acct-b"), "other accounts stay registered");

await run("logout", ctx);
assert.equal(store.list().length, 0, "bare logout with a single account clears it");
assert.equal(current, undefined, "the active account hint is cleared with it");
assert.equal(logoutCalls.at(-1), undefined, "bare logout stays local");
assert.doesNotMatch(notices.pop() ?? "", /keychain|keyring/, "local logout summary omits platform stores");

await assert.rejects(run("login ../evil", ctx), /Usage:/, "unsafe account ids are refused");
await assert.rejects(run("login a b", ctx), /Usage:/, "extra words are refused");

{
  const logoutState = await makeTemp("omp-account-logout-");
  const logoutHome = await makeTemp("omp-account-logout-gemini-");
  const logoutStore = new AccountStore(logoutState, { legacyGeminiHome: logoutHome, legacyEnv: { HOME: logoutHome } as NodeJS.ProcessEnv });
  logoutStore.register("acct-a", "a@example.com");
  const acpDir = path.join(logoutStore.homeOf("acct-a"), "antigravity-acp");
  await fs.mkdir(acpDir, { recursive: true });
  const tokenPath = path.join(acpDir, "acp_token.json");
  await fs.writeFile(tokenPath, JSON.stringify({ refresh_token: "live-token" }));
  const cliTokenPath = path.join(logoutStore.homeOf("acct-a"), ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const cliAcpTokenPath = path.join(logoutStore.homeOf("acct-a"), ".gemini", "antigravity-acp", "antigravity-oauth-token");
  for (const file of [cliTokenPath, cliAcpTokenPath]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ token: { refresh_token: "stale" } }));
  }
  let logoutCurrent: string | undefined = "acct-a";
  let live = true;
  let tokenAtClose: boolean | undefined;
  const logoutDeps: any = {
    ...deps,
    accountStore: logoutStore,
    setCurrentAccount: (id: string | undefined) => { logoutCurrent = id; },
    getCurrentAccount: () => logoutCurrent,
    closeAccountProcesses: async (id: string) => {
      assert.equal(id, "acct-a");
      tokenAtClose = existsSync(tokenPath);
      live = false;
    },
  };
  const runLogout = createAntigravityCommandHandler(logoutDeps);
  await runLogout("logout acct-a", ctx);
  assert.equal(live, false, "account logout closes the live process");
  assert.equal(tokenAtClose, true, "credentials are removed only after the live process closes");
  assert.equal(existsSync(tokenPath), false, "account logout removes the stored token");
  assert.equal(existsSync(cliTokenPath), false, "account logout removes the CLI token");
  assert.equal(existsSync(cliAcpTokenPath), false, "account logout removes the CLI ACP token");
  assert.equal(existsSync(path.join(acpDir, "logged-out")), true, "account logout keeps the logout marker");
  assert.equal(logoutStore.get("acct-a"), undefined, "account logout removes the registry entry");
}

{
  const loginState = await makeTemp("omp-account-login-");
  const loginHome = await makeTemp("omp-account-login-gemini-");
  const savedGeminiHome = process.env.GEMINI_HOME;
  const savedAgyBin = process.env.AGY_ACP_BIN;
  const savedSecretApplicable = secretService.applicable;
  const savedSecretPresent = secretService.present;
  const savedSecretAccountEmail = secretService.accountEmail;
  process.env.GEMINI_HOME = loginHome;
  process.env.AGY_ACP_BIN = process.execPath;
  secretService.applicable = false;
  secretService.present = async () => undefined;
  secretService.accountEmail = async () => undefined;
  const originalLoginGoogle = AntigravityRuntime.prototype.loginGoogle;
  let failingAccount: string | undefined;
  AntigravityRuntime.prototype.loginGoogle = async function (_signal: any, _progress: any, _manual: any, accountId?: string) {
    if (failingAccount && failingAccount === accountId) throw new Error("Antigravity OAuth login cancelled");
    const home = accountId ? path.join(loginState, "accounts", accountId) : loginHome;
    const directory = path.join(home, "antigravity-acp");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({ refresh_token: "token-" + (accountId ?? "legacy") }));
  } as any;
  let command: any;
  let shutdown: ((event: unknown, ctx: unknown) => unknown) | undefined;
  try {
    await registerOmpAdapter({
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        if (name === "session_shutdown") shutdown = handler;
      },
      registerProvider() {}, registerTool() {},
      registerCommand(_name: string, registered: any) { command = registered; },
    } as any, loginState);
    const loginCtx: any = { ui: { notify() {}, input: async () => "x" }, sessionManager: { getSessionId: () => "fixture" } };
    const loginStore = new AccountStore(loginState, { legacyGeminiHome: loginHome, legacyEnv: { HOME: loginHome } as NodeJS.ProcessEnv });
    const tokenOf = (id: string) => path.join(loginStore.homeOf(id), "antigravity-acp", "acp_token.json");
    const staleCliToken = path.join(loginStore.homeOf("acct-a"), ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await fs.mkdir(path.dirname(staleCliToken), { recursive: true });
    await fs.writeFile(staleCliToken, JSON.stringify({ token: { refresh_token: "stale" } }));

    await command.handler("login acct-a", loginCtx);
    assert.ok(loginStore.get("acct-a"), "login registers the requested account");
    assert.equal(existsSync(staleCliToken), false, "fresh account login clears the account CLI token");
    assert.equal(existsSync(tokenOf("acct-a")), true, "login stores the account token");
    assert.equal(existsSync(path.join(loginStore.homeOf("acct-a"), "antigravity-acp", "logged-out")), false,
      "successful account login clears its logout marker");

    await command.handler("login acct-b", loginCtx);
    assert.ok(loginStore.get("acct-a"), "adding a second account keeps the first registration");
    assert.equal(existsSync(tokenOf("acct-a")), true, "adding a second account keeps the first account token");
    assert.ok(loginStore.get("acct-b"), "the second account is registered");
    assert.equal(existsSync(tokenOf("acct-b")), true, "the second account token is stored");

    failingAccount = "acct-c";
    await assert.rejects(command.handler("login acct-c", loginCtx), /cancelled/);
    assert.ok(loginStore.get("acct-a") && loginStore.get("acct-b"), "a failed new login keeps every registered account");
    assert.equal(existsSync(tokenOf("acct-a")) && existsSync(tokenOf("acct-b")), true, "a failed new login keeps existing tokens");
    assert.equal(loginStore.get("acct-c"), undefined, "a failed new login is not registered");
    assert.equal(existsSync(path.join(loginState, "accounts", "acct-c")), false, "a failed new login removes its new home");

    failingAccount = "acct-a";
    const sentinel = path.join(loginStore.homeOf("acct-a"), "keep.txt");
    await fs.writeFile(sentinel, "keep");
    await assert.rejects(command.handler("login acct-a", loginCtx), /cancelled/);
    assert.equal(existsSync(sentinel), true, "a failed named login keeps the existing account home");
    assert.ok(loginStore.get("acct-a"), "a failed named login keeps the existing registration");
    assert.equal(existsSync(tokenOf("acct-b")), true, "a failed named login keeps other accounts' tokens");

    failingAccount = undefined;
    await command.handler("login acct-a", loginCtx);
    assert.ok(loginStore.get("acct-a"), "re-authenticating an existing account keeps it registered");
    assert.equal(existsSync(tokenOf("acct-b")), true, "re-authenticating an account keeps other accounts' tokens");
  } finally {
    await shutdown?.({}, {});
    AntigravityRuntime.prototype.loginGoogle = originalLoginGoogle;
    secretService.applicable = savedSecretApplicable;
    secretService.present = savedSecretPresent;
    secretService.accountEmail = savedSecretAccountEmail;
    if (savedGeminiHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedGeminiHome;
    if (savedAgyBin === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = savedAgyBin;
  }
}

console.log("Account commands use, accounts, logout, login isolation and failure handling: PASS");
} finally {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
}
