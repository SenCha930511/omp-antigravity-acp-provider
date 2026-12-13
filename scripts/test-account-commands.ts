import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAntigravityCommandHandler } from "../extension/commands.ts";
import { AccountStore } from "../extension/account-store.ts";

const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-account-cmd-"));
const geminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-account-cmd-gemini-"));
const store = new AccountStore(stateDir, { legacyGeminiHome: geminiHome, legacyEnv: { HOME: geminiHome } as NodeJS.ProcessEnv });
store.register("acct-a", "a@example.com");
store.register("acct-b", "b@example.com");

let current: string | undefined;
const notices: string[] = [];
const auth = {
  watchOmpCredentials() {},
  async beginFreshGoogleLogin() { return {} as never; },
  noteLoginSucceeded() {},
  cancelFreshGoogleLogin() {},
  async performCommandLogout() { return { keychainRemoved: undefined, keyringRemoved: undefined, ompMarker: "absent" as const }; },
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
await run("logout acct-a", ctx);
assert.equal(store.get("acct-a"), undefined, "logout <id> removes only that account");
assert.ok(store.get("acct-b"), "other accounts stay registered");

await run("logout", ctx);
assert.equal(store.list().length, 0, "bare logout with a single account clears it");
assert.equal(current, undefined, "the active account hint is cleared with it");

await assert.rejects(run("login ../evil", ctx), /Usage:/, "unsafe account ids are refused");
await assert.rejects(run("login a b", ctx), /Usage:/, "extra words are refused");

console.log("Account commands use, accounts, logout and login argument handling: PASS");
