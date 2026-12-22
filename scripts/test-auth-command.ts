// Offline auth command integration test; requires Bun but never launches ACP,
// never touches the real ~/.gemini directory, OMP state, the macOS keychain or
// the Linux Secret Service keyring.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerOmpAdapter, keychain, logoutFollow } from "../extension/index.ts";
import { AccountStore } from "../extension/account-store.ts";
import { secretService } from "../extension/auth-sync.ts";
import { AntigravityRuntime } from "../extension/runtime.mjs";
import { SessionRuntimePool } from "../extension/runtime-pool.ts";

const MARKER = "pi-antigravity-acp:managed-by-antigravity";
const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-command-"));
const geminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-gemini-"));
const profileHome = path.join(stateDir, "profiles", "primary");
const profileAcp = path.join(profileHome, "antigravity-acp");
// Isolate every Antigravity-owned path the handlers touch.
process.env.GEMINI_HOME = geminiHome;
// A local executable makes ensureAntigravityAcpReady resolve offline; the
// loginGoogle prototype stub below keeps it from ever being spawned.
process.env.AGY_ACP_BIN = process.execPath;
const originalApplicable = keychain.applicable;
const originalPresent = keychain.present;
const originalRemove = keychain.remove;
const originalSecretPresent = secretService.present;
const originalSecretRemove = secretService.remove;
const originalSecretApplicable = secretService.applicable;
const originalLoginGoogle = AntigravityRuntime.prototype.loginGoogle;
const originalPoolValues = SessionRuntimePool.prototype.values;
const originalDelayMs = logoutFollow.delayMs;
const originalRetryMs = logoutFollow.retryMs;
const originalRemovalRetryMs = logoutFollow.removalRetryMs;
logoutFollow.delayMs = 10;
logoutFollow.retryMs = 20;
const keychainCalls: string[] = [];
const hooks = new Map<string, Function>();
let command: any;
try {
  // This fixture exercises a removable macOS keychain on every host; keep the
  // Linux Secret Service probe away from the real user keyring.
  keychain.applicable = true;
  secretService.present = async () => undefined;
  secretService.remove = async () => undefined;
  secretService.applicable = false;
  let keychainEntry = true;
  keychain.present = async () => { keychainCalls.push("present"); return keychainEntry; };
  keychain.remove = async () => {
    keychainCalls.push("remove");
    if (!keychainEntry) return false;
    keychainEntry = false;
    return true;
  };
  const registrations: boolean[] = [];
  await registerOmpAdapter({
    on(name: string, handler: Function) { hooks.set(name, handler); },
    registerProvider(_name: string, config: any) { registrations.push(Boolean(config?.apiKey)); }, registerTool() {},
    registerCommand(_name: string, registered: any) { command = registered; },
  }, stateDir);
  // A fresh profile keeps the non-secret config fallback so the catalog lists.
  assert.deepEqual(registrations, [true]);

  const notices: string[] = [];
  const inputs: { message: string; placeholder?: string; secret?: boolean }[] = [];
  const ompCredentials = new Map<string, any>();
  let refreshCalls = 0;
  const baseContext = {
    ui: { notify: (text: string) => notices.push(text), input: async (message: string, placeholder?: string, options?: { secret?: boolean }) => { inputs.push({ message, placeholder, secret: options?.secret }); return "http://127.0.0.1:45678/?state=abc&code=xyz"; } },
    sessionManager: { getSessionId: () => "fixture" },
  };
  const context = { ...baseContext, modelRegistry: {
    authStorage: {
      credentials: (() => {
        const generationListeners: (() => void)[] = [];
        return {
          getOAuth: (provider: string) => ompCredentials.get(provider),
          remove: async (provider: string) => { ompCredentials.delete(provider); for (const listener of generationListeners) listener(); },
          onGeneration: (listener: () => void) => { generationListeners.push(listener); return () => {}; },
          generationListeners,
        };
      })(),
      keys: { describe: () => "local store (oauth marker)" },
    },
    refreshProvider: async () => { refreshCalls++; },
  } };
  ompCredentials.set("antigravity-acp-provider", { type: "oauth", refresh: MARKER, access: MARKER, expires: Number.MAX_SAFE_INTEGER, authorizedAt: 1234567890123, email: "marker@example.com" });
  const sessionRecord = {
    piSessionId: "018f24e1-7cbb-7000-8000-000000000001", acpSessionId: "018f24e1-7cbb-7000-8000-000000000002",
    acpModelId: "gemini-3.8-flash", cwd: stateDir, messageCount: 2, historyFingerprint: "f".repeat(64),
    expectedAssistantFingerprint: "a".repeat(64), lastActive: Date.now(),
  };
  await fs.writeFile(path.join(stateDir, "sessions.json"), JSON.stringify([sessionRecord], null, 2));

  // account: read-only view over OMP marker and the isolated primary profile.
  await command.handler("account", context);
  const account = notices.pop();
  assert.match(account, /Antigravity ACP account/);
  assert.match(account, /Google account:\s+not signed in/);
  assert.match(account, /ACP authentication:\s+missing/);
  assert.match(account, /Credential storage:\s+secure file \(isolated profile; AGY_ACP_FORCE_FILE_STORAGE=1\)/);
  assert.match(account, /Legacy login:\s+present · run \/login to move it into the isolated profile or \/antigravity-acp logout --global to remove it/);
  assert.match(account, /Logout:.*--global also clears the legacy global agy keychain, keyring and CLI token/);
  assert.match(account, /OMP login marker:\s+present · non-secret managed marker · authorized 2009-02-13T23:31:30\.123Z · account marker@example\.com/);
  assert.match(account, /OMP auth source:\s+local store \(oauth marker\)/);
  assert.match(account, /Saved ACP sessions:\s+1/);
  assert.match(account, /Permission:\s+default/);
  assert.match(account, /Active sessions:\s+0/);
  await assert.rejects(command.handler("account extra", context), /Usage:/);

  // doctor: read-only report shares the same logout and legacy-login hints.
  await command.handler("doctor", context);
  const doctor = notices.pop();
  assert.match(doctor, /^Antigravity ACP doctor \(read-only\)/);
  assert.match(doctor, /Logout:.*--global also clears the legacy global agy keychain, keyring and CLI token/);
  assert.match(doctor, /Legacy login:\s+present · run \/login to move it into the isolated profile or \/antigravity-acp logout --global to remove it/);

  // A stored id_token file provides the account email without keychain access.
  const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  await fs.mkdir(profileAcp, { recursive: true });
  await fs.writeFile(path.join(profileAcp, "acp_token.json"),
    JSON.stringify({ id_token: `${b64url({ alg: "RS256" })}.${b64url({ email: "acp-file@example.com" })}.sig` }));
  await command.handler("account", context);
  assert.match(notices.pop(), /Google account:\s+acp-file@example\.com/);

  // login: upstream OAuth flow stubbed at loginGoogle; the command must map
  // OMP dialogs onto the upstream interaction and return the pasted callback.
  const loginSeen: { pasted?: string } = {};
  AntigravityRuntime.prototype.loginGoogle = async function (_signal: any, onProgress: any, manual: any) {
    onProgress?.("Stub login progress");
    manual.showAuthorizationUrl("https://accounts.google.com/o/oauth2/v2/auth?scope=test", "Open the authorization URL");
    loginSeen.pasted = await manual.promptForCallback();
  } as any;
  // A stale profile token must be cleared so the login cannot reuse the old account.
  await fs.mkdir(profileAcp, { recursive: true });
  await fs.writeFile(path.join(profileAcp, "acp_token.json"), JSON.stringify({ refresh_token: "stale" }));
  const keychainCallsBeforeLogin = keychainCalls.length;
  await command.handler("login", context);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].message, "Paste the final localhost callback URL (or authorization code):");
  assert.equal(inputs[0].placeholder, "http://127.0.0.1:PORT/?state=…&code=…");
  assert.equal(inputs[0].secret, true);
  assert.equal(loginSeen.pasted, "http://127.0.0.1:45678/?state=abc&code=xyz");
  const loginNotice = notices.join("\n");
  assert.ok(loginNotice.includes("Stub login progress"));
  assert.ok(loginNotice.includes("https://accounts.google.com/o/oauth2/v2/auth?scope=test"));
  assert.ok(loginNotice.includes("Antigravity Google login finished — fresh sign-in"), notices.join(" | "));
  assert.ok(loginNotice.includes("fresh sign-in"), notices.join(" | "));
  await assert.rejects(fs.access(path.join(profileAcp, "acp_token.json")));
  await assert.rejects(fs.access(path.join(stateDir, "sessions.json")),
    "Fresh login must not restore ACP mappings owned by the previous Google account");
  assert.equal(JSON.parse(await fs.readFile(path.join(profileAcp, "settings.json"), "utf8").catch(() => "{}")).auth, undefined);
  assert.equal(keychainCalls.length, keychainCallsBeforeLogin,
    "An isolated login must not probe or remove the legacy platform keychain entry");
  // login must refuse while an Antigravity request is active.
  SessionRuntimePool.prototype.values = function () { return [{ isBusy: () => true }]; } as any;
  await assert.rejects(command.handler("login", context), /Wait for active Antigravity requests/);
  SessionRuntimePool.prototype.values = originalPoolValues;
  await assert.rejects(command.handler("login extra more", context), /Usage:/); // login [account-id] is valid; extra words are not

  // logout with active work must refuse rather than tear down live sessions.
  SessionRuntimePool.prototype.values = function () { return [{ isBusy: () => true }]; } as any;
  await assert.rejects(command.handler("logout", context), /Wait for active Antigravity requests/);
  SessionRuntimePool.prototype.values = originalPoolValues;
  assert.ok(ompCredentials.has("antigravity-acp-provider"), "Refused logout must keep the OMP marker");

  // logout with one failing runtime must not let another runtime clear shared
  // sessions or credentials. The auth coordinator clears those only after the
  // whole pool has closed successfully.
  await fs.mkdir(profileAcp, { recursive: true });
  await fs.writeFile(path.join(profileAcp, "acp_token.json"), JSON.stringify({ refresh_token: "secret-ref" }));
  await fs.writeFile(path.join(stateDir, "sessions.json"), JSON.stringify([sessionRecord], null, 2));
  let sharedSessionClears = 0;
  const sharedSessionStore = { clear: async () => { sharedSessionClears++; } };
  const runtimeA = Object.create(AntigravityRuntime.prototype) as AntigravityRuntime;
  Object.assign(runtimeA, {
    disposed: false,
    quotaCache: undefined,
    quotaCacheOwner: undefined,
    closeBindings: async () => {},
    activeConnections: new Set(),
    sessionStore: sharedSessionStore,
  });
  const runtimeB = Object.create(AntigravityRuntime.prototype) as AntigravityRuntime;
  Object.assign(runtimeB, {
    disposed: false,
    quotaCache: undefined,
    quotaCacheOwner: undefined,
    closeBindings: async () => {},
    activeConnections: new Set([{ process: { alive: true } }]),
    sessionStore: sharedSessionStore,
  });
  SessionRuntimePool.prototype.values = function () {
    return [
      { runtime: runtimeA, isBusy: () => false },
      { runtime: runtimeB, isBusy: () => false },
    ];
  } as any;
  await assert.rejects(command.handler("logout", context), /still running; credentials were not removed/);
  SessionRuntimePool.prototype.values = originalPoolValues;
  assert.equal(sharedSessionClears, 0, "a surviving runtime must not let a peer clear shared sessions");
  assert.equal(await fs.readFile(path.join(profileAcp, "acp_token.json"), "utf8"),
    JSON.stringify({ refresh_token: "secret-ref" }));
  assert.equal(JSON.parse(await fs.readFile(path.join(stateDir, "sessions.json"), "utf8")).length, 1);
  assert.ok(ompCredentials.has("antigravity-acp-provider"), "Failed logout must keep the OMP marker");

  // logout: real upstream runtime.logout() against isolated directories. The
  // default logout is local: legacy global files and platform stores survive.
  const legacyAcpToken = path.join(geminiHome, "antigravity-acp", "acp_token.json");
  const legacyCliToken = path.join(geminiHome, "antigravity-cli", "antigravity-oauth-token");
  await fs.mkdir(path.dirname(legacyAcpToken), { recursive: true });
  await fs.writeFile(legacyAcpToken, JSON.stringify({ refresh_token: "legacy-global" }));
  await fs.mkdir(path.dirname(legacyCliToken), { recursive: true });
  await fs.writeFile(legacyCliToken, JSON.stringify({ token: { refresh_token: "legacy-cli" } }));
  await fs.writeFile(path.join(profileAcp, "acp_token.json"), JSON.stringify({ refresh_token: "secret-ref" }));
  const keychainCallsBeforeLogout = keychainCalls.length;
  await command.handler("logout", context);
  const logoutNotice = notices.pop();
  assert.equal(logoutNotice,
    "Antigravity ACP: logged out — Google credentials, saved ACP sessions and the OMP marker record cleared.");
  assert.doesNotMatch(logoutNotice, /keychain|keyring|Credential Manager/i);
  assert.equal(keychainCalls.length, keychainCallsBeforeLogout,
    "local logout must not probe or remove the legacy platform keychain");
  assert.equal(keychainEntry, true, "local logout leaves the legacy keychain entry intact");
  assert.equal(await fs.readFile(legacyAcpToken, "utf8"), JSON.stringify({ refresh_token: "legacy-global" }),
    "local logout leaves the legacy global ACP token intact");
  assert.equal(await fs.readFile(legacyCliToken, "utf8"), JSON.stringify({ token: { refresh_token: "legacy-cli" } }),
    "local logout leaves the legacy CLI token intact");
  assert.equal(registrations[registrations.length - 1], false, "Logout must drop the config apiKey fallback");
  assert.equal(refreshCalls, 1, "Logout must refresh the provider after removing the marker");
  await assert.rejects(fs.access(path.join(stateDir, "sessions.json")));
  await assert.rejects(fs.access(path.join(profileAcp, "acp_token.json")));
  assert.equal(JSON.parse(await fs.readFile(path.join(profileAcp, "settings.json"), "utf8").catch(() => "{}")).auth, undefined);
  assert.equal(ompCredentials.size, 0);
  // The next request must build a fresh runtime pool entry, not the closed one.
  await command.handler("account", context);
  const afterLogout = notices.pop();
  assert.match(afterLogout, /Google account:\s+not signed in/);
  assert.match(afterLogout, /ACP authentication:\s+missing/);
  assert.match(afterLogout, /OMP login marker:\s+not stored; run \/login or \/antigravity-acp login/);
  assert.match(afterLogout, /Saved ACP sessions:\s+0/);
  await assert.rejects(command.handler("logout extra", context), /Usage:/);

  // logout without a model registry reports the manual /logout fallback.
  const keychainCallsBeforeFallback = keychainCalls.length;
  await command.handler("logout", baseContext);
  const fallbackNotice = notices.pop();
  assert.equal(fallbackNotice,
    "Antigravity ACP: logged out — Google credentials and saved ACP sessions cleared. The OMP marker record could not be removed; run /logout to drop it.");
  assert.equal(keychainCalls.length, keychainCallsBeforeFallback, "fallback local logout must not touch the keychain");
  assert.equal(await fs.readFile(legacyCliToken, "utf8"), JSON.stringify({ token: { refresh_token: "legacy-cli" } }),
    "local logout without a marker still leaves the legacy CLI token intact");

  const credentialStore = context.modelRegistry.authStorage.credentials;
  const followNotices = () => notices.filter(n => n.includes("finished the logout OMP started"));
  const settle = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
  const storeMarker = () => {
    ompCredentials.set("antigravity-acp-provider", { type: "oauth", refresh: MARKER, access: MARKER, expires: Number.MAX_SAFE_INTEGER, authorizedAt: Date.now() });
    for (const listener of credentialStore.generationListeners) listener();
  };

  // The manual command removed the marker itself; the follow-up must stay silent.
  await settle();
  assert.equal(followNotices().length, 0, "Manual logout must not trigger the followed logout");

  // OMP /logout removing the marker finishes the local Antigravity-side logout
  // without touching the legacy global keychain or files.
  await fs.mkdir(profileAcp, { recursive: true });
  await fs.writeFile(path.join(profileAcp, "acp_token.json"), JSON.stringify({ refresh_token: "secret-ref" }));
  await fs.writeFile(path.join(stateDir, "sessions.json"), JSON.stringify([sessionRecord], null, 2));
  storeMarker();
  const keychainCallsBeforeFollow = keychainCalls.length;
  assert.equal(registrations[registrations.length - 1], true, "A stored marker restores the config apiKey fallback");
  await credentialStore.remove("antigravity-acp-provider");
  assert.equal(registrations[registrations.length - 1], false, "Marker removal must drop the fallback in the same tick");
  await settle(150);
  const followed = followNotices();
  assert.equal(followed.length, 1, "OMP-side marker removal must trigger the followed logout");
  assert.equal(followed[0],
    "Antigravity ACP: finished the logout OMP started — Google credentials and saved ACP sessions cleared.");
  assert.doesNotMatch(followed[0], /keychain|keyring|Credential Manager/i);
  assert.equal(keychainCalls.length, keychainCallsBeforeFollow,
    "the followed logout must not probe or remove the legacy platform keychain");
  assert.equal(keychainEntry, true, "the followed logout leaves the legacy keychain entry intact");
  assert.equal(await fs.readFile(legacyCliToken, "utf8"), JSON.stringify({ token: { refresh_token: "legacy-cli" } }),
    "the followed logout leaves the legacy CLI token intact");
  await assert.rejects(fs.access(path.join(profileAcp, "acp_token.json")));
  await assert.rejects(fs.access(path.join(stateDir, "sessions.json")));

  // Automatic soft-disables (credential_disabled) must not destroy the login.
  storeMarker();
  await fs.writeFile(path.join(geminiHome, "antigravity-acp", "acp_token.json"), JSON.stringify({ refresh_token: "secret-ref" }));
  const removePromise = credentialStore.remove("antigravity-acp-provider");
  hooks.get("credential_disabled")?.({ type: "credential_disabled", provider: "antigravity-acp-provider", disabledCause: "oauth refresh failed" });
  await removePromise;
  await settle();
  assert.equal(followNotices().length, 1, "Automatic credential disables must not trigger the followed logout");

  // A quick re-login after removal cancels the cleanup.
  storeMarker();
  const quickRelogin = credentialStore.remove("antigravity-acp-provider");
  storeMarker();
  await quickRelogin;
  assert.equal(registrations[registrations.length - 1], true, "A quick re-login restores the fallback");
  await settle();
  assert.equal(followNotices().length, 1, "A quick re-login must cancel the followed logout");


  // Command-driven /antigravity-acp login after a logout cancels any pending
  // followed logout and restores the config apiKey fallback.
  storeMarker();
  const pendingRemove = credentialStore.remove("antigravity-acp-provider");
  await pendingRemove;
  assert.equal(registrations[registrations.length - 1], false);
  await command.handler("login", context);
  assert.equal(registrations[registrations.length - 1], true, "Command login must restore the config apiKey fallback");
  await settle();
  assert.equal(followNotices().length, 1, "Command login must cancel any pending followed logout");
  // OMP_ACP_FOLLOW_LOGOUT=0 keeps OMP /logout marker-only.
  process.env.OMP_ACP_FOLLOW_LOGOUT = "0";
  storeMarker();
  await credentialStore.remove("antigravity-acp-provider");
  await settle();
  assert.equal(followNotices().length, 1, "The follow behavior must respect OMP_ACP_FOLLOW_LOGOUT=0");
  delete process.env.OMP_ACP_FOLLOW_LOGOUT;

  // Active requests defer the followed logout until the pool is idle again.
  storeMarker();
  SessionRuntimePool.prototype.values = function () { return [{ isBusy: () => true }]; } as any;
  await credentialStore.remove("antigravity-acp-provider");
  await settle();
  assert.equal(followNotices().length, 1, "A busy pool must defer the followed logout");
  SessionRuntimePool.prototype.values = originalPoolValues;
  await settle(120);
  assert.equal(followNotices().length, 2, "The deferred followed logout must run once the pool is idle");

  // Explicit global logout clears every adapter profile and account plus the
  // legacy global ACP tree, CLI token, platform keychain and Linux keyring,
  // and reports platform cleanup without exposing any token.
  await fs.writeFile(legacyAcpToken, JSON.stringify({ refresh_token: "legacy-global" }));
  await fs.writeFile(legacyCliToken, JSON.stringify({ token: { refresh_token: "legacy-cli" } }));
  await fs.mkdir(profileAcp, { recursive: true });
  await fs.writeFile(path.join(profileAcp, "acp_token.json"), JSON.stringify({ refresh_token: "primary-token" }));
  await fs.writeFile(path.join(stateDir, "sessions.json"), JSON.stringify([sessionRecord], null, 2));
  const globalStore = new AccountStore(stateDir);
  const accountTokens: string[] = [];
  for (const id of ["acct-a", "acct-b"]) {
    globalStore.register(id, id + "@example.com");
    const token = path.join(globalStore.homeOf(id), "antigravity-acp", "acp_token.json");
    await fs.mkdir(path.dirname(token), { recursive: true });
    await fs.writeFile(token, JSON.stringify({ refresh_token: id + "-token" }));
    accountTokens.push(token);
  }
  await assert.rejects(command.handler("logout --global acct-a", context),
    /Usage: \/antigravity-acp logout \[account-id\|--global\]/);
  keychainEntry = true;
  let keyringEntry = true, keyringRemovals = 0;
  secretService.applicable = true;
  secretService.present = async () => keyringEntry;
  secretService.remove = async () => { keyringRemovals++; keyringEntry = false; return true; };
  logoutFollow.removalRetryMs = 0;
  storeMarker();
  const keychainCallsBeforeGlobal = keychainCalls.length;
  await command.handler("logout --global", context);
  const keyringNotice = notices.pop();
  assert.match(keyringNotice,
    /logged out — Google credentials, saved ACP sessions, the (?:macOS keychain|Windows Credential Manager) entry, the system keyring entry and the OMP marker record cleared/);
  assert.equal(keychainEntry, false);
  assert.equal(keyringEntry, false);
  assert.equal(keyringRemovals, 1, "The keyring entry is cleared exactly once");
  assert.ok(keychainCalls.slice(keychainCallsBeforeGlobal).includes("remove"),
    "global logout removes the legacy keychain entry");
  assert.doesNotMatch(keyringNotice, /secret-ref|refresh_token|token=/);
  assert.equal(registrations[registrations.length - 1], false);
  await assert.rejects(fs.access(legacyAcpToken), "global logout removes the legacy global ACP token");
  await assert.rejects(fs.access(legacyCliToken), "global logout removes the legacy CLI token");
  assert.equal(await fs.access(path.join(geminiHome, "antigravity-acp", "logged-out")).then(() => true, () => false), true,
    "global logout marks the legacy global ACP tree logged out");
  await assert.rejects(fs.access(path.join(profileAcp, "acp_token.json")), "global logout clears the primary profile");
  await assert.rejects(fs.access(path.join(stateDir, "sessions.json")), "global logout clears saved sessions");
  for (const token of accountTokens) await assert.rejects(fs.access(token), "global logout clears every registered account");
  assert.equal(globalStore.list().length, 0, "global logout removes every account registry record");
  assert.equal(ompCredentials.size, 0);
  await settle(80);
  assert.equal(followNotices().length, 2, "Global logout must not schedule a followed logout");
  console.log("Account view, login dialog mapping, logout isolation, busy guard and OMP-logout following: PASS");
} finally {
  keychain.applicable = originalApplicable;
  keychain.present = originalPresent;
  keychain.remove = originalRemove;
  secretService.present = originalSecretPresent;
  secretService.remove = originalSecretRemove;
  secretService.applicable = originalSecretApplicable;
  AntigravityRuntime.prototype.loginGoogle = originalLoginGoogle;
  SessionRuntimePool.prototype.values = originalPoolValues;
  logoutFollow.delayMs = originalDelayMs;
  logoutFollow.retryMs = originalRetryMs;
  logoutFollow.removalRetryMs = originalRemovalRetryMs;
  await hooks.get("session_shutdown")?.({}, {});
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.rm(geminiHome, { recursive: true, force: true });
}
