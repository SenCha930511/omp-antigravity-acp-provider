import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAntigravityArgumentCompletions, createAntigravityCommandHandler, type CommandControllerDeps, type RuntimeBundleView } from "../extension/commands.ts";
import { createKeychain, keychain, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import { SessionCleanup } from "../extension/session-cleanup.ts";
import type { TierConnection } from "../extension/tier-connection.ts";

// These command paths report credential state without a live runtime. Keep the
// Linux Secret Service probe away from the real user keyring unless a test
// opts in; the default "not applicable" result matches the macOS keychain stub.
const noSecretService = async () => undefined;
secretService.present = noSecretService;
secretService.remove = noSecretService;

const bundle: RuntimeBundleView = {
  runtime: {
    snapshot: async () => ({ bindings: 0, permissionMode: "yolo", metrics: {}, processes: [] }),
    setPermissionMode: async () => {},
    logout: async () => {},
    close: async () => {},
    getPermission: () => undefined,
  },
  provider: {
    auth: { oauth: { login: async () => ({}), refresh: async () => ({}) } },
    streamSimple: () => (async function* () {})(),
  },
  isBusy: () => false,
};

function makeHandler() {
  let runtimeCreates = 0;
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-commands-")));
  const notices: string[] = [];
  const deps: CommandControllerDeps = {
    configPath: path.join(state, "config.json"),
    contextPath: path.join(state, "context.json"),
    toolPolicyPath: path.join(state, "omp-tools.json"),
    ompAgentDir: state,
    cleanup: { status: () => ({ mode: "off", idleDays: 7, file: "", scope: "" }), configure() {}, start() {}, stop() {} } as CommandControllerDeps["cleanup"],
    connections: new Set(),
    auth: { watchOmpCredentials() {} } as CommandControllerDeps["auth"],
    catalog: { refresh: async () => [], currentModels: [] } as unknown as CommandControllerDeps["catalog"],
    prepareRuntime: async () => {},
    getContextSettings: () => ({ defaults: {}, models: {} }),
    setContextSettings: () => {},
    getToolPolicy: () => ({ nativeTools: "prefer", debugToolUpdates: false }),
    setToolPolicy: () => {},
    setPermissionModeState: () => {},
    getRuntimeForSession: () => { runtimeCreates++; return bundle; },
    peekRuntimeForSession: () => undefined,
    getSavedSessionCount: () => 0,
    getPermissionMode: () => "default",
    getAllRuntimes: () => [],
    closeAllRuntimes: async () => {},
    onModelsUpdated: () => {},
  };
  const ctx = { ui: { notify: (text: string) => notices.push(text) } } as OmpCommandContext;
  return {
    handler: createAntigravityCommandHandler(deps),
    ctx,
    notices,
    state,
    deps,
    runtimeCreates: () => runtimeCreates,
  };
}

test("cleanup configuration starts the collector exactly once", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let starts = 0;
  let configured: string | undefined;
  fixture.deps.cleanup = {
    status: () => ({ mode: "conservative", idleDays: 7, file: "", scope: "adapter-owned local ACP data", warning: "Soft budget exceeded", failures: 1 }),
    configure: (mode: string) => { configured = mode; },
    start: () => { starts++; },
    stop: () => {},
    collect: async () => 2,
  } as CommandControllerDeps["cleanup"];
  await fixture.handler("cleanup conservative", fixture.ctx);
  assert.equal(configured, "conservative");
  assert.equal(starts, 1);
  assert.match(fixture.notices[0]!, /Removed this run:\s+2/);
  assert.match(fixture.notices[0]!, /Warning:\s+Soft budget exceeded/);
  assert.match(fixture.notices[0]!, /Failures:\s+1/);
  assert.doesNotMatch(fixture.notices[0]!, /"removed"|"warning"/);
});

test("balanced cleanup command persists retention and accepts custom days without starting a model", async t => {
  const f = makeHandler(), acp = path.join(fs.realpathSync(f.state), "acp");
  fs.mkdirSync(acp);
  const cleanup = new SessionCleanup(fs.realpathSync(f.state), acp);
  f.deps.cleanup = cleanup;
  t.after(async () => { await cleanup.stop(); fs.rmSync(f.state, { recursive: true, force: true }); });
  await f.handler("cleanup balanced", f.ctx);
  assert.match(f.notices.at(-1)!, /Mode:\s+balanced/);
  assert.match(f.notices.at(-1)!, /Idle retention:\s+7 days/);
  assert.match(f.notices.at(-1)!, /Recovery:\s+1 day/);
  assert.match(f.notices.at(-1)!, /Byte budget:\s+512 MiB/);
  assert.match(f.notices.at(-1)!, /Removed this run:\s+0/);
  assert.match(f.notices.at(-1)!, /Risk:\s+Active sessions are protected.*OMP history is retained/);
  assert.doesNotMatch(f.notices.at(-1)!, /"maxBytes"|"note"/);
  let policy = JSON.parse(fs.readFileSync(cleanup.policyPath, "utf8"));
  assert.equal(policy.mode, "balanced"); assert.equal(policy.idleDays, 7); assert.equal(policy.recoveryDays, 1);
  assert.equal(policy.maxBytes, 512 * 1024 * 1024);
  await f.handler("cleanup balanced 14", f.ctx);
  policy = JSON.parse(fs.readFileSync(cleanup.policyPath, "utf8")); assert.equal(policy.idleDays, 14);
  assert.match(f.notices.at(-1)!, /Idle retention:\s+14 days/);
  const before = fs.readFileSync(cleanup.policyPath, "utf8");
  for (const input of ["cleanup balanced 0", "cleanup balanced nope", "cleanup balanced 7 extra", "cleanup conservative 7"]) {
    await assert.rejects(f.handler(input, f.ctx));
    assert.equal(fs.readFileSync(cleanup.policyPath, "utf8"), before);
  }
  assert.equal(f.runtimeCreates(), 0);
});

test("usage, account and refresh report without instantiating a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  await fixture.handler("usage", fixture.ctx);
  assert.match(fixture.notices[0]!, /Queries:\s+off → off/);
  assert.doesNotMatch(fixture.notices[0]!, /Connection|configured|effective|\{/);
  await fixture.handler("account", fixture.ctx);
  const account = fixture.notices[1]!;
  assert.match(account, /Antigravity ACP account/);
  assert.match(account, /Saved ACP sessions:\s+0/);
  assert.match(account, /Permission:\s+default/);
  assert.match(account, /Active sessions:\s+0/);
  assert.match(account, /Token ownership:.*Antigravity-owned storage/);
  await fixture.handler("refresh", fixture.ctx);
  assert.match(fixture.notices[2]!, /ACP model cache refreshed/);
  assert.match(fixture.notices[2]!, /Models:\s+none advertised/);
  assert.equal(fixture.runtimeCreates(), 0);
});

test("refresh awaits followed permissions before discovering models", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let synced = false;
  fixture.deps.syncFollowedPermissions = async () => {
    await Promise.resolve();
    synced = true;
  };
  fixture.deps.catalog.refresh = async () => {
    assert.equal(synced, true, "model discovery must use the updated permission mode");
    return [];
  };
  await fixture.handler("refresh", fixture.ctx);
  assert.match(fixture.notices[0]!, /ACP model cache refreshed/);
});

test("account reports the synchronized permission mode without instantiating a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let mode = "yolo";
  fixture.deps.getPermissionPreference = () => "follow";
  fixture.deps.getPermissionMode = () => mode;
  fixture.deps.syncFollowedPermissions = async () => {
    await Promise.resolve();
    mode = "default";
  };
  await fixture.handler("account", fixture.ctx);
  assert.match(fixture.notices[0]!, /Permission:\s+default \(follow OMP\)/);
  assert.equal(fixture.runtimeCreates(), 0);

  fixture.deps.syncFollowedPermissions = async () => { throw new Error("Unable to sync followed permissions"); };
  await assert.rejects(fixture.handler("account", fixture.ctx), /Unable to sync followed permissions/);
  assert.equal(fixture.notices.length, 1, "failed synchronization must not report stale account state");
});

test("refresh adds the adapter to an existing model whitelist and reports it", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const config = path.join(fixture.state, "config.yml");
  fs.writeFileSync(config, "enabledModels:\n  - nchc/one\n");
  fixture.deps.catalog = {
    refresh: async () => [{ id: "gemini-3.8-flash" }],
    currentModels: [],
  } as unknown as CommandControllerDeps["catalog"];
  await fixture.handler("refresh", fixture.ctx);
  const notice = fixture.notices.at(-1)!;
  assert.match(notice, /Models:\s+gemini-3\.8-flash/);
  assert.match(notice, /OMP whitelist:\s+antigravity-acp-provider\/\* added to .*config\.yml/);
  assert.match(fs.readFileSync(config, "utf8"), /- "antigravity-acp-provider\/\*"/);
});

test("refresh with no advertised models leaves the model whitelist untouched", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const config = path.join(fixture.state, "config.yml");
  const before = "enabledModels:\n  - nchc/one\n";
  fs.writeFileSync(config, before);
  await fixture.handler("refresh", fixture.ctx);
  assert.equal(fs.readFileSync(config, "utf8"), before);
  assert.doesNotMatch(fixture.notices.at(-1)!, /OMP whitelist/);
});

test("refresh warns without failing when the model whitelist shape is unsupported", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const config = path.join(fixture.state, "config.yml");
  const before = "enabledModels: [nchc/one, # note\n]\n";
  fs.writeFileSync(config, before);
  fixture.deps.catalog = {
    refresh: async () => [{ id: "gemini-3.8-flash" }],
    currentModels: [],
  } as unknown as CommandControllerDeps["catalog"];
  await fixture.handler("refresh", fixture.ctx);
  const notice = fixture.notices.at(-1)!;
  assert.match(notice, /OMP whitelist warning/);
  assert.match(notice, /not a supported YAML shape/);
  assert.equal(fs.readFileSync(config, "utf8"), before);
});

test("account retains credential-store errors without starting a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  fixture.ctx.modelRegistry = {
    authStorage: { credentials: { getOAuth: () => { throw new Error("credential store unavailable"); } } },
  };
  await fixture.handler("account", fixture.ctx);
  assert.match(fixture.notices[0]!, /OMP login marker:\s+unknown; host did not expose the credential store/);
  assert.match(fixture.notices[0]!, /OMP warning:\s+credential store unavailable/);
  assert.doesNotMatch(fixture.notices[0]!, /\{|"present"/);
  assert.equal(fixture.runtimeCreates(), 0);
});

test("account, status and login read keyring health instead of a Promise", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const originalKeychainPresent = keychain.present;
  process.env.GEMINI_HOME = fixture.state;
  delete process.env.GEMINI_API_KEY;
  keychain.present = async () => false;
  secretService.present = async () => true;
  try {
    // A keyring-only login has no token file and no macOS keychain entry.
    await fixture.handler("account", fixture.ctx);
    const account = fixture.notices.at(-1)!;
    assert.match(account, /Google account:\s+signed in[^\n]*system keyring/);
    assert.match(account, /ACP authentication:\s+oauth-refreshable · oauth-personal/);
    assert.match(account, /Logout:.*--global also clears the legacy global agy keychain, keyring and CLI token/);
    assert.doesNotMatch(account, /undefined|\[object Promise\]/);

    await fixture.handler("status", fixture.ctx);
    const status = fixture.notices.at(-1)!;
    assert.match(status, /Login:\s+ready/);
    assert.match(status, /Logout:.*--global also clears the legacy global agy keychain, keyring and CLI token/);
    assert.doesNotMatch(status, /not ready|undefined|\[object Promise\]/);

    let freshLogins = 0;
    const attempt = Object.freeze({ fixture: "fresh-login-attempt" });
    let successfulAttempt: unknown;
    fixture.deps.auth = {
      watchOmpCredentials() {},
      beginFreshGoogleLogin: async () => { freshLogins++; return attempt; },
      noteLoginSucceeded: (received: unknown) => { successfulAttempt = received; },
    } as unknown as CommandControllerDeps["auth"];
    await fixture.handler("login", fixture.ctx);
    assert.equal(freshLogins, 1, "login must still run a fresh Google sign-in");
    assert.equal(successfulAttempt, attempt, "success must settle the identity returned by begin");
    const login = fixture.notices.at(-1)!;
    assert.match(login, /Antigravity Google login finished/);
    assert.match(login, /ACP auth: oauth-refreshable \(oauth-personal\)/);
    assert.doesNotMatch(login, /undefined|\[object Promise\]/);

    let logoutCalls = 0;
    let logoutOptions: { global?: boolean } | undefined;
    fixture.deps.auth = {
      watchOmpCredentials() {},
      performCommandLogout: async (_ctx: unknown, options?: { global?: boolean }) => {
        logoutCalls++;
        logoutOptions = options;
        return options?.global
          ? { keychainRemoved: false, keyringRemoved: true, ompMarker: "removed" }
          : { keychainRemoved: undefined, keyringRemoved: undefined, ompMarker: "removed" };
      },
    } as unknown as CommandControllerDeps["auth"];
    await fixture.handler("logout", fixture.ctx);
    assert.equal(logoutCalls, 1);
    assert.equal(logoutOptions, undefined, "bare logout stays local");
    const logout = fixture.notices.at(-1)!;
    assert.equal(logout,
      "Antigravity ACP: logged out — Google credentials, saved ACP sessions and the OMP marker record cleared.");
    assert.doesNotMatch(logout, /keychain|keyring|synthetic|refresh_token|token=/);
    await fixture.handler("logout --global", fixture.ctx);
    assert.equal(logoutCalls, 2);
    assert.deepEqual(logoutOptions, { global: true });
    const globalLogout = fixture.notices.at(-1)!;
    assert.match(globalLogout,
      /logged out — Google credentials, saved ACP sessions, the system keyring entry and the OMP marker record cleared/);
    assert.doesNotMatch(globalLogout, /synthetic|refresh_token|token=/);
    for (const bad of ["logout --global acct-a", "logout acct-a --global", "logout --global extra"]) {
      await assert.rejects(fixture.handler(bad, fixture.ctx), /Usage: \/antigravity-acp logout \[account-id\|--global\]/);
    }
    await assert.rejects(fixture.handler("quota", fixture.ctx), /Usage:/,
      "the removed quota subcommand must stay removed next to the auth commands");
  } finally {
    keychain.present = originalKeychainPresent;
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
  assert.equal(process.env.GEMINI_API_KEY, savedKey);
});

test("the login command clears fresh-login suppression when authorization is cancelled", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let cancellations = 0;
  let successfulLogins = 0;
  const attempt = Object.freeze({ fixture: "cancelled-login-attempt" });
  let cancelledAttempt: unknown;
  fixture.deps.auth = {
    watchOmpCredentials() {},
    beginFreshGoogleLogin: async () => attempt,
    cancelFreshGoogleLogin: (received: unknown) => { cancellations++; cancelledAttempt = received; },
    noteLoginSucceeded: () => { successfulLogins++; },
  } as unknown as CommandControllerDeps["auth"];
  fixture.ctx.ui.input = async () => undefined;
  fixture.deps.getRuntimeForSession = (): RuntimeBundleView => ({
    ...bundle,
    provider: {
      auth: { oauth: {
        login: async callbacks => {
          await callbacks.prompt({ message: "Authorization code", placeholder: "" });
          return {};
        },
        refresh: async () => ({}),
      } },
      streamSimple: () => (async function* () {})(),
    },
    isBusy: () => false,
  });
  await assert.rejects(fixture.handler("login", fixture.ctx), /Antigravity OAuth login cancelled/);
  assert.equal(cancellations, 1);
  assert.equal(cancelledAttempt, attempt, "cancellation must settle the identity returned by begin");
  assert.equal(successfulLogins, 0);
});

test("login awaits followed permissions before acquiring the async runtime lease", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let mode = "yolo";
  let leased = false;
  fixture.deps.auth = {
    watchOmpCredentials() {},
    beginFreshGoogleLogin: async () => ({}),
    cancelFreshGoogleLogin() {},
    noteLoginSucceeded() {},
  } as unknown as CommandControllerDeps["auth"];
  fixture.deps.syncFollowedPermissions = async () => {
    await Promise.resolve();
    mode = "default";
  };
  fixture.deps.acquireRuntimeForSession = () => assert.fail("login must prefer the async runtime lease");
  fixture.deps.acquireRuntimeForSessionAsync = async sessionId => {
    assert.equal(sessionId, undefined);
    assert.equal(mode, "default");
    leased = true;
    return { value: bundle, release: () => { leased = false; } };
  };
  await fixture.handler("login", fixture.ctx);
  assert.match(fixture.notices[0]!, /Antigravity Google login finished/);
  assert.equal(fixture.runtimeCreates(), 0);
  assert.equal(leased, false);
});

test("removed quota, tools, diagnostics and debug subcommands reject without a runtime or settings", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let prepared = 0;
  fixture.deps.prepareRuntime = async () => { prepared++; };
  for (const input of [
    "quota", "quota extra",
    "tools", "tools extra",
    "diagnostics", "diagnostics on", "diagnostics reset", "diagnostics on extra",
    "debug", "debug on", "debug off", "debug on extra",
  ]) {
    await assert.rejects(fixture.handler(input, fixture.ctx), /Usage: \/antigravity-acp \[status\|account\|/);
  }
  assert.equal(prepared, 0, "the removed quota command must not prepare a runtime");
  assert.deepEqual(fs.readdirSync(fixture.state), [], "Removed commands must not write settings");
  assert.equal(fixture.notices.length, 0);
  assert.equal(fixture.runtimeCreates(), 0);
});

test("unknown subcommands and stray arguments fail with usage errors, not a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  await assert.rejects(fixture.handler("unknown", fixture.ctx), /Usage: \/antigravity-acp \[status\|account\|/);
  await assert.rejects(fixture.handler("permissions invalid", fixture.ctx), /Usage: \/antigravity-acp permissions default\|auto-edit\|yolo\|follow/);
  await assert.rejects(fixture.handler("permissions", fixture.ctx), /Usage: \/antigravity-acp permissions/);
  await assert.rejects(fixture.handler("permissions default extra", fixture.ctx), /Usage: \/antigravity-acp permissions/);
  await assert.rejects(fixture.handler("refresh extra", fixture.ctx), /Usage: \/antigravity-acp refresh/);
  await assert.rejects(fixture.handler("status extra", fixture.ctx), /Usage: \/antigravity-acp \[status\|account\|/);
  for (const command of ["usage off extra", "native-tools disabled extra", "shared-daemon", "shared-daemon yes", "shared-daemon on extra"]) {
    await assert.rejects(fixture.handler(command, fixture.ctx), /Usage: \/antigravity-acp/);
  }
  assert.deepEqual(fs.readdirSync(fixture.state), [], "Invalid commands must not write settings");
  assert.equal(fixture.notices.length, 0);
  assert.equal(fixture.runtimeCreates(), 0);
});

test("shared-daemon persists before changing live policy and reports an environment override", async t => {
  const f = makeHandler();
  t.after(() => fs.rmSync(f.state, { recursive: true, force: true }));
  const updates: boolean[] = [];
  f.deps.setSharedDaemon = enabled => {
    assert.equal(JSON.parse(fs.readFileSync(f.deps.configPath, "utf8")).sharedDaemon, enabled);
    updates.push(enabled);
  };
  f.deps.isSharedDaemonEnabled = () => false;
  await f.handler("shared-daemon on", f.ctx);
  assert.match(f.notices[0]!, /Configured:\s+on/);
  assert.match(f.notices[0]!, /Effective:\s+off/);
  assert.match(f.notices[0]!, /OMP_ACP_SHARED_DAEMON overrides/);
  await f.handler("shared-daemon off", f.ctx);
  assert.doesNotMatch(f.notices[1]!, /Override:/);
  fs.writeFileSync(f.deps.configPath, "invalid json");
  await assert.rejects(f.handler("shared-daemon on", f.ctx));
  assert.deepEqual(updates, [true, false]);
  assert.equal(f.runtimeCreates(), 0);
});

test("valid permissions persist and expose the requested state before closing every runtime exactly once", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let requested = "default", closed = 0;
  const mutations: string[] = [], legacyCalls: string[] = [];
  const runtimes = [bundle, bundle].map(existing => ({
    ...existing,
    runtime: { ...existing.runtime, setPermissionMode: async (mode: string) => { legacyCalls.push(mode); } },
  }));
  fixture.deps.getPermissionMode = () => requested;
  fixture.deps.setPermissionModeState = mode => { requested = mode; mutations.push(mode); };
  fixture.deps.getAllRuntimes = () => runtimes;
  fixture.deps.closeAllRuntimes = async () => {
    closed++;
    assert.equal(requested, "yolo", "new state must be visible before pool teardown begins");
    assert.deepEqual(mutations, ["yolo"]);
    assert.equal(JSON.parse(fs.readFileSync(fixture.deps.configPath, "utf8")).permissions, "yolo", "persistence precedes teardown");
  };
  await fixture.handler("permissions yolo", fixture.ctx);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.state, "config.json"), "utf8")).permissions, "yolo");
  assert.equal(requested, "yolo");
  assert.deepEqual(mutations, ["yolo"]);
  assert.equal(closed, 1, "closeAllRuntimes owns teardown of the entire pool");
  assert.deepEqual(legacyCalls, [], "a dangerous process must never receive a legacy in-place mode change");
  assert.match(fixture.notices[0]!, /Antigravity ACP \(OMP adapter\)/);
  // Only the status display needs the live runtime; the setter itself does not.
  assert.equal(fixture.runtimeCreates(), 1);
});

test("reselecting the current permission mode does not close runtimes or rewrite settings", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let closed = 0, mutations = 0;
  fixture.deps.getPermissionMode = () => "default";
  fixture.deps.setPermissionModeState = () => { mutations++; };
  fixture.deps.closeAllRuntimes = async () => { closed++; };
  await fixture.handler("permissions default", fixture.ctx);
  assert.equal(closed, 0);
  assert.equal(mutations, 0);
  assert.equal(fs.existsSync(fixture.deps.configPath), false);
});

test("reselecting follow awaits an updated mode before leasing a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let mode = "yolo";
  fixture.deps.getPermissionPreference = () => "follow";
  fixture.deps.getPermissionMode = () => mode;
  fixture.deps.setPermissionModeState = () => assert.fail("reselecting follow must not rewrite the preference");
  fixture.deps.syncFollowedPermissions = async () => {
    await Promise.resolve();
    mode = "default";
  };
  fixture.deps.acquireRuntimeForSession = () => {
    assert.equal(mode, "default");
    return {
      value: {
        ...bundle,
        runtime: {
          ...bundle.runtime,
          snapshot: async () => ({ bindings: 0, permissionMode: mode, metrics: {}, processes: [] }),
        },
      },
      release() {},
    };
  };
  await fixture.handler("permissions follow", fixture.ctx);
  assert.match(fixture.notices[0]!, /Permission:\s+requested default \(follow OMP\) → wire default/);
  assert.equal(fs.existsSync(fixture.deps.configPath), false);
});

test("permissions and native-tools do not mutate live state or close runtimes if persistence fails", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let requested = "default", closed = 0;
  const permissionMutations: string[] = [], policyMutations: string[] = [], legacyCalls: string[] = [];
  fixture.deps.getPermissionMode = () => requested;
  fixture.deps.setPermissionModeState = mode => { requested = mode; permissionMutations.push(mode); };
  fixture.deps.setToolPolicy = policy => { policyMutations.push(policy.nativeTools); };
  fixture.deps.getAllRuntimes = () => [{
    ...bundle,
    runtime: { ...bundle.runtime, setPermissionMode: async (mode: string) => { legacyCalls.push(mode); } },
  }];
  fixture.deps.closeAllRuntimes = async () => { closed++; };
  fs.mkdirSync(fixture.deps.configPath, { recursive: true });
  fs.mkdirSync(fixture.deps.toolPolicyPath, { recursive: true });
  await assert.rejects(fixture.handler("permissions yolo", fixture.ctx));
  assert.equal(requested, "default");
  await assert.rejects(fixture.handler("native-tools disabled", fixture.ctx));
  assert.equal(closed, 0);
  assert.deepEqual(permissionMutations, []);
  assert.deepEqual(policyMutations, []);
  assert.deepEqual(legacyCalls, []);
});

test("status holds a runtime lease for its snapshot", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let acquired = 0, released = 0;
  fixture.deps.acquireRuntimeForSession = () => {
    acquired++;
    return { value: bundle, release: () => { released++; } };
  };
  await fixture.handler("status", fixture.ctx);
  const lines = fixture.notices[0]!.split("\n");
  assert.equal(lines[0], "Antigravity ACP (OMP adapter)");
  assert.ok(lines.slice(1).every(line => line.startsWith("  ")), "status fields form one indented list");
  assert.match(fixture.notices[0]!, /Permission:\s+requested default → wire yolo/);
  assert.match(fixture.notices[0]!, /Active sessions:\s+0/);
  assert.doesNotMatch(fixture.notices[0]!, /Processes|omittedTools|Shared daemon|\{|\}/);
  assert.equal(acquired, 1);
  assert.equal(released, 1);
});

test("status reports shared daemon metrics when enabled or active", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  fixture.deps.isSharedDaemonEnabled = () => true;
  fixture.deps.inspectSharedDaemons = async () => [{
    version: 1,
    key: "0123456789abcdef01234567",
    pid: 4321,
    upstreamPid: 4322,
    clients: 2,
    sessions: 3,
    initialized: true,
    uptimeSec: 42,
    transport: "tcp",
    commandLabel: "agy.exe",
  }];
  await fixture.handler("status", fixture.ctx);
  assert.match(fixture.notices[0]!, /Shared daemon:\s+on · pid 4321 \(2 clients, 3 sessions\)/);

  fixture.deps.inspectSharedDaemons = async () => [];
  await fixture.handler("status", fixture.ctx);
  assert.match(fixture.notices[1]!, /Shared daemon:\s+on · idle \(no daemon running\)/);
});

test("status summarizes live runtime details without process JSON or zero metric noise", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let acquired = 0, released = 0;
  fixture.deps.acquireRuntimeForSession = () => {
    acquired++;
    return {
      value: {
        ...bundle,
        runtime: {
          ...bundle.runtime,
          snapshot: async () => ({
            bindings: 1,
            permissionMode: "accept-edits",
            metrics: {
              totals: { turns: 3, input: 1_200, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
              latestQuota: { remaining: 0, limit: 100, resetAt: "2026-11-10T18:30:00.000Z" },
            },
            processes: [{ mcpHttp: true, omittedTools: [], agentVersion: "1.5.3", alive: false, ignoredStdoutNoiseLines: 2 }],
          }),
        },
      },
      release: () => { released++; },
    };
  };
  fixture.deps.connections.add({
    toolRouting: { nativeTools: "prefer", channel: "system-append" },
    confirmedThinking: { model: "gemini-test", effort: "high" },
  } as unknown as TierConnection);
  await fixture.handler("status", fixture.ctx);
  const report = fixture.notices[0]!;
  assert.match(report, /Runtime:\s+1\.5\.3/);
  assert.match(report, /Native channel:\s+system-append/);
  assert.match(report, /Permission:\s+requested default → wire accept-edits/);
  assert.match(report, /Thinking:\s+gemini-test=high/);
  assert.match(report, /Usage record:\s+3 turns · 1,200 input · 40 output/);
  assert.doesNotMatch(report, /reasoning|cacheRead|cacheWrite/);
  assert.match(report, /Latest quota:\s+0 \/ 100 remaining · reset 2026-11-10T18:30:00.000Z/);
  assert.match(report, /Runtime warning:\s+1 stopped process/);
  assert.match(report, /API warning:\s+2 ignored stdout noise lines/);
  assert.doesNotMatch(report, /processes|mcpHttp|waitingForTools|\{|\}/);
  assert.equal(acquired, 1);
  assert.equal(released, 1);
});

test("context separates shared settings, effective limits and model-only overrides", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  fixture.deps.getContextSettings = () => ({
    defaults: { reserveTokens: 5_000, maxTransferBytes: 65_536, usageMode: "auto" },
    models: { "gemini-test": { maxTokens: 8_000, maxImageBytes: 0 } },
  });
  fixture.deps.catalog.currentModels = [{ id: "gemini-test", contextWindow: 100_000, maxTokens: 10_000 } as CommandControllerDeps["catalog"]["currentModels"][number]];
  await fixture.handler("context", fixture.ctx);
  const report = fixture.notices[0]!;
  assert.match(report, /Shared defaults\n[\s\S]*reserveTokens:\s+5,000 tokens/);
  assert.match(report, /usageMode:\s+auto/);
  assert.match(report, /Context window:\s+100,000 tokens/);
  assert.match(report, /Output limit:\s+8,000 tokens/);
  assert.match(report, /Input budget:\s+87,000 tokens/);
  assert.match(report, /Transfer limit:\s+64 KiB/);
  assert.match(report, /Image limit:\s+0 B/);
  assert.match(report, /Overrides:\s+maxTokens=8,000 tokens, maxImageBytes=0 B/);
  assert.doesNotMatch(report, /context\.json|"settings"|"effective"/);
  assert.equal(fixture.runtimeCreates(), 0);
});

test("usage keeps context compatibility details and compaction/accounting errors while omitting idle connections", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  fixture.deps.getContextSettings = () => ({ defaults: { usageMode: "auto" }, models: {} });
  const connection = {
    contextUsage: new Map([["session-a", { used: 500, size: 1_000 }]]),
    getOmpContextWindow: () => 2_000,
    compactions: new Map([["session-a", new Map([["compact-1", {
      sessionId: "session-a", compactionId: "compact-1", status: "failed", summary: "", error: "ACP compaction failed: backend detail", updatedAt: 1, notified: true,
    }]])]]),
    usageStatus: new Map([["session-a", { source: "unavailable", cache: "unknown", error: "Official usage query failed or timed out" }]]),
    activePrompts: 0,
  } as unknown as TierConnection;
  fixture.deps.connections.add(connection);
  fixture.deps.connections.add({ contextUsage: new Map(), compactions: new Map(), usageStatus: new Map(), activePrompts: 0 } as unknown as TierConnection);
  const before = process.env.OMP_ACP_USAGE;
  process.env.OMP_ACP_USAGE = "off";
  try {
    await fixture.handler("usage", fixture.ctx);
  } finally {
    if (before === undefined) delete process.env.OMP_ACP_USAGE;
    else process.env.OMP_ACP_USAGE = before;
  }
  const report = fixture.notices[0]!;
  assert.match(report, /Queries:\s+auto → off · OMP_ACP_USAGE=off override/);
  assert.match(report, /Context session-a:\s+500 \/ 1,000 ACP tokens · OMP window 2,000/);
  assert.match(report, /Compaction session-a\/compact-1:\s+failed/);
  assert.match(report, /Compaction error compact-1:\s+ACP compaction failed: backend detail/);
  assert.match(report, /Accounting session-a:\s+unavailable · cache unknown/);
  assert.match(report, /Accounting error session-a:\s+Official usage query failed or timed out/);
  assert.equal((report.match(/Connection \d/g) ?? []).length, 1);
  assert.doesNotMatch(report, /Active prompts|"connections"|"compactions"/);
});

function makeCompletions(modelIds = ["gemini-3.8-flash", "gemini-4-argon"]) {
  const complete = createAntigravityArgumentCompletions({ catalog: { currentModels: modelIds.map(id => ({ id })) } });
  const items = (args: string) => {
    const result = complete(args);
    assert.ok(result, `expected completions for ${JSON.stringify(args)}`);
    return result;
  };
  return { complete, items };
}

test("argument completions list every subcommand and stay in sync with the handler usage error", async t => {
  const { items } = makeCompletions();
  const all = items("");
  const labels = all.map(item => item.label);
  assert.deepEqual(labels,
    ["status", "account", "accounts", "login", "add", "use", "logout", "usage", "context", "cleanup", "native-tools", "shared-daemon", "permissions", "refresh", "update", "doctor"]);
  for (const item of all) {
    assert.equal(item.value, `${item.label} `);
    assert.ok(item.description.length > 0);
  }
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  await assert.rejects(fixture.handler("__nosuch", fixture.ctx), (error: Error) => {
    const listed = error.message.slice(error.message.indexOf("[") + 1, error.message.indexOf("]")).split("|");
    assert.deepEqual(listed, labels);
    return true;
  });
});

test("argument completions filter by prefix, ignore case, and chain fixed values", () => {
  const { complete, items } = makeCompletions();
  assert.deepEqual(items("cl").map(item => item.label), ["cleanup"]);
  assert.match(items("cl")[0]!.hint ?? "", /^eanup /);
  const [status] = items("status");
  assert.ok(status);
  assert.equal(status.hint, undefined);
  assert.equal(complete("zzz"), null);
  assert.deepEqual(items("CLEANUP b").map(item => item.label), ["balanced", "budget"]);
  assert.equal(items("CLEANUP b")[0]!.value, "cleanup balanced ");
  assert.deepEqual(items("usage a").map(item => item.label), ["auto"]);
  assert.equal(items("usage a")[0]!.value, "usage auto ");
  assert.deepEqual(items("native-tools p").map(item => item.label), ["prefer"]);
  assert.deepEqual(items("native-tools s").map(item => item.label), ["search"]);
  assert.deepEqual(items("shared-daemon ").map(item => item.label), ["on", "off"]);
  assert.deepEqual(items("permissions auto-e").map(item => item.label), ["auto-edit"]);
  assert.deepEqual(items("permissions f").map(item => item.label), ["follow"]);
  assert.deepEqual(items("permissions y").map(item => item.label), ["yolo"]);
  assert.equal(complete("usage x"), null);
  assert.equal(complete("status x"), null);
  assert.equal(complete("refresh "), null);
  assert.equal(complete("login x"), null);
  assert.deepEqual(items("logout ").map(item => item.label), ["--global"]);
  assert.equal(items("logout ")[0]!.value, "logout --global ");
  assert.deepEqual(items("logout --g").map(item => item.label), ["--global"]);
  assert.equal(complete("logout x"), null);
  for (const removed of ["quota", "tools", "diagnostics", "debug"]) {
    assert.equal(complete(removed), null, `${removed} is no longer a subcommand`);
  }
  assert.equal(complete(" "), null);
});

test("context set completions walk the target and setting-key positions", () => {
  const { complete, items } = makeCompletions();
  assert.deepEqual(items("context s").map(item => item.label), ["set"]);
  assert.equal(items("context s")[0]!.value, "context set ");
  assert.deepEqual(items("context set ").map(item => item.label), ["default", "gemini-3.8-flash", "gemini-4-argon"]);
  assert.equal(items("context set gem").length, 2);
  const [firstKey] = items("context set default ");
  assert.ok(firstKey);
  assert.equal(firstKey.value, "context set default contextWindow ");
  assert.ok(items("context set default ").map(item => item.label).includes("usageMode"));
  const modelKeys = items("context set gemini-4-argon ").map(item => item.label);
  assert.ok(!modelKeys.includes("usageMode"));
  assert.ok(modelKeys.includes("maxTokens"));
  assert.deepEqual(items("context set default maxT").map(item => item.label), ["maxTokens", "maxTransferBytes"]);
  assert.equal(complete("context set default usageMode "), null);
  assert.equal(complete("context settypo default "), null);
});

test("Windows createKeychain.present checks the requested managed account", async () => {
  const seen: string[][] = [];
  const winKeychain = createKeychain(
    async () => { throw new Error("macOS security must not run on win32"); },
    "win32",
    async (args) => {
      seen.push(args);
      return "Currently stored credentials for target=gemini:antigravity-acp\n    Target: LegacyGeneric:target=gemini:antigravity-acp\n";
    },
  );
  assert.equal(await winKeychain.present("antigravity-acp"), true);
  assert.deepEqual(seen, [["/list:LegacyGeneric:target=gemini:antigravity-acp"]]);
});

test("refresh, status and account honor OMP-stored Gemini API keys", async t => {
  const fixture = makeHandler();
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const origKeychain = keychain.present;
  process.env.GEMINI_HOME = fixture.state;
  delete process.env.GEMINI_API_KEY;
  keychain.present = async () => false;
  const tokenDir = path.join(fixture.state, "antigravity-acp");
  fs.mkdirSync(tokenDir, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ email: "stale@example.test" })).toString("base64url");
  fs.writeFileSync(path.join(tokenDir, "acp_token.json"), JSON.stringify({ refresh_token: "stale-refresh", id_token: `x.${claims}.y` }));
  t.after(() => {
    keychain.present = origKeychain;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    fs.rmSync(fixture.state, { recursive: true, force: true });
  });
  let receivedKey: string | undefined;
  fixture.deps.catalog = {
    refresh: async (_settings: unknown, apiKey?: string) => { receivedKey = apiKey; return []; },
    currentModels: [],
  } as unknown as CommandControllerDeps["catalog"];
  fixture.ctx.modelRegistry = {
    authStorage: {
      getApiKey: async () => "omp-stored-secret-key",
    },
  };
  await fixture.handler("refresh", fixture.ctx);
  assert.equal(receivedKey, "omp-stored-secret-key");

  await fixture.handler("status", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Login:\s+ready/);

  await fixture.handler("account", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Google account:\s+signed in · OMP API key/);
  assert.doesNotMatch(fixture.notices.at(-1)!, /stale@example\.test/);
});

test("account accurately labels GEMINI_API_KEY and GCP ADC instead of not signed in", async t => {
  const fixture = makeHandler();
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const savedProject = process.env.GOOGLE_CLOUD_PROJECT;
  const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const origKeychain = keychain.present;
  process.env.GEMINI_HOME = path.join(fixture.state, "gemini");
  keychain.present = async () => false;
  t.after(() => {
    keychain.present = origKeychain;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    if (savedProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT; else process.env.GOOGLE_CLOUD_PROJECT = savedProject;
    if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS; else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
    fs.rmSync(fixture.state, { recursive: true, force: true });
  });
  const tokenDir = path.join(process.env.GEMINI_HOME!, "antigravity-acp");
  fs.mkdirSync(tokenDir, { recursive: true });
  const claims = Buffer.from(JSON.stringify({ email: "stale@example.test" })).toString("base64url");
  const tokenPath = path.join(tokenDir, "acp_token.json");
  fs.writeFileSync(tokenPath, JSON.stringify({ refresh_token: "stale-refresh", id_token: `x.${claims}.y` }));
  process.env.GEMINI_API_KEY = "env-secret-key";
  await fixture.handler("account", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Google account:\s+signed in · GEMINI_API_KEY/);
  assert.doesNotMatch(fixture.notices.at(-1)!, /stale@example\.test/);

  fs.rmSync(tokenPath, { force: true });
  delete process.env.GEMINI_API_KEY;
  const adcFile = path.join(fixture.state, "adc.json");
  fs.writeFileSync(adcFile, "{}");
  process.env.GOOGLE_CLOUD_PROJECT = "proj-1";
  process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
  await fixture.handler("account", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Google account:\s+signed in · gcloud Application Default Credentials/);
});

test("update and update check report status and reject invalid arguments", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const calls: boolean[] = [];
  fixture.deps.updateManagedRuntime = async ({ checkOnly, onProgress }) => {
    calls.push(checkOnly);
    if (!checkOnly) onProgress("Verified signed runtime manifest.");
    return checkOnly
      ? {
        mode: "check",
        channel: "managed",
        installedVersion: "1.3.0",
        approvedVersion: "1.4.5",
        latestVersion: "1.5.0",
        updateAvailable: true,
        approvalPending: true,
        message: "Managed runtime 1.4.5 is available.",
      }
      : {
        mode: "update",
        channel: "managed",
        installedVersion: "1.4.5",
        changed: true,
        message: "Managed Antigravity ACP runtime updated to 1.4.5.",
      };
  };
  await fixture.handler("update check", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Antigravity ACP runtime check/);
  assert.match(fixture.notices.at(-1)!, /Update available:\s+yes/);
  assert.match(fixture.notices.at(-1)!, /Approval pending:\s+yes/);

  await fixture.handler("update", fixture.ctx);
  assert.ok(fixture.notices.some(n => n.includes("Verified signed runtime manifest.")));
  assert.match(fixture.notices.at(-1)!, /Antigravity ACP runtime update/);
  assert.match(fixture.notices.at(-1)!, /Channel:\s+managed/);
  assert.match(fixture.notices.at(-1)!, /Changed:\s+yes/);

  fixture.deps.updateManagedRuntime = async ({ checkOnly }) => ({
    mode: checkOnly ? "check" : "update",
    channel: "managed-acp",
    installedVersion: "1.4.5",
    approvedVersion: "1.4.5",
    latestVersion: "1.4.5",
    updateAvailable: false,
    approvalPending: false,
    changed: false,
    message: "Managed ACP runtime is up to date with the signed manifest.",
  });
  await fixture.handler("update check", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Channel:\s+managed-acp/);

  await assert.rejects(fixture.handler("update force", fixture.ctx), /Usage: \/antigravity-acp update \[check\]/);
  await assert.rejects(fixture.handler("update check extra", fixture.ctx), /Usage: \/antigravity-acp update \[check\]/);
  assert.deepEqual(calls, [true, false]);
  assert.equal(fixture.runtimeCreates(), 0);

  const complete = createAntigravityArgumentCompletions({ catalog: { currentModels: [] } });
  assert.deepEqual(complete("update ")?.map(item => item.value), ["update check "]);
});

test("doctor produces a read-only diagnostic report without starting a runtime", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  fixture.deps.inspectLaunchPlan = async () => ({
    source: "cli",
    cliPath: "/usr/local/bin/agy",
    cliVersion: "1.5.30",
    quota: { kind: "cli", cliPath: "/usr/local/bin/agy" },
    installManaged: false,
  });
  fixture.deps.getRuntimeSourcePreference = () => "auto";
  fixture.deps.isWarmupEnabled = () => true;
  fixture.deps.getLastToolAudit = () => ({
    offered: ["read", "broken_tool"],
    available: ["read"],
    omitted: [{ name: "broken_tool", reason: "schema omitted (unsupported)" }],
  });
  fixture.deps.getDiagnosticsStatus = () => ({
    enabled: true,
    samples: 2,
    capacity: 128,
    stages: { "runtime.prepare": { count: 2, medianMs: 12.5, maxMs: 20 } },
    rebuilds: { count: 1, capacity: 32, byReason: { "main:prefix-mismatch": 1 }, recent: [] },
  });
  await fixture.handler("doctor", fixture.ctx);
  const report = fixture.notices.at(-1)!;
  assert.match(report, /^Antigravity ACP doctor \(read-only\)/);
  assert.match(report, /Channel:\s+cli/);
  assert.match(report, /CLI version:\s+1\.5\.30/);
  assert.match(report, /Logout:.*--global also clears the legacy global agy keychain, keyring and CLI token/);
  assert.match(report, /Omitted broken_tool:\s+schema omitted \(unsupported\)/);
  assert.match(report, /runtime\.prepare:\s+2 calls · median 12\.5 ms · max 20 ms/);
  assert.match(report, /Rebuilds:\s+main:prefix-mismatch=1/);
  assert.equal(fixture.runtimeCreates(), 0);

  await assert.rejects(fixture.handler("doctor extra", fixture.ctx), /Usage: \/antigravity-acp doctor/);
});

test("doctor resolves followed permissions without mutating, shows launchPlan target binary for env channel, and hides managed update flag on cli", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  let synced = 0;
  let permissionMode = "yolo";
  fixture.deps.getPermissionMode = () => permissionMode;
  fixture.deps.peekPermissionMode = () => "default";
  fixture.deps.getPermissionPreference = () => "follow";
  fixture.deps.syncFollowedPermissions = async () => { synced++; permissionMode = "default"; };
  fixture.deps.inspectLaunchPlan = async () => ({
    source: "env",
    target: { kind: "direct", value: { command: "/opt/custom/agy-acp", args: [] } },
    quota: { kind: "none" },
    installManaged: false,
  });
  fixture.deps.getRuntimeSetup = () => ({
    installed: true,
    launch: { command: "/unused/managed/agy_acp_server.par", args: [], source: "managed-acp" },
    installedVersion: "1.3.0",
    approvedVersion: "1.4.5",
    updateAvailable: true,
    updateMode: "manual",
    platform: "darwin-aarch64",
    musl: false,
  });

  await fixture.handler("doctor", fixture.ctx);
  const envReport = fixture.notices.at(-1)!;
  assert.equal(synced, 0);
  assert.equal(permissionMode, "yolo");
  assert.match(envReport, /Permission:\s+default \(follow OMP\)/);
  assert.match(envReport, /Channel:\s+env/);
  assert.match(envReport, /Binary:\s+\/opt\/custom\/agy-acp/);
  assert.doesNotMatch(envReport, /\/unused\/managed\/agy_acp_server\.par/);
  assert.doesNotMatch(envReport, /Update available:/);

  fixture.deps.inspectLaunchPlan = async () => ({
    source: "managed",
    target: { kind: "direct", value: { command: "/managed/agy_acp_server.par", args: [] } },
    quota: { kind: "none" },
    installManaged: false,
  });
  await fixture.handler("doctor", fixture.ctx);
  assert.match(fixture.notices.at(-1)!, /Update available:\s+yes/);

  fixture.deps.inspectLaunchPlan = async () => ({
    source: "managed-acp",
    target: { kind: "direct", value: { command: "/managed/agy_acp_server.par", args: [] } },
    quota: { kind: "acp", value: { command: "/managed/agy_acp_server.par", args: [] } },
    installManaged: false,
    managedVersion: "1.3.0",
  });
  fixture.deps.getRuntimeSetup = () => ({
    installed: true,
    launch: { command: "/managed/agy_acp_server.par", args: [], source: "managed-acp" },
    installedVersion: "1.3.0",
    approvedVersion: "1.4.5",
    updateAvailable: true,
    updateMode: "automatic",
    platform: "darwin-aarch64",
    musl: false,
    channel: "managed-acp",
  });
  await fixture.handler("doctor", fixture.ctx);
  const legacyReport = fixture.notices.at(-1)!;
  assert.match(legacyReport, /Channel:\s+managed-acp/);
  assert.match(legacyReport, /Managed version:\s+1\.3\.0/);
  assert.match(legacyReport, /Approved version:\s+1\.4\.5/);
  assert.match(legacyReport, /Update available:\s+yes/);
});

test("cleanup budget handles fractional MiB and rejects invalid numeric inputs with usage error", async t => {
  const fixture = makeHandler();
  t.after(() => fs.rmSync(fixture.state, { recursive: true, force: true }));
  const seen: Array<[number, number]> = [];
  fixture.deps.cleanup.budget = (maxSessions: number, maxBytes: number) => {
    seen.push([maxSessions, maxBytes]);
  };
  fixture.deps.cleanup.start = () => {};
  fixture.deps.cleanup.collect = async () => 0;
  await fixture.handler("cleanup budget 50 0.3", fixture.ctx);
  assert.deepEqual(seen, [[50, Math.round(0.3 * 1024 * 1024)]]);

  for (const bad of [
    "cleanup budget abc 100",
    "cleanup budget -1 100",
    "cleanup budget 1.5 100",
    "cleanup budget 10 -2",
    "cleanup budget 10 nope",
    "cleanup budget 10 NaN",
  ]) {
    await assert.rejects(
      fixture.handler(bad, fixture.ctx),
      /Usage: \/antigravity-acp cleanup budget MAX_SESSIONS MAX_MIB/,
    );
  }
  assert.equal(seen.length, 1);
});
